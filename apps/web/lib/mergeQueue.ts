import type { Pool } from "pg";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { reportError } from "@fx/telemetry";
import { readPublicPull } from "@fx/core/src/repos/planePushRecord.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { createGitHubMergeGatePort, createPgLocalReviewOptIn, hasRequiredCheckOfItsOwn, mergeQueue, mergeRecordedHead, readReviewJudgement, type GitHubHttp } from "@fx/pipeline";
import type { AdvanceReviewDeps, RunnerPlaneMergeStore } from "@fx/worker";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, DISABLE_AUTO_MERGE_DOCUMENT, MERGE_ARM_READ_DOCUMENT,MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT, MERGE_QUEUE_REMOVAL_DOCUMENT, type GithubWebhookPayload, type GithubWebhookEventName } from "@fx/github";
import { createReviewDeps } from "./advanceReview";
import { bindCompleteDeltaReview, bindStartDeltaReview, deltaReviewPorts } from "./mergeQueueDeltaReview";
import { bindCompleteConflictRound, bindCompleteEntryless, bindOnConflict, completeRunnerEntryless, endRoundWithoutPr, endRunnerRoundIfTargetChanged, readEntrylessSubject } from "./mergeQueueConflict";
import { RUNNER_CONFLICT_START_ENABLED } from "./mergeQueueWait";
import { bindOnRenumber } from "./mergeQueueRenumber";
import { getWorker } from "./worker";
import { openInstallationHttp, readRepoAppLogin, readRepoAppIdentity } from "./github/installationHttp";
import { openForRepo } from "./github/localOnlyHttp";

/**
 * D#519 MQ3-b: the merge queue's production wiring. The decisions are `mergeQueue.runQueueTick`'s; this file only binds its ports.
 *
 *  - `tickMergeQueueRepo`: GitHub through the merge gate's own client for the repository (the installation's `merge_gate` token), the
 *    gate through the review stage's `mergeGate` (the same reads and the one merge call, now given the signals that were green on the
 *    reviewed head), and the App's login for MQ3-a's identity check. A `runner_local` repository is not ticked: its merge belongs to the
 *    customer's runner (D#6), and the fenced client the cloud would use for it cannot read what the tick reads.
 *  - `sweepMergeQueue`: the cron's pass. It lists the repos that need a tick (a lapsed lease, or queued entries and no holder) and ticks
 *    each. A tick that parked its slot (CI still running) asks for the next pass in a little over the lease, so a missed webhook costs
 *    minutes, not the thirty-minute backstop.
 *  - `wakeMergeQueue`: the webhook's trigger. Pull request and check events change what the queue should do: a pull request closed
 *    outside the queue is settled, a finished check puts a `ci_not_green` entry back, and the sweep is told there is work. It reads
 *    only structured fields of the verified payload and only when the repository has a live entry.
 */

export const MERGE_QUEUE_RECHECK_MS = (mergeQueue.MERGE_QUEUE_LEASE_SECONDS + 30) * 1000;

export interface MergeQueueTickerDeps {
  /** The agent-run-writer pool: the gate reads reviewer rows through it, and the queue's own tables are reachable from it as `app_user`. */
  pool: Pool;
  orders: RunnerPlaneMergeStore;
  open?: typeof openInstallationHttp;
  review?: AdvanceReviewDeps;
  appLogin?: (repoId: string) => Promise<string>;
  /** MQ3-a's delta-review start. Absent: the real one, bound to the reviewer start (mergeQueueDeltaReview.ts). */
  startDeltaReview?: mergeQueue.StartDeltaReview;
  reviewPlan?: mergeQueue.QueueTickDeps["reviewPlan"];
  /** The review mode and the security flag the gate would read for an entry. Absent: read from the item, as the gate does. */
  reviewJudgement?: mergeQueue.QueueTickDeps["reviewJudgement"];
  /** D#845 ON-10e2b: the live visibility read of the dial's repository. Absent: the app's own (GitHub, through the installation). */
  repoVisibility?: mergeQueue.QueueTickDeps["repoVisibility"];
  /** MQ4-b: the conflict decision and round start. Absent: the real one (mergeQueueConflict.ts). */
  onConflict?: mergeQueue.QueueTickDeps["onConflict"];
  onRenumber?: mergeQueue.QueueTickDeps["onRenumber"];
  sleep?: (ms: number) => Promise<void>;
}

/** The merge gate's own GitHub client for the repository (the installation's `merge_gate` token). Null for a repository the cloud does not tick: no owner and name, or `runner_local`. */
export async function openQueueGitHub(pool: Pool, open: typeof openInstallationHttp, target: { accountId: string; repoId: string; code?: { owner: string; name: string } | null }): Promise<ReturnType<typeof createGitHubMergeGatePort> | null> {
  const repo = await withTenant(pool, target.accountId, async (c) =>
    (await c.query<{ gh_owner: string | null; gh_name: string | null; execution_mode: string }>(`SELECT gh_owner, gh_name, execution_mode FROM repos WHERE account_id = $1 AND id = $2`, [target.accountId, target.repoId])).rows[0],
  );
  if (!repo?.gh_owner || !repo.gh_name || repo.execution_mode === "runner_local") return null;
  // A paired item's queued pull request is in the public repository, reached through the same repository's installation.
  const { owner, name } = target.code ?? { owner: repo.gh_owner, name: repo.gh_name };
  const http = (await openForRepo(open, repo.execution_mode, "merge_gate", { repoId: target.repoId, owner, name })) as GitHubHttp;
  const port = createGitHubMergeGatePort({
    http,
    resolveRepo: async () => ({ owner, name }),
    markReadyForHumanMerge: async () => undefined,
    mergeMethod: "squash",
    // D#694 B6-3: without the pinned documents the port answers `direct` before any read, so the tick would update queue-mode branches and never see the rule's batch size.
    queueDocuments: { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, armRead: MERGE_ARM_READ_DOCUMENT, disableAutoMerge: DISABLE_AUTO_MERGE_DOCUMENT,dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT, removal: MERGE_QUEUE_REMOVAL_DOCUMENT },
  });
  // Who queued a pull request is compared with this (holdDisarm.ts). Asked of GitHub with the App's own key, never taken from a delivery.
  return Object.assign(port, {
    appBot: async () => {
      const bot = await readRepoAppIdentity({ id: target.repoId, owner, name });
      return { id: bot.node_id, login: bot.login };
    },
  });
}

/**
 * D#694 B6-5: Remove from queue's call to the host. The repository is the item's own; the pull request number is the one the route took from the item's newest enqueue fact.
 * A refusal to remove (`unavailable`: the app may not) is a throw, so the route answers 503 and the item still reads as queued.
 */
export async function dequeueQueuedItem(pool: Pool, input: { accountId: string; workItemId: string; prNumber: number }, open: typeof openInstallationHttp = openInstallationHttp): Promise<"dequeued" | "not_queued"> {
  const { repoId, paired } = await withTenant(pool, input.accountId, async (c) => ({
    repoId: (await c.query<{ repo_id: string | null }>(`SELECT repo_id FROM work_items WHERE account_id = $1 AND id = $2`, [input.accountId, input.workItemId])).rows[0]?.repo_id ?? null,
    paired: await readPublicPull(c, input.accountId, input.workItemId),
  }));
  if (repoId === null) throw new Error("dequeue: the work item has no repository");
  const github = await openQueueGitHub(pool, open, { accountId: input.accountId, repoId, code: paired });
  if (!github?.dequeuePullRequest) throw new Error("dequeue: the repository is not read by the cloud");
  const out = await github.dequeuePullRequest({ repoId, prNumber: paired?.prNumber ?? input.prNumber });
  if (out.dequeued) return "dequeued";
  if (out.reason === "not_queued") return "not_queued";
  throw new Error("dequeue: the host refused");
}

/** D#598 P5c-b: the ports a plan write-back needs, on the same installation client as the tick's other reads. The comparison's reads are GET only. */
function bindWritebackPort(deps: { pool: Pool; open: typeof openInstallationHttp; github: ReturnType<typeof createGitHubMergeGatePort> }): mergeQueue.WritebackTickPort {
  return {
    merge: (pr, args) => mergeRecordedHead(deps.github, pr, args.sha),
    labelHeld: async (pr) => (await deps.github.getPullRequest(pr)).labelHeld === true,
    ownRequiredCheck: async (pr, sha) => hasRequiredCheckOfItsOwn(await deps.github.getCiSnapshot(pr, sha)),
    open: async (target) => {
      const repo = await withTenant(deps.pool, target.accountId, async (c) =>
        (await c.query<{ gh_owner: string | null; gh_name: string | null; execution_mode: string }>(`SELECT gh_owner, gh_name, execution_mode FROM repos WHERE account_id = $1 AND id = $2`, [target.accountId, target.repoId])).rows[0],
      );
      if (!repo?.gh_owner || !repo.gh_name || repo.execution_mode === "runner_local") return null;
      const http = (await openForRepo(deps.open, repo.execution_mode, "merge_gate", { repoId: target.repoId, owner: repo.gh_owner, name: repo.gh_name })) as GitHubHttp;
      const { openDiscoverySource } = await import("./github/planSource");
      return mergeQueue.openWritebackReads(http, { owner: repo.gh_owner, name: repo.gh_name }, openDiscoverySource({ repoId: target.repoId, owner: repo.gh_owner, name: repo.gh_name }));
    },
  };
}

export async function tickMergeQueueRepo(deps: MergeQueueTickerDeps, target: { accountId: string; repoId: string }): Promise<mergeQueue.QueueTickResult | null> {
  const { pool, orders } = deps;
  const open = deps.open ?? openInstallationHttp;
  const review = deps.review ?? createReviewDeps(open);
  const inTenant: mergeQueue.QueueTickDeps["inTenant"] = (accountId, fn) => withTenant(pool, accountId, fn);
  const github = await openQueueGitHub(pool, open, target);
  if (!github) return null;
  const out = await mergeQueue.runQueueTick(
    {
      github,
      inTenant,
      ourLogin: await (deps.appLogin ?? readRepoAppLogin)(target.repoId),
      gate: async ({ entry, headSha, expectedSignals, labelHeld }) => {
        const res = await review.mergeGate(pool, { accountId: target.accountId, workItemId: entry.workItemId!, prNumber: entry.prNumber, expectedSignals, expectedHeadSha: headSha, underQueueSlot: true, ...(labelHeld ? { labelHeld: true as const } : {}) }, { orders });
        // A GitHub read that failed or a refused context is a throw: the step retries, the lease lapses, nothing is read as permission to merge.
        if (res.outcome === "refused" || res.outcome === "error") throw new Error(`merge queue: gate ${res.outcome}`);
        switch (res.outcome) {
          case "merged":
            return { outcome: res.outcome, landed: res.landed };
          case "merge_delegated":
          // D#694 B5: in the host's queue; the tick holds the entry settled and does not ask the gate again.
          case "merge_enqueued":
          case "pr_not_open":
          case "head_moved":
            return { outcome: res.outcome };
          case "ready_human_merges":
            return { outcome: res.outcome, reasons: res.reasons ?? [] };
          default:
            throw new Error("merge queue: gate answered an outcome this queue does not know");
        }
      },
      // D#845 ON-10e2b: the dial repository's visibility, read live (imported on first use, so this module stays off the worker's import graph): a public or unreadable repository's plan write-back is never auto-merged.
      repoVisibility: deps.repoVisibility ?? (async (accountId, repoId) => (await import("./github/repoVisibility")).createAppRepoVisibility().visibility({ accountId, repoId })),
      writeback: bindWritebackPort({ pool, open, github }),
      // D#694 B6-3: the rule's batch size bounds how many entries wait in the host's queue, and a queue branch is never updated by the product.
      queueInfo: (pr) => github.getMergeQueueInfo!(pr),
      startDeltaReview: deps.startDeltaReview ?? bindStartDeltaReview({ pool, worker: await getWorker(), open, github }),
      // D#483 S5-j2f: the roles the gate requires, from the same port the delta review reads them from (a head a conflict round left is judged by the gate's own rule).
      reviewPlan: deps.reviewPlan ?? deltaReviewPorts({ pool, worker: await getWorker(), open, github }).plan,
      // The review mode and the security flag, read as the gate reads them (a head a conflict round left is judged by the gate's own rule).
      reviewJudgement: deps.reviewJudgement ?? (({ entry, headSha }) => readReviewJudgement(pool, createPgLocalReviewOptIn(pool), { accountId: entry.accountId, workItemId: entry.workItemId!, headSha })),
      onConflict: deps.onConflict ?? bindOnConflict({ pool, worker: await getWorker(), open, github }),
      onRenumber: deps.onRenumber ?? bindOnRenumber({ pool, worker: await getWorker(), open, github }),
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    },
    target,
  );
  // A default branch that is red or has no result yet is read again by the next sweep, so a missed webhook costs minutes (MQ-MAIN-RED-GUARD).
  const mainHeld = out.steps.some((s) => s.step === "released" && (s.why === "main_red" || s.why === "main_ci_unknown"));
  if (out.steps.some((s) => s.step === "parked") || out.waiting.length > 0 || mainHeld) await markWorkPending("merge-queue-sweep", { since: Date.now() + MERGE_QUEUE_RECHECK_MS });
  return out;
}

/**
 * The sweep's look at entries waiting on a delta review or a merge-conflict fix round (D#519 MQ4-c): when the workflow that drives the wait died, this is
 * what moves them (a pass, the round's end, or a timeout), so an entry cannot stay in `awaiting_work` for good. Idempotent with the workflow's own wait step.
 * A finished round is taken first, so the delta review it starts is followed in the same sweep.
 */
export async function completeWaitingDeltaReviews(deps: MergeQueueTickerDeps, target: { accountId: string; repoId: string }): Promise<void> {
  const entries = await withTenant(deps.pool, target.accountId, (c) => mergeQueue.readQueue(c, target.accountId, target.repoId));
  const waiting = entries.filter((e) => e.state === "awaiting_work" && (e.workKind === "delta_review" || e.workKind === "conflict" || e.workKind === "renumber"));
  if (waiting.length === 0) return;
  const open = deps.open ?? openInstallationHttp;
  const github = await openQueueGitHub(deps.pool, open, target);
  if (!github) return;
  const binding = { pool: deps.pool, worker: await getWorker(), open, github };
  const complete = bindCompleteDeltaReview(binding);
  const completeRound = bindCompleteConflictRound(binding);
  for (const first of waiting) {
    const round = first.workKind === "conflict" || first.workKind === "renumber";
    if (round) await completeRound(first);
    const entry = round ? await withTenant(deps.pool, target.accountId, (c) => mergeQueue.getEntry(c, target.accountId, first.id)) : first;
    if (entry?.state === "awaiting_work" && entry.workKind === "delta_review") await complete(entry);
  }
}

/**
 * D#519 MQ4-e1-a: the sweep's backstop for a merge-conflict round with no queue entry: when the workflow that drives its wait died, this ends the round the way the wait would
 * (its end checks, the 120-minute timeout, the delta review it starts). Idempotent with the workflow's own wait step. It reads only rounds that are still open.
 */
export async function completeEntrylessRounds(deps: MergeQueueTickerDeps, target: { accountId: string; repoId: string }): Promise<void> {
  const open = await withTenant(deps.pool, target.accountId, (c) => mergeQueue.listOpenEntrylessRounds(c, target.accountId, target.repoId));
  if (open.length === 0) return;
  // Null for a `runner_local` repository: its rounds are followed through the adapter, subject by subject (`completeEntrylessFor`).
  const github = await openQueueGitHub(deps.pool, deps.open ?? openInstallationHttp, target);
  const base = { pool: deps.pool, worker: await getWorker(), open: deps.open ?? openInstallationHttp };
  for (const round of open) {
    const subject = await readEntrylessSubject(base, target.accountId, round.workItemId, true);
    if ("id" in subject) await ((await endRunnerRoundIfTargetChanged(base, subject)) ?? (github ? bindCompleteEntryless({ ...base, github })(subject) : completeRunnerEntryless(base, subject, RUNNER_CONFLICT_START_ENABLED)));
    else if (subject.reason === "no_open_pr") await endRoundWithoutPr(base, target.accountId, round.workItemId);
  }
}

export function sweepMergeQueue(deps: MergeQueueTickerDeps): Promise<mergeQueue.MergeQueueSweepResult> {
  return mergeQueue.sweepMergeQueue({
    listTargets: (now, limit) => mergeQueue.listMergeQueueSweepTargets(deps.pool, now, limit),
    inTenant: (accountId, fn) => withTenant(deps.pool, accountId, fn),
    // D#694 B6-4: the backstop for a lost merge or removal delivery; the client opens only when an entry is due for a read.
    reconcile: async (target, maxReads) => {
      // D#483 S5-j2a2: a hold for GitHub's queue that has lapsed is read here too, for a repository whose queue has only tick entries and so no gate to ask. Only the repository's own
      // holds can be read from this client; a hold for another repository (a code repository) waits for its webhook, a gate, or its 24 hours.
      try {
        await mergeQueue.reapLapsedHostHold(deps.pool, {
          ...target,
          hostQueueEntry: async (prNumber, repoGhId, holdWorkItemId) => {
            const own = await withTenant(deps.pool, target.accountId, (c) => c.query<{ id: string | null }>("SELECT gh_repo_id::text AS id FROM repos WHERE id = $1", [target.repoId]));
            if (repoGhId === "0" || own.rows[0]?.id !== repoGhId) return "unreadable";
            const github = await openQueueGitHub(deps.pool, deps.open ?? openInstallationHttp, target);
            if (!github?.getQueueEntry) return "unreadable";
            return mergeQueue.readHostHoldState(deps.pool, { accountId: target.accountId, workItemId: holdWorkItemId, read: () => github.getQueueEntry!({ repoId: target.repoId, prNumber }) });
          },
        });
      } catch (err) {
        reportError(err, { stage: "merge_queue.reap_hold" });
      }
      return mergeQueue.reconcileHostQueued(
        {
          github: async (code) => {
            const github = await openQueueGitHub(deps.pool, deps.open ?? openInstallationHttp, { ...target, code });
            return github ? { getQueueEntry: (pr) => github.getQueueEntry!(pr), getPullRequest: (pr) => github.getPullRequest(pr), getLastQueueRemoval: (pr) => github.getLastQueueRemoval!(pr) } : null;
          },
          inTenant: (accountId, fn) => withTenant(deps.pool, accountId, fn),
        },
        { ...target, maxReads },
      );
    },
    tick: async (target) => {
      await completeEntrylessRounds(deps, target);
      await completeWaitingDeltaReviews(deps, target);
      return (await tickMergeQueueRepo(deps, target)) ?? undefined;
    },
  });
}

export async function wakeMergeQueue(pool: Pool, event: { accountId: string; repoId: string; eventName: GithubWebhookEventName; payload: GithubWebhookPayload }): Promise<void> {
  const live = await withTenant(pool, event.accountId, (c) => mergeQueue.applyQueueEvent(c, event));
  if (live) await markWorkPending("merge-queue-sweep");
}

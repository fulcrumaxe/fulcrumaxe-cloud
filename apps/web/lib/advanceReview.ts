import type { Pool } from "pg";
import { disarmHeld, reverifyRefusedPush, type AdvanceReviewDeps } from "@fx/worker";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { settleAuthorizedOrder } from "@fx/runner-cloud";
import { createCiGate, parseGate1AttestRepos, parseQueueJumpSettings, readPublicPullRequest, readBehaviourFacts, type PublicPullRequestLookup, createPgLocalReviewOptIn, debaterEnabledFor, loadReviewContext, recordMergeOnlyRecheck, recordRound, readFailedAnnotations, resumeAgentRun, runMergeGateForItem, type GatheredVerdict, type GitHubHttp, type VerdictRole } from "@fx/pipeline";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT,ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "@fx/github";
import { mergeGateAuthorTrust } from "./github/authorTrust";
import { openInstallationHttp, readRepoAppLogin } from "./github/installationHttp";
import { openForRepo } from "./github/localOnlyHttp";
import { createAppRepoVisibility } from "./github/repoVisibility";
import { createAppRunPullRequestPort } from "./github/runnerPullRequest";
import { createLivePlanePushPort } from "./github/planePushHosted";
import { createPlaneMergeOps } from "./planeMerge";

let appVisibility: ReturnType<typeof createAppRepoVisibility> | undefined;

/**
 * D#483 P3: the review stage's pipeline pieces, as the plain-data functions the worker's `review` dependency takes
 * (the worker package imports neither @fx/pipeline nor this app). Each wrapper only reshapes: the decisions are the
 * pipeline's.
 *
 *  - load: the review context as plain data, with the repo's debater setting folded into one boolean.
 *  - recordRound: every verdict of a head recorded, passes first (the worker has already checked the roles and verdict words).
 *    D#598 P7b: only once the head's CI and repo-wide guards have finished; until then it answers `ci_pending` and records nothing,
 *    for every repository alike (nothing here looks at whose repository it is).
 *  - resume: the pipeline's `resumeAgentRun` (same sandbox, same session).
 *  - mergeGate: the pipeline's merge gate over the real GitHub port, with a `merge_gate` token. A failure to read GitHub is
 *    an answer (`error`), not a throw, so the driver can record it and stop instead of retrying a step that cannot succeed.
 */
/** The run-pull-request port that closes a private copy after a verified merge; built on first use. */
let privateCloser: ReturnType<typeof createAppRunPullRequestPort> | undefined;

/**
 * D#6 PLANE-PUSH-REVERIFY-BOUND: the merge gate's and the CI wait's public-pull-request lookup. A paired item with no open public pull request whose push record is still a
 * `report_mismatch` refusal gets the bound re-check once per lookup (same cap, backoff and bindings as the report route; see @fx/worker `reverifyRefusedPush`); when GitHub confirms what the
 * refused attempt stored, the lookup is read again and may now find the pull request. Any failure leaves the answer as it was.
 */
let reverifyPort: ReturnType<typeof createLivePlanePushPort> | undefined;
export const readPublicPullRequestWithReverify = (pool: Pool): PublicPullRequestLookup => {
  const read = readPublicPullRequest(pool);
  return async (accountId, workItemId) => {
    const first = await read(accountId, workItemId);
    if (first === null || first.pr !== null) return first;
    try {
      reverifyPort ??= createLivePlanePushPort();
      return (await reverifyRefusedPush(pool, reverifyPort, { accountId, workItemId })) ? await read(accountId, workItemId) : first;
    } catch {
      // fx-swallow-ok: the re-check is best effort; the lookup answers as before (no open public pull request)
      return first;
    }
  };
};

export function createReviewDeps(open: typeof openInstallationHttp = openInstallationHttp): AdvanceReviewDeps {
  // The merge gate's token purpose for one repository (the item's own, or the paired code repository its installation serves), fenced for a runner_local repo.
  const openReviewHttp = (c: { repoId: string; owner: string; name: string; executionMode: string }) => openForRepo(open, c.executionMode, "merge_gate", { repoId: c.repoId, owner: c.owner, name: c.name }) as Promise<GitHubHttp>;
  // The paired CODE repository of a runner_local item: the same fenced client without the merge call, because the cloud never merges there (the runner or a person does).
  // D#6 CLOUD-POSTS-FX-GATE1: this client alone also holds the fence's fx-gate1 entries (A14 to A17, A7's fx-gate1 shape); the CI wait's attester uses them.
  const openPublicHttp = (c: { repoId: string; owner: string; name: string; executionMode: string }) => openForRepo(open, c.executionMode, "merge_gate", { repoId: c.repoId, owner: c.owner, name: c.name }, { withoutMerge: true, gate1Attest: true }) as Promise<GitHubHttp>;
  // FX_GATE1_ATTEST_REPOS, read once when the worker is built: a malformed value throws here, so the worker does not start (unset: off, no attester call).
  const gate1 = { repos: parseGate1AttestRepos(process.env.FX_GATE1_ATTEST_REPOS), ourLogin: readRepoAppLogin };
  // TWO-LANE-QUEUE: FX_QUEUE_JUMP (default on; `off` turns it off) and FX_QUEUE_JUMP_MIN_MINUTES, read once here. A jump is only ever asked for in a repository listed above.
  const queueJump = parseQueueJumpSettings(process.env, gate1.repos);
  return {
    async load(pool, accountId, workItemId) {
      const r = await loadReviewContext(pool, accountId, workItemId);
      if (!r.ok) return { ok: false, reason: r.reason };
      const c = r.ctx;
      return { ok: true, ctx: { workItemId: c.workItemId, stage: c.stage, repoId: c.repoId, owner: c.owner, name: c.name, issue: c.issue, branch: c.branch, ...(c.child ? { child: true as const } : {}), tier: c.tier, specVersion: c.specVersion, acceptanceFiles: c.acceptanceFiles, fixRoundsStarted: c.fixRoundsStarted, debaterEnabled: debaterEnabledFor(c.debaterMode, c.tier), personRequestPending: c.personRequestPending, branchAnswerPending: c.branchAnswerPending } };
    },
    recordRound: (pool, registry, input) =>
      recordRound(
        pool,
        registry,
        {
          accountId: input.accountId,
          workItemId: input.workItemId,
          headSha: input.headSha,
          prNumber: input.prNumber,
          ...(input.round !== undefined ? { round: input.round } : {}),
          requiredRoles: input.requiredRoles as VerdictRole[],
          verdicts: input.verdicts as GatheredVerdict[],
        },
        // D#598 P7b: the head's CI is read with the merge gate's token purpose (check runs, statuses, branch protection) and, for a runner_local repo, its fence.
        // Two planes: a paired item's CI is read on the public pull request that merges (`openPublicHttp` gets the code repository's coordinates).
        createCiGate({ pool, openHttp: openReviewHttp, openPublicHttp, publicPullRequest: readPublicPullRequestWithReverify(pool), gate1 }),
        // What the tester's list is held against, read on the reviewed pull request. A Local only repository's files are never read, so nothing is said about them.
        {
          async read(at) {
            const loaded = await loadReviewContext(pool, at.accountId, at.workItemId);
            if (!loaded.ok || loaded.ctx.executionMode === "runner_local") return { files: new Map(), hasTests: false, docsOnly: false };
            const c = loaded.ctx;
            return readBehaviourFacts(await openReviewHttp({ repoId: c.repoId, owner: c.owner, name: c.name, executionMode: c.executionMode }), c, at);
          },
        },
      ),
    // Item 525: what the failed checks of the head said, for the fix round's prompt. A Local only repository is never asked (its client refuses check output, and that
    // promise stands). A paired item's checks are read on its public pull request only: text from the private repository never travels towards the public one.
    async failedChecks(pool, input) {
      const loaded = await loadReviewContext(pool, input.accountId, input.workItemId);
      if (!loaded.ok || loaded.ctx.executionMode === "runner_local" || input.prExecutionMode === "runner_local") return [];
      const c = loaded.ctx;
      const paired = await readPublicPullRequest(pool)(input.accountId, input.workItemId);
      if (paired !== null && (paired.pr === null || paired.pr.stampedHead === null)) return [];
      const at = paired?.pr ? { owner: paired.pr.owner, name: paired.pr.name, headSha: paired.pr.stampedHead!, prNumber: paired.pr.number } : { owner: c.owner, name: c.name, headSha: input.headSha, prNumber: input.prNumber };
      const http = await open("check_annotations", { repoId: c.repoId, owner: at.owner, name: at.name });
      try {
        return await readFailedAnnotations(http, at);
      } finally {
        await http.close?.();
      }
    },
    // D#598 P7c: a head that is only a merge of the base branch is re-checked from facts (GitHub's commit and compare reads, our own records), with no reviewer run.
    // The reads use the merge gate's token purpose, like the CI wait; the head's CI is waited for before anything is recorded.
    async recordMergeOnly(pool, input) {
      const loaded = await loadReviewContext(pool, input.accountId, input.workItemId);
      if (!loaded.ok) return { decision: "full_review", reason: loaded.reason };
      const c = loaded.ctx;
      const out = await recordMergeOnlyRecheck(
        pool,
        { accountId: input.accountId, workItemId: input.workItemId, headSha: input.headSha, prNumber: input.prNumber, baseRef: input.baseRef, requiredRoles: input.requiredRoles as VerdictRole[] },
        { http: await openReviewHttp({ repoId: c.repoId, owner: c.owner, name: c.name, executionMode: c.executionMode }), ci: createCiGate({ pool, openHttp: openReviewHttp, openPublicHttp, publicPullRequest: readPublicPullRequestWithReverify(pool), gate1 }) },
      );
      if (out.decision === "full_review") return { decision: out.decision, reason: out.reason };
      // A pending wait carries the words and check names the timeout stop will say; the other answers carry nothing more.
      return out.decision === "ci_pending" ? { decision: out.decision, ciReasons: out.ciReasons, ...(out.ciMissing ? { ciMissing: out.ciMissing } : {}), ...(out.ciRunning ? { ciRunning: out.ciRunning } : {}), ...(out.ciCancelled ? { ciCancelled: out.ciCancelled } : {}), ...(out.ciReplaced ? { ciReplaced: out.ciReplaced } : {}) } : { decision: out.decision };
    },
    resume: (pool, registry, input) => resumeAgentRun(pool, registry, input),
    // D#6 PUBLIC-MERGE PR2b: an authorized merge order the runner never reported on (its lease ran out, or its deadline passed) is ended from GitHub's own answer,
    // read through the fenced client: the runner may have merged before it stopped.
    async reconcileMergeOrder(pool, store, order, extras) {
      const ops = createPlaneMergeOps({ open, withPool: (fn) => fn(pool), reconcile: extras.reconcile, closePrivate: (repo, number) => (privateCloser ??= createAppRunPullRequestPort()).close({ repo, number }) });
      await settleAuthorizedOrder({ store, goPhase: ops.goPhase, readPublicPull: ops.readPublicPull, readPublicQueue: ops.readPublicQueue, recordEnqueued: ops.recordEnqueued, recordMerged: ops.recordMerged }, order.accountId, order, null);
    },
    async mergeGate(pool, input, extras) {
      const loaded = await loadReviewContext(pool, input.accountId, input.workItemId);
      if (!loaded.ok) return { outcome: "refused", reason: loaded.reason, landed: undefined };
      const c = loaded.ctx;
      try {
        // D#6 R3c: a runner_local repo's gate (find, files, CI, protection, status, merge) goes through the local-only fence.
        const http = await openForRepo(open, c.executionMode, "merge_gate", { repoId: c.repoId, owner: c.owner, name: c.name });
        // D#6 R2b: the stored per-repo opt-in decides whether a runner repo's local reviews count; a repo with none is advisory.
        // Two planes, `runner_local`: the gate does not merge a paired item's public pull request. At its merge call site it places the item's merge order, and the
        // customer's runner claims it (the go phase, plane-merge-verify, runs the whole gate again before the one write credential is issued).
        const orders = extras?.orders;
        const out = await runMergeGateForItem(
          {
            pool,
            http,
            // D#694 B5 and B6-1: the five documents the hosted merge client pins (@fx/github); the pipeline package does not depend on it.
            queueDocuments: { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT, enqueueJump: ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT },
            queueJump,
            // D#845 ON-10e2b: the dial repo's visibility, read live; a public or unreadable repo's merge dial reads `ask`.
            repoVisibility: (accountId, repoId) => (appVisibility ??= createAppRepoVisibility()).visibility({ accountId, repoId }),
            localReviewOptIn: createPgLocalReviewOptIn(pool),
            // D#598 P1d-1: who the platform merges for (its own App bots, the intake allowlist); the merge queue's tick reaches the gate through here.
            authorTrust: mergeGateAuthorTrust,
            publicPlane: { open: openPublicHttp, read: readPublicPullRequestWithReverify(pool) },
            // PR 1c: an fx-gate1 our App did not post never counts for a cloud item (A17, which this code-repository client already holds).
            // An item whose review round ended before the setting went on is attested here, with the same client the CI wait uses (it holds A14 to A17).
            gate1Status: { ...gate1, attest: true },
            mergeDelegate: async ({ accountId, workItemId, sha, reviewedHead }) => {
              // No store means no order can be placed: a human merge with the PR1 reason, never a merge.
              if (orders === undefined) return { delegated: false, reason: "runner_merge_unavailable" };
              const placed = await orders.placeOrder({ accountId, workItemId, expectedPublicHead: sha, reviewedHead });
              switch (placed.kind) {
                case "placed":
                  // A no-DB hint to the account's runners that an order waits (the claim reply then carries `merge_order`); never awaited.
                  void markRunnerWork(accountId);
                  return { delegated: true };
                case "unchanged":
                case "in_flight":
                  return { delegated: true };
                case "push_changed":
                  return { delegated: false, reason: "public_head_unrecorded" };
                default:
                  return { delegated: false, reason: "public_pr_not_open" };
              }
            },
          },
          input,
        );
        // A Stop saved while the gate was arming found nothing to take back: look again now that the arm is recorded. The same for an arm the gate now holds for private-only work.
        // A runner check that holds is only known from the gate's own answer (the repository's own green check can lift one that was not run), so it is passed on.
        const checkHeld = "reasons" in out && out.reasons.some((r) => r.startsWith("check_"));
        // An arm of ours stands under a Spec version no person approved: taken back.
        const specHeld = "reasons" in out && out.reasons.some((r) => r === "protected_spec_unapproved" || r === "spec_unapproved_files_unread" || r === "protected_spec_unapproved_armed");
        // A label set while the gate was arming, or one the gate found on an arm already there.
        const label = "reasons" in out && out.reasons.includes("label_hold") ? ("set" as const) : out.outcome === "merge_enqueued" ? ("check" as const) : undefined;
        if (label !== undefined || checkHeld || ("reasons" in out && out.reasons.includes("private_paths_left")) || specHeld) await disarmHeld({ pool, openGitHub: async (p, target) => (await import("./mergeQueue")).openQueueGitHub(p, open, target) }, { accountId: input.accountId, workItemId: input.workItemId, checkHeld, ...(specHeld ? { specHeld } : {}), ...(label !== undefined ? { label } : {}) });
        return out.outcome === "refused" ? { outcome: "refused", reason: out.reason, landed: undefined } : { outcome: out.outcome, headSha: out.headSha, reasons: out.reasons, status: out.status, landed: out.landed };
      } catch (err) {
        const e = err as { name?: string; reason?: string };
        // fx-swallow-ok: a fixed code is returned and recorded; the error text can name a repository or carry GitHub's wording
        console.warn(JSON.stringify({ event: "advance.merge_gate_failed", work_item_id: input.workItemId, name: typeof e?.name === "string" ? e.name.slice(0, 60) : null, reason: typeof e?.reason === "string" ? e.reason.slice(0, 60) : null }));
        return { outcome: "error", reason: "github_unavailable", landed: undefined };
      }
    },
  };
}

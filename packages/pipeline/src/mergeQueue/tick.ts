import { randomUUID } from "node:crypto";
import type { LandedPublicMerge } from "../review/mergeGateRun.js";
import type { PoolClient } from "pg";
import { recordOwnPublicMerge } from "@fx/core/src/repos/planePushRecord.js";
import { recordStage } from "@fx/core/src/work-items/recordStage.js";
import { recordStackedMergeOffMain } from "@fx/core/src/work-items/stackedMerge.js";
import { IllegalStageTransitionError, StageInputError } from "@fx/core/src/work-items/stages.js";
import { reportError } from "@fx/telemetry";
import { classifyCi, expectedSignalNames, gateReviewerReasons, readRunsOnSha, roleReasons, type CiVerdict, type GatedRole, type MergeBlockReason, type MergeGateGitHubPort, type PullRequestMergeability, type ReviewMode } from "../build/mergeGate.js";
import type { OrderedResourceReaderPort } from "../build/githubMergePort.js";
import type { PullRequestRef } from "../build/types.js";
import type { DeltaReviewPorts } from "./deltaReview.js";
import { guardMain, type MainGuardGitHubPort } from "./mainGuard.js";
import { clearOrderedStops, orderedStep, type OrderedDeps, type OrderedOutcome } from "./orderedCheck.js";
import { MERGE_QUEUE_CI_WAIT_MINUTES } from "./policy.js";
import { runRefreshStep, refreshTip, type RefreshGitHubPort, type StartDeltaReview } from "./refresh.js";
import { adoptParkedSlot, listConflictRounds, listHeadRefreshes, listWritebackNeedsYou, markMerged, PARKED_PHASE, readHaltedEntries, readHostQueued, readQueue, reclaimExpiredLeases, releaseToQueue, renewSlot, requeueReadyWritebacks, returnToReview, stopEntry, stopOnRemovals, takeSlot } from "./store.js";
import { runWritebackGate, writebackPermission, type VisibilityRead, type WritebackTickPort } from "./writeback.js";
import type { MergeDial } from "@fx/db/src/mergeDial.js";
import { recordWritebackReceiptOn } from "@fx/db/src/mergeReceipt.js";
import { handToPerson } from "./events.js";
import type { MergeQueueEntry, PrFacts } from "./types.js";

/**
 * D#519 MQ3-b: the queue tick for one repo. It is idempotent and safe to run at the same time as itself and as the sweep: the slot is a
 * database row (MQ2), so two ticks end with one holder and one merge call. One call does, in order:
 *
 *  1. RECHECK every queued entry's mergeability from GitHub at once, in parallel. `mergeable: null` / `unknown` is WAIT: the entry is
 *     left out of this take (no facts, so not eligible) and read again on the next tick; it is never a conflict and never clean. A real
 *     conflict (`mergeable: false`, `dirty`) goes to `onConflict` right away, without waiting to reach the head of the queue: a
 *     conflicted PR has no merge ref, so its CI would never start.
 *  2. TAKE the slot for the earliest eligible entry (MQ2), or adopt a holder that is parked (a tick that had to wait for CI and ended).
 *  3. RUN MQ3-a's refresh step, then the CI of the head it ended on: the newest check runs (`filter=latest`) on that exact head, with
 *     the expected-signal rule against the reviewed head. Green goes to the gate and the one merge call. Red RELEASES the slot with
 *     `ci_not_green` so the next eligible entry goes (one red PR never blocks the queue). Pending PARKS the slot, bounded by
 *     `MERGE_QUEUE_CI_WAIT_MINUTES` from the last refresh, then releases it with `ci_not_green`.
 *  4. After a merge, start again from 1: main moved, so every queued entry is rechecked against the new tip before the next merge.
 *     Merges are serial, each one against a main tip the refresh step just compared.
 *
 * Write-back entries (D#598 P5c-b) are taken only when the caller binds `writeback`. Without it they never get facts here, so they are never eligible. With it they take the slot and
 * wait for CI like a work item, are never refreshed (no update-branch, so no delta review and no agent run), and end in `runWritebackGate`'s decision instead of the work-item gate.
 */

export type QueueGateResult =
  /** A plan write-back's merge also carries the dial it was decided on and the head merged: the receipt names them. */
  /** `landed`: a paired item's merge of its public pull request (absent: the entry's own). Required, so that no wrapper can drop it. */
  | { outcome: "merged"; dial?: MergeDial; sha?: string; landed: LandedPublicMerge | undefined }
  | { outcome: "merge_delegated" }
  /** D#694 B5: the gate put the pull request in the merge queue of the host. B6-3: the entry gives the slot back and reads as "queued to merge" from its facts until the webhook records the end. */
  | { outcome: "merge_enqueued" }
  | { outcome: "pr_not_open" }
  | { outcome: "head_moved" }
  | { outcome: "ready_human_merges"; reasons: readonly string[] };

export type TickGitHubPort = RefreshGitHubPort & MainGuardGitHubPort & Pick<MergeGateGitHubPort, "retargetPullRequest"> & Partial<OrderedResourceReaderPort>;

export interface QueueTickDeps {
  github: TickGitHubPort;
  /** Runs `fn` in a tenant transaction for the account (`withTenant`). Nothing is held across a GitHub call. */
  inTenant<T>(accountId: string, fn: (client: PoolClient) => Promise<T>): Promise<T>;
  ourLogin: string;
  /** The merge gate on `headSha` (production: `runMergeGateForItem`), given the signals that were green on the reviewed head. */
  gate(args: { entry: MergeQueueEntry; headSha: string; expectedSignals: readonly string[]; labelHeld?: boolean }): Promise<QueueGateResult>;
  /**
   * D#694 B6-3: how the pull request's base branch merges and, in a queue, how many entries the rule builds at once (`max_entries_to_build`; 1 when it cannot be read).
   * Absent, or a mode other than `queue`: today's behaviour. In `queue` mode the tick never runs update-branch (GitHub builds its own group tip) and puts at most
   * `maxEntries` entries of the repository in the host's queue at a time.
   */
  queueInfo?(pr: PullRequestRef): Promise<{ mode: "queue" | "direct" | "unknown"; maxEntries: number }>;
  /** D#845 ON-10e2b: whether the repository the dial belongs to is private, read live. A public or unreadable one never auto-merges a plan write-back. */
  repoVisibility: VisibilityRead;
  /** D#598 P5c-b: the ports a plan write-back needs (locks, GitHub reads for the byte comparison, the merge call). Absent: write-back entries are left alone. */
  writeback?: WritebackTickPort;
  /** MQ3-a's port, bound by the caller to the real reviewer start. */
  startDeltaReview: StartDeltaReview;
  /** D#483 S5-j2f: the roles the merge gate requires for the entry's pull request at a head: the same port the delta review reads them from (`DeltaReviewPorts.plan`). */
  reviewPlan: DeltaReviewPorts["plan"];
  /** D#483 S5-j2f: how the merge gate judges this entry's reviews, read as the gate reads them: the item's review mode (a `runner_local` repository's opt-in decides whether a runner's pass counts), and whether the head's code reviewer set the security flag, which adds a required role. */
  reviewJudgement(args: { entry: MergeQueueEntry; headSha: string }): Promise<{ mode: ReviewMode; flagged: boolean }>;
  /**
   * MQ4's port: a real conflict. Called for a queued entry as soon as a recheck sees it, and for the holder when update-branch or the
   * merge reports one. Answers whether a fix round was started. Absent, or `false`: the entry stops with `merge_conflict`.
   */
  onConflict?(entry: MergeQueueEntry, holder?: string, liveHeadSha?: string): Promise<boolean>;
  /** D#519 MQ5-b1: starts a renumber round for an ordered-resource check that failed (see `OrderedDeps.onRenumber`). Absent: the entry stops. */
  onRenumber?: OrderedDeps["onRenumber"];
  sleep(ms: number): Promise<void>;
  pollIntervalMs?: number;
  pollLimit?: number;
  now?(): Date;
  /** Entries one call may work through (a merge, or a release that lets the next entry go) before it hands back; the sweep and the next trigger continue. */
  maxPasses?: number;
}

export type TickStep =
  | { step: "idle"; why: "slot_busy" | "nothing_eligible" | "lost_race" | "waiting_mergeability" | "host_queue_full" }
  | { step: "merged"; entryId: string; prNumber: number }
  | { step: "parked"; entryId: string; why: "ci_pending" | "refresh_pending" | "main_ci_unknown" | "ordered_resource_unknown" }
  /** The holder's slot is gone and nothing more is done with it this pass. */
  | { step: "released"; entryId: string; why: string };

export interface QueueTickResult {
  steps: TickStep[];
  /** Entries stopped by the recheck for a conflict, and entries whose read failed or is still computing (left for the next tick). */
  conflicted: string[];
  waiting: string[];
  /** Nothing is left to do here but entries a person's label holds: the sweep need not come back soon for this repository. */
  heldOnly?: true;
}

const stopCode = (reason: string): string => {
  const code = reason.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 64);
  return /^[a-z]/.test(code) ? code : "merge_refused";
};

const isUnknown = (m: PullRequestMergeability): boolean => m.mergeable === null || m.mergeableState === "unknown";

export async function runQueueTick(deps: QueueTickDeps, input: { accountId: string; repoId: string }): Promise<QueueTickResult> {
  const out: QueueTickResult = { steps: [], conflicted: [], waiting: [] };
  // D#519 MQ5-a: an entry stopped only for ordering returns to the queue once no ordered resource applies to the repository any more.
  await clearOrderedStops({ github: deps.github, inTenant: deps.inTenant, ...(deps.now ? { now: deps.now } : {}) }, input);
  await reopenReadyWritebacks(deps, input);
  // D#483 S5-j2a2 (R-C35-3): an entry that waits for a pull request in GitHub's queue is left alone for the rest of this call, so it is not taken again at once.
  const waitingForHost = new Set<string>();
  // Entries a person's label holds: not read again in this call, and finding one uses up no pass, so any number of them ahead never starves the rest. Each is
  // added once and then left out, so the loop still ends.
  const labelled = new Set<string>();
  for (let pass = 0; pass < (deps.maxPasses ?? 10); pass++) {
    const facts = await recheck(deps, input, out, labelled);
    for (const id of waitingForHost) facts.delete(id);
    const step = await takeAndRun(deps, input, facts);
    out.steps.push(step);
    // A busy item is passed over for the rest of this call, like one the host's queue is waited for: the next tick, or the sweep's ask, takes it again.
    if (step.step === "released" && (step.why === "ordered_resource_waiting" || step.why === "item_busy")) waitingForHost.add(step.entryId);
    if (step.step === "released" && step.why === "label_hold" && !labelled.has(step.entryId)) {
      labelled.add(step.entryId);
      pass -= 1;
    }
    // A merge moved main and a release let the next entry go: both recheck everyone and go on. Waiting ends the call.
    // A red or unreadable default branch ends the call too: every entry would meet the same answer (MQ-MAIN-RED-GUARD).
    if (step.step === "idle" || step.step === "parked" || (step.step === "released" && (step.why === "main_red" || step.why === "main_ci_unknown"))) break;
  }
  if (labelled.size > 0) {
    // The label's removal is delivered and wakes the queue; the sweep's slow backstop looks anyway, in case that delivery is lost.
    const open = await deps.inTenant(input.accountId, (c) => readQueue(c, input.accountId, input.repoId));
    if (open.every((e) => labelled.has(e.id) || e.state === "stopped" || e.state === "merged")) out.heldOnly = true;
  }
  return out;
}

/** D#598 P5c-b: a write-back that waits only because a person merges goes back to the queue once the toggle is on and no lock applies (the undo of turning it off). */
async function reopenReadyWritebacks(deps: QueueTickDeps, input: { accountId: string; repoId: string }): Promise<void> {
  if (!deps.writeback) return;
  const waiting = await deps.inTenant(input.accountId, (c) => listWritebackNeedsYou(c, input));
  if (!waiting.some((w) => w.code === "ready_human_merges" || w.code === "writeback_merge_dial_ask")) return;
  const { setting, locks, dial } = await writebackPermission(deps, input);
  if (setting && locks.repoAutoMerge && !locks.humanMergeOnly && dial.disposition !== "ask") await deps.inTenant(input.accountId, (c) => requeueReadyWritebacks(c, input));
}

async function recheck(deps: QueueTickDeps, input: { accountId: string; repoId: string }, out: QueueTickResult, leftOut: ReadonlySet<string>): Promise<Map<string, PrFacts>> {
  const { accountId, repoId } = input;
  // A holder whose lease lapsed goes back to the queue FIRST, so it is rechecked with the rest and keeps its place ahead of later entries.
  const now = deps.now?.();
  await deps.inTenant(accountId, (c) => reclaimExpiredLeases(c, { accountId, repoId, ...(now ? { now } : {}) }));
  // D#694 B6-3: an entry waiting in the host's queue is read from its facts and left out: no GitHub read, no facts, so it is never eligible while it waits.
  // A halted item (a person stopped it) is left out too: nothing is enqueued, retried or merged for it.
  const skipped = new Set((await deps.inTenant(accountId, (c) => readHostQueued(c, accountId, repoId))).map((h) => h.entryId));
  for (const id of await deps.inTenant(accountId, (c) => readHaltedEntries(c, accountId, repoId))) skipped.add(id);
  for (const id of leftOut) skipped.add(id);
  const queued = (await deps.inTenant(accountId, (c) => readQueue(c, accountId, repoId))).filter((e) => e.state === "queued" && (e.entryKind === "work_item" || deps.writeback !== undefined) && !skipped.has(e.id));
  const facts = new Map<string, PrFacts>();
  const conflicted: MergeQueueEntry[] = [];
  // D#519 C8: the head the pull request has right now (after a refresh it is the refresh tip, not the entry's stored head), from the read made below.
  const liveHeads = new Map<string, string>();
  out.waiting = [];
  await Promise.all(
    queued.map(async (e) => {
      let m: PullRequestMergeability;
      try {
        m = await deps.github.getMergeability({ repoId, prNumber: e.prNumber });
      } catch (err) {
        // One PR that cannot be read must not stop the rest: it waits for the next tick, and is never eligible without facts.
        reportError(err, { stage: "merge_queue.recheck" });
        out.waiting.push(e.id);
        return;
      }
      if (m.state !== "open" || m.merged) facts.set(e.id, { open: false, draft: false });
      // Before a conflict is looked at: nothing is started on a held pull request either.
      else if (m.labelHeld === true && e.entryKind === "work_item") facts.set(e.id, { open: true, draft: false, labelHeld: true, headSha: m.headSha });
      else if (m.mergeable === false && m.mergeableState === "dirty") {
        conflicted.push(e);
        liveHeads.set(e.id, m.headSha);
      }
      else if (isUnknown(m)) out.waiting.push(e.id);
      else facts.set(e.id, { open: true, draft: m.mergeableState === "draft", ...(m.baseRef !== undefined && m.defaultBranch !== undefined ? { baseRef: m.baseRef, defaultBranch: m.defaultBranch } : {}), ...(e.entryKind === "plan_writeback" ? { headSha: m.headSha } : {}) });
    }),
  );
  await Promise.all(conflicted.map((e) => handleConflict(deps, accountId, e, undefined, liveHeads.get(e.id)).then(() => void out.conflicted.push(e.id))));
  return facts;
}

/** A real conflict. MQ4 (when wired) starts its fix round; otherwise the entry needs a person. Either way the slot is not held after. */
async function handleConflict(deps: QueueTickDeps, accountId: string, entry: MergeQueueEntry, holder: string | undefined, liveHeadSha: string | undefined): Promise<void> {
  if (deps.onConflict && (await deps.onConflict(entry, holder, liveHeadSha))) return;
  await deps.inTenant(accountId, (c) => stopEntry(c, { accountId, entryId: entry.id, reason: "merge_conflict", ...(holder !== undefined ? { holder } : {}) }));
}

async function takeAndRun(deps: QueueTickDeps, input: { accountId: string; repoId: string }, facts: Map<string, PrFacts>): Promise<TickStep> {
  const { accountId, repoId } = input;
  const holder = `tick:${randomUUID()}`;
  const now = deps.now?.();
  const taken = await deps.inTenant(accountId, (c) => takeSlot(c, { accountId, repoId, holder, facts, ...(now ? { now } : {}) }));
  let entry = taken.taken;
  if (!entry && taken.skipped === "slot_busy") entry = await deps.inTenant(accountId, (c) => adoptParkedSlot(c, { accountId, repoId, holder, ...(now ? { now } : {}) }));
  if (!entry) return { step: "idle", why: taken.skipped === "slot_busy" || taken.skipped === "lost_race" ? taken.skipped : facts.size === 0 ? "waiting_mergeability" : "nothing_eligible" };
  const held = entry;
  const pr: PullRequestRef = { repoId, prNumber: held.prNumber };
  const release = async (why: string): Promise<TickStep> => ({ step: "released", entryId: held.id, why });

  // D#694 B6-3: decided from the facts, not from whether the webhook's settle ran: a person's removal, or the second removal of the head, stops the entry instead of
  // enqueueing it again (the second also hands the item to a person).
  const stopped = await deps.inTenant(accountId, async (c) => {
    const st = await stopOnRemovals(c, { entry: held, holder });
    if (st?.verdict === "exhausted") await handToPerson(c, accountId, held.workItemId!, st.headSha);
    return st;
  });
  if (stopped) return release(stopped.verdict === "removed" ? "removed_from_merge_queue" : "merge_queue_retry_used");

  // A person's label holds it: no retarget, refresh or CI wait (each would change the branch or start a review). The gate only records why, the entry goes back to
  // its place, and the next one goes.
  const seen = facts.get(held.id);
  if (seen?.labelHeld === true) {
    await deps.gate({ entry: held, headSha: seen.headSha!, expectedSignals: [], labelHeld: true });
    await deps.inTenant(accountId, (c) => releaseToQueue(c, { accountId, entryId: held.id, holder }));
    return release("label_hold");
  }

  // D#598 P3c: a stacked child (it is only eligible once its parent merged) is moved onto the default branch BEFORE anything compares, refreshes or judges it, because all of those read the
  // PR's own base (the main-branch guard included: it takes the required checks of the PR's base, which for a child is the parent's branch). One call, and none when GitHub already moved it. A refused or failed call stops the entry for a person; nothing merges and nothing is counted for a retry.
  const f = facts.get(held.id);
  if (held.dependsOnPrNumber !== null && f?.baseRef !== undefined && f.defaultBranch !== undefined && f.baseRef !== f.defaultBranch) {
    const moved = await deps.github.retargetPullRequest?.(pr, { base: f.defaultBranch }).then((r) => r.moved, (err) => (reportError(err, { stage: "merge_queue.retarget" }), false));
    if (moved !== true) {
      await deps.inTenant(accountId, (c) => stopEntry(c, { accountId, entryId: held.id, reason: "retarget_failed", holder }));
      return release("retarget_failed");
    }
  }

  // D#483: the stored head is the result of a conflict round that conflicted again. Three answers, by the gate's own rule over the rows that speak for that head:
  //   read: every role the gate requires has a pass it counts, so the entry goes on;
  //   unread: a required role has no counted pass and no row the gate ignores explains it, so it goes back to review before any refresh or ordered step (both would start from
  //     this head, and the passes they carry or the delta they review would not cover it);
  //   not counted: the head has reviews the gate does not count (a runner nobody registered, or a rejection by a role it does not require), and nothing else is missing. Reviewing
  //     again cannot change that, and a refresh would start from a head no trusted reviewer read, so the entry stops for a person with the reason the gate would give.
  const head = await conflictedHeadAnswer(deps, accountId, held);
  if (head.answer === "review") {
    await deps.inTenant(accountId, (c) => returnToReview(c, { accountId, entryId: held.id }));
    return release("head_unreviewed");
  }
  if (head.answer === "stop") return afterRefusal(deps, accountId, held, holder, head.reasons, undefined);

  // D#519 MQ-MAIN-RED-GUARD: no refresh, CI wait or merge while the default branch's newest result is red.
  const main = await guardMain({ github: deps.github, inTenant: deps.inTenant, ...(deps.now ? { now: deps.now } : {}) }, { accountId, entry: held, holder, pr });
  if (main) return main;

  // One read of the base branch per take. The repository's entries already in the host's queue count against the rule's batch size (read now, while this entry holds
  // the slot); at the bound this one goes back to its place and waits. An unreadable or non-queue answer is a bound of 1.
  const info = await queueInfoOf(deps, pr);
  const inHost = await deps.inTenant(accountId, (c) => readHostQueued(c, accountId, repoId));
  if (inHost.length > 0 && inHost.length >= (info.mode === "queue" ? Math.max(1, info.maxEntries) : 1)) {
    await deps.inTenant(accountId, (c) => releaseToQueue(c, { accountId, entryId: held.id, holder }));
    return { step: "idle", why: "host_queue_full" };
  }
  const queueMode = info.mode === "queue";
  const refresh = await runRefreshStep<QueueGateResult | OrderedOutcome | { outcome: "parked" | "ci_red" | "ci_timeout" }>(
    {
      github: deps.github,
      inTenant: deps.inTenant,
      ourLogin: deps.ourLogin,
      gate: ({ headSha }) => orderedThenCi(deps, accountId, held, holder, pr, headSha),
      startDeltaReview: deps.startDeltaReview,
      sleep: deps.sleep,
      ...(queueMode || held.entryKind === "plan_writeback" ? { skipBehindRefresh: true } : {}),
      ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
      ...(deps.pollLimit !== undefined ? { pollLimit: deps.pollLimit } : {}),
    },
    { accountId, entry: held, holder, pr },
  );

  // The head the gate ran on (the pull request's live head), for a conflict the gate reports.
  let liveHead: string | undefined;
  let gate: QueueGateResult | OrderedOutcome | { outcome: "parked" | "ci_red" | "ci_timeout" };
  switch (refresh.outcome) {
    case "not_behind":
      liveHead = refresh.headSha;
      gate = refresh.gate;
      break;
    case "refreshed":
      liveHead = refresh.toSha;
      gate = await orderedThenCi(deps, accountId, held, holder, pr, refresh.toSha);
      break;
    case "conflict":
      await handleConflict(deps, accountId, held, holder, refresh.headSha);
      return release("merge_conflict");
    case "refresh_pending":
      await park(deps, accountId, held, holder);
      return { step: "parked", entryId: held.id, why: "refresh_pending" };
    case "pr_not_open":
      await deps.inTenant(accountId, (c) => releaseToQueue(c, { accountId, entryId: held.id, holder }));
      return release("pr_not_open");
    default:
      // needs_delta_review, refused_spend, foreign_head, branch_behind, slot_lost: the step already moved the entry and released the slot.
      return release(refresh.outcome);
  }

  switch (gate.outcome) {
    case "merged":
      await deps.inTenant(accountId, async (c) => {
        const merged = await markMerged(c, { accountId, entryId: held.id, mergedBy: "gate", holder });
        // MQ-WIRE-1: the merge is a fact about GitHub, so the item records it now, in the same transaction, as the pull_request webhook would (same stage
        // writer, same markers: build slot, planned-PR siblings, branch cleanup). A webhook that follows finds the item already merged and is a no-op.
        if (merged?.entryKind === "work_item" && merged.workItemId) await recordQueueMerge(c, merged.workItemId, held.id, deps.now?.() ?? new Date(), gate.landed?.prNumber ?? held.prNumber, gate.landed?.intoDefault ?? null);
        // The plan update the gate merged by policy leaves its receipt, whatever `markMerged` answered: it keys on the gate's own fact (written straight after the merge call),
        // so an entry GitHub's webhook already settled as a person's merge still gets it. A savepoint: a miss is reported, the merge stands.
        if (held.entryKind === "plan_writeback" && held.planWritebackId !== null) {
          if (gate.dial !== undefined && gate.sha !== undefined) await recordWritebackReceiptOn(c, { planWritebackId: held.planWritebackId, headSha: gate.sha, dial: gate.dial });
          else reportError(new Error("plan write-back merged without its dial and head"), { stage: "merge.receipt", code: "merge_receipt_failed" });
        }
      });
      return { step: "merged", entryId: held.id, prNumber: held.prNumber };
    case "parked":
      return { step: "parked", entryId: held.id, why: "ci_pending" };
    case "ordered_waiting":
      return { step: "parked", entryId: held.id, why: "ordered_resource_unknown" };
    case "ordered_host_wait":
      return release("ordered_resource_waiting");
    case "ordered_renumbering":
      return release("ordered_resource_renumbering");
    case "ordered_stopped":
      return release("ordered_resource_out_of_order");
    case "ordered_path_too_long":
      return release("ordered_resource_path_too_long");
    case "ordered_unreadable":
      return release("ordered_resource_unreadable");
    case "merge_enqueued":
      // D#694 B6-3: the host's queue owns the merge now. The entry gives the slot back and stays `queued`; its facts (the enqueue the gate just wrote) keep it out of every
      // take until an outcome arrives, so the gate is not asked again and nothing is enqueued twice, and the next entry can go while the bound allows.
      await deps.inTenant(accountId, (c) => releaseToQueue(c, { accountId, entryId: held.id, holder }));
      return release("host_queued");
    case "ci_red":
    case "ci_timeout":
      return release("ci_not_green");
    case "head_moved":
      await deps.inTenant(accountId, (c) => returnToReview(c, { accountId, entryId: held.id }));
      return release("head_moved");
    case "pr_not_open":
      await deps.inTenant(accountId, (c) => releaseToQueue(c, { accountId, entryId: held.id, holder }));
      return release("pr_not_open");
    case "ready_human_merges":
      return afterRefusal(deps, accountId, held, holder, gate.reasons, liveHead);
    default:
      await deps.inTenant(accountId, (c) => stopEntry(c, { accountId, entryId: held.id, reason: "merge_call_refused", holder }));
      return release("merge_call_refused");
  }
}

type ConflictedHead = { answer: "read" } | { answer: "review" } | { answer: "stop"; reasons: MergeBlockReason[] };

/**
 * What to do with an entry whose stored head is a conflicted-again round's result (D#483). The evidence is the gate's own rule over the gate's own read of the rows that speak for
 * the head: `readRunsOnSha`, the roles the plan port names (asked with the security flag the gate reads), and the item's real review mode, so what counts here is what counts there.
 *  - `read`: `reviewerReasons` is empty.
 *  - `review`: some required role has no counted pass and no row the gate ignores explains it (no run, or a counted run that failed or did not pass).
 *  - `stop`: every required role either passed or has only rows the gate does not count, and the head still does not clear (an untrusted pass, a rejection by a role the gate does not
 *    require, an invalid timestamp). The reasons are the gate's, for the entry's usual stop.
 * Any read that fails (the rounds, the rows, the plan, the judgement) counts as no evidence: the entry goes back to review.
 */
async function conflictedHeadAnswer(deps: QueueTickDeps, accountId: string, entry: MergeQueueEntry): Promise<ConflictedHead> {
  if (entry.workItemId === null || entry.entryKind !== "work_item") return { answer: "read" };
  const workItemId = entry.workItemId;
  try {
    const rounds = await deps.inTenant(accountId, (c) => listConflictRounds(c, accountId, workItemId));
    if (!rounds.some((r) => r.outcome === "conflicted_again" && r.toSha === entry.headSha)) return { answer: "read" };
    const { mode, flagged } = await deps.reviewJudgement({ entry, headSha: entry.headSha });
    const plan = await deps.reviewPlan({ entry, headSha: entry.headSha, flagged });
    if (!plan.ok) return { answer: "review" };
    const roles = plan.roles.filter((r): r is GatedRole => GATED_ROLES.includes(r));
    const rows = await deps.inTenant(accountId, (c) => readRunsOnSha(c, accountId, workItemId, entry.headSha));
    const reasons = gateReviewerReasons(roles, rows, mode);
    if (reasons.length === 0) return { answer: "read" };
    for (const role of roles) {
      const why = roleReasons(role, rows, mode === "runner_local_on");
      if (why.length > 0 && !why.some((r) => r.startsWith("run_not_production_") || r.startsWith("runner_not_trusted_"))) return { answer: "review" };
    }
    return { answer: "stop", reasons };
  } catch (err) {
    reportError(err, { stage: "merge_queue.conflicted_head" });
    return { answer: "review" };
  }
}
const GATED_ROLES: readonly string[] = ["code-reviewer", "security-reviewer", "acceptance-tester", "debater"];

/** The queue answer for a pull request; absent, or a failed read, is `unknown` with a bound of 1 (nothing is skipped and no second entry goes in). */
async function queueInfoOf(deps: QueueTickDeps, pr: PullRequestRef): Promise<{ mode: "queue" | "direct" | "unknown"; maxEntries: number }> {
  if (!deps.queueInfo) return { mode: "direct", maxEntries: 1 };
  return deps.queueInfo(pr).catch((err) => {
    reportError(err, { stage: "merge_queue.queue_info" });
    return { mode: "unknown" as const, maxEntries: 1 };
  });
}

/**
 * Moves the entry's item to `merged`. GitHub has already merged, so the entry's merged state never rolls back: an item that cannot legally move there (already merged, closed, not at a pull-request stage) or an `at` ahead of the database clock is refused by recordStage before it writes anything, and is left to the webhook and the slot sweep.
 * `intoDefault` `null` (which branch it landed on is not known): the item is not touched. It stays at its pull-request stage, where the delivery, or the stale pull-request read when the delivery is lost, records the merge with the branch.
 */
export async function recordQueueMerge(client: PoolClient, workItemId: string, entryId: string, at: Date, prNumber: number, intoDefault: boolean | null): Promise<void> {
  if (intoDefault === null) return;
  // A paired item's push record learns of the merge here too, in this transaction: with the delivery lost nothing else would tell it (the item is already merged, so
  // the stale pull-request read does not look at it) and the private pull request and issue would stay open. The delivery that follows changes nothing.
  await recordOwnPublicMerge(client, workItemId, prNumber, intoDefault);
  // A stacked item that merged into another branch has not reached main: the same rule as the webhook's.
  if (!intoDefault && (await recordStackedMergeOffMain(client, { workItemId, prNumber, at, source: "webhook", sourceRef: `merge_queue:${entryId}` }))) return;
  try {
    await recordStage(client, { workItemId, toStage: "merged", at, source: "webhook", sourceRef: `merge_queue:${entryId}`, intoDefault });
  } catch (err) {
    // fx-swallow-ok: the queue entry's own merge stands; the webhook and the slot sweep still look at an item that could not move here
    if (!(err instanceof IllegalStageTransitionError || err instanceof StageInputError)) throw err;
  }
}

async function park(deps: QueueTickDeps, accountId: string, entry: MergeQueueEntry, holder: string): Promise<void> {
  await deps.inTenant(accountId, (c) => renewSlot(c, { accountId, entryId: entry.id, holder, phase: PARKED_PHASE }));
}

/** The gate refused for a reason. CI regressing under it waits again; a behind or conflicting branch goes back through the refresh; the rest needs a person. */
async function afterRefusal(deps: QueueTickDeps, accountId: string, entry: MergeQueueEntry, holder: string, reasons: readonly string[], liveHead: string | undefined): Promise<TickStep> {
  const has = (r: MergeBlockReason) => reasons.includes(r);
  // A label set after the recheck, or the item's merge lock not got in time: the entry waits in its place, it is not stopped.
  const waits = (["label_hold", "item_busy"] as const).find(has);
  if (waits) {
    await deps.inTenant(accountId, (c) => releaseToQueue(c, { accountId, entryId: entry.id, holder }));
    return { step: "released", entryId: entry.id, why: waits };
  }
  if (has("ci_not_green")) {
    await park(deps, accountId, entry, holder);
    return { step: "parked", entryId: entry.id, why: "ci_pending" };
  }
  // A head with no reviewer rows at all is a head nobody reviewed (it moved after the gate read it): it goes back to review, not to a person.
  if (reasons.some((r) => r.startsWith("missing_run_"))) {
    await deps.inTenant(accountId, (c) => returnToReview(c, { accountId, entryId: entry.id }));
    return { step: "released", entryId: entry.id, why: "head_unreviewed" };
  }
  if (has("branch_behind")) {
    await deps.inTenant(accountId, (c) => releaseToQueue(c, { accountId, entryId: entry.id, holder }));
    return { step: "released", entryId: entry.id, why: "branch_behind" };
  }
  if (has("merge_conflict")) {
    await handleConflict(deps, accountId, entry, holder, liveHead);
    return { step: "released", entryId: entry.id, why: "merge_conflict" };
  }
  const reason = stopCode(reasons[0] ?? "merge_call_refused");
  await deps.inTenant(accountId, (c) => stopEntry(c, { accountId, entryId: entry.id, reason, holder }));
  return { step: "released", entryId: entry.id, why: reason };
}

/** D#519 MQ5-a: the ordered-resource check on the head the refresh step ended on, then (when it passes or does not apply) CI and the gate. */
async function orderedThenCi(deps: QueueTickDeps, accountId: string, entry: MergeQueueEntry, holder: string, pr: PullRequestRef, headSha: string): Promise<QueueGateResult | OrderedOutcome | { outcome: "parked" | "ci_red" | "ci_timeout" }> {
  return (await orderedStep({ github: deps.github, inTenant: deps.inTenant, ...(deps.now ? { now: deps.now } : {}), ...(deps.onRenumber ? { onRenumber: deps.onRenumber } : {}) }, { accountId, entry, holder, pr, headSha })) ?? ciThenGate(deps, accountId, entry, holder, pr, headSha);
}

/**
 * Fresh CI for the head the refresh step ended on, then the gate. The snapshot is for this exact sha and lists the newest run of each
 * check (the port asks GitHub for `filter=latest`), so an older green run of a check that was re-run can never speak for the head. A
 * refreshed head must also show every signal that was green on the reviewed head.
 */
async function ciThenGate(
  deps: QueueTickDeps,
  accountId: string,
  entry: MergeQueueEntry,
  holder: string,
  pr: PullRequestRef,
  headSha: string,
): Promise<QueueGateResult | { outcome: "parked" | "ci_red" | "ci_timeout" }> {
  const refreshes = await deps.inTenant(accountId, (c) => listHeadRefreshes(c, accountId, entry.id));
  // D#519 MQ4-c: a head a conflict round produced is stored as the entry's head (so `headSha === entry.headSha`), yet nobody has seen CI on it: it must show
  // every signal the round's pre-round head showed, never `[]` (a lone `fulcrumaxe/review` status would otherwise read as green).
  const rounds = entry.workItemId === null ? [] : (await deps.inTenant(accountId, (c) => listConflictRounds(c, accountId, entry.workItemId!))).filter((r) => r.entryId === entry.id);
  const round = rounds.find((r) => r.toSha === headSha);
  // A second round starts from the first round's merge commit, which was pushed while the PR conflicted: GitHub runs no `pull_request` checks on it, so its own
  // signals can be empty. The signals CI must show are the ones the FIRST round's pre-round head showed: walk the chain back (`prev.toSha === r.fromSha`).
  let origin = round;
  for (let hops = 0; origin !== undefined && hops < rounds.length; hops += 1) {
    const prev = rounds.find((r) => r.id !== origin!.id && r.toSha === origin!.fromSha);
    if (prev === undefined) break;
    origin = prev;
  }
  const expectedFrom = headSha !== entry.headSha ? entry.headSha : origin?.fromSha;
  const expected = expectedFrom === undefined ? [] : expectedSignalNames(await deps.github.getCiSnapshot(pr, expectedFrom));
  let verdict: CiVerdict = classifyCi(await deps.github.getCiSnapshot(pr, headSha), headSha, expected);
  // A round-produced head with nothing to compare against never reads as green: a lone review status would otherwise pass for CI.
  if (round !== undefined && headSha === entry.headSha && expected.length === 0 && verdict === "green") verdict = "pending";
  if (verdict === "red") {
    await deps.inTenant(accountId, (c) => stopEntry(c, { accountId, entryId: entry.id, reason: "ci_not_green", holder }));
    return { outcome: "ci_red" };
  }
  if (verdict === "pending") {
    // The wait is measured from the refresh that produced this head; a head nobody refreshed has waited since the slot was first taken.
    // A round's head waits from the moment the round ended.
    const since = round?.endedAt ?? (refreshTip(entry.headSha, refreshes) === headSha ? refreshes.find((r) => r.toSha === headSha)?.createdAt : undefined);
    const started = (since ?? entry.slotTakenAt)?.getTime() ?? (deps.now?.() ?? new Date()).getTime();
    if ((deps.now?.() ?? new Date()).getTime() - started >= MERGE_QUEUE_CI_WAIT_MINUTES * 60_000) {
      await deps.inTenant(accountId, (c) => stopEntry(c, { accountId, entryId: entry.id, reason: "ci_not_green", holder }));
      return { outcome: "ci_timeout" };
    }
    await park(deps, accountId, entry, holder);
    return { outcome: "parked" };
  }
  // Mid-merge: no other tick may adopt this holder from here on.
  if (!(await deps.inTenant(accountId, (c) => renewSlot(c, { accountId, entryId: entry.id, holder, phase: "merge" })))) return { outcome: "pr_not_open" };
  if (entry.entryKind === "plan_writeback") {
    if (!deps.writeback || entry.planWritebackId === null) return { outcome: "ready_human_merges", reasons: ["writeback_check_unfinished"] };
    return runWritebackGate({ inTenant: deps.inTenant, writeback: deps.writeback, repoVisibility: deps.repoVisibility }, { accountId, repoId: entry.repoId, planWritebackId: entry.planWritebackId, pr, headSha });
  }
  return deps.gate({ entry, headSha, expectedSignals: expected });
}

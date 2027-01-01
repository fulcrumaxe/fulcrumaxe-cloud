import type { Pool } from "pg";
import { reportError } from "@fx/telemetry";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { readStackParentPull } from "@fx/core/src/work-items/stackParentPull.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { readGateBlockReasonsSince } from "@fx/core/src/work-items/driverEvents.js";
import { readOverlapUpdateDue } from "@fx/core/src/work-items/overlapUpdate.js";
import { createReviewGitHubPort, expectedSignalNames, loadReviewContext, mergeQueue, readPublicPullRequest, type GitHubHttp } from "@fx/pipeline";
import { bindCompleteConflictRound, bindCompleteEntryless, completeRunnerEntryless, endRoundWithoutPr, endRunnerRoundIfTargetChanged, entrylessStartPorts, openRunnerRound, readEntrylessSubject, runnerStartPorts } from "./mergeQueueConflict";
import { bindCompleteDeltaReview } from "./mergeQueueDeltaReview";
import { entrylessRenumberPorts } from "./mergeQueueRenumber";
import { openQueueGitHub } from "./mergeQueue";
import { openInstallationHttp } from "./github/installationHttp";
import { openForRepo } from "./github/localOnlyHttp";
import { mergeGateBody, type GateOut, type ReviewWorker } from "./advanceReviewSteps";
import type { StepWho } from "./advanceStageSteps";

/**
 * D#519 MQ3-b-2b: the workflow's two steps against the merge queue (apps/web/workflows/workItemAdvance.ts holds the directives).
 *
 *  - `enqueueBody`: after every required reviewer passed, a HOSTED, UNPAIRED item goes into its repo's queue instead of calling the gate itself.
 *    A paired item (its merge belongs to the public plane's order), a `runner_local` one, a stacked child whose parent has no queue entry (D#598 P3c), a halted item, or a worker without a
 *    pool is `queued: false` and the workflow calls the direct gate exactly as before: nothing about those repos changes.
 *  - `waitBody`: one look at the entry. A delta review that is running is moved on here (`completeDeltaReview`), so the workflow's own durable wait
 *    is what drives it; the tick, started by the cron behind the `merge-queue-sweep` marker, takes the slot, refreshes, waits for CI and merges.
 */
export type QueueWorker = ReviewWorker & { withRunnerPool?<T>(fn: (pool: Pool) => Promise<T>): Promise<T> };

export type QueueWaitOut = { state: "waiting" | "merged" | "in_review" | "closed" | "cancelled" | "missing" | "halted" } | { state: "stopped"; reason: string };

/** `now`: the item is halted (a cancel; nothing else sets it). `stale`: it is halted now, or was and has been resumed since this workflow began. */
async function haltState(pool: Pool, who: StepWho): Promise<{ now: boolean; stale: boolean }> {
  const r = await withTenant(pool, who.accountId, async (c) => (await c.query<{ halted: boolean; halt_epoch: number }>("SELECT halted_at IS NOT NULL AS halted, halt_epoch FROM work_items WHERE id = $1 AND account_id = $2", [who.workItemId, who.accountId])).rows[0]);
  return { now: !r || r.halted, stale: !r || r.halted || r.halt_epoch !== who.haltEpoch };
}

export async function enqueueBody(worker: QueueWorker | null, who: StepWho, input: { prNumber: number; headSha: string }): Promise<{ queued: boolean }> {
  if (!worker?.withRunnerPool) return { queued: false };
  const queued = await worker.withRunnerPool(async (pool) => {
    if ((await haltState(pool, who)).stale) return null;
    const loaded = await loadReviewContext(pool, who.accountId, who.workItemId);
    if (!loaded.ok || loaded.ctx.executionMode === "runner_local") return null;
    if ((await readPublicPullRequest(pool)(who.accountId, who.workItemId)) !== null) return null;
    // D#598 P3c (C24): a stacked child is queued behind its parent only when the parent's pull request is known AND the queue has an entry for it (any state, same repo).
    // Otherwise the direct gate stops it with `stacked_on_open_pr`, as before: an entry whose parent never gets one would wait for ever.
    const parent = await withTenant(pool, who.accountId, (c) => readStackParentPull(c, who.workItemId));
    // A number only an agent reported never orders the queue: the child would wait for, and be retargeted after, a pull request that may not be its parent's.
    const dependsOnPrNumber = parent === null || parent.claimOnly ? null : parent.prNumber;
    if (parent !== null && (dependsOnPrNumber === null || parent.parentRepoId !== loaded.ctx.repoId || !(await withTenant(pool, who.accountId, (c) => mergeQueue.hasEntryForPr(c, who.accountId, loaded.ctx.repoId, dependsOnPrNumber))))) return null;
    // `approved_at` is stamped here the first time and never again: an existing entry keeps its own.
    const entry = await withTenant(pool, who.accountId, (c) =>
      mergeQueue.enqueueEntry(c, { accountId: who.accountId, repoId: loaded.ctx.repoId, workItemId: who.workItemId, prNumber: input.prNumber, headSha: input.headSha, dependsOnPrNumber, approvedAt: new Date() }),
    );
    return entry.outcome === "final" ? null : entry.entry.id;
  });
  if (queued === null) return { queued: false };
  await markWorkPending("merge-queue-sweep");
  return { queued: true };
}

export async function waitBody(worker: QueueWorker | null, who: StepWho): Promise<QueueWaitOut> {
  if (!worker?.withRunnerPool) return { state: "missing" };
  return worker.withRunnerPool(async (pool) => {
    const halt = await haltState(pool, who);
    if (halt.stale) {
      // A cancel ends the entry (its runs were cancelled by the cancel itself); a resumed item's entry is left to the workflow that took over.
      if (halt.now) await withTenant(pool, who.accountId, (c) => mergeQueue.cancelWorkItemEntry(c, { accountId: who.accountId, workItemId: who.workItemId }));
      return { state: halt.now ? "cancelled" : "halted" };
    }
    const read = () => withTenant(pool, who.accountId, (c) => mergeQueue.getEntryByWorkItem(c, who.accountId, who.workItemId));
    let entry = await read();
    if (!entry) return { state: "missing" };
    // D#519 MQ4-c: a merge-conflict fix round that has ended moves on (to its delta review, back to review, or to a person); one that conflicts again may be
    // back in the queue, and the tick has work for it. The delta review it starts is then followed in the same look.
    if (entry.state === "awaiting_work" && (entry.workKind === "conflict" || entry.workKind === "renumber")) {
      const github = await openQueueGitHub(pool, openInstallationHttp, entry);
      if (github) await bindCompleteConflictRound({ pool, worker, open: openInstallationHttp, github })(entry);
      entry = (await read()) ?? entry;
      if (entry.state === "queued") await markWorkPending("merge-queue-sweep");
    }
    if (entry.state === "awaiting_work" && entry.workKind === "delta_review") {
      const github = await openQueueGitHub(pool, openInstallationHttp, entry);
      const done = github ? await bindCompleteDeltaReview({ pool, worker, open: openInstallationHttp, github })(entry) : null;
      // A passed review put the entry back in the queue: the tick has work again. Nothing else wakes the cron (no standing poll).
      if (done?.outcome === "passed") await markWorkPending("merge-queue-sweep");
      entry = (await read()) ?? entry;
    }
    switch (entry.state) {
      case "merged":
      case "in_review":
      case "closed":
      case "cancelled":
        return { state: entry.state };
      case "stopped":
        return { state: "stopped", reason: entry.reason ?? "merge_stopped" };
      default:
        return { state: "waiting" };
    }
  });
}

/**
 * D#519 MQ4-e1-a: the direct gate answered `merge_conflict` for an item with no queue entry. `not_applicable`: this is not the path for the item (a public copy, no repository
 * the cloud reads, no worker): the existing stop stands. `started`/`running`/`waiting`: a round is open or will be asked for again; `stopped`: the decision stopped it.
 */
export type ConflictStartOut = { state: "not_applicable" | "started" | "running" | "waiting" | "halted" | "in_review" } | { state: "stopped"; reason: string };

/**
 * `expectedHead` is the head the direct gate read. A round starts from the subject's live head and the platform's proof covers only the commits that touch the conflicting files, so a
 * start for a head the gate never read is answered `in_review` (review the new head) and nothing starts. Asked again on every capacity-wait poll.
 */
export async function conflictStartBody(worker: QueueWorker | null, who: StepWho, expectedHead: string, reviewedHead: string): Promise<ConflictStartOut> {
  if (!worker?.withRunnerPool) return { state: "not_applicable" };
  return worker.withRunnerPool(async (pool) => {
    if ((await haltState(pool, who)).stale) return { state: "halted" };
    const base = { pool, worker, open: openInstallationHttp };
    const subject = await readEntrylessSubject(base, who.accountId, who.workItemId);
    if (!("id" in subject)) return { state: "not_applicable" };
    // Bug 132: a paired item's gate judges its PUBLIC pull request, so `expectedHead` is the public head and can never equal the private head the round starts from; comparing them
    // answered `in_review` for every paired item and no round ever started. The public head must be the one the platform recorded, and the private head the one the reviewers cleared.
    const paired = await readPublicPullRequest(pool)(who.accountId, who.workItemId);
    if (paired?.pr != null) {
      if (paired.pr.stampedHead !== expectedHead || subject.headSha !== reviewedHead) return { state: "in_review" };
    } else if (subject.headSha !== expectedHead) return { state: "in_review" };
    const github = await openQueueGitHub(pool, openInstallationHttp, subject);
    // A `runner_local` repository is never started from here: this decision reads the pull request's commits and compares, which the fence has no document for. Its round is started
    // from the runner's own stored facts (`runnerConflictBody`) and followed through the adapter (`conflictWaitBody`); the hosted sandbox starter is never reached (R-519-C15-7).
    if (!github) return { state: "not_applicable" };
    const out = await mergeQueue.startEntrylessConflict(entrylessStartPorts({ ...base, github }), subject);
    return out.outcome === "stopped" ? { state: "stopped", reason: out.reason } : { state: out.outcome };
  });
}

/** The newest merge check of the item names a number out of order. */
async function heldForNumber(pool: Pool, who: StepWho): Promise<boolean> {
  const { rows } = await withTenant(pool, who.accountId, (c) =>
    c.query<{ reasons: string[] | null }>("SELECT reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1", [who.accountId, who.workItemId]),
  );
  return rows[0]?.reasons?.includes("ordered_resource_out_of_order") === true;
}

/**
 * The renumber round of a paired item, from the private head the platform published. The gate judged the public pull request, so `expectedHead` is the public head.
 * Null: nothing to renumber from here (a stacked item, a head that is not the published one, a `runner_local` repository, or a private default branch that does not yet hold the other number).
 */
async function pairedRenumber(b: { pool: Pool; worker: QueueWorker }, who: StepWho, pr: { stampedHead: string | null; sourceHead: string | null }, expectedHead: string): Promise<ConflictStartOut | null> {
  if (pr.stampedHead !== expectedHead) return { state: "in_review" };
  if ((await withTenant(b.pool, who.accountId, (c) => readStackParentPull(c, who.workItemId))) !== null) return null;
  const base = { ...b, open: openInstallationHttp };
  const subject = await readEntrylessSubject(base, who.accountId, who.workItemId);
  if (!("id" in subject) || subject.headSha !== pr.sourceHead) return null;
  const github = await openQueueGitHub(b.pool, openInstallationHttp, subject);
  if (!github) return null;
  const out = await mergeQueue.startEntrylessRenumber(entrylessRenumberPorts({ ...base, github }), subject);
  if (out.outcome === "not_applicable") return null;
  return out.outcome === "stopped" ? { state: "stopped", reason: out.reason } : { state: out.outcome };
}

async function kickOverlapUpdate(pool: Pool, who: StepWho, startRetry?: (target: { accountId: string; repoId: string }) => Promise<void>): Promise<void> {
  try {
    const { rows } = await withTenant(pool, who.accountId, async (c) => ((await readOverlapUpdateDue(c, who.accountId, who.workItemId)) === null ? { rows: [] } : c.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE account_id = $1 AND id = $2", [who.accountId, who.workItemId])));
    if (rows[0]) await (startRetry ?? (await import("./refusedPublishRetry")).startRefusedPublishRetry)({ accountId: who.accountId, repoId: rows[0].repo_id });
  } catch {
    // fx-swallow-ok: a fixed-code line; the private push and the sweep find the item as well
    console.warn(JSON.stringify({ event: "merge.overlap_update_not_started", work_item_id: who.workItemId }));
  }
}

/**
 * D#483 S5-j2e: the direct gate answered `overlap_unreviewed` (a clean merge that overlaps what the default branch gained) or `ordered_resource_out_of_order` for an item with no queue entry.
 * The round is the one `conflictStartBody` starts (the agent merges the default branch; for a number out of order, `renumber`), with the same end, the same delta review of what it pushed,
 * and the same bounds. `not_applicable` leaves the gate's own fixed-code stop as it was: an item with a public copy and no taken number to renumber (`pairedRenumber` below), a stacked item, a
 * `runner_local` repository (the runner's facts carry no overlap or number yet), or a check that finds nothing to renumber now. A start that stops records its stop under the gate's code.
 * `in_review`: the head is no longer the one the gate read.
 */
export async function rerouteStartBody(worker: QueueWorker | null, who: StepWho, kind: "overlap" | "renumber", expectedHead: string, startRetry?: (target: { accountId: string; repoId: string }) => Promise<void>): Promise<ConflictStartOut> {
  if (!worker?.withRunnerPool) return { state: "not_applicable" };
  return worker.withRunnerPool(async (pool) => {
    if ((await haltState(pool, who)).stale) return { state: "halted" };
    const paired = await readPublicPullRequest(pool)(who.accountId, who.workItemId);
    if (paired !== null) {
      // A number a sibling took is cured by the renumber round, which takes the private default branch in itself and publishes the result. The gate's answer can name shared files beside it.
      if (paired.pr !== null && (kind === "renumber" || (await heldForNumber(pool, who)))) {
        const renumbered = await pairedRenumber({ pool, worker }, who, paired.pr, expectedHead);
        if (renumbered !== null) return renumbered;
      }
      // Otherwise no round here: a copy held for shared files is updated and published again by the retry of its repository (planePublish.ts `overlapUpdate`),
      // started now in case the private repository has already received what merged. Otherwise the push that brings it, or the sweep, does.
      if (kind === "overlap") await kickOverlapUpdate(pool, who, startRetry);
      return { state: "not_applicable" };
    }
    if ((await withTenant(pool, who.accountId, (c) => readStackParentPull(c, who.workItemId))) !== null) return { state: "not_applicable" };
    const base = { pool, worker, open: openInstallationHttp };
    const subject = await readEntrylessSubject(base, who.accountId, who.workItemId);
    if (!("id" in subject)) return { state: "not_applicable" };
    // The round starts from the head the gate read (see `conflictStartBody`): a head that moved since is reviewed afresh, for both kinds and on every capacity-wait poll.
    if (subject.headSha !== expectedHead) return { state: "in_review" };
    const github = await openQueueGitHub(pool, openInstallationHttp, subject);
    if (!github) return { state: "not_applicable" };
    const out = kind === "overlap" ? await mergeQueue.startEntrylessConflict(entrylessStartPorts({ ...base, github }), subject, "overlap_unreviewed") : await mergeQueue.startEntrylessRenumber(entrylessRenumberPorts({ ...base, github }), subject);
    return out.outcome === "stopped" ? { state: "stopped", reason: out.reason } : { state: out.outcome };
  });
}

/**
 * D#519 MQ4-e2-c3: on. The end of a `runner_local` round now exists (the runner's attestation, judged by `judgeConflictRound` through the adapter, the delta review, the fresh CI read), so a
 * platform verdict on a refused merge order starts the round on the item's own runner. It is read only by the runner conflict path: `runnerConflictBody` (the start) and the runner round's
 * wait (the next round after a head that conflicts again). An ordinary fix round and a sandbox round never read it. Undo: set it back to false (one line); `runnerConflictBody` then
 * stops the item as `merge_conflict` with the stored detail, as before, and nothing is deleted.
 */
export const RUNNER_CONFLICT_START_ENABLED = true;

/**
 * D#519 MQ4-e2-b: the runner refused the merge call of a paired `runner_local` item's public pull request (405) and attested a conflict; the cloud kept the verdict on the order it
 * ended. The round is decided from those stored facts alone and started on the item's own (runner) target; `conflict_foreign` is the item-22 stop. `not_applicable`: the latest
 * order carries no verdict (an old runner, `unknown`, or any other end), or the item's private head is no longer the head the order was reviewed at: today's stop stands.
 * The paths are the runner's true content conflicts, narrower than the hosted decision's "changed on both sides".
 */
export async function runnerConflictBody(worker: QueueWorker | null, who: StepWho, startEnabled: boolean = RUNNER_CONFLICT_START_ENABLED): Promise<ConflictStartOut> {
  if (!worker?.withRunnerPool) return { state: "not_applicable" };
  return worker.withRunnerPool(async (pool) => {
    if ((await haltState(pool, who)).stale) return { state: "halted" };
    const order = await withTenant(pool, who.accountId, async (c) =>
      (
        await c.query<{ state: string; reviewed_head: string; conflict_verdict: "conflict_platform" | "conflict_foreign" | null; conflict_base_sha: string | null; conflict_base_ref: string | null; conflict_files: string[] | null }>(
          `SELECT state, reviewed_head, conflict_verdict, conflict_base_sha, conflict_base_ref, conflict_files FROM plane_merge_orders WHERE account_id = $1 AND work_item_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
          [who.accountId, who.workItemId],
        )
      ).rows[0],
    );
    if (!order || order.state !== "failed" || order.conflict_verdict === null || order.conflict_base_sha === null || order.conflict_base_ref === null || order.conflict_files === null) return { state: "not_applicable" };
    const base = { pool, worker, open: openInstallationHttp };
    const subject = await readEntrylessSubject(base, who.accountId, who.workItemId);
    // The verdict describes the private head the order was reviewed at; a head that moved since is judged afresh by the review loop.
    if (!("id" in subject) || subject.headSha !== order.reviewed_head) return { state: "not_applicable" };
    if (!startEnabled && order.conflict_verdict === "conflict_platform") {
      // Held: no round starts, so the item stops as a conflict with the stored detail, for a person (the foreign stop and the stored verdict stay live).
      await mergeQueue.recordStop(runnerStartPorts(base), subject, "round_not_started", subject.headSha, "merge_conflict", { baseRef: order.conflict_base_ref, conflictFiles: order.conflict_files });
      return { state: "stopped", reason: "merge_conflict" };
    }
    const out = await mergeQueue.startEntrylessFromRunnerFacts(runnerStartPorts(base), subject, { verdict: order.conflict_verdict, baseSha: order.conflict_base_sha, baseRef: order.conflict_base_ref, files: order.conflict_files }, await pairedRoundShape(pool, who, subject));
    return out.outcome === "stopped" ? { state: "stopped", reason: out.reason } : { state: out.outcome };
  });
}

/**
 * D#483 S5-j2e-RUNNER: on. A paired `runner_local` item whose plane-merge order the gate blocked for an overlap, and whose runner sent platform-authored overlap facts, starts the existing conflict
 * round (the agent merges the default branch in). Undo: set it to false (one line); `runnerOrderRerouteBody` then answers `not_applicable` before any read or write, and the order's own stop
 * stands exactly as before. A round that is open is still followed to its end; nothing is deleted.
 */
export const RUNNER_ORDER_REROUTE_ENABLED = true;

/** The gate's own words for the two ordering stops (a workflow body imports no value from a package); the order's code is one of them. */
const ORDER_REROUTE_CODES: readonly string[] = ["overlap_unreviewed", "ordered_resource_out_of_order"];

/**
 * The order the gate blocked (the plane-merge go phase), for an item the cloud may re-route. The runner's facts are a HINT: a wrong claim costs at most one bounded round (`MAX_CONFLICT_ROUNDS`,
 * the spend check and the 120-minute timeout, all in the start and the round's end) and never widens a read: the only read made here is the default branch's tip through the fence, and the
 * stored paths are handed on only as the round's file list. They are never used to ask the runner repository for anything.
 *
 * Re-route only when the newest gate answer at or after the order lists reasons that are ALL ordering ones and include `overlap_unreviewed`, and the facts say the platform wrote every
 * commit touching the files (C10). `not_applicable`: the order's stop stands (another reason, or a renumber; a foreign verdict is the start's own stop). `in_review`: the head moved since the order.
 */
export async function runnerOrderRerouteBody(worker: QueueWorker | null, who: StepWho, startEnabled: boolean = RUNNER_ORDER_REROUTE_ENABLED): Promise<ConflictStartOut> {
  if (!worker?.withRunnerPool || !startEnabled) return { state: "not_applicable" };
  return worker.withRunnerPool(async (pool) => {
    if ((await haltState(pool, who)).stale) return { state: "halted" };
    const order = await withTenant(pool, who.accountId, async (c) =>
      (
        await c.query<{ state: string; reviewed_head: string; created_at: Date; outcome_code: string | null; conflict_verdict: "conflict_platform" | "conflict_foreign" | null; conflict_base_sha: string | null; conflict_base_ref: string | null; conflict_files: string[] | null }>(
          `SELECT state, reviewed_head, created_at, outcome_code, conflict_verdict, conflict_base_sha, conflict_base_ref, conflict_files FROM plane_merge_orders WHERE account_id = $1 AND work_item_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
          [who.accountId, who.workItemId],
        )
      ).rows[0],
    );
    if (!order || order.state !== "blocked" || order.outcome_code === null || !ORDER_REROUTE_CODES.includes(order.outcome_code)) return { state: "not_applicable" };
    // The order stores only the first reason; the gate's own event holds all of them (the F1 ruling: every reason must be an ordering one).
    const gateReasons = await withTenant(pool, who.accountId, (c) => readGateBlockReasonsSince(c, who.accountId, who.workItemId, order.created_at));
    if (!gateReasons || gateReasons.length === 0 || !gateReasons.every((r) => ORDER_REROUTE_CODES.includes(r)) || !gateReasons.includes("overlap_unreviewed")) return { state: "not_applicable" };
    const base = { pool, worker, open: openInstallationHttp };
    const subject = await readEntrylessSubject(base, who.accountId, who.workItemId);
    if (!("id" in subject)) return { state: "not_applicable" };
    // The order describes the private head it was reviewed at; a head that moved since is reviewed afresh.
    if (subject.headSha !== order.reviewed_head) return { state: "in_review" };
    if (order.conflict_verdict === null || order.conflict_base_sha === null || order.conflict_base_ref === null || order.conflict_files === null) {
      await mergeQueue.recordStop(runnerStartPorts(base), subject, "overlap_facts_missing", subject.headSha, "overlap_unreviewed");
      return { state: "stopped", reason: "overlap_unreviewed" };
    }
    const runner = await openRunnerRound(base, subject);
    if (!runner) return { state: "not_applicable" };
    // The round's base is the default branch's tip NOW (the runner's may be older); the runner's verdict and paths are kept as the hint they are.
    const tip = await runner.fence.defaultBranchTip({ repoId: subject.repoId, prNumber: subject.prNumber });
    const out = await mergeQueue.startEntrylessFromRunnerFacts(runnerStartPorts(base), subject, { verdict: order.conflict_verdict, baseSha: tip.sha, baseRef: tip.branch, files: order.conflict_files }, { eventCode: "overlap_unreviewed", ...(await pairedRoundShape(pool, who, subject)) });
    return out.outcome === "stopped" ? { state: "stopped", reason: out.reason } : { state: out.outcome };
  });
}

/** One look at the item's round with no queue entry, moving it on (see `completeEntrylessRound`). `in_review`: the review loop reads the head again. `passed`: the delta review passed. */
export type ConflictWaitOut = { state: "passed"; headSha: string } | { state: "waiting" | "in_review" | "halted" | "none" | "merged" | "closed" } | { state: "stopped"; reason: string };

export async function conflictWaitBody(worker: QueueWorker | null, who: StepWho): Promise<ConflictWaitOut> {
  if (!worker?.withRunnerPool) return { state: "none" };
  return worker.withRunnerPool(async (pool) => {
    if ((await haltState(pool, who)).stale) return { state: "halted" };
    const base = { pool, worker, open: openInstallationHttp };
    const subject = await readEntrylessSubject(base, who.accountId, who.workItemId, true);
    // A lookup that failed is asked again on the next poll; a pull request that is confirmed gone, with nothing recorded to read, ends the round.
    if (!("id" in subject) && subject.reason === "try_later") return { state: "waiting" };
    if (!("id" in subject) && subject.reason === "no_open_pr") return (await endRoundWithoutPr(base, who.accountId, who.workItemId)) ? { state: "closed" } : { state: "none" };
    if (!("id" in subject)) return { state: "none" };
    // A hosted repository's round is read from GitHub; a `runner_local` one through its adapter (the fence plus the run's attestation). Neither: nothing to follow.
    const github = await openQueueGitHub(pool, openInstallationHttp, subject);
    // The target is resolved again at the end (C18-15): a runner round whose repository left runner_local is stopped, never completed by the hosted client.
    const done = (await endRunnerRoundIfTargetChanged(base, subject)) ?? (github ? await bindCompleteEntryless({ ...base, github })(subject) : await completeRunnerEntryless(base, subject, RUNNER_CONFLICT_START_ENABLED));
    if (!done) return { state: "none" };
    switch (done.outcome) {
      case "returned":
        return { state: "in_review" };
      case "stopped":
        return { state: "stopped", reason: done.reason };
      case "settled":
        return { state: done.as };
      case "passed":
        return { state: "passed", headSha: subject.headSha };
      case "not_waiting": {
        // The sweep can end a paired item's renumber round first: its new head still needs the whole review, not only the merge check again.
        const last = (await withTenant(pool, who.accountId, (c) => mergeQueue.listConflictRounds(c, who.accountId, who.workItemId))).at(-1);
        return { state: last?.outcome === "paired_renumber" ? "in_review" : "none" };
      }
      default:
        return { state: "waiting" };
    }
  });
}

/**
 * D#483 S5-j2e-RUNNER: the CI signal names the paired item's public pull request shows NOW, read at the start of a round while the head its newest plane-merge order was placed on is still the
 * live public head. The fence answers for the pull request's last commit whatever sha is asked, so the snapshot's own head is compared with the order's: a different one (the head moved since)
 * reads as nothing, and nothing is never green. Null when nothing can be read.
 */
async function pairedExpectedSignals(pool: Pool, who: StepWho, copy: { owner: string; name: string; number: number; branch: string }): Promise<string[] | null> {
  const loaded = await loadReviewContext(pool, who.accountId, who.workItemId);
  if (!loaded.ok) return null;
  const order = await withTenant(pool, who.accountId, async (c) =>
    (await c.query<{ expected_public_head: string }>("SELECT expected_public_head FROM plane_merge_orders WHERE account_id = $1 AND work_item_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1", [who.accountId, who.workItemId])).rows[0],
  );
  if (!order) return null;
  // The code repository's fenced client without the merge call, as the go phase opens it.
  const http = (await openForRepo(openInstallationHttp, loaded.ctx.executionMode, "merge_gate", { repoId: loaded.ctx.repoId, owner: copy.owner, name: copy.name }, { withoutMerge: true })) as GitHubHttp;
  const port = createReviewGitHubPort({ pool, http }, { ...loaded.ctx, owner: copy.owner, name: copy.name }, { accountId: who.accountId, workItemId: who.workItemId, prNumber: copy.number, recordedBranch: copy.branch });
  const snapshot = await port.getCiSnapshot({ repoId: loaded.ctx.repoId, prNumber: copy.number }, order.expected_public_head);
  return snapshot.headSha === order.expected_public_head ? expectedSignalNames(snapshot) : null;
}

/**
 * The names a round's start records for a PAIRED item: only the item's first round (a later round starts after a republish, so its public head is no longer the pre-round one), only when the
 * public pull request is open and its signals can be read at the order's head. Anything else records nothing, and the gate then never reads that item's CI as green.
 */
async function pairedRoundShape(pool: Pool, who: StepWho, subject: { roundsUsed: number }): Promise<{ expectedSignals: readonly string[] } | undefined> {
  if (subject.roundsUsed !== 0) return undefined;
  try {
    const copy = await readPublicPullRequest(pool)(who.accountId, who.workItemId);
    if (copy === null || copy.pr === null) return undefined;
    const names = await pairedExpectedSignals(pool, who, copy.pr);
    return names !== null && names.length > 0 ? { expectedSignals: names } : undefined;
  } catch (err) {
    // Fail closed: no names are recorded, so the gate never reads this item's CI as green. The failure is still reported (the error only).
    reportError(err, { stage: "merge_queue_wait.paired_round_shape" });
    return undefined;
  }
}

/**
 * D#519 MQ4-e1-a: the direct gate asked again for the merge commit a conflict round produced. Like the queue tick, it must show every CI signal the FIRST round's pre-round head
 * showed (the platform's own review status alone is no CI), and a head with nothing to compare against never reads as green: the answer is then `ci_not_green` without the gate
 * being run, and the workflow's bounded wait asks again.
 */
export async function conflictGateBody(worker: QueueWorker | null, who: StepWho, prNumber: number): Promise<GateOut> {
  const expected = worker?.withRunnerPool
    ? await worker.withRunnerPool(async (pool): Promise<string[] | null> => {
        const base = { pool, worker, open: openInstallationHttp };
        const subject = await readEntrylessSubject(base, who.accountId, who.workItemId);
        if (!("id" in subject)) return null;
        const github = await openQueueGitHub(pool, openInstallationHttp, subject);
        const rounds = (await withTenant(pool, who.accountId, (c) => mergeQueue.listConflictRounds(c, who.accountId, who.workItemId))).filter((r) => r.entryId === null);
        if (!github) {
          // D#519 MQ4-e2-c3: a `runner_local` repository's checks are read through the fence (`CommitChecks`, A9), which answers for the pull request's LAST commit only. So the signals
          // expected are the ones the judged merge commit shows now, and only while that is still the head; the first round's pre-round head can no longer be read. The gate then
          // demands every one of them green plus the branch's required checks, and an empty list is never green (below).
          // D#483 S5-j2e-RUNNER: a PAIRED item's merge gate reads CI on the PUBLIC pull request, so the signals expected are that copy's, as the FIRST round recorded them at its start (while the
          // pre-round head was still the public head: the fence answers for the last commit only, so after the republish they can no longer be read). None recorded is never green. An unpaired item is unchanged.
          const copy = await readPublicPullRequest(pool)(who.accountId, who.workItemId);
          if (copy !== null) return copy.pr === null || !rounds[0]?.expectedSignals?.length ? null : [...rounds[0].expectedSignals];
          const runner = await openRunnerRound(base, subject);
          const judged = [...rounds].reverse().find((r) => r.toSha !== null)?.toSha;
          if (!runner || !judged) return null;
          const snapshot = await runner.ci({ repoId: subject.repoId, prNumber }, judged);
          return snapshot.headSha === judged ? expectedSignalNames(snapshot) : null;
        }
        let origin = [...rounds].reverse().find((r) => r.toSha !== null);
        // A later round starts from the earlier round's merge commit: walk back to the head the chain began at.
        for (let hops = 0; origin !== undefined && hops < rounds.length; hops += 1) {
          const prev = rounds.find((r) => r.id !== origin!.id && r.toSha === origin!.fromSha);
          if (prev === undefined) break;
          origin = prev;
        }
        return origin === undefined ? null : expectedSignalNames(await github.getCiSnapshot({ repoId: subject.repoId, prNumber }, origin.fromSha));
      })
    : null;
  if (expected === null || expected.length === 0) return { outcome: "ready_human_merges", reasons: ["ci_not_green"], status: null, headSha: null };
  return mergeGateBody(worker, who, prNumber, expected);
}

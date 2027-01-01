import type { Pool, PoolClient } from "pg";
import { BASE_SYNCED } from "@fx/core/src/work-items/baseSync.js";
import { ACTOR_YOU } from "@fx/core/src/work-items/queueIntent.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { DEQUEUE_SUCCESS_CODES, HOLD_SEEN, PLATFORM_HOLD_CODE } from "@fx/core/src/work-items/driverEvents.js";
import { blockingReasons, removedByPerson } from "@fx/core/src/work-items/mergeReadiness.js";
import { stageApprovalGate, type StageGateEntry } from "@fx/core/src/work-items/stageApprovalGate.js";
import { TRANSIENT_GATE_REASONS } from "@fx/core/src/work-items/stalled.js";
import { GATE_ASK_HELD, isMergeHoldReason, MOVED_ON_KINDS, recordHeldStart, TAKE_BACK_ASK_KEY } from "@fx/core/src/work-items/heldStarts.js";
import { readRestackHold } from "@fx/core/src/work-items/restackHold.js";
import { readStandingObjection } from "@fx/core/src/work-items/personObjection.js";
import { readPersonRemovalHold } from "@fx/core/src/work-items/queueRemovalHold.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { notJobFailedSql } from "@fx/core/src/work-items/jobFailed.js";
import { reportError } from "@fx/telemetry";
import { PUBLISH_STOP_CODES } from "@fx/core/src/repos/refusedUpdate.js";
import type { AdvanceStartArgs } from "./advance.js";
import { createSiblingConflictWake } from "./siblingConflictWake.js";

/**
 * The merge gate asks itself again. A pull request that is not open yet, or whose checks have not finished, makes the gate answer `ready_human_merges` with a
 * reason that time clears (`TRANSIENT_GATE_REASONS`). Nothing then asked again, so the item sat there until a person pressed "Check the merge". This is that
 * press, made by the event that clears the reason: the public pull request opened, or a check of it finished green. The webhook calls it; for an event that never
 * came, the backstop sweep asks once (`sweepMissedGateAsks`).
 *
 * It is the gate and nothing else. It starts the same review-stage workflow the person's press starts, under the approval the item already has, and the reviewers'
 * rows of the head are found by their keys, so no reviewer runs again. A head that moved since the gate answered is a new review, not this: it is left alone.
 *
 * Idempotent. The claim is one waiting fact (`stage_waiting`, stage `review`, code `gate_reask`) keyed by the gate answer it is for; a replayed delivery, a second
 * check finishing, or two deliveries at once find it and start nothing. The workflow then writes a new gate answer, which is what the next event is judged against.
 * The fact is also what keeps the item visible if the workflow dies: a wait nothing refreshes shows up in the stalled list.
 */

export const GATE_REASK_CODE = "gate_reask";

/** The gate stops that a new commit on the public pull request can clear: the head it named, and the overlap with a main it was behind. */
const AFTER_PUBLISH_REASONS: readonly string[] = ["public_head_not_reviewed", "public_head_unrecorded", "overlap_unreviewed"];

/**
 * The review stage's entry, as far as the approval decision reads it: an item at "Review passed", approved by the person who pressed Build or Check the merge.
 * The approval is read from `origin`: an approved proposal first makes one card, that card is retired (`superseded:<new item>`) and the real item replaces it, and the
 * approval request stays on the retired card. Reading only the item's own requests found none for every approved-proposal item, so a green check never re-asked it.
 */
const GATE_ENTRY: StageGateEntry = Object.freeze({
  stage: "review",
  itemStages: Object.freeze(["review_passed"]) as readonly string[],
  approval: Object.freeze({ kind: "advance_work_item", from: "origin" }) as { kind: "advance_work_item"; from: "origin" },
  needsSpec: false,
  runKeyLikes: (): string[] => [],
  startedRunsOk: true,
  progressKinds: Object.freeze([]) as readonly string[],
});

/** After a publish the item may also stand at PR open, where the started advance reviews the new head first. */
const AFTER_PUBLISH_ENTRY: StageGateEntry = Object.freeze({ ...GATE_ENTRY, itemStages: Object.freeze(["pr_opened", "review_passed"]) as readonly string[] });

export { MOVED_ON_KINDS };

export type GateReaskOutcome = { started: true } | { started: false; reason: string };

export interface GateReaskDeps {
  startAdvance: ((args: AdvanceStartArgs) => Promise<void>) | null;
  log?: (line: string) => void;
}

type TakeBack = { seq: string; ask: string; head_sha: string | null; pr_number: number | null };

/**
 * The platform's own record that it is taking back (or took back) the item's newest arm (holdDisarm.ts). Null once a removal is something else: a second delivery
 * since, a person's Remove press, the queue's success, or the pull request queued again.
 */
async function readTakeBack(client: PoolClient, accountId: string, workItemId: string): Promise<TakeBack | null> {
  const found = (
    await client.query<TakeBack>(
      `SELECT h.seq, substr(h.dedupe_key, length($4) + 1) AS ask, a.head_sha, a.pr_number
         FROM (SELECT seq, head_sha, pr_number FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' ORDER BY seq DESC LIMIT 1) a
         JOIN work_item_driver_events h ON h.account_id = $1 AND h.work_item_id = $2 AND h.kind = 'platform_check' AND h.code = $3 AND starts_with(h.dedupe_key, $4) AND split_part(h.dedupe_key, ':', 4) = a.seq::text
        ORDER BY h.seq DESC LIMIT 1`,
      [accountId, workItemId, GATE_ASK_HELD, TAKE_BACK_ASK_KEY],
    )
  ).rows[0];
  if (found === undefined) return null;
  const since = (
    await client.query<{ kind: string; code: string | null; reasons: string[] | null }>(
      `SELECT kind, code, reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND seq > $3
          AND ((kind = 'merge_dequeued' AND code IS DISTINCT FROM $4) OR (kind = 'platform_check' AND code = ANY($5::text[]))) ORDER BY seq`,
      [accountId, workItemId, found.seq, PLATFORM_HOLD_CODE, [HOLD_SEEN.queuedAgain, HOLD_SEEN.stillArmed]],
    )
  ).rows;
  const other = since.length > 1 || since.some((e) => e.kind !== "merge_dequeued" || e.reasons?.includes(ACTOR_YOU) === true || DEQUEUE_SUCCESS_CODES.includes(e.code ?? ""));
  return other ? null : found;
}

/** The most stuck items one backstop pass starts, over every account. */
export const MISSED_ASK_STARTS_PER_PASS = 5;

/**
 * An item the backstop may ask about again: its newest driver fact is at least half an hour old (nothing is on its way) and at most seven days old (an older one
 * is a person's to press), and no run of it is going. SQL over `work_items w`.
 */
const MISSED_ASK_WINDOW_SQL = `(SELECT max(f.created_at) FROM work_item_driver_events f WHERE f.account_id = w.account_id AND f.work_item_id = w.id)
        BETWEEN now() - interval '7 days' AND now() - interval '30 minutes'
    AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id AND r.status IN ('pending', 'running', 'paused'))`;

/**
 * The account's items at "Review passed" whose gate answered "a person merges" and that the backstop has not asked about for that answer. Which reasons may be
 * asked about, and every hold, is decided by `reaskMergeGate`.
 */
export async function findMissedGateAsks(client: PoolClient, accountId: string): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT w.id
       FROM work_items w
       CROSS JOIN LATERAL (SELECT e.seq, e.code FROM work_item_driver_events e WHERE e.account_id = w.account_id AND e.work_item_id = w.id AND e.kind = 'merge_gate' ORDER BY e.seq DESC LIMIT 1) g
      WHERE w.account_id = $1 AND w.stage = 'review_passed' AND w.halted_at IS NULL AND g.code = 'ready_human_merges' AND ${MISSED_ASK_WINDOW_SQL}
        AND NOT EXISTS (SELECT 1 FROM work_item_driver_events c WHERE c.account_id = w.account_id AND c.work_item_id = w.id AND c.kind = 'stage_waiting' AND c.code = $2 AND c.dedupe_key = 'reask:sweep:' || g.seq)
      ORDER BY w.created_at, w.id`,
    [accountId, GATE_REASK_CODE],
  );
  return rows.map((r) => r.id);
}

/** The backstop for an answer whose event never came or is gone: each found item is asked through `reaskMergeGate`, until the pass has started its few. */
export async function sweepMissedGateAsks(runnerPool: Pool, deps: GateReaskDeps, targets: ReadonlyArray<{ accountId: string; workItemId: string }>): Promise<number> {
  let started = 0;
  for (const target of targets) {
    if (started >= MISSED_ASK_STARTS_PER_PASS) break;
    try {
      if ((await reaskMergeGate(runnerPool, deps, { ...target, sweep: true })).started) started += 1;
    } catch {
      // fx-swallow-ok: a fixed-code line; one item that cannot be read must not stop the others, and the next pass asks again
      console.warn(JSON.stringify({ event: "gate_reask.sweep_failed", work_item_id: target.workItemId }));
    }
  }
  return started;
}

/**
 * `sweep`: the backstop asking with no event, for a recent answer nothing else will ask about. It also asks where passes are missing for the head, and leaves a
 * held item alone (no held-start record, which would start it later whatever its age).
 *
 * `dequeued` (D#519 MQ4-e1-b, C6-e1-3): the wake is GitHub taking the item's public pull request out of its merge queue. The item is not re-queued: the gate is asked, and a pull
 * request that conflicts is answered `merge_conflict` BEFORE any merge or enqueue call, which starts the item's conflict round. A person's removal, or a success, wakes nothing.
 * Where the platform took the arm back itself (`readTakeBack`), that record is what is asked from, whether or not GitHub's removal arrives and whatever it says, and
 * the sweep and the delivery share one claim.
 */
export async function reaskMergeGate(runnerPool: Pool, deps: GateReaskDeps, input: { accountId: string; workItemId: string; dequeued?: boolean; labelLook?: boolean; labelCheck?: boolean; status?: string; checkRunId?: string; publishedHead?: string; opened?: boolean; sweep?: boolean }): Promise<GateReaskOutcome> {
  const log = deps.log ?? ((line: string) => console.info(line));
  const { accountId, workItemId } = input;
  const skip = (reason: string): GateReaskOutcome => {
    log(JSON.stringify({ event: "gate_reask.skipped", work_item_id: workItemId, reason }));
    return { started: false, reason };
  };
  if (deps.startAdvance === null) return skip("advance_unavailable");

  const planned = await withTenant(runnerPool, accountId, async (client): Promise<{ skip: string; held?: true } | { approval: { id: string; userId: string }; haltEpoch: number }> => {
    const takeBack = input.dequeued === true ? await readTakeBack(client, accountId, workItemId) : null;
    const gate = takeBack !== null ? { ...takeBack, code: null, reasons: null, recent: false } : (
      await client.query<{ seq: string; code: string | null; reasons: string[] | null; head_sha: string | null; pr_number: number | null; recent: boolean }>(
        "SELECT seq, code, reasons, head_sha, pr_number, created_at > now() - interval '5 minutes' AS recent FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = $3 ORDER BY seq DESC LIMIT 1",
        [accountId, workItemId, input.dequeued === true ? "merge_dequeued" : "merge_gate"],
      )
    ).rows[0];
    const published = input.publishedHead !== undefined;
    // After a publish there may be no answer of the gate to go by: the item was just brought back to PR open (resumeAfterRefusedUpdate), or the gate never judged it.
    // The stage check below still decides, and the review driver and the gate judge everything.
    // Not after a FIRST publish: without an answer of the gate the review is still running (a publish comes before it), and a second advance would review beside it.
    const unjudged = published && input.opened !== true && (!gate ||(await client.query("SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 AND stage = 'pr_opened'", [accountId, workItemId])).rows.length > 0);
    if (takeBack !== null || unjudged) {
      // Nothing about a delivery, or about an earlier answer, is asked.
    } else if (input.dequeued === true) {
      if (!gate || removedByPerson(gate.reasons ?? []) || DEQUEUE_SUCCESS_CODES.includes(gate.code ?? "")) return { skip: "not_a_conflict_removal" };
    } else if (input.publishedHead !== undefined) {
      // The platform has just put a new commit on the public pull request. Only a stop that this commit, or time, can clear is asked about again; the gate then judges everything itself.
      const blocking = blockingReasons(gate?.reasons ?? []);
      if (!gate || gate.code !== "ready_human_merges" || blocking.length === 0) return { skip: "not_at_gate" };
      // A first publish clears one thing: the gate had found no public pull request.
      if (input.opened === true && !blocking.includes("public_pr_not_open")) return { skip: "not_cleared_by_publish" };
      if (!blocking.every((r) => AFTER_PUBLISH_REASONS.includes(r) || TRANSIENT_GATE_REASONS.includes(r) || isMergeHoldReason(r))) return { skip: "not_cleared_by_publish" };
    } else if (input.status !== undefined) {
      // Asked only so that the gate writes the commit's status again: any answer of its own will do.
      if (!gate) return { skip: "not_at_gate" };
    } else {
      if (!gate || gate.code !== "ready_human_merges") return { skip: "not_at_gate" };
      // Only a stop that time clears. A gate answer with any other reason still blocks (fail closed: a code this list has never heard of is not transient).
      const blocking = blockingReasons(gate.reasons ?? []);
      // The acceptance tester's `unverifiable` clears once CI is green with every suite run (the gate covers it), so a check finishing asks again.
      // Only a label coming off (or a finished check run of the repository, in case that delivery was lost) asks about a label hold again. Never a commit status:
      // the gate posts one itself, so its own delivery would ask again for ever.
      // A pull request with many checks, held for days, would otherwise run the gate once a check to hear the same: a check looks only at an answer a few minutes old.
      if (blocking.includes("label_hold") && (input.labelLook !== true || (input.labelCheck === true && gate.recent === true))) return { skip: "held_by_label" };
      if (blocking.length === 0 || !blocking.every((r) => TRANSIENT_GATE_REASONS.includes(r) || isMergeHoldReason(r) || r === "verdict_not_pass_acceptance_tester" || (input.checkRunId !== undefined && r.startsWith("check_")) || (input.sweep === true && r.startsWith("missing_run_")))) return { skip: "not_transient" };
    }
    if (input.sweep === true) {
      if ((await client.query(`SELECT 1 FROM work_items w WHERE w.account_id = $1 AND w.id = $2 AND ${MISSED_ASK_WINDOW_SQL}`, [accountId, workItemId])).rows.length === 0) return { skip: "not_due" };
      // What a person said since, or before, that answer: a change they asked for that still stands, or their own removal from the merge queue.
      const head = gate!.head_sha ?? "";
      if ((await readStandingObjection(client, accountId, workItemId, head)) !== null) return { skip: "changes_requested" };
      if ((await readPersonRemovalHold(client, accountId, workItemId, head)) !== null) return { skip: "removed_by_person" };
    }
    if (!unjudged) {
      // Sending a refused update records the merge of the default branch and, before that, the refusal itself: neither means the item moved on. Any other stop does.
      // The platform's own merge of the default branch (`base_synced`) means that for no caller: the gate and the review driver judge the merged head themselves.
      const movedKinds =published ? MOVED_ON_KINDS.filter((k) => k !== "pr_head_pushed") : MOVED_ON_KINDS;
      const moved = await client.query(
        "SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = ANY($3::text[]) AND seq > $4 AND NOT (kind = 'escalated' AND code IS NOT NULL AND code = ANY($5::text[])) AND NOT (kind = 'pr_head_pushed' AND code IS NOT DISTINCT FROM $6::text) AND " + notJobFailedSql("code") + " LIMIT 1",
        [accountId, workItemId, [...movedKinds, ...(input.dequeued === true ? ["merge_enqueued"] : []), ...(takeBack !== null ? ["merge_gate"] : [])], gate!.seq, published ? PUBLISH_STOP_CODES : [], BASE_SYNCED],
      );
      if (moved.rows.length > 0) return { skip: "moved_on" };
    }
    // A status write asks under its own key and number: it may be asked a few times for one answer, and never uses up the ask a later green check needs.
    // A passed check-only run has its own claim: an identical gate answer is not recorded again, and a second pass must still be asked about.
    const answerKey = (input.publishedHead !== undefined ? `publish:${input.publishedHead}` : undefined) ?? input.status ?? (input.checkRunId !== undefined ? `check:${input.checkRunId}` : takeBack !== null ? `arm:${takeBack.ask}` : `${input.dequeued === true ? "dq:" : ""}${input.sweep === true ? "sweep:" : ""}${gate!.seq}`);
    const approved = await stageApprovalGate(client, accountId, workItemId, published ? AFTER_PUBLISH_ENTRY : GATE_ENTRY);
    if ("skip" in approved) return approved;
    // A stop, an open spending question or the dial holds this like any automatic start. The sweep asks once when it is gone (heldStarts.ts).
    if ((await readRestackHold(client, accountId, workItemId)) !== null) {
      if (input.sweep === true) return { skip: "held" };
      // A take-back's ask is already on record, under its own key.
      if (takeBack === null) await recordHeldStart(client, accountId, { workItemId, code: GATE_ASK_HELD, dedupeKey: `held:${input.labelLook === true && (gate!.reasons ?? []).includes("label_hold") ? "label:" : ""}${answerKey}` });
      return { skip: "held", held: true };
    }
    // The claim: one per gate answer.
    const claimed = await recordDriverEvent(client, accountId, {
      workItemId,
      kind: "stage_waiting",
      stage: "review",
      code: GATE_REASK_CODE,
      attempt: 0,
      dedupeKey: `reask:${answerKey}`,
      ...(unjudged ? { headSha: input.publishedHead! } : gate!.head_sha !== null ? { headSha: gate!.head_sha } : {}),
      ...(!unjudged && gate!.pr_number !== null ? { prNumber: gate!.pr_number } : {}),
    });
    if (!claimed.recorded) return { skip: "already_asked" };
    return { approval: approved.approval, haltEpoch: approved.haltEpoch };
  });
  if ("skip" in planned) {
    if (planned.held === true) await markWorkPending("stage-resume-sweep");
    return skip(planned.skip);
  }

  try {
    await deps.startAdvance({ accountId, userId: planned.approval.userId, workItemId, actionId: planned.approval.id, haltEpoch: planned.haltEpoch });
  } catch (err) {
    // fx-swallow-ok: the claim stands, so the item shows as a wait nothing refreshes and a person's press asks again; the webhook delivery itself is already committed
    reportError(err, { stage: "advance.gate_reask" });
    return skip("start_failed");
  }
  log(JSON.stringify({ event: "gate_reask.started", work_item_id: workItemId }));
  return { started: true };
}

export const GATE_REASK_MAX_ITEMS = 20;

/** What a delivery says may now be ready: the repository it is about (full name), the pull requests it names and the head it is for. */
export interface GateWake {
  repoFullName: string;
  prNumbers: number[];
  headSha: string | null;
  /** D#519 MQ4-e1-b: the delivery is GitHub removing the pull request from its merge queue (see `reaskMergeGate`). */
  dequeued?: boolean;
  /** A hold label came off, or a check run of the repository finished: the only deliveries that may ask about a label hold again. */
  labelLook?: boolean;
  /** `labelLook` is from a finished check run, not from the label coming off: while a label holds, one such look every few minutes is enough. */
  labelCheck?: boolean;
  /** The delivery is a hold label being set: nothing is asked; what GitHub already holds of the merge is taken back (holdDisarm.ts). */
  labeled?: boolean;
  /** A pull request was merged or closed: a part of a split change may now have to give up its place at GitHub (holdDisarm.ts). Nothing is asked of the gate. */
  closed?: boolean;
}

/**
 * The items this delivery may have made ready: the item whose PUBLIC pull request it is (the platform's own record of the pull request it opened, or the head it
 * last pushed), and, for a repository that is not paired, the item whose gate answer was for this pull request of this repository. Only items at "Review passed".
 */
export async function findGateReaskCandidates(pool: Pool, target: { accountId: string; repoId: string }, wake: GateWake): Promise<string[]> {
  if (wake.prNumbers.length === 0 && wake.headSha === null) return [];
  return withTenant(pool, target.accountId, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT w.id
         FROM work_items w
        WHERE w.account_id = $1 AND w.stage = 'review_passed' AND w.halted_at IS NULL
          AND (
            EXISTS (SELECT 1 FROM plane_pushes p
                     WHERE p.account_id = w.account_id AND p.work_item_id = w.id AND lower(p.code_repo) = lower($2)
                       AND (p.pr_number = ANY($3::int[]) OR (p.head_sha IS NOT NULL AND p.head_sha = $4::text)))
            OR (w.repo_id = $5 AND EXISTS (SELECT 1 FROM work_item_driver_events e
                     WHERE e.account_id = w.account_id AND e.work_item_id = w.id AND e.kind = 'merge_gate' AND e.pr_number = ANY($3::int[])))
          )
        ORDER BY w.created_at, w.id
        LIMIT ${GATE_REASK_MAX_ITEMS}`,
      [target.accountId, wake.repoFullName, wake.prNumbers, wake.headSha, target.repoId],
    );
    return rows.map((r) => r.id);
  });
}

/**
 * The worker's facade for the webhook: the items this delivery may have made ready, each asked through `reaskMergeGate`. The pool never leaves this package.
 * Answers how many workflows it started.
 */
export function createGateReask(runnerPool: Pool, deps: GateReaskDeps) {
  async function wakeMergeGate(input: { accountId: string; repoId: string; wake: GateWake }): Promise<number> {
    let started = 0;
    for (const workItemId of await findGateReaskCandidates(runnerPool, input, input.wake)) {
      if ((await reaskMergeGate(runnerPool, deps, { accountId: input.accountId, workItemId, ...(input.wake.dequeued === true ? { dequeued: true } : {}), ...(input.wake.labelLook === true ? { labelLook: true } : {}), ...(input.wake.labelCheck === true ? { labelCheck: true } : {}) })).started) started += 1;
    }
    return started;
  }
  // A merge in the repository wakes its other open pull requests that now conflict (siblingConflictWake.ts).
  return { wakeMergeGate, ...createSiblingConflictWake(runnerPool, deps) };
}

export type GateReask = ReturnType<typeof createGateReask>;

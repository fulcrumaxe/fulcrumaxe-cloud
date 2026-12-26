import type { Pool, PoolClient } from "pg";
import { ACTOR_YOU } from "@fx/core/src/work-items/queueIntent.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { DEQUEUE_SUCCESS_CODES, HOLD_SEEN, PLATFORM_HOLD_CODE } from "@fx/core/src/work-items/driverEvents.js";
import { blockingReasons, removedByPerson } from "@fx/core/src/work-items/mergeReadiness.js";
import { stageApprovalGate, type StageGateEntry } from "@fx/core/src/work-items/stageApprovalGate.js";
import { TRANSIENT_GATE_REASONS } from "@fx/core/src/work-items/stalled.js";
import { GATE_ASK_HELD, isMergeHoldReason, MOVED_ON_KINDS, recordHeldStart, TAKE_BACK_ASK_KEY } from "@fx/core/src/work-items/heldStarts.js";
import { readRestackHold } from "@fx/core/src/work-items/restackHold.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { reportError } from "@fx/telemetry";
import type { AdvanceStartArgs } from "./advance.js";
import { createSiblingConflictWake } from "./siblingConflictWake.js";

/**
 * The merge gate asks itself again. A pull request that is not open yet, or whose checks have not finished, makes the gate answer `ready_human_merges` with a
 * reason that time clears (`TRANSIENT_GATE_REASONS`). Nothing then asked again, so the item sat there until a person pressed "Check the merge". This is that
 * press, made by the event that clears the reason: the public pull request opened, or a check of it finished green. The webhook calls it; there is no timer.
 *
 * It is the gate and nothing else. It starts the same review-stage workflow the person's press starts, under the approval the item already has, and the reviewers'
 * rows of the head are found by their keys, so no reviewer runs again. A head that moved since the gate answered is a new review, not this: it is left alone.
 *
 * Idempotent. The claim is one waiting fact (`stage_waiting`, stage `review`, code `gate_reask`) keyed by the gate answer it is for; a replayed delivery, a second
 * check finishing, or two deliveries at once find it and start nothing. The workflow then writes a new gate answer, which is what the next event is judged against.
 * The fact is also what keeps the item visible if the workflow dies: a wait nothing refreshes shows up in the stalled list.
 */

export const GATE_REASK_CODE = "gate_reask";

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

export { MOVED_ON_KINDS };

export type GateReaskOutcome = { started: true } | { started: false; reason: string };

export interface GateReaskDeps {
  startAdvance: ((args: AdvanceStartArgs) => Promise<void>) | null;
  log?: (line: string) => void;
}

type TakeBack = { seq: string; arm_seq: string; head_sha: string | null; pr_number: number | null };

/**
 * The platform's own record that it is taking back (or took back) the item's newest arm (holdDisarm.ts). Null once a removal is something else: a second delivery
 * since, a person's Remove press, the queue's success, or the pull request queued again.
 */
async function readTakeBack(client: PoolClient, accountId: string, workItemId: string): Promise<TakeBack | null> {
  const found = (
    await client.query<TakeBack>(
      `SELECT h.seq, a.seq AS arm_seq, a.head_sha, a.pr_number
         FROM (SELECT seq, head_sha, pr_number FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' ORDER BY seq DESC LIMIT 1) a
         JOIN work_item_driver_events h ON h.account_id = $1 AND h.work_item_id = $2 AND h.kind = 'platform_check' AND h.code = $3 AND h.dedupe_key = $4 || a.seq::text`,
      [accountId, workItemId, GATE_ASK_HELD, TAKE_BACK_ASK_KEY],
    )
  ).rows[0];
  if (found === undefined) return null;
  const since = (
    await client.query<{ kind: string; code: string | null; reasons: string[] | null }>(
      `SELECT kind, code, reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND seq > $3
          AND ((kind = 'merge_dequeued' AND code IS DISTINCT FROM $4) OR (kind = 'platform_check' AND code = $5)) ORDER BY seq`,
      [accountId, workItemId, found.seq, PLATFORM_HOLD_CODE, HOLD_SEEN.queuedAgain],
    )
  ).rows;
  const other = since.length > 1 || since.some((e) => e.kind !== "merge_dequeued" || e.reasons?.includes(ACTOR_YOU) === true || DEQUEUE_SUCCESS_CODES.includes(e.code ?? ""));
  return other ? null : found;
}

/**
 * `dequeued` (D#519 MQ4-e1-b, C6-e1-3): the wake is GitHub taking the item's public pull request out of its merge queue. The item is not re-queued: the gate is asked, and a pull
 * request that conflicts is answered `merge_conflict` BEFORE any merge or enqueue call, which starts the item's conflict round. A person's removal, or a success, wakes nothing.
 * Where the platform took the arm back itself (`readTakeBack`), that record is what is asked from, whether or not GitHub's removal arrives and whatever it says, and
 * the sweep and the delivery share one claim.
 */
export async function reaskMergeGate(runnerPool: Pool, deps: GateReaskDeps, input: { accountId: string; workItemId: string; dequeued?: boolean; status?: string; checkRunId?: string }): Promise<GateReaskOutcome> {
  const log = deps.log ?? ((line: string) => console.info(line));
  const { accountId, workItemId } = input;
  const skip = (reason: string): GateReaskOutcome => {
    log(JSON.stringify({ event: "gate_reask.skipped", work_item_id: workItemId, reason }));
    return { started: false, reason };
  };
  if (deps.startAdvance === null) return skip("advance_unavailable");

  const planned = await withTenant(runnerPool, accountId, async (client): Promise<{ skip: string; held?: true } | { approval: { id: string; userId: string }; haltEpoch: number }> => {
    const takeBack = input.dequeued === true ? await readTakeBack(client, accountId, workItemId) : null;
    const gate = takeBack !== null ? { ...takeBack, code: null, reasons: null } : (
      await client.query<{ seq: string; code: string | null; reasons: string[] | null; head_sha: string | null; pr_number: number | null }>(
        "SELECT seq, code, reasons, head_sha, pr_number FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = $3 ORDER BY seq DESC LIMIT 1",
        [accountId, workItemId, input.dequeued === true ? "merge_dequeued" : "merge_gate"],
      )
    ).rows[0];
    if (takeBack !== null) {
      // Ours: nothing about a delivery is asked of it.
    } else if (input.dequeued === true) {
      if (!gate || removedByPerson(gate.reasons ?? []) || DEQUEUE_SUCCESS_CODES.includes(gate.code ?? "")) return { skip: "not_a_conflict_removal" };
    } else if (input.status !== undefined) {
      // Asked only so that the gate writes the commit's status again: any answer of its own will do.
      if (!gate) return { skip: "not_at_gate" };
    } else {
      if (!gate || gate.code !== "ready_human_merges") return { skip: "not_at_gate" };
      // Only a stop that time clears. A gate answer with any other reason still blocks (fail closed: a code this list has never heard of is not transient).
      const blocking = blockingReasons(gate.reasons ?? []);
      // The acceptance tester's `unverifiable` clears once CI is green with every suite run (the gate covers it), so a check finishing asks again.
      if (blocking.length === 0 || !blocking.every((r) => TRANSIENT_GATE_REASONS.includes(r) || isMergeHoldReason(r) || r === "verdict_not_pass_acceptance_tester" || (input.checkRunId !== undefined && r.startsWith("check_")))) return { skip: "not_transient" };
    }
    const moved = await client.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = ANY($3::text[]) AND seq > $4 LIMIT 1", [accountId, workItemId, [...MOVED_ON_KINDS, ...(input.dequeued === true ? ["merge_enqueued"] : []), ...(takeBack !== null ? ["merge_gate"] : [])], gate!.seq]);
    if (moved.rows.length > 0) return { skip: "moved_on" };
    // A status write asks under its own key and number: it may be asked a few times for one answer, and never uses up the ask a later green check needs.
    // A passed check-only run has its own claim: an identical gate answer is not recorded again, and a second pass must still be asked about.
    const answerKey = input.status ?? (input.checkRunId !== undefined ? `check:${input.checkRunId}` : takeBack !== null ? `arm:${takeBack.arm_seq}` : `${input.dequeued === true ? "dq:" : ""}${gate!.seq}`);
    const approved = await stageApprovalGate(client, accountId, workItemId, GATE_ENTRY);
    if ("skip" in approved) return approved;
    // A stop, an open spending question or the dial holds this like any automatic start. The sweep asks once when it is gone (heldStarts.ts).
    if ((await readRestackHold(client, accountId, workItemId)) !== null) {
      // A take-back's ask is already on record, under its own key.
      if (takeBack === null) await recordHeldStart(client, accountId, { workItemId, code: GATE_ASK_HELD, dedupeKey: `held:${answerKey}` });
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
      ...(gate!.head_sha !== null ? { headSha: gate!.head_sha } : {}),
      ...(gate!.pr_number !== null ? { prNumber: gate!.pr_number } : {}),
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
      if ((await reaskMergeGate(runnerPool, deps, { accountId: input.accountId, workItemId, ...(input.wake.dequeued === true ? { dequeued: true } : {}) })).started) started += 1;
    }
    return started;
  }
  // A merge in the repository wakes its other open pull requests that now conflict (siblingConflictWake.ts).
  return { wakeMergeGate, ...createSiblingConflictWake(runnerPool, deps) };
}

export type GateReask = ReturnType<typeof createGateReask>;

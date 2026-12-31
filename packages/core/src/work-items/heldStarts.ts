import { raisedPastAskSql } from '../decisions/spendAskState.js';
import type { PoolClient } from 'pg';
import { automaticRestartHolds } from '../decisions/childLaunch.js';
import { recordDriverEvent, TAKE_BACK_ASK_KEY } from './driverEvents.js';
import { PRESS_MARK } from '../runActions/press.js';
import { notJobFailedSql } from './jobFailed.js';
import { personAskedSql, readRestackHold, type RestackHold } from './restackHold.js';

/**
 * Two more starts nobody presses for, the merge gate asked again and the restart after a setup request's check passed, wait for the same holds as a restack
 * (restackHold.ts `readRestackHold`). What is stored is that such a start was held, so the parked-stage sweep can make it once when the hold is gone. Every
 * function needs a `withTenant` transaction.
 */

/** `platform_check` codes of the held starts. */
export const GATE_ASK_HELD = 'gate_ask_held';
/** The dedupe key prefix of an ask made because GitHub did not take a hold's status: the gate is asked again whatever it answered. */
export const STATUS_ASK_KEY = 'held:status:';
/** How many times one commit's status write is asked for again. */
export const STATUS_WRITE_TRIES = 5;
export const SETUP_RESTART_HELD = 'setup_restart_held';
export const SIBLING_ASK_HELD = 'sibling_ask_held';
/** A held restart that can never be filed by itself. */
export const SETUP_RESTART_ENDED = 'setup_restart_ended';
export { TAKE_BACK_ASK_KEY };

/** Facts that say the review or a fix moved on after the gate answered: the gate's answer is then not the newest word on the item. */
export const MOVED_ON_KINDS: readonly string[] = Object.freeze(['pr_head_pushed', 'review_started', 'review_verdicts', 'fix_round_started', 'escalated', 'stopped', 'merged_by_gate']);

/**
 * The hold read at the moment of the merge or enqueue call itself. An open spending question does not hold a merge a person has asked for since it was raised
 * (merging spends nothing); a stop is already lifted by a person's own start, and so is the dial.
 */
export async function readMergeStartHold(client: PoolClient, accountId: string, workItemId: string): Promise<RestackHold | null> {
  const hold = await readRestackHold(client, accountId, workItemId);
  if (hold !== 'spend_question_open') return hold;
  const raised = `(SELECT max(d.raised_at) FROM decision_asks d JOIN work_items w ON w.account_id = d.account_id AND w.id = $2::uuid
      WHERE d.account_id = $1 AND d.decision_type = 'spend_past_envelope' AND d.state IN ('open', 'overdue') AND NOT ${raisedPastAskSql('d')}
        AND (d.work_item_id = w.id OR (w.planned_pr_key IS NOT NULL AND w.follow_up_id IS NULL AND d.work_item_id = w.parent_id)))`;
  const pressed = await client.query(`${personAskedSql('$1', '$2::uuid', raised)} LIMIT 1`, [accountId, workItemId]);
  if (pressed.rows.length === 0) return hold;
  return (await automaticRestartHolds(client, accountId, workItemId)) ? null : 'start_needs_person';
}

/** The gate's reason code for a hold, and back. */
export const mergeHoldReason = (hold: RestackHold): string => `held_${hold}`;
export const isMergeHoldReason = (reason: string): boolean => Object.hasOwn(WHY, reason.replace(/^held_/, '')) && reason.startsWith('held_');

export interface HeldStart {
  workItemId: string;
  code: typeof GATE_ASK_HELD | typeof SETUP_RESTART_HELD | typeof SIBLING_ASK_HELD;
  /** Names what is waiting (the gate answer, the setup request), so it is recorded once. */
  dedupeKey: string;
}

export async function recordHeldStart(client: PoolClient, accountId: string, held: Omit<HeldStart, 'code'> & { code: HeldStart['code'] | typeof SETUP_RESTART_ENDED }): Promise<void> {
  await recordDriverEvent(client, accountId, { ...held, kind: 'platform_check' });
}

/**
 * The held starts still to be made, for one item or (`workItemId` null) the account. One is over once any start of the item was asked for after it (a person's
 * press, or the restart the sweep filed); a held gate question also once the gate answered again, was asked, or the item moved on.
 */
export async function readHeldStarts(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string | null): Promise<HeldStart[]> {
  const { rows } = await client.query<HeldStart>(
    `SELECT h.work_item_id AS "workItemId", h.code, h.dedupe_key AS "dedupeKey"
       FROM work_item_driver_events h JOIN work_items w ON w.account_id = h.account_id AND w.id = h.work_item_id
      WHERE h.account_id = $1 AND ($2::uuid IS NULL OR h.work_item_id = $2) AND h.kind = 'platform_check' AND h.code IN ($3, $4, $6)
        AND NOT (h.code = $4 AND EXISTS (SELECT 1 FROM work_item_driver_events x WHERE x.account_id = h.account_id AND x.work_item_id = h.work_item_id AND x.seq > h.seq AND x.kind = 'platform_check' AND x.code = $7))
        AND w.halted_at IS NULL AND w.stage NOT IN ('merged', 'closed', 'closed_unmerged')
        AND NOT EXISTS (SELECT 1 FROM run_action_requests q WHERE q.account_id = h.account_id AND q.target_id = h.work_item_id AND q.kind = 'advance_work_item' AND q.created_at > h.created_at)
        AND (h.code <> $3 OR (w.stage = 'review_passed' AND NOT EXISTS (
              SELECT 1 FROM work_item_driver_events e WHERE e.account_id = h.account_id AND e.work_item_id = h.work_item_id AND e.seq > h.seq
                 AND (e.kind = ANY($5::text[]) OR e.kind IN ('merge_gate', 'merge_dequeued') OR (e.kind = 'stage_waiting' AND e.code = 'gate_reask'))
                 AND NOT (e.kind = 'merge_dequeued' AND starts_with(h.dedupe_key, $8)) AND ${notJobFailedSql('e.code')})))
        AND NOT (starts_with(h.dedupe_key, $8) AND EXISTS (SELECT 1 FROM work_item_driver_events n WHERE n.account_id = h.account_id AND n.work_item_id = h.work_item_id AND n.seq > h.seq AND n.kind = 'merge_enqueued'))
      ORDER BY h.work_item_id, h.seq`,
    [accountId, workItemId, GATE_ASK_HELD, SETUP_RESTART_HELD, [...MOVED_ON_KINDS], SIBLING_ASK_HELD, SETUP_RESTART_ENDED, TAKE_BACK_ASK_KEY],
  );
  return rows;
}

const WHY: Readonly<Record<RestackHold, (press: string) => string>> = {
  stopped_by_person: (press) => `you stopped this item at its spending question. It goes on when an owner or admin ${press}`,
  parent_halted: (press) => `the item this pull request is part of was cancelled. It goes on when an owner or admin ${press}`,
  parent_ended: (press) => `the item this pull request is part of is closed or already merged. It goes on when an owner or admin ${press}`,
  spend_question_open: () => 'a spending question about it is not answered yet. It goes on by itself once you raise the limit',
  start_needs_person: (press) => `your settings no longer allow this pull request to be started for you. It goes on by itself if they allow it again, or when an owner or admin ${press}`,
};

const ENDED_SENTENCE = 'The work was not started again by itself: the person who asked for the setup step can no longer start work here. An owner or admin starts it from this card.';

/** Whether a restart was given up and nothing has started the item since. */
async function restartEnded(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM work_item_driver_events x JOIN work_items w ON w.account_id = x.account_id AND w.id = x.work_item_id
      WHERE x.account_id = $1 AND x.work_item_id = $2 AND x.kind = 'platform_check' AND x.code = $3 AND w.halted_at IS NULL AND w.stage NOT IN ('merged', 'closed', 'closed_unmerged')
        AND NOT EXISTS (SELECT 1 FROM run_action_requests q WHERE q.account_id = x.account_id AND q.target_id = x.work_item_id AND q.kind = 'advance_work_item' AND q.created_at > x.created_at) LIMIT 1`,
    [accountId, workItemId, SETUP_RESTART_ENDED],
  );
  return rows.length > 0;
}

export const PRESS_NOT_COUNTED_SENTENCE = 'A start of this item is already requested or running, so a press now is not counted. Press again when it ends.';

/**
 * While a request nobody pressed for is still open, a person's press is answered with that request and leaves no mark of its own, so a hold that waits for them
 * stands. Said on the card, so the press does not just seem to do nothing.
 */
async function pressNotCounted(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM run_action_requests q JOIN work_items w ON w.account_id = q.account_id AND w.id = q.target_id
      WHERE q.account_id = $1 AND q.target_id = $2 AND q.kind = 'advance_work_item' AND q.state IN ('accepted', 'claimed') AND NOT starts_with(q.request_hash, $3)
        AND w.stage NOT IN ('merged', 'closed', 'closed_unmerged') LIMIT 1`,
    [accountId, workItemId, PRESS_MARK],
  );
  return rows.length > 0 && (await readMergeStartHold(client, accountId, workItemId)) !== null;
}

/** The card's sentence while something is held for a person, or null. */
export async function readStartHoldSentence(client: PoolClient, accountId: string, workItemId: string): Promise<string | null> {
  const sentence = await readHeldSentence(client, accountId, workItemId);
  if (!(await pressNotCounted(client, accountId, workItemId))) return sentence;
  return sentence === null ? PRESS_NOT_COUNTED_SENTENCE : `${sentence} ${PRESS_NOT_COUNTED_SENTENCE}`;
}

/** A follow-up under way whose source item a person closed (migration 1272 starts nothing for it): said as soon as that is so, whether or not a start was held. */
async function sourceClosedSentence(client: PoolClient, accountId: string, workItemId: string): Promise<string | null> {
  const { rows } = await client.query<{ stage: string }>(
    `SELECT w.stage FROM work_items w WHERE w.account_id = $1 AND w.id = $2 AND w.follow_up_id IS NOT NULL
        AND w.stage NOT IN ('triaged', 'merged', 'closed', 'closed_unmerged') AND work_item_start_block(w.id) = 'parent_ended'`,
    [accountId, workItemId],
  );
  if (rows.length === 0) return null;
  const open = ['pr_opened', 'changes_requested', 'review_passed'].includes(rows[0]!.stage);
  return `The item this follow-up came from was closed, so nothing more is built, reviewed or merged for it by itself.${open ? ' Its pull request stays for you.' : ''}`;
}

async function readHeldSentence(client: PoolClient, accountId: string, workItemId: string): Promise<string | null> {
  const closed = await sourceClosedSentence(client, accountId, workItemId);
  if (closed !== null) return closed;
  const held = (await readHeldStarts(client, accountId, workItemId))[0];
  if (held === undefined) return (await restartEnded(client, accountId, workItemId)) ? ENDED_SENTENCE : null;
  const hold = await readRestackHold(client, accountId, workItemId);
  if (hold === null) return null;
  return held.code !== SETUP_RESTART_HELD
    ? `The merge check is not being run again by itself: ${WHY[hold]('presses Check the merge')}.`
    : `The work is not being started again by itself: ${WHY[hold]('starts it from this card')}.`;
}

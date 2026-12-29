/**
 * An UPDATE of an open public pull request that was refused because a main branch had moved on (`base_diverged`, `public_tip_moved`). Nothing of the push row
 * changes on such a refusal (it stays `pr_opened`), so what is refused is read from the newest update attempt. One SQL, shared by the card, the button, the
 * worker's wake and the lists it walks, so they cannot disagree.
 */

import type { PoolClient } from 'pg';
import { REPUBLISH_BRANCH_CHANGED, REPUBLISH_FAILED, REPUBLISH_NO_RECORD, REPUBLISH_TIP_MOVED } from '../work-items/baseSync.js';
import { notJobFailedSql } from '../work-items/jobFailed.js';
import { recordStage } from '../work-items/recordStage.js';
import { WorkItemHaltedError } from '../work-items/stages.js';

/** On the build's executor run: one automatic update attempt the platform made by itself. Counted to bound them. */
export const UPDATE_WAKE_EVENT = 'plane.update_wake';
/** The most automatic update attempts for one build. A person's press is not counted. */
export const UPDATE_WAKE_LIMIT = 3;

export const REFUSED_UPDATE_CODES: readonly string[] = ['base_diverged', 'public_tip_moved'];

/** The codes a publish of an open pull request records when it stops the item. A later try that fails again records one of them too. */
export const PUBLISH_STOP_CODES: readonly string[] = [REPUBLISH_FAILED, REPUBLISH_TIP_MOVED, REPUBLISH_BRANCH_CHANGED, REPUBLISH_NO_RECORD];

/**
 * After a refused update has reached the public pull request: takes the item out of Needs a person, when that refused publish is why it stands there and nothing else has
 * happened since (no other stop, no person's move, not stopped by a person). It goes to PR open, not to Review passed: nobody has reviewed the new head yet, and the
 * review driver starts from there. The notice of the failed update is shown only in Needs a person, so it goes with this move. True when the item was moved.
 */
export async function resumeAfterRefusedUpdate(client: PoolClient, accountId: string, workItemId: string, sentBy: string): Promise<boolean> {
  // The lock first and the facts in a second statement: a statement that waited for the lock would not see a stop committed while it waited.
  const locked = await client.query("SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 AND stage = 'needs_human' AND halted_at IS NULL FOR UPDATE", [accountId, workItemId]);
  if (locked.rows.length === 0) return false;
  // The stop that parked the item is the event written with the move (the same code and attempt: `code:attempt` beside the move's `code-attempt`). Every stop recorded
  // after it counts, not only the newest, so that a later publish stop cannot cover another one.
  const { rows } = await client.query<{ parked_by: string; since: number }>(
    `SELECT t.source_ref AS parked_by,
            (SELECT count(*)::int FROM work_item_driver_events o WHERE o.account_id = $1 AND o.work_item_id = $2 AND o.kind IN ('escalated', 'stopped') AND o.seq > p.seq
                AND (o.code IS NULL OR NOT (o.code = ANY($3::text[]))) AND ${notJobFailedSql('o.code')}) AS since
       FROM (SELECT source_ref FROM work_item_transitions WHERE account_id = $1 AND work_item_id = $2 AND to_stage = 'needs_human' ORDER BY at DESC LIMIT 1) t
       JOIN work_item_driver_events p ON p.account_id = $1 AND p.work_item_id = $2 AND p.kind = 'escalated' AND p.dedupe_key = regexp_replace(t.source_ref, '-', ':')`,
    [accountId, workItemId, PUBLISH_STOP_CODES],
  );
  const r = rows[0];
  if (!r || r.since > 0 || !PUBLISH_STOP_CODES.some((code) => r.parked_by.startsWith(`${code}-`))) return false;
  try {
    return (await recordStage(client, { workItemId, toStage: 'pr_opened', at: new Date(), source: 'control_plane', sourceRef: `update_sent:${sentBy}` })).recorded;
  } catch (err) {
    // The lock above reads only an item that is not stopped. Should the move meet a stop all the same, the item stays stopped and the send, recorded in this same transaction, still counts.
    if (err instanceof WorkItemHaltedError) return false;
    throw err;
  }
}

/**
 * A lateral subquery over the push row `p`: one row when the newest update attempt of `p` ended with one of those refusals and nothing has replaced it. An attempt
 * that was cut off (a crashed sandbox, a restart) says nothing about the refusal before it, which therefore still stands. The
 * attempt must be of the item's newest finished cloud build (a later build publishes itself), and not of a round a person's Replace started or a
 * merge-conflict round (each is judged by its own rules).
 */
export const REFUSED_UPDATE_SQL = `LATERAL (
  SELECT u.outcome AS code, u.head, u.base, u.build_run, u.finished_at
    FROM (SELECT a.outcome, a.finished_at, r.envelope->'publish'->>'private_head' AS head, r.envelope->'publish'->>'private_base' AS base, r.parent_run_id AS build_run
            FROM plane_push_attempts a JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
           WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'fix_round' AND NOT (a.finished_at IS NOT NULL AND a.outcome IS NOT DISTINCT FROM 'hook_crashed')
           ORDER BY a.attempt_no DESC LIMIT 1) u
   WHERE p.state = 'pr_opened' AND u.finished_at IS NOT NULL AND u.outcome IN (${REFUSED_UPDATE_CODES.map((c) => `'${c}'`).join(', ')}) AND u.head IS NOT NULL AND u.base IS NOT NULL
     AND u.build_run = (SELECT e.id FROM agent_runs e WHERE e.account_id = p.account_id AND e.work_item_id = p.work_item_id AND e.role = 'executor' AND e.status = 'succeeded' AND e.runtime = 'production' ORDER BY e.created_at DESC, e.id LIMIT 1)
     AND NOT EXISTS (SELECT 1 FROM run_events v WHERE v.account_id = p.account_id AND v.run_id = u.build_run AND (v.kind = 'plane.replace_round' OR (v.kind = 'plane.fix_base' AND v.payload->>'conflict' = 'true')))
)`;

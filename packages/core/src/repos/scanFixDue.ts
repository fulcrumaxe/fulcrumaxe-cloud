import type { PoolClient } from 'pg';
import { automaticRestartHolds } from '../decisions/childLaunch.js';
import { readStartBlock } from '../work-items/startBlock.js';
import { PUBLISH_ATTEMPT_LIMIT, readPlanePush, type PlaneRefusalEntry } from './planePushRecord.js';

/**
 * The one automatic fix round for a first publish the scan refused. Nothing is stamped: whether it is due is read from the rows as they are. The driver starts
 * the round from this answer and the card words it from the same one.
 */

/** The refusals a change to the files can clear. `scan_identity_mismatch` is not one: no edit changes it. */
export const SCAN_FIXABLE: readonly string[] = ['scan_refused', 'private_path_change'];

/**
 * The refusals to fix, or null when no automatic round is due. Due: the item is in review and the product may start work on it by itself (not halted, not stopped by a
 * person, the automatic start still holds), its public change was never published and was refused by the scan, this is the first such refusal since the latest build
 * start (pushes refused for something else, such as a moved main, do not count), another push is left to try, and no executor run has run since the refused one. A run
 * the spending limit denied, or one cancelled before it could run (no capacity, placement changed), is not a round. Must run in a `withTenant` transaction.
 */
export async function readScanFixDue(client: PoolClient, accountId: string, workItemId: string): Promise<PlaneRefusalEntry[] | null> {
  const item = await client.query(
    "SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 AND halted_at IS NULL AND stage IN ('pr_opened', 'changes_requested', 'review_passed')",
    [accountId, workItemId],
  );
  if (item.rows.length === 0) return null;
  const row = await readPlanePush(client, accountId, workItemId);
  if (row === null || row.state !== 'refused' || row.prNumber !== null || row.managedByPersonAt !== null || !SCAN_FIXABLE.includes(row.code ?? '') || row.refusals.length === 0) return null;
  const { rows } = await client.query<{ total: number; scanned_before: number; ran_since: boolean }>(
    `WITH push AS (SELECT a.id, a.created_at, a.attempt_no, COALESCE(a.outcome, r.envelope->'publish'->>'outcome') AS outcome
                     FROM plane_push_attempts a LEFT JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
                    WHERE a.account_id = $1 AND a.plane_push_id = $3 AND a.kind = 'push'),
          newest AS (SELECT id FROM push ORDER BY created_at DESC, attempt_no DESC LIMIT 1),
          built AS (SELECT COALESCE(max(created_at), '-infinity') AS at FROM work_item_transitions WHERE account_id = $1 AND work_item_id = $2 AND to_stage = 'in_progress' AND source_ref LIKE 'build:%')
     SELECT (SELECT count(*) FROM push)::int AS total,
            (SELECT count(*) FROM push, built, newest WHERE push.created_at > built.at AND push.id <> newest.id AND push.outcome = ANY ($4::text[]))::int AS scanned_before,
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.role = 'executor' AND r.status <> 'refused_spend'
                       AND r.created_at > (SELECT max(created_at) FROM push)
                       AND NOT (r.status = 'cancelled' AND EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = r.account_id AND e.run_id = r.id AND e.kind = 'run.status_changed'
                                  AND e.payload->>'to' = 'cancelled' AND e.payload->>'failureReason' IN ('provider_capacity', 'placement_changed')))) AS ran_since`,
    [accountId, workItemId, row.id, SCAN_FIXABLE],
  );
  const seen = rows[0]!;
  if (seen.scanned_before > 0 || seen.total >= PUBLISH_ATTEMPT_LIMIT || seen.ran_since) return null;
  if ((await readStartBlock(client, workItemId)) !== null || !(await automaticRestartHolds(client, accountId, workItemId))) return null;
  return row.refusals;
}

/**
 * Where the scan's standing refusal of this item's change is: the push record's own list while it says refused for something a change to the files can clear, else null.
 * A person's Build again or Request changes is told these, due or not; it is the list the automatic round is told. Must run in a `withTenant` transaction.
 */
export async function readScanRefused(client: PoolClient, accountId: string, workItemId: string): Promise<PlaneRefusalEntry[] | null> {
  const row = await readPlanePush(client, accountId, workItemId);
  return row === null || row.state !== 'refused' || !SCAN_FIXABLE.includes(row.code ?? '') || row.refusals.length === 0 ? null : row.refusals;
}

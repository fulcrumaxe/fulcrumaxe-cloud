import type { PoolClient } from 'pg';
import { BASE_SYNCED } from './baseSync.js';
import { DEQUEUE_SUCCESS_CODES, HEAD_UNKNOWN, answeredDequeueSql, answersPlatformHoldSql, unconfirmedTakeBackSql } from './driverEvents.js';
import { ACTOR_YOU, queuePressSql } from './queueIntent.js';
import { personAskedSql } from './restackHold.js';

/**
 * A person took the item's pull request out of the merge queue and has not pressed for it since: who it was, or null when nothing holds it. While this stands the merge check neither
 * queues nor merges, on any route. Check the merge and Queue again end it (`queuePressSql`). Any other press (Request changes, Build again) ends it only for a real change: a `head` (the
 * item's own head the merge check is judging) that is neither the one taken out nor that head brought up to date by the platform's own base merges (the recorded `base_synced` links).
 * A removal whose head is not known (`head_unknown`: it could not be tied to what was sent) is ended by Check the merge or Queue again only.
 * Answering a spending or start question never does, and nor does a new head, a moved main or a sweep by itself.
 * The removal is read for the item and not for one head or pull request number. GitHub's removals with a reason of its own are not a person's, and nor is a dequeue
 * of ours that GitHub answered with success.
 * A removal nobody can say who made (`unknown`) holds like a person's, and so does one that may be a take-back of ours that was never confirmed.
 */
export async function readPersonRemovalHold(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, head: string | null = null): Promise<'you' | 'person' | 'unknown' | null> {
  return (await newestHeld(client, accountId, workItemId, head))?.by ?? null;
}

/** Whether the removal that holds follows a take-back of ours that was never confirmed: the card says so. Never where our dequeue was answered. */
export async function readUnconfirmedRemoval(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  return (await newestHeld(client, accountId, workItemId, null))?.unconfirmed === true;
}

async function newestHeld(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, head: string | null): Promise<{ by: 'you' | 'person' | 'unknown'; unconfirmed: boolean } | null> {
  const { rows } = await client.query<{ reasons: string[]; unconfirmed: boolean }>(
    `SELECT r.reasons, (${unconfirmedTakeBackSql('r')} AND NOT EXISTS (SELECT 1 FROM work_item_driver_events h WHERE ${answeredDequeueSql('h', 'r')})) AS unconfirmed FROM work_item_driver_events r
      WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.kind = 'merge_dequeued' AND NOT (COALESCE(r.code, '') = ANY($3::text[])) AND (r.reasons && $4::text[] OR ${unconfirmedTakeBackSql('r')})
        AND NOT ${answersPlatformHoldSql('r')}
        AND NOT ${queuePressSql('r.account_id', 'r.work_item_id', 'r.pr_number', 'r.head_sha', 'r.created_at')}
        AND NOT (COALESCE(r.head_sha <> $5::text, false) AND NOT ($7 = ANY(r.reasons))
          AND NOT EXISTS (WITH RECURSIVE same(sha) AS (
                SELECT r.head_sha
                UNION
                SELECT m.head_sha FROM work_item_driver_events m JOIN same ON m.dedupe_key = $6 || ':' || same.sha || '..' || m.head_sha
                 WHERE m.account_id = r.account_id AND m.work_item_id = r.work_item_id AND m.kind = 'pr_head_pushed' AND m.code = $6)
              SELECT 1 FROM same WHERE same.sha = $5::text)
          AND EXISTS (${personAskedSql('r.account_id', 'r.work_item_id', 'r.created_at')}
                   AND NOT (COALESCE(q.idempotency_key, '') LIKE ANY (ARRAY['startask:%', 'subitem:%', 'child:%']))))
      ORDER BY r.seq DESC LIMIT 1`,
    [accountId, workItemId, [...DEQUEUE_SUCCESS_CODES], ['actor_user', 'actor_unknown', ACTOR_YOU], head, BASE_SYNCED, HEAD_UNKNOWN],
  );
  const last = rows[0];
  return last === undefined ? null : { by: last.reasons.includes(ACTOR_YOU) ? 'you' : last.reasons.includes('actor_user') ? 'person' : 'unknown', unconfirmed: last.unconfirmed };
}

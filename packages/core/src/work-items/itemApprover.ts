import type { PoolClient } from 'pg';

/**
 * The performed approval an item was started on, and who gave it: the item's own, otherwise the one on the card that was retired into it. An item born from a
 * proposal has its person's "Approve and start" on the card the proposal first made. The record of that replacement (`work_item_supersedes`) is written only by the
 * retire step, in one account; a history row's free text is never read here. It counts only while its person is an owner or admin of the account. Null: nobody's
 * approval. Read under the item's own tenant.
 */
export async function readItemApprover(client: PoolClient, accountId: string, workItemId: string): Promise<{ id: string; userId: string } | null> {
  const { rows } = await client.query<{ id: string; u: string }>(
    `SELECT q.id, substring(q.requested_by from 9) AS u FROM run_action_requests q
      WHERE q.account_id = $1 AND q.kind = 'advance_work_item' AND q.state = 'done' AND q.principal_kind = 'session'
        AND (q.target_id = $2 OR q.target_id IN (SELECT s.old_work_item_id FROM work_item_supersedes s WHERE s.account_id = $1 AND s.root_work_item_id = $2))
        AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = $1 AND 'session:' || m.user_id = q.requested_by AND m.role IN ('owner', 'admin'))
      ORDER BY (q.target_id = $2) DESC, q.finished_at DESC, q.id DESC LIMIT 1`,
    [accountId, workItemId],
  );
  return rows[0] ? { id: rows[0].id, userId: rows[0].u } : null;
}

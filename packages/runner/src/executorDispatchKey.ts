import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";

/**
 * An executor run's dispatch key: `agent_runs.dispatch_pr_number`, which is both the key of the one-live-executor index (0625) and the last
 * part of the executor sandbox's name. An item with its own issue is keyed on that issue number. A planned piece or a follow-up has no issue
 * of its own (it is built under its parent's), so it gets a key of its own here; keyed on the parent's number, all of them shared one sandbox
 * and only one could run at a time.
 */

/** Above every GitHub issue number (a 32-bit signed integer), and at most ten digits, so a piece's sandbox name is no longer than a name can already be. */
const PIECE_KEY_FLOOR = 2 ** 31;
const PIECE_KEY_CEILING = 10 ** 10;

/** The key of a piece: the same for every run of the item, taken from its id. */
export function pieceDispatchKey(workItemId: string): number {
  const hash = createHash("sha256").update(workItemId).digest().readUIntBE(0, 6);
  return PIECE_KEY_FLOOR + (hash % (PIECE_KEY_CEILING - PIECE_KEY_FLOOR));
}

/** The key a NEW executor run of this item is dispatched under, given the issue number the caller built it from. */
export async function executorDispatchKey(pool: Pool, p: { accountId: string; workItemId: string; issueNumber: number }): Promise<number> {
  const { rows } = await withTenant(pool, p.accountId, (client) =>
    client.query<{ piece: boolean }>("SELECT planned_pr_key IS NOT NULL AS piece FROM work_items WHERE account_id = $1 AND id = $2", [p.accountId, p.workItemId]),
  );
  return rows[0]?.piece ? pieceDispatchKey(p.workItemId) : p.issueNumber;
}

/**
 * Where a saved sandbox session is: the key of the run that holds it, and whether another item has had that sandbox since. A sandbox that
 * another item used holds that item's checkout, so a session in it is never resumed. Null when the run recorded no key.
 */
export async function sessionSandbox(pool: Pool, p: { accountId: string; sessionRunId: string }): Promise<{ key: number; usedByAnotherItem: boolean } | null> {
  const { rows } = await withTenant(pool, p.accountId, (client) =>
    client.query<{ key: string | null; used: boolean }>(
      `SELECT s.dispatch_pr_number::text AS key,
              EXISTS (SELECT 1 FROM agent_runs o
                       WHERE o.account_id = s.account_id AND o.role = 'executor' AND o.dispatch_repo_id = s.dispatch_repo_id
                         AND o.dispatch_pr_number = s.dispatch_pr_number AND o.work_item_id IS DISTINCT FROM s.work_item_id
                         AND o.created_at >= s.created_at AND (o.sandbox_requested_at IS NOT NULL OR o.status IN ('pending', 'running'))) AS used
         FROM agent_runs s WHERE s.account_id = $1 AND s.id = $2`,
      [p.accountId, p.sessionRunId],
    ),
  );
  const row = rows[0];
  return !row || row.key === null ? null : { key: Number(row.key), usedByAnotherItem: row.used };
}

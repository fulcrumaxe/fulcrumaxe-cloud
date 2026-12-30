import type { PoolClient } from 'pg';
import { readScanFixDue } from '../repos/scanFixDue.js';
import { VERDICT_ROLES } from '../work-items/verdictRoles.js';

/**
 * The run a fix round's receipt and question hang on: the newest succeeded run of a reviewer role. The one round that repairs a refused publish starts before any
 * review, so no reviewer run can exist yet; it hangs on the item's newest succeeded executor run, the one whose publish was refused. The gate and a person's
 * approval of the round both ask here. Undefined when there is no such run. Must run in a `withTenant` transaction.
 */
export async function readFixRoundAnchor(client: PoolClient, accountId: string, workItemId: string): Promise<string | undefined> {
  const roles = (await readScanFixDue(client, accountId, workItemId)) === null ? VERDICT_ROLES : ['executor'];
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM agent_runs WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND role = ANY($3::text[]) AND status = 'succeeded'
      ORDER BY COALESCE(ended_at, created_at) DESC, id DESC LIMIT 1`, [accountId, workItemId, roles]);
  return rows[0]?.id;
}

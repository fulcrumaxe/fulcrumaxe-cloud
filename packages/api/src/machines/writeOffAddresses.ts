// D#6: an operator's step for one case: the Cloudflare account some public names were made in is gone. Removal then has nothing to ask and would refuse for ever, so the names of that account are marked
// as gone, with one audit entry each. Never a customer's button. It runs on the operator's login (platform_ops) and calls nothing outside the database.
import type { Pool } from "pg";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

export interface WrittenOffServer {
  id: string;
  accountId: string;
  name: string;
  status: string;
  domain: string;
}

const FIND = `SELECT id, account_id AS "accountId", name, status, net_domain AS domain FROM managed_servers
  WHERE net_account_id = $1 AND net_domain IS NOT NULL AND net_gone_at IS NULL AND status <> 'deleted' ORDER BY account_id, name, id`;

/**
 * The servers with public names in `oldAccountId`. Without `apply` nothing is changed. `currentAccountId` is what the settings name now: names in that account can still be removed, so it is refused.
 */
export async function writeOffAddresses(pool: Pool, input: { oldAccountId: string; currentAccountId: string | undefined; apply: boolean }): Promise<WrittenOffServer[]> {
  if (!/^[0-9a-f]{32}$/.test(input.oldAccountId)) throw new Error("the old Cloudflare account id is 32 hex characters");
  if (input.oldAccountId === input.currentAccountId) throw new Error("that is the account the settings name now: its names can still be removed, so nothing is written off");
  if (!input.apply) return (await pool.query<WrittenOffServer>(FIND, [input.oldAccountId])).rows;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await markVerifyTransaction(client);
    const { rows } = await client.query<WrittenOffServer>(FIND, [input.oldAccountId]);
    for (const s of rows) {
      await client.query("UPDATE managed_servers SET net_gone_at = now() WHERE id = $1 AND account_id = $2", [s.id, s.accountId]);
      await client.query("SELECT audit_write_system($1, 'operator', 'server.public_address_written_off', $2::jsonb)",
        [s.accountId, JSON.stringify({ server_id: s.id, cloudflare_account_id: input.oldAccountId })]);
    }
    await client.query("COMMIT");
    return rows;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

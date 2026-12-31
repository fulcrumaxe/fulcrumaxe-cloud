// D#6: an operator's step for one case: the Cloudflare account some public names were made in is gone, or its zone was removed and made again (a new zone id). Removal then has nothing to ask and would
// refuse for ever, so those names are marked as gone, with one audit entry each. Never a customer's button. It runs on the operator's login (platform_ops) and calls nothing outside the database.
import type { Pool } from "pg";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

export interface WrittenOffServer {
  id: string;
  accountId: string;
  name: string;
  status: string;
  domain: string;
}

const find = (column: "net_account_id" | "net_zone_id") => `SELECT id, account_id AS "accountId", name, status, net_domain AS domain FROM managed_servers
  WHERE ${column} = $1 AND net_domain IS NOT NULL AND net_gone_at IS NULL AND status <> 'deleted' ORDER BY account_id, name, id`;

/** What is gone, and what is in use now: an account, or a zone. */
export type WriteOff = { kind: "account" | "zone"; oldId: string; currentId: string | undefined; apply: boolean };

const WHAT = {
  account: { column: "net_account_id", id: /^[0-9a-f]{32}$/, unset: "FX_TUNNEL_ACCOUNT_ID is not set: it has to name the account in use now, so nothing is written off" },
  zone: { column: "net_zone_id", id: /^[A-Za-z0-9]{1,64}$/, unset: "the zone in use now is not known, so nothing is written off" },
} as const;

/**
 * The servers with public names in the old account or zone. Without `apply` nothing is changed. `currentId` is what the settings lead to now: names there can still be removed, so it is refused.
 */
export async function writeOffAddresses(pool: Pool, input: WriteOff): Promise<WrittenOffServer[]> {
  const what = WHAT[input.kind];
  if (!what.id.test(input.oldId)) throw new Error(`that is not a Cloudflare ${input.kind} id`);
  // Without it, what is in use can't be told apart from what is gone, and live names could be written off.
  const current = input.currentId?.trim();
  if (!current) throw new Error(what.unset);
  if (input.oldId === current) throw new Error(`that is the ${input.kind} the settings lead to now: its names can still be removed, so nothing is written off`);
  const query = find(what.column);
  if (!input.apply) return (await pool.query<WrittenOffServer>(query, [input.oldId])).rows;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await markVerifyTransaction(client);
    const { rows } = await client.query<WrittenOffServer>(query, [input.oldId]);
    for (const s of rows) {
      await client.query("UPDATE managed_servers SET net_gone_at = now() WHERE id = $1 AND account_id = $2", [s.id, s.accountId]);
      // The customer reads this log: it names their server, not our Cloudflare account.
      await client.query("SELECT audit_write_system($1, 'operator', 'server.public_address_written_off', $2::jsonb)", [s.accountId, JSON.stringify({ server_id: s.id })]);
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

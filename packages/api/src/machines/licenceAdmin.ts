// D#6 (M4): the operator's two steps on licences: give one for a while, and take one back. Never a customer's route. They run on the operator's login (platform_ops), which alone may write the table,
// and each writes one audit entry in the same transaction: who, why and, for a grant, until when; the entry's own time says when. The account reads its audit log, so the words are written for it too.
import type { Pool, PoolClient } from "pg";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";
import { WORKSPACES_MAX_PEOPLE } from "./workspaces.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Grant {
  accountId: string;
  kind: string;
  people: number;
  servers: number;
  until: Date;
  by: string;
  reason: string;
}

const said = (name: string, value: string): string => {
  const v = value.trim();
  if (v === "" || v.length > 200) throw new Error(`${name} is needed, in at most 200 characters`);
  return v;
};

async function inTransaction<T>(pool: Pool, work: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await markVerifyTransaction(client);
    const out = await work(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

const audit = (c: PoolClient, accountId: string, action: string, payload: Record<string, unknown>) =>
  c.query("SELECT audit_write_system($1, 'operator', $2, $3::jsonb)", [accountId, action, JSON.stringify(payload)]);

/** Gives an account a licence until a day. Returns its id. */
export async function grantLicence(pool: Pool, input: Grant): Promise<string> {
  if (!UUID.test(input.accountId)) throw new Error("that is not an account id");
  if (input.kind !== "personal" && input.kind !== "business") throw new Error("kind is personal or business");
  if (!Number.isInteger(input.people) || input.people < 1 || input.people > WORKSPACES_MAX_PEOPLE) throw new Error(`people is a whole number from 1 to ${WORKSPACES_MAX_PEOPLE}`);
  if (!Number.isInteger(input.servers) || input.servers < 1 || input.servers > 1000) throw new Error("servers is a whole number from 1 to 1000");
  if (Number.isNaN(input.until.getTime()) || input.until.getTime() <= Date.now()) throw new Error("until has to be a date and time that is still to come");
  const by = said("by", input.by), reason = said("reason", input.reason);
  return inTransaction(pool, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      "INSERT INTO machine_licences (account_id, kind, people_included, servers_included, source, expires_at) VALUES ($1, $2, $3, $4, 'grant', $5) RETURNING id",
      [input.accountId, input.kind, input.people, input.servers, input.until]);
    const id = rows[0]!.id;
    await audit(c, input.accountId, "licence.granted", { licence_id: id, kind: input.kind, people: input.people, servers: input.servers, until: input.until.toISOString(), by, reason });
    return id;
  });
}

/** Takes a licence back, whatever it came from. Servers made under it are not touched. */
export async function revokeLicence(pool: Pool, input: { licenceId: string; by: string; reason: string }): Promise<{ accountId: string }> {
  if (!UUID.test(input.licenceId)) throw new Error("that is not a licence id");
  const by = said("by", input.by), reason = said("reason", input.reason);
  return inTransaction(pool, async (c) => {
    const { rows } = await c.query<{ accountId: string }>('UPDATE machine_licences SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING account_id AS "accountId"', [input.licenceId]);
    if (rows.length === 0) throw new Error("there is no licence with that id that is still held");
    await audit(c, rows[0]!.accountId, "licence.revoked", { licence_id: input.licenceId, by, reason });
    return rows[0]!;
  });
}

// D#6 (M4): the operator's steps on licences: give one for a while, take one back, and give a bought one again after a dispute was won. Never a customer's route. They run on the operator's login
// (platform_ops), which may not write the table itself: it calls 1281's functions, and each of those writes one audit entry in the same transaction: who, why and, for a grant, until when; the entry's
// own time says when. The account reads its audit log, so the words are written for it too.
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

/** Why a licence was taken back. Only one taken back because of a dispute can be given again. */
export type RevokeCause = "operator" | "refund" | "dispute";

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
      "SELECT machine_licence_grant($1, $2, $3, $4, 'grant', NULL, $5, $6, $7) AS id",
      [input.accountId, input.kind, input.people, input.servers, input.until, by, reason]);
    return rows[0]!.id;
  });
}

/** Takes a licence back, whatever it came from. Servers made under it are not touched, and nothing gives it back. */
export async function revokeLicence(pool: Pool, input: { licenceId: string; by: string; reason: string; cause?: RevokeCause }): Promise<{ accountId: string }> {
  if (!UUID.test(input.licenceId)) throw new Error("that is not a licence id");
  const by = said("by", input.by), reason = said("reason", input.reason);
  return inTransaction(pool, async (c) => {
    const { rows } = await c.query<{ accountId: string | null }>('SELECT machine_licence_revoke($1, $2, $3, $4) AS "accountId"', [input.licenceId, input.cause ?? "operator", by, reason]);
    const accountId = rows[0]!.accountId;
    if (accountId === null) throw new Error("there is no licence with that id that is still held");
    return { accountId };
  });
}

/** After a dispute was won: a new licence in place of the bought one the dispute took back. Once per licence. Returns the new id. */
export async function regrantLicence(pool: Pool, input: { licenceId: string; by: string; reason: string }): Promise<string> {
  if (!UUID.test(input.licenceId)) throw new Error("that is not a licence id");
  const by = said("by", input.by), reason = said("reason", input.reason);
  return inTransaction(pool, async (c) => {
    const { rows } = await c.query<{ id: string }>("SELECT machine_licence_regrant($1, $2, $3) AS id", [input.licenceId, by, reason]);
    return rows[0]!.id;
  });
}

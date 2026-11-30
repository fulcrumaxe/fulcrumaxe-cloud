import type { Pool, PoolClient } from 'pg';
import { withTenant } from '../tenancy/withTenant.js';

/**
 * D#845 ON-22: how many engines are live for the account now. A live engine is a placement (one engine per machine and one per repo); the parked state of a later row is subtracted
 * here, in this one place. Derived from rows on every call, never from a stored count. Names the account itself, on top of row security.
 */
export async function countLiveEnginesInTx(client: PoolClient, accountId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM project_placements WHERE account_id = $1', [accountId]);
  return rows[0]?.n ?? 0;
}

/**
 * FU-367: the one per-account serialization every path that counts live engines against the plan's quantity and then adds one takes first, in the same transaction as its count
 * and insert. Without a lock shared across machines, two placements on different machines both read "one unit free" and both insert. Held to the end of the transaction, so the
 * second writer counts the first's committed row. Taking it twice in one transaction is harmless. Every user of this key goes through this function: do not spell the key elsewhere.
 */
export const engineQuantityLockKey = (accountId: string): string => `engine_quantity:${accountId}`;
export async function lockEngineQuantity(client: Pick<PoolClient, 'query'>, accountId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [engineQuantityLockKey(accountId)]);
}

/** The same count in its own tenant transaction, for a caller that holds only the pool and the principal. */
export function countLiveEngines(ctx: { pool: Pool; principal: { accountId: string; userId: string } }): Promise<number> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, (client) => countLiveEnginesInTx(client, accountId));
}

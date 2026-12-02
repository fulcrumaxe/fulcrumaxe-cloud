import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

/**
 * The database-backed request budgets of the runner routes. One counter row per bucket in `rate_limit_windows`, bumped by `session_rate_limit_check` (0700),
 * the same store the signed-in routes use, so the count is shared by every instance and survives a cold start. The function ties a bucket to the caller's own
 * tenant (`app.account_id`), so the client passed in must be inside a tenant transaction for the same account.
 */

/**
 * Per runner, every route together, per minute. A busy runner makes at most 15 claims (one every 4 s), a heartbeat every 30 s and an events flush every 2 to 5 s for each job it runs,
 * plus the engine bridge's flush (every 2 s) and pulls: roughly 350 a minute with ten jobs at once. 600 leaves room for that and for a retry burst, and still stops a stolen key
 * from hammering the write routes.
 */
export const RUNNER_REQUESTS_PER_MINUTE = 600;

/** A bucket name the database function accepts: lowercase, at most 64 characters. */
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A short stable name for a pair of ids (a runner and a repository), so the bucket name stays inside the 64 character limit. */
export const pairName = (prefix: string, a: string, b: string): string => `${prefix}.${createHash("sha256").update(`${a}:${b}`).digest("hex").slice(0, 32)}`;

/** Counts one use of the bucket and returns null while it is within `limit`, or the seconds to wait. A database failure throws (the caller answers 5xx): never served unlimited. */
export async function takeBudget(client: Pick<PoolClient, "query">, accountId: string, name: string, limit: number, windowSeconds: 60 | 3600): Promise<number | null> {
  if (!NAME.test(name)) throw new Error("takeBudget: bad bucket name");
  const { rows } = await client.query<{ allowed: boolean; retry_after_seconds: number }>("SELECT allowed, retry_after_seconds FROM session_rate_limit_check($1, $2, $3)", [`session:${accountId.toLowerCase()}:${name}:w${windowSeconds}`, limit, windowSeconds]);
  const row = rows[0];
  if (!row) throw new Error("session_rate_limit_check returned no row");
  return row.allowed ? null : Math.max(1, row.retry_after_seconds);
}

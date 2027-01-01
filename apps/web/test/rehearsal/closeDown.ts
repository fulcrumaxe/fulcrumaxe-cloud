/**
 * The end of a rehearsal file: nothing of the app may still be at work, and every connection is closed before the database is stopped. A connection left
 * open gets "terminating connection due to administrator command" (57P01) from the stopping server, with nobody listening: an unhandled error after every
 * case passed. Nothing is swallowed here: what is still at work, or still connected, fails the file by name.
 *
 * No value is imported: the mock of the pool's module loads this file.
 */
import type { Pool } from "pg";
import type { GuardedPools } from "@fx/db/test/support/pool-teardown.js";

interface Socket {
  destroyed: boolean;
  once(event: "close", done: () => void): unknown;
}

export interface Watched {
  pool: Pool;
  /** Every socket the pool has opened. */
  sockets: Set<Socket>;
}

/** To be told of a pool from the moment it is made: `pool.end()` returns before its sockets have closed. */
export function watch(pool: Pool): Watched {
  const sockets = new Set<Socket>();
  pool.on("connect", (client) => {
    const socket = (client as unknown as { connection?: { stream?: Socket } }).connection?.stream;
    if (socket) sockets.add(socket);
  });
  return { pool, sockets };
}

/** Taken when this file is loaded: a case may fake or shorten the timers. */
const later = setTimeout;

/** Asks until the answer is empty, and gives the last one after `ms`. */
async function until(ms: number, left: () => Promise<string[]> | string[]): Promise<string[]> {
  for (let waited = 0; ; waited += 100) {
    const now = await left();
    if (now.length === 0 || waited >= ms) return now;
    await new Promise((done) => void later(done, 100));
  }
}

/** The connections the server still has, but for the one asking. */
async function connected(superuserUrl: string, pools: () => GuardedPools): Promise<string[]> {
  const ask = pools();
  try {
    const found = await ask.create(superuserUrl, "asking").query<{ usename: string; state: string; query: string }>(
      "SELECT usename, state, left(query, 200) AS query FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()",
    );
    return found.rows.map((r) => `${r.usename} (${r.state}): ${r.query}`);
  } finally {
    await ask.stop(() => undefined);
  }
}

/**
 * Ends the app's pools and then the file's own (`endOwn`), and throws if the app was still using one, a socket stayed open, or the server still has a
 * connection. The database is stopped by the caller, whatever this throws.
 */
export async function closeDown(args: { superuserUrl: string; app: readonly Watched[]; endOwn: () => Promise<void>; pools: () => GuardedPools; endMs?: number }): Promise<void> {
  const { superuserUrl, app, endOwn, pools, endMs = 10_000 } = args;
  const busy = await until(30_000, () => app.flatMap(({ pool }, n) => (pool.totalCount > pool.idleCount || pool.waitingCount > 0 ? [`app pool ${n}: ${pool.totalCount - pool.idleCount} in use, ${pool.waitingCount} waiting`] : [])));
  if (busy.length > 0) throw new Error(`the app is still at work after the last case: ${[...busy, ...(await connected(superuserUrl, pools))].join("\n")}`);
  // The file's own first: the mock of the pool's module sees them too, and a pool is ended once.
  await endOwn();
  // `end()` waits for every client in use, one taken since the check above included, so it gets a bound of its own.
  const stuck: string[] = [];
  for (const [n, { pool }] of app.entries()) {
    if ((pool as Pool & { ending?: boolean }).ending) continue;
    let ended = false;
    pool.end().then(() => (ended = true), (error: Error) => ((ended = true), stuck.push(`app pool ${n}: ${error.message}`)));
    stuck.push(...(await until(endMs, () => (ended ? [] : [`app pool ${n}: did not end`]))));
  }
  const open = await until(10_000, () => app.flatMap(({ sockets }, n) => ([...sockets].some((s) => !s.destroyed) ? [`app pool ${n}: a socket did not close`] : [])));
  const left = await until(10_000, () => connected(superuserUrl, pools));
  if (stuck.length > 0 || open.length > 0 || left.length > 0) throw new Error(`still connected before the database stops: ${[...stuck, ...open, ...left].join("\n")}`);
}

import { AsyncLocalStorage } from 'node:async_hooks';
import type { PoolClient } from 'pg';

/**
 * D#6: which verification run the current request belongs to, and the mark that tells the database (migration 1244).
 *
 * The run is held for the async work of one request (`runAsVerify`) and never in a variable two requests share. The mark is
 * `SET LOCAL`, so it ends with its transaction: a pooled connection never carries it to the next request. Every function that
 * opens a transaction calls `markVerifyTransaction` right after `BEGIN` (test/verify-mark-sites.test.ts).
 */
interface VerifyScope {
  runId: string;
  /** Tables the database refused this request a write to. */
  refused: Set<string>;
}

const current = new AsyncLocalStorage<VerifyScope>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` as the work of verification run `runId`: every transaction it opens is marked. `refused` collects what the database
 * refused, also when a route caught the error and answered something else.
 */
export function runAsVerify<T>(runId: string, fn: () => Promise<T>, refused: Set<string> = new Set()): Promise<T> {
  if (!UUID_RE.test(runId)) return Promise.reject(new Error('runAsVerify: the run id must be a UUID'));
  return current.run({ runId, refused }, fn);
}

const watched = new WeakSet<object>();

/**
 * Notes a refusal as the statement fails, whichever helper opened the transaction, so a route that catches the error still cannot
 * answer as if the write had worked. The wrapper reads the current request's scope each time, so it is inert on a connection the
 * pool hands to anyone else.
 */
function watchForRefusals(client: Pick<PoolClient, 'query'>): void {
  if (watched.has(client)) return;
  watched.add(client);
  const query = client.query as unknown as (...args: unknown[]) => unknown;
  (client as { query: unknown }).query = function (this: unknown, ...args: unknown[]) {
    const out = query.apply(this, args);
    if (out instanceof Promise) out.catch(noteVerifyRefusal);
    return out;
  };
}

/** Marks the transaction open on `client`, when this request belongs to a verification run. Does nothing otherwise. */
export async function markVerifyTransaction(client: Pick<PoolClient, 'query'>): Promise<void> {
  const scope = current.getStore();
  if (scope === undefined) return;
  watchForRefusals(client);
  await client.query('SELECT set_config($1, $2, true)', ['app.verify_run_id', scope.runId]);
}

/** Called with a failed statement's error, and by the two shared transaction helpers with the error that rolled one back. */
export function noteVerifyRefusal(err: unknown): void {
  const table = refusedTable(err);
  if (table === null) return;
  const refused = current.getStore()?.refused;
  refused?.add(table);
  if ((err as Error).message.endsWith(VERIFY_WRITE_LIMIT)) refused?.add(VERIFY_WRITE_LIMIT);
}

/** The end of the refusal for a run that has recorded as many writes as one may (migration 1245), and its mark in the refused set. */
export const VERIFY_WRITE_LIMIT = '(write limit)';

/** True for the error the database raises when a verification run writes something it may not (migration 1244). */
export function isVerifyWriteRefusal(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === '42501' && typeof e.message === 'string' && e.message.startsWith('verify_write_refused: ');
}

/** The table a refusal names, or null. */
export function refusedTable(err: unknown): string | null {
  return isVerifyWriteRefusal(err) ? (/^verify_write_refused: ([a-z0-9_]+)/.exec((err as Error).message)?.[1] ?? null) : null;
}

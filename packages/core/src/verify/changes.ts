import type { Pool, PoolClient } from 'pg';
import { withPlatformOps } from '../tenancy/withPlatformOps.js';

/**
 * D#6: puts back what a verification run changed (migration 1244, `verify_restore`). Safe to call again: a settled run has
 * nothing left. Both functions need the platform_ops pool.
 */
export interface VerifyRestoreCounts {
  /** Rows the tester had already put back (or retired: a tombstoned comment, a closed item it made). */
  undone: number;
  /** Rows the server put back. */
  restored: number;
  /** Rows left as they are: changed or used by someone else, or the database would not take the old value. */
  left: number;
}

export async function restoreVerifyRun(platformOpsPool: Pool, runId: string): Promise<VerifyRestoreCounts> {
  return withPlatformOps(platformOpsPool, async (client) => {
    // A person holding one of the rows must not hang the caller; the sweep tries again.
    await client.query("SET LOCAL lock_timeout = '5s'");
    const { rows } = await client.query<{ counts: VerifyRestoreCounts }>('SELECT verify_restore($1::uuid) AS counts', [runId]);
    return rows[0]!.counts;
  });
}

/**
 * What a run recorded, by table and outcome, inside the account's own transaction (no row contents). Practice objects are not the app's: the row the platform made
 * is left out, and a write on one that the put-back removed counts as undone. `practice` marks what was written on them.
 */
export async function readVerifyChanges(client: PoolClient, accountId: string, runId: string): Promise<{ table: string; outcome: string | null; practice?: true }[]> {
  const { rows } = await client.query<{ table: string; outcome: string | null; practice: string | null }>(
    `SELECT table_name AS "table", outcome, practice FROM verify_changes WHERE account_id = $1 AND run_id = $2 AND op <> 'closed' AND practice IS DISTINCT FROM 'made'`,
    [accountId, runId],
  );
  return rows.map((r) => (r.practice === 'on' ? { table: r.table, outcome: r.outcome === 'restored' ? 'undone' : r.outcome, practice: true as const } : { table: r.table, outcome: r.outcome }));
}

/**
 * How the put-back of one check's runs stands (every part and repeat), inside the account's own transaction: `failed` when something was left changed, else `pending`
 * while something is not settled yet, else `done`.
 */
export async function readVerifyPutBackState(client: PoolClient, accountId: string, rowId: string): Promise<'done' | 'pending' | 'failed'> {
  const { rows } = await client.query<{ outcome: string | null }>(
    `SELECT DISTINCT c.outcome FROM verify_changes c
      WHERE c.account_id = $1 AND c.op <> 'closed' AND c.practice IS DISTINCT FROM 'made'
        AND c.run_id IN (SELECT run_id FROM agent_run_idempotency_keys WHERE account_id = $1 AND (idempotency_key = $2::text OR idempotency_key LIKE $2::text || ':%'))`,
    [accountId, `verify-stage:${rowId}`],
  );
  if (rows.some((r) => r.outcome?.startsWith('left'))) return 'failed';
  return rows.some((r) => r.outcome === null) ? 'pending' : 'done';
}

/**
 * The same, for what a point may say about the changes it left to the server. A point says nothing where there is no record: `done` only when the record holds a row
 * the server put back itself, so a run with nothing recorded, or only the app's own undos, claims nothing.
 */
export async function readVerifyServerPutBack(client: Pick<PoolClient, 'query'>, accountId: string, rowId: string): Promise<'done' | 'pending' | 'failed' | undefined> {
  const { rows } = await client.query<{ outcome: string | null }>(
    `SELECT DISTINCT c.outcome FROM verify_changes c
      WHERE c.account_id = $1 AND c.op <> 'closed' AND c.practice IS DISTINCT FROM 'made'
        AND c.run_id IN (SELECT run_id FROM agent_run_idempotency_keys WHERE account_id = $1 AND (idempotency_key = $2::text OR idempotency_key LIKE $2::text || ':%'))`,
    [accountId, `verify-stage:${rowId}`],
  );
  if (rows.some((r) => r.outcome?.startsWith('left'))) return 'failed';
  if (rows.some((r) => r.outcome === null)) return 'pending';
  return rows.some((r) => r.outcome === 'restored') ? 'done' : undefined;
}

/** Restores every run that has ended, or outlived a session, and still has something recorded. One failure never stops the rest. */
export async function restoreDueVerifyRuns(platformOpsPool: Pool, onError: (err: unknown) => void): Promise<number> {
  const due = await withPlatformOps(platformOpsPool, async (client) => (await client.query<{ run_id: string }>('SELECT run_id FROM verify_restore_due() AS run_id')).rows);
  let done = 0;
  for (const { run_id } of due) {
    try {
      await restoreVerifyRun(platformOpsPool, run_id);
      done += 1;
    } catch (err) {
      // fx-swallow-ok: the caller's onError reports it; the next run is still restored.
      onError(err);
    }
  }
  // A practice object an earlier put-back had to leave is tried again, on every pass until it is gone (migration 1247).
  try {
    await withPlatformOps(platformOpsPool, async (client) => {
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query('SELECT verify_practice_remove_leftovers()');
    });
  } catch (err) {
    // fx-swallow-ok: the caller's onError reports it; the next pass tries again.
    onError(err);
  }
  return done;
}

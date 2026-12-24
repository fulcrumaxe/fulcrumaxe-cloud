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

/** What a run recorded, by table and outcome, inside the account's own transaction (no row contents). */
export async function readVerifyChanges(client: PoolClient, accountId: string, runId: string): Promise<{ table: string; outcome: string | null }[]> {
  const { rows } = await client.query<{ table: string; outcome: string | null }>(
    `SELECT table_name AS "table", outcome FROM verify_changes WHERE account_id = $1 AND run_id = $2 AND op <> 'closed'`,
    [accountId, runId],
  );
  return rows;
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
  return done;
}

import { describe, expect, it } from 'vitest';
import { NO_TRANSACTION_MARKER } from '../src/migrate.js';
import { migrationFiles, statements, type MigrationFile } from './support/migrationSql.js';

/**
 * Repo guard: a new migration may not build an index on a hot table inside the
 * migration transaction.
 *
 * The migrator runs each file in one transaction with lock_timeout 3s and
 * statement_timeout 5s. A plain CREATE INDEX takes a SHARE lock that blocks
 * every writer of the table for the whole build, and on a table that has
 * grown the build outlasts the 5s cap, so the deploy fails. These tables take
 * a write on every tick or every audited action, so the build must be
 * `CREATE INDEX CONCURRENTLY` in its own no-transaction file.
 */

/** audit_log, engine_events and ledger as named by the security sweep; run_events and agent_runs are the other tables its F6 finding documents as large. */
const HOT_TABLES = ['audit_log', 'engine_events', 'ledger', 'run_events', 'agent_runs'];

/**
 * Highest migration number that already existed when this guard was added.
 * Files up to and including it are grandfathered (they are applied everywhere
 * and 0001/1061/1147 hold plain builds on these tables). Do not raise this
 * number to make a new migration pass.
 */
const GRANDFATHERED_THROUGH = 1149;

const CREATE_INDEX = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\s+)?ON\s+(?:ONLY\s+)?(?:public\.)?"?(\w+)"?/i;

/** One line per plain index build on a hot table in a migration numbered above `grandfatheredThrough`. */
function blockingIndexBuilds(files: MigrationFile[], grandfatheredThrough: number): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f.number <= grandfatheredThrough) continue;
    for (const stmt of statements(f.sql)) {
      // A statement can start after other text in a DO block; look at its last CREATE INDEX only.
      const at = stmt.search(/CREATE\s+(?:UNIQUE\s+)?INDEX\b/i);
      if (at < 0) continue;
      const m = CREATE_INDEX.exec(stmt.slice(at));
      if (!m || m[1] || !HOT_TABLES.includes(m[2]!.toLowerCase())) continue;
      out.push(
        `${f.name} builds an index on hot table ${m[2]} without CONCURRENTLY. Move the index into its own migration whose exact first line is "${NO_TRANSACTION_MARKER}", written as DROP INDEX CONCURRENTLY IF EXISTS <name>; then CREATE INDEX CONCURRENTLY IF NOT EXISTS <name> ON ${m[2]} (...). A plain build blocks every writer of ${m[2]} and can outlast the migrator's 5s statement timeout.`,
      );
    }
  }
  return out;
}

describe('no blocking index build on a hot table in a new migration', () => {
  const files = migrationFiles();

  it('the grandfathered cutoff is the real top of the already-applied range, not a number nobody has reached', () => {
    // If this fails the cutoff drifted below main's history; it must never be raised past the max that existed here.
    expect(files.some((f) => f.number === GRANDFATHERED_THROUGH)).toBe(true);
  });

  it('no migration above the cutoff does a plain CREATE INDEX on audit_log, engine_events, ledger, run_events or agent_runs', () => {
    expect(blockingIndexBuilds(files, GRANDFATHERED_THROUGH)).toEqual([]);
  });

  it('the grandfathered files really hold such builds (so the scan is looking at the right text)', () => {
    expect(blockingIndexBuilds(files, 0).length).toBeGreaterThan(5);
  });

  describe('the check itself', () => {
    const file = (number: number, sql: string): MigrationFile => ({ number, name: `${number}_x.sql`, sql });

    it('flags plain, unique, if-not-exists, schema-qualified and quoted builds, and no others', () => {
      const sql = [
        'CREATE INDEX a ON audit_log (account_id);',
        'CREATE UNIQUE INDEX b ON public.engine_events (id);',
        'CREATE INDEX IF NOT EXISTS c ON "ledger" (id);',
        'CREATE INDEX d ON ONLY agent_runs (id);',
        'CREATE INDEX CONCURRENTLY e ON audit_log (id);',
        'CREATE INDEX f ON some_small_table (id);',
        'CREATE INDEX ON run_events (id);',
      ].join('\n');
      const out = blockingIndexBuilds([file(2000, sql)], 1149);
      expect(out).toHaveLength(5);
      expect(out.join('\n')).not.toContain('some_small_table');
    });

    it('skips grandfathered numbers and tells the author what to do', () => {
      const f = file(1149, 'CREATE INDEX a ON audit_log (id);');
      expect(blockingIndexBuilds([f], 1149)).toEqual([]);
      const out = blockingIndexBuilds([{ ...f, number: 1150 }], 1149);
      expect(out[0]).toContain('CREATE INDEX CONCURRENTLY');
      expect(out[0]).toContain(NO_TRANSACTION_MARKER);
    });
  });
});

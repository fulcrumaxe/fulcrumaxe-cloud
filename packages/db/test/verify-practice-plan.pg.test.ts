import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createPool } from '../src/pool.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { throwawayDbs, type ThrowawayDbs } from './helpers/throwaway-db.js';
import { seedAccount } from './helpers/seed.js';

/**
 * D#6 (1246 and 1247): the row rule for practice rows must not change how work_items is read. A new column has no statistics, and a rule that tests it then makes the
 * planner expect almost no row. The database here is a live one: filled and analyzed before the upgrade, and nothing analyzes it by hand afterwards.
 */
const ITEMS = 150_000;
const LIST = 'SELECT * FROM work_items WHERE account_id = $1 ORDER BY id LIMIT 50';

describe('D#6: the plan of a large work_items table across the upgrade', () => {
  let admin: Pool;
  let pool: Pool;
  let appUser: Pool;
  let dbs: ThrowawayDbs;
  let dir: string;
  const accountId = randomUUID();

  beforeAll(async () => {
    admin = createPool(process.env.DATABASE_URL!);
    dbs = throwawayDbs(admin);
    const name = await dbs.create('fx_practice_plan');
    const at = (url: string) => {
      const u = new URL(url);
      u.pathname = `/${name}`;
      return u.toString();
    };
    pool = createPool(at(process.env.DATABASE_URL!));
    appUser = createPool(at(process.env.DATABASE_URL_APP_USER!));
    dir = mkdtempSync(path.join(tmpdir(), 'fx-db-practice-plan-'));
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '1246')) copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), path.join(dir, f));
    await runMigrations(pool, dir);
  }, 120_000);
  afterAll(async () => {
    await appUser.end();
    await pool.end();
    await dbs.dropAll();
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  });

  /** As app_user: the plan's node types and how many rows the planner expects the account to have. */
  async function read(userId: string): Promise<{ nodes: string[]; rows: number }> {
    const client = await appUser.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [accountId, userId]);
      const plan = async (sql: string) => (await client.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (FORMAT JSON) ${sql}`, [accountId])).rows[0]!['QUERY PLAN'][0]!.Plan;
      const nodes = (n: PlanNode): string[] => [n['Node Type'], ...(n.Plans ?? []).flatMap(nodes)];
      return { nodes: nodes(await plan(LIST)), rows: (await plan('SELECT * FROM work_items WHERE account_id = $1'))['Plan Rows'] };
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  it('1247 gives up as a whole when one of its many tables is busy, within one time limit, and can be run again', async () => {
    const name = await dbs.create('fx_practice_locks');
    const u = new URL(process.env.DATABASE_URL!);
    u.pathname = `/${name}`;
    const other = createPool(u.toString());
    const until = mkdtempSync(path.join(tmpdir(), 'fx-db-practice-locks-'));
    const triggers = async () => (await other.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'verify_ref\\_%'")).rows[0]!.n;
    try {
      for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '1247')) copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), path.join(until, f));
      await runMigrations(other, until);
      const holder = await other.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE work_item_transitions IN ROW EXCLUSIVE MODE');
        const started = Date.now();
        await expect(runMigrations(other)).rejects.toThrow(/timeout/);
        expect(Date.now() - started).toBeLessThan(8_000);
        expect(await triggers()).toBe(0);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      await runMigrations(other);
      expect(await triggers()).toBeGreaterThan(20);
    } finally {
      await other.end();
      rmSync(until, { recursive: true, force: true });
    }
  }, 180_000);

  it('keeps the estimate and the ordered index, with no analysis by hand', async () => {
    const client = await pool.connect();
    let userId: string;
    try {
      userId = (await seedAccount(client, accountId)).userId;
      await client.query(
        `INSERT INTO work_items (account_id, repo_id, kind, provenance, title)
         SELECT w.account_id, w.repo_id, 'issue', 'internal', 'item ' || g FROM (SELECT account_id, repo_id FROM work_items WHERE account_id = $1 LIMIT 1) w, generate_series(1, $2::int) g`,
        [accountId, ITEMS],
      );
      await client.query('ANALYZE work_items');
    } finally {
      client.release();
    }
    const before = await read(userId);
    // Half of the account's rows: the query's own condition and the tenant rule are both counted.
    expect(before.rows).toBeGreaterThan(ITEMS / 4);
    expect(before.nodes).not.toContain('Sort');

    await runMigrations(pool);
    const after = await read(userId);
    expect(after.rows).toBeGreaterThan(before.rows / 2);
    expect(after.nodes).toEqual(before.nodes);
  }, 180_000);
});

interface PlanNode {
  'Node Type': string;
  'Plan Rows': number;
  Plans?: PlanNode[];
}

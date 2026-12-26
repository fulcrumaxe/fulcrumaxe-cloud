import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { provisionEphemeralPostgres, type EphemeralPostgres } from './support/ephemeral-pg.js';
import { guardPoolTeardown, type PoolTeardownGuard } from './support/pool-teardown.js';

const MIGRATION = '1254_audit_check_ordered.sql';

/** 1254 replaces one definer to add one action. Everything else about the function, and who may reach the audit log, is what it was before. */
describe('migration 1254 changes the action list and nothing else', () => {
  let pg: EphemeralPostgres;
  let pool: Pool;
  let guard: PoolTeardownGuard | undefined;
  let beforeDir: string;
  let before: Snapshot;
  let after: Snapshot;

  interface Snapshot {
    fn: { owner: string; definer: boolean; config: string[]; acl: string; args: string; returns: string; volatility: string; source: string };
    memberships: string[];
  }

  async function snapshot(): Promise<Snapshot> {
    const fn = (
      await pool.query(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig AS config, p.proacl::text AS acl,
                pg_get_function_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS returns, p.provolatile AS volatility, p.prosrc AS source
           FROM pg_proc p WHERE p.proname = 'audit_write_work_item_action'`,
      )
    ).rows;
    expect(fn).toHaveLength(1);
    const memberships = (
      await pool.query<{ x: string }>(
        `SELECT pg_get_userbyid(roleid) || ' ' || pg_get_userbyid(member) || ' ' || inherit_option::text || ' ' || set_option::text || ' ' || admin_option::text AS x FROM pg_auth_members ORDER BY 1`,
      )
    ).rows.map((r) => r.x);
    return { fn: fn[0], memberships };
  }

  beforeAll(async () => {
    pg = await provisionEphemeralPostgres({ database: 'fx_1254_audit_diff_test', tmpPrefix: 'fx-1254-diff-' });
    pool = createPool(pg.url);
    guard = guardPoolTeardown(pool, 'auditDiff1254Pool');
    beforeDir = mkdtempSync(path.join(tmpdir(), 'fx-1254-diff-migrations-'));
    for (const file of readdirSync(DEFAULT_MIGRATIONS_DIR).filter((name) => name.endsWith('.sql') && name !== MIGRATION)) {
      copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, file), path.join(beforeDir, file));
    }
    await runMigrations(pool, beforeDir);
    before = await snapshot();
    await runMigrations(pool, DEFAULT_MIGRATIONS_DIR); // applies exactly 1254
    after = await snapshot();
  }, 120_000);

  afterAll(async () => {
    try {
      guard?.assertNoCheckedOutClients();
      await guard?.endAndWaitForSockets();
    } finally {
      pg?.cleanup();
      if (beforeDir) rmSync(beforeDir, { recursive: true, force: true });
    }
  });

  it('owner, security definer, search_path, grants, signature and volatility are unchanged', () => {
    const { source: _old, ...was } = before.fn;
    const { source: _new, ...is } = after.fn;
    expect(is).toEqual(was);
    expect(is).toMatchObject({ owner: 'platform_ops', definer: true });
    expect(after.memberships).toEqual(before.memberships);
  });

  it('the body differs only by the one added action', () => {
    expect(before.fn.source).not.toContain('work_item.check_ordered');
    expect(after.fn.source).toBe(before.fn.source.replace("'work_item.verify_judged')", "'work_item.verify_judged', 'work_item.check_ordered')"));
  });
});

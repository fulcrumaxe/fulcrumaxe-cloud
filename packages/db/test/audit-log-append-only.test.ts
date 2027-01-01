import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { seedF1, seedOutsideOwner } from './helpers/members.js';
import { PG_ERROR } from './helpers/pgErrors.js';

// D#97 C1: which migrations touch audit_write/audit_write_system is
// DERIVED from the migration files themselves, not hard-coded -- a
// hard-coded list only fixes the PR that wrote it and breaks again, the
// same way, the next time a migration touches either function. A migration
// is an "audit_write migration" when, after removing SQL "--" line
// comments, it names audit_write or audit_write_system as a FUNCTION:
// CREATE [OR REPLACE] FUNCTION, ALTER FUNCTION, GRANT/REVOKE ... ON
// FUNCTION, DROP FUNCTION, COMMENT ON FUNCTION. It deliberately does not
// match a comment, a PERFORM/SELECT call, or the identifier audit_writer.
// It does not strip "/* */" block comments and does not look inside string
// literals -- a "--" inside a quoted string is treated as a comment start.
function stripSqlLineComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
}

const AUDIT_WRITE_FUNCTION_PATTERN =
  /FUNCTION\s+("?public"?\s*\.\s*)?"?audit_write(_system)?"?(?![A-Za-z0-9_])/i;

function isAuditWriteMigration(sql: string): boolean {
  return AUDIT_WRITE_FUNCTION_PATTERN.test(stripSqlLineComments(sql));
}

/**
 * D#76: app_user can no longer write an audit_log row whose actor,
 * account_id or created_at it chose. Every criterion here runs on real
 * Postgres through the shared globalSetup (packages/db/test/
 * globalSetup.ts), which already applies migrations/0008_audit_log_
 * append_only.sql before any test file runs -- except criterion 14 below,
 * which needs its own fresh, separately-migrated database to prove the
 * upgrade path specifically.
 */
describe('audit_write / audit_write_system: append-only, unforgeable audit_log (D#76)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
  });

  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  async function countAuditRows(accountId: string): Promise<number> {
    const { rows } = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM audit_log WHERE account_id = $1',
      [accountId],
    );
    return rows[0]!.n;
  }

  describe('criterion 2: raw INSERT is refused', () => {
    it('as the owner, naming the owner as actor: 42501, row count unchanged', async () => {
      const f1 = await seedF1(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.o1, (client) =>
          client.query(
            `INSERT INTO audit_log (account_id, actor, action, payload, created_at)
             VALUES ($1, $2, 'decision_dial_changed', '{}', now() - interval '1 day')`,
            [f1.accountId, f1.o1],
          ),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });

    it('as a member, naming the OWNER as actor: 42501, row count unchanged', async () => {
      const f1 = await seedF1(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.m1, (client) =>
          client.query(
            `INSERT INTO audit_log (account_id, actor, action, payload, created_at)
             VALUES ($1, $2, 'decision_dial_changed', '{}', now() - interval '1 day')`,
            [f1.accountId, f1.o1],
          ),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });

    it('a minimal INSERT INTO audit_log (account_id, action) also fails', async () => {
      const f1 = await seedF1(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.o1, (client) =>
          client.query(`INSERT INTO audit_log (account_id, action) VALUES ($1, 'x')`, [f1.accountId]),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });
  });

  describe('criterion 3: audit_write stamps account_id, actor, action, payload, created_at', () => {
    it('returns a uuid, and the admin-pool row matches exactly', async () => {
      const f1 = await seedF1(admin);
      const { rows } = await withTenant(appUserPool, f1.accountId, f1.m1, (client) =>
        client.query<{ audit_write: string }>(`SELECT audit_write('decision_dial_changed', '{"k":1}')`),
      );
      const id = rows[0]!.audit_write;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);

      const { rows: adminRows } = await admin.query<{
        account_id: string;
        actor: string;
        action: string;
        payload: { k: number };
        created_at: Date;
      }>(`SELECT account_id, actor, action, payload, created_at FROM audit_log WHERE id = $1`, [id]);
      expect(adminRows).toHaveLength(1);
      const row = adminRows[0]!;
      expect(row.account_id).toBe(f1.accountId);
      expect(row.actor).toBe(f1.m1);
      expect(row.action).toBe('decision_dial_changed');
      expect(row.payload).toEqual({ k: 1 });

      const { rows: nowRows } = await admin.query<{ now: Date }>('SELECT now() AS now');
      const deltaMs = Math.abs(nowRows[0]!.now.getTime() - new Date(row.created_at).getTime());
      expect(deltaMs).toBeLessThan(5000);
    });
  });

  describe('criterion 4: a member cannot name the owner as actor', () => {
    it("actor AND payload.actor both come back as the caller, not the forged owner id", async () => {
      const f1 = await seedF1(admin);
      const { rows } = await withTenant(appUserPool, f1.accountId, f1.m1, (client) =>
        client.query<{ audit_write: string }>(
          `SELECT audit_write('decision_dial_changed', jsonb_build_object('actor', $1::text))`,
          [f1.o1],
        ),
      );
      const id = rows[0]!.audit_write;
      const { rows: adminRows } = await admin.query<{ actor: string; payload: { actor: string } }>(
        `SELECT actor, payload FROM audit_log WHERE id = $1`,
        [id],
      );
      expect(adminRows[0]!.actor).toBe(f1.m1);
      expect(adminRows[0]!.payload.actor).toBe(f1.m1);
    });
  });

  describe('criterion 5: time cannot be chosen', () => {
    it('audit_write takes exactly (p_action text, p_payload jsonb DEFAULT NULL) -- no time parameter', async () => {
      const { rows } = await admin.query<{ args: string }>(
        `SELECT pg_get_function_arguments('audit_write(text,jsonb)'::regprocedure) AS args`,
      );
      expect(rows[0]!.args).toBe('p_action text, p_payload jsonb DEFAULT NULL::jsonb');
    });

    it('two calls separated by pg_sleep produce non-decreasing created_at, each within 5s of now()', async () => {
      const f1 = await seedF1(admin);
      const [id1, id2] = await withTenant(appUserPool, f1.accountId, f1.o1, async (client) => {
        const r1 = await client.query<{ audit_write: string }>(`SELECT audit_write('decision_dial_changed', NULL)`);
        await client.query('SELECT pg_sleep(0.01)');
        const r2 = await client.query<{ audit_write: string }>(`SELECT audit_write('decision_dial_changed', NULL)`);
        return [r1.rows[0]!.audit_write, r2.rows[0]!.audit_write];
      });

      const { rows } = await admin.query<{ id: string; created_at: Date }>(
        `SELECT id, created_at FROM audit_log WHERE id = ANY($1::uuid[])`,
        [[id1, id2]],
      );
      const byId = new Map(rows.map((r) => [r.id, r.created_at.getTime()]));
      const t1 = byId.get(id1)!;
      const t2 = byId.get(id2)!;
      expect(t2).toBeGreaterThanOrEqual(t1);
      const nowMs = Date.now();
      expect(Math.abs(nowMs - t1)).toBeLessThan(5000);
      expect(Math.abs(nowMs - t2)).toBeLessThan(5000);
    });

    it("a payload claiming a 2076 created_at does not move the column", async () => {
      const f1 = await seedF1(admin);
      const { rows } = await withTenant(appUserPool, f1.accountId, f1.o1, (client) =>
        client.query<{ audit_write: string }>(
          `SELECT audit_write('decision_dial_changed', '{"created_at":"2076-01-01"}')`,
        ),
      );
      const id = rows[0]!.audit_write;
      const { rows: adminRows } = await admin.query<{ created_at: Date }>(
        'SELECT created_at FROM audit_log WHERE id = $1',
        [id],
      );
      const deltaMs = Math.abs(Date.now() - adminRows[0]!.created_at.getTime());
      expect(deltaMs).toBeLessThan(5000);
    });
  });

  describe('criterion 6: refusals', () => {
    it('(a) no app.user_id (3-argument withTenant): 42501, no row added', async () => {
      const f1 = await seedF1(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, (client) =>
          client.query(`SELECT audit_write('decision_dial_changed', NULL)`),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });

    it('(b) app.user_id = a random uuid: 42501, no row added', async () => {
      const f1 = await seedF1(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, randomUUID(), (client) =>
          client.query(`SELECT audit_write('decision_dial_changed', NULL)`),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });

    it('(c) app.user_id = the owner of a DIFFERENT account B, app.account_id = A: 42501, no row added', async () => {
      const f1 = await seedF1(admin);
      const outside = await seedOutsideOwner(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, outside.userId, (client) =>
          client.query(`SELECT audit_write('decision_dial_changed', NULL)`),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });

    it('(d) a soft-deleted account A, with a real member: 42501, no row added', async () => {
      const f1 = await seedF1(admin);
      await admin.query('UPDATE accounts SET deleted_at = now() WHERE id = $1', [f1.accountId]);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.o1, (client) =>
          client.query(`SELECT audit_write('decision_dial_changed', NULL)`),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });

    it("(e) the action 'invoice.paid' is not on the allowlist: 22023, no row added", async () => {
      const f1 = await seedF1(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.o1, (client) =>
          client.query(`SELECT audit_write('invoice.paid', NULL)`),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });

    it("(f) a non-object payload ('[1,2]'::jsonb): 22023, no row added", async () => {
      const f1 = await seedF1(admin);
      const before = await countAuditRows(f1.accountId);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.o1, (client) =>
          client.query(`SELECT audit_write('decision_dial_changed', '[1,2]'::jsonb)`),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
      expect(await countAuditRows(f1.accountId)).toBe(before);
    });
  });

  describe('criterion 7: grants', () => {
    it('app_user: INSERT/UPDATE/DELETE are false on audit_log, SELECT stays true', async () => {
      const { rows } = await admin.query<{ priv: string; has: boolean }>(
        `SELECT priv, has_table_privilege('app_user', 'audit_log', priv) AS has
         FROM unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'SELECT']) AS priv`,
      );
      const byPriv = new Map(rows.map((r) => [r.priv, r.has]));
      expect(byPriv.get('INSERT')).toBe(false);
      expect(byPriv.get('UPDATE')).toBe(false);
      expect(byPriv.get('DELETE')).toBe(false);
      expect(byPriv.get('SELECT')).toBe(true);
    });

    it('audit_write EXECUTE: true for app_user, false for partner_user', async () => {
      const { rows } = await admin.query<{ role: string; has: boolean }>(
        `SELECT role, has_function_privilege(role, 'audit_write(text,jsonb)', 'EXECUTE') AS has
         FROM unnest(ARRAY['app_user', 'partner_user']) AS role`,
      );
      const byRole = new Map(rows.map((r) => [r.role, r.has]));
      expect(byRole.get('app_user')).toBe(true);
      expect(byRole.get('partner_user')).toBe(false);
    });

    it('audit_write_system EXECUTE: true for platform_ops, false for app_user and partner_user', async () => {
      const { rows } = await admin.query<{ role: string; has: boolean }>(
        `SELECT role, has_function_privilege(role, 'audit_write_system(uuid,text,text,jsonb)', 'EXECUTE') AS has
         FROM unnest(ARRAY['platform_ops', 'app_user', 'partner_user']) AS role`,
      );
      const byRole = new Map(rows.map((r) => [r.role, r.has]));
      expect(byRole.get('platform_ops')).toBe(true);
      expect(byRole.get('app_user')).toBe(false);
      expect(byRole.get('partner_user')).toBe(false);
    });

    it('both functions are SECURITY DEFINER, owned by platform_ops, with proconfig pinning search_path', async () => {
      const { rows } = await admin.query<{ proname: string; prosecdef: boolean; owner: string; proconfig: string[] | null }>(
        `SELECT p.proname, p.prosecdef, r.rolname AS owner, p.proconfig
         FROM pg_proc p
         JOIN pg_roles r ON r.oid = p.proowner
         WHERE p.proname IN ('audit_write', 'audit_write_system')
         ORDER BY p.proname`,
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.prosecdef).toBe(true);
        expect(row.owner).toBe('platform_ops');
        expect(row.proconfig).toContain('search_path=pg_catalog, public, pg_temp');
      }
    });

    it('platform_ops still has INSERT on audit_log', async () => {
      const { rows } = await admin.query<{ has: boolean }>(
        `SELECT has_table_privilege('platform_ops', 'audit_log', 'INSERT') AS has`,
      );
      expect(rows[0]!.has).toBe(true);
    });
  });

  describe('criterion 8: audit_write_system (the platform_ops/webhook entry point)', () => {
    it('stamps actor = system:<source>, overwriting a forged payload.actor to match', async () => {
      const f1 = await seedF1(admin);
      const { rows } = await platformOpsPool.query<{ audit_write_system: string }>(
        `SELECT audit_write_system($1, 'stripe_webhook', 'x', '{"actor":"forged"}')`,
        [f1.accountId],
      );
      const id = rows[0]!.audit_write_system;
      const { rows: adminRows } = await admin.query<{ actor: string; payload: { actor: string } }>(
        `SELECT actor, payload FROM audit_log WHERE id = $1`,
        [id],
      );
      expect(adminRows[0]!.actor).toBe('system:stripe_webhook');
      expect(adminRows[0]!.payload.actor).toBe('system:stripe_webhook');
    });

    it("a malformed source ('Bad Source!') raises 22023", async () => {
      const f1 = await seedF1(admin);
      await expect(
        platformOpsPool.query(`SELECT audit_write_system($1, 'Bad Source!', 'x', NULL)`, [f1.accountId]),
      ).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    });
  });

  describe('criterion 11: account_members_keep_an_owner() search_path pin (#75 follow-up 1)', () => {
    it("proconfig is exactly {'search_path=pg_catalog, public, pg_temp'}", async () => {
      const { rows } = await admin.query<{ proconfig: string[] }>(
        `SELECT proconfig FROM pg_proc WHERE proname = 'account_members_keep_an_owner'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.proconfig).toEqual(['search_path=pg_catalog, public, pg_temp']);
    });

    it("with the app_user session's own search_path set to 'pg_temp, public', the sole-owner self-demote still raises 23514", async () => {
      const f1 = await seedF1(admin);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.o1, async (client) => {
          await client.query('SET LOCAL search_path = pg_temp, public');
          await client.query(
            `UPDATE public.account_members SET role = 'admin' WHERE account_id = $1 AND user_id = $2`,
            [f1.accountId, f1.o1],
          );
        }),
      ).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    });

    it("with the app_user session's own search_path emptied entirely, the sole-owner self-demote still raises 23514 -- not a different (undefined-relation) error", async () => {
      const f1 = await seedF1(admin);
      await expect(
        withTenant(appUserPool, f1.accountId, f1.o1, async (client) => {
          await client.query(`SET LOCAL search_path = ''`);
          await client.query(
            `UPDATE public.account_members SET role = 'admin' WHERE account_id = $1 AND user_id = $2`,
            [f1.accountId, f1.o1],
          );
        }),
      ).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    });
  });

  describe('criterion 14: upgrade path -- a database missing the audit_write migrations picks them up cleanly', () => {
    let upgradePool: Pool;
    let upgradeAppUserPool: Pool;
    let dbName: string;
    let tmpMigrationsDir: string | undefined;

    afterEach(async () => {
      if (tmpMigrationsDir) {
        rmSync(tmpMigrationsDir, { recursive: true, force: true });
        tmpMigrationsDir = undefined;
      }
      if (upgradePool) await upgradePool.end();
      if (upgradeAppUserPool) await upgradeAppUserPool.end();
      if (dbName) {
        await admin.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
      }
    });

    it('isAuditWriteMigration: matches FUNCTION forms naming audit_write(_system), not comments/calls/audit_writer, and picks up a new fixture migration automatically (D#97 C1)', () => {
      expect(
        isAuditWriteMigration('CREATE OR REPLACE FUNCTION audit_write(p_action text, p_payload jsonb DEFAULT NULL)'),
      ).toBe(true);
      expect(
        isAuditWriteMigration(
          'GRANT EXECUTE ON FUNCTION public.audit_write_system(uuid, text, text, jsonb) TO platform_ops;',
        ),
      ).toBe(true);
      expect(isAuditWriteMigration('DROP FUNCTION "audit_write";')).toBe(true);

      expect(isAuditWriteMigration('-- see audit_write_system')).toBe(false);
      expect(isAuditWriteMigration(`PERFORM audit_write_system(a, 'x', 'y', NULL);`)).toBe(false);
      expect(isAuditWriteMigration('CREATE FUNCTION audit_writer(p_action text)')).toBe(false);

      // A new fixture migration touching audit_write is picked up
      // automatically, without editing this file or the predicate: a temp
      // copy of the real migrations dir, plus one extra fixture file.
      const fixtureDir = mkdtempSync(path.join(tmpdir(), 'fx-db-audit-write-fixture-'));
      try {
        const realFiles = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
        for (const f of realFiles) {
          copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), path.join(fixtureDir, f));
        }
        const fixtureName = '9999_fixture_touches_audit_write.sql';
        writeFileSync(
          path.join(fixtureDir, fixtureName),
          'CREATE OR REPLACE FUNCTION audit_write(p_action text, p_payload jsonb DEFAULT NULL)\n',
        );
        const derived = readdirSync(fixtureDir)
          .filter((f) => f.endsWith('.sql'))
          .sort()
          .filter((f) => isAuditWriteMigration(readFileSync(path.join(fixtureDir, f), 'utf8')));
        expect(derived[derived.length - 1]).toBe(fixtureName);
      } finally {
        rmSync(fixtureDir, { recursive: true, force: true });
      }
    });

    it("runMigrations applies exactly the migrations that touch audit_write, and criteria 2, 3 and 11 hold on it", async () => {
      dbName = `fx_0008_upgrade_${randomUUID().replace(/-/g, '')}`;
      await admin.query(`CREATE DATABASE ${dbName}`);

      const dbUrl = new URL(process.env.DATABASE_URL!);
      dbUrl.pathname = `/${dbName}`;
      const appUserUrl = new URL(process.env.DATABASE_URL_APP_USER!);
      appUserUrl.pathname = `/${dbName}`;

      upgradePool = createPool(dbUrl.toString());
      upgradeAppUserPool = createPool(appUserUrl.toString());

      // Every migration file EXCEPT the ones that touch audit_write, in a
      // temp dir -- simulates a database migrated at a main tip that had
      // #75 (and #55) but not yet this PR. The audit_write migrations are
      // DERIVED (D#97 C1) via isAuditWriteMigration, not hard-coded. 0011
      // (PR #89) re-CREATEs audit_write with a longer allowlist via CREATE
      // OR REPLACE, which would otherwise get to run BEFORE 0008 in this
      // fixture's out-of-order "everything but the audit_write migrations"
      // set, defining audit_write early and making 0008's own plain CREATE
      // FUNCTION fail with "already exists" once the real migrations dir
      // runs below. Excluding all of them, and applying them together as
      // "the rest", keeps this test testing the same thing D#76 wrote it
      // to test -- a database missing 0008 catches up cleanly -- without
      // assuming 0008 is the only migration that will ever touch this
      // function.
      const allFiles = readdirSync(DEFAULT_MIGRATIONS_DIR)
        .filter((f) => f.endsWith('.sql'))
        .sort();
      // One migration per line, so two PRs that each add one do not conflict.
      const BUILDS_ON_HELD_BACK = [
        // D#2 (0760): builds on one of the held-back ones (reads 0731's sandbox_reaps and uses its done definer), so it cannot run before it and is held back and applied with them.
        '0760_sandbox_reaper_net.sql',
        '0761_sandbox_reap_lock.sql',
        // 0872 (D#598 P1f-5r) widens 0731's and 0760's objects, so it is held back with them.
        '0872_publish_sandbox_reaper.sql',
        // 0905 (D#6) adds a probe over 0731's sandbox_reap_ex_state, so it goes with them.
        '0905_sandbox_reap_pending_probe.sql',
        // 0952 (D#483 S5-g2) lists repositories by their discovery_settings (0849, itself an audit_write migration), so it goes with them.
        '0952_discovery_sweep.sql',
        // 0955 replaces 0952's list.
        '0955_discovery_sweep_paging.sql',
        // 1050 (D#845 MC-5) reads 1035's managed_servers (an audit_write migration), so it goes with them.
        '1050_provisioning_token_bound_ip.sql',
        // 1054 (D#845 MC-4) adds a column to that table.
        '1054_managed_server_idempotency.sql',
        // 1055 (D#845 MC-7) alters it and the runner definer.
        '1055_managed_server_lifecycle.sql',
        // 1063 (D#845 MC-11a) writes 1035's machine_usage_daily (1035 re-carries audit_write), so it goes with them.
        '1063_machine_usage_rollup.sql',
        // 1070 (D#845 MC-8a) alters 1035's machine_login_requests.
        '1070_machine_login.sql',
        // 1074 (D#845 MC-7b) adds the kept columns to managed_servers, so it goes with them.
        '1074_managed_server_kept.sql',
        // 1076 (D#845 MC-11b) adds the IPv4 hourly price column to managed_servers, so it goes with them.
        '1076_managed_server_ipv4_hourly.sql',
        // 1077 (D#845 ON-13a5) reads 1068's machine_jobs.stop_reason (1068 re-carries audit_write), so it goes with them.
        '1077_engine_system_stops.sql',
        // 1083 (D#845 MC-9b1) lets machine_jobs_owner read 1035's project_placements (1035 re-carries audit_write), so it goes with them.
        '1083_engine_move_cleanups.sql',
        // 1092 (D#845 ON-13c3) executes 1077's predicates, so it goes with it.
        '1092_engine_session_lease.sql',
        // 1093 (D#845 ON-15a) reads 1035's project_placements and 1053's machine_jobs, so it goes with them.
        '1093_engine_updates.sql',
        // 1100 (D#845 ON-13c1) reads 1068's machine_jobs and 1085's start_pending, and grants 1077's predicates, so it goes with them.
        '1100_engine_system_start.sql',
        // 1105 (D#845 ON-13c2) restates 1100's issuer and owns 1100's role's new queue, so it goes with it.
        '1105_engine_operate_queue.sql',
        // 1108 (D#845 ON-27b) replaces 1093's machine_job_expire (which reads engine_updates) and reads 1097's repo_twins, so it goes with them.
        '1108_twin_seed.sql',
        // 1109 (D#845 ON-15c) restates 1105's issuer and extends 1093's role and table, so it goes with them.
        '1109_engine_update_pr.sql',
        // 1110 (D#845 ON-27c2) restates 1108's machine_job_expire (which reads engine_updates) and reads 1097's repo_twins, so it goes with them.
        '1110_twin_publish.sql',
        // 1111 (D#845 ON-27d2) restates 1110's machine_job_expire and reads 1097's repo_twins, so it goes with them.
        '1111_twin_sync.sql',
        // 1114 (D#845 FU-315) restates 1111's machine_job_expire and reads 1093's engine_updates, so it goes with them.
        '1114_machine_job_cloud_window.sql',
        // 1115 (D#845 ON-27d3) builds on 1111's columns and reads 1097's repo_twins, so it goes with them.
        '1115_twin_sync_pr.sql',
        // 1123 (D#845 MC-9b2a) re-makes 1083's cleanup functions and reads 1035's project_placements and 1100's role, so it goes with them.
        '1123_state_carry.sql',
        // 1124 (D#845 MC-9b2d) re-makes 1123's machine_cleanup_issue and reads 1100's role, so it goes with them.
        '1124_state_carry_start.sql',
        // 1125 (D#845 ON-19c) alters 1035's machine_login_requests kind check and 1070's machine_commands, and replaces 1070's machine_login_report, so it goes with them.
        '1125_gh_login.sql',
        // 1130 (D#845 ON-14a2) adds a reader to 1100's role over 1036's project_setups, so it goes with 1100.
        '1130_engine_start_version.sql',
        // 1131 (D#845 ON-18) adds a function to 1077's role, reads 1092's engine_session_leases and writes 1068's stop_reason rows, so it goes with them.
        '1131_engine_repo_token_stop_report.sql',
        // 1134 (D#845 ON-19b1) replaces 1121's repo_github_identity_set and adds columns to 1121's repo_github_identity, so it goes with 1121.
        '1134_runner_github_identity.sql',
        // 1135 (D#845 MC-6a2) adds a table over 1035's machine_provider_credentials and a function to 1100's role, so it goes with them.
        '1135_machine_snapshot_orphans.sql',
        // 1137 (D#845 FU-365) restates 1109's issuer and alters 1121's repo_github_identity, so it goes with them.
        '1137_identity_switch_restart.sql',
        // 1138 (D#845) adds a function over 1100's engine system start, so it goes with it.
        '1138_engine_start_quantity_lock.sql',
        // 1152 (PH-4.10al) adds a policy over 1121's repo_github_identity and a trigger over 1036's runner_device_codes, so it goes with 1121.
        '1152_account_fences.sql',
        // 1139 (D#845 FU-363) restates 1136's unpark token definers and 0786's mint, so it goes with them.
        '1139_unpark_token_checks.sql',
        // 1140 (D#845 FU-374) restates 1124/1130's carry start issuer over 1100's role, so it goes with it.
        '1140_state_carry_start_quantity_lock.sql',
        // 1141 (D#845 FU-373) replaces 1136's unpark mint again, so it goes with it.
        '1141_unpark_token_per_job.sql',
        // 1142 (D#845 FU-378) restates the same mint, so it goes with it.
        '1142_unpark_token_binds_itself.sql',
        // 1150 (PH-4.10ah) narrows the grants on machine_park_jobs (1133), so it goes with it.
        '1150_column_scoped_writes.sql',
        // 1151 (D#893 PH-4.4) restates 1137's identity setter over 1121's role and table, so it goes with them.
        '1151_setup_install_fence.sql',
        // 1153 (FU-413) adds a function over 1110's twin publish job lock, restates 1115's push grant and 1118's twin audit policy, so it goes with them.
        '1153_twin_rule_pin.sql',
        // 1158 (D#587 FU-471) adds columns, a grant and policies over 1035's managed_servers and a function to 0786's provisioning role, so it goes with them.
        '1158_machine_boot_report.sql',
        // 1167 (D#845 TR-1) restates 1153's twin audit policy and adds functions to 1097's repo_twins_owner, so it goes with them.
        '1167_twin_two_repo_mode.sql',
        // 1170 (Forge FA-11a) adds a role over 1053's machine_jobs and 1164's catalogue tables, widens 1053's checks and restates 1125's capability list, so it goes with them.
        '1170_app_backend_jobs.sql',
        // 1174 (Forge FA-11b) adds a role and functions over 1170's app_backends, app_install_secrets and machine_jobs, so it goes with them.
        '1174_app_backend_runner_access.sql',
        // 1177 (Forge FA-03c-3a) restates 1164's uninstall and delete and 1170's issue, and adds functions over 1170's tables, so it goes with them.
        '1177_app_backend_tombstones.sql',
        // 1180 (FU-592) restates 1177's tombstone removal, so it goes with it.
        '1180_backend_remove_expiry_progress.sql',
        // 1183 (Forge FA-14) adds a table and functions over 1164's app_installs and 1170's app_backends, so it goes with them.
        '1183_app_relay_calls.sql',
        // 1185 (PH-3.13 H6d) grants and polices every table with an account_id column (many of them created by held-back migrations) and restates 1170's and 0005's guards, so it goes with them.
        '1185_account_purge.sql',
        // 1188 (Forge FA-15) adds functions over 1183's app_relay_calls and restates three of 1183's, so it goes with them.
        '1188_app_relay_runner.sql',
        // 1189 (D#845 TR-8a) restates 1111's twin sync issue, head and progress functions and adds one over 1053's machine_jobs, so it goes with them.
        '1189_twin_sync_direct.sql',
        // 1191 (D#934 AR-05) restates 1185's account_purge_tables() and grants account_purger on its new table, so it goes with 1185.
        '1191_app_model_limits.sql',
        // 1192 (AR-06) alters 0885's vercel_connections (which replaces audit_write and so is held back), so it goes with it.
        '1192_vercel_connections_oauth.sql',
        // 1193 (D#845 TR-10) adds an audit_log policy and two functions to 1031's engine_halt_definer over 1097's repo_twins and 1167's mode, so it goes with them.
        '1193_twin_leak_detector.sql',
        // 1195 (D#587 bug 16) adds a function to 1100's role and a read of 0893's runner_capabilities, so it goes with 1100.
        '1195_machine_runner_lists.sql',
        // 1200 (D#955) restates 1185's account_purge_tables and grants account_purger (1185's role) on its two new tables, so it goes with 1185.
        '1200_account_wallpapers.sql',
        // 1201 (D#587 bug 57) restates 1093's engine_update_issue and extends 1093's role over 1027's engine_sessions, so it goes with them.
        '1201_engine_update_installed_version.sql',
        // 1202 (D#587 bug 16) restates 1138's and 1140's start issuers, adds functions to 1100's role and a policy on audit_log, so it goes with them.
        '1202_engine_start_reissue.sql',
        // 1205 (D#587 bug 57b) restates 1201's engine_update_issue, so it goes with it.
        '1205_engine_update_completes.sql',
        // 1206 (D#587 B) restates 1200's account_purge_tables and grants account_purger on its new table, so it goes with 1185.
        '1206_engine_update_auto_apply.sql',
        // 1213 (D#601 memory sync) restates memory_validate over 0793's role and 1185's account_purge_tables() and grants account_purger, so it goes with them.
        '1213_memory_sync_additions.sql',
        // 1215 (D#845 twin create) restates 1213's account_purge_tables() and grants account_purger on its new table, and adds functions to 1053's owner, so it goes with them.
        '1215_twin_create_requests.sql',
        // 1216 (Forge FA-16a) adds functions, grants and policies over 1170's app_install_secrets and 1164's app_audit to 1170's role, so it goes with them.
        '1216_app_install_secrets_write.sql',
        // 1217 (D#473 FA-17) restates 1215's account_purge_tables() and grants account_purger on its three new tables, so it goes with 1185.
        '1217_app_marketplace_submissions.sql',
        // 1218 (bug 93) adds a column and a column grant to 1035's machine_login_requests and 1070's machine_commands, so it goes with them.
        '1218_machine_login_purpose.sql',
        // 1220 (D#587 bug 102) restates 1202's start issuers and listers, adds functions to 1100's role and a policy on 1031's engine_repo_controls, so it goes with them.
        '1220_engine_start_halt_gate.sql',
        // 1221 (D#587 Scaleway S1) rewrites checks and adds columns on 1035's machine_provider_credentials and managed_servers, so it goes with them.
        '1221_machine_provider_scaleway.sql',
        // 1222 (D#587 S4a) restates 1158's boot-report function over 0786's provisioning role and widens its CHECK on 1035's managed_servers, so it goes with them.
        '1222_boot_report_scaleway_stages.sql',
        '1270_boot_report_workspaces_stages.sql',
        // 1271 (D#6) adds columns on 1035's managed_servers, so it goes with them.
        '1271_server_tunnel_home.sql',
        // 1274 (D#6) adds columns and a policy on the same table.
        '1274_server_refusal_and_written_off_names.sql',
        // 1275 (D#6) adds a column on the same table.
        '1275_server_public_hosts.sql',
        // 1277 (D#6) restates 1270's boot report and adds a column on the same table.
        '1277_server_address_wait.sql',
        // 1278 (D#6) adds columns on the same table.
        '1278_server_address_refusals.sql',
        // 1280 (D#6) restates 1255's account_purge_tables(), grants account_purger on its new table and adds a column to managed_servers, so it goes with them.
        '1280_machine_licences.sql',
        // 1281 (D#6) changes 1280's table, so it goes after it.
        '1281_machine_licence_writes.sql',
        '1282_machine_checkouts.sql',
        '1283_machine_checkout_followup.sql',
        '1284_machine_purged_sessions.sql',
        '1285_machine_licence_installations.sql',
        '1286_machine_checkouts_leaving.sql',
        // 1233 (D#7) restates 1217's account_purge_tables() and grants account_purger on its new table, so it goes with 1185.
        '1233_receipt_reviews.sql',
        // 1240 restates role_settings' and agent_runs' model checks, and 0645 (held back) adds the first of them, so it goes after them.
        '1240_model_opus_5_6.sql',
        // 1242 (D#6) restates 1233's account_purge_tables() and grants account_purger on its new table, adds a column to 1003's verify_rows and replaces its guard (1020), so it goes after them.
        '1242_verify_person_answers.sql',
        // 1244 (D#6) restates 1242's account_purge_tables() and puts a guard on every table that exists, so it runs after all the held-back ones.
        '1244_verify_changes.sql',
        // 1245 (D#6) replaces 1244's functions, so it runs after it.
        '1245_verify_restore_order.sql', '1246_verify_practice_objects.sql', '1247_verify_practice_closes.sql', '1248_verify_parts.sql', '1249_verify_parts_pass_guard.sql', '1250_sandbox_leftover_snapshots.sql', '1251_verify_onboarding_interview.sql', '1254_audit_check_ordered.sql', '1263_verify_practice_queue.sql' /* names 1246's column */,
        // 1255 (D#1013) restates 1250's account_purge_tables() and grants account_purger on its new table, so it goes with them.
        '1255_work_item_closings.sql',
        // 1257 (D#6) restates 0960's follow_ups_record, so it goes with it.
        '1257_follow_up_confirm_only.sql',
        // 1258 (D#6) restates it again.
        '1258_follow_ups_across_parts.sql',
        // 1260 (D#6) restates it once more.
        '1260_follow_up_closed_by_a_person.sql',
      ];
      const AUDIT_WRITE_MIGRATIONS = allFiles.filter(
        (f) => BUILDS_ON_HELD_BACK.includes(f) || isAuditWriteMigration(readFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), 'utf8')),
      );
      // Pinned: 0008 is found first, and 0008/0011 are both found --
      // fails loudly if the match ever gets weaker (D#97 C1).
      expect(AUDIT_WRITE_MIGRATIONS.slice(0, 2)).toEqual([
        '0008_audit_log_append_only.sql',
        '0011_audit_write_role_settings_actions.sql',
      ]);
      const preFiles = allFiles.filter((f) => !AUDIT_WRITE_MIGRATIONS.includes(f));
      expect(preFiles.length).toBe(allFiles.length - AUDIT_WRITE_MIGRATIONS.length);

      tmpMigrationsDir = mkdtempSync(path.join(tmpdir(), 'fx-db-0008-upgrade-'));
      for (const f of preFiles) {
        copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), path.join(tmpMigrationsDir, f));
      }
      const preResult = await runMigrations(upgradePool, tmpMigrationsDir);
      expect(preResult.applied).toEqual(preFiles);

      // Run the REAL migrations dir -- picks up exactly 0008 and 0011, in
      // that order (filename order, and 0008 must run first: 0011's
      // CREATE OR REPLACE is only a no-conflict upgrade of what 0008
      // creates).
      const realResult = await runMigrations(upgradePool);
      expect(realResult.applied).toEqual(AUDIT_WRITE_MIGRATIONS);

      // A second run is a no-op.
      const secondResult = await runMigrations(upgradePool);
      expect(secondResult.applied).toEqual([]);

      // Seed an F1-shaped account directly (superuser bypasses RLS).
      // D#69 (migration 0606): no `status` literal -- no stripe_customer_id
      // here either, so the default/derived 'unsubscribed' already agrees.
      const accountId = randomUUID();
      const ownerId = randomUUID();
      const memberId = randomUUID();
      await upgradePool.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [
        accountId,
      ]);
      await upgradePool.query('INSERT INTO users (id, email) VALUES ($1, $2), ($3, $4)', [
        ownerId,
        `${ownerId}@example.test`,
        memberId,
        `${memberId}@example.test`,
      ]);
      await upgradePool.query(
        `INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')`,
        [accountId, ownerId, memberId],
      );

      // Criterion 2: raw INSERT is refused on this freshly-upgraded database.
      await expect(
        withTenant(upgradeAppUserPool, accountId, ownerId, (client) =>
          client.query(
            `INSERT INTO audit_log (account_id, actor, action, payload, created_at)
             VALUES ($1, $2, 'decision_dial_changed', '{}', now())`,
            [accountId, ownerId],
          ),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });

      // Criterion 3: audit_write stamps correctly on this database.
      const { rows: writeRows } = await withTenant(upgradeAppUserPool, accountId, memberId, (client) =>
        client.query<{ audit_write: string }>(`SELECT audit_write('decision_dial_changed', '{"k":1}')`),
      );
      const id = writeRows[0]!.audit_write;
      const { rows: auditRows } = await upgradePool.query<{
        account_id: string;
        actor: string;
        payload: { k: number };
      }>(`SELECT account_id, actor, payload FROM audit_log WHERE id = $1`, [id]);
      expect(auditRows[0]!.account_id).toBe(accountId);
      expect(auditRows[0]!.actor).toBe(memberId);
      expect(auditRows[0]!.payload).toEqual({ k: 1 });

      // Criterion 11: the search_path pin is in place on this database.
      const { rows: proconfigRows } = await upgradePool.query<{ proconfig: string[] }>(
        `SELECT proconfig FROM pg_proc WHERE proname = 'account_members_keep_an_owner'`,
      );
      expect(proconfigRows[0]!.proconfig).toEqual(['search_path=pg_catalog, public, pg_temp']);

      await expect(
        withTenant(upgradeAppUserPool, accountId, ownerId, async (client) => {
          await client.query(`SET LOCAL search_path = ''`);
          await client.query(
            `UPDATE public.account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2`,
            [accountId, ownerId],
          );
        }),
      ).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    });
  });
});

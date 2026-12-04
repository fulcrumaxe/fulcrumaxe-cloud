import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** D#893 PR-5c (migration 1160): what the gh-proxy login may learn about the surfaces of the account that owns a sandbox's run. */

const ROLE = 'sandbox_surface_definer';
const FN = 'resolve_sandbox_surface_states(text)';
const PROXY_LOGIN = 'fx_ghsurf_test_login';

const EXPECTED_PRIVILEGES = [
  ...['account_id', 'status', 'sandbox_name'].map((c) => `column agent_runs.${c} SELECT`),
  ...['surface_key', 'state'].map((c) => `column surface_settings.${c} SELECT`),
  ...['account_id', 'surface_key', 'state'].map((c) => `column account_surfaces.${c} SELECT`),
  'schema public USAGE',
].sort();

interface Row { account_id: string; surface_key: string | null; env_state: string | null; account_state: string | null }

describe('migration 1160: resolve_sandbox_surface_states (D#893 PR-5c)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let proxyPool: Pool;
  let opsPool: Pool;
  let appPool: Pool;
  let staff: string;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DROP ROLE IF EXISTS ${PROXY_LOGIN}`);
    await admin.query(`CREATE ROLE ${PROXY_LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await admin.query(`GRANT run_binding_resolver TO ${PROXY_LOGIN}`);
    const u = new URL(process.env.DATABASE_URL!);
    u.username = PROXY_LOGIN;
    u.password = '';
    proxyPool = createPool(u.toString());
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    staff = randomUUID();
    await admin.query(`INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)`, [staff, `${staff}@example.test`]);
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM surface_settings WHERE changed_by_staff = $1`, [staff]);
    await admin.query(`DELETE FROM account_surfaces WHERE changed_by_staff = $1`, [staff]);
    await admin.query(`DELETE FROM platform_staff WHERE id = $1`, [staff]);
    await Promise.all([proxyPool.end(), opsPool.end(), appPool.end()]);
    await admin.query(`REVOKE run_binding_resolver FROM ${PROXY_LOGIN}`);
    await admin.query(`DROP ROLE ${PROXY_LOGIN}`);
    admin.release();
    await adminPool.end();
  });

  const account = async (): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status) VALUES ($1, 'starter', $2, 'active')`, [id, `cus_test_${id}`]);
    return id;
  };
  const run = async (accountId: string, status = 'running', name = `gs-${randomUUID()}`): Promise<string> => {
    await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status, sandbox_name) VALUES ($1, $2, 'executor', 'production', $3, $4)`, [randomUUID(), accountId, status, name]);
    return name;
  };
  const override = (acct: string, key: string, state: string) =>
    admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, $2, $3, $4, 'r')`, [acct, key, state, staff]);
  const ask = async (name: string | null, pool: Pool = proxyPool): Promise<Row[]> =>
    (await pool.query<Row>('SELECT * FROM resolve_sandbox_surface_states($1)', [name])).rows;

  it("answers the run's own account id and only that account's overrides, never another account's", async () => {
    const a = await account();
    const b = await account();
    await override(a, 'pipeline', 'on');
    await override(b, 'pipeline', 'off');
    await override(b, 'memory', 'on');
    expect(await ask(await run(a))).toEqual([{ account_id: a, surface_key: 'pipeline', env_state: null, account_state: 'on' }]);
    expect(await ask(await run(b))).toEqual([
      { account_id: b, surface_key: 'memory', env_state: null, account_state: 'on' },
      { account_id: b, surface_key: 'pipeline', env_state: null, account_state: 'off' },
    ]);
  });

  it('answers one anchor row (account id only) when the account has no override', async () => {
    const a = await account();
    const rows = await ask(await run(a));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.account_id === a && r.account_state === null)).toBe(true);
  });

  it('shows the environment layer next to the account layer for the same key', async () => {
    const a = await account();
    await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('assistant', 'on', $1, 'r') ON CONFLICT (surface_key) DO UPDATE SET state = 'on'`, [staff]);
    await override(a, 'assistant', 'off');
    const rows = await ask(await run(a));
    expect(rows.find((r) => r.surface_key === 'assistant')).toEqual({ account_id: a, surface_key: 'assistant', env_state: 'on', account_state: 'off' });
    await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'assistant'`);
  });

  it('answers no row when no live run names the account: an unknown name, null, empty, ended runs, two live runs under one name', async () => {
    const a = await account();
    const other = await account();
    await override(a, 'pipeline', 'on');
    expect(await ask(`gs-${randomUUID()}`)).toEqual([]);
    expect(await ask(null)).toEqual([]);
    expect(await ask('')).toEqual([]);
    for (const status of ['succeeded', 'failed', 'cancelled']) expect(await ask(await run(a, status)), status).toEqual([]);
    for (const status of ['pending', 'running', 'paused']) expect((await ask(await run(a, status))).length, status).toBeGreaterThan(0);
    const dup = await run(a);
    await run(a, 'running', dup);
    expect(await ask(dup)).toEqual([]);
    const cross = await run(a);
    await run(other, 'running', cross);
    expect(await ask(cross)).toEqual([]);
  });

  it('leaves app.account_id as it found it', async () => {
    const a = await account();
    const name = await run(a);
    const c = await proxyPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.account_id', 'sentinel', true)`);
      await c.query('SELECT * FROM resolve_sandbox_surface_states($1)', [name]);
      expect((await c.query(`SELECT current_setting('app.account_id', true) AS v`)).rows[0].v).toBe('sentinel');
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });

  describe('who may call it, and what the role holds', () => {
    it('only run_binding_resolver (and the owner) may execute it', async () => {
      const { rows } = await admin.query(
        `SELECT p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner,
                (SELECT array_agg(DISTINCT pg_get_userbyid(a.grantee)::text ORDER BY pg_get_userbyid(a.grantee)::text) FROM aclexplode(p.proacl) a) AS grantees,
                EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.is_grantable) AS grantable
           FROM pg_proc p WHERE p.oid = $1::regprocedure`,
        [FN],
      );
      expect(rows[0]).toEqual({ prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], owner: ROLE, grantees: [ROLE, 'run_binding_resolver'].sort(), grantable: false });
      for (const who of ['app_user', 'agent_run_writer', 'platform_ops', 'partner_user', 'ops_console']) {
        expect((await admin.query(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS ok`, [who, FN])).rows[0].ok, who).toBe(false);
      }
      for (const pool of [appPool, opsPool]) {
        await expect(pool.query('SELECT * FROM resolve_sandbox_surface_states($1)', ['x'])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
    });

    it('the proxy login still reads no table: the function is the only door', async () => {
      for (const table of ['surface_settings', 'account_surfaces', 'agent_runs']) {
        await expect(proxyPool.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
    });

    it('the role is NOLOGIN, unprivileged, has no members, and holds exactly the column SELECTs the body reads', async () => {
      const r = (await admin.query(`SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1`, [ROLE])).rows[0];
      expect(Object.values(r)).toEqual([false, false, false, false, false, false]);
      expect((await admin.query(`SELECT count(*)::int AS n FROM pg_auth_members WHERE roleid = $1::regrole OR member = $1::regrole`, [ROLE])).rows[0].n).toBe(0);
      const held = await admin.query<{ x: string }>(
        `WITH r AS (SELECT oid FROM pg_roles WHERE rolname = $1)
         SELECT 'table ' || c.relname || ' ' || a.privilege_type AS x FROM pg_class c, aclexplode(c.relacl) a, r WHERE a.grantee = r.oid
         UNION ALL SELECT 'column ' || c.relname || '.' || t.attname || ' ' || a.privilege_type FROM pg_class c JOIN pg_attribute t ON t.attrelid = c.oid, aclexplode(t.attacl) a, r WHERE a.grantee = r.oid
         UNION ALL SELECT 'schema ' || n.nspname || ' ' || a.privilege_type FROM pg_namespace n, aclexplode(n.nspacl) a, r WHERE a.grantee = r.oid AND n.nspname = 'public'`,
        [ROLE],
      );
      expect(held.rows.map((x) => x.x).sort()).toEqual(EXPECTED_PRIVILEGES);
      const owned = await admin.query<{ s: string }>(`SELECT p.oid::regprocedure::text AS s FROM pg_proc p WHERE p.proowner = $1::regrole`, [ROLE]);
      expect(owned.rows.map((x) => x.s)).toEqual([FN]);
      expect((await admin.query(`SELECT has_schema_privilege($1, 'public', 'CREATE') AS ok`, [ROLE])).rows[0].ok).toBe(false);
    });

    it('its policies are its own and SELECT only; the account one reads app.account_id', async () => {
      const { rows } = await admin.query<{ tablename: string; cmd: string; roles: string[]; qual: string }>(
        `SELECT tablename, cmd, roles::text[] AS roles, qual FROM pg_policies WHERE policyname = 'sandbox_surface_definer_select' ORDER BY tablename`,
      );
      expect(rows.map((r) => [r.tablename, r.cmd, r.roles])).toEqual([
        ['account_surfaces', 'SELECT', [ROLE]],
        ['agent_runs', 'SELECT', [ROLE]],
        ['surface_settings', 'SELECT', [ROLE]],
      ]);
      expect(rows.find((r) => r.tablename === 'account_surfaces')!.qual).toContain("current_setting('app.account_id'");
    });
  });
});

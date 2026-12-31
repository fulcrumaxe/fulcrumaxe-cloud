import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { findOpsInventoryViolations } from '../src/opsInventory.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** D#893 PR-2 (migration 1154): the stored state of the product surfaces, per environment and per account, and the only way to change it. */

/** The frozen key list as migration 1154 wrote it (ten keys). */
const TEN_KEYS = ['engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute'];
/** The list after migration 1157 added `labs`. */
const ELEVEN_KEYS = [...TEN_KEYS, 'labs'];
/** The list after migration 1161 added `engine_assistant`. */
const TWELVE_KEYS = [...ELEVEN_KEYS, 'engine_assistant'];
/** The list after migration 1165 added `apps` and `app_market`. packages/features/test/surfaces.test.ts pins the same list on the code side. */
const FOURTEEN_KEYS = [...TWELVE_KEYS, 'apps', 'app_market'];
/** The list after migration 1269 added `machines`. */
const KEYS = [...FOURTEEN_KEYS, 'machines'];

const MIGRATION = fileURLToPath(new URL('../migrations/1154_surface_settings.sql', import.meta.url));
const MIGRATION_LABS = fileURLToPath(new URL('../migrations/1157_surface_key_labs.sql', import.meta.url));
const MIGRATION_ENGINE_ASSISTANT = fileURLToPath(new URL('../migrations/1161_surface_key_engine_assistant.sql', import.meta.url));
const MIGRATION_APPS = fileURLToPath(new URL('../migrations/1165_surface_keys_apps.sql', import.meta.url));
const MIGRATION_MACHINES = fileURLToPath(new URL('../migrations/1269_surface_key_machines.sql', import.meta.url));
const SURFACES_TS = fileURLToPath(new URL('../../features/src/surfaces.ts', import.meta.url));

const quoted = (list: string): string[] => [...list.matchAll(/['"]([a-z_]+)['"]/g)].map((m) => m[1]!);

describe('surface settings: the key list stays in step with the catalogue', () => {
  it('both CHECK constraints in 1154 list the original ten keys', () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    const checks = [...sql.matchAll(/CONSTRAINT (\w+_key_check) CHECK \(surface_key IN \(([^)]*)\)\)/g)];
    expect(checks.map((m) => m[1])).toEqual(['surface_settings_key_check', 'account_surfaces_key_check']);
    for (const m of checks) expect(quoted(m[2]!)).toEqual(TEN_KEYS);
  });

  it('1157 re-adds both CHECK constraints (same names) with exactly the frozen keys, `labs` last', () => {
    const sql = readFileSync(MIGRATION_LABS, 'utf8');
    const checks = [...sql.matchAll(/ADD CONSTRAINT (\w+_key_check) CHECK \(surface_key IN \(([^)]*)\)\)/g)];
    expect(checks.map((m) => m[1])).toEqual(['surface_settings_key_check', 'account_surfaces_key_check']);
    for (const m of checks) expect(quoted(m[2]!)).toEqual(ELEVEN_KEYS);
  });

  it('1161 re-adds both CHECK constraints (same names) with exactly the frozen keys, `engine_assistant` last', () => {
    const sql = readFileSync(MIGRATION_ENGINE_ASSISTANT, 'utf8');
    const checks = [...sql.matchAll(/ADD CONSTRAINT (\w+_key_check) CHECK \(surface_key IN \(([^)]*)\)\)/g)];
    expect(checks.map((m) => m[1])).toEqual(['surface_settings_key_check', 'account_surfaces_key_check']);
    for (const m of checks) expect(quoted(m[2]!)).toEqual(TWELVE_KEYS);
  });

  it('1165 re-adds both CHECK constraints (same names) with exactly the frozen keys, `apps` and `app_market` last', () => {
    const sql = readFileSync(MIGRATION_APPS, 'utf8');
    const checks = [...sql.matchAll(/ADD CONSTRAINT (\w+_key_check) CHECK \(surface_key IN \(([^)]*)\)\)/g)];
    expect(checks.map((m) => m[1])).toEqual(['surface_settings_key_check', 'account_surfaces_key_check']);
    for (const m of checks) expect(quoted(m[2]!)).toEqual(FOURTEEN_KEYS);
  });

  it('1269 re-adds both CHECK constraints (same names) with exactly the frozen keys, `machines` last', () => {
    const sql = readFileSync(MIGRATION_MACHINES, 'utf8');
    const checks = [...sql.matchAll(/ADD CONSTRAINT (\w+_key_check) CHECK \(surface_key IN \(([^)]*)\)\)/g)];
    expect(checks.map((m) => m[1])).toEqual(['surface_settings_key_check', 'account_surfaces_key_check']);
    for (const m of checks) expect(quoted(m[2]!)).toEqual(KEYS);
  });

  it('matches SURFACE_KEYS in the catalogue whenever the catalogue file is present', () => {
    // The catalogue lands in its own change; until it is on this branch the pinned list above is the check, and this one starts running the moment the file exists.
    if (!existsSync(SURFACES_TS)) return;
    const src = readFileSync(SURFACES_TS, 'utf8');
    const m = /export const SURFACE_KEYS = \[([^\]]*)\]/.exec(src);
    expect(m, 'SURFACE_KEYS not found in surfaces.ts').not.toBeNull();
    expect(quoted(m![1]!)).toEqual(KEYS);
  });
});

describe('surface settings [pg]', () => {
  let pool: Pool;
  let admin: PoolClient;
  const staffIds: string[] = [];
  const accountIds: string[] = [];

  const newStaff = async (active = true): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', $3)`, [id, `${id}@example.test`, active]);
    staffIds.push(id);
    return id;
  };
  const newAccount = async (onboarding = false): Promise<string> => {
    const id = randomUUID();
    if (onboarding) await admin.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [id]);
    else await admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status, hosted_plan_paid) VALUES ($1, 'starter', $2, 'active', true)`, [id, `cus_test_${id}`]);
    accountIds.push(id);
    return id;
  };

  /** Runs `fn` as `role` in a transaction that is always rolled back. */
  const as = async <T>(role: string, settings: Record<string, string>, fn: (c: PoolClient) => Promise<T>): Promise<T> => {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      for (const [k, v] of Object.entries(settings)) await admin.query(`SELECT set_config($1, $2, true)`, [k, v]);
      return await fn(admin);
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  /** Runs `fn` as the staff console for one staff member; `check` runs as the migration owner on the same transaction before it rolls back. */
  // Everything an asStaff body writes lands in one transaction, so created_at ties (now() is fixed per
  // transaction) and ids are random uuids. cmin is the command counter that inserted the row: strictly
  // increasing per statement, unlike ctid, which follows free space and can come back reversed.
  const asStaff = async <T>(staff: string | undefined, fn: (c: PoolClient) => Promise<T>, check?: (c: PoolClient) => Promise<void>): Promise<T> => {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE ops_console');
      if (staff) await admin.query(`SELECT set_config('app.staff_id', $1, true)`, [staff]);
      const out = await fn(admin);
      if (check) {
        await admin.query('RESET ROLE');
        await check(admin);
      }
      return out;
    } finally {
      await admin.query('ROLLBACK');
    }
  };

  const setEnv = (c: PoolClient, key: string, state: string, reason = 'launch check') => c.query(`SELECT ops_set_surface($1, $2, $3) AS v`, [key, state, reason]);
  const setAcct = (c: PoolClient, acct: string, key: string, state: string, reason = 'beta customer') => c.query(`SELECT ops_set_account_surface($1, $2, $3, $4) AS v`, [acct, key, state, reason]);

  beforeAll(async () => {
    pool = createPool(process.env.DATABASE_URL!);
    admin = await pool.connect();
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [accountIds]);
    await admin.query(`DELETE FROM staff_audit_log WHERE staff_id = ANY($1::uuid[])`, [staffIds]);
    await admin.query(`DELETE FROM platform_staff WHERE id = ANY($1::uuid[])`, [staffIds]);
    admin.release();
    await pool.end();
  });

  describe('one row per (scope, key)', () => {
    it('the environment table has one row per key: a second insert for the key is a unique violation', async () => {
      const staff = await newStaff();
      await admin.query('BEGIN');
      try {
        await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('pipeline', 'on', $1, 'first')`, [staff]);
        await expect(admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('pipeline', 'off', $1, 'second')`, [staff])).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
      } finally {
        await admin.query('ROLLBACK');
      }
    });

    it('the account table has one row per (account, key); the same key on another account is a different row', async () => {
      const staff = await newStaff();
      const a = await newAccount();
      const b = await newAccount();
      await admin.query('BEGIN');
      try {
        const ins = (acct: string, state: string) => admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', $2, $3, 'r')`, [acct, state, staff]);
        await ins(a, 'on');
        await admin.query('SAVEPOINT dup');
        await expect(ins(a, 'off')).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
        await admin.query('ROLLBACK TO SAVEPOINT dup');
        await ins(b, 'off');
      } finally {
        await admin.query('ROLLBACK');
      }
    });

    it('setting the same key twice keeps one row, with the newest state and the staff member who set it', async () => {
      const first = await newStaff();
      const second = await newStaff();
      const acct = await newAccount();
      await asStaff(first, async (c) => {
        await setEnv(c, 'pipeline', 'on');
        await setAcct(c, acct, 'memory', 'on');
        await c.query(`SELECT set_config('app.staff_id', $1, true)`, [second]);
        await setEnv(c, 'pipeline', 'off', 'turned back off');
        await setAcct(c, acct, 'memory', 'off', 'turned back off');
      }, async (c) => {
        const env = await c.query(`SELECT state, changed_by_staff, reason FROM surface_settings WHERE surface_key = 'pipeline'`);
        expect(env.rows).toEqual([{ state: 'off', changed_by_staff: second, reason: 'turned back off' }]);
        const own = await c.query(`SELECT state, changed_by_staff FROM account_surfaces WHERE account_id = $1`, [acct]);
        expect(own.rows).toEqual([{ state: 'off', changed_by_staff: second }]);
      });
    });
  });

  describe('what a row may hold', () => {
    it('refuses an unknown key, a state other than on or off, a blank or long reason and turning engine off, in both tables', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      const envRow = (key: string, state: string, reason: string) => admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ($1, $2, $3, $4)`, [key, state, staff, reason]);
      const acctRow = (key: string, state: string, reason: string) => admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, $2, $3, $4, $5)`, [acct, key, state, staff, reason]);
      for (const insert of [envRow, (k: string, s: string, r: string) => acctRow(k, s, r)]) {
        await admin.query('BEGIN');
        try {
          for (const [k, s, r] of [['nonsense', 'on', 'r'], ['pipeline', 'maybe', 'r'], ['pipeline', 'on', '   '], ['pipeline', 'on', 'x'.repeat(1001)], ['engine', 'off', 'r']] as const) {
            await admin.query('SAVEPOINT s');
            await expect(insert(k, s, r), `${k}/${s}`).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
            await admin.query('ROLLBACK TO SAVEPOINT s');
          }
          await insert('engine', 'on', 'r');
        } finally {
          await admin.query('ROLLBACK');
        }
      }
    });

    it('an account override goes with the account', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', 'on', $2, 'r')`, [acct, staff]);
      await admin.query(`DELETE FROM accounts WHERE id = $1`, [acct]);
      expect((await admin.query(`SELECT 1 FROM account_surfaces WHERE account_id = $1`, [acct])).rowCount).toBe(0);
    });
  });

  describe('a tenant can read what the shell needs and write nothing', () => {
    it('app_user cannot insert, update or delete in either table, and cannot execute the setters', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('sitekit', 'on', $1, 'seed')`, [staff]);
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'sitekit', 'on', $2, 'seed')`, [acct, staff]);
      try {
        const denied: Array<[string, string, unknown[]]> = [
          ['insert env', `INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('memory', 'on', $1, 'x')`, [staff]],
          ['update env', `UPDATE surface_settings SET state = 'off'`, []],
          ['delete env', `DELETE FROM surface_settings`, []],
          ['insert account', `INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', 'on', $2, 'x')`, [acct, staff]],
          ['update account', `UPDATE account_surfaces SET state = 'off'`, []],
          ['delete account', `DELETE FROM account_surfaces`, []],
          ['setter env', `SELECT ops_set_surface('memory', 'on', 'x')`, []],
          ['clear env', `SELECT ops_clear_surface('sitekit', 'x')`, []],
          ['setter account', `SELECT ops_set_account_surface($1, 'memory', 'on', 'x')`, [acct]],
          ['clear account', `SELECT ops_clear_account_surface($1, 'sitekit', 'x')`, [acct]],
        ];
        for (const role of ['app_user', 'platform_ops']) {
          for (const [label, sql, params] of denied) {
            await expect(as(role, { 'app.account_id': acct, 'app.staff_id': staff }, (c) => c.query(sql, params)), `${role}: ${label}`).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
          }
        }
        // The same attempts changed nothing.
        expect((await admin.query(`SELECT state FROM surface_settings WHERE surface_key = 'sitekit'`)).rows).toEqual([{ state: 'on' }]);
        expect((await admin.query(`SELECT state FROM account_surfaces WHERE account_id = $1`, [acct])).rows).toEqual([{ state: 'on' }]);
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'sitekit'`);
      }
    });

    it('the staff console login has no table privilege, so only the four functions reach the data', async () => {
      await expect(as('ops_console', {}, (c) => c.query(`SELECT * FROM surface_settings`))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(as('ops_console', {}, (c) => c.query(`SELECT * FROM account_surfaces`))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(as('ops_console', {}, (c) => c.query(`DELETE FROM surface_settings`))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });

    it("an account sees the environment rows and its own overrides, never another account's; an unset account sees none", async () => {
      const staff = await newStaff();
      const mine = await newAccount();
      const other = await newAccount();
      await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('assistant', 'on', $1, 'seed')`, [staff]);
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', 'on', $3, 'seed'), ($2, 'memory', 'off', $3, 'seed'), ($2, 'vercel', 'on', $3, 'seed')`, [mine, other, staff]);
      try {
        const rows = await as('app_user', { 'app.account_id': mine }, async (c) => ({
          env: (await c.query(`SELECT surface_key, state FROM surface_settings ORDER BY 1`)).rows,
          own: (await c.query(`SELECT account_id, surface_key, state FROM account_surfaces ORDER BY 2`)).rows,
          theirs: (await c.query(`SELECT 1 FROM account_surfaces WHERE account_id = $1`, [other])).rowCount,
        }));
        expect(rows.env).toEqual([{ surface_key: 'assistant', state: 'on' }]);
        expect(rows.own).toEqual([{ account_id: mine, surface_key: 'memory', state: 'on' }]);
        expect(rows.theirs).toBe(0);
        const none = await as('app_user', {}, async (c) => (await c.query(`SELECT 1 FROM account_surfaces`)).rowCount);
        expect(none).toBe(0);
        // The session's own account cannot be widened by naming a different one in the query.
        const widened = await as('app_user', { 'app.account_id': mine }, async (c) => (await c.query(`SELECT 1 FROM account_surfaces WHERE account_id = $1 OR true`, [other])).rowCount);
        expect(widened).toBe(1);
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'assistant'`);
      }
    });

    it('the labs key is accepted on both tables and an unknown key is still refused (1157)', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      try {
        await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('labs', 'on', $1, 'seed')`, [staff]);
        await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'labs', 'on', $2, 'seed')`, [acct, staff]);
        await expect(admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('labz', 'on', $1, 'seed')`, [staff])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
        await expect(admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'labz', 'on', $2, 'seed')`, [acct, staff])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'labs'`);
      }
    });

    it('the engine_assistant key is accepted on both tables and an unknown key is still refused (1161)', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      try {
        await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('engine_assistant', 'on', $1, 'seed')`, [staff]);
        await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'engine_assistant', 'on', $2, 'seed')`, [acct, staff]);
        await expect(admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('engine_assist', 'on', $1, 'seed')`, [staff])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'engine_assistant'`);
      }
    });

    it('the apps and app_market keys are accepted on both tables (1165)', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      try {
        for (const key of ['apps', 'app_market']) {
          await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ($1, 'off', $2, 'seed')`, [key, staff]);
          await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, $2, 'off', $3, 'seed')`, [acct, key, staff]);
        }
        await expect(admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('app', 'on', $1, 'seed')`, [staff])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key IN ('apps', 'app_market')`);
      }
    });

    it('an account that has not subscribed yet can read the state (no active-account condition)', async () => {
      const staff = await newStaff();
      const onboarding = await newAccount(true);
      await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('compute', 'off', $1, 'seed')`, [staff]);
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', 'on', $2, 'seed')`, [onboarding, staff]);
      try {
        const out = await as('app_user', { 'app.account_id': onboarding }, async (c) => ({
          env: (await c.query(`SELECT surface_key FROM surface_settings`)).rows,
          own: (await c.query(`SELECT surface_key FROM account_surfaces`)).rows,
        }));
        expect(out).toEqual({ env: [{ surface_key: 'compute' }], own: [{ surface_key: 'memory' }] });
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'compute'`);
      }
    });

    it('the readers cannot see who changed a setting or why', async () => {
      const acct = await newAccount();
      for (const role of ['app_user', 'platform_ops']) {
        for (const col of ['changed_by_staff', 'reason', 'changed_at']) {
          for (const table of ['surface_settings', 'account_surfaces']) {
            await expect(as(role, { 'app.account_id': acct }, (c) => c.query(`SELECT ${col} FROM ${table}`)), `${role} ${table}.${col}`).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
          }
        }
      }
    });

    it('platform_ops reads every account\'s overrides (cron and webhook paths work across accounts)', async () => {
      const staff = await newStaff();
      const a = await newAccount();
      const b = await newAccount();
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', 'on', $3, 's'), ($2, 'memory', 'off', $3, 's')`, [a, b, staff]);
      const rows = await as('platform_ops', {}, async (c) => (await c.query(`SELECT account_id, state FROM account_surfaces WHERE account_id = ANY($1::uuid[]) ORDER BY state DESC`, [[a, b]])).rows);
      expect(rows).toEqual([{ account_id: a, state: 'on' }, { account_id: b, state: 'off' }]);
    });
  });

  describe('surface_states(): the one read path', () => {
    const states = (role: string, settings: Record<string, string>) =>
      as(role, settings, async (c) => (await c.query(`SELECT * FROM surface_states()`)).rows);

    it("returns the environment rows and the session account's overrides as raw (env_state, account_state) pairs, and never another account's", async () => {
      const staff = await newStaff();
      const mine = await newAccount();
      const other = await newAccount();
      await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('pipeline', 'off', $1, 's'), ('assistant', 'on', $1, 's')`, [staff]);
      await admin.query(
        `INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'pipeline', 'on', $3, 's'), ($1, 'memory', 'on', $3, 's'), ($2, 'pipeline', 'off', $3, 's'), ($2, 'vercel', 'on', $3, 's')`,
        [mine, other, staff],
      );
      try {
        const expected = [
          { surface_key: 'assistant', env_state: 'on', account_state: null },
          { surface_key: 'memory', env_state: null, account_state: 'on' },
          { surface_key: 'pipeline', env_state: 'off', account_state: 'on' },
        ];
        for (const role of ['app_user', 'platform_ops']) {
          expect(await states(role, { 'app.account_id': mine }), role).toEqual(expected);
        }
        // The other account's own call sees its own rows, and the first one's are not in them.
        expect(await states('app_user', { 'app.account_id': other })).toEqual([
          { surface_key: 'assistant', env_state: 'on', account_state: null },
          { surface_key: 'pipeline', env_state: 'off', account_state: 'off' },
          { surface_key: 'vercel', env_state: null, account_state: 'on' },
        ]);
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key IN ('pipeline', 'assistant')`);
      }
    });

    it('with no account set it returns the environment rows only, with no account state', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('sitekit', 'on', $1, 's')`, [staff]);
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', 'on', $2, 's')`, [acct, staff]);
      try {
        for (const settings of [{} as Record<string, string>, { 'app.account_id': '' }]) {
          expect(await states('app_user', settings)).toEqual([{ surface_key: 'sitekit', env_state: 'on', account_state: null }]);
          expect(await states('platform_ops', settings)).toEqual([{ surface_key: 'sitekit', env_state: 'on', account_state: null }]);
        }
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'sitekit'`);
      }
    });

    it('never returns who changed a setting, why or when, and takes no account argument', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'memory', 'on', $2, 'secret staff reason')`, [acct, staff]);
      const rows = await states('app_user', { 'app.account_id': acct });
      expect(Object.keys(rows[0]!).sort()).toEqual(['account_state', 'env_state', 'surface_key']);
      expect(JSON.stringify(rows)).not.toContain('secret staff reason');
      expect(JSON.stringify(rows)).not.toContain(staff);
      await expect(as('app_user', { 'app.account_id': acct }, (c) => c.query(`SELECT * FROM surface_states($1)`, [acct]))).rejects.toMatchObject({ code: '42883' });
    });

    it('is executable by app_user and platform_ops only: not PUBLIC, not the staff console', async () => {
      const { rows } = await admin.query(`SELECT proacl::text AS acl, prosecdef, provolatile, pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'surface_states' AND pronamespace = 'public'::regnamespace`);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ prosecdef: true, provolatile: 's', owner: 'surface_definer' });
      expect([...rows[0].acl.matchAll(/[{,]([a-z_]*)=X/g)].map((m: RegExpMatchArray) => m[1]).sort()).toEqual(['app_user', 'platform_ops', 'surface_definer']);
      await expect(as('ops_console', {}, (c) => c.query(`SELECT * FROM surface_states()`))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
  });

  describe('every change is made by a staff member and audited', () => {
    it('an environment change writes the staff audit row with the reason, the new state and the previous one, and no tenant audit row', async () => {
      const staff = await newStaff();
      const before = (await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE actor = $1`, [`staff:${staff}`])).rows[0].n;
      await asStaff(staff, async (c) => {
        expect((await setEnv(c, 'pipeline', 'on', '  open the pipeline  ')).rows).toEqual([{ v: 'on' }]);
        await setEnv(c, 'pipeline', 'off', 'closing it again');
      }, async (c) => {
        const rows = await c.query(`SELECT action, account_id, reason, payload FROM staff_audit_log WHERE staff_id = $1 ORDER BY cmin::text::int`, [staff]);
        expect(rows.rows).toEqual([
          { action: 'surface.environment_set', account_id: null, reason: 'open the pipeline', payload: { surface_key: 'pipeline', state: 'on', previous: null } },
          { action: 'surface.environment_set', account_id: null, reason: 'closing it again', payload: { surface_key: 'pipeline', state: 'off', previous: 'on' } },
        ]);
        expect((await c.query(`SELECT count(*)::int AS n FROM audit_log WHERE actor = $1`, [`staff:${staff}`])).rows[0].n).toBe(before);
      });
    });

    it("an account change writes the staff audit row and the account's own audit row, stamped with the staff actor and without the reason", async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      await asStaff(staff, async (c) => {
        await setAcct(c, acct, 'memory', 'on', 'private beta reason');
        await c.query(`SELECT ops_clear_account_surface($1, 'memory', 'beta over')`, [acct]);
      }, async (c) => {
        const staffRows = await c.query(`SELECT action, reason, payload FROM staff_audit_log WHERE staff_id = $1 AND account_id = $2 ORDER BY cmin::text::int`, [staff, acct]);
        expect(staffRows.rows).toEqual([
          { action: 'surface.account_set', reason: 'private beta reason', payload: { surface_key: 'memory', state: 'on', previous: null } },
          { action: 'surface.account_cleared', reason: 'beta over', payload: { surface_key: 'memory', previous: 'on' } },
        ]);
        const tenantRows = await c.query(`SELECT action, actor, payload FROM audit_log WHERE account_id = $1 AND actor = $2 ORDER BY cmin::text::int`, [acct, `staff:${staff}`]);
        expect(tenantRows.rows).toEqual([
          { action: 'surface.account_set', actor: `staff:${staff}`, payload: { surface_key: 'memory', state: 'on', previous: null } },
          { action: 'surface.account_cleared', actor: `staff:${staff}`, payload: { surface_key: 'memory', previous: 'on' } },
        ]);
        expect(JSON.stringify(tenantRows.rows)).not.toContain('private beta reason');
      });
    });

    it('clearing a setting restores the default: the row is gone, and clearing what is not there writes nothing', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      await asStaff(staff, async (c) => {
        await setEnv(c, 'vercel', 'on');
        expect((await c.query(`SELECT ops_clear_surface('vercel', 'back to default') AS v`)).rows).toEqual([{ v: true }]);
        expect((await c.query(`SELECT ops_clear_surface('vercel', 'again') AS v`)).rows).toEqual([{ v: false }]);
        expect((await c.query(`SELECT ops_clear_account_surface($1, 'vercel', 'nothing here') AS v`, [acct])).rows).toEqual([{ v: false }]);
      }, async (c) => {
        expect((await c.query(`SELECT 1 FROM surface_settings WHERE surface_key = 'vercel'`)).rowCount).toBe(0);
        const actions = (await c.query(`SELECT action FROM staff_audit_log WHERE staff_id = $1 ORDER BY cmin::text::int`, [staff])).rows.map((r) => r.action);
        expect(actions).toEqual(['surface.environment_set', 'surface.environment_cleared']);
      });
    });

    it('refuses without an active staff session: none, an unknown id, an inactive member', async () => {
      const inactive = await newStaff(false);
      const acct = await newAccount();
      for (const who of [undefined, randomUUID(), inactive]) {
        await expect(asStaff(who, (c) => setEnv(c, 'pipeline', 'on')), String(who)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
        await expect(asStaff(who, (c) => setAcct(c, acct, 'memory', 'on')), String(who)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
        await expect(asStaff(who, (c) => c.query(`SELECT ops_clear_surface('pipeline', 'x')`)), String(who)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
      expect((await admin.query(`SELECT 1 FROM surface_settings WHERE surface_key = 'pipeline'`)).rowCount).toBe(0);
    });

    it('refuses a bad state, a blank reason, an unknown key, engine off and an unknown account, and writes no audit row for them', async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      const attempts: Array<[string, (c: PoolClient) => Promise<unknown>, string]> = [
        ['bad state', (c) => setEnv(c, 'pipeline', 'maybe'), PG_ERROR.INVALID_PARAMETER_VALUE],
        ['blank reason', (c) => setEnv(c, 'pipeline', 'on', '  '), PG_ERROR.INVALID_PARAMETER_VALUE],
        ['unknown key', (c) => setEnv(c, 'nonsense', 'on'), PG_ERROR.CHECK_VIOLATION],
        ['engine off', (c) => setEnv(c, 'engine', 'off'), PG_ERROR.CHECK_VIOLATION],
        ['account bad state', (c) => setAcct(c, acct, 'memory', 'maybe'), PG_ERROR.INVALID_PARAMETER_VALUE],
        ['account blank reason', (c) => setAcct(c, acct, 'memory', 'on', ''), PG_ERROR.INVALID_PARAMETER_VALUE],
        ['account unknown key', (c) => setAcct(c, acct, 'nonsense', 'on'), PG_ERROR.CHECK_VIOLATION],
        ['account engine off', (c) => setAcct(c, acct, 'engine', 'off'), PG_ERROR.CHECK_VIOLATION],
        ['unknown account', (c) => setAcct(c, randomUUID(), 'memory', 'on'), PG_ERROR.INVALID_PARAMETER_VALUE],
        ['null account', (c) => c.query(`SELECT ops_set_account_surface(NULL, 'memory', 'on', 'r')`), PG_ERROR.INVALID_PARAMETER_VALUE],
      ];
      for (const [label, run, code] of attempts) {
        await expect(asStaff(staff, run), label).rejects.toMatchObject({ code });
      }
      expect((await admin.query(`SELECT 1 FROM staff_audit_log WHERE staff_id = $1`, [staff])).rowCount).toBe(0);
    });
  });

  describe('the staff console and the ops inventory', () => {
    it('ops_console can execute the four new functions, and they pass the ops inventory (definer, pinned path, no other grantee)', async () => {
      const { rows } = await admin.query<{ sig: string }>(`
        SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig
          FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE '%surface%' AND p.proname <> 'ops_surface_account_lookup'
           AND has_function_privilege('ops_console', p.oid, 'EXECUTE')
         ORDER BY 1`);
      expect(rows.map((r) => r.sig)).toEqual([
        'ops_clear_account_surface(p_account_id uuid, p_surface_key text, p_reason text)',
        'ops_clear_surface(p_surface_key text, p_reason text)',
        'ops_set_account_surface(p_account_id uuid, p_surface_key text, p_state text, p_reason text)',
        'ops_set_surface(p_surface_key text, p_state text, p_reason text)',
      ]);
      expect(await findOpsInventoryViolations(admin)).toEqual([]);
    });

    it('both tables force row security and grant nothing to PUBLIC', async () => {
      const { rows } = await admin.query(`SELECT relname, relrowsecurity, relforcerowsecurity, relacl::text AS acl FROM pg_class WHERE relname IN ('surface_settings', 'account_surfaces') AND relnamespace = 'public'::regnamespace ORDER BY relname`);
      expect(rows.map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity])).toEqual([['account_surfaces', true, true], ['surface_settings', true, true]]);
      for (const r of rows) expect(r.acl ?? '').not.toMatch(/(^|[{,])=/);
    });
  });
});

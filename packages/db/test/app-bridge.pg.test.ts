import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppManifest } from '@fx/app-manifest';
import { AppBridgeStore, BRIDGE_CALLS_PER_DAY } from '../src/appBridge.js';
import { AppCatalog } from '../src/appCatalog.js';
import { PgBundleStore } from '../src/appBlobs.js';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** Forge workspace apps FA-05a (migration 1171): the per-call record, the install resolver, the aggregate row and the 90-day prune. */

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const FUNCTIONS = ['app_bridge_resolve', 'app_bridge_audit', 'app_bridge_audit_list', 'app_bridge_calls_prune', 'app_bridge_reserve_model_call'];

describe('apps bridge record [pg]', () => {
  let pool: Pool;
  let db: PoolClient;
  const accounts: string[] = [];
  const U = randomUUID();
  const acting = (account: string) => db.query(`SELECT set_config('app.account_id', $1, false)`, [account]);
  const newAccount = async (): Promise<string> => {
    const id = randomUUID();
    await db.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [id]);
    accounts.push(id);
    return id;
  };
  const n = async (sql: string, args: unknown[] = []): Promise<number> => Number((await db.query<{ n: string }>(sql, args)).rows[0]!.n);
  /** An installed app in the account the session is acting for. */
  async function install(scopes: string[]): Promise<{ installId: string; hash: string; appId: string }> {
    const tag = randomUUID();
    const text = `<html>${tag}</html>`;
    await new PgBundleStore(db).put(new TextEncoder().encode(text), 'text/html; charset=utf-8');
    const cat = new AppCatalog(db);
    const appId = await cat.create(`Board ${tag.slice(0, 6)}`, U, 99);
    const hash = sha(tag);
    const manifest = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'index.html', scopes } as AppManifest;
    await cat.createVersion(appId, U, { version: '1.0.0', manifest, bundleSha256: hash, files: [{ path: 'index.html', sha256: sha(text), contentType: 'text/html; charset=utf-8' }] });
    const installId = await cat.install(appId, U, hash, scopes);
    return { installId, hash, appId };
  }
  const asRole = async (role: string, fn: () => Promise<void>) => {
    await db.query('BEGIN');
    try {
      await db.query(`SET LOCAL ROLE ${role}`);
      await fn();
    } finally {
      await db.query('ROLLBACK');
    }
  };

  beforeAll(async () => {
    pool = createPool(process.env.DATABASE_URL!);
    db = await pool.connect();
  });
  afterAll(async () => {
    await db.query(`SELECT set_config('app.account_id', '', false)`);
    await db.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [accounts]);
    db.release();
    await pool.end();
  });

  it('resolve answers the install of the session account only: another account and a missing id are the same empty answer', async () => {
    const a = await newAccount();
    const b = await newAccount();
    await acting(b);
    const theirs = await install(['runs:read']);
    await acting(a);
    const mine = await install(['runs:read', 'repos:read']);
    const store = new AppBridgeStore(db);
    expect(await store.resolve(mine.installId)).toMatchObject({ appId: mine.appId, bundleSha256: mine.hash, approvedScopes: ['repos:read', 'runs:read'], callsToday: 0 });
    expect(await store.resolve(theirs.installId)).toBeNull();
    expect(await store.resolve(randomUUID())).toBeNull();
  });

  it('audit takes the app and its name from the install, only when it is the session account\'s own', async () => {
    const a = await newAccount();
    const b = await newAccount();
    await acting(b);
    const theirs = await install(['runs:read']);
    await acting(a);
    const mine = await install(['runs:read']);
    const store = new AppBridgeStore(db);
    const base = { userId: U, bundleSha256: mine.hash, op: 'runs.list', phase: 'final', outcome: 'ok' } as const;
    await store.audit({ ...base, installId: mine.installId });
    await store.audit({ ...base, installId: theirs.installId, errorCode: 'app_not_installed', outcome: 'refused' });
    await store.audit({ ...base, installId: null, errorCode: 'surface_off', outcome: 'refused' });
    const { rows } = await db.query(`SELECT app_id, install_id, app_name, account_id FROM app_bridge_calls WHERE account_id = $1 ORDER BY id`, [a]);
    expect(rows.map((r) => [r.app_id, r.install_id, r.app_name === null])).toEqual([[mine.appId, mine.installId, false], [null, null, true], [null, null, true]]);
    expect(await n(`SELECT count(*) AS n FROM app_bridge_calls WHERE account_id = $1`, [b])).toBe(0);
    const day = await store.resolve(mine.installId);
    expect(day?.callsToday).toBe(1);
  });

  it('the daily count stops at the cap the caller passes, so a raised cap still counts past the old figure', async () => {
    const a = await newAccount();
    await acting(a);
    const mine = await install(['runs:read']);
    const store = new AppBridgeStore(db);
    await db.query(
      `INSERT INTO app_bridge_calls (account_id, user_id, install_id, app_id, bundle_sha256, op, phase, outcome, at)
       SELECT $1, $2, $3, $4, $5, 'runs.list', 'final', 'ok', now() FROM generate_series(1, 30005)`,
      [a, U, mine.installId, mine.appId, mine.hash],
    );
    expect((await store.resolve(mine.installId, 5))?.callsToday).toBe(5);
    expect((await store.resolve(mine.installId, BRIDGE_CALLS_PER_DAY))?.callsToday).toBe(BRIDGE_CALLS_PER_DAY);
    expect((await store.resolve(mine.installId, BRIDGE_CALLS_PER_DAY * 2))?.callsToday).toBe(30005);
  });

  it('the reservation reads the owner\'s daily cap itself: a row wins over the cap argument, lowering it applies at once, and an app with no row uses the argument (1191)', async () => {
    const a = await newAccount();
    await acting(a);
    const mine = await install(['runs:read']);
    const store = new AppBridgeStore(db);
    const reserve = () => store.reserveModelCall(U, mine.installId, mine.hash, 'model.call', 100); // the caller's (stale or default) figure is 100
    const setCap = (n: number) => db.query(`INSERT INTO app_model_limits (account_id, app_id, daily_calls, per_minute, max_output_tokens, max_input_bytes) VALUES ($1, $2, $3, 10, 100, 1000) ON CONFLICT (account_id, app_id) DO UPDATE SET daily_calls = EXCLUDED.daily_calls`, [a, mine.appId, n]);
    await setCap(3);
    for (let k = 0; k < 3; k++) expect(await reserve()).not.toBeNull();
    expect(await reserve()).toBeNull(); // the row's 3, not the argument's 100
    await setCap(4);
    expect(await reserve()).not.toBeNull(); // raised: applies at once
    await setCap(2);
    expect(await reserve()).toBeNull(); // lowered below the count: applies at once
    // Another op and an app with no row keep the argument.
    expect(await store.reserveModelCall(U, mine.installId, mine.hash, 'runs.list', 1)).not.toBeNull();
    const other = await install(['runs:read']);
    expect(await store.reserveModelCall(U, other.installId, other.hash, 'model.call', 1)).not.toBeNull();
    expect(await store.reserveModelCall(U, other.installId, other.hash, 'model.call', 1)).toBeNull();
  });

  it('the limits table refuses each figure past its ceiling and below one, whoever writes it (1191)', async () => {
    const a = await newAccount();
    await acting(a);
    const mine = await install(['runs:read']);
    await db.query(`INSERT INTO app_model_limits (account_id, app_id, daily_calls, per_minute, max_output_tokens, max_input_bytes) VALUES ($1, $2, 500, 60, 8192, 131072)`, [a, mine.appId]); // exactly at the ceilings is fine
    for (const [col, bad] of [['daily_calls', 501], ['per_minute', 61], ['max_output_tokens', 8193], ['max_input_bytes', 131073], ['daily_calls', 0], ['per_minute', 0], ['max_output_tokens', 0], ['max_input_bytes', 0]] as const) {
      await expect(db.query(`UPDATE app_model_limits SET ${col} = ${bad} WHERE app_id = $1`, [mine.appId]), `${col} = ${bad}`).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('app_bridge_reserve_model_call reserves up to the cap per app, counts every reservation, survives a reinstall and answers null for another account (1182)', async () => {
    const a = await newAccount();
    const b = await newAccount();
    await acting(b);
    const theirs = await install(['runs:read']);
    await acting(a);
    const mine = await install(['runs:read']);
    const store = new AppBridgeStore(db);
    const reserve = (i: { installId: string; hash: string }, cap = 3, op = 'model.call') => store.reserveModelCall(U, i.installId, i.hash, op, cap);
    const first = await reserve(mine);
    expect(first).not.toBeNull();
    expect((await db.query(`SELECT phase, outcome, op, app_id, install_id, app_name FROM app_bridge_calls WHERE id = $1`, [first])).rows[0]).toMatchObject({ phase: 'dispatched', outcome: 'started', op: 'model.call', app_id: mine.appId, install_id: mine.installId });
    await db.query(`INSERT INTO app_bridge_calls (account_id, user_id, install_id, app_id, bundle_sha256, op, phase, outcome) VALUES ($1, $2, $3, $4, $5, 'model.call', 'final', 'ok')`, [a, U, mine.installId, mine.appId, mine.hash]);
    await db.query(`INSERT INTO app_bridge_calls (account_id, user_id, install_id, app_id, bundle_sha256, op, phase, outcome, at) VALUES ($1, $2, $3, $4, $5, 'model.call', 'dispatched', 'started', now() - interval '25 hours')`, [a, U, mine.installId, mine.appId, mine.hash]);
    expect(await reserve(mine)).not.toBeNull(); // 2 of 3: final rows and a 25 hour old reservation do not count
    expect(await reserve(mine)).not.toBeNull(); // 3 of 3
    expect(await reserve(mine)).toBeNull(); // at the cap: nothing written
    expect(await n(`SELECT count(*) AS n FROM app_bridge_calls WHERE account_id = $1 AND phase = 'dispatched' AND at > now() - interval '24 hours'`, [a])).toBe(3);
    expect(await reserve(mine, 1, 'runs.list')).not.toBeNull(); // another op has its own count
    // A reinstall (a new install id of the same app) does not reset the count.
    const cat = new AppCatalog(db);
    await cat.uninstall(mine.appId, U);
    const again = await cat.install(mine.appId, U, mine.hash, ['runs:read']);
    expect(again).not.toBe(mine.installId);
    expect(await reserve({ installId: again, hash: mine.hash }, 3)).toBeNull();
    // Another account's install and a made-up one are the same answer, and nothing is written.
    const before = await n(`SELECT count(*) AS n FROM app_bridge_calls`);
    expect(await reserve(theirs)).toBeNull();
    expect(await reserve({ installId: randomUUID(), hash: mine.hash })).toBeNull();
    expect(await n(`SELECT count(*) AS n FROM app_bridge_calls`)).toBe(before);
    await expect(store.reserveModelCall(U, mine.installId, mine.hash, 'DROP TABLE x', 5)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    await expect(store.reserveModelCall(U, mine.installId, mine.hash, 'model.call', 0)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    await db.query(`SELECT set_config('app.account_id', '', false)`);
    await expect(reserve(mine)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
  });

  it('refuses a malformed row: a bad op, an unknown phase, a hash that is not a hash', async () => {
    const a = await newAccount();
    await acting(a);
    const store = new AppBridgeStore(db);
    const ok = { userId: U, installId: null, bundleSha256: null, op: 'runs.list', phase: 'final', outcome: 'ok' } as const;
    await expect(store.audit({ ...ok, op: 'DROP TABLE x' })).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await expect(store.audit({ ...ok, phase: 'later' as never })).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await expect(store.audit({ ...ok, bundleSha256: 'abc' })).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
  });

  it('aggregate rows add up inside one minute and one install, and start a new row for another install', async () => {
    const a = await newAccount();
    await acting(a);
    const one = await install(['runs:read']);
    const two = await install(['runs:read']);
    const store = new AppBridgeStore(db);
    const agg = { userId: U, bundleSha256: null, op: 'bridge.rate_limited', phase: 'aggregate', outcome: 'rate_limited', errorCode: 'rate_limited' } as const;
    for (let i = 0; i < 3; i++) await store.audit({ ...agg, installId: one.installId });
    await store.audit({ ...agg, installId: two.installId });
    const { rows } = await db.query(`SELECT install_id, count FROM app_bridge_calls WHERE account_id = $1 AND phase = 'aggregate' ORDER BY id`, [a]);
    expect(rows.map((r) => [r.install_id, r.count])).toEqual([[one.installId, 3], [two.installId, 1]]);
  });

  it('the list shows the account\'s newest rows only', async () => {
    const a = await newAccount();
    const b = await newAccount();
    await acting(b);
    await new AppBridgeStore(db).audit({ userId: U, installId: null, bundleSha256: null, op: 'runs.list', phase: 'final', outcome: 'ok' });
    await acting(a);
    const store = new AppBridgeStore(db);
    for (const op of ['runs.list', 'runs.get']) await store.audit({ userId: U, installId: null, bundleSha256: null, op, phase: 'final', outcome: 'ok' });
    expect((await store.list(10)).map((r) => r.op)).toEqual(['runs.get', 'runs.list']);
    expect(await store.list(1)).toHaveLength(1);
  });

  it('prune deletes rows older than 90 days and no newer one, only for a session with no account set, and only for platform_ops', async () => {
    const a = await newAccount();
    await acting(a);
    const store = new AppBridgeStore(db);
    for (let i = 0; i < 3; i++) await store.audit({ userId: U, installId: null, bundleSha256: null, op: 'runs.list', phase: 'final', outcome: 'ok' });
    await db.query(`UPDATE app_bridge_calls SET at = now() - interval '91 days' WHERE id IN (SELECT id FROM app_bridge_calls WHERE account_id = $1 ORDER BY id LIMIT 2)`, [a]);
    await db.query(`UPDATE app_bridge_calls SET at = now() - interval '89 days' WHERE id = (SELECT max(id) FROM app_bridge_calls WHERE account_id = $1)`, [a]);
    await asRole('app_user', async () => {
      await expect(db.query(`SELECT app_bridge_calls_prune(100)`)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
    await asRole('platform_ops', async () => {
      await acting(a);
      expect((await db.query(`SELECT app_bridge_calls_prune(100) AS n`)).rows[0].n).toBe(0);
      await db.query(`SELECT set_config('app.account_id', '', false)`);
      await expect(db.query(`SELECT app_bridge_calls_prune(0)`)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    });
    expect(await n(`SELECT count(*) AS n FROM app_bridge_calls WHERE account_id = $1`, [a])).toBe(3);
    await db.query(`SELECT set_config('app.account_id', '', false)`);
    // Committed, as the reconciler's job runs it: a batch at a time, then nothing left to take.
    const prune = async (batch: number): Promise<number> => {
      await db.query('BEGIN');
      try {
        await db.query(`SET LOCAL ROLE platform_ops`);
        const { rows } = await db.query(`SELECT app_bridge_calls_prune($1) AS n`, [batch]);
        await db.query('COMMIT');
        return rows[0].n;
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      }
    };
    expect(await prune(1)).toBe(1);
    expect(await prune(100)).toBe(1);
    expect(await prune(100)).toBe(0);
    expect(await n(`SELECT count(*) AS n FROM app_bridge_calls WHERE account_id = $1`, [a])).toBe(1);
  });

  it('an unset account is refused by every function', async () => {
    await db.query(`SELECT set_config('app.account_id', '', false)`);
    await expect(db.query(`SELECT * FROM app_bridge_resolve($1, 10)`, [randomUUID()])).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    await expect(db.query(`SELECT app_bridge_audit($1, NULL, NULL, 'runs.list', 'final', 'ok', NULL, NULL, 1)`, [U])).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    await expect(db.query(`SELECT * FROM app_bridge_audit_list(5)`)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
  });

  it('app_user reaches the table only through the functions (forced row security, no grant); the functions are definer-owned and pinned', async () => {
    const a = await newAccount();
    await acting(a);
    await new AppBridgeStore(db).audit({ userId: U, installId: null, bundleSha256: null, op: 'runs.list', phase: 'final', outcome: 'ok' });
    for (const role of ['app_user', 'platform_ops']) {
      await asRole(role, async () => {
        await acting(a);
        expect((await db.query(`SELECT * FROM app_bridge_audit_list(5)`)).rows).toHaveLength(1);
        await expect(db.query(`SELECT * FROM app_bridge_calls`)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      });
      await asRole(role, async () => {
        await expect(db.query(`DELETE FROM app_bridge_calls`)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      });
    }
    // The other definer's catalogue role cannot run them either: only the two login roles named in the migration can.
    await asRole('app_catalog_definer', async () => {
      await expect(db.query(`SELECT * FROM app_bridge_audit_list(5)`)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
    const { rows } = await db.query<{ owner: string; prosecdef: boolean; proconfig: string[] }>(
      `SELECT pg_get_userbyid(proowner) AS owner, prosecdef, proconfig FROM pg_proc WHERE proname = ANY($1)`,
      [FUNCTIONS],
    );
    expect(rows).toHaveLength(5);
    for (const r of rows) expect([r.owner, r.prosecdef, r.proconfig]).toEqual(['app_bridge_definer', true, ['search_path=pg_catalog, public, pg_temp']]);
    const pol = await db.query<{ name: string; roles: string[] }>(`SELECT polname AS name, polroles::regrole[]::text[] AS roles FROM pg_policy WHERE polrelid = 'app_bridge_calls'::regclass AND polname NOT LIKE 'account\\_purge\\_%'`); // 1185's purge policies are pinned in account-purge-inventory.pg.test.ts
    expect(pol.rows.length).toBeGreaterThan(0);
    // 1183 adds exactly one SELECT policy, for the relay's daily count, to the relay definer; every other policy is the bridge definer's alone.
    for (const p of pol.rows) expect(p.roles).toEqual(p.name === 'app_relay_definer_use' ? ['app_backend_definer'] : ['app_bridge_definer']);
    expect(pol.rows.filter((p) => p.name === 'app_relay_definer_use')).toHaveLength(1);
    expect((await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'app_bridge_calls'::regclass`)).rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });
});

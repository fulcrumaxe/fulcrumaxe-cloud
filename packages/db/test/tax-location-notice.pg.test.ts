import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { seedF2, type F2Fixture } from './helpers/members.js';

/** [pg] G2b, migration 1168: `billing_tax_location_notice_post` is the billing sync's one door to the Inbox notice for a subscription Stripe has switched untaxed over an unusable address. */
const KIND = 'billing.tax_location_needed';

describe('tax-location notice (1168) [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: F2Fixture;
  let b: F2Fixture;

  const post = (accountId: string | null, needed: boolean | null = true) => opsPool.query<{ n: number }>('SELECT billing_tax_location_notice_post($1, $2) AS n', [accountId, needed]);
  const mine = async (f: F2Fixture, user: string) =>
    withTenant(appPool, f.accountId, user, async (c) => (await c.query<{ kind: string; ref: string | null }>('SELECT kind, ref FROM account_notices ORDER BY created_at')).rows);
  const episodes = async (f: F2Fixture) => (await admin.query('SELECT 1 FROM billing_tax_notice_episodes WHERE account_id = $1', [f.accountId])).rowCount;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedF2(admin);
    b = await seedF2(admin);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
    await opsPool.end();
  });

  it('posts once per episode: owners and admins each get one notice (kind only), members none, and a repeat posts nothing', async () => {
    expect((await post(a.accountId)).rows[0]!.n).toBe(4);
    for (const u of [a.o1, a.o2, a.a1, a.a2]) expect(await mine(a, u), u).toEqual([{ kind: KIND, ref: null }]);
    for (const u of [a.m1, a.m2]) expect(await mine(a, u), u).toEqual([]);
    expect((await post(a.accountId)).rows[0]!.n).toBe(0);
    expect(await mine(a, a.o1)).toHaveLength(1);
    expect(await episodes(a)).toBe(1);
  });

  it('re-arms after recovery: tax enabled again closes the episode, and a later loss posts again; closing with no episode is harmless', async () => {
    expect((await post(a.accountId, false)).rows[0]!.n).toBe(0);
    expect(await episodes(a)).toBe(0);
    expect((await post(a.accountId, false)).rows[0]!.n).toBe(0);
    expect((await post(a.accountId)).rows[0]!.n).toBe(4);
    expect(await mine(a, a.o1)).toHaveLength(2);
  });

  it("another account's episode and notices are separate, and the poster leaves the caller's session setting as it found it", async () => {
    const c = await opsPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.account_id', $1, true)`, [a.accountId]);
      expect((await c.query('SELECT billing_tax_location_notice_post($1, true) AS n', [b.accountId])).rows[0].n).toBe(4);
      expect((await c.query(`SELECT current_setting('app.account_id', true) AS v`)).rows[0].v).toBe(a.accountId);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    expect(await episodes(b)).toBe(0);
    expect(await mine(b, b.o1)).toEqual([]);
  });

  it('refuses the wrong role: app_user and PUBLIC cannot call it, only platform_ops holds EXECUTE, and the episode table has no grant for either', async () => {
    await expect(withTenant(appPool, a.accountId, a.o1, (c) => c.query('SELECT billing_tax_location_notice_post($1, true)', [a.accountId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(withTenant(appPool, a.accountId, a.o1, (c) => c.query('SELECT 1 FROM billing_tax_notice_episodes'))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(opsPool.query('SELECT 1 FROM billing_tax_notice_episodes')).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    const { rows } = await admin.query(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
              has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS public_exec
         FROM pg_proc p WHERE p.proname = 'billing_tax_location_notice_post'`,
    );
    expect(rows).toEqual([{ owner: 'onboarding_ops', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], app: false, ops: true, public_exec: false }]);
  });

  it('a missing or deleted account is told to nobody and does not raise; a null account or flag is refused', async () => {
    expect((await post('00000000-0000-4000-8000-000000000000')).rows[0]!.n).toBe(0);
    const gone = await seedF2(admin);
    await admin.query('UPDATE accounts SET deleted_at = now() WHERE id = $1', [gone.accountId]);
    expect((await post(gone.accountId)).rows[0]!.n).toBe(0);
    expect(await episodes(gone)).toBe(0);
    await expect(post(null)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    await expect(post(a.accountId, null)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
  });
});

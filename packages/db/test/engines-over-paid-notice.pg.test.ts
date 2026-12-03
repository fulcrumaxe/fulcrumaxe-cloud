import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { seedF2, type F2Fixture } from './helpers/members.js';

/** [pg] FU-452, migration 1155: `billing_engines_over_paid_notice_post` is the billing sync's one door to the Inbox notice for engines running over the engines paid for. */
const KIND = 'billing.engines_over_paid';

describe('engines-over-paid notice (1155) [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: F2Fixture;
  let b: F2Fixture;

  const post = (accountId: string | null) => opsPool.query<{ n: number }>('SELECT billing_engines_over_paid_notice_post($1) AS n', [accountId]);
  const mine = async (f: F2Fixture, user: string) =>
    withTenant(appPool, f.accountId, user, async (c) => (await c.query<{ kind: string; ref: string | null }>('SELECT kind, ref FROM account_notices ORDER BY created_at')).rows);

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

  it('platform_ops can call it; the owners and admins of the account each get one notice (kind only, no ref), and members get none', async () => {
    expect((await post(a.accountId)).rows[0]!.n).toBe(4);
    for (const u of [a.o1, a.o2, a.a1, a.a2]) expect(await mine(a, u), u).toEqual([{ kind: KIND, ref: null }]);
    for (const u of [a.m1, a.m2]) expect(await mine(a, u), u).toEqual([]);
  });

  it("another account's notice is not visible: each account's owners read only their own, and a session of A that names B's id reads nothing of B's", async () => {
    expect((await post(b.accountId)).rows[0]!.n).toBe(4);
    expect(await mine(b, b.o1)).toEqual([{ kind: KIND, ref: null }]);
    expect((await admin.query('SELECT count(*)::int AS n FROM account_notices WHERE account_id = $1', [a.accountId])).rows[0].n).toBe(4);
    expect(await withTenant(appPool, a.accountId, a.o1, async (c) => (await c.query('SELECT 1 FROM account_notices WHERE account_id = $1', [b.accountId])).rowCount)).toBe(0);
  });

  it('the notice carries no text, no counts and no ref, and the poster leaves the caller session setting as it found it', async () => {
    const c = await opsPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.account_id', $1, true)`, [b.accountId]);
      await c.query('SELECT billing_engines_over_paid_notice_post($1)', [a.accountId]);
      expect((await c.query(`SELECT current_setting('app.account_id', true) AS v`)).rows[0].v).toBe(b.accountId);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query('SELECT billing_engines_over_paid_notice_post($1)', [a.accountId]);
      expect(((await c.query(`SELECT current_setting('app.account_id', true) AS v`)).rows[0].v ?? '')).toBe('');
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    const rows = (await admin.query('SELECT kind, ref FROM account_notices WHERE account_id = $1', [a.accountId])).rows;
    expect(rows.every((r) => r.kind === KIND && r.ref === null)).toBe(true);
  });

  it('app_user cannot call it, and neither can PUBLIC; only platform_ops holds EXECUTE', async () => {
    await expect(withTenant(appPool, a.accountId, a.o1, (c) => c.query('SELECT billing_engines_over_paid_notice_post($1)', [a.accountId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    const { rows } = await admin.query(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
              has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS public_exec
         FROM pg_proc p WHERE p.proname = 'billing_engines_over_paid_notice_post'`,
    );
    expect(rows).toEqual([{ owner: 'onboarding_ops', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], app: false, ops: true, public_exec: false }]);
  });

  it('a missing, deleted or unknown account is told to nobody and does not raise (a refusal would fail the webhook); a null account is refused', async () => {
    expect((await post('00000000-0000-4000-8000-000000000000')).rows[0]!.n).toBe(0);
    const gone = await seedF2(admin);
    await admin.query('UPDATE accounts SET deleted_at = now() WHERE id = $1', [gone.accountId]);
    expect((await post(gone.accountId)).rows[0]!.n).toBe(0);
    await expect(post(null)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
  });
});

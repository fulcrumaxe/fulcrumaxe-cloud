import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** D#291 PI-5b (migration 1128): the members' start switch, its audit row, and the setup argument of the start. */
describe('interview member start [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let memberA: string;
  let adminA: string;

  const addMember = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };
  const repoFor = async (acct: SeedRefs): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, 'team')`, [id, acct.accountId, acct.installationId, Math.floor(Math.random() * 1e9) + 10]);
    return id;
  };
  const setupFor = async (acct: SeedRefs, repoId: string): Promise<string> =>
    (await admin.query<{ id: string }>(`INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'new', 'plan', $3) RETURNING id`, [acct.accountId, repoId, acct.userId])).rows[0]!.id;
  const as = <T>(acct: SeedRefs, user: string, fn: (c: PoolClient) => Promise<T>, pool = appPool) => withTenant(pool, acct.accountId, user, fn);
  const set = (acct: SeedRefs, user: string, on: boolean, pool = appPool) => as(acct, user, async (c) => (await c.query<{ previous: boolean; changed: boolean }>('SELECT * FROM interview_member_start_set($1)', [on])).rows[0]!, pool);
  const allowed = (acct: SeedRefs, user: string) => as(acct, user, async (c) => (await c.query<{ v: boolean }>('SELECT interview_member_start_allowed() AS v')).rows[0]!.v);
  const start3 = (acct: SeedRefs, user: string, repo: string | null) => as(acct, user, (c) => c.query('SELECT interview_session_start($1, $2, $3)', ['prd', '1', repo]));
  const start4 = (acct: SeedRefs, user: string, repo: string | null, setup: string | null) => as(acct, user, (c) => c.query('SELECT interview_session_start($1, $2, $3, $4)', ['prd', '1', repo, setup]));
  const audits = async (acct: SeedRefs) => (await admin.query(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'interview.members_may_start_changed' ORDER BY created_at`, [acct.accountId])).rows;
  const wipe = () => admin.query('DELETE FROM interview_sessions WHERE account_id = ANY($1)', [[a.accountId, b.accountId]]);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!, { max: 10 } as never);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    memberA = await addMember(a, 'member');
    adminA = await addMember(a, 'admin');
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  it('gives the two functions to their own role, pinned to a search path, executable by app_user (and the start for the one that reads it)', async () => {
    const { rows } = await admin.query(
      `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig, has_function_privilege('app_user', p.oid, 'EXECUTE') AS app,
              has_function_privilege('interview_session_definer', p.oid, 'EXECUTE') AS starter, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub
         FROM pg_proc p WHERE p.proname IN ('interview_member_start_set', 'interview_member_start_allowed') ORDER BY p.proname`,
    );
    expect(rows.map((r) => [r.proname, r.owner, r.prosecdef, r.app, r.starter, r.ops, r.pub])).toEqual([
      ['interview_member_start_allowed', 'interview_settings_definer', true, true, true, false, false],
      ['interview_member_start_set', 'interview_settings_definer', true, true, false, false, false],
    ]);
    expect(rows.every((r) => JSON.stringify(r.proconfig) === JSON.stringify(['search_path=pg_catalog, public, pg_temp']))).toBe(true);
  });

  it('keeps app_user off the table: the settings are read and written through the functions only', async () => {
    await expect(as(a, a.userId, (c) => c.query('SELECT * FROM account_interview_settings'))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(as(a, a.userId, (c) => c.query('INSERT INTO account_interview_settings (account_id, updated_by) VALUES ($1, $2)', [a.accountId, a.userId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
  });

  it('is off by default, and only an owner or admin of the account can move it', async () => {
    expect(await allowed(a, memberA)).toBe(false);
    await expect(set(a, memberA, true)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(set(a, b.userId, true)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(set(a, memberA, true, opsPool)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect(await allowed(a, memberA)).toBe(false);
    expect(await audits(a)).toEqual([]);
    expect(await set(a, adminA, true)).toEqual({ previous: false, changed: true });
    expect(await allowed(a, memberA)).toBe(true);
    // The same value again is no change and no audit row; the other account never moved.
    expect(await set(a, a.userId, true)).toEqual({ previous: true, changed: false });
    expect(await allowed(b, b.userId)).toBe(false);
    expect(await set(a, a.userId, false)).toEqual({ previous: true, changed: true });
    expect(await audits(a)).toEqual([
      { actor: adminA, payload: { previous: false, members_may_start: true } },
      { actor: a.userId, payload: { previous: true, members_may_start: false } },
    ]);
    expect((await admin.query('SELECT count(*)::int AS n FROM account_interview_settings WHERE account_id = $1', [a.accountId])).rows[0].n).toBe(1);
  });

  it('refuses a member\'s start while the switch is off, by either form of the function, and lets an owner or admin start', async () => {
    const repo = await repoFor(a);
    await expect(start4(a, memberA, repo, null)).rejects.toMatchObject({ code: 'IV403', message: 'interview_members_disabled' });
    await expect(start3(a, memberA, repo)).rejects.toMatchObject({ code: 'IV403' });
    await start4(a, adminA, repo, null);
    await start3(a, a.userId, repo);
    await wipe();
    await set(a, adminA, true);
    await start4(a, memberA, repo, null);
    await start3(a, memberA, repo);
    await wipe();
    await set(a, adminA, false);
    await expect(start4(a, memberA, repo, null)).rejects.toMatchObject({ code: 'IV403' });
  });

  it('takes a setup only of the same account and repo, and never without a repo', async () => {
    await wipe();
    const repo = await repoFor(a);
    const other = await repoFor(a);
    const setup = await setupFor(a, repo);
    const foreignRepo = await repoFor(b);
    const foreign = await setupFor(b, foreignRepo);
    await start4(a, adminA, repo, setup);
    expect((await admin.query('SELECT setup_id FROM interview_sessions WHERE account_id = $1', [a.accountId])).rows).toEqual([{ setup_id: setup }]);
    for (const [r, s] of [[other, setup], [repo, foreign], [foreignRepo, foreign], [null, setup], [null, foreign]] as const) {
      await expect(start4(a, adminA, r, s), `${r} ${s}`).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
    }
    await wipe();
  });
});

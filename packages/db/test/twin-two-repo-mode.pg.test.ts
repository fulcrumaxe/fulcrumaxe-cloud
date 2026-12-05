import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const Q5 = { version: 'q5-1', no_actions_secrets_reachable: true, secrets_in_default_branch_environments: true, no_self_hosted_runners: true };

/** D#845 TR-1 (migration 1167): twin mode, the two-repo check cache and its due mark. */
describe('twin two-repo mode [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let adminA: string;
  let memberA: string;
  let adminB: string;

  const addUser = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };
  const ghIds = new Map<string, number>();
  const repoFor = async (acct: SeedRefs, name: string): Promise<string> => {
    const id = randomUUID();
    const gh = Math.floor(Math.random() * 1e9) + 10;
    ghIds.set(id, gh);
    await admin.query('INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, acct.accountId, acct.installationId, gh, 'team', 'Acme', name]);
    return id;
  };
  const as = <T>(acct: SeedRefs, user: string | null, fn: (c: PoolClient) => Promise<T>) => (user ? withTenant(appPool, acct.accountId, user, fn) : withTenant(appPool, acct.accountId, fn));
  const twin = async (acct: SeedRefs, user: string) => {
    const tag = randomUUID().slice(0, 8);
    const pub = await repoFor(acct, `pub-${tag}`);
    const priv = await repoFor(acct, `priv-${tag}`);
    const r = await as(acct, user, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, $2, $3, $4)', [pub, priv, 555, `priv-${tag}`])).rows[0]!);
    return { id: r.o_id, pub, priv };
  };
  const record = (acct: SeedRefs, user: string | null, id: string, result: unknown, branch: string | null = 'trunk') =>
    as(acct, user, async (c) => (await c.query<{ o_result: string }>('SELECT o_result FROM twin_two_repo_check_record($1, $2::jsonb, $3)', [id, JSON.stringify(result), branch])).rows[0]!.o_result);
  const setMode = (acct: SeedRefs, user: string | null, id: string, mode: string, q5: unknown = null) =>
    as(acct, user, async (c) => (await c.query<{ o_result: string; o_code: string | null }>('SELECT o_result, o_code FROM twin_mode_set($1, $2, $3::jsonb)', [id, mode, q5 === null ? null : JSON.stringify(q5)])).rows[0]!);
  const mark = (acct: SeedRefs, user: string | null, gh: number) => as(acct, user, async (c) => (await c.query<{ o_count: number }>('SELECT o_count FROM twin_two_repo_mark_due($1)', [gh])).rows[0]!.o_count);
  const mode = async (id: string) => (await admin.query('SELECT mode, public_default_branch FROM repo_twins WHERE id = $1', [id])).rows[0]!;
  const audit = async (acct: SeedRefs) => (await admin.query<{ actor: string; payload: Record<string, unknown> }>("SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'twin.mode_changed' ORDER BY created_at, id", [acct.accountId])).rows;
  /** A twin whose check passed just now. */
  const passing = async (acct: SeedRefs, user: string) => {
    const t = await twin(acct, user);
    expect(await record(acct, user, t.id, { ok: true })).toBe('ok');
    return t;
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    adminA = await addUser(a, 'admin');
    memberA = await addUser(a, 'member');
    adminB = await addUser(b, 'admin');
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
    await opsPool.end();
  });

  it('new twins are in publish mode, the three functions are definers owned by repo_twins_owner, and PUBLIC and platform_ops cannot run them', async () => {
    const t = await twin(a, adminA);
    expect(await mode(t.id)).toEqual({ mode: 'publish', public_default_branch: null });
    const rows = (await admin.query("SELECT proname, pg_get_userbyid(proowner) AS owner, prosecdef, proconfig, has_function_privilege('platform_ops', oid, 'EXECUTE') AS ops, has_function_privilege('public', oid, 'EXECUTE') AS everyone, has_function_privilege('app_user', oid, 'EXECUTE') AS app FROM pg_proc WHERE proname IN ('twin_mode_set', 'twin_two_repo_check_record', 'twin_two_repo_mark_due') ORDER BY proname")).rows;
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toMatchObject({ owner: 'repo_twins_owner', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], ops: false, everyone: false, app: true });
  });

  it('turns two_repo on only with a stored, fresh, passing check and the whole Q5 statement, and keeps the statement on the audit row', async () => {
    const t = await passing(a, adminA);
    expect(await setMode(a, adminA, t.id, 'two_repo')).toEqual({ o_result: 'q5_required', o_code: null });
    expect(await setMode(a, adminA, t.id, 'two_repo', { ...Q5, no_self_hosted_runners: false })).toEqual({ o_result: 'q5_required', o_code: null });
    expect(await setMode(a, adminA, t.id, 'two_repo', { ...Q5, extra: true })).toEqual({ o_result: 'q5_required', o_code: null });
    expect((await mode(t.id)).mode).toBe('publish');
    expect(await setMode(a, adminA, t.id, 'two_repo', Q5)).toEqual({ o_result: 'ok', o_code: null });
    expect(await mode(t.id)).toEqual({ mode: 'two_repo', public_default_branch: 'trunk' });
    const rows = (await audit(a)).filter((r) => r.payload.twin_id === t.id);
    expect(rows).toEqual([{ actor: adminA, payload: expect.objectContaining({ from: 'publish', to: 'two_repo', public_default_branch: 'trunk', q5: Q5 }) }]);
    expect(await setMode(a, adminA, t.id, 'two_repo', Q5)).toEqual({ o_result: 'unchanged', o_code: null });
    expect((await audit(a)).filter((r) => r.payload.twin_id === t.id)).toHaveLength(1);
  });

  it('refuses with no check, a failed check (naming its code), a stale check and a due check, and writes nothing', async () => {
    const none = await twin(a, adminA);
    expect(await setMode(a, adminA, none.id, 'two_repo', Q5)).toEqual({ o_result: 'check_missing', o_code: null });
    const failed = await twin(a, adminA);
    await record(a, adminA, failed.id, { ok: false, code: 'self_hosted_runners' });
    expect(await setMode(a, adminA, failed.id, 'two_repo', Q5)).toEqual({ o_result: 'check_failed', o_code: 'self_hosted_runners' });
    const stale = await passing(a, adminA);
    await admin.query("UPDATE twin_two_repo_checks SET checked_at = now() - interval '61 minutes' WHERE twin_id = $1", [stale.id]);
    expect(await setMode(a, adminA, stale.id, 'two_repo', Q5)).toEqual({ o_result: 'check_stale', o_code: null });
    const due = await passing(a, adminA);
    await admin.query('UPDATE twin_two_repo_checks SET due = true WHERE twin_id = $1', [due.id]);
    expect(await setMode(a, adminA, due.id, 'two_repo', Q5)).toEqual({ o_result: 'check_stale', o_code: null });
    for (const t of [none, failed, stale, due]) expect((await mode(t.id)).mode).toBe('publish');
    expect((await audit(a)).filter((r) => [none, failed, stale, due].some((t) => t.id === r.payload.twin_id))).toEqual([]);
  });

  it('a stored result with no ok (written around the definer) is a failed check, never a pass', async () => {
    const t = await passing(a, adminA);
    await admin.query("UPDATE twin_two_repo_checks SET result = '{}'::jsonb WHERE twin_id = $1", [t.id]);
    const got = await setMode(a, adminA, t.id, 'two_repo', Q5);
    expect(got.o_result).toBe('check_failed');
    expect((await mode(t.id)).mode).toBe('publish');
  });

  it('switching back to publish needs no check and writes an audit row', async () => {
    const t = await passing(a, adminA);
    await setMode(a, adminA, t.id, 'two_repo', Q5);
    expect(await setMode(a, adminA, t.id, 'publish')).toEqual({ o_result: 'ok', o_code: null });
    expect((await mode(t.id)).mode).toBe('publish');
    expect((await audit(a)).filter((r) => r.payload.twin_id === t.id).map((r) => [r.payload.from, r.payload.to])).toEqual([['publish', 'two_repo'], ['two_repo', 'publish']]);
  });

  it('refuses a member, a runner session, a session with no person and platform_ops; another tenant sees not_found', async () => {
    const t = await passing(a, adminA);
    await expect(setMode(a, memberA, t.id, 'two_repo', Q5)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(setMode(a, null, t.id, 'two_repo', Q5)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(
      as(a, adminA, async (c) => {
        await c.query("SELECT set_config('app.runner_id', $1, true)", [randomUUID()]);
        return c.query('SELECT * FROM twin_mode_set($1, $2, $3::jsonb)', [t.id, 'two_repo', JSON.stringify(Q5)]);
      }),
    ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(opsPool.query('SELECT * FROM twin_mode_set($1, $2, $3::jsonb)', [t.id, 'two_repo', JSON.stringify(Q5)])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect(await setMode(b, adminB, t.id, 'two_repo', Q5)).toEqual({ o_result: 'not_found', o_code: null });
    expect(await setMode(a, adminA, randomUUID(), 'publish')).toEqual({ o_result: 'not_found', o_code: null });
    await expect(setMode(a, adminA, t.id, 'bogus')).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    expect((await mode(t.id)).mode).toBe('publish');
  });

  it('stores only closed codes and a sane branch name, and the app cannot write the table or the columns itself', async () => {
    const t = await twin(a, adminA);
    for (const bad of [{ ok: false, code: 'whatever' }, { ok: false }, { ok: true, code: 'self_hosted_runners' }, { ok: 'yes' }, { ok: true, extra: 1 }, []]) {
      await expect(record(a, adminA, t.id, bad)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    }
    for (const bad of ['', 'a b', 'x~y', 'x'.repeat(256)]) await expect(record(a, adminA, t.id, { ok: true }, bad)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    await expect(as(a, adminA, (c) => c.query("UPDATE repo_twins SET mode = 'two_repo' WHERE id = $1", [t.id]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(as(a, adminA, (c) => c.query("UPDATE twin_two_repo_checks SET result = '{\"ok\":true}' WHERE twin_id = $1", [t.id]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(record(a, memberA, t.id, { ok: true })).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect(await record(b, adminB, t.id, { ok: true })).toBe('not_found');
    expect(await record(a, null, t.id, { ok: true })).toBe('ok');
  });

  it('the webhook mark (a session with no person) marks only twins already in two_repo mode that hold the repository on either side, in its own account', async () => {
    const two = await passing(a, adminA);
    await setMode(a, adminA, two.id, 'two_repo', Q5);
    const plain = await passing(a, adminA);
    expect(await mark(a, null, ghIds.get(two.pub)!)).toBe(1);
    expect(await mark(a, null, ghIds.get(two.priv)!)).toBe(1);
    expect(await mark(a, null, ghIds.get(plain.pub)!)).toBe(0);
    expect(await mark(b, null, ghIds.get(two.pub)!)).toBe(0);
    const due = async (id: string) => (await admin.query('SELECT due FROM twin_two_repo_checks WHERE twin_id = $1', [id])).rows[0]!.due;
    expect(await due(two.id)).toBe(true);
    expect(await due(plain.id)).toBe(false);
    await expect(opsPool.query('SELECT * FROM twin_two_repo_mark_due($1)', [1])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(mark(a, memberA, 5)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(mark(a, null, 0)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    // a fresh check clears the mark
    await record(a, null, two.id, { ok: true });
    expect(await due(two.id)).toBe(false);
  });

  it('the cache row is another tenant-private table: a tenant reads its own rows only', async () => {
    const t = await passing(a, adminA);
    const own = await as(a, adminA, (c) => c.query('SELECT twin_id FROM twin_two_repo_checks WHERE twin_id = $1', [t.id]));
    const other = await as(b, adminB, (c) => c.query('SELECT twin_id FROM twin_two_repo_checks WHERE twin_id = $1', [t.id]));
    expect([own.rowCount, other.rowCount]).toEqual([1, 0]);
  });
});

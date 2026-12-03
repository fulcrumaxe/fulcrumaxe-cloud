import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NEW2 = 'c'.repeat(40);
const BASE = '1'.repeat(40);
const HEAD = '2'.repeat(40);

/** FU-413 (migration 1153): `twin_rules_approve`, the pin of an approved rule file, and `twin_publish_rule_change_record`, the runner's report of the file it refused. */
describe('twin rule pin [pg]', () => {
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
  const repoFor = async (acct: SeedRefs, name: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
      id, acct.accountId, acct.installationId, Math.floor(Math.random() * 1e9) + 10, 'team', 'Acme', name,
    ]);
    return id;
  };
  const as = <T>(acct: SeedRefs, user: string | null, fn: (c: PoolClient) => Promise<T>) => (user ? withTenant(appPool, acct.accountId, user, fn) : withTenant(appPool, acct.accountId, fn));
  const change = (path: string, old: string | null, now: string) => ({ path, old, new: now });
  /** A twin refused for a changed rule file, with the pending change a runner would have recorded. */
  const refusedTwin = async (acct: SeedRefs, user: string, pending: Record<string, unknown> | null = { identifier: change('rules/ids.txt', OLD, NEW), base: BASE, head: HEAD }, o: { state?: string; reason?: string | null } = {}) => {
    const tag = randomUUID().slice(0, 8);
    const pub = await repoFor(acct, `pub-${tag}`);
    const priv = await repoFor(acct, `priv-${tag}`);
    const r = await as(acct, user, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, $2, $3, $4)', [pub, priv, 555, `priv-${tag}`])).rows[0]!);
    await admin.query(
      `UPDATE repo_twins SET state = $2, failure_code = 'scan_refused', failure_reason = $3, failure_at = now(), identifier_rules_path = 'rules/ids.txt', plan_data_rules_path = 'rules/plan.json', rule_change = $4::jsonb WHERE id = $1`,
      [r.o_id, o.state ?? 'refused', o.reason === undefined ? 'rule_file_changed' : o.reason, pending === null ? null : JSON.stringify(pending)],
    );
    return r.o_id;
  };
  const SQL = 'SELECT o_result FROM twin_rules_approve($1, $2, $3)';
  const approve = (acct: SeedRefs, user: string | null, twin: string, identifier: string | null, planData: string | null = null) =>
    as(acct, user, async (c) => (await c.query<{ o_result: string }>(SQL, [twin, identifier, planData])).rows[0]!.o_result);
  const row = async (twin: string) => (await admin.query('SELECT state, failure_code, failure_reason, approved_rule_files, rules_approved_by, rules_approved_at, rule_change FROM repo_twins WHERE id = $1', [twin])).rows[0]!;
  const audit = async (acct: SeedRefs) => (await admin.query<{ actor: string; payload: Record<string, unknown> }>("SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'twin.rules_approved' ORDER BY created_at, id", [acct.accountId])).rows;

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

  it('is owned by repo_twins_owner, SECURITY DEFINER, pinned to its search_path, and closed to PUBLIC and platform_ops', async () => {
    const p = (await admin.query("SELECT pg_get_userbyid(proowner) AS owner, prosecdef, proconfig, has_function_privilege('platform_ops', oid, 'EXECUTE') AS ops, has_function_privilege('public', oid, 'EXECUTE') AS everyone, has_function_privilege('app_user', oid, 'EXECUTE') AS app FROM pg_proc WHERE proname = 'twin_rules_approve'")).rows[0]!;
    expect(p).toEqual({ owner: 'repo_twins_owner', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], ops: false, everyone: false, app: true });
    const r = (await admin.query("SELECT pg_get_userbyid(proowner) AS owner, prosecdef, has_function_privilege('public', oid, 'EXECUTE') AS everyone, has_function_privilege('app_user', oid, 'EXECUTE') AS app FROM pg_proc WHERE proname = 'twin_publish_rule_change_record'")).rows[0]!;
    expect(r).toEqual({ owner: 'machine_jobs_owner', prosecdef: true, everyone: false, app: true });
  });

  it('pins the shas an owner or admin approved: the twin is ready again, the pending change and the refusal are cleared, and one audit row names the person and the shas', async () => {
    const t = await refusedTwin(a, adminA);
    expect(await approve(a, adminA, t, NEW)).toBe('ok');
    const got = await row(t);
    expect(got).toMatchObject({ state: 'ready', failure_code: null, failure_reason: null, rule_change: null, rules_approved_by: adminA });
    expect(got.approved_rule_files).toEqual({ identifier: { path: 'rules/ids.txt', sha: NEW } });
    expect(got.rules_approved_at).toBeInstanceOf(Date);
    const rows = (await audit(a)).filter((r) => r.payload.twin_id === t);
    expect(rows).toEqual([{ actor: adminA, payload: expect.objectContaining({ twin_id: t, files: { identifier: { old: OLD, new: NEW } } }) }]);
    expect(JSON.stringify(rows[0]!.payload)).not.toMatch(/rules\/ids\.txt/);
  });

  it('pins both files when both are pending, and keeps a pin of the other slot that is not pending', async () => {
    const both = await refusedTwin(a, a.userId, { identifier: change('rules/ids.txt', OLD, NEW), plan_data: change('rules/plan.json', null, NEW2), base: BASE, head: HEAD });
    expect(await approve(a, a.userId, both, NEW, NEW2)).toBe('ok');
    expect((await row(both)).approved_rule_files).toEqual({ identifier: { path: 'rules/ids.txt', sha: NEW }, plan_data: { path: 'rules/plan.json', sha: NEW2 } });
    const one = await refusedTwin(a, adminA, { plan_data: change('rules/plan.json', OLD, NEW2), base: BASE, head: HEAD });
    await admin.query(`UPDATE repo_twins SET approved_rule_files = $2::jsonb WHERE id = $1`, [one, JSON.stringify({ identifier: { path: 'rules/ids.txt', sha: OLD } })]);
    expect(await approve(a, adminA, one, null, NEW2)).toBe('ok');
    expect((await row(one)).approved_rule_files).toEqual({ identifier: { path: 'rules/ids.txt', sha: OLD }, plan_data: { path: 'rules/plan.json', sha: NEW2 } });
  });

  it('refuses a member, a runner session, a session with no person and a platform_ops login, and changes nothing', async () => {
    const t = await refusedTwin(a, adminA);
    const before = (await audit(a)).length;
    await expect(approve(a, memberA, t, NEW)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(
      as(a, adminA, async (c) => {
        await c.query("SELECT set_config('app.runner_id', $1, true)", [randomUUID()]);
        return c.query(SQL, [t, NEW, null]);
      }),
    ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(approve(a, null, t, NEW)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(opsPool.query(SQL, [t, NEW, null])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect(await row(t)).toMatchObject({ state: 'refused', approved_rule_files: null, rules_approved_by: null });
    expect((await audit(a)).length).toBe(before);
  });

  it("another account's twin is not_found for that account's admin and nothing is written in either account", async () => {
    const t = await refusedTwin(a, adminA);
    const beforeA = (await audit(a)).length;
    const beforeB = (await audit(b)).length;
    expect(await approve(b, adminB, t, NEW)).toBe('not_found');
    expect(await approve(a, adminA, randomUUID(), NEW)).toBe('not_found');
    expect(await row(t)).toMatchObject({ state: 'refused', approved_rule_files: null });
    expect((await audit(a)).length).toBe(beforeA);
    expect((await audit(b)).length).toBe(beforeB);
  });

  it('a malformed sha, or none at all, is refused as an invalid argument', async () => {
    const t = await refusedTwin(a, adminA);
    for (const bad of ['', 'xyz', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41)]) await expect(approve(a, adminA, t, bad)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    await expect(approve(a, adminA, t, null, null)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
  });

  it('is changed, and writes nothing, when the sha the person saw is not the pending one, names a file that is not pending, or the rule path has moved since', async () => {
    const t = await refusedTwin(a, adminA);
    const before = (await audit(a)).length;
    expect(await approve(a, adminA, t, NEW2)).toBe('changed');
    expect(await approve(a, adminA, t, NEW, NEW2)).toBe('changed');
    await admin.query("UPDATE repo_twins SET identifier_rules_path = 'rules/moved.txt' WHERE id = $1", [t]);
    expect(await approve(a, adminA, t, NEW)).toBe('changed');
    expect(await row(t)).toMatchObject({ state: 'refused', approved_rule_files: null });
    expect((await audit(a)).length).toBe(before);
  });

  it.each([
    ['ready', 'rule_file_changed'],
    ['paused', 'rule_file_changed'],
    ['refused', 'identifier_hit'],
    ['refused', null as unknown as string],
  ])('a %s twin refused for %s is bad_state', async (state, reason) => {
    const t = await refusedTwin(a, adminA, { identifier: change('rules/ids.txt', OLD, NEW), base: BASE, head: HEAD }, { state, reason });
    expect(await approve(a, adminA, t, NEW)).toBe('bad_state');
    expect(await row(t)).toMatchObject({ state, approved_rule_files: null });
  });

  it('a refused twin with no pending change is bad_state', async () => {
    const t = await refusedTwin(a, adminA, null);
    expect(await approve(a, adminA, t, NEW)).toBe('bad_state');
  });

  it('the app login cannot write any of the new columns itself: only the definers do', async () => {
    const t = await refusedTwin(a, adminA);
    for (const col of ['approved_rule_files', 'rule_change', 'rules_approved_by', 'rules_approved_at']) {
      await expect(as(a, adminA, (c) => c.query(`UPDATE repo_twins SET ${col} = NULL WHERE id = $1`, [t]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    }
  });

  it("the audit policy holds 1118's list and twin.rules_approved", async () => {
    const pol = (await admin.query<{ with_check: string }>("SELECT with_check FROM pg_policies WHERE tablename = 'audit_log' AND policyname = 'repo_twins_owner_audit'")).rows[0]!;
    expect([...pol.with_check.matchAll(/'(twin\.[a-z_]+)'/g)].map((m) => m[1])).toContain('twin.rules_approved');
  });

  it('the columns only take the shapes the definers write', async () => {
    const t = await refusedTwin(a, adminA);
    await expect(admin.query("UPDATE repo_twins SET approved_rule_files = '[]'::jsonb WHERE id = $1", [t])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await expect(admin.query(`UPDATE repo_twins SET approved_rule_files = '{"other": 1}'::jsonb WHERE id = $1`, [t])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await expect(admin.query(`UPDATE repo_twins SET rule_change = '{"content": "x"}'::jsonb WHERE id = $1`, [t])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
  });
});

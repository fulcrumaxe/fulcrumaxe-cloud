import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** D#845 TR-10 (migration 1193): the leak detector's halt, its findings table, and who may call what. */
describe('twin leak detector [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let ownerA: string;

  const addUser = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };
  let nextGh = 6_100_000;
  const repoFor = async (acct: SeedRefs, name: string): Promise<{ id: string; gh: number }> => {
    const id = randomUUID();
    const gh = nextGh++;
    await admin.query('INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, acct.accountId, acct.installationId, gh, 'team', 'Acme', name]);
    return { id, gh };
  };
  /** A twin (two_repo unless told otherwise) with a public and a private repo. */
  const twin = async (acct: SeedRefs, mode: 'publish' | 'two_repo' = 'two_repo', state = 'ready') => {
    const tag = randomUUID().slice(0, 8);
    const pub = await repoFor(acct, `pub-${tag}`);
    const priv = await repoFor(acct, `priv-${tag}`);
    const removed = state === 'removed';
    const t = (await admin.query<{ id: string }>(`INSERT INTO repo_twins (account_id, public_repo_id, private_repo_id, private_name, state, mode, removed_at) VALUES ($1, $2, $3, $4, $5, $6, ${removed ? 'now()' : 'NULL'}) RETURNING id`, [acct.accountId, pub.id, priv.id, `priv-${tag}`, state, mode])).rows[0]!;
    return { id: t.id, pub, priv };
  };
  const as = <T>(acct: SeedRefs, user: string | null, fn: (c: PoolClient) => Promise<T>) => (user ? withTenant(appPool, acct.accountId, user, fn) : withTenant(appPool, acct.accountId, fn));
  type Args = { event?: string; action?: string; reason?: string; place?: string; rule?: string | null; node?: string | null; host?: string | null };
  const detect = (acct: SeedRefs, user: string | null, gh: number, o: Args = {}) =>
    as(acct, user, async (c) => (await c.query<{ o_finding: string; o_halt_epoch: number; o_newly_halted: boolean }>('SELECT * FROM engine_halt_set_by_leak_detector($1::bigint, $2, $3, $4, $5, $6, $7, $8)', [gh, o.event ?? 'issue_comment', o.action ?? 'created', o.reason ?? 'private_name', o.place ?? 'comment:1', o.rule === undefined ? 'base-rule#1' : o.rule, o.node === undefined ? 'IC_kwDOAbCdEf4' : o.node, o.host === undefined ? null : o.host])).rows[0]!);
  const control = async (acct: SeedRefs, repo: string) => (await admin.query('SELECT halted_at IS NOT NULL AS halted, halt_epoch, halted_by, halt_action_id IS NOT NULL AS has_action FROM engine_repo_controls WHERE account_id = $1 AND repo_id = $2', [acct.accountId, repo])).rows[0];
  const count = async (acct: SeedRefs) => Number((await admin.query('SELECT count(*) AS n FROM twin_leak_findings WHERE account_id = $1', [acct.accountId])).rows[0]!.n);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    ownerA = await addUser(a, 'owner');
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
    await opsPool.end();
  });

  it('halts the twin\'s PRIVATE repo (where the engine runs) with no person named, records one finding and audits it; a repeat records another finding and leaves the epoch', async () => {
    const t = await twin(a);
    const first = await detect(a, null, t.pub.gh, { place: 'pull request body:2' });
    expect(first).toMatchObject({ o_halt_epoch: 1, o_newly_halted: true });
    expect(await control(a, t.priv.id)).toEqual({ halted: true, halt_epoch: 1, halted_by: null, has_action: true });
    expect(await control(a, t.pub.id)).toBeUndefined();
    const second = await detect(a, null, t.pub.gh);
    expect(second).toMatchObject({ o_halt_epoch: 1, o_newly_halted: false });
    const rows = (await admin.query('SELECT place, rule_key, comment_node_id, repo_id, twin_id FROM twin_leak_findings WHERE account_id = $1 AND twin_id = $2 ORDER BY created_at, id', [a.accountId, t.id])).rows;
    expect(rows).toEqual([
      { place: 'pull request body:2', rule_key: 'base-rule#1', comment_node_id: 'IC_kwDOAbCdEf4', repo_id: t.pub.id, twin_id: t.id },
      { place: 'comment:1', rule_key: 'base-rule#1', comment_node_id: 'IC_kwDOAbCdEf4', repo_id: t.pub.id, twin_id: t.id },
    ]);
    const audit = (await admin.query("SELECT action, actor, payload FROM audit_log WHERE account_id = $1 AND actor = 'system:leak_detector' AND (payload->>'twin_id' = $2 OR payload->>'repo_id' = $3) ORDER BY created_at, id", [a.accountId, t.id, t.priv.id])).rows;
    expect(audit.map((r) => r.action)).toEqual(['twin.leak_found', 'engine_halt.set', 'twin.leak_found']);
    expect(audit[1]!.payload).toMatchObject({ repo_id: t.priv.id, halt_epoch: 1, kind: 'leak_detector' });
  });

  it('can only SET: a person\'s clear still lifts it, the definer never does, and a later finding re-halts nothing it did not halt', async () => {
    const t = await twin(a);
    await detect(a, null, t.pub.gh);
    // the definer has no way to clear: another call leaves it halted
    await detect(a, null, t.pub.gh);
    expect((await control(a, t.priv.id))!.halted).toBe(true);
    // a person clears with the person's own function
    await as(a, ownerA, (c) => c.query('SELECT * FROM engine_halt_clear($1)', [t.priv.id]));
    expect(await control(a, t.priv.id)).toMatchObject({ halted: false, halted_by: null });
    // and the detector can halt again: epoch 2
    expect(await detect(a, null, t.pub.gh)).toMatchObject({ o_halt_epoch: 2, o_newly_halted: true });
    // no UPDATE of the marker, direct or through the findings, reaches app_user
    await expect(as(a, null, (c) => c.query('UPDATE engine_repo_controls SET halted_at = NULL WHERE account_id = $1', [a.accountId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    const body = (await admin.query("SELECT prosrc FROM pg_proc WHERE proname = 'engine_halt_set_by_leak_detector'")).rows[0]!.prosrc as string;
    expect(body).not.toMatch(/halted_at\s*=\s*NULL/i);
  });

  it('cannot touch another account: its twin is not found from this session, and nothing is written', async () => {
    const theirs = await twin(b);
    const before = await count(b);
    await expect(detect(a, null, theirs.pub.gh)).rejects.toMatchObject({ code: PG_ERROR.NO_DATA_FOUND });
    await expect(detect(b, null, theirs.pub.gh)).resolves.toMatchObject({ o_newly_halted: true });
    expect(await count(b)).toBe(before + 1);
  });

  it('cannot halt a repo that is not the public side of a live two_repo twin: a plain repo, a publish-mode twin, a removed twin, the private side', async () => {
    const plain = await repoFor(a, 'plain');
    const publish = await twin(a, 'publish');
    const gone = await twin(a, 'two_repo', 'removed');
    const live = await twin(a);
    const n = await count(a);
    for (const gh of [plain.gh, publish.pub.gh, gone.pub.gh, live.priv.gh, 999_999_999]) {
      await expect(detect(a, null, gh), `gh ${gh}`).rejects.toMatchObject({ code: PG_ERROR.NO_DATA_FOUND });
    }
    expect(await count(a)).toBe(n);
    for (const r of [plain.id, publish.pub.id, publish.priv.id, gone.priv.id, live.priv.id, live.pub.id]) expect(await control(a, r), r).toBeUndefined();
  });

  it('refuses a person\'s session, a runner session, platform_ops and the run writer, and a session with no tenant (42501)', async () => {
    const t = await twin(a);
    await expect(detect(a, ownerA, t.pub.gh)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(as(a, null, async (c) => {
      await c.query("SELECT set_config('app.runner_id', $1, true)", [randomUUID()]);
      return c.query('SELECT * FROM engine_halt_set_by_leak_detector($1::bigint, $2, $3, $4, $5, NULL, NULL, NULL)', [t.pub.gh, 'issues', 'opened', 'private_name', 'issue title:1']);
    })).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    for (const url of [process.env.DATABASE_URL_PLATFORM_OPS!, process.env.DATABASE_URL_RUN_WRITER!]) {
      const pool = createPool(url);
      try {
        await expect(withTenant(pool, a.accountId, (c) => c.query('SELECT * FROM engine_halt_set_by_leak_detector($1::bigint, $2, $3, $4, $5, NULL, NULL, NULL)', [t.pub.gh, 'issues', 'opened', 'private_name', 'x:1']))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      } finally {
        await pool.end();
      }
    }
    await expect(appPool.query('SELECT * FROM engine_halt_set_by_leak_detector($1::bigint, $2, $3, $4, $5, NULL, NULL, NULL)', [t.pub.gh, 'issues', 'opened', 'private_name', 'x:1'])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect(await control(a, t.priv.id)).toBeUndefined();
  });

  it('refuses arguments outside the closed sets (22023), and writes nothing', async () => {
    const t = await twin(a);
    const bad: Args[] = [{ event: 'push' }, { action: 'Created' }, { reason: 'because' }, { place: '' }, { place: 'x'.repeat(201) }, { place: 'text\nnewline' }, { rule: 'a b' }, { node: 'x y' }, { node: 'ab' }, { host: 'merge' }];
    for (const o of bad) await expect(detect(a, null, t.pub.gh, o), JSON.stringify(o)).rejects.toMatchObject({ code: '22023' });
    await expect(detect(a, null, 0)).rejects.toMatchObject({ code: '22023' });
    expect(await control(a, t.priv.id)).toBeUndefined();
  });

  it('the host action outcome is recorded once per finding, only for a finding that named an action, and audited', async () => {
    const t = await twin(a);
    const withAction = await detect(a, null, t.pub.gh, { reason: 'bot_approval', host: 'dismiss_review', rule: null, node: null });
    const without = await detect(a, null, t.pub.gh);
    const record = (id: string, outcome: string) => as(a, null, async (c) => (await c.query<{ r: boolean }>('SELECT twin_leak_host_action_record($1, $2) AS r', [id, outcome])).rows[0]!.r);
    expect(await record(without.o_finding, 'done')).toBe(false);
    await expect(record(withAction.o_finding, 'maybe')).rejects.toMatchObject({ code: '22023' });
    expect(await record(withAction.o_finding, 'failed')).toBe(true);
    expect(await record(withAction.o_finding, 'done')).toBe(false);
    expect((await admin.query('SELECT host_outcome FROM twin_leak_findings WHERE id = $1', [withAction.o_finding])).rows[0]!.host_outcome).toBe('failed');
    const rows = (await admin.query("SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'twin.leak_host_action' AND payload->>'finding_id' = $2", [a.accountId, withAction.o_finding])).rows;
    expect(rows).toEqual([{ payload: expect.objectContaining({ host_action: 'dismiss_review', outcome: 'failed', twin_id: t.id }) }]);
    // another account's session cannot record it, and a person's session is refused
    expect(await as(b, null, async (c) => (await c.query<{ r: boolean }>('SELECT twin_leak_host_action_record($1, $2) AS r', [withAction.o_finding, 'done'])).rows[0]!.r)).toBe(false);
    await expect(as(a, ownerA, (c) => c.query('SELECT twin_leak_host_action_record($1, $2)', [withAction.o_finding, 'done']))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
  });

  it('findings are readable in the session\'s account only, and no role but the definer can write them', async () => {
    const t = await twin(a);
    await detect(a, null, t.pub.gh);
    const seen = (acct: SeedRefs) => as(acct, null, async (c) => Number((await c.query('SELECT count(*) AS n FROM twin_leak_findings WHERE twin_id = $1', [t.id])).rows[0]!.n));
    expect(await seen(a)).toBe(1);
    expect(await seen(b)).toBe(0);
    for (const sql of ["INSERT INTO twin_leak_findings (account_id, twin_id, repo_id, event, action, reason, place) VALUES ($1, $2, $3, 'issues', 'opened', 'private_name', 'x:1')", 'UPDATE twin_leak_findings SET host_outcome = NULL WHERE account_id = $1', 'DELETE FROM twin_leak_findings WHERE account_id = $1']) {
      const params = sql.startsWith('INSERT') ? [a.accountId, t.id, t.pub.id] : [a.accountId];
      await expect(as(a, null, (c) => c.query(sql, params)), sql).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(opsPool.query(sql, params), `ops ${sql}`).rejects.toThrow();
    }
  });

  it('both functions are definers owned by engine_halt_definer with a pinned search_path, executable by app_user alone', async () => {
    const rows = (await admin.query("SELECT proname, pg_get_userbyid(proowner) AS owner, prosecdef, proconfig, has_function_privilege('platform_ops', oid, 'EXECUTE') AS ops, has_function_privilege('public', oid, 'EXECUTE') AS everyone, has_function_privilege('agent_run_writer', oid, 'EXECUTE') AS writer, has_function_privilege('app_user', oid, 'EXECUTE') AS app FROM pg_proc WHERE proname IN ('engine_halt_set_by_leak_detector', 'twin_leak_host_action_record') ORDER BY proname")).rows;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toMatchObject({ owner: 'engine_halt_definer', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], ops: false, everyone: false, app: true });
    // agent_run_writer inherits app_user in this database, so its EXECUTE is by membership; the function itself refuses it (above).
  });
});

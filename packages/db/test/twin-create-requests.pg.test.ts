import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { insertRunner } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/**
 * D#845 (migration 1215): the `twin_create` job kind, the request record and its four definers, as the real app_user role with row security forced. The job and request rows
 * are written by the definers (the issue is a person's, the report and the outcome are the runner's own session); the admin connection only seeds accounts, runners and the machine's recorded sign-in.
 */
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
interface Rig { who: SeedRefs; admin: string; member: string; /** registered by `admin` */ runner: string; /** registered by the account's owner (`who.userId`) */ ownerRunner: string; ghId: number }
/** The part of the signed job the tamper cases change. */
interface SignedJob { kind: string; repo_gh_id: string; setup_id?: string; args: { twin_request_id: string; public: { owner: string; name: string; head_sha: string } } }

describe('migration 1215: twin create requests [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: Rig;
  let b: Rig;

  const addUser = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };
  /** An account with a public repository (named), an admin and a member, a machine the admin registered and one the owner registered, both signed in to GitHub as `acme` (id 4242). */
  async function rig(): Promise<Rig> {
    const who = await seedAccount(admin, randomUUID());
    const ghId = Math.floor(Math.random() * 1e9) + 100;
    await admin.query(`UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', gh_repo_id = $3 WHERE account_id = $1 AND id = $2`, [who.accountId, who.repoId, ghId]);
    const adminUser = await addUser(who, 'admin');
    const runner = await insertRunner(admin, who.accountId, adminUser);
    const ownerRunner = await insertRunner(admin, who.accountId, who.userId);
    await facts(who, runner, 'acme', 4242);
    await facts(who, ownerRunner, 'acme', 4242);
    return { who, admin: adminUser, member: await addUser(who, 'member'), runner, ownerRunner, ghId };
  }
  const facts = (who: SeedRefs, runner: string, login: string, id: number) =>
    admin.query(
      `INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine, github_state, github_user_id, github_login, github_scopes, github_reported_at)
       VALUES ($1, $2, 'linux', 'x64', 8, 4, 'os_sandbox', 'ok', $3, $4, '{}', now())
       ON CONFLICT (runner_id) DO UPDATE SET github_state = 'ok', github_user_id = $3, github_login = $4, github_scopes = '{}', github_reported_at = now()`,
      [runner, who.accountId, id, login],
    );
  const env = (r: Rig, o: { job?: string; req?: string; runner?: string; login?: string; ghUser?: number; owner?: string; name?: string; head?: string; ghId?: number } = {}) => {
    const job = o.job ?? randomUUID();
    const req = o.req ?? randomUUID();
    const issued = new Date();
    const expires = new Date(issued.getTime() + 30 * 60_000);
    const signed = {
      job: {
        v: 1, job_id: job, runner_id: o.runner ?? r.runner, repo_gh_id: String(o.ghId ?? r.ghId), requires_engine: 'any', issued_at: issued.toISOString(), expires_at: expires.toISOString(), kind: 'twin_create',
        args: {
          twin_request_id: req, public: { owner: 'acme', name: 'widgets', gh_id: String(o.ghId ?? r.ghId), default_branch: 'main', head_sha: o.head ?? SHA },
          private: { owner: o.owner ?? 'acme', name: o.name ?? 'widgets-private' }, account: { login: o.login ?? 'acme', github_user_id: String(o.ghUser ?? 4242) },
        },
      },
    };
    return { job, req, signed, issued, expires };
  };
  const as = <T>(who: SeedRefs, user: string, fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, who.accountId, user, fn);
  const asRunner = <T>(who: SeedRefs, runner: string, fn: (c: PoolClient) => Promise<T>) =>
    withTenant(appPool, who.accountId, async (c) => {
      await c.query(`SELECT set_config('app.runner_id', $1, true)`, [runner]);
      return fn(c);
    });
  const issue = (r: Rig, user: string, e: ReturnType<typeof env>, repo = r.who.repoId) =>
    as(r.who, user, async (c) => (await c.query<{ o_result: string }>('SELECT o_result FROM twin_create_issue($1, $2, $3, $4::jsonb, $5, $6)', [e.req, e.job, repo, JSON.stringify(e.signed), e.issued, e.expires])).rows[0]!.o_result);
  /** The job as the claim hands it over (delivered to its runner), then the runner's reports. */
  const deliver = (id: string) => admin.query(`UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1`, [id]);
  interface Rep { seq: number; step: string; state?: string; code?: string | null; created?: boolean | null; id?: number | null; head?: string | null }
  const report = (r: Rig, job: string, x: Rep, runner = r.runner, who = r.who) =>
    asRunner(who, runner, async (c) =>
      (await c.query<{ o_result: string; o_request: string | null; o_public_repo: string | null; o_requested_by: string | null; o_private_gh_id: string | null; o_target_owner: string | null; o_target_name: string | null; o_done: boolean }>(
        'SELECT * FROM twin_create_progress_record($1, $2, $3, $4, $5, $6, $7, $8)', [job, x.seq, x.step, x.state ?? 'started', x.code ?? null, x.created ?? null, x.id ?? null, x.head ?? null])).rows[0]!);
  const request = async (id: string) => (await admin.query('SELECT * FROM twin_create_requests WHERE id = $1', [id])).rows[0];
  const jobRow = async (id: string) => (await admin.query('SELECT state, last_seq, ended_at, failure_code FROM machine_jobs WHERE id = $1', [id])).rows[0];
  /** A request taken to the point just before `done`: all four steps ok. */
  async function toPush(r: Rig): Promise<ReturnType<typeof env>> {
    const e = env(r);
    expect(await issue(r, r.admin, e)).toBe('ok');
    await deliver(e.job);
    await report(r, e.job, { seq: 0, step: 'gh_check', state: 'ok' });
    await report(r, e.job, { seq: 1, step: 'clone', state: 'ok' });
    await report(r, e.job, { seq: 2, step: 'create', state: 'ok', id: 9001 });
    await report(r, e.job, { seq: 3, step: 'push', state: 'ok', head: HEAD });
    return e;
  }

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await rig();
    b = await rig();
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  describe('the kind', () => {
    it('machine_jobs takes twin_create and still refuses a kind it does not know', async () => {
      const id = randomUUID();
      const issued = new Date();
      const expires = new Date(issued.getTime() + 600_000);
      const row = (kind: string) => admin.query(
        `INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, kind, job, issued_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [id, a.who.accountId, a.runner, a.who.repoId, kind, JSON.stringify({ job: { job_id: id, kind, runner_id: a.runner, issued_at: issued.toISOString(), expires_at: expires.toISOString() } }), issued, expires]);
      await expect(row('twin_unknown')).rejects.toMatchObject({ constraint: 'machine_jobs_kind_check' });
      await row('twin_create');
      expect((await admin.query('SELECT kind FROM machine_jobs WHERE id = $1', [id])).rows[0]!.kind).toBe('twin_create');
    });
  });

  describe('twin_create_issue', () => {
    it('writes the job and the request in one go, for an owner or an admin of the account', async () => {
      for (const user of [a.who.userId, a.admin]) {
        const runner = user === a.admin ? a.runner : a.ownerRunner;
        const repo = (await admin.query<{ id: string }>(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', 'widgets') RETURNING id`,
          [randomUUID(), a.who.accountId, a.who.installationId, Math.floor(Math.random() * 1e9) + 5000])).rows[0]!.id;
        const gh = (await admin.query<{ gh_repo_id: string }>('SELECT gh_repo_id FROM repos WHERE id = $1', [repo])).rows[0]!.gh_repo_id;
        const e = env(a, { ghId: Number(gh), runner });
        expect(await issue(a, user, e, repo)).toBe('ok');
        expect(await jobRow(e.job)).toMatchObject({ state: 'issued', last_seq: null });
        expect(await request(e.req)).toMatchObject({ account_id: a.who.accountId, public_repo_id: repo, runner_id: runner, job_id: e.job, requested_by: user, gh_login: 'acme', gh_user_id: '4242', target_owner: 'acme', target_name: 'widgets-private', state: 'issued', step: null, repo_created: false });
      }
    });

    it('refuses a member (42501), a runner session (42501) and answers not_found for another account\'s repository', async () => {
      const e = env(a);
      await expect(issue(a, a.member, e)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(asRunner(a.who, a.runner, (c) => c.query('SELECT * FROM twin_create_issue($1, $2, $3, $4::jsonb, $5, $6)', [e.req, e.job, a.who.repoId, JSON.stringify(e.signed), e.issued, e.expires]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await issue(a, a.admin, e, b.who.repoId)).toBe('not_found');
      expect(await request(e.req)).toBeUndefined();
    });

    it('holds the signed bytes to the rows: another kind, home, owner, name, request id or a head that is not a sha raise 42501', async () => {
      const tamper = async (mut: (j: SignedJob) => void) => {
        const e = env(a);
        mut(e.signed.job as unknown as SignedJob);
        await expect(issue(a, a.admin, e)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      };
      await tamper((j) => { j.kind = 'twin_seed'; });
      await tamper((j) => { j.repo_gh_id = '1'; });
      await tamper((j) => { j.args.public.owner = 'other'; });
      await tamper((j) => { j.args.public.name = 'other'; });
      await tamper((j) => { j.args.twin_request_id = randomUUID(); });
      await tamper((j) => { j.args.public.head_sha = 'zz'; });
      await tamper((j) => { j.setup_id = randomUUID(); });
    });

    it('answers runner_gone for another account\'s machine and for a revoked one, and account_mismatch when the machine is not signed in as the account the job names', async () => {
      expect(await issue(a, a.admin, env(a, { runner: b.runner }))).toBe('runner_gone');
      const revoked = await insertRunner(admin, a.who.accountId, a.admin);
      await facts(a.who, revoked, 'acme', 4242);
      await admin.query(`UPDATE runners SET revoked_at = now() WHERE id = $1`, [revoked]);
      expect(await issue(a, a.admin, env(a, { runner: revoked }))).toBe('runner_gone');
      expect(await issue(a, a.admin, env(a, { login: 'someone' }))).toBe('account_mismatch');
      expect(await issue(a, a.admin, env(a, { ghUser: 1 }))).toBe('account_mismatch');
      const none = await insertRunner(admin, a.who.accountId, a.admin);
      expect(await issue(a, a.admin, env(a, { runner: none }))).toBe('account_mismatch');
      await admin.query(`UPDATE runner_facts SET github_state = 'invalid', github_user_id = NULL, github_login = NULL, github_scopes = NULL WHERE runner_id = $1`, [revoked]);
      expect(await issue(a, a.admin, env(a, { runner: revoked }))).toBe('runner_gone');
    });

    it('ruling 6: only the requester\'s own machine. Another member\'s machine answers not_yours (an admin on the owner\'s, the owner on the admin\'s), and nothing is written', async () => {
      const r = await rig();
      for (const [user, runner] of [[r.admin, r.ownerRunner], [r.who.userId, r.runner]] as const) {
        const e = env(r, { runner });
        expect(await issue(r, user, e)).toBe('not_yours');
        expect(await request(e.req)).toBeUndefined();
        expect((await admin.query('SELECT 1 FROM machine_jobs WHERE id = $1', [e.job])).rowCount).toBe(0);
      }
      // the machine is signed in as the other member's GitHub account, so a mismatch of sign-in does not hide it: not_yours comes first
      expect(await issue(r, r.admin, env(r, { runner: r.ownerRunner, login: 'someone', ghUser: 1 }))).toBe('not_yours');
    });

    it('ruling 6: a machine another member registered is the requester\'s own when it reports the requester\'s linked GitHub id, and not when it reports another', async () => {
      const r = await rig();
      expect(await issue(r, r.admin, env(r, { runner: r.ownerRunner }))).toBe('not_yours');
      await admin.query('UPDATE users SET github_user_id = $2 WHERE id = $1', [r.admin, 4242 + Math.floor(Math.random() * 1e6) + 1]);
      expect(await issue(r, r.admin, env(r, { runner: r.ownerRunner }))).toBe('not_yours');
      await admin.query('UPDATE users SET github_user_id = NULL WHERE id = $1', [r.admin]);
      // the linked id is unique per user, so use a fresh account whose machine reports an id this admin linked
      const linkedId = 7_000_000 + Math.floor(Math.random() * 1e6);
      await admin.query('UPDATE users SET github_user_id = $2 WHERE id = $1', [r.admin, linkedId]);
      await facts(r.who, r.ownerRunner, 'acme', linkedId);
      const e = env(r, { runner: r.ownerRunner, ghUser: linkedId });
      expect(await issue(r, r.admin, e)).toBe('ok');
      expect(await request(e.req)).toMatchObject({ requested_by: r.admin, runner_id: r.ownerRunner, gh_user_id: String(linkedId) });
    });

    it('answers pairing_exists, twin_exists (either half, but not a removed twin) and job_live', async () => {
      const r = await rig();
      await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets', ARRAY['private/**'])`, [r.who.repoId, r.who.accountId]);
      expect(await issue(r, r.admin, env(r))).toBe('pairing_exists');
      await admin.query('DELETE FROM repo_pairing WHERE repo_id = $1', [r.who.repoId]);
      const twin = (await as(r.who, r.admin, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, NULL, 55, $2)', [r.who.repoId, 'widgets-private'])).rows[0]!.o_id));
      expect(await issue(r, r.admin, env(r))).toBe('twin_exists');
      await as(r.who, r.admin, (c) => c.query(`SELECT * FROM twin_change($1, 'remove')`, [twin]));
      const first = env(r);
      expect(await issue(r, r.admin, first)).toBe('ok');
      expect(await issue(r, r.admin, env(r))).toBe('job_live');
      await deliver(first.job);
      expect(await issue(r, r.admin, env(r))).toBe('job_live');
      await admin.query(`UPDATE machine_jobs SET state = 'failed', ended_at = now() WHERE id = $1`, [first.job]);
      expect(await issue(r, r.admin, env(r))).toBe('ok');
    });
  });

  describe('twin_create_progress_record', () => {
    it('records the steps in order, keeps the id and the head, and finishes the request on done ok (job done, request created)', async () => {
      const a = await rig();
      const e = await toPush(a);
      expect(await request(e.req)).toMatchObject({ state: 'working', step: 'push', repo_created: true, private_gh_id: '9001', private_full_name: 'acme/widgets-private', head_sha: HEAD, record_result: null });
      const done = await report(a, e.job, { seq: 4, step: 'done', state: 'ok' });
      expect(done).toMatchObject({ o_result: 'ok', o_request: e.req, o_public_repo: a.who.repoId, o_requested_by: a.admin, o_private_gh_id: '9001', o_target_owner: 'acme', o_target_name: 'widgets-private', o_done: true });
      expect(await request(e.req)).toMatchObject({ state: 'created', step: 'done', failure_code: null });
      expect(await jobRow(e.job)).toMatchObject({ state: 'done', last_seq: 4 });
      expect((await jobRow(e.job)).ended_at).toBeInstanceOf(Date);
    });

    it('a failed report ends the job failed and the request with its code; a failure after create says the repository is there', async () => {
      const a = await rig();
      const e = env(a);
      expect(await issue(a, a.admin, e)).toBe('ok');
      await deliver(e.job);
      await report(a, e.job, { seq: 0, step: 'gh_check', state: 'ok' });
      await report(a, e.job, { seq: 1, step: 'create', state: 'ok', id: 9002 });
      expect(await report(a, e.job, { seq: 2, step: 'push', state: 'failed', code: 'push_failed', created: true })).toMatchObject({ o_result: 'ok', o_done: false });
      expect(await request(e.req)).toMatchObject({ state: 'failed', step: 'push', failure_code: 'push_failed', repo_created: true, private_gh_id: '9002' });
      expect(await jobRow(e.job)).toMatchObject({ state: 'failed', failure_code: null });
      expect(await report(a, e.job, { seq: 3, step: 'done' })).toMatchObject({ o_result: 'not_active' });
    });

    it('every failure code of the protocol is accepted, and one it does not name is refused (22023)', async () => {
      const a = await rig();
      const codes = ['gh_missing', 'gh_untrusted', 'gh_failed', 'not_signed_in', 'owner_mismatch', 'no_org_permission', 'name_taken', 'create_failed', 'clone_failed', 'head_moved', 'too_large', 'push_failed', 'kind_unsupported'];
      for (const code of codes) {
        const r = await rig();
        const e = env(r);
        await issue(r, r.admin, e);
        await deliver(e.job);
        expect(await report(r, e.job, { seq: 0, step: 'gh_check', state: 'failed', code }), code).toMatchObject({ o_result: 'ok' });
        expect(await request(e.req)).toMatchObject({ state: 'failed', failure_code: code });
      }
      const e = env(a);
      await issue(a, a.admin, e);
      await deliver(e.job);
      await expect(report(a, e.job, { seq: 0, step: 'gh_check', state: 'failed', code: 'job_silent' })).rejects.toMatchObject({ code: '22023' });
    });

    it('refuses shapes the protocol does not allow (22023): a code without a failure, an id off the create step, a head off the push step, a step back, a done without the repository', async () => {
      const a = await rig();
      const e = env(a);
      await issue(a, a.admin, e);
      await deliver(e.job);
      const bad = (x: Rep) => expect(report(a, e.job, x)).rejects.toMatchObject({ code: '22023' });
      await bad({ seq: 0, step: 'gh_check', state: 'ok', code: 'gh_missing' });
      await bad({ seq: 0, step: 'gh_check', state: 'failed' });
      await bad({ seq: 0, step: 'clone', state: 'ok', id: 5 });
      await bad({ seq: 0, step: 'create', state: 'ok' });
      await bad({ seq: 0, step: 'create', state: 'ok', id: 0 });
      await bad({ seq: 0, step: 'clone', state: 'ok', head: HEAD });
      await bad({ seq: 0, step: 'push', state: 'ok', head: 'nope' });
      await bad({ seq: 0, step: 'nonsense', state: 'ok' });
      await bad({ seq: 0, step: 'gh_check', state: 'skipped' });
      await bad({ seq: -1, step: 'gh_check', state: 'ok' });
      await bad({ seq: 0, step: 'done', state: 'ok' });
      await report(a, e.job, { seq: 0, step: 'clone', state: 'ok' });
      await bad({ seq: 1, step: 'gh_check', state: 'ok' });
      expect(await request(e.req)).toMatchObject({ state: 'working', step: 'clone' });
    });

    it('answers seq for a number at or below the last, not_active for a job that is not delivered, and not_found for a foreign runner, another account, an unknown id and another kind', async () => {
      const a = await rig();
      const b = await rig();
      const e = env(a);
      await issue(a, a.admin, e);
      expect(await report(a, e.job, { seq: 0, step: 'gh_check' })).toMatchObject({ o_result: 'not_active' });
      await deliver(e.job);
      expect(await report(a, e.job, { seq: 1, step: 'gh_check' })).toMatchObject({ o_result: 'ok' });
      expect(await report(a, e.job, { seq: 1, step: 'clone' })).toMatchObject({ o_result: 'seq' });
      expect(await report(a, e.job, { seq: 0, step: 'clone' })).toMatchObject({ o_result: 'seq' });
      const sibling = await insertRunner(admin, a.who.accountId, a.admin);
      expect(await report(a, e.job, { seq: 5, step: 'clone' }, sibling)).toMatchObject({ o_result: 'not_found', o_request: null });
      expect(await report(a, e.job, { seq: 5, step: 'clone' }, b.runner, b.who)).toMatchObject({ o_result: 'not_found' });
      expect(await report(a, randomUUID(), { seq: 5, step: 'clone' })).toMatchObject({ o_result: 'not_found' });
      const other = randomUUID();
      const issuedAt = new Date();
      const expiresAt = new Date(issuedAt.getTime() + 600_000);
      await admin.query(
        `INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, kind, job, state, issued_at, expires_at, delivered_at) VALUES ($1, $2, $3, $4, 'memory_restore', $5::jsonb, 'delivered', $6, $7, $6)`,
        [other, a.who.accountId, sibling, a.who.repoId, JSON.stringify({ job: { job_id: other, kind: 'memory_restore', runner_id: sibling, issued_at: issuedAt.toISOString(), expires_at: expiresAt.toISOString() } }), issuedAt, expiresAt]);
      expect(await report(a, other, { seq: 0, step: 'gh_check' }, sibling)).toMatchObject({ o_result: 'not_found' });
    });

    it('a job past its life is expired by the next report (not_active) and by twin_create_lapse for the reader', async () => {
      const a = await rig();
      const e = env(a);
      await issue(a, a.admin, e);
      await deliver(e.job);
      await report(a, e.job, { seq: 0, step: 'gh_check' });
      await admin.query(`UPDATE machine_jobs SET last_progress_at = now() - interval '11 minutes' WHERE id = $1`, [e.job]);
      expect((await jobRow(e.job)).state).toBe('delivered');
      await as(a.who, a.admin, (c) => c.query('SELECT twin_create_lapse($1)', [a.who.repoId]));
      expect(await jobRow(e.job)).toMatchObject({ state: 'expired', failure_code: 'job_silent' });
      expect(await report(a, e.job, { seq: 1, step: 'clone' })).toMatchObject({ o_result: 'not_active' });
      await expect(as(a.who, a.member, (c) => c.query('SELECT twin_create_lapse($1)', [a.who.repoId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
  });

  describe('twin_create_recorded', () => {
    const recorded = (r: Rig, job: string, result: string, runner = r.runner, who = r.who) =>
      asRunner(who, runner, async (c) => (await c.query<{ ok: boolean }>('SELECT twin_create_recorded($1, $2) AS ok', [job, result])).rows[0]!.ok);

    it('stores the answer of twin_record once, on a finished request of the job\'s own runner', async () => {
      const a = await rig();
      const e = await toPush(a);
      expect(await recorded(a, e.job, 'ok')).toBe(false);
      await report(a, e.job, { seq: 4, step: 'done', state: 'ok' });
      expect(await recorded(a, e.job, 'twin_exists', b.runner, b.who)).toBe(false);
      expect(await recorded(a, e.job, 'ok')).toBe(true);
      expect(await recorded(a, e.job, 'twin_exists')).toBe(false);
      expect((await request(e.req)).record_result).toBe('ok');
      await expect(recorded(a, e.job, 'maybe')).rejects.toMatchObject({ code: '22023' });
    });
  });

  describe('a twin a create made: its starting point, ready, and the repository it may connect to (rulings 5 and 7)', () => {
    const recorded = (r: Rig, job: string, result: string) =>
      asRunner(r.who, r.runner, async (c) => (await c.query<{ ok: boolean }>('SELECT twin_create_recorded($1, $2) AS ok', [job, result])).rows[0]!.ok);
    const privateRow = async (r: Rig, o: { ghId?: number; owner?: string; name?: string } = {}) =>
      (await admin.query<{ id: string }>(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', $5, $6) RETURNING id`,
        [randomUUID(), r.who.accountId, r.who.installationId, o.ghId ?? 9001, o.owner ?? 'acme', o.name ?? 'widgets-private'])).rows[0]!.id;
    const twinRow = async (id: string) => (await admin.query('SELECT state, private_repo_id, published_private_sha, synced_public_sha, failure_code FROM repo_twins WHERE id = $1', [id])).rows[0];
    /** A finished request whose twin the cloud recorded (connected to `row`, or not_connected without one). */
    async function made(r: Rig, row: string | null): Promise<{ req: string; job: string; twin: string }> {
      const e = await toPush(r);
      expect((await report(r, e.job, { seq: 4, step: 'done', state: 'ok' })).o_done).toBe(true);
      const twin = (await as(r.who, r.admin, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, $2, 9001, $3)', [r.who.repoId, row, 'widgets-private'])).rows[0]!.o_id));
      expect(await recorded(r, e.job, 'ok')).toBe(true);
      return { req: e.req, job: e.job, twin };
    }
    const ready = (r: Rig, twin: string, tip: string | null, user: string | null = r.admin) =>
      (user === null ? withTenant(appPool, r.who.accountId, (c) => c.query<{ o_result: string }>('SELECT o_result FROM twin_create_ready($1, $2)', [twin, tip])) : as(r.who, user, (c) => c.query<{ o_result: string }>('SELECT o_result FROM twin_create_ready($1, $2)', [twin, tip]))).then((x) => x.rows[0]!.o_result);

    it('twin_create_recorded writes nothing to the twin (both anchors stay unset on ok, connected or not), and any other answer leaves the twin alone', async () => {
      const r = await rig();
      const connected = await made(r, await privateRow(r));
      expect(await twinRow(connected.twin)).toMatchObject({ state: 'seeding', published_private_sha: null, synced_public_sha: null });
      const r2 = await rig();
      const waiting = await made(r2, null);
      expect(await twinRow(waiting.twin)).toMatchObject({ state: 'not_connected', private_repo_id: null, published_private_sha: null, synced_public_sha: null });
      const r3 = await rig();
      const e = await toPush(r3);
      await report(r3, e.job, { seq: 4, step: 'done', state: 'ok' });
      const other = (await as(r3.who, r3.admin, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, NULL, 9001, $2)', [r3.who.repoId, 'widgets-private'])).rows[0]!.o_id));
      expect(await recorded(r3, e.job, 'refused')).toBe(true);
      expect(await twinRow(other)).toMatchObject({ published_private_sha: null, synced_public_sha: null });
    });

    const change = (r: Rig, twin: string, action: string) =>
      as(r.who, r.admin, async (c) => (await c.query<{ o_result: string; o_state: string | null }>('SELECT * FROM twin_change($1, $2)', [twin, action])).rows[0]!);

    it('pause then resume of a twin a create made that was never verified does not make it ready: a seeding twin goes back to seeding, a not_connected one to not_connected', async () => {
      const r = await rig();
      const m = await made(r, await privateRow(r));
      expect(await change(r, m.twin, 'pause')).toMatchObject({ o_result: 'ok', o_state: 'paused' });
      expect(await change(r, m.twin, 'resume')).toMatchObject({ o_result: 'ok', o_state: 'seeding' });
      expect(await twinRow(m.twin)).toMatchObject({ state: 'seeding', published_private_sha: null, synced_public_sha: null });
      const r2 = await rig();
      const waiting = await made(r2, null);
      expect(await change(r2, waiting.twin, 'pause')).toMatchObject({ o_state: 'paused' });
      expect(await change(r2, waiting.twin, 'resume')).toMatchObject({ o_state: 'not_connected' });
    });

    it('pause then resume of a create twin whose readiness failed (twin_head_moved) does not make it ready, and only a tip that equals the pushed commit then makes it ready', async () => {
      const r = await rig();
      const m = await made(r, await privateRow(r));
      expect(await ready(r, m.twin, SHA)).toBe('failed');
      expect(await twinRow(m.twin)).toMatchObject({ state: 'failed', failure_code: 'twin_head_moved', published_private_sha: null });
      expect(await change(r, m.twin, 'pause')).toMatchObject({ o_state: 'paused' });
      expect(await change(r, m.twin, 'resume')).toMatchObject({ o_result: 'ok', o_state: 'seeding' });
      expect((await twinRow(m.twin)).state).not.toBe('ready');
      expect(await ready(r, m.twin, HEAD)).toBe('ready');
    });

    it('a create twin verified ready, paused and resumed returns to ready with its anchors', async () => {
      const r = await rig();
      const m = await made(r, await privateRow(r));
      expect(await ready(r, m.twin, HEAD)).toBe('ready');
      expect(await change(r, m.twin, 'pause')).toMatchObject({ o_state: 'paused' });
      expect(await change(r, m.twin, 'resume')).toMatchObject({ o_result: 'ok', o_state: 'ready' });
      expect(await twinRow(m.twin)).toMatchObject({ state: 'ready', published_private_sha: HEAD, synced_public_sha: HEAD });
    });

    it('twin_create_ready: ready only when the App-read tip equals the pushed commit; any other tip, or none, fails the twin; asking again is not_ready', async () => {
      const r = await rig();
      const m = await made(r, await privateRow(r));
      expect(await ready(r, m.twin, HEAD)).toBe('ready');
      expect(await twinRow(m.twin)).toMatchObject({ state: 'ready', published_private_sha: HEAD, synced_public_sha: HEAD, failure_code: null });
      expect(await ready(r, m.twin, HEAD)).toBe('not_ready');
      const r2 = await rig();
      const moved = await made(r2, await privateRow(r2));
      expect(await ready(r2, moved.twin, SHA)).toBe('failed');
      expect(await twinRow(moved.twin)).toMatchObject({ state: 'failed', failure_code: 'twin_head_moved' });
      const r3 = await rig();
      const empty = await made(r3, await privateRow(r3));
      expect(await ready(r3, empty.twin, null, null)).toBe('failed');
      expect(await twinRow(empty.twin)).toMatchObject({ state: 'failed', failure_code: 'push_failed' });
    });

    it('twin_create_ready is for a twin a create made: a seed twin, a twin that is not connected, a foreign twin and a bad tip are each refused, and a member or a runner has no access', async () => {
      const r = await rig();
      const seedTwin = (await as(r.who, r.admin, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, $2, 9001, $3)', [r.who.repoId, await privateRow(r), 'widgets-private'])).rows[0]!.o_id));
      expect(await ready(r, seedTwin, HEAD)).toBe('not_ready');
      const r2 = await rig();
      const waiting = await made(r2, null);
      expect(await ready(r2, waiting.twin, HEAD)).toBe('not_ready');
      expect(await ready(r2, randomUUID(), HEAD)).toBe('not_found');
      expect(await ready(r, waiting.twin, HEAD)).toBe('not_found');
      await expect(ready(r2, waiting.twin, 'nope')).rejects.toMatchObject({ code: '22023' });
      await expect(ready(r2, waiting.twin, HEAD, r2.member)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(asRunner(r2.who, r2.runner, (c) => c.query('SELECT * FROM twin_create_ready($1, $2)', [waiting.twin, HEAD]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });

    it('ruling 7: twin_connect_seen connects the not_connected twin of a create only to the row with the asked owner and name (any case), never to another repository that carries the id', async () => {
      const r = await rig();
      const m = await made(r, null);
      const forged = await privateRow(r, { name: 'some-other-repo' });
      const connect = (who: SeedRefs) => withTenant(appPool, who.accountId, async (c) => (await c.query<{ n: number }>('SELECT twin_connect_seen() AS n')).rows[0]!.n);
      expect(await connect(r.who)).toBe(0);
      expect(await twinRow(m.twin)).toMatchObject({ state: 'not_connected', private_repo_id: null });
      await admin.query(`UPDATE repos SET gh_owner = 'ACME', gh_name = 'Widgets-Private' WHERE id = $1`, [forged]);
      expect(await connect(r.who)).toBe(1);
      expect(await twinRow(m.twin)).toMatchObject({ state: 'seeding', private_repo_id: forged });
    });

    it('twin_connect_seen still connects a not_connected twin no create made, by id alone (1099\'s behaviour)', async () => {
      const r = await rig();
      const twin = (await as(r.who, r.admin, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, NULL, 9001, $2)', [r.who.repoId, 'whatever'])).rows[0]!.o_id));
      const row = await privateRow(r, { name: 'anything' });
      expect(await withTenant(appPool, r.who.accountId, async (c) => (await c.query<{ n: number }>('SELECT twin_connect_seen() AS n')).rows[0]!.n)).toBe(1);
      expect(await twinRow(twin)).toMatchObject({ state: 'seeding', private_repo_id: row });
    });
  });

  describe('row security', () => {
    it('a person reads their own account\'s requests and not another\'s; a runner session reads none; nobody writes the table directly', async () => {
      const a = await rig();
      const b = await rig();
      const e = await toPush(a);
      const eb = env(b);
      await issue(b, b.admin, eb);
      const ids = (rows: Array<{ id: string }>) => rows.map((x) => x.id);
      expect(ids((await as(a.who, a.member, (c) => c.query('SELECT id FROM twin_create_requests'))).rows)).toContain(e.req);
      expect(ids((await as(a.who, a.member, (c) => c.query('SELECT id FROM twin_create_requests'))).rows)).not.toContain(eb.req);
      expect((await as(b.who, b.admin, (c) => c.query('SELECT id FROM twin_create_requests WHERE id = $1', [e.req]))).rows).toHaveLength(0);
      expect((await asRunner(a.who, a.runner, (c) => c.query('SELECT id FROM twin_create_requests'))).rows).toHaveLength(0);
      expect((await as(a.who, a.admin, (c) => c.query('SELECT id, state FROM twin_create_requests WHERE id = $1', [e.req]))).rows[0]).toMatchObject({ state: 'working' });
      await expect(as(a.who, a.admin, (c) => c.query('SELECT requested_by FROM twin_create_requests'))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      for (const sql of [`UPDATE twin_create_requests SET state = 'created'`, 'DELETE FROM twin_create_requests', `INSERT INTO twin_create_requests (id) VALUES (gen_random_uuid())`]) {
        await expect(as(a.who, a.admin, (c) => c.query(sql))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
    });

    it('a request of another account cannot be reported on, issued against or recorded from this account\'s session', async () => {
      const a = await rig();
      const b = await rig();
      const eb = env(b);
      await issue(b, b.admin, eb);
      await deliver(eb.job);
      expect(await report(a, eb.job, { seq: 0, step: 'gh_check' }, a.runner, a.who)).toMatchObject({ o_result: 'not_found' });
      expect(await issue(a, a.admin, env(b), b.who.repoId)).toBe('not_found');
      expect((await request(eb.req)).state).toBe('issued');
    });

    it('is in the account purge list', async () => {
      const r = await rig();
      const e = env(r);
      await issue(r, r.admin, e);
      expect((await admin.query<{ t: string[] }>('SELECT account_purge_tables() AS t')).rows[0]!.t).toContain('twin_create_requests');
      expect(await request(e.req)).toMatchObject({ id: e.req });
    });
  });
});

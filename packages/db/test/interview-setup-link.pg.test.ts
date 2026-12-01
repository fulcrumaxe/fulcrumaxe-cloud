import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** D#845 ON-12a (migration 1143): an interview started from a new project's setup. The start's guards, and the finish that moves the setup to its plan review. */
describe('interview setup link [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let adminUser: string;
  let member: string;

  const addUser = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };
  /** A repo and its setup. */
  const mk = async (acct: SeedRefs, o: { kind?: string; phase?: string; state?: string } = {}) => {
    const repo = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, 'team')`, [repo, acct.accountId, acct.installationId, Math.floor(Math.random() * 1e9) + 10]);
    const setup = (
      await admin.query<{ id: string }>(`INSERT INTO project_setups (account_id, repo_id, kind, phase, state, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [acct.accountId, repo, o.kind ?? 'new', o.phase ?? 'plan', o.state ?? 'ok', acct.userId])
    ).rows[0]!.id;
    return { repo, setup };
  };
  const start = (acct: SeedRefs, user: string, repo: string | null, setup: string | null) =>
    withTenant(appPool, acct.accountId, user, async (c) => (await c.query<{ id: string }>('SELECT interview_session_start($1, $2, $3, $4) AS id', ['prd', '1', repo, setup])).rows[0]!.id);
  /** A live session made as the database does it (the start's limits are not under test here). */
  const live = async (acct: SeedRefs, user: string, repo: string, setup: string | null): Promise<string> =>
    (await admin.query<{ id: string }>(`INSERT INTO interview_sessions (account_id, created_by, manifest_id, manifest_version, repo_id, setup_id) VALUES ($1, $2, 'prd', '1', $3, $4) RETURNING id`, [acct.accountId, user, repo, setup])).rows[0]!.id;
  const finish = (acct: SeedRefs, user: string, id: string, rev = 1) =>
    withTenant(appPool, acct.accountId, user, async (c) => (await c.query<{ o_result: string; o_draft: string | null }>('SELECT * FROM interview_session_finish($1, $2, $3)', [id, rev, '# PRD\n'])).rows[0]!);
  const sess = async (id: string) => (await admin.query('SELECT * FROM interview_sessions WHERE id = $1', [id])).rows[0];
  const setupRow = async (id: string) => (await admin.query('SELECT phase, state, sub_step, failure_code, failure_reason, failure_at FROM project_setups WHERE id = $1', [id])).rows[0];
  const drafts = async (setup: string) => (await admin.query('SELECT id, status, source, version FROM project_drafts WHERE setup_id = $1 ORDER BY version', [setup])).rows;
  const addDraft = async (acct: SeedRefs, repo: string, setup: string, status: string, source = 'survey') =>
    (
      await admin.query<{ id: string }>(
        `INSERT INTO project_drafts (account_id, repo_id, setup_id, source, prd_md, roadmap, version, status, approved_by, approved_at, final_at)
         VALUES ($1, $2, $3, $4, 'x', '[]'::jsonb, (SELECT COALESCE(max(version), 0) + 1 FROM project_drafts WHERE repo_id = $2), $5,
                 CASE WHEN $5 = 'approved' THEN $6::uuid END, CASE WHEN $5 = 'approved' THEN now() END, CASE WHEN $5 <> 'draft' THEN now() END) RETURNING id`,
        [acct.accountId, repo, setup, source, status, acct.userId],
      )
    ).rows[0]!.id;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!, { max: 10 } as never);
    a = await seedAccount(admin, randomUUID());
    adminUser = await addUser(a, 'admin');
    member = await addUser(a, 'member');
    await admin.query('UPDATE accounts SET hosted_plan_paid = true WHERE id = $1', [a.accountId]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('one live interview per setup: two concurrent starts, one wins and one is interview_exists; an ended one does not count', async () => {
    const { repo, setup } = await mk(a);
    const results = await Promise.allSettled([start(a, a.userId, repo, setup), start(a, adminUser, repo, setup)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: 'IV409', message: 'interview_exists' });
    // The index itself refuses a second live row, however it is written.
    await expect(live(a, a.userId, repo, setup)).rejects.toMatchObject({ code: '23505', constraint: 'interview_sessions_one_live_per_setup' });
    await admin.query(`UPDATE interview_sessions SET status = 'abandoned' WHERE setup_id = $1`, [setup]);
    await expect(start(a, a.userId, repo, setup)).resolves.toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a setup-linked start is for an owner or admin whatever the members switch says; the setup must be a new project at its survey step of the same repo', async () => {
    const { repo, setup } = await mk(a);
    for (const on of [false, true]) {
      await admin.query('INSERT INTO account_interview_settings (account_id, members_may_start, updated_by) VALUES ($1, $2, $3) ON CONFLICT (account_id) DO UPDATE SET members_may_start = $2', [a.accountId, on, a.userId]);
      await expect(start(a, member, repo, setup)).rejects.toMatchObject({ code: 'IV403', message: 'interview_setup_forbidden' });
      // The unlinked dock start still follows the switch.
      if (on) await expect(start(a, member, repo, null)).resolves.toBeTruthy();
      else await expect(start(a, member, repo, null)).rejects.toMatchObject({ code: 'IV403', message: 'interview_members_disabled' });
    }
    await expect(start(a, adminUser, repo, setup)).resolves.toBeTruthy();
    const notFound = { code: '23503' };
    const existing = await mk(a, { kind: 'existing' });
    await expect(start(a, a.userId, existing.repo, existing.setup)).rejects.toMatchObject(notFound);
    // A new project's setup starts at the plan step with no draft, and may start; with a live draft or at a later step it may not.
    const fresh = await mk(a, { phase: 'plan' });
    await expect(start(a, a.userId, fresh.repo, fresh.setup)).resolves.toBeTruthy();
    const drafted = await mk(a, { phase: 'plan' });
    const d = await addDraft(a, drafted.repo, drafted.setup, 'draft');
    await expect(start(a, a.userId, drafted.repo, drafted.setup)).rejects.toMatchObject(notFound);
    await admin.query(`UPDATE project_drafts SET status = 'discarded', final_at = now() WHERE id = $1`, [d]);
    await expect(start(a, adminUser, drafted.repo, drafted.setup)).resolves.toBeTruthy();
    const later = await mk(a, { phase: 'install' });
    await expect(start(a, a.userId, later.repo, later.setup)).rejects.toMatchObject(notFound);
    const other = await mk(a);
    await expect(start(a, a.userId, repo, other.setup)).rejects.toMatchObject(notFound);
    await expect(start(a, a.userId, null, other.setup)).rejects.toMatchObject(notFound);
    // A setup of another account is the same refusal as one that does not exist.
    const b = await seedAccount(admin, randomUUID());
    const foreign = await mk(b);
    await expect(start(a, a.userId, foreign.repo, foreign.setup)).rejects.toMatchObject(notFound);
  });

  it('finish at the survey step, or at a new project\'s plan step with no draft: the draft, the setup at plan/ok with nothing left of a failure, one id-only setup.changed, the session finished', async () => {
    const { repo, setup } = await mk(a, { phase: 'survey', state: 'failed' });
    await admin.query(`UPDATE project_setups SET sub_step = 'x', failure_code = 'survey_failed', failure_reason = 'because', failure_at = now() WHERE id = $1`, [setup]);
    const s = await live(a, a.userId, repo, setup);
    const r = await finish(a, a.userId, s);
    expect(r.o_result).toBe('ok');
    expect(await drafts(setup)).toEqual([{ id: r.o_draft, status: 'draft', source: 'interview', version: 1 }]);
    expect(await setupRow(setup)).toEqual({ phase: 'plan', state: 'ok', sub_step: null, failure_code: null, failure_reason: null, failure_at: null });
    const ev = (await admin.query(`SELECT subject_id, payload FROM domain_events WHERE type = 'setup.changed' AND subject_id = $1`, [setup])).rows;
    expect(ev).toEqual([{ subject_id: setup, payload: { setup_id: setup, repo_id: repo } }]);
    expect(await sess(s)).toMatchObject({ status: 'finished', project_draft_id: r.o_draft });
    // A repeat finish answers the first draft and writes nothing, even after the setup moved on.
    await admin.query(`UPDATE project_setups SET phase = 'install' WHERE id = $1`, [setup]);
    expect(await finish(a, a.userId, s, 9)).toEqual(r);
    expect(await drafts(setup)).toHaveLength(1);
    // A new project's setup as the confirm makes it: at the plan step, state started, no draft.
    const fresh = await mk(a, { phase: 'plan', state: 'started' });
    const r2 = await finish(a, a.userId, await live(a, a.userId, fresh.repo, fresh.setup));
    expect([r2.o_result, (await setupRow(fresh.setup)).state, (await drafts(fresh.setup)).map((d) => d.source)]).toEqual(['ok', 'ok', ['interview']]);
  });

  it('finish at the plan step with an open draft (survey or blank) discards it and numbers the next version', async () => {
    for (const source of ['survey', 'blank']) {
      const { repo, setup } = await mk(a, { phase: 'plan' });
      const old = await addDraft(a, repo, setup, 'draft', source);
      const r = await finish(a, a.userId, await live(a, a.userId, repo, setup));
      expect(r.o_result).toBe('ok');
      expect((await drafts(setup)).map((d) => [d.id, d.status, d.version])).toEqual([[old, 'discarded', 1], [r.o_draft, 'draft', 2]]);
      expect((await setupRow(setup)).phase).toBe('plan');
    }
  });

  it('finish after the setup moved (approved plan, a later step, a live survey) writes nothing and the session stays active', async () => {
    const cases: Array<[string, (c: Awaited<ReturnType<typeof mk>>) => Promise<void>]> = [
      ['approved', async (c) => { await addDraft(a, c.repo, c.setup, 'approved'); await admin.query(`UPDATE project_setups SET phase = 'plan' WHERE id = $1`, [c.setup]); }],
      ['later phase', async (c) => { await admin.query(`UPDATE project_setups SET phase = 'install' WHERE id = $1`, [c.setup]); }],
      ['live survey', async (c) => {
        const run = randomUUID();
        await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status, execution_mode, dispatch_repo_id) VALUES ($1, $2, 'project-surveyor', 'runner', 'running', 'runner_local', $3)`, [run, a.accountId, c.repo]);
        await admin.query(`UPDATE project_setups SET survey_run_id = $2, state = 'started', phase = 'survey' WHERE id = $1`, [c.setup, run]);
      }],
    ];
    for (const [, moveIt] of cases) {
      const c = await mk(a);
      const s = await live(a, a.userId, c.repo, c.setup);
      await moveIt(c);
      const before = { setup: await setupRow(c.setup), drafts: await drafts(c.setup), events: (await admin.query(`SELECT count(*)::int AS n FROM domain_events WHERE subject_id = $1`, [c.setup])).rows[0].n };
      expect(await finish(a, a.userId, s)).toEqual({ o_result: 'setup_moved', o_draft: null });
      expect(await setupRow(c.setup)).toEqual(before.setup);
      expect(await drafts(c.setup)).toEqual(before.drafts);
      expect((await admin.query(`SELECT count(*)::int AS n FROM domain_events WHERE subject_id = $1`, [c.setup])).rows[0].n).toBe(before.events);
      expect(await sess(s)).toMatchObject({ status: 'active', rev: 1, project_draft_id: null });
    }
  });

  it('finish re-checks that the caller is still an owner or admin: a demoted starter is refused and nothing is written', async () => {
    const boss = await addUser(a, 'admin');
    const { repo, setup } = await mk(a);
    const id = await start(a, boss, repo, setup);
    const old = await addDraft(a, repo, setup, 'draft');
    await admin.query(`UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2`, [a.accountId, boss]);
    await expect(finish(a, boss, id)).rejects.toMatchObject({ code: 'IV403', message: 'interview_setup_forbidden' });
    expect(await drafts(setup)).toEqual([{ id: old, status: 'draft', source: 'survey', version: 1 }]);
    expect(await sess(id)).toMatchObject({ status: 'active', rev: 1, project_draft_id: null });
    expect((await setupRow(setup)).phase).toBe('plan');
    // A session with no setup still finishes for a plain member.
    await admin.query(`UPDATE interview_sessions SET status = 'abandoned' WHERE id = $1`, [id]);
    const own = await live(a, boss, repo, null);
    expect((await finish(a, boss, own)).o_result).toBe('ok');
  });

  it('finish waits for the setup row lock, then decides on the setup as the lock holder left it', async () => {
    const { repo, setup } = await mk(a);
    const s = await live(a, a.userId, repo, setup);
    await admin.query('BEGIN');
    let waiting: Promise<{ o_result: string }> | undefined;
    try {
      await admin.query('SELECT 1 FROM project_setups WHERE id = $1 FOR UPDATE', [setup]);
      waiting = finish(a, a.userId, s);
      for (let i = 0; i < 100; i++) {
        if ((await adminPool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%interview_session_finish%'`)).rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await adminPool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%interview_session_finish%'`)).rowCount).toBe(1);
      await admin.query(`UPDATE project_setups SET phase = 'install' WHERE id = $1`, [setup]);
    } finally {
      await admin.query('COMMIT');
    }
    expect((await waiting!).o_result).toBe('setup_moved');
    expect(await drafts(setup)).toEqual([]);
  });

  it('finish racing "Write my own" on one setup: no deadlock and exactly one open draft is left', async () => {
    for (let i = 0; i < 8; i++) {
      const { repo, setup } = await mk(a);
      const s = await live(a, a.userId, repo, setup);
      // The statements of the blank route (planDraft.ts): setup lock, discard the open draft, the repo's draft lock, the blank draft, the setup to plan.
      const blank = withTenant(appPool, a.accountId, a.userId, async (c) => {
        await c.query('SELECT 1 FROM project_setups WHERE account_id = $1 AND id = $2 FOR UPDATE', [a.accountId, setup]);
        await c.query(`UPDATE project_drafts SET status = 'discarded', final_at = clock_timestamp() WHERE account_id = $1 AND setup_id = $2 AND status = 'draft'`, [a.accountId, setup]);
        await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('project_draft:' || $1::text, 0))`, [repo]);
        await c.query(`INSERT INTO project_drafts (account_id, repo_id, setup_id, source, prd_md, roadmap, version) VALUES ($1, $2, $3, 'blank', '', '[]'::jsonb, (SELECT COALESCE(max(m.version), 0) + 1 FROM project_drafts m WHERE m.account_id = $1 AND m.repo_id = $2))`, [a.accountId, repo, setup]);
        await c.query(`UPDATE project_setups SET phase = 'plan', state = 'ok' WHERE account_id = $1 AND id = $2`, [a.accountId, setup]);
      });
      const [, f] = await Promise.all([blank, finish(a, a.userId, s)]);
      expect(f.o_result).toBe('ok');
      expect((await drafts(setup)).filter((d) => d.status === 'draft')).toHaveLength(1);
    }
  });

  it('finish discards an open draft made after the finish transaction began: final_at is never before created_at (1144)', async () => {
    const { repo, setup } = await mk(a);
    const s = await live(a, a.userId, repo, setup);
    let began!: () => void;
    let release!: () => void;
    const hasBegun = new Promise<void>((r) => (began = r));
    const gate = new Promise<void>((r) => (release = r));
    // The finish transaction starts first (now() is fixed here) and waits; a draft is then made and committed by another connection; only then does the finish run.
    const finishing = withTenant(appPool, a.accountId, a.userId, async (c) => {
      await c.query('SELECT now()');
      began();
      await gate;
      return (await c.query<{ o_result: string }>('SELECT * FROM interview_session_finish($1, $2, $3)', [s, 1, '# PRD\n'])).rows[0]!;
    });
    await hasBegun;
    await new Promise((r) => setTimeout(r, 30));
    const late = await addDraft(a, repo, setup, 'draft', 'blank');
    release();
    expect((await finishing).o_result).toBe('ok');
    const row = (await admin.query<{ status: string; ok: boolean }>('SELECT status, final_at >= created_at AS ok FROM project_drafts WHERE id = $1', [late])).rows[0]!;
    expect(row).toEqual({ status: 'discarded', ok: true });
  });

  it('app_user still cannot write the session links, and the internal draft insert is executable by no login role', async () => {
    const { repo, setup } = await mk(a);
    const s = await live(a, a.userId, repo, setup);
    for (const q of ['UPDATE interview_sessions SET setup_id = NULL', 'UPDATE interview_sessions SET project_draft_id = NULL', 'INSERT INTO interview_sessions (account_id, created_by, manifest_id, manifest_version) VALUES ($1::uuid, $1::uuid, \'p\', \'1\')']) {
      await expect(withTenant(appPool, a.accountId, a.userId, (c) => c.query(q.startsWith('UPDATE') ? `${q} WHERE id = $1` : q, [q.startsWith('UPDATE') ? s : a.accountId]))).rejects.toMatchObject({ code: '42501' });
    }
    const { rows } = await admin.query(
      `SELECT has_function_privilege('app_user', 'project_draft_insert(uuid,uuid,uuid,text,text,jsonb)', 'EXECUTE') AS ins,
              has_function_privilege('agent_run_writer', 'project_draft_insert(uuid,uuid,uuid,text,text,jsonb)', 'EXECUTE') AS w, has_function_privilege('public', 'interview_session_start(text,text,uuid,uuid)', 'EXECUTE') AS pub`,
    );
    expect(rows[0]).toEqual({ ins: false, w: false, pub: false });
  });
});

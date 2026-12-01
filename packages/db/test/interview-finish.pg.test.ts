import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const SEED_ROW = { row_key: 'FIRST', title: 'Plan and build the first version from docs/PRD.md', summary: '', size: 'L', depends_on: [], keep: true };

/** D#291 PI-5a (migration 1127): the finish definer, the two new session columns and the guard that takes the draft link once. */
describe('interview finish [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let memberA: string;

  const addMember = async (acct: SeedRefs): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [acct.accountId, id]);
    return id;
  };
  const repoFor = async (acct: SeedRefs): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, 'team')`, [id, acct.accountId, acct.installationId, Math.floor(Math.random() * 1e9) + 10]);
    return id;
  };
  const setupFor = async (acct: SeedRefs, repoId: string): Promise<string> =>
    (await admin.query<{ id: string }>(`INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'new', 'plan', $3) RETURNING id`, [acct.accountId, repoId, acct.userId])).rows[0]!.id;
  const session = async (acct: SeedRefs, by: string, o: { repo?: string | null; setup?: string; status?: string } = {}): Promise<string> =>
    (
      await admin.query<{ id: string }>(
        `INSERT INTO interview_sessions (account_id, created_by, manifest_id, manifest_version, repo_id, setup_id, status, finished_at)
         VALUES ($1, $2, 'prd', '1', $3, $4, $5, CASE WHEN $5 = 'finished' THEN now() END) RETURNING id`,
        [acct.accountId, by, o.repo === undefined ? await repoFor(acct) : o.repo, o.setup ?? null, o.status ?? 'active'],
      )
    ).rows[0]!.id;
  const finish = (acct: SeedRefs, user: string, id: string, rev: number, prd = '# PRD\n', pool = appPool) =>
    withTenant(pool, acct.accountId, user, async (c) => (await c.query<{ o_result: string; o_draft: string | null }>('SELECT * FROM interview_session_finish($1, $2, $3)', [id, rev, prd])).rows[0]!);
  const drafts = async (acct: SeedRefs) => (await admin.query('SELECT * FROM project_drafts WHERE account_id = $1', [acct.accountId])).rows;
  const row = async (id: string) => (await admin.query('SELECT * FROM interview_sessions WHERE id = $1', [id])).rows[0];

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!, { max: 10 } as never);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    memberA = await addMember(a);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  it('is owned by project_drafts_owner, pinned to a search path, and executable by app_user only', async () => {
    const { rows } = await admin.query(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig, has_function_privilege('app_user', p.oid, 'EXECUTE') AS app,
              has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops, has_function_privilege('agent_run_writer', p.oid, 'EXECUTE') AS writer,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub
         FROM pg_proc p WHERE p.proname = 'interview_session_finish'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ owner: 'project_drafts_owner', prosecdef: true, app: true, ops: false, writer: false, pub: false });
    expect(rows[0].proconfig).toEqual(['search_path=pg_catalog, public, pg_temp']);
  });

  it('refuses a platform_ops login, and a person with no membership', async () => {
    const s = await session(a, a.userId);
    await expect(finish(a, a.userId, s, 1, '# PRD\n', opsPool)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    // With the grant lifted, the function's own check still refuses that login.
    await admin.query('GRANT EXECUTE ON FUNCTION interview_session_finish(uuid, integer, text) TO platform_ops');
    try {
      await expect(finish(a, a.userId, s, 1, '# PRD\n', opsPool)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE, message: expect.stringContaining('not a member of a live account') });
    } finally {
      await admin.query('REVOKE EXECUTE ON FUNCTION interview_session_finish(uuid, integer, text) FROM platform_ops');
    }
    await expect(finish(a, b.userId, s, 1)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
  });

  it('makes one interview draft with the fixed roadmap row, links it, and finishes the session', async () => {
    const setupRepo = await repoFor(a);
    const setup = await setupFor(a, setupRepo);
    const s = await session(a, a.userId, { repo: setupRepo, setup });
    const r = await finish(a, a.userId, s, 1, '# The PRD\n');
    expect(r.o_result).toBe('ok');
    const d = (await admin.query('SELECT * FROM project_drafts WHERE id = $1', [r.o_draft])).rows[0];
    expect(d).toMatchObject({ account_id: a.accountId, repo_id: setupRepo, setup_id: setup, source: 'interview', prd_md: '# The PRD\n', status: 'draft' });
    expect(d.roadmap).toEqual([SEED_ROW]);
    expect(await row(s)).toMatchObject({ status: 'finished', project_draft_id: r.o_draft, setup_id: setup, rev: 2 });
  });

  it('answers a repeat finish with the first draft and makes no other, also when two race', async () => {
    const s = await session(a, memberA);
    const [x, y] = await Promise.all([finish(a, memberA, s, 1, '# one\n'), finish(a, memberA, s, 1, '# two\n')]);
    expect(x.o_result).toBe('ok');
    expect(y).toEqual(x);
    expect(await finish(a, memberA, s, 1, '# three\n')).toEqual(x);
    expect(await finish(a, memberA, s, 7, '# four\n')).toEqual(x);
    const made = (await admin.query('SELECT prd_md FROM project_drafts WHERE id = $1', [x.o_draft])).rows;
    expect(made).toHaveLength(1);
    expect((await admin.query('SELECT 1 FROM project_drafts WHERE repo_id = (SELECT repo_id FROM interview_sessions WHERE id = $1)', [s])).rowCount).toBe(1);
  });

  it('waits on the session row lock and then answers the draft the lock holder made, instead of failing', async () => {
    const repo = await repoFor(a);
    const s = await session(a, memberA, { repo });
    await admin.query('BEGIN');
    try {
      await admin.query('SELECT 1 FROM interview_sessions WHERE id = $1 FOR UPDATE', [s]);
      const waiting = finish(a, memberA, s, 1, '# loser\n');
      for (let i = 0; i < 100; i++) {
        const { rowCount } = await adminPool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%interview_session_finish%'`);
        if (rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      // The holder finishes the session by hand (the same update the definer makes) and lets go.
      const draft = (await admin.query<{ id: string }>(`INSERT INTO project_drafts (account_id, repo_id, source, version) VALUES ($1, $2, 'interview', 1) RETURNING id`, [a.accountId, repo])).rows[0]!.id;
      await admin.query(`UPDATE interview_sessions SET status = 'finished', finished_at = now(), project_draft_id = $2 WHERE id = $1`, [s, draft]);
      await admin.query('COMMIT');
      expect(await waiting).toEqual({ o_result: 'ok', o_draft: draft });
      expect((await admin.query('SELECT 1 FROM project_drafts WHERE repo_id = $1', [repo])).rowCount).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('checks the rev under the lock: a stale rev changes nothing', async () => {
    const s = await session(a, memberA);
    expect(await finish(a, memberA, s, 5)).toEqual({ o_result: 'stale_rev', o_draft: null });
    expect(await row(s)).toMatchObject({ status: 'active', project_draft_id: null });
  });

  it('answers not_found for another member\'s session, another account\'s and one that is not there, and writes nothing', async () => {
    const before = (await drafts(a)).length + (await drafts(b)).length;
    const mine = await session(a, a.userId);
    const theirs = await session(b, b.userId);
    expect(await finish(a, memberA, mine, 1)).toEqual({ o_result: 'not_found', o_draft: null });
    expect(await finish(a, a.userId, theirs, 1)).toEqual({ o_result: 'not_found', o_draft: null });
    expect(await finish(b, b.userId, mine, 1)).toEqual({ o_result: 'not_found', o_draft: null });
    expect(await finish(a, a.userId, randomUUID(), 1)).toEqual({ o_result: 'not_found', o_draft: null });
    // A person in both accounts finishing from the other account's session finds nothing of the first.
    const both = await addMember(a);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [b.accountId, both]);
    expect(await finish(b, both, await session(a, both), 1)).toEqual({ o_result: 'not_found', o_draft: null });
    expect((await drafts(a)).length + (await drafts(b)).length).toBe(before);
  });

  it('refuses an abandoned session and one with no repo', async () => {
    expect(await finish(a, memberA, await session(a, memberA, { status: 'abandoned' }), 1)).toEqual({ o_result: 'not_active', o_draft: null });
    expect(await finish(a, memberA, await session(a, memberA, { repo: null }), 1)).toEqual({ o_result: 'no_repo', o_draft: null });
  });

  describe('the two columns and the guard', () => {
    it('are readable but not writable by app_user', async () => {
      const s = await session(a, memberA);
      for (const col of ['setup_id', 'project_draft_id']) {
        await expect(withTenant(appPool, a.accountId, memberA, (c) => c.query(`UPDATE interview_sessions SET ${col} = $2 WHERE id = $1`, [s, randomUUID()]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
      expect((await withTenant(appPool, a.accountId, memberA, (c) => c.query('SELECT setup_id, project_draft_id FROM interview_sessions WHERE id = $1', [s]))).rows).toEqual([{ setup_id: null, project_draft_id: null }]);
    });

    it('take the draft link once, only in the update that finishes a live session, and the setup link never after the insert', async () => {
      const repo = await repoFor(a);
      const draft = (await admin.query<{ id: string }>(`INSERT INTO project_drafts (account_id, repo_id, source, version) VALUES ($1, $2, 'interview', 1) RETURNING id`, [a.accountId, repo])).rows[0]!.id;
      const live = await session(a, memberA, { repo });
      await expect(admin.query(`UPDATE interview_sessions SET project_draft_id = $2 WHERE id = $1`, [live, draft])).rejects.toMatchObject({ message: expect.stringContaining('draft link') });
      await expect(admin.query(`UPDATE interview_sessions SET setup_id = $2 WHERE id = $1`, [live, randomUUID()])).rejects.toMatchObject({ message: expect.stringContaining('setup link') });
      await admin.query(`UPDATE interview_sessions SET status = 'finished', finished_at = now(), project_draft_id = $2 WHERE id = $1`, [live, draft]);
      const other = (await admin.query<{ id: string }>(`INSERT INTO project_drafts (account_id, repo_id, source, version) VALUES ($1, $2, 'interview', 2) RETURNING id`, [a.accountId, repo])).rows[0]!.id;
      await expect(admin.query(`UPDATE interview_sessions SET project_draft_id = $2 WHERE id = $1`, [live, other])).rejects.toMatchObject({ message: expect.stringContaining('draft link') });
      // A finished session that has no link yet cannot take one later either.
      const done = await session(a, memberA, { repo, status: 'finished' });
      await expect(admin.query(`UPDATE interview_sessions SET project_draft_id = $2 WHERE id = $1`, [done, other])).rejects.toMatchObject({ message: expect.stringContaining('draft link') });
      // The foreign key clears the link when the draft goes (retention), and the guard lets that through.
      await admin.query('DELETE FROM project_drafts WHERE id = $1', [draft]);
      expect(await row(live)).toMatchObject({ status: 'finished', project_draft_id: null });
    });

    it('clear the setup link when the setup is deleted, and a link to another account\'s draft or setup is refused', async () => {
      const repo = await repoFor(a);
      const setup = await setupFor(a, repo);
      const s = await session(a, memberA, { repo, setup });
      await admin.query('DELETE FROM project_setups WHERE id = $1', [setup]);
      expect(await row(s)).toMatchObject({ status: 'active', setup_id: null });
      const foreignRepo = await repoFor(b);
      await expect(session(a, memberA, { repo: foreignRepo })).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
      await expect(session(a, memberA, { setup: await setupFor(b, foreignRepo) })).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
    });
  });
});

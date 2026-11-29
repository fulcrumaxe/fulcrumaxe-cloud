import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import {
  FinishIncompleteError,
  InterviewValidationError,
  NotFoundError,
  SessionNotActiveError,
  StaleRevError,
  abandonSession,
  answerQuestion,
  answersForRender,
  finishSession,
  getSession,
  renderPrd,
  startSession,
  type FinishCtx,
} from '../src/index.js';
import { lookup, synthetic } from './fixtures/syntheticManifest.js';

describe('interview finish [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let A: SeedRefs;
  let B: SeedRefs;
  let memberA: string;
  let repoA: string;

  const ctx = (acct: SeedRefs, userId: string): FinishCtx => ({ pool: appPool, principal: { accountId: acct.accountId, userId }, manifests: lookup });
  const user = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };
  const drafts = async (acct: SeedRefs) => (await admin.query('SELECT id, source, prd_md, roadmap FROM project_drafts WHERE account_id = $1 ORDER BY version', [acct.accountId])).rows;
  const wipe = async () => {
    await admin.query('DELETE FROM interview_sessions WHERE account_id = ANY($1)', [[A.accountId, B.accountId]]);
    await admin.query('DELETE FROM project_drafts WHERE account_id = ANY($1)', [[A.accountId, B.accountId]]);
  };
  /** A session with the three questions of the two required sections answered. */
  const ready = async (acct: SeedRefs, userId: string, repoId: string | null = repoA) => {
    let s = await startSession(ctx(acct, userId), { manifestId: 'prd', manifestVersion: '1', repoId });
    for (const [sectionId, questionId] of [['alpha', 'alpha_one'], ['beta', 'beta_one']] as const) {
      s = await answerQuestion(ctx(acct, userId), { sessionId: s.id, rev: s.rev, sectionId, questionId, text: `Answer for ${questionId}` });
    }
    return s;
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!, { max: 10 } as never);
    A = await seedAccount(admin, randomUUID());
    B = await seedAccount(admin, randomUUID());
    memberA = await user(A, 'member');
    repoA = A.repoId;
    // These tests start sessions as plain members, so the members' switch (off by default, 1128) is on for their accounts.
    await admin.query(`INSERT INTO account_interview_settings (account_id, members_may_start, updated_by) SELECT id, true, gen_random_uuid() FROM accounts WHERE id = ANY($1)`, [[A.accountId, B.accountId]]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('refuses a finish until every required section has an answer, and stores nothing', async () => {
    await wipe();
    let s = await startSession(ctx(A, memberA), { manifestId: 'prd', manifestVersion: '1', repoId: repoA });
    s = await answerQuestion(ctx(A, memberA), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_two', text: 'only one section' });
    const err = await finishSession(ctx(A, memberA), { sessionId: s.id, rev: s.rev }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FinishIncompleteError);
    expect(err).toMatchObject({ code: 'finish_incomplete', sections: ['beta'] });
    expect(await drafts(A)).toEqual([]);
    expect((await getSession(ctx(A, memberA), s.id)).status).toBe('active');
  });

  it('makes one interview draft from the rendered PRD, with the one seed row, and finishes the session with its id', async () => {
    await wipe();
    const s = await ready(A, memberA);
    const { session, draftId } = await finishSession(ctx(A, memberA), { sessionId: s.id, rev: s.rev });
    const [d, ...rest] = await drafts(A);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ id: draftId, source: 'interview', prd_md: renderPrd(synthetic, answersForRender(synthetic, s.answers)) });
    expect(d.roadmap).toEqual([{ row_key: 'FIRST', title: 'Plan and build the first version from docs/PRD.md', summary: '', size: 'L', depends_on: [], keep: true }]);
    expect(session).toMatchObject({ status: 'finished', projectDraftId: draftId, repoId: repoA });
    expect(session.finishedAt).not.toBeNull();
  });

  it('answers a repeat finish with the first draft and makes no other, also from two requests at once', async () => {
    await wipe();
    const s = await ready(A, memberA);
    const [x, y] = await Promise.all([finishSession(ctx(A, memberA), { sessionId: s.id, rev: s.rev }), finishSession(ctx(A, memberA), { sessionId: s.id, rev: s.rev })]);
    expect(y.draftId).toBe(x.draftId);
    expect((await finishSession(ctx(A, memberA), { sessionId: s.id, rev: 99 })).draftId).toBe(x.draftId);
    expect(await drafts(A)).toHaveLength(1);
  });

  it('refuses a stale rev, another member\'s session, another account\'s, an abandoned one and one with no repo', async () => {
    await wipe();
    const s = await ready(A, memberA);
    await expect(finishSession(ctx(A, memberA), { sessionId: s.id, rev: s.rev - 1 })).rejects.toBeInstanceOf(StaleRevError);
    await expect(finishSession(ctx(A, A.userId), { sessionId: s.id, rev: s.rev })).rejects.toBeInstanceOf(NotFoundError);
    await expect(finishSession(ctx(B, B.userId), { sessionId: s.id, rev: s.rev })).rejects.toBeInstanceOf(NotFoundError);
    const gone = await ready(A, memberA);
    await abandonSession(ctx(A, memberA), { sessionId: gone.id, rev: gone.rev });
    await expect(finishSession(ctx(A, memberA), { sessionId: gone.id, rev: gone.rev })).rejects.toBeInstanceOf(SessionNotActiveError);
    await wipe();
    const bare = await ready(A, memberA, null);
    await expect(finishSession(ctx(A, memberA), { sessionId: bare.id, rev: bare.rev })).rejects.toBeInstanceOf(InterviewValidationError);
    expect(await drafts(A)).toEqual([]);
    expect(await drafts(B)).toEqual([]);
  });

  it('a second repo of the same account is not touched, and the draft names the session\'s own repo', async () => {
    await wipe();
    const other = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, 4242, 'team')`, [other, A.accountId, A.installationId]);
    const s = await ready(A, memberA, other);
    await finishSession(ctx(A, memberA), { sessionId: s.id, rev: s.rev });
    expect((await admin.query('SELECT repo_id FROM project_drafts WHERE account_id = $1', [A.accountId])).rows).toEqual([{ repo_id: other }]);
    expect((await admin.query('SELECT 1 FROM project_drafts WHERE repo_id = $1', [repoA])).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM project_drafts WHERE account_id = $1', [B.accountId])).rowCount).toBe(0);
  });
});

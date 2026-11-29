import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import {
  InterviewMembersDisabledError,
  InterviewValidationError,
  NotFoundError,
  abandonSession,
  answerQuestion,
  clearAnswer,
  currentQuestion,
  getMembersMayStart,
  getSession,
  listSessions,
  markNotSure,
  setMembersMayStart,
  skipQuestion,
  startSession,
  type FinishCtx,
} from '../src/index.js';
import { lookup } from './fixtures/syntheticManifest.js';

describe('interview current question and members switch [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let A: SeedRefs;
  let admA: string;
  let memA: string;
  let memA2: string;

  const ctx = (acct: SeedRefs, userId: string, manifests: FinishCtx['manifests'] = lookup): FinishCtx => ({ pool: appPool, principal: { accountId: acct.accountId, userId }, manifests });
  const user = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!, { max: 10 } as never);
    A = await seedAccount(admin, randomUUID());
    admA = await user(A, 'admin');
    memA = await user(A, 'member');
    memA2 = await user(A, 'member');
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('walks the template in order, counting an answer, a skip and a not-sure as handled, and a clear as unhandled again', async () => {
    let s = await startSession(ctx(A, A.userId), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId });
    const q = async () => (await currentQuestion(ctx(A, A.userId), s.id)).question;
    expect(await q()).toMatchObject({ questionId: 'alpha_one', position: 1, total: 4, heading: 'Alpha heading', required: true, prompt: 'First alpha prompt?', maxBytes: 4096 });
    s = await answerQuestion(ctx(A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_one', text: 'one' });
    s = await skipQuestion(ctx(A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_two' });
    expect(await q()).toMatchObject({ questionId: 'beta_one', position: 3 });
    expect((await currentQuestion(ctx(A, A.userId), s.id)).finishReady).toBe(false);
    s = await markNotSure(ctx(A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'beta', questionId: 'beta_one' });
    expect(await q()).toMatchObject({ questionId: 'gamma_one', position: 4 });
    s = await clearAnswer(ctx(A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_two' });
    expect(await q()).toMatchObject({ questionId: 'alpha_two', position: 2 });
    s = await abandonSession(ctx(A, A.userId), { sessionId: s.id, rev: s.rev });
    expect(await currentQuestion(ctx(A, A.userId), s.id)).toMatchObject({ status: 'abandoned', question: null });
  });

  it('carries the why text and the required sections left, and re-opens a question of the own session by id', async () => {
    let s = await startSession(ctx(A, A.userId), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId });
    const q = (reopen?: string) => currentQuestion(ctx(A, A.userId), s.id, reopen);
    expect(await q()).toMatchObject({ unansweredRequired: ['alpha', 'beta'], question: { why: 'Alpha one is asked so the plan has a goal.' } });
    s = await answerQuestion(ctx(A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_one', text: 'one' });
    expect((await q()).unansweredRequired).toEqual(['beta']);
    s = await skipQuestion(ctx(A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'beta', questionId: 'beta_one' });
    expect(await q()).toMatchObject({ unansweredRequired: ['beta'], question: { questionId: 'alpha_two', why: null } });
    s = await clearAnswer(ctx(A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_one' });
    expect((await q()).unansweredRequired).toEqual(['alpha', 'beta']);
    expect((await q('beta_one')).question).toMatchObject({ questionId: 'beta_one', position: 3 });
    await expect(q('nope')).rejects.toMatchObject({ code: 'unknown_question' });
    s = await abandonSession(ctx(A, A.userId), { sessionId: s.id, rev: s.rev });
    expect((await q('beta_one')).question).toBeNull();
  });

  it('serves a session to its own person only: another member, an admin and another account all get not found, with no question', async () => {
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId });
    for (const who of [A.userId, memA, memA2]) await expect(currentQuestion(ctx(A, who), s.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(currentQuestion(ctx(A, admA), s.id)).resolves.toMatchObject({ question: { questionId: 'alpha_one' } });
    const B = await seedAccount(admin, randomUUID());
    await expect(currentQuestion(ctx(B, B.userId), s.id)).rejects.toBeInstanceOf(NotFoundError);
    // Naming a question changes none of this.
    for (const who of [A.userId, memA, memA2]) await expect(currentQuestion(ctx(A, who), s.id, 'alpha_one')).rejects.toBeInstanceOf(NotFoundError);
    await expect(currentQuestion(ctx(B, B.userId), s.id, 'alpha_one')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('names the account itself on every read: through the RLS-bypassing admin pool with a foreign account id it still finds nothing', async () => {
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId });
    const B = await seedAccount(admin, randomUUID());
    const foreign: FinishCtx = { pool: adminPool, principal: { accountId: B.accountId, userId: admA }, manifests: lookup };
    await expect(currentQuestion(foreign, s.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getSession(foreign, s.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await listSessions(foreign, { scope: 'visible' })).map((r) => r.id)).toEqual([]);
    // The same pool with the right account does see it, so the empty answers above are the predicate and not the pool.
    await expect(currentQuestion({ ...foreign, principal: { accountId: A.accountId, userId: admA } }, s.id)).resolves.toMatchObject({ sessionId: s.id });
  });

  it('refuses a session whose pinned template this deployment no longer has', async () => {
    const s = await startSession(ctx(A, A.userId), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId });
    await expect(currentQuestion(ctx(A, A.userId, () => undefined), s.id)).rejects.toMatchObject({ code: 'unknown_manifest' } satisfies Partial<InterviewValidationError>);
  });

  it('reads and moves the switch, and a member is refused to start until it is on', async () => {
    expect(await getMembersMayStart(ctx(A, memA))).toBe(false);
    await expect(startSession(ctx(A, memA), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId })).rejects.toBeInstanceOf(InterviewMembersDisabledError);
    await expect(setMembersMayStart(ctx(A, memA), true)).rejects.toMatchObject({ message: expect.stringContaining('owner or admin') });
    expect(await setMembersMayStart(ctx(A, admA), true)).toEqual({ previous: false, changed: true });
    expect((await startSession(ctx(A, memA), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId })).createdBy).toBe(memA);
    await setMembersMayStart(ctx(A, A.userId), false);
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { InterviewValidationError, NotFoundError, answerQuestion, renderedPrd, startSession, type FinishCtx } from '../src/index.js';
import { lookup } from './fixtures/syntheticManifest.js';

describe('interview rendered document [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let A: SeedRefs;
  let B: SeedRefs;
  let other: string;
  let sid: string;

  const ctx = (pool: Pool, acct: SeedRefs, userId: string, manifests: FinishCtx['manifests'] = lookup): FinishCtx => ({ pool, principal: { accountId: acct.accountId, userId }, manifests });

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!, { max: 10 } as never);
    A = await seedAccount(admin, randomUUID());
    B = await seedAccount(admin, randomUUID());
    other = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [other, `${other}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [A.accountId, other, 'member']);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('renders the answers with the one renderer, titled by the manifest, and lists the required sections left', async () => {
    let s = await startSession(ctx(appPool, A, A.userId), { manifestId: 'prd', manifestVersion: '1', repoId: A.repoId });
    sid = s.id;
    const fresh = await renderedPrd(ctx(appPool, A, A.userId), s.id);
    expect(fresh).toMatchObject({ title: 'Product requirements', unansweredRequired: ['alpha', 'beta'], finishReady: false, status: 'active' });
    expect(fresh.markdown).toBe('## Alpha heading\n\n_Not answered._\n\n## Beta heading\n\n_Not answered._\n\n## Gamma heading\n\n_Not answered._\n');
    s = await answerQuestion(ctx(appPool, A, A.userId), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_one', text: 'One' });
    const after = await renderedPrd(ctx(appPool, A, A.userId), s.id);
    expect(after.rev).toBe(2);
    expect(after.unansweredRequired).toEqual(['beta']);
    expect(after.markdown).toContain('**First alpha prompt?**\n\nOne');
  });

  it('names the first heading when the template has no title, and refuses a template the deploy no longer has', async () => {
    const id = sid;
    const bare: FinishCtx['manifests'] = (i, v) => {
      const m = lookup(i, v);
      return m && { ...m, title: undefined };
    };
    expect((await renderedPrd(ctx(appPool, A, A.userId, bare), id)).title).toBe('Alpha heading');
    await expect(renderedPrd(ctx(appPool, A, A.userId, () => undefined), id)).rejects.toBeInstanceOf(InterviewValidationError);
  });

  it('reads only the caller\'s own session in the caller\'s own account, even with row security out of the way', async () => {
    const id = sid;
    // The admin pool bypasses row security, so these two refusals are the service's own predicates: created_by, and account_id.
    await expect(renderedPrd(ctx(adminPool, A, other), id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(renderedPrd(ctx(adminPool, B, A.userId), id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await renderedPrd(ctx(adminPool, A, A.userId), id)).sessionId).toBe(id);
    // And with row security on: another member, another account.
    await expect(renderedPrd(ctx(appPool, A, other), id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(renderedPrd(ctx(appPool, B, B.userId), id)).rejects.toBeInstanceOf(NotFoundError);
  });
});

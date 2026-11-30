import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { InterviewValidationError, NotFoundError, SessionNotActiveError, abandonSession, acceptSuggestion, buildPrompt, getSession, inferRepoSignals, startSession, type RepoAccess, type SignalsCtx } from '../src/index.js';
import { synthetic, lookup } from './fixtures/syntheticManifest.js';
import { HOSTILE, TS_REPO, fakeReader } from './repoSignals.support.js';

const targets = { facts: { sectionId: 'alpha', questionId: 'alpha_one' }, readme: { sectionId: 'alpha', questionId: 'alpha_two' } };

describe('repo signals for a session [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let A: SeedRefs;
  let B: SeedRefs;
  let admA: string;
  let memA: string;
  let readOnlyRepo: string;
  let secondRepo: string;
  const opened: RepoAccess[] = [];

  const ctx = (acct: SeedRefs, userId: string, pool: Pool = appPool): SignalsCtx => ({
    pool,
    principal: { accountId: acct.accountId, userId },
    manifests: lookup,
    openReader: async (a) => (opened.push(a), fakeReader(TS_REPO)),
  });
  const user = async (acct: SeedRefs, role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, id, role]);
    return id;
  };
  // A repository on its own installation, of the given App kind, named for the test.
  const addRepo = async (acct: SeedRefs, appKind: string, owner: string, name: string): Promise<string> => {
    const inst = randomUUID();
    const repo = randomUUID();
    await admin.query('INSERT INTO installations (id, account_id, gh_installation_id, app_kind) VALUES ($1, $2, $3, $4)', [inst, acct.accountId, Math.floor(Math.random() * 1e9) + 1e9, appKind]);
    await admin.query('INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, $5, $6, $7)', [repo, acct.accountId, inst, Math.floor(Math.random() * 1e9) + 1e9, 'test', owner, name]);
    return repo;
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!, { max: 10 } as never);
    A = await seedAccount(admin, randomUUID());
    B = await seedAccount(admin, randomUUID());
    admA = await user(A, 'admin');
    memA = await user(A, 'member');
    // Inserted in this order so that an unfiltered lookup returns the OTHER repository first.
    secondRepo = await addRepo(A, 'team_readonly', 'other-org', 'other-repo');
    readOnlyRepo = await addRepo(A, 'team_readonly', 'fictional-org', 'candle-shop');
  });
  // Sessions are bounded per account; each test starts from none live.
  afterEach(async () => {
    await admin.query("UPDATE interview_sessions SET status = 'abandoned' WHERE account_id = $1 AND status = 'active'", [A.accountId]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('on the read-only App: opens one preview_read client for the session\'s own repository, never the same account\'s other one', async () => {
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId: readOnlyRepo });
    opened.length = 0;
    const r = await inferRepoSignals(ctx(A, admA), { sessionId: s.id, targets });
    expect(r).toMatchObject({ kind: 'inferred', facts: { language: 'typescript' } });
    expect(opened).toEqual([{ owner: 'fictional-org', name: 'candle-shop', appKind: 'team_readonly', purpose: 'preview_read' }]);
    expect(JSON.stringify(opened)).not.toContain('other-org');
  });

  it('with only the write App (or the site-kit App): no client is opened and no read is made, and the note is one line', async () => {
    for (const kind of ['team', 'sitekit']) {
      const repoId = await addRepo(A, kind, 'fictional-org', `write-${kind}`);
      const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId });
      opened.length = 0;
      const r = await inferRepoSignals(ctx(A, admA), { sessionId: s.id, targets });
      expect(r).toEqual({ kind: 'skipped', reason: 'write_app_only', note: 'This repository is connected with write access only, so we skip suggestions from it.' });
      expect(opened).toEqual([]);
      expect((r as { note: string }).note).not.toContain('\n');
      await abandonSession(ctx(A, admA), { sessionId: s.id, rev: (await getSession(ctx(A, admA), s.id)).rev });
    }
  });

  it('after the read-only App is uninstalled the note says the repository is not connected, not that it has write access only', async () => {
    const repoId = await addRepo(A, 'team_readonly', 'fictional-org', 'was-readonly');
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId });
    // Uninstalling deletes the installation row; the repository keeps its row with installation_id set to NULL.
    await admin.query('DELETE FROM installations WHERE id = (SELECT installation_id FROM repos WHERE id = $1)', [repoId]);
    expect((await admin.query('SELECT installation_id FROM repos WHERE id = $1', [repoId])).rows[0].installation_id).toBeNull();
    opened.length = 0;
    const r = await inferRepoSignals(ctx(A, admA), { sessionId: s.id, targets });
    expect(r).toEqual({ kind: 'skipped', reason: 'not_connected', note: 'This repository is no longer connected, so there are no suggestions from it.' });
    expect((r as { note: string }).note).not.toMatch(/write access/);
    expect(opened).toEqual([]);
    await abandonSession(ctx(A, admA), { sessionId: s.id, rev: (await getSession(ctx(A, admA), s.id)).rev });
  });

  it('a session with no repository is skipped; a finished or abandoned one is refused', async () => {
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1' });
    expect(await inferRepoSignals(ctx(A, admA), { sessionId: s.id })).toMatchObject({ kind: 'skipped', reason: 'no_repo' });
    await abandonSession(ctx(A, admA), { sessionId: s.id, rev: s.rev });
    await expect(inferRepoSignals(ctx(A, admA), { sessionId: s.id })).rejects.toBeInstanceOf(SessionNotActiveError);
  });

  it('serves the person who started it only: another member and another account get not found, and nothing is opened', async () => {
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId: secondRepo });
    opened.length = 0;
    for (const c of [ctx(A, memA), ctx(B, B.userId)]) await expect(inferRepoSignals(c, { sessionId: s.id })).rejects.toBeInstanceOf(NotFoundError);
    // Through the RLS-bypassing pool with a foreign account id the query itself must still find nothing.
    await expect(inferRepoSignals(ctx(B, B.userId, adminPool), { sessionId: s.id })).rejects.toBeInstanceOf(NotFoundError);
    await expect(inferRepoSignals(ctx(A, memA, adminPool), { sessionId: s.id })).rejects.toBeInstanceOf(NotFoundError);
    expect(opened).toEqual([]);
  });

  it('refuses a malformed suggestion id before any repository read: an unknown kind, a wrong length, non-hex or extra text open nothing', async () => {
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId: readOnlyRepo });
    opened.length = 0;
    const good = 'a'.repeat(32);
    for (const id of ['', 'zzz', 'other:' + good, 'facts', 'facts:', 'facts:' + good.slice(1), 'facts:' + good + 'a', 'readme:' + 'g'.repeat(32), 'FACTS:' + good, 'facts:' + good + ':x', 'facts:' + good + '\n']) {
      await expect(acceptSuggestion(ctx(A, admA), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_two', suggestionId: id }), id).rejects.toMatchObject({ code: 'unknown_suggestion' });
    }
    expect(opened).toEqual([]);
    // A well-formed id that matches nothing still reads, then refuses, and writes nothing.
    await expect(acceptSuggestion(ctx(A, admA), { sessionId: s.id, rev: s.rev, sectionId: 'alpha', questionId: 'alpha_two', suggestionId: 'facts:' + good })).rejects.toBeInstanceOf(InterviewValidationError);
    expect(opened).toHaveLength(1);
    expect((await getSession(ctx(A, admA), s.id)).answers).toEqual({});
  });

  it('an accepted suggestion is the person\'s answer, recorded as from the repository, and fenced like any answer in a prompt', async () => {
    const s = await startSession(ctx(A, admA), { manifestId: 'prd', manifestVersion: '1', repoId: readOnlyRepo });
    const r = await inferRepoSignals(ctx(A, admA), { sessionId: s.id, targets });
    if (r.kind !== 'inferred') throw new Error('expected inference');
    // Nothing was written by reading.
    expect((await getSession(ctx(A, admA), s.id)).answers).toEqual({});
    const readme = r.suggestions.find((x) => x.kind === 'readme')!;
    const after = await acceptSuggestion(ctx(A, admA), { sessionId: s.id, rev: s.rev, sectionId: readme.sectionId, questionId: readme.questionId, suggestionId: readme.id });
    expect(after.answers.alpha!.alpha_two).toMatchObject({ status: 'answered', source: 'repo_signal' });
    const entries = Object.entries(after.answers.alpha!).map(([questionId, e]) => ({ questionId, text: e.text! }));
    const body = buildPrompt(synthetic, 'alpha', entries, r.facts)!.messages[0].content;
    expect(body).toContain('LEAKMARK-7731');
    expect(body.match(/<<END UNTRUSTED>>/g)).toHaveLength(1);
    expect(body).toContain('(neutralized)');
    expect(HOSTILE).toContain('LEAKMARK');
  });
});

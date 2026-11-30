import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { synthetic } from '../../interview/test/fixtures/syntheticManifest.js';

interface Who {
  accountId: string;
  userId: string;
}
interface Body {
  error?: { code: string; message: string };
  details?: { path: string; code: string }[];
  data?: Record<string, unknown>;
  [k: string]: unknown;
}

/** D#291 PI-5b: the interview session routes through the real dispatcher against real Postgres, with the template bundle in a temp file. */
describe('interview session routes [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let dir: string;
  let A: SeedRefs;
  let B: SeedRefs;
  let adminA: Who;
  let m1: Who;
  let m2: Who;
  const owner = (acct: SeedRefs): Who => ({ accountId: acct.accountId, userId: acct.userId });

  const member = async (acct: SeedRefs, role: 'member' | 'admin'): Promise<Who> => {
    const userId = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, `${userId}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [acct.accountId, userId, role]);
    return { accountId: acct.accountId, userId };
  };
  const repoFor = async (acct: SeedRefs): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, 'team')`, [id, acct.accountId, acct.installationId, Math.floor(Math.random() * 1e9) + 10]);
    return id;
  };
  const setupFor = async (acct: SeedRefs, repoId: string): Promise<string> =>
    (await admin.query<{ id: string }>(`INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'new', 'plan', $3) RETURNING id`, [acct.accountId, repoId, acct.userId])).rows[0]!.id;

  async function call(who: Who | string | null, method: string, p: string, body?: unknown): Promise<{ status: number; json: Body }> {
    const h = new Headers();
    if (typeof who === 'string') h.set('authorization', `Bearer ${who}`);
    else if (who) h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who)}`);
    if (body !== undefined) h.set('content-type', 'application/json');
    const res = await handleApiRequest(new Request(`http://localhost/api/v1${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appPool, opsPool, ROUTES);
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Body };
  }
  const start = (who: Who, repo: string, extra: Record<string, unknown> = {}) => call(who, 'POST', '/interview-sessions', { manifest_id: 'prd', manifest_version: '1', repo_id: repo, ...extra });
  const write = (who: Who, id: string, slug: string, rev: number, q: string, text?: string) =>
    call(who, 'POST', `/interview-sessions/${id}/${slug}`, { rev, section_id: q.split('/')[0], question_id: q.split('/')[1], ...(text === undefined ? {} : { text }) });
  const audits = async (acct: SeedRefs) => (await admin.query(`SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'interview.members_may_start_changed' ORDER BY created_at`, [acct.accountId])).rows;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
    dir = mkdtempSync(path.join(tmpdir(), 'fx-interview-routes-'));
    writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify([synthetic]));
    process.env.FX_INTERVIEW_MANIFESTS_FILE = path.join(dir, 'bundle.json');
    A = await seedAccount(admin, randomUUID());
    B = await seedAccount(admin, randomUUID());
    adminA = await member(A, 'admin');
    m1 = await member(A, 'member');
    m2 = await member(A, 'member');
  });
  afterAll(async () => {
    delete process.env.FX_INTERVIEW_MANIFESTS_FILE;
    delete process.env.FX_SESSION_SECRET;
    rmSync(dir, { recursive: true, force: true });
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  it('answers 401 with no credential, and 403 to a token of any scope on every route', async () => {
    const id = randomUUID();
    const plaintext = generateToken();
    await insertApiToken(appPool, { accountId: A.accountId, createdBy: A.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read', 'work_items:write'], expiresAt: new Date(Date.now() + 86_400_000) });
    const calls: [string, string, unknown?][] = [
      ['GET', '/interview-manifests'],
      ['GET', '/interview-sessions'],
      ['POST', '/interview-sessions', { manifest_id: 'prd', manifest_version: '1', repo_id: A.repoId }],
      ['GET', `/interview-sessions/${id}`],
      ['GET', `/interview-sessions/${id}/question`],
      ['GET', `/interview-sessions/${id}/prd`],
      ['POST', `/interview-sessions/${id}/answer`, { rev: 1, section_id: 'alpha', question_id: 'alpha_one', text: 'x' }],
      ['POST', `/interview-sessions/${id}/finish`, { rev: 1 }],
      ['POST', `/interview-sessions/${id}/abandon`, { rev: 1 }],
      ['GET', '/interview-settings'],
      ['PUT', '/interview-settings', { members_may_start: true }],
    ];
    for (const [method, p, body] of calls) {
      expect((await call(null, method, p, body)).status, `${method} ${p} unauthenticated`).toBe(401);
      const t = await call(plaintext, method, p, body);
      expect(t.status, `${method} ${p} token`).toBe(403);
    }
  });

  it('keeps the members switch off by default, lets only an owner or admin move it, and audits a real change once', async () => {
    const repo = await repoFor(A);
    expect((await call(m1, 'GET', '/interview-settings')).json).toEqual({ members_may_start: false, can_change: false });
    const blocked = await start(m1, repo);
    expect([blocked.status, blocked.json.error?.code]).toEqual([403, 'interview_members_disabled']);
    expect((await start(adminA, repo)).status).toBe(201);
    expect((await call(m1, 'PUT', '/interview-settings', { members_may_start: true })).status).toBe(403);
    expect((await call(adminA, 'PUT', '/interview-settings', { members_may_start: true })).json).toEqual({ members_may_start: true, can_change: true });
    // Setting the value it already has changes nothing and writes no second audit row.
    await call(owner(A), 'PUT', '/interview-settings', { members_may_start: true });
    expect(await audits(A)).toEqual([{ payload: { previous: false, members_may_start: true } }]);
    expect((await call(m1, 'GET', '/interview-settings')).json.members_may_start).toBe(true);
    expect((await start(m1, repo)).status).toBe(201);
    // Another account's switch is its own.
    expect((await call(owner(B), 'GET', '/interview-settings')).json.members_may_start).toBe(false);
    await call(owner(A), 'PUT', '/interview-settings', { members_may_start: false });
    expect((await start(m2, repo)).json.error?.code).toBe('interview_members_disabled');
    expect((await audits(A)).map((r) => r.payload.members_may_start)).toEqual([true, false]);
    await call(owner(A), 'PUT', '/interview-settings', { members_may_start: true });
  });

  it('writes setup_id only for a setup of this account and this repo', async () => {
    const repo = await repoFor(A);
    const other = await repoFor(A);
    const setup = await setupFor(A, repo);
    const ok = await start(adminA, repo, { setup_id: setup });
    expect([ok.status, ok.json.setup_id]).toEqual([201, setup]);
    expect((await start(adminA, other, { setup_id: setup })).status).toBe(404);
    const foreignRepo = await repoFor(B);
    const foreign = await setupFor(B, foreignRepo);
    expect((await start(adminA, repo, { setup_id: foreign })).status).toBe(404);
    expect((await start(adminA, foreignRepo, { setup_id: foreign })).status).toBe(404);
    expect((await start(adminA, foreignRepo)).status).toBe(404);
    expect((await call(adminA, 'POST', '/interview-sessions', { manifest_id: 'prd', manifest_version: '1' })).status).toBe(422);
  });

  it('a setup-linked interview: members are refused, a second live one answers the first, and finish after the setup moved on answers 409 and keeps the session open', async () => {
    const repo = await repoFor(A);
    const setup = await setupFor(A, repo);
    const denied = await start(m1, repo, { setup_id: setup });
    expect([denied.status, denied.json.error?.code]).toEqual([403, 'interview_setup_forbidden']);
    const first = await start(adminA, repo, { setup_id: setup });
    expect(first.status).toBe(201);
    const second = await start(adminA, repo, { setup_id: setup });
    expect([second.status, second.json.error?.code, second.json.data]).toEqual([409, 'interview_exists', { session_id: first.json.id }]);
    let s = first.json as { id: string; rev: number };
    s = (await write(adminA, s.id, 'answer', s.rev, 'alpha/alpha_one', 'Alpha one')).json as typeof s;
    s = (await write(adminA, s.id, 'answer', s.rev, 'beta/beta_one', 'Beta one')).json as typeof s;
    await admin.query(`UPDATE project_setups SET phase = 'install' WHERE id = $1`, [setup]);
    const moved = await call(adminA, 'POST', `/interview-sessions/${s.id}/finish`, { rev: s.rev });
    expect([moved.status, moved.json.error?.code, moved.json.error?.message]).toEqual([409, 'setup_moved', "This project has already moved past the plan step, so the interview can't replace its plan."]);
    expect((await call(adminA, 'GET', `/interview-sessions/${s.id}/prd`)).status).toBe(200);
    expect((await admin.query('SELECT status, rev FROM interview_sessions WHERE id = $1', [s.id])).rows[0]).toEqual({ status: 'active', rev: s.rev });
    await admin.query(`UPDATE project_setups SET phase = 'survey' WHERE id = $1`, [setup]);
    const done = await call(adminA, 'POST', `/interview-sessions/${s.id}/finish`, { rev: s.rev });
    expect(done.status).toBe(200);
    expect((await admin.query('SELECT phase FROM project_setups WHERE id = $1', [setup])).rows[0].phase).toBe('plan');
  });

  it('serves the current question to the session owner alone, and the session reads carry none of the template text', async () => {
    const repo = await repoFor(A);
    const s = (await start(m1, repo)).json as { id: string; rev: number };
    const q1 = await call(m1, 'GET', `/interview-sessions/${s.id}/question`);
    expect(q1.json).toMatchObject({ rev: 1, finish_ready: false, question: { section_id: 'alpha', question_id: 'alpha_one', prompt: 'First alpha prompt?', heading: 'Alpha heading', position: 1, total: 4 } });
    // Another member, an admin of the same account who may read the session, and another account: no question.
    for (const who of [m2, adminA, owner(A), owner(B)]) expect((await call(who, 'GET', `/interview-sessions/${s.id}/question`)).status).toBe(404);
    expect((await call(adminA, 'GET', `/interview-sessions/${s.id}`)).status).toBe(200);
    expect((await call(m2, 'GET', `/interview-sessions/${s.id}`)).status).toBe(404);
    expect((await call(owner(B), 'GET', `/interview-sessions/${s.id}`)).status).toBe(404);
    const reads = JSON.stringify([(await call(m1, 'GET', `/interview-sessions/${s.id}`)).json, (await call(m1, 'GET', '/interview-sessions')).json]);
    for (const word of ['Alpha heading', 'First alpha prompt', 'Beta prompt']) expect(reads).not.toContain(word);
    const a1 = await write(m1, s.id, 'answer', 1, 'alpha/alpha_one', 'Mine');
    expect(a1.status).toBe(200);
    expect((await call(m1, 'GET', `/interview-sessions/${s.id}/question`)).json).toMatchObject({ rev: 2, question: { question_id: 'alpha_two', position: 2 } });
    // Without the bundle the read says so in plain words, and the rest of the interview still answers.
    const saved = process.env.FX_INTERVIEW_MANIFESTS_FILE;
    delete process.env.FX_INTERVIEW_MANIFESTS_FILE;
    try {
      const gone = await call(m1, 'GET', `/interview-sessions/${s.id}/question`);
      expect([gone.status, gone.json.error?.code]).toEqual([503, 'interview_unconfigured']);
      expect((await call(m1, 'GET', `/interview-sessions/${s.id}`)).status).toBe(200);
    } finally {
      process.env.FX_INTERVIEW_MANIFESTS_FILE = saved;
    }
  });

  it('serves the rendered document to the session owner alone, for a live and a finished interview, and never the raw template', async () => {
    const repo = await repoFor(A);
    let s = (await start(m1, repo)).json as { id: string; rev: number };
    const prd = (who: Who | string | null = m1) => call(who, 'GET', `/interview-sessions/${s.id}/prd`);
    const fresh = await prd();
    expect(fresh.status).toBe(200);
    expect(fresh.json).toMatchObject({
      session_id: s.id,
      rev: 1,
      status: 'active',
      title: 'Product requirements',
      unanswered_required: ['alpha', 'beta'],
      finish_ready: false,
      markdown: '## Alpha heading\n\n_Not answered._\n\n## Beta heading\n\n_Not answered._\n\n## Gamma heading\n\n_Not answered._\n',
    });
    // A fresh interview sends no prompt and no why text, only the outline of headings and ids.
    for (const word of ['First alpha prompt', 'Second alpha prompt', 'Beta prompt', 'Gamma prompt', 'Alpha one is asked', 'Beta explains']) expect(JSON.stringify(fresh.json)).not.toContain(word);
    expect((fresh.json as { sections: unknown }).sections).toEqual([
      { section_id: 'alpha', heading: 'Alpha heading', required: true, question_ids: ['alpha_one', 'alpha_two'] },
      { section_id: 'beta', heading: 'Beta heading', required: true, question_ids: ['beta_one'] },
      { section_id: 'gamma', heading: 'Gamma heading', required: false, question_ids: ['gamma_one'] },
    ]);
    s = (await write(m1, s.id, 'answer', 1, 'alpha/alpha_one', 'Mine kept')).json as typeof s;
    s = (await write(m1, s.id, 'not-sure', s.rev, 'beta/beta_one')).json as typeof s;
    const part = (await prd()).json as { markdown: string; unanswered_required: string[]; rev: number };
    expect([part.rev, part.unanswered_required]).toEqual([3, ['beta']]);
    expect(part.markdown).toContain('**First alpha prompt?**');
    expect(part.markdown).toContain('## Open questions');
    // The document is the finish's own: after Finish the same read answers the same markdown, and the status says finished.
    s = (await write(m1, s.id, 'clear', s.rev, 'beta/beta_one')).json as typeof s;
    s = (await write(m1, s.id, 'answer', s.rev, 'beta/beta_one', 'Beta one')).json as typeof s;
    const live = (await prd()).json as { markdown: string; finish_ready: boolean };
    expect(live.finish_ready).toBe(true);
    expect((await call(m1, 'POST', `/interview-sessions/${s.id}/finish`, { rev: s.rev })).status).toBe(200);
    const done = (await prd()).json as { markdown: string; status: string; finish_ready: boolean };
    expect([done.status, done.finish_ready, done.markdown]).toEqual(['finished', true, live.markdown]);
    // Another member, an admin or owner of the same account, and another account all get 404, with none of the document.
    for (const who of [m2, adminA, owner(A), owner(B)]) {
      const r = await prd(who);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.json)).not.toContain('Mine kept');
    }
    expect((await call(m1, 'GET', `/interview-sessions/${randomUUID()}/prd`)).status).toBe(404);
    // Without the bundle the read says so in plain words.
    const saved = process.env.FX_INTERVIEW_MANIFESTS_FILE;
    delete process.env.FX_INTERVIEW_MANIFESTS_FILE;
    try {
      const gone = await prd();
      expect([gone.status, gone.json.error?.code]).toEqual([503, 'interview_unconfigured']);
    } finally {
      process.env.FX_INTERVIEW_MANIFESTS_FILE = saved;
    }
  });

  it('lists the interviews by name for a session, with no template text, and says so when the bundle is missing', async () => {
    const r = await call(m2, 'GET', '/interview-manifests');
    expect([r.status, r.json]).toEqual([200, { manifests: [{ id: 'prd', version: '1', title: 'Product requirements' }] }]);
    const text = JSON.stringify(r.json);
    for (const word of ['Alpha heading', 'prompt', 'First alpha', 'Alpha one is asked', 'why', 'sections']) expect(text).not.toContain(word);
    const saved = process.env.FX_INTERVIEW_MANIFESTS_FILE;
    delete process.env.FX_INTERVIEW_MANIFESTS_FILE;
    try {
      const gone = await call(m2, 'GET', '/interview-manifests');
      expect([gone.status, gone.json.error?.code]).toEqual([503, 'interview_unconfigured']);
    } finally {
      process.env.FX_INTERVIEW_MANIFESTS_FILE = saved;
    }
  });

  it('serves the why text, re-opens an earlier question of the own session only, and counts the required sections left', async () => {
    const repo = await repoFor(A);
    let s = (await start(m1, repo)).json as { id: string; rev: number };
    const q = (qs = '', who: Who = m1) => call(who, 'GET', `/interview-sessions/${s.id}/question${qs}`);
    expect((await q()).json).toMatchObject({ question: { question_id: 'alpha_one', why: 'Alpha one is asked so the plan has a goal.' }, unanswered_required: ['alpha', 'beta'] });
    s = (await write(m1, s.id, 'answer', s.rev, 'alpha/alpha_one', 'One')).json as typeof s;
    s = (await write(m1, s.id, 'skip', s.rev, 'alpha/alpha_two')).json as typeof s;
    expect((await q()).json).toMatchObject({ question: { question_id: 'beta_one', why: 'Beta explains itself.' }, unanswered_required: ['beta'] });
    s = (await write(m1, s.id, 'not-sure', s.rev, 'beta/beta_one')).json as typeof s;
    // A not-sure does not satisfy a required section, and a question with no why text says null.
    expect((await q()).json).toMatchObject({ question: { question_id: 'gamma_one', why: null }, unanswered_required: ['beta'], finish_ready: false });
    s = (await write(m1, s.id, 'clear', s.rev, 'alpha/alpha_one')).json as typeof s;
    expect((await q()).json).toMatchObject({ unanswered_required: ['alpha', 'beta'] });
    s = (await write(m1, s.id, 'answer', s.rev, 'alpha/alpha_one', 'One again')).json as typeof s;
    // Re-opening names a question the caller already handled; the current one is unchanged for a read without it.
    expect((await q('?question_id=alpha_one')).json).toMatchObject({ question: { question_id: 'alpha_one', position: 1, total: 4 }, unanswered_required: ['beta'] });
    expect((await q('?question_id=beta_one')).json).toMatchObject({ question: { question_id: 'beta_one', position: 3 } });
    const unknown = await q('?question_id=nope');
    expect([unknown.status, unknown.json.details]).toEqual([422, [{ path: 'question_id', code: 'unknown_question' }]]);
    // Same 404s as the plain read: another member, an admin and another account get no question through question_id either.
    for (const who of [m2, adminA, owner(A), owner(B)]) {
      const r = await q('?question_id=alpha_one', who);
      expect([r.status, JSON.stringify(r.json)].join(' ')).not.toContain('One again');
      expect(r.status).toBe(404);
    }
    expect((await call(m1, 'GET', `/interview-sessions/${randomUUID()}/question?question_id=alpha_one`)).status).toBe(404);
  });

  it('runs the whole flow with plain refusals: stale rev, bad text, incomplete finish, one draft, then read-only', async () => {
    const repo = await repoFor(A);
    let s = (await start(adminA, repo)).json as { id: string; rev: number };
    const stale = await write(adminA, s.id, 'answer', 7, 'alpha/alpha_one', 'x');
    expect([stale.status, stale.json.error?.code, stale.json.data]).toEqual([409, 'stale_rev', { current_rev: 1 }]);
    const empty = await write(adminA, s.id, 'answer', 1, 'alpha/alpha_one', '   ');
    expect([empty.status, empty.json.error?.message, empty.json.details]).toEqual([422, 'Write an answer first, or skip the question.', [{ path: 'text', code: 'empty_answer' }]]);
    expect((await write(adminA, s.id, 'answer', 1, 'nope/none', 'x')).json.details).toEqual([{ path: 'question_id', code: 'unknown_question' }]);
    expect((await write(adminA, s.id, 'edit', 1, 'alpha/alpha_one', 'x')).json.details).toEqual([{ path: 'question_id', code: 'not_answered' }]);
    const early = await call(adminA, 'POST', `/interview-sessions/${s.id}/finish`, { rev: 1 });
    expect([early.status, early.json.error?.code, early.json.data]).toEqual([422, 'finish_incomplete', { sections: ['alpha', 'beta'] }]);
    s = (await write(adminA, s.id, 'answer', 1, 'alpha/alpha_one', 'Alpha one')).json as typeof s;
    s = (await write(adminA, s.id, 'edit', s.rev, 'alpha/alpha_one', 'Alpha one, edited')).json as typeof s;
    s = (await write(adminA, s.id, 'skip', s.rev, 'alpha/alpha_two')).json as typeof s;
    s = (await write(adminA, s.id, 'not-sure', s.rev, 'beta/beta_one')).json as typeof s;
    expect((await call(adminA, 'POST', `/interview-sessions/${s.id}/finish`, { rev: s.rev })).json.error?.code).toBe('finish_incomplete');
    s = (await write(adminA, s.id, 'clear', s.rev, 'beta/beta_one')).json as typeof s;
    s = (await write(adminA, s.id, 'answer', s.rev, 'beta/beta_one', 'Beta one')).json as typeof s;
    const done = await call(adminA, 'POST', `/interview-sessions/${s.id}/finish`, { rev: s.rev });
    expect(done.status).toBe(200);
    const draftId = done.json.project_draft_id as string;
    expect(draftId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await call(adminA, 'POST', `/interview-sessions/${s.id}/finish`, { rev: s.rev })).json.project_draft_id).toBe(draftId);
    expect((await admin.query(`SELECT count(*)::int AS n FROM project_drafts WHERE account_id = $1 AND source = 'interview' AND id = $2`, [A.accountId, draftId])).rows[0].n).toBe(1);
    const after = await write(adminA, s.id, 'answer', s.rev, 'gamma/gamma_one', 'x');
    expect([after.status, after.json.error?.code]).toEqual([409, 'session_not_active']);
    expect((await call(adminA, 'GET', `/interview-sessions/${s.id}/question`)).json).toMatchObject({ status: 'finished', question: null });
  });

  it('abandons, lists a person\'s own interviews, and names the session bound in plain words', async () => {
    const acct = await seedAccount(admin, randomUUID());
    await admin.query('UPDATE accounts SET hosted_plan_paid = false WHERE id = $1', [acct.accountId]);
    const ow = owner(acct);
    const repo = await repoFor(acct);
    const one = (await start(ow, repo)).json as { id: string; rev: number };
    const two = (await start(ow, repo)).json as { id: string; rev: number };
    const refused = await start(ow, repo);
    expect([refused.status, refused.json.error?.code, refused.json.data]).toEqual([409, 'interview_limit', { bound: 'active_per_account' }]);
    expect(refused.json.error?.message).toContain('most interviews in progress');
    const gone = await call(ow, 'POST', `/interview-sessions/${one.id}/abandon`, { rev: one.rev });
    expect(gone.json).toMatchObject({ status: 'abandoned' });
    expect(((await call(ow, 'GET', '/interview-sessions?live=true')).json.sessions as { id: string }[]).map((r) => r.id)).toEqual([two.id]);
    expect(((await call(ow, 'GET', '/interview-sessions')).json.sessions as unknown[]).length).toBe(2);
    expect((await call(ow, 'POST', `/interview-sessions/${one.id}/abandon`, { rev: 2 })).json.error?.code).toBe('session_not_active');
  });
});

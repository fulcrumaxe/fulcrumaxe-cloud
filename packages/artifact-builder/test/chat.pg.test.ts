import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { AppCatalog } from '@fx/db/src/appCatalog.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { connect } from '@fx/model-connection';
import { ARTIFACT_MODEL, type ModelCallCtx } from '@fx/model-call';
import { fakeKekSource } from '../../model-connection/test/helpers/fakeKek.js';
import { seedAccountWithMember } from '../../model-connection/test/helpers/seed.js';
import { startVisionGateway, visionReply, type VisionGateway } from '../../model-call/test/helpers/visionGateway.js';
import { ARTIFACT_EDIT_SKILL, GOLDEN_EDIT_REQUESTS, MODEL_UNAVAILABLE_TEXT, chatTurn, editPrompt, loadCurrent, saveArtifact, undoTurn, validateArtifact } from '../src/index.js';
import { GOLDEN_PAGES, GOLDEN_REPLIES, blocks, expectOnlyRangeChanged } from './helpers/editWorld.js';

const KEY = ['vck', 'sentinel', '2'.repeat(16)].join('_');
const LIMIT = 3;

describe('chat iteration (strict local TLS gateway; no real model, no real network)', () => {
  let adminPool: Pool, admin: PoolClient, pool: Pool, opsPool: Pool, gw: VisionGateway;
  const kek = fakeKekSource();
  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    gw = await startVisionGateway([KEY]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), pool.end(), opsPool.end(), gw.close()]);
  });
  afterEach(() => {
    gw.calls = [];
    gw.replies = [];
    gw.unscripted = 0;
  });

  async function tenant(withKey = true) {
    const t = await seedAccountWithMember(admin, 'owner');
    if (withKey) await connect({ pool, platformOpsPool: opsPool, principal: t, httpClient: { validate: async () => ({ kind: 'ok' as const }) }, kek }, { provider: 'ai_gateway', key: KEY });
    const ctx: ModelCallCtx = { pool, platformOpsPool: opsPool, principal: t, kek, fetchImpl: gw.transport };
    return { ...t, ctx };
  }
  /** An artifact that already exists, saved through the generator's own save path from a golden page. */
  async function seeded(t: { accountId: string; userId: string }, id: string) {
    const check = validateArtifact(GOLDEN_PAGES[id]!, 'Golden', { version: '1.0.0' });
    if (!check.ok) throw new Error('golden page invalid');
    const saved = await saveArtifact(pool, t.accountId, t.userId, check, LIMIT);
    if (saved.kind !== 'saved') throw new Error('seed failed');
    return saved;
  }
  const versions = async (appId: string) => (await admin.query(`SELECT id, version, status, bundle_sha256 FROM app_versions WHERE app_id = $1 ORDER BY created_at, id`, [appId])).rows;

  it.each(GOLDEN_EDIT_REQUESTS)('golden edit $id: one gateway call, edits applied to the saved bytes, a new pending version, nothing else moved', async (g) => {
    const t = await tenant();
    const app = await seeded(t, g.id);
    const { search, replace } = GOLDEN_REPLIES[g.id]!;
    gw.replies.push(visionReply({ text: 'Here you go.\n\n' + blocks({ search, replace }) }));
    const out = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: g.request, name: 'Golden', limit: LIMIT });
    expect(out).toMatchObject({ kind: 'saved', appId: app.appId, version: '1.0.1', created: false, previousHtml: GOLDEN_PAGES[g.id] });
    const cur = await loadCurrent(pool, t.accountId, t.userId, app.appId);
    expect(cur).toMatchObject({ version: '1.0.1', status: 'pending' });
    expectOnlyRangeChanged(GOLDEN_PAGES[g.id]!, cur!.html, search, replace);
    // The request that left the process: the account's key, the opt-out, the editor skill, the file and the request.
    expect(gw.calls).toHaveLength(1);
    const c = gw.calls[0]!;
    expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(c.body).toMatchObject({ model: ARTIFACT_MODEL, providerOptions: { gateway: { disallowPromptTraining: true } } });
    expect(c.body!.messages).toEqual([{ role: 'system', content: ARTIFACT_EDIT_SKILL }, { role: 'user', content: editPrompt(GOLDEN_PAGES[g.id]!, g.request) }]);
    expect(c.bodyText).not.toMatch(/zeroDataRetention/i);
  });

  it('every turn saves a new pending version through the catalogue, and the page is the running result of all of them', async () => {
    const t = await tenant();
    const app = await seeded(t, 'landing');
    const page0 = GOLDEN_PAGES.landing!;
    const e1 = { search: '\t<p>Open 7 to 5, every day.</p>', replace: '\t<p>Open 6 to 6, every day.</p>' };
    const e2 = { search: '\t<h2>Contact</h2>', replace: '\t<h2>Find us</h2>' };
    gw.replies.push(visionReply({ text: blocks(e1) }), visionReply({ text: blocks(e2) }));
    const r1 = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'change the hours', name: 'Golden', limit: LIMIT });
    const r2 = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'rename contact', name: 'Golden', limit: LIMIT });
    if (r1.kind !== 'saved' || r2.kind !== 'saved') throw new Error('turns failed');
    expect(new Set([app.versionId, r1.versionId, r2.versionId]).size).toBe(3);
    expect([r1.version, r2.version]).toEqual(['1.0.1', '1.0.2']);
    const page1 = page0.replace(e1.search, e1.replace);
    expect(r2.previousHtml).toBe(page1);
    const cur = await loadCurrent(pool, t.accountId, t.userId, app.appId);
    expectOnlyRangeChanged(page1, cur!.html, e2.search, e2.replace);
    // The database keeps ONE pending version per app: the newest, and it is the one the second turn made.
    expect(await versions(app.appId)).toMatchObject([{ id: r2.versionId, version: '1.0.2', status: 'pending' }]);
    const audit = await admin.query(`SELECT count(*)::int AS n FROM app_audit WHERE app_id = $1 AND action = 'version_uploaded'`, [app.appId]);
    expect(audit.rows[0].n).toBe(3);
  });

  it('undo saves the page as it was before the turn as a new version, and a second undo steps forward again', async () => {
    const t = await tenant();
    const app = await seeded(t, 'counter');
    const { search, replace } = GOLDEN_REPLIES.counter!;
    gw.replies.push(visionReply({ text: blocks({ search, replace }) }));
    const turn = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'add 5', name: 'Golden', limit: LIMIT });
    if (turn.kind !== 'saved' || turn.previousHtml === null) throw new Error('turn failed');
    const changed = (await loadCurrent(pool, t.accountId, t.userId, app.appId))!.html;
    const undone = await undoTurn(pool, t.accountId, t.userId, app.appId, turn.previousHtml);
    expect(undone).toMatchObject({ kind: 'saved', version: '1.0.2' });
    expect((await loadCurrent(pool, t.accountId, t.userId, app.appId))!.html).toBe(GOLDEN_PAGES.counter);
    expect(gw.calls).toHaveLength(1); // undo makes no model call
    // Undo is a version too, so it can be undone.
    await undoTurn(pool, t.accountId, t.userId, app.appId, changed);
    expect((await loadCurrent(pool, t.accountId, t.userId, app.appId))!.html).toBe(changed);
    // A page the validator refuses is never saved by undo.
    expect(await undoTurn(pool, t.accountId, t.userId, app.appId, '<html><script>fetch("/x")</script></html>')).toMatchObject({ kind: 'refused', code: 'external_request' });
  });

  it('a missing or ambiguous anchor is refused and the last good version stays, byte for byte', async () => {
    const t = await tenant();
    const app = await seeded(t, 'landing');
    const before = await versions(app.appId);
    gw.replies.push(visionReply({ text: blocks({ search: '<h1>Welcome</h1>', replace: 'x' }) }), visionReply({ text: blocks({ search: '<p>', replace: '<p id="a">' }) }));
    const missing = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'rename', name: 'Golden', limit: LIMIT });
    const ambiguous = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'style paragraphs', name: 'Golden', limit: LIMIT });
    expect(missing).toMatchObject({ kind: 'refused', code: 'anchor_missing', usage: { inputTokens: 100, outputTokens: 20 } });
    expect(ambiguous).toMatchObject({ kind: 'refused', code: 'anchor_ambiguous' });
    expect(await versions(app.appId)).toEqual(before);
    expect((await loadCurrent(pool, t.accountId, t.userId, app.appId))!.html).toBe(GOLDEN_PAGES.landing);
  });

  it('a reply that fails validation, is the whole page, or changes nothing saves nothing', async () => {
    const t = await tenant();
    const app = await seeded(t, 'counter');
    const before = await versions(app.appId);
    gw.replies.push(
      visionReply({ text: blocks({ search: 'show();\n  </script>', replace: 'fetch("/x");\n  </script>' }) }),
      visionReply({ text: '```html\n' + GOLDEN_PAGES.counter!.replace('n += 1;', 'n += 5;') + '\n```' }),
      visionReply({ text: blocks({ search: 'n += 1;', replace: 'n += 1;' }) }),
    );
    const codes: string[] = [];
    for (const request of ['a', 'b', 'c']) {
      const r = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request, name: 'Golden', limit: LIMIT });
      codes.push(r.kind === 'refused' ? r.code : r.kind);
    }
    expect(codes).toEqual(['external_request', 'no_edit', 'no_change']);
    expect(await versions(app.appId)).toEqual(before);
  });

  it('no model key: the turn says so, makes no call, and the approved version is untouched', async () => {
    const t = await tenant(false);
    const app = await seeded(t, 'landing');
    await withTenant(pool, t.accountId, t.userId, (c) => new AppCatalog(c).install(app.appId, t.userId, versionHash(GOLDEN_PAGES.landing!), []));
    const before = await versions(app.appId);
    const out = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'anything', name: 'Golden', limit: LIMIT });
    expect(out).toEqual({ kind: 'unavailable', reason: 'no_key', text: MODEL_UNAVAILABLE_TEXT.no_key });
    expect(gw.calls).toHaveLength(0);
    expect(await versions(app.appId)).toEqual(before);
    expect(before).toMatchObject([{ status: 'approved' }]);
  });

  it('over the gateway budget: the turn says so, and the last good version stays', async () => {
    const t = await tenant();
    const app = await seeded(t, 'landing');
    const before = await versions(app.appId);
    gw.replies.push({ status: 402, json: { error: { message: 'Insufficient credits. Add credits to continue.', type: 'insufficient_funds' } } });
    const out = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'anything', name: 'Golden', limit: LIMIT });
    expect(out).toEqual({ kind: 'unavailable', reason: 'over_budget', text: MODEL_UNAVAILABLE_TEXT.over_budget });
    expect(gw.calls).toHaveLength(1);
    expect(await versions(app.appId)).toEqual(before);
    expect((await loadCurrent(pool, t.accountId, t.userId, app.appId))!.html).toBe(GOLDEN_PAGES.landing);
  });

  it('an edit on an approved artifact leaves the approved version and adds a pending one; another account cannot be edited', async () => {
    const t = await tenant();
    const app = await seeded(t, 'counter');
    const sha = (await versions(app.appId))[0].bundle_sha256 as string;
    await withTenant(pool, t.accountId, t.userId, (c) => new AppCatalog(c).install(app.appId, t.userId, sha, []));
    gw.replies.push(visionReply({ text: blocks(GOLDEN_REPLIES.counter!) }));
    const out = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'add 5', name: 'Golden', limit: LIMIT });
    expect(out.kind).toBe('saved');
    expect((await versions(app.appId)).map((v) => v.status).sort()).toEqual(['approved', 'pending']);
    const other = await tenant();
    expect(await chatTurn(pool, other.ctx, other.accountId, other.userId, { appId: app.appId, request: 'add 5', name: 'Golden', limit: LIMIT })).toMatchObject({ kind: 'refused', code: 'app_not_found' });
    expect(gw.calls).toHaveLength(1);
  });

  it('a connected key for another provider is named, makes no gateway call, saves nothing and does not throw', async () => {
    const t = await tenant(false);
    await connect({ pool, platformOpsPool: opsPool, principal: t, httpClient: { validate: async () => ({ kind: 'ok' as const }) }, kek }, { provider: 'openai', key: 'sk-' + 'a'.repeat(40) });
    const app = await seeded(t, 'landing');
    const before = await versions(app.appId);
    const out = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: app.appId, request: 'anything', name: 'Golden', limit: LIMIT });
    expect(out).toEqual({ kind: 'unavailable', reason: 'wrong_key_kind', text: MODEL_UNAVAILABLE_TEXT.wrong_key_kind });
    expect(MODEL_UNAVAILABLE_TEXT.wrong_key_kind).toMatch(/AI Gateway key/);
    expect(gw.calls).toHaveLength(0);
    expect(await versions(app.appId)).toEqual(before);
  });

  it('another account cannot undo: the request is refused and the saved versions are unchanged', async () => {
    const t = await tenant();
    const app = await seeded(t, 'counter');
    const before = await versions(app.appId);
    const other = await tenant();
    expect(await undoTurn(pool, other.accountId, other.userId, app.appId, GOLDEN_PAGES.landing!)).toEqual({ kind: 'refused', code: 'app_not_found' });
    expect(await versions(app.appId)).toEqual(before);
    expect((await loadCurrent(pool, t.accountId, t.userId, app.appId))!.html).toBe(GOLDEN_PAGES.counter);
  });

  it('a user id that is not a member of the account is refused by chatTurn and undoTurn, before any model call or save', async () => {
    const t = await tenant();
    const app = await seeded(t, 'counter');
    const before = await versions(app.appId);
    const stranger = await tenant();
    gw.replies.push(visionReply({ text: blocks(GOLDEN_REPLIES.counter!) }));
    expect(await chatTurn(pool, t.ctx, t.accountId, stranger.userId, { appId: app.appId, request: 'add 5', name: 'Golden', limit: LIMIT })).toMatchObject({ kind: 'refused', code: 'app_not_found' });
    expect(await chatTurn(pool, t.ctx, t.accountId, stranger.userId, { appId: null, request: 'new page', name: 'New', limit: LIMIT })).toMatchObject({ kind: 'refused', code: 'app_not_found' });
    expect(await undoTurn(pool, t.accountId, stranger.userId, app.appId, GOLDEN_PAGES.counter!)).toEqual({ kind: 'refused', code: 'app_not_found' });
    expect(gw.calls).toHaveLength(0);
    expect(await versions(app.appId)).toEqual(before);
  });

  it('the first turn builds and creates the artifact, and respects the plan limit', async () => {
    const t = await tenant();
    gw.replies.push(visionReply({ text: '```html\n' + GOLDEN_PAGES.landing + '\n```' }), visionReply({ text: '```html\n' + GOLDEN_PAGES.landing + '\n```' }));
    const a = await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: null, request: 'a bakery page', name: 'Bakery', limit: 1 });
    expect(a).toMatchObject({ kind: 'saved', created: true, previousHtml: null });
    expect(await chatTurn(pool, t.ctx, t.accountId, t.userId, { appId: null, request: 'another page', name: 'Two', limit: 1 })).toMatchObject({ kind: 'refused', code: 'app_limit_reached' });
  });
});

function versionHash(html: string): string {
  const c = validateArtifact(html, 'Golden', { version: '1.0.0' });
  if (!c.ok) throw new Error('invalid');
  return c.versionHash;
}

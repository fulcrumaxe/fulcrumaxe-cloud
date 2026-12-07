import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { connect } from '@fx/model-connection';
import { ARTIFACT_MODEL, type ModelCallCtx } from '@fx/model-call';
import { fakeKekSource } from '../../model-connection/test/helpers/fakeKek.js';
import { seedAccountWithMember } from '../../model-connection/test/helpers/seed.js';
import { startVisionGateway, visionReply, type VisionGateway } from '../../model-call/test/helpers/visionGateway.js';
import { ARTIFACT_SKILL, ARTIFACT_SKILL_VERSION, GOLDEN_PROMPTS, generateArtifact, saveArtifact } from '../src/index.js';

const KEY = ['vck', 'sentinel', '1'.repeat(16)].join('_');

/** Canned bundles, one per golden prompt. The fake model answers by the request it is asked, so a changed skill or prompt cannot pass by accident. */
const CANNED: Record<string, string> = {
  landing: '<!doctype html><html lang="en"><head><title>Bakery</title><style>:root{--c:#222}</style></head><body><h1>Bakery</h1><p>Open 7 to 5</p><h2>Contact</h2></body></html>',
  counter: '<!doctype html><html lang="en"><head><title>Counter</title></head><body><h1>0</h1><button id="b">+</button><script>var n=+localStorage.getItem("n")||0;document.getElementById("b").onclick=function(){localStorage.setItem("n",++n)}</script></body></html>',
  todo: '<!doctype html><html lang="en"><head><title>Todo</title></head><body><h1>Todo</h1><form><label>Item <input></label><button>Add</button></form><script>document.forms[0].onsubmit=function(e){e.preventDefault()}</script></body></html>',
};
const fenced = (html: string) => '```html\n' + html + '\n```';

describe('artifact generator and save (strict local TLS gateway; no real model, no real network)', () => {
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

  it.each(GOLDEN_PROMPTS)('golden prompt $id: one gateway call on the account key with the opt-out, a bundle that validates and holds what the prompt needs', async (g) => {
    const t = await tenant();
    gw.replies.push(visionReply({ text: fenced(CANNED[g.id]!) }));
    const out = await generateArtifact(t.ctx, { request: g.request, name: 'Golden' });
    expect(out.kind).toBe('ok');
    if (out.kind !== 'ok') return;
    for (const s of g.mustContain) expect(out.check.html).toContain(s);
    expect(out.skillVersion).toBe(ARTIFACT_SKILL_VERSION);
    expect(out.check.manifest.scopes).toEqual([]);
    expect(gw.calls).toHaveLength(1);
    const c = gw.calls[0]!;
    expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(c.body).toMatchObject({ model: ARTIFACT_MODEL, providerOptions: { gateway: { disallowPromptTraining: true } } });
    expect(ARTIFACT_MODEL).toBe('alibaba/qwen4-35b-a3b');
    expect(c.bodyText).not.toMatch(/zeroDataRetention/i);
    expect(c.body!.messages).toEqual([{ role: 'system', content: ARTIFACT_SKILL }, { role: 'user', content: g.request }]);
  });

  it('the key is never ours: an account with no key makes no call, and a non-gateway key sends nothing', async () => {
    const none = await tenant(false);
    await expect(generateArtifact(none.ctx, { request: 'a page', name: 'X' })).rejects.toThrow(/no conn/);
    expect(gw.calls).toHaveLength(0);
    // The platform's own transport is never reached either: the injected fetch is the only one used, and only with the account's key.
    const t = await tenant();
    gw.replies.push(visionReply({ text: fenced(CANNED.landing!) }));
    await generateArtifact(t.ctx, { request: 'a page', name: 'X' });
    expect(gw.calls.map((c) => c.headers.authorization)).toEqual([`Bearer ${KEY}`]);
  });

  it('a model answer that fails validation is refused, with the usage kept for metering, and nothing is saved', async () => {
    const t = await tenant();
    gw.replies.push(visionReply({ text: fenced('<!doctype html><html><body><script src="https://cdn.example.com/a.js"></script></body></html>') }));
    const out = await generateArtifact(t.ctx, { request: 'a page', name: 'X' });
    expect(out).toMatchObject({ kind: 'refused', code: 'undeclared_host', usage: { inputTokens: 100, outputTokens: 20 } });
    gw.replies.push(visionReply({ text: 'Sorry, I cannot.' }));
    expect(await generateArtifact(t.ctx, { request: 'a page', name: 'X' })).toMatchObject({ kind: 'refused', code: 'no_page' });
    const n = await admin.query(`SELECT count(*)::int AS n FROM apps WHERE account_id = $1`, [t.accountId]);
    expect(n.rows[0].n).toBe(0);
  });

  it('a bad request makes no model call', async () => {
    const t = await tenant();
    expect(await generateArtifact(t.ctx, { request: '   ', name: 'X' })).toMatchObject({ kind: 'refused', code: 'bad_request' });
    expect(gw.calls).toHaveLength(0);
  });

  it('saves through the catalogue as a pending, front-end-only version with no scopes, and respects the plan limit', async () => {
    const t = await tenant();
    gw.replies.push(visionReply({ text: fenced(CANNED.landing!) }), visionReply({ text: fenced(CANNED.todo!) }));
    const a = await generateArtifact(t.ctx, { request: 'bakery page', name: 'Bakery' });
    const b = await generateArtifact(t.ctx, { request: 'todo', name: 'Todo' });
    if (a.kind !== 'ok' || b.kind !== 'ok') throw new Error('generation failed');
    const saved = await saveArtifact(pool, t.accountId, t.userId, a.check, 1);
    expect(saved.kind).toBe('saved');
    if (saved.kind !== 'saved') return;
    const v = await admin.query(`SELECT status, bundle_sha256, manifest FROM app_versions WHERE id = $1`, [saved.versionId]);
    expect(v.rows[0]).toMatchObject({ status: 'pending', bundle_sha256: a.check.versionHash });
    expect(v.rows[0].manifest.scopes).toEqual([]);
    expect(v.rows[0].manifest.backend).toBeUndefined();
    // Over the plan limit: refused by the database, nothing left behind.
    expect(await saveArtifact(pool, t.accountId, t.userId, b.check, 1)).toEqual({ kind: 'refused', code: 'app_limit_reached' });
    const n = await admin.query(`SELECT count(*)::int AS n FROM apps WHERE account_id = $1`, [t.accountId]);
    expect(n.rows[0].n).toBe(1);
  });
});

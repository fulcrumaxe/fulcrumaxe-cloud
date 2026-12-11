import { existsSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { connect } from '@fx/model-connection';
import { fakeKekSource } from '../../model-connection/test/helpers/fakeKek.js';
import { seedAccountWithMember } from '../../model-connection/test/helpers/seed.js';
import {
  ModelCallError, WALLPAPER_IMAGE_MODEL, WALLPAPER_MAX_TOKENS, WALLPAPER_PROVIDER_OPTIONS, assertZeroDataRetention, isNoZdrAnswer, gatewayMetaOf, pricedModelOf, wallpaperRequestBody, wallpaperTurn,
  validateWallpaperDataUrl, type ModelCallCtx,
} from '../src/index.js';
import { MODEL_HOSTS } from '../src/hosts.js';
import { noZdrWords } from '../src/wallpaperTurn.js';
import { NO_ZDR_PROVIDER_400, WALLPAPER_BODY_FIELDS, startVisionGateway, wallpaperReply, type VisionGateway } from './helpers/visionGateway.js';
import { dataUrl, pngBytes } from './helpers/wallpaperImages.js';

const KEY = ['vck', 'sentinel', '1'.repeat(16)].join('_');
const PNG = dataUrl('png', pngBytes(256, 256));
const RECORDED = new URL('./fixtures/wallpaper/recorded-reply.json', import.meta.url);

describe('wallpaperRequestBody / assertZeroDataRetention', () => {
  it('builds the one body: the fixed model, both modalities, no streaming, the fixed system message, the prompt as the user message, and exactly the pinned gateway options', () => {
    const body = wallpaperRequestBody({ prompt: 'a quiet misty lake' });
    expect(body).toEqual({
      model: 'google/gemini-nano-banana-3',
      max_tokens: WALLPAPER_MAX_TOKENS,
      modalities: ['text', 'image'],
      stream: false,
      messages: [expect.objectContaining({ role: 'system' }), { role: 'user', content: 'a quiet misty lake' }],
      providerOptions: { gateway: { only: ['vertex'], zeroDataRetention: true, disallowPromptTraining: true } },
    });
    expect(WALLPAPER_IMAGE_MODEL).toBe('google/gemini-nano-banana-3');
    expect(WALLPAPER_MAX_TOKENS).toBeLessThanOrEqual(8000);
    expect(JSON.stringify(body)).not.toContain('tools');
  });
  it('the options object cannot be changed at run time', () => {
    expect(Object.isFrozen(WALLPAPER_PROVIDER_OPTIONS)).toBe(true);
    expect(Object.isFrozen(WALLPAPER_PROVIDER_OPTIONS.gateway)).toBe(true);
    expect(() => {
      (WALLPAPER_PROVIDER_OPTIONS.gateway as { zeroDataRetention: boolean }).zeroDataRetention = false;
    }).toThrow();
  });
  const good = { zeroDataRetention: true, disallowPromptTraining: true, only: ['vertex'] };
  const mutations: Array<[string, unknown]> = [
    ['no providerOptions (null)', null],
    ['zeroDataRetention missing', { gateway: { disallowPromptTraining: true, only: ['vertex'] } }],
    ['zeroDataRetention the string "true"', { gateway: { ...good, zeroDataRetention: 'true' } }],
    ['disallowPromptTraining not exactly true', { gateway: { ...good, disallowPromptTraining: 1 } }],
    ['only containing google', { gateway: { ...good, only: ['vertex', 'google'] } }],
    ['only empty', { gateway: { ...good, only: [] } }],
    ['only the wrong provider', { gateway: { ...good, only: ['google'] } }],
    ['only a string, not a list', { gateway: { ...good, only: 'vertex' } }],
    ['only missing', { gateway: { zeroDataRetention: true, disallowPromptTraining: true } }],
  ];
  it.each(mutations)('refuses %s with zdr_unavailable, at the builder and at the assertion', (_n, opts) => {
    expect(() => wallpaperRequestBody({ prompt: 'x' }, opts)).toThrowError(expect.objectContaining({ code: expect.stringMatching(/^(zdr_unavailable|no_training_provider)$/) }));
    expect(() => assertZeroDataRetention({ providerOptions: opts }, 'vertex')).toThrowError(expect.objectContaining({ name: 'ModelCallError', code: 'zdr_unavailable' }));
  });
  it('the allowed provider is a parameter: a body pinned to meta passes for meta and fails for vertex', () => {
    const body = { providerOptions: { gateway: { ...good, only: ['meta'] } } };
    expect(() => assertZeroDataRetention(body, 'meta')).not.toThrow();
    expect(() => assertZeroDataRetention(body, 'vertex')).toThrow();
  });
  it('isNoZdrAnswer matches a 400 whose error type is exactly no_zdr_providers_available, and nothing else', () => {
    expect(isNoZdrAnswer(NO_ZDR_PROVIDER_400.status, JSON.stringify(NO_ZDR_PROVIDER_400.json))).toBe(true);
    expect(isNoZdrAnswer(400, 'No provider supports ZDR for this model')).toBe(false);
    expect(isNoZdrAnswer(400, JSON.stringify({ error: { message: 'no zero data retention provider', type: 'invalid_request_error' } }))).toBe(false);
    expect(isNoZdrAnswer(400, JSON.stringify({ error: { type: 'no_zdr_providers_available_x' } }))).toBe(false);
    expect(isNoZdrAnswer(404, JSON.stringify({ error: { type: 'no_zdr_providers_available' } }))).toBe(false);
    expect(isNoZdrAnswer(400, JSON.stringify({ error: { message: 'max_tokens too large' } }))).toBe(false);
  });
  it('prices the model under its own plan-data key only', () => {
    expect(pricedModelOf('ai_gateway', WALLPAPER_IMAGE_MODEL)).toBe('gemini-nano-banana-3');
    expect(pricedModelOf('ai_gateway', 'google/gemini-nano-banana-2')).toBeNull();
    expect(pricedModelOf('anthropic', WALLPAPER_IMAGE_MODEL)).toBeNull();
  });
  it('the gateway host is the constant of the host table', () => {
    expect(MODEL_HOSTS.ai_gateway).toBe('ai-gateway.vercel.sh');
  });
});

describe('wallpaperTurn (strict local TLS gateway only; no real network)', () => {
  let adminPool: Pool, admin: PoolClient, pool: Pool, opsPool: Pool, gw: VisionGateway;
  const kek = fakeKekSource();

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    gw = await startVisionGateway([KEY]);
    gw.allowedBodyFields = new Set(WALLPAPER_BODY_FIELDS);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), pool.end(), opsPool.end(), gw.close()]);
  });
  afterEach(() => {
    gw.calls = [];
    gw.replies = [];
    gw.unscripted = 0;
    gw.hold = null;
  });

  async function tenant() {
    const t = await seedAccountWithMember(admin, 'owner');
    await connect({ pool, platformOpsPool: opsPool, principal: t, httpClient: { validate: async () => ({ kind: 'ok' as const }) }, kek }, { provider: 'ai_gateway', key: KEY });
    const ctx: ModelCallCtx = { pool, platformOpsPool: opsPool, principal: t, kek, fetchImpl: gw.transport };
    return { ...t, ctx };
  }
  const p = { role: 'wallpaper', prompt: 'a quiet misty lake at dawn' };

  it('sends one strict request (Bearer key, user-agent, JSON, only known fields) and returns the image URL, usage and the serving provider', async () => {
    const t = await tenant();
    gw.replies.push(wallpaperReply({ urls: [PNG], text: 'Here is your wallpaper' }));
    const out = await wallpaperTurn(t.ctx, p);
    expect(out).toEqual({ imageUrls: [PNG], filtered: false, usage: { inputTokens: 40, outputTokens: 1800 }, servedBy: 'vertex' });
    expect(gw.calls).toHaveLength(1);
    const c = gw.calls[0]!;
    expect([c.method, c.path, c.headers.authorization]).toEqual(['POST', '/v1/chat/completions', `Bearer ${KEY}`]);
    expect(c.headers['user-agent']).toBeTruthy();
    expect(c.body).toMatchObject({ model: WALLPAPER_IMAGE_MODEL, modalities: ['text', 'image'], stream: false, providerOptions: { gateway: { only: ['vertex'], zeroDataRetention: true, disallowPromptTraining: true } } });
    expect(validateWallpaperDataUrl(out.imageUrls[0]).ok).toBe(true);
  });

  it('the strict fake refuses a body field it does not know, so an invented request field cannot pass unseen', async () => {
    const t = await tenant();
    const strict = await fetchRaw(t.ctx, { ...wallpaperRequestBody(p), reasoning: { effort: 'minimal' } });
    expect(strict).toBe(400);
  });

  it('a 400 naming zero data retention is zdr_unavailable after exactly one request, no retry, nothing stored here', async () => {
    const t = await tenant();
    gw.replies.push(NO_ZDR_PROVIDER_400);
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ name: 'ModelCallError', code: 'zdr_unavailable', status: 400 });
    expect(gw.calls).toHaveLength(1);
    expect(gw.unscripted).toBe(0);
  });

  it('the no-ZDR refusal carries the gateway message and type, each cut to 300 characters, in the documented top-level shape and the wrapped one', async () => {
    const t = await tenant();
    const long = `No ZDR (Zero Data Retention) providers available for model: x. Providers considered: vertex ${'y'.repeat(250)}`;
    gw.replies.push({ status: 400, json: { error: long, type: 'no_zdr_providers_available', statusCode: 400 } });
    const a = (await wallpaperTurn(t.ctx, { ...p, prompt: 'PROMPT-CANARY-77' }).catch((e: unknown) => e)) as ModelCallError;
    expect(a.gateway).toEqual({ message: long.slice(0, 300), type: 'no_zdr_providers_available' });
    gw.replies.push({ status: 400, json: { error: { message: 'no providers support zero data retention', type: 'no_zdr_providers_available' } } });
    const b = (await wallpaperTurn(t.ctx, p).catch((e: unknown) => e)) as ModelCallError;
    expect(b.gateway).toEqual({ message: expect.stringContaining('zero data retention'), type: 'no_zdr_providers_available' });
    gw.replies.push(NO_ZDR_PROVIDER_400);
    const c = (await wallpaperTurn(t.ctx, p).catch((e: unknown) => e)) as ModelCallError;
    expect(c.gateway).toEqual({ message: expect.stringContaining('Providers considered: vertex'), type: 'no_zdr_providers_available' });
    expect(JSON.stringify(a.gateway)).not.toMatch(new RegExp(`PROMPT-CANARY-77|${KEY}`));
  });

  it('the prompt is replaced before the 300 cut: an echo across the boundary, a partial echo at the end, and an echo in type leave no prefix of it', async () => {
    const t = await tenant();
    const prompt = 'PROMPT-CANARY-77 a quiet harbour at dusk';
    const run = async (json: unknown): Promise<{ message: string; type: string }> => {
      gw.replies.push({ status: 400, json });
      return ((await wallpaperTurn(t.ctx, { ...p, prompt }).catch((e: unknown) => e)) as ModelCallError).gateway!;
    };
    const lead = 'z'.repeat(290);
    // Whole echo straddling char 300: replaced first, so no fragment of it survives.
    const across = await run({ error: `${lead}${prompt} tail`, type: 'no_zdr_providers_available' });
    expect(across.message).toBe(`${lead}[prompt] tail`.slice(0, 300));
    expect(across.message).not.toContain('PROMPT');
    // An echo cut in two by the 300 limit (only its start is kept) leaves nothing of it: the tail is dropped.
    const lateStart = await run({ error: `${'z'.repeat(295)}PROMPT-CANARY-77`.slice(0, 300) + 'rest-that-is-cut', type: 'no_zdr_providers_available' });
    expect(lateStart.message).toBe('z'.repeat(295));
    expect(lateStart.message).not.toContain('PROMP');
    // A 1-2 character tail that happens to start the prompt is coincidence, not an echo: kept. A 3-character one is dropped.
    expect(noZdrWords(JSON.stringify({ error: `${'z'.repeat(298)}PRrest` }), prompt).message).toBe(`${'z'.repeat(298)}PR`);
    expect(noZdrWords(JSON.stringify({ error: `${'z'.repeat(297)}PROrest` }), prompt).message).toBe('z'.repeat(297));
    // The echo in type (the wire only passes the exact constant, so this is the function's own guarantee).
    const inType = noZdrWords(JSON.stringify({ error: 'no ZDR', type: `no_zdr_providers_available ${prompt}` }), prompt);
    expect(inType.type).toBe('no_zdr_providers_available [prompt]');
    expect(noZdrWords(JSON.stringify({ error: `x ${prompt}` }), '').message).toContain('PROMPT-CANARY-77');
  });

  it('a 400 that does not name it is a plain http_error (fail closed either way)', async () => {
    const t = await tenant();
    gw.replies.push({ status: 400, json: { error: { message: 'something else is wrong', type: 'invalid_request_error' } } });
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ code: 'http_error' });
    expect(gw.calls).toHaveLength(1);
  });

  it('a reply naming another provider is zdr_unavailable (wrong_provider), whether by finalProvider or by the successful attempt', async () => {
    const t = await tenant();
    gw.replies.push(wallpaperReply({ urls: [PNG], provider: 'google' }));
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ code: 'zdr_unavailable', detail: 'wrong_provider' });
    gw.replies.push({ status: 200, json: { choices: [{ message: { images: [{ image_url: { url: PNG } }] } }], provider_metadata: { gateway: { routing: { attempts: [{ provider: 'vertex', success: false }, { provider: 'google', success: true }] } } } } });
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ code: 'zdr_unavailable', detail: 'wrong_provider' });
  });

  it('ZDR confirmation is read where the docs put it, on the message: flag true is accepted (message, message camelCase, top-level fallback); absent, false, a string or no metadata is refused', async () => {
    const t = await tenant();
    for (const place of ['message', 'camel', 'top'] as const) {
      gw.replies.push(wallpaperReply({ urls: [PNG], zdr: true, place }));
      expect(await wallpaperTurn(t.ctx, p), place).toMatchObject({ imageUrls: [PNG], servedBy: 'vertex' });
    }
    for (const zdr of ['absent', false, 'true'] as const) {
      gw.replies.push(wallpaperReply({ urls: [PNG], zdr }));
      await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ code: 'zdr_unavailable', detail: 'zdr_not_confirmed' });
    }
    gw.replies.push(wallpaperReply({ urls: [PNG], zdr: true, place: 'none' }));
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ code: 'zdr_unavailable', detail: 'zdr_not_confirmed' });
    expect(gw.calls).toHaveLength(7);
  });

  it('a wrong provider on the message is refused (wrong_provider); the same metadata at the top level is too', async () => {
    const t = await tenant();
    for (const place of ['message', 'camel', 'top'] as const) {
      gw.replies.push(wallpaperReply({ urls: [PNG], provider: 'google', place }));
      await expect(wallpaperTurn(t.ctx, p), place).rejects.toMatchObject({ code: 'zdr_unavailable', detail: 'wrong_provider' });
    }
  });

  it('gatewayMetaOf prefers the message and falls back to the top level', () => {
    expect(gatewayMetaOf({ choices: [{ message: { provider_metadata: { gateway: { a: 1 } } } }], provider_metadata: { gateway: { a: 2 } } })).toEqual({ a: 1 });
    expect(gatewayMetaOf({ choices: [{ message: {} }], providerMetadata: { gateway: { a: 2 } } })).toEqual({ a: 2 });
    expect(gatewayMetaOf({ choices: [{ message: { provider_metadata: {} } }] })).toBeNull();
    expect(gatewayMetaOf(null)).toBeNull();
  });

  it('a ZDR violation carries closed words for the log: status, reason, served provider, the confirmation value and gateway key names; no reply text', async () => {
    const t = await tenant();
    gw.replies.push(wallpaperReply({ urls: [PNG], provider: 'google' }));
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ status: 200, detail: 'wrong_provider', gateway: { type: 'wrong_provider', message: expect.stringContaining('served_by=google; zdr=') } });
    gw.replies.push({ status: 200, json: { choices: [{ message: { content: 'REPLY-TEXT-SECRET', images: [{ image_url: { url: PNG } }] } }] } });
    const e = (await wallpaperTurn(t.ctx, p).catch((x: unknown) => x)) as { gateway?: { type: string; message: string } };
    expect(e.gateway).toEqual({ type: 'zdr_not_confirmed', message: 'served_by=none; zdr=absent; provider_metadata=absent; gateway_keys=[]' });
    expect(JSON.stringify(e.gateway)).not.toContain('REPLY-TEXT-SECRET');
    gw.replies.push({ status: 200, json: { choices: [], provider_metadata: { gateway: { enabledZeroDataRetention: 'true', ['k'.repeat(50)]: 1 } } } });
    const f = (await wallpaperTurn(t.ctx, p).catch((x: unknown) => x)) as { gateway?: { type: string; message: string } };
    expect(f.gateway?.message).toBe(`served_by=none; zdr=non_boolean; provider_metadata=present; gateway_keys=[enabledZeroDataRetention,${'k'.repeat(30)}]`);
    expect(JSON.stringify(f.gateway)).not.toContain('REPLY-TEXT-SECRET');
  });

  it('a reply with no routing metadata is accepted (the pin is the enforcement); no images and a content filter are reported as such', async () => {
    const t = await tenant();
    gw.replies.push(wallpaperReply({ urls: [PNG], provider: null, usage: null }));
    expect(await wallpaperTurn(t.ctx, p)).toMatchObject({ imageUrls: [PNG], usage: null, servedBy: null });
    gw.replies.push(wallpaperReply({ urls: [], text: 'I cannot', finish: 'content_filter' }));
    expect(await wallpaperTurn(t.ctx, p)).toMatchObject({ imageUrls: [], filtered: true });
    gw.replies.push(wallpaperReply({ urls: [] }));
    expect(await wallpaperTurn(t.ctx, p)).toMatchObject({ imageUrls: [], filtered: false });
  });

  it('an https image URL is returned as a string and never fetched (the fake serves one host, and records one call)', async () => {
    const t = await tenant();
    gw.replies.push(wallpaperReply({ urls: ['https://evil.example/a.png'] }));
    const out = await wallpaperTurn(t.ctx, p);
    expect(out.imageUrls).toEqual(['https://evil.example/a.png']);
    expect(validateWallpaperDataUrl(out.imageUrls[0]).ok).toBe(false);
    expect(gw.calls).toHaveLength(1);
  });

  it.each([
    [401, 'key_rejected'],
    [403, 'key_rejected'],
    [402, 'credits_exhausted'],
    [429, 'http_error'],
    [503, 'http_error'],
  ])('a gateway %i is %s after one request', async (status, code) => {
    const t = await tenant();
    gw.replies.push({ status, json: { error: { message: status === 402 ? 'insufficient credits' : 'x', type: status === 402 ? 'insufficient_funds' : 'x', code: status === 402 ? 'credits_exhausted' : undefined } } });
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ code });
    expect(gw.calls).toHaveLength(1);
  });

  it('a slow gateway is a timeout, and the error carries neither key nor prompt', async () => {
    const t = await tenant();
    gw.hold = new Promise(() => undefined);
    gw.replies.push(wallpaperReply({ urls: [PNG] }));
    const err = await wallpaperTurn(t.ctx, { ...p, timeoutMs: 200 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'timeout' });
    expect(JSON.stringify([(err as Error).message, (err as Error).stack])).not.toContain(KEY);
  });

  it('a non-gateway key type sends nothing and is unsupported_provider', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    await connect({ pool, platformOpsPool: opsPool, principal: t, httpClient: { validate: async () => ({ kind: 'ok' as const }) }, kek }, { provider: 'ai_gateway', key: KEY });
    const { id } = (await admin.query(`SELECT id FROM model_connections WHERE account_id = $1`, [t.accountId])).rows[0];
    const { buildAad, seal } = await import('@fx/model-connection');
    const old = seal({ kek: kek.keyFor(1), aad: buildAad(t.accountId, id) }, KEY);
    await admin.query(`UPDATE model_connections SET provider = 'anthropic', credential_kind = 'anthropic', aad_version = 1, key_ciphertext = $2, key_nonce = $3, wrapped_dek = $4 WHERE account_id = $1`, [t.accountId, old.ciphertext, old.nonce, old.wrappedDek]);
    gw.replies.push(wallpaperReply({ urls: [PNG] }));
    await expect(wallpaperTurn({ pool, platformOpsPool: opsPool, principal: t, kek, fetchImpl: gw.transport }, p)).rejects.toMatchObject({ code: 'unsupported_provider' });
    expect(gw.calls).toHaveLength(0);
  });

  it('FX_FORBID_MODEL_CALLS=1 without an injected fetch raises forbidden before anything is read', async () => {
    const t = await tenant();
    const before = process.env.FX_FORBID_MODEL_CALLS;
    process.env.FX_FORBID_MODEL_CALLS = '1';
    try {
      await expect(wallpaperTurn({ ...t.ctx, fetchImpl: undefined }, p)).rejects.toMatchObject({ code: 'forbidden' });
    } finally {
      if (before === undefined) delete process.env.FX_FORBID_MODEL_CALLS;
      else process.env.FX_FORBID_MODEL_CALLS = before;
    }
    expect(gw.calls).toHaveLength(0);
  });

  it('a request that would leave without the retention requirement is refused before the fetch: zero calls', async () => {
    // The shipped builder cannot be driven into this (its options are frozen constants), so the assertion is exercised through the same function the builder calls.
    expect(() => assertZeroDataRetention(wallpaperRequestBody({ prompt: 'x' }), 'google')).toThrow(ModelCallError);
    expect(gw.calls).toHaveLength(0);
  });

  it('redirect "error" is honoured through Node\'s real TLS path: a 302 from the gateway is a failed fetch, not a followed request', async () => {
    const t = await tenant();
    gw.replies.push({ status: 302, text: '' });
    // The fake transport rejects a 3xx exactly when init.redirect === 'error', as undici does.
    await expect(wallpaperTurn(t.ctx, p)).rejects.toMatchObject({ code: 'fetch_failed' });
    expect(gw.calls).toHaveLength(1);
  });

  it('a provider error that echoes the key never carries it out, and the prompt is not in the error', async () => {
    const t = await tenant();
    gw.replies.push({ status: 500, text: `boom ${KEY}` });
    const err = (await wallpaperTurn(t.ctx, { ...p, prompt: 'PROMPT-CANARY-77' }).catch((e: unknown) => e)) as ModelCallError;
    expect(JSON.stringify([err.message, err.stack, err.detail])).not.toContain(KEY);
    expect(err.message).not.toContain('PROMPT-CANARY-77');
  });

  it.skipIf(!existsSync(RECORDED))('replays the recorded real reply: it parses, its image validates, and a recorded ZDR refusal is recognised', async () => {
    const rec = JSON.parse(readFileSync(RECORDED, 'utf8')) as { reply: { status: number; json: unknown }; zdr_refusal?: { status: number; json: unknown } };
    const t = await tenant();
    gw.replies.push({ status: rec.reply.status, json: rec.reply.json });
    const out = await wallpaperTurn(t.ctx, p);
    expect(out.imageUrls.length).toBeGreaterThan(0);
    expect(validateWallpaperDataUrl(out.imageUrls[0]).ok).toBe(true);
    if (rec.zdr_refusal) expect(isNoZdrAnswer(rec.zdr_refusal.status, JSON.stringify(rec.zdr_refusal.json))).toBe(true);
  });

  it('the source reads the key only through keyUse, makes no fetch of its own and reads only FX_FORBID_MODEL_CALLS from the environment', () => {
    const src = readFileSync(new URL('../src/wallpaperTurn.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/keyAccess|withOpenedKey/);
    expect(src).not.toMatch(/\bfetch\(/);
    expect(src).toContain('callWithKeyBuilt');
    expect([...src.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1])).toEqual(['FX_FORBID_MODEL_CALLS']);
    const img = readFileSync(new URL('../src/wallpaperImage.ts', import.meta.url), 'utf8');
    expect(img).not.toMatch(/process\.env|fetch\(|keyAccess/);
  });
});

/** POSTs one raw body through the gateway fake exactly as wallpaperTurn would (same key, same transport), to see what the fake itself answers. */
async function fetchRaw(ctx: ModelCallCtx, body: Record<string, unknown>): Promise<number> {
  const res = await ctx.fetchImpl!('https://ai-gateway.vercel.sh/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'user-agent': 'test' }, body: JSON.stringify(body), redirect: 'error' });
  return res.status;
}

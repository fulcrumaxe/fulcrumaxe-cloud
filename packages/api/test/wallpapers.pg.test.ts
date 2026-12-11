import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { assistantDeps } from '../src/routes/assistant.js';
import { wallpaperDeps, normalizeWallpaperPrompt, wallpaperLabel } from '../src/routes/wallpapers.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import { startVisionGateway, wallpaperReply, NO_ZDR_PROVIDER_400, WALLPAPER_BODY_FIELDS, type VisionGateway } from '../../model-call/test/helpers/visionGateway.js';
import { dataUrl, pngBytes, webpBytes } from '../../model-call/test/helpers/wallpaperImages.js';
import { planData, startWorld, usePlanData, type Person } from './helpers/assistantWorld.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const PNG = pngBytes(256, 256);
const PNG_URL = dataUrl('png', PNG);
const PRICE = { inputUsdPerMTok: 1.5, outputUsdPerMTok: 7.5, cacheWriteUsdPerMTok: 1.5, cacheReadUsdPerMTok: 1.5, cacheRatesProvisional: true };

/** The wallpaper routes through the real dispatcher, real Postgres (row security on) and a strict local TLS gateway (no real model call, no real network). */
describe('desktop wallpapers [pg]', () => {
  let world: Awaited<ReturnType<typeof startWorld>>;
  let gw: VisionGateway;
  let keyOpens = 0;

  const priced = (withRow = true) => {
    const d = planData({ cap: null });
    if (withRow) d.pricing.claude['gemini-nano-banana-3'] = PRICE;
    usePlanData(d);
  };
  const call = async (who: Person | null, method: string, path: string, body?: unknown) => {
    const h = new Headers({ 'content-type': 'application/json' });
    if (who) h.set('cookie', who.cookie);
    const res = await handleApiRequest(new Request(`http://localhost${path}`, { method, headers: h, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), world.app, world.ops, ROUTES);
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let json: Json = {};
    try {
      json = JSON.parse(text) as Json;
    } catch {
      // fx-swallow-ok: an image body is not JSON
    }
    return { status: res.status, headers: res.headers, buf, text, json };
  };
  const generate = (who: Person | null, prompt: unknown = 'a quiet misty lake at dawn') => call(who, 'POST', '/api/v1/account/wallpapers/generate', { prompt });
  const person = async () => {
    const p = await world.person();
    gw.knownKeys.add(p.key);
    return p;
  };
  const rows = async (p: Person) => (await world.admin.query('SELECT id, content_type, width, height, byte_length, prompt, prompt_source, model, input_tokens, output_tokens FROM account_wallpapers WHERE account_id = $1 ORDER BY created_at', [p.accountId])).rows as Json[];
  const attempts = async (p: Person) => (await world.admin.query('SELECT * FROM account_wallpaper_attempts WHERE account_id = $1 ORDER BY started_at', [p.accountId])).rows as Json[];
  const seedRow = async (p: Person, n = 1) => {
    for (let i = 0; i < n; i++) {
      await world.admin.query(
        `INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model, created_at)
         VALUES ($1, $2, 'image/png', 256, 256, $3, $4, $5, 'typed', 'm', now() - make_interval(secs => $6))`,
        [p.accountId, PNG, PNG.length, createHash('sha256').update(PNG).digest(), `seeded ${i}`, i],
      );
    }
  };
  const seedAttempt = (p: Person, o: { ageSeconds: number; cost?: number; open?: boolean }) =>
    world.admin.query(
      `INSERT INTO account_wallpaper_attempts (account_id, started_at, finished_at, outcome, est_cost_micro_usd, model, provider)
       VALUES ($1, now() - make_interval(secs => $2), ${o.open ? 'NULL' : 'now()'}, ${o.open ? 'NULL' : "'ok'"}, $3, 'm', 'vertex')`,
      [p.accountId, o.ageSeconds, o.cost ?? 1000],
    );

  beforeAll(async () => {
    world = await startWorld();
    gw = await startVisionGateway([]);
    gw.allowedBodyFields = new Set(WALLPAPER_BODY_FIELDS);
    wallpaperDeps.kek = { currentVersion: () => assistantDeps.kek!.currentVersion(), keyFor: (v) => (keyOpens++, assistantDeps.kek!.keyFor(v)) };
    wallpaperDeps.platformOpsPool = world.ops;
    wallpaperDeps.fetchImpl = gw.transport;
  });
  afterAll(async () => {
    delete wallpaperDeps.kek;
    delete wallpaperDeps.platformOpsPool;
    delete wallpaperDeps.fetchImpl;
    delete wallpaperDeps.timeoutMs;
    usePlanData(undefined);
    await gw.close();
    await world.stop();
  });
  afterEach(() => {
    gw.calls = [];
    gw.replies = [];
    gw.unscripted = 0;
    gw.hold = null;
    keyOpens = 0;
    delete wallpaperDeps.timeoutMs;
    surfaceGateDeps.surfaceOf = () => 'always';
  });

  describe('generate: the happy path and what it stores', () => {
    it('sends one pinned, ZDR request, stores a validated image and answers with its facts (never its bytes)', async () => {
      priced();
      const p = await person();
      gw.replies.push(wallpaperReply({ urls: [PNG_URL], usage: { prompt_tokens: 40, completion_tokens: 1800 } }));
      const r = await generate(p);
      expect(r.status).toBe(201);
      expect(r.json).toMatchObject({ prompt: 'a quiet misty lake at dawn', prompt_source: 'typed', width: 256, height: 256, bytes: PNG.length });
      expect(Object.keys(r.json).sort()).toEqual(['bytes', 'created_at', 'height', 'id', 'prompt', 'prompt_source', 'width']);
      expect(r.text).not.toContain(PNG.toString('base64').slice(0, 40));
      expect(gw.calls).toHaveLength(1);
      expect(gw.calls[0]!.body).toMatchObject({ model: 'google/gemini-nano-banana-3', modalities: ['text', 'image'], stream: false, providerOptions: { gateway: { only: ['vertex'], zeroDataRetention: true, disallowPromptTraining: true } } });
      expect(gw.calls[0]!.headers.authorization).toBe(`Bearer ${p.key}`);
      const stored = await rows(p);
      expect(stored).toEqual([expect.objectContaining({ id: r.json.id, content_type: 'image/png', width: 256, height: 256, byte_length: PNG.length, prompt_source: 'typed', model: 'google/gemini-nano-banana-3', input_tokens: 40, output_tokens: 1800 })]);
      // The attempt row is the audit record: outcome, token counts, the estimate at the plan-data price (40 x 1.5 + 1800 x 7.5), the model and the provider pinned. No prompt, key or bytes.
      const a = await attempts(p);
      expect(a).toEqual([expect.objectContaining({ outcome: 'ok', input_tokens: 40, output_tokens: 1800, model: 'google/gemini-nano-banana-3', provider: 'vertex' })]);
      expect(Number(a[0]!.est_cost_micro_usd)).toBe(13_560);
      expect(a[0]!.finished_at).not.toBeNull();
      expect(JSON.stringify(a)).not.toContain(p.key);
      expect(JSON.stringify(a)).not.toContain('misty');
    });

    it('the image route streams the stored bytes with the allowlisted type, nosniff, the CSP and the immutable private cache', async () => {
      priced();
      const p = await person();
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      const id = (await generate(p)).json.id as string;
      const img = await call(p, 'GET', `/api/v1/account/wallpapers/${id}/image`);
      expect(img.status).toBe(200);
      expect(img.headers.get('content-type')).toBe('image/png');
      expect(img.headers.get('x-content-type-options')).toBe('nosniff');
      expect(img.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(img.headers.get('content-disposition')).toBe('inline; filename="wallpaper"');
      expect(img.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
      expect(img.headers.get('vary')).toContain('Cookie');
      expect(img.buf.equals(PNG)).toBe(true);
    });

    it('streams a full-size image (8 MiB) without truncation', async () => {
      priced();
      const p = await person();
      const base = pngBytes(256, 256);
      const big = Buffer.concat([base, Buffer.alloc(8 * 1024 * 1024 - base.length, 7)]);
      const id = randomUUID();
      await world.admin.query(
        `INSERT INTO account_wallpapers (id, account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model) VALUES ($1, $2, $3, 'image/png', 256, 256, $4, $5, 'big', 'typed', 'm')`,
        [id, p.accountId, big, big.length, createHash('sha256').update(big).digest()],
      );
      const img = await call(p, 'GET', `/api/v1/account/wallpapers/${id}/image`);
      expect(img.status).toBe(200);
      expect(img.buf.length).toBe(8 * 1024 * 1024);
      expect(img.buf.equals(big)).toBe(true);
    });

    it('lists newest first with the label cut to 60 characters, and deletes at once', async () => {
      priced();
      const p = await person();
      await seedRow(p, 2);
      const long = 'x'.repeat(100);
      gw.replies.push(wallpaperReply({ urls: [dataUrl('webp', webpBytes(512, 256))] }));
      const made = await generate(p, long);
      expect(made.status).toBe(201);
      const list = await call(p, 'GET', '/api/v1/account/wallpapers');
      expect(list.status).toBe(200);
      expect(list.json.limit).toBe(10);
      expect(list.json.wallpapers).toHaveLength(3);
      expect(list.json.wallpapers[0]).toMatchObject({ id: made.json.id, prompt_source: 'typed', width: 512, height: 256, label: `${'x'.repeat(59)}…` });
      expect(Array.from(list.json.wallpapers[0].label)).toHaveLength(60);
      expect(Object.keys(list.json.wallpapers[0]).sort()).toEqual(['created_at', 'height', 'id', 'label', 'prompt_source', 'width']);
      const del = await call(p, 'DELETE', `/api/v1/account/wallpapers/${made.json.id}`);
      expect(del.status).toBe(200);
      expect(del.json).toEqual({ id: made.json.id, deleted: true });
      expect(await rows(p)).toHaveLength(2);
      expect((await call(p, 'GET', `/api/v1/account/wallpapers/${made.json.id}/image`)).status).toBe(404);
    });

    it('prompt rules: NFC, control characters stripped, 1 to 500 characters, else 422 invalid_prompt with nothing sent', async () => {
      priced();
      const p = await person();
      for (const bad of ['', '   ', '\u0007\u0000', 'x'.repeat(501)]) {
        const r = await generate(p, bad);
        expect([r.status, r.json.error?.code]).toEqual([422, 'invalid_prompt']);
      }
      expect((await generate(p, 42)).status).toBe(422);
      expect((await call(p, 'POST', '/api/v1/account/wallpapers/generate', { prompt: 'ok', extra: 1 })).status).toBe(422);
      expect((await call(p, 'POST', '/api/v1/account/wallpapers/generate', { surprise: true })).status).toBe(422);
      expect(gw.calls).toHaveLength(0);
      expect(normalizeWallpaperPrompt('  café\n\tlake\u0000 ')).toBe('café lake');
      expect(normalizeWallpaperPrompt('x'.repeat(500))).not.toBeNull();
      expect(wallpaperLabel('short')).toBe('short');
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      const ok = await generate(p, '  a\u0000b  ');
      expect(ok.json.prompt).toBe('ab');
      expect(gw.calls[0]!.body!.messages).toMatchObject([{ role: 'system' }, { role: 'user', content: 'ab' }]);
    });
  });

  describe('generate: every refusal answers its status and code, stores nothing and leaves the attempt closed', () => {
    const cases: Array<[string, () => unknown, number, string, string]> = [
      ['gateway 400 naming zero data retention', () => gw.replies.push(NO_ZDR_PROVIDER_400), 502, 'zdr_unavailable', 'zdr_unavailable'],
      ['gateway 401', () => gw.replies.push({ status: 401, json: { error: { message: 'bad key' } } }), 409, 'key_rejected', 'key_rejected'],
      ['gateway 403', () => gw.replies.push({ status: 403, json: { error: { message: 'no access' } } }), 409, 'key_rejected', 'key_rejected'],
      ['gateway 402', () => gw.replies.push({ status: 402, json: { error: { message: 'no credit', type: 'insufficient_funds', code: 'credits_exhausted' } } }), 409, 'credits_exhausted', 'credits_exhausted'],
      ['gateway 429', () => gw.replies.push({ status: 429, json: { error: { message: 'slow down' } } }), 502, 'wallpaper_gateway_busy', 'failed'],
      ['gateway 503', () => gw.replies.push({ status: 503, json: { error: { message: 'down' } } }), 502, 'wallpaper_gateway_error', 'failed'],
      ['gateway 400 that is not the zero data retention answer', () => gw.replies.push({ status: 400, json: { error: { message: 'bad body', type: 'invalid_request_error' } } }), 502, 'wallpaper_gateway_rejected', 'failed'],
      ['gateway 404', () => gw.replies.push({ status: 404, json: { error: { message: 'no such model', type: 'not_found' } } }), 502, 'wallpaper_gateway_rejected', 'failed'],
      ['an empty images array', () => gw.replies.push(wallpaperReply({ urls: [] })), 422, 'wallpaper_refused', 'refused'],
      ['a content-filter finish', () => gw.replies.push(wallpaperReply({ urls: [], finish: 'content_filter', text: 'I cannot help with that' })), 422, 'wallpaper_refused', 'refused'],
      ['routing metadata naming google', () => gw.replies.push(wallpaperReply({ urls: [PNG_URL], provider: 'google' })), 502, 'wallpaper_zdr_unconfirmed', 'zdr_unavailable'],
      ['a reply without the ZDR confirmation', () => gw.replies.push(wallpaperReply({ urls: [PNG_URL], zdr: 'absent' })), 502, 'wallpaper_zdr_unconfirmed', 'zdr_unavailable'],
      ['a reply with enabledZeroDataRetention false', () => gw.replies.push(wallpaperReply({ urls: [PNG_URL], zdr: false })), 502, 'wallpaper_zdr_unconfirmed', 'zdr_unavailable'],
      ['an https image URL', () => gw.replies.push(wallpaperReply({ urls: ['https://evil.example/a.png'] })), 502, 'wallpaper_image_invalid', 'invalid_image'],
      ['an SVG data URL', () => gw.replies.push(wallpaperReply({ urls: [dataUrl('svg+xml', Buffer.from('<svg/>'))] })), 502, 'wallpaper_image_invalid', 'invalid_image'],
      ['a 255 px image', () => gw.replies.push(wallpaperReply({ urls: [dataUrl('png', pngBytes(255, 256))] })), 502, 'wallpaper_image_invalid', 'invalid_image'],
    ];
    it.each(cases)('%s', async (_n, script, status, code, outcome) => {
      priced();
      const p = await person();
      script();
      const r = await generate(p);
      expect([r.status, r.json.error?.code]).toEqual([status, code]);
      expect(await rows(p)).toHaveLength(0);
      const a = await attempts(p);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ outcome });
      expect(a[0]!.finished_at).not.toBeNull();
      expect(gw.calls).toHaveLength(1);
      expect(r.text).not.toContain(p.key);
    });

    it('a gateway failure writes exactly one log line with the ModelCallError code and the HTTP status, and never the prompt, the key or the provider text', async () => {
      priced();
      const p = await person();
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        gw.replies.push({ status: 503, json: { error: { message: 'PROVIDER-WORDS-SECRET echo' } } });
        const r = await generate(p, 'a quiet harbour at dusk');
        expect([r.status, r.json.error.code]).toEqual([502, 'wallpaper_gateway_error']);
        const lines = out.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"stage":"wallpaper.generate"'));
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'error', event: 'error.reported', stage: 'wallpaper.generate', error_code: 'http_error', status: 503, error_name: 'ModelCallError' });
        const all = [...err.mock.calls, ...out.mock.calls].map((c) => String(c[0])).join('');
        for (const secret of ['PROVIDER-WORDS-SECRET', 'quiet harbour', p.key]) expect(all).not.toContain(secret);
      } finally {
        err.mockRestore();
        out.mockRestore();
      }
    });

    it('the gateway refusing for zero data retention writes one line: wallpaper.generate, zdr_unavailable, 400, the gateway words capped at 300; never the prompt, the key or a header', async () => {
      priced();
      const p = await person();
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        const words = `No ZDR (Zero Data Retention) providers or ZDR-attested BYOK credentials available for model: google/gemini-nano-banana-3. Providers considered: vertex ${'x'.repeat(250)}`;
        gw.replies.push({ status: 400, json: { error: words, type: 'no_zdr_providers_available', statusCode: 400 } });
        const r = await generate(p, 'a quiet harbour at dusk');
        expect([r.status, r.json.error.code]).toEqual([502, 'zdr_unavailable']);
        const lines = out.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"stage":"wallpaper.generate"'));
        expect(lines).toHaveLength(1);
        const line = JSON.parse(lines[0]!) as Record<string, unknown>;
        expect(line).toMatchObject({ level: 'error', event: 'error.reported', stage: 'wallpaper.generate', error_code: 'zdr_unavailable', status: 400, gateway_type: 'no_zdr_providers_available' });
        expect(String(line.gateway_message).startsWith('No ZDR (Zero Data Retention) providers')).toBe(true);
        expect(String(line.gateway_message).length).toBe(300);
        const all = [...err.mock.calls, ...out.mock.calls].map((c) => String(c[0])).join('');
        for (const secret of ['quiet harbour', p.key, 'Authorization', 'Bearer']) expect(all).not.toContain(secret);
      } finally {
        err.mockRestore();
        out.mockRestore();
      }
    });

    it.each([
      ['metadata on the message (the documented place)', 'message'],
      ['metadata on the message, camelCase', 'camel'],
      ['metadata only at the top level (fallback)', 'top'],
    ] as const)('%s with the flag true is accepted: the image is stored, listed and served', async (_n, place) => {
      priced();
      const p = await person();
      gw.replies.push(wallpaperReply({ urls: [PNG_URL], zdr: true, place }));
      const r = await generate(p);
      expect(r.status).toBe(201);
      expect(await rows(p)).toHaveLength(1);
      expect((await attempts(p))[0]).toMatchObject({ outcome: 'ok' });
      const img = await call(p, 'GET', `/api/v1/account/wallpapers/${r.json.id as string}/image`);
      expect(img.status).toBe(200);
    });

    it('a refusal after a 200 says the image was made but not kept (code wallpaper_zdr_unconfirmed, billed); the gateway 400 keeps zdr_unavailable and nothing is charged', async () => {
      priced();
      const p = await person();
      gw.replies.push(wallpaperReply({ urls: [PNG_URL], zdr: 'absent' }));
      const after = await generate(p);
      expect([after.status, after.json.error.code]).toEqual([502, 'wallpaper_zdr_unconfirmed']);
      expect(after.json.error.message).not.toContain('nothing was sent');
      expect(after.json.error.message).toContain('made but not kept');
      expect(await rows(p)).toHaveLength(0);
      gw.replies.push(NO_ZDR_PROVIDER_400);
      const before = await generate(p);
      expect([before.status, before.json.error.code]).toEqual([502, 'zdr_unavailable']);
      expect(before.json.error.message).toContain('nothing was sent');
    });

    it('a ZDR violation (a 200 reply without the confirmation) writes one wallpaper.zdr_violation line with zdr_unavailable, the status, the reason and the closed reply facts', async () => {
      priced();
      const p = await person();
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        gw.replies.push(wallpaperReply({ urls: [PNG_URL], zdr: 'absent' }));
        const r = await generate(p, 'a quiet harbour at dusk');
        expect([r.status, r.json.error.code]).toEqual([502, 'wallpaper_zdr_unconfirmed']);
        const lines = out.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"stage":"wallpaper.zdr_violation"'));
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'error', event: 'error.reported', stage: 'wallpaper.zdr_violation', error_code: 'zdr_unavailable', status: 200, gateway_type: 'zdr_not_confirmed', gateway_message: expect.stringContaining('zdr=absent') });
        const all = out.mock.calls.map((c) => String(c[0])).join('');
        for (const secret of ['quiet harbour', p.key, 'Authorization', 'Bearer']) expect(all).not.toContain(secret);
      } finally {
        out.mockRestore();
      }
    });

    it('a gateway message that echoes the prompt is written with the prompt replaced', async () => {
      priced();
      const p = await person();
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        gw.replies.push({ status: 400, json: { error: { message: 'no ZDR for: a quiet harbour at dusk', type: 'no_zdr_providers_available' } } });
        await generate(p, 'a quiet harbour at dusk');
        const all = out.mock.calls.map((c) => String(c[0])).join('');
        expect(all).toContain('no ZDR for: [prompt]');
        expect(all).not.toContain('quiet harbour');
      } finally {
        out.mockRestore();
      }
    });

    it('a slow gateway is 504 wallpaper_timeout, the attempt closed as timeout, nothing stored', async () => {
      priced();
      const p = await person();
      wallpaperDeps.timeoutMs = 300;
      gw.hold = new Promise(() => undefined);
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      const r = await generate(p);
      expect([r.status, r.json.error.code]).toEqual([504, 'wallpaper_timeout']);
      expect(r.json.error.message).toBe('That took too long, so it was stopped. Nothing was saved. Try again.');
      expect(await rows(p)).toHaveLength(0);
      expect((await attempts(p))[0]).toMatchObject({ outcome: 'timeout' });
    });

    it('a storage failure is 500 wallpaper_storage_failed with the key-was-charged words, the attempt closed storage_failed at the real cost', async () => {
      priced();
      const p = await person();
      // A row the database refuses (width inside the validator's range is not enough when a CHECK is made to fail): the image fits the validator but the table rejects the prompt length.
      await world.admin.query(`ALTER TABLE account_wallpapers ADD CONSTRAINT zz_test_refuse CHECK (prompt <> 'refuse me') NOT VALID`);
      try {
        gw.replies.push(wallpaperReply({ urls: [PNG_URL], usage: { prompt_tokens: 40, completion_tokens: 1800 } }));
        const r = await generate(p, 'refuse me');
        expect([r.status, r.json.error.code]).toEqual([500, 'wallpaper_storage_failed']);
        expect(r.json.error.message).toContain('Your gateway key was charged');
        expect(await rows(p)).toHaveLength(0);
        const a = (await attempts(p))[0]!;
        expect([a.outcome, Number(a.est_cost_micro_usd)]).toEqual(['storage_failed', 13_560]);
      } finally {
        await world.admin.query('ALTER TABLE account_wallpapers DROP CONSTRAINT zz_test_refuse');
      }
    });

    it('no key and a key of another kind: 409 needs_gateway_key, nothing sent, no attempt', async () => {
      priced();
      const none = await world.person({ provider: null });
      const r1 = await generate(none);
      expect([r1.status, r1.json.error.code, r1.json.error.message]).toEqual([409, 'needs_gateway_key', 'Connect an AI Gateway key in the Model Key app to generate wallpapers.']);
      const other = await world.person({ provider: 'anthropic' });
      const r2 = await generate(other);
      expect([r2.status, r2.json.error.code]).toEqual([409, 'needs_gateway_key']);
      expect(gw.calls).toHaveLength(0);
      expect(await attempts(none)).toHaveLength(0);
      expect(keyOpens).toBe(0);
    });

    it('a member may use it; a token and no credential may not', async () => {
      priced();
      const owner = await person();
      const member = await world.addMember(owner, 'member');
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      expect((await generate(member)).status).toBe(201);
      expect((await generate(null)).status).toBe(401);
      expect(gw.calls).toHaveLength(1);
    });
  });

  describe('guards (all before the key is opened)', () => {
    it('the 11th request in an hour is 429 with Retry-After and the fixed words', async () => {
      priced();
      const p = await person();
      for (let i = 0; i < 10; i++) {
        gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
        const r = await generate(p, `lake ${i}`);
        expect(r.status, `call ${i}`).toBe(201);
        await call(p, 'DELETE', `/api/v1/account/wallpapers/${r.json.id}`);
      }
      const opens = keyOpens;
      const r = await generate(p, 'one more');
      expect(r.status).toBe(429);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(r.json.error.message).toMatch(/^You have reached the wallpaper limit for now\. Try again in \d+ minutes\.$/);
      expect(gw.calls).toHaveLength(10);
      expect(keyOpens).toBe(opens);
    });

    it('the 31st attempt in a day is 429 with Retry-After, refused before the key is opened (and a 30th a day ago has aged out)', async () => {
      priced();
      const p = await person();
      for (let i = 0; i < 30; i++) await seedAttempt(p, { ageSeconds: 7200 + i });
      const r = await generate(p);
      expect(r.status).toBe(429);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(r.json.error.message).toMatch(/Try again in \d+ minutes\.$/);
      expect(gw.calls).toHaveLength(0);
      expect(keyOpens).toBe(0);
      const q = await person();
      for (let i = 0; i < 30; i++) await seedAttempt(q, { ageSeconds: 90_000 + i });
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      expect((await generate(q)).status).toBe(201);
    });

    it('with the day\'s estimated spend at $2.00 the next call is refused before the key is opened', async () => {
      priced();
      const p = await person();
      await seedAttempt(p, { ageSeconds: 3000, cost: 2_000_000 });
      const r = await generate(p);
      expect(r.status).toBe(429);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(gw.calls).toHaveLength(0);
      expect(keyOpens).toBe(0);
      expect(await attempts(p)).toHaveLength(1);
    });

    it('two concurrent calls make exactly one gateway fetch and one 409 wallpaper_busy; the second may go once the first is done', async () => {
      priced();
      const p = await person();
      let release!: () => void;
      gw.hold = new Promise<void>((res) => (release = res));
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      const first = generate(p, 'first');
      for (let i = 0; i < 200 && gw.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(gw.calls).toHaveLength(1);
      const second = await generate(p, 'second');
      expect([second.status, second.json.error.code, second.json.error.message]).toEqual([409, 'wallpaper_busy', 'A wallpaper is already being made. Wait for it to finish.']);
      expect(gw.calls).toHaveLength(1);
      release();
      expect((await first).status).toBe(201);
      gw.hold = null;
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      expect((await generate(p, 'third')).status).toBe(201);
    });

    it('an in-flight attempt older than 150 s no longer blocks; one inside the window does', async () => {
      priced();
      const p = await person();
      await seedAttempt(p, { ageSeconds: 100, open: true });
      expect((await generate(p)).json.error?.code).toBe('wallpaper_busy');
      const q = await person();
      await seedAttempt(q, { ageSeconds: 151, open: true });
      gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
      expect((await generate(q)).status).toBe(201);
    });

    it('the 11th stored image is refused with wallpaper_library_full, and nothing is deleted', async () => {
      priced();
      const p = await person();
      await seedRow(p, 10);
      const r = await generate(p);
      expect([r.status, r.json.error.code, r.json.error.message]).toEqual([409, 'wallpaper_library_full', 'You have 10 saved wallpapers. Delete one to make room.']);
      expect(gw.calls).toHaveLength(0);
      expect(await rows(p)).toHaveLength(10);
      expect(keyOpens).toBe(0);
      expect(await attempts(p)).toHaveLength(0);
    });
  });

  describe('pricing', () => {
    it('with the plan-data row removed: 409 unpriced_model, nothing sent, no attempt', async () => {
      priced(false);
      const p = await person();
      const r = await generate(p);
      expect([r.status, r.json.error.code, r.json.error.message]).toEqual([409, 'unpriced_model', 'Wallpaper generation is not available yet.']);
      expect(gw.calls).toHaveLength(0);
      expect(keyOpens).toBe(0);
      expect(await attempts(p)).toHaveLength(0);
    });
    it('with the row present the price is prompt $1.5/M and completion $7.5/M; a reply with no usage books the worst case, never zero', async () => {
      priced();
      const p = await person();
      gw.replies.push(wallpaperReply({ urls: [PNG_URL], usage: null }));
      expect((await generate(p)).status).toBe(201);
      const a = (await attempts(p))[0]!;
      expect(Number(a.est_cost_micro_usd)).toBeGreaterThanOrEqual(8000 * 7.5);
      expect([a.input_tokens, a.output_tokens]).toEqual([null, null]);
    });
  });

  describe('isolation (row security on, accounts A and B)', () => {
    it('B cannot fetch, delete or list A\'s image; a foreign id and a missing id answer the same 404', async () => {
      const a = await person();
      const b = await person();
      await seedRow(a, 1);
      const id = (await rows(a))[0]!.id as string;
      const missing = randomUUID();
      const foreign = await call(b, 'GET', `/api/v1/account/wallpapers/${id}/image`);
      const absent = await call(b, 'GET', `/api/v1/account/wallpapers/${missing}/image`);
      expect(foreign.status).toBe(404);
      expect({ ...foreign.json, error: { ...foreign.json.error, request_id: '' } }).toEqual({ ...absent.json, error: { ...absent.json.error, request_id: '' } });
      expect((await call(b, 'DELETE', `/api/v1/account/wallpapers/${id}`)).status).toBe(404);
      expect((await call(b, 'DELETE', `/api/v1/account/wallpapers/not-a-uuid`)).status).toBe(404);
      expect((await call(b, 'GET', '/api/v1/account/wallpapers')).json.wallpapers).toEqual([]);
      expect(await rows(a)).toHaveLength(1);
      expect((await call(a, 'GET', `/api/v1/account/wallpapers/${id}/image`)).status).toBe(200);
    });
    it('direct SQL under B\'s tenant role sees none of A\'s rows in either table, and cannot write one for A', async () => {
      const a = await person();
      const b = await person();
      await seedRow(a, 1);
      await seedAttempt(a, { ageSeconds: 5 });
      const c = await world.app.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [b.accountId, b.userId]);
        expect((await c.query('SELECT count(*)::int AS n FROM account_wallpapers')).rows[0].n).toBe(0);
        expect((await c.query('SELECT count(*)::int AS n FROM account_wallpaper_attempts')).rows[0].n).toBe(0);
        await c.query('SAVEPOINT s');
        await expect(c.query(`INSERT INTO account_wallpaper_attempts (account_id, est_cost_micro_usd, model, provider) VALUES ($1, 1, 'm', 'p')`, [a.accountId])).rejects.toThrow(/row-level security/);
        await c.query('ROLLBACK TO SAVEPOINT s');
        // The image rows are immutable and never updated by the app role.
        await expect(c.query(`UPDATE account_wallpapers SET prompt = 'x'`)).rejects.toThrow(/permission denied/);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
    it('the database itself refuses 8 MiB + 1, an SVG type, a size outside 256 to 4096, a prompt over 500 characters and a length that does not match the bytes', async () => {
      const a = await person();
      const sha = createHash('sha256').update('x').digest();
      const ins = (o: { image: Buffer; type?: string; len?: number; w?: number; prompt?: string }) =>
        world.admin.query(
          `INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model) VALUES ($1, $2, $3, $4, 256, $5, $6, $7, 'typed', 'm')`,
          [a.accountId, o.image, o.type ?? 'image/png', o.w ?? 256, o.len ?? o.image.length, sha, o.prompt ?? 'p'],
        );
      await expect(ins({ image: Buffer.alloc(8 * 1024 * 1024 + 1) })).rejects.toThrow(/account_wallpapers_bytes_check/);
      await expect(ins({ image: PNG, type: 'image/svg+xml' })).rejects.toThrow(/account_wallpapers_type_check/);
      await expect(ins({ image: PNG, w: 255 })).rejects.toThrow(/account_wallpapers_width_check/);
      await expect(ins({ image: PNG, prompt: 'x'.repeat(501) })).rejects.toThrow(/account_wallpapers_prompt_check/);
      await expect(ins({ image: PNG, len: PNG.length + 1 })).rejects.toThrow(/account_wallpapers_length_matches/);
      await expect(ins({ image: Buffer.alloc(8 * 1024 * 1024) })).resolves.toBeDefined();
    });
  });

  describe('account export and deletion', () => {
    it('the export lists the wallpaper metadata (no bytes, no digest) and says images are not in it', async () => {
      const { exportChunks, EXPORT_NOTES } = await import('../src/account/export.js');
      const a = await person();
      await seedRow(a, 1);
      let text = '';
      for await (const chunk of exportChunks(world.app, a.accountId, a.userId, new Date())) text += chunk;
      const file = JSON.parse(text) as { notes: Record<string, string>; tables: Record<string, Json[]> };
      expect(file.notes).toEqual(EXPORT_NOTES);
      expect(file.tables.wallpapers).toEqual([expect.objectContaining({ prompt: 'seeded 0', prompt_source: 'typed', width: 256, height: 256 })]);
      expect(Object.keys(file.tables.wallpapers![0]!).sort()).toEqual(['created_at', 'height', 'id', 'prompt', 'prompt_source', 'width']);
      expect(text).not.toContain(PNG.toString('base64').slice(0, 30));
      expect(text).not.toContain('sha256');
    });
    it('the purge removes the rows of both tables, and only that account\'s', async () => {
      const a = await person();
      const b = await person();
      for (const x of [a, b]) {
        await seedRow(x, 2);
        await seedAttempt(x, { ageSeconds: 10 });
      }
      await world.admin.query(`UPDATE accounts SET deletion_requested_at = now() - interval '30 days', deletion_due_at = now() - interval '1 day' WHERE id = $1`, [a.accountId]).catch(() => undefined);
      const c = await world.ops.connect();
      try {
        const r = await c.query('SELECT account_purge($1) AS r', [a.accountId]);
        expect(JSON.stringify(r.rows[0])).not.toContain('not_due');
      } finally {
        c.release();
      }
      expect(await rows(a)).toHaveLength(0);
      expect(await attempts(a)).toHaveLength(0);
      expect(await rows(b)).toHaveLength(2);
      expect(await attempts(b)).toHaveLength(1);
    });
  });

  describe('nothing leaks: the canary', () => {
    it('a prompt holding a gateway-key shape, a key echoed by a failing gateway: neither is in any log, attempt row, error text or response (the prompt only in its row and the 201 body)', async () => {
      priced();
      const p = await person();
      const prompt = 'a lake vck_abcdefghij1234567890';
      const seen: string[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void seen.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x, (_k, v) => (v instanceof Error ? `${v.name}: ${v.message}\n${v.stack}` : v)))).join(' '))));
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string | Uint8Array) => (seen.push(String(s)), true)) as typeof process.stdout.write);
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(((s: string | Uint8Array) => (seen.push(String(s)), true)) as typeof process.stderr.write);
      try {
        gw.replies.push({ status: 500, text: `upstream failed on "${prompt}" using ${p.key}` });
        const failed = await generate(p, prompt);
        expect(failed.status).toBe(502);
        gw.replies.push({ status: 400, json: { error: { message: `bad request: ${prompt} (${p.key})` } } });
        const failed2 = await generate(p, prompt);
        gw.replies.push(wallpaperReply({ urls: [], finish: 'content_filter', text: `declined ${prompt}` }));
        const refused = await generate(p, prompt);
        expect(refused.status).toBe(422);
        for (const r of [failed, failed2, refused]) {
          expect(r.text).not.toContain('vck_abcdefghij1234567890');
          expect(r.text).not.toContain(p.key);
          expect(r.headers.get('retry-after') ?? '').not.toContain('vck_');
        }
        gw.replies.push(wallpaperReply({ urls: [PNG_URL] }));
        const ok = await generate(p, prompt);
        expect(ok.status).toBe(201);
        expect(ok.json.prompt).toBe(prompt);
        expect(ok.text).not.toContain(p.key);
      } finally {
        for (const s of [...spies, out, err]) s.mockRestore();
      }
      const everything = JSON.stringify([seen, await attempts(p)]);
      expect(everything).not.toContain('vck_abcdefghij1234567890');
      expect(everything).not.toContain(p.key);
      // The prompt is in exactly one stored place.
      const where = await world.admin.query(`SELECT count(*)::int AS n FROM account_wallpapers WHERE prompt = $1`, [prompt]);
      expect(where.rows[0].n).toBe(1);
      expect(JSON.stringify((await world.admin.query(`SELECT * FROM audit_log WHERE account_id = $1`, [p.accountId])).rows)).not.toContain('vck_abcdefghij');
    });
  });
});

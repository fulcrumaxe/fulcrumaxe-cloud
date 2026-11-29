import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { buildAad, connect, remove, seal } from '@fx/model-connection';
import { fakeKekSource } from '../../model-connection/test/helpers/fakeKek.js';
import { seedAccountWithMember } from '../../model-connection/test/helpers/seed.js';
import { CREDITS_EXHAUSTED_ANSWERS, NOT_CREDITS_ANSWERS } from '../../model-connection/test/helpers/creditsAnswers.js';
import { completeJson, ModelCallError, type ModelCallCtx } from '../src/index.js';
import { anthropicReply, FakeProvider, gatewayReply } from './helpers/fakeProvider.js';

const schema = z.object({ status: z.enum(['ok', 'thin']), follow_up: z.string().max(300).nullable() });
const params = { role: 'project-interviewer', system: 'sys', messages: [{ role: 'user' as const, content: 'hi' }], schema, maxOutputTokens: 1024, timeoutMs: 30000 };
const GOOD = JSON.stringify({ status: 'thin', follow_up: 'Who is it for?' });
const keyOf = (s: { headers: Record<string, unknown> }) => String(s.headers.authorization ?? s.headers['x-api-key']).replace('Bearer ', '');

describe('completeJson (fake provider only)', () => {
  let adminPool: Pool, admin: PoolClient, pool: Pool, opsPool: Pool, fake: FakeProvider;
  const kek = fakeKekSource();

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    fake = await new FakeProvider().start();
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), pool.end(), opsPool.end(), fake.stop()]);
  });
  afterEach(() => {
    fake.seen = [];
    fake.requestedHosts = [];
    vi.unstubAllEnvs();
  });

  /**
   * A tenant with a stored key. connect() refuses 'anthropic' until S11, so that row is written as a row sealed before
   * kinds existed: provider and kind set directly, the key re-sealed under the original AAD (version 1).
   */
  async function tenant(key: string, provider = 'ai_gateway', onCall?: () => void) {
    const t = await seedAccountWithMember(admin, 'owner');
    const httpClient = { validate: async () => ({ kind: 'ok' as const }) };
    await connect({ pool, platformOpsPool: opsPool, principal: t, httpClient, kek }, { provider: 'ai_gateway', key });
    if (provider !== 'ai_gateway') {
      const { id } = (await admin.query(`SELECT id FROM model_connections WHERE account_id = $1`, [t.accountId])).rows[0];
      const old = seal({ kek: kek.keyFor(1), aad: buildAad(t.accountId, id) }, key);
      await admin.query(
        `UPDATE model_connections SET provider = $2, credential_kind = $2, aad_version = 1, key_ciphertext = $3, key_nonce = $4, wrapped_dek = $5 WHERE account_id = $1`,
        [t.accountId, provider, old.ciphertext, old.nonce, old.wrappedDek],
      );
    }
    const ctx: ModelCallCtx = { pool, platformOpsPool: opsPool, principal: t, kek, fetchImpl: fake.fetchImpl(onCall) };
    return { ...t, ctx };
  }
  const status = async (id: string) => (await admin.query(`SELECT status FROM model_connections WHERE account_id = $1`, [id])).rows[0].status;

  it('happy path: both providers, constant host, right auth header, parsed value and usage', async () => {
    const gw = await tenant('vck_gatewaykey_0123456789');
    fake.reply(gatewayReply(GOOD));
    expect(await completeJson(gw.ctx, params)).toEqual({ value: { status: 'thin', follow_up: 'Who is it for?' }, usage: { inputTokens: 5, outputTokens: 3 } });
    const an = await tenant('sk-ant-api03-anthropickey_0123456789', 'anthropic');
    fake.reply(anthropicReply('```json\n' + GOOD + '\n```'));
    expect((await completeJson(an.ctx, params)).usage).toEqual({ inputTokens: 11, outputTokens: 7 });
    expect(fake.requestedHosts).toEqual(['ai-gateway.vercel.sh', 'api.anthropic.com']);
    expect(fake.seen.map((s) => s.path)).toEqual(['/v1/chat/completions', '/v1/messages']);
    expect(fake.seen.map(keyOf)).toEqual(['vck_gatewaykey_0123456789', 'sk-ant-api03-anthropickey_0123456789']);
    expect(JSON.parse(fake.seen[1]!.body)).toMatchObject({ max_tokens: 1024, system: 'sys' });
    expect(fake.seen[1]!.body).not.toMatch(/tools|stream/);
  });

  it('D#221 MC1: a stored key sealed for one kind does not open as another: a retagged row fails before any request leaves', async () => {
    const t = await tenant('vck_retagged_0123456789');
    await admin.query(`UPDATE model_connections SET provider = 'anthropic', credential_kind = 'anthropic' WHERE account_id = $1`, [t.accountId]);
    fake.reply(anthropicReply(GOOD));
    await expect(completeJson(t.ctx, params)).rejects.toThrow();
    expect(fake.seen).toHaveLength(0);
    expect(fake.requestedHosts).toHaveLength(0);
  });

  it('invalid output (not JSON, wrong schema) is "no follow-up", not an error, and is not retried', async () => {
    const gw = await tenant('vck_invalid_0123456789');
    for (const body of [gatewayReply('not json'), gatewayReply(JSON.stringify({ status: 'bogus', follow_up: null }))]) {
      fake.reply(body);
      expect((await completeJson(gw.ctx, params)).value).toBeNull();
    }
    expect(fake.seen).toHaveLength(2);
  });

  it('S2a: the account comes from ctx only -- each tenant sends its own key; a non-member principal gets NotFound', async () => {
    const [a, b] = [await tenant('vck_tenant_a_0123456789'), await tenant('vck_tenant_b_0123456789')];
    fake.reply(gatewayReply(GOOD));
    await completeJson(a.ctx, params);
    await completeJson(b.ctx, params);
    expect(fake.seen.map(keyOf)).toEqual(['vck_tenant_a_0123456789', 'vck_tenant_b_0123456789']);
    await expect(completeJson({ ...a.ctx, principal: { accountId: a.accountId, userId: b.userId } }, params)).rejects.toThrow(/no connection/);
    expect(fake.seen).toHaveLength(2);
  });

  it('S2b: two module instances across two tenants share no key state', async () => {
    const [a, b] = [await tenant('vck_double_a_0123456789'), await tenant('vck_double_b_0123456789')];
    fake.reply(gatewayReply(GOOD));
    vi.resetModules();
    const m1 = await import('../src/index.js');
    vi.resetModules();
    const m2 = await import('../src/index.js');
    expect(m1.completeJson).not.toBe(m2.completeJson);
    for (const [m, t] of [[m1, a], [m2, b], [m1, b], [m2, a]] as const) await m.completeJson(t.ctx, params);
    expect(fake.seen.map(keyOf)).toEqual(['vck_double_a_0123456789', 'vck_double_b_0123456789', 'vck_double_b_0123456789', 'vck_double_a_0123456789']);
  });

  it('S2c: a provider 400 that echoes the key yields a redacted, truncated error', async () => {
    const key = 'plain-key-with-no-known-shape-9876';
    const t = await tenant(key);
    for (const pad of [0, 480]) {
      // pad 480 puts the key across the 500-character cut: redaction must run before truncation.
      fake.reply({ error: 'x'.repeat(pad) + `bad key ${key} ` + 'y'.repeat(2000) }, 400);
      const err = (await completeJson(t.ctx, params).catch((e) => e)) as ModelCallError;
      expect(err).toBeInstanceOf(ModelCallError);
      const dump = `${err.message}${err.stack}${JSON.stringify(err)}`;
      expect(dump).not.toContain(key.slice(0, 8));
      expect(err.message.length).toBeLessThan(700);
      if (pad === 0) expect(err.message).toContain('[redacted]');
    }
  });

  it('S2e: a 302 to another origin fails and sends no second request', async () => {
    const other = await new FakeProvider().start();
    try {
      const t = await tenant('vck_redirect_0123456789');
      fake.handler = (_req, res) => res.writeHead(302, { location: `${other.origin}/steal` }).end();
      await expect(completeJson(t.ctx, params)).rejects.toMatchObject({ code: 'fetch_failed' });
      expect([fake.seen.length, other.seen.length]).toEqual([1, 0]);
    } finally {
      await other.stop();
    }
  });

  it('S2f: no checked-out connection during the provider call; a hung provider times out', async () => {
    let busy = -1;
    const t = await tenant('vck_timeout_0123456789', 'ai_gateway', () => (busy = pool.totalCount - pool.idleCount + (opsPool.totalCount - opsPool.idleCount)));
    fake.reply(gatewayReply(GOOD));
    await completeJson(t.ctx, params);
    expect(busy).toBe(0);
    fake.handler = () => undefined; // never answers
    const started = Date.now();
    await expect(completeJson(t.ctx, { ...params, timeoutMs: 150 })).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('S2g: a subscription (OAuth-token) credential is refused before any request', async () => {
    const t = await tenant('sk-ant-oat01-subscriptiontoken_0123456789');
    await expect(completeJson(t.ctx, params)).rejects.toMatchObject({ code: 'subscription_credential' });
    expect(fake.seen).toHaveLength(0);
  });

  it('S2h: FX_FORBID_MODEL_CALLS set + the real transport throws before touching the DB or the network', async () => {
    vi.stubEnv('FX_FORBID_MODEL_CALLS', '1');
    const t = await tenant('vck_forbid_0123456789');
    const spies = [vi.spyOn(pool, 'connect'), vi.spyOn(pool, 'query')];
    await expect(completeJson({ ...t.ctx, fetchImpl: undefined }, params)).rejects.toMatchObject({ code: 'forbidden' });
    spies.forEach((s) => expect(s).not.toHaveBeenCalled());
  });

  it('S2i: a provider 401/403 marks the connection broken; other failures do not', async () => {
    for (const code of [401, 403]) {
      const t = await tenant('vck_broken_0123456789');
      fake.reply({}, code);
      await expect(completeJson(t.ctx, params)).rejects.toMatchObject({ code: 'key_rejected' });
      expect(await status(t.accountId)).toBe('broken');
    }
    const t = await tenant('vck_flaky_0123456789');
    fake.reply({}, 500);
    await expect(completeJson(t.ctx, params)).rejects.toMatchObject({ code: 'http_error', status: 500 });
    expect(await status(t.accountId)).not.toBe('broken');
  });

  // PI-2b carries: a rotation reaches the next call, and a late 401 only ever blames the key it was sent with.
  const httpClient = { validate: async () => ({ kind: 'ok' as const }) };
  const rotate = (t: { accountId: string; userId: string }, key: string) =>
    connect({ pool, platformOpsPool: opsPool, principal: t, httpClient, kek }, { provider: 'ai_gateway', key });
  const brokenAt = async (id: string) => (await admin.query(`SELECT key_broken_at FROM accounts WHERE id = $1`, [id])).rows[0].key_broken_at;

  it('S2b (behavioural): a rotated key is the one sent on the next call; removing the key refuses the call before any request', async () => {
    const t = await tenant('vck_rotate_old_0123456789');
    fake.reply(gatewayReply(GOOD));
    await completeJson(t.ctx, params);
    await rotate(t, 'vck_rotate_new_0123456789');
    await completeJson(t.ctx, params);
    await rotate(t, 'vck_rotate_newer_0123456789');
    await completeJson(t.ctx, params);
    expect(fake.seen.map(keyOf)).toEqual(['vck_rotate_old_0123456789', 'vck_rotate_new_0123456789', 'vck_rotate_newer_0123456789']);
    await remove({ pool, platformOpsPool: opsPool, principal: t, httpClient, kek });
    await expect(completeJson(t.ctx, params)).rejects.toThrow(/no connection/);
    expect(fake.seen).toHaveLength(3);
  });

  it('S2i (late 401): the key is rotated while the call is in flight and the old key is then rejected: the new connection stays ok', async () => {
    const t = await tenant('vck_late_old_0123456789');
    fake.reply({}, 401);
    const inner = fake.fetchImpl();
    const ctx = {
      ...t.ctx,
      fetchImpl: (async (...a: Parameters<typeof fetch>) => {
        await rotate(t, 'vck_late_new_0123456789');
        return inner(...a);
      }) as typeof fetch,
    };
    await expect(completeJson(ctx, params)).rejects.toMatchObject({ code: 'key_rejected', status: 401 });
    expect(fake.seen.map(keyOf)).toEqual(['vck_late_old_0123456789']);
    expect(await status(t.accountId)).not.toBe('broken');
    expect(await brokenAt(t.accountId)).toBeNull();
    // The new key is the one in use, and a real 401 for it still breaks it.
    fake.reply({}, 401);
    await expect(completeJson(t.ctx, params)).rejects.toMatchObject({ code: 'key_rejected' });
    expect(fake.seen.map(keyOf)[1]).toBe('vck_late_new_0123456789');
    expect(await status(t.accountId)).toBe('broken');
    expect(await brokenAt(t.accountId)).not.toBeNull();
  });

  it('S2i (late 403): the connection is removed and a new one connected in flight: the new one stays ok', async () => {
    const t = await tenant('vck_gone_old_0123456789');
    fake.reply({}, 403);
    const inner = fake.fetchImpl();
    const ctx = {
      ...t.ctx,
      fetchImpl: (async (...a: Parameters<typeof fetch>) => {
        await remove({ pool, platformOpsPool: opsPool, principal: t, httpClient, kek });
        await rotate(t, 'vck_gone_new_0123456789');
        return inner(...a);
      }) as typeof fetch,
    };
    await expect(completeJson(ctx, params)).rejects.toMatchObject({ code: 'key_rejected', status: 403 });
    expect(await status(t.accountId)).not.toBe('broken');
    expect(await brokenAt(t.accountId)).toBeNull();
  });

  // D#483 S5-k2: the out-of-credit answers on the one-call path. One fixture per provider shape, the same ones the classifier and runner tests use.
  const row = async (id: string) => (await admin.query(`SELECT status, last_error_code FROM model_connections WHERE account_id = $1`, [id])).rows[0];
  it.each(CREDITS_EXHAUSTED_ANSWERS)('S5-k2: $name gives credits_exhausted, records the connection for credits, and is not a bad key or a plain http_error', async (answer) => {
    const t = await tenant(`vck_credits_${answer.provider}_0123456789`);
    fake.reply(answer.body, answer.status);
    await expect(completeJson(t.ctx, params)).rejects.toMatchObject({ code: 'credits_exhausted', status: answer.status });
    expect(await row(t.accountId)).toEqual({ status: 'broken', last_error_code: 'credits_exhausted' });
    // Not the key failure: the account is not stopped.
    const acct = (await admin.query(`SELECT key_broken_at FROM accounts WHERE id = $1`, [t.accountId])).rows[0];
    expect(acct.key_broken_at).toBeNull();
    expect(fake.seen).toHaveLength(1);
  });

  it.each(NOT_CREDITS_ANSWERS)('S5-k2: $name does not mark the connection for credits', async (answer) => {
    const t = await tenant(`vck_notcredits_${answer.provider}_${answer.status}_0123456789`);
    fake.reply(answer.body, answer.status);
    await expect(completeJson(t.ctx, params)).rejects.toThrow();
    expect((await row(t.accountId)).last_error_code).not.toBe('credits_exhausted');
  });
  it('PI-4 carry 3: thinking-off is sent only when asked, in each provider shape, and an empty reply is a failure that carries what it was billed', async () => {
    const gw = await tenant('vck_thinkgw_0123456789');
    fake.reply(gatewayReply(GOOD));
    await completeJson(gw.ctx, params);
    await completeJson(gw.ctx, { ...params, thinking: 'off' });
    expect(JSON.parse(fake.seen[0]!.body)).not.toHaveProperty('reasoning');
    expect(JSON.parse(fake.seen[1]!.body)).toMatchObject({ reasoning: { enabled: false } });
    const an = await tenant('sk-ant-api03-thinkkey_0123456789', 'anthropic');
    fake.reply(anthropicReply(GOOD));
    await completeJson(an.ctx, params);
    await completeJson(an.ctx, { ...params, thinking: 'off' });
    expect(JSON.parse(fake.seen[2]!.body)).not.toHaveProperty('thinking');
    expect(JSON.parse(fake.seen[3]!.body)).toMatchObject({ thinking: { type: 'disabled' } });
    fake.reply(anthropicReply('  '));
    await expect(completeJson(an.ctx, params)).rejects.toMatchObject({ code: 'empty_reply', usage: { inputTokens: 11, outputTokens: 7 } });
    fake.reply(gatewayReply(''));
    await expect(completeJson(gw.ctx, params)).rejects.toMatchObject({ code: 'empty_reply' });
  });

  // PI-4a fix: a billed reply with no readable text is never booked as free.
  it('a reply with no readable text throws empty_reply carrying the REPORTED usage, in both provider shapes', async () => {
    const gw = await tenant('vck_nulltext_0123456789');
    const an = await tenant('sk-ant-api03-nulltext_0123456789', 'anthropic');
    const gwUsage = { prompt_tokens: 500, completion_tokens: 1024 };
    const cases: Array<[typeof gw, unknown, { inputTokens: number; outputTokens: number }]> = [
      [gw, { choices: [{ message: { content: null, reasoning: 'thinking it over' } }], usage: gwUsage }, { inputTokens: 500, outputTokens: 1024 }],
      [gw, { choices: [{ message: { content: { not: 'a string' } } }], usage: gwUsage }, { inputTokens: 500, outputTokens: 1024 }],
      [gw, { choices: [], usage: gwUsage }, { inputTokens: 500, outputTokens: 1024 }],
      [gw, gatewayReply(''), { inputTokens: 5, outputTokens: 3 }],
      [an, { content: null, usage: { input_tokens: 40, output_tokens: 900 } }, { inputTokens: 40, outputTokens: 900 }],
      [an, { content: [{ type: 'thinking', thinking: 'hmm' }], usage: { input_tokens: 40, output_tokens: 900 } }, { inputTokens: 40, outputTokens: 900 }],
      [an, { content: [{ type: 'text', text: 7 }], usage: { input_tokens: 40, output_tokens: 900 } }, { inputTokens: 40, outputTokens: 900 }],
      [an, anthropicReply(''), { inputTokens: 11, outputTokens: 7 }],
    ];
    for (const [t, body, usage] of cases) {
      fake.reply(body);
      await expect(completeJson(t.ctx, params)).rejects.toMatchObject({ code: 'empty_reply', usage });
    }
  });

  // PI-4a fix round 2: usage the provider did not fully report is unknown (null), never zero or half-zero.
  it('a reply WITH text but missing, partial or unreadable usage returns usage null; a full count is passed through', async () => {
    const gw = await tenant('vck_nousage_0123456789');
    const an = await tenant('sk-ant-api03-nousage_0123456789', 'anthropic');
    const gwText = (usage?: unknown) => ({ choices: [{ message: { content: GOOD } }], ...(usage === undefined ? {} : { usage }) });
    const anText = (usage?: unknown) => ({ content: [{ type: 'text', text: GOOD }], ...(usage === undefined ? {} : { usage }) });
    const cases: Array<[typeof gw, unknown]> = [
      [gw, gwText()],
      [gw, gwText({ prompt_tokens: 500 })],
      [gw, gwText({ completion_tokens: 9 })],
      [gw, gwText({ prompt_tokens: '500', completion_tokens: '9' })],
      [gw, gwText('lots')],
      [an, anText()],
      [an, anText({ input_tokens: 40 })],
      [an, anText({ output_tokens: 9 })],
      [an, anText({ input_tokens: '500', output_tokens: '9' })],
    ];
    for (const [t, body] of cases) {
      fake.reply(body);
      const r = await completeJson(t.ctx, params);
      expect(r.value).toEqual({ status: 'thin', follow_up: 'Who is it for?' });
      expect(r.usage).toBeNull();
    }
    fake.reply(gwText({ prompt_tokens: 500, completion_tokens: 9 }));
    expect((await completeJson(gw.ctx, params)).usage).toEqual({ inputTokens: 500, outputTokens: 9 });
    fake.reply(anText({ input_tokens: 40, output_tokens: 9 }));
    expect((await completeJson(an.ctx, params)).usage).toEqual({ inputTokens: 40, outputTokens: 9 });
  });

  it('empty text with a partial or string usage throws empty_reply with NO usage, so the caller holds the worst case', async () => {
    const gw = await tenant('vck_partialempty_0123456789');
    const an = await tenant('sk-ant-api03-partialempty_0123456789', 'anthropic');
    const bodies: Array<[typeof gw, unknown]> = [
      [gw, { choices: [{ message: { content: null } }], usage: { prompt_tokens: 500 } }],
      [gw, { choices: [{ message: { content: '' } }], usage: { prompt_tokens: '500', completion_tokens: '9' } }],
      [an, { content: [], usage: { output_tokens: 9 } }],
      [an, { content: [{ type: 'text', text: ' ' }], usage: { input_tokens: '40', output_tokens: '9' } }],
    ];
    for (const [t, body] of bodies) {
      fake.reply(body);
      const err = await completeJson(t.ctx, params).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'empty_reply' });
      expect((err as { usage?: unknown }).usage).toBeUndefined();
    }
  });

  it('an envelope that cannot be read at all is empty_reply with NO usage (unknown, so the caller holds the worst case, never zero)', async () => {
    const gw = await tenant('vck_unreadable_0123456789');
    const an = await tenant('sk-ant-api03-unreadable_0123456789', 'anthropic');
    const raws: Array<[typeof gw, string]> = [[gw, '<html>bad gateway</html>'], [an, 'not json'], [gw, 'null'], [gw, '[]'], [an, '{"content":[],"usage":"lots"}']];
    for (const [t, raw] of raws) {
      fake.handler = (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(raw);
      const err = await completeJson(t.ctx, params).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'empty_reply' });
      expect((err as { usage?: unknown }).usage).toBeUndefined();
    }
  });
});

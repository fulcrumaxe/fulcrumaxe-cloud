import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { buildAad, connect, seal } from '@fx/model-connection';
import { fakeKekSource } from '../../model-connection/test/helpers/fakeKek.js';
import { seedAccountWithMember } from '../../model-connection/test/helpers/seed.js';
import { ModelCallError, pricedModelOf, visionTurn, visionWorstCaseUsage, VISION_IMAGE_TOKENS, VISION_MODEL, type ModelCallCtx, type VisionTurnParams } from '../src/index.js';
import { startVisionGateway, visionReply, type VisionGateway } from './helpers/visionGateway.js';

const KEY = ['vck', 'sentinel', '0'.repeat(16)].join('_');
const params: VisionTurnParams = {
  role: 'visual-qa',
  system: 'sys',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', mediaType: 'image/png', base64: 'iVBORw0KGgo=' }] }],
  tools: [{ name: 'zoom', description: 'zoom in', input_schema: { type: 'object', properties: { width: { type: 'number' } } } }],
  maxOutputTokens: 1024,
  timeoutMs: 20000,
};

describe('visionTurn (strict local TLS gateway only; no real network)', () => {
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

  async function tenant(provider: 'ai_gateway' | 'anthropic' = 'ai_gateway') {
    const t = await seedAccountWithMember(admin, 'owner');
    await connect({ pool, platformOpsPool: opsPool, principal: t, httpClient: { validate: async () => ({ kind: 'ok' as const }) }, kek }, { provider: 'ai_gateway', key: KEY });
    if (provider !== 'ai_gateway') {
      const { id } = (await admin.query(`SELECT id FROM model_connections WHERE account_id = $1`, [t.accountId])).rows[0];
      const old = seal({ kek: kek.keyFor(1), aad: buildAad(t.accountId, id) }, KEY);
      await admin.query(`UPDATE model_connections SET provider = $2, credential_kind = $2, aad_version = 1, key_ciphertext = $3, key_nonce = $4, wrapped_dek = $5 WHERE account_id = $1`, [t.accountId, provider, old.ciphertext, old.nonce, old.wrappedDek]);
    }
    const ctx: ModelCallCtx = { pool, platformOpsPool: opsPool, principal: t, kek, fetchImpl: gw.transport };
    return { ...t, ctx };
  }

  it('sends one strict request to the gateway with the training opt-out and returns text, tool calls, usage and the routing object', async () => {
    const t = await tenant();
    gw.replies.push(visionReply({ text: 'found it', toolCalls: [{ id: 'c1', name: 'zoom', args: { width: 390 } }] }));
    const out = await visionTurn(t.ctx, params);
    expect(out).toMatchObject({ text: 'found it', toolCalls: [{ id: 'c1', name: 'zoom', input: { width: 390 } }], usage: { inputTokens: 100, outputTokens: 20 } });
    expect(out.routing).toEqual({ gateway: { routing: { finalProvider: 'deepinfra', attempts: [{ provider: 'deepinfra', success: true }] } } });
    expect(gw.calls).toHaveLength(1);
    const c = gw.calls[0]!;
    expect([c.method, c.path, c.headers.authorization]).toEqual(['POST', '/v1/chat/completions', `Bearer ${KEY}`]);
    expect(c.body).toMatchObject({ model: VISION_MODEL, max_tokens: 1024, providerOptions: { gateway: { disallowPromptTraining: true } } });
    expect(c.bodyText).toContain('"image_url":{"url":"data:image/png;base64,iVBORw0KGgo="}');
    expect(c.bodyText).not.toMatch(/zeroDataRetention/i);
  });

  it('every call of a run carries the opt-out (and never zeroDataRetention), including the one that follows a tool result', async () => {
    const t = await tenant();
    gw.replies.push(visionReply({ toolCalls: [{ id: 'c1', name: 'zoom', args: { width: 390 } }] }), visionReply({ text: 'done' }));
    const first = await visionTurn(t.ctx, params);
    await visionTurn(t.ctx, { ...params, messages: [...params.messages, { role: 'assistant', text: '', toolCalls: first.toolCalls }, { role: 'tool', toolCallId: 'c1', content: 'ok' }] });
    expect(gw.calls).toHaveLength(2);
    for (const c of gw.calls) {
      expect((c.body!.providerOptions as { gateway: { disallowPromptTraining: unknown } }).gateway.disallowPromptTraining).toBe(true);
      expect(c.bodyText).not.toMatch(/zeroDataRetention/i);
    }
    expect(gw.calls[1]!.body!.messages).toHaveLength(4);
  });

  it('a gateway that has no provider for the privacy setting ends in no_training_provider after exactly one request, with no retry and no request without the flag', async () => {
    const t = await tenant();
    gw.replies.push({ status: 404, json: { error: { message: 'No providers available for model deepseek/deepseek-v4-flash-vision-exp that satisfy the privacy setting (disallowPromptTraining)', type: 'invalid_request_error' } } });
    await expect(visionTurn(t.ctx, params)).rejects.toMatchObject({ name: 'ModelCallError', code: 'no_training_provider' });
    expect(gw.calls).toHaveLength(1);
    expect(gw.unscripted).toBe(0);
    expect(gw.calls.every((c) => c.body?.providerOptions !== undefined)).toBe(true);
  });

  it('a rejected key is key_rejected after one request and breaks the connection', async () => {
    const t = await tenant();
    gw.replies.push({ status: 401, json: { error: { message: 'bad key', type: 'authentication_error' } } });
    await expect(visionTurn(t.ctx, params)).rejects.toMatchObject({ code: 'key_rejected', status: 401 });
    expect(gw.calls).toHaveLength(1);
    expect((await admin.query(`SELECT status FROM model_connections WHERE account_id = $1`, [t.accountId])).rows[0].status).not.toBe('active');
  });

  it('an anthropic connection makes no provider call at all', async () => {
    const t = await tenant('anthropic');
    gw.replies.push(visionReply({ text: 'never' }));
    await expect(visionTurn(t.ctx, params)).rejects.toMatchObject({ code: 'unsupported_provider' });
    expect(gw.calls).toHaveLength(0);
  });

  it('no connection at all makes no provider call', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    await expect(visionTurn({ pool, platformOpsPool: opsPool, principal: t, kek, fetchImpl: gw.transport }, params)).rejects.toThrow();
    expect(gw.calls).toHaveLength(0);
  });

  it('a forced provider error that echoes the key never leaks it: not in the thrown message, nor anywhere on the error', async () => {
    const t = await tenant();
    gw.replies.push({ status: 500, text: `upstream blew up while using ${KEY} for the request` });
    const err = await visionTurn(t.ctx, params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelCallError);
    expect(JSON.stringify({ m: (err as Error).message, s: (err as Error).stack, c: (err as ModelCallError).code })).not.toContain(KEY);
    expect((err as ModelCallError).message).toContain('HTTP 500');
    expect(gw.calls).toHaveLength(1);
  });

  it('reports usage as null when the reply has none, and routing as null when it has none (unknown, never zero or invented)', async () => {
    const t = await tenant();
    gw.replies.push(visionReply({ text: 'x', usage: null, meta: null }));
    expect(await visionTurn(t.ctx, params)).toEqual({ text: 'x', toolCalls: [], usage: null, routing: null });
  });

  it('refuses before touching the database when real model calls are forbidden and no transport is injected', async () => {
    const t = await tenant();
    await expect(visionTurn({ ...t.ctx, fetchImpl: undefined }, params)).rejects.toMatchObject({ code: 'forbidden' });
    expect(gw.calls).toHaveLength(0);
  });

  it('prices the model under its own row only, and counts an image at a fixed allowance rather than its bytes', () => {
    expect(pricedModelOf('ai_gateway', VISION_MODEL)).toBe('deepseek-v4-flash-vision');
    expect(pricedModelOf('ai_gateway', 'deepseek/some-other-model')).toBeNull();
    expect(pricedModelOf('anthropic', VISION_MODEL)).toBeNull();
    const big = { ...params, messages: [{ role: 'user' as const, content: [{ type: 'image' as const, mediaType: 'image/png' as const, base64: 'A'.repeat(500_000) }] }] };
    const w = visionWorstCaseUsage(big);
    expect(w.outputTokens).toBe(1024);
    expect(w.inputTokens).toBeGreaterThanOrEqual(VISION_IMAGE_TOKENS);
    expect(w.inputTokens).toBeLessThan(VISION_IMAGE_TOKENS + 2000);
  });

  it('visionTurn reaches the key only through keyUse (no keyAccess import of its own, no direct fetch)', () => {
    const src = readFileSync(new URL('../src/visionTurn.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/keyAccess|withOpenedKey/);
    expect(src).not.toMatch(/\bfetch\(/);
    expect(src).toContain('callWithKeyBuilt');
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { buildAad, connect, getStatus, seal } from '@fx/model-connection';
import { visionTurn, type ModelCallCtx } from '@fx/model-call';
import { fakeKekSource } from '../../model-connection/test/helpers/fakeKek.js';
import { seedAccountWithMember } from '../../model-connection/test/helpers/seed.js';
import { NO_TRAINING_PROVIDER_400, startVisionGateway, visionReply, type VisionGateway } from '../../model-call/test/helpers/visionGateway.js';
import { runVisualQa, type CapturePort, type RunPorts, type Shot, type UrlPolicy, type Width } from '../src/index.js';

// Counts how many times the key is opened: the real function, wrapped.
const opened = vi.hoisted(() => ({ n: 0 }));
vi.mock('@fx/model-connection/keyAccess', async (orig) => {
  const real = (await orig()) as { withOpenedKey: (...a: unknown[]) => Promise<unknown> };
  return { ...real, withOpenedKey: (...a: unknown[]) => ((opened.n += 1), real.withOpenedKey(...a)) };
});

const KEY = ['vck', 'sentinel', '0'.repeat(16)].join('_');
const URL_OK = 'https://forge.fulcrumaxe.dev/';
const POLICY: UrlPolicy = { allowedHosts: ['forge.fulcrumaxe.dev'], lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
const BUG = { title: 'Menu overlaps logo', severity: 'high', width: 820, box: { x: 10, y: 10, w: 200, h: 60 }, note: 'The menu covers the logo.' };
const tool = (name: string, args: unknown, id = `c-${name}`) => visionReply({ toolCalls: [{ id, name, args }] });

describe('a whole Visual QA run through the real key path (strict local TLS gateway, no real network)', () => {
  let adminPool: Pool, admin: PoolClient, pool: Pool, opsPool: Pool, gw: VisionGateway;
  const kek = fakeKekSource();
  const realFetch = globalThis.fetch;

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
  beforeEach(() => {
    opened.n = 0;
    // Any call that reaches the global fetch instead of the injected transport is a real network call: make it fail loudly.
    globalThis.fetch = (() => {
      throw new Error('REAL NETWORK CALL ATTEMPTED');
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    gw.calls = [];
    gw.replies = [];
    gw.unscripted = 0;
  });

  async function setup(kind: 'ai_gateway' | 'anthropic' | 'openai_api_key' | 'none' = 'ai_gateway') {
    const principal = await seedAccountWithMember(admin, 'owner');
    const connCtx = { pool, platformOpsPool: opsPool, principal, httpClient: { validate: async () => ({ kind: 'ok' as const }) }, kek };
    if (kind !== 'none') {
      if (kind === 'openai_api_key') await connect(connCtx, { provider: 'openai', key: 'sk-proj-openai-1' });
      else await connect(connCtx, { provider: 'ai_gateway', key: KEY });
      if (kind === 'anthropic') {
        const { id } = (await admin.query(`SELECT id FROM model_connections WHERE account_id = $1`, [principal.accountId])).rows[0];
        const old = seal({ kek: kek.keyFor(1), aad: buildAad(principal.accountId, id) }, KEY);
        await admin.query(`UPDATE model_connections SET provider = $2, credential_kind = $2, aad_version = 1, key_ciphertext = $3, key_nonce = $4, wrapped_dek = $5 WHERE account_id = $1`, [principal.accountId, kind, old.ciphertext, old.nonce, old.wrappedDek]);
      }
    }
    const ctx: ModelCallCtx = { pool, platformOpsPool: opsPool, principal, kek, fetchImpl: gw.transport };
    const sandboxArgs: string[] = [];
    const logs: string[] = [];
    const holds: number[] = [];
    const settles: number[] = [];
    const shot = (width: Width): Shot => ({ width, mediaType: 'image/png', base64: 'iVBORw0KGgo=', size: { w: width, h: 1200 }, title: 'Home' });
    const capture: CapturePort = {
      capture: async (w) => (sandboxArgs.push(JSON.stringify(['capture', w])), shot(w)),
      zoom: async (w, r) => (sandboxArgs.push(JSON.stringify(['zoom', w, r])), shot(w)),
      linkAt: async (w, x, y) => (sandboxArgs.push(JSON.stringify(['linkAt', w, x, y])), null),
      click: async (w, x, y) => (sandboxArgs.push(JSON.stringify(['click', w, x, y])), shot(w)),
    };
    const ports: RunPorts = {
      connection: async () => {
        const s = await getStatus(connCtx);
        return s === null ? 'none' : s.provider === 'ai_gateway' ? 'ai_gateway' : 'other';
      },
      isPriced: () => true,
      costMicroUsd: (u) => Math.round(u.inputTokens * 0.22 + u.outputTokens * 0.65),
      hold: async (worst) => (holds.push(worst), { settle: async (actual) => void settles.push(actual) }),
      vision: (p) => visionTurn(ctx, p),
      capture,
      now: () => Date.now(),
      log: (line) => void logs.push(line),
    };
    return { ...principal, ports, sandboxArgs, logs, holds, settles };
  }

  it('a full run: every call carries the opt-out, the key is opened once per step, and it appears nowhere it should not', async () => {
    const t = await setup();
    gw.replies.push(tool('zoom', { width: 390, region: { x: 0, y: 0, w: 100, h: 50 } }), tool('recapture', { width: 820 }), tool('report_bugs', { bugs: [BUG] }));
    const r = await runVisualQa(t.ports, URL_OK, POLICY);
    expect(r).toMatchObject({ status: 'ok', steps: 3, bugs: [BUG] });
    expect(r.privacy).toEqual([1, 2, 3].map(() => ({ provider: 'deepinfra', attempts: [{ provider: 'deepinfra', success: true }] })));
    expect(gw.calls).toHaveLength(3);
    for (const c of gw.calls) {
      expect((c.body!.providerOptions as { gateway: { disallowPromptTraining: unknown } }).gateway.disallowPromptTraining).toBe(true);
      expect(c.bodyText).not.toMatch(/zeroDataRetention/i);
      expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
    }
    expect(opened.n).toBe(r.steps);
    expect(t.holds).toHaveLength(3);
    expect(t.settles).toHaveLength(3);
    const seen = JSON.stringify([r, t.logs, t.sandboxArgs, t.holds, t.settles]);
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain('vck_');
  });

  it('a gateway with no provider for the privacy setting ends refused_no_training after exactly one request', async () => {
    const t = await setup();
    gw.replies.push(NO_TRAINING_PROVIDER_400, tool('report_bugs', { bugs: [BUG] }));
    const r = await runVisualQa(t.ports, URL_OK, POLICY);
    expect(r).toMatchObject({ status: 'refused_no_training', bugs: [], steps: 1 });
    expect(gw.calls).toHaveLength(1);
    expect(gw.calls[0]!.body!.providerOptions).toEqual({ gateway: { disallowPromptTraining: true } });
    expect(gw.replies).toHaveLength(1);
    expect(opened.n).toBe(1);
    expect(t.settles).toEqual([0]);
  });

  it('a normal reply with no routing metadata at all is a finished run: the guarantee is the flag the gateway enforces', async () => {
    const t = await setup();
    gw.replies.push(visionReply({ toolCalls: [{ id: 'c1', name: 'report_bugs', args: { bugs: [BUG] } }], meta: null }));
    const r = await runVisualQa(t.ports, URL_OK, POLICY);
    expect(r).toMatchObject({ status: 'ok' });
    expect(r.bugs).toHaveLength(1);
    expect(r.privacy).toEqual([{ provider: null, attempts: null }]);
    expect(gw.calls).toHaveLength(1);
    expect(gw.calls[0]!.body!.providerOptions).toEqual({ gateway: { disallowPromptTraining: true } });
  });

  it('a rejected key is key_rejected after one request', async () => {
    const t = await setup();
    gw.replies.push({ status: 401, json: { error: { message: 'bad key', type: 'authentication_error' } } });
    expect(await runVisualQa(t.ports, URL_OK, POLICY)).toMatchObject({ status: 'key_rejected', bugs: [], steps: 1 });
    expect(gw.calls).toHaveLength(1);
  });

  it.each(['none', 'anthropic', 'openai_api_key'] as const)('with %s connected, needs_gateway_key: no request, no hold, no capture', async (kind) => {
    const t = await setup(kind);
    gw.replies.push(tool('report_bugs', { bugs: [] }));
    const r = await runVisualQa(t.ports, URL_OK, POLICY);
    expect(r).toMatchObject({ status: 'needs_gateway_key', steps: 0 });
    expect([gw.calls.length, t.holds.length, t.sandboxArgs.length, opened.n]).toEqual([0, 0, 0, 0]);
  });

  it('a provider error that echoes the key leaves it in no result, log line or sandbox argument', async () => {
    const t = await setup();
    gw.replies.push({ status: 500, text: `upstream failure for ${KEY}` });
    const r = await runVisualQa(t.ports, URL_OK, POLICY);
    expect(r.status).toBe('model_error');
    expect(JSON.stringify([r, t.logs, t.sandboxArgs])).not.toContain(KEY);
    expect(gw.calls).toHaveLength(1);
  });

  it('the key is gone mid-run: the next step fails needs_gateway_key and settles only what was used', async () => {
    const t = await setup();
    gw.replies.push(tool('recapture', { width: 390 }), tool('report_bugs', { bugs: [BUG] }));
    const inner = t.ports.vision;
    t.ports.vision = async (p) => {
      if (gw.calls.length === 1) await admin.query(`DELETE FROM model_connections WHERE account_id = $1`, [t.accountId]);
      return inner(p);
    };
    const r = await runVisualQa(t.ports, URL_OK, POLICY);
    expect(r).toMatchObject({ status: 'needs_gateway_key', bugs: [], steps: 2 });
    expect(gw.calls).toHaveLength(1);
    expect(t.settles.at(-1)).toBe(0);
  });

  it('runs under FX_FORBID_MODEL_CALLS with the global fetch unreachable', async () => {
    expect(process.env.FX_FORBID_MODEL_CALLS).toBe('1');
    const t = await setup();
    gw.replies.push(tool('report_bugs', { bugs: [] }));
    expect((await runVisualQa(t.ports, URL_OK, POLICY)).status).toBe('ok');
    t.ports.vision = (p) => visionTurn({ pool, platformOpsPool: opsPool, principal: t, kek }, p);
    await expect(runVisualQa(t.ports, URL_OK, POLICY)).resolves.toMatchObject({ status: 'model_error' });
    expect(gw.calls).toHaveLength(1);
  });
});

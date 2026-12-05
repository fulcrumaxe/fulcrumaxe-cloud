import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { resolveSurfaces } from '@fx/features/src/surfaces.js';
import { handleApiRequest } from '../src/handler.js';
import { surfaceOfOperation } from '../src/routeSurfaces.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import { ROUTES } from '../src/routes/index.js';
import { assistantDeps } from '../src/routes/assistant.js';
import { labsVisualQaDeps } from '../src/routes/labs-visual-qa.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { startVisionGateway, visionReply, type VisionGateway } from '../../model-call/test/helpers/visionGateway.js';
import { planData, startWorld, usePlanData, type Person } from './helpers/assistantWorld.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const META = { gateway: { routing: { finalProvider: 'deepinfra', attempts: [{ provider: 'deepinfra', success: true }] } } };
const snapshot = (deployEnv: 'dev' | 'production') => ({ surfaces: resolveSurfaces({ deployEnv }), fallback: false });

/** The Visual QA live probe route through the real dispatcher, real Postgres and a strict local TLS gateway (no real model call, no real network). */
describe('Visual QA live probe route [pg]', () => {
  let world: Awaited<ReturnType<typeof startWorld>>;
  let gw: VisionGateway;

  const priced = (withRow = true) => {
    const d = planData({ cap: null });
    if (withRow) d.pricing.claude['deepseek-v4-flash-vision'] = { inputUsdPerMTok: 0.22, outputUsdPerMTok: 0.65, cacheWriteUsdPerMTok: 0.22, cacheReadUsdPerMTok: 0.22, cacheRatesProvisional: true };
    usePlanData(d);
  };
  const probe = async (who: Person | { bearer: string } | null) => {
    const h = new Headers();
    if (who && 'cookie' in who) h.set('cookie', who.cookie);
    if (who && 'bearer' in who) h.set('authorization', `Bearer ${who.bearer}`);
    const res = await handleApiRequest(new Request('http://localhost/api/v1/labs/visual-qa/probe', { method: 'POST', headers: h }), world.app, world.ops, ROUTES);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text || '{}') as Json };
  };
  const audits = async (p: Person) => (await world.admin.query(`SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'labs.visual_qa_probe'`, [p.accountId])).rows.map((r) => r.payload as Json);
  /** A person whose key the fake gateway knows. */
  const person = async (o: Parameters<typeof world.person>[0] = {}) => {
    const p = await world.person(o);
    gw.knownKeys.add(p.key);
    return p;
  };

  beforeAll(async () => {
    world = await startWorld();
    gw = await startVisionGateway([]);
    labsVisualQaDeps.kek = assistantDeps.kek;
    labsVisualQaDeps.platformOpsPool = world.ops;
    labsVisualQaDeps.fetchImpl = gw.transport;
  });
  afterAll(async () => {
    delete labsVisualQaDeps.kek;
    delete labsVisualQaDeps.platformOpsPool;
    delete labsVisualQaDeps.fetchImpl;
    usePlanData(undefined);
    await gw.close();
    await world.stop();
  });
  afterEach(() => {
    gw.calls = [];
    gw.replies = [];
    gw.unscripted = 0;
    surfaceGateDeps.surfaceOf = () => 'always';
    surfaceGateDeps.read = async () => snapshot('dev');
  });

  it('sends one call with the training opt-out and never zeroDataRetention, returns the metadata as received, and never holds the key', async () => {
    priced();
    const p = await person();
    gw.replies.push(visionReply({ text: 'a white pixel', meta: META, usage: { prompt_tokens: 120, completion_tokens: 9 } }));
    const r = await probe(p);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ status: 200, provider_metadata: META, usage: { input_tokens: 120, output_tokens: 9 } });
    expect(gw.calls).toHaveLength(1);
    const sent = gw.calls[0]!;
    expect(sent.body?.model).toBe('deepseek/deepseek-v4-flash-vision-exp');
    expect(sent.body?.providerOptions).toEqual({ gateway: { disallowPromptTraining: true } });
    expect(sent.bodyText).not.toContain('zeroDataRetention');
    expect(sent.headers['authorization']).toBe(`Bearer ${p.key}`);
    // The key is in the one request to the gateway and nowhere else.
    expect(r.text).not.toContain(p.key);
    const rows = await audits(p);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ model: 'deepseek/deepseek-v4-flash-vision-exp', status: 200, input_tokens: 120, output_tokens: 9 });
    expect(JSON.stringify(rows)).not.toContain(p.key);
  });

  it('answers a refusal as a result with the gateway words, and the key echoed by the gateway never comes back', async () => {
    priced();
    const p = await person();
    gw.replies.push({ status: 400, json: { error: { message: `No providers that disallow prompt training available for model: deepseek/deepseek-v4-flash-vision-exp (key ${p.key})`, type: 'invalid_request_error' } } });
    const r = await probe(p);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 400, provider_metadata: null, usage: null });
    expect(r.json.refusal_message).toContain('No providers that disallow prompt training available');
    expect(r.text).not.toContain(p.key);
    expect(JSON.stringify(await audits(p))).not.toContain(p.key);
    expect(gw.calls).toHaveLength(1);
  });

  it('a gateway that rejects the key is a result with a fixed sentence, not an echo', async () => {
    priced();
    const p = await person();
    gw.knownKeys.delete(p.key);
    const r = await probe(p);
    expect(r.json).toMatchObject({ status: 401, refusal_message: 'The gateway rejected the connected key.' });
    expect(r.text).not.toContain(p.key);
  });

  it('with no key connected the answer is the plain message and nothing is sent', async () => {
    priced();
    const p = await person({ provider: null });
    const r = await probe(p);
    expect(r.status).toBe(409);
    expect(r.json.error).toMatchObject({ code: 'needs_gateway_key', message: 'Connect an AI Gateway model key in the Model Key app to run the live probe.' });
    expect(gw.calls).toHaveLength(0);
    expect(await audits(p)).toHaveLength(0);
  });

  it('with a key of another kind the answer says so and nothing is sent', async () => {
    priced();
    const p = await person({ provider: 'anthropic' });
    const r = await probe(p);
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('needs_gateway_key');
    expect(r.json.error.message).toContain('cannot run this model');
    expect(gw.calls).toHaveLength(0);
  });

  it('refuses with unpriced_model, before any call, when the model has no price row', async () => {
    priced(false);
    const p = await person();
    const r = await probe(p);
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('unpriced_model');
    expect(gw.calls).toHaveLength(0);
    expect(await audits(p)).toHaveLength(0);
  });

  it('allows three probes an hour per account and refuses the fourth with 429 before any call', async () => {
    priced();
    const p = await person();
    for (let i = 0; i < 3; i++) {
      gw.replies.push(visionReply({ text: 'x', meta: META }));
      expect((await probe(p)).status).toBe(200);
    }
    const fourth = await probe(p);
    expect(fourth.status).toBe(429);
    expect(gw.calls).toHaveLength(3);
    // Another account has its own budget.
    const other = await person();
    gw.replies.push(visionReply({ text: 'x', meta: META }));
    expect((await probe(other)).status).toBe(200);
  });

  it('refuses a member (403), a token (403) and no credential (401), with no call', async () => {
    priced();
    const owner = await person();
    const member = await world.addMember(owner, 'member');
    expect((await probe(member)).status).toBe(403);
    expect((await probe(null)).status).toBe(401);
    const plaintext = generateToken();
    await insertApiToken(world.app, { accountId: owner.accountId, createdBy: owner.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    expect((await probe({ bearer: plaintext })).status).toBe(403);
    expect(gw.calls).toHaveLength(0);
    expect(await audits(owner)).toHaveLength(0);
  });

  it('an admin may run it', async () => {
    priced();
    const owner = await person();
    const admin = await world.addMember(owner, 'admin');
    gw.replies.push(visionReply({ text: 'x', meta: META }));
    expect((await probe(admin)).status).toBe(200);
  });

  it('answers 404 surface_off with labs off, before any call, key read or audit', async () => {
    priced();
    // The real classification and a production-default reader, the way the dispatcher's own gate runs.
    surfaceGateDeps.surfaceOf = surfaceOfOperation;
    surfaceGateDeps.read = async () => snapshot('production');
    const p = await person();
    const r = await probe(p);
    expect(r.status).toBe(404);
    expect(r.json.error).toMatchObject({ code: 'surface_off', message: 'This feature is not part of your workspace yet.' });
    expect(gw.calls).toHaveLength(0);
    expect(await audits(p)).toHaveLength(0);
  });

  it('a gateway that echoes the key inside a 200 reply never gets it past the server', async () => {
    priced();
    const p = await person();
    gw.replies.push(visionReply({ text: 'x', meta: { gateway: { routing: { finalProvider: 'deepinfra', note: `echo ${p.key} end` } } } }));
    const r = await probe(p);
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(p.key);
    expect(r.json.provider_metadata.gateway.routing.finalProvider).toBe('deepinfra');
    expect(JSON.stringify(await audits(p))).not.toContain(p.key);
  });

  it('with no usage in the reply the audit row books the worst case, flagged', async () => {
    priced();
    const p = await person();
    gw.replies.push(visionReply({ text: 'x', meta: META, usage: null }));
    const r = await probe(p);
    expect(r.json).toMatchObject({ status: 200, usage: null });
    const row = (await audits(p))[0]!;
    expect(row.cost_micro_usd).toBeGreaterThan(0);
    expect(row.cost_is_worst_case).toBe(true);
  });

  it('the surface map classifies the operation as labs', () => {
    expect(surfaceOfOperation('runVisualQaProbe')).toBe('labs');
  });

  it('an unreachable gateway is a 502 probe_failed with fixed words and an audit row without a status', async () => {
    priced();
    const p = await person();
    labsVisualQaDeps.fetchImpl = (() => Promise.reject(new TypeError(`connect failed for Bearer ${p.key}`))) as typeof fetch;
    try {
      const r = await probe(p);
      expect(r.status).toBe(502);
      expect(r.json.error.code).toBe('probe_failed');
      expect(r.text).not.toContain(p.key);
      expect((await audits(p))[0]).toMatchObject({ status: null });
    } finally {
      labsVisualQaDeps.fetchImpl = gw.transport;
    }
  });
});

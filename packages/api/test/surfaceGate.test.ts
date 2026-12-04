import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { createSurfaceReader } from '@fx/features/src/surfaceRead.js';
import { resolveSurfaces, type SurfaceKey } from '@fx/features/src/surfaces.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import type { RouteEntry } from '../src/registry.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import { surfaceOfOperation } from '../src/routeSurfaces.js';
import { UnauthenticatedError } from '../src/errors.js';

/**
 * D#893: the surface gate of the dispatcher, with the REAL dispatcher, the REAL cookie parser, the REAL `verifySession` and `assertRouteAccess`. Only the two database lookups
 * of `resolvePrincipal` (the session epoch, the membership role) and the API token lookup are stood in. The route handlers are recorders: a handler that ran is a failure for an
 * engine-only account.
 *
 * The attack shapes are the ones that made a pre-gate in front of the dispatcher read a different credential than the dispatcher did: a duplicate session cookie (parsers disagree on
 * which one counts), whitespace around the cookie name, and an empty, blank or junk Authorization header beside a valid session cookie. Because the check runs on the principal the
 * dispatcher resolved, every one of them either is the engine-only account (404) or is refused as unauthenticated (401), and no handler runs.
 */
const ENGINE_ONLY = '00000000-0000-4000-8000-0000000000a1';
const ALL_ON = '00000000-0000-4000-8000-0000000000b2';
const BODY = { code: 'surface_off', message: 'This feature is not part of your workspace yet.' };

vi.mock('@fx/core/src/auth/identity.js', () => ({ getSessionEpochAndRevocation: async () => ({ epoch: 0, revoked: false }) }));
vi.mock('@fx/core/src/tenancy/authorize.js', () => ({ getMemberRole: async () => 'owner' }));
vi.mock('../src/ratelimit/limits.js', async (orig) => ({ ...(await orig<object>()), enforceTokenRateLimits: async () => undefined }));
vi.mock('../src/tokens/resolve.js', () => ({
  hashToken: (t: string) => t,
  resolveApiToken: async (_pool: unknown, header: string) => {
    if (header === 'Bearer fxat_valid_for_engine_only') return { kind: 'token', accountId: ENGINE_ONLY, userId: '00000000-0000-4000-8000-0000000000c1', role: 'owner', scopes: ['read'], tokenId: 't1' };
    throw new UnauthenticatedError();
  },
}));

const ran: string[] = [];
const client = { query: async () => ({ rows: [] }), release: () => undefined };
const pool = { query: async () => ({ rows: [] }), connect: async () => client } as unknown as Pool;
const store = { checkAndIncrement: async () => ({ allowed: true, retryAfterSeconds: 1 }) };
/** The three operations whose route files only hand the request to the dispatcher (assistant, run handoff, plan import). The map itself is routeSurfaces.ts. */
const GATED = ['sendAssistantMessage', 'requestRunHandoff', 'startPlanImport'];
const routes: RouteEntry[] = GATED.map((operationId) => {
  const real = ROUTES.find((r) => r.operationId === operationId)!;
  const { bodySchema: _b, querySchema: _q, paramsSchema: _p, sessionLimit: _s, ...rest } = real;
  return {
    ...rest,
    idempotency: 'never',
    responseSchema: undefined as never,
    handler: async () => (ran.push(operationId), new Response(JSON.stringify({ ran: true }), { status: 200 })),
  } as unknown as RouteEntry;
});
const URLS: Record<string, string> = {
  sendAssistantMessage: '/api/v1/assistant/messages',
  requestRunHandoff: '/api/v1/runs/00000000-0000-4000-8000-000000000001/handoff',
  startPlanImport: '/api/v1/repos/00000000-0000-4000-8000-000000000001/plan-imports',
};

let tokenEngineOnly = '';
let tokenAllOn = '';
const savedSecret = process.env.FX_SESSION_SECRET;
beforeAll(async () => {
  process.env.FX_SESSION_SECRET = 'x'.repeat(40);
  tokenEngineOnly = await signSession({ userId: '00000000-0000-4000-8000-0000000000c1', accountId: ENGINE_ONLY });
  tokenAllOn = await signSession({ userId: '00000000-0000-4000-8000-0000000000c2', accountId: ALL_ON });
});
afterAll(() => {
  if (savedSecret === undefined) delete process.env.FX_SESSION_SECRET;
  else process.env.FX_SESSION_SECRET = savedSecret;
});
const reads: string[] = [];
const snapshot = (on: readonly SurfaceKey[]) => ({ surfaces: resolveSurfaces({ deployEnv: 'production', environmentRows: on.map((surfaceKey) => ({ surfaceKey, state: 'on' })) }), fallback: false });
beforeEach(() => {
  ran.length = 0;
  reads.length = 0;
  // The package's setup file marks every operation `always` and every surface on; this suite puts the real classification back.
  surfaceGateDeps.surfaceOf = surfaceOfOperation;
  surfaceGateDeps.read = async (_pool, accountId) => (reads.push(String(accountId)), snapshot(accountId === ALL_ON ? ['assistant', 'pipeline'] : []));
});

const N = SESSION_COOKIE_NAME;
async function send(operationId: string, headers: Record<string, string>): Promise<{ status: number; json: { error?: { code?: string; message?: string } } }> {
  const method = 'POST';
  const res = await handleApiRequest(new Request(`https://app.example.test${URLS[operationId]}`, { method, headers: { 'content-type': 'application/json', ...headers } }), pool, pool, routes, store as never);
  return { status: res.status, json: (await res.json().catch(() => ({}))) as never };
}
const ops = GATED;

describe.each(ops)('%s through the real dispatcher', (operationId) => {
  it('engine-only with a clean session cookie: 404 surface_off with the fixed body, no handler', async () => {
    const r = await send(operationId, { cookie: `${N}=${tokenEngineOnly}` });
    expect(r.status).toBe(404);
    expect(r.json.error).toMatchObject(BODY);
    expect(ran).toEqual([]);
  });

  it('an account with the surface on is dispatched, and the question was about that account', async () => {
    const r = await send(operationId, { cookie: `${N}=${tokenAllOn}` });
    expect([200, 202]).toContain(r.status);
    expect(ran).toEqual([operationId]);
    expect(reads).toEqual([ALL_ON]);
  });

  const shapes: Array<[string, () => Record<string, string>]> = [
    ['a duplicate session cookie, own token first and junk last', () => ({ cookie: `${N}=${tokenEngineOnly}; ${N}=x` })],
    ['a duplicate session cookie, junk first and own token last', () => ({ cookie: `${N}=x; ${N}=${tokenEngineOnly}` })],
    ["a duplicate session cookie, own token first and another account's valid token last", () => ({ cookie: `${N}=${tokenEngineOnly}; ${N}=${tokenAllOn}` })],
    ["a duplicate session cookie, another account's valid token first and own token last", () => ({ cookie: `${N}=${tokenAllOn}; ${N}=${tokenEngineOnly}` })],
    ['a space before the equals sign', () => ({ cookie: `${N} =${tokenEngineOnly}` })],
    ['a tab after the semicolon', () => ({ cookie: `a=b;\t${N}=${tokenEngineOnly}` })],
    ['a tab before the equals sign', () => ({ cookie: `${N}\t=${tokenEngineOnly}` })],
    ['an empty Authorization header beside the session cookie', () => ({ cookie: `${N}=${tokenEngineOnly}`, authorization: '' })],
    ['a blank Authorization header beside the session cookie', () => ({ cookie: `${N}=${tokenEngineOnly}`, authorization: '   ' })],
    ['a junk Bearer header beside the session cookie', () => ({ cookie: `${N}=${tokenEngineOnly}`, authorization: 'Bearer junk' })],
  ];
  it.each(shapes)('engine-only: %s is 404 or 401 and no handler runs', async (_name, headers) => {
    const r = await send(operationId, headers());
    expect([401, 404], _name).toContain(r.status);
    expect(ran).toEqual([]);
  });

  it('a valid API token of an engine-only account is refused as before (session only), and no handler runs', async () => {
    const r = await send(operationId, { authorization: 'Bearer fxat_valid_for_engine_only' });
    expect([403, 404]).toContain(r.status);
    expect(ran).toEqual([]);
  });

  it('a duplicate session cookie is 401 even for an account with the surface on', async () => {
    expect((await send(operationId, { cookie: `${N}=${tokenAllOn}; ${N}=${tokenAllOn}` })).status).toBe(401);
    expect(ran).toEqual([]);
  });

  it('no credential is 401, and nothing is asked', async () => {
    expect((await send(operationId, {})).status).toBe(401);
    expect(reads).toEqual([]);
  });

  it('a failed read answers the production defaults through the real reader (engine only): refused, not opened', async () => {
    const reader = createSurfaceReader({ deployEnv: () => 'production', onFallback: () => undefined, readRows: async () => { throw new Error('db down'); } });
    surfaceGateDeps.read = (p, accountId) => reader.get(p as never, accountId);
    const r = await send(operationId, { cookie: `${N}=${tokenAllOn}` });
    expect(r.status).toBe(404);
    expect(ran).toEqual([]);
  });

  it('a reader that throws is an error and never an on', async () => {
    surfaceGateDeps.read = async () => { throw new Error('db down'); };
    const r = await send(operationId, { cookie: `${N}=${tokenAllOn}` });
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(ran).toEqual([]);
  });
});

describe('the gate map', () => {
  it('names the three operations on the surfaces the catalogue gives them, and every one exists in the registry', () => {
    expect(surfaceOfOperation('sendAssistantMessage')).toBe('assistant');
    expect(surfaceOfOperation('requestRunHandoff')).toBe('pipeline');
    expect(surfaceOfOperation('startPlanImport')).toBe('pipeline');
    for (const id of ops) expect(ROUTES.some((r) => r.operationId === id), id).toBe(true);
  });
});

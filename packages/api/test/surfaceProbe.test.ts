import type { Pool } from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { createSurfaceReader, surfaceFlags, type SurfaceStateRow } from '@fx/features/src/surfaceRead.js';
import { SURFACE_KEYS, SURFACES, type SurfaceKey } from '@fx/features/src/surfaces.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { effectivePrincipals, matchRoute, type RouteEntry } from '../src/registry.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import { filterOpenApiBySurfaces, surfaceOfOperation } from '../src/routeSurfaces.js';
import { UnauthenticatedError } from '../src/errors.js';
import openapi from '../openapi.json' with { type: 'json' };

/**
 * D#893 PR-12: the probe suite over every `/api/v1` operation.
 *
 * It is generated from the registry and the classification map, never from a list of its own: every registry entry is sent through the REAL dispatcher
 * (real cookie parser, real session check, real access policy, real gate, the real surface reader over fake rows), and only the database lookups of the caller
 * and the route handler are stood in. The handler is a recorder, so "went past the gate" is observable and "refused" means it never ran.
 *
 *  - ENGINE-ONLY by the production defaults: no stored row at all, `FX_DEPLOY_ENV` production. Every cloud-only operation answers 404 `surface_off` with the fixed
 *    body and no handler runs. Every engine and always operation is dispatched.
 *  - ENGINE-ONLY by account override: a deploy environment that shows everything, and one account with an `off` override for every cloud surface. Same expectations.
 *  - ALL ON: nothing is refused for its surface.
 *  - A read that fails answers the production defaults, so it refuses the cloud-only operations too, never opens them.
 *
 * Which operations are cloud-only is read from `surfaceOfOperation`, the one map the dispatcher itself reads. `routeSurfaces.test.ts` keeps that map complete, so a new
 * route is probed the day it is added, with no edit here.
 */
const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const USER = '00000000-0000-4000-8000-0000000000c1';
const UUID = '00000000-0000-4000-8000-000000000001';
const BODY = { code: 'surface_off', message: 'This feature is not part of your workspace yet.' };
const TOKEN_HEADER = 'Bearer fxat_probe_api';
const DELEGATION_HEADER = 'Bearer fxat_probe_delegation';

vi.mock('@fx/core/src/auth/identity.js', () => ({ getSessionEpochAndRevocation: async () => ({ epoch: 0, revoked: false }) }));
vi.mock('@fx/core/src/tenancy/authorize.js', () => ({ getMemberRole: async () => 'owner' }));
vi.mock('../src/ratelimit/limits.js', async (orig) => ({ ...(await orig<object>()), enforceTokenRateLimits: async () => undefined }));
vi.mock('../src/tokens/resolve.js', () => ({
  hashToken: (t: string) => t,
  resolveApiToken: async (_pool: unknown, header: string) => {
    const base = { kind: 'token', accountId: '00000000-0000-4000-8000-0000000000a1', userId: '00000000-0000-4000-8000-0000000000c1', role: 'owner', scopes: ['read', 'runs:cancel', 'audit:read', 'work_items:write', 'discussions:write', 'corrections:write'], tokenId: 't1' };
    if (header === 'Bearer fxat_probe_api') return base;
    if (header === 'Bearer fxat_probe_delegation') return { ...base, delegation: { repoId: '00000000-0000-4000-8000-000000000001', clientId: 'probe' } };
    throw new UnauthenticatedError();
  },
}));

const ran: string[] = [];
const client = { query: async () => ({ rows: [] }), release: () => undefined };
const pool = { query: async () => ({ rows: [] }), connect: async () => client } as unknown as Pool;
const store = { checkAndIncrement: async () => ({ allowed: true, retryAfterSeconds: 1 }) };

/** A registry entry with its schemas, limits and idempotency requirement removed (a body is accepted whatever it holds) and a recorder for a handler: the probe asks the gate, nothing else. */
function probeEntry(real: RouteEntry): RouteEntry {
  const { bodySchema: _b, querySchema: _q, paramsSchema: _p, sessionLimit: _s, ...rest } = real;
  const recorder = async (): Promise<Response> => (ran.push(real.operationId), new Response(JSON.stringify({ ran: true }), { status: 200 }));
  return { ...rest, ...(real.method === 'GET' ? {} : { bodySchema: z.any() }), idempotency: 'never', responseSchema: undefined as never, handler: recorder, ...(real.anonymous ? { anonymousHandler: recorder } : {}) } as unknown as RouteEntry;
}

const urlOf = (entry: RouteEntry): string => `https://app.example.test${entry.path.replace(/\{[^}]+\}/g, UUID)}`;

let sessionCookie = '';
const savedSecret = process.env.FX_SESSION_SECRET;
beforeAll(async () => {
  process.env.FX_SESSION_SECRET = 'x'.repeat(40);
  sessionCookie = `${SESSION_COOKIE_NAME}=${await signSession({ userId: USER, accountId: ACCOUNT })}`;
});
afterAll(() => {
  if (savedSecret === undefined) delete process.env.FX_SESSION_SECRET;
  else process.env.FX_SESSION_SECRET = savedSecret;
});

/** The caller each route needs: the session cookie where the route takes a session, else the token the route's own token class wants. Anonymous routes carry nothing. */
function credentialFor(entry: RouteEntry): Record<string, string> {
  if (entry.anonymous) return {};
  if (effectivePrincipals(entry).includes('session')) return { cookie: sessionCookie };
  return { authorization: (entry.tokens ?? ['api']).includes('api') ? TOKEN_HEADER : DELEGATION_HEADER };
}

interface Outcome {
  status: number;
  code: string | undefined;
  message: string | undefined;
  handlerRan: boolean;
}

/** The two shared routes are decided by their body; unless a case says otherwise the probe sends the value the engine product sends. */
const ENGINE_BODIES: Readonly<Record<string, unknown>> = { createCheckoutSession: { plan: 'engine', quantity: 1 }, putOnboardingTrack: { track: 'engine' } };

async function probe(entry: RouteEntry, body?: unknown): Promise<Outcome> {
  ran.length = 0;
  const method = entry.method;
  const hasBody = method !== 'GET';
  const res = await handleApiRequest(
    new Request(urlOf(entry), { method, headers: { 'content-type': 'application/json', ...credentialFor(entry) }, ...(hasBody ? { body: JSON.stringify(body ?? ENGINE_BODIES[entry.operationId] ?? {}) } : {}) }),
    pool,
    pool,
    [probeEntry(entry)],
    store as never,
  );
  const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  return { status: res.status, code: json.error?.code, message: json.error?.message, handlerRan: ran.includes(entry.operationId) };
}

type Scenario = 'production defaults' | 'account override' | 'all on';

/** Rows of `surface_states()` for one account: no environment rows, and an `off` override for every surface except the engine (which cannot be turned off) when asked to. */
function readerFor(scenario: Scenario) {
  const cloud = SURFACE_KEYS.filter((k) => k !== 'engine');
  const readRows = async (_pool: unknown, accountId: string | null): Promise<readonly SurfaceStateRow[]> =>
    scenario === 'account override' && accountId !== null ? cloud.map((surface_key) => ({ surface_key, env_state: null, account_state: 'off' })) : [];
  return createSurfaceReader({ deployEnv: () => (scenario === 'production defaults' ? 'production' : 'dev'), onFallback: () => undefined, readRows: readRows as never });
}

function use(scenario: Scenario): void {
  const reader = readerFor(scenario);
  surfaceGateDeps.read = (p, accountId) => reader.get(p as never, accountId);
}

beforeEach(() => {
  // The package's setup file marks every operation `always` and every surface on; this suite puts the real classification back.
  surfaceGateDeps.surfaceOf = surfaceOfOperation;
  ran.length = 0;
});

/** A surface that is on in production with no stored row (`apps`: Forge needs it): its operations are open by default and only an account override refuses them. */
const onByDefault = (key: string): boolean => SURFACES.find((x) => x.key === key)?.defaults.production === true;
const isDefaultOnCloud = (operationId: string): boolean => {
  const s = surfaceOfOperation(operationId);
  return s !== undefined && s !== 'engine' && s !== 'always' && onByDefault(s);
};
const isCloudOnly = (operationId: string): boolean => {
  const s = surfaceOfOperation(operationId);
  return s !== undefined && s !== 'engine' && s !== 'always' && !onByDefault(s);
};
const cloudRoutes = ROUTES.filter((r) => isCloudOnly(r.operationId));
const defaultOnRoutes = ROUTES.filter((r) => isDefaultOnCloud(r.operationId));
const openRoutes = ROUTES.filter((r) => !isCloudOnly(r.operationId) && !isDefaultOnCloud(r.operationId));

describe('the probe is generated from the registry, and it is not empty', () => {
  it('splits the whole registry into cloud-only and open operations, with every cloud surface of the map represented', () => {
    expect(cloudRoutes.length + defaultOnRoutes.length + openRoutes.length).toBe(ROUTES.length);
    expect(cloudRoutes.length).toBeGreaterThan(50);
    expect(openRoutes.length).toBeGreaterThan(50);
    // The three operations whose route files only hand the request to the dispatcher, and two that sit in the middle of the pipeline.
    for (const id of ['sendAssistantMessage', 'requestRunHandoff', 'startPlanImport', 'getWorkItem', 'listWorkItems']) expect(cloudRoutes.map((r) => r.operationId), id).toContain(id);
    const surfaces = new Set(cloudRoutes.map((r) => surfaceOfOperation(r.operationId)));
    for (const key of ['pipeline', 'assistant', 'memory', 'hosted_plans', 'developer_api'] as const) expect(surfaces.has(key), key).toBe(true);
  });

  it('every probe request reaches the route it names, matched against the full route table (a path that matched another route would make a probe prove nothing)', async () => {
    use('all on');
    const wrong: string[] = [];
    for (const entry of ROUTES) {
      const matched = matchRoute(ROUTES, entry.method, new URL(urlOf(entry)).pathname);
      if (matched?.entry.operationId !== entry.operationId) wrong.push(`${entry.method} ${entry.path} matches ${matched?.entry.operationId}`);
      const out = await probe(entry);
      if (!out.handlerRan) wrong.push(`${entry.method} ${entry.path} -> ${out.status} ${out.code}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe.each<Scenario>(['production defaults', 'account override'])('engine-only (%s)', (scenario) => {
  beforeEach(() => use(scenario));

  it('every cloud-only operation answers 404 surface_off with the fixed body, and no handler runs', async () => {
    const bad: string[] = [];
    for (const entry of cloudRoutes) {
      // Anonymous operations have no account to carry an override: only the environment level decides them, which the production defaults cover.
      if (entry.anonymous && scenario === 'account override') continue;
      const out = await probe(entry);
      if (out.status !== 404 || out.code !== BODY.code || out.message !== BODY.message || out.handlerRan) bad.push(`${entry.method} ${entry.path} (${entry.operationId}) -> ${out.status} ${out.code} ran=${out.handlerRan}`);
    }
    expect(bad).toEqual([]);
  });

  it('an operation on a surface that is on in production runs by default, and only an account override refuses it', async () => {
    expect(defaultOnRoutes.length).toBeGreaterThan(0);
    for (const entry of defaultOnRoutes) {
      const out = await probe(entry);
      if (scenario === 'production defaults') expect([entry.operationId, out.handlerRan], entry.operationId).toEqual([entry.operationId, true]);
      else expect([entry.operationId, out.status, out.code, out.handlerRan], entry.operationId).toEqual([entry.operationId, 404, BODY.code, false]);
    }
  });

  it('every engine and always operation is still dispatched', async () => {
    const bad: string[] = [];
    for (const entry of openRoutes) {
      const out = await probe(entry);
      if (!out.handlerRan || out.status < 200 || out.status > 299) bad.push(`${entry.method} ${entry.path} (${entry.operationId}) -> ${out.status} ${out.code}`);
    }
    expect(bad).toEqual([]);
  });

  it('the refusal does not depend on the method or the body: an unknown body and a hostile one are refused the same way', async () => {
    const bad: string[] = [];
    for (const entry of cloudRoutes.filter((r) => r.method !== 'GET' && !r.anonymous)) {
      for (const body of [{ plan: 'engine', track: 'engine' }, { __proto__: { surface: 'pipeline' }, surface: 'pipeline' }]) {
        const out = await probe(entry, body);
        if (out.status !== 404 || out.code !== BODY.code || out.handlerRan) bad.push(`${entry.operationId} ${JSON.stringify(body)} -> ${out.status} ${out.code}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('the two shared routes are gated by their body: only the engine value passes', async () => {
    const byId = (id: string): RouteEntry => ROUTES.find((r) => r.operationId === id)!;
    const checkout = byId('createCheckoutSession');
    const track = byId('putOnboardingTrack');
    expect(await probe(checkout, { plan: 'engine', quantity: 1 })).toMatchObject({ status: 200, handlerRan: true });
    for (const plan of ['starter', 'team', 'scale', '', 'ENGINE', 'constructor']) expect(await probe(checkout, { plan }), plan).toMatchObject({ status: 404, code: 'surface_off', handlerRan: false });
    expect(await probe(checkout, {})).toMatchObject({ status: 404, code: 'surface_off', handlerRan: false });
    expect(await probe(track, { track: 'engine' })).toMatchObject({ status: 200, handlerRan: true });
    for (const t of ['pipeline', 'Engine', '', 'x']) expect(await probe(track, { track: t }), t).toMatchObject({ status: 404, code: 'surface_off', handlerRan: false });
    expect(await probe(track, {})).toMatchObject({ status: 404, code: 'surface_off', handlerRan: false });
  });

  it('the served API reference lists no cloud-only operation and keeps every engine and always operation', async () => {
    const reader = readerFor(scenario);
    const flags = surfaceFlags(await reader.get(pool as never, null));
    const doc = filterOpenApiBySurfaces(openapi as { paths: Record<string, Record<string, unknown>> }, scenario === 'production defaults' ? flags : engineOnlyFlags());
    const listed = new Set(Object.values(doc.paths).flatMap((item) => Object.values(item).map((op) => (op as { operationId?: string }).operationId)));
    for (const entry of cloudRoutes) expect(listed.has(entry.operationId), entry.operationId).toBe(false);
    for (const entry of openRoutes) expect(listed.has(entry.operationId), entry.operationId).toBe(true);
  });
});

function engineOnlyFlags(): Record<SurfaceKey, boolean> {
  return Object.fromEntries(SURFACE_KEYS.map((k) => [k, k === 'engine'])) as Record<SurfaceKey, boolean>;
}

describe('all on', () => {
  beforeEach(() => use('all on'));

  it('no operation is refused for its surface: every handler runs', async () => {
    const bad: string[] = [];
    for (const entry of ROUTES) {
      const out = await probe(entry);
      if (!out.handlerRan || out.code === BODY.code) bad.push(`${entry.method} ${entry.path} (${entry.operationId}) -> ${out.status} ${out.code}`);
    }
    expect(bad).toEqual([]);
  });

  it('the shared routes accept every body', async () => {
    const byId = (id: string): RouteEntry => ROUTES.find((r) => r.operationId === id)!;
    expect(await probe(byId('createCheckoutSession'), { plan: 'starter' })).toMatchObject({ status: 200, handlerRan: true });
    expect(await probe(byId('putOnboardingTrack'), { track: 'pipeline' })).toMatchObject({ status: 200, handlerRan: true });
  });
});

describe('a read that fails', () => {
  it('answers the production defaults: cloud-only operations are refused, not opened; engine operations still run', async () => {
    const reader = createSurfaceReader({ deployEnv: () => 'production', onFallback: () => undefined, readRows: async () => { throw new Error('db down'); } });
    surfaceGateDeps.read = (p, accountId) => reader.get(p as never, accountId);
    const bad: string[] = [];
    for (const entry of ROUTES) {
      const out = await probe(entry);
      const cloud = isCloudOnly(entry.operationId);
      const ok = cloud ? out.status === 404 && out.code === BODY.code && !out.handlerRan : out.handlerRan;
      if (!ok) bad.push(`${entry.method} ${entry.path} (${entry.operationId}) -> ${out.status} ${out.code}`);
    }
    expect(bad).toEqual([]);
  });
});

describe('an operation the map does not know', () => {
  it('is refused as surface_off, never dispatched (fail closed)', async () => {
    use('all on');
    const stray = { ...ROUTES[0]!, operationId: 'aNewRouteNobodyClassified', method: 'GET' as const, path: '/api/v1/a-new-route', anonymous: undefined, principals: ['session' as const] };
    const out = await probe(stray as RouteEntry);
    expect(out).toMatchObject({ status: 404, code: 'surface_off', handlerRan: false });
  });
});

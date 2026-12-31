import type { Pool } from 'pg';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { machinesAllowsRequest, MACHINES_OPERATIONS } from '@fx/features/src/machinesProfile.js';
import { clearSurfaceMemo } from '@fx/features/src/surfaceRead.js';
import { handleApiRequest } from '../src/handler.js';
import { effectivePrincipals, type RouteEntry } from '../src/registry.js';
import { ROUTES } from '../src/routes/index.js';
import { OPERATION_SURFACES } from '../src/routeSurfaces.js';
import { requireOperationSurface, requireSurface, surfaceGateDeps } from '../src/surfaceGate.js';
import { surfaceOfOperation } from '../src/routeSurfaces.js';
import { getSurfaces } from '@fx/features/src/surfaceRead.js';

/**
 * D#6: every registered `/api/v1` operation under `FX_DEPLOY_PROFILE=machines`, through the real dispatcher. Each one is either on the profile's list
 * and reaches its handler, or answers 404 `surface_off` without reaching it. A new operation is on neither list until someone adds it, so it is
 * refused by default.
 */
const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const USER = '00000000-0000-4000-8000-0000000000c1';

vi.mock('@fx/core/src/auth/identity.js', () => ({ getSessionEpochAndRevocation: async () => ({ epoch: 0, revoked: false }) }));
vi.mock('@fx/core/src/tenancy/authorize.js', () => ({ getMemberRole: async () => 'owner' }));

/** Every stored setting says `on`: the profile must not care. */
const storedRows = ['engine', 'pipeline', 'sitekit', 'vercel'].map((surface_key) => ({ surface_key, env_state: 'on', account_state: 'on' }));
const client = { query: async (sql: string) => ({ rows: /surface_states/.test(sql) ? storedRows : [] }), release: () => undefined };
const pool = { query: client.query, connect: async () => client } as unknown as Pool;
const store = { checkAndIncrement: async () => ({ allowed: true, retryAfterSeconds: 1 }) };

const ran: string[] = [];
const spied = (real: RouteEntry): RouteEntry => {
  const { bodySchema: _b, querySchema: _q, paramsSchema: _p, sessionLimit: _s, ...rest } = real;
  return { ...rest, idempotency: 'never', rawResponse: false, noContent: false, handler: async () => (ran.push(real.operationId), {}) } as unknown as RouteEntry;
};
const urlOf = (path: string): string => `http://localhost${path.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000001')}`;

let cookie = '';
const call = async (route: RouteEntry, url = urlOf(route.path)): Promise<{ status: number; code: string | undefined }> => {
  const headers: Record<string, string> = { cookie: `${SESSION_COOKIE_NAME}=${cookie}` };
  const res = await handleApiRequest(new Request(url, { method: route.method, headers }), pool, pool, [route], store);
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
  return { status: res.status, code: body.error?.code };
};

const saved = { profile: process.env.FX_DEPLOY_PROFILE, secret: process.env.FX_SESSION_SECRET, deploy: process.env.FX_DEPLOY_ENV };
const savedDeps = { ...surfaceGateDeps };
const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeAll(async () => {
  process.env.FX_SESSION_SECRET = 's'.repeat(32);
  cookie = await signSession({ userId: USER, accountId: ACCOUNT });
});
beforeEach(() => {
  process.env.FX_SESSION_SECRET = 's'.repeat(32);
  process.env.FX_DEPLOY_PROFILE = 'machines';
  process.env.FX_DEPLOY_ENV = 'staging';
  surfaceGateDeps.surfaceOf = surfaceOfOperation;
  surfaceGateDeps.read = getSurfaces;
  clearSurfaceMemo();
  ran.length = 0;
});
afterEach(() => {
  restore('FX_DEPLOY_PROFILE', saved.profile);
  restore('FX_SESSION_SECRET', saved.secret);
  restore('FX_DEPLOY_ENV', saved.deploy);
  Object.assign(surfaceGateDeps, savedDeps);
  clearSurfaceMemo();
});

/** Machines and account operations this deployment does without, by reason. */
const LEFT_OUT: Record<string, string[]> = {
  'Scaleway is not offered': ['connectScalewayCredential', 'getScalewayCredential', 'removeScalewayCredential'],
  'servers are not stopped and started': ['parkHetznerServer', 'cancelHetznerServerPark', 'retryHetznerServerPark', 'startParkedHetznerServer', 'cancelParkedHetznerServerStart', 'retryParkedHetznerServerStart'],
  'no project is placed on a server': ['deleteHetznerServerWithProject'],
  'there are no runs: nothing to pause, budget or limit': [
    'pauseAccount', 'resumeAccount', 'updateAccountSettings', 'getAccountBuildConcurrency', 'getAccountBuildConcurrencyHistory', 'previewAccountBuildConcurrency', 'putAccountBuildConcurrency',
    'getAutostartEnvelope', 'putAutostartEnvelope', 'getEnvelopeMargin', 'putEnvelopeMargin', 'getRunnerConcurrency', 'putRunnerConcurrency', 'resetRunnerConcurrency',
  ],
  'generated wallpapers are not offered': ['generateWallpaper', 'listWallpapers', 'getWallpaperImage', 'deleteWallpaper'],
};

describe('D#6: the machines profile on /api/v1', () => {
  const allowed = new Map(MACHINES_OPERATIONS.map((o) => [o.operationId, o]));

  it('every listed operation exists in the registry with exactly that method and path, and is machines or always', () => {
    for (const o of MACHINES_OPERATIONS) {
      const route = ROUTES.find((r) => r.operationId === o.operationId);
      expect(route && `${route.method} ${route.path}`, o.operationId).toBe(`${o.method} ${o.path}`);
      expect(['machines', 'always'], o.operationId).toContain(OPERATION_SURFACES[o.operationId]);
    }
    expect(new Set(MACHINES_OPERATIONS.map((o) => o.operationId)).size).toBe(MACHINES_OPERATIONS.length);
  });

  // The other half of "refused unless listed": nothing the profile needs can go missing unnoticed. A new Machines or account operation fails here until
  // someone lists it or writes down why this deployment does without it.
  it('every Machines and account operation is either listed or left out for a written reason', () => {
    const own = ROUTES.filter((r) => OPERATION_SURFACES[r.operationId] === 'machines' || /^\/api\/v1\/account(\/|$)/.test(r.path));
    const unlisted = own.map((r) => r.operationId).filter((id) => !allowed.has(id));
    expect(unlisted.sort()).toEqual(Object.values(LEFT_OUT).flat().sort());
  });

  it('refuses every registered operation that is not listed, and lets every listed one through', async () => {
    const wrong: string[] = [];
    let refused = 0;
    for (const route of ROUTES) {
      const id = route.operationId;
      ran.length = 0;
      if (route.anonymous || !effectivePrincipals(route).includes('session')) {
        // No session reaches these: the gate itself is asked.
        const open = await requireOperationSurface(pool, ACCOUNT, id).then(() => true, () => false);
        if (open !== allowed.has(id)) wrong.push(`${id}: gate ${open ? 'open' : 'shut'}`);
        continue;
      }
      const { status, code } = await call(spied(route));
      if (allowed.has(id)) {
        if (code === 'surface_off' || ran.length !== 1) wrong.push(`${id}: listed but answered ${status} ${code}`);
      } else {
        refused++;
        if (ran.length !== 0 || status < 400) wrong.push(`${id}: not listed but answered ${status}`);
        // A role or principal refusal may come first; anything that got to the surface gate says surface_off.
        else if (status !== 403 && !(status === 404 && code === 'surface_off')) wrong.push(`${id}: refused as ${status} ${code}`);
      }
    }
    expect(wrong, 'an operation outside packages/features/src/machinesProfile.ts must be refused in the machines profile').toEqual([]);
    expect(refused).toBeGreaterThan(150);
  });

  it('refuses an operation added later, without anyone naming it', async () => {
    const added = { ...spied(ROUTES.find((r) => r.operationId === 'getAccount')!), operationId: 'somethingAddedLater' } as RouteEntry;
    expect(await call(added)).toEqual({ status: 404, code: 'surface_off' });
    expect(ran).toEqual([]);
  });

  it('refuses Scaleway prices inside an allowed operation', async () => {
    const route = spied(ROUTES.find((r) => r.operationId === 'getHetznerCatalog')!);
    const real = ROUTES.find((r) => r.operationId === 'getHetznerCatalog')!;
    const withQuery = { ...route, querySchema: real.querySchema } as RouteEntry;
    expect(await call(withQuery, urlOf(real.path) + '?provider=scaleway_elastic_metal')).toEqual({ status: 404, code: 'surface_off' });
    expect(ran).toEqual([]);
    expect((await call(withQuery, urlOf(real.path) + '?provider=hetzner_cloud')).status).toBe(200);
  });

  it('does not wave engine through the gate', async () => {
    await expect(requireSurface(pool, ACCOUNT, 'engine')).rejects.toMatchObject({ code: 'surface_off' });
    await expect(requireSurface(pool, ACCOUNT, 'pipeline')).rejects.toMatchObject({ code: 'surface_off' });
    await expect(requireSurface(pool, ACCOUNT, 'machines')).resolves.toBeUndefined();
  });

  it('with the profile unset an unlisted operation is reached as before', async () => {
    delete process.env.FX_DEPLOY_PROFILE;
    const route = spied(ROUTES.find((r) => r.operationId === 'listRepos')!);
    expect((await call(route)).status).toBe(200);
    expect(ran).toEqual(['listRepos']);
  });

  it('the middleware list and the dispatcher list are the same operations', () => {
    for (const route of ROUTES) {
      const path = route.path.replace(/\{[^}]+\}/g, 'x1');
      // A literal segment can fill a neighbour's `{id}` slot (/machine-servers/catalog), which is why the dispatcher asks by operation id too.
      if (!allowed.has(route.operationId) && ROUTES.some((o) => allowed.has(o.operationId) && o.method === route.method && new RegExp(`^${o.path.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(path))) continue;
      expect(machinesAllowsRequest(route.method, path), route.operationId).toBe(allowed.has(route.operationId));
    }
  });
});

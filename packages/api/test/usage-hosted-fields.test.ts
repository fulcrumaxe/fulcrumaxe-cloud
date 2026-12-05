import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSurfaces, type SurfaceKey } from '@fx/features/src/surfaces.js';
import { ROUTES } from '../src/routes/index.js';
import { usageResponseSchema } from '../src/routes/billing.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import type { RouteContext } from '../src/registry.js';

/**
 * D#893 PR-8b (FU-462): `GET /api/v1/usage` stays open to every account (the engine's own figures are read from it), but the hosted budget lines -- model, foreground and
 * background compute, and the compute notice -- are there only when the account has the hosted_plans surface. The spend read is stood in; the route, its schema and the surface
 * lookup are the real ones.
 */
const FULL = {
  period_start: '2026-12-01T00:00:00.000Z',
  model: { spent_usd: 1, reserved_usd: 2, limit_usd: 10 },
  foreground_compute: { spent_usd: 3, reserved_usd: 0, limit_usd: 20 },
  background_compute: { spent_usd: 4, reserved_usd: 0, limit_usd: 30 },
  own_plan_api_equivalent_usd: 5.5,
  engine_api_equivalent_usd: 6.25,
  compute_notice: { code: 'compute_allowance_80', message: 'Compute is at 80%.' },
};
vi.mock('@fx/spend', async (orig) => ({ ...(await orig<object>()), getUsage: async () => structuredClone(FULL) }));

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const snapshot = (on: readonly SurfaceKey[]) => ({ surfaces: resolveSurfaces({ deployEnv: 'production', environmentRows: on.map((surfaceKey) => ({ surfaceKey, state: 'on' })) }), fallback: false });
const route = ROUTES.find((r) => r.operationId === 'getUsage')!;
const ctx = { pool: {} as Pool, principal: { accountId: ACCOUNT, userId: '00000000-0000-4000-8000-0000000000c1' } } as unknown as RouteContext;
const run = async (): Promise<Record<string, unknown>> => (await route.handler(ctx, { params: {}, query: {}, body: undefined } as never)) as Record<string, unknown>;

const savedRead = surfaceGateDeps.read;
beforeEach(() => {
  surfaceGateDeps.read = async () => snapshot(['hosted_plans']);
});
afterEach(() => {
  surfaceGateDeps.read = savedRead;
});

describe('D#893 PR-8b: getUsage hosted fields', () => {
  it('an account with hosted plans gets every field, as before', async () => {
    const body = await run();
    expect(body).toEqual(FULL);
    expect(usageResponseSchema.safeParse(body).success).toBe(true);
  });

  it('an account without hosted plans gets no budget line and no compute notice, but keeps the period and both api-equivalent figures', async () => {
    surfaceGateDeps.read = async () => snapshot([]);
    const body = await run();
    expect(Object.keys(body).sort()).toEqual(['engine_api_equivalent_usd', 'own_plan_api_equivalent_usd', 'period_start']);
    expect(body.engine_api_equivalent_usd).toBe(6.25);
    expect(body.own_plan_api_equivalent_usd).toBe(5.5);
    expect(usageResponseSchema.safeParse(body).success).toBe(true);
  });

  it('asks for the surfaces of the caller\'s own account', async () => {
    const seen: unknown[] = [];
    surfaceGateDeps.read = async (_pool, accountId) => (seen.push(accountId), snapshot([]));
    await run();
    expect(seen).toEqual([ACCOUNT]);
  });

  it('a surface read that falls back to the production defaults hides the hosted fields (fail closed)', async () => {
    surfaceGateDeps.read = async () => ({ surfaces: resolveSurfaces({ deployEnv: 'production' }), fallback: true });
    expect(Object.keys(await run())).not.toContain('model');
  });
});

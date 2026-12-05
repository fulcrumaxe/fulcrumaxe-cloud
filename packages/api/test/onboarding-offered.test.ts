import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

// D#893 PR-9: GET /onboarding marks the pipeline track `offered` from the account's surfaces. The core read and the surface read are
// replaced; what is under test is the route's wrapper and its refusal to offer a track on a failed read.
const progress = vi.hoisted(() => ({
  started_at: '2026-12-01T00:00:00.000Z',
  steps: [{ step: 'model_key', completed_at: null, skipped: false }],
  tracks: [
    { track: 'pipeline', steps: [{ step: 'model_key', completed_at: null, skipped: false }], chosen_at: null },
    { track: 'engine', steps: [], chosen_at: null, setup: null },
  ],
}));
vi.mock('@fx/core/src/onboarding/progress.js', async (orig) => ({ ...(await orig<object>()), getOnboarding: vi.fn(async () => structuredClone(progress)) }));
const read = vi.hoisted(() => vi.fn());
vi.mock('@fx/features/src/surfaceRead.js', async (orig) => ({ ...(await orig<object>()), getSurfaces: read }));

import { resolveSurfaces } from '@fx/features/src/surfaces.js';
import { onboardingRoutes } from '../src/routes/onboarding.js';
import type { RouteContext } from '../src/registry.js';

const entry = onboardingRoutes.find((r) => r.operationId === 'getOnboarding');
const ctx = { pool: {} as Pool, principal: { accountId: 'a-1', userId: 'u-1' } } as unknown as RouteContext;
const snapshot = (deployEnv: string, fallback = false) => ({ surfaces: resolveSurfaces({ deployEnv }), fallback });
type Tracks = { track: string; offered: boolean }[];
const offered = async (): Promise<Tracks> => ((await entry!.handler(ctx, {} as never)) as unknown as { tracks: Tracks }).tracks;

describe('getOnboarding: which tracks are offered', () => {
  beforeEach(() => read.mockReset());

  it('the pipeline track is offered when the account has the pipeline surface, and the engine track always is', async () => {
    read.mockResolvedValue(snapshot('dev'));
    const t = await offered();
    expect(t.map((x) => [x.track, x.offered])).toEqual([['pipeline', true], ['engine', true]]);
    expect(read.mock.calls[0]?.[1]).toBe('a-1');
  });

  it('engine only (production defaults): the pipeline track is not offered, and both tracks stay in the body', async () => {
    read.mockResolvedValue(snapshot('production'));
    const t = await offered();
    expect(t.map((x) => [x.track, x.offered])).toEqual([['pipeline', false], ['engine', true]]);
  });

  it('a failed surface read answers the catalogue defaults, never an offer the environment would not make', async () => {
    read.mockResolvedValue(snapshot('production', true));
    expect((await offered())[0]?.offered).toBe(false);
  });

  it('keeps every other field of the progress body as the service returned it', async () => {
    read.mockResolvedValue(snapshot('production'));
    const body = (await entry!.handler(ctx, {} as never)) as unknown as typeof progress;
    expect(body.steps).toEqual(progress.steps);
    expect(body.started_at).toBe(progress.started_at);
  });
});

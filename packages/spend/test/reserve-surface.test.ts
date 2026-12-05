import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { clearSurfaceMemo } from '@fx/features/src/surfaceRead.js';
import { createPool } from '../src/pg.js';
import { reserve, reserveWith } from '../src/reserve.js';
import { seedAccount } from './helpers/seed.js';

/**
 * D#893 PR-6: `reserve()` is a start point. An account whose environment has only the engine surface on (production, with no rows) is refused with the
 * fixed code `surface_off` before any reservation row is written; an engine run (the project survey) and an all-on environment are unaffected.
 */
describe('reserve: the pipeline surface', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.SPEND_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.SPEND_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });
  beforeEach(() => {
    clearSurfaceMemo();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearSurfaceMemo();
  });

  const params = (accountId: string, runId: string | null) => ({ accountId, runId, plan: 'starter' as const, estimateModelUsd: 1, monthlyModelBudgetUsd: 100 });
  const rows = async (accountId: string): Promise<number> => (await admin.query('SELECT count(*)::int AS n FROM spend_reservations WHERE account_id = $1', [accountId])).rows[0].n;

  async function account(role = 'executor'): Promise<{ accountId: string; runId: string }> {
    const accountId = randomUUID();
    const runId = randomUUID();
    await seedAccount(admin, accountId);
    await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status) VALUES ($1, $2, $3, 'local', 'running')`, [runId, accountId, role]);
    return { accountId, runId };
  }

  it('engine-only (production): refused with surface_off and no reservation row written', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const { accountId, runId } = await account();
    expect(await reserve(appUserPool, params(accountId, runId))).toEqual({ decision: 'deny', reason: 'surface_off' });
    expect(await rows(accountId)).toBe(0);
  });

  it('engine-only: a handoff reservation (no run yet) is pipeline work and is refused too', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const { accountId } = await account();
    expect(await reserve(appUserPool, params(accountId, null))).toEqual({ decision: 'deny', reason: 'surface_off' });
    expect(await rows(accountId)).toBe(0);
  });

  it('engine-only: the project survey run is engine work and is admitted', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const { accountId, runId } = await account('project-surveyor');
    const result = await reserve(appUserPool, params(accountId, runId));
    expect(result.decision).toBe('admit');
    expect(await rows(accountId)).toBe(1);
  });

  it('all-on (dev): the same run is admitted', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    const { accountId, runId } = await account();
    expect((await reserve(appUserPool, params(accountId, runId))).decision).toBe('admit');
    expect(await rows(accountId)).toBe(1);
  });

  it('reserveWith in a caller transaction: refused, the transaction stays usable and nothing is written', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const { accountId, runId } = await account();
    const client = await appUserPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.account_id', $1, true)", [accountId]);
      expect(await reserveWith(client, params(accountId, runId))).toEqual({ decision: 'deny', reason: 'surface_off' });
      // The transaction was not aborted by the surface read.
      expect((await client.query('SELECT 1 AS one')).rows[0].one).toBe(1);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(await rows(accountId)).toBe(0);
  });

  it('real rows: an account override turns pipeline off in dev and on in production, for that account only', async () => {
    const staff = randomUUID();
    await admin.query(`INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)`, [staff, `${staff}@example.test`]);
    const off = await account();
    const on = await account();
    const other = await account();
    await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'pipeline', 'off', $2, 'test')`, [off.accountId, staff]);
    await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'pipeline', 'on', $2, 'test')`, [on.accountId, staff]);
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    expect(await reserve(appUserPool, params(off.accountId, off.runId))).toEqual({ decision: 'deny', reason: 'surface_off' });
    expect((await reserve(appUserPool, params(other.accountId, other.runId))).decision).toBe('admit');
    clearSurfaceMemo();
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    expect((await reserve(appUserPool, params(on.accountId, on.runId))).decision).toBe('admit');
    expect(await reserve(appUserPool, params(other.accountId, other.runId))).toEqual({ decision: 'deny', reason: 'surface_off' });
  });

  it('the refusal logs one fixed line and no account id', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const { accountId, runId } = await account();
    await reserve(appUserPool, params(accountId, runId));
    const lines = vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('surface.start_refused'));
    expect(lines).toEqual([JSON.stringify({ event: 'surface.start_refused', code: 'surface_off', surface: 'pipeline', where: 'reserve' })]);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(accountId);
  });
});

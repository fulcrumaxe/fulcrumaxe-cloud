import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { createRecordingRunActionSignal } from '@fx/core/src/runActions/index.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { clearSurfaceMemo } from '@fx/features/src/surfaceRead.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { runActionDeps } from '../src/routes/run-actions.js';
import { subItemApprovalDeps } from '../src/routes/subItemApprovals.js';
import { seedAccountWithMember } from './helpers/seed.js';

/**
 * D#893 PR-6: the work-item routes that approve or move an item into the pipeline refuse an account without the pipeline surface from inside the route
 * (the second layer; the dispatcher's own gate is the first). The answer is the same 404 `surface_off`, and nothing is written.
 */
describe('work-item start routes: the pipeline surface', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  const signal = createRecordingRunActionSignal();
  let ghNumber = 7000;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });
  beforeEach(() => {
    clearSurfaceMemo();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    runActionDeps.getRunActionSignal = () => signal;
    signal.sent.length = 0;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearSurfaceMemo();
    runActionDeps.getRunActionSignal = () => null;
  });

  async function post(who: { accountId: string; userId: string }, urlPath: string, body?: unknown): Promise<Response> {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` });
    if (body !== undefined) h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`http://localhost/api/v1${urlPath}`, { method: 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const postKeyed = async (who: { accountId: string; userId: string }, urlPath: string): Promise<Response> => {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}`, 'idempotency-key': randomUUID() });
    return handleApiRequest(new Request(`http://localhost/api/v1${urlPath}`, { method: 'POST', headers: h }), appUserPool, platformOpsPool, ROUTES);
  };
  async function seedItem(accountId: string, stage: string): Promise<string> {
    const repo = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'acme', 'widgets')`, [repo, accountId, Math.floor(Math.random() * 1_000_000_000) + 1]);
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, gh_number, provenance, stage) VALUES ($1, $2, $3, 'issue', $4, 'internal', $5)`, [id, accountId, repo, ghNumber++, stage]);
    return id;
  }
  const count = async (sql: string, accountId: string): Promise<number> => Number((await admin.query<{ n: string }>(sql, [accountId])).rows[0]!.n);
  const written = async (accountId: string) => ({
    requests: await count('SELECT count(*) AS n FROM run_action_requests WHERE account_id = $1', accountId),
    approvals: await count('SELECT count(*) AS n FROM work_item_approvals WHERE account_id = $1', accountId),
    signals: signal.sent.length,
  });
  const err = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

  it('approve, engine-only: 404 surface_off, no approval record, no request, no signal', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const p = await seedAccountWithMember(admin, { role: 'owner' });
    const item = await seedItem(p.accountId, 'triaged');
    const res = await post(p, `/work-items/${item}/approve`);
    expect(res.status).toBe(404);
    expect(await err(res)).toEqual({ code: 'surface_off', message: 'This feature is not part of your workspace yet.', request_id: expect.any(String) });
    expect(await written(p.accountId)).toEqual({ requests: 0, approvals: 0, signals: 0 });
  });

  it('approve, all-on: 202, one approval record, one request, one signal', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    const p = await seedAccountWithMember(admin, { role: 'owner' });
    const item = await seedItem(p.accountId, 'triaged');
    const res = await post(p, `/work-items/${item}/approve`);
    expect(res.status).toBe(202);
    expect(await written(p.accountId)).toEqual({ requests: 1, approvals: 1, signals: 1 });
  });

  it('approve: the guard comes before the item is looked at (an unknown id is still surface_off engine-only, not_found all-on)', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const p = await seedAccountWithMember(admin, { role: 'owner' });
    expect((await err(await post(p, `/work-items/${randomUUID()}/approve`))).code).toBe('surface_off');
    clearSurfaceMemo();
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    expect((await post(p, `/work-items/${randomUUID()}/approve`)).status).toBe(404);
  });

  it.each([
    ['back-to-discussion', 'spec_ready', undefined],
    ['treat-as-feature', 'triaged', undefined],
    ['request-changes', 'pr_opened', { note: 'please rename it' }],
  ] as const)('%s, engine-only: 404 surface_off and the item does not move', async (action, stage, body) => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const p = await seedAccountWithMember(admin, { role: 'owner' });
    const item = await seedItem(p.accountId, stage);
    const res = await post(p, `/work-items/${item}/${action}`, body);
    expect(res.status).toBe(404);
    expect((await err(res)).code).toBe('surface_off');
    expect(await written(p.accountId)).toEqual({ requests: 0, approvals: 0, signals: 0 });
    expect((await admin.query('SELECT stage FROM work_items WHERE id = $1', [item])).rows[0].stage).toBe(stage);
  });

  it('approve a sub-item, engine-only: 404 surface_off before the worker is asked; all-on: the worker is asked', async () => {
    const approver = vi.fn(async () => ({ receiptId: randomUUID(), specVersionId: randomUUID(), withdrawnAsks: 0, replayed: false, advanceActionId: null }));
    const before = subItemApprovalDeps.getApprover;
    subItemApprovalDeps.getApprover = async () => approver as never;
    try {
      vi.stubEnv('FX_DEPLOY_ENV', 'production');
      const p = await seedAccountWithMember(admin, { role: 'owner' });
      const item = await seedItem(p.accountId, 'spec_ready');
      const path = `/work-items/${item}/sub-items/fix-1/approve`;
      const refused = await postKeyed(p, path);
      expect(refused.status).toBe(404);
      expect((await err(refused)).code).toBe('surface_off');
      expect(approver).not.toHaveBeenCalled();
      clearSurfaceMemo();
      vi.stubEnv('FX_DEPLOY_ENV', 'dev');
      expect((await postKeyed(p, path)).status).toBe(200);
      expect(approver).toHaveBeenCalledTimes(1);
    } finally {
      subItemApprovalDeps.getApprover = before;
    }
  });
});

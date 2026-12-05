import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { clearSurfaceMemo } from '@fx/features/src/surfaceRead.js';
import { applyMappedEvent, handleGithubWebhookEvent, mapEvent, type ApplyEventCtx, type GithubInstallationPayload, type GithubIssuePayload, type GithubPullRequestPayload, type GithubWebhookDbDeps } from '../src/eventMapper.js';
import { loadFixture } from './helpers/fixtures.js';
import { seedAccountWithRepo, seedWorkItem, type SeedRefs } from './helpers/seed.js';

/**
 * D#893 PR-6: the GitHub webhook per event, per account. An account without the pipeline surface still gets a 2xx answer for every delivery (nothing is retried),
 * but nothing the pipeline owns is written or woken, and one fixed log line says so. Engine-owned events (installation, repository names, the setup and update
 * pull-request watches) run as before.
 */
describe('the GitHub webhook: the pipeline surface', () => {
  let adminPool: Pool;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let admin: PoolClient;
  let nextInstallation = 880_000 + Math.floor(Math.random() * 100_000);
  let warn: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    adminPool = createPool(process.env.GITHUB_DATABASE_URL!);
    appUserPool = createPool(process.env.GITHUB_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.GITHUB_DATABASE_URL_PLATFORM_OPS!);
    admin = await adminPool.connect();
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([appUserPool.end(), platformOpsPool.end(), adminPool.end()]);
  });
  beforeEach(() => {
    clearSurfaceMemo();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    warn.mockRestore();
    clearSurfaceMemo();
  });

  const account = (): Promise<SeedRefs> => seedAccountWithRepo(admin, nextInstallation++);
  const count = async (sql: string, ...params: unknown[]): Promise<number> => (await admin.query(sql, params)).rows[0].n;
  const items = (r: SeedRefs): Promise<number> => count('SELECT count(*)::int AS n FROM work_items WHERE account_id = $1', r.accountId);
  const skipLines = (): string[] => warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('surface.start_refused'));

  function issue(r: SeedRefs, n: number): GithubIssuePayload {
    const p = loadFixture<GithubIssuePayload>('issue.opened.trusted.json');
    p.issue.number = n;
    return { ...p, installation: { id: r.ghInstallationId }, repository: { ...(p as unknown as { repository: object }).repository, id: r.ghRepoId } } as GithubIssuePayload;
  }
  function pull(r: SeedRefs, kind: 'pull_request.opened.json' | 'pull_request.synchronize.json', n: number): GithubPullRequestPayload {
    const p = loadFixture<GithubPullRequestPayload>(kind);
    return { ...p, installation: { id: r.ghInstallationId }, repository: { ...(p as unknown as { repository: object }).repository, id: r.ghRepoId }, pull_request: { ...p.pull_request, body: `Closes #${n}` } } as GithubPullRequestPayload;
  }
  const deps = (over: Partial<GithubWebhookDbDeps> = {}): GithubWebhookDbDeps => ({ appUserPool, platformOpsPool, allowlist: [], ...over });

  it('issues, engine-only (production): acknowledged and skipped; no work item, no wake, one fixed log line', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const r = await account();
    const onRepoEvent = vi.fn(async () => undefined);
    const out = await handleGithubWebhookEvent(deps({ onRepoEvent }), 'issues', issue(r, 3101), `d-${randomUUID()}`);
    expect(out).toEqual({ handled: false, reason: 'surface_off' });
    expect(await items(r)).toBe(0);
    expect(onRepoEvent).not.toHaveBeenCalled();
    expect(skipLines()).toEqual([JSON.stringify({ event: 'surface.start_refused', code: 'surface_off', surface: 'pipeline', where: 'webhook.issues' })]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(r.accountId);
  });

  it('issues, all-on (dev): the work item is created and the repo wake runs with the surface on', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    const r = await account();
    const onRepoEvent = vi.fn(async () => undefined);
    const out = await handleGithubWebhookEvent(deps({ onRepoEvent }), 'issues', issue(r, 3102), `d-${randomUUID()}`);
    expect(out).toMatchObject({ handled: true, result: { applied: 'created' } });
    expect(await items(r)).toBe(1);
    expect(onRepoEvent).toHaveBeenCalledWith(expect.objectContaining({ accountId: r.accountId, pipelineOn: true }));
    expect(skipLines()).toEqual([]);
  });

  it('the answer is per account: one account off, the next on, in the same environment', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const off = await account();
    const on = await account();
    const staff = randomUUID();
    await admin.query(`INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)`, [staff, `${staff}@example.test`]);
    await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'pipeline', 'on', $2, 'test')`, [on.accountId, staff]);
    expect(await handleGithubWebhookEvent(deps(), 'issues', issue(off, 3103), `d-${randomUUID()}`)).toEqual({ handled: false, reason: 'surface_off' });
    expect(await handleGithubWebhookEvent(deps(), 'issues', issue(on, 3103), `d-${randomUUID()}`)).toMatchObject({ handled: true, result: { applied: 'created' } });
    expect(await items(off)).toBe(0);
    expect(await items(on)).toBe(1);
  });

  it('pull_request.opened, engine-only: skipped, the item stays where it was, no transition row; the repo wake is told the surface is off', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const r = await account();
    const workItemId = await seedWorkItem(admin, r.accountId, r.repoId, { ghNumber: 3104, stage: 'in_progress' });
    const onRepoEvent = vi.fn(async () => undefined);
    const out = await handleGithubWebhookEvent(deps({ onRepoEvent }), 'pull_request', pull(r, 'pull_request.opened.json', 3104), `d-${randomUUID()}`);
    expect(out).toEqual({ handled: true, result: { applied: 'skipped', reason: 'surface_off' } });
    expect((await admin.query('SELECT stage FROM work_items WHERE id = $1', [workItemId])).rows[0].stage).toBe('in_progress');
    expect(await count('SELECT count(*)::int AS n FROM work_item_transitions WHERE work_item_id = $1', workItemId)).toBe(0);
    expect(onRepoEvent).toHaveBeenCalledWith(expect.objectContaining({ pipelineOn: false }));
    expect(skipLines()).toHaveLength(1);
  });

  it('pull_request.opened, all-on: the stage moves', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    const r = await account();
    const workItemId = await seedWorkItem(admin, r.accountId, r.repoId, { ghNumber: 3105, stage: 'in_progress' });
    const out = await handleGithubWebhookEvent(deps(), 'pull_request', pull(r, 'pull_request.opened.json', 3105), `d-${randomUUID()}`);
    expect(out).toMatchObject({ handled: true, result: { applied: 'transitioned', workItemId, recorded: true } });
  });

  it('a push to a pull request head, engine-only: no driver fact is recorded', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const r = await account();
    const workItemId = await seedWorkItem(admin, r.accountId, r.repoId, { ghNumber: 3106, stage: 'pr_opened' });
    const out = await handleGithubWebhookEvent(deps(), 'pull_request', pull(r, 'pull_request.synchronize.json', 3106), `d-${randomUUID()}`);
    expect(out).toMatchObject({ handled: true, result: { applied: 'skipped', reason: 'surface_off' } });
    expect(await count(`SELECT count(*)::int AS n FROM work_item_driver_events WHERE work_item_id = $1`, workItemId)).toBe(0);
  });

  it('installation created with repositories, engine-only: the delivery is still handled, but no discovery is queued; all-on queues it', async () => {
    const created = (r: SeedRefs): GithubInstallationPayload => ({ ...loadFixture<GithubInstallationPayload>('installation.created.with-repos.json'), installation: { id: r.ghInstallationId } }) as GithubInstallationPayload;
    const queued = (r: SeedRefs): Promise<number> => count('SELECT count(*)::int AS n FROM discovery_runs WHERE account_id = $1', r.accountId);
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const off = await account();
    const offOut = await handleGithubWebhookEvent(deps(), 'installation', created(off), `d-${randomUUID()}`);
    expect(offOut).toMatchObject({ handled: true });
    expect(await queued(off)).toBe(0);
    clearSurfaceMemo();
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    const on = await account();
    expect(await handleGithubWebhookEvent(deps(), 'installation', created(on), `d-${randomUUID()}`)).toMatchObject({ handled: true });
    expect(await queued(on)).toBeGreaterThan(0);
  });

  describe('applyMappedEvent with the surface off', () => {
    const ctx = (r: SeedRefs, over: Partial<ApplyEventCtx> = {}): ApplyEventCtx => ({ accountId: r.accountId, installationId: r.installationId, repoId: r.repoId, repo: { accountId: r.accountId, repoId: r.repoId, ghRepoId: r.ghRepoId, fullName: r.repoFullName }, deliveryId: `d-${randomUUID()}`, pipelineOff: true, ...over });

    it("the engine's own pull-request watches still run: a merged install pull request reaches its definer", async () => {
      const r = await account();
      const merged = loadFixture<GithubPullRequestPayload>('pull_request.closed.merged.json');
      const payload = { ...merged, pull_request: { ...merged.pull_request, head: { ...merged.pull_request.head, ref: 'fx/engine-install-1.2.3', repo: { id: r.ghRepoId } }, base: { ...merged.pull_request.base, ref: 'main' } }, repository: { ...(merged as unknown as { repository: object }).repository, default_branch: 'main' } };
      const mapped = mapEvent('pull_request', payload as GithubPullRequestPayload, { allowlist: [] });
      const seen: string[] = [];
      const client = { query: async (sql: string) => { seen.push(sql); return { rows: [{ r: 'finished' }], rowCount: 1 }; } } as unknown as PoolClient;
      const out = await applyMappedEvent(client, ctx(r), mapped);
      expect(mapped.kind).toBe('transition_pr');
      expect(out).toEqual({ applied: 'setup_install_pr_closed', outcome: 'finished' });
      expect(seen.some((s) => s.includes('setup_install_pr_closed'))).toBe(true);
    });

    it('an ordinary pull request touches nothing: the pipeline half is skipped before any read', async () => {
      const r = await account();
      const mapped = mapEvent('pull_request', pull(r, 'pull_request.opened.json', 3107), { allowlist: [] });
      const seen: string[] = [];
      const client = { query: async (sql: string) => { seen.push(sql); return { rows: [], rowCount: 0 }; } } as unknown as PoolClient;
      expect(await applyMappedEvent(client, ctx(r), mapped)).toEqual({ applied: 'skipped', reason: 'surface_off' });
      expect(seen).toEqual([]);
    });

    it('without the flag (a direct caller) nothing changes', async () => {
      const r = await account();
      await seedWorkItem(admin, r.accountId, r.repoId, { ghNumber: 3108, stage: 'in_progress' });
      const mapped = mapEvent('pull_request', pull(r, 'pull_request.opened.json', 3108), { allowlist: [] });
      const out = await import('@fx/db/src/withTenant.js').then((m) => m.withTenant(appUserPool, r.accountId, (c) => applyMappedEvent(c, ctx(r, { pipelineOff: undefined }), mapped)));
      expect(out).toMatchObject({ applied: 'transitioned' });
    });
  });
});

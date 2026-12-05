import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { SURVEY_ROLE } from '@fulcrumaxe/runner-protocol';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { ENGINE_RUN_ROLES, SurfaceOffError } from '@fx/features/src/surfaceGuard.js';
import { clearSurfaceMemo } from '@fx/features/src/surfaceRead.js';
import { approveProposal, approveProposalBatch } from '../src/plan/approve.js';
import { createRecordingRunActionSignal, requestRunAction, SURFACE_GATED_RUN_ACTION_KINDS, RUN_ACTION_KINDS } from '../src/runActions/index.js';

/**
 * D#893 PR-6: the domain start points refuse an account that does not have the pipeline surface. Engine-only here is the production default (no rows);
 * all-on is the dev default. Each refusal must come BEFORE the first write.
 */
describe('start-point guards: work-item create and approve (proposals), run-action requests', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });
  beforeEach(async () => {
    clearSurfaceMemo();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    a = await seedAccount(admin, randomUUID());
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearSurfaceMemo();
  });

  const ctx = () => ({ pool: appPool, principal: { accountId: a.accountId, userId: a.userId } });
  async function proposal(n: number): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO proposals (id, account_id, repo_id, dedupe_key, sources, gh_number, title, summary, provenance, owner_process, state)
       VALUES ($1, $2, $3, $4, '{github_issue}'::text[], $5, 'Start me', 'a summary', 'external', 'product', 'new')`,
      [id, a.accountId, a.repoId, `gh:issue:${n}`, n],
    );
    return id;
  }
  const items = async (): Promise<number> => (await admin.query('SELECT count(*)::int AS n FROM work_items WHERE account_id = $1', [a.accountId])).rows[0].n;
  const states = async (): Promise<string[]> => (await admin.query('SELECT state FROM proposals WHERE account_id = $1 ORDER BY dedupe_key', [a.accountId])).rows.map((r) => r.state);
  const requests = async (): Promise<number> => (await admin.query('SELECT count(*)::int AS n FROM run_action_requests WHERE account_id = $1', [a.accountId])).rows[0].n;

  it('approveProposal, engine-only: refused with surface_off; no work item, the proposal stays new', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const id = await proposal(501);
    const before = await items();
    const err = await approveProposal(ctx(), id, async () => undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SurfaceOffError);
    expect((err as SurfaceOffError).code).toBe('surface_off');
    expect(await items()).toBe(before);
    expect(await states()).toEqual(['new']);
  });

  it('approveProposal, all-on: approves, creates the work item and files the start', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    const id = await proposal(502);
    const before = await items();
    const done = await approveProposal(ctx(), id, async () => undefined);
    expect(done.proposal.state).toBe('approved');
    expect(await items()).toBe(before + 1);
  });

  it('approveProposalBatch, engine-only: refused before the planner runs; nothing written', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const ids = [await proposal(511), await proposal(512)];
    const before = await items();
    const plan = vi.fn();
    await expect(approveProposalBatch(ctx(), a.repoId, ids, async () => undefined, plan)).rejects.toBeInstanceOf(SurfaceOffError);
    expect(plan).not.toHaveBeenCalled();
    expect(await items()).toBe(before);
    expect(await states()).toEqual(['new', 'new']);
  });

  it('requestRunAction: every start kind is refused engine-only with no row and no signal; cancel and resume_decision are never gated', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'production');
    const signal = createRecordingRunActionSignal();
    for (const kind of SURFACE_GATED_RUN_ACTION_KINDS) {
      await expect(requestRunAction(ctx(), { kind, targetId: a.workItemId, requestHash: `h-${kind}` }, { signal }), kind).rejects.toBeInstanceOf(SurfaceOffError);
    }
    expect(await requests()).toBe(0);
    expect(signal.sent).toEqual([]);
    const done = await requestRunAction(ctx(), { kind: 'cancel_run', targetId: a.runId, requestHash: 'h-cancel' }, { signal });
    expect(done.state).toBe('accepted');
    expect(await requests()).toBe(1);
  });

  it('requestRunAction: the gated kinds are exactly the start kinds', () => {
    expect([...RUN_ACTION_KINDS].filter((k) => !SURFACE_GATED_RUN_ACTION_KINDS.includes(k)).sort()).toEqual(['cancel_run', 'cancel_work_item', 'resume_decision']);
  });

  it('requestRunAction, all-on: an advance request is filed and signalled', async () => {
    vi.stubEnv('FX_DEPLOY_ENV', 'dev');
    const signal = createRecordingRunActionSignal();
    const done = await requestRunAction(ctx(), { kind: 'advance_work_item', targetId: a.workItemId, requestHash: 'h-adv' }, { signal });
    expect(done.state).toBe('accepted');
    expect(signal.sent).toHaveLength(1);
  });

  it('the engine run roles list is the protocol survey role (they are written twice because spend cannot import the protocol)', () => {
    expect([...ENGINE_RUN_ROLES]).toEqual([SURVEY_ROLE]);
  });
});

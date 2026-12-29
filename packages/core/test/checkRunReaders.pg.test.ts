import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { getRunInsight } from '../src/runs/insight.js';
import { getWorkItemActivity } from '../src/work-items/activity.js';
import { resumeAfterRefusedUpdate } from '../src/repos/refusedUpdate.js';
import { RESTACK_HELD_EVENT, RESTACK_RELEASED_EVENT, isRestackHeld, readRestackWait } from '../src/work-items/restackHold.js';

/**
 * A check-only run is stored as `check-runner`. Like a build, its dispatch number is the ISSUE's, never a pull request's, and it changes no code. Every reader that
 * tells a build apart by its role has to treat it the same way.
 */
describe('readers of an item with a check-only run', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let a: SeedRefs;
  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    a = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
  });
  const ctx = () => ({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId } });

  /** A build that reported its pull request, then a check of it, both dispatched at issue 42. */
  async function builtAndChecked(): Promise<{ build: string; check: string }> {
    await admin.query('DELETE FROM agent_runs WHERE work_item_id = $1', [a.workItemId]);
    const build = randomUUID();
    const check = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_pr_number, envelope, created_at)
       VALUES ($1, $2, $3, 'executor', 'runner', 'failed', 42, '{"pr_number": 77}'::jsonb, now() - interval '1 hour')`,
      [build, a.accountId, a.workItemId],
    );
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_pr_number) VALUES ($1, $2, $3, 'check-runner', 'runner', 'pending', 42)`, [check, a.accountId, a.workItemId]);
    return { build, check };
  }

  it('the item keeps its pull request number, and the check run shows none', async () => {
    const { check } = await builtAndChecked();
    const act = await getWorkItemActivity(ctx(), a.workItemId);
    expect(act.pr_number).toBe(77);
    expect((await getRunInsight(ctx(), check)).pr_number).toBeNull();
  });

  it('a check run does not hide a held restack; a later build does', async () => {
    const { build } = await builtAndChecked();
    await admin.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, code) VALUES ($1, $2, $3, 'acme/public', $4, 'refused', 'base_diverged')`,
      [a.accountId, a.workItemId, a.repoId, 'c'.repeat(64)],
    );
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload, created_at) VALUES ($1, $2, 1, $3, '{}'::jsonb, now() - interval '30 minutes')`, [a.accountId, build, RESTACK_HELD_EVENT]);
    const held = () => isRestackHeld(admin, a.accountId, a.workItemId);
    expect(await held()).toBe(true);
    // A claim that was taken for its one start and never arrived is tried once more; a job of the app that failed is not the start arriving.
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload, created_at) VALUES ($1, $2, 2, $3, '{}'::jsonb, now() - interval '5 minutes')`, [a.accountId, build, RESTACK_RELEASED_EVENT]);
    const waiting = async () => (await readRestackWait(admin, a.accountId, a.workItemId)).claimRecent;
    expect(await waiting()).toBe(true);
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'job_failed', $3)`, [a.accountId, a.workItemId, randomUUID()]);
    expect(await waiting()).toBe(true);
    await admin.query(`DELETE FROM run_events WHERE run_id = $1 AND seq = 2`, [build]);
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'pending')`, [randomUUID(), a.accountId, a.workItemId]);
    expect(await held()).toBe(false);
  });

  it('a job that failed after a refused publish does not keep a sent update in Needs a person', async () => {
    const item = a.workItemId;
    await admin.query('DELETE FROM work_item_driver_events WHERE work_item_id = $1', [item]);
    await admin.query(`UPDATE work_items SET stage = 'needs_human' WHERE id = $1`, [item]);
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'needs_human', now(), 'control_plane', 'republish_failed-1')`, [a.accountId, item]);
    for (const [kind, code, key] of [['escalated', 'republish_failed', 'republish_failed:1'], ['stopped', 'job_failed', randomUUID()]]) {
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, $3, $4, $5)`, [a.accountId, item, kind, code, key]);
    }
    expect(await resumeAfterRefusedUpdate(admin, a.accountId, item, 'test')).toBe(true);
  });
});

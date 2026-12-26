import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { getWorkItemActivity } from '../src/work-items/activity.js';

/** A review that stopped says so on the card, also when its code has no words of its own. */
describe('activity: a review stop', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
  });

  async function stoppedAt(stage: string, code: string, at = 'review'): Promise<SeedRefs> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1", [a.accountId]);
    await admin.query('UPDATE work_items SET stage = $2 WHERE id = $1', [a.workItemId, stage]);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)", [a.accountId, a.workItemId, code, `stop:${randomUUID()}:${at}:${code}`]);
    return a;
  }
  const notice = async (a: SeedRefs) => (await getWorkItemActivity({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId } }, a.workItemId)).notice;

  it.each([
    ['changes_requested', 'refused', 'The review stopped before it could record its result. Nothing is running. Press Continue the review to try again.'],
    ['pr_opened', 'incomplete', 'The review stopped before it could record its result. Nothing is running. Press Approve and review to try again.'],
    ['changes_requested', 'not_started_no_model', "A reviewer couldn't start, so the review stopped before it could finish. Nothing is running. Press Continue the review to try again."],
  ])('at %s a stop with the code %s has a notice', async (stage, code, reason) => {
    expect(await notice(await stoppedAt(stage, code))).toEqual({ kind: 'check_failed', reason });
  });

  it('a stop of another step says nothing there', async () => {
    expect(await notice(await stoppedAt('changes_requested', 'refused', 'build'))).toBeNull();
  });
});

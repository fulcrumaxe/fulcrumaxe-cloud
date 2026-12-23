import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount } from '@fx/db/test/helpers/seed.js';
import { getWorkItemActivity } from '../src/work-items/activity.js';
import { WORKSPACE_REPLACED_EVENT, WORKSPACE_REPLACED_SENTENCE } from '../src/work-items/workspaceReplaced.js';

/** A round that could not continue in its kept workspace says so on the card: what was only there is not in the new one. */
describe('activity: a replaced workspace', () => {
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

  it('shows the sentence on the run it happened to', async () => {
    const a = await seedAccount(admin, randomUUID());
    const id = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'local', 'succeeded')`, [id, a.accountId, a.workItemId]);
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, $3, $4::jsonb)`, [a.accountId, id, WORKSPACE_REPLACED_EVENT, JSON.stringify({ text: WORKSPACE_REPLACED_SENTENCE })]);
    const view = await getWorkItemActivity({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId } }, a.workItemId);
    expect(JSON.stringify(view)).toContain(WORKSPACE_REPLACED_SENTENCE);
  });
});

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount } from '@fx/db/test/helpers/seed.js';
import { getWorkItemActivity } from '../src/work-items/activity.js';
import { TREE_CHANGED_EVENT, treeChangedSentence } from '../src/work-items/treeCheck.js';

/** What a reviewer left in its checkout is a line on its run. */
describe("activity: a reviewer's checkout", () => {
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
    const text = treeChangedSentence({ changed: ['src/a.js'], nested: [] })!;
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'code-reviewer', 'local', 'succeeded')`, [id, a.accountId, a.workItemId]);
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, $3, $4::jsonb)`, [a.accountId, id, TREE_CHANGED_EVENT, JSON.stringify({ text })]);
    const view = await getWorkItemActivity({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId } }, a.workItemId);
    expect(JSON.stringify(view)).toContain(JSON.stringify('did not leave its checkout clean: 1 path differs from the commit ("src/a.js")').slice(1, -1));
  });
});

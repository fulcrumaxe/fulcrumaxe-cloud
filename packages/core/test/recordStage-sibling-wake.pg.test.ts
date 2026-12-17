import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { plannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { setPendingHooks } from '../src/pendingWork.js';
import { withTenant } from '../src/tenancy/withTenant.js';
import { recordStage } from '../src/work-items/recordStage.js';

/**
 * D#587 bug 163: a planned PR that merges wakes the auto-start sweep at once (a kick), so a sibling that waits on it is released within seconds, not at the next 15-minute tick.
 * Any other item that merges (no planned key, and no verification on) does not kick it.
 */
describe('recordStage kicks the sweep when a planned PR merges [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let markers: Map<string, number>;
  let kicked: string[];
  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
  });
  beforeEach(() => {
    markers = new Map();
    kicked = [];
    setPendingHooks({ store: { get: async (k) => markers.get(k) ?? null, set: async (k, v) => void markers.set(k, v), delete: async (k) => void markers.delete(k) }, kick: (name) => void kicked.push(name) });
  });
  afterEach(() => setPendingHooks(null));

  const merge = async (accountId: string, workItemId: string) => {
    await admin.query(`UPDATE work_items SET stage = 'pr_opened' WHERE id = $1`, [workItemId]);
    await withTenant(appPool, accountId, (client) => recordStage(client, { workItemId, toStage: 'merged', at: new Date(), source: 'webhook', sourceRef: `t:${workItemId}` }));
    await Promise.resolve();
  };

  it('a merged planned PR marks the sweep pending and kicks it', async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20 });
    await merge(f.t.accountId, f.kids.api!);
    expect(markers.has('pending:proposal-verify-sweep')).toBe(true);
    expect(kicked.filter((n) => n === 'proposal-verify-sweep')).toEqual(['proposal-verify-sweep']);
  });

  it('a merged item that is not a planned PR kicks nothing', async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20 });
    await merge(f.t.accountId, f.parent);
    expect(kicked).not.toContain('proposal-verify-sweep');
  });
});

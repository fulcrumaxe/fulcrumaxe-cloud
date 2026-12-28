import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { getWorkItemActivity } from '../src/work-items/activity.js';

/** An item whose build changed nothing says so, with the agent's own reason, both when it closed and when it went to a person. */
describe('activity: a build that changed nothing', () => {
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

  async function ended(stage: 'closed' | 'needs_human', ref: (run: string) => string, envelope: Record<string, unknown>): Promise<SeedRefs> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1", [a.accountId]);
    const run = (await admin.query<{ id: string }>(
      "INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, 'executor', 'local', 'succeeded', $3::jsonb) RETURNING id",
      [a.accountId, a.workItemId, JSON.stringify(envelope)],
    )).rows[0]!.id;
    await admin.query('UPDATE work_items SET stage = $2 WHERE id = $1', [a.workItemId, stage]);
    await admin.query(
      "INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'in_progress', $3, 'control_plane', $4, now())",
      [a.accountId, a.workItemId, stage, ref(run)],
    );
    return a;
  }
  const notice = async (a: SeedRefs) => (await getWorkItemActivity({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId } }, a.workItemId)).notice;

  it("a closed follow-up gives the agent's no_change reason", async () => {
    const a = await ended('closed', (run) => `no_change:${run}`, { verdict: 'done', summary: 'long account', no_change: 'The suite already passes.' });
    expect(await notice(a)).toEqual({ kind: 'no_change', reason: "Nothing needed changing. No pull request was opened and this was closed. Reopen it if that is wrong. The agent's reason: The suite already passes." });
  });

  it('an item that goes to a person falls back to the summary, and says what can be done', async () => {
    const a = await ended('needs_human', (run) => `build_failed:no_change:${run}`, { verdict: 'done', summary: 'It was done already.' });
    expect(await notice(a)).toEqual({ kind: 'no_change', reason: "Nothing needed changing. No pull request was opened. Press Build again, or close this. The agent's reason: It was done already." });
  });

  it('another way into those stages says nothing of it', async () => {
    const a = await ended('closed', () => `operator_close:${randomUUID()}`, { verdict: 'done', no_change: 'x' });
    expect((await notice(a))?.kind).not.toBe('no_change');
  });
});

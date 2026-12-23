import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { getWorkItemActivity } from '../src/work-items/activity.js';

/** Item 64: a card at Needs a person after the automatic fixes quotes the reviewers' objection and names a step, never the builder's last account. */
describe('activity: the notice when the automatic fixes cannot go further', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  const HEAD = 'b'.repeat(40);
  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
  });

  async function item(): Promise<SeedRefs> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query(`UPDATE work_items SET stage = 'needs_human' WHERE id = $1`, [a.workItemId]);
    return a;
  }
  async function run(a: SeedRefs, role: string, envelope: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, $4, 'local', 'succeeded', $5::jsonb)`, [id, a.accountId, a.workItemId, role, JSON.stringify(envelope)]);
    return id;
  }
  async function event(a: SeedRefs, kind: string, code: string | null, reasons: string[], head: string | null, runId: string | null): Promise<void> {
    await admin.query(
      `INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, run_id, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [a.accountId, a.workItemId, kind, code, reasons, head, runId, randomUUID()],
    );
  }
  async function reviewed(a: SeedRefs): Promise<void> {
    const security = await run(a, 'security-reviewer', { verdict: 'needs-fix', findings: ['test/copy.test.mjs fails because of the change'], summary: 's' });
    const code = await run(a, 'code-reviewer', { verdict: 'pass', findings: [], summary: 'all good here' });
    await event(a, 'review_started', null, ['security_reviewer'], HEAD, security);
    await event(a, 'review_started', null, ['code_reviewer'], HEAD, code);
  }
  const notice = async (a: SeedRefs) => (await getWorkItemActivity({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId } }, a.workItemId)).notice;

  it('rounds used up: the reviewers who did not pass are quoted, not the builder', async () => {
    const a = await item();
    await run(a, 'executor', { summary: 'BUILDER ACCOUNT: everything is done.' });
    await reviewed(a);
    await event(a, 'escalated', 'max_fix_rounds', [], HEAD, null);
    const n = await notice(a);
    expect(n?.kind).toBe('needs_human');
    expect(n?.reason).toContain('Security reviewer: test/copy.test.mjs fails because of the change');
    expect(n?.reason).toContain('merge or close it on GitHub.');
    expect(n?.reason).not.toContain('BUILDER ACCOUNT');
    expect(n?.reason).not.toContain('all good here');
  });

  it('a fix round that cannot fix it: its reason, the objection, and a step', async () => {
    const a = await item();
    await reviewed(a);
    const fix = await run(a, 'executor', { summary: 'BUILDER ACCOUNT', cannot_fix: 'The finding asks for a change outside what I may edit.' });
    await event(a, 'stopped', 'fix_cannot_in_code', [], null, fix);
    const n = await notice(a);
    expect(n?.reason).toContain('The fix round changed nothing');
    expect(n?.reason).toContain('The finding asks for a change outside what I may edit.');
    expect(n?.reason).toContain('Security reviewer: test/copy.test.mjs fails');
    expect(n?.reason).toContain('merge or close it on GitHub.');
    expect(n?.reason).not.toContain('BUILDER ACCOUNT');
  });
});

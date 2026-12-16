import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { addSpec, plannedFixture, type PlannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { createRecordingRunActionSignal } from '@fx/core/src/runActions/index.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { approveSubItem } from '@fx/core/src/decisions/approveSubItem.js';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { runActionDeps } from '../src/routes/run-actions.js';
import { subItemApprovalDeps } from '../src/routes/subItemApprovals.js';
import { queueActionDeps } from '../src/routes/work-item-actions.js';

/**
 * [pg] Every card action on a planned-PR child and on a follow-up child, through the real routes, modelled on follow-up-child-approve.test.ts and extending
 * planned-child-card-actions.test.ts to the actions it does not cover: Treat as a feature, Remove from queue, Queue again, and the never-no_issue checks of
 * criteria 6 and 10. Both kinds of child carry a planned PR key and no issue of their own; `has_issue` (the one resolved fact) answers from the parent for both
 * alike, so no verdict for either ever answers `no_issue` while the parent has an issue.
 */
const LOGIN = 'fx_planned_pr_child_actions_test';
const HEAD = 'c'.repeat(40);
const PR = 41;

describe('card actions on a planned-PR child and a follow-up child [pg]', { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let receiptPool: Pool;
  const signal = createRecordingRunActionSignal();

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.API_DATABASE_URL_APP_USER!);
    u.username = LOGIN;
    u.password = '';
    receiptPool = createPool(u.toString());
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end(), receiptPool.end()]);
  });
  beforeEach(() => {
    runActionDeps.getRunActionSignal = () => signal;
    subItemApprovalDeps.getApprover = async () => (input) =>
      approveSubItem({ pool: receiptPool, principal: input.principal, child: { buildSupported: true, room: async () => ({ fits: true, remainingUsd: 100, priceUsd: 1 }) } }, { workItemId: input.workItemId, key: input.key });
    signal.sent.length = 0;
  });
  afterEach(() => {
    runActionDeps.getRunActionSignal = () => null;
    subItemApprovalDeps.getApprover = async () => null;
    queueActionDeps.dequeue = null;
  });

  interface Kid { f: PlannedFixture; child: string }

  /** A planned-PR child of an approved parent (issue 41 by default), put at `stage`. */
  async function plannedChild(o: { stage?: string; parentIssue?: number | null } = {}): Promise<Kid> {
    const f = await plannedFixture(admin, appUserPool, { table: undefined, dial: 'ask', weeklyUsd: null });
    const issue = o.parentIssue === undefined ? PR : o.parentIssue;
    await admin.query('UPDATE work_items SET gh_number = $2 WHERE id = $1', [f.parent, issue]);
    const child = f.kids.api!;
    if (o.stage !== undefined) await admin.query('UPDATE work_items SET stage = $2 WHERE id = $1', [child, o.stage]);
    return { f, child };
  }

  /** A follow-up child of an approved parent (issue 41 by default), with its own Spec, put at `stage`. */
  async function followUpChild(o: { stage?: string; parentIssue?: number | null } = {}): Promise<Kid> {
    const f = await plannedFixture(admin, appUserPool, { table: [], dial: 'ask', weeklyUsd: null });
    const issue = o.parentIssue === undefined ? PR : o.parentIssue;
    await admin.query('UPDATE work_items SET gh_number = $2 WHERE id = $1', [f.parent, issue]);
    const followUp = (await admin.query<{ id: string }>(
      `INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id`,
      [f.t.accountId, f.parent, randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')],
    )).rows[0]!.id;
    const child = await withTenant(appUserPool, f.t.accountId, f.t.userId, async (c) => (await c.query<{ o_child_id: string }>('SELECT * FROM follow_up_child_create($1)', [followUp])).rows[0]!.o_child_id);
    await addSpec(admin, f.t, child, 1);
    if (o.stage !== undefined) await admin.query('UPDATE work_items SET stage = $2 WHERE id = $1', [child, o.stage]);
    return { f, child };
  }

  async function post(k: Kid, verb: string, body?: unknown): Promise<Response> {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: k.f.t.accountId, userId: k.f.t.userId })}` });
    if (body !== undefined) h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${k.child}/${verb}`, { method: 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const err = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;
  const requests = async (k: Kid) => (await admin.query('SELECT kind FROM run_action_requests WHERE target_id = $1', [k.child])).rows.map((r) => r.kind as string);
  const stageOf = async (id: string) => (await admin.query<{ stage: string }>('SELECT stage FROM work_items WHERE id = $1', [id])).rows[0]!.stage;

  /** A review-passed item whose newest gate answer and newest enqueue name pull request 41 - the minimal rows readMergeQueueState derives `queued` from. */
  async function enqueue(k: Kid) {
    const ev = (kind: string, key: string) => admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, $3, $4, 'queue', '{}', $5, $6)`, [k.f.t.accountId, k.child, kind, key, HEAD, PR]);
    await ev('merge_gate', 'g');
    await ev('merge_enqueued', 'e');
  }
  const dequeue = (k: Kid) => admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_dequeued', 'd', 'ci_failure', '{actor_app}', $3, $4)`, [k.f.t.accountId, k.child, HEAD, PR]);

  describe.each([
    { label: 'a planned-PR child', make: plannedChild },
    { label: 'a follow-up child', make: followUpChild },
  ])('$label', ({ make }) => {
    it('criterion 3: Request changes at pr_opened is accepted, moves to changes_requested with a request_changes: source, and starts a fix round', async () => {
      const k = await make({ stage: 'pr_opened' });
      const res = await post(k, 'request-changes', { note: 'Resolve the conflict with main and keep both edits.' });
      expect(res.status).toBe(202);
      expect(await stageOf(k.child)).toBe('changes_requested');
      const t = (await admin.query<{ source_ref: string }>('SELECT source_ref FROM work_item_transitions WHERE work_item_id = $1 ORDER BY at DESC LIMIT 1', [k.child])).rows[0]!;
      expect(t.source_ref.startsWith('request_changes:')).toBe(true);
      expect(await requests(k)).toEqual(['advance_work_item']);
    });

    it('criterion 6: Approve at review_passed or needs_human files advance_work_item, never 409 not_approvable "work item has no GitHub issue"', async () => {
      for (const stage of ['review_passed', 'needs_human']) {
        const k = await make({ stage });
        const res = await post(k, 'approve');
        expect(res.status, stage).toBe(202);
        expect(await requests(k), stage).toEqual(['advance_work_item']);
      }
    });

    it('criterion 7: Close works at a CLOSABLE_STAGES stage, and is refused with close_on_github at a pull-request stage, as for any item', async () => {
      const closable = await make({ stage: 'needs_human' });
      const okRes = await post(closable, 'close');
      expect(okRes.status).toBe(200);
      expect(await stageOf(closable.child)).toBe('closed');

      const open = await make({ stage: 'pr_opened' });
      const refused = await post(open, 'close');
      expect(refused.status).toBe(409);
      expect((await err(refused)).code).toBe('action_not_available');
      expect(await stageOf(open.child)).toBe('pr_opened');
    });

    it('criterion 8: Back to discussion and Re-spec are refused (state) with the parent sentence, never no_issue', async () => {
      const k = await make({ stage: 'needs_human' });
      for (const verb of ['back-to-discussion', 'respec']) {
        const res = await post(k, verb);
        expect(res.status, verb).toBe(409);
        const e = await err(res);
        expect(e.code, verb).toBe('action_not_available');
        expect(e.message, verb).toContain('parent');
        expect(e.message, verb).not.toBe('work item has no GitHub issue');
      }
    });

    it('criterion 9: Treat as a feature is refused (a child is never at discussing)', async () => {
      const k = await make({ stage: 'pr_opened' });
      const res = await post(k, 'treat-as-feature');
      expect(res.status).toBe(409);
      expect((await err(res)).code).toBe('action_not_available');
    });

    it('criterion 9: Remove from queue and Queue again answer exactly as for a top-level item in the same queue state', async () => {
      const queued = await make({ stage: 'review_passed' });
      await enqueue(queued);
      queueActionDeps.dequeue = async () => 'dequeued';
      const removeRes = await post(queued, 'remove-from-queue');
      expect(removeRes.status).toBe(200);
      expect(await stageOf(queued.child)).toBe('review_passed');

      const removed = await make({ stage: 'review_passed' });
      await enqueue(removed);
      await dequeue(removed);
      const againRes = await post(removed, 'queue-again');
      expect(againRes.status).toBe(202);
      expect(await requests(removed)).toEqual(['advance_work_item']);

      const notQueued = await make({ stage: 'review_passed' });
      const notQueuedRes = await post(notQueued, 'remove-from-queue');
      expect(notQueuedRes.status).toBe(409);
      expect((await err(notQueuedRes)).code).toBe('not_in_queue');
    });

    it('criterion 10: no verdict answers no_issue while the parent has an issue, across every card action', async () => {
      for (const [verb, stage] of [['request-changes', 'pr_opened'], ['approve', 'needs_human'], ['close', 'needs_human'], ['back-to-discussion', 'needs_human'], ['respec', 'needs_human'], ['treat-as-feature', 'pr_opened']] as const) {
        const k = await make({ stage });
        const res = await post(k, verb, verb === 'request-changes' ? { note: 'x' } : undefined);
        if (res.status === 409) expect((await err(res)).code, verb).not.toBe('no_issue');
      }
    });

    it('a child whose parent has no issue is refused the driven actions with a sentence naming the parent, never "work item has no GitHub issue"', async () => {
      const k = await make({ stage: 'pr_opened', parentIssue: null });
      const res = await post(k, 'request-changes', { note: 'x' });
      expect(res.status).toBe(409);
      const e = await err(res);
      expect(e.code).toBe('action_not_available');
      expect(e.message).toContain('planned PR belongs to');
      expect(await requests(k)).toEqual([]);
    });
  });
});

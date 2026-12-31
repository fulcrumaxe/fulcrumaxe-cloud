import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { addSpec, plannedFixture, row, TABLE, type PlannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { approveSubItem } from '@fx/core/src/decisions/approveSubItem.js';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { createRecordingRunActionSignal } from '@fx/core/src/runActions/index.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { CHILD_LAUNCH_SENTENCES } from '@fx/core/src/decisions/childLaunch.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { runActionDeps } from '../src/routes/run-actions.js';
import { subItemApprovalDeps } from '../src/routes/subItemApprovals.js';
import { activityResponseSchema } from '../src/routes/work-item-activity.js';

/** [pg] What the Pipeline card is told before a click: a start the approve route would refuse is named, and a split parent's planned PRs are counted with the reason they have not started. */
const LOGIN = 'fx_card_truth_test';

describe('activity read: approve_blocked and split_children [pg]', { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let receiptPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.API_DATABASE_URL_APP_USER!);
    u.username = LOGIN;
    u.password = '';
    receiptPool = createPool(u.toString());
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end(), receiptPool.end()]);
  });
  beforeEach(() => {
    runActionDeps.getRunActionSignal = () => createRecordingRunActionSignal();
    subItemApprovalDeps.getApprover = async () => (input) =>
      approveSubItem({ pool: receiptPool, principal: input.principal, child: { buildSupported: true, room: async () => ({ fits: true, remainingUsd: 100, priceUsd: 1 }) } }, { workItemId: input.workItemId, key: input.key });
  });
  afterEach(() => {
    runActionDeps.getRunActionSignal = () => null;
    subItemApprovalDeps.getApprover = async () => null;
  });

  type Who = { accountId: string; userId: string };
  type Split = { planned: number; made: number; started: number; closed: number; held: Array<{ sentence: string | null; count: number }> };
  /** Every planned PR of the current Spec is accounted for once. */
  const addsUp = (s: Split) => {
    expect(s.made).toBeLessThanOrEqual(s.planned);
    expect(s.started + s.closed + s.held.reduce((n, g) => n + g.count, 0)).toBe(s.made);
  };
  async function splitParent(o: { envelopeUsd?: number | null } = {}): Promise<{ f: PlannedFixture; who: Who }> {
    const f = await plannedFixture(admin, appUserPool, { envelopeUsd: o.envelopeUsd === undefined ? 200 : o.envelopeUsd });
    await admin.query(`UPDATE work_items SET stage = 'spec_ready', gh_number = 13 WHERE id = $1`, [f.parent]);
    return { f, who: { accountId: f.t.accountId, userId: f.t.userId } };
  }
  /** A follow-up item filed on the parent, made by the real definer, with its own Spec. */
  async function followUp(f: PlannedFixture): Promise<string> {
    const id = (await admin.query<{ id: string }>(
      `INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id`,
      [f.t.accountId, f.parent, randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')])).rows[0]!.id;
    const child = await withTenant(appUserPool, f.t.accountId, f.t.userId, async (c) => (await c.query<{ o_child_id: string }>('SELECT * FROM follow_up_child_create($1)', [id])).rows[0]!.o_child_id);
    await addSpec(admin, f.t, child, 1);
    return child;
  }
  /** Every planned part is merged: a follow-up no longer waits for order. */
  const partsFinished = (f: PlannedFixture) => admin.query(`UPDATE work_items SET stage = 'merged' WHERE parent_id = $1 AND planned_pr_key IS NOT NULL AND follow_up_id IS NULL`, [f.parent]);
  const running = (f: PlannedFixture, id: string) => admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'production', 'running')`, [f.t.accountId, id]);
  const stage = (id: string, to: string) => admin.query('UPDATE work_items SET stage = $2 WHERE id = $1', [id, to]);
  const call = async (who: Who, path: string, method = 'GET') =>
    handleApiRequest(new Request(`http://localhost/api/v1/work-items/${path}`, { method, headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` } }), appUserPool, platformOpsPool, ROUTES);
  const read = async (who: Who, id: string) => {
    const res = await call(who, `${id}/activity`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { approve_blocked?: string; split_children?: Split; child_launch?: { code: string | null; sentence: string | null; warning: { sentence: string } | null } };
    expect(activityResponseSchema.parse(body)).toEqual(body);
    return body;
  };

  /** An internal item with an issue at Triaged; `kind` gives it a discussion of that kind (the pipeline has sorted it). */
  async function triaged(kind: string | null): Promise<{ who: Who; id: string }> {
    const f = await plannedFixture(admin, appUserPool, { weeklyUsd: null, dial: null });
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', 12)`, [id, f.t.accountId, f.t.repoId]);
    if (kind !== null) {
      const d = randomUUID();
      await admin.query(`INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, 7, $3, 'A discussion', $4, 'internal', 'system')`, [d, f.t.accountId, kind, id]);
      await admin.query('UPDATE work_items SET discussion_id = $1 WHERE id = $2', [d, id]);
    }
    return { who: { accountId: f.t.accountId, userId: f.t.userId }, id };
  }

  it.each([
    ['feature', 'already_triaged'],
    ['question', 'question'],
  ])('a %s item the pipeline already sorted, still at Triaged, is named as blocked, and the approve route refuses it', async (kind, code) => {
    const { who, id } = await triaged(kind);
    expect((await read(who, id)).approve_blocked).toBe(code);
    const res = await call(who, `${id}/approve`, 'POST');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_approvable');
  });

  it.each([null, 'bug'])('an item the route accepts (discussion kind %s) carries no approve_blocked', async (kind) => {
    const { who, id } = await triaged(kind);
    expect(Object.keys(await read(who, id))).not.toContain('approve_blocked');
    expect((await call(who, `${id}/approve`, 'POST')).status).toBe(202);
  });

  it('a split parent: how many planned PRs have not started and why, with the sentences their own cards show; a started one is counted; an ordinary item has none', async () => {
    const f = await plannedFixture(admin, appUserPool, { envelopeUsd: 200 });
    const who = { accountId: f.t.accountId, userId: f.t.userId };
    await admin.query(`UPDATE work_items SET stage = 'spec_ready', gh_number = 13 WHERE id = $1`, [f.parent]);
    const first = (await read(who, f.parent)).split_children!;
    expect(first).toMatchObject({ planned: 3, made: 3, started: 0 });
    // `api` and `docs` have nothing holding them; `ui` waits on `api`.
    expect(first.held).toEqual(expect.arrayContaining([{ sentence: CHILD_LAUNCH_SENTENCES.ready_to_start, count: 2 }, { sentence: 'Waiting for The API to open its pull request.', count: 1 }]));

    // The parent's limit has no room: all three name it, as their cards do (a person's Start is not held by a sibling, so the limit is what stops it).
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 0.0001, version + 1, created_by FROM approval_envelopes WHERE id = $1 ORDER BY version DESC LIMIT 1`, [f.envelope]);
    expect((await read(who, f.parent)).split_children!.held).toEqual([{ sentence: CHILD_LAUNCH_SENTENCES.parent_envelope_reached, count: 3 }]);

    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'production', 'running')`, [f.t.accountId, f.kids.api]);
    expect((await read(who, f.parent)).split_children).toMatchObject({ planned: 3, made: 3, started: 1 });

    const plain = await triaged(null);
    await admin.query(`UPDATE work_items SET stage = 'spec_ready' WHERE id = $1`, [plain.id]);
    expect(Object.keys(await read(plain.who, plain.id))).not.toContain('split_children');
  });

  it('follow-ups filed on a split parent, waiting or started, are not planned PRs', async () => {
    const { f, who } = await splitParent();
    await followUp(f);
    await running(f, await followUp(f));
    const waiting = (await read(who, f.parent)).split_children!;
    expect(waiting).toMatchObject({ planned: 3, made: 3, started: 0 });
    addsUp(waiting);
    for (const key of ['api', 'ui', 'docs']) await stage(f.kids[key]!, 'merged');
    const done = (await read(who, f.parent)).split_children!;
    expect(done).toEqual({ planned: 3, made: 3, started: 3, closed: 0, held: [] });
  });

  it('a planned PR a newer Spec dropped is not counted', async () => {
    const { f, who } = await splitParent();
    for (const key of ['api', 'ui', 'docs']) await stage(f.kids[key]!, 'merged');
    await addSpec(admin, f.t, f.parent, 2, [TABLE[0], row('ui', 'The screen', ['api'])]);
    expect((await read(who, f.parent)).split_children).toEqual({ planned: 2, made: 2, started: 2, closed: 0, held: [] });
  });

  it('closed, merged, started and held planned PRs add up', async () => {
    const { f, who } = await splitParent();
    await stage(f.kids.api!, 'merged');
    await stage(f.kids.docs!, 'closed');
    const split = (await read(who, f.parent)).split_children!;
    expect(split).toMatchObject({ planned: 3, made: 3, started: 1, closed: 1 });
    addsUp(split);
  });

  it('each held line is what that planned PR\'s own card says to the same person, and a member is not told they can start it', async () => {
    const { f, who } = await splitParent();
    const member = { accountId: who.accountId, userId: randomUUID() };
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [member.userId, `${member.userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [who.accountId, member.userId]);
    for (const viewer of [who, member]) {
      const cards = new Map<string | null, number>();
      for (const key of ['api', 'ui', 'docs']) {
        const card = (await read(viewer, f.kids[key]!)).child_launch;
        const said = [card?.sentence, card?.warning?.sentence].filter(Boolean).join(' ') || null;
        cards.set(said, (cards.get(said) ?? 0) + 1);
      }
      const held = (await read(viewer, f.parent)).split_children!.held;
      expect(new Map(held.map((g) => [g.sentence, g.count]))).toEqual(cards);
    }
    expect(JSON.stringify((await read(member, f.parent)).split_children)).not.toContain('start it now');
  });

  it('the split read does not wait on the parent\'s spend-limit lock', async () => {
    const { f, who } = await splitParent();
    const holder = await adminPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${who.accountId}:envelope:${f.envelope}`]);
      const answered = await Promise.race([read(who, f.parent).then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
      expect(answered).toBe(true);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it.each([
    ['parent_closed', { envelopeUsd: 20 }],
    ['parent_no_envelope', { envelopeUsd: null }],
  ] as const)('a follow-up at Triaged the route answers %s for carries that reason before the click, and offers no start of its own', async (code, o) => {
    const { f, who } = await splitParent(o);
    const child = await followUp(f);
    await partsFinished(f);
    if (code === 'parent_closed') await stage(f.parent, 'closed');
    const launch = (await read(who, child)).child_launch;
    expect(launch).toMatchObject({ code, sentence: expect.stringContaining(code === 'parent_closed' ? 'The item it came from was closed' : 'planned PR') });
    const res = await call(who, `${child}/approve`, 'POST');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
  });

  it('a follow-up nothing holds back carries no launch line: its own Approve button starts it', async () => {
    const { f, who } = await splitParent();
    const child = await followUp(f);
    // While a planned part is unfinished the card says so, and Approve answers the same code.
    expect((await read(who, child)).child_launch).toMatchObject({ code: 'planned_parts_open', sentence: expect.stringContaining('planned part') });
    expect(await refusal(who, child)).toBe('planned_parts_open');
    await partsFinished(f);
    expect(Object.keys(await read(who, child))).not.toContain('child_launch');
    expect((await call(who, `${child}/approve`, 'POST')).status).toBe(202);
  });

  /** A parent of one PR with a follow-up item, both on the parent's approved Spec. */
  async function singleWithFollowUp(): Promise<{ f: PlannedFixture; who: Who; child: string }> {
    const f = await plannedFixture(admin, appUserPool, { table: [], envelopeUsd: 200 });
    await admin.query(`UPDATE work_items SET stage = 'spec_ready', gh_number = 13 WHERE id = $1`, [f.parent]);
    return { f, who: { accountId: f.t.accountId, userId: f.t.userId }, child: await followUp(f) };
  }
  const refusal = async (who: Who, id: string) => {
    const res = await call(who, `${id}/approve`, 'POST');
    expect(res.status).toBe(409);
    return ((await res.json()) as { error: { code: string } }).error.code;
  };

  it('a new Spec approved with no run on it yet: the follow-up\'s card names it as the route does, until a run is pinned to it', async () => {
    const { f, who, child } = await singleWithFollowUp();
    const v2 = await addSpec(admin, f.t, f.parent, 2, []);
    await withTenant(appUserPool, f.t.accountId, f.t.userId, (c) => c.query(`SELECT work_item_approval_record($1, 'reapprove_after_respec')`, [f.parent]));
    const card = (await read(who, child)).child_launch!;
    expect(card.code).toBe('no_anchor_run');
    expect(card.sentence).toContain('has not started on its approved Spec yet');
    expect(await refusal(who, child)).toBe(card.code);
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, spec_version_id) VALUES ($1, $2, 'executor', 'production', 'succeeded', $3)`, [f.t.accountId, f.parent, v2]);
    expect((await read(who, child)).child_launch).toBeUndefined();
    expect((await call(who, `${child}/approve`, 'POST')).status).toBe(202);
  });

  it('planned PRs of a re-approved parent with no run on the new Spec say the same, and are not offered a Start', async () => {
    const { f, who } = await splitParent();
    await addSpec(admin, f.t, f.parent, 2, TABLE);
    await withTenant(appUserPool, f.t.accountId, f.t.userId, (c) => c.query(`SELECT work_item_approval_record($1, 'reapprove_after_respec')`, [f.parent]));
    const card = (await read(who, f.kids.api!)).child_launch!;
    expect(card).toMatchObject({ code: 'no_anchor_run', offers: null });
    expect(await refusal(who, f.kids.api!)).toBe(card.code);
  });

  it('a parent no person ever approved: the card gives the route\'s reason, not a changed Spec', async () => {
    const { f, who, child } = await singleWithFollowUp();
    await admin.query('DELETE FROM work_item_approvals WHERE work_item_id = $1', [f.parent]);
    const card = (await read(who, child)).child_launch!;
    expect(card.code).toBe('parent_not_approved');
    expect(card.sentence).toContain('No person has approved');
    expect(card.sentence).not.toContain('Spec changed');
    expect(await refusal(who, child)).toBe(card.code);
  });
});

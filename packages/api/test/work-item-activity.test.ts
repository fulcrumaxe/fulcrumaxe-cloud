import { createHash, randomUUID } from 'node:crypto';
import { COPY } from '@fulcrumaxe/runner-protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { ACTIVITY_LIMITS, REVIEW_LIMIT_WAIT_CODE, REVIEW_SELF_CLEARING_WAIT_CODES, readOutcomeCodes, resetDisplayVisibilityCache, reviewerNoVerdictSentence } from '@fx/core/src/work-items/activity.js';
import { closeWorkItem, requestChanges } from '@fx/core/src/work-items/operatorMoves.js';
import { maxFixRounds } from '@fx/spend';
import { RUNNER_DAILY_LIMIT_PAUSE, RUNNER_DAILY_LIMIT_SENTENCE, SELF_CLEARING_REVIEW_WAITS, SELF_CLEARING_WAIT_SENTENCES, markBuildNeedsHuman } from '@fx/pipeline';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { activityResponseSchema, verifyAttemptSchema, workItemActivityRoutes } from '../src/routes/work-item-activity.js';
import { engineSettingsDeps } from '../src/routes/engine.js';
import { envelopeDeps } from '../src/routes/proposal-envelopes.js';
import { SPLIT_BUDGET_SHORT_CODE } from '@fx/core/src/work-items/driverEvents.js';
import { seedAccountWithMember } from './helpers/seed.js';
import { plannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';

const FX_SESSION_SECRET = 's'.repeat(32);

interface Activity {
  stage: string;
  repo: { owner: string; name: string } | null;
  issue_number: number | null;
  pr_number: number | null;
  auto_merge: boolean;
  comments: Array<{ role: string | null; body: string; created_at: string }>;
  comments_truncated: boolean;
  spec: { version: number; body: string } | null;
  runs: Array<{ id: string; role: string; status: string; usd: number | null; created_at: string; summary: string | null; lines: Array<{ at: string; text: string }> }>;
  runs_truncated: boolean;
  steps: Array<{ kind: string; state: string; code: string | null; result: string | null; reasons: string[]; at: string; finished_at: string | null }>;
  notice: { kind: 'not_feasible' | 'needs_human' | 'check_failed' | 'no_file_list' | 'respec_failed' | 'build_slot_wait' | 'resume_refused' | 'spec_refused' | 'review_limit_wait'; reason: string; resets_at?: string } | null;
  actions: string[];
  close_on_github: boolean;
  request_changes_blocked: 'live' | 'rounds' | null;
  change_requests: Array<{ mine: boolean; name: string | null; note: string; at: string; state: string; run_id: string | null }>;
  closings?: Array<{ mine: boolean; name: string | null; reason: string | null; at: string }>;
}

/** D#483 P4: GET /api/v1/work-items/{id}/activity against real Postgres: what it reads, what it bounds, who may call it. */
describe('GET /api/v1/work-items/{id}/activity (D#483 P4)', { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;

  // D#845 ON-10e2b: the live visibility read the route uses; private unless a test says otherwise.
  let visibility: 'private' | 'public' | 'unknown' | 'throws' = 'private';
  beforeAll(async () => {
    engineSettingsDeps.getVisibility = () => async () => (visibility === 'throws' ? Promise.reject(new Error('lookup down')) : visibility);
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = FX_SESSION_SECRET;
  });
  afterAll(async () => {
    engineSettingsDeps.getVisibility = null;
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  async function get(id: string, identity: { userId: string; accountId: string }): Promise<Response> {
    const token = await signSession(identity);
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${token}` });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${id}/activity`, { headers }), appUserPool, platformOpsPool, ROUTES);
  }

  async function seedItem(accountId: string, opts: { autoMerge?: boolean; stage?: string; withRepo?: boolean } = {}) {
    const repoId = randomUUID();
    if (opts.withRepo !== false) {
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, settings) VALUES ($1, $2, $3, 'team', 'acme', 'docs', $4::jsonb)`, [
        repoId,
        accountId,
        Math.floor(Math.random() * 1e9),
        JSON.stringify(opts.autoMerge === undefined ? {} : { autoMerge: opts.autoMerge }),
      ]);
    }
    const itemId = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', $4, 42)`, [
      itemId,
      accountId,
      opts.withRepo === false ? null : repoId,
      opts.stage ?? 'pr_opened',
    ]);
    return { itemId, repoId };
  }

  async function seedDiscussion(accountId: string, itemId: string): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind)
       VALUES ($1, $2, $3, 'feature', 'A discussion', $4, 'internal', 'system')`,
      [id, accountId, Math.floor(Math.random() * 1e9), itemId],
    );
    await admin.query(`UPDATE work_items SET discussion_id = $1 WHERE id = $2`, [id, itemId]);
    return id;
  }

  async function seedRun(accountId: string, itemId: string, p: { role: string; status: string; usd?: number; envelope?: unknown; createdAt?: string; prNumber?: number; headSha?: string; parent?: string }): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, usd, envelope, created_at, dispatch_pr_number, head_sha, parent_run_id)
       VALUES ($1, $2, $3, $4, 'production', $5, $6, $7::jsonb, COALESCE($8::timestamptz, now()), $9, $10, $11)`,
      [id, accountId, itemId, p.role, p.status, p.usd ?? null, p.envelope === undefined ? null : JSON.stringify(p.envelope), p.createdAt ?? null, p.prNumber ?? null, p.headSha ?? null, p.parent ?? null],
    );
    return id;
  }

  async function seedComment(accountId: string, discussionId: string, p: { role: string; body: string; signed?: boolean; at: string; deleted?: boolean }) {
    const runId = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status) VALUES ($1, $2, $3, 'production', 'succeeded')`, [runId, accountId, p.role]);
    await admin.query(
      `INSERT INTO discussion_comments (account_id, discussion_id, author_kind, role, agent_run_id, body, provenance, origin, system_signed, created_at, deleted_at)
       VALUES ($1, $2, 'agent', $3, $4, $5, 'internal', 'fx', $6, $7::timestamptz, $8)`,
      [accountId, discussionId, p.role, runId, p.body, p.signed !== false, p.at, p.deleted ? new Date() : null],
    );
  }

  async function seedEvent(accountId: string, runId: string, seq: number, kind: string, payload: Record<string, unknown>) {
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, $3, $4, $5::jsonb)`, [accountId, runId, seq, kind, JSON.stringify(payload)]);
  }

  it('registers one session-only member GET with a read rate class', () => {
    expect(workItemActivityRoutes).toHaveLength(2);
    for (const r of workItemActivityRoutes) {
      expect(r.method).toBe('GET');
      expect(r.principals).toEqual(['session']);
      expect(r.minRole).toBe('member');
    }
    const [route] = workItemActivityRoutes;
    expect(route!.method).toBe('GET');
    expect(route!.principals).toEqual(['session']);
    expect(route!.minRole).toBe('member');
    expect(route!.idempotency).toBe('never');
    expect(ROUTES).toContain(route);
  });

  it('an item with nothing recorded answers every empty state', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId } = await seedItem(accountId, { withRepo: false, stage: 'triaged' });
    const res = await get(itemId, { accountId, userId });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Activity;
    expect(activityResponseSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ stage: 'triaged', halted: false, repo: null, pr_number: null, auto_merge: false, comments: [], spec: null, runs: [], steps: [], runs_truncated: false, comments_truncated: false, notice: null });
  });

  // D#694 B6-5: the merge-queue state is derived from the item's own facts on each read; a removal writes no step, so it is the only thing that can end "Queued to merge" on the board.
  it('merge_queue: queued, then removed by you / a person / GitHub (with and without a reason), then queued again; a push of another head says not_in_queue; absent when never queued or merged by the queue', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
    const A = 'a'.repeat(40);
    const B = 'b'.repeat(40);
    const ev = (itemId: string, kind: string, key: string, over: { code?: string; reasons?: string[]; head?: string; pr?: number } = {}) =>
      admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [accountId, itemId, kind, key, over.code ?? null, over.reasons ?? [], over.head ?? A, over.pr ?? 57]);
    const queueOf = async (itemId: string) => ((await (await get(itemId, { accountId, userId })).json()) as Activity & { merge_queue?: Record<string, unknown> }).merge_queue;
    const actionsOf = async (id: string) => ((await (await get(id, { accountId, userId })).json()) as Activity & { actions: string[] }).actions.filter((a) => a.endsWith('queue') || a === 'queue_again');
    const { itemId } = await seedItem(accountId, { stage: 'review_passed' });
    expect(await queueOf(itemId)).toBeUndefined();
    expect(await actionsOf(itemId)).toEqual([]);
    await ev(itemId, 'merge_gate', 'g');
    expect(await queueOf(itemId)).toBeUndefined();
    await ev(itemId, 'merge_enqueued', 'e1', { code: 'queue' });
    expect(await queueOf(itemId)).toMatchObject({ state: 'queued' });
    expect(await actionsOf(itemId)).toEqual(['remove_from_queue']);
    // A removal ends it; who is read from the fact's reasons, and the reason only for GitHub's own removal that gave one.
    await ev(itemId, 'merge_dequeued', 'd1', { code: 'ci_failure', reasons: ['actor_app'] });
    expect(await queueOf(itemId)).toMatchObject({ state: 'removed', removed_by: 'github', reason: 'ci_failure' });
    expect(await actionsOf(itemId)).toEqual(['queue_again']);
    // The queue's success reason is not a removal; another head's removal is not this head's.
    await ev(itemId, 'merge_dequeued', 'd2', { code: 'merge', reasons: ['actor_app'] });
    await ev(itemId, 'merge_dequeued', 'd3', { code: 'ci_failure', reasons: ['actor_app'], head: B });
    expect(await queueOf(itemId)).toMatchObject({ state: 'removed', removed_by: 'github' });
    // Queued again (a newer enqueue), then removed by you, a person, and by GitHub with no reason.
    await ev(itemId, 'merge_enqueued', 'e2', { code: 'queue' });
    expect(await queueOf(itemId)).toMatchObject({ state: 'queued' });
    await ev(itemId, 'merge_dequeued', 'd4', { code: 'manual', reasons: ['actor_you'] });
    expect(await queueOf(itemId)).toEqual({ state: 'removed', removed_by: 'you', at: expect.any(String) });
    await ev(itemId, 'merge_enqueued', 'e3', { code: 'queue' });
    await ev(itemId, 'merge_dequeued', 'd5', { code: 'manual', reasons: ['actor_user'] });
    expect(await queueOf(itemId)).toMatchObject({ state: 'removed', removed_by: 'person' });
    await ev(itemId, 'merge_enqueued', 'e4', { code: 'queue' });
    await ev(itemId, 'merge_dequeued', 'd6', { code: 'unspecified', reasons: ['actor_app'] });
    expect(await queueOf(itemId)).toEqual({ state: 'removed', removed_by: 'github', at: expect.any(String) });
    // The head moved on while it was queued.
    await ev(itemId, 'merge_enqueued', 'e5', { code: 'queue' });
    await ev(itemId, 'pr_head_pushed', 'p1', { head: B });
    expect(await queueOf(itemId)).toMatchObject({ state: 'not_in_queue' });
    // The queue merged it: nothing to say.
    const merged = (await seedItem(accountId, { stage: 'review_passed' })).itemId;
    await ev(merged, 'merge_gate', 'g');
    await ev(merged, 'merge_enqueued', 'e1', { code: 'queue' });
    await ev(merged, 'merged_via_queue', 'm1');
    expect(await queueOf(merged)).toBeUndefined();
    // The host stayed silent for the bound (B6-4 stopped it and handed it to a person): no_answer, and Queue again is offered at Needs a person. A removal fact comes first when there is one.
    const silent = (await seedItem(accountId, { stage: 'needs_human' })).itemId;
    await ev(silent, 'merge_gate', 'g');
    await ev(silent, 'merge_enqueued', 'e1', { code: 'queue' });
    await ev(silent, 'escalated', 'n1', { code: 'merge_queue_no_answer' });
    expect(await queueOf(silent)).toEqual({ state: 'no_answer', at: expect.any(String) });
    expect(await actionsOf(silent)).toEqual(['queue_again']);
    const other = (await seedItem(accountId, { stage: 'needs_human' })).itemId;
    await ev(other, 'merge_gate', 'g');
    await ev(other, 'merge_enqueued', 'e1', { code: 'queue' });
    await ev(other, 'escalated', 'n1', { code: 'merge_queue_no_answer', head: B });
    expect(await queueOf(other)).toMatchObject({ state: 'queued' });
    expect(await actionsOf(other)).toEqual([]);
    // The schema accepts every shape above.
    expect(activityResponseSchema.parse((await (await get(itemId, { accountId, userId })).json()) as Activity)).toBeTruthy();
  });

  // D#519 MQ5-c1: `queue_wait` is derived on each read from the item's own queue entry; absent for no entry and any other state, and another account sees nothing.
  it('queue_wait: absent without an entry, `ahead` while it waits (own account and repository only), absent again once it is in another state', async () => {
    const mine = await seedAccountWithMember(admin, { role: 'owner' });
    const theirs = await seedAccountWithMember(admin, { role: 'owner' });
    const { itemId } = await seedItem(mine.accountId, { stage: 'review_passed' });
    const waitOf = async (id: string, who: { accountId: string; userId: string }) => (await (await get(id, who)).json()) as Activity & { queue_wait?: Record<string, unknown> };
    expect((await waitOf(itemId, mine)).queue_wait).toBeUndefined();
    const repoId = (await admin.query<{ repo_id: string }>('SELECT repo_id FROM work_items WHERE id = $1', [itemId])).rows[0]!.repo_id;
    const other = (await admin.query<{ id: string }>(`INSERT INTO work_items (account_id, repo_id, kind, provenance) VALUES ($1, $2, 'bug', 'internal') RETURNING id`, [mine.accountId, repoId])).rows[0]!.id;
    const put = (id: string, pr: number, at: string, state: string) =>
      admin.query(`INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, approved_at, state) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7)`, [mine.accountId, repoId, id, pr, 'a'.repeat(40), at, state]);
    await put(other, 3, '2026-01-01T00:00:00Z', 'queued');
    await put(itemId, 9, '2026-01-02T00:00:00Z', 'queued');
    expect((await waitOf(itemId, mine)).queue_wait).toEqual({ ahead: 1 });
    expect(activityResponseSchema.parse(await (await get(itemId, mine)).json())).toBeTruthy();
    expect((await get(itemId, theirs)).status).toBe(404);
    await admin.query(`UPDATE merge_queue_entries SET state = 'in_review' WHERE work_item_id = $1`, [itemId]);
    expect((await waitOf(itemId, mine)).queue_wait).toBeUndefined();
  });

  // The sibling wake's waiting fact (a merge in the repository may have left this pull request conflicting) surfaces as `sibling_conflict`, only while it is the item's newest waiting fact.
  it('sibling_conflict: names the merged pull request while the wake is the newest waiting fact, at a pull-request stage, for the item\'s own account only', async () => {
    const mine = await seedAccountWithMember(admin, { role: 'owner' });
    const theirs = await seedAccountWithMember(admin, { role: 'owner' });
    const { itemId } = await seedItem(mine.accountId, { stage: 'review_passed' });
    const of = async (id: string, who: { accountId: string; userId: string }) => (await (await get(id, who)).json()) as Activity & { sibling_conflict?: { after_pr: number } };
    const wait = (code: string, reasons: string[], key: string) =>
      admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key, stage, attempt) VALUES ($1, $2, 'stage_waiting', $3, $4::text[], $5, 'review', 0)`, [mine.accountId, itemId, code, reasons, key]);
    expect((await of(itemId, mine)).sibling_conflict).toBeUndefined();
    await wait('sibling_merged', ['after_pr_41'], 'sibling:acme/docs#41');
    const answer = await of(itemId, mine);
    expect(answer.sibling_conflict).toEqual({ after_pr: 41 });
    expect(activityResponseSchema.parse(answer)).toBeTruthy();
    expect((await get(itemId, theirs)).status).toBe(404);
    // Another waiting fact is newer, so the line is gone; a newer wake for a later merge names that one.
    await wait('runner_daily_limit', [], 'limit:1');
    expect((await of(itemId, mine)).sibling_conflict).toBeUndefined();
    await wait('sibling_merged', ['after_pr_52'], 'sibling:acme/docs#52');
    expect((await of(itemId, mine)).sibling_conflict).toEqual({ after_pr: 52 });
    // An item no longer at a pull-request stage shows no line from the old fact.
    await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [itemId]);
    expect((await of(itemId, mine)).sibling_conflict).toBeUndefined();
  });

  // Live bug 138: the merge gate's stop for a person is a stored fact, and the activity read says so (the card words it).
  it('merge_gate_stop: the newest gate fact when it is a stop for a person, gone after a new head or another outcome, for the item\'s own account only', async () => {
    const mine = await seedAccountWithMember(admin, { role: 'owner' });
    const theirs = await seedAccountWithMember(admin, { role: 'owner' });
    const { itemId } = await seedItem(mine.accountId, { stage: 'review_passed' });
    const of = async (id: string, who: { accountId: string; userId: string }) => (await (await get(id, who)).json()) as Activity & { merge_gate_stop?: { reasons: string[]; at: string } };
    const event = (kind: string, code: string, reasons: string[], key: string) =>
      admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key, head_sha, pr_number) VALUES ($1, $2, $3, $4, $5::text[], $6, $7, 9)`, [mine.accountId, itemId, kind, code, reasons, key, 'a'.repeat(40)]);
    expect((await of(itemId, mine)).merge_gate_stop).toBeUndefined();
    await event('merge_gate', 'ready_human_merges', ['public_head_unrecorded'], `${'a'.repeat(40)}:ready_human_merges`);
    const answer = await of(itemId, mine);
    expect(answer.merge_gate_stop?.reasons).toEqual(['public_head_unrecorded']);
    expect(activityResponseSchema.parse(answer)).toBeTruthy();
    expect((await get(itemId, theirs)).status).toBe(404);
    // A head pushed after the answer makes it stale.
    await event('pr_head_pushed', 'observed', [], 'push:1');
    expect((await of(itemId, mine)).merge_gate_stop).toBeUndefined();
    // A newer gate answer replaces it; one that is not a stop for a person says nothing.
    await event('merge_gate', 'ready_human_merges', ['ci_not_green'], 'gate:2');
    expect((await of(itemId, mine)).merge_gate_stop?.reasons).toEqual(['ci_not_green']);
    await event('merge_gate', 'merge_enqueued', [], 'gate:3');
    expect((await of(itemId, mine)).merge_gate_stop).toBeUndefined();
    // Not at a pull-request stage: nothing is offered from the old fact.
    await event('merge_gate', 'ready_human_merges', ['public_head_unrecorded'], 'gate:4');
    await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [itemId]);
    expect((await of(itemId, mine)).merge_gate_stop).toBeUndefined();
  });

  it('private_hold: a paired item at review_passed whose Spec asks for private-only files says so, to its own account only', async () => {
    const mine = await seedAccountWithMember(admin, { role: 'owner' });
    const { itemId, repoId } = await seedItem(mine.accountId, { stage: 'review_passed' });
    const of = async () => (await (await get(itemId, mine)).json()) as Activity & { private_hold?: { sentence: string } };
    const spec = 'Left for a person (private paths, not built here): `docs/ops/a.md`, the new row.';
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', '{}')`,[mine.accountId, itemId, spec, createHash('sha256').update(spec).digest('hex')]);
    expect((await of()).private_hold).toBeUndefined();
    await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/docs-public', ARRAY['docs/ops/**'])`, [repoId, mine.accountId]);
    const answer = await of();
    expect(answer.private_hold?.sentence).toContain('changes to docs/ops/a.md in the private repository');
    expect(activityResponseSchema.parse(answer)).toBeTruthy();
    await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [itemId]);
    expect((await of()).private_hold).toBeUndefined();
  });

  it('private_hold: every piece of a split item carries the hold and says it is the whole item\'s; the parent shows none', async () => {
    const f = await plannedFixture(admin, appUserPool, { dial: null, weeklyUsd: null });
    const mine = { userId: f.t.userId, accountId: f.t.accountId };
    const of = async (id: string) => (await (await get(id, mine)).json()) as Activity & { private_hold?: { sentence: string } };
    await admin.query('UPDATE spec_versions SET frontmatter = frontmatter || $2::jsonb WHERE id = $1', [f.specV1, JSON.stringify({ private_work: ['docs/ops/a.md'] })]);
    await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/split-public', ARRAY['docs/ops/**'])`, [f.t.repoId, f.t.accountId]);
    await admin.query(`UPDATE work_items SET stage = 'review_passed' WHERE parent_id = $1`, [f.parent]);
    for (const kid of Object.values(f.kids)) {
      const answer = await of(kid);
      expect(answer.private_hold?.sentence).toContain('docs/ops/a.md');
      expect(answer.private_hold?.sentence).toContain('the whole split item');
      expect(activityResponseSchema.parse(answer)).toBeTruthy();
    }
    expect((await of(f.parent)).private_hold).toBeUndefined();
  });

  it('reviews: the findings of each reviewed commit, a continued reviewer included, to its own account only', async () => {
    const mine = await seedAccountWithMember(admin, { role: 'member' });
    const theirs = await seedAccountWithMember(admin, { role: 'owner' });
    const { itemId } = await seedItem(mine.accountId, { stage: 'changes_requested' });
    const of = async () => (await (await get(itemId, mine)).json()) as Activity & { reviews?: unknown };
    expect((await of()).reviews).toBeUndefined();
    const review = (status: string, envelope?: unknown, parent?: string) =>
      seedRun(mine.accountId, itemId, { role: 'code-reviewer', status, headSha: 'a'.repeat(40), ...(parent === undefined ? {} : { parent }), ...(envelope === undefined ? {} : { envelope }) });
    // The run the pipeline started timed out; the child that continued it, which has no event of its own, found something.
    const first = await review('timed_out');
    await review('succeeded', { verdict: 'needs-fix', findings: ['a.ts:1 - bad - fix'], summary: 's' }, first);
    const answer = await of();
    expect(answer.reviews).toMatchObject([{ head: 'a'.repeat(40), reviewers: [{ role: 'code-reviewer', verdict: 'needs-fix', findings: ['a.ts:1 - bad - fix'] }] }]);
    expect(activityResponseSchema.parse(answer)).toBeTruthy();
    expect((await get(itemId, theirs)).status).toBe(404);
    await review('timed_out');
    expect((await of()).reviews).toMatchObject([{ reviewers: [{ verdict: 'none', findings: [], earlier_asked_changes: true, earlier_findings: ['a.ts:1 - bad - fix'] }] }]);
    // The platform's own mark on a pass: read from its stage row, and only for this account's run.
    const uncounted = await review('succeeded', { verdict: 'pass', findings: [] });
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.stage', '{"stage": "pass_not_counted"}'::jsonb)`, [mine.accountId, uncounted]);
    const marked = await of();
    expect(marked.reviews).toMatchObject([{ reviewers: [{ verdict: 'not-counted', earlier_asked_changes: true }] }]);
    expect(activityResponseSchema.parse(marked)).toBeTruthy();
  });

  // MQ5-c1-6 through the route and the real `mergeQueue.countAhead`: two accounts, a repository of the same name each, a different number of entries ahead in each.
  it('queue_wait: each caller\'s `ahead` counts only its own account\'s entries, and the other account\'s item answers 404', async () => {
    const accts = [await seedAccountWithMember(admin, { role: 'owner' }), await seedAccountWithMember(admin, { role: 'owner' })];
    const items: string[] = [];
    for (const [i, who] of accts.entries()) {
      const { itemId } = await seedItem(who.accountId, { stage: 'review_passed' });
      items.push(itemId);
      const repoId = (await admin.query<{ repo_id: string }>('SELECT repo_id FROM work_items WHERE id = $1', [itemId])).rows[0]!.repo_id;
      // Account 0 has two entries ahead of its item, account 1 has one: a count that crossed accounts would show 3 or 2.
      for (let n = 0; n < (i === 0 ? 2 : 1); n++) {
        const w = (await admin.query<{ id: string }>(`INSERT INTO work_items (account_id, repo_id, kind, provenance) VALUES ($1, $2, 'bug', 'internal') RETURNING id`, [who.accountId, repoId])).rows[0]!.id;
        await admin.query(`INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, approved_at, state) VALUES ($1, $2, $3, $4, $5, '2026-01-01T00:00:00Z', 'queued')`, [who.accountId, repoId, w, 100 + n, 'a'.repeat(40)]);
      }
      await admin.query(`INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, approved_at, state) VALUES ($1, $2, $3, 9, $4, '2026-01-02T00:00:00Z', 'queued')`, [who.accountId, repoId, itemId, 'a'.repeat(40)]);
    }
    const aheadOf = async (id: string, who: (typeof accts)[number]) => ((await (await get(id, who)).json()) as { queue_wait?: { ahead?: number } }).queue_wait?.ahead;
    expect(await aheadOf(items[0]!, accts[0]!)).toBe(2);
    expect(await aheadOf(items[1]!, accts[1]!)).toBe(1);
    expect((await get(items[1]!, accts[0]!)).status).toBe(404);
    expect((await get(items[0]!, accts[1]!)).status).toBe(404);
  });

  // D#6 R-CHK-3d: a runner run that ended on its check reads "could not run safely" in the work item's activity when the runner recorded a reason, and "failed" when it did not.
  it('a runner run that ended on its check: the recorded reason decides the end line, as on the run view', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
    const endLines = async (reason: string | null | undefined): Promise<string[]> => {
      const runId = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, execution_mode, status, created_at, ended_at)
         VALUES ($1, $2, $3, 'executor', 'runner', 'runner_local', 'failed', now(), now())`,
        [runId, accountId, itemId],
      );
      await seedEvent(accountId, runId, 1, 'runner.event', { type: 'run_ended', reason: 'check_failed' });
      if (reason !== undefined) {
        await admin.query(`INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, skipped_tests, summary, reason) VALUES ($1, $2, NULL, 5, false, NULL, 'x', $3)`, [accountId, runId, reason]);
      }
      const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
      return body.runs.find((r) => r.id === runId)!.lines.map((l) => l.text).filter((t) => /approved check/.test(t));
    };
    expect(await endLines('pin_failed')).toEqual(['The approved check could not run safely, so this run ended without a pull request.']);
    expect(await endLines(null)).toEqual(['The approved check failed, so this run ended without a pull request.']);
    expect(await endLines(undefined)).toEqual(['The approved check failed, so this run ended without a pull request.']);
  });

  it('halted is the marker, not the stage: true at triaged, discussing and spec_ready once halted, false again once the marker is cleared', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    for (const stage of ['triaged', 'discussing', 'spec_ready']) {
      const { itemId } = await seedItem(accountId, { withRepo: false, stage });
      expect(((await (await get(itemId, { accountId, userId })).json()) as Activity & { halted: boolean }).halted).toBe(false);
      await admin.query('UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = 1 WHERE id = $1', [itemId, randomUUID()]);
      const body = (await (await get(itemId, { accountId, userId })).json()) as Activity & { halted: boolean };
      expect(body).toMatchObject({ stage, halted: true });
      await admin.query('UPDATE work_items SET halted_at = NULL, halt_action_id = NULL WHERE id = $1', [itemId]);
      expect(((await (await get(itemId, { accountId, userId })).json()) as Activity & { halted: boolean }).halted).toBe(false);
    }
  });

  it('child_launch (D#587 bug 164): a child the parent\'s spending limit has no room for names the limit and offers no Start (the approve route would refuse it)', async () => {
    const f = await plannedFixture(admin, appUserPool, { envelopeUsd: 20 });
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 0.0001, version + 1, created_by FROM approval_envelopes WHERE id = $1 ORDER BY version DESC LIMIT 1`, [f.envelope]);
    const read = (await (await get(f.kids.api!, { userId: f.t.userId, accountId: f.t.accountId })).json()) as { child_launch?: { code: string | null; sentence: string | null; offers: string | null; start?: unknown } };
    expect(read.child_launch).toMatchObject({ code: 'parent_envelope_reached', offers: null });
    expect(read.child_launch?.start).toBeUndefined();
    expect(read.child_launch?.sentence).toContain('spending limit');
  });

  it('child_launch (D#587 bug 163): a planned PR child nothing holds back offers Start with the approve route target and a fixed sentence; one that started, and an ordinary item, carry none', async () => {
    const f = await plannedFixture(admin, appUserPool, { envelopeUsd: 200 });
    const read = async (id: string) => ((await (await get(id, { userId: f.t.userId, accountId: f.t.accountId })).json()) as { child_launch?: { code: string | null; sentence: string | null; offers: string | null; start?: { work_item_id: string; key: string }; warning: unknown } }).child_launch;
    // `api` has no dependency: ready. `ui` waits on `api`: Start is still offered (a person may go out of order) with the sibling warning and no ready sentence.
    expect(await read(f.kids.api!)).toEqual({ code: null, sentence: 'Nothing holds this planned PR back. If it has not started on its own, you can start it now.', offers: 'start', start: { work_item_id: f.parent, key: 'api' }, warning: null });
    expect(await read(f.kids.ui!)).toMatchObject({ code: null, sentence: null, offers: 'start', start: { work_item_id: f.parent, key: 'ui' }, warning: { code: 'waiting_on_planned_pr' } });
    // A member is offered nothing (the approve route is owner or admin): no button, no target, no "you can start it" sentence; the sibling warning still shows. An admin gets it.
    const memberId = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [memberId, `${memberId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [f.t.accountId, memberId]);
    const readAs = async (id: string, userId: string) => ((await (await get(id, { userId, accountId: f.t.accountId })).json()) as { child_launch?: Record<string, unknown> }).child_launch;
    expect(await readAs(f.kids.api!, memberId)).toBeUndefined();
    expect(await readAs(f.kids.ui!, memberId)).toEqual({ code: null, sentence: null, offers: null, warning: expect.objectContaining({ code: 'waiting_on_planned_pr' }) });
    expect(await readAs(f.kids.api!, f.t.userId)).toMatchObject({ offers: 'start' });
    const adminId = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [adminId, `${adminId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [f.t.accountId, adminId]);
    expect(await readAs(f.kids.api!, adminId)).toMatchObject({ offers: 'start', start: { key: 'api' } });
    // Started (a live run): the read carries none.
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'production', 'running')`, [f.t.accountId, f.kids.api]);
    expect(await read(f.kids.api!)).toBeUndefined();
    // An ordinary item at Triaged has none.
    const { itemId } = await seedItem(f.t.accountId, { stage: 'triaged' });
    expect(await read(itemId)).toBeUndefined();
  });

  describe('notice: why the pipeline stopped (restored from the live driver)', () => {
    const noticeOf = async (accountId: string, userId: string, itemId: string) => {
      const res = await get(itemId, { accountId, userId });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Activity;
      expect(activityResponseSchema.parse(body)).toEqual(body);
      return body.notice;
    };

    it('a split parent waiting on the account (live bug 141): the sentence names the budget that really limits, with the real numbers, and goes once the item has a spend limit', async () => {
      const read = async (accountId: string, userId: string, itemId: string) => (await noticeOf(accountId, userId, itemId))!;
      const waiting = async (mode: string | null, operator: boolean) => {
        const { accountId, userId } = await seedAccountWithMember(admin);
        const { itemId, repoId } = await seedItem(accountId, { stage: 'spec_ready' });
        if (mode !== null) await admin.query('UPDATE repos SET execution_mode = $2 WHERE id = $1', [repoId, mode]);
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, 'splitenv:v1')`, [accountId, itemId, SPLIT_BUDGET_SHORT_CODE]);
        envelopeDeps.isOperatorAccount = () => operator;
        return { accountId, userId, itemId };
      };
      try {
        // An account that pays the model: the model budget sentence, with what is left and what the first run needs.
        const paid = await waiting(null, false);
        const model = await read(paid.accountId, paid.userId, paid.itemId);
        expect(model.kind).toBe('build_slot_wait');
        expect(model.reason).toMatch(/^This month's budget has \$\d+\.\d{2} left; the first run needs \$\d+\.\d{2}\. .*Raise the monthly model budget in Budget & Billing\.$/);
        // An operator account, and a runner repository: the compute sentence, never a model budget to raise.
        for (const [mode, operator] of [[null, true], ['runner_local', false]] as const) {
          const w = await waiting(mode, operator);
          const n = await read(w.accountId, w.userId, w.itemId);
          expect(n.kind).toBe('build_slot_wait');
          expect(n.reason).toMatch(/^This month's compute allowance has \$\d+\.\d{2} left; the first run needs \$\d+\.\d{2} of it\./);
          expect(n.reason).not.toContain('model budget');
        }
        // A spend limit appears (the children were made): the wait is gone.
        await admin.query(`UPDATE work_items SET envelope_id = $2 WHERE id = $1`, [paid.itemId, (await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 100, 1, $3) RETURNING id`, [randomUUID(), paid.accountId, paid.userId])).rows[0].id]);
        expect(await noticeOf(paid.accountId, paid.userId, paid.itemId)).toBeNull();
      } finally {
        envelopeDeps.isOperatorAccount = () => false;
      }
    });

    it('not_feasible: the project manager\'s reason, read from its stored envelope, as plain text', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'triaged' });
      await seedRun(accountId, itemId, { role: 'project-manager', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z', envelope: { feasible: false, reason: 'Needs a <b>database</b> this repo lacks.', summary: 'ignored here' } });
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'not_feasible', reason: 'Needs a <b>database</b> this repo lacks.' });
    });

    it('not_feasible: only the JSON false counts, a feasible run says nothing, and a Spec published afterwards clears it', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'triaged' });
      await seedRun(accountId, itemId, { role: 'project-manager', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z', envelope: { feasible: 'false', reason: 'a string is not a verdict' } });
      await seedRun(accountId, itemId, { role: 'project-manager', status: 'succeeded', createdAt: '2026-10-03T10:05:00Z', envelope: { feasible: true, reason: '' } });
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await seedRun(accountId, itemId, { role: 'project-manager', status: 'succeeded', createdAt: '2026-10-03T10:10:00Z', envelope: { feasible: false, reason: 'Too vague.' } });
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'not_feasible', reason: 'Too vague.' });
      await admin.query(
        `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, created_at) VALUES ($1, $2, 1, 'spec', $3, 'system', '2026-10-03T11:00:00Z')`,
        [accountId, itemId, createHash('sha256').update('spec').digest('hex')],
      );
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('needs_human: the newest executor run\'s own summary, only while the item is at needs_human', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T09:00:00Z', envelope: { summary: 'An older account.' } });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z', envelope: { summary: 'The Spec asks for a file that cannot exist, so I opened no pull request.' } });
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'needs_human', reason: 'The Spec asks for a file that cannot exist, so I opened no pull request.' });
      await admin.query(`UPDATE work_items SET stage = 'in_progress' WHERE id = $1`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('needs_human: a run with no summary gets a fixed sentence naming its status; no run at all gets the general one', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'needs_human', reason: 'The pipeline stopped and needs a person.' });
      await seedRun(accountId, itemId, { role: 'executor', status: 'timed_out', createdAt: '2026-10-03T10:00:00Z' });
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'needs_human', reason: 'The executor run timed out without a pull request.' });
    });

    it('needs_human after a reviewer kept ending without a verdict: names the reviewer and how it ended, never the executor summary or a change request', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T09:00:00Z', envelope: { summary: 'Opened the pull request.' } });
      const escalated = (reasons: string[], key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key) VALUES ($1, $2, 'escalated', 'reviewer_no_verdict', $3::text[], $4)`, [accountId, itemId, reasons, key]);
      await escalated(['code_reviewer', 'resource_limit'], 'k1');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({
        kind: 'needs_human',
        reason: 'The code reviewer could not finish reviewing this pull request: it was stopped at its memory limit, every time it was tried. No verdict was recorded and no changes were requested. An owner or admin can press Continue the review for this item on the Needs you page; a reviewer you retried is counted then if it gave a verdict. Or review it yourself and merge or close it on GitHub.',
      });
      // A fixed install cause: the card shows the sentence, and no raw code word anywhere it reads from, the pipeline steps included.
      await escalated(['code_reviewer', 'deps_yarn'], 'k-deps');
      const card = (await (await get(itemId, { accountId, userId })).json()) as Activity;
      expect(card.notice!.reason).toBe(reviewerNoVerdictSentence(['code_reviewer', 'deps_yarn']));
      expect(JSON.stringify(card)).not.toMatch(/deps_yarn|deps yarn/);
      // What the reviewer's own run recorded: the server its install could not reach, or that the public one did not answer.
      const ofRun = async (reasons: string[], key: string, ...stages: Record<string, unknown>[]) => {
        const run = await seedRun(accountId, itemId, { role: 'code-reviewer', status: 'failed' });
        for (const [i, payload] of stages.entries()) await seedEvent(accountId, run, i + 1, 'run.stage', payload);
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key, run_id) VALUES ($1, $2, 'escalated', 'reviewer_no_verdict', $3::text[], $4, $5)`, [accountId, itemId, reasons, key, run]);
        return (await noticeOf(accountId, userId, itemId))!.reason;
      };
      expect(await ofRun(['code_reviewer', 'deps_other_server'], 'k-host', { stage: 'deps_install_failed' }, { stage: 'deps_other_server', host: 'npm.corp.example' })).toBe(
        "The code reviewer did not review this pull request: this project's packages come from npm.corp.example, a server the run cannot reach. No model was run for it and no changes were requested. Make them installable from registry.npmjs.org, or review the change yourself and merge or close it on GitHub.",
      );
      expect(await ofRun(['code_reviewer', 'deps_other_server'], 'k-bad-host', { stage: 'deps_other_server', host: '<a href=x>not a host</a>' })).toContain("this project's packages come from a server the run cannot reach.");
      expect(await ofRun(['code_reviewer', 'deps_install_failed'], 'k-down', { stage: 'deps_install_failed' }, { stage: 'deps_server_down' })).toBe(
        "The code reviewer's pass did not count: the project's dependencies did not install where it ran, so it may not have run the project. The public package server did not answer. Try again later. No changes were requested. An owner or admin can press Continue the review for this item on the Needs you page. Or review it yourself and merge or close it on GitHub.",
      );
      await escalated(['acceptance_tester', 'some_new_code'], 'k2');
      expect((await noticeOf(accountId, userId, itemId))!.reason).toMatch(/^The acceptance tester could not finish reviewing this pull request: its run ended without a verdict,/);
      // A reviewer code that is a property of every object is not a reviewer: the notice falls back to the executor's summary, never an inherited value.
      for (const [i, key] of ['constructor'].entries()) {
        await escalated([key, 'agent_failed'], `proto${i}`);
        expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'needs_human', reason: 'Opened the pull request.' });
      }
      // An escalation from before the item last reached Needs a person does not count.
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'changes_requested', 'needs_human', now(), 'control_plane', 'later')`, [accountId, itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'needs_human', reason: 'Opened the pull request.' });
    });

    it('needs_human after a reviewer could not verify criteria here: lists each criterion and why from the reviewer\'s own run, says no changes were requested, and only while that is the newest escalation', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T09:00:00Z', envelope: { summary: 'Opened the pull request.' } });
      const tester = await seedRun(accountId, itemId, {
        role: 'acceptance-tester', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z',
        envelope: { verdict: 'unverifiable', findings: [], summary: 's', unverifiable: [{ criterion: 'AC4: the sandbox check refuses a missing binary', reason: 'nested bwrap cannot create namespaces here, so the test is skipped' }, { criterion: 'AC5: mounts pass through', reason: '' }, { reason: 'no criterion, dropped' }] },
      });
      const escalated = (code: string, reasons: string[], key: string, runId: string | null) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, run_id, dedupe_key) VALUES ($1, $2, 'escalated', $3, $4::text[], $5, $6)`, [accountId, itemId, code, reasons, runId, key]);
      await escalated('reviewer_unverifiable', ['acceptance_tester'], 'u1', tester);
      expect(await noticeOf(accountId, userId, itemId)).toEqual({
        kind: 'needs_human',
        reason: [
          'The acceptance tester could not verify these criteria where it ran, so no changes were requested and nothing was sent back to the builder. A person needs to verify them, then merge or close the pull request on GitHub:',
          'One entry of the list could not be read.',
          '1. AC4: the sandbox check refuses a missing binary (could not verify because: nested bwrap cannot create namespaces here, so the test is skipped)',
          '2. AC5: mounts pass through',
        ].join('\n'),
      });
      // Credential shapes in the model's text never leave the API.
      const secret = ['sk', 'ant', 'api03', 'x'.repeat(40)].join('-');
      const leaky = await seedRun(accountId, itemId, { role: 'acceptance-tester', status: 'succeeded', createdAt: '2026-10-03T11:00:00Z', envelope: { verdict: 'unverifiable', unverifiable: [{ criterion: 'AC1', reason: `needs ${secret}` }] } });
      await escalated('reviewer_unverifiable', ['acceptance_tester'], 'u2', leaky);
      const redacted = (await noticeOf(accountId, userId, itemId))!.reason;
      expect(redacted).toContain('1. AC1 (could not verify because: needs ');
      expect(redacted).not.toContain(secret);
      // A run with no usable list says so, and never as a list of criteria or as the executor's own summary.
      const empty = await seedRun(accountId, itemId, { role: 'acceptance-tester', status: 'succeeded', createdAt: '2026-10-03T12:00:00Z', envelope: { verdict: 'unverifiable', unverifiable: [] } });
      await escalated('reviewer_unverifiable', ['acceptance_tester'], 'u3', empty);
      expect(await noticeOf(accountId, userId, itemId)).toEqual({
        kind: 'needs_human',
        reason: 'The acceptance tester could not check something and gave no list of it that can be read, so no changes were requested and nothing was sent back to the builder. A person needs to check the change, then merge or close the pull request on GitHub.',
      });
      // A newer escalation for another cause replaces it.
      await escalated('reviewer_no_verdict', ['code_reviewer', 'resource_limit'], 'n1', null);
      expect((await noticeOf(accountId, userId, itemId))!.reason).toMatch(/^The code reviewer could not finish reviewing/);
      // An escalation from before the item last reached Needs a person does not count.
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'changes_requested', 'needs_human', now(), 'control_plane', 'later')`, [accountId, itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'needs_human', reason: 'Opened the pull request.' });
    });

    it('review_limit_wait (D#6): a review parked for a refusal that clears by itself says its own fixed sentence, with no reset time; another stage, a stale fact, a later fact or a halt say nothing', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'pr_opened' });
      let k = 0;
      const fact = async (kind: string, code: string | null, stage: string | null = 'review') => {
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [accountId, itemId, kind, stage, stage === null ? null : 0, code, `s${k++}`]);
      };
      for (const code of SELF_CLEARING_REVIEW_WAITS) {
        await fact('stage_waiting', code);
        expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'review_limit_wait', reason: SELF_CLEARING_WAIT_SENTENCES[code] });
      }
      expect([...REVIEW_SELF_CLEARING_WAIT_CODES]).toEqual([...SELF_CLEARING_REVIEW_WAITS]);
      // A code that is not a review wait, or one at another stage, is no notice; a later fact ends it.
      await fact('stage_waiting', 'a_code_nobody_parks_on');
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await fact('stage_waiting', 'sandbox_reaping', 'build');
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await fact('stage_waiting', 'sandbox_reaping');
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('review_limit_wait');
      // The notes of which Spec version a press named or the merge check judged are not a later fact.
      await fact('platform_check', 'spec_named', null);
      await fact('platform_check', 'spec_judged', null);
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('review_limit_wait');
      await fact('review_started', null, null);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await fact('stage_waiting', 'worker_unavailable');
      await admin.query(`UPDATE work_item_driver_events SET created_at = now() - interval '2 hours' WHERE work_item_id = $1 AND dedupe_key = $2`, [itemId, `s${k - 1}`]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it("a failed-job record does not end a review's limit wait on the card, until the job has failed too often", async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'pr_opened' });
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'review', 0, 'runner_daily_limit', 'wait:review:w1')`, [accountId, itemId]);
      const failed = (key: string) => admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'job_failed', $3)`, [accountId, itemId, key]);
      await failed('f1');
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('review_limit_wait');
      await failed('f2');
      await failed('f3');
      expect((await noticeOf(accountId, userId, itemId))?.kind).not.toBe('review_limit_wait');
    });

    it("a failed-job record newer than a stop does not hide that stop's reason", async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'pr_opened' });
      // A recorded wait, so a sweep may still start the item and the failure is not yet the card's own sentence.
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'review', 0, 'account_budget_reached', 'wait:review:w2')`, [accountId, itemId]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'not_started_sandbox_busy', 'stop:a:review:x')`, [accountId, itemId]);
      const before = await noticeOf(accountId, userId, itemId);
      expect(before!.reason).toMatch(/reviewer couldn't start/);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'job_failed', 'f4')`, [accountId, itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toEqual(before);
    });

    it('review_limit_wait (D#6): a fresh review wait for the runner daily limit that is the newest fact says so with the fixed sentence and the next UTC midnight; later facts, a stale fact, a halt or another stage say nothing', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'pr_opened' });
      const fact = async (kind: string, code: string | null, key: string, stage: string | null = 'review', agoSeconds = 0) => {
        await admin.query(
          `INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [accountId, itemId, kind, stage, stage === null ? null : 0, code, key],
        );
        if (agoSeconds > 0) await admin.query(`UPDATE work_item_driver_events SET created_at = now() - make_interval(secs => $2::int) WHERE work_item_id = $1 AND dedupe_key = $3`, [itemId, agoSeconds, key]);
      };
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await fact('stage_waiting', 'runner_daily_limit', 'r1');
      const notice = await noticeOf(accountId, userId, itemId);
      const created = (await admin.query<{ at: Date }>(`SELECT created_at AS at FROM work_item_driver_events WHERE work_item_id = $1 AND dedupe_key = 'r1'`, [itemId])).rows[0]!.at;
      const midnight = new Date(Date.UTC(created.getUTCFullYear(), created.getUTCMonth(), created.getUTCDate() + 1)).toISOString();
      expect(notice).toEqual({ kind: 'review_limit_wait', reason: RUNNER_DAILY_LIMIT_SENTENCE, resets_at: midnight });
      expect(REVIEW_LIMIT_WAIT_CODE).toBe(RUNNER_DAILY_LIMIT_PAUSE);
      expect(RUNNER_DAILY_LIMIT_SENTENCE).toBe("This review is waiting for the runner's daily run limit. It starts again on its own after the limit resets at midnight UTC.");
      // A spend pause for the review, or the same code at another stage, is not this wait.
      const other = (await seedItem(accountId, { stage: 'pr_opened' })).itemId;
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 0, 'runner_daily_limit', 'o1')`, [accountId, other]);
      expect(await noticeOf(accountId, userId, other)).toBeNull();
      // Anything written after the wait ends it (the reviewers started).
      await fact('review_started', null, 'r2', null);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      // Fresh again, then stale (the sweep stopped refreshing it), then halted.
      await fact('stage_waiting', 'runner_daily_limit', 'r3');
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('review_limit_wait');
      await admin.query(`UPDATE work_item_driver_events SET created_at = now() - interval '2 hours' WHERE work_item_id = $1 AND dedupe_key = 'r3'`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await fact('stage_waiting', 'runner_daily_limit', 'r4');
      await admin.query('UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = 1 WHERE id = $1', [itemId, randomUUID()]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('build_slot_wait (D#483): a fresh slot-wait fact at spec_ready says so, and for the repository names the item that holds the slot; stale, halted or another stage says nothing', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId, repoId } = await seedItem(accountId, { stage: 'spec_ready' });
      const wait = (code: string, key: string, stage: string | null = 'build', agoSeconds = 0) =>
        admin.query(
          `INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key, created_at) VALUES ($1, $2, 'stage_waiting', $3, 0, $4, $5, now() - make_interval(secs => $6::int))`,
          [accountId, itemId, stage, code, key, agoSeconds],
        );
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();

      // The holder: another item of the repository at pr_opened (issue 65), as in the staging case.
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'pr_opened', 65)`, [randomUUID(), accountId, repoId]);
      await wait('waiting_for_build_slot_repo', 'w1');
      // No standing approval: the build starts by itself only while its start is still asking (four hours); after that a person has to start it.
      const manual = "Waiting for a build slot. All build slots for this repository are in use; issue #65 is holding one. This build starts by itself if a slot is free within four hours of being started. After that the cloud stops asking, and a person has to press Approve the Spec and build once a slot is free.";
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'build_slot_wait', reason: manual });

      // A performed approval by a session of a plain member does not count; by an owner it does, and the build starts by itself.
      await admin.query(
        `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')`,
        [accountId, itemId],
      );
      await admin.query(`UPDATE spec_versions SET created_at = now() - interval '2 days' WHERE work_item_id = $1`, [itemId]);
      await admin.query(
        `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
         VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 day', $6::jsonb)`,
        [randomUUID(), accountId, itemId, `session:${userId}`, 'h'.repeat(64), JSON.stringify({ work_item_id: itemId, advance: 'started' })],
      );
      expect((await noticeOf(accountId, userId, itemId))!.reason).toBe(manual);
      await admin.query(`UPDATE account_members SET role = 'owner' WHERE account_id = $1 AND user_id = $2`, [accountId, userId]);
      const auto = "Waiting for a build slot. All build slots for this repository are in use; issue #65 is holding one. This build starts by itself after that.";
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'build_slot_wait', reason: auto });
      // A Spec written after the approval is a different Spec: the person decides about it again.
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 2, 'spec2', encode(sha256(convert_to('spec2', 'UTF8')), 'hex'), 'system')`, [accountId, itemId]);
      expect((await noticeOf(accountId, userId, itemId))!.reason).toBe(manual);
      await admin.query('DELETE FROM spec_versions WHERE work_item_id = $1 AND version = 2', [itemId]);
      expect((await noticeOf(accountId, userId, itemId))!.reason).toBe(auto);

      await wait('waiting_for_build_slot_account', 'w2');
      expect((await noticeOf(accountId, userId, itemId))!.reason).toBe('Waiting for a build slot. Your account is already building as many items at once as its limit allows. This build starts by itself when one of them is done.');

      // A wait for another stage, a spend pause and a stale fact are not a slot wait (a second item, so the facts above do not count).
      const other = (await seedItem(accountId, { stage: 'spec_ready' })).itemId;
      const otherWait = async (code: string, key: string, stage: string, agoSeconds = 0) => {
        await admin.query(
          `INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key, created_at) VALUES ($1, $2, 'stage_waiting', $3, 0, $4, $5, now())`,
          [accountId, other, stage, code, key],
        );
        // created_at is the database's clock whatever an INSERT says (a trigger), so age the row afterwards.
        if (agoSeconds > 0) await admin.query(`UPDATE work_item_driver_events SET created_at = now() - make_interval(secs => $2::int) WHERE work_item_id = $1 AND dedupe_key = $3`, [other, agoSeconds, key]);
      };
      await otherWait('waiting_for_build_slot_repo', 'o1', 'review');
      expect(await noticeOf(accountId, userId, other)).toBeNull();
      await otherWait('account_budget_reached', 'o2', 'build');
      expect(await noticeOf(accountId, userId, other)).toBeNull();
      await otherWait('waiting_for_build_slot_repo', 'o3', 'build', 600);
      expect(await noticeOf(accountId, userId, other)).toBeNull();
      // After Build again the item is at Needs a person while its build asks: the same truth, naming that card's button.
      await admin.query(`UPDATE work_items SET stage = 'needs_human' WHERE id = $1`, [other]);
      await otherWait('waiting_for_build_slot_account', 'o4', 'build');
      expect((await noticeOf(accountId, userId, other))!.reason).toBe('Waiting for a build slot. Your account is already building as many items at once as its limit allows. This build starts by itself if a slot is free within four hours of being started. After that the cloud stops asking, and a person has to press Build again once a slot is free.');

      // Fresh again, then halted: a halted item is not waiting.
      await wait('waiting_for_build_slot_repo', 'w6');
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('build_slot_wait');
      await admin.query('UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = 1 WHERE id = $1', [itemId, randomUUID()]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('a wait fact stored under the retired repository code (built here from parts, never written whole) still renders a real sentence: no undefined, no raw code, no empty text', async () => {
      const retired = ['one', 'build', 'per', 'repo', 'until', 'd598'].join('_');
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId, repoId } = await seedItem(accountId, { stage: 'spec_ready' });
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'pr_opened', 65)`, [randomUUID(), accountId, repoId]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 0, $3, $4)`, [accountId, itemId, retired, randomUUID()]);
      const notice = await noticeOf(accountId, userId, itemId);
      expect(notice).not.toBeNull();
      expect(notice!.kind).toBe('build_slot_wait');
      expect(notice!.reason).toContain('All build slots for this repository are in use; issue #65 is holding one.');
      expect(notice!.reason).not.toMatch(/undefined|null|d598/);
      expect(notice!.reason.trim().length).toBeGreaterThan(20);
    });

    it('resume_refused (D#7 DP11c): an answered question whose resume did not happen shows its fixed CODE (never a sentence) while the item sits at the park and nothing runs; a live run, a newer executor run or another stage shows none', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
      const parked = await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z' });
      const refused = (code: string, key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, run_id, dedupe_key) VALUES ($1, $2, 'resume_refused', $3, $4, $5)`, [accountId, itemId, code, parked, key]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();

      await refused('prompt_not_retained', 'ask:a1');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'resume_refused', reason: 'prompt_not_retained' });
      // the newest one wins, and the code is passed on as it is
      await refused('work_item_not_resumable', 'ask:a2');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'resume_refused', reason: 'work_item_not_resumable' });

      // a fix round that was parked and not resumed is the same
      await admin.query(`UPDATE work_items SET stage = 'changes_requested' WHERE id = $1`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'resume_refused', reason: 'work_item_not_resumable' });
      // any other stage says nothing
      await admin.query(`UPDATE work_items SET stage = 'pr_opened' WHERE id = $1`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await admin.query(`UPDATE work_items SET stage = 'in_progress' WHERE id = $1`, [itemId]);
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('resume_refused');

      // a run of the item is live: it is not stuck
      const live = await seedRun(accountId, itemId, { role: 'code-reviewer', status: 'running' });
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [live]);
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('resume_refused');
      // a person pressed Build again (or a resume went through): an executor run newer than the refusal ends it
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded' });
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('spec_refused (D#483): a short Spec the pipeline refused shows its fixed CODE at Triaged (an unknown code reads as refused); not_feasible, a live run, another stage or a stop that is not the Spec step shows none', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'triaged' });
      const stop = (code: string, key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)`, [accountId, itemId, code, key]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await stop('planned_split_unflagged', 'light:a1');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'spec_refused', reason: 'planned_split_unflagged' });
      await stop('from_the_future', 'light:a2');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'spec_refused', reason: 'refused' });
      // a stop from another step is not the Spec step's
      await stop('check_build_unavailable', 'other:a3');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'spec_refused', reason: 'refused' });
      await admin.query(`UPDATE work_items SET stage = 'spec_ready' WHERE id = $1`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [itemId]);
      const live = await seedRun(accountId, itemId, { role: 'project-manager', status: 'running' });
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [live]);
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('spec_refused');
    });

    it('a follow-up child\'s card (D#483 S5-b2d-2b): a not-feasible stop and a failed short Spec read as fixed sentences that name no issue and no GitHub; too large keeps its own; another item is unchanged', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId: parent } = await seedItem(accountId, { stage: 'triaged' });
      const followUp = (await admin.query<{ id: string }>(
        `INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id`,
        [accountId, parent, randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')])).rows[0]!.id;
      const child = await withTenant(appUserPool, accountId, userId, async (c) => (await c.query<{ o_child_id: string }>('SELECT * FROM follow_up_child_create($1)', [followUp])).rows[0]!.o_child_id);
      // not feasible: the project manager's reason is model text and is not shown; the notice is the fixed code
      await seedRun(accountId, child, { role: 'project-manager', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z', envelope: { feasible: false, reason: 'Edit the issue on GitHub.' } });
      expect(await noticeOf(accountId, userId, child)).toEqual({ kind: 'spec_refused', reason: 'follow_up_not_feasible' });
      // a short Spec that did not publish (a stop by the Spec step): the retry code, whatever the refusal was
      await admin.query(`DELETE FROM agent_runs WHERE work_item_id = $1`, [child]);
      const stop = (code: string, key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)`, [accountId, child, code, key]);
      await stop('invalid_spec_output', 'light:f1');
      expect(await noticeOf(accountId, userId, child)).toEqual({ kind: 'spec_refused', reason: 'follow_up_spec_failed' });
      await stop('follow_up_too_large', 'light:f2');
      expect(await noticeOf(accountId, userId, child)).toEqual({ kind: 'spec_refused', reason: 'follow_up_too_large' });
      // an ordinary item at Triaged is unchanged
      const { itemId: plain } = await seedItem(accountId, { stage: 'triaged' });
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'invalid_spec_output', 'light:p1')`, [accountId, plain]);
      expect(await noticeOf(accountId, userId, plain)).toEqual({ kind: 'spec_refused', reason: 'invalid_spec_output' });
    });

    it('spec_refused: a Spec writer run that failed with empty_agent_output or clone_failed shows that code at Triaged; another code, another role or a live run shows none', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'triaged' });
      const failWith = async (role: string, reason: string) => {
        const runId = await seedRun(accountId, itemId, { role, status: 'failed' });
        await admin.query(
          `INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)`,
          [accountId, runId, JSON.stringify({ from: 'running', to: 'failed', failureReason: reason })],
        );
        return runId;
      };
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await failWith('project-manager', 'sandbox_error'); // not one of the two codes
      await failWith('executor', 'empty_agent_output'); // not the Spec writer
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await failWith('project-manager', 'empty_agent_output');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'spec_refused', reason: 'empty_agent_output' });
      await failWith('project-manager', 'clone_failed');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'spec_refused', reason: 'clone_failed' });
      await seedRun(accountId, itemId, { role: 'project-manager', status: 'running' });
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('superseded: a closed request retired for a tracked item carries that item\'s id when it is the same account\'s; another account\'s, a malformed id, an item that is not closed and one never retired this way carry none', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const other = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'closed' });
      const root = await seedItem(accountId, { stage: 'discussing' });
      const foreign = await seedItem(other.accountId, { stage: 'discussing' });
      const retire = (ref: string) =>
        admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'triaged', 'closed', now(), 'control_plane', $3)`, [accountId, itemId, ref]);
      // closed by a person, not retired: no notice
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'triaged', 'closed', now(), 'control_plane', 'closed-by-person')`, [accountId, itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await retire(`superseded:${foreign.itemId}`);
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'superseded', reason: '' }); // never linked across accounts
      await admin.query(`DELETE FROM work_item_transitions WHERE work_item_id = $1 AND starts_with(source_ref, 'superseded:')`, [itemId]);
      await retire('superseded:not-an-id');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'superseded', reason: '' });
      await admin.query(`DELETE FROM work_item_transitions WHERE work_item_id = $1 AND starts_with(source_ref, 'superseded:')`, [itemId]);
      await retire(`superseded:${root.itemId}`);
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'superseded', reason: root.itemId });
      // reopened: the old retirement is not this stage's story
      await admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('check_failed: at in_progress, the newest recorded stop of Check the build gives a fixed sentence; any other code, or a later stage, gives none', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
      const stop = (code: string, key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)`, [accountId, itemId, code, key]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await stop('check_build_unavailable', 'a');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'check_failed', reason: "Couldn't check the build right now. Try again in a moment." });
      await stop('check_build_ambiguous', 'b');
      expect((await noticeOf(accountId, userId, itemId))!.reason).toMatch(/More than one open pull request/);
      await stop('constructor', 'c'); // a newer stop that is not ours: no sentence, and no prototype lookup
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await stop('check_build_unavailable', 'd');
      await admin.query(`UPDATE work_items SET stage = 'pr_opened' WHERE id = $1`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    it('check_failed: at a pull-request stage the two review stops of a cloud-verified item (D#6 R5b-2a) give plain sentences; a Check the build stop does not', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'pr_opened' });
      const stop = (code: string, key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)`, [accountId, itemId, code, key]);
      await stop('check_build_unavailable', 'old');
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await stop('review_key_missing', 'k');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'check_failed', reason: COPY.reviewKeyMissing });
      await stop('review_quiet_period_unsettled', 'q');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'check_failed', reason: COPY.reviewQuietUnsettled });
      await stop('review_round_cap', 'r');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'check_failed', reason: COPY.reviewRoundCap });
      await stop('review_compute_cap', 'c');
      expect(await noticeOf(accountId, userId, itemId)).toEqual({ kind: 'check_failed', reason: COPY.reviewComputeCap });
      await admin.query(`UPDATE work_items SET stage = 'changes_requested' WHERE id = $1`, [itemId]);
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('check_failed');
    });

    it.each([
      ['public_branch_moved', "The public pull request's branch was changed outside the cloud. Nothing was started. Close it or reset its branch, then press Build again."],
      ['public_head_unavailable', "Couldn't read the public pull request's branch on GitHub, so the fix round was not started. Nothing was changed. Press Build again in a moment."],
      ['base_sync_unavailable', "Couldn't bring the branch up to date on GitHub, so the fix round was not started. Nothing was changed. An owner or admin can press Request changes, once no agents are working, to run another round."],
    ])('check_failed: a fix round refused %s gives its fixed sentence at every pull-request stage, and none at In progress', async (code, sentence) => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'pr_opened' });
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, 'p')`, [accountId, itemId, code]);
      for (const stage of ['pr_opened', 'changes_requested', 'review_passed']) {
        await admin.query(`UPDATE work_items SET stage = $2 WHERE id = $1`, [itemId, stage]);
        expect(await noticeOf(accountId, userId, itemId), stage).toEqual({ kind: 'check_failed', reason: sentence });
      }
      await admin.query(`UPDATE work_items SET stage = 'in_progress' WHERE id = $1`, [itemId]);
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
    });

    // D#598 P7c (customer-visible): the review section's line after a merge from main. The sentence is the Spec's, written once in the runner protocol's copy.
    it('review_recheck: set only while the newest review round was a merge-only re-check, with the approved line; a later full review clears it', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'review_passed' });
      const get2 = async () => {
        const res = await get(itemId, { accountId, userId });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Activity & { review_recheck?: unknown };
        expect(activityResponseSchema.parse(body)).toEqual(body);
        return body;
      };
      const round = (key: string, head: string, code: string | null) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, dedupe_key) VALUES ($1, $2, 'review_verdicts', $3, $4, $5)`, [accountId, itemId, code, head, key]);
      expect((await get2()).review_recheck).toBeUndefined();
      await round('v1', 'a'.repeat(40), null);
      expect((await get2()).review_recheck).toBeUndefined();
      await round('merge_only:b', 'b'.repeat(40), 'merge_only_recheck');
      expect((await get2()).review_recheck).toEqual({ kind: 'merge_only', sentence: 'Re-checked after a merge from main (no code changes)' });
      expect(COPY.reviewMergeOnlyRecheck).toBe('Re-checked after a merge from main (no code changes)');
      // The next review round is a full one: the line is gone.
      await round('v2', 'c'.repeat(40), null);
      expect((await get2()).review_recheck).toBeUndefined();
    });

    it('check_failed is bound to the current attempt: it shows when nothing has happened since, and not once a new build has started', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
      const moveIn = (ref: string) =>
        admin.query(
          `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'spec_ready', 'in_progress', now(), 'control_plane', $3)`,
          [accountId, itemId, ref],
        );
      const stop = (key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'check_build_unavailable', $3)`, [accountId, itemId, key]);
      await moveIn('first-build');
      await stop('s1');
      // The check failed and nothing has happened since: shown.
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('check_failed');
      // A new build starts (the item moves into in_progress again): the old failed check is not shown.
      await moveIn('second-build');
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      // A failed check of THIS attempt shows again.
      await stop('s2');
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('check_failed');
      // While any run of the item is live (a review or a build is going on), it is hidden.
      const live = await seedRun(accountId, itemId, { role: 'code-reviewer', status: 'running' });
      expect(await noticeOf(accountId, userId, itemId)).toBeNull();
      await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [live]);
      expect((await noticeOf(accountId, userId, itemId))!.kind).toBe('check_failed');
    });

    it('a token-shaped string in a PM reason, an executor notice or a run summary comes back redacted (the fixture is built at runtime)', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      // Built at runtime so no literal credential shape sits in the source.
      const token = ['sk', 'ant', 'api03'].join('-') + '-' + 'A1b2C3d4E5f6G7h8I9j0'.repeat(3);
      const ghToken = 'gh' + 'p_' + 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8';
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedRun(accountId, itemId, { role: 'project-manager', status: 'succeeded', createdAt: '2026-10-03T09:00:00Z', envelope: { feasible: false, reason: `Not buildable; the env had ${token}.` } });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z', envelope: { summary: `Stopped. I saw ${ghToken} in the log.` } });
      const res = await get(itemId, { accountId, userId });
      const raw = await res.text();
      expect(raw).not.toContain(token);
      expect(raw).not.toContain(ghToken);
      const body = JSON.parse(raw) as Activity;
      expect(body.notice!.reason).toContain('Not buildable; the env had ');
      expect(body.runs.find((r) => r.role === 'executor')!.summary).toContain('Stopped. I saw ');
      // The needs_human notice is redacted too (the PM verdict above is superseded by a Spec).
      await admin.query(
        `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, created_at) VALUES ($1, $2, 1, 'spec', $3, 'system', '2026-10-03T11:00:00Z')`,
        [accountId, itemId, createHash('sha256').update('spec').digest('hex')],
      );
      const again = await (await get(itemId, { accountId, userId })).text();
      expect(again).not.toContain(ghToken);
      expect((JSON.parse(again) as Activity).notice).toMatchObject({ kind: 'needs_human' });
    });

    it('the reason is cut to its cap', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', envelope: { summary: 'x'.repeat(5000) } });
      const n = await noticeOf(accountId, userId, itemId);
      expect(n!.reason.length).toBeLessThanOrEqual(ACTIVITY_LIMITS.maxNoticeChars);
    });
  });

  describe('pr_number: the real pull request, never the issue the build was keyed on', () => {
    const prOf = async (accountId: string, userId: string, itemId: string) => ((await (await get(itemId, { accountId, userId })).json()) as Activity).pr_number;

    it('an executor run holds the ISSUE number as its dispatch target (42 here): a reviewer\'s target (58) is the pull request, even when the executor run is newer', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'review_passed' });
      await seedRun(accountId, itemId, { role: 'code-reviewer', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z', prNumber: 58 });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T11:00:00Z', prNumber: 42 });
      expect(await prOf(accountId, userId, itemId)).toBe(58);
    });

    it('with only executor runs, their issue-number dispatch target is not a pull request; the envelope\'s report is', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'pr_opened' });
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T10:00:00Z', prNumber: 42 });
      expect(await prOf(accountId, userId, itemId)).toBeNull();
      await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: '2026-10-03T11:00:00Z', prNumber: 42, envelope: { pr_number: 57 } });
      expect(await prOf(accountId, userId, itemId)).toBe(57);
    });
  });

  it('D#7 DP4b-2: waiting_on_answer is derived from an open or overdue ask on the newest executor run, and is its own fact, not halted', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId, repoId } = await seedItem(accountId, { stage: 'in_progress' });
    const runId = await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded' });
    const read = async (): Promise<Activity & { waiting_on_answer: boolean; halted: boolean }> => {
      const res = await get(itemId, { accountId, userId });
      const body = (await res.json()) as Activity & { waiting_on_answer: boolean; halted: boolean };
      expect(activityResponseSchema.parse(body)).toEqual(body);
      return body;
    };
    expect((await read()).waiting_on_answer).toBe(false);
    const askId = randomUUID();
    await admin.query(
      `INSERT INTO decision_asks (id, account_id, repo_id, work_item_id, run_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, $3, $4, $5, 'test_strategy_choice', $6::jsonb, 'keep', 'why', '[]'::jsonb, now() + interval '1 day', 'stop_and_flag')`,
      [askId, accountId, repoId, itemId, runId, JSON.stringify([{ id: 'keep', label: 'Keep' }, { id: 'split', label: 'Split' }])],
    );
    expect(await read()).toMatchObject({ waiting_on_answer: true, halted: false, stage: 'in_progress' });
    await admin.query(`UPDATE decision_asks SET state = 'overdue' WHERE id = $1`, [askId]);
    expect((await read()).waiting_on_answer).toBe(true);
    // The item moves on: a newer executor run (a person pressed Build again). The ask is no longer this item's wait.
    await seedRun(accountId, itemId, { role: 'executor', status: 'running', createdAt: new Date(Date.now() + 60_000).toISOString() });
    expect((await read()).waiting_on_answer).toBe(false);
    // A halted item that is also waiting says both, separately.
    const other = await seedItem(accountId, { stage: 'in_progress' });
    const otherRun = await seedRun(accountId, other.itemId, { role: 'executor', status: 'succeeded' });
    await admin.query(
      `INSERT INTO decision_asks (account_id, repo_id, work_item_id, run_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, $3, $4, 'test_strategy_choice', $5::jsonb, 'keep', 'why', '[]'::jsonb, now() + interval '1 day', 'stop_and_flag')`,
      [accountId, other.repoId, other.itemId, otherRun, JSON.stringify([{ id: 'keep', label: 'Keep' }, { id: 'split', label: 'Split' }])],
    );
    await admin.query(`UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = halt_epoch + 1 WHERE id = $1`, [other.itemId, randomUUID()]);
    const res = await get(other.itemId, { accountId, userId });
    expect(await res.json()).toMatchObject({ waiting_on_answer: true, halted: true });
  });

  it('reads the signed comments, the newest Spec, the runs oldest first with summary and lines, the steps and the real auto-merge setting', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId } = await seedItem(accountId, { autoMerge: true, stage: 'review_passed' });
    const discussionId = await seedDiscussion(accountId, itemId);
    await seedComment(accountId, discussionId, { role: 'technical-architect', body: 'Round one view', at: '2026-10-03T09:00:00Z' });
    await seedComment(accountId, discussionId, { role: 'technical-architect', body: 'Challenge view', at: '2026-10-03T09:10:00Z' });
    await seedComment(accountId, discussionId, { role: 'product-owner', body: 'Not signed by the system', signed: false, at: '2026-10-03T09:05:00Z' });
    await seedComment(accountId, discussionId, { role: 'security-expert', body: 'Deleted comment', at: '2026-10-03T09:06:00Z', deleted: true });
    for (const [version, text] of [[1, 'old spec'], [2, 'new spec']] as const) {
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, $3, $4, $5, 'system')`, [
        accountId,
        itemId,
        version,
        text,
        createHash('sha256').update(text).digest('hex'),
      ]);
    }
    const exec = await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', usd: 1.25, createdAt: '2026-10-03T10:00:00Z', envelope: { summary: 'Built it.', pr_number: 57 } });
    const reviewer = await seedRun(accountId, itemId, { role: 'code-reviewer', status: 'running', createdAt: '2026-10-03T11:00:00Z', prNumber: 58 });
    await seedEvent(accountId, reviewer, 1, 'run.status_changed', { to: 'running' });
    await seedEvent(accountId, reviewer, 2, 'agent.activity', { tool: 'read', path: 'src/a.ts' });
    await seedEvent(accountId, reviewer, 3, 'agent.activity', { tool: 'command', command: 'git diff --stat' });
    await seedEvent(accountId, reviewer, 4, 'agent.activity', { tool: 'test', command: 'pnpm vitest run' });
    await seedEvent(accountId, reviewer, 5, 'agent.activity', { tool: 'command' }); // kind only: the fixed template
    await seedEvent(accountId, reviewer, 6, 'agent.output', { text: 'model words that must never appear' });
    await admin.query(
      `INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, request_hash, state, outcome, finished_at)
       VALUES ($1, 'continue_work_item', $2, 'user:x', 'session', 'h1', 'done', $3::jsonb, now())`,
      [accountId, itemId, JSON.stringify({ outcome: 'ready_human_merges', reasons: ['ci_not_green', 'Not A Code', 'auto_merge_not_allowed'], note: 'free text must be ignored' })],
    );

    const res = await get(itemId, { accountId, userId });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Activity;
    expect(activityResponseSchema.parse(body)).toEqual(body);
    expect(body.stage).toBe('review_passed');
    expect(body.repo).toEqual({ owner: 'acme', name: 'docs' });
    expect(body.issue_number).toBe(42);
    expect(body.auto_merge).toBe(true);
    expect(body.pr_number).toBe(58); // the newest run that names a PR
    expect(body.comments.map((c) => [c.role, c.body])).toEqual([
      ['technical-architect', 'Round one view'],
      ['technical-architect', 'Challenge view'],
    ]);
    expect(body.spec).toEqual({ version: 2, body: 'new spec' });
    expect(body.runs.map((r) => [r.role, r.status])).toEqual([['executor', 'succeeded'], ['code-reviewer', 'running']]);
    expect(body.runs[0]).toMatchObject({ id: exec, usd: 1.25, summary: 'Built it.', lines: [] });
    expect(body.runs[1]!.summary).toBeNull();
    expect(body.runs[1]!.lines.map((l) => l.text)).toEqual([
      'The run started',
      'Reading src/a.ts',
      'Ran: git diff --stat',
      'Ran tests: pnpm vitest run',
      'Running a command',
    ]);
    expect(JSON.stringify(body)).not.toContain('model words');
    expect(body.steps).toHaveLength(1);
    expect(body.steps[0]).toMatchObject({ kind: 'continue_work_item', state: 'done', result: 'ready_human_merges', reasons: ['ci_not_green', 'auto_merge_not_allowed'] });
    expect(JSON.stringify(body)).not.toContain('free text');
  });

  it('auto_merge is false unless the repo setting is exactly true', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const off = await seedItem(accountId, { autoMerge: false });
    const unset = await seedItem(accountId);
    for (const { itemId } of [off, unset]) {
      const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
      expect(body.auto_merge).toBe(false);
    }
    const stringy = await seedItem(accountId);
    await admin.query(`UPDATE repos SET settings = '{"autoMerge":"true"}'::jsonb WHERE id = $1`, [stringy.repoId]);
    expect(((await (await get(stringy.itemId, { accountId, userId })).json()) as Activity).auto_merge).toBe(false);
    // External work follows the gate's rule: on only when the external guard is switched off with the boolean false.
    const external = await seedItem(accountId, { autoMerge: true });
    await admin.query(`UPDATE work_items SET provenance = 'external' WHERE id = $1`, [external.itemId]);
    expect(((await (await get(external.itemId, { accountId, userId })).json()) as Activity).auto_merge).toBe(false);
    await admin.query(`UPDATE repos SET settings = '{"autoMerge":true,"blockExternalAutoMerge":false}'::jsonb WHERE id = $1`, [external.repoId]);
    expect(((await (await get(external.itemId, { accountId, userId })).json()) as Activity).auto_merge).toBe(true);
  });

  it('auto_merge is on only for a repository that is clearly private (D#845 ON-10e2b): public, unknown and a failed read show it off, even with the setting on and an act dial', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId, repoId } = await seedItem(accountId, { autoMerge: true });
    await admin.query(
      `INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'merge_after_reviews', 'act', 'autonomous', 1, $3)`,
      [accountId, repoId, userId],
    );
    // The card's display cache would hold the first answer; this test is about each answer, so it forgets between reads.
    const activity = async () => {
      resetDisplayVisibilityCache();
      return ((await (await get(itemId, { accountId, userId })).json()) as Activity).auto_merge;
    };
    try {
      visibility = 'private';
      expect(await activity()).toBe(true);
      for (const v of ['public', 'unknown', 'throws'] as const) {
        visibility = v;
        expect(await activity()).toBe(false);
      }
      // No wiring at all fails closed too.
      visibility = 'private';
      engineSettingsDeps.getVisibility = null;
      expect(await activity()).toBe(false);
    } finally {
      visibility = 'private';
      engineSettingsDeps.getVisibility = () => async () => (visibility === 'throws' ? Promise.reject(new Error('lookup down')) : visibility);
    }
  });

  it('the card reuses a definite visibility answer for a minute (one GitHub call for two refreshes) and never keeps a failed or unknown one (D#845 ON-10e2b)', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId } = await seedItem(accountId, { autoMerge: true });
    const read = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).auto_merge;
    let calls = 0;
    let answer: 'private' | 'public' | 'unknown' | 'throws' = 'private';
    engineSettingsDeps.getVisibility = () => async () => {
      calls += 1;
      return answer === 'throws' ? Promise.reject(new Error('lookup down')) : answer;
    };
    try {
      resetDisplayVisibilityCache();
      expect(await read()).toBe(true);
      expect(await read()).toBe(true);
      expect(calls).toBe(1);
      // A failed or unknown read is not kept: the next refresh asks again, and shows auto-merge off meanwhile.
      for (const v of ['throws', 'unknown'] as const) {
        resetDisplayVisibilityCache();
        calls = 0;
        answer = v;
        expect(await read()).toBe(false);
        expect(await read()).toBe(false);
        expect(calls).toBe(2);
      }
      // Once it answers private again it is on, and kept.
      answer = 'private';
      calls = 0;
      expect(await read()).toBe(true);
      expect(await read()).toBe(true);
      expect(calls).toBe(1);
      // A definite public answer is kept too, and the card shows auto-merge off for it: one call for two refreshes.
      resetDisplayVisibilityCache();
      answer = 'public';
      calls = 0;
      expect(await read()).toBe(false);
      expect(await read()).toBe(false);
      expect(calls).toBe(1);
    } finally {
      resetDisplayVisibilityCache();
      engineSettingsDeps.getVisibility = () => async () => (visibility === 'throws' ? Promise.reject(new Error('lookup down')) : visibility);
    }
  });

  it('auto_merge follows the merge dial too: on only when the role setting is on and the dial does not say ask (no row, act, announce and a use-the-default version are on)', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId, repoId } = await seedItem(accountId, { autoMerge: true });
    const activity = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).auto_merge;
    const dial = (disposition: string, preset: string | null) =>
      admin.query(
        `INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by)
         VALUES ($1, $2, 'merge_after_reviews', $3, $4, (SELECT coalesce(max(version), 0) + 1 FROM decision_settings WHERE repo_id = $2 AND decision_type = 'merge_after_reviews'), $5)`,
        [accountId, repoId, disposition, preset, userId],
      );
    expect(await activity()).toBe(true);
    await dial('ask', 'cautious');
    expect(await activity()).toBe(false);
    await dial('announce', 'balanced');
    expect(await activity()).toBe(true);
    await dial('ask', null);
    expect(await activity()).toBe(false);
    await dial('ask', 'default');
    expect(await activity()).toBe(true);
    await dial('ask', 'cautious');
    await admin.query(`UPDATE repos SET settings = '{"autoMerge":false}'::jsonb WHERE id = $1`, [repoId]);
    await dial('act', 'autonomous');
    expect(await activity()).toBe(false);
  });

  it('never shows a stored command that holds a credentialed URL, a placeholder or a control character', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId } = await seedItem(accountId);
    const run = await seedRun(accountId, itemId, { role: 'executor', status: 'running' });
    await seedEvent(accountId, run, 1, 'agent.activity', { tool: 'command', command: 'git push https://x:y@github.com/o/r' });
    await seedEvent(accountId, run, 2, 'agent.activity', { tool: 'command', command: 'echo [redacted]' });
    await seedEvent(accountId, run, 3, 'agent.activity', { tool: 'command', command: 'ls\u0007' });
    await seedEvent(accountId, run, 4, 'agent.activity', { tool: 'command', command: 'z'.repeat(250) });
    await seedEvent(accountId, run, 5, 'agent.activity', { tool: 'command', command: ['curl', '--user', 'admin:hunter2', 'https://example.test'].join(' ') });
    await seedEvent(accountId, run, 6, 'agent.activity', { tool: 'command', command: 'mysql -u root -phunter2 db' });
    await seedEvent(accountId, run, 7, 'agent.activity', { tool: 'command', command: 'mkdir -p out' });
    const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
    expect(body.runs[0]!.lines.map((l) => l.text)).toEqual([...Array(6).fill('Running a command'), 'Ran: mkdir -p out']);
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });

  it('bounds the lists and the texts', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId } = await seedItem(accountId);
    const discussionId = await seedDiscussion(accountId, itemId);
    for (let i = 0; i < ACTIVITY_LIMITS.maxComments + 5; i++) {
      await seedComment(accountId, discussionId, { role: `role-${i}`, body: i === 0 ? 'x'.repeat(9000) : `comment ${i}`, at: new Date(Date.UTC(2026, 9, 3, 9, 0, i)).toISOString() });
    }
    const longSpec = 'S'.repeat(30000);
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, $4, 'system')`, [
      accountId,
      itemId,
      longSpec,
      createHash('sha256').update(longSpec).digest('hex'),
    ]);
    const runIds: string[] = [];
    for (let i = 0; i < ACTIVITY_LIMITS.maxRuns + 4; i++) {
      runIds.push(await seedRun(accountId, itemId, { role: 'executor', status: 'succeeded', createdAt: new Date(Date.UTC(2026, 9, 3, 10, 0, i)).toISOString(), envelope: { summary: 'Y'.repeat(6000) } }));
    }
    for (let s = 1; s <= 260; s++) await seedEvent(accountId, runIds[runIds.length - 1]!, s, 'agent.activity', { tool: 'read', path: `src/f${s}.ts` });

    const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
    expect(body.comments).toHaveLength(ACTIVITY_LIMITS.maxComments);
    expect(body.comments_truncated).toBe(true);
    // The newest comments are kept, in time order: the 9000-character one (the oldest) fell off.
    expect(body.comments.every((c) => c.body.length <= ACTIVITY_LIMITS.maxCommentChars)).toBe(true);
    expect(body.spec!.body.length).toBe(ACTIVITY_LIMITS.maxSpecChars);
    expect(body.spec!.body.endsWith('…')).toBe(true);
    expect(body.runs).toHaveLength(ACTIVITY_LIMITS.maxRuns);
    expect(body.runs_truncated).toBe(true);
    expect(body.runs.every((r) => (r.summary ?? '').length <= ACTIVITY_LIMITS.maxSummaryChars)).toBe(true);
    // Oldest first among the newest N: the last one is the newest run, and carries a bounded feed.
    expect(body.runs[body.runs.length - 1]!.id).toBe(runIds[runIds.length - 1]);
    expect(body.runs[body.runs.length - 1]!.lines.length).toBeLessThanOrEqual(30);
    expect(body.runs[0]!.id).toBe(runIds[4]);
  });

  it('D#749 V4b: `verify` is absent without a row or with the check off, and carries the newest row (closed values only) while it is on', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const { itemId, repoId } = await seedItem(accountId, { stage: 'merged' });
    const activity = async (): Promise<Record<string, unknown>> => {
      const body = (await (await get(itemId, { accountId, userId })).json()) as Record<string, unknown>;
      expect(activityResponseSchema.parse(body)).toEqual(body);
      return body;
    };
    expect(await activity()).not.toHaveProperty('verify');
    await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url, test_account_label) VALUES ($1, $2, true, 'https://staging.example', 'tester')`, [accountId, repoId]);
    expect(await activity()).not.toHaveProperty('verify');
    const batch = await admin.query<{ id: string }>(`INSERT INTO verify_batches (account_id, repo_id) VALUES ($1, $2) RETURNING id`, [accountId, repoId]);
    const row = await admin.query<{ id: string }>(
      `INSERT INTO verify_rows (account_id, repo_id, batch_id, work_item_id, pr_number, merge_sha, journeys) VALUES ($1, $2, $3, $4, 57, $5, '[]'::jsonb) RETURNING id`,
      [accountId, repoId, batch.rows[0]!.id, itemId, 'a'.repeat(40)],
    );
    expect((await activity()).verify).toMatchObject({ status: 'pending', reason: null, method: null, journeys: null, account: null, bug_item_id: null, pr_number: 57 });
    await admin.query(`UPDATE verify_rows SET status = 'unverified', reason_code = 'wrong_account', account_check = 'mismatch', finished_at = now() WHERE id = $1`, [row.rows[0]!.id]);
    const v = (await activity()).verify as Record<string, unknown>;
    expect(v).toMatchObject({ status: 'unverified', reason: 'wrong_account', account: 'mismatch' });
    expect(JSON.stringify(v)).not.toMatch(/staging\.example|tester/);
    await admin.query(`UPDATE verify_settings SET enabled = false WHERE repo_id = $1`, [repoId]);
    expect(await activity()).not.toHaveProperty('verify');
  });

  it('D#6 P5: the card names what a sandbox check was refused, never the reads the app\'s own shell makes by itself', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    async function refusedOnCard(refusals: Array<[string, string]>) {
      const { itemId, repoId } = await seedItem(accountId, { stage: 'merged' });
      await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
      const batch = await admin.query<{ id: string }>(`INSERT INTO verify_batches (account_id, repo_id) VALUES ($1, $2) RETURNING id`, [accountId, repoId]);
      const runId = await seedRun(accountId, itemId, { role: 'deploy-verifier', status: 'succeeded' });
      await admin.query(`INSERT INTO verify_rows (account_id, repo_id, batch_id, work_item_id, pr_number, merge_sha, journeys, run_id) VALUES ($1, $2, $3, $4, 57, $5, '[]'::jsonb, $6)`, [accountId, repoId, batch.rows[0]!.id, itemId, 'a'.repeat(40), runId]);
      for (const [i, [method, route]] of refusals.entries()) await seedEvent(accountId, runId, i + 1, 'verify.refused', { method, route });
      const body = (await (await get(itemId, { accountId, userId })).json()) as { verify: Record<string, unknown> };
      expect(activityResponseSchema.parse(body)).toEqual(body);
      return body.verify;
    }
    expect((await refusedOnCard([['GET', 'getAccount'], ['POST', 'workItemApprove'], ['GET', '/api/plans']])).refused).toEqual(['POST workItemApprove']);
    expect(await refusedOnCard([['GET', 'getAccount']])).not.toHaveProperty('refused');
  });

  it('D#749: the verify attempt route answers one attempt with its journeys and steps, and 404 for a missing attempt, a bad number, another account or a check that is off', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const other = await seedAccountWithMember(admin);
    const { itemId, repoId } = await seedItem(accountId, { stage: 'merged' });
    const attempt = async (n: string, who = { accountId, userId }): Promise<Response> => {
      const token = await signSession(who);
      return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${itemId}/verify-attempts/${n}`, { headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${token}` }) }), appUserPool, platformOpsPool, ROUTES);
    };
    expect((await attempt('1')).status).toBe(404);
    await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
    const batch = await admin.query<{ id: string }>(`INSERT INTO verify_batches (account_id, repo_id) VALUES ($1, $2) RETURNING id`, [accountId, repoId]);
    const journeys = JSON.stringify([{ id: 'c1', source: 'criterion', text: 'Spec words that must not leave' }]);
    await admin.query(`INSERT INTO verify_rows (account_id, repo_id, batch_id, work_item_id, pr_number, merge_sha, journeys) VALUES ($1, $2, $3, $4, 57, $5, $6::jsonb)`, [accountId, repoId, batch.rows[0]!.id, itemId, 'a'.repeat(40), journeys]);
    const res = await attempt('1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(verifyAttemptSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ attempt: 1, status: 'pending', journeys: [{ id: 'c1', source: 'criterion', criterion: 1, status: 'skipped' }], attempts: [{ attempt: 1 }] });
    expect(JSON.stringify(body)).not.toContain('Spec words');
    for (const n of ['2', '0', 'x', '1001', '1.5']) expect((await attempt(n)).status, n).toBe(404);
    expect((await attempt('1', other)).status).toBe(404);
    // D#6 P5: what a journey was refused (method and path, or method and route name) reaches the card through this route and its schema.
    const result = JSON.stringify([{ id: 'c1', result: 'blocked', steps: [{ did: 'pressed Approve' }], console_errors: 0, undo_checked: false, reloaded: false, reported_fail: true, refused_more: true, refused: ['POST /api/v1/work-items/{id}/approve'] }]);
    await admin.query(`UPDATE verify_rows SET status = 'unverified', reason_code = 'journey_blocked', result = $2::jsonb, finished_at = now() WHERE work_item_id = $1`, [itemId, result]);
    const blocked = (await (await attempt('1')).json()) as Record<string, unknown>;
    expect(verifyAttemptSchema.parse(blocked)).toEqual(blocked);
    expect(blocked).toMatchObject({ journeys: [{ id: 'c1', status: 'blocked', reported_fail: true, reason: null, refused_more: true, refused: ['POST /api/v1/work-items/{id}/approve'] }] });
    await admin.query(`UPDATE verify_settings SET enabled = false WHERE repo_id = $1`, [repoId]);
    expect((await attempt('1')).status).toBe(404);
  });

  it('answers 404 for an unknown id, a malformed id and another account\'s item', async () => {
    const a = await seedAccountWithMember(admin);
    const b = await seedAccountWithMember(admin);
    const { itemId } = await seedItem(b.accountId);
    for (const id of [randomUUID(), 'not-a-uuid', itemId]) {
      const res = await get(id, a);
      expect(res.status, id).toBe(404);
    }
  });

  describe('actions: what the CALLER may do now, from the same table the action routes ask', () => {
    async function seedSpec(accountId: string, itemId: string) {
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', $3, 'system')`, [accountId, itemId, createHash('sha256').update('spec').digest('hex')]);
    }
    const actionsOf = async (accountId: string, userId: string, itemId: string) => {
      const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
      expect(activityResponseSchema.parse(body)).toEqual(body);
      return { actions: body.actions, onGithub: body.close_on_github };
    };

    it.each(['owner', 'admin'] as const)('an %s at Needs a person with a published feature Spec that has no file list is offered Build again, Re-spec, Back to discussion and Close', async (role) => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedDiscussion(accountId, itemId);
      await seedSpec(accountId, itemId);
      expect(await actionsOf(accountId, userId, itemId)).toEqual({ actions: ['build_again', 'respec', 'back_to_discussion', 'close'], onGithub: false });
    });

    it('Re-spec goes once the newest Spec version stores a readable list, and comes back if that version is erased and the one before has none', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedDiscussion(accountId, itemId);
      await seedSpec(accountId, itemId);
      expect((await actionsOf(accountId, userId, itemId)).actions).toContain('respec');
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'spec 2', $3, 'system', '{"acceptance_files":["src/**"]}'::jsonb)`, [accountId, itemId, createHash('sha256').update('spec 2').digest('hex')]);
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual(['build_again', 'back_to_discussion', 'close']);
      await admin.query(`UPDATE spec_versions SET erased_at = now() WHERE work_item_id = $1 AND version = 2`, [itemId]);
      expect((await actionsOf(accountId, userId, itemId)).actions).toContain('respec');
    });

    it('Re-spec at Spec ready: offered with Close for a Spec with no list', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'spec_ready' });
      await seedDiscussion(accountId, itemId);
      await seedSpec(accountId, itemId);
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual(['respec', 'close']);
    });

    it('a plain member is offered nothing, at any stage', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'member' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedDiscussion(accountId, itemId);
      await seedSpec(accountId, itemId);
      expect(await actionsOf(accountId, userId, itemId)).toEqual({ actions: [], onGithub: false });
      await admin.query(`UPDATE work_items SET stage = 'pr_opened' WHERE id = $1`, [itemId]);
      expect(await actionsOf(accountId, userId, itemId)).toEqual({ actions: [], onGithub: false });
    });

    it('a discussing project is offered Treat as a feature and Close; once it is a feature, only Close', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'discussing' });
      const d = await seedDiscussion(accountId, itemId);
      await admin.query(`UPDATE discussions SET kind = 'project' WHERE id = $1`, [d]);
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual(['treat_as_feature', 'close']);
      await admin.query(`UPDATE discussions SET kind = 'feature' WHERE id = $1`, [d]);
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual(['close']);
    });

    it('a pull request stage offers no Close, and says to close the pull request on GitHub (to an owner or admin only)', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      for (const stage of ['pr_opened', 'changes_requested', 'review_passed']) {
        const { itemId } = await seedItem(owner.accountId, { stage });
        expect(await actionsOf(owner.accountId, owner.userId, itemId), stage).toEqual({ actions: [], onGithub: true });
      }
      const { itemId: merged } = await seedItem(owner.accountId, { stage: 'merged' });
      expect(await actionsOf(owner.accountId, owner.userId, merged)).toEqual({ actions: [], onGithub: false });
    });

    it('Request changes: offered on an open pull request with a Spec; held back while a run is live (with the reason); the notes sent show who asked and whether the fix round took them', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(owner.accountId, { stage: 'review_passed' });
      await seedDiscussion(owner.accountId, itemId);
      await seedSpec(owner.accountId, itemId);
      const read = async (who: { accountId: string; userId: string }) => {
        const body = (await (await get(itemId, who)).json()) as Activity;
        expect(activityResponseSchema.parse(body)).toEqual(body);
        return body;
      };
      let a = await read(owner);
      expect(a.actions).toEqual(['request_changes']);
      expect(a.request_changes_blocked).toBeNull();
      expect(a.change_requests).toEqual([]);

      await requestChanges({ pool: appUserPool, principal: { accountId: owner.accountId, userId: owner.userId, role: 'owner' } }, itemId, 'Say "receive", not "recieve".');
      a = await read(owner);
      expect(a.stage).toBe('changes_requested');
      expect(a.change_requests).toEqual([{ mine: true, name: null, note: 'Say "receive", not "recieve".', at: expect.any(String), state: 'waiting', run_id: null }]);

      const run = await seedRun(owner.accountId, itemId, { role: 'executor', status: 'running' });
      a = await read(owner);
      expect(a.actions).toEqual([]);
      expect(a.request_changes_blocked).toBe('live');
      await admin.query(`UPDATE work_item_corrections SET status = 'applied', applied_run_id = $2, applied_at = now() WHERE work_item_id = $1`, [itemId, run]);
      a = await read(owner);
      expect(a.change_requests[0]).toMatchObject({ state: 'sent', run_id: run });

      // Another admin of the account reads the asker's name, not "You".
      const other = randomUUID();
      await admin.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Second Admin')`, [other, `${other}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [owner.accountId, other]);
      const ownerName = (await admin.query<{ n: string | null }>(`SELECT COALESCE(NULLIF(name, ''), NULLIF(github_login, '')) AS n FROM users WHERE id = $1`, [owner.userId])).rows[0]!.n;
      expect((await read({ accountId: owner.accountId, userId: other })).change_requests[0]).toMatchObject({ mine: false, name: ownerName });

      // A member sees the notes too, but is offered nothing and told no reason.
      await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [run]);
      const member = randomUUID();
      await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [member, `${member}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [owner.accountId, member]);
      const m = await read({ accountId: owner.accountId, userId: member });
      expect(m.actions).toEqual([]);
      expect(m.request_changes_blocked).toBeNull();
      expect(m.change_requests).toHaveLength(1);
    });

    it('a credential-shaped string in a Request changes note comes back redacted, like every other text of the activity (the fixture is built at runtime)', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(owner.accountId, { stage: 'review_passed' });
      await seedDiscussion(owner.accountId, itemId);
      await seedSpec(owner.accountId, itemId);
      const ghToken = 'gh' + 'p_' + 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8';
      await requestChanges({ pool: appUserPool, principal: { accountId: owner.accountId, userId: owner.userId, role: 'owner' } }, itemId, `Use the key ${ghToken} in the test.`);
      const raw = await (await get(itemId, owner)).text();
      expect(raw).not.toContain(ghToken);
      const body = JSON.parse(raw) as Activity;
      expect(body.change_requests[0]!.note).toContain('Use the key ');
      expect(body.change_requests[0]!.note).not.toContain(ghToken);
    });

    it('Request changes is held back with `rounds` once the fix rounds are used', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(owner.accountId, { stage: 'changes_requested' });
      await seedDiscussion(owner.accountId, itemId);
      await seedSpec(owner.accountId, itemId);
      for (let i = 0; i < maxFixRounds(); i++) {
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key) VALUES ($1, $2, 'fix_round_started', $3)`, [owner.accountId, itemId, `r${i}`]);
      }
      const body = (await (await get(itemId, owner)).json()) as Activity;
      expect(body.actions).toEqual([]);
      expect(body.request_changes_blocked).toBe('rounds');
    });

    it("D#1013: closings is present only for an item with at least one closing, newest last, each with mine, name, reason and at; another member reads the closer's name, not \"You\"", async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(owner.accountId, { stage: 'triaged' });
      const read = async (who: { accountId: string; userId: string }) => {
        const body = (await (await get(itemId, who)).json()) as Activity;
        expect(activityResponseSchema.parse(body)).toEqual(body);
        return body;
      };
      expect((await read(owner)).closings).toBeUndefined();

      await closeWorkItem({ pool: appUserPool, principal: { accountId: owner.accountId, userId: owner.userId, role: 'owner' } }, itemId, 'Duplicate of an older item');
      let a = await read(owner);
      expect(a.closings).toEqual([{ mine: true, name: null, reason: 'Duplicate of an older item', at: expect.any(String) }]);

      // Another admin of the account reads the closer's name, not "You".
      const other = randomUUID();
      await admin.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Second Admin')`, [other, `${other}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [owner.accountId, other]);
      const ownerName = (await admin.query<{ n: string | null }>(`SELECT COALESCE(NULLIF(name, ''), NULLIF(github_login, '')) AS n FROM users WHERE id = $1`, [owner.userId])).rows[0]!.n;
      expect((await read({ accountId: owner.accountId, userId: other })).closings).toEqual([{ mine: false, name: ownerName, reason: 'Duplicate of an older item', at: expect.any(String) }]);

      // Reopen, then close again with no reason: both closings are listed, oldest first (newest last).
      await admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [itemId]);
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'closed', 'triaged', 'control_plane', $3, now())`, [owner.accountId, itemId, `reopen:${randomUUID()}`]);
      await closeWorkItem({ pool: appUserPool, principal: { accountId: owner.accountId, userId: owner.userId, role: 'owner' } }, itemId, null);
      a = await read(owner);
      expect(a.closings).toEqual([
        { mine: true, name: null, reason: 'Duplicate of an older item', at: expect.any(String) },
        { mine: true, name: null, reason: null, at: expect.any(String) },
      ]);
    });

    it('D#1013: a reason of 500 emoji is cut by code points, not UTF-16 units, so it comes back unchanged', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(owner.accountId, { stage: 'triaged' });
      const reason = '\u{1F600}'.repeat(500);
      await closeWorkItem({ pool: appUserPool, principal: { accountId: owner.accountId, userId: owner.userId, role: 'owner' } }, itemId, reason);
      const body = (await (await get(itemId, owner)).json()) as Activity;
      expect(activityResponseSchema.parse(body)).toEqual(body);
      expect(body.closings).toEqual([{ mine: true, name: null, reason, at: expect.any(String) }]);
    });

    it('a live run hides every action; a finished one does not', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual(['close']);
      const run = await seedRun(accountId, itemId, { role: 'executor', status: 'running' });
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual([]);
      await admin.query(`UPDATE agent_runs SET status = 'failed' WHERE id = $1`, [run]);
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual(['close']);
    });

    it('an external item is offered nothing', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await admin.query(`UPDATE work_items SET provenance = 'external' WHERE id = $1`, [itemId]);
      expect(await actionsOf(accountId, userId, itemId)).toEqual({ actions: [], onGithub: false });
    });

    it('an item with no repository can still be closed, but not built again or sent back', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human', withRepo: false });
      await seedDiscussion(accountId, itemId);
      await seedSpec(accountId, itemId);
      expect((await actionsOf(accountId, userId, itemId)).actions).toEqual(['close']);
    });

    it('Build again that stopped at an open pull request (or could not check) says so at Needs a person, but only for a stop since the item reached it', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      const stop = (code: string, key: string) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)`, [accountId, itemId, code, key]);
      const noticeNow = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).notice;
      // A stop from before the item reached Needs a person does not count.
      await stop('rebuild_pr_open', 'old');
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'in_progress', 'needs_human', now(), 'control_plane', 'later')`, [accountId, itemId]);
      expect((await noticeNow())!.kind).toBe('needs_human');
      await stop('rebuild_pr_open', 'new');
      expect(await noticeNow()).toEqual({ kind: 'check_failed', reason: "A pull request is still open for this issue's branch, so the build was not started again. Close that pull request on GitHub, then press Build again." });
      await stop('rebuild_check_unavailable', 'newer');
      expect((await noticeNow())!.reason).toMatch(/Couldn't check for an open pull request/);
    });

    it('a check fix round that could not tell which branch to continue is named at Needs a person (its own sentence, kind needs_human), not the executor summary', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      const noticeNow = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).notice;
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'in_progress', 'needs_human', now(), 'control_plane', 'later')`, [accountId, itemId]);
      expect((await noticeNow())!.reason).not.toMatch(/which branch to continue/);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'build_check_fix_branch_unknown', 'branch')`, [accountId, itemId]);
      const notice = await noticeNow();
      expect(notice!.kind).toBe('needs_human');
      expect(notice!.reason).toMatch(/could not confirm which branch to continue/);
      expect(notice!.reason).toMatch(/Build again/);
    });

    it('a build that ended with no report block says where to look for its work, not that it gave no answer', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'in_progress', 'needs_human', now(), 'control_plane', 'later')`, [accountId, itemId]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'build_report_block_missing', 'report')`, [accountId, itemId]);
      const notice = ((await (await get(itemId, { accountId, userId })).json()) as Activity).notice;
      expect(notice!.kind).toBe('needs_human');
      expect(notice!.reason).toMatch(/without the closing report/);
      expect(notice!.reason).toMatch(/still on that run's branch/);
    });

    it('a review fix round that ended with no report block says so at Changes requested, and another failed round says nothing there', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'changes_requested' });
      const noticeNow = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).notice;
      const fact = (kind: string, code: string | null, key: string) => admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, $3, $4, $5)`, [accountId, itemId, kind, code, key]);
      await fact('fix_round_failed', 'run_failed', 'other');
      expect(await noticeNow()).toBeNull();
      await fact('fix_round_failed', 'fix_report_block_missing', 'report');
      expect((await noticeNow())!.reason).toMatch(/fix round's agent finished without the closing report.*still on that run's branch/);
    });

    it.each([
      ['needs_human', 'stopped', 'build_report_block_missing'],
      ['changes_requested', 'fix_round_failed', 'fix_report_block_missing'],
    ])('a missing report block and a failed job on one item (%s): the card says what happened last', async (stage, kind, code) => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage });
      if (stage === 'needs_human') await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'in_progress', 'needs_human', now(), 'control_plane', 'later')`, [accountId, itemId]);
      const noticeNow = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).notice;
      const fact = (factKind: string, factCode: string, key: string) => admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, $3, $4, $5)`, [accountId, itemId, factKind, factCode, key]);
      await fact(kind, code, 'report-1');
      expect((await noticeNow())!.reason).toMatch(/without the closing report/);
      // Pressed again, and this time the app's own job failed: that is why nothing happened.
      await fact('stopped', 'job_failed', 'job-1');
      expect(await noticeNow()).toMatchObject({ kind: 'job_failed' });
      await fact(kind, code, 'report-2');
      expect((await noticeNow())!.reason).toMatch(/without the closing report/);
    });

    it.each([
      ['public_branch_moved', "The public pull request's branch was changed outside the cloud. Nothing was started. Close it or reset its branch, then press Build again."],
      ['public_head_unavailable', "Couldn't read the public pull request's branch on GitHub, so the fix round was not started. Nothing was changed. Press Build again in a moment."],
      ['base_sync_unavailable', "Couldn't bring the branch up to date on GitHub, so the fix round was not started. Nothing was changed. An owner or admin can press Request changes, once no agents are working, to run another round."],
      ['base_sync_conflict', "Main has changed in the same places as this change, so the cloud couldn't bring the branch up to date. Nothing was started. Update the branch on GitHub (fix the conflict there). An owner or admin can press Request changes, once no agents are working, to run another round."],
      ['check_not_run_out_of_scope',"The check was not run: the last change touched files outside the Spec's file list, so the check did not run. Nothing was started. Build again starts a new build from the same Spec and list. If the extra files are needed, Close this item and file the work again so a new Spec can list them."],
      ['check_failed_outside_change', "The check failed in parts of the repo this change didn't touch, so a fix round would not help: the failure comes from the environment or from code that is already on the base branch. Nothing was started. Look at the check's output in the run, then press Build again if it was a one-off, or fix the base branch."],
    ])('FIXROUND-REFRESH-HEAD: a check fix round refused %s moves the item from In progress to Needs a person (the real markBuildNeedsHuman) and the card gives its sentence', async (code, sentence) => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
      const noticeNow = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).notice;
      // What the workflow does with the refusal: the item is recorded at Needs a person under the code, then the stop is written (buildStopped).
      expect(await markBuildNeedsHuman(appUserPool, accountId, itemId, null, code, `attempt-${code}`)).toEqual({ status: 'recorded', stage: 'needs_human' });
      expect((await admin.query(`SELECT stage FROM work_items WHERE id = $1`, [itemId])).rows[0].stage).toBe('needs_human');
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, 'build:x')`, [accountId, itemId, code]);
      expect(await noticeNow()).toEqual({ kind: 'needs_human', reason: sentence });
    });

    // D#6 CHECK-FAILURE-NAMES-ON-CARD: the outside-only stop names the failing test files (and each one's Run: hint) from the executor run's recorded check.
    it('CHECK-FAILURE-NAMES-ON-CARD: the outside-only stop lists the failing files with their hints, capped, as plain data', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
      const runId = randomUUID();
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, execution_mode, status, envelope, created_at, ended_at) VALUES ($1, $2, $3, 'executor', 'runner', 'runner_local', 'failed', '{}'::jsonb, now(), now())`, [runId, accountId, itemId]);
      const many = Array.from({ length: 25 }, (_, n) => `apps/ops/test/f${String(n)}.test.ts`);
      const summary = `failed test files (25): ${many.join(', ')}\nhint for apps/ops/test/f1.test.ts: pnpm --filter @fx/ops gen <img src=x onerror=alert(1)>\nchanged files (1): packages/a/src/a.ts\nFAIL x\nhint for apps/ops/test/f0.test.ts: from the tail`;
      await admin.query(`INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, skipped_tests, summary, reason) VALUES ($1, $2, 1, 5, false, NULL, $3, NULL)`, [accountId, runId, summary]);
      expect(await markBuildNeedsHuman(appUserPool, accountId, itemId, null, 'check_failed_outside_change', 'attempt-names')).toEqual({ status: 'recorded', stage: 'needs_human' });
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'check_failed_outside_change', 'build:names')`, [accountId, itemId]);
      const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
      expect(activityResponseSchema.parse(body)).toEqual(body);
      const notice = body.notice as unknown as { kind: string; failed_files: Array<{ name: string; hint?: string }>; failed_files_more?: number };
      expect(notice.kind).toBe('needs_human');
      expect(notice.failed_files).toHaveLength(20);
      expect(notice.failed_files[0]).toEqual({ name: 'apps/ops/test/f0.test.ts' });
      expect(notice.failed_files[1]).toEqual({ name: 'apps/ops/test/f1.test.ts', hint: 'pnpm --filter @fx/ops gen <img src=x onerror=alert(1)>' });
      expect(notice.failed_files_more).toBe(5);
      // A check that passed, or timed out, names nothing.
      await admin.query(`UPDATE run_checks SET exit_code = NULL, timed_out = true WHERE run_id = $1`, [runId]);
      expect(((await (await get(itemId, { accountId, userId })).json()) as Activity).notice).toEqual({ kind: 'needs_human', reason: expect.stringContaining("this change didn't touch") });
    });

    // Bug 160: the out_of_scope stop names the files outside the Spec's list, from the executor run's recorded (not run) check.
    describe('bug 160: out_of_scope stop names the files outside the list', () => {
      async function stopped(code: string, summary: string | null, reason: string | null = 'out_of_scope') {
        const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
        const { itemId } = await seedItem(accountId, { stage: 'in_progress' });
        if (summary !== null) {
          const runId = randomUUID();
          await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, execution_mode, status, envelope, created_at, ended_at) VALUES ($1, $2, $3, 'executor', 'runner', 'runner_local', 'failed', '{}'::jsonb, now(), now())`, [runId, accountId, itemId]);
          await admin.query(`INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, skipped_tests, summary, reason) VALUES ($1, $2, NULL, 0, false, NULL, $3, $4)`, [accountId, runId, summary, reason]);
        }
        expect(await markBuildNeedsHuman(appUserPool, accountId, itemId, null, code, `attempt-${code}`)).toEqual({ status: 'recorded', stage: 'needs_human' });
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, 'build:oos')`, [accountId, itemId, code]);
        const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
        expect(activityResponseSchema.parse(body)).toEqual(body);
        return body.notice as unknown as Record<string, unknown>;
      }
      const SENTENCE = expect.stringContaining('outside the Spec');

      it('carries the named files and the more-count, and leaves the sentence unchanged', async () => {
        const notice = await stopped('check_not_run_out_of_scope', 'out of scope files (3): modified apps/a/test/x.test.ts, added packages/b/src/y.ts (and 1 more)\ncheck not run');
        expect(notice).toEqual({ kind: 'needs_human', reason: SENTENCE, out_of_scope_files: [{ path: 'apps/a/test/x.test.ts', kind: 'modified' }, { path: 'packages/b/src/y.ts', kind: 'added' }], out_of_scope_files_more: 1 });
        expect(notice.reason as string).not.toContain('apps/a/test');
      });

      it('bug 162: a count with no name still reaches the card as an empty list and the count', async () => {
        const notice = await stopped('check_not_run_out_of_scope', "the check was not run: 1 changed file is outside the Spec's file list\nout of scope files (1): (and 1 more)\n");
        expect(notice).toEqual({ kind: 'needs_human', reason: SENTENCE, out_of_scope_files: [], out_of_scope_files_more: 1 });
      });

      it('omits the more-count when nothing was left unnamed', async () => {
        const notice = await stopped('check_not_run_out_of_scope', 'out of scope files (1): added packages/b/src/y.ts');
        expect(notice).toEqual({ kind: 'needs_human', reason: SENTENCE, out_of_scope_files: [{ path: 'packages/b/src/y.ts', kind: 'added' }] });
      });

      it('caps the list at 20 and counts the rest, still matching the response schema', async () => {
        const names = Array.from({ length: 25 }, (_, n) => `packages/b/src/f${String(n)}.ts`);
        const notice = await stopped('check_not_run_out_of_scope', `out of scope files (27): ${names.map((f) => `added ${f}`).join(', ')} (and 2 more)`);
        expect(notice.out_of_scope_files).toEqual(names.slice(0, 20).map((path) => ({ path, kind: 'added' })));
        expect(notice.out_of_scope_files_more).toBe(7);
      });

      it.each([
        ['a malformed line', 'out of scope files (2): modified apps/a.ts'],
        ['an unknown kind', 'out of scope files (1): deleted apps/a.ts'],
        ['no such line', 'check not run'],
      ])('%s names nothing: the plain sentence', async (_n, summary) => {
        expect(await stopped('check_not_run_out_of_scope', summary)).toEqual({ kind: 'needs_human', reason: SENTENCE });
      });

      it('no recorded check at all names nothing', async () => {
        expect(await stopped('check_not_run_out_of_scope', null)).toEqual({ kind: 'needs_human', reason: SENTENCE });
      });

      it('a check recorded for another reason is not read', async () => {
        expect(await stopped('check_not_run_out_of_scope', 'out of scope files (1): added packages/b/src/y.ts', 'other')).toEqual({ kind: 'needs_human', reason: SENTENCE });
      });

      it('other stop codes are unaffected even when the run carries the line', async () => {
        const notice = await stopped('check_failed_outside_change', 'out of scope files (1): added packages/b/src/y.ts', 'out_of_scope');
        expect(notice).not.toHaveProperty('out_of_scope_files');
      });
    });

    // D#6 CARD-OOM-CAUSE-WORDS: a build the runner ended at its memory limit says so on the card, and names the cap when the runner sent a valid one.
    describe('an executor run the runner ended at its memory limit', () => {
      const GIB = 1024 ** 3;
      async function cardFor(extra: Record<string, unknown>, summary: string | null = null, reason = 'resource_limit') {
        const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
        const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
        const runId = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, execution_mode, status, envelope, created_at, ended_at)
           VALUES ($1, $2, $3, 'executor', 'runner', 'runner_local', 'failed', $4::jsonb, now(), now())`,
          [runId, accountId, itemId, JSON.stringify(summary === null ? {} : { summary })],
        );
        await seedEvent(accountId, runId, 1, 'runner.event', { type: 'run_ended', reason, ...extra });
        const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
        expect(activityResponseSchema.parse(body)).toEqual(body);
        return body;
      }

      it('names the cap in GB on the card and on the run line, pinned verbatim', async () => {
        const sentence = 'This job hit its 6 GB memory limit on your runner, so the agent was stopped before it finished. Retry, or give jobs more memory on that machine (`fx-runner config set budget.light.memory` or `budget.heavy.memory`).';
        const body = await cardFor({ memory_limit_bytes: 6 * GIB });
        expect(body.notice).toEqual({ kind: 'needs_human', reason: sentence });
        expect(body.runs[0]!.lines.map((l) => l.text)).toContain(sentence);
        expect(JSON.stringify(body)).not.toContain('memory_limit_bytes');
      });

      it('keeps the plain memory sentence when the cap is missing (an older runner) or invalid, never the generic "failed without a pull request"', async () => {
        for (const extra of [{}, { memory_limit_bytes: 0 }, { memory_limit_bytes: -5 }, { memory_limit_bytes: 1.5 }, { memory_limit_bytes: '6 GB' }, { memory_limit_bytes: 2 ** 41 }, { memory_limit_bytes: 10 ** 15 }]) {
          const body = await cardFor(extra);
          expect(body.notice, JSON.stringify(extra)).toEqual({ kind: 'needs_human', reason: COPY.resourceLimit });
        }
      });

      it('outranks a model summary, and is not used for any other end', async () => {
        expect((await cardFor({ memory_limit_bytes: 2 * GIB }, 'I got most of it done.')).notice?.reason).toContain('its 2 GB memory limit');
        expect((await cardFor({ memory_limit_bytes: 2 * GIB }, null, 'agent_failed')).notice).toEqual({ kind: 'needs_human', reason: 'The executor run failed without a pull request.' });
        expect((await cardFor({}, 'I got most of it done.', 'agent_failed')).notice?.reason).toBe('I got most of it done.');
      });
    });

    // The runner job issuer refused a build's job: the run ended before any runner saw it, and the card says why in plain words (never the code, never "failed without a pull request").
    describe('an executor run whose job the issuer refused', () => {
      async function cardFor(code: string | null) {
        const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
        const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
        const runId = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, execution_mode, status, envelope, created_at, ended_at)
           VALUES ($1, $2, $3, 'executor', 'runner', 'runner_local', 'failed', '{}'::jsonb, now(), now())`,
          [runId, accountId, itemId],
        );
        if (code !== null) await seedEvent(accountId, runId, 1, 'run.dispatch_refused', { code });
        return (await (await get(itemId, { accountId, userId })).json()) as Activity;
      }

      it('says why in words for a known code, and with a plain fallback for one it does not know', async () => {
        expect((await cardFor('spec_without_discussion')).notice).toEqual({ kind: 'needs_human', reason: 'The build did not start because its Spec could not be tied to the discussion it came from. Nothing was run. Ask for help: the item needs to be linked to its discussion.' });
        const unknown = (await cardFor('some_future_code')).notice;
        expect(unknown?.kind).toBe('needs_human');
        expect(unknown?.reason).toContain('could not be handed to a runner');
        expect(unknown?.reason).not.toContain('some_future_code');
      });

      it('says the sandbox is still in use when the start was refused sandbox_busy, and what to do', async () => {
        const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
        const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
        const runId = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, created_at, ended_at) VALUES ($1, $2, $3, 'executor', 'production', 'failed', '{}'::jsonb, now(), now())`,
          [runId, accountId, itemId],
        );
        await seedEvent(accountId, runId, 1, 'run.status_changed', { from: 'pending', to: 'failed', failureReason: 'sandbox_busy' });
        expect(((await (await get(itemId, { accountId, userId })).json()) as Activity).notice).toEqual({
          kind: 'needs_human',
          reason: "The build could not start because this item's sandbox is still in use by a session that has not stopped. No agent ran for this build. Press Build again once it has stopped.",
        });
      });

      it('leaves a failed run with no refusal on the generic sentence', async () => {
        expect((await cardFor(null)).notice).toEqual({ kind: 'needs_human', reason: 'The executor run failed without a pull request.' });
      });
    });

    it('FIXROUND-BASE-SYNC: a review fix round that found the branch in conflict with its base leaves the item at Needs a person with the escalation and its sentence', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'changes_requested', 'needs_human', now(), 'control_plane', 'base-sync-conflict-x')`, [accountId, itemId]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'escalated', 'base_sync_conflict', 'base_sync_conflict:a..b')`, [accountId, itemId]);
      expect(((await (await get(itemId, { accountId, userId })).json()) as Activity).notice).toEqual({ kind: 'needs_human', reason: "Main has changed in the same places as this change, so the cloud couldn't bring the branch up to date. Nothing was started. Update the branch on GitHub (fix the conflict there). An owner or admin can press Request changes, once no agents are working, to run another round." });
    });

    it("after Back to discussion only the new panel's comments are shown, so the old panel is not read as its challenge round", async () => {
      const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
      const { itemId } = await seedItem(accountId, { stage: 'discussing' });
      const d = await seedDiscussion(accountId, itemId);
      await seedComment(accountId, d, { role: 'technical-architect', body: 'old panel', at: '2020-01-01T00:00:00Z' });
      await seedComment(accountId, d, { role: 'technical-architect', body: 'new panel', at: '2099-01-01T00:00:00Z' });
      const read = async () => ((await (await get(itemId, { accountId, userId })).json()) as Activity).comments.map((c) => c.body);
      expect(await read()).toEqual(['old panel', 'new panel']);
      await admin.query(
        `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'needs_human', 'discussing', now(), 'control_plane', 'back_to_discussion:test')`,
        [accountId, itemId],
      );
      await admin.query(`UPDATE discussion_comments SET created_at = now() + interval '1 hour' WHERE body = 'new panel'`);
      expect(await read()).toEqual(['new panel']);
    });
  });

  it('refuses a request with no session', async () => {
    const res = await handleApiRequest(new Request(`http://localhost/api/v1/work-items/${randomUUID()}/activity`), appUserPool, platformOpsPool, ROUTES);
    expect(res.status).toBe(401);
  });
  /** D#6 R4d-5b (C34 sections 2.3 and 2.4, F12): the notice says what is wrong in the runner protocol's own words, in both states. */
  describe('Re-spec notices: the file-list sentences come from the runner protocol copy', () => {
    async function seedPreFix(accountId: string, itemId: string, createdAt = '2026-10-03T08:00:00Z') {
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, created_at) VALUES ($1, $2, 1, 'spec', $3, 'system', $4)`, [accountId, itemId, createHash('sha256').update('spec').digest('hex'), createdAt]);
    }
    const noticeNow = async (accountId: string, userId: string, itemId: string) => {
      const body = (await (await get(itemId, { accountId, userId })).json()) as Activity;
      expect(activityResponseSchema.parse(body)).toEqual(body);
      return body.notice;
    };
    const fact = (accountId: string, itemId: string, kind: string, code: string, key: string) =>
      admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, $3, $4, $5)`, [accountId, itemId, kind, code, key]);

    it('Spec ready: a build refused for the missing list shows exactly specHasNoFileList; a Spec with a list, or a refusal from before the Spec, shows none', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'spec_ready' });
      await seedPreFix(accountId, itemId);
      expect(await noticeNow(accountId, userId, itemId)).toBeNull();
      await fact(accountId, itemId, 'build_refused', 'spec_has_no_file_list', 'b1');
      expect(await noticeNow(accountId, userId, itemId)).toEqual({ kind: 'no_file_list', reason: COPY.specHasNoFileList });
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'spec', $3, 'system', '{"acceptance_files":["src/**"]}'::jsonb)`, [accountId, itemId, createHash('sha256').update('spec').digest('hex')]);
      expect(await noticeNow(accountId, userId, itemId)).toBeNull();
    });

    it('Needs a person: a run that ended scope_unknown with the detail no_file_list shows exactly specHasNoFileList; the detail-less scope_unknown does not', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'needs_human' });
      await seedPreFix(accountId, itemId);
      const runId = await seedRun(accountId, itemId, { role: 'executor', status: 'failed', createdAt: '2026-10-03T10:00:00Z', envelope: { summary: 'The executor says so.' } });
      const event = (detail?: string) =>
        admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, COALESCE((SELECT max(seq) + 1 FROM run_events WHERE run_id = $2), 1), 'run.status_changed', $3::jsonb)`, [accountId, runId, JSON.stringify({ to: 'failed', failureReason: 'scope_unknown', ...(detail ? { detail } : {}) })]);
      await event();
      expect(await noticeNow(accountId, userId, itemId)).toMatchObject({ kind: 'needs_human' });
      await event('no_file_list');
      expect(await noticeNow(accountId, userId, itemId)).toEqual({ kind: 'no_file_list', reason: COPY.specHasNoFileList });
    });

    it('F10: after a Re-spec whose list could not be read the notice is exactly respecListUnreadable, at both stages, and it goes when a new version is published', async () => {
      for (const stage of ['spec_ready', 'needs_human']) {
        const { accountId, userId } = await seedAccountWithMember(admin);
        const { itemId } = await seedItem(accountId, { stage });
        await seedPreFix(accountId, itemId);
        await fact(accountId, itemId, 'build_refused', 'spec_has_no_file_list', 'b1');
        await fact(accountId, itemId, 'stopped', 'respec_list_unreadable', 'respec:1');
        expect(await noticeNow(accountId, userId, itemId), stage).toEqual({ kind: 'respec_failed', reason: COPY.respecListUnreadable });
        await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'spec', $3, 'system', '{"acceptance_files":["src/**"]}'::jsonb)`, [accountId, itemId, createHash('sha256').update('spec').digest('hex')]);
        expect(await noticeNow(accountId, userId, itemId), stage).not.toMatchObject({ kind: 'respec_failed' });
      }
    });

    it('SPEC-REFUSED-SILENT: a first Spec whose list could not be read shows a spec_refused notice at Discussing (the fixed code, not a sentence), and not at another stage', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const { itemId } = await seedItem(accountId, { stage: 'discussing' });
      await seedPreFix(accountId, itemId);
      expect(await noticeNow(accountId, userId, itemId)).toBeNull();
      await fact(accountId, itemId, 'stopped', 'spec_list_unreadable', 'spec:1');
      expect(await noticeNow(accountId, userId, itemId)).toEqual({ kind: 'spec_refused', reason: 'spec_list_unreadable' });
      const other = await seedItem(accountId, { stage: 'spec_ready' });
      await seedPreFix(accountId, other.itemId);
      await fact(accountId, other.itemId, 'stopped', 'spec_list_unreadable', 'spec:2');
      expect(await noticeNow(accountId, userId, other.itemId)).toBeNull();
    });

    it('the exact words are the ones the issue gave', () => {
      expect(COPY.specHasNoFileList).toBe("This Spec has no file list, so the platform cannot check the agent's changes and will not open a pull request. Re-spec to have the project manager add the list (the Spec's text stays the same), then Build again.");
      expect(COPY.respecListUnreadable).toBe("The project manager's file list for this Spec could not be read, so nothing was changed. Re-spec to try again.");
    });
  });

});

describe('readOutcomeCodes', () => {
  it('keeps only plain codes, at most ten reasons, and reads outcome or advance', () => {
    expect(readOutcomeCodes({ outcome: 'merged' })).toEqual({ result: 'merged', reasons: [] });
    expect(readOutcomeCodes({ advance: 'started' })).toEqual({ result: 'started', reasons: [] });
    expect(readOutcomeCodes({ outcome: 'Free Text!', reasons: ['ok_code', 5, 'Bad Code', null, 'x'.repeat(80)] })).toEqual({ result: null, reasons: ['ok_code'] });
    expect(readOutcomeCodes({ reasons: Array.from({ length: 30 }, (_, i) => `code_${i}`) }).reasons).toHaveLength(ACTIVITY_LIMITS.maxReasons);
    for (const bad of [null, undefined, 'merged', 7, ['merged']]) expect(readOutcomeCodes(bad)).toEqual({ result: null, reasons: [] });
  });
});

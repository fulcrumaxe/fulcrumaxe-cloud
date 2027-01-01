import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { plannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { createRecordingRunActionSignal } from '@fx/core/src/runActions/index.js';
import { runActionDeps } from '../src/routes/run-actions.js';
import { subItemApprovalDeps } from '../src/routes/subItemApprovals.js';
import { approveSubItem } from '@fx/core/src/decisions/approveSubItem.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { DEPS_CAUSE_WORDS } from '@fx/core/src/runActions/depsCause.js';
import { reviewerNoVerdictSentence } from '@fx/core/src/work-items/activity.js';
import { listStalledItems, MAIN_MOVED_SENTENCE, PRIVATE_BEHIND_SENTENCE, STACKED_PARENT_BEHIND_SENTENCE, STACKED_WAITS_SENTENCE } from '@fx/core/src/work-items/stalled.js';
import { PERSON_MERGES_REASONS } from '@fx/core/src/work-items/mergeReadiness.js';
import { listReadyToMerge } from '@fx/core/src/work-items/readyToMerge.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';

/**
 * R6: GET /api/v1/stalled-items through the real `handleApiRequest` against real Postgres (RLS, membership). Each account is its own, so this file shares
 * nothing with another test file. The list is derived: facts are written the way the stage driver writes them, and nothing here stores "this item is
 * stalled". The cases are the live ones from cloud#673 (2026-10-25) and every reason an item must NOT be listed.
 */
interface Identity {
  accountId: string;
  userId: string;
}
interface Item {
  work_item_id: string;
  title: string | null;
  stage: string;
  code: string;
  why: string;
  action_label: string | null;
  can_act: boolean;
  since: string;
}
interface Body {
  items: Item[];
  not_shown: number;
}
const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/v1/listStalledItems/200-ok.json', import.meta.url), 'utf8')) as Body;
const TERMINAL = ['succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'];

describe('R6: stalled items list', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });

  const call = async (who: Identity): Promise<Response> =>
    handleApiRequest(new Request('http://localhost/api/v1/stalled-items', { method: 'GET', headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` }) }), appUserPool, platformOpsPool, ROUTES);
  const read = async (who: Identity): Promise<Body> => (await (await call(who)).json()) as Body;

  async function fixture(role: 'member' | 'admin' = 'admin') {
    const refs: SeedRefs = await seedAccount(admin, randomUUID());
    // The seed's own item has a running run; it is ended so only the items made below matter.
    await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE account_id = $1`, [refs.accountId]);
    await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [refs.workItemId]);
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [refs.accountId, userId, role]);
    return { refs, who: { accountId: refs.accountId, userId } };
  }
  async function item(refs: SeedRefs, stage: string, title = 'Use the shared pushing-roles list', opts: { provenance?: string; ghNumber?: number | null; spec?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    const gh = opts.ghNumber === undefined ? Math.floor(Math.random() * 1e6) + 1 : opts.ghNumber;
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, title, stage, gh_number) VALUES ($1, $2, $3, 'small', $4, $5, $6, $7)`, [id, refs.accountId, refs.repoId, opts.provenance ?? 'internal', title, stage, gh]);
    // The stage driver's table needs a discussion and a published Spec before it advances an item: without them the card offers no top button.
    if (opts.spec !== false) {
      const discussion = randomUUID();
      await admin.query(
        `INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, 'small', 'A discussion', $4, 'internal', 'system')`,
        [discussion, refs.accountId, Math.floor(Math.random() * 1e9), id],
      );
      await admin.query(`UPDATE work_items SET discussion_id = $1 WHERE id = $2`, [discussion, id]);
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', $3, 'system')`, [refs.accountId, id, createHash('sha256').update('spec').digest('hex')]);
    }
    return id;
  }
  // The table stamps created_at with the database clock on insert whatever the row says; the facts are aged afterwards, as the other suites do.
  async function fact(refs: SeedRefs, workItemId: string, kind: string, over: { code?: string | null; reasons?: string[]; pr?: number; ageMinutes?: number; stage?: string; attempt?: number } = {}): Promise<void> {
    const key = randomUUID();
    await admin.query(
      `INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, pr_number, stage, attempt, dedupe_key) VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9)`,
      [refs.accountId, workItemId, kind, over.code ?? null, over.reasons ?? [], over.pr ?? null, over.stage ?? null, over.attempt ?? null, key],
    );
    await admin.query(`UPDATE work_item_driver_events SET created_at = now() - make_interval(mins => $2::int) WHERE work_item_id = $1 AND dedupe_key = $3`, [workItemId, over.ageMinutes ?? 5, key]);
  }
  async function run(refs: SeedRefs, workItemId: string, status: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'local', $4)`, [id, refs.accountId, workItemId, status]);
    return id;
  }

  it('is empty when nothing stopped', async () => {
    const f = await fixture();
    await item(f.refs, 'pr_opened'); // no fact and no silence: a workflow is plausibly in flight
    expect(await read(f.who)).toEqual({ items: [], not_shown: 0 });
  });

  it('cloud#673, the review that stopped: a reviewer refused for the runner daily limit leaves the item listed with the Approve and review button, in the contract shape', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'pr_opened', 'Use the shared pushing-roles list');
    await fact(f.refs, id, 'review_started', { ageMinutes: 70 });
    await fact(f.refs, id, 'stopped', { code: 'not_started_runner_daily_limit', pr: 675, ageMinutes: 60 });
    const res = await call(f.who);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.items).toHaveLength(1);
    const row = body.items[0]!;
    expect(row).toMatchObject({ work_item_id: id, title: 'Use the shared pushing-roles list', stage: 'pr_opened', code: 'stopped', action_label: 'Approve and review', can_act: true });
    expect(row.why).toContain('daily limit');
    expect(Object.keys(row).sort()).toEqual(Object.keys(FIXTURE.items[0]!).sort());
    expect(Object.keys(body).sort()).toEqual(Object.keys(FIXTURE).sort());
    expect(Number.isNaN(Date.parse(row.since))).toBe(false);
  });

  it('cloud#673, the review that ended with no follow-on: a gate answer "ready" with a draft, red-or-pending checks and no public copy is listed with Check the merge, and is NOT a merge-ready row', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'review_passed');
    await fact(f.refs, id, 'merge_gate', { code: 'ready_human_merges', reasons: ['pr_draft', 'local_reviews_passed_advisory', 'local_review_not_enabled', 'ci_not_green', 'public_pr_not_open'], pr: 675 });
    const stalled = await read(f.who);
    expect(stalled.items).toHaveLength(1);
    expect(stalled.items[0]).toMatchObject({ work_item_id: id, stage: 'review_passed', code: 'gate_not_ready', action_label: 'Check the merge', can_act: true });
    const merge = await (await handleApiRequest(new Request('http://localhost/api/v1/merge-ready', { method: 'GET', headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(f.who)}` }) }), appUserPool, platformOpsPool, ROUTES)).json();
    expect(merge).toEqual({ items: [], not_shown: 0 });
  });

  it('a gate answer that is really ready is a merge-ready row and not a stalled one', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'review_passed');
    await fact(f.refs, id, 'merge_gate', { code: 'ready_human_merges', reasons: ['local_review_not_enabled'], pr: 675 });
    expect(await read(f.who)).toEqual({ items: [], not_shown: 0 });
  });

  it('a ready-for-a-person gate answer that is hours old is a merge-ready row only, never also a stalled one', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'review_passed');
    await admin.query(`UPDATE work_items SET updated_at = now() - interval '5 hours' WHERE id = $1`, [id]);
    await fact(f.refs, id, 'merge_gate', { code: 'ready_human_merges', reasons: ['local_review_not_enabled'], pr: 675, ageMinutes: 300 });
    expect(await read(f.who)).toEqual({ items: [], not_shown: 0 });
    const delegated = await item(f.refs, 'review_passed');
    await admin.query(`UPDATE work_items SET updated_at = now() - interval '5 hours' WHERE id = $1`, [delegated]);
    await fact(f.refs, delegated, 'merge_gate', { code: 'merge_delegated', pr: 676, ageMinutes: 60 });
    expect(await read(f.who)).toEqual({ items: [], not_shown: 0 });
  });

  // The facts that stand before the gate's reasons: what the merge check did (read from its own result type), what the queue and the repository hold write, and the
  // queue wait itself. Each is a wait only as long as its worker needs; after that a row, and never one in the merge-ready list too.
  it('every merge fact written before the gate answers again leaves an old item in the stalled list, and a young one in neither', async () => {
    const source = readFileSync(new URL('../../pipeline/src/build/mergeGate.ts', import.meta.url), 'utf8');
    const result = source.slice(source.indexOf('export type MergeGateResult'), source.indexOf('export type GatedRole'));
    const outcomes = [...result.matchAll(/outcome: "([a-z_]+)"/g)].map((m) => m[1]!).filter((o) => o !== 'ready_human_merges');
    expect(outcomes.sort()).toEqual(['head_moved', 'merge_delegated', 'merge_enqueued', 'merged', 'pr_not_open']);
    const codes = [...outcomes, 'merge_hold_expired', 'ordered_resource_waiting', 'ordered_resource_unknown'];
    const f = await fixture();
    async function seed(code: string, minutes: number, queued: boolean): Promise<string> {
      const id = await item(f.refs, 'review_passed', `${code} ${queued ? 'queued' : ''} ${minutes}`);
      await admin.query(`UPDATE work_items SET updated_at = now() - make_interval(mins => $2::int) WHERE id = $1`, [id, minutes]);
      // The gate's own answer first, then the enqueue, then what came later: the order the gate and the hold write them in.
      await fact(f.refs, id, 'merge_gate', { code: queued ? 'merge_enqueued' : code, pr: 800, ageMinutes: minutes });
      if (queued) {
        await fact(f.refs, id, 'merge_enqueued', { code: 'queue', pr: 800, ageMinutes: minutes });
        await admin.query(`UPDATE work_item_driver_events SET head_sha = $2 WHERE work_item_id = $1 AND kind = 'merge_enqueued'`, [id, 'a'.repeat(40)]);
        if (code !== 'merge_enqueued') await fact(f.refs, id, 'merge_gate', { code, pr: 800, ageMinutes: minutes });
      }
      return id;
    }
    const old = new Map<string, string>();
    const young = new Map<string, string>();
    for (const code of codes) {
      old.set(code, await seed(code, 8 * 24 * 60, code === 'merge_enqueued'));
      if (code !== 'merge_hold_expired') young.set(code, await seed(code, 30, code === 'merge_enqueued'));
    }
    // The state an automatic merge can be left in: queued, then the 24-hour hold ended.
    old.set('queued, hold ended', await seed('merge_hold_expired', 25 * 60, true));
    const rows = (await read(f.who)).items;
    const stalled = new Map(rows.map((i) => [i.work_item_id, i]));
    const ready = new Set((await listReadyToMerge({ pool: appUserPool, principal: f.who }, { limit: 500 })).items.map((i) => i.workItemId));
    expect([...old].filter(([, id]) => !stalled.has(id) || ready.has(id)).map(([name]) => name)).toEqual([]);
    expect([...young].filter(([, id]) => stalled.has(id) || ready.has(id)).map(([name]) => name)).toEqual([]);
    const row = (name: string) => stalled.get(old.get(name)!)!;
    expect(row('queued, hold ended').why).toMatch(/stopped holding them after 24 hours.*Press Check the merge/);
    expect(row('queued, hold ended').action_label).toBe('Check the merge');
    expect(row('merge_enqueued').why).toMatch(/more than 24 hours ago.*Press Check the merge/);
    for (const name of ['pr_not_open', 'merged', 'ordered_resource_waiting', 'ordered_resource_unknown']) expect(row(name).action_label, name).toBeNull();
  });

  // The app asks the merge check again by itself for seven days at most, so an older item must still be in front of a person. The reasons are read from the gate's
  // own list, so that a new one with a row in neither list turns this red.
  it('every answer the merge check can give leaves an item older than seven days in the stalled list or the merge-ready list, and never in both', async () => {
    const source = readFileSync(new URL('../../pipeline/src/build/mergeGate.ts', import.meta.url), 'utf8');
    const union = source.slice(source.indexOf('export type MergeBlockReason'));
    const named: string[] = [];
    for (const line of union.split('\n').slice(1)) {
      const member = /^\s*\|\s*["']([a-z0-9_]+)["']/.exec(line);
      if (member) named.push(member[1]!);
      if (line.trimEnd().endsWith(';') && !/^\s*(\/\/|\/?\*)/.test(line)) break;
    }
    expect(named.length).toBeGreaterThan(30);
    const answers = [...new Set([...named, ...PERSON_MERGES_REASONS, 'stacked_on_pr_12', ''])];
    const f = await fixture();
    const ids = new Map<string, string>();
    for (const [n, reason] of answers.entries()) {
      const id = await item(f.refs, 'review_passed', `answer ${reason}`);
      await admin.query(`UPDATE work_items SET updated_at = now() - interval '8 days' WHERE id = $1`, [id]);
      await fact(f.refs, id, 'merge_gate', { code: 'ready_human_merges', reasons: reason === '' ? [] : [reason], pr: 700 + n, ageMinutes: 8 * 24 * 60 });
      ids.set(reason, id);
    }
    const rows = (await read(f.who)).items;
    // No row this old promises a further ask. A label coming off is asked about at any age, and its words already say what to press if not.
    expect(rows.filter((i) => /asks again|not asked again|tries again by itself|goes on by itself(?!; if it doesn't, press)/.test(i.why)).map((i) => i.why)).toEqual([]);
    const stalled = new Set(rows.map((i) => i.work_item_id));
    const ready = new Set((await listReadyToMerge({ pool: appUserPool, principal: f.who }, { limit: 500 })).items.map((i) => i.workItemId));
    const found = answers.map((reason) => [reason, [stalled.has(ids.get(reason)!) ? 'stalled' : '', ready.has(ids.get(reason)!) ? 'merge-ready' : ''].filter(Boolean).join('+')] as const);
    expect(found.filter(([, where]) => where !== 'stalled' && where !== 'merge-ready')).toEqual([]);
    expect([...new Set(found.map(([, where]) => where))].sort()).toEqual(['merge-ready', 'stalled']);
  });

  it('the earlier "Needs a person" after a failed fix round is listed with Build again', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'needs_human');
    await fact(f.refs, id, 'stopped', { code: 'build_run_failed' });
    const body = await read(f.who);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ work_item_id: id, stage: 'needs_human', code: 'stopped', action_label: 'Build again', can_act: true });
  });

  it('D#6 REPUBLISH-TRANSIENT-RETRY: Needs a person reached from a pull request stage has no Build again press (the open pull request stops the rebuild); one reached from the build still has it', async () => {
    const f = await fixture();
    const fromPr = await item(f.refs, 'needs_human', 'Came from review');
    const fromBuild = await item(f.refs, 'needs_human', 'Came from the build');
    for (const [id, from] of [[fromPr, 'pr_opened'], [fromBuild, 'in_progress']] as const) {
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, $3, 'needs_human', now(), 'control_plane', 'x')`, [f.refs.accountId, id, from]);
      await fact(f.refs, id, 'escalated', { code: 'base_sync_unavailable' });
    }
    const byId = new Map((await read(f.who)).items.map((i) => [i.work_item_id, i]));
    expect(byId.get(fromPr)).toMatchObject({ stage: 'needs_human', action_label: null, can_act: false });
    expect(byId.get(fromBuild)).toMatchObject({ stage: 'needs_human', action_label: 'Build again', can_act: true });
  });

  it.each(Object.keys(DEPS_CAUSE_WORDS))('a review hold for the fixed cause %s: the row says what the card says and offers no button', async (cause) => {
    const f = await fixture();
    const id = await item(f.refs, 'needs_human');
    const reasons = ['code_reviewer', cause, 'acceptance_tester', cause];
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'needs_human', now() - interval '10 minutes', 'control_plane', 'x')`, [f.refs.accountId, id]);
    await fact(f.refs, id, 'escalated', { code: 'reviewer_no_verdict', reasons, ageMinutes: 0 });
    const row = (await read(f.who)).items[0]!;
    expect(row).toMatchObject({ work_item_id: id, why: reviewerNoVerdictSentence(reasons), action_label: null, can_act: false });
    expect(row.why).not.toMatch(/kept ending|Continue the review/);
  });

  it("the row names the package server the reviewer's run recorded, and a press is refused with the same sentence", async () => {
    const f = await fixture();
    const id = await item(f.refs, 'needs_human');
    const reasons = ['code_reviewer', 'deps_other_server'];
    const reviewer = await run(f.refs, id, 'failed');
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.stage', '{"stage":"deps_other_server","host":"npm.corp.example"}')`, [f.refs.accountId, reviewer]);
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'needs_human', now() - interval '10 minutes', 'control_plane', 'x')`, [f.refs.accountId, id]);
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key, run_id) VALUES ($1, $2, 'escalated', 'reviewer_no_verdict', $3::text[], 'host', $4)`, [f.refs.accountId, id, reasons, reviewer]);
    const row = (await read(f.who)).items[0]!;
    expect(row).toMatchObject({ work_item_id: id, why: reviewerNoVerdictSentence(reasons, undefined, { host: 'npm.corp.example' }), action_label: null });
    expect(row.why).toContain('come from npm.corp.example, a server');
  });

  it('after a new commit the row for a fixed cause offers Continue the review again', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'needs_human');
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'needs_human', now() - interval '10 minutes', 'control_plane', 'x')`, [f.refs.accountId, id]);
    await fact(f.refs, id, 'escalated', { code: 'reviewer_no_verdict', reasons: ['code_reviewer', 'deps_lockfile_missing'], ageMinutes: 0 });
    await fact(f.refs, id, 'pr_head_pushed', { code: 'synchronize', ageMinutes: 0 });
    expect((await read(f.who)).items[0]).toMatchObject({ work_item_id: id, action_label: 'Continue the review', can_act: true });
  });

  it('a normal review hold keeps its sentence and the Continue the review button', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'needs_human');
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'needs_human', now() - interval '10 minutes', 'control_plane', 'x')`, [f.refs.accountId, id]);
    // Dated after the move to Needs a person, as the real escalation is: only then is it a hold.
    await fact(f.refs, id, 'escalated', { code: 'reviewer_no_verdict', reasons: ['code_reviewer', 'resource_limit'], ageMinutes: 0 });
    expect((await read(f.who)).items[0]).toMatchObject({ why: 'A reviewer kept ending without a verdict.', action_label: 'Continue the review', can_act: true });
  });

  it('a build the worker refused at Spec ready is listed with the build button', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'spec_ready');
    await fact(f.refs, id, 'build_refused', { code: 'no_model' });
    const body = await read(f.who);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ work_item_id: id, code: 'refused', action_label: 'Approve the Spec and build' });
  });

  it.each(['gate_ask_held', 'setup_restart_held', 'sibling_ask_held', 'take_back_asked'])('%s as the newest fact does not hide the stop before it', async (code) => {
    const f = await fixture();
    const id = await item(f.refs, 'pr_opened');
    await fact(f.refs, id, 'stopped', { code: 'not_started_runner_daily_limit', ageMinutes: 10 });
    const before = (await read(f.who)).items.map((i) => [i.work_item_id, i.code]);
    expect(before).toHaveLength(1);
    await fact(f.refs, id, 'platform_check', { code, ageMinutes: 1 });
    expect((await read(f.who)).items.map((i) => [i.work_item_id, i.code])).toEqual(before);
  });

  it('a wait nobody refreshes any more is listed; a fresh one is not', async () => {
    const f = await fixture();
    const stale = await item(f.refs, 'spec_ready');
    await fact(f.refs, stale, 'stage_waiting', { code: 'waiting_for_build_slot_repo', stage: 'build', attempt: 1, ageMinutes: 45 });
    const fresh = await item(f.refs, 'spec_ready');
    await fact(f.refs, fresh, 'stage_waiting', { code: 'waiting_for_build_slot_repo', stage: 'build', attempt: 1, ageMinutes: 1 });
    expect((await read(f.who)).items.map((i) => i.work_item_id)).toEqual([stale]);
  });

  it('silence for longer than the longest silent wait lists an item that should be moving; less does not', async () => {
    const f = await fixture();
    const quiet = await item(f.refs, 'pr_opened');
    await admin.query(`UPDATE work_items SET updated_at = now() - interval '4 hours' WHERE id = $1`, [quiet]);
    await fact(f.refs, quiet, 'review_started', { ageMinutes: 240 });
    const recent = await item(f.refs, 'pr_opened');
    await fact(f.refs, recent, 'review_started', { ageMinutes: 30 });
    const body = await read(f.who);
    expect(body.items.map((i) => [i.work_item_id, i.code])).toEqual([[quiet, 'silent']]);
  });

  it.each(['pending', 'running', 'paused'])('an item with a %s run is not listed', async (status) => {
    const f = await fixture();
    const id = await item(f.refs, 'pr_opened');
    await fact(f.refs, id, 'stopped', { code: 'not_started_runner_daily_limit' });
    await run(f.refs, id, status);
    expect((await read(f.who)).items).toEqual([]);
  });

  it('an item whose runs have all ended is still listed', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'pr_opened');
    for (const s of TERMINAL) await run(f.refs, id, s);
    await fact(f.refs, id, 'stopped', { code: 'not_started_runner_daily_limit' });
    expect((await read(f.who)).items.map((i) => i.work_item_id)).toEqual([id]);
  });

  it('an open question, a request in flight and a halt each take the item off the list', async () => {
    const f = await fixture();
    const asked = await item(f.refs, 'in_progress');
    await fact(f.refs, asked, 'stopped', { code: 'waiting_on_answer' });
    const askRun = await run(f.refs, asked, 'succeeded');
    await admin.query(
      `INSERT INTO decision_asks (account_id, repo_id, work_item_id, run_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, $3, $4, 'test_strategy_choice', $5::jsonb, 'keep', 'why', '[]'::jsonb, now() + interval '1 day', 'stop_and_flag')`,
      [f.refs.accountId, f.refs.repoId, asked, askRun, JSON.stringify([{ id: 'keep', label: 'Keep' }, { id: 'split', label: 'Split' }])],
    );
    const requested = await item(f.refs, 'pr_opened');
    await fact(f.refs, requested, 'stopped', { code: 'not_started_runner_daily_limit' });
    await admin.query(
      `INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, idempotency_key, request_hash)
       VALUES ($1, 'advance_work_item', $2, $3, 'session', $4, $5)`,
      [f.refs.accountId, requested, f.who.userId, randomUUID(), 'h'.repeat(8)],
    );
    const halted = await item(f.refs, 'pr_opened');
    await fact(f.refs, halted, 'stopped', { code: 'not_started_runner_daily_limit' });
    await admin.query(`UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = halt_epoch + 1 WHERE id = $1`, [halted, randomUUID()]);
    expect((await read(f.who)).items).toEqual([]);
    // The request is performed: the item is the person's next press away again.
    await admin.query(`UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE account_id = $1 AND target_id = $2`, [f.refs.accountId, requested]);
    expect((await read(f.who)).items.map((i) => i.work_item_id)).toEqual([requested]);
  });

  it('an item that moved on leaves by itself: the pull request merged, or a later fact shows the workflow running again', async () => {
    const f = await fixture();
    const id = await item(f.refs, 'pr_opened');
    await fact(f.refs, id, 'stopped', { code: 'not_started_runner_daily_limit', ageMinutes: 10 });
    expect((await read(f.who)).items).toHaveLength(1);
    await fact(f.refs, id, 'review_started', { ageMinutes: 1 });
    expect((await read(f.who)).items).toEqual([]);
    await fact(f.refs, id, 'stopped', { code: 'review_key_missing', ageMinutes: 0 });
    expect((await read(f.who)).items).toHaveLength(1);
    await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [id]);
    expect((await read(f.who)).items).toEqual([]);
  });

  it('an external item or one with no issue behind it is not listed: the approve route would refuse it', async () => {
    const f = await fixture();
    const external = await item(f.refs, 'pr_opened', 'x', { provenance: 'external' });
    await fact(f.refs, external, 'stopped', { code: 'review_key_missing' });
    const noIssue = await item(f.refs, 'pr_opened', 'y', { ghNumber: null });
    await fact(f.refs, noIssue, 'stopped', { code: 'review_key_missing' });
    expect((await read(f.who)).items).toEqual([]);
  });

  it('a member sees the row but with no button; a stage that cannot advance (no Spec to build from) has none either', async () => {
    const f = await fixture('member');
    const id = await item(f.refs, 'pr_opened');
    await fact(f.refs, id, 'stopped', { code: 'review_key_missing' });
    const noSpec = await item(f.refs, 'needs_human', 'No Spec', { spec: false });
    await fact(f.refs, noSpec, 'escalated', { code: 'max_fix_rounds' });
    const body = await read(f.who);
    expect(body.items.map((i) => i.work_item_id).sort()).toEqual([id, noSpec].sort());
    expect(body.items.every((i) => i.can_act === false)).toBe(true);
    const admins = await fixture('admin');
    const own = await item(admins.refs, 'needs_human', 'No Spec', { spec: false });
    await fact(admins.refs, own, 'escalated', { code: 'max_fix_rounds' });
    const row = (await read(admins.who)).items[0]!;
    expect(row).toMatchObject({ work_item_id: own, action_label: null, can_act: false });
  });

  it('one account never sees another account\'s items', async () => {
    const a = await fixture();
    const b = await fixture();
    const id = await item(a.refs, 'pr_opened');
    await fact(a.refs, id, 'stopped', { code: 'review_key_missing' });
    expect((await read(b.who)).items).toEqual([]);
    expect((await read(a.who)).items).toHaveLength(1);
  });

  describe('the app\'s job for an item failed', () => {
    const PRESSED = (button: string) => `The app's job for this item failed, so nothing is running. Press ${button} to try again.`;
    const CLOSE = "The app's job for this item failed, so nothing is running. You can close the item.";
    /** An item with no Spec and, unless a kind is given, no discussion. */
    async function early(refs: SeedRefs, stage: string, opts: { kind?: string; spec?: boolean; ghNumber?: number | null } = {}): Promise<string> {
      const id = await item(refs, stage, 'Add a dark mode', { spec: opts.spec === true, ...(opts.ghNumber === undefined ? {} : { ghNumber: opts.ghNumber }) });
      if (opts.kind !== undefined) {
        const discussion = randomUUID();
        await admin.query(`INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, $4, 'A discussion', $5, 'internal', 'system')`, [discussion, refs.accountId, Math.floor(Math.random() * 1e9), opts.kind, id]);
        await admin.query(`UPDATE work_items SET discussion_id = $2 WHERE id = $1`, [id, discussion]);
      }
      return id;
    }
    const failed = (refs: SeedRefs, id: string, ageMinutes = 1) => fact(refs, id, 'stopped', { code: 'job_failed', ageMinutes });

    it('is listed at Triaged, Discussing and Spec ready, with the button that starts it again', async () => {
      const f = await fixture();
      const triaged = await early(f.refs, 'triaged');
      const discussing = await early(f.refs, 'discussing', { kind: 'feature' });
      const ready = await item(f.refs, 'spec_ready');
      for (const id of [triaged, discussing, ready]) await failed(f.refs, id);
      const rows = new Map((await read(f.who)).items.map((i) => [i.work_item_id, i]));
      expect(rows.get(triaged)).toMatchObject({ stage: 'triaged', code: 'stopped', action_label: 'Approve and start', why: PRESSED('Approve and start') });
      expect(rows.get(discussing)).toMatchObject({ stage: 'discussing', action_label: 'Try the Spec again', why: PRESSED('Try the Spec again') });
      expect(rows.get(ready)).toMatchObject({ stage: 'spec_ready', action_label: 'Approve the Spec and build', why: PRESSED('Approve the Spec and build') });
      expect(rows.size).toBe(3);
    });

    it('an item with no issue number is listed without a button, and is told only that it can be closed', async () => {
      const f = await fixture();
      const ids = [await early(f.refs, 'triaged', { ghNumber: null }), await early(f.refs, 'discussing', { ghNumber: null, kind: 'feature' }), await early(f.refs, 'spec_ready', { ghNumber: null, spec: true, kind: 'feature' })];
      for (const id of ids) await failed(f.refs, id);
      const rows = (await read(f.who)).items;
      expect(rows.map((r) => r.work_item_id).sort()).toEqual([...ids].sort());
      expect(rows.map((r) => [r.action_label, r.why])).toEqual(ids.map(() => [null, CLOSE]));
    });

    it('any other fact at those early stages still lists nothing', async () => {
      const f = await fixture();
      for (const stage of ['triaged', 'discussing']) await fact(f.refs, await early(f.refs, stage), 'stopped', { code: 'project_not_specified' });
      await early(f.refs, 'triaged');
      expect((await read(f.who)).items).toEqual([]);
    });

    it('a job that keeps failing after a recorded wait shows at once from its third failure; before that the sweeps may still start it', async () => {
      const f = await fixture();
      const [twice, thrice] = [await item(f.refs, 'spec_ready'), await item(f.refs, 'spec_ready')];
      for (const [id, times] of [[twice, 2], [thrice, 3]] as const) {
        await fact(f.refs, id, 'stage_waiting', { stage: 'build', code: 'account_budget_reached', attempt: 0, ageMinutes: 60 });
        for (let i = 0; i < times; i += 1) await failed(f.refs, id);
      }
      // An item the dial starts from its approved Spec is the dial's in the same way, with no wait recorded.
      const dialled = await item(f.refs, 'spec_ready');
      await fact(f.refs, dialled, 'spec_build_by_dial', { code: 'dial_act', ageMinutes: 60 });
      await failed(f.refs, dialled);
      expect((await read(f.who)).items.map((i) => i.work_item_id)).toEqual([thrice]);
    });

    it('a start or a run after the failure ends the row; one from before it does not', async () => {
      const f = await fixture();
      const press = (id: string, minutesAgo: number) => admin.query(
        `INSERT INTO run_action_requests (account_id, kind, target_id, state, principal_kind, requested_by, request_hash, created_at, finished_at) VALUES ($1, 'advance_work_item', $2, 'done', 'session', $3, 'x', now() - make_interval(mins => $4::int), now())`,
        [f.refs.accountId, id, f.who.userId, minutesAgo]);
      const [before, pressed, ran] = [await early(f.refs, 'triaged'), await early(f.refs, 'triaged'), await early(f.refs, 'triaged')];
      await press(before, 30);
      for (const id of [before, pressed, ran]) await failed(f.refs, id, 10);
      await press(pressed, 1);
      await run(f.refs, ran, 'succeeded');
      expect((await read(f.who)).items.map((i) => i.work_item_id)).toEqual([before]);
    });

    it('the card says the same sentence as the row, in place of an older notice, until someone starts it again', async () => {
      const f = await fixture();
      const id = await early(f.refs, 'triaged');
      const card = async () => ((await (await handleApiRequest(new Request(`http://localhost/api/v1/work-items/${id}/activity`, { headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(f.who)}` }) }), appUserPool, platformOpsPool, ROUTES)).json()) as { notice: unknown }).notice;
      await fact(f.refs, id, 'stopped', { code: 'project_not_specified', ageMinutes: 30 });
      expect(await card()).not.toEqual({ kind: 'job_failed', reason: PRESSED('Approve and start') });
      await failed(f.refs, id);
      expect(await card()).toEqual({ kind: 'job_failed', reason: PRESSED('Approve and start') });
      await run(f.refs, id, 'succeeded');
      expect(await card()).not.toMatchObject({ kind: 'job_failed' });
    });

    it('a failed re-spec offers no button that would build from the old Spec, and says which press tries it again', async () => {
      const f = await fixture();
      const id = await item(f.refs, 'spec_ready');
      await fact(f.refs, id, 'stopped', { code: 'job_failed_respec', ageMinutes: 1 });
      expect((await read(f.who)).items).toMatchObject([{ work_item_id: id, action_label: null, why: "The app's job to write the Spec again failed, so nothing is running. Open its card and press Re-spec to try again." }]);
    });

    it('a member, who may not start work, is not told to press a button', async () => {
      const f = await fixture('member');
      const ids = [await early(f.refs, 'triaged'), await item(f.refs, 'spec_ready'), await item(f.refs, 'spec_ready')];
      await failed(f.refs, ids[0]!);
      await failed(f.refs, ids[1]!);
      await fact(f.refs, ids[2]!, 'stopped', { code: 'job_failed_respec', ageMinutes: 1 });
      const why = new Map((await read(f.who)).items.map((i) => [i.work_item_id, i.why]));
      const asks = "The app's job for this item failed, so nothing is running. An owner or admin can start it again.";
      expect([why.get(ids[0]!), why.get(ids[1]!)]).toEqual([asks, asks]);
      expect(why.get(ids[2]!)).toBe("The app's job to write the Spec again failed, so nothing is running. An owner or admin can start it again.");
    });

    it('an item waiting in the merge queue is not said to have nothing running', async () => {
      const f = await fixture();
      const id = await item(f.refs, 'review_passed');
      for (const [kind, code, minutes] of [['merge_gate', 'ready_to_merge', 3], ['merge_enqueued', null, 2]] as const) {
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key, created_at) VALUES ($1, $2, $3, $4, $5, 12, $6, now() - make_interval(mins => $7::int))`, [f.refs.accountId, id, kind, code, 'a'.repeat(40), randomUUID(), minutes]);
      }
      await failed(f.refs, id);
      expect((await read(f.who)).items).toEqual([]);
    });

    it('an item with a recorded wait has no row while the sweep may still start it, and has one after that', async () => {
      const f = await fixture();
      const fresh = await item(f.refs, 'spec_ready');
      const old = await item(f.refs, 'spec_ready');
      for (const id of [fresh, old]) await fact(f.refs, id, 'stage_waiting', { code: 'account_budget_reached', stage: 'build', attempt: 0, ageMinutes: 90 });
      await failed(f.refs, fresh, 5);
      await failed(f.refs, old, 40);
      expect((await read(f.who)).items.map((i) => i.work_item_id)).toEqual([old]);
    });

    describe('a part of a split item', () => {
      // A part's Approve is the approval a click on the parent's card makes, which needs the receipt role.
      const RECEIPT = 'fx_stalled_part_approve_test';
      let receiptPool: Pool;
      beforeAll(async () => {
        await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RECEIPT}') THEN CREATE ROLE ${RECEIPT} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
        await admin.query(`GRANT app_user, receipt_writer_invoker TO ${RECEIPT}`);
        const url = new URL(process.env.API_DATABASE_URL_APP_USER!);
        url.username = RECEIPT;
        receiptPool = createPool(url.toString());
        runActionDeps.getRunActionSignal = () => createRecordingRunActionSignal();
        subItemApprovalDeps.getApprover = async () => (input) =>
          approveSubItem({ pool: receiptPool, principal: input.principal, child: { buildSupported: true, room: async () => ({ fits: true, remainingUsd: 100, priceUsd: 1 }) } }, { workItemId: input.workItemId, key: input.key, pressed: true });
      });
      afterAll(async () => {
        runActionDeps.getRunActionSignal = () => null;
        subItemApprovalDeps.getApprover = async () => null;
        await receiptPool.end();
      });
      async function split() {
        const f = await plannedFixture(admin, appUserPool, { envelopeUsd: 20, dial: 'ask' });
        await admin.query(`UPDATE work_items SET stage = 'spec_ready', gh_number = 7 WHERE id = $1`, [f.parent]);
        await admin.query(`UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1`, [f.t.repoId]);
        await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE account_id = $1`, [f.t.accountId]);
        const refs = { accountId: f.t.accountId, repoId: f.t.repoId } as SeedRefs;
        const who = { accountId: f.t.accountId, userId: f.t.userId };
        const quiet = (id: string, stage: string, minutes = 200) => admin.query(`UPDATE work_items SET stage = $2, updated_at = now() - make_interval(mins => $3::int) WHERE id = $1`, [id, stage, minutes]);
        const rows = async () => (await read(who)).items.filter((i) => Object.values(f.kids).includes(i.work_item_id));
        const press = async (id: string) => handleApiRequest(new Request(`http://localhost/api/v1/work-items/${id}/approve`, { method: 'POST', headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` }) }), appUserPool, platformOpsPool, ROUTES);
        const targets = async () => (await admin.query<{ target_id: string }>(`SELECT target_id FROM run_action_requests WHERE account_id = $1 AND kind = 'advance_work_item'`, [f.t.accountId])).rows.map((r) => r.target_id);
        return { f, refs, who, quiet, rows, press, targets };
      }

      it('that went quiet is listed after the silence time, and its button restarts that part, not the parent', async () => {
        const s = await split();
        const api = s.f.kids.api!;
        await s.quiet(api, 'in_progress', 60);
        expect(await s.rows()).toEqual([]);
        // The row triggers on the item's own age: an old row is made again, as the clock cannot be moved.
        await s.quiet(api, 'in_progress');
        expect(await s.rows()).toMatchObject([{ work_item_id: api, stage: 'in_progress', code: 'silent', action_label: 'Check the build' }]);
        expect((await s.press(api)).status).toBe(202);
        expect(await s.targets()).toEqual([api]);
      });

      it('that rightly waits for another one has no row', async () => {
        const s = await split();
        await s.quiet(s.f.kids.ui!, 'triaged', 600);
        await s.quiet(s.f.kids.docs!, 'review_passed');
        await admin.query(`UPDATE work_items SET stack_parent_id = $2 WHERE id = $1`, [s.f.kids.docs, s.f.kids.api]);
        await fact(s.refs, s.f.kids.docs!, 'merge_gate', { code: 'ready_human_merges', reasons: ['stacked_on_open_pr', 'stacked_on_pr_12'], ageMinutes: 200 });
        expect(await s.rows()).toEqual([]);
        // The part it is built on ends and nothing asks again: now it is stuck, and is listed.
        await s.quiet(s.f.kids.api!, 'closed_unmerged');
        // (The third part, which waits for the closed one, gets #2157's own row.)
        expect((await s.rows()).map((r) => [r.work_item_id, r.stage, r.code])).toContainEqual([s.f.kids.docs, 'review_passed', 'gate_not_ready']);
      });

      it('held only for the part it is built on has no row in the half hour after that part ends, while the gate is asked again', async () => {
        const s = await split();
        const docs = s.f.kids.docs!;
        await s.quiet(docs, 'review_passed');
        await admin.query(`UPDATE work_items SET stack_parent_id = $2 WHERE id = $1`, [docs, s.f.kids.api]);
        await fact(s.refs, docs, 'merge_gate', { code: 'ready_human_merges', reasons: ['stacked_on_open_pr'], ageMinutes: 200 });
        await s.quiet(s.f.kids.api!, 'merged');
        await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now(), 'control_plane', $3)`, [s.refs.accountId, s.f.kids.api, randomUUID()]);
        const listed = async (minutesAhead: number) => (await listStalledItems({ pool: appUserPool, principal: s.who }, { limit: 100, now: new Date(Date.now() + minutesAhead * 60_000) })).items.map((i) => i.workItemId).includes(docs);
        expect([await listed(1), await listed(31)]).toEqual([false, true]);
      });

      it('that already has a run is not offered a second start from Triaged', async () => {
        const s = await split();
        await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, created_at) VALUES ($1, $2, 'executor', 'local', 'failed', now() - interval '1 hour')`, [s.refs.accountId, s.f.kids.api]);
        await failed(s.refs, s.f.kids.api!);
        expect(await s.rows()).toMatchObject([{ action_label: null, why: "The app's job for this item failed, so nothing is running. Open its card to see what can be done." }]);
      });

      it('whose job failed at Triaged has a row whose button starts that part', async () => {
        const s = await split();
        const api = s.f.kids.api!;
        await failed(s.refs, api);
        expect(await s.rows()).toMatchObject([{ work_item_id: api, stage: 'triaged', action_label: 'Approve and start', why: PRESSED('Approve and start') }]);
        expect((await s.press(api)).status).toBe(202);
        expect(await s.targets()).toEqual([api]);
        expect((await s.rows()).length).toBe(0);
      });
    });
  });

  describe('an item with no issue number, approved from a proposal (it goes by its discussion)', () => {
    async function proposed(refs: SeedRefs, stage: string, title: string): Promise<string> {
      const id = await item(refs, stage, title, { ghNumber: null });
      await admin.query(
        `INSERT INTO proposals (account_id, repo_id, dedupe_key, sources, title, provenance, owner_process, state, roadmap_position, decided_at, work_item_id)
         VALUES ($1, $2, $3, '{plan_task}', $4, 'internal', 'product', 'approved', 1, now(), $5)`,
        [refs.accountId, refs.repoId, `plan:${id}`, title, id],
      );
      return id;
    }

    it('that stopped is listed by its title, with the button its card has, and the press is accepted', async () => {
      const f = await fixture();
      const id = await proposed(f.refs, 'pr_opened', 'Say which file is too big');
      await fact(f.refs, id, 'stopped', { code: 'not_started_runner_daily_limit' });
      expect((await read(f.who)).items).toMatchObject([{ work_item_id: id, title: 'Say which file is too big', stage: 'pr_opened', action_label: 'Approve and review', can_act: true }]);
      runActionDeps.getRunActionSignal = () => createRecordingRunActionSignal();
      try {
        const pressed = await handleApiRequest(new Request(`http://localhost/api/v1/work-items/${id}/approve`, { method: 'POST', headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(f.who)}` }) }), appUserPool, platformOpsPool, ROUTES);
        expect(pressed.status).toBe(202);
      } finally {
        runActionDeps.getRunActionSignal = () => null;
      }
    });

    it('whose job failed is not told it can only be closed', async () => {
      const f = await fixture();
      const id = await proposed(f.refs, 'pr_opened', 'Say which file is too big');
      await fact(f.refs, id, 'stopped', { code: 'job_failed', ageMinutes: 90 });
      const row = (await read(f.who)).items[0]!;
      expect(row).toMatchObject({ work_item_id: id, action_label: 'Approve and review' });
      expect(row.why).toBe("The app's job for this item failed, so nothing is running. Press Approve and review to try again.");
    });
  });

  describe('a change waiting to be published after the public main moved', () => {
    const HEAD = 'a'.repeat(40);
    /** An item held at the merge check for a public pull request that is not open, with its refused push and the attempts behind it, as the publish writes them. */
    async function refused(over: { code?: string; attempts?: Array<{ outcome: string; minutesAgo: number }>; stackedOn?: string } = {}) {
      const f = await fixture();
      const id = await item(f.refs, 'review_passed', 'Publish me');
      const publicRepo = randomUUID();
      await admin.query(`UPDATE repos SET gh_owner = 'acme', gh_name = 'private' WHERE id = $1`, [f.refs.repoId]);
      await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, gh_owner, gh_name, product) SELECT $1, account_id, installation_id, 99, 'acme', 'public', product FROM repos WHERE id = $2`, [publicRepo, f.refs.repoId]);
      await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/public', ARRAY['private/**'])`, [f.refs.repoId, f.refs.accountId]);
      const built = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4::jsonb)`,
        [built, f.refs.accountId, id, JSON.stringify({ publish: { private_head: HEAD } })],
      );
      if (over.stackedOn !== undefined) {
        const parent = await item(f.refs, over.stackedOn, 'The part under it');
        await admin.query(`UPDATE work_items SET stack_parent_id = $2 WHERE id = $1`, [id, parent]);
      }
      const push = randomUUID();
      await admin.query(
        `INSERT INTO plane_pushes (id, account_id, work_item_id, repo_id, code_repo, pairing_digest, state, code) VALUES ($1, $2, $3, $4, 'acme/public', $5, 'refused', $6)`,
        [push, f.refs.accountId, id, f.refs.repoId, 'b'.repeat(64), over.code ?? 'base_diverged'],
      );
      for (const [n, a] of (over.attempts ?? [{ outcome: 'base_diverged', minutesAgo: 1 }]).entries()) {
        await admin.query(
          `INSERT INTO plane_push_attempts (account_id, plane_push_id, run_id, runtime, kind, attempt_no, outcome, created_at, finished_at)
           VALUES ($1, $2, $3, 'sandbox', 'push', $4, $5, now() - make_interval(mins => $6::int), now() - make_interval(mins => $6::int))`,
          [f.refs.accountId, push, built, n + 1, a.outcome, a.minutesAgo],
        );
      }
      await fact(f.refs, id, 'merge_gate', { code: 'ready_human_merges', reasons: ['public_pr_not_open'], ageMinutes: 1 });
      const rows = async (minutesAhead = 0) =>
        (await listStalledItems({ pool: appUserPool, principal: f.who }, { limit: 100, now: new Date(Date.now() + minutesAhead * 60_000) })).items.filter((i) => i.workItemId === id);
      return { f, id, push, rows };
    }

    it('has no row while the cloud can still push it and the wait is young, and says what to do after two hours', async () => {
      const s = await refused();
      expect(await s.rows()).toEqual([]);
      expect(await s.rows(121)).toMatchObject([{ code: 'gate_not_ready', why: PRIVATE_BEHIND_SENTENCE }]);
    });

    it('counts the two hours from when the wait began, not from the last write of the push record', async () => {
      // The record was written a moment ago (every try rewrites it); the first refusal is three hours old.
      const s = await refused({ attempts: [{ outcome: 'base_diverged', minutesAgo: 180 }] });
      const [row] = await s.rows();
      expect(row).toMatchObject({ why: PRIVATE_BEHIND_SENTENCE });
      expect(Date.now() - row!.since.getTime()).toBeGreaterThan(179 * 60_000);
    });

    it('does not count a wait that an earlier, different refusal ended', async () => {
      // A stacked piece, which the platform still tries after two pushes.
      const s = await refused({ stackedOn: 'review_passed', attempts: [{ outcome: 'scan_refused', minutesAgo: 600 }, { outcome: 'base_diverged', minutesAgo: 1 }] });
      expect(await s.rows()).toEqual([]);
    });

    it('a stacked piece the cloud still tries again is not told that it will not', async () => {
      const s = await refused({ stackedOn: 'review_passed', attempts: [{ outcome: 'base_diverged', minutesAgo: 200 }, { outcome: 'base_diverged', minutesAgo: 130 }] });
      expect(await s.rows()).toMatchObject([{ why: STACKED_WAITS_SENTENCE }]);
    });

    it('a stacked piece has no row in its first two hours', async () => {
      expect(await (await refused({ stackedOn: 'review_passed' })).rows()).toEqual([]);
    });

    it('a stacked piece waiting for its merged parent to reach the private repository says that, after two hours', async () => {
      const s = await refused({ stackedOn: 'merged', code: 'parent_not_on_default', attempts: [{ outcome: 'base_diverged', minutesAgo: 30 }] });
      expect(await s.rows()).toEqual([]);
      expect(await s.rows(100)).toMatchObject([{ why: STACKED_PARENT_BEHIND_SENTENCE }]);
    });

    it.each([
      ['its three tries are used', { stackedOn: 'review_passed', attempts: [1, 2, 3].map(() => ({ outcome: 'base_diverged', minutesAgo: 1 })) }],
      ['the part under it was closed without merging', { stackedOn: 'closed_unmerged' }],
      ['it was refused for something only a person retries', { stackedOn: 'review_passed', code: 'public_tip_moved' }],
    ])('a stacked piece is told the cloud will not publish it by itself when %s', async (_name, over) => {
      expect(await (await refused(over)).rows()).toMatchObject([{ why: MAIN_MOVED_SENTENCE }]);
    });

    it('a stacked piece whose two rounds for the merged parent are used is told the same', async () => {
      const s = await refused({ stackedOn: 'merged' });
      for (let i = 0; i < 2; i++) {
        const round = await run(s.f.refs, s.id, 'succeeded');
        await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'plane.restack', '{}')`, [s.f.refs.accountId, round]);
      }
      expect(await s.rows()).toMatchObject([{ why: MAIN_MOVED_SENTENCE }]);
    });
  });

  describe('a stacked piece whose restack was given up', () => {
    it('is told what the card says, at once', async () => {
      const f = await fixture();
      const id = await item(f.refs, 'review_passed');
      const parent = await item(f.refs, 'merged', 'The part under it');
      await admin.query(`UPDATE work_items SET stack_parent_id = $2 WHERE id = $1`, [id, parent]);
      await admin.query(`INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, code) VALUES ($1, $2, $3, 'acme/public', $4, 'refused', 'base_diverged')`, [f.refs.accountId, id, f.refs.repoId, 'b'.repeat(64)]);
      const round = await run(f.refs, id, 'succeeded');
      await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'plane.restack_released', '{"ended":"no_round"}')`, [f.refs.accountId, round]);
      await fact(f.refs, id, 'merge_gate', { code: 'ready_human_merges', reasons: ['public_pr_not_open'], ageMinutes: 1 });
      expect((await read(f.who)).items).toMatchObject([{ work_item_id: id, why: expect.stringContaining('has no round left for that') }]);
    });
  });

  it('lists the newest stop first and counts the ones it does not show', async () => {
    const f = await fixture();
    const older = await item(f.refs, 'pr_opened');
    await fact(f.refs, older, 'stopped', { code: 'review_key_missing', ageMinutes: 90 });
    const newer = await item(f.refs, 'pr_opened');
    await fact(f.refs, newer, 'stopped', { code: 'review_key_missing', ageMinutes: 10 });
    expect((await read(f.who)).items.map((i) => i.work_item_id)).toEqual([newer, older]);
  });
});

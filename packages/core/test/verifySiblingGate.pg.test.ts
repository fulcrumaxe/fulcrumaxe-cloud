import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { plannedFixture, row as planRow, type PlannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { withTenant } from '../src/tenancy/withTenant.js';
import { finishVerifyRow, openVerifyAgainRow, openVerifyRow, readVerifyAgain, saveVerifySettings, startDeploying } from '../src/verify/rows.js';
import { readItemVerify } from '../src/work-items/itemVerify.js';
import { readVerifyAttempt } from '../src/work-items/verifyDetail.js';
import { siblingGateOpenSql } from '../src/verify/siblings.js';

/**
 * [pg] Bug 174: the sibling gate on a split family. The family is built the way the product builds one (the approval definer makes the children); merges are the facts a product
 * merge leaves (the move to `merged` and the gate's fact naming the pull request). Rows are opened by the real `openVerifyRow`, and read by the real card read.
 */
const sha = (c: string): string => c.repeat(40);
const SPEC = '1. [ui] The page shows the From date picker\n2. [ui] The page shows the To date picker';

describe('the sibling gate on a split family [pg]', { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;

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

  interface Fam extends PlannedFixture { keys: string[] }
  /** A parent with `keys` as planned children, verification ON for its repository. A planned child never has an issue number (a CHECK), so a sibling is named by pull request or key. */
  async function family(keys: string[]): Promise<Fam> {
    const f = await plannedFixture(admin, appPool, { table: keys.map((k) => planRow(k)) });
    await admin.query(`ALTER TABLE spec_versions DISABLE TRIGGER USER`);
    try {
      await admin.query(`UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE id = $1`, [f.specV1, SPEC]);
    } finally {
      await admin.query(`ALTER TABLE spec_versions ENABLE TRIGGER USER`);
    }
    await withTenant(appPool, f.t.accountId, f.t.userId, (c) => saveVerifySettings(c, f.t.accountId, f.t.repoId, f.t.userId, { enabled: true, baseUrl: 'https://app.example', eligibility: 'all' }));
    return { ...f, keys };
  }
  /** The facts of a product merge, `minutesAgo` minutes ago (the order of merges is the order of these times). */
  async function merge(f: Fam, key: string, pr: number, minutesAgo: number, at = new Date(Date.now() - minutesAgo * 60_000), byProduct = true): Promise<void> {
    const id = f.kids[key]!;
    await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [id]);
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, created_at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now(), now(), 'webhook', $3)`, [f.t.accountId, id, `d-${id}`]);
    // The table stamps its own clock on insert; the test sets the merge time it needs with the triggers off for this one transaction.
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL session_replication_role = replica`);
      await admin.query(`UPDATE work_item_transitions SET at = $2, created_at = $2 WHERE work_item_id = $1 AND to_stage = 'merged'`, [id, at]);
      await admin.query('COMMIT');
    } catch (err) {
      await admin.query('ROLLBACK');
      throw err;
    }
    // A merge outside the product leaves only the pull request's own push fact: no `merged_by_gate` or `merged_via_queue`, so the intake never takes it.
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, $5, 'merged', $3, $4, 'k')`, [f.t.accountId, id, sha('1'), pr, byProduct ? 'merged_by_gate' : 'pr_head_pushed']);
  }
  const stageOf = (f: Fam, key: string, stage: string) => admin.query(`UPDATE work_items SET stage = $2 WHERE id = $1`, [f.kids[key], stage]);
  const tenant = <T,>(f: Fam, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(appPool, f.t.accountId, f.t.userId, fn);
  const open = (f: Fam, key: string, pr: number, mergeSha: string) => tenant(f, (c) => openVerifyRow(c, f.t.accountId, { workItemId: f.kids[key]!, prNumber: pr, mergeSha }));
  const read = (f: Fam, key: string) => tenant(f, (c) => readItemVerify(c, f.kids[key]!));
  /** What the intake's SQL says about each merged child: which of them may open a row now. */
  async function openable(f: Fam): Promise<string[]> {
    const { rows } = await admin.query<{ k: string }>(`SELECT w.planned_pr_key AS k FROM work_items w WHERE w.parent_id = $1 AND w.stage = 'merged' AND ${siblingGateOpenSql('w')} ORDER BY 1`, [f.parent]);
    return rows.map((r) => r.k);
  }
  const rowsOf = async (f: Fam) => (await admin.query(`SELECT r.id, r.work_item_id, r.status, r.attempt, r.journeys FROM verify_rows r WHERE r.account_id = $1 AND r.work_item_id = ANY($2::uuid[]) ORDER BY r.created_at, r.id`, [f.t.accountId, Object.values(f.kids)])).rows;

  it('the exact live shape: the API child merges first, the UI child later: no row until the second merges, then one row on the second, and the first mirrors it', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    // Before the fix the first child opened at once with the whole list. Now it does not, in the intake's SQL or in the row's own opener.
    expect(await openable(f)).toEqual([]);
    expect(await open(f, 'api', 1910, sha('a'))).toEqual({ opened: false, reason: 'sibling_wait' });
    expect(await rowsOf(f)).toEqual([]);
    // The card says what it waits for, naming the unmerged sibling (its plan key until it has a pull request), and is `pending`, not a status of a check.
    expect(await read(f, 'api')).toMatchObject({ status: 'pending', reason: null, waits_for_sibling: { key: 'ui', pr_number: null }, pr_number: 1910 });
    expect((await read(f, 'api'))?.with_sibling).toBeUndefined();
    // Once the sibling has a pull request, the card names that.
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'pr_head_pushed', $3, 1918, 'p')`, [f.t.accountId, f.kids.ui, sha('2')]);
    expect(await read(f, 'api')).toMatchObject({ waits_for_sibling: { key: 'ui', pr_number: 1918 } });
    // The UI child merges: only IT may open, with the parent's whole list (both criteria become journeys).
    await merge(f, 'ui', 1918, 5);
    expect(await openable(f)).toEqual(['ui']);
    expect(await open(f, 'api', 1910, sha('a'))).toEqual({ opened: false, reason: 'sibling_wait' });
    const opened = await open(f, 'ui', 1918, sha('b'));
    expect(opened).toMatchObject({ opened: true });
    if (!opened.opened) throw new Error('not opened');
    expect(opened.journeys.map((j) => j.id)).toEqual(expect.arrayContaining(['c1', 'c2']));
    const rows = await rowsOf(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ work_item_id: f.kids.ui, status: 'pending' });
    // The first child mirrors the row: the same status now, the same verdict when it ends, and it says whose row it is; it has no row and no status of its own.
    expect(await read(f, 'api')).toMatchObject({ status: 'pending', pr_number: 1918, with_sibling: { pr_number: 1918, key: 'ui' } });
    expect((await read(f, 'api'))?.waits_for_sibling).toBeUndefined();
    await tenant(f, (c) => startDeploying(c, f.t.accountId, opened.rowId, true));
    expect(await read(f, 'api')).toMatchObject({ status: 'deploying', with_sibling: { key: 'ui' } });
    await tenant(f, (c) => finishVerifyRow(c, f.t.accountId, opened.rowId, { status: 'unverified', reason: 'journey_blocked' }));
    const mirror = await read(f, 'api');
    const own = await read(f, 'ui');
    expect(mirror).toMatchObject({ status: 'unverified', reason: 'journey_blocked', with_sibling: { pr_number: 1918, key: 'ui' } });
    expect({ ...mirror, with_sibling: undefined }).toEqual({ ...own, with_sibling: undefined });
    expect(own?.with_sibling).toBeUndefined();
    // The attempt detail on the mirror is the shared row's too.
    expect(await tenant(f, (c) => readVerifyAttempt(c, f.kids.api!))).toEqual(await tenant(f, (c) => readVerifyAttempt(c, f.kids.ui!)));
    expect((await tenant(f, (c) => readVerifyAttempt(c, f.kids.api!)))?.status).toBe('unverified');
  });

  it('a sibling that ended without merging (closed, or closed unmerged) is finished: the last merged child opens, and the unmerged one is not marked verified', async () => {
    for (const ended of ['closed', 'closed_unmerged']) {
      const f = await family(['api', 'ui']);
      await merge(f, 'api', 1910, 30);
      await stageOf(f, 'ui', ended);
      expect(await openable(f)).toEqual(['api']);
      const opened = await open(f, 'api', 1910, sha('a'));
      expect(opened).toMatchObject({ opened: true });
      // The list is the parent's whole one: the criteria of the sibling that never merged are still on the row, to be blocked, never dropped or marked passed.
      if (opened.opened) expect(opened.journeys.map((j) => j.id)).toEqual(expect.arrayContaining(['c1', 'c2']));
      // The merged child's own row stands alone: nothing mirrors onto an unmerged sibling.
      expect(await read(f, 'ui')).toBeNull();
    }
  });

  it('while a sibling is still being built or reviewed (any stage that is not finished) nothing opens, and reopening a closed sibling closes the gate again', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    for (const stage of ['triaged', 'in_progress', 'pr_opened', 'changes_requested', 'review_passed', 'needs_human']) {
      await stageOf(f, 'ui', stage);
      expect(await openable(f), stage).toEqual([]);
      expect(await read(f, 'api'), stage).toMatchObject({ status: 'pending', waits_for_sibling: { key: 'ui' } });
    }
    await stageOf(f, 'ui', 'closed_unmerged');
    expect(await openable(f)).toEqual(['api']);
    await stageOf(f, 'ui', 'in_progress');
    expect(await openable(f)).toEqual([]);
  });

  it('three children: none opens until all three are finished, then only the last merged one, and both earlier ones mirror it', async () => {
    const f = await family(['api', 'ui', 'docs']);
    await merge(f, 'api', 1901, 60);
    await merge(f, 'docs', 1903, 40);
    expect(await openable(f)).toEqual([]);
    // The waiting card names the one unfinished sibling (the UI child), for both.
    expect(await read(f, 'api')).toMatchObject({ waits_for_sibling: { key: 'ui' } });
    expect(await read(f, 'docs')).toMatchObject({ waits_for_sibling: { key: 'ui' } });
    await merge(f, 'ui', 1902, 10);
    expect(await openable(f)).toEqual(['ui']);
    expect(await open(f, 'docs', 1903, sha('c'))).toEqual({ opened: false, reason: 'sibling_wait' });
    expect(await open(f, 'ui', 1902, sha('d'))).toMatchObject({ opened: true });
    expect(await rowsOf(f)).toHaveLength(1);
    expect(await read(f, 'api')).toMatchObject({ status: 'pending', with_sibling: { pr_number: 1902, key: 'ui' } });
    expect(await read(f, 'docs')).toMatchObject({ status: 'pending', with_sibling: { pr_number: 1902, key: 'ui' } });
  });

  it('the last-merged child is decided by merge time, not by key or issue number, and a tie goes to the larger id', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'ui', 1918, 40);
    await merge(f, 'api', 1910, 5);
    expect(await openable(f)).toEqual(['api']);
    const g = await family(['api', 'ui']);
    const same = new Date(Date.now() - 300_000);
    await merge(g, 'api', 1, 0, same);
    await merge(g, 'ui', 2, 0, same);
    const larger = g.kids.api! > g.kids.ui! ? 'api' : 'ui';
    expect(await openable(g)).toEqual([larger]);
  });

  it('an unsplit item is unchanged: no parent, a parent with one planned child, and a follow-up child open at once and show no sibling field', async () => {
    // A parent left with a single planned child (its sibling was removed) is not a family.
    const f = await family(['only', 'gone']);
    await admin.query(`DELETE FROM work_items WHERE id = $1`, [f.kids.gone]);
    await merge(f, 'only', 1950, 5);
    expect(await openable(f)).toEqual(['only']);
    expect(await open(f, 'only', 1950, sha('e'))).toMatchObject({ opened: true });
    const solo = await read(f, 'only');
    expect(solo).toMatchObject({ status: 'pending' });
    expect(solo?.with_sibling).toBeUndefined();
    expect(solo?.waits_for_sibling).toBeUndefined();
    // An item with no parent at all.
    const t = f.t;
    const loose = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [loose, t.accountId, t.repoId]);
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'agent')`, [t.accountId, loose, SPEC]);
    expect(await withTenant(appPool, t.accountId, t.userId, (c) => openVerifyRow(c, t.accountId, { workItemId: loose, prNumber: 1960, mergeSha: sha('f') }))).toMatchObject({ opened: true });
    expect(await withTenant(appPool, t.accountId, t.userId, (c) => readItemVerify(c, loose))).toMatchObject({ status: 'pending', pr_number: 1960 });
    // Another item with a parent, a planned key none of the family's, is never a family member: a merged item with no parent link in a family's account stays alone.
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM work_items w WHERE w.id = $1 AND ${siblingGateOpenSql('w')}`, [loose]);
    expect(rows[0].n).toBe(1);
  });

  it('a sibling that is a follow-up child never holds the family back', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    await merge(f, 'ui', 1918, 5);
    // The follow-up row cannot be made by hand (the guard keeps the planned columns to the definer), so the rule is read from the text: the sibling test excludes `follow_up_id`.
    expect(siblingGateOpenSql('w')).toContain('follow_up_id IS NULL');
    expect(await openable(f)).toEqual(['ui']);
  });

  it('Verify again on the mirrored child re-runs the shared row: the new attempt is on the item that holds the row, never a lone row for the mirror', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    await merge(f, 'ui', 1918, 5);
    const first = await open(f, 'ui', 1918, sha('b'));
    if (!first.opened) throw new Error('not opened');
    // In flight: nothing to redo, on either card.
    expect(await tenant(f, (c) => readVerifyAgain(c, f.kids.api!))).toBeNull();
    await tenant(f, (c) => finishVerifyRow(c, f.t.accountId, first.rowId, { status: 'unverified', reason: 'journey_blocked' }));
    // Offered on the mirror, for the shared row's merge commit and pull request.
    expect(await tenant(f, (c) => readVerifyAgain(c, f.kids.api!))).toEqual({ repoId: f.t.repoId, prNumber: 1918, mergeSha: sha('b'), nextAttempt: 2 });
    const again = await tenant(f, (c) => openVerifyAgainRow(c, f.t.accountId, f.kids.api!));
    expect(again).toMatchObject({ opened: true, attempt: 2 });
    const rows = await rowsOf(f);
    expect(rows.map((r) => [r.work_item_id, r.attempt])).toEqual([[f.kids.ui, 1], [f.kids.ui, 2]]);
    // Both cards now show the new attempt, pending, and the mirror lists both attempts.
    expect(await read(f, 'api')).toMatchObject({ status: 'pending', with_sibling: { key: 'ui' } });
    expect(await read(f, 'ui')).toMatchObject({ status: 'pending' });
    expect((await tenant(f, (c) => readVerifyAttempt(c, f.kids.api!)))?.attempts).toHaveLength(2);
    // A second press on either card finds the first in flight.
    expect(await tenant(f, (c) => openVerifyAgainRow(c, f.t.accountId, f.kids.ui!))).toEqual({ opened: false, reason: 'not_available' });
    expect(await tenant(f, (c) => openVerifyAgainRow(c, f.t.accountId, f.kids.api!))).toEqual({ opened: false, reason: 'not_available' });
  });

  it('verification off removes the waiting line and the mirror with the rest of the section', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    expect(await read(f, 'api')).not.toBeNull();
    await merge(f, 'ui', 1918, 5);
    await open(f, 'ui', 1918, sha('b'));
    expect(await read(f, 'api')).not.toBeNull();
    await admin.query(`UPDATE verify_settings SET enabled = false WHERE repo_id = $1`, [f.t.repoId]);
    expect(await read(f, 'api')).toBeNull();
    const g = await family(['api', 'ui']);
    await merge(g, 'api', 1910, 30);
    await admin.query(`UPDATE verify_settings SET enabled = false WHERE repo_id = $1`, [g.t.repoId]);
    expect(await read(g, 'api')).toBeNull();
  });

  it('a row that predates the gate stays its own item\'s: an earlier child with a row of its own reads it, and the last merged child still opens', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    // The row an earlier version opened for the first child (the gate did not exist): inserted past the opener.
    const batch = (await admin.query<{ id: string }>(`INSERT INTO verify_batches (account_id, repo_id) VALUES ($1, $2) RETURNING id`, [f.t.accountId, f.t.repoId])).rows[0]!.id;
    await admin.query(`INSERT INTO verify_rows (account_id, repo_id, batch_id, work_item_id, pr_number, merge_sha, journeys, checks_only, attempt) VALUES ($1, $2, $3, $4, 1910, $5, '[]'::jsonb, '[]'::jsonb, 1)`, [f.t.accountId, f.t.repoId, batch, f.kids.api, sha('a')]);
    await merge(f, 'ui', 1918, 5);
    expect(await read(f, 'api')).toMatchObject({ status: 'pending', pr_number: 1910 });
    expect((await read(f, 'api'))?.with_sibling).toBeUndefined();
    expect(await openable(f)).toEqual(['ui']);
  });
  it('the last-merged child was not merged by the product: the earlier gate-merged child opens, and the other mirrors it', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    await merge(f, 'ui', 1918, 5, undefined, false);
    // The intake's own door (a product-merge fact) decides who can hold the row; the gate reads the same text, so the last ELIGIBLE child is `api`.
    expect(await openable(f)).toEqual(['api']);
    expect(await open(f, 'api', 1910, sha('a'))).toMatchObject({ opened: true });
    expect(await rowsOf(f)).toHaveLength(1);
    expect(await read(f, 'api')).toMatchObject({ status: 'pending', pr_number: 1910 });
    expect((await read(f, 'api'))?.with_sibling).toBeUndefined();
    expect(await read(f, 'ui')).toMatchObject({ status: 'pending', with_sibling: { pr_number: 1910, key: 'api' } });
  });

  it('while the sibling is unfinished a child merged outside the product still says what it waits for (no silent card); with no eligible child nothing opens', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30, undefined, false);
    expect(await read(f, 'api')).toMatchObject({ status: 'pending', pr_number: 1910, waits_for_sibling: { key: 'ui' } });
    await merge(f, 'ui', 1918, 5, undefined, false);
    // Today's behaviour for a merge outside the product: no candidate, no row, no section.
    expect(await openable(f)).toEqual([]);
    expect(await read(f, 'api')).toBeNull();
    expect(await read(f, 'ui')).toBeNull();
  });

  it('a shared row parked for a sign-in shows its hold on the mirror too', async () => {
    const f = await family(['api', 'ui']);
    await merge(f, 'api', 1910, 30);
    await merge(f, 'ui', 1918, 5);
    const opened = await open(f, 'ui', 1918, sha('b'));
    if (!opened.opened) throw new Error('not opened');
    await tenant(f, (c) => startDeploying(c, f.t.accountId, opened.rowId, true));
    await admin.query(`UPDATE verify_rows SET hold_reason = 'needs_sign_in', hold_since = now() - interval '2 hours' WHERE id = $1`, [opened.rowId]);
    const since = (await admin.query<{ hold_since: Date }>('SELECT hold_since FROM verify_rows WHERE id = $1', [opened.rowId])).rows[0]!.hold_since;
    expect(await read(f, 'api')).toMatchObject({ status: 'deploying', with_sibling: { key: 'ui' }, hold: { reason: 'needs_sign_in', since: since.toISOString() } });
    expect(await read(f, 'ui')).toMatchObject({ status: 'deploying', hold: { reason: 'needs_sign_in' } });
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { plannedFixture, type PlannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { buildListWorkItemsQuery, getWorkItem, listWorkItems } from '../src/work-items/read.js';

/** D#31 API-3a criteria 1-3, corrected by C10 (`stage` is D#45's `work_items.stage`): against a real Postgres cluster under `withTenant`/RLS. */
describe('work-items/read (D#31 API-3a, corrected by C10)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let refsA: SeedRefs;
  let refsB: SeedRefs;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.DATABASE_URL_APP_USER!);
    refsA = await seedAccount(admin, randomUUID());
    refsB = await seedAccount(admin, randomUUID());
  });

  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });

  async function insertWorkItem(
    refs: SeedRefs,
    opts: {
      ghNumber?: number | null;
      stage?: string;
      provenance?: 'internal' | 'external';
      createdAt: Date;
      title?: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO work_items (id, account_id, repo_id, kind, gh_number, provenance, stage, created_at, updated_at, title)
       VALUES ($1, $2, $3, 'feature', $4, $5, $6, $7, $7, $8)`,
      [
        id,
        refs.accountId,
        refs.repoId,
        opts.ghNumber ?? null,
        opts.provenance ?? 'internal',
        opts.stage ?? 'triaged',
        opts.createdAt,
        opts.title ?? null,
      ],
    );
    return id;
  }

  async function insertRunFor(accountId: string, workItemId: string, usd: number | null): Promise<void> {
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, usd)
       VALUES ($1, $2, $3, 'build', 'local', 'succeeded', $4)`,
      [randomUUID(), accountId, workItemId, usd],
    );
  }

  /** D#1028: gives a work item its own discussion (root_work_item_id + work_items.discussion_id, the same link advance/issueTriage.ts makes), with one revision per body, newest last. */
  async function addDiscussion(refs: SeedRefs, workItemId: string, bodies: string[]): Promise<string> {
    const discussionId = randomUUID();
    await admin.query(
      `INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind)
       VALUES ($1, $2, $3, 'feature', 't', $4, 'internal', 'user')`,
      [discussionId, refs.accountId, Math.floor(Math.random() * 1_000_000_000) + 1, workItemId],
    );
    await admin.query(`UPDATE work_items SET discussion_id = $1 WHERE id = $2`, [discussionId, workItemId]);
    for (let i = 0; i < bodies.length; i++) {
      await admin.query(
        `INSERT INTO discussion_revisions (account_id, discussion_id, rev, body, author_kind) VALUES ($1, $2, $3, $4, 'user')`,
        [refs.accountId, discussionId, i + 1, bodies[i]],
      );
    }
    return discussionId;
  }

  describe('getWorkItem', () => {
    it('returns exactly the Spec fields: issue_number from gh_number, stage passthrough, provenance via parseProvenance', async () => {
      const createdAt = new Date('2026-01-01T00:00:00.000Z');
      const id = await insertWorkItem(refsA, {
        ghNumber: 42,
        stage: 'in_progress',
        provenance: 'external',
        createdAt,
        title: 'Add a dark mode toggle',
      });
      const dto = await getWorkItem({ pool: appUserPool, principal: refsA }, id);
      expect(dto).toEqual({
        id,
        repo_id: refsA.repoId,
        kind: 'feature',
        issue_number: 42,
        title: 'Add a dark mode toggle',
        stage: 'in_progress',
        provenance: 'external',
        priority: 'normal',
        queue_rank: null,
        cost_usd: 0,
        own_plan_api_equivalent_usd: 0,
        own_plan_usage_state: 'recorded',
        own_plan_tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        context_pct: null,
        closed_at: null,
        created_at: createdAt.toISOString(),
        updated_at: createdAt.toISOString(),
      });
      expect(Object.keys(dto).sort()).toEqual(
        ['id', 'repo_id', 'kind', 'issue_number', 'title', 'stage', 'provenance', 'priority', 'queue_rank', 'cost_usd', 'own_plan_api_equivalent_usd', 'own_plan_usage_state', 'own_plan_tokens', 'context_pct', 'closed_at', 'created_at', 'updated_at'].sort(),
      );
    });

    // A planned PR child has no issue number of its own; the card needs its parent's to offer Approve. Present only on a child, derived on every read.
    describe('parent_issue_number (planned PR children)', () => {
      // The fixture builds the parent and its children the way the product does (the approval creates them; a test cannot insert a child itself).
      const fixture = async (parentIssue: number | null) => {
        const f = await plannedFixture(admin, appUserPool, { dial: null, weeklyUsd: null });
        await admin.query('UPDATE work_items SET gh_number = $2 WHERE id = $1', [f.parent, parentIssue]);
        return f;
      };
      const dtoOf = (f: PlannedFixture, id: string) => getWorkItem({ pool: appUserPool, principal: f.t }, id);

      it("a child carries its parent's issue number, in a single read and in the list, while its own issue_number stays null", async () => {
        const f = await fixture(77);
        const dto = await dtoOf(f, f.kids.api!);
        expect(dto.issue_number).toBeNull();
        expect(dto.parent_issue_number).toBe(77);
        const listed = await listWorkItems({ pool: appUserPool, principal: f.t }, { repoId: f.t.repoId, limit: 200 });
        expect(listed.data.filter((w) => w.parent_issue_number !== undefined).map((w) => w.id).sort()).toEqual(Object.values(f.kids).sort());
        expect(listed.data.find((w) => w.id === f.kids.ui)?.parent_issue_number).toBe(77);
        expect(Object.keys(listed.data.find((w) => w.id === f.parent)!)).not.toContain('parent_issue_number');
      });

      it('is derived, not stamped: it follows the parent, and is null (key present) when the parent has no issue number or no longer links', async () => {
        const f = await fixture(null);
        expect(await dtoOf(f, f.kids.api!)).toHaveProperty('parent_issue_number', null);
        await admin.query('UPDATE work_items SET gh_number = 78 WHERE id = $1', [f.parent]);
        expect((await dtoOf(f, f.kids.api!)).parent_issue_number).toBe(78);
        await admin.query('UPDATE work_items SET parent_id = NULL WHERE id = $1', [f.kids.api]);
        expect(await dtoOf(f, f.kids.api!)).toHaveProperty('parent_issue_number', null);
        expect((await dtoOf(f, f.kids.ui!)).parent_issue_number).toBe(78);
      });

      it('is absent on an item that is not a planned PR child, even one with a parent', async () => {
        const f = await fixture(79);
        const plain = await insertWorkItem(f.t, { ghNumber: 80, createdAt: new Date('2026-02-01T00:00:00.000Z') });
        await admin.query('UPDATE work_items SET parent_id = $2 WHERE id = $1', [plain, f.parent]);
        const dto = await dtoOf(f, plain);
        expect(dto.issue_number).toBe(80);
        expect(Object.keys(dto)).not.toContain('parent_issue_number');
      });
    });

    // D#600 CX-9b: context_pct is the whole percent the item's newest RUNNING run has filled, from the warning level (70) up, else null. Derived on every read.
    describe('context_pct (CX-9b)', () => {
      async function runWithFigure(refs: SeedRefs, workItemId: string, status: string, last: number | null, window: number | null, createdAt = new Date()): Promise<string> {
        const id = randomUUID();
        await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at) VALUES ($1, $2, $3, 'build', 'local', $4, $5)`, [id, refs.accountId, workItemId, status, createdAt]);
        if (last !== null) await admin.query(`INSERT INTO run_context_figure (account_id, run_id, last_context_tokens, window_tokens) VALUES ($1, $2, $3, $4)`, [refs.accountId, id, last, window]);
        return id;
      }
      const pct = async (refs: SeedRefs, id: string) => (await getWorkItem({ pool: appUserPool, principal: refs }, id)).context_pct;

      it('is the percent, rounded down, once a running run reaches 70, and null below it, with no run, and with no figure yet', async () => {
        const item = await insertWorkItem(refsA, { createdAt: new Date() });
        expect(await pct(refsA, item)).toBeNull();
        const run = await runWithFigure(refsA, item, 'running', null, null);
        expect(await pct(refsA, item)).toBeNull();
        await admin.query(`INSERT INTO run_context_figure (account_id, run_id, last_context_tokens, window_tokens) VALUES ($1, $2, 139999, 200000)`, [refsA.accountId, run]);
        expect(await pct(refsA, item)).toBeNull();
        await admin.query(`UPDATE run_context_figure SET last_context_tokens = 149999 WHERE run_id = $1`, [run]);
        expect(await pct(refsA, item)).toBe(74);
      });

      it('is capped at 100, and is null when the model has no window (never guessed)', async () => {
        const over = await insertWorkItem(refsA, { createdAt: new Date() });
        await runWithFigure(refsA, over, 'running', 300_000, 200_000);
        expect(await pct(refsA, over)).toBe(100);
        const unknown = await insertWorkItem(refsA, { createdAt: new Date() });
        await runWithFigure(refsA, unknown, 'running', 300_000, null);
        expect(await pct(refsA, unknown)).toBeNull();
      });

      it('only a running run counts: an ended run takes the chip away, and a newer run that starts clear replaces an older full one', async () => {
        const item = await insertWorkItem(refsA, { createdAt: new Date() });
        const old = await runWithFigure(refsA, item, 'running', 180_000, 200_000, new Date('2026-01-01T00:00:00Z'));
        expect(await pct(refsA, item)).toBe(90);
        const fresh = await runWithFigure(refsA, item, 'running', 20_000, 200_000, new Date('2026-01-02T00:00:00Z'));
        expect(await pct(refsA, item)).toBeNull();
        await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [fresh]);
        expect(await pct(refsA, item)).toBe(90);
        await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [old]);
        expect(await pct(refsA, item)).toBeNull();
      });

      it("the newest running run decides: a newer running run with no figure (or no known window) shows no chip even when an older running run is full", async () => {
        const item = await insertWorkItem(refsA, { createdAt: new Date() });
        await runWithFigure(refsA, item, 'running', 180_000, 200_000, new Date('2026-01-01T00:00:00Z'));
        expect(await pct(refsA, item)).toBe(90);
        const newer = await runWithFigure(refsA, item, 'running', null, null, new Date('2026-01-02T00:00:00Z'));
        expect(await pct(refsA, item)).toBeNull();
        await admin.query(`INSERT INTO run_context_figure (account_id, run_id, last_context_tokens, window_tokens) VALUES ($1, $2, 190000, NULL)`, [refsA.accountId, newer]);
        expect(await pct(refsA, item)).toBeNull();
        await admin.query(`UPDATE run_context_figure SET window_tokens = 200000 WHERE run_id = $1`, [newer]);
        expect(await pct(refsA, item)).toBe(95);
      });

      it("the list carries it too, and another account's item never shows it", async () => {
        const item = await insertWorkItem(refsA, { createdAt: new Date() });
        await runWithFigure(refsA, item, 'running', 160_000, 200_000);
        const listed = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200 });
        expect(listed.data.find((w) => w.id === item)?.context_pct).toBe(80);
        await expect(getWorkItem({ pool: appUserPool, principal: refsB }, item)).rejects.toThrow();
      });
    });

    // Surfacing only (no new column): closed_at is the newest `closed` transition's own `at`, derived on every read.
    describe('closed_at', () => {
      const close = async (refs: SeedRefs, workItemId: string, at: Date, sourceRef = 'closed-by-a-person') =>
        admin.query(
          `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'triaged', 'closed', $3, 'control_plane', $4)`,
          [refs.accountId, workItemId, at, sourceRef],
        );
      const closedAt = async (refs: SeedRefs, id: string) => (await getWorkItem({ pool: appUserPool, principal: refs }, id)).closed_at;

      it('is null for an open item, and the instant of the closed transition once closed', async () => {
        const item = await insertWorkItem(refsA, { stage: 'triaged', createdAt: new Date() });
        expect(await closedAt(refsA, item)).toBeNull();
        const at = new Date('2026-05-01T10:00:00.000Z');
        await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [item]);
        await close(refsA, item, at);
        expect(await closedAt(refsA, item)).toBe(at.toISOString());
      });

      it('close, reopen, close again: the second close, not the first', async () => {
        const item = await insertWorkItem(refsA, { stage: 'triaged', createdAt: new Date() });
        const first = new Date('2026-05-01T10:00:00.000Z');
        await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [item]);
        await close(refsA, item, first);
        expect(await closedAt(refsA, item)).toBe(first.toISOString());
        await admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [item]);
        expect(await closedAt(refsA, item)).toBeNull();
        const second = new Date('2026-05-02T11:00:00.000Z');
        await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [item]);
        await close(refsA, item, second, 'closed-by-a-person-again');
        expect(await closedAt(refsA, item)).toBe(second.toISOString());
      });

      it('is null for merged and closed_unmerged, and for a closed row with no recorded closed transition', async () => {
        const merged = await insertWorkItem(refsA, { stage: 'merged', createdAt: new Date() });
        expect(await closedAt(refsA, merged)).toBeNull();
        const closedUnmerged = await insertWorkItem(refsA, { stage: 'closed_unmerged', createdAt: new Date() });
        expect(await closedAt(refsA, closedUnmerged)).toBeNull();
        const noTransition = await insertWorkItem(refsA, { stage: 'closed', createdAt: new Date() });
        expect(await closedAt(refsA, noTransition)).toBeNull();
      });

      it('listWorkItems carries the same value as getWorkItem for a closed row', async () => {
        const item = await insertWorkItem(refsA, { stage: 'triaged', createdAt: new Date() });
        const at = new Date('2026-05-03T09:00:00.000Z');
        await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [item]);
        await close(refsA, item, at);
        const listed = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, stage: 'closed' });
        expect(listed.data.find((w) => w.id === item)?.closed_at).toBe(at.toISOString());
      });

      it('a superseded: bookkeeping close is shown by getWorkItem', async () => {
        const item = await insertWorkItem(refsA, { stage: 'triaged', createdAt: new Date() });
        const root = await insertWorkItem(refsA, { stage: 'discussing', createdAt: new Date() });
        const at = new Date('2026-05-04T09:00:00.000Z');
        await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [item]);
        await close(refsA, item, at, `superseded:${root}`);
        expect(await closedAt(refsA, item)).toBe(at.toISOString());
      });
    });

    it('cost_usd sums every run under the work item, and ignores runs with a null usd', async () => {
      const id = await insertWorkItem(refsA, { createdAt: new Date() });
      await insertRunFor(refsA.accountId, id, 1.5);
      await insertRunFor(refsA.accountId, id, 2.25);
      await insertRunFor(refsA.accountId, id, null);
      const dto = await getWorkItem({ pool: appUserPool, principal: refsA }, id);
      expect(dto.cost_usd).toBe(3.75);
    });

    it('title is null when the item has none, and is cleaned and cut to 120 characters on every read (get and list)', async () => {
      const bare = await insertWorkItem(refsA, { createdAt: new Date('2026-01-02T00:00:00.000Z') });
      const dirty = await insertWorkItem(refsA, { createdAt: new Date('2026-01-03T00:00:00.000Z'), title: `  <b>x</b>\u0001\r\n\t${'é'.repeat(200)}` });
      expect((await getWorkItem({ pool: appUserPool, principal: refsA }, bare)).title).toBeNull();
      const got = (await getWorkItem({ pool: appUserPool, principal: refsA }, dirty)).title!;
      expect(got.startsWith('<b>x</b> é')).toBe(true);
      expect(Array.from(got)).toHaveLength(120);
      expect(/[\u0000-\u001f]/.test(got)).toBe(false);
      const listed = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 100 });
      expect(listed.data.find((d) => d.id === dirty)!.title).toBe(got);
      expect(listed.data.find((d) => d.id === bare)!.title).toBeNull();
    });

    it('a work item with no gh_number DTO-maps issue_number to null', async () => {
      const id = await insertWorkItem(refsA, { ghNumber: null, createdAt: new Date() });
      const dto = await getWorkItem({ pool: appUserPool, principal: refsA }, id);
      expect(dto.issue_number).toBeNull();
    });

    it("(CWE-639) B's own work item id, from A's principal -> NotFoundError", async () => {
      await expect(
        getWorkItem({ pool: appUserPool, principal: refsA }, refsB.workItemId),
      ).rejects.toMatchObject({ name: 'NotFoundError' });
    });

    it('a random, well-formed uuid that does not exist -> NotFoundError', async () => {
      await expect(
        getWorkItem({ pool: appUserPool, principal: refsA }, randomUUID()),
      ).rejects.toMatchObject({ name: 'NotFoundError' });
    });

    it('(CWE-755) a malformed id -> NotFoundError before ever reaching Postgres', async () => {
      await expect(
        getWorkItem({ pool: appUserPool, principal: refsA }, 'not-a-uuid'),
      ).rejects.toMatchObject({ name: 'NotFoundError' });
    });
  });

  describe('listWorkItems', () => {
    it('the returned work items do not carry a reason property (regression test against accidental close_reason leakage)', async () => {
      const id = await insertWorkItem(refsA, { createdAt: new Date('2026-01-01T00:00:00.000Z') });
      const listed = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200 });
      const item = listed.data.find((w) => w.id === id);
      expect(item).toBeDefined();
      expect(item).not.toHaveProperty('reason');
    });

    it('filters by repo_id and by stage', async () => {
      const otherRepoId = randomUUID();
      await admin.query(
        `INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, 9999, 'team')`,
        [otherRepoId, refsA.accountId],
      );
      const now = Date.now();
      const matchId = await insertWorkItem(refsA, { stage: 'pr_opened', createdAt: new Date(now) });
      await insertWorkItem(refsA, { stage: 'triaged', createdAt: new Date(now - 1000) });
      const otherRepoWorkItemId = await insertWorkItem(
        { ...refsA, repoId: otherRepoId },
        { stage: 'pr_opened', createdAt: new Date(now - 2000) },
      );

      const byRepo = await listWorkItems(
        { pool: appUserPool, principal: refsA },
        { repoId: refsA.repoId, limit: 50 },
      );
      expect(byRepo.data.every((w) => w.repo_id === refsA.repoId)).toBe(true);
      expect(byRepo.data.some((w) => w.id === otherRepoWorkItemId)).toBe(false);

      const byStage = await listWorkItems(
        { pool: appUserPool, principal: refsA },
        { repoId: refsA.repoId, stage: 'pr_opened', limit: 50 },
      );
      expect(byStage.data.map((w) => w.id)).toContain(matchId);
      expect(byStage.data.every((w) => w.stage === 'pr_opened')).toBe(true);
    });

    it("D#483: a webhook row retired as superseded is absent from the list (every sort and filter) while its root is present, and getWorkItem still returns it", async () => {
      const now = Date.now();
      const retired = await insertWorkItem(refsA, { stage: 'triaged', createdAt: new Date(now) });
      const root = await insertWorkItem(refsA, { stage: 'discussing', createdAt: new Date(now - 1000) });
      const humanClosed = await insertWorkItem(refsA, { stage: 'closed', createdAt: new Date(now - 2000) });
      await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [retired]);
      const t = (item: string, ref: string) =>
        admin.query(
          `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'triaged', 'closed', now(), 'control_plane', $3)`,
          [refsA.accountId, item, ref],
        );
      await t(retired, `superseded:${root}`);
      await t(humanClosed, 'closed-by-a-person');
      for (const input of [{ limit: 50 }, { limit: 50, sort: 'queue' as const }, { limit: 50, stage: 'closed' as const }, { limit: 50, repoId: refsA.repoId }]) {
        const ids = (await listWorkItems({ pool: appUserPool, principal: refsA }, input)).data.map((w) => w.id);
        expect(ids, JSON.stringify(input)).not.toContain(retired);
      }
      const all = (await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 50 })).data.map((w) => w.id);
      expect(all).toContain(root);
      expect(all).toContain(humanClosed); // an ordinary closed item is still work
      const got = await getWorkItem({ pool: appUserPool, principal: refsA }, retired);
      expect(got).toMatchObject({ id: retired, stage: 'closed' });
    });

    it('pages through rows that share the same created_at with no duplicate and no gap', async () => {
      const repoId = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, 8888, 'team')`, [
        repoId,
        refsA.accountId,
      ]);
      const sameInstant = new Date('2026-03-03T00:00:00.000Z');
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) {
        ids.push(await insertWorkItem({ ...refsA, repoId }, { createdAt: sameInstant }));
      }

      const seen: string[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await listWorkItems(
          { pool: appUserPool, principal: refsA },
          { repoId, limit: 3, cursor },
        );
        seen.push(...page.data.map((w) => w.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen.sort()).toEqual([...ids].sort());
      expect(new Set(seen).size).toBe(ids.length);
    });

    /**
     * D#31 C12 (API-3c): closes the #138 round-2 recheck's should-fix (d) --
     * `work-items/read.ts` carries the identical µs-precision `created_at_cursor`
     * fix as `runs/read.ts`, but only `runs-read.test.ts` had a dedicated
     * same-millisecond/µs-precision regression test. Mirrors that test exactly.
     * A JS `Date` can't carry sub-millisecond precision, so these go in as SQL
     * text literals.
     */
    it('pages through rows that share a millisecond but differ only in microseconds, with no gap', async () => {
      const repoId = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, 7777, 'team')`, [
        repoId,
        refsA.accountId,
      ]);
      const microTimestamps = [
        '2026-04-04T00:00:00.123111Z',
        '2026-04-04T00:00:00.123555Z',
        '2026-04-04T00:00:00.123999Z',
      ];
      const ids: string[] = [];
      for (const ts of microTimestamps) {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, created_at, updated_at)
           VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', $4::timestamptz, $4::timestamptz)`,
          [id, refsA.accountId, repoId, ts],
        );
        ids.push(id);
      }

      const seen: string[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await listWorkItems(
          { pool: appUserPool, principal: refsA },
          { repoId, limit: 2, cursor },
        );
        seen.push(...page.data.map((w) => w.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen.sort()).toEqual([...ids].sort());
      expect(new Set(seen).size).toBe(ids.length);
    });
  });

  // D#1028 api-q: GET /api/v1/work-items's optional `q`, searching title, whole issue number and the item's own discussion's newest revision.
  describe('listWorkItems: q', () => {
    it('criterion 15: a call with no q -- undefined, empty, or whitespace-only -- builds byte-for-byte the same SQL as each other, with no description predicate and no revisions lateral', () => {
      const base = { limit: 50 } as const;
      const noQ = buildListWorkItemsQuery(base);
      const emptyQ = buildListWorkItemsQuery({ ...base, q: '' });
      const whitespaceQ = buildListWorkItemsQuery({ ...base, q: '   \t  ' });
      expect(emptyQ).toEqual(noQ);
      expect(whitespaceQ).toEqual(noQ);
      expect(noQ.text).not.toContain('discussion_revisions');
      expect(noQ.text).not.toContain('LATERAL');
    });

    it('criterion 1/4 (server half): a title term matches case-insensitively and by substring, and two terms both AND (any order) and OR with no match on only one', async () => {
      const now = Date.now();
      // Tokens unique to this test run, so this cannot collide with another test's fixture titles in the same, never-cleared account.
      const tag = randomUUID().replace(/-/g, '');
      const wordA = `zqa${tag}`;
      const wordB = `zqb${tag}`;
      const both = await insertWorkItem(refsA, { createdAt: new Date(now), title: `Add a ${wordA} mode ${wordB}` });
      const onlyB = await insertWorkItem(refsA, { createdAt: new Date(now - 1000), title: `Flip the feature ${wordB}` });
      const neither = await insertWorkItem(refsA, { createdAt: new Date(now - 2000), title: `Fix the ${tag} page` });

      const byCase = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: wordA.toUpperCase() });
      expect(byCase.data.map((w) => w.id)).toEqual([both]);

      const byPartial = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: wordB.slice(0, 5) });
      expect(byPartial.data.map((w) => w.id).sort()).toEqual([both, onlyB].sort());

      // Both terms, typed in the order they do not appear in `both`'s title ("wordA ... wordB"): still matches; `onlyB` (missing wordA) does not.
      const bothTerms = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: `${wordB} ${wordA}` });
      expect(bothTerms.data.map((w) => w.id)).toEqual([both]);
      expect(bothTerms.data.map((w) => w.id)).not.toContain(neither);
      expect(bothTerms.data.map((w) => w.id)).not.toContain(onlyB);
    });

    it('criterion 3 (server half): a term matches a number only when it is, after an optional #, all digits equal to the whole issue_number', async () => {
      const now = Date.now();
      const full = await insertWorkItem(refsA, { ghNumber: 1023, createdAt: new Date(now), title: 'Some title' });
      const other = await insertWorkItem(refsA, { ghNumber: 102, createdAt: new Date(now - 1000), title: 'Other title' });

      const withHash = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: '#1023' });
      expect(withHash.data.map((w) => w.id)).toEqual([full]);
      const bare = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: '1023' });
      expect(bare.data.map((w) => w.id)).toEqual([full]);
      // "102" must not match #1023's card (partial-number match is refused), and must match its own #102 card.
      const partial = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: '102' });
      expect(partial.data.map((w) => w.id)).toEqual([other]);
    });

    it('criterion 3 (server half): a digit run too long for bigint does not raise -- it is tried on title/description only, never cast', async () => {
      const now = Date.now();
      // 19 digits: PostgreSQL's bigint tops out at 9223372036854775807 (19 digits), so this already overflows a plain `::bigint` cast; one more 9
      // (20 digits) overflows every 19-digit value too, including ones below the max.
      const tooLong = '99999999999999999999';
      const found = await insertWorkItem(refsA, { ghNumber: 999, createdAt: new Date(now), title: `id ${tooLong} inside` });

      const result = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: tooLong });
      expect(result.data.map((w) => w.id)).toEqual([found]);
    });

    it('criterion 12: %, _ and \\ are looked for as written, not as wildcards', async () => {
      const now = Date.now();
      const percent = await insertWorkItem(refsA, { createdAt: new Date(now), title: '100% done' });
      const plain = await insertWorkItem(refsA, { createdAt: new Date(now - 1000), title: '100 done' });
      const underscore = await insertWorkItem(refsA, { createdAt: new Date(now - 2000), title: 'a_b marker' });
      const backslash = await insertWorkItem(refsA, { createdAt: new Date(now - 3000), title: 'a\\b path' });
      const noBackslash = await insertWorkItem(refsA, { createdAt: new Date(now - 4000), title: 'ab path' });

      const pct = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: '100%' });
      expect(pct.data.map((w) => w.id)).toEqual([percent]);
      expect(pct.data.map((w) => w.id)).not.toContain(plain);

      const under = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: 'a_b' });
      expect(under.data.map((w) => w.id)).toEqual([underscore]);

      // A literal backslash in q must be looked for as written (ILIKE ... ESCAPE '\'): "a\b" matches only the card whose title holds that
      // literal backslash, never the card whose title merely holds "ab" with nothing between.
      const back = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: 'a\\b' });
      expect(back.data.map((w) => w.id)).toEqual([backslash]);
      expect(back.data.map((w) => w.id)).not.toContain(noBackslash);
    });

    it('criterion 12: cross-account isolation under q, against the module\'s two seeded accounts', async () => {
      const now = Date.now();
      const tag = randomUUID().replace(/-/g, '');
      const title = `shared search term ${tag}`;
      const mine = await insertWorkItem(refsA, { createdAt: new Date(now), title });
      await insertWorkItem(refsB, { createdAt: new Date(now - 1000), title });

      const listed = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: title });
      expect(listed.data.map((w) => w.id)).toEqual([mine]);
    });

    it('criterion 17: description is the newest discussion revision\'s body only -- an older revision\'s word, and a word with no discussion at all, do not match', async () => {
      const now = Date.now();
      const described = await insertWorkItem(refsA, { createdAt: new Date(now), title: 'A card with a discussion' });
      await addDiscussion(refsA, described, ['mentions pangolin here', 'mentions armadillo now']);
      const noDiscussion = await insertWorkItem(refsA, { createdAt: new Date(now - 1000), title: 'A card with no discussion' });

      const newestWord = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: 'armadillo' });
      expect(newestWord.data.map((w) => w.id)).toEqual([described]);

      const olderWord = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: 'pangolin' });
      expect(olderWord.data.map((w) => w.id)).toEqual([]);

      const noDiscussionCard = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: 'discussion' });
      expect(noDiscussionCard.data.map((w) => w.id).sort()).toEqual([described, noDiscussion].sort());
    });

    it('criterion 16: cost_usd is unchanged by q, with several agent_runs and several discussion revisions on the matched item', async () => {
      const id = await insertWorkItem(refsA, { createdAt: new Date(), title: 'Priced card' });
      await insertRunFor(refsA.accountId, id, 1.5);
      await insertRunFor(refsA.accountId, id, 2.25);
      await addDiscussion(refsA, id, ['first revision body', 'second revision body with needle']);

      const withoutQ = await getWorkItem({ pool: appUserPool, principal: refsA }, id);
      const withQ = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: 'needle' });
      expect(withQ.data.map((w) => w.id)).toEqual([id]);
      expect(withQ.data[0]!.cost_usd).toBe(withoutQ.cost_usd);
      expect(withoutQ.cost_usd).toBe(3.75);
    });

    it('criterion 18: the answer carries no description or body text', async () => {
      const id = await insertWorkItem(refsA, { createdAt: new Date(), title: 'Has a secret description' });
      await addDiscussion(refsA, id, ['this body text must never leave the read']);
      const listed = await listWorkItems({ pool: appUserPool, principal: refsA }, { limit: 200, q: 'secret' });
      expect(listed.data.map((w) => w.id)).toEqual([id]);
      for (const key of Object.keys(listed.data[0]!)) {
        expect(key.toLowerCase()).not.toContain('body');
        expect(key.toLowerCase()).not.toContain('description');
      }
    });

    it('criterion 14: q composes with repo_id, stage, sort=queue, limit and cursor -- full paging returns every match exactly once, under both sorts', async () => {
      const repoId = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, 6543, 'team')`, [repoId, refsA.accountId]);
      const now = Date.now();
      const matchIds: string[] = [];
      for (let i = 0; i < 7; i++) {
        const id = await insertWorkItem({ ...refsA, repoId }, { stage: 'triaged', createdAt: new Date(now - i * 1000), title: `findable card ${i}` });
        await admin.query(`UPDATE work_items SET priority = $2, queue_rank = $3 WHERE id = $1`, [id, i % 3, i]);
        matchIds.push(id);
      }
      // Noise: right repo/stage but not matching q, and matching q but the wrong repo.
      await insertWorkItem({ ...refsA, repoId }, { stage: 'triaged', createdAt: new Date(now - 9000), title: 'not a match' });
      await insertWorkItem(refsA, { stage: 'triaged', createdAt: new Date(now - 9500), title: 'findable card, wrong repo' });

      for (const sort of [undefined, 'queue' as const]) {
        const seen: string[] = [];
        let cursor: { createdAt: string; id: string; priority?: number; queueRank?: string | null } | undefined;
        for (let guard = 0; guard < 20; guard++) {
          const page = await listWorkItems(
            { pool: appUserPool, principal: refsA },
            { repoId, stage: 'triaged', limit: 3, cursor, sort, q: 'findable card' },
          );
          seen.push(...page.data.map((w) => w.id));
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        expect(seen.sort(), `sort=${sort}`).toEqual([...matchIds].sort());
        expect(new Set(seen).size, `sort=${sort}`).toBe(matchIds.length);
      }
    });
  });
});

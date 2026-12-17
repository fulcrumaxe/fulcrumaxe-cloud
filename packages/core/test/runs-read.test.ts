import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { getRun, listRuns } from '../src/runs/read.js';

/** D#31 API-3a criteria 1-3: `getRun`/`listRuns` against a real Postgres cluster under `withTenant`/RLS. */
describe('runs/read (D#31 API-3a)', () => {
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

  async function insertRun(
    refs: SeedRefs,
    opts: {
      role?: string;
      status?: string;
      usd?: number | null;
      tokensIn?: number | null;
      tokensOut?: number | null;
      createdAt: Date;
    },
  ): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs
         (id, account_id, work_item_id, role, runtime, status, usd, tokens_in, tokens_out, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'local', $5, $6, $7, $8, $9, $9)`,
      [
        id,
        refs.accountId,
        refs.workItemId,
        opts.role ?? 'build',
        opts.status ?? 'succeeded',
        opts.usd ?? null,
        opts.tokensIn ?? null,
        opts.tokensOut ?? null,
        opts.createdAt,
      ],
    );
    return id;
  }

  /** The status stays `refused_spend`; the fixed refusal code rides beside it so the app can say the real reason. */
  describe('refusal reason', () => {
    it('a refused run carries its reason code, no other run does, and a code that is not a plain word is dropped', async () => {
      const at = new Date('2026-01-01T00:00:00Z');
      const refused = await insertRun(refsA, { status: 'refused_spend', createdAt: at });
      const odd = await insertRun(refsA, { status: 'refused_spend', createdAt: at });
      const failed = await insertRun(refsA, { status: 'failed', createdAt: at });
      await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)`, [refsA.accountId, refused, JSON.stringify({ failureReason: 'role_not_runner_eligible' })]);
      await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)`, [refsA.accountId, odd, JSON.stringify({ failureReason: 'Some Free Text!' })]);
      await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)`, [refsA.accountId, failed, JSON.stringify({ failureReason: 'sandbox_error' })]);
      const ctx = { pool: appUserPool, principal: refsA };
      expect((await getRun(ctx, refused)).failure_reason).toBe('role_not_runner_eligible');
      expect('failure_reason' in (await getRun(ctx, odd))).toBe(false);
      expect('failure_reason' in (await getRun(ctx, failed))).toBe(false);
      const listed = await listRuns(ctx, { limit: 50, status: 'refused_spend' });
      expect(listed.data.find((r) => r.id === refused)?.failure_reason).toBe('role_not_runner_eligible');
    });
  });

  /** D#6 R2b-4a follow-up: who approved a run to use their plan, and whether the claim or a click did it, from stored facts. */
  describe('approval marker', () => {
    /** The receipt the claim's auto-approve definer writes with approved_by (the only writer of this decision type). */
    async function autoReceipt(refs: SeedRefs, runId: string): Promise<void> {
      await admin.query(
        `INSERT INTO decision_receipts (account_id, run_id, work_item_id, decision_type, class, chosen, rejected_alternative, actor)
         VALUES ($1, $2, $3, 'runner_run_on_member_plan', 'human_over_the_loop', 'announce', 'ask', 'policy')`,
        [refs.accountId, runId, refs.workItemId],
      );
    }

    async function approvedRun(refs: SeedRefs, approver: string | null, opts: { auto?: boolean; createdAt?: Date } = {}): Promise<string> {
      const id = await insertRun(refs, { status: 'pending', createdAt: opts.createdAt ?? new Date() });
      if (approver !== null) {
        await admin.query('UPDATE agent_runs SET approved_by = $2 WHERE id = $1', [id, approver]);
        if (opts.auto) await autoReceipt(refs, id);
      }
      return id;
    }

    it('a run nobody approved has approved_by null and approval null', async () => {
      const id = await approvedRun(refsA, null);
      const dto = await getRun({ pool: appUserPool, principal: refsA }, id);
      expect(dto.approved_by).toBeNull();
      expect(dto.approval).toBeNull();
    });

    it("names the approver and reads 'auto' only when the claim's receipt exists, 'manual' for a click", async () => {
      await admin.query("UPDATE users SET name = 'Ada Admin' WHERE id = $1", [refsA.userId]);
      const manual = await approvedRun(refsA, refsA.userId);
      const auto = await approvedRun(refsA, refsA.userId, { auto: true });
      const m = await getRun({ pool: appUserPool, principal: refsA }, manual);
      const a = await getRun({ pool: appUserPool, principal: refsA }, auto);
      expect(m).toMatchObject({ approved_by: { id: refsA.userId, name: 'Ada Admin' }, approval: 'manual' });
      expect(a).toMatchObject({ approved_by: { id: refsA.userId, name: 'Ada Admin' }, approval: 'auto' });
    });

    it('an auto receipt for another run, or an approved run with no receipt at all, does not make a run auto', async () => {
      const other = await approvedRun(refsA, refsA.userId, { auto: true });
      const legacy = await insertRun(refsA, { status: 'pending', createdAt: new Date() });
      await admin.query('UPDATE agent_runs SET approved_by = $2 WHERE id = $1', [legacy, refsA.userId]);
      expect((await getRun({ pool: appUserPool, principal: refsA }, legacy)).approval).toBe('manual');
      expect((await getRun({ pool: appUserPool, principal: refsA }, other)).approval).toBe('auto');
    });

    it("a run its holder approved by answering Yes in Needs you (a receipt in the person's name, not the claim's) reads manual, on the run and in the list", async () => {
      const id = await approvedRun(refsA, refsA.userId);
      await admin.query(
        `INSERT INTO decision_receipts (account_id, run_id, work_item_id, decision_type, class, chosen, rejected_alternative, actor)
         VALUES ($1, $2, $3, 'runner_run_on_member_plan', 'human_over_the_loop', 'approve', 'decline', $4)`,
        [refsA.accountId, id, refsA.workItemId, refsA.userId],
      );
      expect((await getRun({ pool: appUserPool, principal: refsA }, id)).approval).toBe('manual');
      const list = await listRuns({ pool: appUserPool, principal: refsA }, { limit: 50 });
      expect(list.data.find((r) => r.id === id)?.approval).toBe('manual');
    });

    it('a receipt of another decision type, or a stray audit row, does not make a run auto', async () => {
      const id = await approvedRun(refsA, refsA.userId);
      await admin.query(
        "INSERT INTO decision_receipts (account_id, run_id, work_item_id, decision_type, class, chosen, actor) VALUES ($1, $2, $3, 'some_other_decision', 'human_over_the_loop', 'announce', 'policy')",
        [refsA.accountId, id, refsA.workItemId],
      );
      await admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, $2, 'runner.run_auto_approved', $3::jsonb)", [refsA.accountId, refsA.userId, JSON.stringify({ run_id: id })]);
      expect((await getRun({ pool: appUserPool, principal: refsA }, id)).approval).toBe('manual');
    });

    it('does not depend on the current dial: the marker is the same after the dial is lowered to ask', async () => {
      const auto = await approvedRun(refsA, refsA.userId, { auto: true });
      await admin.query(
        "INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, version, changed_by) VALUES ($1, $2, 'runner_run_on_member_plan', 'ask', 1, $3)",
        [refsA.accountId, refsA.repoId, refsA.userId],
      );
      expect((await getRun({ pool: appUserPool, principal: refsA }, auto)).approval).toBe('auto');
    });

    it('shows the fallback name, never null or an id, for an approver with no name and no GitHub login', async () => {
      await admin.query('UPDATE users SET name = NULL, github_login = NULL WHERE id = $1', [refsA.userId]);
      const id = await approvedRun(refsA, refsA.userId);
      expect((await getRun({ pool: appUserPool, principal: refsA }, id)).approved_by).toEqual({ id: refsA.userId, name: 'A team member' });
    });

    it("another account's auto-approved run is invisible and its receipt cannot colour mine; the list carries the marker per run", async () => {
      const theirs = await approvedRun(refsB, refsB.userId, { auto: true });
      const mine = await approvedRun(refsA, refsA.userId, { createdAt: new Date('2030-01-01T00:00:00.000Z') });
      const auto = await approvedRun(refsA, refsA.userId, { auto: true, createdAt: new Date('2030-01-02T00:00:00.000Z') });
      await expect(getRun({ pool: appUserPool, principal: refsA }, theirs)).rejects.toThrow();
      expect((await getRun({ pool: appUserPool, principal: refsB }, theirs)).approval).toBe('auto');
      const list = await listRuns({ pool: appUserPool, principal: refsA }, { limit: 2 });
      expect(list.data.map((r) => [r.id, r.approval])).toEqual([[auto, 'auto'], [mine, 'manual']]);
    });
  });

  describe('getRun', () => {
    it('returns the run DTO with exactly the Spec fields, numeric fields converted from pg strings', async () => {
      const createdAt = new Date('2026-01-01T00:00:00.000Z');
      const id = await insertRun(refsA, { status: 'succeeded', usd: 1.25, tokensIn: 1000, tokensOut: 200, createdAt });
      const dto = await getRun({ pool: appUserPool, principal: refsA }, id);
      expect(dto).toEqual({
        id,
        work_item_id: refsA.workItemId,
        parent_run_id: null,
        role: 'build',
        status: 'succeeded',
        runtime: 'local',
        usd: 1.25,
        tokens_in: 1000,
        tokens_out: 200,
        created_at: createdAt.toISOString(),
        updated_at: createdAt.toISOString(),
        approved_by: null,
        approval: null,
        // The seeded default work item (refsA.workItemId) carries no gh_number or title.
        work_item: { issue_number: null, title: null },
      });
      const expectedKeys = [
        'id', 'work_item_id', 'parent_run_id', 'role', 'status', 'runtime',
        'usd', 'tokens_in', 'tokens_out', 'created_at', 'updated_at',
        'approved_by', 'approval', 'work_item',
      ];
      expect(Object.keys(dto).sort()).toEqual(expectedKeys.sort());
    });

    it('a run with null usd/tokens_in/tokens_out DTO-maps those fields to null, not 0', async () => {
      const id = await insertRun(refsA, { status: 'pending', createdAt: new Date() });
      const dto = await getRun({ pool: appUserPool, principal: refsA }, id);
      expect(dto.usd).toBeNull();
      expect(dto.tokens_in).toBeNull();
      expect(dto.tokens_out).toBeNull();
    });

    it("(CWE-639) B's own run id, from A's principal -> NotFoundError, never a raw pg error", async () => {
      await expect(getRun({ pool: appUserPool, principal: refsA }, refsB.runId)).rejects.toMatchObject({
        name: 'NotFoundError',
      });
    });

    it('a random, well-formed uuid that does not exist -> NotFoundError', async () => {
      await expect(getRun({ pool: appUserPool, principal: refsA }, randomUUID())).rejects.toMatchObject({
        name: 'NotFoundError',
      });
    });

    it('(CWE-755) a malformed id -> NotFoundError before ever reaching Postgres, not a 22P02 crash', async () => {
      await expect(
        getRun({ pool: appUserPool, principal: refsA }, "not-a-uuid' OR '1'='1"),
      ).rejects.toMatchObject({ name: 'NotFoundError' });
    });
  });

  describe('listRuns', () => {
    it('filters by work_item_id and by status', async () => {
      const otherWorkItemId = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'feature', 'internal')`, [
        otherWorkItemId,
        refsA.accountId,
        refsA.repoId,
      ]);
      const now = Date.now();
      const matchId = await insertRun(refsA, { status: 'running', createdAt: new Date(now) });
      await insertRun(refsA, { status: 'succeeded', createdAt: new Date(now - 1000) });
      const otherWorkItemRunId = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'build', 'local', 'running', $4, $4)`,
        [otherWorkItemRunId, refsA.accountId, otherWorkItemId, new Date(now - 2000)],
      );

      const byWorkItem = await listRuns(
        { pool: appUserPool, principal: refsA },
        { workItemId: refsA.workItemId, limit: 50 },
      );
      expect(byWorkItem.data.every((r) => r.work_item_id === refsA.workItemId)).toBe(true);
      expect(byWorkItem.data.some((r) => r.id === otherWorkItemRunId)).toBe(false);

      const byStatus = await listRuns(
        { pool: appUserPool, principal: refsA },
        { status: 'running', workItemId: refsA.workItemId, limit: 50 },
      );
      expect(byStatus.data.map((r) => r.id)).toContain(matchId);
      expect(byStatus.data.every((r) => r.status === 'running')).toBe(true);
    });

    it('pages through rows that share the same created_at with no duplicate and no gap', async () => {
      const workItemId = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'feature', 'internal')`, [
        workItemId,
        refsA.accountId,
        refsA.repoId,
      ]);
      const sameInstant = new Date('2026-02-02T00:00:00.000Z');
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'local', 'succeeded', $5, $5)`,
          [id, refsA.accountId, workItemId, `tie-${i}`, sameInstant],
        );
        ids.push(id);
      }

      const seen: string[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await listRuns(
          { pool: appUserPool, principal: refsA },
          { workItemId, limit: 3, cursor },
        );
        seen.push(...page.data.map((r) => r.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen.sort()).toEqual([...ids].sort());
      expect(new Set(seen).size).toBe(ids.length);
    });

    /**
     * Deferred follow-up for fix round 1's microsecond-precision fix
     * (rows sharing a millisecond used to drop, because the cursor
     * round-tripped through a JS `Date`). The fix already shipped and was
     * verified live; this is the dedicated automated coverage that didn't
     * fit under the size cap at the time. A JS `Date` can't carry
     * sub-millisecond precision, so these go in as SQL text literals.
     */
    it('pages through rows that share a millisecond but differ only in microseconds, with no gap', async () => {
      const workItemId = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'feature', 'internal')`, [
        workItemId,
        refsA.accountId,
        refsA.repoId,
      ]);
      const microTimestamps = [
        '2026-03-03T00:00:00.123111Z',
        '2026-03-03T00:00:00.123555Z',
        '2026-03-03T00:00:00.123999Z',
      ];
      const ids: string[] = [];
      for (const [i, ts] of microTimestamps.entries()) {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'local', 'succeeded', $5::timestamptz, $5::timestamptz)`,
          [id, refsA.accountId, workItemId, `us-${i}`, ts],
        );
        ids.push(id);
      }

      const seen: string[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await listRuns(
          { pool: appUserPool, principal: refsA },
          { workItemId, limit: 2, cursor },
        );
        seen.push(...page.data.map((r) => r.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen.sort()).toEqual([...ids].sort());
      expect(new Set(seen).size).toBe(ids.length);
    });

    /** API-3b (issue #828) criterion 9: the role filter, alone, with status, across a cursor, and for a role nobody has. */
    it('filters by role, together with status and work_item_id, pages with its cursor, and an unknown role answers an empty page with a null cursor', async () => {
      const workItemId = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'feature', 'internal')`, [
        workItemId,
        refsA.accountId,
        refsA.repoId,
      ]);
      // `insertRun` always uses the account's seeded default work item, so every run here (and the
      // account's own seeded run, also role `executor`/status `running`) is scoped out of this test's
      // assertions by `workItemId`, a fresh item this test owns alone.
      async function insertOwnRun(opts: { role: string; status: string; createdAt: Date }): Promise<string> {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'local', $5, $6, $6)`,
          [id, refsA.accountId, workItemId, opts.role, opts.status, opts.createdAt],
        );
        return id;
      }
      const now = Date.now();
      const executorRunning = await insertOwnRun({ role: 'executor', status: 'running', createdAt: new Date(now) });
      const executorSucceeded = await insertOwnRun({ role: 'executor', status: 'succeeded', createdAt: new Date(now - 1000) });
      await insertOwnRun({ role: 'code-reviewer', status: 'running', createdAt: new Date(now - 2000) });
      const olderExecutor1 = await insertOwnRun({ role: 'executor', status: 'running', createdAt: new Date(now - 3000) });
      const olderExecutor2 = await insertOwnRun({ role: 'executor', status: 'running', createdAt: new Date(now - 4000) });

      const byRole = await listRuns({ pool: appUserPool, principal: refsA }, { workItemId, role: 'executor', limit: 50 });
      expect(byRole.data.every((r) => r.role === 'executor')).toBe(true);
      expect(byRole.data.map((r) => r.id).sort()).toEqual([executorRunning, executorSucceeded, olderExecutor1, olderExecutor2].sort());

      const byRoleAndStatus = await listRuns({ pool: appUserPool, principal: refsA }, { workItemId, role: 'executor', status: 'running', limit: 50 });
      expect(byRoleAndStatus.data.every((r) => r.role === 'executor' && r.status === 'running')).toBe(true);
      expect(byRoleAndStatus.data.map((r) => r.id).sort()).toEqual([executorRunning, olderExecutor1, olderExecutor2].sort());

      // role with status and a different work_item_id all applied: this item's runs are excluded entirely.
      const combined = await listRuns(
        { pool: appUserPool, principal: refsA },
        { role: 'executor', status: 'running', workItemId: refsA.workItemId, limit: 50 },
      );
      expect(combined.data.some((r) => [executorRunning, olderExecutor1, olderExecutor2].includes(r.id))).toBe(false);

      // Paging a role filter: three pages of one, no row repeated or skipped.
      const page1 = await listRuns({ pool: appUserPool, principal: refsA }, { workItemId, role: 'executor', status: 'running', limit: 1 });
      expect(page1.data.map((r) => r.id)).toEqual([executorRunning]);
      expect(page1.nextCursor).not.toBeNull();
      const page2 = await listRuns({ pool: appUserPool, principal: refsA }, { workItemId, role: 'executor', status: 'running', limit: 1, cursor: page1.nextCursor! });
      expect(page2.data.map((r) => r.id)).toEqual([olderExecutor1]);
      const page3 = await listRuns({ pool: appUserPool, principal: refsA }, { workItemId, role: 'executor', status: 'running', limit: 1, cursor: page2.nextCursor! });
      expect(page3.data.map((r) => r.id)).toEqual([olderExecutor2]);
      expect(page3.nextCursor).toBeNull();

      const unknown = await listRuns({ pool: appUserPool, principal: refsA }, { workItemId, role: 'not-a-real-role', limit: 50 });
      expect(unknown).toEqual({ data: [], nextCursor: null });
    });
  });

  /** API-3b (issue #828) criterion 10: the run DTO's `work_item` field, from `getRun` and `listRuns` alike. */
  describe('work_item', () => {
    it('a run with a work item that has an issue number and a title returns both, the title cleaned', async () => {
      const workItemId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'feature', 'external', 912, $4)`,
        [workItemId, refsA.accountId, refsA.repoId, '  Runs app:\tshow which   work item \n each run is for  '],
      );
      const id = await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'build', 'local', 'succeeded', now(), now()) RETURNING id`,
        [randomUUID(), refsA.accountId, workItemId],
      ).then((r) => r.rows[0].id as string);
      const dto = await getRun({ pool: appUserPool, principal: refsA }, id);
      expect(dto.work_item).toEqual({ issue_number: 912, title: 'Runs app: show which work item each run is for' });
      const list = await listRuns({ pool: appUserPool, principal: refsA }, { workItemId, limit: 50 });
      expect(list.data.find((r) => r.id === id)?.work_item).toEqual({ issue_number: 912, title: 'Runs app: show which work item each run is for' });
    });

    it('a run with no work item returns work_item: null; a work item with no printable title returns title: null', async () => {
      const noTitle = await admin.query(
        `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'feature', 'external', 42, $4) RETURNING id`,
        [randomUUID(), refsA.accountId, refsA.repoId, '   '],
      ).then((r) => r.rows[0].id as string);
      const withNoTitleItem = await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'build', 'local', 'succeeded', now(), now()) RETURNING id`,
        [randomUUID(), refsA.accountId, noTitle],
      ).then((r) => r.rows[0].id as string);
      const withNoItem = await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
         VALUES ($1, $2, NULL, 'build', 'local', 'succeeded', now(), now()) RETURNING id`,
        [randomUUID(), refsA.accountId],
      ).then((r) => r.rows[0].id as string);

      expect((await getRun({ pool: appUserPool, principal: refsA }, withNoTitleItem)).work_item).toEqual({ issue_number: 42, title: null });
      expect((await getRun({ pool: appUserPool, principal: refsA }, withNoItem)).work_item).toBeNull();
    });
  });

  /** API-3a follow-up (created_at window): listRuns' own `from`/`to`, already-resolved Dates from `packages/api/src/window.ts`. */
  describe('listRuns: created_at window (from/to)', () => {
    /**
     * Captures every `client.query(text, values)` call a `withTenant` client makes while `fn` runs. The pg `Pool`
     * reuses the same underlying client object across separate `connect()` calls once released, so this stashes
     * the TRUE original `query` on the client the first time it's seen (`__capturingBaseQuery`) and always wraps
     * THAT, never a previous call's own wrapper -- otherwise reusing a client N times would nest N wrappers and
     * each real query would be recorded more than once.
     */
    function capturingPool(pool: Pool): { pool: Pool; queries: () => { text: string; values: unknown[] }[] } {
      const calls: { text: string; values: unknown[] }[] = [];
      const real = pool.connect.bind(pool) as () => Promise<PoolClient>;
      const wrapped = Object.create(pool) as Pool;
      wrapped.connect = (async () => {
        const client = await real();
        const withBase = client as unknown as { query: (...a: unknown[]) => unknown; __capturingBaseQuery?: (...a: unknown[]) => unknown };
        const baseQuery = withBase.__capturingBaseQuery ?? withBase.query.bind(client);
        withBase.__capturingBaseQuery = baseQuery;
        withBase.query = (...qArgs: unknown[]) => {
          const [text, values] = qArgs as [unknown, unknown[] | undefined];
          if (typeof text === 'string') calls.push({ text, values: values ?? [] });
          return baseQuery(...qArgs);
        };
        return client;
      }) as Pool['connect'];
      return { pool: wrapped, queries: () => calls };
    }

    function whereClauseOf(text: string): string {
      return /FROM agent_runs\s+WHERE([\s\S]*?)ORDER BY/.exec(text)?.[1] ?? '';
    }

    /** A fresh work item per test, so this describe's broad (unfiltered-by-status) windows never pick up another test's rows. */
    async function freshWorkItem(): Promise<string> {
      const id = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'feature', 'internal')`, [
        id,
        refsA.accountId,
        refsA.repoId,
      ]);
      return id;
    }

    async function seedRunAt(workItemId: string, createdAt: Date, opts: { role?: string } = {}): Promise<string> {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'local', 'succeeded', $5, $5)`,
        [id, refsA.accountId, workItemId, opts.role ?? 'build', createdAt],
      );
      return id;
    }

    it('only runs whose created_at falls in [from, to) come back', async () => {
      const workItemId = await freshWorkItem();
      const inWindow = await seedRunAt(workItemId, new Date('2026-12-05T00:00:00Z'));
      await seedRunAt(workItemId, new Date('2026-11-01T00:00:00Z'));
      await seedRunAt(workItemId, new Date('2026-12-16T00:00:00Z')); // at the exclusive upper bound: left out
      const result = await listRuns(
        { pool: appUserPool, principal: refsA },
        { workItemId, limit: 50, from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') },
      );
      expect(result.data.map((r) => r.id)).toEqual([inWindow]);
    });

    it('composes with role: both narrow together, neither alone would', async () => {
      const workItemId = await freshWorkItem();
      const match = await seedRunAt(workItemId, new Date('2026-12-05T00:00:00Z'), { role: 'executor' });
      await seedRunAt(workItemId, new Date('2026-12-05T00:00:00Z'), { role: 'code-reviewer' }); // right window, wrong role
      await seedRunAt(workItemId, new Date('2026-06-01T00:00:00Z'), { role: 'executor' }); // right role, wrong window
      const result = await listRuns(
        { pool: appUserPool, principal: refsA },
        { workItemId, role: 'executor', limit: 50, from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') },
      );
      expect(result.data.map((r) => r.id)).toEqual([match]);
    });

    it('a deep in-window page still pages correctly: the cursor and the window apply together, no duplicate and no gap', async () => {
      const workItemId = await freshWorkItem();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push(await seedRunAt(workItemId, new Date(Date.parse('2026-12-10T00:00:00Z') - i * 1000)));
      }
      const seen: string[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await listRuns(
          { pool: appUserPool, principal: refsA },
          { workItemId, limit: 2, cursor, from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') },
        );
        seen.push(...page.data.map((r) => r.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(ids);
    });

    it('neither bound given: the emitted SQL has no window or cursor comparison at all, and the existing filters are unchanged', async () => {
      const { pool, queries } = capturingPool(appUserPool);
      await listRuns({ pool, principal: refsA }, { limit: 5 });
      const q = queries().find((c) => c.text.includes('FROM agent_runs'))!;
      const where = whereClauseOf(q.text);
      expect(where).not.toMatch(/created_at/);
      expect(where).toContain('work_item_id = $1::uuid');
      expect(where).toContain('status = $2::text');
      expect(where).toContain('role = $4::text');
    });

    it('a window and a cursor are each a plain, present-only comparison -- never "IS NULL OR", never a cast or function on the column itself', async () => {
      const { pool, queries } = capturingPool(appUserPool);
      await listRuns(
        { pool, principal: refsA },
        {
          limit: 5,
          from: new Date('2026-12-01T00:00:00Z'),
          to: new Date('2026-12-16T00:00:00Z'),
          cursor: { createdAt: '2026-12-10T00:00:00.000000Z', id: randomUUID() },
        },
      );
      const q = queries().find((c) => c.text.includes('FROM agent_runs'))!;
      const where = whereClauseOf(q.text);
      expect(where).toMatch(/created_at >= \$\d+::timestamptz/);
      expect(where).toMatch(/created_at < \$\d+::timestamptz/);
      expect(where).toMatch(/\(created_at, id\) < \(\$\d+::timestamptz, \$\d+::uuid\)/);
      expect(where).not.toMatch(/IS NULL OR \(created_at/);
      expect(where).not.toMatch(/IS NULL OR created_at/);
      expect(where).not.toMatch(/created_at::/);
      expect(where).not.toMatch(/created_at\)/);
      expect(where).not.toContain('AT TIME ZONE');
    });
  });
});

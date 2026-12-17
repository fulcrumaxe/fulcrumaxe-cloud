import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount } from '@fx/db/test/helpers/seed.js';
import { EXPORT_PAGE_SIZE, RUNS_EXPORT_CAP, exportRunRows } from '../../src/runs/exportRuns.js';

/** D#31 API-3a follow-up: `exportRunRows` against a real cluster under RLS (criteria 5-12, 14, 16). */
describe('runs/exportRuns: exportRunRows', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });

  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });

  /** Counts how many pool clients `fn` acquires while it runs. */
  function countedPool(pool: Pool): { pool: Pool; connects: () => number } {
    let n = 0;
    const real = pool.connect.bind(pool);
    const wrapped = Object.create(pool) as Pool;
    wrapped.connect = ((...args: Parameters<Pool['connect']>) => {
      n += 1;
      return (real as (...a: Parameters<Pool['connect']>) => ReturnType<Pool['connect']>)(...args);
    }) as Pool['connect'];
    return { pool: wrapped, connects: () => n };
  }

  /** Drives the generator to completion, returning every row plus the cap-truncation flag it returns. */
  async function collect(ctx: { pool: Pool; principal: { accountId: string; userId: string } }, input: Parameters<typeof exportRunRows>[1]) {
    const gen = exportRunRows(ctx, input);
    const rows = [];
    for (;;) {
      const next = await gen.next();
      if (next.done) return { rows, truncated: next.value };
      rows.push(next.value);
    }
  }

  // packages/db/migrations/0610_work_item_stages.sql's agent_runs_stamp_times trigger forces started_at/ended_at to
  // NULL on INSERT; a run seeded into a terminal status is walked through 'running' first, exactly as the real
  // writer does, so started_at/ended_at come out populated the way a real completed run's do.
  async function seedRun(accountId: string, opts: { role?: string; status?: string; workItemId?: string | null; runtime?: string; createdAt?: Date } = {}): Promise<string> {
    const id = randomUUID();
    const status = opts.status ?? 'succeeded';
    const initial = status === 'pending' || status === 'running' ? status : 'pending';
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, now()))`,
      [id, accountId, opts.workItemId ?? null, opts.role ?? 'executor', opts.runtime ?? 'local', initial, opts.createdAt ?? null],
    );
    if (status !== initial) {
      if (status !== 'running') await admin.query(`UPDATE agent_runs SET status = 'running' WHERE id = $1`, [id]);
      await admin.query(`UPDATE agent_runs SET status = $2 WHERE id = $1`, [id, status]);
    }
    return id;
  }

  let ghRepo = 720_000_000;
  async function seedRepo(accountId: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'acme', 'widgets')`, [
      id,
      accountId,
      ghRepo++,
    ]);
    return id;
  }
  async function seedItem(accountId: string, repoId: string | null, ghNumber: number): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', $4)`,
      [id, accountId, repoId, ghNumber],
    );
    return id;
  }

  it('ordering, paging and per-page tenancy: 2,100 runs come back newest first in pages of 1,000, no duplicate, no gap, across more than one withTenant client', async () => {
    const refs = await seedAccount(admin, randomUUID());
    await admin.query('DELETE FROM agent_runs WHERE account_id = $1', [refs.accountId]); // seedAccount's own default row would otherwise count
    const total = EXPORT_PAGE_SIZE * 2 + 100;
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at)
       SELECT gen_random_uuid(), $1, 'executor', 'local', 'pending', now() - (s || ' seconds')::interval
       FROM generate_series(0, $2::int - 1) AS s`,
      [refs.accountId, total],
    );
    const { pool, connects } = countedPool(appUserPool);
    const { rows, truncated } = await collect({ pool, principal: refs }, {});
    expect(rows).toHaveLength(total);
    expect(new Set(rows.map((r) => r.id)).size).toBe(total);
    const createdAts = rows.map((r) => r.createdAt);
    for (let i = 1; i < createdAts.length; i++) expect(createdAts[i]! <= createdAts[i - 1]!).toBe(true);
    expect(truncated).toBe(false);
    expect(connects()).toBeGreaterThan(1);
  });

  it('a page read is its own withTenant client even for a single short page (one connect, one page)', async () => {
    const refs = await seedAccount(admin, randomUUID());
    const { pool, connects } = countedPool(appUserPool);
    const { rows } = await collect({ pool, principal: refs }, {});
    expect(rows.length).toBeGreaterThan(0);
    expect(connects()).toBe(1);
  });

  it('caps at RUNS_EXPORT_CAP rows and probes one further row: more matching rows -> truncated true; exactly the cap and no more -> false', async () => {
    const over = await seedAccount(admin, randomUUID());
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at)
       SELECT gen_random_uuid(), $1, 'executor', 'local', 'pending', now() - (s || ' seconds')::interval
       FROM generate_series(0, $2::int - 1) AS s`,
      [over.accountId, RUNS_EXPORT_CAP + 4],
    );
    const overResult = await collect({ pool: appUserPool, principal: over }, {});
    expect(overResult.rows).toHaveLength(RUNS_EXPORT_CAP);
    expect(overResult.truncated).toBe(true);

    const exact = await seedAccount(admin, randomUUID());
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at)
       SELECT gen_random_uuid(), $1, 'executor', 'local', 'pending', now() - (s || ' seconds')::interval
       FROM generate_series(0, $2::int - 1) AS s`,
      [exact.accountId, RUNS_EXPORT_CAP - 1],
    );
    const exactResult = await collect({ pool: appUserPool, principal: exact }, {});
    expect(exactResult.rows).toHaveLength(RUNS_EXPORT_CAP);
    expect(exactResult.truncated).toBe(false);
  });

  it('role and status filters narrow the account scope exactly; a run with no work item is left out of a repo filter', async () => {
    const refs = await seedAccount(admin, randomUUID());
    const repoA = await seedRepo(refs.accountId);
    const repoB = await seedRepo(refs.accountId);
    const itemA = await seedItem(refs.accountId, repoA, 1);
    const itemB = await seedItem(refs.accountId, repoB, 2);
    const inA = await seedRun(refs.accountId, { role: 'code-reviewer', status: 'succeeded', workItemId: itemA });
    await seedRun(refs.accountId, { role: 'code-reviewer', status: 'failed', workItemId: itemB });
    await seedRun(refs.accountId, { role: 'executor', status: 'succeeded', workItemId: null });

    const byRoleStatus = await collect({ pool: appUserPool, principal: refs }, { role: 'code-reviewer', status: 'succeeded' });
    expect(byRoleStatus.rows.map((r) => r.id)).toEqual([inA]);

    const byRepo = await collect({ pool: appUserPool, principal: refs }, { repoId: repoA });
    expect(byRepo.rows.map((r) => r.id)).toEqual([inA]);
  });

  it('started_at/ended_at are empty for a run still going; usd, work_item_id and work_item_number read as stored', async () => {
    const refs = await seedAccount(admin, randomUUID());
    const repoId = await seedRepo(refs.accountId);
    const itemId = await seedItem(refs.accountId, repoId, 412);
    const runId = await seedRun(refs.accountId, { status: 'succeeded', workItemId: itemId });
    await admin.query(`UPDATE agent_runs SET usd = 0.4821 WHERE id = $1`, [runId]);
    const runningId = await seedRun(refs.accountId, { status: 'running', workItemId: null });

    const { rows } = await collect({ pool: appUserPool, principal: refs }, {});
    const done = rows.find((r) => r.id === runId)!;
    expect(done.startedAt).toMatch(/Z$/);
    expect(done.endedAt).toMatch(/Z$/);
    expect(done.workItemId).toBe(itemId);
    expect(done.workItemNumber).toBe(412);
    expect(done.usd).toBe(0.4821);

    const running = rows.find((r) => r.id === runningId)!;
    expect(running.startedAt).toBeNull();
    expect(running.endedAt).toBeNull();
    expect(running.workItemId).toBeNull();
    expect(running.workItemNumber).toBeNull();
  });

  it('a runner run with no agent_runs.usd but a recorded api_equivalent_usd: usd is empty, runnerApiEquivalentUsd holds the figure, never the reverse', async () => {
    const refs = await seedAccount(admin, randomUUID());
    const runId = await seedRun(refs.accountId, { runtime: 'runner', status: 'succeeded' });
    await admin.query(
      `INSERT INTO runner_run_usage (account_id, run_id, runner_id, credential_mode, api_equivalent_usd, price_table_version)
       VALUES ($1, $2, $3, 'subscription', 1.2345, 'v1')`,
      [refs.accountId, runId, randomUUID()],
    );
    const { rows } = await collect({ pool: appUserPool, principal: refs }, {});
    const row = rows.find((r) => r.id === runId)!;
    expect(row.usd).toBeNull();
    expect(row.runnerApiEquivalentUsd).toBe(1.2345);
  });

  it("account A's principal never sees account B's runs (RLS)", async () => {
    const a = await seedAccount(admin, randomUUID());
    const b = await seedAccount(admin, randomUUID());
    await admin.query('DELETE FROM agent_runs WHERE account_id = ANY($1)', [[a.accountId, b.accountId]]); // seedAccount's own default rows would otherwise count
    await seedRun(b.accountId, { role: 'code-reviewer' });
    const runA = await seedRun(a.accountId, { role: 'executor' });
    const { rows } = await collect({ pool: appUserPool, principal: a }, {});
    expect(rows.map((r) => r.id)).toEqual([runA]);
  });

  it('its SQL text never mentions decision_receipts, approved_by, tokens_in or parent_run_id, and at most one work_items and one runner_run_usage reference', () => {
    // The SQL text itself, not the module's doc comments: every line but a `//` one, so a comment explaining what
    // the query does NOT do (in words, not SQL) cannot itself trip this check.
    const code = readFileSync(fileURLToPath(new URL('../../src/runs/exportRuns.ts', import.meta.url)), 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    for (const forbidden of ['decision_receipts', 'approved_by', 'tokens_in', 'parent_run_id']) {
      expect(code).not.toContain(forbidden);
    }
    expect(code.match(/work_items/g)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(code.match(/runner_run_usage/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  /**
   * Captures every `client.query(text, values)` call a `withTenant` client makes while `fn` runs. The pg `Pool`
   * reuses the same underlying client object across separate `connect()` calls once released, so this stashes the
   * TRUE original `query` on the client the first time it's seen (`__capturingBaseQuery`) and always wraps THAT,
   * never a previous call's own wrapper -- otherwise reusing a client N times would nest N nested wrappers and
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
    return /FROM agent_runs ar[\s\S]*?WHERE([\s\S]*?)(?:ORDER BY|LIMIT)/.exec(text)?.[1] ?? '';
  }

  describe('created_at window (from/to)', () => {
    it('only rows whose created_at falls in [from, to) come back, composed with role/status', async () => {
      const refs = await seedAccount(admin, randomUUID());
      const inWindow = await seedRun(refs.accountId, { role: 'executor', status: 'succeeded', createdAt: new Date('2026-12-05T00:00:00Z') });
      await seedRun(refs.accountId, { role: 'executor', status: 'succeeded', createdAt: new Date('2026-11-01T00:00:00Z') });
      await seedRun(refs.accountId, { role: 'executor', status: 'succeeded', createdAt: new Date('2026-12-16T00:00:00Z') }); // at the exclusive upper bound
      await seedRun(refs.accountId, { role: 'code-reviewer', status: 'succeeded', createdAt: new Date('2026-12-05T00:00:00Z') }); // wrong role
      const { rows } = await collect(
        { pool: appUserPool, principal: refs },
        { role: 'executor', status: 'succeeded', from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') },
      );
      expect(rows.map((r) => r.id)).toEqual([inWindow]);
    });

    it('a window returns a subset of what the same request without it returns', async () => {
      const refs = await seedAccount(admin, randomUUID());
      await seedRun(refs.accountId, { createdAt: new Date('2026-12-05T00:00:00Z') });
      await seedRun(refs.accountId, { createdAt: new Date('2026-06-01T00:00:00Z') });
      const unwindowed = await collect({ pool: appUserPool, principal: refs }, {});
      const windowed = await collect(
        { pool: appUserPool, principal: refs },
        { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') },
      );
      expect(windowed.rows.length).toBeLessThan(unwindowed.rows.length);
      const unwindowedIds = new Set(unwindowed.rows.map((r) => r.id));
      expect(windowed.rows.every((r) => unwindowedIds.has(r.id))).toBe(true);
    });

    it('neither bound given: the emitted SQL has no window or cursor comparison at all, and the existing filters are unchanged', async () => {
      const refs = await seedAccount(admin, randomUUID());
      const { pool, queries } = capturingPool(appUserPool);
      await collect({ pool, principal: refs }, {});
      const q = queries().find((c) => c.text.includes('SELECT ar.id'))!;
      const where = whereClauseOf(q.text);
      expect(where).not.toMatch(/created_at/);
      expect(where).toContain('ar.status = $1::text');
      expect(where).toContain('ar.role = $2::text');
    });

    it('a window and a cursor are each a plain, present-only comparison -- never "IS NULL OR", never a cast or function on the column itself', async () => {
      const refs = await seedAccount(admin, randomUUID());
      // EXPORT_PAGE_SIZE + a few rows forces a second page, so the second page's query carries a real cursor.
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at)
         SELECT gen_random_uuid(), $1, 'executor', 'local', 'pending', '2026-12-01T00:00:00Z'::timestamptz + (s || ' seconds')::interval
         FROM generate_series(0, $2::int - 1) AS s`,
        [refs.accountId, EXPORT_PAGE_SIZE + 5],
      );
      const { pool, queries } = capturingPool(appUserPool);
      await collect({ pool, principal: refs }, { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-31T00:00:00Z') });
      const pageQueries = queries().filter((c) => c.text.includes('SELECT ar.id'));
      expect(pageQueries.length).toBeGreaterThanOrEqual(2);
      const secondPage = pageQueries[1]!;
      const where = whereClauseOf(secondPage.text);
      expect(where).toMatch(/ar\.created_at >= \$\d+::timestamptz/);
      expect(where).toMatch(/ar\.created_at < \$\d+::timestamptz/);
      expect(where).toMatch(/\(ar\.created_at, ar\.id\) < \(\$\d+::timestamptz, \$\d+::uuid\)/);
      expect(where).not.toMatch(/IS NULL OR \(ar\.created_at/);
      expect(where).not.toMatch(/IS NULL OR ar\.created_at/);
      expect(where).not.toMatch(/ar\.created_at::/);
      expect(where).not.toContain('AT TIME ZONE');
    });

    it('with the cap reached, the probe carries the window, and its parameter numbering matches the page query minus the trailing LIMIT', async () => {
      const refs = await seedAccount(admin, randomUUID());
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at)
         SELECT gen_random_uuid(), $1, 'executor', 'local', 'pending', '2026-12-01T00:00:00Z'::timestamptz + (s || ' seconds')::interval
         FROM generate_series(0, $2::int - 1) AS s`,
        [refs.accountId, RUNS_EXPORT_CAP + 3],
      );
      const { pool, queries } = capturingPool(appUserPool);
      const { rows, truncated } = await collect(
        { pool, principal: refs },
        { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-31T00:00:00Z') },
      );
      expect(rows).toHaveLength(RUNS_EXPORT_CAP);
      expect(truncated).toBe(true);
      const pageQueries = queries().filter((c) => c.text.includes('SELECT ar.id'));
      const probeQueries = queries().filter((c) => c.text.includes('SELECT 1'));
      expect(probeQueries).toHaveLength(1);
      const lastPage = pageQueries[pageQueries.length - 1]!;
      const probe = probeQueries[0]!;
      expect(probe.values.length).toBe(lastPage.values.length - 1); // the probe has no LIMIT param
      const probeWhere = whereClauseOf(probe.text);
      expect(probeWhere).toMatch(/ar\.created_at >= \$\d+::timestamptz/);
      expect(probeWhere).toMatch(/ar\.created_at < \$\d+::timestamptz/);
    });
  });

  it('the (account_id, created_at DESC, id DESC) index exists on agent_runs after migration', async () => {
    const { rows } = await admin.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'agent_runs' AND indexname = 'agent_runs_account_created_idx'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toContain('account_id');
    expect(rows[0]!.indexdef).toContain('created_at');
  });
});

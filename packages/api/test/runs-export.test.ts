import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { redactEventPayload } from '@fx/core/src/events/redact.js';
import { RUNS_EXPORT_CAP } from '@fx/core/src/runs/exportRuns.js';
import { handleApiRequest } from '../src/handler.js';
import { buildOpenApiDocument } from '../src/openapi.js';
import { matchRoute } from '../src/registry.js';
import { SESSION_LIMITS } from '../src/ratelimit/session.js';
import { ROUTES } from '../src/routes/index.js';
import { exportRunsDeps } from '../src/routes/runs.js';
import { displayHint, generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { seedAccountWithMember } from './helpers/seed.js';

/** D#31 API-3a follow-up: `GET /api/v1/runs/export` through the real dispatcher. */
describe('GET /api/v1/runs/export', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let app: Pool;
  let ops: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    app = createPool(process.env.API_DATABASE_URL_APP_USER!);
    ops = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });

  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await adminPool.end();
    await app.end();
    await ops.end();
  });

  afterEach(() => {
    exportRunsDeps.now = (): number => Date.now();
  });

  let ghRepo = 710_000_000;
  async function seedRepo(accountId: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'acme', 'widgets')`, [
      id,
      accountId,
      ghRepo++,
    ]);
    return id;
  }
  async function seedItem(accountId: string, repoId: string | null, title = 'An ordinary title'): Promise<{ id: string; ghNumber: number }> {
    const id = randomUUID();
    const ghNumber = Math.floor(Math.random() * 1_000_000) + 1;
    await admin.query(
      `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, priority, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', 2, $4, $5)`,
      [id, accountId, repoId, ghNumber, title],
    );
    return { id, ghNumber };
  }
  // packages/db/migrations/0610_work_item_stages.sql's agent_runs_stamp_times trigger forces started_at/ended_at to
  // NULL on INSERT (started_at is only ever set by a later UPDATE into 'running'); a run seeded directly into a
  // terminal status is walked through 'running' first, exactly as the real writer does, so started_at/ended_at come
  // out populated the way a real completed run's do.
  async function seedRun(
    accountId: string,
    opts: { role?: string; status?: string; workItemId?: string | null; runtime?: string; usd?: number | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    const status = opts.status ?? 'succeeded';
    const initial = status === 'pending' || status === 'running' ? status : 'pending';
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, usd) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, accountId, opts.workItemId ?? null, opts.role ?? 'executor', opts.runtime ?? 'local', initial, opts.usd ?? null],
    );
    if (status !== initial) {
      if (status !== 'running') await admin.query(`UPDATE agent_runs SET status = 'running' WHERE id = $1`, [id]);
      await admin.query(`UPDATE agent_runs SET status = $2 WHERE id = $1`, [id, status]);
    }
    return id;
  }
  async function mintToken(accountId: string, userId: string, scopes: ('read' | 'corrections:write')[], delegation?: { repoId: string; clientId: string }): Promise<string> {
    const plaintext = generateToken();
    await insertApiToken(app, { accountId, createdBy: userId, tokenHash: hashToken(plaintext), displayHint: displayHint(plaintext), scopes, expiresAt: new Date(Date.now() + 86_400_000), delegation });
    return plaintext;
  }

  const dispatch = (req: Request): Promise<Response> => handleApiRequest(req, app, ops, ROUTES);
  async function asSession(p: string, who: { userId: string; accountId: string }): Promise<Response> {
    const cookie = `${SESSION_COOKIE_NAME}=${await signSession(who)}`;
    return dispatch(new Request(`http://localhost${p}`, { headers: { cookie } }));
  }
  const asToken = (p: string, token: string): Promise<Response> =>
    dispatch(new Request(`http://localhost${p}`, { headers: { authorization: `Bearer ${token}` } }));

  it('matchRoute resolves GET /api/v1/runs/export to exportRuns, never to getRun with id "export"', () => {
    const match = matchRoute(ROUTES, 'GET', '/api/v1/runs/export');
    expect(match?.entry.operationId).toBe('exportRuns');
    expect(match?.params).toEqual({});
  });

  it('the entry declares the exact shape the Spec calls for', () => {
    const entry = ROUTES.find((r) => r.operationId === 'exportRuns')!;
    expect(entry).toMatchObject({
      method: 'GET',
      path: '/api/v1/runs/export',
      principals: ['session', 'token'],
      tokens: ['api', 'delegation'],
      minRole: 'member',
      scope: 'read',
      rateClass: 'read',
      idempotency: 'never',
      startsRun: false,
    });
    expect(entry.sessionLimit).toBe(SESSION_LIMITS.runsExport);
    expect(entry.sessionLimit).toEqual({ name: 'runs-export', account: [{ limit: 5, seconds: 60 }, { limit: 60, seconds: 3600 }] });
    const schema = z.toJSONSchema(entry.querySchema!, { target: 'draft-2020-12' }) as { properties?: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(['from', 'role', 'status', 'to']);
    expect(schema.required ?? []).toEqual([]);
  });

  it('200: text/csv, an attachment filename carrying the filters and the UTC date, and the exact header line', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    exportRunsDeps.now = (): number => Date.parse('2026-12-15T09:00:00Z');
    const noFilters = await asSession('/api/v1/runs/export', { accountId, userId });
    expect(noFilters.status).toBe(200);
    expect(noFilters.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(noFilters.headers.get('content-disposition')).toBe('attachment; filename="runs-all-all-2026-12-15.csv"');
    const text = await noFilters.text();
    expect(text.split('\r\n')[0]).toBe('run_id,role,status,created_at,started_at,ended_at,work_item_id,work_item_number,usd,runner_api_equivalent_usd');

    const filtered = await asSession('/api/v1/runs/export?role=code-reviewer&status=succeeded', { accountId, userId });
    expect(filtered.headers.get('content-disposition')).toBe('attachment; filename="runs-code-reviewer-succeeded-2026-12-15.csv"');
  });

  describe('created_at window (from/to)', () => {
    it('all four filename shapes: neither, both, from only, to only', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      exportRunsDeps.now = (): number => Date.parse('2026-12-20T09:00:00Z');
      const neither = await asSession('/api/v1/runs/export', { accountId, userId });
      expect(neither.headers.get('content-disposition')).toBe('attachment; filename="runs-all-all-2026-12-20.csv"');

      const bothSession = await seedAccountWithMember(admin);
      const both = await asSession('/api/v1/runs/export?from=2026-12-01&to=2026-12-15', bothSession);
      expect(both.headers.get('content-disposition')).toBe('attachment; filename="runs-all-all-2026-12-01-to-2026-12-15.csv"');

      const fromOnlySession = await seedAccountWithMember(admin);
      const fromOnly = await asSession('/api/v1/runs/export?from=2026-12-01', fromOnlySession);
      expect(fromOnly.headers.get('content-disposition')).toBe('attachment; filename="runs-all-all-from-2026-12-01.csv"');

      const toOnlySession = await seedAccountWithMember(admin);
      const toOnly = await asSession('/api/v1/runs/export?to=2026-12-15', toOnlySession);
      expect(toOnly.headers.get('content-disposition')).toBe('attachment; filename="runs-all-all-to-2026-12-15.csv"');
    });

    it('an unparseable from or to is 422 invalid_request naming the field; from at or after to is 422 invalid_window', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const badFrom = await asSession('/api/v1/runs/export?from=not-a-date', { accountId, userId });
      expect(badFrom.status).toBe(422);
      const badFromBody = (await badFrom.json()) as { error: { code: string }; details?: { path: string; code: string }[] };
      expect(badFromBody.error.code).toBe('invalid_request');
      expect(badFromBody.details).toEqual([{ path: 'from', code: 'invalid_string' }]);

      const badOrderSession = await seedAccountWithMember(admin);
      const badOrder = await asSession('/api/v1/runs/export?from=2026-12-16&to=2026-12-15', badOrderSession);
      expect(badOrder.status).toBe(422);
      expect(((await badOrder.json()) as { error: { code: string } }).error.code).toBe('invalid_window');
    });

    // created_at is immutable after insert (packages/db/migrations/0642_agent_runs_writer.sql), so every run
    // below is inserted directly with the created_at it needs, never seeded then updated.
    async function seedRunAt(accountId: string, createdAt: string, opts: { role?: string; status?: string } = {}): Promise<string> {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at) VALUES ($1, $2, $3, 'local', $4, $5)`,
        [id, accountId, opts.role ?? 'executor', opts.status ?? 'succeeded', createdAt],
      );
      return id;
    }

    it('only rows whose created_at falls in the window are returned, composed with role/status', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const inWindow = await seedRunAt(accountId, '2026-12-05T00:00:00Z', { role: 'executor', status: 'succeeded' });
      await seedRunAt(accountId, '2026-11-01T00:00:00Z', { role: 'executor', status: 'succeeded' });
      await seedRunAt(accountId, '2026-12-05T00:00:00Z', { role: 'code-reviewer', status: 'succeeded' });

      const res = await asSession('/api/v1/runs/export?from=2026-12-01&to=2026-12-15&role=executor&status=succeeded', { accountId, userId });
      expect(res.status).toBe(200);
      const text = await res.text();
      const rows = text.trimEnd().split('\r\n').slice(1);
      expect(rows.map((r) => r.split(',')[0])).toEqual([inWindow]);
    });

    it('a to=YYYY-MM-DD covers through the end of that UTC day: a run at 23:59:59 on the picked day is included', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const lateOnDay = await seedRunAt(accountId, '2026-12-15T23:59:59.999Z');
      const res = await asSession('/api/v1/runs/export?to=2026-12-15', { accountId, userId });
      const rows = (await res.text()).trimEnd().split('\r\n').slice(1);
      expect(rows.map((r) => r.split(',')[0])).toEqual([lateOnDay]);
    });

    it('a complete windowed export (every matching row returned) never emits the trailing # line', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      await seedRunAt(accountId, '2026-12-05T00:00:00Z');
      const res = await asSession('/api/v1/runs/export?from=2026-12-01&to=2026-12-15', { accountId, userId });
      const text = await res.text();
      expect(text).not.toContain('#');
    });

    it('a window with the cap reached: the trailing # line names the window, not the generic wording', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at)
         SELECT gen_random_uuid(), $1, 'executor', 'local', 'succeeded', '2026-12-01T00:00:00Z'::timestamptz + (s || ' seconds')::interval
         FROM generate_series(0, $2::int - 1) AS s`,
        [accountId, RUNS_EXPORT_CAP + 5],
      );
      const res = await asSession('/api/v1/runs/export?from=2026-12-01&to=2026-12-31', { accountId, userId });
      const lines = (await res.text()).trimEnd().split('\r\n');
      expect(lines[lines.length - 1]).toBe(
        `# truncated: the newest ${RUNS_EXPORT_CAP} runs created 2026-12-01 to 2026-12-31 are listed; older matching runs in this window were left out.`,
      );
    });

    it('the OpenAPI document documents the 422s and the window in the description and filename header', () => {
      const doc = buildOpenApiDocument(ROUTES);
      const op = (doc.paths['/api/v1/runs/export'] as {
        get: { description: string; responses: Record<string, { description: string }> };
      }).get;
      expect(op.description).not.toContain('there is no `created_from`/`created_to`');
      expect(op.description).toContain('from');
      expect(op.responses['422']!.description).toContain('invalid_request');
      expect(op.responses['422']!.description).toContain('invalid_window');
    });
  });

  it('each cell reads as the Spec says: ids, stored role/status, ISO UTC times, work item number, usd as stored', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const repoId = await seedRepo(accountId);
    const item = await seedItem(accountId, repoId);
    const runId = await seedRun(accountId, { role: 'code-reviewer', status: 'succeeded', workItemId: item.id, usd: 0.4821 });
    const text = await (await asSession('/api/v1/runs/export', { accountId, userId })).text();
    const [, row] = text.split('\r\n');
    const cells = row!.split(',');
    expect(cells[0]).toBe(runId);
    expect(cells[1]).toBe('code-reviewer');
    expect(cells[2]).toBe('succeeded');
    expect(cells[3]).toMatch(/Z$/);
    expect(cells[4]).toMatch(/Z$/);
    expect(cells[5]).toMatch(/Z$/);
    expect(cells[6]).toBe(item.id);
    expect(cells[7]).toBe(String(item.ghNumber));
    expect(cells[8]).toBe('0.4821');
    expect(cells[9]).toBe('');
  });

  it('a run still going has empty started_at/ended_at, never null or the created_at value; a run with no work item has empty work_item cells', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    await seedRun(accountId, { status: 'running', workItemId: null });
    const text = await (await asSession('/api/v1/runs/export', { accountId, userId })).text();
    const [, row] = text.split('\r\n');
    const cells = row!.split(',');
    expect(cells[4]).toBe('');
    expect(cells[5]).toBe('');
    expect(cells[6]).toBe('');
    expect(cells[7]).toBe('');
  });

  it('a runner run with no agent_runs.usd but a recorded api_equivalent_usd: usd is empty, runner_api_equivalent_usd is the figure, never swapped', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const runId = await seedRun(accountId, { runtime: 'runner', usd: null });
    await admin.query(
      `INSERT INTO runner_run_usage (account_id, run_id, runner_id, credential_mode, api_equivalent_usd, price_table_version)
       VALUES ($1, $2, $3, 'subscription', 1.2345, 'v1')`,
      [accountId, runId, randomUUID()],
    );
    const text = await (await asSession('/api/v1/runs/export', { accountId, userId })).text();
    const [, row] = text.split('\r\n');
    const cells = row!.split(',');
    expect(cells[8]).toBe('');
    expect(cells[9]).toBe('1.2345');
  });

  it('role and status filter exactly as GET /api/v1/runs does', async () => {
    // Session cap is 5 a minute per account (SESSION_LIMITS.runsExport): one fresh account keeps this test's five
    // calls inside that budget.
    const { accountId, userId } = await seedAccountWithMember(admin);
    await seedRun(accountId, { role: 'code-reviewer', status: 'succeeded' });
    await seedRun(accountId, { role: 'code-reviewer', status: 'failed' });
    await seedRun(accountId, { role: 'executor', status: 'succeeded' });
    await seedRun(accountId, { role: 'executor', status: 'failed' });
    const rowCount = async (qs: string) => {
      const text = await (await asSession(`/api/v1/runs/export${qs}`, { accountId, userId })).text();
      return text.trimEnd().split('\r\n').length - 1;
    };
    expect(await rowCount('?role=code-reviewer&status=succeeded')).toBe(1);
    expect(await rowCount('?role=code-reviewer&status=failed')).toBe(1);
    expect(await rowCount('?role=executor&status=succeeded')).toBe(1);
    expect(await rowCount('?role=executor&status=failed')).toBe(1);
    expect(await rowCount('')).toBe(4);
  });

  it('a role or status value no run has answers 200 with the header line and no rows', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    await seedRun(accountId, { role: 'code-reviewer', status: 'succeeded' });
    const none = await asSession('/api/v1/runs/export?status=no-such-status', { accountId, userId });
    expect(none.status).toBe(200);
    const text = await none.text();
    expect(text).toBe('run_id,role,status,created_at,started_at,ended_at,work_item_id,work_item_number,usd,runner_api_equivalent_usd\r\n');
  });

  it('a work item title that reads as a formula, and run events holding agent output, never reach the body', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const item = await seedItem(accountId, null, '=HYPERLINK("http://evil","x")');
    const runId = await seedRun(accountId, { workItemId: item.id });
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'agent.output', $3)`, [
      accountId,
      runId,
      JSON.stringify(redactEventPayload({ text: 'SENTINEL tool output sk-ant-api03-FAKE' })),
    ]);
    const text = await (await asSession('/api/v1/runs/export', { accountId, userId })).text();
    expect(text).not.toContain('HYPERLINK');
    expect(text).not.toContain('SENTINEL');
    expect(text).not.toContain('evil');
    expect(text).not.toContain('approved_by');
  });

  it('a delegation token bound to repo R exports only runs whose work item is in R; a run with no work item is left out', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin, { role: 'owner' });
    const repoR = await seedRepo(accountId);
    const repoOther = await seedRepo(accountId);
    const itemR = await seedItem(accountId, repoR);
    const itemOther = await seedItem(accountId, repoOther);
    const inR = await seedRun(accountId, { workItemId: itemR.id });
    await seedRun(accountId, { workItemId: itemOther.id });
    await seedRun(accountId, { workItemId: null });
    const token = await mintToken(accountId, userId, ['read'], { repoId: repoR, clientId: 'walk' });
    const res = await asToken('/api/v1/runs/export', token);
    expect(res.status).toBe(200);
    const text = await res.text();
    const rows = text.trimEnd().split('\r\n').slice(1);
    expect(rows.map((r) => r.split(',')[0])).toEqual([inR]);
  });

  it("account A's session never sees any of account B's runs", async () => {
    const a = await seedAccountWithMember(admin);
    const b = await seedAccountWithMember(admin);
    await seedRun(b.accountId, { role: 'code-reviewer' });
    await seedRun(a.accountId, { role: 'executor' });
    const text = await (await asSession('/api/v1/runs/export', a)).text();
    const rows = text.trimEnd().split('\r\n').slice(1);
    expect(rows.every((r) => r.includes('executor'))).toBe(true);
    expect(rows).toHaveLength(1);
  });

  it('a token without read scope is refused', async () => {
    const { accountId, userId } = await seedAccountWithMember(admin);
    const token = await mintToken(accountId, userId, ['corrections:write']);
    const res = await asToken('/api/v1/runs/export', token);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('insufficient_scope');
  });

  it('the OpenAPI document lists exportRuns with a text/csv response naming the cap, the columns and the trailing-line rule', () => {
    const doc = buildOpenApiDocument(ROUTES);
    const op = (doc.paths['/api/v1/runs/export'] as { get: { responses: { '200': { content: Record<string, { schema: { description: string } }> } } } }).get;
    const content = op.responses['200'].content;
    expect(Object.keys(content)).toEqual(['text/csv; charset=utf-8']);
    const description = content['text/csv; charset=utf-8']!.schema.description;
    expect(description).toContain('10,000');
    expect(description).toContain('run_id,role,status,created_at,started_at,ended_at,work_item_id,work_item_number,usd,runner_api_equivalent_usd');
    expect(description).toContain('#');
  });
});

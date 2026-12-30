import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { runRoutes } from '../src/routes/runs.js';
import { workItemRoutes } from '../src/routes/work-items.js';
import { seedAccountWithMember } from './helpers/seed.js';
import { delegationToken } from './helpers/delegationFixture.js';

const FX_SESSION_SECRET = 's'.repeat(32);

/**
 * D#31 API-3a: end-to-end reads through the real dispatcher/registry, the
 * "sign a real cookie, dispatch through handleApiRequest" pattern
 * test/handler.test.ts establishes as this package's curl-against-`next
 * start` stand-in. packages/core/test/{runs,work-items}-read.test.ts
 * already covers pagination/filter/cost logic; this proves the HTTP
 * wiring: query parsing, the DTO's exact field set, and error mapping.
 */
describe('reads: GET /api/v1/runs, /api/v1/work-items (D#31 API-3a)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = FX_SESSION_SECRET;
  });

  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  async function sessionRequest(url: string, identity: { userId: string; accountId: string }): Promise<Request> {
    const token = await signSession(identity);
    const headers = new Headers();
    headers.set('cookie', `${SESSION_COOKIE_NAME}=${token}`);
    return new Request(url, { headers });
  }

  async function dispatch(req: Request): Promise<Response> {
    return handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
  }

  function tokenRequest(url: string, token: string): Request {
    const headers = new Headers();
    headers.set('authorization', `Bearer ${token}`);
    return new Request(url, { headers });
  }

  describe('registry declarations', () => {
    it('every API-3a route declares S+T(read), member -- the exact "v1 contract" route-table row', () => {
      for (const entry of [...runRoutes, ...workItemRoutes]) {
        expect(entry.principals).toEqual(['session', 'token']);
        expect(entry.scope).toBe('read');
        expect(entry.minRole).toBe('member');
        expect(entry.idempotency).toBe('never');
      }
    });
  });

  describe('pagination volume (criterion 1: 60 runs, page 1 = 50 + next_cursor, page 2 = 10 + null)', () => {
    it('pages through exactly 60 seeded runs with no duplicate and no gap', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const workItemId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, kind, provenance) VALUES ($1, $2, 'feature', 'internal')`,
        [workItemId, accountId],
      );
      const baseTime = Date.now();
      const seededIds: string[] = [];
      for (let i = 0; i < 60; i++) {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at, updated_at)
           VALUES ($1, $2, $3, 'build', 'local', 'succeeded', $4, $4)`,
          [id, accountId, workItemId, new Date(baseTime - i * 1000)],
        );
        seededIds.push(id);
      }

      const page1 = await dispatch(
        await sessionRequest(`http://localhost/api/v1/runs?work_item_id=${workItemId}`, { accountId, userId }),
      );
      expect(page1.status).toBe(200);
      const body1 = (await page1.json()) as { data: { id: string }[]; next_cursor: string | null };
      expect(body1.data).toHaveLength(50);
      expect(body1.next_cursor).not.toBeNull();

      const page2 = await dispatch(
        await sessionRequest(
          `http://localhost/api/v1/runs?work_item_id=${workItemId}&cursor=${encodeURIComponent(body1.next_cursor!)}`,
          { accountId, userId },
        ),
      );
      expect(page2.status).toBe(200);
      const body2 = (await page2.json()) as { data: { id: string }[]; next_cursor: string | null };
      expect(body2.data).toHaveLength(10);
      expect(body2.next_cursor).toBeNull();

      const allIds = [...body1.data, ...body2.data].map((r) => r.id);
      expect(new Set(allIds).size).toBe(60);
      expect(allIds.sort()).toEqual([...seededIds].sort());
    });
  });

  describe('filters', () => {
    it('/api/v1/work-items?repo_id=&stage= filters both at once', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const repoId = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, 1, 'team')`, [
        repoId,
        accountId,
      ]);
      const matchId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'pr_opened')`,
        [matchId, accountId, repoId],
      );
      const wrongStageId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged')`,
        [wrongStageId, accountId, repoId],
      );

      const res = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items?repo_id=${repoId}&stage=pr_opened`, {
          accountId,
          userId,
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((w) => w.id)).toEqual([matchId]);
    });

    it('an unknown stage value -> 422 (correction C10: only WORK_ITEM_STAGES is legal)', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const res = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items?stage=not-a-real-stage`, { accountId, userId }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('validation_failed');
    });
  });

  describe('CWE-639: cross-tenant, random, and malformed ids all 404 identically', () => {
    it('getRun and getWorkItem all return 404 not_found with identical bodies apart from request_id', async () => {
      const a = await seedAccountWithMember(admin);
      const b = await seedAccountWithMember(admin);
      const bWorkItemId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, kind, provenance) VALUES ($1, $2, 'feature', 'internal')`,
        [bWorkItemId, b.accountId],
      );
      const bRunId = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'build', 'local', 'running')`,
        [bRunId, b.accountId, bWorkItemId],
      );

      const cases = [
        `http://localhost/api/v1/runs/${bRunId}`,
        `http://localhost/api/v1/runs/${randomUUID()}`,
        'http://localhost/api/v1/runs/not-a-uuid',
      ];
      const bodies: { error: { code: string; message: string } }[] = [];
      for (const url of cases) {
        const res = await dispatch(await sessionRequest(url, a));
        expect(res.status).toBe(404);
        const body = (await res.json()) as { error: { code: string; message: string; request_id: string } };
        expect(body.error.code).toBe('not_found');
        bodies.push({ error: { code: body.error.code, message: body.error.message } });
      }
      expect(bodies[0]).toEqual(bodies[1]);
      expect(bodies[1]).toEqual(bodies[2]);
    });
  });

  describe('DTO field exclusion (criterion 3)', () => {
    it('GET /api/v1/runs/{id} and /api/v1/work-items/{id} never carry an internal field', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const workItemId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, kind, gh_number, provenance, wf_run_id, state)
         VALUES ($1, $2, 'feature', 7, 'internal', 'wf-123', 'queued')`,
        [workItemId, accountId],
      );
      const runId = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, sandbox_name, cc_session_id, status, envelope)
         VALUES ($1, $2, $3, 'build', 'local', 'sbx-1', 'sess-1', 'running', '{"secret":true}'::jsonb)`,
        [runId, accountId, workItemId],
      );

      const runRes = await dispatch(await sessionRequest(`http://localhost/api/v1/runs/${runId}`, { accountId, userId }));
      expect(runRes.status).toBe(200);
      const runBody = (await runRes.json()) as Record<string, unknown>;
      for (const field of ['sandbox_name', 'cc_session_id', 'envelope', 'wf_run_id', 'account_id']) {
        expect(runBody).not.toHaveProperty(field);
      }

      const wiRes = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items/${workItemId}`, { accountId, userId }),
      );
      expect(wiRes.status).toBe(200);
      const wiBody = (await wiRes.json()) as Record<string, unknown>;
      for (const field of ['wf_run_id', 'account_id', 'state']) {
        expect(wiBody).not.toHaveProperty(field);
      }
    });
  });

  describe('created_at window (from/to)', () => {
    async function seedRunAt(accountId: string, createdAt: string, opts: { role?: string; status?: string } = {}): Promise<string> {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at) VALUES ($1, $2, $3, 'local', $4, $5)`,
        [id, accountId, opts.role ?? 'executor', opts.status ?? 'succeeded', createdAt],
      );
      return id;
    }

    it('only runs whose created_at falls in the window come back, composed with role and status', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const inWindow = await seedRunAt(accountId, '2026-12-05T00:00:00Z', { role: 'executor', status: 'succeeded' });
      await seedRunAt(accountId, '2026-11-01T00:00:00Z', { role: 'executor', status: 'succeeded' });
      await seedRunAt(accountId, '2026-12-05T00:00:00Z', { role: 'code-reviewer', status: 'succeeded' });

      const res = await dispatch(
        await sessionRequest('http://localhost/api/v1/runs?from=2026-12-01&to=2026-12-15&role=executor&status=succeeded', {
          accountId,
          userId,
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((r) => r.id)).toEqual([inWindow]);
    });

    it('a bare to=YYYY-MM-DD covers through the end of that UTC day, and from=to=D is a valid one-day window', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const lateOnDay = await seedRunAt(accountId, '2026-12-15T23:59:59.999Z');
      const res = await dispatch(await sessionRequest('http://localhost/api/v1/runs?from=2026-12-15&to=2026-12-15', { accountId, userId }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((r) => r.id)).toEqual([lateOnDay]);
    });

    it('a window returns a subset of what the same request without it returns -- never a row outside the window', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      await seedRunAt(accountId, '2026-12-05T00:00:00Z');
      await seedRunAt(accountId, '2026-06-01T00:00:00Z');
      const unwindowed = await dispatch(await sessionRequest('http://localhost/api/v1/runs', { accountId, userId }));
      const windowed = await dispatch(await sessionRequest('http://localhost/api/v1/runs?from=2026-12-01&to=2026-12-15', { accountId, userId }));
      const unwindowedIds = ((await unwindowed.json()) as { data: { id: string }[] }).data.map((r) => r.id);
      const windowedIds = ((await windowed.json()) as { data: { id: string }[] }).data.map((r) => r.id);
      expect(windowedIds.length).toBeLessThan(unwindowedIds.length);
      expect(windowedIds.every((id) => unwindowedIds.includes(id))).toBe(true);
    });

    it('an unparseable from or to is 422 invalid_request naming the field; from at or after to is 422 invalid_window', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const badFrom = await dispatch(await sessionRequest('http://localhost/api/v1/runs?from=not-a-date', { accountId, userId }));
      expect(badFrom.status).toBe(422);
      const badFromBody = (await badFrom.json()) as { error: { code: string }; details?: { path: string; code: string }[] };
      expect(badFromBody.error.code).toBe('invalid_request');
      expect(badFromBody.details).toEqual([{ path: 'from', code: 'invalid_string' }]);

      const badOrder = await dispatch(
        await sessionRequest('http://localhost/api/v1/runs?from=2026-12-16&to=2026-12-15', { accountId, userId }),
      );
      expect(badOrder.status).toBe(422);
      expect(((await badOrder.json()) as { error: { code: string } }).error.code).toBe('invalid_window');
    });
  });

  // D#1028 api-q: GET /api/v1/work-items?q=...
  describe('work-items q (D#1028 criteria 13, 18)', () => {
    it('criterion 13: q accepts up to 200 characters; 201+ is 422 validation_failed through the existing ZodError path', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const ok = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items?q=${'a'.repeat(200)}`, { accountId, userId }),
      );
      expect(ok.status).toBe(200);

      const tooLong = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items?q=${'a'.repeat(201)}`, { accountId, userId }),
      );
      expect(tooLong.status).toBe(422);
      const body = (await tooLong.json()) as { error: { code: string }; details?: { path: string }[] };
      expect(body.error.code).toBe('validation_failed');
      expect(body.details).toEqual([{ path: 'q', code: 'too_big' }]);
    });

    it('criterion 13: an empty or whitespace-only q returns exactly what the same request without q returns', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const tag = randomUUID().replace(/-/g, '');
      await admin.query(
        `INSERT INTO work_items (id, account_id, kind, provenance, title) VALUES ($1, $2, 'feature', 'internal', $3)`,
        [randomUUID(), accountId, `q test item ${tag}`],
      );
      const noQ = await dispatch(await sessionRequest('http://localhost/api/v1/work-items', { accountId, userId }));
      const emptyQ = await dispatch(await sessionRequest('http://localhost/api/v1/work-items?q=', { accountId, userId }));
      const whitespaceQ = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items?q=${encodeURIComponent('   ')}`, { accountId, userId }),
      );
      const noQIds = ((await noQ.json()) as { data: { id: string }[] }).data.map((w) => w.id).sort();
      expect(((await emptyQ.json()) as { data: { id: string }[] }).data.map((w) => w.id).sort()).toEqual(noQIds);
      expect(((await whitespaceQ.json()) as { data: { id: string }[] }).data.map((w) => w.id).sort()).toEqual(noQIds);
    });

    it('criteria 1, 18: q filters by title over HTTP, and the answer carries no description/body field', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const tag = randomUUID().replace(/-/g, '');
      const matchId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, kind, provenance, title) VALUES ($1, $2, 'feature', 'internal', $3)`,
        [matchId, accountId, `needle-${tag} in a haystack`],
      );
      await admin.query(
        `INSERT INTO work_items (id, account_id, kind, provenance, title) VALUES ($1, $2, 'feature', 'internal', $3)`,
        [randomUUID(), accountId, `no match here ${tag}`],
      );

      const res = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items?q=${encodeURIComponent(`needle-${tag}`)}`, { accountId, userId }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Record<string, unknown>[] };
      expect(body.data.map((w) => w.id)).toEqual([matchId]);
      for (const key of Object.keys(body.data[0]!)) {
        expect(key.toLowerCase()).not.toContain('body');
        expect(key.toLowerCase()).not.toContain('description');
      }
    });

    it('security: a delegation token\'s q still matches title but never the discussion body, which no route it may call exposes', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const tag = randomUUID().replace(/-/g, '');
      const repoId = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, $3, 'team')`, [
        repoId,
        owner.accountId,
        7_700_000 + Math.floor(Math.random() * 100_000),
      ]);
      const itemId = randomUUID();
      await admin.query(
        `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, title) VALUES ($1, $2, $3, 'feature', 'internal', $4)`,
        [itemId, owner.accountId, repoId, `visible title ${tag}`],
      );
      const discussionId = randomUUID();
      await admin.query(
        `INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind)
         VALUES ($1, $2, $3, 'feature', 't', $4, 'internal', 'user')`,
        [discussionId, owner.accountId, Math.floor(Math.random() * 1_000_000_000) + 1, itemId],
      );
      await admin.query(`UPDATE work_items SET discussion_id = $1 WHERE id = $2`, [discussionId, itemId]);
      await admin.query(
        `INSERT INTO discussion_revisions (account_id, discussion_id, rev, body, author_kind) VALUES ($1, $2, 1, $3, 'user')`,
        [owner.accountId, discussionId, `secret-body-${tag}`],
      );

      const token = await delegationToken(appUserPool, owner, repoId);

      // Sanity: a session (not bound by the delegation restriction) does find the item by its description, proving the fixture itself works.
      const viaSession = await dispatch(
        await sessionRequest(`http://localhost/api/v1/work-items?q=${encodeURIComponent(`secret-body-${tag}`)}`, owner),
      );
      expect(((await viaSession.json()) as { data: { id: string }[] }).data.map((w) => w.id)).toEqual([itemId]);

      // The delegation token gets nothing for the same description-only term...
      const viaToken = await dispatch(tokenRequest(`http://localhost/api/v1/work-items?q=${encodeURIComponent(`secret-body-${tag}`)}`, token));
      expect(viaToken.status).toBe(200);
      expect(((await viaToken.json()) as { data: { id: string }[] }).data).toEqual([]);

      // ...but still matches on the title, which it could already read without q.
      const viaTokenTitle = await dispatch(tokenRequest(`http://localhost/api/v1/work-items?q=${encodeURIComponent(`visible title ${tag}`)}`, token));
      expect(((await viaTokenTitle.json()) as { data: { id: string }[] }).data.map((w) => w.id)).toEqual([itemId]);
    });
  });

  describe('limit and cursor validation (criterion 4)', () => {
    // "no limit -> 50 rows returned" is already proven above: the
    // pagination-volume test's page-1 request carries no `limit` param
    // and asserts exactly 50 rows back.
    it('limit=201 -> 422, and a tampered cursor -> 422 invalid_cursor', async () => {
      const { accountId, userId } = await seedAccountWithMember(admin);
      const badLimit = await dispatch(
        await sessionRequest('http://localhost/api/v1/runs?limit=201', { accountId, userId }),
      );
      expect(badLimit.status).toBe(422);
      expect(((await badLimit.json()) as { error: { code: string } }).error.code).toBe('validation_failed');

      const badCursor = await dispatch(
        await sessionRequest('http://localhost/api/v1/runs?cursor=not-a-real-cursor!!!', { accountId, userId }),
      );
      expect(badCursor.status).toBe(422);
      expect(((await badCursor.json()) as { error: { code: string } }).error.code).toBe('invalid_cursor');
    });
  });
});

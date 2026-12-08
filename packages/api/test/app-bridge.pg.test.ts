import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppManifest } from '../../app-manifest/src/manifest.js';
import { AppBridgeStore, BRIDGE_CALLS_PER_DAY } from '@fx/db/src/appBridge.js';
import { AppCatalog } from '@fx/db/src/appCatalog.js';
import { PgBundleStore } from '@fx/db/src/appBlobs.js';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { resolveSurfaces } from '@fx/features/src/surfaces.js';
import { APP_SCOPES } from '../../app-manifest/src/manifest.js';
import { bridgeDeps } from '../src/appBridge/bridge.js';
import { OP_TABLE, TOKEN_SCOPE_OF, opRow, validateOpTable, type OpRow } from '../src/appBridge/ops.js';
import { handleApiRequest } from '../src/handler.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { ROUTES } from '../src/routes/index.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { seedAccountWithMember, seedUser, type SeedAccountOptions } from './helpers/seed.js';

interface Who {
  accountId: string;
  userId: string;
}
interface Err {
  error: { code: string; message: string; request_id: string };
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const READS = ['runs:read', 'work_items:read', 'repos:read', 'discussions:read'];
const WRITES = ['work_items:write', 'runs:cancel', 'comments:write'];

/** D#473 FA-05a: the apps bridge endpoint through the real dispatcher on real Postgres, one control at a time. */
describe('apps bridge [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  const realSurfaceOf = surfaceGateDeps.surfaceOf;
  const realRead = surfaceGateDeps.read;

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
    await adminPool.end();
    await platformOpsPool.end();
    await appUserPool.end();
  });
  afterEach(() => {
    bridgeDeps.limits = undefined;
    bridgeDeps.dailyCap = BRIDGE_CALLS_PER_DAY;
    bridgeDeps.routes = () => ROUTES;
    surfaceGateDeps.surfaceOf = realSurfaceOf;
    surfaceGateDeps.read = realRead;
    vi.restoreAllMocks();
  });

  const post = async (who: Who | string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> => {
    const h = new Headers(headers);
    if (typeof who === 'string') h.set('authorization', `Bearer ${who}`);
    else h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who)}`);
    h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`http://localhost/api/v1${path}`, { method: 'POST', headers: h, body: JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  };
  const get = async (who: Who, path: string): Promise<Response> =>
    handleApiRequest(
      new Request(`http://localhost/api/v1${path}`, { headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` } }),
      appUserPool,
      platformOpsPool,
      ROUTES,
    );

  const account = (o: SeedAccountOptions & { role?: 'owner' | 'admin' | 'member' } = {}) => seedAccountWithMember(admin, { role: 'owner', ...o });
  async function member(accountId: string, role: 'member' | 'admin'): Promise<Who> {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [accountId, userId, role]);
    return { accountId, userId };
  }
  interface Inst {
    installId: string;
    appId: string;
    hash: string;
  }
  /** An installed app with its approved scopes, made through the catalogue wrapper (FA-03's owner routes are not on main yet). */
  async function install(w: Who, scopes: string[]): Promise<Inst> {
    await admin.query(`SELECT set_config('app.account_id', $1, false)`, [w.accountId]);
    try {
      const tag = randomUUID();
      const text = `<html>${tag}</html>`;
      await new PgBundleStore(admin).put(new TextEncoder().encode(text), 'text/html; charset=utf-8');
      const cat = new AppCatalog(admin);
      const appId = await cat.create(`Board ${tag.slice(0, 8)}`, w.userId, 99);
      const manifest = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'index.html', scopes } as AppManifest;
      const hash = sha(`bundle ${tag}`);
      await cat.createVersion(appId, w.userId, { version: '1.0.0', manifest, bundleSha256: hash, files: [{ path: 'index.html', sha256: sha(text), contentType: 'text/html; charset=utf-8' }] });
      await cat.install(appId, w.userId, hash, scopes);
      const { rows } = await admin.query<{ id: string }>(`SELECT id FROM app_installs WHERE app_id = $1`, [appId]);
      return { installId: rows[0]!.id, appId, hash };
    } finally {
      await admin.query(`SELECT set_config('app.account_id', '', false)`);
    }
  }
  const act = async <T>(accountId: string, fn: () => Promise<T>): Promise<T> => {
    await admin.query(`SELECT set_config('app.account_id', $1, false)`, [accountId]);
    try {
      return await fn();
    } finally {
      await admin.query(`SELECT set_config('app.account_id', '', false)`);
    }
  };
  const call = (w: Who, i: Inst, op: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    post(w, `/app-installs/${i.installId}/calls`, { op, args, bundle_sha256: i.hash, ...extra });
  const code = async (res: Response): Promise<string> => ((await res.json()) as Err).error.code;
  const rows = async (accountId: string, where = 'true') =>
    (await admin.query(`SELECT * FROM app_bridge_calls WHERE account_id = $1 AND ${where} ORDER BY id`, [accountId])).rows;
  const item = async (accountId: string): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, kind, provenance, stage, priority) VALUES ($1, $2, 'feature', 'internal', 'triaged', 2)`, [id, accountId]);
    return id;
  };
  const priorityOf = async (id: string): Promise<number> => (await admin.query(`SELECT priority FROM work_items WHERE id = $1`, [id])).rows[0].priority;

  describe('C1 the endpoint and the install lookup', () => {
    it('a bearer token is refused with session_required, a call from a session works', async () => {
      const o = await account();
      const i = await install(o, READS);
      const plaintext = generateToken();
      await insertApiToken(appUserPool, { accountId: o.accountId, createdBy: o.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...x', scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
      const refused = await post(plaintext, `/app-installs/${i.installId}/calls`, { op: 'runs.list', args: {}, bundle_sha256: i.hash });
      expect(refused.status).toBe(403);
      expect(await code(refused)).toBe('session_required');
      const ok = await call(o, i, 'runs.list');
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ result: { data: [] } });
    });

    it("another account's real install id answers exactly as a random uuid does, and its audit row lands under the caller with no app and no install", async () => {
      const a = await account();
      const b = await account();
      const theirs = await install(b, READS);
      const mine = await install(a, READS);
      const real = await post(a, `/app-installs/${theirs.installId}/calls`, { op: 'runs.list', args: {}, bundle_sha256: theirs.hash });
      const random = await post(a, `/app-installs/${randomUUID()}/calls`, { op: 'runs.list', args: {}, bundle_sha256: mine.hash });
      expect(real.status).toBe(404);
      const strip = (e: Err) => ({ status: 404, code: e.error.code, message: e.error.message });
      expect(strip((await real.json()) as Err)).toEqual(strip((await random.json()) as Err));
      const mineRows = await rows(a.accountId, `phase = 'final' AND error_code = 'app_not_installed'`);
      expect(mineRows).toHaveLength(2);
      for (const r of mineRows) expect([r.app_id, r.install_id, r.app_name]).toEqual([null, null, null]);
      expect(await rows(b.accountId)).toHaveLength(0);
    });

    it('the body is exactly {op, args, bundle_sha256, idempotency_key?}', async () => {
      const o = await account();
      const i = await install(o, READS);
      expect((await call(o, i, 'runs.list', {}, { extra: 1 })).status).toBe(422);
      expect((await post(o, `/app-installs/${i.installId}/calls`, { op: 'runs.list', args: {}, bundle_sha256: 'nope' })).status).toBe(422);
    });
  });

  describe('C5 the checks, in order, one answer each', () => {
    it('answers every closed error code', async () => {
      const o = await account();
      const m = await member(o.accountId, 'member');
      const readOnly = await install(o, READS);
      const writer = await install(o, [...READS, ...WRITES]);
      const id = await item(o.accountId);
      expect(await code(await call(o, { ...readOnly, hash: sha('stale') }, 'runs.list'))).toBe('version_not_approved');
      expect(await code(await call(o, readOnly, 'runs.nope'))).toBe('op_not_allowed');
      expect(await code(await call(o, readOnly, 'engine.command'))).toBe('op_not_allowed');
      for (const gone of ['runs.events', 'usage.get', 'usage.stats']) expect(await code(await call(o, writer, gone))).toBe('op_not_allowed');
      expect(await code(await call(o, readOnly, 'work_items.setPriority', { id, priority: 'low' }))).toBe('scope_not_approved:work_items:write');
      expect(await code(await call(m, writer, 'work_items.setPriority', { id, priority: 'low' }))).toBe('forbidden_role');
      expect(await priorityOf(id)).toBe(2);
      expect(await code(await call(o, readOnly, 'runs.list', { bogus: '1' }))).toBe('invalid_request');
      expect(await code(await call(o, readOnly, 'runs.get', {}))).toBe('invalid_request');
      expect(await code(await call(o, readOnly, 'runs.get', { id: 5 }))).toBe('invalid_request');
    });

    it('a confirm op is refused for its class alone: even a row that names a route, on an install that approved its scope, is op_not_allowed', async () => {
      const o = await account();
      const i = await install(o, [...READS, 'engine:commands:send']);
      const row = opRow('engine.command')!;
      expect(row.cls).toBe('confirm');
      const saved = row.operationId;
      // The table rule (no route on a confirm op) is a separate guard; plant a route here so only the class check can refuse.
      (row as { operationId?: string }).operationId = 'listRuns';
      try {
        expect(await code(await call(o, i, 'engine.command'))).toBe('op_not_allowed');
        expect(await rows(o.accountId, `op = 'engine.command' AND outcome = 'ok'`)).toHaveLength(0);
      } finally {
        (row as { operationId?: string }).operationId = saved;
      }
    });

    it('the record keeps a write op\'s target only when the route\'s own id check accepts it', async () => {
      const o = await account();
      const i = await install(o, [...READS, ...WRITES]);
      // No shipped write route has a stricter id schema than a string yet, so plant one: only a uuid passes.
      bridgeDeps.routes = () => ROUTES.map((r) => (r.operationId === 'setWorkItemPriority' ? { ...r, paramsSchema: z.object({ id: z.string().uuid() }) } : r));
      expect(await code(await call(o, i, 'work_items.setPriority', { id: 'not-a-uuid-' + 'x'.repeat(40), priority: 'low' }))).toBe('validation_failed');
      const all = await rows(o.accountId, `op = 'work_items.setPriority'`);
      expect(all.length).toBeGreaterThan(0);
      expect(all.every((r) => r.target_id === null)).toBe(true);
    });

    it('with two failures present the earlier step answers', async () => {
      const o = await account({ status: 'paused' });
      const m = await member(o.accountId, 'member');
      const i = await install(o, ['runs:read', 'work_items:write']);
      const stale = { ...i, hash: sha('stale') };
      const id = await item(o.accountId);
      // paused beats a stale hash, an unknown op, a missing scope and a low role
      expect(await code(await call(m, stale, 'nope.nope'))).toBe('workspace_paused');
      await admin.query(`UPDATE accounts SET owner_paused_at = NULL WHERE id = $1`, [o.accountId]);
      // a stale hash beats an unknown op, the unknown op beats a missing scope (there is none to name), and a scope beats a role
      expect(await code(await call(m, stale, 'nope.nope'))).toBe('version_not_approved');
      expect(await code(await call(m, i, 'nope.nope'))).toBe('op_not_allowed');
      expect(await code(await call(m, i, 'repos.list'))).toBe('scope_not_approved:repos:read');
      expect(await code(await call(m, i, 'work_items.setPriority', { id, priority: 'low' }))).toBe('forbidden_role');
      // the install lookup beats the hash
      expect(await code(await post(m, `/app-installs/${randomUUID()}/calls`, { op: 'runs.list', args: {}, bundle_sha256: sha('x') }))).toBe('app_not_installed');
    });

    it('a revoked scope and an uninstall bite on the very next call', async () => {
      const o = await account();
      const i = await install(o, READS);
      expect((await call(o, i, 'runs.list')).status).toBe(200);
      await act(o.accountId, () => new AppCatalog(admin).revokeScope(i.appId, o.userId, 'runs:read'));
      expect(await code(await call(o, i, 'runs.list'))).toBe('scope_not_approved:runs:read');
      await act(o.accountId, () => new AppCatalog(admin).uninstall(i.appId, o.userId));
      expect(await code(await call(o, i, 'repos.list'))).toBe('app_not_installed');
    });
  });

  describe('G5 workspace status is a closed list', () => {
    it('refuses paused, past_due and cancelled; allows the other three, an Engine-only account among them', async () => {
      const seen: Record<string, number> = {};
      for (const status of ['paused', 'past_due', 'cancelled', 'active', 'model_key_broken', 'unsubscribed'] as const) {
        const o = await account({ status });
        const i = await install(o, READS);
        const res = await call(o, i, 'runs.list');
        seen[status] = res.status;
        if (['paused', 'past_due', 'cancelled'].includes(status)) expect(await code(res)).toBe('workspace_paused');
      }
      expect(seen).toEqual({ paused: 403, past_due: 403, cancelled: 403, active: 200, model_key_broken: 200, unsubscribed: 200 });
      const engineOnly = await account({ status: 'active', hostedPlanPaid: false });
      expect((await call(engineOnly, await install(engineOnly, READS), 'runs.list')).status).toBe(200);
    });

    it('is read on each call: a paused workspace works again with no reload once it is active', async () => {
      const o = await account();
      const i = await install(o, READS);
      await admin.query(`UPDATE accounts SET owner_paused_at = now() WHERE id = $1`, [o.accountId]);
      expect(await code(await call(o, i, 'runs.list'))).toBe('workspace_paused');
      await admin.query(`UPDATE accounts SET owner_paused_at = NULL WHERE id = $1`, [o.accountId]);
      expect((await call(o, i, 'runs.list')).status).toBe(200);
    });
  });

  describe('C6 dispatch goes through the inner route as the person', () => {
    it('hands the handler the calling user with no sign-in time and viaApp set; no token principal exists', async () => {
      const o = await account();
      const i = await install(o, READS);
      const seen: unknown[] = [];
      bridgeDeps.routes = () => ROUTES.map((r) => (r.operationId === 'listRuns' ? { ...r, handler: async (ctx: { principal: unknown }) => (seen.push(ctx.principal), { data: [], next_cursor: null }) } : r)) as typeof ROUTES;
      expect((await call(o, i, 'runs.list')).status).toBe(200);
      expect(seen).toHaveLength(1);
      const p = seen[0] as Record<string, unknown>;
      expect(p).toMatchObject({ kind: 'session', accountId: o.accountId, userId: o.userId, viaApp: { installId: i.installId, appId: i.appId } });
      expect('sessionStartMs' in p && p.sessionStartMs !== undefined).toBe(false);
      expect(p.tokenId).toBeUndefined();
    });

    it("the inner route's own access check still runs: a route that does not list the session is refused", async () => {
      const o = await account();
      const i = await install(o, READS);
      bridgeDeps.routes = () => ROUTES.map((r) => (r.operationId === 'listRuns' ? { ...r, principals: ['token' as const] } : r));
      expect(await code(await call(o, i, 'runs.list'))).toBe('session_required');
    });

    it('the inner route runs for real: an admin changes a priority, and a body with an unknown key is refused', async () => {
      const o = await account();
      const i = await install(o, [...READS, ...WRITES]);
      const id = await item(o.accountId);
      expect(await code(await call(o, i, 'work_items.setPriority', { id, priority: 'low', extra: true }))).toBe('invalid_request');
      expect((await call(o, i, 'work_items.setPriority', { id, priority: 'low' })).status).toBe(200);
      expect(await priorityOf(id)).toBe(3);
      expect(await code(await call(o, i, 'work_items.setPriority', { id, priority: 'nope' }))).toBe('validation_failed');
      expect((await call(o, i, 'work_items.get', { id })).status).toBe(200);
    });

    it('a write replays under the same idempotency key and runs once', async () => {
      const o = await account();
      const i = await install(o, [...READS, ...WRITES]);
      const id = await item(o.accountId);
      const key = randomUUID();
      expect((await call(o, i, 'work_items.setPriority', { id, priority: 'low' }, { idempotency_key: key })).status).toBe(200);
      expect((await call(o, i, 'work_items.setPriority', { id, priority: 'low' }, { idempotency_key: key })).status).toBe(200);
      expect((await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE account_id = $1 AND action = 'work_item.priority_changed'`, [o.accountId])).rows[0].n).toBe(1);
      expect(await code(await call(o, i, 'work_items.setPriority', { id, priority: 'high' }, { idempotency_key: key }))).toBe('idempotency_key_reused');
    });

    it('the registry walk covers every dispatch op, and a planted session-only or step-up route fails it', () => {
      expect(validateOpTable(OP_TABLE, ROUTES)).toEqual([]);
      const dispatch = OP_TABLE.filter((r) => r.cls === 'dispatch');
      expect(dispatch.length).toBeGreaterThan(10);
      for (const r of dispatch) expect(ROUTES.find((x) => x.operationId === r.operationId)?.scope, r.op).toBe(TOKEN_SCOPE_OF[r.scope]);
      const planted: OpRow = { op: 'engine.clearHalt', cls: 'dispatch', scope: 'work_items:write', operationId: 'clearEngineRepoHalt', surface: 'engine', writes: true, params: ['id'], input: 'none', inputKeys: [] };
      expect(ROUTES.find((r) => r.operationId === 'clearEngineRepoHalt')?.principals ?? ['session']).not.toContain('token');
      expect(validateOpTable([...OP_TABLE, planted], ROUTES).join('\n')).toContain('does not list token');
      expect(validateOpTable([{ ...OP_TABLE[0]!, op: 'runs.other', scope: 'runs:cancel' }], ROUTES).join()).toContain('scope');
    });

    it('the op set is exact: no run events, no usage ops, no scope maps usage:read, and a confirm op never names a route (and nor does the model op)', () => {
      expect(OP_TABLE.map((r) => r.op).sort()).toEqual(
        ['runs.list', 'runs.get', 'runs.cancel', 'work_items.list', 'work_items.get', 'work_items.timeline', 'work_items.setPriority', 'repos.list', 'repos.get', 'discussions.list',
          'discussions.get', 'discussions.comments', 'discussions.postComment', 'engine.command', 'engine.timeline', 'engine.listRepos', 'engine.getRepo', 'model.call', 'backend.fetch'].sort(),
      );
      const names = OP_TABLE.flatMap((r) => [r.op, r.operationId ?? '']);
      for (const gone of ['listRunEvents', 'getUsage', 'getStats']) expect(names).not.toContain(gone);
      expect(OP_TABLE.some((r) => r.scope === 'usage:read')).toBe(false);
      expect(OP_TABLE.filter((r) => r.cls !== 'dispatch').every((r) => r.operationId === undefined)).toBe(true);
      for (const r of OP_TABLE) expect(APP_SCOPES as readonly string[], r.op).toContain(r.scope);
    });
  });

  describe('C7 ids from another account behave as in the public API', () => {
    it('a work item, a run and a repo of another account answer 404 not_found', async () => {
      const a = await account();
      const b = await account();
      const i = await install(a, READS);
      const wi = await item(b.accountId);
      const run = randomUUID();
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'build', 'local', 'running')`, [run, b.accountId, wi]);
      const repo = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, $3, 'team')`, [repo, b.accountId, Math.floor(Math.random() * 1e9)]);
      for (const [op, id] of [['work_items.get', wi], ['runs.get', run], ['repos.get', repo], ['work_items.timeline', wi]] as const) {
        const res = await call(a, i, op, { id });
        expect([op, res.status, await code(res)]).toEqual([op, 404, 'not_found']);
      }
    });
  });

  describe('C8 the surfaces', () => {
    it('with the pipeline off every pipeline op answers surface_off and no install is read; engine ops stay', async () => {
      const o = await account();
      const i = await install(o, [...READS, ...WRITES]);
      surfaceGateDeps.surfaceOf = (id) => (id === 'callAppBridge' ? 'always' : id === 'getRepo' || id === 'listRepos' ? 'engine' : 'pipeline');
      surfaceGateDeps.read = async () => ({ surfaces: resolveSurfaces({ deployEnv: 'dev' }).map((s) => (s.key === 'pipeline' ? { ...s, on: false } : s)), fallback: false });
      const resolve = vi.spyOn(AppBridgeStore.prototype, 'resolve');
      for (const row of OP_TABLE.filter((r) => r.surface === 'pipeline')) {
        const res = await call(o, i, row.op, { id: randomUUID() });
        expect([row.op, res.status, await code(res)]).toEqual([row.op, 404, 'surface_off']);
      }
      expect(resolve).not.toHaveBeenCalled();
      expect((await call(o, i, 'repos.list')).status).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);
    });
  });

  describe('FA-06 the engine ops', () => {
    const ENGINE_READS = ['engine:timeline:read', 'engine:repos:read'];
    /** A ticked engine repo of the account, with one session and one event. (The table's own check keeps any other key out of an event body, so a forbidden key cannot be planted; the closed item keys are asserted instead.) */
    async function engineRepo(accountId: string, userId: string): Promise<string> {
      const repo = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, $3, 'team')`, [repo, accountId, Math.floor(Math.random() * 1e9)]);
      await admin.query(`INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)`, [accountId, repo]);
      const runner = randomUUID();
      await admin.query(
        `INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, '{"kty":"OKP","crv":"Ed25519","x":"AAAA"}', $4, 'subscription')`,
        [runner, accountId, userId, randomUUID().replace(/-/g, '').padEnd(43, 'k')],
      );
      const session = randomUUID();
      await admin.query(
        `INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version, first_event_at, last_event_at, last_heard_at, last_heartbeat_at, session_kind)
         VALUES ($1, $2, $3, $4, $5, '1.0.0', now() - interval '1 hour', now(), now(), now(), 'engine')`,
        [session, accountId, runner, repo, randomUUID()],
      );
      await admin.query(`INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body) VALUES ($1, 1, $2, now(), 'agent_started', $3)`, [
        session, accountId, JSON.stringify({ spawn_id: 'toolu_abc', role: 'executor', discussion: 473, background: false, isolation: 'worktree', model: 'sonnet-5' }),
      ]);
      return repo;
    }
    const OPS_BY_SCOPE: Array<[string, string, (repo: string) => Record<string, unknown>]> = [
      ['engine.timeline', 'engine:timeline:read', (repo) => ({ id: repo })],
      ['engine.listRepos', 'engine:repos:read', () => ({})],
      ['engine.getRepo', 'engine:repos:read', (repo) => ({ id: repo })],
    ];

    it('each read op answers scope_not_approved without its scope, even with the other engine scope and every pipeline read, and works with it', async () => {
      const o = await account();
      const repo = await engineRepo(o.accountId, o.userId);
      for (const [op, scope, args] of OPS_BY_SCOPE) {
        const other = ENGINE_READS.filter((s) => s !== scope);
        const without = await install(o, [...READS, ...other]);
        const res = await call(o, without, op, args(repo));
        expect([op, res.status, await code(res)]).toEqual([op, 403, `scope_not_approved:${scope}`]);
        const withScope = await install(o, [scope]);
        expect([op, (await call(o, withScope, op, args(repo))).status]).toEqual([op, 200]);
      }
      expect(await rows(o.accountId, `op = 'engine.timeline' AND outcome = 'ok'`)).toHaveLength(1);
    });

    it('engine.timeline is what the Console route returns to a member, with no key the route does not allow; the repo ops return the list and item shapes', async () => {
      const o = await account();
      const m = await member(o.accountId, 'member');
      const repo = await engineRepo(o.accountId, o.userId);
      const i = await install(o, ENGINE_READS);
      const viaApp = (await (await call(m, i, 'engine.timeline', { id: repo })).json()) as { result: { items: Array<Record<string, unknown>> } };
      const direct = (await (await get(m, `/engine/repos/${repo}/timeline`)).json()) as { items: Array<Record<string, unknown>> };
      expect(viaApp.result.items.length).toBeGreaterThan(0);
      expect(viaApp.result.items).toEqual(direct.items);
      for (const it of viaApp.result.items) expect(Object.keys(it).sort()).toEqual(['detail', 'kind', 'seq', 'session_id', 'ts']);
      const list = (await (await call(m, i, 'engine.listRepos')).json()) as { result: { items: Array<{ repo_id: string }> } };
      expect(list.result.items.map((r) => r.repo_id)).toEqual([repo]);
      const one = (await (await call(m, i, 'engine.getRepo', { id: repo })).json()) as { result: Record<string, unknown> };
      expect(one.result).toEqual(list.result.items[0]);
      expect(one.result).toMatchObject({ repo_id: repo, liveness: 'live' });
    });

    it("another account's repo is a 404 on both ops that name one, and the list never shows it", async () => {
      const a = await account();
      const b = await account();
      const mine = await engineRepo(a.accountId, a.userId);
      const theirs = await engineRepo(b.accountId, b.userId);
      const i = await install(a, ENGINE_READS);
      for (const op of ['engine.timeline', 'engine.getRepo']) {
        const res = await call(a, i, op, { id: theirs });
        expect([op, res.status, await code(res)]).toEqual([op, 404, 'not_found']);
        expect((await call(a, i, op, { id: randomUUID() })).status).toBe(404);
      }
      const list = (await (await call(a, i, 'engine.listRepos')).json()) as { result: { items: Array<{ repo_id: string }> } };
      expect(list.result.items.map((r) => r.repo_id)).toEqual([mine]);
    });

    it('engine.command stays op_not_allowed with its scope approved, and nothing runs', async () => {
      const o = await account();
      const repo = await engineRepo(o.accountId, o.userId);
      const i = await install(o, [...ENGINE_READS, 'engine:commands:send']);
      const res = await call(o, i, 'engine.command', { repo_id: repo, text: 'pause' });
      expect([res.status, await code(res)]).toEqual([403, 'op_not_allowed']);
      expect((await admin.query(`SELECT count(*)::int AS n FROM engine_commands WHERE account_id = $1`, [o.accountId])).rows[0].n).toBe(0);
    });

    it('the engine rows pass the registry walk, name the engine surface, and map to the read token scope', () => {
      expect(validateOpTable(OP_TABLE, ROUTES)).toEqual([]);
      for (const [op, scope] of OPS_BY_SCOPE) {
        const row = opRow(op)!;
        expect([row.cls, row.scope, row.surface, row.writes, TOKEN_SCOPE_OF[scope]]).toEqual(['dispatch', scope, 'engine', false, 'read']);
      }
    });
  });

  describe('FA-06.2 the confirm endpoint (engine.command)', () => {
    const SEND = ['engine:commands:send'];
    /** A repo an engine command can be issued for: operate on, a runner that covers it and a live engine session. */
    async function commandRepo(o: Who): Promise<string> {
      const repo = (
        await admin.query<{ id: string }>(
          `INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, NULL, $2, 'web', 'acme', 'w', 'runner_local') RETURNING id`,
          [o.accountId, Math.floor(Math.random() * 1e9) + 1e9],
        )
      ).rows[0]!.id;
      const runner = await insertRunner(admin, o.accountId, o.userId, { keepPlan: true });
      await admin.query('UPDATE runners SET allowed_repo_ids = $2::uuid[] WHERE id = $1', [runner, [repo]]);
      await admin.query(
        `INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, true) ON CONFLICT (account_id) DO UPDATE SET watch_enabled = true, operate_enabled = true`,
        [o.accountId],
      );
      await admin.query(
        `INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version, first_event_at, last_event_at, last_heard_at, last_heartbeat_at, session_kind)
         VALUES ($1, $2, $3, $4, $5, '1.0.0', now() - interval '1 hour', now(), now(), now(), 'engine')`,
        [randomUUID(), o.accountId, runner, repo, randomUUID()],
      );
      return repo;
    }
    const confirm = (w: Who | string, i: Inst, decision: 'check' | 'send' | 'decline', repo: string, extra: Record<string, unknown> = {}) =>
      post(w, `/app-installs/${i.installId}/engine-command`, { decision, repo_id: repo, kind: 'pause_loop', args: {}, bundle_sha256: i.hash, ...extra });
    const commands = async (accountId: string) => (await admin.query(`SELECT kind, issued_by FROM engine_commands WHERE account_id = $1`, [accountId])).rows;
    const ecRows = (accountId: string, where = 'true') => rows(accountId, `op = 'engine.command' AND ${where}`);

    it('a send writes a dispatched row, issues the command as the person and writes a final row that names the command; app and install are on both', async () => {
      const o = await account();
      const repo = await commandRepo(o);
      const i = await install(o, SEND);
      const res = await confirm(o, i, 'send', repo, { idempotency_key: randomUUID() });
      expect([res.status, await res.json()]).toEqual([200, { result: { state: 'sent' } }]);
      expect(await commands(o.accountId)).toEqual([{ kind: 'pause_loop', issued_by: o.userId }]);
      const log = await ecRows(o.accountId);
      expect(log.map((r) => [r.phase, r.outcome, r.error_code])).toEqual([['dispatched', 'started', null], ['final', 'ok', null]]);
      for (const r of log) expect([r.app_id, r.install_id, r.user_id, r.bundle_sha256]).toEqual([i.appId, i.installId, o.userId, i.hash]);
      expect(log[0].target_id).toBe(repo);
      const issued = (await admin.query<{ id: string }>(`SELECT id FROM engine_commands WHERE account_id = $1`, [o.accountId])).rows[0]!.id;
      expect(log[1].target_id).toBe(issued);
    });

    it('a decline leaves a final refused row with the code declined, and nothing is issued; a check that passes leaves no row', async () => {
      const o = await account();
      const repo = await commandRepo(o);
      const i = await install(o, SEND);
      expect((await confirm(o, i, 'check', repo)).status).toBe(200);
      expect(await ecRows(o.accountId)).toHaveLength(0);
      const res = await confirm(o, i, 'decline', repo);
      expect([res.status, await res.json()]).toEqual([200, { result: { state: 'declined' } }]);
      const log = await ecRows(o.accountId);
      expect(log.map((r) => [r.phase, r.outcome, r.error_code, r.app_id, r.install_id])).toEqual([['final', 'refused', 'declined', i.appId, i.installId]]);
      expect(await commands(o.accountId)).toEqual([]);
    });

    it('a refused call leaves a refused row and issues nothing: no scope, an old version, a member, a paused workspace, an unknown repo', async () => {
      const o = await account();
      const m = await member(o.accountId, 'member');
      const repo = await commandRepo(o);
      const noScope = await install(o, READS);
      const i = await install(o, SEND);
      for (const decision of ['check', 'send', 'decline'] as const) {
        const res = await confirm(o, noScope, decision, repo);
        expect([decision, res.status, await code(res)]).toEqual([decision, 403, 'scope_not_approved:engine:commands:send']);
      }
      expect(await code(await confirm(o, { ...i, hash: sha('old') }, 'send', repo))).toBe('version_not_approved');
      expect(await code(await confirm(m, i, 'send', repo))).toBe('forbidden_role');
      expect(await code(await confirm(o, i, 'send', randomUUID()))).toBe('not_found');
      expect(await code(await confirm(o, i, 'send', 'not-a-uuid'))).toBe('invalid_request');
      await admin.query(`UPDATE accounts SET owner_paused_at = now() WHERE id = $1`, [o.accountId]);
      for (const decision of ['check', 'send', 'decline'] as const) expect([decision, await code(await confirm(o, i, decision, repo))]).toEqual([decision, 'workspace_paused']);
      expect(await commands(o.accountId)).toEqual([]);
      const refused = await ecRows(o.accountId, `outcome = 'refused'`);
      expect(refused.map((r) => r.error_code)).toEqual(expect.arrayContaining(['scope_not_approved:engine:commands:send', 'version_not_approved', 'forbidden_role', 'workspace_paused']));
      expect(await ecRows(o.accountId, `outcome = 'ok'`)).toHaveLength(0);
    });

    it('the install and account rate checks apply to a confirmed call', async () => {
      const o = await account();
      const repo = await commandRepo(o);
      const i = await install(o, SEND);
      bridgeDeps.limits = { install: 2, tenant: 1000 };
      expect((await confirm(o, i, 'check', repo)).status).toBe(200);
      expect((await confirm(o, i, 'decline', repo)).status).toBe(200);
      const res = await confirm(o, i, 'send', repo);
      expect([res.status, await code(res)]).toEqual([429, 'rate_limited']);
      expect(await commands(o.accountId)).toEqual([]);
      expect(await rows(o.accountId, `phase = 'aggregate' AND outcome = 'rate_limited'`)).toHaveLength(1);
      bridgeDeps.limits = { install: 1000, tenant: 1 };
      expect([(await confirm(o, i, 'send', repo)).status]).toEqual([429]);
    });

    it('an app token and an app relay get no way in: a token is session_required, and engine.command on the relay endpoint is op_not_allowed', async () => {
      const o = await account();
      const repo = await commandRepo(o);
      const i = await install(o, [...READS, ...SEND]);
      const plaintext = generateToken();
      await insertApiToken(appUserPool, { accountId: o.accountId, createdBy: o.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...x', scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
      const viaToken = await confirm(plaintext, i, 'send', repo);
      expect([viaToken.status, await code(viaToken)]).toEqual([403, 'session_required']);
      const relayed = await call(o, i, 'engine.command', { repo_id: repo, text: 'pause' });
      expect([relayed.status, await code(relayed)]).toEqual([403, 'op_not_allowed']);
      expect(await commands(o.accountId)).toEqual([]);
    });

    it('approval sentences are not an app\'s to ask for: answer_ask is op_not_allowed on every decision, and other unknown kinds too', async () => {
      const o = await account();
      const repo = await commandRepo(o);
      const i = await install(o, SEND);
      for (const decision of ['check', 'send', 'decline'] as const) {
        const res = await confirm(o, i, decision, repo, { kind: 'answer_ask', args: { ask_id: '0123456789abcdef', choice: 'approve' } });
        expect([decision, res.status, await code(res)]).toEqual([decision, 403, 'op_not_allowed']);
      }
      for (const kind of ['bridge_enable', 'watch', 'nope']) expect([kind, await code(await confirm(o, i, 'send', repo, { kind, args: {} }))]).toEqual([kind, 'op_not_allowed']);
      expect(await commands(o.accountId)).toEqual([]);
      expect((await ecRows(o.accountId, `outcome = 'refused' AND error_code = 'op_not_allowed'`)).length).toBeGreaterThanOrEqual(6);
    });

    it('the command route\'s own refusals pass through and are recorded: operate off is a refused row, never ok', async () => {
      const o = await account();
      const repo = await commandRepo(o);
      await admin.query(`UPDATE engine_bridge_settings SET operate_enabled = false WHERE account_id = $1`, [o.accountId]);
      const i = await install(o, SEND);
      const res = await confirm(o, i, 'send', repo);
      expect([res.status, await code(res)]).toEqual([409, 'operate_off']);
      expect((await ecRows(o.accountId)).map((r) => [r.phase, r.outcome, r.error_code])).toEqual([['dispatched', 'started', null], ['final', 'refused', 'operate_off']]);
    });

    it('the registry walk: engine.command names a session-only route, and one that lists token is refused', () => {
      expect(validateOpTable(OP_TABLE, ROUTES)).toEqual([]);
      expect(opRow('engine.command')).toMatchObject({ cls: 'confirm', route: 'issueEngineCommand' });
      const bad = OP_TABLE.map((r) => (r.op === 'engine.command' ? { ...r, route: 'listRuns' } : r));
      expect(validateOpTable(bad, ROUTES).join('|')).toContain('lists token');
    });
  });

  describe('C9 the record fails closed and holds no arguments', () => {
    it('writes a final row per outcome, a dispatched row before a write, and never an argument, result or body', async () => {
      const o = await account();
      const i = await install(o, [...READS, ...WRITES]);
      const secret = `sk-live-${randomUUID()}`;
      const discussion = randomUUID();
      expect((await call(o, i, 'runs.list')).status).toBe(200);
      expect((await call(o, i, 'discussions.postComment', { id: discussion, body: secret })).status).toBe(404);
      expect(await code(await call(o, i, 'runs.nope'))).toBe('op_not_allowed');
      const all = await rows(o.accountId);
      expect(all.map((r) => [r.op, r.phase, r.outcome, r.error_code])).toEqual([
        ['runs.list', 'final', 'ok', null],
        ['discussions.postComment', 'dispatched', 'started', null],
        ['discussions.postComment', 'final', 'refused', 'not_found'],
        ['runs.nope', 'final', 'refused', 'op_not_allowed'],
      ]);
      expect(all[1].target_id).toBe(discussion);
      expect(all[0].app_id).toBe(i.appId);
      expect(all[0].app_name).toMatch(/^Board /);
      expect(JSON.stringify(all)).not.toContain(secret);
      expect(JSON.stringify((await (await get(o, '/app-bridge-calls')).json()))).not.toContain(secret);
    });

    it('a record that cannot be written refuses a write before it runs, and a read before it answers', async () => {
      const o = await account();
      const i = await install(o, [...READS, ...WRITES]);
      const id = await item(o.accountId);
      await admin.query(`CREATE OR REPLACE FUNCTION app_bridge_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$`);
      try {
        await admin.query(`CREATE TRIGGER app_bridge_test_fail BEFORE INSERT ON app_bridge_calls FOR EACH ROW WHEN (NEW.phase = 'dispatched') EXECUTE FUNCTION app_bridge_test_fail()`);
        const res = await call(o, i, 'work_items.setPriority', { id, priority: 'low' });
        expect([res.status, await code(res)]).toEqual([503, 'audit_unavailable']);
        expect(await priorityOf(id)).toBe(2);
        expect((await call(o, i, 'work_items.get', { id })).status).toBe(200);
        await admin.query(`DROP TRIGGER app_bridge_test_fail ON app_bridge_calls`);
        await admin.query(`CREATE TRIGGER app_bridge_test_fail BEFORE INSERT ON app_bridge_calls FOR EACH ROW WHEN (NEW.phase = 'final') EXECUTE FUNCTION app_bridge_test_fail()`);
        const read = await call(o, i, 'work_items.get', { id });
        expect([read.status, await code(read)]).toEqual([503, 'audit_unavailable']);
      } finally {
        await admin.query(`DROP TRIGGER IF EXISTS app_bridge_test_fail ON app_bridge_calls`);
      }
    });

    it('owner and admin list the rows, a member is refused, and no op reaches them', async () => {
      const o = await account();
      const a = await member(o.accountId, 'admin');
      const m = await member(o.accountId, 'member');
      const i = await install(o, READS);
      await call(o, i, 'runs.list');
      for (const who of [o, a]) {
        const res = await get(who, '/app-bridge-calls');
        expect(res.status).toBe(200);
        expect(((await res.json()) as { data: { op: string }[] }).data[0]!.op).toBe('runs.list');
      }
      expect((await get(m, '/app-bridge-calls')).status).toBe(403);
      expect(OP_TABLE.some((r) => /audit/.test(r.op) || r.scope === 'audit:read')).toBe(false);
    });
  });

  describe('C10 limits', () => {
    it('the per-install minute window refuses with Retry-After, counts scope-refused calls, and a burst is one aggregate row', async () => {
      const o = await account();
      const i = await install(o, ['runs:read']);
      bridgeDeps.limits = { install: 2, tenant: 1000 };
      expect((await call(o, i, 'runs.list')).status).toBe(200);
      expect(await code(await call(o, i, 'repos.list'))).toBe('scope_not_approved:repos:read');
      for (let n = 0; n < 4; n++) {
        const res = await call(o, i, 'runs.list');
        expect([res.status, await code(res)]).toEqual([429, 'rate_limited']);
        expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      }
      const agg = await rows(o.accountId, `phase = 'aggregate'`);
      expect(agg).toHaveLength(1);
      expect([agg[0].count, agg[0].outcome, agg[0].install_id, agg[0].app_id]).toEqual([4, 'rate_limited', i.installId, i.appId]);
      expect(await rows(o.accountId, `phase = 'final' AND outcome = 'rate_limited'`)).toHaveLength(0);
    });

    it("the account's per-minute window is shared by its installs", async () => {
      const o = await account();
      const one = await install(o, READS);
      const two = await install(o, READS);
      bridgeDeps.limits = { install: 1000, tenant: 2 };
      expect((await call(o, one, 'runs.list')).status).toBe(200);
      expect((await call(o, two, 'runs.list')).status).toBe(200);
      expect(await code(await call(o, one, 'runs.list'))).toBe('rate_limited');
    });

    it('the daily window refuses once an install has used its day, and a stubbed small day proves it', async () => {
      const o = await account();
      const i = await install(o, READS);
      bridgeDeps.dailyCap = 3;
      for (let n = 0; n < 3; n++) expect((await call(o, i, 'runs.list')).status).toBe(200);
      const res = await call(o, i, 'runs.list');
      expect([res.status, await code(res)]).toEqual([429, 'rate_limited']);
      expect((await rows(o.accountId, `phase = 'aggregate'`))[0].count).toBe(1);
      expect(BRIDGE_CALLS_PER_DAY).toBe(30_000);
    });
  });
});

import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppManifest } from '../../app-manifest/src/manifest.js';
import { AppCatalog } from '@fx/db/src/appCatalog.js';
import { PgBundleStore } from '@fx/db/src/appBlobs.js';
import { createPool } from '@fx/db/src/pool.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { bridgeDeps } from '../src/appBridge/bridge.js';
import { RELAY_BODY_MAX_BYTES, parseRelayArgs, relayDeps, relayRefusalFor, relayFetch, type RelayDeps } from '../src/appBridge/relay.js';
import { OP_TABLE, validateOpTable } from '../src/appBridge/ops.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import { resolveSurfaces } from '@fx/features/src/surfaces.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

interface Who {
  accountId: string;
  userId: string;
}
interface Err {
  error: { code: string; message: string };
}
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const SCOPES = ['runs:read', 'backend:call'];
const realRelay: RelayDeps = { ...relayDeps };

/** D#473 FA-14: the apps bridge's `backend.fetch` through the real dispatcher on real Postgres: every check, every refusal, its audit row, and the relay rows it writes. */
describe('apps relay, cloud side [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  const realSurfaceOf = surfaceGateDeps.surfaceOf;
  const realRead = surfaceGateDeps.read;
  const woken: string[] = [];
  /** What stands in for the runner (FA-15 is not on main): runs on each wait between looks, with the clock moved on by that wait. */
  let onWait: (n: number) => Promise<void> = async () => undefined;
  let waits = 0;
  let clock = 0;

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
  beforeEach(() => {
    woken.length = 0;
    waits = 0;
    clock = Date.now();
    onWait = async () => undefined;
    relayDeps.mintToken = async (c) => `token-for-${c.installId}`;
    relayDeps.wake = async (accountId) => void woken.push(accountId);
    relayDeps.now = () => new Date(clock);
    relayDeps.sleep = async (ms) => {
      clock += ms;
      waits += 1;
      await onWait(waits);
    };
    relayDeps.pollMs = 1000;
    relayDeps.limits = undefined;
  });
  afterEach(() => {
    Object.assign(relayDeps, realRelay);
    bridgeDeps.limits = undefined;
    surfaceGateDeps.surfaceOf = realSurfaceOf;
    surfaceGateDeps.read = realRead;
    vi.restoreAllMocks();
  });

  const post = async (who: Who, path: string, body: unknown): Promise<Response> =>
    handleApiRequest(
      new Request(`http://localhost/api/v1${path}`, { method: 'POST', headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      appUserPool,
      platformOpsPool,
      ROUTES,
    );
  interface Inst {
    installId: string;
    appId: string;
    hash: string;
  }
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
  /** A machine (heard from `heardSecondsAgo` seconds ago) holding the install's backend in the given state. */
  async function backend(w: Who, i: Inst, o: { reported?: string | null; desired?: string; heardSecondsAgo?: number; generation?: number } = {}): Promise<string> {
    const runner = await insertRunner(admin, w.accountId, w.userId, { keepPlan: true });
    await admin.query(`UPDATE runners SET last_seen_at = now() - make_interval(secs => $2::float8) WHERE id = $1`, [runner, o.heardSecondsAgo ?? 1]);
    await admin.query(`INSERT INTO app_backends (install_id, account_id, runner_id, generation, desired, reported_state) VALUES ($1, $2, $3, $4, $5, $6)`, [i.installId, w.accountId, runner, o.generation ?? 1, o.desired ?? 'running', o.reported === undefined ? 'running' : o.reported]);
    return runner;
  }
  const fetchOp = (w: Who, i: Inst, args: Record<string, unknown> = { method: 'GET', path: '/health' }, extra: Record<string, unknown> = {}) =>
    post(w, `/app-installs/${i.installId}/calls`, { op: 'backend.fetch', args, bundle_sha256: i.hash, ...extra });
  const code = async (res: Response): Promise<string> => ((await res.json()) as Err).error.code;
  const relayRows = async (installId: string) => (await admin.query(`SELECT * FROM app_relay_calls WHERE install_id = $1 ORDER BY created_at`, [installId])).rows;
  const auditRows = async (accountId: string, where = 'true') => (await admin.query(`SELECT * FROM app_bridge_calls WHERE account_id = $1 AND op = 'backend.fetch' AND ${where} ORDER BY id`, [accountId])).rows;
  const answer = (id: string, set: string, params: unknown[] = []) => admin.query(`UPDATE app_relay_calls SET ${set} WHERE install_id = $1 AND state = 'queued'`, [id, ...params]);

  describe('FA-14.1 every check of item 16, then backend_not_installed', () => {
    it('answers each error with its own code and writes the audit row', async () => {
      const o = await account();
      const withScope = await install(o, SCOPES);
      const noScope = await install(o, ['runs:read']);
      await backend(o, withScope);
      expect(await code(await fetchOp(o, { ...withScope, installId: randomUUID() }))).toBe('app_not_installed');
      expect(await code(await fetchOp(o, { ...withScope, hash: sha('stale') }))).toBe('version_not_approved');
      expect(await code(await fetchOp(o, noScope))).toBe('scope_not_approved:backend:call');
      // an install that holds the scope but has no backend: its own answer, and nothing was queued
      const bare = await install(o, SCOPES);
      expect(await code(await fetchOp(o, bare))).toBe('backend_not_installed');
      expect(await relayRows(bare.installId)).toHaveLength(0);
      for (const where of [`install_id = '${noScope.installId}' AND error_code = 'scope_not_approved:backend:call'`, `install_id = '${bare.installId}' AND error_code = 'backend_not_installed'`]) {
        expect((await auditRows(o.accountId, `phase = 'final' AND ${where}`)).length, where).toBe(1);
      }
    });

    it('answers workspace_paused, surface_off and rate_limited before it reads the backend', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      await admin.query(`UPDATE accounts SET owner_paused_at = now() WHERE id = $1`, [o.accountId]);
      expect(await code(await fetchOp(o, i))).toBe('workspace_paused');
      await admin.query(`UPDATE accounts SET owner_paused_at = NULL WHERE id = $1`, [o.accountId]);
      surfaceGateDeps.surfaceOf = (id) => (id === 'callAppBridge' ? 'always' : 'apps');
      surfaceGateDeps.read = async () => ({ surfaces: resolveSurfaces({ deployEnv: 'dev' }).map((x) => (x.key === 'apps' ? { ...x, on: false } : x)), fallback: false });
      const off = await fetchOp(o, i);
      expect([off.status, await code(off)]).toEqual([404, 'surface_off']);
      expect(await relayRows(i.installId)).toHaveLength(0);
    });

    it('a plain member may call it: the relay asks for the member role and no inner route', async () => {
      const o = await account();
      const m = await member(o.accountId);
      const i = await install(o, SCOPES);
      await backend(o, i);
      onWait = async () => void (await answer(i.installId, `state = 'answered', token = NULL, answer_status = 200, answer_body = 'ok'::bytea`));
      const res = await fetchOp(m, i);
      expect(res.status).toBe(200);
    });
  });

  describe('the arguments: unknown and malformed ones are invalid_request, and each is audited', () => {
    const bad: [string, Record<string, unknown>][] = [
      ['an unknown key', { method: 'GET', path: '/a', host: 'x' }],
      ['no method', { path: '/a' }],
      ['a method outside the list', { method: 'TRACE', path: '/a' }],
      ['a lower-case method', { method: 'get', path: '/a' }],
      ['no path', { method: 'GET' }],
      ['a path with no leading slash', { method: 'GET', path: 'a' }],
      ['a path that names another host', { method: 'GET', path: '//evil.test/a' }],
      ['a full URL', { method: 'GET', path: 'https://evil.test/a' }],
      ['a dot segment', { method: 'GET', path: '/a/../b' }],
      ['an encoded dot segment', { method: 'GET', path: '/a/%2e%2e/b' }],
      ['a mixed encoded dot segment', { method: 'GET', path: '/a/.%2e/b' }],
      ['a mixed encoded dot segment, other order', { method: 'GET', path: '/a/%2e./b' }],
      ['a mixed encoded dot segment, upper case', { method: 'GET', path: '/a/.%2E' }],
      ['a double slash inside the path', { method: 'GET', path: '/a//b' }],
      ['a percent that starts no escape', { method: 'GET', path: '/a%zz' }],
      ['a trailing percent', { method: 'GET', path: '/a%' }],
      ['a fragment', { method: 'GET', path: '/a#x' }],
      ['a space', { method: 'GET', path: '/a b' }],
      ['a control character', { method: 'GET', path: '/a\u0000b' }],
      ['a path over 2048 characters', { method: 'GET', path: `/${'a'.repeat(2048)}` }],
      ['a body that is not a string', { method: 'POST', path: '/a', body: { x: 1 } }],
      ['a body on a GET', { method: 'GET', path: '/a', body: 'x' }],
      ['a path that is not a string', { method: 'GET', path: 5 }],
    ];
    it.each(bad)('%s', async (_name, args) => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      const res = await fetchOp(o, i, args);
      expect(res.status).toBe(400);
      expect(await code(res)).toBe('invalid_request');
      expect(await relayRows(i.installId)).toHaveLength(0);
      expect(woken).toEqual([]);
      expect((await auditRows(o.accountId, `phase = 'final' AND outcome = 'refused' AND error_code = 'invalid_request'`)).length).toBe(1);
    });
    it('accepts a normal path with a query and a body on a POST', () => {
      expect(parseRelayArgs({ method: 'POST', path: '/items/1?x=a%20b&y=2', body: '{"a":1}' })).toMatchObject({ method: 'POST', path: '/items/1?x=a%20b&y=2' });
    });
  });

  describe('the op table: backend.fetch is a relay op, never a route', () => {
    it('is listed once as a relay op that names no route, and a route planted on it is a violation', () => {
      const rows = OP_TABLE.filter((r) => r.op === 'backend.fetch');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ cls: 'relay', scope: 'backend:call', writes: true });
      expect(validateOpTable(OP_TABLE, ROUTES)).toEqual([]);
      expect(validateOpTable([{ ...rows[0]!, operationId: 'listRuns' }], ROUTES)).toEqual(['backend.fetch: a relay op names a route']);
    });
    it('is called with no arguments naming a route: an operationId in args is refused as an unknown key', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      expect(await code(await fetchOp(o, i, { method: 'GET', path: '/a', operationId: 'listRuns' }))).toBe('invalid_request');
    });
  });

  describe('FA-14.2 the token and the wake', () => {
    it('queues one row bound to the account, install, machine and generation, holding the token, and wakes the account once', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      const runner = await backend(o, i, { generation: 3 });
      let seen: Record<string, unknown> | undefined;
      onWait = async () => {
        seen = (await relayRows(i.installId))[0];
        await answer(i.installId, `state = 'answered', token = NULL, answer_status = 201, answer_content_type = 'text/plain', answer_body = 'hello'::bytea`);
      };
      const res = await fetchOp(o, i, { method: 'POST', path: '/x?y=1', body: 'abc' });
      expect(await res.json()).toEqual({ result: { status: 201, content_type: 'text/plain', body_base64: Buffer.from('hello').toString('base64') } });
      expect(seen).toMatchObject({ account_id: o.accountId, install_id: i.installId, runner_id: runner, generation: 3, user_id: o.userId, method: 'POST', path: '/x?y=1', state: 'queued', token: `token-for-${i.installId}` });
      expect(Buffer.from(seen!.request_body as Buffer).toString()).toBe('abc');
      expect(new Date(seen!.expires_at as Date).getTime() - new Date(seen!.created_at as Date).getTime()).toBe(30_000);
      expect(woken).toEqual([o.accountId]);
      // CWE-459: the answered call, with its request and answer bodies, is removed once the caller has read it
      expect(await relayRows(i.installId)).toHaveLength(0);
    });
    it('every way a call ends removes its row: an error answer, and a call whose time ran out before the caller looked', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      onWait = async () => void (await answer(i.installId, `state = 'answered', token = NULL, answer_error = 'backend_crashed'`));
      expect(await code(await fetchOp(o, i, { method: 'POST', path: '/x', body: 'secret body' }))).toBe('backend_crashed');
      expect(await relayRows(i.installId)).toHaveLength(0);
      onWait = async () => void (await admin.query(`UPDATE app_relay_calls SET created_at = now() - interval '40 seconds', expires_at = now() - interval '10 seconds' WHERE install_id = $1`, [i.installId]));
      expect(await code(await fetchOp(o, i, { method: 'POST', path: '/x', body: 'secret body' }))).toBe('relay_timeout');
      expect(await relayRows(i.installId)).toHaveLength(0);
    });
    it('any enqueue on a machine sweeps that machine\'s rows older than 10 minutes, whichever install they belong to', async () => {
      const o = await account();
      const a = await install(o, SCOPES);
      const b = await install(o, SCOPES);
      const runner = await backend(o, a);
      await admin.query(`INSERT INTO app_backends (install_id, account_id, runner_id, generation, desired, reported_state) VALUES ($1, $2, $3, 1, 'running', 'running')`, [b.installId, o.accountId, runner]);
      await admin.query(`INSERT INTO app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, request_body, created_at, expires_at) VALUES ($1, $2, $3, 1, $4, 'POST', '/old', 'big'::bytea, now() - interval '11 minutes', now() - interval '10 minutes 30 seconds')`, [o.accountId, a.installId, runner, o.userId]);
      onWait = async () => void (await admin.query(`UPDATE app_relay_calls SET state = 'answered', token = NULL, answer_status = 204 WHERE install_id = $1 AND state = 'queued'`, [b.installId]));
      expect((await fetchOp(o, b)).status).toBe(200);
      expect(await relayRows(a.installId)).toHaveLength(0);
    });
    it('a signer that is off or throws answers backend_unavailable and queues nothing', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      relayDeps.mintToken = async () => {
        throw new Error('signer off');
      };
      expect(await code(await fetchOp(o, i))).toBe('backend_unavailable');
      expect(await relayRows(i.installId)).toHaveLength(0);
      expect(woken).toEqual([]);
    });
  });

  describe('the states', () => {
    it('machine_offline: a machine not heard from answers within 2 s, queues nothing and wakes nothing (FA-14.4)', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i, { heardSecondsAgo: 3600 });
      const t0 = Date.now();
      const res = await fetchOp(o, i);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('machine_offline');
      expect(await relayRows(i.installId)).toHaveLength(0);
      expect(woken).toEqual([]);
      expect(waits).toBe(0);
    });
    it('backend_crashed for a crashed, resource_abuse or failed report', async () => {
      for (const reported of ['crashed', 'resource_abuse', 'failed']) {
        const o = await account();
        const i = await install(o, SCOPES);
        await backend(o, i, { reported });
        expect(await code(await fetchOp(o, i)), reported).toBe('backend_crashed');
        expect(await relayRows(i.installId)).toHaveLength(0);
      }
    });
    it('backend_unavailable for a backend that is starting, stopped, not yet reported, or no longer wanted', async () => {
      for (const o2 of [{ reported: 'starting' }, { reported: 'stopped' }, { reported: null }, { desired: 'stopped' }, { desired: 'deleted' }]) {
        const o = await account();
        const i = await install(o, SCOPES);
        await backend(o, i, o2);
        expect(await code(await fetchOp(o, i)), JSON.stringify(o2)).toBe('backend_unavailable');
        expect(await relayRows(i.installId)).toHaveLength(0);
      }
    });
    it('backend_unavailable for a marketplace app on a machine that holds an engine project, re-derived on this call (C5)', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      const runner = await backend(o, i);
      await admin.query(`UPDATE apps SET origin = 'marketplace' WHERE id = $1`, [i.appId]);
      const repo = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, $3, 'p')`, [repo, o.accountId, Math.floor(Math.random() * 1e12)]);
      await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [repo, o.accountId, runner]);
      expect(await code(await fetchOp(o, i))).toBe('backend_unavailable');
      expect(await relayRows(i.installId)).toHaveLength(0);
    });
    it('the pure rule: no row, an unknown isolation word and a stale clock each refuse', () => {
      const t = { runnerId: 'r', generation: 1, desired: 'running', reportedState: 'running', isolation: 'allowed', lastSeenAt: new Date(), wakeCapable: false, queued: 0, today: 0 };
      const now = new Date();
      expect(relayRefusalFor(null, now)).toBe('backend_not_installed');
      expect(relayRefusalFor(t, now)).toBeNull();
      expect(relayRefusalFor({ ...t, isolation: 'machine_not_isolated' }, now)).toBe('backend_unavailable');
      expect(relayRefusalFor({ ...t, isolation: 'something_new' }, now)).toBe('backend_unavailable');
      expect(relayRefusalFor({ ...t, lastSeenAt: null }, now)).toBe('machine_offline');
    });
    it('relay_queue_full: calls past the per-machine depth cap are refused and none is added', async () => {
      const o = await account();
      const a = await install(o, SCOPES);
      const runner = await backend(o, a);
      relayDeps.limits = { queueCap: 2, install: 1000, account: 1000, day: 1000 };
      for (let n = 0; n < 2; n += 1) {
        await admin.query(`INSERT INTO app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, expires_at) VALUES ($1, $2, $3, 1, $4, 'GET', '/q', now() + interval '30 seconds')`, [o.accountId, a.installId, runner, o.userId]);
      }
      const res = await fetchOp(o, a);
      expect(res.status).toBe(429);
      expect(await code(res)).toBe('relay_queue_full');
      expect(await relayRows(a.installId)).toHaveLength(2);
      expect(woken).toEqual([]);
      // an expired queued row does not count
      await admin.query(`UPDATE app_relay_calls SET created_at = now() - interval '40 seconds', expires_at = now() - interval '10 seconds' WHERE install_id = $1`, [a.installId]);
      onWait = async () => void (await answer(a.installId, `state = 'answered', token = NULL, answer_status = 204`));
      expect((await fetchOp(o, a)).status).toBe(200);
    });
    it('rate_limited: the install per minute, the account per minute, and the install per day', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      onWait = async () => void (await answer(i.installId, `state = 'answered', token = NULL, answer_status = 204`));
      relayDeps.limits = { queueCap: 20, install: 2, account: 1000, day: 1000 };
      expect((await fetchOp(o, i)).status).toBe(200);
      expect((await fetchOp(o, i)).status).toBe(200);
      const limited = await fetchOp(o, i);
      expect(limited.status).toBe(429);
      expect(await code(limited)).toBe('rate_limited');
      expect((await admin.query(`SELECT 1 FROM app_bridge_calls WHERE account_id = $1 AND phase = 'aggregate' AND outcome = 'rate_limited'`, [o.accountId])).rowCount).toBeGreaterThan(0);

      const p = await account();
      const a = await install(p, SCOPES);
      const b = await install(p, SCOPES);
      await backend(p, a);
      await backend(p, b);
      onWait = async () => void (await admin.query(`UPDATE app_relay_calls SET state = 'answered', token = NULL, answer_status = 204 WHERE account_id = $1 AND state = 'queued'`, [p.accountId]));
      relayDeps.limits = { queueCap: 20, install: 1000, account: 2, day: 1000 };
      expect((await fetchOp(p, a)).status).toBe(200);
      expect((await fetchOp(p, b)).status).toBe(200);
      expect(await code(await fetchOp(p, a))).toBe('rate_limited');

      const q = await account();
      const d = await install(q, SCOPES);
      await backend(q, d);
      onWait = async () => void (await admin.query(`UPDATE app_relay_calls SET state = 'answered', token = NULL, answer_status = 204 WHERE account_id = $1 AND state = 'queued'`, [q.accountId]));
      relayDeps.limits = { queueCap: 20, install: 1000, account: 1000, day: 2 };
      expect((await fetchOp(q, d)).status).toBe(200);
      expect((await fetchOp(q, d)).status).toBe(200);
      expect(await code(await fetchOp(q, d))).toBe('rate_limited');
    });
  });

  describe('FA-14.3 sizes and the 25 s limit', () => {
    it('a request body over 1 MB is body_too_large and one of exactly 1 MB is queued', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      expect(() => parseRelayArgs({ method: 'POST', path: '/a', body: 'x'.repeat(RELAY_BODY_MAX_BYTES + 1) })).toThrowError(expect.objectContaining({ code: 'body_too_large', status: 413 }));
      expect(() => parseRelayArgs({ method: 'POST', path: '/a', body: 'é'.repeat(RELAY_BODY_MAX_BYTES / 2 + 1) })).toThrowError(expect.objectContaining({ code: 'body_too_large' }));
      expect(parseRelayArgs({ method: 'POST', path: '/a', body: 'x'.repeat(RELAY_BODY_MAX_BYTES) }).body).toHaveLength(RELAY_BODY_MAX_BYTES);
      await expect(relayFetch(appUserPool, { installId: i.installId, appId: i.appId, userId: o.userId, accountId: o.accountId, args: { method: 'POST', path: '/a', body: 'x'.repeat(RELAY_BODY_MAX_BYTES + 1) } })).rejects.toMatchObject({ code: 'body_too_large' });
      expect(await relayRows(i.installId)).toHaveLength(0);
      onWait = async () => void (await answer(i.installId, `state = 'answered', token = NULL, answer_status = 200`));
      await expect(relayFetch(appUserPool, { installId: i.installId, appId: i.appId, userId: o.userId, accountId: o.accountId, args: { method: 'POST', path: '/a', body: 'x'.repeat(RELAY_BODY_MAX_BYTES) } })).resolves.toMatchObject({ status: 200 });
    });
    it('a stored request body over 1 MB and an answer body over 4 MB cannot be written at all', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      const runner = await backend(o, i);
      const insert = (body: Buffer) => admin.query(`INSERT INTO app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, request_body, expires_at) VALUES ($1, $2, $3, 1, $4, 'POST', '/a', $5, now() + interval '30 seconds')`, [o.accountId, i.installId, runner, o.userId, body]);
      await expect(insert(Buffer.alloc(RELAY_BODY_MAX_BYTES + 1))).rejects.toThrow(/check/);
      await insert(Buffer.alloc(RELAY_BODY_MAX_BYTES));
      await expect(admin.query(`UPDATE app_relay_calls SET state = 'answered', token = NULL, answer_status = 200, answer_body = $2 WHERE install_id = $1`, [i.installId, Buffer.alloc(4 * 1024 * 1024 + 1)])).rejects.toThrow(/check/);
    });
    it('an answer the runner reports as over 4 MB is response_too_large', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      onWait = async () => void (await answer(i.installId, `state = 'answered', token = NULL, answer_error = 'response_too_large'`));
      const res = await fetchOp(o, i);
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('response_too_large');
    });
    it('a runner that reports the backend crashed mid-call is backend_crashed', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      onWait = async () => void (await answer(i.installId, `state = 'answered', token = NULL, answer_error = 'backend_crashed'`));
      expect(await code(await fetchOp(o, i))).toBe('backend_crashed');
    });
    it('a call nobody answers ends at 25 s as relay_timeout, with its token removed, and a later answer cannot revive it', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i);
      const start = clock;
      let rowId = '';
      onWait = async (n) => {
        if (n === 1) rowId = (await relayRows(i.installId))[0].id;
      };
      const res = await fetchOp(o, i);
      expect(res.status).toBe(408);
      expect(await code(res)).toBe('relay_timeout');
      expect(clock - start).toBeGreaterThanOrEqual(25_000);
      expect(clock - start).toBeLessThan(27_000);
      // the ended call, its token and its body are gone once the result was read
      expect(await relayRows(i.installId)).toHaveLength(0);
      const late = await admin.query(`UPDATE app_relay_calls SET state = 'answered', answer_status = 200 WHERE id = $1 AND state = 'queued'`, [rowId]);
      expect(late.rowCount).toBe(0);
      expect((await auditRows(o.accountId, `phase = 'final' AND error_code = 'relay_timeout'`)).length).toBe(1);
    });
  });

  describe('two installs on one machine (CWE-770, CWE-639)', () => {
    async function sharedMachine() {
      const o = await account();
      const a = await install(o, SCOPES);
      const b = await install(o, SCOPES);
      const runner = await backend(o, a);
      await admin.query(`INSERT INTO app_backends (install_id, account_id, runner_id, generation, desired, reported_state) VALUES ($1, $2, $3, 1, 'running', 'running')`, [b.installId, o.accountId, runner]);
      return { o, a, b, runner };
    }
    const queueFor = async (o: Who, i: Inst, runner: string, n: number) => {
      for (let k = 0; k < n; k += 1) {
        await admin.query(`INSERT INTO app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, token, expires_at) VALUES ($1, $2, $3, 1, $4, 'GET', '/a', $5, now() + interval '30 seconds')`, [o.accountId, i.installId, runner, o.userId, `fx-app-backend:${i.installId}`]);
      }
    };

    it('an install at its share of the queue is refused, and the other install on the machine still gets in with its own row and token', async () => {
      const { o, a, b, runner } = await sharedMachine();
      relayDeps.mintToken = async (c) => `fx-app-backend:${c.installId}`;
      await queueFor(o, a, runner, 5);
      const refused = await fetchOp(o, a);
      expect(refused.status).toBe(429);
      expect(await code(refused)).toBe('relay_queue_full');
      expect(await relayRows(a.installId)).toHaveLength(5);

      let seen: Record<string, unknown>[] = [];
      onWait = async () => {
        seen = await relayRows(b.installId);
        await answer(b.installId, `state = 'answered', token = NULL, answer_status = 204`);
      };
      const ok = await fetchOp(o, b);
      expect(ok.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ install_id: b.installId, runner_id: runner, token: `fx-app-backend:${b.installId}` });
      expect(JSON.stringify(seen)).not.toContain(a.installId);
      // A's rows are untouched and still carry A's own audience
      for (const r of await relayRows(a.installId)) expect(r).toMatchObject({ install_id: a.installId, token: `fx-app-backend:${a.installId}` });
    });

    it('the share counts only queued calls inside their 30 s: an ended or expired one frees it', async () => {
      const { o, a, runner } = await sharedMachine();
      await queueFor(o, a, runner, 5);
      await admin.query(`UPDATE app_relay_calls SET state = 'answered', token = NULL, answer_status = 204 WHERE install_id = $1 AND id IN (SELECT id FROM app_relay_calls WHERE install_id = $1 LIMIT 2)`, [a.installId]);
      onWait = async () => void (await answer(a.installId, `state = 'answered', token = NULL, answer_status = 204`));
      expect((await fetchOp(o, a)).status).toBe(200);
    });

    it('the machine cap still holds across installs, and a user id that is not the session\'s is refused by the function', async () => {
      const { o, a, b, runner } = await sharedMachine();
      relayDeps.limits = { queueCap: 6, installCap: 5, install: 1000, account: 1000, day: 1000 };
      await queueFor(o, a, runner, 5);
      await queueFor(o, b, runner, 1);
      expect(await code(await fetchOp(o, b))).toBe('relay_queue_full');
      const other = await member(o.accountId);
      const c = await appUserPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`, [o.accountId, o.userId]);
        await expect(c.query(`SELECT * FROM app_relay_enqueue($1::uuid, $2::uuid, 1, 'GET', '/x', NULL, 't', 20, 5, 5000)`, [b.installId, other.userId])).rejects.toThrow(/refused/);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    });
  });

  describe('the relay row is the caller own', () => {
    it("another account cannot read, cancel or enqueue against this call's install, and app_user has no table access", async () => {
      const a = await account();
      const b = await account();
      const i = await install(a, SCOPES);
      const runner = await backend(a, i);
      const { rows } = await admin.query<{ id: string }>(`INSERT INTO app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, token, expires_at) VALUES ($1, $2, $3, 1, $4, 'GET', '/q', 'secret-token', now() + interval '30 seconds') RETURNING id`, [a.accountId, i.installId, runner, a.userId]);
      const id = rows[0]!.id;
      const asB = async <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
        const c = await appUserPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`, [b.accountId, b.userId]);
          return await fn(c);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          c.release();
        }
      };
      expect((await asB((c) => c.query(`SELECT * FROM app_relay_wait($1::uuid)`, [id]))).rows).toHaveLength(0);
      await asB((c) => c.query(`SELECT app_relay_cancel($1::uuid, 'cancelled')`, [id]));
      expect((await relayRows(i.installId))[0]).toMatchObject({ state: 'queued', token: 'secret-token' });
      expect((await asB((c) => c.query(`SELECT * FROM app_relay_target($1::uuid)`, [i.installId]))).rows).toHaveLength(0);
      const enq = await asB((c) => c.query(`SELECT * FROM app_relay_enqueue($1::uuid, $2::uuid, 1, 'GET', '/x', NULL, 't', 20, 5, 5000)`, [i.installId, b.userId]));
      expect(enq.rows[0]).toMatchObject({ o_id: null, o_refusal: 'backend_unavailable' });
      await expect(asB((c) => c.query(`SELECT token FROM app_relay_calls`))).rejects.toThrow(/permission denied/);
      await expect(asB((c) => c.query(`SELECT app_relay_cancel($1::uuid, 'queued')`, [id]))).rejects.toThrow(/refused/);
    });
    it('a backend whose generation moved on between the read and the write is refused, not queued', async () => {
      const o = await account();
      const i = await install(o, SCOPES);
      await backend(o, i, { generation: 2 });
      const c = await appUserPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`, [o.accountId, o.userId]);
        const r = await c.query(`SELECT * FROM app_relay_enqueue($1::uuid, $2::uuid, 1, 'GET', '/x', NULL, 't', 20, 5, 5000)`, [i.installId, o.userId]);
        expect(r.rows[0]).toMatchObject({ o_id: null, o_refusal: 'backend_unavailable' });
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      expect(await relayRows(i.installId)).toHaveLength(0);
    });
  });

  async function account(o: { status?: 'paused' } = {}): Promise<Who> {
    return seedAccountWithMember(admin, { role: 'owner', ...o });
  }
  async function member(accountId: string): Promise<Who> {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [accountId, userId, 'member']);
    return { accountId, userId };
  }
});

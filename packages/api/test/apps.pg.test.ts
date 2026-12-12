import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { AppCatalog } from '@fx/db/src/appCatalog.js';
import { PgBundleStore } from '@fx/db/src/appBlobs.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { APP_REFUSALS, appRoutes, appRouteDeps, mapAppError } from '../src/routes/apps.js';
import { surfaceOfOperation } from '../src/routeSurfaces.js';
import { surfaceGateDeps } from '../src/surfaceGate.js';
import { resolveSurfaces } from '@fx/features/src/surfaces.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { seedAccountWithMember } from './helpers/seed.js';

/**
 * D#473 FA-03c-1: the owner's app routes (list, audit, install, uninstall, delete) through the real dispatcher on a real Postgres with forced row-level security and the catalogue's definer functions.
 * Nothing here is stubbed except the takedown seam (`appRouteDeps.isTakenDown`), which FA-18 fills, and the surface reader in the one test that turns `apps` off.
 */
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const SCOPES = ['engine:timeline:read', 'repos:read'];
const manifest = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'index.html', scopes: SCOPES } as unknown as Parameters<AppCatalog['createVersion']>[2]['manifest'];
const BASE = 'http://localhost/api/v1/apps';
type Who = { accountId: string; userId: string };
interface Err { error: { code: string; message: string; request_id: string } }
const MIGRATION = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations', '1164_app_catalog.sql');
const ROUTE_IDS = ['listApps', 'listAppAudit', 'installApp', 'uninstallApp', 'deleteApp', 'approveAppVersion', 'rejectAppVersion', 'revokeAppScope', 'getAppModelLimits', 'setAppModelLimits'];
// setAppModelLimits is owner-only (an admin is refused), so it is not in the loops below that expect an admin to pass; app-bridge.model.pg.test.ts covers it.
const EXTRA: Array<[string, string, unknown?]> = [['POST', '/versions/approve', { bundleSha256: 'a'.repeat(64), scopes: [] }], ['POST', '/versions/reject'], ['POST', '/scopes/revoke', { scope: 'repos:read' }], ['GET', '/model-limits']];

describe('owner app routes (FA-03c-1 and -2)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  const saved = { surfaceOf: surfaceGateDeps.surfaceOf, read: surfaceGateDeps.read, takenDown: appRouteDeps.isTakenDown };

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
    await Promise.all([adminPool.end(), appUserPool.end(), platformOpsPool.end()]);
  });
  beforeEach(async () => {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
  });
  afterEach(() => {
    surfaceGateDeps.surfaceOf = saved.surfaceOf;
    surfaceGateDeps.read = saved.read;
    appRouteDeps.isTakenDown = saved.takenDown;
  });

  const cookie = async (who: Who) => `${SESSION_COOKIE_NAME}=${await signSession(who)}`;
  async function call(who: Who | { bearer: string }, method: string, path: string, body?: unknown, keepLimits = false): Promise<Response> {
    if (!keepLimits) await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const headers: Record<string, string> = 'bearer' in who ? { authorization: `Bearer ${who.bearer}` } : { cookie: await cookie(who) };
    if (body !== undefined) headers['content-type'] = 'application/json';
    return handleApiRequest(new Request(`${BASE}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), appUserPool, platformOpsPool, ROUTES);
  }
  const errOf = async (res: Response): Promise<{ status: number; code: string; message: string }> => {
    const j = (await res.json()) as Err;
    return { status: res.status, code: j.error.code, message: j.error.message };
  };
  const n = async (sql: string, args: unknown[] = []): Promise<number> => Number((await admin.query<{ n: string }>(sql, args)).rows[0]!.n);
  const acting = (accountId: string) => admin.query(`SELECT set_config('app.account_id', $1, false)`, [accountId]);
  const member = async (accountId: string, role: 'member' | 'admin', name: string | null = null): Promise<Who> => {
    const userId = randomUUID();
    await admin.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [userId, `${userId}@example.test`, name]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [accountId, userId, role]);
    return { accountId, userId };
  };
  const owner = async (opts: { status?: 'paused' | 'cancelled' } = {}): Promise<Who> => {
    const who = await seedAccountWithMember(admin, { role: 'owner', ...opts });
    await admin.query('UPDATE users SET name = $2 WHERE id = $1', [who.userId, 'Olive Owner']);
    return who;
  };
  /** An app with one pending version made through the real catalogue (the publish API is FA-10). */
  async function seedApp(who: Who, name = 'Board', createdBy: string | null = who.userId, scopes: string[] = SCOPES): Promise<{ appId: string; hash: string }> {
    await acting(who.accountId);
    const cat = new AppCatalog(admin);
    const store = new PgBundleStore(admin);
    const tag = randomUUID();
    const text = `<html>${tag}</html>`;
    await store.put(new TextEncoder().encode(text), 'text/html; charset=utf-8');
    const appId = await cat.create(name, who.userId, 99);
    const hash = sha(`bundle ${tag}`);
    await cat.createVersion(appId, createdBy as string, { version: '1.0.0', manifest: { ...manifest, scopes } as unknown as typeof manifest, bundleSha256: hash, files: [{ path: 'index.html', sha256: sha(text), contentType: 'text/html; charset=utf-8' }] });
    return { appId, hash };
  }
  const installRow = (appId: string) => n('SELECT count(*) AS n FROM app_installs WHERE app_id = $1', [appId]);
  const auditCount = (accountId: string) => n('SELECT count(*) AS n FROM app_audit WHERE account_id = $1', [accountId]);
  const install = (who: Who, appId: string, hash: string, scopes: string[] = SCOPES) => call(who, 'POST', `/${appId}/install`, { bundleSha256: hash, scopes });

  it('every control: session only, admin or owner, and a malformed id is 400', async () => {
    const o = await owner();
    const admn = await member(o.accountId, 'admin');
    const plain = await member(o.accountId, 'member');
    const bearer = generateToken();
    await insertApiToken(appUserPool, { accountId: o.accountId, createdBy: o.userId, tokenHash: hashToken(bearer), displayHint: 'fxat_...test', scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    const id = randomUUID();
    const body = { bundleSha256: 'a'.repeat(64), scopes: [] };
    const calls: Array<[string, string, unknown?]> = [['GET', ''], ['GET', '/audit'], ['POST', `/${id}/install`, body], ['POST', `/${id}/uninstall`], ['DELETE', `/${id}`], ...EXTRA.map(([m, p, b]): [string, string, unknown?] => [m, `/${id}${p}`, b])];
    expect(appRoutes.map((r) => r.operationId).sort()).toEqual([...ROUTE_IDS].sort());
    for (const [method, path, b] of calls) {
      const label = `${method} ${path}`;
      expect(await errOf(await call({ bearer }, method, path, b)), label).toMatchObject({ status: 403, code: 'session_required' });
      expect(await errOf(await call(plain, method, path, b)), label).toMatchObject({ status: 403, code: 'insufficient_role' });
      for (const who of [admn, o]) expect([200, 404, 409], label).toContain((await call(who, method, path, b)).status);
    }
    expect(await errOf(await call(o, 'DELETE', '/not-a-uuid'))).toMatchObject({ status: 400, code: 'invalid_request' });
    expect(await errOf(await call(o, 'POST', `/${id}/install`, { ...body, files: [] }))).toMatchObject({ status: 422 });
    expect(await errOf(await call(o, 'POST', `/${id}/install`, { bundleSha256: 'nothex', scopes: [] }))).toMatchObject({ status: 422 });
    expect(await errOf(await call(o, 'POST', `/${id}/install`, { ...body, scopes: ['repos:read', 'repos:read'] }))).toMatchObject({ status: 422 });
  });

  it('another account answers exactly like a random id, and its rows do not move', async () => {
    const a = await owner();
    const b = await owner();
    const { appId, hash } = await seedApp(a);
    const stranger = randomUUID();
    const pairs: Array<[string, string, (id: string) => unknown]> = [['POST', 'install', (_) => ({ bundleSha256: hash, scopes: [] })], ['POST', 'uninstall', () => undefined], ['POST', 'versions/approve', () => ({ bundleSha256: hash, scopes: [] })], ['POST', 'versions/reject', () => undefined], ['POST', 'scopes/revoke', () => ({ scope: 'repos:read' })]];
    for (const [method, op, bodyOf] of pairs) {
      const theirs = await errOf(await call(b, method, `/${appId}/${op}`, bodyOf(appId)));
      const random = await errOf(await call(b, method, `/${stranger}/${op}`, bodyOf(stranger)));
      expect(theirs).toEqual(random);
      expect(theirs).toMatchObject({ status: 404, code: 'app_not_found' });
    }
    const del = await errOf(await call(b, 'DELETE', `/${appId}`));
    expect(del).toEqual(await errOf(await call(b, 'DELETE', `/${stranger}`)));
    expect(await installRow(appId)).toBe(0);
    expect(await n('SELECT count(*) AS n FROM apps WHERE id = $1', [appId])).toBe(1);
    expect(await auditCount(b.accountId)).toBe(0);
    // each account lists only its own
    expect(((await (await call(b, 'GET', '')).json()) as { items: unknown[] }).items).toEqual([]);
  });

  it('install checks the hash on the server and grants exactly the scopes sent; list shows the row', async () => {
    const o = await owner();
    const { appId, hash } = await seedApp(o);
    expect(await errOf(await install(o, appId, sha('another bundle')))).toMatchObject({ status: 409, code: 'version_mismatch' });
    expect(await errOf(await install(o, appId, hash, ['runs:read']))).toMatchObject({ status: 422, code: 'scope_not_requested' });
    expect(await installRow(appId)).toBe(0);
    const ok = await install(o, appId, hash, ['repos:read']);
    expect(ok.status).toBe(201);
    const installId = ((await ok.json()) as { installId: string }).installId;
    expect(installId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await errOf(await install(o, appId, hash, []))).toMatchObject({ status: 409, code: 'already_installed' });
    const listed = async () => ((await (await call(o, 'GET', '')).json()) as { items: Array<Record<string, unknown>> }).items;
    const base = { appId, appName: 'Board', version: '1.0.0', displayName: 'Board 1.0.0', status: 'approved', requestedScopes: SCOPES, approvedScopes: ['repos:read'], installed: true, uploaderName: 'Olive Owner', bundleSha256: hash, uploadedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), backend: { declared: false, egress: [], egressFromSecret: [], impliedEgress: [], connections: [] } };
    // the install record the app window is built from: the real install id and the manifest's entry, and no origin while the setting is unset
    expect(await listed()).toEqual([{ ...base, installId, entry: 'index.html', usercontentOrigin: null }]);
    const before = process.env.FX_USERCONTENT_DOMAIN;
    process.env.FX_USERCONTENT_DOMAIN = 'Apps.Usercontent-Fake.test';
    try {
      expect((await listed())[0]!.usercontentOrigin).toBe(`https://${installId}.apps.usercontent-fake.test`);
      process.env.FX_USERCONTENT_DOMAIN = 'not a domain';
      expect((await listed())[0]!.usercontentOrigin).toBeNull();
    } finally {
      if (before === undefined) delete process.env.FX_USERCONTENT_DOMAIN;
      else process.env.FX_USERCONTENT_DOMAIN = before;
    }
    // uninstalled: the same row loses the install record, never shows a stale one
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(200);
    expect(await listed()).toEqual([{ ...base, approvedScopes: [], installed: false, installId: null, entry: null, usercontentOrigin: null }]);
  });

  it('list carries each version\'s upload time and what its manifest says about a backend, so the consent can show every host', async () => {
    const o = await owner();
    await acting(o.accountId);
    const cat = new AppCatalog(admin);
    const text = `<html>${randomUUID()}</html>`;
    await new PgBundleStore(admin).put(new TextEncoder().encode(text), 'text/html; charset=utf-8');
    const backend = { runtime: 'node22', entry: 'server.js', secrets: [{ name: 'DB_URL', label: 'Database' }], egress: ['api.example.com', 'hooks.example.org'], egress_from_secret: ['DB_URL'], data_mb: 10 };
    const connections = [{ provider: 'google', scopes: ['gmail.readonly'], client: 'publisher' }];
    const m = { ...manifest, name: 'Hosted', backend, connections } as unknown as Parameters<AppCatalog['createVersion']>[2]['manifest'];
    const appId = await cat.create('Hosted', o.userId, 99);
    const hash = sha(`hosted ${text}`);
    await cat.createVersion(appId, o.userId, { version: '1.0.0', manifest: m, bundleSha256: hash, files: [{ path: 'index.html', sha256: sha(text), contentType: 'text/html; charset=utf-8' }] });
    const plain = await seedApp(o, 'Plain');
    const items = ((await (await call(o, 'GET', '')).json()) as { items: Array<{ appId: string; uploadedAt: string; backend: unknown }> }).items;
    const row = (id: string) => items.find((i) => i.appId === id)!;
    // FA-21.2 through the stored manifest: the catalogue's host is listed apart from the author's, and the connection reads in words.
    expect(row(appId).backend).toEqual({
      declared: true, egress: ['api.example.com', 'hooks.example.org'], egressFromSecret: ['DB_URL'], impliedEgress: ['gmail.googleapis.com'],
      connections: [{ provider: 'google', providerName: 'Google', client: 'publisher', restricted: true, scopes: [{ id: 'gmail.readonly', label: 'read your email', restricted: true }] }],
    });
    expect(row(plain.appId).backend).toEqual({ declared: false, egress: [], egressFromSecret: [], impliedEgress: [], connections: [] });
    const at = (await admin.query<{ at: Date }>('SELECT created_at AS at FROM app_versions WHERE app_id = $1', [appId])).rows[0]!.at;
    expect(row(appId).uploadedAt).toBe(at.toISOString());
  });

  it('every refusal the migration can raise has its status and code; an unknown error is a 500 with no database text', async () => {
    const codes = [...[MIGRATION, MIGRATION.replace('1164_app_catalog', '1181_app_version_files_validation')].map((f) => readFileSync(f, 'utf8')).join('\n').matchAll(/RAISE EXCEPTION '([a-z_]+)'/g)].map((m) => m[1]!);
    expect(codes.length).toBeGreaterThan(5);
    for (const code of new Set(codes)) {
      expect(APP_REFUSALS[code], `the table has no entry for ${code}`).toBeDefined();
      expect(mapAppError(new Error(code))).toMatchObject({ status: APP_REFUSALS[code]!.status, code });
    }
    // FU-629 backstop: the file list's own constraints answer 422 invalid_files, other constraint violations stay unmapped.
    const pgError = (code: string, constraint: string) => Object.assign(new Error('duplicate key value violates unique constraint'), { code, constraint });
    for (const e of [pgError('23505', 'app_blob_refs_pkey'), pgError('23514', 'app_blob_refs_path_check')]) expect(mapAppError(e)).toMatchObject({ status: 422, code: 'invalid_files' });
    const other = pgError('23505', 'apps_pkey');
    expect(mapAppError(other)).toBe(other);
    const secret = new Error('relation "app_secret_table" does not exist');
    expect(mapAppError(secret)).toBe(secret);
    expect(mapAppError(new Error('constructor'))).toMatchObject({ message: 'constructor' });
    const o = await owner();
    const { appId, hash } = await seedApp(o);
    appRouteDeps.isTakenDown = async () => { throw secret; };
    const res = await install(o, appId, hash);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(JSON.parse(text).error.code).toBe('internal_error');
    expect(text).not.toContain('app_secret_table');
    expect(await installRow(appId)).toBe(0);
  });

  it('a taken-down app cannot be installed (the seam FA-18 fills), uninstall and delete still work', async () => {
    const o = await owner();
    const { appId, hash } = await seedApp(o);
    appRouteDeps.isTakenDown = async (_c, id) => id === appId;
    expect(await errOf(await install(o, appId, hash))).toMatchObject({ status: 409, code: 'app_taken_down' });
    expect(await installRow(appId)).toBe(0);
    appRouteDeps.isTakenDown = saved.takenDown;
    expect((await install(o, appId, hash)).status).toBe(201);
    appRouteDeps.isTakenDown = async () => true;
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(200);
    expect((await call(o, 'DELETE', `/${appId}`)).status).toBe(200);
  });

  it('with the pipeline off the pipeline scopes are not offered, not granted and not lost; the engine scopes stay (FA-06.4 b)', async () => {
    const o = await owner();
    const ASKED = ['runs:read', 'runs:cancel', 'work_items:read', 'work_items:write', 'discussions:read', 'comments:write', 'repos:read', 'engine:repos:read'];
    const PIPELINE = ASKED.slice(0, 6);
    const ENGINE = ['repos:read', 'engine:repos:read'];
    const stub = (pipeline: boolean) => {
      const snap = { surfaces: resolveSurfaces({ deployEnv: 'dev' }).map((x) => (x.key === 'pipeline' ? { ...x, on: pipeline } : x)), fallback: false } as Awaited<ReturnType<typeof surfaceGateDeps.read>>;
      surfaceGateDeps.read = async () => snap;
    };
    const row = async (version: string) => ((await (await call(o, 'GET', '')).json()) as { items: Array<{ version: string; requestedScopes: string[]; approvedScopes: string[] }> }).items.find((r) => r.version === version)!;
    const { appId, hash: v1 } = await seedApp(o, 'Board', o.userId, ASKED);
    // pipeline off: the listing leaves the six out, and a stale screen that sends one gets nothing granted and nothing written
    stub(false);
    expect([...(await row('1.0.0')).requestedScopes].sort()).toEqual([...ENGINE].sort());
    const audits = await auditCount(o.accountId);
    for (const scope of PIPELINE) expect(await errOf(await install(o, appId, v1, [scope, 'repos:read'])), scope).toMatchObject({ status: 422, code: 'scope_not_requested' });
    expect(await installRow(appId)).toBe(0);
    expect(await auditCount(o.accountId)).toBe(audits);
    // pipeline on: all eight are offered, and an install takes all of them
    stub(true);
    expect([...(await row('1.0.0')).requestedScopes].sort()).toEqual([...ASKED].sort());
    expect((await install(o, appId, v1, ASKED)).status).toBe(201);
    // an update approved while the pipeline is off: the owner never saw the six, and what they had approved is neither shown as dropped nor removed
    const v2 = await addUpdate(o, appId, ASKED);
    stub(false);
    const inst = await row('1.0.0');
    expect([...inst.approvedScopes].sort()).toEqual([...ENGINE].sort());
    expect(await errOf(await approve(o, appId, v2, ['runs:read']))).toMatchObject({ status: 422, code: 'scope_not_requested' });
    expect((await approve(o, appId, v2, ENGINE)).status).toBe(200);
    stub(true);
    expect((await bridgeView(appId)).scopes).toEqual([...ASKED].sort());
    expect([...(await row('2.0.0')).approvedScopes].sort()).toEqual([...ASKED].sort());
  });

  it('with apps off every route is a 404 surface_off before the body, the database or a rate bucket is touched', async () => {
    const o = await owner();
    const { appId, hash } = await seedApp(o);
    const off = { surfaces: resolveSurfaces({ deployEnv: 'dev' }).map((x) => (x.key === 'apps' ? { ...x, on: false } : x)), fallback: false } as Awaited<ReturnType<typeof surfaceGateDeps.read>>;
    surfaceGateDeps.surfaceOf = surfaceOfOperation;
    surfaceGateDeps.read = async () => off;
    for (const id of ROUTE_IDS) expect(surfaceOfOperation(id), id).toBe('apps');
    const list = vi.spyOn(AppCatalog.prototype, 'list');
    const taken = vi.spyOn(appRouteDeps, 'isTakenDown');
    const approve = vi.spyOn(AppCatalog.prototype, 'approve');
    const before = await n("SELECT count(*) AS n FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const calls: Array<[string, string, unknown?]> = [['GET', ''], ['GET', '/audit'], ['POST', `/${appId}/install`, { bundleSha256: hash, scopes: [] }], ['POST', `/${appId}/uninstall`], ['DELETE', `/${appId}`], ...EXTRA.map(([m, p, b]): [string, string, unknown?] => [m, `/${appId}${p}`, b])];
    for (const [method, path, b] of calls) {
      const res = await call(o, method, path, b, true);
      expect(await errOf(res), `${method} ${path}`).toMatchObject({ status: 404, code: 'surface_off' });
    }
    expect(list).not.toHaveBeenCalled();
    expect(taken).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    expect(await n("SELECT count(*) AS n FROM rate_limit_windows WHERE bucket_key LIKE 'session%'")).toBe(before);
    expect(await installRow(appId)).toBe(0);
    list.mockRestore();
    taken.mockRestore();
    approve.mockRestore();
  });

  it.each(['paused', 'cancelled'] as const)('a %s account cannot install but can always uninstall and delete', async (status) => {
    const o = await owner({ status });
    const first = await seedApp(o, 'First');
    const second = await seedApp(o, 'Second');
    await acting(o.accountId);
    await new AppCatalog(admin).install(second.appId, o.userId, second.hash, SCOPES);
    expect(await errOf(await install(o, first.appId, first.hash))).toMatchObject({ status: 409, code: 'account_not_active' });
    expect(await installRow(first.appId)).toBe(0);
    expect((await call(o, 'POST', `/${second.appId}/uninstall`)).status).toBe(200);
    expect((await call(o, 'DELETE', `/${first.appId}`)).status).toBe(200);
  });

  it('the 31st write in a minute is a 429 with Retry-After and changes nothing; another account is not limited', async () => {
    const a = await owner();
    const a2 = await member(a.accountId, 'admin');
    const b = await owner();
    const { appId, hash } = await seedApp(a);
    // two admins of one account share the account's budget: a bucket kept per user would never refuse
    for (let i = 0; i < 30; i++) expect((await call(i % 2 === 0 ? a : a2, 'POST', `/${appId}/uninstall`, undefined, true)).status).toBe(409);
    await acting(a.accountId);
    await new AppCatalog(admin).install(appId, a.userId, hash, SCOPES);
    const before = await auditCount(a.accountId);
    for (const who of [a, a2]) {
      const limited = await call(who, 'POST', `/${appId}/uninstall`, undefined, true);
      expect(await errOf(limited)).toMatchObject({ status: 429, code: 'rate_limited' });
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect(await installRow(appId)).toBe(1);
    expect(await auditCount(a.accountId)).toBe(before);
    expect((await call(b, 'POST', `/${randomUUID()}/uninstall`, undefined, true)).status).toBe(404);
  });

  it('the audit list shows one row per action with the actor and the name, a refusal adds none, and a deleted app keeps its name', async () => {
    const o = await owner();
    const { appId, hash } = await seedApp(o, '<b>Board</b>', null as unknown as string);
    // a version with no recorded uploader reads "Unknown", never null
    const listed = ((await (await call(o, 'GET', '')).json()) as { items: Array<{ uploaderName: string; appName: string }> }).items;
    expect(listed[0]).toMatchObject({ uploaderName: 'Unknown', appName: '<b>Board</b>' });
    const audit = async (limit = 50) => ((await (await call(o, 'GET', `/audit?limit=${limit}`)).json()) as { items: Array<{ action: string; actorName: string; appName: string; detail: unknown }> }).items;
    const base = (await audit()).length;
    await install(o, appId, sha('wrong'));
    expect((await audit()).length).toBe(base);
    expect((await install(o, appId, hash)).status).toBe(201);
    let rows = await audit();
    expect(rows.length).toBe(base + 1);
    expect(rows[0]).toMatchObject({ action: 'installed', actorName: 'Olive Owner', appName: '<b>Board</b>' });
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(200);
    expect((await audit())[0]).toMatchObject({ action: 'uninstalled', actorName: 'Olive Owner' });
    expect((await call(o, 'DELETE', `/${appId}`)).status).toBe(200);
    rows = await audit();
    expect(rows.slice(0, 3).map((r) => r.action)).toEqual(['app_deleted', 'uninstalled', 'installed']);
    expect(rows.every((r) => r.appName === '<b>Board</b>')).toBe(true);
    expect(JSON.stringify(rows.map((r) => [r.appName, r.actorName]))).not.toMatch(/null|undefined/);
    expect((await audit(1)).length).toBe(1);
    expect((await call(o, 'GET', '/audit?limit=201')).status).toBe(422);
    expect((await call(o, 'GET', '/audit?limit=0')).status).toBe(422);
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(404);
  });

  // ---- FA-03c-2: approve, reject, revoke, the takedown check, and what the bridge reads after each undo ----
  const SCOPES2 = [...SCOPES, 'runs:read'];
  /** A second version, pending, whose manifest asks for one more scope (an update), made through the real catalogue. */
  async function addUpdate(who: Who, appId: string, scopes: string[] = SCOPES2): Promise<string> {
    await acting(who.accountId);
    const tag = randomUUID();
    const text = `<html>${tag}</html>`;
    await new PgBundleStore(admin).put(new TextEncoder().encode(text), 'text/html; charset=utf-8');
    const hash = sha(`update ${tag}`);
    const m = { ...manifest, version: '2.0.0', scopes } as unknown as Parameters<AppCatalog['createVersion']>[2]['manifest'];
    await new AppCatalog(admin).createVersion(appId, who.userId, { version: '2.0.0', manifest: m, bundleSha256: hash, files: [{ path: 'index.html', sha256: sha(text), contentType: 'text/html; charset=utf-8' }] });
    return hash;
  }
  /** What the bridge reads on every call and caches nowhere (C5): the install row, its approved scopes and the approved hash, straight from the rows. The bridge itself is FA-04/FA-05 and is not in this tree. */
  async function bridgeView(appId: string): Promise<{ installed: boolean; scopes: string[]; hash: string | null }> {
    const inst = await admin.query<{ id: string; sha: string }>('SELECT i.id, v.bundle_sha256 AS sha FROM app_installs i JOIN app_versions v ON v.id = i.version_id WHERE i.app_id = $1', [appId]);
    if (inst.rows.length === 0) return { installed: false, scopes: [], hash: null };
    const sc = await admin.query<{ scope: string }>('SELECT scope FROM app_install_scopes WHERE install_id = $1 ORDER BY scope', [inst.rows[0]!.id]);
    return { installed: true, scopes: sc.rows.map((r) => r.scope), hash: inst.rows[0]!.sha };
  }
  const approve = (who: Who, appId: string, hash: string, scopes: string[]) => call(who, 'POST', `/${appId}/versions/approve`, { bundleSha256: hash, scopes });
  const reject = (who: Who, appId: string) => call(who, 'POST', `/${appId}/versions/reject`);
  const revoke = (who: Who, appId: string, scope: string) => call(who, 'POST', `/${appId}/scopes/revoke`, { scope });
  const pendingRows = (appId: string) => n("SELECT count(*) AS n FROM app_versions WHERE app_id = $1 AND status = 'pending'", [appId]);
  const auditRows = async (o: Who) => ((await (await call(o, 'GET', '/audit?limit=200')).json()) as { items: Array<{ action: string; actorName: string; detail: { added?: string[]; removed?: string[]; scope?: string } }> }).items;

  it('approve sets exactly the scopes sent: a scope the update added is granted only when ticked, and a stale client never gets it', async () => {
    const o = await owner();
    const { appId, hash: v1 } = await seedApp(o);
    expect((await install(o, appId, v1)).status).toBe(201);
    const v2 = await addUpdate(o, appId);
    // the approved version keeps running, and the list shows both for the screen's diff
    const rows = ((await (await call(o, 'GET', '')).json()) as { items: Array<{ version: string; status: string; installed: boolean }> }).items;
    expect(rows.map((r) => [r.version, r.status, r.installed]).sort()).toEqual([['1.0.0', 'approved', true], ['2.0.0', 'pending', false]]);
    const audits = (await auditRows(o)).length;
    // refusals change nothing and write no row
    expect(await errOf(await approve(o, appId, sha('other'), SCOPES))).toMatchObject({ status: 409, code: 'version_mismatch' });
    expect(await errOf(await approve(o, appId, v1, SCOPES))).toMatchObject({ status: 409, code: 'version_mismatch' });
    expect(await errOf(await approve(o, appId, v2, ['usage:read']))).toMatchObject({ status: 422, code: 'scope_not_requested' });
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: [...SCOPES].sort(), hash: v1 });
    expect((await auditRows(o)).length).toBe(audits);
    // a client holding the old list gets the update without the new scope, and dropping one is recorded
    expect((await approve(o, appId, v2, ['repos:read'])).status).toBe(200);
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: ['repos:read'], hash: v2 });
    expect(await pendingRows(appId)).toBe(0);
    const a = await auditRows(o);
    expect(a.length).toBe(audits + 1);
    expect(a[0]).toMatchObject({ action: 'version_approved', actorName: 'Olive Owner', detail: { added: [], removed: ['engine:timeline:read'] } });
    expect(await errOf(await approve(o, appId, v2, ['repos:read']))).toMatchObject({ status: 409, code: 'no_pending_version' });
  });

  it('approve ticking the new scope grants it, and approve is refused when the app is not installed', async () => {
    const o = await owner();
    const { appId, hash: v1 } = await seedApp(o);
    expect(await errOf(await approve(o, appId, v1, []))).toMatchObject({ status: 409, code: 'app_not_installed' });
    expect((await install(o, appId, v1, ['repos:read'])).status).toBe(201);
    const v2 = await addUpdate(o, appId);
    expect((await approve(o, appId, v2, SCOPES2)).status).toBe(200);
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: [...SCOPES2].sort(), hash: v2 });
    expect((await auditRows(o))[0]).toMatchObject({ action: 'version_approved', detail: { added: ['engine:timeline:read', 'runs:read'], removed: [] } });
    // uninstalled: the old scopes are not remembered and approve answers app_not_installed
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(200);
    expect(await errOf(await approve(o, appId, v2, SCOPES2))).toMatchObject({ status: 409, code: 'app_not_installed' });
  });

  it('reject drops the pending version and nothing else; with nothing waiting it is no_pending_version', async () => {
    const o = await owner();
    const { appId, hash: v1 } = await seedApp(o);
    expect((await install(o, appId, v1)).status).toBe(201);
    expect(await errOf(await reject(o, appId))).toMatchObject({ status: 409, code: 'no_pending_version' });
    await addUpdate(o, appId);
    const audits = (await auditRows(o)).length;
    expect((await reject(o, appId)).status).toBe(200);
    expect(await pendingRows(appId)).toBe(0);
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: [...SCOPES].sort(), hash: v1 });
    const a = await auditRows(o);
    expect(a.length).toBe(audits + 1);
    expect(a[0]).toMatchObject({ action: 'version_rejected', actorName: 'Olive Owner' });
    expect(await errOf(await reject(o, appId))).toMatchObject({ status: 409, code: 'no_pending_version' });
    expect((await auditRows(o)).length).toBe(audits + 1);
  });

  it('revoke deletes one scope row, leaves the others and the app, and the last one is allowed', async () => {
    const o = await owner();
    const { appId, hash } = await seedApp(o);
    expect(await errOf(await revoke(o, appId, 'repos:read'))).toMatchObject({ status: 409, code: 'app_not_installed' });
    expect((await install(o, appId, hash)).status).toBe(201);
    const audits = (await auditRows(o)).length;
    expect(await errOf(await revoke(o, appId, 'runs:read'))).toMatchObject({ status: 409, code: 'scope_not_approved' });
    expect(await errOf(await revoke(o, appId, 'not:a:scope'))).toMatchObject({ status: 422 });
    expect(await errOf(await call(o, 'POST', `/${appId}/scopes/revoke`, { scope: 'repos:read', extra: 1 }))).toMatchObject({ status: 422 });
    expect((await auditRows(o)).length).toBe(audits);
    expect((await revoke(o, appId, 'repos:read')).status).toBe(200);
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: ['engine:timeline:read'], hash });
    expect((await auditRows(o))[0]).toMatchObject({ action: 'scope_revoked', actorName: 'Olive Owner', detail: { scope: 'repos:read' } });
    expect((await revoke(o, appId, 'engine:timeline:read')).status).toBe(200);
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: [], hash });
    expect(await installRow(appId)).toBe(1);
    // uninstalled: revoke answers app_not_installed
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(200);
    expect(await errOf(await revoke(o, appId, 'repos:read'))).toMatchObject({ status: 409, code: 'app_not_installed' });
  });

  it('a taken-down app cannot be approved, but revoke, reject, uninstall and delete still work', async () => {
    const o = await owner();
    const { appId, hash: v1 } = await seedApp(o);
    expect((await install(o, appId, v1)).status).toBe(201);
    const v2 = await addUpdate(o, appId);
    appRouteDeps.isTakenDown = async (_c, id) => id === appId;
    expect(await errOf(await approve(o, appId, v2, SCOPES))).toMatchObject({ status: 409, code: 'app_taken_down' });
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: [...SCOPES].sort(), hash: v1 });
    expect(await pendingRows(appId)).toBe(1);
    expect((await revoke(o, appId, 'repos:read')).status).toBe(200);
    expect((await reject(o, appId)).status).toBe(200);
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(200);
    expect((await call(o, 'DELETE', `/${appId}`)).status).toBe(200);
  });

  it.each(['paused', 'cancelled'] as const)('a %s account cannot approve but can still revoke and reject', async (status) => {
    const o = await owner({ status });
    const { appId, hash: v1 } = await seedApp(o);
    await acting(o.accountId);
    await new AppCatalog(admin).install(appId, o.userId, v1, SCOPES);
    const v2 = await addUpdate(o, appId);
    expect(await errOf(await approve(o, appId, v2, SCOPES))).toMatchObject({ status: 409, code: 'account_not_active' });
    expect(await pendingRows(appId)).toBe(1);
    expect((await revoke(o, appId, 'repos:read')).status).toBe(200);
    expect((await reject(o, appId)).status).toBe(200);
  });

  it('the next read after an undo already shows it: revoke, approve, uninstall and delete leave nothing cached to read', async () => {
    const o = await owner();
    const { appId, hash: v1 } = await seedApp(o);
    expect(await bridgeView(appId)).toEqual({ installed: false, scopes: [], hash: null });
    expect((await install(o, appId, v1)).status).toBe(201);
    expect(await bridgeView(appId)).toMatchObject({ installed: true, hash: v1 });
    expect((await revoke(o, appId, 'repos:read')).status).toBe(200);
    expect((await bridgeView(appId)).scopes).toEqual(['engine:timeline:read']);
    const v2 = await addUpdate(o, appId);
    expect((await approve(o, appId, v2, ['engine:timeline:read'])).status).toBe(200);
    expect((await bridgeView(appId)).hash).toBe(v2);
    expect((await call(o, 'POST', `/${appId}/uninstall`)).status).toBe(200);
    expect(await bridgeView(appId)).toEqual({ installed: false, scopes: [], hash: null });
    expect((await install(o, appId, v2, [])).status).toBe(201);
    expect(await bridgeView(appId)).toEqual({ installed: true, scopes: [], hash: v2 });
    expect((await call(o, 'DELETE', `/${appId}`)).status).toBe(200);
    expect(await bridgeView(appId)).toEqual({ installed: false, scopes: [], hash: null });
    expect(await n('SELECT count(*) AS n FROM app_versions WHERE app_id = $1', [appId])).toBe(0);
  });
});

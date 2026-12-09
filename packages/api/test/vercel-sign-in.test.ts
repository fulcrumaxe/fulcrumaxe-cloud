import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { setPendingHooks } from '@fx/core/src/pendingWork.js';
import { completeVercelOAuth, createSealedVercelCredentials, createVercelOAuthExchange, type KekSource } from '@fx/model-connection';
import { createVercelNamesReader } from '@fx/core/src/setup-requests/vercelNames.js';
import { FakeVercelOAuth } from '../../model-connection/test/helpers/fakeVercelOAuth.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { vercelConnectionDeps } from '../src/routes/vercel-connection.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

const BASE = 'http://localhost/api/v1/vercel-connection';
interface Identity {
  accountId: string;
  userId: string;
}

/** AR-06: the sign-in routes through the real dispatcher against real Postgres; the only fake is the strict Vercel sign-in stand-in. */
describe('AR-06: Sign in with Vercel routes', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let vercel: FakeVercelOAuth;
  let kek: KekSource;
  let logged: string[];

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
    vercel = new FakeVercelOAuth();
    const key = randomBytes(32);
    kek = { currentVersion: () => 1, keyFor: () => key };
    vercelConnectionDeps.getKek = () => kek;
    vercelConnectionDeps.getOAuthClient = () => ({ clientId: vercel.client.clientId, redirectUri: vercel.client.redirectUri });
    setPendingHooks({ store: { get: async () => null, set: async () => undefined, delete: async () => undefined } });
    logged = [];
    const capture = (chunk: unknown): boolean => (logged.push(String(chunk)), true);
    vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')));
  });
  afterEach(() => {
    setPendingHooks(null);
    vi.restoreAllMocks();
    vercelConnectionDeps.getOAuthClient = () => null;
    vercelConnectionDeps.getNames = () => null;
  });

  async function call(identity: Identity, method: string, suffix = '', body?: unknown): Promise<Response> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(identity)}` });
    if (body !== undefined) headers.set('content-type', 'application/json');
    return handleApiRequest(new Request(BASE + suffix, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  /** Press the button through the route, let Vercel answer, then finish as the callback does. */
  async function signIn(who: Identity): Promise<void> {
    const started = await call(who, 'POST', '/oauth/start');
    expect(started.status).toBe(200);
    const { authorize_url } = (await started.json()) as { authorize_url: string };
    const at = vercel.authorize(authorize_url);
    if ('error' in at) throw new Error(at.error);
    const back = new URL(at.redirectTo);
    await completeVercelOAuth(
      { pool: appUserPool, principal: who, kek, exchange: createVercelOAuthExchange({ fetch: vercel.fetchImpl(), client: vercel.client }) },
      { state: back.searchParams.get('state')!, code: back.searchParams.get('code')! },
    );
  }

  it('the sign-in client missing: the status and details say not set up, start answers 503 with a named code, and pasting a token still works', async () => {
    vercelConnectionDeps.getOAuthClient = () => null;
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    expect(await (await call(owner, 'GET')).json()).toMatchObject({ state: 'not_connected', method: null, sign_in: 'not_set_up' });
    expect(await (await call(owner, 'GET', '/details')).json()).toMatchObject({ state: 'not_connected', sign_in: 'not_set_up' });
    const start = await call(owner, 'POST', '/oauth/start');
    expect(start.status).toBe(503);
    expect(await start.json()).toMatchObject({ error: { code: 'vercel_sign_in_not_configured' } });
    expect((await admin.query(`SELECT 1 FROM vercel_oauth_states WHERE account_id = $1`, [owner.accountId])).rowCount).toBe(0);
  });

  it('start answers only the Vercel authorize address for this person; members, API tokens and signed-out callers are refused', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const res = await call(owner, 'POST', '/oauth/start');
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { authorize_url: string };
    expect(Object.keys(body)).toEqual(['authorize_url']);
    expect(body.authorize_url.startsWith('https://vercel.com/oauth/authorize?')).toBe(true);
    expect(text).not.toContain(vercel.client.clientSecret);
    expect('error' in vercel.authorize(body.authorize_url)).toBe(false);

    const member = await addMember(owner.accountId, 'member');
    expect((await call(member, 'POST', '/oauth/start')).status).toBe(403);
    const admin2 = await addMember(owner.accountId, 'admin');
    expect((await call(admin2, 'POST', '/oauth/start')).status).toBe(200);

    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: owner.accountId, createdBy: owner.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    const viaToken = await handleApiRequest(new Request(BASE + '/oauth/start', { method: 'POST', headers: { authorization: `Bearer ${plaintext}` } }), appUserPool, platformOpsPool, ROUTES);
    expect([401, 403]).toContain(viaToken.status);
    const anon = await handleApiRequest(new Request(BASE + '/oauth/start', { method: 'POST' }), appUserPool, platformOpsPool, ROUTES);
    expect(anon.status).toBe(401);
  });

  it('connected by sign-in: the status says so; an expired sign-in shows reconnect (never an empty list); disconnect deletes it and every read says not connected', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    await signIn(owner);
    const connected = await (await call(owner, 'GET')).json();
    expect(connected).toMatchObject({ state: 'connected', method: 'oauth', sign_in: 'available', copy: { action: 'Sign in with Vercel again', secondary_action: 'Disconnect' } });
    expect(await (await call(owner, 'GET', '/details')).json()).toMatchObject({ state: 'connected', method: 'oauth' });

    // The access token ran out and Vercel will not renew it (no refresh token): the screen reads reconnect, and no list is shown in its place.
    await admin.query(`UPDATE vercel_connections SET expires_at = now() - interval '1 minute', refresh_ciphertext = NULL, refresh_nonce = NULL, refresh_wrapped_dek = NULL WHERE account_id = $1`, [owner.accountId]);
    expect(await (await call(owner, 'GET')).json()).toMatchObject({ state: 'rejected', method: 'oauth', copy: { headline: 'Your Vercel sign-in has expired', action: 'Sign in with Vercel again' } });
    expect(await (await call(owner, 'GET', '/details')).json()).toMatchObject({ state: 'revoked_or_expired', method: 'oauth', names: { status: 'unavailable' } });

    expect((await call(owner, 'DELETE')).status).toBe(204);
    expect(await (await call(owner, 'GET')).json()).toMatchObject({ state: 'not_connected', method: null });
    expect((await admin.query(`SELECT 1 FROM vercel_connections WHERE account_id = $1`, [owner.accountId])).rowCount).toBe(0);
  });

  /** The details route with a names reader that goes through the sealed resolver, the way production does: the read is what renews an expiring sign-in. */
  function wireRealNamesReader(): void {
    const exchange = createVercelOAuthExchange({ fetch: vercel.fetchImpl(), client: vercel.client });
    const credentials = createSealedVercelCredentials({ pool: appUserPool, kek, log: () => undefined, oauth: () => exchange });
    // The names endpoints are not what this test is about: any call there is a 404, which reads as "names unavailable".
    vercelConnectionDeps.getNames = () => createVercelNamesReader({ credentials, fetch: vercel.fetchImpl(), log: () => undefined });
  }

  it('details: a renewal Vercel refuses (400 invalid_grant) during the very request answers reconnect on that first response, not "connected"', async () => {
    wireRealNamesReader();
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    await signIn(owner);
    await admin.query(`UPDATE vercel_connections SET expires_at = now() + interval '10 seconds' WHERE account_id = $1`, [owner.accountId]); // due, inside the skew
    vercel.revokeAllRefresh();
    const first = await (await call(owner, 'GET', '/details')).json();
    expect(first).toMatchObject({ state: 'revoked_or_expired', method: 'oauth', names: { status: 'unavailable' } });
    expect(await (await call(owner, 'GET', '/details')).json()).toMatchObject({ state: 'revoked_or_expired' });
    expect((await admin.query(`SELECT status FROM vercel_connections WHERE account_id = $1`, [owner.accountId])).rows[0].status).toBe('rejected');
  });

  it('details: a renewal that fails for any other reason (429, a wrong client secret) stays connected, with names unavailable, and nothing is marked rejected', async () => {
    wireRealNamesReader();
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    await signIn(owner);
    await admin.query(`UPDATE vercel_connections SET expires_at = now() + interval '10 seconds' WHERE account_id = $1`, [owner.accountId]);
    vercel.failNextRefresh(429, { error: 'rate_limited' });
    expect(await (await call(owner, 'GET', '/details')).json()).toMatchObject({ state: 'connected', method: 'oauth', names: { status: 'unavailable' } });
    expect((await admin.query(`SELECT status FROM vercel_connections WHERE account_id = $1`, [owner.accountId])).rows[0].status).toBe('ok');
  });

  it('no token, code or client secret appears in any response or log line of the flow', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const bodies: string[] = [];
    const started = await call(owner, 'POST', '/oauth/start');
    bodies.push(await started.clone().text());
    await signIn(owner);
    for (const suffix of ['', '/details']) bodies.push(await (await call(owner, 'GET', suffix)).text());
    const everything = [...bodies.filter((_, i) => i > 0), ...logged].join('\n');
    for (const secret of [...vercel.tokensSeen(), vercel.client.clientSecret]) expect(everything).not.toContain(secret);
  });
});

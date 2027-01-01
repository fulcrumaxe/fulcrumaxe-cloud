import https from 'node:https';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { STRIPE_API_VERSION, reconcileStripeClient, type StripeLike } from '../../billing/src/stripeClient.js';
import { startStrictStripe, type StrictStripe } from '../../billing/test/helpers/strictStripe.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { billingLinkDeps } from '../src/routes/billing.js';
import { grantLicence } from '../src/machines/licenceAdmin.js';
import { seedAccountWithMember } from './helpers/seed.js';

/** D#6: the licence routes in the machines profile. Real handler and database, the real Stripe SDK over TLS to the strict fake. */
const BASE = 'http://localhost/api/v1/machine-licences';
const SK = 'sk_test_FAKE_TEST_ONLY';
const ENV: Record<string, string> = { FX_DEPLOY_PROFILE: 'machines', FX_SESSION_SECRET: 's'.repeat(32), APP_ORIGIN: 'https://app.example', STRIPE_SECRET_KEY: SK, STRIPE_WEBHOOK_SECRET: 'whsec_FAKE_TEST_ONLY', STRIPE_PRICE_ID_MACHINE_PERSONAL: 'price_machinepersonal' };
const NAMES = [...Object.keys(ENV), 'STRIPE_PRICE_ID_MACHINE_BUSINESS', 'MACHINE_LICENCE_BUSINESS_PEOPLE'];

describe('machine licence routes', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let server: StrictStripe;
  const deps = { ...billingLinkDeps };
  const saved = Object.fromEntries(NAMES.map((k) => [k, process.env[k]]));

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    server = await startStrictStripe({ pinnedVersion: STRIPE_API_VERSION, keys: { [SK]: 'secret' } });
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end(), server.close()]);
  });
  beforeEach(() => {
    for (const k of NAMES) delete process.env[k];
    Object.assign(process.env, ENV);
    const stripe = reconcileStripeClient(SK, { host: '127.0.0.1', port: server.port, protocol: 'https', httpAgent: new https.Agent({ ca: server.ca }) }) as unknown as StripeLike;
    billingLinkDeps.getStripe = () => stripe;
    billingLinkDeps.getPlatformOpsPool = () => platformOpsPool;
  });
  afterEach(() => {
    Object.assign(billingLinkDeps, deps);
    for (const k of NAMES) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  type Who = { accountId: string; userId: string };
  const seed = (role: 'owner' | 'member' = 'owner') => seedAccountWithMember(admin, { role });
  async function call(who: Who, method: 'GET' | 'POST', path = '', body?: unknown): Promise<{ status: number; body: Record<string, unknown> & { error?: { code: string } } }> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const res = await handleApiRequest(new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: { code: string } } };
  }
  const buy = (who: Who, kind = 'personal', success_path = '/ok') => call(who, 'POST', '/checkout', { kind, success_path, cancel_path: '/no' });
  const refusal = async (answer: ReturnType<typeof buy>) => {
    const { status, body } = await answer;
    return [status, body.error?.code];
  };

  it('says what can be bought: nothing without settings, and then a purchase is refused without touching Stripe', async () => {
    const who = await seed();
    expect((await call(who, 'GET')).body).toEqual({ for_sale: { personal: true, business: false }, data: [], own_server: false, own_server_ask: false });
    for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_PRICE_ID_MACHINE_PERSONAL']) delete process.env[name];
    billingLinkDeps.getStripe = () => {
      throw new Error('no client is made without settings');
    };
    expect((await call(who, 'GET')).body).toEqual({ for_sale: { personal: false, business: false }, data: [], own_server: false, own_server_ask: false });
    expect(await refusal(buy(who))).toEqual([503, 'billing_not_configured']);
  });

  it('gives an owner a checkout link and nothing else, and a member none', async () => {
    const who = await seed();
    const answer = await buy(who);
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body)).toEqual(['url']);
    expect((await buy(await seed('member'))).status).toBe(403);
    expect(await refusal(buy(who, 'personal', 'https://elsewhere.example/'))).toEqual([422, 'invalid_return_url']);
    expect((await buy(who, 'team')).status).toBe(422);
    // No licence before the payment.
    expect((await call(who, 'GET')).body.data).toEqual([]);
    await admin.query('UPDATE machine_checkout_accounts SET presses = 20 WHERE account_id = $1', [who.accountId]);
    expect(await refusal(buy(who))).toEqual([429, 'rate_limited']);
  });

  it('sells nothing to an account that is waiting to be deleted, before anything is opened at Stripe', async () => {
    const who = await seed();
    await admin.query("UPDATE accounts SET deletion_requested_at = now(), deletion_due_at = now() + interval '14 days' WHERE id = $1", [who.accountId]);
    const sessions = server.world.checkoutSessions.length;
    const refused = await buy(who);
    expect([refused.status, refused.body.error?.code]).toEqual([409, 'deletion_pending']);
    expect(JSON.stringify(refused.body)).toContain('cancel the deletion first');
    expect(server.world.checkoutSessions.length).toBe(sessions);
    expect((await admin.query('SELECT 1 FROM machine_checkouts WHERE account_id = $1', [who.accountId])).rowCount).toBe(0);
  });

  it('says that only we can clear an earlier checkout that has not been readable for a day', async () => {
    const who = await seed();
    const url = String((await buy(who)).body.url);
    const id = url.slice(url.lastIndexOf('/') + 1);
    // The earlier one can't be closed and still looks open: it may just have been paid, so no claim either way about a charge.
    server.world.onRequest = (req) => {
      if (req.path.endsWith('/expire')) server.world.failNext.push(500, 500);
    };
    const unsure = await buy(who);
    server.world.onRequest = undefined;
    server.world.failNext.length = 0;
    expect([unsure.status, unsure.body.error?.code]).toEqual([409, 'payment_uncertain']);
    expect(JSON.stringify(unsure.body)).toContain('so no new checkout was started');
    expect(JSON.stringify(unsure.body)).not.toContain('charged');
    server.world.sessionStates.delete(id);
    await admin.query("UPDATE machine_checkouts SET unreadable_since = now() - interval '25 hours' WHERE session_id = $1", [id]);
    const held = await buy(who);
    expect([held.status, held.body.error?.code]).toEqual([409, 'payment_held']);
    // It promises only what is so: the case is recorded, and nobody is said to have heard of it.
    expect(JSON.stringify(held.body)).toContain('It is recorded and needs support to clear it');
  });

  it('lists the account’s own licences, without a price or a provider id, and refuses a second one while a place is free', async () => {
    const who = await seed();
    const other = await seed();
    await grantLicence(platformOpsPool, { accountId: other.accountId, kind: 'business', people: 5, servers: 2, until: new Date(Date.now() + 86_400_000), by: 'test', reason: 'test' });
    await platformOpsPool.query("SELECT machine_licence_grant($1, 'personal', 1, 1, 'checkout', $2, NULL, 'checkout', 'paid')", [who.accountId, `cs_test_${who.accountId.replaceAll('-', '')}`]);
    const { body } = await call(who, 'GET');
    expect(body.data).toEqual([{ id: expect.any(String), kind: 'personal', people: 1, servers: 1, servers_used: 0, granted_at: expect.any(String), expires_at: null, taken_back: false, installations: [] }]);
    expect(await refusal(buy(who))).toEqual([409, 'licence_free_place']);
    expect((await call(await seed('member'), 'GET')).body.data).toEqual([]);
  });
});

import { forgeIntake } from "@fx/db/src/forgeIntake.js";
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import type { StripeLike } from '@fx/billing';
import { createPool } from '@fx/db/src/pool.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { billingLinkDeps } from '../src/routes/billing.js';
import { generateToken, displayHint } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { enginePricePerMonthUsd, planFor } from '@fx/spend';
import { resetPlanPriceCheck } from '../../billing/src/priceCheck.js';
import { seedAccountWithMember } from './helpers/seed.js';

// These cases are about what the engine does; with nothing new taken (forgeIntake.ts) most could not begin.
forgeIntake.open = true;

const PORTAL = '/api/v1/billing/portal-session';
const CHECKOUT = '/api/v1/billing/checkout-session';
const ENGINE_QUANTITY = '/api/v1/billing/engine-quantity';
const APP_ORIGIN = 'https://app.example';

/** What no response may ever carry: a Stripe customer, subscription, payment intent, secret key or session id. */
const STRIPE_IDENTIFIER = /cus_|sub_|pi_|sk_|cs_/;

interface Identity {
  accountId: string;
  userId: string;
}

/**
 * A Stripe client that records every call and answers with objects full of
 * Stripe identifiers, so a route that echoed any of them would be caught.
 */
class FakeStripe {
  calls: { kind: 'portal' | 'checkout' | 'item_update'; args: Record<string, unknown> }[] = [];
  /** D#845 ON-22a: the one subscription the account is billed on, as Stripe would answer a retrieve. */
  engineQuantityNow = 4;
  engineCustomer = 'cus_engine';
  failWith: Error | null = null;
  /** D#845 ON-22a: the provider holds the change for payment (a pending update): the quantity stays and the subscription reports `pending_update`. */
  holdPayment = false;
  checkoutUrl: string | null = 'https://checkout.stripe.test/pay/opaque';
  /** PH-4.10n: what the fake Stripe says each configured price costs, in cents; null leaves the client without a price reader. Starts equal to the plan data. */
  priceCents: Record<string, number> = { price_test_starter: Math.round(planFor('starter').priceUsdPerMonth * 100), price_test_engine: Math.round((enginePricePerMonthUsd() ?? 0) * 100) };
  priceReads = 0;
  /** What the engine item's own price object says (an older price may differ from the configured one). */
  itemPrice: Record<string, unknown> | null = null;
  itemPriceShape(): Record<string, unknown> {
    return this.itemPrice ?? this.fullPrice(this.priceCents.price_test_engine ?? 0);
  }
  fullPrice(cents: number): Record<string, unknown> {
    return { unit_amount: cents, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' }, transform_quantity: null };
  }
  bump(id: string, cents: number): void {
    this.priceCents[id] = (this.priceCents[id] ?? 0) + cents;
  }

  readonly client = {
    billingPortal: {
      // D#845 ON-22a: the pinned configuration is checked once before use (active, no item change).
      configurations: { retrieve: async (id: string) => ({ id, active: true, features: { subscription_update: { enabled: false } } }) },
      sessions: {
        create: async (args: Record<string, unknown>) => {
          this.calls.push({ kind: 'portal', args });
          if (this.failWith) throw this.failWith;
          return { id: 'bps_test_1', customer: 'cus_leak', url: 'https://billing.stripe.test/portal/opaque' };
        },
      },
    },
    checkout: {
      sessions: {
        create: async (args: Record<string, unknown>) => {
          this.calls.push({ kind: 'checkout', args });
          if (this.failWith) throw this.failWith;
          return { id: 'cs_test_leak', customer: 'cus_leak', subscription: 'sub_leak', url: this.checkoutUrl };
        },
        // PH-4.10q: a hosted checkout first lists and closes the account's earlier open sessions; this account has none.
        list: async () => ({ data: [], has_more: false }),
        expire: async () => ({}),
      },
    },
    prices: {
      retrieve: async (id: string) => {
        this.priceReads += 1;
        return this.fullPrice(this.priceCents[id] ?? 0);
      },
    },
    subscriptions: {
      retrieve: async (id: string) => ({
        id, customer: this.engineCustomer, status: 'active',
        pending_update: this.holdPayment ? { expires_at: 1 } : null,
        items: { data: [{ id: 'si_engine', quantity: this.engineQuantityNow, price: { id: 'price_test_engine', ...this.itemPriceShape() } }] },
      }),
    },
    subscriptionItems: {
      update: async (id: string, args: Record<string, unknown>) => {
        this.calls.push({ kind: 'item_update', args: { id, ...args } });
        if (this.failWith) throw this.failWith;
        if (!this.holdPayment) this.engineQuantityNow = args.quantity as number;
        return { id, quantity: args.quantity };
      },
    },
  } as unknown as StripeLike;
}

/** D#31 API-7e: POST /billing/portal-session and /billing/checkout-session, through the real handler against real Postgres. */
describe('D#31 API-7e: billing links', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let stripe: FakeStripe;
  const originalDeps = { ...billingLinkDeps };
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_NAMES = ['STRIPE_PORTAL_CONFIGURATION_ID', 'APP_ORIGIN', 'STRIPE_SECRET_KEY', 'STRIPE_PRICE_ID_STARTER', 'STRIPE_PRICE_ID_ENGINE', 'BILLING_TERMS_URL'];
  /** Every response this file provokes, so the identifier check runs over all of them. */
  const seen: { label: string; status: number; text: string; headers: string }[] = [];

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
    await appUserPool.end();
    await platformOpsPool.end();
  });

  beforeEach(() => {
    for (const name of ENV_NAMES) savedEnv[name] = process.env[name];
    process.env.APP_ORIGIN = APP_ORIGIN;
    process.env.STRIPE_PRICE_ID_STARTER = 'price_test_starter';
    process.env.STRIPE_PRICE_ID_ENGINE = 'price_test_engine';
    process.env.STRIPE_PORTAL_CONFIGURATION_ID = 'bpc_test_pinned';
    delete process.env.BILLING_TERMS_URL;
    stripe = new FakeStripe();
    resetPlanPriceCheck();
    billingLinkDeps.getStripe = () => stripe.client;
    billingLinkDeps.getPlatformOpsPool = () => platformOpsPool;
  });

  afterEach(() => {
    Object.assign(billingLinkDeps, originalDeps);
    for (const name of ENV_NAMES) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  });

  async function post(pathname: string, who: Identity | { bearer: string }, body: unknown, label = pathname): Promise<Response> {
    const headers = new Headers({ 'content-type': 'application/json' });
    if ('bearer' in who) headers.set('authorization', `Bearer ${who.bearer}`);
    else headers.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who)}`);
    const req = new Request(`http://localhost${pathname}`, { method: 'POST', headers, body: JSON.stringify(body) });
    // These tests check the route's behaviour, not its session cap (session-ratelimit.test.ts does), so every call starts with empty session buckets.
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const res = await handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
    const copy = res.clone();
    seen.push({ label, status: res.status, text: await copy.text(), headers: JSON.stringify([...res.headers.entries()]) });
    return res;
  }

  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }

  async function mintToken(who: Identity): Promise<string> {
    const plaintext = generateToken();
    await insertApiToken(appUserPool, {
      accountId: who.accountId,
      createdBy: who.userId,
      tokenHash: hashToken(plaintext),
      displayHint: displayHint(plaintext),
      scopes: ['read'],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    return plaintext;
  }

  const checkoutBody = { plan: 'starter', success_path: '/billing?ok=1', cancel_path: '/billing' };

  it('portal: an owner gets exactly { url }, never cached, and Stripe is called with the validated return url', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const res = await post(PORTAL, owner, { return_path: '/billing/invoices' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ url: 'https://billing.stripe.test/portal/opaque' });
    expect(stripe.calls).toHaveLength(1);
    expect(stripe.calls[0]!.args.return_url).toBe(`${APP_ORIGIN}/billing/invoices`);
    expect(stripe.calls[0]!.args.configuration).toBe('bpc_test_pinned');
  });

  it('portal: return_path defaults to /billing', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const res = await post(PORTAL, owner, {});
    expect(res.status).toBe(200);
    expect(stripe.calls[0]!.args.return_url).toBe(`${APP_ORIGIN}/billing`);
  });

  it("portal: flow change_plan opens the plan-change screen for the account's own stored subscription", async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    await admin.query(`UPDATE accounts SET stripe_subscription_id = 'sub_stored_1' WHERE id = $1`, [owner.accountId]);
    const res = await post(PORTAL, owner, { return_path: '/', flow: 'change_plan' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://billing.stripe.test/portal/opaque' });
    expect(stripe.calls).toHaveLength(1);
    expect(stripe.calls[0]!.args.flow_data).toEqual({ type: 'subscription_update', subscription_update: { subscription: 'sub_stored_1' } });
  });

  it('portal: no flow sends no flow_data, and a flow value that is not offered is 422 with Stripe never called', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    expect((await post(PORTAL, owner, { return_path: '/' })).status).toBe(200);
    expect('flow_data' in stripe.calls[0]!.args).toBe(false);
    const bad = await post(PORTAL, owner, { return_path: '/', flow: 'subscription_cancel' });
    expect(bad.status).toBe(422);
    expect(stripe.calls).toHaveLength(1);
  });

  it('checkout: an owner gets exactly { url }, never cached, for a server-created session', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const res = await post(CHECKOUT, owner, checkoutBody);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/pay/opaque' });
    expect(stripe.calls).toHaveLength(1);
    const args = stripe.calls[0]!.args;
    expect(args.success_url).toBe(`${APP_ORIGIN}/billing?ok=1`);
    expect(args.cancel_url).toBe(`${APP_ORIGIN}/billing`);
    expect(args.mode).toBe('subscription');
    expect(args).toMatchObject({
      consent_collection: { terms_of_service: 'required' },
      custom_text: { terms_of_service_acceptance: { message: expect.stringContaining('No refunds') } },
    });
  });

  it('an admin is 403 insufficient_role on both routes and Stripe is never called', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const adminUser = await addMember(owner.accountId, 'admin');
    for (const [pathname, body] of [[PORTAL, {}], [CHECKOUT, checkoutBody]] as const) {
      const res = await post(pathname, adminUser, body, `admin ${pathname}`);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('insufficient_role');
    }
    expect(stripe.calls).toHaveLength(0);
  });

  it('a token is 403 session_required on both routes and Stripe is never called', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const bearer = await mintToken(owner);
    for (const [pathname, body] of [[PORTAL, {}], [CHECKOUT, checkoutBody]] as const) {
      const res = await post(pathname, { bearer }, body, `token ${pathname}`);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('session_required');
    }
    expect(stripe.calls).toHaveLength(0);
  });

  it('STRIPE_SECRET_KEY unset is 503 billing_not_configured on both routes', async () => {
    Object.assign(billingLinkDeps, { getStripe: originalDeps.getStripe });
    delete process.env.STRIPE_SECRET_KEY;
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    for (const [pathname, body] of [[PORTAL, {}], [CHECKOUT, checkoutBody]] as const) {
      const res = await post(pathname, owner, body, `unconfigured ${pathname}`);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('billing_not_configured');
    }
  });

  it('a Stripe failure is 502 internal_error with no detail and none of Stripe\'s text', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    stripe.failWith = new Error('boom cus_leak sk_live_secret');
    for (const [pathname, body] of [[PORTAL, {}], [CHECKOUT, checkoutBody]] as const) {
      const res = await post(pathname, owner, body, `stripe down ${pathname}`);
      expect(res.status).toBe(502);
      const parsed = (await res.json()) as { error: { code: string; message: string }; details?: unknown };
      expect(parsed.error.code).toBe('internal_error');
      expect(parsed.details).toBeUndefined();
      expect(parsed.error.message).not.toContain('boom');
    }
    // A Checkout Session that comes back without a url is the same outcome.
    stripe.failWith = null;
    stripe.checkoutUrl = null;
    const noUrl = await post(CHECKOUT, owner, checkoutBody, 'checkout without url');
    expect(noUrl.status).toBe(502);
  });

  it('portal: an account with no Stripe customer is 409 no_billing_account and Stripe is never called', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner', status: 'unsubscribed' });
    const res = await post(PORTAL, owner, {});
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('no_billing_account');
    expect(stripe.calls).toHaveLength(0);
  });

  it('checkout: an account that already has a subscription is 409 already_subscribed', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    await admin.query(`UPDATE accounts SET stripe_subscription_status = 'active' WHERE id = $1`, [owner.accountId]);
    const res = await post(CHECKOUT, owner, checkoutBody);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('already_subscribed');
    expect(stripe.calls).toHaveLength(0);
  });

  it('checkout: an unknown plan is 422 invalid_plan and Stripe is never called', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    for (const plan of ['platinum', '', 'price_123']) {
      const res = await post(CHECKOUT, owner, { ...checkoutBody, plan });
      expect(res.status, plan).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_plan');
    }
    expect(stripe.calls).toHaveLength(0);
  });

  it('a malformed body is 422 validation_failed and Stripe is never called', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const cases: [string, unknown][] = [
      [PORTAL, { return_path: 5 }],
      [PORTAL, { return_path: '/billing', extra: 1 }],
      [CHECKOUT, { plan: 'starter', success_path: '/a' }],
      [CHECKOUT, { ...checkoutBody, payment_link: 'https://buy.stripe.test/x' }],
    ];
    for (const [pathname, body] of cases) {
      const res = await post(pathname, owner, body);
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
    expect(stripe.calls).toHaveLength(0);
  });

  /** Absolute URLs, scheme-relative, backslash, and every dot-segment spelling. */
  const BAD_PATHS = [
    'https://evil.example/phish',
    'https://app.example/billing',
    '//evil.example',
    '/\\evil.example',
    '/a/../b',
    '/../b',
    '/..',
    '/a/./b',
    '/x/%2e%2e/y',
    '/x/%2E%2E/y',
    '/x/%2e%2E/y',
    '/x/.%2e/y',
    '/x/%2E./y',
    'billing',
    '',
  ];

  it('portal: every bad return_path is 422 invalid_return_url and Stripe records zero calls', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    for (const bad of BAD_PATHS) {
      const res = await post(PORTAL, owner, { return_path: bad }, `portal bad path ${bad}`);
      expect(res.status, bad).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code, bad).toBe('invalid_return_url');
    }
    expect(stripe.calls).toHaveLength(0);
  });

  it('checkout: every bad success_path and cancel_path is 422 invalid_return_url and Stripe records zero calls', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    for (const field of ['success_path', 'cancel_path'] as const) {
      for (const bad of BAD_PATHS) {
        const res = await post(CHECKOUT, owner, { ...checkoutBody, [field]: bad }, `checkout bad ${field} ${bad}`);
        expect(res.status, `${field} ${bad}`).toBe(422);
        expect(((await res.json()) as { error: { code: string } }).error.code, `${field} ${bad}`).toBe('invalid_return_url');
      }
    }
    expect(stripe.calls).toHaveLength(0);
  });

  describe('D#845 ON-22a engine quantity', () => {
    async function billedOwner() {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      stripe.engineCustomer = `cus_engine_${owner.accountId}`;
      await admin.query(`UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = 'sub_engine', stripe_subscription_status = 'active' WHERE id = $1`, [owner.accountId, stripe.engineCustomer]);
      return owner;
    }
    async function place(who: Identity, n: number) {
      for (let i = 0; i < n; i += 1) {
        const repo = randomUUID();
        await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, $3, 'p')`, [repo, who.accountId, Math.floor(Math.random() * 1e12)]);
        const runner = await insertRunner(admin, who.accountId, who.userId);
        await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [repo, who.accountId, runner]);
      }
    }
    const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

    it('an engine checkout sends the engine price and quantity; a bad quantity is 422 invalid_quantity before Stripe', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner', status: 'unsubscribed' });
      const res = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine', quantity: 2 });
      expect(res.status).toBe(200);
      expect(stripe.calls[0]!.args.line_items).toEqual([{ price: 'price_test_engine', quantity: 2 }]);
      for (const quantity of [0, 101]) {
        const bad = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine', quantity });
        expect([bad.status, await code(bad)], String(quantity)).toEqual([422, 'invalid_quantity']);
      }
      expect(stripe.calls).toHaveLength(1);
    });

    it('lowering below the engines live now is 409 engine_quantity_in_use and Stripe records no change; the live count itself is accepted', async () => {
      const owner = await billedOwner();
      await place(owner, 3);
      const refused = await post(ENGINE_QUANTITY, owner, { quantity: 2 });
      expect([refused.status, await code(refused)]).toEqual([409, 'engine_quantity_in_use']);
      expect(stripe.calls).toHaveLength(0);
      const ok = await post(ENGINE_QUANTITY, owner, { quantity: 3 });
      expect([ok.status, await ok.json()]).toEqual([200, { quantity: 3 }]);
      expect(stripe.calls).toEqual([{ kind: 'item_update', args: { id: 'si_engine', quantity: 3 } }]);
    });

    it('a raise is invoiced now and applies on payment; one the provider holds for payment is 402 payment_pending (copy without provider text), and a lowering keeps the default', async () => {
      const owner = await billedOwner();
      const ok = await post(ENGINE_QUANTITY, owner, { quantity: 5 });
      expect([ok.status, await ok.json()]).toEqual([200, { quantity: 5 }]);
      expect(stripe.calls[0]!.args).toEqual({ id: 'si_engine', quantity: 5, payment_behavior: 'pending_if_incomplete', proration_behavior: 'always_invoice' });
      stripe.holdPayment = true;
      const held = await post(ENGINE_QUANTITY, owner, { quantity: 8 });
      expect([held.status, await code(held)]).toEqual([402, 'payment_pending']);
      expect(stripe.engineQuantityNow).toBe(5);
    });

    it('an account with no paying subscription is 409 no_subscription; a bad quantity is 422 invalid_quantity', async () => {
      const none = await seedAccountWithMember(admin, { role: 'owner', status: 'unsubscribed' });
      const res = await post(ENGINE_QUANTITY, none, { quantity: 1 });
      expect([res.status, await code(res)]).toEqual([409, 'no_subscription']);
      const owner = await billedOwner();
      const bad = await post(ENGINE_QUANTITY, owner, { quantity: 0 });
      expect([bad.status, await code(bad)]).toEqual([422, 'invalid_quantity']);
      expect((await post(ENGINE_QUANTITY, owner, { quantity: 1.5 })).status).toBe(422);
      expect((await post(ENGINE_QUANTITY, owner, { quantity: 1, plan: 'x' })).status).toBe(422);
      expect(stripe.calls).toHaveLength(0);
    });

    it('is owner-only and session-only: an admin is 403 insufficient_role and a token 403 session_required', async () => {
      const owner = await billedOwner();
      const adminUser = await addMember(owner.accountId, 'admin');
      const a = await post(ENGINE_QUANTITY, adminUser, { quantity: 1 });
      expect([a.status, await code(a)]).toEqual([403, 'insufficient_role']);
      const t = await post(ENGINE_QUANTITY, { bearer: await mintToken(owner) }, { quantity: 1 });
      expect([t.status, await code(t)]).toEqual([403, 'session_required']);
      expect(stripe.calls).toHaveLength(0);
    });

    it('D#845 ON-22c: an engine checkout on held engines is an adjust over the real route: below the held total no write, above it one update, never already_subscribed', async () => {
      const owner = await billedOwner();
      const same = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine', quantity: 2 });
      expect(same.status).toBe(200);
      expect(await same.json()).toEqual({ url: `${APP_ORIGIN}/billing?ok=1`, already_held: true }); // nothing was written: the held total covers the request
      expect(stripe.calls).toHaveLength(0);
      const up = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine', quantity: 6 });
      expect(up.status).toBe(200);
      expect(await up.json()).toEqual({ url: `${APP_ORIGIN}/billing?ok=1`, added: true });
      expect(stripe.calls.map((c) => c.kind)).toEqual(['item_update']);
      expect(stripe.engineQuantityNow).toBe(6);
    });

    it('D#845 ON-22c: a standing that is not paying is 409 subscription_not_paying on both engine routes, with the code in the body; hosted checkout keeps already_subscribed', async () => {
      const owner = await billedOwner();
      await admin.query(`UPDATE accounts SET stripe_subscription_status = 'past_due' WHERE id = $1`, [owner.accountId]);
      const q = await post(ENGINE_QUANTITY, owner, { quantity: 2 });
      expect([q.status, await code(q)]).toEqual([409, 'subscription_not_paying']);
      const c = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine', quantity: 2 });
      expect([c.status, await code(c)]).toEqual([409, 'subscription_not_paying']);
      const hosted = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'team' });
      expect([hosted.status, await code(hosted)]).toEqual([409, 'already_subscribed']);
      expect(stripe.calls).toHaveLength(0);
    });

    it('Ruling 135: a hosted plan with no price configured on this deployment is 422 hosted_plan_unavailable, not a provider outage', async () => {
      delete process.env.STRIPE_PRICE_ID_STARTER;
      const start = await seedAccountWithMember(admin, { role: 'owner', status: 'unsubscribed' });
      const res = await post(CHECKOUT, start, checkoutBody);
      expect([res.status, await code(res)]).toEqual([422, 'hosted_plan_unavailable']);
    });

    it('G2: Stripe unable to calculate tax is 503 tax_unavailable on checkout (the engine paths are covered in @fx/billing)', async () => {
      const taxError = () => Object.assign(new Error('In order to use Stripe Tax, you must set your head office address cus_leak'), { type: 'StripeInvalidRequestError' });
      const start = await seedAccountWithMember(admin, { role: 'owner', status: 'unsubscribed' });
      stripe.failWith = taxError();
      const res = await post(CHECKOUT, start, checkoutBody);
      expect([res.status, await code(res)]).toEqual([503, 'tax_unavailable']);
    });

    it('a Stripe failure is 502 internal_error with none of its text', async () => {
      const owner = await billedOwner();
      stripe.failWith = new Error('boom cus_leak sk_live_secret');
      const res = await post(ENGINE_QUANTITY, owner, { quantity: 2 });
      expect(res.status).toBe(502);
      expect(JSON.stringify(await res.json())).not.toContain('boom');
    });

  describe('PH-4.10n: the shown price must equal the Stripe price', () => {
    it('a matching price lets a checkout and a quantity change through, and the price is read once for both (cached)', async () => {
      const owner = await billedOwner();
      const start = await seedAccountWithMember(admin, { role: 'owner', status: 'unsubscribed' });
      expect((await post(CHECKOUT, start, checkoutBody)).status).toBe(200);
      expect((await post(ENGINE_QUANTITY, owner, { quantity: 5 })).status).toBe(200);
      expect(stripe.priceReads).toBe(2); // starter and engine, read once by the first request
    });

    it('a price that differs refuses a NEW hosted checkout with plan_price_updating and Stripe is never asked to sell it; a plan whose price still matches is untouched', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner', status: 'unsubscribed' });
      stripe.bump('price_test_starter', 500);
      const res = await post(CHECKOUT, owner, checkoutBody);
      expect([res.status, await code(res)]).toEqual([409, 'plan_price_updating']);
      expect(stripe.calls).toHaveLength(0);
      const engine = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine', quantity: 1 });
      expect(engine.status).toBe(200);
    });

    it('a differing engine price refuses a quantity change and an engine checkout, and existing subscription reads and the portal still work', async () => {
      const owner = await billedOwner();
      stripe.bump('price_test_engine', 500);
      const q = await post(ENGINE_QUANTITY, owner, { quantity: 6 });
      expect([q.status, await code(q)]).toEqual([409, 'plan_price_updating']);
      const c = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine', quantity: 6 });
      expect([c.status, await code(c)]).toEqual([409, 'plan_price_updating']);
      expect(stripe.calls).toHaveLength(0);
      expect(stripe.engineQuantityNow).toBe(4);
      expect((await post(PORTAL, owner, {})).status).toBe(200);
    });

    it('FU-450: a differing engine price never blocks a LOWERING (it only cuts charges), while a raise and an equal total are still refused', async () => {
      const owner = await billedOwner();
      await admin.query(`UPDATE accounts SET engine_quantity = 4 WHERE id = $1`, [owner.accountId]);
      stripe.bump('price_test_engine', 500);
      const raise = await post(ENGINE_QUANTITY, owner, { quantity: 6 });
      expect([raise.status, await code(raise)]).toEqual([409, 'plan_price_updating']);
      const same = await post(ENGINE_QUANTITY, owner, { quantity: 4 });
      expect([same.status, await code(same)]).toEqual([409, 'plan_price_updating']);
      expect(stripe.calls).toHaveLength(0);
      const lower = await post(ENGINE_QUANTITY, owner, { quantity: 2 });
      expect([lower.status, await lower.json()]).toEqual([200, { quantity: 2 }]);
      expect(stripe.engineQuantityNow).toBe(2);
    });

    it('it is allowed again once the prices agree (after the cache lapses)', async () => {
      const owner = await billedOwner();
      stripe.bump('price_test_engine', 500);
      expect((await post(ENGINE_QUANTITY, owner, { quantity: 6 })).status).toBe(409);
      stripe.bump('price_test_engine', -500);
      resetPlanPriceCheck(); // stands in for the five minutes the cache lives
      expect((await post(ENGINE_QUANTITY, owner, { quantity: 6 })).status).toBe(200);
    });

    it('a price Stripe cannot be asked about does not refuse a purchase', async () => {
      const owner = await billedOwner();
      (stripe.client as unknown as { prices: unknown }).prices = { retrieve: async () => { throw new Error('boom'); } };
      expect((await post(ENGINE_QUANTITY, owner, { quantity: 6 })).status).toBe(200);
    });
  });
  });

  it('no response body, header or error body from either route carries a Stripe identifier (every status above)', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    // One more success of each kind so the check is never run over error bodies alone.
    await post(PORTAL, owner, {}, 'ok portal');
    await post(CHECKOUT, owner, checkoutBody, 'ok checkout');
    const statuses = new Set(seen.map((s) => s.status));
    for (const status of [200, 403, 409, 422, 502, 503]) {
      expect(statuses.has(status), `no response with status ${status} was captured`).toBe(true);
    }
    for (const entry of seen) {
      expect(entry.text, `${entry.label} (${entry.status}) body`).not.toMatch(STRIPE_IDENTIFIER);
      expect(entry.headers, `${entry.label} (${entry.status}) headers`).not.toMatch(STRIPE_IDENTIFIER);
    }
  });

  it('with nothing new taken in the engine, its plan cannot be bought and Stripe is not called; a cloud plan still can', async () => {
    forgeIntake.open = false;
    try {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const res = await post(CHECKOUT, owner, { ...checkoutBody, plan: 'engine' });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('forge_closed');
      expect(stripe.calls).toHaveLength(0);
      expect((await post(CHECKOUT, owner, checkoutBody)).status).toBe(200);
      expect(stripe.calls).toHaveLength(1);
    } finally {
      forgeIntake.open = true;
    }
  });
});

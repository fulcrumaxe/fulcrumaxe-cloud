import { forgeIntake } from "@fx/db/src/forgeIntake.js";
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { countLiveEngines } from '@fx/core/src/onboarding/liveEngines.js';
import { createPool } from '../src/pg.js';
import { createCheckoutSession, getBillingPortalUrl } from '../src/accountLifecycle.js';
import { resetPortalConfigurationCache } from '../src/portalConfig.js';
import { setEngineQuantity } from '../src/engineItems.js';
import { applyFetchedSubscription, readFetchClock } from '../src/subscriptionSync.js';
import { buildPriceMap } from '../src/priceMap.js';
import { STRIPE_API_VERSION, reconcileStripeClient, type StripeLike } from '../src/stripeClient.js';
import { resetPlanPriceCheck } from '../src/priceCheck.js';
import { seedAccountWithMember } from './helpers/seed.js';
import { startStrictStripe, resetPriceShapes, type FakeSubscription, type StrictStripe } from './helpers/strictStripe.js';

// These cases are about what the engine does; with nothing new taken (forgeIntake.ts) most could not begin.
forgeIntake.open = true;

/**
 * PH-4.10p (PH-4.8-F2, CWE-778): every money move a member starts, and every plan, status or quantity change the webhook applies, leaves one audit row.
 * Real Postgres, the REAL stripe SDK over TLS to the strict Stripe fake (test mode only). A trigger that refuses the audit insert shows a failed audit write
 * never undoes or hides a charge the provider already made.
 */
const SK = 'sk_test_move_audit_0001';
const STARTER = 'price_test_starter';
const TEAM = 'price_test_team';
const ENGINE = 'price_test_engine';
const APP_ORIGIN = 'https://app.test';

describe('audit rows for money moves (real Postgres, strict Stripe fake)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let ops: Pool;
  let appPool: Pool;
  let server: StrictStripe;
  const stripeClient = () => reconcileStripeClient(SK, { host: '127.0.0.1', port: server.port, protocol: 'https', httpAgent: new https.Agent({ ca: server.ca }) });
  const like = () => stripeClient() as unknown as StripeLike;
  const ctx = (t: { accountId: string; userId: string }) => ({ pool: ops, principal: t });
  const live = (t: { accountId: string; userId: string }) => () => countLiveEngines({ pool: appPool, principal: t });

  beforeAll(async () => {
    adminPool = createPool(process.env.BILLING_DATABASE_URL!);
    admin = await adminPool.connect();
    ops = createPool(process.env.BILLING_DATABASE_URL_PLATFORM_OPS!);
    appPool = createPool(process.env.BILLING_DATABASE_URL_APP_USER!);
    server = await startStrictStripe({ pinnedVersion: STRIPE_API_VERSION, keys: { [SK]: 'secret' } });
    process.env.APP_ORIGIN = APP_ORIGIN;
    process.env.STRIPE_SECRET_KEY = SK;
    process.env.STRIPE_PRICE_ID_STARTER = STARTER;
    process.env.STRIPE_PRICE_ID_TEAM = TEAM;
    process.env.STRIPE_PRICE_ID_SCALE = 'price_test_scale';
    process.env.STRIPE_PRICE_ID_ENGINE = ENGINE;
  });
  afterAll(async () => {
    await server.close();
    admin.release();
    await adminPool.end();
    await ops.end();
    await appPool.end();
    for (const k of ['APP_ORIGIN', 'STRIPE_SECRET_KEY', 'STRIPE_PRICE_ID_STARTER', 'STRIPE_PRICE_ID_TEAM', 'STRIPE_PRICE_ID_SCALE', 'STRIPE_PRICE_ID_ENGINE']) delete process.env[k];
  });
  beforeEach(() => {
    server.seen.length = 0;
    server.world.subscriptions.length = 0;
    server.world.customers.clear();
    server.world.failNext.length = 0;
    server.world.prices.clear();
    server.forgetKeys();
    server.world.invoices.length = 0;
    server.world.portalConfigurations.length = 0;
    server.world.portalSessions.length = 0;
    server.world.priceProducts.clear();
    server.world.paymentOutcome = 'paid';
    server.world.ignoreWrites = false;
    server.world.dropWriteReplies = 0;
    server.world.onRequest = undefined;
    delete process.env.STRIPE_PORTAL_CONFIGURATION_ID;
    resetPortalConfigurationCache();
    resetPlanPriceCheck();
    resetPriceShapes();
  });

  async function billed(items: { priceId: string; quantity: number }[], o: { status?: FakeSubscription['status'] } = {}) {
    const t = await seedAccountWithMember(admin, 'owner', { status: 'active' });
    const cus = `cus_test_${t.accountId}`;
    const sub = `sub_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3, stripe_subscription_status = $4 WHERE id = $1`, [t.accountId, cus, sub, o.status ?? 'active']);
    server.world.customers.add(cus);
    const fake: FakeSubscription = { id: sub, customer: cus, status: o.status ?? 'active', created: 1_700_000_000, ended_at: null, cancel_at_period_end: false, current_period_end: 1_900_000_000, livemode: false, priceId: items[0]!.priceId, items: items.map((i, n) => ({ id: `si_${sub}_${n}`, ...i })) };
    server.world.subscriptions.push(fake);
    return { ...t, cus, sub, fake };
  }
  async function place(t: { accountId: string; userId: string }, n: number) {
    for (let i = 0; i < n; i += 1) {
      const repo = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, $3, 'p')`, [repo, t.accountId, Math.floor(Math.random() * 1e12)]);
      const runner = await insertRunner(admin, t.accountId, t.userId);
      await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [repo, t.accountId, runner]);
    }
  }
  const sync = async (sub: string) => {
    const clock = await readFetchClock(ops);
    const fetched = await stripeClient().subscriptions.retrieve(sub);
    return applyFetchedSubscription({ platformOpsPool: ops, livemode: false, priceMap: buildPriceMap(), enginePriceIds: [ENGINE] }, fetched, clock);
  };
  const rows = async (accountId: string, like_: string) =>
    (await admin.query<{ actor: string; action: string; payload: Record<string, unknown> }>(`SELECT actor, action, payload FROM audit_log WHERE account_id = $1 AND action LIKE $2 ORDER BY created_at, id`, [accountId, like_])).rows;
  /** Nothing in an audit row may carry a url, a key or a customer id. */
  const expectClean = (r: { payload: Record<string, unknown> }) => {
    const text = JSON.stringify(r.payload);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toContain('sk_test');
    expect(text).not.toContain('cus_');
    expect(text).not.toMatch(/"url"/);
  };

  describe('engine quantity changes', () => {
    it('a raise writes one row: the acting member, from, to and applied', async () => {
      const t = await billed([{ priceId: STARTER, quantity: 1 }, { priceId: ENGINE, quantity: 2 }]);
      await admin.query('UPDATE accounts SET engine_quantity = 2 WHERE id = $1', [t.accountId]);
      expect(await setEngineQuantity(ctx(t), { liveEngines: live(t), accountId: t.accountId, quantity: 5, stripe: like() })).toEqual({ ok: true });
      const r = await rows(t.accountId, 'billing.%');
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ action: 'billing.engine_quantity_requested', actor: t.userId, payload: { via: 'api', from: 2, to: 5, result: 'applied' } });
      expectClean(r[0]!);
    });

    it('a raise the provider holds for payment is recorded as held_for_payment', async () => {
      const t = await billed([{ priceId: ENGINE, quantity: 1 }]);
      await admin.query('UPDATE accounts SET engine_quantity = 1 WHERE id = $1', [t.accountId]);
      server.world.paymentOutcome = 'declined';
      expect(await setEngineQuantity(ctx(t), { liveEngines: live(t), accountId: t.accountId, quantity: 4, stripe: like() })).toEqual({ ok: false, reason: 'payment_pending' });
      const r = await rows(t.accountId, 'billing.%');
      expect(r.map((x) => x.payload)).toEqual([{ via: 'api', from: 1, to: 4, result: 'held_for_payment' }]);
    });

    it('a refusal (below the engines live now) is recorded with its closed reason and no provider write', async () => {
      const t = await billed([{ priceId: ENGINE, quantity: 3 }]);
      await admin.query('UPDATE accounts SET engine_quantity = 3 WHERE id = $1', [t.accountId]);
      await place(t, 3);
      expect(await setEngineQuantity(ctx(t), { liveEngines: live(t), accountId: t.accountId, quantity: 1, stripe: like() })).toEqual({ ok: false, reason: 'engine_quantity_in_use' });
      expect((await rows(t.accountId, 'billing.%')).map((x) => x.payload)).toEqual([{ via: 'api', from: 3, to: 1, result: 'refused', reason: 'engine_quantity_in_use' }]);
      expect(server.seen.filter((x) => x.method === 'POST')).toHaveLength(0);
    });

    it('a write that went through but whose read-back failed is recorded as unknown, never refused (FU-443)', async () => {
      const t = await billed([{ priceId: ENGINE, quantity: 2 }]);
      await admin.query('UPDATE accounts SET engine_quantity = 2 WHERE id = $1', [t.accountId]);
      let wrote = false;
      server.world.onRequest = (req) => {
        if (wrote) server.world.failNext.push(500, 500, 500, 500);
        if (req.method === 'POST') wrote = true;
      };
      const res = await setEngineQuantity(ctx(t), { liveEngines: live(t), accountId: t.accountId, quantity: 4, stripe: like() });
      server.world.onRequest = undefined;
      server.world.failNext.length = 0;
      // The client still sees the closed answer it always did; only the audit row tells the truth about the outcome.
      expect(res).toEqual({ ok: false, reason: 'stripe_unavailable' });
      expect(t.fake.items![0]!.quantity).toBe(4);
      const r = await rows(t.accountId, 'billing.%');
      expect(r.map((x) => x.payload)).toEqual([{ via: 'api', from: 2, to: 4, result: 'unknown', reason: 'stripe_unavailable' }]);
    });

    it('a failure before any write is still a refusal', async () => {
      const t = await billed([{ priceId: ENGINE, quantity: 2 }]);
      await admin.query('UPDATE accounts SET engine_quantity = 2 WHERE id = $1', [t.accountId]);
      server.world.failNext.push(500, 500, 500, 500);
      const res = await setEngineQuantity(ctx(t), { liveEngines: live(t), accountId: t.accountId, quantity: 4, stripe: like() });
      server.world.failNext.length = 0;
      expect(res).toEqual({ ok: false, reason: 'stripe_unavailable' });
      const r = await rows(t.accountId, 'billing.%');
      expect(r.map((x) => x.payload)).toEqual([{ via: 'api', from: 2, to: 4, result: 'refused', reason: 'stripe_unavailable' }]);
    });

    it('an engine checkout that raises held engines writes the same row, marked via checkout', async () => {
      const t = await billed([{ priceId: STARTER, quantity: 1 }, { priceId: ENGINE, quantity: 2 }]);
      await admin.query('UPDATE accounts SET engine_quantity = 2 WHERE id = $1', [t.accountId]);
      expect(await createCheckoutSession(ctx(t), { accountId: t.accountId, plan: 'engine', quantity: 4, successPath: '/billing/success', cancelPath: '/billing/cancel', stripe: like() })).toMatchObject({ ok: true });
      expect((await rows(t.accountId, 'billing.%')).map((x) => [x.action, x.payload])).toEqual([['billing.engine_quantity_requested', { via: 'checkout', from: 2, to: 4, result: 'applied' }]]);
    });

    it('a failed audit write never undoes or hides the change the provider already made', async () => {
      const t = await billed([{ priceId: ENGINE, quantity: 2 }]);
      await admin.query(`CREATE FUNCTION ph410p_refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected audit failure'; END $$`);
      await admin.query(`CREATE TRIGGER ph410p_refuse_audit BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.action = 'billing.engine_quantity_requested') EXECUTE FUNCTION ph410p_refuse_audit()`);
      try {
        expect(await setEngineQuantity(ctx(t), { liveEngines: live(t), accountId: t.accountId, quantity: 3, stripe: like() })).toEqual({ ok: true });
      } finally {
        await admin.query('DROP TRIGGER ph410p_refuse_audit ON audit_log');
        await admin.query('DROP FUNCTION ph410p_refuse_audit()');
      }
      expect(t.fake.items![0]!.quantity).toBe(3);
      expect(await rows(t.accountId, 'billing.%')).toHaveLength(0);
    });
  });

  describe('a hosted plan added to a subscription', () => {
    it('a plan item whose write went through but whose read-back failed is recorded as unknown (FU-443)', async () => {
      const t = await billed([{ priceId: ENGINE, quantity: 2 }]);
      let wrote = false;
      server.world.onRequest = (req) => {
        if (wrote) server.world.failNext.push(500, 500, 500, 500);
        if (req.method === 'POST') wrote = true;
      };
      const res = await createCheckoutSession(ctx(t), { accountId: t.accountId, plan: 'team', successPath: '/billing/success', cancelPath: '/billing/cancel', stripe: like() });
      server.world.onRequest = undefined;
      server.world.failNext.length = 0;
      expect(res).toEqual({ ok: false, reason: 'stripe_unavailable' });
      expect(t.fake.items!.some((i) => i.priceId === TEAM)).toBe(true);
      const r = await rows(t.accountId, 'billing.%');
      expect(r.map((x) => [x.action, x.payload])).toEqual([['billing.plan_item_requested', { plan: 'team', quantity: 1, result: 'unknown', reason: 'stripe_unavailable' }]]);
    });

    it('writes one plan_item_requested row (plan, quantity, result), and no checkout row', async () => {
      const t = await billed([{ priceId: ENGINE, quantity: 2 }]);
      expect(await createCheckoutSession(ctx(t), { accountId: t.accountId, plan: 'team', successPath: '/billing/success', cancelPath: '/billing/cancel', stripe: like() })).toMatchObject({ ok: true, itemAdded: true });
      const r = await rows(t.accountId, 'billing.%');
      expect(r.map((x) => [x.action, x.actor, x.payload])).toEqual([['billing.plan_item_requested', t.userId, { plan: 'team', quantity: 1, result: 'applied' }]]);
      expectClean(r[0]!);
    });
  });

  describe('checkout sessions and the portal', () => {
    it('creating a Checkout session records the session id and never the url', async () => {
      const t = await seedAccountWithMember(admin, 'owner', { status: 'unsubscribed' });
      const create = vi.fn(async () => ({ id: 'cs_test_a1B2c3', url: 'https://checkout.stripe.test/c/pay/cs_test_a1B2c3#secretfragment' }));
      const list = vi.fn(async () => ({ data: [], has_more: false }));
      const stripe = { checkout: { sessions: { create, list, expire: vi.fn() } } } as unknown as StripeLike;
      expect(await createCheckoutSession(ctx(t), { accountId: t.accountId, plan: 'engine', quantity: 3, successPath: '/billing/success', cancelPath: '/billing/cancel', stripe })).toMatchObject({ ok: true });
      await createCheckoutSession(ctx(t), { accountId: t.accountId, plan: 'team', successPath: '/billing/success', cancelPath: '/billing/cancel', stripe });
      const r = await rows(t.accountId, 'billing.%');
      expect(r.map((x) => [x.action, x.actor, x.payload])).toEqual([
        ['billing.checkout_session_created', t.userId, { plan: 'engine', quantity: 3, session_id: 'cs_test_a1B2c3' }],
        ['billing.checkout_session_created', t.userId, { plan: 'team', quantity: 1, session_id: 'cs_test_a1B2c3' }],
      ]);
      for (const x of r) expectClean(x);
    });

    it('a refused checkout (no session made) writes no row', async () => {
      const t = await seedAccountWithMember(admin, 'owner', { status: 'unsubscribed' });
      expect(await createCheckoutSession(ctx(t), { accountId: t.accountId, plan: 'nonsense', successPath: '/billing/success', cancelPath: '/billing/cancel', stripe: like() })).toEqual({ ok: false, reason: 'invalid_plan' });
      expect(await rows(t.accountId, 'billing.%')).toHaveLength(0);
    });

    it('opening the portal records the flow and the session id, never the url', async () => {
      const t = await billed([{ priceId: STARTER, quantity: 1 }]);
      expect(await getBillingPortalUrl(ctx(t), { accountId: t.accountId, stripe: like(), returnUrl: '/billing' })).toMatchObject({ ok: true });
      const r = await rows(t.accountId, 'billing.%');
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ action: 'billing.portal_opened', actor: t.userId, payload: { flow: 'home', session_id: expect.stringMatching(/^bps_/) } });
      expectClean(r[0]!);
    });
  });

  describe('webhook transitions', () => {
    const transitions = (accountId: string) => rows(accountId, 'subscription_applied');

    it('writes old -> new for each field that moved, once per change, and a replay writes nothing', async () => {
      const t = await billed([{ priceId: TEAM, quantity: 1 }, { priceId: ENGINE, quantity: 2 }]);
      await admin.query(`UPDATE accounts SET plan = 'starter', hosted_plan_paid = false, engine_quantity = 0 WHERE id = $1`, [t.accountId]);
      expect(await sync(t.sub)).toMatchObject({ applied: true });
      let r = await transitions(t.accountId);
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ actor: 'system:stripe_webhook', payload: { subscriptionId: t.sub, changed: { plan: { from: 'starter', to: 'team' }, engine_quantity: { from: 0, to: 2 }, hosted_plan_paid: { from: false, to: true } } } });
      expect(Object.keys((r[0]!.payload as { changed: object }).changed)).not.toContain('status');
      expectClean(r[0]!);

      // The same state arrives again (a replayed or a second event of one change): nothing moved, nothing written.
      expect(await sync(t.sub)).toMatchObject({ applied: true });
      expect(await sync(t.sub)).toMatchObject({ applied: true });
      expect(await transitions(t.accountId)).toHaveLength(1);

      // A real change writes exactly one more row, and carries only what moved.
      t.fake.items![1]!.quantity = 6;
      t.fake.status = 'past_due';
      expect(await sync(t.sub)).toMatchObject({ applied: true });
      expect(await sync(t.sub)).toMatchObject({ applied: true });
      r = await transitions(t.accountId);
      expect(r).toHaveLength(2);
      expect((r[1]!.payload as { changed: unknown }).changed).toEqual({ status: { from: 'active', to: 'past_due' }, engine_quantity: { from: 2, to: 6 } });
    });
  });
});

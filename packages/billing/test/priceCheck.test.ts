import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentLinksStripe } from '../src/sitekit/paymentLinks.js';
import { enginePricePerMonthUsd, planFor } from '@fx/spend';
import { checkPaymentLinks, resetPaymentLinkCheck, checkPlanPrices, planPriceRefused, planPriceRefusedInApp, planPricesUnverified, priceMatchesPlanData, resetPlanPriceCheck, PLAN_PRICE_CHECK_TTL_MS, type PriceReader } from '../src/priceCheck.js';

const NAMES = ['STRIPE_PRICE_ID_STARTER', 'STRIPE_PRICE_ID_TEAM', 'STRIPE_PRICE_ID_SCALE', 'STRIPE_PRICE_ID_ENGINE'];

describe('PH-4.10n shown price versus Stripe price', () => {
  const saved: Record<string, string | undefined> = {};
  const cents = (usd: number) => Math.round(usd * 100);
  let table: Record<string, Record<string, unknown>>;
  let reads: string[];
  const reader: PriceReader = {
    retrieve: async (id) => {
      reads.push(id);
      const p = table[id];
      if (!p) throw new Error('no such price');
      return p as never;
    },
  };

  beforeEach(() => {
    for (const n of NAMES) saved[n] = process.env[n];
    process.env.STRIPE_PRICE_ID_STARTER = 'price_a,price_old';
    process.env.STRIPE_PRICE_ID_TEAM = 'price_b';
    process.env.STRIPE_PRICE_ID_SCALE = 'price_c';
    process.env.STRIPE_PRICE_ID_ENGINE = 'price_e';
    const month = { interval: 'month', interval_count: 1, usage_type: 'licensed' };
    table = {
      price_a: { unit_amount: cents(planFor('starter').priceUsdPerMonth), currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', transform_quantity: null, recurring: month },
      price_b: { unit_amount: cents(planFor('team').priceUsdPerMonth), currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', transform_quantity: null, recurring: month },
      price_c: { unit_amount: cents(planFor('scale').priceUsdPerMonth), currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', transform_quantity: null, recurring: month },
      price_e: { unit_amount: cents(enginePricePerMonthUsd() ?? 0), currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', transform_quantity: null, recurring: month },
    };
    reads = [];
    resetPlanPriceCheck();
  });
  afterEach(() => {
    for (const n of NAMES) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
    resetPlanPriceCheck();
  });

  it('prices that agree: nothing mismatched, and only the price Checkout sells (the first id) is read', async () => {
    const r = await checkPlanPrices(reader);
    expect(r.mismatched).toEqual([]);
    expect(reads).not.toContain('price_old');
    expect(await planPriceRefused(reader, 'starter')).toBe(false);
  });

  it.each([
    ['amount', { unit_amount: 1 }],
    ['currency', { currency: 'eur' }],
    ['interval', { recurring: { interval: 'year', interval_count: 1 } }],
    ['interval count', { recurring: { interval: 'month', interval_count: 3 } }],
    ['a one-time price', { recurring: null }],
  ])('a differing %s is a mismatch for that plan only', async (_label, change) => {
    table.price_b = { ...table.price_b!, ...change } as never;
    const r = await checkPlanPrices(reader);
    expect(r.mismatched).toEqual(['team']);
    expect(await planPriceRefused(reader, 'team')).toBe(true);
    expect(await planPriceRefused(reader, 'starter')).toBe(false);
  });

  it('the engine price is checked too', async () => {
    table.price_e = { ...table.price_e!, unit_amount: cents((enginePricePerMonthUsd() ?? 0) + 5) };
    expect((await checkPlanPrices(reader)).mismatched).toEqual(['engine']);
  });

  it('the verdict is cached for the TTL, then read again and cleared once the prices agree', async () => {
    table.price_b = { ...table.price_b!, unit_amount: 1 };
    const t0 = 1_000_000;
    await checkPlanPrices(reader, t0);
    const first = reads.length;
    table.price_b = { ...table.price_b!, unit_amount: cents(planFor('team').priceUsdPerMonth) };
    expect((await checkPlanPrices(reader, t0 + PLAN_PRICE_CHECK_TTL_MS - 1)).mismatched).toEqual(['team']);
    expect(reads.length).toBe(first);
    expect((await checkPlanPrices(reader, t0 + PLAN_PRICE_CHECK_TTL_MS)).mismatched).toEqual([]);
  });

  it('an unreadable price is never a mismatch by itself, and keeps an earlier verdict', async () => {
    expect((await checkPlanPrices(null)).mismatched).toEqual([]);
    resetPlanPriceCheck();
    table.price_b = { ...table.price_b!, unit_amount: 1 };
    await checkPlanPrices(reader, 0);
    delete table.price_b;
    const again = await checkPlanPrices(reader, PLAN_PRICE_CHECK_TTL_MS + 1);
    expect(again.unreadable).toContain('team');
    expect(again.mismatched).toEqual(['team']);
  });

  it.each([
    ['billing_scheme tiered', { billing_scheme: 'tiered', unit_amount: null }],
    ['a quantity transform', { transform_quantity: { divide_by: 2, round: 'up' } }],
    ['metered usage', { recurring: { interval: 'month', interval_count: 1, usage_type: 'metered' } }],
    ['type one_time', { type: 'one_time' }],
    ['a decimal (sub-cent) amount, which Stripe reports as a null unit_amount', { unit_amount: null }],
  ])('%s is a mismatch', async (_label, change) => {
    table.price_c = { ...table.price_c!, ...change };
    expect((await checkPlanPrices(reader)).mismatched).toEqual(['scale']);
  });

  it('a plan-data price that is not a whole number of cents never matches, even when the rounded amount is equal', () => {
    const month = { interval: 'month', interval_count: 1, usage_type: 'licensed' } as const;
    const ok = { unit_amount: 2000, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', recurring: month, transform_quantity: null } as const;
    expect(priceMatchesPlanData(ok as never, 20)).toBe(true);
    expect(priceMatchesPlanData(ok as never, 19.996)).toBe(false);
    expect(priceMatchesPlanData(ok as never, 20.004)).toBe(false);
    expect(priceMatchesPlanData(ok as never, null)).toBe(false);
    expect(priceMatchesPlanData(undefined, 20)).toBe(false);
  });

  it('a price never read in this process is unverified; once read it is verified; an unreadable one stays unverified', async () => {
    expect(planPricesUnverified().sort()).toEqual(['engine', 'scale', 'starter', 'team'].sort());
    delete table.price_b;
    await checkPlanPrices(reader);
    expect(planPricesUnverified()).toEqual(['team']);
  });

  it('the in-app check refuses an unverified price and a differing one, and allows a verified match', async () => {
    const retrieve = reader.retrieve;
    expect(await planPriceRefusedInApp({}, 'starter')).toBe(true);
    resetPlanPriceCheck();
    expect(await planPriceRefusedInApp({ prices: { retrieve } }, 'starter')).toBe(false);
    resetPlanPriceCheck();
    table.price_a = { ...table.price_a!, unit_amount: 1 };
    expect(await planPriceRefusedInApp({ prices: { retrieve } }, 'starter')).toBe(true);
  });
});

describe('PH-4.10q the Payment Links guard covers every configured price', () => {
  const NAMES_ALL = ['STRIPE_PRICE_ID_STARTER', 'STRIPE_PRICE_ID_TEAM', 'STRIPE_PRICE_ID_SCALE', 'STRIPE_PRICE_ID_ENGINE', 'STRIPE_PRICE_ID_SITEKIT_SETUP', 'STRIPE_PRICE_ID_SITEKIT_SYNC'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const n of NAMES_ALL) saved[n] = process.env[n];
    process.env.STRIPE_PRICE_ID_STARTER = 'price_a';
    process.env.STRIPE_PRICE_ID_TEAM = 'price_b';
    process.env.STRIPE_PRICE_ID_SCALE = 'price_c,price_c_old';
    process.env.STRIPE_PRICE_ID_ENGINE = 'price_e';
    process.env.STRIPE_PRICE_ID_SITEKIT_SETUP = 'price_setup';
    process.env.STRIPE_PRICE_ID_SITEKIT_SYNC = 'price_sync';
    resetPaymentLinkCheck();
  });
  afterEach(() => {
    for (const n of NAMES_ALL) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
    resetPaymentLinkCheck();
  });
  const stripeWith = (links: Record<string, string[]>) => ({
    paymentLinks: {
      list: vi.fn(async () => ({ data: Object.keys(links).map((id) => ({ id })), has_more: false })),
      listLineItems: vi.fn(async (id: string) => ({ data: links[id]!.map((p) => ({ id: p, price: { id: p } })), has_more: false })),
    },
  }) as unknown as PaymentLinksStripe;
  const listCalls = (s: PaymentLinksStripe) => (s.paymentLinks.list as unknown as { mock: { calls: unknown[] } }).mock.calls.length;

  it('names a link that sells a hosted, an old, an engine or a site-kit price, and ignores unrelated ones', async () => {
    const found = await checkPaymentLinks(stripeWith({ plink_team: ['price_b'], plink_old: ['price_c_old'], plink_eng: ['price_e'], plink_kit: ['price_sync'], plink_other: ['price_zzz'] }));
    expect(found.linkIds.sort()).toEqual(['plink_eng', 'plink_kit', 'plink_old', 'plink_team']);
  });

  it('answers the cached verdict inside the TTL, and refreshes after it', async () => {
    const stripe = stripeWith({ plink_team: ['price_b'] });
    await checkPaymentLinks(stripe, 1_000);
    await checkPaymentLinks(stripe, 1_000 + 60_000);
    expect(listCalls(stripe)).toBe(1);
    await checkPaymentLinks(stripe, 1_000 + PLAN_PRICE_CHECK_TTL_MS + 1);
    expect(listCalls(stripe)).toBe(2);
  });

  it('a look that fails keeps the links last named, never throws, and answers unverified (FU-444)', async () => {
    await checkPaymentLinks(stripeWith({ plink_team: ['price_b'] }), 1_000);
    const broken = { paymentLinks: { list: async () => { throw new Error('no access'); }, listLineItems: async () => ({ data: [], has_more: false }) } } as unknown as PaymentLinksStripe;
    expect(await checkPaymentLinks(broken, 1_000 + PLAN_PRICE_CHECK_TTL_MS + 1)).toEqual({ linkIds: ['plink_team'], unverified: true });
  });

  it('a first look that fails is unverified, not "no links" (fails closed)', async () => {
    const broken = { paymentLinks: { list: async () => { throw new Error('no access'); }, listLineItems: async () => ({ data: [], has_more: false }) } } as unknown as PaymentLinksStripe;
    expect(await checkPaymentLinks(broken, 1_000)).toEqual({ linkIds: [], unverified: true });
    // The failed answer is cached for the TTL like any other, and a later good look clears it.
    expect((await checkPaymentLinks(stripeWith({}), 1_000 + 1_000)).unverified).toBe(true);
    expect(await checkPaymentLinks(stripeWith({}), 1_000 + PLAN_PRICE_CHECK_TTL_MS + 1)).toEqual({ linkIds: [], unverified: false });
  });

  it('no Stripe client at all cannot vouch for anything either', async () => {
    expect(await checkPaymentLinks(null)).toEqual({ linkIds: [], unverified: true });
  });

  it('a clean look is verified', async () => {
    expect(await checkPaymentLinks(stripeWith({ plink_other: ['price_zzz'] }))).toEqual({ linkIds: [], unverified: false });
  });
});

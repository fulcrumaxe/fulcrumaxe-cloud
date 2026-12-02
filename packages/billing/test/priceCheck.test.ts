import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enginePricePerMonthUsd, planFor } from '@fx/spend';
import { checkPlanPrices, planPriceRefused, planPriceRefusedInApp, planPricesUnverified, priceMatchesPlanData, resetPlanPriceCheck, PLAN_PRICE_CHECK_TTL_MS, type PriceReader } from '../src/priceCheck.js';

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

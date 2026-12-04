import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostedPlanUnavailableError, hostedPlanPriceConfigured, stripePriceIdFromEnv } from '../src/env.js';

/**
 * Ruling 135: with the three hosted ids unset, billing still loads and the price lookup refuses with a typed error instead of a bare one.
 * The checkout refusal itself (reason hosted_plan_unavailable, after the account-state answers and before any Stripe call) is covered with a real
 * database in the API's billing-links test.
 */
const NAMES = ['STRIPE_PRICE_ID_STARTER', 'STRIPE_PRICE_ID_TEAM', 'STRIPE_PRICE_ID_SCALE'] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  for (const n of NAMES) delete process.env[n];
});
afterEach(() => {
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
});

describe('hosted plan with no configured price id', () => {
  it('no plan counts as configured, and a blank list counts as not configured', () => {
    for (const plan of ['starter', 'team', 'scale'] as const) expect(hostedPlanPriceConfigured(plan)).toBe(false);
    process.env.STRIPE_PRICE_ID_TEAM = ' , ';
    expect(hostedPlanPriceConfigured('team')).toBe(false);
  });

  it('the price lookup throws the typed error for each plan, naming the variable and nothing else', () => {
    for (const [plan, name] of [['starter', 'STRIPE_PRICE_ID_STARTER'], ['team', 'STRIPE_PRICE_ID_TEAM'], ['scale', 'STRIPE_PRICE_ID_SCALE']] as const) {
      let caught: unknown;
      try {
        stripePriceIdFromEnv(plan);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(HostedPlanUnavailableError);
      expect(caught).toMatchObject({ code: 'hosted_plan_unavailable', plan, message: `${name} must be set` });
    }
  });

  it('a configured plan is configured and the lookup returns the first id', () => {
    process.env.STRIPE_PRICE_ID_STARTER = 'price_a, price_b';
    expect(hostedPlanPriceConfigured('starter')).toBe(true);
    expect(stripePriceIdFromEnv('starter')).toBe('price_a');
  });
});

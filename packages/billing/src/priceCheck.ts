import type Stripe from 'stripe';
import { enginePricePerMonthUsd, planFor, planIds } from '@fx/spend';
import type { PlanId } from '@fx/spend';
import { reportError } from '@fx/telemetry';
import { stripeEnginePriceIdsFromEnv, stripePriceIdsFromEnv, stripeSitekitPriceIdsFromEnv } from './env.js';
import { checkNoPaymentLinks, type PaymentLinksStripe } from './sitekit/paymentLinks.js';

/**
 * PH-4.10n: the price a customer is shown comes from the plan data, the price Stripe charges comes from a separately
 * configured Stripe price id, and nothing tied the two together. This reads each configured price (the first id of each
 * list, the one Checkout sells) and compares amount, currency and interval with the plan data. A plan whose prices differ
 * is refused for NEW checkouts and quantity changes until they match again; existing subscriptions are never touched.
 * The result is cached for a few minutes, refreshed by the health read and by the billing routes.
 */
export type PriceKey = PlanId | 'engine';

/** The one Stripe call this check makes; the real `stripe.prices` satisfies it. */
/** The fields of a Stripe price that decide what a unit costs. */
export type PriceShape = Pick<Stripe.Price, 'unit_amount' | 'currency' | 'recurring' | 'type' | 'billing_scheme' | 'transform_quantity'>;

export interface PriceReader {
  retrieve(id: string): Promise<PriceShape>;
}

export interface PlanPriceCheck {
  checkedAtMs: number;
  /** Plans whose Stripe price differs from the plan data. */
  mismatched: PriceKey[];
  /** Plans whose price could not be read this time (their previous verdict is kept). */
  unreadable: PriceKey[];
}

/** The fixed health code for a mismatch. */
export const PLAN_PRICE_MISMATCH = 'plan_price_mismatch';
export const PLAN_PRICE_CHECK_TTL_MS = 5 * 60 * 1000;

let cache: PlanPriceCheck | null = null;
/** True when the last read of that plan's price differed from the plan data; kept across a failed read. */
const lastVerdict = new Map<PriceKey, boolean>();

/** For tests. */
export function resetPlanPriceCheck(): void {
  cache = null;
  lastVerdict.clear();
}

function expectedFor(key: PriceKey): { usd: number; priceId: string | undefined } | null {
  try {
    if (key === 'engine') {
      const usd = enginePricePerMonthUsd();
      return usd === null ? null : { usd, priceId: stripeEnginePriceIdsFromEnv()[0] };
    }
    return { usd: planFor(key).priceUsdPerMonth, priceId: stripePriceIdsFromEnv(key)[0] };
  } catch {
    // fx-swallow-ok: plan data unavailable: the plan is not offered anyway, so there is nothing to compare.
    return null;
  }
}

function keys(): PriceKey[] {
  try {
    return [...planIds(), 'engine'];
  } catch {
    // fx-swallow-ok: plan data unavailable, so only the engine key is tried (and it is skipped too without its price)
    return ['engine'];
  }
}

/**
 * Whether a Stripe price charges exactly what the plan data shows, per month, per unit. Anything that is not a plain licensed per-unit monthly price
 * (tiered or volume pricing, a quantity transform, metered usage, a one-time price, a missing amount) is a mismatch, as is a plan-data price that is not a whole number of cents.
 */
export function priceMatchesPlanData(price: Partial<PriceShape> | null | undefined, usd: number | null): boolean {
  if (!price || usd === null || !Number.isFinite(usd)) return false;
  const cents = usd * 100;
  if (Math.abs(cents - Math.round(cents)) > 1e-6) return false;
  return (
    price.unit_amount === Math.round(cents) &&
    typeof price.currency === 'string' &&
    price.currency.toLowerCase() === 'usd' &&
    price.type === 'recurring' &&
    price.billing_scheme === 'per_unit' &&
    price.recurring?.interval === 'month' &&
    (price.recurring.interval_count ?? 1) === 1 &&
    price.recurring.usage_type === 'licensed' &&
    (price.transform_quantity ?? null) === null
  );
}

/** The monthly price the plan data shows for this key, or null when it carries none. */
export function shownPriceUsd(key: PriceKey): number | null {
  return expectedFor(key)?.usd ?? null;
}

/**
 * Reads every configured plan price and caches the verdict. A fresh cache is returned as it is. A price that cannot be
 * read is reported and keeps its previous verdict (a first read that fails refuses nothing); it is never a mismatch by itself.
 */
export async function checkPlanPrices(reader: PriceReader | null | undefined, nowMs: number = Date.now()): Promise<PlanPriceCheck> {
  if (cache && nowMs - cache.checkedAtMs < PLAN_PRICE_CHECK_TTL_MS) return cache;
  const unreadable: PriceKey[] = [];
  for (const key of keys()) {
    const expected = expectedFor(key);
    if (!expected || !expected.priceId) continue;
    if (!reader) {
      unreadable.push(key);
      continue;
    }
    try {
      lastVerdict.set(key, !priceMatchesPlanData(await reader.retrieve(expected.priceId), expected.usd));
    } catch (err) {
      reportError(err, { stage: 'billing.price_check' });
      unreadable.push(key);
    }
  }
  const mismatched = [...lastVerdict].filter(([, bad]) => bad).map(([key]) => key);
  cache = { checkedAtMs: nowMs, mismatched, unreadable };
  return cache;
}

/** Whether the last check found this plan's Stripe price different from the plan data. False before any check. */
export function planPriceMismatch(key: PriceKey): boolean {
  return lastVerdict.get(key) === true;
}

/** Whether this plan's configured price was read in this process (or there is nothing configured to read). */
export function planPriceVerified(key: PriceKey): boolean {
  const expected = expectedFor(key);
  return !expected || !expected.priceId || lastVerdict.has(key);
}

/** Plans with a configured price that has not been read in this process. */
export function planPricesUnverified(): PriceKey[] {
  return keys().filter((k) => !planPriceVerified(k));
}

/**
 * For in-app charges, where no Stripe page shows the price first (an engine raise, a hosted plan joining an existing subscription): refused while the
 * price differs AND while it has not been verified in this process. Refreshes the cache through the Stripe client the charge itself uses.
 */
export async function planPriceRefusedInApp(stripe: { prices?: { retrieve?: (id: string) => Promise<PriceShape> } }, key: PriceKey, nowMs: number = Date.now()): Promise<boolean> {
  const retrieve = stripe.prices?.retrieve;
  const reader = retrieve ? { retrieve: (id: string) => retrieve.call(stripe.prices, id) } : null;
  await checkPlanPrices(reader, nowMs);
  return planPriceMismatch(key) || !planPriceVerified(key);
}

/** Test seam: records a verdict as if the price had been read. */
export function seedPlanPriceVerdictForTest(key: PriceKey, differs: boolean): void {
  lastVerdict.set(key, differs);
}

/** Refreshes the cache (when stale) and answers whether new purchases of `key` must be refused. */
export async function planPriceRefused(reader: PriceReader | null | undefined, key: PriceKey, nowMs: number = Date.now()): Promise<boolean> {
  await checkPlanPrices(reader, nowMs);
  return planPriceMismatch(key);
}

/** PH-4.10q: the fixed health code for a Payment Link that sells one of our prices. */
export const PAYMENT_LINK_SELLS_PLAN = 'payment_link_sells_plan';

/** Every price id configured for a plan, an engine or a site-kit product: the ones no Payment Link may sell. */
export function allConfiguredPriceIds(): string[] {
  const ids = new Set<string>(stripeEnginePriceIdsFromEnv());
  try {
    for (const plan of planIds()) for (const id of stripePriceIdsFromEnv(plan)) ids.add(id);
  } catch {
    // fx-swallow-ok: plan data unavailable, so only the other prices are covered; the plans are not offered either
  }
  for (const product of ['setup', 'sync'] as const) for (const id of stripeSitekitPriceIdsFromEnv(product)) ids.add(id);
  return [...ids];
}

let linkCache: { checkedAtMs: number; linkIds: string[]; unverified: boolean } | null = null;

/** For tests. */
export function resetPaymentLinkCheck(): void {
  linkCache = null;
}

/**
 * The Payment Links guard (CWE-345), over EVERY configured price, cached like the price check. A Payment Link accepts any `client_reference_id` in its URL,
 * so one that sells our prices is something the checkout binding must never be able to rely on; health names the links. It fails CLOSED: a look that fails (a key
 * without the permission, a network error) or cannot be made at all answers `unverified: true`, never "no links", and keeps the links the last good look named.
 * Health turns `unverified` into a fixed code, as it does for a price it could not read.
 */
export async function checkPaymentLinks(stripe: PaymentLinksStripe | null | undefined, nowMs: number = Date.now()): Promise<{ linkIds: string[]; unverified: boolean }> {
  if (linkCache && nowMs - linkCache.checkedAtMs < PLAN_PRICE_CHECK_TTL_MS) return { linkIds: linkCache.linkIds, unverified: linkCache.unverified };
  if (!stripe) return { linkIds: linkCache?.linkIds ?? [], unverified: true };
  try {
    const result = await checkNoPaymentLinks(stripe, allConfiguredPriceIds());
    linkCache = { checkedAtMs: nowMs, linkIds: result.ok ? [] : result.linkIds, unverified: false };
  } catch (err) {
    reportError(err, { stage: 'billing.payment_link_check' });
    linkCache = { checkedAtMs: nowMs, linkIds: linkCache?.linkIds ?? [], unverified: true };
  }
  return { linkIds: linkCache.linkIds, unverified: linkCache.unverified };
}

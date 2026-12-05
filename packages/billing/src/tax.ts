/** G2 (Ruling 152): tax at checkout. Internal to @fx/billing (not re-exported from the package index). */
import type Stripe from 'stripe';

/** G2 (Ruling 152): Stripe could not calculate tax for this purchase (Stripe Tax has no head office, or the customer's location is unusable). A fixed code; nothing from Stripe's message is forwarded, and no untaxed checkout is opened instead. */
export const TAX_UNAVAILABLE_RESULT = Object.freeze({ ok: false, reason: 'tax_unavailable' } as const);

/** Stripe's own codes for "tax cannot be calculated", plus the wording it uses when Stripe Tax has no head office set (that error carries no code of its own). */
const TAX_ERROR_CODES = new Set(['customer_tax_location_invalid', 'taxes_calculation_failed', 'tax_id_invalid']);
const TAX_MESSAGE = /head office|stripe tax|tax (?:location|calculation|settings|registration)|calculate tax/i;

/** True for a Stripe invalid-request error that is about tax. Anything else stays an ordinary provider failure. */
export function isTaxUnavailableError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { type?: unknown; code?: unknown; message?: unknown };
  if (e.type !== 'StripeInvalidRequestError') return false;
  return (typeof e.code === 'string' && TAX_ERROR_CODES.has(e.code)) || (typeof e.message === 'string' && TAX_MESSAGE.test(e.message));
}

/** G2: the tax setting every subscription write carries, so a renewal is taxed like the first charge. */
export const AUTOMATIC_TAX = { automatic_tax: { enabled: true } } as const;

/**
 * G2: the tax parameters of every Checkout Session. Tax needs an address, so it is collected; a business can enter its tax id; and on an existing customer Stripe requires
 * `customer_update` before it may write the address, name or tax id back (without it `tax_id_collection` is refused).
 */
export function checkoutTaxParams(customerId: string | null | undefined): Pick<Stripe.Checkout.SessionCreateParams, 'automatic_tax' | 'tax_id_collection' | 'billing_address_collection' | 'customer_update'> {
  return {
    automatic_tax: { enabled: true },
    tax_id_collection: { enabled: true },
    billing_address_collection: 'required',
    ...(customerId ? { customer_update: { address: 'auto' as const, name: 'auto' as const } } : {}),
  };
}

/**
 * G2b: the Inbox notice for kind `billing.tax_location_needed` (posted by the billing sync, migration 1168). Plain words, no ids and none of Stripe's wording; the link is the app's own Billing page,
 * where "Manage billing" opens the portal and the address can be edited there.
 */
export const TAX_LOCATION_NOTICE = Object.freeze({
  kind: 'billing.tax_location_needed',
  text: 'Your billing address needs updating so tax can be added to your next invoice. Open Manage billing and update your address.',
  linkPath: '/billing',
} as const);

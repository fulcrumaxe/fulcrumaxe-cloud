import type Stripe from 'stripe';

/**
 * PH-4.10q: the marker every hosted and engine Checkout Session we create carries in its metadata. The webhook binds an account to a Stripe customer
 * only for a session that carries it AND names the same account in `client_reference_id`, so a Payment Link (which accepts any `client_reference_id`
 * in its URL) or a session made by hand in the Dashboard can never link a victim's account to a stranger's customer.
 */
export const HOSTED_CHECKOUT_PURPOSE_KEY = 'fx_purpose';
export const HOSTED_CHECKOUT_PURPOSE_VALUE = 'hosted_checkout';
export const HOSTED_CHECKOUT_ACCOUNT_KEY = 'fx_account';

/** Checkout stays payable this long (Stripe's minimum is 30 minutes, its default 24 hours). */
export const HOSTED_CHECKOUT_LIFETIME_SECONDS = 30 * 60;

/** The metadata a hosted session is created with (the plan is informational; the webhook never trusts it). */
export function hostedCheckoutMetadata(accountId: string, plan: string): Record<string, string> {
  return { plan, [HOSTED_CHECKOUT_PURPOSE_KEY]: HOSTED_CHECKOUT_PURPOSE_VALUE, [HOSTED_CHECKOUT_ACCOUNT_KEY]: accountId };
}

/** Whether a metadata bag carries our marker for this account. */
export function hasHostedCheckoutMarker(metadata: Record<string, string> | null | undefined, accountId: string): boolean {
  const meta = metadata ?? {};
  return meta[HOSTED_CHECKOUT_PURPOSE_KEY] === HOSTED_CHECKOUT_PURPOSE_VALUE && meta[HOSTED_CHECKOUT_ACCOUNT_KEY] === accountId;
}

/** Whether a session is one we created for the account it names. A Payment Link's session never is. */
export function isOurHostedCheckout(session: Pick<Stripe.Checkout.Session, 'client_reference_id' | 'metadata' | 'payment_link'>): boolean {
  return !!session.client_reference_id && !session.payment_link && hasHostedCheckoutMarker(session.metadata, session.client_reference_id);
}

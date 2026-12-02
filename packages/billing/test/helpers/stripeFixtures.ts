import { vi } from 'vitest';
import Stripe from 'stripe';
import type { StripeLike } from '../../src/stripeClient.js';

/**
 * Stripe test-mode fixtures, no network: every event body below is exactly
 * what `stripe.webhooks.constructEvent` accepts once signed with
 * `generateTestHeaderString` (pure HMAC). D#69 B2: events are only a
 * trigger, so each carries a subscription id (default `sub_<customer>`)
 * that `fakeStripe().retrieve` resolves -- nothing here reaches the network.
 */
export const defaultSubscriptionId = (stripeCustomerId: string): string => `sub_${stripeCustomerId}`;

interface EventParams {
  eventId: string;
  livemode?: boolean;
}

function rawEvent(p: EventParams, type: string, object: Record<string, unknown>): string {
  return JSON.stringify({ id: p.eventId, object: 'event', type, livemode: p.livemode ?? false, data: { object } });
}

export function rawCheckoutSessionCompleted(
  p: EventParams & {
    accountId: string;
    stripeCustomerId: string;
    subscriptionId?: string | null;
    /** Deliberately untrusted: the sync must ignore `metadata.plan`. */
    plan?: string;
    paymentStatus?: string;
    consent?: 'accepted' | null;
    /** PH-4.10q: the event type (default `checkout.session.completed`); the async ones carry the same session object. */
    eventType?: 'checkout.session.completed' | 'checkout.session.async_payment_succeeded' | 'checkout.session.async_payment_failed';
    /** PH-4.10q: false builds a session our server did not create (no marker), as a Payment Link or a Dashboard session would. Default true. */
    ours?: boolean;
    sessionId?: string;
    paymentLink?: string;
  },
): string {
  return rawEvent(p, p.eventType ?? 'checkout.session.completed', {
    id: p.sessionId ?? 'cs_test_1',
    ...(p.paymentLink ? { payment_link: p.paymentLink } : {}),
    object: 'checkout.session',
    client_reference_id: p.accountId,
    customer: p.stripeCustomerId,
    subscription: p.subscriptionId === undefined ? defaultSubscriptionId(p.stripeCustomerId) : p.subscriptionId,
    payment_status: p.paymentStatus ?? 'paid',
    metadata: { ...(p.plan ? { plan: p.plan } : {}), ...(p.ours === false ? {} : { fx_purpose: 'hosted_checkout', fx_account: p.accountId }) },
    ...(p.consent !== undefined ? { consent: { terms_of_service: p.consent } } : {}),
  });
}

/**
 * `acacia` is the pinned API version's invoice (the subscription id at the top level). `dahlia` is the shape Stripe documents from
 * 2025-03-31 (basil) on, which the staging endpoint (2026-08-26.dahlia) delivers: no top-level `subscription`, the id under
 * `parent.subscription_details`. `dahlia-expanded` carries the subscription as an expanded object.
 */
export type InvoiceShape = 'acacia' | 'dahlia' | 'dahlia-expanded';
type InvoiceParams = EventParams & { stripeCustomerId: string; subscriptionId?: string | null; shape?: InvoiceShape };
function invoiceObject(p: InvoiceParams): Record<string, unknown> {
  const subscription = p.subscriptionId === undefined ? defaultSubscriptionId(p.stripeCustomerId) : p.subscriptionId;
  const base = { id: 'in_test_1', object: 'invoice', customer: p.stripeCustomerId };
  const shape = p.shape ?? 'acacia';
  if (shape === 'acacia') return { ...base, subscription };
  const value = shape === 'dahlia-expanded' && subscription ? { id: subscription, object: 'subscription' } : subscription;
  return {
    ...base,
    parent: { type: 'subscription_details', quote_details: null, subscription_details: { subscription: value, metadata: {} } },
  };
}
const rawInvoice = (type: string, p: InvoiceParams) => rawEvent(p, type, invoiceObject(p));
export const rawInvoicePaid = (p: InvoiceParams) => rawInvoice('invoice.paid', p);
export const rawInvoicePaymentFailed = (p: InvoiceParams) => rawInvoice('invoice.payment_failed', p);

export const rawSubscriptionEvent = (
  type: 'customer.subscription.updated' | 'customer.subscription.deleted',
  p: EventParams & { subscriptionId: string; stripeCustomerId: string },
) => rawEvent(p, type, { id: p.subscriptionId, object: 'subscription', customer: p.stripeCustomerId });

export interface FakeSubscriptionOptions {
  id: string;
  customer: string;
  status?: string;
  priceId?: string;
  itemCount?: number;
  cancelAtPeriodEnd?: boolean;
  currentPeriodEnd?: number;
  livemode?: boolean;
}

/** The slice of a fetched `Stripe.Subscription` the sync reads. */
export function fakeSubscription(o: FakeSubscriptionOptions): Stripe.Subscription {
  const items = Array.from({ length: o.itemCount ?? 1 }, (_, i) => ({ id: `si_${i}`, price: { id: o.priceId ?? 'price_starter_test' } }));
  return {
    id: o.id,
    object: 'subscription',
    customer: o.customer,
    status: o.status ?? 'active',
    livemode: o.livemode ?? false,
    cancel_at_period_end: o.cancelAtPeriodEnd ?? false,
    current_period_end: o.currentPeriodEnd ?? 1_900_000_000,
    items: { object: 'list', data: items },
  } as unknown as Stripe.Subscription;
}

/**
 * A `StripeLike` with the REAL SDK's signature verification and a fake
 * `subscriptions.retrieve`. `set` registers what a subscription id fetches
 * to (or an Error to throw); an unregistered `sub_<cus>` fetches an active
 * Starter-priced subscription of `<cus>`.
 */
export function fakeStripe() {
  const real = new Stripe('sk_test_FAKE_TEST_ONLY_7e1b4c6a9f');
  const registered = new Map<string, Stripe.Subscription | Error>();
  const retrieve = vi.fn(async (id: string) => {
    const hit = registered.get(id);
    if (hit instanceof Error) throw hit;
    return hit ?? fakeSubscription({ id, customer: id.replace(/^sub_/, '') });
  });
  const stripe = {
    webhooks: real.webhooks,
    billingPortal: real.billingPortal,
    checkout: real.checkout,
    subscriptions: { retrieve, cancel: vi.fn() },
  } as unknown as StripeLike;
  return {
    stripe,
    retrieve,
    set(sub: FakeSubscriptionOptions | Error, id?: string) {
      if (sub instanceof Error) registered.set(id!, sub);
      else registered.set(sub.id, fakeSubscription(sub));
    },
  };
}

export function signTestPayload(payload: string, secret: string): string {
  return Stripe.webhooks.generateTestHeaderString({ payload, secret });
}

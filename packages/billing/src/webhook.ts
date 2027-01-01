import { reportError } from '@fx/telemetry';
import type { Pool } from 'pg';
import type Stripe from 'stripe';
import type { StripeLike } from './stripeClient.js';
import type { PriceMap } from './priceMap.js';
import { syncSubscriptionEvent } from './subscriptionSync.js';
import { handleMachineLicenceEvent } from './machines/webhook.js';
import { handleSitekitEvent } from './sitekit/webhook.js';
import type { SitekitPriceMap } from './sitekit/priceMap.js';

export interface StripeWebhookDeps {
  stripe: StripeLike;
  webhookSecret: string;
  platformOpsPool: Pool;
  /** D#69 B3: whether the configured Stripe key is live-mode (`stripeKeyIsLive`). An event of the other mode is refused. */
  livemode: boolean;
  /** D#6: a deployment that sells only machine licences (the machines profile). Every other event is answered 200 and nothing of the hosted product runs. */
  licencesOnly?: boolean;
  /** Price id -> plan. Tests inject one; production builds it from `STRIPE_PRICE_ID_*` per event. */
  priceMap?: PriceMap;
  /** D#845 ON-22a: the engine price ids. Tests inject them; production reads `STRIPE_PRICE_ID_ENGINE` per event. */
  enginePriceIds?: readonly string[];
  /** Price id -> site-kit product. Tests inject one; production builds it from `STRIPE_PRICE_ID_SITEKIT_*`. */
  sitekitPriceMap?: SitekitPriceMap;
  /**
   * D#483 S4-c (P6): called once, after the commit, when a signed event moved an account from unsubscribed or cancelled to active
   * (the first paid activation, or a resubscription). Production queues the account's install discovery here. A replayed event
   * never calls it, and a throw never fails the webhook.
   */
  onSubscriptionActivated?: (activation: { accountId: string; subscriptionId: string }) => Promise<void>;
  /**
   * D#845 ON-13a5: called once, after the commit, when a signed event's write ended the subscription or left it in a standing that does not pay (canceled, unpaid, paused, incomplete). The engine sessions
   * the plan covered are then due to stop; production marks the reconcile tick, whose stop pass lists them. A deduped or refused event never calls it, and a throw never fails the webhook.
   */
  onEngineCoverageChanged?: (accountId: string) => Promise<void>;
}

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * The single entrypoint apps/web/app/api/stripe/webhook/handler.ts
 * delegates to. Everything -- signature verification, event dispatch,
 * idempotent replay, and the account write -- lives here so the route
 * layer stays a thin translation from NextRequest/NextResponse (H10
 * pass/fail 2, 3, 4).
 *
 * Order matters for pass/fail 2: signature verification happens BEFORE
 * any database access, so a bad/missing `Stripe-Signature` never touches
 * Postgres at all. D#69 hardening: an empty/unconfigured webhook secret
 * is refused before that too -- passing an empty string to the Stripe SDK
 * is a misconfiguration, not something a signature check should have to
 * fail safe against on its own.
 */
export async function handleStripeWebhookRequest(
  rawBody: string,
  signatureHeader: string | null,
  deps: StripeWebhookDeps,
): Promise<WebhookResponse> {
  if (!deps.webhookSecret) {
    return { status: 500, body: { error: 'webhook_secret_not_configured' } };
  }
  if (!signatureHeader) {
    return { status: 400, body: { error: 'missing_signature' } };
  }

  let event: Stripe.Event;
  try {
    event = deps.stripe.webhooks.constructEvent(rawBody, signatureHeader, deps.webhookSecret) as Stripe.Event;
  } catch (err) {
    reportError(err, { stage: "billing.verify_signature", route: "/api/stripe/webhook" });
    // The SDK's thrown error can embed the raw payload/signature --
    // never forward it into the response or a log line (pass/fail 5).
    return { status: 400, body: { error: 'invalid_signature' } };
  }

  // D#6: a machine licence purchase, and a refund or dispute of one, by its own handler (never writes `accounts`).
  const machine = await handleMachineLicenceEvent(event, deps);
  if (machine) return machine;
  if (deps.licencesOnly) return { status: 200, body: { received: true, handled: false, reason: 'not_served_here' } };
  // D#3 K09a: a site-kit event is recorded by its own handler, which never writes `accounts`.
  const sitekit = await handleSitekitEvent(event, deps);
  if (sitekit) return sitekit;
  return syncSubscriptionEvent(event, deps);
}

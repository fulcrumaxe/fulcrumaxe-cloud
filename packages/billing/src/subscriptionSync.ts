import { reportError } from '@fx/telemetry';
import type { PoolClient } from 'pg';
import type Stripe from 'stripe';
import { planFor } from '@fx/spend';
import { lockEngineQuantity } from '@fx/core/src/onboarding/liveEngines.js';
import { withPlatformOps } from './pg.js';
import { applyCheckoutCompletedInTx, resolveAccountByCustomerId } from './accountLifecycle.js';
import { buildPriceMap, engineQuantityOf, resolveSubscriptionPlan, type PriceMap } from './priceMap.js';
import { stripeEnginePriceIdsFromEnv } from './env.js';
import { isOurHostedCheckout } from './hostedCheckout.js';
import type { StripeWebhookDeps, WebhookResponse } from './webhook.js';

/** Version of the no-refunds terms accepted at checkout, stored beside `terms_accepted_at`. Bump on any wording change. */
export const NO_REFUNDS_POLICY_VERSION = '2026-12-05';

/** The event types the sync handles. Anything else is acknowledged and ignored. */
const SYNC_EVENT_TYPES: ReadonlySet<string> = new Set([
  'checkout.session.completed',
  // PH-4.10q: a delayed-notification method (SEPA, ACH, Bacs) completes the session unpaid; the payment settles later with one of these two.
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.updated',
  'customer.subscription.deleted',
]);

const STRIPE_STATUSES: ReadonlySet<string> = new Set([
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
]);

/** Statuses that end the subscription (`unpaid` too: the owner's rule is that Stripe moving it there sooner wins). */
/** The subscription's own statuses that mean it is paying (or in a paid-for trial). */
const LIVE_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing']);

/** Standings on which a recognised hosted plan item counts as paid; `past_due` is bounded by the grace window in reserve(). */
const HOSTED_PAID_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing', 'past_due']);

const ENDED_STATUSES:ReadonlySet<string> = new Set(['canceled', 'incomplete_expired', 'unpaid']);

/** `accounts.id` is a uuid: a non-UUID `client_reference_id` is ignored, not a Postgres error. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Live and billing: a second one of these next to the one on file is a double charge. */
const DUPLICATE_CANCELABLE_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing', 'past_due']);

type Outcome =
  | { ok: true; deduped: boolean; reason?: string; unknownPrice?: { priceId: string | null }; activated?: { accountId: string; subscriptionId: string }; live?: { accountId: string; subscriptionId: string }; coverageChanged?: { accountId: string } }
  | { ok: false; reason: string; duplicate?: { accountId: string; survivorId: string; survivorCustomerId: string | null; duplicateCustomerId: string } };

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  return value?.id ? value.id : null;
}

/**
 * The subscription an invoice belongs to. From API version 2025-03-31 (basil) on, and so on the pinned-later dahlia endpoints, `Invoice.subscription`
 * is gone and the id sits at `parent.subscription_details.subscription`; the acacia shape (the pinned version here) has it top level. The new place is
 * read first, the old one is the fallback, and either may be an id or an expanded object.
 */
export function invoiceSubscriptionIdOf(invoice: unknown): string | null {
  const inv = invoice as {
    parent?: { subscription_details?: { subscription?: string | { id: string } | null } | null } | null;
    subscription?: string | { id: string } | null;
  } | null;
  return idOf(inv?.parent?.subscription_details?.subscription) ?? idOf(inv?.subscription);
}

export function subscriptionIdOf(event: Stripe.Event): string | null {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.async_payment_failed':
      return idOf((event.data.object as Stripe.Checkout.Session).subscription);
    case 'invoice.paid':
    case 'invoice.payment_failed':
      return invoiceSubscriptionIdOf(event.data.object);
    default:
      return idOf(event.data.object as { id: string });
  }
}

const respond = (status: number, body: Record<string, unknown>): WebhookResponse => ({ status, body });

/**
 * D#69 B2: the subscription sync, called by webhook.ts once the signature is
 * verified. The event body is only a trigger: standing, plan and account
 * come from a subscription FETCHED from Stripe (one `retrieve` per event,
 * outside any DB transaction), never from the payload.
 */
/** G2: Stripe turned automatic tax off because the customer's location is not usable; reported with fixed text and no ids. */
function taxSwitchedOff(subscription: Stripe.Subscription): boolean {
  return subscription.automatic_tax?.enabled === false && subscription.automatic_tax.disabled_reason === 'requires_location_inputs';
}

function reportTaxSwitchedOff(subscription: Stripe.Subscription): void {
  if (taxSwitchedOff(subscription)) {
    reportError(new Error('subscription automatic tax is off: the customer location is not usable'), { stage: "billing.tax_disabled", route: "/api/stripe/webhook" });
  }
}

export async function syncSubscriptionEvent(event: Stripe.Event, deps: StripeWebhookDeps): Promise<WebhookResponse> {
  // Before any DB query or Stripe call: a test-mode event never touches a live database.
  if (event.livemode !== deps.livemode) {
    return respond(200, { received: true, handled: false, reason: 'livemode_mismatch' });
  }
  if (!SYNC_EVENT_TYPES.has(event.type)) return respond(200, { received: true, handled: false });

  if (event.type === 'checkout.session.async_payment_failed') {
    // The delayed payment did not settle: nothing activates. The account is left as it was and Stripe ends the subscription itself.
    console.error('billing_checkout_async_payment_failed');
    return respond(200, { received: true, handled: false, reason: 'async_payment_failed' });
  }

  const subscriptionId = subscriptionIdOf(event);
  if (!subscriptionId) return respond(200, { received: true, handled: false, reason: 'no_subscription' });

  // A delayed payment's success is the same paid session as a completed one (same object, same path).
  const isCheckout = event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded';
  const session = isCheckout ? (event.data.object as Stripe.Checkout.Session) : null;
  let sessionCustomerId: string | null = null;
  if (session) {
    // Only a paid session activates anything (no plan is priced at 0).
    if (session.payment_status !== 'paid') {
      return respond(200, { received: true, handled: false, reason: 'payment_not_confirmed' });
    }
    if (!session.client_reference_id || !UUID_RE.test(session.client_reference_id)) {
      return respond(200, { received: true, handled: false, reason: 'account_not_found' });
    }
    // CWE-345: only a session our own server created, for the account it names, may bind that account to a customer.
    if (!isOurHostedCheckout(session)) {
      await recordForeignCheckout(deps, session);
      return respond(200, { received: true, handled: false, reason: 'checkout_session_not_ours' });
    }
    sessionCustomerId = idOf(session.customer);
    if (!sessionCustomerId) return respond(200, { received: true, handled: false, reason: 'missing_customer' });
  }

  let priceMap: PriceMap;
  try {
    priceMap = deps.priceMap ?? buildPriceMap();
  } catch (err) {
    reportError(err, { stage: "billing.price_map", route: "/api/stripe/webhook" });
    // One price id under two plans: refuse rather than guess a plan.
    return respond(500, { error: 'price_map_invalid' });
  }

  // The fetch-start clock is Postgres's, never event.created; text keeps the microseconds.
  const clockRes = await deps.platformOpsPool.query<{ t: string }>('SELECT now()::text AS t');
  const clock = clockRes.rows[0]!.t;

  let subscription: Stripe.Subscription;
  try {
    subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  } catch (err) {
    reportError(err, { stage: "billing.fetch_subscription", route: "/api/stripe/webhook" });
    // The SDK error can carry request internals: never forwarded.
    return respond(503, { error: 'stripe_unavailable' });
  }

  const customerId = idOf(subscription?.customer as string | { id: string } | null | undefined);
  if (
    !subscription ||
    subscription.id !== subscriptionId ||
    !STRIPE_STATUSES.has(subscription.status) ||
    !customerId
  ) {
    return respond(500, { error: 'unparseable_subscription' });
  }
  if (subscription.livemode !== deps.livemode) {
    return respond(200, { received: true, handled: false, reason: 'livemode_mismatch' });
  }
  // G2: Stripe raises no error when a customer's location stops being usable at renewal: it turns automatic tax off on the subscription and finalizes the invoice untaxed.
  // Reported here (a fixed class, no ids), so an untaxed renewal path is seen; the person's Inbox notice is posted in the apply step (migration 1168).
  reportTaxSwitchedOff(subscription);
  const enginePriceIds = deps.enginePriceIds ?? stripeEnginePriceIdsFromEnv();
  const resolution = resolveSubscriptionPlan(priceMap, subscription, enginePriceIds);
  const engineQuantity = engineQuantityOf(subscription, enginePriceIds);

  const outcome = await withPlatformOps(
    deps.platformOpsPool,
    async (client): Promise<Outcome> => {
      let accountId: string;
      if (session) {
        // The fetched subscription must belong to the customer the session names.
        if (customerId !== sessionCustomerId) return { ok: false, reason: 'customer_mismatch' };
        accountId = session.client_reference_id!;
      } else {
        // From the FETCHED subscription's customer; the event body's `customer` is never read.
        const resolved = await resolveAccountByCustomerId(client, customerId);
        if (!resolved) return { ok: false, reason: 'account_not_found' };
        accountId = resolved.accountId;
      }

      // Advisory-lock-then-check dedupe on stripe_webhook_events.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [event.id]);
      const { rows: seen } = await client.query('SELECT 1 FROM stripe_webhook_events WHERE stripe_event_id = $1', [
        event.id,
      ]);
      if (seen.length > 0) return { ok: true, deduped: true };

      const applied = await applySubscriptionInTx(client, { accountId, subscription, customerId, clock, session, resolution, engineQuantity });
      // Only a write is recorded as processed: a refusal or a stale fetch leaves the event free to be retried.
      if (!applied.applied) return applied.outcome;
      await client.query(
        'INSERT INTO stripe_webhook_events (stripe_event_id, stripe_event_type, account_id) VALUES ($1, $2, $3)',
        [event.id, event.type, accountId],
      );
      return applied.outcome;
    },
  );

  if (outcome.ok && outcome.unknownPrice) {
    // After commit, so a rolled-back write is never logged.
    console.error(`billing_unknown_price ${outcome.unknownPrice.priceId ?? 'none'}`);
  }
  if (outcome.ok && outcome.activated && deps.onSubscriptionActivated) {
    // After commit. A failure here never fails the webhook (Stripe would redeliver an event that is already recorded as processed).
    try {
      await deps.onSubscriptionActivated(outcome.activated);
    } catch (err) {
      reportError(err, { stage: "billing.on_activated", route: "/api/stripe/webhook" });
    }
  }
  if (outcome.ok && outcome.coverageChanged && deps.onEngineCoverageChanged) {
    // After commit, like the hook above: the sessions the plan covered stop on the next reconcile tick, and a failure here is picked up by that tick's own list.
    try {
      await deps.onEngineCoverageChanged(outcome.coverageChanged.accountId);
    } catch (err) {
      reportError(err, { stage: "billing.on_engine_coverage_changed", route: "/api/stripe/webhook" });
    }
  }
  if (!outcome.ok && outcome.duplicate) {
    const cancelled = await cancelDuplicate(deps, { ...outcome.duplicate, duplicateId: subscription.id });
    if (!cancelled) return respond(503, { error: 'stripe_unavailable' });
    return respond(200, { received: true, handled: false, reason: outcome.reason, duplicate_canceled: true });
  }
  if (!outcome.ok) return respond(200, { received: true, handled: false, reason: outcome.reason });
  return respond(200, {
    received: true,
    handled: true,
    deduped: outcome.deduped,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
  });
}

interface ApplyArgs {
  accountId: string;
  subscription: Stripe.Subscription;
  customerId: string;
  /** Postgres `now()` read BEFORE the Stripe fetch: the stale-fetch guard refuses to overwrite a newer write with an older read. */
  clock: string;
  session: Stripe.Checkout.Session | null;
  resolution: ReturnType<typeof resolveSubscriptionPlan>;
  /** D#845 ON-22a: the summed engine item quantity of the fetched subscription; null when no engine price is configured (the stored value is left alone). */
  engineQuantity: number | null;
}

/**
 * The apply step: write one FETCHED subscription onto its account inside the caller's platform_ops transaction.
 * It holds every rule that decides whether the write happens (the subscription on file, the checkout-only
 * replacement, the duplicate flag, the stale-fetch guard) and none of the webhook's event-id dedupe, which belongs
 * to a webhook event and is done by `syncSubscriptionEvent` around this call. `applied` is true only when a write
 * happened.
 */
async function applySubscriptionInTx(
  client: PoolClient,
  { accountId, subscription, customerId, clock, session, resolution, engineQuantity }: ApplyArgs,
): Promise<{ outcome: Outcome; applied: boolean }> {
  // FU-374: the write below mirrors the engine item's quantity, so it takes the account-wide engine count lock every placement and start takes, and takes it FIRST: before the accounts row lock, so the global order (engine_quantity, then the row) holds on both sides. The rule for every other transaction: take `engine_quantity` before any write that references `accounts` through a foreign key (an audit insert holds the account row FOR KEY SHARE, which this write's FOR UPDATE waits on), or the two cycle (CWE-833).
  // A placement or a start that holds the key finishes first and this write then counts the committed engines; a start that comes after sees the new quantity. Only a write that carries a quantity takes it.
  if (engineQuantity !== null) await lockEngineQuantity(client, accountId);
  const { rows } = await client.query<{
    stripe_subscription_id: string | null;
    stripe_subscription_status: string | null;
    stripe_customer_id: string | null;
    engine_quantity_below_live_at: Date | null;
    plan: string | null;
    engine_quantity: number | null;
    hosted_plan_paid: boolean | null;
    stale_fetch: boolean;
  }>(
    `SELECT stripe_subscription_id, stripe_subscription_status, stripe_customer_id, engine_quantity_below_live_at, plan, engine_quantity, hosted_plan_paid,
            (stripe_synced_at IS NOT NULL AND stripe_synced_at > $2::timestamptz) AS stale_fetch
       FROM accounts WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [accountId, clock],
  );
  const row = rows[0];
  if (!row) return { outcome: { ok: false, reason: 'account_not_found' }, applied: false };

  // Not the subscription on file. Only a checkout may change it, and only
  // to a live subscription, over one that has ended. A delayed checkout
  // for an old, already-canceled subscription must never replace the one
  // on file (CWE-841): it would cancel a resubscribed account, and every
  // later event for the real subscription would then be refused.
  if (row.stripe_subscription_id !== null && row.stripe_subscription_id !== subscription.id) {
    const replaceable =
      session !== null &&
      !ENDED_STATUSES.has(subscription.status) &&
      row.stripe_subscription_status !== null &&
      ENDED_STATUSES.has(row.stripe_subscription_status);
    if (!replaceable) {
      // D#69 B6: a second live subscription next to a live one on file is a double
      // checkout that both charged. The one on file survives; this one is cancelled
      // after commit. A checkout may name a different customer (a new account has
      // none, so two sessions make two), so there the guard is that no OTHER live
      // account holds that customer; only our server sets the account id on a session.
      let sameOwner = row.stripe_customer_id === customerId;
      if (!sameOwner && session !== null) {
        const { rows: held } = await client.query(
          'SELECT 1 FROM accounts WHERE stripe_customer_id = $1 AND id <> $2 AND deleted_at IS NULL LIMIT 1',
          [customerId, accountId],
        );
        sameOwner = held.length === 0;
      }
      const duplicate =
        sameOwner &&
        DUPLICATE_CANCELABLE_STATUSES.has(subscription.status) &&
        row.stripe_subscription_status !== null &&
        DUPLICATE_CANCELABLE_STATUSES.has(row.stripe_subscription_status);
      return {
        outcome: {
          ok: false,
          reason: 'stale_subscription',
          ...(duplicate
            ? {
                duplicate: {
                  accountId,
                  survivorId: row.stripe_subscription_id,
                  survivorCustomerId: row.stripe_customer_id,
                  duplicateCustomerId: customerId,
                },
              }
            : {}),
        },
        applied: false,
      };
    }
  }
  // A later fetch already landed: applying this one would move standing backwards.
  if (row.stale_fetch) {
    const live = LIVE_STATUSES.has(subscription.status) ? { live: { accountId, subscriptionId: subscription.id } } : {};
    return { outcome: { ok: true, deduped: false, reason: 'stale_fetch', ...live }, applied: false };
  }

  const plan = resolution.known ? resolution.plan : null;
  if (session) {
    const linked = await applyCheckoutCompletedInTx(client, { accountId, stripeCustomerId: customerId, plan });
    if (!linked.ok) return { outcome: linked, applied: false };
  }

  const status = subscription.status;
  const sets = [
    'stripe_subscription_id = $2',
    'stripe_subscription_status = $3',
    'stripe_cancel_at_period_end = $4',
    'stripe_current_period_end = to_timestamp($5::double precision)',
    'stripe_synced_at = $6::timestamptz',
    'plan = COALESCE($7, plan)',
    'compute_cap_usd_month = COALESCE($8, compute_cap_usd_month)',
    'updated_at = now()',
  ];
  const params: unknown[] = [
    accountId,
    subscription.id,
    status,
    subscription.cancel_at_period_end === true,
    subscription.current_period_end ?? null,
    clock,
    plan,
    plan === null ? null : planFor(plan).computeCapUsdPerMonth,
  ];

  // Fetched status -> marker inputs; `status` itself is derived by the database.
  // Only past_due_since and subscription_ended_at are written, never another holder's marker.
  const clearsEnded = status === 'active' || status === 'trialing' || (session !== null && !ENDED_STATUSES.has(status));
  if (status === 'active' || status === 'trialing') sets.push('past_due_since = NULL');
  if (status === 'past_due') sets.push('past_due_since = COALESCE(past_due_since, $6::timestamptz)');
  if (ENDED_STATUSES.has(status)) sets.push('subscription_ended_at = COALESCE(subscription_ended_at, $6::timestamptz)');
  else if (clearsEnded) sets.push('subscription_ended_at = NULL');

  // D#845 ON-22a (ruling 35.2): whether the subscription carries a recognised hosted-plan item. Written on EVERY apply, from the fetched items alone: an engine-only
  // subscription, a hosted item that was removed and an unrecognised price all write false, so no gate reads a hosted entitlement off `plan` or a paying status.
  // PH-4.10o: a hosted item on a subscription that is not paying (paused, incomplete) is no entitlement either. Only active, trialing and past_due (whose grace window reserve() enforces from past_due_since) count, the same standings the engine path accepts.
  params.push(resolution.known && HOSTED_PAID_STATUSES.has(status));
  sets.push(`hosted_plan_paid = $${params.length}`);
  // The engine item's quantity is mirrored from the fetched subscription, never from a request; the webhook stays the one writer of paid state.
  let belowLive: { quantity: number; live: number } | null = null;
  if (engineQuantity !== null) {
    params.push(engineQuantity);
    sets.push(`engine_quantity = $${params.length}`);
    // Ruling 35.4: a quantity under the engines live now (a portal edit, an ops change) is recorded, never mirrored silently: a flag the readers check and one audit row per episode.
    const { rows: liveRows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM project_placements WHERE account_id = $1', [accountId]);
    const live = liveRows[0]?.n ?? 0;
    if (LIVE_STATUSES.has(status) && engineQuantity < live) {
      belowLive = { quantity: engineQuantity, live };
      if (row.engine_quantity_below_live_at === null) sets.push('engine_quantity_below_live_at = $6::timestamptz');
    } else {
      sets.push('engine_quantity_below_live_at = NULL');
    }
  }
  if (session?.consent?.terms_of_service === 'accepted') {
    params.push(NO_REFUNDS_POLICY_VERSION);
    sets.push('terms_accepted_at = $6::timestamptz', `terms_policy_version = $${params.length}`);
  }
  await client.query(`UPDATE accounts SET ${sets.join(', ')} WHERE id = $1`, params);
  // PH-4.10p (PH-4.8-F2): one audit row per write that moved the plan, the status, the engine quantity or the paid flag, old to new. A replay that lands on the same state moves nothing and writes nothing.
  await recordSubscriptionTransition(client, accountId, subscription.id, {
    status: [row.stripe_subscription_status, status],
    plan: [row.plan, plan ?? row.plan],
    engine_quantity: [row.engine_quantity, engineQuantity ?? row.engine_quantity],
    hosted_plan_paid: [row.hosted_plan_paid, resolution.known && HOSTED_PAID_STATUSES.has(status)],
  });
  if (belowLive !== null && row.engine_quantity_below_live_at === null) {
    await client.query(`SELECT audit_write_system($1, 'stripe_webhook', 'engine_quantity_below_live', $2::jsonb)`, [
      accountId,
      JSON.stringify({ subscriptionId: subscription.id, paidQuantity: belowLive.quantity, liveEngines: belowLive.live }),
    ]);
    // FU-452: the same transition (the shortfall's first sighting, under the account row lock) tells the account's owners and admins in the Inbox, once per episode. A repeat of the same shortfall is not this branch; a shortfall that cleared and returned is.
    await client.query('SELECT billing_engines_over_paid_notice_post($1)', [accountId]);
  }
  // G2b: tax switched off by Stripe for an unusable address tells the account's owners and admins once per episode (migration 1168); tax on again closes the episode, so a later loss tells again.
  // An ended subscription (canceled, incomplete_expired) has no next invoice, so it is never told.
  if (taxSwitchedOff(subscription) && subscription.status !== 'canceled' && subscription.status !== 'incomplete_expired') await client.query('SELECT billing_tax_location_notice_post($1, true)', [accountId]);
  else if (subscription.automatic_tax?.enabled === true) await client.query('SELECT billing_tax_location_notice_post($1, false)', [accountId]);
  // D#483 S4-c (P6): this write moved the SUBSCRIPTION itself to active or trialing (it was another status, none, or a different
  // subscription before; recovering from past_due is not one). Derived from the subscription's own stored status, not the account's derived status, so an account that
  // pays while paused or with a broken model key still reports it; the discovery run then decides, when it starts, whether the
  // account is active. Several events of one activation (checkout, invoice, subscription update) report it once, and a replayed event
  // (deduped before this point) not at all.
  // Already paying on this very subscription (active, trialing, or past due and recovering) is not a new activation.
  const wasLive = row.stripe_subscription_id === subscription.id && row.stripe_subscription_status !== null && (LIVE_STATUSES.has(row.stripe_subscription_status) || row.stripe_subscription_status === 'past_due');
  const nowLive = LIVE_STATUSES.has(status);
  const activated = nowLive && !wasLive ? { accountId, subscriptionId: subscription.id } : undefined;
  const live = nowLive ? { accountId, subscriptionId: subscription.id } : undefined;
  // D#845 ON-13a5: the write ended the subscription, or left it in a standing that does not pay (paused, incomplete): the account's engine sessions are no longer covered. A past due write is not one (the grace runs 7 days).
  const coverageChanged = ENDED_STATUSES.has(status) || (!nowLive && status !== 'past_due') ? { accountId } : undefined;

  let unknownPrice: { priceId: string | null } | undefined;
  if (!resolution.known && !resolution.engineOnly) {
    unknownPrice = { priceId: resolution.priceId };
    await recordUnknownPrice(client, accountId, resolution.priceId, subscription.id);
  }

  return { outcome: { ok: true, deduped: false, ...(unknownPrice ? { reason: 'unknown_price', unknownPrice } : {}), ...(activated ? { activated } : {}), ...(live ? { live } : {}), ...(coverageChanged ? { coverageChanged } : {}) }, applied: true };
}

/** The webhook's account-visible trail: only the fields that changed are written, each as `{from, to}`; only the subscription id (never a customer id or an amount) names the provider's side. */
async function recordSubscriptionTransition(client: PoolClient, accountId: string, subscriptionId: string, fields: Record<string, [string | number | boolean | null, string | number | boolean | null]>): Promise<void> {
  const changed: Record<string, { from: string | number | boolean | null; to: string | number | boolean | null }> = {};
  for (const [name, [from, to]] of Object.entries(fields)) if (from !== to) changed[name] = { from, to };
  if (Object.keys(changed).length === 0) return;
  await client.query(`SELECT audit_write_system($1, 'stripe_webhook', 'subscription_applied', $2::jsonb)`, [accountId, JSON.stringify({ subscriptionId, changed })]);
}

/** Once per refused session: a namespaced ledger row is the marker, then one audit row on the account the session named (when it exists). Nothing else is written. */
async function recordForeignCheckout(deps: StripeWebhookDeps, session: Stripe.Checkout.Session): Promise<void> {
  const accountId = session.client_reference_id!;
  await withPlatformOps(deps.platformOpsPool, async (client) => {
    const { rows: acct } = await client.query('SELECT 1 FROM accounts WHERE id = $1 AND deleted_at IS NULL', [accountId]);
    if (acct.length === 0) return;
    // A site-kit session is ours too (its own table records it; its handler owns it): not an event to flag here.
    const { rows: sitekit } = await client.query('SELECT 1 FROM sitekit_checkout_sessions WHERE session_id = $1', [session.id]);
    if (sitekit.length > 0) return;
    const { rows } = await client.query(
      `INSERT INTO stripe_webhook_events (stripe_event_id, stripe_event_type, account_id) VALUES ($1, 'checkout_session_not_ours', $2)
       ON CONFLICT (stripe_event_id) DO NOTHING RETURNING id`,
      [`checkout_session_not_ours:${session.id}`, accountId],
    );
    if (rows.length === 0) return;
    await client.query(`SELECT audit_write_system($1, 'stripe_webhook', 'checkout_session_not_ours', $2::jsonb)`, [
      accountId,
      JSON.stringify({ sessionId: session.id, fromPaymentLink: !!session.payment_link, resolution: 'refused_no_account_change' }),
    ]);
  });
}

async function recordUnknownPrice(
  client: PoolClient,
  accountId: string,
  priceId: string | null,
  subscriptionId: string,
): Promise<void> {
  await client.query(`SELECT audit_write_system($1, 'stripe_webhook', 'unknown_price', $2::jsonb)`, [
    accountId,
    JSON.stringify({ priceId, subscriptionId }),
  ]);
}

/**
 * D#69 B6: flags the duplicate for ops, then cancels it. The flag comes
 * first and is written once per duplicate (a redelivery finds its marker), so a
 * failed cancel is retried by Stripe with the flag already in place. The
 * cancel targets only `duplicateId`, which is never the id on file, and
 * carries an idempotency key. There is no refund call: the charge is ops's
 * decision under the no-refunds policy. False when the Stripe call fails.
 */
async function cancelDuplicate(
  deps: StripeWebhookDeps,
  d: { accountId: string; survivorId: string; survivorCustomerId: string | null; duplicateCustomerId: string; duplicateId: string },
): Promise<boolean> {
  await withPlatformOps(deps.platformOpsPool, async (client) => {
    // Once per duplicate: a namespaced ledger row (never an `evt_` id) is the marker, so no audit read is needed.
    const { rows } = await client.query(
      `INSERT INTO stripe_webhook_events (stripe_event_id, stripe_event_type, account_id) VALUES ($1, 'duplicate_subscription', $2)
       ON CONFLICT (stripe_event_id) DO NOTHING RETURNING id`,
      [`duplicate_subscription:${d.accountId}:${d.duplicateId}`, d.accountId],
    );
    if (rows.length === 0) return;
    await client.query(`SELECT audit_write_system($1, 'stripe_webhook', 'duplicate_subscription', $2::jsonb)`, [
      d.accountId,
      JSON.stringify({ duplicateSubscriptionId: d.duplicateId, survivingSubscriptionId: d.survivorId, survivingCustomerId: d.survivorCustomerId, duplicateCustomerId: d.duplicateCustomerId, resolution: 'cancel_requested_charge_needs_ops_review' }),
    ]);
  });
  try {
    await deps.stripe.subscriptions.cancel(d.duplicateId, {}, { idempotencyKey: `duplicate-subscription-cancel:${d.duplicateId}` });
    return true;
  } catch (err) {
    reportError(err, { stage: "billing.cancel_duplicate", route: "/api/stripe/webhook" });
    // The SDK error can carry request internals: never forwarded.
    return false;
  }
}

export interface ApplyFetchedDeps {
  platformOpsPool: StripeWebhookDeps['platformOpsPool'];
  /** Whether the configured Stripe key is live-mode; a subscription of the other mode is refused. */
  livemode: boolean;
  priceMap?: PriceMap;
  /** D#845 ON-22a: the engine price ids; defaults to the environment's. */
  enginePriceIds?: readonly string[];
}

export interface ApplyFetchedResult {
  /** True only when the account row was written. */
  applied: boolean;
  /** Why nothing was written (or a note on a write), a short code. */
  reason?: string;
  /** A second live subscription next to the one on file. The webhook cancels it; the reconciler holds a read-only key and only reports it. */
  duplicate?: boolean;
  /** D#483 S4-c: this write made the subscription active (see `onSubscriptionActivated`); the caller may queue the discovery. */
  activated?: { accountId: string; subscriptionId: string };
  /**
   * The fetched subscription is active or trialing and the account row is current with it (written now, or already newer). The
   * reconciler queues the discovery for it every lap: the queue is idempotent per subscription, so this backfills a lost webhook or a
   * hook that threw, and queues nothing twice.
   */
  live?: { accountId: string; subscriptionId: string };
}

/**
 * The apply step for a subscription that has ALREADY been fetched from Stripe, for callers that are not a webhook
 * delivery (the reconciler). It is the same write path as the webhook: the account comes from the fetched
 * subscription's customer, the plan from the price map, and every rule in `applySubscriptionInTx` applies, including the
 * stale-fetch guard. It skips the event-id dedupe (there is no event) and writes no `stripe_webhook_events` row.
 *
 * `clock` must be Postgres `now()::text` read BEFORE the fetch started (see `readFetchClock`), so a webhook that
 * landed while the fetch was in flight is never overwritten by this older read. A refusal does not throw: an
 * unparseable subscription, a mode mismatch, an unknown customer and a stale read all come back as `applied: false`
 * with a reason.
 */
export async function applyFetchedSubscription(
  deps: ApplyFetchedDeps,
  subscription: Stripe.Subscription,
  clock: string,
): Promise<ApplyFetchedResult> {
  const customerId = idOf(subscription?.customer as string | { id: string } | null | undefined);
  if (!subscription || !STRIPE_STATUSES.has(subscription.status) || !customerId) {
    return { applied: false, reason: 'unparseable_subscription' };
  }
  if (subscription.livemode !== deps.livemode) return { applied: false, reason: 'livemode_mismatch' };
  let priceMap: PriceMap;
  try {
    priceMap = deps.priceMap ?? buildPriceMap();
  } catch {
    // fx-swallow-ok: the refusal is returned to the caller as a reason code; the price-map error text names env vars only
    return { applied: false, reason: 'price_map_invalid' };
  }
  // G2: Stripe raises no error when a customer's location stops being usable at renewal: it turns automatic tax off on the subscription and finalizes the invoice untaxed.
  // Reported here (a fixed class, no ids), so an untaxed renewal path is seen; the person's Inbox notice is posted in the apply step (migration 1168).
  reportTaxSwitchedOff(subscription);
  const enginePriceIds = deps.enginePriceIds ?? stripeEnginePriceIdsFromEnv();
  const resolution = resolveSubscriptionPlan(priceMap, subscription, enginePriceIds);
  const engineQuantity = engineQuantityOf(subscription, enginePriceIds);
  const result = await withPlatformOps(deps.platformOpsPool, async (client) => {
    const resolved = await resolveAccountByCustomerId(client, customerId);
    if (!resolved) return { outcome: { ok: false, reason: 'account_not_found' } as Outcome, applied: false };
    return applySubscriptionInTx(client, { accountId: resolved.accountId, subscription, customerId, clock, session: null, resolution, engineQuantity });
  });
  const { outcome } = result;
  if (outcome.ok && outcome.unknownPrice) console.error(`billing_unknown_price ${outcome.unknownPrice.priceId ?? 'none'}`);
  if (!outcome.ok) return { applied: false, reason: outcome.reason, ...(outcome.duplicate ? { duplicate: true } : {}) };
  return { applied: result.applied, ...(outcome.reason ? { reason: outcome.reason } : {}), ...(outcome.activated ? { activated: outcome.activated } : {}), ...(outcome.live ? { live: outcome.live } : {}) };
}

/** The fetch-start clock: Postgres's `now()` as text (microseconds kept), never an event or local time. */
export async function readFetchClock(pool: StripeWebhookDeps['platformOpsPool']): Promise<string> {
  const res = await pool.query<{ t: string }>('SELECT now()::text AS t');
  return res.rows[0]!.t;
}

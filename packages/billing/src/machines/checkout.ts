/**
 * D#6 (M4): buying a machine licence: one payment-mode Checkout Session for one licence of the signed-in account, made on our server. Its id is stored before the URL is returned, because the webhook
 * finds the account through that row. Nothing here writes `accounts`. Owner or admin only.
 *
 * Before a new session, the account's earlier ones are closed. One that was paid in that very moment becomes a licence here and now, without waiting for the webhook; where that can't be told, no
 * new session is made, the answer says so (`payment_uncertain`) and the account's audit log gets an entry for a person to find.
 */
import { reportError } from '@fx/telemetry';
import type { Pool, PoolClient } from 'pg';
import type Stripe from 'stripe';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { authorizeAccountWrite } from '../authorize.js';
import { appOriginFromEnv } from '../env.js';
import { withPlatformOps } from '../pg.js';
import { buildValidatedReturnUrl } from '../returnUrl.js';
import { STRIPE_UNAVAILABLE_RESULT, privacyUrlFromEnv, termsUrlFromEnv, type StripeLike } from '../stripeClient.js';
import { TAX_UNAVAILABLE_RESULT, checkoutTaxParams, isTaxUnavailableError } from '../tax.js';
import type { BillingCtx } from '../types.js';
import { fulfilMachineCheckout, noteOnce } from './fulfil.js';
import { licencePlacesUsedSql } from './places.js';
import { machineLicenceOffer, type MachineLicenceKind } from './settings.js';

export interface MachineCheckoutInput {
  kind: MachineLicenceKind;
  successPath: string;
  cancelPath: string;
  stripe: StripeLike;
  /** The tenant (app_user) pool; `ctx.pool` is platform_ops, as everywhere in @fx/billing. */
  appPool: Pool;
  /** Test seam for the per-call Stripe timeout. */
  stripeTimeoutMs?: number;
}

export type MachineCheckoutResult = { ok: true; url: string } | { ok: false; reason: string };

/** A new session stays payable for an hour (Stripe's minimum is 30 minutes, its default 24 hours). */
const SESSION_LIFETIME_SECONDS = 3600;
/** Earlier sessions this far back are looked at. */
const EARLIER_SESSION_WINDOW_HOURS = 25;
const STRIPE_CALL_TIMEOUT_MS = 10_000;

function within<T>(ms: number, call: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('stripe_timeout')), ms);
  });
  return Promise.race([call(), limit]).finally(() => clearTimeout(timer));
}

export async function createMachineLicenceCheckout(ctx: BillingCtx, input: MachineCheckoutInput): Promise<MachineCheckoutResult> {
  const { accountId, userId } = ctx.principal;
  const authFailure = await authorizeAccountWrite(ctx, accountId);
  if (authFailure) return authFailure;
  const offer = machineLicenceOffer(input.kind);
  if (!offer) return { ok: false, reason: 'billing_not_configured' };
  const appOrigin = appOriginFromEnv();
  const successUrl = buildValidatedReturnUrl(input.successPath, appOrigin);
  const cancelUrl = buildValidatedReturnUrl(input.cancelPath, appOrigin);
  if (!successUrl || !cancelUrl) return { ok: false, reason: 'invalid_return_url' };

  // One request of an account at a time, Stripe calls included; the lock is never waited for.
  return withPlatformOps(ctx.pool, async (client): Promise<MachineCheckoutResult> => {
    const lock = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [`machine_checkout:${accountId}`]);
    if (!lock.rows[0]?.ok) return { ok: false, reason: 'checkout_in_progress' };

    const earlier = await closeEarlierSessions(client, accountId, input);
    if (earlier) return earlier;

    // A bought licence of this kind with a free place means this press is a second one by mistake. With every place in use, another licence is how one gets another server.
    const free = await withTenant(input.appPool, accountId, userId, async (tenant) =>
      (await tenant.query(
        `SELECT 1 FROM machine_licences l WHERE l.account_id = $1 AND l.kind = $2 AND l.revoked_at IS NULL AND l.expires_at IS NULL AND l.servers_included > ${licencePlacesUsedSql('l')}`,
        [accountId, input.kind],
      )).rows.length > 0);
    if (free) return { ok: false, reason: 'licence_free_place' };

    const timeout = input.stripeTimeoutMs ?? STRIPE_CALL_TIMEOUT_MS;
    let session;
    try {
      session = await within(timeout, () => input.stripe.checkout.sessions.create({
        mode: 'payment',
        client_reference_id: accountId,
        line_items: [{ price: offer.priceId, quantity: 1 }],
        success_url: successUrl,
        cancel_url: cancelUrl,
        expires_at: Math.floor(Date.now() / 1000) + SESSION_LIFETIME_SECONDS,
        consent_collection: { terms_of_service: 'required' },
        custom_text: { terms_of_service_acceptance: { message: `See the [Terms](${termsUrlFromEnv()}) and the [Privacy Policy](${privacyUrlFromEnv()}).` } },
        ...checkoutTaxParams(null),
      }, { timeout }));
    } catch (err) {
      reportError(err, { stage: 'billing.machine.checkout' });
      return isTaxUnavailableError(err) ? TAX_UNAVAILABLE_RESULT : STRIPE_UNAVAILABLE_RESULT;
    }
    if (!session.url || !session.id) return STRIPE_UNAVAILABLE_RESULT;

    // The row goes in before the URL goes out: the webhook can only credit a session it finds here.
    await client.query('INSERT INTO machine_checkouts (session_id, account_id, kind, price_id, people_included) VALUES ($1, $2, $3, $4, $5)', [
      session.id, accountId, input.kind, offer.priceId, offer.people,
    ]);
    return { ok: true, url: session.url };
  });
}

/** Closes the account's earlier sessions. Null when none of them stands in the way of a new one. */
async function closeEarlierSessions(client: PoolClient, accountId: string, input: MachineCheckoutInput): Promise<{ ok: false; reason: string } | null> {
  const sessions = input.stripe.checkout.sessions;
  const timeout = input.stripeTimeoutMs ?? STRIPE_CALL_TIMEOUT_MS;
  if (!sessions.retrieve || !sessions.expire) return STRIPE_UNAVAILABLE_RESULT;
  const retrieve = (id: string): Promise<Stripe.Checkout.Session> => within(timeout, () => sessions.retrieve!(id, {}, { timeout }));
  const { rows } = await client.query<{ session_id: string }>(
    `SELECT session_id FROM machine_checkouts WHERE account_id = $1 AND licence_id IS NULL AND created_at > now() - make_interval(hours => $2::int) ORDER BY created_at`,
    [accountId, EARLIER_SESSION_WINDOW_HOURS],
  );

  /** It may have been paid and we can't tell: never a second session on top of that. */
  const uncertain = async (sessionId: string) => {
    await noteOnce(client, accountId, `machine_unclear:${sessionId}`, 'licence.checkout_unclear', { session_id: sessionId });
    return { ok: false as const, reason: 'payment_uncertain' };
  };

  for (const { session_id: id } of rows) {
    let session: Stripe.Checkout.Session;
    try {
      session = await retrieve(id);
    } catch (err) {
      reportError(err, { stage: 'billing.machine.close_earlier' });
      return STRIPE_UNAVAILABLE_RESULT;
    }
    if (session.status === 'open') {
      try {
        await within(timeout, () => sessions.expire!(id, {}, { timeout }));
        continue;
      } catch (err) {
        // Stripe refuses to expire a session that has just been paid: look again.
        reportError(err, { stage: 'billing.machine.close_earlier' });
        try {
          session = await retrieve(id);
        } catch (again) {
          reportError(again, { stage: 'billing.machine.close_earlier' });
          return uncertain(id);
        }
      }
    }
    if (session.status === 'expired') continue;
    if (session.status !== 'complete') return uncertain(id);
    // Paid later (a bank payment): the webhook gives the licence when it does.
    if (session.payment_status !== 'paid') return { ok: false, reason: 'payment_pending' };
    const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
    if (!intent) return uncertain(id);
    const outcome = await fulfilMachineCheckout(client, id, intent);
    if (outcome === 'made') return { ok: false, reason: 'licence_bought' };
    if (outcome !== 'reversed') return uncertain(id);
  }
  return null;
}

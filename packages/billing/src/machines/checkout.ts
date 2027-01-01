/**
 * D#6 (M4): buying a machine licence: one payment-mode Checkout Session for one licence of the signed-in account, made on our server. Its id is stored before the URL is returned, because the webhook
 * finds the account through that row. Nothing here writes `accounts`. Owner or admin only.
 *
 * One request of an account runs at a time (a short lease), and only so many an hour. Before a new session, the account's earlier ones that have not ended are closed. One that was paid in that very
 * moment becomes a licence here and now, without waiting for the webhook; where that can't be told, no new session is made, the answer says so (`payment_uncertain`) and the account's audit log gets an
 * entry for a person to find. The payment provider is never asked inside a database transaction.
 */
import { randomUUID } from 'node:crypto';
import { reportError } from '@fx/telemetry';
import type { Pool } from 'pg';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { authorizeAccountWrite } from '../authorize.js';
import { appOriginFromEnv } from '../env.js';
import { withPlatformOps } from '../pg.js';
import { buildValidatedReturnUrl } from '../returnUrl.js';
import { STRIPE_UNAVAILABLE_RESULT, privacyUrlFromEnv, termsUrlFromEnv, type StripeLike } from '../stripeClient.js';
import { TAX_UNAVAILABLE_RESULT, checkoutTaxParams, isTaxUnavailableError } from '../tax.js';
import type { BillingCtx } from '../types.js';
import { noteOnce } from './fulfil.js';
import { closeLeavingSession } from './leaving.js';
import { licencePlacesUsedSql } from './places.js';
import { IN_THE_WAY, STRIPE_CALL_TIMEOUT_MS, endSession, settleSession, within } from './settle.js';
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
export const MACHINE_CHECKOUTS_PER_HOUR = 20;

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
  // An account on its way out buys nothing: the licence would go with it.
  const leaving = await ctx.pool.query('SELECT 1 FROM accounts WHERE id = $1 AND deletion_requested_at IS NOT NULL', [accountId]);
  if (leaving.rowCount) return { ok: false, reason: 'deletion_pending' };

  const lease = randomUUID();
  const claim = await ctx.pool.query(
    `INSERT INTO machine_checkout_accounts AS a (account_id, lease, lease_until, presses) VALUES ($1, $2, now() + interval '2 minutes', 1)
     ON CONFLICT (account_id) DO UPDATE SET lease = EXCLUDED.lease, lease_until = EXCLUDED.lease_until,
       window_start = CASE WHEN a.window_start < now() - interval '1 hour' THEN now() ELSE a.window_start END,
       presses = CASE WHEN a.window_start < now() - interval '1 hour' THEN 1 ELSE a.presses + 1 END
     WHERE (a.lease_until IS NULL OR a.lease_until < now()) AND (a.window_start < now() - interval '1 hour' OR a.presses < $3)
     RETURNING account_id`,
    [accountId, lease, MACHINE_CHECKOUTS_PER_HOUR],
  );
  if (!claim.rowCount) {
    const busy = await ctx.pool.query('SELECT 1 FROM machine_checkout_accounts WHERE account_id = $1 AND lease_until > now()', [accountId]);
    return { ok: false, reason: busy.rowCount ? 'checkout_in_progress' : 'too_many_attempts' };
  }

  try {
    const earlier = await closeEarlierSessions(ctx.pool, accountId, input);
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
    await ctx.pool.query('INSERT INTO machine_checkouts (session_id, account_id, kind, price_id, people_included) VALUES ($1, $2, $3, $4, $5)', [
      session.id, accountId, input.kind, offer.priceId, offer.people,
    ]);
    // A deletion asked for while this session was being made did not see its row: closed here instead. One of the two always sees the other.
    const meanwhile = await ctx.pool.query('SELECT 1 FROM accounts WHERE id = $1 AND deletion_requested_at IS NOT NULL', [accountId]);
    if (meanwhile.rowCount) {
      await closeLeavingSession(ctx.pool, () => input.stripe, session.id, timeout);
      return { ok: false, reason: 'deletion_pending' };
    }
    return { ok: true, url: session.url };
  } finally {
    await ctx.pool.query('UPDATE machine_checkout_accounts SET lease = NULL, lease_until = NULL WHERE account_id = $1 AND lease = $2', [accountId, lease]);
  }
}

/** Closes the account's earlier sessions, however old. Null when none of them stands in the way of a new one. */
async function closeEarlierSessions(pool: Pool, accountId: string, input: MachineCheckoutInput): Promise<{ ok: false; reason: string } | null> {
  const sessions = input.stripe.checkout.sessions;
  const timeout = input.stripeTimeoutMs ?? STRIPE_CALL_TIMEOUT_MS;
  if (!sessions.expire) return STRIPE_UNAVAILABLE_RESULT;
  const { rows } = await pool.query<{ session_id: string }>(
    `SELECT c.session_id FROM machine_checkouts c WHERE c.account_id = $1 AND ${IN_THE_WAY} ORDER BY c.created_at`,
    [accountId],
  );

  /** It may have been paid and we can't tell: never a second session on top of that. */
  const uncertain = async (sessionId: string) => {
    await withPlatformOps(pool, (client) => noteOnce(client, accountId, `machine_unclear:${sessionId}`, 'licence.checkout_unclear', { session_id: sessionId }));
    return { ok: false as const, reason: 'payment_uncertain' };
  };

  for (const { session_id: id } of rows) {
    let state = await settleSession(pool, input.stripe, id, timeout);
    if (state === 'unreachable') {
      // Stripe expires only an open session, so an expiry that works proves this one was never paid.
      try {
        await within(timeout, () => sessions.expire!(id, {}, { timeout }));
      } catch (err) {
        reportError(err, { stage: 'billing.machine.close_earlier' });
        // Once it is a case for a person, trying again does not help, and the answer must not suggest it.
        const held = await pool.query("SELECT 1 FROM machine_payment_problems WHERE session_id = $1 AND reason = 'unreadable' AND resolved_at IS NULL", [id]);
        return held.rowCount ? { ok: false, reason: 'payment_held' } : STRIPE_UNAVAILABLE_RESULT;
      }
      await endSession(pool, id, 'expired');
      continue;
    }
    if (state === 'open') {
      try {
        await within(timeout, () => sessions.expire!(id, {}, { timeout }));
        await endSession(pool, id, 'expired');
        continue;
      } catch (err) {
        // Stripe refuses to expire a session that has just been paid: look again.
        reportError(err, { stage: 'billing.machine.close_earlier' });
        state = await settleSession(pool, input.stripe, id, timeout);
        if (state === 'open' || state === 'unreachable') return uncertain(id);
      }
    }
    if (state === 'licensed') return { ok: false, reason: 'licence_bought' };
    // Paid later (a bank payment): the licence comes when the money does.
    if (state === 'pending') return { ok: false, reason: 'payment_pending' };
    if (state === 'unclear') return uncertain(id);
  }
  return null;
}

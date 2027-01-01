/**
 * D#6 (M4): what has become of one stored checkout session. Asked at the payment provider (outside any database transaction), then written down: a paid one becomes a licence, one that ended is marked and
 * never asked about again. Used by a new checkout and by the regular check. A state that can't be learned is never written down as an end.
 */
import { reportError } from '@fx/telemetry';
import type { Pool } from 'pg';
import type Stripe from 'stripe';
import { stripeKeyIsLive, stripeSecretKeyFromEnv } from '../env.js';
import { withPlatformOps } from '../pg.js';
import type { StripeLike } from '../stripeClient.js';
import { fulfilMachineCheckout, lockPayment } from './fulfil.js';

/** `unreachable`: the provider did not answer. `unclear`: it did, and it can't be told whether money moved. */
export type SessionState = 'open' | 'licensed' | 'expired' | 'payment_failed' | 'reversed' | 'pending' | 'unreachable' | 'unclear';

export const STRIPE_CALL_TIMEOUT_MS = 10_000;

export function within<T>(ms: number, call: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('stripe_timeout')), ms);
  });
  return Promise.race([call(), limit]).finally(() => clearTimeout(timer));
}

export const endSession = (pool: Pool, sessionId: string, as: 'expired' | 'payment_failed') =>
  pool.query('UPDATE machine_checkouts SET ended_as = $2 WHERE session_id = $1 AND licence_id IS NULL AND ended_as IS NULL', [sessionId, as]);

/** The sessions that have not ended. The regular check asks about all of them. */
export const NOT_ENDED = 'c.licence_id IS NULL AND c.ended_as IS NULL';

/** The ones that stand in the way of a new one: a person who has dealt with an unreadable session lifts it, but never a payment known to be on its way. */
export const IN_THE_WAY = `${NOT_ENDED} AND (c.payment_pending_at IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM machine_payment_problems p WHERE p.session_id = c.session_id AND p.resolved_at IS NOT NULL))`;

/** How long every read of a session has to fail before it is the operator's case. One server error or time-out is not. */
export const UNREADABLE_AFTER_HOURS = 24;

/** A bank payment is on its way: remembered, so that it blocks whatever is resolved later. */
export const markPending = (pool: Pool, sessionId: string) =>
  pool.query('UPDATE machine_checkouts SET payment_pending_at = now() WHERE session_id = $1 AND payment_pending_at IS NULL', [sessionId]);

/** The state is known again: the run of failures is over, and an `unreadable` case closes itself. */
export async function readAgain(db: Pick<Pool, 'query'>, sessionId: string): Promise<void> {
  await db.query('UPDATE machine_checkouts SET unreadable_since = NULL WHERE session_id = $1 AND unreadable_since IS NOT NULL', [sessionId]);
  await db.query("DELETE FROM machine_payment_problems WHERE session_id = $1 AND reason = 'unreadable'", [sessionId]);
}

/**
 * The read failed. A test-mode session under a live key can't have taken money, so it is over. Any other that has failed every time for `UNREADABLE_AFTER_HOURS` is put before the operator and stays in
 * the way: it can't be told whether it was paid. (A refused key and a rate limit say nothing about the session.)
 */
async function unreadable(pool: Pool, sessionId: string, err: unknown): Promise<SessionState> {
  const { statusCode, code } = (err ?? {}) as { statusCode?: number; code?: string };
  if (code === 'resource_missing' && sessionId.startsWith('cs_test_') && stripeKeyIsLive(stripeSecretKeyFromEnv())) {
    await endSession(pool, sessionId, 'expired');
    return 'expired';
  }
  if (statusCode === undefined || ![401, 403, 429].includes(statusCode)) {
    await pool.query('UPDATE machine_checkouts SET unreadable_since = now() WHERE session_id = $1 AND unreadable_since IS NULL', [sessionId]);
    await pool.query(
      `INSERT INTO machine_payment_problems (session_id, account_id, reason)
         SELECT session_id, account_id, 'unreadable' FROM machine_checkouts WHERE session_id = $1 AND unreadable_since <= now() - make_interval(hours => $2::int) ON CONFLICT DO NOTHING`,
      [sessionId, UNREADABLE_AFTER_HOURS],
    );
  }
  return 'unreachable';
}

type Taken = { cause: 'refund' | 'dispute'; disputes: Array<{ id: string; status: string }> } | null | 'unknown';

/** The money's own state at the provider: a paid session stays "paid" after a full refund or a dispute. An inquiry or a won dispute takes nothing. */
async function moneyTakenBack(stripe: StripeLike, intentId: string, charge: Stripe.Charge | string | null | undefined, timeout: number): Promise<Taken> {
  if (!charge || typeof charge === 'string') return 'unknown';
  if (charge.refunded) return { cause: 'refund', disputes: [] };
  if (!charge.disputed) return null;
  try {
    if (!stripe.disputes) return 'unknown';
    const { data } = await within(timeout, () => stripe.disputes!.list({ payment_intent: intentId, limit: 100 }, { timeout }));
    const disputes = data.filter((d) => d.status !== 'won' && !d.status.startsWith('warning_'));
    return disputes.length ? { cause: 'dispute', disputes } : null;
  } catch (err) {
    reportError(err, { stage: 'billing.machine.settle' });
    return 'unknown';
  }
}

export async function settleSession(pool: Pool, stripe: StripeLike, sessionId: string, timeout = STRIPE_CALL_TIMEOUT_MS): Promise<SessionState> {
  const sessions = stripe.checkout.sessions;
  let session: Stripe.Checkout.Session;
  try {
    if (!sessions.retrieve) return 'unreachable';
    session = await within(timeout, () => sessions.retrieve!(sessionId, { expand: ['payment_intent.latest_charge'] }, { timeout }));
  } catch (err) {
    reportError(err, { stage: 'billing.machine.settle' });
    return unreadable(pool, sessionId, err);
  }
  await readAgain(pool, sessionId);
  if (session.status === 'open') return 'open';
  if (session.status === 'expired') {
    await endSession(pool, sessionId, 'expired');
    return 'expired';
  }
  if (session.status !== 'complete') return 'unclear';
  const intent = typeof session.payment_intent === 'string' ? null : session.payment_intent;
  const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : intent?.id;
  if (session.payment_status !== 'paid') {
    // A bank payment: on its way, unless it has failed (then the intent asks for another means of payment, which this finished session can't give it).
    if (intent?.status !== 'requires_payment_method' && intent?.status !== 'canceled') {
      await markPending(pool, sessionId);
      return 'pending';
    }
    await endSession(pool, sessionId, 'payment_failed');
    return 'payment_failed';
  }
  if (!intentId) return 'unclear';
  const taken = await moneyTakenBack(stripe, intentId, intent?.latest_charge, timeout);
  if (taken === 'unknown') return 'unclear';
  const outcome = await withPlatformOps(pool, async (client) => {
    await lockPayment(client, intentId);
    // Kept as the event would have kept it, so that fulfilling sees it and a later event changes nothing.
    if (taken) {
      await client.query('INSERT INTO machine_payment_reversals (payment_intent_id, cause) VALUES ($1, $2) ON CONFLICT DO NOTHING', [intentId, taken.cause]);
      for (const d of taken.disputes) {
        await client.query('INSERT INTO machine_payment_disputes (dispute_id, payment_intent_id, status) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [d.id, intentId, d.status === 'lost' ? 'lost' : 'open']);
      }
    }
    return fulfilMachineCheckout(client, sessionId, intentId);
  });
  if (outcome === 'made') return 'licensed';
  return outcome === 'reversed' ? 'reversed' : 'unclear';
}

/**
 * D#6 (M4): checkout sessions that had not ended when their account was purged (machine_purged_sessions, written by the purge itself). No licence can come of one; what matters is that money taken on it
 * does not go unnoticed. The payment event and the regular check find it here. A failed payment and an expired session end it without a word.
 */
import { reportError } from '@fx/telemetry';
import type { Pool } from 'pg';
import type Stripe from 'stripe';
import { stripeKeyIsLive, stripeSecretKeyFromEnv } from '../env.js';
import { withPlatformOps } from '../pg.js';
import type { StripeLike } from '../stripeClient.js';
import { KEY_CASE, closeCase, nowKnown, stillUnknown } from './cases.js';
import { lockPayment, recordPayment } from './fulfil.js';
import { STRIPE_CALL_TIMEOUT_MS, within } from './settle.js';

export interface PurgedSession {
  session_id: string;
  account_id: string;
}

export const purgedSession = async (pool: Pool, sessionId: string) =>
  (await pool.query<PurgedSession>('SELECT session_id, account_id FROM machine_purged_sessions WHERE session_id = $1', [sessionId])).rows[0];

/** The session is over: forgotten, along with an `unreadable` case about it. True when there was one. */
export async function forgetPurged(db: Pick<Pool, 'query'>, sessionId: string): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM machine_purged_sessions WHERE session_id = $1', [sessionId]);
  if (rowCount) {
    await closeCase(db, sessionId);
    await closeCase(db, sessionId, 'left_open');
  }
  return !!rowCount;
}

/** Money and no account to give the licence to: kept for a person, and the session is done with. */
export async function paidAfterPurge(pool: Pool, gone: PurgedSession, paymentIntentId: string): Promise<void> {
  await withPlatformOps(pool, async (client) => {
    await lockPayment(client, paymentIntentId);
    await recordPayment(client, { sessionId: gone.session_id, accountId: gone.account_id, paymentIntentId, reason: 'account_closed' });
    await client.query('DELETE FROM machine_purged_sessions WHERE session_id = $1', [gone.session_id]);
  });
}

export async function settlePurged(pool: Pool, stripe: StripeLike, gone: PurgedSession, timeout = STRIPE_CALL_TIMEOUT_MS): Promise<void> {
  const sessions = stripe.checkout.sessions;
  const id = gone.session_id;
  if (!sessions.retrieve) return;
  let session: Stripe.Checkout.Session;
  try {
    session = await within(timeout, () => sessions.retrieve!(id, { expand: ['payment_intent'] }, { timeout }));
  } catch (err) {
    reportError(err, { stage: 'billing.machine.purged' });
    const { statusCode, code } = (err ?? {}) as { statusCode?: number; code?: string };
    if (code === 'resource_missing' && id.startsWith('cs_test_') && stripeKeyIsLive(stripeSecretKeyFromEnv())) {
      await forgetPurged(pool, id);
      return;
    }
    if (statusCode !== 429) await stillUnknown(pool, 'machine_purged_sessions', id, statusCode === 401 || statusCode === 403);
    return;
  }
  await closeCase(pool, KEY_CASE, 'key_refused');
  const intent = typeof session.payment_intent === 'string' ? null : session.payment_intent;
  const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : intent?.id;
  if (session.status === 'expired') {
    await forgetPurged(pool, id);
  } else if (session.status === 'complete' && session.payment_status === 'paid' && intentId) {
    await paidAfterPurge(pool, gone, intentId);
  } else if (session.status === 'complete' && (intent?.status === 'requires_payment_method' || intent?.status === 'canceled')) {
    await forgetPurged(pool, id);
  } else if (session.status === 'open' || (session.status === 'complete' && session.payment_status !== 'paid')) {
    await nowKnown(pool, 'machine_purged_sessions', id);
  } else {
    await stillUnknown(pool, 'machine_purged_sessions', id);
  }
}

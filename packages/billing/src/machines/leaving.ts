/**
 * D#6 (M4): licence checkouts of an account that is to be deleted. A session left open would stay payable after the request, and the purge takes the licence with it. So the open ones are closed at the
 * provider; where that can't be done, the operator gets a case (`left_open`), which is kept past the purge. A payment that still arrives is the case `paid_leaving` (fulfil.ts). Both close by
 * themselves when the deletion is cancelled, and the licence stays with the account.
 */
import { reportError } from '@fx/telemetry';
import type { Pool, PoolClient } from 'pg';
import type { StripeLike } from '../stripeClient.js';
import { closeCase } from './cases.js';
import { NOT_ENDED, STRIPE_CALL_TIMEOUT_MS, endSession, settleSession, within } from './settle.js';

/** Sessions that can't be paid any more, or whose money has been dealt with. */
const DONE: ReadonlySet<string> = new Set(['licensed', 'expired', 'payment_failed', 'reversed']);

/** Only while the account is still leaving and the session has not ended: either may have changed while the provider was asked. */
async function leftOpen(pool: Pool, sessionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO machine_payment_problems AS p (session_id, account_id, reason)
       SELECT c.session_id, c.account_id, 'left_open' FROM machine_checkouts c JOIN accounts a ON a.id = c.account_id
        WHERE c.session_id = $1 AND ${NOT_ENDED} AND a.deletion_requested_at IS NOT NULL
     ON CONFLICT (session_id) DO UPDATE SET reason = 'left_open', created_at = now(), told_at = NULL, resolved_at = NULL, reminded_at = NULL
       WHERE p.reason IN ('unreadable', 'closed', 'read_after_all')`,
    [sessionId],
  );
}

/** Closes one session of a leaving account, or puts it before the operator. The provider is never asked inside a database transaction. */
export async function closeLeavingSession(pool: Pool, stripe: () => StripeLike, sessionId: string, timeout = STRIPE_CALL_TIMEOUT_MS): Promise<void> {
  try {
    const api = stripe();
    let state = await settleSession(pool, api, sessionId, timeout);
    if (state === 'open' || state === 'unreachable') {
      try {
        // Only an open session can be expired, so one that works was never paid.
        await within(timeout, () => api.checkout.sessions.expire!(sessionId, {}, { timeout }));
        await endSession(pool, sessionId, 'expired');
        return;
      } catch (err) {
        // It may have been paid in this very moment: look again.
        reportError(err, { stage: 'billing.machine.leaving' });
        state = await settleSession(pool, api, sessionId, timeout);
      }
    }
    if (DONE.has(state)) return;
  } catch (err) {
    reportError(err, { stage: 'billing.machine.leaving' });
  }
  await leftOpen(pool, sessionId);
}

export async function closeCheckoutsOfLeaving(pool: Pool, stripe: () => StripeLike, accountId: string): Promise<void> {
  const { rows } = await pool.query<{ session_id: string }>(
    `SELECT c.session_id FROM machine_checkouts c WHERE c.account_id = $1 AND ${NOT_ENDED} ORDER BY c.created_at`,
    [accountId],
  );
  for (const { session_id: id } of rows) await closeLeavingSession(pool, stripe, id);
}

/** The deletion was cancelled: there is nothing left for the operator to do about these. */
export async function accountStays(client: PoolClient, accountId: string): Promise<void> {
  const { rows } = await client.query<{ session_id: string; reason: 'left_open' | 'paid_leaving' }>(
    "SELECT session_id, reason FROM machine_payment_problems WHERE account_id = $1 AND reason IN ('left_open', 'paid_leaving')",
    [accountId],
  );
  for (const row of rows) await closeCase(client, row.session_id, row.reason);
}

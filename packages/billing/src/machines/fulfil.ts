/**
 * D#6 (M4): turning a paid licence checkout into a licence. Used by the webhook and by the checkout itself (when an earlier session turns out to have been paid). Internal to @fx/billing: it takes a
 * platform_ops transaction and believes that the caller has seen the session paid at Stripe.
 *
 * One lock per payment intent serialises it with the refund and dispute events, so a payment and its refund told at the same moment, in either order, never leave a licence that is held.
 */
import type { PoolClient } from 'pg';
import { closeCase, readAfterAll } from './cases.js';

export interface MachineCheckoutRow {
  session_id: string;
  account_id: string;
  kind: string;
  price_id: string;
  people_included: number;
  licence_id: string | null;
}
export const MACHINE_CHECKOUT_COLUMNS = 'session_id, account_id, kind, price_id, people_included, licence_id';

export type FulfilOutcome = 'made' | 'reversed' | 'account_closed' | 'gone';

export const lockPayment = (client: PoolClient, paymentIntentId: string) =>
  client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`machine_payment:${paymentIntentId}`]);

/** One audit entry per key: a row in the webhook ledger is the marker. The account reads its audit log. */
export async function noteOnce(client: PoolClient, accountId: string, key: string, action: string, payload: Record<string, unknown>): Promise<void> {
  const { rows } = await client.query(
    `INSERT INTO stripe_webhook_events (stripe_event_id, stripe_event_type, account_id) VALUES ($1, $2, $3)
     ON CONFLICT (stripe_event_id) DO NOTHING RETURNING id`,
    [key, action, accountId],
  );
  if (rows.length > 0) await client.query(`SELECT audit_write_system($1, 'stripe_webhook', $2, $3::jsonb)`, [accountId, action, JSON.stringify(payload)]);
}

/** With a session id: the key of the note that its licence was paid for while the account was to be deleted. */
export const PAID_LEAVING_KEY = 'machine_paid_leaving:';

/** Money that made no licence: the session has ended, and the case is kept (also past the account) until a person has dealt with it. */
async function problem(client: PoolClient, row: MachineCheckoutRow, paymentIntentId: string, reason: 'reversed' | 'account_closed'): Promise<void> {
  await client.query('UPDATE machine_checkouts SET ended_as = $2 WHERE session_id = $1', [row.session_id, reason]);
  await recordPayment(client, { sessionId: row.session_id, accountId: row.account_id, paymentIntentId, reason });
}

export interface PaymentProblem {
  sessionId: string;
  /** Null only where neither the account nor the session is known; then the amount says what was taken. */
  accountId: string | null;
  paymentIntentId: string | null;
  reason: 'reversed' | 'account_closed' | 'unknown_session' | 'paid_leaving' | 'paid_earlier';
  amount?: number | null;
  currency?: string | null;
}

/** A real payment takes the place of an `unreadable` case, also a resolved one, and is told again. Told a second time itself, it changes nothing. */
export async function recordPayment(db: Pick<PoolClient, 'query'>, p: PaymentProblem): Promise<void> {
  await db.query(
    `INSERT INTO machine_payment_problems AS p (session_id, account_id, payment_intent_id, reason, amount, currency) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (session_id) DO UPDATE SET reason = EXCLUDED.reason, payment_intent_id = EXCLUDED.payment_intent_id, created_at = now(), told_at = NULL, resolved_at = NULL, reminded_at = NULL
     WHERE p.reason IN ('unreadable', 'closed', 'read_after_all', 'given_up') OR (EXCLUDED.payment_intent_id IS NOT NULL AND p.payment_intent_id IS DISTINCT FROM EXCLUDED.payment_intent_id)`,
    [p.sessionId, p.accountId, p.paymentIntentId, p.reason, p.amount ?? null, p.currency ?? null],
  );
}

export async function fulfilMachineCheckout(client: PoolClient, sessionId: string, paymentIntentId: string): Promise<FulfilOutcome> {
  await lockPayment(client, paymentIntentId);
  const { rows } = await client.query<MachineCheckoutRow>(`SELECT ${MACHINE_CHECKOUT_COLUMNS} FROM machine_checkouts WHERE session_id = $1`, [sessionId]);
  const row = rows[0];
  if (!row) return 'gone';
  if (row.licence_id) return 'made';
  // FOR SHARE: a deletion request or its cancel happens before this or after it, never in between.
  const account = await client.query<{ leaving: boolean }>('SELECT deletion_requested_at IS NOT NULL AS leaving FROM accounts WHERE id = $1 AND deleted_at IS NULL FOR SHARE', [row.account_id]);
  if (account.rows.length === 0) {
    // Money and no account to give the licence to: noted for a person, once.
    await noteOnce(client, row.account_id, `machine_unfulfilled:${sessionId}`, 'licence.payment_unfulfilled', { session_id: sessionId, reason: 'the account is closed', resolution: 'manual_refund_needed' });
    await problem(client, row, paymentIntentId, 'account_closed');
    return 'account_closed';
  }
  const reversed = await client.query('SELECT 1 FROM machine_payment_reversals WHERE payment_intent_id = $1', [paymentIntentId]);
  if (reversed.rows.length > 0) {
    await client.query('UPDATE machine_checkouts SET payment_intent_id = $2 WHERE session_id = $1', [sessionId, paymentIntentId]);
    await noteOnce(client, row.account_id, `machine_reversed:${sessionId}`, 'licence.not_made_reversed', { session_id: sessionId });
    await problem(client, row, paymentIntentId, 'reversed');
    return 'reversed';
  }
  const granted = await client.query<{ id: string }>(
    "SELECT machine_licence_grant($1, $2, $3, 1, 'checkout', $4, NULL, 'checkout', 'the payment arrived') AS id",
    [row.account_id, row.kind, row.people_included, sessionId],
  );
  await client.query('UPDATE machine_checkouts SET payment_intent_id = $2, licence_id = $3, ended_as = NULL WHERE session_id = $1', [sessionId, paymentIntentId, granted.rows[0]!.id]);
  await readAfterAll(client, sessionId);
  await closeCase(client, sessionId);
  await closeCase(client, sessionId, 'left_open');
  // The licence is given: a cancelled deletion keeps it. If the deletion goes on, the purge takes it, so the operator is told of the money now.
  if (account.rows[0]!.leaving) {
    // Kept so that a later deletion request, after a cancel, raises the case again (leaving.ts).
    await noteOnce(client, row.account_id, `${PAID_LEAVING_KEY}${sessionId}`, 'licence.paid_while_leaving', { session_id: sessionId });
    await recordPayment(client, { sessionId, accountId: row.account_id, paymentIntentId, reason: 'paid_leaving' });
  }
  return 'made';
}

/**
 * D#6 (M4): the regular check of licence checkouts, run by the reconcile tick. First every session that has not ended is asked about, so a payment whose event never arrived still becomes a licence. Then
 * the operator is told of each case, and again every day until somebody has resolved it. Without an alert sink the rows stay untold, to be sent once one is set up. The notice holds ids and nothing else.
 */
import { reportError } from '@fx/telemetry';
import type { Pool } from 'pg';
import type { StripeLike } from '../stripeClient.js';
import { KEY_CASE, giveUpOnPurged } from './cases.js';
import { closeLeavingSession } from './leaving.js';
import { settlePurged, type PurgedSession } from './purged.js';
import { NOT_ENDED, settleSession } from './settle.js';

const PER_RUN = 20;
const STILL_UNKNOWN = 'A case you resolved about a licence checkout is unchanged: its state still cannot be told. Your resolution stands; these reminders end 180 days after you resolved it';

const NO_LICENCE = 'A licence payment made no licence: ';
const REASON = {
  reversed: `${NO_LICENCE}the payment had already been refunded or disputed`,
  account_closed: `${NO_LICENCE}the account is closed`,
  unknown_session: `${NO_LICENCE}the checkout session is not one we have a record of`,
  unreadable: 'The state of a licence checkout cannot be told, and the account cannot buy another until it is known or the case is resolved (a bank payment known to be on its way keeps that so even then)',
  // The same case for a purged account, which has nothing to buy.
  purged_unreadable: 'The state of a checkout of a purged account cannot be told; it is asked about again for up to 180 days after the purge',
  key_refused: 'Stripe has refused the key for a day, so licence checkouts cannot be followed up',
  closed: 'A licence checkout case closed by itself, there is nothing to do about it',
  given_up: 'A checkout of a purged account could not be settled in 180 days and is no longer asked about: this is the last word on it, check it at Stripe',
  read_after_all: 'A licence checkout you had resolved can be read after all, and it is paid or its payment is on its way: check that the account has not paid twice',
  left_open: 'A licence checkout of an account that is to be deleted could not be closed: it may still be paid, or its payment is on its way. Check it at Stripe and close or refund it',
  paid_leaving: 'A licence was paid for on an account that is to be deleted, and the licence goes with the account: refund the payment unless the deletion is cancelled',
  paid_earlier: 'Look at this: a licence on an account that is to be deleted was paid for while an earlier deletion request was pending, and may have been used since: do not refund it without looking',
} as const;

export interface MachineCheckInput {
  pool: Pool;
  stripe: StripeLike;
  /** Sends one line to the operator; null while that is not set up. */
  tell: ((text: string) => Promise<void>) | null;
  msLeft: () => number;
}

/** True when everything due was looked at. */
export async function checkMachineCheckouts({ pool, stripe, tell, msLeft }: MachineCheckInput): Promise<boolean> {
  // Sessions of the last ten minutes are left to the webhook.
  const { rows } = await pool.query<{ session_id: string; leaving: boolean }>(
    `SELECT c.session_id, EXISTS (SELECT 1 FROM accounts a WHERE a.id = c.account_id AND a.deletion_requested_at IS NOT NULL) AS leaving
       FROM machine_checkouts c WHERE ${NOT_ENDED} AND c.created_at < now() - interval '10 minutes'
      ORDER BY c.checked_at NULLS FIRST, c.created_at LIMIT ${PER_RUN}`,
  );
  for (const { session_id: id, leaving } of rows) {
    if (msLeft() <= 0) return false;
    try {
      await pool.query('UPDATE machine_checkouts SET checked_at = now() WHERE session_id = $1', [id]);
      // Of an account that is to be deleted, an open session is closed, also where that failed when the deletion was asked for.
      if (leaving) await closeLeavingSession(pool, () => stripe, id);
      else await settleSession(pool, stripe, id);
    } catch (err) {
      // One session's trouble must not keep the others, or the notices below, waiting.
      reportError(err, { stage: 'billing.machine.check' });
    }
  }
  // The sessions left behind by purged accounts: only whether money was taken on one.
  const { rows: gone } = await pool.query<PurgedSession>(
    `SELECT session_id, account_id FROM machine_purged_sessions ORDER BY checked_at NULLS FIRST, purged_at LIMIT ${PER_RUN}`,
  );
  for (const row of gone) {
    if (msLeft() <= 0) return false;
    try {
      await pool.query('UPDATE machine_purged_sessions SET checked_at = now() WHERE session_id = $1', [row.session_id]);
      await settlePurged(pool, stripe, row);
      await giveUpOnPurged(pool, row.session_id);
    } catch (err) {
      reportError(err, { stage: 'billing.machine.check' });
    }
  }
  if (tell) {
    // Untold cases first; then every case nobody has resolved that was last told a day ago.
    const untold = await pool.query<{ session_id: string; account_id: string | null; payment_intent_id: string | null; amount: string | null; currency: string | null; reason: Exclude<keyof typeof REASON, 'purged_unreadable'>; again: boolean; reminder: boolean; purged: boolean }>(
      `SELECT session_id, account_id, payment_intent_id, amount, currency, reason, resolved_at IS NOT NULL AS again, told_at IS NOT NULL AS reminder,
              EXISTS (SELECT 1 FROM machine_purged_sessions s WHERE s.session_id = p.session_id) AS purged FROM machine_payment_problems p
        WHERE (told_at IS NULL AND (resolved_at IS NULL OR reminded_at > resolved_at)) OR (resolved_at IS NULL AND told_at <= now() - interval '24 hours')
        ORDER BY told_at NULLS FIRST, created_at LIMIT ${PER_RUN}`,
    );
    for (const p of untold.rows) {
      if (msLeft() <= 0) return false;
      // The amount is in the currency's smallest unit, as the provider gives it.
      // The key's case is about no account and no session.
      const about = p.session_id === KEY_CASE ? ['The Stripe key'] : [p.account_id ? `Account ${p.account_id}` : 'No account', `checkout session ${p.session_id}`, p.payment_intent_id && `payment ${p.payment_intent_id}`, p.amount && `amount ${p.amount} ${p.currency}`];
      const text = p.reason !== 'unreadable' ? REASON[p.reason] : p.again ? STILL_UNKNOWN : REASON[p.purged ? 'purged_unreadable' : 'unreadable'];
      await tell([p.reminder && 'Still unresolved.', `${text}.`, `${about.filter(Boolean).join(', ')}.`].filter(Boolean).join(' '));
      // Only the row as it was sent: one that has been replaced meanwhile (a payment arrived) is still to be told.
      const sent = 'WHERE session_id = $1 AND reason = $2 AND payment_intent_id IS NOT DISTINCT FROM $3';
      const values = [p.session_id, p.reason, p.payment_intent_id];
      if (['closed', 'read_after_all', 'given_up'].includes(p.reason)) await pool.query(`DELETE FROM machine_payment_problems ${sent}`, values);
      else await pool.query(`UPDATE machine_payment_problems SET told_at = now() ${sent}`, values);
    }
  }
  return rows.length < PER_RUN && gone.length < PER_RUN;
}

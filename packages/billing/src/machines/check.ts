/**
 * D#6 (M4): the regular check of licence checkouts, run by the reconcile tick. First every session that has not ended is asked about, so a payment whose event never arrived still becomes a licence. Then
 * the operator is told, once, of each payment that made none. Without an alert sink the rows stay untold, to be sent once one is set up. The notice holds ids and nothing else.
 */
import { reportError } from '@fx/telemetry';
import type { Pool } from 'pg';
import type { StripeLike } from '../stripeClient.js';
import { NOT_ENDED, settleSession } from './settle.js';

const PER_RUN = 20;

const NO_LICENCE = 'A licence payment made no licence: ';
const REASON = {
  reversed: `${NO_LICENCE}the payment had already been refunded or disputed`,
  account_closed: `${NO_LICENCE}the account is closed`,
  unreadable: 'Stripe does not tell the state of a licence checkout, and the account cannot buy until the case is resolved',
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
  const { rows } = await pool.query<{ session_id: string }>(
    `SELECT c.session_id FROM machine_checkouts c WHERE ${NOT_ENDED} AND c.created_at < now() - interval '10 minutes'
      ORDER BY c.checked_at NULLS FIRST, c.created_at LIMIT ${PER_RUN}`,
  );
  for (const { session_id: id } of rows) {
    if (msLeft() <= 0) return false;
    try {
      await pool.query('UPDATE machine_checkouts SET checked_at = now() WHERE session_id = $1', [id]);
      await settleSession(pool, stripe, id);
    } catch (err) {
      // One session's trouble must not keep the others, or the notices below, waiting.
      reportError(err, { stage: 'billing.machine.check' });
    }
  }
  if (tell) {
    const untold = await pool.query<{ session_id: string; account_id: string; payment_intent_id: string | null; reason: keyof typeof REASON }>(
      `SELECT session_id, account_id, payment_intent_id, reason FROM machine_payment_problems WHERE told_at IS NULL AND resolved_at IS NULL ORDER BY created_at LIMIT ${PER_RUN}`,
    );
    for (const p of untold.rows) {
      if (msLeft() <= 0) return false;
      await tell(`${REASON[p.reason]}. Account ${p.account_id}, checkout session ${p.session_id}${p.payment_intent_id ? `, payment ${p.payment_intent_id}` : ''}.`);
      await pool.query('UPDATE machine_payment_problems SET told_at = now() WHERE session_id = $1', [p.session_id]);
    }
  }
  return rows.length < PER_RUN;
}

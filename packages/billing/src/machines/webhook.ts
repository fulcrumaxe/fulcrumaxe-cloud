/**
 * D#6 (M4): the machine licence part of the Stripe webhook. webhook.ts calls it before the other handlers; it answers null for any event that is not about a licence purchase, and for a refund or
 * dispute of a payment it does not know (after keeping the mark, since the payment event may still be on its way). A licence purchase is known by our own machine_checkouts row, never by metadata.
 * It never writes an `accounts` column.
 *
 * A full refund, an opened dispute or a lost one takes the licence back, which only stops new servers. A partial refund and a won dispute write an audit entry and change nothing: after a won dispute a
 * person gives the licence again (the operator script's `regrant`), which the database refuses while another dispute of that purchase is open.
 */
import { reportError } from '@fx/telemetry';
import type { PoolClient } from 'pg';
import type Stripe from 'stripe';
import { withPlatformOps } from '../pg.js';
import type { StripeWebhookDeps, WebhookResponse } from '../webhook.js';
import { MACHINE_CHECKOUT_COLUMNS, fulfilMachineCheckout, lockPayment, noteOnce, type MachineCheckoutRow } from './fulfil.js';

type LineItemsStripe = { checkout: { sessions: Pick<Stripe.Checkout.SessionsResource, 'listLineItems'> } };

const respond = (status: number, body: Record<string, unknown>): WebhookResponse => ({ status, body });
const handled = (reason?: string) => respond(200, { received: true, handled: true, ...(reason ? { reason } : {}) });
const unhandled = (reason: string) => respond(200, { received: true, handled: false, reason });
const idOf = (v: string | { id: string } | null | undefined): string | null => (typeof v === 'string' ? v || null : (v?.id ?? null));

export async function handleMachineLicenceEvent(event: Stripe.Event, deps: StripeWebhookDeps): Promise<WebhookResponse | null> {
  // A wrong-mode event is answered by the hosted path, before any query.
  if (event.livemode !== deps.livemode) return null;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return paid(event.data.object as Stripe.Checkout.Session, deps);
    case 'charge.refunded': {
      const charge = event.data.object as Stripe.Charge;
      const intent = idOf(charge.payment_intent);
      if (!intent) return null;
      return charge.refunded === true ? takeBack(deps, intent, 'refund') : note(deps, intent, `machine_partial:${event.id}`, 'licence.partly_refunded');
    }
    case 'charge.dispute.created':
    case 'charge.dispute.closed': {
      const dispute = event.data.object as Stripe.Dispute;
      const intent = idOf(dispute.payment_intent);
      if (!intent || typeof dispute.id !== 'string') return null;
      if (event.type === 'charge.dispute.created') return takeBack(deps, intent, 'dispute', { id: dispute.id, status: 'open' });
      // `warning_closed`: an inquiry that ended without the money being taken.
      if (dispute.status !== 'won' && dispute.status !== 'warning_closed') return takeBack(deps, intent, 'dispute', { id: dispute.id, status: 'lost' });
      await deps.platformOpsPool.query(UPSERT_DISPUTE, [dispute.id, intent, 'won']);
      return note(deps, intent, `machine_dispute_won:${dispute.id}`, 'licence.dispute_won');
    }
    default:
      return null;
  }
}

async function paid(session: Stripe.Checkout.Session, deps: StripeWebhookDeps): Promise<WebhookResponse | null> {
  if (typeof session?.id !== 'string') return null;
  const { rows } = await deps.platformOpsPool.query<MachineCheckoutRow>(`SELECT ${MACHINE_CHECKOUT_COLUMNS} FROM machine_checkouts WHERE session_id = $1`, [session.id]);
  const row = rows[0];
  if (!row) return null; // not a licence purchase
  if (session.payment_status !== 'paid') return unhandled('payment_not_confirmed');
  if (session.client_reference_id !== row.account_id) return unhandled('account_mismatch');
  const intent = idOf(session.payment_intent);
  if (!intent) return unhandled('no_payment_intent');
  let sold: Stripe.LineItem[];
  try {
    sold = (await (deps.stripe as unknown as LineItemsStripe).checkout.sessions.listLineItems(session.id, { limit: 2 })).data;
  } catch (err) {
    reportError(err, { stage: 'billing.machine.line_items', route: '/api/stripe/webhook' });
    return respond(503, { error: 'stripe_unavailable' });
  }
  // The price that was offered when our server made this session.
  if (sold.length !== 1 || sold[0]!.price?.id !== row.price_id || sold[0]!.quantity !== 1) {
    console.error(`machine_unknown_price ${sold[0]?.price?.id ?? 'none'}`);
    return respond(500, { error: 'unknown_price' });
  }
  const outcome = await withPlatformOps(deps.platformOpsPool, (client) => fulfilMachineCheckout(client, session.id, intent));
  return outcome === 'made' ? handled() : unhandled(outcome);
}

const byIntent = async (client: PoolClient, intent: string) =>
  (await client.query<MachineCheckoutRow>(`SELECT ${MACHINE_CHECKOUT_COLUMNS} FROM machine_checkouts WHERE payment_intent_id = $1`, [intent])).rows[0];

const REVERSAL_REASON = { refund: 'the payment was refunded', dispute: 'the payment was disputed' } as const;

const UPSERT_DISPUTE = `INSERT INTO machine_payment_disputes (dispute_id, payment_intent_id, status) VALUES ($1, $2, $3)
  ON CONFLICT (dispute_id) DO UPDATE SET status = EXCLUDED.status`;

/** A dispute is counted once by its own id: a "created" event told again, also after the licence was given again, takes nothing back. */
async function takeBack(deps: StripeWebhookDeps, intent: string, cause: 'refund' | 'dispute', dispute?: { id: string; status: 'open' | 'lost' }): Promise<WebhookResponse | null> {
  const ours = await withPlatformOps(deps.platformOpsPool, async (client) => {
    await lockPayment(client, intent);
    if (dispute?.status === 'open') {
      const { rowCount } = await client.query('INSERT INTO machine_payment_disputes (dispute_id, payment_intent_id, status) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [dispute.id, intent, 'open']);
      if (!rowCount) return !!(await byIntent(client, intent));
    } else if (dispute) {
      await client.query(UPSERT_DISPUTE, [dispute.id, intent, dispute.status]);
    }
    await client.query('INSERT INTO machine_payment_reversals (payment_intent_id, cause) VALUES ($1, $2) ON CONFLICT DO NOTHING', [intent, cause]);
    const row = await byIntent(client, intent);
    if (!row) return false;
    // With it, the function takes back a licence given in its place after an earlier dispute.
    if (row.licence_id) await client.query("SELECT machine_licence_revoke($1, $2, 'checkout', $3)", [row.licence_id, cause, REVERSAL_REASON[cause]]);
    return true;
  });
  return ours ? handled() : null;
}

async function note(deps: StripeWebhookDeps, intent: string, key: string, action: string): Promise<WebhookResponse | null> {
  const ours = await withPlatformOps(deps.platformOpsPool, async (client) => {
    const row = await byIntent(client, intent);
    if (row?.licence_id) await noteOnce(client, row.account_id, key, action, { licence_id: row.licence_id });
    return !!row;
  });
  return ours ? handled() : null;
}

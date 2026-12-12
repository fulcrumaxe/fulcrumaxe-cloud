import type { PoolClient } from 'pg';
import { countLiveEnginesInTx } from './liveEngines.js';

/**
 * D#845 ON-22c: what the Budget & billing Engine row shows, read from the account's synced rows and the engines live now. No provider call: only the signed webhook writes these columns, so a
 * change shows here once the provider confirms it. Everything is derived on every read; the grace period is judged by the database clock, as in engineCoverage.ts.
 *
 *   none        no engines paid for, and nothing wrong with the subscription (never bought, or a hosted plan without engines): "Choose plan" buys them.
 *   active      engines paid for and the subscription is paying.
 *   past_due    payment failed and the seven day grace has not run out.
 *   not_paying  unpaid, incomplete or paused, or the stored ids are missing: nothing can change until it is paid.
 *   ended       cancelled, or the grace ran out. The paid quantity survives a cancellation and is not shown as paid.
 */
export type EngineBillingState = 'none' | 'active' | 'past_due' | 'not_paying' | 'ended';
export interface EngineBilling {
  paid_quantity: number;
  live_count: number;
  state: EngineBillingState;
  ended_at: string | null;
  as_of: string | null;
  /** FU-187: the paid engines are fewer than the engines running (derived on every read), and when the sync first recorded it (`engine_quantity_below_live_at`); null when it has not recorded one. */
  over_paid: boolean;
  over_paid_since: string | null;
}

/** The most engines one account may hold (the billing service's own limit). */
export const ENGINE_BILLING_MAX = 100;

interface Row {
  engine_quantity: number | null;
  status: string | null;
  has_ids: boolean;
  ended_at: Date | null;
  grace_over: boolean;
  has_past_due_since: boolean;
  synced_at: Date | null;
  below_live_at: Date | null;
}

export function engineBillingState(r: { quantity: number; status: string | null; hasIds: boolean; endedAt: boolean; graceOver: boolean; hasPastDueSince: boolean }): EngineBillingState {
  if (r.endedAt || r.graceOver || r.status === 'canceled' || r.status === 'incomplete_expired') return 'ended';
  if (r.status === 'unpaid' || r.status === 'incomplete' || r.status === 'paused') return 'not_paying';
  if ((r.status === 'active' || r.status === 'trialing') && !r.hasIds) return 'not_paying';
  if (r.status === 'past_due') return r.hasPastDueSince ? 'past_due' : 'not_paying';
  return r.quantity > 0 && (r.status === 'active' || r.status === 'trialing') ? 'active' : 'none';
}

/** Inside the caller's tenant transaction, the account named on the query on top of row security. Null when the account is gone. */
export async function readEngineBilling(client: PoolClient, accountId: string): Promise<EngineBilling | null> {
  const { rows } = await client.query<Row>(
    `SELECT engine_quantity, stripe_subscription_status AS status,
            (stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL) AS has_ids,
            subscription_ended_at AS ended_at,
            (past_due_since IS NOT NULL AND NOT (past_due_since > now() - interval '7 days')) AS grace_over,
            (past_due_since IS NOT NULL) AS has_past_due_since,
            stripe_synced_at AS synced_at,
            engine_quantity_below_live_at AS below_live_at
       FROM accounts WHERE id = $1 AND deleted_at IS NULL`,
    [accountId],
  );
  const a = rows[0];
  if (!a) return null;
  const quantity = Number.isInteger(a.engine_quantity) && (a.engine_quantity ?? 0) > 0 ? (a.engine_quantity as number) : 0;
  const state = engineBillingState({ quantity, status: a.status, hasIds: a.has_ids, endedAt: a.ended_at !== null, graceOver: a.grace_over, hasPastDueSince: a.has_past_due_since });
  const paid = state === 'ended' ? 0 : quantity;
  const live = await countLiveEnginesInTx(client, accountId);
  // FU-187: engines running that the subscription no longer pays for. Derived from the two counts, so it clears the moment an engine stops or a unit is added, with no stamp to go stale. An ended or never-bought plan has its own state and is not this.
  const overPaid = paid > 0 && live > paid;
  return {
    // An ended plan's quantity survives cancellation and is not shown as paid.
    paid_quantity: paid,
    live_count: live,
    over_paid: overPaid,
    over_paid_since: overPaid && a.below_live_at ? a.below_live_at.toISOString() : null,
    state,
    ended_at: a.ended_at ? a.ended_at.toISOString() : null,
    as_of: a.synced_at ? a.synced_at.toISOString() : null,
  };
}

/**
 * FU-571 (owner ruling 12-12): the account row the custom-app limits read, in the caller's tenant transaction. `engine_plan_paid` is derived on every read from the synced rows (the billing
 * sync writes them alone): an engine quantity above 0 and a subscription that is paying (`active` or `trialing`, or `past_due` inside its 7-day grace; the same states `hosted_plan_paid` counts). The grace SQL below
 * is the same expression as in `readEngineBilling` above: change one, change both (the worker pg truth table covers the window). A missing
 * row, a never-synced account (quantity 0), an ended or not-paying subscription reads false. Every caller of `customAppLimitFor` / `appBackendLimitFor` reads the account through here,
 * so install, publish and backend start cannot disagree.
 */
export interface AppLimitAccountRow {
  plan: string;
  hosted_plan_paid: boolean | null;
  engine_plan_paid: boolean;
}

export async function readAppLimitAccount(client: Pick<PoolClient, 'query'>, accountId: string): Promise<AppLimitAccountRow | undefined> {
  const { rows } = await client.query<Row & { plan: string; hosted_plan_paid: boolean | null }>(
    `SELECT plan, hosted_plan_paid, engine_quantity, stripe_subscription_status AS status,
            (stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL) AS has_ids,
            subscription_ended_at AS ended_at,
            (past_due_since IS NOT NULL AND NOT (past_due_since > now() - interval '7 days')) AS grace_over,
            (past_due_since IS NOT NULL) AS has_past_due_since
       FROM accounts WHERE id = $1 AND deleted_at IS NULL`,
    [accountId],
  );
  const a = rows[0];
  if (!a) return undefined;
  const quantity = Number.isInteger(a.engine_quantity) && (a.engine_quantity ?? 0) > 0 ? (a.engine_quantity as number) : 0;
  const state = engineBillingState({ quantity, status: a.status, hasIds: a.has_ids, endedAt: a.ended_at !== null, graceOver: a.grace_over, hasPastDueSince: a.has_past_due_since });
  return { plan: a.plan, hosted_plan_paid: a.hosted_plan_paid, engine_plan_paid: quantity > 0 && (state === 'active' || state === 'past_due') };
}

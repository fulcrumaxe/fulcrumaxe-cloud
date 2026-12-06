import type { PoolClient } from 'pg';
import { reportError } from '@fx/telemetry';
import { withPlatformOps } from './pg.js';
import type { BillingCtx } from './types.js';

/** PH-4.10p (PH-4.8-F2, CWE-778): the money moves a member starts. Allow-listed in `audit_write_account_action` by migration 1149. */
export type BillingMoveAction =
  | 'billing.engine_quantity_requested'
  | 'billing.plan_item_requested'
  | 'billing.checkout_session_created'
  | 'billing.portal_opened';

export type AccountAction =
  | 'account.paused'
  | 'account.resumed'
  | 'account.budgets_changed'
  | 'account.share_public_figures_changed'
  | 'account.delete_requested'
  | 'account.delete_cancelled'
  | BillingMoveAction;

/**
 * The one way billing records an account action. Internal: deliberately not
 * exported from the package barrel.
 *
 * Calls the platform_ops-only `audit_write_account_action` function (migration
 * 0654) on the CALLER'S client, so it must run inside the same
 * `withPlatformOps` transaction as the write it records, after that write. If
 * the function raises (not an owner/admin of the account, bad action, oversize
 * payload), the error propagates out of the transaction and the write rolls
 * back with it -- there is no swallow-and-continue path.
 *
 * The function stamps the actor from `userId`, so the recorded actor is
 * always the acting member, never a value from `payload`.
 */
export async function recordAccountAction(
  client: PoolClient,
  params: { accountId: string; userId: string; action: AccountAction; payload: Record<string, unknown> },
): Promise<void> {
  await client.query('SELECT audit_write_account_action($1, $2, $3, $4::jsonb)', [
    params.accountId,
    params.userId,
    params.action,
    JSON.stringify(params.payload),
  ]);
}

/**
 * PH-4.10p: records a money move the provider has ALREADY answered (a charge, a credit, a session), in a transaction of its own after the provider call, never inside one. The provider's
 * answer is not undone by a failed audit write: the failure is reported (a fixed stage, no payload) and the caller's result stands. Nothing but the session id (never a url, a key or a
 * customer id) belongs in `payload` as a Stripe value.
 */
export async function recordBillingMove(ctx: BillingCtx, accountId: string, action: BillingMoveAction, payload: Record<string, unknown>): Promise<void> {
  try {
    await withPlatformOps(ctx.pool, (client) => recordAccountAction(client, { accountId, userId: ctx.principal.userId, action, payload }));
  } catch (err) {
    reportError(err, { stage: 'billing.audit_move' });
  }
}

import { reportError } from '@fx/telemetry';
import type { PoolClient } from 'pg';
import { withPlatformOps } from './pg.js';
import { recordAccountAction } from './audit.js';
import { accountStays, askAgain, closeCheckoutsOfLeaving } from './machines/leaving.js';
import { STRIPE_UNAVAILABLE_RESULT, type StripeLike } from './stripeClient.js';
import type { BillingCtx } from './types.js';

/**
 * PH-3.13 H6c (D#454 item 6): an owner's request to delete the account, and its cancel.
 *
 * The grace window is one named constant: the Q8 default of the plan (14 days). The request stamps the window, pauses the account,
 * and (Q9 default) sets the Stripe subscription to end with its paid period; the cancel undoes exactly those three things. Nothing is
 * deleted here: the purge at the end of the window is a later change.
 */
export const DELETION_GRACE_DAYS = 14;

/** What is typed when an account has no owner with a name to type. */
export const CONFIRM_FALLBACK = 'delete my account';

/** The text an owner types back: the first owner's GitHub login, else their name, else the fallback. The same text is shown to members and compared by the server. */
export const ACCOUNT_CONFIRM_NAME_SQL = `
  COALESCE((SELECT COALESCE(NULLIF(u.github_login, ''), NULLIF(u.name, '')) FROM account_members m JOIN users u ON u.id = m.user_id
             WHERE m.account_id = $1 AND m.role = 'owner' AND COALESCE(NULLIF(u.github_login, ''), NULLIF(u.name, '')) IS NOT NULL
             ORDER BY m.created_at, u.id LIMIT 1), '${CONFIRM_FALLBACK}')`;

export type SubscriptionOutcome = 'none' | 'ends_with_period' | 'already_ending' | 'ended';
export type DeletionResult =
  | { ok: true; dueAt: Date; subscription: SubscriptionOutcome; stillPaused?: boolean }
  | { ok: false; reason: 'account_not_found' | 'not_owner' | 'confirmation_mismatch' | 'deletion_pending' | 'no_deletion_pending' | 'deletion_changed' | 'stripe_unavailable' | 'stripe_unconfirmed' | 'public_servers_exist' };

const NOT_LIVE: ReadonlySet<string> = new Set(['canceled', 'incomplete_expired']);

interface Row {
  confirm_name: string;
  requested: Date | null;
  due: Date | null;
  sub_id: string | null;
  sub_status: string | null;
  cancel_at_period_end: boolean;
  cancel_set: boolean;
  role: string | null;
}

async function read(client: PoolClient, accountId: string, userId: string, lock: boolean): Promise<Row | null> {
  const { rows } = await client.query<Row>(
    `SELECT (${ACCOUNT_CONFIRM_NAME_SQL}) AS confirm_name, a.deletion_requested_at AS requested, a.deletion_due_at AS due,
            a.stripe_subscription_id AS sub_id, a.stripe_subscription_status AS sub_status,
            COALESCE(a.stripe_cancel_at_period_end, false) AS cancel_at_period_end, a.deletion_sub_cancel_set AS cancel_set,
            (SELECT m.role FROM account_members m WHERE m.account_id = a.id AND m.user_id = $2) AS role
       FROM accounts a WHERE a.id = $1 AND a.deleted_at IS NULL ${lock ? 'FOR UPDATE OF a' : ''}`,
    [accountId, userId],
  );
  return rows[0] ?? null;
}

const liveSub = (r: Row): string | null => (r.sub_id !== null && !NOT_LIVE.has(r.sub_status ?? '') ? r.sub_id : null);

/**
 * Request, with the intent written BEFORE Stripe is touched (a lost or 5xx answer leaves the request open, see step 4):
 *   1. read and check without writing (owner, no open request, the typed text); read the subscription's LIVE state from Stripe (never the
 *      mirror, which a webhook can change at any moment) to learn whether it is already set to end;
 *   2. one transaction, under a lock on the account: check again, stamp the request (`deletion_requested_at`, `deletion_due_at`,
 *      `deletion_sub_cancel_set` = true only when a live subscription was not already ending), pause the account with the request's instant,
 *      and write the audit row. Nothing at Stripe has changed yet;
 *   3. set the subscription to end with its period, with a key made from the account and the request's own stamp (the same key on every
 *      attempt of this request, never a new one);
 *   4. if step 3 is DEFINITELY refused (a 4xx) the stamp is rolled back in a second transaction (stamps cleared, the pause lifted if the request made it, an
 *      `account.delete_cancelled` row naming billing as the reason), so the person sees an error, nothing is left open, and a retry starts
 *      clean. On any other failure (network, timeout, 5xx: Stripe may have applied it) the request stays open and the answer is
 *      `stripe_unconfirmed`. Should the process die between 2 and 4 the request stays open with the flag set: a cancel then writes "do not end" (harmless
 *      when it was never set) and clears it, so a cancelled request can never leave a subscription ending. Whatever a webhook does to the
 *      mirror in between is never read for the decision.
 * A second request while one is open is refused (`deletion_pending`) and touches nothing.
 */
export async function requestAccountDeletion(
  ctx: BillingCtx,
  input: { accountId: string; confirm: string; stripe: () => StripeLike },
): Promise<DeletionResult> {
  const { accountId } = input;
  const userId = ctx.principal.userId;
  const first = await withPlatformOps(ctx.pool, (c) => read(c, accountId, userId, false));
  if (!first || first.role === null) return { ok: false, reason: 'account_not_found' };
  if (first.role !== 'owner') return { ok: false, reason: 'not_owner' };
  if (first.requested !== null) return { ok: false, reason: 'deletion_pending' };
  if (input.confirm.trim().toLowerCase() !== first.confirm_name.toLowerCase()) return { ok: false, reason: 'confirmation_mismatch' };

  const mirrorSub = liveSub(first);
  let subId: string | null = null;
  let alreadyEnding = false;
  if (mirrorSub !== null) {
    try {
      const live = await input.stripe().subscriptions.retrieve(mirrorSub);
      if (!NOT_LIVE.has(live.status)) {
        subId = mirrorSub;
        alreadyEnding = live.cancel_at_period_end === true;
      }
    } catch (err) {
      reportError(err, { stage: 'billing.account_delete_read' });
      return STRIPE_UNAVAILABLE_RESULT;
    }
  }
  const setHere = subId !== null && !alreadyEnding;
  const subscription: SubscriptionOutcome = subId === null ? 'none' : setHere ? 'ends_with_period' : 'already_ending';

  const stamped = await withPlatformOps(ctx.pool, async (client): Promise<DeletionResult | { ok: 'stamped'; requested: Date; due: Date }> => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`account-delete:${accountId}`]);
    const row = await read(client, accountId, userId, true);
    if (!row || row.role === null) return { ok: false, reason: 'account_not_found' };
    if (row.role !== 'owner') return { ok: false, reason: 'not_owner' };
    if (row.requested !== null) return { ok: false, reason: 'deletion_pending' };
    if (liveSub(row) !== mirrorSub) return { ok: false, reason: 'stripe_unavailable' };
    // D#6: asked under the lock a create takes before it writes a server with a public address, so one that is under way is either seen here or sees this request.
    const publicServers = await client.query("SELECT 1 FROM managed_servers WHERE account_id = $1 AND net_domain IS NOT NULL AND status <> 'deleted' LIMIT 1", [accountId]);
    if (publicServers.rowCount) return { ok: false, reason: 'public_servers_exist' };
    const r = await client.query<{ requested: Date; due: Date }>(
      `UPDATE accounts SET deletion_requested_at = t.ts, deletion_due_at = t.ts + make_interval(days => $2),
                           deletion_sub_cancel_set = $3, updated_at = now()
         FROM (SELECT clock_timestamp() AS ts) t
        WHERE id = $1 RETURNING deletion_requested_at AS requested, deletion_due_at AS due`,
      [accountId, DELETION_GRACE_DAYS, setHere],
    );
    // The pause carries the request's own instant (copied inside the database, microseconds and all), so a cancel can tell it from a pause the owner chose earlier (which is left as it was).
    await client.query('UPDATE accounts SET owner_paused_at = deletion_requested_at WHERE id = $1 AND owner_paused_at IS NULL', [accountId]);
    // A licence paid for during an earlier, cancelled request is money to settle again.
    await askAgain(client, accountId);
    await recordAccountAction(client, {
      accountId,
      userId,
      action: 'account.delete_requested',
      payload: { due_at: r.rows[0]!.due.toISOString(), grace_days: DELETION_GRACE_DAYS, subscription },
    });
    return { ok: 'stamped', requested: r.rows[0]!.requested, due: r.rows[0]!.due };
  });
  if (stamped.ok !== 'stamped') return stamped;

  // D#6 (M4): a licence checkout left open would stay payable, and the purge takes the licence with it. Never fails the request: the regular check tries again.
  const closeCheckouts = () => closeCheckoutsOfLeaving(ctx.pool, input.stripe, accountId).catch((e: unknown) => reportError(e, { stage: 'billing.account_delete_checkouts' }));

  if (setHere) {
    try {
      await input.stripe().subscriptions.update!(subId!, { cancel_at_period_end: true }, { idempotencyKey: `account-delete-request:${accountId}:${stamped.requested.getTime()}` });
    } catch (err) {
      reportError(err, { stage: 'billing.account_delete_request' });
      // Only a definite refusal (a 4xx answer: nothing was applied) is rolled back. A lost answer, a timeout or a 5xx may have been applied, so the
      // request stays OPEN with the flag as decided: the window and the cancel work as usual, and the cancel's "do not end" undoes whatever Stripe applied.
      if (!refusedByStripe(err)) {
        await closeCheckouts();
        return { ok: false, reason: 'stripe_unconfirmed' };
      }
      await withPlatformOps(ctx.pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`account-delete:${accountId}`]);
        const row = await read(client, accountId, userId, true);
        // Only the request this call stamped is rolled back; one cancelled or replaced meanwhile is left as it is.
        if (!row || row.requested === null || row.requested.getTime() !== stamped.requested.getTime()) return;
        await clearStamps(client, accountId);
        await recordAccountAction(client, { accountId, userId, action: 'account.delete_cancelled', payload: { subscription: 'none', reason: 'billing_unavailable' } });
      }).catch((e: unknown) => reportError(e, { stage: 'billing.account_delete_rollback' }));
      return STRIPE_UNAVAILABLE_RESULT;
    }
  }
  await closeCheckouts();
  return { ok: true, dueAt: stamped.due, subscription };
}

/** True only for an answer that says nothing was applied: Stripe replied with a 4xx (invalid request, card, permission, authentication, rate limit). */
function refusedByStripe(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  // A 409 (idempotency key still being processed) is NOT a refusal: the write can still land.
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 409;
}

/** Clears the stamps and lifts the pause only when the request made it (its instant equals the stamp). */
async function clearStamps(client: PoolClient, accountId: string): Promise<void> {
  await client.query(
    `UPDATE accounts SET owner_paused_at = CASE WHEN owner_paused_at = deletion_requested_at THEN NULL ELSE owner_paused_at END,
                         deletion_requested_at = NULL, deletion_due_at = NULL, deletion_sub_cancel_set = false, updated_at = now()
      WHERE id = $1`,
    [accountId],
  );
  // The account stays, and with it what was paid for: the operator's cases about leaving have nothing left to do.
  await accountStays(client, accountId);
}

/**
 * Cancel (owner or admin) while the window is open: the Stripe setting this request made is undone (only that one, and only while the
 * subscription is still live; a period that already ended during the window is reported as `ended`, and the person must subscribe
 * again), then, in one transaction, the stamps are cleared, the pause is lifted when the request made it, and an audit row is written.
 * The locked re-read must find the SAME request the first read saw (its `deletion_requested_at`); if it was cancelled and replaced
 * meanwhile, nothing is cleared (`deletion_changed`). If Stripe fails nothing is cleared and the window stays open; a retry does the
 * same work, with the same key. `stillPaused` is true when an earlier pause by the owner remains.
 */
export async function cancelAccountDeletion(ctx: BillingCtx, input: { accountId: string; stripe: () => StripeLike }): Promise<DeletionResult> {
  const { accountId } = input;
  const userId = ctx.principal.userId;
  const first = await withPlatformOps(ctx.pool, (c) => read(c, accountId, userId, false));
  if (!first || first.role === null) return { ok: false, reason: 'account_not_found' };
  if (first.role !== 'owner' && first.role !== 'admin') return { ok: false, reason: 'not_owner' };
  if (first.requested === null || first.due === null) return { ok: false, reason: 'no_deletion_pending' };

  const subId = liveSub(first);
  let subscription: SubscriptionOutcome = first.sub_id === null ? 'none' : subId === null ? 'ended' : first.cancel_at_period_end ? 'already_ending' : 'none';
  if (first.cancel_set && subId !== null) {
    try {
      await input.stripe().subscriptions.update!(subId, { cancel_at_period_end: false }, { idempotencyKey: `account-delete-cancel:${accountId}:${first.requested.getTime()}` });
      subscription = 'none';
    } catch (err) {
      reportError(err, { stage: 'billing.account_delete_cancel' });
      return STRIPE_UNAVAILABLE_RESULT;
    }
  }

  return withPlatformOps(ctx.pool, async (client): Promise<DeletionResult> => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`account-delete:${accountId}`]);
    const row = await read(client, accountId, userId, true);
    if (!row || row.role === null) return { ok: false, reason: 'account_not_found' };
    if (row.requested === null || row.due === null) return { ok: false, reason: 'no_deletion_pending' };
    if (row.requested.getTime() !== first.requested!.getTime()) return { ok: false, reason: 'deletion_changed' };
    await clearStamps(client, accountId);
    const still = (await client.query<{ p: boolean }>('SELECT owner_paused_at IS NOT NULL AS p FROM accounts WHERE id = $1', [accountId])).rows[0]!.p;
    await recordAccountAction(client, { accountId, userId, action: 'account.delete_cancelled', payload: { subscription } });
    return { ok: true, dueAt: row.due, subscription, stillPaused: still };
  });
}

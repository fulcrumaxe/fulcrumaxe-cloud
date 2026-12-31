import { RECONCILE_ROUTE, type JobContext, type JobResult, type ReconcileJob, type ReportError } from '../runner.js';

export const ACCOUNT_PURGE_JOB = 'account_purge';
/** Accounts looked at per run; each needs a few Stripe calls (a list, a cancel per live subscription), and each purge is one transaction. */
export const ACCOUNT_PURGES_PER_RUN = 25;
const CALL_TIMEOUT_MS = 20_000;
/** Subscription states Stripe will not bill again: nothing left to cancel. */
const ENDED = new Set(['canceled', 'incomplete_expired']);

/** The two Stripe calls the job makes, on the secret key (the reconciler's read-only key cannot write). The real `stripe.subscriptions` satisfies it. */
export interface PurgeSubscriptions {
  list(
    params: { customer: string; status: 'all'; limit: number; starting_after?: string },
    options?: { timeout?: number },
  ): Promise<{ data: { id: string; status: string }[]; has_more: boolean }>;
  cancel(id: string, params: { prorate: boolean; invoice_now: boolean }, options: { idempotencyKey: string; timeout?: number }): Promise<{ id: string; status: string }>;
}

export interface AccountPurgeDeps {
  /** Null when STRIPE_SECRET_KEY is absent: an account with a Stripe customer or subscription on file is then left alone (and reported); one with neither is still purged. */
  stripe: { subscriptions: PurgeSubscriptions } | null;
  reportError: ReportError;
  perRun?: number;
  /** Subscriptions asked for per list page (Stripe's maximum is 100). */
  pageLimit?: number;
}

interface DueRow {
  id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  requested_ms: string;
  /** The account holds claim records, which account_purge refuses; known before any Stripe call. */
  blocked: boolean;
  /** A server with a public address is not deleted: purging its row would leave the names behind with nothing naming them (D#6). */
  public_address: boolean;
}

/**
 * The purge of an account whose owner asked for deletion and whose grace window is over (D#454 H6d), once a day. For each due account, in id order:
 *  0. an account that holds claim records (which account_purge refuses whole) is reported and left alone BEFORE Stripe is asked anything;
 *  1. the customer's subscriptions are LISTED from Stripe (`status=all`, every page) and every one not yet ended is cancelled at once (`prorate=false`,
 *     `invoice_now=false`, one idempotency key per account, request and subscription, so a retry is the same call). The mirrored subscription id on the
 *     account is not trusted: a lost webhook or a second subscription can leave it empty or stale. The purge goes ahead only when every subscription reads
 *     ended. A subscription id on file with no customer id, a list or cancel that fails or does not confirm: nothing changes for that account and it is reported;
 *  2. `account_purge(account)` runs. It re-checks, inside its own transaction and under the lock the request and cancel use, that the request is still open and
 *     past due, so a cancel that lands after the list was read is honoured and nothing is deleted. `not_due` and `already_purged` are normal answers.
 * The purge itself is one function, one transaction: it either did everything or nothing, so a crash leaves the account for the next pass.
 *
 * A failed account is reported and the pass moves past it (its id is checkpointed), so one bad account can neither hide the ones after it nor keep the job due
 * on every tick: the pass completes normally and the account is tried again on the next one, a day later.
 */
export function createAccountPurge(deps: AccountPurgeDeps): ReconcileJob {
  const stage = `reconcile.${ACCOUNT_PURGE_JOB}`;
  const cap = deps.perRun ?? ACCOUNT_PURGES_PER_RUN;
  const pageLimit = deps.pageLimit ?? 100;
  const report = (err: unknown, code?: string): void => deps.reportError(err, { stage, route: RECONCILE_ROUTE, ...(code ? { code } : {}) });

  /** True when every subscription of the account's customer is confirmed ended (or the account has no Stripe footprint), after cancelling the live ones. False: leave the account for the next pass. */
  async function endSubscriptions(ctx: JobContext, row: DueRow): Promise<boolean | 'budget'> {
    const customer = row.stripe_customer_id;
    if (customer === null && row.stripe_subscription_id === null) return true; // never billed through Stripe
    if (customer === null) {
      report(new Error(`account ${row.id} has a subscription on file but no Stripe customer, so its subscriptions cannot be listed`), 'no_customer');
      return false;
    }
    const stripe = deps.stripe;
    if (!stripe) {
      report(new Error('an account due for purge has a Stripe customer and STRIPE_SECRET_KEY is not set'), 'not_configured');
      return false;
    }
    try {
      const live: string[] = [];
      let after: string | undefined;
      for (;;) {
        if (!ctx.calls.take(1)) return 'budget';
        const page = await stripe.subscriptions.list(
          { customer, status: 'all', limit: pageLimit, ...(after ? { starting_after: after } : {}) },
          { timeout: Math.min(CALL_TIMEOUT_MS, Math.max(1, ctx.msLeft())) },
        );
        for (const sub of page.data) if (!ENDED.has(sub.status)) live.push(sub.id);
        if (!page.has_more) break;
        if (page.data.length === 0) throw new Error('stripe list claimed more pages and returned none');
        after = page.data[page.data.length - 1]!.id;
      }
      for (const subId of live) {
        if (!ctx.calls.take(1)) return 'budget';
        const done = await stripe.subscriptions.cancel(
          subId,
          { prorate: false, invoice_now: false },
          { idempotencyKey: `account-purge-cancel:${row.id}:${row.requested_ms}:${subId}`, timeout: Math.min(CALL_TIMEOUT_MS, Math.max(1, ctx.msLeft())) },
        );
        if (done.status !== 'canceled') {
          report(new Error(`stripe did not confirm the cancel of ${subId} (status ${done.status})`), 'stripe_unconfirmed');
          return false;
        }
      }
      return true;
    } catch (err) {
      deps.reportError(err, { stage, route: RECONCILE_ROUTE });
      return false;
    }
  }

  return {
    name: ACCOUNT_PURGE_JOB,
    maxCalls: cap * 4,
    async run(ctx: JobContext): Promise<JobResult> {
      const { rows } = await ctx.pool.query<DueRow>(
        `SELECT id, stripe_customer_id, stripe_subscription_id, (extract(epoch FROM deletion_requested_at) * 1000)::bigint::text AS requested_ms,
                (EXISTS (SELECT 1 FROM task_claims WHERE account_id = accounts.id)
                 OR EXISTS (SELECT 1 FROM claim_fundings WHERE account_id = accounts.id)
                 OR EXISTS (SELECT 1 FROM claim_attestations WHERE account_id = accounts.id)) AS blocked,
                EXISTS (SELECT 1 FROM managed_servers m WHERE m.account_id = accounts.id AND m.net_domain IS NOT NULL AND m.status <> 'deleted') AS public_address
           FROM accounts
          WHERE deletion_requested_at IS NOT NULL AND deletion_due_at < now() AND purged_at IS NULL
            AND ($1::uuid IS NULL OR id > $1::uuid)
          ORDER BY id
          LIMIT $2::int`,
        [ctx.cursor, cap],
      );

      let done: string | null = ctx.cursor;
      for (const row of rows) {
        if (ctx.signal.aborted || ctx.msLeft() <= 0) return { cursor: done, wrapped: false };
        if (row.blocked) {
          report(new Error(`account ${row.id} holds claim records, which are kept as evidence: it is not purged and Stripe was not asked`), 'claims_held');
        } else if (row.public_address) {
          report(new Error(`account ${row.id} still has a server with a public address: it is not purged until the address is removed`), 'public_address_held');
        } else {
          const ended = await endSubscriptions(ctx, row);
          if (ended === 'budget') return { cursor: done, wrapped: false };
          if (ended) {
            try {
              await ctx.pool.query('SELECT account_purge($1::uuid) AS result', [row.id]);
            } catch (err) {
              deps.reportError(err, { stage, route: RECONCILE_ROUTE });
            }
          }
        }
        done = row.id;
        ctx.checkpoint(done);
      }
      return rows.length < cap ? { cursor: null, wrapped: true } : { cursor: done, wrapped: false };
    },
  };
}

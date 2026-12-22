import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { currentEnvelope, type EnvelopeScope } from './envelope.js';
import { foregroundBudgetUsd } from './plans.js';
import { monthToDateUsd } from './reserve.js';
import type { PlanId } from './types.js';

/**
 * The execution modes whose agents run on a member's own machine and plan. The same two words as `RUNNER_MODES` in @fx/runner (this package cannot import it: the
 * runner depends on this one); a test in the runner package holds the two lists equal.
 */
export const OWN_PLAN_EXECUTION_MODES: readonly string[] = ['runner_local', 'runner_verified'];

/**
 * Who pays for the model of a repository's runs, the way admit decides it: an operator account (our own subscription, `estimateModelUsd: 0`) and a runner repository
 * (a member's own plan, no `reserve()` call) draw no model money from the account; only compute is ever its own. Everything else pays the model from its model budget.
 * The ONE predicate: the first-run terms, the planned limit and every envelope write read it.
 */
export function modelPaidFor(executionMode: string | null | undefined, operator: boolean): boolean {
  return !operator && !OWN_PLAN_EXECUTION_MODES.includes(executionMode ?? 'sandbox');
}

/**
 * What the account can still spend this month: the model budget left plus the foreground compute allowance left, each floored at zero, counting open
 * reservations as spent (the same totals reserve() reads). Envelopes draw on the foreground budget, so that is the compute side.
 */
export async function remainingAccountBudgetUsd(client: PoolClient, accountId: string, now: Date = new Date(), opts: { modelPaidByAccount?: boolean } = {}): Promise<number> {
  const { rows } = await client.query<{ plan: PlanId; budget: string | null; hosted_plan_paid: boolean }>('SELECT plan, hosted_plan_paid, model_budget_usd_month::text AS budget FROM accounts WHERE id = $1', [accountId]);
  const account = rows[0];
  if (!account) return 0;
  // Live bug 141: an operator account's runs and a runner repo's runs draw no model money from the account (admit reserves none), so the model budget is not what it can spend there.
  const model = opts.modelPaidByAccount === false ? 0 : Math.max(0, Number(account.budget ?? 0) - (await monthToDateUsd(client, accountId, 'model', now)));
  const compute = Math.max(0, (account.hosted_plan_paid === true ? foregroundBudgetUsd(account.plan) : 0) - (await monthToDateUsd(client, accountId, 'foreground_compute', now)));
  return model + compute;
}

export class EnvelopeWriteError extends Error {
  /** Set with `envelope_below_first_run`: the smallest amount the write would have accepted. */
  constructor(
    readonly code: 'over_account_budget' | 'envelope_not_found' | 'invalid_amount' | 'version_conflict' | 'envelope_below_first_run',
    readonly minimumUsd?: number,
  ) {
    super(code);
    this.name = 'EnvelopeWriteError';
  }
}

export interface EnvelopeWrite {
  accountId: string;
  /** Omit to open a new envelope (version 1); give an existing id to write its next version. */
  envelopeId?: string;
  scope: EnvelopeScope;
  repoId?: string | null;
  amountUsd: number;
  estimateUsd?: number | null;
  marginPct?: number | null;
  /** Records the envelope's current amount again as a new version. It allows nothing more, so the account cap is not asked; any other amount, or no `fromVersion`, is `version_conflict`. */
  keepAmount?: boolean;
  /**
   * D#483 S5-e1: the first run's reservation. A limit below it could never admit the item's first run, so it is refused `envelope_below_first_run`
   * before anything else is checked or written. Omit it only for an amount of 0, which voids an envelope (the undo of an approval).
   */
  minAmountUsd?: number;
  /**
   * Money the item has already spent that this limit includes (a split parent's panel and Spec, spent before the limit exists). It is in `amountUsd` so the children
   * keep their full sized budget, but the account's room check leaves it out: that money is already out of the room, so counting it again would refuse a limit the
   * account can afford.
   */
  carriedUsd?: number;
  /**
   * Whether the account is an operator account (the caller's answer; the deploy setting is not readable here). The writer itself decides, from `repoId`, whether the account
   * pays this repository's model (`modelPaidFor`): when it does not, the limit is not bounded by the account's model budget (the envelope counts the API-equivalent model part
   * by itself) and only compute is the account's. Omitted means not an operator, which is the stricter reading for money.
   */
  operator?: boolean;
  /**
   * Write the version after THIS one, not after whatever is newest now. A caller that decided on a version it read earlier (a raise bound to the version its
   * question was asked at) passes it, so an edit that committed in between collides on the version key and is refused `version_conflict` instead of being overwritten.
   */
  fromVersion?: number;
  now?: Date;
}

/**
 * Writes one envelope version on a `withTenant` client whose session names the person (app.user_id): the insert policy makes `created_by` that user and
 * requires an owner or admin. An amount above what the account can still spend this month is refused `over_account_budget` and nothing is written.
 * Returns the envelope's id and the version written. Two writers racing to the same next version: the loser gets `version_conflict`.
 */
/** `modelPaidFor` for a repository read from its row; an envelope with no repository (a batch, the weekly auto-start) is the account's own to pay. */
export async function modelPaidForRepo(client: PoolClient, accountId: string, repoId: string | null | undefined, operator: boolean): Promise<boolean> {
  if (repoId === null || repoId === undefined) return true;
  const mode = (await client.query<{ execution_mode: string | null }>('SELECT execution_mode FROM repos WHERE id = $1 AND account_id = $2', [repoId, accountId])).rows[0]?.execution_mode;
  return modelPaidFor(mode, operator);
}

export async function writeEnvelopeVersion(client: PoolClient, w: EnvelopeWrite): Promise<{ envelopeId: string; version: number }> {
  if (!Number.isFinite(w.amountUsd) || w.amountUsd < 0) throw new EnvelopeWriteError('invalid_amount');
  // The floor is about the money still to spend: a carried part (already spent) cannot start the first run, so it does not count toward it.
  if (w.minAmountUsd !== undefined && w.amountUsd - Math.max(0, w.carriedUsd ?? 0) < w.minAmountUsd) throw new EnvelopeWriteError('envelope_below_first_run', w.minAmountUsd);
  const paid = await modelPaidForRepo(client, w.accountId, w.repoId, w.operator === true);
  if (w.keepAmount === true && (w.envelopeId === undefined || w.fromVersion === undefined || (await currentEnvelope(client, w.accountId, w.envelopeId))?.amountUsd !== w.amountUsd)) throw new EnvelopeWriteError('version_conflict');
  if (w.keepAmount !== true && paid && w.amountUsd - Math.max(0, w.carriedUsd ?? 0) > (await remainingAccountBudgetUsd(client, w.accountId, w.now))) throw new EnvelopeWriteError('over_account_budget');
  const envelopeId = w.envelopeId ?? randomUUID();
  let version = 1;
  if (w.envelopeId !== undefined) {
    const current = await currentEnvelope(client, w.accountId, w.envelopeId);
    if (current === null) throw new EnvelopeWriteError('envelope_not_found');
    version = (w.fromVersion ?? current.version) + 1;
  }
  try {
    await client.query('SAVEPOINT envelope_write');
    await client.query(
      `INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, estimate_usd, margin_pct, version, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULLIF(current_setting('app.user_id', true), '')::uuid)`,
      [envelopeId, w.accountId, w.repoId ?? null, w.scope, w.amountUsd, w.estimateUsd ?? null, w.marginPct ?? null, version],
    );
    await client.query('RELEASE SAVEPOINT envelope_write');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT envelope_write');
    if ((err as { code?: string }).code === '23505') throw new EnvelopeWriteError('version_conflict');
    throw err;
  }
  return { envelopeId, version };
}

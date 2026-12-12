import { PlanDataMissingError, enginePlanSettings, loadPlanData } from '@fx/plan-data';
import type { PlanId } from './types.js';

/**
 * The compute split and packaging of each plan. The figures are private and
 * come from the plan data (`loadPlanData()`); only the shapes live here.
 * Starter and Team have flat budgets; Scale's background budget scales with
 * the repo count (`base + per_repo * repos`, capped at a ceiling).
 */
export interface FlatComputeBudget {
  kind: 'flat';
  usdPerMonth: number;
}

export interface ScalingComputeBudget {
  kind: 'scaling';
  baseUsdPerMonth: number;
  perRepoUsdPerMonth: number;
  ceilingUsdPerMonth: number;
}

export type ComputeBudget = FlatComputeBudget | ScalingComputeBudget;

/** The token and tenant per-minute request caps enforced by the API rate limiter. */
export interface ApiRateLimits {
  /** Requests per minute from a single token. */
  perTokenPerMinute: number;
  /** Requests per minute across every token of one account, combined. */
  perTenantPerMinute: number;
}

export interface Plan {
  id: PlanId;
  foreground: FlatComputeBudget;
  background: ComputeBudget;
  /** Repo cap for the plan; `null` means unlimited. */
  repoLimit: number | null;
  alwaysOnSecurityReviewer: boolean;
  /** Queue priority for scheduled/background work. */
  priorityQueue: boolean;
  /** Platform subscription price. */
  priceUsdPerMonth: number;
  /** `accounts.compute_cap_usd_month` value this plan sets on activation. */
  computeCapUsdPerMonth: number;
  apiLimits: ApiRateLimits;
  /** Webhook endpoints an account may hold on this plan. */
  webhookEndpointLimit: number;
  /** Concurrent token-authenticated event streams one account may hold. */
  tokenStreamsPerTenant: number;
  /** Assumed monthly volume for the role-settings cost estimate. */
  monthlyWorkload: { features: number; smalls: number };
}

/** D#845 ON-22: the Engine plan's price per live engine a month, from the plan data; null when it carries no engine plan (the plan is then not offered). Never a default. */
export function enginePricePerMonthUsd(): number | null {
  const e = enginePlanSettings();
  return e.on ? e.priceUsdPerMonth : null;
}

/** The plan ids the plan data defines, in its order. Throws PlanDataMissingError when the data is unavailable. */
export function planIds(): PlanId[] {
  return Object.keys(loadPlanData().plans) as PlanId[];
}

/** True for a plan id the plan data defines (own-property check). */
export function isPlanId(value: string): value is PlanId {
  return Object.hasOwn(loadPlanData().plans, value);
}

/** The plan with this id. Throws on an id the plan data does not define (never a partial plan). */
export function planFor(plan: PlanId): Plan {
  const data = loadPlanData().plans;
  if (!Object.hasOwn(data, plan)) throw new Error(`unknown plan id: ${String(plan)}`);
  return { id: plan, ...data[plan] };
}

/** Every plan, in the plan data's order. */
export function listPlans(): Plan[] {
  return planIds().map(planFor);
}

/** The one place the API rate limiter reads a plan's request caps from. */
export function apiLimitsFor(plan: PlanId): ApiRateLimits {
  return loadPlanData().plans[plan].apiLimits;
}

/** The one place the webhook-endpoint route reads the per-plan cap from. */
export function webhookEndpointLimitFor(plan: PlanId): number {
  return loadPlanData().plans[plan].webhookEndpointLimit;
}

/**
 * D#473 FA-01: how many custom workspace apps an account may keep, and how many of them may run a backend. The one place the app routes read the caps from.
 * Only an account that carries a paid hosted plan (`hosted_plan_paid === true`, written by the billing sync alone) reads its plan's figure; every other account
 * reads the Engine-only figure or 0, whatever its recorded plan says, because `accounts.plan` is the last hosted plan and not an entitlement. A missing figure, a plan the data
 * does not define, a malformed figure, or plan data that is not available at all also reads 0: no custom apps, never unlimited. There is no plan-id-only reader.
 *
 * FU-571 (owner ruling 12-12): an account paying for the Engine plan with no hosted plan (`engine_plan_paid === true`, derived from the billing sync's rows by
 * `readAppLimitAccount` in @fx/core) can install, publish and run custom apps, at the entry hosted tier's figures (`ENGINE_ONLY_APP_PLAN`, read from the plan data, nothing
 * hardcoded). An account with both reads its hosted plan's figure. A missing `engine_plan_paid` reads as not paid.
 */
export interface AppLimitAccount {
  plan: string;
  hosted_plan_paid: boolean | null | undefined;
  engine_plan_paid?: boolean | null | undefined;
}

/** The hosted tier whose app figures an Engine-only account reads: the entry tier. */
export const ENGINE_ONLY_APP_PLAN: PlanId = 'starter';

export function customAppLimitFor(account: AppLimitAccount): number {
  return appFigure(account, 'customAppLimit');
}

export function appBackendLimitFor(account: AppLimitAccount): number {
  return appFigure(account, 'appBackendLimit');
}

function appFigure(account: AppLimitAccount, field: 'customAppLimit' | 'appBackendLimit'): number {
  const hosted = account.hosted_plan_paid === true;
  if (!hosted && account.engine_plan_paid !== true) return 0;
  const plan = hosted ? account.plan : ENGINE_ONLY_APP_PLAN;
  try {
    const data = loadPlanData().plans;
    if (!Object.hasOwn(data, plan)) return 0;
    return data[plan as PlanId][field] ?? 0;
  } catch (e) {
    if (e instanceof PlanDataMissingError) return 0;
    throw e;
  }
}

/**
 * H05 pass/fail 4d: the background budget is `base + per-repo x repos`,
 * capped at the ceiling, recomputed when a repo is added or removed. For a
 * flat plan repoCount has no effect -- this is the one place both shapes
 * are read, so a caller never branches on the budget kind itself.
 */
export function backgroundBudgetUsd(plan: PlanId, repoCount: number): number {
  const budget = loadPlanData().plans[plan].background;
  if (budget.kind === 'flat') {
    return budget.usdPerMonth;
  }
  return Math.min(budget.baseUsdPerMonth + budget.perRepoUsdPerMonth * repoCount, budget.ceilingUsdPerMonth);
}

export function foregroundBudgetUsd(plan: PlanId): number {
  return loadPlanData().plans[plan].foreground.usdPerMonth;
}

/**
 * The most model compute one account on this plan can be charged in a month when both budgets are spent in full: the foreground budget plus the
 * background budget at its ceiling for a scaling plan, whatever its repo limit (an account can go over the limit), or the flat amount for a flat
 * plan. A plan's price has to exceed this figure.
 */
export function worstCaseComputeUsd(plan: PlanId): number {
  return foregroundBudgetUsd(plan) + backgroundBudgetUsd(plan, Number.MAX_SAFE_INTEGER);
}

/** Price minus `worstCaseComputeUsd`: positive when the plan still earns money with every compute budget fully used. Payment fees and hosting are not in the plan data and are not counted. */
export function breakEvenMarginUsd(plan: PlanId): number {
  return loadPlanData().plans[plan].priceUsdPerMonth - worstCaseComputeUsd(plan);
}

/**
 * D#6 R2b criterion 12: the runner tier's limits. The tier is for customers whose agent runs on their own machine; it
 * holds no model spend of ours (their own plan pays for the model), so these cap runners and work, not money.
 */
export interface RunnerLimits {
  maxRunners: number;
  maxConcurrentRunnerJobs: number;
  /** D#6 C43-2b: of those, how many may be heavy. Absent in data that predates it; the claim then allows 1. */
  maxConcurrentHeavyRunnerJobs?: number;
  runsPerDay: number;
  maxRunWallClockMs: number;
  fullClonesPerRepoPerDay: number;
  previews: boolean;
}

export interface RunnerPlan {
  id: 'runner';
  /** Compute for cloud-verified review in our sandbox. */
  foreground: FlatComputeBudget;
  background: FlatComputeBudget;
  limits: RunnerLimits;
  provisional: boolean;
  source: string;
}

/** The value of `accounts.plan` for a runner-tier account (0711 added it to the column's CHECK). */
export const RUNNER_PLAN_ID = 'runner' as const;

/**
 * The runner tier. Throws PlanDataMissingError when the plan data is unavailable or predates the runner tier: a caller
 * answers "unavailable", never a default figure, so a missing figure cannot quietly become a limit of zero or of infinity.
 */
export function runnerPlanFor(): RunnerPlan {
  const runnerPlan = loadPlanData().runnerPlan;
  if (runnerPlan === undefined) throw new PlanDataMissingError('the plan data has no runner plan');
  return { id: RUNNER_PLAN_ID, ...runnerPlan };
}

/**
 * D#605 FL-12a: a hosted plan's local-runner figures. `maxRunners` caps the active runners of an account; the two defaults are the
 * runner jobs the account may have running at once, in all and on one repository, until an owner or admin accepts a raise (the
 * account's own setting, read by the claim). They are defaults, not ceilings: the claim also never exceeds what the account's live
 * runners can hold.
 */
export interface HostedRunnerLimits {
  hosted: true;
  maxRunners: number;
  defaultAccountJobs: number;
  defaultPerRepoJobs: number;
}

/**
 * The one place the runner routes and the runner target read their limits from, for the account's plan. The runner plan gets its
 * flat figures; a hosted plan gets its `runners` figures. Throws PlanDataMissingError for a plan the data does not give runner
 * figures for (an unknown plan id, a plan without `runners`, data without the runner tier): a caller refuses, and a missing
 * figure never becomes an unlimited one.
 */
export function runnerLimitsFor(plan: typeof RUNNER_PLAN_ID): RunnerLimits;
export function runnerLimitsFor(plan: string): RunnerLimits | HostedRunnerLimits;
export function runnerLimitsFor(plan: string): RunnerLimits | HostedRunnerLimits {
  if (plan === RUNNER_PLAN_ID) return runnerPlanFor().limits;
  const data = loadPlanData().plans;
  if (!Object.hasOwn(data, plan)) throw new PlanDataMissingError(`the plan data has no plan ${JSON.stringify(plan)}`);
  const runners = data[plan as PlanId].runners;
  if (runners === undefined) throw new PlanDataMissingError(`the plan data has no runner figures for plan ${JSON.stringify(plan)}`);
  return { hosted: true, ...runners };
}

/** D#845 ON-24b: how many people may watch one engine live on a plan, and for how long. See the plan data schema's `watch`. */
export interface WatchLimits {
  perRepo: number;
  perAccount: number;
  maxSessionMinutes: number;
  idleMinutes: number;
}

/**
 * The one place the watch route reads its caps and time limits from. Throws PlanDataMissingError for a plan the data gives no `watch` figures for
 * (an unknown id, or data that predates them; the runner tier has its own `runnerPlan.watch`): the route answers 503 `plan_data_unavailable`, and a missing figure never
 * becomes an unlimited one.
 */
export function watchLimitsFor(plan: string): WatchLimits {
  const all = loadPlanData();
  if (plan === RUNNER_PLAN_ID) {
    const w = all.runnerPlan?.watch;
    if (w === undefined) throw new PlanDataMissingError('the plan data has no watch figures for the runner plan');
    return { ...w };
  }
  const data = all.plans;
  if (!Object.hasOwn(data, plan)) throw new PlanDataMissingError(`the plan data has no plan ${JSON.stringify(plan)}`);
  const watch = data[plan as PlanId].watch;
  if (watch === undefined) throw new PlanDataMissingError(`the plan data has no watch figures for plan ${JSON.stringify(plan)}`);
  return { ...watch };
}

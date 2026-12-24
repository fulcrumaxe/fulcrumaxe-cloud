import { planDataSchema, type PlanData } from './schema.js';

export { planDataSchema, type PlanData } from './schema.js';

/** The setting this module reads. */
export const PLAN_DATA_ENV = 'FX_PLAN_DATA';

/**
 * Plan data is unavailable: unset, unparsable, wrong shape, or a fixture in production.
 * Callers answer this with the "unavailable" state; there is no default to fall back to.
 */
export class PlanDataMissingError extends Error {
  readonly code = 'plan_data_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'PlanDataMissingError';
  }
}

function fixtureAllowed(): boolean {
  const nodeEnv = process.env.NODE_ENV;
  return (nodeEnv === 'test' || nodeEnv === 'development') && process.env.VERCEL_ENV === undefined;
}

let cached: PlanData | undefined;

/** Forget the cached value (tests, and a process that wants to re-read the setting). */
export function resetPlanDataCache(): void {
  cached = undefined;
}

function pathOf(path: ReadonlyArray<string | number>): string {
  return path.length === 0 ? '(root)' : path.join('.');
}

/**
 * Read, parse and validate FX_PLAN_DATA, caching the result for the life of the process.
 * Messages name the variable, field path or key, and never include a value.
 */
export function loadPlanData(): PlanData {
  if (cached) return cached;
  const raw = process.env[PLAN_DATA_ENV];
  if (raw === undefined || raw.trim() === '') {
    throw new PlanDataMissingError(`${PLAN_DATA_ENV} is not set`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new PlanDataMissingError(`${PLAN_DATA_ENV} is not valid JSON`);
  }
  const parsed = planDataSchema.safeParse(json);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      if (issue.code === 'unrecognized_keys') {
        return `unknown key ${issue.keys.map((k) => pathOf([...issue.path, k])).join(', ')}`;
      }
      return `${pathOf(issue.path)}: ${issue.message}`;
    });
    throw new PlanDataMissingError(`${PLAN_DATA_ENV} is invalid: ${problems.join('; ')}`);
  }
  // Allowlist, not a production check: a fixture loads only where NODE_ENV is exactly test or development and no
  // Vercel deployment marker is present. Unset, staging, preview or any other value refuses it.
  if (parsed.data.fixture === true && !fixtureAllowed()) {
    throw new PlanDataMissingError(`${PLAN_DATA_ENV} holds the test fixture, which is only accepted in test and development`);
  }
  cached = parsed.data;
  return cached;
}

/** For health checks: never throws on bad data, never returns a value. */
export function planDataStatus(): 'ok' | 'missing' {
  try {
    loadPlanData();
    return 'ok';
  } catch (error) {
    if (error instanceof PlanDataMissingError) return 'missing';
    throw error;
  }
}

/**
 * D#483 S5-e1: `envelope.defaultMarginPct`, or null when plan data is unavailable or carries no such figure. Null is not a default: the caller pre-fills
 * the bare estimate and the health check reports `envelope_margin_unconfigured`. Never throws.
 */
export function envelopeDefaultMarginPct(): number | null {
  try {
    return loadPlanData().envelope?.defaultMarginPct ?? null;
  } catch (error) {
    if (error instanceof PlanDataMissingError) return null;
    throw error;
  }
}

/** The fix rounds an envelope is sized for when plan data names none. */
export const DEFAULT_EXPECTED_FIX_ROUNDS = 1;

/** `envelope.expectedFixRounds`, else `DEFAULT_EXPECTED_FIX_ROUNDS`; the default also when plan data is unavailable (the pre-fill itself then fails closed elsewhere). Never throws for a missing file. */
export function envelopeExpectedFixRounds(): number {
  try {
    return loadPlanData().envelope?.expectedFixRounds ?? DEFAULT_EXPECTED_FIX_ROUNDS;
  } catch (error) {
    if (error instanceof PlanDataMissingError) return DEFAULT_EXPECTED_FIX_ROUNDS;
    throw error;
  }
}

export type DiscoverySettings =
  | { on: true; perRepoDailyUsd: number; verifyPerProposalUsd: number; externalVerifiesPerRepoPerDay: number; analysisPerRunUsd?: number; deployVerifyPerRunUsd?: number; deployVerifyPerRepoDailyUsd?: number; deployVerifyPerRepoDailyRuns?: number }
  | { on: false; code: 'discovery_unconfigured' };

/**
 * D#483 S4-b: the `discovery.*` limits, read fail-closed. Plan data that is unavailable, or carries no `discovery` block, gives
 * `{ on: false, code: 'discovery_unconfigured' }`: discovery and verification are off for every repo and the health check reports the code.
 * There is no default figure. Never throws.
 */
export function discoverySettings(): DiscoverySettings {
  try {
    const d = loadPlanData().discovery;
    return d === undefined ? { on: false, code: 'discovery_unconfigured' } : { on: true, ...d };
  } catch (error) {
    if (error instanceof PlanDataMissingError) return { on: false, code: 'discovery_unconfigured' };
    throw error;
  }
}

export type AnalysisSettings = { on: true; perRepoDailyUsd: number; analysisPerRunUsd: number } | { on: false; code: 'analysis_unconfigured' };

/**
 * D#483 S4-f3: the docs-and-code analysis figures. Analysis is on only when the `discovery` block carries `analysisPerRunUsd`; otherwise
 * `{ on: false, code: 'analysis_unconfigured' }`, reported by the health check on its own line. Verification does not read this, so a missing
 * figure never turns it off. There is no default figure. Never throws on missing data.
 */
export function analysisSettings(): AnalysisSettings {
  const d = discoverySettings();
  if (!d.on || d.analysisPerRunUsd === undefined) return { on: false, code: 'analysis_unconfigured' };
  return { on: true, perRepoDailyUsd: d.perRepoDailyUsd, analysisPerRunUsd: d.analysisPerRunUsd };
}

export const DEFAULT_DEPLOY_VERIFY_DAILY_RUNS = 30;

export type DeployVerifySettings =
  | { on: true; perRepoDailyUsd: number; perRunUsd: number; perRepoDailyRuns: number }
  | { on: false; code: 'deploy_verify_unconfigured' | 'deploy_verify_run_over_daily' };

/**
 * D#749 V3c: the post-merge tester's figures: what one job may reserve (`discovery.deployVerifyPerRunUsd`) and ITS OWN per-repository daily cap (`discovery.deployVerifyPerRepoDailyUsd`;
 * the shared `perRepoDailyUsd` belongs to the claim verifier and analysis, is counted over their runs only, and never reaches this stage; a repository's day is bounded by the two added). On only when the `discovery` block carries both; otherwise
 * `{ on: false, code: 'deploy_verify_unconfigured' }` and no job starts. A per-run figure above the daily cap could never start a job, so that pair is `{ on: false, code: 'deploy_verify_run_over_daily' }`
 * (a named reason, never a row held for ever in silence). There is no default figure for the two money figures. D#6: the count of jobs a repository may start in a UTC day
 * (`discovery.deployVerifyPerRepoDailyRuns`) defaults to `DEFAULT_DEPLOY_VERIFY_DAILY_RUNS`. Never throws on missing data.
 */
export function deployVerifySettings(): DeployVerifySettings {
  const d = discoverySettings();
  if (!d.on || d.deployVerifyPerRunUsd === undefined || d.deployVerifyPerRepoDailyUsd === undefined) return { on: false, code: 'deploy_verify_unconfigured' };
  if (d.deployVerifyPerRunUsd > d.deployVerifyPerRepoDailyUsd) return { on: false, code: 'deploy_verify_run_over_daily' };
  return { on: true, perRepoDailyUsd: d.deployVerifyPerRepoDailyUsd, perRunUsd: d.deployVerifyPerRunUsd, perRepoDailyRuns: d.deployVerifyPerRepoDailyRuns ?? DEFAULT_DEPLOY_VERIFY_DAILY_RUNS };
}

/**
 * D#483 S5-k3b: the hosted sandbox slot total (`capacity.hostedSandboxConcurrency`). THROWS `PlanDataMissingError` when plan data is unavailable or carries
 * no such figure: nothing falls back to a number in code, and a start that cannot read the total must not guess one.
 */
export function hostedSandboxSlotTotal(): number {
  const c = loadPlanData().capacity;
  if (c === undefined) throw new PlanDataMissingError(`${PLAN_DATA_ENV} has no capacity.hostedSandboxConcurrency`);
  return c.hostedSandboxConcurrency;
}

/** For health checks: names what is missing, never throws on bad data, never returns a value. */
export function hostedSandboxCapacityStatus(): 'ok' | 'hosted_sandbox_capacity_unconfigured' {
  try {
    hostedSandboxSlotTotal();
    return 'ok';
  } catch (error) {
    if (error instanceof PlanDataMissingError) return 'hosted_sandbox_capacity_unconfigured';
    throw error;
  }
}

export type AssistantSettings = { on: true; conversationCapUsd: number } | { on: false; code: 'assistant_unconfigured' };

/**
 * D#597 CC-5c: the assistant's per-conversation cap, read fail-closed. Plan data that is unavailable, or carries no `assistant` block, gives
 * `{ on: false, code: 'assistant_unconfigured' }` and the assistant is unavailable. There is no default figure. Never throws on missing data.
 */
export function assistantSettings(): AssistantSettings {
  try {
    const a = loadPlanData().assistant;
    return a === undefined ? { on: false, code: 'assistant_unconfigured' } : { on: true, conversationCapUsd: a.conversation_cap_usd };
  } catch (error) {
    if (error instanceof PlanDataMissingError) return { on: false, code: 'assistant_unconfigured' };
    throw error;
  }
}

export type EnginePlanSettings = { on: true; priceUsdPerMonth: number } | { on: false; code: 'engine_plan_unconfigured' };

/**
 * D#845 ON-22: the Engine plan's per-engine price, read fail-closed. Plan data that is unavailable, or carries no `enginePlan` block, gives
 * `{ on: false, code: 'engine_plan_unconfigured' }` and the plan is not offered. There is no default figure. Never throws on missing data.
 */
export function enginePlanSettings(): EnginePlanSettings {
  try {
    const e = loadPlanData().enginePlan;
    return e === undefined ? { on: false, code: 'engine_plan_unconfigured' } : { on: true, priceUsdPerMonth: e.priceUsdPerMonth };
  } catch (error) {
    if (error instanceof PlanDataMissingError) return { on: false, code: 'engine_plan_unconfigured' };
    throw error;
  }
}

/**
 * D#845 ON-22a (ruling 42): the plan a limit is keyed on. `accounts.plan` is a record of the last hosted plan, not an entitlement: an engine-only subscription is paying and keeps whatever the row says
 * (the default for a new account, the last hosted plan for a returning one). Every limit read off the plan goes through here: the row's plan counts only while the account carries a paid hosted plan item
 * (`accounts.hosted_plan_paid`, written by the billing sync alone); otherwise the caller's no-hosted tier applies (`'runner'` where the limits have a runner tier, `'starter'` - the entry tier every unpaid
 * account already carries - where only hosted plans have figures). A missing fact reads as not paid.
 */
export function effectivePlan<P extends string, F extends string>(account: { plan: P; hosted_plan_paid: boolean | null | undefined }, noHostedTier: F): P | F {
  return account.hosted_plan_paid === true ? account.plan : noHostedTier;
}

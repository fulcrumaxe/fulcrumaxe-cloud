import { loadPlanData } from '@fx/plan-data';
import type { ModelId, UsageTokens } from './types.js';

/** The one place a manifest tier (what the runner and the engine report) becomes a price-table model id. The worker's seat resolver and the machine spend read both use it. */
export const TIER_TO_MODEL_ID: Readonly<Record<string, string>> = { haiku: 'haiku-4.5', sonnet: 'sonnet-5', opus: 'opus-5' };

/**
 * Per-MTok USD rates, by model. The figures are private: they are read from
 * the plan data (`loadPlanData()`, the FX_PLAN_DATA setting) on every call,
 * never compiled in. When the setting is missing the loader throws
 * PlanDataMissingError and nothing here substitutes a default (D#536).
 */
export interface ModelRate {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  cacheWriteUsdPerMTok: number;
  cacheReadUsdPerMTok: number;
  /** Optional separate rate for reasoning tokens. When absent, reasoning
   * tokens are billed at outputUsdPerMTok (the rule for every table today:
   * vendors bill reasoning as output). */
  reasoningUsdPerMTok?: number;
  /** True only for a pair that was derived rather than posted directly. */
  cacheRatesProvisional?: boolean;
  /** The model's context window in tokens (D#600 CX-6a). Absent in data that predates it: read it through `contextWindowTokensFor`. */
  contextWindowTokens?: number;
}

/**
 * The context window of a price-table model id, in tokens, or `undefined` when the model has no entry or its entry carries no (valid) figure. There is no
 * default: with no figure the caller says nothing about the window rather than guess. It reads the plan data, so it throws what `loadPlanData` throws when
 * the data is missing or invalid; a caller that only drives an advisory warning catches that. Own-property lookup, so 'constructor' is not a model.
 */
export function contextWindowTokensFor(model: string): number | undefined {
  const table: Readonly<Record<string, ModelRate>> = loadPlanData().pricing.claude;
  const w = Object.hasOwn(table, model) ? table[model]?.contextWindowTokens : undefined;
  return typeof w === 'number' && Number.isSafeInteger(w) && w > 0 ? w : undefined;
}

/** The claude-code price table, straight from the plan data (the same object each call). */
export function claudePricing(): Readonly<Record<ModelId, ModelRate>> {
  // A newer model's row is optional. Ids come from claudeModelIds(), and computeModelUsd refuses one with no row.
  return loadPlanData().pricing.claude as Readonly<Record<ModelId, ModelRate>>;
}

/** When the price tables were last read from the vendors. */
export function pricingFetchedAt(): string {
  return loadPlanData().pricing.fetchedAt;
}

/**
 * The claude-code model ids, an explicit list and never the price table's keys: the table may carry pricing-only keys (the gateway's 'sonnet-5.5')
 * that are not models this system selects. Adding a model id means adding it here and to `ModelId`.
 */
const CLAUDE_MODEL_IDS = ['haiku-4.5', 'sonnet-5', 'opus-5', 'opus-5.6'] as const satisfies readonly ModelId[];
type MissingModelId = Exclude<ModelId, (typeof CLAUDE_MODEL_IDS)[number]>;
const noMissingModelId: [MissingModelId] extends [never] ? true : false = true;
void noMissingModelId;

/** The ids of every claude-code model that has a price. */
export function claudeModelIds(): ModelId[] {
  const table = claudePricing();
  return CLAUDE_MODEL_IDS.filter((id) => Object.hasOwn(table, id));
}

/** True for a model id that is in the `ModelId` union and has a claude-code price. A pricing-only key is not one. */
export function isClaudeModelId(model: string): model is ModelId {
  return (claudeModelIds() as string[]).includes(model);
}

const MTOK = 1_000_000;

/** USD cost of one usage event, given the model it ran on. Pure apart from
 * the (cached) plan-data read -- meter() calls this per event on a hot path,
 * with no Postgres access needed (Spec H05 pass/fail 3). */
export function computeModelUsd(model: ModelId, usage: UsageTokens): number {
  const rate: ModelRate | undefined = claudePricing()[model];
  if (rate === undefined) throw new Error(`computeModelUsd: no price for model ${model}`);
  return computeUsd(rate, usage);
}

/** USD cost of one usage event at an explicit rate. `reasoningTokens` are
 * billed IN ADDITION to outputTokens (the caller must not also count them in
 * outputTokens), at the rate's reasoning rate or, if it has none, its output
 * rate. */
export function computeUsd(rate: ModelRate, usage: UsageTokens): number {
  const usd =
    (usage.inputTokens / MTOK) * rate.inputUsdPerMTok +
    (usage.outputTokens / MTOK) * rate.outputUsdPerMTok +
    ((usage.cacheWriteTokens ?? 0) / MTOK) * rate.cacheWriteUsdPerMTok +
    ((usage.cacheReadTokens ?? 0) / MTOK) * rate.cacheReadUsdPerMTok +
    ((usage.reasoningTokens ?? 0) / MTOK) * (rate.reasoningUsdPerMTok ?? rate.outputUsdPerMTok);
  // Round to the same 4-decimal-place precision as ledger.usd/
  // spend_reservations.usd_reserved (numeric(10,4)).
  return Math.round(usd * 10_000) / 10_000;
}

/** Sandbox compute rates: USD per CPU-hour, per GB-hour of memory, and per GB of data transfer. */
export interface SandboxRates {
  cpuUsdPerHour: number;
  memUsdPerGbHour: number;
  dataTransferUsdPerGb: number;
}

export function sandboxRates(): SandboxRates {
  return loadPlanData().pricing.sandbox;
}

/** USD cost of one run's sandbox+workflow compute usage so far. */
export function computeComputeUsd(seconds: number, vcpu: number, memGb: number): number {
  const rates = sandboxRates();
  const hours = seconds / 3600;
  const usd = hours * (vcpu * rates.cpuUsdPerHour + memGb * rates.memUsdPerGbHour);
  return Math.round(usd * 10_000) / 10_000;
}

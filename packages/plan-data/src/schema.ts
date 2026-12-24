import { z } from 'zod';

/**
 * The shape of the plan data. Shape only: no real figure lives in this package.
 * Every object is strict, so an unknown key is an error rather than silently ignored.
 */
const usd = z.number().finite().nonnegative();
const count = z.number().int().nonnegative();

const flatBudget = z.object({ kind: z.literal('flat'), usdPerMonth: usd }).strict();
const scalingBudget = z
  .object({
    kind: z.literal('scaling'),
    baseUsdPerMonth: usd,
    perRepoUsdPerMonth: usd,
    ceilingUsdPerMonth: usd,
  })
  .strict();

const watchSchema = z
  .object({ perRepo: count.positive(), perAccount: count.positive(), maxSessionMinutes: count.positive(), idleMinutes: count.positive() })
  .strict();

const planSchema = z
  .object({
    foreground: flatBudget,
    background: z.discriminatedUnion('kind', [flatBudget, scalingBudget]),
    repoLimit: count.nullable(),
    alwaysOnSecurityReviewer: z.boolean(),
    priorityQueue: z.boolean(),
    priceUsdPerMonth: usd,
    computeCapUsdPerMonth: usd,
    apiLimits: z.object({ perTokenPerMinute: count, perTenantPerMinute: count }).strict(),
    webhookEndpointLimit: count,
    /** Concurrent token-authenticated event streams one account may hold on this plan. */
    tokenStreamsPerTenant: count,
    /** Assumed monthly volume, used only for the role-settings cost estimate. */
    monthlyWorkload: z.object({ features: count, smalls: count }).strict(),
    /**
     * D#605 FL-12a: the local-runner figures of a hosted plan. `maxRunners` is the most active runners an account may hold;
     * `defaultAccountJobs` and `defaultPerRepoJobs` are the runner jobs the account may have running at once, in all and on one
     * repository, until an owner or admin raises them. Optional so data that predates it still loads; a caller that needs it
     * gets an "unavailable" answer, never a default (the claim hands out nothing and register answers 503).
     */
    runners: z
      .object({ maxRunners: count.positive(), defaultAccountJobs: count.positive(), defaultPerRepoJobs: count.positive() })
      .strict()
      .optional(),
    /**
     * D#845 ON-24b: how many people may watch one engine live. `perRepo` and `perAccount` cap concurrent watchers; a view ends after
     * `maxSessionMinutes`, or `idleMinutes` with no input. Optional so data that predates it still loads; the watch route then answers
     * "unavailable", never a default. `scripts/ops/plan-data-check.mjs` requires it on every plan.
     */
    watch: watchSchema.optional(),
    /**
     * D#473 FA-01: how many custom workspace apps (windows) an account may keep installed on this plan, and how many of them may run a backend. Optional so data that
     * predates them still loads; a missing figure reads as 0 (fail closed: no custom apps), never as unlimited. Only a paid account reads these (see `customAppLimitFor`): a hosted plan reads its own, an account paying for the Engine plan alone reads the entry tier's (FU-571); an unpaid
     * account reads 0 whatever plan it records.
     */
    customAppLimit: count.optional(),
    appBackendLimit: count.optional(),
  })
  .strict();

/**
 * The runner tier (D#6): a plan for customers who run the agent on their own machine. It is not one of the three
 * subscription plans above (those carry the Stripe price mapping and the rate limits), so it sits beside them and is
 * optional: data that predates it still loads, and a caller that needs it gets an "unavailable" answer, never a default.
 * Every figure is provisional until the owner fixes the tier; `source` says where it came from.
 */
const runnerPlanSchema = z
  .object({
    foreground: flatBudget,
    background: flatBudget,
    limits: z
      .object({
        maxRunners: count,
        maxConcurrentRunnerJobs: count,
        /** D#6 C43-2b: how many of those may be heavy (builds and full test runs). Optional: data that predates it loads, and the claim reads a missing figure as 1 (fail closed). */
        maxConcurrentHeavyRunnerJobs: count.optional(),
        runsPerDay: count,
        maxRunWallClockMs: count,
        fullClonesPerRepoPerDay: count,
        previews: z.boolean(),
      })
      .strict(),
    /** D#845 ON-24b: the runner tier's watch figures (same shape as a plan's). Optional like a plan's. */
    watch: watchSchema.optional(),
    provisional: z.boolean(),
    source: z.string().min(1),
  })
  .strict();

/**
 * D#845 ON-22: the Engine plan, a per-live-engine quantity line item on the account's one subscription. It sits beside the hosted plans because it has no compute
 * budgets, repo limit or API limits of its own, and optional so data that predates it loads: a caller that needs it gets an "unavailable" answer, never a default.
 * One engine per machine and one per repo are literals, so a file that says otherwise is refused. `heavyLine` names the inputs of the cost model's heavy line: the
 * most one engine can cost us in a month (the heavy engine, at the model's smallest fleet step), which `plan-data-check` holds the price above.
 */
const enginePlanSchema = z
  .object({
    priceUsdPerMonth: z.number().finite().positive(),
    quantityUnit: z.literal('engine'),
    enginesPerMachine: z.literal(1),
    enginesPerRepo: z.literal(1),
    heavyLine: z
      .object({
        worstCaseUsdPerEngineMonth: z.number().finite().positive(),
        /** The fleet step the figure was taken at (the cost model's rows are 10, 100 and 1,000 engines). */
        atEngineCount: z.number().int().positive(),
        provisional: z.boolean(),
        source: z.string().min(1),
      })
      .strict(),
  })
  .strict();

const modelRate = z
  .object({
    inputUsdPerMTok: usd,
    outputUsdPerMTok: usd,
    cacheWriteUsdPerMTok: usd,
    cacheReadUsdPerMTok: usd,
    reasoningUsdPerMTok: usd.optional(),
    cacheRatesProvisional: z.boolean().optional(),
    /** D#600 CX-6a: the model's context window in tokens (200,000 for every claude model today). Optional: data that predates it loads, and a model without it gets no context warning (there is no default). */
    contextWindowTokens: z.number().int().positive().max(10_000_000).optional(),
  })
  .strict();

const sourcedModelRate = modelRate
  .extend({ sourceUrl: z.string().min(1), fetchedAt: z.string().min(1) })
  .strict();

export const planDataSchema = z
  .object({
    /** True only in the public fixture. The loader refuses it in production. */
    fixture: z.boolean().optional(),
    plans: z.object({ starter: planSchema, team: planSchema, scale: planSchema }).strict(),
    runnerPlan: runnerPlanSchema.optional(),
    enginePlan: enginePlanSchema.optional(),
    pricing: z
      .object({
        fetchedAt: z.string().min(1),
        // 'sonnet-5.5' is optional: data that predates its row still loads, and the gateway's default model is unpriced (refused) until the row exists.
        // 'opus-5.5', 'haiku-5.5' and 'fable-5.2' (D#587 bug 109) are optional the same way: the Claude CLI reports claude-opus-5-5 as the key opus-5.5, and with no row its tokens are kept and its figure stays empty (never priced as a sibling).
        // 'deepseek-v4-flash-vision' is the Visual QA experiment's model: optional the same way, and with no row its calls are refused as unpriced.
        // 'gemini-nano-banana-3' is the desktop wallpaper image model (D#955): optional the same way, and with no row its calls are refused as unpriced.
        // 'muse-ember-1.1' is the wallpaper prompt writer ("Surprise me", D#955): optional the same way. Its catalog price is $0 (promotional), so the row is a non-zero CEILING and a missing or zero row refuses the Surprise path as unpriced.
        claude: z.object({ 'haiku-4.5': modelRate, 'sonnet-5': modelRate, 'sonnet-5.5': modelRate.optional(), 'opus-5.5': modelRate.optional(), 'opus-5.6': modelRate.optional(), 'haiku-5.5': modelRate.optional(), 'fable-5.2': modelRate.optional(), 'deepseek-v4-flash-vision': modelRate.optional(), 'gemini-nano-banana-3': modelRate.optional(), 'muse-ember-1.1': modelRate.optional(), 'opus-5': modelRate }).strict(),
        openai: z.object({ 'gpt-5.3-codex': sourcedModelRate }).strict(),
        sandbox: z
          .object({ cpuUsdPerHour: usd, memUsdPerGbHour: usd, dataTransferUsdPerGb: usd })
          .strict(),
      })
      .strict(),
    /** Seed median cost of one run by model tier, until a tenant's own ledger medians replace it. */
    medianCostPerRunSeedUsd: z.object({ haiku: usd, sonnet: usd, opus: usd }).strict(),
    caps: z.object({ perSpawnUsd: usd, featureUsd: usd, smallUsd: usd, maxFixRounds: count }).strict(),
    /**
     * D#483 S5-e1: the default margin an envelope adds to the priced estimate, in percent (0 to 500, the same bound the margin setting will have).
     * Optional: data that predates it loads, and a missing figure means the pre-fill is the bare estimate (fail closed, never a made-up margin).
     */
    envelope: z
      .object({
        defaultMarginPct: z.number().finite().min(0).max(500),
        /**
         * How many fix rounds an item's limit is sized to cover (each is one more executor, code-reviewer and acceptance-tester run). Optional; absent means 1.
         * Distinct from `caps.maxFixRounds`, which is the most the pipeline allows, not what a typical item uses.
         */
        expectedFixRounds: z.number().int().min(0).max(10).optional(),
      })
      .strict()
      .optional(),
    /**
     * D#483 S4-b: the discovery and verification limits. Optional, and a missing block means discovery and verification are OFF for every
     * repo (fail closed, reported as `discovery_unconfigured`); no figure has a default. `perRepoDailyUsd` caps one repo's discovery and
     * verifier spend per day, `verifyPerProposalUsd` is the most one verification may reserve, and `externalVerifiesPerRepoPerDay` is how
     * many proposals from outside authors one repo may have checked in a day (0 checks none). D#483 S4-f3: `analysisPerRunUsd` (optional) is the most one
     * docs-and-code analysis run may reserve; without it analysis is OFF (`analysis_unconfigured`) and verification is unaffected.
     * D#749 V3c: `deployVerifyPerRunUsd` (optional) is the most one post-merge tester job may reserve; without it that stage starts no job (`deploy_verify_unconfigured`).
     * `deployVerifyPerRepoDailyUsd` (optional) is that stage's OWN per-repository daily cap, counted over the tester's runs only (the shared `perRepoDailyUsd` is the claim verifier's and
     * analysis's, counted over their runs only, so one repository's day is bounded by the two caps added); without it the stage is off the same way, and a per-run figure above it is refused (`deploy_verify_run_over_daily`) because no job could ever start.
     * D#6: `deployVerifyPerRepoDailyRuns` (optional) is how many tester jobs one repository may start in a UTC day; without it the reader answers 30.
     */
    discovery: z
      .object({
        perRepoDailyUsd: z.number().finite().positive(),
        verifyPerProposalUsd: z.number().finite().positive(),
        externalVerifiesPerRepoPerDay: count,
        analysisPerRunUsd: z.number().finite().positive().optional(),
        deployVerifyPerRunUsd: z.number().finite().positive().optional(),
        deployVerifyPerRepoDailyUsd: z.number().finite().positive().optional(),
        deployVerifyPerRepoDailyRuns: count.optional(),
      })
      .strict()
      .optional(),
    /**
     * D#483 S5-k3b: how many sandboxes our hosted sandbox plan lets run at once (the provider's concurrent-sandbox limit). Optional so data that predates it
     * loads; the reader throws when it is missing, there is no number in code to fall back to. `provisional` and `source` say where the figure came from.
     */
    capacity: z
      .object({ hostedSandboxConcurrency: z.number().int().positive(), provisional: z.boolean(), source: z.string().min(1) })
      .strict()
      .optional(),
    /**
     * D#597 CC-5c: the assistant's per-conversation dollar cap (`assistant.conversation_cap_usd`). Optional so data that predates it loads; a
     * missing block means the assistant is unavailable (`assistant_unconfigured`), there is no default figure and no setting that stands in.
     */
    assistant: z.object({ conversation_cap_usd: z.number().finite().positive() }).strict().optional(),
  })
  .strict();

export type PlanData = z.infer<typeof planDataSchema>;

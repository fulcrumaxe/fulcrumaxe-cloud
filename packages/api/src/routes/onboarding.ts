import { z } from "zod";
import { SANDBOX_PINNED_VCPUS, PINNED_MEMORY_MB, computeComputeUsd } from "@fx/spend";
import { ONBOARDING_STEPS, getOnboarding } from "@fx/core/src/onboarding/progress.js";
import { SURVEY_FAILURE_REASONS } from "@fulcrumaxe/runner-protocol";
import { ENGINE_STEPS, FAILURE_REASONS, SETUP_PHASES, SETUP_STATES, TRACKS, chooseTrack } from "@fx/core/src/onboarding/engineTrack.js";
import { PREFLIGHT_CODES } from "@fulcrumaxe/runner-protocol";
import { readMachineFacts } from "@fx/runner-cloud";
import { enginePlanOffered } from "@fx/billing";
import { getSurfaces, surfaceFlags } from "@fx/features/src/surfaceRead.js";
import { PLAN_GATES } from "@fx/core/src/onboarding/engineCoverage.js";
import {
  PreviewExistsError as ServicePreviewExistsError,
  PreviewCapNotConfirmedError as ServiceCapNotConfirmedError,
  PreviewCapacityError as ServiceCapacityError,
  PreviewInstallLimitError as ServiceInstallLimitError,
  PreviewNoModelKeyError as ServiceNoModelKeyError,
  PreviewUnavailableError as ServiceUnavailableError,
  getLatestPreview,
  getPreviewProgress,
  requestPreview,
} from "@fx/core/src/onboarding/preview.js";
import { OUTCOMES, STAGE_IDS } from "@fx/core/src/onboarding/previewProgress.js";
import type { RouteContext, RouteEntry } from "../registry.js";
import {
  ModelKeyRequiredError,
  PreviewAlreadyRequestedError,
  PreviewCapNotConfirmedError,
  PreviewCapacityReachedError,
  PreviewInstallLimitReachedError,
  PreviewUnavailableError,
} from "../errors.js";
import { runActionDeps } from "./run-actions.js";

/**
 * D#31 API-9 seams, installed by apps/web's catch-all (like `runActionDeps`).
 * `previewAvailable` stays false until the worker can really run a preview, so POST answers 503 until then.
 * `projectPreviewResult` turns a succeeded run's envelope into the customer-facing result; @fx/api does not
 * import the pipeline, so it is injected. Null leaves `result` null.
 */
export const onboardingDeps: {
  previewAvailable: () => boolean;
  /** The operator decision for an account (apps/web installs it); null: no account is an operator. */
  isOperatorAccount: ((accountId: string) => boolean) | null;
  projectPreviewResult: ((envelope: unknown) => unknown) | null;
} = {
  previewAvailable: () => false,
  isOperatorAccount: null,
  projectPreviewResult: null,
};

const serviceCtx = (ctx: RouteContext) => ({ pool: ctx.pool, principal: ctx.principal });

const pipelineStepsSchema = z.array(z.object({ step: z.enum(ONBOARDING_STEPS), completed_at: z.string().nullable(), skipped: z.boolean() }));
const engineStepsSchema = z.array(
  z.object({
    step: z.enum(ENGINE_STEPS),
    state: z.enum(["done", "active", "pending", "failed"]),
    completed_at: z.string().nullable(),
    tier: z.enum(["microvm", "standard"]).nullable(),
    kvm: z.enum(["present", "absent"]).optional(),
    helper_missing: z.literal(true).optional(),
    plan_gate: z.enum(PLAN_GATES as [string, ...string[]]).optional(),
    engines: z.object({ quantity: z.number().int(), live: z.number().int() }).optional(),
    // D#845 ON-21b: the preflight codes that are not ok, only members of the closed set, each with its one fixed line. Left out when the machine did not say.
    preflight: z.array(z.object({ code: z.enum(PREFLIGHT_CODES), fix: z.string() })).optional(),
    // D#845 ON-20b: install step only, from the account's active setup that holds an install pull request.
    setup_id: z.string().uuid().optional(),
    pr_number: z.number().int().positive().optional(),
    pr_state: z.enum(["open", "merged", "closed"]).optional(),
    // Bug 7: install step only, true when the person kept the engine already in the repository (no install, no pull request).
    adopted: z.literal(true).optional(),
    // D#845 ON-17a2s: machine step only, whole GB to one decimal, left out when the machine never reported its load.
    mem_free_gb: z.number().nonnegative().optional(),
    // `reason` only on a `bundle_refused` failure, one closed word.
    failure: z.object({ code: z.string(), at: z.string(), reason: z.enum(FAILURE_REASONS).optional(), path: z.string().min(1).max(200).optional() }).nullable(),
  }),
);
const engineSetupSchema = z.object({ id: z.string().uuid(), phase: z.enum(SETUP_PHASES), state: z.enum(SETUP_STATES), survey_run_id: z.string().uuid().nullable(), repo_id: z.string().uuid(), kind: z.enum(["existing", "new"]), failure_reason: z.enum(SURVEY_FAILURE_REASONS).nullable() }).nullable();
const onboardingSchema = z.object({
  started_at: z.string(),
  steps: pipelineStepsSchema,
  tracks: z.tuple([
    z.object({ track: z.literal("pipeline"), steps: pipelineStepsSchema, chosen_at: z.string().nullable(), offered: z.boolean() }),
    z.object({ track: z.literal("engine"), steps: engineStepsSchema, chosen_at: z.string().nullable(), setup: engineSetupSchema, offered: z.boolean() }),
  ]),
});
const trackBodySchema = z.strictObject({ track: z.enum(TRACKS) });
const trackResultSchema = z.object({ track: z.enum(TRACKS), chosen_at: z.string(), created: z.boolean() });

const requestBodySchema = z.strictObject({ repo_id: z.string().uuid(), confirm_model_cap_usd: z.number() });
const acceptedSchema = z.object({
  preview_id: z.string().uuid(),
  action_id: z.string().uuid(),
  state: z.string(),
});

const previewResultSchema = z.union([
  z.object({
    issues: z
      .array(z.object({ number: z.number().int(), title: z.string(), category: z.string(), expected_model_usd: z.number() }))
      .max(50),
    sample_spec: z.object({ issue_number: z.number().int(), body: z.string() }),
  }),
  z.object({ error: z.literal("invalid_output") }),
]);
const previewSchema = z.object({
  preview_id: z.string().uuid(),
  state: z.enum(["requested", "running", "finished", "void"]),
  repo_id: z.string().uuid(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  result: previewResultSchema.nullable(),
  void_reason: z.string().nullable(),
  run_status: z.string().nullable(),
});
const progressSchema = z.object({
  server_time: z.string(),
  outcome: z.enum(OUTCOMES),
  reason: z.string().nullable(),
  slow: z.boolean(),
  slot_freed: z.boolean(),
  elapsed_seconds: z.number().int().nullable(),
  repo_name: z.string().nullable(),
  stages: z.array(z.object({ id: z.enum(STAGE_IDS), status: z.enum(["done", "active", "pending", "failed"]), at: z.string().nullable() })),
  feed: z.array(z.object({ seq: z.number().int(), at: z.string(), text: z.string() })).max(30),
  numbers: z.object({
    files_read: z.number().int(),
    compute: z.object({ usd: z.number(), basis: z.enum(["none", "estimate", "recorded"]), cap_usd: z.number() }),
    model: z.object({ whose: z.enum(["operator", "ai_gateway", "anthropic", "customer"]), usd: z.number().nullable() }),
  }),
});
const latestPreviewSchema = z.object({ preview: previewSchema.nullable(), progress: progressSchema.nullable() });

/** Our sandbox cost for a number of seconds, at the sandbox size every run is created with. */
const estimateComputeUsd = (seconds: number): number => computeComputeUsd(seconds, SANDBOX_PINNED_VCPUS, PINNED_MEMORY_MB / 1024);

/** The service's typed refusals become the API's own errors; anything else (NotFound, Forbidden, a fault) passes through. */
function mapPreviewError(err: unknown): never {
  if (err instanceof ServiceUnavailableError) throw new PreviewUnavailableError();
  if (err instanceof ServiceCapNotConfirmedError) throw new PreviewCapNotConfirmedError();
  if (err instanceof ServiceNoModelKeyError) throw new ModelKeyRequiredError();
  if (err instanceof ServiceCapacityError) throw new PreviewCapacityReachedError();
  if (err instanceof ServicePreviewExistsError) throw new PreviewAlreadyRequestedError();
  if (err instanceof ServiceInstallLimitError) throw new PreviewInstallLimitReachedError();
  throw err;
}

export const onboardingRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/onboarding",
    operationId: "getOnboarding",
    summary: "Where the account is in onboarding",
    description:
      "Session only; a token is refused. Always six steps in order (`model_key`, `readonly_app`, `preview`, `pay`, `write_app`, `first_pr`); " +
      "`completed_at` is a server time, or null while the step is open. `skipped` is true for a step that is not open but was never done: the free `preview` once the plan is chosen without one (it then has no time; a preview that finishes later turns it into a done step with its real time). Choosing a plan does not wait for any earlier step. Works for an account that has not subscribed yet. " +
      "`model_key` and `readonly_app` follow the current state, so they reopen when the model key is removed or stops working, or when the read-only GitHub App is uninstalled or suspended; the other steps are milestones that stay done. " +
      "`steps` is the pipeline track and is also `tracks[0].steps`. `tracks` lists the pipeline track, then the engine track (`machine`, `claude`, `github_app`, `project`, `plan`, `install`, `live`), each with `chosen_at` (null until the person chooses it) and `offered`: false on the pipeline track when this account's workspace has no pipeline (the track is then not shown, and choosing it answers 404 `surface_off`); the engine track is always offered. " +
      "Every engine step is derived from current rows on each read: `state` is `done`, `failed` (a stored failure for that step while its source is still false; it clears when the source turns true), `active` (the first step not done) or `pending`. `tier` is on `machine` only. `plan_gate` is on `project` only, when the Engine plan does not cover one more engine: `plan_required`, `engine_quantity`, `plan_ended` (the plan ended, payment failed past its grace, or the subscription is not paying), `account_held` (a platform hold or a partner suspension; an owner's own pause is not one) or `unavailable` (the plan cannot be bought right now); it is derived on every read. `engines` (also on `project` only) is `{ quantity, live }`: the engines the plan pays for and the engines live now, present once the plan has a quantity. `install` also carries `setup_id`, `pr_number` and `pr_state` (`open`, `merged` or `closed`) from the account's active setup that holds an install pull request, and none of the three when no setup does. The `machine` step also carries `mem_free_gb` (the free memory the account's latest-heard machine reported, in GB to one decimal; left out when it never reported its load). A `bundle_refused` failure also carries `failure.reason`, one of `size`, `symlink`, `path` or `workflow`. The engine track also carries `setup`: `{ id, phase, state, survey_run_id, repo_id, kind, failure_reason }` of the account's one live setup (any phase but `done` or `removed`), else null. `failure_reason` is null except on a setup at the survey that failed, where it is one of `output_invalid`, `output_too_large`, `no_output`, `workspace_written`, `run_failed`, `runner_lost`, `refused_at_admit`, `cancelled` or `deadline` (a closed word, never text).",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    responseSchema: onboardingSchema,
    extraResponses: { "403": "Error `session_required` (a token) or `insufficient_role` (below admin)." },
    handler: async (ctx) => {
      const progress = await getOnboarding(serviceCtx(ctx), { readMachineFacts: (accountId, userId) => readMachineFacts({ appUserPool: ctx.pool }, accountId, userId), enginePlanOffered: enginePlanOffered() });
      // D#893: the pipeline track is offered only where the pipeline surface is on. getSurfaces falls back to the catalogue defaults
      // for the deploy environment when the stored state cannot be read, so a failed read never offers a track that is off.
      const pipelineOffered = surfaceFlags(await getSurfaces(ctx.pool, ctx.principal.accountId)).pipeline === true;
      const [pipeline, engine] = progress.tracks;
      return { ...progress, tracks: [{ ...pipeline, offered: pipelineOffered }, { ...engine, offered: true }] };
    },
  },
  {
    method: "PUT",
    path: "/api/v1/onboarding/track",
    operationId: "putOnboardingTrack",
    summary: "Choose an onboarding track",
    description:
      "Session only, owner or admin; a token is refused. Body `{ track }`, `engine` or `pipeline`. Both may be chosen. Choosing a track already chosen changes nothing and writes no audit row (`created` is false); a new choice writes `onboarding.track_chosen`. Answers `{ track, chosen_at, created }`.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    bodySchema: trackBodySchema,
    responseSchema: trackResultSchema,
    extraResponses: { "403": "Error `session_required` (a token) or `insufficient_role` (below admin).", "422": "A body that does not validate." },
    handler: (ctx, input) => chooseTrack(serviceCtx(ctx), (input.body as z.infer<typeof trackBodySchema>).track),
  },
  {
    method: "POST",
    path: "/api/v1/onboarding/preview",
    operationId: "requestPreview",
    summary: "Ask for the account's one read-only preview run",
    description:
      "Session only, owner or admin; a token is refused. `Idempotency-Key` is required. The body must repeat the model spending cap (20 USD) so the customer has seen it. " +
      "Answers 202 `{ preview_id, action_id, state }`; read progress with `GET /api/v1/onboarding/preview`. " +
      "The same key and body replays the first answer (with `Idempotent-Replayed: true`) and starts nothing more. Runs on a repo of the read-only app.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "required",
    startsRun: true,
    rateClass: "write",
    bodySchema: requestBodySchema,
    responseSchema: acceptedSchema,
    successStatus: 202,
    extraResponses: {
      "403": "Error `session_required` (a token) or `insufficient_role` (below admin).",
      "404": "Error `not_found`: the repo is missing, belongs to another account, or is not on the read-only app.",
      "409": "Error `model_key_required` (no working model connection), `preview_capacity` (today's allowance is used up) `preview_exists` (a preview was already requested) or `preview_install_limit` (this GitHub installation or owner already used its free preview in the last 30 days).",
      "422": "Error `preview_cap_not_confirmed` (the cap must equal 20), `idempotency_key_reused`, or a body that does not validate.",
      "503": "Error `preview_unavailable`: previews cannot run yet. Nothing is written.",
    },
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof requestBodySchema>;
      const signal = runActionDeps.getRunActionSignal();
      if (!signal) throw new PreviewUnavailableError();
      const result = await requestPreview(
        serviceCtx(ctx),
        { repoId: body.repo_id, confirmModelCapUsd: body.confirm_model_cap_usd, idempotencyKey: ctx.idempotencyKey || undefined },
        { signal, available: () => onboardingDeps.previewAvailable(), isOperatorAccount: (id) => onboardingDeps.isOperatorAccount?.(id) === true },
      ).catch(mapPreviewError);
      if (result.replayed) ctx.markReplayed?.();
      return { preview_id: result.previewId, action_id: result.actionId, state: result.state };
    },
  },
  {
    method: "GET",
    path: "/api/v1/onboarding/preview",
    operationId: "getOnboardingPreview",
    summary: "The account's newest preview",
    description:
      "Session only, owner or admin. Answers `{ preview, progress }` with the newest preview, void ones included (`void_reason` says why), or `{ preview: null, progress: null }` when there is none. " +
      "`progress` is the live view of that preview: the `outcome` (one name per screen), the seven `stages` (queued, sandbox, clone, read, plan, write, done) marked only from what the run recorded, a `feed` of at most 30 short activity lines built by the server from fixed templates (never model text, file contents, command output, tokens or URLs), " +
      "and honest `numbers`: files read, sandbox compute (our cost, an `estimate` while running and `recorded` once the ledger has it) and model usage labelled by whose it is. `server_time` is the clock to measure `elapsed_seconds` against. The read is bounded and writes nothing. " +
      "`result` is model output derived from repository text: show it as plain text only. It is null until the run has succeeded, and `{ error: \"invalid_output\" }` when the output failed its checks.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    responseSchema: latestPreviewSchema,
    extraResponses: { "403": "Error `session_required` (a token) or `insufficient_role` (below admin)." },
    async handler(ctx) {
      const project = onboardingDeps.projectPreviewResult;
      const preview = await getLatestPreview(serviceCtx(ctx), project ? { projectResult: project } : {});
      if (!preview) return { preview: null, progress: null };
      const progress = await getPreviewProgress(serviceCtx(ctx), preview.preview_id, {
        isOperatorAccount: (id) => onboardingDeps.isOperatorAccount?.(id) === true,
        estimateComputeUsd,
      });
      return { preview, progress };
    },
  },
];

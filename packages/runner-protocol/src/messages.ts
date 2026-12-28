/**
 * The messages a runner sends to the cloud. Every schema is strict, and none has a field that could carry a
 * credential (test/messages.test.ts walks every schema). The fields are the smallest set the protocol needs; a later
 * change may add a field but never remove or rename one.
 */
import { z } from "zod";
import { isDetailPath, isDetailRef } from "./detailRules.js";
import { CONTEXT_MAX_COUNT, CONTEXT_MAX_TOOL_CALLS, CONTEXT_SECTION_CODES, CONTEXT_TOOL_ENUM, CONTEXT_TRIMMED_REASONS } from "./contextLedger.js";
import { CONTEXT_WINDOW_MAX_TOKENS } from "./contextLevers.js";
import { MAX_ENVELOPE_INPUT_BYTES } from "./envelope.js";
import { MEMORY_HIDDEN_CLASS, MEMORY_KEPT_JOINER } from "./memoryText.js";
import { DeployOrderClaimMessage, DeployOrderReportMessage } from "./deployOrder.js";
import { ENGINE_BRIDGE_CAPABILITY, ENGINE_LEASE_HELLO_CAPABILITY, ENGINE_MIGRATE_LAYOUT_CAPABILITY, MEM_RESTORE_CAPABILITY, MEM_SYNC_CAPABILITY, PROJECT_SETUP_CAPABILITY, HEARTBEAT_INVENTORY_HELLO_CAPABILITY, RUNNER_CAPABILITIES, SANDBOX_COMMAND_CAPABILITY, SESSION_ID_PATTERN, SURVEY_CAPABILITY, SURVEY_PUBLIC_CAPABILITY } from "./job.js";
import { MachineCommandAcks } from "./machineCommands.js";
import { SandboxCommandAcks } from "./sandboxCommands.js";
import { PREFLIGHT_CODES } from "./preflight.js";

/** The isolation tiers a runner can report. Display only. There is no "none". */
export const ISOLATION_TIERS = ["microvm", "vm_container", "container", "host_sandbox"] as const;
export const IsolationTier = z.enum(ISOLATION_TIERS);
export type IsolationTier = z.infer<typeof IsolationTier>;

/** Where the model credential lives. A mode, never a secret. */
export const CREDENTIAL_MODES = ["subscription", "api_key"] as const;
export const CredentialMode = z.enum(CREDENTIAL_MODES);
export type CredentialMode = z.infer<typeof CredentialMode>;

const uuid = z.string().uuid();
/** Every integer on the wire is a safe integer, so arithmetic on it is exact. */
const safeInt = z.number().int().safe();
/** The most tokens one `usage` event may carry; the database function that adds them refuses more (migration 0768). */
export const USAGE_TOKENS_MAX = 1_000_000_000_000;
const leaseGeneration = safeInt.min(0);

/** An Ed25519 public key as a JWK (RFC 8037). Strict parsing refuses the private member `d`. */
export const Ed25519PublicJwk = z.object({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export type Ed25519PublicJwk = z.infer<typeof Ed25519PublicJwk>;

/** At most this many events travel in one `events` message. */
export const MAX_EVENTS_PER_BATCH = 100;

/** What a runner may say about its progress: metadata only, with no field for model text, tool output or file content. */
export const LOCAL_ONLY_EVENT_TYPES = ["tool_use", "file_changed", "command_exit", "usage", "usage_limit_reached", "credential_mismatch", "engine_version", "run_ended", "taken_over", "stage"] as const;

/**
 * D#6 C42-1 (additive under C8 section 6; the cloud first): what a `tool_use` may say about itself beyond the tool's name, the same coarse
 * record a sandbox run keeps. `path` is repo-relative, `pattern` a short search term, `command` a shell command's first line. The runner
 * sends a command only when it holds nothing that looks like a credential, and the cloud checks it again before it stores anything.
 */
export const ACTIVITY_TOOLS = ["read", "list", "search", "test", "command"] as const;
export const ACTIVITY_LIMITS = { maxPathChars: 90, maxPatternChars: 40, maxCommandChars: 200 } as const;
const printable = /^[^\u0000-\u001f\u007f]+$/;
export const ActivityField = z
  .object({
    tool: z.enum(ACTIVITY_TOOLS),
    path: z.string().min(1).max(ACTIVITY_LIMITS.maxPathChars).regex(printable).optional(),
    pattern: z.string().min(1).max(ACTIVITY_LIMITS.maxPatternChars).regex(printable).optional(),
    command: z.string().min(1).max(ACTIVITY_LIMITS.maxCommandChars).regex(printable).optional(),
  })
  .strict();
export type ActivityField = z.infer<typeof ActivityField>;

/**
 * Why a project's dependencies can never be installed from the commit, as the cloud sandbox marks it (`deps_*` causes). A runner sends one as its only dependency mark, and the
 * cloud records it together with `deps_install_failed`. A test keeps this list equal to the platform's own.
 */
export const RUNNER_DEPS_CAUSES = ["deps_yarn", "deps_bun", "deps_shrinkwrap", "deps_lockfile_subfolder", "deps_lockfile_linked", "deps_lockfile_oversized", "deps_lockfile_missing", "deps_project_unchecked", "deps_other_server"] as const;
/** The dependency marks a cloud from before them refuses, with the whole batch they are in; a runner then drops them and sends the rest. */
export const RUNNER_NEWER_STAGES = ["deps_none", ...RUNNER_DEPS_CAUSES] as const;
/** D#6 C42-1: the stages a runner marks, once each per run. `base_updated`: the runner merged the default branch into the branch a fix round continues, before the agent started. `workspace_ready` is stored as the sandbox runs' `sandbox_ready`. A run sends at most one dependency mark: `deps_installed`, `deps_install_failed`, `deps_none` (nothing to install) or one cause. */
export const RUNNER_STAGES = ["workspace_ready", "cloned", "deps_installed", "deps_install_failed", ...RUNNER_NEWER_STAGES, "base_updated", "writing_result"] as const;
export const RunnerStage = z.enum(RUNNER_STAGES);
export type RunnerStage = z.infer<typeof RunnerStage>;

/**
 * D#6 R4a-2 (correction C24 section 1; additive under C8 section 6): why the runner ended a run it refused or could not finish. A
 * closed set, and the only thing a `run_ended` event says: no job content, no error text. Each reason has a closed `detail` set
 * where C24 gives one, and none otherwise (`DETAILS_OF_RUN_ENDED` maps a reason to its set; an empty set means "no detail").
 */
export const RUN_ENDED_REASONS = ["job_refused", "repo_not_private", "agent_failed", "wall_clock", "runner_setup", "runner_shutdown", "push_rejected", "handed_off", "check_failed", "resource_limit", "turn_limit"] as const;
export const RunEndedReason = z.enum(RUN_ENDED_REASONS);
export type RunEndedReason = z.infer<typeof RunEndedReason>;

export const JOB_REFUSED_DETAILS = ["job_signature_invalid", "run_id_mismatch", "duplicate_job", "unknown_role", "task_prompt_hash_mismatch", "role_card_hash_mismatch", "role_tools_mismatch", "continues_wrong_role", "review_sha_missing", "review_wrong_role", "sandbox_allowance_forbidden", "engine_required", "job_binding_invalid"] as const;
export const RUNNER_SETUP_DETAILS = [
  "sandbox_unavailable",
  "claude_binary_missing",
  "claude_version_unsupported",
  "claude_flags_unsupported",
  "auth_missing",
  "bad_start_options",
  "no_init_line",
  "permission_mode_forced",
  // D#6 R4a-3b (C25 section 1.4): a fix round's branch was gone at prepare or before the push.
  "continuation_branch_missing",
  "other",
  // D#6 R5a-2b (C27 section 4.5; additive under C8 section 6): the cloud-verified path (path A) could not start or finish its pushes.
  // `push_too_large` is the only detail that comes with a `size_mb`.
  "git_proxy_unpinned",
  "git_ticket_refused",
  "path_a_no_mirror",
  "clone_limited",
  "push_too_large",
  "push_incomplete",
  // The job's `model_hint` is not a price-table id the runner can map to a CLI model name (see `cliModels.ts`). Refused before any process starts.
  "model_unsupported",
  // D#6 R4d-2 (C32 section 3; additive under C8 section 6): every code the daemon's git path can fail a run with used to be sent as `other`.
  // The cloud must accept these before a runner sends them (the event is strict, with an enum), so the cloud deploys first.
  "push_ref_refused",
  "snapshot_refused",
  "push_failed",
  "mirror_failed",
  "mirror_dir_insecure",
  "git_version_unsupported",
  "workspace_failed",
  "workspace_git_refused",
  "head_not_from_base",
  "sandbox_stub_committed",
  // D#6 R4d-4 (C33; additive under C8 section 6): the commit a review job names is not on any branch of the runner's copy of the repository. The cloud deploys first.
  "review_sha_not_in_mirror",
  // D#6 R5b-3 (C38 section 1; additive under C8 section 6): an api_key runner's key file is missing or unusable when a job starts. The cloud deploys first.
  "api_key_not_configured",
  // D#600 CX-4b (additive under C8 section 6; the cloud deploys first): the files a cut prompt points at could not be written, so the run did not start with a marker that leads nowhere.
  "context_spill_unwritable",
  // The shell sandbox could not start a Bash call under this job's rules (bubblewrap refused a no-op before the agent began). Additive under C8 section 6; the cloud deploys first.
  "sandbox_unusable",
  // The cloud answered the git ticket request with 503 not_configured: it has no ticket key. The runner is fine; the cloud side needs setting up. Additive under C8 section 6; the cloud deploys first.
  "git_ticket_unavailable",
  // D#749 V2b (additive under C8 section 6; the cloud deploys first): a browser job (the deploy verifier) was claimed on a machine whose Chrome is not up, the Claude in Chrome extension is not connected, or no test account is configured. The run ended before the agent began.
  "browser_not_connected",
  // Bug 135 part 2 (additive under C8 section 6; the cloud deploys first): a researcher job reached a runner whose owner has not turned its web access on (or that runs the microVM engine, which has no web-only job): the run ended before anything started.
  "researcher_web_off",
  // The branch a fix round continues is behind the default branch and the merge conflicts: the run ended before the agent started and no check was spent on a stale base. Additive under C8 section 6; the cloud deploys first.
  "base_conflict",
  // D#749 (additive under C8 section 6; the cloud deploys first): the three named ends of a playwright deploy verifier job that could not check anything. `verify_signin_missing`: the
  // saved sign-in of `fx-runner verify-login` is missing, unsafe, expired or of another site, so the job ended before the agent began. `verify_browser_unavailable`: the CLI reported
  // the runner's `fxverify` browser server down at its init line, so the job ended before the model's first turn. `verify_answer_missing`: the model's turn ended without the server
  // accepting an answer (no `answer.json`), so there is nothing to judge; the model's own text is never taken in its place.
  "verify_signin_missing",
  "verify_browser_unavailable",
  "verify_answer_missing",
  // D#587 B-5b-3b (protocol 27; additive under C8 section 6; the cloud deploys first): the six ways a job in a microVM can end without a result. Closed words, never a path, id, command or error text.
  "vm_admission_refused",
  "vm_boot_failed",
  "vm_egress_unavailable",
  "vm_token_delivery_failed",
  "vm_workspace_failed",
  "vm_teardown_incomplete",
  // D#845 ON-10c (additive under C8 section 6; the cloud deploys first): a project survey run left the working copy changed (a commit, an edit or a new file), so its answer was dropped. Only a survey run ends this way.
  "workspace_written",
  // A check-only job found the branch at another commit than the one it was ordered for, so nothing was run. Additive under C8 section 6; the cloud deploys first.
  "head_moved",
] as const;
/**
 * D#599 HO-1 (additive under C8 section 6; the cloud deploys first): how a handed-off run ended its side of the move. `pushed`: the
 * checkpoint's commit reached the run branch. `push_failed`: it did not, and the cloud continues from the branch head it reads itself.
 * `deadline`: the checkpoint did not finish in time. Fixed words only; the note travels in the existing checkpoint event, not here.
 */
export const HANDED_OFF_DETAILS = ["pushed", "push_failed", "deadline"] as const;
// `push_failed` is already a runner_setup code; the event's detail enum lists each word once.
// D#6 R-CHK-2 (C47): the run ended because its repository's approved check did not pass. The one detail, `check_no_dev_shell`, says the check needs the dev shell and none was built; the
// check was not run. The result itself (exit code, duration, timed-out flag, summary) travels on `done` as `check`, never on this event.
export const CHECK_FAILED_DETAILS = ["check_no_dev_shell"] as const;
export const RUN_ENDED_DETAILS = [...JOB_REFUSED_DETAILS, ...RUNNER_SETUP_DETAILS, "pushed", "deadline", ...CHECK_FAILED_DETAILS] as const;
export type RunEndedDetail = (typeof RUN_ENDED_DETAILS)[number];

/** D#6 R5a-2b (C27 section 4.5): the size of the largest commit, in whole MB, rounded up. Over the proxy's 4 MB push limit, so it starts at 5. */
export const PUSH_TOO_LARGE_SIZE_MB = { min: 5, max: 10_000 } as const;

/**
 * D#6 CARD-OOM-CAUSE-WORDS (additive under C8 section 6): the memory cap, in bytes, the job's scope ran under, on a `run_ended` `resource_limit` only. A positive whole number up to one TiB.
 * The runner sends it only to a cloud whose hello kept the `memory_limit_v1` capability (an older cloud's strict parse would refuse the key); an older runner sends none and the card keeps its plain sentence.
 */
export const MEMORY_LIMIT_BYTES = { min: 1, max: 2 ** 40 } as const;

export const DETAILS_OF_RUN_ENDED: Record<RunEndedReason, readonly RunEndedDetail[]> = {
  job_refused: JOB_REFUSED_DETAILS,
  repo_not_private: [],
  agent_failed: [],
  wall_clock: [],
  runner_setup: RUNNER_SETUP_DETAILS,
  runner_shutdown: [],
  // D#6 R4a-3b (C25 section 1.4): the push to a fix round's branch was rejected because the branch moved while the agent worked. No detail.
  push_rejected: [],
  // D#599 HO-1: the run stopped at a checkpoint so the other side can continue it. See `HANDED_OFF_DETAILS`.
  handed_off: HANDED_OFF_DETAILS,
  check_failed: CHECK_FAILED_DETAILS,
  // D#6 RUNNER-AGENT-NO-FULLCHECK (additive under C8 section 6; the cloud deploys first): the job's own memory limit ended the agent (the kernel's OOM killer in the job's
  // scope, C43-5). It used to be sent as `agent_failed`, which read as the agent giving up. No detail: the budget is the runner's own setting.
  resource_limit: [],
  // The job's turn limit (`--max-turns`) stopped the agent. A cloud that predates the reason refuses the batch, and the runner then sends `agent_failed` (daemon/lease.ts). No detail.
  turn_limit: [],
};

const TAKEN_OVER_FORBIDDEN = ["tool_name", "file_path", "exit_code", "duration_ms", "engine_version", "usage", "reset_at", "reason", "detail", "size_mb", "activity", "stage"] as const;

// D#599 HO-1: a handed-off `run_ended` is a reason and one fixed word, as `taken_over` is a timestamp. Every other event field is refused on it.
const HANDED_OFF_FORBIDDEN = ["tool_name", "file_path", "exit_code", "duration_ms", "engine_version", "usage", "reset_at", "size_mb", "activity", "stage"] as const;

const STAGE_FORBIDDEN = ["tool_name", "file_path", "exit_code", "duration_ms", "engine_version", "usage", "reset_at", "reason", "detail", "size_mb"] as const;

export const LocalOnlyEvent = z
  .object({
    seq: safeInt.min(0),
    ts: z.string().datetime(),
    type: z.enum(LOCAL_ONLY_EVENT_TYPES),
    tool_name: z.string().regex(/^[A-Za-z0-9_:.-]{1,64}$/).optional(),
    file_path: z.string().min(1).max(512).regex(/^[^\u0000-\u001f\u007f]+$/).optional(),
    exit_code: safeInt.optional(),
    duration_ms: safeInt.min(0).optional(),
    // The agent build that ran (a plain dotted version, so there is no room for anything else). Set on `engine_version` events.
    engine_version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/).optional(),
    // Display only; the cloud settles no money against it. `input` and `output` count model tokens (the name avoids
    // the word G1 reserves for credentials).
    // D#6 R2b-5a (C32 section 5.3; additive under C8 section 6, the cloud first): `cache_read` and `cache_write` are the cache token counts, which the CLI's `input` leaves out. An older runner sends neither.
    // `usd` is the runner's own figure; the cloud never stores or sums it and recomputes the API-equivalent from the token counts.
    usage: z
      .object({
        input: safeInt.min(0).max(USAGE_TOKENS_MAX).optional(),
        output: safeInt.min(0).max(USAGE_TOKENS_MAX).optional(),
        cache_read: safeInt.min(0).max(USAGE_TOKENS_MAX).optional(),
        cache_write: safeInt.min(0).max(USAGE_TOKENS_MAX).optional(),
        usd: z.number().min(0).finite().optional(),
      })
      .strict()
      .optional(),
    // D#6 R2b-3 (comment 27 item 7; additive under C8 section 6): when the plan's usage limit resets, on a `usage_limit_reached`
    // event only. Display data: the follow-up run becomes claimable from it, and a false value only affects the tenant that sent it.
    reset_at: z.string().datetime().optional(),
    // D#6 R4a-2 (C24 section 1), on a `run_ended` event only: why the run ended, and for two reasons which closed code. Neither holds job content.
    reason: RunEndedReason.optional(),
    detail: z.enum(RUN_ENDED_DETAILS).optional(),
    // D#6 R5a-2b (C27 section 4.5), on a `run_ended` event with detail `push_too_large` only: the largest commit's size in whole MB.
    size_mb: safeInt.min(PUSH_TOO_LARGE_SIZE_MB.min).max(PUSH_TOO_LARGE_SIZE_MB.max).optional(),
    // D#6 CARD-OOM-CAUSE-WORDS, on a `run_ended` `resource_limit` event only: the job's memory cap in bytes (see `MEMORY_LIMIT_BYTES`).
    memory_limit_bytes: safeInt.min(MEMORY_LIMIT_BYTES.min).max(MEMORY_LIMIT_BYTES.max).optional(),
    // D#6 C42-1 (additive under C8 section 6): what a tool use did (`tool_use` only) and which stage a `stage` event marks (that type only).
    activity: ActivityField.optional(),
    stage: RunnerStage.optional(),
  })
  .strict()
  .superRefine((event, ctx) => {
    if (event.activity !== undefined && event.type !== "tool_use") ctx.addIssue({ code: z.ZodIssueCode.custom, message: "activity belongs to tool_use only", path: ["activity"] });
    if (event.type === "stage") {
      if (event.stage === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a stage event names its stage", path: ["stage"] });
      for (const field of STAGE_FORBIDDEN) if (event[field] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a stage event carries no field but seq, ts and stage", path: [field] });
    } else if (event.stage !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "stage belongs to the stage event only", path: ["stage"] });
    if (event.size_mb !== undefined && !(event.type === "run_ended" && event.reason === "runner_setup" && event.detail === "push_too_large"))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "size_mb belongs to run_ended push_too_large only", path: ["size_mb"] });
    if (event.memory_limit_bytes !== undefined && !(event.type === "run_ended" && event.reason === "resource_limit"))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "memory_limit_bytes belongs to run_ended resource_limit only", path: ["memory_limit_bytes"] });
    // D#6 R4a-7 (additive under C8 section 6): `taken_over` is a timestamp and nothing else. The owner took the run over on the machine; no other field fits.
    if (event.type === "taken_over") {
      for (const field of TAKEN_OVER_FORBIDDEN) if (event[field] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "taken_over carries no field but seq and ts", path: [field] });
    }
    if (event.reset_at !== undefined && event.type !== "usage_limit_reached") ctx.addIssue({ code: z.ZodIssueCode.custom, message: "reset_at belongs to usage_limit_reached only", path: ["reset_at"] });
    if (event.type !== "run_ended") {
      if (event.reason !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "reason belongs to run_ended only", path: ["reason"] });
      if (event.detail !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "detail belongs to run_ended only", path: ["detail"] });
      return;
    }
    if (event.reason === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "run_ended names its reason", path: ["reason"] });
    else if (event.detail !== undefined && !DETAILS_OF_RUN_ENDED[event.reason].includes(event.detail)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "detail is not one of this reason's codes", path: ["detail"] });
    if (event.reason === "handed_off") {
      for (const field of HANDED_OFF_FORBIDDEN) if (event[field] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a handed_off run_ended carries no field but seq, ts, reason and detail", path: [field] });
    }
  });
export type LocalOnlyEvent = z.infer<typeof LocalOnlyEvent>;

/**
 * The protocol version both sides speak: the cloud's current version, and the one a runner sends on `hello`. One constant, so a bump cannot move only one.
 * Version 2 is the first whose runner acts on the heartbeat's `handoff` (the checkpoint turn). Version 3 is the first whose runner accepts a cross-side
 * `continues` (a null session id, the item's pull request branch and `pr_number`; `CONTINUES_CROSS_SIDE_MIN_PROTOCOL`). Version 4 is the first whose runner accepts a job's
 * `memory` object (`MEMORY_JOB_MIN_PROTOCOL`). Version 5 is the first whose runner applies a job's `excludes` (`EXCLUDES_JOB_MIN_PROTOCOL`). Version 6 is the first whose runner writes a job's `spill` files (`SPILL_JOB_MIN_PROTOCOL`). Version 7 is the first whose runner reads a job's `context_window` (`CONTEXT_WINDOW_JOB_MIN_PROTOCOL`). Version 8 is the first whose runner runs a job's approved `check` and reports it on `done` (`CHECK_JOB_MIN_PROTOCOL`). Version 9 is the first whose runner reads a job's `pins` from its checkout (`PINS_JOB_MIN_PROTOCOL`). Version 10 is the first whose runner reads a continuation's `base_sha`, the diff base of the public publish (`BASE_SHA_JOB_MIN_PROTOCOL`). Version 11 is the first whose runner accepts a `base_sha` on a run-branch continuation too (`BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL`). Version 12 is the first whose runner accepts a planned PR child's branch, `fx/<parent#>-<key>`, as the item pull request branch of a continuation (`CHILD_BRANCH_JOB_MIN_PROTOCOL`). Version 13 is the first whose runner names the failing test files on `done`'s `check` (`CHECK_FAILED_FILES_MIN_PROTOCOL`). Version 14 is the first whose runner accepts a job's `conflict_round` and attests the end of that round on `done` (`CONFLICT_ATTEST_JOB_MIN_PROTOCOL`). Version 15 is the first whose runner accepts a job's `scope`, the Spec's file patterns (`SCOPE_JOB_MIN_PROTOCOL`). Version 16 is the first whose runner accepts a deploy verifier job's `browser_method` (`BROWSER_METHOD_JOB_MIN_PROTOCOL`).  Version 17 is the first whose runner accepts a fix job's `fix_round_kind` (`FIX_ROUND_KIND_JOB_MIN_PROTOCOL`). Version 18 is the first whose runner says on its claim whether the saved verify sign-in is still good (`VERIFY_SIGN_IN_MIN_PROTOCOL`). Version 19 is the first whose runner writes the check header end marker (`CHECK_HEADER_END_MIN_PROTOCOL`). Version 20 is the first whose runner speaks the engine bridge (`ENGINE_BRIDGE_MIN_PROTOCOL`, capability `engine_bridge_v1`). Version 21 is the first whose runner may send host limits and bootable template ids on its hello facts and a sandbox inventory on its claim (`SANDBOX_INVENTORY_MIN_PROTOCOL`). Version 22 is the first whose runner may list the machine onboarding capabilities, take signed machine jobs and machine commands, run a `survey` task and send a `usage_tick` engine event (`MACHINE_ONBOARDING_MIN_PROTOCOL`). Version 23 is the first whose runner takes a signed `watch` command and sends a `slim_status` event (`WATCH_MIN_PROTOCOL`). Version 24 is the first whose runner takes the signed `bridge_enable` and `bridge_disable` commands, answers them with a result, and lists the repos it bridges on its command pull (`BRIDGE_ENABLE_MIN_PROTOCOL`). Version 25 is the first whose runner may name one of the four `microvm_*` reasons (no KVM, no helper, helper not ready, helper out of date) on a status claim when it is configured for the microVM engine and cannot start it (`SANDBOX_UNAVAILABLE_REASONS`; the cloud deploys first, so an older cloud never sees one). Version 26 is the first whose runner may say `incomplete: true` on a `not_found` answer to `bridge_enable`, when its search hit its time or entry cap (the cloud deploys first, so an older cloud never sees one). Version 27 is the first whose runner may end a run in a microVM with one of the six `vm_*` details of `RUNNER_SETUP_DETAILS` (admission, boot, egress, token delivery, workspace crossing, incomplete teardown). Version 28 is the first whose runner may send `facts.platform` (`linux`, `wsl2` or `macos`) after a hello reply that listed `platform_fact` (D#587 B-7c; the capability, not the number, gates it, so a cloud at 28 without migration 1122 never lists it). Version 29 is the first whose runner requires the claim-time job binding (`JOB_BINDING_PROTOCOL`). Version 30 is the first whose runner parses a setup plan that carries the App bot's `bot_account` and `bot_account_id` (`SETUP_BOT_PIN_PROTOCOL`). Version 32 is the first whose verify server writes `writes_seen` into a deploy verifier's answer (`VERIFY_WRITES_PROTOCOL`). Version 33 is the first whose verify server writes `reloads_seen` (`VERIFY_RELOADS_PROTOCOL`). A bump never cuts an older runner off, see below.
 */
export const CURRENT_PROTOCOL_VERSION = 34;
/**
 * The first protocol whose runner names, on its check result, the commit it published in the run (`check.commit`). The cloud deploys first (a runner above the cloud's version is refused at
 * hello), and an older runner sends none: its passing check then clears no hold, and by itself holds nothing. That exception is for as long as `MIN_SUPPORTED_PROTOCOL_VERSION` is below this
 * number: once it is not, a check without a commit holds like any other. Not named `*_MIN_PROTOCOL` (a test pins the bridge gate as the highest of those).
 */
export const CHECK_COMMIT_PROTOCOL = 34;
/**
 * Bug 175 (D#587): the first protocol whose runner's verify browser counts the state-changing requests of each journey and writes them into its answer as the top-level `writes_seen`. The cloud's strict answer
 * parse refuses a key it does not know, so a cloud that predates the key must never get one: it is deployed first (a runner above the cloud's version is refused at hello, 426 `protocol_too_new`), and an
 * older runner simply sends no count, which the cloud reads as "not observed" (the text classification decides, as before). Deliberately not named `*_MIN_PROTOCOL`: a test pins the bridge gate as the highest of those.
 */
export const VERIFY_WRITES_PROTOCOL = 32;
/**
 * Bug 177 (D#587): the first protocol whose runner's verify server writes the top-level `reloads_seen` (journey id to the page reloads and same-URL navigations its driver performed). Same reasoning as
 * `VERIFY_WRITES_PROTOCOL`: the cloud's strict answer parse refuses a key it does not know, so a cloud that predates the key must never get one. The cloud deploys first (a runner above the cloud's version is
 * refused at hello), and an older runner sends no map, which the cloud reads as "not observed" (the model's own `reloaded` stands). Not named `*_MIN_PROTOCOL`, for the same test-pin reason.
 */
export const VERIFY_RELOADS_PROTOCOL = 33;
/**
 * Bug 150: the first protocol whose runner names the out-of-scope paths (each with `modified` or `added`) on the summary of a check it did not run for `out_of_scope`
 * (`OUT_OF_SCOPE_FILES_PREFIX`). Version 31 of `CURRENT_PROTOCOL_VERSION`. The cloud reads the line only from a run whose stored runner protocol is at least this. Deliberately not named
 * `*_MIN_PROTOCOL`: a test pins the bridge gate as the highest of those.
 */
export const OUT_OF_SCOPE_FILES_PROTOCOL = 31;
/**
 * PH-4.10x: the first protocol whose runner requires a claim-time binding on every job (`SignedJob.binding`: runner, account, run, lease generation, purpose, short life) and refuses a job without one or with a
 * wrong one (`job_binding_invalid`). The cloud deploys first (a runner above the cloud's version is refused at hello, 426 `protocol_too_new`), so a runner at 29 never meets a cloud that cannot bind; the cloud
 * signs the binding only for a runner whose stored version is at least this and sends every older runner the unbound shape it always did. Deliberately not named `*_MIN_PROTOCOL` (a test pins the bridge gate as the highest of those).
 */
export const JOB_BINDING_PROTOCOL = 29;
/**
 * D#845: the first protocol whose runner parses a setup plan whose `setup` carries `bot_account` and `bot_account_id` (the App bot the engine's intake gate must trust). The runner's plan parse is strict, so an older
 * runner answers `plan_invalid`; the cloud therefore asks for the bot and puts the pair in a plan only for a runner whose stored version is at least this, and refuses an install for an older one with 409
 * `runner_update_required` before any job is written (an engine installed without the pin would block every spawn). Deliberately not named `*_MIN_PROTOCOL` (a test pins the bridge gate as the highest of those).
 */
export const SETUP_BOT_PIN_PROTOCOL = 30;
/**
 * D#845 ON-1: the first version whose runner speaks machine onboarding: the six capabilities of `job.ts`, signed machine jobs (machineJobs.ts), machine commands (machineCommands.ts), the `survey`
 * task kind and the `usage_tick` engine event. Same gate as the others: an older cloud's strict parse would refuse the new capability names, kind and event, so the cloud deploys first and
 * hands this work only to a runner whose stored version is at least this and whose latest hello listed the matching capability. MIN_SUPPORTED_PROTOCOL_VERSION does not move.
 */
export const MACHINE_ONBOARDING_MIN_PROTOCOL = 22;
/** D#845 ON-24a: the first protocol whose runner takes a signed `watch` command and sends `slim_status`. The cloud never sends `watch` to a hello below this. */
export const WATCH_MIN_PROTOCOL = 23;
/** D#845 ON-BR-2: the first protocol whose runner takes `bridge_enable` and `bridge_disable`, and may list what it bridges on its command pull. It must stay the highest `*_MIN_PROTOCOL` in this file (a test pins it). */
export const BRIDGE_ENABLE_MIN_PROTOCOL = 24;
/** The engine bridge: a runner at this version or above sends engine events, pulls signed engine commands and asks for decisions. It is also gated by the `engine_bridge_v1` capability. */
export const ENGINE_BRIDGE_MIN_PROTOCOL = 20;
/** D#6 CHECK-FIX-SCOPE: the first protocol whose runner writes `CHECK_HEADER_END` after its check header. A summary from an older runner can have its tail read as header, so the cloud never widens a job's scope from one. */
export const CHECK_HEADER_END_MIN_PROTOCOL = 19;
/**
 * The oldest version `hello` still accepts. It is fixed and moves only on purpose: a bump of the current version gates a capability for the runners
 * that declare it and never refuses the ones that do not (D#599 R-599-HO1, owner question R-599-PL2b-1). A runner below it gets 426.
 */
export const MIN_SUPPORTED_PROTOCOL_VERSION = 1;
/**
 * The first version whose runner can read and act on a heartbeat reply's `handoff` (replies.ts). The runner parse is strict, so the cloud sends the
 * signal only to a run whose runner has declared at least this version (the cloud-side gate); an older runner gets a plain reply and keeps running.
 */
export const HANDOFF_MIN_PROTOCOL_VERSION = 2;
/**
 * D#599 PL-2b: the first version whose runner can read a job whose `continues` has a null `session_id` or a `pr_number` (the cross-side
 * continuation). The runner's job parse is strict, so the cloud never offers such a job to a runner whose stored version is lower (the claim gate,
 * `agent_runs.min_protocol_version`). It is HANDOFF's version plus one, per owner question R-599-PL2b-1; the runner release that carries it
 * (PL-2b-3) raises `CURRENT_PROTOCOL_VERSION` to this value, so until then the gated job simply waits for an updated runner.
 */
export const CONTINUES_CROSS_SIDE_MIN_PROTOCOL = 3;
/**
 * D#601 MEM-3b: the first version whose runner can read a job that has a `memory` object. The runner's job parse is strict, so the cloud never offers such a job to
 * a runner whose stored version is lower (the same claim gate as above, `agent_runs.min_protocol_version`). The cloud deploys first: it understands version 4 before any
 * runner declares it, and until a runner is updated a run that carries memory waits for one (the run page says so).
 */
export const MEMORY_JOB_MIN_PROTOCOL = 4;
/**
 * D#600 CX-5c: the first version whose runner reads a job's `excludes` and writes them as deny entries before the agent starts. Same claim gate as above. A job with excludes is never
 * offered to a lower version: its strict parse would refuse the key and, were it lenient, a runner that ignored the list would run the agent with nothing denied. Fail closed: such a
 * job waits for an updated runner. A job without excludes keeps its floor, so a repository with no excludes loses no runner.
 */
export const EXCLUDES_JOB_MIN_PROTOCOL = 5;
/**
 * D#600 CX-4b: the first version whose runner reads a job's `spill` and writes the files before the agent starts. Same claim gate as above. A prompt that was cut points at those
 * files, so it is never offered to a lower version: its strict parse would refuse the key, and a runner that ignored it would show the agent a marker with nothing behind it.
 * Such a job waits for an updated runner (the run page says so) and is never sent uncut. A job without a spill keeps its floor.
 */
export const SPILL_JOB_MIN_PROTOCOL = 6;
/**
 * D#600 CX-6b: the first version whose runner reads a job's `context_window` and tells the agent when its context is filling. Same claim gate as above: an older runner's strict
 * parse would refuse the key, so the job waits for an updated runner. Only a job whose model has a window figure carries the key; a job without one keeps its floor.
 */
export const CONTEXT_WINDOW_JOB_MIN_PROTOCOL = 7;
/**
 * D#6 R-CHK-1 (C47): the first version whose runner is given a job's approved `check`. Same claim gate as above (`agent_runs.min_protocol_version`): a job that carries a check is
 * never offered to a lower version, because its strict parse would refuse the key and a runner that ignored it would finish a run nobody checked. Such a job waits for an updated
 * runner, and the run says so (`runner_too_old_for_check`). A job without a check keeps its floor.
 */
export const CHECK_JOB_MIN_PROTOCOL = 8;
/**
 * D#600 CX-5c2: the first version whose runner reads a job's `pins` (paths) from its own checkout and puts the files in the prompt. Same claim gate as above: a job that carries pins is
 * never offered to a lower version, because its strict parse would refuse the key. Such a job waits for an updated runner and the run page says so (the wait line for a runner update), so a run
 * never starts silently without the pins the person chose. A job without pins keeps its floor.
 */
export const PINS_JOB_MIN_PROTOCOL = 9;
/**
 * D#6 FIXROUND-BASE-SYNC (R2-b): the first version whose runner reads a continuation's `base_sha`, the commit the cloud chose as the diff base of a fix round's public publish.
 * Same claim gate as above: a job that carries it is never offered to a lower version, because its strict parse would refuse the key, and a runner that ignored it would have to
 * pick its own diff base. Such a job waits for an updated runner and the run page says so. A job without a `base_sha` keeps its floor.
 */
export const BASE_SHA_JOB_MIN_PROTOCOL = 10;
/**
 * D#6 FIXROUND-REPUBLISH (R2-c0): the first version whose runner accepts a `base_sha` on a continuation of a RUN branch (a runner-built item opens its pull request on `fx/<run>-g<n>`, so
 * most fix rounds are of this kind). Version 10 refuses the key there at parse time, so such a job is never offered below this floor.
 */
export const BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL = 11;
/**
 * D#483 S5-b2c-3: the first version whose runner accepts a planned PR child's branch (`fx/<parent#>-<key>`) as the item pull request branch of a cross-side continuation or check-fix
 * round. Version 11 refuses that branch at parse time (its item branch is `fx/issue-<n>` only), so a job on a child's branch is never offered to a lower version: the same claim gate
 * as above (`agent_runs.min_protocol_version`). Such a job waits for an updated runner, and the run page says so (the wait line for a runner update).
 */
export const CHILD_BRANCH_JOB_MIN_PROTOCOL = 12;
/**
 * D#6 CHECK-FAILFILES-TO-CLOUD: the first version whose runner sends `check.failed_files` on `done`. This is a runner-to-cloud field, so no job is gated on it and no runner is cut off: a version 8 to 12
 * runner omits it and the cloud then records and shows none. The bump protects the other direction: a runner that sends the field declares 13, and a cloud that predates it answers `hello` 426
 * (its strict `done` schema would have refused the key), so the cloud deploys first.
 */
export const CHECK_FAILED_FILES_MIN_PROTOCOL = 13;
/**
 * D#519 MQ4-e2-c1: the first version whose runner reads a job's `conflict_round` and sends its attestation on `done`. Same claim gate as above: an older runner's strict parse would refuse the key,
 * so a marked job waits for an updated runner. A version is never lowered; stopping the key is one line in the issuer. The cloud deploys first.
 */
export const CONFLICT_ATTEST_JOB_MIN_PROTOCOL = 14;
/**
 * D#6 SCOPE-IN-JOB: the first version whose runner accepts a job's `scope`, the file patterns of the Spec version the run is pinned to. Same claim gate as above: an older runner's strict parse
 * would refuse the key, so a job that carries one waits for an updated runner (the run page says so) and is never sent without it. A job without a scope keeps its floor. The cloud deploys first.
 */
export const SCOPE_JOB_MIN_PROTOCOL = 15;
/**
 * D#749 V3c: the first version whose runner accepts a job's `browser_method`, the way the deploy verifier drives its browser (`chrome_runner` or `playwright_runner`). Same claim gate as above: an
 * older runner's strict parse would refuse the key and fail its whole claim, so a deploy verifier job (the only job that carries one) waits for an updated runner and is never offered to one
 * that predates it, whatever browser capability it advertises. The cloud deploys first.
 */
export const BROWSER_METHOD_JOB_MIN_PROTOCOL = 16;
/**
 * D#6 RUNNER-CHECK-SKIP-NO-COMMIT: the first version whose runner accepts a fix job's `fix_round_kind` (`check_fix` or `review_fix`). Same claim gate as above: an older runner's strict parse would refuse the key, so
 * such a job waits for an updated runner. A job without the key (every other round, and every job an older cloud signed) is never skipped by a runner on a no-commit tip. The cloud deploys first.
 */
export const FIX_ROUND_KIND_JOB_MIN_PROTOCOL = 17;
/**
 * D#749 VERIFY-SIGNIN-EXPIRY: the first version whose runner may put `verify_sign_in` on a claim. Same gate as the others, on the claim: a runner of an older build sends no such key (its strict parse would refuse
 * one), the cloud keeps nothing for it and nothing about its post-merge checks changes. The cloud deploys first.
 */
export const VERIFY_SIGN_IN_MIN_PROTOCOL = 18;
/**
 * The state of the saved verify sign-in as the runner itself reckons it from two dates (never from the sign-in's content): `ok`, `expiring_soon` (under two hours left), `expired` (past the
 * time the app's server drops it, or past its cookie's own end) and `missing` (the address is set but no saved sign-in is there). A runner with no verify address set sends none.
 */
export const VERIFY_SIGN_IN_STATES = ["ok", "expiring_soon", "expired", "missing"] as const;
export const VerifySignInState = z.enum(VERIFY_SIGN_IN_STATES);
export type VerifySignInState = z.infer<typeof VerifySignInState>;

/**
 * D#587 B-7a: the first version whose runner may send a sandbox inventory on its claim and host limits on its hello facts. Same gate as the others: an older runner's strict parse would refuse the keys, so
 * the cloud keeps nothing for a runner whose hello declared less. The inventory is metadata only (names, states, times, sizes and counts, never content or logs) and is routing and display data: no security
 * decision reads it. The runner sends it when its hash changed, and at least every `SANDBOX_INVENTORY_MAX_QUIET_SECONDS`.
 */
export const SANDBOX_INVENTORY_MIN_PROTOCOL = 21;
export const SANDBOX_INVENTORY_MAX_ROWS = 200;
export const SANDBOX_INVENTORY_MAX_QUIET_SECONDS = 600;
/** The sandbox id the VM helper accepts (its `idPattern`), so a name that could not name a sandbox is refused here too. */
export const SANDBOX_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const SANDBOX_STATES = ["creating", "running", "stopped", "snapshotted", "error"] as const;
export const SandboxState = z.enum(SANDBOX_STATES);
export type SandboxState = z.infer<typeof SandboxState>;
/** The most template ids a runner lists as bootable, and the shape of one (the same pattern as a sandbox id). */
export const MAX_BOOTABLE_TEMPLATES = 8;
export const BootableTemplateId = z.string().regex(SANDBOX_NAME_PATTERN);

/** The exact shape the cloud's definer accepts (UTC, up to nine fractional digits, a year from 0001), with a length cap, so a string the database would refuse never gets past the schema. */
const SandboxInstant = z.string().max(30).datetime().regex(/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/);
export const SandboxInventoryRow = z
  .object({
    name: z.string().regex(SANDBOX_NAME_PATTERN),
    state: SandboxState,
    created_at: SandboxInstant,
    last_used_at: SandboxInstant.nullable(),
    disk_bytes: safeInt.min(0).max(999_999_999_999_999),
    snapshot_count: safeInt.min(0).max(10_000),
    snapshot_age_s: safeInt.min(0).max(2_147_483_647).nullable(),
  })
  .strict();
export type SandboxInventoryRow = z.infer<typeof SandboxInventoryRow>;
export const SandboxInventory = z
  .array(SandboxInventoryRow)
  .max(SANDBOX_INVENTORY_MAX_ROWS)
  .refine((rows) => new Set(rows.map((r) => r.name)).size === rows.length, { message: "a sandbox name appears once" });
export type SandboxInventory = z.infer<typeof SandboxInventory>;

/** The largest value of a Postgres `integer` column. `runners.protocol_version` is one, so the schema refuses anything above it (D#6 R2b). */
export const INT4_MAX = 2_147_483_647;

/**
 * D#605 FL-2: the facts a runner reports about its machine on `hello`. Closed enums and bounded numbers, no free text. They are claims by a
 * semi-trusted machine, used to narrow or reorder routing and never as an input to any authorization decision. The same sets are the CHECK
 * constraints of `runner_facts` (migration 0783); a value outside them is a 400 here and could not be stored there either.
 */
export const RUNNER_OS = ["linux", "macos"] as const;
/** D#587 B-7c: the platform the runner tells apart beside `os`: WSL2 is `os: "linux"` with `platform: "wsl2"`. The same set is the CHECK of `runner_facts.platform` (migration 1122). */
export const RUNNER_PLATFORM = ["linux", "wsl2", "macos"] as const;
export const RUNNER_ARCH = ["x64", "arm64"] as const;
export const RUNNER_MEM_GB_BUCKETS = [4, 8, 16, 32, 64, 128] as const;
export const RUNNER_SANDBOX_ENGINES = ["os_sandbox", "microvm"] as const;
/** D#845 ON-6c: whether the machine has a usable KVM device, from the runner's own doctor check. Absent (not sent) means the machine has not said. */
export const RUNNER_KVM = ["present", "absent"] as const;
export const RunnerFacts = z
  .object({
    os: z.enum(RUNNER_OS),
    arch: z.enum(RUNNER_ARCH),
    mem_gb_bucket: z.union([z.literal(4), z.literal(8), z.literal(16), z.literal(32), z.literal(64), z.literal(128)]),
    cpus: safeInt.min(1).max(256),
    sandbox_engine: z.enum(RUNNER_SANDBOX_ENGINES),
    // D#845 ON-6c: optional, so a runner built before it still validates and reads as "unknown" in the cloud. Display only: no decision reads it.
    kvm: z.enum(RUNNER_KVM).optional(),
    // D#587 B-7c: optional, sent only after a reply that listed `platform_fact`, so an older runner or cloud is unaffected. Absent reads as "the platform is the os". Display only.
    platform: z.enum(RUNNER_PLATFORM).optional(),
    // D#845 ON-21b: the preflight codes that are not `ok`, a closed list, each once; an empty list says every check passed. Sent only after a reply that listed `preflight`. Display only.
    preflight: z.array(z.enum(PREFLIGHT_CODES)).max(PREFLIGHT_CODES.length).refine((list) => new Set(list).size === list.length, { message: "a code appears once" }).optional(),
    // D#587 B-7a (protocol 21): the host limits and the template ids the runner can boot. Optional claims for routing and display, never for a decision.
    max_vms: safeInt.min(0).max(256).optional(),
    max_vcpus: safeInt.min(0).max(4096).optional(),
    max_memory_mb: safeInt.min(0).max(16_777_216).optional(),
    bootable_templates: z.array(BootableTemplateId).max(MAX_BOOTABLE_TEMPLATES).refine((l) => new Set(l).size === l.length, { message: "a template appears once" }).optional(),
  })
  .strict();
export type RunnerFacts = z.infer<typeof RunnerFacts>;

export const HelloMessage = z
  .object({
    // Bounded by the column it is stored in: a larger value would otherwise reach the database and fail there as a 500.
    protocol_version: safeInt.min(1).max(INT4_MAX),
    binary_version: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/),
    // Whether a model login is present. Never an email, organisation or account name.
    model_auth_present: z.boolean(),
    isolation: IsolationTier,
    // D#605 FL-2: what this machine is, read from the operating system. Optional: a runner built before this sends none, and the cloud accepts both.
    facts: RunnerFacts.optional(),
    // D#483 S4-b2c: the job kinds this build can run beyond the protocol version's, closed codes, each at most once. Optional: absent is none. The
    // cloud stores the list as sent on every hello (a downgraded runner loses what it no longer sends) and offers a capability-gated role only to a
    // runner that listed it. A claim by a semi-trusted machine: it only narrows what the claim offers, never widens a permission.
    capabilities: z
      .array(z.enum(RUNNER_CAPABILITIES))
      .max(RUNNER_CAPABILITIES.length)
      .refine((list) => new Set(list).size === list.length, { message: "a capability appears once" })
      .optional(),
  })
  .strict()
  .superRefine((hello, ctx) => {
    if (hello.capabilities?.includes(ENGINE_BRIDGE_CAPABILITY) && hello.protocol_version < ENGINE_BRIDGE_MIN_PROTOCOL) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "engine_bridge_v1 needs a protocol version that speaks the engine bridge", path: ["capabilities"] });
    }
    if (hello.capabilities?.includes(SANDBOX_COMMAND_CAPABILITY) && hello.protocol_version < SANDBOX_INVENTORY_MIN_PROTOCOL) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "sandbox_commands_v1 needs a protocol version that speaks sandbox commands", path: ["capabilities"] });
    }
    if (hello.capabilities?.includes(HEARTBEAT_INVENTORY_HELLO_CAPABILITY) && hello.protocol_version < SANDBOX_INVENTORY_MIN_PROTOCOL) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "heartbeat_inventory_v1 needs a protocol version that speaks the sandbox inventory", path: ["capabilities"] });
    }
    if (hello.capabilities?.includes(ENGINE_LEASE_HELLO_CAPABILITY) && hello.protocol_version < MACHINE_ONBOARDING_MIN_PROTOCOL) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "engine_lease_v1 needs a protocol version that speaks engine sessions", path: ["capabilities"] });
    }
    // D#845 ON-10a: a survey run is offered by role capability alone (the claim's role filter), so the hello says the version too: that keeps `taskKindOffered` and the filter one rule.
    if (hello.capabilities?.includes(SURVEY_CAPABILITY) && hello.protocol_version < MACHINE_ONBOARDING_MIN_PROTOCOL) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "survey_v1 needs a protocol version that speaks machine onboarding", path: ["capabilities"] });
    }
    // D#845 ON-10e1: a public survey is a survey, so it needs the same protocol and the survey capability itself.
    if (hello.capabilities?.includes(SURVEY_PUBLIC_CAPABILITY) && (hello.protocol_version < MACHINE_ONBOARDING_MIN_PROTOCOL || !hello.capabilities.includes(SURVEY_CAPABILITY))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "survey_public_v1 needs survey_v1 and a protocol version that speaks machine onboarding", path: ["capabilities"] });
    }
    // D#893 NS-C-B3: a layout move is an engine update, so it needs the machine job protocol and the capability that runs one.
    if (hello.capabilities?.includes(ENGINE_MIGRATE_LAYOUT_CAPABILITY) && (hello.protocol_version < MACHINE_ONBOARDING_MIN_PROTOCOL || !hello.capabilities.includes(PROJECT_SETUP_CAPABILITY))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "engine_migrate_layout_v1 needs project_setup_v1 and a protocol version that speaks machine onboarding", path: ["capabilities"] });
    }
    // D#601 memory sync: a restore is a machine job that reads the sync route, so it needs the machine job protocol and `mem_sync_v1`.
    if (hello.capabilities?.includes(MEM_RESTORE_CAPABILITY) && (hello.protocol_version < MACHINE_ONBOARDING_MIN_PROTOCOL || !hello.capabilities.includes(MEM_SYNC_CAPABILITY))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "mem_restore_v1 needs mem_sync_v1 and a protocol version that speaks machine onboarding", path: ["capabilities"] });
    }
    const f = hello.facts;
    if (f && (f.max_vms !== undefined || f.max_vcpus !== undefined || f.max_memory_mb !== undefined || f.bootable_templates !== undefined) && hello.protocol_version < SANDBOX_INVENTORY_MIN_PROTOCOL) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "host limits need a protocol version that speaks them", path: ["facts"] });
    }
  });
export type HelloMessage = z.infer<typeof HelloMessage>;

/** True when a hello lists `engine_bridge_v1` and its protocol version speaks the bridge. Routes use this one predicate and never test the capability or the version alone. */
export function engineBridgeAllowed(hello: { protocol_version: number; capabilities?: readonly string[] | undefined }): boolean {
  return hello.protocol_version >= ENGINE_BRIDGE_MIN_PROTOCOL && (hello.capabilities?.includes(ENGINE_BRIDGE_CAPABILITY) ?? false);
}

/**
 * D#6 R4a-6 (correction C16 section 1.3): why a runner's sandbox cannot start, a closed set and the only detail about it that leaves the
 * machine. The runner's probe (`fx-runner doctor` runs it too) answers with one of these.
 */
export const SANDBOX_UNAVAILABLE_REASONS = [
  "bwrap_missing",
  "socat_missing",
  "userns_disabled",
  "apparmor_userns_restricted",
  "probe_failed_other",
  // D#587 B-5a part 3 (protocol 25): a runner configured for the microVM engine that cannot start it says why and claims nothing; it never falls back to the OS sandbox.
  "microvm_no_kvm",
  "microvm_helper_missing",
  "microvm_helper_not_ready",
  "microvm_helper_out_of_date",
] as const;
export const SandboxUnavailableReason = z.enum(SANDBOX_UNAVAILABLE_REASONS);
export type SandboxUnavailableReason = z.infer<typeof SandboxUnavailableReason>;

/**
 * A claim carries nothing: the signature identifies the runner and the cloud reads its scope from its own row. The one exception is the
 * status poll of a runner whose sandbox does not work (C16 section 1.3): it names the reason, takes no job, and the cloud answers it with
 * `retry_after` only. Absent means the sandbox works.
 */
/**
 * D#6 C43-2a (with the resource-aware addendum): what a runner declares on a claim, per job class. `limit` is the live capacity it
 * works out from its free resources, bounded by its safety ceilings; `in_use` is the jobs it holds now. Whole numbers; light 0..8,
 * heavy 0..4. `in_use` may exceed `limit` (the limit was lowered while jobs ran). Optional: absent is today's behaviour.
 */
export const MAX_LIGHT_CAPACITY = 8;
export const MAX_HEAVY_CAPACITY = 4;
const classLoad = (max: number) => z.object({ limit: z.number().int().min(0).max(max), in_use: z.number().int().min(0).max(max) }).strict();
/**
 * Why a runner's limit sits below what it could hold, so a run that waits for a slot can say so. Closed. Optional and nullable: a runner
 * that sends none (an older one, or one with nothing holding it back) leaves the wait unexplained.
 */
export const LIMITED_BY = ["memory", "cpu", "disk", "paused", "ceiling", "usage_limit"] as const;
export const LimitedBy = z.enum(LIMITED_BY);
export type LimitedBy = z.infer<typeof LimitedBy>;
export const ClaimCapacity = z.object({ light: classLoad(MAX_LIGHT_CAPACITY), heavy: classLoad(MAX_HEAVY_CAPACITY), limited_by: LimitedBy.nullable().optional() }).strict();
export type ClaimCapacity = z.infer<typeof ClaimCapacity>;

/** The most jobs a runner may hold in all, light and heavy together. The class maxima above are each bounded by it, not added to it. */
export const MAX_TOTAL_CAPACITY = 8;

/**
 * D#6 C43-2b: what the cloud holds a runner to on one claim. The class limits it declared, kept inside the ceilings (light 8, heavy 4;
 * together at most 8 held), and the free slots per class: `limit - in_use`, never below 0. `in_use` is the larger of what the runner says it holds and
 * what the cloud counts as running for it (`running`), so neither side's lag can open a slot the other has filled.
 */
export function capacityFreeSlots(capacity: ClaimCapacity, running: { light: number; heavy: number }): { light: number; heavy: number; total: number } {
  const light = Math.min(capacity.light.limit, MAX_LIGHT_CAPACITY);
  const heavy = Math.min(capacity.heavy.limit, MAX_HEAVY_CAPACITY);
  const freeLight = Math.max(0, light - Math.max(capacity.light.in_use, running.light));
  const freeHeavy = Math.max(0, heavy - Math.max(capacity.heavy.in_use, running.heavy));
  const headroom = Math.max(0, MAX_TOTAL_CAPACITY - Math.max(capacity.light.in_use + capacity.heavy.in_use, running.light + running.heavy));
  return { light: Math.min(freeLight, headroom), heavy: Math.min(freeHeavy, headroom), total: Math.min(freeLight + freeHeavy, headroom) };
}

/**
 * D#845 ON-1: the machine's own load, an optional block on a claim (an idle runner sends no per-run heartbeat), sent only at protocol 22 or later (`MACHINE_ONBOARDING_MIN_PROTOCOL`): an older cloud's
 * strict parse would refuse the key. Whole numbers only: memory and disk in megabytes (at most 100,000,000, about 95 TB), and how many project setups the runner is running (at most 1,000).
 * Routing and display data; no security decision reads it.
 */
export const HOST_LOAD_MAX_MB = 100_000_000;
export const HOST_LOAD_MAX_SETUPS = 1000;
/** A runner sends its host load at most once in this many seconds (the cloud judges a reading stale by a multiple of it). */
export const HOST_LOAD_MIN_INTERVAL_SECONDS = 60;
export const HostLoad = z.object({ mem_avail_mb: safeInt.min(0).max(HOST_LOAD_MAX_MB), disk_free_mb: safeInt.min(0).max(HOST_LOAD_MAX_MB), setups_running: safeInt.min(0).max(HOST_LOAD_MAX_SETUPS) }).strict();
export type HostLoad = z.infer<typeof HostLoad>;

export const ClaimMessage = z.object({ sandbox_unavailable: SandboxUnavailableReason.optional(), capacity: ClaimCapacity.optional(), verify_sign_in: VerifySignInState.optional(), sandboxes: SandboxInventory.optional(), sandbox_acks: SandboxCommandAcks.optional(), host_load: HostLoad.optional(), machine_acks: MachineCommandAcks.optional() }).strict();

/** D#587 FU-179: `sandboxes` is the same block a claim carries, sent only after a hello reply that listed `heartbeat_inventory`; the cloud answers `sandboxes_recorded: true` once it stored it. */
export const HeartbeatMessage = z.object({ run_id: uuid, lease_generation: leaseGeneration, sandboxes: SandboxInventory.optional() }).strict();

/** D#6 R5a-2b (C27 section 1.1): a cloud-verified run asks for a git ticket. The run and generation are checked against the lease; nothing else travels. */
export const GitTicketMessage = z.object({ run_id: uuid, lease_generation: leaseGeneration }).strict();

/** The signed route a runner asks for a git ticket on. The signature covers the cloud origin plus this constant path. */
export const GIT_TICKET_PATH = "/api/runner/git-ticket";

/**
 * D#598 P1f-2: an executor run on a repo paired with a public code repo asks the cloud for the ONE restricted token its run-end hook may push with.
 * The run and generation are checked against the lease; the repo, the branch and the base come from the cloud's own rows, so nothing else travels.
 */
export const PlanePushTokenMessage = z
  .object({
    run_id: uuid,
    lease_generation: leaseGeneration,
    /** D#598 P1g-3a-3: only from a runner whose latest hello listed `tip_publish_v1`, for a fix round that added no commit. A request for a grant, never the fact: the cloud's own rows decide. */
    at_tip: z.literal(true).optional(),
  })
  .strict();

/** The signed route a runner asks for its one-use public push token on. */
export const PLANE_PUSH_TOKEN_PATH = "/api/runner/plane-push-token";

/**
 * D#598 P1f-2b: the run-end hook asks for the repository's pairing (the private paths, the two rule-file paths, the paired repo) as it is NOW. The
 * hook asks twice by design, once to load it and once after its scan to see that it did not move, so nothing here is use-once. Nothing but the
 * run and generation travels: the pairing is the cloud's own row.
 */
export const PlanePushPairingMessage = z.object({ run_id: uuid, lease_generation: leaseGeneration }).strict();

/** The signed route a runner reads the live pairing on. */
export const PLANE_PUSH_PAIRING_PATH = "/api/runner/plane-push-pairing";

/** The phases a run-end hook reports, in the order they happen. */
export const PLANE_PUSH_PHASES = ["building", "scanning", "pushed", "pr_opened", "refused", "pr_failed", "no_change", "updated"] as const;
export const PlanePushPhase = z.enum(PLANE_PUSH_PHASES);
export type PlanePushPhase = z.infer<typeof PlanePushPhase>;

const fixedText = (max: number) => z.string().min(1).max(max).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/);
const gitSha = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);

/** One thing a refusal names: its kind, the place (a path and line, never a value) and the rule key. No field here can hold matched text. */
export const PlanePushRefusal = z.object({ kind: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), place: fixedText(300), rule_key: fixedText(200) }).strict();
export const MAX_PLANE_PUSH_REFUSALS = 100;

/**
 * D#598 P1f-2: what the hook did, as a HINT. The cloud reads GitHub itself before it records a pushed branch or a pull request. There is no field
 * that can carry file content, a diff, a matched value or a token (test/planePush.test.ts walks the schema).
 */
export const PlanePushReportMessage = z
  .object({
    run_id: uuid,
    lease_generation: leaseGeneration,
    phase: PlanePushPhase,
    code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
    refusals: z.array(PlanePushRefusal).max(MAX_PLANE_PUSH_REFUSALS).optional(),
    branch: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,330}$/).optional(),
    head_sha: gitSha.optional(),
    tip_sha: gitSha.optional(),
    pr_number: safeInt.min(1).max(2_147_483_647).optional(),
    token_revoked: z.boolean().optional(),
    pairing_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    // The digest the hook read from the pairing route, echoed so the cloud can see which pairing the push was scanned against. Required for the
    // phases that say something exists on GitHub; the cloud compares it with its own stamp and never uses the value.
    if ((m.phase === "pushed" || m.phase === "pr_failed" || m.phase === "pr_opened" || m.phase === "updated") && m.pairing_digest === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pairing_digest"], message: "pairing_digest is required for this phase" });
    }
  });
export type PlanePushReportMessage = z.infer<typeof PlanePushReportMessage>;

/** The signed route a runner reports a phase of its public push on. */
export const PLANE_PUSH_REPORT_PATH = "/api/runner/plane-push-report";

/**
 * D#601 MEM-6: the memory proposals a person said yes to on their own terminal, sent once, after the run ended. A proposal is a scope, a kind and the
 * body the person saw; `body_sha256` is the sha256 of that body's UTF-8 bytes, which the cloud recomputes and refuses on any difference. There is no
 * transcript, path, reason text or environment value here, and no field the run or the model names beyond the three the person read. Control and
 * format characters are refused in the body, so what the person read is what is stored. The run and the runner are named by the signed request and
 * the cloud's own rows, never by this body.
 */
export const MEMORY_PROPOSAL_SCOPES = ["item", "repo", "role"] as const;
export const MEMORY_PROPOSAL_KINDS = ["convention", "command", "fact", "gotcha", "preference", "decision"] as const;
export const MAX_MEMORY_PROPOSALS_PER_RUN = 3;
export const MEMORY_PROPOSAL_BODY_MAX_BYTES = 1024;
/** Text a person can read as it is: nothing hidden (see memoryText.ts), except the joiners a script or an emoji needs. */
export const MEMORY_PROPOSAL_TEXT = new RegExp(`^(?:[^${MEMORY_HIDDEN_CLASS}]|${MEMORY_KEPT_JOINER})+$`, "u");
export const MemoryProposalItem = z
  .object({
    scope: z.enum(MEMORY_PROPOSAL_SCOPES),
    kind: z.enum(MEMORY_PROPOSAL_KINDS),
    body: z.string().min(1).max(MEMORY_PROPOSAL_BODY_MAX_BYTES).regex(MEMORY_PROPOSAL_TEXT).refine((b) => new TextEncoder().encode(b).length <= MEMORY_PROPOSAL_BODY_MAX_BYTES),
    body_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type MemoryProposalItem = z.infer<typeof MemoryProposalItem>;
export const MemoryProposalsMessage = z.object({ run_id: uuid, proposals: z.array(MemoryProposalItem).min(1).max(MAX_MEMORY_PROPOSALS_PER_RUN) }).strict();
export type MemoryProposalsMessage = z.infer<typeof MemoryProposalsMessage>;
/** The signed route a runner sends the consented proposals of a finished run on. */
export const MEMORY_PROPOSALS_PATH = "/api/runner/memory-proposals";

/**
 * D#601 memory sync: what a runner found in the memory directory of its placed project, sent on its own (no run, no terminal: a managed server has neither). The consent is the Memory queue: every file becomes
 * a `proposed` card written by the runner, which a person opens and approves, so nothing here is recalled before then. A file is a name (the file name only, never a directory), the sha256 of the file's bytes,
 * a kind, the body after the frontmatter and a short reason. The scope is always the repository the cloud placed on this runner, read from the cloud's own rows: it is not a field here, and neither are an account,
 * a role or an item. `unsynced` is how many files the runner still holds that are not saved (new or changed, neither sent nor refused); a message with no files is a status report.
 */
export const MAX_MEMORY_SYNC_FILES = 20;
export const MEMORY_SYNC_MAX_UNSYNCED = 100_000;
export const MEMORY_SYNC_WHY_MAX_BYTES = 256;
/** A file name inside the memory directory: a letter or digit first, a closed set of characters, `.md`. */
export const MEMORY_SYNC_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$/;
export const MemorySyncFile = z
  .object({
    name: z.string().regex(MEMORY_SYNC_FILE_NAME),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    kind: z.enum(MEMORY_PROPOSAL_KINDS),
    body: z.string().min(1).max(MEMORY_PROPOSAL_BODY_MAX_BYTES).regex(MEMORY_PROPOSAL_TEXT).refine((b) => new TextEncoder().encode(b).length <= MEMORY_PROPOSAL_BODY_MAX_BYTES),
    why: z.string().min(1).max(MEMORY_SYNC_WHY_MAX_BYTES).regex(MEMORY_PROPOSAL_TEXT).refine((b) => new TextEncoder().encode(b).length <= MEMORY_SYNC_WHY_MAX_BYTES).optional(),
  })
  .strict();
export type MemorySyncFile = z.infer<typeof MemorySyncFile>;
/**
 * D#601 memory sync, the notices and the removal report (all optional, so a runner built before them sends the same message as before). Each is a file name (a closed pattern, never a directory) or a card id: no text.
 *  - `too_large`: the file names this runner currently holds that are over 1 KiB after cleaning and so were not sent. It is the runner's whole current list, so a name that is missing from a later message has been
 *    shortened or removed and its notice clears. Absent: the notices are left as they are.
 *  - `gone`: file names that were refused or too long and are no longer on the machine; their notices clear.
 *  - `deleted_locally`: the ids of cards the cloud wrote down whose file has been deleted on the machine. The card is never changed by it (a wiped directory must not wipe the cloud); a person decides.
 * The runner never names itself or its server here: both come from the verified signature.
 */
export const MEMORY_SYNC_MAX_NOTICE_NAMES = 50;
export const MEMORY_SYNC_NOTICE_REASONS = ["refused_secret", "too_large"] as const;
export const MAX_MEMORY_SYNC_DELETED_LOCALLY = 20;
const memorySyncFileName = z.string().regex(MEMORY_SYNC_FILE_NAME);
export const MemorySyncMessage = z
  .object({
    files: z.array(MemorySyncFile).max(MAX_MEMORY_SYNC_FILES),
    unsynced: z.number().int().min(0).max(MEMORY_SYNC_MAX_UNSYNCED),
    too_large: z.array(memorySyncFileName).max(MEMORY_SYNC_MAX_NOTICE_NAMES).optional(),
    gone: z.array(memorySyncFileName).max(MEMORY_SYNC_MAX_NOTICE_NAMES).optional(),
    deleted_locally: z.array(z.string().uuid()).max(MAX_MEMORY_SYNC_DELETED_LOCALLY).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (new Set(m.files.map((f) => f.name)).size !== m.files.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a file name appears once", path: ["files"] });
    for (const key of ["too_large", "gone", "deleted_locally"] as const) {
      const list = m[key];
      if (list !== undefined && new Set(list.map((v) => v.toLowerCase())).size !== list.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${key} lists each value once`, path: [key] });
    }
    // A file that is sent now is not too long and not gone: one name, one state.
    const sent = new Set(m.files.map((f) => f.name));
    for (const key of ["too_large", "gone"] as const) {
      if (m[key]?.some((n) => sent.has(n))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `a file sent now is not in ${key}`, path: [key] });
    }
    if (m.too_large !== undefined && m.gone !== undefined && m.too_large.some((n) => m.gone!.includes(n))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a file is not both too_large and gone", path: ["gone"] });
  });
export type MemorySyncMessage = z.infer<typeof MemorySyncMessage>;
/** The one signed route of the memory sync: POST sends files and the unsaved count (at most one in 5 minutes per runner), GET answers the approved memories to write down. */
export const MEMORY_SYNC_PATH = "/api/runner/memory-sync";
export const MEMORY_SYNC_MIN_INTERVAL_SECONDS = 300;
export const MEMORY_SYNC_STORED_PER_DAY = 100;

/**
 * D#473 FA-10b2: publish an app folder of a connected repository at an exact commit. The account, the runner and the user the version is credited to are the cloud's own rows, never this body; the body only names which
 * repository (one of the account's), which commit (40 hex, never a branch) and which folder. `submit_to_marketplace` is accepted and validated; the answer says it was not submitted (marketplace review is a later step).
 */
export const AppPublishMessage = z
  .object({
    repo_id: uuid,
    commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
    app_path: z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/),
    submit_to_marketplace: z.boolean().optional(),
  })
  .strict();
export type AppPublishMessage = z.infer<typeof AppPublishMessage>;
/** The signed route a runner publishes an app folder on. */
export const APP_PUBLISH_PATH = "/api/runner/app-publish";

/**
 * D#6 PUBLIC-MERGE PR2a: the three messages of a merge order on the local runner (design: the cloud decides, the runner checks content and merges,
 * GitHub enforces the sha). Nothing a runner sends names a repository, branch, pull request or sha that is then USED: every such value is compared with
 * the order's own row. There is no field that can hold file content, a diff, a patch or a token (test/planeMerge.test.ts walks the schemas).
 */
export const PLANE_MERGE_CLAIM_PATH = "/api/runner/plane-merge-claim";
export const PLANE_MERGE_VERIFY_PATH = "/api/runner/plane-merge-verify";
export const PLANE_MERGE_REPORT_PATH = "/api/runner/plane-merge-report";
/** The paths of a verify: at most this many; a longer change set is sent cut short with `incomplete` true. */
export const MAX_PLANE_MERGE_PATHS = 3000;
/** Why the runner stopped before it called merge, a closed set. */
export const PLANE_MERGE_ABORT_CODES = ["head_moved", "base_retargeted", "pr_not_open", "pr_draft", "read_failed", "internal", "queue_unreadable", "queue_mode_mismatch", "base_moved"] as const;
export const PlaneMergeAbortCode = z.enum(PLANE_MERGE_ABORT_CODES);
export type PlaneMergeAbortCode = z.infer<typeof PlaneMergeAbortCode>;

/** A claim carries nothing: the signature names the runner, and the cloud picks the oldest order this runner may take. */
export const PlaneMergeClaimMessage = z.object({}).strict();

const repoPath = z.string().min(1).max(4096).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/);

/** D#483 S5-j2c1: what the runner attests about migration order, a closed set. `none`: no ordered resource applies; `ok`: one applies and the pull request is in order; `unknown`: the runner could not tell. */
export const PLANE_MERGE_ORDERED_VERDICTS = ["ok", "none", "out_of_order", "unknown"] as const;
/** The queue's `part()` characters (lower-case letters, digits and underscores), at most 64: a resource name, a key or the highest key, as codes and never as text. */
const orderedPart = z.string().regex(/^[a-z0-9_]{1,64}$/);
/**
 * D#483 S5-j2c1: the runner's ordering fact for the pull request it is about to merge, computed on the code repository's default branch tip it read. Only from a runner that kept `ordered_facts_v1`.
 * A closed verdict, code characters, the tip's sha and two booleans: no path of its own (an overlap names the files in the verify's `paths`), no content, no diff.
 */
export const PlaneMergeOrderedFact = z
  .object({
    verdict: z.enum(PLANE_MERGE_ORDERED_VERDICTS),
    resource: orderedPart.optional(),
    key: orderedPart.optional(),
    highest: orderedPart.optional(),
    tip_sha: gitSha,
    behind: z.boolean(),
    overlap: z.boolean(),
  })
  .strict();
export type PlaneMergeOrderedFact = z.infer<typeof PlaneMergeOrderedFact>;

/** The most conflict paths a merge report carries; more than this is "unknown" (nothing is cut short and sent). */
export const MAX_CONFLICT_FACT_PATHS = 100;
/** D#519 MQ4-e2-a: what the runner attests about a refused merge call, a closed set. `clean` is never sent: a refusal with clean facts carries no field. */
export const PLANE_MERGE_CONFLICT_VERDICTS = ["conflict_platform", "conflict_foreign", "unknown"] as const;
/** The paths and the ref are held to the detail table's own rules (`detailRules.ts`, shared with the pipeline), so a value that parses here can never fail the table's CHECK. */
const conflictPath = z.string().refine(isDetailPath, "path is not a plain relative path");
const conflictRef = z.string().refine(isDetailRef, "ref is not a plain branch name");
/**
 * D#519 MQ4-e2-a: the runner's verdict on a refused merge call, computed on the PRIVATE reviewed head against the private default (the mirror's HEAD). Shas, a ref name,
 * paths and a closed verdict: no content, diff or body. `unknown` carries nothing else; a platform or foreign verdict names the base it was computed against and at least one path.
 */
export const PlaneMergeConflictFacts = z
  .object({
    verdict: z.enum(PLANE_MERGE_CONFLICT_VERDICTS),
    paths: z.array(conflictPath).max(MAX_CONFLICT_FACT_PATHS).refine((ps) => new Set(ps).size === ps.length, "a path is named once"),
    base_sha: gitSha.optional(),
    base_ref: conflictRef.optional(),
  })
  .strict()
  .refine((f) => (f.verdict === "unknown" ? f.paths.length === 0 && f.base_sha === undefined && f.base_ref === undefined : f.paths.length > 0 && f.base_sha !== undefined && f.base_ref !== undefined), {
    message: "unknown carries nothing; a conflict verdict carries its paths and its base",
    path: ["verdict"],
  });
export type PlaneMergeConflictFacts = z.infer<typeof PlaneMergeConflictFacts>;

/**
 * The runner's content check, bound to both shas. `same` is the result of the shared change-set comparison (planePush/changeSet.ts); `incomplete`
 * means the runner could not know (a fetch failed, a tree was malformed, no merge base): it implies `same` false. `paths` are the public change set.
 */
export const PlaneMergeVerifyMessage = z
  .object({
    order_id: uuid,
    lease_generation: z.number().int().safe().min(1),
    reviewed_head: gitSha,
    public_head: gitSha,
    same: z.boolean(),
    incomplete: z.boolean(),
    paths: z.array(repoPath).max(MAX_PLANE_MERGE_PATHS),
    pairing_digest: z.string().regex(/^[0-9a-f]{64}$/),
    token_revoked: z.boolean(),
    /** D#483 S5-j2c1: only from a runner whose latest hello listed `ordered_facts_v1`; the cloud refuses it from any other (400). */
    ordered: PlaneMergeOrderedFact.optional(),
    /** D#483 S5-j2e-RUNNER: the overlap verdict on the private pair, only with an `ordered` fact that names an overlap, and only from a runner whose latest hello listed `overlap_facts_v1` and `ordered_facts_v1` (the cloud refuses it from any other, 400). */
    overlap_facts: PlaneMergeConflictFacts.optional(),
  })
  .strict()
  .refine((m) => !(m.same && m.incomplete), { message: "an incomplete check cannot be the same", path: ["same"] })
  .refine((m) => m.overlap_facts === undefined || m.ordered?.overlap === true, { message: "overlap facts are sent only with an ordering fact that names an overlap", path: ["overlap_facts"] });
export type PlaneMergeVerifyMessage = z.infer<typeof PlaneMergeVerifyMessage>;

/** What the runner did with the merge, as a HINT: the cloud reads GitHub itself before it records anything. */
export const PlaneMergeReportMessage = z
  .object({
    order_id: uuid,
    lease_generation: z.number().int().safe().min(1),
    result: z.enum(["merged", "enqueued", "refused", "aborted"]),
    http_status: z.number().int().min(100).max(599).optional(),
    abort_code: PlaneMergeAbortCode.optional(),
    /** D#519 MQ4-e2-a: only with a refused 405, and only from a runner that kept `conflict_facts_v1`. */
    conflict: PlaneMergeConflictFacts.optional(),
    token_revoked: z.boolean(),
  })
  .strict()
  .refine((m) => (m.result === "aborted") === (m.abort_code !== undefined), { message: "abort_code goes with result aborted, and only with it", path: ["abort_code"] })
  .refine((m) => m.conflict === undefined || (m.result === "refused" && m.http_status === 405), { message: "conflict facts go with a refused 405 and only with it", path: ["conflict"] });
export type PlaneMergeReportMessage = z.infer<typeof PlaneMergeReportMessage>;

export const EventsMessage = z.object({ run_id: uuid, lease_generation: leaseGeneration, events: z.array(LocalOnlyEvent).min(1).max(MAX_EVENTS_PER_BATCH) }).strict();

/** The deepest nesting `agentOutput` may have. Real envelopes are a few levels deep. */
export const MAX_AGENT_OUTPUT_DEPTH = 32;

/**
 * True when `value` nests no deeper than `maxDepth` and serialises to at most `maxBytes` characters. Depth is measured
 * first, with an explicit stack, because `JSON.stringify` overflows the stack at a few thousand levels: hostile input
 * must give a failed check, never an exception.
 */
export function isBoundedJson(value: unknown, maxDepth: number, maxBytes: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 1]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (typeof node !== "object" || node === null) continue;
    if (depth > maxDepth) return false;
    for (const child of Array.isArray(node) ? node : Object.values(node)) stack.push([child, depth + 1]);
  }
  try {
    return JSON.stringify(value).length <= maxBytes;
  } catch {
    // fx-swallow-ok: input that cannot be serialised is, by design, a failed check
    return false;
  }
}

/**
 * D#600 CX-1b (additive under C8 section 6; the cloud deploys first): what a runner says about the context a run loaded. Section codes
 * (a closed enum), integers, a sha256 per section and tool names (a closed enum) only: no free text, no path, no key outside this schema.
 * Every string is an enum member or a 64-character hex digest, so none can carry content. `measured` needs the first turn and the peak.
 */
const ledgerCount = safeInt.min(0).max(CONTEXT_MAX_COUNT);
export const ContextLedgerBody = z
  .object({
    basis: z.enum(["measured", "partial"]),
    sections: z
      .array(z.object({ code: z.enum(CONTEXT_SECTION_CODES), bytes: ledgerCount, sha256: z.string().regex(/^[0-9a-f]{64}$/), trimmed_bytes: ledgerCount, trimmed_reason: z.enum(CONTEXT_TRIMMED_REASONS).optional() }).strict())
      .max(64),
    first_turn_input: ledgerCount.optional(),
    peak_context: ledgerCount.optional(),
    // D#600 CX-9b (additive; the cloud deploys first): the latest main-thread turn's context in tokens. A runner that does not send it leaves the run without a figure ("Not recorded").
    last_context: ledgerCount.optional(),
    context_window: safeInt.min(1).max(CONTEXT_WINDOW_MAX_TOKENS).optional(),
    cache_read: ledgerCount.optional(),
    cache_write: ledgerCount.optional(),
    memory: ledgerCount.optional(),
    tool_output_bytes: z.object(Object.fromEntries(CONTEXT_TOOL_ENUM.map((tool) => [tool, ledgerCount.optional()])) as Record<(typeof CONTEXT_TOOL_ENUM)[number], z.ZodOptional<typeof ledgerCount>>).strict(),
    // D#600 CX-10a (additive): tool calls by tool, over the same closed list; a runner that does not send it leaves the row's null ("Not recorded").
    tool_call_counts: z.object(Object.fromEntries(CONTEXT_TOOL_ENUM.map((tool) => [tool, safeInt.min(0).max(CONTEXT_MAX_TOOL_CALLS).optional()])) as Record<(typeof CONTEXT_TOOL_ENUM)[number], z.ZodOptional<z.ZodNumber>>).strict().optional(),
    compactions: safeInt.min(0).max(1_000_000),
  })
  .strict()
  .refine((v) => v.basis !== "measured" || (v.first_turn_input !== undefined && v.peak_context !== undefined), { message: "a measured ledger names its first turn and its peak" })
  .refine((v) => v.first_turn_input === undefined || v.peak_context === undefined || v.peak_context >= v.first_turn_input, { message: "the peak is at least the first turn" });
export type ContextLedgerBody = z.infer<typeof ContextLedgerBody>;

/**
 * D#6 R-CHK-2 (C47): what the runner says about running the repository's approved check. `exit_code` is null when the check did not exit (killed at its cap, or not run); `summary` is
 * the last 4096 bytes of its combined output after redaction; `skipped_tests` is read from the test runner's summary line when there is one. Integers, a flag and redacted text only.
 */
export const CHECK_SUMMARY_MAX_BYTES = 4096;
/**
 * D#6 CHECK-FIX-SCOPE: the line the runner writes right after its own header lines and before the check's output tail, always (even when the header holds nothing). The cloud reads header lines only
 * before the first such line; anything after it is output, however it looks. A summary without it comes from a runner that did not write one, and its header lines cannot be told from output.
 */
export const CHECK_HEADER_END = "--- end of check header ---";
export const CHECK_EXIT_CODE_MAX = 1_000_000;
export const CHECK_DURATION_MS_MAX = 604_800_000;
export const CHECK_SKIPPED_MAX = 100_000_000;
// The bounds are the cloud's `run_checks` table's (migration 0888): a body this schema accepts must also be storable, or a crafted `done` could pass here and fail the finish.
/**
 * D#6 R-CHK-3d: why a check could not run safely (or was stopped from counting), as a closed code beside the summary. Optional, so a protocol 8 runner that omits it still works: the
 * cloud then records no reason. On the wire it is only a short lowercase word (a newer runner may name a reason this build does not know); the cloud maps any word outside this set
 * to `other` before it stores or shows anything, and a check that carries a reason never counts as passed. `other` is the generic code.
 * D#6 SCOPE-IN-JOB: `out_of_scope` is the runner saying it found changed files outside the job's `scope` and did not spend a check on them. It is a hint, never a verdict: the cloud still judges the
 * pull request against the list from its own rows, and a run the runner reported this way never ends as a pass. The summary of such a result holds a count only, never a path.
 * D#6 RUNNER-CHECK-SKIP-NO-COMMIT: `no_change` is the runner saying a fix round's branch tip is still the commit the round started from (the agent committed nothing), so it did not spend a check on it.
 * Also a hint, never a pass: the cloud still reads the branch itself, takes its existing no-commit path when it finds no new commit, and ends `check_failed` if it does find one. A cloud that does not know the word
 * reads it as `other`, a check that did not run.
 */
export const CHECK_NOT_RUN_REASONS = ["sandbox_unavailable", "sandbox_refused", "pin_failed", "protected_unreadable", "protected_changed", "not_restored", "start_failed", "not_set_up", "base_missing", "agent_not_stopped", "out_of_scope", "no_change", "other"] as const;
export type CheckNotRunReason = (typeof CHECK_NOT_RUN_REASONS)[number];
/** The closed code for a word off the wire or out of a row: a known code as it is, anything else `other`. */
export const checkNotRunReason = (word: unknown): CheckNotRunReason => (typeof word === "string" && (CHECK_NOT_RUN_REASONS as readonly string[]).includes(word) ? (word as CheckNotRunReason) : "other");
/**
 * D#6 CHECK-FAILFILES-TO-CLOUD: the names of the test files a failed check reported, so the card and the fix round can name them. Names only, never output or file contents. At most 20 names
 * (the card shows a short list; the runner counts the rest in `failed_files_more`), each at most 200 characters. Each is a plain repo-relative path: no leading slash, no `.`, `..` or
 * empty segment, no backslash or space, and no repeats.
 */
export const CHECK_FAILED_FILES_MAX = 20;
export const CHECK_FAILED_FILE_CHARS = 200;
export const CHECK_FAILED_FILES_MORE_MAX = 1_000_000;
const FAILED_FILE_NAME = /^[A-Za-z0-9_@+][A-Za-z0-9_./@+-]*$/;
/** The fixed log code written when a list is dropped. */
export const CHECK_FAILED_FILES_DROPPED = "check_failed_files_dropped";
export interface CheckFailedFiles {
  files: string[];
  more: number;
}
/** The list as the cloud keeps it. `value` is null when none was sent (or an empty one); `ok: false` is a malformed list, which the caller drops while the rest of the check stands. */
export function readCheckFailedFiles(files: unknown, more: unknown): { ok: true; value: CheckFailedFiles | null } | { ok: false } {
  if (files === undefined && more === undefined) return { ok: true, value: null };
  if (!Array.isArray(files) || files.length > CHECK_FAILED_FILES_MAX) return { ok: false };
  const moreCount = more === undefined ? 0 : more;
  if (typeof moreCount !== "number" || !Number.isSafeInteger(moreCount) || moreCount < 0 || moreCount > CHECK_FAILED_FILES_MORE_MAX) return { ok: false };
  const seen = new Set<string>();
  for (const name of files as unknown[]) {
    if (typeof name !== "string" || name.length > CHECK_FAILED_FILE_CHARS || !FAILED_FILE_NAME.test(name) || name.split("/").some((part) => part === "" || part === "." || part === "..") || seen.has(name)) return { ok: false };
    seen.add(name);
  }
  if (files.length === 0) return moreCount === 0 ? { ok: true, value: null } : { ok: false };
  return { ok: true, value: { files: files as string[], more: moreCount } };
}
export const DoneCheck = z
  .object({
    exit_code: safeInt.min(-CHECK_EXIT_CODE_MAX).max(CHECK_EXIT_CODE_MAX).nullable(),
    duration_ms: safeInt.min(0).max(CHECK_DURATION_MS_MAX),
    timed_out: z.boolean(),
    skipped_tests: safeInt.min(0).max(CHECK_SKIPPED_MAX).nullable(),
    // No NUL: the cloud's text column refuses it and the finish would abort.
    summary: z.string().max(CHECK_SUMMARY_MAX_BYTES).refine((text) => !text.includes("\u0000"), { message: "the summary holds no NUL" }),
    reason: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).optional(),
    // Read with `readCheckFailedFiles` by the cloud, not refused here: a malformed list is dropped and must not turn the whole `done` into a 400.
    failed_files: z.unknown().optional(),
    failed_files_more: z.unknown().optional(),
    // #751: the generated files the runner found equal to a fresh generator run on the result, so the cloud's scope check may count them in scope. Read with `readDerivedFresh`, not refused
    // here: anything but a short list of known outputs is no vouching, and the rest of the check stands.
    derived_fresh: z.unknown().optional(),
    // The commit the runner published in this run (CHECK_COMMIT_PROTOCOL). Absent: nothing was published, or an older runner. The cloud confirms it before it stores it.
    commit: gitSha.optional(),
  })
  .strict()
  // A check stopped at its cap did not exit.
  .refine((check) => !check.timed_out || check.exit_code === null, { message: "a timed-out check has no exit code", path: ["exit_code"] });
export type DoneCheck = z.infer<typeof DoneCheck>;

/** The most paths a conflict attestation lists; more than this is `truncated`, which the cloud never reads as a pass. */
export const MAX_CONFLICT_ATTEST_PATHS = 100;
/**
 * D#519 MQ4-e2-c1 (C18): what a runner says about the end of a merge-conflict round: closed facts about the result, computed in its mirror against the anchors the cloud signed in the job.
 * Paths only (the detail-path rules), never content, a diff, a message or an author. The cloud accepts it only for a run it issued whose signed job carries `conflict_round`, whose round
 * row it holds, and only from a runner that kept `conflict_facts_v1`; nothing here is a verdict.
 */
export const ConflictAttestation = z
  .object({
    head: gitSha,
    // One parent (a commit that is not a merge) or two; the cloud's judge reads anything but a merge of the signed anchors as a stop.
    parents: z.array(gitSha).min(1).max(2),
    from_sha: gitSha,
    base_sha: gitSha,
    history: z.enum(["descendant", "not"]),
    pushed_by_round: z.boolean(),
    second_parent_on_default: z.boolean(),
    still_conflicting: z.enum(["yes", "no", "unknown"]),
    touched_paths: z.array(conflictPath).max(MAX_CONFLICT_ATTEST_PATHS).refine((ps) => new Set(ps).size === ps.length, "a path is named once"),
    truncated: z.boolean(),
  })
  .strict();
export type ConflictAttestation = z.infer<typeof ConflictAttestation>;

/** `done` is a hint. The cloud checks GitHub itself; `agentOutput` is stored as advisory only. */
export const DoneMessage = z
  .object({
    run_id: uuid,
    lease_generation: leaseGeneration,
    // D#6 R3b (C12 section 2.8; additive under C8 section 6): the Claude Code session the run ended in, so a fix round can resume it.
    session_id: z.string().regex(SESSION_ID_PATTERN).optional(),
    agentOutput: z
      .record(z.unknown())
      .refine((value) => isBoundedJson(value, MAX_AGENT_OUTPUT_DEPTH, MAX_ENVELOPE_INPUT_BYTES), { message: "agentOutput is too large or too deeply nested" })
      .optional(),
    context_ledger: ContextLedgerBody.optional(),
    check: DoneCheck.optional(),
    // D#519 MQ4-e2-c1: only from a runner at protocol 14 that kept `conflict_facts_v1`, and only at the end of a conflict round (the cloud checks both; anything else is a 400).
    conflict_attest: ConflictAttestation.optional(),
  })
  .strict();

/**
 * A registration secret is `fxrr_` (the one-time code a signed-in person copies) or `fxrp_` (a provisioning token for a machine with no browser, D#605 FL-6), then 32 to 128
 * letters or digits. The cap keeps a hostile body from reaching the hash.
 */
export const REGISTRATION_CODE_PATTERN = /^fxr[rp]_[A-Za-z0-9]{32,128}$/;

/** The longest runner name, in characters (code points), as in `runner_settings` (migration 0783). */
export const RUNNER_NAME_MAX = 64;
// The name rule of `runner_name_valid` (0783), written the same way: no control character (C0, DEL, C1), no Unicode Default_Ignorable_Code_Point
// (soft hyphen, zero-width and bidirectional marks, variation selectors, tag characters ...), and at least one character that is none of those,
// whitespace, or the blank braille cell, so a name cannot render as nothing. The database repeats the test; this one only gives a clean 400.
const RUNNER_NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f-\u1160\u17b4-\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufff8\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/u;
const RUNNER_NAME_VISIBLE = /[^\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u2800\u3000]/u;
// No `u` flag on purpose: with it a lone surrogate is one code point and the pair test below would not see it.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** True for a name the cloud stores: 1 to 64 printable characters, nothing invisible or controlling. Never trims or repairs. */
export function isValidRunnerName(name: string): boolean {
  // A lone UTF-16 surrogate cannot be written as UTF-8: the database driver would store U+FFFD in its place, which is not what was sent. Refused here, so the stored name is exactly the sent one.
  return !LONE_SURROGATE.test(name) && [...name].length >= 1 && [...name].length <= RUNNER_NAME_MAX && !RUNNER_NAME_FORBIDDEN.test(name) && RUNNER_NAME_VISIBLE.test(name);
}
export const RunnerName = z.string().max(RUNNER_NAME_MAX * 2).refine(isValidRunnerName, { message: "a runner name is 1 to 64 printable characters" });

// `name` (D#605 FL-2) is optional: a runner built before it sends none, and its row then reads as an unnamed runner.
export const RegisterMessage = z.object({ code: z.string().max(133).regex(REGISTRATION_CODE_PATTERN), public_key_jwk: Ed25519PublicJwk, name: RunnerName.optional() }).strict();

/**
 * The cloud's 201 reply to a registration (cloud to runner, so it is not one of `RUNNER_MESSAGES`). `account_id` and
 * `credential_mode` are read from the stored runner row, never from the request: the runner compares the mode with the
 * one it was asked to register for, and keeps the account for display only. Strict, so a reply with anything else is refused.
 */
export const RegisterResponse = z.object({ runner_id: uuid, account_id: uuid, credential_mode: CredentialMode }).strict();
export type RegisterResponse = z.infer<typeof RegisterResponse>;

export const RevokeMessage = z.object({ reason: z.string().max(200).regex(/^[^\u0000-\u001f\u007f]*$/).optional() }).strict();

/** The complete set of runner-to-cloud messages. A test pins these keys. */
export const RUNNER_MESSAGES = {
  hello: HelloMessage,
  claim: ClaimMessage,
  heartbeat: HeartbeatMessage,
  git_ticket: GitTicketMessage,
  plane_push_token: PlanePushTokenMessage,
  plane_push_pairing: PlanePushPairingMessage,
  plane_push_report: PlanePushReportMessage,
  memory_proposals: MemoryProposalsMessage,
  memory_sync: MemorySyncMessage,
  app_publish: AppPublishMessage,
  plane_merge_claim: PlaneMergeClaimMessage,
  plane_merge_verify: PlaneMergeVerifyMessage,
  plane_merge_report: PlaneMergeReportMessage,
  deploy_order_claim: DeployOrderClaimMessage,
  deploy_order_report: DeployOrderReportMessage,
  events: EventsMessage,
  done: DoneMessage,
  register: RegisterMessage,
  revoke: RevokeMessage,
} as const;

export type RunnerMessageName = keyof typeof RUNNER_MESSAGES;
export type RunnerMessage<N extends RunnerMessageName> = z.infer<(typeof RUNNER_MESSAGES)[N]>;

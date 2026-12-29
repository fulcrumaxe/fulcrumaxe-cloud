import type { PoolClient } from "pg";
import type { DepsCause } from "@fx/core/src/runActions/depsCause.js";
import type { SandboxVerifySpec } from "./sandboxVerify.js";
import type { Product, Role } from "./types.js";
import type { BrowserMethod, ContextSection, ContextSpill, FixRoundKind, JobMemory } from "@fulcrumaxe/runner-protocol";
import type { ContextAssembly } from "./contextLedgerWriter.js";
import type { DenyReason, ReserveParams } from "@fx/spend";
import type { RunFunding } from "./funding.js";
import type { ModelFailureCode } from "./modelFailure.js";
import type { RunLimits } from "./meteringGuard.js";
import { SandboxTarget, type SandboxTargetDeps } from "./targets/sandboxTarget.js";
import { RunnerTarget, type RunnerTargetDeps } from "./targets/runnerTarget.js";
import { VerifiedTarget } from "./targets/verifiedTarget.js";

/**
 * D#2 H09b, correction C10: `startAgentRun` depends on an
 * `ExecutionTarget`, never on `SandboxPort` directly. It owns the work
 * every target shares: resolving the run; inserting/moving `agent_runs`
 * rows; the Workflow hook, raced against a watchdog; writing
 * `run_events`; handing off to the gate. One Workflow, one state
 * machine, one events table, one gate.
 *
 * `SandboxTarget` (targets/sandboxTarget.ts) is the only adapter built in
 * this slice (H09b1); D#6 adds `RunnerTarget` later behind this same
 * interface. "Outside `SandboxTarget`, no H09b code may assume there is a
 * sandbox" -- `startAgentRun.ts`/`cancelRun.ts` are forbidden
 * (test/importBoundary.test.ts, pass/fail 9) from importing
 * `sandboxPort`/`fakeSandbox`/`firewallPolicy`/`sandboxEnv`/`networkPolicy`/
 * `@fx/spend` directly; only `targets/sandboxTarget.ts` may.
 */

/** C10: the `repos.execution_mode` column is `text NOT NULL DEFAULT 'sandbox'` with a named CHECK. D#6 R1b widened
 * that CHECK to `runner_local`; R3a (migration 0714) widens `agent_runs_execution_mode_check` and registers the
 * target. D#6 R5b-1 (C38) adds `runner_verified` to both CHECKs and to the registry; the route still refuses it until R5b-2b. */
export type ExecutionMode = "sandbox" | "runner_local" | "runner_verified";

/** What `agent_runs.runtime` a target's runs are stamped with (D#6 C12 A1). It comes from the target, never a literal at
 * the call site: the sandbox writes `production`, a runner writes `runner`. */
export type TargetRuntime = "production" | "runner";

/** C10: "a lost runner is `running -> failed`, with
 * `failure_reason: 'runner_lost'`... a closed enum that includes
 * `runner_lost`, which nothing produces in v1." No H09b1 path produces
 * any of these (H09b2 wires key-failure/mid-run-kill; D#6's sweeper is
 * the eventual producer of `runner_lost`). */
export type FailureReason =
  | "runner_lost"
  /** D#6 R2a0: the runner was revoked (by its owner, an admin, or because its registrant lost admin) while it held the run. */
  | "runner_revoked"
  | "model_key_broken"
  /** D#483 S5-k2: the provider answered out-of-credit. The customer's connection is recorded broken for credits; this is not a failed key and not an ordinary run failure. */
  | "model_credits_exhausted"
  | "sandbox_error"
  | "internal_error"
  /** The agent command never came up inside the start window (the sandbox exists, nothing runs in it). */
  | "agent_start_timeout"
  /** The sandbox was stopped or deleted from outside while the run was still `running`. */
  | "sandbox_stopped"
  /** A preview's repository could not be cloned before the agent started (failed, or took too long). */
  | "clone_failed"
  /** The agent ended cleanly but wrote no AGENT_OUTPUT, so there is no result to act on. A retry can produce one. */
  | "empty_agent_output"
  /** A builder wrote its account but no report block, also when asked once for it: nothing is read from the text, and a person looks at its branch. */
  | "report_block_missing"
  /** A preview's repository is over the clone size limit. */
  | "clone_too_large"
  /** A reviewer's checkout could not show the change (no merge base with the base branch, or an empty diff): the run ended before its agent was started. */
  | "review_diff_unavailable"
  /** A reviewer's project can never be installed (`DEPS_CAUSE_WORDS`): the run ended before its agent was started. */
  | DepsCause
  /** An executor build found its persistent sandbox in use by another session, and refused to touch it. */
  | "sandbox_busy"
  /** D#6: the provider refused a browser check's start for its rate limit before its tester began. The check is tried again. */
  | "sandbox_rate_limited"
  /** D#6 C12 A9: the reasons R2b's criteria name. Nothing in R3a produces them; the type carries them so R2b's writers
   * (claim, done, sweeper, events) record a member of this closed set. */
  | "public_repo"
  | "repo_visibility_unknown"
  | "no_commit"
  | "scope_violation"
  | "usage_limit"
  | "credential_mismatch"
  | "queue_ttl"
  /** D#6 R2b-3 (C21 section 7): a runner run still `running` two hours after it started; the sweeper's `timed_out` write records it. */
  | "wall_clock_limit"
  /** D#6 R2b-3 (C21 section 7): an executor's changes could not be checked against the Spec's file scope (no scope on record, or one the matcher cannot read), so no pull request is opened. */
  | "scope_unknown"
  /** D#6 R2b-3f (C23 section 4): GitHub permanently refused to open the pull request for an executor's branch (a 422 on create that is not the draft-unsupported one, or an open pull request on the branch that our App did not open). No pull request exists; the branch is kept. */
  | "pr_rejected"
  /** A caller that cannot wait for a runner to claim a run was handed a queued one and cancelled it (`failClosedOnQueued`). */
  | "queued_not_supported"
  /** D#6 R4a-2 (C24 section 1): the runner refused the job it was given (a key or hash mismatch with the cloud), or saw it twice. The runner's closed `detail` is kept on the stored `run_ended` event. */
  | "job_refused"
  /** D#6 R4a-2 (C24 section 1): the agent stopped without a result. It would stop the same way again, so no follow-up is made. */
  | "agent_failed"
  /** D#6 RUNNER-AGENT-NO-FULLCHECK: the runner job's own memory limit ended the agent (the kernel's OOM killer in the job's scope). Same on a retry, so no follow-up. */
  | "resource_limit"
  /** The local runner's turn limit stopped the agent. Not started again by itself. */
  | "turn_limit"
  /** D#6 R4a-2 (C24 section 1): the runner could not start the agent (sandbox, binary, login or flags). Same on a retry, so no follow-up. */
  | "runner_setup_failed"
  /** D#6 R2b (C24 section 2): a repo left `runner_local`, and its queued runner runs were cancelled with it (the user's own change ended them). */
  | "execution_mode_changed"
  /** D#599 PL-1: an item's placement was changed, and its queued runs on the side it left were cancelled (the owner's own change ended them). */
  | "placement_changed"
  /** D#483 S5-k3b-2c: the provider had no room (`createSandbox` answered 429) before the run started. It ends `cancelled`, not `failed`, and the item waits in the capacity queue. A TypeScript set; no database CHECK. */
  | "provider_capacity"
  /** D#6 R4a-3b (C25 section 1.4): a fix round's push was rejected because the pull request's branch moved while the agent worked. A retry runs on the new head, so no follow-up. */
  | "push_rejected"
  /** D#6 R4a-7: the owner took the run over by hand on the runner machine (`fx-runner attach --take-over`). The run ends with no result and no push, so it never counts toward a merge gate. */
  | "taken_over"
  /** D#6 R-CHK-3 (C47): the repository's approved check failed, timed out or could not start. The run ends with no pull request and a fix round follows (a limited number). */
  | "check_failed"
  /** A check-only run whose check never started (no dev shell, no safe sandbox). Nothing was checked: it clears nothing and the hold stays. */
  | "check_not_run"
  /** D#599 HO-2b: the run stopped at a checkpoint (or at its deadline) so the other side can continue it. It ends `cancelled` with no result and no pull request; its work is on the run branch and the next run continues from there. */
  | "handed_off"
  /** D#845 ON-10a: a survey run's answer was missing or was not a valid project draft. The run ends `failed` with no draft stored; a survey is never retried as a run. */
  | "survey_output_invalid";

/** What a target reports once a dispatched run reaches a terminal
 * outcome. `SandboxTarget` builds this from the sandbox's last
 * `NormalizedEvent` (or its absence) and hands it to the Workflow hook
 * named by `dispatch`'s `hookToken`.
 *
 * D#2 H09b2 (C10's revised criteria 2/4, H09.5/H09.8): `"killed_spend"` is
 * a THIRD outcome alongside `"succeeded"`/`"failed"` -- distinct from
 * `"failed"` because `agent_runs.status`'s own vocabulary
 * (`statusTransitions.ts`) treats `killed_spend` as a sibling terminal
 * value reachable from `running`, not a `failureReason` under `"failed"`.
 * A mid-run spend kill (H09.8) reports `"killed_spend"`; a model-key
 * failure (H09.5) reports `"failed"` with `failureReason: "model_key_broken"`. */
export interface TerminalReport {
  status: "succeeded" | "failed" | "killed_spend" | "timed_out";
  failureReason?: FailureReason;
  envelope?: Record<string, unknown> | null;
  tokensIn?: number;
  tokensOut?: number;
  usd?: number;
  /** D#2 H09b2 (H09.9): the sandbox-side session id, when the run reported
   * one -- `finalize` persists this onto `agent_runs.cc_session_id` so a
   * later `resumeAgentRun` can find it. */
  sessionId?: string;
  /** D#2 H09b2 (H09.5): the specific HTTP-shaped code a model-key failure
   * carried (401/403, or `"credits_exhausted"`), when `failureReason` is
   * `"model_key_broken"` or `"model_credits_exhausted"`. `finalize` uses this
   * ONLY to decide whether to call `ConnectionStatusPort.markBroken` (401/403
   * only) -- see `modelFailure.ts`'s own doc comment. */
  modelFailureCode?: ModelFailureCode;
  /** D#2 H14c-5b-2a (C48 LIMIT-END): set when the run ended because it
   * reached a limit (`timed_out`, or `killed_spend` for `per_run_usd`).
   * `finalize` turns it into the checkpoint row. Absent for a failure. */
  limit?: RunLimit;
  /** D#2 H14c-5c-2a (X-4): in-run extensions this run used; absent when none. */
  extensionsUsed?: number;
  /** D#2 H14c-5c-1 (C48 W-3): the agent's own "won't finish" (`timed_out`, no
   * `limit`). `summary` is untrusted display text: `finalize` writes it to the
   * `checkpoint` event and nothing ever reads it as an instruction or input. */
  agentCheckpoint?: { summary: string };
  /** Why a `killed_spend` run was killed: its own cap, or the monthly budget. */
  abortReason?: "per_run_cap" | "monthly_budget";
  /** The metering summary (C46 MP-PLAUS; produced by H14c-5b-2b). */
  metering?: { meteredUsd: number; reportedUsd: number | null; flags: string[]; modelCalls?: number };
}

/** The runner's own limit set (meteringGuard.ts), as carried on a run. */
export type RunLimitsInput = RunLimits;

/** Which limit ended a run, the limit's value and what was observed. */
export interface RunLimit {
  kind: "run_time" | "model_calls" | "per_run_usd" | "turns" | "silence";
  limit: number;
  observed: number;
}

/**
 * D#2 H14c-3-3a-3 (P2): what the hook carries. The target has ALREADY finalized the run (its terminal status row is
 * the durable record), so the hook is only a wake-up: the run's id and the terminal status, fixed fields, nothing the
 * agent wrote. The full report (with the agent's envelope) never leaves the process that produced it except into
 * `agent_runs`, and never goes into the Workflow service's event log.
 */
export interface HookResult {
  runId: string;
  status: TerminalReport["status"];
}

/** Why `admit` refused: `@fx/spend`'s deny reasons (a type-only import, so no runtime dependency) plus the target's own
 * reasons. `unknown_model` is the sandbox's. The rest are the runner's (D#6 C12 section 2.2): the day's run cap, a public
 * repo, a repo whose visibility could not be read, and a role no runner may run. */
export type AdmitDenyReason =
  | DenyReason
  | "unknown_model"
  /** The model needs a newer CLI than the pinned sandbox image carries. No other model is used instead. */
  | "model_needs_newer_sandbox"
  | "backend_not_selectable"
  | "runner_daily_limit"
  | "public_repo"
  | "repo_visibility_unknown"
  | "role_not_runner_eligible"
  | "verified_review_not_wired"
  /** Bug 135: no runner of the account that covers the repository and the role lists the capability the role needs (`RUNNER_CAPABILITY_FOR_ROLE`); the person updates or pairs one. */
  | "no_capable_runner"
  /** D#845 ON-10b1: the project survey runs on the person's own machine only; our sandbox never takes it (Ruling 88 item 1, door 4 of 4). */
  | "role_runner_only";

/**
 * D#599 PL-2: why a run was refused before its row was written. The target's own `AdmitDenyReason`s that need no money or row to decide, plus
 * the repository's stored cloud-verified consent no longer being the current wording. A closed set: it reaches a person as a code.
 */
export type TargetPrecheckReason = Extract<AdmitDenyReason, "backend_not_selectable" | "public_repo" | "repo_visibility_unknown" | "role_not_runner_eligible" | "verified_review_not_wired" | "role_runner_only" | "no_capable_runner">;
export type PrecheckDenyReason = TargetPrecheckReason | "verified_consent_stale";

/** What a target's `precheck` is given: the facts of a run that exist before its row does. */
export interface PrecheckRun {
  accountId: string;
  repoId: string;
  role: string;
  backend?: string;
}

/** The same set at run time, for the one write site. A record, so a new reason fails tsc here until it is listed. */
const ADMIT_DENY_REASON_SET: Readonly<Record<AdmitDenyReason, true>> = {
  unknown_model: true,
  model_needs_newer_sandbox: true,
  backend_not_selectable: true,
  account_not_active: true,
  model_connection_not_ok: true,
  model_credits_exhausted: true,
  per_spawn_cap_exceeded: true,
  work_item_cap_exceeded: true,
  envelope_exceeded: true,
  model_budget_exceeded: true,
  compute_cap_exceeded: true,
  surface_off: true,
  runner_daily_limit: true,
  public_repo: true,
  repo_visibility_unknown: true,
  role_not_runner_eligible: true,
  verified_review_not_wired: true,
  role_runner_only: true,
  no_capable_runner: true,
};
export const isAdmitDenyReason = (reason: unknown): reason is AdmitDenyReason =>
  typeof reason === "string" && Object.hasOwn(ADMIT_DENY_REASON_SET, reason);

/** C10: "`admit` returns `{admitted:true}` or `{admitted:false, reason}`.
 * It refuses a run before anything is created." `reason` is a closed set: it
 * becomes the run's `failure_reason`, which a customer can read, so it is never free text. */
export type AdmitResult = { admitted: true } | { admitted: false; reason: AdmitDenyReason };

/** C10: "`cancel(run)` returns `{settled_usd, released_usd}` and is
 * idempotent." */
export interface CancelResult {
  settled_usd: number;
  released_usd: number;
}

/**
 * The run-shaped input every `ExecutionTarget` method takes. Deliberately
 * target-agnostic -- nothing here is sandbox-specific.
 *
 * `spend` reuses `@fx/spend`'s own `ReserveParams` (minus `accountId`/
 * `runId`, already carried via `id`) rather than re-declaring every
 * cap/budget field. This is a type-only import -- the import-boundary
 * rule (pass/fail 9) is about runtime dependency surface, not types that
 * erase to nothing.
 */
export interface ExecutionRun {
  id: string;
  accountId: string;
  workItemId?: string | null;
  parentRunId?: string | null;
  /** D#6 R3a: the member who started the run (`agent_runs.initiated_by`). Written at insert only; a runner's
   * subscription binding (R2b) reads it. Absent for a run no member started. */
  initiatedBy?: string | null;
  role: Role;
  product: Product;
  /** `repos.id` -- required (and UUID-validated by `sandboxNameFor`)
   * only for the executor role's `ex-{repoId}-{pr}` sandbox name;
   * ignored by every other role. */
  repoId?: string;
  /** Required, and only meaningful, for the executor role. */
  pr?: number;
  headSha?: string | null;
  roleCard: string;
  prompt: string;
  model: string;
  /**
   * D#221 R1b: the agent backend, by registered name. Absent = "claude-code". Resolved once, at `admit`: a name the
   * registry does not select refuses the run (`backend_not_selectable`) before anything is reserved. The run row's
   * `backend` column (0735) is fixed at insert, and a fix round's resume must find the same name on the run it continues.
   */
  backend?: string;
  /**
   * D#6 R2b-3 (C22 section 2): a runner follow-up of a fix round names the branch the lost round was on. `RunnerTarget.resume` passes it
   * to the job issuer, which refuses the run unless the branch it derives for the work item is exactly this one. Absent for every other run.
   */
  continuesBranch?: string;
  /**
   * D#599 PL-2b-2: the pull request number of an item pull request branch (`fx/issue-<n>`) that `continuesBranch` names. Set with it by a cross-side start
   * (`StartAgentRunInput.continues`); the runner job issuer reads GitHub and signs the number only if GitHub agrees. Never set for a run branch.
   */
  continuesPrNumber?: number;
  /**
   * FIXROUND-BASE-SYNC (R2-b): the base-branch tip the cloud brought the item's pull request branch up to date with, set with `continuesPrNumber`. The issuer signs it as `continues.base_sha`,
   * the diff base of the round's public publish. Never set for a run branch, and never taken from a runner.
   */
  continuesBaseSha?: string;
  /**
   * FIXROUND-REPUBLISH (R2-c0): the branch `continuesBaseSha` was brought up to date on. The issuer signs the base only when the branch it resolves for the continuation is this very one, so a base the
   * cloud chose for one branch can never ride a job that continues another. Always set with `continuesBaseSha`.
   */
  continuesBaseBranch?: string;
  /**
   * D#519 MQ4-e2-c1 (C19): set only by a merge-conflict round's start, from the round row the conflict code holds when it starts the run. The runner job issuer copies it into the signed job as
   * `conflict_round`, without reading the database. Never set by any other start, and never taken from a runner.
   */
  conflictRound?: { fromSha: string; baseSha: string; baseRef: string };
  /** D#749 V2c-1: how a deploy verifier run drives its browser. Set by the verify stage's start (the cloud's own choice) on that role's run and on no other; the job issuer signs it as `browser_method`. */
  browserMethod?: BrowserMethod;
  /** D#6 P5: a deploy verifier run in our sandbox. The method and the app's address; never a credential. */
  verify?: SandboxVerifySpec;
  /**
   * D#6 RUNNER-CHECK-SKIP-NO-COMMIT: which kind of fix round this run is, set only by the cloud's own check-fix or review-fix start and never taken from a runner. The issuer signs it as `fix_round_kind` on an
   * executor job that continues a branch; any other start leaves it unset and its job carries no such key.
   */
  fixRoundKind?: FixRoundKind;
  /**
   * D#6 CHECK-FIX-SCOPE: plain files a check-fix round adds to its job's `scope` for this one job: the failed test files the cloud counted as inside the change from the failed run's stored check summary.
   * Set only by the cloud's own check-fix start, never taken from a runner. The issuer applies it only to a job that is a `check_fix` round and re-tests every path; it never touches the Spec.
   */
  scopeExtra?: readonly string[];
  /**
   * D#599 PL-2b-2: set on a run that starts a round on a branch another side opened (not a follow-up): `RunnerTarget.dispatch` then issues a continuation
   * with no session (a foreign session is never claimed). A follow-up of a lost round sets `continuesBranch` alone and goes through `resume`.
   */
  continuesFresh?: boolean;
  /** Set only for a `CHECK_RUN_ROLE` run: run the repository's check on this commit of the continued branch, with no model. Set by the cloud alone. */
  checkOnly?: { headSha: string; parentRunId: string };
  workdir?: string;
  /**
   * D#2 RLR-5: the caller starts a slice follower for this run (and only such a caller sets it: `worker/src/starter.ts`, which follows every run it starts). A sandbox target with
   * a reader setting hands the run's log to that follower only when this is set; every other run is read in the invocation that starts it, exactly as before.
   */
  slice?: true;
  /** D#600 CX-1a: the assembled prompt's sections (code, bytes, hash, trimmed bytes), stored on the run's context ledger. The prompt assembler (CX-2) supplies them; absent = none recorded. */
  contextSections?: readonly ContextSection[];
  /** D#600 CX-10a: how long the cloud took to assemble this prompt (and whether it built the repo map), stored on the run's context ledger. Absent: not recorded. */
  contextAssembly?: ContextAssembly;
  /** D#601 MEM-3: the token estimate of the memory the prompt carries, recorded on the run's context ledger. Absent: not recorded (a run that did not recall, such as a fix round). */
  memoryTokens?: number;
  /**
   * D#601 MEM-3b: the recalled memory of a RUNNER run, split by who wrote it (`person`: approved entries a person wrote; `fenced`: the rest), which the job issuer signs into
   * the job so the runner renders it. The prompt then holds none of it. Absent: the run recalled nothing, or is not a runner run. A sandbox target ignores it.
   */
  jobMemory?: JobMemory;
  /**
   * D#600 CX-2: a fix round's resume may send a short prompt (the Spec "unchanged") because the session it continues holds the Spec. When that session's
   * snapshot has expired, `SandboxTarget.resume` starts a fresh session instead, which holds nothing: it is given this prompt (the same round with the
   * Spec body) and these sections instead. Absent: the fresh session gets `prompt`.
   */
  fallbackPrompt?: string;
  fallbackContextSections?: readonly ContextSection[];
  /**
   * D#600 CX-4a: the prompt was cut and its cut text is in these files, which a SANDBOX target writes to `/fx/context/<code>.md` before the agent starts.
   * If a file cannot be written it sends `uncut.prompt` and records `uncut.sections` instead: a cut never happens without a readable file. A runner target
   * puts the files in the signed job (`spill`), which the runner writes under its own spill root (D#600 CX-4b); a cut prompt is never sent to a runner without them. `fallbackContextSpill` is the same for `fallbackPrompt`.
   */
  contextSpill?: ContextSpill;
  fallbackContextSpill?: ContextSpill;
  /**
   * D#2 PREVIEW-RUNNER-EVENTS: the repository to clone into `workdir` before the agent starts. D#483 S4-b2a: with `sha` (the proposal verifier only),
   * exactly that commit is fetched and checked out, and a commit that cannot be fetched fails the launch (`CloneError`); without it, the default branch.
   */
  cloneRepo?: { owner: string; name: string; sha?: string; reviewBase?: string };
  capUsd: number;
  /** Milliseconds. Spec: "2 h default". */
  timeoutMs?: number;
  /** D#2 H14c-3-2d-1: this run's limits, handed to the port at start and resume.
   * Absent = the port's defaults. */
  limits?: RunLimitsInput;
  /** D#2 H14c-3-2e: how many in-run extensions this run may take (the seat's bounded value). Absent = the run is not extendable. */
  maxExtensions?: number;
  spend: Omit<ReserveParams, "accountId" | "runId">;
  /** D#2 H09b2, correction C16: which account's spend/model-key this run
   * draws on. Omitted (or `{kind:'self'}`) means "the run's own account" --
   * every H09b1 caller is unchanged. See `funding.ts`. */
  funding?: RunFunding;
  /**
   * D#845 ON-10b1: the sandbox engine this run cannot go without. The job issuer signs it as `requires_engine`, and the claim hands the job only to a runner whose reported engine is that one.
   * Only the survey's start sets it, from the placed machine's reported engine; never taken from a runner.
   */
  requiresEngine?: "microvm";
}

/**
 * D#6 C12 section 2.1: what `dispatch` and `resume` return. A sandbox run starts at once and hands back the token of the
 * Workflow hook that its end will resume. A runner run starts nothing: it waits in `pending` until a runner claims it, and
 * no hook exists for it (section 2.6). `queued: true` is that case, and the caller leaves the run `pending`.
 */
export type DispatchResult = { hookToken: string; /** D#2 RLR-5: set when the run is read in slices: when its agent command started (epoch ms), for the first slice. */ startedMs?: number } | { queued: true };

export interface ExecutionTarget {
  /** D#6 C12 A1: the `agent_runs.runtime` this target's runs are stamped with. */
  readonly runtime: TargetRuntime;
  /** D#6 R5b-2a: a target that serves one role on another target (the cloud-verified mode runs its reviewers in our sandbox) answers it here. */
  forRole?(role: string): ExecutionTarget;
  /**
   * `client` is the caller's OWN transaction client: `startAgentRun`
   * inserts `agent_runs` inside one `withTenant` transaction and passes
   * that same client here, so a real `reserveWith(client, …)` (D#31
   * API-1, not merged when this branch was cut) could later commit the
   * reservation and the insert atomically. `SandboxTarget`'s `admit`
   * accepts `client` for that future signature but calls
   * `reserve(pool, …)` in a separate transaction today -- see
   * targets/sandboxTarget.ts's header for the documented gap.
   */
  admit(run: ExecutionRun, client: PoolClient): Promise<AdmitResult>;
  /**
   * D#599 PL-2: the refusals that need no money and no row, decided BEFORE the run's row is inserted, so a refusal leaves nothing behind (no
   * run, no event, no idempotency claim). `startAgentRun` and `resumeAgentRun` call it with the facts of the run about to be created; a target
   * without one has nothing to check here, and its `admit` still runs after the insert. A throw is a refusal too: the caller fails closed.
   */
  precheck?(run: PrecheckRun): Promise<{ ok: true } | { ok: false; reason: PrecheckDenyReason }>;
  dispatch(run: ExecutionRun): Promise<DispatchResult>;
  cancel(run: ExecutionRun): Promise<CancelResult>;
  /**
   * D#2 H09b2 (C10's revised criterion 5, H09.9): "`resume` uses the same
   * sandbox name and `--resume <cc_session_id>` from `agent_runs`. When
   * the snapshot has expired (fake: `NotFound`), it falls back to a fresh
   * executor seeded with the PR diff." `sessionId` is `agent_runs.cc_session_id`
   * from the run being resumed (the caller's job, not this interface's);
   * seeding the fresh fallback's prompt with the PR diff is the CALLER's
   * job too -- `run.prompt` is whatever the caller already built.
   */
  resume(run: ExecutionRun, sessionId: string | null): Promise<DispatchResult>;
  /**
   * D#2 H09b2 (C10's revised criteria 2-4, H09.5/H09.7/H09.8): called once
   * a dispatched run's hook has resumed (or the caller decided the run's
   * outcome some other target-agnostic way) with the `TerminalReport` the
   * hook carried. Writes the run's final `agent_runs.status`/result
   * columns, settles or releases whatever `admit` reserved, and (for
   * `failureReason: "model_key_broken"`) marks the tenant's model
   * connection broken and pauses its other queued runs. Idempotent the
   * same way `cancel` is: a repeat call for an already-terminal run is a
   * no-op settle (nothing left `admit` opened to close).
   */
  finalize(run: ExecutionRun, report: TerminalReport): Promise<CancelResult>;
  /**
   * A run still `running` whose compute is gone (its sandbox was stopped or deleted from outside): settle it as
   * failed. Looks at the provider on each call and changes nothing while the compute is still there or the answer
   * is in doubt. Optional: a target without it is never swept for lost runs.
   */
  settleIfLost?(run: ExecutionRun): Promise<LostRunOutcome>;
  /**
   * D#2 RLR-5: one step of the follower's reading of a run whose log is read in slices (see `FollowSliceResult`). Optional: a target that reads nothing in
   * slices has none, and the follower only polls its status.
   */
  followSlice?(run: ExecutionRun, o: { deadlineMs?: number; startedMs?: number }): Promise<FollowSliceResult>;
  /** D#2 RLR-5: the follower gave up re-attaching to the run's command; end it as failed and book the saved meter once. */
  settleAttachLost?(run: ExecutionRun): Promise<void>;
  /** D#2 RLR-5: a finished run's saved meter, booked once if it is not yet (`held`: a live reader still has the lease, ask again after it ran out). */
  revisitSavedMeter?(run: ExecutionRun): Promise<"held" | "done">;
}

/**
 * What one follower step reports. `sliced` is false for a run with no reader (a target not configured for slices, or a run started before it was): the follower
 * polls it as before. `held` is whether this step held the lease; `failed` a re-attach that did not work; `spentMs` the time the step ran.
 */
export interface FollowSliceResult {
  sliced: boolean;
  done: boolean;
  held: boolean;
  failed?: boolean;
  spentMs: number;
}

/** What `settleIfLost` found: the run was settled, its compute is alive, or the provider could not say. */
export type LostRunOutcome = "settled" | "alive" | "unknown";

/** C10: "An unregistered mode fails closed. The resolver throws
 * `UnknownExecutionModeError` before `admit`. No reservation, no sandbox
 * and no status write happen, and the run never falls back to
 * `sandbox`." */
export class UnknownExecutionModeError extends Error {
  constructor(public readonly mode: string) {
    super(`unknown repos.execution_mode: ${JSON.stringify(mode)}`);
    this.name = "UnknownExecutionModeError";
  }
}

/**
 * PR #85 fix round item 1 (CWE-362/672): thrown by an `ExecutionTarget`'s
 * `dispatch` when it aborts because the run's durable status (the CAS
 * writer's own column) had already moved away from `"pending"` -- a
 * cancel or the queue-TTL timeout landed -- while `dispatch`'s own
 * resource-creation step was still in flight. The run is left however
 * that OTHER writer already left it (that write is what makes this
 * abort safe to take); this error exists only so `startAgentRun`'s
 * dispatch-rejection handling (see `DispatchFailedError`) can tell "this
 * was an expected abort, not an unexplained crash" and skip re-writing a
 * status that already committed.
 */
export class DispatchAbortedError extends Error {
  constructor(public readonly runId: string) {
    super(`dispatch aborted for run ${runId}: run left "pending" before it could start`);
    this.name = "DispatchAbortedError";
  }
}

/**
 * PR #85 fix round item 3 (CWE-772): thrown by `startAgentRun` when
 * `target.dispatch(run)` rejects for any reason OTHER than
 * `DispatchAbortedError` above -- e.g. a `modelConnection.get` failure
 * after `createSandbox` already created a real sandbox. Keeps the
 * original rejection accessible as `originalError` (for a TRUSTED
 * caller's own logging, never rendered to anyone else) rather than
 * swallowing it, after `startAgentRun` has already written a terminal
 * `failed` status and asked the target to clean up (release the
 * reservation, stop/delete whatever it created) -- see startAgentRun.ts.
 *
 * PR #85 fix round 2, informational (CWE-209): `.message` used to embed
 * `originalError`'s own message verbatim. A provider/KMS/network error
 * can carry text an operator never meant to be public (a hostname, a key
 * id, an internal path) -- any route that ever echoes `err.message` back
 * to a caller (there isn't one today, but this is the kind of assumption
 * that's cheap to protect now and expensive to notice missing later)
 * would leak it. `.message` now carries only the same fixed category
 * `run_events`/`writeRunStatus` already use for this exact failure
 * (`failureReason: "internal_error"`, startAgentRun.ts) -- never the
 * underlying text.
 */
export class DispatchFailedError extends Error {
  constructor(
    public readonly runId: string,
    public readonly originalError: unknown,
    public readonly failureReason: FailureReason = "internal_error",
  ) {
    super(`dispatch failed for run ${runId}: ${failureReason}`);
    this.name = "DispatchFailedError";
  }
}

/**
 * Thrown by a target's `dispatch` when the sandbox exists but the agent never started in it: the start window passed
 * (`agent_start_timeout`) or the launch itself failed (`sandbox_error`). `dispatch` has already stopped and measured the
 * sandbox when it throws this; `startAgentRun` records `failureReason` and fails the run.
 */
export class AgentStartError extends Error {
  constructor(
    public readonly runId: string,
    public readonly failureReason: Extract<FailureReason, "agent_start_timeout" | "sandbox_error" | "clone_failed" | "clone_too_large" | "review_diff_unavailable" | "sandbox_busy" | "sandbox_rate_limited" | DepsCause>,
  ) {
    super(`agent did not start for run ${runId}: ${failureReason}`);
    this.name = "AgentStartError";
  }
}

/** Thrown by the launch of a reviewer on a project whose dependencies can never be installed: no agent was started. */
export class DepsUnsupportedError extends Error {
  constructor(public readonly reason: DepsCause) {
    super(`dependencies cannot be installed: ${reason}`);
    this.name = "DepsUnsupportedError";
  }
}

/** One factory per registered mode -- a factory, not a pre-built
 * instance, because every real target needs constructor-injected
 * dependencies only `resolveExecutionTarget`'s caller has. */
export type ExecutionTargetFactory<Deps> = (deps: Deps) => ExecutionTarget;

/** D#6 C12 A7: each mode has its own deps type. A runner target takes no sandbox, spend or model-key dependency. */
export interface ExecutionTargetDeps {
  sandbox: SandboxTargetDeps;
  runner_local: RunnerTargetDeps;
  /** D#6 R5b-2a: the runner side, and the sandbox target the four reviewer roles run on (the one registered for `sandbox`). */
  runner_verified: { runner: RunnerTargetDeps; sandbox: ExecutionTarget };
}

/**
 * Pass/fail 10, as D#6 R3a amends it: `Object.keys(EXECUTION_TARGETS)` deep-equals `['sandbox', 'runner_local']`, and
 * D#6 R5b-1 (C38) makes it `['sandbox', 'runner_local', 'runner_verified']`.
 *
 * A map of FACTORIES, not built instances -- this is the ONLY place that
 * needs each mode's deps shape. `resolveExecutionTarget` below (what
 * `startAgentRun.ts`/`cancelRun.ts` actually call) takes an already-built,
 * target-agnostic REGISTRY of instances instead, so those two files never
 * need to import a mode-specific dependency type.
 */
export const EXECUTION_TARGETS: Readonly<{ [M in ExecutionMode]: ExecutionTargetFactory<ExecutionTargetDeps[M]> }> =
  Object.freeze({
    sandbox: (deps: SandboxTargetDeps) => new SandboxTarget(deps),
    runner_local: (deps: RunnerTargetDeps) => new RunnerTarget(deps, "runner_local"),
    runner_verified: (deps: ExecutionTargetDeps["runner_verified"]) => new VerifiedTarget(new RunnerTarget(deps.runner, "runner_verified"), deps.sandbox),
  });

/** An already-built registry of target INSTANCES, keyed by mode -- what
 * a composition root gets from calling each `EXECUTION_TARGETS[mode](deps)`
 * factory once. `Partial`: a composition root registers the modes it has deps for. */
export type ExecutionTargetRegistry = Readonly<Partial<Record<ExecutionMode, ExecutionTarget>>>;

/**
 * Pass/fail 10: "Routing is by data, never by environment... A repo with
 * `execution_mode = 'sandbox'` resolves to `SandboxTarget` with `VERCEL=1`
 * set, and also with no `VERCEL*` variable set. The two results are
 * identical." This reads no environment variable at all (the
 * import-boundary test greps the package for `process.env`) -- a pure
 * lookup over `mode`/`registry`, so both scenarios are trivially
 * identical.
 *
 * "Given `'runner'` (and, in D#6, `'runner_verified'`), the resolver throws `UnknownExecutionModeError`. The
 * run leaves no reservation, no `createSandbox` call and no status
 * write." -- `startAgentRun` calls this before writing anything.
 */
/** The `agent_runs.runtime` a run of this role is stamped with: the target's, or the one it routes this role to (D#6 R5b-2a). */
export function runtimeFor(target: ExecutionTarget, role: string): TargetRuntime {
  return target.forRole ? target.forRole(role).runtime : target.runtime;
}

export function resolveExecutionTarget(mode: string, registry: ExecutionTargetRegistry): ExecutionTarget {
  const target = Object.hasOwn(registry, mode) ? registry[mode as ExecutionMode] : undefined;
  if (!target) {
    throw new UnknownExecutionModeError(mode);
  }
  return target;
}

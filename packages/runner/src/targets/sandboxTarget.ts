import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { readItemRules } from "@fx/core/src/context/contextRules.js";
import { RUN_LIMIT_BOUNDS } from "@fx/core/src/run-limits/limits.js";
import { readReviewNote } from "@fx/core/src/work-items/reviewNote.js";
import { OWN_CHECK_EVENT, ownCheckSentence } from "@fx/core/src/work-items/ownCheck.js";
import { TREE_CHANGED_EVENT, treeChangedSentence } from "@fx/core/src/work-items/treeCheck.js";
import { CHECKOUT_EDITORS } from "../agentConfig.js";
import { BEHAVIOUR_RUNS_EVENT, BEHAVIOUR_RUNS_LEAST_MS, BEHAVIOUR_RUNS_TOTAL_MS, behaviourRunsNoTime, behaviourRunsSentence, namedTests } from "@fx/core/src/work-items/behaviourRuns.js";
import { WORKSPACE_REMOVED_SENTENCE, WORKSPACE_REPLACED_EVENT, WORKSPACE_REPLACED_SENTENCE } from "@fx/core/src/work-items/workspaceReplaced.js";
import { sandboxTimeFor } from "../runTime.js";
import type { HostLookup } from "@fx/net-guard";
import {
  claudeModelIds,
  computeModelUsd,
  isClaudeModelId,
  meter,
  monthToDateUsd,
  reserve,
  releaseWith,
  sandboxRunCost,
  settleWith,
  type Budget,
  type ModelId,
  type SettleEntry,
  type SandboxSessionFigures,
} from "@fx/spend";
import {
  AgentStartError,
  DepsUnsupportedError,
  DispatchAbortedError,
  type AdmitResult,
  type CancelResult,
  type ExecutionRun,
  type ExecutionTarget,
  type FollowSliceResult,
  type HookResult,
  type LostRunOutcome,
  type PrecheckDenyReason,
  type PrecheckRun,
  type RunLimit,
  type TerminalReport,
} from "../executionTarget.js";
import type { DepsCause } from "@fx/core/src/runActions/depsCause.js";
import { connectionEntitlement, ensureReportTag, keyRefOf } from "../outsideMeterSweep.js";
import { buildFirewallPolicy, buildOperatorFirewallPolicy, buildVerifyFirewallPolicy, type DecryptTenantKey, type EncryptedTenantKey, type VerifyRouteEntry, type VerifyTarget } from "../firewallPolicy.js";
import type { GithubForwardConfig } from "../githubForwardConfig.js";
import { defaultResolvePayer } from "../funding.js";
import {
  MAX_LINE_INPUT_SIDE_TOKENS,
  DEFAULT_RUN_LIMITS,
  MAX_LINE_OUTPUT_TOKENS,
  RunLimitError,
  createUsageMeter,
  type TokenTotals,
  type UsageMeterSnapshot,
} from "../meteringGuard.js";
import { AgentOutputRecorder, LineOutputBudget } from "../agentOutput.js";
import { buildReaderState, cursorSeqOfRow, parseOutputBudget, parseReaderState, parseSideEffects, restoreMeterLedger, rowSeqOfCursor, snapshotMeterLedger } from "../readerState.js";
import { commit as commitReader, fenceLease, insertReader, readerIdleSeconds, readReaderFacts, setReaderFacts, readSavedState, releaseLease, renewLease, takeLease } from "../readerStore.js";
import { sliceEndMs, type ReaderConfig } from "../readerConfig.js";
import { parseSliceFacts, runOfSliceFacts, sliceFactsOf } from "../sliceRun.js";
import { savedSessionId } from "../savedSession.js";
import { RunProgressRecorder } from "../runProgress.js";
import { CloneError, type CloneTarget } from "../repoClone.js";
import { detectModelFailure, type ModelFailureCode } from "../modelFailure.js";
import { insertRunEvent, pauseQueuedRuns, recordAgentOutputCapped, recordLimitExtended, recordRunStage, writeRunStatus } from "../runStatusWriter.js";
import { REVIEWER_ROLES } from "@fx/core/src/runActions/retryKind.js";
import { noteReaderFlag } from "../runEndReason.js";
import type { ExtensionPolicy, ExtensionPolicyInput } from "../runLimitDecision.js";
import { BACKENDS } from "../backends.js";
import { buildSandboxEnv } from "../sandboxEnv.js";
import { registryOnly } from "../depsInstall.js";
import type { NetworkPolicyRule } from "../networkPolicy.js";
import { isPersistentRole, retentionPolicyFor, sandboxNameFor } from "../sandboxNaming.js";
import { sandboxAnswerEnvelope, type VerifyAnswerRead } from "../sandboxAnswer.js";
import {
  SandboxBusyError,
  nothingWasCreated,
  agentWasNotSent,
  oldSandboxWasRemoved,
  SandboxNotFoundError,
  SliceAttachError,
  type EventMeta,
  type SandboxHandle,
  type SliceCheckpoint,
  type SandboxPort,
  type SandboxSessionUsage,
  type StartDetachedResult,
  type ReaderFlag,
  type ReaderCause,
} from "../sandboxPort.js";
import { reportError } from "@fx/telemetry";
import { DEPLOY_VERIFIER_ROLE, SURVEY_ROLE, CHECK_RUN_ROLE, cliRunsModel, mergeContextLedgerMeasures, type ContextLedgerMeasure, type ContextSection, type ContextSpill } from "@fulcrumaxe/runner-protocol";
import { recordContextFigure, recordContextLedger } from "../contextLedgerWriter.js";
import { SandboxPortError, modelIdForCliName } from "../vercelSandboxPort.js";
import { CLAUDE_CLI_VERSION } from "../sandboxRuntime.js";
import type { BrokenConnectionCode, ConnectionStatusPort } from "../connectionStatusPort.js";
import type { ModelProvider, NormalizedEvent } from "../types.js";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

/**
 * D#2 H09b, correction C10: `SandboxTarget` wraps `SandboxPort`,
 * `buildFirewallPolicy`, `buildSandboxEnv` and H05's `reserve`/`release`.
 * This is the ONLY file in `packages/runner/src` that may import
 * `sandboxPort`, `fakeSandbox`, `firewallPolicy`, `sandboxEnv`,
 * `networkPolicy` or `@fx/spend` (test/importBoundary.test.ts, pass/fail
 * 9) -- every other H09b file reaches this only through `ExecutionTarget`.
 *
 * **H09b1 vs H09b2.** H09b1 built `admit`, `dispatch` and `cancel` --
 * enough to take a run `pending -> running` (or `refused_spend`/
 * `timed_out` before it ever runs) and to cancel it at any point, with
 * `dispatch`'s `onEvent` a no-op. H09b2 (this PR, C10's revised criteria
 * 2-6) wires mid-run metering/spend-kill (H09.8) and key-failure handling
 * (H09.5) into that same `onEvent`, adds `resume` (H09.9) and `finalize`
 * (the write-the-outcome half of H09.5/H09.7/H09.8, called once a
 * dispatched run's hook resumes). The post-dispatch watchdog (H09.7,
 * distinct from H09b1's own `pending -> timed_out` queue TTL) is
 * `workflows/agentRun.ts`'s: it races the hook against a watchdog sleep,
 * and on a timeout calls `writeRunStatus(..., "timed_out")` then this
 * class's own `cancel` -- exactly `startAgentRun.ts`'s existing queue-TTL
 * pattern, one level up.
 *
 * **The `admit`/`reserveWith` gap (documented, not a bug).**
 * `reserveWith` (D#31 API-1) was not on `main` when this branch was cut,
 * so `admit` calls `reserve(pool, …)` in its OWN transaction instead of
 * the caller's `client` -- reservation and `agent_runs` INSERT do not
 * commit atomically in this PR (C10: "H09b does not extract `reserveWith`
 * itself"). `client` is accepted (matching the future signature) but
 * unused.
 */

/** C10: "the sandbox's completion resumes the hook from outside the
 * sandbox." H09b2 wires a real implementation against Vercel Workflow's
 * hook API; H09b1 only injects this port so `dispatch`'s hook-resumption
 * (contract test, pass/fail 8) is testable without it. */
export interface HookResumePort {
  resume(hookToken: string, result: HookResult): Promise<void>;
}

/** Read side of the tenant's model connection -- H21 is HOLD and does not
 * exist yet. Mirrors `connectionStatusPort.ts`'s pattern (H09a). */
export interface ModelConnectionPort {
  get(accountId: string): Promise<{ provider: ModelProvider; encryptedKey: EncryptedTenantKey; connectionId: string }>;
}

/**
 * D#6 P5: the deploy verifier's sign-in. `open` answers only when every condition of a verification session holds (null: no session and no sandbox). The token
 * and the bypass secret go to the firewall policy and nowhere else: never a log, an error, a stored value or a workflow argument. The session's id is the run id.
 */
export interface VerifyAccessPort {
  open(run: { accountId: string; runId: string; baseUrl: string }): Promise<{ sessionToken: string; bypassSecret?: string; target: VerifyTarget; routes: readonly VerifyRouteEntry[] } | null>;
  revoke(runId: string): Promise<void>;
}

export interface SandboxTargetDeps {
  verifyAccess?: VerifyAccessPort;
  pool: Pool;
  /** The CLI version in the sandbox image. Defaults to the pinned one; a test gives another. */
  cliVersion?: string;
  sandboxPort: SandboxPort;
  decryptTenantKey: DecryptTenantKey;
  /**
   * The script that runs a tester's named tests with and without the change (behaviour-runs.mjs as text). Given only where that is switched on; absent, nothing
   * of it happens. The result is one line on the tester's run.
   */
  behaviourScript?: string;
  /** D#66: constructor dependency only, no default. Nothing in
   * `packages/runner/src` calls `loadGithubForwardConfig` -- tests build
   * this via that function over a `.test` hostname/suffix pair, never a
   * real one. */
  githubForward: GithubForwardConfig;
  /** D#66: optional injectable DNS lookup, threaded straight through to
   * `buildFirewallPolicy`'s own `deps.lookup` -- `undefined` here means
   * "use the real `dns.promises.lookup`", exactly like
   * `buildFirewallPolicy`'s own default. */
  lookup?: HostLookup;
  hooks: HookResumePort;
  modelConnection: ModelConnectionPort;
  /** Spec: "2 h default." Milliseconds. */
  defaultTimeoutMs?: number;
  /** D#2 H09b2 (C10's revised criterion 2, H09.5): "calls H21's markBroken
   * for 401/403" -- H21 (`packages/model-connection/**`) is HOLD; this is
   * the same narrow port H09a already defined for it (connectionStatusPort.ts). */
  connectionStatus: ConnectionStatusPort;
  /** D#221 OM-2b: the `FX_OUTSIDE_METER` switch. Absent or false, no run is tagged. */
  outsideMeterOn?: () => boolean;
  /** D#2 H09b2, correction C16: resolves which account's spend/model-key
   * this run draws on. Defaults to `defaultResolvePayer` (funding.ts) --
   * `{kind:'self'}`/omitted returns `run.accountId`; `{kind:'claim'}` fails
   * closed until D#70 BRD-4 ships a real resolver. */
  resolvePayer?: (run: ExecutionRun) => string;
  /**
   * The operator exception (see @fx/runtime's operatorSubscription.ts). Returns our own subscription token
   * ONLY when every named account (the run's own and its payer) is an operator account and the switch and
   * token are in place, else undefined. The token is used right here to build the firewall policy and is
   * never stored, logged or put in the sandbox env. Absent, no run ever takes the operator path.
   */
  operatorToken?: (accountId: string, payerAccountId: string) => string | undefined;
  /** D#2 H14c-5c-2a (X-1): the run's in-run extension inputs (`maxExtensions`,
   * ceilings, the gh-proxy write counter, the `reserve()` callback). H14c-3
   * wires it; absent, a limit ends the run as before. */
  extensionPolicyFor?: (run: ExecutionRun) => ExtensionPolicyInput | undefined;
  /**
   * D#2 H14c-3-3a-3 (P2). Default true: the target finalizes a finished run itself, then wakes the hook with
   * `{ runId, status }` only. Set to false ONLY by the older tests that script the sequence by hand (wait for the
   * hook's full report, then call `finalize`): the hook then carries the whole report as it did before. Production
   * never sets it.
   */
  finalizeBeforeResume?: boolean;
  /**
   * Keeps the invocation that ran `dispatch` alive while the run's stream is read and finalized (Vercel's `waitUntil`).
   * The launch itself never relies on it: `dispatch` awaits the launch before it returns. Absent (tests, a long-lived
   * process), the stream simply runs on as a floating promise.
   */
  keepAlive?: (work: Promise<unknown>) => void;
  /** Tests only: the waits before this process looks for a late wake, default `LATE_WAKE_LOOKS_MS`. */
  lateWakeLooksMs?: readonly number[];
  /** Tests only: the start window, default `AGENT_START_TIMEOUT_MS`. */
  agentStartTimeoutMs?: number;
  /** Tests only: how long the watchdog's last read of an unfollowed run lasts, default `FOLLOWER_CATCHUP_MS`. */
  followerCatchUpMs?: number;
  /** Tests only: the pause between the two looks of the lost-run check, default `LOST_CONFIRM_DELAY_MS`. */
  lostConfirmDelayMs?: number;
  /** How long a kill's stop of an executor sandbox waits to learn whether a newer run owns the name before it stops anyway (tests shorten it). */
  killOwnershipWaitMs?: number;
  /**
   * D#2 RLR-5: present, a run's log is read in slices by the follower (dispatch hands the started command over and inserts the run's reader row); absent, by the
   * invocation that started it, as before. The settings come from the worker (`readerConfigFromEnv`).
   */
  reader?: ReaderConfig;
}

const DEFAULT_SANDBOX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const KILL_OWNERSHIP_WAIT_MS = 5_000;

/** Put at the head of the prompt of a round that was to continue in a kept workspace and starts in a new one. */
export const NEW_WORKSPACE_LINE =
  "You are starting in a new workspace: the one from the earlier round could not be used. Only what was pushed to the remote repository is there. If the branch this task works on already exists on origin, fetch it and continue on it; do not start it again.";

/**
 * How long after the sandbox is created the agent command may take to exist (the launch: attach, firewall policy, CLI
 * version check, prompt files, the command itself; normally seconds). Past it the run fails as `agent_start_timeout`
 * and its sandbox is stopped and measured, instead of sitting in `running` with nothing in it.
 */
export const AGENT_START_TIMEOUT_MS = 3 * 60_000;
/** D#6: the run event written before a browser check's tester command is started (verify runs only). */
export const AGENT_STARTING_EVENT = "run.agent_starting";
const ENDED_WITHOUT_SUCCESS: readonly string[] = ["failed", "cancelled", "timed_out", "killed_spend"];
/** After a start that failed before any session answered, the waits between this process's looks for a sandbox that woke late. The compute-settle sweep looks too, if this process is gone. */
export const LATE_WAKE_LOOKS_MS: readonly number[] = [15_000, 30_000, 60_000];

/**
 * How long a sliced run's reader row may stand still before the run is taken to have no follower. The longest honest gap is a slice (at most 10 minutes, and its saves
 * and renewals move the row every few seconds inside it) plus a poll pause behind another holder; this is well past that.
 */
export const FOLLOWER_STALE_MS = 15 * 60_000;

/** How long the watchdog reads a run nobody follows before it ends it. */
export const FOLLOWER_CATCHUP_MS = 30_000;

/** How often a reader that is finalizing renews its lease (the lease lasts 60 s). */
const FINALIZE_RENEW_MS = 20_000;

/** The pause between the lost-run check's two looks. */
export const LOST_CONFIRM_DELAY_MS = 5_000;

/** What the end of a run still needs after a tester's named tests: the sandbox's stop, the measure and the settle. */
const AFTER_BEHAVIOUR_RUNS_MS = 150_000;

/** How long (and how often) a finished agent's finalize waits for `startAgentRun` to move the run out of `pending`. */
const PENDING_WAIT_MS = 10_000;
const PENDING_POLL_MS = 25;

/** How long after a stop this runner recorded itself a still-`running` run is left to its own finalize before the lost-run check settles it. */
export const OWN_STOP_GRACE_MS = 5 * 60_000;

/**
 * The durable backstop's limits. The run's own guard (meteringGuard, armed in the process that started the run) ends it at its
 * resolved limits. The runner stores those limits on the run with its first stamp (silence limit, and the longest the run can go
 * with every extension taken); this check uses them plus a margin. A run with none stored (started before they were) falls back to
 * the platform ceilings below.
 *
 * What is guaranteed: a run is ended for silence only when nothing (the liveness stamp, a run event, or its start) is newer
 * than the silence ceiling, and for run time only when it has been running longer than the run-time ceiling plus a margin. The
 * run-time clock starts at the run's latest move into `running`; the guard's own clock starts later, when the agent command
 * starts (the sandbox request, clone and install come between, and the command start is not stored), so the margin covers that
 * gap. A run on its own guard's limits is therefore never ended earlier than it would have been; one past them is ended within
 * a sweep tick or two of the margin.
 */
export const DURABLE_SILENCE_MS = RUN_LIMIT_BOUNDS.silence_minutes.ceiling * 60_000;
export const DURABLE_RUN_MARGIN_MS = 10 * 60_000;
export const DURABLE_RUN_MS = RUN_LIMIT_BOUNDS.max_run_minutes.ceiling * 60_000 + DURABLE_RUN_MARGIN_MS;
/** On top of a run's stored silence limit: the stamp is throttled to a minute and written behind the stream, so a live run's newest sign of life can be this much older than the run's own meter saw. */
export const DURABLE_SILENCE_MARGIN_MS = 2 * 60_000;
/** A running run's liveness stamp is written at most this often (the definer enforces the same floor). */
export const ALIVE_STAMP_INTERVAL_MS = 60_000;

/** A stored limit is held to the column's bounds: one minute up to the platform ceiling (a value outside them would lose the whole stamp to the CHECK). */
const clampMs = (ms: number, ceilingMs: number): number => Math.min(Math.max(Math.trunc(ms), 60_000), ceilingMs);

interface RunBookkeeping {
  /** Set when the run's firewall policy was built from the operator subscription (decided once, at dispatch/resume). */
  operatorSubscription?: boolean;
  /** D#221 OM-2b: this run carries a gateway report tag, so its finalize wakes the outside-meter sweep. */
  reportTagged?: boolean;
  handle?: SandboxHandle;
  hookToken?: string;
  hookResumed: boolean;
  cancelled: boolean;
  cachedCancelResult?: CancelResult;
  /** PR #85 fix round 3, must-fix 1 (CWE-367/362/672): true once THIS
   * instance has called `startDetached` for this run -- set immediately
   * after, with nothing awaited in between (see `dispatch` below). Lets
   * `cancel`, when it reaches the SAME instance, stop the agent directly
   * instead of going through the reservation-gated path below, which a
   * competing writer that committed between the second re-check and
   * `startDetached` may already have emptied. */
  started: boolean;
  /** True once ANY call to `cancel()` on THIS instance has asked for this
   * run to be cancelled -- set as the very first thing `cancel` does,
   * before its own cached-result short-circuit and before the
   * reservation gate. `dispatch` checks this immediately after
   * `startDetached` (again, nothing awaited in between) to catch a
   * cancel -- or the queue TTL's own `cancel` call -- that reached THIS
   * instance before `startDetached` returned. */
  cancelRequested: boolean;
  /** True once `directStop` has actually run for this run, on this
   * instance -- makes both call sites below (`cancel` and `dispatch`)
   * idempotent, and lets `cancel`'s reservation-gated block skip its own
   * `stop()` call when the direct one already ran ("stops exactly once"
   * still holds). */
  stoppedDirectly: boolean;
  /** This run's start failed with no sandbox of its own (`bookNoSandbox`): a later settle books $0 too. */
  neverCreated?: boolean;
  /** D#2 H09b2 (H09.5/H09.8): set by `onEvent` (dispatch, below) the
   * instant it decides to abort the run mid-stream -- the reason
   * `buildTerminalReport` classifies `hookFired`'s REJECTION as, since a
   * bare rejected promise carries no structured payload of its own once
   * it crosses the `RunAbortSignal` throw site. */
  abort?: RunAbortReason;
  /** D#2 H09b2 fix round 1 (S-MUST 1): this run's own running total of
   * ACTUAL metered model spend -- 0 until the first metered event. See
   * `meterModelUnderLock`, `settleOpenRows`. */
  cumulativeModelUsd: number;
  /** X-4: in-run extensions granted so far (the checkpoint's `extensions_used`). */
  extensionsUsed: number;
  /** D#221 OM-1: distinct model responses the run guard counted, summed over this run's commands (a resume starts a new guard). */
  meteredModelCalls: number;
  /** D#600 CX-1a: what this run's streams said about its context, merged over its commands; recorded once at finalize. */
  contextLedger?: ContextLedgerMeasure;
  /** D#600 CX-9b: the newest figure waiting to be stored, and the one writer draining it (one write at a time per run, so an older figure never lands after a newer one). */
  figureNext?: { tokens: number; windowTokens: number | undefined };
  figureBusy?: Promise<void>;
  /** D#600 CX-4a: set when the spill files could not be written and the uncut prompt went out: the sections of THAT prompt are what the ledger records. */
  uncutSections?: readonly ContextSection[];
  /** The metered token total (W3) and the plausibility flags (MP-PLAUS), both for the terminal report. */
  meteredTokens: TokenTotals;
  /** The same tokens by the model each message was priced at (W2). */
  modelTokens: Map<ModelId, TokenTotals>;
  meterFlags: Set<string>;
  /** H14c-3-2c: this run's `agent.output` writer; created on the first `dispatch`/`resume` here. */
  output?: AgentOutputRecorder;
  /** D#2 PREVIEW-RUNNER-EVENTS: this run's stage and tool-activity writer; created with `output`. */
  progress?: RunProgressRecorder;
  /** D#2 COMPUTE-SETTLE CS-1: the ids of the sandbox sessions this run launched, in order, and when each began. */
  sessionIds: string[];
  sessionStartedMs: Map<string, number>;
  /** The persisting writes of those ids still in flight; a stop waits for them so it measures every session. */
  sessionWrites: Promise<unknown>[];
  /** The Claude Code session id the stream last reported (not the sandbox VM's session id, which is in `sessionIds`). */
  ccSessionId?: string;
  /** When this instance last wrote the run's liveness stamp (throttled to one write per `ALIVE_STAMP_INTERVAL_MS`). */
  aliveStampedMs?: number;
  /** What was measured for those sessions when the sandbox was stopped; the settle (CS-2) prices it. */
  measurement?: SandboxSessionFigures[];
  /** True once this run's sandbox was deleted (always after it was measured). */
  deleted: boolean;
  /** D#2 RLR-5: the agent command was handed to the sliced reader; the launch's own end is no end of the run. */
  handedOff: boolean;
}

function freshBookkeeping(): RunBookkeeping {
  return {
    hookResumed: false,
    cancelled: false,
    started: false,
    cancelRequested: false,
    stoppedDirectly: false,
    cumulativeModelUsd: 0,
    extensionsUsed: 0,
    meteredModelCalls: 0,
    meteredTokens: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 },
    modelTokens: new Map(),
    meterFlags: new Set(),
    sessionIds: [],
    sessionStartedMs: new Map(),
    sessionWrites: [],
    deleted: false,
    handedOff: false,
  };
}

/** D#2 H09b2 (H09.5/H09.8): why `onEvent` threw to abort a dispatched run
 * mid-stream. `code` is only meaningful for `"model_key_broken"`, and only
 * 401/403 ever reach `ConnectionStatusPort.markBroken` -- see
 * `modelFailure.ts`'s own doc comment for why 402 is excluded there. */
export type RunAbortReason =
  | { kind: "model_key_broken"; code: ModelFailureCode }
  | { kind: "spend_kill"; cause: "per_run_cap" | "monthly_budget"; limit?: RunLimit }
  | { kind: "limit"; limit: RunLimit; reportedUsd?: number }
  /** MP-PLAUS: a line no model could have produced, killed under the cap. */
  | { kind: "implausible" };

/** How a run can have ended: a report's status, or the `cancelled` that only its row can say. */
export type EndedStatus = TerminalReport["status"] | "cancelled";

/** The status a verifier's caller is told when the row, not the report, decides. Anything that is not an end reads as a failure. */
function endedStatus(row: string | undefined): EndedStatus {
  return row === "succeeded" || row === "timed_out" || row === "killed_spend" || row === "cancelled" ? row : "failed";
}

/** What one `readSlice` call tells its caller (the follower loop): the run is over (`done`), whether this call held the lease, and a failed attach. */
export interface ReadSliceStep {
  done: boolean;
  held: boolean;
  failed?: boolean;
  status?: EndedStatus;
}

/** D#2 RLR-5: the saved state of a sliced run is not one a reader may continue from (see `readSlice`). */
class SliceStateRefused extends Error {
  constructor(public readonly why: "no_reader_part" | "cursor_mismatch") {
    super(`sandbox target: saved reader state refused (${why})`);
    this.name = "SliceStateRefused";
  }
}

/** Thrown from `onEvent` (never caught anywhere but `dispatch`'s own
 * `hookFired` continuation below) to abort the run's `AgentRuntime.start`
 * loop -- `SandboxPort.startDetached`'s own contract documents `onEvent`
 * throwing as the sanctioned way to reject `hookFired` mid-stream. */
class RunAbortSignal extends Error {
  constructor(public readonly reason: RunAbortReason) {
    super(`run aborted mid-stream: ${reason.kind}`);
    this.name = "RunAbortSignal";
  }
}

/**
 * A failed launch as words that may go in a log. A port failure says its operation and HTTP status (and the provider's code, which the port admits only as a
 * plain identifier). Anything else says its class and a fixed code: the error's own database or system code, else `launch_error`. Never a message, which can
 * carry a header, a policy or a key.
 */
function launchFailureWords(err: unknown): Record<string, unknown> {
  if (err instanceof SandboxPortError) {
    return { operation: err.operation, status: err.status ?? null, ...(err.code !== undefined && { code: err.code }) };
  }
  const e = (typeof err === "object" && err !== null ? err : {}) as { constructor?: { name?: unknown }; code?: unknown };
  const name = e.constructor?.name;
  return {
    error_class: typeof name === "string" && /^[A-Za-z0-9_]{1,60}$/.test(name) ? name : typeof err,
    code: typeof e.code === "string" && /^([0-9A-Z]{5}|E[A-Z_]{2,30})$/.test(e.code) ? e.code : "launch_error",
  };
}

export class SandboxTarget implements ExecutionTarget {
  /** D#6 C12 A1: the runtime a sandbox run is stamped with. It used to be a literal in `startAgentRun`. */
  readonly runtime = "production" as const;
  private readonly runs = new Map<string, RunBookkeeping>();
  /** Durable limit checks in flight on this instance, so two overlapping ticks here stop a run's sandbox once (another instance is covered by the status compare-and-set). */
  private readonly durableChecks = new Map<string, Promise<LostRunOutcome>>();

  constructor(private readonly deps: SandboxTargetDeps) {}

  private bookkeeping(runId: string): RunBookkeeping {
    let bk = this.runs.get(runId);
    if (!bk) {
      bk = freshBookkeeping();
      this.runs.set(runId, bk);
    }
    return bk;
  }

  /** D#2 H09b2, correction C16: the ONE place this class resolves which
   * account a spend/key call draws on. Every `reserve`/`release`/`settle`/
   * `modelConnection.get` call below uses THIS, never `run.accountId`
   * directly (C16.4's source-check test greps for exactly that). */
  private payerFor(run: ExecutionRun): string {
    return (this.deps.resolvePayer ?? defaultResolvePayer)(run);
  }

  /**
   * Whether this run took the operator-subscription path: what dispatch/resume decided when it built the
   * policy, else (a fresh instance settling a run another one started) the same decision made now.
   */
  private isOperatorRun(run: ExecutionRun, payerAccountId: string): boolean {
    const decided = this.runs.get(run.id)?.operatorSubscription;
    if (decided !== undefined) return decided;
    return this.deps.operatorToken?.(run.accountId, payerAccountId) !== undefined;
  }

  /** D#845 ON-10b1: the survey is a run on the person's own machine, never in our sandbox: refused here before a row exists, and again in `admit`. */
  async precheck(run: PrecheckRun): Promise<{ ok: true } | { ok: false; reason: PrecheckDenyReason }> {
    return run.role === SURVEY_ROLE || run.role === CHECK_RUN_ROLE ? { ok: false, reason: "role_runner_only" } : { ok: true };
  }

  /** See file header for why `client` is accepted but unused. */
  async admit(run: ExecutionRun, client: PoolClient): Promise<AdmitResult> {
    void client;
    // Before anything is reserved: no money is held for a run our sandbox will not take.
    if (run.role === SURVEY_ROLE || run.role === CHECK_RUN_ROLE) return { admitted: false, reason: "role_runner_only" };
    // Before the price: the reason a person can act on. No other model is used in its place.
    if (!cliRunsModel(run.model, this.deps.cliVersion ?? CLAUDE_CLI_VERSION)) return { admitted: false, reason: "model_needs_newer_sandbox" };
    // C46 MP-MODEL: a model outside `@fx/spend`'s price table has no live
    // meter, so the run is refused before it reserves anything or gets a
    // sandbox (metering no longer skips an unpriced model).
    if (!isKnownModelId(run.model)) return { admitted: false, reason: "unknown_model" };
    // D#221 R1b: the backend is resolved here, once. A name the registry does not select refuses the run with nothing reserved.
    if (!isSelectableBackend(run.backend)) return { admitted: false, reason: "backend_not_selectable" };
    const payerAccountId = this.payerFor(run);
    // An operator-subscription run holds no model money (the subscription is not billed per token) and needs
    // no model connection row; its per-run cap is enforced by the live meter, and its compute is reserved as usual.
    const operator = this.deps.operatorToken?.(run.accountId, payerAccountId) !== undefined;
    const result = await reserve(this.deps.pool, {
      accountId: payerAccountId,
      runId: run.id,
      ...run.spend,
      // Never taken from the run's own spend facts: only the operator decision above can set it.
      modelBrokeredBy: undefined,
      // A zero the seat set for a no-model-money run (it read the mode when it seated) is not taken on trust: this sandbox admit pays the model from the payer's budget
      // unless the payer is an operator, so the run is priced at its per-run cap here (the mode may have changed between the seat and this admit).
      ...(!operator && run.spend.modelBrokeredBy === "operator_subscription" && { estimateModelUsd: run.spend.perSpawnCapUsd ?? run.spend.estimateModelUsd }),
      ...(operator && { estimateModelUsd: 0, modelBrokeredBy: "operator_subscription" as const }),
    });
    if (result.decision === "deny") {
      return { admitted: false, reason: result.reason };
    }
    return { admitted: true };
  }

  async dispatch(run: ExecutionRun, onWorkspace?: (made: boolean) => Promise<void>): Promise<{ hookToken: string; startedMs?: number }> {
    assertMeterableModel(run.model);
    assertSelectableBackend(run.backend);
    const bk = this.bookkeeping(run.id);
    const payerAccountId = this.payerFor(run);

    const retention = retentionPolicyFor(run.role);
    // PR #85 fix round 3, must-fix 2 (CWE-639/706/200): `accountId` is
    // now part of the sandbox name's injective triple -- see
    // sandboxNaming.ts's own doc comment for why `repoId` alone let a
    // deleted-and-reinserted `repos.id` collide across tenants.
    const sandboxName = sandboxNameFor({
      role: run.role,
      runId: run.id,
      accountId: run.accountId,
      repoId: run.repoId,
      pr: run.pr,
    });
    // H14c-3-1 (CARRY-12): the tenant's key is resolved and turned into the
    // model host's header transform BEFORE any sandbox exists, so a tenant
    // with no usable key is refused with nothing created and nothing to
    // clean up.
    const { networkPolicyRules, env, installPolicy, excludes } = await this.beforeSandbox(run, bk, async () => {
      const materials = await this.buildRunMaterials(run, payerAccountId);
      // D#600 CX-5b: the excludes as they stand now, read before any sandbox exists. A read that fails ends the launch (fail closed on the deny side).
      const excludes = await this.readExcludes(run);
      await this.markRequested(run, sandboxName);
      return { ...materials, excludes };
    });
    let handle: SandboxHandle;
    try {
      handle = await this.deps.sandboxPort.createSandbox({
        sandboxName,
        retention,
        timeoutMs: run.timeoutMs ?? this.deps.defaultTimeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
        networkPolicy: networkPolicyRules,
        ...(run.limits && { limits: run.limits }),
      });
    } catch (err) {
      // A create the provider refused made nothing: book $0. One that may have made a sandbox keeps its hold for the settle sweep.
      if (nothingWasCreated(err)) {
        await this.bookNoSandbox(run, bk);
        // A name that is this run's alone is still stopped: harmless, and it ends a sandbox a lost, retried create may have left behind.
        if (!isPersistentRole(run.role)) await this.deps.sandboxPort.stop({ runId: run.id, sandboxName }).catch(() => {});
      }
      if (oldSandboxWasRemoved(err)) await onWorkspace?.(false);
      if (err instanceof SandboxBusyError) {
        // The name belongs to a session that is still in use. This run owns no sandbox: the cancel that follows must
        // not stop (or measure) it by name, or it would stop the other session's work.
        bk.stoppedDirectly = true;
        throw new AgentStartError(run.id, "sandbox_busy");
      }
      throw err;
    }
    bk.handle = handle;
    if (handle.sessionId !== undefined) await this.recordSession(run, bk, handle.sessionId);
    await onWorkspace?.(true);

    // PR #85 fix round item 1 (CWE-362/672): `createSandbox` can take
    // arbitrarily long (a slow provider, a cold start). A cancel/timeout
    // landing while it was in flight already committed a DURABLE terminal
    // status via the CAS writer before this line ever runs -- re-check it
    // now, right after `createSandbox` resolves and BEFORE ever starting
    // the agent, so a run that already left "pending" never actually
    // starts just because its sandbox happened to finish being created
    // after the fact. The reservation itself is released by whichever
    // cancel/timeout path already ran (its release loop below is
    // idempotent either way) -- this only owns cleaning up the sandbox
    // resource THIS call just created, which nothing else knows exists
    // yet.
    if (!(await this.isRunStillPending(run.accountId, run.id))) {
      bk.stoppedDirectly = true; // the cancel that follows must not stop (and re-measure) it again
      await this.stopIfOwn(run, bk, handle);
      throw new DispatchAbortedError(run.id);
    }

    // D#2 H09b2: built BEFORE the second re-check below -- see that
    // re-check's own comment for why nothing may be `await`ed between it
    // resolving and `startDetached`. Fix round 1 (S-MUST 2) dropped this
    // method's own up-front await (month-to-date is now re-read fresh,
    // under lock, per event) but the call stays here regardless.
    const { onEvent, onStage, getSessionId } = await this.buildMeteredOnEvent(run, payerAccountId, handle, bk);

    // PR #85 fix round 2, must-fix 1 (security re-review of 1781b3b,
    // finding 1; CWE-367/362/672): the re-check above closes the window
    // up to that point, but `buildMeteredOnEvent` (and the first re-check's
    // own read) each `await`, so a cancel/TTL committing its durable write
    // in one of those gaps would still be invisible to `dispatch` -- it
    // would go straight on to `startDetached`. (The model-connection lookup
    // and key decryption used to be such a gap too; since H14c-3-1 they run
    // before `createSandbox`, ahead of both re-checks.) Re-read the durable status ONE more time, as the LAST
    // thing before `startDetached`, with NOTHING `await`ed between this
    // read resolving and the call below: Node runs single-threaded, so
    // once this `await` resolves, nothing else gets a turn to run until
    // `startDetached` has already been called -- a concurrent writer's
    // commit either lands before this read (and is seen here) or hasn't
    // landed yet at all (and is instead caught by `startAgentRun`'s own
    // final `pending -> running` CAS, whose loser always routes back
    // through `target.cancel` -- see startAgentRun.ts). This closes
    // every window that was previously open for the length of an
    // `await`, which is exactly what was still open after fix round 1's
    // single re-check.
    //
    // D#6: a browser check is never paid for twice. What says its tester may have started is written BEFORE the command is, so a process that dies right after
    // leaves it behind; it comes before the re-check, which stays the last thing awaited.
    // (Not for a run that is already over, whose tester is not going to start: the re-check below stops it.)
    if (run.role === DEPLOY_VERIFIER_ROLE && (await this.isRunStillPending(run.accountId, run.id))) {
      await this.withAccount(run.accountId, (client) => insertRunEvent(client, run.accountId, run.id, AGENT_STARTING_EVENT, {}));
    }
    if (!(await this.isRunStillPending(run.accountId, run.id))) {
      bk.stoppedDirectly = true; // the cancel that follows must not stop (and re-measure) it again
      await this.stopIfOwn(run, bk, handle);
      throw new DispatchAbortedError(run.id);
    }

    const hookToken = randomUUID();
    bk.hookToken = hookToken;
    const handOff = this.handOffOf(run, bk);

    const launch = this.deps.sandboxPort.startDetached(handle, {
      onSession: (id) => this.recordSession(run, bk, id),
      runId: run.id,
      role: run.role,
      roleCard: run.roleCard,
      prompt: run.prompt,
      model: run.model,
      ...(run.backend !== undefined && { backend: run.backend }),
      workdir: run.workdir,
      ...(run.cloneRepo && { clone: cloneFor(run, run.cloneRepo) }),
      ...(run.verify && { verify: run.verify }),
      capUsd: perSpawnCapUsd(run),
      meteredUsd: () => bk.cumulativeModelUsd,
      networkPolicy: networkPolicyRules,
      installPolicy,
      onInstall: onInstallOf(),
      env,
      ...this.extensionOf(run, bk),
      onModelCalls: (n) => (bk.meteredModelCalls += n),
      onReaderFlag: (flag, cause) => noteReaderFlag(bk.meterFlags, flag, cause),
      onContextLedger: (m) => (bk.contextLedger = mergeContextLedgerMeasures(bk.contextLedger, m)),
      onContextFigure: this.figureOf(run, bk),
      ...this.spillOf(run, bk),
      ...(excludes.length > 0 && { excludes }),
      ...(run.limits && { limits: run.limits }),
      ...(handOff && { handOff: handOff.call }),
      onEvent,
      onStage,
    });
    const { hookFired, launched } = launch;
    // PR #85 fix round 3, must-fix 1 (CWE-367/362/672): mark that THIS
    // instance started an agent for this run, with nothing awaited
    // between `startDetached` above and this line -- Node is
    // single-threaded, so no concurrent code gets a turn to run in
    // between. Immediately after, check whether a cancel (or the queue
    // TTL's own cancel call) already reached THIS SAME instance before
    // `startDetached` returned -- e.g. the TTL firing and calling
    // `target.cancel()` on this instance while this call was still
    // awaiting `createSandbox` or the re-checks above. At the
    // time that cancel ran, `bk.started` was still false, so its own
    // direct-stop check (see `cancel` below) was a no-op; catch it here
    // instead, before this function does anything else. The re-checks
    // above already close every window up to the `startDetached` call
    // itself -- this closes the one AFTER it, which a third re-check
    // can't (nothing can be re-checked once the agent is already
    // starting; it has to be stopped instead).
    bk.started = true;
    if (bk.cancelRequested && !bk.stoppedDirectly) {
      bk.stoppedDirectly = true; // the cancel that asked for this settles, then deletes
      if (!(await this.stopIfOwn(run, bk, handle))) await launch.abandon?.();
    }

    // Fire-and-forget (SandboxPort.startDetached's own contract): exactly
    // one of these two branches runs, and resumeHookOnce is idempotent,
    // so the hook is resumed exactly once either way (pass/fail 8).
    const finalizing = hookFired
      .then((lastEvent) => (bk.handedOff ? undefined : this.finalizeAndResume(run, buildTerminalReport(lastEvent, getSessionId(), bk.cumulativeModelUsd, snapshotOf(bk)))))
      .catch((err: unknown) =>
        this.finalizeAndResume(run, buildAbortTerminalReport(abortOf(bk, err), getSessionId(), bk.cumulativeModelUsd, snapshotOf(bk))),
      );
    this.keepAlive(finalizing);
    // The agent command must exist before this invocation can end: whatever is still pending when a serverless
    // invocation returns is frozen, and a launch frozen half way leaves a sandbox with nothing running in it.
    await this.awaitAgentStart(run, bk, handle, launch, launched);

    return { hookToken, ...(handOff?.startedMs !== undefined && { startedMs: handOff.startedMs }) };
  }

  /** Runs the steps of a start that come before any sandbox is asked for: one that throws has nothing to stop or to bill. */
  private async beforeSandbox<T>(run: ExecutionRun, bk: RunBookkeeping, steps: () => Promise<T>): Promise<T> {
    try {
      return await steps();
    } catch (err) {
      await this.bookNoSandbox(run, bk);
      throw err;
    }
  }

  /**
   * The start failed and this run has no sandbox: nothing is stopped by name for it (a persistent name may be another
   * session's), and its compute hold is closed at $0 now, while that is known. A run with a recorded session is left to
   * the ordinary settle. A failure here is reported, never thrown over the start's own error.
   */
  private async bookNoSandbox(run: ExecutionRun, bk: RunBookkeeping): Promise<void> {
    bk.stoppedDirectly = true;
    bk.neverCreated = true;
    await this.settleRunCompute(run, { deadlinePassed: false, neverCreated: true }).catch((err: unknown) => reportError(err, { stage: "run.settle_no_sandbox" }));
  }

  /**
   * D#2 RLR-5: the hand-over of a started command to the sliced reader, or undefined when this deployment reads in the starting invocation. The port calls it
   * once the command exists and before the launch counts as done: the reader row (with the command id) is inserted, so the first slice can find the command.
   */
  private handOffOf(run: ExecutionRun, bk: RunBookkeeping): { call: (c: { cmdId: string; startedMs: number; structuredReview?: true }) => Promise<void>; startedMs?: number } | undefined {
    // Only a caller that also starts the slice follower (it sets `run.slice`) hands a run over: nothing else would ever read it.
    if (run.slice !== true || this.deps.reader === undefined || this.deps.sandboxPort.readSlice === undefined) return undefined;
    const out: { call: (c: { cmdId: string; startedMs: number; structuredReview?: true }) => Promise<void>; startedMs?: number } = {
      call: async (c) => {
        // A row that already exists belongs to an earlier command of this run: its cursor says nothing about this one, so the launch fails (closed) rather than read the wrong file.
        if (!(await insertReader(this.deps.pool, { accountId: run.accountId, runId: run.id, cmdId: c.cmdId, ...(c.structuredReview === true && { structuredReview: true as const }) }))) throw new Error("sandbox target: the run already has a reader row");
        // The caps and limits a slice will enforce are stored HERE, from the input this invocation resolved and reserved against; a later slice trusts this copy, never the follower's.
        await setReaderFacts(this.deps.pool, { accountId: run.accountId, runId: run.id, facts: sliceFactsOf(run) as unknown as Record<string, unknown> });
        bk.handedOff = true;
        out.startedMs = c.startedMs;
      },
    };
    return out;
  }

  /** Hands the stream/finalize chain to the platform's keep-alive; a throwing hook can never fail the run. */
  private keepAlive(work: Promise<unknown>): void {
    try {
      this.deps.keepAlive?.(work);
    } catch (err) {
      // The stream runs on as without a hook, but on Vercel that means it is dropped at the freeze: say so.
      console.warn(JSON.stringify({ event: "run.keep_alive_failed" }));
      reportError(err, { stage: "run.keep_alive" });
    }
  }

  /**
   * Waits for the launch to put the agent command in the sandbox, at most the start window. A launch that fails or
   * outlives the window stops and measures the sandbox (the run never started, so the stream's finalize is switched
   * off) and throws `AgentStartError`, which `startAgentRun` turns into a failed run with a fixed reason.
   */
  private async awaitAgentStart(
    run: ExecutionRun, bk: RunBookkeeping, handle: SandboxHandle, launch: StartDetachedResult, launched: Promise<void> | undefined, isNotFound?: (err: unknown) => boolean,
  ): Promise<"started" | "not_found"> {
    if (!launched) return "started";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cloneReason: CloneError["reason"] | undefined;
    let cloneDetail: CloneError["detail"];
    let depsCause: DepsUnsupportedError["reason"] | undefined;
    let failure: Record<string, unknown> = {};
    let busy = false;
    /** A browser check's start refused for the rate limit, with its tester provably not begun: it may be tried again (`agentWasNotSent`). */
    let rateLimited = false;
    const outcome = await Promise.race([
      launched.then(
        () => "started" as const,
        (err: unknown) => {
          if (isNotFound?.(err)) return "not_found" as const;
          busy = err instanceof SandboxBusyError;
          rateLimited = run.role === DEPLOY_VERIFIER_ROLE && (err as { status?: unknown } | null)?.status === 429 && agentWasNotSent(err);
          if (err instanceof CloneError) {
            cloneReason = err.reason;
            cloneDetail = err.detail;
          }
          if (err instanceof DepsUnsupportedError) depsCause = err.reason;
          failure = launchFailureWords(err);
          return "failed" as const;
        },
      ),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.deps.agentStartTimeoutMs ?? AGENT_START_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (outcome === "started") {
      console.info(JSON.stringify({ event: "run.agent_started", run_id: run.id }));
      return "started";
    }
    if (outcome === "not_found") return "not_found"; // nothing ran; the caller dispatches a fresh session (CARRY-11)
    bk.hookResumed = true; // no agent ever ran: the stream's finalize must not write an outcome for it
    bk.stoppedDirectly = true; // the cancel that follows must not stop (and re-measure) it again
    // A kept sandbox still being put away was never woken: nothing of this run is in it, so it is not stopped by name and its compute hold closes at $0.
    if (busy) await this.bookNoSandbox(run, bk);
    else {
      if (!(await this.stopIfOwn(run, bk, handle))) await launch.abandon?.();
      // No session ever answered: the wake may still be on its way at the provider, where the stop above found nothing to stop.
      if (bk.sessionIds.length === 0) this.keepAlive(this.watchLateWake(run));
    }
    // A failed clone adds its exit code and the redacted, capped end of git's output (operator log only: the run's
    // failure reason stays the fixed code). Without it a clone failure says nothing about why.
    console.warn(
      JSON.stringify({
        event: "run.agent_start_failed",
        run_id: run.id,
        reason: outcome,
        ...failure,
        ...(cloneReason !== undefined && { clone_reason: cloneReason }),
        ...(cloneDetail !== undefined && { clone_exit_code: cloneDetail.exitCode, clone_output_tail: cloneDetail.tail }),
      }),
    );
    // The install's marks are written before the caller is told: a refused review's sentence reads the package server's name from them.
    if (depsCause !== undefined) await bk.progress?.finish();
    throw new AgentStartError(run.id, outcome === "timeout" ? "agent_start_timeout" : busy ? "sandbox_busy" : rateLimited ? "sandbox_rate_limited" : (cloneReason ?? depsCause ?? "sandbox_error"));
  }

  /**
   * A kept sandbox can answer its wake after the request for it was given up: the start has failed, its stop found nothing running, and the provider then starts
   * a session that nothing will use, up to the sandbox's own time limit. This stops it and records it on the run, so the settle bills what really ran. It acts
   * only for a run that ended without succeeding (a start that did succeed is never cut off), only while no live run holds the sandbox's name, and only on a
   * session that is this run's or that the run never learned of. When a stop was asked for: `new` for a session the run had not recorded, `known` for one
   * it had (a stop that did not take). Null when nothing was asked.
   */
  async stopLateWake(run: ExecutionRun): Promise<"new" | "known" | null> {
    const port = this.deps.sandboxPort;
    if (!port.runningSession) return null;
    const state = await this.readSandboxState(run);
    if (state.requestedAt === null) return null;
    const status = await this.runStatus(run);
    if (status === undefined || !ENDED_WITHOUT_SUCCESS.includes(status)) return null;
    let handle: SandboxHandle;
    try {
      handle = { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
    } catch {
      // fx-swallow-ok: a run that cannot name a sandbox has none to stop
      return null;
    }
    const sessionId = await port.runningSession(handle);
    if (sessionId === undefined || (state.sessionIds.length > 0 && !state.sessionIds.includes(sessionId))) return null;
    // Looked at last, so a run made while the provider answered is seen. A newer or an older live run of a persistent name may be using it.
    if (isPersistentRole(run.role) && (await this.hasOtherLiveSibling(run))) return null;
    // A session another run has recorded is that run's, to stop and to bill.
    const { rows } = await this.withAccount(run.accountId, (client) =>
      client.query(`SELECT 1 FROM agent_runs WHERE account_id = $1 AND id <> $2 AND $3 = ANY (sandbox_session_ids)`, [run.accountId, run.id, sessionId]),
    );
    if (rows.length > 0) return null;
    await this.markSandbox(run, { sessionId });
    // A stop that fails has still been asked for: the session is now the run's, and the next look or tick asks again.
    await port.stop(handle).catch((err: unknown) => reportError(err, { stage: "run.late_wake" }));
    console.warn(JSON.stringify({ event: "run.late_wake_stopped", run_id: run.id }));
    return state.sessionIds.includes(sessionId) ? "known" : "new";
  }

  /** True when another `pending`/`running` run of this persistent role/account/repo/PR exists, whenever it was made. */
  private async hasOtherLiveSibling(run: ExecutionRun): Promise<boolean> {
    const { rows } = await this.withAccount(run.accountId, (client) =>
      client.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM agent_runs
          WHERE account_id = $1 AND role = $2 AND dispatch_repo_id = $3 AND dispatch_pr_number = $4 AND status IN ('pending', 'running') AND id <> $5) AS exists`,
        [run.accountId, run.role, run.repoId, run.pr, run.id],
      ),
    );
    return rows[0]?.exists === true;
  }

  /**
   * This process's own looks for a late wake, the first after the start has been written down as failed. A stop that was asked for may not take, so the looks go
   * on until one finds nothing to stop after a stop. It never throws.
   */
  private async watchLateWake(run: ExecutionRun): Promise<void> {
    let asked = false;
    for (const waitMs of this.deps.lateWakeLooksMs ?? LATE_WAKE_LOOKS_MS) {
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs).unref?.());
      const late = await this.stopLateWake(run).catch((err: unknown) => {
        reportError(err, { stage: "run.late_wake" });
        return undefined; // the look failed: neither a stop nor a sandbox seen down
      });
      if (late === null && asked) return;
      if (late) asked = true;
    }
  }

  /**
   * A run that is `running` but whose sandbox was stopped or deleted from outside never reaches its own finalize (the
   * stream that would call it is gone). Settles it as failed with `sandbox_stopped` through the normal `finalize`:
   * stop (a no-op on a stopped one), measure from the persisted session ids, status, reservations. Acts only on a
   * definite "stopped"/"gone" from the provider; a running sandbox or any doubt changes nothing.
   */
  async settleIfLost(run: ExecutionRun): Promise<LostRunOutcome> {
    let handle: SandboxHandle;
    try {
      handle = { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
    } catch {
      // fx-swallow-ok: a run whose sandbox cannot be named has nothing to look at; it stays for the follower's watchdog
      return "unknown";
    }
    // One look: the provider FIRST, the run's row second. The run's own finalize records its stop before it asks the
    // provider to stop, so a provider that already reports "stopped" guarantees the row read after it shows that mark.
    const look = async (): Promise<"lost" | "running" | LostRunOutcome> => {
      const state = (await this.deps.sandboxPort.sandboxState?.(handle)) ?? "unknown";
      if (state === "running") return "running";
      if (state === "unknown") return "unknown";
      const { rows } = await this.withAccount(run.accountId, (client) =>
        client.query<{ status: string; stopped: Date | null }>(
          `SELECT status, sandbox_stopped_at AS stopped FROM agent_runs WHERE account_id = $1 AND id = $2`,
          [run.accountId, run.id],
        ),
      );
      if (rows[0]?.status !== "running") return "alive"; // not ours to settle (already over, or not started)
      // A stop WE recorded is the run's own finalize at work (it stops the sandbox and writes the outcome after):
      // leave it that long, so a stopped sandbox is never taken for a lost one while a real result is being written.
      if (rows[0].stopped !== null && Date.now() - rows[0].stopped.getTime() < OWN_STOP_GRACE_MS) return "alive";
      // A persistent role's name is shared by every run on the PR: a newer run owns it, and its state says nothing about this one.
      if (isPersistentRole(run.role) && !(await this.stillOwnsSandbox(run).catch(() => false))) return "unknown";
      return "lost";
    };
    // The same definite answer must come twice, a few seconds apart: one odd answer (a credential or team mix-up that
    // makes every sandbox read 404, a provider hiccup) must never settle a healthy run, and a finalize that was mid-way
    // has recorded its stop by the second look.
    const first = await look();
    // The sandbox is there. A sliced run whose reader row has not moved for a long while has no follower: nothing meters it, so its spend cannot be held to its caps.
    // It ends as failed, booked from the last save behind the lease fence (a holder that is only slow books its own newer figure at its next save).
    if (first === "running" && (await this.followerStopped(run))) {
      console.warn(JSON.stringify({ event: "run.follower_stopped", run_id: run.id }));
      // What the command spent since the last save is recovered first: one bounded slice from the saved cursor, on the facts stored at hand-over. If that slice ends the run, it ended.
      if ((await this.catchUpBeforeWatchdog(run)) === "ended") return "settled";
      await this.finalize(run, { status: "failed", failureReason: "sandbox_error" });
      return "settled";
    }
    // The sandbox is there: the run is only still going if the limits its own process would have enforced are not past.
    if (first === "running") {
      const inFlight = this.durableChecks.get(run.id) ?? this.enforceLimitsDurably(run).finally(() => this.durableChecks.delete(run.id));
      this.durableChecks.set(run.id, inFlight);
      return inFlight;
    }
    if (first !== "lost") return first;
    await new Promise((resolve) => setTimeout(resolve, this.deps.lostConfirmDelayMs ?? LOST_CONFIRM_DELAY_MS));
    const second = await look();
    if (second === "running") return "alive";
    if (second !== "lost") return second;
    await this.finalize(run, { status: "failed", failureReason: "sandbox_stopped" });
    return "settled";
  }

  /** The watchdog's last read of a run nobody follows: "ended" when that read finished the run, else "open" (also when it could not read, which is reported). Never throws. */
  private async catchUpBeforeWatchdog(run: ExecutionRun): Promise<"ended" | "open"> {
    try {
      const facts = parseSliceFacts(await readReaderFacts(this.deps.pool, { accountId: run.accountId, runId: run.id }));
      if (facts === undefined || this.deps.sandboxPort.readSlice === undefined) return "open";
      const step = await this.readSlice(runOfSliceFacts(run.accountId, run.id, facts), { untilMs: Date.now() + (this.deps.followerCatchUpMs ?? FOLLOWER_CATCHUP_MS) });
      return step.done ? "ended" : "open";
    } catch (err) {
      reportError(err, { stage: "run.watchdog_catch_up" });
      return "open";
    }
  }

  /** D#2 RLR-5 watchdog: a run with a reader row that has not moved for `FOLLOWER_STALE_MS`. A database error is the caller's (the sweep counts it and looks again). */
  private async followerStopped(run: ExecutionRun): Promise<boolean> {
    const idle = await readerIdleSeconds(this.deps.pool, { accountId: run.accountId, runId: run.id });
    return idle !== null && idle * 1000 > FOLLOWER_STALE_MS;
  }

  /** Stamps the run alive, at most once per `ALIVE_STAMP_INTERVAL_MS` per run on this instance. Never throws: a missed stamp only brings the durable silence check closer. */
  private async stampAlive(run: ExecutionRun, bk: RunBookkeeping): Promise<void> {
    const now = Date.now();
    if (bk.aliveStampedMs !== undefined && now - bk.aliveStampedMs < ALIVE_STAMP_INTERVAL_MS) return;
    bk.aliveStampedMs = now;
    // The run's own limits go with the stamp (first-wins in the database): the silence limit and the longest it can run, extensions included.
    const limits = run.limits ?? DEFAULT_RUN_LIMITS;
    const maxPossibleRunMs = sandboxTimeFor(limits, run.maxExtensions ?? 0).maxPossibleRunMs;
    try {
      await this.withAccount(run.accountId, (client) =>
        client.query("SELECT agent_run_alive_mark($1::uuid, $2::uuid, $3::integer, $4::bigint)", [run.accountId, run.id, clampMs(limits.meteringSilenceMs, RUN_LIMIT_BOUNDS.silence_minutes.ceiling * 60_000), clampMs(maxPossibleRunMs, RUN_LIMIT_BOUNDS.max_run_minutes.ceiling * 60_000)]),
      );
    } catch (err) {
      reportError(err, { stage: "run.alive_stamp" });
    }
  }

  /**
   * The run-time and silence limits live in the process that started the run; when that invocation ends nothing else
   * enforces them. For a run whose sandbox is still running, ends it (stop, measure, `timed_out` with the limit's
   * checkpoint, through `finalize`) when it has been running longer than the run-time ceiling (plus margin) or nothing
   * has shown it alive for the silence ceiling: the newest of its liveness stamp, its last run event and its sandbox
   * request. The events alone are not enough (they are capped and sparse); the stamp is written throttled by the runner
   * on any stream line or metered rise. `finalize` writes through the compare-and-set status writer, so overlapping ticks end a run once.
   */
  private async enforceLimitsDurably(run: ExecutionRun): Promise<LostRunOutcome> {
    const { rows } = await this.withAccount(run.accountId, (client) =>
      client.query<{ status: string; requested: Date | null; last_event: Date | null; alive: Date | null; running_since: Date | null; silence_ms: number | null; run_ms: string | null }>(
        `SELECT a.status, a.sandbox_requested_at AS requested, a.last_alive_at AS alive, a.silence_limit_ms AS silence_ms, a.run_limit_ms::text AS run_ms,
                (SELECT e.created_at FROM run_events e WHERE e.account_id = a.account_id AND e.run_id = a.id ORDER BY e.seq DESC LIMIT 1) AS last_event,
                (SELECT max(e.created_at) FROM run_events e WHERE e.account_id = a.account_id AND e.run_id = a.id AND e.kind = 'run.status_changed' AND e.payload->>'to' = 'running') AS running_since
           FROM agent_runs a WHERE a.account_id = $1 AND a.id = $2`,
        [run.accountId, run.id],
      ),
    );
    const row = rows[0];
    if (row?.status !== "running" || row.requested === null) return "alive";
    const now = Date.now();
    // The run-time clock starts at the latest move into running (a resumed round restarts it); the request time is the fallback.
    const age = now - (row.running_since ?? row.requested).getTime();
    const quiet = now - Math.max(row.requested.getTime(), row.last_event?.getTime() ?? 0, row.alive?.getTime() ?? 0);
    // The run's own stored limits, plus a margin; a run with none stored is held to the platform ceilings.
    const runLimit = row.run_ms !== null ? Number(row.run_ms) + DURABLE_RUN_MARGIN_MS : DURABLE_RUN_MS;
    const silenceLimit = row.silence_ms !== null ? row.silence_ms + DURABLE_SILENCE_MARGIN_MS : DURABLE_SILENCE_MS;
    const limit: RunLimit | undefined =
      age > runLimit ? { kind: "run_time", limit: runLimit, observed: age }
      : quiet > silenceLimit ? { kind: "silence", limit: silenceLimit, observed: quiet }
      : undefined;
    if (limit === undefined) return "alive";
    console.warn(JSON.stringify({ event: "run.durable_limit", run_id: run.id, kind: limit.kind }));
    // An instance that holds the run's meter reports what it metered (so model spend already incurred is settled, as when the run's own guard ends it);
    // another instance holds none, and the stop then settles compute only, as the sandbox_stopped path does.
    const held = this.runs.get(run.id);
    await this.finalize(run, held ? buildAbortTerminalReport({ kind: "limit", limit }, held.ccSessionId, held.cumulativeModelUsd, snapshotOf(held)) : { status: "timed_out", limit });
    return "settled";
  }

  /** X-4: the port's policy = the composition root's inputs + the runner's own meter and event write. */
  private extensionOf(run: ExecutionRun, bk: RunBookkeeping): { extension?: ExtensionPolicy } {
    const input = this.deps.extensionPolicyFor?.(run);
    if (!input) return {};
    return {
      extension: {
        ...input,
        meteredUsd: () => bk.cumulativeModelUsd,
        onExtended: async (e) => {
          bk.extensionsUsed = e.extensionsUsed;
          await recordLimitExtended(this.deps.pool, { accountId: run.accountId, runId: run.id, ...e });
        },
      },
    };
  }

  /**
   * D#2 H09b2 (C10's revised criterion 5, H09.9): "`resume` uses the same
   * sandbox name and `--resume <cc_session_id>` from `agent_runs`. When
   * the snapshot has expired (fake: `NotFound`), it falls back to a fresh
   * executor seeded with the PR diff." The "fresh executor seeded with the
   * PR diff" fallback is simply THIS SAME `dispatch()` -- `run.prompt` is
   * whatever the caller (`resumeAgentRun.ts`) already built, PR diff
   * included; this package has no GitHub access to seed one itself.
   */
  async resume(run: ExecutionRun, sessionId: string | null): Promise<{ hookToken: string; startedMs?: number }> {
    // D#599 PL-2b-2: a null session (a round that claims none) belongs to the runner target only; a sandbox round starts fresh instead.
    if (sessionId === null) throw new Error("sandbox target: a resume needs a session id");
    assertMeterableModel(run.model);
    assertSelectableBackend(run.backend);
    const bk = this.bookkeeping(run.id);
    const payerAccountId = this.payerFor(run);
    const sandboxName = sandboxNameFor({
      role: run.role,
      runId: run.id,
      accountId: run.accountId,
      repoId: run.repoId,
      pr: run.pr,
    });
    const handle: SandboxHandle = { runId: run.id, sandboxName };
    bk.handle = handle;

    // D#600 CX-5b: a resumed round uses the excludes as they stand now, not those of the first start: an exclude is a safety control, so what the person has set
    // since applies; one removed since stops denying. A fresh start after an expired snapshot (the `dispatch` below) reads them again.
    const { networkPolicyRules, env, installPolicy, excludes } = await this.beforeSandbox(run, bk, async () => ({
      ...(await this.buildRunMaterials(run, payerAccountId)),
      excludes: await this.readExcludes(run),
    }));
    const { onEvent, onStage, getSessionId } = await this.buildMeteredOnEvent(run, payerAccountId, handle, bk);

    let startResult: StartDetachedResult;
    const handOff = this.handOffOf(run, bk);
    // A cancel on another server can land while the wake is being answered: its stop finds nothing running yet, and no other follows. So the run is looked at
    // again once the wake has answered, before any command, and once more when the agent has started.
    let endedInWake = false;
    await this.beforeSandbox(run, bk, () => this.markRequested(run, sandboxName));
    try {
      startResult = this.deps.sandboxPort.resume(handle, sessionId, run.prompt, {
        onSession: async (id) => {
          await this.recordSession(run, bk, id);
          if (await this.isRunStillPending(run.accountId, run.id)) return;
          endedInWake = true;
          bk.hookResumed = true; // no agent will run: the stream's finalize must not write an outcome
          throw new DispatchAbortedError(run.id); // the launch ends here; the stop is below, outside the launch it would otherwise wait for
        },
        runId: run.id,
        role: run.role,
        roleCard: run.roleCard,
        prompt: run.prompt,
        model: run.model,
        ...(run.backend !== undefined && { backend: run.backend }),
        workdir: run.workdir,
        capUsd: perSpawnCapUsd(run),
        meteredUsd: () => bk.cumulativeModelUsd,
        networkPolicy: networkPolicyRules,
        installPolicy,
        onInstall: onInstallOf(),
        env,
        ...this.extensionOf(run, bk),
        onModelCalls: (n) => (bk.meteredModelCalls += n),
        onReaderFlag: (flag, cause) => noteReaderFlag(bk.meterFlags, flag, cause),
        onContextLedger: (m) => (bk.contextLedger = mergeContextLedgerMeasures(bk.contextLedger, m)),
        onContextFigure: this.figureOf(run, bk),
        ...this.spillOf(run, bk),
        ...(excludes.length > 0 && { excludes }),
        ...(run.limits && { limits: run.limits }),
        ...(handOff && { handOff: handOff.call }),
        onEvent,
        onStage,
      });
    } catch (err) {
      if (err instanceof SandboxNotFoundError) {
        // H09.9's own fallback: the snapshot is gone, so there is nothing
        // to resume -- dispatch a fresh sandbox under this same run
        // instead of failing the whole fix round. D#600 CX-2: that fresh session holds nothing the resumed one did, so a
        // round that sent only "Spec unchanged" supplies the prompt that carries the Spec body for exactly this case.
        return this.startInNewWorkspace(run);
      }
      throw err;
    }

    const hookToken = randomUUID();
    bk.hookToken = hookToken;
    const { hookFired, launched } = startResult;
    // CARRY-11: the real port answers a snapshot that is gone by REJECTING `hookFired` (and `launched`), not by throwing. That is the same fallback as the
    // synchronous throw above, once: a fresh dispatch under this run. The rejection must not reach the abort branch below, which would fail the run.
    const notFound = (err: unknown): boolean => err instanceof SandboxNotFoundError;
    const finalizing = hookFired
      .then((lastEvent) =>
        bk.handedOff || endedInWake ? undefined : this.finalizeAndResume(run, buildTerminalReport(lastEvent, getSessionId() ?? sessionId, bk.cumulativeModelUsd, snapshotOf(bk))),
      )
      .catch((err: unknown) =>
        notFound(err) || endedInWake ? undefined : this.finalizeAndResume(
          run,
          buildAbortTerminalReport(abortOf(bk, err), getSessionId() ?? sessionId, bk.cumulativeModelUsd, snapshotOf(bk)),
        ),
      );
    this.keepAlive(finalizing);
    const started = launched?.catch((err: unknown) => {
      if (!endedInWake) throw err;
    });
    if ((await this.awaitAgentStart(run, bk, handle, startResult, started, notFound)) === "not_found") return this.startInNewWorkspace(run);
    // A look that cannot be answered ends the round like one that says "not pending": an agent nobody may be following must not run on.
    let unread: { err: unknown } | undefined;
    const pending = await this.isRunStillPending(run.accountId, run.id).catch((err: unknown) => {
      unread = { err };
      return false;
    });
    if (!pending) {
      await this.endStartedRound(run, bk, handle, startResult, () => (endedInWake = true));
      if (unread) throw unread.err; // not an abort: the caller writes the run `failed`
      throw new DispatchAbortedError(run.id);
    }

    return { hookToken, ...(handOff?.startedMs !== undefined && { startedMs: handOff.startedMs }) };
  }

  /**
   * A resumed round that turns out to be over after its agent started. The command is killed first (only it: the sandbox of a persistent name may be a newer run's
   * by now), which also brings what it spent into the meter, and that is booked here: a cancel on another server has already closed the reservations it found, so no
   * later step would. The sandbox is then stopped if the name is this run's (`stopIfOwn`).
   */
  private async endStartedRound(run: ExecutionRun, bk: RunBookkeeping, handle: SandboxHandle, launch: StartDetachedResult, silence: () => void): Promise<void> {
    silence(); // the stream writes no outcome for this round
    bk.hookResumed = true;
    bk.stoppedDirectly = true; // the cancel that follows must not stop (and re-measure) it, by a name it may not own
    await launch.abandon?.();
    if (bk.cumulativeModelUsd > 0) {
      try {
        const plan = await this.modelBooking(run, bk.cumulativeModelUsd);
        try {
          if (!plan.skip) await this.settleModelRows(this.payerFor(run), run, plan.usd, plan.epoch);
        } finally {
          await plan.done();
        }
      } catch (err) {
        reportError(err, { stage: "run.ended_round_booking" }); // the cancel that follows books what it still finds reserved
      }
    }
    await this.stopIfOwn(run, bk, handle);
  }

  /**
   * Stops the sandbox by name only when the name is known to be this run's (a newer run of a persistent name may own it by now), and answers whether it did. When
   * ownership cannot be read it is left running: a wrong stop loses the newer run's work, while a sandbox left on ends at its own timeout.
   */
  private async stopIfOwn(run: ExecutionRun, bk: RunBookkeeping, handle: SandboxHandle): Promise<boolean> {
    if (!(await this.mayStopByName(run, bk).catch(() => false))) return false;
    await this.stopAndMeasure(run, bk, handle, true);
    return true;
  }

  /**
   * The stop that goes with a kill for a broken model key or a spending limit. The command does not wait for it: the caller throws straight after, and that ends
   * the launch's own command. Unlike `stopIfOwn`, the sandbox is left only when a newer run is KNOWN to own the name; a read that fails, or does not answer in
   * time, stops as a kill always has, since these limits are what hold the tenant's money.
   */
  private stopForKill(run: ExecutionRun, bk: RunBookkeeping, handle: SandboxHandle): void {
    const stop = (): Promise<void> => this.deps.sandboxPort.stop(handle).catch(() => {});
    if (!isPersistentRole(run.role)) {
      void stop(); // the name is this run's alone
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>((resolve) => (timer = setTimeout(() => resolve(true), this.deps.killOwnershipWaitMs ?? KILL_OWNERSHIP_WAIT_MS)));
    const mayStop = Promise.race([this.mayStopByName(run, bk).catch(() => true), late]);
    this.keepAlive(mayStop.finally(() => clearTimeout(timer)).then((yes) => (yes ? stop() : undefined)));
  }

  /** The run's durable status, or undefined when there is no such row. */
  private async runStatus(run: ExecutionRun): Promise<string | undefined> {
    const { rows } = await this.withAccount(run.accountId, (client) =>
      client.query<{ status: string }>(`SELECT status FROM agent_runs WHERE account_id = $1 AND id = $2`, [run.accountId, run.id]),
    );
    return rows[0]?.status;
  }

  /**
   * D#2 RLR-4 (run-log reader design, B3 and B4): one slice of the reader, run by whichever invocation holds the run's lease.
   *
   * It takes the fenced lease (`done: false, held: false` when another invocation holds it), restores the meter, the guard and the monotone effects from the
   * last commit, and has the port read the record file from the saved cursor until `untilMs`. Every save -- the cursor, the state, the output rows of the
   * records read and the renewed lease -- is ONE compare-and-swap (`readerStore.commit`), at least every 10 s and after each batch, so a crash replays from the last save
   * and the line-keyed rows make the replay exactly-once. When the run ends here (the command exited and the exit sequence ran, or the runner's own limit or a spend kill
   * ended it) the run is finalized -- the reader's output rows first, then the stop, the measure and the terminal status -- and the lease is given up. A lease lost mid-slice
   * ends the slice at once and does nothing else; a cancel is noticed at each save (the run is no longer `running`).
   */
  async readSlice(run: ExecutionRun, opts: { untilMs: number; deadlineMs?: number; startedMs?: number; maxRecords?: number; checkpointEveryMs?: number; renewEveryMs?: number }): Promise<ReadSliceStep> {
    const port = this.deps.sandboxPort;
    if (port.readSlice === undefined) throw new Error("sandbox target: the sandbox port cannot read slices");
    assertMeterableModel(run.model);
    assertSelectableBackend(run.backend);
    const status = await this.runStatus(run);
    if (status === undefined || status === "pending") return { done: false, held: false };
    if (status !== "running") {
      // Another path ended the run (a cancel, the watchdog). What the sliced reader metered is in its saved state and in no instance's memory: it is booked from there.
      await this.settleModelFromSavedMeter(run);
      return { done: true, held: false };
    }
    const lease = await takeLease(this.deps.pool, { accountId: run.accountId, runId: run.id });
    if (lease === null) return { done: false, held: false };
    const { epoch } = lease;
    const bk = this.bookkeeping(run.id);
    let crashed = false; // staging fault `FX_READER_CRASH`: set when this slice plays a process that died
    try {
      // The operator decision was made at dispatch, in memory this instance does not have: made again from the same inputs (as `isOperatorRun` does for a settle), so an operator run keeps the operator budget and source.
      bk.operatorSubscription ??= this.deps.operatorToken?.(run.accountId, this.payerFor(run)) !== undefined;
      const saved = Object.keys(lease.state).length === 0 ? undefined : parseReaderState(lease.state);
      if (saved) {
        restoreMeterLedger(saved.ledger, bk);
        bk.ccSessionId = saved.cc ?? bk.ccSessionId;
        // The first end the runner decided stands across a takeover: a run killed for spend is not turned into a plain failure by the reader that finds it dead.
        if (saved.abort !== undefined) bk.abort ??= saved.abort;
      }
      const sideEffects = parseSideEffects(lease.sideEffects);
      bk.extensionsUsed = sideEffects.extensionsUsed;
      const budget = new LineOutputBudget(saved?.out === undefined ? undefined : parseOutputBudget(saved.out));
      const pending: Array<{ sourceLine: number; payload: Record<string, unknown> }> = [];
      const sandboxName = sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr });
      const handle: SandboxHandle = { runId: run.id, sandboxName };
      bk.handle ??= handle;
      const sessionId = (await this.readSandboxState(run)).sessionIds.at(-1);
      if (sessionId === undefined) throw new Error("sandbox target: the run has no recorded sandbox session");
      const payerAccountId = this.payerFor(run);
      const excludes = await this.readExcludes(run);
      const { onEvent, getSessionId, usageSnapshot } = await this.buildMeteredOnEvent(run, payerAccountId, handle, bk, {
        restoreUsage: saved?.usage,
        collect: (text, sourceLine) => {
          const payload = sourceLine === undefined ? undefined : budget.admit(text);
          if (payload !== undefined && sourceLine !== undefined) pending.push({ sourceLine, payload });
        },
      });
      let cancelledOutside = false;
      const faults = this.deps.reader?.faults;
      let saveAttempts = 0;
      const commit = async (cp: SliceCheckpoint): Promise<boolean> => {
        // Staging only (`FX_READER_CRASH`): the slice that holds this epoch dies between its first and second save, as a process that is gone would: every save from the second on fails.
        if (faults?.crashAtEpoch === epoch && ++saveAttempts >= 2) {
          if (!crashed) console.warn(JSON.stringify({ event: "reader.fault_injected", fault: "crash", run_id: run.id, epoch }));
          crashed = true; // a process that died gives nothing back: its lease stays until it runs out
          throw new Error("reader fault injected: the process died");
        }
        const rows = pending.splice(0);
        try {
          const state = buildReaderState({ usage: usageSnapshot(), guard: cp.guard, ledger: snapshotMeterLedger(bk), reader: cp.reader, out: budget.state(), ...(bk.abort !== undefined && { abort: bk.abort }), ...(bk.ccSessionId !== undefined && { cc: bk.ccSessionId }) });
          const { held } = await commitReader(this.deps.pool, {
            accountId: run.accountId,
            runId: run.id,
            epoch,
            nextSeq: rowSeqOfCursor(cp.nextSeq),
            byteOffset: cp.byteOffset,
            state: state as unknown as Record<string, unknown>,
            sideEffects: cp.sideEffects as unknown as Record<string, unknown>,
            readFailures: cp.readFailures,
            rows,
          });
          if (!held) return false; // the rows belong to whoever holds the lease now, who replays them from its own cursor
          // A cancel (or any other end) is noticed here, in the same breath as the save.
          if ((await this.runStatus(run)) !== "running") {
            cancelledOutside = true;
            return false;
          }
          return true;
        } catch (err) {
          pending.unshift(...rows); // nothing was saved: the next save carries them
          throw err;
        }
      };
      const sliceOpts = {
        runId: run.id,
        role: run.role,
        model: run.model,
        ...(run.backend !== undefined && { backend: run.backend }),
        workdir: run.workdir,
        ...(run.verify && { verify: run.verify }),
        ...this.extensionOf(run, bk),
        ...(excludes.length > 0 && { excludes }),
        ...(run.limits && { limits: run.limits }),
        onModelCalls: (n: number) => (bk.meteredModelCalls += n),
        onReaderFlag: (flag: ReaderFlag, cause?: ReaderCause) => noteReaderFlag(bk.meterFlags, flag, cause),
        onContextLedger: (m: ContextLedgerMeasure) => (bk.contextLedger = mergeContextLedgerMeasures(bk.contextLedger, m)),
        onContextFigure: this.figureOf(run, bk),
        onEvent,
        cmdId: lease.cmdId,
        report: { env: buildSandboxEnv(run.role, ...(bk.operatorSubscription ? (["operator_subscription"] as const) : [])), capUsd: perSpawnCapUsd(run), meteredUsd: () => bk.cumulativeModelUsd },
        ...((lease.sideEffects as { structuredReview?: unknown }).structuredReview === true && { structuredReview: true }),
        sessionId,
        cursor: { nextSeq: cursorSeqOfRow(lease.nextSeq), byteOffset: lease.byteOffset, readFailures: lease.readFailures },
        ...(saved?.reader !== undefined && { restore: { guard: saved.guard, sideEffects, reader: saved.reader } }),
        ...(opts.startedMs !== undefined && { startedMs: opts.startedMs }),
        untilMs: opts.untilMs,
        ...(opts.maxRecords !== undefined && { maxRecords: opts.maxRecords }),
        ...(opts.checkpointEveryMs !== undefined && { checkpointEveryMs: opts.checkpointEveryMs }),
        renew: () => renewLease(this.deps.pool, { accountId: run.accountId, runId: run.id, epoch }),
        ...(opts.renewEveryMs !== undefined && { renewEveryMs: opts.renewEveryMs }),
        // Staging only (`FX_RECORDER_TAMPER`): the second slice finds the record file emptied, so the exit check has a prefix it can no longer read back.
        ...(faults?.tamper === true && epoch === 2 && { faultTruncateRecord: true }),
        commit,
      };
      let report: TerminalReport | undefined;
      try {
        // A save the reader cannot trust is refused, never half-restored: state without a reader part would restore the meter but start the guard from nothing, and a
        // consumed-record count that is not the cursor means the cursor or the state is not what was saved together. Either ends the run as a failure, from the saved meter.
        if (saved !== undefined) {
          if (saved.reader === undefined) throw new SliceStateRefused("no_reader_part");
          if (saved.reader !== undefined && saved.reader.file.count !== cursorSeqOfRow(lease.nextSeq)) throw new SliceStateRefused("cursor_mismatch");
        }
        const result = await port.readSlice(handle, sliceOpts);
        if (result.kind === "slice") return { done: false, held: true };
        if (result.kind === "lost") {
          const over = cancelledOutside || (await this.runStatus(run)) !== "running";
          // The run was ended by another path (a cancel, the watchdog) and this slice's last save still held the lease: that save is the newest figure, and it is booked here,
          // once, guarded by the epoch. A slice that LOST the lease books nothing: whoever fenced it books.
          if (cancelledOutside) await this.settleModelFromSavedMeter(run, epoch);
          else if (over) {
            // The lease was lost (saves refused, an expired lease) and the run is already over, so nobody is left to read it: give our own lease up if it is still ours, then fence and
            // book the saved figure if that fence wins. A live holder elsewhere books for itself; a fence that loses leaves the booking to whoever won it.
            await releaseLease(this.deps.pool, { accountId: run.accountId, runId: run.id, epoch }).catch(() => undefined);
            await this.settleModelFromSavedMeter(run);
          }
          return { done: over, held: false };
        }
        const sid = getSessionId() ?? result.event?.sessionId ?? bk.ccSessionId;
        // A run the runner itself ended in an earlier slice (a spend kill) and that this reader found dead is still that end, not a failure.
        report = bk.abort !== undefined ? buildAbortTerminalReport(bk.abort, sid, bk.cumulativeModelUsd, snapshotOf(bk)) : buildTerminalReport(result.event, sid, bk.cumulativeModelUsd, snapshotOf(bk));
      } catch (err) {
        // fx-swallow-ok: a rejection of the slice is how the run ends (a limit, a spend kill, a reader fault); it becomes the terminal report just below, as `dispatch` does for `hookFired`
        // A slice that could not attach did nothing; the run goes on and the caller tries again.
        if (err instanceof SliceAttachError) return { done: false, held: true, failed: true };
        report = buildAbortTerminalReport(abortOf(bk, err), getSessionId() ?? bk.ccSessionId, bk.cumulativeModelUsd, snapshotOf(bk));
      }
      // The run is over: the rows of the lines read are in the last save; the one `capped` row follows them, then the stop, the measure and the terminal status.
      // The finalize can outlast the lease (a stop, up to three measure reads, the settle), and the port's own renewals ended with the port call: a lapsed lease lets another
      // invocation take the run mid-finalize and end it a second time. So the lease is renewed for as long as the finalize runs.
      let status: EndedStatus = report.status;
      const beat = setInterval(() => void renewLease(this.deps.pool, { accountId: run.accountId, runId: run.id, epoch }).catch(() => undefined), opts.renewEveryMs ?? FINALIZE_RENEW_MS);
      try {
        if (budget.droppedMessages > 0) {
          await recordAgentOutputCapped(this.deps.pool, { accountId: run.accountId, runId: run.id, droppedMessages: budget.droppedMessages, droppedBytes: budget.droppedBytes }).catch((err: unknown) =>
            reportError(err, { stage: "run.agent_output_capped" }),
          );
        }
        await this.untilRunning(run);
        if (!bk.cancelled) status = (await this.finalize(run, report, { leaseEpoch: epoch, ...(opts.deadlineMs !== undefined && { deadlineMs: opts.deadlineMs }) })).status ?? status;
        else if (run.role === DEPLOY_VERIFIER_ROLE) status = endedStatus(await this.runStatus(run));
      } finally {
        clearInterval(beat);
      }
      return { done: true, held: true, status };
    } finally {
      if (!crashed) await releaseLease(this.deps.pool, { accountId: run.accountId, runId: run.id, epoch }).catch(() => undefined);
    }
  }

  /**
   * D#2 RLR-5: one step of the follower's reading of this run. It reads one slice, ending at the earlier of `FX_READER_SLICE_MS` from now and what is left of the
   * invocation (`deadlineMs`, less the time the exit sequence and the finalize need). A deployment that does not read in slices answers `sliced: false` and does nothing.
   */
  async followSlice(run: ExecutionRun, o: { deadlineMs?: number; startedMs?: number } = {}): Promise<FollowSliceResult> {
    const cfg = this.deps.reader;
    if (cfg === undefined || this.deps.sandboxPort.readSlice === undefined) return { sliced: false, done: false, held: false, spentMs: 0 };
    const began = Date.now();
    const step = await this.readSlice(run, { untilMs: sliceEndMs(cfg, began, o.deadlineMs), ...(o.deadlineMs !== undefined && { deadlineMs: o.deadlineMs }), ...(o.startedMs !== undefined && { startedMs: o.startedMs }) });
    return { sliced: true, done: step.done, held: step.held, ...(step.failed && { failed: true }), spentMs: Date.now() - began };
  }

  /**
   * D#2 RLR-5 (hard condition a): the follower could not re-attach to the run's command in N tries. The run ends as failed through the normal finalize: the stop, the
   * measure and the status; the model spend is booked from the larger of this instance's figure (none) and the last save, behind the lease fence (a live holder books
   * its own, newer figure at its next save). A run that is already over is only booked.
   */
  async settleAttachLost(run: ExecutionRun): Promise<void> {
    if ((await this.runStatus(run)) === "running") {
      await this.finalize(run, { status: "failed", failureReason: "sandbox_error" });
      return;
    }
    await this.settleModelFromSavedMeter(run);
  }

  /**
   * D#2 RLR-5 (hard condition b): books a FINISHED run's saved meter once. It fences the reader row first (an epoch bump, so no earlier holder can save or book), books
   * the saved figure through the idempotent settle, and gives the lease back. `held`: a live holder still has the lease; its own end books, or the caller asks again after
   * the lease ran out. A run that is not over is left alone (`done`).
   */
  async revisitSavedMeter(run: ExecutionRun): Promise<"held" | "done"> {
    const status = await this.runStatus(run);
    if (status === undefined || status === "pending" || status === "running") return "done";
    const plan = await this.modelBooking(run, undefined);
    try {
      if (plan.skip) return "held";
      if (plan.usd !== undefined) await this.settleModelRows(this.payerFor(run), run, plan.usd, plan.epoch);
      return "done";
    } finally {
      await plan.done().catch((err: unknown) => reportError(err, { stage: "run.fence_release" }));
    }
  }

  /** The run as a fresh session sees it: a round that sent only "Spec unchanged" supplies the prompt that carries the Spec body (D#600 CX-2). */
  private freshSessionRun(run: ExecutionRun): ExecutionRun {
    const fresh = run.fallbackPrompt === undefined
      ? run
      : { ...run, prompt: run.fallbackPrompt, contextSections: run.fallbackContextSections, contextSpill: run.fallbackContextSpill };
    // The agent is told what a new workspace does not hold: the task may name a branch an earlier round already pushed.
    const told = (prompt: string): string => `${NEW_WORKSPACE_LINE}\n\n${prompt}`;
    const spill = fresh.contextSpill;
    return { ...fresh, prompt: told(fresh.prompt), ...(spill && { contextSpill: { ...spill, uncut: { ...spill.uncut, prompt: told(spill.uncut.prompt) } } }) };
  }

  /**
   * The kept workspace cannot be used (gone, or made from another image): the same run starts in a new one. Nothing was woken or spent on the old one. The loss of
   * whatever was only in it is recorded on the run first; a record that fails is reported and does not stop the round.
   */
  private async startInNewWorkspace(run: ExecutionRun): Promise<{ hookToken: string; startedMs?: number }> {
    // Recorded once it is known what became of the old workspace: when the new sandbox exists, or when its create failed after the old one had been deleted.
    // A start refused before it deleted anything records nothing here. The old workspace may still be there, or may already have been gone; the next try finds out.
    return this.dispatch(this.freshSessionRun(run), async (made) => {
      try {
        const text = made ? WORKSPACE_REPLACED_SENTENCE : WORKSPACE_REMOVED_SENTENCE;
        await this.withAccount(run.accountId, (client) => insertRunEvent(client, run.accountId, run.id, WORKSPACE_REPLACED_EVENT, { text }));
      } catch (err) {
        reportError(err, { stage: "run.workspace_replaced" });
      }
    });
  }

  /**
   * D#2 H09b2 (C10's revised criteria 2/4, H09.5/H09.8): the model-usage
   * event handler shared by `dispatch` and `resume`. Returns `getSessionId`
   * alongside the callback so the caller can read the sandbox-reported
   * session id once the run finishes, without a second shared mutable
   * field.
   *
   * Fix round 1 (S-MUST 2, CWE-362): no more up-front, dispatch-time
   * month-to-date snapshot held for the run's whole life -- see
   * `meterModelUnderLock` below for why, and for the bound this now
   * achieves against concurrent siblings of the same tenant.
   */
  private async buildMeteredOnEvent(
    run: ExecutionRun,
    payerAccountId: string,
    handle: SandboxHandle,
    bk: RunBookkeeping,
    /**
     * D#2 RLR-4: a sliced reader's way of saving what the run said. The usage meter continues from `restoreUsage`; the assistant text of each record line
     * is not queued to the unkeyed writer but handed to `collect`, to be saved with the cursor under the line's number.
     */
    slice?: { restoreUsage?: unknown; collect: (text: string, sourceLine: number | undefined) => void },
  ): Promise<{
    onEvent: (event: NormalizedEvent, meta?: EventMeta) => Promise<void>;
    onStage: (stage: "sandbox_ready" | "cloned" | "deps_installed" | "deps_none" | "deps_install_failed" | "deps_install_unknown" | "deps_server_down" | DepsCause, host?: string) => void;
    getSessionId: () => string | undefined;
    usageSnapshot: () => UsageMeterSnapshot;
  }> {
    let sessionId: string | undefined;
    // This command's own meter. A resumed command reports usage from zero,
    // so its priced total sits on top of what earlier commands metered.
    const usageMeter = createUsageMeter(slice?.restoreUsage === undefined ? undefined : { restore: slice.restoreUsage });

    const output = slice ? undefined : (bk.output ??= new AgentOutputRecorder(this.deps.pool, run.accountId, run.id));
    const progress = (bk.progress ??= new RunProgressRecorder(this.deps.pool, run.accountId, run.id));

    // `meterOnly`: usage counted after the run's end was decided (the echo catch-up behind an enforced end). It is metered and booked like any other,
    // but it issues no stop and no abort reason, and it replaces none: the first end stands.
    const meterEvent = async (event: NormalizedEvent, meterOnly = false): Promise<void> => {
      sessionId = event.sessionId ?? sessionId;
      if (event.sessionId) bk.ccSessionId = event.sessionId; // the Claude Code session id, kept where a durable stop on another path can read it

      // H09.5: a fake model response of 401/402/403 stops the run.
      const failureCode = detectModelFailure(event);
      if (failureCode !== undefined && !meterOnly) {
        bk.abort ??= { kind: "model_key_broken", code: failureCode };
        this.stopForKill(run, bk, handle);
        throw new RunAbortSignal(bk.abort);
      }

      // H09.8: mid-run kill on the per-spawn cap or the model budget. The
      // compute leg is exercised only once a caller starts reporting
      // compute usage on the event stream; the model leg alone covers
      // pass/fail 4. The meter (C46 MP-MSG) turns lines into a monotonic
      // token total keyed by message id, and only a rise reaches the
      // Postgres round trip. The model is known: `admit` and
      // `assertMeterableModel` refuse any other (MP-MODEL). Every usage
      // event of an admitted run is metered whatever the spend fields say:
      // the per-spawn cap always applies, the monthly leg only when a
      // budget exists, so the sandbox never sets its own spend figure.
      if (event.usage) {
        // Each line's raise is priced as it arrives (the meter bounds it,
        // MP-PLAUS/S7), so the total is the sum of priced raises.
        const rise = usageMeter.observeRise(event);
        for (const flag of usageMeter.flags()) bk.meterFlags.add(flag);
        const implausible = usageMeter.implausible();
        if (rise === undefined && !implausible) return;
        // W2: a message is priced at the dearer of the run's model and the
        // one it claims, so a forged claim can only raise the figure.
        const priced = pricedModel(run.model as ModelId, event.type === "assistant" ? event.messageModel : undefined);
        if (priced.unknown) bk.meterFlags.add("unknown_message_model");
        // Tokens are held per priced model and each model's total is priced
        // whole, so a single-model run prices exactly as the total does.
        if (rise !== undefined) bk.meteredTokens = addTotals(bk.meteredTokens, rise.delta);
        const bucket = addTotals(bk.modelTokens.get(priced.model) ?? ZERO_TOKENS, rise?.delta ?? ZERO_TOKENS);
        bk.modelTokens.set(priced.model, bucket);
        let otherModelsUsd = 0;
        for (const [model, tokens] of bk.modelTokens) if (model !== priced.model) otherModelsUsd += computeModelUsd(model, tokens);
        const result = await this.meterModelUnderLock(
          payerAccountId,
          run.id,
          priced.model,
          bucket,
          otherModelsUsd,
          perSpawnCapUsd(run),
          bk.operatorSubscription === true ? Number.POSITIVE_INFINITY : (run.spend.monthlyModelBudgetUsd ?? Number.POSITIVE_INFINITY),
          implausible,
          bk.operatorSubscription === true,
        );
        bk.cumulativeModelUsd = result.cumulativeUsd;
        if (result.decision === "kill" && !meterOnly) {
          // Same test as `meter()`: a per-run cap kill is resumable
          // (LIMIT-END) and counts as such when both bounds tripped; a
          // monthly-budget kill is not. A kill on implausible usage alone
          // is neither: the run failed.
          const overCap = result.cumulativeUsd > perSpawnCapUsd(run);
          const overMonth = result.spendKill;
          bk.abort ??= overCap
            ? { kind: "spend_kill", cause: "per_run_cap", limit: { kind: "per_run_usd", limit: perSpawnCapUsd(run), observed: result.cumulativeUsd } }
            : overMonth
              ? { kind: "spend_kill", cause: "monthly_budget" }
              : { kind: "implausible" };
          this.stopForKill(run, bk, handle);
          throw new RunAbortSignal(bk.abort);
        }
      }
    };

    // H14c-3-2c: output persistence never delays metering or the kill. The text is handed to the recorder first, but
    // only awaited (its bounded backpressure) once metering has passed; a kill throws out of `meterEvent` unawaited.
    const onEvent = async (event: NormalizedEvent, meta?: EventMeta): Promise<void> => {
      progress.observe(event); // synchronous and never throws: the writes run behind the stream
      let stored: Promise<void> | undefined;
      if (event.type === "assistant" && event.text) {
        if (slice) slice.collect(event.text, meta?.sourceLine);
        else stored = output!.record(event.text);
      }
      await meterEvent(event, meta?.meterOnly === true);
      await stored;
      // After metering, so a stamp write never delays the spend check or a kill; throttled, and it never throws.
      await this.stampAlive(run, bk);
    };

    return { onEvent, onStage: (stage, host) => progress.stage(stage, host), getSessionId: () => sessionId, usageSnapshot: () => usageMeter.snapshot() };
  }

  /**
   * D#2 H09b2 fix round 1 (S-MUST 1 + S-MUST 2): a fresh, lock-protected
   * mid-run cap check, replacing a stale dispatch-time snapshot. Takes the
   * SAME advisory lock (same key) `reserveWith` takes, reads
   * `monthToDateUsd` fresh inside it, decides with `meter()`, and on
   * "kill" settles this run's real cost (same transaction) instead of
   * leaving it for `finalize` to release later.
   *
   * Bound achieved: racers serialize one at a time under the lock instead
   * of all reading the same stale total, so overshoot is bounded by at
   * most one in-flight event per concurrently-racing run -- not the
   * unbounded, whole-dispatch-lifetime staleness this replaces. See PR
   * description for the full writeup.
   */
  private async meterModelUnderLock(
    payerAccountId: string,
    runId: string,
    model: ModelId,
    usage: TokenTotals,
    cumulativeUsdSoFar: number,
    perSpawnCapUsd: number,
    monthlyBudgetUsd: number,
    forceKill = false,
    operator = false,
  ): Promise<{ cumulativeUsd: number; decision: "continue" | "kill"; spendKill: boolean }> {
    return this.withAccount(payerAccountId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${payerAccountId}:model`]);
      const freshMonthToDateUsd = await monthToDateUsd(client, payerAccountId, "model", new Date());
      const metered = meter({
        model,
        usage,
        cumulativeUsdSoFar,
        perSpawnCapUsd,
        monthToDateUsd: freshMonthToDateUsd,
        monthlyBudgetUsd,
      });
      // Priced raises are 4 dp each; keep the running sum at 4 dp too.
      const cumulativeUsd = Math.round(metered.cumulativeUsd * 10_000) / 10_000;
      const spendKill = metered.decision === "kill" || cumulativeUsd > perSpawnCapUsd;
      const kill = spendKill || forceKill;
      // A forced kill with nothing metered yet has nothing to settle (the
      // reservation, if any, is released by `finalize`).
      if (kill && (spendKill || cumulativeUsd > 0)) {
        await settleWith(client, {
          accountId: payerAccountId,
          runId,
          entries: [modelLedgerEntry(operator, cumulativeUsd)],
        });
      }
      return { cumulativeUsd, decision: kill ? ("kill" as const) : ("continue" as const), spendKill };
    });
  }

  /** The model-connection/firewall-policy/env triple `dispatch` and
   * `resume` both need before calling `startDetached`/`resume` on the
   * port -- factored out so `resume` does not re-derive it by hand. */
  private async buildRunMaterials(
    run: ExecutionRun,
    payerAccountId: string,
  ): Promise<{ networkPolicyRules: Awaited<ReturnType<typeof buildFirewallPolicy>>; env: Record<string, string>; installPolicy?: () => Promise<NetworkPolicyRule[]> }> {
    // The operator exception: our own subscription, for our own accounts only. The token lives in this
    // local for the length of the policy build; the sandbox gets a placeholder and no connection row is read.
    const operatorToken = this.deps.operatorToken?.(run.accountId, payerAccountId);
    const bk = this.bookkeeping(run.id);
    if (run.verify !== undefined) {
      // A hook resumed before the finalize carries the agent's own "succeeded", which nothing has checked against the answer file.
      if (this.deps.finalizeBeforeResume === false) throw new Error("sandbox target: a verifier run is finalized before its hook is resumed");
      // D#6 P5: our subscription only, one app, no GitHub, registry or install. Any condition that fails throws before a sandbox exists.
      const access = operatorToken === undefined || run.role !== DEPLOY_VERIFIER_ROLE ? null : await this.deps.verifyAccess?.open({ accountId: run.accountId, runId: run.id, baseUrl: run.verify.baseUrl });
      if (operatorToken === undefined || !access) throw new Error("sandbox target: no verification session");
      bk.operatorSubscription = true;
      return { networkPolicyRules: buildVerifyFirewallPolicy(operatorToken, { product: run.product, ...access }), env: buildSandboxEnv(run.role, "operator_subscription") };
    }
    if (operatorToken !== undefined) {
      const operatorPolicy = (phase: "run" | "install") =>
        buildOperatorFirewallPolicy(operatorToken, { role: run.role, product: run.product, phase }, { githubForward: this.deps.githubForward, lookup: this.deps.lookup });
      const networkPolicyRules = await operatorPolicy("run");
      bk.operatorSubscription = true;
      return { networkPolicyRules, env: buildSandboxEnv(run.role, "operator_subscription"), installPolicy: async () => registryOnly(await operatorPolicy("install")) };
    }
    bk.operatorSubscription = false;
    const { provider, encryptedKey, connectionId } = await this.deps.modelConnection.get(payerAccountId);
    // D#221 OM-2b: an ai_gateway run paid by its own account gets a report tag when the switch is on and the plan is not known to refuse
    // it. Tagging never stops a run: a failure here leaves the run untagged.
    let reportTag: string | undefined;
    if (provider === "ai_gateway" && this.deps.outsideMeterOn?.() === true && payerAccountId === run.accountId) {
      try {
        const keyRef = keyRefOf(connectionId, encryptedKey.ciphertext);
        if ((await connectionEntitlement(this.deps.pool, payerAccountId, connectionId, keyRef)) !== "no") {
          reportTag = await ensureReportTag((id, fn) => this.withAccount(id, fn), { accountId: run.accountId, runId: run.id, connectionId, keyRef });
          bk.reportTagged = true;
        }
      } catch {
        // fx-swallow-ok: the outside check is an audit; the run goes untagged rather than not at all
      }
    }
    const tenantPolicy = (phase: "run" | "install") =>
      buildFirewallPolicy(
        this.deps.decryptTenantKey,
        { role: run.role, product: run.product, provider, encryptedKey, keyContext: { accountId: payerAccountId, connectionId }, phase, ...(reportTag !== undefined && { reportTag }) },
        { githubForward: this.deps.githubForward, lookup: this.deps.lookup },
      );
    const networkPolicyRules = await tenantPolicy("run");
    const env = buildSandboxEnv(run.role);
    // D#6 C44-6b: built only if the workspace has a lockfile whose install is due (the port calls it then).
    return { networkPolicyRules, env, installPolicy: async () => registryOnly(await tenantPolicy("install")) };
  }

  /**
   * D#2 H09b2 (C10's revised criteria 2-4, H09.5/H09.7/H09.8): the
   * ONE place a dispatched run's outcome is written once its hook has
   * resumed (or a caller decided the outcome some other way, e.g. the
   * post-dispatch watchdog's own `writeRunStatus(..., "timed_out")` in
   * `workflows/agentRun.ts`, which calls `cancel`, not this method). Writes
   * the final `agent_runs.status`/result columns via the SAME CAS writer
   * every other H09b write goes through, then settles or releases
   * whatever `admit` reserved -- the actual model usd when known (H09.5/
   * H09.8's aborted runs still report SOME usage via `TerminalReport.usd`),
   * a plain release otherwise. For `model_key_broken`, also marks the
   * connection broken (401/403 only) and pauses the tenant's other queued
   * runs -- sec-criteria/H09 pass/fail 5's own wording.
   */
  /**
   * D#600 CX-1a: writes the context ledger row from what this instance's streams measured. Once per run (the measure is taken off the
   * bookkeeping), and never fatal: a ledger is information, so a failure is reported and the run still ends as it would have.
   */
  /** D#600 CX-4a: the files the prompt's cut text lives in, for the port to write. A file that could not be written means the uncut prompt went out, so its sections are recorded. */
  private spillOf(run: ExecutionRun, bk: RunBookkeeping): { spill?: ContextSpill; onSpill?: (written: boolean) => void } {
    const spill = run.contextSpill;
    if (spill === undefined) return {};
    return { spill, onSpill: (written) => { bk.uncutSections = written ? undefined : spill.uncut.sections; } };
  }

  /**
   * D#600 CX-5b: the repository paths and globs kept out of this run's context, as the rules stand now: the item's own exclude rules over the repository's
   * (an item rule on a path replaces the repository's for it). A run with no work item has none. Read just before a start or a resume, on the account's
   * tenant scope; an error is not caught here, so a launch that cannot read its excludes does not start without them.
   */
  private async readExcludes(run: ExecutionRun): Promise<string[]> {
    if (run.workItemId === undefined || run.workItemId === null) return [];
    const rules = await this.withAccount(run.accountId, (client) => readItemRules(client, run.accountId, run.workItemId!));
    return rules.filter((r) => r.kind === "exclude").map((r) => r.path);
  }

  /**
   * D#600 CX-9b: stores the latest context figure while the run goes on. Calls are queued as "the newest figure" and one write runs at a time, so a slow write never
   * lets an older figure land after a newer one and a run of quick turns costs one write each at most. A failed write is reported and the run goes on: the figure is
   * information, never a reason to end a run.
   */
  private figureOf(run: ExecutionRun, bk: RunBookkeeping): (tokens: number, windowTokens: number | undefined) => void {
    return (tokens, windowTokens) => {
      bk.figureNext = { tokens, windowTokens };
      if (bk.figureBusy !== undefined) return;
      bk.figureBusy = (async () => {
        try {
          while (bk.figureNext !== undefined) {
            const next = bk.figureNext;
            bk.figureNext = undefined;
            try {
              await this.withAccount(run.accountId, (client) => recordContextFigure(client, { accountId: run.accountId, runId: run.id, lastContextTokens: next.tokens, windowTokens: next.windowTokens }));
            } catch (err) {
              reportError(err, { stage: "run.context_figure" });
            }
          }
        } finally {
          bk.figureBusy = undefined;
        }
      })();
    };
  }

  private async recordContext(run: ExecutionRun): Promise<void> {
    const bk = this.runs.get(run.id);
    const measure = bk?.contextLedger;
    if (bk === undefined || measure === undefined) return;
    bk.contextLedger = undefined;
    const sections: readonly ContextSection[] = bk.uncutSections ?? run.contextSections ?? [];
    try {
      await this.withAccount(run.accountId, (client) => recordContextLedger(client, { accountId: run.accountId, runId: run.id, sections, measure, ...(run.memoryTokens === undefined ? {} : { memoryTokens: run.memoryTokens }), ...(run.contextAssembly ? { assembly: run.contextAssembly } : {}) }));
    } catch (err) {
      reportError(err, { stage: "run.context_ledger" });
    }
    // CX-9b: the figure at the end, after any live write still in flight (so the end value is the one that stays).
    await bk.figureBusy;
    const last = measure.last_context_tokens;
    if (last === undefined || last === null) return;
    try {
      await this.withAccount(run.accountId, (client) => recordContextFigure(client, { accountId: run.accountId, runId: run.id, lastContextTokens: last, windowTokens: measure.window_tokens }));
    } catch (err) {
      reportError(err, { stage: "run.context_figure" });
    }
  }

  /** `opts.leaseEpoch`: the caller is the run's reader and holds that epoch (its own figure and the saved one are then booked guarded by it); without it this is an off-lease end, which fences first (`modelBooking`). */
  async finalize(run: ExecutionRun, report: TerminalReport, opts: { leaseEpoch?: number; deadlineMs?: number } = {}): Promise<CancelResult & { status?: EndedStatus }> {
    const payerAccountId = this.payerFor(run);

    // D#6 P4b: a verifier's answer is in its sandbox and is taken before the stop below; what the model said is replaced, never stored.
    if (run.role === DEPLOY_VERIFIER_ROLE) report = await this.verifierReport(run, report);
    // A review's verdict is taken only where the checkout is still on the commit under review, which is read before the stop too.
    if (REVIEWER_ROLES.includes(run.role) && report.status === "succeeded") report = await this.reviewReport(run, report);
    // A reviewer that may edit its checkout: what it left behind is recorded before the stop (and before the tests below touch it). It voids nothing.
    if (CHECKOUT_EDITORS.includes(run.role)) await this.recordTreeChanges(run);
    // The tester's named tests are run in its sandbox before the stop below, where that is switched on. A note for the person; nothing decides by it.
    if (run.role === "acceptance-tester" && report.status === "succeeded" && this.deps.behaviourScript !== undefined) await this.recordBehaviourRuns(run, report, this.deps.behaviourScript, opts.deadlineMs);

    // CS-1: the run is over, so stop its VM now (it used to run to the sandbox timeout): stop, measure, delete.
    const measured = await this.endSandbox(run);
    await this.revokeVerify(run);

    // H14c-3-2c: output rows (and the one "capped" row, if any) land before the terminal status row.
    await this.runs.get(run.id)?.output?.finish();
    await this.runs.get(run.id)?.progress?.finish();
    await this.recordContext(run);

    const operatorRun = this.isOperatorRun(run, payerAccountId);
    const metering = report.metering ?? { meteredUsd: null, reportedUsd: null, flags: ["no_metering"] };
    // A report that carries no spend is an end from outside the reader (the watchdog, a lost sandbox): a sliced run's meter is then in its saved state only.
    // The larger of what the report holds and what the last save holds: a figure from an older slice's memory never stands in for a newer save.
    const savedUsd = await this.savedMeterUsd(run);
    // The same for the session: an end from outside the reader (a silence or run-time limit, a lost sandbox, a lost reader) names none, and without one the run cannot be continued.
    const sessionId = report.sessionId ?? (await savedSessionId(this.deps.pool, { accountId: run.accountId, runId: run.id }));
    const usd = report.usd === undefined ? savedUsd : savedUsd === undefined ? report.usd : Math.max(report.usd, savedUsd);
    const write = await writeRunStatus(this.deps.pool, {
      accountId: run.accountId,
      runId: run.id,
      from: "running",
      to: report.status,
      failureReason: report.failureReason,
      // CARRY-26: a spend kill says whose limit it was, on the same status event.
      ...(report.status === "killed_spend" && report.abortReason ? { abortReason: report.abortReason } : {}),
      // CARRY-17: a report with no metering block still leaves a row, flagged. An operator run is flagged
      // too (which mode ran), and one that the model host rejected says so.
      metering: operatorRun
        ? { ...metering, flags: [...metering.flags, "operator_subscription", ...(report.failureReason === "model_key_broken" ? ["operator_token_rejected"] : [])] }
        : metering,
      result: {
        envelope: report.envelope,
        tokensIn: report.tokensIn,
        tokensOut: report.tokensOut,
        usd,
        sessionId,
      },
      // LIMIT-END (C48): a limit that ended the run leaves a checkpoint, in
      // the same transaction as the status change.
      ...(report.limit
        ? { checkpoint: { kind: report.limit.kind, ccSessionId: sessionId ?? null, meteredUsd: usd ?? 0, extensionsUsed: report.extensionsUsed ?? 0 } }
        : report.agentCheckpoint
          ? {
              checkpoint: {
                reason: "agent_checkpoint" as const,
                summary: report.agentCheckpoint.summary,
                ccSessionId: sessionId ?? null,
                meteredUsd: usd ?? 0,
                extensionsUsed: report.extensionsUsed ?? 0,
              },
            }
          : {}),
    });

    if (write.updated) {
      // D#221 OM-2b: the first outside read falls due five minutes after this. Never delays or fails the finalize.
      try {
        await this.withAccount(run.accountId, (c) => c.query("SELECT agent_run_outside_meter_finalize($1::uuid, $2::uuid)", [run.accountId, run.id]));
        if (this.runs.get(run.id)?.reportTagged) void markWorkPending("compute-settle-sweep");
      } catch {
        // fx-swallow-ok: the run is final either way; a run missed here is simply not checked
      }
    }
    if (write.updated && report.failureReason === "model_key_broken" && !operatorRun) {
      const code = brokenConnectionCodeFor(report);
      if (code !== undefined) {
        await this.deps.connectionStatus.markBroken(run.id, code);
      }
      await pauseQueuedRuns(this.deps.pool, run.accountId, run.id);
    }
    // D#483 S5-k2: the customer's model credits ran out. Record the connection (not the account) and stop there: no other run is cancelled or paused
    // (a paused run would wait for a person, and credits come back on their own), and a run already in flight is never stopped by this. An operator run
    // draws on OUR subscription, not the customer's credits, so it records nothing.
    if (write.updated && report.failureReason === "model_credits_exhausted" && !operatorRun) {
      await this.deps.connectionStatus.markCreditsExhausted(run.id);
    }
    // An operator run has no tenant connection to mark broken and no tenant queue to pause: a rejected
    // operator token is ours to rotate (see the owner notes in docs/ops/staging.md), and the run's row
    // above carries the `operator_token_rejected` flag so the failure reads as ours, not the customer's.

    await this.settleOpenRows(payerAccountId, run, usd, { deadlinePassed: false, measured }, opts.leaseEpoch);

    // D#2 H09b2, C21 item 1's OTHER half: `finalize` is the normal
    // (non-cancelled) completion path, and it always runs AFTER the hook
    // has resumed (the caller only has a `TerminalReport` to pass here
    // because the hook already delivered one) -- so pruning is
    // unconditionally safe at this point, for the SAME reason `cancel()`'s
    // own `bk.hookResumed` branch is. Without this, a run nobody ever
    // cancels (the common case) would keep its `bk` in `this.runs` for the
    // life of the instance, since `cancel()` is the only other pruning
    // site and it may never be called.
    const bk = this.runs.get(run.id);
    if (bk && this.runs.get(run.id) === bk) {
      this.runs.delete(run.id);
    }

    const totals = await this.totalsFor(payerAccountId, run.id);
    // D#6 P4b: a verifier's status is what its row holds, never only what the caller reported: a write that lost to a cancel or a watchdog names that end.
    return run.role === DEPLOY_VERIFIER_ROLE ? { ...totals, status: write.updated ? report.status : endedStatus(write.currentStatus) } : totals;
  }

  /**
   * D#2 H09b2 fix round 1 (S-MUST 1): shared by `finalize`/`cancel` --
   * settle a still-open 'model' row for whatever this run actually
   * metered instead of releasing it (which writes no ledger row at all).
   * `meteredUsd` undefined means nothing was ever metered.
   *
   * Fix round 2 (double-settle race, CWE-362/840): `finalize()`'s and
   * `cancel()`'s own "read open rows, then settle" sequence used to run
   * outside any lock, in its own transaction, against a `rows` snapshot
   * the CALLER had already read earlier -- so a same-instant metered kill
   * (`meterModelUnderLock`, which settles under
   * `pg_advisory_xact_lock(hashtextextended('accountId:model', 0))`) could
   * commit its own settle in the gap between that snapshot and this
   * method's own settle/release, and `settleWith`'s ledger INSERT is
   * unconditional -- both writers would insert a ledger row for the same
   * run+budget. Closed by taking the SAME lock here and re-reading
   * `spend_reservations` fresh, INSIDE it, instead of trusting a
   * pre-lock snapshot: whichever of {kill, cancel, finalize} gets there
   * first serializes the other out, and the loser's fresh read sees the
   * winner's already-committed state ('settled'/'released', never
   * 'open') and does nothing further.
   */
  private async settleOpenRows(
    payerAccountId: string,
    run: ExecutionRun,
    meteredUsd: number | undefined,
    compute: { deadlinePassed: boolean; measured?: SandboxSessionFigures[]; neverCreated?: boolean },
    leaseEpoch?: number,
  ): Promise<{ modelDeferred: boolean }> {
    const plan = await this.modelBooking(run, meteredUsd, leaseEpoch);
    try {
      if (!plan.skip) await this.settleModelRows(payerAccountId, run, plan.usd, plan.epoch);
      await this.settleRunCompute(run, compute);
    } finally {
      await plan.done().catch((err: unknown) => reportError(err, { stage: "run.fence_release" }));
    }
    return { modelDeferred: plan.skip };
  }

  /**
   * The meter of a SLICED run lives in its reader row's saved state (and in the memory of whichever instance last held the lease), never in the instance that
   * happens to cancel it or to find it lost. This reads it back: the spend the last save holds, or undefined when there is none (no reader row, nothing metered).
   * A row that cannot be read is reported and counts as none (the money is then released, as for a run that never metered); a database error is the caller's.
   */
  /**
   * D#6 P4b: a sandbox deploy verifier's terminal report. The envelope comes from the browser server's answer file or says why there is none; the model's envelope, its
   * checkpoint summary with it, is dropped. An end that was not a clean agent exit but a stop part way (a limit, money, the CLI's own error result) keeps its status and
   * carries what the tester had saved by then; with no readable file it carries nothing. A clean end with no readable answer is a failed run.
   */
  private async verifierReport(run: ExecutionRun, report: TerminalReport): Promise<TerminalReport> {
    const { agentCheckpoint, ...rest } = report;
    const ended = rest.status === "succeeded" || rest.failureReason === "empty_agent_output" || agentCheckpoint !== undefined;
    // A failure that names its own cause (the sandbox, the model key), or a run finalized without its launch spec (a re-attach that could not check what is running), is not
    // a stop part way: nothing of it is read.
    if (!ended && rest.status === "failed" && (rest.failureReason !== undefined || run.verify === undefined)) return { ...rest, envelope: null };
    let read: VerifyAnswerRead = { ok: false, reason: "unavailable" };
    try {
      const handle = this.runs.get(run.id)?.handle ?? { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
      read = (await this.deps.sandboxPort.readVerifyAnswer?.(handle)) ?? read;
    } catch (err) {
      reportError(err, { stage: "run.verify_answer" });
    }
    const envelope = sandboxAnswerEnvelope(run.id, read);
    if (!ended) return { ...rest, envelope: read.ok ? envelope : null };
    return read.ok ? { ...rest, status: "succeeded", failureReason: undefined, envelope } : { ...rest, status: "failed", failureReason: "empty_agent_output", envelope };
  }

  /**
   * A reviewer's terminal report. The commit its sandbox's checkout ended on is read by the platform and recorded; unless it is the run's own `head_sha`,
   * the verdict does not count: the run fails with a fixed cause (never run again on the same commit, a person is asked). A read that does not answer
   * that commit is made once more before a finished review is discarded; a head that cannot be read confirms nothing, and so does a run with no
   * checkout to read. A run with no recorded head reviewed no named commit and is left as it is.
   */
  private async reviewReport(run: ExecutionRun, report: TerminalReport): Promise<TerminalReport> {
    const expected = await this.withAccount(run.accountId, async (c) =>
      (await c.query<{ head_sha: string | null }>("SELECT head_sha FROM agent_runs WHERE account_id = $1 AND id = $2", [run.accountId, run.id])).rows[0]?.head_sha,
    );
    if (!expected) return report;
    const handle = this.runs.get(run.id)?.handle ?? { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
    const readHead = async () => (run.workdir === undefined ? undefined : this.deps.sandboxPort.readCheckoutHead?.(handle, run.workdir));
    let read = await readHead();
    if (read !== expected) read = (await readHead()) ?? read;
    if (read !== undefined) await recordRunStage(this.deps.pool, { accountId: run.accountId, runId: run.id, stage: "review_commit_read", sha: read });
    if (read === expected) return report;
    console.warn(JSON.stringify({ event: "run.review_commit_unconfirmed", run_id: run.id, expected: expected.slice(0, 12), read: read?.slice(0, 12) ?? null }));
    return { ...report, status: "failed", failureReason: "review_commit_unconfirmed", envelope: null };
  }

  private async recordBehaviourRuns(run: ExecutionRun, report: TerminalReport, script: string, deadlineMs: number | undefined): Promise<void> {
    try {
      const tests = namedTests(report.envelope as Record<string, unknown> | null);
      // The base branch the review's checkout was made against, from the run's own launch facts.
      const baseBranch = run.cloneRepo?.reviewBase;
      if (tests.length === 0 || run.workdir === undefined || !baseBranch) return;
      const stored = await this.withAccount(run.accountId, async (c) => ({
        head: (await c.query<{ head_sha: string | null }>("SELECT head_sha FROM agent_runs WHERE account_id = $1 AND id = $2", [run.accountId, run.id])).rows[0]?.head_sha,
        done: (await c.query("SELECT 1 FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 LIMIT 1", [run.accountId, run.id, BEHAVIOUR_RUNS_EVENT])).rows.length > 0,
      }));
      // A replayed finalize does not run them again.
      if (stored.done || !stored.head) return;
      const handle = this.runs.get(run.id)?.handle ?? { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
      // Only the time really left in this step, the run's own end kept free: the verdict is never late for it, and no later step runs them again.
      const limitMs = Math.min(BEHAVIOUR_RUNS_TOTAL_MS, deadlineMs === undefined ? BEHAVIOUR_RUNS_TOTAL_MS : deadlineMs - Date.now() - AFTER_BEHAVIOUR_RUNS_MS);
      let text: string | null = behaviourRunsNoTime(tests.length);
      if (limitMs >= BEHAVIOUR_RUNS_LEAST_MS) {
        const raw = await this.deps.sandboxPort.runBehaviourTests?.(handle, { workdir: run.workdir, headSha: stored.head, baseBranch, script, tests, limitMs });
        text = raw === undefined ? null : behaviourRunsSentence(raw, tests);
      }
      if (text !== null) await this.withAccount(run.accountId, (client) => insertRunEvent(client, run.accountId, run.id, BEHAVIOUR_RUNS_EVENT, { text }));
    } catch (err) {
      reportError(err, { stage: "run.behaviour_runs" });
    }
  }

  private async recordTreeChanges(run: ExecutionRun): Promise<void> {
    try {
      const read = this.deps.sandboxPort.readTreeChanges;
      if (read === undefined || run.workdir === undefined) return;
      // A replayed finalize says it once.
      const done = await this.withAccount(run.accountId, async (c) => (await c.query("SELECT 1 FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 LIMIT 1", [run.accountId, run.id, TREE_CHANGED_EVENT])).rows.length > 0);
      if (done) return;
      const handle = this.runs.get(run.id)?.handle ?? { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
      const found = await read.call(this.deps.sandboxPort, handle, run.workdir);
      const text = found === undefined ? null : treeChangedSentence(found);
      if (found !== undefined && text !== null) await this.withAccount(run.accountId, (client) => insertRunEvent(client, run.accountId, run.id, TREE_CHANGED_EVENT, { text, changed: found.changed.length, nested: found.nested.length }));
    } catch (err) {
      reportError(err, { stage: "run.tree_check" });
    }
  }

  private async recordOwnCheck(run: ExecutionRun, handle: SandboxHandle): Promise<void> {
    try {
      const raw = await this.deps.sandboxPort.readOwnCheck?.(handle);
      const text = raw === undefined ? null : ownCheckSentence(raw);
      if (text !== null) await this.withAccount(run.accountId, (client) => insertRunEvent(client, run.accountId, run.id, OWN_CHECK_EVENT, { text }));
    } catch (err) {
      reportError(err, { stage: "run.own_check" });
    }
  }

  /** D#6 P5: ends a deploy verifier's session once its run is over. A failure is reported and changes nothing: the session ends by itself in 45 minutes. */
  private async revokeVerify(run: ExecutionRun): Promise<void> {
    if (run.role !== DEPLOY_VERIFIER_ROLE) return;
    try {
      await this.deps.verifyAccess?.revoke(run.id);
    } catch (err) {
      reportError(err, { stage: "run.verify_revoke" });
    }
  }

  private async savedMeterUsd(run: ExecutionRun): Promise<number | undefined> {
    const raw = await readSavedState(this.deps.pool, { accountId: run.accountId, runId: run.id });
    if (raw === null) return undefined;
    try {
      const probe = freshBookkeeping();
      restoreMeterLedger(parseReaderState(raw).ledger, probe);
      return probe.cumulativeModelUsd > 0 ? probe.cumulativeModelUsd : undefined;
    } catch (err) {
      reportError(err, { stage: "run.saved_meter" });
      return undefined;
    }
  }

  /**
   * How an end books the model spend of a possibly SLICED run (the money must end at the larger figure, and the ledger takes one row and never an update).
   *  - `leaseEpoch` given: the caller IS the reader and holds that epoch; it books max(its own figure, the saved one), guarded by the epoch.
   *  - otherwise (a cancel, the watchdog, a lost run, a slice that finds the run over): fence first. No reader row: the instance's own figure, as for any unsliced run.
   *    A live holder elsewhere: nothing is booked here (`skip`); that holder books its own, newer figure at its next save. An expired lease: it is taken
   *    (epoch bump), so the old holder can book nothing after this, and max(own figure, saved) is booked; `done` gives the lease back.
   */
  private async modelBooking(run: ExecutionRun, ownUsd: number | undefined, leaseEpoch?: number): Promise<{ skip: boolean; usd: number | undefined; epoch?: number; done: () => Promise<void> }> {
    const nothing = async (): Promise<void> => undefined;
    const larger = async (): Promise<number | undefined> => {
      const saved = await this.savedMeterUsd(run);
      return ownUsd === undefined ? saved : saved === undefined ? ownUsd : Math.max(ownUsd, saved);
    };
    if (leaseEpoch !== undefined) return { skip: false, usd: await larger(), epoch: leaseEpoch, done: nothing };
    const fence = await fenceLease(this.deps.pool, { accountId: run.accountId, runId: run.id });
    if (fence.kind === "none") return { skip: false, usd: ownUsd, done: nothing };
    if (fence.kind === "held") return { skip: true, usd: undefined, done: nothing };
    return { skip: false, usd: await larger(), epoch: fence.epoch, done: () => releaseLease(this.deps.pool, { accountId: run.accountId, runId: run.id, epoch: fence.epoch }).then(() => undefined) };
  }

  /** Books a sliced run's saved spend against its model reservation (idempotent: the lock-held settle books each run's spend once). A no-op when nothing was metered or a live reader holds the run. */
  private async settleModelFromSavedMeter(run: ExecutionRun, leaseEpoch?: number): Promise<void> {
    const plan = await this.modelBooking(run, undefined, leaseEpoch);
    try {
      if (!plan.skip && plan.usd !== undefined) await this.settleModelRows(this.payerFor(run), run, plan.usd, plan.epoch);
    } finally {
      await plan.done().catch((err: unknown) => reportError(err, { stage: "run.fence_release" }));
    }
  }

  private async settleModelRows(payerAccountId: string, run: ExecutionRun, meteredUsd: number | undefined, guardEpoch?: number): Promise<void> {
    const runId = run.id;
    await this.withAccount(payerAccountId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${payerAccountId}:model`]);
      // A booking made under a reader lease is made only while that epoch is still the row's, and the reader row stays share-locked until the booking commits: a fence
      // or a take (any epoch bump) waits for it, and one that came first is seen here. A reader fenced out books nothing; whoever fenced it books. The lease TIME is not
      // part of this: a lease that merely ran out (a slow stop or measure) with nobody having taken it still lets its holder book its own end.
      if (guardEpoch !== undefined) {
        const { rowCount } = await client.query(
          `SELECT 1 FROM run_log_readers WHERE run_id = $1 AND account_id = $2 AND epoch = $3 FOR SHARE`,
          [runId, run.accountId, guardEpoch],
        );
        if (rowCount !== 1) return;
      }
      const { rows } = await client.query<{ budget: Budget }>(
        `SELECT budget FROM spend_reservations WHERE account_id = $1 AND run_id = $2 AND state = 'open'`,
        [payerAccountId, runId],
      );
      for (const row of rows) {
        if (row.budget !== "model") continue; // compute is never released: settleRunCompute below
        if (meteredUsd !== undefined) {
          await settleWith(client, {
            accountId: payerAccountId,
            runId,
            entries: [modelLedgerEntry(this.isOperatorRun(run, payerAccountId), meteredUsd)],
          });
        } else {
          await releaseWith(client, { accountId: payerAccountId, runId, budget: row.budget });
        }
      }
      // A metered run with no model reservation (no estimate was reserved)
      // has nothing above to settle, yet its spend is real: ledger it once.
      // The kill path's row (same lock) is what stops a second write.
      if (meteredUsd !== undefined && !rows.some((row) => row.budget === "model")) {
        const { rows: booked } = await client.query(
          `SELECT 1 FROM ledger WHERE account_id = $1 AND run_id = $2 AND budget = 'model' LIMIT 1`,
          [payerAccountId, runId],
        );
        if (booked.length === 0) {
          await settleWith(client, {
            accountId: payerAccountId,
            runId,
            entries: [modelLedgerEntry(this.isOperatorRun(run, payerAccountId), meteredUsd)],
          });
        }
      }
    });
  }

  /**
   * D#2 COMPUTE-SETTLE CS-2a: closes this run's open compute reservation with ONE compute ledger row, never a
   * release. Everything it needs is PERSISTED on `agent_runs` (request marker, session ids, stop time, the in-VM
   * counters), so it works on a fresh instance; `opts.measured` is only a shortcut for the instance that just
   * measured. The cost is `sandboxRunCost`, floored at the reservation and never capped at it:
   *  - request marker never written, or the caller knows this start made no sandbox (`neverCreated`) and no session is recorded: $0, 'no_sandbox';
   *  - 'measured': settled now;
   *  - any other tier: settled only once `deadlinePassed`; before that the row stays OPEN (still counting its
   *    reservation) and `compute_settle_due_at` is set for the CS-2b sweep.
   * `port.measure` is network I/O: no transaction or lock is held across it.
   *
   * CS-2b-1: returns whether THIS call wrote the ledger row (a concurrent writer's row is not ours). `opts.sweep` is
   * the deferred sweep calling: it deletes the stopped sandbox itself, and only when this call wrote
   * (`deleteSettledSandbox`), so this method leaves the sandbox alone.
   */
  async settleRunCompute(
    run: ExecutionRun,
    opts: { deadlinePassed: boolean; measured?: SandboxSessionFigures[]; sweep?: boolean; neverCreated?: boolean },
  ): Promise<{ wrote: boolean }> {
    const payerAccountId = this.payerFor(run);
    const openComputeSql = `SELECT budget, usd_reserved::text AS usd_reserved FROM spend_reservations
                            WHERE account_id = $1 AND run_id = $2 AND state = 'open' AND budget <> 'model'`;
    const open = await this.withAccount(payerAccountId, (client) =>
      client.query<{ budget: Budget; usd_reserved: string }>(openComputeSql, [payerAccountId, run.id]),
    );
    if (open.rows.length === 0) {
      if (!opts.sweep) await this.deleteIfEphemeral(run, this.runs.get(run.id));
      return { wrote: false };
    }

    // The one tick that first finds and stops a sandbox that woke late writes nothing, so the provider's figures for its session are read on the next. It waits
    // for nothing else: not for a session already recorded (a provider that goes on saying it runs would hold the settle for good), and not past the deadline.
    if (opts.sweep) {
      const late = await this.stopLateWake(run).catch((err: unknown) => {
        reportError(err, { stage: "run.late_wake" });
        return null;
      });
      if (late === "new" && !opts.deadlinePassed) return { wrote: false };
    }

    const state = await this.readSandboxState(run);
    // 'no_sandbox' ($0) needs proof that none was ever started: no request marker, or (once the settle deadline has
    // passed, so a creation still in flight is not mistaken for none) no session id AND the provider says it is not there.
    // A start that knows it made no sandbox needs no look: a persistent name "exists" whenever another session, or an earlier build, holds it.
    const none = state.requestedAt === null || (state.sessionIds.length === 0 && (opts.neverCreated === true || (opts.deadlinePassed && !(await this.sandboxExists(run)))));
    const covered = state.sessionIds.every((id) => opts.measured?.some((f) => f.sessionId === id));
    const figures = none ? [] : opts.measured && covered ? opts.measured : await this.measureRun(run, state);
    // The wall time ends at the recorded stop, never at the settle time: waiting for the figures is not billed.
    // The provider's own session durations win; our stop-minus-request is used only when one of them is missing.
    const ownWallMs = state.requestedAt && state.stoppedAt ? state.stoppedAt.getTime() - state.requestedAt.getTime() : undefined;
    const runWallMs = figures.length > 0 && figures.every((f) => f.durationMs !== undefined) ? undefined : ownWallMs;
    const priced = open.rows.map((row) => ({
      budget: row.budget,
      ...(none ? { usd: 0, basis: "no_sandbox" as const } : sandboxRunCost(figures, { reservedUsd: Number(row.usd_reserved), runWallMs })),
    }));
    if (!opts.deadlinePassed && priced.some((p) => p.basis !== "measured" && p.basis !== "no_sandbox")) {
      await this.markSandbox(run, { due: true });
      // D#454 H3c: tell the compute-settle cron this run is waiting (it skips ticks while nothing is marked).
      void markWorkPending("compute-settle-sweep");
      return { wrote: false };
    }

    let wrote = 0;
    await this.withAccount(payerAccountId, async (client) => {
      // The lock reserve() takes, one per budget in its sorted order; the open rows are re-read under it.
      for (const budget of [...new Set(priced.map((p) => p.budget))].sort()) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${payerAccountId}:${budget}`]);
      }
      const { rows } = await client.query<{ budget: Budget }>(openComputeSql, [payerAccountId, run.id]);
      for (const row of rows) {
        const cost = priced.find((p) => p.budget === row.budget);
        if (!cost) continue;
        wrote++;
        await settleWith(client, {
          accountId: payerAccountId,
          runId: run.id,
          entries: [{ budget: row.budget, actualUsd: cost.usd, source: "sandbox", computeBasis: cost.basis }],
        });
      }
    });
    // Settled; a failure to clear the mark only leaves a stale one (there is no open row left to settle).
    await this.markSandbox(run, { due: false }).catch(() => {});
    if (!opts.sweep) await this.deleteIfEphemeral(run, this.runs.get(run.id), state.requestedAt !== null && opts.neverCreated !== true);
    return { wrote: wrote > 0 }; // false: a concurrent writer closed the row first
  }

  /**
   * CS-2b-1: the deferred sweep's delete of a settled run's stopped ephemeral sandbox. A persistent role's sandbox is
   * never deleted here. Idempotent: "already gone" (a 404 or 410 from the port) is success; any other failure throws.
   * `backstop` is the delete made WITHOUT a settle: it never deletes a run with no recorded session id. Such a run
   * is settled at $0 only if the provider shows no sandbox, and a backstop delete would forge exactly that proof.
   */
  async deleteSettledSandbox(run: ExecutionRun, opts: { backstop?: boolean } = {}): Promise<void> {
    if (isPersistentRole(run.role)) return;
    if (opts.backstop && (await this.readSandboxState(run)).sessionIds.length === 0) return;
    let handle: SandboxHandle;
    try {
      handle = { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
    } catch {
      // fx-swallow-ok: a run whose identity cannot name a sandbox has none to delete; that is an expected answer
      return;
    }
    try {
      await this.deps.sandboxPort.deleteSandbox(handle);
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }

  /** Whether the provider still has this run's sandbox; a doubt of any kind (a throw, an unnameable run) is "exists". */
  private async sandboxExists(run: ExecutionRun): Promise<boolean> {
    try {
      const sandboxName = sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr });
      return await this.deps.sandboxPort.sandboxExists({ runId: run.id, sandboxName });
    } catch (err) {
      reportError(err, { stage: "run.sandbox_exists" });
      return true;
    }
  }

  /**
   * COMPUTE-SETTLE CS-2a: commits the "a sandbox is being requested" marker BEFORE the request, so a run with no marker
   * provably never asked for one ($0, 'no_sandbox'). It then re-checks the run is still pending: a cancel that read no
   * marker (and settled $0) had already committed its status, so it is seen here and nothing is created.
   */
  private async markRequested(run: ExecutionRun, sandboxName: string): Promise<void> {
    // The sandbox name goes in the same write (first-wins): the gh-proxy finds the run by it, so it must be stored
    // before the sandbox exists to make a request.
    await this.markSandbox(run, { requested: true, sandboxName });
    // First stamp and the run's own limits, before any event: a run that never speaks must still have something to be compared against.
    await this.stampAlive(run, this.bookkeeping(run.id));
    const { rows } = await this.withAccount(run.accountId, (client) =>
      client.query(`SELECT 1 FROM agent_runs WHERE account_id = $1 AND id = $2 AND status = 'pending'`, [run.accountId, run.id]),
    );
    if (rows.length === 0) throw new DispatchAbortedError(run.id);
  }

  /** The run's sandbox figures re-read from the provider by its PERSISTED session ids, with the persisted counters. */
  private async measureRun(run: ExecutionRun, state: SandboxState): Promise<SandboxSessionFigures[]> {
    let usage: SandboxSessionUsage[] = [];
    if (state.sessionIds.length > 0) {
      try {
        const sandboxName = sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr });
        usage = await this.deps.sandboxPort.measure({ runId: run.id, sandboxName }, state.sessionIds);
      } catch (err) {
        // Unreadable now: the figures stay missing, so the deferred settle tries again and then takes a lower tier.
        reportError(err, { stage: "run.measure" });
      }
    }
    return figuresOf(state.sessionIds, usage, state.selfMeasured);
  }

  /** The persisted half of the run's sandbox bookkeeping (the in-memory `bk` is lost with the instance). */
  private async readSandboxState(run: ExecutionRun): Promise<SandboxState> {
    const { rows } = await this.withAccount(run.accountId, (client) =>
      client.query<{ requested: Date | null; stopped: Date | null; ids: string[]; own: PersistedCounters | null }>(
        `SELECT sandbox_requested_at AS requested, sandbox_stopped_at AS stopped, sandbox_session_ids AS ids,
                sandbox_self_measured AS own
           FROM agent_runs WHERE account_id = $1 AND id = $2`,
        [run.accountId, run.id],
      ),
    );
    const row = rows[0];
    return { requestedAt: row?.requested ?? null, stoppedAt: row?.stopped ?? null, sessionIds: row?.ids ?? [], selfMeasured: row?.own ?? null };
  }

  /** One first-wins write of the run's persisted sandbox bookkeeping (`agent_run_sandbox_mark`, runner login only). */
  private async markSandbox(
    run: ExecutionRun,
    mark: { requested?: boolean; sessionId?: string; stopped?: boolean; selfMeasured?: PersistedCounters; due?: boolean; sandboxName?: string },
  ): Promise<void> {
    await this.withAccount(run.accountId, (client) =>
      client.query("SELECT agent_run_sandbox_mark($1::uuid, $2::uuid, $3::boolean, $4::text, $5::boolean, $6::jsonb, $7::boolean, $8::text)", [
        run.accountId,
        run.id,
        mark.requested ?? false,
        mark.sessionId ?? null,
        mark.stopped ?? false,
        mark.selfMeasured ? JSON.stringify(mark.selfMeasured) : null,
        mark.due ?? null,
        mark.sandboxName ?? null,
      ]),
    );
  }

  /**
   * D#2 H09b2, C21 item 1 (PR #85 fix round follow-up, CWE-401/754): reads
   * `this.runs` -- it does NOT call `this.bookkeeping()`, which would
   * silently RE-CREATE an entry `cancel()` already pruned, with no
   * `hookToken` recorded, so a hook that fires after cancel found nothing
   * to resume (measured: 0 of 20 resumed with a 20 ms delay). Reading the
   * map directly instead means a MISSING entry is simply "nothing to do"
   * (dispatch never ran for this run on this instance, or the entry was
   * already pruned by THIS method after a prior resume), never a reason to
   * fabricate a fresh one.
   *
   * Pruning now happens HERE, once the hook has actually resumed, not in
   * `cancel()` -- see `cancel()`'s own comment for why: pruning eagerly
   * there is exactly what dropped a late-firing hook's `hookToken`.
   */
  private async finalizeAndResume(run: ExecutionRun, report: TerminalReport): Promise<void> {
    const bk = this.runs.get(run.id);
    if (!bk || bk.hookResumed || !bk.hookToken) return;
    bk.hookResumed = true;
    // P2: this process holds what finalize needs (the output recorder, the meter total, the measurement), so it finalizes
    // BEFORE it wakes anyone. A run already ended by a cancel is not finalized again. If finalize fails the hook is NOT
    // resumed (the run is still `running`, so waking the follower with a terminal status would be a lie): the follower's
    // watchdog ends it. Nothing escapes: this runs at the end of a floating chain, where a rejection would be an unhandled
    // one that can take down a function instance shared with other tenants' runs. The log line is a fixed code and the
    // run id; the error itself is dropped because its text can carry statement text or model output.
    try {
      if (this.deps.finalizeBeforeResume === false) {
        await this.deps.hooks.resume(bk.hookToken, { ...report, runId: run.id });
      } else {
        await this.untilRunning(run);
        const done = bk.cancelled ? undefined : await this.finalize(run, report);
        const cancelled = done === undefined && run.role === DEPLOY_VERIFIER_ROLE ? endedStatus(await this.runStatus(run)) : undefined;
        const status = done?.status ?? cancelled ?? report.status;
        // A hook carries a report's statuses only, so a cancelled verifier wakes its waiter as failed; the row, which the workflow reads, says `cancelled`.
        await this.deps.hooks.resume(bk.hookToken, { runId: run.id, status: status === "cancelled" ? "failed" : status });
      }
    } catch (err) {
      reportError(err, { stage: "run.finalize_resume" });
      console.warn(JSON.stringify({ event: "run.finalize_or_resume_failed", run_id: run.id }));
    }
    // Pruning does NOT happen here (a prior fix round's mistake this PR
    // reverts): `bk.started`/`bk.stoppedDirectly`/`bk.handle` must survive
    // a hook that resolves EARLY -- a zero-event fixture run, say -- for as
    // long as `cancel()` (via `startAgentRun`'s own final `pending ->
    // running` CAS-loser path, its own safety net for exactly this race)
    // might still be called on THIS SAME instance afterwards. Pruning
    // here, unconditionally, once made that later `cancel()` call
    // reconstruct an empty `bk` (`started: false`) and skip its own
    // direct-stop entirely -- the dispatched agent was then left running.
    // `cancel()` and `finalize()` below are the two places that actually
    // prune, once `bk.hookResumed` is already true by the time either
    // runs, matching that this class's ONE piece of not-yet-durable state
    // is safe to drop only once nothing will read it again.
  }

  /**
   * `dispatch` returns when the agent command exists, and `startAgentRun` writes `pending -> running` after that. An agent
   * that ends in the meantime (it fails at once) would be finalized against a run still `pending`, whose compare-and-set
   * from `running` then loses and leaves the run `running` for good. So a finish waits (bounded) until the run has left
   * `pending`; in the common case it already has and this is one read.
   */
  private async untilRunning(run: ExecutionRun): Promise<void> {
    for (let waited = 0; waited < PENDING_WAIT_MS && (await this.isRunStillPending(run.accountId, run.id)); waited += PENDING_POLL_MS) {
      await new Promise((resolve) => setTimeout(resolve, PENDING_POLL_MS));
    }
  }

  /** PR #85 fix round item 1: reads the run's own durable `agent_runs.status`
   * -- the CAS writer's column, not this instance's in-memory `bk` (a
   * fresh instance racing the same run must see the same answer). `true`
   * only for the exact value `dispatch` was called under; any other
   * status (a row that doesn't exist yet is defensively treated the same
   * as "not pending") means something else already moved this run away. */
  private async isRunStillPending(accountId: string, runId: string): Promise<boolean> {
    const { rows } = await this.withAccount(accountId, (client) =>
      client.query<{ status: string }>(`SELECT status FROM agent_runs WHERE account_id = $1 AND id = $2`, [
        accountId,
        runId,
      ]),
    );
    return rows[0]?.status === "pending";
  }

  /** PR #85 fix round 4, must-fix 1 (CWE-672/664): true only when THIS
   * run still owns whatever sandbox its name resolves to, i.e. it is
   * still safe for THIS run's `cancel()` to stop that sandbox directly.
   * Read fresh against the durable row every call, like
   * `isRunStillPending` above -- never `bk`, so a fresh instance racing
   * the same run sees the same answer a shared one does.
   *
   * Two checks:
   *
   * - The run's own durable status must not already be `succeeded` or
   *   `failed` -- the two terminal outcomes something OTHER than this
   *   very `cancel()` call could have already committed (a watchdog, a
   *   test harness, a future H09b2 writer). `cancelled` and `timed_out`
   *   are deliberately EXCLUDED: `cancelRun.ts`'s own status write (and
   *   `startAgentRun.ts`'s TTL/lost-race paths) commits one of THOSE to
   *   THIS SAME run's row, durably, immediately BEFORE calling
   *   `target.cancel` -- treating either as "someone else already
   *   finished it" would make every legitimate cancel of a still-live
   *   run refuse to stop its own sandbox.
   * - For a persistent role (the only role whose sandbox name is SHARED
   *   across runs -- sandboxNaming.ts), no OTHER `pending`/`running` run
   *   with the same role/account/repo/PR may have been created at or
   *   after this one -- that run, not this one, now owns the shared
   *   name. `run.repoId`/`run.pr` are read from the `ExecutionRun`
   *   itself, not re-queried: `dispatch` already required both (non-
   *   optional for a persistent role -- `sandboxNameFor` throws
   *   otherwise) before it could ever set `bk.started`, which is this
   *   check's own caller-side guard.
   */
  private async stillOwnsSandbox(run: ExecutionRun): Promise<boolean> {
    const statusRows = await this.withAccount(run.accountId, (client) =>
      client.query<{ status: string }>(`SELECT status FROM agent_runs WHERE account_id = $1 AND id = $2`, [
        run.accountId,
        run.id,
      ]),
    );
    const status = statusRows.rows[0]?.status;
    if (status === "succeeded" || status === "failed") {
      return false;
    }

    if (!isPersistentRole(run.role)) {
      return true;
    }

    return !(await this.hasNewerLiveSibling(run));
  }

  /**
   * Whether a cancel may stop the sandbox this run's NAME resolves to. A persistent name is shared. A run that has no session and never stamped a
   * request has no sandbox of its own (a handle proves nothing: `resume` holds one, a name only, before it asks for anything). A newer live run of the
   * name owns it, unless this run has a session and that one has not asked for a sandbox yet. Otherwise the stop goes ahead, so a sandbox this run
   * may have made is not left running.
   */
  private async mayStopByName(run: ExecutionRun, bk: RunBookkeeping): Promise<boolean> {
    if (!isPersistentRole(run.role)) return true;
    const state = await this.readSandboxState(run);
    const hasSession = bk.handle?.sessionId !== undefined || bk.sessionIds.length > 0 || state.sessionIds.length > 0;
    // Stamped before every create and wake (`markRequested`), which also refuses a run that has already ended: none yet means none will be.
    if (!hasSession && state.requestedAt === null) return false;
    if (!(await this.hasNewerLiveSibling(run))) return true;
    return hasSession && !(await this.hasNewerLiveSibling(run, "asked"));
  }

  /**
   * True when another `pending`/`running` run of this persistent role/account/repo/PR was created at or after `run`: that run, not
   * this one, owns the shared sandbox name. The one test `stillOwnsSandbox` and `stopStraySandbox` both use.
   * With "asked", only such a run that has stamped a sandbox request (or has a session) counts.
   */
  private async hasNewerLiveSibling(run: ExecutionRun, only?: "asked"): Promise<boolean> {
    const asked = only === "asked" ? "AND (sandbox_requested_at IS NOT NULL OR cardinality(sandbox_session_ids) > 0)" : "";
    const newerRows = await this.withAccount(run.accountId, (client) =>
      client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM agent_runs
           WHERE account_id = $1
             AND role = $2
             AND dispatch_repo_id = $3
             AND dispatch_pr_number = $4
             AND status IN ('pending', 'running')
             AND id <> $5
             AND created_at >= (SELECT created_at FROM agent_runs WHERE account_id = $1 AND id = $5)
             ${asked}
         ) AS exists`,
        [run.accountId, run.role, run.repoId, run.pr, run.id],
      ),
    );
    return newerRows.rows[0]?.exists === true;
  }

  /**
   * D#2 SANDBOX-REAPER (C81 criterion 7): stops a sandbox the provider still shows running although `run`, the newest run
   * that named it, has ended. Returns false (and stops nothing) when a newer live run of the same persistent role/account/repo/PR now
   * owns the name (the ownership test `cancel` and `endSandbox` use), true once the stop was asked for.
   * It is `cancel`'s direct-stop half only: it stops and records the stop, so a settle that is still owed can read the sandbox,
   * and it releases and settles nothing (any compute settle stays with `settleRunCompute`). The sandbox is deleted by a later pass.
   */
  async stopStraySandbox(run: ExecutionRun): Promise<boolean> {
    let handle: SandboxHandle;
    try {
      handle = { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
    } catch {
      // fx-swallow-ok: a run that cannot name a sandbox has none to stop; false tells the caller nothing was stopped
      return false;
    }
    if (await this.hasNewerLiveSibling(run)) return false;
    await this.stopAndMeasure(run, freshBookkeeping(), handle, true);
    return true;
  }

  async cancel(run: ExecutionRun): Promise<CancelResult> {
    await this.revokeVerify(run);
    const bk = this.bookkeeping(run.id);
    const payerAccountId = this.payerFor(run);

    // PR #85 fix round 3, must-fix 1 (CWE-367/362/672): mark a cancel
    // requested on THIS instance's bookkeeping FIRST -- before the
    // cached-result short-circuit below and before the reservation gate
    // further down. If THIS instance already called `startDetached` for
    // this run (`bk.started`), stop the sandbox directly right now,
    // rather than relying on the reservation-gated stop below, which a
    // competing writer that already committed between `dispatch`'s
    // second re-check and its own `startDetached` call may have emptied
    // by the time this reaches it. `dispatch` makes the mirror-image
    // check right after its own `startDetached` call, for a cancel that
    // reached this SAME instance first (e.g. the queue TTL's own
    // `cancel`, which always runs on the instance that called `dispatch`
    // -- see startAgentRun.ts). `directStop` is idempotent
    // (`bk.stoppedDirectly`), so a repeat `cancel()` call re-checking
    // this is harmless.
    //
    // PR #85 fix round 4, must-fix 1 (security re-review of a12153d;
    // CWE-672/664): `bk.started` alone is not enough. Nothing ever
    // cleared it (fixed below too -- see the pruning at the end of this
    // method and in `resumeHookOnce`), so it stayed true for the rest of
    // THIS instance's life once set, regardless of what happened to the
    // run afterwards. For a persistent role (the executor), the sandbox
    // NAME is shared by every run ever dispatched for the same account/
    // repo/PR (sandboxNaming.ts) -- so a finished run R1's `bk.started`
    // was still true when a routine, unprivileged action re-cancelled it
    // (a second click, a client retry, a cleanup sweep), and the direct
    // stop below went ahead and stopped R2, a NEWER run on the same PR
    // that now legitimately owns that name, while R2's own row still
    // said `running`. `stillOwnsSandbox` closes that: it is read fresh
    // against the durable row (never `bk`), so a fresh instance racing
    // the same run sees the same answer this one does.
    bk.cancelRequested = true;
    if (bk.started) {
      // D#2 H09b2, C21 item 3 (PR #85 final security review, informational
      // 1; CWE-755): fail SAFE, not fail open. Before this fix, an
      // ownership-query error (a transient DB error) threw straight out of
      // this `if`, so NO stop ever ran for this call -- the exact opposite
      // of what a cancel is for. Stop first, unconditionally, whenever the
      // ownership check cannot be answered; only skip the stop when the
      // check ANSWERS "no" (a newer sibling now legitimately owns the
      // shared name).
      let stillOwns: boolean;
      try {
        stillOwns = await this.stillOwnsSandbox(run);
      } catch (err) {
        await this.directStop(run, bk);
        throw err;
      }
      if (stillOwns) await this.directStop(run, bk);
    }

    if (bk.cancelled && bk.cachedCancelResult) {
      return bk.cachedCancelResult;
    }

    // Durable idempotency signal, NOT the in-memory `bk` above (a fresh
    // instance resolving the same run must behave the same): "has
    // anything admit() opened for this run still not been closed?" A
    // repeat call finds no open rows, so `stop` runs at most once
    // (contract test: "stops the work only once").
    const openRows = await this.withAccount(payerAccountId, (client) =>
      client.query<{ budget: Budget; usd_reserved: string }>(
        `SELECT budget, usd_reserved FROM spend_reservations
         WHERE account_id = $1 AND run_id = $2 AND state = 'open'`,
        [payerAccountId, run.id],
      ),
    );

    let modelDeferred = false;
    if (openRows.rows.length > 0) {
      // Sandbox name is a pure function of (role, runId, accountId,
      // repoId, pr) -- recomputing it means `cancel` never depends on
      // `dispatch` having run in THIS instance ("cancel before
      // dispatch", pass/fail 8). `SandboxPort.stop` is documented safe
      // on a never-created sandbox.
      //
      // PR #85 fix round 3, must-fix 1: skip this stop when the direct
      // one above already ran -- "stops exactly once" still holds. The
      // reservation release below still always runs regardless.
      //
      // PR #85 fix round item 4 (CWE-636/672): `run.repoId`/`run.pr` may
      // be missing (no persisted dispatch identity -- e.g. a pre-migration
      // executor row), in which case `sandboxNameFor` itself throws. Never
      // let that -- or `stop()` failing for any other reason -- block
      // releasing the reservations below: a run whose sandbox can't be
      // identified must still get its money back, not leak it forever
      // because `stop` never got a chance to run. Best-effort only.
      if (!bk.stoppedDirectly && (await this.mayStopByName(run, bk).catch(() => true))) {
        try {
          const handle: SandboxHandle =
            bk.handle ?? {
              runId: run.id,
              sandboxName: sandboxNameFor({
                role: run.role,
                runId: run.id,
                accountId: run.accountId,
                repoId: run.repoId,
                pr: run.pr,
              }),
            };
          await this.stopAndMeasure(run, bk, handle);
        } catch (err) {
          // best-effort -- see comment above.
          reportError(err, { stage: "run.cancel_stop" });
        }
      }
      // D#2 H09b2 fix round 1 (S-MUST 1): a cancelled/timed-out run (the
      // watchdog calls `cancel` directly, not `finalize`) may already have
      // metered real spend -- settle it instead of erasing it.
      //
      // Fix round 2: `openRows.rows` (read above, outside any lock) is
      // NOT passed through here -- `settleOpenRows` re-reads
      // fresh under the advisory lock itself now, so a concurrent
      // metered kill's own settle (same lock) is never raced past on a
      // stale snapshot. See that method's own comment.
      // A sliced run's meter is in its reader row's saved state; this instance's own memory has it only if it read a slice of this run. Whichever is more is booked.
      // `settleOpenRows` fences first and books the larger of the two, or books nothing when a live reader holds the run (that reader books its newer figure at its next save).
      const settled = await this.settleOpenRows(payerAccountId, run, bk.cumulativeModelUsd > 0 ? bk.cumulativeModelUsd : undefined, {
        deadlinePassed: false,
        measured: bk.measurement,
        neverCreated: bk.neverCreated,
      });
      modelDeferred = settled.modelDeferred;
    } else if (bk.stoppedDirectly) {
      await this.deleteIfEphemeral(run, bk); // no compute row is waiting for this sandbox's figures
    }

    const totals = await this.totalsFor(payerAccountId, run.id);
    bk.cancelled = true;
    // A cancel that left the model booking to a live reader is not complete: a repeat call (on any instance) must look again once that reader is gone.
    if (!modelDeferred) bk.cachedCancelResult = totals;

    // D#2 H09b2, C21 item 1 (PR #85 final security review, should-fix 2;
    // CWE-401/754): pruning here is now GATED on `!bk.hookToken ||
    // bk.hookResumed` -- never unconditional. Unconditional pruning (PR
    // #85 fix round 4's original shape) is exactly what dropped a hook
    // that fires AFTER cancel: a fresh, empty `bk` has no `hookToken` for
    // `resumeHookOnce` to resume. `bk.hookToken` unset means dispatch
    // never ran on this instance for this run -- nothing pending to
    // protect. `bk.hookResumed` true means the hook already fired (an
    // EARLY-resolving run, before this `cancel()` call reached it) and
    // `resumeHookOnce` deliberately left pruning to this method (see its
    // own comment) -- also nothing left to protect. When NEITHER holds
    // (dispatch ran here, and the hook has not resumed yet), this method
    // must NOT prune: `startAgentRun`'s own final `pending -> running`
    // CAS-loser path calls `cancel()` again, on this SAME instance, right
    // after `dispatch` returns -- exactly the race
    // `cancelRaceAfterSecondRecheck.pg.test.ts` drives -- and that second
    // call needs `bk.started`/`bk.handle` to still be here.
    if ((!bk.hookToken || bk.hookResumed) && this.runs.get(run.id) === bk) {
      this.runs.delete(run.id);
    }
    return totals;
  }

  /** PR #85 fix round 3, must-fix 1 (CWE-367/362/672): stops the sandbox
   * THIS instance started, directly by its known handle -- never by
   * recomputing the name and going through the reservation table, which
   * a competing writer may have already emptied by the time this runs
   * (see `cancel`'s and `dispatch`'s own comments for the two places
   * that call this). Idempotent per run via `bk.stoppedDirectly`: both
   * call sites can reach this for the same run, and it must actually
   * stop at most once either way. CS-1: it also measures, and no longer deletes
   * (`deleteIfEphemeral` does, after the measure). `bk.handle` is always set by this point:
   * `bk.started` (this method's only caller-side guard) is only ever
   * true after `dispatch` already set `bk.handle` earlier in the same
   * call. */
  private async directStop(run: ExecutionRun, bk: RunBookkeeping): Promise<void> {
    void run;
    if (bk.stoppedDirectly || !bk.handle) return;
    bk.stoppedDirectly = true;
    await this.stopAndMeasure(run, bk, bk.handle, true);
  }

  /**
   * D#2 COMPUTE-SETTLE CS-1/CS-2a: remembers a session this run launched, and when it began. The id is PERSISTED
   * first (the settle prices exactly the persisted ids, on any instance) and fails closed: a session nobody
   * recorded would be a hole in the run's measured cost.
   */
  private async recordSession(run: ExecutionRun, bk: RunBookkeeping, sessionId: string): Promise<void> {
    if (bk.sessionIds.includes(sessionId)) return;
    const write = this.markSandbox(run, { sessionId });
    bk.sessionWrites.push(write.catch(() => undefined));
    await write;
    if (bk.sessionIds.includes(sessionId)) return;
    bk.sessionIds.push(sessionId);
    bk.sessionStartedMs.set(sessionId, Date.now());
  }

  /**
   * CS-1: stops the sandbox, then measures exactly this run's sessions onto `bk.measurement`.
   * CS-1b: the VM's own counters are read first (bounded, never throws) to fill figures the provider
   * may not report. CS-2a: the session ids, the stop time and the counters come from / go to `agent_runs`, so a
   * fresh instance measures the same run, and a stop already recorded (by any instance) is not repeated unless forced.
   * None of it can fail or block the stop.
   */
  private async stopAndMeasure(run: ExecutionRun, bk: RunBookkeeping, handle: SandboxHandle, force = false): Promise<void> {
    const port = this.deps.sandboxPort;
    await Promise.all(bk.sessionWrites);
    const state = await this.readSandboxState(run).catch((): SandboxState => ({ requestedAt: null, stoppedAt: null, sessionIds: [], selfMeasured: null }));
    const ids = [...new Set([...state.sessionIds, ...bk.sessionIds])];
    let own: PersistedCounters | undefined;
    // `force` (the direct stop of an agent THIS instance started) stops again even when a cancel already recorded a stop.
    if (state.stoppedAt === null || force) {
      const counters = ids.length > 0 ? await port.readCounters(handle).catch(() => undefined) : undefined;
      // The stop is recorded BEFORE the provider stop: the lost-run check treats a sandbox this runner stopped as the
      // run's own finalize at work, so it must be able to see that the stop is ours the moment the provider reports it
      // stopped (otherwise it could settle a normally finishing run as lost). If the process dies between this write and
      // the stop, the sandbox runs on to its own timeout, which is bounded.
      if (state.requestedAt !== null) await this.markSandbox(run, { stopped: true }).catch(() => reportError(new Error("stop mark failed"), { stage: "run.stop_mark" }));
      try {
        await port.stop(handle);
      } catch (err) {
        // best-effort -- matches the reservation-gated stop's own handling.
        reportError(err, { stage: "run.stop" });
      }
      const last = ids[ids.length - 1];
      const started = last === undefined ? undefined : bk.sessionStartedMs.get(last);
      // Only the last session ended now; an earlier one's end time is unknown.
      own = {
        ...(counters && { sessionId: counters.sessionId, cpuMs: counters.cpuMs, txBytes: counters.txBytes, uptimeMs: counters.uptimeMs }),
        ...(started !== undefined && { ownDurationMs: Math.max(Date.now() - started, 0) }),
      };
      if (state.requestedAt !== null && Object.keys(own).length > 0) {
        await this.markSandbox(run, { selfMeasured: own }).catch(() => reportError(new Error("self-measured mark failed"), { stage: "run.stop_mark" }));
      }
    }
    const usage = ids.length > 0 ? await port.measure(handle, ids).catch(() => []) : [];
    bk.measurement = figuresOf(ids, usage, state.selfMeasured ?? own);
  }

  /**
   * CS-1 / CS-2a: deletes a non-persistent role's sandbox, once, and only AFTER its compute is settled (or nothing
   * waits on it): the deferred re-read needs the stopped sandbox to still be there to measure it. `derive` names the
   * sandbox from the run's identity when this instance never held a handle (a settle on a fresh instance).
   */
  private async deleteIfEphemeral(run: ExecutionRun, bk?: RunBookkeeping, derive = false): Promise<void> {
    if (isPersistentRole(run.role) || bk?.deleted) return;
    let handle = bk?.handle;
    if (!handle && derive) {
      try {
        handle = { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
      } catch {
        // fx-swallow-ok: a run whose identity cannot name a sandbox has none to delete; that is an expected answer
        return;
      }
    }
    if (!handle) return; // this instance never made one, and `derive` was not asked for
    if (bk) bk.deleted = true;
    await this.deps.sandboxPort.deleteSandbox(handle).catch(() => {});
  }

  /** CS-1: the end of a normal run: stop and measure (persistent roles keep their snapshot; the others are deleted once settled). Returns what was measured. */
  private async endSandbox(run: ExecutionRun): Promise<SandboxSessionFigures[] | undefined> {
    const bk = this.runs.get(run.id) ?? freshBookkeeping();
    let handle = bk.handle;
    if (!handle) {
      try {
        handle = { runId: run.id, sandboxName: sandboxNameFor({ role: run.role, runId: run.id, accountId: run.accountId, repoId: run.repoId, pr: run.pr }) };
      } catch {
        // fx-swallow-ok: a run whose identity cannot name a sandbox has none to delete; that is an expected answer
        return undefined;
      }
    }
    if (!bk.stoppedDirectly) {
      bk.stoppedDirectly = true;
      // A persistent role's sandbox name is shared by every run on the PR, and a durable finalize can be
      // replayed after a newer run took the name over: apply `cancel`'s ownership test before stopping.
      // If the check itself throws, stop anyway (fail safe, as `cancel` does).
      const owns = isPersistentRole(run.role) ? await this.stillOwnsSandbox(run).catch(() => true) : true;
      if (owns) {
        // The builder's own lint and typecheck: a line on the run, read before the stop, and only from a sandbox that is still this run's. Nothing decides by it.
        if (run.role === "executor") await this.recordOwnCheck(run, handle);
        await this.stopAndMeasure(run, bk, handle);
      }
    }
    return bk.measurement;
  }

  /** Recomputed fresh every call (never accumulated in memory), so a
   * repeat `cancel()` -- from any instance -- returns the identical body.
   * `settled_usd` is always 0 in H09b1: nothing here ever calls
   * `settle()` (mid-run metering is H09b2's). */
  private async totalsFor(accountId: string, runId: string): Promise<CancelResult> {
    const settled = await this.withAccount(accountId, (client) =>
      client.query<{ sum: string }>(
        `SELECT COALESCE(SUM(usd), 0)::text AS sum FROM ledger WHERE account_id = $1 AND run_id = $2`,
        [accountId, runId],
      ),
    );
    const released = await this.withAccount(accountId, (client) =>
      client.query<{ sum: string }>(
        `SELECT COALESCE(SUM(usd_reserved), 0)::text AS sum FROM spend_reservations
         WHERE account_id = $1 AND run_id = $2 AND state = 'released'`,
        [accountId, runId],
      ),
    );
    return { settled_usd: Number(settled.rows[0]!.sum), released_usd: Number(released.rows[0]!.sum) };
  }

  /** A small local `withTenant`-alike, so `cancel`'s own bookkeeping
   * queries don't add a `@fx/core` dependency for a two-line helper
   * (`packages/spend/src/pg.ts` sets the same precedent). `BEGIN`/`COMMIT`
   * matter: `set_config(..., true)` ("local") is scoped to the CURRENT
   * transaction, and `pool.connect()`'s client is autocommit outside an
   * explicit one -- without this, `app.account_id` would be gone again
   * before the very next query on the same client ever saw it. */
  private async withAccount<T>(accountId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.deps.pool.connect();
    try {
      await client.query("BEGIN");
      await markVerifyTransaction(client);
      await client.query("SELECT set_config($1, $2, true)", ["app.account_id", accountId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      await client.query("RESET app.account_id").catch(() => {});
      client.release();
    }
  }
}

/** What the runner persists about the in-VM counters (and its own stop-to-start time) when it stops a sandbox. */
interface PersistedCounters {
  sessionId?: string;
  cpuMs?: number;
  txBytes?: number;
  uptimeMs?: number;
  ownDurationMs?: number;
}

/** The persisted half of a run's sandbox bookkeeping (agent_runs, 0689). */
interface SandboxState {
  requestedAt: Date | null;
  stoppedAt: Date | null;
  sessionIds: string[];
  selfMeasured: PersistedCounters | null;
}

/** The per-session figures the cost tiers price: the provider's usage, with the counters and own wall time attached. */
/** D#6 C44-6b: a failed dependency install is told to the operator (a closed stage name; the capped tail stays in the port). The run goes on: the agent was told too. */
function onInstallOf(): (r: { outcome: "installed" | "skipped" | "failed"; exitCode?: number | null; tail?: string }) => void {
  return (r) => {
    if (r.outcome !== "failed") return;
    reportError(new Error("deps_install_failed"), { stage: "run.deps_install" });
  };
}

function figuresOf(ids: readonly string[], usage: readonly SandboxSessionUsage[], own: PersistedCounters | null | undefined): SandboxSessionFigures[] {
  const last = ids[ids.length - 1];
  return ids.map((id): SandboxSessionFigures => ({
    ...(usage.find((u) => u.sessionId === id) ?? { sessionId: id }),
    ...(own?.sessionId === id && own.cpuMs !== undefined && own.txBytes !== undefined && { selfMeasured: { cpuMs: own.cpuMs, txBytes: own.txBytes, uptimeMs: own.uptimeMs } }),
    ...(id === last && own?.ownDurationMs !== undefined && { ownDurationMs: own.ownDurationMs }),
  }));
}

/** A port error that means "already gone" (a 404 or 410): deleting what is not there is done. */
function isGone(err: unknown): boolean {
  const status = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
  return status === 404 || status === 410;
}

/** The per-run cap the meter kills at, and the one the CLI's `--max-budget-usd` gets. */
/**
 * The model ledger entry for a run's metered figure. An operator-subscription run is not billed per
 * token: it is recorded under its own source at $0, so it never counts against the account's monthly
 * budget. The metered USD still drives the per-run cap while the run is live (meterModelUnderLock).
 */
function modelLedgerEntry(operator: boolean, meteredUsd: number): SettleEntry {
  return operator
    ? { budget: "model", actualUsd: 0, source: "operator_subscription" }
    : { budget: "model", actualUsd: meteredUsd, source: "customer_gateway" };
}

function perSpawnCapUsd(run: ExecutionRun): number {
  return run.spend.perSpawnCapUsd ?? run.capUsd;
}

/** The abort reason for a rejected `hookFired`: what `onEvent` recorded, else
 * the port's own limit (`RunLimitError`), else none (a plain failure). */
function abortOf(bk: RunBookkeeping, err: unknown): RunAbortReason | undefined {
  if (bk.abort === undefined && err instanceof RunLimitError) bk.abort = { kind: "limit", limit: err.limit, reportedUsd: err.reportedUsd };
  return bk.abort;
}

function isSelectableBackend(name: string | undefined): boolean {
  try {
    BACKENDS.select(name);
    return true;
  } catch {
    // fx-swallow-ok: the answer is the boolean; the error carries no data (fixed text) and the caller refuses the run with a fixed reason
    return false;
  }
}

/** D#221 R1b, for the paths that skip `admit` (dispatch, resume): fail closed. */
function assertSelectableBackend(name: string | undefined): void {
  if (!isSelectableBackend(name)) throw new Error("SandboxTarget: the run's backend is not selectable");
}

function isKnownModelId(model: string): model is ModelId {
  return isClaudeModelId(model);
}

/** MP-MODEL for the paths that skip `admit` (a resume): fail closed. */
function assertMeterableModel(model: string): void {
  if (!isKnownModelId(model)) throw new Error("SandboxTarget: model is not in the price table, so it cannot be metered");
}

const ZERO_TOKENS: TokenTotals = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };

function addTotals(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  };
}

/** What one model costs for a unit of everything: only used to say which is dearer. */
const rankUsd = (id: ModelId): number =>
  computeModelUsd(id, { inputTokens: 1e6, outputTokens: 1e6, cacheWriteTokens: 1e6, cacheReadTokens: 1e6 });
/** Read on first use, not at import: the price table comes from the plan data, which may be unavailable. */
function mostExpensiveModelId(): ModelId {
  return claudeModelIds().reduce((a, b) => (rankUsd(b) > rankUsd(a) ? b : a));
}

/**
 * W2 (C56 point 2): the model a message is priced at, the dearer of the run's
 * and the one it claims. A claim that maps to no priced model is priced at the
 * dearest one and flagged, so a forged model name can only raise a figure.
 */
function pricedModel(runModel: ModelId, claimed: string | undefined): { model: ModelId; unknown: boolean } {
  if (claimed === undefined) return { model: runModel, unknown: false };
  const id = modelIdForCliName(claimed);
  if (id === undefined) return { model: mostExpensiveModelId(), unknown: true };
  // A CLI name with no price row is priced like any other name this system cannot price: at the dearest rate, never at nothing.
  if (!isKnownModelId(id)) return { model: mostExpensiveModelId(), unknown: true };
  return { model: rankUsd(id) > rankUsd(runModel) ? id : runModel, unknown: false };
}

/**
 * L (C59 §3): the price of one maximal message on the dearest priced model.
 * The meter lets one line raise the total by at most this, and a reported
 * cost may exceed the metered one by at most this, so a run settles at most
 * `perSpawnCapUsd + 2 * maxLineUsd()` of model spend.
 */
export function maxLineUsd(): number {
  const dearest = mostExpensiveModelId();
  return Math.max(
    ...(["inputTokens", "cacheWriteTokens", "cacheReadTokens"] as const).map((f) =>
      computeModelUsd(dearest, { ...ZERO_TOKENS, [f]: MAX_LINE_INPUT_SIDE_TOKENS, outputTokens: MAX_LINE_OUTPUT_TOKENS }),
    ),
  );
}

/** The run's metering state as the terminal report needs it. */
interface MeterSnapshot {
  tokens: TokenTotals;
  flags: Iterable<string>;
  extensionsUsed?: number;
  modelCalls?: number;
}
const snapshotOf = (bk: RunBookkeeping): MeterSnapshot => ({ tokens: bk.meteredTokens, flags: bk.meterFlags, extensionsUsed: bk.extensionsUsed, modelCalls: bk.meteredModelCalls });
const extensionsOf = (snap: MeterSnapshot): { extensionsUsed?: number } => (snap.extensionsUsed ? { extensionsUsed: snap.extensionsUsed } : {});

/**
 * C44 EV-SETTLE + C59 §3 (10e): a run settles max(metered, min(the final
 * valid `total_cost_usd`, metered + L), 0). A reported figure below the
 * metered total (or none) never lowers it, and one above it (a forged
 * result line) raises it by at most one maximal message. `undefined` means
 * nothing was metered or reported, which must still take `finalize`'s
 * release path.
 */
function settledUsd(meteredUsd: number, reportedUsd: number | undefined): number | undefined {
  if (reportedUsd === undefined && !(meteredUsd > 0)) return undefined;
  return Math.max(meteredUsd, Math.min(reportedUsd ?? 0, meteredUsd + maxLineUsd()), 0);
}

/** C46 MP-PLAUS: the `metering` block; H14c-3 persists it. */
function meteringOf(meteredUsd: number, reportedUsd: number | undefined, snap: MeterSnapshot, limit?: RunLimit): NonNullable<TerminalReport["metering"]> {
  const flags = new Set(snap.flags);
  if (reportedUsd !== undefined && reportedUsd > meteredUsd + maxLineUsd()) flags.add("reported_above_metered");
  if (reportedUsd !== undefined && reportedUsd < 0.95 * meteredUsd) flags.add("reported_below_metered");
  if (limit?.kind === "silence") flags.add("metering_silent");
  if (limit?.kind === "model_calls") flags.add("model_call_cap");
  return { meteredUsd, reportedUsd: reportedUsd ?? null, flags: [...flags].sort(), ...(snap.modelCalls !== undefined && { modelCalls: snap.modelCalls }) };
}

/** W3: the report's token counts are the METERED figures, never the VM's last result. */
/**
 * What a run's sandbox clones: a reviewer's checkout is then put on the run's head by the platform (a clone already pinned to a commit stays as it is).
 * This is the one place every sandbox review passes, however it was started. A review with no base branch is still asked for as a review: the checkout
 * refuses it (`review_diff_unavailable`), so no reviewer ever starts without its change. A review with no head commit is refused the same way: it
 * would otherwise run on the default branch.
 */
function cloneFor(run: ExecutionRun, repo: NonNullable<ExecutionRun["cloneRepo"]>): CloneTarget {
  const { reviewBase, ...rest } = repo;
  if (!REVIEWER_ROLES.includes(run.role) || repo.sha !== undefined) return rest;
  return { ...rest, reviewAt: run.headSha ?? "", reviewBase: run.headSha ? (reviewBase ?? "") : "" };
}

function meteredTokenCounts(t: TokenTotals): { tokensIn?: number; tokensOut?: number } {
  return t.inputTokens + t.outputTokens + t.cacheWriteTokens + t.cacheReadTokens > 0 ? { tokensIn: t.inputTokens, tokensOut: t.outputTokens } : {};
}

export function buildTerminalReport(
  lastEvent: NormalizedEvent | undefined,
  sessionId?: string,
  meteredUsd = 0,
  snap: MeterSnapshot = { tokens: ZERO_TOKENS, flags: [], modelCalls: 0 },
): TerminalReport {
  const usd = settledUsd(meteredUsd, lastEvent?.costUsd);
  const common = { usd, sessionId, ...meteredTokenCounts(snap.tokens), ...extensionsOf(snap), metering: meteringOf(meteredUsd, lastEvent?.costUsd, snap) };
  if (!lastEvent || lastEvent.type === "error" || lastEvent.isError) {
    return { status: "failed", envelope: lastEvent?.agentOutput ?? null, ...common };
  }
  // W-3: a final envelope `{ verdict: "checkpoint", summary: <string> }` ends the
  // run as `timed_out`. It can only end a run: nothing here reads it as an
  // instruction. The stored envelope carries the verdict, and a reviewer's note of what it found, what is open and what it checked (bounded text, data for its second run).
  const out = lastEvent.agentOutput;
  if (out?.verdict === "checkpoint" && typeof out.summary === "string") {
    const note = readReviewNote(out);
    return { status: "timed_out", envelope: { verdict: "checkpoint", ...(note ? { note } : {}) }, agentCheckpoint: { summary: out.summary }, ...common };
  }
  // A run that ends cleanly with no AGENT_OUTPUT produced nothing a step can read. It is a failure with a fixed code (the item stays retryable), never a success on an empty result.
  if (out === undefined || out === null || typeof out !== "object") {
    return { status: "failed", failureReason: lastEvent.noReportBlock === true ? "report_block_missing" : "empty_agent_output", envelope: null, ...common };
  }
  return { status: "succeeded", envelope: lastEvent.agentOutput ?? null, ...common };
}

/**
 * D#2 H09b2 (H09.5/H09.8): builds the `TerminalReport` for a REJECTED
 * `hookFired` -- `onEvent` threw a `RunAbortSignal` (recorded on `bk.abort`
 * before the throw, since a rejected promise carries no structured payload
 * of its own past that point), or something else failed for an unrelated
 * reason (`bk.abort` is `undefined`, and this reports a bare `"failed"`,
 * matching H09a's pre-H09b2 behavior for an unclassified rejection).
 *
 * Fix round 1 (S-MUST 1): `meteredModelUsd` is `bk.cumulativeModelUsd` at
 * abort time -- carried into every branch's `usd`, not just `spend_kill`,
 * since `model_key_broken`/unclassified can follow already-metered usage
 * too. Only attached when positive: 0 means never metered, which must
 * still take `finalize`'s release() path, not settle a $0 ledger row.
 */
function buildAbortTerminalReport(
  reason: RunAbortReason | undefined,
  sessionId: string | undefined,
  meteredModelUsd: number,
  snap: MeterSnapshot,
): TerminalReport {
  const usd = meteredModelUsd > 0 ? meteredModelUsd : undefined;
  const common = { sessionId, ...meteredTokenCounts(snap.tokens), ...extensionsOf(snap) };
  const metering = (reported?: number, limit?: RunLimit) => meteringOf(meteredModelUsd, reported, snap, limit);
  if (!reason) {
    return { status: "failed", usd, ...common, metering: metering() };
  }
  if (reason.kind === "spend_kill") {
    return { status: "killed_spend", usd, ...common, metering: metering(), abortReason: reason.cause, ...(reason.limit ? { limit: reason.limit } : {}) };
  }
  if (reason.kind === "limit") {
    return { status: "timed_out", usd: settledUsd(meteredModelUsd, reason.reportedUsd), ...common, metering: metering(reason.reportedUsd, reason.limit), limit: reason.limit };
  }
  if (reason.kind === "implausible") {
    return { status: "failed", failureReason: "sandbox_error", usd, ...common, metering: metering() };
  }
  // D#483 S5-k2: an out-of-credit answer is its own reason, never the generic key failure.
  if (reason.code === "credits_exhausted") {
    return { status: "failed", failureReason: "model_credits_exhausted", modelFailureCode: reason.code, usd, ...common, metering: metering() };
  }
  return { status: "failed", failureReason: "model_key_broken", modelFailureCode: reason.code, usd, ...common, metering: metering() };
}

/** 401/403 only -- `ConnectionStatusPort.markBroken`'s own type
 * (`BrokenConnectionCode`) excludes 402, and `finalize` must never call it
 * for a `TerminalReport` that didn't carry a code at all (e.g. a
 * `failureReason: "model_key_broken"` written for some other reason). */
function brokenConnectionCodeFor(report: TerminalReport): BrokenConnectionCode | undefined {
  return report.modelFailureCode === 401 || report.modelFailureCode === 403 ? report.modelFailureCode : undefined;
}

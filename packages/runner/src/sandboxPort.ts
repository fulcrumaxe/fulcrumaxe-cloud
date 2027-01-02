import type { CloneTarget } from "./repoClone.js";
import type { AgentHandle, NormalizedEvent, Role, StartOptions } from "./types.js";
import type { NetworkPolicyRule } from "./networkPolicy.js";
import type { DepsCause } from "@fx/core/src/runActions/depsCause.js";
import type { TreeChanges } from "@fx/core/src/work-items/treeCheck.js";
import type { SandboxRetentionPolicy } from "./sandboxNaming.js";
import type { ExtensionPolicy } from "./runLimitDecision.js";
import type { GuardSnapshot, RunLimits } from "./meteringGuard.js";
import type { PortReaderState, SideEffects } from "./readerState.js";
import { SANDBOX_PINNED_VCPUS } from "@fx/spend";
import type { SandboxVerifySpec } from "./sandboxVerify.js";
import type { VerifyAnswerRead } from "./sandboxAnswer.js";
import type { ContextLedgerMeasure, ContextSpill } from "@fulcrumaxe/runner-protocol";

/**
 * H09a's sandbox lifecycle port. H04 (`@fx/runtime`) owns starting an
 * agent process (local/production/fake `AgentRuntime`); this port owns
 * the layer around it that H04 explicitly leaves to H09 -- see
 * `packages/runtime/src/production/index.ts`'s file header: "H04 owns the
 * construction/start-time refusal rules... H09 owns wiring these to a
 * real `@vercel/sandbox`." Concretely: sandbox creation with an explicit
 * timeout, the "start detached, wait on a hook raced against a watchdog"
 * shape from the Consensus Summary ("24 h sandbox sessions and an 800 s
 * step ceiling mean no step blocks on an agent: start the agent detached
 * and wait on a hook raced against a watchdog"), snapshot retention, and
 * deletion.
 *
 * No production implementation ships in this PR -- only the interface and
 * `fakeSandbox.ts`'s test double. Wiring a real `@vercel/sandbox`
 * implementation, and the orchestration that actually calls
 * `startDetached`/races it against a watchdog (`startAgentRun`), is H09b.
 */
export interface SandboxHandle extends AgentHandle {
  sandboxName: string;
  /** D#2 COMPUTE-SETTLE CS-1: the session (VM) `createSandbox` created, when the port knows it. */
  sessionId?: string;
}

/** D#2 COMPUTE-SETTLE CS-1: one session's usage as reported; any field but the id can be missing. MB, ms, bytes. */
export interface SandboxSessionUsage {
  sessionId: string;
  memoryMb?: number;
  region?: string;
  durationMs?: number;
  activeCpuMs?: number;
  egressBytes?: number;
}

/** The vCPUs every sandbox is created with (pinned, not an SDK default). */
export const SANDBOX_VCPUS = SANDBOX_PINNED_VCPUS;
/** D#598 P1f-5a: a `pp-` publish sandbox is created with exactly this many vCPUs (C4 acceptance 26); no other sandbox may ask for it. */
export const PLANE_PUBLISH_VCPUS = 1;

/**
 * D#2 H14c-3-2d-2 (R-MAX): the longest sandbox Vercel allows on the plan this deployment runs
 * (Pro, confirmed by the owner 2026-09-30): 24 hours. Source: https://vercel.com/docs/vercel-sandbox
 * (the installed @vercel/sandbox README says the same: 24 h for Pro/Enterprise, 45 min for Hobby, which
 * would refuse a default run, see docs/ops/pipeline-worker.md).
 */
export const SANDBOX_MAX_TIMEOUT_MS = 24 * 60 * 60_000;

/** How long a run's sandbox outlives the longest the run can go, so the runner's own clock always fires first. */
export const SANDBOX_TIMEOUT_MARGIN_MS = 10 * 60_000;

/** The VM's own counters, read inside the sandbox just before it is stopped (CS-1b); `sessionId` is the session they were read in. */
export interface SandboxCounters {
  sessionId: string;
  /** CPU time used since boot, across vCPUs. */
  cpuMs: number;
  /** Bytes sent on every interface but loopback since boot. */
  txBytes: number;
  uptimeMs: number;
}

export interface CreateSandboxOptions {
  sandboxName: string;
  retention: SandboxRetentionPolicy;
  /** Milliseconds. Spec: "2 h default" -- the default lives with the
   * caller (H09b), not here; this port just carries whatever value it's
   * given. */
  timeoutMs: number;
  /** D#2 H14c-3-2d-2 (R-CT): the limits of the run this sandbox is for. The port refuses a sandbox
   * whose `timeoutMs` is not at least this run's `maxRunMs` plus `SANDBOX_TIMEOUT_MARGIN_MS`; absent, the port's defaults are checked. */
  limits?: Partial<RunLimits>;
  /** D#598 P1f-5a: set (to `PLANE_PUBLISH_VCPUS`) for a `pp-` sandbox and nowhere else; absent = `SANDBOX_VCPUS`. */
  vcpus?: number;
  /**
   * The egress policy the sandbox is CREATED with (the first phase's, when a later phase narrows it). A sandbox is never allow-all,
   * not even for the moment between its creation and a policy update. Optional in the type only so test doubles that ignore egress
   * keep compiling; the Vercel port refuses a create without it (`SandboxPolicyRequiredError`) before calling the SDK.
   */
  networkPolicy?: NetworkPolicyRule[];
}

/**
 * D#2 RLR-3b (run-log reader design, B2/B4 and the RLR-0c conditions): what the reader flags on a run. All are meter flags; none is an error code.
 * - `record_mismatch`: the recorder's echo and its file differ (a record, the count, the trailer), or the trailer's exit code differs from `wait()`'s.
 * - `record_trailer_missing`: the command ended with no trailer (the recorder was killed), so the end is not clean.
 * - `record_file_tampered`: the file was changed under the reader (shorter than the offset, a rewritten head, a trailer while the command still runs, a wrong run id).
 * - `reader_unavailable`: three reads in a row failed while the command ran, or the exit replay could not be read.
 * - `log_oversize`: the record file passed its size ceiling.
 * - `record_launch_refused`: the recorder never wrote a header or a trailer (the echo is empty): the command did not start recording.
 */
export type ReaderFlag = "record_mismatch" | "record_trailer_missing" | "record_file_tampered" | "reader_unavailable" | "log_oversize" | "record_launch_refused";

/** Which check raised `record_file_tampered` or `record_mismatch`: closed words that name the reader's own test, never anything from the file. */
export type ReaderCause = "file_truncated" | "read_over_cap" | "record_over_cap" | "run_id" | "record_head" | "trailer_unconfirmed" | "prefix_changed" | "trailer_exit" | "echo_differs" | "echo_hidden";

export interface StartDetachedOptions extends Omit<StartOptions, "onEvent" | "sandboxSpec"> {
  role: Role;
  /**
   * D#6 P4a: required for the deploy verifier, which the port refuses without it, and refused for every other role. Such a run takes no clone, no dependency
   * install, no context spill and no resume. A run read in slices must pass it again on every slice.
   */
  verify?: SandboxVerifySpec;
  /** D#2 COMPUTE-SETTLE CS-1: awaited with the id of the session the command runs in, before the command starts. */
  onSession?: (sessionId: string) => void | Promise<void>;
  /**
   * D#2 PREVIEW-RUNNER-EVENTS: called once the sandbox is ready for the agent (locked down, prompt and settings written),
   * just before the agent command starts. Best effort: a rejection is swallowed and never fails the launch.
   */
  onStage?: (stage: "sandbox_ready" | "cloned" | "deps_installed" | "deps_none" | "deps_install_failed" | "deps_install_unknown" | "deps_server_down" | DepsCause, host?: string) => void | Promise<void>;
  /**
   * D#6 C44-6b: builds the install-phase firewall rules. Called only when the workspace has a lockfile whose install is due,
   * so a run without one never builds (or applies) an install policy. When present and a `workdir` is set, the port runs the
   * dependency install after the clone and before the agent command, under these rules, and puts `networkPolicy` back before
   * the agent can exist. A failed install is not a failed launch: the agent is told with a fixed line (`deps_install_failed`).
   */
  installPolicy?: () => Promise<NetworkPolicyRule[]>;
  /** D#6 C44-6b: the install's outcome and, for a failure, the exit code (null when killed at the time limit) plus a redacted, capped tail of its output. For operator logs only. */
  onInstall?: (result: { outcome: "installed" | "skipped" | "failed"; exitCode?: number | null; tail?: string }) => void;
  /**
   * D#2 PREVIEW-RUNNER-EVENTS: clone this GitHub repository (shallow, default branch) into `workdir` before the agent
   * starts, through the GitHub proxy forward rule. A failed clone fails the launch with a `CloneError`. Ignored on resume.
   * With `sha` (D#483 S4-b2a), that commit is fetched and checked out instead, and HEAD must equal it (repoClone.ts).
   */
  clone?: CloneTarget;
  networkPolicy: NetworkPolicyRule[];
  /**
   * D#221 R1a: which agent backend runs this start or resume, by registered name. Absent = "claude-code". A name that
   * is not registered (with the hostile-config contract) is refused before anything starts.
   */
  backend?: string;
  env: Record<string, string>;
  /** D#2 H14c-5c-2a (X-1): the per-run in-run extension policy. Absent = a limit ends the run. */
  extension?: ExtensionPolicy;
  /** D#221 OM-1: called once when this command's stream ends, however it ends, with the run guard's count of distinct
   * assistant message ids for this command. The runner's own number; the caller adds it to the run's total. */
  onModelCalls?: (count: number) => void;
  /**
   * D#2 RLR-3b: called when the run-log reader meets something it must not trust (see `ReaderFlag`). The caller adds the flag to the run's
   * meter flags, which settle with the run. Called at most once per flag; it must not throw (a throw is reported, never ends the run).
   */
  onReaderFlag?: (flag: ReaderFlag, cause?: ReaderCause) => void;
  /** D#600 CX-1a: called once when this command's stream ends, with what the stream said about the run's context (turn sizes,
   * cache tokens, tool output bytes, compactions). Integers only; the caller merges the measures of a run's commands. Best effort. */
  onContextLedger?: (measure: ContextLedgerMeasure) => void;
  /**
   * D#600 CX-9b: called after a main-thread turn changed the context's size, with the latest turn's context in tokens and the model's window (undefined: the model has none).
   * The caller stores it for the run page and the item card while the run goes on. Best effort: it must not throw.
   */
  onContextFigure?: (lastContextTokens: number, windowTokens: number | undefined) => void;
  /**
   * D#600 CX-4a: files holding text the prompt cut, written to `/fx/context/<code>.md` (outside the checkout) before the agent starts, with the uncut prompt
   * the port sends instead if a file cannot be written. `onSpill` is called once with whether they were written, so the caller records the sections of the
   * prompt that went out.
   */
  spill?: ContextSpill;
  onSpill?: (written: boolean) => void;
  /**
   * D#600 CX-5b: the repository paths (and globs) kept out of this run's context, as the rules stand when the command launches. They become `Read` deny entries
   * (and bare `Grep` and `Glob`) in the agent's settings, for a start and a resume alike. Absent or empty: no deny entries.
   */
  excludes?: readonly string[];
  /** D#2 H14c-3-2d-1 (C56 s1): this run's limits. Fields left out take the port's
   * own defaults, so nothing one run sets reaches another. The port refuses a launch
   * whose `maxRunMs` is not below its sandbox's `timeoutMs` (MP-CLOCK). */
  limits?: Partial<RunLimits>;
  /** What the caller's meter has seen of this run's model money so far: the ask for a missing report gets what is left of `capUsd`. */
  meteredUsd?: () => number;
  /**
   * D#2 RLR-5: the run is read in slices by later invocations, not by this one. Called once the agent command exists (and has not been stopped), with its id and
   * start time; the launch then ends without reading a record, `hookFired` resolving with nothing. A failure of the callback fails the launch like any other.
   */
  handOff?(c: { cmdId: string; startedMs: number; structuredReview?: true }): Promise<void>;
  /** D#2 H09b2 fix round 1 (S-MUST 2): may return a promise -- see
   * `@fx/runtime`'s `StartOptions.onEvent` for why every runtime awaits it
   * before producing the next event. */
  onEvent: (event: NormalizedEvent, meta?: EventMeta) => void | Promise<void>;
}

/**
 * The second argument of `onEvent`. `meterOnly` marks usage the port counts after the run's own end was decided (the echo catch-up behind an enforced end):
 * the handler books it and issues no new stop, kill or abort reason, so the end already decided is the end reported.
 */
export interface EventMeta {
  readonly meterOnly?: boolean;
  /** The record-file line (its seq) the event came from. The sliced reader keys the event's `agent.output` row by it. */
  readonly sourceLine?: number;
}

/** D#2 RLR-4: where a slice resumes in the record file. */
export interface ReadSliceCursor {
  nextSeq: number;
  byteOffset: number;
  readFailures: number;
}

/** What the port saves at each checkpoint; the caller adds its own parts (the usage meter, the run's ledger, the output rows) and commits all in one compare-and-swap. */
export interface SliceCheckpoint extends ReadSliceCursor {
  guard: GuardSnapshot;
  sideEffects: SideEffects;
  reader: PortReaderState;
  /** True for the last checkpoint of a slice, written after the slice's work (including any catch-up) is done. */
  final: boolean;
}

/** What a later slice restores from the last committed checkpoint. */
export interface SliceRestore {
  guard: GuardSnapshot;
  sideEffects: SideEffects;
  reader: PortReaderState;
}

/**
 * D#2 RLR-4: one slice of the run-log reader. The agent command was started by an earlier invocation; this one re-attaches to it by id, reads the record
 * file from `cursor`, and gives the same answers the in-process reader gives. `commit` saves a checkpoint and says whether this reader still holds the lease:
 * on `false` the slice stops at once and touches nothing (no finalize, no stop).
 */
export interface ReadSliceOptions
  extends Pick<StartDetachedOptions, "runId" | "role" | "model" | "backend" | "workdir" | "extension" | "excludes" | "limits" | "onModelCalls" | "onReaderFlag" | "onContextLedger" | "onContextFigure" | "onEvent" | "verify"> {
  /** The agent command and the VM session it runs in. */
  cmdId: string;
  sessionId: string;
  cursor: ReadSliceCursor;
  /** Absent on the first slice. */
  restore?: SliceRestore;
  /** The command's start (epoch ms), used only when there is nothing to restore. */
  startedMs?: number;
  /** What a session that ends with no answer is asked with: the role's sandbox environment and the run's cap. A re-attach has neither otherwise. Absent: it is not asked. */
  report?: { env: Record<string, string>; capUsd: number; meteredUsd?: () => number };
  /** Epoch ms at which the slice ends and hands over. */
  untilMs: number;
  /** The command was started asking for a structured answer (saved at its launch). Absent: it was not, whatever this reader's own setting says. */
  structuredReview?: boolean;
  /** Ends the slice after this many records (a record boundary): a seam for tests and fault injection. */
  maxRecords?: number;
  /** Checkpoint cadence while records are being processed; default 10 s. */
  checkpointEveryMs?: number;
  /**
   * Renews the lease without moving the cursor (false: it is lost). The port calls it every `renewEveryMs` (default 20 s) for as long as the exit sequence runs --
   * the kill ladder, the rebuild of the consumed prefix and the echo replay -- which saves nothing until its last checkpoint and can outlast the lease.
   */
  renew?(): Promise<boolean>;
  renewEveryMs?: number;
  commit(cp: SliceCheckpoint): Promise<boolean>;
  /** Staging only (`FX_RECORDER_TAMPER`): empties the record file before this slice reads, as a hostile agent could. Never set outside staging. */
  faultTruncateRecord?: boolean;
}

/**
 * `readSlice` could not re-attach to the agent command (the sandbox could not be opened, the session is not the one the command ran in, the command could not
 * be found). That is no end of the run: the slice did nothing, and the caller tries again later. A failure after the attach is not this.
 */
export class SliceAttachError extends Error {
  constructor(public readonly causeName: string) {
    super("could not re-attach to the agent command");
    this.name = "SliceAttachError";
  }
}

/** A slice ends for its time, because the lease was lost, or because the run ended (with the same last event `hookFired` would give; an abort rejects instead). */
export type ReadSliceResult = { kind: "slice" } | { kind: "lost" } | { kind: "ended"; event: NormalizedEvent | undefined };

export interface StartDetachedResult {
  handle: AgentHandle;
  /**
   * Ends THIS launch's agent command and nothing else: the sandbox is not stopped, and a later launch under the same name is untouched. For a round that was
   * ended while it started, when the name may already be another run's. Waits, bounded, for the stream to end, so what the command spent has reached `onEvent`.
   */
  abandon?(): Promise<void>;
  /**
   * Resolves once the sandbox's hook fires with the run's terminal event
   * (its last `NormalizedEvent`, `undefined` if the run produced none).
   * "Detached" means `startDetached` itself does NOT await this -- it
   * returns synchronously with the promise, so the caller can race it
   * against a watchdog `sleep` (H09b pass/fail 7) without ever awaiting a
   * sandbox-side operation directly. May also REJECT -- never hang
   * silently -- when the run needs to abort before its hook would
   * otherwise fire (e.g. H09b's mid-run spend-kill, which aborts by
   * throwing from inside the caller's own `onEvent`); a promise that
   * simply never settles is reserved for the one scenario H09b pass/fail
   * 7 tests: the hook genuinely never fires.
   */
  hookFired: Promise<NormalizedEvent | undefined>;
  /**
   * Resolves once the agent command exists in the sandbox (the provider accepted it), or at once if the run was stopped
   * before that. REJECTS if the launch failed before a command existed. The caller awaits it INSIDE the invocation that
   * called `startDetached`: everything before the command exists is the launch, and a serverless invocation that returns
   * during it is frozen with the launch half done (the agent never starts). Never settles on its own for a launch that
   * hangs, so the caller bounds the wait. Optional: a port without it has no launch phase to wait for.
   */
  launched?: Promise<void>;
}

/** Thrown by `resume` when the named sandbox's snapshot is gone (expired,
 * evicted, or never existed) -- Spec pass/fail 9's "fake: NotFound"
 * fallback scenario. `fakeSandbox.ts` throws this on command for tests; a
 * real implementation would throw it when the underlying sandbox platform
 * reports the snapshot missing. */
export class SandboxNotFoundError extends Error {
  constructor(public readonly sandboxName: string) {
    super(`sandbox not found: "${sandboxName}"`);
    this.name = "SandboxNotFoundError";
  }
}

/**
 * Thrown by `resume` when the kept sandbox records an image other than the one in force: it was made before an image bump (or before a rollback of one). It is
 * a kind of "not found" on purpose, so the caller starts a fresh sandbox, whose create deletes and remakes the stale one. A sandbox that records the image in
 * force and fails the CLI check is not this: that is damage or tampering, and stays a failure.
 */
export class SandboxStaleImageError extends SandboxNotFoundError {
  constructor(sandboxName: string) {
    super(sandboxName);
    this.message = `sandbox was made from another image: "${sandboxName}"`;
    this.name = "SandboxStaleImageError";
  }
}

/**
 * A fresh executor build found its persistent sandbox name taken by a sandbox that is not stopped: another session is
 * using it (or it is mid-stop or mid-snapshot). It is never reused or stopped from here; the build is refused with the
 * fixed reason `sandbox_busy`.
 *
 * `mayBeOwn`: the running session may be this start's own. Either the sandbox is so new that this same create may have
 * made it (the provider client retries a create whose answer was lost, and the retry then finds the name taken), or a
 * resume request had already been sent. Its compute is then not known to be nothing.
 */
export class SandboxBusyError extends Error {
  readonly mayBeOwn: boolean;
  constructor(public readonly sandboxName: string, opts: { mayBeOwn?: boolean } = {}) {
    super(`sandbox is busy: "${sandboxName}"`);
    this.name = "SandboxBusyError";
    this.mayBeOwn = opts.mayBeOwn === true;
  }
}

const NOTHING_CREATED = new WeakSet<object>();

/** Marks a `createSandbox` failure as one that provably made no sandbox (refused before, or by, the provider). */
export function markNothingCreated<T>(err: T): T {
  if (typeof err === "object" && err !== null) NOTHING_CREATED.add(err);
  return err;
}

/** Whether a failed `createSandbox` provably made no sandbox. Unmarked means unknown: one may exist. */
export function nothingWasCreated(err: unknown): boolean {
  if (err instanceof SandboxBusyError) return !err.mayBeOwn;
  return typeof err === "object" && err !== null && NOTHING_CREATED.has(err);
}

const AGENT_NOT_SENT = new WeakSet<object>();

/** Marks a failed start in which the agent's command provably did not begin: it was never sent, or every attempt to send it was refused for the rate limit. */
export function markAgentNotSent<T>(err: T): T {
  if (typeof err === "object" && err !== null) AGENT_NOT_SENT.add(err);
  return err;
}

/** Unmarked means unknown: the agent may have started. */
export function agentWasNotSent(err: unknown): boolean {
  return typeof err === "object" && err !== null && AGENT_NOT_SENT.has(err);
}

const OLD_REMOVED = new WeakSet<object>();

/** Marks a `createSandbox` failure that came after the kept sandbox under the name had already been deleted. */
export function markOldSandboxRemoved<T>(err: T): T {
  if (typeof err === "object" && err !== null) OLD_REMOVED.add(err);
  return err;
}

/** Whether a failed `createSandbox` had already deleted the kept sandbox: what was only in it is lost. */
export function oldSandboxWasRemoved(err: unknown): boolean {
  return typeof err === "object" && err !== null && OLD_REMOVED.has(err);
}

/**
 * D#598 P1f-5a: one command in a sandbox, run to its end, with no agent launch. The argument shapes are checked by `assertRunCommandOptions`
 * (`runCommand.ts`) in every implementation: the `plane_publish` role only, a program from a short list run directly (never through a shell),
 * the one env that role has (no model variable) and a network policy of the GitHub proxy rule alone. Arguments are a list: each element reaches
 * the program as one literal string, whatever characters it holds.
 */
export interface RunCommandOptions {
  role: Role;
  /** A program name from `RUN_COMMAND_PROGRAMS`, executed directly with `args` as its argv. */
  cmd: string;
  args: readonly string[];
  env: Record<string, string>;
  /** Applied before the command starts. */
  networkPolicy: NetworkPolicyRule[];
  /** The command is killed at this limit. */
  timeoutMs: number;
  /** Awaited with the session the command runs in, before it starts (compute settle). */
  onSession?: (sessionId: string) => void | Promise<void>;
}

export interface RunCommandResult {
  /** `null` when the command was killed at `timeoutMs` (`timedOut`) or its output could not be read to the end. */
  exitCode: number | null;
  timedOut: boolean;
  /** The first `RUN_COMMAND_MAX_OUTPUT_CHARS` characters of each stream. */
  stdout: string;
  stderr: string;
  /** True when either stream was cut. A caller reads a truncated result as a crash, never as success. */
  truncated: boolean;
  sessionId?: string;
}

/** A file for `SandboxPort.writeFiles`. */
export interface SandboxFile {
  path: string;
  content: string;
  mode?: number;
}

export interface BehaviourTestsInput {
  /** The checkout the review ran in, the commit it was made of, and the pull request's base branch. */
  workdir: string;
  headSha: string;
  baseBranch: string;
  /** The script (behaviour-runs.mjs) as text. */
  script: string;
  tests: readonly { file: string; name: string }[];
  /** Everything, the network's closing and the checkout included, ends inside this. */
  limitMs: number;
}

export interface SandboxPort {
  /**
   * D#598 P1f-5a: writes files into a `pp-` publish sandbox through the provider's file API (no shell). Paths must be directly under
   * `/fx/plane-publish/`; an agent sandbox (`ex-`, `rn-`) is refused, so the publish hook can never land in a sandbox that runs a model.
   */
  writeFiles(handle: SandboxHandle, files: readonly SandboxFile[]): Promise<void>;
  /** D#2 RLR-4: one slice of the run-log reader (see `ReadSliceOptions`). Optional: a port that cannot re-attach (a test double) has none. */
  readSlice?(handle: SandboxHandle, opts: ReadSliceOptions): Promise<ReadSliceResult>;
  /** D#598 P1f-5a: see `RunCommandOptions`. Throws `SandboxPortError` on a provider failure; a command that fails is a result, not a throw. */
  runCommand(handle: SandboxHandle, opts: RunCommandOptions): Promise<RunCommandResult>;
  createSandbox(opts: CreateSandboxOptions): Promise<SandboxHandle>;
  /** Fire-and-forget: starts the agent detached inside an already-created
   * sandbox and returns immediately. See `StartDetachedResult.hookFired`. */
  startDetached(handle: SandboxHandle, opts: StartDetachedOptions): StartDetachedResult;
  /** Spec: "`extendTimeout` for outliers." */
  extendTimeout(handle: SandboxHandle, additionalMs: number): Promise<void>;
  /** Stops the sandbox's running agent process. Idempotent -- calling it
   * on an already-stopped/deleted sandbox must not throw (H09b's watchdog
   * and mid-run-kill paths both call this unconditionally). PR #85 fix
   * round 3, must-fix 1: a real implementation must also make this
   * effective against a start that is still in flight at the provider
   * (e.g. by serializing per handle), not only against one that has
   * already finished starting -- `SandboxTarget` calls this right after
   * its own `startDetached`, with no way to know whether the provider
   * has actually finished bringing the agent up yet. */
  stop(handle: SandboxHandle): Promise<void>;
  /** Resume the same named sandbox with `--resume <sessionId>` semantics
   * (Spec pass/fail 9). Throws `SandboxNotFoundError` when the sandbox's
   * snapshot is gone. */
  resume(handle: SandboxHandle, sessionId: string, prompt: string, opts: StartDetachedOptions): StartDetachedResult;
  /**
   * Deletes the sandbox. By default the provider keeps its snapshots until they expire (as the compute settle's deletes always
   * did); `deleteSnapshots: true` also removes the ones no other sandbox uses. An already-gone sandbox (404, 410) is done.
   */
  deleteSandbox(handle: SandboxHandle, opts?: DeleteSandboxOptions): Promise<void>;

  /** Removes saved copies a replacement left behind (`removeLeftoverSnapshots`). Absent on a port that removes no copy itself. */
  deleteLeftoverSnapshots?(ids: readonly string[], limits?: { budgetMs: number }): Promise<{ gone: string[]; failed: number; untried?: number }>;
  /**
   * D#2 COMPUTE-SETTLE CS-1: usage for exactly the sessions in `sessionIds` (never by clock
   * window), read after the stop; at most 3 reads. Figures not reported yet are left out, not
   * thrown; a provider API failure throws `SandboxPortError`.
   */
  measure(handle: SandboxHandle, sessionIds: readonly string[]): Promise<SandboxSessionUsage[]>;
  /**
   * D#2 COMPUTE-SETTLE CS-1b: one short read-only command inside the running sandbox, called just
   * BEFORE `stop`. Bounded (about 5 s) and never throws: any error, a sandbox that is not running,
   * or an unparseable counter gives `undefined`, so it can neither fail nor hold up the stop.
   */
  readCounters(handle: SandboxHandle): Promise<SandboxCounters | undefined>;
  /**
   * D#2 COMPUTE-SETTLE CS-2b-1: whether a sandbox of this name still exists at the provider. `false` ONLY for a
   * definite "not found" (404 or 410); anything else -- a timeout, a 5xx, a network error, a malformed answer --
   * is `true`, so a doubt settles toward the conservative fallback, never toward $0. Never throws.
   */
  sandboxExists(handle: SandboxHandle): Promise<boolean>;
  /**
   * What the provider says the sandbox's compute is doing now, without waking it: "running" (starting counts), "stopped"
   * (stopped, failed or aborted from outside or by us), "gone" (a definite 404 or 410), or "unknown" for any doubt
   * (timeout, 5xx, a status it does not know). Callers act on "stopped"/"gone" only. Never throws. Optional so a
   * port without a provider to ask (a test double) is treated as "unknown"; the real port and the fake implement it.
   */
  sandboxState?(handle: SandboxHandle): Promise<SandboxComputeState>;
  /**
   * The id of the session the sandbox is running (or starting) now, without waking it; undefined when none is, or on any doubt. Never throws. A wake whose answer
   * this side gave up on can still happen at the provider, and no run has that session's id: this is how it is found, stopped and billed. Optional like `sandboxState`.
   */
  runningSession?(handle: SandboxHandle): Promise<string | undefined>;
  /**
   * D#6 P4b: the browser server's answer file of a deploy-verifier sandbox, read by one bounded command inside it (`sandboxAnswer.ts`), before the stop. Never wakes a
   * stopped sandbox and never throws: every failure is a closed reason. Optional: a port without it yields no answer.
   */
  readVerifyAnswer?(handle: SandboxHandle): Promise<VerifyAnswerRead>;
  /** What the builder's own check wrote in a running sandbox, read before the stop. Never wakes a stopped one and never throws. */
  readOwnCheck?(handle: SandboxHandle): Promise<string | undefined>;
  /** What differs from the commit in a reviewer's checkout, and the repositories inside it, read before the stop. Never wakes a stopped one and never throws. */
  readTreeChanges?(handle: SandboxHandle, workdir: string): Promise<TreeChanges | undefined>;
  /**
   * After a tester is done: runs its named tests in its own sandbox with the change and without it, with the network closed first and nothing run where that cannot
   * be seen to hold. Returns the script's answer, which the reviewed code could have written. Never wakes a stopped sandbox and never throws.
   */
  runBehaviourTests?(handle: SandboxHandle, input: BehaviourTestsInput): Promise<string | undefined>;
  /**
   * The commit a running sandbox's checkout in `workdir` stands on, read before the stop. Never wakes a stopped sandbox and never throws; undefined
   * when it cannot be read. Optional: a port without it can confirm no review's commit.
   */
  readCheckoutHead?(handle: SandboxHandle, workdir: string): Promise<string | undefined>;
  /**
   * D#2 SANDBOX-REAPER: one page of the project's sandboxes whose name starts with `prefix` ("ex-" or "rn-" only; any other
   * prefix throws before a request is made), with the cursor for the next page. A read: it never starts, resumes or changes
   * a sandbox. `SandboxPortError` on a provider failure. Optional so a test double without a provider is simply not listable.
   */
  listSandboxes?(opts: ListSandboxesOptions): Promise<SandboxListPage>;
}

export interface DeleteSandboxOptions {
  /** Also delete the snapshots of this sandbox that no other sandbox uses. */
  deleteSnapshots?: boolean;
}

/** The only name prefixes a list may ask for: executor sandboxes, every other role's, and publish sandboxes ("pp-<attempt id>"). */
export type ListablePrefix = "ex-" | "rn-" | "pp-";
export const LISTABLE_PREFIXES: readonly ListablePrefix[] = Object.freeze(["ex-", "rn-", "pp-"] as const);

export interface ListSandboxesOptions {
  prefix: ListablePrefix;
  /** The `next` of the previous page; absent for the first. */
  cursor?: string;
}

/** The provider's sandbox statuses, as the SDK declares them. */
export type SandboxProviderStatus = "pending" | "running" | "stopping" | "stopped" | "failed" | "aborted" | "snapshotting";

export interface ListedSandbox {
  name: string;
  persistent: boolean;
  status: SandboxProviderStatus;
  /** Epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
}

export interface SandboxListPage {
  sandboxes: ListedSandbox[];
  /** Pass as `cursor` for the next page; `null` on the last. */
  next: string | null;
}

export type SandboxComputeState = "running" | "stopped" | "gone" | "unknown";

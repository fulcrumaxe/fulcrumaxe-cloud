/**
 * What the daemon does with one claimed run: check the job (`verifyJob`), hold the lease, run it through `runJob`, tell the
 * cloud it is done. Nothing is run unless the job is verified. What is sent for a run that does not get to `done` is decided by
 * correction C24 section 1, one case at a time:
 *  - refused (a signature, hash, run id or visibility check) or a repeat of a job id the ledger holds: one `run_ended` (`job_refused`, or
 *    `repo_not_private`) and nothing runs;
 *  - the cloud said stop, or the lease was lost: nothing, as the cloud already ended the run or cannot be reached;
 *  - the daemon is shutting down: one best-effort `run_ended` `runner_shutdown`, given 5 seconds;
 *  - the run failed: the queued events are flushed first, then `run_ended` goes last (never for a credential mismatch);
 *  - the process dies, or `done` is never confirmed: nothing can be sent, and the lease runs out as before.
 * Git path B (D#6 R4a-3) surrounds the run: before it, `git.check` refuses a job it will not push and the fresh workspace is filled from the
 * repo's mirror; after it, the agent's commit is pushed to the run's branch, outside the sandbox, so `done` finds it. A git failure ends the
 * run like any setup failure: a closed code, `run_ended` `runner_setup`.
 * A take-over (D#6 R4a-7) is asked for by the machine's owner through the tmux watch: the agent gets SIGINT, nothing is pushed, one
 * `taken_over` event goes out, and `done` carries no result, so the cloud ends the run `failed` `taken_over`; then the pane is handed over.
 * A handoff (D#599 HO-3) is asked for by the cloud on a heartbeat reply: the agent is stopped the same way, its session is resumed once with the constant
 * checkpoint prompt (`checkpointTurn.ts`), the commit is pushed, and one `run_ended` `handed_off` (`pushed`, `push_failed` or `deadline`) goes out in place
 * of `done`. The note the agent writes stays on this machine.
 */
import { CONFINED_READ_ROLES, DONE_RETRY_AFTER_SECONDS, NO_CHECKOUT_ROLES, SURVEY_ROLE, isBrowserJobRole, LocalOnlyEvent, contextLedgerToWire, type ContextLedgerMeasure, type CheckNotRunReason, type BrowserMethod, type ConflictAttestation, type ContextSection, type DoneCheck, type HANDED_OFF_DETAILS, type Job, type JobKeyring, type StopReason } from "@fulcrumaxe/runner-protocol";
import { CHECKPOINT_MAX_TURN_MS, runCheckpointTurn } from "./checkpointTurn.js";
import type { CheckpointNote } from "../job/checkpoint.js";
import type { NixDetail, NixFromDefault, NixResult, NixShellStep, NixSkip, NixSource } from "./nixShell.js";
import { outOfScopeFilesLine, type ChangeKinds, type CheckLaunch, type CheckOutcome, type CheckRefused, type CheckStepInput } from "./checkStep.js";
import { depsDetail, registryHostOf, TEST_ROLES, type DepsDetail } from "../job/depsRegistry.js";
import { repoMapDigest } from "../job/repoMap.js";
import { pinLedgerSections, readJobPins, type JobPinsRead } from "../job/pinFiles.js";
import { SpillRefused, prepareSpill, removeSpill, type SpillHandle } from "../job/spillFiles.js";
import { checkNote, ownLookNote, DEPS_FAILED_NOTE, DEPS_INSTALLED_NOTE, DEPS_REGISTRY_NOTE, NIX_FLAKE_CHANGED_NOTE } from "../job/prompt.js";
import type { DepsInstaller } from "./depsInstall.js";
import type { LockfileSync } from "./lockfileSync.js";
import { scopeVerdict, type ChangedFiles } from "./scopeStep.js";
import { readDerivedRules, verifyDerivedOutputs, type GeneratorFailure } from "./derivedStep.js";
import { NotAPlainSegment, segmentUnder } from "../job/plainSegment.js";
import { cliModelFor, runJob, SANDBOX_MARGIN_MS, wallClockFor, type JobLedger, type RunJobDeps, type RunJobResult } from "../job/runJob.js";
import { storeKeyOf, type JobAllowanceGrant } from "../sandbox/allowances.js";
import { AgentRunFailed } from "../sandbox/agentOutcome.js";
import { journalHome, journalSecrets } from "../job/cleanEnv.js";
import { describeStartFailure, describeThrown } from "../sandbox/startFailure.js";
import type { NetworkRule, SandboxHandle, SandboxPort } from "../sandbox/port.js";
import type { WorkspaceStore } from "../job/workspace.js";
import type { WorkspaceCrossing } from "../vm/workspace/crossing.js";
import type { FreshCheckInput } from "../vm/workspace/guestCheck.js";
import type { WorkspaceArchive } from "../vm/workspace/guestWorkspace.js";
import type { SdkSandbox } from "../vm/sandboxd/sdkSlice.js";
import type { AppliedBundle } from "./vmBundle.js";
import type { Claimed, RunnerClient } from "./client.js";
import { detectDeps, type DepsCauseMark } from "./depsDetect.js";
import { GitPathError } from "./git.js";
import type { GitPath } from "./gitPath.js";
import type { PlaneBaseLedger, PlanePushOutcome, PlanePushRunEnd } from "./planePush.js";
import type { Published } from "./push.js";
import { clearCliStubs, stubBaseline, type StubBaseline } from "./workspaceStubs.js";
import { startLease, type Clock, type Lease, type LeaseEnd, type EventRelay } from "./lease.js";
import { endOfFailure, endOfRefusal, RUN_ENDED_RETRY_MS, RUN_ENDED_TRIES, runEndedEvent, sendRunEndedAlone, SHUTDOWN_REPORT_MS, type RunEnd } from "./runEnded.js";
import { withAnswerFile } from "./answerFile.js";
import { verifyJob, type JobRefusal } from "./verifyJob.js";
import type { MemAvailableReader, MicrovmCaps, SandboxEngine, VmRequest } from "../vm/limits.js";
import { runVmJob, StepRefusal, type TokenSlot, type VmPort, type VmRegistry, type VmStep } from "../vm/jobLifecycle.js";
import { closedWord, observedClient, type StepSink } from "./stepLog.js";
import type { JobWatch, WatchedJob } from "./watch.js";
import type { LiveWorkspaces } from "../job/workspacePrune.js";

/** How many times `done` is sent when the cloud cannot reach GitHub or the call fails. */
export const MAX_DONE_ATTEMPTS = 5;
/** The longest wait between two `done` attempts, whatever the cloud asks for: the lease is kept alive meanwhile. */
const MAX_DONE_WAIT_SECONDS = 60;
/** After SIGINT, the agent gets this long to end its turn before its sandbox is stopped. */
export const TAKEOVER_STOP_GRACE_MS = 10_000;
/** A full commit id (40 or 64 hex, lower case): the only form a start head and a tip are compared in. */
const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The part of a handoff's time kept for the push: the checkpoint turn is cut off this long before the deadline. */
export const HANDOFF_PUSH_MARGIN_MS = 30_000;

export type JobResult =
  | { status: "refused"; reason: JobRefusal }
  | { status: "duplicate" }
  /** The ledger could not record the job's id, so the job was not started; nothing is sent. */
  | { status: "unrecorded" }
  | { status: "stopped"; reason: StopReason | "lease_lost" }
  | { status: "aborted" }
  | { status: "failed"; reason: string }
  | { status: "completed"; outcome: "succeeded" | "failed"; failureReason: string | null; prNumber: number | null }
  | { status: "unconfirmed" }
  /** The run was moved to the other side: `detail` is what `run_ended` said. `note` is the agent's handoff note, kept on this machine (never sent from here). */
  | { status: "handed_off"; detail: (typeof HANDED_OFF_DETAILS)[number]; note?: CheckpointNote };

/** The one dependency mark a run can send. */
type DepsStage = "deps_installed" | "deps_install_failed" | "deps_none" | DepsCauseMark;

export interface JobHandlerDeps {
  client: RunnerClient;
  /** The engine this runner reported (`resolveEngine`). Unset is `os_sandbox`, so a job that requires a microVM is refused rather than run on the OS sandbox. */
  engine?: SandboxEngine;
  /** The public keys job signatures are checked against, pinned by the caller. */
  keyring: JobKeyring;
  /**
   * PH-4.10x: this runner's own cloud identity (its registration). Required, so a handler cannot be built without it: a claimed job must carry the cloud's claim-time binding for exactly this runner and account, this run and this lease generation,
   * or it is refused (`job_binding_invalid`). `run.ts` always sets it: a runner at `JOB_BINDING_PROTOCOL` talks only to a cloud that binds (hello refuses a newer runner, 426), so it needs no unbound window.
   */
  identity: { runnerId: string; accountId: string };
  clock: Clock;
  /** Everything `runJob` needs except the ledger and the sandbox, which the handler supplies. */
  run: Omit<RunJobDeps, "sandbox" | "ledger">;
  sandbox: SandboxPort;
  /**
   * D#587 B-5b item 6: the OS sandbox port a microVM runner keeps for the one job kind that never runs in a VM (the deploy verifier, which carries a browser method). Absent on a
   * microVM runner: such a job is then refused (`browser_not_connected`), never run in the VM. On an `os_sandbox` runner the one `sandbox` runs every job and this is not read.
   */
  hostSandbox?: SandboxPort;
  /**
   * D#587 B-5b: what a microVM run needs besides its port, present exactly when `engine` is `microvm`. `crossing` carries the run's working copy into the guest (bound by run id before
   * the agent starts); `archive` builds the verified archive of a commit from a mirror; `quiesce` ends the agent and keeps the VM (the runner reads the agent's commits out of it afterwards; the approved check never runs in it).
   */
  vm?: {
    crossing: Pick<WorkspaceCrossing, "bind" | "unbind" | "collect">;
    archive: (mirrorDir: string, commit: string) => Promise<WorkspaceArchive>;
    quiesce: (handle: SandboxHandle) => Promise<void>;
    /** The running guest of a sandbox (`MicrovmSandbox.guestOf`), to read the agent's commits out of. */
    guestOf: (handle: SandboxHandle) => Promise<SdkSandbox>;
    /** Checks the untrusted bundle read out of the guest and, only if it passes, brings it into the host workspace (`applyBundle`). */
    apply: (input: { bundle: Buffer; base: string; mirrorDir: string; workspace: string }) => Promise<AppliedBundle>;
    /** True when the sandbox is created persistent (a stop keeps a snapshot and a later start reopens the same working copy). Left to the wiring: it needs the snapshot directory and quota (B-6). */
    persistent?: boolean;
    /** The approved check in the fresh VM `runVmJob` made for it (`createCheckInVm`), given the archive of the host's new tip. Absent: a VM run's check is closed (`not_set_up`). */
    freshCheck?: (input: FreshCheckInput, vm: SandboxHandle) => Promise<CheckOutcome>;
    /**
     * D#587 B-5b-3c-ii: the one orchestrator of a VM job, runVmJob: it makes, stops and deletes the agent's VM and the fresh check VM, enforces the cap, and tears both down on every
     * way out. `runJob` is its agent step. The token step is a slot the wiring fills (3c-i): absent, a job that needs a token ends with `vm_token_delivery_failed`.
     */
    lifecycle: {
      /** The VM factory, or one made for the job's own limit: the function is given the VM wall-clock limit (`wallClockMs` plus the sandbox margin, as `runJob` asks for it). */
      port: VmPort | ((options: { timeoutMs: number; runId: string }) => VmPort);
      registry: VmRegistry;
      caps: MicrovmCaps | undefined;
      request: VmRequest;
      readMemAvailableBytes: MemAvailableReader;
      token?: { needed: (job: Job) => boolean; slot: (vm: string) => TokenSlot | undefined };
    };
  };
  ledger: JobLedger;
  /** Git path B: the mirror, the workspace and the push. */
  git: GitPath;
  /**
   * D#598 P1f-3: the run-end hook for a repository paired with a public repository. `baseLedger` takes the commit a fresh executor run starts from before the agent
   * starts (this handler writes it, from the path's own answer, never from the checkout); `run` is called once, after the run's private branch was pushed and
   * before `done`. Absent: no executor run enters a hook, as before. A run on a repository that is not paired is told so by the cloud and goes on unchanged.
   */
  planePush?: { baseLedger: PlaneBaseLedger; run: (input: PlanePushRunEnd) => Promise<PlanePushOutcome> };
  /**
   * D#601 MEM-6: offers the run's `memory_proposals` to the person, after `done` was accepted. The array is always taken out of the envelope before `done` is sent, whether or not this is wired, so
   * the agent's proposed text is in no request body. Absent (or no terminal): the proposals are neither offered nor sent. The function never throws.
   */
  memoryOffer?: (runId: string, proposals: unknown) => Promise<void>;
  /**
   * D#519 MQ4-e2-c1: computes a conflict round's attestation from the mirror, the pushed head and the job's signed `conflict_round`. The wiring supplies it (it holds the push log, which this
   * handler never sees). Absent: a conflict round attests nothing and the cloud reads that as missing.
   */
  conflictAttest?: (input: { mirrorDir: string; head: string; jobId: string; round: NonNullable<Job["conflict_round"]> }) => Promise<ConflictAttestation | undefined>;
  /** Git path A (cloud-verified, D#6 R5a-3). Absent when this build pins no GitHub relay for the cloud: a `verified` job then ends `git_proxy_unpinned`. */
  gitA?: GitPath;
  events: EventRelay;
  /** Writes the local session index the next fix round reads (the engine's own recorder, bound to its file). */
  recordSession: (sessionId: string, workspace: string) => Promise<void>;
  /** Aborts when the daemon is asked to stop. */
  shutdown?: AbortSignal;
  /** Called when a job is about to start, before any mirror or sandbox: an `api_key` runner reads its key file here. A closed failure code ends the run `runner_setup`; undefined goes on. */
  credentialsReady?: () => string | undefined;
  /** Bug 135 part 2: whether the machine's owner turned the researcher's web access on (`researcher.web`), read at the start of each job. Absent is off: a researcher job ends `researcher_web_off`. */
  researcherWeb?: () => boolean;
  /**
   * D#749 V2b: asked when a browser job (the deploy verifier) is about to start, after the credentials: the daemon's own probe of Chrome and the Claude in Chrome extension (browserProbe.ts).
   * A closed failure code ends the run `runner_setup` before any mirror or sandbox, so the agent never runs without a browser. Left out, a browser job is refused with `browser_not_connected`
   * (fail closed); a role that is not a browser role never asks.
   */
  /**
   * D#749 V2c-2b: the answer of a playwright deploy verifier run, read from the answer file the `fxverify` server wrote (answerFile.ts). That file is the run's answer and the model's own final text
   * is dropped; no file or an invalid one is no answer. Absent: such a run has no answer. No other role or method is touched.
   */
  verifyAnswer?: (runId: string) => Record<string, unknown> | undefined;
  browserReady?: (method?: BrowserMethod) => string | undefined | Promise<string | undefined>;
  /** D#6 R7c: builds a repo's Nix dev shell before a job that carries allowances. Absent (no `nix` on this machine, or none wired): no job gets one. */
  nix?: NixShellStep;
  /** Told the closed detail when the dev shell step is skipped. */
  onNixSkip?: (skip: NixSkip) => void;
  /** Told the closed detail when the dev shell came from the default branch's merge-base instead of the job's own commit. */
  onNixDetail?: (detail: NixDetail) => void;
  /** D#6 C44-4: told the closed detail when the repo has a lockfile and the job allows no npm registry host. The job still runs. */
  onDepsDetail?: (detail: DepsDetail) => void;
  /** D#600 CX-3b: told a closed word when a job that would get a repository map does not (`no_mirror`: this git path has no mirror to read; `unavailable`: the mirror could not give the tree). The job still runs. */
  onRepoMapSkip?: (reason: "no_mirror" | "unavailable") => void;
  /** D#6 C44-4 (G-C44-7): the host-side dependency install, run before the agent's sandbox starts for a test-running role with an allowed npm registry. Absent: no install is done. */
  depsInstall?: DepsInstaller;
  /**
   * D#6 BUILD-LOCKFILE-ON-DEP-ADD: brings `pnpm-lock.yaml` up to date, offline, after the agent's turn and before the check, when the change touched a package manifest
   * (the agent's sandbox keeps the lockfile read-only, so it cannot). Never fails the run: its closed outcome goes on a step line and the check judges the result. Absent: no update.
   */
  lockfileSync?: LockfileSync;
  /** The directory of the per-repo package stores (the host sandbox's `packageStoreRoot`); the install uses the job's own store in it. Absent: no install is done. */
  packageStoreRoot?: string;
  /**
   * D#600 CX-4b: the directory the per-run spill directories are made under (a sibling of the workspaces; `cacheRootsFor`). Never taken from a job. Absent: a job that carries a spill
   * ends `context_spill_unwritable` instead of starting with a marker that leads nowhere.
   */
  spillRoot?: string;
  /** FU-318: the workspaces this runner holds right now; the prune never removes one. Absent: nothing is held (tests). */
  liveWorkspaces?: Pick<LiveWorkspaces, "hold" | "release">;
  /** Replaceable so a test can count the calls. */
  runJobFn?: typeof runJob;
  /**
   * D#6 CARD-OOM-CAUSE-WORDS: the memory cap, in bytes, the job's scope actually ran under (the limits record it when they start the scope); read once, for a run that ended `resource_limit`.
   * Absent where no limits are enforced. `sendMemoryLimit` says whether the cloud kept `memory_limit_v1` on the hello: false or absent means the field is never sent.
   */
  memoryLimitBytes?: (runId: string) => number | undefined;
  sendMemoryLimit?: () => boolean;
  heartbeatMs?: number;
  flushMs?: number;
  /** The lease's short flush while an activity or stage event waits (default 2 s). */
  activityFlushMs?: number;
  doneAttempts?: number;
  /**
   * D#6 R-CHK-2: the check step (`checkStep.ts`), how to start its argument vector under the sandbox's rules (`HostSandbox.checkLaunch`), the content of a file at the job's start
   * commit, and the home directory to hide in the output. A job that carries a check while any of the first three is absent fails its check: it is never passed by default.
   */
  checkStep?: (input: CheckStepInput) => Promise<CheckOutcome>;
  checkLaunch?: (handle: SandboxHandle, argv: readonly string[], devShell: boolean) => CheckLaunch | CheckRefused | undefined;
  baseFile?: CheckStepInput["baseFile"];
  checkHome?: string;
  /**
   * D#6 SCOPE-IN-JOB: lists the files the workspace changed against a base (`createChangedFiles`), for the job's `scope` test that runs before the check. Absent: no scope test, the check runs as before.
   */
  changedFiles?: ChangedFiles;
  /** Bug 150: how each changed path stands against a base (`createChangeKinds`), so a check not run for `out_of_scope` names its out-of-scope paths with `modified` or `added`. Absent: the summary only counts. */
  changeKinds?: (workspace: string, base: string) => Promise<ChangeKinds | null>;
  /** #751: a file's bytes in the workspace's HEAD commit, from the object database (`createHeadBlob`); null when HEAD holds none. With `indexHidesChanges`, what lets the runner vouch for a generated file: absent, nothing is verified. */
  headBlob?: (workspace: string, relative: string) => Promise<Buffer | null>;
  /** #751: whether the index hides working-tree changes anywhere (assume-unchanged or skip-worktree entries; `createIndexHidesChanges`). */
  indexHidesChanges?: (workspace: string) => Promise<boolean | null>;
  /**
   * One journal line per step of a run (`stepLog.ts`): the agent's turn starting and ending, the check starting and ending, and what the cloud answered to the run's end. Fixed words, the run id,
   * numbers and closed codes only. Absent: no lines.
   */
  onStep?: StepSink;
  /** The tmux watch and take-over (R4a-7). Absent: no watch. */
  watch?: JobWatch;
  /** Sends the agent in a sandbox SIGINT, which ends its turn cleanly. Required for a take-over to stop the agent. */
  interrupt?: (handle: SandboxHandle) => void | Promise<void>;
  /** The session a run was in, from its local transcript. A handoff resumes it; without this (and without a session in the run's result) no checkpoint turn runs. */
  sessionOfRun?: (runId: string) => string | undefined;
}

/** D#845 ON-10c: why a survey run ends before its answer is taken. Only the closed code is read (`runJob`'s reason). */
class SurveyRefusal extends Error {
  constructor(readonly code: "workspace_written" | "agent_exit") {
    super(code);
    this.name = "SurveyRefusal";
  }
}

/** What the handler knows of the sandbox it made for the run. */
interface HeldSandbox {
  handle?: SandboxHandle;
}

/** A port whose every start carries these read grants (git path B: the repo mirror's `objects` directory). The host sandbox's builder checks each one again. */
function withReadGrants(port: SandboxPort, paths: readonly string[]): SandboxPort {
  const grant = <T extends { extraReadPaths?: readonly string[] | undefined }>(opts: T): T => ({ ...opts, extraReadPaths: [...(opts.extraReadPaths ?? []), ...paths] });
  return {
    ...port,
    startDetached: (handle, opts) => port.startDetached(handle, grant(opts)),
    resume: (handle, sessionId, prompt, opts) => port.resume(handle, sessionId, prompt, grant(opts)),
  };
}

/** A port whose every start carries this job's signed sandbox allowances (D#6 R7b). The host sandbox checks the floor again and applies them. */
export function withAllowances(port: SandboxPort, grant: JobAllowanceGrant): SandboxPort {
  return {
    ...port,
    startDetached: (handle, opts) => port.startDetached(handle, { ...opts, allowances: grant }),
    resume: (handle, sessionId, prompt, opts) => port.resume(handle, sessionId, prompt, { ...opts, allowances: grant }),
  };
}

/**
 * D#600 CX-5c: a port whose every `startDetached` and `resume` carries this job's excluded paths, whatever the caller built, so the settings file written before each
 * agent command holds the deny entries. The checkpoint turn of a handoff builds its own resume options; without this it would rewrite the file with the floor only, and the
 * resumed session (and a later take-over, which reuses that file) could read excluded paths and use Grep and Glob. A job without excludes gets the port unchanged.
 */
export function withExcludes(port: SandboxPort, excludes: readonly string[] | undefined): SandboxPort {
  if (excludes === undefined || excludes.length === 0) return port;
  const carry = <T extends object>(opts: T): T => ({ ...opts, excludes });
  return {
    ...port,
    startDetached: (handle, opts) => port.startDetached(handle, carry(opts)),
    resume: (handle, sessionId, prompt, opts) => port.resume(handle, sessionId, prompt, carry(opts)),
  };
}

/**
 * D#600 CX-4b: a port whose every start and resume carries this run's spill directory: as a read-only grant of the shell sandbox (`extraReadPaths`, checked again by the host
 * sandbox's builder against its runner-owned roots) and as the one extra place the agent's file tools may read.
 */
export function withSpillDir(port: SandboxPort, dir: string | undefined): SandboxPort {
  if (dir === undefined) return port;
  const carry = <T extends { extraReadPaths?: readonly string[] | undefined }>(opts: T): T => ({ ...opts, extraReadPaths: [...(opts.extraReadPaths ?? []), dir], spillDir: dir });
  return {
    ...port,
    startDetached: (handle, opts) => port.startDetached(handle, carry(opts)),
    resume: (handle, sessionId, prompt, opts) => port.resume(handle, sessionId, prompt, carry(opts)),
  };
}

/** A port whose sandbox is stopped as soon as `signal` aborts, which ends the agent and so the run. */
function stopOnAbort(port: SandboxPort, signal: AbortSignal, held: HeldSandbox): SandboxPort {
  const gone = new Map<string, () => void>();
  return {
    ...port,
    async createSandbox(opts) {
      const handle = await port.createSandbox(opts);
      held.handle = handle;
      const stop = (): void => {
        void port.stop(handle).catch(() => undefined);
      };
      if (signal.aborted) stop();
      else {
        signal.addEventListener("abort", stop, { once: true });
        gone.set(handle.sandboxName, () => signal.removeEventListener("abort", stop));
      }
      return handle;
    },
    // Once the run has deleted its sandbox there is nothing left to stop: a stop reply that arrives later (while a handoff's checkpoint turn
    // or the final report is in flight) must not reach it again.
    async deleteSandbox(handle, opts) {
      gone.get(handle.sandboxName)?.();
      gone.delete(handle.sandboxName);
      return port.deleteSandbox(handle, opts);
    },
  };
}

/**
 * A VM job's port for `runJob`: the VM already exists, made by runVmJob, so `createSandbox` hands out that one; `stop` ends only the agent (the VM stays up for the bundle
 * read and is ended by `runVmJob`'s own steps), and `deleteSandbox` does nothing. One orchestrator makes and ends every VM; `runJob`'s own cleanup must not race it.
 */
function adoptedVm(port: SandboxPort, vm: { held: { handle?: SandboxHandle }; quiesce: (handle: SandboxHandle) => Promise<void> }): SandboxPort {
  return {
    ...port,
    async createSandbox(opts) {
      // `opts.timeoutMs` (the job's wall clock plus margin) is not applied here: the VM was made earlier and no port call changes a running VM's limit. The caller makes the VM
      // with that same number (`lifecycle.port`), so the VM's limit, the guest command's limit and this one agree.
      if (vm.held.handle === undefined || vm.held.handle.sandboxName !== opts.sandboxName) throw new GitPathError("workspace_failed");
      return vm.held.handle;
    },
    stop: (handle) => vm.quiesce(handle),
    deleteSandbox: async () => undefined,
  };
}

const CLOSED_WORD = /^[a-z][a-z0-9_]{0,63}$/;
/** A step's refusal: the error's own closed `code` when it is a plain snake_case word, else the step's fallback. The error text never travels. */
const refusalOf = (error: unknown, fallback: string): StepRefusal => {
  const code = (error as { code?: unknown } | null)?.code;
  return new StepRefusal(typeof code === "string" && CLOSED_WORD.test(code) ? code : fallback);
};
/** The steps whose failure means the VM could not be started: the job ends `sandbox_unavailable`, never on the OS sandbox. */
const VM_START_STEPS: ReadonlySet<VmStep> = new Set(["admit", "register", "create", "egress", "guest_ready"]);
/** How long a VM job waits for the agent step to unwind after its VM was torn down under it (a stop or a cancel). */
const AGENT_UNWIND_MS = 5_000;

/**
 * A port that says, on `step`, when the agent's turn starts and when it ends (with the kind of its last event, a closed word). It changes nothing the agent or the run sees:
 * the start's own return value is passed on as it was.
 */
/** A port that tells `remember` the network rules of every start and resume, and changes nothing else. */
function rememberingNetwork(port: SandboxPort, remember: (rules: NetworkRule[]) => void): SandboxPort {
  return {
    ...port,
    startDetached: (handle, opts) => (remember(opts.networkPolicy), port.startDetached(handle, opts)),
    resume: (handle, sessionId, prompt, opts) => (remember(opts.networkPolicy), port.resume(handle, sessionId, prompt, opts)),
  };
}

/**
 * What the local log may say about a turn that ended in an error: the error's own closed `code` when it has one (a refusal before the agent starts has one, and
 * without it every such end read the same), and for an agent that never started or ended before its first output, its redacted start-failure diagnostic.
 * An error with neither says its name and the first line of its message (or a non-Error value as a string), redacted and capped at 300 characters. The detail stays in this machine's log: the run's `run_ended` carries only its closed reason.
 */
export function errorDetail(error: unknown, secrets: readonly string[] = [], home?: string): string {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    const failure = error instanceof AgentRunFailed ? error.startFailure : undefined;
    const first = error instanceof AgentRunFailed && error.firstLine !== undefined ? `; first=${error.firstLine}` : "";
    if (typeof code !== "string" && failure === undefined) return `; thrown=${JSON.stringify(describeThrown(error, secrets, home))}`;
    // The runner's own sentence about why it refused to start the agent (a mount that went away, say); it stays in this log.
    // Known by its name: nothing outside the engine's own folder imports from it.
    const said = error instanceof Error && error.name === "EngineRefusal" ? (error as { detail?: unknown }).detail : undefined;
    const why = typeof said === "string" ? `; why=${JSON.stringify(describeThrown(said, secrets, home))}` : "";
    return `${typeof code === "string" ? `: ${closedWord(code)}` : ""}${why}${failure === undefined ? "" : `; ${describeStartFailure(failure)}`}${first}`;
  } catch {
    // fx-swallow-ok: an error whose `code` getter throws is logged as unprintable; the journal line must never become an unhandled rejection
    return `; thrown=${JSON.stringify("unprintable")}`;
  }
}

function narrated(port: SandboxPort, step: StepSink, secrets: readonly string[] = [], home?: string): SandboxPort {
  const watch = <T extends { hookFired: Promise<{ type: string } | undefined> }>(started: T, what: string): T => {
    step(`agent turn ${what}`);
    started.hookFired.then(
      (event) => step(`agent turn ended (${event === undefined ? "no_result" : closedWord(event.type)})`),
      (error: unknown) => step(`agent turn ended (error${errorDetail(error, secrets, home)})`),
    );
    return started;
  };
  return {
    ...port,
    startDetached: (handle, opts) => watch(port.startDetached(handle, opts), "started"),
    resume: (handle, sessionId, prompt, opts) => watch(port.resume(handle, sessionId, prompt, opts), "resumed"),
  };
}

/** Stands in for path A on a build with no pinned relay: the first step refuses, so no git runs. */
const UNPINNED_PATH: GitPath = {
  check: () => {
    throw new GitPathError("git_proxy_unpinned");
  },
  resume: () => Promise.reject(new GitPathError("git_proxy_unpinned")),
  prepare: () => Promise.reject(new GitPathError("git_proxy_unpinned")),
  publish: () => Promise.reject(new GitPathError("git_proxy_unpinned")),
  readGrants: () => [],
};

/** The relay's 409 or 401: the cloud has ended or fenced the run, so nothing is reported (as for any stop reply). */
const isGitStop = (code: string): boolean => code === "git_stopped" || code === "git_revoked";

/** The runs that enter the public-push hook: a fresh executor run. A fix round updates a branch that already exists (a later change), and no other role pushes. */
const enters = (job: Job): boolean => job.role === "executor" && job.continues === null && (job.review ?? null) === null;

/**
 * The commit the run's public publish diffs from, recorded in the daemon's own memory before the agent can run. A fresh executor run: the commit it starts from. A fix round that carries
 * a signed `continues.base_sha`: that commit, which the cloud chose when it brought the branch up to date with its base. The checkout and the agent never pick it. Nothing else records one.
 */
/** FIXROUND-REPUBLISH (R2-c1): a fix round that carries the cloud's signed base also enters the hook, to replace the head of the public branch; the cloud tells the hook whether there is one (no token otherwise). */
const republishes = (job: Job): boolean => job.role === "executor" && job.continues !== null && job.continues.base_sha !== undefined && (job.review ?? null) === null;

/**
 * A fix round with no signed base: the cloud signs one only to update a public pull request that exists. When the item's first round never published (its check failed), this round is
 * the first that can, so it enters the hook too and the cloud decides (no token when it should not publish). Its diff base is read in the daemon, from the mirror, before the agent runs: the
 * merge-base of the branch tip with the default branch, a commit of the private default branch (not itself public) that no commit of the branch can be. What keeps private content out of the public change is the route's single commit on the public tip and its scans, not this base.
 */
const firstPublishes = (job: Job): boolean => job.role === "executor" && job.continues !== null && job.continues.base_sha === undefined && (job.review ?? null) === null;

const planeBaseOf = (job: Job, startedAt: string): string | undefined => (enters(job) ? startedAt : job.continues?.base_sha);

/** The merge-base of a branch tip with the default branch, from the daemon's mirror; undefined when it cannot be computed (the run then has no recorded base and the hook is not entered). */
const mergeBaseOf = async (git: GitPath, job: Job, tip: string): Promise<string | undefined> => (await git.checkBase?.(job, tip).catch(() => null)) ?? undefined;

const closedCheck = (summary = "", reason?: CheckNotRunReason, extra: Partial<CheckOutcome> = {}): CheckOutcome => ({ passed: false, body: { exit_code: null, duration_ms: 0, timed_out: false, skipped_tests: null, summary, ...(reason === undefined ? {} : { reason }) }, ...extra });

export function createJobHandler(deps: JobHandlerDeps): (claimed: Claimed) => Promise<JobResult> {
  const run = deps.runJobFn ?? runJob;
  const attempts = deps.doneAttempts ?? MAX_DONE_ATTEMPTS;

  const never = new AbortController().signal;

  /** The client as one run uses it: with a journal line for each answer to the run's end (`stepLog.ts`). Without `onStep` it is the client itself. */
  const observed = new Map<string, Pick<RunnerClient, "heartbeat" | "events" | "done">>();
  const clientOf = (runId: string): Pick<RunnerClient, "heartbeat" | "events" | "done"> => {
    const step = deps.onStep;
    if (step === undefined) return deps.client;
    let seen = observed.get(runId);
    if (seen === undefined) {
      seen = observedClient(deps.client, (line) => step(`fx-runner: run ${runId}: ${line}`));
      observed.set(runId, seen);
    }
    return seen;
  };

  /**
   * Builds the repo's dev shell outside the sandbox and hands its filtered environment to the job's grant (D#6 R7c). Called only for a job that carries
   * allowances. A fix round, and any commit that is not in the default branch's history, is skipped with a closed detail; so is every failure.
   */
  async function prepareNix(job: Job, git: GitPath, grant: JobAllowanceGrant, base: string, notes: string[]): Promise<void> {
    if (deps.nix === undefined) return;
    let result: NixResult;
    let fromDefault: NixFromDefault | undefined;
    try {
      const source: NixSource = git.nixSource === undefined ? { kind: "not_default_branch" } : await git.nixSource(job, base);
      if (source.kind === "flake") fromDefault = source.fromDefault;
      // A commit outside the default branch is built from its merge-base (D#6 C43-1); the job's own commit is never named to nix.
      result = await deps.nix.prepare({ approved: true, sha: fromDefault?.rev ?? base, source });
    } catch {
      // fx-swallow-ok: the step fails closed to "no dev shell"; the error text could hold a path
      result = { ok: false, skip: "nix_failed" };
    }
    if (!result.ok) return deps.onNixSkip?.(result.skip);
    grant.nixEnv = result.env;
    if (fromDefault === undefined) return;
    deps.onNixDetail?.("nix_from_default_branch");
    if (fromDefault.flakeChanged) {
      deps.onNixDetail?.("nix_flake_changed");
      notes.push(NIX_FLAKE_CHANGED_NOTE);
    }
  }

  /**
   * D#600 CX-3b. A first run of an executor gets the repository map of the commit it starts from, built here from the repo's mirror and carried in the
   * prompt; a fix round, a review and every other role get none (as on the cloud side). Every failure leaves the run without a map: it is never a
   * reason to refuse or delay a run. Nothing of the map leaves this machine but its byte count and sha256, in the ledger's `map` section.
   */
  async function prepareMap(job: Job, git: GitPath, base: string, held: { map?: { version: string; text: string } }): Promise<void> {
    if (job.role !== "executor" || job.continues !== null) return;
    if (git.repoMap === undefined) return deps.onRepoMapSkip?.("no_mirror");
    let map: { version: string; text: string } | null = null;
    try {
      map = await git.repoMap(job, base);
    } catch {
      // fx-swallow-ok: a map that cannot be built is left out; the error text could hold a path
      map = null;
    }
    if (map === null) return deps.onRepoMapSkip?.("unavailable");
    held.map = map;
  }

  /**
   * D#6 C44-4. For a test-running role the run says how the project was set up, as a cloud run does: nothing to install (`deps_none`), a fixed cause why it can never be
   * installed (`deps_yarn` and the rest), or the outcome of the install. In a repo with a lockfile: with no npm registry host in the job's domains the job still runs with one
   * fixed line (the install cannot download); with one, the runner installs on the host before the agent starts (`depsInstall.ts`, no repo code), marks `deps_installed` or
   * `deps_install_failed`, and the agent gets one fixed line. No outcome fails the run.
   *
   * `inVm`: the agent runs in a guest that gets the sources only, so an install on the host proves nothing about where it runs: it is not marked and not announced.
   */
  async function prepareDeps(job: Job, workspace: string, notes: string[], signal: AbortSignal, mark: (stage: DepsStage) => void, inVm: boolean): Promise<void> {
    if (!TEST_ROLES.has(job.role)) return;
    const found = await detectDeps(workspace);
    if (found === undefined) return;
    if (found.kind === "none") return mark("deps_none");
    if (found.kind === "cause") {
      mark(found.cause);
      notes.push(DEPS_FAILED_NOTE);
      return;
    }
    const domains = (job.sandbox_allowances?.entries ?? []).filter((entry) => entry.kind === "domain").map((entry) => entry.value);
    const registryHost = registryHostOf(domains);
    if (registryHost === undefined) {
      const detail = depsDetail({ role: job.role, workspace, domains });
      if (detail === undefined) return;
      deps.onDepsDetail?.(detail);
      mark("deps_install_failed"); // nothing can be installed, so a reviewer's pass from this run does not count
      notes.push(DEPS_REGISTRY_NOTE);
      return;
    }
    if (deps.depsInstall === undefined || deps.packageStoreRoot === undefined) return;
    let storeDir: string;
    try {
      storeDir = segmentUnder(deps.packageStoreRoot, storeKeyOf(job.repo));
    } catch (error) {
      // The sandbox refuses a job whose repo id is not one plain segment (`sandbox_allowance_forbidden`); nothing is installed for it.
      if (error instanceof NotAPlainSegment) return;
      throw error;
    }
    const outcome = await deps.depsInstall.run({ workspace, registryHost, storeDir, signal });
    if (outcome.kind === "none") return;
    if (outcome.kind === "refused") deps.onDepsDetail?.("deps_lockfile_refused");
    if (inVm && outcome.kind === "installed") return;
    mark(outcome.kind === "installed" ? "deps_installed" : "deps_install_failed");
    notes.push(outcome.kind === "installed" ? DEPS_INSTALLED_NOTE : DEPS_FAILED_NOTE);
  }

  /** A refusal made before anything is held: the one event is the only thing this run sends. */
  async function refuse(claimed: Claimed, reason: JobRefusal): Promise<JobResult> {
    await sendRunEndedAlone(clientOf(claimed.runId), deps.clock, claimed, endOfRefusal(reason), deps.shutdown ?? never);
    observed.delete(claimed.runId);
    return { status: "refused", reason };
  }

  /** Queues `run_ended` after everything else the run sent, and sends it: up to three tries while the lease holds. */
  async function reportEnd(lease: Lease, end: RunEnd): Promise<void> {
    lease.push(runEndedEvent((lease.highestSeq() ?? -1) + 1, deps.clock.now(), end));
    for (let attempt = 1; attempt <= RUN_ENDED_TRIES; attempt++) {
      await lease.flush();
      if (lease.ended() !== undefined || lease.pending() === 0) return;
      if (attempt < RUN_ENDED_TRIES) await deps.clock.sleep(RUN_ENDED_RETRY_MS * attempt, deps.shutdown ?? never);
    }
  }

  /**
   * One attempt, given `SHUTDOWN_REPORT_MS`. A reply that comes later is not waited for (the answer is `false`, and the caller closes the
   * lease without waiting for the send); the lease path covers a report that was lost.
   */
  async function reportShutdown(lease: Lease): Promise<boolean> {
    lease.push(runEndedEvent((lease.highestSeq() ?? -1) + 1, deps.clock.now(), { reason: "runner_shutdown" }));
    const limit = new AbortController();
    const finished = await Promise.race([lease.flush().then(() => true), deps.clock.sleep(SHUTDOWN_REPORT_MS, limit.signal).then(() => false)]);
    limit.abort();
    return finished;
  }

  return async (claimed) => {
    const verified = verifyJob(claimed.signedJob, deps.keyring, deps.clock.now(), deps.engine, { ...deps.identity, runId: claimed.runId, leaseGeneration: claimed.leaseGeneration });
    if (!verified.ok) {
      // One fixed line, no values: a binding refused only for its time points at this machine's clock.
      if (verified.clockHint === true) deps.onStep?.("fx-runner: a claimed job was refused for its time; this machine's clock may be off");
      return refuse(claimed, verified.reason);
    }
    const job = verified.job;
    // The signed job's own mode picks the path (C27 section 4.1); nothing on this machine can change it.
    const git: GitPath = job.mode === "verified" ? deps.gitA ?? UNPINNED_PATH : deps.git;
    // The reply's own run id must be the signed job's. The reply schema checks it as well; this is the second check.
    if (job.run_id !== claimed.runId) return refuse(claimed, "run_id_mismatch");

    const held: HeldSandbox = {};
    const ran = new AbortController();
    let takeoverOpen = true;
    let tookOver = false;
    /** Set when the cloud asks for the run to move (a heartbeat reply's `handoff`); ignored once the agent's run has ended. */
    let handoff: { deadline: Date } | undefined;
    // The first heartbeat and the first events batch are an interval away, so a run that is refused or repeated at once sends neither.
    const lease = startLease({ onHandoff: (deadline) => {
      // A check-only run is never moved: a move would push and report work that is not there, and drop the check's result. It finishes its check.
      if (!takeoverOpen || tookOver || handoff !== undefined || job.check_only !== undefined) return;
      handoff = { deadline };
      void interruptAgent();
    }, client: clientOf(claimed.runId), clock: deps.clock, runId: claimed.runId, leaseGeneration: claimed.leaseGeneration, ...(deps.heartbeatMs === undefined ? {} : { heartbeatMs: deps.heartbeatMs }), ...(deps.flushMs === undefined ? {} : { flushMs: deps.flushMs }), say: (line) => deps.onStep?.(`fx-runner: run ${claimed.runId}: ${line}`), ...(deps.activityFlushMs === undefined ? {} : { activityFlushMs: deps.activityFlushMs }) });
    const stopRun = deps.shutdown === undefined ? lease.signal : AbortSignal.any([lease.signal, deps.shutdown]);
    // One run, one `seq` line: the engine numbers its events from 0 on each start and the stage marks below are made here, so every event is
    // renumbered as it is queued (a stage mark sent before the engine starts would otherwise share its numbers).
    const next = (): number => (lease.highestSeq() ?? -1) + 1;
    const detach = deps.events.attach(claimed.runId, (event) => lease.push({ ...event, seq: next() }));
    const mark = (stage: "workspace_ready" | "cloned" | "base_updated" | DepsStage): void => lease.push({ seq: next(), ts: deps.clock.now().toISOString(), type: "stage", stage });
    let abandonSend = false;
    // D#587 B-5b item 6: a deploy-verifier job (the one kind that carries a browser method) is never run in a VM. That browser holds the person's sign-in state on this machine,
    // which a guest must never see, so such a job runs on the host sandbox as it always did; a microVM runner with no host sandbox wired refuses it (below).
    const onHost = isBrowserJobRole(job.role) || job.browser_method !== undefined;
    const vmRun = deps.engine === "microvm" && !onHost;
    /** The VM `runVmJob` made for this run: the agent step's port hands out this one (see `adoptedVm`). */
    const adopted: HeldSandbox = {};
    const baseSandbox: SandboxPort = onHost && deps.hostSandbox !== undefined ? deps.hostSandbox : vmRun && deps.vm !== undefined ? adoptedVm(deps.sandbox, { held: adopted, quiesce: deps.vm.quiesce }) : deps.sandbox;
    let usedPort: SandboxPort = baseSandbox;
    /** One journal line for this run (`stepLog.ts`). */
    const step: StepSink = (text) => deps.onStep?.(`fx-runner: run ${claimed.runId}: ${text}`);
    const watched = await deps.watch?.begin({ runId: claimed.runId, role: job.role, repo: `${job.repo.owner}/${job.repo.name}`, started: deps.clock.now(), ...(job.browser_method === undefined ? {} : { browserMethod: job.browser_method }) });
    watched?.onTakeOver(() => {
      if (!takeoverOpen) return;
      tookOver = true;
      void interruptAgent();
    });
    /**
     * SIGINT now (after the sandbox exists, if the request came first); if the agent has not ended its turn within the grace, its sandbox is stopped.
     * A take-over waits a bounded time for the sandbox; a handoff waits until the sandbox exists or the run ends, because its request arrives once
     * and setup (clone, deps, Nix shell) can take longer than any fixed wait.
     */
    async function interruptAgent(): Promise<void> {
      for (let waited = 0; held.handle === undefined && (handoff !== undefined || waited < 40) && !ran.signal.aborted; waited++) await deps.clock.sleep(250, ran.signal);
      const handle = held.handle;
      if (handle === undefined) return;
      await Promise.resolve(deps.interrupt?.(handle)).catch(() => undefined);
      await deps.clock.sleep(TAKEOVER_STOP_GRACE_MS, ran.signal);
      if (!ran.signal.aborted) await baseSandbox.stop(handle).catch(() => undefined);
    }
    let spillHeld: SpillHandle | undefined;
    /** True once this run's working copy source was handed to the microVM crossing: it is released when the run ends. */
    let bound = false;
    let vmMirror = "";
    /**
     * D#600 CX-4b: writes the job's spill files before anything else starts (no mirror fetch, no sandbox) and keeps the handle. True when the job has a spill and it could not be
     * made: with no spill root, a damaged root, a file that could not be written, or a marker with no text behind it. The run then ends and the agent never sees a dangling marker.
     */
    const spillFails = (): boolean => {
      if (job.spill === undefined) return false;
      try {
        if (deps.spillRoot === undefined) throw new SpillRefused();
        spillHeld = prepareSpill(deps.spillRoot, job.run_id, job.spill, job.task.prompt);
        return false;
      } catch (error) {
        if (!(error instanceof SpillRefused)) throw error;
        return true;
      }
    };
    // FU-318: this run's own directory is held from here to its end, and a resumed one is held before anything reads it; a directory the prune is removing is never resumed.
    const heldNames: string[] = [];
    const holdName = (name: string): boolean => {
      if (deps.liveWorkspaces === undefined) return true;
      if (!deps.liveWorkspaces.hold(name)) return false;
      heldNames.push(name);
      return true;
    };
    holdName(job.run_id);
    try {
      const started: { base?: string; updatedTo?: string } = {};
      const promptNotes: string[] = [];
      if (job.check !== undefined) promptNotes.push(checkNote(job.check, job.role));
      if (job.role === "executor" && job.check_only === undefined) promptNotes.push(ownLookNote(job.check !== undefined));
      const checkHeld: { outcome?: CheckOutcome } = {};
      const repoMapHeld: { map?: { version: string; text: string } } = {};
      const pinsHeld: { read?: JobPinsRead } = {};
      // D#6 RUNNER-CWD-1: what the workspace held right before the agent started, so the CLI's placeholders made during the run can be cleared before the check and the publish.
      let stubsBefore: StubBaseline | undefined;
      const clearStubs = (workspace: string): void => {
        if (stubsBefore !== undefined) clearCliStubs(workspace, stubsBefore);
      };
      let result: RunJobResult;
      let notReady: string | undefined;
      try {
        // An id the price table lacks is refused first, so a fix round with a bad hint starts no process, mirror fetch or ticketed session.
        // `runJob` keeps its own check for callers that do not come through here.
        if (cliModelFor(job, deps.run.defaultModel) === undefined) result = { status: "failed", reason: "model_unsupported" };
        else if (job.check_only === undefined && (notReady = deps.credentialsReady?.()) !== undefined) result = { status: "failed", reason: notReady };
        // A microVM run cannot start without its agent, so it never lists the capability and is never offered this.
        else if (job.check_only !== undefined && deps.engine === "microvm") result = { status: "failed", reason: "model_unsupported" };
        else if (deps.engine === "microvm" && onHost && deps.hostSandbox === undefined) result = { status: "failed", reason: "browser_not_connected" };
        // Bug 135 part 2: a no-checkout role (the researcher) runs only with its owner's opt-in, never in a microVM (which carries the repository in); refused before any workspace or process exists.
        else if (NO_CHECKOUT_ROLES.has(job.role) && (deps.researcherWeb?.() !== true || deps.engine === "microvm")) result = { status: "failed", reason: "researcher_web_off" };
        else if (isBrowserJobRole(job.role) && (notReady = deps.browserReady === undefined ? "browser_not_connected" : await deps.browserReady(job.browser_method)) !== undefined) result = { status: "failed", reason: notReady };
        else if (spillFails()) result = { status: "failed", reason: "context_spill_unwritable" };
        else {
          const noCheckout = NO_CHECKOUT_ROLES.has(job.role);
          if (!noCheckout) git.check(job, claimed);
          // A fix round resumes its kept session only when that workspace is exactly at the branch's tip after a fresh mirror sync; any other
          // workspace is left unused and the run starts fresh on the tip (C25 section 1.4). The decision is made here, before the run starts.
          const grant: JobAllowanceGrant | undefined = job.sandbox_allowances === undefined ? undefined : { entries: job.sandbox_allowances.entries, commandTimeoutS: job.sandbox_allowances.command_timeout_s, storeKey: storeKeyOf(job.repo) };
          let planSession = deps.run.planSession;
          // A check-only job starts from a clean copy, whatever session and workspace are kept for the branch.
          if (job.check_only !== undefined) { const fresh = { kind: "fresh", branch: job.continues?.branch ?? null } as const; planSession = () => fresh; }
          const wanted = job.continues === null || job.check_only !== undefined ? undefined : deps.run.planSession(job.continues);
          if (job.continues !== null && wanted?.kind === "resume" && !vmRun && deps.run.workspaces.owns(wanted.workspace) && !holdName(wanted.workspace.split(/[\\/]/).pop() ?? "")) {
            const fresh = { kind: "fresh", branch: job.continues.branch } as const;
            planSession = () => fresh;
          } else if (job.continues !== null && wanted?.kind === "resume" && !vmRun && deps.run.workspaces.owns(wanted.workspace)) {
            const resumed = await git.resume(job, claimed, wanted.workspace);
            if (resumed !== null) {
              started.base = resumed.base;
              // The branch was behind the default branch and the runner merged it in: the public diff starts from the commit that was merged in, not from the older base the cloud signed or the branch's old merge-base.
              if (resumed.updatedTo !== undefined) started.updatedTo = resumed.updatedTo;
              const resumedBase = resumed.updatedTo !== undefined && (planeBaseOf(job, resumed.base) !== undefined || firstPublishes(job)) ? resumed.updatedTo : planeBaseOf(job, resumed.base) ?? (firstPublishes(job) ? await mergeBaseOf(git, job, resumed.base) : undefined);
              if (deps.planePush !== undefined && resumedBase !== undefined) deps.planePush.baseLedger.record(claimed.runId, resumedBase);
              mark("workspace_ready");
              mark("cloned");
              if (resumed.updatedTo !== undefined) { mark("base_updated"); step(`branch brought up to date with the default branch (${resumed.updatedTo})`); }
              // The resumed session gets the same dev shell a fresh start would (same step, same skips), built at the resumed head.
              if (grant !== undefined) await prepareNix(job, git, grant, resumed.base, promptNotes);
              await prepareDeps(job, wanted.workspace, promptNotes, stopRun, mark, vmRun);
              stubsBefore = stubBaseline(wanted.workspace);
            }
            else {
              const fresh = { kind: "fresh", branch: job.continues.branch } as const;
              planSession = () => fresh;
            }
          }
          // A fix round in a microVM starts a new VM (its own sandbox name), which holds no earlier session or working copy: it starts fresh from the branch's tip, the way a resume
          // after an eviction does. Only a start that is NOT the first one of the same run reopens the guest's copy (the repair turn, a start after a stop).
          if (vmRun && job.continues !== null) {
            const fresh = { kind: "fresh", branch: job.continues.branch } as const;
            planSession = () => fresh;
          }
          const fill = async (workspace: string): Promise<void> => {
            // The job is verified, the sandbox gate has passed and the workspace directory exists; the mirror checkout comes next.
            mark("workspace_ready");
            // Bug 135 part 2: the researcher's workspace stays the empty directory the store made (no clone, map, pins, dev shell or install).
            if (noCheckout) return;
            const prepared = await git.prepare(job, claimed, workspace);
            if (stopRun.aborted) throw new GitPathError("git_stopped");
            // The head at the claim, not at the order: the branch was fetched just now, and a check of any other commit would answer nothing that was asked.
            if (job.check_only !== undefined && (await git.tip?.(job, workspace)) !== job.check_only.head_sha) throw new GitPathError("head_moved");
            started.base = prepared.base;
            if (prepared.updatedTo !== undefined) started.updatedTo = prepared.updatedTo;
            // The start commit is recorded here, in the daemon's own memory, before the agent can run: the run-end hook reads this and never the checkout.
            const planeBase = prepared.updatedTo !== undefined && (planeBaseOf(job, started.base) !== undefined || firstPublishes(job)) ? prepared.updatedTo : planeBaseOf(job, started.base) ?? (firstPublishes(job) ? await mergeBaseOf(git, job, started.base) : undefined);
            if (deps.planePush !== undefined && planeBase !== undefined) deps.planePush.baseLedger.record(claimed.runId, planeBase);
            mark("cloned");
            if (prepared.updatedTo !== undefined) { mark("base_updated"); step(`branch brought up to date with the default branch (${prepared.updatedTo})`); }
            await prepareMap(job, git, started.base, repoMapHeld);
            // D#600 CX-5c2: the job's pins, read from the checkout just made (at the start commit) before the agent can touch it. Never a reason to refuse the run.
            pinsHeld.read = await readJobPins(job, workspace);
            // D#6 R7c: the repo's Nix dev shell, only for a job with signed, approved allowances. A skip or a failure leaves the job without one.
            if (grant !== undefined) await prepareNix(job, git, grant, started.base, promptNotes);
            await prepareDeps(job, workspace, promptNotes, stopRun, mark, vmRun);
            stubsBefore = stubBaseline(workspace);
            // A cancel or a daemon stop seen while the workspace was being set up ends the job here: the install and the clone report it as a
            // soft outcome (the install says `aborted`), and without this the agent would start on a run the cloud already closed.
            if (stopRun.aborted) throw new GitPathError("git_stopped");
          };
          // A microVM reads nothing of this machine's: the repository goes in as an archive (`deps.vm`), so the mirror's objects directory is no grant for it.
          if (vmRun && deps.vm === undefined) throw new GitPathError("workspace_failed");
          if (vmRun && deps.vm !== undefined) {
            const vm = deps.vm;
            const mirror = git.mirrorDir?.(job);
            if (mirror === undefined || git.tip === undefined) throw new GitPathError("workspace_failed");
            const tipOf = git.tip.bind(git);
            vm.crossing.bind(job.run_id, {
              startCommit: async (hostWorkspace) => {
                const tip = await tipOf(job, hostWorkspace);
                if (tip === null || !FULL_COMMIT_ID.test(tip)) throw new GitPathError("workspace_failed");
                return tip;
              },
              archive: (commit) => vm.archive(mirror, commit),
            });
            vmMirror = mirror;
            bound = true;
          }
          const granted = vmRun || noCheckout ? baseSandbox : withReadGrants(baseSandbox, git.readGrants(job));
          const withGrants = grant === undefined ? granted : withAllowances(granted, grant);
          const spilled = withSpillDir(withExcludes(withGrants, job.excludes), spillHeld?.dir);
          const narrow = deps.onStep === undefined ? spilled : narrated(spilled, step, journalSecrets(deps.run.credentials), deps.checkHome ?? journalHome());
          // A sentence about this machine from the check step: the runner's own log only, the home directory redacted.
          const stepDetail = (detail: string): void => step(`check not run: ${JSON.stringify(describeThrown(detail, journalSecrets(deps.run.credentials), deps.checkHome ?? journalHome()))}`);
          // The network rules the agent's VM ran under: the check's fresh VM gets the same ones (TL ruling 12).
          let vmNetwork: NetworkRule[] = [];
          const allowed = vmRun ? rememberingNetwork(narrow, (rules) => void (vmNetwork = rules)) : narrow;
          usedPort = allowed;
          /**
           * Every host step after the agent, up to (not including) the approved check. It returns the check to run, or undefined when there is none (the outcome is then already in `checkHeld`).
           * An OS-sandbox run runs the returned check at once (`afterAgent`). A microVM run reaches here through the host_apply step of runVmJob, after the agent's commits were read out of its
           * guest and brought into the host copy (D#587 B-5b), and runs the check in the fresh VM `runVmJob` makes for it: the agent's VM is already quiesced and stopped.
           */
          /** True when the host working copy is exactly the commit the survey started from: no commit, no changed tracked file, no new file. A read that cannot say is "no" (fail closed). */
          const surveyWorkspaceUntouched = async (workspace: string): Promise<boolean> => {
            if (started.base === undefined) return false;
            clearStubs(workspace);
            try {
              const changed = await deps.changedFiles?.(workspace, started.base);
              const tip = git.tip === undefined ? started.base : await git.tip(job, workspace);
              return changed !== undefined && changed !== null && changed.length === 0 && tip === started.base;
            } catch {
              // fx-swallow-ok: a listing that threw (the repository folder's shape was refused) is not a clean working copy; the closed refusal is the report
              return false;
            }
          };
          const hostSteps = async (sandboxHandle: SandboxHandle, workspace: string): Promise<((checkVm?: SandboxHandle) => Promise<void>) | undefined> => {
            let agentStopFailed = false;
            // Before the check's before-and-after comparison of the protected files, so a placeholder is neither checked nor reported as a change.
            clearStubs(workspace);
            // The agent could not touch the lockfile; the runner does it, so the check's frozen install and the published change both see a lockfile that matches the manifests.
            // Note: `clearStubs(workspace)` above runs once BEFORE `stop()`. It is a host-side unlink of the sandbox's placeholders, not a git call; a second clear runs after the stop.
            // A confined read-only role (the claim verifier, the discovery analyst) cannot change a file, so there is no manifest edit to bring the lockfile up to date for.
            const syncsLockfile = deps.lockfileSync !== undefined && started.base !== undefined && job.check_only === undefined && !CONFINED_READ_ROLES.has(job.role);
            // The agent's process tree must be gone before the runner reads or writes the workspace on the host (the lockfile update, the check's reads): its hook fires on the
            // result event, and a tool call's background process may still be running (CWE-367). `stop` ends the whole group and waits; the sandbox itself stays, so the check
            // below still launches under its rules. It runs for the check whether or not a lockfile update is wired.
            if (syncsLockfile || job.check !== undefined) {
              // A microVM's agent was ended by `runVmJob`'s steps (and its VM stopped) before this runs: there is no agent here to stop.
              const ended = await (vmRun ? Promise.resolve() : allowed.stop(sandboxHandle)).then(() => true, () => false);
              if (!ended) {
                agentStopFailed = true;
                if (syncsLockfile) step("lockfile update ended (not run: the agent could not be stopped)");
              } else {
                // A process of the stopped tree may have made a placeholder after the first clear.
                clearStubs(workspace);
                if (syncsLockfile && deps.lockfileSync !== undefined && started.base !== undefined) {
                  const domains = (job.sandbox_allowances?.entries ?? []).filter((entry) => entry.kind === "domain").map((entry) => entry.value);
                  const synced = await deps.lockfileSync.run({ workspace, base: started.base, registryHost: registryHostOf(domains), signal: stopRun }).catch(() => undefined);
                  if (synced === undefined) step("lockfile update ended (lockfile_sync_failed)");
                  else if (synced.kind !== "none") step(`lockfile update ended (${synced.kind}${synced.kind === "failed" ? `: ${synced.why}` : synced.kind === "refused" ? `: ${synced.reason}${synced.check === undefined ? "" : `, check: ${synced.check}`}` : ""})`);
                }
              }
            }
            const check = job.check;
            if (check === undefined) return;
            const closed = closedCheck;
            // The agent may still be alive: the check's reads of the workspace on the host (and the check itself) are not run beside it.
            if (agentStopFailed) {
              checkHeld.outcome = closed("the check was not run: the agent could not be stopped", "agent_not_stopped"); step("check not run (agent_not_stopped)");
              return;
            }
            // D#6 RUNNER-CHECK-SKIP-NO-COMMIT: a fix round (a branch it continues) whose workspace HEAD is still the exact commit it started from added no commit, and the cloud will end it on its own
            // no-commit path whatever a check says, so the check (up to its time limit) is not spent. Compared by full commit id, the tip read from a snapshot the daemon made (never the agent's `.git`). A
            // build, a round brought up to date with the default branch (its merge commit is a new tip) and a tip that cannot be read all run the check as before. The reason is a hint, never a pass.
            if (job.continues !== null && job.fix_round_kind === "review_fix" && started.base !== undefined && started.updatedTo === undefined && git.tip !== undefined) {
              const tip = await git.tip(job, workspace).catch(() => null);
              if (tip !== null && FULL_COMMIT_ID.test(tip) && tip === started.base) {
                checkHeld.outcome = closed("the check was not run: the agent made no commit on this round", "no_change"); step("check not run (no_change)");
                return;
              }
            }
            // A check that needs the dev shell is not run without one, and never passes by default.
            if (check.dev_shell && grant?.nixEnv === undefined) {
              checkHeld.outcome = closed("", undefined, { noDevShell: true }); step("check not run (check_no_dev_shell)");
              return;
            }
            // D#587 B-5b, TL ruling 12: the approved check never runs in the guest the agent controlled (it has passwordless sudo there, so a verdict taken there is the agent's own). A VM run's
            // check runs in a FRESH VM (`deps.vm.freshCheck`) given the archive of the host's new tip, after the agent's commits were brought back and checked and every step above ran on that
            // host copy; the host reads the verdict. An OS-sandbox run's check is the host step, as before. Without the way to run it, the check is closed (`not_set_up`), never passed.
            const { checkStep, checkLaunch, baseFile } = deps;
            const freshCheck = vmRun ? deps.vm?.freshCheck : undefined;
            if (baseFile === undefined || started.base === undefined || (vmRun ? freshCheck === undefined : checkStep === undefined || checkLaunch === undefined)) {
              checkHeld.outcome = closed("the check was not run: it is not set up on this runner", "not_set_up"); step("check not run (not_set_up)");
              return;
            }
            // The files the check names are pinned to the merge-base of the branch tip with the default branch, read from the runner's mirror; without one the check fails.
            const mirror = git.mirrorDir?.(job);
            // A branch the runner brought up to date is pinned to the default-branch commit it merged in: the merge-base with the mirror's HEAD would still be the older one if the branch has not been pushed yet.
            const pin = mirror === undefined ? null : started.updatedTo ?? (await git.checkBase?.(job, started.base).catch(() => null));
            if (mirror === undefined || pin === null || pin === undefined) {
              checkHeld.outcome = closed("the check was not run: the default branch's copy of its files could not be found", "base_missing"); step("check not run (base_missing)");
              return;
            }
            // D#6 SCOPE-IN-JOB: a job that carries the Spec's file list tests the files this run changed (against the same merge-base the check is pinned to) with the shared matcher before it spends a
            // check on them. Any file outside the list: the check is not run, the branch is pushed below as for any run, and the cloud, which judges the pull request itself, is told the count only. Anything the
            // runner cannot read (no list it understands, no listing) is not a verdict: the check runs as it did before the field existed.
            // #751: a changed generated file (the OpenAPI document and client beside a route) is lifted out of that count only when a fresh run of its generators on this workspace, under the check's own
            // sandbox rules and time limit, reproduces it byte for byte. The files vouched for are named on `done` beside a passing check; a run without a pass vouches for nothing.
            const generate = async (argv: readonly string[]): Promise<boolean | GeneratorFailure> => {
              // A VM run's generators would run in a VM whose output stays there, so nothing could be set beside the host's files: such a run vouches for no generated file (closed, never lifted).
              if (vmRun || checkStep === undefined || checkLaunch === undefined) return "refused";
              const ran = await checkStep({ check: { argv: [...argv], dev_shell: check.dev_shell, timeout_s: check.timeout_s }, workspace, base: pin, baseDir: mirror, launch: (a, devShell) => checkLaunch(sandboxHandle, a, devShell), baseFile, home: deps.checkHome, signal: stopRun });
              if (ran.localDetail !== undefined) stepDetail(ran.localDetail);
              if (ran.passed) return true;
              return ran.body.timed_out ? "timeout" : ran.body.exit_code === null ? "refused" : "nonzero";
            };
            const rules = job.scope === undefined ? [] : await readDerivedRules(baseFile, mirror, pin);
            const outsideNames: string[] = [];
            const verdict = await scopeVerdict({ onOutside: (names) => { outsideNames.splice(0, outsideNames.length, ...names); }, scope: job.scope, changedFiles: deps.changedFiles, workspace, base: pin, rules, verifyDerived: deps.headBlob === undefined || deps.indexHidesChanges === undefined ? undefined : (rules, paths, changedNow, note) => verifyDerivedOutputs({ workspace, rules, paths, run: generate, ...(note === undefined ? {} : { note }), dirty: async () => deps.changedFiles!(workspace, "HEAD"), changed: changedNow, headBlob: async (relative) => deps.headBlob!(workspace, relative), hidden: async () => deps.indexHidesChanges!(workspace) }) });
            const outside = verdict === null ? null : verdict.outside;
            if (verdict !== null && verdict.derivedFresh.length > 0) step(`generated files checked against a fresh run (${String(verdict.derivedFresh.length)} equal)`);
            const notLifted = verdict?.derivedWhy === undefined ? "" : `generated files not lifted (rules ${String(verdict.derivedWhy.rules)}, candidates ${String(verdict.derivedWhy.candidates)}, reason ${verdict.derivedWhy.reason})`;
            if (notLifted !== "" && outside !== null && outside > 0) step(notLifted);
            if (outside !== null && outside > 0) {
              // Bug 150: the out-of-scope paths with their change kind ride on the summary, so the cloud can tell a modified test file from anything else. A kinds read that fails names nothing (the line then only counts).
              const kinds = deps.changeKinds === undefined ? null : await deps.changeKinds(workspace, pin).catch(() => null);
              checkHeld.outcome = closed(`the check was not run: ${String(outside)} changed ${outside === 1 ? "file is" : "files are"} outside the Spec's file list\n${outOfScopeFilesLine(outsideNames, kinds)}`, "out_of_scope"); step(`check not run (out_of_scope, ${String(outside)} ${outside === 1 ? "file" : "files"})`);
              return;
            }
            return async (checkVm) => {
              step(`check started (time limit ${String(check.timeout_s)} s)`);
              try {
                if (vmRun && freshCheck !== undefined && checkVm !== undefined) {
                  // the tip is read by the host the way the push reads it, from the host copy the verified bundle was brought into
                  const tip = await git.tip?.(job, workspace).catch(() => null);
                  checkHeld.outcome = tip === undefined || tip === null || !FULL_COMMIT_ID.test(tip)
                    ? closed("the check was not run: the new tip could not be read", "start_failed")
                    : await freshCheck({ runId: job.run_id, check, repoDir: workspace, tip, baseFile: (relative) => baseFile(mirror, pin, relative), networkPolicy: vmNetwork, signal: stopRun }, checkVm);
                } else {
                  checkHeld.outcome = await checkStep!({ check, workspace, base: pin, baseDir: mirror, launch: (argv, devShell) => checkLaunch!(sandboxHandle, argv, devShell), baseFile, home: deps.checkHome, signal: stopRun });
                }
                if (checkHeld.outcome.passed && verdict !== null && verdict.derivedFresh.length > 0) checkHeld.outcome = { ...checkHeld.outcome, body: { ...checkHeld.outcome.body, derived_fresh: verdict.derivedFresh } };
                if (checkHeld.outcome.localDetail !== undefined) stepDetail(checkHeld.outcome.localDetail);
                const body = checkHeld.outcome.body;
                step(`check ended (exit ${body.exit_code === null ? "none" : String(body.exit_code)}, ${String(body.duration_ms)} ms, timed_out ${String(body.timed_out)}${stopRun.aborted ? ", stopped" : ""}${body.reason === undefined ? "" : `, ${closedWord(body.reason)}`})`);
              } catch {
                // fx-swallow-ok: a check step that threw did not pass; the error text could hold a path
                checkHeld.outcome = closed("the check was not run: it is not set up on this runner", "not_set_up");
                step("check ended (not run: it is not set up on this runner)");
              }
            };
          };
          const afterAgent = async (sandboxHandle: SandboxHandle, workspace: string): Promise<void> => {
            // D#845 ON-10c: a survey has no check, no lockfile and nothing to push: once its agent is gone, the working copy must be exactly what it started as.
            if (job.role === SURVEY_ROLE) {
              if (!(await allowed.stop(sandboxHandle).then(() => true, () => false))) throw new SurveyRefusal("agent_exit");
              if (!(await surveyWorkspaceUntouched(workspace))) throw new SurveyRefusal("workspace_written");
              return;
            }
            await (await hostSteps(sandboxHandle, workspace))?.();
          };
          const runOptions: RunJobDeps = { ...deps.run, onStep: step,promptNotes: () => promptNotes, repoMap: () => repoMapHeld.map, pinned: () => pinsHeld.read?.items, ...(spillHeld === undefined ? {} : { taskPrompt: spillHeld.rewrite }), planSession, workspaces: filledWith(deps.run.workspaces, fill), sandbox: stopOnAbort(allowed, stopRun, held), ledger: deps.ledger };
          const vm = vmRun ? deps.vm : undefined;
          if (vm === undefined) result = withAnswerFile(job, await run(job, { ...runOptions, afterAgent }), deps.verifyAnswer, claimed.runId);
          else {
            // D#587 B-5b-3c-ii (TL ruling 22): `runVmJob` is the one orchestrator of a VM job. The agent step is `runJob` over the VM it made; it makes, stops and deletes both VMs, wipes the token
            // and reads the agent's commits out in between, and ends them on every way out. The bundle, the host steps and the check are its steps; nothing of that is left to `runJob`.
            const life = vm.lifecycle;
            const names = { agent: `rn-${job.run_id}`, check: `rc-${job.run_id}` };
            const handleOf = (name: string): SandboxHandle => ({ runId: "", sandboxName: name, sessionId: "" });
            let agent: RunJobResult | undefined;
            let agentRun: Promise<RunJobResult> | undefined;
            const outcome = await runVmJob<RunJobResult, { bundle: Buffer; base: string } | null, ((checkVm?: SandboxHandle) => Promise<void>) | undefined, void>({
              names,
              port: typeof life.port === "function" ? life.port({ timeoutMs: wallClockFor(job.role, deps.run.wallClockMs) + SANDBOX_MARGIN_MS, runId: claimed.runId }) : life.port,
              registry: life.registry,
              caps: life.caps,
              request: life.request,
              readMemAvailableBytes: life.readMemAvailableBytes,
              needsToken: life.token?.needed(job) === true,
              token: life.token?.slot(names.agent),
              // resume is not wired (a fix round starts a fresh VM), so a VM kept stopped would only leak: the agent's VM is deleted when the job ends
              keepAgentVm: false,
              signal: stopRun,
              operatorLine: (line) => step(line),
              log: (event) => { if (event.phase === "fail") step(`microVM step failed (${event.step})`); },
              steps: {
                // The working copy crosses at the agent's start (the crossing bound for this run above); this step is the check that it was bound.
                workspaceIn: async () => {
                  if (!bound) throw new StepRefusal("workspace_failed");
                },
                runAgent: async (name) => {
                  adopted.handle = handleOf(name);
                  // `persistentSandbox` here only tells `runJob` not to stop the VM when it ends (`runVmJob` ends it); the VM was made by `runVmJob`, so the flag is read by nothing else
                  const ended = await (agentRun = run(job, { ...runOptions, persistentSandbox: true }));
                  agent = ended;
                  // the agent's process tree ends before the token is wiped and the bundle is read; a stop that fails is the step's failure
                  const quiet = vm.quiesce(adopted.handle);
                  if (ended.status !== "done") {
                    await quiet.catch(() => undefined); // fx-swallow-ok: the VM is deleted next whatever this said; the agent's own result is what the job reports
                    throw new StepRefusal(ended.status === "failed" && CLOSED_WORD.test(ended.reason) ? ended.reason : ended.status === "failed" ? "agent_exit" : ended.status);
                  }
                  await quiet;
                  return ended;
                },
                bundleOut: async (name) => {
                  try {
                    return await vm.crossing.collect(job.run_id, await vm.guestOf(handleOf(name)));
                  } catch (error) {
                    throw refusalOf(error, "vm_workspace_failed");
                  }
                },
                hostApply: async (collected) => {
                  if (agent?.status !== "done") throw new StepRefusal("vm_workspace_failed");
                  // D#845 ON-10c: a survey that committed anything in its guest is refused here, and its bundle is never applied: the host copy is not touched for this role.
                  if (job.role === SURVEY_ROLE) {
                    if (collected !== null) throw new StepRefusal("workspace_written");
                    return undefined;
                  }
                  try {
                    if (collected !== null) {
                      const applied = await vm.apply({ bundle: collected.bundle, base: collected.base, mirrorDir: vmMirror, workspace: agent.workspace });
                      step(`microVM commits brought in (${String(applied.commits)})`);
                    }
                    return await hostSteps(adopted.handle as SandboxHandle, agent.workspace);
                  } catch (error) {
                    throw refusalOf(error, "vm_workspace_failed");
                  }
                },
                needsCheck: (go) => go !== undefined,
                runCheck: async (name, go) => {
                  await go?.(handleOf(name));
                },
              },
            });
            // a stop or a cancel ended the agent's VM under the agent step: it has unwound, or is given a moment to, before its result is read
            if (agentRun !== undefined) await Promise.race([agentRun.catch(() => undefined), deps.clock.sleep(AGENT_UNWIND_MS, never)]); // fx-swallow-ok: the agent step's own outcome is read below
            if (outcome.record.teardownIncomplete) step("microVM teardown incomplete (a leftover is kept for the reaper)");
            const ended: RunJobResult | undefined = agent;
            if (outcome.ok && ended !== undefined) result = withAnswerFile(job, ended, deps.verifyAnswer, claimed.runId);
            // A VM that may still hold the token, or is still running, ends the job `vm_teardown_incomplete` whatever the agent's own reason was (criterion 24): the leftover must show in
            // the job's result, not only in the operator's journal. The agent's reason is kept only when teardown completed.
            else if (!outcome.ok && outcome.teardownIncomplete) result = { status: "failed", reason: "vm_teardown_incomplete", ...(ended?.status === "done" ? { workspace: ended.workspace } : {}) };
            else if (!outcome.ok && ended !== undefined && ended.status !== "done") result = ended;
            else {
              const code = outcome.ok ? "vm_teardown_incomplete" : outcome.code;
              const failedStep: VmStep = outcome.ok ? "teardown" : outcome.step;
              const reason = VM_START_STEPS.has(failedStep) ? "sandbox_unavailable" : code === "vm_workspace_failed" ? "workspace_failed" : code;
              result = { status: "failed", reason, ...(ended?.status === "done" ? { workspace: ended.workspace } : {}) };
            }
          }
        }
      } catch (error) {
        // The workspace could not be made, or the job is not one this path pushes. Only the closed code is kept: an error text could hold a path or a remote.
        if (!(error instanceof GitPathError)) throw error;
        result = { status: "failed", reason: error.code };
      }
      if (result.status === "duplicate") {
        // A ledger that refused because it could not record the id (damaged file, failed write) has not seen this job before, so it is
        // not a repeat: nothing is sent, and the lease path decides, as it did before the report existed.
        if (deps.ledger.has?.(job.job_id) === false) return { status: "unrecorded" };
        await reportEnd(lease, endOfRefusal("duplicate_job"));
        return { status: "duplicate" };
      }
      if (result.status === "refused") {
        await reportEnd(lease, endOfRefusal(result.reasons[0]!));
        return { status: "refused", reason: result.reasons[0]! };
      }
      takeoverOpen = false;
      ran.abort();
      // The owner took the run over: no push, no result. The sandbox is down already (runJob stops it), so only the record is left to send.
      if (tookOver && watched !== undefined && (result.status === "done" || result.status === "failed")) return await recordTakeover(claimed, lease, watched, result.status === "done" ? result.sessionId : undefined);
      const ended = lease.ended();
      if (ended !== undefined) return stoppedBy(ended);
      if (stopRun.aborted) {
        abandonSend = !(await reportShutdown(lease));
        return { status: "aborted" };
      }
      // The cloud asked for the run to move and the agent has been stopped: checkpoint, push, and say `handed_off`. A run that never got a workspace
      // and a base (a setup failure) has nothing to hand off and is reported as the failure it is.
      if (handoff !== undefined && result.workspace !== undefined && started.base !== undefined) {
        const handed = await handOff({ claimed, job, lease, git, sandbox: usedPort, stopRun, workspace: result.workspace, base: started.base, sessionId: result.status === "done" ? result.sessionId : undefined, deadline: handoff.deadline, clearStubs });
        if (handed.status === "aborted") abandonSend = !(await reportShutdown(lease));
        return handed;
      }
      if (result.status === "failed") {
        // The events the run queued go first, so `run_ended` is the last thing the cloud hears. A stop on that flush ends the report.
        await lease.flush();
        const stopped = lease.ended();
        if (stopped !== undefined) return stoppedBy(stopped);
        if (isGitStop(result.reason)) return { status: "stopped", reason: "lease_lost" };
        // A credential mismatch ends the run on its own event; the engine has queued it, so nothing more is sent for it.
        const end = lease.saw("credential_mismatch") ? null : endOfFailure(result.reason, undefined, result.reason === "resource_limit" && deps.sendMemoryLimit?.() === true ? deps.memoryLimitBytes?.(claimed.runId) : undefined);
        if (end !== null) await reportEnd(lease, end);
        return { status: "failed", reason: result.reason };
      }
      let published: Published = { pushed: false };
      try {
        // Bug 135 part 2: a no-checkout role has no start commit and nothing to publish.
        if (!NO_CHECKOUT_ROLES.has(job.role) && job.check_only === undefined) {
          if (started.base === undefined) throw new GitPathError("push_failed");
          clearStubs(result.workspace);
          published = await git.publish(job, claimed, result.workspace, started.base, () => lease.ended() !== undefined);
        }
      } catch (error) {
        if (!(error instanceof GitPathError)) throw error;
        await lease.flush();
        const stopped = lease.ended();
        if (stopped !== undefined) return stoppedBy(stopped);
        if (isGitStop(error.code)) return { status: "stopped", reason: "lease_lost" };
        await reportEnd(lease, endOfFailure(error.code, error.sizeMb)!);
        return { status: "failed", reason: error.code };
      }
      // A check that did not pass: the branch is on the run branch for the fix round (pushed above), the public-push hook is not entered, and the run ends `check_failed`.
      // `done` still goes, carrying the check result, so the cloud records what ran (the run is already ended by `run_ended`, which the cloud may answer with a stop).
      // A job with a check always has an outcome here; if the hook never recorded one, that is a failure, not a pass.
      // What the runner knows about the context it loaded, for the ledger: the repository map's size and hash, and the pinned files' sections and reasons. The same on every way a run ends.
      const ledgerSections = (): ContextSection[] => [...(repoMapHeld.map === undefined ? [] : [{ code: "map" as const, ...repoMapDigest(repoMapHeld.map.text), trimmed_bytes: 0 }]), ...(pinsHeld.read === undefined ? [] : pinLedgerSections(pinsHeld.read))];
      // D#519 MQ4-e2-c1: only a job whose signed form carried `conflict_round` attests, and only when the round pushed a head; a job without the key sends nothing new.
      const conflictMirror = job.conflict_round !== undefined && published.pushed ? git.mirrorDir?.(job) : undefined;
      const conflictAttest = job.conflict_round !== undefined && published.pushed && conflictMirror !== undefined ? await deps.conflictAttest?.({ mirrorDir: conflictMirror, head: published.sha, jobId: job.job_id, round: job.conflict_round }) : undefined;
      const checked = checkHeld.outcome ?? (job.check === undefined ? undefined : closedCheck("the check was not run", "other"));
      // D#6 RUNNER-CHECK-SKIP-NO-COMMIT: a round that added no commit, whose check was skipped for that, is not a failed check: no `check_failed` end is reported, the hook and `done` go as for any run that
      // pushed nothing, and `done` carries the closed reason so the cloud takes its no-commit path. If a commit was pushed after all, the skipped check is a check that did not pass, as before.
      const noChange = checked?.body.reason === "no_change" && !published.pushed;
      // The check's result names the commit this run published, so that the cloud can hold or clear that commit and no other. Nothing published: none.
      const ranOn = published.pushed ? published.sha : job.check_only?.head_sha;
      const checkBody = checked === undefined ? undefined : ranOn !== undefined ? { ...checked.body, commit: ranOn } : checked.body;
      if (checked !== undefined && !checked.passed && !noChange) {
        await lease.flush();
        const stoppedAtCheck = lease.ended();
        if (stoppedAtCheck !== undefined) return stoppedBy(stoppedAtCheck);
        await reportEnd(lease, { reason: "check_failed", ...(checked.noDevShell === true ? { detail: "check_no_dev_shell" as const } : {}) });
        const sentFailed = await sendDone(claimed, result, lease, ledgerSections(), checkBody, conflictAttest);
        if (sentFailed.status === "aborted") abandonSend = !(await reportShutdown(lease));
        return sentFailed;
      }
      // The run-end hook for a paired repository (D#598 P1f-3). Its calls need the live lease, so it runs before `done`. It never fails the run: an
      // unexpected error is the closed outcome `failed`, and a cloud that ended the run ends this one too.
      const mirrorDir = deps.planePush !== undefined && !NO_CHECKOUT_ROLES.has(job.role) && (enters(job) || republishes(job) || (firstPublishes(job) && deps.planePush.baseLedger.read(claimed.runId) !== undefined)) ? git.mirrorDir?.(job) : undefined;
      // A run the cloud has already ended, or a daemon that is shutting down, asks for nothing: the hook's first call would be a token request.
      if (deps.planePush !== undefined && mirrorDir !== undefined && job.check_only === undefined && lease.ended() === undefined && !stopRun.aborted) {
        const outcome = await deps.planePush
          .run({ runId: claimed.runId, leaseGeneration: claimed.leaseGeneration, repo: { owner: job.repo.owner, name: job.repo.name }, mirrorDir, privateHead: published.pushed ? published.sha : firstPublishes(job) ? started.base : undefined, ...(!published.pushed && republishes(job) ? { tipHead: started.base } : {}), signal: stopRun })
          .catch((): PlanePushOutcome => ({ kind: "failed" }));
        if (outcome.kind === "stopped") return { status: "stopped", reason: outcome.reason };
      }
      await lease.flush();
      // A stop reply (to anything sent so far, the flush included) ends the run: `done` is not sent for it.
      const stoppedAfterPush = lease.ended();
      if (stoppedAfterPush !== undefined) return stoppedBy(stoppedAfterPush);
      const sent = await sendDone(claimed, result, lease, ledgerSections(), checkBody, conflictAttest);
      if (sent.status === "aborted") abandonSend = !(await reportShutdown(lease));
      return sent;
    } finally {
      for (const name of heldNames) deps.liveWorkspaces?.release(name);
      ran.abort();
      observed.delete(claimed.runId);
      detach();
      if (bound) deps.vm?.crossing.unbind(job.run_id);
      // The run's spill files go with the run, on every way out; a directory that is not the one made is left alone.
      if (spillHeld !== undefined) try { removeSpill(spillHeld); } catch { /* fx-swallow-ok: a refused or failed removal leaves the daemon's own directory, cleared the next time this run id is seen */ }
      deps.planePush?.baseLedger.forget(claimed.runId);
      await lease.close({ abandon: abandonSend });
      await watched?.finish();
    }
  };

  /**
   * The handoff (D#599 HO-3). The agent is already stopped. One resume with the constant checkpoint prompt, cut off `HANDOFF_PUSH_MARGIN_MS` before the
   * deadline; then the push; then one `run_ended` `handed_off`: `pushed`, `push_failed` (the push was refused or failed) or `deadline` (no time was left
   * to push). Past the deadline the cloud has fenced this side, so nothing is pushed then. Nothing from the note is sent.
   */
  async function handOff(input: { claimed: Claimed; job: Job; lease: Lease; git: GitPath; sandbox: SandboxPort; stopRun: AbortSignal; workspace: string; base: string; sessionId: string | undefined; deadline: Date; clearStubs: (workspace: string) => void }): Promise<JobResult> {
    const { claimed, job, lease, deadline } = input;
    const sessionId = input.sessionId ?? deps.sessionOfRun?.(claimed.runId);
    const turnMs = Math.min(deadline.getTime() - deps.clock.now().getTime() - HANDOFF_PUSH_MARGIN_MS, CHECKPOINT_MAX_TURN_MS);
    let note: CheckpointNote | undefined;
    if (sessionId !== undefined && turnMs > 0) {
      const limit = new AbortController();
      void deps.clock.sleep(turnMs, limit.signal).then(() => limit.abort());
      try {
        note = (await runCheckpointTurn({ job, sandbox: input.sandbox, credentials: deps.run.credentials, envOptions: deps.run.envOptions, defaultModel: deps.run.defaultModel, workspace: input.workspace, sessionId, signal: AbortSignal.any([input.stopRun, limit.signal]), limitMs: turnMs, onStep: (text) => deps.onStep?.(`fx-runner: run ${claimed.runId}: ${text}`) })).note;
      } finally {
        limit.abort();
      }
    }
    const stoppedAfterTurn = lease.ended();
    if (stoppedAfterTurn !== undefined) return stoppedBy(stoppedAfterTurn);
    if (input.stopRun.aborted) return { status: "aborted" };
    let detail: (typeof HANDED_OFF_DETAILS)[number] = "deadline";
    if (deps.clock.now().getTime() < deadline.getTime()) {
      try {
        // Pushed or nothing new to push: either way the branch holds everything the run committed. The checkpoint turn started the CLI again: clear first.
        input.clearStubs(input.workspace);
        await input.git.publish(job, claimed, input.workspace, input.base, () => lease.ended() !== undefined);
        detail = "pushed";
      } catch (error) {
        if (!(error instanceof GitPathError)) throw error;
        await lease.flush();
        const stopped = lease.ended();
        if (stopped !== undefined) return stoppedBy(stopped);
        if (isGitStop(error.code)) return { status: "stopped", reason: "lease_lost" };
        detail = "push_failed";
      }
    }
    await lease.flush();
    const stoppedAfterPush = lease.ended();
    if (stoppedAfterPush !== undefined) return stoppedBy(stoppedAfterPush);
    await reportEnd(lease, { reason: "handed_off", detail });
    return { status: "handed_off", detail, ...(note === undefined ? {} : { note }) };
  }

  /** The take-over, as the cloud is told: one `taken_over` event (a timestamp, nothing else), then `done` with no envelope. Then the pane is handed over. */
  async function recordTakeover(claimed: Claimed, lease: Lease, watched: WatchedJob, sessionId: string | undefined): Promise<JobResult> {
    lease.push(LocalOnlyEvent.parse({ seq: (lease.highestSeq() ?? -1) + 1, ts: deps.clock.now().toISOString(), type: "taken_over" }));
    await lease.flush();
    const stopped = lease.ended();
    const sent = stopped !== undefined ? stoppedBy(stopped) : await sendDone(claimed, { ...(sessionId === undefined ? {} : { sessionId }) }, lease);
    await watched.handOver();
    return sent;
  }

  async function sendDone(claimed: Claimed, result: { sessionId?: string; agentOutput?: Record<string, unknown>; contextLedger?: ContextLedgerMeasure; workspace?: string }, lease: ReturnType<typeof startLease>, sections: readonly ContextSection[] = [], check?: DoneCheck, conflictAttest?: ConflictAttestation): Promise<JobResult> {
    // Integers, enums and hashes only (C8 section 6). The one section the runner knows is the repository map it built (D#600 CX-3b): a byte count and the
    // text's sha256, never a path or any of the text. The other sections are the cloud's, which sent the prompt.
    const contextLedger = result.contextLedger === undefined ? undefined : contextLedgerToWire(result.contextLedger, sections);
    // D#601 MEM-6: the agent's memory proposals never go to the cloud inside `done`; they are offered to the person on this machine once `done` is accepted.
    const { memory_proposals: proposals, ...envelope } = result.agentOutput ?? {};
    const agentOutput = result.agentOutput === undefined ? undefined : envelope;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const reply = await clientOf(claimed.runId).done({ runId: claimed.runId, leaseGeneration: claimed.leaseGeneration, sessionId: result.sessionId, agentOutput, contextLedger, check, conflictAttest });
      if (reply.kind === "done") {
        if (proposals !== undefined) await deps.memoryOffer?.(claimed.runId, proposals);
        if (result.sessionId !== undefined && result.workspace !== undefined) {
          await deps.recordSession(result.sessionId, result.workspace).catch(() => undefined);
        }
        return { status: "completed", outcome: reply.outcome, failureReason: reply.failureReason, prNumber: reply.prNumber };
      }
      if (reply.kind === "stop") return { status: "stopped", reason: reply.reason };
      if (reply.kind === "error" && reply.status === 401) return { status: "stopped", reason: "lease_lost" };
      // Retry: the cloud could not ask GitHub (503) or the call did not get through. The lease loops keep going meanwhile.
      const waitSeconds = Math.min(reply.kind === "retry" ? reply.retryAfter : DONE_RETRY_AFTER_SECONDS, MAX_DONE_WAIT_SECONDS);
      if (attempt < attempts) await deps.clock.sleep(waitSeconds * 1000, deps.shutdown === undefined ? lease.signal : AbortSignal.any([lease.signal, deps.shutdown]));
      const ended = lease.ended();
      if (ended !== undefined) return stoppedBy(ended);
      if (deps.shutdown?.aborted) return { status: "aborted" };
    }
    return { status: "unconfirmed" };
  }
}

/** A store whose `create` also fills the new directory; a directory that cannot be filled is removed and the error passes on. */
function filledWith(store: WorkspaceStore, fill: (workspace: string) => Promise<void>): WorkspaceStore {
  return {
    owns: (dir) => store.owns(dir),
    discard: (dir) => store.discard(dir),
    async create(runId) {
      const dir = await store.create(runId);
      try {
        await fill(dir);
      } catch (error) {
        await store.discard(dir).catch(() => undefined); // fx-swallow-ok: the fill's own error is the one that matters
        throw error;
      }
      return dir;
    },
  };
}

const stoppedBy = (ended: LeaseEnd): JobResult => ({ status: "stopped", reason: ended.kind === "stopped" ? ended.reason : "lease_lost" });

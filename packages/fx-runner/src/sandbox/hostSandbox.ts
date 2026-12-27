import { mkdirSync, rmSync } from "node:fs";
import { MIRRORED_NETWORKING_COPY } from "./wslGate.js";
import path from "node:path";
import { SURVEY_ROLE, type AgentHandle, type AgentRuntime, type NormalizedEvent } from "@fulcrumaxe/runner-protocol";
import { cleanEnv, type CleanEnvOptions, type CredentialMode } from "../job/cleanEnv.js";
import { checkedAllowances, grantsOf, jobEnvFor, type AllowanceGrants } from "./allowances.js";
import { claimScratch, releaseScratch, WriteScratchRefused, type ScratchDirs } from "./writeScratch.js";
import { JobEnvFileRefused, makeJobEnvDir, writeJobEnvFile } from "./jobEnvFile.js";
import { NotAPlainSegment, segmentUnder } from "../job/plainSegment.js";
import { applyNixView } from "./nixView.js";
import { prepareCheckHome } from "./checkHome.js";
import { sandboxLaunch } from "./probe.js";
import type { WslMachine } from "./platform.js";
import { wslDenyPaths } from "./wslChecks.js";
import { unixSocketFilter } from "./checkSeccomp.js";
import { checkProtected } from "./checkProtected.js";
import { AgentRunFailed, failureOf, firstLineOf, startFailureOf } from "./agentOutcome.js";

/**
 * The name of a job's temp directory: the sandbox name, or 12 hex digits of its hash when the name is long (a job's holds a run id and is 39 characters or
 * more). The directory is the job's `TMPDIR`, programs make Unix sockets in it, and a socket path is limited to 108 bytes: with the whole run name in it, a
 * home folder name of 8 characters was already too long for them.
 */
export function tempLeafOf(sandboxName: string): string {
  if (sandboxName.length <= 24) return sandboxName;
  // FNV-1a, 64 bits: this names a directory of the runner's own and protects nothing, so no cryptographic module is brought in for it.
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < sandboxName.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(sandboxName.charCodeAt(i))) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0").slice(-12);
}

/** Where a Linux session keeps per-user sockets (the session bus among them). */
export const USER_RUNTIME_ROOT = ["", "run", "user"].join("/");

/**
 * The pnpm settings the check is given on top of the clean environment (see `checkLaunch`): offline, and no release-age lookup. Exported so the test that runs the real pnpm
 * uses these very values.
 */
export const CHECK_PNPM_ENV: Readonly<Record<string, string>> = Object.freeze({ pnpm_config_offline: "true", pnpm_config_minimum_release_age: "0" });
import { createSandboxHost } from "./probeHost.js";
import { SUBSCRIPTION_TOKEN_VAR } from "../job/cleanEnv.js";
import {
  SandboxNotFoundError,
  type CreateSandboxOptions,
  type SandboxComputeState,
  type SandboxHandle,
  type SandboxPort,
  type StartDetachedOptions,
  type StartDetachedResult,
} from "./port.js";
import { MODEL_HOST, assertEnabledSandbox, listTopLevel, protectedPaths, sandboxSettings, type ProtectedPaths } from "./sandboxSettings.js";

/** An agent runtime that can also be sent an interrupt (SIGINT, which ends the agent's turn cleanly), for a take-over (D#6 R4a-7). */
export type InterruptibleRuntime = AgentRuntime & { interrupt?(handle: AgentHandle): void };

export interface HostSandboxConfig {
  credentials: CredentialMode;
  /** The same extra PATH directories the job runner and the engine are given; the environment check compares against them. */
  envOptions?: CleanEnvOptions;
  /**
   * Builds the agent runtime for one job from the `sandbox` block this tier computed for it. The runtime writes the
   * block into the settings file it starts the agent with; nothing else decides what the shell sandbox allows.
   */
  makeRuntime(sandbox: Record<string, unknown>, protectedList: ProtectedPaths, jobEnv: Readonly<Record<string, string>> | undefined, runId: string): InterruptibleRuntime;
  /** The user's home directory (absolute). Its reads are denied to the job. */
  home: string;
  /** The machine's top-level folders, for the ones a job may not read. Default: listed at each launch. A test names its own. */
  topLevelDirs?: readonly string[];
  /** Per-job temp directories are made under here (0700) and removed with the sandbox. */
  tempRoot: string;
  /** The directory every job workspace is made under (the workspace store's root). A workspace elsewhere is refused. */
  workspaceRoot: string;
  /** Named roots (R7) under which per-job extra paths may sit. None in v1. */
  extraRoots?: readonly string[];
  /** The runner's own state directory (`~/.fx-runner`) and the stored agent binary's directory: the job may not write to either. */
  stateDir: string;
  binaryDir: string;
  /** The repository's declared registry hosts, none by default. */
  registries?: readonly string[];
  /**
   * Read-only grants every job gets: the install prefixes of the toolchain found at setup that sit under the home directory (D#6 R4d-3).
   * The builder checks each one against the protected list and the home directory, and none is ever writable.
   */
  toolchainReadPaths?: readonly string[];
  /** Where the repo mirrors live (git path B, C25 section 2): never writable, and open to a job only for one mirror's `objects` directory, passed as the job's `extraReadPaths`. */
  mirrorsRoot?: string;
  /** D#600 CX-4b: the directory the per-run spill directories sit under: denied whole to every job, with only the job's own directory granted (see `SandboxInput.spillRoot`). */
  spillRoot?: string;
  /**
   * D#6 R7b: the directory the per-repo package stores live in, one directory per repo directly under it (read and write for a job of that repo
   * that carries allowances, hidden from every other job). Without it a job with allowances gets no store.
   */
  packageStoreRoot?: string;
  /** D#6 R-CHK-2: the platform whose sandbox tool the job's check is started under (bubblewrap or Seatbelt). Default linux. */
  platform?: NodeJS.Platform;
  /**
   * The WSL2 facts only the entry point can read (D#587 B-9): the file-system host asks them when it resolves the sandbox tools, so a WSL2 machine is refused here too.
   * B-9b: its `clearance` (set by the WSL2 gate, on a cleared machine only) carries the Windows-side paths every job is denied, and whether a loopback allowance may be granted
   * (mirrored networking shares loopback with Windows).
   */
  wsl?: WslMachine | undefined;
}

/** Why a sandbox start was refused. Closed set. The message never carries a value from a job. */
export class HostSandboxRefused extends Error {
  constructor(readonly code: "network_rule_forbidden" | "env_not_clean" | "bad_workdir" | "sandbox_busy" | "sandbox_timeout" | "bad_sandbox_name" | "sandbox_exists" | "sandbox_allowance_forbidden" | "job_env_unsafe" | "no_publish_sandbox" | "wsl_machine_changed" | "wsl_mirrored_networking", detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = "HostSandboxRefused";
  }
}

export { AgentRunFailed };

interface Entry {
  tempDir: string;
  /** D#6 C44-1: the runner-owned directory of this job's env file, under the state directory and outside every path the job may write. */
  envDir: string;
  /** The write directories of this job's allowances that the runner made (removed with the sandbox). */
  scratch: ScratchDirs;
  timeoutMs: number;
  /** D#6 R-CHK-2: what the last agent start was given, so the job's check runs under the very same rules. */
  launched?: { sandbox: Record<string, unknown>; plainEnv: Record<string, string>; nixEnv: Record<string, string> | undefined; workdir: string };
  runtime?: InterruptibleRuntime;
  agent?: AgentHandle;
  /** Settles when the agent process exists (or its start failed). A stop waits on this, never on the run's end. */
  agentUp?: Promise<unknown>;
  running: boolean;
  timer?: NodeJS.Timeout;
  expired: boolean;
}

export interface HostSandbox extends SandboxPort {
  /** The sandbox's current wall-clock limit, or `undefined` for a name that is gone. */
  timeoutMsOf(handle: SandboxHandle): number | undefined;
  /** Sends the sandbox's agent SIGINT once it exists. Does nothing for a name that is gone or an agent already ended. */
  interrupt(handle: SandboxHandle): Promise<void>;
  /**
   * D#6 R-CHK-2: how to start `argv` under this sandbox's rules (the settings the agent was started with, the Nix store view included), as a tool, arguments and a
   * clean environment: no model credential, no env file, no network. With `devShell` the dev shell's variables are added. Undefined: nothing was started in it yet, or the
   * platform's tool is missing. The caller starts the process (`checkStep.ts`).
   */
  checkLaunch(handle: SandboxHandle, argv: readonly string[], devShell: boolean): { tool: string; args: string[]; env: Record<string, string>; feed?: Buffer } | { refused: string } | undefined;
}

function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a).sort();
  const other = Object.keys(b).sort();
  return keys.length === other.length && keys.every((key, i) => key === other[i] && a[key] === b[key]);
}

/**
 * Tier (d): the job runs on this machine under Claude Code's own shell sandbox. This adapter holds the same port
 * contract as every other tier, with the differences a local tier has:
 *  - `env` must equal `cleanEnv(credentials)`: nothing here brokers a credential, so the job gets only what that
 *    allowlist builds;
 *  - the network policy is a host allowlist. A rule that carries a header to inject, or one that points at the cloud's
 *    GitHub forwarder, throws: nothing here injects headers, and pushes happen outside the sandbox;
 *  - no snapshots are kept, so retention keeps nothing and there is nothing to measure.
 */
export function createHostSandbox(config: HostSandboxConfig): HostSandbox {
  const sandboxes = new Map<string, Entry>();
  // Only the file-system questions of the launch are asked of this host; it starts nothing.
  const fsHost = createSandboxHost(() => Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false }), config.wsl);

  const noop = (): void => {
    // fx-swallow-ok: this only marks a promise as handled; whoever awaits it still sees the rejection
  };

  function entryOf(handle: SandboxHandle): Entry | undefined {
    return sandboxes.get(handle.sandboxName);
  }

  function arm(entry: Entry): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.expired = true;
      void stopEntry(entry);
    }, entry.timeoutMs);
    entry.timer.unref();
  }

  async function stopEntry(entry: Entry, surface = false): Promise<void> {
    await entry.agentUp?.catch(noop);
    if (entry.runtime === undefined || entry.agent === undefined) return;
    // The timer and the delete swallow a failed stop (nothing can act on it there); a caller that must know the agent's tree is gone (`stop`) gets the error.
    if (surface) await entry.runtime.stop(entry.agent);
    else await entry.runtime.stop(entry.agent).catch(noop);
  }

  function launch(handle: SandboxHandle, opts: StartDetachedOptions, resumeSessionId: string | undefined): StartDetachedResult {
    const entry = entryOf(handle);
    if (entry === undefined) throw new SandboxNotFoundError(handle.sandboxName);
    for (const rule of opts.networkPolicy) {
      if (rule.authHeader !== undefined || rule.authValue !== undefined || rule.purpose === "github_proxy") throw new HostSandboxRefused("network_rule_forbidden");
    }
    // D#845 ON-10c: the project survey reaches the model host and nothing else: no other rule, no allowance, and no registry the machine is set up with (below).
    if (opts.role === SURVEY_ROLE && (opts.networkPolicy.some((rule) => rule.host !== MODEL_HOST) || opts.allowances !== undefined)) throw new HostSandboxRefused(opts.allowances !== undefined ? "sandbox_allowance_forbidden" : "network_rule_forbidden");
    if (!sameEnv(opts.env, cleanEnv(config.credentials, config.envOptions))) throw new HostSandboxRefused("env_not_clean");
    const workdir = opts.workdir;
    if (workdir === undefined || !path.isAbsolute(workdir)) throw new HostSandboxRefused("bad_workdir");
    if (entry.running) throw new HostSandboxRefused("sandbox_busy");

    // WSL2 (D#587 B-9b): what was true when the gate cleared the machine is read again for every job. A mount table that cannot be read, or an interop entry that has come back,
    // refuses the job; a drive mounted since start is denied too (the cleared list is only ever added to).
    let wslDeny: readonly string[] | undefined;
    if (config.wsl?.clearance !== undefined) {
      // D#587 B-9d: a clearance that was not granted for NAT networking (a microVM run's) does not let the host sandbox start, whatever engine the run chose at start.
      if (!config.wsl.clearance.nat) throw new HostSandboxRefused("wsl_mirrored_networking", MIRRORED_NETWORKING_COPY);
      const table = config.wsl.mountinfo();
      if (config.wsl.interopEntry() || table === undefined || table.trim() === "") throw new HostSandboxRefused("wsl_machine_changed");
      wslDeny = [...new Set([...config.wsl.clearance.denyPaths, ...wslDenyPaths(config.wsl)])];
    }
    const toolchain = config.toolchainReadPaths ?? [];
    // The runner checks the floor itself, again, whatever the daemon already did: nothing below runs for a set that crosses it.
    // The entries are resolved once, floor-checked, and the very same resolved list is what gets bound (no second resolve, no swap window).
    const allowances = opts.allowances;
    let grants: AllowanceGrants | undefined;
    if (allowances !== undefined) {
      const checked = checkedAllowances(allowances);
      if (!checked.ok) throw new HostSandboxRefused("sandbox_allowance_forbidden");
      grants = grantsOf(checked.entries);
      // WSL2: in mirrored (or unknown) networking mode the loopback is the Windows host's too, so a job may not ask for a loopback bind.
      if (grants.loopback && config.wsl?.clearance !== undefined && !config.wsl.clearance.nat) throw new HostSandboxRefused("sandbox_allowance_forbidden");
    }
    let storeDir: string | undefined;
    if (allowances !== undefined && config.packageStoreRoot !== undefined) {
      try {
        storeDir = segmentUnder(config.packageStoreRoot, allowances.storeKey);
      } catch (error) {
        if (error instanceof NotAPlainSegment) throw new HostSandboxRefused("sandbox_allowance_forbidden");
        throw error;
      }
    }
    const sandbox = sandboxSettings({
      workspace: workdir,
      tempDir: entry.tempDir,
      home: config.home,
      topLevelDirs: config.topLevelDirs ?? listTopLevel(),
      platform: config.platform ?? "linux",
      stateDir: config.stateDir,
      binaryDir: config.binaryDir,
      workspaceRoot: config.workspaceRoot,
      tempRoot: config.tempRoot,
      ...(config.extraRoots === undefined ? {} : { extraRoots: config.extraRoots }),
      ...(toolchain.length === 0 ? {} : { toolchainReadPaths: toolchain }),
      ...(config.registries === undefined || opts.role === SURVEY_ROLE ? {} : { registries: config.registries }),
      ...(config.mirrorsRoot === undefined ? {} : { mirrorsRoot: config.mirrorsRoot }),
      ...(config.spillRoot === undefined ? {} : { spillRoot: config.spillRoot }),
      ...(wslDeny === undefined ? {} : { wslDenyPaths: wslDeny }),
      // D#845 ON-10c: the project survey reads the workspace and writes only in its own temp directory.
      ...(opts.role === SURVEY_ROLE ? { readOnlyWorkspace: true } : {}),
      ...(opts.extraReadPaths === undefined ? {} : { extraReadPaths: opts.extraReadPaths }),
      extraDomains: [...opts.networkPolicy.map((rule) => rule.host), ...(grants?.domains ?? [])],
      ...(grants === undefined ? {} : { allowanceReadPaths: grants.readPaths, allowanceWritePaths: grants.writePaths, allowLoopbackBind: grants.loopback }),
      ...(config.packageStoreRoot === undefined ? {} : { packageStoreRoot: config.packageStoreRoot }),
      ...(storeDir === undefined || config.packageStoreRoot === undefined ? {} : { packageStore: { root: config.packageStoreRoot, dir: storeDir } }),
    });
    applyNixView(sandbox, allowances?.nixEnv !== undefined);
    assertEnabledSandbox(sandbox);
    // Only after the builder accepted every grant are the runner's own per-job directories made: the repo's package store and the job's cache directory.
    // The job's write entries are job-scoped: each is a directory made fresh for this job, right before launch, and removed with the sandbox.
    let jobEnv: Record<string, string> | undefined;
    let runtime: InterruptibleRuntime;
    try {
      // Every job (D#6 C44-1) gets TMPDIR = its own temp directory, the only temp place the sandbox lets it write, and an env file that restores
      // PATH and TMPDIR inside the Bash tool's login shell. An allowance job adds its own names below.
      jobEnv = { TMPDIR: entry.tempDir.replace(/\/+$/, "") };
      let plainEnv: Record<string, string> = { ...jobEnv };
      if (allowances !== undefined && grants !== undefined) {
        claimScratch(entry.scratch, grants.writePaths);
        // The dev shell's variables (D#6 R7c) come first, so the job's own per-job names can never be replaced by them.
        plainEnv = { ...jobEnvFor({ tempDir: entry.tempDir, ...(storeDir === undefined ? {} : { store: storeDir }), commandTimeoutS: allowances.commandTimeoutS }), ...jobEnv };
        jobEnv = { ...(allowances.nixEnv ?? {}), ...plainEnv };
        mkdirSync(jobEnv.XDG_CACHE_HOME!, { recursive: true, mode: 0o700 });
        if (storeDir !== undefined && config.packageStoreRoot !== undefined) {
          mkdirSync(config.packageStoreRoot, { recursive: true, mode: 0o700 });
          mkdirSync(storeDir, { mode: 0o700, recursive: true });
        }
      }
      // The file holds the PATH the clean environment builds for this very job (host entries, the toolchain, the dev shell's), so the shell's copy
      // can never differ from the engine's. A value it cannot quote safely refuses the job before the file exists.
      try {
        const wanted = cleanEnv(config.credentials, { ...config.envOptions, jobEnv });
        makeJobEnvDir(path.join(config.stateDir, "job-env"), entry.envDir);
        jobEnv.CLAUDE_ENV_FILE = writeJobEnvFile(entry.envDir, { PATH: wanted.PATH, TMPDIR: wanted.TMPDIR });
      } catch (error) {
        // A TypeError here is cleanEnv refusing a per-job value (a dev shell variable, say): the same closed reason, no value in it.
        if (error instanceof JobEnvFileRefused || error instanceof TypeError) throw new HostSandboxRefused("job_env_unsafe");
        throw error;
      }
      entry.launched = { sandbox, plainEnv, nixEnv: allowances?.nixEnv, workdir };
      if (opts.agentless === true) return { handle, hookFired: Promise.resolve({ type: "result" } as NormalizedEvent), launched: Promise.resolve() };
      runtime = config.makeRuntime(sandbox, protectedPaths({ home: config.home, stateDir: config.stateDir, binaryDir: config.binaryDir }), jobEnv, opts.runId);
    } catch (error) {
      try {
        releaseScratch(entry.scratch);
      } catch {
        // fx-swallow-ok: the launch failure is what the caller reports; the sandbox's delete removes what is left
      }
      if (error instanceof WriteScratchRefused) throw new HostSandboxRefused("sandbox_allowance_forbidden", error.detail);
      throw error;
    }
    let last: NormalizedEvent | undefined;
    const agentUp = (async () => {
      await opts.onSession?.(handle.sessionId ?? handle.sandboxName);
      try {
        await opts.onStage?.("sandbox_ready");
      } catch {
        // fx-swallow-ok: the stage callback is best effort and never fails a launch
      }
      const { role, roleCard, prompt, model, capUsd } = opts;
      const started = await runtime.start({
        runId: opts.runId, role, roleCard, prompt, model, workdir, capUsd,
        ...(opts.excludes === undefined || opts.excludes.length === 0 ? {} : { excludes: opts.excludes }),
        ...(opts.spillDir === undefined ? {} : { spillDir: opts.spillDir }),
        ...(opts.checkArgv === undefined || opts.checkArgv.length === 0 ? {} : { checkArgv: opts.checkArgv }),
        ...(opts.browserMethod === undefined ? {} : { browserMethod: opts.browserMethod }),
        ...(opts.contextWindowTokens === undefined ? {} : { contextWindowTokens: opts.contextWindowTokens }),
        ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
        onEvent: (event: NormalizedEvent) => {
          last = event;
          return opts.onEvent(event);
        },
      } as Parameters<AgentRuntime["start"]>[0]);
      entry.runtime = runtime;
      entry.agent = started.handle;
      if (entry.expired) await runtime.stop(started.handle).catch(noop);
      return started.handle;
    })();
    entry.agentUp = agentUp;
    entry.running = true;
    // The run ends when the agent's own `done` settles; a runtime that runs to completion inside `start` has none.
    // Its outcome is not dropped: a failed one (a credential mismatch, no init line, an unsupported flag) ends the run as that reason.
    const starting = agentUp.then(async (agent) => {
      const outcome = await agent.done;
      const failure = failureOf(outcome);
      if (failure !== undefined) throw new AgentRunFailed(failure, startFailureOf(outcome), firstLineOf(outcome));
    });
    arm(entry);
    const finish = (): void => {
      clearTimeout(entry.timer);
      entry.running = false;
    };
    const hookFired = starting.then(
      () => {
        finish();
        if (entry.expired) throw new HostSandboxRefused("sandbox_timeout");
        return last;
      },
      (error: unknown) => {
        finish();
        // A run the wall clock stopped ends in a failed outcome of its own making; the timeout is the cause.
        if (entry.expired && error instanceof AgentRunFailed) throw new HostSandboxRefused("sandbox_timeout");
        throw error;
      },
    );
    const launched = agentUp.then(() => undefined);
    launched.catch(noop);
    return { handle, hookFired, launched };
  }

  return {
    async createSandbox(opts: CreateSandboxOptions): Promise<SandboxHandle> {
      let tempDir: string;
      try {
        segmentUnder(config.tempRoot, opts.sandboxName); // refuses a name that is not one plain path segment
        tempDir = segmentUnder(config.tempRoot, tempLeafOf(opts.sandboxName));
      } catch (error) {
        if (error instanceof NotAPlainSegment) throw new HostSandboxRefused("bad_sandbox_name");
        throw error;
      }
      // A live sandbox of that name keeps its entry: a second create would orphan its timer and agent, and share its temp directory.
      if (sandboxes.has(opts.sandboxName)) throw new HostSandboxRefused("sandbox_exists");
      mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      sandboxes.set(opts.sandboxName, { tempDir, envDir: path.join(config.stateDir, "job-env", opts.sandboxName), scratch: new Map(), timeoutMs: opts.timeoutMs, expired: false, running: false });
      return { runId: "", sandboxName: opts.sandboxName, sessionId: `host-${opts.sandboxName}` };
    },
    startDetached: (handle, opts) => launch(handle, opts, undefined),
    resume: (handle, sessionId, prompt, opts) => launch(handle, { ...opts, prompt }, sessionId),
    async extendTimeout(handle, additionalMs) {
      const entry = entryOf(handle);
      if (entry === undefined) return;
      entry.timeoutMs += additionalMs;
      if (entry.running) arm(entry);
    },
    async stop(handle) {
      const entry = entryOf(handle);
      if (entry !== undefined) await stopEntry(entry, true);
    },
    async deleteSandbox(handle) {
      const entry = entryOf(handle);
      if (entry === undefined) return;
      await stopEntry(entry);
      clearTimeout(entry.timer);
      sandboxes.delete(handle.sandboxName);
      try {
        try {
          rmSync(entry.tempDir, { recursive: true, force: true });
        } finally {
          rmSync(entry.envDir, { recursive: true, force: true });
        }
      } finally {
        // The job's write directories go with it, whether the job ended well or not (this runs in the job runner's finally).
        releaseScratch(entry.scratch);
      }
    },
    // The publish sandbox is the cloud one; this machine never has one, so both calls refuse before anything is touched.
    async writeFiles() {
      throw new HostSandboxRefused("no_publish_sandbox");
    },
    async runCommand() {
      throw new HostSandboxRefused("no_publish_sandbox");
    },
    async measure() {
      return [];
    },
    async readCounters() {
      return undefined;
    },
    async sandboxExists(handle) {
      return sandboxes.has(handle.sandboxName);
    },
    async sandboxState(handle): Promise<SandboxComputeState> {
      const entry = entryOf(handle);
      return entry === undefined ? "gone" : entry.running ? "running" : "stopped";
    },
    timeoutMsOf: (handle) => entryOf(handle)?.timeoutMs,
    checkLaunch(handle, argv, devShell) {
      const entry = entryOf(handle);
      const launched = entry?.launched;
      if (entry === undefined || launched === undefined || argv.length === 0) return undefined;
      const platform = config.platform ?? "linux";
      const jobEnv = { ...(devShell ? launched.nixEnv ?? {} : {}), ...launched.plainEnv };
      // Subscription mode on purpose: it never needs an API key, and the one token it may copy is removed below.
      const env = cleanEnv({ mode: "subscription" }, { ...config.envOptions, jobEnv });
      delete env[SUBSCRIPTION_TOKEN_VAR];
      delete env.CLAUDE_ENV_FILE;
      // A fixed marker, set last so nothing in the job env can unset or change it. It only informs tools inside the check (a browser then skips its own sandbox, which
      // needs user namespaces this filter refuses); it changes no confinement.
      env.FX_RUNNER_CHECK = "1";
      // The check has no network, so a package manager that asks the registry for anything waits on a connection that cannot be made. pnpm 11 does exactly that on a plain
      // `pnpm install --frozen-lockfile` over a tree the runner already installed: it checks the lockfile against the supply-chain policies (minimum release age, trust), which
      // needs the registry's metadata, and the check's cache holds none. Offline mode makes any lookup that would need the network fail at once with a named error instead of
      // retrying for minutes; a zero minimum release age skips the metadata lookup the policy check starts with. The packages themselves were checked by those policies when
      // the runner installed them with network, on the host and before any repository code ran, so nothing is let in here that was not already. Set last, like the marker.
      Object.assign(env, CHECK_PNPM_ENV);
      // The agent's own shell sandbox is Claude Code's, started by the CLI on a model turn; the check is started by the runner, so it is built from the very same settings with
      // the same effect: a read-only view with the denied directories hidden, no network, its own process table and a seccomp filter that refuses Unix-domain sockets (a connected pair excepted: `checkSeccomp.ts`).
      // Where that cannot all be applied it is refused: a check never runs under weaker rules than the agent.
      if (platform !== "linux") return { refused: "the check was not run: its sandbox is not available on this platform yet, so it cannot run under the agent's rules" };
      const filter = unixSocketFilter();
      if (filter === undefined) return { refused: "the check was not run: the Unix-socket filter is not available for this machine's architecture" };
      // A home of the check's own, with the same pnpm settings as files, for the pnpm commands a test starts inside the check from a filtered environment (`checkHome.ts`). `HOME` is set last, like
      // the marker, so nothing in the job env can change it. A home that cannot be made fails the check closed.
      try {
        env.HOME = prepareCheckHome(entry.tempDir, launched.plainEnv.pnpm_config_store_dir);
      } catch {
        // fx-swallow-ok: the refusal below is the answer; the error text could hold a path
        return { refused: "the check was not run: its home directory could not be prepared in the job's temp directory" };
      }
      const input = { platform, home: config.home, stateDir: config.stateDir, binaryDir: config.binaryDir };
      const launch = sandboxLaunch(input, launched.sandbox, env.PATH ?? "", argv, fsHost, [], true);
      if (!launch.ok || launch.kind !== "bubblewrap") return undefined;
      const split = launch.args.indexOf("--");
      if (split < 0) return undefined;
      // The user's runtime directory holds the session bus and other sockets that start programs as the person; it is hidden whole.
      const hide = fsHost.isDir(USER_RUNTIME_ROOT) ? ["--tmpfs", USER_RUNTIME_ROOT] : [];
      // The agent cannot write the version-control folder or the files its sandbox protects (lock files, package-manager and shell settings, `.env*`); the check is bound
      // read-only on those too, so a write fails at once. `checkStep.ts` also compares them before and after, which catches a protected file the check created.
      const guarded = checkProtected(launched.workdir, fsHost).flatMap((target) => ["--ro-bind", target, target]);
      return { tool: launch.tool, args: ["--seccomp", "3", ...launch.args.slice(0, split), ...hide, ...guarded, ...launch.args.slice(split)], env, feed: filter };
    },
    async interrupt(handle) {
      const entry = entryOf(handle);
      await entry?.agentUp?.catch(noop);
      if (entry?.runtime !== undefined && entry.agent !== undefined) entry.runtime.interrupt?.(entry.agent);
    },
  };
}

/**
 * `fx-runner engine-host start | stop | status | resume`.
 *  - `start` (EB-12a) runs the supervised headless Team Lead in the foreground until it ends (Ctrl-C or SIGTERM ends it cleanly).
 *  - `stop` ends the engine host on this machine now through the same kill path a cloud halt uses, with no cloud call. It writes `engine-halt.json` first
 *    (so the engine's hooks refuse while it runs), kills the host's process group and, on Linux, its systemd user scope, and prints what it could prove.
 *  - `status` prints what is recorded, from the two local files.
 * Only fixed sentences reach the terminal: never the stream, a path, an argument or a credential.
 */
import { CliError } from "../cliError.js";
import type { CommandContext } from "../context.js";
import { readHaltFile, readHostHandle, resumeEngineHostLocally, stopEngineHostLocally, type EngineHostHandle, type HaltDeps } from "../engineBridge/halt.js";
import { prepLine, prepareEngineCheckout } from "../engineBridge/checkoutPrep.js";
import { readHostname } from "../hostFacts.js";
import { EngineStateError } from "../engineBridge/stateFiles.js";
import { resolveHostStateDir, type StateDirSource } from "../engineBridge/stateDir.js";
import { engineScriptRel } from "../engineHost/engineScripts.js";
import { acquireHostLock, openHostLog, readBridgeState } from "../engineHost/hostFiles.js";
import { credentialModeOf, tickSettingsFor } from "../engineHost/hostConfig.js";
import { ENGINE_DURATION_S_MAX, MODEL_TIER_PATTERN } from "@fulcrumaxe/runner-protocol";
import { createAgentFeed, createEventSpool, type EventSpool, type UsageTickEvent } from "../engineHost/hostFeeds.js";
import { openAnsweredStore } from "../engineHost/answered.js";
import { openLoopPauseStore } from "../engineHost/loopPause.js";
import { openHostInbox } from "../engineHost/hostInbox.js";
import { openSessionStore } from "../engineHost/session.js";
import { askLine } from "../engineHost/askNet.js";
import { createTeamLogPoller, type TeamLogPoller } from "../engineHost/teamLogPoller.js";
import { createInboxReader, type InboxReader, type ProcessSpec } from "../engineHost/inboxReader.js";
import { createPendingWorkReader, type PendingWorkReader } from "../engineHost/pendingWork.js";
import { createTicker, type CredentialMode, type TickEvent, type Ticker, type TickSettings } from "../engineHost/ticks.js";
import { createGit, type GitCapture } from "../daemon/git.js";
import { REPROBE_INTERVAL_MS } from "../daemon/sandboxGate.js";
import { updateEngineCheckout, updateLine } from "../engineHost/checkoutUpdate.js";
import type { PermissionsDetail } from "../engineHost/hostPermissions.js";
import type { ScopeTools } from "../sandbox/jobLimits.js";
import { engineVenvDirs } from "../engineHost/venvPath.js";
import { filterPathDirs, leftOffPathLine, realUserTrust, trustedInterpreters, withFrontPathDirs, type UserTrust } from "../sandbox/userOwnedTools.js";
import { createSupervisor, type HostChild, type HostEvent, type HostSpawnSpec, type RefusalReason, type StopReason, type TurnResult } from "../engineHost/supervisor.js";

/** What `engine-host start` needs from the machine. Only `bin/fx-runner.mjs` supplies it. */
export interface EngineHostRuntime {
  platform: NodeJS.Platform;
  /**
   * The installed claude's absolute path, found the way the job runner finds it (`resolveClaudePath` over the runner's own clean search path, never the shell's
   * PATH); throws when there is none. The runner stores no path at setup: `run` resolves it once at its own start.
   */
  locateClaude: () => string;
  /**
   * The same version and required-flags check every job gets (`storedBinarySource`'s `inspectBinary`): true only when the build is supported and lists every flag. D#587 bug 23: `"host_flags_missing"`
   * when it does, but its `--help` lacks a flag the host's argument vector uses (or `auto` among the permission modes), which is refused as `permissions_unconfigured`.
   */
  inspectClaude: (binaryPath: string, stateDir: string) => Promise<boolean | "host_flags_missing">;
  /** This process's pid, for the lifetime lock. */
  ownPid: number;
  /** When a process started (its stat file's start time on Linux), or undefined when it is gone. */
  processStart: (pid: number) => string | undefined;
  /** The text of a process's cgroup file, or undefined when it cannot be read. */
  readCgroup: (pid: number) => string | undefined;
  /** Calls `fn` once when this process is exiting, whatever the path (a last, synchronous, best-effort cleanup). */
  onProcessExit: (fn: () => void) => void;
  launch: (spec: HostSpawnSpec) => HostChild;
  /** A fixed allowlist of variables, built by the caller. No credential is among them. */
  env: Record<string, string>;
  /** Test seam for the file facts the interpreter check reads; the program's entry point leaves it out (the real file system). */
  trust?: UserTrust;
  isAlive: (pid: number) => boolean;
  scopeAvailable: () => Promise<boolean>;
  /** The programs of the default launch (`SupervisorDeps.scopeTools`): left out, the supervisor refuses to start as `platform_kill_unverified`. Only `bin/fx-runner.mjs` supplies it. */
  scopeTools?: Pick<ScopeTools, "systemdRun" | "env" | "python3"> | undefined;
  killHost: (handle: EngineHostHandle) => Promise<unknown>;
  killScope: (unit: string) => Promise<void>;
  now: () => number;
  after: (ms: number, fn: () => void) => () => void;
  /** Resolves when the person or the machine asks the host to end (Ctrl-C, SIGTERM, or the terminal closing: SIGHUP). */
  shutdown: () => Promise<"stopped_by_person" | "machine_shutdown">;
  /** Where host events go; left out (the real run), started and stopped are printed and every event is also written to the event spool (`hostFeeds.ts`). Tests set it. */
  emit?: ((event: HostEvent) => void) | undefined;
  /** EB-12b/12c. The ticks' settings; left out (the real run), they are the runner settings' loop minutes and start-of-day time and the engine config's `cloud_bridge.ticks[]` (`hostConfig.ts`). Tests set it. */
  tickSettings?: (() => TickSettings) | undefined;
  /** The machine's local date and time; left out, the system clock. */
  localClock?: (() => { date: string; hhmm: string }) | undefined;
  /** How the host is paid for; left out (the real run), read from the `apiKeySource` of the host's own `init` line (`credentialModeOf`). Tests set it. */
  credentialMode?: (() => CredentialMode) | undefined;
  /** Where `tick_started` and `tick_ended` go; left out (the real run), the event spool. Tests set it. */
  emitTick?: ((event: TickEvent) => void) | undefined;
  /** HOST-CONTINUOUS-TURNS: whether the engine has work pending; left out (the real run), read from the engine's state files (`pendingWork.ts`). Tests set it. */
  pendingWork?: PendingWorkReader | undefined;
  /** BUG-26: runs the engine's inbox reader when a command waits in `engine-inbox/`; left out (the real run), `python3 <checkout>/scripts/engine-inbox.py run` (`inboxReader.ts`). Tests set it. */
  inboxReader?: InboxReader | undefined;
  /** D#587 bug 71: runs the engine's team-log poll; left out (the real run), `python3 <checkout>/scripts/engine-team-log-poll.py` (`teamLogPoller.ts`). Tests set it. */
  teamLogPoller?: TeamLogPoller | undefined;
  /** BUG-26: runs one short process to its end, killed at the spec's timeout; true only for exit code 0. Only `bin/fx-runner.mjs` supplies it; without it the host never runs the engine's reader. */
  runProcess?: ((spec: ProcessSpec) => Promise<boolean>) | undefined;
  /** D#587 bug 58: runs git with exactly the environment given and a time limit (the runner's git capture). Without it the host does not bring the checkout up to date before it starts. */
  gitCapture?: GitCapture | undefined;
}

export interface EngineHostOptions {
  /** `AUTONOMOUS_TEAM_STATE_DIR`, looked up by name by the caller. */
  engineStateDirOverride?: string | undefined;
  /** `--repo owner/name`: which bridged repo's recorded state directory to use. Consulted only when `AUTONOMOUS_TEAM_STATE_DIR` is not set. */
  repo?: string | undefined;
  home: string | undefined;
  deps: HaltDeps | undefined;
  runtime?: EngineHostRuntime | undefined;
}

export const REFUSALS: Record<RefusalReason, string> = {
  bridge_disabled: "The bridge is not enabled for this repo, so the engine host will not start.",
  operate_off: "Operate is off for this repo in the workspace, so the engine host will not start.",
  halted: "The engine is halted (a halt file says so), so the engine host will not start. Clear the halt first.",
  platform_kill_unverified: "This machine cannot run the host in a systemd user scope with a real python3 to close inherited descriptors, so a kill could not be proven (platform_kill_unverified); run fx-runner doctor. The engine host will not start.",
  state_unreadable: "The engine bridge's local files could not be read safely, so the engine host will not start.",
  running_as_root: "The engine host does not run as root.",
  already_running: "An engine host is already running on this machine.",
  permissions_unconfigured: "The engine host was not started because its permission settings could not be applied (permissions_unconfigured).",
};
/** The one fixed sub-sentence of a `permissions_unconfigured` refusal or stop. Local only: the cloud gets no sub-reason. */
export const PERMISSIONS_DETAIL: Record<PermissionsDetail, string> = {
  cli_too_old: "update Claude Code (claude update)",
  state_dir: "the engine's state directory is missing or unsafe",
  path_unusable: "a folder name cannot be written as a permission rule",
  env: "the environment would turn auto mode off",
  mode_not_auto: "Claude Code did not start in auto mode; check that auto mode is available on this Claude plan",
};
const permissionsRefusal = (detail: PermissionsDetail | undefined): string =>
  `The engine host was not started because its permission settings could not be applied (permissions_unconfigured)${detail === undefined ? "" : `: ${PERMISSIONS_DETAIL[detail]}`}.`;
const permissionsStop = (detail: PermissionsDetail | undefined): string =>
  `Engine host stopped: its permission settings were not in effect (permissions_unconfigured)${detail === undefined ? "" : `: ${PERMISSIONS_DETAIL[detail]}`}. It stays stopped until you start it again.`;
const STOPS: Record<StopReason, string> = {
  stopped_by_person: "Engine host stopped.",
  machine_shutdown: "Engine host stopped for machine shutdown.",
  halted: "Engine host stopped: the engine is halted.",
  operate_off: "Engine host stopped: operate was turned off.",
  crash_loop: "Engine host stopped after repeated crashes (crash_loop). It stays stopped until you start it again.",
  log_failed: "Engine host stopped: its log could not be written (log_failed).",
  host_failed: "Engine host stopped: it could not be started or recorded safely (host_failed).",
  permissions_unconfigured: permissionsStop(undefined),
};
/** How long the one-shot ask script may run before it is killed. */
const ASK_SCRIPT_MAX_MS = 60_000;
const NO_CLAUDE = "no runnable claude CLI was found; run fx-runner doctor";
const SURVIVORS = (n: number): string => `Engine host stop ended, but ${n} process(es) of its tree are still alive. Run fx-runner engine-host stop.`;

export async function engineHostCommand(positionals: readonly string[], ctx: CommandContext, options: EngineHostOptions): Promise<number> {
  const sub = positionals[0];
  if ((sub !== "stop" && sub !== "resume" && sub !== "start" && sub !== "status") || positionals.length !== 1) throw new CliError("usage: fx-runner engine-host start | stop | status | resume [--repo <owner/name>]", 2);
  if (options.deps === undefined) throw new CliError("engine-host is only available from the fx-runner program");
  if (options.home === undefined) throw new CliError("cannot find the home directory");
  let dir: string;
  try {
    const resolved = resolveHostStateDir({ override: options.engineStateDirOverride, repo: options.repo, home: options.home, runnerStateDir: ctx.stateDir });
    dir = resolved.dir;
    if (resolved.source.kind === "default" && resolved.source.note !== undefined) ctx.err(resolved.source.note);
    if (sub === "status") return engineHostStatus(dir, resolved.source, ctx, options.deps.uid);
    if (sub === "start") return await startHost(dir, ctx, options.deps, options.runtime, options.home);
    if (sub === "resume") {
      const result = resumeEngineHostLocally(dir, options.deps);
      // The cloud shows the engine as stopped from the stop event; without this one it would show that until the host started again.
      if (result === "resumed") reportLocal({ kind: "host_resumed" }, dir, options.deps.uid, options.runtime?.now ?? Date.now);
      ctx.out(
        result === "resumed"
          ? "The local stop is lifted. Nothing was started; start the engine host again yourself."
          : result === "cloud_halt"
            ? "The halt was set from the workspace, so only the workspace can clear it."
            : "The engine is not stopped on this machine.",
      );
      return result === "cloud_halt" ? 1 : 0;
    }
    const { applied, noHostRecorded, haltFileError } = await stopEngineHostLocally(dir, options.deps);
    // A stop with no host to end reports itself: a running host's supervisor sees the local stop and says it (`stopped_by_person`), but with none the cloud would only ever see a silent engine.
    if (noHostRecorded && haltFileError === undefined) reportLocal({ kind: "host_stopped", reason: "stopped_by_person" }, dir, options.deps.uid, options.runtime?.now ?? Date.now);
    if (haltFileError !== undefined) ctx.err(`The halt file could not be written (${haltFileError}). The kill path ran anyway; the engine's hooks may not refuse until that is fixed.`);
    for (const line of noHostRecorded ? [] : (applied.refused ?? [])) ctx.err(`Not checked: ${line}.`);
    if (noHostRecorded && applied.method === "none") {
      ctx.out("No engine host is recorded on this machine, so no process was checked. The halt file is written, so the engine's hooks refuse until it is cleared.");
    } else if (applied.method === "none") ctx.out("Engine host stop was attempted, but nothing could be checked, so its tree is counted as still running.");
    else if (applied.survivors === 0 && applied.method === "scope") ctx.out("Engine host stopped. No process of its tree is left (checked in its systemd scope).");
    else if (applied.survivors === 0) ctx.out("Engine host stopped. Its process group is empty; detached processes not verified on this machine.");
    else ctx.out(`Engine host stopped, but ${applied.survivors} process(es) of its tree are still alive (${applied.method === "scope" ? "counted in its systemd scope" : "counted in its process group"}).`);
    if (haltFileError !== undefined) return 1;
    // A machine with no host recorded has nothing to count against: the halt file is the brake, and the message above says nothing was checked.
    if (noHostRecorded && applied.method === "none") return 0;
    return applied.survivors === 0 ? 0 : 1;
  } catch (error) {
    if (error instanceof EngineStateError) throw new CliError(error.message);
    throw error;
  }
}

/** One local stop (`host_stopped`, `stopped_by_person`) or lifted stop (`host_resumed`) into the host event spool; a spool that cannot be written loses the event, never the stop or the resume. */
function reportLocal(event: HostEvent, dir: string, uid: number, now: () => number): void {
  let spool: EventSpool | undefined;
  try {
    spool = createEventSpool({ dir, uid, now });
    spool.write(event);
  } catch {
    // fx-swallow-ok: events that cannot be spooled are lost (the cloud shows the gap); the local stop itself is already done
  } finally {
    spool?.close();
  }
}

function engineHostStatus(dir: string, source: StateDirSource, ctx: CommandContext, uid: number): number {
  ctx.out(source.kind === "env" ? "Engine state: from AUTONOMOUS_TEAM_STATE_DIR." : source.kind === "bridged" ? `Engine state: the bridged repo ${source.fullName}.` : "Engine state: the engine's default directory (no bridged repo's directory was used).");
  const halt = readHaltFile(dir, uid);
  const handle = readHostHandle(dir, uid);
  ctx.out(handle === undefined ? "Engine host: no host is recorded on this machine." : `Engine host: recorded (pid ${handle.pid}${handle.unit === undefined ? "" : `, scope ${handle.unit}`}).`);
  ctx.out(halt?.halted === true ? `Halt: halted${halt.local_stop === true ? " by a local stop" : ""} (epoch ${halt.halt_epoch}).` : "Halt: not halted.");
  return 0;
}

/** How often a host that was ended by operate going off looks at the bridge's state file for operate to come back. */
export const OPERATE_POLL_MS = 5_000;
/** How long a restart refused by the machine's own gate (no scope, files unreadable, permissions) waits before the gate is probed again: the sandbox gate's own re-probe interval. */
export const GATE_REPROBE_MS = REPROBE_INTERVAL_MS;
/** Refusals of a RESTART that a later look may clear. `already_running` is another start's host (this one waits and looks again); the gate's own refusals wait for the re-probe. */
const GATE_REFUSALS: ReadonlySet<RefusalReason> = new Set<RefusalReason>(["platform_kill_unverified", "state_unreadable", "permissions_unconfigured", "already_running"]);
/** What a refused start says to the cloud, by the closed `host_stopped` words (the cloud has no word for the rest, so it is left off the event and the cloud reads "stopped"). `already_running` says nothing: another host is up. */
const REFUSAL_STOP: Record<RefusalReason, StopReason | undefined> = {
  bridge_disabled: "operate_off", operate_off: "operate_off", halted: "halted", permissions_unconfigured: "permissions_unconfigured",
  platform_kill_unverified: "host_failed", state_unreadable: "host_failed", running_as_root: "host_failed", already_running: undefined,
};

interface CycleResult {
  code: number;
  /** Why the supervisor ended (a host that ran), or undefined when the start was refused. */
  reason?: StopReason | undefined;
  refused?: RefusalReason | undefined;
  survivors: number;
}
/** What one process-long run shares across its host cycles: the one shutdown request, and the stop of whichever supervisor is running. */
interface RunControl {
  shutdownReason?: "stopped_by_person" | "machine_shutdown" | undefined;
  stop?: ((reason: "stopped_by_person" | "machine_shutdown") => Promise<void>) | undefined;
  wake?: (() => void) | undefined;
  /** The refusal the cloud was last told about, so a restart refused again and again says it once. */
  told?: RefusalReason | undefined;
  /** True once this process has run a host: only such a process may tell the cloud that a refused restart left the host stopped. */
  owned?: boolean | undefined;
  /** The crash times of every host this process has run, so the crash-loop budget survives operate going off and on. */
  crashTimes: number[];
}

/** Whether the handle file names a host (or a start still claiming it) whose process is alive. A handle that cannot be read says "live": the cloud is told nothing when it cannot be sure. */
function hostIsLive(dir: string, uid: number, rt: Pick<EngineHostRuntime, "isAlive">): boolean {
  try {
    const handle = readHostHandle(dir, uid);
    return handle !== undefined && (rt.isAlive(handle.pid) || (handle.claimer_pid !== undefined && rt.isAlive(handle.claimer_pid)));
  } catch {
    // fx-swallow-ok: an unreadable handle is treated as a live host, so nothing is reported that might be false
    return true;
  }
}

/**
 * D#587 live bug 65. Runs the supervisor in the foreground. When operate is turned off the host ends (by design) and this process stays: it looks at the bridge's state file and, when operate is on
 * again, runs the very same start (`hostCycle`: the supervisor's own refusals, the scope, the closer and the limits; nothing is skipped), so the machine's Team Lead is back without a person at the terminal.
 * It ends when the person stops it (Ctrl-C, SIGTERM, `engine-host stop`'s halt), the engine is halted, a stop ended with survivors, or the host stopped for any reason other than operate going off.
 * A first start that is refused ends with its refusal, as it always did; a RESTART refused by operate or by the machine's gate waits and is tried again (the gate after `GATE_REPROBE_MS`).
 */
async function startHost(dir: string, ctx: CommandContext, deps: HaltDeps, rt: EngineHostRuntime | undefined, home: string): Promise<number> {
  if (rt === undefined) throw new CliError("engine-host start is only available from the fx-runner program");
  let claudePath: string;
  try {
    claudePath = rt.locateClaude();
  } catch {
    // fx-swallow-ok: reported as one fixed sentence; the search path is not echoed
    throw new CliError(NO_CLAUDE);
  }
  // The installed CLI may be a script (an npm install) that starts its interpreter by name; one that cannot be trusted ends the start with the check's one path-free sentence, before anything is spawned.
  const interpreters = rt.env.PATH === undefined ? ({ ok: true, frontDirs: [] } as const) : trustedInterpreters("claude", claudePath, rt.env.PATH, rt.trust ?? realUserTrust());
  if (!interpreters.ok) throw new CliError(interpreters.reason);
  const inspected = await rt.inspectClaude(claudePath, ctx.stateDir);
  if (inspected === "host_flags_missing") {
    // before any file is opened and before anything is spawned
    ctx.out(permissionsRefusal("cli_too_old"));
    return 1;
  }
  if (!inspected) throw new CliError(NO_CLAUDE);
  const ctl: RunControl = { crashTimes: [] };
  void rt.shutdown().then((reason) => {
    ctl.shutdownReason = reason;
    ctl.wake?.();
    return ctl.stop?.(reason);
  });
  const pause = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      let cancel = (): void => undefined;
      const fin = (): void => {
        cancel();
        ctl.wake = undefined;
        resolve();
      };
      ctl.wake = fin;
      cancel = rt.after(ms, fin);
    });
  /** Operate's state as the host's own gate reads it: the bridge's file and the halt file, fresh each time; a file that cannot be read is "off". */
  const operateState = (): "on" | "off" | "halted" => {
    try {
      const state = readBridgeState(dir, deps.uid);
      if (readHaltFile(dir, deps.uid)?.halted === true) return "halted";
      return state !== undefined && state.bridge_enabled && state.operate_enabled ? "on" : "off";
    } catch {
      // fx-swallow-ok: files that cannot be read safely are not "operate is on"; the wait goes on and looks again
      return "off";
    }
  };
  let first = true;
  for (;;) {
    if (ctl.shutdownReason !== undefined) return 0;
    const result = await hostCycle(dir, ctx, deps, rt, home, claudePath, ctl);
    const wasFirst = first;
    first = false;
    if (ctl.shutdownReason !== undefined) return result.code;
    // A stop that left processes alive is never followed by a second host.
    if (result.survivors > 0) return result.code;
    let wait: "operate" | "gate" | undefined;
    if (result.reason === "operate_off") wait = "operate";
    else if (!wasFirst && result.refused !== undefined) wait = result.refused === "operate_off" || result.refused === "bridge_disabled" ? "operate" : GATE_REFUSALS.has(result.refused) ? "gate" : undefined;
    if (wait === undefined) return result.code;
    ctx.out(wait === "operate" ? "Engine host waiting: it starts again when operate is turned on." : "Engine host waiting: it tries to start again in a few minutes.");
    if (wait === "gate") await pause(GATE_REPROBE_MS);
    while (ctl.shutdownReason === undefined) {
      const now = operateState();
      if (now === "halted") return result.code === 0 ? 1 : result.code;
      if (now === "on") break;
      await pause(OPERATE_POLL_MS);
    }
  }
}

/**
 * The directories that put the trusted interpreter of a script CLI first on the host child's search path (`trustedInterpreters`), or the refusal sentence when it cannot be trusted. Asked at EVERY cycle, not only the first
 * start: a person who removes or loosens their node while the host runs must not get a restart that finds `node` by name again.
 */
function hostInterpreterDirs(claudePath: string, rt: EngineHostRuntime): { ok: true; dirs: string[] } | { ok: false; reason: string } {
  if (rt.env.PATH === undefined) return { ok: true, dirs: [] };
  const found = trustedInterpreters("claude", claudePath, rt.env.PATH, rt.trust ?? realUserTrust());
  return found.ok ? { ok: true, dirs: found.frontDirs } : found;
}

/** The engine's own team-log script, run in the checkout as a short child of the host with the filtered environment (no credential). `done` gets true only for exit code 0. */
export function runAskScript(rt: Pick<EngineHostRuntime, "launch" | "after">, env: Record<string, string>, checkout: string, line: string, done: (ok: boolean) => void): void {
  const child = rt.launch({ file: "bash", args: [engineScriptRel(checkout, "rotate-team-log.sh") ?? "scripts/rotate-team-log.sh", "comment", line], cwd: checkout, env });
  child.onStdout(() => undefined); // read and dropped, so the pipe never fills
  child.onStderr(() => undefined);
  child.closeStdin();
  if (child.onExitCode === undefined) return done(true); // a launcher that cannot report an exit code: nothing better is known
  const cancel = rt.after(ASK_SCRIPT_MAX_MS, () => child.kill?.());
  child.onExitCode((code) => {
    cancel();
    done(code === 0);
  });
}

/** One host, from its refusals to its end: everything a normal start does, in this order. */
async function hostCycle(dir: string, ctx: CommandContext, deps: HaltDeps, rt: EngineHostRuntime, home: string, claudePath: string, ctl: RunControl): Promise<CycleResult> {
  // The interpreter is judged again at each cycle, before any file is opened or anything is spawned; one that cannot be trusted any more ends the process with the check's one path-free sentence (code 1, no wait).
  const interpreters = hostInterpreterDirs(claudePath, rt);
  if (!interpreters.ok) {
    ctx.out(interpreters.reason);
    return { code: 1, survivors: 0 };
  }
  const log = openHostLog(dir, deps.uid);
  // CWE-426: every child this host starts (the Claude supervisor, the team-log script, the inbox reader, the team-log poller) looks programs up by name on this PATH, so a folder another account can write to is left off it. The interpreter folders go in front after.
  const filtered = filterPathDirs(rt.env, rt.trust ?? realUserTrust());
  // D#587 bug 90: the engine checkout's `.venv` (made by the engine's own deps step) comes first, so `python3` in every child of this host sees the engine's packages. A checkout without one, or one that is not trusted, adds nothing.
  let venvDirs: string[] = [];
  try {
    venvDirs = engineVenvDirs(readBridgeState(dir, deps.uid, rt.now())?.repo_checkout, rt.trust ?? realUserTrust());
  } catch {
    // fx-swallow-ok: a bridge state that cannot be read is refused by the supervisor below with its own reason; no venv is added meanwhile
  }
  const hostEnv = withFrontPathDirs(filtered.env, venvDirs);
  const leftOff = leftOffPathLine(filtered.dropped);
  if (leftOff !== null) ctx.out(leftOff);
  // D#845 bugs 33 and 47: re-checked at every start, so a checkout an engine update or a person left without the engine's git identity or state files is made whole again. Never stops the start.
  try {
    const bridged = readBridgeState(dir, deps.uid, rt.now());
    const line = bridged === undefined ? undefined : prepLine(prepareEngineCheckout({ root: bridged.repo_checkout, stateDir: dir, hostname: readHostname(), uid: deps.uid }));
    if (line !== undefined) ctx.out(line);
  } catch {
    // fx-swallow-ok: a bridge state that cannot be read is refused by the supervisor below with its own reason
  }
  const live: { ticker?: Ticker; spool?: EventSpool } = {};
  // The spool is opened by the first event (a host's own, or a restart's refusal said by the process that owned the host); a first start that is refused leaves no file behind. One that cannot be opened loses its events, never the host.
  const spoolWrite = (e: HostEvent | TickEvent | UsageTickEvent): void => {
    try {
      live.spool ??= createEventSpool({ dir, uid: deps.uid, now: rt.now });
      live.spool.write(e);
    } catch {
      // fx-swallow-ok: events that cannot be spooled are lost (the cloud shows the gap in the host's sequence); the host and its ticks go on
    }
  };
  /** Raw counts of one turn's model use, as the in-guest host sends them (the cloud prices them); the window is the time since the previous `result`. A turn with no usage sends nothing. */
  let windowStart = rt.now();
  const usageTick = (turn: TurnResult): void => {
    const at = rt.now();
    const seconds = Math.min(ENGINE_DURATION_S_MAX, Math.max(0, Math.round((at - windowStart) / 1000)));
    windowStart = at;
    if (turn.usage === undefined) return;
    const tier = turn.model !== undefined && MODEL_TIER_PATTERN.test(turn.model) ? turn.model : "unknown";
    spoolWrite({ kind: "usage_tick", model_tier: tier, input_tokens: turn.usage.input, output_tokens: turn.usage.output, cache_read_tokens: turn.usage.cache_read, cache_write_tokens: turn.usage.cache_write, window_s: seconds });
  };
  const supervisor = createSupervisor({
    observer: { onTurn: (turn) => { usageTick(turn); live.ticker?.onTurn(turn); }, onExit: () => live.ticker?.onHostExit(), onCompaction: () => live.ticker?.onCompaction() },
    sessionStore: openSessionStore(dir, deps.uid),
    stateDir: dir,
    engineStateDir: dir,
    runnerStateDir: ctx.stateDir,
    home,
    uid: deps.uid,
    platform: rt.platform,
    claudePath,
    readBridgeState: () => readBridgeState(dir, deps.uid),
    launch: rt.launch,
    // the engine's venv stays ahead of the interpreter's own folder: that folder (`/usr/bin` for a system node) often holds a python3 that must not win
    env: withFrontPathDirs(withFrontPathDirs(hostEnv, interpreters.dirs), venvDirs),
    log,
    emit:
      rt.emit ??
      ((e) => {
        spoolWrite(e);
        if (e.kind === "host_started") ctx.out("Engine host started.");
        else if (e.kind === "host_stopped") ctx.out(e.survivors !== undefined && e.survivors > 0 ? SURVIVORS(e.survivors) : e.reason === "permissions_unconfigured" ? permissionsStop(supervisor.permissionsDetail()) : STOPS[e.reason]);
      }),
    now: rt.now,
    after: rt.after,
    isAlive: rt.isAlive,
    // The pid must be alive and its cgroup must end in the recorded scope: a pid reused by an unrelated process is not our host.
    isOurHost: (handle) => handle.unit !== undefined && (rt.readCgroup(handle.pid) ?? "").split("\n").some((line) => line.endsWith(`/${handle.unit}`)),
    startTimeOf: rt.processStart,
    crashTimes: ctl.crashTimes,
    beforeLaunch: async () => {
      // D#587 bug 58: fast-forward the checkout to the remote's default branch, so a merged engine update is what runs. Any skip is said and the host starts anyway.
      if (rt.gitCapture === undefined) return;
      const root = readBridgeState(dir, deps.uid, rt.now())?.repo_checkout;
      if (root === undefined) return;
      const text = updateLine(await updateEngineCheckout({ git: createGit({ capture: rt.gitCapture }), root, after: rt.after }));
      void log.write(`${text}\n`);
      ctx.out(text);
    },
    claimer: { pid: rt.ownPid, start: rt.processStart(rt.ownPid) },
    acquireLock: () => acquireHostLock(dir, deps.uid, { ownPid: rt.ownPid, isAlive: rt.isAlive, startOf: rt.processStart }),
    scopeAvailable: rt.scopeAvailable,
    scopeTools: rt.scopeTools,
    killHost: rt.killHost,
    killScope: rt.killScope,
  });
  // Whatever way this process ends, the handle file and the lock go: a dead supervisor must not leave a handle naming a pid that could be reused.
  // The hook is registered only once this supervisor owns the files (a refused start must not delete another host's handle); a start that throws cleans what it wrote.
  let started: Awaited<ReturnType<typeof supervisor.start>>;
  try {
    started = await supervisor.start();
  } catch (error) {
    supervisor.cleanup();
    throw error;
  }
  if (started.ok) rt.onProcessExit(() => supervisor.cleanup());
  if (!started.ok) {
    log.close();
    ctx.out(started.reason === "permissions_unconfigured" ? permissionsRefusal(started.detail) : REFUSALS[started.reason]);
    // A refused RESTART is a stopped host, and the cloud must not go on showing the engine as live: one `host_stopped` with the closest closed word (never repeated for the same refusal).
    // Said only by the process that owned a host in this run, and only while no live host holds the handle: a second `engine-host start` refused by the gate (no user bus, safe mode, root,
    // unreadable state, permissions) comes before the lock check, and its refusal is about that shell, not about the host another process is running, so it says nothing.
    const stopReason = REFUSAL_STOP[started.reason];
    if (stopReason !== undefined && ctl.owned === true && ctl.told !== started.reason && !hostIsLive(dir, deps.uid, rt)) {
      ctl.told = started.reason;
      (rt.emit ?? spoolWrite)({ kind: "host_stopped", reason: stopReason });
      live.spool?.close();
    }
    return { code: 1, refused: started.reason, survivors: 0 };
  }
  ctl.told = undefined;
  ctl.owned = true;
  const gate = (): "halted" | "operate_off" | undefined => {
    try {
      const state = readBridgeState(dir, deps.uid);
      if (state === undefined || !state.bridge_enabled || !state.operate_enabled) return "operate_off";
      return readHaltFile(dir, deps.uid)?.halted === true ? "halted" : undefined;
    } catch {
      // fx-swallow-ok: files that cannot be read safely stop the commands that need the host to be up, and nothing else. It must not say "halted": a halt lets
      // answer_ask, pause_loop and stop_agent through, so reporting a read error as one would let them run exactly when the state cannot be read (fail open).
      return "operate_off";
    }
  };
  const bridge = readBridgeState(dir, deps.uid);
  const repoGhId = Number(bridge?.repo_gh_id);
  const feed = createAgentFeed({ dir, uid: deps.uid });
  const pendingWork = rt.pendingWork ?? createPendingWorkReader({ stateDir: dir, checkout: bridge?.repo_checkout ?? "", uid: deps.uid, now: rt.now });
  const ticker = createTicker({
    send: (text) => supervisor.send(text),
    touch: () => supervisor.touch(),
    emit: (e) => (rt.emitTick ?? spoolWrite)(e),
    now: rt.now,
    after: rt.after,
    settings: rt.tickSettings ?? (() => tickSettingsFor(ctx.stateDir, bridge?.repo_checkout ?? "", deps.uid)),
    localClock: rt.localClock ?? (() => ({ date: new Date().toLocaleDateString("sv-SE"), hhmm: new Date().toTimeString().slice(0, 5) })),
    credentialMode: rt.credentialMode ?? (() => credentialModeOf(supervisor.keySource())),
    repoGhId,
    gate,
    inbox: openHostInbox(dir, deps.uid),
    answered: openAnsweredStore(dir, deps.uid, (line) => void log.write(`engine host ticker: ${line}\n`)),
    loopPause: openLoopPauseStore(dir, deps.uid, (line) => void log.write(`engine host ticker: ${line}\n`)),
    log: (line) => log.write(`${line}\n`),
    agentEvents: feed.poll,
    pendingWork,
    raiseHostAsk: (excerpt, done) => {
      // The engine's own script, run in the checkout with the host's allowlisted environment (no credential): the same team-log line the Team Lead is told to post.
      const checkout = bridge?.repo_checkout ?? "";
      if (checkout === "") throw new Error("no checkout");
      const hhmm = (rt.localClock ?? (() => ({ date: "", hhmm: new Date().toTimeString().slice(0, 5) })))().hhmm;
      runAskScript(rt, hostEnv, checkout, askLine(hhmm, excerpt), done);
    },
    reader: rt.inboxReader ?? createInboxReader({ stateDir: dir, checkout: bridge?.repo_checkout ?? "", uid: deps.uid, env: hostEnv, runProcess: rt.runProcess, log: (line) => void log.write(`engine host inbox reader: ${line}\n`) }),
    teamLogPoller: rt.teamLogPoller ?? createTeamLogPoller({ stateDir: dir, checkout: bridge?.repo_checkout ?? "", env: hostEnv, runProcess: rt.runProcess, log: (line) => void log.write(`engine host team-log poll: ${line}\n`) }),
  });
  live.ticker = ticker;
  ticker.start();
  ctl.stop = (r) => supervisor.stop(r);
  // A request that came in while this host was starting.
  if (ctl.shutdownReason !== undefined) void supervisor.stop(ctl.shutdownReason);
  const reason = await supervisor.stopped;
  ctl.stop = undefined;
  ticker.close();
  live.spool?.close();
  return { code: (reason === "stopped_by_person" || reason === "machine_shutdown") && supervisor.survivors() === 0 ? 0 : 1, reason, survivors: supervisor.survivors() };
}

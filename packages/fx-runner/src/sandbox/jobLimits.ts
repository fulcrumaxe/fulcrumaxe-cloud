/**
 * Per-job hard limits (D#6 C43-5): the backstop behind resource-aware admission. On Linux with a systemd user manager each job's agent is
 * started inside its own transient scope (`systemd-run --user --scope`) whose `MemoryMax` and `TasksMax` are the job class's budget, with swap
 * off for the job and `OOMPolicy=kill` so the kernel ends the whole job together. A job past its memory budget is killed on its own; the
 * scopes of the other jobs are separate cgroups and are not touched. The runner never kills a job for back-pressure: only this limit does.
 *
 * Where there is no user manager (a server without a login session, a container) or on macOS, nothing can be enforced. The runner then holds
 * back instead: at most 2 jobs in all and 1 heavy whatever the settings say (`capUnenforced`), and `doctor` says so.
 *
 * The scope is created by the agent's own process start (`wrap` only changes the program and its arguments); everything else here runs through the
 * bounded capture the runner already has, so this file starts no program. Unit names are `fxr-<run id>-<tag><n>`, the tag being this runner's own: a
 * failed scope that is left over (the runner stopped before it read the verdict) can never block the next one.
 */
import path from "node:path";
import { jobClassOfRole, type JobClass } from "@fulcrumaxe/runner-protocol";
import type { GitCapture } from "../daemon/git.js";
import { findTools } from "../daemon/nixShell.js";
import { GIB } from "../daemon/footprints.js";
import { readHeadOrUndefined, readLinkOrUndefined, realPathOrUndefined, statOrUndefined } from "./probeHost.js";
import { CLOSE_EXTRA_FDS, JOB_KEEP_FD, resolveCloserPythonAmong, resolveTrustedToolAmong, type CloserPythonIo } from "./serviceSandbox.js";
import { BUDGET_MEMORY_GB, HEAVY_AUTO_FLOOR_GB, type RunnerSettings } from "../runnerSettings.js";

/** Without hard limits the runner takes at most this many jobs, and this many heavy ones. */
export const UNENFORCED_TOTAL = 2;
export const UNENFORCED_HEAVY = 1;
export const UNENFORCED_LINE = `per-job limits not enforced on this machine; concurrency capped (heavy ${UNENFORCED_HEAVY}, total ${UNENFORCED_TOTAL})`;

export interface Budget {
  memoryBytes: number;
  tasks: number;
}
export type Budgets = Record<JobClass, Budget>;

/**
 * The per-class budgets. The heavy memory budget is the person's own figure when they set one; otherwise it is derived from what heavy jobs
 * have measured (`learnedHeavyBytes`, the footprint store's class estimate): 1.5 times that, rounded up to whole GB, never below
 * `HEAVY_AUTO_FLOOR_GB` and never above the settable maximum or half the RAM. With nothing learned the estimate is the default footprint, so a fresh runner starts at 5 GB.
 */
export function budgetsOf(settings: Pick<RunnerSettings, "budget" | "heavyMemorySet">, learnedHeavyBytes?: number, totalMemBytes?: number): Budgets {
  // A derived budget is also held to half the machine's RAM (at least 2 GB, so the floor wins only where RAM allows it): one noisy learned sample
  // must not push the heavy memory gate beyond what the machine can ever show free. A person-set figure is never touched.
  const halfRamGb = totalMemBytes === undefined ? Infinity : Math.max(2, Math.floor(totalMemBytes / 2 / GIB));
  const heavyGb =
    settings.heavyMemorySet === true || learnedHeavyBytes === undefined
      ? settings.budget.heavy.memoryGb
      : Math.min(BUDGET_MEMORY_GB.heavy[1], halfRamGb, Math.max(HEAVY_AUTO_FLOOR_GB, Math.ceil((learnedHeavyBytes * 1.5) / GIB)));
  const of = (cls: JobClass): Budget => ({ memoryBytes: (cls === "heavy" ? heavyGb : settings.budget[cls].memoryGb) * GIB, tasks: settings.budget[cls].tasks });
  return { light: of("light"), heavy: of("heavy") };
}

/** The ceilings in force when limits cannot be enforced: never above the person's own setting. */
export function capUnenforced(settings: RunnerSettings, enforced: boolean): RunnerSettings {
  return enforced ? settings : { ...settings, ceilingTotal: Math.min(settings.ceilingTotal, UNENFORCED_TOTAL), ceilingHeavy: Math.min(settings.ceilingHeavy, UNENFORCED_HEAVY) };
}

/** What the engine asks of the limits for one job. */
export interface JobLimits {
  /** The program and arguments to start the agent with, and the environment the start needs. The agent's own environment is unchanged. */
  wrap(job: { runId: string; role: string }, command: string, args: readonly string[], env: Record<string, string>): { command: string; args: string[]; env: Record<string, string> };
  /** After the agent ended: whether the kernel killed the job for its memory budget. Clears the unit's record either way. */
  exceeded(runId: string): Promise<boolean>;
  /**
   * The highest memory this job's own scope has used so far (bytes), read from the scope's cgroup (`memory.peak`, else `memory.max_usage_in_bytes`);
   * undefined while the scope's cgroup cannot be found or read. It counts the agent only: the check step runs in the service's cgroup, not in the scope.
   * The cgroup disappears with the job, so the last figure read is kept and returned after that. Never blocks: early calls start finding the cgroup.
   */
  peak?(runId: string): number | undefined;
  /** Forgets the job's peak record and its cap. */
  release?(runId: string): void;
  /**
   * D#6 CARD-OOM-CAUSE-WORDS: the memory cap (bytes) this job's scope was started with, kept when `wrap` ran (the budget can change between jobs, so it is the figure the scope used, not today's setting).
   * Read once after `exceeded` answered true, then forgotten. Undefined for a job with no scope.
   */
  memoryCap?(runId: string): number | undefined;
}

export interface ScopeTools {
  systemdRun: string;
  systemctl: string;
  /** `env`, used inside the scope to take the runner's bus variables back out of the job's environment. */
  env: string;
  /** Runs first inside the scope and closes every descriptor above the ones the chain keeps (CLOSE_EXTRA_FDS); a real ELF program, never a wrapper script (`resolveCloserPython`). */
  python3: string;
}

export type ScopeSupport = { ok: true; tools: ScopeTools; runtimeDir: string } | { ok: false; reason: string };

export interface SupportDeps {
  platform: NodeJS.Platform;
  uid: number | undefined;
  /** `XDG_RUNTIME_DIR` as the runner has it; `/run/user/<uid>` when absent. */
  runtimeDir?: string | undefined;
  searchPath: string;
  /** TEST ONLY: stands in for the file system's real path, for a test whose made-up paths must not meet this machine's links. The trust decision always uses the kernel's own resolution (`realPathOrUndefined`) unless this is set; production never sets it, and no other field can replace the resolver. */
  testOnlyRealPath?(target: string): string | undefined;
  /** The first bytes of a file, to tell a program from a script; default: the file system's. */
  readHead?(target: string, length: number): Buffer | undefined;
  /** The owner and mode of a file, links followed; default: the file system's. */
  stat?(target: string): { uid: number; mode: number } | undefined;
  /** TEST ONLY: turns the link walk off, for a test whose made-up paths must not meet this machine's real links. Production never sets it (`trustIo`: absent means the file system's `readLink`, always: no caller can inject another). */
  testOnlySkipLinkWalk?: true;
  /** Test seam (see `CloserPythonIo.trustedStoreDirs`); the runner leaves it out. */
  trustedStoreDirs?: readonly string[] | undefined;
  /** Directories tried after `searchPath` (a service's PATH is often short). Default: the NixOS system profile, `/usr/bin` and `/bin`. */
  fallbackDirs?: readonly string[];
  capture: GitCapture;
  isDir(target: string): boolean;
  readText(target: string): string | undefined;
}

/** The file system's answers (or a test's) to the questions the trust rule asks about a program. */
export function trustIo(deps: Pick<SupportDeps, "testOnlyRealPath" | "readHead" | "stat" | "trustedStoreDirs" | "testOnlySkipLinkWalk">): CloserPythonIo {
  const readLink = deps.testOnlySkipLinkWalk === true ? undefined : readLinkOrUndefined;
  return { realPath: deps.testOnlyRealPath ?? realPathOrUndefined, head: deps.readHead ?? readHeadOrUndefined, stat: deps.stat ?? statOrUndefined, ...(readLink === undefined ? {} : { readLink }), trustedStoreDirs: deps.trustedStoreDirs };
}

/**
 * `systemd-run`, `systemctl` and `env`, each under the trust rule of the closer's python3 (`judgeTrustedTool`): a PATH entry a login controls cannot supply them, and `systemd-run` in particular runs before the closer, with whatever the
 * runner has open. Not found: one fixed sentence for the three; found but refused: the refusal that names the tool and the check.
 */
function findScopeTools(search: string, io: CloserPythonIo): { ok: true; systemdRun: string; systemctl: string; env: string } | { ok: false; reason: string } {
  const found: Record<string, string> = {};
  for (const name of ["systemd-run", "systemctl", "env"]) {
    const tool = resolveTrustedToolAmong(name, findTools(name, search), io);
    if (!tool.ok) return { ok: false, reason: tool.missing ? "systemd-run, systemctl or env was not found" : tool.reason };
    found[name] = tool.tool;
  }
  return { ok: true, systemdRun: found["systemd-run"]!, systemctl: found["systemctl"]!, env: found["env"]! };
}

const FALLBACK_DIRS = ["/run/current-system/sw/bin", "/usr/local/bin", "/usr/bin", "/bin"];
const PROBE_MS = 10_000;

/**
 * Whether per-job scopes work here, by trying one: the tools are found, the user manager's runtime directory exists, memory and pids are
 * delegated to the user manager, and a real throw-away scope with both limits starts and exits 0. The reason is a short fixed sentence.
 */
export async function detectScopeSupport(deps: SupportDeps): Promise<ScopeSupport> {
  if (deps.platform !== "linux") return { ok: false, reason: "this is not Linux" };
  const search = [deps.searchPath, ...(deps.fallbackDirs ?? FALLBACK_DIRS)].join(path.delimiter);
  const io = trustIo(deps);
  const found = findScopeTools(search, io);
  if (!found.ok) return { ok: false, reason: found.reason };
  const { systemdRun, systemctl, env } = found;
  const uid = deps.uid;
  const runtimeDir = deps.runtimeDir ?? (uid === undefined ? undefined : `/run/user/${uid}`);
  const python = resolveCloserPythonAmong(findTools("python3", search), io);
  if (!python.ok) return { ok: false, reason: python.reason };
  if (uid === undefined || runtimeDir === undefined || !path.isAbsolute(runtimeDir) || !deps.isDir(runtimeDir)) return { ok: false, reason: "no systemd user manager is running for this user" };
  const controllers = deps.readText(`/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`)?.split(/\s+/) ?? [];
  if (!controllers.includes("memory") || !controllers.includes("pids")) return { ok: false, reason: "the memory and pids controllers are not delegated to the user manager" };
  // The probe starts systemd-run like a job does: through the closer, so the runner's stray descriptors are not open in it.
  const start = closerLaunch(python.python3, systemdRun, ["--user", "--scope", "--quiet", "--collect", `--unit=fxr-probe-${Math.random().toString(36).slice(2, 10)}`, "-p", "MemoryMax=64M", "-p", "TasksMax=64", "--", env, "true"], JOB_KEEP_FD);
  const probe = await deps.capture(start.command, start.args, { XDG_RUNTIME_DIR: runtimeDir, PATH: search }, PROBE_MS);
  if (probe.code !== 0) return { ok: false, reason: "a test scope could not be started" };
  return { ok: true, tools: { systemdRun, systemctl, env, python3: python.python3 }, runtimeDir };
}

export interface ScopeLimitsConfig {
  tools: ScopeTools;
  runtimeDir: string;
  /** Read for every job, so a changed budget applies to the next job. */
  budgets: () => Budgets;
  capture: GitCapture;
  sleep?: (ms: number) => Promise<void>;
  /** Reads a small cgroup file; absent: `peak` always answers undefined. */
  readText?: ((target: string) => string | undefined) | undefined;
  /** Where the cgroup v2 tree is mounted (default: the usual mount under /sys). */
  cgroupRoot?: string;
}

interface PeakRecord {
  unit: string;
  /** The scope's cgroup path below the mount, once `systemctl show` has said it. */
  cgroup?: string;
  resolving: boolean;
  last?: number;
}

const CGROUP_PATH = /^\/[A-Za-z0-9_@.:\\-]+(?:\/[A-Za-z0-9_@.:\\-]+)*$/;
const PEAK_FILES = ["memory.peak", "memory.max_usage_in_bytes"];
const DEFAULT_CGROUP_ROOT = ["", "sys", "fs", "cgroup"].join("/");

/** What the descriptor closer can run as on this machine: the real python3, or the fixed reason there is none. */
export type CloserSupport = { ok: true; python3: string } | { ok: false; reason: string };

/**
 * The closer's python3, found on its own, apart from whether scopes work (a machine without a systemd user manager still has jobs that must not inherit the runner's descriptors).
 * The rules are `resolveCloserPython`'s. Linux only: the closer lists the process's descriptors in the proc file system, which other systems do not have the same way.
 */
export function detectCloser(deps: Pick<SupportDeps, "searchPath" | "fallbackDirs" | "testOnlyRealPath" | "readHead" | "stat" | "trustedStoreDirs" | "testOnlySkipLinkWalk">): CloserSupport {
  const search = [deps.searchPath, ...(deps.fallbackDirs ?? FALLBACK_DIRS)].join(path.delimiter);
  return resolveCloserPythonAmong(findTools("python3", search), trustIo(deps));
}

/** The three scope tools as they are found now, or undefined when any is missing or refused: what a refresh compares against the ones the live limits were built with. */
export function findScopeToolPaths(deps: Pick<SupportDeps, "searchPath" | "fallbackDirs" | "testOnlyRealPath" | "readHead" | "stat" | "trustedStoreDirs" | "testOnlySkipLinkWalk">): Pick<ScopeTools, "systemdRun" | "systemctl" | "env"> | undefined {
  const search = [deps.searchPath, ...(deps.fallbackDirs ?? FALLBACK_DIRS)].join(path.delimiter);
  const found = findScopeTools(search, trustIo(deps));
  return found.ok ? { systemdRun: found.systemdRun, systemctl: found.systemctl, env: found.env } : undefined;
}

/** The programs a scope-and-closer start needs (systemd-run, env and the closer's python3), or undefined when any is missing or refused. Nothing is started: this only looks. */
export function findLaunchTools(deps: Pick<SupportDeps, "searchPath" | "fallbackDirs" | "testOnlyRealPath" | "readHead" | "stat" | "trustedStoreDirs" | "testOnlySkipLinkWalk">): Pick<ScopeTools, "systemdRun" | "env" | "python3"> | undefined {
  const closer = detectCloser(deps);
  const search = [deps.searchPath, ...(deps.fallbackDirs ?? FALLBACK_DIRS)].join(path.delimiter);
  const found = findScopeTools(search, trustIo(deps));
  return closer.ok && found.ok ? { systemdRun: found.systemdRun, env: found.env, python3: closer.python3 } : undefined;
}

/** Thrown by `JobLimits.wrap` when a job may not start at all; the message is one fixed sentence and holds nothing of the job. */
export class JobStartRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "JobStartRefused";
  }
}

/** The one line for a machine whose jobs cannot be started, in the start-up output and `doctor`: without the closer a job would inherit whatever descriptors the runner has open. */
export const JOBS_REFUSED_LINE = "jobs will not start on this machine: they would inherit the runner's open descriptors";

/**
 * The chain without a scope: the closer first, then the command. It keeps descriptors 0 to `keepFd` and replaces itself with the command, so the command's process is the one the caller spawned.
 * The command's environment is the caller's own (nothing is added, nothing taken out).
 */
export function closerLaunch(python3: string, command: string, args: readonly string[], keepFd: number): { command: string; args: string[] } {
  if (!Number.isInteger(keepFd) || keepFd < 2 || keepFd > 9) throw new TypeError("the descriptor to keep is not one the chain can keep");
  return { command: python3, args: ["-I", "-S", "-c", CLOSE_EXTRA_FDS, String(keepFd), "--", command, ...args] };
}

/**
 * Limits for a machine where nothing can be enforced: no scope, so no memory or task limit, but the descriptor closer still runs first (python3 found), or, with no usable python3, no job starts
 * (`wrap` throws `JobStartRefused` with the closer's own fixed reason). Chosen over a Node-side spawn because Node's spawn closes nothing it did not open itself: a descriptor opened without close-on-exec
 * (OpenSSL's fopen of the CA bundle) passes into the child whatever `stdio` says (test/jobLimits.real.test.ts proves it), so there is no way to close them without a program that does.
 */
export function createCloserLimits(closer: CloserSupport): JobLimits {
  return {
    wrap(_job, command, args, env) {
      if (!closer.ok) throw new JobStartRefused(closer.reason);
      return { ...closerLaunch(closer.python3, command, args, JOB_KEEP_FD), env };
    },
    async exceeded() {
      return false;
    },
  };
}

/** What a scoped start needs besides the budget: the tools (they carry the python3 path) and the user manager's runtime directory. */
export interface ScopeAccess {
  tools: ScopeTools;
  runtimeDir: string;
}

/** What `setUpJobLimits` found: `scope` is set exactly when `enforced` is. */
export interface JobLimitsSetUp {
  enforced: boolean;
  limits?: JobLimits;
  reason?: string;
  closer?: CloserSupport;
  scope?: ScopeAccess;
}

/**
 * The limits for this machine: the scope limits where scopes work (and then they are enforced); otherwise the closer alone (`createCloserLimits`), which also holds a machine with no usable python3 back from
 * starting any job. Not Linux: no limits and no closer, as before (the closer reads the proc file system). `reason` is why nothing is enforced; `closer` is what the descriptor closer found.
 */
export async function setUpJobLimits(deps: SupportDeps, budgets: () => Budgets): Promise<JobLimitsSetUp> {
  if (deps.platform !== "linux") return { enforced: false, reason: "this is not Linux" };
  const closer = detectCloser(deps);
  if (!closer.ok) return { enforced: false, limits: createCloserLimits(closer), reason: closer.reason, closer };
  const support = await detectScopeSupport(deps);
  if (!support.ok) return { enforced: false, limits: createCloserLimits(closer), reason: support.reason, closer };
  return { enforced: true, limits: createScopeLimits({ tools: support.tools, runtimeDir: support.runtimeDir, budgets, capture: deps.capture, readText: deps.readText }), closer, scope: { tools: support.tools, runtimeDir: support.runtimeDir } };
}

/** What `createLiveJobLimits` needs to look again: the closer as it is now, and the whole set-up to run under it (`closer` is what `limits` was built with; `enforced` and `scope` are what that set-up found). */
export interface LiveLimitsSource {
  detect(): CloserSupport;
  /** The scope tools as they are found now (undefined: missing or refused). When the limits are enforced and these differ from the tools they were built with, the set-up is run again, so a tool that moved or went away is not kept. */
  detectTools?(): Pick<ScopeTools, "systemdRun" | "systemctl" | "env"> | undefined;
  rebuild(closer: CloserSupport): Promise<{ limits: JobLimits; closer: CloserSupport; enforced?: boolean; scope?: ScopeAccess }>;
}

export interface LiveJobLimits {
  /** One stable object the engine holds for the runner's whole life; what it starts jobs under is whatever the last `refresh` built. Undefined where there are no limits at all (not Linux). */
  limits: JobLimits | undefined;
  /** The closer the current limits were built with; undefined where there is none (not Linux, or a fixed test setup that gave none). */
  closer(): CloserSupport | undefined;
  /**
   * Whether the current limits enforce a memory and task limit. It follows the last `refresh`: a rebuild whose scope probe failed runs jobs without the limits, and the concurrency cap (`capUnenforced`) must read this,
   * not the answer from start-up, so the runner never runs the full number of jobs with no limit on any.
   */
  enforced(): boolean;
  /** The scope tools the current limits were built with (what an engine session's or a setup command's scoped start uses); undefined where scopes do not work. */
  scope(): ScopeAccess | undefined;
  /** Looks for python3 again; when the answer changed, rebuilds the limits from it. The claim gate calls this before it answers, so the gate and `wrap` always agree on the closer. */
  refresh(): Promise<CloserSupport | undefined>;
}

const sameCloser = (a: CloserSupport, b: CloserSupport): boolean => (a.ok ? b.ok && a.python3 === b.python3 : !b.ok && a.reason === b.reason);
const sameTools = (held: Pick<ScopeTools, "systemdRun" | "systemctl" | "env">, now: Pick<ScopeTools, "systemdRun" | "systemctl" | "env"> | undefined): boolean =>
  now !== undefined && held.systemdRun === now.systemdRun && held.systemctl === now.systemctl && held.env === now.env;

/**
 * The limits of a running daemon, kept current with the machine's python3 (the claim gate's own promise is that a fixed machine recovers without a restart, and a python3 that stops being usable stops the claims).
 * Without `source` (a fixed setup) nothing is looked at again. A job stays with the limits it started under, whatever is rebuilt meanwhile: the limits that wrapped a run are remembered by run id, and its exit check, memory
 * figures and release go to them, however many rebuilds come before it ends. The entry goes at `release` (or, for limits that have none, at the exit check, the last call there is).
 */
export function createLiveJobLimits(initial: { limits?: JobLimits; closer?: CloserSupport; enforced?: boolean; scope?: ScopeAccess }, source?: LiveLimitsSource): LiveJobLimits {
  let current = initial.limits;
  let closer = initial.closer;
  let enforced = initial.enforced ?? false;
  let scope = initial.scope;
  let busy: Promise<CloserSupport | undefined> | undefined;
  const owners = new Map<string, { made: JobLimits; unlimited: boolean; heavy: boolean }>();
  const ownerOf = (runId: string): JobLimits | undefined => owners.get(runId)?.made ?? current;
  const limits: JobLimits | undefined =
    initial.limits === undefined
      ? undefined
      : {
          wrap(job, command, args, env) {
            const made = current!;
            const heavy = jobClassOfRole(job.role) === "heavy";
            const unlimited = source !== undefined && !enforced;
            // A job claimed while the limits were enforced can reach here after a rebuild dropped to the closer alone. The cap for no limits (UNENFORCED_TOTAL, UNENFORCED_HEAVY) was not what it was
            // admitted under, so it is refused (fail closed) when starting it would put more jobs than that cap over no memory limit. The job is not lost: the refusal ends the start as `sandbox_unusable`.
            if (unlimited) {
              let total = 0;
              let heavies = 0;
              for (const [runId, entry] of owners) {
                if (!entry.unlimited || runId === job.runId) continue;
                total += 1;
                if (entry.heavy) heavies += 1;
              }
              if (total + 1 > UNENFORCED_TOTAL || (heavy && heavies + 1 > UNENFORCED_HEAVY)) throw new JobStartRefused("per-job limits are not enforced on this machine and too many jobs are already running without them");
            }
            const launch = made.wrap(job, command, args, env);
            owners.set(job.runId, { made, unlimited, heavy });
            return launch;
          },
          async exceeded(runId) {
            const owner = ownerOf(runId);
            const killed = (await owner?.exceeded(runId)) ?? false;
            if (owner !== undefined && owner.release === undefined) owners.delete(runId);
            return killed;
          },
          peak: (runId: string) => ownerOf(runId)?.peak?.(runId),
          release: (runId: string) => {
            const owner = ownerOf(runId);
            owners.delete(runId);
            owner?.release?.(runId);
          },
          memoryCap: (runId: string) => ownerOf(runId)?.memoryCap?.(runId),
        };
  const look = async (): Promise<CloserSupport | undefined> => {
    if (source === undefined || current === undefined) return closer;
    const found = source.detect();
    if (closer !== undefined && sameCloser(found, closer) && (scope === undefined || source.detectTools === undefined || sameTools(scope.tools, source.detectTools()))) return closer;
    const built = await source.rebuild(found);
    current = built.limits;
    closer = built.closer;
    enforced = built.enforced ?? false;
    scope = built.scope;
    return closer;
  };
  return {
    limits,
    closer: () => closer,
    enforced: () => enforced,
    scope: () => scope,
    refresh() {
      busy ??= look().finally(() => {
        busy = undefined;
      });
      return busy;
    },
  };
}

/**
 * The program and arguments that start `command` in a transient scope named `unit` with this budget (none: no limit properties, the scope only names and tracks the process); the runner's bus variables are taken back out
 * of the command's environment unless `keepBus` says the command needs them (the engine host finds its decide socket through `XDG_RUNTIME_DIR`).
 * The chain begins with the descriptor closer: the command inherits 0, 1, 2 and the descriptors up to `keepFd` (the ones the caller passes on purpose, named at each call site), and nothing else the runner had open.
 */
export function scopedLaunch(tools: Pick<ScopeTools, "systemdRun" | "env" | "python3">, unit: string, budget: Budget | undefined, command: string, args: readonly string[], keepFd: number, options: { keepBus?: boolean } = {}): { command: string; args: string[] } {
  if (!Number.isInteger(keepFd) || keepFd < 2 || keepFd > 9) throw new TypeError("the descriptor to keep is not one the chain can keep");
  const limits = budget === undefined ? [] : ["-p", `MemoryMax=${budget.memoryBytes}`, "-p", "MemorySwapMax=0", "-p", `TasksMax=${budget.tasks}`, "-p", "CPUWeight=100", "-p", "OOMPolicy=kill"];
  const closer = [tools.python3, "-I", "-S", "-c", CLOSE_EXTRA_FDS, String(keepFd), "--"];
  const rest = options.keepBus === true ? [command, ...args] : [tools.env, "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", command, ...args];
  // The closer runs before `systemd-run` as well as inside the scope: the runner's stray descriptors (a file opened without close-on-exec) would otherwise be open in systemd-run itself, with the scope manager's bus around it.
  return closerLaunch(tools.python3, tools.systemdRun, ["--user", "--scope", "--quiet", `--unit=${unit}`, ...limits, "--", ...closer, ...rest], keepFd);
}

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SETTLE_TRIES = 30;
const SETTLE_MS = 100;

export function createScopeLimits(config: ScopeLimitsConfig): JobLimits {
  const units = new Map<string, string>();
  const peaks = new Map<string, PeakRecord>();
  const caps = new Map<string, number>();
  const cgroupRoot = config.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
  const sleep = config.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let counter = 0;
  // A tag of this runner process in every unit name: a failed scope left by an earlier runner process can never take a name this one wants.
  const tag = Math.random().toString(36).slice(2, 8);
  const busEnv = { XDG_RUNTIME_DIR: config.runtimeDir };

  return {
    wrap(job, command, args, env) {
      if (!RUN_ID.test(job.runId)) throw new TypeError("run id is not a uuid");
      const budget = config.budgets()[jobClassOfRole(job.role)];
      const unit = `fxr-${job.runId}-${tag}${++counter}`;
      units.set(job.runId, unit);
      caps.set(job.runId, budget.memoryBytes);
      peaks.set(job.runId, { unit, resolving: false });
      return { ...scopedLaunch(config.tools, unit, budget, command, args, JOB_KEEP_FD), env: { ...env, ...busEnv } };
    },
    peak(runId) {
      const record = peaks.get(runId);
      if (record === undefined || config.readText === undefined) return undefined;
      if (record.cgroup === undefined) {
        // The scope exists a moment after the start, so each call tries again until the manager knows it.
        if (!record.resolving) {
          record.resolving = true;
          void config
            .capture(config.tools.systemctl, ["--user", "show", `${record.unit}.scope`, "-p", "ControlGroup"], busEnv, 5_000)
            .then((shown) => {
              const found = shown.code === 0 ? shown.stdout.match(/^ControlGroup=(\S+)/m)?.[1] : undefined;
              if (found !== undefined && CGROUP_PATH.test(found) && !found.split("/").includes("..")) record.cgroup = found;
            })
            .catch(() => undefined)
            .finally(() => {
              record.resolving = false;
            });
        }
        return record.last;
      }
      for (const file of PEAK_FILES) {
        const value = Number.parseInt(config.readText(`${cgroupRoot}${record.cgroup}/${file}`)?.trim() ?? "", 10);
        if (Number.isFinite(value) && value >= 0) {
          record.last = Math.max(record.last ?? 0, value);
          break;
        }
      }
      return record.last;
    },
    release(runId) {
      peaks.delete(runId);
      caps.delete(runId);
    },
    memoryCap(runId) {
      const cap = caps.get(runId);
      caps.delete(runId);
      return cap;
    },
    async exceeded(runId) {
      const unit = units.get(runId);
      units.delete(runId);
      if (unit === undefined) return false;
      const scope = `${unit}.scope`;
      // The manager notices the empty cgroup a moment after the last process is gone, so wait until the scope has left the active state.
      let result = "";
      for (let i = 0; i < SETTLE_TRIES; i++) {
        const shown = await config.capture(config.tools.systemctl, ["--user", "show", scope, "-p", "ActiveState", "-p", "Result"], busEnv, 5_000);
        const state = shown.stdout.match(/^ActiveState=(\S*)/m)?.[1];
        result = shown.stdout.match(/^Result=(\S*)/m)?.[1] ?? "";
        if (shown.code !== 0 || (state !== "active" && state !== "deactivating")) break;
        await sleep(SETTLE_MS);
      }
      // A scope that failed stays loaded until it is reset; clear it whatever the reason, so nothing is left behind.
      if (result !== "" && result !== "success") await config.capture(config.tools.systemctl, ["--user", "reset-failed", scope], busEnv, 5_000).catch(() => undefined);
      // The cap stays only for a run the kernel killed: `memoryCap` (or `release`) takes it. Any other end drops it here.
      if (result !== "oom-kill") caps.delete(runId);
      return result === "oom-kill";
    },
  };
}

/**
 * D#845 ON-13a3: an engine session on the standard tier (a machine with no microVM). The lifecycle handlers (`lifecycle.ts`) are the same; this file is the "VM" under them: a persistent root on this machine, the
 * egress proxy and forwarder, and ONE held program in a systemd user scope named `fx-engine-session-<repo id>` (never the host mode's `fx-engine-host-<repo id>`, which the lease guard's stop would kill), started through the runner's own `sandboxLaunch` (the host guest, ON-8e). The policy is
 * `ENGINE_SESSION_NETWORK` (the one constant, via `engineSessionPolicy`). The held program is the engine session's supervisor (`__engine-supervise`, ON-13b1) when `supervise` is given, else an idle `sleep infinity`; the unit, stop and sentinel are the same for both.
 *
 * THREAT MODEL. As the host guest's: the adversary is the repository and what the engine runs; at risk are the person's home directory, the runner's state directory (its keys and cloud credential) and the network.
 * The program runs under the host guest's sandbox (reads of home, state and the agent binary's directory denied; the only writes are its own root) and its only way out is the forwarder to the proxy on the closed policy.
 *  - The session outlives its job: the root, the proxy and the scope are kept by session id (the sandbox's own name, `fx-engine-<repo id>`), and the root stays until delete. Stop closes the proxy and ends the scope, and
 *    "ended" is the manager's word (`ActiveState` gone, so its `cgroup.procs` is gone); a scope that will not end is an error, never `ok`.
 *  - A scope this runner does not hold (it started before a restart) is never adopted: a resume ends it first, so the program in it never outlives the proxy it was given.
 *  - The repository token file is `$XDG_RUNTIME_DIR/fx-engine-session/<session id>/repo-token`: tmpfs only (a start refuses without it), directory 0700, file 0600, made empty and emptied again at every start and stop;
 *    ON-18 and ON-19 write its content. The path is the program's `FX_ENGINE_REPO_TOKEN_FILE`; the sandbox hides the user runtime directory and shows that one directory back read-only.
 *    gh's own config with the same token (`repo-token.gh/hosts.yml`, D#587 bug 101, `engineHost/ghConfig.ts`) is written beside it at every write, the same way.
 *  - Nothing is read from the root: a link a session leaves in it is never followed (the host guest's no-follow file operations).
 */
import { lstatSync, realpathSync, statfsSync } from "node:fs";
import path from "node:path";
import type { SandboxInventoryRow } from "@fulcrumaxe/runner-protocol";
import type { JobHandlerDeps } from "../daemon/jobHandler.js";
import type { GitCapture } from "../daemon/git.js";
import { GH_HOSTS_FILE, ghConfigDirOf, ghHostsYaml } from "../engineHost/ghConfig.js";
import { SESSION_READY_LINE } from "../engineHost/guestSession.js";
import { engineHostUnit } from "../engineHost/supervisor.js";
import { USER_RUNTIME_ROOT } from "../sandbox/hostSandbox.js";
import { SandboxNotFoundError, type SandboxComputeState } from "../sandbox/port.js";
import { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE } from "../sandbox/nestedProbe.js";
import { createHostGuest, ensureRunnerDir, HostGuestRefused, pathsOfRoot, removeRoot, rootNameOf, type HostGuest, type HostGuestDeps, type HostGuestScope } from "../setup/hostGuest.js";
import { VmRegistry } from "../vm/jobLifecycle.js";
import { MICROVM_NETWORK_ENV, REVERSE_HOSTS } from "../vm/sandboxd/guestEnv.js";
import type { ResumableVmPort } from "../vm/sandboxd/vmPort.js";
import type { GuestPaths } from "../vm/workspace/guestWorkspace.js";
import { SESSION_PREFIX, SESSION_VM_LIMIT_MS, type createEngineSessionHandlers } from "./lifecycle.js";
import { dialChannel } from "./standardChannel.js";
import { STANDARD_MODEL_URL } from "./standardRelay.js";
import { writeTokenFile } from "./tokenFile.js";

/** A refusal of the standard tier. Closed set; the lifecycle reports every one as the failed step's own word. */
export class StandardSessionRefused extends Error {
  constructor(readonly code: "runtime_dir_unusable" | "session_name" | "holder_failed" | "not_running" | "scope_not_ended" | "scope_state_unknown" | "scope_unavailable" | typeof APPARMOR_BWRAP_PROFILE) {
    super(code === APPARMOR_BWRAP_PROFILE ? `${code}: ${APPARMOR_BWRAP_SENTENCE}` : code);
    this.name = "StandardSessionRefused";
  }
}

const TMPFS_MAGIC = 0x01021994;
const TOKEN_DIR = "fx-engine-session";
/** The scope of an engine session. Distinct from the host mode's `fx-engine-host-<id>` (`engineHostUnit`): ending a session must never signal a host. */
export const engineSessionUnit = (repoGhId: number | string): string => `fx-engine-session-${String(repoGhId)}`;
const TOKEN_FILE = "repo-token";
const READY = SESSION_READY_LINE;
const BOOT_MS = 30_000;
const SCOPE_POLL_MS = 100;
const SCOPE_POLLS = 100;

/** Whether a directory is on a tmpfs (statfs magic number). */
export const onTmpfs = (dir: string): boolean => {
  try {
    return Number(statfsSync(dir).type) === TMPFS_MAGIC;
  } catch {
    // fx-swallow-ok: a directory that cannot be looked at is not shown to be tmpfs
    return false;
  }
};

/**
 * The CLI the supervisor starts, as a real path: the host sandbox hides the agent binary's directory, and the supervisor starts the CLI from inside it, so the one FILE is shown back read-only (never its directory, which holds other programs and
 * may sit above the runner's own directories). A link is followed here, once, and the target is what runs. A path that cannot be resolved is kept as given: the bind of it fails and the start ends as `holder_failed`.
 */
export function cliFile(claudePath: string): string {
  try {
    return realpathSync(claudePath);
  } catch {
    // fx-swallow-ok: a CLI that cannot be resolved is kept as given; the bind of it fails and the start is refused
    return claudePath;
  }
}

const covers = (outer: string, inner: string): boolean => outer === inner || inner.startsWith(outer.endsWith(path.sep) ? outer : `${outer}${path.sep}`);
/**
 * Whether a path may be shown back read-only to the engine's sandbox on top of its denials: never the home directory, and never a path that is, or contains, the state directory, the cache directory, the sessions' jobs root or the agent
 * binary's own (denied) directory: a bind of any of those would undo the denial.
 */
export function bindRefused(bound: string, roots: { home: string; stateDir: string; cacheDir: string; jobsRoot: string; binaryDir: string }): boolean {
  if (typeof bound !== "string" || bound === "") return true;
  const target = path.normalize(bound);
  // a root that is missing cannot be checked against, so the bind is refused (never a TypeError)
  const all = Object.values(roots) as unknown[];
  return !path.isAbsolute(target) || all.length < 5 || all.some((root) => typeof root !== "string" || root === "" || covers(target, path.normalize(root)));
}

/** The four proxy names of the guest table (`MICROVM_NETWORK_ENV`): the standard tier's forwarder listens on the same loopback port as the microVM's CONNECT relay (`EGRESS_FORWARD_PORT`; a test holds them equal). */
const PROXY_NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const;
const noProxyValue = (): string => {
  // the microVM value without its reverse-relay hosts (no hosts file points them at loopback here), plus the model relay's own host, so the CLI's plain-http model calls go straight to 5254
  const loopback = (MICROVM_NETWORK_ENV["NO_PROXY"] ?? "").split(",").filter((host) => host !== "" && !REVERSE_HOSTS.includes(host));
  return [...new Set([...loopback, new URL(STANDARD_MODEL_URL).hostname])].join(",");
};
/**
 * D#587 bug 112: the network names a standard-tier engine session's supervisor is held with, and so what the engine host and every tool shell it starts inherit (the supervisor passes the guest table's names on by name).
 * The sandbox has no network of its own; its one way out, the model aside, is the CONNECT forwarder on `127.0.0.1:5253` to the runner's egress proxy on `ENGINE_SESSION_NETWORK`. Without these names `gh`, `curl` and `git` try DNS
 * in an empty network namespace and fail. Taken from the guest table, never re-typed:
 *  - the proxy variables are the microVM's own values (the same port);
 *  - `NO_PROXY` is loopback only (the model base host is `127.0.0.1`), so the model keeps going through the relay on 5254 and never through the CONNECT proxy;
 *  - no git rewrite (`MICROVM_GIT_ENV`): it sends `github.com` to a plain-http reverse relay on loopback port 80 that only the microVM image serves. Here git follows the proxy variables and reaches `github.com:443` by CONNECT, which the
 *    session policy allows; the rewrite would leave git with no route at all.
 */
export const STANDARD_SESSION_NETWORK_ENV: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(PROXY_NAMES.map((name) => [name, MICROVM_NETWORK_ENV[name] as string])),
  NO_PROXY: noProxyValue(),
  no_proxy: noProxyValue(),
});

/**
 * The program a session's unit holds: the supervisor (the runner's own `__engine-supervise`, with the CLI's path in its environment) when `supervise` is given, else the idle holder. The supervisor is held in `supervisor` mode (the outer, unfiltered
 * sandbox level; every host it starts runs in an inner, filtered one, see `setup/hostGuest.ts`) with the CLI file readable. With the model relay (`relay`), the supervisor's own environment carries the one base URL the host's CLI is to use
 * (`ANTHROPIC_BASE_URL`, a constant of the runner, one of the names the supervisor passes on by name); no channel call can set it. It carries `STANDARD_SESSION_NETWORK_ENV` (bug 112) the same way.
 */
export function heldProgram(self: readonly string[], supervise: { claudePath: string } | undefined, relay = false): { cmd: string; args: string[]; env: Record<string, string>; mode?: "supervisor"; readPaths: string[] } {
  if (supervise === undefined) return { cmd: "sh", args: ["-c", `echo ${READY}; exec sleep infinity`], env: {}, readPaths: [] };
  const claude = cliFile(supervise.claudePath);
  return { cmd: self[0] ?? "", args: [...self.slice(1), "__engine-supervise"], env: { FX_ENGINE_CLAUDE: claude, ...STANDARD_SESSION_NETWORK_ENV, ...(relay ? { ANTHROPIC_BASE_URL: STANDARD_MODEL_URL } : {}) }, mode: "supervisor", readPaths: [claude] };
}

export interface StandardSessionDeps {
  /** The host guest's parts. `jobsRoot` is the sessions' own root directory (its sibling egress directory must not be the setup's); `scope` is required. */
  guest: HostGuestDeps;
  /** `XDG_RUNTIME_DIR` as the runner has it (undefined: no start). */
  xdgRuntimeDir: string | undefined;
  isTmpfs?: (dir: string) => boolean;
  /** Runs `systemctl --user` (and nothing else). */
  capture: GitCapture;
  sleep?: (ms: number) => Promise<void>;
  holderLimitMs?: number;
  /**
   * ON-13b1: the engine session's supervisor (the runner's own `__engine-supervise`, the same module the microVM runs) is the held program, with the CLI at `claudePath`. Left out, the held program is the idle holder.
   * The supervisor says the READY line once it listens and starts no host until its first tick, so the unit, the stop and the sentinel behave as they did with the holder.
   */
  supervise?: { claudePath: string } | undefined;
  /** The clock of the lease inventory's times. Left out, the wall clock. */
  now?: () => Date;
  /**
   * Upgrade path: whether a host-mode host may be using this scope name (`fx-engine-host-<id>.scope`): true when `engine-host.json` names it, or names no unit, with a live pid, or cannot be read.
   * Left out, a legacy scope is never ended (nothing can say it is not a host).
   */
  hostMayUse?: (unit: string) => boolean;
  /** Upgrade path: the argument vectors of the processes in a cgroup (`ControlGroup` of `systemctl show`), or undefined when they cannot be read. The entry point reads them (src names neither the cgroup mount nor the process table); left out, a legacy scope is never ended. */
  scopeArgvs?: ((controlGroup: string) => string[][] | undefined) | undefined;
  /** D#587 bug 21: the dial of the supervisor's channel (tests give a fake; the default is the checked dial). Used only when `supervise` is given. */
  dial?: typeof dialChannel;
}

export type StandardSessionParts = {
  vm: Pick<NonNullable<JobHandlerDeps["vm"]>, "guestOf" | "quiesce" | "lifecycle">;
  port: ResumableVmPort;
  /** The workspace and stage directories of the session a start has just made or woken (the seed step reads them right after). */
  paths: () => GuestPaths;
  state: (name: string) => Promise<SandboxComputeState>;
  /** Empties the session's token file (a stop that finds no scope up calls it: the content must not outlive the program that read it). */
  wipeToken: (name: string) => Promise<void>;
  /** ON-18b: replaces the session's token file with these bytes (0600, atomically). Refused unless this runner holds the session's program; the write is made before any await, so a stop that follows can only wipe it. */
  putToken: (name: string, token: Buffer) => Promise<void>;
  /** ON-18b: the sandbox rows the cloud renews a session's lease from: a session this runner holds whose scope is active, as `running`. A scope the manager cannot answer for is left out (no renewal on a guess). */
  inventory: () => Promise<SandboxInventoryRow[]>;
};

const isDir = (target: string): boolean => {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    // fx-swallow-ok: "no such entry" is the answer
    return false;
  }
};

export function createStandardSessionParts(deps: StandardSessionDeps): StandardSessionParts {
  // A scope given as a function is the live one (the runner's limits, looked at again as python3 changes): it is read for every systemd call and every start, so a session lives on whatever tools the machine has now, and a machine
  // without one at start-up refuses a start with `scope_unavailable` until it has one. A fixed scope is checked here, as before.
  const scopeNow = (): HostGuestScope => {
    const found = typeof deps.guest.scope === "function" ? deps.guest.scope() : deps.guest.scope;
    if (found === undefined) throw new StandardSessionRefused("scope_unavailable");
    return found;
  };
  if (typeof deps.guest.scope !== "function") scopeNow();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const tmpfs = deps.isTmpfs ?? onTmpfs;
  let latest: GuestPaths | undefined;
  const kept = new Map<string, { guest: HostGuest; command?: Awaited<ReturnType<HostGuest["hold"]>>; since?: Date }>();
  const clock = deps.now ?? (() => new Date());

  const unitOf = (name: string): string => {
    const id = name.startsWith(SESSION_PREFIX) ? name.slice(SESSION_PREFIX.length).match(/^\d{1,15}$/) : null;
    if (id === null) throw new StandardSessionRefused("session_name");
    return engineSessionUnit(id[0]);
  };
  const rootOf = (name: string): string => path.join(deps.guest.jobsRoot, rootNameOf(name));
  const tokenDirOf = (name: string): string => {
    if (deps.xdgRuntimeDir === undefined || !path.isAbsolute(deps.xdgRuntimeDir)) throw new StandardSessionRefused("runtime_dir_unusable");
    return path.join(deps.xdgRuntimeDir, TOKEN_DIR, name);
  };
  const ctl = async (...args: string[]) => {
    const scope = scopeNow();
    return deps.capture(scope.tools.systemctl, ["--user", ...args], { XDG_RUNTIME_DIR: scope.runtimeDir }, 5_000);
  };
  const unitActive = async (unit: string): Promise<boolean> => {
    const shown = await ctl("show", unit, "-p", "ActiveState");
    if (shown.code !== 0) throw new StandardSessionRefused("scope_state_unknown");
    return ["active", "activating", "deactivating"].includes(shown.stdout.match(/^ActiveState=(\S*)/m)?.[1] ?? "");
  };
  const scopeActive = (name: string): Promise<boolean> => unitActive(`${unitOf(name)}.scope`);
  /** Kills a scope and everything in it until the manager says it is gone. */
  async function endUnit(unit: string): Promise<void> {
    for (let i = 0; i < SCOPE_POLLS && (await unitActive(unit)); i++) {
      if (i % 10 === 0) await ctl("kill", "--signal=SIGKILL", unit);
      await sleep(SCOPE_POLL_MS);
    }
    if (await unitActive(unit)) throw new StandardSessionRefused("scope_not_ended");
    await ctl("reset-failed", unit).catch(() => undefined); // fx-swallow-ok: a scope that is gone has nothing to clear
  }
  /**
   * Upgrade path: an earlier build ran a session's holder in the scope the host mode uses (`fx-engine-host-<id>.scope`), and a runner restart does not end it. That scope is ended here only when it is shown to
   * be this session's holder: it is active, no host-mode host may be using the name (`hostMayUse`), and a process in it has this session's token directory as one whole argument (the holder's `--ro-bind <dir> <dir>`,
   * which a host's claude never has). Anything else, including a cgroup that cannot be read, leaves it alone: a live host must never be signalled.
   */
  async function endLegacyScope(name: string): Promise<void> {
    if (deps.hostMayUse === undefined || deps.scopeArgvs === undefined || deps.xdgRuntimeDir === undefined || !path.isAbsolute(deps.xdgRuntimeDir)) return;
    const unit = `${engineHostUnit(unitOf(name).slice(engineSessionUnit("").length))}.scope`;
    const shown = await ctl("show", unit, "-p", "ActiveState", "-p", "ControlGroup");
    if (shown.code !== 0 || !["active", "activating", "deactivating"].includes(shown.stdout.match(/^ActiveState=(\S*)/m)?.[1] ?? "")) return;
    if (deps.hostMayUse(unit)) return;
    const group = shown.stdout.match(/^ControlGroup=(\S+)/m)?.[1];
    const argvs = group === undefined ? undefined : deps.scopeArgvs(group);
    const dir = tokenDirOf(name);
    if (argvs === undefined || !argvs.some((argv) => argv.includes(dir))) return;
    if (deps.hostMayUse(unit)) return; // asked again right before the kill
    await endUnit(unit);
  }
  /** Ends the scope and everything in it, and returns only when the manager says it is gone (its cgroup, and so its `cgroup.procs`, with it). A legacy holder of the same session goes first. */
  async function endScope(name: string): Promise<void> {
    await endLegacyScope(name);
    await endUnit(`${unitOf(name)}.scope`);
  }
  /**
   * The token never reaches a disk and never lands in a directory somebody else chose: the runtime directory must be a normalized absolute tmpfs path, and it must be this user's own
   * runtime directory (or below it), so a mistaken or hostile `XDG_RUNTIME_DIR` cannot point the token at a shared tmpfs such as `/tmp` or `/dev/shm`.
   */
  function checkRuntime(): string {
    const dir = deps.xdgRuntimeDir;
    const uid = deps.guest.uid;
    if (dir === undefined || uid === undefined || !path.isAbsolute(dir) || path.normalize(dir) !== dir) throw new StandardSessionRefused("runtime_dir_unusable");
    const own = path.join(USER_RUNTIME_ROOT, String(uid));
    if (dir !== own && !dir.startsWith(`${own}${path.sep}`)) throw new StandardSessionRefused("runtime_dir_unusable");
    if (!tmpfs(dir)) throw new StandardSessionRefused("runtime_dir_unusable");
    return dir;
  }
  /**
   * D#587 bug 101: gh's own config for the session (`<token file>.gh/hosts.yml`, ghConfig.ts), written with the token file and in the same way (`writeTokenFile`: 0600, exclusive create, renamed into place),
   * so a gh reached through any PATH reads the same token. Its directory is the runner's (0700, inside the token directory the sandbox shows read-only). The YAML buffer is zeroed after the write.
   */
  function writeGhConfig(name: string, token: Buffer): void {
    const dir = ghConfigDirOf(path.join(tokenDirOf(name), TOKEN_FILE));
    ensureRunnerDir(dir, deps.guest.uid);
    const yaml = ghHostsYaml(token);
    try {
      writeTokenFile(path.join(dir, GH_HOSTS_FILE), yaml, deps.guest.uid as number);
    } finally {
      yaml.fill(0);
    }
  }
  /** The token file, made empty (0600) in its own 0700 directory, and gh's config with it (an empty `hosts.yml`: no login). */
  function emptyToken(name: string): string {
    ensureRunnerDir(path.join(checkRuntime(), TOKEN_DIR), deps.guest.uid);
    ensureRunnerDir(tokenDirOf(name), deps.guest.uid);
    writeTokenFile(path.join(tokenDirOf(name), TOKEN_FILE), Buffer.alloc(0), deps.guest.uid as number);
    writeGhConfig(name, Buffer.alloc(0));
    return path.join(tokenDirOf(name), TOKEN_FILE);
  }
  /** A guest over the session's root (made 0700 when it is new; a kept root that is not this user's, or not 0700, refuses). */
  function guestFor(name: string): void {
    ensureRunnerDir(deps.guest.jobsRoot, deps.guest.uid);
    ensureRunnerDir(rootOf(name), deps.guest.uid);
    kept.set(name, { guest: createHostGuest(deps.guest, name, rootOf(name)).guest });
    latest = pathsOfRoot(rootOf(name));
  }
  const entry = (name: string) => {
    const found = kept.get(name);
    if (found === undefined) throw new SandboxNotFoundError(name);
    return found;
  };
  async function stop(name: string): Promise<void> {
    const held = kept.get(name);
    await held?.command?.kill();
    if (held !== undefined) delete held.command;
    await endScope(name);
  }
  async function remove(name: string): Promise<void> {
    await stop(name);
    await kept.get(name)?.guest.close();
    kept.delete(name);
    removeRoot(rootOf(name));
    if (deps.xdgRuntimeDir !== undefined) removeRoot(tokenDirOf(name));
  }

  /** The state directory the supervisor listens in: `<root>/.fx-engine`, the engine directory the lifecycle writes `session.json` to. */
  const engineDirOf = (name: string): string => path.join(rootOf(name), ".fx-engine");
  /** A dial of a session this runner holds. */
  const channel = async (name: string): Promise<Awaited<ReturnType<typeof dialChannel>>> => {
    unitOf(name);
    const uid = deps.guest.uid;
    if (kept.get(name)?.command === undefined || uid === undefined) throw new StandardSessionRefused("not_running");
    return (deps.dial ?? dialChannel)(engineDirOf(name), uid);
  };

  const port: ResumableVmPort = {
    ...(deps.supervise === undefined ? {} : { channel }), // no supervisor, no channel: the lifecycle then takes the unchanged no-channel path
    async create(name) {
      unitOf(name);
      checkRuntime();
      await remove(name); // a start that asks for no resume replaces whatever was kept
      guestFor(name);
      emptyToken(name);
    },
    async resume(name) {
      if (!isDir(rootOf(name))) throw new SandboxNotFoundError(name);
      if (kept.get(name)?.command !== undefined) return; // a session this runner holds is simply taken again
      await endScope(name);
      guestFor(name);
      emptyToken(name);
    },
    startEgress: async () => undefined, // the proxy starts when the closed policy is given (`updateNetworkPolicy`)
    async waitGuest(name, signal) {
      const held = entry(name);
      if (held.command !== undefined && (await scopeActive(name))) return;
      if (held.command !== undefined) await stop(name); // the program ended on its own: it is started again
      const program = heldProgram(deps.guest.selfCommand, deps.supervise, deps.guest.modelRelay !== undefined);
      let command: Awaited<ReturnType<HostGuest["hold"]>>;
      const roots = { home: deps.guest.home, stateDir: deps.guest.stateDir, cacheDir: deps.guest.cacheDir, jobsRoot: deps.guest.jobsRoot, binaryDir: deps.guest.binaryDir };
      // a bind that would undo a denial (the home directory, or a path holding the state, cache or jobs directory) is never made
      if (program.readPaths.some((bound) => bindRefused(bound, roots))) throw new StandardSessionRefused("holder_failed");
      try {
        command = held.command = await held.guest.hold({ cmd: program.cmd, args: program.args, unit: unitOf(name), env: { ...program.env, FX_ENGINE_REPO_TOKEN_FILE: path.join(tokenDirOf(name), TOKEN_FILE) }, readPaths: [tokenDirOf(name), ...program.readPaths], limitMs: deps.holderLimitMs ?? SESSION_VM_LIMIT_MS, ...(program.mode === undefined ? {} : { mode: program.mode }) });
      } catch (error) {
        // Ubuntu's bubblewrap profile refuses the inner sandbox level: its own word, for either held program, so nothing reads it as a holder that failed for no reason
        if (error instanceof HostGuestRefused && error.code === APPARMOR_BWRAP_PROFILE) throw new StandardSessionRefused(APPARMOR_BWRAP_PROFILE);
        // a supervisor that cannot be held (no bubblewrap, no filter for this architecture) is never held some other way: no one-level supervisor, no unfiltered host
        if (program.mode === undefined) throw error;
        throw new StandardSessionRefused("holder_failed");
      }
      // booted is the program's own word: it is inside the sandbox, past the forwarder's start, and about to idle (the supervisor says the same line)
      const said = (async () => {
        for await (const chunk of command.logs()) if (chunk.stream === "stdout" && typeof chunk.data === "string" && chunk.data.includes(READY)) return true;
        return false;
      })();
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<false>((resolve) => void (timer = setTimeout(() => resolve(false), BOOT_MS)));
      const aborted = new Promise<false>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true }));
      const up = await Promise.race([said, late, aborted]);
      clearTimeout(timer);
      held.since = clock();
      if (!up || !(await scopeActive(name))) {
        await stop(name).catch(() => undefined); // fx-swallow-ok: the failure below is the word; a scope still up is the next stop's
        throw new StandardSessionRefused("holder_failed");
      }
    },
    releaseEgress: async (name) => void (await kept.get(name)?.guest.close()),
    stop,
    destroy: remove,
    delete: remove,
  };
  /** A stop that finds the scope already gone: whatever a token file still holds is wiped all the same (the file and its directory stay, empty; nothing is made when the session has none). */
  const wipeToken = async (name: string): Promise<void> => {
    unitOf(name);
    if (deps.xdgRuntimeDir !== undefined && isDir(tokenDirOf(name))) emptyToken(name);
  };

  const putToken = async (name: string, token: Buffer): Promise<void> => {
    unitOf(name);
    const uid = deps.guest.uid;
    if (kept.get(name)?.command === undefined || uid === undefined) throw new StandardSessionRefused("not_running");
    checkRuntime();
    writeTokenFile(path.join(tokenDirOf(name), TOKEN_FILE), token, uid);
    writeGhConfig(name, token);
  };
  const inventory = async (): Promise<SandboxInventoryRow[]> => {
    const rows: SandboxInventoryRow[] = [];
    for (const [name, held] of kept) {
      if (held.command === undefined || held.since === undefined) continue;
      if (await scopeActive(name).catch(() => false)) rows.push({ name, state: "running", created_at: held.since.toISOString(), last_used_at: clock().toISOString(), disk_bytes: 0, snapshot_count: 0, snapshot_age_s: null }); // fx-swallow-ok: an unanswered scope is not running here
    }
    return rows;
  };

  return {
    port,
    wipeToken,
    putToken,
    inventory,
    paths: () => {
      if (latest === undefined) throw new StandardSessionRefused("session_name");
      return latest;
    },
    state: async (name) => {
      try {
        if (await scopeActive(name)) return "running";
        return isDir(rootOf(name)) ? "stopped" : "gone";
      } catch {
        // fx-swallow-ok: the lifecycle reports an unknown state as its own failure word
        return "unknown";
      }
    },
    vm: {
      guestOf: async (handle) => entry(handle.sandboxName).guest,
      quiesce: async (handle) => void emptyToken(handle.sandboxName), // the token's content is wiped before every stop; the file stays, empty
      lifecycle: {
        port,
        registry: new VmRegistry(),
        caps: { maxVms: 1, maxVcpus: 1, maxMemoryMb: 256, snapshotDir: deps.guest.jobsRoot, snapshotQuotaBytes: 1 },
        request: { vcpus: 1, memoryMb: 1 },
        readMemAvailableBytes: () => Number.MAX_SAFE_INTEGER,
      },
    },
  };
}

type SessionHandlers = ReturnType<typeof createEngineSessionHandlers>;

/**
 * The handlers for each job's engine (`sandbox_engine`, asked again for every job, as the setup's are): a microVM runner uses the VM stack, any other the standard tier. A tier this build has none of is the
 * closed `engine_unsupported` on the first step, and nothing is started. Undefined when neither exists, so the dispatcher reports `kind_unsupported`.
 */
export function sessionHandlersFor(handlers: { microvm: SessionHandlers | undefined; standard: SessionHandlers | undefined }, engine: () => "microvm" | "os_sandbox"): SessionHandlers | undefined {
  if (handlers.microvm === undefined && handlers.standard === undefined) return undefined;
  const pick = <K extends keyof SessionHandlers>(kind: K): SessionHandlers[K] =>
    (async (context: Parameters<SessionHandlers[K]>[0]) => {
      const chosen = (engine() === "microvm" ? handlers.microvm : handlers.standard)?.[kind] as ((context: unknown) => Promise<void>) | undefined;
      if (chosen === undefined) await context.reporter.report({ step: "admission", state: "failed", failure_code: "engine_unsupported", failure_reason: "no_guest" });
      else await chosen(context);
    }) as SessionHandlers[K];
  return { engine_session_start: pick("engine_session_start"), engine_session_stop: pick("engine_session_stop"), engine_session_delete: pick("engine_session_delete") };
}

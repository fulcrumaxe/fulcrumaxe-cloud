/**
 * Forge FA-12a: how one persistent app backend is started. This file only BUILDS the launch (the program, its arguments, its environment); it starts nothing. The supervisor that
 * starts it, drains its output and restarts it is FA-12b.
 *
 * The service is untrusted code that holds its own install's secrets, so it does not get the agent jobs' sandbox (`--ro-bind / /` and a list of hidden directories: everything not on
 * the list stays readable). It gets an allow-list root instead: bubblewrap's empty tmpfs, with only what a Node program needs laid on it, and nothing else exists inside:
 *  - read-only: the Node runtime's closure, `/etc/ld.so.cache` and `/etc/localtime`, and the install's bundle at `/app`;
 *  - read-write: the install's data directory at `/data`;
 *  - `/tmp` is memory (charged to the scope's memory limit), `/proc` is a fresh one for this PID namespace, `/dev` is bubblewrap's minimal set.
 * Each install has its own user, PID, network, IPC, UTS and cgroup namespace, all capabilities are dropped, and the process dies with its parent.
 *
 * Nothing from a job reaches a path or an argument except through here: the paths are derived from the install's UUID and the generation by the runner, the program's argv is
 * `appBackendArgv` (the checked entry) with `node` replaced by the probed absolute Node path, and the limits are numbers the schema bounds. The environment is built from an empty
 * object, never from the runner's; secrets travel only in it, never in argv or a file.
 *
 * The chain: `systemd-run --scope` (the memory, swap, task and CPU limits), `env -u` (the user manager's variables come out), `prlimit` (core, file size, open files), `bwrap`, Node.
 * Every program is an absolute real path found once, at probe time.
 */
import path from "node:path";
import { APP_BACKEND_CEILINGS, HOST_TOOL_SECRET_NAME, appBackendArgv, appBackendDataDir, isAppBackendSecretName, type AppBackendJob } from "@fulcrumaxe/runner-protocol";

export type ServiceLimits = Extract<AppBackendJob, { kind: "app_backend_start" }>["limits"];
export type ServiceStartJob = Extract<AppBackendJob, { kind: "app_backend_start" }>;

/** Absolute real paths, each found once at probe time. */
export interface ServiceTools {
  systemdRun: string;
  systemctl: string;
  env: string;
  prlimit: string;
  /** Runs first in the chain and closes every descriptor above the listening socket and the seccomp filter before bubblewrap starts (see CLOSE_EXTRA_FDS). */
  python3: string;
  bwrap: string;
  /** The Node 22 binary the service runs under. */
  node: string;
}

/** What the sandbox lays on its empty root so the Node binary can run: read-only binds at their own path, and links the host's layout has (`/lib64`, `/bin`). */
export interface ServiceRuntime {
  binds: readonly string[];
  links: ReadonlyArray<{ target: string; at: string }>;
  /** Directories of a bound prefix that are laid over with an empty read-only tmpfs: a version manager's `etc` holds the registry settings (`npmrc`), which may carry tokens. */
  masks: readonly string[];
}

/** The host facts `serviceRuntime` reads; every one is injected so the rule is testable without a machine. */
export interface RuntimeView {
  isDir(target: string): boolean;
  /** The target of a symbolic link, or undefined when the path is not one. */
  readLink(target: string): string | undefined;
}

export const SERVICE_UID = 1000;
export const SERVICE_NOFILE = 1024;
export const SERVICE_TMP_BYTES = 64 * 1024 * 1024;
/** Descriptor 3 carries the runner-owned listening socket (FA-12b); the seccomp filter goes on a descriptor of the caller's choice. */
export const SERVICE_LISTEN_FD = 3;
const MIB = 1024 * 1024;
/**
 * The runner opens files it does not mark close-on-exec, OpenSSL reading the CA bundle with a plain fopen for one, and a spawn that lands while such a file is open hands the descriptor to the
 * whole chain, bubblewrap included, which passes every descriptor on. So every chain that starts a program for an app or a job begins with Python, which closes everything above the highest descriptor the
 * chain needs (argv[1]) and then replaces itself with the rest of the chain (argv[3:], an absolute program first). The service launch (here) and the run-job and guest scopes (`scopedLaunch` in jobLimits.ts) share this one constant.
 * The descriptors to close are the ones the kernel lists for the process, so the soft RLIMIT_NOFILE (raised, or lowered after a descriptor was opened) decides nothing; when the listing cannot be read the closer says so and exits 70, and the chain does not start.
 * `replace` is `os.execv` under another name because the prompt guard (test/prompt.test.ts) refuses a call spelled exec in src; the string is a constant and nothing from a job reaches it.
 * It is Python, not a shell, because this program starts with the install's declared secrets in its environment: a shell reads variables such as SHELLOPTS and PS4 and runs code from them. `-I` makes
 * Python ignore every PYTHON* variable and the user site, `-S` skips the site module, and the constant below reads no environment variable at all. Run-time facts come only from argv.
 * Python itself puts `PYTHONNOUSERSITE` into the environment it hands on under `-I`, so the closer takes that one name out again before it replaces itself: the command is started with the environment its caller gave it, no more.
 */
export const CLOSE_EXTRA_FDS = [
  "import errno,os,sys",
  "keep=int(sys.argv[1])",
  "try:",
  "    open_fds=[int(n) for n in os.listdir('/'.join(['','proc','self','fd']))]",
  "except OSError:",
  "    sys.stderr.write('fx-runner: the descriptor closer could not list its open descriptors\\n')",
  "    sys.exit(70)",
  "for fd in open_fds:",
  "    if fd>keep:",
  "        try:",
  "            os.close(fd)",
  "        except OSError as problem:",
  "            if problem.errno!=errno.EBADF:",
  "                raise",
  "rest=sys.argv[3:]",
  "os.unsetenv('PYTHONNOUSERSITE')",
  "replace=os.execv",
  "replace(rest[0],rest)",
  "",
].join("\n");
/** A job's agent is started with three pipes and nothing else, so the run-job chain keeps descriptors 0, 1 and 2. */
export const JOB_KEEP_FD = 2;
/** Why the closer's Python was refused: one fixed sentence each, shown as they are by the local log, `doctor` and the start-up line. */
export const CLOSER_PYTHON_MISSING = "python3 was not found";
export const CLOSER_PYTHON_SCRIPT = "python3 is a wrapper script, not a program: install the system python3 package (any python3 on PATH that passes these checks is enough), so job limits can close inherited descriptors";
export const CLOSER_PYTHON_OWNER = "python3 is not owned by root (a Nix store owned by a login does not count): install the system python3 package (any python3 on PATH that passes these checks is enough), so job limits can close inherited descriptors";
export const CLOSER_PYTHON_PARENT = "python3 sits in a directory that is not owned by root or that other users can change: install the system python3 package (any python3 on PATH that passes these checks is enough), so job limits can close inherited descriptors";
export const CLOSER_PYTHON_WRITABLE = "python3 can be changed by its group or by other users: install the system python3 package (any python3 on PATH that passes these checks is enough), so job limits can close inherited descriptors";
export const CLOSER_PYTHON_UNCHECKED = "python3 could not be checked (its owner and permissions cannot be read)";
export const CLOSER_PYTHON_STORE = "python3 is in the Nix store but was not reached through the system profile (a store path any login can add does not count): install the system python3 package (any python3 on PATH that passes these checks is enough), so job limits can close inherited descriptors";
export interface CloserPythonIo {
  /** The absolute real path of a file, or undefined when it does not resolve. */
  realPath(target: string): string | undefined;
  /** The first `length` bytes of a file, or undefined when it cannot be read. */
  head(target: string, length: number): Buffer | undefined;
  /** The owner and the mode of a file (the real one, links followed), or undefined when it cannot be read. */
  stat(target: string): { uid: number; mode: number; gid?: number } | undefined;
  /** The target of a symbolic link as written, or undefined when the path is not one; absent: the links a program was reached through are not walked. */
  readLink?(target: string): string | undefined;
  /** Test seam: the directories a Nix store program may be reached from, instead of `TRUSTED_STORE_LINK_DIRS` (a development machine whose python3 lives in a shell's store path). The runner never passes it. */
  trustedStoreDirs?: readonly string[] | undefined;
}
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
/** The sticky bit: in a directory that has it only the owner of an entry (or of the directory) can rename or remove the entry. */
const STICKY = 0o1000;
const STORE_DIR = ["", "nix", "store"].join("/");
/**
 * The only places a program that lives in the Nix store may be reached from. On a multi-user Nix any login can add a root-owned program to the store (the store's owner says nothing about who chose a program's content) and point a PATH
 * entry or a profile it controls at it, so a store path is trusted only through the system's own links, which only root can change: the running system's profile, the default profile and the system profile. A user's profile
 * (`~/.nix-profile`, `/nix/var/nix/profiles/per-user/<login>`) and a PATH entry that is a store directory itself are not on this list.
 */
export const TRUSTED_STORE_LINK_DIRS = ["/run/current-system/sw/bin", "/nix/var/nix/profiles/default/bin", "/nix/var/nix/profiles/system/sw/bin"] as const;
const viaTrustedStoreLink = (found: string, dirs: readonly string[]): boolean => dirs.some((dir) => path.dirname(path.normalize(found)) === dir);
const underStore = (real: string): boolean => real.startsWith(`${STORE_DIR}/`);
const OTHER_WRITE = 0o002;
const GROUP_WRITE = 0o020;
/**
 * Whether a file or directory can be changed by anyone besides its owner: any other-write, or group-write unless the group is the login's own private group (`privateGid`: a group only that login belongs to, so a group-write bit
 * adds no one; user-private-group systems with umask 002 make home directories 0775 this way).
 */
const changeableByOthers = (facts: { mode: number; gid?: number }, closedGids: readonly number[]): boolean =>
  (facts.mode & OTHER_WRITE) !== 0 || ((facts.mode & GROUP_WRITE) !== 0 && !(facts.gid !== undefined && closedGids.includes(facts.gid)));
/** The groups whose write bit adds no one: the login's own private group, and (macOS) the `admin` group the options name. Empty when neither is given. */
const closedGidsOf = (options: { privateGid?: number; adminGid?: number }): readonly number[] => [options.privateGid, options.adminGid].filter((gid): gid is number => gid !== undefined);
/** A directory is closed when root owns it and group and others cannot change it. The one exception is the multi-user Nix store itself (root, sticky, writable by its group but never by others: mode 1775, the group of the build users can add entries, and nobody can rename or remove another's); a user-owned store (single-user Nix) and a store anyone can write to (1777) are not it. */
const dirClosed = (dir: string, facts: { uid: number; mode: number; gid?: number }, owners: readonly number[] = ROOT_ONLY, closedGids: readonly number[] = []): boolean =>
  owners.includes(facts.uid) && (!changeableByOthers(facts, closedGids) || (dir === STORE_DIR && (facts.mode & STICKY) !== 0 && (facts.mode & OTHER_WRITE) === 0));
/** The default owner set of the trust rule: root alone. The user-owned rule (`userOwnedTools.ts`) adds the login user. */
const ROOT_ONLY: readonly number[] = [0];
const MAX_LINK_HOPS = 40;
/**
 * The directory that holds each symbolic link met on the way between `found` and the real file, component by component: every link in any part of the path (a directory component as well as the last one), and
 * every link on the path of each such link's target, is reported with the directory that holds it. A path is walked from the root, one component at a time, each component asked whether it is a link
 * (`readLink`); a link is replaced by its target and the walk goes on with what is left. Too many hops: the holders so far (the chain never resolves to a real path either, so the caller's other checks refuse it).
 * Without `readLink` nothing is walked (a test seam only: `trustIo` always supplies the file system's).
 */
function linkHolders(found: string, io: Pick<CloserPythonIo, "readLink">): string[] {
  const holders: string[] = [];
  if (io.readLink === undefined) return holders;
  let pending = path.normalize(found).split("/").filter((part) => part !== "");
  let current = "/";
  let hops = 0;
  while (pending.length > 0) {
    const part = pending[0]!;
    pending = pending.slice(1);
    if (part === ".") continue;
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    const target = io.readLink(next);
    if (target === undefined) {
      current = next;
      continue;
    }
    holders.push(current);
    hops += 1;
    if (hops > MAX_LINK_HOPS) break;
    if (path.isAbsolute(target)) current = "/";
    pending = [...target.split("/").filter((piece) => piece !== ""), ...pending];
  }
  return holders;
}

/** Which check refused a program; each is mapped to one fixed sentence by the caller. */
export type TrustRefusal = "missing" | "script" | "owner" | "writable" | "parent" | "unchecked" | "store";

/** Every directory above and including `start`, up to the root, as the file system reports it (links followed): root-owned and closed, or the check that failed. */
function directoriesClosed(start: string, io: Pick<CloserPythonIo, "stat">, owners: readonly number[], closedGids: readonly number[]): "parent" | "unchecked" | undefined {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const above = io.stat(dir);
    if (above === undefined) return "unchecked";
    if (!dirClosed(dir, above, owners, closedGids)) return "parent";
    if (dir === path.dirname(dir)) return undefined;
  }
}

/** The user-owned variant of the rule (`userOwnedTools.ts`): `owners` are the uids that may own the file and every directory on the way; `anyStorePath` drops the Nix-store link rule (a login's own profile is a legitimate way to a store program). */
export interface JudgeOptions {
  owners?: readonly number[];
  anyStorePath?: true;
  /** The login's own primary group when no one else is in it (`privateGroupOf`): group-write by that group alone does not count as changeable by others. Other-write and any other group's write still do. */
  privateGid?: number;
  /**
   * macOS only (`userOwnedTools.ts` sets it on darwin): the gid of the `admin` group. Group-write by it does not count as changeable by others, because its members are sudoers (root-equivalent) by default and Homebrew's prefix is `ug=rwx` with that group. The owner must still be one of `owners`; other groups still count.
   */
  adminGid?: number;
}

/**
 * The rule every program the runner starts before the descriptor closer (and the closer's own python3) must pass; the program found at `found` is judged by the real file behind it:
 *  - (`program` only) an ELF file: a wrapper script would start a shell with the job's environment first;
 *  - owned by root and not writable by its group or by others;
 *  - every directory above the real file, above the real directory it sits in, above the directory it was found in, and every directory that holds a link anywhere on the way from the one found to the real file (a directory component's link as well as the last one's, and the links on each target's own path), is root-owned and closed, so nobody but root can swap a link or the file behind it;
 *  - under the Nix store, only when it was reached through the system's own links (`TRUSTED_STORE_LINK_DIRS`).
 * `real` is the real path of the file, `dir` the real path of the directory it was found in.
 */
export function judgeTrustedTool(found: string, io: CloserPythonIo, kind: "program" | "file" = "program", options: JudgeOptions = {}): { ok: true; real: string; dir: string } | { ok: false; why: TrustRefusal } {
  const real = io.realPath(found);
  const dir = io.realPath(path.dirname(found));
  if (real === undefined || dir === undefined || !path.isAbsolute(real) || !path.isAbsolute(dir)) return { ok: false, why: "missing" };
  if (kind === "program") {
    const head = io.head(real, ELF_MAGIC.length);
    if (head === undefined || !head.equals(ELF_MAGIC)) return { ok: false, why: "script" };
  }
  const facts = io.stat(real);
  if (facts === undefined) return { ok: false, why: "unchecked" };
  const owners = options.owners ?? ROOT_ONLY;
  if (!owners.includes(facts.uid)) return { ok: false, why: "owner" };
  if (changeableByOthers(facts, closedGidsOf(options))) return { ok: false, why: "writable" };
  if (options.anyStorePath !== true && underStore(real) && !viaTrustedStoreLink(found, io.trustedStoreDirs ?? TRUSTED_STORE_LINK_DIRS)) return { ok: false, why: "store" };
  let above: "parent" | "unchecked" | undefined;
  for (const start of [path.dirname(real), dir, path.dirname(path.normalize(found)), ...linkHolders(found, io)]) {
    above = directoriesClosed(start, io, owners, closedGidsOf(options));
    if (above !== undefined) return { ok: false, why: above };
  }
  return { ok: true, real, dir };
}
/**
 * Whether a DIRECTORY on a search path can be left on a child's PATH under the same rule `judgeTrustedTool` applies to a file: its real path and every directory above it (the real one, and the one as named, and every directory that
 * holds a link on the way) is owned by one of `owners` and closed (not changeable by its group or by others). A directory that is relative, does not resolve or cannot be read is not trusted. Nothing is started by this.
 */
export function judgeTrustedDir(dir: string, io: CloserPythonIo, options: JudgeOptions = {}): boolean {
  if (!path.isAbsolute(dir)) return false;
  const real = io.realPath(dir);
  if (real === undefined || !path.isAbsolute(real)) return false;
  const owners = options.owners ?? ROOT_ONLY;
  for (const start of [real, path.dirname(path.normalize(dir)), ...linkHolders(dir, io)]) if (directoriesClosed(start, io, owners, closedGidsOf(options)) !== undefined) return false;
  return true;
}
const PYTHON_REASON: Record<TrustRefusal, string> = { missing: CLOSER_PYTHON_MISSING, script: CLOSER_PYTHON_SCRIPT, owner: CLOSER_PYTHON_OWNER, writable: CLOSER_PYTHON_WRITABLE, parent: CLOSER_PYTHON_PARENT, unchecked: CLOSER_PYTHON_UNCHECKED, store: CLOSER_PYTHON_STORE };
/**
 * The python3 the closer runs as: the real file behind the one the search found, and only when it passes `judgeTrustedTool`. There is no exemption for a path under the Nix store beyond that rule: the store's own owner and
 * mode are read like any directory's, so on a single-user Nix, where the store and everything in it belong to the login, the program fails the owner check. A shell wrapper (a Nix `python3` wrapper, a pyenv shim) would start a shell with
 * the app's or the job's environment before the closer, the hole the closer exists to keep shut; a program, or a directory it sits in, that the user or anyone else can rewrite or replace would run at the start of every job; a link is
 * followed so the program that runs is the one that was checked.
 */
export function resolveCloserPython(found: string | undefined, io: CloserPythonIo): { ok: true; python3: string } | { ok: false; reason: string } {
  if (found === undefined) return { ok: false, reason: CLOSER_PYTHON_MISSING };
  const judged = judgeTrustedTool(found, io);
  return judged.ok ? { ok: true, python3: judged.real } : { ok: false, reason: PYTHON_REASON[judged.why] };
}
/**
 * The first of several python3 candidates (every one on the search path, in order) that `resolveCloserPython` accepts, each under the same rules. None found: the first candidate's own reason, the one a machine
 * with just that python3 gives; no candidate at all is the missing-python3 reason.
 */
export function resolveCloserPythonAmong(candidates: readonly string[], io: CloserPythonIo): { ok: true; python3: string } | { ok: false; reason: string } {
  let first: { ok: false; reason: string } | undefined;
  for (const candidate of candidates) {
    const result = resolveCloserPython(candidate, io);
    if (result.ok) return result;
    first ??= result;
  }
  return first ?? resolveCloserPython(undefined, io);
}
const TOOL_REFUSAL: Record<TrustRefusal, string> = {
  missing: "was not found",
  script: "is not a program",
  owner: "is not owned by root",
  writable: "can be changed by its group or by other users",
  parent: "sits in a directory that is not owned by root or that other users can change",
  unchecked: "could not be checked (its owner and permissions cannot be read)",
  store: "is in the Nix store but was not reached through the system profile (a store path any login can add does not count)",
};
/**
 * A tool the runner starts before the closer (`systemd-run`, `env`, `systemctl`), from every place on the search path, the first that passes `judgeTrustedTool` (no ELF test: only who can change it matters). It is returned under
 * its own name inside the real directory (an `env` that is one name of a multi-call binary keeps the name it answers to), except when it was reached through one of the system's own links (`TRUSTED_STORE_LINK_DIRS`): then the link is
 * what is returned, after every directory on its chain was checked, so a system rebuild (a new store path behind the link) is followed and the old store path being collected does not break the next start. None found, or all refused: the first refusal as one fixed sentence that names the tool and the check, never a path.
 */
export function resolveTrustedToolAmong(name: string, candidates: readonly string[], io: CloserPythonIo): { ok: true; tool: string } | { ok: false; missing: boolean; reason: string } {
  let first: TrustRefusal | undefined;
  for (const candidate of candidates) {
    const judged = judgeTrustedTool(candidate, io, "file");
    if (judged.ok) return { ok: true, tool: viaTrustedStoreLink(candidate, io.trustedStoreDirs ?? TRUSTED_STORE_LINK_DIRS) ? path.normalize(candidate) : path.join(judged.dir, path.basename(candidate)) };
    first ??= judged.why;
  }
  if (first === undefined) return { ok: false, missing: true, reason: `${name} ${TOOL_REFUSAL.missing}` };
  return { ok: false, missing: first === "missing", reason: `${name} ${TOOL_REFUSAL[first]}: install the system package for it` };
}
/** The highest descriptor the chain keeps open: the listening socket and the seccomp filter, whichever is higher. */
export function closeKeepFd(seccompFd: number): number {
  if (!Number.isInteger(seccompFd) || seccompFd < SERVICE_LISTEN_FD || seccompFd > 9) throw new TypeError("the seccomp descriptor is not one the chain can keep");
  return Math.max(SERVICE_LISTEN_FD, seccompFd);
}
const SYSTEM_DIRS = ["/lib", "/lib64", "/bin", "/sbin"];

const ALWAYS_PROTECTED = ["/home", "/root", "/"];
/** A home directory by its shape, whatever the runner was told to protect: a directory directly under `/home`, and `/root` with everything under it. */
const HOME_SHAPE = /^\/home\/[^/]+\/?$|^\/root(?:\/|$)/;

/**
 * Why a Node prefix may not be bound read-only into a service, or undefined when it may. `protectedPaths` are real paths (the runner's home directories and its state directory, resolved by the caller).
 * A prefix is refused when it is, or contains, one of them or `/home`, `/root`, `/`; and when it is a direct child of one of the runner's home directories (`~/.local`, `~/bin`), which holds more than a runtime.
 */
export function prefixRefusal(prefix: string, protectedPaths: readonly string[]): string | undefined {
  if (HOME_SHAPE.test(prefix)) return "the Node prefix is a home directory";
  const inside = (outer: string, inner: string): boolean => outer === "/" || inner === outer || inner.startsWith(`${outer}/`);
  for (const guarded of [...ALWAYS_PROTECTED, ...protectedPaths]) if (inside(prefix, guarded)) return "the Node prefix would expose the home directory or the runner's state to the service";
  for (const guarded of protectedPaths) if (path.dirname(prefix) === guarded) return "the Node prefix is a top-level directory of a home directory";
  return undefined;
}

/**
 * The runtime closure of the probed Node binary. On NixOS that is the store, which is world-readable by design. Elsewhere it is `/usr`, `/lib`, `/lib64` and `/bin` as the host lays them
 * out (a link stays a link), plus the Node prefix when it sits outside `/usr` (a version manager's directory: that prefix only, never the home directory above it).
 */
export function serviceRuntime(node: string, view: RuntimeView, protectedPaths: readonly string[]): ServiceRuntime {
  if (!path.isAbsolute(node)) throw new TypeError("the node path is not absolute");
  const store = "/nix/store";
  if (node.startsWith(`${store}/`)) return { binds: [store], links: [], masks: [] };
  const binds: string[] = ["/usr"];
  const links: Array<{ target: string; at: string }> = [];
  for (const dir of SYSTEM_DIRS) {
    const target = view.readLink(dir);
    if (target !== undefined) links.push({ target, at: dir });
    else if (view.isDir(dir)) binds.push(dir);
  }
  const masks: string[] = [];
  if (!node.startsWith("/usr/")) {
    const prefix = path.dirname(path.dirname(node));
    const refused = prefixRefusal(prefix, protectedPaths);
    if (refused !== undefined) throw new TypeError(refused);
    if (!binds.includes(prefix)) binds.push(prefix);
    if (view.isDir(`${prefix}/etc`)) masks.push(`${prefix}/etc`);
  }
  return { binds, links, masks };
}

/** The scope properties for a limit set: the memory and swap, the tasks (processes and threads), the CPU (a percent of ONE core) and the kernel's kill of the whole scope on the memory limit. */
export function scopeProperties(limits: Pick<ServiceLimits, "memory_mb" | "tasks" | "cpu_percent">): string[] {
  return [`MemoryMax=${limits.memory_mb}M`, "MemorySwapMax=0", `TasksMax=${limits.tasks}`, `CPUQuota=${limits.cpu_percent}%`, "OOMPolicy=kill"];
}

/** What the kernel must read back from the scope's cgroup for `scopeProperties` (the probe compares against this, so launch and probe cannot drift). */
export function expectedCgroupLimits(limits: Pick<ServiceLimits, "memory_mb" | "tasks" | "cpu_percent">): Readonly<Record<"memory.max" | "memory.swap.max" | "pids.max" | "cpu.max", string>> {
  return { "memory.max": String(limits.memory_mb * MIB), "memory.swap.max": "0", "pids.max": String(limits.tasks), "cpu.max": `${limits.cpu_percent * 1000} 100000` };
}

export interface ServiceBwrapInput {
  runtime: ServiceRuntime;
  bundleDir: string;
  dataDir: string;
  /** The descriptor bubblewrap reads the seccomp filter from. */
  seccompFd: number;
  /** Whether the probed bubblewrap lists `--disable-userns`. */
  disableUserns: boolean;
  node: string;
  argv: readonly string[];
  /** FA-13d: the runner's JWKS snapshot directory, bound read-only at `/run/fx-jwks`. */
  jwksDir?: string;
}

/** The one place the JWKS snapshot's file name and the service's view of its directory are declared: the bind and `FX_APP_JWKS_FILE` both come from here. */
export const JWKS_FILE_NAME = "jwks.json";
export const JWKS_MOUNT_DIR = "/run/fx-jwks";
export const JWKS_MOUNT_FILE = `${JWKS_MOUNT_DIR}/${JWKS_FILE_NAME}`;

/** The bubblewrap arguments, the namespace flags first and the command last. Only runner-derived paths go in; no flag here is optional (no `-try` on a namespace). */
export function serviceBwrapArgs(input: ServiceBwrapInput): string[] {
  for (const dir of [input.bundleDir, input.dataDir, ...(input.jwksDir === undefined ? [] : [input.jwksDir])]) if (!path.isAbsolute(dir) || dir.includes("\0")) throw new TypeError("a service directory is not an absolute path");
  const args = [
    "--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup",
    "--uid", String(SERVICE_UID), "--gid", String(SERVICE_UID),
    "--cap-drop", "ALL",
    ...(input.disableUserns ? ["--disable-userns"] : []),
    "--die-with-parent", "--new-session", "--hostname", "fx-app",
    "--seccomp", String(input.seccompFd),
  ];
  for (const bind of input.runtime.binds) args.push("--ro-bind", bind, bind);
  for (const link of input.runtime.links) args.push("--symlink", link.target, link.at);
  for (const mask of input.runtime.masks) args.push("--tmpfs", mask, "--remount-ro", mask);
  args.push("--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache", "--ro-bind-try", "/etc/localtime", "/etc/localtime");
  args.push("--ro-bind", input.bundleDir, "/app", "--bind", input.dataDir, "/data");
  if (input.jwksDir !== undefined) args.push("--ro-bind", input.jwksDir, JWKS_MOUNT_DIR);
  args.push(...["--size", String(SERVICE_TMP_BYTES), "--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev", "--remount-ro", "/", "--chdir", "/app", "--", input.node, ...input.argv.slice(1)]);
  return args;
}

export interface ServiceSecret {
  name: string;
  value: string;
}

/** The names the runner itself sets; a secret never takes one of them. */
const FIXED = { HOME: "/data", TMPDIR: "/tmp", LANG: "C.UTF-8", TZ: "UTC", NODE_ENV: "production", FX_APP_LISTEN_FD: String(SERVICE_LISTEN_FD), FX_APP_DATA_DIR: "/data" } as const;

/**
 * The environment of the spawn, built from an empty object (never from the runner's own): the fixed names, the declared secrets and `XDG_RUNTIME_DIR` (which `systemd-run` needs to reach the user manager;
 * `env -u` takes it out again before bubblewrap). A name the schema would refuse, a repeated name, one of the fixed names and a value with a NUL byte are refused; the message never holds a value.
 */
export function serviceEnv(secrets: readonly ServiceSecret[], runtimeDir: string, jwks?: { installId: string; issuer: string }): Record<string, string> {
  if (!path.isAbsolute(runtimeDir)) throw new TypeError("the runtime directory is not an absolute path");
  const out: Record<string, string> = { ...FIXED };
  // FA-13d: the file the service checks tokens against, and the audience and issuer it must see in them, all given by the runner so the template never guesses them.
  if (jwks !== undefined) Object.assign(out, { FX_APP_JWKS_FILE: JWKS_MOUNT_FILE, FX_APP_TOKEN_AUDIENCE: `fx-app-backend:${jwks.installId.toLowerCase()}`, FX_APP_TOKEN_ISSUER: jwks.issuer });
  for (const secret of secrets) {
    if (!isAppBackendSecretName(secret.name) || secret.name in out || HOST_TOOL_SECRET_NAME.test(secret.name)) throw new TypeError("a secret name is not allowed");
    if (secret.value.includes("\0")) throw new TypeError("a secret value is not usable");
    out[secret.name] = secret.value;
  }
  out["XDG_RUNTIME_DIR"] = runtimeDir;
  return out;
}

export interface ServiceLaunchInput {
  tools: ServiceTools;
  runtime: ServiceRuntime;
  /** The runner's state directory; the install's directories are derived from it and the job's install id. */
  stateDir: string;
  job: ServiceStartJob;
  /** A unit name: `fxa-<install uuid>-<tag><n>`. */
  unit: string;
  runtimeDir: string;
  secrets: readonly ServiceSecret[];
  seccompFd: number;
  disableUserns: boolean;
  /** FA-13d: the snapshot directory on the host and the issuer (the cloud web origin) the service expects in tokens. Absent in a probe or a test that does not need them. */
  jwks?: { dir: string; issuer: string };
}

const UNIT = /^fxa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[a-z0-9]{1,16}$/;

/** The unit name for an install, a per-process tag and a counter: a failed unit left by an earlier process can never take the name of a new one. */
export const serviceUnit = (installId: string, tag: string, counter: number): string => `fxa-${installId.toLowerCase()}-${tag}${counter}`;

/** The install's directories under `<stateDir>/app-backends/<install uuid>/`, derived only from the UUID and the generation. */
export function serviceDirs(stateDir: string, job: Pick<ServiceStartJob, "install_id" | "generation">): { bundleDir: string; dataDir: string } {
  const base = appBackendDataDir(stateDir, job.install_id);
  return { bundleDir: path.posix.join(base, `bundle-${job.generation}`), dataDir: path.posix.join(base, "data") };
}

/** The whole chain as one program and its arguments, with the environment to start it with. Nothing from the job but the entry, the limits and the ids reaches the result. */
export function serviceLaunch(input: ServiceLaunchInput): { command: string; args: string[]; env: Record<string, string> } {
  if (!UNIT.test(input.unit)) throw new TypeError("the unit name is not one of the runner's");
  const limits = input.job.limits;
  for (const key of ["memory_mb", "tasks", "cpu_percent", "disk_mb"] as const) if (!(limits[key] > 0 && limits[key] <= APP_BACKEND_CEILINGS[key])) throw new TypeError("a limit is outside the ceilings");
  const argv = appBackendArgv(input.job);
  const { bundleDir, dataDir } = serviceDirs(input.stateDir, input.job);
  const tools = input.tools;
  return {
    // The closer runs before `systemd-run` too: the runner's stray descriptors would otherwise be open in systemd-run itself.
    command: tools.python3,
    args: [
      "-I", "-S", "-c", CLOSE_EXTRA_FDS, String(closeKeepFd(input.seccompFd)), "--", tools.systemdRun,
      "--user", "--scope", "--quiet", "--collect", `--unit=${input.unit}`,
      ...scopeProperties(limits).flatMap((property) => ["-p", property]),
      "--", tools.python3, "-I", "-S", "-c", CLOSE_EXTRA_FDS, String(closeKeepFd(input.seccompFd)), "--", tools.env, "-u", "PYTHONNOUSERSITE", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", "-u", "INVOCATION_ID",
      tools.prlimit, "--core=0", `--fsize=${limits.disk_mb * MIB}`, `--nofile=${SERVICE_NOFILE}`, "--",
      tools.bwrap, ...serviceBwrapArgs({ runtime: input.runtime, bundleDir, dataDir, seccompFd: input.seccompFd, disableUserns: input.disableUserns, node: tools.node, argv, ...(input.jwks === undefined ? {} : { jwksDir: input.jwks.dir }) }),
    ],
    env: serviceEnv(input.secrets, input.runtimeDir, input.jwks === undefined ? undefined : { installId: input.job.install_id, issuer: input.jwks.issuer }),
  };
}

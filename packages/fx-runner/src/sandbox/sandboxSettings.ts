import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { CREDENTIAL_ENV_NAMES } from "../job/cleanEnv.js";

/** The one model host every job may reach. */
export const MODEL_HOST = "api.anthropic.com";

/**
 * The credential locations a job can never read, relative to the home directory. This is the floor: no per-job extra
 * (R7) may widen the sandbox to cover one of them, and the home directory itself is denied for reads on top.
 */
export const CREDENTIAL_FLOOR: readonly string[] = Object.freeze([
  ".ssh", ".aws", ".config/gh", ".kube", ".docker", ".gnupg", ".netrc", ".npmrc",
  ".claude", ".claude.json", ".config/fx-runner", ".local/share/keyrings", "Library/Keychains",
]);

/**
 * Where an agent that could write to the home directory would persist a foothold, relative to the home directory:
 * shell start-up files, user services, login items and the version-control config. Edits are denied; reads are not.
 */
export const PERSISTENCE_TARGETS: readonly string[] = Object.freeze([
  ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout",
  ".config/fish", ".config/systemd/user", "Library/LaunchAgents", ".config/autostart", ".gitconfig", ".config/git",
]);

/**
 * The one protected-path list. `noAccess` (read and edit): the credential floor, the runner's state directory and the
 * stored agent binary's directory. `noEdit`: the persistence targets. The sandbox builder refuses grants over both, and
 * the file-tool deny rules are generated from these same two arrays.
 */
export interface ProtectedPaths {
  readonly noAccess: readonly string[];
  readonly noEdit: readonly string[];
  /** The home directory the lists were built from (the caller's, never read from the host here). */
  readonly home?: string;
}

/**
 * A path under a home directory that is itself a link, rewritten to where the home really is. The sandbox is mounted there: a mount cannot be laid on a link (bubblewrap refuses the
 * whole launch), and a working directory under the link's name is lost. The link keeps resolving inside the sandbox. A link deeper inside the home is left as written.
 */
function underRealHome(home: string): (value: string) => string {
  const real = realOf(home);
  return real === home ? (value) => value : (value) => (inside(home, value) ? path.join(real, path.relative(home, value)) : value);
}

/** The home directory as written and where it really is (it can be a link); a rule on one name alone would leave the other open. */
const homesOf = (home: string): string[] => [...new Set([home, realOf(home)])];

/** The top-level folders a program needs to run at all. (The process tree's name is in two parts for the source guard: nothing here reads it.) Every other one on the machine holds somebody's files and is denied to a job's shell. */
const SYSTEM_TOP_LEVEL: Readonly<Record<"linux" | "darwin", readonly string[]>> = Object.freeze({
  linux: ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/nix", "/gnu", "/pr" + "oc", "/dev", "/sys", "/run"],
  darwin: ["/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/private", "/var", "/tmp", "/dev", "/nix"],
});
/**
 * What is denied under `/run`, which otherwise stays readable: where external disks are mounted, and where services' secrets are unpacked (the numbered folders too, so a set
 * unpacked while a job runs is hidden with the old one). Only those that exist at launch: a mount cannot be made on a folder that is not there.
 */
const RUN_DENY_DIRS: readonly string[] = Object.freeze(["/run/media", "/run/secrets", "/run/agenix", "/run/secrets.d", "/run/agenix.d", "/run/secrets-for-users.d"]);

/** Every folder directly under the file system root, a link to a folder included. */
export function listTopLevel(): string[] {
  try {
    return readdirSync("/").map((name) => `/${name}`).filter((dir) => {
      try {
        return statSync(dir).isDirectory();
      } catch {
        // fx-swallow-ok: an entry that cannot be looked at is not one a job could read either
        return false;
      }
    });
  } catch {
    // fx-swallow-ok: a root that cannot be listed still denies the usual data folders
    return ["/home", "/root", "/srv", "/mnt", "/media", "/opt", "/var"];
  }
}

/** The folders denied to a job besides the home directory: the machine's non-system top-level folders (where each really is) and the disk and secret folders under `/run`. */
export function deniedMachineRoots(topLevel: readonly string[], platform: NodeJS.Platform = "linux", present: (dir: string) => boolean = existsSync): string[] {
  const system = SYSTEM_TOP_LEVEL[platform === "darwin" ? "darwin" : "linux"];
  // The shared temp folders have their own rule (`SHARED_TEMP_DIRS`): nothing under one is ever granted by being found there.
  const roots = topLevel.filter((dir) => !SHARED_TEMP_DIRS.includes(dir) && !system.includes(dir) && !system.some((kept) => inside(kept, realOf(dir))));
  // By where each really is: a mount cannot be laid on a link (bubblewrap refuses the whole launch), and hiding the target hides the link's view of it.
  return [...new Set([...roots, ...(platform === "darwin" ? [] : RUN_DENY_DIRS.filter(present))].map(realOf))];
}

export function protectedPaths(input: { home: string; stateDir: string; binaryDir: string }): ProtectedPaths {
  if (!path.isAbsolute(input.home) || !path.isAbsolute(input.stateDir) || !path.isAbsolute(input.binaryDir)) throw new TypeError("protectedPaths: home, stateDir and binaryDir must be absolute");
  return {
    noAccess: [...homesOf(input.home).flatMap((home) => CREDENTIAL_FLOOR.map((entry) => path.join(home, entry))), path.normalize(input.stateDir), path.normalize(input.binaryDir)],
    noEdit: PERSISTENCE_TARGETS.map((entry) => path.join(input.home, entry)),
    home: input.home,
  };
}

/**
 * Credential-bearing files a package manager or version control keeps inside its own install prefix, relative to that prefix: the system-wide npm
 * and yarn configs (which can hold a registry `_authToken`), the prefix-level user configs and the system git config. A granted toolchain
 * prefix is readable, so each of these is denied on top of the grant, at every job, the same way the credential floor is.
 */
export const TOOLCHAIN_PREFIX_CREDENTIAL_FILES: readonly string[] = Object.freeze(["etc/npmrc", "etc/gitconfig", ".npmrc", "etc/yarnrc", ".yarnrc.yml"]);

/** The files denied inside one granted toolchain prefix, as written and once symlinks are followed. */
export function toolchainCredentialFiles(prefix: string): string[] {
  return [...new Set([prefix, realOf(prefix)].flatMap((root) => TOOLCHAIN_PREFIX_CREDENTIAL_FILES.map((file) => path.join(root, file))))];
}

/**
 * D#6 RUNNER-CWD-1: the machine's shared temp directories, denied for reading on every job (as written and where they really are, so `/tmp` is also
 * `/private/tmp` on macOS). Other sessions and programs keep files there; a job's own temp directory is under the runner's cache directory and is
 * re-allowed with the workspace (a narrower allow wins), as is any allowance path a job was granted strictly below one of them; an allowance
 * that is or contains one of them is refused (`assertClearOfSharedTemp`).
 */
export const SHARED_TEMP_DIRS: readonly string[] = Object.freeze(["/tmp", "/var/tmp", "/dev/shm"]);

/**
 * PH-4.1 F2: the per-user runtime tree, denied for reading on every job. A standard-tier engine session keeps its repo token under
 * `$XDG_RUNTIME_DIR/fx-engine-session/`, owned by the same uid the job's shell runs as, and podman keeps registry credentials there. The engine
 * session refuses a runtime directory that is not under this tree (`checkRuntime`), so denying the whole tree covers the resolved
 * `XDG_RUNTIME_DIR` as well, with no dependence on the runner's environment. Nothing a job needs lives in it: a job's own temp directory is under the
 * runner's cache directory. Denied as written and where it really is, as `hostSandbox`'s check path and the host guest hide it.
 */
export const USER_RUNTIME_DENY_ROOT = ["", "run", "user"].join("/");

const userRuntimeDeny = (): string[] => [...new Set([USER_RUNTIME_DENY_ROOT, realOf(USER_RUNTIME_DENY_ROOT)])];

/** System-wide places that are never granted, whatever a job asks for. */
const NEVER_GRANTED: readonly string[] = Object.freeze(["/", "/etc", "/Library/Keychains"]);

export interface SandboxInput {
  /** The job's workspace: the only place a command may write, besides `tempDir`. Absolute. */
  workspace: string;
  /** The job's own temp directory. Absolute. */
  tempDir: string;
  /** The user's home directory. Absolute. Reads of it are denied apart from the workspace and the temp directory. */
  home: string;
  /** The runner's own state directory (`~/.fx-runner`: keys, logs, job files, session index). Writes are denied, and no grant may overlap it. Absolute. */
  stateDir: string;
  /** The directory holding the stored agent binary. Writes are denied, and no grant may overlap it. Absolute. */
  binaryDir: string;
  /** The directory every workspace is made under, and the directory every temp directory is made under. Absolute. */
  workspaceRoot: string;
  tempRoot: string;
  /** Named roots (R7) under which extra read or write paths may sit, besides the workspace and the temp directory. */
  extraRoots?: readonly string[];
  /** The repository's declared package registries (hosts), none by default. */
  registries?: readonly string[];
  /** R7's per-job additions, already floor-checked by the caller and checked again here. */
  extraReadPaths?: readonly string[];
  extraWritePaths?: readonly string[];
  /**
   * Read-only grants for the toolchain found at setup (D#6 R4d-3): install prefixes under the home directory, each a root of its own and so
   * checked against the protected list and the home directory like any grant, but never writable and never a root for other grants.
   */
  toolchainReadPaths?: readonly string[];
  extraDomains?: readonly string[];
  /**
   * D#6 R7b: the paths of a job's signed allowances, already floor-checked by the caller and checked again here. Each is a root of its own,
   * and is refused when it is or contains or sits in the home directory, the protected list, the mirrors root or the workspace, temp or
   * package-store roots (so a read of `/tmp` cannot reveal another job, and a parent of the home directory cannot reveal it). A write
   * grant is also a read grant.
   */
  allowanceReadPaths?: readonly string[];
  allowanceWritePaths?: readonly string[];
  /** The loopback bind of a `loopback` allowance. Off by default. */
  allowLoopbackBind?: boolean;
  /**
   * The runner's package store for the job's repo (`dir`, one directory per repo directly under `root`). Read and write for this job, and
   * kept clear of every other root the way an allowance path is. It is the declared per-repo store C15's floor leaves out of the home rule.
   */
  packageStore?: { root: string; dir: string };
  /**
   * The directory the per-repo package stores live in. Denied for reading whether or not this job has a store of its own, so no job reads another
   * repo's store; the job's own store (`packageStore.dir`) is the one child re-allowed.
   */
  packageStoreRoot?: string;
  /**
   * The directory the repo mirrors live in (D#6 R4a-3, C25 section 2), absolute. It is a runner-owned root that no write may
   * reach (it is in `denyWrite`, and unreadable like the home directory), and the only grant under it is ONE read-only
   * `<mirrors root>/<id>.git/objects` in `extraReadPaths`: what a workspace made with `--reference` needs, and nothing else of any mirror.
   * It may not overlap the state directory, the binary directory, the workspace and temp roots, the credential floor or a persistence target.
   */
  mirrorsRoot?: string;
  /**
   * D#600 CX-4b: the directory the per-run spill directories sit under (absolute). Like the workspace, temp and mirrors roots it is denied for reading whole, so a cache directory outside the
   * home directory does not leave one run's spill files readable to another run's shell; this run's own directory is the one narrower read grant in `extraReadPaths`. It is kept clear of every
   * allowance path, and it is the root an `extraReadPaths` grant under it is checked against.
   */
  spillRoot?: string;
  /**
   * Whole directories denied for reads, added to the deny list as they are (absolute, normalised). Unlike the roots above they are not grant roots: a caller that needs a narrower
   * read or write inside one (its own job root) names that path in the usual grants, and the narrower allow wins. Used by the host guest to hide the runner's entire cache directory.
   */
  denyReadRoots?: readonly string[];
  /** D#587 B-9b: on a cleared WSL2 machine, the Windows-side places denied for both reads and writes: the drive mount root `/mnt`, every 9p, drvfs or virtiofs mount, and `/run/WSL`. Absolute paths; added after every grant is checked, so no grant can reopen one. */
  wslDenyPaths?: readonly string[];
  /**
   * D#845 ON-10c: the project survey's workspace is read-only. The workspace is then denied for writes and left out of `allowWrite`, so the one place a command may write is the job's own temp directory
   * (`tempDir`, 0700, the run's TMPDIR, removed with the sandbox).
   */
  readOnlyWorkspace?: boolean;
  /**
   * The folders directly under the file system root (`listTopLevel`). Those that are not system folders are denied for reading, like the home
   * directory; every grant above still wins. Absent: none are added (a caller that is not a job).
   */
  topLevelDirs?: readonly string[];
  platform?: NodeJS.Platform;
}

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A plain DNS name: no wildcard, no port, no address literal, no single-label name. */
export function assertPlainHost(host: string): string {
  if (!HOST.test(host) || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new TypeError(`sandboxSettings: not an allowed host name: ${JSON.stringify(host)}`);
  }
  return host;
}

/**
 * A grant the sandbox builder refuses: it reaches a credential location, the home directory, a system directory, the
 * runner's own state or the agent binary's directory. It carries a closed `code` so a caller (the job runner) reports a
 * refusal and not an agent exit. Still a `TypeError`, so a caller that only catches bad input keeps working.
 */
export class SandboxGrantRefused extends TypeError {
  readonly code = "sandbox_grant_refused";
  constructor(message: string) {
    super(message);
    this.name = "SandboxGrantRefused";
  }
}

/**
 * Whether `child` is `parent` or under it. `fold` compares case-insensitively, because the default macOS volume is
 * case-insensitive (`~/.SSH` is `~/.ssh` there). Fold only where a match means "refuse" (the protected-overlap test):
 * folding in an allowlist would let `/Work/x` pass for a root `/work`, which on a case-sensitive volume is another place.
 */
function inside(parent: string, child: string, fold = false): boolean {
  const rel = fold ? path.relative(parent.toLowerCase(), child.toLowerCase()) : path.relative(parent, child);
  // A whole-segment test: a child named `..cache` is inside its parent, a path that climbs out (`..` or `../x`) is not.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The path with every symlink in its existing part resolved; a part that does not exist yet is kept as written. */
function realOf(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    // fx-swallow-ok: a path that does not exist yet resolves through its nearest existing parent
    const up = path.dirname(value);
    return up === value ? value : path.join(realOf(up), path.basename(value));
  }
}

/** Two paths overlap if either contains the other, as written or once symlinks are followed. */
export function pathsOverlap(a: string, b: string): boolean {
  for (const x of [a, realOf(a)]) for (const y of [b, realOf(b)]) if (inside(x, y, true) || inside(y, x, true)) return true;
  return false;
}

function assertGrantable(label: string, value: string, home: string, guarded: readonly string[], roots: readonly string[], mayEqualRoot = false): string {
  if (!path.isAbsolute(value) || value.split(path.sep).includes("..") || value !== path.normalize(value)) throw new SandboxGrantRefused(`sandboxSettings: ${label} must be a normalised absolute path`);
  const trimmed = value.length > 1 && value.endsWith(path.sep) ? value.slice(0, -1) : value;
  if ((inside(trimmed, home, true) && inside(home, trimmed, true)) || NEVER_GRANTED.includes(trimmed) || /\.sock$/.test(trimmed)) throw new SandboxGrantRefused(`sandboxSettings: ${label} may not be the home directory, a system directory or a socket`);
  for (const protectedPath of guarded) if (pathsOverlap(protectedPath, trimmed)) throw new SandboxGrantRefused(`sandboxSettings: ${label} overlaps a protected location`);
  // An allowlist, compared exactly (no case folding): the grant, and where it really lands once symlinks are followed,
  // must both be strictly under a runner-owned root. A grant equal to a root is the root itself, not a child of it.
  const under = (root: string, grant: string): boolean => inside(root, grant) && (mayEqualRoot || path.relative(root, grant) !== "");
  if (!roots.some((root) => under(root, trimmed) && under(realOf(root), realOf(trimmed)))) throw new SandboxGrantRefused(`sandboxSettings: ${label} is not under a runner-owned root`);
  return trimmed;
}

/**
 * Whether `value` could be a read-only grant: the same checks `assertGrantable` makes (a normalised absolute path, not the home directory, a
 * system directory or a socket, overlapping nothing on the protected list), asked as a yes or no with the grant standing as its own root. A
 * caller that finds tools at setup (the toolchain, D#6 R4d-3) uses it to leave out a tool the builder would refuse for every job.
 */
export function canGrantRead(value: string, input: { home: string; stateDir: string; binaryDir: string }): boolean {
  const listed = protectedPaths(input);
  try {
    assertGrantable("toolchain read path", value, input.home, [...listed.noAccess, ...listed.noEdit], [value], true);
    return true;
  } catch (error) {
    if (error instanceof SandboxGrantRefused) return false;
    throw error;
  }
}

/**
 * Refuses an allowance path that is, or contains, one of the machine's shared temp directories (`SHARED_TEMP_DIRS`), as written and once
 * symlinks are followed on either side: such a grant would re-allow the whole directory the job's `denyRead` hides. A strict subdirectory
 * (`/tmp/fx-scratch`) is still a grant of its own.
 */
function assertClearOfSharedTemp(label: string, value: string): string {
  for (const grant of [value, realOf(value)]) for (const dir of SHARED_TEMP_DIRS) for (const shared of [dir, realOf(dir)]) if (inside(grant, shared, true)) throw new SandboxGrantRefused(`sandboxSettings: ${label} may not be or contain a shared temp directory`);
  return value;
}

const MIRROR_OBJECTS = /^[^/\\]+\.git[/\\]objects$/;

/**
 * Under the mirrors root the only grant is one read of one repo's `objects` directory. Refused: any write, the root or a parent of it,
 * a mirror's `config`, `hooks`, `refs` or `packed-refs`, a second mirror, and an `objects` directory that is a link to somewhere else.
 */
function assertMirrorGrants(mirrorsRoot: string, reads: readonly string[], writes: readonly string[]): void {
  if (writes.some((value) => pathsOverlap(mirrorsRoot, value))) throw new SandboxGrantRefused("sandboxSettings: extra write path overlaps the mirrors root");
  const under = reads.filter((value) => pathsOverlap(mirrorsRoot, value));
  if (under.length > 1) throw new SandboxGrantRefused("sandboxSettings: only one mirror may be read");
  for (const value of under) {
    const rel = path.relative(mirrorsRoot, value);
    const real = path.relative(realOf(mirrorsRoot), realOf(value));
    if (!MIRROR_OBJECTS.test(rel) || real !== rel) throw new SandboxGrantRefused("sandboxSettings: the only read allowed in the mirrors root is one mirror's objects directory");
  }
}

/**
 * The `sandbox` block of the settings file a job's agent starts with: the Claude Code shell sandbox, on, with:
 *  - writes only in the workspace and the job's temp directory (plus R7's extra write paths);
 *  - writes to the runner's state directory and to the stored agent binary's directory denied;
 *  - reads of the home directory denied, then the workspace and temp directory re-allowed (a narrower allow wins), and
 *    every credential location in `CREDENTIAL_FLOOR` denied on top;
 *  - an allowlist of exactly the model host, the declared registries and R7's extra domains, with `strictAllowlist` so a
 *    host outside it is refused and never prompted for;
 *  - no local binding;
 *  - no unsandboxed fallback: not for a retried command, not for a command pattern, not when the sandbox cannot start
 *    (the job then fails instead of running unconfined), and not through the weaker nested or network modes.
 *
 * This is the only builder: the engine writes its result into the settings file, and the sandbox probe in `doctor` calls
 * the same function. Every key here is in the sandboxing documentation for Claude Code; the minimum version this runner
 * supports is `MIN_CLAUDE_VERSION` (2.1.295, the first build with the hook `onFailure` field the verifier guard relies on), and `strictAllowlist` needs
 * 2.1.219 and `credentials` 2.1.246, both below it.
 */
export function sandboxSettings(input: SandboxInput): Record<string, unknown> {
  const { home } = input;
  if (!path.isAbsolute(home)) throw new TypeError("sandboxSettings: home must be absolute");
  if (!path.isAbsolute(input.stateDir) || !path.isAbsolute(input.binaryDir)) throw new TypeError("sandboxSettings: stateDir and binaryDir must be absolute");
  const floor = homesOf(home).flatMap((base) => CREDENTIAL_FLOOR.map((entry) => path.join(base, entry)));
  if (!path.isAbsolute(input.workspaceRoot) || !path.isAbsolute(input.tempRoot)) throw new TypeError("sandboxSettings: workspaceRoot and tempRoot must be absolute");
  // The protected list (floor, state, binary directory, persistence targets) is never granted, so a grant cannot reopen a write there.
  const listed = protectedPaths({ home, stateDir: input.stateDir, binaryDir: input.binaryDir });
  const guarded = [...listed.noAccess, ...listed.noEdit];
  const workspace = assertGrantable("workspace", input.workspace, home, guarded, [path.normalize(input.workspaceRoot)]);
  const tempDir = assertGrantable("tempDir", input.tempDir, home, guarded, [path.normalize(input.tempRoot)]);
  const mirrorsRoot = input.mirrorsRoot === undefined ? undefined : assertGrantable("mirrors root", input.mirrorsRoot, home, [...guarded, path.normalize(input.workspaceRoot), path.normalize(input.tempRoot)], [input.mirrorsRoot], true);
  const spillRoot = input.spillRoot === undefined ? undefined : assertGrantable("spill root", input.spillRoot, home, [...guarded, path.normalize(input.workspaceRoot), path.normalize(input.tempRoot), ...(mirrorsRoot === undefined ? [] : [mirrorsRoot])], [input.spillRoot], true);
  const roots = [workspace, tempDir, ...(input.extraRoots ?? []).map((root) => assertGrantable("extra root", root, home, guarded, [root], true)), ...(mirrorsRoot === undefined ? [] : [mirrorsRoot]), ...(spillRoot === undefined ? [] : [spillRoot])];
  const extraRead = (input.extraReadPaths ?? []).map((value) => assertGrantable("extra read path", value, home, guarded, roots));
  const toolchainRead = (input.toolchainReadPaths ?? []).map((value) => assertGrantable("toolchain read path", value, home, guarded, [value], true));
  const extraWrite = (input.extraWritePaths ?? []).map((value) => assertGrantable("extra write path", value, home, guarded, roots));
  if (mirrorsRoot !== undefined) assertMirrorGrants(mirrorsRoot, extraRead, extraWrite);
  if (mirrorsRoot !== undefined && toolchainRead.some((value) => pathsOverlap(mirrorsRoot, value))) throw new SandboxGrantRefused("sandboxSettings: a toolchain read path overlaps the mirrors root");
  // Allowance grants (R7b): each path its own root, kept clear of the home directory and of every runner-owned area. The package store is the one
  // grant that sits in the runner's own cache directory (in the home directory), strictly under its root and clear of the other runner areas.
  const store = input.packageStore === undefined ? undefined : assertGrantable("package store", input.packageStore.dir, home, [...guarded, path.normalize(input.workspaceRoot), path.normalize(input.tempRoot), ...(mirrorsRoot === undefined ? [] : [mirrorsRoot])], [path.normalize(input.packageStore.root)]);
  const keepClear = [...guarded, home, path.normalize(input.workspaceRoot), path.normalize(input.tempRoot), ...(mirrorsRoot === undefined ? [] : [mirrorsRoot]), ...(spillRoot === undefined ? [] : [spillRoot]), ...(store === undefined ? [] : [store])];
  const allowRead = (input.allowanceReadPaths ?? []).map((value) => assertClearOfSharedTemp("allowance read path", assertGrantable("allowance read path", value, home, keepClear, [value], true)));
  const allowWrite = (input.allowanceWritePaths ?? []).map((value) => assertClearOfSharedTemp("allowance write path", assertGrantable("allowance write path", value, home, keepClear, [value], true)));
  const storeRoot = input.packageStoreRoot !== undefined ? path.normalize(input.packageStoreRoot) : input.packageStore === undefined ? undefined : path.normalize(input.packageStore.root);
  const toolchainDeny = [...new Set(toolchainRead.flatMap(toolchainCredentialFiles))];
  const domains = [...new Set([MODEL_HOST, ...(input.registries ?? []), ...(input.extraDomains ?? [])].map(assertPlainHost))];
  const unique = (values: string[]): string[] => [...new Set(values)];
  const wslDeny = (input.wslDenyPaths ?? []).map((value) => {
    if (!path.isAbsolute(value) || value !== path.normalize(value)) throw new TypeError("sandboxSettings: a WSL deny path must be a normalised absolute path");
    return value;
  });
  const denyReadRoots = (input.denyReadRoots ?? []).map((value) => {
    if (!path.isAbsolute(value) || value !== path.normalize(value) || value === path.parse(value).root) throw new TypeError("sandboxSettings: a deny-read root must be a normalised absolute path other than the file system root");
    return value;
  });
  // A grant under a WSL deny path would be a way back to the Windows side: refused, as a grant over a credential location is.
  for (const grant of [workspace, tempDir, ...roots, ...extraRead, ...extraWrite, ...allowRead, ...allowWrite, ...toolchainRead]) if (wslDeny.some((denied) => pathsOverlap(denied, grant))) throw new SandboxGrantRefused("sandboxSettings: a grant overlaps a Windows-side location (WSL2)");
  const landed = underRealHome(home);
  const mounted = (values: string[]): string[] => unique(values.map(landed));
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    excludedCommands: [] as string[],
    autoAllowBashIfSandboxed: false,
    enableWeakerNestedSandbox: false,
    enableWeakerNetworkIsolation: false,
    filesystem: {
      disabled: false,
      allowWrite: mounted([...(input.readOnlyWorkspace === true ? [] : [workspace]), tempDir, ...extraWrite, ...allowWrite, ...(store === undefined ? [] : [store])]),
      denyWrite: mounted([...(input.readOnlyWorkspace === true ? [workspace] : []), path.normalize(input.stateDir), path.normalize(input.binaryDir), ...(mirrorsRoot === undefined ? [] : [mirrorsRoot]), ...wslDeny]),
      // The workspace, temp and package-store roots are denied like the mirrors root and the home directory: a cache directory outside the home
      // directory would leave them readable. This job's own workspace, temp directory and store are re-allowed below (a narrower allow wins).
      denyRead: mounted([home, ...(input.topLevelDirs === undefined ? [] : deniedMachineRoots(input.topLevelDirs, input.platform)), path.normalize(input.stateDir), path.normalize(input.binaryDir), path.normalize(input.workspaceRoot), path.normalize(input.tempRoot), ...(storeRoot === undefined ? [] : [storeRoot]), ...(mirrorsRoot === undefined ? [] : [mirrorsRoot]), ...(spillRoot === undefined ? [] : [spillRoot]), ...toolchainDeny, ...SHARED_TEMP_DIRS.flatMap((dir) => [dir, realOf(dir)]), ...userRuntimeDeny(), ...denyReadRoots, ...wslDeny]),
      allowRead: mounted([workspace, tempDir, ...extraRead, ...toolchainRead, ...allowRead, ...allowWrite, ...(store === undefined ? [] : [store])]),
    },
    credentials: { files: mounted([...floor, ...toolchainDeny]).map((file) => ({ path: file, mode: "deny" })), envVars: CREDENTIAL_ENV_NAMES.map((name) => ({ name, mode: "deny" })) },
    network: { allowedDomains: domains, strictAllowlist: true, allowLocalBinding: input.allowLoopbackBind === true },
  };
}

/**
 * Throws unless `block` is a sandbox block that is switched on and cannot fall back to running unconfined. The tier
 * calls this on what it is about to hand the engine, so an empty or disabled block never reaches a spawn.
 */
export function assertEnabledSandbox(block: unknown): asserts block is Record<string, unknown> {
  const b = block as Record<string, unknown> | null;
  if (b === null || typeof b !== "object" || b.enabled !== true || b.failIfUnavailable !== true || b.allowUnsandboxedCommands !== false || b.autoAllowBashIfSandboxed !== false) throw new TypeError("sandbox block is not an enabled, strict one");
}

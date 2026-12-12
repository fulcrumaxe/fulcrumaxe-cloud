/**
 * D#587 follow-up (CWE-426, untrusted search path) for the programs the runner starts on the HOST that legitimately live in a login's own install: the package managers (`pnpm`, `npm`), the `node` the
 * service probe runs, and the `claude` CLI. The root-only rule of `resolveTrustedToolAmong` (the scope tools, `bwrap`) would refuse a normal nvm, Nix-profile or `~/.local/bin` install, so this is the rule for
 * a user-owned install: the file and every directory above it (above the real file, above the real directory it was found in, above the directory it was found in, and above every link on the way) is owned by the
 * login user that runs the runner, or by root, and is not writable by its group or by others. A copy another user owns, or one any other user can change, earlier on the path is skipped; a trusted copy later on the path
 * is used; with none the refusal is one fixed sentence that names the tool and the check, never a path, and no untrusted copy is started in its place.
 *
 * Why this is enough: the threat is an earlier PATH entry (or a link) that someone other than the runner's user can write to, so that the runner starts the other party's program with the runner's rights. A program the runner's own
 * user owns, in directories only that user (or root) can change, adds no reach: that user's own processes could already do the same. A store program (Nix) is root-owned inside the multi-user store (mode 1775, the one exempt directory);
 * it is reached through the login's own profile links, which only that user can change, so the system-profile-only rule of the root rule is not applied here.
 */
import { judgeTrustedDir, judgeTrustedTool, type CloserPythonIo, type TrustRefusal } from "./serviceSandbox.js";
import { readHeadOrUndefined, readLinkOrUndefined, realPathOrUndefined, statOrUndefined } from "./probeHost.js";
import { findTools } from "../daemon/nixShell.js";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The file system's answers, and the uid of the login user (undefined where the platform has none: then only root counts). */
export interface UserTrust {
  io: CloserPythonIo;
  uid: number | undefined;
  /**
   * The login's own primary group, only when no one else is in it (`privateGroupOf`): a file or directory that group can write adds no one beyond the login, so it passes. Undefined (a shared group, or a group database that
   * could not be read) means no group-write passes.
   */
  privateGid?: number | undefined;
  /** macOS only: the gid of the `admin` group (80). Its members are sudoers, so its group-write bit adds no one beyond root; the owner must still be root or the login. Undefined everywhere else. */
  adminGid?: number | undefined;
}

/** The gid of macOS's `admin` group, whose members are root-equivalent by default (Homebrew's prefix is `ug=rwx` with it). */
export const DARWIN_ADMIN_GID = 80;

/** The user this program runs as; `os.userInfo()` answers -1 where the platform has no uid, which counts as none. */
function loginUid(): number | undefined {
  try {
    const uid = os.userInfo().uid;
    return uid >= 0 ? uid : undefined;
  } catch {
    // fx-swallow-ok: no account entry for this uid means no login user to trust beyond root
    return undefined;
  }
}

/**
 * `gid` when that group is the login's alone: the group database lists it with no member besides the login, and no other account has it as its primary group. Anything unreadable or unlisted is not private (undefined),
 * so a host whose groups cannot be checked refuses group-write as it did before. Members that only a directory service (LDAP) knows are not visible here; a host that adds them there is outside what this can see.
 */
export function privateGroupOf(login: { uid: number; gid: number; name: string }, readFile: (file: string) => string | undefined): number | undefined {
  const groups = readFile("/etc/group");
  const accounts = readFile("/etc/passwd");
  if (groups === undefined || accounts === undefined) return undefined;
  let listed = false;
  for (const line of groups.split("\n")) {
    const fields = line.split(":");
    if (fields.length < 4 || fields[2] !== String(login.gid)) continue;
    listed = true;
    if (fields[3]!.split(",").some((member) => member !== "" && member !== login.name)) return undefined;
  }
  if (!listed) return undefined;
  for (const line of accounts.split("\n")) {
    const fields = line.split(":");
    if (fields.length < 4 || fields[3] !== String(login.gid)) continue;
    if (fields[2] !== String(login.uid)) return undefined;
  }
  return login.gid;
}

function readTextOrUndefined(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    // fx-swallow-ok: a group database that cannot be read means no group is known to be private, so group-write is refused
    return undefined;
  }
}

function loginPrivateGid(): number | undefined {
  try {
    const info = os.userInfo();
    return info.uid >= 0 && info.gid >= 0 ? privateGroupOf({ uid: info.uid, gid: info.gid, name: info.username }, readTextOrUndefined) : undefined;
  } catch {
    // fx-swallow-ok: no account entry for this uid means no private group to name
    return undefined;
  }
}

/** The real machine's answers. Tests pass their own `UserTrust` (host facts injected, or the real file system under a scratch root). */
export function realUserTrust(): UserTrust {
  return {
    io: { realPath: realPathOrUndefined, head: readHeadOrUndefined, stat: statOrUndefined, readLink: readLinkOrUndefined },
    uid: loginUid(),
    privateGid: loginPrivateGid(),
    ...(os.platform() === "darwin" ? { adminGid: DARWIN_ADMIN_GID } : {}),
  };
}

/** The options both user-owned judgements (`resolveUserOwnedToolAmong`, `filterPathDirs`) hand to the rule: the owners, the store exemption, and the groups whose write bit counts as closed. */
function userOwnedOptions(trust: UserTrust): { owners: number[]; anyStorePath: true; privateGid?: number; adminGid?: number } {
  return {
    owners: trust.uid === undefined ? [0] : [0, trust.uid],
    anyStorePath: true,
    ...(trust.privateGid === undefined ? {} : { privateGid: trust.privateGid }),
    ...(trust.adminGid === undefined ? {} : { adminGid: trust.adminGid }),
  };
}

const REFUSAL: Record<TrustRefusal, string> = {
  missing: "was not found",
  script: "is not a program",
  owner: "is not owned by the login user or root",
  writable: "can be changed by its group or by other users",
  parent: "sits in a directory that is not owned by the login user or root, or that its group or other users can change",
  unchecked: "could not be checked (its owner and permissions cannot be read)",
  store: "is in the Nix store but was not reached through a link",
};

export type UserOwnedTool = { ok: true; tool: string; real: string } | { ok: false; missing: boolean; reason: string };

/** The one sentence for a refusal of `name`; shared so a caller's own message and the tests name the same text. */
export function userOwnedRefusal(name: string, why: TrustRefusal): string {
  return `${name} ${REFUSAL[why]}: remove group and other write permission from it and the directories above it (chmod g-w,o-w), or install it under your own account or system-wide`;
}

/**
 * The first of `candidates` (every copy found on the search path, in order) that passes the user-owned rule, as the path under its own name inside the real directory (a multi-call name keeps the name it answers to) plus
 * its real file. A script is accepted (`pnpm` and `npm` are scripts); only who can change it matters. None found: `missing`; all refused: the first refusal's sentence.
 */
export function resolveUserOwnedToolAmong(name: string, candidates: readonly string[], trust: UserTrust): UserOwnedTool {
  let first: TrustRefusal | undefined;
  for (const candidate of candidates) {
    const judged = judgeTrustedTool(candidate, trust.io, "file", userOwnedOptions(trust));
    if (judged.ok) return { ok: true, tool: path.join(judged.dir, path.basename(candidate)), real: judged.real };
    first ??= judged.why;
  }
  if (first === undefined) return { ok: false, missing: true, reason: `${name} ${REFUSAL.missing}` };
  return { ok: false, missing: first === "missing", reason: userOwnedRefusal(name, first) };
}

const MAX_INTERPRETER_DEPTH = 3;
const SHEBANG_BYTES = 256;

/** The refusal for a script whose interpreter is not trusted: one fixed sentence, naming the program and the interpreter, never a path. */
const interpreterRefusal = (name: string, interpreter: string, why: string): string => `${name} is a script that needs ${interpreter}, which cannot be trusted: ${why}`;

/**
 * The directories to put in front of a child's search path so that a trusted script's interpreter is the one that runs (CWE-426: `#!/usr/bin/env node` looks `node` up by name, and an earlier group-writable directory on the
 * path could hold a planted one). Reads the first line of `real` (the real file of a program that already passed the user-owned rule):
 *  - no `#!` (a native program): nothing to do;
 *  - `#!/usr/bin/env [-S] NAME args`: `NAME` is resolved with the user-owned rule over `searchPath`; its directory is returned for the front of the path; none trusted: refusal;
 *  - an absolute interpreter path (`#!/usr/bin/node`, a store path): that path itself is judged by the rule, `env` included; its directory needs no front place since the kernel starts the file named;
 * and the interpreter's own first line is read the same way (a wrapper script), up to three levels.
 */
export function trustedInterpreters(name: string, real: string, searchPath: string, trust: UserTrust, depth = 0): { ok: true; frontDirs: string[] } | { ok: false; reason: string } {
  const head = trust.io.head(real, SHEBANG_BYTES);
  if (head === undefined || head.length < 2 || head[0] !== 0x23 || head[1] !== 0x21) return { ok: true, frontDirs: [] };
  if (depth >= MAX_INTERPRETER_DEPTH) return { ok: false, reason: interpreterRefusal(name, "an interpreter", "the chain of interpreters is too long") };
  const line = head.subarray(2).toString("latin1").split("\n")[0]!.replace(/\r$/, "").trim();
  const tokens = line.split(/\s+/).filter((token) => token !== "");
  const first = tokens[0];
  if (first === undefined || !path.isAbsolute(first)) return { ok: false, reason: interpreterRefusal(name, "an interpreter", "its first line does not name one by an absolute path") };
  const frontDirs: string[] = [];
  const judge = (label: string, candidates: readonly string[]): { ok: true; real: string; dir: string } | { ok: false; reason: string } => {
    const found = resolveUserOwnedToolAmong(label, candidates, trust);
    if (found.ok) return { ok: true, real: found.real, dir: path.dirname(found.tool) };
    return { ok: false, reason: interpreterRefusal(name, label, found.reason) };
  };
  let target: { real: string; dir: string };
  if (path.basename(first) === "env") {
    const env = judge("env", [first]);
    if (!env.ok) return env;
    let at = 1;
    // only the options that take no value (`-S`, `-i`, `-v`) are understood; anything else before the name (`-u NAME`, `-C DIR`, `NAME=value`, a long option) could change what is looked up, so such a line is refused
    while (at < tokens.length && /^(-|[^/]*=)/.test(tokens[at]!)) {
      if (!/^-[Siv]+$/.test(tokens[at]!)) return { ok: false, reason: interpreterRefusal(name, "env", "its first line uses an option that cannot be checked") };
      at += 1;
    }
    const wanted = tokens[at];
    if (wanted === undefined) return { ok: false, reason: interpreterRefusal(name, "an interpreter", "its first line names none") };
    if (wanted.includes("/")) {
      if (!path.isAbsolute(wanted)) return { ok: false, reason: interpreterRefusal(name, "an interpreter", "its first line names a relative path") };
      const direct = judge(path.basename(wanted), [wanted]);
      if (!direct.ok) return direct;
      target = direct;
    } else {
      const named = judge(wanted, findTools(wanted, searchPath));
      if (!named.ok) return named;
      frontDirs.push(named.dir);
      target = named;
    }
  } else {
    const direct = judge(path.basename(first), [first]);
    if (!direct.ok) return direct;
    target = direct;
  }
  const inner = trustedInterpreters(path.basename(target.real), target.real, searchPath, trust, depth + 1);
  if (!inner.ok) return inner;
  return { ok: true, frontDirs: [...frontDirs, ...inner.frontDirs] };
}

/**
 * `env` with `dirs` at the front of its PATH (each once, the rest of the path kept in its order). `behind` names directories that must stay ahead of `dirs`, such as the tool-shim directory whose `bwrap` and `socat`
 * are root-checked and must not be shadowed by a program of the same name in an interpreter's directory: those present in the PATH come first, in the order given.
 */
export function withFrontPathDirs(env: Record<string, string>, dirs: readonly string[], behind: readonly string[] = []): Record<string, string> {
  if (dirs.length === 0) return env;
  const entries = (env.PATH ?? "").split(path.delimiter).filter((entry) => entry !== "");
  const lead = behind.filter((dir) => entries.includes(dir) && !dirs.includes(dir));
  const rest = entries.filter((entry) => !dirs.includes(entry) && !lead.includes(entry));
  return { ...env, PATH: [...lead, ...dirs, ...rest].join(path.delimiter) };
}

/**
 * `env` with every PATH entry dropped that the user-owned rule does not trust (CWE-426): a directory that is relative, empty, owned by someone besides root or the login user, changeable by its group or by others, or under such a
 * directory. The trusted entries keep their order (a repeated entry is kept once, at its first place). Used for the child of a program that was chosen as trusted (the `gh` and Claude sign-ins, the standard-tier supervisor), so a program that child starts by name (git, a browser
 * opener, a helper) is never taken from a directory another user could have planted it in. An environment with no PATH is returned as it is. One helper for every such child.
 */
export function withoutUntrustedPathDirs(env: Record<string, string>, trust: UserTrust): Record<string, string> {
  return filterPathDirs(env, trust).env;
}

/**
 * `withoutUntrustedPathDirs`, and how many distinct entries it dropped that exist and fail the rule (`dropped`; the count is for `leftOffPathLine` and never carries a path). An entry that does not exist is dropped silently and is
 * not counted: nobody can write to it (a NixOS host lists several profile folders that are absent), so a line about "other accounts" for it would name a false cause. `dropped` includes the entries the entry-point filter
 * (`filterProcessPath`) already took off the process's own search path, since a child built from that path no longer shows them.
 */
export function filterPathDirs(env: Record<string, string>, trust: UserTrust): { env: Record<string, string>; dropped: number } {
  // no PATH left (the entry filter may have removed all of it): the count it took off still reaches the notice
  if (env.PATH === undefined) return { env, dropped: droppedAtEntry };
  const { kept, refused } = judgePathEntries(env.PATH, trust);
  return { env: { ...env, PATH: kept.join(path.delimiter) }, dropped: refused + droppedAtEntry };
}

/** Sorts the distinct non-empty entries of `searchPath`: the trusted ones in order, and how many exist but fail the rule (an entry that does not resolve is neither kept nor counted). */
function judgePathEntries(searchPath: string, trust: UserTrust): { kept: string[]; refused: number } {
  const options = userOwnedOptions(trust);
  const entries = searchPath.split(path.delimiter).filter((entry, at, all) => entry !== "" && all.indexOf(entry) === at);
  const kept = entries.filter((entry) => judgeTrustedDir(entry, trust.io, options));
  const refused = entries.filter((entry) => !kept.includes(entry) && path.isAbsolute(entry) && trust.io.realPath(entry) !== undefined).length;
  return { kept, refused };
}

let droppedAtEntry = 0;

/**
 * CWE-426, at the root: replace `env.PATH` (the process's own environment, from `bin/fx-runner.mjs`, once, before any child's environment is built) with only the entries the user-owned rule trusts. Every host-side child that
 * looks a program up by name (git, ssh, a credential helper, bash, ps) then inherits a path no other account can plant a program on, whichever code builds its environment. The per-child filters stay as a second layer. A PATH
 * that is missing is left missing; one that ends up empty is removed (an empty PATH means the current directory to some lookups, and the env builders already treat a missing PATH as none). Returns the count of entries
 * left off that exist and fail the rule, which `filterPathDirs` adds to its own so the notice still reaches the person.
 */
export function filterProcessPath(env: { PATH?: string | undefined }, trust: UserTrust): number {
  droppedAtEntry = 0;
  if (env.PATH === undefined) return 0;
  const { kept, refused } = judgePathEntries(env.PATH, trust);
  if (kept.length === 0) delete env.PATH;
  else env.PATH = kept.join(path.delimiter);
  droppedAtEntry = refused;
  return refused;
}

/** The one runner line for a child whose search path lost entries (CWE-778: the person would otherwise see only `command not found`). It names a count, never a folder; null when nothing was dropped. */
export function leftOffPathLine(dropped: number): string | null {
  if (dropped <= 0) return null;
  return `fx-runner: left ${String(dropped)} ${dropped === 1 ? "folder" : "folders"} off the tool search path because other accounts can write to ${dropped === 1 ? "it" : "them"}`;
}

/**
 * `resolveUserOwnedToolAmong`, and the trusted copy's interpreter too (`trustedInterpreters`): the first candidate that passes the rule AND whose interpreter can be trusted. `frontDirs` go at the front of the child's PATH
 * (`withFrontPathDirs`). A copy whose interpreter cannot be trusted is skipped like an untrusted copy; when none is left the refusal is the first one's sentence.
 */
export function resolveGuardedToolAmong(
  name: string,
  candidates: readonly string[],
  searchPath: string,
  trust: UserTrust,
): { ok: true; tool: string; real: string; frontDirs: string[] } | { ok: false; missing: boolean; reason: string } {
  let first: { ok: false; missing: boolean; reason: string } | undefined;
  for (const candidate of candidates) {
    const found = resolveUserOwnedToolAmong(name, [candidate], trust);
    if (!found.ok) {
      first ??= found;
      continue;
    }
    const interpreters = trustedInterpreters(name, found.real, searchPath, trust);
    if (interpreters.ok) return { ok: true, tool: found.tool, real: found.real, frontDirs: interpreters.frontDirs };
    first ??= { ok: false, missing: false, reason: interpreters.reason };
  }
  return first ?? { ok: false, missing: true, reason: `${name} ${REFUSAL.missing}` };
}

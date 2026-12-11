import { userInfo } from "node:os";
import { lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

/**
 * D#587 (CWE-426): Claude Code's shell sandbox starts `bwrap` and `socat` BY NAME from the agent's PATH, and the agent's PATH keeps the host's order, so a login-owned copy earlier on it is what would run (outside any
 * sandbox, as the runner user) even when the runner judged a later, trusted copy. The runner therefore owns a small directory that holds only `bwrap` and `socat`, as links to the exact trusted paths
 * `resolveSandboxTools` returned, and puts it at the FRONT of the agent's PATH (`frontPathDirs` in `cleanEnv`); the rest of the host PATH keeps its order, so the user's toolchain order is unchanged.
 * The directory is 0700 and owned by the runner, under the runner's private state directory, and is made and read with no-follow calls only: a directory, link or file somebody left at that path is replaced, never followed.
 */
export const SHIM_DIR_NAME = "tool-shims";
export const SHIM_TOOLS = ["bwrap", "socat"] as const;
export type ShimTool = (typeof SHIM_TOOLS)[number];

/** The one sentence when the directory cannot be made safely (it is the `*_untrusted` refusal: no job is claimed). */
export const SHIM_REFUSAL = "the runner's own tool directory could not be made safely";

/**
 * Who must own the link directory: this process's own user. The runner's private state directory must be a real directory that nobody else can write AND that this user owns; a state directory owned by another user
 * gives no owner at all, and no link directory is made. Undefined otherwise.
 */
function expectedOwner(parent: string): number | undefined {
  try {
    const me = userInfo().uid;
    const stat = lstatSync(parent);
    return stat.isDirectory() && (stat.mode & 0o022) === 0 && stat.uid === me ? me : undefined;
  } catch {
    // fx-swallow-ok: a parent that cannot be looked at cannot vouch for anything
    return undefined;
  }
}

/** Whether `dir` is, by a no-follow look, a real directory owned by `uid` that nobody else can read, write or enter. */
function ownedClosed(dir: string, uid: number | undefined): boolean {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && uid !== undefined && stat.uid === uid && (stat.mode & 0o077) === 0;
  } catch {
    // fx-swallow-ok: a directory that cannot be looked at is not one the runner can vouch for
    return false;
  }
}

export const shimDirOf = (stateDir: string): string => path.join(stateDir, SHIM_DIR_NAME);

/**
 * Makes (or remakes) the directory and its two links. Returns the directory, or the refusal sentence. Anything already at the path that is not a closed directory of ours (a link, a file, a directory somebody else owns or can
 * write) is removed first, with no-follow calls (a link is unlinked, never entered); other entries in a good directory are removed too; each link is swapped in by a rename, so a job being started never sees a missing tool.
 */
export function prepareToolShims(stateDir: string, tools: Readonly<Record<ShimTool, string>>, uid: number | undefined = expectedOwner(stateDir)): { ok: true; dir: string } | { ok: false; reason: string } {
  const dir = shimDirOf(stateDir);
  try {
    if (uid === undefined) return { ok: false, reason: SHIM_REFUSAL };
    for (const target of Object.values(tools)) if (!path.isAbsolute(target)) return { ok: false, reason: SHIM_REFUSAL };
    if (!ownedClosed(dir, uid)) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { mode: 0o700 });
      if (!ownedClosed(dir, uid)) return { ok: false, reason: SHIM_REFUSAL };
    }
    for (const entry of readdirSync(dir)) if (!(SHIM_TOOLS as readonly string[]).includes(entry)) rmSync(path.join(dir, entry), { recursive: true, force: true });
    for (const name of SHIM_TOOLS) {
      const link = path.join(dir, name);
      const staged = path.join(dir, `.${name}.new`);
      rmSync(staged, { recursive: true, force: true });
      symlinkSync(tools[name], staged);
      try {
        if (lstatSync(link).isDirectory()) rmSync(link, { recursive: true, force: true });
      } catch {
        // fx-swallow-ok: nothing at the link's name yet; the rename below makes it
      }
      renameSync(staged, link);
    }
    for (const name of SHIM_TOOLS) if (readlinkSync(path.join(dir, name)) !== tools[name]) return { ok: false, reason: SHIM_REFUSAL };
    return ownedClosed(dir, uid) ? { ok: true, dir } : { ok: false, reason: SHIM_REFUSAL };
  } catch {
    // fx-swallow-ok: not made safely is the closed refusal; the sentence is fixed and carries no path
    return { ok: false, reason: SHIM_REFUSAL };
  }
}

/** Where the runner's link for `name` points, when `dir` is a closed directory of ours and the entry is a link; undefined otherwise (so the caller judges the entry itself, or refuses). */
export function shimTarget(dir: string, name: ShimTool, uid: number | undefined = expectedOwner(path.dirname(dir))): string | undefined {
  try {
    if (!ownedClosed(dir, uid)) return undefined;
    const link = path.join(dir, name);
    if (!lstatSync(link).isSymbolicLink()) return undefined;
    const target = readlinkSync(link);
    return path.isAbsolute(target) ? target : undefined;
  } catch {
    // fx-swallow-ok: no readable link here means the entry is not the runner's
    return undefined;
  }
}

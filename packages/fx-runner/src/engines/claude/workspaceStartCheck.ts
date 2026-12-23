/**
 * The check of a working copy before the CLI starts in it again: its git folder must still be of the shape the runner's clone made. It reads files only and never
 * runs git. Every place that starts the CLI in a working copy calls this first (`test/cliStartSites.test.ts` fails on a new one that does not). The microVM guest
 * has its own form of it (`vm/sandboxd/guestRuntime.ts`), since its copy is inside the VM.
 */
import { lstatSync } from "node:fs";
import path from "node:path";
import { GitPathError } from "../../daemon/git.js";
import { assertConfigKeys } from "../../daemon/hostRead.js";
import { assertNoOutsideGitfiles } from "../../daemon/nestedGitfiles.js";
import { assertCliStartGitDir, readSmallRegular } from "../../daemon/workspaceGit.js";
import { WORKSPACE_REFUSED } from "../../job/startRefusal.js";

/** Hooks the check refuses. Commit and push hooks, which dependency installs commonly add, are accepted. */
export const IMPLICIT_HOOKS: readonly string[] = Object.freeze(["post-checkout", "post-index-change", "post-merge", "post-rewrite", "pre-auto-gc", "reference-transaction", "fsmonitor-watchman"]);
const MAX_CONFIG_BYTES = 64 * 1024;
const SECTION = /^\[([A-Za-z][A-Za-z0-9-]*)(?: "([^"\\]*)")?\]$/;
const ENTRY = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/;
const HEAD_LINE = /^(?:ref: refs\/[^\n\0]+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/;

export { WORKSPACE_REFUSED };

function exists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The config as `git config --list --null` would print it, from a strict reading of the plain form git writes. Anything else (a continued line, a section and a key
 * on one line, a key with no value, an escape in a section name) throws.
 */
function listConfig(text: string): string {
  let section: string | undefined;
  let out = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.endsWith("\\") || line.includes("\r") || line.includes("\0")) throw new Error("config");
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const header = line.match(SECTION);
    if (header !== null) {
      section = header[1]!.toLowerCase() + (header[2] === undefined ? "" : `.${header[2]}`);
      continue;
    }
    const entry = line.match(ENTRY);
    if (entry === null || section === undefined) throw new Error("config");
    out += `${section}.${entry[1]!.toLowerCase()}\n${entry[2]!}\0`;
  }
  return out;
}

/** Undefined when the CLI may start in `workspace`; otherwise one closed word naming the part that said no. */
export function workspaceRefusal(workspace: string): string | undefined {
  let stage = "git_dir";
  try {
    const gitDir = path.join(workspace, ".git");
    if (!exists(gitDir)) {
      // No repository (a role with no checkout): the folder itself must not be laid out as one either.
      return exists(path.join(workspace, "HEAD")) || exists(path.join(workspace, "commondir")) ? "bare_layout" : undefined;
    }
    assertCliStartGitDir(workspace);
    stage = "head";
    if (!HEAD_LINE.test(readSmallRegular(path.join(gitDir, "HEAD"), 4096))) return stage;
    stage = "hooks";
    const hooks = path.join(gitDir, "hooks");
    if (exists(hooks) && (!lstatSync(hooks).isDirectory() || IMPLICIT_HOOKS.some((name) => exists(path.join(hooks, name))))) return stage;
    stage = "config";
    const config = path.join(gitDir, "config");
    if (exists(config)) assertConfigKeys(listConfig(readSmallRegular(config, MAX_CONFIG_BYTES)));
    stage = "nested_dotgit";
    assertNoOutsideGitfiles(workspace);
    return undefined;
  } catch (error) {
    // fx-swallow-ok: replaced by a closed word (the stage, or the shape check's own more exact one); the error carries a path
    return error instanceof GitPathError && error.detail !== undefined ? error.detail : stage;
  }
}

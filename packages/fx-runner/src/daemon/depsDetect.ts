/**
 * What there is to install in a job's workspace, found on the host before the agent starts: the same answers, in the same order, as the cloud sandbox's detect step
 * (`DETECT_SCRIPT` in the platform's runner package). The repository is hostile: nothing of it is run, no link is followed, and every read is bounded.
 *
 * A lockfile counts only as a regular, non-empty file. Without a `pnpm-lock.yaml` or a `package-lock.json`, a project that declares nothing has nothing to install;
 * anything else is a fixed cause, the same on every try from this commit.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { RUNNER_DEPS_CAUSES } from "@fulcrumaxe/runner-protocol";
import { MAX_LOCKFILE_BYTES } from "./depsInstall.js";

export type DepsCauseMark = (typeof RUNNER_DEPS_CAUSES)[number];
export type DepsDetection = { kind: "lockfile" } | { kind: "none" } | { kind: "cause"; cause: DepsCauseMark };

/** How far the search for a `package.json` goes. A project larger than this is not called one with nothing to install. */
export const MAX_SEARCH_DEPTH = 16;
export const MAX_SEARCH_ENTRIES = 100_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;

const MAIN_LOCKFILES = ["pnpm-lock.yaml", "package-lock.json"] as const;
const OTHER_LOCKFILES: ReadonlyArray<readonly [string, DepsCauseMark]> = [["yarn.lock", "deps_yarn"], ["bun.lock", "deps_bun"], ["bun.lockb", "deps_bun"], ["npm-shrinkwrap.json", "deps_shrinkwrap"]];
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([...MAIN_LOCKFILES, ...OTHER_LOCKFILES.map(([name]) => name)]);
const DECLARING_KEYS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "workspaces"] as const;
const SKIPPED: ReadonlySet<string> = new Set(["node_modules", ".git"]);

function statOf(file: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** True when the manifest declares something. Throws when it cannot be read without following a link, is over 1 MiB, or is not JSON. */
function declares(file: string): boolean {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw new Error("manifest not readable");
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, read);
      if (n === 0) break;
      read += n;
    }
    const manifest = JSON.parse(buffer.subarray(0, read).toString("utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    return DECLARING_KEYS.some((key) => Boolean(manifest[key]) && Object.keys(manifest[key] as object).length > 0);
  } finally {
    closeSync(fd);
  }
}

/** Whether a lockfile lies below the root. Throws when a folder cannot be listed. */
async function lockfileBelow(root: string): Promise<boolean> {
  const folders = [root];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name)) continue;
      if (folder !== root && LOCKFILE_NAMES.has(entry.name)) return true;
      if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
    }
  }
  return false;
}

/** Whether any `package.json` declares something to install; "unchecked" when the whole tree could not be looked at. A folder's own manifest is read before its subfolders. */
async function searchManifests(root: string): Promise<"declares" | "nothing" | "unchecked"> {
  let seen = 0;
  let declared = false;
  const walk = async (folder: string, depth: number): Promise<void> => {
    const entries = (await readdir(folder, { withFileTypes: true })).sort((a, b) => Number(a.name !== "package.json") - Number(b.name !== "package.json"));
    for (const entry of entries) {
      if (declared) return;
      if (SKIPPED.has(entry.name)) continue;
      if (++seen > MAX_SEARCH_ENTRIES) throw new Error("too large");
      const file = path.join(folder, entry.name);
      if (entry.name === "package.json") {
        if (!entry.isFile()) throw new Error("manifest is not a file");
        declared = declares(file);
      } else if (entry.isDirectory()) {
        if (depth >= MAX_SEARCH_DEPTH) throw new Error("too deep");
        await walk(file, depth + 1);
      }
    }
  };
  try {
    await walk(root, 0);
  } catch {
    // fx-swallow-ok: a search that cannot finish says nothing about the project; that is its own answer
    return "unchecked";
  }
  return declared ? "declares" : "nothing";
}

/** Undefined when the workspace could not be looked at: nothing is marked, and a person decides. */
export async function detectDeps(workspace: string): Promise<DepsDetection | undefined> {
  const cause = (code: DepsCauseMark): DepsDetection => ({ kind: "cause", cause: code });
  try {
    for (const name of MAIN_LOCKFILES) {
      const stat = statOf(path.join(workspace, name));
      if (stat !== undefined && stat.isFile() && stat.size > 0) return Number(stat.size) > MAX_LOCKFILE_BYTES ? cause("deps_lockfile_oversized") : { kind: "lockfile" };
    }
    const main = MAIN_LOCKFILES.map((name) => statOf(path.join(workspace, name)));
    if (main.some((stat) => stat?.isSymbolicLink())) return cause("deps_lockfile_linked");
    if (main.some((stat) => stat !== undefined)) return cause("deps_lockfile_missing");
    for (const [name, code] of OTHER_LOCKFILES) if (statOf(path.join(workspace, name)) !== undefined) return cause(code);
    if (await lockfileBelow(workspace)) return cause("deps_lockfile_subfolder");
    if (statOf(path.join(workspace, "pnpm-workspace.yaml")) !== undefined) return cause("deps_lockfile_missing");
    const found = await searchManifests(workspace);
    return found === "nothing" ? { kind: "none" } : cause(found === "declares" ? "deps_lockfile_missing" : "deps_project_unchecked");
  } catch {
    // fx-swallow-ok: a workspace that cannot be listed gets no mark at all
    return undefined;
  }
}

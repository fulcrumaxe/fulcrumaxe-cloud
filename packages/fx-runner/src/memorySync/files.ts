/**
 * D#601 memory sync: finds the memory directory the engine's Claude Code writes for a project on this machine, and lists and reads the files in it. Nothing outside that directory is ever read.
 *
 * The directory is `<config dir>/projects/<slug>/memory`, the config dir being `<home>/.claude` (the engine host is started with HOME only, so that is where its Claude writes; the daemon's `CLAUDE_CONFIG_DIR` is not consulted), and the slug the project's absolute path with
 * every character that is not a letter or digit replaced by `-` (Claude Code's own rule). The config dir may be a link the person made; every part below it (`projects`, the slug, `memory`) must be a real directory.
 * Files are opened with no symbolic link followed (`openPlain`: `O_NOFOLLOW`, judged on the open handle), and the listing never follows one either, so a symlink planted inside the directory is skipped, never read.
 * A file with more than one hard link (`nlink !== 1`) is refused too, in the listing and again on the open handle: a hard link is a second name for a file that may live anywhere the writer can reach, and it passes the
 * owner and mode checks, so the link count is the only thing that tells it apart.
 *
 * Residual risk, stated plainly: the directory parts are checked with `lstat` and the files are then opened by path, so a process of the same user that swaps a directory for a link between the two steps can aim the open
 * elsewhere. Only an unsandboxed process running as the same user can do that, and such a process can already read every file this runner can. The sandboxed engine and its jobs cannot reach the state or config
 * directory to do it. (Opening relative to the directory's own descriptor would close it, but only through a Linux-specific path form, so it is left out.)
 */
import { closeSync, lstatSync, opendirSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { MEMORY_SYNC_FILE_NAME } from "@fulcrumaxe/runner-protocol";
import { openPlain } from "../engineBridge/cursor.js";

/** A file bigger than this is never read: the body limit is 1 KiB, so this leaves room for any frontmatter and nothing more. */
export const MAX_READ_BYTES = 16 * 1024;
export const MAX_LISTED = 500;
export const INDEX_FILE = "MEMORY.md";

export type MemoryDir = { kind: "dir"; dir: string } | { kind: "absent" } | { kind: "unsafe" };
export type SkipReason = "index" | "not_markdown" | "not_plain" | "hard_linked" | "bad_name" | "too_many";
export interface ListedFile {
  name: string;
  size: number;
  mtimeMs: number;
}

/** Claude Code's name for a project directory. */
export const slugOf = (projectRoot: string): string => projectRoot.replace(/[^A-Za-z0-9]/g, "-");

function realOrUndefined(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    // fx-swallow-ok: a path that is not there is "absent", which the caller says in its own fixed word
    return undefined;
  }
}

/** The memory directory of `projectRoot`, or `absent` (nothing there yet) or `unsafe` (a link or a non-directory where a directory must be). */
export function resolveMemoryDir(input: { configDir: string; projectRoot: string }): MemoryDir {
  const config = realOrUndefined(input.configDir);
  if (config === undefined) return { kind: "absent" };
  const roots = new Set([input.projectRoot, realOrUndefined(input.projectRoot) ?? input.projectRoot]);
  let unsafe = false;
  for (const root of roots) {
    let dir = config;
    let present = true;
    for (const part of ["projects", slugOf(root), "memory"]) {
      dir = path.join(dir, part);
      let info;
      try {
        info = lstatSync(dir);
      } catch {
        // fx-swallow-ok: not there yet; the next candidate is tried, then the answer is `absent`
        present = false;
        break;
      }
      if (!info.isDirectory()) {
        unsafe = true;
        present = false;
        break;
      }
    }
    if (present) return { kind: "dir", dir };
  }
  return unsafe ? { kind: "unsafe" } : { kind: "absent" };
}

/** The `.md` files directly in `dir` that may be sent, sorted by name, and how many entries were skipped and why (a count, never a name). */
export function listMemoryFiles(dir: string): { files: ListedFile[]; skipped: Partial<Record<SkipReason, number>> } {
  const skipped: Partial<Record<SkipReason, number>> = {};
  const skip = (reason: SkipReason): void => void (skipped[reason] = (skipped[reason] ?? 0) + 1);
  const files: ListedFile[] = [];
  const handle = opendirSync(dir);
  try {
    for (let e = handle.readSync(); e !== null; e = handle.readSync()) {
      if (e.name === INDEX_FILE) skip("index");
      else if (!e.name.endsWith(".md")) skip("not_markdown");
      else if (!e.isFile()) skip("not_plain");
      else if (!MEMORY_SYNC_FILE_NAME.test(e.name)) skip("bad_name");
      else if (files.length >= MAX_LISTED) skip("too_many");
      else {
        const info = lstatSync(path.join(dir, e.name));
        if (info.nlink !== 1) skip("hard_linked");
        else files.push({ name: e.name, size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  } finally {
    handle.closeSync();
  }
  return { files: files.sort((a, b) => (a.name < b.name ? -1 : 1)), skipped };
}

export type ReadResult = { kind: "bytes"; bytes: Buffer } | { kind: "too_large" } | { kind: "gone" } | { kind: "refused" };

/** The bytes of one listed file, read through a handle opened with no link followed and judged on the handle (a plain file, ours, not writable by others, with one name only). */
export function readMemoryFile(dir: string, name: string, uid: number | undefined): ReadResult {
  let opened;
  try {
    opened = openPlain(path.join(dir, name), 0o022, undefined, uid);
  } catch {
    // fx-swallow-ok: a link, a non-file, a foreign or world-writable file is `refused`, which the caller counts under one fixed word
    return { kind: "refused" };
  }
  if (opened === null) return { kind: "gone" };
  try {
    // A second hard link to the file means another name for it may sit outside this directory: refused, judged on the handle.
    if (opened.stat.nlink !== 1) return { kind: "refused" };
    if (opened.stat.size > MAX_READ_BYTES) return { kind: "too_large" };
    const buf = Buffer.alloc(opened.stat.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(opened.fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return { kind: "bytes", bytes: buf.subarray(0, got) };
  } finally {
    closeSync(opened.fd);
  }
}

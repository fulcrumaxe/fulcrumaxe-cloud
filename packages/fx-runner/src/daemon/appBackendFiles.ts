/**
 * Forge FA-12b2: what the runner keeps on disk for the app backends it hosts, and the only code that touches it. Everything lives under `<state>/app-backends/<install uuid>/`:
 * `runner.json` (the generation, and when the install left the desired list), `bundle-<generation>/` (the signed files, read-only to the service), `data/` and `run/`.
 *
 * The app writes `data/` and nothing else, so nothing in it is trusted. This file never opens, reads, writes or changes the mode of anything inside `data/`, except the removal below,
 * which unlinks a link instead of following it, never enters another device and does not depend on how deep the app made the tree. Bundle files are written by the runner into a directory it has just made, each opened `O_EXCL | O_NOFOLLOW`,
 * and only at paths the signed list names. A path that is not derived here is never removed.
 */
import { AppBackendRefusal, appBackendDataDir, checkAppBackendFile, checkAppBackendFiles, type AppBackendJob } from "@fulcrumaxe/runner-protocol";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { chmod, lstat, mkdir, open, opendir, rename, rmdir, unlink } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { serviceDirs } from "../sandbox/serviceSandbox.js";
import type { RunnerClient } from "./client.js";

type StartJob = Extract<AppBackendJob, { kind: "app_backend_start" }>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const UNINSTALL_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
/** A local bound, not the schema's: the whole bundle is held and checked before a byte is written, so its listed sizes together may not pass this. */
export const BUNDLE_TOTAL_MAX_BYTES = 128 * 1024 * 1024;
const RECORD_MAX_BYTES = 1024;
const NOFOLLOW_CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export const installDir = (stateDir: string, installId: string): string => appBackendDataDir(stateDir, installId);
const isNodeError = (error: unknown, ...codes: string[]): boolean => typeof error === "object" && error !== null && codes.includes((error as NodeJS.ErrnoException).code ?? "");

/** A directory the runner owns: made 0700 if it is not there, and refused if what is there is a link or not a directory. */
function ensureOwnDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (!isNodeError(error, "EEXIST")) throw error;
  }
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw new Error("not a directory");
}

export interface RunnerRecord {
  generation: number;
  uninstalled_at?: string;
}

export type RecordState = { kind: "absent" } | { kind: "ok"; record: RunnerRecord } | { kind: "unreadable" };

/**
 * `runner.json` as the runner finds it: absent (no such file), ok, or unreadable (a link, too large, not the closed shape, or any read failure). Opened with no-follow. The difference matters: a damaged record is not "generation 0",
 * because that would reopen the window the persisted generation closes (a delete for an older generation), so a caller that acts on the generation must refuse on `unreadable`.
 */
export function readRunnerRecordState(stateDir: string, installId: string): RecordState {
  let fd: number | undefined;
  try {
    fd = openSync(path.join(installDir(stateDir, installId), "runner.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > RECORD_MAX_BYTES) return { kind: "unreadable" };
    const buffer = Buffer.alloc(info.size);
    readSync(fd, buffer, 0, info.size, 0);
    const parsed = JSON.parse(buffer.toString("utf8")) as Record<string, unknown>;
    const keys = Object.keys(parsed);
    const at = parsed["uninstalled_at"];
    const ok = Number.isSafeInteger(parsed["generation"]) && (parsed["generation"] as number) >= 0 && keys.every((k) => k === "generation" || k === "uninstalled_at") && (at === undefined || (typeof at === "string" && Number.isFinite(Date.parse(at))));
    return ok ? { kind: "ok", record: parsed as unknown as RunnerRecord } : { kind: "unreadable" };
  } catch (error) {
    // fx-swallow-ok: "no such file" is `absent` and every other failure is `unreadable`; callers refuse to act on the generation of an unreadable record
    return isNodeError(error, "ENOENT") ? { kind: "absent" } : { kind: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The record when it is readable, else undefined (absent and unreadable alike): for callers that only want a hint. Anything that acts on the generation uses `readRunnerRecordState`. */
export function readRunnerRecord(stateDir: string, installId: string): RunnerRecord | undefined {
  const state = readRunnerRecordState(stateDir, installId);
  return state.kind === "ok" ? state.record : undefined;
}

/**
 * Atomic and durable: a new file opened `O_EXCL | O_NOFOLLOW` beside the record, written and synced, then renamed over it (a rename replaces a link at the target; it never follows one), then the directory is synced.
 * The temporary file is removed if anything fails.
 */
export function writeRunnerRecord(stateDir: string, installId: string, record: RunnerRecord): void {
  const dir = installDir(stateDir, installId);
  ensureOwnDir(path.dirname(dir));
  ensureOwnDir(dir);
  const temp = path.join(dir, `runner.json.${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, NOFOLLOW_CREATE, 0o600);
  try {
    try {
      writeSync(fd, JSON.stringify(record));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path.join(dir, "runner.json"));
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // fx-swallow-ok: the temporary file is already gone; the original failure is what is rethrown
    }
    throw error;
  }
  const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

/** Notes that an install left the desired list at `nowMs` (only the first time; the 30 days run from then). */
export function markUninstalled(stateDir: string, installId: string, nowMs: number): void {
  const state = readRunnerRecordState(stateDir, installId);
  // An unreadable record is left as it is: writing over it would put generation 0 in its place.
  if (state.kind === "unreadable" || (state.kind === "ok" && state.record.uninstalled_at !== undefined)) return;
  writeRunnerRecord(stateDir, installId, { generation: state.kind === "ok" ? state.record.generation : 0, uninstalled_at: new Date(nowMs).toISOString() });
}

/** An install that is in the desired list again is not leaving: its stamp is cleared, so the 30 days start over if it leaves later. */
export function clearUninstalled(stateDir: string, installId: string): void {
  const state = readRunnerRecordState(stateDir, installId);
  if (state.kind === "ok" && state.record.uninstalled_at !== undefined) writeRunnerRecord(stateDir, installId, { generation: state.record.generation });
}

export type BundleCheck = "ok" | "changed" | "aborted";
const REHASH_CHUNK = 1024 * 1024;

/**
 * Hashes the files of a bundle on disk against the signed list, before a restart. Read in 1 MiB chunks with the stop signal looked at before every file and every chunk, so a stop never waits for a whole bundle: `aborted`
 * says the answer is not wanted. A missing, linked, resized or changed file is `changed`.
 */
export async function verifyBundleOnDisk(stateDir: string, job: StartJob, signal: Pick<AbortSignal, "aborted">): Promise<BundleCheck> {
  const { bundleDir } = serviceDirs(stateDir, job);
  const chunk = Buffer.allocUnsafe(REHASH_CHUNK);
  for (const listed of job.files) {
    if (signal.aborted) return "aborted";
    const hash = createHash("sha256");
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(path.join(bundleDir, ...listed.path.split("/")), constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile() || info.size !== listed.size) return "changed";
      for (let at = 0; ; ) {
        if (signal.aborted) return "aborted";
        const { bytesRead } = await handle.read(chunk, 0, REHASH_CHUNK, at);
        if (bytesRead === 0) break;
        hash.update(chunk.subarray(0, bytesRead));
        at += bytesRead;
      }
    } catch {
      // fx-swallow-ok: a file that cannot be read is a changed bundle
      return "changed";
    } finally {
      await handle?.close().catch(() => undefined);
    }
    if (hash.digest("hex") !== listed.sha256) return "changed";
  }
  return "ok";
}

export type BundleCode = "bundle_mismatch" | "start_failed";
export class BundleRefusal extends Error {
  constructor(readonly code: BundleCode) {
    super(code);
  }
}

export type FileFetch = RunnerClient["appBackendFile"];

/**
 * Reads exactly the files the signed job lists, each no further than its listed size, and checks every one and then the whole set before anything is kept. A refusal carries a closed code and nothing
 * the cloud sent: a wrong size, hash or an over-long reply is `bundle_mismatch`, an unreachable or failing route is `start_failed`.
 */
export async function fetchBundle(job: StartJob, fetchFile: (path: string, maxBytes: number) => ReturnType<FileFetch>): Promise<Map<string, Buffer>> {
  if (job.files.reduce((sum, f) => sum + f.size, 0) > BUNDLE_TOTAL_MAX_BYTES) throw new BundleRefusal("bundle_mismatch");
  const files = new Map<string, Buffer>();
  try {
    for (const listed of job.files) {
      const reply = await fetchFile(listed.path, listed.size);
      if (reply.kind === "error") throw new BundleRefusal("start_failed");
      if (reply.kind !== "file") throw new BundleRefusal("bundle_mismatch");
      checkAppBackendFile(job, listed.path, reply.bytes);
      files.set(listed.path, reply.bytes);
    }
    checkAppBackendFiles(job, files);
  } catch (error) {
    if (error instanceof BundleRefusal) throw error;
    throw new BundleRefusal(error instanceof AppBackendRefusal ? "bundle_mismatch" : "start_failed");
  }
  return files;
}

/**
 * Writes a verified bundle into a directory made new for it. Intermediate directories are made here, one segment at a time, and a name that already exists as anything but a real directory is refused;
 * each file is created with `O_EXCL | O_NOFOLLOW`. A failure removes what was made.
 */
export async function writeBundle(stateDir: string, job: StartJob, files: ReadonlyMap<string, Buffer>): Promise<string> {
  const { bundleDir } = serviceDirs(stateDir, job);
  ensureOwnDir(path.dirname(path.dirname(bundleDir)));
  ensureOwnDir(path.dirname(bundleDir));
  await removeTree(bundleDir);
  try {
    mkdirSync(bundleDir, { mode: 0o700 });
    for (const [relative, bytes] of files) {
      const segments = relative.split("/");
      let current = bundleDir;
      for (const segment of segments.slice(0, -1)) ensureOwnDir((current = path.join(current, segment)));
      const fd = openSync(path.join(current, segments[segments.length - 1] as string), NOFOLLOW_CREATE, 0o400);
      try {
        for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    await removeTree(bundleDir);
    throw error;
  }
  return bundleDir;
}

/** Removes the bundle directories of other generations once a newer one is running. */
export async function removeOldBundles(stateDir: string, installId: string, keepGeneration: number): Promise<void> {
  const dir = installDir(stateDir, installId);
  for (const name of readdirSync(dir)) if (/^bundle-\d+$/.test(name) && name !== `bundle-${keepGeneration}`) await removeTree(path.join(dir, name));
}

/** A directory path longer than this is moved up to the removal root before it is entered, so no path handed to the file system nears PATH_MAX (4096). */
const PATH_RELOCATE_AT = 2000;

/** Makes `<root>/.fxhold-<random>`, trying another name if one exists. Leftovers of earlier calls are ordinary entries of the tree and are removed with it. */
async function freshHolding(root: string): Promise<string> {
  for (;;) {
    const candidate = path.join(root, `.fxhold-${randomBytes(6).toString("hex")}`);
    try {
      await mkdir(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
    }
  }
}

/**
 * Removes a path the runner derived, whatever the app made of it: a link or a file is unlinked and never followed, a directory on another device is not entered (the removal fails instead), and a tree deeper than
 * PATH_MAX is handled by moving a too-deep directory up to the root (`rename` of a directory costs the length of its two names only), so no call ever gets a path near the limit. A directory the app made unreadable
 * has its owner access given back before it is read.
 *
 * PRECONDITION: nothing the app controls is running. The walk uses paths (`lstat`, then `chmod` or `opendir`), which only an app that is still alive could race; the callers stop the service and confirm its scope empty first.
 */
export async function removeTree(target: string): Promise<void> {
  const top = await lstat(target).catch((error: unknown) => (isNodeError(error, "ENOENT") ? undefined : Promise.reject(error)));
  if (top === undefined) return;
  if (!top.isDirectory()) return void (await unlink(target));
  const dirs = [target];
  const queued = new Set(dirs);
  let holding: string | undefined;
  let moved = 0;
  for (let next = 0; next < dirs.length; next++) {
    const current = dirs[next] as string;
    await chmod(current, 0o700);
    const handle = await opendir(current);
    const names: string[] = [];
    for await (const entry of handle) names.push(entry.name);
    for (const name of names) {
      let full = path.join(current, name);
      const info = await lstat(full);
      if (!info.isDirectory()) {
        await unlink(full);
        continue;
      }
      if (info.dev !== top.dev) throw new Error("a directory on another device");
      if (full.length > PATH_RELOCATE_AT) {
        // A holding directory made new for this call (a name from an earlier, interrupted call may exist, and a rename onto an empty directory would replace it silently): each moved directory gets a name inside it.
        if (holding === undefined) {
          holding = await freshHolding(target);
          dirs.push(holding);
          queued.add(holding);
        }
        const relocated = path.join(holding, `m${++moved}`);
        await rename(full, relocated);
        full = relocated;
      }
      if (queued.has(full)) continue;
      queued.add(full);
      dirs.push(full);
    }
  }
  for (let at = dirs.length - 1; at >= 0; at--) await rmdir(dirs[at] as string);
}

/** A delete: the install's whole directory, by the path derived from its UUID. The caller has stopped the service. */
export const deleteInstall = (stateDir: string, installId: string): Promise<void> => removeTree(installDir(stateDir, installId));

export interface SweepInput {
  stateDir: string;
  /** The installs the latest desired list names. Undefined when no list has been read: nothing is judged then. */
  desired: ReadonlySet<string> | undefined;
  /** Installs with a service running or being started: never touched. */
  busy: ReadonlySet<string>;
  nowMs: number;
}

/**
 * FA-12.4, recomputed on every pass from the list and the record: an install directory (a lower-case UUID name that is a real directory) that is not in the desired list is stamped `uninstalled_at` the first time it is seen,
 * and removed once the stamp is more than 30 days old. Any other name is left alone and reported once.
 */
export function createSweeper(say: (line: string) => void, remove: (target: string) => Promise<void> = removeTree): (input: SweepInput) => Promise<string[]> {
  const warned = new Set<string>();
  return async ({ stateDir, desired, busy, nowMs }) => {
    if (desired === undefined) return [];
    const root = path.join(stateDir, "app-backends");
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      // fx-swallow-ok: no app-backends directory yet, nothing to sweep
      return [];
    }
    const removed: string[] = [];
    // Ids are compared in lower case: a list that writes them otherwise must still protect the install it names.
    const wanted = new Set([...desired].map((id) => id.toLowerCase()));
    const inUse = new Set([...busy].map((id) => id.toLowerCase()));
    for (const name of names) {
      const full = path.join(root, name);
      let isDir: boolean;
      try {
        isDir = lstatSync(full).isDirectory();
      } catch (error) {
        // fx-swallow-ok: the entry went away between the listing and the look (ENOENT); anything else is logged by closed code and the pass goes on
        if (!isNodeError(error, "ENOENT")) say(`fx-runner: app backend sweep: could not look at an entry (${(error as NodeJS.ErrnoException).code ?? "error"})`);
        continue;
      }
      if (!UUID.test(name) || !isDir) {
        if (!warned.has(name)) say("fx-runner: app backend sweep: left alone an entry that is not an install directory");
        warned.add(name);
        continue;
      }
      if (wanted.has(name) || inUse.has(name)) {
        try {
          if (wanted.has(name)) clearUninstalled(stateDir, name);
        } catch (error) {
          // fx-swallow-ok: the stamp is cleared again next pass; the closed code only is logged
          say(`fx-runner: app backend sweep: could not clear a stamp (${(error as NodeJS.ErrnoException).code ?? "error"})`);
        }
        continue;
      }
      try {
        markUninstalled(stateDir, name, nowMs);
        const stamp = readRunnerRecord(stateDir, name)?.uninstalled_at;
        if (stamp === undefined || nowMs - Date.parse(stamp) <= UNINSTALL_KEEP_MS) continue;
        await remove(full);
        removed.push(name);
      } catch (error) {
        // fx-swallow-ok: logged below by closed code through `say`, and the install is tried again next pass. One install that cannot be removed must not keep the others; it is tried again next pass. Only the closed errno code is logged, never a path.
        say(`fx-runner: app backend sweep: could not remove an install directory (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      }
    }
    return removed;
  };
}

/** The whole fetch-then-write of a start: nothing is written unless every file and the whole set checked out. Returns the bundle directory. */
export async function installBundle(stateDir: string, job: StartJob, fetchFile: (path: string, maxBytes: number) => ReturnType<FileFetch>): Promise<string> {
  const files = await fetchBundle(job, fetchFile);
  try {
    return await writeBundle(stateDir, job, files);
  } catch {
    // fx-swallow-ok: reported as the closed start_failed; the error could name a path
    throw new BundleRefusal("start_failed");
  }
}

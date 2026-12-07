/**
 * Forge FA-12b1: the three things the runner keeps for one running backend without ever persisting what the app prints: a bounded tail of its output, a watch for sustained CPU abuse, and
 * the disk walk. All three are pure or take their file system as a parameter, so a test drives them without a clock or a machine.
 */
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, realpath, stat, statfs } from "node:fs/promises";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";

export const TAIL_BYTES = 8 * 1024;

/** The last `TAIL_BYTES` of a stream, in a ring of fixed size: the runner's memory does not grow with what the app prints. Everything older is gone, and nothing is ever written anywhere. */
export interface Tail {
  push(chunk: Buffer): void;
  text(): string;
}
export function createTail(size = TAIL_BYTES): Tail {
  const ring = Buffer.alloc(size);
  let written = 0;
  return {
    push(chunk) {
      const part = chunk.length > size ? chunk.subarray(chunk.length - size) : chunk;
      const at = (written + (chunk.length - part.length)) % size;
      const first = Math.min(part.length, size - at);
      part.copy(ring, at, 0, first);
      part.copy(ring, 0, first);
      written += chunk.length;
    },
    text() {
      if (written <= size) return ring.subarray(0, written).toString("utf8");
      const at = written % size;
      return Buffer.concat([ring.subarray(at), ring.subarray(0, at)]).toString("utf8");
    },
  };
}

const GC_EVERY_BYTES = 8 * 1024 * 1024;
let minorGc: ((options: { type: "minor" }) => void) | undefined;

/**
 * Pipe chunks are short-lived off-heap buffers, and V8 collects them lazily: under a flood the runner's memory would climb to its collection threshold (about 80 MB measured) and stay there. A drain calls this
 * with each chunk's size, and every 8 MiB drained it runs a cheap young-generation collection, so the runner's footprint under a flood stays flat.
 */
export function paceGc(): (bytes: number) => void {
  let since = 0;
  return (bytes) => {
    since += bytes;
    if (since < GC_EVERY_BYTES) return;
    since = 0;
    try {
      if (minorGc === undefined) {
        v8.setFlagsFromString("--expose-gc");
        minorGc = vm.runInNewContext("gc") as typeof minorGc;
      }
      minorGc?.({ type: "minor" });
    } catch {
      // fx-swallow-ok: no explicit collection here; the drain still keeps nothing but its ring
    }
  };
}

export const CPU_SAMPLE_MS = 30_000;
export const CPU_ABUSE_MS = 10 * 60 * 1000;
const CPU_ABUSE_SHARE = 0.9;

/** Sustained abuse: every sample at or above 90% of the quota (a percent of ONE core) for 10 minutes running. One lower sample, or a counter that went backwards, starts the count again. */
export function createCpuWatch(quotaPercent: number, abuseMs = CPU_ABUSE_MS): { sample(usageUsec: number, nowMs: number): boolean } {
  let last: { usec: number; at: number } | undefined;
  let since: number | undefined;
  return {
    sample(usageUsec, nowMs) {
      const before = last;
      last = { usec: usageUsec, at: nowMs };
      if (before === undefined || nowMs <= before.at || usageUsec < before.usec) {
        since = undefined;
        return false;
      }
      const share = (usageUsec - before.usec) / ((nowMs - before.at) * 1000);
      if (share < (quotaPercent / 100) * CPU_ABUSE_SHARE) {
        since = undefined;
        return false;
      }
      since ??= before.at;
      return nowMs - since >= abuseMs;
    },
  };
}

/** The disk poll: every 10 seconds (FU-637), so what an app hides in unlinked files is found within one poll of reaching the limit. */
export const DISK_POLL_MS = 10_000;
export const DISK_ENTRY_CAP = 100_000;
/**
 * The deepest directory the walk holds open at once: each level holds one descriptor (a path under a data directory cannot name more than about 2,000 levels anyway), and a tree this deep is over the limit by definition.
 * A walk that runs out of descriptors before this is treated the same way, never as an empty directory.
 */
const WALK_DEPTH_CAP = 1000;
const PROC_ROOT = "/proc";
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export interface DiskUsage {
  bytes: number;
  entries: number;
  /** True when the walk stopped at the entry cap or the depth cap: the directory is over the limit whatever its size. */
  capped: boolean;
}

/** Test seam: `beforeOpen` runs after a directory was judged with `lstat` and before it is opened, and `afterOpen` after it was opened and checked and before it is read: the two places a racing swap lands. `shown` is the directory's plain path. */
export interface WalkSeam {
  beforeOpen?(shown: string): Promise<void> | void;
  afterOpen?(shown: string): Promise<void> | void;
}

/**
 * The bytes of file data an install's data directory really occupies (directories themselves are not counted; the callers' test is "at or over" the limit), by `lstat` alone: a link is counted as the link and never followed. The app
 * writes this tree, so nothing in it is trusted and no file is ever opened or read. Each directory is opened `O_NOFOLLOW | O_DIRECTORY`, judged by `fstat` of the descriptor against the `lstat` that named it,
 * and then read through the process table's own entry for that descriptor, with its entries `lstat`ed beneath that name (the `openat` rule with Node's API): a swap between the check and the read cannot redirect the walk. The walk ends at `cap` entries.
 *
 * A directory on another device is entered like any other: the app cannot mount anything under its data directory, so a different device there is a btrfs subvolume (which an unprivileged `ioctl` creates), and its
 * files occupy the same disk. The depth and entry caps bound the walk.
 *
 * The scan runs with the service frozen, so nothing can vanish under it: ONLY a name that is not there (`ENOENT`) adds nothing. Every other refusal is `capped`, which is over the limit, because an app owns its tree and can
 * `chmod` a directory to 000, 400 or 100 (the walk could not open it, or could not `lstat` what it lists) to hide what is inside.
 */
export async function diskUsage(dir: string, cap = DISK_ENTRY_CAP, seam: WalkSeam = {}): Promise<DiskUsage> {
  const out: DiskUsage = { bytes: 0, entries: 0, capped: false };
  const gone = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
  let root;
  try {
    root = await lstat(dir);
  } catch (error) {
    // fx-swallow-ok: the error decides the result (not there adds nothing, anything else is capped), and its kind is not reported
    if (!gone(error)) out.capped = true;
    return out;
  }
  if (!root.isDirectory()) return out;
  const walk = async (shown: string, name: string, judged: { dev: number; ino: number }, depth: number): Promise<void> => {
    if (depth > WALK_DEPTH_CAP) return void (out.capped = true);
    await seam.beforeOpen?.(shown);
    let handle;
    try {
      handle = await open(name, DIR_FLAGS);
    } catch (error) {
      // fx-swallow-ok: as above: the refusal is recorded as `capped`
      // Not there (`ENOENT`) is the one refusal that adds nothing. A permission refusal, a link (a swap), a directory that is no longer one, or out of descriptors: this directory cannot be counted, so the tree gets no benefit of the doubt.
      if (!gone(error)) out.capped = true;
      return;
    }
    try {
      const held = await handle.stat();
      if (!held.isDirectory() || held.dev !== judged.dev || held.ino !== judged.ino) return void (out.capped = true);
      await seam.afterOpen?.(shown);
      const through = path.join(PROC_ROOT, "self", "fd", String(handle.fd));
      for (const entry of await readdir(through)) {
        if (out.capped) return;
        if (++out.entries > cap) return void (out.capped = true);
        const full = path.join(through, entry);
        let info;
        try {
          info = await lstat(full);
        } catch (error) {
          // fx-swallow-ok: as above: the refusal is recorded as `capped`
          if (!gone(error)) out.capped = true;
          continue;
        }
        if (!info.isDirectory()) out.bytes += info.blocks * 512;
        else await walk(path.join(shown, entry), full, info, depth + 1);
      }
    } catch (error) {
      // fx-swallow-ok: as above: the refusal is recorded as `capped`
      if (!gone(error)) out.capped = true;
    } finally {
      await handle.close().catch(() => undefined);
    }
  };
  await walk(dir, dir, root, 0);
  return out;
}

/** The most descriptors and mapping lines read in one poll across the scope's processes: far above any real limit, so only a hostile table reaches it. */
const FD_READ_CAP = 1_000_000;

/** The `major:minor` text the kernel prints in a process's `maps` for a `st_dev`. */
function deviceText(dev: number): string {
  const d = BigInt(dev);
  const major = ((d >> 8n) & 0xfffn) | ((d >> 32n) & ~0xfffn);
  const minor = (d & 0xffn) | ((d >> 12n) & ~0xffn);
  return `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}`;
}

const MOUNTINFO = path.join(PROC_ROOT, "self", "mountinfo");
/** `statfs` type of btrfs, the one file system here whose files on one disk answer `stat` with several devices (one per subvolume). */
const BTRFS_MAGIC = 0x9123683e;

/**
 * The `major:minor` (as `maps` prints it) of the file system holding `dataDir`, from the mount table: the line whose mount point is the longest prefix of the directory (the last such line, for mounts stacked on one point).
 * `maps` prints the SUPERBLOCK's device, and `stat` does not always agree: on btrfs a subvolume answers with its own anonymous device. The mount table's third field is the superblock's device. `undefined` when no line matches.
 */
export function mountDeviceText(mountinfo: string, dataDir: string): string | undefined {
  let best: { length: number; device: string } | undefined;
  for (const line of mountinfo.split("\n")) {
    const fields = line.split(" ");
    const device = (fields[2] ?? "").match(/^(\d+):(\d+)$/);
    const rawPoint = fields[4];
    if (device === null || rawPoint === undefined) continue;
    // The kernel writes a space, tab, newline or backslash in a mount point as a three-digit octal escape.
    const point = rawPoint.replace(/\\([0-7]{3})/g, (_all, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    const covers = point === "/" || dataDir === point || dataDir.startsWith(`${point}/`);
    if (!covers || (best !== undefined && point.length < best.length)) continue;
    best = { length: point.length, device: `${Number(device[1]).toString(16).padStart(2, "0")}:${Number(device[2]).toString(16).padStart(2, "0")}` };
  }
  return best?.device;
}

/**
 * FU-637: the bytes of files an app holds but has unlinked, which the walk of the data directory cannot see. Every way to hold one that a process can use is read:
 *  - the descriptor table of EVERY task of each process (`task/<tid>/fd`, not only the leader's: a thread that unshared its table, or a leader that exited, has its own);
 *  - the mappings (`maps`): a file mapped and then closed is in no table. A `(deleted)` mapping on the data device counts once per file, sized by `stat` through `map_files` when the runner may follow
 *    that link, and otherwise at `fileCapBytes` (the per-file size limit, the most such a file can hold): an app that cannot be sized is not given the benefit of the doubt;
 *  - the process's program file (`exe`): a program that unmaps its own image after it starts still holds the file as its image, and neither a table nor `maps` names it any more;
 *  - a descriptor in flight in a socket's queue (`SCM_RIGHTS`) is in no table at all; the service's filter denies `sendmsg` and `sendmmsg`, so none can exist.
 * A regular file with no link left, on the data directory's file system, counts its blocks once per `dev:ino`. A process or thread that has just exited, or a descriptor closed under the read, adds nothing.
 * A table, maps file or executable the runner may not read, and a mount table that does not name the data directory, are reported `blind`, and the caller treats it as over the limit.
 *
 * "On the data directory's file system" is the mount table's device for `maps` (see `mountDeviceText`). For a file reached by `stat` it is the same `st_dev`, or, on btrfs only (a subvolume has its own device), the same
 * file system type and size by `statfs`. On btrfs a file named by both a table and `maps` is counted twice (the two never agree on a device there), and a mapping is told apart by its path, since an inode number is only unique within
 * its subvolume: over-counting is the safe side.
 */
export async function unlinkedUsage(pids: readonly number[], dataDir: string, fileCapBytes: number, seam: { mountinfo?: string } = {}): Promise<{ bytes: number; blind: boolean }> {
  const home = await stat(dataDir).catch(() => undefined);
  const seen = new Set<string>();
  let bytes = 0;
  let budget = FD_READ_CAP;
  if (home === undefined) return { bytes, blind: false };
  let homeDevice: string | undefined;
  try {
    homeDevice = mountDeviceText(seam.mountinfo ?? (await readFile(MOUNTINFO, "utf8")), await realpath(dataDir));
  } catch {
    // fx-swallow-ok: an unreadable mount table leaves no device to match against, which is blind (below)
  }
  if (homeDevice === undefined) return { bytes, blind: true };
  /** True where `stat` and the mount table name the one device (ext4, xfs, tmpfs): a mapping and a descriptor then share one key. */
  const devicesAgree = homeDevice === deviceText(home.dev);
  const homeFs = await statfs(dataDir).catch(() => undefined);
  const sameDevice = new Map<number, boolean>([[home.dev, true]]);
  /** Whether a file `stat` found lives on the data directory's file system, asking `statfs` about a device that is not the data directory's own. */
  const onDataFs = async (info: { dev: number }, link: string): Promise<boolean> => {
    const known = sameDevice.get(info.dev);
    if (known !== undefined) return known;
    let same: boolean;
    try {
      const there = await statfs(link);
      same = homeFs === undefined || (homeFs.type === BTRFS_MAGIC && there.type === homeFs.type && there.blocks === homeFs.blocks);
    } catch (error) {
      // fx-swallow-ok: the answer is a yes or no for this device; a refusal counts the file
      // The link went away under the read: not this file system's any more. Any other refusal is counted, the safe side.
      same = (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
    sameDevice.set(info.dev, same);
    return same;
  };
  /** A read the runner may not do, as opposed to one that failed because the process or thread is gone. */
  const refused = (error: unknown): boolean => {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ESRCH" && code !== "ENOTDIR";
  };
  /** Counts what a link names when it is a regular file with no link left on the data file system, once per `dev:ino`. Returns whether the runner was refused. */
  const countLink = async (link: string, strict: boolean): Promise<{ blind: boolean }> => {
    let info;
    try {
      info = await stat(link);
    } catch (error) {
      // fx-swallow-ok: a refusal is `blind`, which the caller treats as over the limit
      return { blind: strict && refused(error) };
    }
    if (!info.isFile() || info.nlink !== 0 || !(await onDataFs(info, link))) return { blind: false };
    const key = `${deviceText(info.dev)}:${info.ino}`;
    if (!seen.has(key)) {
      seen.add(key);
      bytes += info.blocks * 512;
    }
    return { blind: false };
  };
  for (const pid of pids) {
    const base = path.join(PROC_ROOT, String(pid));
    // Before the tables, so a file that is both the executable and mapped is counted at its real size.
    if ((await countLink(path.join(base, "exe"), true)).blind) return { bytes, blind: true };
    let tasks: string[];
    try {
      tasks = await readdir(path.join(base, "task"));
    } catch (error) {
      if (refused(error)) return { bytes, blind: true };
      // fx-swallow-ok: the process ended between the scope listing and this read; it holds nothing now
      continue;
    }
    for (const tid of tasks) {
      const table = path.join(base, "task", tid, "fd");
      let names: string[];
      try {
        names = await readdir(table);
      } catch (error) {
        if (refused(error)) return { bytes, blind: true };
        // fx-swallow-ok: the thread ended between the two reads; it holds nothing now
        continue;
      }
      for (const name of names) {
        if (--budget < 0) return { bytes, blind: true };
        await countLink(path.join(table, name), false);
      }
    }
    let maps;
    try {
      maps = await open(path.join(base, "maps"), "r");
    } catch (error) {
      if (refused(error)) return { bytes, blind: true };
      // fx-swallow-ok: the process ended between the scope listing and this read
      continue;
    }
    try {
      for await (const line of maps.readLines()) {
        if (--budget < 0) return { bytes, blind: true };
        // `<start>-<end> <perms> <offset> <major>:<minor> <inode> <path>`; only a deleted file on the data device matters.
        const match = line.match(/^([0-9a-f]+-[0-9a-f]+) \S+ \S+ ([0-9a-f]+:[0-9a-f]+) (\d+) +(.*)\(deleted\)$/);
        if (match === null || match[2] !== homeDevice) continue;
        const plain = `${homeDevice}:${match[3]}`;
        const byPath = `map:${plain}:${match[4]}`;
        if (seen.has(byPath) || (devicesAgree && seen.has(plain))) continue;
        seen.add(byPath);
        if (devicesAgree) seen.add(plain);
        const link = path.join(base, "map_files", match[1] as string);
        const info = await stat(link).catch(() => undefined);
        bytes += info !== undefined && info.isFile() && (await onDataFs(info, link)) ? info.blocks * 512 : fileCapBytes;
      }
    } catch (error) {
      // fx-swallow-ok: a process that went away mid-read adds nothing; any other refusal is blind (below)
      if (refused(error)) return { bytes, blind: true };
    } finally {
      await maps.close().catch(() => undefined);
    }
  }
  return { bytes, blind: false };
}

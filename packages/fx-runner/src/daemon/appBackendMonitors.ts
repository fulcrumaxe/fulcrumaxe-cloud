/**
 * Forge FA-12b1: the three things the runner keeps for one running backend without ever persisting what the app prints: a bounded tail of its output, a watch for sustained CPU abuse, and
 * the disk walk. All three are pure or take their file system as a parameter, so a test drives them without a clock or a machine.
 */
import { lstat, opendir } from "node:fs/promises";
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

export const DISK_POLL_MS = 60_000;
export const DISK_ENTRY_CAP = 100_000;
export interface DiskUsage {
  bytes: number;
  entries: number;
  /** True when the walk stopped at the entry cap: the directory is over the limit whatever its size. */
  capped: boolean;
}

/**
 * The bytes of file data an install's data directory really occupies (directories themselves are not counted, so a file written up to its size limit is not over), by `lstat` alone: a link is counted as the link and never followed, and a directory on another device (a mount) is not entered. The app
 * writes this tree, so nothing in it is trusted: nothing is opened, read or changed. The walk ends at `cap` entries.
 */
export async function diskUsage(dir: string, cap = DISK_ENTRY_CAP): Promise<DiskUsage> {
  const root = await lstat(dir).catch(() => undefined);
  const out: DiskUsage = { bytes: 0, entries: 0, capped: false };
  if (root === undefined || !root.isDirectory()) return out;
  const stack = [dir];
  while (stack.length > 0 && !out.capped) {
    const current = stack.pop() as string;
    const handle = await opendir(current).catch(() => undefined);
    if (handle === undefined) continue;
    for await (const entry of handle) {
      if (++out.entries > cap) {
        out.capped = true;
        break;
      }
      const full = path.join(current, entry.name);
      const info = await lstat(full).catch(() => undefined);
      if (info === undefined) continue;
      if (!info.isDirectory()) out.bytes += info.blocks * 512;
      if (info.isDirectory() && info.dev === root.dev) stack.push(full);
    }
  }
  return out;
}

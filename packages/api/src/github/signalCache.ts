/**
 * PH-4.7-F3: a short memory of what the read-only App already read for one interview session, so a re-render
 * or the next question (the app asks for signals on every question it shows) does not read GitHub again. It is
 * per process, which is enough: the point is to stop one person's clicks costing 7 reads each, and the
 * GitHub-read budget charged on every miss is the real bound.
 *
 * It holds the answers of the fixed, allowlisted reads, keyed by account, user, session, repository and the read
 * itself, so one caller can never be served another's. A failed read is never stored: the next call tries again.
 * Values are clamped to what the interview uses BEFORE they are stored (see `clampForCache`) and the whole cache
 * has a byte budget with least-recently-used eviction, so a hostile repository cannot make it large.
 */
export interface SignalReadCache {
  get(key: string): { value: unknown } | undefined;
  set(key: string, value: unknown): void;
  clear(): void;
  readonly size: number;
  /** Bytes currently held (an estimate: UTF-8 length of strings, JSON length of the rest). */
  readonly bytes: number;
}

export const SIGNAL_CACHE_TTL_MS = 60_000;
export const SIGNAL_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 2000;
/** The interview's own caps (`packages/interview` repoSignals): a manifest file and the README excerpt. */
export const CACHED_FILE_MAX_BYTES = 65_536;
export const CACHED_README_MAX_BYTES = 4096;

/** Same cut as the interview package's own clamp: on a character boundary, trailing replacement characters dropped. */
function clampBytes(s: string, max: number): string {
  const b = Buffer.from(s, "utf8");
  if (b.length <= max) return s;
  let out = b.subarray(0, max).toString("utf8");
  let end = out.length;
  while (end > 0 && out.charCodeAt(end - 1) === 0xfffd) end--;
  out = out.slice(0, end);
  return out;
}

/**
 * What one read may keep: a manifest file to 64 KiB and a README to 4 KiB (the interview clamps to these right after the read, so what it
 * computes is the same); a listing, the only other thing, holds `{name,type}` pairs and is already capped at 1000 by the reader.
 */
export function clampForCache(op: { kind: string }, value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (op.kind === "file") return clampBytes(value, CACHED_FILE_MAX_BYTES);
  if (op.kind === "readme") return clampBytes(value, CACHED_README_MAX_BYTES);
  return value;
}

const sizeOf = (v: unknown): number => (typeof v === "string" ? Buffer.byteLength(v, "utf8") : v === null || v === undefined ? 8 : JSON.stringify(v).length) + 64;

export function createSignalReadCache(opts: { ttlMs?: number; maxEntries?: number; maxBytes?: number; now?: () => number } = {}): SignalReadCache {
  const ttl = opts.ttlMs ?? SIGNAL_CACHE_TTL_MS;
  const max = opts.maxEntries ?? MAX_ENTRIES;
  const maxBytes = opts.maxBytes ?? SIGNAL_CACHE_MAX_BYTES;
  const now = opts.now ?? (() => Date.now());
  const map = new Map<string, { value: unknown; expires: number; size: number }>();
  let total = 0;
  const drop = (key: string): void => {
    const e = map.get(key);
    if (e) {
      total -= e.size;
      map.delete(key);
    }
  };
  return {
    get(key) {
      const e = map.get(key);
      if (!e) return undefined;
      if (e.expires <= now()) {
        drop(key);
        return undefined;
      }
      // Least recently used goes first: a hit moves to the back of the Map's insertion order.
      map.delete(key);
      map.set(key, e);
      return { value: e.value };
    },
    set(key, value) {
      const t = now();
      const size = sizeOf(value);
      drop(key);
      // Every set sweeps what has expired, so a quiet cache does not hold dead entries.
      for (const [k, v] of map) if (v.expires <= t) drop(k);
      if (size > maxBytes) return;
      while ((total + size > maxBytes || map.size >= max) && map.size > 0) drop(map.keys().next().value as string);
      map.set(key, { value, expires: t + ttl, size });
      total += size;
    },
    clear() {
      map.clear();
      total = 0;
    },
    get size() {
      return map.size;
    },
    get bytes() {
      return total;
    },
  };
}

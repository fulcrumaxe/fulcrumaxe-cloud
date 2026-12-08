/**
 * Forge FA-13d: the runner's copy of the cloud's public signing keys, which an app backend uses to check the tokens the relay puts on each call.
 *
 * Whoever controls this file can forge calls to every backend, so it is built to be hard to change: it is fetched only from the origin the runner is already registered with (same TLS client, no redirect, a bounded read),
 * parsed strictly, and the file the service sees is the runner's own re-serialisation of the parsed keys, never the cloud's bytes. It is written atomically (a new file opened `O_EXCL | O_NOFOLLOW`, synced, renamed over) in
 * `<state>/app-backend-jwks/`, a directory only the runner can write (0700; a link there is refused), and bound read-only into every service at `/run/fx-jwks` (a directory bind, so a rename is seen).
 * A fetch that fails or does not parse changes nothing: the last good file stays.
 */
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createPublicKey, randomBytes } from "node:crypto";
import path from "node:path";
import { publicGetBytes } from "../cloud.js";
import { JWKS_FILE_NAME } from "../sandbox/serviceSandbox.js";

export const JWKS_DIR_NAME = "app-backend-jwks";
export { JWKS_FILE_NAME };
export const JWKS_PATH = "/.well-known/jwks.json";
export const JWKS_MAX_BYTES = 16 * 1024;
export const JWKS_REFRESH_EVERY_MS = 6 * 60 * 60 * 1000;
export const JWKS_STALE_AFTER_MS = 60 * 60 * 1000;
/** At most one fetch for an unknown key id in this time, whatever ids are asked for. */
export const JWKS_UNKNOWN_KID_MIN_MS = 60 * 1000;
const NOFOLLOW_CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const TEMP_NAME = /^jwks\.json\.[0-9a-f]{12}\.tmp$/;
/** A key id as the signer makes one (its `KEY_ID`): short, and only characters that need no quoting anywhere. A dot is legal; the id is compared and serialised, never used as a path. */
export const JWKS_KID = /^[A-Za-z0-9._-]{1,64}$/;
const X_ED25519 = /^[A-Za-z0-9_-]{43}$/;
const MEMBERS = ["alg", "crv", "kid", "kty", "use", "x"];

export interface Jwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  alg: "EdDSA";
  use: "sig";
}

export const jwksDir = (stateDir: string): string => path.join(stateDir, JWKS_DIR_NAME);

/**
 * The keys of a JWKS body, or undefined when it is not exactly what the signer publishes: at most 16 KiB, `{ "keys": [...] }` and nothing else, one or two keys, each with exactly `kty`, `crv`, `x`, `kid`, `alg` and `use` (so no `d` and
 * no other member), distinct key ids, an `x` that is a canonical 32-byte base64url value and imports as an Ed25519 public key.
 */
export function parseJwks(bytes: Buffer): Jwk[] | undefined {
  if (bytes.length > JWKS_MAX_BYTES) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    // fx-swallow-ok: a body that is not JSON is refused, and the refusal carries no text of it
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (Object.keys(value).join() !== "keys") return undefined;
  const list = (value as { keys: unknown }).keys;
  if (!Array.isArray(list) || list.length < 1 || list.length > 2) return undefined;
  const out: Jwk[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
    const key = item as Record<string, unknown>;
    if (Object.keys(key).sort().join() !== MEMBERS.join()) return undefined;
    const { kty, crv, x, kid, alg, use } = key;
    if (kty !== "OKP" || crv !== "Ed25519" || alg !== "EdDSA" || use !== "sig") return undefined;
    if (typeof kid !== "string" || !JWKS_KID.test(kid) || typeof x !== "string" || !X_ED25519.test(x)) return undefined;
    if (Buffer.from(x, "base64url").toString("base64url") !== x) return undefined;
    try {
      createPublicKey({ key: { kty, crv, x }, format: "jwk" });
    } catch {
      // fx-swallow-ok: a key that does not import is refused with the whole body
      return undefined;
    }
    out.push({ kty, crv, x, kid, alg, use });
  }
  return new Set(out.map((k) => k.kid)).size === out.length ? out : undefined;
}

/** The file's text: the keys re-serialised in a fixed member order. */
export const serializeJwks = (keys: readonly Jwk[]): string => JSON.stringify({ keys: keys.map((k) => ({ kty: k.kty, crv: k.crv, x: k.x, kid: k.kid, alg: k.alg, use: k.use })) });

const isNodeError = (error: unknown, ...codes: string[]): boolean => typeof error === "object" && error !== null && codes.includes((error as NodeJS.ErrnoException).code ?? "");

/** The runner's own directory, opened without following a link: made 0700 if missing, and refused if it is a link, not a directory or not owned by this user. Returns an open descriptor on it. */
function openOwnDir(dir: string, uid: number | undefined): number {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (!isNodeError(error, "EEXIST")) throw error;
  }
  if (lstatSync(dir).isSymbolicLink()) throw new Error("the snapshot directory is a link");
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) throw new Error("the snapshot directory is not the runner's");
    if ((info.mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Atomic and durable: temporary files left by an earlier crash are removed, then the new file is opened `O_EXCL | O_NOFOLLOW` (0600) beside the old one, written and synced, renamed over it, and the directory is synced.
 * A reader sees the old file or the new one, never a part. `beforeRename` is only for a test to stop the write at that point.
 */
export function writeJwksFile(dir: string, text: string, opts: { uid?: number; beforeRename?: () => void } = {}): void {
  const dirFd = openOwnDir(dir, opts.uid);
  try {
    for (const name of readdirSync(dir)) if (TEMP_NAME.test(name)) unlinkSync(path.join(dir, name));
    const temp = path.join(dir, `${JWKS_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
    const fd = openSync(temp, NOFOLLOW_CREATE, 0o600);
    try {
      try {
        writeSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      opts.beforeRename?.();
      renameSync(temp, path.join(dir, JWKS_FILE_NAME));
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // fx-swallow-ok: the temporary file is already gone; the original failure is what is rethrown
      }
      throw error;
    }
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

/** The file as it is on disk now, read without following a link and parsed as strictly as a fetched body, with the time it was written. Undefined when there is none or it does not check out. */
export function readJwksFile(dir: string): { keys: Jwk[]; mtimeMs: number } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path.join(dir, JWKS_FILE_NAME), constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > JWKS_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(info.size);
    readSync(fd, buffer, 0, info.size, 0);
    const keys = parseJwks(buffer);
    return keys === undefined ? undefined : { keys, mtimeMs: info.mtimeMs };
  } catch {
    // fx-swallow-ok: no file, a link, or any read failure all mean there is no usable snapshot on disk
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export type JwksFetch = () => Promise<{ kind: "bytes"; bytes: Buffer } | { kind: "refused" }>;

/** The fetch over the runner's own cloud origin: the same client, redirect and timeout rules as every signed call, but unsigned (the route is public). */
export function realJwksFetch(config: { origin: string; fetchFn: typeof fetch; bypass?: string | undefined }): JwksFetch {
  return async () => {
    try {
      const reply = await publicGetBytes({ origin: config.origin, path: JWKS_PATH, fetchFn: config.fetchFn, bypass: config.bypass }, JWKS_MAX_BYTES);
      return reply.status === 200 && reply.bytes !== undefined ? { kind: "bytes", bytes: reply.bytes } : { kind: "refused" };
    } catch {
      // fx-swallow-ok: a network failure is the same as a refusal here; the last good snapshot stays
      return { kind: "refused" };
    }
  };
}

export type KidRefresh = "known" | "refreshed" | "unknown" | "rate_limited" | "invalid";

export interface JwksSnapshot {
  /** Fetches and writes now (one at a time; callers that arrive meanwhile share it). True when a good snapshot was written. */
  refresh(): Promise<boolean>;
  /** Before a start: fetches when the snapshot is over an hour old or there is none. True when a valid snapshot exists afterwards, even if the fetch failed (the last good one is kept). */
  ensureFresh(): Promise<boolean>;
  /** When a call's token names a key id the snapshot lacks: one fetch, and at most one a minute for any ids. FA-15 calls it before it delivers the call. */
  refreshIfUnknownKid(kid: string): Promise<KidRefresh>;
}

export interface JwksSnapshotDeps {
  stateDir: string;
  fetchJwks: JwksFetch;
  now(): number;
  say(line: string): void;
  uid?: number | undefined;
  /** Only a test passes this: stops a write before the rename. */
  beforeRename?: () => void;
}

export function createJwksSnapshot(deps: JwksSnapshotDeps): JwksSnapshot {
  const dir = jwksDir(deps.stateDir);
  let kids = new Set<string>();
  let freshAt = Number.NEGATIVE_INFINITY;
  let loaded = false;
  let lastKidFetchAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<boolean> | undefined;
  /** What an earlier run left on disk counts, when it checks out: its write time is its age. */
  function load(): void {
    if (loaded) return;
    loaded = true;
    const found = readJwksFile(dir);
    if (found !== undefined) {
      kids = new Set(found.keys.map((k) => k.kid));
      freshAt = found.mtimeMs;
    }
  }
  const valid = (): boolean => (load(), kids.size > 0);

  function refresh(): Promise<boolean> {
    load();
    inflight ??= (async () => {
      const got = await deps.fetchJwks();
      const keys = got.kind === "bytes" ? parseJwks(got.bytes) : undefined;
      if (keys === undefined) {
        deps.say(`fx-runner: app backend JWKS not refreshed (${got.kind === "bytes" ? "the reply did not check out" : "the cloud did not answer it"}); the last good snapshot stays`);
        return false;
      }
      try {
        writeJwksFile(dir, serializeJwks(keys), { ...(deps.uid === undefined ? {} : { uid: deps.uid }), ...(deps.beforeRename === undefined ? {} : { beforeRename: deps.beforeRename }) });
      } catch {
        // fx-swallow-ok: logged in fixed words; the error's text could hold a path
        deps.say("fx-runner: app backend JWKS not written; the last good snapshot stays");
        return false;
      }
      kids = new Set(keys.map((k) => k.kid));
      freshAt = deps.now();
      return true;
    })().finally(() => void (inflight = undefined));
    return inflight;
  }

  return {
    refresh,
    async ensureFresh() {
      if (!valid() || deps.now() - freshAt > JWKS_STALE_AFTER_MS) await refresh();
      return valid();
    },
    async refreshIfUnknownKid(kid) {
      if (!JWKS_KID.test(kid)) return "invalid";
      if (valid() && kids.has(kid)) return "known";
      const at = deps.now();
      if (at - lastKidFetchAt < JWKS_UNKNOWN_KID_MIN_MS) return "rate_limited";
      lastKidFetchAt = at;
      await refresh();
      return kids.has(kid) ? "refreshed" : "unknown";
    },
  };
}

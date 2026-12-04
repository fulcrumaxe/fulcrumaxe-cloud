/**
 * The job-signing public keys this build trusts, one set per cloud address (D#6 R4a-2b, correction C26 section 2 item 1).
 *
 * They are committed here, in the build. Nothing read at run time (no file, environment variable or flag) can add or replace one:
 * `keyringFor` consults this constant and nothing else, and this module names no environment. Only public halves belong here
 * (an Ed25519 JWK with `kty`, `crv` and `x`); the matching private key lives only in the cloud worker's settings.
 *
 * The table is keyed by the SHA-256 (lowercase hex) of the address as `new URL(address).origin` writes it, never by the address
 * text, so that a private host name never appears in public code. An address with no entry has no keyring, and `fx-runner run`
 * refuses it before its first claim (`job_keyring_missing`). The production address (the Forge origin) has an entry since its key pair
 * was generated; only the public half is here. Add an address as `"<hash>": { "<key_id>": { kty: "OKP", crv: "Ed25519", x: "<43 characters>" } }`.
 */
import { createHash } from "node:crypto";
import type { JobKeyring } from "@fulcrumaxe/runner-protocol";

export type PinnedKeyrings = Readonly<Record<string, JobKeyring>>;

export const PINNED_JOB_KEYS: PinnedKeyrings = Object.freeze({
  // staging (private host; hash only)
  c99106f0f3e8720c0d2d5f275f8d341a21367d193ffbb416e7a73a9ebb00fe0f: Object.freeze({
    "staging-2026-10": Object.freeze({ kty: "OKP", crv: "Ed25519", x: "FJkPp3H78wE-VIwcXU1bOt7XZDswNqr13ogaq-8tzdo" } as const),
  }),
  // production (Forge origin; hash only)
  "9128e3ef0b4fb77615fef1b6f806d342ab3dc43b830da162db4598eb0ca35a6a": Object.freeze({
    "forge-2026-12": Object.freeze({ kty: "OKP", crv: "Ed25519", x: "oPnj4Mi1t9ujDDCpBC0MaaMeouXyTayPdutMBgjYg80" } as const),
  }),
});

/** The table key for an address: the SHA-256 of its normalised origin, or undefined when it is not an address. */
export function originHash(address: string): string | undefined {
  let origin: string;
  try {
    origin = new URL(address).origin;
  } catch {
    // fx-swallow-ok: a string that is not an address has no keyring
    return undefined;
  }
  return createHash("sha256").update(origin, "utf8").digest("hex");
}

/** The pinned GitHub proxy of each cloud address (D#6 R5a-3, C27 section 4.2): the SHA-256 of the cloud origin maps to the SHA-256 of the proxy origin. */
export type PinnedGitProxies = Readonly<Record<string, string>>;

/**
 * Same pattern as `PINNED_JOB_KEYS`: hashes of `new URL(address).origin`, never the host text (a private host name must not appear in public code).
 * An address with no entry has no proxy, so a cloud-verified job there ends `git_proxy_unpinned` before any git call. The production address has
 * no entry until its proxy and ticket keys exist (D#6 R6-W). The staging entry (D#6 R5b-1, C38) is a hash pair and nothing else.
 */
export const PINNED_GIT_PROXIES: PinnedGitProxies = Object.freeze({
  // staging cloud origin (the hash that keys the staging job key above) -> staging GitHub proxy origin (private hosts; hashes only)
  c99106f0f3e8720c0d2d5f275f8d341a21367d193ffbb416e7a73a9ebb00fe0f: "716e6a8da9466577d9c61b05fc22d60a52ec8508e7e9ed84bf66c0c948ea2fc2",
});

/** The pinned proxy origin hash for a cloud address, or undefined. */
export function gitProxyHashFor(cloudAddress: string, table: PinnedGitProxies = PINNED_GIT_PROXIES): string | undefined {
  const hash = originHash(cloudAddress);
  return hash !== undefined && Object.hasOwn(table, hash) ? table[hash] : undefined;
}

/** True only when `proxyOrigin` is an `https:` origin whose hash is the one pinned for `cloudAddress`. */
export function gitProxyPinned(cloudAddress: string, proxyOrigin: string, table: PinnedGitProxies = PINNED_GIT_PROXIES): boolean {
  const pinned = gitProxyHashFor(cloudAddress, table);
  if (pinned === undefined) return false;
  let url: URL;
  try {
    url = new URL(proxyOrigin);
  } catch {
    // fx-swallow-ok: not an address, so not the pinned proxy
    return false;
  }
  return url.protocol === "https:" && url.origin === proxyOrigin && originHash(proxyOrigin) === pinned;
}

/** The pinned keys for `address`, or undefined when this build pins none. */
export function keyringFor(address: string, table: PinnedKeyrings = PINNED_JOB_KEYS): JobKeyring | undefined {
  const hash = originHash(address);
  const entry = hash !== undefined && Object.hasOwn(table, hash) ? table[hash] : undefined;
  return entry !== undefined && Object.keys(entry).length > 0 ? entry : undefined;
}

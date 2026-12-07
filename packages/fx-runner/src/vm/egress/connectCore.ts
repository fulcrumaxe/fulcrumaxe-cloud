import dns from "node:dns";
import net from "node:net";
import { assertPlainHost } from "../../sandbox/sandboxSettings.js";
import { hostAddresses, isBlockedDestination } from "./address.js";
import type { HostMode } from "./policy.js";

/**
 * The decision core of every CONNECT the runner's egress proxies judge, factored out of `proxy.ts` so the microVM proxy and the per-install service
 * proxy run ONE sequence: authority well formed, port 443, no address literal, a plain DNS name, a host in the caller's policy (no lookup has happened
 * yet), one lookup, every resolved address public and none this host's own. The caller then connects to a VALIDATED ADDRESS (`reachValidated`), never
 * back to the name. The microVM proxy passes none of the options below and so behaves exactly as it did before this file existed.
 */
export const CONNECT_TIMEOUT_MS = 10_000;
const LOOKUP_TIMEOUT_MS = 5_000;

export type Refusal = "bad_authority" | "port_refused" | "address_literal" | "bad_host" | "not_allowed" | "interception_required" | "dns_failed" | "blocked_address" | "connect_failed";
export type Lookup = (host: string, options: { all: true; verbatim: true }) => Promise<Array<{ address: string; family: number }>>;

export interface Authority {
  host: string;
  port: number;
}

/** Options only the service proxy sets. */
export interface CoreOptions {
  /** Look up `<host>.` (the absolute name), so the resolver's search list can never turn a declared name into another one. */
  absolute?: boolean;
  /** Addresses refused on top of the shared blocked ranges (lowercase literals). */
  extraBlocked?: ReadonlySet<string>;
}

export function parseAuthority(url: string | undefined): Authority | undefined {
  const m = (url ?? "").match(/^([^:/@\s[\]]{1,253}):(\d{1,5})$/);
  return m ? { host: m[1]!.toLowerCase(), port: Number(m[2]) } : undefined;
}

export function plainHost(host: string): boolean {
  try {
    assertPlainHost(host);
    return true;
  } catch {
    // fx-swallow-ok: a name that is not a plain DNS name is answered with a fixed refusal
    return false;
  }
}

export const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

export const defaultLookup: Lookup = (host, options) => dns.promises.lookup(host, options);

/** One lookup through the proxy, every resolved address public and none this host's own. Shared by the tunnel and the reverse endpoint, so both refuse the same addresses. */
export async function resolvePublic(host: string, lookup: Lookup, own: () => Set<string>, options: CoreOptions = {}): Promise<{ refusal: Refusal } | { addresses: string[] }> {
  let found: Array<{ address: string; family: number }>;
  try {
    found = await withTimeout(lookup(options.absolute === true ? `${host}.` : host, { all: true, verbatim: true }), LOOKUP_TIMEOUT_MS);
  } catch {
    // fx-swallow-ok: a failed lookup is answered with a fixed refusal; the resolver's text is not passed on
    return { refusal: "dns_failed" };
  }
  if (!Array.isArray(found) || found.length === 0) return { refusal: "dns_failed" };
  const mine = own();
  const addresses = found.map((f) => String(f.address).toLowerCase());
  if (addresses.some((a) => isBlockedDestination(a) || mine.has(a) || options.extraBlocked?.has(a) === true)) return { refusal: "blocked_address" };
  return { addresses };
}

/** The check order of one CONNECT. The first failure is the answer; a policy miss happens before any lookup. */
export async function decideConnect(
  authority: Authority | undefined,
  hosts: ReadonlyMap<string, HostMode>,
  lookup: Lookup,
  own: () => Set<string> = hostAddresses,
  options: CoreOptions = {},
): Promise<{ refusal: Refusal } | { addresses: string[] }> {
  if (!authority) return { refusal: "bad_authority" };
  if (authority.port !== 443) return { refusal: "port_refused" };
  if (net.isIP(authority.host) !== 0) return { refusal: "address_literal" };
  if (!plainHost(authority.host)) return { refusal: "bad_host" };
  const mode = hosts.get(authority.host);
  if (mode === undefined) return { refusal: "not_allowed" };
  if (mode !== "direct") return { refusal: "interception_required" };
  return resolvePublic(authority.host, lookup, own, options);
}

/** Opens the upstream leg to the first validated address that answers, port 443. */
export async function reachValidated(addresses: string[], open: (address: string, port: number) => net.Socket): Promise<net.Socket | undefined> {
  for (const address of addresses) {
    const upstream = open(address, 443);
    try {
      await withTimeout(new Promise<void>((resolve, reject) => void upstream.once("connect", resolve).once("error", reject)), CONNECT_TIMEOUT_MS);
      return upstream;
    } catch {
      // fx-swallow-ok: try the next validated address; all failing is a fixed refusal
      upstream.destroy();
    }
  }
  return undefined;
}

import { KIT_URL, NODE_PIN, OWNER_CODE_SHA256, TAILSCALE_AUTH_KEY } from "@fx/runner-cloud";
import { deployProfile } from "@fx/features/src/surfaces.js";
import { ApiError } from "../errors.js";
import type { TunnelConfig } from "./tunnel.js";

/**
 * D#6: in the machines profile a server is made with Workspaces on it instead of a runner. This module holds what that create needs from the deployment and refuses it when something is missing.
 * The full product never reaches any of it.
 */

/** The one address the kit is fetched from, and the SHA-256 the file must have. Both empty on a deployment until someone sets them. */
export const WORKSPACES_KIT_URL_ENV = "FX_WORKSPACES_KIT_URL";
export const WORKSPACES_KIT_SHA256_ENV = "FX_WORKSPACES_KIT_SHA256";

/** What setup needs at least, whatever the number of people. */
export const WORKSPACES_MIN_MEMORY_GB = 5;
export const WORKSPACES_MAX_PEOPLE = 100;
/** Setup installs a database and a container system and builds the kit: longer than a runner's 35 minutes. Past this a server that has not said it is ready reads as failed. */
export const WORKSPACES_TIMEOUT_SECONDS = 60 * 60;

export const WORKSPACES_NOT_SET_MESSAGE = "New servers can't be made here yet: the Workspaces download isn't set up.";

/** What the quote says ahead of the price for a Workspaces server. */
export const WORKSPACES_NOTICE = "This server is in your own Hetzner account. Hetzner bills you for it until you delete it.";

export interface WorkspacesSource {
  kit: { url: string; sha256: string };
  node: { version: string; sha256: string };
}

/** What a server is built from, or null while any part of it is unset or not in its form. */
export function workspacesSource(env: Record<string, string | undefined> = process.env): WorkspacesSource | null {
  const url = env[WORKSPACES_KIT_URL_ENV]?.trim() ?? "";
  const sha256 = env[WORKSPACES_KIT_SHA256_ENV]?.trim().toLowerCase() ?? "";
  if (!KIT_URL.test(url) || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (NODE_PIN.version === "" || !/^[0-9a-f]{64}$/.test(NODE_PIN.sha256)) return null;
  return { kit: { url, sha256 }, node: { ...NODE_PIN } };
}

export const getsWorkspaces = (): boolean => deployProfile() === "machines";

/** Our Cloudflare account, for public addresses. All three or nothing: while any is unset or not in its form, no public address is made. */
export const TUNNEL_DOMAIN_ENV = "FX_TUNNEL_DOMAIN";
export const TUNNEL_ACCOUNT_ID_ENV = "FX_TUNNEL_ACCOUNT_ID";
export const TUNNEL_API_TOKEN_ENV = "FX_TUNNEL_API_TOKEN";
/**
 * How many advanced certificates the zone may hold before no new public address is offered, one per public server. The default is set by DNS records, which run out first: a free zone made since
 * September 2024 holds 200 records and each server takes three. Raise it only for a zone whose plan holds more records and whose certificate quota allows it.
 */
export const TUNNEL_CERT_LIMIT_ENV = "FX_TUNNEL_CERT_LIMIT";
export const DEFAULT_CERT_LIMIT = 60;
export const PUBLIC_ADDRESS_FULL_MESSAGE = "No more public addresses are available here right now. Choose Private only.";
/** How many servers with a public address one account may hold, and how many it may ask for in a day: each takes a certificate from the one zone everybody shares. */
export const TUNNEL_PER_ACCOUNT_ENV = "FX_TUNNEL_SERVERS_PER_ACCOUNT";
export const TUNNEL_PER_DAY_ENV = "FX_TUNNEL_CREATES_PER_DAY";
/** How many certificate orders one account's servers may send in a day, taken or refused. A new server's first order is one of them. */
export const TUNNEL_ORDERS_PER_DAY_ENV = "FX_TUNNEL_ORDERS_PER_DAY";
export function publicAddressLimits(env: Record<string, string | undefined> = process.env): { live: number; perDay: number; orders: number } {
  const read = (name: string, fallback: number): number => {
    const n = Number(env[name]?.trim() || fallback);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
  };
  return { live: read(TUNNEL_PER_ACCOUNT_ENV, 3), perDay: read(TUNNEL_PER_DAY_ENV, 5), orders: read(TUNNEL_ORDERS_PER_DAY_ENV, 10) };
}
export const publicAddressAccountFull = (limit: number): string => `This account already has ${limit} or more servers with a public address. Delete one first, or choose Private only.`;
export const publicAddressDailyLimit = (limit: number): string => `This account has asked for ${limit} or more public addresses in the last day. Try again tomorrow, or choose Private only.`;
/** How long a server with a public address waits for its certificate before it is given up. */
export const ADDRESS_WAIT_SECONDS = 72 * 60 * 60;
/** "Try again" asks for a new certificate at most this often. */
export const ADDRESS_RETRY_MINUTES = 30;
/** After a refused certificate order the next ask waits this long, twice as long after each further refusal, up to the most. */
export const ADDRESS_REFUSED_WAIT_MINUTES = 5;
export const ADDRESS_REFUSED_WAIT_MAX_MINUTES = 240;
export const addressRefusedWaitMinutes = (refusals: number): number => Math.min(ADDRESS_REFUSED_WAIT_MINUTES * 2 ** Math.max(0, refusals - 1), ADDRESS_REFUSED_WAIT_MAX_MINUTES);

export const TUNNEL_NOT_SET_MESSAGE ="A public address isn't set up here yet. Choose Private only.";

const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Customers' servers live under the tunnel domain and can set cookies for it, so it is never our own site's: not its host, a parent or a child, nor anything else under the same last two labels.
 * (New names only: removing a server's names never depends on this.)
 */
export function sharesOurSite(domain: string, env: Record<string, string | undefined> = process.env): boolean {
  const lastTwo = (h: string) => h.split(".").slice(-2).join(".");
  const ours = [env.FX_APP_ORIGIN, env.APP_ORIGIN]
    .map((origin) => (URL.canParse(origin?.trim() ?? "") ? new URL(origin!.trim()).hostname.toLowerCase().replace(/\.$/, "") : ""))
    .filter((host) => host !== "");
  // Where we don't know our own site, we can't tell: refused.
  return ours.length === 0 || ours.some((host) => lastTwo(host) === lastTwo(domain));
}

export function tunnelSettings(env: Record<string, string | undefined> = process.env): TunnelConfig | null {
  const domain = env[TUNNEL_DOMAIN_ENV]?.trim().toLowerCase() ?? "";
  const accountId = env[TUNNEL_ACCOUNT_ID_ENV]?.trim() ?? "";
  const apiToken = env[TUNNEL_API_TOKEN_ENV]?.trim() ?? "";
  if (domain.length > 180 || !DOMAIN.test(domain) || !/^[0-9a-f]{32}$/.test(accountId) || !/^[A-Za-z0-9_-]{20,200}$/.test(apiToken)) return null;
  const limit = Number(env[TUNNEL_CERT_LIMIT_ENV]?.trim() || DEFAULT_CERT_LIMIT);
  return { domain, accountId, apiToken, certificateLimit: Number.isInteger(limit) && limit >= 0 ? limit : DEFAULT_CERT_LIMIT };
}

/**
 * The off switch for public addresses: the SHA-256s of the kit files that ask for a second sign-in step. A public address is made only when the configured kit is one of them. Empty, so it is off:
 * no kit does yet. Adding one is a code change that is reviewed with that kit.
 */
export const PUBLIC_ADDRESS_KITS: string[] = [];
export const PUBLIC_ADDRESS_NOT_YET_MESSAGE = "A public address isn't available yet: it waits for a second sign-in step. Choose Private only.";

/** Why no public address can be made now, or null when one can. */
export function publicAddressRefusal(env: Record<string, string | undefined> = process.env): { code: "public_address_not_yet" | "tunnel_not_set"; message: string } | null {
  const kit = env[WORKSPACES_KIT_SHA256_ENV]?.trim().toLowerCase() ?? "";
  if (!PUBLIC_ADDRESS_KITS.includes(kit)) return { code: "public_address_not_yet", message: PUBLIC_ADDRESS_NOT_YET_MESSAGE };
  const tunnel = tunnelSettings(env);
  return tunnel === null || sharesOurSite(tunnel.domain, env) ? { code: "tunnel_not_set", message: TUNNEL_NOT_SET_MESSAGE } : null;
}

export type NetworkKind = "tunnel" | "tailscale";

/** What the person gives for a Workspaces server. The key is used once, for the server's first start, and kept nowhere by us. */
export interface WorkspacesInput {
  /** `tailscale` is "private only". */
  network: NetworkKind;
  /** For `tailscale` only. */
  tailscaleAuthKey?: string;
  ownerCodeSha256: string;
  people: number;
}

/**
 * The one place a create asks whether this account may have a server. There is no payment yet (D#6 M4 adds it here), so everyone signed in may. Nothing else refuses an unpaid,
 * paused or cancelled account in the machines profile.
 */
export async function requireEntitledToServer(_principal: { accountId: string; userId: string }): Promise<void> {
  return undefined;
}

/** The source to build from, or the refusal. A wrong value is named by what it is, never echoed. */
export function requireWorkspacesCreate(input: WorkspacesInput | undefined): { input: WorkspacesInput; source: WorkspacesSource } {
  const source = workspacesSource();
  if (source === null) throw new ApiError(409, "workspaces_not_set", WORKSPACES_NOT_SET_MESSAGE);
  if (input === undefined) throw new ApiError(422, "workspaces_details_needed", "Give the number of people and a first sign-in code.");
  if (input.network === "tunnel") {
    const no = publicAddressRefusal();
    if (no !== null) throw new ApiError(409, no.code, no.message);
  } else if (!TAILSCALE_AUTH_KEY.test(input.tailscaleAuthKey ?? "")) throw new ApiError(422, "tailscale_key_invalid", "That isn't a Tailscale auth key. It starts with tskey-auth-.");
  if (!OWNER_CODE_SHA256.test(input.ownerCodeSha256)) throw new ApiError(422, "owner_code_invalid", "The first sign-in code wasn't made. Reload the page and try again.");
  return { input, source };
}

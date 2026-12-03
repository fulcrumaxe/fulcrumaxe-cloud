/**
 * The only way the updater reaches the network (D#6 R6-2a, correction C38 section 2).
 *
 * It replaces tuf-js's default fetcher for three reasons:
 * - It requests nothing outside the two base URLs the build names, and only over `https:`.
 * - GitHub serves a release asset through a redirect to another origin. Each hop is followed by hand, up to a small limit, and a hop
 *   that is not `https:` is refused before any connection is made. (`fetch` would follow a hop to `http:` without asking.)
 * - A redirect hop may only go to a name that resolves to public addresses. An IP literal, or a name that resolves to a private, loopback, link-local or unique-local address, is refused
 *   before any connection is made, and the connection is then made to the addresses that were checked (so a second, different DNS answer cannot redirect it).
 * - Certificate checking is Node's own; the optional `ca` exists for tests that run a local HTTPS server, and production never sets it.
 *
 * A refusal here is remembered in `lastRefusal`, because tuf-js wraps some download errors into a text-only error on its way out.
 */
import type { IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { defaultLookup, resolveChecked, type HostLookup } from "@fx/net-guard";
import { BaseFetcher } from "tuf-js";
import { DownloadHTTPError } from "tuf-js/dist/error.js";

export type FetchRefusalCode = "url_not_allowed" | "redirect_refused" | "download_failed";

export class FetchRefusal extends Error {
  constructor(
    readonly code: FetchRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

export const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const IDLE_TIMEOUT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 20 * 60_000;
/** The longest one request may take. The updater's lock goes stale only after this plus a margin without a heartbeat. */
export const MAX_FETCH_MS = TOTAL_TIMEOUT_MS;

export interface PinnedFetcherOptions {
  /** The base URLs a request may start under. Each must be an `https:` URL without credentials. */
  allowedBases: readonly string[];
  /** Trust anchors for TLS. Tests only: it adds a local certificate. Production leaves it out and uses the system's. */
  ca?: string | Buffer | undefined;
  maxRedirects?: number | undefined;
  userAgent?: string | undefined;
  /** How redirect hosts are resolved. Tests inject a stub so no test makes a DNS query; production uses the system resolver. */
  resolveHost?: HostLookup | undefined;
  /** Tests only: let a redirect go to a local server. Production never sets it. */
  allowNonPublicRedirects?: boolean | undefined;
}

/** A `lookup` for `https.get` that answers with the given addresses whatever the name. Node 20+ asks with `{ all: true }` (an array answer); older call shapes get the first address. */
export function pinnedLookup(addresses: readonly string[]): NonNullable<https.RequestOptions["lookup"]> {
  const list = addresses.map((address) => ({ address, family: net.isIP(address) }));
  return ((_host: string, options: { all?: boolean }, callback: (error: Error | null, address: unknown, family?: number) => void) => {
    if (options.all === true) callback(null, list);
    else callback(null, list[0]!.address, list[0]!.family);
  }) as unknown as NonNullable<https.RequestOptions["lookup"]>;
}

/**
 * The addresses a redirect hop may be sent to: refuses an IP literal and any name that does not resolve, or resolves even in part, to a non-public address.
 * The refusal text names no address.
 */
export async function checkRedirectTarget(url: URL, lookup: HostLookup = defaultLookup): Promise<string[]> {
  const bare = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (net.isIP(bare) !== 0) throw new FetchRefusal("redirect_refused", "a redirect to an IP address");
  try {
    return await resolveChecked(url.hostname, lookup);
  } catch {
    // fx-swallow-ok: the resolver's text names the host; the refusal says only that the hop is not a public host
    throw new FetchRefusal("redirect_refused", "a redirect to a host that is not on the public internet");
  }
}

function parseBase(base: string): URL {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    // fx-swallow-ok: a base that is not an address is refused as the configuration error it is
    throw new FetchRefusal("url_not_allowed", "a base URL is not an address");
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new FetchRefusal("url_not_allowed", "a base URL must be a plain https URL");
  }
  return url;
}

export class PinnedFetcher extends BaseFetcher {
  /** The latest refusal made by this fetcher, if any. */
  lastRefusal: FetchRefusal | undefined;
  /** True once the server answered 404 for the timestamp metadata: no signed metadata has been published at this address at all. */
  timestampNotFound = false;
  /** The bytes of each metadata file downloaded through `downloadBytes`, by the role name its file name carries. */
  readonly metadataBytes = new Map<string, Buffer>();
  private readonly bases: URL[];
  private readonly ca: string | Buffer | undefined;
  private readonly maxRedirects: number;
  private readonly userAgent: string;
  private readonly resolveHost: HostLookup;
  private readonly allowNonPublicRedirects: boolean;

  constructor(options: PinnedFetcherOptions) {
    super();
    this.bases = options.allowedBases.map(parseBase);
    this.ca = options.ca;
    this.maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
    this.userAgent = options.userAgent ?? "fx-runner";
    this.resolveHost = options.resolveHost ?? defaultLookup;
    this.allowNonPublicRedirects = options.allowNonPublicRedirects === true;
  }

  override async downloadBytes(url: string, maxLength: number): Promise<Buffer> {
    const bytes = await super.downloadBytes(url, maxLength);
    const role = new URL(url).pathname.match(/(?:^|\/)(?:\d+\.)?(root|timestamp|snapshot|targets)\.json$/)?.[1];
    if (role !== undefined) this.metadataBytes.set(role, bytes);
    return bytes;
  }

  async fetch(url: string): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    this.lastRefusal = undefined;
    try {
      return await this.follow(url);
    } catch (error) {
      if (error instanceof FetchRefusal) this.lastRefusal = error;
      throw error;
    }
  }

  private allowed(url: URL): boolean {
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
    return this.bases.some((base) => {
      const prefix = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
      return url.origin === base.origin && url.pathname.startsWith(prefix);
    });
  }

  private async follow(start: string): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    let url: URL;
    try {
      url = new URL(start);
    } catch {
      // fx-swallow-ok: a request for something that is not an address is refused as outside the configured locations
      throw new FetchRefusal("url_not_allowed", "the address is outside the configured update locations");
    }
    if (!this.allowed(url)) throw new FetchRefusal("url_not_allowed", "the address is outside the configured update locations");
    const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
    let checked: string[] | undefined;
    for (let hop = 0; hop <= this.maxRedirects; hop++) {
      const response = await this.get(url, signal, checked);
      const status = response.statusCode ?? 0;
      if (!REDIRECT_STATUSES.has(status)) {
        if (status < 200 || status > 299) {
          response.resume();
          if (status === 404 && url.pathname.endsWith("/timestamp.json")) this.timestampNotFound = true;
          throw new DownloadHTTPError("Failed to download", status);
        }
        return Readable.toWeb(response) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>;
      }
      response.resume();
      const location = response.headers.location;
      if (location === undefined) throw new FetchRefusal("redirect_refused", "a redirect without a location");
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        // fx-swallow-ok: a location that is not an address is a refused redirect, reported as such
        throw new FetchRefusal("redirect_refused", "a redirect to something that is not an address");
      }
      if (next.protocol !== "https:") throw new FetchRefusal("redirect_refused", "a redirect to a non-https address");
      if (next.username !== "" || next.password !== "") throw new FetchRefusal("redirect_refused", "a redirect to an address with credentials");
      checked = this.allowNonPublicRedirects ? undefined : await checkRedirectTarget(next, this.resolveHost);
      url = next;
    }
    throw new FetchRefusal("redirect_refused", "too many redirects");
  }

  private get(url: URL, signal: AbortSignal, addresses?: readonly string[]): Promise<IncomingMessage> {
    // A redirect hop connects to the addresses that were just checked, not to whatever the name resolves to a moment later.
    const pinned: Partial<https.RequestOptions> = addresses === undefined ? {} : { lookup: pinnedLookup(addresses) };
    return new Promise((resolve, reject) => {
      const request = https.get(
        url,
        { agent: false, signal, timeout: IDLE_TIMEOUT_MS, headers: { "User-Agent": this.userAgent }, ...pinned, ...(this.ca === undefined ? {} : { ca: this.ca }) },
        resolve,
      );
      request.on("timeout", () => request.destroy(new FetchRefusal("download_failed", "the server stopped answering")));
      // fx-swallow-ok: the transport's error text may carry an address; the refusal names only that the request failed
      request.on("error", (error) => reject(error instanceof FetchRefusal ? error : new FetchRefusal("download_failed", "the request failed")));
    });
  }
}

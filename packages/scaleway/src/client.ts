import net from "node:net";
import { request as httpsRequest } from "node:https";
import { isBlockedAddress, resolveChecked, type HostLookup } from "@fx/net-guard";
import { fakeProviderAllowed } from "./fakeGate.js";
import * as P from "./parse.js";

/**
 * Scaleway client: Elastic Metal (`/baremetal/v1/zones/{zone}/...`) and the IAM SSH-key resource (`/iam/v1alpha1/ssh-keys`). Contract: Scaleway's generated Go SDK
 * (`scaleway-sdk-go`, api/baremetal/v1 and api/iam/v1alpha1). Auth is the header `X-Auth-Token: <secret key>`. Lists page with `page` / `page_size` and answer `total_count`.
 * UNVERIFIED until recorded live: the header name's exact casing handling, the error body shape (`{message, type}` is assumed), the 429 `Retry-After` header, the quota error's
 * `type`, and whether the `tags` query filter is exact-match (the client re-checks tags itself).
 *
 * The secret key lives only in this closure. It is never logged, never put in a thrown error (every message is fixed text, and scrubbed of the key besides), and the client logs nothing.
 * Scaleway's own error words are never passed on: an error body can echo a request.
 */
const HOST = "api.scaleway.com";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 20;
const PAGE_SIZE = 50;
const USER_DATA_MAX_BYTES = 32 * 1024;
export const CLIENT_VERSION = "0.1.0";
/** The tag that carries a create's idempotency key (`fx-create=<key>`). */
export const CREATE_TAG = "fx-create";

export type ScalewayCode = "unauthorized" | "forbidden" | "not_found" | "conflict" | "rate_limited" | "quota" | "out_of_stock" | "invalid_input" | "unavailable" | "outcome_unknown";
const TEXT: Record<ScalewayCode, string> = {
  unauthorized: "Scaleway did not accept the secret key.", forbidden: "The Scaleway key is not allowed to do that.", not_found: "Scaleway has no such item.", conflict: "Scaleway reports a conflict.",
  rate_limited: "Scaleway's request limit was reached.", quota: "The Scaleway quota for this server type is used up.", out_of_stock: "Scaleway has no stock of that server.",
  invalid_input: "Scaleway refused the request as invalid.", unavailable: "Scaleway could not do that.", outcome_unknown: "It is not known whether Scaleway made the server.",
};
export class ScalewayError extends Error {
  readonly name: string = "ScalewayError";
  constructor(
    readonly code: ScalewayCode,
    message: string,
    readonly extra: { status?: number; scalewayType?: string; retryAfter?: number; ambiguous?: boolean; reason?: string } = {},
  ) {
    super(message);
  }
  get status(): number | undefined { return this.extra.status; }
  /** Seconds to wait before the next request (set on `rate_limited`). */
  get retryAfter(): number | undefined { return this.extra.retryAfter; }
  /** True when the request may or may not have taken effect (a timeout, a dropped connection, a 5xx). */
  get ambiguous(): boolean { return this.extra.ambiguous === true; }
}
/** A create that may or may not have landed: its answer was lost and a look-up by the create tag found nothing (or could not look). Never resent: a second order could bill twice. */
export class ScalewayOutcomeUnknownError extends ScalewayError {
  readonly name = "ScalewayOutcomeUnknownError";
  constructor(extra: ScalewayError["extra"] = {}) { super("outcome_unknown", TEXT.outcome_unknown, { ...extra, ambiguous: true }); }
}

/** The offer is not billed hourly (a monthly offer carries a one-month commitment fee). Raised BEFORE any create is sent; the switch from hourly to monthly is one-way, so the client never orders one. */
export class NotHourlyOffer extends ScalewayError {
  readonly name = "NotHourlyOffer";
  constructor() { super("invalid_input", "That offer is not billed hourly, so it is never ordered.", { reason: "not_hourly" }); }
}

export interface ScalewayOptions {
  secretKey: string;
  version?: string;
  /** Per attempt. Default 15 s. */
  timeoutMs?: number;
  /** Retries after the first attempt, for network errors and 5xx on reads and deletes, and for 429. Default 2. */
  maxRetries?: number;
  /** The longest the client sleeps for a rate limit; a longer wait is thrown as `rate_limited`. Default 15 s. */
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Test only (refused unless NODE_ENV is exactly "test"): answers the DNS query so a local TLS fake can stand in; the certificate is still verified against `ca`. */
  testTarget?: { lookup: HostLookup; port: number; ca: string };
  /** An https URL whose path is the fake's root (`https://host/api/_fake/scaleway`). Refused unless FX_MACHINE_PROVIDER_FAKE=1 and FX_DEPLOY_KIND is staging. Real DNS, real TLS and the address guard still apply. */
  fakeBaseUrl?: string;
}
interface RawResponse { status: number; headers: Record<string, string>; json: unknown }
type Query = Record<string, string | number | readonly string[] | undefined>;

export interface CreateServerInput {
  offerId: string; projectId: string; name: string; description?: string; tags?: readonly string[];
  osId: string; hostname: string; sshKeyIds: readonly string[];
  /** Plain text (a `#cloud-config` document). Sent base64-encoded: the API's `user_data` is bytes. */
  userData?: string;
  /** The same key for the same intent: a repeat, or a retry after a lost answer, finds the server the first call made, by its `fx-create=<key>` tag. */
  idempotencyKey: string;
}
export const ZONE = /^[a-z]{2}-[a-z]{3}-[1-9]$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[A-Za-z0-9._-]{1,63}$/;

export function createScalewayClient(options: ScalewayOptions) {
  const secret = options.secretKey;
  const version = options.version ?? CLIENT_VERSION;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRetries = options.maxRetries ?? 2;
  const maxWaitMs = options.maxWaitMs ?? 15_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const test = options.testTarget;
  const scrub = (s: string): string => (secret ? s.split(secret).join("[redacted]") : s).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
  const fail = (code: ScalewayCode, message: string, extra: ScalewayError["extra"] = {}): ScalewayError => new ScalewayError(code, scrub(message), extra);
  if (typeof secret !== "string" || !/^[\x21-\x7e]{8,512}$/.test(secret)) throw new ScalewayError("unauthorized", "The Scaleway secret key is missing or malformed.");
  if (!/^[0-9A-Za-z.+-]{1,40}$/.test(version)) throw new ScalewayError("invalid_input", "The client version is malformed.");
  if (test && process.env.NODE_ENV !== "test") throw fail("unavailable", "The test target is refused outside tests.");
  let target = { host: HOST, port: 443, prefix: "" };
  if (options.fakeBaseUrl !== undefined) {
    let u: URL | undefined;
    try { u = new URL(options.fakeBaseUrl); } catch { /* fx-swallow-ok: an unparsable address is refused just below with a fixed message */ u = undefined; }
    if (!fakeProviderAllowed(process.env) || !u || u.protocol !== "https:" || u.username || u.password) throw fail("unavailable", "The fake provider address is refused.");
    target = { host: u.hostname, port: Number(u.port || 443), prefix: u.pathname.replace(/\/+$/, "") };
  }

  async function once(method: string, path: string, body: string | undefined): Promise<RawResponse> {
    let address: string | undefined;
    try {
      address = test ? (await test.lookup(HOST, { all: true, verbatim: true }))[0]?.address : (await resolveChecked(target.host))[0];
    } catch {
      // fx-swallow-ok: reduced to a fixed message; the resolver's text names the host only
      throw fail("unavailable", "Scaleway could not be resolved.", { ambiguous: false });
    }
    if (!address || (!test && isBlockedAddress(address))) throw fail("unavailable", "Scaleway resolved to a blocked address.");
    const pinned = address;
    return new Promise<RawResponse>((resolve, reject) => {
      let settled = false;
      const done = (f: () => void): void => { if (!settled) { settled = true; clearTimeout(deadline); f(); } };
      const deadline = setTimeout(() => { req.destroy(); done(() => reject(fail("unavailable", "Scaleway did not answer in time.", { ambiguous: true, reason: "timeout" }))); }, timeoutMs);
      const req = httpsRequest(
        {
          hostname: target.host, port: test ? test.port : target.port, path: target.prefix + path, method, timeout: timeoutMs,
          headers: { "X-Auth-Token": secret, "User-Agent": `fulcrumaxe-cloud/${version}`, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body).toString() }) },
          ...(test ? { ca: test.ca } : {}),
          lookup: ((_h: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
            const family = net.isIPv6(pinned) ? 6 : 4;
            if (opts?.all) cb(null, [{ address: pinned, family }]);
            else cb(null, pinned, family);
          }) as never,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_RESPONSE_BYTES) { res.destroy(); done(() => reject(fail("unavailable", "Scaleway's answer was too large.", { ambiguous: true }))); } else chunks.push(c);
          });
          res.on("error", () => done(() => reject(fail("unavailable", "The connection to Scaleway dropped.", { ambiguous: true }))));
          res.on("end", () =>
            done(() => {
              const headers: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v;
              const text = Buffer.concat(chunks).toString("utf8");
              let json: unknown;
              if (text !== "") {
                try { json = JSON.parse(text); } catch {
                  // fx-swallow-ok: an unreadable body is `unavailable`; the raw body is never kept
                  json = undefined;
                }
              }
              resolve({ status: res.statusCode ?? 0, headers, json });
            }),
          );
        },
      );
      req.on("timeout", () => { req.destroy(); done(() => reject(fail("unavailable", "Scaleway did not answer in time.", { ambiguous: true, reason: "timeout" }))); });
      req.on("error", (e: NodeJS.ErrnoException) => done(() => reject(fail("unavailable", "Could not reach Scaleway securely.", { ambiguous: true, ...(typeof e.code === "string" && /^[A-Z0-9_]{1,60}$/.test(e.code) ? { reason: e.code } : {}) }))));
      req.end(body);
    });
  }

  /** Scaleway's `type` names the refusal (`quota_exceeded`, `out_of_stock`, ...); the status picks the code when the type is not one we know. Only a fixed word list is kept, never Scaleway's text. */
  function asError(r: RawResponse): ScalewayError {
    const type = (r.json as { type?: unknown } | undefined)?.type;
    const t = typeof type === "string" && /^[a-z_]{1,60}$/.test(type) ? type : undefined;
    const extra = { status: r.status, ...(t === undefined ? {} : { scalewayType: t }), ambiguous: r.status >= 500 };
    if (r.status === 429) {
      const ra = Number(r.headers["retry-after"]);
      return fail("rate_limited", TEXT.rate_limited, { status: 429, retryAfter: Number.isFinite(ra) && ra >= 0 ? Math.ceil(ra) : 1 });
    }
    const code: ScalewayCode = t === "quota_exceeded" ? "quota" : t === "out_of_stock" ? "out_of_stock"
      : r.status === 401 ? "unauthorized" : r.status === 403 ? "forbidden" : r.status === 404 ? "not_found" : r.status === 409 || r.status === 412 ? "conflict" : r.status === 400 || r.status === 422 ? "invalid_input" : "unavailable";
    return fail(code, TEXT[code], extra);
  }

  /** One logical request. `safe` means it may be repeated after an ambiguous failure (a read or a delete); a 429 is always repeated, because a refused request did nothing. */
  async function send(method: string, path: string, query: Query | undefined, payload: unknown, safe: boolean): Promise<RawResponse> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) for (const x of v === undefined ? [] : Array.isArray(v) ? v : [String(v)]) qs.append(k, x);
    const full = qs.size ? `${path}?${qs}` : path;
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    for (let attempt = 0; ; attempt++) {
      let err: ScalewayError;
      try {
        const r = await once(method, full, body);
        if (r.status >= 200 && r.status < 300) {
          if (r.status !== 204 && !(r.headers["content-type"] ?? "").startsWith("application/json")) throw fail("unavailable", "Scaleway answered in an unexpected format.", { status: r.status, ambiguous: true, reason: "unreadable_answer" });
          return r;
        }
        err = asError(r);
      } catch (e) {
        if (!(e instanceof ScalewayError)) throw e;
        err = e;
      }
      const wait = err.code === "rate_limited" ? (err.retryAfter ?? 1) * 1000 : 250 * 2 ** attempt;
      const retry = attempt < maxRetries && (err.code === "rate_limited" ? wait <= maxWaitMs : safe && err.ambiguous);
      if (!retry) throw err;
      await sleep(wait);
    }
  }
  const parsed = <T>(r: RawResponse, f: (v: unknown) => T): T => {
    try { return f(r.json); } catch (e) {
      if (e instanceof P.ShapeError) throw fail("unavailable", `Scaleway answered in a shape we do not understand (${e.message}).`, { status: r.status, ambiguous: true, reason: "unreadable_answer" });
      throw e;
    }
  };
  const id = (v: string, what: string): string => (UUID.test(v) ? v : (() => { throw fail("invalid_input", `${what} is not a valid id.`); })());
  const zonal = (zone: string, rest: string): string => (ZONE.test(zone) ? `/baremetal/v1/zones/${zone}${rest}` : (() => { throw fail("invalid_input", "The zone is not valid."); })());
  const listAll = async <T>(path: string, key: string, f: (x: unknown, at: string) => T, query: Query = {}): Promise<T[]> => {
    const out: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = parsed(await send("GET", path, { ...query, page, page_size: PAGE_SIZE }, undefined, true), (v) => P.parsePage(v, key, f));
      out.push(...r.items);
      if (r.items.length === 0 || out.length >= r.total) return out;
    }
    throw fail("unavailable", "Scaleway's list was longer than we read.");
  };
  const gone = async (call: () => Promise<unknown>): Promise<boolean> => {
    try { await call(); return true; } catch (e) {
      if (e instanceof ScalewayError && e.code === "not_found") return false;
      throw e;
    }
  };

  const api = {
    /** The cheapest authenticated read in one zone (the first offer): `unauthorized` or `forbidden` means the key or its project access was refused. */
    verifyKey: async (zone: string): Promise<void> => void (await send("GET", zonal(zone, "/offers"), { subscription_period: "hourly", page: 1, page_size: 1 }, undefined, true)),
    listOffers: async (zone: string, f: { subscriptionPeriod?: "hourly" | "monthly" } = {}) => listAll(zonal(zone, "/offers"), "offers", P.parseOffer, f.subscriptionPeriod ? { subscription_period: f.subscriptionPeriod } : {}),
    getOffer: async (zone: string, offerId: string) => parsed(await send("GET", zonal(zone, `/offers/${id(offerId, "The offer")}`), undefined, undefined, true), P.parseOffer),
    listOs: async (zone: string, offerId?: string) => listAll(zonal(zone, "/os"), "os", P.parseOs, offerId ? { offer_id: id(offerId, "The offer") } : {}),
    listServers: async (zone: string, f: { projectId?: string; tags?: readonly string[]; name?: string } = {}) =>
      listAll(zonal(zone, "/servers"), "servers", P.parseServer, { ...(f.projectId ? { project_id: id(f.projectId, "The project") } : {}), ...(f.tags?.length ? { tags: f.tags } : {}), ...(f.name ? { name: f.name } : {}) }),
    getServer: async (zone: string, serverId: string) => parsed(await send("GET", zonal(zone, `/servers/${id(serverId, "The server")}`), undefined, undefined, true), P.parseServer),
    /** True when a server was there to delete; false when it was already gone. A protected server is refused with `conflict`. */
    deleteServer: async (zone: string, serverId: string) => gone(() => send("DELETE", zonal(zone, `/servers/${id(serverId, "The server")}`), undefined, undefined, true)),
    /**
     * `stop` keeps the machine allocated (and billed). Not retried after an ambiguous ending. The action is checked at RUN time against a closed list and each maps to one literal path:
     * a type is gone by the time a value arrives from a request body, and `/servers/{id}/<anything>` would reach endpoints (a billing-period migration) that this client must never call.
     */
    powerServer: async (zone: string, serverId: string, action: "start" | "stop" | "reboot") => {
      const path = action === "start" ? "/start" : action === "stop" ? "/stop" : action === "reboot" ? "/reboot" : undefined;
      if (path === undefined) throw fail("invalid_input", "That power action is not allowed.");
      return parsed(await send("POST", zonal(zone, `/servers/${id(serverId, "The server")}${path}`), undefined, action === "stop" ? {} : { boot_type: "normal" }, false), P.parseServer);
    },
    createSshKey: async (i: { name: string; publicKey: string; projectId: string }) =>
      parsed(await send("POST", "/iam/v1alpha1/ssh-keys", undefined, { name: i.name, public_key: i.publicKey, project_id: id(i.projectId, "The project") }, false), P.parseSshKey),
    listSshKeys: async (f: { projectId?: string; name?: string } = {}) => listAll("/iam/v1alpha1/ssh-keys", "ssh_keys", P.parseSshKey, { ...(f.projectId ? { project_id: id(f.projectId, "The project") } : {}), ...(f.name ? { name: f.name } : {}) }),
    deleteSshKey: async (keyId: string) => gone(() => send("DELETE", `/iam/v1alpha1/ssh-keys/${id(keyId, "The key")}`, undefined, undefined, true)),

    /**
     * Orders a server. Idempotent by the `fx-create=<key>` tag: a repeat finds the server the first call made and returns it with `reused: true`. A tag is not an identity, so a server is adopted
     * only when it is exactly the one this call would have made (same name, offer, zone and tags), else `conflict` (`reason: create_key_mismatch`; two matches: `create_key_ambiguous`).
     * A lost answer is never answered by sending again (a second order bills a second server): the look-up decides, and a miss is `ScalewayOutcomeUnknownError`.
     */
    async createServer(zone: string, i: CreateServerInput): Promise<{ server: P.Server; reused: boolean }> {
      if (!KEY.test(i.idempotencyKey)) throw fail("invalid_input", "The idempotency key must be 1 to 63 letters, digits, dots, dashes or underscores.");
      if (i.userData !== undefined && Buffer.byteLength(i.userData) > USER_DATA_MAX_BYTES) throw fail("invalid_input", "user_data is larger than 32 KiB.");
      // Every id is checked before anything is sent, reads included.
      const ids = { offer: id(i.offerId, "The offer"), project: id(i.projectId, "The project"), os: id(i.osId, "The OS"), keys: i.sshKeyIds.map((k) => id(k, "The SSH key")) };
      const keyTag = `${CREATE_TAG}=${i.idempotencyKey}`;
      const tags = [...(i.tags ?? []).filter((t) => !t.startsWith(`${CREATE_TAG}=`)), keyTag];
      const find = async (): Promise<P.Server | undefined> => {
        const found = (await api.listServers(zone, { projectId: i.projectId, tags: [keyTag] })).filter((s) => s.tags.includes(keyTag));
        if (found.length > 1) throw fail("conflict", "More than one server carries this create key.", { reason: "create_key_ambiguous" });
        const s = found[0];
        if (!s) return undefined;
        if (s.name !== i.name || s.offerId !== i.offerId || s.zone !== zone || !tags.every((t) => s.tags.includes(t))) throw fail("conflict", "A server with this create key differs from the one requested.", { reason: "create_key_mismatch" });
        return s;
      };
      const first = await find();
      if (first) return { server: first, reused: true };
      // The hard guard against a monthly order: the offer is re-read right before the POST (never trusted from a catalogue read made earlier) and anything but hourly is refused unsent.
      const live = await api.getOffer(zone, i.offerId);
      if (live.subscriptionPeriod !== "hourly") throw new NotHourlyOffer();
      const body = {
        offer_id: ids.offer, project_id: ids.project, name: i.name, ...(i.description === undefined ? {} : { description: i.description }), tags, protected: false,
        install: { os_id: ids.os, hostname: i.hostname, ssh_key_ids: ids.keys },
        ...(i.userData === undefined ? {} : { user_data: Buffer.from(i.userData, "utf8").toString("base64") }),
      };
      try {
        return { server: parsed(await send("POST", zonal(zone, "/servers"), undefined, body, false), P.parseServer), reused: false };
      } catch (e) {
        if (!(e instanceof ScalewayError) || !e.ambiguous) throw e;
        let found: P.Server | undefined;
        try { found = await find(); } catch { /* fx-swallow-ok: the look-up for a possibly-landed order failed too; reported as the outcome-unknown error below */ throw new ScalewayOutcomeUnknownError({ ...e.extra, reason: "lookup_failed" }); }
        if (found) return { server: found, reused: true };
        throw new ScalewayOutcomeUnknownError(e.extra);
      }
    },
  };
  return Object.freeze({ ...api, toString: () => "[ScalewayClient]", toJSON: () => ({}) });
}
export type ScalewayClient = ReturnType<typeof createScalewayClient>;

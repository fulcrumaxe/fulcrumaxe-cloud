import { createHash } from "node:crypto";

/**
 * The Scaleway Elastic Metal + IAM SSH-key fake that staging serves at /api/_fake/scaleway/*. A pure function over a JSON state, so a route can keep the state in `fake_provider_state`
 * and the contract tests can run it over real TLS with the real client. UNRECORDED: written from Scaleway's generated Go SDK (baremetal v1, iam v1alpha1), not captured from the live API;
 * the real error body shape, status codes for stock, quota and protected-delete, the `tags` filter semantics and the base64 `user_data` encoding are UNVERIFIED until the read-only recording step.
 *
 * Strict: a request carrying a query parameter or body field the SDK type does not define is refused (400 invalid_arguments), as are missing required fields, malformed ids, tags, names,
 * hostnames, SSH keys and base64. `X-Auth-Token` is required; a token shaped like a real secret key (a UUID) is refused, so a real key can never be used against the fake.
 * Status machine: a new server is `delivering` with install `to_install` and no IP; each GET of it advances one step (`installing`, then `ready` + `completed` with IPs). Magic offer names
 * make faults: EM-FAKE-OUTOFSTOCK (create refused out of stock), EM-FAKE-QUOTA (403 quota_exceeded), EM-FAKE-INSTALLFAIL (install ends `error`). `state.rate` makes 429 + Retry-After.
 * Not faked: real timing, the real catalogue and prices, per-endpoint rate limits, partitioning, options, and the wording of every message.
 */
type R = Record<string, unknown>;
export interface FakeState { n: number; projectIds: string[]; servers: R[]; sshKeys: R[]; polls: Record<string, number>; rate: { remaining: number | null; retryAfter: number } }
export interface FakeReply { status: number; body?: unknown; headers?: Record<string, string> }
export const FAKE_PROJECT = "11111111-1111-4111-8111-111111111111";
export const emptyFakeState = (): FakeState => ({ n: 0, projectIds: [FAKE_PROJECT], servers: [], sshKeys: [], polls: {}, rate: { remaining: null, retryAfter: 1 } });
/** The most of each thing the fake keeps, so its one stored document stays bounded; past it the answer is a 403 quota_exceeded. */
export const FAKE_LIMITS = { servers: 5, sshKeys: 20 } as const;
export const FAKE_ZONES: readonly string[] = ["fr-par-1", "fr-par-2", "nl-ams-1"];
/** True when the token is one the fake accepts: any non-empty test token that does not look like a real secret key (a UUID). Checked before the store is opened. */
export const fakeAuthOk = (token: string | null): boolean => token !== null && token.trim() !== "" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token.trim());

const err = (status: number, type: string, message: string, extra: R = {}): FakeReply => ({ status, body: { type, message, ...extra } });
const bad = (arg: string, reason: string): FakeReply => err(400, "invalid_arguments", `invalid argument ${arg}: ${reason}`, { details: [{ argument_name: arg, reason: "constraint", help_message: reason }] });
const uid = (kind: number, n: number): string => `00000000-0000-4000-${kind.toString(16).padStart(4, "0")}-${String(n).padStart(12, "0")}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const money = (units: number, nanos: number) => ({ currency_code: "EUR", units, nanos });
const NOW = "2026-01-01T00:00:00Z";

const offer = (n: number, name: string, o: R = {}): R => ({
  id: uid(0xa, n), name, stock: "available", enable: true, subscription_period: "hourly", price_per_hour: money(0, 91_000_000), price_per_month: money(65, 0), fee: money(0, 0), quota_name: name,
  cpus: [{ name: "Intel Xeon E-2386G", core_count: 6, thread_count: 12, frequency: 3500, benchmark: 0 }], memories: [{ capacity: 34_359_738_368, type: "DDR4", frequency: 3200, is_ecc: true }],
  disks: [{ capacity: 480_000_000_000, type: "SSD" }], incompatible_os_ids: [], tags: [], ...o,
});
const OFFERS: R[] = [
  // The same hardware is listed as a monthly offer under the SAME name as an hourly one, with its own id and listed first: a lookup by name alone would pick it.
  offer(10, "EM-FAKE-A", { subscription_period: "monthly", price_per_hour: null }),
  offer(1, "EM-FAKE-A"), offer(2, "EM-FAKE-LOW", { stock: "low", incompatible_os_ids: [uid(0xb, 2)] }), offer(3, "EM-FAKE-EMPTY", { stock: "empty" }), offer(4, "EM-FAKE-OFF", { enable: false }),
  offer(5, "EM-FAKE-MONTHLY", { subscription_period: "monthly", price_per_hour: null }), offer(6, "EM-FAKE-OUTOFSTOCK"), offer(7, "EM-FAKE-INSTALLFAIL"), offer(8, "EM-FAKE-QUOTA"), offer(9, "EM-FAKE-NOPRICE", { price_per_hour: null }),
];
const osRow = (n: number, name: string, version: string, o: R = {}): R => ({ id: uid(0xb, n), name, version, enabled: true, allowed: true, license_required: false, custom_partitioning_supported: true, cloud_init_supported: true, cloud_init_version: "24.1", ssh: { editable: true, required: false, default_value: null }, ...o });
const OSES: R[] = [osRow(1, "Debian", "13 (Trixie)"), osRow(2, "Ubuntu", "24.04 LTS"), osRow(3, "Debian", "12 (Bookworm)", { cloud_init_supported: false }), osRow(4, "Windows Server", "2022", { license_required: true, cloud_init_supported: false })];

const QUERIES: Record<string, readonly string[]> = { offers: ["subscription_period", "page", "page_size"], os: ["offer_id", "page", "page_size"], servers: ["project_id", "tags", "name", "page", "page_size"], "ssh-keys": ["project_id", "name", "page", "page_size"] };
const SERVER_FIELDS = new Set(["offer_id", "project_id", "name", "description", "tags", "install", "option_ids", "protected", "user_data"]);
const INSTALL_FIELDS = new Set(["os_id", "hostname", "ssh_key_ids", "user", "password", "service_user", "service_password", "partitioning_schema"]);
const BOOT = new Set(["boot_type"]);
const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]+={0,2}( .*)?$/;

const isObj = (v: unknown): v is R => typeof v === "object" && v !== null && !Array.isArray(v);
const unknownField = (o: R, allowed: ReadonlySet<string>, at = ""): FakeReply | null => {
  const extra = Object.keys(o).find((k) => !allowed.has(k));
  return extra === undefined ? null : bad(`${at}${extra}`, "unknown field");
};

export function handleFake(s: FakeState, method: string, url: URL, body: R, token: string | null): FakeReply {
  if (!fakeAuthOk(token)) return err(401, "denied_authentication", "authentication required");
  if (s.rate.remaining !== null) {
    if (s.rate.remaining <= 0) return { ...err(429, "too_many_requests", "rate limit reached"), headers: { "retry-after": String(s.rate.retryAfter) } };
    s.rate.remaining -= 1;
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const notFound = (what: string): FakeReply => err(404, "not_found", `${what} not found`, { resource: what });
  const q = url.searchParams;
  let route: string, zone: string | null = null, id: string | undefined, sub: string | undefined;
  if (parts[0] === "baremetal" && parts[1] === "v1" && parts[2] === "zones" && parts[3]) {
    zone = parts[3]; [route, id, sub] = [parts[4] ?? "", parts[5], parts[6]];
    if (!/^[a-z]{2}-[a-z]{3}-[1-9]$/.test(zone)) return bad("zone", "unknown zone");
  } else if (parts[0] === "iam" && parts[1] === "v1alpha1" && parts[2] === "ssh-keys") { route = "ssh-keys"; id = parts[3]; sub = parts[4]; } else return notFound("route");
  const allowed = QUERIES[route];
  if (!allowed) return notFound("route");
  const keys = [...q.keys()];
  const extraQuery = id === undefined ? keys.find((k) => !allowed.includes(k)) : keys[0];
  if (extraQuery !== undefined) return bad(extraQuery, "unknown query parameter");
  if (id !== undefined && !UUID.test(id)) return bad("id", "must be a uuid");
  const only = (...m: string[]): FakeReply | null => (m.includes(method) ? null : err(405, "method_not_allowed", "method not allowed"));
  const page = (key: string, all: R[]): FakeReply => {
    const per = q.has("page_size") ? Number(q.get("page_size")) : 50, no = q.has("page") ? Number(q.get("page")) : 1;
    if (!Number.isInteger(per) || per < 1 || per > 100) return bad("page_size", "must be between 1 and 100");
    if (!Number.isInteger(no) || no < 1) return bad("page", "must be at least 1");
    return { status: 200, body: { [key]: all.slice((no - 1) * per, no * per), total_count: all.length } };
  };
  const project = (p: string | null): FakeReply | null => (p === null || s.projectIds.includes(p) ? null : err(403, "permissions_denied", "insufficient permissions", { details: [{ action: "read", resource: "project" }] }));
  const inZone = FAKE_ZONES.includes(zone ?? "");

  switch (route) {
    case "offers": {
      if (only("GET")) return only("GET")!;
      const period = q.get("subscription_period");
      if (period !== null && period !== "hourly" && period !== "monthly") return bad("subscription_period", "must be hourly or monthly");
      const all = !inZone ? [] : OFFERS.filter((o) => period === null || o.subscription_period === period);
      if (id !== undefined) { const o = inZone ? OFFERS.find((x) => x.id === id) : undefined; return o ? { status: 200, body: o } : notFound("offer"); }
      return page("offers", all);
    }
    case "os": {
      if (only("GET") || id !== undefined) return only("GET") ?? notFound("route");
      const oid = q.get("offer_id");
      if (oid !== null && !UUID.test(oid)) return bad("offer_id", "must be a uuid");
      const o = oid === null ? undefined : OFFERS.find((x) => x.id === oid);
      if (oid !== null && !o) return notFound("offer");
      return page("os", !inZone ? [] : OSES.filter((x) => !(o?.incompatible_os_ids as string[] | undefined)?.includes(x.id as string)));
    }
    case "servers": return servers();
    default: return sshKeys();
  }

  function servers(): FakeReply {
    if (id === undefined) {
      if (method === "GET") {
        const p = q.get("project_id");
        if (p !== null && !UUID.test(p)) return bad("project_id", "must be a uuid");
        const denied = project(p);
        if (denied) return denied;
        const tags = q.getAll("tags"), name = q.get("name");
        return page("servers", s.servers.filter((x) => x.zone === zone && (p === null || x.project_id === p) && (name === null || x.name === name) && tags.every((t) => (x.tags as string[]).includes(t))));
      }
      return only("POST") ?? create();
    }
    const found = s.servers.find((x) => x.id === id && x.zone === zone);
    if (sub === undefined) {
      if (method === "GET") {
        if (!found) return notFound("server");
        const k = (s.polls[id] = (s.polls[id] ?? 0) + 1);
        if (found.status === "delivering") {
          const inst = found.install as R;
          if (k === 1) inst.status = "installing";
          else if (found.offer_name === "EM-FAKE-INSTALLFAIL") { found.status = "error"; inst.status = "error"; } else {
            found.status = "ready"; inst.status = "completed";
            found.ips = [{ id: uid(0xc, Number(s.n) * 2 + 1), address: `203.0.113.${(s.n % 200) + 10}`, version: "IPv4", reverse: "" }, { id: uid(0xc, Number(s.n) * 2 + 2), address: `2001:db8::${(s.n % 200) + 10}`, version: "IPv6", reverse: "" }];
          }
        }
        return { status: 200, body: found };
      }
      if (method === "DELETE") {
        if (!found) return notFound("server");
        if (found.protected === true) return err(409, "precondition_failed", "server is protected", { precondition: "protected" });
        s.servers.splice(s.servers.indexOf(found), 1);
        return { status: 200, body: { ...found, status: "deleting" } };
      }
      return only("GET", "DELETE")!;
    }
    if (!["start", "stop", "reboot"].includes(sub)) return notFound("route");
    if (only("POST")) return only("POST")!;
    if (!found) return notFound("server");
    const extra = unknownField(body, sub === "stop" ? new Set() : BOOT);
    if (extra) return extra;
    if (body.boot_type !== undefined && body.boot_type !== "normal" && body.boot_type !== "rescue") return bad("boot_type", "must be normal or rescue");
    const want = sub === "start" ? "stopped" : "ready";
    if (found.status !== want) return err(409, "precondition_failed", `server must be ${want}`, { precondition: "status" });
    found.status = sub === "stop" ? "stopped" : "ready";
    return { status: 200, body: found };
  }

  function create(): FakeReply {
    const extra = unknownField(body, SERVER_FIELDS);
    if (extra) return extra;
    for (const k of ["offer_id", "project_id", "name"]) if (typeof body[k] !== "string" || body[k] === "") return bad(k, "is required");
    const { offer_id: oid, project_id: pid, name } = body as { offer_id: string; project_id: string; name: string };
    if (!UUID.test(oid)) return bad("offer_id", "must be a uuid");
    if (!UUID.test(pid)) return bad("project_id", "must be a uuid");
    if (!/^[A-Za-z0-9._-]{1,255}$/.test(name)) return bad("name", "has characters not allowed");
    if (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 255)) return bad("description", "must be a string of at most 255 characters");
    if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.length > 50 || body.tags.some((t) => typeof t !== "string" || t === "" || t.length > 255))) return bad("tags", "must be a list of at most 50 non-empty strings");
    if (body.protected !== undefined && typeof body.protected !== "boolean") return bad("protected", "must be a boolean");
    if (body.option_ids !== undefined && (!Array.isArray(body.option_ids) || body.option_ids.some((o) => typeof o !== "string" || !UUID.test(o)))) return bad("option_ids", "must be a list of uuids");
    const denied = project(pid);
    if (denied) return denied;
    const o = inZone ? OFFERS.find((x) => x.id === oid) : undefined;
    if (!o) return notFound("offer");
    let install: R | null = null;
    if (body.install !== undefined) {
      if (!isObj(body.install)) return bad("install", "must be an object");
      const ie = unknownField(body.install, INSTALL_FIELDS, "install.");
      if (ie) return ie;
      const { os_id: osid, hostname, ssh_key_ids: keys } = body.install;
      if (typeof osid !== "string" || !UUID.test(osid)) return bad("install.os_id", "is required and must be a uuid");
      const os = OSES.find((x) => x.id === osid);
      if (!os || os.enabled !== true || (o.incompatible_os_ids as string[]).includes(osid)) return err(400, "invalid_arguments", "os not available for this offer", { details: [{ argument_name: "install.os_id", reason: "constraint" }] });
      if (typeof hostname !== "string" || !/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(hostname)) return bad("install.hostname", "is required and must be a valid hostname");
      if (keys !== undefined && (!Array.isArray(keys) || keys.some((k) => typeof k !== "string" || !s.sshKeys.some((x) => x.id === k && x.project_id === pid)))) return bad("install.ssh_key_ids", "must be ids of SSH keys in the project");
      if ((os.ssh as R).required === true && (!Array.isArray(keys) || keys.length === 0)) return bad("install.ssh_key_ids", "an SSH key is required for this OS");
      if (typeof body.user_data === "string" && os.cloud_init_supported !== true) return bad("user_data", "this OS does not support cloud-init");
      install = { status: "to_install", os_id: osid, hostname, ssh_key_ids: keys ?? [], user: "root", service_user: "" };
    } else if (body.user_data !== undefined) return bad("user_data", "needs an install block");
    if (body.user_data !== undefined && (typeof body.user_data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.user_data) || body.user_data.length % 4 !== 0 || Buffer.from(body.user_data, "base64").length > 32 * 1024)) return bad("user_data", "must be base64 of at most 32 KiB");
    if (o.enable !== true || o.stock === "empty" || o.name === "EM-FAKE-OUTOFSTOCK") return err(400, "out_of_stock", "offer is out of stock");
    if (o.subscription_period !== "hourly") return bad("offer_id", "not an hourly offer");
    if (o.name === "EM-FAKE-QUOTA" || s.servers.length >= FAKE_LIMITS.servers) return err(403, "quota_exceeded", "quota exceeded", { details: [{ quota_name: o.quota_name }] });
    s.n += 1;
    const server = {
      id: uid(0xd, s.n), organization_id: uid(0xe, 1), project_id: pid, name, description: (body.description as string | undefined) ?? "", updated_at: NOW, created_at: NOW, offer_id: oid, offer_name: o.name,
      status: "delivering", ips: [], domain: `${uid(0xd, s.n)}.fake.invalid`, boot_type: "normal", tags: (body.tags as string[] | undefined) ?? [], zone, install, ping_status: "ping_status_unknown", options: [],
      protected: body.protected === true, rescue_server: null, user_data: (body.user_data as string | undefined) ?? null,
    };
    s.servers.push(server);
    return { status: 200, body: server };
  }

  function sshKeys(): FakeReply {
    if (id === undefined && method === "GET") {
      const p = q.get("project_id"), name = q.get("name");
      if (p !== null && !UUID.test(p)) return bad("project_id", "must be a uuid");
      const denied = project(p);
      return denied ?? page("ssh_keys", s.sshKeys.filter((x) => (p === null || x.project_id === p) && (name === null || x.name === name)));
    }
    if (id === undefined) {
      if (only("POST")) return only("POST")!;
      const extra = unknownField(body, new Set(["name", "public_key", "project_id"]));
      if (extra) return extra;
      for (const k of ["name", "public_key", "project_id"]) if (typeof body[k] !== "string" || body[k] === "") return bad(k, "is required");
      const { name, public_key: pk, project_id: pid } = body as { name: string; public_key: string; project_id: string };
      if (!UUID.test(pid)) return bad("project_id", "must be a uuid");
      if (name.length > 1000 || !SSH_KEY.test(pk.trim())) return bad("public_key", "is not an OpenSSH public key");
      const denied = project(pid);
      if (denied) return denied;
      if (s.sshKeys.length >= FAKE_LIMITS.sshKeys) return err(403, "quota_exceeded", "quota exceeded");
      const blob = Buffer.from(pk.trim().split(" ")[1]!, "base64");
      if (s.sshKeys.some((x) => x.project_id === pid && x.public_key === pk.trim())) return err(409, "resource_already_exists", "ssh key already exists");
      s.n += 1;
      const key = { id: uid(0xf, s.n), name, public_key: pk.trim(), fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`, created_at: NOW, updated_at: NOW, organization_id: uid(0xe, 1), project_id: pid, disabled: false };
      s.sshKeys.push(key);
      return { status: 200, body: key };
    }
    if (sub !== undefined) return notFound("route");
    const found = s.sshKeys.find((x) => x.id === id);
    if (method === "GET") return found ? { status: 200, body: found } : notFound("ssh_key");
    if (method === "DELETE") {
      if (!found) return notFound("ssh_key");
      if (s.servers.some((x) => ((x.install as R | null)?.ssh_key_ids as string[] | undefined)?.includes(id!))) return err(409, "precondition_failed", "ssh key is in use");
      s.sshKeys.splice(s.sshKeys.indexOf(found), 1);
      return { status: 204 };
    }
    return only("GET", "DELETE")!;
  }
}

// D#6: the public address of a Workspaces server in a machines-only deployment: our Cloudflare tunnel, its three hostnames, their DNS records and their certificate, all made and removed by us. The server
// is handed the run token of its own tunnel and nothing else, and that token is kept nowhere by us. The request and answer shapes are Cloudflare's v4 API as documented; none has been tried against the
// real service.
import { createHash } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";

export interface TunnelConfig {
  /** The domain the names are made under, a zone in the account. */
  domain: string;
  accountId: string;
  apiToken: string;
  /** No new public address once the zone holds this many advanced certificates. */
  certificateLimit: number;
}

export interface TunnelNames {
  app: string;
  files: string;
  preview: string;
}

/** The ports on the server the three names lead to. */
const PORTS: Record<keyof TunnelNames, number> = { app: 4300, files: 4301, preview: 4303 };

/** Random per server and never used again: from the server row's own random id. */
export function netName(serverId: string): string {
  return "w" + createHash("sha256").update(serverId).digest("hex").slice(0, 20);
}

/** Nested under the server's own name, so that no server's name is a neighbour of another's. Two levels under the domain, so each server needs a certificate of its own. */
export function tunnelNames(name: string, domain: string): TunnelNames {
  return { app: `${name}.${domain}`, files: `files.${name}.${domain}`, preview: `preview.${name}.${domain}` };
}

/** The names a server was made with, app first: the ones its row holds, and only for a row that holds none the ones a create would make now. */
export function hostsOf(serverId: string, domain: string, stored: readonly string[] | null | undefined): string[] {
  return stored?.length ? [...stored] : Object.values(tunnelNames(netName(serverId), domain));
}

/**
 * Whether all the names answer from here, outside the server, over https with a certificate that holds. The first is the one people open and must answer 2xx or 3xx; the other two may refuse a bare visit,
 * so anything below 500 shows the certificate and the tunnel. A tunnel that is down, or a certificate that is not there yet, answers 5xx or not at all. Only our own names are asked.
 */
export async function answersFromOutside(hosts: readonly string[], fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const answers = await Promise.all(hosts.map(async (host, i) => {
    const res = await fetchImpl(`https://${host}/`, { redirect: "manual", headers: { "user-agent": "fulcrumaxe-cloud" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    return res !== null && res.status >= 200 && res.status < (i === 0 ? 400 : 500);
  }));
  return hosts.length > 0 && answers.every(Boolean);
}

/**
 * `taken`: a record for one of the names exists and is not ours. `failed`: Cloudflare did not do what was asked. `elsewhere`: the settings no longer lead to where the names were made. `unnamed`: the
 * row holds no names, so what to remove is not known. `bare`: the earlier certificate was removed and the new one was not taken, so there is none. `stuck`: earlier certificates stay although their
 * delete was asked for. None carries what Cloudflare said; `status` is its HTTP status, absent when it did not answer.
 */
export class TunnelError extends Error {
  constructor(
    readonly code: "taken" | "failed" | "elsewhere" | "unnamed" | "bare" | "stuck",
    readonly status?: number,
    /** Cloudflare's own error numbers. */
    readonly numbers: readonly number[] = [],
  ) {
    super(`tunnel_${code}`);
  }
}

interface DnsRecord {
  id: string;
  content: string;
}

interface CertificatePack {
  id: string;
  status?: string;
  hosts?: string[];
}

/** A pack in one of these is on its way out. */
const PACK_GONE = new Set(["deleted", "pending_deletion"]);
const PACKS_PER_PAGE = 50;

function client(config: TunnelConfig, fetchImpl: typeof fetch) {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetchImpl(API + path, {
      method,
      headers: { authorization: `Bearer ${config.apiToken}`, "user-agent": "fulcrumaxe-cloud", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    const data = res ? ((await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code?: number }[] } | null) : null;
    if (!res?.ok || data?.success !== true) throw new TunnelError("failed", res?.status, (data?.errors ?? []).flatMap((e) => (typeof e?.code === "number" ? [e.code] : [])));
    return data.result as T;
  };
  const tunnels = `/accounts/${encodeURIComponent(config.accountId)}/cfd_tunnel`;
  const listZones = () => call<{ id: string }[]>("GET", `/zones?name=${encodeURIComponent(config.domain)}`);
  return {
    call,
    tunnels,
    zones: listZones,
    async zone(): Promise<string> {
      const zones = await listZones();
      if (zones.length !== 1) throw new TunnelError("failed");
      return zones[0]!.id;
    },
    records: (zone: string, host: string) => call<DnsRecord[]>("GET", `/zones/${zone}/dns_records?name=${encodeURIComponent(host)}`),
    find: (tunnelName: string) => call<{ id: string }[]>("GET", `${tunnels}?name=${encodeURIComponent(tunnelName)}&is_deleted=false`),
    /** Every certificate pack of the zone that covers `host` and is not already on its way out. */
    async packsFor(zone: string, host: string): Promise<CertificatePack[]> {
      const found: CertificatePack[] = [];
      for (let page = 1; page <= 100; page++) {
        const packs = await call<CertificatePack[]>("GET", `/zones/${zone}/ssl/certificate_packs?status=all&per_page=${PACKS_PER_PAGE}&page=${page}`);
        found.push(...packs.filter((p) => p.hosts?.includes(host) && !PACK_GONE.has(p.status ?? "")));
        if (packs.length < PACKS_PER_PAGE) return found;
      }
      // More pages than a zone can hold: we cannot say what is there.
      throw new TunnelError("failed");
    },
  };
}

const tunnelName = (serverId: string) => `fx-${serverId}`;
const target = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;

/** The zone's apex has to be on every pack; the wildcard covers the two names under the server's own. */
const orderPack = (api: ReturnType<typeof client>, config: TunnelConfig, zone: string, app: string) =>
  api.call("POST", `/zones/${zone}/ssl/certificate_packs/order`, { type: "advanced", hosts: [config.domain, app, `*.${app}`], certificate_authority: "google", validation_method: "txt", validity_days: 90 });

/** Where a server's names were made, and the names: kept with its row, because a lookup anywhere else finds nothing and would pass for a removal. */
export interface TunnelHome {
  accountId: string;
  zoneId: string;
  /** App, files, preview, as stored. */
  hosts?: string[] | null;
}

/** The account and zone the settings lead to now. Read only. */
export async function tunnelHome(config: TunnelConfig, fetchImpl: typeof fetch = fetch): Promise<TunnelHome> {
  return { accountId: config.accountId, zoneId: await client(config, fetchImpl).zone() };
}

/** Whether the zone may take one more certificate: asked of Cloudflare before anything is made. An answer without a count is a failure, not room. */
export async function certificateRoom(config: TunnelConfig, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const api = client(config, fetchImpl);
  const quota = await api.call<{ advanced?: { allocated?: number; used?: number } }>("GET", `/zones/${await api.zone()}/ssl/certificate_packs/quota`);
  const { allocated, used } = quota?.advanced ?? {};
  if (typeof used !== "number") throw new TunnelError("failed");
  return used < config.certificateLimit && !(typeof allocated === "number" && allocated > 0 && used >= allocated);
}

/**
 * Makes the tunnel, its routes and the three records, and returns the run token for the server. The certificate is ordered apart (`orderCertificate`), once the server itself is there, so that a create
 * that goes no further never costs one. A name that already has a record is refused before anything is made. When a later step fails, what was made is removed again; if that removal fails too,
 * `removeTunnel` for the same server (delete, or the sweep) finds it by name.
 */
export async function makeTunnel(config: TunnelConfig, serverId: string, home: TunnelHome, fetchImpl: typeof fetch = fetch): Promise<{ runToken: string; names: TunnelNames }> {
  const api = client(config, fetchImpl);
  const names = tunnelNames(netName(serverId), config.domain);
  const zone = home.zoneId;
  for (const host of Object.values(names)) if ((await api.records(zone, host)).length > 0) throw new TunnelError("taken");
  try {
    const { id } = await api.call<{ id: string }>("POST", api.tunnels, { name: tunnelName(serverId), config_src: "cloudflare" });
    const ingress = (Object.keys(PORTS) as (keyof TunnelNames)[]).map((k) => ({ hostname: names[k], service: `http://127.0.0.1:${PORTS[k]}` }));
    await api.call("PUT", `${api.tunnels}/${id}/configurations`, { config: { ingress: [...ingress, { service: "http_status:404" }] } });
    for (const host of Object.values(names)) await api.call("POST", `/zones/${zone}/dns_records`, { type: "CNAME", name: host, content: target(id), proxied: true });
    return { runToken: await api.call<string>("GET", `${api.tunnels}/${id}/token`), names };
  } catch (e) {
    await removeTunnel(config, serverId, { ...home, hosts: Object.values(names) }, fetchImpl).catch(() => {});
    throw e;
  }
}

/** Orders the certificate for one server's names. */
export async function orderCertificate(config: TunnelConfig, serverId: string, home: TunnelHome, fetchImpl: typeof fetch = fetch): Promise<void> {
  await orderPack(client(config, fetchImpl), config, home.zoneId, hostsOf(serverId, config.domain, home.hosts)[0]!);
}

/** An answer that says no to this order, as opposed to a token without the right, a rate limit or no answer at all. */
export const refusesOrder = (e: unknown): boolean => e instanceof TunnelError && e.code === "failed" && e.status !== undefined && e.status < 500 && ![401, 403, 429].includes(e.status);

/**
 * For a server that still waits: `there` when an active certificate already covers its name, else a new one is ordered and the old ones are deleted after it (`ordered`). The order comes first, so
 * one that is refused leaves what was there. An order refused while an earlier certificate is in place may be refused because of it: that one is then deleted, seen to be gone, and the order made
 * once more (`bare` when that fails too), unless `again` says the day has no room for it. No more than one earlier certificate is ever left beside a new order: while Cloudflare does not let go of the
 * others, nothing is ordered (`stuck`). The list is read again before anything is deleted, and a certificate that has become active is never deleted here. `sent` is told of each order Cloudflare
 * answered, taken or refused. The same refusals as removal when the settings no longer lead to where the names are.
 */
export async function renewCertificate(config: TunnelConfig, home:TunnelHome | null, fetchImpl: typeof fetch = fetch, orders: { again?: boolean; sent?: (refused: boolean) => void } = {}): Promise<"there" | "ordered"> {
  const api = client(config, fetchImpl);
  const { zone, hosts } = await whereMade(api, config, home);
  const app = hosts[0]!;
  const list = () => api.packsFor(zone, app);
  const isActive = (p: CertificatePack) => p.status === "active";
  /** Deletes those of `old` that a fresh list still holds and does not call active. True when that list holds an active one. */
  const drop = async (old: CertificatePack[]): Promise<boolean> => {
    const now = await list();
    for (const p of now.filter((q) => !isActive(q) && old.some((o) => o.id === q.id))) {
      try {
        await api.call("DELETE", `/zones/${zone}/ssl/certificate_packs/${p.id}`);
      } catch {
        // fx-swallow-ok: where it matters the list is read again; one that stays is deleted with the server's names, where one that stays is a failure
      }
    }
    return now.some(isActive);
  };
  const order = async (): Promise<void> => {
    try {
      await orderPack(api, config, zone, app);
    } catch (e) {
      if (refusesOrder(e)) orders.sent?.(true);
      throw e;
    }
    orders.sent?.(false);
  };
  let packs = await list();
  if (packs.some(isActive)) return "there";
  if (packs.length > 1) {
    if (await drop(packs.slice(1))) return "there";
    packs = await list();
    if (packs.some(isActive)) return "there";
    if (packs.length > 1) throw new TunnelError("stuck");
  }
  try {
    await order();
  } catch (e) {
    if (!refusesOrder(e) || packs.length === 0 || orders.again === false) throw e;
    if (await drop(packs)) return "there";
    const left = await list();
    if (left.some(isActive)) return "there";
    if (left.length > 0) throw e;
    try {
      await order();
    } catch (second) {
      const { status, numbers } = second instanceof TunnelError ? second : new TunnelError("failed");
      throw new TunnelError("bare", status, numbers);
    }
    return "ordered";
  }
  try {
    await drop(packs);
  } catch {
    // fx-swallow-ok: the new one is ordered; what could not be read or deleted now is dealt with at the next ask or with the server's names
  }
  return "ordered";
}

/** The zone and names of a server's row, or the refusal: nothing is asked for names we can't place or don't know. */
async function whereMade(api: ReturnType<typeof client>, config: TunnelConfig, home: TunnelHome | null): Promise<{ zone: string; hosts: string[] }> {
  if (home === null || home.accountId !== config.accountId) throw new TunnelError("elsewhere");
  const zones = await api.zones();
  if (zones.length !== 1 || zones[0]!.id !== home.zoneId) throw new TunnelError("elsewhere");
  if (!home.hosts?.length) throw new TunnelError("unnamed");
  return { zone: home.zoneId, hosts: home.hosts };
}

/** Whether a zone is still there, asked for by its id. Only a plain "no such zone" is `gone`; a refusal or silence is `unknown`. Read only. */
export async function zoneState(config: TunnelConfig, zoneId: string, fetchImpl: typeof fetch = fetch): Promise<"exists" | "gone" | "unknown"> {
  try {
    await client(config, fetchImpl).call("GET", `/zones/${encodeURIComponent(zoneId)}`);
    return "exists";
  } catch (e) {
    // fx-swallow-ok: the failure is the answer
    return e instanceof TunnelError && (e.status === 404 || e.numbers.includes(1001)) ? "gone" : "unknown";
  }
}

/**
 * Removes what `makeTunnel` made for this server: records first (a name must never point at nothing), then the certificate, then the tunnel's connections, then the tunnel. Safe to run again.
 * A tunnel someone removed by hand leaves its records: the names are this server's own, so a record there that leads to a tunnel is ours. The certificate is found by the server's first name and looked
 * for again after: one that stays is a failure.
 */
export async function removeTunnel(config: TunnelConfig, serverId: string, home: TunnelHome | null, fetchImpl: typeof fetch = fetch): Promise<void> {
  const api = client(config, fetchImpl);
  const { zone, hosts } = await whereMade(api, config, home);
  const found = await api.find(tunnelName(serverId));
  const ours = (content: string) => (found.length === 0 ? content.endsWith(".cfargotunnel.com") : found.some(({ id }) => content === target(id)));
  for (const host of hosts) {
    for (const r of await api.records(zone, host)) if (ours(r.content)) await api.call("DELETE", `/zones/${zone}/dns_records/${r.id}`);
  }
  const packs = await api.packsFor(zone, hosts[0]!);
  for (const p of packs) await api.call("DELETE", `/zones/${zone}/ssl/certificate_packs/${p.id}`);
  if (packs.length > 0 && (await api.packsFor(zone, hosts[0]!)).length > 0) throw new TunnelError("failed");
  for (const { id } of found) {
    await api.call("DELETE", `${api.tunnels}/${id}/connections`);
    await api.call("DELETE", `${api.tunnels}/${id}`);
  }
}

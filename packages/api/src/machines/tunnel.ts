// D#6: the public address of a Workspaces server in a machines-only deployment: our Cloudflare tunnel, its three hostnames and their DNS records, all made and removed by us. The server is handed the
// run token of its own tunnel and nothing else, and that token is kept nowhere by us. The request and answer shapes are Cloudflare's v4 API as documented; none has been tried against the real service.
import { createHash } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";

export interface TunnelConfig {
  /** The domain the names are made under, a zone in the account. */
  domain: string;
  accountId: string;
  apiToken: string;
}

export interface TunnelNames {
  app: string;
  files: string;
  editor: string;
}

/** The ports on the server the three names lead to. */
const PORTS: Record<keyof TunnelNames, number> = { app: 4300, files: 4301, editor: 4302 };

/** Random per server and never used again: from the server row's own random id. One level under the domain, so one certificate covers all three. */
export function netName(serverId: string): string {
  return "w" + createHash("sha256").update(serverId).digest("hex").slice(0, 20);
}

export function tunnelNames(name: string, domain: string): TunnelNames {
  return { app: `${name}.${domain}`, files: `${name}-files.${domain}`, editor: `${name}-editor.${domain}` };
}

/**
 * Whether the public name answers from here, outside the server: a 2xx or 3xx over https with a certificate that holds. A tunnel that is down answers 5xx at Cloudflare. Only our own names are asked.
 */
export async function answersFromOutside(serverId: string, domain: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const res = await fetchImpl(`https://${tunnelNames(netName(serverId), domain).app}/`, { redirect: "manual", headers: { "user-agent": "fulcrumaxe-cloud" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  return res !== null && res.status >= 200 && res.status < 400;
}

/** `taken`: a record for one of the names exists and is not ours. `failed`: Cloudflare did not do what was asked. `elsewhere`: the settings no longer lead to where the names were made. None carries what Cloudflare said. */
export class TunnelError extends Error {
  constructor(readonly code: "taken" | "failed" | "elsewhere") {
    super(`tunnel_${code}`);
  }
}

interface DnsRecord {
  id: string;
  content: string;
}

function client(config: TunnelConfig, fetchImpl: typeof fetch) {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetchImpl(API + path, {
      method,
      headers: { authorization: `Bearer ${config.apiToken}`, "user-agent": "fulcrumaxe-cloud", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    const data = res ? ((await res.json().catch(() => null)) as { success?: boolean; result?: T } | null) : null;
    if (!res?.ok || data?.success !== true) throw new TunnelError("failed");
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
  };
}

const tunnelName = (serverId: string) => `fx-${serverId}`;
const target = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;

/** Where a server's names were made: kept with its row, because a lookup anywhere else finds nothing and would pass for a removal. */
export interface TunnelHome {
  accountId: string;
  zoneId: string;
}

/** The account and zone the settings lead to now. Read only. */
export async function tunnelHome(config: TunnelConfig, fetchImpl: typeof fetch = fetch): Promise<TunnelHome> {
  return { accountId: config.accountId, zoneId: await client(config, fetchImpl).zone() };
}

/**
 * Makes the tunnel, its routes and the three records, and returns the run token for the server. A name that already has a record is refused before anything is made. When a later step fails, what
 * was made is removed again; if that removal fails too, `removeTunnel` for the same server (delete, or the sweep) finds it by name.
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
    await removeTunnel(config, serverId, home, fetchImpl).catch(() => {});
    throw e;
  }
}

/**
 * Removes what `makeTunnel` made for this server: records first (a name must never point at nothing), then the tunnel's connections, then the tunnel. Safe to run again.
 * A tunnel someone removed by hand leaves its records: the three names come from the server's own id, so a record there that leads to a tunnel is ours.
 */
export async function removeTunnel(config: TunnelConfig, serverId: string, home: TunnelHome | null, fetchImpl: typeof fetch = fetch): Promise<void> {
  const api = client(config, fetchImpl);
  if (home === null || home.accountId !== config.accountId) throw new TunnelError("elsewhere");
  const zones = await api.zones();
  if (zones.length !== 1 || zones[0]!.id !== home.zoneId) throw new TunnelError("elsewhere");
  const found = await api.find(tunnelName(serverId));
  const zone = home.zoneId;
  const ours = (content: string) => (found.length === 0 ? content.endsWith(".cfargotunnel.com") : found.some(({ id }) => content === target(id)));
  for (const host of Object.values(tunnelNames(netName(serverId), config.domain))) {
    for (const r of await api.records(zone, host)) if (ours(r.content)) await api.call("DELETE", `/zones/${zone}/dns_records/${r.id}`);
  }
  for (const { id } of found) {
    await api.call("DELETE", `${api.tunnels}/${id}/connections`);
    await api.call("DELETE", `${api.tunnels}/${id}`);
  }
}

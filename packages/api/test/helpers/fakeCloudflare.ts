/**
 * An invented Cloudflare: it wants the bearer token and a user agent, refuses a second record on a name, and will not delete a tunnel that still has connections. Nothing here reaches the network.
 * Its shapes follow Cloudflare's v4 API as documented; none has been checked against the real service.
 */
export function fakeCloudflare(want: { domain: string; accountId: string; apiToken: string }) {
  const tunnels = new Map<string, { name: string; connected: boolean; ingress: unknown[] }>();
  const records = new Map<string, { id: string; name: string; content: string; proxied: boolean }>();
  const log: string[] = [];
  let next = 0;
  const packs = new Map<string, { id: string; status: string; hosts: string[] }>();
  /** `allocated`: what the zone's certificate add-on allows. `stuck`: a delete is accepted and the pack stays. */
  /** `refuseOrders`: this many orders are answered no. `oneEachName`: an order for names that a pack already holds is answered no. Whether the real service does either is not documented. */
  const state = { failOn: "", forbidOn: "", allocated: 100, stuck: false, refuseOrders: 0, oneEachName: false };
  const reply = (status: number, result: unknown) => new Response(JSON.stringify({ success: status < 300, result, errors: [] }), { status });
  const runToken = (id: string) => `invented-run-token-of-${id}`;
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const method = init.method!;
    const headers = init.headers as Record<string, string>;
    if (url.host !== "api.cloudflare.com" || headers.authorization !== `Bearer ${want.apiToken}` || !headers["user-agent"]) return reply(403, null);
    const path = url.pathname.replace("/client/v4", "");
    const call = `${method} ${path}`;
    log.push(call);
    if (state.failOn && call.includes(state.failOn)) return reply(500, null);
    if (state.forbidOn && call.includes(state.forbidOn)) return reply(403, null);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    // Another account of ours: it answers, and knows none of this account's zone or tunnels.
    if (path.startsWith("/accounts/") && !path.startsWith(`/accounts/${want.accountId}/`)) return reply(200, []);
    if (path === "/zones") return reply(200, url.searchParams.get("name") === want.domain ? [{ id: "z1" }] : []);
    // One zone by its id, as the documented request. What the real service answers for a zone that is gone is not documented: here it is 404.
    const one = /^\/zones\/([^/]+)$/.exec(path);
    if (one && method === "GET") return one[1] === "z1" ? reply(200, { id: "z1" }) : reply(404, null);
    if (path === "/zones/z1/dns_records" && method === "GET") return reply(200, [...records.values()].filter((r) => r.name === url.searchParams.get("name")));
    if (path === "/zones/z1/dns_records") {
      if ([...records.values()].some((r) => r.name === body.name)) return reply(400, null);
      const id = `r${++next}`;
      records.set(id, { id, name: body.name, content: body.content, proxied: body.proxied });
      return reply(200, { id });
    }
    if (method === "DELETE" && path.startsWith("/zones/z1/dns_records/")) return records.delete(path.split("/").pop()!) ? reply(200, {}) : reply(404, null);
    const certs = "/zones/z1/ssl/certificate_packs";
    if (path === `${certs}/quota` && method === "GET") return reply(200, { advanced: { allocated: state.allocated, used: packs.size } });
    if (path === `${certs}/order` && method === "POST") {
      // As the documented request: an advanced pack, the zone's apex among its hosts, at most 50, a known authority, method and lifetime.
      const ok = body?.type === "advanced" && Array.isArray(body.hosts) && body.hosts.length <= 50 && body.hosts.includes(want.domain) && ["google", "lets_encrypt", "ssl_com"].includes(body.certificate_authority)
        && ["txt", "http", "email"].includes(body.validation_method) && [14, 30, 90, 365].includes(body.validity_days);
      if (!ok || packs.size >= state.allocated) return reply(400, null);
      if (state.refuseOrders > 0) {
        state.refuseOrders--;
        return reply(400, null);
      }
      if (state.oneEachName && [...packs.values()].some((p) => p.hosts.join() === body.hosts.join())) return reply(400, null);
      const id = `c${++next}`;
      packs.set(id, { id, status: "initializing", hosts: body.hosts });
      return reply(200, { id, status: "initializing", hosts: body.hosts });
    }
    if (path === certs && method === "GET") {
      const per = Number(url.searchParams.get("per_page") ?? 20), page = Number(url.searchParams.get("page") ?? 1);
      if (per < 5 || per > 50) return reply(400, null);
      return reply(200, [...packs.values()].slice((page - 1) * per, page * per));
    }
    if (method === "DELETE" && path.startsWith(`${certs}/`)) {
      const id = path.split("/").pop()!;
      if (!packs.has(id)) return reply(404, null);
      if (!state.stuck) packs.delete(id);
      return reply(200, { id });
    }
    const m = new RegExp(`^/accounts/${want.accountId}/cfd_tunnel(?:/([^/]+))?(?:/([^/]+))?$`).exec(path);
    if (!m) return reply(404, null);
    const [, id, sub] = m;
    if (!id && method === "GET") return reply(200, [...tunnels].filter(([, t]) => t.name === url.searchParams.get("name")).map(([tid]) => ({ id: tid })));
    if (!id) {
      const tid = `t${++next}`;
      tunnels.set(tid, { name: body.name, connected: false, ingress: [] });
      return reply(200, { id: tid });
    }
    const t = tunnels.get(id);
    if (!t) return reply(404, null);
    if (sub === "configurations") t.ingress = body.config.ingress;
    else if (sub === "token") return reply(200, runToken(id));
    else if (sub === "connections") t.connected = false;
    else if (t.connected) return reply(400, null);
    else tunnels.delete(id);
    return reply(200, {});
  }) as unknown as typeof fetch;
  return { tunnels, records, packs, log, state, fetchImpl, runToken };
}

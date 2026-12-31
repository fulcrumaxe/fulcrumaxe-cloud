/**
 * An invented Cloudflare: it wants the bearer token and a user agent, refuses a second record on a name, and will not delete a tunnel that still has connections. Nothing here reaches the network.
 * Its shapes follow Cloudflare's v4 API as documented; none has been checked against the real service.
 */
export function fakeCloudflare(want: { domain: string; accountId: string; apiToken: string }) {
  const tunnels = new Map<string, { name: string; connected: boolean; ingress: unknown[] }>();
  const records = new Map<string, { id: string; name: string; content: string; proxied: boolean }>();
  const log: string[] = [];
  let next = 0;
  const state = { failOn: "" };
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
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    // Another account of ours: it answers, and knows none of this account's zone or tunnels.
    if (path.startsWith("/accounts/") && !path.startsWith(`/accounts/${want.accountId}/`)) return reply(200, []);
    if (path === "/zones") return reply(200, url.searchParams.get("name") === want.domain ? [{ id: "z1" }] : []);
    if (path === "/zones/z1/dns_records" && method === "GET") return reply(200, [...records.values()].filter((r) => r.name === url.searchParams.get("name")));
    if (path === "/zones/z1/dns_records") {
      if ([...records.values()].some((r) => r.name === body.name)) return reply(400, null);
      const id = `r${++next}`;
      records.set(id, { id, name: body.name, content: body.content, proxied: body.proxied });
      return reply(200, { id });
    }
    if (method === "DELETE" && path.startsWith("/zones/z1/dns_records/")) return records.delete(path.split("/").pop()!) ? reply(200, {}) : reply(404, null);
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
  return { tunnels, records, log, state, fetchImpl, runToken };
}

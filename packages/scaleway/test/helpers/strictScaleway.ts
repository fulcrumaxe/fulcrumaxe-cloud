import https from "node:https";
import type { AddressInfo } from "node:net";
import { generateSelfSignedCert } from "../../../webhooks/test/helpers/selfSignedCert.js";
import { emptyFakeState, handleFake, type FakeReply, type FakeState } from "../../src/fake.js";

/**
 * The Scaleway fake (src/fake.ts, the same function staging serves) over real TLS: the certificate names api.scaleway.com and is the client's explicit `ca`. UNRECORDED: the contract is
 * Scaleway's generated Go SDK, not captured live. On top of the fake's own checks this server enforces: the header `X-Auth-Token` carries a KNOWN token (else 401), a read-only token
 * cannot write (403), JSON bodies on writes, and faults can be injected (`failNext`: a status and type, a hang, a dropped connection, or a failure AFTER the write committed).
 */
export interface World {
  state: FakeState;
  tokens: Set<string>;
  readOnlyTokens: Set<string>;
  failNext: Array<{ status?: number; type?: string; hang?: boolean; drop?: boolean; method?: string; path?: string; skip?: number; after?: "hang" | "drop" | "500"; /** Answer 200 with something unreadable (not JSON, or JSON of an unknown shape); `commit` lets the write land first. */ ok200?: { kind: "text" | "shape"; commit: boolean }; headers?: Record<string, string> }>;
  requests: Array<{ method: string; path: string; headers: Record<string, string>; body: string }>;
}
export const newWorld = (tokens: string[]): World => ({ state: emptyFakeState(), tokens: new Set(tokens), readOnlyTokens: new Set(), failNext: [], requests: [] });
export interface StrictScaleway { port: number; ca: string; lookup: () => Promise<Array<{ address: string; family: number }>>; world: World; close(): Promise<void> }

export async function startStrictScaleway(world: World): Promise<StrictScaleway> {
  const { certPem, keyPem } = generateSelfSignedCert("api.scaleway.com", 1, { dnsNames: ["api.scaleway.com"] });
  const server = https.createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v;
      const raw = Buffer.concat(chunks).toString("utf8");
      const method = req.method ?? "GET";
      world.requests.push({ method, path: req.url ?? "/", headers, body: raw });
      const send = (r: FakeReply): void => {
        res.writeHead(r.status, { ...(r.body === undefined ? {} : { "content-type": "application/json" }), ...r.headers });
        res.end(r.body === undefined ? undefined : JSON.stringify(r.body));
      };
      const path = (req.url ?? "").split("?")[0];
      const at = world.failNext.findIndex((f) => (f.method === undefined || f.method === method) && (f.path === undefined || path === f.path));
      const passes = at >= 0 && (world.failNext[at]!.skip ?? 0) > 0;
      if (passes) world.failNext[at]!.skip!--;
      const injected = at < 0 || passes ? undefined : world.failNext.splice(at, 1)[0];
      if (injected?.hang) return;
      if (injected?.drop) return void req.socket.destroy();
      const token = headers["x-auth-token"] ?? null;
      if (token === null || !world.tokens.has(token)) return send({ status: 401, body: { type: "denied_authentication", message: "authentication required" } });
      if (method !== "GET" && world.readOnlyTokens.has(token)) return send({ status: 403, body: { type: "permissions_denied", message: "insufficient permissions" } });
      let body: Record<string, unknown> = {};
      if (method === "POST" || method === "PUT") {
        if (!/^application\/json/i.test(headers["content-type"] ?? "")) return send({ status: 400, body: { type: "invalid_request_error", message: "invalid JSON" } });
        try { body = JSON.parse(raw || "{}") as Record<string, unknown>; } catch { return send({ status: 400, body: { type: "invalid_request_error", message: "invalid JSON" } }); }
      }
      if (injected?.ok200) {
        if (injected.ok200.commit) handleFake(world.state, method, new URL(req.url ?? "/", "https://api.scaleway.com"), body, token);
        if (injected.ok200.kind === "text") { res.writeHead(200, { "content-type": "text/plain" }); return void res.end("ok"); }
        return send({ status: 200, body: { unexpected: true } });
      }
      if (injected?.after) {
        handleFake(world.state, method, new URL(req.url ?? "/", "https://api.scaleway.com"), body, token); // the write commits
        if (injected.after === "hang") return;
        if (injected.after === "drop") return void req.socket.destroy();
        return send({ status: 500, body: { type: "internal_error", message: "injected failure after the write" } });
      }
      if (injected) return send({ status: injected.status ?? 500, body: { type: injected.type ?? "internal_error", message: "injected failure" }, ...(injected.headers ? { headers: injected.headers } : {}) });
      send(handleFake(world.state, method, new URL(req.url ?? "/", "https://api.scaleway.com"), body, token));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  return {
    port: (server.address() as AddressInfo).port, ca: certPem, world,
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    close: () => new Promise<void>((resolve, reject) => { server.close((e) => (e ? reject(e) : resolve())); server.closeAllConnections?.(); }),
  };
}

import { readFileSync } from "node:fs";
import path from "node:path";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { jwkThumbprint, signRequest, type Ed25519Jwk } from "@fulcrumaxe/runner-protocol";
import { classifyWebRoute } from "@fx/features/src/surfaceClassification";
import { resolveSurfaces, SURFACE_KEYS, type SurfaceKey } from "@fx/features/src/surfaces";
import { MAPPED_PREFIXES, WEB_ROUTE_SURFACES, surfaceOfRoute } from "../lib/surfaces/routeSurfaces";
import { surfaceDeps, surfaceIsOn } from "../lib/surfaces/requireSurface";
import "./helpers/allowRunnerGuard";

/**
 * D#893 PR-5a: the inventory of the `runner/` and `runners/` route files, and the gate itself, per route.
 *
 *  - STATIC: every allowlisted runner route has an exact entry in the path map and every entry has a route (an unmapped route is a failure, never a default); the map agrees
 *    with the catalogue; a route of a cloud-only surface declares it in its own source.
 *  - BEHAVIOUR (the real route modules, a fake database that records every statement): with the account engine-only, every cloud-only route answers 404 `surface_off`, with a
 *    fixed body, before anything is written (a session route issues no statement at all; a runner route only the key lookup). With every surface on, none does. Every engine
 *    and always route is never refused for its surface, whatever the account has.
 */
const WEB = path.join(__dirname, "..");
const API = path.join(WEB, "app", "api");
const ORIGIN = "https://runner.example.test";
const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const USER = "00000000-0000-4000-8000-0000000000b1";

const allowlist = readFileSync(path.join(API, "ROUTES.allowlist"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
const mapped = allowlist.filter((entry) => MAPPED_PREFIXES.some((prefix) => entry.startsWith(prefix)));
const read = (file: string): string => readFileSync(file, "utf8");
const dirOf = (entry: string): string => path.join(API, path.dirname(entry));
/** The text a route's own source declares its surface in: the route file, its handler, and (for the fleet controls) the shared controls file. */
const sourcesOf = (entry: string): { own: string; shared: string } => {
  const dir = dirOf(entry);
  const own = ["route.ts", "handler.ts"].map((f) => { try { return read(path.join(dir, f)); } catch { return ""; } }).join("\n");
  let shared = "";
  try { shared = read(path.join(dir, "..", "controls.ts")); } catch { /* the controls file exists only beside the runner id routes */ }
  return { own, shared };
};
const declares = (text: string, surface: string): boolean => new RegExp(`(surface: |withSurface\\()"${surface}"`).test(text);

describe("the path map of the runner routes (static)", () => {
  it("has an entry for every runner and runners allowlist line, and no entry for a route that is gone", () => {
    expect(mapped.length).toBeGreaterThan(60);
    expect(Object.keys(WEB_ROUTE_SURFACES).sort()).toEqual([...mapped].sort());
  });

  it("is fail closed: an unmapped path, a prototype key and a near miss have no surface", () => {
    for (const entry of ["runner/new-thing/route.ts", "runners/new-thing/route.ts", "constructor", "__proto__", "runner/claim/route.tsx", ""]) expect(surfaceOfRoute(entry), entry).toBeUndefined();
  });

  it("agrees with the catalogue (classifyWebRoute) on every entry, and marks the shared claim route as gated by its content", () => {
    for (const entry of mapped) expect(WEB_ROUTE_SURFACES[entry], entry).toBe(classifyWebRoute(entry)?.surface);
    expect(classifyWebRoute("runner/claim/route.ts")).toMatchObject({ surface: "always", gate: "content" });
    expect(classifyWebRoute("runner/runs/[id]/done/route.ts")).toMatchObject({ surface: "always", gate: "content" });
  });

  it("names only surfaces the catalogue knows", () => {
    const known = new Set<string>([...resolveSurfaces().map((s) => s.key), "always"]);
    for (const [entry, surface] of Object.entries(WEB_ROUTE_SURFACES)) expect(known.has(surface), entry).toBe(true);
  });

  it("makes every cloud-only route declare its surface in its own source, and no engine or always route declare one", () => {
    for (const entry of mapped) {
      const surface = WEB_ROUTE_SURFACES[entry]!;
      const { own, shared } = sourcesOf(entry);
      if (surface === "engine" || surface === "always") expect(/(surface: |withSurface\()"/.test(own), `${entry} declares a surface it does not have`).toBe(false);
      else expect(declares(own + shared, surface), `${entry} does not declare ${surface}`).toBe(true);
    }
  });

  it("keeps the finish paths and the claim out of the map's gated set", () => {
    const gated = Object.entries(WEB_ROUTE_SURFACES).filter(([, s]) => s !== "engine" && s !== "always").map(([e]) => e);
    for (const entry of gated) expect(entry).not.toMatch(/^runner\/(claim|runs|heartbeat|hello|plane-push-report|plane-merge-report|deploy-order-report)\b/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Behaviour. The cookie check is not under test (a fixed signed-in session stands in), and the database is a recorder.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const jwk = (() => { const j = publicKey.export({ format: "jwk" }) as Ed25519Jwk; return { kty: "OKP", crv: "Ed25519", x: j.x } as Ed25519Jwk; })();
const jkt = jwkThumbprint(jwk);
const statements: string[] = [];
const fakePool = {
  query: async (sql: string) => {
    statements.push(sql);
    if (/runner_lookup_by_jkt/.test(sql)) return { rows: [{ id: "00000000-0000-4000-8000-0000000000c1", account_id: ACCOUNT, registered_by: USER, credential_mode: "api_key", public_key_jwk: jwk, jkt, created_at: new Date(), key_rotated_at: null }] };
    throw new Error("a fake pool answers the runner lookup and nothing else");
  },
  connect: async () => { statements.push("connect"); throw new Error("a fake pool hands out no client"); },
};
vi.mock("../app/api/auth/_lib/deps", () => ({ defaultAuthDeps: () => ({ appUserPool: fakePool, platformOpsPool: fakePool }) }));
vi.mock("../lib/shell/session-guard", () => ({
  resolveActiveSession: async () => ({ session: { accountId: ACCOUNT, userId: USER }, refreshedToken: null }),
  applyRefreshedSessionCookie: (res: unknown) => res,
}));

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const SEGMENT = /\[([^\]]+)\]/g;
const urlPathOf = (entry: string): string => `/api/${path.dirname(entry).replace(SEGMENT, () => randomUUID())}`;
const paramsOf = (entry: string): Record<string, string> => Object.fromEntries([...entry.matchAll(SEGMENT)].map((m) => [m[1]!, randomUUID()]));

function requestFor(entry: string, method: string): NextRequest {
  const urlPath = urlPathOf(entry);
  const body = method === "GET" ? undefined : Buffer.from("{}");
  const signedHeaders = entry.startsWith("runner/") ? signRequest({ method, url: `${ORIGIN}${urlPath}`, body: body ?? Buffer.alloc(0), privateKey, keyid: jkt, nonce: randomUUID().replaceAll("-", "").slice(0, 22), created: Math.floor(Date.now() / 1000) }) : {};
  return new NextRequest(`${ORIGIN}${urlPath}`, { method, headers: { "content-type": "application/json", ...signedHeaders }, ...(body === undefined ? {} : { body }) });
}

async function callAll(entry: string): Promise<Array<{ method: string; status: number; code: string | undefined; text: string }>> {
  const mod = (await import(/* @vite-ignore */ path.join(API, entry))) as Record<string, unknown>;
  const out: Array<{ method: string; status: number; code: string | undefined; text: string }> = [];
  for (const method of METHODS) {
    const handler = mod[method];
    if (typeof handler !== "function") continue;
    // The recorder database refuses what the route does next, and a session route lets that error out: that is "went past the gate", recorded as a 500 with the error's own text.
    const res: Response = await (handler as Handler)(requestFor(entry, method), { params: Promise.resolve(paramsOf(entry)) }).catch((error: unknown) => new Response(JSON.stringify({ threw: String(error) }), { status: 500 }));
    const text = await res.text();
    let code: string | undefined;
    try { code = (JSON.parse(text) as { error?: { code?: string } }).error?.code; } catch { /* a non-JSON body has no code */ }
    out.push({ method, status: res.status, code, text });
  }
  return out;
}

const withSurfacesOn = (on: ReadonlySet<SurfaceKey>) => async () => ({ surfaces: resolveSurfaces({ deployEnv: "production", environmentRows: SURFACE_KEYS.map((surfaceKey) => ({ surfaceKey, state: on.has(surfaceKey) ? "on" : "off" })) }), fallback: false });
const realRead = surfaceDeps.read;
const gatedEntries = mapped.filter((entry) => WEB_ROUTE_SURFACES[entry] !== "engine" && WEB_ROUTE_SURFACES[entry] !== "always");
const openEntries = mapped.filter((entry) => !gatedEntries.includes(entry));
const saved = { origin: process.env.FX_APP_ORIGIN };

describe("surfaceIsOn", () => {
  const pool = fakePool as never;
  it("is on for engine and always without a read, off for an unknown key without a read, and follows the reader for a cloud surface", async () => {
    const reads: string[] = [];
    surfaceDeps.read = async (_pool, accountId) => (reads.push(String(accountId)), withSurfacesOn(new Set<SurfaceKey>(["pipeline"]))());
    expect(await surfaceIsOn(pool, ACCOUNT, "engine")).toBe(true);
    expect(await surfaceIsOn(pool, ACCOUNT, "always")).toBe(true);
    expect(await surfaceIsOn(pool, ACCOUNT, "nonsense")).toBe(false);
    expect(await surfaceIsOn(pool, ACCOUNT, "constructor")).toBe(false);
    expect(reads).toEqual([]);
    expect(await surfaceIsOn(pool, ACCOUNT, "pipeline")).toBe(true);
    expect(await surfaceIsOn(pool, ACCOUNT, "memory")).toBe(false);
    expect(reads).toEqual([ACCOUNT, ACCOUNT]);
    surfaceDeps.read = realRead;
  });

  it("lets a failed read out as an error, never as an on", async () => {
    surfaceDeps.read = async () => { throw new Error("db down"); };
    await expect(surfaceIsOn(pool, ACCOUNT, "pipeline")).rejects.toThrow("db down");
    surfaceDeps.read = realRead;
  });
});

describe("the runner routes, engine-only and all-on (behaviour)", () => {
  beforeAll(() => { process.env.FX_APP_ORIGIN = ORIGIN; });
  afterAll(() => { if (saved.origin === undefined) delete process.env.FX_APP_ORIGIN; else process.env.FX_APP_ORIGIN = saved.origin; surfaceDeps.read = realRead; });
  afterEach(() => { statements.length = 0; });

  it("covers the whole gated set (a guard against an emptied list)", () => {
    expect(gatedEntries.length).toBe(18);
    expect(openEntries.length).toBeGreaterThan(50);
  });

  it.each(gatedEntries)("%s: engine-only is 404 surface_off with a fixed body and no write; all-on is not refused", async (entry) => {
    surfaceDeps.read = withSurfacesOn(new Set());
    const off = await callAll(entry);
    expect(off.length).toBeGreaterThan(0);
    for (const r of off) {
      expect(r.status, `${r.method} ${entry}`).toBe(404);
      expect(JSON.parse(r.text), `${r.method} ${entry}`).toEqual({ error: { code: "surface_off", message: "This feature is not part of your workspace yet." } });
    }
    // Nothing was charged, stored or run: a session route made no statement at all, a runner route only the key lookup its signature needs.
    const writes = statements.filter((sql) => !/runner_lookup_by_jkt/.test(sql));
    expect(writes, entry).toEqual([]);
    statements.length = 0;

    surfaceDeps.read = withSurfacesOn(new Set<SurfaceKey>(["pipeline", "memory", "apps"]));
    const on = await callAll(entry);
    for (const r of on) expect(r.code, `${r.method} ${entry}`).not.toBe("surface_off");
    statements.length = 0;
  });

  it.each(openEntries)("%s: an engine or always route is never refused for its surface, with every cloud surface off", async (entry) => {
    surfaceDeps.read = withSurfacesOn(new Set());
    for (const r of await callAll(entry)) expect(r.code, `${r.method} ${entry}`).not.toBe("surface_off");
  });

  it("a gated route is refused through the real reader's fallback too: a failed read answers the production defaults (engine only), not all-on", async () => {
    const { createSurfaceReader } = await import("@fx/features/src/surfaceRead");
    const reader = createSurfaceReader({ deployEnv: () => "production", onFallback: () => undefined, readRows: async () => { throw new Error("db down"); } });
    surfaceDeps.read = (pool, accountId) => reader.get(pool, accountId);
    for (const entry of ["runners/approvals/route.ts", "runner/plane-push-token/route.ts", "runner/memory-proposals/route.ts", "runner/memory-sync/route.ts", "v1/memory/repos/[id]/restore/route.ts"]) for (const r of await callAll(entry)) expect(r.code, entry).toBe("surface_off");
    // `apps` is on by default in production (D#473 FA-01), so its runner route is not refused by the fallback; engine-only above sets every cloud key off explicitly.
    for (const entry of ["runners/route.ts"]) for (const r of await callAll(entry)) expect(r.code, entry).not.toBe("surface_off");
  });
});

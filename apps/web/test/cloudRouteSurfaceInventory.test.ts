import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ROUTES } from "@fx/api/src/routes/index.js";
import { surfaceOfOperation } from "@fx/api/src/routeSurfaces";
import { classifyWebRoute } from "@fx/features/src/surfaceClassification";
import { createSurfaceReader } from "@fx/features/src/surfaceRead";
import { resolveSurfaces, type SurfaceKey } from "@fx/features/src/surfaces";
import { CLOUD_MAPPED_PREFIXES, CLOUD_ROUTE_SURFACES, WEB_ROUTE_SURFACES, surfaceOfRoute } from "../lib/surfaces/routeSurfaces";
import { gateDeps } from "../lib/surfaces/routeGates";

/**
 * D#893 PR-5b: the cloud-only routes outside the runner families (assistant, run handoff, plan imports, partner branding, the site kit page) and the crons.
 *
 *  - STATIC: an exact map entry per allowlist line of these families (an unmapped one is a failure, never a default); the map agrees with the catalogue; a route of a cloud-only
 *    surface declares it in its own source; the settle crons are never gated. The three session routes (assistant, handoff, plan import) are gated INSIDE the `/api/v1` dispatcher after
 *    it resolves the principal (`packages/api/test/surfaceGate.test.ts` holds their behaviour, with real cookies and the real dispatcher); here their operations must be on the gate's map.
 *  - BEHAVIOUR: the two anonymous routes and the page read the environment level and fail closed. The crons are in `cronSurfaceGate.test.ts`.
 */
const WEB = path.join(__dirname, "..");
const API = path.join(WEB, "app", "api");
const BODY = { error: { code: "surface_off", message: "This feature is not part of your workspace yet." } };

const allowlist = readFileSync(path.join(API, "ROUTES.allowlist"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
const mapped = allowlist.filter((entry) => CLOUD_MAPPED_PREFIXES.some((prefix) => entry.startsWith(prefix)));
const sourceOf = (entry: string): string => ["route.ts", "handler.ts"].map((f) => { try { return readFileSync(path.join(API, path.dirname(entry), f), "utf8"); } catch { return ""; } }).join("\n");
const declares = (text: string, surface: string): boolean => new RegExp(`(surface: |cronSurfaceActive\\()"${surface}"`).test(text);

/** The three route files that only hand the request to the dispatcher: the operation each one serves. The dispatcher's gate (packages/api/src/routeSurfaces.ts) holds their surface. */
const SESSION_ROUTE_OPERATIONS: Readonly<Record<string, { method: string; path: string; operationId: string }>> = {
  "v1/assistant/messages/route.ts": { method: "POST", path: "/api/v1/assistant/messages", operationId: "sendAssistantMessage" },
  "v1/runs/[id]/handoff/route.ts": { method: "POST", path: "/api/v1/runs/{id}/handoff", operationId: "requestRunHandoff" },
  "v1/repos/[id]/plan-imports/route.ts": { method: "POST", path: "/api/v1/repos/{id}/plan-imports", operationId: "startPlanImport" },
};

describe("the path map of the cloud-only routes (static)", () => {
  it("has an exact entry for every line of these families, and none for a route that is gone", () => {
    expect(mapped.length).toBe(17);
    expect(Object.keys(CLOUD_ROUTE_SURFACES).sort()).toEqual([...mapped].sort());
  });

  it("never overlaps the runner map, and is fail closed: an unmapped path, a prototype key and a near miss have no surface", () => {
    for (const entry of Object.keys(CLOUD_ROUTE_SURFACES)) expect(Object.hasOwn(WEB_ROUTE_SURFACES, entry), entry).toBe(false);
    for (const entry of ["cron/new-thing/route.ts", "v1/assistant/new/route.ts", "constructor", "__proto__", "branding/partner/route.tsx", ""]) expect(surfaceOfRoute(entry), entry).toBeUndefined();
    expect(surfaceOfRoute("cron/stage-resume-sweep/route.ts")).toBe("pipeline");
  });

  it("agrees with the catalogue on every entry; a settle cron is `always` here because it is never gated", () => {
    for (const entry of mapped) {
      const rule = classifyWebRoute(entry)!;
      expect(CLOUD_ROUTE_SURFACES[entry], entry).toBe(rule.neverGate === true ? "always" : rule.surface);
    }
    expect(classifyWebRoute("cron/run-action-sweep/route.ts")).toMatchObject({ neverGate: true });
    expect(classifyWebRoute("cron/compute-settle-sweep/route.ts")).toMatchObject({ neverGate: true });
  });

  it("makes every gated route declare its surface in its own source, and no always route declare one", () => {
    for (const entry of mapped) {
      const surface = CLOUD_ROUTE_SURFACES[entry]!;
      const own = sourceOf(entry);
      if (SESSION_ROUTE_OPERATIONS[entry] !== undefined) continue; // gated in the dispatcher, checked below
      if (surface === "always" || surface === "engine") expect(/(surface: |cronSurfaceActive\()"/.test(own), `${entry} declares a surface it does not have`).toBe(false);
      else expect(declares(own, surface), `${entry} does not declare ${surface}`).toBe(true);
    }
  });

  it("gates the site kit page on its surface", () => {
    expect(declares(readFileSync(path.join(WEB, "app", "(sitekit)", "site-kit", "page.tsx"), "utf8"), "sitekit")).toBe(true);
  });

  it("gates each session route's operation in the dispatcher, on the surface the map says, and the registry still has that operation at that path", () => {
    for (const [entry, op] of Object.entries(SESSION_ROUTE_OPERATIONS)) {
      expect(surfaceOfOperation(op.operationId), entry).toBe(CLOUD_ROUTE_SURFACES[entry]);
      const route = ROUTES.find((r) => r.operationId === op.operationId);
      expect(route, entry).toMatchObject({ method: op.method, path: op.path });
      expect(/surface: |refuseSessionWithoutSurface/.test(sourceOf(entry)), `${entry} must not carry a second pre-gate`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const dispatched: string[] = [];
vi.mock("../app/api/branding/partner/handler", () => ({ partnerBrandingResponse: async () => (dispatched.push("partner"), new Response(JSON.stringify({ partner: true }), { status: 200 })) }));
vi.mock("../lib/partners/hostResolver", () => ({ lazyHostResolver: {} }));

const flagsOf = (on: ReadonlySet<SurfaceKey>) => async () => Object.fromEntries(resolveSurfaces({ deployEnv: "production", environmentRows: [...on].map((surfaceKey) => ({ surfaceKey, state: "on" })) }).map((s) => [s.key, s.on])) as Record<SurfaceKey, boolean>;
const realFlags = gateDeps.flags;

beforeEach(() => {
  dispatched.length = 0;
});
afterEach(() => {
  gateDeps.flags = realFlags;
});

const call = async (entry: string, url: string, method: string, init: { headers?: Record<string, string> } = {}): Promise<Response> => {
  const mod = (await import(/* @vite-ignore */ path.join(API, entry))) as Record<string, (req: NextRequest) => Promise<Response>>;
  return mod[method]!(new NextRequest(`https://app.example.test${url}`, { method, headers: init.headers ?? {} }));
};

describe("branding/partner (anonymous, environment level)", () => {
  const partner = (): Promise<Response> => call("branding/partner/route.ts", "/api/branding/partner", "GET", { headers: { host: "reseller.example.test" } });

  it("off: 404 surface_off with the fixed body and the partner lookup never runs", async () => {
    gateDeps.flags = flagsOf(new Set());
    const res = await partner();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(BODY);
    expect(dispatched).toEqual([]);
  });

  it("on: the partner answer; a failed read answers the production defaults and refuses", async () => {
    gateDeps.flags = flagsOf(new Set<SurfaceKey>(["partners"]));
    expect((await partner()).status).toBe(200);
    expect(dispatched).toEqual(["partner"]);
    const reader = createSurfaceReader({ deployEnv: () => "production", onFallback: () => undefined, readRows: async () => { throw new Error("db down"); } });
    gateDeps.flags = async () => Object.fromEntries((await reader.get({} as never)).surfaces.map((s) => [s.key, s.on])) as Record<SurfaceKey, boolean>;
    expect((await partner()).status).toBe(404);
  });

  it("a flag reader that throws is a thrown error, never an on", async () => {
    gateDeps.flags = async () => { throw new Error("db down"); };
    await expect(partner()).rejects.toThrow("db down");
  });
});

describe("the site kit page (anonymous, environment level)", () => {
  // The page is JSX under the classic transform in this runner; Next supplies the runtime in the build.
  (globalThis as { React?: unknown }).React = { createElement: () => ({ rendered: true }) };
  const render = async () => {
    const mod = (await import("../app/(sitekit)/site-kit/page")) as { default: () => Promise<unknown> };
    return mod.default();
  };

  it("off: the ordinary not-found page; on: the page; a failed read refuses", async () => {
    gateDeps.flags = flagsOf(new Set());
    await expect(render()).rejects.toMatchObject({ digest: expect.stringMatching(/NOT_FOUND|404/) });
    gateDeps.flags = flagsOf(new Set<SurfaceKey>(["sitekit"]));
    expect(await render()).toBeTruthy();
    const reader = createSurfaceReader({ deployEnv: () => "production", onFallback: () => undefined, readRows: async () => { throw new Error("db down"); } });
    gateDeps.flags = async () => Object.fromEntries((await reader.get({} as never)).surfaces.map((s) => [s.key, s.on])) as Record<SurfaceKey, boolean>;
    await expect(render()).rejects.toMatchObject({ digest: expect.stringMatching(/NOT_FOUND|404/) });
  });
});

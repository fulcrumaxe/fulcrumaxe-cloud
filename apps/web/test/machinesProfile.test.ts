import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { MACHINES_PATHS, MACHINES_RECONCILE_JOBS, fakeSwitchedOn, machinesAllowsRequest } from "@fx/features/src/machinesProfile";
import { fakeProviderAllowed } from "@fx/hetzner";
import { CRONS } from "@fx/features/src/surfaceClassification";
import { MACHINES_PRODUCT_NAME, deployProfile, parseDeployProfile, productName, resolveSurfaces } from "@fx/features/src/surfaces";
import { ACCOUNT_PURGE_JOB, MACHINE_PRUNE_JOB, MACHINE_SERVER_SWEEP_JOB, RECONCILE_JOBS } from "@fx/reconcile";
import { middleware } from "../middleware";
import { createCronSurfaceCheck } from "../lib/surfaces/cronSurface";
import { surfaceIsOn } from "../lib/surfaces/requireSurface";
import { surfaceOffResponse } from "../lib/surfaces/routeGates";
import { inProfile } from "../app/api/cron/reconcile/handler";

/**
 * D#6: every route file and page of apps/web under `FX_DEPLOY_PROFILE=machines`, through the real middleware. Each method of each one is either on the
 * list below or refused. The list is written out here as well as in machinesProfile.ts on purpose: opening an entry point to the profile takes a change
 * in both, and a route added later is refused without any change at all.
 */
const WEB = path.join(__dirname, "..");
const ORIGIN = "http://localhost";

const EXPECTED_OPEN = [
  "GET /",
  "GET /api/_fake/hetzner/x1",
  "POST /api/_fake/hetzner/x1",
  "DELETE /api/_fake/hetzner/x1",
  "PUT /api/_fake/hetzner/x1",
  "GET /api/auth/github",
  "GET /api/auth/github/callback",
  "POST /api/auth/invitations/accept",
  "POST /api/auth/signout",
  "GET /api/branding",
  "GET /api/cron/reconcile",
  "POST /api/csp-report",
  "GET /api/health",
  "POST /api/machine-boot/report",
  "POST /api/stripe/webhook",
  "GET /api/mode",
  "POST /api/rum",
  "POST /api/runner/claim",
  "POST /api/runner/heartbeat",
  "POST /api/runner/hello",
  "POST /api/runner/register",
  "POST /api/runner/revoke",
  "GET /api/runner/wake",
  "GET /api/shell/session",
  "GET /api/shell/verify-refused",
  "GET /api/system/mode",
  "POST /api/v1/account/export",
  "GET /api/v1/events",
  "GET /install.sh",
  "GET /privacy",
  "GET /publisher-terms",
  "GET /terms",
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "_generated" ? [] : files(full);
    return /^(route|page)\.tsx?$/.test(name) ? [full] : [];
  });
}

/** The URL a route file serves, with one sample segment for each parameter. */
function urlOf(file: string): string {
  const segments = path
    .relative(path.join(WEB, "app"), path.dirname(file))
    .split(path.sep)
    .filter((s) => s !== "" && !/^\(.*\)$/.test(s))
    .map((s) => (s.startsWith("[") ? "x1" : s.replace(/^%5F/, "_")));
  return "/" + segments.join("/");
}

function methodsOf(file: string): string[] {
  if (/page\.tsx?$/.test(file)) return ["GET"];
  const source = readFileSync(file, "utf8");
  const found = [...source.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b|export\s*\{\s*([^}]*)\}/g)].flatMap((m) =>
    m[1] ? [m[1]] : m[2]!.split(",").map((n) => n.trim().split(/\s+as\s+/).pop()!).filter((n) => /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(n)),
  );
  return found.length > 0 ? found : ["GET", "POST"];
}

const ENTRY_POINTS = files(path.join(WEB, "app")).flatMap((file) => methodsOf(file).map((method) => ({ method, url: urlOf(file) })));
/** The `/api/v1` catch-all is the dispatcher's: packages/api/test/machinesProfile.test.ts walks its operations. */
const WALKED = ENTRY_POINTS.filter((e) => e.url !== "/api/v1/x1");

type Answer = "open" | "refused" | "skipped";
async function ask(method: string, url: string, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await middleware(new NextRequest(ORIGIN + url, { method, headers }));
  if (res.status === 404 && ((await res.clone().json().catch(() => ({}))) as { error?: { code?: string } }).error?.code === "surface_off") return "refused";
  if (res.status === 200 && res.headers.get("x-middleware-next") === null && ((await res.clone().json().catch(() => ({}))) as { reason?: string }).reason === "surface_off") return "skipped";
  return "open";
}

const saved = process.env.FX_DEPLOY_PROFILE;
// The walk runs with the Hetzner test stand-in switched on, so that its route is walked too; it is closed otherwise (its own test below).
const FAKE_ENV = { FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "staging" } as const;
const savedFake = Object.fromEntries(Object.keys(FAKE_ENV).map((k) => [k, process.env[k]]));
const switchFakeOn = () => { for (const [k, v] of Object.entries(FAKE_ENV)) process.env[k] = v; };
beforeEach(() => {
  process.env.FX_DEPLOY_PROFILE = "machines";
  switchFakeOn();
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedFake)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (saved === undefined) delete process.env.FX_DEPLOY_PROFILE;
  else process.env.FX_DEPLOY_PROFILE = saved;
});

describe("D#6: the machines profile's entry points", () => {
  it("every route file and page is either on the list here or refused", async () => {
    expect(WALKED.length).toBeGreaterThan(150);
    const open: string[] = [];
    for (const { method, url } of WALKED) if ((await ask(method, url)) === "open") open.push(`${method} ${url}`);
    // HEAD follows GET, and OPTIONS is answered by nothing here.
    expect(open.filter((e) => !/^(HEAD|OPTIONS) /.test(e)).sort(), "add to EXPECTED_OPEN and machinesProfile.ts only what the Machines app needs").toEqual([...EXPECTED_OPEN].sort());
  });

  it("the Hetzner test stand-in is refused unless both of its own switches are on", () => {
    const url = "/api/_fake/hetzner/v1/servers";
    for (const [fake, kind] of [[undefined, undefined], ["1", undefined], ["1", "production"], [undefined, "staging"], ["true", "staging"]] as const) {
      for (const [k, v] of [["FX_MACHINE_PROVIDER_FAKE", fake], ["FX_DEPLOY_KIND", kind]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      expect([machinesAllowsRequest("GET", url), machinesAllowsRequest("POST", url)], `${fake} ${kind}`).toEqual([false, false]);
      expect(fakeProviderAllowed(process.env), `${fake} ${kind}`).toBe(false);
    }
    switchFakeOn();
    expect([machinesAllowsRequest("GET", url), fakeSwitchedOn(process.env), fakeProviderAllowed(process.env)]).toEqual([true, true, true]);
  });

  it("the machines tick purges the old rate-limit and idempotency rows, which api-sweep does elsewhere; the whole product's tick is untouched", async () => {
    const sql: string[] = [];
    const client = { query: async (text: string) => (sql.push(text), { rows: [{ n: 0 }], rowCount: 0 }), release: () => undefined };
    const pool = { connect: async () => client, query: client.query } as never;
    const run = async () => {
      sql.length = 0;
      await inProfile(RECONCILE_JOBS).find((j) => j.name === MACHINE_PRUNE_JOB)!.run({ pool, msLeft: () => 60_000 } as never);
      return sql.join("\n");
    };
    const inMachines = await run();
    expect(inMachines).toMatch(/DELETE FROM idempotency_keys WHERE expires_at/);
    expect(inMachines).toMatch(/DELETE FROM rate_limit_windows WHERE window_start/);
    expect(inMachines).toContain("machine_servers_prune");
    delete process.env.FX_DEPLOY_PROFILE;
    expect(inProfile(RECONCILE_JOBS)).toBe(RECONCILE_JOBS);
    const inFull = await run();
    expect(inFull).not.toMatch(/idempotency_keys|rate_limit_windows/);
    expect(inFull).toContain("machine_servers_prune");
  });

  it("a route added later is refused without anyone naming it", async () => {
    for (const url of ["/api/something-added-later", "/api/runner/something-added-later", "/api/v1/something-added-later", "/something-added-later", "/api/cron/something-added-later"]) {
      for (const method of ["GET", "POST"]) expect(await ask(method, url), `${method} ${url}`).toBe("refused");
    }
  });

  it("webhooks, the parts left out and near misses are refused", async () => {
    // Of the webhooks only Stripe's is open, and only to POST: it gives and takes back licences.
    expect(await ask("POST", "/api/stripe/webhook")).toBe("open");
    expect(await ask("GET", "/api/stripe/webhook")).toBe("refused");
    for (const url of ["/api/github/webhook", "/api/billing/portal", "/api/billing/checkout", "/api/stripe/webhook/x", "/.well-known/workflow/v1/webhook/t1", "/api/v1/openapi.json", "/usercontent", "/site-kit", "/link", "/api/plans", "/api/machines", "/api/runners", "/api/v1/repos", "/api/v1/machine-servers/x1/park", "/api/v1/machine-credentials/scaleway", "/api/_fake/scaleway/x", "/API/health", "/api/health/", "/api/health/x", "/api/mode/../github/webhook", "/api/auth/github/callback%2F..%2Fx"]) {
      for (const method of ["GET", "POST"]) expect(await ask(method, url), `${method} ${url}`).toBe("refused");
    }
  });

  it("a host of its own opens nothing more", async () => {
    expect(await ask("GET", "/anything", { host: "00000000-0000-4000-8000-000000000001.apps.example.test" })).toBe("refused");
  });

  it("every cron but the reconcile tick skips, and every one in vercel.json is a known cron", async () => {
    const scheduled = Object.values((JSON.parse(readFileSync(path.join(WEB, "vercel.json"), "utf8")) as { schedules: Record<string, { path: string }> }).schedules).map((s) => s.path);
    expect(scheduled.length).toBe(Object.keys(CRONS).length);
    for (const p of scheduled) expect(await ask("GET", p), p).toBe(p === "/api/cron/reconcile" ? "open" : "skipped");
  });

  it("the workflow runtime's flow and step routes are open; HEAD follows GET", async () => {
    expect(await ask("POST", "/.well-known/workflow/v1/flow")).toBe("open");
    expect(await ask("POST", "/.well-known/workflow/v1/step")).toBe("open");
    expect(await ask("HEAD", "/api/health")).toBe("open");
    expect(await ask("GET", "/s/abc/core/boot.js")).toBe("open");
  });

  it("every listed path that is a route file of ours still exists", () => {
    const urls = new Set(ENTRY_POINTS.map((e) => e.url.replace(/(\/x1)+$/, "")));
    // Rewritten paths, static files and the generated workflow routes have no file here.
    const without = ["/s/**", "/api/cloud/auth/me", "/api/profile", "/api/entitlements/me", "/api/preferences", "/.well-known/workflow/v1/flow", "/.well-known/workflow/v1/step"];
    expect(MACHINES_PATHS.filter((p) => !without.includes(p.path) && !urls.has(p.path.replace(/\/\*\*$/, ""))).map((p) => p.path)).toEqual([]);
  });

  it("refuses with the same body and headers a switched-off surface gets", async () => {
    const res = await middleware(new NextRequest(ORIGIN + "/api/github/webhook", { method: "POST" }));
    const off = surfaceOffResponse();
    expect(res.status).toBe(off.status);
    expect(await res.json()).toEqual(await off.json());
    expect(res.headers.get("cache-control")).toBe(off.headers.get("cache-control"));
  });

  it("with the profile unset the middleware refuses nothing for it", async () => {
    delete process.env.FX_DEPLOY_PROFILE;
    for (const url of ["/api/github/webhook", "/api/runners", "/site-kit"]) expect(await ask("GET", url), url).toBe("open");
    expect(machinesAllowsRequest("GET", "/site-kit")).toBe(false);
  });
});

describe("D#6: the profile setting", () => {
  it("unset or blank is the whole product, `machines` is the profile, anything else throws a sentence", () => {
    for (const v of [undefined, null, "", "  "]) expect(parseDeployProfile(v)).toBe("full");
    expect(parseDeployProfile("machines")).toBe("machines");
    for (const v of ["Machines", "machine", "full", "1", "cloud"]) expect(() => parseDeployProfile(v), v).toThrow(/does not start with any other value/);
  });

  it("an unknown value answers no request", async () => {
    process.env.FX_DEPLOY_PROFILE = "machnies";
    expect(() => deployProfile()).toThrow(/FX_DEPLOY_PROFILE/);
    await expect(middleware(new NextRequest(ORIGIN + "/api/health"))).rejects.toThrow(/FX_DEPLOY_PROFILE/);
  });

  it("next.config refuses the same values with the same sentence, so the build and `next start` stop", () => {
    const load = (value: string) => spawnSync(process.execPath, ["--input-type=module", "-e", 'await import("./next.config.mjs")'], { cwd: WEB, env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV, FX_DEPLOY_PROFILE: value }, encoding: "utf8" });
    const bad = load("machnies");
    expect(bad.status).not.toBe(0);
    let sentence = "";
    try { parseDeployProfile("machnies"); } catch (e) { sentence = (e as Error).message; }
    expect(bad.stderr).toContain(sentence);
    expect(load("machines").status).toBe(0);
  });

  it("no stored setting switches anything on, and `engine` is off too", () => {
    const rows = ["engine", "pipeline", "assistant", "apps", "app_market", "sitekit"].map((surfaceKey) => ({ surfaceKey, state: "on" }));
    for (const deployEnv of ["production", "staging", "dev"]) {
      expect(resolveSurfaces({ deployEnv, environmentRows: rows, accountRows: rows }).filter((s) => s.on).map((s) => s.key)).toEqual(["machines"]);
    }
    expect(resolveSurfaces({ accountRows: [{ surfaceKey: "machines", state: "off" }] }).find((s) => s.key === "machines")!.on).toBe(true);
    expect(productName()).toBe(MACHINES_PRODUCT_NAME);
  });

  it("an account override cannot wake a cron or an engine part", async () => {
    const check = createCronSurfaceCheck({ pool: () => ({}) as never, anyOverrideOn: async () => true });
    expect([await check("pipeline"), await check("engine"), await check("developer_api"), await check("machines")]).toEqual([false, false, false, true]);
    expect(await surfaceIsOn({} as never, "a", "engine")).toBe(false);
    expect(await surfaceIsOn({} as never, "a", "always")).toBe(true);
  });

  it("the reconcile tick runs only the machines jobs", () => {
    expect(MACHINES_RECONCILE_JOBS).toEqual([...RECONCILE_JOBS.map((j) => j.name).filter((n) => n === "error_events_prune"), MACHINE_PRUNE_JOB, MACHINE_SERVER_SWEEP_JOB, "machine_checkout_check", ACCOUNT_PURGE_JOB]);
    const all = [...RECONCILE_JOBS, { name: ACCOUNT_PURGE_JOB, maxCalls: 0, run: async () => ({ cursor: null, wrapped: true }) }];
    expect(inProfile(all).map((j) => j.name)).toEqual(["error_events_prune", MACHINE_PRUNE_JOB, ACCOUNT_PURGE_JOB]);
    delete process.env.FX_DEPLOY_PROFILE;
    expect(inProfile(all)).toBe(all);
  });
});

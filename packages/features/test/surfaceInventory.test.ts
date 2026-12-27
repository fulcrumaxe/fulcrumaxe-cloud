import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FIXED_INVARIANT_KEYS } from "@fx/db/src/dialInventory.js";
import { SURFACE_KEYS, isSurfaceKey } from "../src/surfaces.js";
import {
  API_MODULES,
  CRONS,
  DESKTOP_APPS,
  ONBOARDING_TRACK_CHOICE,
  ONBOARDING_TRACK_STEPS,
  PLANS,
  RESERVED_SURFACES,
  WEB_PAGES,
  WEB_ROUTE_RULES,
  classifyWebRoute,
  type Classified,
} from "../src/surfaceClassification.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const read = (rel: string): string => readFileSync(join(repo, rel), "utf8");

function allTargets(): Classified[] {
  const out: Classified[] = [...Object.values(DESKTOP_APPS), ...Object.values(PLANS), ...Object.values(WEB_PAGES), ...WEB_ROUTE_RULES, ONBOARDING_TRACK_CHOICE];
  for (const track of Object.values(ONBOARDING_TRACK_STEPS)) out.push(...Object.values(track));
  for (const m of Object.values(API_MODULES)) if (m !== "helper") out.push(m);
  return out;
}

describe("every classification names a real surface", () => {
  it("each target is a catalogue key or `always`", () => {
    for (const t of allTargets()) expect(t.surface === "always" || isSurfaceKey(t.surface), JSON.stringify(t)).toBe(true);
  });

  it("each cron's surface is a catalogue key", () => {
    for (const c of Object.values(CRONS)) if (c.kind !== "always") expect(isSurfaceKey(c.surface)).toBe(true);
  });

  it("no catalogue key is a security invariant key (invariants are never surfaces)", () => {
    const invariants = new Set<string>(FIXED_INVARIANT_KEYS);
    expect(SURFACE_KEYS.filter((k) => invariants.has(k))).toEqual([]);
  });

  it("every cloud surface is claimed by at least one app, module, route rule, plan or cron", () => {
    const claimed = new Set<string>(allTargets().map((t) => t.surface));
    for (const c of Object.values(CRONS)) if (c.kind !== "always") claimed.add(c.surface);
    for (const key of SURFACE_KEYS) expect(claimed.has(key) || (RESERVED_SURFACES as readonly string[]).includes(key), key).toBe(true);
  });

  it("a reserved surface has no claim yet (once an app or route claims it, it leaves the reserved list)", () => {
    const claimed = new Set<string>(allTargets().map((t) => t.surface));
    for (const c of Object.values(CRONS)) if (c.kind !== "always") claimed.add(c.surface);
    for (const key of RESERVED_SURFACES) expect(claimed.has(key), `${key} is claimed: remove it from RESERVED_SURFACES`).toBe(false);
    for (const key of RESERVED_SURFACES) expect(isSurfaceKey(key)).toBe(true);
  });
});

describe("desktop apps", () => {
  const profile = JSON.parse(read("apps/workspace/profiles/cloud.json")) as { app_modules: string[]; dock_order: string[] };
  const shipped = new Set([...profile.app_modules, ...profile.dock_order]);

  it("classifies every shipped app and dock entry, and nothing else", () => {
    expect([...shipped].filter((id) => !(id in DESKTOP_APPS)).sort(), "unclassified app").toEqual([]);
    expect(Object.keys(DESKTOP_APPS).filter((id) => !shipped.has(id)).sort(), "classified but not shipped").toEqual([]);
  });

  it("pins the engine apps and the cloud-only apps", () => {
    const by = (s: string) => Object.keys(DESKTOP_APPS).filter((id) => DESKTOP_APPS[id]!.surface === s).sort();
    expect(by("engine")).toEqual(["project-interview", "team"]);
    expect(by("pipeline")).toEqual(["needs-you", "pipeline", "roles", "runs"]);
    expect(by("developer_api")).toEqual(["developer"]);
    expect(by("memory")).toEqual(["memory"]);
    expect(by("sitekit")).toEqual(["site-review"]);
    expect(by("vercel")).toEqual(["vercel"]);
    expect(by("compute")).toEqual(["compute"]);
    expect(by("always")).toEqual(["account", "budget-billing", "heritage", "model-key", "onboarding", "repos", "runners", "themes"]);
  });
});

describe("onboarding steps", () => {
  it("covers exactly the engine and pipeline steps in the code", () => {
    const engine = [...read("packages/core/src/onboarding/engineTrack.ts").match(/ENGINE_STEPS = \[([^\]]*)\]/)![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    const pipeline = [...read("packages/core/src/onboarding/progress.ts").match(/ONBOARDING_STEPS = \[([^\]]*)\]/)![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(Object.keys(ONBOARDING_TRACK_STEPS.engine)).toEqual(engine);
    expect(Object.keys(ONBOARDING_TRACK_STEPS.pipeline)).toEqual(pipeline);
  });

  it("every engine step is engine; every pipeline step is hidden with the cloud", () => {
    for (const c of Object.values(ONBOARDING_TRACK_STEPS.engine)) expect(c.surface).toBe("engine");
    for (const c of Object.values(ONBOARDING_TRACK_STEPS.pipeline)) expect(c.surface).not.toBe("engine");
    expect(ONBOARDING_TRACK_STEPS.pipeline.pay!.surface).toBe("hosted_plans");
  });
});

describe("API route modules", () => {
  const dir = join(repo, "packages/api/src/routes");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -3));

  it("classifies every module and nothing else", () => {
    expect(files.filter((f) => !(f in API_MODULES)).sort(), "unclassified module: add it to API_MODULES").toEqual([]);
    expect(Object.keys(API_MODULES).filter((f) => !files.includes(f)).sort(), "classified but missing").toEqual([]);
  });

  it("a module declares operations exactly when it is not a helper", () => {
    for (const f of files) {
      const hasOps = /operationId/.test(readFileSync(join(dir, `${f}.ts`), "utf8"));
      expect(hasOps, `${f}: operationId present`).toBe(API_MODULES[f] !== "helper");
    }
  });
});

describe("apps/web route files", () => {
  const entries = read("apps/web/app/api/ROUTES.allowlist").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));

  it("classifies every allowlist entry", () => {
    expect(entries.length).toBeGreaterThan(100);
    expect(entries.filter((e) => classifyWebRoute(e) === undefined), "unclassified route: add a rule").toEqual([]);
  });

  it("has no dead rule: every rule matches at least one entry", () => {
    for (const rule of WEB_ROUTE_RULES) expect(entries.some((e) => classifyWebRoute(e) === rule), rule.match).toBe(true);
  });

  it("pins the cloud-only and shared entries the design calls out", () => {
    const s = (e: string) => classifyWebRoute(e)!.surface;
    expect(s("runner/plane-push-token/route.ts")).toBe("pipeline");
    expect(s("runner/plane-merge-claim/route.ts")).toBe("pipeline");
    expect(s("runner/deploy-order-claim/route.ts")).toBe("pipeline");
    for (const finish of ["plane-push-report", "plane-merge-report", "deploy-order-report"]) expect(s(`runner/${finish}/route.ts`), finish).toBe("always");
    expect(s("runner/memory-proposals/route.ts")).toBe("memory");
    expect(s("runner/memory-sync/route.ts")).toBe("memory");
    expect(s("v1/memory/repos/[id]/restore/route.ts")).toBe("memory");
    expect(s("runner/app-publish/route.ts")).toBe("apps");
    expect(s("runners/approvals/route.ts")).toBe("pipeline");
    expect(s("runners/runs/[id]/approve/route.ts")).toBe("pipeline");
    expect(s("runners/repos/[id]/sandbox-allowances/route.ts")).toBe("pipeline");
    expect(s("v1/assistant/messages/route.ts")).toBe("assistant");
    expect(s("branding/partner/route.ts")).toBe("partners");
    expect(s("gh-proxy/[...path]/route.ts")).toBe("pipeline");
    expect(s("cron/api-sweep/route.ts")).toBe("developer_api");
    expect(s("runners/[id]/pause/route.ts")).toBe("always");
    for (const e of ["rank", "labels", "sandbox-commands", "plan-consent"]) expect(s(`runners/[id]/${e}/route.ts`), e).toBe("pipeline");
    for (const e of ["runners/[id]/check/route.ts", "runners/[id]/repos/route.ts", "runners/revoke-all/route.ts"]) expect(s(e), e).toBe("always");
    expect(s("runner/engine/events/route.ts")).toBe("engine");
    expect(s("stripe/webhook/route.ts")).toBe("always");
    for (const e of ["runner/claim/route.ts", "runner/runs/[id]/done/route.ts", "github/webhook/route.ts", "v1/[...path]/route.ts"]) {
      expect(classifyWebRoute(e)!.gate, e).toBe("content");
    }
  });

  it("files nothing shared under engine: these runner routes are the engine product's alone", () => {
    const engine = entries.filter((e) => /^(runner|runners)\//.test(e) && classifyWebRoute(e)!.surface === "engine");
    const allowed = /^(runner\/(engine|machine-login|setup|github-identity)\/|runner\/machine-job\/\[job_id\]\/(carry|twin-create-progress)\/|runners\/\[id\]\/(claude|gh)-|runners\/repos\/(picker|\[id\]\/(move|place|remove|switch))\/)/;
    expect(engine.filter((e) => !allowed.test(e))).toEqual([]);
    for (const e of ["runner/register/route.ts", "runner/device/start/route.ts", "runner/hello/route.ts", "runner/heartbeat/route.ts", "runner/claim/route.ts", "runner/revoke/route.ts", "runner/wake/route.ts", "runner/git-ticket/route.ts", "runner/machine-job/claim/route.ts", "runner/machine-job/[job_id]/progress/route.ts", "runners/route.ts", "runners/registration-codes/route.ts", "runners/provisioning-tokens/route.ts"]) {
      expect(classifyWebRoute(e)!.surface, e).toBe("always");
    }
    for (const p of ["app/link/", "app/install.sh/"]) expect(WEB_PAGES[p]!.surface, p).toBe("always");
  });

  it("every cron route file has a cron entry, and the schedule in vercel.json matches", () => {
    const fromRoutes = entries.filter((e) => e.startsWith("cron/")).map((e) => e.split("/")[1]).sort();
    expect(fromRoutes).toEqual(Object.keys(CRONS).sort());
    const scheduled = Object.values((JSON.parse(read("apps/web/vercel.json")) as { schedules: Record<string, { path: string }> }).schedules).map((c) => c.path.replace("/api/cron/", "")).sort();
    expect(scheduled).toEqual(Object.keys(CRONS).sort());
  });

  it("the two settle crons carry the never-gate marker and nothing else does", () => {
    const marked = WEB_ROUTE_RULES.filter((r) => r.neverGate).map((r) => r.match).sort();
    expect(marked).toEqual(["cron/compute-settle-sweep/", "cron/run-action-sweep/"]);
  });

  it("crons: 3 always run, 7 are skipped per account, 2 settle and are never gated", () => {
    const kinds = Object.values(CRONS).map((c) => c.kind);
    expect(kinds.filter((k) => k === "always")).toHaveLength(3);
    expect(kinds.filter((k) => k === "gated")).toHaveLength(7);
    expect(kinds.filter((k) => k === "settle")).toHaveLength(2);
  });

  it("every page carrying a surface exists", () => {
    for (const p of Object.keys(WEB_PAGES)) expect(existsSync(join(repo, "apps/web", p)), p).toBe(true);
  });
});

describe("plans", () => {
  it("pins the engine, shared and hosted plans", () => {
    expect(PLANS["engine-plan"]!.surface).toBe("engine");
    expect(PLANS["billing-portal-and-invoices"]!.surface).toBe("always");
    for (const k of ["hosted-plan-starter", "hosted-plan-team", "hosted-plan-scale", "model-and-compute-budgets"]) expect(PLANS[k]!.surface).toBe("hosted_plans");
    expect(PLANS["runner-plan"]!.surface).toBe("pipeline");
  });
});

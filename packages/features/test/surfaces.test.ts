import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PRODUCT_NAMES,
  SURFACES,
  SURFACE_KEYS,
  isSurfaceKey,
  isSurfaceOn,
  normalizeDeployEnv,
  productName,
  productProfile,
  resolveSurfaces,
} from "../src/surfaces.js";

const CLOUD_ONLY = SURFACE_KEYS.filter((k) => k !== "engine");

describe("the surface catalogue", () => {
  it("has exactly the frozen key list, one entry per key, in the same order", () => {
    expect([...SURFACE_KEYS]).toEqual(["engine", "pipeline", "assistant", "memory", "sitekit", "partners", "vercel", "developer_api", "hosted_plans", "compute", "labs", "engine_assistant", "apps", "app_market", "machines"]);
    expect(SURFACES.map((s) => s.key)).toEqual([...SURFACE_KEYS]);
  });

  it("only engine is always on, and it is on in every environment", () => {
    expect(SURFACES.filter((s) => s.alwaysOn).map((s) => s.key)).toEqual(["engine"]);
    expect(SURFACES[0]!.defaults).toEqual({ production: true, staging: true, dev: true });
  });

  it("every non-engine surface except apps and machines is off in production and on in staging and dev", () => {
    for (const s of SURFACES.filter((e) => e.key !== "engine" && e.key !== "apps" && e.key !== "machines")) expect(s.defaults).toEqual({ production: false, staging: true, dev: true });
  });

  it("labels and descriptions are plain words, never the internal key", () => {
    for (const s of SURFACES) {
      expect(s.label).not.toBe(s.key);
      expect(s.label).not.toMatch(/_/);
      expect(s.description.length).toBeGreaterThan(10);
    }
  });

  it("engine_assistant is off in production and on in staging and dev; the Console (engine) is on in all three", () => {
    const flag = (key: string, env: string) => resolveSurfaces({ deployEnv: env }).find((s) => s.key === key)!.on;
    expect(["production", "staging", "dev"].map((e) => flag("engine_assistant", e))).toEqual([false, true, true]);
    expect(["production", "staging", "dev"].map((e) => flag("engine", e))).toEqual([true, true, true]);
    expect(isSurfaceOn("engine_assistant")).toBe(false);
    expect(isSurfaceOn("engine_assistant", { deployEnv: "staging" })).toBe(true);
    expect(isSurfaceOn("engine_assistant", { deployEnv: "production", accountRows: [{ surfaceKey: "engine_assistant", state: "on" }] })).toBe(true);
  });

  it("labs is off in production and on in staging and dev", () => {
    const labs = (env: string) => resolveSurfaces({ deployEnv: env }).find((s) => s.key === "labs")!.on;
    expect([labs("production"), labs("staging"), labs("dev")]).toEqual([false, true, true]);
  });

  // FA-01.1 (D#473): Forge needs workspace apps, so `apps` is on everywhere; the marketplace waits for review staffing.
  it("FA-01.1: apps is on and app_market is off in production, and every other cloud key is off, with no stored rows", () => {
    for (const env of ["production", "staging", "dev"]) {
      const on = resolveSurfaces({ deployEnv: env }).filter((s) => s.on).map((s) => s.key);
      if (env === "production") expect(on).toEqual(["engine", "apps", "machines"]);
      else expect(on).toEqual([...SURFACE_KEYS]);
    }
    const prod = resolveSurfaces({ deployEnv: "production" });
    expect(prod.find((s) => s.key === "app_market")).toMatchObject({ on: false, source: "default" });
    expect(prod.find((s) => s.key === "apps")).toMatchObject({ on: true, source: "default" });
  });

  it("apps and app_market can each be switched off or on per account and per environment", () => {
    const row = (surfaceKey: string, state: string) => [{ surfaceKey, state }];
    expect(isSurfaceOn("apps", { deployEnv: "production", accountRows: row("apps", "off") })).toBe(false);
    expect(isSurfaceOn("apps", { deployEnv: "production", environmentRows: row("apps", "off") })).toBe(false);
    expect(isSurfaceOn("app_market", { deployEnv: "production", accountRows: row("app_market", "on") })).toBe(true);
  });

  it("isSurfaceKey rejects unknown and non-string values", () => {
    expect(isSurfaceKey("pipeline")).toBe(true);
    for (const v of ["", "Pipeline", "__proto__", "toString", null, undefined, 3]) expect(isSurfaceKey(v)).toBe(false);
  });
});

describe("normalizeDeployEnv", () => {
  it("passes staging and dev through and sends everything else to production", () => {
    expect(normalizeDeployEnv("staging")).toBe("staging");
    expect(normalizeDeployEnv(" DEV ")).toBe("dev");
    for (const v of ["production", "prod", "stagin", "", null, undefined, "preview"]) expect(normalizeDeployEnv(v)).toBe("production");
  });
});

describe("resolveSurfaces: the default when no setting exists", () => {
  it("with no input at all, only the engine and apps are on (the production default)", () => {
    const on = resolveSurfaces().filter((s) => s.on).map((s) => s.key);
    expect(on).toEqual(["engine", "apps", "machines"]);
    for (const s of resolveSurfaces()) expect(s.source).toBe(s.key === "engine" ? "always_on" : "default");
  });

  it("staging and dev default to everything on", () => {
    for (const env of ["staging", "dev"]) expect(resolveSurfaces({ deployEnv: env }).every((s) => s.on)).toBe(true);
  });

  it("a mis-set deploy env fails closed to the production default", () => {
    expect(resolveSurfaces({ deployEnv: "stagin" }).filter((s) => s.on).map((s) => s.key)).toEqual(["engine", "apps", "machines"]);
  });

  it("isSurfaceOn: unknown keys are off whatever the rows say", () => {
    expect(isSurfaceOn("nope", { deployEnv: "dev" })).toBe(false);
    expect(isSurfaceOn("__proto__", { environmentRows: [{ surfaceKey: "__proto__", state: "on" }] })).toBe(false);
    expect(isSurfaceOn("engine")).toBe(true);
    expect(isSurfaceOn("pipeline")).toBe(false);
    expect(isSurfaceOn("pipeline", { deployEnv: "staging" })).toBe(true);
  });
});

describe("resolveSurfaces: layering", () => {
  it("an environment row beats the default, and an account row beats the environment row", () => {
    const envOn = [{ surfaceKey: "pipeline", state: "on" }];
    expect(isSurfaceOn("pipeline", { environmentRows: envOn })).toBe(true);
    expect(resolveSurfaces({ environmentRows: envOn }).find((s) => s.key === "pipeline")!.source).toBe("environment");
    expect(isSurfaceOn("pipeline", { environmentRows: envOn, accountRows: [{ surfaceKey: "pipeline", state: "off" }] })).toBe(false);
    expect(isSurfaceOn("pipeline", { accountRows: [{ surfaceKey: "pipeline", state: "on" }] })).toBe(true);
    expect(isSurfaceOn("memory", { accountRows: [{ surfaceKey: "pipeline", state: "on" }] })).toBe(false);
  });

  it("an environment row can turn a staging default off", () => {
    expect(isSurfaceOn("sitekit", { deployEnv: "staging", environmentRows: [{ surfaceKey: "sitekit", state: "off" }] })).toBe(false);
  });

  it("engine cannot be turned off at any level", () => {
    const off = [{ surfaceKey: "engine", state: "off" }];
    expect(isSurfaceOn("engine", { environmentRows: off, accountRows: off })).toBe(true);
  });

  it("a row with a state other than on/off is ignored and falls through", () => {
    expect(isSurfaceOn("pipeline", { environmentRows: [{ surfaceKey: "pipeline", state: "ON" }, { surfaceKey: "pipeline", state: "" }] })).toBe(false);
    expect(isSurfaceOn("pipeline", { deployEnv: "dev", accountRows: [{ surfaceKey: "pipeline", state: "maybe" }] })).toBe(true);
  });

  it("the last row for a key wins", () => {
    const rows = [{ surfaceKey: "memory", state: "on" }, { surfaceKey: "memory", state: "off" }];
    expect(isSurfaceOn("memory", { deployEnv: "dev", environmentRows: rows })).toBe(false);
  });

  it("duplicate rows for one key resolve deterministically to the last one (the stored step must still keep one row per key)", () => {
    const rows = [{ surfaceKey: "memory", state: "off" }, { surfaceKey: "memory", state: "on" }];
    expect(isSurfaceOn("memory", { environmentRows: rows })).toBe(true);
    expect(isSurfaceOn("memory", { environmentRows: [...rows].reverse() })).toBe(false);
  });

  it("returns one result per catalogue key", () => {
    expect(resolveSurfaces().map((s) => s.key)).toEqual([...SURFACE_KEYS]);
  });
});

describe("product profile and name", () => {
  it("is the engine workspace while any cloud surface is off", () => {
    expect(productProfile()).toBe("engine_workspace");
    expect(productName()).toBe("fulcrumaxe cloud");
    const allButOne = CLOUD_ONLY.slice(1).map((k) => ({ surfaceKey: k, state: "on" }));
    expect(productProfile({ environmentRows: allButOne })).toBe("engine_workspace");
  });

  it("is the cloud once every surface is on", () => {
    expect(productProfile({ deployEnv: "staging" })).toBe("cloud");
    expect(productName({ environmentRows: CLOUD_ONLY.map((k) => ({ surfaceKey: k, state: "on" })) })).toBe("fulcrumaxe cloud");
  });

  it("ignores account overrides: one beta account never renames the product", () => {
    const accountRows = CLOUD_ONLY.map((k) => ({ surfaceKey: k, state: "on" }));
    expect(productProfile({ accountRows } as never)).toBe("engine_workspace");
  });

  it("pins the names", () => {
    expect(PRODUCT_NAMES).toEqual({ engine_workspace: "fulcrumaxe cloud", cloud: "fulcrumaxe cloud", machines: "Fulcrumaxe Workspaces" });
  });
});

describe("the product names stay in step with the branding value", () => {
  it("both names are the ones packages/design/src/brand.ts serves", () => {
    const brand = readFileSync(new URL("../../design/src/brand.ts", import.meta.url), "utf8");
    expect(PRODUCT_NAMES.engine_workspace).toBe(PRODUCT_NAMES.cloud);
    expect(brand).toContain(`PRODUCT_NAME_CLOUD = "${PRODUCT_NAMES.cloud}"`);
  });
});

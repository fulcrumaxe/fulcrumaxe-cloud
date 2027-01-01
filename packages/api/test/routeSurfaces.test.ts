import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { API_MODULES } from "@fx/features/src/surfaceClassification.js";
import { SURFACE_KEYS } from "@fx/features/src/surfaces.js";
import { ROUTES } from "../src/routes/index.js";
import { bodySurface, OPERATION_SURFACES, PER_OPERATION_OVERRIDES, surfaceOfOperation } from "../src/routeSurfaces.js";

const here = dirname(fileURLToPath(import.meta.url));
const routesDir = join(here, "..", "src", "routes");

/**
 * The number of operations in the registry when this map was written. The design note counted 277 at an
 * earlier commit; the registry has grown since. Adding or removing a route changes this number on purpose:
 * the person doing it must classify the operation in `routeSurfaces.ts` and bump it here.
 */
const EXPECTED_OPERATION_COUNT = 308;

const registryIds = ROUTES.map((r) => r.operationId);

// Operations added after the count above was last bumped, one per line so a later PR adds lines instead of editing one.
const ADDED_APP_OPERATIONS = [
  "approveAppVersion",
  "callAppBridge",
  "checkWorkItemAgain",
  "cancelAccountDeletion",
  "confirmAppEngineCommand",
  "deleteApp",
  "disconnectAllAccount",
  "deleteWallpaper",
  "exportAccountData",
  "exportRuns",
  "fileVerifyJudgementBugWorkItem",
  "judgeVerifyPointWorkItem",
  "getAppModelLimits",
  "generateWallpaper",
  "getEngineRepo",
  "getMemorySyncStatus",
  "getWallpaperImage",
  "installApp",
  "keepMemoryRemovedOnServer",
  "listAppAudit",
  "listAppBridgeCalls",
  "listApps",
  "listWallpapers",
  "markReceiptReviewed",
  "rejectAppVersion",
  "requestAccountDeletion",
  "revokeAppScope",
  "setAppModelLimits",
  "retryServerPublicAddress",
  "startVercelSignIn",
  "uninstallApp",
  "listMachineLicences",
  "createMachineLicenceCheckout",
  "createMachineLicenceInstallation",
];
const TOTAL_OPERATION_COUNT = EXPECTED_OPERATION_COUNT + ADDED_APP_OPERATIONS.length;

describe("routeSurfaces inventory: every operation is classified, nothing stale", () => {
  it("engine_assistant has no route yet (the Console chat is phase 2); a route mapped to it later is refused while the surface is off", () => {
    expect(registryIds.filter((id) => surfaceOfOperation(id) === "engine_assistant")).toEqual([]);
    expect(SURFACE_KEYS).toContain("engine_assistant");
  });

  it("the registry has the expected number of operations, each id once", () => {
    expect(registryIds).toHaveLength(TOTAL_OPERATION_COUNT);
    expect(new Set(registryIds).size).toBe(TOTAL_OPERATION_COUNT);
  });

  it("every added operation is in the registry", () => {
    for (const id of ADDED_APP_OPERATIONS) expect(registryIds, id).toContain(id);
  });

  it("every registry operation has an entry (an unclassified route would be refused, so it must not ship)", () => {
    const missing = registryIds.filter((id) => surfaceOfOperation(id) === undefined);
    expect(missing).toEqual([]);
  });

  it("no entry names an operation that is not in the registry", () => {
    const known = new Set(registryIds);
    const stale = Object.keys(OPERATION_SURFACES).filter((id) => !known.has(id));
    expect(stale).toEqual([]);
    expect(Object.keys(OPERATION_SURFACES)).toHaveLength(TOTAL_OPERATION_COUNT);
  });

  it("every value is a catalogue surface key or `always`", () => {
    const keys = new Set<string>([...SURFACE_KEYS, "always"]);
    for (const [id, surface] of Object.entries(OPERATION_SURFACES)) expect(keys.has(surface), `${id}: ${surface}`).toBe(true);
  });

  it("an id that is not in the map is unclassified, including names on the object prototype", () => {
    expect(surfaceOfOperation("noSuchOperation")).toBeUndefined();
    expect(surfaceOfOperation("toString")).toBeUndefined();
    expect(surfaceOfOperation("__proto__")).toBeUndefined();
    expect(surfaceOfOperation("")).toBeUndefined();
  });
});

describe("routeSurfaces agrees with the module classification (reuse, not reclassification)", () => {
  // operationId literals per route module file. Operations a module declares through a shared helper have no literal and are
  // covered by the inventory above.
  const idsByModule = new Map<string, string[]>();
  for (const file of readdirSync(routesDir).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(join(routesDir, file), "utf8");
    const ids = [...text.matchAll(/operationId:\s*["']([A-Za-z0-9_]+)["']/g)].map((m) => m[1]!);
    if (ids.length > 0) idsByModule.set(file.slice(0, -3), ids);
  }

  it("finds the operations of most modules by source, so the cross-check is not vacuous", () => {
    const found = [...idsByModule.values()].reduce((n, ids) => n + ids.length, 0);
    expect(found).toBeGreaterThan(250);
  });

  it("every module that declares operations is classified in API_MODULES", () => {
    for (const mod of idsByModule.keys()) expect(Object.hasOwn(API_MODULES, mod), mod).toBe(true);
  });

  it("each operation has its module's class, except the named overrides", () => {
    for (const [mod, ids] of idsByModule) {
      const cls = API_MODULES[mod];
      if (cls === undefined || cls === "helper") continue;
      for (const id of ids) {
        const got = surfaceOfOperation(id);
        const override = PER_OPERATION_OVERRIDES[id];
        if (override !== undefined) {
          expect(got, `${id} override`).toBe(override);
        } else if (cls.surface === "always") {
          // Shared plumbing: reachable by every product. `engine` is the same promise (that surface cannot be turned off).
          expect(got === "always" || got === "engine", `${mod}.${id}: ${String(got)}`).toBe(true);
        } else {
          expect(got, `${mod}.${id}`).toBe(cls.surface);
        }
      }
    }
  });

  it("every override sits in an `always` module and names a real operation", () => {
    for (const [id, surface] of Object.entries(PER_OPERATION_OVERRIDES)) {
      expect(registryIds).toContain(id);
      expect(surfaceOfOperation(id)).toBe(surface);
      const mod = [...idsByModule].find(([, ids]) => ids.includes(id))?.[0];
      const cls = mod === undefined ? undefined : API_MODULES[mod];
      expect(cls !== undefined && cls !== "helper" && cls.surface === "always", id).toBe(true);
    }
  });

  it("the engine modules' operations are all `engine`", () => {
    for (const [mod, ids] of idsByModule) {
      const cls = API_MODULES[mod];
      if (cls === undefined || cls === "helper" || cls.surface !== "engine") continue;
      for (const id of ids) expect(surfaceOfOperation(id), id).toBe("engine");
    }
  });
});

describe("bodySurface: the two body-dependent routes", () => {
  it("checkout: the engine plan needs nothing extra; every other plan needs hosted_plans", () => {
    expect(bodySurface("createCheckoutSession", { plan: "engine" })).toBeUndefined();
    for (const plan of ["starter", "team", "scale", "enterprise", "", "ENGINE", "engine "]) {
      expect(bodySurface("createCheckoutSession", { plan }), plan).toBe("hosted_plans");
    }
  });

  it("checkout: a missing or malformed body is treated as a hosted plan, never as engine", () => {
    for (const body of [undefined, null, "engine", 5, [], {}, { plan: 1 }, { plan: null }, { plan: ["engine"] }]) {
      expect(bodySurface("createCheckoutSession", body), JSON.stringify(body)).toBe("hosted_plans");
    }
  });

  it("onboarding track: engine needs nothing extra; pipeline (or anything else) needs the pipeline surface", () => {
    expect(bodySurface("putOnboardingTrack", { track: "engine" })).toBeUndefined();
    expect(bodySurface("putOnboardingTrack", { track: "pipeline" })).toBe("pipeline");
    for (const body of [undefined, null, {}, { track: "other" }, { track: ["engine"] }]) {
      expect(bodySurface("putOnboardingTrack", body), JSON.stringify(body)).toBe("pipeline");
    }
  });

  it("no other operation has a body requirement", () => {
    for (const id of registryIds) {
      if (id === "createCheckoutSession" || id === "putOnboardingTrack") continue;
      expect(bodySurface(id, { plan: "starter", track: "pipeline" }), id).toBeUndefined();
    }
  });

  it("files connecting a runner with a device code as shared, never as the engine's alone", () => {
    expect(API_MODULES.runnerDevice).toMatchObject({ surface: "always" });
    for (const op of ["approveRunnerDeviceCode", "denyRunnerDeviceCode", "lookupRunnerDeviceCode"]) expect(OPERATION_SURFACES[op], op).toBe("always");
  });
});

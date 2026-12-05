// apps/workspace/test/surfaces-shell.test.mjs
//
// D#893 PR-8a: the shell takes the product areas ("surfaces") an account has from /api/entitlements/me and
// never decides on its own. An app whose surface is off (an `app.<id>` Deny with reason `surface_off`) is
// absent from the app registry, so no launcher, palette, dock, icon or open() can reach it. An all-on
// account is unchanged, and a failed read never shows an off surface.

import { afterEach, describe, expect, it, vi } from "vitest";

function install(reply) {
  const window_ = { addEventListener() {}, removeEventListener() {} };
  global.window = window_;
  global.document = { readyState: "complete", addEventListener() {}, removeEventListener() {} };
  global.location = { protocol: "https:", host: "example.test", hostname: "example.test" };
  global.WebSocket = vi.fn(function FakeWebSocket() {});
  global.fetch = vi.fn((url) => {
    const u = String(url);
    if (u.includes("/api/entitlements/me")) {
      if (reply === null) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(reply) });
    }
    if (u.includes("/api/mode")) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ mode: "cloud", features: { liveEntitlements: false } }) });
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
  });
  return window_;
}

async function boot(reply) {
  const w = install(reply);
  await import("../shell/core/app-registry.js");
  await import("../shell/core/entitlements.js");
  for (const id of ["runners", "team", "themes", "pipeline", "memory", "developer"]) w.FULCApps.register(id, { title: id });
  await w.FULCEntitlements.init();
  return w;
}

const ENGINE_ONLY = {
  default: "allow",
  surfaces: { engine: true, pipeline: false, memory: false, developer_api: false },
  entitlements: {
    "app.pipeline": { type: "Deny", reason: "surface_off", surface: "pipeline" },
    "app.memory": { type: "Deny", reason: "surface_off", surface: "memory" },
    "app.developer": { type: "Deny", reason: "surface_off", surface: "developer_api" },
  },
};

afterEach(() => {
  for (const k of ["window", "document", "location", "WebSocket", "fetch"]) delete global[k];
  vi.resetModules();
});

describe("shell surfaces: engine-only account", () => {
  it("drops every app of an off surface from the registry readers and from get()", async () => {
    const w = await boot(ENGINE_ONLY);
    expect(w.FULCApps.ids().sort()).toEqual(["runners", "team", "themes"]);
    for (const id of ["pipeline", "memory", "developer"]) {
      expect(w.FULCApps.get(id)).toBeNull();
      expect(w.FULCApps.isRegistered(id)).toBe(false);
    }
    expect(w.FULCApps.visible().map((a) => a.id).sort()).toEqual(["runners", "team", "themes"]);
    expect(w.FULCApps.launchable().map((a) => a.id).sort()).toEqual(["runners", "team", "themes"]);
    expect(w.FULCApps.search("pipeline")).toEqual([]);
  });

  it("FULCSurfaces.on follows the server map; engine is always on; unknown keys are off", async () => {
    const w = await boot(ENGINE_ONLY);
    expect(w.FULCSurfaces.on("engine")).toBe(true);
    expect(w.FULCSurfaces.on("pipeline")).toBe(false);
    expect(w.FULCSurfaces.on("no_such_surface")).toBe(false);
  });

  it("a later patch that turns a surface off removes the app; removing the Deny never re-adds it before a reload", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true, pipeline: true, memory: true }, entitlements: {} });
    expect(w.FULCApps.ids()).toContain("pipeline");
    w.FULCEntitlements._applyPatch([{ op: "add", path: "/app.pipeline", value: { type: "Deny", reason: "surface_off" } }]);
    expect(w.FULCApps.ids()).not.toContain("pipeline");
    expect(w.FULCApps.ids()).toContain("memory");
    w.FULCEntitlements._applyPatch([{ op: "remove", path: "/app.pipeline" }]);
    expect(w.FULCApps.ids()).not.toContain("pipeline");
  });
});

describe("shell surfaces: all-on and failed reads", () => {
  it("an all-on account keeps every app", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true, pipeline: true, memory: true, developer_api: true }, entitlements: {} });
    expect(w.FULCApps.ids().sort()).toEqual(["developer", "memory", "pipeline", "runners", "team", "themes"]);
    expect(w.FULCSurfaces.on("pipeline")).toBe(true);
  });

  it("an old server with no surfaces map changes nothing about the app list, and reads every non-engine surface as off", async () => {
    const w = await boot({ default: "allow", entitlements: {} });
    expect(w.FULCApps.ids()).toHaveLength(6);
    expect(w.FULCSurfaces.on("pipeline")).toBe(false);
  });

  it("a failed read never turns a surface on", async () => {
    const w = await boot(null);
    expect(w.FULCSurfaces.on("pipeline")).toBe(false);
    expect(w.FULCEntitlements.can("app.pipeline")).toBe(false);
  });

  it("a non-surface Deny (plan) keeps the app in the registry as before", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true }, entitlements: { "app.memory": { type: "Deny", reason: "plan" } } });
    expect(w.FULCApps.ids()).toContain("memory");
  });
});

describe("shell surfaces: a later answer fully replaces the earlier one", () => {
  const answer = (reply) => {
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(reply) }));
  };

  it("an answer without a surfaces map after one with it leaves the flags unknown", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true, pipeline: true }, entitlements: {} });
    expect(w.FULCSurfaces.on("pipeline")).toBe(true);
    answer({ default: "allow", entitlements: {} });
    await w.FULCEntitlements._refetch();
    expect(w.FULCSurfaces._flags).toBeNull();
    expect(w.FULCSurfaces.on("pipeline")).toBe(false);
    expect(w.FULCSurfaces.on("engine")).toBe(true);
  });

  it("an error-shaped or non-object map also fails closed", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true, pipeline: true }, entitlements: {} });
    for (const bad of [{ error: "boom" }, { surfaces: [] }, { surfaces: "x" }, null]) {
      w.FULCSurfaces._apply({ pipeline: true });
      answer(bad);
      await w.FULCEntitlements._refetch();
      expect(w.FULCSurfaces._flags).toBeNull();
    }
  });

  it("a fresh answer that allows clears an earlier Deny and default", async () => {
    const w = await boot({ default: "deny", surfaces: { engine: true }, entitlements: { "app.memory": { type: "Deny", reason: "plan" } } });
    expect(w.FULCEntitlements.can("app.memory")).toBe(false);
    answer({ default: "allow", surfaces: { engine: true }, entitlements: {} });
    await w.FULCEntitlements._refetch();
    expect(w.FULCEntitlements.can("app.memory")).toBe(true);
    expect(w.FULCEntitlements.decision("app.memory").type).toBe("Allow");
  });

  it("account switch: the new account's answer replaces the old one entirely", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true, pipeline: true, memory: true }, entitlements: { "app.team": { type: "Deny", reason: "plan" } } });
    answer({ default: "allow", surfaces: { engine: true, memory: true }, entitlements: { "app.runners": { type: "Deny", reason: "plan" } } });
    await w.FULCEntitlements._refetch();
    expect(w.FULCSurfaces.on("pipeline")).toBe(false);
    expect(w.FULCSurfaces.on("memory")).toBe(true);
    expect(w.FULCEntitlements.can("app.team")).toBe(true);
    expect(w.FULCEntitlements.can("app.runners")).toBe(false);
  });

  it("a default the new answer lacks is cleared (_defaultType)", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true }, entitlements: {} });
    expect(w.FULCEntitlements.decision("app.memory").type).toBe("Allow");
    answer({ surfaces: { engine: true }, entitlements: {} });
    await w.FULCEntitlements._refetch();
    expect(w.FULCEntitlements._defaultType).toBeNull();
    expect(w.FULCEntitlements.decision("app.memory")).toEqual({ type: "Deny", reason: "unknown" });
  });

  it("a non-empty answer notifies listeners once, an empty one once too", async () => {
    const w = await boot({ default: "allow", surfaces: { engine: true }, entitlements: {} });
    const seen = vi.fn();
    w.FULCEntitlements.onChange(seen);
    answer({ default: "allow", surfaces: { engine: true }, entitlements: { "app.team": { type: "Deny", reason: "plan" } } });
    await w.FULCEntitlements._refetch();
    expect(seen).toHaveBeenCalledTimes(1);
    answer({ default: "allow", surfaces: { engine: true }, entitlements: {} });
    await w.FULCEntitlements._refetch();
    expect(seen).toHaveBeenCalledTimes(2);
  });
});

describe("shell surfaces: a failed refetch fails closed", () => {
  const ALL = { default: "allow", surfaces: { engine: true, pipeline: true }, entitlements: {} };
  const refetchWith = async (w, f) => {
    global.fetch = vi.fn(f);
    await w.FULCEntitlements._refetch();
  };

  it("a 500, a network error and a non-JSON body each read every non-engine surface as off", async () => {
    const cases = [
      () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }),
      () => Promise.reject(new TypeError("network down")),
      () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("bad json")) }),
    ];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const failing of cases) {
      const w = await boot(ALL);
      expect(w.FULCSurfaces.on("pipeline")).toBe(true);
      await refetchWith(w, failing);
      expect(w.FULCSurfaces._flags).toBeNull();
      expect(w.FULCSurfaces.on("pipeline")).toBe(false);
      expect(w.FULCSurfaces.on("engine")).toBe(true);
      vi.resetModules();
    }
  });

  it("a 401 leaves the earlier answer as it was", async () => {
    const w = await boot(ALL);
    await refetchWith(w, () => Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({}) }));
    expect(w.FULCSurfaces.on("pipeline")).toBe(true);
  });
});

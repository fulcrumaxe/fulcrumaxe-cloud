// apps/workspace/test/boot-no-writes.test.mjs
//
// Booting the signed-in shell must not write: the stored theme is re-applied without POSTing /api/preferences, and the
// boot report goes to /api/rum once per tab session. A deliberate theme change still persists.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CORE = join(dirname(fileURLToPath(import.meta.url)), "..", "shell", "core");

vi.mock("../shell/core/theme-effects.js", () => ({ FULCEffects: { apply() {} } }));
vi.mock("../shell/core/theme-layout.js", () => ({ FULCLayout: { apply() {} } }));
vi.mock("../shell/core/storage-ns.js", () => ({ getNamespace: () => "ns", getItem: () => null, setItem: () => true }));
vi.mock("../shell/core/preferences-store.js", () => ({ readStoredPreferences: () => ({ experience: "nord" }), storePreference: () => true }));

function installBrowser(calls) {
  vi.stubGlobal("document", {
    documentElement: { style: { setProperty() {} } },
    body: { dataset: {}, setAttribute() {} },
    dispatchEvent() {},
    addEventListener() {},
    fonts: { add() {} },
  });
  vi.stubGlobal("window", {});
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  vi.stubGlobal("CustomEvent", class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } });
  vi.stubGlobal("FontFace", class { load() { return Promise.resolve(this); } });
  vi.stubGlobal("fetch", async (url, init) => {
    calls.push({ url: String(url), method: (init && init.method) || "GET" });
    const m = String(url).match(/^core\/themes\/(.+)\.json$/);
    const body = m ? readFileSync(join(CORE, "themes", m[1] + ".json"), "utf8") : "{}";
    return { ok: true, json: async () => JSON.parse(body), text: async () => "" };
  });
}

describe("theme re-apply", () => {
  let calls;
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    calls = [];
    installBrowser(calls);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const prefWrites = () => calls.filter((c) => c.url === "/api/preferences" && c.method === "POST");

  it("boot (init, apply with persist:false, applyLegacy) sends no POST /api/preferences", async () => {
    const { FULCTheme } = await import("../shell/core/theme-manager.js");
    await FULCTheme.init();
    await FULCTheme.apply("nord", { persist: false });
    await FULCTheme.applyLegacy("dark");
    expect(prefWrites()).toEqual([]);
  });

  it("a user theme change (apply with no options) still POSTs the choice", async () => {
    const { FULCTheme } = await import("../shell/core/theme-manager.js");
    await FULCTheme.init();
    await FULCTheme.apply("cyberpunk");
    expect(prefWrites()).toHaveLength(1);
  });

  it("preferences.js re-applies the stored theme with persist:false", () => {
    const src = readFileSync(join(CORE, "preferences.js"), "utf8");
    expect(src).toContain("FULCTheme.apply(prefs.experience, { persist: false })");
  });
});

describe("boot report", () => {
  let posts;
  let store;
  beforeEach(() => {
    vi.resetModules();
    posts = [];
    store = new Map();
    vi.stubGlobal("performance", { mark() {}, now: () => 5 });
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("fetch", (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return Promise.resolve({ ok: true }); });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const win = (sessionStorage) => vi.stubGlobal("window", { matchMedia: () => ({ matches: false }), sessionStorage });
  const tabStorage = () => ({ getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) });

  it("a reload in the same tab sends no second boot report; a new tab reports", async () => {
    win(tabStorage());
    let m = await import("../shell/core/boot-metrics.js");
    m.markDesktopReady();
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe("/api/rum");

    vi.resetModules(); // reload: fresh module state, same sessionStorage
    m = await import("../shell/core/boot-metrics.js");
    m.markDesktopReady();
    expect(posts).toHaveLength(1);

    store = new Map(); // new tab: empty sessionStorage
    vi.resetModules();
    m = await import("../shell/core/boot-metrics.js");
    m.markDesktopReady();
    expect(posts).toHaveLength(2);
  });

  it("sign-in then desktop in one tab both report once", async () => {
    win(tabStorage());
    let m = await import("../shell/core/boot-metrics.js");
    m.markSigninVisible();
    vi.resetModules();
    m = await import("../shell/core/boot-metrics.js");
    m.markDesktopReady();
    expect(posts.map((p) => p.body.marks[0].name)).toEqual(["boot:signin-visible", "boot:desktop-ready"]);
  });

  it("unavailable sessionStorage keeps today's behaviour (sends)", async () => {
    win({ getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } });
    const m = await import("../shell/core/boot-metrics.js");
    m.markDesktopReady();
    expect(posts).toHaveLength(1);
  });
});

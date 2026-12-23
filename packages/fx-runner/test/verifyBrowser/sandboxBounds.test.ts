import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { setPlaywrightLoader } from "../../src/verifyBrowser/loadPlaywright.js";
import { parseBase, resolveOpenPath } from "../../src/verifyBrowser/pin.js";
import { tmpRoot } from "../helpers/tmpRoot.js";

/**
 * D#6 P4a: each of the driver's own bounds on leaving the one origin, held on its own. A real browser cannot show which layer stopped a request, since several
 * would; here the driver is started on a stand-in for Playwright, which records what was asked of the browser and runs the hooks by hand.
 */
const BASE = "http://127.0.0.1:9";
const AWAY = "http://evil.example.test";

type Hook = (arg: object) => unknown;
const hooks: { route?: Hook; socket?: Hook; page?: Hook; paused?: Hook } = {};
const sent: Array<{ method: string; params: unknown }> = [];
let launched: { args: string[] };
let contextOptions: Record<string, unknown>;
let driver: PageDriver;
let jobDir: string;

beforeAll(async () => {
  const page = { on: () => undefined, mainFrame: () => null };
  const cdp = {
    on: (event: string, hook: Hook) => void (event === "Fetch.requestPaused" && (hooks.paused = hook)),
    send: async (method: string, params?: unknown) => void sent.push({ method, params }),
  };
  const context = {
    setDefaultTimeout: () => undefined,
    setDefaultNavigationTimeout: () => undefined,
    addInitScript: async () => undefined,
    route: async (_pattern: string, hook: Hook) => void (hooks.route = hook),
    routeWebSocket: async (_pattern: RegExp, hook: Hook) => void (hooks.socket = hook),
    on: (event: string, hook: Hook) => void (event === "page" && (hooks.page = hook)),
    newPage: async () => page,
    newCDPSession: async () => cdp,
  };
  const browser = { newContext: async (options: Record<string, unknown>) => ((contextOptions = options), context), close: async () => undefined };
  setPlaywrightLoader({ load: async () => ({ chromium: { launch: async (options: { args: string[] }) => ((launched = options), browser) } }), available: () => true });
  jobDir = mkdtempSync(path.join(tmpRoot(), "vb-bounds-"));
  driver = await launchDriver({ base: parseBase(BASE)!, executablePath: "/bin/false", jobDir, hostEnv: {}, onConsole: () => undefined });
});
afterAll(async () => {
  await driver.close();
  setPlaywrightLoader(undefined);
  rmSync(jobDir, { recursive: true, force: true });
});

describe("the driver's own bounds", () => {
  it("the request route refuses another origin and lets the base through", async () => {
    const tried = async (url: string) => {
      const done: string[] = [];
      const request = { url: () => url, method: () => "GET", isNavigationRequest: () => false, headers: () => ({}) };
      await hooks.route!({ request: () => request, abort: async () => void done.push("abort"), continue: async () => void done.push("continue") });
      return done;
    };
    expect(await tried(`${AWAY}/x`)).toEqual(["abort"]);
    expect(await tried(`${BASE}/x`)).toEqual(["continue"]);
  });

  it("a redirect to another origin is failed at the response, before the browser follows it", () => {
    const answered = (location: string) => {
      sent.length = 0;
      hooks.paused!({ requestId: "r1", resourceType: "Document", request: { url: `${BASE}/away` }, responseStatusCode: 302, responseHeaders: [{ name: "Location", value: location }] });
      return sent.map((s) => s.method);
    };
    expect(answered(`${AWAY}/x`)).toEqual(["Fetch.failRequest"]);
    expect(answered("/next")).toEqual(["Fetch.continueResponse"]);
  });

  it("a WebSocket to another origin is closed and never connected", () => {
    const done: string[] = [];
    hooks.socket!({ url: () => "ws://evil.example.test/s", close: async () => void done.push("close"), connectToServer: () => void done.push("connect") });
    expect(done).toEqual(["close"]);
  });

  it("a second page is closed (behind the no-popups flag, which stops it first)", () => {
    const done: string[] = [];
    hooks.page!({ close: async () => void done.push("close") });
    expect(done).toEqual(["close"]);
    expect(launched.args).toContain("--block-new-web-contents");
  });

  it("asks for blocked service workers, refused downloads and no shared workers, which the route would not see", () => {
    expect(contextOptions).toMatchObject({ serviceWorkers: "block", acceptDownloads: false });
    expect(launched.args).toContain("--disable-shared-workers");
  });

  it("open refuses another host by the path's shape and again by the origin test, either of which would do alone; a control character only by the shape", () => {
    const base = parseBase(BASE)!;
    for (const bad of ["//evil.example.test/", "/\\evil.example.test/", AWAY, "/a\nb", `/${"a".repeat(500)}`]) expect(resolveOpenPath(bad, base), JSON.stringify(bad)).toBeUndefined();
    expect(resolveOpenPath("/a?b=1", base)).toBe(`${BASE}/a?b=1`);
  });
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium, launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase, type BasePin } from "../../src/verifyBrowser/pin.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { rig } from "./harness.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/**
 * Bug 177 (D#587): the driver counts the page reloads and same-URL navigations it performs, and the verify server writes the count per journey into the answer. Against a real Chromium and a local
 * server that counts the page loads it really received, so the driver's count and the server's agree.
 */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

let app: Server;
let base: BasePin;
let work = "";
const loads: string[] = [];

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpRoot(), "pw-rl-"));
  app = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    req.resume();
    if (url.pathname === "/" || url.pathname === "/other") {
      loads.push(`${url.pathname}${url.search}`);
      return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><body><p>Page ${url.pathname}</p><button onclick="fetch('/api/save', { method: 'POST', body: '{}' })">Save</button></body>`);
    }
    // A page that causes each kind of console error; the last line of its own repeats the browser's words for a refusal.
    if (url.pathname === "/errors") {
      return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>fetch('/refused'); fetch('/broken'); fetch('http://elsewhere.invalid/x').catch(() => {}); console.error('Failed to load resource: the server responded with a status of 403 (own)'); setTimeout(() => { throw new Error('boom'); }, 0)</script>`);
    }
    if (url.pathname === "/refused") return void res.writeHead(403).end();
    if (url.pathname === "/broken") return void res.writeHead(500).end();
    return void res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = parseBase(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)!;
});
afterAll(() => {
  app?.close();
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

describe.skipIf(EXE === undefined || NO_SANDBOX)("the driver's reload count against a real browser", () => {
  const open = async (): Promise<PageDriver> => launchDriver({ base, executablePath: EXE!, jobDir: work, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });

  it("counts a real reload and a same-URL open, and not a first open, another page, a fragment-less change of query or a click", async () => {
    const d = await open();
    try {
      expect(d.reloads()).toBe(0);
      await d.go(`${base.origin}/`);
      expect(d.reloads()).toBe(0);
      const before = loads.length;
      await d.reload();
      expect(d.reloads()).toBe(1);
      expect(loads.length).toBe(before + 1);
      await d.go(`${base.origin}/`);
      expect(d.reloads()).toBe(2);
      await d.go(`${base.origin}/other`);
      await d.go(`${base.origin}/other?x=1`);
      expect(d.reloads()).toBe(2);
      const { elements } = await d.scan();
      await d.click(elements.find((e) => e.name === "Save")!.ref);
      expect(d.reloads()).toBe(2);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("a fragment jump on the open page is not a reload; opening the page itself is", async () => {
    const d = await open();
    try {
      await d.go(`${base.origin}/`);
      const before = loads.length;
      await d.go(`${base.origin}/#x`);
      await d.go(`${base.origin}/#y`);
      expect(d.reloads()).toBe(0);
      expect(loads.length).toBe(before);
      await d.go(`${base.origin}/`);
      expect(d.reloads()).toBe(1);
      expect(loads.length).toBe(before + 1);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("reloadsSinceWrite restarts at a counted write and grows with each reload after it", async () => {
    const d = await open();
    try {
      await d.go(`${base.origin}/`);
      await d.reload();
      expect(d.reloadsSinceWrite()).toBe(1);
      const { elements } = await d.scan();
      await d.click(elements.find((e) => e.name === "Save")!.ref);
      // The click returns before the page's request is sent: wait for the count rather than for a fixed time.
      await expect.poll(() => d.writes(), { timeout: 15_000 }).toBe(1);
      expect(d.reloadsSinceWrite()).toBe(0);
      await d.reload();
      expect(d.reloadsSinceWrite()).toBe(1);
      expect(d.reloads()).toBe(2);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("a navigation the pin refuses is not a reload", async () => {
    const d = await open();
    try {
      await d.go(`${base.origin}/`);
      await d.go("http://127.0.0.1:9/").catch(() => undefined);
      expect(d.reloads()).toBe(0);
    } finally {
      await d.close();
    }
  }, 60_000);
});

describe.skipIf(EXE === undefined || NO_SANDBOX)("the verify server with a real browser writes reloads_seen", () => {
  const envelope = (ids: string[]) => ({
    journeys: ids.map((id) => ({ id, result: "pass", steps: [{ did: "opened the page", dom_fact: "Page /" }], console_errors: 0, undo_checked: true, reloaded: true })),
  });
  const run = async (script: (call: (name: string, args?: unknown) => Promise<unknown>) => Promise<void>, ids: string[]) => {
    const r = rig({}, { baseUrl: base.origin, executablePath: EXE!, hostEnv: { PATH: process.env.PATH }, openDriver: launchDriver }, false);
    try {
      await script(r.call);
      await r.call("snapshot");
      const out = await r.call("submit_answer", { envelope: envelope(ids) });
      expect(out.isError, out.text).toBe(false);
      return JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { reloads_seen?: Record<string, number> };
    } finally {
      await r.server.stop();
    }
  };

  it("a journey with a real reload gets 1 and one that only claims it gets 0", async () => {
    const answer = await run(async (call) => {
      await call("begin_journey", { id: "c1" });
      await call("open", { path: "/" });
      await call("reload");
      await call("snapshot");
      await call("begin_journey", { id: "c2" });
      await call("open", { path: "/other" });
      await call("snapshot");
    }, ["c1", "c2"]);
    expect(answer.reloads_seen).toEqual({ c1: 1, c2: 0 });
  }, 90_000);
});

describe.skipIf(EXE === undefined || NO_SANDBOX)("the driver tells a refused load from a page's own error", () => {
  it("marks only the browser's own message about a refused request", async () => {
    const seen: Array<[string, boolean]> = [];
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: work, hostEnv: { PATH: process.env.PATH }, onConsole: (type, text, refused) => void (type === "error" && seen.push([text, refused === true])) });
    try {
      await d.go(`${base.origin}/errors`);
      await expect.poll(() => seen.length, { timeout: 15_000 }).toBe(5);
      const said = seen.map(([text, refused]) => `${refused ? "refused" : "error"} ${/status of (\d+)|net::(\w+)|(boom)/.exec(text)?.slice(1).find(Boolean)}`).sort();
      // The second "403" is the page's own line, which is an error of the app like any other.
      expect(said).toEqual(["error 403", "error 500", "error boom", "refused 403", "refused ERR_BLOCKED_BY_CLIENT"]);
    } finally {
      await d.close();
    }
  }, 60_000);
});


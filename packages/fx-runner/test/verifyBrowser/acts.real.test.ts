import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActLog, readSight } from "../../src/verifyBrowser/acts.js";
import { RefusalLog } from "../../src/verifyBrowser/refusals.js";
import { findChromium, launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase, type BasePin } from "../../src/verifyBrowser/pin.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/** Item 427: the looks and the kinds, against a real Chromium. */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

const PAGE = `<!doctype html><body>
  <button onclick="document.querySelector('dialog').show()">Delete</button>
  <dialog><p>Sure?</p><button onclick="this.closest('dialog').close()">Keep it</button><button>Delete for good</button></dialog>
  <button onclick="fetch('/api/things/12345'); fetch('/api/v1/work-items/0b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c11/close', { method: 'POST' }); fetch('/api/preferences', { method: 'POST', body: '{}' }); setTimeout(() => { throw new TypeError('words of the page') })">Break</button></body>`;

/** Stops answering when the test lets `/release` answer, so that no act of the driver's is caught half way by the page it is stopping. */
const HANG = `<!doctype html><body><button>Delete</button><script>fetch('/release').then(() => { for (;;) {} })</script></body>`;
let held: Promise<void>;
let release: () => void;

/** Lets the page stop, and returns once a look at it no longer comes back. */
async function untilStuck(d: PageDriver): Promise<void> {
  release();
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(resolve, 3_000, false)));
    const answered = await Promise.race([d.look!().then(() => true), late]);
    clearTimeout(timer);
    if (!answered) return;
  }
  throw new Error("the page went on answering");
}

const STORE = `<button onclick="localStorage.setItem('k','secret-value'); localStorage.setItem('k','other'); sessionStorage.setItem('s','1')">Keep choice</button><button onclick="localStorage.getItem('k'); localStorage.setItem('k','other'); localStorage.removeItem('nothing')">Look only</button><button onclick="localStorage.clear()">Wipe</button>`;

let app: Server;
let base: BasePin;
let work = "";
beforeAll(async () => {
  work = mkdtempSync(path.join(tmpRoot(), "pw-acts-"));
  app = createServer((req, res) => {
    req.resume();
    if (req.url === "/store") return void res.writeHead(200, { "content-type": "text/html" }).end(STORE);
    if (req.url === "/hang") return void res.writeHead(200, { "content-type": "text/html" }).end(HANG);
    if (req.url === "/release") return void held.then(() => res.writeHead(200).end());
    if (req.url === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    res.writeHead(req.url === "/api/preferences" || req.url?.startsWith("/api/v1/work-items/") ? 200 : 404).end();
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = parseBase(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)!;
});
afterAll(async () => {
  app?.closeAllConnections();
  await new Promise<void>((resolve) => (app ? app.close(() => resolve()) : resolve()));
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

describe.skipIf(EXE === undefined || NO_SANDBOX)("what the driver sees of an act in a real browser", () => {
  const refOf = async (d: PageDriver, name: string): Promise<string> => (await d.scan()).elements.find((e) => e.name === name)!.ref;

  it("sees the question, the buttons by our words, the focused one, and the quiet write", { timeout: 60_000 }, async () => {
    const faults: string[] = [];
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined, onFault: (kind) => faults.push(kind) });
    try {
      await d.go(`${base.origin}/`);
      const del = await refOf(d, "Delete");
      expect(readSight(await d.look!(del))).toEqual({ dialogs: 0, backs: 0, on: { role: "button", words: ["delete"], only: true } });
      await d.click(del);
      expect(readSight(await d.look!(await refOf(d, "Delete for good")))).toEqual({ dialogs: 1, backs: 1, on: { role: "button", words: ["delete"], only: false } });
      // A non-modal dialog takes the focus to its first button: an Enter would be a press of it.
      expect(readSight(await d.look!())?.on).toEqual({ role: "button", words: ["keep"], only: false });
      await d.press("Enter");
      expect(readSight(await d.look!())).toMatchObject({ dialogs: 0, backs: 0 });
      await d.click(await refOf(d, "Break"));
      for (const end = Date.now() + 10_000; faults.length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 50));
      expect([...faults].sort()).toEqual(["page error: TypeError", "request failed: GET /api/:id/:id 404"]);
      expect([d.writes(), d.quietWrites!()]).toEqual([1, 1]);
      expect(d.accepted!()).toEqual([{ route: "POST /api/v1/work-items/:id/close", on: ["0b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c11"] }]);
    } finally {
      await d.close();
    }
  });

  it("counts from the browser's own events how often storage changed, and nothing for a look or a same value", { timeout: 60_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/store`);
      const after = async (name: string): Promise<number> => {
        await d.click(await refOf(d, name));
        await new Promise((resolve) => setTimeout(resolve, 300));
        return d.stored!();
      };
      expect(await after("Keep choice")).toBe(3);
      expect(await after("Look only")).toBe(3);
      expect(await after("Wipe")).toBe(4);
    } finally {
      await d.close();
    }
  });

  it("is not held up by a page that has stopped answering", { timeout: 60_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined });
    try {
      held = new Promise((resolve) => (release = resolve));
      await d.go(`${base.origin}/hang`);
      const ref = await refOf(d, "Delete");
      const log = new ActLog();
      log.journey("c1");
      await untilStuck(d);
      const start = Date.now();
      await log.before(d, "c1", { t: "click" }, ref);
      await log.after();
      await log.before(d, "c1", { t: "reload" });
      await log.after();
      expect(Date.now() - start).toBeLessThan(8_000);
      expect(log.report().acts.journeys.c1!.list.map((a) => a.unseen)).toEqual([true, true]);
    } finally {
      await d.close();
    }
  });

  it("names on each accepted write the point its request was sent in, from the refusal record", { timeout: 60_000 }, async () => {
    const refusals = new RefusalLog();
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined, refusals });
    try {
      refusals.journey("c1");
      await d.go(`${base.origin}/`);
      await d.click(await refOf(d, "Break"));
      for (const end = Date.now() + 10_000; d.accepted!().length < 1 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(d.accepted!().map((w) => [w.route, w.by])).toEqual([["POST /api/v1/work-items/:id/close", "c1"]]);
      expect(d.lostWrites!()).toBeUndefined();
    } finally {
      await d.close();
    }
  });
});

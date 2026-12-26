import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { findChromium, launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase, type BasePin } from "../../src/verifyBrowser/pin.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/** Item 446: a page whose script never gives the thread back is closed and a new one opened, against a real Chromium. */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

/** Words an error might be read for. Each is on the page here, over a button, so it reaches the call log of the click that fails on it. */
const PHRASES = ["The live connection has disconnected. Reconnecting", "Target page, context or browser has been closed", "Page crashed", "browser has been closed", "Download is starting", "page.goto: Download is starting", "Timeout 5ms exceeded"];
const covered = (words: string): string => `<!doctype html><title>${words}</title><body><button style="position:fixed;top:10px;left:10px">Save</button><div style="position:fixed;inset:0;background:#fff8">${words}</div></body>`;
const PAGE = `<!doctype html><body><button onclick="hang()">Hang</button><button onclick="for (;;) {}">Hang at once</button><button onclick="document.title = 'ok'">Fine</button><input aria-label="Name" oninput="for (;;) {}"><select aria-label="Pick" onchange="for (;;) {}"><option>one</option><option>two</option></select><p>Words on the page</p><script>function hang() { fetch("/go").then(() => { const x = new XMLHttpRequest(); x.open("GET", "/looping", false); x.send(); for (;;) {} }); } if (location.pathname === "/busy") setTimeout(() => { const end = Date.now() + 8000; while (Date.now() < end) {} }, 0);</script></body>`;

let release: (() => void) | undefined;
let looping: () => void = () => {};
/** Lets the page's loop start and waits until it says it is in it. */
const hangNow = async (): Promise<void> => {
  const started = new Promise<void>((resolve) => (looping = resolve));
  // The click may return before the page's request has arrived here.
  while (release === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  release = undefined;
  await started;
};
let app: Server;
let base: BasePin;
let work = "";
beforeAll(async () => {
  work = mkdtempSync(path.join(tmpRoot(), "pw-stuck-"));
  app = createServer((req, res) => {
    if (req.url === "/go") return void (release = () => res.writeHead(200).end("go"));
    // Never answered: the page's one thread waits here for good, so it is stuck from the moment this arrives.
    if (req.url === "/looping") return void looping();
    if (req.url === "/away") return void res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" }).end();
    if (req.url === "/veiled") return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><body><p>Under the veil</p><div style="position:fixed;inset:0;background:#000"></div><script>setTimeout(() => { for (;;) {} }, 2500);</script></body>`);
    const over = /^\/covered\/(\d+)$/.exec(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" }).end(over ? covered(PHRASES[Number(over[1])]!) : PAGE);
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = parseBase(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)!;
});
afterAll(async () => {
  app?.closeAllConnections();
  await new Promise<void>((resolve) => (app ? app.close(() => resolve()) : resolve()));
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

const refOf = async (d: PageDriver, name: string): Promise<string> => (await d.scan()).elements.find((e) => e.name === name)!.ref;

describe.skipIf(EXE === undefined || NO_SANDBOX)("a page that stops answering", () => {
  it.each(["snapshot", "reload", "wait", "click"])("is replaced, and the next page works (found by a %s)", { timeout: 90_000 }, async (by) => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, pageMs: 6_000, probeMs: 3_000, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/`);
      const fine = await refOf(d, "Fine");
      await d.click(await refOf(d, "Hang"));
      await hangNow();
      const next = by === "snapshot" ? d.scan() : by === "reload" ? d.reload() : by === "wait" ? d.waitText("Nothing of the kind", 1_000) : d.click(fine);
      await expect(next).rejects.toMatchObject({ code: "page_stuck" });
      expect(d.stuck!()).toBe(1);
      await d.go(`${base.origin}/`);
      await d.click(await refOf(d, "Fine"));
      expect((await d.scan()).text).toContain("Words on the page");
      expect(await d.waitText("Words on the page", 2_000)).toContain("Words");
    } finally {
      await d.close();
    }
  });

  it("is said of a click that itself never comes back, and of a second hang in the same browser", { timeout: 120_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, pageMs: 6_000, probeMs: 3_000, onConsole: () => undefined });
    try {
      for (const nth of [1, 2]) {
        await d.go(`${base.origin}/`);
        await expect(d.click(await refOf(d, "Hang at once"))).rejects.toMatchObject({ code: "page_stuck" });
        expect(d.stuck()).toBe(nth);
      }
      await d.go(`${base.origin}/`);
      expect((await d.scan()).text).toContain("Words on the page");
      // The page that took over holds the same redirect check as the first one.
      const refused = d.blocked().navigations;
      await d.go(`${base.origin}/away`).catch(() => undefined);
      expect(d.blocked().navigations).toBeGreaterThan(refused);
    } finally {
      await d.close();
    }
  });

  it("is not said of a page that is busy and answers in time, whose wait then goes on", { timeout: 90_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/busy`);
      expect(await d.waitText("Nothing of the kind", 1_000)).toBe(false);
      expect(d.stuck()).toBe(0);
    } finally {
      await d.close();
    }
  });

  it("keeps the old page's hooks when a new one cannot be finished, and says the browser is gone", { timeout: 90_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, pageMs: 6_000, probeMs: 3_000, onConsole: () => undefined,
      onNewPage: (nth) => {
        if (nth > 1) throw new Error("no session");
      },
    });
    try {
      await d.go(`${base.origin}/`);
      await expect(d.click(await refOf(d, "Hang at once"))).rejects.toMatchObject({ code: "browser_down" });
      await expect(d.go(`${base.origin}/`)).rejects.toMatchObject({ code: "browser_down" });
      await expect(d.scan()).rejects.toMatchObject({ code: "browser_down" });
    } finally {
      await d.close();
    }
  });

  it("is not said of words the page writes, which only reach the call log of the error", { timeout: 150_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined });
    try {
      for (const nth of PHRASES.keys()) {
        await d.go(`${base.origin}/covered/${nth}`);
        await expect(d.click(await refOf(d, "Save")), PHRASES[nth]).rejects.toMatchObject({ code: "timeout" });
        expect((await d.scan()).text, PHRASES[nth]).toContain(PHRASES[nth]);
      }
      expect(d.stuck()).toBe(0);
    } finally {
      await d.close();
    }
  });

  it("answers a key with its own words only, whatever the page's tampering hands back", { timeout: 60_000 }, async () => {
    let open: Page | undefined;
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined, onNewPage: (_nth, made) => void (open = made) });
    try {
      await d.go(`${base.origin}/`);
      await open!.evaluate(`document.querySelector("button").focus(); Element.prototype.getAttribute = () => ({ toLowerCase: () => { throw "browser_down"; } })`);
      await expect(d.press("Enter")).rejects.toMatchObject({ code: "action_failed" });
      await open!.evaluate(`Object.defineProperty(document, "activeElement", { get: () => ({ tagName: "IFRAME", get contentDocument() { return null; }, get shadowRoot() { return null; } }) })`);
      await expect(d.press("Enter")).rejects.toMatchObject({ code: "refused_element" });
    } finally {
      await d.close();
    }
  });

  it.each(["page", "context", "browser"])("is told from the browser itself when the %s is gone", { timeout: 60_000 }, async (what) => {
    let open: Page | undefined;
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined, onNewPage: (_nth, made) => void (open = made) });
    try {
      await d.go(`${base.origin}/`);
      const fine = await refOf(d, "Fine");
      if (what === "page") await open!.close();
      else if (what === "context") await open!.context().close();
      else await open!.context().browser()!.close();
      await expect(d.waitText("Words on the page", 500)).rejects.toMatchObject({ code: "browser_down" });
      await expect(d.click(fine)).rejects.toMatchObject({ code: "browser_down" });
      await expect(d.scan()).rejects.toMatchObject({ code: "browser_down" });
    } finally {
      await d.close();
    }
  });

  // Chromium does not always tell of a crash: the event may come, or the page may only stop answering. Either way no ordinary answer is given.
  it("gives no ordinary answer on a crashed page", { timeout: 90_000 }, async () => {
    let open: Page | undefined;
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, pageMs: 6_000, probeMs: 3_000, onConsole: () => undefined, onNewPage: (_nth, made) => void (open ??= made) });
    try {
      await d.go(`${base.origin}/`);
      void (await open!.context().newCDPSession(open!)).send("Page.crash").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await expect(d.waitText("Words on the page", 500)).rejects.toMatchObject({ code: expect.stringMatching(/^(browser_down|page_stuck)$/) });
    } finally {
      await d.close();
    }
  });

  it("says the browser is gone when a page to take over is not made in time, and keeps saying it", { timeout: 90_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, pageMs: 6_000, probeMs: 3_000, openMs: 2_000, onConsole: () => undefined,
      onNewPage: (nth) => (nth > 1 ? new Promise<void>(() => undefined) : undefined),
    });
    try {
      await d.go(`${base.origin}/`);
      await expect(d.click(await refOf(d, "Hang at once"))).rejects.toMatchObject({ code: "browser_down" });
      await expect(d.scan()).rejects.toMatchObject({ code: "browser_down" });
    } finally {
      await d.close();
    }
  });

  // The sandbox looks at the page around each recorded act. A look still waiting on a hung page fails when the page is closed, which is no word about the browser.
  it.each(["click", "type", "select", "wait"])("leaves the browser in use when a look was waiting on the page a %s found hung", { timeout: 90_000 }, async (by) => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, pageMs: 6_000, probeMs: 3_000, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/`);
      const refs = (await d.scan()).elements;
      const of = (name: string): string => refs.find((e) => e.name === name)!.ref;
      const look = (): Promise<unknown> => d.look!().catch((error: unknown) => error);
      let waiting: Promise<unknown>;
      let found: Promise<unknown>;
      if (by === "wait") {
        await d.click(of("Hang"));
        await hangNow();
        waiting = look();
        found = d.waitText("Nothing of the kind", 1_000);
      } else {
        found = by === "click" ? d.click(of("Hang at once")) : by === "type" ? d.fill(of("Name"), "x") : d.choose(of("Pick"), "two");
        found.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        waiting = look();
      }
      await expect(found).rejects.toMatchObject({ code: "page_stuck" });
      await waiting;
      await d.go(`${base.origin}/`);
      expect(await d.waitText("Nothing of the kind", 500)).toBe(false);
      expect(d.stuck()).toBe(1);
    } finally {
      await d.close();
    }
  });

  it("leaves the browser in use when a wait was looking past a veil as the page hung", { timeout: 90_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, pageMs: 6_000, probeMs: 3_000, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/veiled`);
      await expect(d.waitText("Under the veil", 10_000)).rejects.toMatchObject({ code: "page_stuck" });
      await d.go(`${base.origin}/`);
      // What was left of the old wait has had time to fail.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(await d.waitText("Nothing of the kind", 500)).toBe(false);
    } finally {
      await d.close();
    }
  });

  it("is not said of a page that answers when an action fails", { timeout: 60_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/`);
      await expect(d.click("e999")).rejects.toMatchObject({ code: "stale_ref" });
      expect(d.stuck!()).toBe(0);
    } finally {
      await d.close();
    }
  });
});

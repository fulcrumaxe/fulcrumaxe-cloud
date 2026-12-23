import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium, launchDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase } from "../../src/verifyBrowser/pin.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/**
 * A page sends itself to another origin a moment after a click, and the next open comes just as that load is refused: the browser's error page for it is still on its way, and used
 * to cancel the open. Several tries, because the browser does not lose the race every time.
 */
const EXE = findChromium(process.env);
let app: Server;
let other: Server;
let base = "";
let otherHits = 0;
const listen = (s: Server) => new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

beforeAll(async () => {
  useSourcePlaywright();
  other = createServer((_q, res) => void ((otherHits += 1), res.end("elsewhere")));
  const out = await listen(other);
  app = createServer((req, res) => {
    if (req.url === "/away") return void res.writeHead(302, { location: `${out}/redirected` }).end();
    const leave = (name: string, to: string) => `<button onclick="setTimeout(() => { location = '${to}'; }, 30)">${name}</button>`;
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>${req.url === "/next" ? "<p>Next page</p>" : leave("Redirect", "/away") + leave("Direct", `${out}/direct`)}`);
  });
  base = await listen(app);
});
afterAll(() => {
  app.close();
  other.close();
});

describe.skipIf(EXE === undefined || chromiumSandboxRefused(EXE))("an open right after the page's own load was refused", () => {
  it.each(["Redirect", "Direct"])("%s: opens the page, and the other origin is never reached", { timeout: 120_000 }, async (name) => {
    const d = await launchDriver({ base: parseBase(base)!, executablePath: EXE!, jobDir: tempDir("click-race-", tmpRoot()), hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
    const opened: string[] = [];
    try {
      for (let n = 1; n <= 8; n += 1) {
        await d.go(`${base}/`);
        await d.click((await d.scan()).elements.find((e) => e.name === name)!.ref, 1);
        const t0 = Date.now();
        while (d.blocked().navigations < n && Date.now() - t0 < 10_000) await new Promise((r) => setImmediate(r));
        opened.push(await d.go(`${base}/next`).then(async () => (await d.scan()).text.trim(), (e: Error) => e.message));
      }
      expect(opened).toEqual(Array.from({ length: 8 }, () => "Next page"));
      expect(d.blocked().navigations).toBe(8);
    } finally {
      await d.close();
    }
    expect(otherHits).toBe(0);
  });
});

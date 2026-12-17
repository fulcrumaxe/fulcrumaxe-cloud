import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium, launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase, type BasePin } from "../../src/verifyBrowser/pin.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/**
 * Bug 175 (D#587): the download proof, against a real Chromium and local servers. Properties pinned here: the proof is the headers of a same-origin file response; the transfer is
 * stopped once the headers are in (the server sees the connection close long before the body is done); no file lands anywhere; a download from another origin is never made.
 */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

const BIG = 200_000_000;
let app: Server;
let other: Server;
let base: BasePin;
let otherOrigin = "";
let work = "";
const slow = { written: 0, closed: false, ended: false, hits: 0 };
let otherHits = 0;

const listen = (s: Server): Promise<string> => new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

function streamSlowly(res: ServerResponse): void {
  slow.hits += 1;
  res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="runs-all-all-2026-12-01-to-2026-12-15.csv"', "content-length": String(BIG) });
  res.flushHeaders();
  res.on("close", () => (slow.closed = true));
  const chunk = Buffer.alloc(64 * 1024, 97);
  const tick = (): void => {
    if (res.destroyed || slow.written >= BIG) {
      slow.ended = slow.written >= BIG;
      return;
    }
    slow.written += chunk.length;
    res.write(chunk, () => setTimeout(tick, 20));
  };
  tick();
}

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpRoot(), "pw-dl-"));
  other = createServer((_q, res) => {
    otherHits += 1;
    res.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="elsewhere.csv"' }).end("a,b\n");
  });
  otherOrigin = await listen(other);
  app = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/") {
      return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><body>
        <a download href="/export.csv">Download link</a>
        <button id=fetchdl>Download by script</button>
        <a href="/big.csv">Download big</a>
        <a download href="/broken.csv">Download broken</a>
        <a href="/plain">Plain page</a>
        <button id=cross>Download from elsewhere</button>
        <input type=file aria-label="Pick file">
        <a href="/crossnav">Cross-origin link</a>
        <script>
          document.getElementById('fetchdl').onclick = async () => {
            const r = await fetch('/export.csv?from=2026-12-01');
            const blob = await r.blob();
            const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'blob.csv'; a.click();
          };
          document.getElementById('cross').onclick = () => { const a = document.createElement('a'); a.href = ${JSON.stringify(otherOrigin)} + '/export.csv'; a.download = 'x.csv'; a.click(); fetch(${JSON.stringify(otherOrigin)} + '/export.csv').catch(() => undefined); };
        </script></body>`);
    }
    if (url.pathname === "/export.csv") return void res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=\"../../etc/runs 2026.csv\"", "content-length": "1234" }).end("id,role\n1,build\n");
    if (url.pathname === "/big.csv") return streamSlowly(res);
    if (url.pathname === "/broken.csv") return void res.writeHead(500, { "content-type": "application/json" }).end('{"error":"boom"}');
    if (url.pathname === "/crossnav") return void res.writeHead(302, { location: `${otherOrigin}/export.csv` }).end();
    return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><p>Just a page</p>");
  });
  base = parseBase(await listen(app))!;
});
afterAll(() => {
  app?.close();
  other?.close();
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

const refOf = async (d: PageDriver, name: string): Promise<string> => {
  const { elements } = await d.scan();
  const hit = elements.find((e) => e.name.includes(name));
  if (hit === undefined) throw new Error(`no element named ${name}`);
  return hit.ref;
};
const filesUnder = (dir: string): string[] => {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
};

describe.skipIf(EXE === undefined || NO_SANDBOX)("download_check against a real browser", () => {
  const open = async (): Promise<PageDriver> => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: work, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
    await d.go(`${base.origin}/`);
    return d;
  };

  it("reports the headers of a download link, with the file name cut to a base name, and saves nothing", async () => {
    const d = await open();
    try {
      const proof = await d.downloadCheck(await refOf(d, "Download link"));
      expect(proof).toEqual({ status: 200, contentType: "text/csv", filename: "runs 2026.csv", bytes: 1234 });
      expect(Object.keys(proof).sort()).toEqual(["bytes", "contentType", "filename", "status"]);
      // The page is where it was: a download does not navigate.
      expect(d.url()).toBe(`${base.origin}/`);
      expect(filesUnder(work).filter((f) => /runs|\.csv$/i.test(path.basename(f)))).toEqual([]);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("reports the file response of a script-driven (fetch and blob) download too", async () => {
    const d = await open();
    try {
      const proof = await d.downloadCheck(await refOf(d, "Download by script"));
      expect(proof.status).toBe(200);
      expect(proof.contentType).toBe("text/csv");
      expect(proof.filename).toBe("runs 2026.csv");
    } finally {
      await d.close();
    }
  }, 60_000);

  it("stops the transfer once the headers are in: the server sees the connection close long before the body is done, and no body byte is read", async () => {
    const d = await open();
    try {
      const proof = await d.downloadCheck(await refOf(d, "Download big"));
      expect(proof).toEqual({ status: 200, contentType: "text/csv", filename: "runs-all-all-2026-12-01-to-2026-12-15.csv", bytes: BIG });
      const until = Date.now() + 8_000;
      while (!slow.closed && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      expect(slow.closed).toBe(true);
      expect(slow.ended).toBe(false);
      // Only what the socket buffers took before the abort: a small part of the 200 MB.
      expect(slow.written).toBeLessThan(BIG / 10);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("reports an error status of the export request when no file comes", async () => {
    const d = await open();
    try {
      const proof = await d.downloadCheck(await refOf(d, "Download broken"));
      expect(proof).toEqual({ status: 500, contentType: "application/json", filename: "" });
    } finally {
      await d.close();
    }
  }, 60_000);

  it("answers no_download_seen for a control that downloads nothing", async () => {
    const d = await open();
    try {
      await expect(d.downloadCheck(await refOf(d, "Plain page"))).rejects.toMatchObject({ code: "no_download_seen" });
    } finally {
      await d.close();
    }
  }, 60_000);

  it("refuses a file picker", async () => {
    const d = await open();
    try {
      await expect(d.downloadCheck(await refOf(d, "Pick file"))).rejects.toMatchObject({ code: "refused_element" });
    } finally {
      await d.close();
    }
  }, 60_000);

  it("never makes a download from another origin (a script click, or a redirect to it): no proof, and the other server is never reached", async () => {
    for (const name of ["Download from elsewhere", "Cross-origin link"]) {
      const d = await open();
      try {
        await expect(d.downloadCheck(await refOf(d, name))).rejects.toMatchObject({ code: "no_download_seen" });
      } finally {
        await d.close();
      }
    }
    expect(otherHits).toBe(0);
  }, 60_000);
});

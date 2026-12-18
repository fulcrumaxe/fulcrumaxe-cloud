import { createHash } from "node:crypto";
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
 * Bug 175 (D#587): the driver counts the state-changing requests the page sends to the app, from its own request route. Against a real Chromium and a local server that counts what it
 * really received by method, so the driver's count and the server's agree.
 */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

let app: Server;
let other: Server;
let base: BasePin;
let work = "";
let otherHits = 0;
const seen: string[] = [];
// A hand-made WebSocket endpoint: the handshake, then every client frame is counted (frames are masked, so only the payload length is read).
let frames = 0;
const sockets = new Set<import("node:stream").Duplex>();
const BUTTONS: Record<string, string> = {
  "Read list": "fetch('/api/list')",
  "Head check": "fetch('/api/list', { method: 'HEAD' })",
  "Post save": "fetch('/api/save', { method: 'POST', body: '{}' })",
  "Put save": "fetch('/api/save', { method: 'PUT', body: '{}' })",
  "Patch save": "fetch('/api/save', { method: 'PATCH', body: '{}' })",
  "Delete row": "fetch('/api/save', { method: 'DELETE' })",
  "Keepalive save": "fetch('/api/save', { method: 'POST', body: '{}', keepalive: true })",
  "Beacon save": "navigator.sendBeacon('/api/beacon', 'x')",
  "Xhr save": "(() => { const x = new XMLHttpRequest(); x.open('POST', '/api/save'); x.send('{}'); })()",
  "Image ping": "(() => { new Image().src = '/api/ping.gif'; })()",
  "Open socket": "window.ws = new WebSocket('ws://' + location.host + '/ws')",
  "Send frame": "window.ws.send('saved')",
  "Open and send": "(() => { const w = new WebSocket('ws://' + location.host + '/ws'); w.onopen = () => w.send('saved'); })()",
  "Worker socket": "window.w = new Worker('/w-socket.js')",
  "Quiet worker": "window.w = new Worker('/w-quiet.js')",
  "Stop worker": "window.w.terminate()",
  "Close socket": "window.ws.close()",
  "Slow post": "setTimeout(() => fetch('/api/slow', { method: 'POST', body: '{}' }), 150)",
  "Elsewhere post": "fetch(OTHER + '/api/save', { method: 'POST', body: '{}', mode: 'no-cors' }).catch(() => undefined)",
};

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpRoot(), "pw-wr-"));
  other = createServer((_q, res) => {
    otherHits += 1;
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  app = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    seen.push(`${req.method} ${url.pathname}`);
    req.resume();
    if (url.pathname === "/") {
      const buttons = Object.entries(BUTTONS).map(([name, code]) => `<button onclick="${code.replace(/"/g, "&quot;")}">${name}</button>`).join("\n");
      return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><body><script>const OTHER = ${JSON.stringify(otherOrigin)};</script>${buttons}
        <form method="post" action="/api/form"><button type="submit">Form post</button></form>
        <a download href="/export.csv">Download link</a></body>`);
    }
    if (url.pathname === "/w-socket.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end("const w = new WebSocket('ws://' + location.host + '/ws'); w.onopen = () => w.send('saved');");
    if (url.pathname === "/w-quiet.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end("setInterval(() => undefined, 1000);");
    if (url.pathname === "/export.csv") return void res.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="a.csv"' }).end("a,b\n");
    if (url.pathname === "/api/form") return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><p>Saved</p>");
    if (url.pathname === "/api/slow") return void setTimeout(() => res.writeHead(204).end(), 1200);
    return void res.writeHead(204).end();
  });
  app.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const key = String(req.headers["sec-websocket-key"]);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")}\r\n\r\n`);
    socket.on("data", (buf) => {
      const op = buf[0]! & 0x0f;
      if (op === 1) frames += 1;
      if (op === 8) socket.end();
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = parseBase(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)!;
});
afterAll(() => {
  for (const sock of sockets) sock.destroy();
  app?.close();
  other?.close();
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

const settle = (ms = 700): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const refOf = async (d: PageDriver, name: string): Promise<string> => {
  const { elements } = await d.scan();
  const hit = elements.find((e) => e.name === name);
  if (hit === undefined) throw new Error(`no element ${name}`);
  return hit.ref;
};
const serverWrites = (): number => seen.filter((s) => /^(POST|PUT|PATCH|DELETE) /.test(s)).length;

describe.skipIf(EXE === undefined || NO_SANDBOX)("the driver's write count against a real browser", () => {
  const open = async (): Promise<PageDriver> => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: work, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
    await d.go(`${base.origin}/`);
    return d;
  };

  it("counts nothing for page loads and for GET and HEAD requests (a filter, a window, a list)", async () => {
    const d = await open();
    try {
      expect(d.writes()).toBe(0);
      for (const name of ["Read list", "Head check", "Image ping"]) {
        await d.click(await refOf(d, name));
        await settle();
      }
      expect(d.writes()).toBe(0);
      expect(serverWrites()).toBe(0);
      expect(seen).toContain("GET /api/list");
    } finally {
      await d.close();
    }
  }, 60_000);

  it.each(["Post save", "Put save", "Patch save", "Delete row", "Keepalive save", "Beacon save", "Xhr save"])("counts one write for %s, and the server really received one", async (name) => {
    const d = await open();
    const before = serverWrites();
    try {
      await d.click(await refOf(d, name));
      await settle();
      expect(d.writes()).toBe(1);
      expect(serverWrites() - before).toBe(1);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("counts a form post (a navigation), once", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Form post"));
      await settle();
      expect(d.writes()).toBe(1);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("adds up several writes", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Post save"));
      await settle(300);
      await d.click(await refOf(d, "Delete row"));
      await settle(300);
      expect(d.writes()).toBe(2);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("does not count a request to another origin: it is refused and never sent", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Elsewhere post"));
      await settle();
      expect(d.writes()).toBe(0);
      expect(d.blocked().requests).toBeGreaterThan(0);
      expect(otherHits).toBe(0);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("does not count the GET of a download check, which is aborted after its headers", async () => {
    const d = await open();
    try {
      const proof = await d.downloadCheck(await refOf(d, "Download link"));
      expect(proof.status).toBe(200);
      await settle(300);
      expect(d.writes()).toBe(0);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("a same-origin socket opened and one frame sent is seen as activity the write count cannot see, and the frame really arrived", async () => {
    const d = await open();
    const before = frames;
    try {
      const a0 = d.activity();
      await d.click(await refOf(d, "Open and send"));
      await settle();
      expect(frames - before).toBe(1);
      expect(d.writes()).toBe(0);
      expect(d.activity().socketEvents).toBeGreaterThan(a0.socketEvents + 1);
      expect(d.activity().socketsOpen).toBe(1);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("counts a socket as open until it closes", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Open socket"));
      await settle();
      expect(d.activity().socketsOpen).toBe(1);
      await d.click(await refOf(d, "Close socket"));
      await settle();
      expect(d.activity().socketsOpen).toBe(0);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("reports a request in flight, and a recent write", async () => {
    const d = await open();
    try {
      expect(d.activity().lastWriteAgoMs).toBeNull();
      await d.click(await refOf(d, "Post save"));
      await settle(300);
      const a = d.activity();
      expect(a.lastWriteAgoMs).not.toBeNull();
      expect(a.inFlight).toBe(0);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("a delayed save is in flight, and counted, after the click that scheduled it returned", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Slow post"));
      expect(d.writes()).toBe(0);
      await settle(500);
      expect(d.writes()).toBe(1);
      expect(d.activity().inFlight).toBe(1);
      await settle(1500);
      expect(d.activity().inFlight).toBe(0);
    } finally {
      await d.close();
    }
  }, 60_000);

  // The whole path: the real server over the real driver, a journey that sends one socket frame, and the answer file the cloud will read.
  const env = (id: string) => ({ journeys: [{ id, result: "pass", steps: [{ did: "pressed the button", dom_fact: "Open and send" }], console_errors: 0, undo_checked: true, reloaded: false }] });
  const answerWrites = async (press: string, wait = 600): Promise<Record<string, number> | undefined> => {
    const r = rig({}, { baseUrl: base.origin, openDriver: (cfg) => launchDriver(cfg), executablePath: EXE!, hostEnv: { PATH: process.env.PATH } }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    const snap = await r.call("snapshot");
    const ref = new RegExp(`\\[(e\\d+)\\][^\\n]*${press}`).exec(snap.text)?.[1] ?? new RegExp(`(e\\d+)[^\\n]*${press}`).exec(snap.text)?.[1];
    expect(ref, snap.text.slice(0, 300)).toBeDefined();
    await r.call("click", { ref });
    await settle(wait);
    await r.call("snapshot");
    const out = await r.call("submit_answer", { envelope: env("c1") });
    expect(out.isError, out.text).toBe(false);
    const written = JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { writes_seen?: Record<string, number> };
    await r.server.stop();
    return written.writes_seen;
  };
  it("end to end: one socket frame in a journey leaves it out of writes_seen, never 0", async () => {
    expect(await answerWrites("Open and send")).toBeUndefined();
  }, 90_000);
  it("end to end: a plain read keeps its count of 0, and a POST counts 1", async () => {
    expect(await answerWrites("Read list")).toEqual({ c1: 0 });
    expect(await answerWrites("Post save")).toEqual({ c1: 1 });
  }, 90_000);
  it("end to end: a delayed POST still in flight at submit leaves the journey out", async () => {
    expect(await answerWrites("Slow post", 400)).toBeUndefined();
  }, 90_000);

  it("a worker that opens a same-origin socket and sends a frame is seen as an open channel, though routeWebSocket never sees its socket", async () => {
    const d = await open();
    const before = frames;
    try {
      await d.click(await refOf(d, "Worker socket"));
      await settle(900);
      expect(frames - before).toBe(1);
      expect(d.writes()).toBe(0);
      expect(d.activity().socketEvents).toBeGreaterThan(0);
      expect(d.activity().socketsOpen).toBeGreaterThanOrEqual(1);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("a worker that sends nothing is still an open channel while it lives, and not after it is terminated", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Quiet worker"));
      await settle(500);
      expect(d.activity().socketsOpen).toBe(1);
      await d.click(await refOf(d, "Stop worker"));
      await settle(500);
      expect(d.activity().socketsOpen).toBe(0);
    } finally {
      await d.close();
    }
  }, 60_000);

  const twoJourneys = async (first: string[], then: string[]): Promise<Record<string, number> | undefined> => {
    const r = rig({}, { baseUrl: base.origin, openDriver: (cfg) => launchDriver(cfg), executablePath: EXE!, hostEnv: { PATH: process.env.PATH } }, false);
    const press = async (name: string, wait: number): Promise<void> => {
      const snap = await r.call("snapshot");
      const ref = new RegExp(`(e\\d+)[^\\n]*${name}`).exec(snap.text)?.[1];
      expect(ref, snap.text.slice(0, 200)).toBeDefined();
      await r.call("click", { ref });
      await settle(wait);
    };
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    for (const name of first) await press(name, 900);
    await r.call("snapshot");
    await r.call("begin_journey", { id: "c2" });
    for (const name of then) await press(name, 600);
    await r.call("snapshot");
    const ids = ["c1", "c2"];
    const envelope = { journeys: ids.map((id) => ({ id, result: "pass", steps: [{ did: "pressed", dom_fact: "Open and send" }], console_errors: 0, undo_checked: true, reloaded: false })) };
    const out = await r.call("submit_answer", { envelope });
    expect(out.isError, out.text).toBe(false);
    const written = JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { writes_seen?: Record<string, number> };
    await r.server.stop();
    return written.writes_seen;
  };
  it("end to end: a worker's socket frame leaves its journey out, and the next journey too while the worker lives; known again after it ends", async () => {
    expect(await twoJourneys(["Worker socket"], ["Read list"])).toBeUndefined();
    expect(await twoJourneys(["Worker socket"], ["Stop worker"])).toBeUndefined();
    expect(await twoJourneys(["Quiet worker", "Stop worker"], ["Read list"])).toEqual({ c2: 0 });
  }, 120_000);
});

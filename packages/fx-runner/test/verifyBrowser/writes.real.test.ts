import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium, launchDriver, OWN_APP_NOT_A_SAVE, type PageDriver } from "../../src/verifyBrowser/driver.js";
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
const releaseSlow: Array<() => void> = [];
const streams = new Set<import("node:http").ServerResponse>();
const READ_STREAM = "(async () => { const r = await fetch(URL); const rd = r.body.getReader(); for (;;) { const x = await rd.read(); if (x.done) break; } })()";
const BUTTONS: Record<string, string> = {
  "Read list": "fetch('/api/list')",
  "Shell paths": "Promise.all(['rum', 'csp-report', 'preferences', 'shell/session'].map((p) => fetch('/api/' + p, { method: 'POST', body: '{}' })))",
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
  "Open stream": "window.es = new EventSource('/api/stream')",
  "Token chain": "fetch('/api/token').then(() => fetch('/api/save', { method: 'POST', body: '{}' }))",
  "Delayed token chain": "setTimeout(() => fetch('/api/token').then(() => fetch('/api/save', { method: 'POST', body: '{}' })), 200)",
  "Late post": "setTimeout(() => fetch('/api/save', { method: 'POST', body: '{}' }), 300)",
  "Debounced post": "setTimeout(() => fetch('/api/save', { method: 'POST', body: '{}' }), 100)",
  // Bug 179: the app reads its live stream with fetch() and a body reader, not with an EventSource.
  "Fetch stream": READ_STREAM.replace("URL", "'/api/stream'"),
  "Late-header stream": READ_STREAM.replace("URL", "'/api/stream-late'"),
  "Long poll": READ_STREAM.replace("URL", "'/api/poll'"),
  // Bug 180: the shell opens same-origin sockets that the host refuses and retries them with a backoff; a socket can also open, say nothing and close.
  "Retry refused socket": "window.rt = setInterval(() => { new WebSocket('ws://' + location.host + '/ws-refuse'); }, 300)",
  // The shell's sockets on a host that never answers the upgrade (the handshake hangs), and one whose handshake is answered only when the test says so.
  "Hang socket": "window.hw = new WebSocket('ws://' + location.host + '/ws-hang')",
  "Slow socket": "(() => { const w = new WebSocket('ws://' + location.host + '/ws-slow'); w.onopen = () => fetch('/api/slow-opened'); })()",
  "Silent socket": "(() => { const w = new WebSocket('ws://' + location.host + '/ws'); w.onopen = () => setTimeout(() => w.close(), 200); })()",
  "Late-closing socket": "(() => { const w = new WebSocket('ws://' + location.host + '/ws'); w.onopen = () => setTimeout(() => w.close(), 1200); })()",
  "Hold request": "fetch('/api/hold')",
  "Add then reload": "fetch('/api/slow', { method: 'POST', body: '{}' }).then(() => location.reload())",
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
    // Bug 178: a server-sent event stream the app holds open for good, with an event arriving late (after the click that opened it returned).
    if (url.pathname === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("data: first\n\n");
      streams.add(res);
      setTimeout(() => res.write("data: late\n\n"), 400).unref();
      return;
    }
    // Bug 179: the same stream, with its headers held back for 300 ms; and a JSON response that is held open (a long poll), which is not a stream.
    if (url.pathname === "/api/stream-late") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
        res.write("data: first\n\n");
        streams.add(res);
      }, 300);
      return;
    }
    if (url.pathname === "/api/poll") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
      streams.add(res);
      return;
    }
    if (url.pathname === "/api/token") return void setTimeout(() => res.writeHead(200, { "content-type": "text/plain" }).end("t"), 800);
    // Held for 20 s (dropped at the end of the run with the other held responses), so a test can assert on it while it is still pending.
    if (url.pathname === "/api/hold") {
      streams.add(res);
      setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end("{}"), 20_000).unref();
      return;
    }
    if (url.pathname === "/api/slow") return void setTimeout(() => res.writeHead(204).end(), 1200);
    return void res.writeHead(204).end();
  });
  app.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    seen.push(`UPGRADE ${req.url}`);
    // A host that never answers the upgrade: the socket stays in its handshake until the test run drops it.
    if (req.url === "/ws-hang") return;
    const key0 = String(req.headers["sec-websocket-key"]);
    const accept = () => socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(key0 + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")}\r\n\r\n`);
    // The same, but the test answers it when it chooses.
    if (req.url === "/ws-slow") return void releaseSlow.push(accept);
    // Bug 180: an upgrade the host refuses, as a deployment that does not serve this socket does.
    if (req.url === "/ws-refuse") return void socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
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
afterAll(async () => {
  for (const sock of sockets) sock.destroy();
  for (const res of streams) res.destroy();
  // Every connection still held (a stream, a long poll, a socket) is dropped first, so the servers can close and the run can end; neither close is waited for beyond its limit.
  app?.closeAllConnections();
  other?.closeAllConnections();
  await bounded(new Promise<void>((resolve) => (app ? app.close(() => resolve()) : resolve())), 5000);
  await bounded(new Promise<void>((resolve) => (other ? other.close(() => resolve()) : resolve())), 5000);
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

// A teardown that cannot hang the run: every browser, server and socket these tests open is closed under a time limit.
const bounded = async (done: Promise<unknown>, ms = 15_000): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const limit = (resolve: () => void): void =>
    void (timer = setTimeout(() => {
      console.warn(`a teardown did not finish within ${ms} ms and was left behind`);
      resolve();
    }, ms));
  await Promise.race([done.catch(() => undefined), new Promise<void>(limit)]);
  clearTimeout(timer);
};
// How many times the test server has received `entry` ("GET /api/hold"), and a bounded wait until it has received one more than `before`: a click returns before the page's request is sent, so a test that
// asserts on a pending request waits for the server to have it first.
const countOf = (entry: string): number => seen.filter((x) => x === entry).length;
const reached = async (entry: string, before: number, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (countOf(entry) <= before && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
  expect(countOf(entry), `the server never received ${entry}`).toBeGreaterThan(before);
};
const settle = (ms = 700): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits, with a bound, until the driver sees nothing in flight: how long that takes depends on how busy the machine is. */
const quiet = async (d: PageDriver): Promise<void> => {
  const end = Date.now() + 10_000;
  while (d.activity().inFlight !== 0 && Date.now() < end) await settle(25);
  expect(d.activity().inFlight).toBe(0);
};
const refOf = async (d: PageDriver, name: string): Promise<string> => {
  const { elements } = await d.scan();
  const hit = elements.find((e) => e.name === name);
  if (hit === undefined) throw new Error(`no element ${name}`);
  return hit.ref;
};
const serverWrites = (): number => seen.filter((s) => /^(POST|PUT|PATCH|DELETE) /.test(s)).length;

describe.skipIf(EXE === undefined || NO_SANDBOX)("the driver's write count against a real browser", () => {
  const open = async (): Promise<PageDriver> => {
    // Its own job directory: a launch refuses one that still holds a browser HOME, so one slow close must not fail the launches after it.
    const jobDir = mkdtempSync(path.join(work, "job-"));
    const d = await launchDriver({ base, executablePath: EXE!, jobDir, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/`);
    } catch (error) {
      await bounded(d.close());
      throw error;
    }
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
      await bounded(d.close());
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
      await bounded(d.close());
    }
  }, 60_000);

  it("counts a form post (a navigation), once", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Form post"));
      await settle();
      expect(d.writes()).toBe(1);
    } finally {
      await bounded(d.close());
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
      await bounded(d.close());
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
      await bounded(d.close());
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
      await bounded(d.close());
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
      expect(d.activity().socketEvents).toBe(a0.socketEvents + 1);
      expect(d.activity().socketsOpen).toBe(1);
    } finally {
      await bounded(d.close());
    }
  }, 60_000);

  it("a socket open when the page reloads is not open afterwards, and one that hung is not either", async () => {
    const d = await open();
    try {
      const upgrades = countOf("UPGRADE /ws-hang");
      await d.click(await refOf(d, "Hang socket"));
      await reached("UPGRADE /ws-hang", upgrades);
      await d.click(await refOf(d, "Open socket"));
      const end = Date.now() + 10_000;
      while (d.activity().socketsOpen !== 1 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(d.activity().socketsOpen).toBe(1);
      await d.reload();
      await settle(300);
      expect(d.activity().socketsOpen).toBe(0);
    } finally {
      for (const sock of sockets) sock.destroy();
      await bounded(d.close());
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
      await bounded(d.close());
    }
  }, 60_000);

  it("reports a request in flight, and a recent write", async () => {
    const d = await open();
    try {
      expect(d.activity().lastWriteAgoMs).toBeNull();
      await d.click(await refOf(d, "Post save"));
      await settle(300);
      await quiet(d);
      expect(d.activity().lastWriteAgoMs).not.toBeNull();
    } finally {
      await bounded(d.close());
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
      await quiet(d);
    } finally {
      await bounded(d.close());
    }
  }, 60_000);

  // The whole path: the real server over the real driver, a journey that sends one socket frame, and the answer file the cloud will read.
  const env = (id: string) => ({ journeys: [{ id, result: "pass", steps: [{ did: "pressed the button", dom_fact: "Open and send" }], console_errors: 0, undo_checked: true, reloaded: false }] });
  const answerWrites = async (press: string, wait = 600, quietMaxMs = 3000, afterClick?: () => Promise<void>): Promise<Record<string, number> | undefined> => {
    const r = rig({}, { baseUrl: base.origin, openDriver: (cfg) => launchDriver(cfg), quietMaxMs, executablePath: EXE!, hostEnv: { PATH: process.env.PATH } }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    const snap = await r.call("snapshot");
    const ref = new RegExp(`\\[(e\\d+)\\][^\\n]*${press}`).exec(snap.text)?.[1] ?? new RegExp(`(e\\d+)[^\\n]*${press}`).exec(snap.text)?.[1];
    expect(ref, snap.text.slice(0, 300)).toBeDefined();
    const upgradesBefore = countOf("UPGRADE /ws-hang");
    await r.call("click", { ref });
    // A test that needs the server to have received the page's request first says so here, before the journey ends.
    if (press === "Hang socket") await reached("UPGRADE /ws-hang", upgradesBefore);
    await afterClick?.();
    await settle(wait);
    await r.call("snapshot");
    const out = await r.call("submit_answer", { envelope: env("c1") });
    expect(out.isError, out.text).toBe(false);
    const written = JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { writes_seen?: Record<string, number> };
    for (const sock of sockets) sock.destroy();
    await bounded(r.server.stop());
    return written.writes_seen;
  };
  it("end to end: a socket the host refuses, retried every 300 ms across a journey with no writes, gives writes_seen 0", async () => {
    expect(await answerWrites("Retry refused socket", 1500, 15_000)).toEqual({ c1: 0 });
  }, 90_000);
  it("end to end: a socket that opens, stays silent and closes before the boundary gives 0", async () => {
    expect(await answerWrites("Silent socket", 900, 15_000)).toEqual({ c1: 0 });
  }, 90_000);
  it("end to end: a socket opened and left open at the boundary leaves the journey out", async () => {
    expect(await answerWrites("Open socket", 600)).toBeUndefined();
  }, 90_000);
  it("end to end: a socket whose upgrade the host never answers, still connecting at the boundary, gives 0 (it cannot send a frame)", async () => {
    expect(await answerWrites("Hang socket", 100, 1500)).toEqual({ c1: 0 });
  }, 90_000);
  it("a socket still in its handshake is not open, and counts once the handshake is answered", async () => {
    const d = await open();
    try {
      const upgrades = countOf("UPGRADE /ws-hang");
      await d.click(await refOf(d, "Hang socket"));
      await reached("UPGRADE /ws-hang", upgrades);
      await settle(300);
      expect(d.activity().socketsOpen).toBe(0);
      expect(d.activity().socketEvents).toBe(0);
      const slow = countOf("UPGRADE /ws-slow");
      await d.click(await refOf(d, "Slow socket"));
      await reached("UPGRADE /ws-slow", slow);
      await settle(300);
      expect(d.activity().socketsOpen).toBe(0);
      const opened = countOf("GET /api/slow-opened");
      releaseSlow.splice(0).forEach((accept) => accept());
      await reached("GET /api/slow-opened", opened);
      const end = Date.now() + 10_000;
      while (d.activity().socketsOpen !== 1 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(d.activity().socketsOpen).toBe(1);
    } finally {
      for (const sock of sockets) sock.destroy();
      await bounded(d.close());
    }
  }, 60_000);
  it("end to end: a socket whose handshake was answered and that is still open at the boundary leaves the journey out", async () => {
    const upgrades = countOf("UPGRADE /ws-slow");
    const result = await answerWrites("Slow socket", 100, 1500, async () => {
      await reached("UPGRADE /ws-slow", upgrades);
      const opened = countOf("GET /api/slow-opened");
      releaseSlow.splice(0).forEach((accept) => accept());
      await reached("GET /api/slow-opened", opened);
    });
    expect(result).toBeUndefined();
  }, 90_000);
  it("end to end: a silent socket still open at the boundary call, closing within the bound, gives 0 (the boundary waits for it)", async () => {
    expect(await answerWrites("Late-closing socket", 100, 15_000)).toEqual({ c1: 0 });
  }, 90_000);
  // A request still pending when the page navigates away is dropped with its document and fires neither finished nor failed; it must not stay in flight for good.
  it("a POST pending when the page reloads, and a GET pending when it navigates, are not left in flight", async () => {
    const d = await open();
    try {
      const slowBefore = countOf("POST /api/slow");
      await d.click(await refOf(d, "Add then reload"));
      await reached("POST /api/slow", slowBefore);
      await d.reload();
      await quiet(d);
      const holdBefore = countOf("GET /api/hold");
      await d.click(await refOf(d, "Hold request"));
      await reached("GET /api/hold", holdBefore);
      expect(d.activity().inFlight).toBe(1);
      await d.go(`${base.origin}/?next=1`);
      await quiet(d);
    } finally {
      await bounded(d.close());
    }
  }, 60_000);
  it("a fragment jump sends no navigation, so a request pending on the page is still in flight after it", async () => {
    const d = await open();
    try {
      const before = countOf("GET /api/hold");
      await d.click(await refOf(d, "Hold request"));
      await reached("GET /api/hold", before);
      expect(d.activity().inFlight).toBe(1);
      await d.go(`${base.origin}/#top`);
      await settle(300);
      expect(d.activity().inFlight).toBe(1);
    } finally {
      await bounded(d.close());
    }
  }, 60_000);
  it("end to end: one socket frame in a journey leaves it out of writes_seen, never 0", async () => {
    expect(await answerWrites("Open and send")).toBeUndefined();
  }, 90_000);
  it("end to end: a plain read keeps its count of 0, and a POST counts 1", async () => {
    expect(await answerWrites("Read list")).toEqual({ c1: 0 });
    expect(await answerWrites("Post save")).toEqual({ c1: 1 });
  }, 90_000);
  it.each(["Token chain", "Delayed token chain", "Late post", "Debounced post"])("end to end: %s, clicked after a quiet page (1 s after the load), is charged to the first journey or left out, never 0", async (press) => {
    const seen = await chain(press, 1000);
    expectNeverZero(seen);
  }, 90_000);
  // Deterministic: the bound is raised so a loaded machine cannot hit it (quietMaxMs is a test-only option of the server; nothing outside the tests sets it).
  it("end to end: with the bound raised to 10 s, a debounced post clicked after a quiet page is charged to the first journey exactly", async () => {
    const seen = await chain("Debounced post", 1000, 10_000);
    expect(seen?.c1).toBe(1);
    expect(seen?.c2).toBe(0);
  }, 90_000);
  it("end to end: a held-open event stream (a GET that never finishes) does not make a journey unknown, and its late events are not writes", async () => {
    expect(await answerWrites("Open stream", 900)).toEqual({ c1: 0 });
  }, 90_000);
  // A fetch-read stream held open across journeys: no writes, so writes_seen is 0 (not unknown), and a real reload in the next journey is counted.
  const streamRun = async (press: string, quietMaxMs = 3000, hit?: string) => {
    const r = rig({}, { baseUrl: base.origin, openDriver: (cfg) => launchDriver(cfg), quietMaxMs, executablePath: EXE!, hostEnv: { PATH: process.env.PATH } }, false);
    try {
      await r.call("begin_journey", { id: "c1" });
      await r.call("open", { path: "/" });
      const snap = await r.call("snapshot");
      const ref = new RegExp(`(e\\d+)[^\\n]*${press}`).exec(snap.text)?.[1];
      expect(ref, snap.text.slice(0, 300)).toBeDefined();
      const before = hit === undefined ? 0 : countOf(hit);
      await r.call("click", { ref });
      // A click returns before the page's request is sent: when the test is about that request being pending, wait until the server has it.
      if (hit !== undefined) await reached(hit, before);
      const t0 = Date.now();
      await r.call("begin_journey", { id: "c2" });
      const boundaryMs = Date.now() - t0;
      await r.call("snapshot");
      await r.call("reload");
      await r.call("snapshot");
      const both = { journeys: ["c1", "c2"].map((id) => ({ id, result: "pass", steps: [{ did: "pressed the button", dom_fact: press }], console_errors: 0, undo_checked: true, reloaded: true })) };
      const out = await r.call("submit_answer", { envelope: both });
      expect(out.isError, out.text).toBe(false);
      const w = JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { writes_seen?: Record<string, number>; reloads_seen?: Record<string, number> };
      return { ...w, boundaryMs };
    } finally {
      await bounded(r.server.stop());
    }
  };
  it("end to end: a stream read with fetch() and a body reader, open across journeys with no writes, gives writes_seen 0 and counts a real reload", async () => {
    const a = await streamRun("Fetch stream");
    expect(a.writes_seen).toEqual({ c1: 0, c2: 0 });
    expect(a.reloads_seen?.c2).toBe(1);
  }, 90_000);
  it("end to end: a stream whose headers arrive 300 ms after the click still counts until they do, then stops counting", async () => {
    const a = await streamRun("Late-header stream");
    expect(a.boundaryMs).toBeGreaterThanOrEqual(250);
    expect(a.writes_seen).toEqual({ c1: 0, c2: 0 });
  }, 90_000);
  it("end to end: a JSON response held open (a long poll) is not a stream: the journey stays unknown", async () => {
    const a = await streamRun("Long poll", 1000, "GET /api/poll");
    // The first journey is left out. The second reloads the page, which ends the long poll with its document, so it is clean.
    expect(a.writes_seen?.c1).toBeUndefined();
  }, 90_000);
  it("a fetch-read stream stops being in flight once its headers arrive; a late-header one is in flight until then; a long poll stays in flight", async () => {
    const d = await open();
    try {
      const fetched = countOf("GET /api/stream");
      await d.click(await refOf(d, "Fetch stream"));
      await reached("GET /api/stream", fetched);
      await quiet(d);
      expect(d.activity().lastStartAgoMs === null || d.activity().lastStartAgoMs! > 0).toBe(true);
    } finally {
      await bounded(d.close());
    }
    const e = await open();
    try {
      await settle(700);
      const lateBefore = countOf("GET /api/stream-late");
      const clicked = Date.now();
      await e.click(await refOf(e, "Late-header stream"));
      await reached("GET /api/stream-late", lateBefore);
      expect(e.activity().inFlight).toBe(1);
      await quiet(e);
      // Only the page load is left in the start times. It is older than the click by the pause above; the stream's own start would not be.
      expect(e.activity().lastStartAgoMs!).toBeGreaterThanOrEqual(Date.now() - clicked + 400);
    } finally {
      await bounded(e.close());
    }
    const f = await open();
    try {
      await f.click(await refOf(f, "Long poll"));
      await settle(700);
      expect(f.activity().inFlight).toBe(1);
    } finally {
      await bounded(f.close());
    }
  }, 90_000);
  it("a stream whose headers have arrived leaves the start times too: the last start is the page load, not the stream", async () => {
    const d = await open();
    try {
      await settle(1000);
      const fetched = countOf("GET /api/stream");
      const clicked = Date.now();
      await d.click(await refOf(d, "Fetch stream"));
      await reached("GET /api/stream", fetched);
      await quiet(d);
      // The stream started after the click; the page load is over a second older than it. Only the latter may be the last start.
      const since = Date.now() - clicked;
      const ago = d.activity().lastStartAgoMs;
      expect(ago === null || ago >= since + 500, `${String(ago)} after ${since}`).toBe(true);
    } finally {
      await bounded(d.close());
    }
  }, 60_000);
  it("an open stream is not in flight, a POST is, and the stream's events add no write", async () => {
    const d = await open();
    try {
      await d.click(await refOf(d, "Open stream"));
      await settle(900);
      await quiet(d);
      expect(d.writes()).toBe(0);
      await d.click(await refOf(d, "Slow post"));
      await settle(500);
      expect(d.activity().inFlight).toBe(1);
      expect(d.writes()).toBe(1);
    } finally {
      await bounded(d.close());
    }
  }, 60_000);
  // The click starts work that lands after the tool call returned, and the next journey is begun at once. The first journey must be charged for what its click caused, or left out: never 0.
  // The security property, whatever the timing: the first journey's click caused a write, so its count is 1 or the journey is left out (fail closed), never 0; and when it is 1 the next journey saw none.
  const expectNeverZero = (seen: Record<string, number> | undefined, withC2 = true): void => {
    if (seen === undefined || seen.c1 === undefined) return;
    expect(seen.c1).toBe(1);
    if (withC2 && seen.c2 !== undefined) expect(seen.c2).toBe(0);
  };
  const chain = async (press: string, pause = 0, quietMaxMs = 3000): Promise<Record<string, number> | undefined> => {
    const r = rig({}, { baseUrl: base.origin, openDriver: (cfg) => launchDriver(cfg), quietMaxMs, executablePath: EXE!, hostEnv: { PATH: process.env.PATH } }, false);
    try {
      await r.call("begin_journey", { id: "c1" });
      await r.call("open", { path: "/" });
      const snap = await r.call("snapshot");
      const ref = new RegExp(`(e\\d+)[^\\n]*${press}`).exec(snap.text)?.[1];
      expect(ref, snap.text.slice(0, 300)).toBeDefined();
      // A pause longer than the quiet period, so the page-load requests are long past and only what the click starts can keep the boundary waiting.
      if (pause > 0) await settle(pause);
      await r.call("click", { ref });
      await r.call("begin_journey", { id: "c2" });
      await r.call("snapshot");
      const both = { journeys: ["c1", "c2"].map((id) => ({ id, result: "pass", steps: [{ did: "pressed the button", dom_fact: press }], console_errors: 0, undo_checked: true, reloaded: false })) };
      const out = await r.call("submit_answer", { envelope: both });
      expect(out.isError, out.text).toBe(false);
      return (JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { writes_seen?: Record<string, number> }).writes_seen;
    } finally {
      await bounded(r.server.stop());
    }
  };
  it("end to end: Token chain with the next journey begun right after the click is charged to the first journey or left out, never 0", async () => {
    expectNeverZero(await chain("Token chain"));
  }, 90_000);
  // A write started from a timer can fire after the boundary, so the server cannot promise it lands in the first journey: it is seen in one of the two, or a journey is left out.
  it.each(["Delayed token chain", "Late post", "Debounced post"])("end to end: %s with the next journey begun right after the click is seen in one of the two journeys, or one is left out", async (press) => {
    const seen = await chain(press);
    if (seen?.c1 !== undefined && seen.c2 !== undefined) expect(seen.c1 + seen.c2).toBeGreaterThanOrEqual(1);
  }, 90_000);
  it("end to end: a delayed POST still in flight at submit is waited for and counted", async () => {
    // On a loaded machine the bound may be hit first: then the journey is left out. Never 0.
    expectNeverZero(await answerWrites("Slow post", 400), false);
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
      await bounded(d.close());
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
      await bounded(d.close());
    }
  }, 60_000);

  const twoJourneys = async (first: string[], then: string[]): Promise<Record<string, number> | undefined> => {
    const r = rig({}, { baseUrl: base.origin, openDriver: (cfg) => launchDriver(cfg), quietMaxMs: 3000, executablePath: EXE!, hostEnv: { PATH: process.env.PATH } }, false);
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
    await bounded(r.server.stop());
    return written.writes_seen;
  };
  it("end to end: a worker's socket frame leaves its journey out, and the next journey too while the worker lives; known again after it ends", async () => {
    expect(await twoJourneys(["Worker socket"], ["Read list"])).toBeUndefined();
    expect(await twoJourneys(["Worker socket"], ["Stop worker"])).toBeUndefined();
    expect(await twoJourneys(["Quiet worker", "Stop worker"], ["Read list"])).toEqual({ c2: 0 });
  }, 120_000);
});

// Last in the file: it adds to what the server has received, which the counts above start from.
// D#6: these paths keep nothing in our own app's shell. In a customer's app they may be where it saves.
describe.skipIf(EXE === undefined || NO_SANDBOX)("the shell's own requests", () => {
  it("are our own list, and nothing else", () => {
    expect(OWN_APP_NOT_A_SAVE.source).toBe("^\\/api\\/(?:rum|csp-report|preferences|shell\\/session)\\/?$");
  });

  it.each([
    ["a customer's app", undefined, 4],
    ["our own app", true, 0],
  ] as const)("on the same paths, %s counts its writes", async (_who, ownApp, counted) => {
    const jobDir = mkdtempSync(path.join(work, "job-"));
    const d = await launchDriver({ base, executablePath: EXE!, jobDir, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined, ...(ownApp === undefined ? {} : { ownApp }) });
    try {
      await d.go(`${base.origin}/`);
      const before = countOf("POST /api/shell/session");
      await d.click(await refOf(d, "Shell paths"), 1);
      await reached("POST /api/shell/session", before);
      await settle();
      expect(d.writes()).toBe(counted);
    } finally {
      await bounded(d.close());
    }
  });
});

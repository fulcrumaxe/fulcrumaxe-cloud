// apps/workspace/test/apps-bridge-fixtures.test.mjs
//
// D#473 FA-05c, control C11: a preview window gets the fixture bridge, chosen by the shell when it makes the window, and nothing an app says can
// change that. FA-05.3: this whole file runs with the network and the database blocked (fetch and every socket connect throw, and are counted).
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBridge, createPreviewBridge } from "../shell/core/apps-bridge.js";
import { FIXTURES, fixtureTransport } from "../shell/core/apps-bridge-fixtures.js";
import { OPS, isPlainJson, MAX_MESSAGE_CHARS } from "../shell/core/apps-bridge-schema.js";

const INSTALL = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const tick = () => new Promise((r) => setTimeout(r, 15));
const open = [];
let attempts = [];
let realFetch;
let realConnect;

beforeEach(() => {
  attempts = [];
  realFetch = globalThis.fetch;
  realConnect = net.Socket.prototype.connect;
  globalThis.fetch = () => { attempts.push("fetch"); throw new Error("network blocked"); };
  net.Socket.prototype.connect = function blocked() { attempts.push("socket"); throw new Error("network and database blocked"); };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  net.Socket.prototype.connect = realConnect;
  open.splice(0).forEach((p) => p.close());
});

function world(make) {
  const listeners = [];
  const win = {
    document: { documentElement: { getAttribute: () => "midnight" } },
    addEventListener: (t, f) => { if (t === "message") listeners.push(f); },
    removeEventListener: () => {},
  };
  const bridge = make(win);
  const frame = { src: "https://app.example/a", contentWindow: { sent: [], postMessage(msg, target, ports) { this.sent.push({ msg, ports }); } }, addEventListener() {}, removeEventListener() {} };
  const post = (data) => listeners.forEach((f) => f({ source: frame.contentWindow, origin: "null", data, ports: [] }));
  return { bridge, frame, post };
}

/** Says hello (with whatever extra fields) and returns a function that calls over the port the shell handed back. */
async function connect(w, extra = {}) {
  w.post({ v: 1, type: "hello", ...extra });
  await tick();
  const port = w.frame.contentWindow.sent[0].ports[0];
  const inbox = [];
  port.onmessage = (e) => inbox.push(e.data);
  open.push(port);
  return async (op, args = {}, id = "1") => { port.postMessage({ v: 1, id, op, args }); await tick(); return inbox.shift(); };
}

describe("C11: the fixture bridge answers from bundled fixtures only", () => {
  it("has a fixture for every op in the table, and no fixture outside it (the table walk)", () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...OPS].sort());
    for (const op of OPS) {
      expect(isPlainJson(FIXTURES[op]), op).toBe(true);
      expect(JSON.stringify(FIXTURES[op]).length, op).toBeLessThan(MAX_MESSAGE_CHARS);
    }
  });

  it("answers every op over a real port with its fixture, and makes no request (FA-05.3, network and database blocked)", async () => {
    const w = world((win) => createPreviewBridge({ win }));
    w.bridge.attach({ iframe: w.frame });
    const call = await connect(w);
    for (const op of OPS) expect(await call(op, op === "backend.fetch" ? { method: "GET", path: "/" } : {}), op).toEqual({ v: 1, id: "1", ok: true, result: FIXTURES[op] });
    expect(attempts).toEqual([]);
  });

  it("hands out copies, so one window cannot change what the next one sees", async () => {
    const a = await fixtureTransport({ body: { op: "runs.list" } });
    a.body.result.items.length = 0;
    expect((await fixtureTransport({ body: { op: "runs.list" } })).body.result.items.length).toBe(1);
  });

  it("applies the same schema checks: a call outside the table or with a stray key is dropped and nothing answers", async () => {
    const w = world((win) => createPreviewBridge({ win }));
    const handle = w.bridge.attach({ iframe: w.frame });
    const call = await connect(w);
    expect(await call("engine.command")).toMatchObject({ ok: false, error: { code: "op_not_allowed" } }); // well-formed, but a preview window has no confirmation: refused, never sent
    expect(await call("nope.nope")).toBeUndefined();
    expect(handle.stats()).toMatchObject({ op: 1 });
  });

  it("refuses an op that has no fixture instead of guessing", async () => {
    expect(await fixtureTransport({ body: { op: "engine.command" } })).toEqual({ status: 403, body: { error: { code: "op_not_allowed" } } });
    expect((await fixtureTransport({ body: { op: "__proto__" } })).status).toBe(403);
  });
});

describe("C11: the window's type is fixed when the shell makes it", () => {
  it("a preview window's forged live hello (install id, hash, mode) gets fixture answers and causes zero requests", async () => {
    const w = world((win) => createPreviewBridge({ win }));
    w.bridge.attach({ iframe: w.frame, installId: INSTALL, bundleSha256: HASH });
    const call = await connect(w, { mode: "live", installId: INSTALL, bundleSha256: HASH, transport: "live" });
    expect(await call("runs.get")).toEqual({ v: 1, id: "1", ok: true, result: FIXTURES["runs.get"] });
    expect(attempts).toEqual([]);
  });

  it("a preview bridge ignores a transport handed to it, so the shell's fetch is not reachable from it", async () => {
    const seen = [];
    const w = world((win) => createPreviewBridge({ win, transport: async (r) => { seen.push(r); return { status: 200, body: { result: "live" } }; } }));
    w.bridge.attach({ iframe: w.frame });
    const call = await connect(w);
    expect((await call("repos.list")).result).toEqual(FIXTURES["repos.list"]);
    expect(seen).toEqual([]);
  });

  it("the live bridge refuses to attach a window without an install id and a hash, and never falls back to fixtures", () => {
    const w = world((win) => createBridge({ win }));
    expect(() => w.bridge.attach({ iframe: w.frame })).toThrow(/install id/);
    expect(() => w.bridge.attach({ iframe: w.frame, installId: INSTALL })).toThrow(/bundle hash/);
    expect(() => w.bridge.attach({ iframe: w.frame, installId: INSTALL, bundleSha256: "short" })).toThrow(/bundle hash/);
  });

  it("a live window never reads the fixtures: its answers come from its transport", async () => {
    const w = world((win) => createBridge({ win, transport: async () => ({ status: 200, body: { result: { from: "server" } } }) }));
    w.bridge.attach({ iframe: w.frame, installId: INSTALL, bundleSha256: HASH });
    const call = await connect(w);
    expect((await call("runs.get")).result).toEqual({ from: "server" });
  });
});

// apps/workspace/test/apps-bridge.test.mjs
//
// D#473 FA-05b: the shell side of the Forge apps bridge. Controls C2, C3, C4 and C16, each with the case that fails without it. The page, the frame and
// the browser's messaging are faked; the MessageChannel is Node's real one, so a port really carries what is posted.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBridge } from "../shell/core/apps-bridge.js";
import { BACKEND_BODY_MAX_BYTES, BACKEND_METHODS, BACKEND_PATH_MAX_CHARS, CALL_KEYS, ERROR_KEYS, ERROR_MESSAGES, HELLO_TYPE, MAX_MESSAGE_CHARS, OK_KEYS, OPS, REPLY_KEYS, WINDOW_CAP_PER_MINUTE, checkCall, isHello, isPlainJson, mapError } from "../shell/core/apps-bridge-schema.js";

const INSTALL_A = "11111111-1111-4111-8111-111111111111";
const INSTALL_B = "22222222-2222-4222-8222-222222222222";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const SHELL_DIR = fileURLToPath(new URL("../shell/", import.meta.url));
const OPS_TS = fileURLToPath(new URL("../../../packages/api/src/appBridge/ops.ts", import.meta.url));

const tick = () => new Promise((r) => setTimeout(r, 15));
const open = [];

function fakeWorld(transportImpl) {
  const listeners = [];
  const win = {
    document: { documentElement: { getAttribute: () => "midnight" } },
    addEventListener: (t, f) => { if (t === "message") listeners.push(f); },
    removeEventListener: (t, f) => { const i = listeners.indexOf(f); if (i >= 0) listeners.splice(i, 1); },
  };
  const calls = [];
  const transport = transportImpl || (async (req) => ({ status: 200, body: { result: { echoed: req.body.op } } }));
  let clock = 1_000_000;
  const bridge = createBridge({ win, now: () => clock, transport: async (req) => { calls.push(req); return transport(req); } });
  const post = (event) => listeners.forEach((f) => f(event));
  const makeFrame = (name) => {
    const frame = { name, src: "https://app.example/a", contentWindow: { sent: [], postMessage(msg, target, ports) { this.sent.push({ msg, target, ports }); } }, handlers: {} };
    frame.addEventListener = (t, f) => { frame.handlers[t] = f; };
    frame.removeEventListener = () => {};
    frame.load = () => frame.handlers.load();
    return frame;
  };
  return { listeners, bridge, calls, post, makeFrame, tick: (ms) => { clock += ms; } };
}

/** An app inside `frame`: says hello from the frame's own window, and returns the port the shell handed back (or null). */
async function hello(world, frame, extra = {}, origin = "null") {
  const before = frame.contentWindow.sent.length;
  world.post({ source: frame.contentWindow, origin, data: { v: 1, type: HELLO_TYPE, ...extra }, ports: [] });
  await tick();
  const reply = frame.contentWindow.sent[before];
  if (!reply) return null;
  const port = reply.ports[0];
  const inbox = [];
  port.onmessage = (e) => inbox.push(e.data);
  open.push(port);
  return { reply, port, inbox };
}

const attach = (w, frame, extra = {}) => w.bridge.attach({ iframe: frame, installId: INSTALL_A, bundleSha256: HASH_A, ...extra });
const callMsg = (id = "1", op = "runs.list", args = {}) => ({ v: 1, id, op, args });

afterEach(() => { open.splice(0).forEach((p) => p.close()); });

describe("C2: the shell decides which install a window belongs to", () => {
  it("sends every call to the window's own install and hash, whatever the hello names", async () => {
    const w = fakeWorld();
    const frameA = w.makeFrame("a");
    const frameB = w.makeFrame("b");
    attach(w, frameA);
    w.bridge.attach({ iframe: frameB, installId: INSTALL_B, bundleSha256: HASH_B });
    const a = await hello(w, frameA, { installId: INSTALL_B, bundleSha256: HASH_B, install_id: INSTALL_B });
    a.port.postMessage(callMsg());
    await tick();
    expect(w.calls).toEqual([{ installId: INSTALL_A, body: { op: "runs.list", args: {}, bundle_sha256: HASH_A } }]);
  });

  it("drops a call that names an install id or a hash, because the keys are exactly {v,id,op,args}", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const handle = attach(w, frame);
    const a = await hello(w, frame);
    a.port.postMessage({ ...callMsg("1"), installId: INSTALL_B });
    a.port.postMessage({ ...callMsg("2"), bundle_sha256: HASH_B });
    await tick();
    expect(w.calls).toEqual([]);
    expect(handle.stats().shape).toBe(2);
  });

  it("refuses to bind a window with no install id or no hash", () => {
    const w = fakeWorld();
    expect(() => w.bridge.attach({ iframe: w.makeFrame("x"), installId: "", bundleSha256: HASH_A })).toThrow();
    expect(() => w.bridge.attach({ iframe: w.makeFrame("x"), installId: INSTALL_A, bundleSha256: "abc" })).toThrow();
  });
});

describe("FA-06.2: engine.command is answered by the window's own handler, never sent to the server", () => {
  const send = async (w, frame, args = { repoId: "r", kind: "pause_loop" }) => {
    const a = await hello(w, frame);
    a.port.postMessage(callMsg("7", "engine.command", args));
    await tick();
    return a.inbox;
  };

  it("hands the call's args to the window's handler and relays its answer; nothing goes to the transport", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const seen = [];
    attach(w, frame, { engineCommand: async (args) => { seen.push(args); return { ok: true, result: { state: "sent" } }; } });
    const inbox = await send(w, frame);
    expect(seen).toEqual([{ repoId: "r", kind: "pause_loop" }]);
    expect(inbox).toEqual([{ v: 1, id: "7", ok: true, result: { state: "sent" } }]);
    expect(w.calls).toEqual([]);
  });

  it("answers a handler's refusal with the closed message for its code, and anything odd or thrown as `internal`", async () => {
    for (const [impl, code] of [
      [async () => ({ ok: false, code: "declined" }), "declined"],
      [async () => ({ ok: false, code: "not-a-known-code" }), "internal"],
      [async () => { throw new Error("secret detail"); }, "internal"],
    ]) {
      const w = fakeWorld();
      const frame = w.makeFrame("a");
      attach(w, frame, { engineCommand: impl });
      const inbox = await send(w, frame);
      expect(inbox).toEqual([{ v: 1, id: "7", ok: false, error: { code, message: ERROR_MESSAGES[code] } }]);
      expect(w.calls).toEqual([]);
    }
  });

  it("a window with no handler is refused `op_not_allowed`, and the call still never reaches the transport", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    attach(w, frame);
    const inbox = await send(w, frame);
    expect(inbox).toEqual([{ v: 1, id: "7", ok: false, error: { code: "op_not_allowed", message: ERROR_MESSAGES.op_not_allowed } }]);
    expect(w.calls).toEqual([]);
  });
});

describe("C3: the bridge is the shell's only message listener, one hello per page load", () => {
  it("registers one window listener for any number of windows, and removes it with the last one", () => {
    const w = fakeWorld();
    const h1 = attach(w, w.makeFrame("a"));
    const h2 = w.bridge.attach({ iframe: w.makeFrame("b"), installId: INSTALL_B, bundleSha256: HASH_B });
    expect(w.listeners).toHaveLength(1);
    h1.detach();
    expect(w.listeners).toHaveLength(1);
    h2.detach();
    expect(w.listeners).toHaveLength(0);
  });

  it("finds exactly one window message listener in the shell source", () => {
    const hits = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(js|mjs)$/.test(name)) {
          const file = p.slice(SHELL_DIR.length);
          readFileSync(p, "utf8").split("\n").forEach((line) => {
            for (const m of line.matchAll(/([\w$]*)\.addEventListener\(\s*["']message["']/g)) hits.push({ file, receiver: m[1] });
            if (/(^|[^.\w])addEventListener\(\s*["']message["']/.test(line)) hits.push({ file, receiver: "(bare)" });
            if (/\b(window|self|globalThis|top|parent)\.onmessage\s*=/.test(line)) hits.push({ file, receiver: "onmessage" });
          });
        }
      }
    };
    walk(SHELL_DIR);
    expect(hits.filter((h) => h.file === "core/apps-bridge.js")).toEqual([{ file: "core/apps-bridge.js", receiver: "win" }]);
    // Every other message listener in the shell is on a WebSocket, which no app can reach.
    for (const h of hits.filter((x) => x.file !== "core/apps-bridge.js")) expect(h.receiver).toMatch(/sock|ws/i);
  });

  it("never uses a port the app supplies, and replies with a closed set of fields", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    attach(w, frame);
    const own = new MessageChannel();
    open.push(own.port1, own.port2);
    const seen = [];
    own.port1.onmessage = (e) => seen.push(e.data);
    w.post({ source: frame.contentWindow, origin: "null", data: { v: 1, type: HELLO_TYPE }, ports: [own.port2] });
    await tick();
    const sent = frame.contentWindow.sent[0];
    expect(Object.keys(sent.msg).sort()).toEqual([...REPLY_KEYS].sort());
    expect(sent.msg).toEqual({ v: 1, theme: "midnight" });
    expect(sent.ports).toHaveLength(1);
    expect(sent.ports[0]).not.toBe(own.port2);
    await tick();
    expect(seen).toEqual([]); // nothing was ever posted on the port the app handed over
    // The app talks on the channel it supplied: a bridge that adopted it as the call channel would serve this.
    own.port1.postMessage(callMsg("on-app-port"));
    await tick();
    expect(w.calls).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("keeps the channel through the first load, drops a second hello, and after a later load closes the old port and takes one new hello", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const handle = attach(w, frame);
    const first = await hello(w, frame); // the app's hello comes before its frame's load event
    expect(first).not.toBeNull();
    frame.load(); // the first load is the page that is already talking
    first.port.postMessage(callMsg("one"));
    await tick();
    expect(w.calls).toHaveLength(1);
    expect(await hello(w, frame)).toBeNull();
    expect(handle.stats().extra_hello).toBe(1);
    frame.load(); // a new page
    first.port.postMessage(callMsg("late")); // the old channel is closed: nothing is served
    await tick();
    expect(w.calls).toHaveLength(1);
    const second = await hello(w, frame);
    expect(second).not.toBeNull();
    second.port.postMessage(callMsg("two"));
    await tick();
    expect(w.calls).toHaveLength(2);
  });

  it("reload() closes the old channel and takes the new page's early hello, once", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const handle = attach(w, frame);
    const first = await hello(w, frame);
    frame.load();
    handle.reload();
    first.port.postMessage(callMsg("late"));
    await tick();
    expect(w.calls).toEqual([]);
    const second = await hello(w, frame); // before the new page's load
    expect(second).not.toBeNull();
    frame.load(); // consumed: the new page keeps its channel
    second.port.postMessage(callMsg("two"));
    await tick();
    expect(w.calls).toHaveLength(1);
    expect(await hello(w, frame)).toBeNull();
  });

  it("ignores a message from any other source, and one from the wrong origin", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const handle = attach(w, frame);
    const stranger = { sent: [], postMessage() { this.sent.push(1); } };
    w.post({ source: stranger, origin: "null", data: { v: 1, type: HELLO_TYPE }, ports: [] });
    w.post({ source: null, origin: "null", data: { v: 1, type: HELLO_TYPE }, ports: [] });
    expect(await hello(w, frame, {}, "https://evil.example")).toBeNull();
    expect(handle.stats().origin).toBe(1);
    expect(stranger.sent).toEqual([]);
    expect(frame.contentWindow.sent).toEqual([]);
    expect(await hello(w, frame)).not.toBeNull(); // the right source with the right origin still works: the refused ones did not use up the hello
  });

  it("does not accept a malformed hello, and keeps the slot for a good one", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const handle = attach(w, frame);
    w.post({ source: frame.contentWindow, origin: "null", data: { v: 2, type: HELLO_TYPE }, ports: [] });
    w.post({ source: frame.contentWindow, origin: "null", data: "hello", ports: [] });
    await tick();
    expect(handle.stats().bad_hello).toBe(2);
    expect(await hello(w, frame)).not.toBeNull();
  });
});

describe("C4: message shape and size, and the per-window cap", () => {
  const good = callMsg("x");
  const cyclic = {}; cyclic.self = cyclic;
  const cases = [
    ["a call that is not an object", "nope", "shape"],
    ["a cyclic object", { ...good, args: cyclic }, "not_plain"],
    ["an ArrayBuffer", { ...good, args: { b: new ArrayBuffer(8) } }, "not_plain"],
    ["a Blob", { ...good, args: { b: new Blob(["x"]) } }, "not_plain"],
    ["a Map", { ...good, args: { m: new Map() } }, "not_plain"],
    ["a class instance", { ...good, args: { d: new Date() } }, "not_plain"],
    ["a non-finite number", { ...good, args: { n: Infinity } }, "not_plain"],
    ["a 300 KB string", { ...good, args: { s: "x".repeat(300 * 1024) } }, "size"],
    ["an extra key", { ...good, extra: 1 }, "shape"],
    ["a missing key", { v: 1, id: "x", op: "runs.list" }, "shape"],
    ["version 2", { ...good, v: 2 }, "version"],
    ["an empty id", { ...good, id: "" }, "id"],
    ["a 65-character id", { ...good, id: "i".repeat(65) }, "id"],
    ["a numeric id", { ...good, id: 7 }, "id"],
    ["an op outside the table", { ...good, op: "runs.delete" }, "op"],
    ["args as an array", { ...good, args: [] }, "args"],
  ];
  it("accepts the confirm op as a well-formed call (the shell answers it, the server never does)", () => {
    expect(checkCall({ ...good, op: "engine.command" }).ok).toBe(true);
  });
  for (const [name, data, reason] of cases) {
    it(`drops ${name}`, () => {
      expect(checkCall(data)).toEqual({ ok: false, reason });
    });
  }

  it("refuses a __proto__ key at any depth (built with JSON.parse, which makes it an own key)", () => {
    const top = JSON.parse('{"v":1,"id":"x","op":"runs.list","args":{"__proto__":{"admin":true}}}');
    const deep = JSON.parse('{"v":1,"id":"x","op":"runs.list","args":{"a":[{"__proto__":{"x":1}}]}}');
    expect(checkCall(top)).toEqual({ ok: false, reason: "not_plain" });
    expect(checkCall(deep)).toEqual({ ok: false, reason: "not_plain" });
    expect(isPlainJson(JSON.parse('{"ok":{"fine":1}}'))).toBe(true);
  });

  it("refuses a shared-reference object nested 25 and 32 deep, and a huge sparse array, in milliseconds (CWE-400)", () => {
    const dag = (n) => { let x = {}; for (let i = 0; i < n; i++) x = { a: x, b: x }; return x; };
    const sparse = []; sparse.length = 2 ** 32 - 1;
    for (const args of [dag(25), dag(32), { a: sparse }, { a: [dag(25), dag(25)] }]) {
      const t = performance.now();
      expect(checkCall({ ...callMsg("x"), args })).toEqual({ ok: false, reason: "not_plain" });
      expect(performance.now() - t).toBeLessThan(200);
    }
    const t = performance.now();
    expect(isHello({ v: 1, type: HELLO_TYPE, extra: dag(32) })).toBe(false); // the hello path walks the same payload
    expect(isHello({ v: 1, type: HELLO_TYPE, extra: sparse })).toBe(false);
    expect(performance.now() - t).toBeLessThan(200);
    expect(isHello({ v: 1, type: HELLO_TYPE, extra: { fine: [1, 2, { a: "b" }] } })).toBe(true);
  });

  it("refuses an object seen twice even when it is not a cycle, and a message with more nodes than the budget", () => {
    const shared = { n: 1 };
    expect(isPlainJson({ a: shared, b: shared })).toBe(false);
    expect(isPlainJson({ a: { n: 1 }, b: { n: 1 } })).toBe(true);
    expect(isPlainJson(new Array(300 * 1024).fill(1))).toBe(false);
  });

  it("accepts a good call, a 64-character id and a message at the size limit", () => {
    expect(checkCall(good).ok).toBe(true);
    expect(checkCall({ ...good, id: "i".repeat(64) }).ok).toBe(true);
    const base = JSON.stringify({ ...good, args: { s: "" } }).length;
    expect(checkCall({ ...good, args: { s: "x".repeat(MAX_MESSAGE_CHARS - base) } }).ok).toBe(true);
    expect(checkCall({ ...good, args: { s: "x".repeat(MAX_MESSAGE_CHARS - base + 1) } })).toEqual({ ok: false, reason: "size" });
  });

  it("caps a window at 120 calls a minute, drops and counts the excess, and serves again in the next minute", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const handle = attach(w, frame);
    const a = await hello(w, frame);
    for (let i = 0; i < WINDOW_CAP_PER_MINUTE + 30; i++) a.port.postMessage(callMsg(String(i)));
    await tick();
    expect(w.calls).toHaveLength(WINDOW_CAP_PER_MINUTE);
    expect(handle.stats().rate).toBe(30);
    w.tick(61_000);
    a.port.postMessage(callMsg("next"));
    await tick();
    expect(w.calls).toHaveLength(WINDOW_CAP_PER_MINUTE + 1);
  });

  it("does not let one window's flood use another window's cap", async () => {
    const w = fakeWorld();
    const f1 = w.makeFrame("a");
    const f2 = w.makeFrame("b");
    attach(w, f1);
    w.bridge.attach({ iframe: f2, installId: INSTALL_B, bundleSha256: HASH_B });
    const a = await hello(w, f1);
    const b = await hello(w, f2);
    for (let i = 0; i < WINDOW_CAP_PER_MINUTE + 5; i++) a.port.postMessage(callMsg(String(i)));
    b.port.postMessage(callMsg("b1"));
    await tick();
    expect(w.calls.filter((c) => c.installId === INSTALL_B)).toHaveLength(1);
  });
});

describe("C16: errors come from a closed set with fixed messages", () => {
  it("answers a 500 with only the internal code and its fixed message, relaying no stack, message or request id", async () => {
    const body = { error: { code: "internal_error", message: "relation app_bridge_calls missing at pg.js:42", request_id: "req_123", stack: "Error: boom" } };
    const w = fakeWorld(async () => ({ status: 500, body }));
    const frame = w.makeFrame("a");
    attach(w, frame);
    const a = await hello(w, frame);
    a.port.postMessage(callMsg("1", "runs.get", { id: "r" }));
    await tick();
    expect(a.inbox).toEqual([{ v: 1, id: "1", ok: false, error: { code: "internal", message: ERROR_MESSAGES.internal } }]);
    expect(JSON.stringify(a.inbox)).not.toMatch(/req_123|pg\.js|boom|app_bridge_calls/);
    expect(Object.keys(a.inbox[0]).sort()).toEqual([...ERROR_KEYS].sort());
  });

  it("answers a thrown transport (network down) with internal", async () => {
    const w = fakeWorld(async () => { throw new Error("ECONNRESET secret-host:5432"); });
    const frame = w.makeFrame("a");
    attach(w, frame);
    const a = await hello(w, frame);
    a.port.postMessage(callMsg());
    await tick();
    expect(a.inbox[0].error).toEqual({ code: "internal", message: ERROR_MESSAGES.internal });
  });

  it("maps the server's codes to the closed table, drops the scope suffix, and falls back on the status for an unknown code", () => {
    const code = (status, c) => mapError(status, { error: { code: c, message: "m", request_id: "r" } });
    expect(code(403, "scope_not_approved:runs:read")).toEqual({ code: "scope_not_approved", message: ERROR_MESSAGES.scope_not_approved });
    expect(code(409, "version_not_approved").code).toBe("version_not_approved");
    expect(code(404, "app_not_installed").code).toBe("app_not_installed");
    expect(code(404, "not_found").code).toBe("not_found");
    expect(code(403, "workspace_paused").code).toBe("workspace_paused");
    expect(code(503, "audit_unavailable").code).toBe("audit_unavailable");
    expect(code(401, "unauthenticated").code).toBe("signed_out");
    expect(code(429, "whatever").code).toBe("rate_limited");
    expect(code(422, "weird_new_code").code).toBe("invalid_request");
    expect(code(502, "weird_new_code").code).toBe("internal");
    expect(mapError(500, null).code).toBe("internal");
    expect(mapError(400, { error: { code: "signed_out" } }).code).toBe("invalid_request"); // a server cannot choose a shell-only code
    for (const m of Object.values(ERROR_MESSAGES)) expect(m).not.toMatch(/null|undefined/);
  });

  it("tells the shell about a refusal, for its reload, removed and paused states, and hands the app only the closed answer", async () => {
    const refusals = [];
    const w = fakeWorld(async () => ({ status: 409, body: { error: { code: "version_not_approved", message: "m", request_id: "r" } } }));
    const frame = w.makeFrame("a");
    attach(w, frame, { onRefusal: (c) => refusals.push(c) });
    const a = await hello(w, frame);
    a.port.postMessage(callMsg());
    await tick();
    expect(refusals).toEqual(["version_not_approved"]);
    expect(a.inbox[0].error.code).toBe("version_not_approved");
  });

  it("relays only the result of a good call, never the response envelope", async () => {
    const w = fakeWorld(async () => ({ status: 200, body: { result: { data: [1] }, session: "s3cret", request_id: "r" } }));
    const frame = w.makeFrame("a");
    attach(w, frame);
    const a = await hello(w, frame);
    a.port.postMessage(callMsg());
    await tick();
    expect(a.inbox).toEqual([{ v: 1, id: "1", ok: true, result: { data: [1] } }]);
    expect(Object.keys(a.inbox[0]).sort()).toEqual([...OK_KEYS].sort());
  });
});

describe("the message format FE-01 builds against", () => {
  it("pins every key set and the closed op table", () => {
    expect([...CALL_KEYS]).toEqual(["v", "id", "op", "args"]);
    expect([...REPLY_KEYS]).toEqual(["v", "theme"]);
    expect([...OK_KEYS]).toEqual(["v", "id", "ok", "result"]);
    expect([...ERROR_KEYS]).toEqual(["v", "id", "ok", "error"]);
    expect(HELLO_TYPE).toBe("hello");
    expect([...OPS].sort()).toEqual([
      "backend.fetch", "discussions.comments", "discussions.get", "discussions.list", "discussions.postComment", "engine.getRepo", "engine.listRepos", "engine.timeline", "repos.get", "repos.list", "runs.cancel", "runs.get",
      "runs.list", "work_items.get", "work_items.list", "work_items.setPriority", "work_items.timeline",
    ]);
    expect(Object.keys(ERROR_MESSAGES).sort()).toEqual([
      "app_not_installed", "app_taken_down", "audit_unavailable", "declined", "forbidden_role", "internal", "invalid_request", "not_found", "op_not_allowed", "rate_limited",
      "scope_not_approved", "signed_out", "surface_off", "version_not_approved", "workspace_paused",
    ]);
  });

  it("matches the server's dispatch ops (read from the server's table source)", () => {
    const src = readFileSync(OPS_TS, "utf8");
    const serverOps = [...src.matchAll(/(?:read\(|\{ op: )"([a-z_]+\.[A-Za-z_]+)"/g)].map((m) => m[1]).filter((o) => o !== "engine.command");
    // No allow-list: every server op but the confirm op is in the shell's table, and the other way round.
    expect([...serverOps].sort()).toEqual([...OPS].sort());
  });
});

const RELAY_TS = fileURLToPath(new URL("../../../packages/api/src/appBridge/relay.ts", import.meta.url));

describe("FA-14b: backend.fetch is checked in the shell before it leaves", () => {
  const fetchCall = (args, id = "f1") => ({ v: 1, id, op: "backend.fetch", args });
  const good = { method: "POST", path: "/items/1?x=a%2Fb", body: "{}" };

  it("uses the relay's figures (read from the relay's source)", () => {
    const src = readFileSync(RELAY_TS, "utf8");
    const [, k, m] = /RELAY_BODY_MAX_BYTES = (\d+) \* (\d+);/.exec(src);
    expect(BACKEND_BODY_MAX_BYTES).toBe(Number(k) * Number(m));
    expect([...BACKEND_METHODS]).toEqual([...src.match(/const METHODS = \[([^\]]+)\]/)[1].matchAll(/"([A-Z]+)"/g)].map((x) => x[1]));
    expect(BACKEND_PATH_MAX_CHARS).toBe(Number(/path\.length > (\d+)/.exec(src)[1]));
  });

  const refused = [
    ["a method outside the set", { ...good, method: "TRACE" }, "backend_method"],
    ["a lowercase method", { ...good, method: "get" }, "backend_method"],
    ["no method", { path: "/a" }, "backend_method"],
    ["a dot-dot segment", { ...good, path: "/a/../b" }, "backend_path"],
    ["an encoded dot-dot segment", { ...good, path: "/a/%2E%2e/b" }, "backend_path"],
    ["a mixed encoded dot-dot segment", { ...good, path: "/a/.%2e/b" }, "backend_path"],
    ["a mixed encoded dot-dot segment, other order", { ...good, path: "/a/%2e./b" }, "backend_path"],
    ["a mixed encoded dot-dot segment, upper case", { ...good, path: "/a/.%2E" }, "backend_path"],
    ["a double slash", { ...good, path: "/a//b" }, "backend_path"],
    ["a leading double slash", { ...good, path: "//host/a" }, "backend_path"],
    ["a backslash", { ...good, path: "/a\\b" }, "backend_path"],
    ["a NUL", { ...good, path: "/a\u0000b" }, "backend_path"],
    ["a leftover percent", { ...good, path: "/a%zz" }, "backend_path"],
    ["a trailing percent", { ...good, path: "/a%" }, "backend_path"],
    ["an absolute URL", { ...good, path: "https://evil.example/a" }, "backend_path"],
    ["a path without a leading slash", { ...good, path: "a/b" }, "backend_path"],
    ["a path over 2048 characters", { ...good, path: "/" + "a".repeat(2048) }, "backend_path"],
    ["a body over the cap", { ...good, body: "x".repeat(1024 * 1024 + 1) }, "backend_body_size"],
    ["a body over the cap in bytes, not characters", { ...good, body: "é".repeat(600 * 1024) }, "backend_body_size"],
    ["a body on a GET", { method: "GET", path: "/a", body: "x" }, "backend_args"],
    ["a body that is not text", { ...good, body: { a: 1 } }, "backend_args"],
    ["an extra key", { ...good, headers: {} }, "backend_args"],
  ];
  for (const [name, args, reason] of refused) {
    it(`refuses ${name} with ${reason}`, () => {
      expect(checkCall(fetchCall(args))).toEqual({ ok: false, reason });
    });
  }

  it("accepts the relay's shape and leaves an encoded slash alone", () => {
    for (const args of [good, { method: "GET", path: "/" }, { method: "DELETE", path: "/a/b%2Fc" }, { method: "PUT", path: "/a", body: "x".repeat(1024 * 1024 - 1) }]) {
      const r = checkCall(fetchCall(args));
      // The message cap (256 KiB) is the smaller limit for a big body; the body rule itself passes.
      expect(r.ok || r.reason === "size").toBe(true);
    }
    expect(checkCall(fetchCall(good))).toEqual({ ok: true, call: { id: "f1", op: "backend.fetch", args: good } });
    expect(checkCall(fetchCall({ method: "DELETE", path: "/a/b%2Fc" })).ok).toBe(true);
  });

  it("sends a valid call on unchanged, and an invalid one never reaches the transport (answered invalid_request, counted)", async () => {
    const w = fakeWorld();
    const frame = w.makeFrame("a");
    const handle = attach(w, frame);
    const a = await hello(w, frame);
    a.port.postMessage(fetchCall(good, "ok"));
    a.port.postMessage(fetchCall({ ...good, path: "/a/../b" }, "bad"));
    a.port.postMessage(fetchCall({ ...good, body: "x".repeat(2 * 1024 * 1024) }, "big"));
    await tick();
    expect(w.calls.map((c) => c.body)).toEqual([{ op: "backend.fetch", args: good, bundle_sha256: HASH_A }]);
    expect(a.inbox.find((m) => m.id === "ok").ok).toBe(true);
    expect(a.inbox.find((m) => m.id === "bad")).toEqual({ v: 1, id: "bad", ok: false, error: { code: "invalid_request", message: ERROR_MESSAGES.invalid_request } });
    expect(a.inbox.find((m) => m.id === "big").error.code).toBe("invalid_request");
    expect(handle.stats()).toMatchObject({ backend_path: 1, backend_body_size: 1 });
  });
});

// apps/workspace/e2e/apps-bridge.spec.ts
//
// D#473 FA-05b: the apps bridge in real Chromium (jsdom enforces neither the sandbox nor the frame's real origin and source). A host page stands
// for the shell and loads the real bridge module; fixture apps run in sandboxed iframes from a different origin (`localhost` against the shell's
// `127.0.0.1`, both served by one local static server). The shell's own request is a recorded stub: this spec is about who may talk, not the server.
// Runs under every project (desktop and phone).
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test, type Frame, type Page } from "@playwright/test";

const CORE = (f: string): string => readFileSync(fileURLToPath(new URL(`../shell/core/${f}`, import.meta.url)), "utf8");
const INSTALL_A = "11111111-1111-4111-8111-111111111111";
const INSTALL_B = "22222222-2222-4222-8222-222222222222";
const HASH_A = "a".repeat(64);

const HOST = `<!doctype html><title>shell</title><body><script type="module">
import { createBridge } from "/core/apps-bridge.js";
window.calls = [];
const bridge = createBridge({ transport: async (req) => { window.calls.push(req); return { status: 200, body: { result: { ok: true, op: req.body.op } } }; } });
window.handles = {};
window.mount = (name, o) => {
  const f = document.createElement("iframe");
  f.name = name;
  if (o.sandbox !== false) f.setAttribute("sandbox", "allow-scripts");
  window.handles[name] = bridge.attach({ iframe: f, installId: o.installId, bundleSha256: o.hash, origins: o.origins });
  f.src = o.src;
  document.body.append(f);
};
window.plain = (name, src) => { const f = document.createElement("iframe"); f.name = name; f.setAttribute("sandbox", "allow-scripts"); f.src = src; document.body.append(f); };
window.reload = (name) => window.handles[name].reload();
// A heartbeat on the shell's main thread: the longest gap between ticks is how long the shell was frozen.
window.maxGap = 0;
let last = performance.now();
setInterval(() => { const n = performance.now(); window.maxGap = Math.max(window.maxGap, n - last); last = n; }, 20);
window.ready = true;
</script></body>`;

// One page, three roles. "app" talks to the shell only through the port it is given; "sibling" and "child" try to speak as someone else.
const APP = `<!doctype html><title>app</title><body><script>
const q = new URLSearchParams(location.search);
const role = q.get("role") || "app";
window.port = null; window.inbox = []; window.replies = []; window.posted = false;
window.addEventListener("message", (e) => {
  if (e.source !== parent && e.source !== window.opener) return; // only what the shell (or whoever opened this page) says counts as a reply
  window.replies.push(e.data);
  if (e.ports[0] && !window.port) { window.port = e.ports[0]; window.port.onmessage = (ev) => window.inbox.push(ev.data); }
});
const claim = q.get("claim") ? { installId: q.get("claim"), bundleSha256: "b".repeat(64) } : {};
window.hello = () => parent.postMessage({ v: 1, type: "hello", ...claim }, "*");
const forged = (target) => { target.postMessage({ v: 1, type: "hello" }, "*"); target.postMessage({ v: 1, id: "f", op: "runs.list", args: {} }, "*"); };
if (q.get("hostile") === "1") { let x = {}; for (let i = 0; i < 32; i++) x = { a: x, b: x }; parent.postMessage({ v: 1, type: "hello", extra: x }, "*"); }
if (role === "app" && q.get("hello") === "1") window.hello();
if (role === "sibling") { forged(parent); window.posted = true; }
if (role === "popup") { forged(window.opener); window.posted = true; }
if (role === "child-parent") {
  const c = document.createElement("iframe");
  c.srcdoc = "<script>window.top.postMessage({ v: 1, type: 'hello' }, '*'); window.top.postMessage({ v: 1, id: 'f', op: 'runs.list', args: {} }, '*'); parent.postMessage('child-done', '*');<\\/script>";
  document.body.append(c);
  window.addEventListener("message", (e) => { if (e.data === "child-done") window.posted = true; });
}
</script>`;

/** What the host page and the fixture app expose to this spec (the page scripts above define them). */
interface Probe {
  ready?: boolean;
  calls: unknown[];
  handles: Record<string, { stats(): Record<string, number>; reload(): void }>;
  mount(name: string, o: unknown): void;
  plain(name: string, src: string): void;
  reload(name: string): void;
  port: MessagePort | null;
  inbox: unknown[];
  replies: unknown[];
  posted: boolean;
  oldPage?: boolean;
  hello(): void;
  maxGap: number;
}

let server: Server;
let shell = "";
let appOrigin = "";

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const send = (type: string, body: string): void => { res.writeHead(200, { "Content-Type": type }); res.end(body); };
    if (path === "/host.html") return send("text/html", HOST);
    if (path === "/app.html") return send("text/html", APP);
    if (path === "/core/apps-bridge.js") return send("text/javascript", CORE("apps-bridge.js"));
    if (path === "/core/apps-bridge-schema.js") return send("text/javascript", CORE("apps-bridge-schema.js"));
    if (path === "/core/apps-bridge-fixtures.js") return send("text/javascript", CORE("apps-bridge-fixtures.js"));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  shell = `http://127.0.0.1:${port}`;
  appOrigin = `http://localhost:${port}`;
});
test.afterAll(async () => { await new Promise((r) => server.close(r)); });

async function openHost(page: Page): Promise<void> {
  await page.goto(`${shell}/host.html`);
  await page.waitForFunction(() => (window as unknown as Probe).ready === true);
}
const mount = (page: Page, name: string, o: Record<string, unknown>): Promise<void> => page.evaluate(([n, opts]) => (window as unknown as Probe).mount(n, opts), [name, o] as const);
const calls = (page: Page): Promise<unknown[]> => page.evaluate(() => (window as unknown as Probe).calls);
const stats = (page: Page, name: string): Promise<Record<string, number>> => page.evaluate((n) => (window as unknown as Probe).handles[n].stats(), name);
const appUrl = (qs: string): string => `${appOrigin}/app.html?${qs}`;
async function frameOf(page: Page, name: string): Promise<Frame> {
  await expect.poll(() => page.frame({ name }) !== null).toBe(true);
  return page.frame({ name })!;
}
const hasPort = async (f: Frame): Promise<boolean> => f.evaluate(() => (window as unknown as Probe).port !== null).catch(() => false);
const call = (f: Frame, msg: unknown): Promise<void> => f.evaluate((m) => (window as unknown as Probe).port!.postMessage(m), msg);

test("a call from the app reaches the server with the window's own install and hash, and the answer comes back", async ({ page }) => {
  await openHost(page);
  await mount(page, "a", { installId: INSTALL_A, hash: HASH_A, src: appUrl("hello=1") });
  const f = await frameOf(page, "a");
  await expect.poll(() => hasPort(f)).toBe(true);
  expect(await f.evaluate(() => (window as unknown as Probe).replies[0])).toEqual({ v: 1, theme: "default" });
  await call(f, { v: 1, id: "1", op: "runs.list", args: { limit: 5 } });
  await expect.poll(() => f.evaluate(() => (window as unknown as Probe).inbox.length)).toBe(1);
  expect(await f.evaluate(() => (window as unknown as Probe).inbox[0])).toEqual({ v: 1, id: "1", ok: true, result: { ok: true, op: "runs.list" } });
  expect(await calls(page)).toEqual([{ installId: INSTALL_A, body: { op: "runs.list", args: { limit: 5 }, bundle_sha256: HASH_A } }]);
});

test("an app whose hello names another install still gets its own, and a call that names one is dropped", async ({ page }) => {
  await openHost(page);
  await mount(page, "a", { installId: INSTALL_A, hash: HASH_A, src: appUrl(`hello=1&claim=${INSTALL_B}`) });
  const f = await frameOf(page, "a");
  await expect.poll(() => hasPort(f)).toBe(true);
  await call(f, { v: 1, id: "1", op: "runs.list", args: {} });
  await call(f, { v: 1, id: "2", op: "runs.list", args: {}, installId: INSTALL_B });
  await expect.poll(async () => (await stats(page, "a")).shape).toBe(1);
  expect(await calls(page)).toEqual([{ installId: INSTALL_A, body: { op: "runs.list", args: {}, bundle_sha256: HASH_A } }]);
});

test("a sibling frame, a child frame and a popup posting bridge messages are all dropped", async ({ page }) => {
  await openHost(page);
  await mount(page, "victim", { installId: INSTALL_A, hash: HASH_A, src: appUrl("role=child-parent") });
  await page.evaluate((u) => (window as unknown as Probe).plain("sibling", u), appUrl("role=sibling")); // a frame the bridge never bound
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.evaluate((u) => { window.open(u); }, appUrl("role=popup"))]);
  const victim = await frameOf(page, "victim");
  const sibling = await frameOf(page, "sibling");
  await expect.poll(() => victim.evaluate(() => (window as unknown as Probe).posted)).toBe(true);
  await expect.poll(() => sibling.evaluate(() => (window as unknown as Probe).posted)).toBe(true);
  await expect.poll(() => popup.evaluate(() => (window as unknown as Probe).posted)).toBe(true);
  await page.waitForTimeout(300);
  expect(await sibling.evaluate(() => (window as unknown as Probe).replies.length)).toBe(0);
  expect(await victim.evaluate(() => (window as unknown as Probe).replies.length)).toBe(0);
  expect(await popup.evaluate(() => (window as unknown as Probe).replies.length)).toBe(0);
  expect(await calls(page)).toEqual([]);
  expect(await stats(page, "victim")).toEqual({}); // none of it was even counted against the victim: it came from other sources
});

test("a message from a page on the wrong origin is dropped even from the right window", async ({ page }) => {
  await openHost(page);
  await mount(page, "unboxed", { installId: INSTALL_A, hash: HASH_A, sandbox: false, src: appUrl("hello=1") });
  const f = await frameOf(page, "unboxed");
  await expect.poll(async () => (await stats(page, "unboxed")).origin).toBe(1);
  expect(await hasPort(f)).toBe(false);
  expect(await calls(page)).toEqual([]);
});

test("an oversized call is dropped and counted, and the channel keeps working", async ({ page }) => {
  await openHost(page);
  await mount(page, "a", { installId: INSTALL_A, hash: HASH_A, src: appUrl("hello=1") });
  const f = await frameOf(page, "a");
  await expect.poll(() => hasPort(f)).toBe(true);
  await call(f, { v: 1, id: "big", op: "runs.list", args: { s: "x".repeat(300 * 1024) } });
  await expect.poll(async () => (await stats(page, "a")).size).toBe(1);
  expect(await calls(page)).toEqual([]);
  await call(f, { v: 1, id: "ok", op: "runs.list", args: {} });
  await expect.poll(async () => (await calls(page)).length).toBe(1);
});

test("after a reload the old channel is closed, one new hello is accepted and a second is dropped", async ({ page }) => {
  await openHost(page);
  await mount(page, "a", { installId: INSTALL_A, hash: HASH_A, src: appUrl("hello=1") });
  let f = await frameOf(page, "a");
  await expect.poll(() => hasPort(f)).toBe(true);
  await f.evaluate(() => { (window as unknown as Probe).oldPage = true; });
  await page.evaluate(() => (window as unknown as Probe).reload("a"));
  f = await frameOf(page, "a");
  // The new page's own port: the marked old page and its port are gone.
  await expect.poll(async () => (await hasPort(f)) && !(await f.evaluate(() => (window as unknown as Probe).oldPage).catch(() => true))).toBe(true);
  await call(f, { v: 1, id: "1", op: "runs.get", args: { id: "r" } });
  await expect.poll(async () => (await calls(page)).length).toBe(1);
  await f.evaluate(() => (window as unknown as Probe).hello());
  await expect.poll(async () => (await stats(page, "a")).extra_hello).toBe(1);
  expect(await f.evaluate(() => (window as unknown as Probe).replies.length)).toBe(1);
});

test("hostile payloads (shared-reference nesting, a huge sparse array, in calls and in a hello) are dropped and the shell stays responsive", async ({ page }) => {
  await openHost(page);
  await mount(page, "a", { installId: INSTALL_A, hash: HASH_A, src: appUrl("hostile=1&hello=1") });
  const f = await frameOf(page, "a");
  await expect.poll(() => hasPort(f)).toBe(true); // the hostile hello was refused without using up the slot, and the real one got the channel
  expect((await stats(page, "a")).bad_hello).toBe(1);
  // N=25 froze the shell for about 6.5 s before the walk was bounded.
  await f.evaluate(() => {
    const p = (window as unknown as Probe).port!;
    const dag = (n: number): unknown => { let x: unknown = {}; for (let i = 0; i < n; i++) x = { a: x, b: x }; return x; };
    const sparse: unknown[] = []; sparse.length = 2 ** 32 - 1;
    for (const args of [dag(25), dag(32), { a: sparse }]) p.postMessage({ v: 1, id: "h", op: "runs.list", args });
  });
  await expect.poll(async () => (await stats(page, "a")).not_plain).toBe(3);
  expect(await page.evaluate(() => (window as unknown as Probe).maxGap)).toBeLessThan(1000);
  expect(await calls(page)).toEqual([]);
  await call(f, { v: 1, id: "ok", op: "runs.list", args: {} });
  await expect.poll(async () => (await calls(page)).length).toBe(1);
});

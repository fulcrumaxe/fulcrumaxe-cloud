// apps/workspace/e2e/apps-engine-command-headed.spec.ts
//
// D#473 FA-06.2: the engine command card when the whole browser window loses OS focus. Headless Chromium keeps every page focused (`document.hasFocus()` stays true after
// another page is brought to front), so the ordinary e2e cannot lose window focus at all. This spec needs a real window system: run it headed, for example
//   FX_HEADED=1 DISPLAY=:99 npx playwright test e2e/apps-engine-command-headed.spec.ts --project=desktop     (with `Xvfb :99` running, or under xvfb-run)
// Without FX_HEADED=1 it is skipped, so CI (headless) never runs it.
// Each case: the card is drawn and armed; the person leaves the window (a second window is brought to front, `hasFocus()` goes false) and comes back; then Send is pressed
// at once. The return is a regain, so Send is disarmed again and nothing is sent.
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Frame, type Page } from "@playwright/test";

test.use({ headless: false });
test.beforeEach(async ({}, testInfo) => {
  test.skip(process.env.FX_HEADED !== "1", "needs a headed browser: set FX_HEADED=1 and a DISPLAY");
  test.skip(testInfo.project.name !== "desktop", "viewport-independent");
});

const CORE = (f: string): string => readFileSync(fileURLToPath(new URL(`../shell/core/${f}`, import.meta.url)), "utf8");
const INSTALL = "11111111-1111-4111-8111-111111111111";
const REPO = "22222222-2222-4222-8222-222222222222";

const HOST = `<!doctype html><title>shell</title><body><div id="confirm-region" data-shell-chrome></div><script type="module">
import { createBridge } from "/core/apps-bridge.js";
import { createEngineCommand } from "/core/apps-engine-command.js";
import { mapError } from "/core/apps-bridge-schema.js";
window.sent = [];
window.calls = [];
window.scopes = [];
const engine = createEngineCommand({
  mount: document.getElementById("confirm-region"), mapError,
  loadScopes: async () => window.scopes.slice(),
  loadRepos: async () => [{ repo_id: ${JSON.stringify(REPO)}, full_name: "acme-labs/widgets" }],
  parse: (t) => (t === "pause" ? { ok: true, kind: "pause_loop", args: {}, parts: ["Pause the engine's loop."] } : { ok: false, reason: "unknown" }),
  serverCall: async (req) => { window.calls.push(req.decision); if (req.decision === "send") window.sent.push(req); return { status: 200, body: { result: { state: req.decision } } }; },
});
const bridge = createBridge({ transport: async () => ({ status: 200, body: { result: {} } }) });
window.mount = (src) => {
  const f = document.createElement("iframe");
  f.setAttribute("sandbox", "allow-scripts");
  bridge.attach({ iframe: f, installId: ${JSON.stringify(INSTALL)}, bundleSha256: "a".repeat(64), engineCommand: (args) => engine.run(${JSON.stringify(INSTALL)}, args, "a".repeat(64)) });
  f.src = src;
  document.body.append(f);
};
window.ready = true;
</script></body>`;

const APP = `<!doctype html><title>app</title><body><script>
window.port = null; window.inbox = [];
window.addEventListener("message", (e) => {
  if (e.ports[0] && !window.port) { window.port = e.ports[0]; window.port.onmessage = (ev) => window.inbox.push(ev.data); }
});
parent.postMessage({ v: 1, type: "hello" }, "*");
document.body.insertAdjacentHTML("beforeend", '<button id="b">in the app</button>');
window.command = (id) => window.port.postMessage({ v: 1, id, op: "engine.command", args: { repo_id: ${JSON.stringify(REPO)}, text: "pause" } });
</script>`;

let server: Server;
let shell = "";
let appOrigin = "";

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const send = (type: string, body: string): void => { res.writeHead(200, { "Content-Type": type }); res.end(body); };
    if (path === "/host.html") return send("text/html", HOST);
    if (path === "/app.html") return send("text/html", APP);
    const core = /^\/core\/(apps-bridge|apps-bridge-schema|apps-bridge-fixtures|apps-engine-command)\.js$/.exec(path);
    if (core) return send("text/javascript", CORE(`${core[1]}.js`));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  shell = `http://127.0.0.1:${port}`;
  appOrigin = `http://localhost:${port}`;
});
test.afterAll(async () => { await new Promise((r) => server.close(r)); });

type W = { scopes: string[]; sent: unknown[]; calls: string[]; mount(src: string): void };
async function open(page: Page, scopes: string[]): Promise<Frame> {
  await page.goto(`${shell}/host.html`);
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  await page.evaluate((s) => { (window as unknown as W).scopes = s; }, scopes);
  await page.evaluate((u) => (window as unknown as W).mount(u), `${appOrigin}/app.html`);
  await expect.poll(() => page.frames().some((f) => f.url().startsWith(appOrigin))).toBe(true);
  const frame = page.frames().find((f) => f.url().startsWith(appOrigin)) as Frame;
  await frame.waitForFunction(() => (window as unknown as { port: unknown }).port !== null);
  return frame;
}

const ask = (frame: Frame, id: string): Promise<void> => frame.evaluate((i) => (window as unknown as { command(id: string): void }).command(i), id);
const sent = (page: Page): Promise<unknown[]> => page.evaluate(() => (window as unknown as W).sent);
const hasFocus = (page: Page): Promise<boolean> => page.evaluate(() => document.hasFocus());

/** Gives OS focus to the browser window whose title contains `title` (a window manager and xdotool are on the headed box). */
function focusWindow(title: string): void {
  for (let i = 0; ; i++) {
    try { execFileSync("xdotool", ["search", "--name", title, "windowactivate"], { stdio: "pipe", timeout: 5000 }); return; }
    catch (e) { if (i >= 20) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
  }
}
/**
 * Playwright makes every page report `document.hasFocus() === true` (Emulation.setFocusEmulationEnabled). Turn that off so the page sees the real window focus.
 * Everything below then goes through the real window system, the way a person's hands do.
 */
async function realFocus(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
}
/** Leaves the window the way a person does: another window gets OS focus and the shell page stops having focus. */
async function leave(page: Page): Promise<void> {
  focusWindow("fx-other-window");
  await expect.poll(() => hasFocus(page), { timeout: 5000 }).toBe(false);
  await page.waitForTimeout(1500);
}
/** A real mouse press (X server level) in the middle of the element, so the window gets its focus the way it does for a person. */
async function realClick(page: Page, selector: string): Promise<void> {
  const at = await page.evaluate((sel) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    if (!r) return null;
    return { x: Math.round(window.screenX + r.left + r.width / 2), y: Math.round(window.screenY + (window.outerHeight - window.innerHeight) + r.top + r.height / 2) };
  }, selector);
  if (!at) throw new Error(`no element ${selector}`);
  execFileSync("xdotool", ["mousemove", String(at.x), String(at.y), "click", "1"], { stdio: "ignore", timeout: 5000 });
}
/** The person is in the window: raise it and press on the card's title, which holds nothing. */
async function enter(page: Page): Promise<void> {
  focusWindow("shell");
  await realClick(page, ".app-confirm-title");
  await expect.poll(() => hasFocus(page), { timeout: 5000 }).toBe(true);
  await cardArmed(page); // getting the window focus is itself a regain: wait out the delay again
}
/** Comes back the way a person does: the window is raised, then a real press lands on Send (that press gives the window its focus back). */
async function returnAndPressSend(page: Page): Promise<void> {
  focusWindow("shell");
  await realClick(page, "[data-confirm-action=send]");
}
async function cardArmed(page: Page): Promise<void> {
  await expect(page.locator("[data-app-confirm]")).toBeVisible();
  await expect(page.locator("[data-confirm-action=send]")).toBeEnabled({ timeout: 5000 });
}
async function otherWindow(browser: Browser): Promise<{ other: Page; close(): Promise<void> }> {
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await realFocus(other);
  await other.setContent("<title>fx-other-window</title><body>other window</body>");
  return { other, close: () => ctx.close() };
}

test("headed: the person clicks into the app, leaves the window, comes back and presses Send: nothing is sent", async ({ page, browser }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await realFocus(page);
  await ask(frame, "a");
  await cardArmed(page);
  await enter(page);
  await realClick(page, "iframe"); // the person clicks into the app: the frame holds focus
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
  await page.waitForTimeout(500); // past the watcher's settle step
  const { close } = await otherWindow(browser);
  try {
    await leave(page);
    await returnAndPressSend(page);
    await page.waitForTimeout(500);
    expect(await sent(page)).toEqual([]);
  } finally { await close(); }
});

test("headed: the app focuses itself with no gesture, the person leaves and comes back and presses Send: nothing is sent", async ({ page, browser }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await realFocus(page);
  await ask(frame, "a");
  await cardArmed(page);
  await enter(page);
  await frame.evaluate(() => { document.getElementById("b")?.focus(); }); // no gesture: the sandboxed frame takes focus from the shell by itself
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
  const { close } = await otherWindow(browser);
  try {
    await leave(page);
    await returnAndPressSend(page);
    await page.waitForTimeout(500);
    expect(await sent(page)).toEqual([]);
  } finally { await close(); }
});

test("headed control: after the delay has run again, one press on Send sends", async ({ page, browser }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await realFocus(page);
  await ask(frame, "a");
  await cardArmed(page);
  await enter(page);
  await realClick(page, "iframe");
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
  await page.waitForTimeout(500);
  const { close } = await otherWindow(browser);
  try {
    await leave(page);
    await returnAndPressSend(page); // disarmed: restarts the delay
    await expect(page.locator("[data-confirm-action=send]")).toBeEnabled({ timeout: 5000 });
    await page.waitForTimeout(300);
    await returnAndPressSend(page);
    await expect.poll(() => sent(page).then((x) => x.length)).toBe(1);
  } finally { await close(); }
});

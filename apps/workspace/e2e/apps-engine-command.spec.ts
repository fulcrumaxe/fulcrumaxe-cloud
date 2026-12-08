// apps/workspace/e2e/apps-engine-command.spec.ts
//
// D#473 FA-06.2: the engine command confirmation in real Chromium. A host page stands for the shell and loads the real bridge and the real confirmation module;
// the app runs in a sandboxed iframe from another origin. The shell's reads (approved scopes, repo list, phrase parser) and its one write are recorded stubs:
// this spec is about who may send. The write (`window.sent`) is the person's own call, so every case counts it.
// Desktop only: the card is plain shell chrome and the layout does not change with the viewport.
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test, type Frame, type Page } from "@playwright/test";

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
const inbox = (frame: Frame, n: number): Promise<Array<{ id: string; ok: boolean; result?: { state: string }; error?: { code: string } }>> =>
  frame.waitForFunction((k) => (window as unknown as { inbox: unknown[] }).inbox.length >= k, n).then(() => frame.evaluate(() => (window as unknown as { inbox: never[] }).inbox));
const calls = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as W).calls);
const sent = (page: Page): Promise<unknown[]> => page.evaluate(() => (window as unknown as W).sent);

test("deny: without the approved scope nothing is drawn and nothing is sent", async ({ page }) => {
  const frame = await open(page, ["engine:timeline:read"]);
  await ask(frame, "a");
  const [m] = await inbox(frame, 1);
  expect([m.ok, m.error?.code]).toEqual([false, "scope_not_approved"]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(0);
  expect(await sent(page)).toEqual([]);
});

test("cancel: the card shows the repo and the command in shell chrome, Cancel sends nothing and the app is told it was declined", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  const card = page.locator("#confirm-region [data-app-confirm]");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-confirm-repo]")).toContainText("acme-labs/widgets");
  await expect(card.locator("[data-confirm-command]")).toHaveText("Pause the engine's loop.");
  expect(await page.locator("iframe").evaluate((f) => f.contains(document.querySelector("[data-app-confirm]")))).toBe(false); // the card is the shell's, outside the frame
  await card.locator("[data-confirm-action=cancel]").click();
  const [m] = await inbox(frame, 1);
  expect([m.ok, m.error?.code]).toEqual([false, "declined"]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(0);
  expect(await sent(page)).toEqual([]);
});

test("confirm: ten calls without a click start nothing, one click sends exactly one command", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  for (let i = 0; i < 10; i++) await ask(frame, `c${i}`);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(1);
  const refused = await inbox(frame, 9); // the first call waits on the person; the other nine are refused at once
  expect(refused.every((m) => m.ok === false && m.error?.code === "rate_limited")).toBe(true);
  expect(await sent(page)).toEqual([]);
  const send = page.locator("[data-confirm-action=send]");
  await expect(send).toBeEnabled({ timeout: 5000 }); // armed after the delay
  await send.dblclick();
  const all = await inbox(frame, 10);
  expect(all.find((m) => m.id === "c0")).toMatchObject({ ok: true, result: { state: "sent" } });
  expect(await sent(page)).toEqual([expect.objectContaining({ repoId: REPO, kind: "pause_loop", args: {} })]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(0);
});

/** A click at the middle of a button, whatever its state: what a person's (or an app-timed) click does. */
async function clickAt(page: Page, selector: string): Promise<void> {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error("no box");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

test("arming: a click 50 ms after the card appears sends nothing, and the button reads disabled and then enabled", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  const send = page.locator("[data-confirm-action=send]");
  await expect(send).toBeVisible();
  await page.waitForTimeout(50);
  await expect(send).toBeDisabled();
  await expect(send).toHaveAttribute("data-armed", "false");
  await clickAt(page, "[data-confirm-action=send]");
  await page.waitForTimeout(200);
  expect(await sent(page)).toEqual([]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(1);
  await expect(send).toBeEnabled({ timeout: 5000 });
  await expect(send).toHaveAttribute("data-armed", "true");
  expect(await sent(page)).toEqual([]); // enabled is not sent: only a click sends
});

test("arming: a press that started before the button was armed does not send when released after", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  const send = page.locator("[data-confirm-action=send]");
  await expect(send).toBeDisabled();
  const box = (await send.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(send).toBeEnabled({ timeout: 5000 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect(await sent(page)).toEqual([]);
});

test("revoke: removing the scope while the card is open blocks the send and closes the card", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  const send = page.locator("[data-confirm-action=send]");
  await expect(send).toBeEnabled({ timeout: 5000 });
  await page.evaluate(() => { (window as unknown as W).scopes = []; });
  await send.click();
  const [m] = await inbox(frame, 1);
  expect([m.ok, m.error?.code]).toEqual([false, "scope_not_approved"]);
  expect(await sent(page)).toEqual([]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(0);
});

test("cooldown: after a decline the same app gets declined at once, with no card and no server call", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  await page.locator("[data-confirm-action=cancel]").click();
  await inbox(frame, 1);
  const before = (await calls(page)).length;
  for (let i = 1; i <= 8; i++) await ask(frame, `r${i}`);
  const all = await inbox(frame, 9);
  for (const m of all.slice(1)) expect([m.ok, m.error?.code]).toEqual([false, "declined"]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(0);
  expect((await calls(page)).length).toBe(before);
  expect(await sent(page)).toEqual([]);
});

test("tab order: Shift+Tab out of the app lands on Cancel, not Send, and Enter then sends nothing", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  const send = page.locator("[data-confirm-action=send]");
  await expect(send).toBeEnabled({ timeout: 5000 });
  await frame.locator("#b").focus();
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement?.getAttribute("data-confirm-action"))).toBe("cancel");
  await page.keyboard.press("Enter");
  const [m] = await inbox(frame, 1);
  expect([m.ok, m.error?.code]).toEqual([false, "declined"]);
  expect(await sent(page)).toEqual([]);
});

test("no auto-send: a card left alone past the delay sends nothing and stays open", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  await expect(page.locator("[data-confirm-action=send]")).toBeEnabled({ timeout: 5000 });
  await page.waitForTimeout(2500);
  expect(await sent(page)).toEqual([]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(1);
  expect(await calls(page)).toEqual(["check"]);
});

test("first click: clicking into the app, waiting past the delay, then one click on Send sends exactly one command", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  const send = page.locator("[data-confirm-action=send]");
  await expect(send).toBeEnabled({ timeout: 5000 });
  await frame.locator("#b").click(); // focus goes into the app's frame
  await page.waitForTimeout(1300); // more than ARM_MS
  await expect(send).toBeEnabled();
  await expect(send).toHaveAttribute("data-armed", "true");
  await send.click(); // one press: focus comes back from the frame on this very press and must not disarm the button
  const all = await inbox(frame, 1);
  expect(all[0]).toMatchObject({ ok: true, result: { state: "sent" } });
  expect(await sent(page)).toEqual([expect.objectContaining({ repoId: REPO, kind: "pause_loop" })]);
  expect((await sent(page)).length).toBe(1);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(0);
});

test("repeated clicking: clicking Send's spot every 100 ms for 3 s sends nothing, and a pause then arms it again", async ({ page }) => {
  const frame = await open(page, ["engine:commands:send"]);
  await ask(frame, "a");
  const send = page.locator("[data-confirm-action=send]");
  await expect(send).toBeVisible();
  const box = (await send.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    await page.mouse.click(x, y);
    await page.waitForTimeout(100);
  }
  expect(await sent(page)).toEqual([]);
  await expect(page.locator("[data-app-confirm]")).toHaveCount(1);
  await expect(send).toHaveAttribute("data-armed", "false"); // the presses kept restarting the delay
  await expect(send).toBeEnabled({ timeout: 5000 }); // the person stops: it arms
  await send.click();
  await inbox(frame, 1);
  expect((await sent(page)).length).toBe(1);
});

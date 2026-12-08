// apps/workspace/e2e/apps-window-host.spec.ts
//
// D#473 FA-07 in real Chromium: the sandbox probes (item 14, C13), the shell-drawn chrome (item 22), a dialog that opens from an app window (item 23) and
// every state against a control (FA-07.2). A host page stands for the shell and loads the real host and bridge modules. Each install is served from
// `<installId>.localhost` by a local server that applies the real usercontent rules that matter here (a document needs a ticket and a cross-site or same-origin
// load) and the real CSP; the shell page carries the real `frame-src` form. Runs in the desktop project only: nothing here depends on the viewport.
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const CORE = (f: string): string => readFileSync(fileURLToPath(new URL(`../shell/core/${f}`, import.meta.url)), "utf8");
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const HASH = "a".repeat(64);
const CSP = (shell: string): string => `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; frame-ancestors ${shell}; form-action 'none'; base-uri 'none'; object-src 'none'`;

const APP_JS = `
const r = {};
const tryIt = (k, f) => { try { r[k] = f() !== false; } catch { r[k] = false; } };
tryIt("parentDocument", () => parent.document.title);
tryIt("cookie", () => document.cookie);
tryIt("localStorage", () => localStorage.getItem("x"));
tryIt("windowOpen", () => window.open("about:blank") !== null);
let topThrew = false;
try { top.location.href = "http://127.0.0.1:" + q.get("outside") + "/"; } catch { topThrew = true; }
r.topThrew = topThrew;
const probe = (k, url) => fetch(url).then(() => { r[k] = true; }, () => { r[k] = false; });
window.done = Promise.all([probe("fetchOwn", "/" + location.pathname.split("/")[1] + "/app.js"), probe("fetchOutside", "http://127.0.0.1:" + q.get("outside") + "/")]).then(() => { window.results = r; });
window.port = null;
window.addEventListener("message", (e) => { if (e.source === parent && e.ports[0]) window.port = e.ports[0]; });
if (q.get("hello") !== "0") parent.postMessage({ v: 1, type: "hello" }, "*");
window.call = () => window.port.postMessage({ v: 1, id: "1", op: "runs.list", args: {} });
`;

let shellSrv: Server, appSrv: Server, outsideSrv: Server;
let shell = "", appPort = 0, outsidePort = 0;
const outsideHits: string[] = [];
const docRequests: { host: string; status: number }[] = [];

const listen = (s: Server): Promise<number> => new Promise((res) => s.listen(0, "127.0.0.1", () => res((s.address() as AddressInfo).port)));

test.beforeAll(async () => {
  outsideSrv = createServer((req, res) => { outsideHits.push(req.url ?? ""); res.setHeader("Access-Control-Allow-Origin", "*"); res.end("<p>OUTSIDE</p>"); });
  outsidePort = await listen(outsideSrv);
  appSrv = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    const install = host.replace(/\.localhost$/, "");
    const url = new URL(req.url ?? "/", "http://x");
    res.setHeader("Content-Security-Policy", CSP(shell));
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (url.pathname.endsWith("/app.js")) { res.setHeader("Content-Type", "text/javascript"); res.end(`const q = new URLSearchParams({ outside: "${outsidePort}", hello: "${url.searchParams.get("h") ?? "1"}" });\n${APP_JS}`); return; }
    const site = req.headers["sec-fetch-site"];
    const [ticket, flag] = (url.searchParams.get("t") ?? "").split("~"); // "~nohello" makes the fixture app stay silent
    const ok = ticket === `ok-${install}` && (site === "cross-site" || site === "same-origin");
    docRequests.push({ host: install, status: ok ? 200 : 404 });
    if (!ok) { res.statusCode = 404; res.end(); return; }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>app</title><body>APP-${install}<script src="app.js?h=${flag === "nohello" ? 0 : 1}"></script>`);
  });
  appPort = await listen(appSrv);
  shellSrv = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/host.html") {
      res.setHeader("Content-Type", "text/html");
      res.setHeader("Content-Security-Policy", `frame-src http://*.localhost:${appPort}`);
      res.end(HOST);
    } else if (path.startsWith("/core/")) { res.setHeader("Content-Type", "text/javascript"); res.end(CORE(path.slice(6))); } else { res.statusCode = 404; res.end(); }
  });
  shell = `http://127.0.0.1:${await listen(shellSrv)}`;
});
test.afterAll(async () => { for (const s of [shellSrv, appSrv, outsideSrv]) await new Promise((r) => s.close(r)); });

const HOST = `<!doctype html><title>shell</title><body><div id="stage" style="width:480px;height:320px;position:relative"></div>
<script type="module">
import { createBridge } from "/core/apps-bridge.js";
import { createAppWindowHost } from "/core/apps-window-host.js";
import "/core/modals.js";
const bridge = createBridge({ transport: async () => window.answer || { status: 200, body: { result: {} } } });
window.hosts = {}; window.log = { uninstalled: 0, closed: 0 };
window.mount = (name, o) => {
  const rec = { installId: o.id, bundleSha256: "${HASH}", entry: "index.html", usercontentOrigin: "http://" + o.id + ".localhost:" + o.port };
  const h = createAppWindowHost({ bridge, record: rec, app: { name: o.name || "Triage board", version: "1.0.0" }, handshakeMs: o.handshakeMs || 10000, confirm: (m) => window.fulcConfirm(m),
    getTicket: async (id) => o.ticket || { status: 200, body: { ticket: "ok-" + id, bundle_sha256: o.hash || "${HASH}" } },
    actions: { uninstall: () => { window.log.uninstalled++; }, close: () => { window.log.closed++; } } });
  h.el.style.cssText = "position:absolute;inset:0;display:flex;flex-direction:column";
  document.getElementById("stage").replaceChildren(h.el);
  window.hosts[name] = h;
};
window.ready = true;
</script></body>`;

async function open(page: Page): Promise<void> {
  await page.goto(`${shell}/host.html`);
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
}
const mount = (page: Page, o: Record<string, unknown>): Promise<void> => page.evaluate((x) => (window as unknown as { mount(n: string, o: unknown): void }).mount("w", x), { port: appPort, ...o });
const appFrame = async (page: Page, name: string) => { const mine = () => page.frames().find((f) => f !== page.mainFrame() && f.url().includes(name)); await expect.poll(() => mine() !== undefined).toBe(true); return mine()!; };

test("item 14 and C13: every probe from the app fails, self-navigation to another install or an outside origin gets nothing, and the shell URL never moves", async ({ page }) => {
  outsideHits.length = 0;
  docRequests.length = 0;
  await open(page);
  await mount(page, { id: A });
  const f = await appFrame(page, A);
  await f.waitForFunction(() => (window as unknown as { results?: unknown }).results !== undefined);
  const r = await f.evaluate(() => (window as unknown as { results: Record<string, boolean> }).results);
  expect(r).toMatchObject({ parentDocument: false, cookie: false, localStorage: false, windowOpen: false, fetchOwn: false, fetchOutside: false });
  expect(outsideHits).toEqual([]); // not even a request reached the outside server: the frame's CSP and the sandbox stopped each one first
  const shellUrl = page.url();
  await f.evaluate((u) => { location.href = u; }, `http://${B}.localhost:${appPort}/${HASH}/index.html`); // another install, no ticket of its own
  await expect.poll(() => docRequests.some((d) => d.host === B && d.status === 404)).toBe(true);
  await f.evaluate((u) => { location.href = u; }, `http://127.0.0.1:${outsidePort}/`).catch(() => undefined);
  await page.waitForTimeout(400);
  expect(outsideHits).toEqual([]);
  expect(page.url()).toBe(shellUrl);
  const bodies = await Promise.all(page.frames().map((x) => x.content().catch(() => "")));
  expect(bodies.join("")).not.toMatch(new RegExp(`APP-${B}|OUTSIDE`));
});

test("item 22: the badge and the name are outside the iframe, visible, and nothing sits over them", async ({ page }) => {
  await open(page);
  await mount(page, { id: A });
  await appFrame(page, A);
  const m = await page.evaluate(() => {
    const host = document.querySelector("[data-app-host]")!, badge = host.querySelector("[data-app-badge]")!, frame = host.querySelector("iframe")!;
    const b = badge.getBoundingClientRect(), f = frame.getBoundingClientRect(), c = host.querySelector("[data-app-chrome]")!.getBoundingClientRect();
    const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    return { badgeText: badge.textContent, inFrame: frame.contains(badge), chromeBottom: c.bottom, frameTop: f.top, overlap: !(b.bottom <= f.top || b.top >= f.bottom || b.right <= f.left || b.left >= f.right), hit: hit === badge, area: b.width * b.height, name: host.querySelector(".app-host-name")!.textContent };
  });
  expect(m).toMatchObject({ badgeText: "Third-party app", inFrame: false, overlap: false, hit: true, name: "Triage board" });
  expect(m.frameTop).toBeGreaterThanOrEqual(m.chromeBottom);
  expect(m.area).toBeGreaterThan(200);
});

test("item 23: the dialog an app window opens is the shell's own, outside the window", async ({ page }) => {
  await open(page);
  await mount(page, { id: A, handshakeMs: 300, ticket: { status: 200, body: { ticket: `ok-${A}~nohello`, bundle_sha256: HASH } } }); // the app never says hello, so the window is the broken one
  await page.waitForSelector("[data-app-state=broken]");
  await page.click("[data-app-action=uninstall]");
  const where = await page.evaluate(() => {
    const m = document.getElementById("fulc-modal")!;
    return { shellDoc: m.ownerDocument === document, insideHost: !!m.closest("[data-app-host]"), text: m.textContent, frames: document.querySelectorAll("iframe").length };
  });
  expect(where).toMatchObject({ shellDoc: true, insideHost: false, frames: 0 });
  expect(where.text).toContain("Uninstall Triage board?");
});

const STATES: { state: string; sentence: string; buttons: string[]; make(page: Page): Promise<void> }[] = [
  { state: "taken_down", sentence: "This app was taken down and can't be opened.", buttons: ["Uninstall"], make: (p) => mount(p, { id: A, ticket: { status: 410, body: { error: { code: "app_taken_down" } } } }) },
  { state: "removed", sentence: "Triage board was uninstalled", buttons: ["Close"], make: (p) => mount(p, { id: A, ticket: { status: 404, body: { error: { code: "app_not_installed" } } } }) },
  { state: "surface_off", sentence: "This feature is not part of your workspace yet.", buttons: [], make: (p) => mount(p, { id: A, ticket: { status: 404, body: { error: { code: "surface_off" } } } }) },
  { state: "not_set_up", sentence: "Custom apps are not set up on this deployment", buttons: ["Close"], make: (p) => mount(p, { id: A, ticket: { status: 409, body: { error: { code: "app_not_configured" } } } }) },
  { state: "updated", sentence: "Updated, reload to use the new version", buttons: ["Reload"], make: (p) => mount(p, { id: A, hash: "b".repeat(64) }) },
  { state: "broken", sentence: "Triage board did not start", buttons: ["Reload", "Uninstall"], make: (p) => mount(p, { id: A, handshakeMs: 300, ticket: { status: 200, body: { ticket: `ok-${A}~nohello`, bundle_sha256: HASH } } }) },
];

test("FA-07.2: each state shows its sentence and its button, and its pixels differ from a blank control", async ({ page }) => {
  await open(page);
  const stage = page.locator("#stage");
  const control = (await stage.screenshot()).length;
  const sizes: Record<string, number> = { control };
  for (const s of STATES) {
    await s.make(page);
    await page.waitForSelector(`[data-app-state=${s.state}]`);
    expect(await page.locator("[data-app-state] p").textContent()).toBe(s.sentence);
    expect(await page.locator("[data-app-state] button").allTextContents()).toEqual(s.buttons);
    for (const b of await page.locator("[data-app-state] button").all()) { const box = await b.boundingBox(); expect(box!.width * box!.height, s.state).toBeGreaterThan(300); }
    sizes[s.state] = (await stage.screenshot()).length;
    expect(sizes[s.state], `${s.state} against the control: ${JSON.stringify(sizes)}`).toBeGreaterThan(control * 1.3);
  }
  // paused is reached the way it really is: a call from a running app is refused.
  await mount(page, { id: A });
  const f = await appFrame(page, A);
  await expect.poll(() => f.evaluate(() => (window as unknown as { port: unknown }).port !== null)).toBe(true);
  await page.evaluate(() => { (window as unknown as { answer: unknown }).answer = { status: 409, body: { error: { code: "workspace_paused" } } }; });
  await f.evaluate(() => (window as unknown as { call(): void }).call());
  await page.waitForSelector("[data-app-state=paused]");
  expect(await page.locator("[data-app-state] p").textContent()).toBe("Workspace paused, apps resume when it does");
  expect(await page.locator("[data-app-state] button").allTextContents()).toEqual(["Try again"]);
  expect(await page.locator("iframe").count()).toBe(0);
});

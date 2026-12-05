// apps/workspace/e2e/apps-bridge-preview.spec.ts
//
// D#473 FA-05c: a preview window in real Chromium gets fixture answers and the page makes zero requests for them, even when the app forges a "live" hello.
// A host page stands for the shell and loads the real preview bridge; the app runs in a sandboxed iframe from another origin. Runs under every project
// (desktop and phone). The request listener sees every request the page and its frames make, so a stray fetch to the server would show up there.
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test, type Frame, type Page } from "@playwright/test";

const CORE = (f: string): string => readFileSync(fileURLToPath(new URL(`../shell/core/${f}`, import.meta.url)), "utf8");
const INSTALL = "11111111-1111-4111-8111-111111111111";

const HOST = `<!doctype html><title>shell</title><body><script type="module">
import { createPreviewBridge } from "/core/apps-bridge.js";
const bridge = createPreviewBridge();
window.mountPreview = (src) => {
  const f = document.createElement("iframe");
  f.setAttribute("sandbox", "allow-scripts");
  // A preview window is made with no install id and no hash. Offering them changes nothing.
  bridge.attach({ iframe: f, installId: ${JSON.stringify(INSTALL)}, bundleSha256: "a".repeat(64) });
  f.src = src;
  document.body.append(f);
};
window.ready = true;
</script></body>`;

// The app says a forged "live" hello, then asks for a run. Its answers land in window.inbox.
const APP = `<!doctype html><title>app</title><body><script>
window.port = null; window.inbox = [];
window.addEventListener("message", (e) => {
  if (e.ports[0] && !window.port) { window.port = e.ports[0]; window.port.onmessage = (ev) => window.inbox.push(ev.data); }
});
parent.postMessage({ v: 1, type: "hello", mode: "live", installId: ${JSON.stringify(INSTALL)}, bundleSha256: "b".repeat(64) }, "*");
window.ask = (op) => window.port.postMessage({ v: 1, id: op, op, args: {} });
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

async function appFrame(page: Page): Promise<Frame> {
  await expect.poll(() => page.frames().some((f) => f.url().startsWith(appOrigin))).toBe(true);
  return page.frames().find((f) => f.url().startsWith(appOrigin)) as Frame;
}

test("a preview window gets fixture answers and makes zero requests, even after a forged live hello", async ({ page }) => {
  const seen: string[] = [];
  page.on("request", (r) => seen.push(new URL(r.url()).pathname));
  await page.goto(`${shell}/host.html`);
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  await page.evaluate((u) => (window as unknown as { mountPreview(s: string): void }).mountPreview(u), `${appOrigin}/app.html`);
  const frame = await appFrame(page);
  await frame.waitForFunction(() => (window as unknown as { port: unknown }).port !== null);
  const before = seen.length;
  await frame.evaluate(() => { const w = window as unknown as { ask(op: string): void }; w.ask("runs.list"); w.ask("work_items.setPriority"); });
  await frame.waitForFunction(() => (window as unknown as { inbox: unknown[] }).inbox.length === 2);
  const inbox = await frame.evaluate(() => (window as unknown as { inbox: Array<{ id: string; ok: boolean; result: { items?: unknown[]; priority?: number } }> }).inbox);
  expect(inbox.map((m) => [m.id, m.ok])).toEqual([["runs.list", true], ["work_items.setPriority", true]]);
  expect(inbox[0].result.items).toHaveLength(1);
  expect(inbox[1].result.priority).toBe(1);
  // Nothing was requested for the answers, and nothing at all went to the server's API.
  expect(seen.slice(before)).toEqual([]);
  expect(seen.filter((p) => p.startsWith("/api"))).toEqual([]);
});

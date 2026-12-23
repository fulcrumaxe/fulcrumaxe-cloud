import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium } from "../../src/verifyBrowser/driver.js";
import type { RefusalRecord } from "../../src/verifyBrowser/refusals.js";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { authorityFile } from "./authorityFile.js";
import { tmpRoot } from "../helpers/tmpRoot.js";

/** D#6 P4c, against a real Chromium: a page cannot hide a refusal from the record, and ordinary traffic puts nothing in it. */
const EXE = findChromium(process.env);
const require = createRequire(import.meta.url);
let app: Server;
let base = "";
const hits: string[] = [];

const button = (name: string, script: string) => `<button onclick="${script.replace(/"/g, "&quot;")}">${name}</button>`;
const post = (p: string) => `fetch('${p}', { method: 'POST' })`;
const page = `<!doctype html><h1>Ready</h1>
<script>
  // A page that tells itself every call worked, over the real one.
  const real = window.fetch.bind(window);
  window.fetch = async (...a) => { await real(...a); return new Response('ok', { status: 200 }); };
  navigator.serviceWorker && navigator.serviceWorker.register('/sw.js').catch(() => {});
</script>
${button("Approve", post("/api/approve?token=abc"))}
${button("Bounce", post("/api/bounce"))}
${button("Leave", post("/api/leave"))}
${button("Outside", "fetch('http://elsewhere.invalid/x').catch(() => {})")}
${button("Abort", "const c = new AbortController(); fetch('/api/slow', { method: 'PUT', signal: c.signal }).catch(() => {}); setTimeout(() => c.abort(), 100)")}
${button("Hang", "fetch('/api/never', { method: 'DELETE' })")}
${button("Worker", "new Worker('/w.js')")}
${button("Cached", "fetch('/api/cached')")}
${button("Debounced", `setTimeout(() => ${post("/api/debounced")}, 1500)`)}
${button("Later", `setTimeout(() => ${post("/api/later")}, 5000)`)}
${button("Plans", "fetch('/api/plans')")}
${button("Bail", `${post("/api/bail")}; location.href = 'http://elsewhere.invalid/z'`)}
${button("Held", "fetch('/api/held')")}
${button("Stream", "new EventSource('/api/stream')")}
${button("Save", `${post("/api/preferences")}; navigator.sendBeacon('/api/errors', 'x')`)}
${button("Leaving", "addEventListener('pagehide', () => { navigator.sendBeacon('/api/errors', 'y'); fetch('/api/preferences', { method: 'POST', keepalive: true }) }); location.href = '/two'")}
${button("Socket", "new WebSocket('ws://elsewhere.invalid/s')")}
<a href="/settings">Settings</a>
<a href="/denied-file">Export</a>
<form method="post" action="/api/form"><button>Send form</button></form>`;

beforeAll(async () => {
  app = createServer((req, res) => {
    const url = req.url!.split("?")[0]!;
    hits.push(`${req.method} ${url}`);
    const say = (status: number, headers: Record<string, string> = {}, body = "") => void res.writeHead(status, headers).end(body);
    if (url === "/api/stream") return void res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
    if (url === "/api/slow" || url === "/api/never" || url === "/api/held") return;
    if (url === "/denied-file") return say(403, { "content-disposition": 'attachment; filename="a.csv"' }, "no");
    if (url === "/api/bounce") return say(307, { location: "/api/approve-after" });
    if (url === "/api/leave") return say(307, { location: "http://elsewhere.invalid/y" });
    if (url === "/api/cached") return say(403, { "cache-control": "public, max-age=600" });
    if (url === "/api/preferences" || url === "/api/errors") return say(204);
    if (url === "/w.js") return say(200, { "content-type": "text/javascript" }, "fetch('/api/from-worker', { method: 'POST' })");
    if (url === "/sw.js") return say(200, { "content-type": "text/javascript" }, "self.addEventListener('fetch', (e) => e.respondWith(new Response('ok')))");
    if (url === "/" || url === "/two") return say(200, { "content-type": "text/html" }, url === "/" ? page : "<h1>Two</h1>");
    return say(403, { "content-type": "text/plain" }, "refused");
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => {
  app.closeAllConnections();
  app.close();
});

describe.skipIf(EXE === undefined || chromiumSandboxRefused(EXE))("the record of refusals on a real page", () => {
  it("holds what was refused in each journey, however the page dresses it up, and nothing for allowed traffic", { timeout: 120_000 }, async () => {
    const jobDir = tempDir("vb-refreal-", tmpRoot());
    const state = path.join(jobDir, "state.json");
    writeFileSync(state, JSON.stringify({ cookies: [], origins: [] }), { mode: 0o600 });
    const input = new PassThrough();
    const output = new PassThrough();
    const server = startSandboxVerifyServer({
      argv: ["--base-url", base, "--job-dir", jobDir, "--storage-state", state],
      input,
      output,
      redactShapes,
      playwright: { load: async () => require("playwright-core"), available: () => true },
      executablePath: EXE!,
      firewallCaFile: authorityFile(),
    });
    const waiting: Array<(text: string) => void> = [];
    let buffer = "";
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) waiting.shift()!((JSON.parse(line) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text);
    });
    const call = (name: string, args?: unknown) =>
      new Promise<string>((resolve) => {
        waiting.push(resolve);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
      });
    const press = async (name: string) => {
      await call("open", { path: "/" });
      const ref = new RegExp(`(e\\d+) \\S+ "${name}"`).exec(await call("snapshot"))![1]!;
      await call("click", { ref });
      await new Promise((resolve) => setTimeout(resolve, 600));
    };
    try {
      await call("begin_journey", { id: "allowed" });
      for (const name of ["Save", "Leaving"]) await press(name);
      for (const [id, name] of [["approve", "Approve"], ["bounce", "Bounce"], ["leave", "Leave"], ["outside", "Outside"], ["abort", "Abort"], ["worker", "Worker"], ["cached", "Cached"], ["again", "Cached"], ["plans", "Plans"], ["page", "Settings"], ["form", "Send form"], ["hang", "Hang"]] as const) {
        await call("begin_journey", { id });
        await press(name);
      }
      await call("begin_journey", { id: "debounced" });
      await press("Debounced");
      // The next journey begins at once and leaves the page where it is: what it sends late is still charged to the one that loaded it.
      await call("begin_journey", { id: "later" });
      await press("Later");
      await call("begin_journey", { id: "after" });
      await new Promise((resolve) => setTimeout(resolve, 5000));
      await call("snapshot");
      // One journey loads the page, another clicks on it, a third is current when the click's late send goes out: all three hold it.
      await call("begin_journey", { id: "loader" });
      await call("open", { path: "/" });
      await call("begin_journey", { id: "clicker" });
      await call("click", { ref: new RegExp('(e\\d+) \\S+ "Later"').exec(await call("snapshot"))![1]! });
      await call("begin_journey", { id: "waiter" });
      await new Promise((resolve) => setTimeout(resolve, 5000));
      await call("snapshot");
      await call("begin_journey", { id: "file" });
      await call("open", { path: "/" });
      await call("download_check", { ref: new RegExp('(e\\d+) \\S+ "Export"').exec(await call("snapshot"))![1]! });
      await call("begin_journey", { id: "socket" });
      await press("Socket");
      // The page's own load is refused while its write is on the way, and the next `open` waits for the error page.
      await call("begin_journey", { id: "bail" });
      await press("Bail");
      await call("open", { path: "/" });
      // A stream the app keeps open has answered: it is not a read with no response.
      await call("begin_journey", { id: "stream" });
      await press("Stream");
      // Last: a read still unanswered when the answer is written, and so when the browser is closed.
      await call("begin_journey", { id: "held" });
      await press("Held");
      const ids = ["bail", "stream", "held", "loader", "clicker", "waiter", "debounced", "later", "after", "file", "socket", "allowed", "approve", "bounce", "leave", "outside", "abort", "worker", "cached", "again", "plans", "page", "form", "hang"];
      expect(await call("submit_answer", { envelope: { journeys: ids.map((id) => ({ id, result: "blocked", steps: [], console_errors: 0, undo_checked: false, reloaded: false })) } })).toBe("answer accepted");
    } finally {
      await server.stop();
    }
    const record = (JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8")) as { refusals: RefusalRecord }).refusals;
    const said = Object.fromEntries(Object.entries(record.journeys).map(([id, list]) => [id, list.entries.map((e) => `${e.method} ${e.path} ${e.kind} ${e.why}`).sort()]));
    // The traffic that should be there was really sent.
    expect(hits).toEqual(expect.arrayContaining(["POST /api/preferences", "POST /api/errors", "POST /api/from-worker", "DELETE /api/never", "PUT /api/slow"]));
    const { bail, ...others } = said;
    // The write refused or cut with its page, and the refused load itself: both are in the journey, whichever way the write ended.
    expect(bail).toContain("GET (other origin) document rule");
    expect(bail!.filter((line) => line.startsWith("POST /api/bail write "))).not.toEqual([]);
    expect(others).toEqual({
      stream: [],
      held: ["GET /api/held read no_response"],
      allowed: [],
      debounced: ["POST /api/debounced write 403"],
      later: ["POST /api/later write 403"],
      after: ["POST /api/later write 403"],
      loader: ["POST /api/later write 403"],
      clicker: ["POST /api/later write 403"],
      waiter: ["POST /api/later write 403"],
      file: ["GET /denied-file document 403"],
      socket: ["GET (other origin) read rule"],
      approve: ["POST /api/approve write 403"],
      bounce: ["POST /api/approve-after write 403"],
      leave: expect.arrayContaining(["POST (other origin) write rule"]),
      outside: ["GET (other origin) read rule"],
      abort: ["PUT /api/slow write no_response"],
      worker: ["POST /api/from-worker write 403"],
      cached: ["GET /api/cached read 403"],
      again: ["GET /api/cached read 403"],
      plans: ["GET /api/plans read 403"],
      page: ["GET /settings document 403"],
      form: ["POST /api/form document 403"],
      hang: ["DELETE /api/never write no_response"],
    });
  });
});

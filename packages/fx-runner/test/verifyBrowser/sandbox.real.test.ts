import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium } from "../../src/verifyBrowser/driver.js";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { authorityFile } from "./authorityFile.js";
import { PLANTED, PLANTED_EMAIL, PLANTED_KEY, PLANTED_PAT, SPLIT_SHAPES } from "./planted.js";

/** D#6 P4a, against a real Chromium: a hostile page's values are not handed on, and no way off the one origin reaches the other server. */
const EXE = findChromium(process.env);
const require = createRequire(import.meta.url);
/** Assembled here, so no token-shaped text stands in the source. */
const SPLIT_TOKEN = `github${"_pat_"}${"Zx9q".repeat(10)}`;
let app: Server;
let other: Server;
let base = "";
let otherOrigin = "";
let otherHits = 0;
const listen = (s: Server) => new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

beforeAll(async () => {
  other = createServer((_q, res) => {
    otherHits += 1;
    res.writeHead(200, { "content-type": "text/html" }).end("<p>elsewhere</p>");
  });
  otherOrigin = await listen(other);
  app = createServer((req, res) => {
    if (req.url === "/split") {
      const two = (a: string, b: string) => `<div style="display:flex;flex-direction:column"><span>${a}</span><span>${b}</span></div>`;
      return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>${two("jane.roe@", "example.org")}${two(SPLIT_TOKEN.slice(0, 6), SPLIT_TOKEN.slice(6))}`);
    }
    if (req.url === "/away") return void res.writeHead(302, { location: `${otherOrigin}/redirected` }).end();
    if (req.url === "/file") return void res.writeHead(200, { "content-type": "text/csv", "content-disposition": `attachment; filename="${PLANTED_EMAIL}.csv"` }).end("a\n");
    if (req.url === "/framed") return void res.writeHead(200, { "content-type": "text/html" }).end(`<p>Framed</p><iframe src="${otherOrigin}/frame"></iframe>`);
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><h1>Ready</h1><p>${PLANTED_KEY} ${PLANTED_EMAIL}</p><input aria-label="Token" value="${PLANTED_PAT}">
      <a href="${otherOrigin}/link">Link out</a><a href="/away">Redirect out</a><button onclick="window.open('${otherOrigin}/popup')">Popup</button><a href="/file">Export</a>
      <script>console.error(${JSON.stringify(`failed for ${PLANTED_EMAIL}`)})</script>`);
  });
  base = await listen(app);
});
afterAll(() => {
  app.close();
  other.close();
});

describe.skipIf(EXE === undefined || chromiumSandboxRefused(EXE))("the sandbox's browser server on a real page", () => {
  it("removes planted values and stays on the one origin through a link, a redirect, a popup, a frame and a download", { timeout: 60_000 }, async () => {
    const jobDir = tempDir("vb-sbreal-", tmpRoot());
    const state = path.join(jobDir, "state.json");
    writeFileSync(state, JSON.stringify({ cookies: [], origins: [] }), { mode: 0o600 });
    const input = new PassThrough();
    const output = new PassThrough();
    const server = startSandboxVerifyServer({
      argv: ["--base-url", base, "--job-dir", jobDir, "--storage-state", state],
      input,
      output,
      redactShapes,
      splitShapes: SPLIT_SHAPES,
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
    const seen: string[] = [];
    const call = (name: string, args?: unknown) =>
      new Promise<string>((resolve) => {
        waiting.push((text) => (seen.push(text), resolve(text)));
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
      });
    const ref = async (name: string) => new RegExp(`(e\\d+) \\S+ "${name}"`).exec(await call("snapshot"))![1]!;
    try {
      await call("begin_journey", { id: "c1" });
      await call("open", { path: "/" });
      expect(await call("snapshot")).toContain("Ready");
      await call("console");
      await call("download_check", { ref: await ref("Export") });
      await call("click", { ref: await ref("Popup") });
      await call("click", { ref: await ref("Redirect out") });
      await call("open", { path: "/" });
      await call("click", { ref: await ref("Link out") });
      await call("open", { path: "/framed" });
      // The refused frame is reported (`left_origin`) on whichever call it lands in; once it has, the page itself is still readable.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await call("snapshot")).toContain("Framed");
      await call("open", { path: "/" });
      await call("submit_answer", { envelope: { journeys: [{ id: "c1", result: "pass", steps: [{ did: `read ${PLANTED_EMAIL}`, dom_fact: "Ready" }], console_errors: 1, undo_checked: true, reloaded: false }] } });
    } finally {
      await server.stop();
    }
    const everything = seen.join("\n") + readFileSync(path.join(jobDir, "answer.json"), "utf8");
    expect(PLANTED.filter((v) => everything.includes(v))).toEqual([]);
    // The download is named after the address: with the @ stripped, the rest of it must not come through either.
    expect(everything).not.toContain("jane.planted");
    expect(everything).toContain("[redacted]");
    expect(everything).toContain("download_checked");
    expect(everything).toContain("answer accepted");
    expect(otherHits).toBe(0);
  });
});

/**
 * The entry itself, bin/verify-sandbox.mjs, bundled and run as its own process: its redaction and token lists are its own. Only what a test machine lacks is put
 * in from outside (the browser library and program, the authority file).
 */
async function bundleEntry(dir: string): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = path.join(here, "..", "..", "src", "verifyBrowser", "sandbox.ts");
  const stand = `
    import { createRequire } from "node:module";
    import { startSandboxVerifyServer as start } from ${JSON.stringify(src)};
    const require = createRequire(${JSON.stringify(import.meta.url)});
    export const startSandboxVerifyServer = (host) => start({ ...host, playwright: { load: async () => require(${JSON.stringify(require.resolve("playwright-core"))}), available: () => true }, executablePath: ${JSON.stringify(EXE)}, firewallCaFile: ${JSON.stringify(authorityFile())} });
  `;
  const out = path.join(dir, "entry.mjs");
  await build({
    absWorkingDir: path.join(here, "..", ".."),
    entryPoints: ["bin/verify-sandbox.mjs"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: out,
    logLevel: "silent",
    plugins: [
      {
        name: "stand-in",
        setup(b) {
          b.onResolve({ filter: /verifyBrowser\/sandbox\.js$/ }, (args) => (args.importer.endsWith("verify-sandbox.mjs") ? { path: "stand", namespace: "stand" } : undefined));
          b.onLoad({ filter: /.*/, namespace: "stand" }, () => ({ contents: stand, resolveDir: here }));
        },
      },
    ],
  });
  return out;
}

describe.skipIf(EXE === undefined || chromiumSandboxRefused(EXE))("the sandbox entry, bin/verify-sandbox.mjs", () => {
  it("masks an address and a token the page shows in two parts", { timeout: 60_000 }, async () => {
    const jobDir = tempDir("vb-entry-", tmpRoot());
    const state = path.join(jobDir, "state.json");
    writeFileSync(state, JSON.stringify({ cookies: [], origins: [] }), { mode: 0o600 });
    const child = spawn(process.execPath, [await bundleEntry(jobDir), "--base-url", base, "--job-dir", jobDir, "--storage-state", state], { stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH } });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    const waiting: Array<(text: string) => void> = [];
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) waiting.shift()!((JSON.parse(line) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text);
    });
    const call = (name: string, args?: unknown) =>
      new Promise<string>((resolve) => {
        waiting.push(resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
      });
    try {
      await call("begin_journey", { id: "c1" });
      await call("open", { path: "/split" });
      const snapshot = await call("snapshot");
      expect(snapshot).toContain("[redacted]\n[redacted]\n[redacted]\n[redacted]");
      expect(snapshot).not.toMatch(/jane|example|github_pat|Zx9q/);
    } finally {
      child.stdin.end();
      await exited;
    }
  });
});

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { launchDriver } from "../../src/verifyBrowser/driver.js";
import { setPlaywrightLoader, type PlaywrightLoader } from "../../src/verifyBrowser/loadPlaywright.js";
import { parseBase } from "../../src/verifyBrowser/pin.js";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { BROWSER_TMP_RECORD } from "../../src/verifyBrowser/tmpRecord.js";
import { authorityFile } from "./authorityFile.js";
import { SPLIT_SHAPES } from "./planted.js";

/**
 * Closing the driver while a tunnel through its origin proxy is still open: the close ends, says it cut a connection, and removes the job's browser folders. The browser is a fake
 * that only keeps the proxy address it was started with; the tunnel is made by hand, so no browser is needed.
 */
const LINE = "fx-runner: the origin proxy cut connections still open at close";
const undo: Array<() => void> = [];
afterEach(() => {
  setPlaywrightLoader(undefined);
  for (const step of undo.splice(0).reverse()) step();
});

/** An app that accepts connections and never ends one, a job directory with an empty sign-in state, and the fake browser. */
async function rig() {
  const held: Socket[] = [];
  const app = createServer((s) => void held.push(s.on("error", () => undefined)));
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  undo.push(() => {
    for (const s of held) s.destroy();
    app.close();
  });
  const host = `127.0.0.1:${(app.address() as AddressInfo).port}`;
  let proxyPort = 0;
  const page = { on: () => undefined };
  const ctx = { setDefaultTimeout: () => undefined, setDefaultNavigationTimeout: () => undefined, addInitScript: async () => undefined, route: async () => undefined, routeWebSocket: async () => undefined, newPage: async () => page, on: () => undefined, newCDPSession: async () => ({ on: () => undefined, send: async () => undefined }) };
  const launch = async (o: { args: string[] }) => {
    proxyPort = Number(o.args.find((a) => a.startsWith("--proxy-server="))!.split(":").pop());
    return { newContext: async () => ctx, close: async () => undefined };
  };
  const playwright: PlaywrightLoader = { load: async () => ({ chromium: { launch } }), available: () => true };
  const jobDir = mkdtempSync(path.join(os.tmpdir(), "driver-close-"));
  undo.push(() => rmSync(jobDir, { recursive: true, force: true }));
  const statePath = path.join(jobDir, "state.json");
  writeFileSync(statePath, JSON.stringify({ cookies: [], origins: [] }), { mode: 0o600 });
  /** A tunnel to the app through the driver's proxy, left open. */
  const openTunnel = async (): Promise<void> => {
    const client = connect({ port: proxyPort, host: "127.0.0.1", allowHalfOpen: true });
    client.on("error", () => undefined);
    undo.push(() => client.destroy());
    const opened = new Promise<string>((resolve) => client.once("data", (c: Buffer) => resolve(c.toString())));
    client.write(`CONNECT ${host} HTTP/1.1\r\nhost: ${host}\r\n\r\n`);
    expect(await opened).toContain("200");
  };
  return { baseUrl: `http://${host}`, playwright, jobDir, statePath, openTunnel };
}

describe("closing the driver with a tunnel still open", () => {
  it("ends, warns without page content, and removes the browser HOME, TMPDIR and record", { timeout: 30_000 }, async () => {
    const r = await rig();
    setPlaywrightLoader(r.playwright);
    const page: string[] = [];
    const logged: string[] = [];
    const d = await launchDriver({ base: parseBase(r.baseUrl)!, executablePath: "/bin/false", jobDir: r.jobDir, hostEnv: {}, onConsole: (type, text) => void page.push(`${type}: ${text}`), log: (line) => void logged.push(line) });
    const tmp = readFileSync(path.join(r.jobDir, BROWSER_TMP_RECORD), "utf8");
    await r.openTunnel();
    await d.close();
    expect(logged).toEqual([LINE]);
    // Nothing in the page's console, which the model reads.
    expect(page).toEqual([]);
    for (const gone of [path.join(r.jobDir, "home"), tmp, path.join(r.jobDir, BROWSER_TMP_RECORD)]) expect(existsSync(gone), gone).toBe(false);
  });
});

/** Both programs that run the server, from their own entry down to the driver: the line reaches the program's stderr and not the protocol stream the model is answered on. */
describe("the line reaches the operator from both entries", () => {
  /** Has the server start its browser, leaves a tunnel open, ends the input as the CLI does, and returns what the protocol stream held. */
  async function session(r: Awaited<ReturnType<typeof rig>>, input: PassThrough, output: PassThrough, done: Promise<unknown>): Promise<string> {
    let out = "";
    const answered = new Promise<void>((resolve) =>
      output.on("data", (c: Buffer) => {
        out += c.toString();
        if (out.includes('"id":2')) resolve();
      }),
    );
    const call = (id: number, name: string, args: object): void => void input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    call(1, "begin_journey", { id: "c1" });
    // The fake page cannot load anything, so this call answers with an error; the browser behind it has started.
    call(2, "open", { path: "/" });
    await answered;
    await r.openTunnel();
    input.end();
    await done;
    return out;
  }

  it("the runner's verify-browser-server command", { timeout: 30_000 }, async () => {
    const r = await rig();
    setPlaywrightLoader(r.playwright);
    const [input, output] = [new PassThrough(), new PassThrough()];
    const stderr: string[] = [];
    const argv = ["verify-browser-server", "--job-dir", r.jobDir, "--base-url", r.baseUrl, "--executable", "/bin/false", "--storage-state", r.statePath];
    const code = runCli({ argv, home: r.jobDir, stdout: () => undefined, stderr: (text) => void stderr.push(text), verifyServerHost: { input, output, env: {} } });
    const out = await session(r, input, output, code);
    expect(await code).toBe(0);
    expect(stderr).toEqual([`${LINE}\n`]);
    expect(out).not.toContain("origin proxy");
  });

  it("the sandbox's server, whose script writes the line to stderr", { timeout: 30_000 }, async () => {
    const r = await rig();
    const [input, output] = [new PassThrough(), new PassThrough()];
    const logged: string[] = [];
    const argv = ["--base-url", r.baseUrl, "--job-dir", r.jobDir, "--storage-state", r.statePath];
    const server = startSandboxVerifyServer({ argv, input, output, redactShapes: (text) => text, splitShapes: SPLIT_SHAPES, playwright: r.playwright, executablePath: "/bin/false", firewallCaFile: authorityFile(), log: (line) => void logged.push(line) });
    const out = await session(r, input, output, server.done);
    expect(logged).toEqual([LINE]);
    expect(out).not.toContain("origin proxy");
    // The script itself needs the sandbox image to start a browser, so its last step is read from the source.
    const script = readFileSync(new URL("../../bin/verify-sandbox.mjs", import.meta.url), "utf8");
    expect(script).toContain("log: (line) => process.stderr.write(`${line}\\n`),");
  });
});

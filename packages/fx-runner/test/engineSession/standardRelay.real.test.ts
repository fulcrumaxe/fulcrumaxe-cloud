import { withRootTrust } from "../helpers/fakeSandboxHost.js";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import type net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createChannelClient, type SessionChannel } from "../../src/engineHost/channelClient.js";
import { SESSION_CONFIG_FILE } from "../../src/engineHost/guestSession.js";
import { MODEL_PLACEHOLDER } from "../../src/engineSession/modelRelay.js";
import { sessionNameOf } from "../../src/engineSession/lifecycle.js";
import { engineSessionPolicy } from "../../src/engineSession/sessionPolicy.js";
import { createStandardRelay, STANDARD_MODEL_URL } from "../../src/engineSession/standardRelay.js";
import { createStandardSessionParts, engineSessionUnit } from "../../src/engineSession/standardTier.js";
import { createSandboxHost } from "../../src/sandbox/probeHost.js";
import { rootNameOf, type HostGuest, type HostGuestDeps } from "../../src/setup/hostGuest.js";
import { TEST_HOOKS } from "../../src/vm/egress/reverse.js";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";
import { XDG, base, bundle, engineBin, home, privateBin, run, sleep, spawnIn, stateDir, tools, until, useRig, describeReal } from "./supervisorRig.js";

/**
 * D#587 bug 21, PR 3, with REAL bubblewrap and a REAL systemd user scope: the model credential never enters the sandbox. The engine host's stand-in (a node script) calls `127.0.0.1:5254`, the second loopback forwarder, with only the
 * placeholder; the runner's relay attaches the stored token host-side, for the model paths only, and the one place the token exists is the FAKE upstream below (a local TLS server). No real Anthropic key, token or CLI is ever used.
 */
const TOKEN = `sk-ant-oat-b21p3-synthetic-${"z".repeat(30)}`;
const PATHS = ["/v1/messages", "/v1/messages/count_tokens", "/v1/models", "/v1/organizations", "/api/oauth/profile", "/v1/files"];

/** The engine host's stand-in: it calls the relay's base URL with what its environment holds, records what it was given and what came back, and then idles like a host. */
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("fs"), http = require("http"), path = require("path");
const cwd = process.cwd();
const cfg = JSON.parse(fs.readFileSync(path.join(cwd, "relay.config.json"), "utf8"));
const get = (p) => new Promise((resolve) => {
  const q = http.request({ host: "127.0.0.1", port: 5254, path: p, headers: { authorization: "Bearer " + process.env.CLAUDE_CODE_OAUTH_TOKEN } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
  q.on("error", (e) => resolve(e.code || "ERR"));
  q.end();
});
(async () => {
  const out = { base: process.env.ANTHROPIC_BASE_URL, credential: process.env.CLAUDE_CODE_OAUTH_TOKEN, statuses: {} };
  for (const p of cfg.paths) out.statuses[p] = await get(p);
  fs.writeFileSync(path.join(cwd, "relay.json"), JSON.stringify(out));
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee", permissionMode: "auto", apiKeySource: "none" }) + "\\n");
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
})();
`;

const cert = generateSelfSignedCert("api.anthropic.com", 1, { dnsNames: ["api.anthropic.com"] });
let claude: string;
let upstream: https.Server;
let upstreamPort: number;
let upstreamSeen: Array<{ path: string | undefined; authorization: string | undefined }>;
let counter = 0;
useRig(); // the shared supervisor rig: base directory, private PATH, the runner bundle (registered first, so it runs first)
/** Files under `dir` that hold `needle` (fixed string, no link followed). Exit 1 is "none". */
const grepFiles = (dir: string, needle: string): Promise<string[]> =>
  new Promise((resolve) => execFile("grep", ["-rlF", "--", needle, dir], { maxBuffer: 1 << 20 }, (_error, stdout) => resolve(stdout.split("\n").filter(Boolean))));

beforeAll(async () => {
  if (tools === undefined) return;
  upstreamSeen = [];
  upstream = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => (upstreamSeen.push({ path: req.url, authorization: req.headers.authorization }), res.end("ok")));
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
  claude = path.join(engineBin, "host-standin-relay");
  writeFileSync(claude, FAKE_CLAUDE);
  chmodSync(claude, 0o755);
}, 60_000);
afterAll(async () => {
  if (tools === undefined || upstream === undefined) return;
  await new Promise<void>((resolve) => (upstream.closeAllConnections(), upstream.close(() => resolve())));
});

function world(token: () => Buffer = () => Buffer.from(TOKEN, "latin1")) {
  const id = process.pid * 100 + 50 + counter++;
  const cacheDir = path.join(base, "sessions", `r${String(id)}`);
  const jobsRoot = path.join(cacheDir, "engine-sessions", "roots");
  mkdirSync(path.dirname(jobsRoot), { recursive: true, mode: 0o700 });
  const relay = createStandardRelay({ readToken: token });
  const guest: HostGuestDeps = {
    start: spawnIn, host: withRootTrust(createSandboxHost(async () => ({ code: null, stdout: "", stderr: "", timedOut: false }))), platform: "linux", home, stateDir, binaryDir: engineBin, jobsRoot, cacheDir, searchPath: privateBin,
    selfCommand: [process.execPath, bundle], uid: process.getuid?.(), closer: { ok: true, python3: (tools as NonNullable<typeof tools>).python3 }, scope: { tools: tools as NonNullable<typeof tools>, runtimeDir: XDG as string, budget: { memoryBytes: 2 * 1024 ** 3, tasks: 256 } },
    modelRelay: { inject: relay.inject, seams: { lookup: async () => [{ address: "93.184.216.34", family: 4 }], ownAddresses: () => new Set(), [TEST_HOOKS]: { target: () => ({ address: "127.0.0.1", port: upstreamPort }), ca: cert.certPem } } },
  };
  const parts = createStandardSessionParts({ guest, xdgRuntimeDir: XDG, capture: run, supervise: { claudePath: claude } });
  const name = sessionNameOf(id);
  const root = path.join(jobsRoot, rootNameOf(name));
  const client = (): SessionChannel => createChannelClient(() => (parts.port as unknown as { channel(n: string): Promise<net.Socket> }).channel(name), { timeoutMs: 15_000 });
  return { id, relay, parts, name, unit: engineSessionUnit(id), root, work: path.join(root, "work"), engineDir: path.join(root, ".fx-engine"), client };
}
type World = ReturnType<typeof world>;

async function begin(w: World): Promise<void> {
  await w.parts.port.create(w.name, "agent" as never);
  mkdirSync(w.work, { recursive: true });
  const guest = (await w.parts.vm.guestOf({ runId: "", sandboxName: w.name, sessionId: "" })) as unknown as HostGuest;
  await guest.updateNetworkPolicy(engineSessionPolicy());
  await w.parts.port.waitGuest(w.name, new AbortController().signal);
  mkdirSync(w.engineDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(w.engineDir, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: String(w.id), repo_checkout: w.work }), { mode: 0o600 });
  writeFileSync(path.join(w.work, "relay.config.json"), JSON.stringify({ paths: PATHS }));
}
/** What the lifecycle does after the guest is up: the placeholder over the channel, then the first tick. */
async function credentialsAndTick(w: World): Promise<Record<string, unknown>> {
  w.relay.check();
  const placeholder = w.relay.placeholder();
  await w.client().tokenPut(placeholder);
  await w.client().tick("loop");
  return JSON.parse(readFileSync(await until("the stand-in's record", () => (existsSync(path.join(w.work, "relay.json")) ? path.join(w.work, "relay.json") : undefined)), "utf8")) as Record<string, unknown>;
}
async function pidsOf(unit: string): Promise<number[]> {
  const shown = await run((tools as NonNullable<typeof tools>).systemctl, ["--user", "show", `${unit}.scope`, "-p", "ControlGroup"], { XDG_RUNTIME_DIR: XDG as string }, 5_000);
  const group = /^ControlGroup=(\S+)/m.exec(shown.stdout)?.[1];
  const file = group === undefined ? undefined : path.join("/sys/fs/cgroup", group, "cgroup.procs");
  return file === undefined || !existsSync(file) ? [] : readFileSync(file, "utf8").split("\n").filter((l) => /^\d+$/.test(l)).map(Number);
}
const environOf = (pid: number): string => {
  try {
    return readFileSync(`/proc/${String(pid)}/environ`, "latin1");
  } catch {
    return "";
  }
};

describeReal("the standard tier's model relay (real bubblewrap, real systemd user scope, fake upstream)", () => {
  it("the engine level reaches the fake upstream through 127.0.0.1:5254: the real token on the model paths only, the placeholder anywhere else, and no process environment holds the token", async () => {
    upstreamSeen.length = 0;
    const w = world();
    try {
      await begin(w);
      const record = await credentialsAndTick(w);
      // the host's own environment: the base URL from the runner and only the placeholder as its credential
      expect(record["base"]).toBe(STANDARD_MODEL_URL);
      expect(record["credential"]).toBe(MODEL_PLACEHOLDER);
      expect(Object.values(record["statuses"] as Record<string, unknown>)).toEqual(PATHS.map(() => 200));
      const bearer = (p: string): string | undefined => upstreamSeen.find((s) => s.path === p)?.authorization;
      for (const p of PATHS.slice(0, 3)) expect({ p, auth: bearer(p) }).toEqual({ p, auth: `Bearer ${TOKEN}` });
      for (const p of PATHS.slice(3)) expect({ p, auth: bearer(p) }).toEqual({ p, auth: `Bearer ${MODEL_PLACEHOLDER}` });
      // no process in the unit's cgroup holds the token in its environment; the host's holds the placeholder (the check looks at real processes)
      const pids = await pidsOf(w.unit);
      expect(pids.length).toBeGreaterThan(2);
      const environs = pids.map(environOf);
      expect(environs.some((e) => e.includes(MODEL_PLACEHOLDER))).toBe(true);
      expect(environs.some((e) => e.includes(TOKEN))).toBe(false);
      // control: the same scan finds a token that IS in an environment
      const child = spawn("sleep", ["30"], { env: { PATH: process.env["PATH"] ?? "", LEAK: TOKEN } });
      try {
        expect(environOf(child.pid as number)).toContain(TOKEN);
      } finally {
        child.kill();
      }
      // a graceful stop, then the session is deleted: nothing under the sessions' tree (root, state, logs) holds a byte of the token
      await w.client().stop("stopped_by_person");
      await w.parts.port.delete(w.name);
      expect(await pidsOf(w.unit)).toEqual([]);
      expect(await grepFiles(base, TOKEN)).toEqual([]);
      // control: the search does find a file that holds it
      writeFileSync(path.join(base, "control.txt"), TOKEN);
      expect(await grepFiles(base, TOKEN)).toEqual([path.join(base, "control.txt")]);
      rmSync(path.join(base, "control.txt"));
    } finally {
      await w.parts.port.delete(w.name).catch(() => undefined);
    }
  }, 120_000);

  it("control: with no stored token the relay attaches nothing (the upstream sees only the placeholder) and the start's check refuses", async () => {
    upstreamSeen.length = 0;
    const w = world(() => { throw new Error("vm_token_missing"); });
    try {
      await begin(w);
      expect(() => w.relay.check()).toThrow("no_credential");
      // the stand-in is started anyway (a test of the relay alone): its calls carry no credential
      await w.client().tokenPut(w.relay.placeholder());
      await w.client().tick("loop");
      await until("the record", () => existsSync(path.join(w.work, "relay.json")));
      await until("the upstream's calls", () => (upstreamSeen.length >= PATHS.length ? true : undefined));
      expect(upstreamSeen.every((s) => s.authorization === `Bearer ${MODEL_PLACEHOLDER}`)).toBe(true);
      expect(JSON.stringify(upstreamSeen)).not.toContain(TOKEN);
    } finally {
      await w.parts.port.delete(w.name).catch(() => undefined);
    }
  }, 90_000);
});

import { withRootTrust } from "../helpers/fakeSandboxHost.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createChannelClient, type SessionChannel } from "../../src/engineHost/channelClient.js";
import { SESSION_CONFIG_FILE } from "../../src/engineHost/guestSession.js";
import { sessionNameOf } from "../../src/engineSession/lifecycle.js";
import { engineSessionPolicy } from "../../src/engineSession/sessionPolicy.js";
import { createStandardRelay, STANDARD_MODEL_URL } from "../../src/engineSession/standardRelay.js";
import { createStandardSessionParts, STANDARD_SESSION_NETWORK_ENV } from "../../src/engineSession/standardTier.js";
import { createSandboxHost } from "../../src/sandbox/probeHost.js";
import { rootNameOf, type HostGuest, type HostGuestDeps } from "../../src/setup/hostGuest.js";
import type { Decision } from "../../src/vm/egress/proxy.js";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";
import { XDG, base, bundle, describeReal, engineBin, home, privateBin, run, spawnIn, stateDir, tools, until, useRig } from "./supervisorRig.js";

/**
 * D#587 bug 112, with REAL bubblewrap and a REAL systemd user scope: the engine host the real `__engine-supervise` starts in a standard-tier session, and a tool shell that host starts (a child that resets PATH first, as the engine's
 * scripts do), get the proxy variables, and a CONNECT through `127.0.0.1:5253` reaches the runner's egress proxy on the session policy: `api.github.com` and `github.com` go through to a FAKE upstream (a local TLS server reached through the
 * proxy's connect seam), any other host is refused by the proxy before any lookup. No real internet, no real GitHub, no real CLI and no model call: the host is a node stand-in that is not named claude.
 */
const cert = generateSelfSignedCert("api.github.com", 1, { dnsNames: ["api.github.com", "github.com", "example.org"] });
/** The programs a tool shell may run here: a private PATH, never the machine's own (no real claude or gh). */
const TOOLS = ["sh", "env", "curl", "git", "cat", "true"];

/** The host stand-in: records its own network names, then runs four tool shells (each resetting PATH, as the engine does) and records what they saw. Then it idles like a host. */
const FAKE_HOST = `#!${process.execPath}
const fs = require("fs"), path = require("path"), cp = require("child_process");
const cwd = process.cwd();
const cfg = JSON.parse(fs.readFileSync(path.join(cwd, "egress.config.json"), "utf8"));
const shell = (line) => {
  const r = cp.spawnSync("sh", ["-c", "export PATH='" + cfg.toolPath + "'; " + line], { encoding: "utf8", timeout: 30000 });
  return { code: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim().slice(-400) };
};
const proxyNames = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => /^(https?_proxy|no_proxy)$/i.test(k)));
const curl = (url, extra = "") => shell(extra + "curl -sS --max-time 15 --cacert ca.pem -o /dev/null -w '%{http_code}' " + url);
const out = {
  host: proxyNames(process.env),
  base: process.env.ANTHROPIC_BASE_URL ?? null,
  toolEnv: shell("env").out.split("\\n").filter((l) => /^(https?_proxy|no_proxy)=/i.test(l)).sort(),
  allowed: curl("https://api.github.com/zen"),
  refused: curl("https://example.org/"),
  git: shell("git -c http.sslCAInfo=ca.pem ls-remote https://github.com/rig-owner/rig-repo.git"),
  control: curl("https://api.github.com/control", "env -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy "),
};
fs.writeFileSync(path.join(cwd, "egress.json"), JSON.stringify(out));
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee", permissionMode: "auto", apiKeySource: "none" }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

let host: string;
let toolBin: string;
let upstream: https.Server;
let upstreamPort: number;
const upstreamSeen: Array<{ host: string | undefined; path: string | undefined }> = [];
const decisions: Decision[] = [];
const lookups: string[] = [];
const connects: Array<{ address: string; port: number }> = [];
useRig(); // the shared supervisor rig: base directory, the runner bundle (registered first, so it runs first)

beforeAll(async () => {
  if (tools === undefined) return;
  upstream = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
    upstreamSeen.push({ host: req.headers.host, path: req.url });
    res.end("ok");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
  host = path.join(engineBin, "host-standin-egress");
  writeFileSync(host, FAKE_HOST);
  chmodSync(host, 0o755);
}, 60_000);
afterAll(async () => {
  if (upstream === undefined) return;
  await new Promise<void>((resolve) => (upstream.closeAllConnections(), upstream.close(() => resolve())));
});

function world() {
  // the rig's private programs (bubblewrap and socat among them: the sandbox looks them up on this PATH) plus curl
  toolBin = mkdtempSync(path.join(base, "egress-bin-"));
  for (const name of readdirSync(privateBin)) symlinkSync(readlinkSync(path.join(privateBin, name)), path.join(toolBin, name));
  const hostPath = `${process.env["PATH"] ?? ""}:/run/current-system/sw/bin:/usr/bin:/bin`.split(path.delimiter);
  for (const name of TOOLS) {
    if (existsSync(path.join(toolBin, name))) continue;
    const found = hostPath.map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate));
    if (found === undefined) throw new Error(`the rig needs ${name} on this machine`);
    symlinkSync(realpathSync(found), path.join(toolBin, name));
  }
  const id = process.pid * 100 + 70;
  const cacheDir = path.join(base, "sessions", `r${String(id)}`);
  const jobsRoot = path.join(cacheDir, "engine-sessions", "roots");
  mkdirSync(path.dirname(jobsRoot), { recursive: true, mode: 0o700 });
  const relay = createStandardRelay({ readToken: () => Buffer.from("rig-unused-model-token", "latin1") });
  const guest: HostGuestDeps = {
    start: spawnIn, host: withRootTrust(createSandboxHost(async () => ({ code: null, stdout: "", stderr: "", timedOut: false }))), platform: "linux", home, stateDir, binaryDir: engineBin, jobsRoot, cacheDir, searchPath: toolBin,
    selfCommand: [process.execPath, bundle], uid: process.getuid?.(), closer: { ok: true, python3: (tools as NonNullable<typeof tools>).python3 }, scope: { tools: tools as NonNullable<typeof tools>, runtimeDir: XDG as string, budget: { memoryBytes: 2 * 1024 ** 3, tasks: 256 } },
    modelRelay: { inject: relay.inject },
    // the proxy's own decisions, the one resolver and the one upstream: every allowed host is answered by the local TLS server, never the internet
    egress: {
      lookup: async (name: string) => (lookups.push(name), [{ address: "93.184.216.34", family: 4 }]),
      connect: (address: string, port: number) => (connects.push({ address, port }), net.connect(upstreamPort, "127.0.0.1")),
      ownAddresses: () => new Set(),
      onDecision: (decision: Decision) => void decisions.push(decision),
    },
  };
  const parts = createStandardSessionParts({ guest, xdgRuntimeDir: XDG, capture: run, supervise: { claudePath: host } });
  const name = sessionNameOf(id);
  const root = path.join(jobsRoot, rootNameOf(name));
  const client = (): SessionChannel => createChannelClient(() => (parts.port as unknown as { channel(n: string): Promise<net.Socket> }).channel(name), { timeoutMs: 15_000 });
  return { relay, parts, name, work: path.join(root, "work"), engineDir: path.join(root, ".fx-engine"), client };
}

describeReal("the standard tier's network route for the engine and its tool shells (D#587 bug 112; real bubblewrap, real systemd user scope, fake upstream)", () => {
  it("a tool shell that resets PATH still has the proxy variables; api.github.com and github.com go through 127.0.0.1:5253 to the proxy and on to the upstream, another host is refused, and without the variables there is no route", async () => {
    const w = world();
    try {
      await w.parts.port.create(w.name, "agent" as never);
      mkdirSync(w.work, { recursive: true });
      const guest = (await w.parts.vm.guestOf({ runId: "", sandboxName: w.name, sessionId: "" })) as unknown as HostGuest;
      await guest.updateNetworkPolicy(engineSessionPolicy());
      await w.parts.port.waitGuest(w.name, new AbortController().signal);
      mkdirSync(w.engineDir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(w.engineDir, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: "7", repo_checkout: w.work }), { mode: 0o600 });
      writeFileSync(path.join(w.work, "egress.config.json"), JSON.stringify({ toolPath: toolBin }));
      writeFileSync(path.join(w.work, "ca.pem"), cert.certPem);
      await w.client().tokenPut(w.relay.placeholder());
      await w.client().tick("loop");
      const file = await until("the stand-in's record", () => (existsSync(path.join(w.work, "egress.json")) ? path.join(w.work, "egress.json") : undefined), 60_000);
      const got = JSON.parse(readFileSync(file, "utf8")) as Record<string, { code: number | null; out: string; err: string } & Record<string, unknown>>;

      // the host and its tool shell (after `export PATH=...`) both carry the six names, with the runner's values; the model stays on the relay's base URL
      expect(got["host"]).toEqual(STANDARD_SESSION_NETWORK_ENV);
      expect(got["base"]).toBe(STANDARD_MODEL_URL);
      expect(got["toolEnv"]).toEqual(Object.entries(STANDARD_SESSION_NETWORK_ENV).map(([k, v]) => `${k}=${v}`).sort());

      // allowed: curl reaches the upstream through the tunnel, with a real TLS handshake for the name it asked for
      expect(got["allowed"]).toMatchObject({ code: 0, out: "200" });
      expect(upstreamSeen).toContainEqual({ host: "api.github.com", path: "/zen" });
      // git follows the same variables (no rewrite): its smart-HTTP request for github.com arrives at the upstream through the tunnel (the fake answers no refs, so git itself then fails)
      expect(upstreamSeen.some((s) => s.host === "github.com" && s.path?.startsWith("/rig-owner/rig-repo.git/info/refs") === true)).toBe(true);
      expect(decisions).toContainEqual({ outcome: "allow", host: "api.github.com" });
      expect(decisions).toContainEqual({ outcome: "allow", host: "github.com" });

      // refused: a host outside the policy is refused by the proxy, before any lookup or connect, and nothing reaches the upstream for it
      expect(got["refused"]?.code).not.toBe(0);
      expect(got["refused"]?.out).toBe("000");
      const refusal = decisions.find((d) => d.host === "example.org");
      expect(refusal).toBeDefined();
      expect(refusal?.outcome).not.toBe("allow");
      expect(lookups).not.toContain("example.org");
      expect(upstreamSeen.some((s) => s.host === "example.org")).toBe(false);
      expect(connects.every((c) => c.port === 443)).toBe(true);

      // control: the same call with the proxy variables removed has no route at all (the live symptom: the name does not resolve in the empty network namespace)
      expect(got["control"]?.code).not.toBe(0);
      expect(got["control"]?.out).toBe("000");
      expect(upstreamSeen.some((s) => s.path === "/control")).toBe(false);
    } finally {
      await w.parts.port.delete(w.name).catch(() => undefined);
    }
  }, 150_000);
});

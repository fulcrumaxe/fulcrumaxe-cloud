import { withRootTrust } from "../helpers/fakeSandboxHost.js";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createChannelClient, type SessionChannel } from "../../src/engineHost/channelClient.js";
import { SESSION_CONFIG_FILE } from "../../src/engineHost/guestSession.js";
import { sessionNameOf } from "../../src/engineSession/lifecycle.js";
import { engineSessionPolicy } from "../../src/engineSession/sessionPolicy.js";
import { createStandardRelay } from "../../src/engineSession/standardRelay.js";
import { createStandardSessionParts } from "../../src/engineSession/standardTier.js";
import { createSandboxHost } from "../../src/sandbox/probeHost.js";
import { rootNameOf, type HostGuest, type HostGuestDeps } from "../../src/setup/hostGuest.js";
import type { Decision } from "../../src/vm/egress/proxy.js";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";
import { XDG, base, bundle, describeReal, engineBin, home, privateBin, run, spawnIn, stateDir, tools, until, useRig } from "./supervisorRig.js";

/**
 * D#587 bug 113, with REAL bubblewrap and a REAL systemd user scope: a standard-tier session whose checkout has no `origin` (the shape of a 12-13 root: a repository on `fx-work`, no remote) gets it from the real `__engine-supervise` at its
 * first tick. A tool shell the host starts then reads the remote's URL, sees the github.com-only credential helper and no token in `.git/config`, and `ls-remote origin` goes through the proxy (127.0.0.1:5253) to a FAKE upstream
 * (a local TLS server reached through the proxy's connect seam), where the request carries the token from the session's token file in Basic auth; a token file replaced between two calls is used by the second. No real internet, no real
 * GitHub, no real CLI and no model call: the host is a node stand-in that is not named claude. Not faithful: the real GitHub smart-HTTP answer (the fake sends no refs, so the tool itself then fails).
 */
const cert = generateSelfSignedCert("github.com", 1, { dnsNames: ["github.com", "api.github.com"] });
const TOOLS = ["sh", "env", "git", "cat", "true", "tr", "grep", "sleep"];
const TOKEN_ONE = "rig_origin_token_one";
const TOKEN_TWO = "rig_origin_token_two";

/** The host stand-in: runs tool shells (each resetting PATH, as the engine does), records what they saw, waits for `go2`, then calls the tool once more. */
const FAKE_HOST = `#!${process.execPath}
const fs = require("fs"), path = require("path"), cp = require("child_process");
const cwd = process.cwd();
const cfg = JSON.parse(fs.readFileSync(path.join(cwd, "origin.config.json"), "utf8"));
const shell = (line) => {
  const r = cp.spawnSync("sh", ["-c", "export PATH='" + cfg.toolPath + "'; " + line], { encoding: "utf8", timeout: 40000 });
  return { code: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim().slice(-400) };
};
const ls = () => shell("git -c http.sslCAInfo=ca.pem ls-remote origin");
const first = {
  url: shell("git remote get-url origin"),
  tracking: shell("git config --get-all branch.main.remote; git config --get-all branch.main.merge"),
  creds: shell("git config --get-regexp '^credential\\\\.'"),
  config: fs.readFileSync(path.join(cwd, ".git", "config"), "utf8"),
  head: shell("git symbolic-ref --short HEAD"),
  ls: ls(),
};
fs.writeFileSync(path.join(cwd, "origin1.json"), JSON.stringify(first));
const wait = () => fs.existsSync(path.join(cwd, "go2")) ? fs.writeFileSync(path.join(cwd, "origin2.json"), JSON.stringify({ ls: ls() })) : setTimeout(wait, 100);
wait();
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee", permissionMode: "auto", apiKeySource: "none" }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

let host: string;
let toolBin: string;
let upstream: https.Server;
let upstreamPort: number;
const upstreamSeen: Array<{ host: string | undefined; path: string | undefined; authorization: string | undefined }> = [];
const decisions: Decision[] = [];
const lookups: string[] = [];
const connects: Array<{ address: string; port: number }> = [];
useRig(); // the shared supervisor rig: base directory, the runner bundle (registered first, so it runs first)

beforeAll(async () => {
  if (tools === undefined) return;
  upstream = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
    upstreamSeen.push({ host: req.headers.host, path: req.url, authorization: req.headers.authorization });
    if (req.headers.authorization === undefined) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="rig"' });
      res.end("no");
    } else res.end("ok");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
  host = path.join(engineBin, "host-standin-origin");
  writeFileSync(host, FAKE_HOST);
  chmodSync(host, 0o755);
}, 60_000);
afterAll(async () => {
  if (upstream === undefined) return;
  await new Promise<void>((resolve) => (upstream.closeAllConnections(), upstream.close(() => resolve())));
});

function world() {
  // the rig's private programs (bubblewrap and socat among them: the sandbox looks them up on this PATH) plus curl
  toolBin = mkdtempSync(path.join(base, "origin-bin-"));
  for (const name of readdirSync(privateBin)) symlinkSync(readlinkSync(path.join(privateBin, name)), path.join(toolBin, name));
  const hostPath = `${process.env["PATH"] ?? ""}:/run/current-system/sw/bin:/usr/bin:/bin`.split(path.delimiter);
  for (const name of TOOLS) {
    if (existsSync(path.join(toolBin, name))) continue;
    const found = hostPath.map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate));
    if (found === undefined) throw new Error(`the rig needs ${name} on this machine`);
    symlinkSync(realpathSync(found), path.join(toolBin, name));
  }
  const id = process.pid * 100 + 71;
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

describeReal("the engine checkout's origin in a standard-tier session (D#587 bug 113; real bubblewrap, real systemd user scope, fake upstream)", () => {
  it("a checkout with no origin gets it: the URL from the runner's slug, tracking, a github.com-only helper, no token in .git/config, and ls-remote carries the token file's CURRENT token in Basic auth", async () => {
    const w = world();
    try {
      await w.parts.port.create(w.name, "agent" as never);
      mkdirSync(w.work, { recursive: true });
      // a 12-13 root: a repository on fx-work with a commit and some uncommitted work, and no remote
      const init = "git init -q && git symbolic-ref HEAD refs/heads/fx-work && git config user.name t && git config user.email t@t && echo a >a.txt && git add a.txt && git commit -qm base && echo wip >wip.txt";
      expect(spawnSync("sh", ["-c", init], { cwd: w.work, env: { PATH: toolBin, HOME: w.work }, encoding: "utf8" }).status).toBe(0);
      const guest = (await w.parts.vm.guestOf({ runId: "", sandboxName: w.name, sessionId: "" })) as unknown as HostGuest;
      await guest.updateNetworkPolicy(engineSessionPolicy());
      await w.parts.port.waitGuest(w.name, new AbortController().signal);
      mkdirSync(w.engineDir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(w.engineDir, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: "7", repo_checkout: w.work, repo_slug: "rig-owner/rig-repo" }), { mode: 0o600 });
      writeFileSync(path.join(w.work, "origin.config.json"), JSON.stringify({ toolPath: toolBin }));
      writeFileSync(path.join(w.work, "ca.pem"), cert.certPem);
      await w.client().tokenPut(w.relay.placeholder());
      await w.parts.putToken(w.name, Buffer.from(TOKEN_ONE));
      await w.client().tick("loop");
      const file = await until("the first record", () => (existsSync(path.join(w.work, "origin1.json")) ? path.join(w.work, "origin1.json") : undefined), 60_000);
      const first = JSON.parse(readFileSync(file, "utf8")) as Record<string, { code: number | null; out: string; err: string }>;

      expect(first["url"]).toMatchObject({ code: 0, out: "https://github.com/rig-owner/rig-repo.git" });
      expect(first["tracking"]?.out).toBe("origin\nrefs/heads/main");
      expect(first["head"]?.out).toBe("fx-work"); // no branch was switched
      expect(readFileSync(path.join(w.work, "wip.txt"), "utf8")).toBe("wip\n"); // no work was touched
      const creds = first["creds"]?.out ?? "";
      expect(creds).toContain("credential.https://github.com.helper");
      expect(creds).toContain("FX_ENGINE_REPO_TOKEN_FILE");
      expect(creds).not.toMatch(/^credential\.helper/m);
      for (const text of [creds, first["config"] as unknown as string, readFileSync(path.join(w.work, ".git", "config"), "utf8")]) {
        expect(text).not.toContain(TOKEN_ONE);
        expect(text).not.toContain(TOKEN_TWO);
      }

      // the call went through the proxy to the upstream; the tool answered the 401 challenge with Basic auth from the token FILE
      const basic = (token: string): string => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
      const refs = () => upstreamSeen.filter((s) => s.host === "github.com" && s.path?.startsWith("/rig-owner/rig-repo.git/info/refs") === true);
      expect(refs().some((s) => s.authorization === undefined)).toBe(true);
      expect(refs().some((s) => s.authorization === basic(TOKEN_ONE))).toBe(true);
      expect(decisions).toContainEqual({ outcome: "allow", host: "github.com" });

      // the token file is replaced (the runner's refresh); the NEXT call uses the new token, with nothing re-configured
      await w.parts.putToken(w.name, Buffer.from(TOKEN_TWO));
      writeFileSync(path.join(w.work, "go2"), "");
      await until("the second call", () => (existsSync(path.join(w.work, "origin2.json")) ? true : undefined), 60_000);
      expect(refs().some((s) => s.authorization === basic(TOKEN_TWO))).toBe(true);
      expect(readFileSync(path.join(w.work, ".git", "config"), "utf8")).not.toContain(TOKEN_TWO);
    } finally {
      await w.parts.port.delete(w.name).catch(() => undefined);
    }
  }, 150_000);
});

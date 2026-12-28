import { withRootTrust } from "../helpers/fakeSandboxHost.js";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { HOST_LOG_FILE } from "../../src/engineHost/hostFiles.js";
import { rootNameOf, type HostGuest, type HostGuestDeps } from "../../src/setup/hostGuest.js";
import type { Decision } from "../../src/vm/egress/proxy.js";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";
import { XDG, base, bundle, describeReal, engineBin, home, privateBin, run, spawnIn, stateDir, tools, until, useRig } from "./supervisorRig.js";

/**
 * D#587 bug 118, with REAL bubblewrap and a REAL systemd user scope: what the real `__engine-supervise` runs for the engine on the standard tier, through its real inner launcher (the second bubblewrap with the seccomp filter and the proxy
 * variables), reaches GitHub the way a session may: through the CONNECT forwarder on 127.0.0.1:5253 to the runner's egress proxy, to a FAKE upstream (a local TLS server reached through the proxy's connect seam).
 *  1. The engine's REAL `engine-team-log-poll.py` (copied from a layout 2 engine install into `<checkout>/.fulcrumaxe/engine`, which has no config.json, as on the cloud-installed engine), run by the real `gh` (a wrapper that only adds the
 *     fake's certificate to its trust) through the session's gh shim, finds the repository from the runner's slug, reads the team-log issue and its comments and writes the `ask_raised` event for a needs-boss line.
 *  2. The checkout's background `--unshallow` history fetch, run by the real `git` with the credential helper of the origin step, waits for the repository token (which the runner's first `token_put` brings AFTER the start) and then
 *     fetches the whole history from a bare repository served by `git http-backend` behind the fake upstream, with the token in Basic auth.
 * Needs an engine source checkout for the first case: set FX_ENGINE_SRC to one (the clone's `scripts` and `schemas`); that case is skipped without it and says so.
 * Not faithful: the real GitHub answer shapes (the fake answers the GraphQL issue list and the REST comment list with the fields the script reads), GitHub's own authentication.
 */
const cert = generateSelfSignedCert("api.github.com", 1, { dnsNames: ["api.github.com", "github.com"] });
const SRC = process.env["FX_ENGINE_SRC"] === undefined ? undefined : path.resolve(process.env["FX_ENGINE_SRC"]);
const engineUsable = SRC !== undefined && existsSync(path.join(SRC, "scripts", "engine-team-log-poll.py")) && existsSync(path.join(SRC, "schemas", "engine-events.v1.json"));
const TOOLS = ["sh", "bash", "env", "git", "cat", "true", "tr", "grep", "sleep", "dirname", "python3", "mkdir", "rm", "mv", "chmod", "ls"];
const TOKEN = "rig_teamlog_token_one";
const COMMENTS = [
  { id: 5001, node_id: "IC_kwDOrig0001", body: "[10:00] team-lead: needs-boss D#7 the merge of PR #12 is blocked; pick A or B" },
  { id: 5002, node_id: "IC_kwDOrig0002", body: "[10:05] team-lead: merged PR #11" },
];

/** The host stand-in: answers every message at once with a successful `result` (the end of a turn, which is what makes the host's team-log poll run). Not named claude. */
const FAKE_HOST = `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", session_id: "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee", permissionMode: "auto", apiKeySource: "none" });
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    buf = buf.slice(i + 1);
    out({ type: "result", subtype: "success", is_error: false, session_id: "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  }
});
process.stdin.on("end", () => process.exit(0));
`;

let host: string;
let toolBin: string;
let upstream: https.Server;
let upstreamPort: number;
let gitRoot: string;
let currentToken = TOKEN;
const seen: Array<{ host: string | undefined; method: string | undefined; path: string | undefined; authorization: string | undefined }> = [];
const decisions: Decision[] = [];
useRig();

const gitBackend = (): string => path.join((spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout ?? "").trim(), "git-http-backend");

/** `git http-backend` (the CGI) behind the fake github.com: the real smart HTTP protocol over a bare repository. The token is checked in Basic auth, as GitHub does for a private repository. */
function serveGit(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void {
  const auth = req.headers.authorization;
  if (auth === undefined) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="rig"' });
    res.end("no");
    return;
  }
  if (auth !== `Basic ${Buffer.from(`x-access-token:${currentToken}`).toString("base64")}`) {
    res.writeHead(403);
    res.end("wrong token");
    return;
  }
  const url = new URL(req.url ?? "/", "https://github.com");
  const cgi = spawn(gitBackend(), [], {
    env: {
      PATH: process.env["PATH"] ?? "",
      GIT_PROJECT_ROOT: gitRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: req.method ?? "GET",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      ...(req.headers["content-encoding"] === undefined ? {} : { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] }),
      REMOTE_USER: "x-access-token",
      REMOTE_ADDR: "127.0.0.1",
      GIT_HTTP_MAX_REQUEST_BUFFER: "100M",
    },
  });
  const chunks: Buffer[] = [];
  cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
  cgi.stdin.on("error", () => undefined);
  req.pipe(cgi.stdin);
  cgi.on("close", () => {
    const whole = Buffer.concat(chunks);
    const cut = whole.indexOf("\r\n\r\n");
    const headerText = cut < 0 ? "" : whole.subarray(0, cut).toString("utf8");
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of headerText.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.end(cut < 0 ? whole : whole.subarray(cut + 4));
  });
}

beforeAll(async () => {
  if (tools === undefined) return;
  gitRoot = mkdtempSync(path.join(base, "git-root-"));
  upstream = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
    seen.push({ host: req.headers.host, method: req.method, path: req.url, authorization: req.headers.authorization });
    if (req.headers.host === "github.com") return serveGit(req, res);
    const body: Buffer[] = [];
    req.on("data", (c: Buffer) => body.push(c));
    req.on("end", () => {
      const json = (value: unknown): void => {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/graphql") {
        // `gh issue list --label` asks first which search types the server has (an introspection query), then searches; both answers carry only the fields gh reads
        const query = (JSON.parse(Buffer.concat(body).toString("utf8")) as { query?: string }).query ?? "";
        if (query.includes("__type(")) return json({ data: { SearchType: { enumValues: [{ name: "ISSUE" }, { name: "REPOSITORY" }, { name: "USER" }, { name: "ISSUE_ADVANCED" }] } } });
        const page = { hasNextPage: false, endCursor: "Y3Vyc29yOnYyOpHOAAAAKg==" };
        return json({ data: { repository: { hasIssuesEnabled: true, issues: { totalCount: 1, nodes: [{ number: 42 }], pageInfo: page } }, search: { issueCount: 1, nodes: [{ number: 42 }], pageInfo: page } } });
      }
      if (req.method === "GET" && req.url?.startsWith("/repos/rig-owner/rig-repo/issues/42/comments") === true) return json(COMMENTS);
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
  host = path.join(engineBin, "host-standin-teamlog");
  writeFileSync(host, FAKE_HOST);
  chmodSync(host, 0o755);
}, 60_000);
afterAll(async () => {
  if (upstream === undefined) return;
  await new Promise<void>((resolve) => (upstream.closeAllConnections(), upstream.close(() => resolve())));
});

function world() {
  toolBin = mkdtempSync(path.join(base, "teamlog-bin-"));
  for (const name of readdirSync(privateBin)) symlinkSync(readlinkSync(path.join(privateBin, name)), path.join(toolBin, name));
  const hostPath = `${process.env["PATH"] ?? ""}:/run/current-system/sw/bin:/usr/bin:/bin`.split(path.delimiter);
  const find = (name: string): string | undefined => hostPath.map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate));
  for (const name of TOOLS) {
    if (existsSync(path.join(toolBin, name))) continue;
    const found = find(name);
    if (found === undefined) throw new Error(`the rig needs ${name} on this machine`);
    symlinkSync(realpathSync(found), path.join(toolBin, name));
  }
  // the REAL gh, behind a wrapper that adds the fake's certificate to its trust (the fake has no certificate GitHub signed) and nothing else; the session's gh shim wraps this one at the call
  const realGh = find("gh");
  if (realGh === undefined) throw new Error("the rig needs gh on this machine");
  writeFileSync(path.join(toolBin, "gh"), `#!/usr/bin/env sh\nSSL_CERT_FILE="$PWD/ca.pem" exec '${realpathSync(realGh)}' "$@"\n`, { mode: 0o755 });
  // git trusts the fake's certificate the same way (the wrapper stands where the rig's own git link stood)
  rmSync(path.join(toolBin, "git"), { force: true });
  writeFileSync(path.join(toolBin, "git"), `#!/usr/bin/env sh\nexec '${realpathSync(find("git") as string)}' -c http.sslCAInfo="$PWD/ca.pem" "$@"\n`, { mode: 0o755 });
  const id = process.pid * 100 + 72 + Math.floor(Math.random() * 20);
  const cacheDir = path.join(base, "sessions", `r${String(id)}`);
  const jobsRoot = path.join(cacheDir, "engine-sessions", "roots");
  mkdirSync(path.dirname(jobsRoot), { recursive: true, mode: 0o700 });
  const relay = createStandardRelay({ readToken: () => Buffer.from("rig-unused-model-token", "latin1") });
  const guest: HostGuestDeps = {
    start: spawnIn, host: withRootTrust(createSandboxHost(async () => ({ code: null, stdout: "", stderr: "", timedOut: false }))), platform: "linux", home, stateDir, binaryDir: engineBin, jobsRoot, cacheDir, searchPath: toolBin,
    selfCommand: [process.execPath, bundle], uid: process.getuid?.(), closer: { ok: true, python3: (tools as NonNullable<typeof tools>).python3 }, scope: { tools: tools as NonNullable<typeof tools>, runtimeDir: XDG as string, budget: { memoryBytes: 2 * 1024 ** 3, tasks: 256 } },
    modelRelay: { inject: relay.inject },
    egress: {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      connect: (): net.Socket => net.connect(upstreamPort, "127.0.0.1"),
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

async function start(w: ReturnType<typeof world>, slug: string): Promise<void> {
  await w.parts.port.create(w.name, "agent" as never);
  mkdirSync(w.work, { recursive: true });
  const guest = (await w.parts.vm.guestOf({ runId: "", sandboxName: w.name, sessionId: "" })) as unknown as HostGuest;
  await guest.updateNetworkPolicy(engineSessionPolicy());
  await w.parts.port.waitGuest(w.name, new AbortController().signal);
  mkdirSync(w.engineDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(w.engineDir, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: "7", repo_checkout: w.work, repo_slug: slug }), { mode: 0o600 });
}

const eventsOf = (file: string): Array<Record<string, unknown>> =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];

describeReal("what the engine's scripts and the history fetch reach in a standard-tier session (D#587 bug 118; real bubblewrap, real systemd user scope, real gh and git, fake upstream)", () => {
  it.skipIf(!engineUsable)("the engine's real team-log poll, run by the supervisor through its inner launcher on a layout 2 install with no config.json, finds the repository, reads the team-log through the proxy with the session's token and writes ask_raised", async () => {
    const w = world();
    try {
      await start(w, "rig-owner/rig-repo");
      // a layout 2 install: the engine under .fulcrumaxe/engine, the project's own .autonomous-team beside it, and NO config.json under the engine root
      const engine = path.join(w.work, ".fulcrumaxe", "engine");
      mkdirSync(engine, { recursive: true });
      cpSync(path.join(SRC as string, "scripts"), path.join(engine, "scripts"), { recursive: true });
      cpSync(path.join(SRC as string, "schemas"), path.join(engine, "schemas"), { recursive: true });
      mkdirSync(path.join(w.work, ".autonomous-team"));
      writeFileSync(path.join(w.work, ".autonomous-team", "engine-install.json"), JSON.stringify({ engine_version: "0.4.9", layout: 2 }), { mode: 0o600 });
      writeFileSync(path.join(w.work, "ca.pem"), cert.certPem);
      expect(existsSync(path.join(engine, ".autonomous-team", "config.json"))).toBe(false);
      expect(existsSync(path.join(w.work, "scripts"))).toBe(false);
      currentToken = TOKEN;
      await w.client().tokenPut(w.relay.placeholder());
      await w.parts.putToken(w.name, Buffer.from(TOKEN));
      await w.client().tick("loop");
      const file = path.join(w.engineDir, "team", "engine-events.jsonl");
      // The poll writes line 1, its ask, then line 2: wait for all that is asserted, not only for the ask in the middle.
      await until("the ask_raised event and both team_log_line events the poll writes", () => {
        const kinds = eventsOf(file).map((e) => e["kind"]);
        return kinds.includes("ask_raised") && kinds.filter((k) => k === "team_log_line").length >= 2 ? true : undefined;
      }, 90_000);
      const events = eventsOf(file);
      expect(events.filter((e) => e["kind"] === "ask_raised")).toHaveLength(1);
      expect(events.find((e) => e["kind"] === "ask_raised")).toMatchObject({ source: "team_log", discussion: 7, pr: 12 });
      expect(events.filter((e) => e["kind"] === "team_log_line")).toHaveLength(2);
      // D#587 bug 119: the bridge reads that file through the channel's `engine` stream; it came back empty, so the cloud never got the ask (the stream looked beside the engine's state directory)
      const viaChannel = await w.client().eventsRead(0, "engine");
      expect(viaChannel.lines.some((l) => l.includes('"ask_raised"'))).toBe(true);
      // the calls went through the proxy to the upstream, with the token from the session's token file (the gh shim reads it at the call)
      const api = seen.filter((s) => s.host === "api.github.com");
      expect(api.some((s) => s.path === "/graphql")).toBe(true);
      expect(api.some((s) => s.path?.startsWith("/repos/rig-owner/rig-repo/issues/42/comments") === true)).toBe(true);
      expect(api.every((s) => s.authorization?.endsWith(TOKEN) === true)).toBe(true);
      expect(decisions).toContainEqual({ outcome: "allow", host: "api.github.com" });
      const log = readFileSync(path.join(w.engineDir, HOST_LOG_FILE), "utf8");
      expect(log).not.toContain("team-log poll");
      expect(log).not.toContain(TOKEN);
    } finally {
      await w.parts.port.delete(w.name).catch(() => undefined);
    }
  }, 150_000);

  it("the background --unshallow fetch waits for the repository token (put after the start) and then fetches the whole history through the proxy with the token in Basic auth", async () => {
    const w = world();
    try {
      // upstream: a bare repository of three commits; the checkout: a depth 1 clone of it with no remote, the shape the runner builds
      const bare = path.join(gitRoot, "rig-owner", "rig-repo.git");
      mkdirSync(path.dirname(bare), { recursive: true });
      const source = mkdtempSync(path.join(base, "git-src-"));
      const sh = (cwd: string, line: string): void => {
        const r = spawnSync("sh", ["-c", line], { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: source, GIT_CONFIG_NOSYSTEM: "1" } });
        if (r.status !== 0) throw new Error(`${line}: ${r.stderr}`);
      };
      sh(source, "git init -q -b main . && git config user.name t && git config user.email t@t && echo 1 >a && git add a && git commit -qm one && echo 2 >a && git commit -qam two && echo 3 >a && git commit -qam three");
      sh(base, `git clone -q --bare '${source}' '${bare}'`);
      await start(w, "rig-owner/rig-repo");
      sh(path.dirname(w.work), `git clone -q --depth 1 --branch main 'file://${bare}' '${w.work}'`);
      sh(w.work, "git remote remove origin && git config user.name t && git config user.email t@t");
      expect(spawnSync("git", ["rev-list", "--count", "HEAD"], { cwd: w.work, encoding: "utf8" }).stdout.trim()).toBe("1");
      writeFileSync(path.join(w.work, "ca.pem"), cert.certPem);
      currentToken = TOKEN;
      await w.client().tokenPut(w.relay.placeholder());
      await w.client().tick("loop"); // the start: the origin step runs, the fetch is started in the background and finds NO token file yet
      const logFile = path.join(w.engineDir, HOST_LOG_FILE);
      await until("the origin step", () => (existsSync(logFile) && readFileSync(logFile, "utf8").includes("engine session origin: set") ? true : undefined), 60_000);
      await new Promise((resolve) => setTimeout(resolve, 2500)); // longer than the fetch's own look-again interval: it must still be waiting
      expect(seen.filter((s) => s.host === "github.com" && s.path?.includes("/rig-repo.git/") === true)).toEqual([]);
      expect(readFileSync(logFile, "utf8")).not.toContain("history fetch");
      await w.parts.putToken(w.name, Buffer.from(TOKEN)); // the runner's first token_put, after the start
      await until("the history fetch result", () => (readFileSync(logFile, "utf8").includes("history fetch") ? true : undefined), 90_000);
      const log = readFileSync(logFile, "utf8");
      expect(log).toContain("engine session origin: history fetch done");
      expect(log).not.toContain(TOKEN);
      expect(spawnSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: w.work, encoding: "utf8" }).stdout.trim()).toBe("false");
      expect(spawnSync("git", ["rev-list", "--count", "origin/main"], { cwd: w.work, encoding: "utf8" }).stdout.trim()).toBe("3");
      const basic = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
      expect(seen.some((s) => s.host === "github.com" && s.authorization === basic)).toBe(true);
    } finally {
      await w.parts.port.delete(w.name).catch(() => undefined);
    }
  }, 180_000);
});

it("says why the engine's real-poll case did not run when there is no engine checkout to copy from", () => {
  if (engineUsable) return;
  console.log("standardTeamLog.real: the real-poll case was skipped, FX_ENGINE_SRC is not set to an engine checkout (its scripts and schemas)");
  expect(engineUsable).toBe(false);
});

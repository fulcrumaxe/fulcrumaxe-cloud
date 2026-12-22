import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InstallationTokenCache } from "../../github/src/installationToken.js";
import { decideProxyRequest, type ProxyDecisionDeps } from "../../github/src/proxyDecision.js";
import { CLONE_SCRIPT } from "../src/repoClone.js";

/**
 * A push from a sandbox checkout after the base branch has moved. The checkout is shallow (depth 1) at commit A. Once the base
 * moves to B, nothing the server advertises is a commit the checkout has, so git has nothing to leave out of the pack: it sends
 * the whole shallow tree. Past `http.postBuffer` (1 MiB) git first sends a probe POST holding only a flush packet, which the
 * proxy refuses (`receive_pack_no_ref_updates`). The clone therefore sets `push.negotiate`, which makes git ask the server what
 * it already has before it packs.
 *
 * The clone is the runner's real script, the push is real git over real HTTP, and each request is decided by the proxy's real
 * `decideProxyRequest`, then answered by `git http-backend`. The stand-in also applies the hosting function's 4.5 MB request cap
 * and forwards `Git-Protocol` as the proxy route does. Not faked: GitHub itself (its upload-pack), TLS, the firewall forward.
 */

/** The request body cap of the function the proxy runs on. */
const PLATFORM_BODY_CAP = 4_500_000;
const FIRST_COMMIT_BYTES = 2 * 1024 * 1024;
const OWNER = "acme";
const REPO = "widgets";

interface Seen {
  method: string;
  path: string;
  bytes: number;
  body: string;
  reason: string;
}

let base: string;
let server: http.Server;
let url: string;
const seen: Seen[] = [];

const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LANG: "C" };
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A child that talks to the in-process server must not block the event loop, so never the sync form. */
function sh(cmd: string, args: string[]): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { ...env, HOME: base }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    let output = "";
    child.stdout.on("data", (c: Buffer) => (output += c.toString()));
    child.stderr.on("data", (c: Buffer) => (output += c.toString()));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

function proxyDeps(): ProxyDecisionDeps {
  const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  return {
    resolveSandboxRun: async () => ({ role: "executor", product: "team", installationId: 1, appKind: "team", owner: OWNER, repo: REPO }),
    appCredentials: () => ({ appId: "app-1", privateKeyPem, webhookSecret: "unused" }),
    tokenCache: new InstallationTokenCache(),
    accessTokenRequester: async () => ({ token: "ghs_test", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
  };
}

function startProxy(root: string): Promise<void> {
  const deps = proxyDeps();
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const u = new URL(req.url ?? "/", "http://x");
        const entry: Seen = { method: req.method ?? "GET", path: u.pathname + u.search, bytes: body.length, body: body.subarray(0, 16).toString("latin1"), reason: "" };
        seen.push(entry);
        if (body.length > PLATFORM_BODY_CAP) {
          entry.reason = "platform_body_too_large";
          return void res.writeHead(413).end();
        }
        const decision = await decideProxyRequest({ method: entry.method, path: u.pathname, query: [...u.searchParams.entries()], rawBody: new Uint8Array(body), sandboxName: "sbx", contentEncoding: req.headers["content-encoding"] ?? null }, deps);
        if (!decision.allow) {
          entry.reason = decision.reason;
          return void res.writeHead(decision.status).end();
        }
        const protocol = req.headers["git-protocol"];
        const child = spawn("git", ["http-backend"], {
          env: {
            ...env,
            GIT_PROJECT_ROOT: root,
            GIT_HTTP_EXPORT_ALL: "1",
            REMOTE_USER: "proxy",
            REQUEST_METHOD: entry.method,
            PATH_INFO: u.pathname,
            QUERY_STRING: u.search.slice(1),
            CONTENT_TYPE: req.headers["content-type"] ?? "",
            CONTENT_LENGTH: String(body.length),
            ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) } : {}),
            ...(typeof protocol === "string" ? { GIT_PROTOCOL: protocol } : {}),
          },
          stdio: ["pipe", "pipe", "ignore"],
        });
        const out: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => out.push(c));
        child.stdin.on("error", () => undefined);
        child.stdin.end(body);
        child.on("close", () => {
          const raw = Buffer.concat(out);
          const split = raw.indexOf("\r\n\r\n");
          if (split < 0) return void res.writeHead(500).end();
          const headers: Record<string, string> = {};
          let status = 200;
          for (const line of raw.subarray(0, split).toString("utf8").split("\r\n")) {
            const [k, ...v] = line.split(": ");
            if (k!.toLowerCase() === "status") status = Number(v.join(": ").split(" ")[0]);
            else headers[k!] = v.join(": ");
          }
          res.writeHead(status, headers).end(raw.subarray(split + 4));
        });
      })();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
}

/** A fresh repository on the server: an incompressible 2 MiB first commit, then commit A on `trunk`. `author` moves its branches. */
function makeRepo(): { bare: string; author: string } {
  const root = path.join(base, "srv");
  const bare = path.join(root, OWNER, `${REPO}.git`);
  const author = path.join(base, "author");
  for (const dir of [bare, author]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(bare, { recursive: true });
  mkdirSync(author, { recursive: true });
  git(bare, "init", "--quiet", "--bare", "-b", "trunk");
  git(bare, "config", "http.receivepack", "true");
  git(author, "init", "--quiet", "-b", "trunk");
  writeFileSync(path.join(author, "big.bin"), randomBytes(FIRST_COMMIT_BYTES));
  commit(author, "first.txt");
  commit(author, "a.txt");
  git(author, "push", "--quiet", bare, "trunk");
  return { bare, author };
}

function commit(dir: string, file: string, content: string | Buffer = `${file}\n`): string {
  writeFileSync(path.join(dir, file), content);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", file);
  return git(dir, "rev-parse", "HEAD");
}

function moveBranch(repo: { bare: string; author: string }, branch: string, file: string): void {
  git(repo.author, "checkout", "--quiet", branch);
  commit(repo.author, file);
  git(repo.author, "push", "--quiet", repo.bare, branch);
}

/** The sandbox's checkout, made by the runner's own clone script. */
async function sandboxClone(): Promise<string> {
  const dir = path.join(base, "checkout");
  rmSync(dir, { recursive: true, force: true });
  const got = await sh("sh", ["-c", CLONE_SCRIPT, "fx-clone", url, dir, "204800"]);
  expect(got.status, got.output).toBe(0);
  return dir;
}

async function fetchInSandbox(dir: string, ...args: string[]): Promise<void> {
  const got = await sh("git", ["-C", dir, "fetch", "--quiet", ...args]);
  expect(got.status, got.output).toBe(0);
}

/** `git push origin <branch>`, as the build prompt asks. Returns git's result and the requests this push made. */
async function push(dir: string, branch: string, extra: string[] = []): Promise<{ status: number | null; output: string; posts: Seen[] }> {
  const from = seen.length;
  const got = await sh("git", ["-C", dir, ...extra, "push", "origin", branch]);
  return { ...got, posts: seen.slice(from).filter((s) => s.method === "POST" && s.path.endsWith("/git-receive-pack")) };
}

const onServer = (bare: string, branch: string): string => git(bare, "rev-parse", "--verify", `refs/heads/${branch}`);

/** The one push that goes through: a single small request carrying the change, and nothing refused. */
function expectSentOnlyTheChange(got: Awaited<ReturnType<typeof push>>): void {
  expect(got.status, got.output).toBe(0);
  expect(got.posts).toHaveLength(1);
  expect(got.posts[0]!.reason).toBe("");
  expect(got.posts[0]!.bytes).toBeLessThan(16 * 1024);
}

describe("a sandbox push after the base branch has moved", () => {
  beforeAll(async () => {
    base = mkdtempSync(path.join(tmpdir(), "fx-push-"));
    mkdirSync(path.join(base, "srv"));
    await startProxy(path.join(base, "srv"));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${OWNER}/${REPO}.git`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(base, { recursive: true, force: true });
  });

  it("without negotiation git sends the whole shallow history, and the proxy refuses its probe", async () => {
    const repo = makeRepo();
    const dir = await sandboxClone();
    moveBranch(repo, "trunk", "b.txt");
    git(dir, "checkout", "--quiet", "-b", "fx/p-1");
    commit(dir, "change.txt");

    const got = await push(dir, "fx/p-1", ["-c", "push.negotiate=false"]);
    expect(got.status).not.toBe(0);
    expect(got.posts).toEqual([expect.objectContaining({ bytes: 4, body: "0000", reason: "receive_pack_no_ref_updates" })]);
    // What that push would have carried: the first commit's file is in it, although the server has it already.
    expect(Number(git(dir, "rev-list", "--objects", "--disk-usage", "HEAD"))).toBeGreaterThan(FIRST_COMMIT_BYTES);
  });

  it("the checkout the runner makes sends only the change: first push, then a later push after the base moved again", async () => {
    const repo = makeRepo();
    const dir = await sandboxClone();
    const cloned = git(dir, "rev-parse", "HEAD");
    moveBranch(repo, "trunk", "b.txt");
    git(dir, "checkout", "--quiet", "-b", "fx/p-1");
    const head = commit(dir, "change.txt");

    expectSentOnlyTheChange(await push(dir, "fx/p-1"));
    expect(onServer(repo.bare, "fx/p-1")).toBe(head);
    // The work stays on the commit it was based on; the negotiation fetched nothing into the checkout.
    expect(git(dir, "rev-parse", "HEAD~1")).toBe(cloned);
    expect(git(dir, "rev-parse", "origin/trunk")).toBe(cloned);

    moveBranch(repo, "trunk", "c.txt");
    const next = commit(dir, "more.txt");
    expectSentOnlyTheChange(await push(dir, "fx/p-1"));
    expect(onServer(repo.bare, "fx/p-1")).toBe(next);
  });

  // Passed before the setting too: the branch's own head is advertised and in the checkout. Kept so negotiation does not change it.
  it("a fix round: a fresh clone, the pull request's branch fetched at depth 1, after the base moved", async () => {
    const repo = makeRepo();
    git(repo.author, "checkout", "--quiet", "-b", "fx/p-2");
    moveBranch(repo, "fx/p-2", "round-one.txt");
    const dir = await sandboxClone();
    await fetchInSandbox(dir, "--depth", "1", "origin", "+refs/heads/fx/p-2:refs/remotes/origin/fx/p-2");
    git(dir, "checkout", "--quiet", "-B", "fx/p-2", "origin/fx/p-2");
    moveBranch(repo, "trunk", "b.txt");
    const head = commit(dir, "fix.txt");

    expectSentOnlyTheChange(await push(dir, "fx/p-2"));
    expect(onServer(repo.bare, "fx/p-2")).toBe(head);
  });

  it("a stacked piece whose parent branch moved, even when the parent was rewritten", async () => {
    const repo = makeRepo();
    git(repo.author, "checkout", "--quiet", "-b", "fx/parent");
    moveBranch(repo, "fx/parent", "parent.txt");
    const dir = await sandboxClone();
    await fetchInSandbox(dir, "origin", "+refs/heads/fx/parent:refs/remotes/origin/fx/parent");
    git(dir, "checkout", "--quiet", "-b", "fx/p-3", "origin/fx/parent");
    const head = commit(dir, "child.txt");
    // The parent is force-moved: the commit the piece is built on is no longer on any branch, though the server still holds it.
    git(repo.author, "checkout", "--quiet", "fx/parent");
    git(repo.author, "commit", "--quiet", "--amend", "-m", "rewritten");
    git(repo.author, "push", "--quiet", "--force", repo.bare, "fx/parent");
    moveBranch(repo, "trunk", "b.txt");

    expectSentOnlyTheChange(await push(dir, "fx/p-3"));
    expect(onServer(repo.bare, "fx/p-3")).toBe(head);
  });

  // Not fixed here: a change that is itself over git's 1 MiB post buffer still starts with the probe, moved base or not.
  it("a change over 1 MiB is still refused at the probe, although it is under the platform's cap", async () => {
    makeRepo();
    const dir = await sandboxClone();
    git(dir, "checkout", "--quiet", "-b", "fx/p-5");
    commit(dir, "large.bin", randomBytes(1_500_000));

    const got = await push(dir, "fx/p-5");
    expect(got.status).not.toBe(0);
    expect(got.posts).toEqual([expect.objectContaining({ bytes: 4, body: "0000", reason: "receive_pack_no_ref_updates" })]);
  });
});

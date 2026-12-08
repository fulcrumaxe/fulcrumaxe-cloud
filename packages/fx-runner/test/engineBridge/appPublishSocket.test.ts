import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCloudPost } from "../../src/engineBridge/commands.js";
import { APP_PATH_SHAPE, serveDecideSocket, type DecideSocket, type DecideSocketDeps } from "../../src/engineBridge/decideSocket.js";
import { generateRunnerKey } from "../../src/keys.js";
import { cloudRefusal, startFakeCommands, type FakeCommands } from "../helpers/strictEngineCommands.js";

/**
 * FE-07a: the engine's `app_publish` op on the decide socket. Same socket, same checks (0600 socket in a 0700 directory of this user's, refused in a link or an open directory),
 * the shape checked here and nothing sent to the cloud on a bad one, the request forwarded in the runner's own signed request, the reply (with `pending_url`) returned, and no
 * install, approve or marketplace route ever called.
 */
const uid = process.getuid?.();
const PATH = "/api/runner/app-publish";
const REPO = "0c9d5a5e-1f2b-4c3d-8e4f-5a6b7c8d9e0f";
const SHA = "a".repeat(40);
const BODY = { repo_id: REPO, commit_sha: SHA, app_path: "apps/demo", submit_to_marketplace: false };
const REPLY = {
  status: "pending",
  app_id: "11111111-2222-4333-8444-555555555555",
  version_id: "66666666-7777-4888-8999-000000000000",
  version_hash: "d".repeat(64),
  created: true,
  marketplace_submitted: false,
  pending_url: "https://app.example.test/#/custom-apps?app=11111111-2222-4333-8444-555555555555&version=66666666-7777-4888-8999-000000000000",
};

let runtime: string;
let cloud: FakeCommands;
let logs: string[];
let socket: DecideSocket | undefined;
let socketPath: string;
let posted: string[];

beforeEach(async () => {
  runtime = mkdtempSync(path.join(tmpdir(), "fx-fe07a-rt-"));
  chmodSync(runtime, 0o700);
  socketPath = path.join(runtime, "fx-runner", "engine-bridge.sock");
  cloud = await startFakeCommands();
  cloud.publishAnswer = { status: 200, body: REPLY };
  logs = [];
  posted = [];
  socket = undefined;
});
afterEach(async () => {
  await socket?.close();
  await cloud.close();
  rmSync(runtime, { recursive: true, force: true });
});

async function start(wrap: (post: DecideSocketDeps["post"]) => DecideSocketDeps["post"] = (p) => p): Promise<DecideSocket> {
  const key = generateRunnerKey();
  cloud.trust(key.publicJwk);
  const post = createCloudPost({ origin: cloud.origin, key, now: () => new Date(), fetchFn: fetch });
  socket = await serveDecideSocket({ socketPath, uid, post: wrap(async (p, b) => { posted.push(p); return post(p, b); }), pairedRepos: () => [], operateEnabled: () => undefined, log: (l) => logs.push(l) });
  return socket;
}

function call(method: string, url: string, body?: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path: url, headers: body === undefined ? {} : { "content-type": "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const publish = (body: unknown = BODY) => call("POST", PATH, JSON.stringify(body));
/** The one thing a publish may reach on the cloud. */
const onlyPublishWasCalled = (): boolean => posted.length === 1 && posted[0] === PATH && cloud.signedPaths.length === 1 && cloud.signedPaths[0] === PATH;

describe("the socket carries app_publish under the same checks as decide", () => {
  it("is mode 0600 in a 0700 directory, and answers the publish route", async () => {
    await start();
    expect(lstatSync(socketPath).isSocket()).toBe(true);
    expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
    expect(lstatSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
    expect((await publish()).status).toBe(200);
  });

  it("is refused in a directory open to others, in a link, and where something that is not a socket is", async () => {
    mkdirSync(path.dirname(socketPath), { mode: 0o755 });
    chmodSync(path.dirname(socketPath), 0o755);
    await expect(start()).rejects.toThrow("open to other users");
    rmSync(path.dirname(socketPath), { recursive: true });
    const real = mkdtempSync(path.join(tmpdir(), "fx-fe07a-real-"));
    chmodSync(real, 0o700);
    symlinkSync(real, path.dirname(socketPath));
    await expect(start()).rejects.toThrow("not a plain directory");
    rmSync(real, { recursive: true });
    rmSync(path.dirname(socketPath), { force: true });
    mkdirSync(path.dirname(socketPath), { mode: 0o700 });
    writeFileSync(socketPath, "keep me", { mode: 0o600 });
    await expect(start()).rejects.toThrow("not a socket");
    expect(lstatSync(socketPath).isFile()).toBe(true);
  });
});

describe("POST /api/runner/app-publish on the socket", () => {
  it("forwards the request in a signed request and returns the cloud's answer with pending_url", async () => {
    await start();
    const answer = await publish();
    expect(answer).toEqual({ status: 200, body: REPLY });
    expect(cloud.publishes).toEqual([BODY]);
    expect(onlyPublishWasCalled()).toBe(true);
  });

  it("passes submit_to_marketplace through unchanged and reports the cloud's marketplace_submitted as it is", async () => {
    await start();
    expect((await publish({ ...BODY, submit_to_marketplace: true })).body).toMatchObject({ marketplace_submitted: false });
    expect(cloud.publishes[0]).toMatchObject({ submit_to_marketplace: true });
    const { submit_to_marketplace: _drop, ...without } = BODY;
    await publish(without);
    expect(cloud.publishes[1]).toEqual(without);
  });

  it("refuses a bad shape and sends nothing to the cloud", async () => {
    await start();
    const bad: unknown[] = [
      { ...BODY, commit_sha: "a".repeat(39) },
      { ...BODY, commit_sha: "A".repeat(40) },
      { ...BODY, commit_sha: "main" },
      { ...BODY, repo_id: "not-a-uuid" },
      { ...BODY, app_path: "../apps/demo" },
      { ...BODY, app_path: "apps/../demo" },
      { ...BODY, app_path: "apps/demo/../../x" },
      { ...BODY, app_path: "apps/.." },
      { ...BODY, app_path: "apps/." },
      { ...BODY, app_path: "/apps/demo" },
      { ...BODY, app_path: "apps/demo/sub" },
      { ...BODY, app_path: "apps//demo" },
      { ...BODY, app_path: "apps\\demo" },
      { ...BODY, app_path: "apps/%2e%2e" },
      { ...BODY, app_path: "other/demo" },
      { ...BODY, app_path: "apps/" },
      { ...BODY, app_path: "apps" },
      { ...BODY, app_path: "" },
      { ...BODY, extra: 1 },
      { ...BODY, submit_to_marketplace: "yes" },
      { repo_id: REPO },
      [],
      "x",
    ];
    for (const b of bad) expect(await publish(b), JSON.stringify(b)).toEqual({ status: 400, body: { error: "invalid_request" } });
    expect(await call("POST", PATH, "{not json")).toEqual({ status: 400, body: { error: "invalid_request" } });
    expect(cloud.publishes).toEqual([]);
    expect(cloud.signedPaths).toEqual([]);
  });

  it("accepts apps/<name> and apps/<name>/ with a plain folder name", async () => {
    await start();
    for (const p of ["apps/demo", "apps/demo/", "apps/my-app_2.0"]) expect((await publish({ ...BODY, app_path: p })).status).toBe(200);
    expect(APP_PATH_SHAPE.test("apps/a")).toBe(true);
  });

  it("refuses another method on the route", async () => {
    await start();
    expect(await call("GET", PATH)).toEqual({ status: 405, body: { error: "method_not_allowed" } });
    expect(cloud.signedPaths).toEqual([]);
  });

  it("passes the cloud's refusal as one fixed word, and an unreachable or malformed cloud as 502", async () => {
    await start();
    for (const [status, code] of [[404, "repo_not_connected"], [403, "capability_missing"], [429, "rate_limited"], [409, "app_limit_reached"]] as const) {
      cloud.publishAnswer = cloudRefusal(status, code, "secret text", { detail: "secret text" });
      expect(await publish(), code).toEqual({ status, body: { error: code } });
    }
    // a bare string word is still read
    cloud.publishAnswer = { status: 404, body: { error: "repo_not_connected", detail: "secret text" } };
    expect(await publish()).toEqual({ status: 404, body: { error: "repo_not_connected" } });
    cloud.publishAnswer = cloudRefusal(422, "Not A Word: sk-test-secret", "sk-test-secret");
    expect(await publish()).toEqual({ status: 422, body: { error: "cloud_error" } });
    cloud.publishAnswer = { status: 422, body: { error: { message: "no code here" } } };
    expect(await publish()).toEqual({ status: 422, body: { error: "cloud_error" } });
    cloud.publishAnswer = { status: 422, body: { error: "Not A Word: sk-test-secret" } };
    expect(await publish()).toEqual({ status: 422, body: { error: "cloud_error" } });
    cloud.publishAnswer = { status: 200, body: { ...REPLY, pending_url: undefined } };
    expect(await publish()).toEqual({ status: 502, body: { error: "cloud_error" } });
    cloud.publishAnswer = { status: 200, body: REPLY };
    cloud.faults.push("drop");
    expect(await publish()).toEqual({ status: 502, body: { error: "cloud_unreachable" } });
    expect(logs.join("\n")).not.toContain("secret");
  });
});

describe("the runner never installs, approves or submits", () => {
  it("reaches the cloud on the publish route alone, however many times it is asked", async () => {
    await start();
    await publish();
    await publish({ ...BODY, submit_to_marketplace: true });
    expect(cloud.signedPaths).toEqual([PATH, PATH]);
  });

  it("mutation: a forwarder that also called an install route would be caught by the same check", async () => {
    await start((post) => async (p, body) => {
      const reply = await post(p, body);
      await post("/api/runner/app-install", { app_id: REPLY.app_id });
      return reply;
    });
    await publish();
    expect(onlyPublishWasCalled()).toBe(false);
    expect(posted).toContain("/api/runner/app-install");
  });

  it("the source posts to the publish and decide paths and no others", () => {
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../src/engineBridge/decideSocket.ts"), "utf8");
    const posts = [...src.matchAll(/deps\.post\(([^,)]+)/g)].map((m) => m[1]);
    expect(posts.sort()).toEqual(["APP_PUBLISH_PATH", "DECIDE_PATH"]);
  });
});

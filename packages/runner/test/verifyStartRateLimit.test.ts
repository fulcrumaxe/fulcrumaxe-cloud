import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEPLOY_VERIFIER_ROLE } from "@fulcrumaxe/runner-protocol";
import { createVercelSandboxPort } from "../src/vercelSandboxPort.js";
import { agentWasNotSent, type StartDetachedOptions } from "../src/sandboxPort.js";
import { buildSandboxEnv } from "../src/sandboxEnv.js";
import { VERIFY_HEADER_NAMES, buildVerifyFirewallPolicy } from "../src/firewallPolicy.js";
import { SANDBOX_VERIFY_METHOD } from "../src/agentConfig.js";
import { CLAUDE_CLI_VERSION } from "../src/sandboxRuntime.js";
import type { SandboxVerifySpec } from "../src/sandboxVerify.js";

/**
 * D#6: a browser check whose start the provider refused for its rate limit is tried again only where the tester provably did not begin. The SDK sends a command's
 * POST again by itself, so this is the real port and the real SDK against a local server: a stand-in for our own port would not show those attempts.
 */
const NAME = "rn-8-deploy-verifier-run-1";
type Answer = 429 | 500 | 400 | "drop";

let server: Server;
let origin = "";
/** What the next attempts of one command are answered; an empty list answers 200. */
let pinAnswers: Answer[] = [];
let startAnswers: Answer[] = [];
let startAttempts = 0;
const unknown: string[] = [];

const session = { id: "sess_1", memory: 4096, vcpus: 2, region: "iad1", timeout: 3_600_000, status: "running", requestedAt: 1, createdAt: 1, cwd: "/vercel/sandbox", updatedAt: 2 };
const sandbox = { name: NAME, persistent: false, status: "running", createdAt: 1, updatedAt: 1, currentSessionId: "sess_1" };
const command = (id: string, exitCode: number | null) => ({ id, name: "sh", args: [], cwd: "/vercel/sandbox", sessionId: "sess_1", exitCode, startedAt: 1 });

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://local").pathname.replace(/^\/api(?=\/v2\/)/, "");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && path === "/v2/sandboxes/sessions/sess_1/cmd") {
        const args = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { args: string[] }).args;
        const start = args.includes("fx-agent");
        if (start) startAttempts += 1;
        const answer = (start ? startAnswers : pinAnswers).shift();
        if (answer === "drop") return void req.socket.destroy();
        if (answer !== undefined) return json(answer, { error: { code: "refused", message: "no" } });
        return json(200, { command: command(start ? "cmd_agent" : "cmd_pin", null) });
      }
      if (path === "/v2/sandboxes/sessions/sess_1/cmd/cmd_pin/logs") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        return void res.end(`${JSON.stringify({ stream: "stdout", data: `${CLAUDE_CLI_VERSION}\n` })}\n`);
      }
      if (path.startsWith("/v2/sandboxes/sessions/sess_1/cmd/")) return json(200, { command: command(path.split("/")[6]!, 0) });
      if (req.method === "GET" && path === `/v2/sandboxes/${NAME}`) return json(200, { sandbox, session, routes: [] });
      if (path.endsWith("/network-policy")) return json(200, { session });
      if (path.endsWith("/fs/write")) return json(200, {});
      unknown.push(`${req.method} ${path}`);
      return json(404, { error: { code: "not_found", message: "no" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The SDK builds https://vercel.com/api URLs; this fetch sends them to the local server over a real socket. */
const toLocal: typeof globalThis.fetch = (input, init) => {
  const target = new URL(input instanceof Request ? input.url : input);
  return fetch(`${origin}${target.pathname}${target.search}`, init);
};

const VERIFY: SandboxVerifySpec = { method: SANDBOX_VERIFY_METHOD,baseUrl: "https://staging.example.test" };
const POLICY = buildVerifyFirewallPolicy(`sk-ant-oat01-${"a".repeat(40)}`, {
  product: "team",
  target: { baseUrl: VERIFY.baseUrl, deployKind: "staging", ownHosts: new Set(["staging.example.test"]) },
  routes: [{ method: "GET", path: "/", open: true }],
  sessionToken: `${Buffer.from(JSON.stringify({ alg: "HS256", kid: VERIFY_HEADER_NAMES.tokenKid })).toString("base64url")}.cGxhbnRlZA.c2ln`,
});

/** Starts a tester and answers with what the launch failed with. */
async function failedStart(answers: { pin?: Answer[]; start?: Answer[] }): Promise<{ status?: number; notSent: boolean }> {
  pinAnswers = [...(answers.pin ?? [])];
  startAnswers = [...(answers.start ?? [])];
  startAttempts = 0;
  unknown.length = 0;
  const port = createVercelSandboxPort({ teamId: "team_9", projectId: "prj_9", getToken: async () => "tok", fetch: toLocal });
  const opts: StartDetachedOptions = {
    runId: "run-1", role: DEPLOY_VERIFIER_ROLE, roleCard: "card", prompt: "check", model: "sonnet-5", capUsd: 5,
    networkPolicy: POLICY, env: buildSandboxEnv(DEPLOY_VERIFIER_ROLE), verify: VERIFY, onEvent: () => {},
  };
  const started = port.startDetached({ runId: "run-1", sandboxName: NAME }, opts);
  started.hookFired.catch(() => undefined);
  const error = await (started.launched as Promise<void>).then(() => undefined, (e: unknown) => e as { status?: number });
  expect(unknown).toEqual([]);
  expect(error).toBeDefined();
  return { status: error!.status, notSent: agentWasNotSent(error) };
}

describe("a tester's start refused for the rate limit, through the real SDK", () => {
  it("429 on every attempt of the start call: not sent", async () => {
    expect(await failedStart({ start: [429, 429, 429] })).toEqual({ status: 429, notSent: true });
    expect(startAttempts).toBe(3);
  });

  it.each([
    ["a 500", 500 as const],
    ["a lost connection", "drop" as const],
  ])("%s before the 429s: it may have started", async (_name, first) => {
    expect(await failedStart({ start: [first, 429, 429] })).toEqual({ status: 429, notSent: false });
    expect(startAttempts).toBe(3);
  });

  it("429 on a step before the start: the start was never sent", async () => {
    expect(await failedStart({ pin: [429, 429, 429] })).toEqual({ status: 429, notSent: true });
    expect(startAttempts).toBe(0);
  });

  it("another refusal of the start call is not marked", async () => {
    expect(await failedStart({ start: [400] })).toEqual({ status: 400, notSent: false });
  });
});

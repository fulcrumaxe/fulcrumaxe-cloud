import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEPLOY_VERIFIER_PLAYWRIGHT_BROWSER_TOOLS, DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS, DEPLOY_VERIFIER_ROLE, hasHighConfidenceSecret } from "@fulcrumaxe/runner-protocol";
import {
  VERIFIER_WORKDIR,
  FX_AGENT_MCP_PATH,
  FX_AGENT_SETTINGS_PATH,
  SANDBOX_VERIFY_METHOD,
  SANDBOX_VERIFY_TOOLS,
  UnknownRoleError,
  agentSettingsFor,
  cliToolSetFor,
  toolsForRole,
} from "../src/agentConfig.js";
import {
  FX_VERIFY_JOB_DIR,
  FX_VERIFY_SERVER_PATH,
  FX_VERIFY_STATE_PATH,
  VERIFY_SESSION_HINT_COOKIE,
  sandboxVerifyOrigin,
  type SandboxVerifySpec,
} from "../src/sandboxVerify.js";
import { FX_VERIFY_SERVER_SCRIPT } from "../src/verifyServerScript.js";
import { PROMPT_WRAPPER, createVercelSandboxPort, type SdkCommand, type SdkSandbox, type VercelSandboxSdk } from "../src/vercelSandboxPort.js";
import { createFakeSandbox } from "../src/fakeSandbox.js";
import { SliceAttachError, type ReadSliceOptions, type SandboxHandle, type StartDetachedOptions } from "../src/sandboxPort.js";
import { buildSandboxEnv, isForbiddenSandboxEnvName } from "../src/sandboxEnv.js";
import { VERIFY_HEADER_NAMES, buildVerifyFirewallPolicy } from "../src/firewallPolicy.js";
import { networkPolicy } from "../src/networkPolicy.js";
import { retentionPolicyFor } from "../src/sandboxNaming.js";
import { keyedPolicy } from "./helpers/keyedPolicy.js";
import { createStubRuntime } from "./helpers/stubRuntime.js";

/** D#6 P4a: the deploy verifier in a sandbox. Refused unless the method is passed; with it, browser tools only and launch files that hold no secret. */
const NAME = "rn-8-deploy-verifier-run-1";
const VERIFY: SandboxVerifySpec = { method: SANDBOX_VERIFY_METHOD, baseUrl: "https://staging.example.test" };
// What a verifier launches with: the model rule and the app rule, from their own builder. The values are stand-ins.
const VERIFY_POLICY = buildVerifyFirewallPolicy(`sk-ant-oat01-${"a".repeat(40)}`, {
  product: "team",
  target: { baseUrl: VERIFY.baseUrl, deployKind: "staging", ownHosts: new Set(["staging.example.test"]) },
  routes: [{ method: "GET", path: "/", open: true }],
  sessionToken: `${Buffer.from(JSON.stringify({ alg: "HS256", kid: VERIFY_HEADER_NAMES.tokenKid })).toString("base64url")}.cGxhbnRlZA.c2ln`,
});
const BUILT_IN = ["Bash", "Read", "Glob", "Grep", "LS", "Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent"];

type Written = { path: string; content: string; mode?: number };
function recordingSdk() {
  const written: Written[] = [];
  const commands: Array<{ args?: string[]; env?: Record<string, string> }> = [];
  const sandbox: SdkSandbox = {
    name: NAME,
    status: "running",
    currentSession: () => ({ sessionId: "sess-1" }),
    async runCommand(params): Promise<SdkCommand> {
      commands.push({ args: params.args, env: params.env });
      return {
        async *logs() {
          if (params.args?.[2] === "fx-pin") yield { stream: "stdout", data: `${(await import("../src/sandboxRuntime.js")).CLAUDE_CLI_VERSION}\n` };
        },
        wait: async () => ({ exitCode: 0 }),
        kill: async () => undefined,
      };
    },
    writeFiles: async (files) => void written.push(...files),
    updateNetworkPolicy: async () => undefined,
    extendTimeout: async () => undefined,
    stop: async () => undefined,
    delete: async () => undefined,
    listSessions: async () => ({ sessions: [], pagination: { next: null } }),
  };
  const sdk: VercelSandboxSdk = { create: async () => sandbox, get: async () => sandbox };
  return { sdk, written, commands };
}

function startOpts(overrides: Partial<StartDetachedOptions> = {}): StartDetachedOptions {
  return {
    runId: "run-1",
    role: DEPLOY_VERIFIER_ROLE,
    roleCard: "card",
    prompt: "check the journeys",
    model: "sonnet-5",
    capUsd: 5,
    networkPolicy: VERIFY_POLICY,
    env: buildSandboxEnv(DEPLOY_VERIFIER_ROLE),
    onEvent: () => {},
    ...overrides,
  };
}

async function made() {
  const f = recordingSdk();
  const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk: f.sdk, measureRetryDelayMs: 0 });
  const handle = await port.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
  return { ...f, port, handle };
}

describe("refused unless the method is passed", () => {
  it("the tool table and the settings refuse the role without it, and refuse every other role or method with it", () => {
    expect(() => toolsForRole(DEPLOY_VERIFIER_ROLE)).toThrow(UnknownRoleError);
    expect(() => agentSettingsFor(DEPLOY_VERIFIER_ROLE)).toThrow(UnknownRoleError);
    for (const role of ["executor", "code-reviewer", "made-up"]) {
      expect(() => toolsForRole(role, SANDBOX_VERIFY_METHOD)).toThrow(UnknownRoleError);
      expect(() => agentSettingsFor(role, [], SANDBOX_VERIFY_METHOD)).toThrow(UnknownRoleError);
      expect(() => cliToolSetFor(role, SANDBOX_VERIFY_METHOD)).toThrow(UnknownRoleError);
    }
    expect(() => toolsForRole(DEPLOY_VERIFIER_ROLE, "playwright_runner" as never)).toThrow(UnknownRoleError);
  });

  it("the real port writes nothing and runs nothing for the role without it", async () => {
    const f = await made();
    expect(() => f.port.startDetached(f.handle, startOpts())).toThrow(UnknownRoleError);
    expect(() => f.port.resume(f.handle, "sess-1", "go", startOpts())).toThrow(UnknownRoleError);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.written).toEqual([]);
    expect(f.commands).toEqual([]);
  });

  it("the fake port refuses what the real one refuses", async () => {
    const fake = createFakeSandbox(createStubRuntime()).port;
    const handle = await fake.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000 });
    expect(() => fake.startDetached(handle as SandboxHandle, startOpts())).toThrow(UnknownRoleError);
    expect(() => fake.startDetached(handle as SandboxHandle, startOpts({ verify: VERIFY, clone: { owner: "o", name: "n" } }))).toThrow(/no clone/);
    expect(() => fake.resume(handle as SandboxHandle, "sess-1", "go", startOpts({ verify: VERIFY }))).toThrow(/no clone/);
    expect(() => fake.startDetached(handle as SandboxHandle, startOpts({ verify: VERIFY }))).not.toThrow();
  });

  it("with it, a clone, a dependency install, a spill and a resume are refused before anything is written", async () => {
    const f = await made();
    const extras: Partial<StartDetachedOptions>[] = [{ clone: { owner: "o", name: "n" } }, { installPolicy: async () => [] }, { spill: {} as never }];
    for (const extra of extras) expect(() => f.port.startDetached(f.handle, startOpts({ verify: VERIFY, ...extra }))).toThrow(/no clone/);
    expect(() => f.port.resume(f.handle, "sess-1", "go", startOpts({ verify: VERIFY }))).toThrow(/no clone/);
    expect(f.written).toEqual([]);
  });

  it("a launch with no rules is refused by both ports; a re-attach, which carries none, gets past the check", async () => {
    const f = await made();
    const fake = createFakeSandbox(createStubRuntime()).port;
    const handle = (await fake.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000 })) as SandboxHandle;
    const none = startOpts({ verify: VERIFY, networkPolicy: [] });
    expect(() => f.port.startDetached(f.handle, none)).toThrow(/exactly one model rule and one app rule/);
    expect(() => fake.startDetached(handle, none)).toThrow(/exactly one model rule and one app rule/);
    expect(f.written).toEqual([]);
    // The stand-in SDK has no command to find, so the re-attach fails after the check, as a failed attach.
    const slice = { ...none, cmdId: "cmd-1", sessionId: "sess-1", cursor: { byteOffset: 0, nextSeq: 0, readFailures: 0 }, untilMs: Date.now() + 1000, commit: async () => true };
    await expect(f.port.readSlice!(f.handle, slice as unknown as ReadSliceOptions)).rejects.toThrow(SliceAttachError);
  });

  it("a GitHub rule or a package registry rule is refused by both ports before anything is written", async () => {
    const connection = { provider: "ai_gateway" as const };
    const github = keyedPolicy(networkPolicy("code-reviewer", "team", { ...connection, githubForwardHost: "gh-proxy.fulcrumaxe.app" }));
    const registry = keyedPolicy(networkPolicy("code-reviewer", "team", connection, "install"));
    const f = await made();
    const fake = createFakeSandbox(createStubRuntime()).port;
    const handle = (await fake.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000 })) as SandboxHandle;
    for (const policy of [github, registry]) {
      const opts = startOpts({ verify: VERIFY, networkPolicy: policy });
      expect(() => f.port.startDetached(f.handle, opts)).toThrow(/no GitHub or package registry/);
      expect(() => fake.startDetached(handle, opts)).toThrow(/no GitHub or package registry/);
    }
    expect(f.written).toEqual([]);
    expect(f.commands).toEqual([]);
  });

  it("takes a bare https origin only, so no address can carry a value or name another scheme", () => {
    expect(sandboxVerifyOrigin({ ...VERIFY, baseUrl: "https://staging.example.test/" }).origin).toBe("https://staging.example.test");
    for (const baseUrl of ["http://staging.example.test", "https://u:p@staging.example.test", "https://staging.example.test/?t=abc", "https://staging.example.test/a", "https://staging.example.test#x", "file:///etc", "nope"]) {
      expect(() => sandboxVerifyOrigin({ ...VERIFY, baseUrl }), baseUrl).toThrow(/bare https origin/);
    }
    expect(() => sandboxVerifyOrigin({ ...VERIFY, method: "chrome_runner" as never })).toThrow(/bare https origin/);
  });
});

describe("a verifier's launch", () => {
  async function launched(over: Partial<StartDetachedOptions> = {}) {
    const f = await made();
    const run = f.port.startDetached(f.handle, startOpts({ verify: VERIFY, ...over }));
    run.hookFired.catch(() => undefined);
    await run.launched;
    const file = (p: string): Written => f.written.find((w) => w.path === p)!;
    const agent = f.commands.find((c) => c.args?.[1] === PROMPT_WRAPPER)!;
    return { ...f, file, agent };
  }

  it("makes the directory the verify stage names before the agent command starts there: with no clone nothing else does", async () => {
    const f = await launched({ workdir: VERIFIER_WORKDIR });
    expect(f.file(`${VERIFIER_WORKDIR}/.keep`)).toEqual({ path: `${VERIFIER_WORKDIR}/.keep`, content: "", mode: 0o444 });
  });

  it.each([
    ["cliPinCheck", "fx-pin"],
    ["runCommand", "fx-agent"],
  ])("a refused command says which step it was (%s) and the provider's code, never its words", async (operation, name) => {
    const f = await made();
    const box = await f.sdk.create({} as never);
    const real = box.runCommand.bind(box);
    box.runCommand = async (params) => {
      if (params.args?.[2] === name) throw Object.assign(new Error("secret words"), { response: { status: 400 }, json: { error: { code: "bad_request", message: "secret words" } } });
      return real(params);
    };
    const run = f.port.startDetached(f.handle, startOpts({ verify: VERIFY }));
    run.hookFired.catch(() => undefined);
    const err = await run.launched!.then(() => undefined, (e: unknown) => e);
    expect(err).toMatchObject({ name: "SandboxPortError", operation, status: 400, code: "bad_request" });
    expect((err as Error).message).not.toContain("secret");
  });

  it("holds exactly the browser tools: the allow list, the denied built-ins, an empty built-in set and one MCP server", async () => {
    const f = await launched();
    expect([...SANDBOX_VERIFY_TOOLS]).toEqual([...DEPLOY_VERIFIER_PLAYWRIGHT_BROWSER_TOOLS, ...DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS]);
    const { permissions } = JSON.parse(f.file(FX_AGENT_SETTINGS_PATH).content) as { permissions: { allow: string[]; deny: string[]; defaultMode: string; blockReadsOutsideWorkingDirectories: boolean } };
    expect(permissions.allow).toEqual([...SANDBOX_VERIFY_TOOLS]);
    expect(permissions.allow.every((t) => t.startsWith("mcp__fxverify__"))).toBe(true);
    expect(permissions.deny).toEqual(expect.arrayContaining(BUILT_IN));
    expect(permissions.defaultMode).toBe("dontAsk");
    expect(permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    const argv = f.agent.args!;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv).toContain("--strict-mcp-config");
    const servers = (JSON.parse(f.file(FX_AGENT_MCP_PATH).content) as { mcpServers: Record<string, { command: string; args: string[] }> }).mcpServers;
    expect(Object.keys(servers)).toEqual(["fxverify"]);
    expect(servers.fxverify).toEqual({ type: "stdio", command: "/opt/fx/bin/node", args: [FX_VERIFY_SERVER_PATH, "--base-url", "https://staging.example.test", "--job-dir", FX_VERIFY_JOB_DIR, "--storage-state", FX_VERIFY_STATE_PATH] });
  });

  it("writes the server read-only, a state with only the sign-in flag, and no credential-shaped value anywhere", async () => {
    const f = await launched();
    expect(f.file(FX_VERIFY_SERVER_PATH)).toMatchObject({ content: FX_VERIFY_SERVER_SCRIPT, mode: 0o444 });
    expect(f.file(FX_VERIFY_STATE_PATH).mode).toBe(0o400);
    const state = JSON.parse(f.file(FX_VERIFY_STATE_PATH).content) as { cookies: Array<{ name: string; value: string; domain: string }>; origins: unknown[] };
    expect(state.cookies.map((c) => [c.name, c.value, c.domain])).toEqual([[VERIFY_SESSION_HINT_COOKIE, "1", "staging.example.test"]]);
    expect(state.origins).toEqual([]);
    expect(f.written.some((w) => w.path === `${FX_VERIFY_JOB_DIR}/.keep`)).toBe(true);
    // The script holds the redaction patterns themselves, so it is checked for values by the fx-runner bundle test instead.
    for (const w of f.written.filter((x) => x.path !== FX_VERIFY_SERVER_PATH)) expect(hasHighConfidenceSecret(w.content), w.path).toBe(false);
    expect(hasHighConfidenceSecret(JSON.stringify(f.agent.args))).toBe(false);
    expect(Object.keys(f.agent.env!).filter((name) => isForbiddenSandboxEnvName(name))).toEqual([]);
    expect(f.agent.env).toEqual(buildSandboxEnv(DEPLOY_VERIFIER_ROLE));
  });

  it("the sign-in flag is the cookie the app's page script looks for", () => {
    const source = readFileSync(new URL("../../../apps/web/app/api/auth/_lib/sessionCookie.ts", import.meta.url), "utf8");
    expect(source).toContain(`SESSION_HINT_COOKIE_NAME = "${VERIFY_SESSION_HINT_COOKIE}"`);
  });
});

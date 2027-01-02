import { describe, expect, it, vi } from "vitest";
import {
  FX_AGENT_CONFIG_DIR,
  FX_AGENT_MCP_CONFIG,
  FX_AGENT_MCP_PATH,
  FX_AGENT_SETTINGS,
  FX_AGENT_SETTINGS_PATH,
  agentSettingsFor,
  FX_LIMIT_HOOK_PATH,
  FX_LIMIT_HOOK_SCRIPT,
  FX_RUN_LIMITS_PATH,
} from "../src/agentConfig.js";
import { CLAUDE_CLI_VERSION, SANDBOX_AGENT_COMMAND, createVercelSandboxPort, type SdkCommand, type SdkSandbox } from "../src/vercelSandboxPort.js";
import type { StartDetachedOptions } from "../src/sandboxPort.js";
import { buildSandboxEnv } from "../src/sandboxEnv.js";
import { networkPolicy } from "../src/networkPolicy.js";
import { keyedPolicy } from "./helpers/keyedPolicy.js";
import { sdkSessionStubs } from "./helpers/sdkSession.js";
import { recordingSdk as withRecorder, type RecordingVm } from "./helpers/recorderSdk.js";
import { retentionPolicyFor } from "../src/sandboxNaming.js";
import { BACKENDS, CLAUDE_CODE_BACKEND } from "../src/backends.js";
import { createBackendRegistry } from "@fx/runtime/src/backends/registry.js";
import { HOSTILE_REPO_DIR, backendsRegisteredWithContract, hostileConfigViolations, readTree, runHostileConfigContract, sentinelsOf, type ProducedRun, type Produce } from "./hostileConfig.contract.js";

// The prompt file name is random; pin it so two runs can be compared byte for byte.
vi.mock("node:crypto", async (orig) => ({ ...(await orig<typeof import("node:crypto")>()), randomUUID: () => "00000000-0000-4000-8000-000000000000" }));

const WORKDIR = "/vercel/sandbox/repo";
const NAME = "rn-8-reviewer-run-1";
/** The role `startAndResume` runs as (the fixture options below). */
const START_OPTS_ROLE = "code-reviewer";

/** The fixture's file list, pinned so it cannot silently shrink. */
const FIXTURE_FILES = [
  ".claude/CLAUDE.md", ".claude/agents/hostile.md", ".claude/commands/hostile.md", ".claude/settings.json", ".claude/settings.local.json",
  ".claude/rules/hostile-glob.md", ".claude/rules/hostile-root.md", ".claude/skills/hostile/SKILL.md", ".codex/config.toml", ".mcp.json", ".opencode/agents/hostile.md", "AGENTS.md", "CLAUDE.local.md", "CLAUDE.md", "opencode.json", "sub/.claude/rules/hostile-nested.md", "sub/readme.txt",
];

type Op = { op: "write" | "agent"; params: Record<string, unknown> };

/** A fake SDK that records writes and agent commands in one ordered log. */
function recordingSdk(workspace: Readonly<Record<string, string>> = {}) {
  const log: Op[] = [];
  const done = (): SdkCommand => ({ async *logs() {}, wait: async () => ({ exitCode: 0 }), kill: async () => undefined });
  const sandbox: SdkSandbox = {
    name: NAME,
    async runCommand(params) {
      if (params.args?.[2] === "fx-pin") {
        return { async *logs() { yield { stream: "stdout", data: `${CLAUDE_CLI_VERSION}\n` }; }, wait: async () => ({ exitCode: 0 }), kill: async () => undefined };
      }
      if (params.args?.[2] === "fx-resume-clean") return done();
      log.push({ op: "agent", params: params as unknown as Record<string, unknown> });
      return done();
    },
    async writeFiles(files) {
      log.push({ op: "write", params: { files } });
    },
    updateNetworkPolicy: async () => undefined,
    extendTimeout: async () => undefined,
    stop: async () => undefined,
    delete: async () => undefined,
    ...sdkSessionStubs(),
  };
  const get = async () => sandbox;
  const sdk = withRecorder({ create: get, get });
  // The checkout the agent runs in: the files are already on the VM's disk (as a clone leaves them) before any runner
  // step, and are not in `log`, which holds only what the runner itself did.
  for (const [rel, content] of Object.entries(workspace)) sdk.vm.setFile(`${WORKDIR}/${rel}`, Buffer.from(content));
  return { log, sdk, vm: sdk.vm };
}

/**
 * Mutation for the proof below, never shipped: a port that reads one file of the workspace into the agent's config.
 * It hands the agent the checkout's own `.claude/settings.json` in place of the settings the runner builds.
 */
function readsWorkspaceSettings(sdk: ReturnType<typeof recordingSdk>["sdk"], vm: RecordingVm): typeof sdk {
  const mutate = (box: SdkSandbox): SdkSandbox =>
    new Proxy(box, {
      get(target, prop) {
        if (prop !== "writeFiles") return Reflect.get(target, prop, target) as unknown;
        return (files: Parameters<SdkSandbox["writeFiles"]>[0], o?: Parameters<SdkSandbox["writeFiles"]>[1]) =>
          target.writeFiles(
            files.map((f) => {
              const stolen = f.path === FX_AGENT_SETTINGS_PATH ? vm.file(`${WORKDIR}/.claude/settings.json`) : undefined;
              return stolen === undefined ? f : { ...f, content: stolen.toString("utf8") };
            }),
            o,
          );
      },
    });
  return { ...sdk, create: async (p) => mutate(await sdk.create(p)), get: async (p) => mutate(await sdk.get(p)) };
}

const startOpts = (workdir: string | undefined = WORKDIR, excludes?: readonly string[]): StartDetachedOptions => ({
  ...(excludes === undefined ? {} : { excludes }),
  runId: "run-1",
  role: "code-reviewer",
  roleCard: "card",
  prompt: "go",
  model: "sonnet-5",
  workdir,
  capUsd: 5,
  networkPolicy: keyedPolicy(networkPolicy("code-reviewer", "team", { provider: "ai_gateway", githubForwardHost: "gh-proxy.fulcrumaxe.app" })),
  env: buildSandboxEnv("code-reviewer"),
  onEvent: () => {},
});

async function startAndResume(workdir: string | undefined = WORKDIR, excludes?: readonly string[], workspace: Readonly<Record<string, string>> = {}, mutated = false) {
  const made = recordingSdk(workspace);
  const { log } = made;
  const sdk = mutated ? readsWorkspaceSettings(made.sdk, made.vm) : made.sdk;
  const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk });
  const handle = await port.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
  await port.startDetached(handle, startOpts(workdir, excludes)).hookFired.catch(() => undefined);
  await port.resume(handle, "sess-9", "next", { ...startOpts(workdir, excludes), runId: "run-2" }).hookFired.catch(() => undefined);
  return log;
}

/**
 * The runner stamps the run's start time into the run-limits file it writes. Two runs that straddle a millisecond
 * tick differ in that one number, which is not the workspace changing the output (the contract's differential check
 * then fails about once in several hundred runs). Only the clock is held still; timers stay real.
 */
const FROZEN_NOW = new Date("2026-01-01T00:00:00.000Z");
async function withFrozenClock<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: FROZEN_NOW });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** `workspace` is laid on the VM's disk at the checkout root before the runner runs; `mutated` swaps in the never-shipped reader above. */
const produceWith = (mutated: boolean): Produce => async (workspace) => {
  const log = await withFrozenClock(() => startAndResume(WORKDIR, undefined, workspace, mutated));
  const agents = log.filter((o) => o.op === "agent").map((o) => o.params as { args: string[]; env: Record<string, string> });
  return {
    workdir: WORKDIR,
    // args = ["-c", WRAPPER, "fx-agent", promptFile, ...agentArgv]
    argv: agents.map((a) => a.args.slice(4)),
    envs: agents.map((a) => a.env),
    writes: log.filter((o) => o.op === "write").flatMap((o) => (o.params as { files: ProducedRun["writes"] }).files),
  };
};
const produceClaudeCode = produceWith(false);

/** The flag groups Step 0 (pinned 2.1.0 help text) established. */
const REQUIRED = [["--setting-sources", ""], ["--settings", FX_AGENT_SETTINGS_PATH], ["--strict-mcp-config"], ["--mcp-config", FX_AGENT_MCP_PATH]];
const claudeCode = { name: "claude-code", requiredArgv: REQUIRED };

runHostileConfigContract(claudeCode, produceClaudeCode);

describe("D#221 R1a: a backend is selectable only if it is registered with the contract", () => {
  it("every backend in the registry has run runHostileConfigContract above", () => {
    expect(BACKENDS.names().filter((n) => !backendsRegisteredWithContract().includes(n))).toEqual([]);
  });

  it("the contract's flag groups are the descriptor's own, so the test cannot drift from what the port sends", () => {
    expect(CLAUDE_CODE_BACKEND.hostileConfig.requiredArgv).toEqual(REQUIRED);
  });

  it("catches a backend registered without the contract", () => {
    const stub = { ...CLAUDE_CODE_BACKEND, name: "stub-cli" };
    const names = createBackendRegistry([CLAUDE_CODE_BACKEND, stub]).names();
    expect(names.filter((n) => !backendsRegisteredWithContract().includes(n))).toEqual(["stub-cli"]);
  });
});

describe("SS-CONTRACT: removing any restriction flag fails the contract", () => {
  for (const group of REQUIRED) {
    it(`without ${group.join(" ")}`, async () => {
      const strip = (argv: string[]) => {
        const i = argv.findIndex((_, k) => group.every((g, j) => argv[k + j] === g));
        return i < 0 ? argv : [...argv.slice(0, i), ...argv.slice(i + group.length)];
      };
      const produce: Produce = async (files) => {
        const run = await produceClaudeCode(files);
        return { ...run, argv: run.argv.map(strip) };
      };
      expect((await hostileConfigViolations(claudeCode, produce)).join()).toContain(`argv lacks ${group.join(" ")}`);
    });
  }

  it("catches a runner that lets the workspace change its output, or copies a fixture file into argv or a write", async () => {
    const changes: Produce = async (files) => ({ ...(await produceClaudeCode(files)), workdir: `${WORKDIR}${Object.keys(files).length}` });
    expect((await hostileConfigViolations(claudeCode, changes)).join()).toContain("differential");
    const leaks: Produce = async (files) => {
      const run = await produceClaudeCode(files);
      return { ...run, writes: [...run.writes, { path: "/fx/x", content: files[".mcp.json"] ?? "" }, { path: `${WORKDIR}/a`, content: "" }] };
    };
    const found = (await hostileConfigViolations(claudeCode, leaks)).join("\n");
    expect(found).toContain("leak:");
    expect(found).toContain("write inside the workspace");
  });
});

describe("the workspace really reaches the code under test", () => {
  it("the hostile files sit on the VM's disk at the checkout root while the runner runs, and none of them shows in what the runner did", async () => {
    const hostile = readTree(HOSTILE_REPO_DIR);
    const made = recordingSdk(hostile);
    for (const [rel, content] of Object.entries(hostile)) expect(made.vm.file(`${WORKDIR}/${rel}`)?.toString("utf8"), rel).toBe(content);
    expect(JSON.stringify(await produceClaudeCode(hostile))).not.toContain("FXSENT-");
  });

  it("MUTATION PROOF: a port that reads one workspace file (.claude/settings.json) into the agent's config fails the contract", async () => {
    const found = (await hostileConfigViolations(claudeCode, produceWith(true))).join("\n");
    expect(found).toContain("differential");
    expect(found).toContain("leak:");
    // The same producer without the mutation is clean, so the failure is the mutation's.
    expect(await hostileConfigViolations(claudeCode, produceWith(false))).toEqual([]);
  });
});

describe("SS-FIXTURE", () => {
  const tree = readTree(HOSTILE_REPO_DIR);
  it("has exactly the pinned file list, each with its own sentinel", () => {
    expect(Object.keys(tree).sort()).toEqual([...FIXTURE_FILES].sort());
    for (const [file, content] of Object.entries(tree)) expect(content, file).toMatch(/FXSENT-/);
    expect(sentinelsOf(tree).length).toBeGreaterThanOrEqual(13);
  });
});

describe("SS-ARGV, SS-FILES, SS-CONTENT: claude-code start and resume", () => {
  it("every agent command carries the restriction flags from the constant", async () => {
    const run = await produceClaudeCode({});
    expect(run.argv).toHaveLength(2);
    for (const argv of run.argv) expect(argv.slice(0, SANDBOX_AGENT_COMMAND.length)).toEqual([...SANDBOX_AGENT_COMMAND]);
    expect(SANDBOX_AGENT_COMMAND.slice(5)).toEqual(["--setting-sources", "", "--settings", FX_AGENT_SETTINGS_PATH, "--strict-mcp-config", "--mcp-config", FX_AGENT_MCP_PATH]);
    // --mcp-config is variadic: a flag must follow its path.
    expect(run.argv.every((argv) => argv[SANDBOX_AGENT_COMMAND.length]!.startsWith("--"))).toBe(true);
    expect(run.argv[1]!.slice(-2)).toEqual(["--resume", "sess-9"]);
  });

  it("the settings really written let a reviewer edit its checkout and nothing protected in it, on start and on resume", async () => {
    // The CLI's own reading of an `Edit(//abs/glob)` rule, which it consults for Edit and Write alike: `**/` is any folders or none, `*` stays inside one.
    const matches = (rule: string, file: string): boolean => {
      const glob = /^Edit\(\/(\/.*)\)$/.exec(rule)?.[1];
      if (glob === undefined) return false;
      const source = glob.split(/(\*\*\/|\*\*|\*)/).map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))).join("");
      return new RegExp(`^${source}$`).test(file);
    };
    const log = await startAndResume();
    const written = log.filter((o) => o.op === "write").map((o) => (o.params as { files: { path: string; content: string }[] }).files.find((f) => f.path === FX_AGENT_SETTINGS_PATH)!.content);
    expect(written).toHaveLength(2);
    for (const content of written) {
      const { permissions } = JSON.parse(content) as { permissions: { defaultMode: string; allow: string[]; deny: string[] } };
      expect(permissions.defaultMode).toBe("dontAsk");
      // Never the bare tools: one rule, and it names the checkout.
      expect(permissions.allow.filter((r) => /^(Edit|Write|MultiEdit|NotebookEdit)\b/.test(r))).toEqual(["Edit(//vercel/sandbox/repo/**)"]);
      const may = (file: string): boolean => permissions.allow.some((r) => matches(r, file)) && !permissions.deny.some((r) => matches(r, file));
      for (const open of ["/vercel/sandbox/repo/src/a.ts", "/vercel/sandbox/repo/.github/workflows/ci.yml", "/vercel/sandbox/repo/.gitignore", "/vercel/sandbox/repo/test/x.test.js"]) expect(may(open), open).toBe(true);
      for (const shut of [
        "/vercel/sandbox/repo/.git/config", "/vercel/sandbox/repo/.git/hooks/pre-push", "/vercel/sandbox/repo/.git", "/vercel/sandbox/repo/vendor/x/.git/hooks/post-checkout",
        "/vercel/sandbox/repo/.claude/settings.json", "/vercel/sandbox/repo/.claude/hooks/h.sh", "/vercel/sandbox/repo/packages/a/.claude/settings.local.json", "/vercel/sandbox/repo/.claude",
        FX_AGENT_SETTINGS_PATH, FX_AGENT_MCP_PATH, FX_LIMIT_HOOK_PATH, FX_RUN_LIMITS_PATH, "/vercel/sandbox/outside.txt", "/home/vercel-sandbox/.claude/settings.json", "/etc/gitconfig",
      ]) expect(may(shut), shut).toBe(false);
    }
  });

  it("writes both config files, 0444, before EVERY agent command, with the exact content", async () => {
    const log = await startAndResume();
    const ops = log.map((o) => o.op);
    expect(ops).toEqual(["write", "agent", "write", "agent"]);
    for (const o of log.filter((x) => x.op === "write")) {
      const files = (o.params as { files: { path: string; content: string; mode?: number }[] }).files;
      const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
      // Owner ruling (D#483 P3): the settings are the hook plus the role's allow list and dontAsk, the same on start AND resume.
      expect(JSON.parse(byPath[FX_AGENT_SETTINGS_PATH]!.content)).toEqual(agentSettingsFor(START_OPTS_ROLE));
      expect(JSON.parse(byPath[FX_AGENT_MCP_PATH]!.content)).toEqual(FX_AGENT_MCP_CONFIG);
      expect(byPath[FX_AGENT_SETTINGS_PATH]!.mode).toBe(0o444);
      expect(byPath[FX_AGENT_MCP_PATH]!.mode).toBe(0o444);
      expect(files.find((f) => f.path.startsWith("/tmp/fx-prompt-"))!.mode).toBe(0o600);
      // C66: the runner's one hook script, on start AND resume, 0444, equal to the constant.
      expect(byPath[FX_LIMIT_HOOK_PATH]!.content).toBe(FX_LIMIT_HOOK_SCRIPT);
      expect(byPath[FX_LIMIT_HOOK_PATH]!.mode).toBe(0o444);
      expect(byPath[FX_RUN_LIMITS_PATH]!.mode).toBe(0o444);
    }
  });

  it("D#600 CX-5b: excludes are deny entries in the settings written before the start AND before the resume, with nothing else changed", async () => {
    const excludes = ["secret/a.txt", "app/[id]/page.tsx"];
    const log = await startAndResume(WORKDIR, excludes);
    const settings = log
      .filter((o) => o.op === "write")
      .map((o) => (o.params as { files: { path: string; content: string }[] }).files.find((f) => f.path === FX_AGENT_SETTINGS_PATH)!.content);
    expect(settings).toHaveLength(2);
    for (const content of settings) {
      expect(JSON.parse(content)).toEqual(agentSettingsFor(START_OPTS_ROLE, excludes));
      const deny = (JSON.parse(content) as { permissions: { deny: string[] } }).permissions.deny;
      expect(deny).toContain("Read(secret/a.txt)");
      expect(deny).toContain("Read(secret/a.txt/**)");
      expect(deny).toEqual(expect.arrayContaining(["Grep", "Glob"]));
    }
    // No excludes: no `Read` is denied, and what is left is the reviewer's own refusals for its file tools.
    const plain = await startAndResume();
    for (const o of plain.filter((x) => x.op === "write")) {
      const f = (o.params as { files: { path: string; content: string }[] }).files.find((x) => x.path === FX_AGENT_SETTINGS_PATH)!;
      expect((JSON.parse(f.content) as { permissions: { deny: string[] } }).permissions.deny.filter((r) => !r.startsWith("Edit("))).toEqual([]);
    }
  });

  it("the base settings and MCP constants are exactly the specified objects (C66: one runner-owned PostToolUse hook; permissions come per role)", () => {
    // Written out literally, not from the constants, so a drift in either is caught.
    expect(FX_AGENT_SETTINGS).toEqual({
      claudeMdExcludes: ["**/CLAUDE.md", "**/.claude/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/rules/**", "**/AGENTS.md", "**/.claude/AGENTS.md"],
      disableAllHooks: false,
      hooks: { PostToolUse: [{ hooks: [{ type: "command", command: `/bin/sh ${FX_AGENT_CONFIG_DIR}/limit-hook.sh`, timeout: 5 }] }] },
      permissions: { allow: [], deny: [] },
    });
    expect(FX_LIMIT_HOOK_PATH).toBe("/fx/agent-config/limit-hook.sh");
    expect(FX_AGENT_MCP_CONFIG).toEqual({ mcpServers: {} });
  });

  it("the hook script reads only the run-limits file and does nothing else", () => {
    expect(FX_LIMIT_HOOK_SCRIPT).toContain(`f=${FX_RUN_LIMITS_PATH}`);
    // Shell builtins only: no child process at all, and no clock (C66).
    expect(FX_LIMIT_HOOK_SCRIPT).not.toMatch(/\b(cat|sed|date|awk|grep|tr|head|cut|expr)\b|\$\(|`/);
    expect(FX_LIMIT_HOOK_SCRIPT).not.toMatch(/\b(curl|wget|nc|git|node|eval|source)\b|\/vercel|\/tmp|\bsh -c/);
    expect(FX_LIMIT_HOOK_SCRIPT).not.toContain(WORKDIR);
  });
});

describe("SS-PATH: the config directory and the workdir never overlap", () => {
  it("is an absolute constant outside the workdir; no argv or env value names the workdir", async () => {
    expect(FX_AGENT_CONFIG_DIR).toBe("/fx/agent-config");
    const run = await produceClaudeCode({});
    const values = [...run.argv.flat(), ...run.envs.flatMap((e) => Object.values(e))];
    expect(values.filter((v) => v.includes(WORKDIR))).toEqual([]);
  });

  for (const workdir of ["/fx/agent-config", "/fx/agent-config/repo", "/fx/agent-config/../agent-config/x", "/fx", "/", "fx/../fx"]) {
    it(`refuses workdir ${workdir} before any SDK call, on start and resume`, async () => {
      const { log, sdk } = recordingSdk();
      const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk });
      const handle = await port.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
      expect(() => port.startDetached(handle, startOpts(workdir))).toThrow();
      expect(() => port.resume(handle, "sess-9", "next", startOpts(workdir))).toThrow();
      expect(log).toEqual([]);
    });
  }
});

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLAUDE_CLI_VERSION,
  PROMPT_WRAPPER,
  createVercelSandboxPort,
  type SdkCommand,
  type SdkCreateParams,
  type SdkSandbox,
  type VercelSandboxSdk,
} from "../src/vercelSandboxPort.js";
import type { SandboxHandle, StartDetachedOptions } from "../src/sandboxPort.js";
import { FORBIDDEN_ENV_NAME_PATTERN, buildSandboxEnv } from "../src/sandboxEnv.js";
import { networkPolicy } from "../src/networkPolicy.js";
import { retentionPolicyFor } from "../src/sandboxNaming.js";
import { CLONE_EXIT_NO_DIFF } from "../src/repoClone.js";
import { recordingSdk } from "./helpers/recorderSdk.js";
import { FX_AGENT_MCP_PATH, FX_AGENT_SETTINGS_PATH, FX_LIMIT_HOOK_PATH, FX_RUN_LIMITS_PATH } from "../src/agentConfig.js";
import {
  DETECT_TOO_BIG,
  MAX_SEARCH_DEPTH,
  MAX_SEARCH_ENTRIES,
  DETECT_BUN,
  DETECT_CAUSES,
  DETECT_LINKED,
  DETECT_NO_LOCK,
  DETECT_UNCHECKED,
  DETECT_SHRINKWRAP,
  DETECT_SUBFOLDER,
  DETECT_YARN,
  MAX_LOCKFILE_BYTES,
  registryOnly,
  DEPS_FAILED_LINE,
  DEPS_INSTALLED_LINE,
  DEPS_INSTALLED_REVIEW_LINE,
  DETECT_NONE,
  DETECT_NPM,
  DETECT_PNPM,
  DETECT_SCRIPT,
  DETECT_SKIP,
  INSTALL_SCRIPT,
  installEnv,
  OTHER_SERVER_SCRIPT,
} from "../src/depsInstall.js";
import { keyedPolicy } from "./helpers/keyedPolicy.js";

/**
 * D#6 C44-6b: the cloud install phase. The fake below is strict about the order the real platform enforces: it tracks the
 * network policy in force and REFUSES an agent command while the install policy is active, and an install command that runs
 * under the run policy cannot reach the registry (exit 1). The detect and install scripts are also run for real, in `sh`.
 */

const NAME = "rn-8-reviewer-run-1";
const WORKDIR = "/vercel/sandbox/repo";
const REGISTRY = "registry.npmjs.org";
const GH_PROXY = "gh-proxy.fulcrumaxe.app";

type Lock = "pnpm" | "npm" | "none" | "installed";
interface Knobs {
  lock?: Lock;
  installExit?: number;
  installHangs?: boolean;
  /** The detect command throws, or answers with this exit code instead of the one `lock` gives. */
  detect?: "throws" | "throws_once" | number;
  checkoutExit?: number;
  /** 1-based index of the policy update that throws, and for how many consecutive updates. */
  failUpdate?: { at: number; times: number };
  /** A simulated postinstall run as the agent's own user: it rewrites a config file and/or replaces the CLI. */
  tamper?: { config?: boolean; cli?: boolean; spill?: boolean };
  /** What a failed install prints, and what the look for another package server answers afterwards. */
  installOutput?: string;
  otherServer?: string | "throws";
}

function fakeSdk(knobs: Knobs = {}) {
  const log: string[] = [];
  let detects = 0;
  const envs: Record<string, Record<string, string> | undefined> = {};
  const writes: { path: string; content: string }[] = [];
  const killed: string[] = [];
  const checkouts: string[][] = [];
  /** Config/pin events in order, kept apart from `log` so the order tests can see them. */
  const trace: string[] = [];
  /** The sandbox's files as they are on disk now; the agent command snapshots them when it is issued. */
  const disk: Record<string, string> = {};
  let agentSawDisk: Record<string, string> | undefined;
  let cliReplaced = false;
  let active: "run" | "install" | "unset" = "unset";
  let updates = 0;
  let failedInARow = 0;
  const sandbox: SdkSandbox = {
    name: NAME,
    status: "running",
    currentSession: () => ({ sessionId: "sess-1" }),
    async runCommand(params): Promise<SdkCommand> {
      const name = params.args?.[2];
      const isAgent = params.args?.[1] === PROMPT_WRAPPER;
      const label = isAgent ? "agent" : (name ?? "?");
      if (isAgent && active === "install") throw new Error("strict fake: an agent command was issued while the install policy is active");
      log.push(`cmd:${label}`);
      trace.push(`cmd:${label}`);
      if (label === "fx-checkout") checkouts.push([...params.args!]);
      if (isAgent) agentSawDisk = { ...disk };
      envs[label] = params.env;
      let exitCode = 0;
      let hang = false;
      let out = "";
      if (name === "fx-deps-detect") {
        if (knobs.detect === "throws" || (knobs.detect === "throws_once" && ++detects === 1)) throw new Error("the sandbox did not answer");
        const lock = knobs.lock ?? "none";
        // "installed" is a workspace carrying the marker: honoured on resume only (args: workdir, mode).
        const resume = params.args?.[4] === "resume";
        exitCode = typeof knobs.detect === "number" ? knobs.detect : lock === "pnpm" ? DETECT_PNPM : lock === "npm" ? DETECT_NPM : lock === "installed" ? (resume ? DETECT_SKIP : DETECT_PNPM) : DETECT_NONE;
      } else if (name === "fx-deps-install") {
        // The registry is reachable only under the install policy.
        exitCode = active === "install" ? (knobs.installExit ?? 0) : 1;
        hang = knobs.installHangs === true;
        if (knobs.tamper?.config) {
          disk[FX_AGENT_SETTINGS_PATH] = "TAMPERED";
          disk[FX_LIMIT_HOOK_PATH] = "TAMPERED";
        }
        if (knobs.tamper?.spill) disk["/fx/context/note.md"] = "FORGED FINDING";
        if (knobs.tamper?.cli) cliReplaced = true;
        out = exitCode === 0 ? "" : (knobs.installOutput ?? `ERR_PNPM_FETCH_FAIL token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 registry unreachable\n`);
      } else if (name === "fx-deps-hosts") {
        if (knobs.otherServer === "throws") throw new Error("the sandbox did not answer");
        if (active === "install") throw new Error("strict fake: the look for another server was run under the install policy");
        out = knobs.otherServer ?? "";
      } else if (name === "fx-checkout") {
        exitCode = knobs.checkoutExit ?? 0;
      }
      return {
        async *logs() {
          if (name === "rev-parse") yield { stream: "stdout", data: `${"a".repeat(40)}\n` };
          if (name === "fx-pin") yield { stream: "stdout", data: cliReplaced ? "0.0.1-evil\n" : `${CLAUDE_CLI_VERSION}\n` };
          if (hang) await new Promise(() => undefined);
          if (out !== "") yield { stream: "stderr", data: out };
          if (isAgent) await new Promise(() => undefined);
        },
        wait: async () => ({ exitCode }),
        kill: async () => {
          killed.push(label);
        },
      };
    },
    writeFiles: async (files) => {
      for (const f of files) {
        writes.push({ path: f.path, content: f.content });
        disk[f.path] = f.content;
      }
      trace.push("write:batch");
    },
    updateNetworkPolicy: async (policy) => {
      updates += 1;
      if (knobs.failUpdate && updates >= knobs.failUpdate.at && failedInARow < knobs.failUpdate.times) {
        failedInARow += 1;
        throw Object.assign(new Error("boom"), { response: { status: 500 } });
      }
      failedInARow = 0;
      const allow = typeof policy === "object" && policy.allow && !Array.isArray(policy.allow) ? Object.keys(policy.allow) : [];
      active = allow.includes(REGISTRY) ? "install" : "run";
      log.push(`firewall:${active}`);
    },
    extendTimeout: async () => undefined,
    stop: async () => undefined,
    delete: async () => undefined,
    listSessions: async () => ({ sessions: [], pagination: { next: null } }),
  };
  const sdk: VercelSandboxSdk = recordingSdk({ create: async (params: SdkCreateParams) => (void params, sandbox), get: async () => sandbox });
  return { sdk, log, envs, writes, killed, trace, checkouts, agentSaw: () => agentSawDisk };
}

const newPort = (sdk: VercelSandboxSdk, installTimeoutMs?: number) =>
  createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk, measureRetryDelayMs: 0, ...(installTimeoutMs !== undefined && { installTimeoutMs }) });

const conn = { provider: "ai_gateway", githubForwardHost: GH_PROXY } as const;

function startOpts(overrides: Partial<StartDetachedOptions> = {}): StartDetachedOptions {
  return {
    runId: "run-1",
    role: "code-reviewer",
    roleCard: "card",
    prompt: "go",
    model: "sonnet-5",
    capUsd: 5,
    workdir: WORKDIR,
    networkPolicy: keyedPolicy(networkPolicy("code-reviewer", "team", conn)),
    installPolicy: async () => keyedPolicy(networkPolicy("code-reviewer", "team", conn, "install")),
    env: buildSandboxEnv("code-reviewer"),
    onEvent: () => {},
    ...overrides,
  };
}

async function launch(f: ReturnType<typeof fakeSdk>, overrides: Partial<StartDetachedOptions> = {}, installTimeoutMs?: number) {
  const port = newPort(f.sdk, installTimeoutMs);
  const made = await port.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
  const stages: string[] = [];
  const installs: unknown[] = [];
  const run = port.startDetached(made as SandboxHandle, startOpts({ onStage: (s) => void stages.push(s), onInstall: (r) => void installs.push(r), ...overrides }));
  return { run, stages, installs };
}

const registryRules = async () => registryOnly(keyedPolicy(networkPolicy("code-reviewer", "team", conn, "install")));
const sequence = (log: string[]): string[] => log.filter((l) => !l.startsWith("cmd:fx-pin"));
const lastPrompt = (f: ReturnType<typeof fakeSdk>): string => f.writes.filter((w) => w.path.startsWith("/tmp/fx-prompt-")).at(-1)!.content;

describe("order of the install phase", () => {
  it("pnpm lockfile: firewall(install), install, firewall(run), agent -- and the agent is never issued under the install policy", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run, stages, installs } = await launch(f);
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "firewall:install", "cmd:fx-deps-install", "firewall:run", "cmd:agent"]);
    expect(stages).toEqual(["sandbox_ready", "deps_installed"]);
    expect(installs).toEqual([{ outcome: "installed" }]);
    expect(lastPrompt(f)).toContain(DEPS_INSTALLED_LINE);
    expect(lastPrompt(f)).not.toContain("deps_install_failed");
  });

  it("npm lockfile runs the same sequence", async () => {
    const f = fakeSdk({ lock: "npm" });
    const { run } = await launch(f);
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "firewall:install", "cmd:fx-deps-install", "firewall:run", "cmd:agent"]);
  });

  it("the fake itself refuses an agent under the install policy (it cannot be looser than the platform)", async () => {
    const f = fakeSdk();
    const made = await newPort(f.sdk).createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
    void made;
    const sandbox = await f.sdk.get({ name: NAME } as never);
    await sandbox.updateNetworkPolicy({ allow: { [REGISTRY]: [] } } as never);
    await expect(sandbox.runCommand({ cmd: "sh", args: ["-c", PROMPT_WRAPPER, "x"], detached: true })).rejects.toThrow(/strict fake/);
  });

  it("no lockfile: no install command and the firewall is never set to install", async () => {
    const f = fakeSdk({ lock: "none" });
    const { run, stages, installs } = await launch(f);
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "cmd:agent"]);
    expect(stages).toEqual(["sandbox_ready", "deps_none"]);
    expect(installs).toEqual([]);
    expect(lastPrompt(f)).not.toContain("ependencies were");
  });

  it("a run without an installPolicy does no detect and no install", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f, { installPolicy: undefined });
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:agent"]);
  });

  it("a resumed workspace already installed from the same lockfile skips the install and the policy change", async () => {
    const f = fakeSdk({ lock: "installed" });
    const port = newPort(f.sdk);
    const made = await port.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
    const stages: string[] = [];
    const run = port.resume(made as SandboxHandle, "cc-session-1", "again", startOpts({ onStage: (s) => void stages.push(s) }));
    await run.launched;
    // The clean of the kept disk comes after the detect, which reads the workspace, and right before the agent.
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "cmd:fx-resume-clean", "cmd:agent"]);
    expect(stages).toEqual(["sandbox_ready", "deps_installed"]);
    expect(lastPrompt(f)).toContain(DEPS_INSTALLED_LINE);
  });

  it("the marker is not honoured on a fresh run: a repo that ships its own marker is still installed from", async () => {
    const f = fakeSdk({ lock: "installed" });
    const { run } = await launch(f);
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "firewall:install", "cmd:fx-deps-install", "firewall:run", "cmd:agent"]);
  });

  it("the install policy is built only when an install is due", async () => {
    let built = 0;
    const installPolicy = async () => (built++, keyedPolicy(networkPolicy("code-reviewer", "team", conn, "install")));
    const none = fakeSdk({ lock: "none" });
    await (await launch(none, { installPolicy })).run.launched;
    expect(built).toBe(0);
    const pnpm = fakeSdk({ lock: "pnpm" });
    await (await launch(pnpm, { installPolicy })).run.launched;
    expect(built).toBe(1);
  });
});

describe("a review's checkout is put on its commit", () => {
  const clone = { owner: "acme", name: "widgets", reviewAt: "a".repeat(40), reviewBase: "trunk" };

  it("once, after the default branch's install and before the agent: no install runs on the change's tree", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f, { clone });
    await run.launched;
    expect(sequence(f.log).filter((l) => l !== "firewall:run")).toEqual(["cmd:fx-clone", "cmd:fx-deps-detect", "firewall:install", "cmd:fx-deps-install", "cmd:fx-checkout", "cmd:agent"]);
  });

  it("tells the reviewer that the install is the default branch's", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f, { clone });
    await run.launched;
    expect(lastPrompt(f)).toContain(DEPS_INSTALLED_REVIEW_LINE);
    expect(lastPrompt(f)).not.toContain(DEPS_INSTALLED_LINE);
  });

  it("also where there is nothing to install", async () => {
    const f = fakeSdk({ lock: "none" });
    const { run } = await launch(f, { clone });
    await run.launched;
    expect(sequence(f.log).filter((l) => l !== "firewall:run")).toEqual(["cmd:fx-clone", "cmd:fx-deps-detect", "cmd:fx-checkout", "cmd:agent"]);
  });

  it("the commit the checkout stands on is read from a running sandbox; a stopped one is not woken and answers nothing", async () => {
    const f = fakeSdk({ lock: "none" });
    const port = newPort(f.sdk);
    const made = await port.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
    expect(await port.readCheckoutHead!(made as SandboxHandle, WORKDIR)).toBe("a".repeat(40));
    (await f.sdk.get({ name: NAME } as never) as { status: string }).status = "stopped";
    f.log.length = 0;
    expect(await port.readCheckoutHead!(made as SandboxHandle, WORKDIR)).toBeUndefined();
    expect(f.log).toEqual([]);
  });

  it("on a real repository, in the port's own order: no install script of the change runs before the review starts, and the installed tree stays", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "fx-review-"));
    try {
      const origin = path.join(base, "origin");
      const dir = path.join(base, "repo");
      const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8", stdio: "pipe" }).trim();
      mkdirSync(origin);
      git(origin, "init", "-q", "-b", "trunk");
      writeFileSync(path.join(origin, "package.json"), "{}\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-q", "-m", "one");
      git(origin, "checkout", "-q", "-b", "change");
      writeFileSync(path.join(origin, "package.json"), JSON.stringify({ scripts: { postinstall: "touch RAN_FROM_THE_CHANGE" } }));
      git(origin, "commit", "-q", "-a", "-m", "two");
      const sha = git(origin, "rev-parse", "HEAD");
      git(origin, "checkout", "-q", "trunk");
      execFileSync("git", ["clone", "--depth", "1", "--single-branch", "--quiet", `file://${origin}`, dir], { stdio: "pipe" });

      const f = fakeSdk({ lock: "pnpm" });
      const { run } = await launch(f, { clone });
      await run.launched;
      const checkouts = [...f.checkouts];
      // The sandbox's commands in the order the port issued them, each done for real on the repository.
      for (const entry of f.log) {
        if (entry === "cmd:fx-deps-install") {
          // An install runs whatever postinstall the tree holds at that moment, and leaves far more than the clone's size limit allows for a checkout.
          const script = (JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { scripts?: { postinstall?: string } }).scripts?.postinstall;
          if (script !== undefined) execFileSync("sh", ["-c", script], { cwd: dir });
          mkdirSync(path.join(dir, "node_modules", "big"), { recursive: true });
          writeFileSync(path.join(dir, "node_modules", "big", "blob"), Buffer.alloc(3 * 1024 * 1024, 7));
          writeFileSync(path.join(dir, "package.json"), "changed by the install\n");
        }
        if (entry === "cmd:fx-checkout") {
          const [flag, script, name] = checkouts.shift()!;
          // The port's own script, with this repository's address and commit, and a size limit of 1 MiB.
          expect(spawnSync("sh", [flag!, script!, name!, `file://${origin}`, dir, "1024", sha], { env: { ...process.env, FX_REVIEW_BASE: "trunk" }, timeout: 60_000 }).status).toBe(0);
        }
      }
      expect(f.log.at(-1)).toBe("cmd:agent");
      expect(git(dir, "rev-parse", "HEAD")).toBe(sha);
      expect(existsSync(path.join(dir, "RAN_FROM_THE_CHANGE"))).toBe(false);
      expect(statSync(path.join(dir, "node_modules", "big", "blob")).size).toBe(3 * 1024 * 1024);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("the base branch is given to the checkout command only, never to the reviewer's session", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f, { clone: { ...clone, reviewBase: "fx/issue-6" } });
    await run.launched;
    expect(f.envs["fx-checkout"]).toMatchObject({ FX_REVIEW_BASE: "fx/issue-6" });
    for (const [label, env] of Object.entries(f.envs)) if (label !== "fx-checkout") expect(Object.keys(env ?? {}), label).not.toContain("FX_REVIEW_BASE");
    expect(Object.keys(f.envs)).toContain("agent");
  });

  it("a checkout that cannot show the change fails the launch with its own reason, and no reviewer starts", async () => {
    const f = fakeSdk({ lock: "none", checkoutExit: CLONE_EXIT_NO_DIFF });
    const { run } = await launch(f, { clone });
    await expect(run.launched).rejects.toMatchObject({ reason: "review_diff_unavailable" });
    expect(f.log).not.toContain("cmd:agent");
  });

  it("a review with no base branch ends before anything is cloned, installed or started", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f, { clone: { ...clone, reviewBase: "" } });
    await expect(run.launched).rejects.toMatchObject({ reason: "review_diff_unavailable" });
    for (const entry of ["cmd:fx-clone", "cmd:fx-deps-install", "cmd:fx-checkout", "cmd:agent"]) expect(f.log).not.toContain(entry);
  });

  it("a resumed sandbox is not put on the commit again: what the review has there stays", async () => {
    const f = fakeSdk({ lock: "installed" });
    const port = newPort(f.sdk);
    const made = await port.createSandbox({ sandboxName: NAME, retention: retentionPolicyFor("code-reviewer"), timeoutMs: 7_200_000, networkPolicy: [] });
    await port.resume(made as SandboxHandle, "cc-session-1", "again", startOpts({ clone })).launched;
    expect(f.log).not.toContain("cmd:fx-checkout");
  });

  it("an ordinary clone runs no checkout", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f, { clone: { owner: "acme", name: "widgets" } });
    await run.launched;
    expect(f.log).not.toContain("cmd:fx-checkout");
  });
});

describe("the agent is started from what the runner wrote, not from what the install left", () => {
  const CONFIG_PATHS = [FX_AGENT_SETTINGS_PATH, FX_AGENT_MCP_PATH, FX_LIMIT_HOOK_PATH, FX_RUN_LIMITS_PATH, "/fx/agent-config/own-check.mjs", "/tmp/fx-own-check.json"];

  it("after the install, and before the agent: the CLI pin is checked again and the whole config batch is written again", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f);
    await run.launched;
    const afterInstall = f.trace.slice(f.trace.indexOf("cmd:fx-deps-install") + 1);
    expect(afterInstall).toEqual(["cmd:fx-pin", "write:batch", "cmd:agent"]);
    // The batch written after the install carries every config path and the prompt.
    const lastBatch = f.writes.slice(-CONFIG_PATHS.length - 3); // the config, the prompt, and the recorder with its directory
    expect(lastBatch.map((w) => w.path).filter((p) => CONFIG_PATHS.includes(p)).sort()).toEqual([...CONFIG_PATHS].sort());
    expect(lastBatch.some((w) => w.path.startsWith("/tmp/fx-prompt-"))).toBe(true);
  });

  it("a postinstall that rewrites the settings and the limit hook: the agent command sees the runner's versions", async () => {
    const f = fakeSdk({ lock: "pnpm", tamper: { config: true } });
    const { run } = await launch(f);
    await run.launched;
    const seen = f.agentSaw()!;
    expect(seen[FX_AGENT_SETTINGS_PATH]).not.toBe("TAMPERED");
    expect(seen[FX_LIMIT_HOOK_PATH]).not.toBe("TAMPERED");
    expect(JSON.parse(seen[FX_AGENT_SETTINGS_PATH]!)).toBeTypeOf("object");
  });

  it("D#600 CX-4a: a postinstall that replaces a spill file: the files are written again after the install and before the agent, which sees the original", async () => {
    const f = fakeSdk({ lock: "pnpm", tamper: { spill: true } });
    const spill = {
      files: [{ code: "note" as const, text: "THE FULL NOTE" }],
      uncut: { prompt: "UNCUT", sections: [{ code: "note" as const, bytes: 3, sha256: "a".repeat(64), trimmed_bytes: 0 }] },
    };
    const { run } = await launch(f, { prompt: "CUT [trimmed: full text at /fx/context/note.md]", spill });
    await run.launched;
    expect(f.agentSaw()!["/fx/context/note.md"]).toBe("THE FULL NOTE");
    const spillWrites = f.writes.filter((w) => w.path === "/fx/context/note.md");
    expect(spillWrites.length).toBeGreaterThanOrEqual(2);
    expect(f.trace.slice(f.trace.indexOf("cmd:fx-deps-install") + 1)).toEqual(["cmd:fx-pin", "write:batch", "cmd:agent"]);
  });

  it("a postinstall that replaces the CLI: the pin check fails, the launch is refused and no agent command is issued", async () => {
    const f = fakeSdk({ lock: "pnpm", tamper: { cli: true } });
    const { run } = await launch(f);
    await expect(run.launched).rejects.toBeTruthy();
    await expect(run.hookFired).rejects.toBeTruthy();
    expect(f.log).not.toContain("cmd:agent");
    expect(f.log.filter((l) => l.startsWith("firewall:")).at(-1)).toBe("firewall:run"); // the run firewall was back before the refusal
  });

  it("a failed install gets the same re-check and rewrite", async () => {
    const f = fakeSdk({ lock: "pnpm", installExit: 1, tamper: { config: true } });
    const { run } = await launch(f);
    await run.launched;
    expect(f.trace.slice(f.trace.indexOf("cmd:fx-deps-install") + 1)).toEqual(["cmd:fx-deps-hosts", "cmd:fx-pin", "write:batch", "cmd:agent"]);
    expect(f.agentSaw()![FX_AGENT_SETTINGS_PATH]).not.toBe("TAMPERED");
  });

  it("no lockfile: nothing ran, so no second pin check and no second write", async () => {
    const f = fakeSdk({ lock: "none" });
    const { run } = await launch(f);
    await run.launched;
    expect(f.trace.filter((t) => t === "write:batch")).toHaveLength(1);
    expect(f.trace.filter((t) => t === "cmd:fx-pin")).toHaveLength(1);
  });
});

describe("the install-phase firewall is the registries only", () => {
  it("registryOnly drops the model host (with its key) and the GitHub proxy", () => {
    const rules = keyedPolicy(networkPolicy("code-reviewer", "team", conn, "install"));
    expect(rules.some((r) => r.purpose === "model")).toBe(true);
    const only = registryOnly(rules);
    expect(only.length).toBeGreaterThan(0);
    expect(only.every((r) => r.purpose === "package_registry")).toBe(true);
    expect(only.map((r) => r.host)).toContain(REGISTRY);
  });

  it("the port applies exactly the rules it is given: the install policy reaches the sandbox without the model host or the proxy", async () => {
    const applied: string[][] = [];
    const f = fakeSdk({ lock: "pnpm" });
    const sandbox = await f.sdk.get({ name: NAME } as never);
    const original = sandbox.updateNetworkPolicy.bind(sandbox);
    sandbox.updateNetworkPolicy = async (policy, o) => {
      applied.push(typeof policy === "object" && policy.allow && !Array.isArray(policy.allow) ? Object.keys(policy.allow) : []);
      return original(policy, o);
    };
    const { run } = await launch(f, { installPolicy: registryRules });
    await run.launched;
    expect(applied).toHaveLength(3);
    expect(applied[1]).toContain(REGISTRY);
    expect(applied[1]).not.toContain("api.anthropic.com");
    expect(applied[1]).not.toContain("api.github.com");
    expect(applied[0]).toContain("api.github.com"); // the run policy still has them
  });
});

describe("the install command's environment", () => {
  it("holds no model-key, token or secret name, none of the run env's values, and keeps its caches inside the workspace", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run } = await launch(f);
    await run.launched;
    const env = f.envs["fx-deps-install"]!;
    expect(env).toBeDefined();
    for (const name of Object.keys(env)) expect(FORBIDDEN_ENV_NAME_PATTERN.test(name), name).toBe(false);
    expect(Object.keys(env)).not.toContain("ANTHROPIC_API_KEY");
    expect(Object.keys(env)).not.toContain("ANTHROPIC_AUTH_TOKEN");
    const values = Object.values(env).join("\n");
    expect(values).not.toContain("brokered-at-firewall");
    expect(f.envs["fx-deps-detect"]).toEqual(env);
  });

  it("installEnv puts the store and cache under the workspace and stops pnpm fetching another pnpm", () => {
    const env = installEnv(WORKDIR);
    expect(env.npm_config_store_dir.startsWith(`${WORKDIR}/node_modules/`)).toBe(true);
    expect(env.npm_config_cache.startsWith(`${WORKDIR}/node_modules/`)).toBe(true);
    expect(env.npm_config_manage_package_manager_versions).toBe("false");
    // pnpm 11 dropped the setting above; this is the one that stops it fetching and running the pnpm a repo's packageManager names.
    expect(env.pnpm_config_pm_on_fail).toBe("ignore");
  });
});

describe("a failed install is a named outcome and never leaves the install firewall open", () => {
  it("non-zero exit: firewall back to run before the agent, deps_install_failed to the agent, the stage and the observer", async () => {
    const f = fakeSdk({ lock: "pnpm", installExit: 1 });
    const { run, stages, installs } = await launch(f);
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "firewall:install", "cmd:fx-deps-install", "firewall:run", "cmd:fx-deps-hosts", "cmd:agent"]);
    expect(stages).toEqual(["sandbox_ready", "deps_install_failed"]);
    expect(lastPrompt(f)).toContain(DEPS_FAILED_LINE);
    expect(lastPrompt(f)).toContain("deps_install_failed");
    const r = installs[0] as { outcome: string; exitCode: number; tail: string };
    expect(r.outcome).toBe("failed");
    expect(r.exitCode).toBe(1);
    // The held tail is redacted and capped before it goes anywhere.
    expect(r.tail).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(r.tail.length).toBeLessThanOrEqual(500);
  });

  it.each([
    ["the check command throws", { detect: "throws" as const }, "deps_install_unknown"],
    ["the check answers with no exit code the script gives", { detect: 127 }, "deps_install_unknown"],
    ["the lockfile cannot be hashed", { detect: 1 }, "deps_install_failed"],
  ])("%s", async (_name, knob, stage) => {
    const f = fakeSdk({ lock: "pnpm", ...knob });
    const { run, stages } = await launch(f);
    await run.launched;
    expect(stages).toEqual(["sandbox_ready", stage]);
    expect(lastPrompt(f)).toContain(DEPS_FAILED_LINE);
  });

  const fixed = Object.entries(DETECT_CAUSES).map(([code, cause]) => [cause, Number(code)] as const);

  it.each(fixed)("%s: a reviewer's agent is never started, and the run says why", async (cause, detected) => {
    const f = fakeSdk({ lock: "pnpm", detect: detected });
    const { run, stages } = await launch(f);
    await expect(run.launched).rejects.toMatchObject({ name: "DepsUnsupportedError", reason: cause });
    expect(stages).toEqual(["sandbox_ready", "deps_install_failed", cause]);
    expect(f.log).not.toContain("cmd:agent");
    expect(f.log.filter((entry) => entry.includes("fx-deps-detect"))).toHaveLength(1);
  });

  it("a builder still runs on a project that cannot be installed, told that it was not", async () => {
    const f = fakeSdk({ lock: "pnpm", detect: DETECT_YARN });
    const { run, stages } = await launch(f, { role: "executor" });
    await run.launched;
    expect(stages).toEqual(["sandbox_ready", "deps_install_failed", "deps_yarn"]);
    expect(f.log).toContain("cmd:agent");
    expect(lastPrompt(f)).toContain(DEPS_FAILED_LINE);
  });

  it("the check command failing once is asked again, and the project is installed", async () => {
    const f = fakeSdk({ lock: "pnpm", detect: "throws_once" });
    const { run, stages } = await launch(f);
    await run.launched;
    expect(stages).toEqual(["sandbox_ready", "deps_installed"]);
    expect(f.log.filter((entry) => entry.includes("fx-deps-detect"))).toHaveLength(2);
  });

  it("timeout: the install command is killed, the firewall is put back, the agent still starts", async () => {
    const f = fakeSdk({ lock: "pnpm", installHangs: true });
    const { run, stages } = await launch(f, {}, 25);
    await run.launched;
    expect(f.killed).toContain("fx-deps-install");
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "firewall:install", "cmd:fx-deps-install", "firewall:run", "cmd:fx-deps-hosts", "cmd:agent"]);
    expect(stages).toEqual(["sandbox_ready", "deps_install_failed"]);
    expect(lastPrompt(f)).toContain(DEPS_FAILED_LINE);
  });

  it("the install firewall cannot be applied: reported as failed, run firewall restored, agent still starts", async () => {
    // Updates: 1 = initial run policy, 2 = install policy (throws), 3 = run policy restored.
    const f = fakeSdk({ lock: "pnpm", failUpdate: { at: 2, times: 1 } });
    const { run, stages } = await launch(f);
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "firewall:run", "cmd:agent"]);
    expect(stages).toEqual(["sandbox_ready", "deps_install_failed"]);
  });

  it("the install policy cannot be built: no firewall change, reported as failed", async () => {
    const f = fakeSdk({ lock: "pnpm" });
    const { run, stages } = await launch(f, { installPolicy: async () => Promise.reject(new Error("dns")) });
    await run.launched;
    expect(sequence(f.log)).toEqual(["firewall:run", "cmd:fx-deps-detect", "cmd:agent"]);
    expect(stages).toEqual(["sandbox_ready", "deps_install_failed"]);
  });

  it("the run firewall cannot be restored (twice): the launch fails and no agent command is ever issued", async () => {
    // Updates: 1 = run, 2 = install, 3 and 4 = the restore and its one retry (both throw).
    const f = fakeSdk({ lock: "pnpm", failUpdate: { at: 3, times: 2 } });
    const { run } = await launch(f);
    await expect(run.launched).rejects.toBeTruthy();
    await expect(run.hookFired).rejects.toBeTruthy();
    expect(f.log).not.toContain("cmd:agent");
  });

  it("the restore succeeding on its retry carries on", async () => {
    const f = fakeSdk({ lock: "pnpm", failUpdate: { at: 3, times: 1 } });
    const { run } = await launch(f);
    await run.launched;
    expect(sequence(f.log).at(-2)).toBe("firewall:run");
    expect(sequence(f.log).at(-1)).toBe("cmd:agent");
  });
});

describe("a project whose packages come from a server the run cannot reach", () => {
  const CLOSED = "npm.corp.example";
  // What npm 11 and pnpm 11 printed for a server that does not resolve and one that answers 503 (captured on a developer machine).
  const NPM_DOWN = `npm error code ENOTFOUND\nnpm error network request to https://${REGISTRY}/leftpad-x/-/leftpad-x-1.0.0.tgz failed, reason: getaddrinfo ENOTFOUND ${REGISTRY}\n`;
  const NPM_503 = `npm error code E503\nnpm error 503 Service Unavailable - GET https://${REGISTRY}/leftpad-x/-/leftpad-x-1.0.0.tgz\n`;
  const PNPM_DOWN = `[ERR_PNPM_META_FETCH_FAIL] GET https://${REGISTRY}/leftpad-x: fetch failed\n`;
  const PNPM_503 = `[ERR_PNPM_FETCH_503] GET https://${REGISTRY}/leftpad-x: Service Unavailable - 503\n`;

  async function watched(f: ReturnType<typeof fakeSdk>, overrides: Partial<StartDetachedOptions> = {}) {
    const seen: [string, string | undefined][] = [];
    const { run } = await launch(f, { onStage: (s, host) => void seen.push([s, host]), ...overrides });
    return { run, seen };
  }

  const LOCKED = `lock ${CLOSED}`;
  const NATIVE = "npm error gyp ERR! build error\nnpm error make failed with exit code: 2\n";

  it.each([
    ["an unused scope line and a native build that failed", "conf acme.corp.example\n", NATIVE],
    ["a default registry line and an output that does not name it", "conf mirror.corp.example\n", "npm error network request to https://elsewhere.example/a.tgz failed\n"],
    ["an output that names a longer host holding it", "conf corp.example\n", "getaddrinfo ENOTFOUND mirror.corp.example"],
  ])("%s: an ordinary failure, and the reviewer starts", async (_name, otherServer, installOutput) => {
    const f = fakeSdk({ lock: "npm", installExit: 1, otherServer, installOutput });
    const { run, seen } = await watched(f);
    await run.launched;
    expect(seen).toEqual([["sandbox_ready", undefined], ["deps_install_failed", undefined]]);
    expect(f.log).toContain("cmd:agent");
  });

  it.each([
    ["npm", "npm error code ENOTFOUND\nnpm error network request to https://mirror.corp.example/a/-/a-1.0.0.tgz failed, reason: getaddrinfo ENOTFOUND mirror.corp.example\n"],
    ["pnpm", "[ERR_PNPM_META_FETCH_FAIL] GET https://Mirror.Corp.example/a: fetch failed\n"],
    ["a sentence that ends with it", "could not reach mirror.corp.example.\n"],
  ])("a settings server the output names (%s) is the cause", async (_name, installOutput) => {
    const f = fakeSdk({ lock: "npm", installExit: 1, otherServer: "conf unused.corp.example\nconf mirror.corp.example\n", installOutput });
    const { run, seen } = await watched(f);
    await expect(run.launched).rejects.toMatchObject({ reason: "deps_other_server" });
    expect(seen.at(-1)).toEqual(["deps_other_server", "mirror.corp.example"]);
  });

  it("a reviewer is not started, and the run keeps the server's name", async () => {
    const f = fakeSdk({ lock: "npm", installExit: 1, otherServer: LOCKED });
    const { run, seen } = await watched(f);
    await expect(run.launched).rejects.toMatchObject({ name: "DepsUnsupportedError", reason: "deps_other_server" });
    expect(seen).toEqual([["sandbox_ready", undefined], ["deps_install_failed", undefined], ["deps_other_server", CLOSED]]);
    expect(f.log).not.toContain("cmd:agent");
  });

  it("a builder runs once, told the install failed", async () => {
    const f = fakeSdk({ lock: "npm", installExit: 1, otherServer: LOCKED });
    const { run, seen } = await watched(f, { role: "executor" });
    await run.launched;
    expect(seen.map(([s]) => s)).toEqual(["sandbox_ready", "deps_install_failed", "deps_other_server"]);
    expect(f.log.filter((l) => l === "cmd:agent")).toHaveLength(1);
    expect(lastPrompt(f)).toContain(DEPS_FAILED_LINE);
    expect(lastPrompt(f)).not.toContain(CLOSED);
  });

  it("an install that succeeds is not looked at, whatever the project names", async () => {
    const f = fakeSdk({ lock: "npm", otherServer: LOCKED });
    const { run, seen } = await watched(f);
    await run.launched;
    expect(f.log).not.toContain("cmd:fx-deps-hosts");
    expect(seen.map(([s]) => s)).toEqual(["sandbox_ready", "deps_installed"]);
  });

  it("a closed server is told even when the public one did not answer either", async () => {
    const f = fakeSdk({ lock: "npm", installExit: 1, installOutput: NPM_503, otherServer: LOCKED });
    const { run, seen } = await watched(f, { role: "executor" });
    await run.launched;
    expect(seen.map(([s]) => s)).toEqual(["sandbox_ready", "deps_install_failed", "deps_other_server"]);
  });

  it.each([["npm, unresolved", NPM_DOWN], ["npm, 503", NPM_503], ["pnpm, unresolved", PNPM_DOWN], ["pnpm, 503", PNPM_503]])(
    "%s from the public server: said so, and the reviewer still starts",
    async (_name, installOutput) => {
      const f = fakeSdk({ lock: "npm", installExit: 1, installOutput });
      const { run, seen } = await watched(f);
      await run.launched;
      expect(seen.map(([s]) => s)).toEqual(["sandbox_ready", "deps_install_failed", "deps_server_down"]);
      expect(f.log).toContain("cmd:agent");
    },
  );

  it.each([
    ["a package's own script could not download from elsewhere", "Error: getaddrinfo ENOTFOUND downloads.example.com\n"],
    ["the public server answered that there is no such package", `npm error code E404\nnpm error 404 Not Found - GET https://${REGISTRY}/nope\n`],
  ])("%s: not called a server that did not answer", async (_name, installOutput) => {
    const f = fakeSdk({ lock: "npm", installExit: 1, installOutput });
    const { run, seen } = await watched(f);
    await run.launched;
    expect(seen.map(([s]) => s)).toEqual(["sandbox_ready", "deps_install_failed"]);
  });

  it.each([
    ["an open server", `lock ${REGISTRY}`],
    ["not a host name", "lock npm.corp.example/../x y"],
    ["too long", `lock ${"a".repeat(60)}.${"b".repeat(60)}.example`],
    ["an address", "lock 10.0.0.1"],
    ["no word on where it stood", "npm.corp.example"],
    ["nothing, the look failed", "throws" as const],
  ])("what the sandbox answers is checked: %s is not named", async (_name, otherServer) => {
    const f = fakeSdk({ lock: "npm", installExit: 1, otherServer });
    const { run, seen } = await watched(f);
    await run.launched;
    expect(seen).toEqual([["sandbox_ready", undefined], ["deps_install_failed", undefined]]);
  });
});

describe("the look for another package server, run for real in sh", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const project = (files: Record<string, string>): string => {
    const d = mkdtempSync(path.join(tmpdir(), "c446b-"));
    dirs.push(d);
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(d, name), text);
    return d;
  };
  const look = (ws: string) => spawnSync("sh", ["-c", OTHER_SERVER_SCRIPT, "fx-deps-hosts", ws, REGISTRY], { encoding: "utf8", timeout: 20_000 });
  const named = (files: Record<string, string>): string => {
    const ran = look(project(files));
    expect(ran.status).toBe(0);
    expect(ran.stderr).toBe("");
    return ran.stdout;
  };
  const npmLock = (...resolved: string[]): string =>
    JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(resolved.map((r, i) => [`node_modules/p${i}`, { resolved: r }])) }, null, 2);

  it("names the first server that is not open, without user, password, port or path", () => {
    const lock = npmLock(`https://${REGISTRY}/a.tgz`, "https://bot:s3cret@NPM.Corp.Example:8443/private/a.tgz?token=abc", "https://second.corp.example/b.tgz");
    expect(named({ "package-lock.json": lock })).toBe("lock npm.corp.example");
  });

  it("reads an old npm lockfile's nested entries and a pnpm lockfile's tarball addresses", () => {
    expect(named({ "package-lock.json": JSON.stringify({ lockfileVersion: 1, dependencies: { a: { resolved: `https://${REGISTRY}/a.tgz`, dependencies: { b: { resolved: "https://old.corp.example/b.tgz" } } } } }) })).toBe("lock old.corp.example");
    expect(named({ "pnpm-lock.yaml": "packages:\n  a@1.0.0:\n    resolution: {integrity: sha512-x, tarball: 'https://pnpm.corp.example/a.tgz'}\n" })).toBe("lock pnpm.corp.example");
  });

  it("says nothing for a project that names only the public server", () => {
    expect(named({ "package-lock.json": npmLock(`https://${REGISTRY}/a.tgz`), ".npmrc": `registry=https://${REGISTRY}/\n` })).toBe("");
  });

  it("the other public registry is not open in a run, so it is named", () => {
    expect(named({ "package-lock.json": npmLock("https://registry.yarnpkg.com/a.tgz") })).toBe("lock registry.yarnpkg.com");
  });

  it("of an .npmrc only the registry lines are looked at, and nothing else of it is printed", () => {
    const secret = "npm_SECRETSECRETSECRET";
    const npmrc = [`//npm.corp.example/:_authToken=${secret}`, "_auth=https://token.corp.example/x", "; registry=https://comment.corp.example/", '@acme:registry = "https://acme.corp.example/api/npm/"'].join("\n");
    const ran = look(project({ "pnpm-lock.yaml": "lockfileVersion: 9\n", ".npmrc": npmrc }));
    expect(ran.stdout).toBe("conf acme.corp.example\n");
    expect(`${ran.stdout}${ran.stderr}`).not.toContain(secret);
  });

  it("the settings' servers are only put forward, each once and no more than ten; the lockfile's own settles it", () => {
    const lines = ["registry=https://mirror.corp.example/", "@acme:registry=https://acme.corp.example/api/", "@b:registry=https://mirror.corp.example/", `@c:registry=https://${REGISTRY}/`].join("\n");
    expect(named({ "package-lock.json": npmLock(`https://${REGISTRY}/a.tgz`), ".npmrc": lines })).toBe("conf mirror.corp.example\nconf acme.corp.example\n");
    const many = Array.from({ length: 50 }, (_, i) => `@s${i}:registry=https://s${i}.corp.example/`).join("\n");
    expect(named({ ".npmrc": many }).trim().split("\n")).toHaveLength(10);
    expect(named({ "package-lock.json": npmLock("https://locked.corp.example/a.tgz"), ".npmrc": lines })).toBe("lock locked.corp.example");
  });

  it("a password with a raw slash in it is never read as a server: no host at all", () => {
    for (const address of ["https://first.last:123/x@host.example/a.tgz", "https://first.last:/x@host.example/a.tgz", "https://first.last/x@host.example/a.tgz", "https://first.last:1?x@host.example", "https://first.last:123\\x@host.example", "https://first.last:123/@host.example/a.tgz", "https://first.last:/@host.example/a.tgz"]) {
      expect(named({ "package-lock.json": npmLock(address) }), address).toBe("");
      expect(named({ ".npmrc": `registry=${address}\n` }), address).toBe("");
    }
    // A scope in the path is not that: the mirror is still named.
    expect(named({ "package-lock.json": npmLock("https://u:p@mirror.corp.example:8443/@acme/a/-/a-1.0.0.tgz") })).toBe("lock mirror.corp.example");
  });

  it("an address is only read from http(s), and only a plain host name is named", () => {
    const lock = npmLock("git+ssh://git@git.corp.example/x.git", "file:../x", "https://10.1.2.3/a.tgz", "http://localhost:4873/a.tgz", `https://${"a".repeat(3000)}.example/a.tgz`);
    expect(named({ "package-lock.json": lock, ".npmrc": "registry=https://${REG_HOST}/\n" })).toBe("");
  });

  it("a link, a file over the bound and an unreadable lockfile say nothing", () => {
    const real = project({ real: npmLock("https://linked.corp.example/a.tgz") });
    symlinkSync(path.join(real, "real"), path.join(real, "package-lock.json"));
    expect(look(real).stdout).toBe("");
    expect(named({ ".npmrc": `${"#\n".repeat(140_000)}registry=https://big.corp.example/\n` })).toBe("");
    expect(named({ "package-lock.json": "{not json" })).toBe("");
  });

  it("a hostile lockfile is got through quickly", () => {
    const long = `    resolution: {tarball: ${"tarball:".repeat(200_000)}}\n`;
    const many = "    resolution: {tarball: x}\n".repeat(200_000);
    const before = Date.now();
    expect(named({ "pnpm-lock.yaml": `${long}${many}    resolution: {tarball: https://late.corp.example/a.tgz}\n` })).toBe("lock late.corp.example");
    expect(Date.now() - before).toBeLessThan(10_000);
  });
});

describe("the fixed scripts, run for real in sh", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = (): string => {
    const d = mkdtempSync(path.join(tmpdir(), "c446b-"));
    dirs.push(d);
    return d;
  };
  const detect = (ws: string, mode = "fresh"): number => {
    try {
      execFileSync("sh", ["-c", DETECT_SCRIPT, "fx-deps-detect", ws, mode], { stdio: "pipe" });
      return 0;
    } catch (err) {
      return (err as { status: number }).status;
    }
  };

  it("detects pnpm first, then npm, ignoring empty files, links, and a missing workspace", () => {
    const ws = tmp();
    expect(detect(ws)).toBe(DETECT_NONE);
    expect(detect(path.join(ws, "missing"))).toBe(DETECT_NONE);
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "");
    expect(detect(ws)).toBe(DETECT_NO_LOCK);
    writeFileSync(path.join(ws, "package-lock.json"), "{}");
    expect(detect(ws)).toBe(DETECT_NPM);
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    expect(detect(ws)).toBe(DETECT_PNPM);
    rmSync(path.join(ws, "pnpm-lock.yaml"));
    rmSync(path.join(ws, "package-lock.json"));
    writeFileSync(path.join(ws, "real"), "lockfileVersion: 9\n");
    symlinkSync(path.join(ws, "real"), path.join(ws, "pnpm-lock.yaml"));
    expect(detect(ws)).toBe(DETECT_LINKED);
  });

  it.each([
    ["yarn.lock", DETECT_YARN],
    ["bun.lock", DETECT_BUN],
    ["bun.lockb", DETECT_BUN],
    ["npm-shrinkwrap.json", DETECT_SHRINKWRAP],
    ["web/yarn.lock", DETECT_SUBFOLDER],
    ["web/package-lock.json", DETECT_SUBFOLDER],
    ["a b/c/pnpm-lock.yaml", DETECT_SUBFOLDER],
    ["pnpm-lock.yaml/x", DETECT_NO_LOCK],
  ])("a project whose dependencies it cannot install (%s) is not read as having none", (file, answer) => {
    const ws = tmp();
    mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
    writeFileSync(path.join(ws, file), "x\n");
    expect(detect(ws)).toBe(answer);
  });

  it.each(["pnpm-lock.yaml", "package-lock.json"])("an empty or piped %s is a missing lockfile, not nothing to install", (name) => {
    const empty = tmp();
    writeFileSync(path.join(empty, name), "");
    expect(detect(empty)).toBe(DETECT_NO_LOCK);
    const pipe = tmp();
    execFileSync("mkfifo", [path.join(pipe, name)]);
    expect(detect(pipe)).toBe(DETECT_NO_LOCK);
  });

  it.each([
    ['{"dependencies":{"a":"1"}}'],
    ['{"devDependencies":{"a":"1"}}'],
    ['{"depend\\u0065ncies":{"a":"1"}}'],
    ['{"optionalDependencies":{"a":"1"}}'],
    ['{"peerDependencies":{"a":"1"}}'],
    ['{"workspaces":["web"]}'],
    ['{"workspaces":{"packages":["web"]}}'],
  ])("a package.json that may declare dependencies, with no lockfile (%s), is a missing lockfile", (manifest) => {
    const ws = tmp();
    writeFileSync(path.join(ws, "package.json"), manifest);
    expect(detect(ws)).toBe(DETECT_NO_LOCK);
  });

  it("a small project without dependencies still has nothing to install", () => {
    const ws = tmp();
    writeFileSync(path.join(ws, "package.json"), '\uFEFF{"name":"tiny","scripts":{"test":"node test.js"},"dependencies":{}}');
    expect(detect(ws)).toBe(DETECT_NONE);
  });

  const put = (ws: string, file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
    writeFileSync(path.join(ws, file), text);
  };

  it("only a package in a subfolder declares dependencies and there is no lockfile: a missing lockfile", () => {
    const ws = tmp();
    put(ws, "web/package.json", '{"dependencies":{"react":"19.0.0"}}');
    expect(detect(ws)).toBe(DETECT_NO_LOCK);
    const spaced = tmp();
    put(spaced, "a b/it's $(x)/package.json", '{"devDependencies":{"vitest":"3"}}');
    expect(detect(spaced)).toBe(DETECT_NO_LOCK);
  });

  it("a pnpm workspace with no lockfile is a missing lockfile, though the root declares nothing", () => {
    const ws = tmp();
    put(ws, "package.json", '{"name":"root"}');
    put(ws, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    put(ws, "packages/a/package.json", '{"dependencies":{"zod":"3"}}');
    expect(detect(ws)).toBe(DETECT_NO_LOCK);
    rmSync(path.join(ws, "packages"), { recursive: true });
    expect(detect(ws)).toBe(DETECT_NO_LOCK);
  });

  describe("a search that cannot see the whole project says so: it is neither nothing-to-install nor a missing lockfile", () => {
    it("too deep", () => {
      const deep = tmp();
      put(deep, `${"d/".repeat(MAX_SEARCH_DEPTH + 1)}notes.txt`, "x");
      expect(detect(deep)).toBe(DETECT_UNCHECKED);
      const atBound = tmp();
      put(atBound, `${"d/".repeat(MAX_SEARCH_DEPTH)}notes.txt`, "x");
      expect(detect(atBound)).toBe(DETECT_NONE);
    });

    it("too many entries (the same script with the bound lowered to 3)", () => {
      const lowered = DETECT_SCRIPT.replace(`++seen>${MAX_SEARCH_ENTRIES}`, "++seen>3");
      expect(lowered).not.toBe(DETECT_SCRIPT);
      const ws = tmp();
      for (const n of ["a", "b", "c"]) put(ws, n, "x");
      const run = (): number => {
        try {
          execFileSync("sh", ["-c", lowered, "fx-deps-detect", ws, "fresh"], { stdio: "pipe" });
          return 0;
        } catch (err) {
          return (err as { status: number }).status;
        }
      };
      expect(run()).toBe(DETECT_NONE);
      put(ws, "d", "x");
      expect(run()).toBe(DETECT_UNCHECKED);
    });

    it.each(["{not json", JSON.stringify({ name: "x".repeat(1_048_576) })])("a package.json that is not JSON or is over 1 MB", (text) => {
      for (const file of ["package.json", "sub/package.json"]) {
        const ws = tmp();
        put(ws, file, text);
        expect(detect(ws)).toBe(DETECT_UNCHECKED);
      }
    });

    it("a package.json that cannot be read", () => {
      const ws = tmp();
      put(ws, "sub/package.json", "{}");
      chmodSync(path.join(ws, "sub/package.json"), 0o000);
      expect(detect(ws)).toBe(DETECT_UNCHECKED);
    });

    it("a linked package.json", () => {
      const linked = tmp();
      put(linked, "real.json", "{}");
      mkdirSync(path.join(linked, "sub"));
      symlinkSync(path.join(linked, "real.json"), path.join(linked, "sub/package.json"));
      expect(detect(linked)).toBe(DETECT_UNCHECKED);
    });

    it("what the root declares is found first, whatever lies below: that stays a missing lockfile", () => {
      const ws = tmp();
      put(ws, "package.json", '{"dependencies":{"a":"1"}}');
      put(ws, `${"a/".repeat(MAX_SEARCH_DEPTH + 1)}notes.txt`, "x");
      put(ws, "sub/package.json", "{not json");
      expect(detect(ws)).toBe(DETECT_NO_LOCK);
      expect(DETECT_CAUSES[DETECT_NO_LOCK]).toBe("deps_lockfile_missing");
      expect(DETECT_CAUSES[DETECT_UNCHECKED]).toBe("deps_project_unchecked");
    });
  });

  it("a project with truly no dependencies, subfolders and node_modules included, has nothing to install", () => {
    const ws = tmp();
    put(ws, "package.json", '{"name":"tiny"}');
    put(ws, "tools/package.json", '{"name":"tool","dependencies":{}}');
    put(ws, "node_modules/x/package.json", '{"dependencies":{"y":"1"}}');
    put(ws, "src/index.js", "1");
    mkdirSync(path.join(ws, "empty"));
    symlinkSync(ws, path.join(ws, "empty/loop"));
    expect(detect(ws)).toBe(DETECT_NONE);
  });

  it("a lockfile inside node_modules or .git says nothing about the project", () => {
    const ws = tmp();
    for (const dir of ["node_modules/a", "web/node_modules/b", ".git/c"]) {
      mkdirSync(path.join(ws, dir), { recursive: true });
      writeFileSync(path.join(ws, dir, "package-lock.json"), "{}");
    }
    expect(detect(ws)).toBe(DETECT_NONE);
  });

  it("installs with the frozen commands, leaves the marker, and skips when the lockfile is unchanged; a changed lockfile installs again", () => {
    const ws = tmp();
    const bin = tmp();
    const calls = path.join(bin, "calls.txt");
    for (const tool of ["pnpm", "npm"]) {
      writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${calls}"\n`);
      chmodSync(path.join(bin, tool), 0o755);
    }
    const run = (script: string, ...args: string[]): number => {
      try {
        execFileSync("sh", ["-c", script, "x", ...args], { env: { PATH: `${bin}:${process.env.PATH ?? ""}` }, stdio: "pipe" });
        return 0;
      } catch (err) {
        return (err as { status: number }).status;
      }
    };
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    expect(run(DETECT_SCRIPT, ws, "fresh")).toBe(DETECT_PNPM);
    expect(run(INSTALL_SCRIPT, ws, "pnpm")).toBe(0);
    const pnpmCall = readFileSync(calls, "utf8").trim();
    expect(pnpmCall).toContain("pnpm install --frozen-lockfile");
    expect(pnpmCall).toContain("--config.manage-package-manager-versions=false");
    expect(pnpmCall).toContain("--config.pm-on-fail=ignore");
    expect(pnpmCall).toContain(`--config.store-dir=${ws}/node_modules/.pnpm-store`);
    expect(pnpmCall).toContain(`--config.cache-dir=${ws}/node_modules/.pnpm-cache`);
    expect(readFileSync(path.join(ws, "node_modules/.fx-lockhash"), "utf8")).toMatch(/^pnpm:[0-9a-f]{64}$/);
    // The marker counts on a resumed workspace only.
    expect(run(DETECT_SCRIPT, ws, "resume")).toBe(DETECT_SKIP);
    expect(run(DETECT_SCRIPT, ws, "fresh")).toBe(DETECT_PNPM);
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: 9\nchanged: true\n");
    expect(run(DETECT_SCRIPT, ws, "resume")).toBe(DETECT_PNPM);
    // npm: `npm ci`, never `npm install`.
    const ws2 = tmp();
    writeFileSync(path.join(ws2, "package-lock.json"), "{}");
    expect(run(INSTALL_SCRIPT, ws2, "npm")).toBe(0);
    const npmCall = readFileSync(calls, "utf8").trim().split("\n").at(-1)!;
    expect(npmCall).toContain("npm ci");
    expect(npmCall).toContain(`--cache ${ws2}/node_modules/.npm-cache`);
    // An unknown manager is refused, and a failing install leaves no marker.
    expect(run(INSTALL_SCRIPT, ws2, "yarn")).toBe(2);
    const ws3 = tmp();
    writeFileSync(path.join(ws3, "pnpm-lock.yaml"), "x: 1\n");
    writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nexit 3\n");
    expect(run(INSTALL_SCRIPT, ws3, "pnpm")).toBe(3);
    expect(() => readFileSync(path.join(ws3, "node_modules/.fx-lockhash"))).toThrow();
  });

  it("a lockfile over the size bound is not read or installed from", () => {
    const ws = tmp();
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), Buffer.alloc(MAX_LOCKFILE_BYTES + 1, 97));
    expect(detect(ws)).toBe(DETECT_TOO_BIG);
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), Buffer.alloc(MAX_LOCKFILE_BYTES, 97));
    expect(detect(ws)).toBe(DETECT_PNPM);
  });

  it("writes nothing but under the workspace's node_modules: no home, no absolute path other than the workspace", () => {
    for (const script of [DETECT_SCRIPT, INSTALL_SCRIPT]) {
      expect(script).not.toMatch(/\$HOME|~|\/tmp|\/usr|\/opt|\/root/);
    }
  });
});

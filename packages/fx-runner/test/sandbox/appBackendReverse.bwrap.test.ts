import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentHandle } from "@fulcrumaxe/runner-protocol";
import { createClaudeKit } from "../../src/engines/claude/kit.js";
import { cleanEnv } from "../../src/job/cleanEnv.js";
import { createHostSandbox, type InterruptibleRuntime } from "../../src/sandbox/hostSandbox.js";
import type { SandboxHandle } from "../../src/sandbox/port.js";
import { bwrapArgs, probeSettings } from "../../src/sandbox/probe.js";
import { pinFixture } from "../helpers/pinFixture.js";
import { checkCanLaunch } from "../helpers/bwrapProbe.js";
import { testLaunch } from "../helpers/launch.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { retryingSync } from "../helpers/bwrapRetry.js";

/**
 * Forge FA-12b2, S-14: the other direction. An app backend's `data/` and `bundle-*` live under the runner's state directory, and the engine's agent job and its check run untrusted repository code on the same
 * machine. Neither may read them. Each is run under real bubblewrap (the agent's translation of its settings, and the check's launch from `HostSandbox.checkLaunch`), reading the planted canaries by their
 * host paths; a control beside each proves the reader works (the same read of a workspace file succeeds, and the same agent view with the state directory not denied reads the canary).
 */
const BWRAP = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => existsSync(candidate));
const usable = process.platform === "linux" && BWRAP !== undefined && checkCanLaunch(BWRAP);
const MARK = "FX-APPBACKEND-S14-CANARY";

let root: string;
let workspace: string;
let stateDir: string;
let home: string;
let binaryDir: string;
let handle: SandboxHandle;
let away: string | undefined;
let host: ReturnType<typeof createHostSandbox>;
const targets: string[] = [];
const kit = createClaudeKit(spawn, { launch: testLaunch() });
const isDir = (target: string): boolean => existsSync(target) && statSync(target).isDirectory();
const SEARCH = "/run/current-system/sw/bin:/usr/bin:/bin";

function checkRead(file: string) {
  const launch = host.checkLaunch(handle, ["cat", file], false);
  if (launch === undefined || "refused" in launch) throw new Error("no launch");
  return kit.installCapture!(launch.tool, launch.args, launch.env, workspace, 20_000, 4096, undefined, launch.feed);
}
const agentRead = (file: string, settings: Record<string, unknown>) => retryingSync([...bwrapArgs(settings, isDir), "--", "cat", file], (a) => spawnSync(BWRAP!, a, { encoding: "utf8", env: { PATH: SEARCH } }));

describe.skipIf(!usable)("S-14: an agent job and its check cannot read an app backend's data or bundle", () => {
  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpRoot(), "appbackend-s14-"));
    home = path.join(root, "home");
    workspace = path.join(home, ".cache", "fx-runner", "workspaces", "run-1");
    const tempRoot = path.join(home, ".cache", "fx-runner", "tmp");
    stateDir = path.join(home, ".fx-runner");
    binaryDir = path.join(root, "bin");
    for (const dir of [workspace, tempRoot, stateDir, binaryDir]) mkdirSync(dir, { recursive: true });
    const install = path.join(stateDir, "app-backends", "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f");
    for (const file of [path.join(install, "data", "notes.db"), path.join(install, "bundle-1", "server-dist", "index.cjs"), path.join(install, "runner.json")]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, MARK);
      targets.push(file);
    }
    writeFileSync(path.join(workspace, "readable.txt"), "workspace-ok");
    const git = (...args: string[]): string => execFileSync("git", ["-C", workspace, "-c", "user.email=a@b", "-c", "user.name=a", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    pinFixture(workspace);
    const runtime = { start: async () => ({ handle: { runId: "r1", done: Promise.resolve({ status: "done" }) } as unknown as AgentHandle }), stop: async () => undefined } as unknown as InterruptibleRuntime;
    host = createHostSandbox({ credentials: { mode: "subscription" }, makeRuntime: () => runtime, home, stateDir, binaryDir, tempRoot, workspaceRoot: path.dirname(workspace), packageStoreRoot: path.join(home, ".cache", "fx-runner", "pnpm-store") });
    handle = await host.createSandbox({ sandboxName: "rn-r1", retention: { persistent: false }, timeoutMs: 600_000 });
    const started = host.startDetached(handle, { runId: "r1", role: "executor", roleCard: "x", prompt: "p", model: "sonnet", capUsd: 0, workdir: workspace, networkPolicy: [], env: cleanEnv({ mode: "subscription" }), onEvent: () => undefined } as never);
    await started.hookFired.catch(() => undefined);
  });
  afterAll(async () => {
    await host?.deleteSandbox(handle);
    rmSync(root, { recursive: true, force: true });
    if (away !== undefined) rmSync(away, { recursive: true, force: true });
  });

  it("the check reads its own workspace (control) and none of the backend's files", async () => {
    const control = await checkRead(path.join(workspace, "readable.txt"));
    expect(control.code).toBe(0);
    expect(control.tail).toContain("workspace-ok");
    for (const file of targets) {
      const out = await checkRead(file);
      expect(out.code, file).not.toBe(0);
      expect(out.tail).not.toContain(MARK);
    }
  });

  it("the agent's sandbox cannot read them, whether the state directory is under the home directory or set elsewhere; with it not denied the same read works (control)", () => {
    // Outside every temp directory (all of them are denied), as a state directory set by FX_RUNNER_HOME may be.
    const elsewhere = path.join(mkdtempSync(path.join(process.cwd(), ".s14-")), ".fx-runner");
    away = path.dirname(elsewhere);
    const moved = path.join(elsewhere, "app-backends", "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", "data", "notes.db");
    mkdirSync(path.dirname(moved), { recursive: true });
    writeFileSync(moved, MARK);
    const cases: Array<[string, string]> = [...targets.map((file): [string, string] => [file, stateDir]), [moved, elsewhere]];
    for (const [file, state] of cases) {
      const settings = probeSettings({ platform: "linux", home, stateDir: state, binaryDir });
      const open = JSON.parse(JSON.stringify(settings)) as { filesystem: { denyRead: string[] } };
      open.filesystem.denyRead = open.filesystem.denyRead.filter((entry) => entry !== state && !state.startsWith(`${entry}/`));
      expect(agentRead(file, open as unknown as Record<string, unknown>).stdout, `control ${file}`).toBe(MARK);
      const closed = agentRead(file, settings);
      expect(closed.stdout, file).not.toContain(MARK);
      expect(closed.status, file).not.toBe(0);
    }
  });
});

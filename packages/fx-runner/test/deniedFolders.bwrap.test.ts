import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentHandle } from "@fulcrumaxe/runner-protocol";
import { cleanEnv } from "../src/job/cleanEnv.js";
import { createHostSandbox, type InterruptibleRuntime } from "../src/sandbox/hostSandbox.js";
import { bwrapArgs } from "../src/sandbox/probe.js";
import { sandboxSettings } from "../src/sandbox/sandboxSettings.js";
import { resolveToolchain, toolchainPathDirs, toolchainReadPaths } from "../src/sandbox/toolchain.js";
import { checkCanLaunch } from "./helpers/bwrapProbe.js";
import { retryingSync } from "./helpers/bwrapRetry.js";

/**
 * Real bubblewrap: a job cannot read the home directory or a non-system top-level folder. The made-up tree stands inside the package, so nothing hides it but the rules under
 * test; its `srv` stands in for a top-level data folder.
 */
const BWRAP = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => existsSync(candidate));
const usable = BWRAP !== undefined && checkCanLaunch(BWRAP);

let root: string;
let realHome: string;
let home: string;
let workspace: string;
let tempRoot: string;
let srv: string;

describe.skipIf(!usable)("folders a job may not read", () => {
  beforeAll(() => {
    root = mkdtempSync(path.join(process.cwd(), ".fx-deny-"));
    realHome = path.join(root, "var-home", "made-up");
    home = path.join(root, "home-link");
    srv = path.join(root, "srv");
    for (const dir of [path.join(realHome, "beside"), path.join(realHome, ".ssh"), path.join(srv, "neighbour"), path.join(srv, "named"), path.join(root, "bin")]) mkdirSync(dir, { recursive: true });
    symlinkSync(realHome, home);
    workspace = path.join(home, ".cache", "ws", "run-1");
    tempRoot = path.join(home, ".cache", "tmp");
    for (const dir of [workspace, path.join(tempRoot, "run-1"), path.join(home, ".fx-runner")]) mkdirSync(dir, { recursive: true });
    for (const file of [path.join(realHome, "beside", "notes"), path.join(realHome, ".ssh", "id"), path.join(srv, "neighbour", "notes"), path.join(srv, "neighbour", ".env"), path.join(srv, "named", "data"), path.join(workspace, "mine")]) writeFileSync(file, "made up\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const readable = (files: string[], extra: Partial<Parameters<typeof sandboxSettings>[0]> = {}): string[] => {
    const block = sandboxSettings({ workspace, tempDir: path.join(tempRoot, "run-1"), home, stateDir: path.join(home, ".fx-runner"), binaryDir: path.join(root, "bin"), workspaceRoot: path.dirname(workspace), tempRoot, topLevelDirs: [srv], ...extra });
    const args = bwrapArgs(block, existsSync);
    const script = files.map((file) => `cat "${file}" >/dev/null 2>&1 && echo "${file}"`).join("; ");
    const out = retryingSync([...args, "--", "/bin/sh", "-c", `${script}; true`], (a) => spawnSync(BWRAP!, a, { encoding: "utf8", timeout: 20_000 }));
    expect(out.stderr).toBe("");
    return out.stdout.split("\n").filter(Boolean);
  };

  it("closes a project beside it under the home directory (by the link and by the real path), and one in a top-level folder with its .env", () => {
    const closed = [path.join(home, "beside", "notes"), path.join(realHome, "beside", "notes"), path.join(realHome, ".ssh", "id"), path.join(srv, "neighbour", "notes"), path.join(srv, "neighbour", ".env")];
    expect(readable([path.join(workspace, "mine"), ...closed])).toEqual([path.join(workspace, "mine")]);
  });

  it("control: without the top-level list the folder outside home is readable", () => {
    expect(readable([path.join(srv, "neighbour", ".env")], { topLevelDirs: [] })).toEqual([path.join(srv, "neighbour", ".env")]);
  });

  it("a folder the settings name stays readable, and only it", () => {
    // The builder's grants refuse anything under the home directory, and the made-up `srv` stands outside the made-up home.
    expect(readable([path.join(srv, "named", "data"), path.join(srv, "neighbour", "notes")], { allowanceReadPaths: [path.join(srv, "named")] })).toEqual([path.join(srv, "named", "data")]);
  });

  it("the runner's own folders still work when they lie under a denied top-level folder (a cache on /mnt or /media)", () => {
    // `var-home` plays the denied mount: the home, the workspace and the temp directory are all under it.
    const denied = [path.join(root, "var-home"), srv];
    const block = sandboxSettings({ workspace, tempDir: path.join(tempRoot, "run-1"), home, stateDir: path.join(home, ".fx-runner"), binaryDir: path.join(root, "bin"), workspaceRoot: path.dirname(workspace), tempRoot, topLevelDirs: denied });
    const script = `cat "${path.join(workspace, "mine")}" >/dev/null && echo ok > "${path.join(workspace, "written")}" && test -w "${path.join(tempRoot, "run-1")}" && echo works; cat "${path.join(realHome, "beside", "notes")}" 2>/dev/null; true`;
    const out = retryingSync([...bwrapArgs(block, existsSync), "--", "/bin/sh", "-c", script], (a) => spawnSync(BWRAP!, a, { encoding: "utf8", timeout: 20_000 }));
    expect(`${out.stderr}${out.stdout}`).toBe("works\n");
  });

  it("node, pnpm and the Nix store still work in the check step, with this machine's own top-level folders denied", async () => {
    const binaryDir = path.join(root, "bin");
    const stateDir = path.join(home, ".fx-runner");
    const searchPath = cleanEnv({ mode: "subscription" }).PATH ?? "";
    const toolchain = resolveToolchain(searchPath, { home, stateDir, binaryDir });
    const runtime = { start: async () => ({ handle: { runId: "r1", done: Promise.resolve({ status: "done" }) } as unknown as AgentHandle }), stop: async () => undefined } as unknown as InterruptibleRuntime;
    const envOptions = { extraPathDirs: toolchainPathDirs(toolchain) };
    const host = createHostSandbox({ credentials: { mode: "subscription" }, envOptions, makeRuntime: () => runtime, home, stateDir, binaryDir, tempRoot, workspaceRoot: path.dirname(workspace), toolchainReadPaths: toolchainReadPaths(toolchain) });
    const handle = await host.createSandbox({ sandboxName: "rn-r1", retention: { persistent: false }, timeoutMs: 600_000 });
    await host.startDetached(handle, { runId: "r1", role: "executor", roleCard: "x", prompt: "p", model: "sonnet", capUsd: 0, workdir: workspace, networkPolicy: [], env: cleanEnv({ mode: "subscription" }, envOptions), onEvent: () => undefined } as never).hookFired.catch(() => undefined);
    writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "made-up", private: true, scripts: { build: "node -e \"require('fs').writeFileSync('built', process.version)\"" } }));
    const nix = existsSync("/nix/store") ? " && ls /nix/store >/dev/null && echo nix-ok" : "";
    const launch = host.checkLaunch(handle, ["sh", "-c", `pnpm --version && pnpm run build && test -s built && echo build-ok${nix}`], false);
    if (launch === undefined || "refused" in launch) throw new Error("no launch");
    const filter = path.join(root, "filter");
    writeFileSync(filter, launch.feed!);
    const out = retryingSync(launch.args, (a) => {
      const fd = openSync(filter, "r");
      try {
        return spawnSync(launch.tool, a, { env: launch.env, cwd: workspace, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe", fd] });
      } finally {
        closeSync(fd);
      }
    });
    await host.deleteSandbox(handle);
    expect(`${out.status} ${out.stderr} ${out.stdout}`).toMatch(/^0 /);
    expect(out.stdout).toContain("build-ok");
    if (existsSync("/nix/store")) expect(out.stdout).toContain("nix-ok");
  });
});

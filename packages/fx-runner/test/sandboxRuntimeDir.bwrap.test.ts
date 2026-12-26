import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bwrapArgs } from "../src/sandbox/probe.js";
import { USER_RUNTIME_DENY_ROOT, sandboxSettings } from "../src/sandbox/sandboxSettings.js";
import { bwrapCanCreateNamespaces } from "./helpers/bwrapProbe.js";
import { tmpRoot } from "./helpers/tmpRoot.js";
import { retryingSync } from "./helpers/bwrapRetry.js";

/**
 * PH-4.1 F2 with real bubblewrap. A standard-tier engine session keeps its repo token under the per-user runtime directory, owned by the uid a job's
 * shell runs as. The rules come from the one builder, are translated by the probe's own translation, and a command run for real inside them must not
 * be able to read a file planted where the engine session writes its token. The control reads the same file with no sandbox rules.
 */
const BWRAP = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => existsSync(candidate));
const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const runtimeDir = uid === undefined ? undefined : path.join(USER_RUNTIME_DENY_ROOT, String(uid));
const usable = BWRAP !== undefined && runtimeDir !== undefined && existsSync(runtimeDir) && bwrapCanCreateNamespaces(BWRAP);
if (!usable) console.info("[skip] sandboxRuntimeDir.bwrap: no usable bubblewrap or no per-user runtime directory here; the settings are proved in sandboxSettings.test");

const CANARY = "FX-PH41-F2-CANARY-7f1c9d";
let root: string;
let planted: string;
let sessionDir: string;
let settings: Record<string, unknown>;

function inSandbox(script: string): { code: number | null; stdout: string; stderr: string } {
  const args = [...bwrapArgs(settings, (target) => existsSync(target) && statSync(target).isDirectory(), (target) => existsSync(target) && statSync(target).isFile()), "--", "/bin/sh", "-c", script];
  const out = retryingSync(args, (a) => spawnSync(BWRAP!, a, { env: { PATH: "/run/current-system/sw/bin:/usr/bin:/bin", HOME: path.join(root, "home") }, encoding: "utf8", timeout: 20_000 }));
  return { code: out.status, stdout: out.stdout, stderr: out.stderr };
}

describe.skipIf(!usable)("PH-4.1 F2: the per-user runtime directory in a real bubblewrap sandbox", () => {
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpRoot(), "ph41f2-bwrap-"));
    const home = path.join(root, "home");
    const workspace = path.join(home, ".cache", "fx-runner", "workspaces", "run-1");
    const tempDir = path.join(home, ".cache", "fx-runner", "tmp", "rn-1");
    for (const dir of [workspace, tempDir, path.join(home, ".fx-runner"), path.join(root, "bin")]) mkdirSync(dir, { recursive: true });
    sessionDir = path.join(runtimeDir!, `fx-engine-session-ph41f2-${process.pid}`);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    planted = path.join(sessionDir, "repo-token");
    writeFileSync(planted, CANARY, { mode: 0o600 });
    settings = sandboxSettings({
      workspace, tempDir, home, stateDir: path.join(home, ".fx-runner"), binaryDir: path.join(root, "bin"),
      workspaceRoot: path.dirname(workspace), tempRoot: path.dirname(tempDir),
    });
  });
  afterAll(() => {
    if (sessionDir !== undefined) rmSync(sessionDir, { recursive: true, force: true });
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  });

  it("control: the planted file is readable outside the sandbox", () => {
    const out = spawnSync("/bin/sh", ["-c", `cat '${planted}'`], { encoding: "utf8" });
    expect(out.stdout).toBe(CANARY);
  });

  it("a sandboxed shell cannot cat the engine session's token file, nor list the runtime tree", () => {
    const cat = inSandbox(`cat '${planted}'`);
    expect(cat.stdout).not.toContain(CANARY);
    expect(cat.code).not.toBe(0);
    const list = inSandbox(`ls '${sessionDir}' 2>&1; ls '${runtimeDir}' 2>&1`);
    expect(list.stdout).not.toContain(CANARY);
    expect(list.stdout).toContain("No such file or directory");
    expect(list.stdout).not.toMatch(/^repo-token$/m);
  });

  it("control: with the runtime tree taken out of the deny list the same shell reads it, so the test above is the deny's doing", () => {
    const fs = settings.filesystem as { denyRead: string[] };
    const saved = settings;
    settings = { ...saved, filesystem: { ...fs, denyRead: fs.denyRead.filter((entry) => entry !== USER_RUNTIME_DENY_ROOT && !entry.startsWith(`${USER_RUNTIME_DENY_ROOT}/`) && entry !== realpathSync(USER_RUNTIME_DENY_ROOT)) } };
    try {
      expect(inSandbox(`cat '${planted}'`).stdout).toBe(CANARY);
    } finally {
      settings = saved;
    }
  });
});

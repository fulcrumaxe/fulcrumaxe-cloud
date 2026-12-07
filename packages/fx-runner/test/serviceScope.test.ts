import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GitCapture } from "../src/daemon/git.js";
import { createScopeControl, ScopeUnreadable } from "../src/sandbox/serviceScope.js";

/** Forge FA-13e (FU-637): the scope's frozen scan and its fail-closed process list, on a directory laid out like a cgroup. The real kernel's answer is in supervisor.bwrap.test.ts. */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(path.join(root, "fx", "u"), 0o700);
    } catch {
      // the directory may be gone
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function rig(events = "populated 1\nfrozen 1\n", procs = "12\n13\nnot-a-pid\n") {
  const root = mkdtempSync(path.join(os.tmpdir(), "fxscope-"));
  roots.push(root);
  const dir = path.join(root, "fx", "u");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "cgroup.freeze"), "0");
  writeFileSync(path.join(dir, "cgroup.events"), events);
  writeFileSync(path.join(dir, "cgroup.procs"), procs);
  const capture: GitCapture = async () => ({ code: 0, stdout: "ControlGroup=/fx/u\n", stderr: "", timedOut: false });
  const scope = createScopeControl({ systemctl: "/t/systemctl", runtimeDir: "/run/user/1000", capture, cgroupRoot: root });
  return { dir, scope, freeze: () => readFileSync(path.join(dir, "cgroup.freeze"), "utf8"), capture };
}

describe("a frozen scan of the scope", () => {
  it("freezes before the scan, hands it the processes read after the freeze, and thaws after", async () => {
    const { scope, freeze } = rig();
    let during = "";
    const out = await scope.scanFrozen("u", 1_000, async (pids) => ((during = freeze()), pids));
    expect(out).toEqual({ blind: false, value: [12, 13] });
    expect(during).toBe("1");
    expect(freeze()).toBe("0");
  });
  it("thaws when the scan throws, and counts that as blind", async () => {
    const { scope, freeze } = rig();
    expect(await scope.scanFrozen("u", 1_000, async () => Promise.reject(new Error("walk")))).toEqual({ blind: true });
    expect(freeze()).toBe("0");
  });
  it("is blind, and thawed, when the freeze never takes hold within the deadline", async () => {
    const { scope, freeze } = rig("populated 1\nfrozen 0\n");
    const began = Date.now();
    expect(await scope.scanFrozen("u", 150, async () => 1)).toEqual({ blind: true });
    expect(Date.now() - began).toBeLessThan(1_500);
    expect(freeze()).toBe("0");
  });
  it("is blind, and thawed, when the scan outlasts the deadline", async () => {
    const { scope, freeze } = rig();
    const began = Date.now();
    expect(await scope.scanFrozen("u", 150, () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 800)))).toEqual({ blind: true });
    expect(Date.now() - began).toBeLessThan(700);
    expect(freeze()).toBe("0");
  });
  it("is blind, and thawed, when the process list cannot be read, and when the freeze file cannot be written", async () => {
    const unreadable = rig();
    rmSync(path.join(unreadable.dir, "cgroup.procs"));
    mkdirSync(path.join(unreadable.dir, "cgroup.procs"));
    expect(await unreadable.scope.scanFrozen("u", 1_000, async () => 1)).toEqual({ blind: true });
    expect(unreadable.freeze()).toBe("0");
    const stuck = rig();
    rmSync(path.join(stuck.dir, "cgroup.freeze"));
    mkdirSync(path.join(stuck.dir, "cgroup.freeze"));
    expect(await stuck.scope.scanFrozen("u", 1_000, async () => 1)).toEqual({ blind: true });
  });
  it("scans a scope that is gone with no processes, and freezes nothing", async () => {
    const { scope } = rig();
    const gone = createScopeControl({ systemctl: "/t/systemctl", runtimeDir: "/run/user/1000", capture: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }), cgroupRoot: "/nonexistent" });
    expect(await gone.scanFrozen("u", 100, async (pids) => pids)).toEqual({ blind: false, value: [] });
    expect(await scope.procs("u")).toEqual([12, 13]);
  });
});

describe("the process list fails closed", () => {
  it("answers [] for a scope that is gone and throws for a cgroup.procs that cannot be read", async () => {
    const { dir, scope } = rig();
    const gone = createScopeControl({ systemctl: "/t/systemctl", runtimeDir: "/run/user/1000", capture: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }), cgroupRoot: dir });
    expect(await gone.procs("u")).toEqual([]);
    rmSync(path.join(dir, "cgroup.procs"));
    mkdirSync(path.join(dir, "cgroup.procs"));
    await expect(scope.procs("u")).rejects.toBeInstanceOf(ScopeUnreadable);
  });
});

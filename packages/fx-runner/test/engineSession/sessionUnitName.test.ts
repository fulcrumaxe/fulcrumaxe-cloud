import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hostMayUseUnit } from "../../src/engineSession/legacyScope.js";
import { saveBridgeSettings } from "../../src/engineBridge/settings.js";
import { createStandardSessionParts, engineSessionUnit, type StandardSessionDeps } from "../../src/engineSession/standardTier.js";
import { engineHostUnit } from "../../src/engineHost/supervisor.js";

const XDG = "/run/user/1000";
const TOKEN_DIR = `${XDG}/fx-engine-session/fx-engine-77`;
const LEGACY = "fx-engine-host-77.scope";
const NEW = "fx-engine-session-77.scope";

/** A systemd that knows a set of scopes; `kill` ends one. Records every call. */
function world(over: { active: string[]; argvs?: Record<string, string[][] | undefined>; hostMayUse?: (unit: string) => boolean; noGuard?: boolean }) {
  const active = new Set(over.active);
  const calls: string[][] = [];
  const deps = {
    guest: { jobsRoot: "/nonexistent-jobs-root", uid: 1000, scope: { tools: { systemctl: "systemctl" }, runtimeDir: XDG } },
    xdgRuntimeDir: XDG,
    sleep: async () => undefined,
    ...(over.noGuard === true ? {} : { hostMayUse: over.hostMayUse ?? (() => false) }),
    scopeArgvs: (group: string) => over.argvs?.[group],
    capture: async (_c: string, args: readonly string[]) => {
      calls.push([...args]);
      const unit = args.find((a) => a.endsWith(".scope")) ?? "";
      if (args.includes("kill")) active.delete(unit);
      if (args.includes("show")) return { code: 0, stdout: `ActiveState=${active.has(unit) ? "active" : "inactive"}\nControlGroup=/cg/${unit}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  } as unknown as StandardSessionDeps;
  const killed = (): string[] => calls.filter((c) => c.includes("kill")).map((c) => c.find((a) => a.endsWith(".scope")) ?? "");
  return { parts: createStandardSessionParts(deps), killed, active };
}

describe("an engine session's scope is not the host mode's scope", () => {
  it("the two names differ for every repo id, and each says what it is", () => {
    for (const id of [1, 77, "4242"]) {
      expect(engineSessionUnit(id)).not.toBe(engineHostUnit(id));
      expect(engineSessionUnit(id)).toBe(`fx-engine-session-${id}`);
      expect(engineHostUnit(id)).toBe(`fx-engine-host-${id}`);
    }
  });

  it("the session tier asks systemd about its own scope, never the host's", async () => {
    const w = world({ active: [NEW] });
    expect(await w.parts.state("fx-engine-77")).toBe("running");
  });
});

describe("a session holder an earlier build left in the host mode's scope name", () => {
  const holder = [["/usr/bin/bwrap", "--ro-bind", TOKEN_DIR, TOKEN_DIR, "--", "sleep", "infinity"]];

  it("is ended by the session's stop when its processes show it is this session's holder", async () => {
    const w = world({ active: [LEGACY, NEW], argvs: { [`/cg/${LEGACY}`]: holder } });
    await w.parts.port.stop("fx-engine-77");
    expect(w.killed()).toEqual([LEGACY, NEW]);
    expect(w.active.size).toBe(0);
  });

  it("is ended by a resume or a delete too, before the new scope", async () => {
    const w = world({ active: [LEGACY], argvs: { [`/cg/${LEGACY}`]: holder } });
    await w.parts.port.delete("fx-engine-77");
    expect(w.killed()).toEqual([LEGACY]);
  });

  it("is left alone when a host-mode host may be using the name", async () => {
    const w = world({ active: [LEGACY, NEW], argvs: { [`/cg/${LEGACY}`]: holder }, hostMayUse: () => true });
    await w.parts.port.stop("fx-engine-77");
    expect(w.killed()).toEqual([NEW]);
    expect(w.active.has(LEGACY)).toBe(true);
  });

  it("is left alone when its processes are not shown to be a session holder (a host's claude, or an unreadable cgroup)", async () => {
    for (const argvs of [[["claude", "-p", "--input-format", "stream-json"]], [["/usr/bin/bwrap", "--ro-bind", `${XDG}/fx-engine-session/fx-engine-78`, `${XDG}/fx-engine-session/fx-engine-78`]], [], undefined]) {
      const w = world({ active: [LEGACY, NEW], argvs: { [`/cg/${LEGACY}`]: argvs } });
      await w.parts.port.stop("fx-engine-77");
      expect(w.killed()).toEqual([NEW]);
      expect(w.active.has(LEGACY)).toBe(true);
    }
  });

  it("is not looked at when no guard for the host mode is wired", async () => {
    const w = world({ active: [LEGACY, NEW], argvs: { [`/cg/${LEGACY}`]: holder }, noGuard: true });
    await w.parts.port.stop("fx-engine-77");
    expect(w.killed()).toEqual([NEW]);
  });

  it("is left alone when nothing is running under the old name", async () => {
    const w = world({ active: [NEW] });
    await w.parts.port.stop("fx-engine-77");
    expect(w.killed()).toEqual([NEW]);
  });
});

const kill = (alive: number[]) => (pid: number) => {
  if (!alive.includes(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
  return true;
};

describe("hostMayUseUnit (the runner's guard for the legacy scope)", () => {
  it("says true whenever it cannot look: no uid, no home, or no bridge options", () => {
    expect(hostMayUseUnit({ uid: undefined, kill: kill([]), home: "/h", stateDirOverride: "/nonexistent-state" } as never, LEGACY)).toBe(true);
    expect(hostMayUseUnit({ uid: 1000, kill: kill([]), home: undefined, stateDirOverride: undefined } as never, LEGACY)).toBe(true);
    expect(hostMayUseUnit({ uid: 1000, kill: kill([]), home: undefined, stateDirOverride: undefined } as never, LEGACY)).toBe(true);
  });
  it("says true when the state directory cannot be read as a safe one", () => {
    expect(hostMayUseUnit({ uid: 1000, kill: kill([]), home: "/h", stateDirOverride: "relative/dir" } as never, LEGACY)).toBe(true);
  });
  it("says false when the state directory has no host handle", () => {
    expect(hostMayUseUnit({ uid: process.getuid?.() ?? 0, kill: kill([]), home: "/h", stateDirOverride: "/nonexistent-state-dir-for-test" } as never, LEGACY)).toBe(false);
  });
  it("reads a real handle: a live pid on that unit (or on none) says true; a gone pid or another unit says false", () => {
    const uid = process.getuid?.() ?? 0;
    const dir = mkdtempSync(path.join(os.tmpdir(), "fxr-hostmay-"));
    try {
      const host = { uid, kill: kill([process.pid]), home: "/h", stateDirOverride: dir } as never;
      const put = (o: object) => writeFileSync(path.join(dir, "engine-host.json"), JSON.stringify(o), { mode: 0o600 });
      put({ pid: process.pid, unit: LEGACY });
      expect(hostMayUseUnit(host, LEGACY)).toBe(true);
      put({ pid: process.pid });
      expect(hostMayUseUnit(host, LEGACY)).toBe(true);
      put({ pid: 999_999, unit: LEGACY });
      expect(hostMayUseUnit(host, LEGACY)).toBe(false);
      put({ pid: process.pid, unit: "fx-engine-host-78.scope" });
      expect(hostMayUseUnit(host, LEGACY)).toBe(false);
      writeFileSync(path.join(dir, "engine-host.json"), "not json", { mode: 0o600 });
      expect(hostMayUseUnit(host, LEGACY)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("with the runner's state directory (the run command's guard, bug 55)", () => {
    it("reads the one bridged repo's directory when no variable is set, and the variable still wins", () => {
      const uid = process.getuid?.() ?? 0;
      const base = mkdtempSync(path.join(os.tmpdir(), "fxr-hostmay-b-"));
      try {
        const runner = path.join(base, "runner");
        const bridged = path.join(base, "bridged");
        const explicit = path.join(base, "explicit");
        for (const d of [runner, bridged, explicit]) mkdirSync(d, { mode: 0o700 });
        const root = path.join(base, "root");
        mkdirSync(root);
        saveBridgeSettings(runner, [{ repo_gh_id: 1, full_name: "acme/one", state_dir: bridged, repo_root: root }]);
        writeFileSync(path.join(bridged, "engine-host.json"), JSON.stringify({ pid: process.pid, unit: LEGACY }), { mode: 0o600 });
        const host = (stateDirOverride: string | undefined) => ({ uid, kill: kill([process.pid]), home: path.join(base, "home"), stateDirOverride, runnerStateDir: runner }) as never;
        // the handle lives only in the bridged repo's directory: found there, not in the default one
        expect(hostMayUseUnit(host(undefined), LEGACY)).toBe(true);
        // the variable wins: its directory has no handle
        expect(hostMayUseUnit(host(explicit), LEGACY)).toBe(false);
        // without the runner's directory the old lookup is unchanged: the default directory under home has no handle
        expect(hostMayUseUnit({ uid, kill: kill([process.pid]), home: path.join(base, "home"), stateDirOverride: undefined } as never, LEGACY)).toBe(false);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });

    it("says true when several repos are bridged and nothing says which, and falls back to the default directory with none", () => {
      const uid = process.getuid?.() ?? 0;
      const base = mkdtempSync(path.join(os.tmpdir(), "fxr-hostmay-c-"));
      try {
        const runner = path.join(base, "runner");
        mkdirSync(runner, { mode: 0o700 });
        const repos = [1, 2].map((i) => {
          const state_dir = path.join(base, `s${i}`);
          const repo_root = path.join(base, `r${i}`);
          mkdirSync(state_dir, { mode: 0o700 });
          mkdirSync(repo_root);
          return { repo_gh_id: i, full_name: `acme/r${i}`, state_dir, repo_root };
        });
        const host = { uid, kill: kill([]), home: path.join(base, "home"), stateDirOverride: undefined, runnerStateDir: runner } as never;
        saveBridgeSettings(runner, repos);
        expect(hostMayUseUnit(host, LEGACY)).toBe(true);
        saveBridgeSettings(runner, []);
        expect(hostMayUseUnit(host, LEGACY)).toBe(false);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  });
});

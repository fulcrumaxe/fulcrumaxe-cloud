import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { engineHostCommand } from "../../src/commands/engineHost.js";
import { BRIDGE_SETTINGS_FILE, saveBridgeSettings, type BridgedRepo } from "../../src/engineBridge/settings.js";
import { writeHaltFile } from "../../src/engineBridge/halt.js";
import { tempDir } from "../helpers/tempTree.js";

const uid = process.getuid?.() ?? -1;
const deps = { platform: "linux", uid } as never;

/** A runner state dir, a home, and `n` bridged repos each with its own state dir and root. */
function world(n: number): { runner: string; home: string; repos: BridgedRepo[] } {
  const base = tempDir("fx-bug55-");
  const runner = path.join(base, "runner");
  const home = path.join(base, "home");
  mkdirSync(runner, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  const repos: BridgedRepo[] = [];
  for (let i = 1; i <= n; i++) {
    const state_dir = path.join(base, `state${i}`);
    const repo_root = path.join(base, `root${i}`);
    mkdirSync(state_dir, { mode: 0o700 });
    mkdirSync(repo_root);
    repos.push({ repo_gh_id: i, full_name: `acme/repo${i}`, state_dir, repo_root });
  }
  if (n > 0) saveBridgeSettings(runner, repos);
  return { runner, home, repos };
}

async function status(w: { runner: string; home: string }, override?: string, repo?: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = { out: (t: string) => out.push(t), err: (t: string) => err.push(t), stateDir: w.runner } as never;
  const code = await engineHostCommand(["status"], ctx, { engineStateDirOverride: override, repo, home: w.home, deps });
  return { code, out, err };
}

describe("bug 55: engine-host finds the bridged repo's state directory", () => {
  it("uses the bridge record when AUTONOMOUS_TEAM_STATE_DIR is unset, and status shows it", async () => {
    const w = world(1);
    writeHaltFile(w.repos[0]!.state_dir, { halted: true, halt_epoch: 3, at: "2026-11-16T10:00:00.000Z", local_stop: true }, uid);
    const r = await status(w);
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["Engine state: the bridged repo acme/repo1.", "Engine host: no host is recorded on this machine.", "Halt: halted by a local stop (epoch 3)."]);
    expect(r.err).toEqual([]);
  });

  it("an explicit AUTONOMOUS_TEAM_STATE_DIR wins over the record", async () => {
    const w = world(1);
    const other = path.join(path.dirname(w.runner), "explicit");
    mkdirSync(other, { mode: 0o700 });
    writeHaltFile(w.repos[0]!.state_dir, { halted: true, halt_epoch: 3, at: "2026-11-16T10:00:00.000Z" }, uid);
    const r = await status(w, other);
    expect(r.out).toEqual(["Engine state: from AUTONOMOUS_TEAM_STATE_DIR.", "Engine host: no host is recorded on this machine.", "Halt: not halted."]);
  });

  it("refuses when several repos are bridged and no variable says which, naming the way to choose", async () => {
    const w = world(2);
    await expect(status(w)).rejects.toThrow(/several repos are bridged.*--repo.*AUTONOMOUS_TEAM_STATE_DIR/);
    // the variable resolves the ambiguity
    expect((await status(w, w.repos[1]!.state_dir)).code).toBe(0);
  });

  it("falls back to the default directory with a note when the record is damaged", async () => {
    const w = world(0);
    writeFileSync(path.join(w.runner, BRIDGE_SETTINGS_FILE), "{ not json", { mode: 0o600 });
    const r = await status(w);
    expect(r.code).toBe(0);
    expect(r.err).toHaveLength(1);
    expect(r.err[0]).toMatch(/engine-bridge\.json could not be read safely/);
    expect(r.out[0]).toBe("Engine state: the engine's default directory (no bridged repo's directory was used).");
  });

  it("falls back with a note when the recorded state directory is a link", async () => {
    const w = world(1);
    const real = w.repos[0]!.state_dir;
    const link = path.join(path.dirname(real), "linked");
    symlinkSync(real, link);
    saveBridgeSettings(w.runner, [{ ...w.repos[0]!, state_dir: link }]);
    const r = await status(w);
    expect(r.err[0]).toMatch(/not a plain directory/);
    expect(r.out[0]).toMatch(/default directory/);
  });

  it("falls back with a note when the recorded path is not absolute, and says nothing with no record", async () => {
    const w = world(1);
    writeFileSync(path.join(w.runner, BRIDGE_SETTINGS_FILE), JSON.stringify({ version: 1, repos: [{ ...w.repos[0]!, state_dir: "relative/dir" }] }), { mode: 0o600 });
    expect((await status(w)).err).toHaveLength(1);
    const none = world(0);
    const r = await status(none);
    expect(r.err).toEqual([]);
    expect(r.out[0]).toMatch(/default directory/);
  });

  describe("--repo", () => {
    it("picks the named repo among several, whatever its place in the record", async () => {
      const w = world(3);
      writeHaltFile(w.repos[1]!.state_dir, { halted: true, halt_epoch: 7, at: "2026-11-16T10:00:00.000Z", local_stop: true }, uid);
      const r = await status(w, undefined, "acme/repo2");
      expect(r.code).toBe(0);
      expect(r.out).toEqual(["Engine state: the bridged repo acme/repo2.", "Engine host: no host is recorded on this machine.", "Halt: halted by a local stop (epoch 7)."]);
      const third = await status(w, undefined, "acme/repo3");
      expect(third.out).toEqual(["Engine state: the bridged repo acme/repo3.", "Engine host: no host is recorded on this machine.", "Halt: not halted."]);
    });

    it("matches the owner and name without regard to case, and with one bridged repo still selects it", async () => {
      const w = world(1);
      expect((await status(w, undefined, "ACME/Repo1")).out[0]).toBe("Engine state: the bridged repo acme/repo1.");
    });

    it("refuses a repo that is not bridged, with a fixed message that does not echo the value", async () => {
      const w = world(2);
      await expect(status(w, undefined, "acme/nope")).rejects.toThrow("no bridged repo matches --repo; fx-runner engine-bridge status lists the bridged repos");
      const none = world(0);
      await expect(status(none, undefined, "acme/repo1")).rejects.toThrow(/no bridged repo matches --repo/);
    });

    it("refuses a malformed value before it reads anything", async () => {
      const w = world(2);
      for (const bad of ["", "acme", "acme/", "/repo1", "acme/re po", "acme/repo1/extra", "-acme/repo1", "acme/../x", "acme/repo1\n", "ac_me/repo1"]) {
        await expect(status(w, undefined, bad)).rejects.toThrow(/--repo must be owner\/name/);
      }
    });

    it("an explicit AUTONOMOUS_TEAM_STATE_DIR still wins over --repo, even a repo that is not bridged", async () => {
      const w = world(2);
      const r = await status(w, w.repos[0]!.state_dir, "acme/repo2");
      expect(r.out[0]).toBe("Engine state: from AUTONOMOUS_TEAM_STATE_DIR.");
      expect((await status(w, w.repos[0]!.state_dir, "acme/unknown")).code).toBe(0);
    });

    it("refuses, rather than using the default directory, when the named repo's recorded directory is a link or the record is damaged", async () => {
      const w = world(2);
      const real = w.repos[1]!.state_dir;
      const link = path.join(path.dirname(real), "linked");
      symlinkSync(real, link);
      saveBridgeSettings(w.runner, [w.repos[0]!, { ...w.repos[1]!, state_dir: link }]);
      await expect(status(w, undefined, "acme/repo2")).rejects.toThrow(/not a plain directory/);
      writeFileSync(path.join(w.runner, BRIDGE_SETTINGS_FILE), "{ not json", { mode: 0o600 });
      await expect(status(w, undefined, "acme/repo1")).rejects.toThrow(/engine-bridge\.json could not be read safely/);
    });

    it("is accepted by the command line for each engine-host command and refused for others", async () => {
      const w = world(2);
      const out: string[] = [];
      const run = (argv: string[]) => runCli({ argv, home: w.home, stateDirOverride: w.runner, uid, stdout: (t) => out.push(t), stderr: () => undefined, engineHaltDeps: deps });
      expect(await run(["engine-host", "status", "--repo", "acme/repo2"])).toBe(0);
      expect(out.join("")).toContain("the bridged repo acme/repo2");
      expect(await run(["engine-host", "status", "--repo=acme/repo1"])).toBe(0);
      expect(await run(["engine-host", "status", "--repo"])).toBe(2);
      expect(await run(["pause", "--repo", "acme/repo1"])).toBe(2);
    });
  });
});

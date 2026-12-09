import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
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

async function status(w: { runner: string; home: string }, override?: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = { out: (t: string) => out.push(t), err: (t: string) => err.push(t), stateDir: w.runner } as never;
  const code = await engineHostCommand(["status"], ctx, { engineStateDirOverride: override, home: w.home, deps });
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
    await expect(status(w)).rejects.toThrow(/several repos are bridged.*set AUTONOMOUS_TEAM_STATE_DIR/);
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
});

import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { settingsFor } from "../src/engines/claude/settingsFile.js";
import { protectedPaths } from "../src/sandbox/sandboxSettings.js";
import { tempDir } from "./helpers/tempTree.js";

/**
 * Bug 135 part 2: the researcher's own spill directory (beside the workspaces, outside its scratch) is readable, through the settings file and through the read guard,
 * and nothing else outside the scratch is: not a sibling run's spill, not the directory they share. The guard script is run for real under /bin/sh.
 */
const SANDBOX = { enabled: true };

function rig() {
  const root = realpathSync(tempDir("researcher-spill-"));
  const ws = path.join(root, "workspaces", "run-1");
  const spills = path.join(root, "spill");
  const mine = path.join(spills, "run-1");
  const sibling = path.join(spills, "run-2");
  for (const d of [ws, mine, sibling]) mkdirSync(d, { recursive: true });
  for (const d of [ws, mine, sibling]) writeFileSync(path.join(d, "cut.txt"), "text");
  const list = protectedPaths({ home: path.join(root, "home"), stateDir: path.join(root, "home", ".fx-runner"), binaryDir: path.join(root, "bin") });
  const file = settingsFor("researcher", SANDBOX, ws, list, [], mine) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }; permissions: { allow: string[]; additionalDirectories?: string[] } };
  const command = file.hooks.PreToolUse[0]!.hooks[0]!.command;
  const decide = (target: string): number | null =>
    spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ session_id: "s", tool_name: "Read", tool_input: { file_path: target }, tool_use_id: "t" }), cwd: ws, timeout: 10_000 }).status;
  return { root, ws, spills, mine, sibling, file, decide };
}

describe("the researcher's spill directory", () => {
  it("is named in the settings file: a Read rule for it and an additional directory, and no other directory", () => {
    const { file, mine, spills } = rig();
    expect(file.permissions.allow).toEqual(expect.arrayContaining([`Read(//${mine.slice(1)}/**)`]));
    expect(file.permissions.additionalDirectories).toEqual([mine]);
    expect(file.permissions.allow.some((r) => r.includes(`${spills.slice(1)}/**`) || r === `Read(//${spills.slice(1)})`)).toBe(false);
  });

  it("is readable through the guard, its scratch still is, and a sibling's spill or the parent directory is refused", () => {
    const { ws, mine, sibling, spills, decide } = rig();
    expect(decide(path.join(mine, "cut.txt"))).toBe(0);
    expect(decide(path.join(ws, "cut.txt"))).toBe(0);
    expect(decide(path.join(sibling, "cut.txt"))).toBe(2);
    expect(decide(path.join(spills, "run-1x"))).toBe(2);
    expect(decide(spills)).toBe(2);
    expect(decide(path.join(mine, "..", "run-2", "cut.txt"))).toBe(2);
  });

  it("a job with no spill gets the plain shared guard: neither spill is readable", () => {
    const { ws, mine, root, decide: _unused } = rig();
    const list = protectedPaths({ home: path.join(root, "home"), stateDir: path.join(root, "home", ".fx-runner"), binaryDir: path.join(root, "bin") });
    const file = settingsFor("researcher", SANDBOX, ws, list) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    const command = file.hooks.PreToolUse[0]!.hooks[0]!.command;
    const status = spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ session_id: "s", tool_name: "Read", tool_input: { file_path: path.join(mine, "cut.txt") }, tool_use_id: "t" }), cwd: ws, timeout: 10_000 }).status;
    expect(status).toBe(2);
  });

  it("keeps the home deny when the protected list does not say which home it was built from (fail closed)", () => {
    const { ws } = rig();
    const file = settingsFor("researcher", SANDBOX, ws, { noAccess: [], noEdit: [] }) as { permissions: { deny: string[] } };
    expect(file.permissions.deny).toContain("Read(~/**)");
  });
});

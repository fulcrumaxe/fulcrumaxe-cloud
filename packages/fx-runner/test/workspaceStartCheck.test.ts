import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workspaceRefusal } from "../src/engines/claude/workspaceStartCheck.js";
import { GUEST_WORKSPACE_CHECK } from "../src/vm/sandboxd/guestRuntime.js";
import { engineFor, makeRig } from "./engines/claude/rig.js";
import { outcomeOf } from "../src/engines/claude/engine.js";
import { buildWorkspaceArchive } from "../src/daemon/vmArchive.js";
import { sendWorkspace } from "../src/vm/workspace/guestWorkspace.js";
import { fixtureRepo, hostDeps, localGuest } from "./vm/workspace/helpers.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]): void => void execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, stdio: "ignore" });

/** A clone as the runner makes one: from a bare mirror, borrowing its objects. */
function clone(): string {
  const root = mkdtempSync(path.join(tmpdir(), "fx-start-"));
  made.push(root);
  const source = path.join(root, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(path.join(source, "a.txt"), "a\n");
  git(source, "add", ".");
  git(source, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "a");
  const mirror = path.join(root, "mirror.git");
  git(root, "clone", "-q", "--bare", source, mirror);
  const workspace = path.join(root, "work");
  git(root, "clone", "-q", "--reference", mirror, mirror, workspace);
  return workspace;
}

const guestAccepts = (workspace: string): boolean => spawnSync("/bin/sh", ["-c", GUEST_WORKSPACE_CHECK, "fx-check", workspace]).status === 0;

/** Each leaves a working copy the check refuses. */
const CHANGES: ReadonlyArray<readonly [string, (ws: string) => void]> = [
  ["case 1", (ws) => writeFileSync(path.join(ws, ".git", "commondir"), "../elsewhere\n")],
  ["case 2", (ws) => appendFileSync(path.join(ws, ".git", "config"), '[filter "x"]\n\tclean = true\n')],
  ["case 3", (ws) => appendFileSync(path.join(ws, ".git", "config"), "[core] fsmonitor = true\n")],
  ["case 4", (ws) => appendFileSync(path.join(ws, ".git", "config"), '[remote "origin"]\n\turl = x \\\n')],
  ["case 5", (ws) => appendFileSync(path.join(ws, ".git", "config"), "[include]\n\tpath = ../x\n")],
  ["case 6", (ws) => writeFileSync(path.join(ws, ".git", "config.worktree"), "[core]\n")],
  ["case 7", (ws) => writeFileSync(path.join(ws, ".git", "hooks", "post-index-change"), "#!/bin/sh\n", { mode: 0o755 })],
  ["case 8", (ws) => (renameSync(path.join(ws, ".git"), path.join(ws, "kept")), writeFileSync(path.join(ws, ".git"), "gitdir: kept\n"))],
  ["case 9", (ws) => (renameSync(path.join(ws, ".git"), path.join(ws, "kept")), symlinkSync("kept", path.join(ws, ".git")))],
  ["case 10", (ws) => writeFileSync(path.join(ws, ".git", "HEAD"), "nothing\n")],
  ["case 11", (ws) => mkdirSync(path.join(ws, "dir", ".git"), { recursive: true })],
  ["case 12", (ws) => (renameSync(path.join(ws, ".git"), path.join(ws, "kept")), writeFileSync(path.join(ws, "HEAD"), "ref: refs/heads/main\n"))],
];

describe("the check of a working copy before the CLI starts in it", () => {
  it("accepts the runner's clone as a run leaves it, and a folder with no repository", () => {
    const ws = clone();
    expect(workspaceRefusal(ws)).toBeUndefined();
    writeFileSync(path.join(ws, ".git", "commondir"), ".\n");
    writeFileSync(path.join(ws, ".git", "config.worktree"), "");
    writeFileSync(path.join(ws, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
    expect(workspaceRefusal(ws)).toBeUndefined();
    expect(guestAccepts(ws)).toBe(true);
    writeFileSync(path.join(ws, ".git", "objects", "info", "alternates"), "");
    expect(workspaceRefusal(ws)).toBeUndefined();
    const empty =mkdtempSync(path.join(tmpdir(), "fx-empty-"));
    made.push(empty);
    expect(workspaceRefusal(empty)).toBeUndefined();
    expect(guestAccepts(empty)).toBe(true);
  });

  it("a guest accepts the copy its own unpack script builds, and not another value of what that script writes", async () => {
    const fx = fixtureRepo();
    const g = localGuest();
    await sendWorkspace(g.guest, await buildWorkspaceArchive(hostDeps(), fx.mirror, fx.commit), g.paths);
    expect(guestAccepts(g.paths.workspace)).toBe(true);
    const config = path.join(g.paths.workspace, ".git", "config");
    const built = readFileSync(config, "utf8");
    for (const other of [built.replace("name = fulcrumaxe", "name = someone"), built.replace("autocrlf = false", "autocrlf = true"), `${built}[user]\n\tsigningkey = k\n`]) {
      expect(other).not.toBe(built);
      writeFileSync(config, other);
      expect(guestAccepts(g.paths.workspace)).toBe(false);
    }
  });

  it.each(CHANGES)("refuses %s, on this machine and in a guest", (_name, change) => {
    const ws = clone();
    change(ws);
    expect(workspaceRefusal(ws)).toBeDefined();
    expect(guestAccepts(ws)).toBe(false);
  });

  it("the engine starts nothing in a refused copy, for a new session and for a resume", async () => {
    const rig = makeRig();
    const engine = engineFor(rig);
    const first = await engine.start(rig.startOptions());
    await outcomeOf(first.handle);
    mkdirSync(path.join(rig.workdir, ".git"), { recursive: true });
    writeFileSync(path.join(rig.workdir, ".git", "commondir"), "../x\n");
    const before = rig.fake.argv();
    await expect(engine.resume(first.handle, "sess-0001", "again")).rejects.toThrow(/working copy did not pass/);
    await expect(engine.start(rig.startOptions())).rejects.toThrow(/working copy did not pass/);
    expect(rig.fake.argv()).toEqual(before);
  });
});

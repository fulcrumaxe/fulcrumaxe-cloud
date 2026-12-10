import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isClaudeRuntimePath } from "../../src/setup/claudeRuntimePaths.js";
import { FINALIZE, UPDATE_COMMIT } from "../../src/setup/guestScripts.js";
import { workflowPolicy } from "../../src/setup/setupPolicy.js";
import { BundleRefused } from "../../src/vm/workspace/bundleHeader.js";
import { hostDeps } from "../vm/workspace/helpers.js";

/**
 * Claude Code's runtime files (memory, todos, transcripts) in the guest's work directory must never reach an install or update pull request. Layer one: the real FINALIZE and UPDATE_COMMIT scripts, run by `sh` over a
 * scratch repository, leave them out of the commit. Layer two: the host's bundle policy refuses a commit that holds one.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const ENV = { PATH: process.env["PATH"] ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const run = (cwd: string, cmd: string, args: string[]) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...ENV, HOME: cwd } });
const put = (root: string, rel: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};

const MEMORY = ".claude/projects/-home-fx-.cache-fx-runner-setup-guests-g-1-work/memory/a.md";

const OLD = ".claude/projects/-old/memory/a.md";

function rig(tracked = false) {
  const root = mkdtempSync(path.join(tmpdir(), "fx-claude-rt-"));
  dirs.push(root);
  const W = path.join(root, "setup-guests", "g-1", "work");
  const S = path.join(root, "setup-guests", "g-1", "stage");
  mkdirSync(W, { recursive: true });
  mkdirSync(path.join(S, "engine", "scripts", "coldstart-interview"), { recursive: true });
  mkdirSync(path.join(S, "state", "p", "coldstart"), { recursive: true });
  writeFileSync(path.join(S, "engine", "scripts", "coldstart-interview", "generate.py"), "import sys\nsys.exit(0)\n");
  writeFileSync(path.join(S, "state", "p", "coldstart", "answers.json"), "{}");
  writeFileSync(path.join(S, "plan.lst"), "");
  const g = (...a: string[]) => run(W, "git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a]);
  g("init", "-q", "-b", "main");
  put(W, "README.md", "hello\n");
  if (tracked) put(W, OLD, "old\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD").stdout.trim();
  put(W, ".autonomous-team/engine-install.json", "{}\n");
  put(W, ".claude/agents/x.md", "an agent\n");
  put(W, MEMORY, "memory\n");
  put(W, ".claude/projects/y/s.jsonl", "{}\n");
  put(W, ".claude/todos/t.json", "[]\n");
  put(W, ".claude/statsig/s", "s\n");
  put(W, ".claude/shell-snapshots/s.sh", "s\n");
  put(W, ".claude/session.jsonl", "{}\n");
  const exec = (script: string) => run(root, "sh", ["-c", script, "fx-setup", W, S, "9.9.9", "1700000000 +0000", base]);
  const committed = () => g("ls-tree", "-r", "--name-only", "HEAD").stdout.split("\n").filter((n) => n !== "");
  const changed = () => g("diff", "--name-only", base, "HEAD").stdout.split("\n").filter((n) => n !== "");
  return { exec, committed, changed };
}

describe.each([
  ["FINALIZE", FINALIZE],
  ["UPDATE_COMMIT", UPDATE_COMMIT],
])("%s and Claude Code's runtime files", (_name, script) => {
  it("a work tree holding .claude/projects/x/memory/a.md and the other runtime paths yields a commit without them, and keeps the engine's own files", () => {
    const r = rig();
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    const files = r.committed();
    expect(files).toEqual([".autonomous-team/engine-install.json", ".claude/agents/x.md", "README.md"]);
    expect(files.some(isClaudeRuntimePath)).toBe(false);
  });
});

describe.each([
  ["FINALIZE", FINALIZE],
  ["UPDATE_COMMIT", UPDATE_COMMIT],
])("%s on a base that already tracks a runtime file", (_name, script) => {
  it("leaves the tracked file untouched, drops the new ones, and the host policy accepts the result", () => {
    const r = rig(true);
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    expect(r.committed()).toEqual([".autonomous-team/engine-install.json", ".claude/agents/x.md", OLD, "README.md"]);
    expect(r.changed()).toEqual([".autonomous-team/engine-install.json", ".claude/agents/x.md"]);
  });
});

describe("isClaudeRuntimePath", () => {
  it.each([MEMORY, ".claude/projects", ".claude/todos/t.json", ".claude/statsig/x", ".claude/shell-snapshots/x.sh", ".claude/session.jsonl", ".Claude/Projects/x", ".claude/settings.local.json"])("%s is runtime", (p) => expect(isClaudeRuntimePath(p)).toBe(true));
  it.each([".claude/agents/x.md", ".claude/settings.json", ".claude/commands/a.md", "src/.claude/projects/x", "docs/projects/x.md", ".claude", ".claude/sub/x.jsonl", "x.jsonl"])("%s is not", (p) => expect(isClaudeRuntimePath(p)).toBe(false));
});

describe("the host refuses a bundle whose commit holds a runtime file", () => {
  const verdict = async (files: Record<string, string>, baseFiles: Record<string, string> = {}): Promise<string> => {
    const root = mkdtempSync(path.join(tmpdir(), "fx-claude-pol-"));
    dirs.push(root);
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a], { cwd: root, encoding: "utf8", env: { ...ENV, HOME: root } }).trim();
    git("init", "-q", "-b", "main");
    put(root, "README.md", "x\n");
    for (const [name, text] of Object.entries(baseFiles)) put(root, name, text);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    for (const [name, text] of Object.entries(files)) put(root, name, text);
    git("add", "-A");
    git("commit", "-q", "-m", "tip");
    const tip = git("rev-parse", "HEAD");
    try {
      await workflowPolicy(hostDeps().gitLarge)({ repo: root, base, tip });
      return "ok";
    } catch (error) {
      return `${(error as BundleRefused).code}/${(error as BundleRefused).detail}`;
    }
  };
  it("a base that already tracks a runtime file does not trip the policy while the commit leaves it alone", async () => {
    expect(await verdict({ ".autonomous-team/engine-install.json": "{}\n" }, { [OLD]: "old\n" })).toBe("ok");
    expect(await verdict({ [OLD]: "changed\n" }, { [OLD]: "old\n" })).toBe("bundle_tree/path");
  });
  it("a commit with .claude/projects/x/memory/a.md is refused as a path; one without it is not", async () => {
    expect(await verdict({ ".autonomous-team/engine-install.json": "{}\n", [MEMORY]: "m\n" })).toBe("bundle_tree/path");
    expect(await verdict({ ".autonomous-team/engine-install.json": "{}\n", ".claude/agents/x.md": "a\n" })).toBe("ok");
  });
});

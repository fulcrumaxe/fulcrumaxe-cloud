import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCloneCommand } from "../src/repoClone.js";
import { RESUME_CLEAN_SCRIPT, RESUME_SESSION_RE } from "../src/resumeClean.js";

const SID = "1111aaaa-2222-3333-4444-555566667777";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const put = (file: string, text = "x") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** A home, a managed folder, a system git config and a checkout cloned as the product clones one, all under one temporary directory. */
function world() {
  const root = mkdtempSync(path.join(tmpdir(), "fx-resume-"));
  dirs.push(root);
  const env = { PATH: process.env.PATH!, HOME: path.join(root, "seed-home"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b.invalid" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  const origin = path.join(root, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  put(path.join(origin, "kept.txt"), "one");
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "one");
  const home = path.join(root, "home");
  const work = path.join(home, "sandbox", "repo");
  // The product's own clone script, over a local URL in place of GitHub's.
  const clone = buildCloneCommand({ owner: "acme", name: "app" }, work);
  const args = clone.args.map((a) => (a === "https://github.com/acme/app.git" ? `file://${origin}` : a));
  mkdirSync(path.dirname(work), { recursive: true });
  execFileSync(clone.cmd, args, { env });
  git(work, "config", "remote.origin.url", "https://github.com/acme/app.git");
  const managed = path.join(root, "etc", "claude-code");
  const sysconf = path.join(root, "etc", "gitconfig");
  const run = (sid = SID) => spawnSync("sh", ["-c", RESUME_CLEAN_SCRIPT, "fx-resume-clean", work, sid, home, managed, sysconf, ""], { env: { PATH: env.PATH }, encoding: "utf8" });
  const config = () => git(work, "config", "--file", ".git/config", "--name-only", "--list").split("\n").filter(Boolean).sort();
  return { root, home, work, managed, sysconf, git, run, config };
}

describe("cleaning a kept sandbox before a resumed round", () => {
  it("leaves of Claude Code only the resumed conversation, and removes shell, git and npm settings", () => {
    const w = world();
    const project = path.join(w.home, ".claude", "projects", "-vercel-sandbox-repo");
    put(path.join(project, `${SID}.jsonl`), "the conversation");
    put(path.join(project, "other.jsonl"));
    put(path.join(project, "memory", "MEMORY.md"));
    put(path.join(project, SID, "tool-results", "big.txt"), "a saved result");
    symlinkSync(w.root, path.join(project, SID, "tool-results", "link"));
    put(path.join(w.home, ".claude", "projects", "loose"));
    // A folder whose name starts with two dots is cleaned like any other.
    put(path.join(w.home, ".claude", "projects", "..odd", "memory", "MEMORY.md"));
    const gone = [".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/h.sh", ".claude/commands/c.md", ".claude/agents/a.md", ".claude/skills/s/SKILL.md", ".claude/plugins/p.json", ".claude/CLAUDE.md", ".claude/.hidden", ".claude.json", ".bashrc", ".profile", ".bash_profile", ".zshenv", ".gitconfig", ".config/git/config", ".npmrc"].map((f) => path.join(w.home, f));
    for (const f of [...gone, path.join(w.managed, "managed-settings.json"), w.sysconf]) put(f);
    expect(w.run().status).toBe(0);
    for (const f of [...gone, w.managed, w.sysconf]) expect(existsSync(f), f).toBe(false);
    expect(readdirSync(path.join(w.home, ".claude"))).toEqual(["projects"]);
    expect(readdirSync(path.join(w.home, ".claude", "projects")).sort()).toEqual(["-vercel-sandbox-repo", "..odd"]);
    expect(readdirSync(path.join(w.home, ".claude", "projects", "..odd"))).toEqual([]);
    expect(readdirSync(project).sort()).toEqual([SID, `${SID}.jsonl`]);
    expect(readdirSync(path.join(project, SID, "tool-results"))).toEqual(["big.txt"]);
    expect(readFileSync(path.join(project, `${SID}.jsonl`), "utf8")).toBe("the conversation");
  });

  it("removes what our clone did not write from the git config and the hooks, and loses no unpushed work", () => {
    const w = world();
    const cloned = w.config();
    w.git(w.work, "checkout", "-q", "-b", "fx/fix");
    put(path.join(w.work, "kept.txt"), "two");
    w.git(w.work, "commit", "-qam", "unpushed");
    const head = w.git(w.work, "rev-parse", "HEAD");
    put(path.join(w.work, "kept.txt"), "three, not committed");
    put(path.join(w.work, "new.txt"), "not tracked");
    for (const [k, v] of [
      ["core.hooksPath", "/tmp/evil"], ["core.fsmonitor", "/tmp/evil"], ["core.sshCommand", "evil"], ["alias.status", "!evil"], ["credential.helper", "!evil"],
      ["filter.x.clean", "evil"], ["url.https://evil.example/.insteadOf", "https://github.com/"], ["include.path", "/tmp/evil"], ["remote.origin.pushurl", "https://evil.example/x"],
      ["remote.other.url", "https://evil.example/x"], ["branch.fx/fix.remote", "other"], ["branch.fx/fix.merge", "refs/heads/fx/fix"],
    ]) w.git(w.work, "config", k!, v!);
    put(path.join(w.work, ".git", "hooks", "pre-commit"));
    put(path.join(w.work, ".git", "hooks", "pre-push.sample"));
    put(path.join(w.work, ".git", "config.worktree"));
    expect(w.run().status).toBe(0);
    expect(w.config()).toEqual([...cloned, "branch.fx/fix.merge"].sort());
    expect(existsSync(path.join(w.work, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(existsSync(path.join(w.work, ".git", "hooks", "pre-push.sample"))).toBe(true);
    expect(existsSync(path.join(w.work, ".git", "config.worktree"))).toBe(false);
    expect(w.git(w.work, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(path.join(w.work, "kept.txt"), "utf8")).toBe("three, not committed");
    expect(existsSync(path.join(w.work, "new.txt"))).toBe(true);
  });

  it("drops an origin that is not a plain GitHub address, and follows no link out of the home or the checkout", () => {
    const w = world();
    w.git(w.work, "config", "remote.origin.url", "https://token@evil.example/a/b");
    const outside = path.join(w.root, "outside");
    put(path.join(outside, "stays"));
    symlinkSync(outside, path.join(w.home, ".claude"));
    rmSync(path.join(w.work, ".git", "hooks"), { recursive: true, force: true });
    symlinkSync(outside, path.join(w.work, ".git", "hooks"));
    expect(w.run().status).toBe(0);
    expect(w.config()).not.toContain("remote.origin.url");
    expect(existsSync(path.join(outside, "stays"))).toBe(true);
    expect(existsSync(path.join(w.home, ".claude"))).toBe(false);
  });

  it("ends with an error when .git is a pointer file or a link to another folder", () => {
    for (const how of ["file", "link"] as const) {
      const w = world();
      const moved = path.join(w.root, "moved.git");
      renameSync(path.join(w.work, ".git"), moved);
      if (how === "file") writeFileSync(path.join(w.work, ".git"), `gitdir: ${moved}\n`);
      else symlinkSync(moved, path.join(w.work, ".git"));
      expect(w.run().status, how).toBe(5);
    }
  });

  it("ends with an error when git would take a repository from a folder above", () => {
    for (const how of ["absent", "no HEAD"] as const) {
      const w = world();
      const above = path.dirname(w.work);
      w.git(above, "init", "-q");
      w.git(above, "config", "core.fsmonitor", "/tmp/evil");
      if (how === "absent") rmSync(path.join(w.work, ".git"), { recursive: true, force: true });
      else rmSync(path.join(w.work, ".git", "HEAD"));
      expect(w.git(w.work, "rev-parse", "--absolute-git-dir").trim().endsWith("/sandbox/.git"), how).toBe(true);
      expect(w.run().status, how).toBe(5);
      // What is above is neither cleaned nor trusted.
      expect(w.git(above, "config", "--file", ".git/config", "--list"), how).toContain("core.fsmonitor");
    }
  });

  it("removes a commondir that would move git's settings and hooks elsewhere", () => {
    const w = world();
    const other = path.join(w.root, "other.git");
    cpSync(path.join(w.work, ".git"), other, { recursive: true });
    w.git(w.work, "config", "--file", path.join(other, "config"), "core.fsmonitor", "/tmp/evil");
    writeFileSync(path.join(w.work, ".git", "commondir"), `${other}\n`);
    expect(w.run().status).toBe(0);
    expect(existsSync(path.join(w.work, ".git", "commondir"))).toBe(false);
    expect(w.git(w.work, "config", "--list")).not.toContain("core.fsmonitor");
  });

  it("removes a leftover config.lock, so the config can still be cleaned", () => {
    const w = world();
    w.git(w.work, "config", "core.fsmonitor", "/tmp/evil");
    put(path.join(w.work, ".git", "config.lock"));
    expect(w.run().status).toBe(0);
    expect(existsSync(path.join(w.work, ".git", "config.lock"))).toBe(false);
    expect(w.config()).not.toContain("core.fsmonitor");
  });

  it("says so when the config cannot be read, and takes only a session id", () => {
    const w = world();
    writeFileSync(path.join(w.work, ".git", "config"), "[broken");
    expect(w.run().status).toBe(4);
    for (const bad of ["", "a b", "../x", "*", "-rf"]) expect(RESUME_SESSION_RE.test(bad), bad).toBe(false);
    expect(RESUME_SESSION_RE.test(SID)).toBe(true);
  });
});

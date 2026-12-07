import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FINALIZE, UPDATE_COMMIT } from "../../src/setup/guestScripts.js";

/**
 * FU-641: the real FINALIZE and UPDATE_COMMIT scripts, run by `sh` over a scratch repository whose `.autonomous-team/project.json` holds the guest's own paths the way the engine's coldstart wrote them.
 * The committed file must hold no guest path.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const run = (cwd: string, cmd: string, args: string[]) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost" } });

function rig(make: (W: string, S: string) => Record<string, unknown>) {
  const root = mkdtempSync(path.join(tmpdir(), "fx-sanitize-"));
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
  writeFileSync(path.join(W, "README.md"), "hello\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD").stdout.trim();
  mkdirSync(path.join(W, ".autonomous-team"), { recursive: true });
  writeFileSync(path.join(W, ".autonomous-team", "project.json"), `${JSON.stringify(make(W, S), null, 2)}\n`);
  const exec = (script: string) => run(root, "sh", ["-c", script, "fx-setup", W, S, "9.9.9", "1700000000 +0000", base]);
  const committed = () => g("show", "HEAD:.autonomous-team/project.json").stdout;
  return { W, S, exec, committed };
}
const coldstartWrote = (W: string, S: string) => ({ project_name: "widgets", repo_path: W, language: "polyglot", state_dir: path.join(S, "state", ".widgets-state"), concurrency_cap: 2, repo: "acme/widgets" });

describe.each([
  ["FINALIZE", FINALIZE],
  ["UPDATE_COMMIT", UPDATE_COMMIT],
])("%s and the guest's own paths in project.json (FU-641)", (_name, script) => {
  it("the committed project.json holds no guest path: repo_path is . and state_dir is ~/.<name>-state", () => {
    const r = rig(coldstartWrote);
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    const text = r.committed();
    expect(text).not.toContain("setup-guests");
    expect(text).not.toContain(path.dirname(r.W));
    expect(JSON.parse(text)).toEqual({ project_name: "widgets", repo_path: ".", language: "polyglot", state_dir: "~/.widgets-state", concurrency_cap: 2, repo: "acme/widgets" });
  });

  it("a value that is not under the guest's job root is the user's and is kept", () => {
    const r = rig(() => ({ project_name: "widgets", repo_path: "/srv/widgets", state_dir: "/var/lib/widgets-state" }));
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    expect(JSON.parse(r.committed())).toMatchObject({ repo_path: "/srv/widgets", state_dir: "/var/lib/widgets-state" });
  });
});

describe.each([
  ["FINALIZE", FINALIZE],
  ["UPDATE_COMMIT", UPDATE_COMMIT],
])("%s leaves project.json alone when there is nothing to change (FU-641)", (_name, script) => {
  const file = (W: string) => path.join(W, ".autonomous-team", "project.json");

  it("an already-clean, hand-formatted file is byte-identical after a run", () => {
    const r = rig(() => ({}));
    const hand = '{ "project_name":"widgets",\n\t"repo_path": ".",   "state_dir": "~/.widgets-state" }\n';
    writeFileSync(file(r.W), hand);
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    expect(r.committed()).toBe(hand);
  });

  it("an invalid file is left unchanged, the script exits 0 and warns once on stderr", () => {
    const r = rig(() => ({}));
    const bad = '{"project_name": "widgets", ';
    writeFileSync(file(r.W), bad);
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    expect(r.committed()).toBe(bad);
    expect(done.stderr.trim().split("\n").filter((l) => l.includes("warning"))).toHaveLength(1);
  });

  it("a file that is JSON but not an object is left unchanged with the warning", () => {
    const r = rig(() => ({}));
    writeFileSync(file(r.W), "[1, 2]\n");
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    expect(r.committed()).toBe("[1, 2]\n");
    expect(done.stderr).toContain("warning");
  });

  it("a guest state_dir with no project_name is left as it is (pinned: the repo's name is not known in the guest)", () => {
    const r = rig((W, S) => ({ repo_path: W, state_dir: path.join(S, "state", ".x-state") }));
    const done = r.exec(script);
    expect(done.status, done.stderr).toBe(0);
    const out = JSON.parse(r.committed());
    expect(out.repo_path).toBe(".");
    expect(out.state_dir).toContain("setup-guests");
  });
});

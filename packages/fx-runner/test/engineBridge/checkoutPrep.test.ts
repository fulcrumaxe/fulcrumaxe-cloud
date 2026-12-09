import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configHasIdentity, engineIdentity, machineWord, prepLine, prepareEngineCheckout } from "../../src/engineBridge/checkoutPrep.js";

/** D#845 bugs 33 and 47: fixture checkouts (real `git init`, real files and links) in scratch directories prefixed b33x. */
const uid = process.getuid?.() ?? 0;
const roots: string[] = [];
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();

function rig(): { root: string; state: string; team: string; home: string } {
  const home = mkdtempSync(path.join(tmpdir(), "b33x-"));
  roots.push(home);
  const root = path.join(home, "checkout");
  mkdirSync(root);
  git(root, "init", "-q");
  mkdirSync(path.join(root, ".autonomous-team"));
  return { root, state: path.join(home, ".proj-state"), team: path.join(root, ".autonomous-team"), home };
}
const run = (r: ReturnType<typeof rig>, hostname = "fx-a0fe4227") => prepareEngineCheckout({ root: r.root, stateDir: r.state, hostname, uid });

describe("the engine's git identity (bug 33)", () => {
  it("a checkout with no identity gets the engine's, repo-local, as git itself reads it", () => {
    const r = rig();
    expect(run(r).identity).toBe("done");
    expect(git(r.root, "config", "--local", "user.name")).toBe("fulcrumaxe engine (fx-a0fe4227)");
    expect(git(r.root, "config", "--local", "user.email")).toBe("engine@fx-a0fe4227.invalid");
    expect(git(r.root, "commit", "--allow-empty", "-q", "-m", "x") + git(r.root, "log", "-1", "--format=%an <%ae>")).toBe("fulcrumaxe engine (fx-a0fe4227) <engine@fx-a0fe4227.invalid>");
  });
  it("is idempotent: a second run changes nothing", () => {
    const r = rig();
    run(r);
    const before = readFileSync(path.join(r.root, ".git", "config"), "utf8");
    expect(run(r).identity).toBe("unchanged");
    expect(readFileSync(path.join(r.root, ".git", "config"), "utf8")).toBe(before);
  });
  it("an identity the person set (name only, email only, or both) is never overwritten", () => {
    for (const set of [["user.name", "Ada"], ["user.email", "ada@example.test"]] as const) {
      const r = rig();
      git(r.root, "config", set[0], set[1]);
      const before = readFileSync(path.join(r.root, ".git", "config"), "utf8");
      expect(run(r).identity).toBe("unchanged");
      expect(readFileSync(path.join(r.root, ".git", "config"), "utf8")).toBe(before);
    }
  });
  it("never touches a global git config", () => {
    const r = rig();
    const globalConfig = path.join(r.home, ".gitconfig");
    writeFileSync(globalConfig, "[core]\n\teditor = vi\n");
    run(r);
    expect(readFileSync(globalConfig, "utf8")).toBe("[core]\n\teditor = vi\n");
  });
  it("a config with no final newline stays valid, and a hostname is made path- and email-safe", () => {
    const r = rig();
    writeFileSync(path.join(r.root, ".git", "config"), "[core]\n\tbare = false");
    run(r, "Weird Host_1!");
    expect(git(r.root, "config", "--local", "user.email")).toBe("engine@weirdhost1.invalid");
    expect(machineWord("!!!")).toBe("machine");
    expect(engineIdentity("a/b").name).toBe("fulcrumaxe engine (ab)");
  });
  it("a .git/config that is a link, or a .git that is a link, is refused and nothing is written through it", () => {
    const r = rig();
    const elsewhere = path.join(r.home, "elsewhere");
    writeFileSync(elsewhere, "[core]\n");
    rmSync(path.join(r.root, ".git", "config"));
    symlinkSync(elsewhere, path.join(r.root, ".git", "config"));
    expect(run(r).identity).toBe("unusable");
    expect(readFileSync(elsewhere, "utf8")).toBe("[core]\n");
    const r2 = rig();
    const realGit = path.join(r2.home, "realgit");
    mkdirSync(realGit);
    writeFileSync(path.join(realGit, "config"), "[core]\n");
    rmSync(path.join(r2.root, ".git"), { recursive: true });
    symlinkSync(realGit, path.join(r2.root, ".git"));
    expect(run(r2).identity).toBe("unusable");
    expect(readFileSync(path.join(realGit, "config"), "utf8")).toBe("[core]\n");
  });
  it("reads only [user] sections", () => {
    expect(configHasIdentity("[core]\n\tname = x\n")).toBe(false);
    expect(configHasIdentity("[user]\n\tname = x\n")).toBe(true);
    expect(configHasIdentity("[user]\n\tsigningkey = k\n")).toBe(false);
  });
  it("treats an [include] or [includeIf] section as an identity that is present", () => {
    expect(configHasIdentity("[include]\n\tpath = ../me.inc\n")).toBe(true);
    expect(configHasIdentity('[includeIf "gitdir:~/work/"]\n\tpath = ~/work.inc\n')).toBe(true);
    expect(configHasIdentity("[includeifx]\n\tk = v\n")).toBe(false);
  });
  it("treats an empty name or email as unset", () => {
    expect(configHasIdentity("[user]\n\tname =\n\temail =  \n")).toBe(false);
    expect(configHasIdentity("[user]\n\tname =\n\temail = a@b.invalid\n")).toBe(true);
  });
  it("leaves a real checkout with an include untouched, and fills in one with empty values", () => {
    const withInclude = rig();
    appendFileSync(path.join(withInclude.root, ".git", "config"), '[includeIf "gitdir:/x/"]\n\tpath = /x/id\n');
    const before = readFileSync(path.join(withInclude.root, ".git", "config"), "utf8");
    expect(run(withInclude).identity).toBe("unchanged");
    expect(readFileSync(path.join(withInclude.root, ".git", "config"), "utf8")).toBe(before);
    const empty = rig();
    appendFileSync(path.join(empty.root, ".git", "config"), "[user]\n\tname =\n\temail =\n");
    expect(run(empty).identity).toBe("done");
  });
});

describe("the engine's state files (bug 47), as coldstart-project.sh makes them", () => {
  it("an absent state: the directory 0700, the placeholders, blackboard, loop-metrics and the three links", () => {
    const r = rig();
    expect(run(r).state).toBe("done");
    expect(statSync(r.state).mode & 0o777).toBe(0o700);
    for (const f of ["state.db", "audit.jsonl", "agent-feed.jsonl", "circuit-breaker-history.jsonl"]) expect(statSync(path.join(r.state, f)).size).toBe(0);
    expect(statSync(path.join(r.state, "blackboard")).isDirectory()).toBe(true);
    expect(statSync(path.join(r.team, "loop-metrics.jsonl")).size).toBe(0);
    for (const f of ["state.db", "stats.duckdb", "audit.jsonl"]) expect(readlinkSync(path.join(r.team, f))).toBe(path.join(r.state, f));
    expect(lstatSync(path.join(r.state, "stats.duckdb"), { throwIfNoEntry: false })).toBeUndefined(); // an empty file is not a DuckDB file
  });
  it("is idempotent, and an existing state is kept byte for byte", () => {
    const r = rig();
    mkdirSync(r.state, { mode: 0o700 });
    writeFileSync(path.join(r.state, "state.db"), "real rows");
    writeFileSync(path.join(r.state, "stats.duckdb"), "duck");
    writeFileSync(path.join(r.team, "audit.jsonl"), "a real file in the repo");
    expect(run(r).state).toBe("done");
    expect(readFileSync(path.join(r.state, "state.db"), "utf8")).toBe("real rows");
    expect(readFileSync(path.join(r.state, "stats.duckdb"), "utf8")).toBe("duck");
    expect(lstatSync(path.join(r.team, "audit.jsonl")).isSymbolicLink()).toBe(false); // a real file is never replaced by a link
    expect(readFileSync(path.join(r.team, "audit.jsonl"), "utf8")).toBe("a real file in the repo");
    expect(run(r).state).toBe("unchanged");
    expect(prepLine(run(r))).toBeUndefined();
  });
  it("a link planted in .autonomous-team is left alone, wherever it points", () => {
    const r = rig();
    const target = path.join(r.home, "victim");
    writeFileSync(target, "precious");
    symlinkSync(target, path.join(r.team, "state.db"));
    symlinkSync(path.join(r.home, "nowhere"), path.join(r.team, "audit.jsonl"));
    run(r);
    expect(readlinkSync(path.join(r.team, "state.db"))).toBe(target);
    expect(readlinkSync(path.join(r.team, "audit.jsonl"))).toBe(path.join(r.home, "nowhere"));
    expect(readFileSync(target, "utf8")).toBe("precious");
  });
  it("a link planted in the state directory is never written through", () => {
    const r = rig();
    mkdirSync(r.state, { mode: 0o700 });
    const target = path.join(r.home, "victim");
    writeFileSync(target, "precious");
    symlinkSync(target, path.join(r.state, "audit.jsonl"));
    run(r);
    expect(readFileSync(target, "utf8")).toBe("precious");
    expect(readlinkSync(path.join(r.state, "audit.jsonl"))).toBe(target);
  });
  it("a state directory that is a link, or a .autonomous-team that is a link, is unusable and nothing is made through it", () => {
    const r = rig();
    const elsewhere = path.join(r.home, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, r.state);
    expect(run(r).state).toBe("unusable");
    expect(prepLine(run(r))).toContain("could not set up");
    expect(lstatSync(path.join(elsewhere, "state.db"), { throwIfNoEntry: false })).toBeUndefined();
    const r2 = rig();
    rmSync(r2.team, { recursive: true });
    symlinkSync(elsewhere, r2.team);
    expect(run(r2).state).toBe("unusable");
    expect(lstatSync(path.join(elsewhere, "loop-metrics.jsonl"), { throwIfNoEntry: false })).toBeUndefined();
  });
  it("a state path that is a file, or a relative one, is unusable", () => {
    const r = rig();
    writeFileSync(r.state, "x");
    expect(run(r).state).toBe("unusable");
    expect(prepareEngineCheckout({ root: r.root, stateDir: "rel/state", hostname: "h", uid }).state).toBe("unusable");
    expect(prepareEngineCheckout({ root: "rel", stateDir: r.state, hostname: "h", uid }).identity).toBe("unusable");
  });
});

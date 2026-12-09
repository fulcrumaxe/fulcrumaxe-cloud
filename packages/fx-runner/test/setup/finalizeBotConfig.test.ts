import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FINALIZE } from "../../src/setup/guestScripts.js";

/**
 * The real FINALIZE script, run by `sh` over a scratch repository and a stub generator that writes a config the way the engine's does (sorted keys, two-space indent). The cloud App's bot goes into the engine's
 * config as `bot_account` and `bot_account_id`, which the engine's intake gate needs to trust the App's Discussions; the other keys stay as the generator wrote them.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const run = (cwd: string, cmd: string, args: string[]) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost" } });
const GENERATOR = [
  "import argparse, json, os",
  "a = argparse.ArgumentParser(); a.add_argument('--answers'); a.add_argument('--out'); n = a.parse_args()",
  "os.makedirs(n.out, exist_ok=True)",
  "json.dump({'boss_github_username': 'jane', 'dials': {}, 'repo': 'acme/widgets'}, open(os.path.join(n.out, 'config.json'), 'w'), indent=2, sort_keys=True)",
].join("\n");

function rig(config: "generated" | "link" = "generated") {
  const root = mkdtempSync(path.join(tmpdir(), "fx-finalize-bot-"));
  dirs.push(root);
  const W = path.join(root, "work");
  const S = path.join(root, "stage");
  mkdirSync(W, { recursive: true });
  mkdirSync(path.join(S, "engine", "scripts", "coldstart-interview"), { recursive: true });
  mkdirSync(path.join(S, "state", "p", "coldstart"), { recursive: true });
  writeFileSync(path.join(S, "engine", "scripts", "coldstart-interview", "generate.py"), config === "link" ? "import os\nos.makedirs(os.path.join(os.sys.argv[-1]), exist_ok=True)\nos.symlink('/etc/hostname', os.path.join(os.sys.argv[-1], 'config.json'))\n" : GENERATOR);
  writeFileSync(path.join(S, "state", "p", "coldstart", "answers.json"), "{}");
  writeFileSync(path.join(S, "plan.lst"), "");
  const g = (...a: string[]) => run(W, "git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a]);
  g("init", "-q", "-b", "main");
  writeFileSync(path.join(W, "README.md"), "hello\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD").stdout.trim();
  const finalize = (...bot: string[]) => run(root, "sh", ["-c", FINALIZE, "fx-setup", W, S, "9.9.9", "1700000000 +0000", base, ...bot]);
  const config_ = () => JSON.parse(readFileSync(path.join(W, ".autonomous-team", "config.json"), "utf8")) as Record<string, unknown>;
  return { W, finalize, config: config_ };
}

describe("FINALIZE writes the App bot into the engine's config", () => {
  it("adds bot_account and bot_account_id and leaves the generator's keys alone, in the generator's format", () => {
    const r = rig();
    const done = r.finalize("fulcrumaxe-app", "BOT_kgDOFBOAhQ");
    expect(done.status, done.stderr).toBe(0);
    expect(r.config()).toEqual({ boss_github_username: "jane", dials: {}, repo: "acme/widgets", bot_account: "fulcrumaxe-app", bot_account_id: "BOT_kgDOFBOAhQ" });
    const text = readFileSync(path.join(r.W, ".autonomous-team", "config.json"), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "bot_account": "fulcrumaxe-app",');
  });

  it("is part of the one install commit", () => {
    const r = rig();
    expect(r.finalize("fulcrumaxe-app", "BOT_kgDOFBOAhQ").status).toBe(0);
    const shown = run(r.W, "git", ["show", "HEAD:.autonomous-team/config.json"]).stdout;
    expect(JSON.parse(shown)).toMatchObject({ bot_account_id: "BOT_kgDOFBOAhQ" });
  });

  it("writes no bot key when the plan carries none (a plan from before the pin)", () => {
    const r = rig();
    expect(r.finalize().status).toBe(0);
    expect(Object.keys(r.config())).toEqual(["boss_github_username", "dials", "repo"]);
  });

  it("refuses an id or a login of the wrong shape, and half a pair, with a nonzero exit and no config change", () => {
    for (const bot of [["fulcrumaxe-app", "MDQ6VXNlcjE="], ["a/b", "BOT_kgDOFBOAhQ"], ["fulcrumaxe-app[bot]", "BOT_kgDOFBOAhQ"], ["fulcrumaxe-app", ""], ["", "BOT_kgDOFBOAhQ"], ["x", "BOT_x'; echo hi; '"]]) {
      const r = rig();
      const done = r.finalize(...bot);
      expect(done.status, JSON.stringify(bot)).not.toBe(0);
      expect(done.stdout + done.stderr).not.toContain("hi\n");
      expect(r.config()).not.toHaveProperty("bot_account");
    }
  });

  it("never writes through a linked config", () => {
    const r = rig("link");
    const done = r.finalize("fulcrumaxe-app", "BOT_kgDOFBOAhQ");
    expect(done.status).not.toBe(0);
    expect(readFileSync("/etc/hostname", "utf8")).not.toContain("bot_account");
  });
});

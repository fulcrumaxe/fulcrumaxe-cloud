import { mkdtempSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENGINE_HALT_FILE, ENGINE_HOST_FILE } from "../../src/engineBridge/halt.js";
import { ANSWERED_FILE } from "../../src/engineHost/answered.js";
import { OUTCOMES_FILE } from "../../src/engineHost/guestTicks.js";
import { SPOOL_FILE } from "../../src/engineHost/hostFeeds.js";
import { BRIDGE_STATE_FILE, HOST_LOCK_FILE, HOST_LOG_FILE } from "../../src/engineHost/hostFiles.js";
import {
  assertHostArgv, engineStateDirOk, envBreaksAuto, HOST_ALLOW, HOST_FORBIDDEN_ENV, HOST_SETTING_SOURCES, HOST_STATE_FILES, hostArgsFor, hostDenyRules, hostEnvironmentSentences, hostSettingsFor,
  hostSettingsJson, pathUsable, pathsUsable, runnerDirNests, type HostPermissionInput,
} from "../../src/engineHost/hostPermissions.js";
import { SESSION_FILE } from "../../src/engineHost/session.js";
import { HOST_REQUIRED_FLAGS } from "../../src/engines/claude/argv.js";
import { missingHostFlags } from "../../src/engines/claude/pin.js";

const SID = "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee";
const IN: HostPermissionInput = { checkout: "/work/repo", engineStateDir: "/var/team/state", runnerStateDir: "/var/runner", supervisorStateDir: "/var/team/state", home: "/home/p", repoFullName: "acme/widgets" };
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("D#587 bug 23: the host's argument vector", () => {
  it("is exactly the documented vector, with the permission prompts denied (PR1) and the settings inline", () => {
    const json = hostSettingsJson(IN);
    expect(hostArgsFor(IN)).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--model", "claude-opus-5-5",
      "--permission-mode", "auto",
      "--setting-sources", HOST_SETTING_SOURCES,
      "--strict-mcp-config",
      "--settings", json,
      "--add-dir", "/var/team/state",
      "--permission-prompts", "none",
    ]);
    expect(["project", "project,local"]).toContain(HOST_SETTING_SOURCES);
    const argv = hostArgsFor(IN);
    // inline JSON, never a path; no flag that skips checks or loads a server
    expect(argv[argv.indexOf("--settings") + 1]).toMatch(/^\{/);
    expect(argv.some((a) => /^--(?:dangerously|mcp-config|allowedTools|disallowedTools)/.test(a))).toBe(false);
    expect(argv).not.toContain("bypassPermissions");
  });

  it("passes a chosen model, refuses an id that is not a plain model id, and asserts exactly one --model", () => {
    const argv = hostArgsFor({ ...IN, model: "sonnet" });
    expect(argv[argv.indexOf("--model") + 1]).toBe("sonnet");
    expect(() => hostArgsFor({ ...IN, model: "x --dangerously-skip-permissions" })).toThrow();
    expect(() => assertHostArgv(argv, hostArgsFor({ ...IN, model: "sonnet" }))).not.toThrow();
    const twice = [...argv, "--model", "claude-opus-4-8"];
    expect(() => assertHostArgv(twice, twice)).toThrow();
  });

  it("a fresh start and a resume carry identical inline JSON, and the resume is the last pair", () => {
    const fresh = hostArgsFor(IN);
    const resumed = hostArgsFor(IN, SID);
    expect(resumed.slice(0, -2)).toEqual(fresh);
    expect(resumed.slice(-2)).toEqual(["--resume", SID]);
    expect(resumed[resumed.indexOf("--settings") + 1]).toBe(fresh[fresh.indexOf("--settings") + 1]);
    expect(hostSettingsJson(IN)).toBe(hostSettingsJson({ ...IN }));
    expect(() => hostArgsFor(IN, "latest")).toThrow();
  });

  it("the inline settings hold exactly the three keys: no hooks, env, helper, model, status line or default mode, and an empty ask list", () => {
    const s = hostSettingsFor(IN) as { permissions: Record<string, unknown>; autoMode: Record<string, unknown> } & Record<string, unknown>;
    expect(Object.keys(s).sort()).toEqual(["autoMode", "enableAllProjectMcpServers", "permissions"]);
    expect(s.enableAllProjectMcpServers).toBe(false);
    expect(Object.keys(s.permissions).sort()).toEqual(["allow", "ask", "deny", "disableBypassPermissionsMode"]);
    expect(s.permissions.disableBypassPermissionsMode).toBe("disable");
    expect(s.permissions.ask).toEqual([]);
    expect(s.permissions.allow).toEqual([...HOST_ALLOW]);
    expect(Object.keys(s.autoMode)).toEqual(["environment"]);
    for (const key of ["hooks", "env", "apiKeyHelper", "model", "statusLine", "defaultMode"]) expect(JSON.stringify(s)).not.toContain(`"${key}"`);
  });

  it("allow rules are narrow: nothing that runs arbitrary code, no wildcard tool", () => {
    for (const rule of HOST_ALLOW) {
      expect(rule).toMatch(/^Bash\((?:git|gh|bash scripts\/|python3 scripts\/engine-inbox\.py)/);
      expect(rule).not.toMatch(/^Bash\(\*|^Bash\(\)|git (?:commit|push|checkout|reset|branch)|gh api|curl|rm /);
    }
    expect(HOST_ALLOW).toContain("Bash(bash scripts/merge-and-hook.sh:*)");
    // these take an output-file or program argument, so they are the classifier's, not an allow rule's
    for (const prefix of ["Bash(git log", "Bash(git diff", "Bash(git show", "Bash(git fetch"]) {
      expect(HOST_ALLOW.filter((r) => r.startsWith(prefix)), prefix).toEqual([]);
    }
    const kept = ["Bash(git status:*)", "Bash(git rev-parse:*)", "Bash(git worktree list:*)"];
    for (const rule of HOST_ALLOW.filter((r) => r.startsWith("Bash(git "))) {
      expect(kept.includes(rule) || !rule.includes(":*"), rule).toBe(true);
    }
    expect(HOST_ALLOW).toContain("Bash(git remote -v)");
  });

  it("the classifier sentences name the repo when it looks like one, and the checkout and state directory always; an odd repo name is left out", () => {
    const lines = hostEnvironmentSentences(IN);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("Trusted repo: acme/widgets on github.com, checked out at /work/repo. Its remote is the only source-control destination.");
    expect(lines[1]).toContain("/var/team/state");
    expect(hostEnvironmentSentences({ ...IN, repoFullName: undefined })[0]).toBe("Trusted repo: the repository checked out at /work/repo. Its remote is the only source-control destination.");
    expect(hostEnvironmentSentences({ ...IN, repoFullName: "evil\nname/x" })[0]).not.toContain("evil");
  });
});

describe("D#587 bug 23: the deny list", () => {
  it("covers every runner-owned state file constant, for Edit and Write, in the engine directory and in the supervisor's own", () => {
    // the list is derived from the exported constants, and the constants are the nine files the spec names
    expect([...HOST_STATE_FILES].sort()).toEqual([ENGINE_HOST_FILE, ENGINE_HALT_FILE, BRIDGE_STATE_FILE, SESSION_FILE, HOST_LOCK_FILE, HOST_LOG_FILE, SPOOL_FILE, ANSWERED_FILE, OUTCOMES_FILE].sort());
    expect(HOST_STATE_FILES).toHaveLength(9);
    const deny = hostDenyRules({ ...IN, supervisorStateDir: "/var/sup" });
    for (const dir of ["/var/team/state", "/var/sup"]) {
      for (const file of HOST_STATE_FILES) {
        expect(deny).toContain(`Edit(//${dir.slice(1)}/${file})`);
        expect(deny).toContain(`Write(//${dir.slice(1)}/${file})`);
      }
    }
    // D#587 bug 98: the gh script the runner puts first on the host's PATH, in the supervisor's own directory only
    expect(deny).toContain("Edit(//var/sup/gh-shim/gh)");
    expect(deny).toContain("Write(//var/sup/gh-shim/gh)");
    expect(deny).not.toContain("Edit(//var/team/state/gh-shim/gh)");
  });

  it("denies the runner's own state, the settings and credential files, .mcp.json, scripts and hooks, and the tools that ask or search", () => {
    const deny = hostDenyRules(IN);
    for (const rule of [
      "Edit(//var/runner/**)", "Write(//var/runner/**)", "Read(//var/runner/**)",
      "Edit(//home/p/.claude/settings.json)", "Write(//home/p/.claude/settings.local.json)", "Edit(//home/p/.claude.json)", "Read(//home/p/.claude/.credentials.json)",
      "Edit(//work/repo/.claude/settings.json)", "Write(//work/repo/.claude/settings.local.json)", "Edit(//work/repo/.mcp.json)", "Write(//work/repo/.mcp.json)",
      "Edit(//work/repo/scripts/**)", "Write(//work/repo/hooks/**)", "Edit(//work/repo/.fulcrumaxe/engine/**)", "Write(//work/repo/.fulcrumaxe/engine/**)", "Edit(//work/repo/.venv/**)", "Write(//work/repo/.venv/**)", "NotebookEdit", "AskUserQuestion", "ExitPlanMode", "WebSearch",
    ]) expect(deny).toContain(rule);
  });

  it("anchors at the checkout exactly: nothing reaches a worktree under it, and the engine's inbox directory is not denied", () => {
    const deny = hostDenyRules(IN);
    expect(deny.every((r) => !r.includes("worktrees"))).toBe(true);
    expect(deny.every((r) => !/\/\*\*\)$/.test(r) || /\/(?:scripts|hooks|\.git|\.venv|\.fulcrumaxe\/engine)\/\*\*\)$|var\/runner\/\*\*\)$/.test(r))).toBe(true);
    expect(deny.some((r) => r.includes("engine-host-inbox"))).toBe(false);
  });

  it("always denies the runner's own state when it has one, and finds an engine directory that is the runner's directory or sits inside it (the host is refused then)", () => {
    expect(hostDenyRules({ ...IN, runnerStateDir: "/var/team" })).toContain("Read(//var/team/**)");
    expect(hostDenyRules({ ...IN, runnerStateDir: undefined }).some((r) => r.startsWith("Read(//var/runner"))).toBe(false);
    expect(runnerDirNests({ ...IN, runnerStateDir: "/var/team" })).toBe(true);
    expect(runnerDirNests({ ...IN, runnerStateDir: "/var/team/state" })).toBe(true);
    expect(runnerDirNests({ ...IN, runnerStateDir: "/var/team/", supervisorStateDir: "/var/team/state" })).toBe(true);
    expect(runnerDirNests({ ...IN, runnerStateDir: "/var/runner", supervisorStateDir: "/var/runner/sup" })).toBe(true);
    expect(runnerDirNests({ ...IN, runnerStateDir: "/var/runner" })).toBe(false);
    expect(runnerDirNests({ ...IN, runnerStateDir: "/var/team-other" })).toBe(false); // a sibling with the same prefix is not inside
    expect(runnerDirNests({ ...IN, runnerStateDir: undefined })).toBe(false);
  });

  it("denies edits under the checkout's git directory (the allowlisted git status and diff read fsmonitor and diff.external from its config)", () => {
    const deny = hostDenyRules(IN);
    expect(deny).toContain("Edit(//work/repo/.git/**)");
    expect(deny).toContain("Write(//work/repo/.git/**)");
  });
});

describe("D#587 bug 23: paths that cannot be written as a rule", () => {
  it.each(["(", ")", "*", "?", "[", "]", "{", "}", "\n", "\\"])("a path holding %j is not usable", (ch) => {
    expect(pathUsable(`/work/re${ch}po`)).toBe(false);
    expect(pathsUsable({ ...IN, checkout: `/work/re${ch}po` })).toBe(false);
    expect(pathsUsable({ ...IN, engineStateDir: `/state${ch}` })).toBe(false);
    expect(pathsUsable({ ...IN, runnerStateDir: `/r${ch}` })).toBe(false);
    expect(pathsUsable({ ...IN, home: `/h${ch}` })).toBe(false);
  });
  it("a path with a . or .. segment, a doubled slash or a trailing dot segment is not usable (an anchored rule would miss the real file)", () => {
    for (const p of ["/work/./repo", "/work/../repo", "/work//repo", "/work/repo/..", "/work/repo/."]) expect(pathUsable(p), p).toBe(false);
    expect(pathsUsable({ ...IN, checkout: "/work/../repo" })).toBe(false);
  });
  it("a relative path or one that starts with ~ is not usable, and an ordinary one is", () => {
    expect(pathUsable("repo")).toBe(false);
    expect(pathUsable("~/repo")).toBe(false);
    expect(pathUsable("/work/my repo-1.2_x")).toBe(true);
    expect(pathsUsable(IN)).toBe(true);
    expect(pathsUsable({ ...IN, runnerStateDir: undefined })).toBe(true);
  });
});

describe("D#587 bug 23: the engine state directory and the environment", () => {
  const dirStat = (over: Partial<{ dir: boolean; link: boolean; uid: number }> = {}) => () => ({ isDirectory: () => over.dir ?? true, isSymbolicLink: () => over.link ?? false, uid: over.uid ?? 1000 });
  it("must be set, absolute, an existing plain directory of this uid", () => {
    expect(engineStateDirOk("/s", 1000, dirStat())).toBe(true);
    expect(engineStateDirOk(undefined, 1000, dirStat())).toBe(false);
    expect(engineStateDirOk("", 1000, dirStat())).toBe(false);
    expect(engineStateDirOk("relative/dir", 1000, dirStat())).toBe(false);
    expect(engineStateDirOk("/s", 1000, () => undefined)).toBe(false);
    expect(engineStateDirOk("/s", 1000, dirStat({ dir: false }))).toBe(false);
    expect(engineStateDirOk("/s", 1000, dirStat({ link: true }))).toBe(false);
    expect(engineStateDirOk("/s", 1000, dirStat({ uid: 0 }))).toBe(false);
    expect(engineStateDirOk("/s", 1000, () => { throw new Error("boom"); })).toBe(false);
  });
  it("on the real disk: a directory passes, a link to it, a file and a missing path do not", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "b23p1-"));
    scratch.push(root);
    const real = path.join(root, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, path.join(root, "link"));
    const uid = process.getuid?.() ?? 0;
    expect(engineStateDirOk(real, uid)).toBe(true);
    expect(engineStateDirOk(path.join(root, "link"), uid)).toBe(false);
    expect(engineStateDirOk(path.join(root, "missing"), uid)).toBe(false);
  });
  it("the three variables that would turn auto mode off or change what loads are refused with any value, even an empty or a zero one", () => {
    expect([...HOST_FORBIDDEN_ENV]).toEqual(["CLAUDE_CODE_SUBPROCESS_ENV_SCRUB", "CLAUDE_CODE_SAFE_MODE", "CLAUDE_CODE_BARE"]);
    for (const name of HOST_FORBIDDEN_ENV) for (const value of ["1", "0", ""]) expect(envBreaksAuto({ PATH: "/bin", [name]: value })).toBe(true);
    expect(envBreaksAuto({ PATH: "/bin", HOME: "/h", AUTONOMOUS_TEAM_STATE_DIR: "/s" })).toBe(false);
  });
});

describe("D#587 bug 23: assertHostArgv compares exact vectors", () => {
  const base = hostArgsFor(IN);
  const resumed = hostArgsFor(IN, SID);
  it("accepts the vector the runner built, with and without a resume", () => {
    expect(() => assertHostArgv(base, hostArgsFor(IN))).not.toThrow();
    expect(() => assertHostArgv(resumed, hostArgsFor(IN, SID))).not.toThrow();
  });
  it.each([
    ["an added --dangerously-skip-permissions", [...base, "--dangerously-skip-permissions"]],
    ["--permission-mode bypassPermissions", [...base, "--permission-mode", "bypassPermissions"]],
    ["--mcp-config x", [...base, "--mcp-config", "x"]],
    ["--allowedTools Bash", [...base, "--allowedTools", "Bash"]],
    ["a second --add-dir", [...base, "--add-dir", "/elsewhere"]],
    ["a non-uuid --resume", [...base, "--resume", "latest"]],
    ["a resume with a trailing flag", [...resumed, "--model", "x"]],
    ["the flag in the first position", ["--dangerously-skip-permissions", ...base]],
    ["a reordered vector", [...base.slice(6), ...base.slice(0, 6)]],
    ["a dropped --strict-mcp-config", base.filter((a) => a !== "--strict-mcp-config")],
    ["a flag value changed to another mode", base.map((a) => (a === "auto" ? "default" : a))],
  ])("refuses %s", (_name, args) => {
    expect(() => assertHostArgv(args, base)).toThrow();
  });
  it("refuses a changed settings JSON, even a one-character one and one that adds a default mode", () => {
    const at = base.indexOf("--settings") + 1;
    const withJson = (json: string): string[] => base.map((a, i) => (i === at ? json : a));
    const original = base[at] as string;
    expect(() => assertHostArgv(withJson(`${original} `), base)).toThrow();
    expect(() => assertHostArgv(withJson(original.replace('"ask":[]', '"ask":["Bash"]')), base)).toThrow();
    // even when the caller's expected vector carries it too, the vector itself is judged
    const bad = JSON.stringify({ ...(JSON.parse(original) as object), permissions: { defaultMode: "bypassPermissions" } });
    expect(() => assertHostArgv(withJson(bad), withJson(bad))).toThrow();
    expect(() => assertHostArgv(withJson("{}"), withJson("{}"))).toThrow();
    expect(() => assertHostArgv(withJson("not json"), withJson("not json"))).toThrow();
  });
  it("refuses an expected vector that itself carries a bypass mode or a second settings argument", () => {
    const evil = [...base.map((a) => (a === "auto" ? "bypassPermissions" : a))];
    expect(() => assertHostArgv(evil, evil)).toThrow();
    const twice = [...base, "--settings", "{}"];
    expect(() => assertHostArgv(twice, twice)).toThrow();
  });
  it("lets the directory and the settings text through even though they contain words like settings and permission", () => {
    const odd = { ...IN, engineStateDir: "/var/permission-settings/mcp-config/state", supervisorStateDir: "/var/permission-settings/mcp-config/state" };
    const args = hostArgsFor(odd, SID);
    expect(() => assertHostArgv(args, hostArgsFor(odd, SID))).not.toThrow();
  });
});

describe("D#587 bug 23: what the CLI's --help must list for the host", () => {
  const FLAGS = HOST_REQUIRED_FLAGS.map((f) => `  ${f} <value>   something`);
  const HELP = (modes: string): string => ["Options:", ...FLAGS.filter((l) => !l.includes("--permission-mode")), `  --permission-mode <mode>   Permission mode to use for the session (choices: ${modes})`, "  --verbose   more", ""].join("\n");
  it("lists no gap when every flag is there and --permission-mode names auto", () => {
    expect(missingHostFlags(HELP('"acceptEdits", "auto", "bypassPermissions", "default", "plan"'))).toEqual([]);
  });
  it("names a missing flag, and a --permission-mode that does not list auto", () => {
    expect(missingHostFlags(HELP('"acceptEdits", "default", "plan"'))).toEqual(["--permission-mode (auto)"]);
    for (const flag of HOST_REQUIRED_FLAGS) {
      const without = HELP('"auto", "default"').split("\n").filter((l) => !l.trim().startsWith(flag)).join("\n");
      expect(missingHostFlags(without), flag).toContain(flag);
    }
  });
  it("the host's flags are the host's own list: the job runner's list is not changed", async () => {
    const { REQUIRED_FLAGS } = await import("../../src/engines/claude/argv.js");
    expect(HOST_REQUIRED_FLAGS).toEqual(["--permission-mode", "--permission-prompts", "--setting-sources", "--settings", "--add-dir", "--strict-mcp-config"]);
    expect(REQUIRED_FLAGS).not.toContain("--add-dir");
  });
});

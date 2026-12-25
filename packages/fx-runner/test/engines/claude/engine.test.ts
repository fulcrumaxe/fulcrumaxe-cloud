import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LocalOnlyEvent } from "@fulcrumaxe/runner-protocol";
import { outcomeOf } from "../../../src/engines/claude/engine.js";
import { storedBinarySource } from "../../../src/engines/claude/pin.js";
import { FULL_HELP, ON_BLOCK, RUN_ID, helpWithout, authText, engineFor, makeFake, makeRig, streamWith } from "./rig.js";
import { testLaunch } from "../../helpers/launch.js";
import { ROLE_TOOLS } from "../../../src/job/roleTools.js";

describe("engine preflight: each refusal happens before the job's process exists", () => {
  it("a stored path that is gone is claude_binary_missing with zero spawns", async () => {
    const rig = makeRig();
    rig.config.binary = storedBinarySource({ launch: testLaunch(), storedPath: path.join(rig.root, "gone"), cacheDir: path.join(rig.root, "cache"), spawn: rig.config.spawn! });
    await expect(engineFor(rig).start(rig.startOptions())).rejects.toMatchObject({ code: "claude_binary_missing" });
    expect(rig.spawns).toEqual([]);
  });

  it("a version below the minimum is refused with an upgrade hint, before the login question", async () => {
    const rig = makeRig({ fake: makeFake({ version: "2.1.258 (Claude Code)" }) });
    await expect(engineFor(rig).start(rig.startOptions())).rejects.toMatchObject({ code: "claude_version_unsupported", message: expect.stringContaining("upgrade") });
    expect(rig.fake.calls()).toEqual(["--version "]);
  });

  it("a custom BinarySource that reports a version below the minimum is refused by the engine itself, with no spawn", async () => {
    const rig = makeRig();
    rig.config.binary = async () => ({ path: rig.fake.binary, version: "2.1.258" });
    await expect(engineFor(rig).start(rig.startOptions())).rejects.toMatchObject({ code: "claude_version_unsupported", message: expect.stringContaining("upgrade") });
    expect(rig.spawns).toEqual([]);
  });

  it("a build whose --help lacks a flag is refused, naming it, before the login question and any model run", async () => {
    const rig = makeRig({ fake: makeFake({ help: helpWithout(FULL_HELP, "--permission-prompts") }) });
    await expect(engineFor(rig).start(rig.startOptions())).rejects.toMatchObject({ code: "claude_flags_unsupported", message: expect.stringContaining("--permission-prompts") });
    expect(rig.fake.calls()).toEqual(["--version ", "--help "]);
  });

  it("no login of the right kind is auth_missing: one login question, no model run", async () => {
    const rig = makeRig({ fake: makeFake({ auth: authText("auth.none.json") }) });
    await expect(engineFor(rig).start(rig.startOptions())).rejects.toMatchObject({ code: "auth_missing" });
    expect(rig.fake.calls()).toEqual(["--version ", "--help ", "auth status"]);
  });

  it("a block the sandbox guard refuses is bad_start_options before any spawn: auto-allow on, no fail-closed flag, or empty", async () => {
    for (const sandbox of [{ ...ON_BLOCK, autoAllowBashIfSandboxed: true }, { ...ON_BLOCK, failIfUnavailable: false }, { enabled: true }, {}]) {
      const rig = makeRig({ sandbox });
      await expect(engineFor(rig).start(rig.startOptions())).rejects.toMatchObject({ code: "bad_start_options" });
      expect(rig.spawns).toEqual([]);
    }
  });

  it("an unknown role is refused before any spawn", async () => {
    const rig = makeRig();
    await expect(engineFor(rig).start(rig.startOptions({ role: "constructor" }))).rejects.toMatchObject({ code: "unknown_role" });
    expect(rig.spawns).toEqual([]);
  });
});

describe("engine run", () => {
  it("no job text and no credential in argv, the prompt on stdin, the settings file 0600", async () => {
    const rig = makeRig({ credentials: { mode: "api_key", apiKey: "sk-test-config-key-value" } });
    rig.fake.set("auth.json", JSON.stringify({ authMethod: "api_key" }));
    rig.fake.set("stream.jsonl", streamWith("ANTHROPIC_API_KEY"));
    const { handle } = await engineFor(rig).start(rig.startOptions());
    expect((await outcomeOf(handle)).status).toBe("ok");
    const argv = rig.fake.argv();
    expect(argv.join(" ")).not.toContain("PROMPT-TEXT-FROM-JOB");
    expect(argv.join(" ")).not.toContain("sk-test-config-key-value");
    expect(rig.fake.stdin()).toBe("PROMPT-TEXT-FROM-JOB");
    expect(statSync(argv[argv.indexOf("--settings") + 1]!).mode & 0o777).toBe(0o600);
  });

  it("a fresh run and a resume write the same settings bytes, and the resume passes --resume", async () => {
    const rig = makeRig();
    const engine = engineFor(rig);
    const file = path.join(rig.config.jobsDir, RUN_ID, "settings.json");
    const first = await engine.start(rig.startOptions());
    await outcomeOf(first.handle);
    const fresh = readFileSync(file, "utf8");
    const second = await engine.resume(first.handle, "sess-0001", "next prompt");
    await outcomeOf(second.handle);
    expect(readFileSync(file, "utf8")).toBe(fresh);
    expect(rig.fake.argv().slice(-2)).toEqual(["--resume", "sess-0001"]);
    expect(rig.fake.stdin()).toBe("next prompt");
  });

  // D#749 V2b: the browser flag on the command line the engine really spawns, not only on `claudeArgv`: `--chrome` for the deploy verifier alone, `--no-chrome` for every other role,
  // on a fresh start and on a resume.
  it.each([["executor", false], ["code-reviewer", false], ["security-reviewer", false], ["deploy-verifier", true]] as const)("%s: the spawned command line carries %s browser flag on a start and on a resume", async (role, chrome) => {
    const rig = makeRig();
    const engine = engineFor(rig);
    const first = await engine.start(rig.startOptions({ role }));
    await outcomeOf(first.handle);
    const started = rig.fake.argv();
    const second = await engine.resume(first.handle, "sess-0001", "next prompt");
    await outcomeOf(second.handle);
    const resumed = rig.fake.argv();
    for (const argv of [started, resumed]) {
      expect(argv.includes("--chrome"), role).toBe(chrome);
      expect(argv.includes("--no-chrome"), role).toBe(!chrome);
      expect(argv, role).toContain("--strict-mcp-config");
    }
    expect(resumed.slice(-2)).toEqual(["--resume", "sess-0001"]);
  });

  // Bug 135 part 2: WebFetch and WebSearch are disallowed on the command line the engine really spawns, on a start and on a resume, for EVERY role but the researcher (whose job is web-only).
  it.each(Object.keys(ROLE_TOOLS).filter((role) => role !== "survey"))("%s: the spawned command line disallows the web pair unless the role is the researcher", async (role) => {
    const rig = makeRig();
    const engine = engineFor(rig);
    const first = await engine.start(rig.startOptions({ role }));
    await outcomeOf(first.handle);
    const started = rig.fake.argv();
    const second = await engine.resume(first.handle, "sess-0001", "next prompt");
    await outcomeOf(second.handle);
    for (const argv of [started, rig.fake.argv()]) {
      const web = role === "researcher";
      expect(argv.includes("--disallowedTools"), role).toBe(!web);
      if (!web) expect(argv.slice(argv.indexOf("--disallowedTools") + 1, argv.indexOf("--disallowedTools") + 3), role).toEqual(["WebFetch", "WebSearch"]);
      const tools = argv[argv.indexOf("--tools") + 1]!.split(",");
      expect(tools.includes("WebFetch") && tools.includes("WebSearch"), role).toBe(web);
    }
  });

  it("the researcher's settings file allows the web pair and a Read of its own workspace only (no Bash rule, no edit rule)", async () => {
    const rig = makeRig();
    const { handle } = await engineFor(rig).start(rig.startOptions({ role: "researcher" }));
    await outcomeOf(handle);
    const argv = rig.fake.argv();
    const settings = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1]!, "utf8")) as { permissions: { allow: string[] } };
    expect(settings.permissions.allow).toEqual(["WebFetch", "WebSearch", `Read(//${rig.workdir.slice(1)})`, `Read(//${rig.workdir.slice(1)}/**)`]);
  });

  it("the researcher's Read has three layers: explicit denies for the system trees, the read guard hook, and the CLI's own working-directory block", async () => {
    const rig = makeRig();
    const { handle } = await engineFor(rig).start(rig.startOptions({ role: "researcher" }));
    await outcomeOf(handle);
    const argv = rig.fake.argv();
    const settings = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1]!, "utf8")) as { disableAllHooks: boolean; hooks?: { PreToolUse?: unknown[] }; permissions: { deny: string[]; blockReadsOutsideWorkingDirectories?: boolean } };
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(//proc/**)", "Read(//sys/**)", "Read(//etc/**)"]));
    expect(settings.permissions.deny.some((r) => r.includes(".git"))).toBe(true);
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.disableAllHooks).toBe(false);
    expect(JSON.stringify(settings.hooks?.PreToolUse)).toMatch(/Read/);
    // an unconfined role gets the build read guard only, and gains none of these denies
    const other = makeRig();
    const started = await engineFor(other).start(other.startOptions({ role: "executor" }));
    await outcomeOf(started.handle);
    const oargv = other.fake.argv();
    const osettings = JSON.parse(readFileSync(oargv[oargv.indexOf("--settings") + 1]!, "utf8")) as { disableAllHooks: boolean; permissions: { deny: string[] } };
    expect(osettings.disableAllHooks).toBe(false);
    expect(osettings.permissions.deny).not.toContain("Read(//proc/**)");
  });

  it("the version is on the run: in the outcome, the local log and the first uploaded event", async () => {
    const local: LocalOnlyEvent[] = [];
    const rig = makeRig({ onLocalEvent: (event) => void local.push(event) });
    const { handle } = await engineFor(rig).start(rig.startOptions());
    expect((await outcomeOf(handle)).engineVersion).toBe("2.1.295");
    expect(local[0]).toMatchObject({ seq: 0, type: "engine_version", engine_version: "2.1.295" });
    const records = readFileSync(path.join(rig.config.logDir, `${RUN_ID}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; line: string });
    expect(records[0]).toEqual({ kind: "meta", line: '{"engine_version":"2.1.295"}' });
  });

  it("backstop: an unknown-option exit before the init line is claude_flags_unsupported, with nothing processed and no generic failure", async () => {
    const local: LocalOnlyEvent[] = [];
    const rig = makeRig({ onLocalEvent: (event) => void local.push(event) });
    rig.fake.set("unknown-option", "1");
    const opts = rig.startOptions();
    const { handle } = await engineFor(rig).start(opts);
    expect(await outcomeOf(handle)).toEqual({ status: "failed", failureReason: "claude_flags_unsupported", engineVersion: "2.1.295" });
    expect(opts.events).toEqual([]);
    expect(local.map((event) => event.type)).toEqual(["engine_version"]);
  });

  it("passes no permission mode and declares the settings file's allow rules as --allowedTools, so the CLI has nothing to override", async () => {
    const rig = makeRig();
    const { handle } = await engineFor(rig).start(rig.startOptions());
    expect((await outcomeOf(handle)).status).toBe("ok");
    const argv = rig.fake.argv();
    expect(argv).not.toContain("--permission-mode");
    const settings = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1]!, "utf8")) as { permissions: { allow: string[] } };
    expect(argv.slice(argv.indexOf("--allowedTools") + 1, argv.indexOf("--disallowedTools"))).toEqual(settings.permissions.allow);
    expect(settings.permissions.allow.some((rule) => rule.startsWith(`Edit(//${rig.workdir.slice(1)}`))).toBe(true);
  });

  // The text is the CLI 2.1.295's own (read from the binary), including the warning sign it prefixes.
  const FORCED = "⚠ Permission mode forced to default — CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set (allowed_non_write_users hardening). Declare allowedTools explicitly, or set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to opt out.\n";

  it("fails closed when the CLI says it forced the permission mode: the run is stopped and reported as permission_mode_forced", async () => {
    const local: LocalOnlyEvent[] = [];
    const rig = makeRig({ onLocalEvent: (event) => void local.push(event) });
    rig.fake.set("stderr-first.txt", FORCED);
    rig.fake.set("hang", "1");
    const { handle } = await engineFor(rig).start(rig.startOptions());
    expect(await outcomeOf(handle)).toEqual({ status: "failed", failureReason: "permission_mode_forced", engineVersion: "2.1.295" });
    const child = handle.child as { exitCode: number | null; signalCode: string | null };
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it("matches the warning split across two chunks of stderr", async () => {
    const rig = makeRig();
    rig.fake.set("stderr-first.txt", FORCED.slice(0, 20));
    rig.fake.set("stderr.txt", FORCED.slice(20));
    rig.fake.set("hang", "1");
    const { handle } = await engineFor(rig).start(rig.startOptions());
    expect((await outcomeOf(handle)).failureReason).toBe("permission_mode_forced");
  });

  it("the sandbox tools' directories are on the PATH the agent is started with, after the host's own entries", async () => {
    const rig = makeRig({ envOptions: { extraPathDirs: ["/nix/store/aaa-bubblewrap/bin", "/nix/store/bbb-socat/bin"] } });
    const { handle } = await engineFor(rig).start(rig.startOptions());
    expect((await outcomeOf(handle)).status).toBe("ok");
    const pathLine = rig.fake.envText().split("\n").find((line) => line.startsWith("PATH="))!;
    expect(pathLine.endsWith(":/nix/store/aaa-bubblewrap/bin:/nix/store/bbb-socat/bin")).toBe(true);
  });

  it("an unknown-option message after the init line is not the flag backstop: the run had started", async () => {
    const rig = makeRig();
    rig.fake.set("stderr.txt", "error: unknown option '--x'\n");
    rig.fake.set("exit-code", "1");
    const { handle } = await engineFor(rig).start(rig.startOptions());
    expect((await outcomeOf(handle)).failureReason).not.toBe("claude_flags_unsupported");
  });
});

describe("a model newer than the CLI", () => {
  it("is refused before any job process starts, naming the version needed; no other model is used", async () => {
    const rig = makeRig();
    await expect(engineFor(rig).start({ ...rig.startOptions(), model: "claude-opus-5-6" })).rejects.toMatchObject({ code: "claude_version_unsupported", message: expect.stringContaining("needs Claude Code 2.1.354 or newer") });
    expect(rig.fake.calls().filter((c) => c.includes("--model"))).toEqual([]);
  });
});

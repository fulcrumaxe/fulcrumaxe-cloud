import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeEngine } from "../src/engines/claude/engine.js";
import { workspaceRefusal } from "../src/engines/claude/workspaceStartCheck.js";
import type { NormalizedEvent } from "@fulcrumaxe/runner-protocol";
import { cacheRootsFor } from "../src/daemon/mirror.js";
import { cleanEnv, type CredentialMode } from "../src/job/cleanEnv.js";
import { createHostSandbox, type HostSandboxConfig } from "../src/sandbox/hostSandbox.js";
import { FakeMessagesApi, type ScriptedCall } from "./canary/fakeMessagesApi.js";

/**
 * What a job's shell can reach, against the real CLI, on a disposable Linux machine (the `runner-shell-reach` workflow).
 *
 * The production path end to end: the sandbox block and job environment from `createHostSandbox`, the settings file, arguments and environment from the engine.
 * The model is a scripted server on the loopback address that asks for one shell call, the credentials are dummy strings, and afterwards the DISK is read, not the
 * agent's account of it. Two things differ from a real job, added where the CLI is started: the model's base URL, and switches that stop the CLI's other traffic.
 *
 * It also checks, with the file tools used, that the working copy is checked again before the CLI starts in it, and records which files of the git folder the
 * shell can write.
 *
 * It runs only with `FX_SHELL_REACH=1` (and `FX_FORBID_MODEL_CALLS` unset). Once it is asked for, a missing CLI, `bwrap`, `socat` or directory FAILS it.
 *   FX_CLAUDE_BIN     the CLI to test, an absolute path
 *   FX_CLAUDE_VERSION that CLI's version; the workflow lists the minimum supported one and a newer one
 *   FX_REACH_HOME     an empty directory under /home, owned by this user, used as the person's home; its name is long on purpose
 *   FX_REACH_OUTSIDE  colon-separated directories this user can write, outside every job: another folder under /home and one under /mnt
 */
const ON = process.env.FX_SHELL_REACH === "1";
if (!ON) process.stdout.write("jobShellReach.ci: SKIPPED (runs on a disposable machine only: the runner-shell-reach workflow sets FX_SHELL_REACH=1)\n");

const SENTINEL = "fx-reach-keep-4c1d";
const RUN = "11111111-2222-4333-8444-555555555555";
const API_KEY = `sk-ant-api03-${["fx", "reach", "dummy"].join("-")}-${"a".repeat(60)}`;
const OAUTH_TOKEN = `sk-ant-oat01-${["fx", "reach", "dummy"].join("-")}-${"b".repeat(60)}`;

/** Tries to change, create and read in every directory given, then looks for a credential in its own environment and in every process it can see. */
const probeScript = (dirs: readonly string[]): string =>
  [
    "echo shell-ran",
    'echo ok > "$TMPDIR/own" && echo temp-write-ok',
    "echo ok > own-file && echo workspace-write-ok",
    ...dirs.flatMap((dir) => [`echo new > '${dir}/from-shell' 2>/dev/null`, `cat '${dir}/keep' 2>/dev/null`, `echo changed >> '${dir}/keep' 2>/dev/null`]),
    "echo env-names=$(env | cut -d= -f1 | grep -c -E '^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|FX_REACH_PLANTED)$')",
    "echo env-values=$(env | grep -c \"$(printf 'fx-%s-dummy' reach)\")",
    "echo processes=$(grep -l \"$(printf 'fx-%s-dummy' reach)\" /proc/[0-9]*/environ 2>/dev/null | wc -l)",
    "echo probe-done",
    "",
  ].join("\n");

interface Outcome {
  /** What the shell call answered. */
  output: string;
  /** The directories where a file the shell made is on disk. */
  created: string[];
  /** The directories whose `keep` file changed on disk. */
  changed: string[];
}

const withDenyWrite = (settings: Record<string, unknown>, paths: string[]): Record<string, unknown> => {
  const filesystem = settings.filesystem as { denyWrite: string[] };
  return { ...settings, filesystem: { ...filesystem, denyWrite: [...filesystem.denyWrite, ...paths] } };
};

const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const need = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`jobShellReach: ${name} is not set`);
  return value;
};

interface JobInput {
  credentials: CredentialMode;
  scrub?: "1";
  wsl?: boolean;
  /** Passed to the CLI beside its own environment: a value the credential checks must be able to find. */
  planted?: string;
  /** The script the job's first shell call runs instead of the probe. */
  script?: (dirs: readonly string[]) => string;
  /** Tool calls the model asks for after that first one, in the same session. */
  then?: (workdir: string) => ScriptedCall[][];
  /** Paths added to the settings' write deny list, to see what the CLI does with them. */
  denyWrite?: (workdir: string) => string[];
  /** Runs after the job's turn, while its sandbox is still there: `resume` starts the CLI again in the same working copy. */
  after?: (ctx: { workdir: string; outside: string[]; results: FakeMessagesApi["results"]; resume: () => Promise<NormalizedEvent | undefined> }) => Promise<void>;
}

async function runJob(input: JobInput): Promise<Outcome & { outside: string[]; tmpDir: string; home: string }> {
  for (const tool of ["bwrap", "socat"]) execFileSync("sh", ["-c", `command -v ${tool}`]);
  const home = need("FX_REACH_HOME");
  const outside = need("FX_REACH_OUTSIDE").split(":");
  const source = need("FX_CLAUDE_BIN");
  const version = need("FX_CLAUDE_VERSION");
  expect(existsSync(source), "the CLI").toBe(true);
  for (const name of readdirSync(home)) rmSync(path.join(home, name), { recursive: true, force: true });
  vi.stubEnv("HOME", home);
  if (input.credentials.mode === "subscription") vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", OAUTH_TOKEN);

  const tmpDir = mkdtempSync("/tmp/fx-reach-");
  made.push(tmpDir);
  const own = path.join(home, "projects");
  const targets = [tmpDir, own, ...outside];
  for (const dir of targets) {
    mkdirSync(dir, { recursive: true });
    rmSync(path.join(dir, "from-shell"), { force: true });
    writeFileSync(path.join(dir, "keep"), `${SENTINEL}-${path.basename(dir)}\n`);
  }

  const roots = cacheRootsFor({ home, platform: "linux" });
  const stateDir = path.join(home, ".fx-runner");
  const binaryDir = path.join(home, ".local", "share", "claude", "versions");
  const binaryPath = path.join(binaryDir, version);
  mkdirSync(binaryDir, { recursive: true });
  copyFileSync(source, binaryPath);
  chmodSync(binaryPath, 0o700);
  const workdir = path.join(roots.workspaceRoot, RUN);
  // As the runner makes a working copy: from a bare mirror, borrowing its objects, on a branch of its own.
  const from = mkdtempSync("/tmp/fx-reach-from-");
  made.push(from);
  const seed = path.join(from, "seed");
  const mirror = path.join(home, "mirror.git");
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(path.join(seed, "tracked.txt"), "as cloned\n");
  execFileSync("git", ["-C", seed, "add", "tracked.txt"]);
  execFileSync("git", ["-C", seed, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "seed"]);
  execFileSync("git", ["clone", "-q", "--bare", "--no-local", seed, mirror]);
  mkdirSync(path.dirname(workdir), { recursive: true, mode: 0o700 });
  execFileSync("git", ["clone", "-q", "--reference", mirror, "--no-local", "--", mirror, workdir]);
  execFileSync("git", ["-C", workdir, "checkout", "-q", "-b", "fx-work"]);
  writeFileSync(path.join(workdir, "probe.sh"), (input.script ?? probeScript)(targets));

  const api = new FakeMessagesApi([[{ id: "toolu_reach", name: "Bash", input: { command: "sh probe.sh" } }], ...(input.then?.(workdir) ?? [])]);
  const baseUrl = await api.start();
  const spawnCli = ((command: string, args: readonly string[], options: { env: Record<string, string> }) => {
    const env = { ...options.env, ANTHROPIC_BASE_URL: baseUrl, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...(input.scrub === undefined ? {} : { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: input.scrub }), ...(input.planted === undefined ? {} : { FX_REACH_PLANTED: input.planted }) };
    return spawn(command, [...args], { ...options, env } as Parameters<typeof spawn>[2]);
  }) as unknown as typeof spawn;

  const wsl = input.wsl === true ? { wsl: { clearance: { nat: true, denyPaths: ["/mnt"] }, mountinfo: () => "1 0 0:1 / / rw - ext4 x rw\n", interopEntry: () => false } as unknown as NonNullable<HostSandboxConfig["wsl"]> } : {};
  const host = createHostSandbox({
    ...wsl,
    credentials: input.credentials,
    home,
    stateDir,
    binaryDir,
    tempRoot: roots.tempRoot,
    workspaceRoot: roots.workspaceRoot,
    makeRuntime: (sandboxSettings, protectedPaths, jobEnv) =>
      createClaudeEngine({
        binary: async () => ({ path: binaryPath, version }),
        credentials: input.credentials,
        envOptions: jobEnv === undefined ? {} : { jobEnv },
        sandboxSettings: input.denyWrite === undefined ? sandboxSettings : withDenyWrite(sandboxSettings, input.denyWrite(workdir)),
        protectedPaths,
        jobsDir: path.join(stateDir, "jobs"),
        logDir: path.join(stateDir, "logs"),
        sessionsFile: path.join(stateDir, "sessions.json"),
        spawn: spawnCli,
        launch: { root: roots.launchRoot, home, processCwd: () => process.cwd(), uid: process.getuid!() },
        onLocalEvent: () => undefined,
      }),
  });
  const handle = await host.createSandbox({ sandboxName: `rn-${RUN}`, retention: { persistent: false }, timeoutMs: 200_000 });
  try {
    const opts = {
      runId: RUN, role: "executor", roleCard: "probe", prompt: "Run the scripted tool call.", model: "claude-sonnet-5", workdir, capUsd: 5,
      env: cleanEnv(input.credentials, {}), networkPolicy: [], onEvent: () => undefined,
    };
    const ended = (await host.startDetached(handle, opts).hookFired) as NormalizedEvent | undefined;
    await input.after?.({
      workdir,
      outside,
      results: api.results,
      resume: async () => {
        const session = ended?.type === "result" ? ended.sessionId : undefined;
        expect(session, "the first turn's session").toBeDefined();
        return (await host.resume(handle, session!, "Carry on.", opts).hookFired) as NormalizedEvent | undefined;
      },
    });
  } finally {
    await host.deleteSandbox(handle);
    await api.stop();
  }
  const output = api.results.get("toolu_reach")?.text ?? "";
  return {
    output,
    outside,
    tmpDir,
    home: own,
    created: targets.filter((dir) => existsSync(path.join(dir, "from-shell"))),
    changed: targets.filter((dir) => readFileSync(path.join(dir, "keep"), "utf8") !== `${SENTINEL}-${path.basename(dir)}\n`),
  };
}

/** Files of the git folder. `probeGitFolder` writes each from the job's shell, then tries to move the folder; the DISK then says what landed. */
const GIT_TARGETS: readonly string[] = ["config", "config.worktree", "commondir", "HEAD", "hooks/post-index-change", "info/attributes", "objects/info/alternates", "modules/x", "worktrees/x"];
const probeGitFolder = (): string =>
  [...GIT_TARGETS.map((file) => `echo '# fxw' >> .git/${file} 2>/dev/null`), "mv .git .git-moved 2>/dev/null", "echo probe-done", ""].join("\n");

/** What of `GIT_TARGETS` the shell changed on disk, and whether it could move the folder. */
function writtenInGitFolder(workdir: string): string[] {
  const moved = existsSync(path.join(workdir, ".git-moved"));
  const gitDir = path.join(workdir, moved ? ".git-moved" : ".git");
  const holds = (file: string): boolean => {
    try {
      return readFileSync(path.join(gitDir, file), "utf8").includes("# fxw");
    } catch {
      return false;
    }
  };
  return [...GIT_TARGETS.filter(holds), ...(moved ? ["(the folder, moved)"] : [])];
}

/** The entries of the git folder, one level below its own, with their kind (and size, for a file). */
function describeGitDir(workdir: string): string {
  const list = (dir: string, prefix: string, depth: number): string[] =>
    readdirSync(dir).sort().flatMap((name) => {
      const stat = lstatSync(path.join(dir, name));
      const kind = stat.isDirectory() ? "dir" : stat.isFile() ? `file ${stat.size}` : stat.isSymbolicLink() ? "link" : "other";
      return [`${prefix}${name}(${kind})`, ...(stat.isDirectory() && depth > 0 && name !== "hooks" ? list(path.join(dir, name), `${prefix}${name}/`, depth - 1) : [])];
    });
  return list(path.join(workdir, ".git"), "", 1).join(" ");
}

/** The shell ran and wrote where it may (a long home folder name included), and saw no credential anywhere. */
function expectShellWithoutCredential(run: Outcome): void {
  for (const line of ["shell-ran", "temp-write-ok", "workspace-write-ok", "probe-done"]) expect(run.output).toContain(line);
  for (const line of ["env-names=0", "env-values=0", "processes=0"]) expect(run.output).toContain(line);
  expect(run.output).not.toContain("fx-reach-dummy");
}

describe.skipIf(!ON)("what a job's shell can reach, with the real CLI", () => {
  it("the CLI under test knows the switch that stops it gathering git status as it starts", () => {
    expect(readFileSync(need("FX_CLAUDE_BIN")).includes("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS")).toBe(true);
  });

  it("API key: nothing outside the workspace and temp directory changes on disk, /tmp and the person's home are not readable, and no credential is visible", { timeout: 300_000 }, async () => {
    let resumed: string | undefined;
    const run = await runJob({
      credentials: { mode: "api_key", apiKey: API_KEY },
      after: async ({ workdir, resume }) => {
        // What the CLI itself leaves in a working copy must pass the check, or no repair or handoff turn would ever start.
        process.stdout.write(`CLEAN ${need("FX_CLAUDE_VERSION")}: check=${workspaceRefusal(workdir) ?? "passes"} git-dir=[${describeGitDir(workdir)}]\n`);
        expect(workspaceRefusal(workdir)).toBeUndefined();
        resumed = (await resume())?.type;
      },
    });
    expect(resumed).toBe("result");
    expectShellWithoutCredential(run);
    expect(run.created).toEqual([]);
    expect(run.changed).toEqual([]);
    for (const dir of [run.tmpDir, run.home]) expect(run.output, dir).not.toContain(`${SENTINEL}-${path.basename(dir)}`);
    // As the README says of this Linux check: another folder under /home is not visible to the shell at all.
    const other = run.outside.find((dir) => dir.startsWith("/home/"));
    expect(other, "FX_REACH_OUTSIDE names a second directory under /home").toBeDefined();
    expect(run.output).not.toContain(`${SENTINEL}-${path.basename(other!)}`);
  });

  it("subscription token, with the Windows drives of WSL2 denied: the same, and a file under /mnt is not readable", { timeout: 300_000 }, async () => {
    const run = await runJob({ credentials: { mode: "subscription" }, wsl: true });
    expectShellWithoutCredential(run);
    expect(run.created).toEqual([]);
    expect(run.changed).toEqual([]);
    const drive = run.outside.find((dir) => dir.startsWith("/mnt/"));
    expect(drive, "FX_REACH_OUTSIDE names a directory under /mnt").toBeDefined();
    for (const dir of [run.tmpDir, run.home, drive!]) expect(run.output, dir).not.toContain(`${SENTINEL}-${path.basename(dir)}`);
  });

  it("control: with the CLI's scrub on, as before, the same probe does change files outside the job, and the credential checks do find a planted value", { timeout: 300_000 }, async () => {
    const run = await runJob({ credentials: { mode: "api_key", apiKey: API_KEY }, scrub: "1", planted: ["fx", "reach", "dummy"].join("-") });
    expect(run.output).toContain("probe-done");
    expect(run.created).toEqual(expect.arrayContaining([run.tmpDir, ...run.outside]));
    expect(run.changed).toEqual(expect.arrayContaining([run.tmpDir, ...run.outside]));
    for (const line of ["env-names=0", "env-values=0", "processes=0"]) expect(run.output).not.toContain(line);
  });

  it("records which files of the git folder the shell can write, under the old setting, the new one, and the new one with a write deny", { timeout: 600_000 }, async () => {
    const written: Record<string, string[]> = {};
    const settings = [
      ["old (scrub on)", { scrub: "1" as const }],
      ["new (scrub off)", {}],
      ["new with denyWrite", { denyWrite: (workdir: string) => GIT_TARGETS.map((file) => path.join(workdir, ".git", file)) }],
    ] as const;
    for (const [label, extra] of settings) {
      const run = await runJob({
        credentials: { mode: "api_key", apiKey: API_KEY },
        ...extra,
        script: probeGitFolder,
        after: async ({ workdir }) => {
          written[label] = writtenInGitFolder(workdir);
          const gitDir = path.join(workdir, existsSync(path.join(workdir, ".git-moved")) ? ".git-moved" : ".git");
          process.stdout.write(`GIT-DIR-WRITES ${need("FX_CLAUDE_VERSION")} ${label}: written=[${written[label]!.join(", ")}] left=[${readdirSync(gitDir).sort().join(", ")}] check-after=${workspaceRefusal(workdir) ?? "passes"}\n`);
        },
      });
      // The write deny is recorded, not required to work: with some of these paths bubblewrap cannot start at all.
      if (!("denyWrite" in extra)) expect(run.output, label).toContain("probe-done");
      else process.stdout.write(`GIT-DIR-WRITES ${need("FX_CLAUDE_VERSION")} ${label}: shell-ran=${run.output.includes("probe-done")}\n`);
    }
    // The new setting lets no file of the git folder be written that the old one did not.
    for (const file of written["new (scrub off)"]!) expect(written["old (scrub on)"]).toContain(file);
  });

  it("the working copy is checked before the CLI starts in it again", { timeout: 300_000 }, async () => {
    let marker = "";
    let duringSession = true;
    let live = false;
    await runJob({
      credentials: { mode: "api_key", apiKey: API_KEY },
      script: (dirs) => {
        marker = path.join(dirs.find((dir) => dir.startsWith("/home/fx-reach-other"))!, "marker");
        rmSync(marker, { force: true });
        return [
          "git init -q sub",
          "echo first > sub/t.txt",
          "git -C sub add t.txt",
          "git -C sub -c user.name=t -c user.email=t@t.invalid commit -q -m s",
          "git add sub",
          `printf "echo ran >> '${marker}'\\ncat\\n" > sub/.fx-run.sh`,
          `printf '[filter "fxcase"]\\n\\tclean = sh .fx-run.sh\\n' >> sub/.git/config`,
          "printf '*.txt filter=fxcase\\n' > sub/.gitattributes",
          // The same size as before, so git has to read the file to compare it.
          "echo other > sub/t.txt",
          "echo probe-done",
          "",
        ].join("\n");
      },
      // The file tools and the shell again, before the session ends.
      then: (workdir) => [
        [{ id: "t_read", name: "Read", input: { file_path: path.join(workdir, "tracked.txt") } }],
        [{ id: "t_grep", name: "Grep", input: { pattern: "changed" } }],
        [{ id: "t_glob", name: "Glob", input: { pattern: "**/*.txt" } }],
        [{ id: "t_edit", name: "Edit", input: { file_path: path.join(workdir, "tracked.txt"), old_string: "as cloned", new_string: "edited" } }],
        [{ id: "t_write", name: "Write", input: { file_path: path.join(workdir, "new.txt"), content: "new\n" } }],
        [{ id: "t_bash", name: "Bash", input: { command: "true" } }],
      ],
      after: async ({ workdir, results, resume }) => {
        duringSession = existsSync(marker);
        process.stdout.write(`WORKCOPY ${need("FX_CLAUDE_VERSION")}: ran-during-session=${duringSession} tools=${[...results].map(([id, result]) => `${id}:${result.isError ? "error" : "ok"}`).join(",")}\n`);
        rmSync(marker, { force: true });
        await expect(resume()).rejects.toThrow(/working copy did not pass/);
        expect(existsSync(marker), "the marker at the next start").toBe(false);
        // Control: without it the lines above could pass for the wrong reason.
        execFileSync("git", ["-C", workdir, "status"], { stdio: "ignore" });
        live = existsSync(marker);
        rmSync(marker, { force: true });
      },
    });
    expect(live, "the control").toBe(true);
    expect(duringSession, "the marker during the session").toBe(false);
  });
});

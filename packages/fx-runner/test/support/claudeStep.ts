/**
 * One agent step for the web rehearsal's record mode: the local runner's own sandbox and engine start `claude` (or a stand-in) in a working copy, with a limit of
 * turns and of time. It lives here so that this package's compiler checks it; the rehearsal loads it by path.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync,readFileSync, readlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withSpillDir } from "../../src/daemon/jobHandler.js";
import { createClaudeEngine } from "../../src/engines/claude/engine.js";
import { runInstructionCanary } from "../../src/engines/claude/instructionCanary.js";
import { resolveClaudePath, storedBinarySource } from "../../src/engines/claude/pin.js";
import { cleanEnv } from "../../src/job/cleanEnv.js";
import { ensureLaunchRoot, type LaunchPlace } from "../../src/launchDir.js";
import { createHostSandbox } from "../../src/sandbox/hostSandbox.js";
import { MODEL_HOST } from "../../src/sandbox/sandboxSettings.js";
import { resolveToolchain, toolchainReadPaths } from "../../src/sandbox/toolchain.js";

export interface ClaudeStepSetup {
  /** Everything is written under here: `state`, `work` and `tmp`. */
  root: string;
  /** Run a stand-in program instead of claude: this file, made runnable under `root`. */
  standInSource?: string;
  /** Directories the sandbox may read besides the toolchain. */
  reads: readonly string[];
  /** A directory of Playwright browsers the agent's commands are told of (`PLAYWRIGHT_BROWSERS_PATH`); it must be among `reads`. */
  browsers?: string;
  /** For a test: what builds a step's sandbox, in place of the runner's. Nothing of this process is then watched or ended by it. */
  host?: typeof createHostSandbox;
  say(line: string): void;
}

export interface ClaudeStep {
  name: string;
  role: string;
  prompt: string;
  model: string;
  /** The working copy, directly under `root/work`. */
  copy: string;
  /** Directories this step's sandbox may read besides the toolchain and the setup's own. */
  reads?: readonly string[];
  /** The folder directly under `root/context` with the text the product cut out of this step's prompt: the runner's spill directory. */
  context?: string;
  /** Given to claude as its `--max-turns`, and counted here too. */
  turnLimit: number;
  /** A hook run after each tool call: the product's limit hook (`script`), and what its limits file holds after a turn, written from the turn `at` on. */
  warning?: { at: number; script: string; limits(turn: number): string };
  timeoutMs: number;
  /**
   * Stand-in only: commands run after it, each in the sandbox the product builds for a command of a job (no network, the home hidden, the same settings as the
   * agent's own shell gets), with the agent's real home and without the extra package-manager settings only the product's own check sets.
   */
  tries?: readonly (readonly string[])[];
  /** Called for each message the agent sends: it is at work. */
  alive?: () => void;
}

export interface ClaudeStepOutcome {
  exit: "answer" | "limit" | "error";
  /** The CLI's own last result line. */
  result: Record<string, unknown> | undefined;
  /** Every result line, oldest first: a background command that ends after an answer wakes the agent, which ends a second time. */
  results?: Record<string, unknown>[];
  /** The CLI's token figures: summed over its result lines, else over the messages seen. */
  usage: Record<string, number>;
  turns: number;
  cli: string;
  problem?: string;
}

/** Every agent process, so that stopping this run (Ctrl-C included) ends them: each leads its own process group, which the terminal's signal does not reach. */
const children = new Set<ChildProcess>();
const killAll = (): void => {
  for (const child of children) {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // already gone
    }
  }
};
/** Set by a signal: nothing is started after it. */
let stopped = false;
/** The watch (agentWatch.mjs) is told of each agent's group, so that they end also when this process can no longer do it. */
let watch: ChildProcess | undefined;
const tell = (line: string): void => void watch?.stdin?.write(`${line}\n`);
const tracked = ((command: string, args: string[], options: SpawnOptions) => {
  if (stopped) throw new Error("the recording was stopped");
  const child = spawn(command, args, options);
  if (options.detached && child.pid) {
    children.add(child);
    tell(`+${child.pid}`);
  }
  child.on("close", () => {
    if (children.delete(child)) tell(`-${child.pid}`);
  });
  return child;
}) as typeof spawn;

/**
 * The role the engine starts a recorded step as. The two roles that reach further than their sandbox in the product are started as their nearest kin: the
 * researcher (the web tools) as a panel seat, the deploy verifier (the Chrome flag) as the acceptance tester. A recorded step has neither.
 */
export const engineRole = (role: string): string => (role === "researcher" ? "technical-architect" : role === "deploy-verifier" ? "acceptance-tester" : role);

/** What an agent's command line holds that reaches beyond the sandbox, or nothing: a web tool it is not told to leave alone, or the Chrome flag. */
export function reachesOut(args: readonly string[]): string | undefined {
  if (args.includes("--chrome")) return "the Chrome flag";
  const from = args.indexOf("--disallowedTools");
  const next = from < 0 ? -1 : args.findIndex((arg, at) => at > from && arg.startsWith("--"));
  const denied = from < 0 ? [] : args.slice(from + 1, next < 0 ? undefined : next);
  return ["WebFetch", "WebSearch"].find((tool) => !denied.includes(tool));
}

/**
 * What a recorded step changes in the launch the engine built for it: the cloud's turn limit in place of the runner's fixed one, the warning's hook in the
 * settings file the engine wrote, and the browsers folder in the agent's environment.
 *
 * The hook is the product's own script, which reads its limits at a fixed path of the cloud's sandbox; here that is `files.note`. Hooks are switched on
 * for it alone: `--setting-sources ""` still keeps the person's own out.
 */
export function stepLaunch(args: readonly string[], options: SpawnOptions, step: Pick<ClaudeStep, "turnLimit" | "warning">, files: { note: string; hook: string }, browsers?: string): { args: string[]; options: SpawnOptions } {
  if (step.warning) {
    if (files.hook.includes("'")) throw new Error(`the warning's hook cannot be run from ${files.hook}`);
    writeFileSync(files.hook, step.warning.script.replaceAll("/fx/run-limits.json", files.note), { mode: 0o600 });
    const settingsPath = args[args.indexOf("--settings") + 1]!;
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks?: Record<string, unknown>; disableAllHooks?: boolean };
    settings.disableAllHooks = false;
    settings.hooks = { ...settings.hooks, PostToolUse: [{ hooks: [{ type: "command", command: `/bin/sh '${files.hook}'`, timeout: 5 }] }] };
    chmodSync(settingsPath, 0o600);
    writeFileSync(settingsPath, JSON.stringify(settings));
  }
  // The runner marks its jobs, and the repository's own guard then skips every browser test; a cloud run carries no mark.
  const env: NodeJS.ProcessEnv = { ...options.env, ...(browsers ? { PLAYWRIGHT_BROWSERS_PATH: browsers } : {}) };
  delete env.FX_RUNNER_JOB;
  return {
    args: args.map((arg, at) => (args[at - 1] === "--max-turns" ? String(step.turnLimit) : arg)),
    options: options.env || browsers ? { ...options, env } : options,
  };
}

/** The spawn the engine is given: the agent's own start (the one that names a model) is launched as the step says, every other as it is. */
export function stepSpawn(start: typeof spawn, step: Pick<ClaudeStep, "role" | "turnLimit" | "warning">, files: { note: string; hook: string }, browsers: string | undefined, seen: () => void): typeof spawn {
  return ((command: string, args: string[], options: SpawnOptions) => {
    if (!args.includes("--model")) return start(command, args, options);
    const reach = reachesOut(args);
    if (reach !== undefined) throw new Error(`${step.role} would be started with ${reach}; nothing is started`);
    seen();
    const launched = stepLaunch(args, options, step, files, browsers);
    return start(command, launched.args, launched.options);
  }) as typeof spawn;
}

/** For what record mode starts itself (an install, a clone): ended with the agents by a stop signal and by the watch. */
export const spawnTracked = tracked;

/** The processes this one runs under: its parent, and on up to the outermost `pnpm`. */
function above(): number[] {
  const chain = [process.ppid];
  let upTo = 1;
  for (let pid = process.ppid; pid > 1 && chain.length <= 6; ) {
    try {
      if (/(?:^|[/\0])pnpm(?:\.c?js)?\0/.test(readFileSync(`/proc/${pid}/cmdline`, "utf8"))) upTo = chain.length;
      pid = Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[1]);
    } catch {
      break;
    }
    if (pid > 1) chain.push(pid);
  }
  return chain.slice(0, upTo);
}

function startWatch(): void {
  const pids = above();
  const stops = pids.map((pid) => `/tmp/fx-rehearsal-stop-${process.getuid!()}-${pid}`);
  watch = spawn(process.execPath, [fileURLToPath(new URL("./agentWatch.mjs", import.meta.url)), JSON.stringify({ worker: process.pid, above: pids, stops })], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  watch.unref();
  (watch.stdin as unknown as { unref(): void }).unref();
}

/** The stand-in, copied to where it can be run, with this Node named in its first line. */
function standInAt(root: string, source: string): string {
  const dir = path.join(root, "standin");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "stand-in");
  writeFileSync(file, readFileSync(source, "utf8").replace(/^#!.*\n/, `#!${process.execPath}\n`), { mode: 0o700 });
  writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
  return file;
}

export async function claudeSteps(setup: ClaudeStepSetup): Promise<(step: ClaudeStep) => Promise<ClaudeStepOutcome>> {
  const dir = (name: string): string => {
    const made = path.join(setup.root, name);
    mkdirSync(made, { recursive: true, mode: 0o700 });
    return made;
  };
  const home = os.homedir();
  const [stateDir, workspaceRoot, tempRoot] = [dir("state"), dir("work"), dir("tmp")];
  const uid = process.getuid!();
  const launch: LaunchPlace = { root: path.join(os.tmpdir(), `fx-rehearsal-launch-${uid}`), home, processCwd: () => process.cwd(), uid };
  if (!setup.host) {
    process.once("exit", killAll);
    startWatch();
    // SIGHUP is a closed terminal: without this the agents, each in its own process group, would go on with no time limit. Inside the test runner `process.exit`
    // only throws, so this process ends itself by a signal nothing catches; what was recorded is on disk after every step.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(signal, () => {
        stopped = true;
        killAll();
        process.kill(process.pid, "SIGKILL");
      });
    }
  }
  // The CLI's own sign-in only: record mode refuses when a token or key is in the shell.
  const credentials = { mode: "subscription" } as const;

  const binaryPath = setup.standInSource ? standInAt(setup.root, setup.standInSource) : resolveClaudePath(process.env.PATH!);
  const binaryDir = path.dirname(binaryPath);
  const toolchain = resolveToolchain(process.env.PATH!, { home, stateDir, binaryDir, jobAreas: [workspaceRoot, tempRoot] });
  if (!setup.standInSource) {
    // The runner's own check that this claude reads none of this machine's instruction files; one short model turn.
    const checked = await runInstructionCanary({ binaryPath, env: cleanEnv(credentials), spawn: tracked, tempRoot: ensureLaunchRoot(launch) });
    if (!checked.ok) throw new Error(`the instruction-file check did not pass (${checked.reason}); nothing was recorded`);
    setup.say("record: the instruction-file check passed");
  }
  let cli = path.basename(binaryPath);
  try {
    // The native installer's `claude` is a link to a file named after its version.
    cli = path.basename(readlinkSync(binaryPath));
  } catch {
    // not a link
  }

  return async (step) => {
    if (stopped) throw new Error("the recording was stopped");
    // Read off the command line the agent is really started with, whatever role table led there.
    let seen = false;
    const runId = randomUUID();
    // The warning's hook reads this file, which is there only once the warning is due.
    const note = path.join(dir("warn"), `${runId}.json`);
    const files = { note, hook: path.join(dir("warn"), `${runId}.sh`) };
    const agentSpawn = stepSpawn(tracked, step, files, setup.browsers, () => (seen = true));
    // As the runner does for a job with cut text: its folder is the one place outside the copy the file tools may read.
    const host = (setup.host ?? createHostSandbox)({
      spillRoot: dir("context"),
      credentials,
      home,
      stateDir,
      binaryDir,
      tempRoot,
      workspaceRoot,
      toolchainReadPaths: [...toolchainReadPaths(toolchain), ...setup.reads, ...(step.reads ?? [])],
      makeRuntime: (sandboxSettings, protectedPaths, jobEnv) =>
        createClaudeEngine({
          binary: storedBinarySource({ storedPath: binaryPath, cacheDir: stateDir, spawn: tracked, launch }),
          credentials,
          envOptions: jobEnv ? { jobEnv } : {},
          sandboxSettings,
          protectedPaths,
          jobsDir: path.join(stateDir, "jobs"),
          logDir: path.join(stateDir, "logs"),
          sessionsFile: path.join(stateDir, "sessions.json"),
          spawn: agentSpawn,
          launch,
        }),
    });
    const sandbox = withSpillDir(host, step.context);
    const turns = new Set<string>();
    /** Tokens by message, for a run that was ended before its last line. */
    const spent = new Map<string, Record<string, number>>();
    let exit: ClaudeStepOutcome["exit"] = "answer";
    let problem: string | undefined;
    const handle = await sandbox.createSandbox({ sandboxName: step.name, retention: { persistent: false }, timeoutMs: step.timeoutMs });
    try {
      {
        const run = await sandbox.startDetached(handle, {
          runId,
          role: engineRole(step.role),
          roleCard: "",
          prompt: step.prompt,
          model: step.model,
          workdir: step.copy,
          capUsd: 0,
          env: cleanEnv(credentials),
          networkPolicy: [{ host: MODEL_HOST, purpose: "model" }],
          onEvent: (event) => {
            if (event.type !== "assistant" || !event.messageId) return;
            step.alive?.();
            turns.add(event.messageId);
            if (step.warning && turns.size >= step.warning.at) writeFileSync(note, step.warning.limits(turns.size), { mode: 0o600 });
            const u = event.usage;
            if (u) spent.set(event.messageId, { input_tokens: u.inputTokens, output_tokens: u.outputTokens, cache_read_input_tokens: u.cacheReadTokens ?? 0, cache_creation_input_tokens: u.cacheWriteTokens ?? 0 });
            if (turns.size <= step.turnLimit || exit !== "answer") return;
            exit = "limit";
            // Not awaited: stopping waits for the run's events, and this is one of them.
            void sandbox.stop(handle).catch(() => undefined);
          },
        });
        await run.hookFired;
      }
      for (const argv of setup.standInSource ? (step.tries ?? []) : []) {
        const launched = host.checkLaunch(handle, argv, false);
        if (!launched || "refused" in launched) throw new Error(`${argv.join(" ")}: no sandbox for it (${launched?.refused ?? "not launched"})`);
        const env: NodeJS.ProcessEnv = { ...launched.env, HOME: home };
        delete env.pnpm_config_offline;
        delete env.pnpm_config_minimum_release_age;
        const ran = await new Promise<{ code: number | null; out: string }>((done) => {
          const child = tracked(launched.tool, launched.args, { cwd: step.copy, env, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"] });
          let out = "";
          for (const stream of [child.stdout, child.stderr]) stream!.on("data", (data) => (out = (out + String(data)).slice(-4000)));
          (child.stdio[3] as import("node:stream").Writable).end(launched.feed ?? "");
          const limit = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), 240_000);
          child.on("close", (code) => (clearTimeout(limit), done({ code, out })));
        });
        setup.say(`record: in the sandbox, ${argv.join(" ")}: exit ${ran.code}`);
        if (ran.code !== 0) throw new Error(`${argv.join(" ")} failed in the sandbox: ${ran.out.split("\n").filter((line) => /ERR|rror|EACCES|denied/.test(line)).slice(0, 4).join(" | ")}`);
      }
    } catch (error) {
      if (exit === "answer") exit = /sandbox_timeout/.test(String(error)) ? "limit" : "error";
      problem = String((error as Error).message).split("\n")[0];
    } finally {
      // Ends this step's own process group; the steps running beside it go on.
      await sandbox.deleteSandbox(handle);
    }
    if (exit === "answer" && !seen) {
      exit = "error";
      problem = "the agent's command line was not seen, so what it could reach was not checked";
    }
    // Turns and tokens are the CLI's own figures, from the run's local log.
    const log = path.join(stateDir, "logs", `${runId}.jsonl`);
    const { results, usage: summed, turns: counted } = resultFigures(existsSync(log) ? readFileSync(log, "utf8") : "");
    const result = results.at(-1);
    if (exit === "answer" && result?.subtype === "error_max_turns") exit = "limit";
    if (exit === "answer" && (!result || result.is_error)) exit = "error";
    const usage: Record<string, number> = {};
    for (const one of spent.values()) for (const [key, n] of Object.entries(one)) usage[key] = (usage[key] ?? 0) + n;
    return { exit, result, results, usage: results.length > 0 ? summed : usage, turns: results.length > 0 ? counted : turns.size, cli, ...(problem ? { problem } : {}) };
  };
}

/** A run log's result lines, with their token figures and turns added up: the CLI counts each of those for its own result alone. */
export function resultFigures(log: string): { results: Record<string, unknown>[]; usage: Record<string, number>; turns: number } {
  const results: Record<string, unknown>[] = [];
  const usage: Record<string, number> = {};
  let turns = 0;
  for (const line of log.split("\n").filter(Boolean)) {
    const entry = JSON.parse(line) as { kind: string; line: string };
    if (entry.kind !== "stdout" || !entry.line.startsWith("{") || !entry.line.includes('"type":"result"')) continue;
    const result = JSON.parse(entry.line) as Record<string, unknown>;
    if (result.type !== "result") continue;
    results.push(result);
    turns += Number(result.num_turns ?? 0);
    for (const [key, n] of Object.entries((result.usage ?? {}) as Record<string, unknown>)) if (typeof n === "number") usage[key] = (usage[key] ?? 0) + n;
  }
  return { results, usage, turns };
}

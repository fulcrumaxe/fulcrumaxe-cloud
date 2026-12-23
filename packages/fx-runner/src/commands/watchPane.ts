/**
 * The two commands a tmux pane runs (D#6 R4a-7); neither is for typing by hand, so neither is in `--help`.
 *  - `__watch <run>`: renders the job's local transcript live (the renderer of `fx-runner logs`) until the job's record is gone. It never
 *    starts or signals the agent, so a crash of tmux or this pane cannot touch the job.
 *  - `__takeover <run>`: after the daemon has stopped the agent and recorded the take-over, resumes the agent's session interactively in the
 *    job's workspace, under the job's own settings and sandbox, with the person approving each action. Any API key comes from this
 *    program's own config (`credentialsOf`), into that one process's environment, never into tmux. The daemon pushes nothing for the run.
 */
import path from "node:path";
import { CliError } from "../cliError.js";
import { loadRegistration } from "../config.js";
import type { CommandContext, Flags } from "../context.js";
import { cleanEnv } from "../job/cleanEnv.js";
import { omitsDevToken } from "../runnerSettings.js";
import { clearTakeover, isRunId, readEntry, readLogFrom, removeEntry } from "../watch/layout.js";
import { renderLogRecord } from "./logs.js";
import { credentialsOf, localTools, sandboxShimDirs, untrustedToolLine, type RunHost } from "./run.js";

const POLL_MS = 500;

function runIdOf(flags: Flags): string {
  const run = flags.get("run");
  if (typeof run !== "string" || !isRunId(run)) throw new CliError("expected a run id", 2);
  return run.toLowerCase();
}

export async function watchCommand(flags: Flags, ctx: CommandContext, sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<number> {
  const runId = runIdOf(flags);
  const file = path.join(ctx.stateDir, "logs", `${runId}.jsonl`);
  let offset = 0;
  for (;;) {
    // Whether the job is over is read before the log, so the last lines it wrote are still shown.
    const over = readEntry(ctx.stateDir, runId) === undefined;
    const { text, next } = readLogFrom(file, offset);
    offset = next;
    for (const line of text.split("\n")) if (line !== "") for (const out of renderLogRecord(runId, line)) ctx.out(out);
    if (over) {
      ctx.out("The job has ended.");
      return 0;
    }
    await sleep(POLL_MS);
  }
}

export async function takeoverPaneCommand(flags: Flags, ctx: CommandContext, host: RunHost): Promise<number> {
  const runId = runIdOf(flags);
  const entry = readEntry(ctx.stateDir, runId);
  if (entry === undefined || entry.taken_over !== true) throw new CliError("take_over_not_handed: this run was not handed over to you", 1);
  const registration = loadRegistration(ctx.stateDir);
  if (!registration) throw new CliError("not registered; run: fx-runner register --code-stdin --credential-mode <mode> --cloud-url <url>");
  const credentials = credentialsOf(registration, ctx);
  const searchPath = cleanEnv(credentials).PATH ?? "";
  const { binaryPath, toolDirs } = localTools(host, searchPath);
  // D#587 (CWE-426): the person's session runs the job's own sandbox settings, and the CLI starts `bwrap` and `socat` by name, so it gets the same runner-owned link directory at the FRONT of its PATH as a job does.
  // A sandbox tool with no copy only root can change, or a link directory that cannot be made safely, means no session: the sandbox would otherwise be started from a copy somebody else could have put there.
  const untrusted = untrustedToolLine(host, searchPath);
  if (untrusted !== undefined) throw new CliError(untrusted.replace(/^fx-runner: /, "").replace("; no job is started", "; the take-over is not started"), 1);
  const shimmed = sandboxShimDirs(host, searchPath, ctx.stateDir);
  if (shimmed.refusal !== undefined) throw new CliError(`the job sandbox is off: ${shimmed.refusal}; the take-over is not started`, 1);
  ctx.out("You have taken over this run. The agent was stopped and nothing more is sent to the cloud for it; the runner pushes nothing.");
  const onStart = (): void => ctx.out("Commit and push with your own git when you are done. Each action asks for your approval.");
  try {
    return (await host.engine.takeOver({ pid: host.pid, binaryPath, credentials, envOptions: { extraPathDirs: toolDirs, frontPathDirs: shimmed.dirs, omitSubscriptionToken: omitsDevToken(ctx.stateDir) }, stateDir: ctx.stateDir, runId, role: entry.role, browserMethod: entry.browser_method, onStart })) ?? 1;
  } catch (error) {
    // The run is already stopped and reported as taken over, so say where its work is. The check cannot be made before the stop: the agent is still writing then.
    const workspace = (error as { workspace?: unknown } | null)?.workspace;
    if (typeof workspace === "string") {
      ctx.out(`No agent session was opened: ${(error as Error).message}`);
      ctx.out(`The run's working copy is at ${workspace}. Look at its .git folder before you run git in it.`);
    }
    throw error;
  } finally {
    removeEntry(ctx.stateDir, runId);
    clearTakeover(ctx.stateDir, runId);
  }
}

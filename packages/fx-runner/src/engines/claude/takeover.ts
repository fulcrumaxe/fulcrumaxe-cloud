import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { SESSION_ID_PATTERN, type BrowserMethod } from "@fulcrumaxe/runner-protocol";
import { roleToolsFor, webToolsFor } from "../../job/roleTools.js";
import { holdOnDisk } from "../../job/workspaceHolds.js";
import { isPrunableName } from "../../job/workspacePrune.js";
import { baseToolNames } from "./argv.js";
import { jobDirFor } from "./engine.js";
import { EngineRefusal } from "./refusal.js";
import { readSessionIndex } from "./session.js";
import { CREDENTIAL_ENV_NAMES } from "../../job/cleanEnv.js";
import { WORKSPACE_REFUSED, workspaceRefusal } from "./workspaceStartCheck.js";

/**
 * Runs the person's interactive session in `cwd` with the workspace held for as long as it lasts (D#587 FU-318). The runner's prune, in any runner process of
 * this user, then leaves the directory alone however long the session sits unchanged; the hold ends with the session, or with this process if it dies.
 * A workspace under another name is not one the prune removes, so it is not held. A hold that cannot be written refuses the takeover before the session starts.
 */
export async function runHeldTakeover<T>(cwd: string, pid: number, run: () => Promise<T>): Promise<T> {
  const name = path.basename(cwd);
  const release = isPrunableName(name) ? holdOnDisk(path.dirname(cwd), name, pid) : undefined;
  try {
    return await run();
  } finally {
    release?.();
  }
}

/** The session a run was in, from the first stream line of its own transcript that names one. */
export function sessionOfRun(logFile: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(logFile, "utf8");
  } catch {
    // fx-swallow-ok: no transcript means no session to resume
    return undefined;
  }
  for (const line of text.split("\n")) {
    if (!line.includes("session_id")) continue;
    try {
      const entry = JSON.parse(line) as { kind?: unknown; line?: unknown };
      const message = entry.kind === "stdout" && typeof entry.line === "string" ? (JSON.parse(entry.line) as { session_id?: unknown }) : undefined;
      if (typeof message?.session_id === "string" && SESSION_ID_PATTERN.test(message.session_id) && !message.session_id.startsWith("-")) return message.session_id;
    } catch {
      // fx-swallow-ok: a line that is not JSON names no session
    }
  }
  return undefined;
}

/** A take-over refused after the run was already handed over: `workspace` is the person's own path, printed to them and sent nowhere. */
export class TakeoverRefused extends EngineRefusal {
  constructor(detail: string, readonly workspace: string) {
    super("bad_start_options", detail);
  }
}

/** True when a job's settings file has the shell sandbox leave out every credential variable. */
function hidesCredentials(settingsPath: string): boolean {
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { sandbox?: { credentials?: { envVars?: ReadonlyArray<{ name?: unknown; mode?: unknown }> } } };
    const envVars = settings.sandbox?.credentials?.envVars ?? [];
    return CREDENTIAL_ENV_NAMES.every((name) => envVars.some((entry) => entry.name === name && entry.mode === "deny"));
  } catch {
    // fx-swallow-ok: settings that cannot be read as that shape are not used
    return false;
  }
}

/**
 * The interactive resume of a taken-over run (D#6 R4a-7): the same job settings file (which carries the sandbox), the same MCP file and tool
 * list, no `-p`, and `--permission-mode default` so the person approves each action. The workspace is the one the session index recorded.
 */
export function takeoverCommand(input: { stateDir: string; runId: string; role: string; browserMethod?: BrowserMethod | undefined }): { argv: string[]; cwd: string } {
  const jobDir = jobDirFor(path.join(input.stateDir, "jobs"), input.runId);
  const settingsPath = path.join(jobDir, "settings.json");
  const mcpPath = path.join(jobDir, "mcp.json");
  const sessionId = sessionOfRun(path.join(input.stateDir, "logs", `${input.runId}.jsonl`));
  if (sessionId === undefined || !existsSync(settingsPath) || !existsSync(mcpPath)) throw new EngineRefusal("bad_start_options", "this run has no session or settings to resume");
  const known = readSessionIndex(path.join(input.stateDir, "sessions.json"))[sessionId];
  if (known === undefined || !existsSync(known.workspace)) throw new EngineRefusal("bad_start_options", "this run's workspace is gone");
  // A run made by an older runner has settings that leave the credential to the CLI's scrub, which is now off: they are never used again.
  if (!hidesCredentials(settingsPath)) throw new TakeoverRefused("this run was made by an older version of the runner and cannot be taken over", known.workspace);
  const refused = workspaceRefusal(known.workspace);
  if (refused !== undefined) throw new TakeoverRefused(`${WORKSPACE_REFUSED} (${refused})`, known.workspace);
  const argv = [
    "--resume", sessionId,
    "--setting-sources", "",
    "--settings", settingsPath,
    "--strict-mcp-config",
    "--mcp-config", mcpPath,
    "--tools", baseToolNames(roleToolsFor(input.role, input.browserMethod)).join(","),
    ...(webToolsFor(input.role) ? [] : ["--disallowedTools", "WebFetch", "WebSearch"]),
    "--disable-slash-commands",
    "--permission-mode", "default",
    // A playwright job drives the fxverify server in its MCP file; the person's own "Chrome on by default" setting must not add the extension's tools to it (as in the job's own command line).
    ...(input.browserMethod === "playwright_runner" ? ["--no-chrome"] : []),
  ];
  return { argv, cwd: known.workspace };
}

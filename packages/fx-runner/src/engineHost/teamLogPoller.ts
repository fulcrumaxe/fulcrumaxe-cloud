/**
 * D#587 bug 71: on a hosted engine nothing ran the engine's team-log poll, so a `needs-boss` team-log line never became the `ask_raised` event the cloud's Inbox shows.
 *
 * The engine runs `scripts/engine-team-log-poll.py` at the end of its own loop tick (`append-loop-metrics.sh`), which is driven by the engine's cron script or by a merge
 * hook. A hosted Team Lead has neither: the host's ticks send it messages and nothing else runs. So the host runs the script itself, as a short child process (no
 * Claude turn), the way `inboxReader.ts` runs the inbox reader. The host reads no comment and builds no event: the script classifies the lines and writes the events.
 * The same cycle runs the engine's `engine-plan-snapshot.py --if-changed`, which the loop tick also runs and which sends nothing when the plan has not changed.
 * Not covered here: the engine's `loop_tick` and `engine_heartbeat` rows (the host's own `tick_*` and `host_heartbeat` events stand in for them).
 */
import type { EngineLayout } from "@fulcrumaxe/runner-protocol";
import { engineScriptPath } from "./engineScripts.js";
import type { ProcessReport, ProcessSpec } from "./inboxReader.js";

/**
 * D#587 bug 118: how long the poll script lets ONE `gh` call run (its own `ENGINE_TEAM_LOG_GH_TIMEOUT`, which the script defaults to 120 s). The script makes a few calls in a row (the issue lookup, the comment list, one read per open ask),
 * and over the session's proxy a call can take several seconds, so the host sets the script's limit itself instead of living with a default that is longer than the host's own.
 */
export const GH_CALL_TIMEOUT_S = 45;
/** How long the whole poll may run before the host kills it: longer than one `gh` call's limit, so a slow call is ended by the script (which exits with its own error) and not by the host's kill, with room for the script's few calls after it. */
export const POLL_TIMEOUT_MS = 150_000;
/** The plan snapshot's limit in the loop tick. */
export const SNAPSHOT_TIMEOUT_MS = 10_000;
/** The least time between two timed runs. */
export const POLL_EVERY_MS = 90_000;
/** D#587 bug 116: how often the "no engine script found" line is said again (it was said once, so a host that never found the script stayed quiet for good). */
export const MISSING_SAY_EVERY_MS = 10 * 60_000;

export interface TeamLogPoller {
  /** Runs the engine's poll once. True when it ran and exited 0; false when the script is missing, failed or timed out. Never throws. */
  run(): Promise<boolean>;
}

export interface TeamLogPollerOptions {
  stateDir: string;
  /** The engine's checkout (the bridge state's `repo_checkout`). */
  checkout: string;
  /** The host's fixed environment; the state directory is added to it. */
  env: Record<string, string>;
  runProcess?: ((spec: ProcessSpec) => Promise<boolean>) | undefined;
  scriptExists?: ((file: string) => boolean) | undefined;
  /** The install's layout (engineScripts.ts); left out, read from the checkout's install record. */
  layout?: ((checkout: string) => EngineLayout | null) | undefined;
  log?: ((line: string) => void) | undefined;
  /** The clock of the missing-script line's rate limit. */
  now?: (() => number) | undefined;
  /** Removes secrets the generic patterns cannot know (the session's repository tokens) from the poll's error output before it is logged. */
  redact?: ((text: string) => string) | undefined;
}

/** Patterns of a credential in text: a GitHub token of any prefix, a Basic or Bearer value, a `password=` pair, the `user:secret` part of any `scheme://user:secret@host` URL. */
const SECRET_PATTERNS: readonly RegExp[] = [/\bgh[pousr]_[A-Za-z0-9_]+/g, /\bgithub_pat_[A-Za-z0-9_]+/g, /\bx-access-token:[^\s@]+/g, /\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, /\b(?:password|passwd|token|secret)=\S+/gi, /(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+(?=@)/gi];
/** The most characters of error output one log line carries. */
export const STDERR_LOG_MAX = 300;
/** The last of a process's error output as one printable line: secrets replaced, control characters (so any line break) turned into spaces, cut to `STDERR_LOG_MAX`. Empty when there was none. */
export function loggableTail(text: string, redact?: (text: string) => string): string {
  const cleaned = SECRET_PATTERNS.reduce((acc, pattern) => acc.replace(pattern, "[redacted]"), redact === undefined ? text : redact(text))
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  return cleaned.length > STDERR_LOG_MAX ? `...${cleaned.slice(-STDERR_LOG_MAX)}` : cleaned;
}
/** How a run ended, in words. */
export const endingOf = (report: ProcessReport | undefined): string => (report === undefined ? "it could not be started" : report.timedOut ? "it ran out of time" : report.code === null ? "it did not start or was killed" : `it exited with code ${String(report.code)}`);

export function createTeamLogPoller(options: TeamLogPollerOptions): TeamLogPoller {
  const lookup = { exists: options.scriptExists, layout: options.layout };
  const runProcess = options.runProcess;
  const now = options.now ?? Date.now;
  let missingSaidAt: number | undefined;
  let lastFailureSaid: string | undefined;
  const say = (line: string): void => {
    try {
      options.log?.(line);
    } catch {
      // fx-swallow-ok: a log that cannot be written must not stop the host
    }
  };
  // the script's own limit for one gh call (see GH_CALL_TIMEOUT_S), unless the host's environment already names one
  const env = { ENGINE_TEAM_LOG_GH_TIMEOUT: String(GH_CALL_TIMEOUT_S), ...options.env, AUTONOMOUS_TEAM_STATE_DIR: options.stateDir };
  return {
    async run() {
      if (options.checkout === "" || runProcess === undefined) return false;
      // looked up at each run, in the one folder the install's recorded layout uses: `.fulcrumaxe/engine/scripts` for layout 2, `scripts` for layout 1 (engineScripts.ts)
      const script = engineScriptPath(options.checkout, "engine-team-log-poll.py", lookup);
      if (script === undefined) {
        if (missingSaidAt === undefined || now() - missingSaidAt >= MISSING_SAY_EVERY_MS) {
          missingSaidAt = now();
          say("engine-team-log-poll.py is not in the folder its recorded engine layout uses (.fulcrumaxe/engine/scripts, or scripts for layout 1), or the layout is unknown, so team-log asks do not become Inbox items (an older engine, or an install that is not finished)");
        }
        return false;
      }
      const snapshot = engineScriptPath(options.checkout, "engine-plan-snapshot.py", lookup);
      let ok = false;
      let report: ProcessReport | undefined;
      try {
        ok = await runProcess({ file: "python3", args: [script], cwd: options.checkout, env, timeoutMs: POLL_TIMEOUT_MS, report: (r) => void (report = r) });
      } catch {
        // fx-swallow-ok: the reason could name a path; the line below says that it could not be started
      }
      if (ok) lastFailureSaid = undefined;
      else {
        // D#587 bug 118: the line says how the run ended and gives the (redacted, bounded) last of its error output, so the next failure says why; it is said again only when that text changes
        const tail = report === undefined ? "" : loggableTail(report.stderr, options.redact);
        const line = `the engine's team-log poll failed or timed out (${endingOf(report)}${tail === "" ? "" : `; its error output: ${tail}`}); it is tried again later`;
        if (line !== lastFailureSaid) {
          lastFailureSaid = line;
          say(line);
        }
      }
      if (snapshot !== undefined) {
        try {
          await runProcess({ file: "python3", args: [snapshot, "--if-changed"], cwd: options.checkout, env, timeoutMs: SNAPSHOT_TIMEOUT_MS });
        } catch {
          // fx-swallow-ok: the plan snapshot is best effort, as in the loop tick
        }
      }
      return ok;
    },
  };
}

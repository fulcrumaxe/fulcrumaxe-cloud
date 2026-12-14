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
import type { ProcessSpec } from "./inboxReader.js";

/** The loop tick's own limit for the poll. */
export const POLL_TIMEOUT_MS = 60_000;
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
}

export function createTeamLogPoller(options: TeamLogPollerOptions): TeamLogPoller {
  const lookup = { exists: options.scriptExists, layout: options.layout };
  const runProcess = options.runProcess;
  const now = options.now ?? Date.now;
  let missingSaidAt: number | undefined;
  let warnedFailed = false;
  const say = (line: string): void => {
    try {
      options.log?.(line);
    } catch {
      // fx-swallow-ok: a log that cannot be written must not stop the host
    }
  };
  const env = { ...options.env, AUTONOMOUS_TEAM_STATE_DIR: options.stateDir };
  return {
    async run() {
      if (options.checkout === "" || runProcess === undefined) return false;
      // looked up at each run: `.fulcrumaxe/engine/scripts` first, `scripts` second (engineScripts.ts)
      const script = engineScriptPath(options.checkout, "engine-team-log-poll.py", lookup);
      if (script === undefined) {
        if (missingSaidAt === undefined || now() - missingSaidAt >= MISSING_SAY_EVERY_MS) {
          missingSaidAt = now();
          say("engine-team-log-poll.py is in the folder its recorded engine layout uses (.fulcrumaxe/engine/scripts, or scripts for layout 1), or the layout is unknown, so team-log asks do not become Inbox items (an older engine, or an install that is not finished)");
        }
        return false;
      }
      const snapshot = engineScriptPath(options.checkout, "engine-plan-snapshot.py", lookup);
      let ok = false;
      try {
        ok = await runProcess({ file: "python3", args: [script], cwd: options.checkout, env, timeoutMs: POLL_TIMEOUT_MS });
      } catch {
        // fx-swallow-ok: the reason could name a path; one fixed line (said once) tells it
      }
      if (!ok && !warnedFailed) {
        warnedFailed = true;
        say("the engine's team-log poll failed or timed out; it is tried again later");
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

/**
 * D#587 bug 71: on a hosted engine nothing ran the engine's team-log poll, so a `needs-boss` team-log line never became the `ask_raised` event the cloud's Inbox shows.
 *
 * The engine runs `scripts/engine-team-log-poll.py` at the end of its own loop tick (`append-loop-metrics.sh`), which is driven by the engine's cron script or by a merge
 * hook. A hosted Team Lead has neither: the host's ticks send it messages and nothing else runs. So the host runs the script itself, as a short child process (no
 * Claude turn), the way `inboxReader.ts` runs the inbox reader. The host reads no comment and builds no event: the script classifies the lines and writes the events.
 * The same cycle runs the engine's `engine-plan-snapshot.py --if-changed`, which the loop tick also runs and which sends nothing when the plan has not changed.
 * Not covered here: the engine's `loop_tick` and `engine_heartbeat` rows (the host's own `tick_*` and `host_heartbeat` events stand in for them).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import type { ProcessSpec } from "./inboxReader.js";

/** The loop tick's own limit for the poll. */
export const POLL_TIMEOUT_MS = 60_000;
/** The plan snapshot's limit in the loop tick. */
export const SNAPSHOT_TIMEOUT_MS = 10_000;
/** The least time between two timed runs. */
export const POLL_EVERY_MS = 90_000;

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
  log?: ((line: string) => void) | undefined;
}

export function createTeamLogPoller(options: TeamLogPollerOptions): TeamLogPoller {
  const script = path.join(options.checkout, "scripts", "engine-team-log-poll.py");
  const snapshot = path.join(options.checkout, "scripts", "engine-plan-snapshot.py");
  const exists = options.scriptExists ?? existsSync;
  const runProcess = options.runProcess;
  let warnedMissing = false;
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
      if (!exists(script)) {
        if (!warnedMissing) {
          warnedMissing = true;
          say("this engine version does not turn team-log asks into Inbox items");
        }
        return false;
      }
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
      if (exists(snapshot)) {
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

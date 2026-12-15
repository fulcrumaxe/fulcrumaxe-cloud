/**
 * BUG-26: the host's way of getting cloud commands handed over while no turn is running.
 *
 * The bridge writes each signed command into `engine-inbox/`. The only reader of that folder is the engine's own script (`scripts/engine-inbox.py`, run as
 * `python3 scripts/engine-inbox.py run`): it checks each command (the dial allowlist and ceiling, whether an ask is still open, the halt file), applies `set_dial`
 * and `answer_ask` itself with an outcome, and hands the kinds the host applies over into `engine-host-inbox/`. The engine runs it at the end of every loop tick,
 * which is a Team Lead turn, and the host starts a turn only when it has work. With no turn running nothing ran it, so commands waited until the bridge acked
 * them `not_confirmed`.
 *
 * Here the host runs that same script itself, as a short child process (a timeout, no Claude turn), when `engine-inbox/` holds a command. The host never reads
 * `engine-inbox/` itself and never applies anything from it: if the script is missing or fails, the files stay where they are and the bridge's timeout applies as
 * before. The ticker runs it only while no turn is in flight (a turn's own tick runs the reader) and sends no turn while it runs.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { EngineLayout } from "@fulcrumaxe/runner-protocol";
import { engineScriptPath } from "./engineScripts.js";

/** How long the engine's reader waits for its own lock (`<state>/engine-inbox.lock`) before it exits 0 having touched nothing. */
export const READER_LOCK_WAIT_MS = 45_000;
/** The loop tick's limit for a reader pass. The host's child may wait the whole lock wait first, so it keeps the full pass on top of it. */
export const READER_PASS_MS = 60_000;
export const READER_TIMEOUT_MS = READER_LOCK_WAIT_MS + READER_PASS_MS;
/** The marker an engine reader that holds the lock carries; one that lacks it can overlap other runs. */
const LOCK_MARKER = "engine-inbox.lock";
const NAME = /^[1-9][0-9]{0,15}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

export interface InboxReader {
  /** True when `engine-inbox/` holds at least one command file. A folder that is missing, a link, someone else's or open to others counts as none. Never throws. */
  pending(): boolean;
  /** Runs the engine's reader once. True when it ran and exited 0; false when the script is missing, it failed or it timed out. Never throws. */
  run(): Promise<boolean>;
}

/** D#587 bug 118: how one short process ended, for the host log line that says why a run failed. `stderr` is the LAST `STDERR_KEEP` characters, raw: the caller redacts the whole of it and only then cuts it to a log line (the raw cut is far larger than a log line, so a secret it splits sits at the far end and never reaches the line). */
export interface ProcessReport {
  /** The exit code; null when the process was killed by a signal (the timeout) or never started. */
  code: number | null;
  timedOut: boolean;
  stderr: string;
}
/** The most error output a report carries. */
export const STDERR_KEEP = 16_384;

export interface ProcessSpec {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Called once when the process has ended (or could not start). When it is given, the process's error output is read (bounded); left out, it is discarded as before. */
  report?: ((report: ProcessReport) => void) | undefined;
}

export interface InboxReaderOptions {
  stateDir: string;
  /** The engine's checkout (the bridge state's `repo_checkout`). */
  checkout: string;
  uid: number;
  /** The host's fixed environment; the state directory is added to it. */
  env: Record<string, string>;
  /** Runs one process to its end and kills it at the spec's timeout; resolves true only for exit code 0. Supplied by `bin/fx-runner.mjs` (nothing under src/ starts a process); left out, the reader cannot run. */
  runProcess?: ((spec: ProcessSpec) => Promise<boolean>) | undefined;
  scriptExists?: ((file: string) => boolean) | undefined;
  /** The install's layout (engineScripts.ts); left out, read from the checkout's install record. */
  layout?: ((checkout: string) => EngineLayout | null) | undefined;
  /** Whether the script takes the engine's reader lock; default: the script text names `engine-inbox.lock`. Never throws. */
  scriptHasLock?: ((file: string) => boolean) | undefined;
  log?: ((line: string) => void) | undefined;
}

export function createInboxReader(options: InboxReaderOptions): InboxReader {
  const inbox = path.join(options.stateDir, "engine-inbox");
  const runProcess = options.runProcess;
  const hasLock =
    options.scriptHasLock ??
    ((file: string): boolean => {
      try {
        return readFileSync(file, "utf8").includes(LOCK_MARKER);
      } catch {
        // fx-swallow-ok: an unreadable script is treated as lock-free; the run itself reports a missing one
        return false;
      }
    });
  let warnedNoLock = false;
  const say = (line: string): void => {
    try {
      options.log?.(line);
    } catch {
      // fx-swallow-ok: a log that cannot be written must not stop the host
    }
  };
  return {
    pending() {
      try {
        const st = lstatSync(inbox, { throwIfNoEntry: false });
        if (st === undefined || st.isSymbolicLink() || !st.isDirectory() || st.uid !== options.uid || (st.mode & 0o077) !== 0) return false;
        return readdirSync(inbox).some((entry) => NAME.test(entry));
      } catch {
        // fx-swallow-ok: a folder that cannot be read is "nothing pending"; the bridge's timeout applies as before
        return false;
      }
    },
    async run() {
      // D#587 bug 116: the one folder the install's recorded layout uses: `.fulcrumaxe/engine/scripts` for layout 2, `scripts` for layout 1 (engineScripts.ts)
      const script = engineScriptPath(options.checkout, "engine-inbox.py", { exists: options.scriptExists, layout: options.layout });
      if (runProcess === undefined || script === undefined) {
        say("the engine's inbox reader script was not found in the folder its recorded engine layout uses (.fulcrumaxe/engine/scripts, or scripts for layout 1), or the layout is unknown; commands wait for the bridge's timeout");
        return false;
      }
      if (!warnedNoLock && !hasLock(script)) {
        warnedNoLock = true;
        say("the engine's inbox reader has no lock (an older engine); a command can be applied twice if two readers overlap, so update the engine");
      }
      try {
        const ok = await runProcess({ file: "python3", args: [script, "run"], cwd: options.checkout, env: { ...options.env, AUTONOMOUS_TEAM_STATE_DIR: options.stateDir }, timeoutMs: READER_TIMEOUT_MS });
        if (!ok) say("the engine's inbox reader failed or timed out; its files stay where they are");
        return ok;
      } catch {
        // fx-swallow-ok: the reason could name a path; one fixed line says it
        say("the engine's inbox reader could not be run");
        return false;
      }
    },
  };
}

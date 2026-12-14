/**
 * D#587 bug 102: whether a person paused the loop (`pause_loop`), kept in `engine-loop-paused.json` of the engine's state directory (0600, written through a temp file and a rename, read
 * without following a link), so a pause outlives a restart of the host or of its supervisor. Before this the pause lived in the ticker's memory only, and a runner restart, a stop and a
 * resumed start, or a crash of the supervisor silently resumed a loop a person had paused.
 *
 * What it covers, and what it does not:
 * - Entered by an applied `pause_loop`; left by an applied `resume_loop`. Both are the person's commands from the cloud; nothing else writes the file.
 * - A restart of the same state directory (the machine host's, or an engine session's disk on a resumed start) reads it back: the loop stays paused.
 * - A session started fresh or created (a new disk) has no file, so its loop starts unpaused. A halt is not kept here: the cloud keeps the halt marker and refuses a start while halted.
 *
 * A file that is missing is "not paused". A file that exists but cannot be read safely (not JSON, not the expected shape, a link, a wrong mode or owner, any read error) reads as PAUSED,
 * with one fixed log line: a pause a person asked for is never dropped on a guess, and the person's next `resume_loop` writes the file again. A write that fails keeps the pause in memory
 * for this process only and says so in one fixed line.
 */
import { readJsonNoFollow, writeJsonAtomic } from "../engineBridge/stateFiles.js";

export const LOOP_PAUSED_FILE = "engine-loop-paused.json";

export const LOOP_PAUSE_UNREADABLE = "the saved loop pause could not be read; the loop stays paused until a person resumes it";
export const LOOP_PAUSE_UNWRITABLE = "the loop pause could not be saved; it holds until this host stops";

export interface LoopPauseStore {
  /** Whether the loop was paused when the host last ran. Never throws. */
  read(): boolean;
  /** Saves the pause; false when it could not be written. Never throws. */
  write(paused: boolean): boolean;
}

export function openLoopPauseStore(dir: string, uid: number, log?: (line: string) => void): LoopPauseStore {
  const say = (line: string): void => {
    try {
      log?.(line);
    } catch {
      // fx-swallow-ok: a log that cannot be written must not change whether the loop is paused
    }
  };
  return {
    read() {
      let raw: unknown;
      try {
        raw = readJsonNoFollow(dir, LOOP_PAUSED_FILE, uid);
      } catch {
        // fx-swallow-ok: a file that cannot be read safely is read as paused (never as "not paused"), and said in one fixed line
        say(LOOP_PAUSE_UNREADABLE);
        return true;
      }
      if (raw === undefined) return false;
      const paused = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { paused?: unknown }).paused : undefined;
      if (typeof paused !== "boolean") {
        say(LOOP_PAUSE_UNREADABLE);
        return true;
      }
      return paused;
    },
    write(paused) {
      try {
        writeJsonAtomic(dir, LOOP_PAUSED_FILE, { paused }, uid);
        return true;
      } catch {
        // fx-swallow-ok: the pause holds in memory for this process and misses only a restart; the failure is said in fixed words, never with the error text
        say(LOOP_PAUSE_UNWRITABLE);
        return false;
      }
    },
  };
}

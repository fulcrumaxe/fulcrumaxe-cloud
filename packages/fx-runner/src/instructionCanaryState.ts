/**
 * D#601 MEM-7: what the last instruction-file check found, kept in the state directory so `fx-runner status` and the claim loop read one
 * answer. A pass is kept for the same binary path, version and argument list, so the model turn is spent once per build, not per start.
 * A failure is checked again at every start (the person may have fixed the install), and until then no job is claimed.
 */
import { readFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { writePrivateFile } from "./config.js";

/** Why a check did not pass. `instruction_file_loaded` is the finding; the other is "could not tell", which also blocks claiming. */
export type InstructionCanaryReason = "instruction_file_loaded" | "instruction_canary_inconclusive";

export type InstructionCanaryResult = { ok: true } | { ok: false; reason: InstructionCanaryReason };

export const CANARY_STATE_FILE = "instruction-canary.json";

export interface CanaryState {
  status: "passed" | "blocked";
  reason?: InstructionCanaryReason;
  binary_path: string;
  binary_version: string | undefined;
  argv: string;
  checked_at: string;
  /** Inconclusive blocks only: when the check runs again by itself, and how many inconclusive answers in a row led here. */
  next_check_at?: string;
  inconclusive_streak?: number;
}

/** An inconclusive check (most often: Claude is not signed in yet) is tried again after 60 s, doubling to a 10-minute cap. A real finding is never retried this way. */
export const CANARY_RECHECK_BASE_MS = 60_000;
export const CANARY_RECHECK_MAX_MS = 600_000;
export function canaryRecheckDelayMs(streak: number): number {
  return Math.min(CANARY_RECHECK_MAX_MS, CANARY_RECHECK_BASE_MS * 2 ** Math.max(0, streak - 1));
}

/**
 * When the next automatic check is due for an inconclusive block; undefined for anything else. A file from before this field counts one base delay after
 * its check. The time is capped at the cap after the check (a clock that was ahead, or a hand edit, cannot latch the pause), and a check stamped in the
 * future is due now.
 */
export function nextCanaryRecheckAt(state: CanaryState | undefined, now: Date = new Date()): Date | undefined {
  if (state?.status !== "blocked" || state.reason !== "instruction_canary_inconclusive") return undefined;
  const checked = Date.parse(state.checked_at);
  if (checked > now.getTime()) return now;
  const explicit = state.next_check_at === undefined ? Number.NaN : Date.parse(state.next_check_at);
  const due = Number.isNaN(explicit) ? checked + CANARY_RECHECK_BASE_MS : explicit;
  return new Date(Math.min(due, checked + CANARY_RECHECK_MAX_MS));
}

const REASONS: readonly string[] = ["instruction_file_loaded", "instruction_canary_inconclusive"];

export function readCanaryState(stateDir: string): CanaryState | undefined {
  try {
    const file = path.join(stateDir, CANARY_STATE_FILE);
    if (!lstatSync(file).isFile()) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CanaryState> | null;
    if (parsed === null || typeof parsed !== "object") return undefined;
    const fieldsOk = typeof parsed.binary_path === "string" && typeof parsed.argv === "string" && typeof parsed.checked_at === "string" && !Number.isNaN(Date.parse(parsed.checked_at)) && (parsed.binary_version === undefined || typeof parsed.binary_version === "string");
    if (!fieldsOk) return undefined;
    // The re-check fields are only trusted in their own shape: a streak that is not a non-negative whole number counts as 0, a due time that is not text is absent.
    const streak = typeof parsed.inconclusive_streak === "number" && Number.isSafeInteger(parsed.inconclusive_streak) && parsed.inconclusive_streak >= 0 ? parsed.inconclusive_streak : 0;
    const clean = { ...parsed, inconclusive_streak: streak } as CanaryState;
    if (typeof parsed.next_check_at !== "string") delete clean.next_check_at;
    if (parsed.status === "passed") return clean;
    if (parsed.status === "blocked" && typeof parsed.reason === "string" && REASONS.includes(parsed.reason)) return clean;
    return undefined;
  } catch {
    // fx-swallow-ok: a missing or damaged file is "not checked yet"
    return undefined;
  }
}

/** The reason claiming is blocked, or undefined. Read before every claim; a damaged file is not a block (the next start checks again). */
export function claimBlockReason(stateDir: string): InstructionCanaryReason | undefined {
  const state = readCanaryState(stateDir);
  return state?.status === "blocked" ? state.reason : undefined;
}

export interface EnsureDeps {
  stateDir: string;
  binaryPath: string;
  binaryVersion: string | undefined;
  argv: string;
  now: () => Date;
  /** `signal` ends the check's child on a stop. */
  check: (signal?: AbortSignal) => Promise<InstructionCanaryResult>;
  /** A stop: the check is told, and an answer that arrives after it is not stored. */
  signal?: AbortSignal;
}

function rawState(stateDir: string): string | undefined {
  try {
    return readFileSync(path.join(stateDir, CANARY_STATE_FILE), "utf8");
  } catch {
    // fx-swallow-ok: no file is "nothing stored"
    return undefined;
  }
}

/** Every check in this process runs one at a time per state directory (a second caller waits its turn, then reads the state again), so two answers never race to the file. */
const lanes = new Map<string, Promise<unknown>>();
function serialized<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const run = (lanes.get(stateDir) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  lanes.set(stateDir, tail);
  void tail.then(() => {
    if (lanes.get(stateDir) === tail) lanes.delete(stateDir);
  });
  return run;
}

/**
 * Runs the check unless the stored pass still describes this build, stores the answer, and returns the block reason (undefined: claiming may go on).
 * `onlyIfStored` (the re-check loop): the check runs and its answer is stored only while the file still holds exactly that text, and never over a real
 * finding; anything else that changed it, its answer stands.
 */
export function ensureInstructionCanary(deps: EnsureDeps, onlyIfStored?: string): Promise<InstructionCanaryReason | undefined> {
  return serialized(deps.stateDir, () => ensureNow(deps, onlyIfStored));
}

async function ensureNow(deps: EnsureDeps, onlyIfStored: string | undefined): Promise<InstructionCanaryReason | undefined> {
  const kept = readCanaryState(deps.stateDir);
  if (onlyIfStored !== undefined && (rawState(deps.stateDir) !== onlyIfStored || kept?.reason === "instruction_file_loaded")) return claimBlockReason(deps.stateDir);
  if (kept?.status === "passed" && kept.binary_path === deps.binaryPath && kept.binary_version === deps.binaryVersion && kept.argv === deps.argv && deps.binaryVersion !== undefined) return undefined;
  let result: InstructionCanaryResult;
  try {
    result = await deps.check(deps.signal);
  } catch {
    // fx-swallow-ok: a check that threw proved nothing, which is the inconclusive block
    result = { ok: false, reason: "instruction_canary_inconclusive" };
  }
  // A stop in the middle proves nothing and stores nothing; the same for a file that changed under the loop's check.
  if (deps.signal?.aborted === true) return claimBlockReason(deps.stateDir);
  if (onlyIfStored !== undefined && rawState(deps.stateDir) !== onlyIfStored) return claimBlockReason(deps.stateDir);
  const now = deps.now();
  const inconclusive = !result.ok && result.reason === "instruction_canary_inconclusive";
  const streak = inconclusive ? (kept?.status === "blocked" && kept.reason === "instruction_canary_inconclusive" ? (kept.inconclusive_streak ?? 0) : 0) + 1 : 0;
  const state: CanaryState = {
    status: result.ok ? "passed" : "blocked",
    ...(result.ok ? {} : { reason: result.reason }),
    ...(inconclusive ? { inconclusive_streak: streak, next_check_at: new Date(now.getTime() + canaryRecheckDelayMs(streak)).toISOString() } : {}),
    binary_path: deps.binaryPath,
    binary_version: deps.binaryVersion,
    argv: deps.argv,
    checked_at: now.toISOString(),
  };
  writePrivateFile(deps.stateDir, CANARY_STATE_FILE, `${JSON.stringify(state)}\n`);
  return result.ok ? undefined : result.reason;
}

/**
 * D#601 MEM-7, at the start of every job: the stored pass must describe the build this job would run (CWE-367: the CLI can be updated in place
 * under a running daemon). Returns the block reason when the job must be refused unstarted, undefined when the pass matches.
 * A mismatch (or no pass at all) stores a block first, so claiming is held while the check runs again for the new build, then the check runs once;
 * a pass lifts the block, a failure or an inconclusive result keeps it. The job that met the change is refused either way.
 * A block already stored is not re-run here (that would spend a model turn per job); the next start checks it.
 */
export async function guardJobBuild(deps: EnsureDeps): Promise<InstructionCanaryReason | undefined> {
  const kept = readCanaryState(deps.stateDir);
  if (kept?.status === "blocked" && kept.reason !== undefined) return kept.reason;
  const same = kept?.status === "passed" && kept.binary_path === deps.binaryPath && kept.binary_version === deps.binaryVersion && kept.argv === deps.argv && deps.binaryVersion !== undefined;
  if (same) return undefined;
  // Hold claiming now (synchronously, before any await), so concurrent jobs and claims see the block while the check runs.
  // The hold carries a re-check time past the check's own timeout, so the re-check loop leaves it to the check that is running.
  const held = deps.now();
  const hold: CanaryState = { status: "blocked", reason: "instruction_canary_inconclusive", binary_path: deps.binaryPath, binary_version: deps.binaryVersion, argv: deps.argv, checked_at: held.toISOString(), next_check_at: new Date(held.getTime() + CANARY_RECHECK_MAX_MS).toISOString() };
  writePrivateFile(deps.stateDir, CANARY_STATE_FILE, `${JSON.stringify(hold)}\n`);
  return (await ensureInstructionCanary(deps)) ?? "instruction_canary_inconclusive";
}

export const CANARY_BLOCK_HINT: Record<InstructionCanaryReason, string> = {
  instruction_file_loaded: "this Claude Code build loads a repo's instruction file into runs; no job is claimed until the CLI changes (upgrade or reinstall it, then restart fx-runner)",
  instruction_canary_inconclusive: "the instruction-file check could not finish (is the CLI signed in and reachable?); no job is claimed until it passes. The runner checks again by itself, so signing in is enough; no restart needed",
};

/**
 * Runs beside the claim loop: while the stored block is inconclusive and its re-check time has come, runs the check again (so a Claude sign-in made after
 * the runner started lifts the block without a restart). Never touches a `instruction_file_loaded` block, a pass, or a missing file. One check at a time.
 */
export async function runCanaryRecheckLoop(opts: {
  deps: EnsureDeps;
  signal: AbortSignal;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  tickMs?: number;
  onResult?: (blocked: InstructionCanaryReason | undefined) => void;
}): Promise<void> {
  while (!opts.signal.aborted) {
    await opts.sleep(opts.tickMs ?? 15_000, opts.signal);
    if (opts.signal.aborted) return;
    const stored = rawState(opts.deps.stateDir);
    const due = nextCanaryRecheckAt(readCanaryState(opts.deps.stateDir), opts.deps.now());
    if (stored === undefined || due === undefined || due.getTime() > opts.deps.now().getTime()) continue;
    const answer = await ensureInstructionCanary({ ...opts.deps, signal: opts.signal }, stored);
    opts.onResult?.(answer);
  }
}

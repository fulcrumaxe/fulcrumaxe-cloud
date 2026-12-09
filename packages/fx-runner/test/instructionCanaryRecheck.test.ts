import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CANARY_RECHECK_MAX_MS,
  CANARY_STATE_FILE,
  type EnsureDeps,
  type InstructionCanaryResult,
  canaryRecheckDelayMs,
  claimBlockReason,
  ensureInstructionCanary,
  guardJobBuild,
  nextCanaryRecheckAt,
  readCanaryState,
  runCanaryRecheckLoop,
} from "../src/instructionCanaryState.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "b02x-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.parse("2026-12-08T10:00:00Z");
const INCONCLUSIVE: InstructionCanaryResult = { ok: false, reason: "instruction_canary_inconclusive" };
const FOUND: InstructionCanaryResult = { ok: false, reason: "instruction_file_loaded" };

/** A fake clock the loop's sleep advances, so no real time passes; `results` are the answers in order (the last repeats). */
function world(results: InstructionCanaryResult[]) {
  let t = T0;
  const ac = new AbortController();
  let checks = 0;
  const deps: EnsureDeps = {
    stateDir: dir,
    binaryPath: "/bin/claude",
    binaryVersion: "2.1.295",
    argv: "k",
    now: () => new Date(t),
    check: async () => results[Math.min(checks++, results.length - 1)]!,
  };
  return { ac, deps, checks: () => checks, advance: (ms: number) => (t += ms) };
}

describe("the canary re-check (D#587 b02x)", () => {
  it("inconclusive, then signed in: the loop re-checks without a restart and claiming resumes", async () => {
    const w = world([INCONCLUSIVE, { ok: true }]);
    expect(await ensureInstructionCanary(w.deps)).toBe("instruction_canary_inconclusive");
    expect(claimBlockReason(dir)).toBe("instruction_canary_inconclusive");
    const seen: unknown[] = [];
    await runCanaryRecheckLoop({
      deps: w.deps,
      signal: w.ac.signal,
      sleep: async (ms) => void w.advance(ms),
      tickMs: 30_000,
      onResult: (r) => {
        seen.push(r);
        w.ac.abort();
      },
    });
    expect(seen).toEqual([undefined]);
    expect(w.checks()).toBe(2);
    expect(claimBlockReason(dir)).toBeUndefined();
    expect(readCanaryState(dir)?.status).toBe("passed");
  });

  it("still not signed in: stays paused, runs nothing before the re-check time, and the backoff is bounded", async () => {
    const w = world([INCONCLUSIVE]);
    await ensureInstructionCanary(w.deps);
    const first = readCanaryState(dir)!;
    expect(Date.parse(first.next_check_at!) - Date.parse(first.checked_at)).toBe(60_000);
    // Two 10 s ticks (20 s in): not due, so no check and no result.
    const results: unknown[] = [];
    let ticks = 0;
    await runCanaryRecheckLoop({
      deps: w.deps,
      signal: w.ac.signal,
      sleep: async (ms) => {
        w.advance(ms);
        if (++ticks === 3) w.ac.abort();
      },
      tickMs: 10_000,
      onResult: (r) => results.push(r),
    });
    expect(results).toEqual([]);
    expect(w.checks()).toBe(1);
    // Ticks past the time: exactly one more check per due time, still blocked, with a later time each round.
    const w2 = world([INCONCLUSIVE]);
    await ensureInstructionCanary(w2.deps);
    const answers: unknown[] = [];
    await runCanaryRecheckLoop({
      deps: w2.deps,
      signal: w2.ac.signal,
      sleep: async (ms) => void w2.advance(ms),
      tickMs: 61_000,
      onResult: (r) => {
        answers.push(r);
        if (answers.length === 2) w2.ac.abort();
      },
    });
    expect(answers).toEqual(["instruction_canary_inconclusive", "instruction_canary_inconclusive"]);
    expect(w2.checks()).toBe(3);
    expect(claimBlockReason(dir)).toBe("instruction_canary_inconclusive");
    // Many failures in a row: the delay doubles and stops at the cap.
    for (let n = 0; n < 12; n++) {
      w.advance(CANARY_RECHECK_MAX_MS);
      await ensureInstructionCanary(w.deps);
    }
    const last = readCanaryState(dir)!;
    expect(Date.parse(last.next_check_at!) - Date.parse(last.checked_at)).toBe(CANARY_RECHECK_MAX_MS);
    expect(canaryRecheckDelayMs(1)).toBe(60_000);
    expect(canaryRecheckDelayMs(2)).toBe(120_000);
  });

  it("a real failure stays paused and the loop never checks it again", async () => {
    const w = world([FOUND, { ok: true }]);
    expect(await ensureInstructionCanary(w.deps)).toBe("instruction_file_loaded");
    expect(readCanaryState(dir)?.next_check_at).toBeUndefined();
    const results: unknown[] = [];
    let ticks = 0;
    await runCanaryRecheckLoop({
      deps: w.deps,
      signal: w.ac.signal,
      sleep: async (ms) => {
        w.advance(ms);
        if (++ticks === 5) w.ac.abort();
      },
      tickMs: 3_600_000,
      onResult: (r) => results.push(r),
    });
    expect(results).toEqual([]);
    expect(w.checks()).toBe(1);
    expect(claimBlockReason(dir)).toBe("instruction_file_loaded");
  });

  it("an inconclusive streak that ends in a real finding is blocked as a finding, with no re-check time", async () => {
    const w = world([INCONCLUSIVE, FOUND]);
    await ensureInstructionCanary(w.deps);
    await ensureInstructionCanary(w.deps);
    expect(claimBlockReason(dir)).toBe("instruction_file_loaded");
    expect(readCanaryState(dir)?.next_check_at).toBeUndefined();
  });
});

describe("overlapping checks never lose a real finding (CWE-362)", () => {
  it("the reviewer's repro: a slow per-job check and the loop's tick overlap; the finding stands and only one check runs at a time", async () => {
    let t = T0;
    const now = (): Date => new Date(t);
    writeFileSync(path.join(dir, CANARY_STATE_FILE), JSON.stringify({ status: "passed", binary_path: "/bin/claude", binary_version: "v1", argv: "k", checked_at: now().toISOString() }));
    const pending: Array<(r: InstructionCanaryResult) => void> = [];
    let running = 0;
    let most = 0;
    const check = (): Promise<InstructionCanaryResult> => {
      running++;
      most = Math.max(most, running);
      return new Promise((resolve) =>
        pending.push((r) => {
          running--;
          resolve(r);
        }),
      );
    };
    const ac = new AbortController();
    const loop = runCanaryRecheckLoop({ deps: { stateDir: dir, binaryPath: "/bin/claude", binaryVersion: "v1", argv: "k", now, check }, signal: ac.signal, tickMs: 15_000, sleep: async (ms) => { t += ms; await new Promise((r) => setImmediate(r)); } });
    const guard = guardJobBuild({ stateDir: dir, binaryPath: "/bin/claude", binaryVersion: "v2", argv: "k", now, check });
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(pending).toHaveLength(1);
    pending[0]!(FOUND);
    expect(await guard).toBe("instruction_file_loaded");
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    ac.abort();
    await loop;
    expect(most).toBe(1);
    expect(readCanaryState(dir)).toMatchObject({ status: "blocked", reason: "instruction_file_loaded" });
  });

  it("the loop's answer is not stored when something else wrote the file while its check ran", async () => {
    const w = world([INCONCLUSIVE]);
    await ensureInstructionCanary(w.deps);
    const stored = readFileSync(path.join(dir, CANARY_STATE_FILE), "utf8");
    let release!: (r: InstructionCanaryResult) => void;
    const slow: EnsureDeps = { ...w.deps, check: () => new Promise((resolve) => (release = resolve)) };
    w.advance(120_000);
    const loopCall = ensureInstructionCanary(slow, stored);
    await new Promise((r) => setImmediate(r));
    writeFileSync(path.join(dir, CANARY_STATE_FILE), JSON.stringify({ status: "blocked", reason: "instruction_file_loaded", binary_path: "/bin/claude", binary_version: "2.1.295", argv: "k", checked_at: new Date(T0).toISOString() }));
    release({ ok: true });
    expect(await loopCall).toBe("instruction_file_loaded");
    expect(readCanaryState(dir)).toMatchObject({ status: "blocked", reason: "instruction_file_loaded" });
  });

  it("two overlapping ensures run their checks one after the other", async () => {
    let running = 0;
    let most = 0;
    const deps: EnsureDeps = {
      stateDir: dir,
      binaryPath: "/bin/claude",
      binaryVersion: undefined,
      argv: "k",
      now: () => new Date(T0),
      check: async () => {
        running++;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 10));
        running--;
        return INCONCLUSIVE;
      },
    };
    await Promise.all([ensureInstructionCanary(deps), ensureInstructionCanary(deps), ensureInstructionCanary(deps)]);
    expect(most).toBe(1);
  });

  it("the guard's hold carries no early due time", async () => {
    const w = world([{ ok: true }]);
    let seen: ReturnType<typeof readCanaryState>;
    const guard = guardJobBuild({ ...w.deps, check: async () => ((seen = readCanaryState(dir)), { ok: true }) });
    await guard;
    expect(Date.parse(seen!.next_check_at!) - Date.parse(seen!.checked_at)).toBe(CANARY_RECHECK_MAX_MS);
  });
});

describe("stopping, and what the state file may say", () => {
  it("an aborted signal ends the loop and an answer after the stop is not stored", async () => {
    const w = world([INCONCLUSIVE]);
    await ensureInstructionCanary(w.deps);
    const before = readFileSync(path.join(dir, CANARY_STATE_FILE), "utf8");
    let sawSignal: AbortSignal | undefined;
    const deps: EnsureDeps = { ...w.deps, check: async (signal) => ((sawSignal = signal), w.ac.abort(), { ok: true }) };
    await runCanaryRecheckLoop({ deps, signal: w.ac.signal, sleep: async (ms) => void w.advance(ms), tickMs: 120_000 });
    expect(sawSignal).toBe(w.ac.signal);
    expect(readFileSync(path.join(dir, CANARY_STATE_FILE), "utf8")).toBe(before);
  });

  it("a non-numeric streak counts as 0 and does not throw; a non-text due time is ignored", async () => {
    writeFileSync(path.join(dir, CANARY_STATE_FILE), JSON.stringify({ status: "blocked", reason: "instruction_canary_inconclusive", inconclusive_streak: "x", next_check_at: 5, binary_path: "/bin/claude", binary_version: "v1", argv: "k", checked_at: "2026-12-08T10:00:00.000Z" }));
    expect(readCanaryState(dir)).toMatchObject({ inconclusive_streak: 0 });
    expect(readCanaryState(dir)?.next_check_at).toBeUndefined();
    const w = world([INCONCLUSIVE]);
    await ensureInstructionCanary({ ...w.deps, binaryVersion: "v1" });
    expect(readCanaryState(dir)?.inconclusive_streak).toBe(1);
  });

  it("an old state file with no due time is due 60 s after its check", () => {
    const state = { status: "blocked" as const, reason: "instruction_canary_inconclusive" as const, binary_path: "x", binary_version: "1", argv: "k", checked_at: "2026-12-08T10:00:00.000Z" };
    expect(nextCanaryRecheckAt(state, new Date(T0))?.toISOString()).toBe("2026-12-08T10:01:00.000Z");
  });

  it("a due time far in the future is capped, and a check stamped in the future is due now", () => {
    const state = { status: "blocked" as const, reason: "instruction_canary_inconclusive" as const, binary_path: "x", binary_version: "1", argv: "k", checked_at: "2026-12-08T10:00:00.000Z", next_check_at: "2030-01-01T00:00:00.000Z" };
    expect(nextCanaryRecheckAt(state, new Date(T0))?.getTime()).toBe(T0 + CANARY_RECHECK_MAX_MS);
    const ahead = { ...state, checked_at: "2026-12-09T10:00:00.000Z" };
    expect(nextCanaryRecheckAt(ahead, new Date(T0))?.getTime()).toBe(T0);
  });
});

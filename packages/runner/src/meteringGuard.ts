import { reportError } from "@fx/telemetry";
import { RUN_LIMIT_BOUNDS } from "@fx/core/src/run-limits/limits.js";
import type { RunLimit } from "./executionTarget.js";
import type { NormalizedEvent } from "./types.js";

/**
 * D#2 H14c-5b-1 (C46 MP-MSG, C54): the per-message usage meter for a run
 * whose events come from a sandbox, so from a process that may be hostile.
 *
 * One `assistant` message arrives as several `stream-json` lines that share
 * a `message.id` and repeat (possibly growing) usage, so summing per line
 * over-counts. This meter holds each token field's MAXIMUM per id and counts
 * only what a line adds above it. A final `result` line carries a cumulative
 * figure for the whole command: it raises the total if it is higher and is
 * ignored if it is lower. Nothing a line reports can lower the total, so a
 * forged line can only bring a kill earlier.
 *
 * Only usage and the id are read by the meter. The clock, silence and
 * call-count limits (`createRunGuard`) are H14c-5b-2a's. H14c-5b-2b (MP-PLAUS,
 * S7) bounds what any ONE line can add: an `assistant` line over the ceiling
 * is a kill, and a `result` line's raise is clamped and flagged. Nothing in
 * this file reads a file from the VM or a stream other than the events it
 * is given.
 */

import { createUsageMeter, MAX_LINE_INPUT_SIDE_TOKENS, MAX_LINE_OUTPUT_TOKENS, MAX_METERED_IDS, isStoredKey, messageIdKey, newestWithinWindow, SNAPSHOT_ID_WINDOW, type MeterRise, type TokenTotals, type UsageMeter, type UsageMeterOptions, type UsageMeterSnapshot } from "@fulcrumaxe/runner-protocol";
export { createUsageMeter, messageIdKey, MAX_LINE_INPUT_SIDE_TOKENS, MAX_LINE_OUTPUT_TOKENS, MAX_METERED_IDS, SNAPSHOT_ID_WINDOW };
export type { MeterRise, TokenTotals, UsageMeter, UsageMeterOptions, UsageMeterSnapshot };

/**
 * D#2 H14c-5b-2a (C46 MP-TURNS/MP-CLOCK/MP-SILENT, C48 LIMIT-END): the runner
 * side limits. Nothing here is read from the VM: the count is of distinct
 * message ids on the agent command's stdout, and both clocks are the
 * runner's own.
 */
export interface RunLimits {
  maxTurns: number;
  maxModelCalls: number;
  maxRunMs: number;
  meteringSilenceMs: number;
}

/** C46's defaults; H14c-3 resolves per-role values on top of them. */
export const DEFAULT_RUN_LIMITS: RunLimits = {
  maxTurns: 100,
  maxModelCalls: 300,
  maxRunMs: 60 * 60_000,
  meteringSilenceMs: 15 * 60_000,
};

/** W-2 (C48): the runner warns the agent once this share of `maxModelCalls` is used. */
export const WARN_FRACTION = 0.8;

/** The `result` subtype the CLI prints when `--max-turns` stopped it.
 * PLACEHOLDER from the SDK's types: confirm in H18. */
export const CLI_MAX_TURNS_SUBTYPE = "error_max_turns";

/** The platform's floor and ceiling for each field, read from core's table (never copied). */
const PLATFORM_BOUNDS: Record<keyof RunLimits, readonly [number, number]> = {
  maxTurns: [RUN_LIMIT_BOUNDS.max_turns.floor, RUN_LIMIT_BOUNDS.max_turns.ceiling],
  maxModelCalls: [RUN_LIMIT_BOUNDS.max_model_calls.floor, RUN_LIMIT_BOUNDS.max_model_calls.ceiling],
  maxRunMs: [RUN_LIMIT_BOUNDS.max_run_minutes.floor * 60_000, RUN_LIMIT_BOUNDS.max_run_minutes.ceiling * 60_000],
  meteringSilenceMs: [RUN_LIMIT_BOUNDS.silence_minutes.floor * 60_000, RUN_LIMIT_BOUNDS.silence_minutes.ceiling * 60_000],
};

/**
 * Merges `overrides` over the defaults; every value must be a positive integer. With `bounded`
 * (a run's own limits, which come from a tenant's settings) every value must also lie within
 * `RUN_LIMIT_BOUNDS`, whatever the caller checked: a fixed error, thrown before any SDK call
 * (D#2 H14c-3-2d-2, R-BOUNDS layer b).
 */
export function resolveRunLimits(overrides: Partial<RunLimits> = {}, opts: { bounded?: boolean } = {}): RunLimits {
  const limits = { ...DEFAULT_RUN_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`run limit ${name} must be a positive integer, got ${String(value)}`);
  }
  // setTimeout fires immediately above 2^31-1 ms, which would end every run at once.
  for (const name of ["maxRunMs", "meteringSilenceMs"] as const) {
    if (limits[name] > MAX_TIMER_MS) throw new Error(`run limit ${name} must be at most ${MAX_TIMER_MS} ms`);
  }
  if (opts.bounded) {
    for (const [name, [floor, ceiling]] of Object.entries(PLATFORM_BOUNDS) as [keyof RunLimits, readonly [number, number]][]) {
      if (limits[name] < floor || limits[name] > ceiling) throw new Error(`run limit ${name} is outside the platform bounds`);
    }
  }
  return limits;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/** Rejects `hookFired` when the runner ended the command at a limit. */
export class RunLimitError extends Error {
  /** `reportedUsd`: the final result's already-validated `total_cost_usd`, if any (EV-SETTLE). */
  constructor(
    public readonly limit: RunLimit,
    public readonly reportedUsd?: number,
  ) {
    super(`run reached its ${limit.kind} limit`);
    this.name = "RunLimitError";
  }
}

export interface RunGuard {
  /** Arms the wall clock and the silence timer (the command has started). */
  start(): void;
  /** Feeds one delivered event: counts its message id, and a metered rise resets the silence timer. `helper` marks a message of an agent the run's agent started. */
  observe(event: Pick<NormalizedEvent, "type" | "messageId" | "usage"> & { helper?: boolean }): void;
  /** Distinct message ids of the run's own agent, helpers' left out: the CLI counts turns for each agent by itself. */
  turns(): number;
  /** The `turns` limit when the last `result` carried the CLI's max-turns subtype AND the runner saw at least `maxTurns` distinct ids. */
  turnsLimit(resultSubtype: unknown): RunLimit | undefined;
  /** Read-only: distinct assistant message ids seen (the W-2 signal). */
  modelCalls(): number;
  /** X-3 E3: the runner's clock when the metered total last rose; undefined if it never has. */
  lastRiseAt(): number | undefined;
  /** The limits in force now (an extension raises `maxRunMs` or `maxModelCalls`). */
  current(): Readonly<RunLimits>;
  /** Clears both timers. Idempotent. */
  stop(): void;
  /** RLR-2: the guard's state as JSON (bounded); does not change the guard. */
  snapshot(): GuardSnapshot;
}

/**
 * RLR-2: what a reader checkpoints of the guard. The count of distinct message ids is kept whole, but only the
 * newest ids themselves (`newestWithinWindow`): a forgotten id seen again counts once more, so a restore can only
 * reach `maxModelCalls` earlier, never later. `startedMs` is the runner's clock when the command started; a
 * restored guard re-arms its wall clock from it, so a handover does not extend the window.
 */
export interface GuardSnapshot {
  limits: RunLimits;
  startedMs: number;
  /** The runner's clock when the silence window last began (the command's start or the last metered rise); null before the first start. A restored guard counts silence from here, so handovers cannot keep resetting it. */
  silentSinceMs: number | null;
  lastRiseMs: number | null;
  idCount: number;
  ids: string[];
  /** How many of `idCount` were helpers' messages; left out when none were. */
  helpers?: number;
  meter: UsageMeterSnapshot;
  /** The limit the guard ended the run at, once it has: a restored guard never fires, and never kills, a second time. */
  fired: RunLimit | null;
}

const RUN_LIMIT_KINDS: readonly string[] = ["run_time", "model_calls", "per_run_usd", "turns", "silence"];

function parseGuardSnapshot(raw: unknown): GuardSnapshot {
  const r = raw as Record<string, unknown> | null;
  if (typeof r !== "object" || r === null) throw new Error("guard snapshot: not a snapshot");
  const limits = resolveRunLimits(r.limits as Partial<RunLimits>);
  const num = (v: unknown, what: string): number => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Error(`guard snapshot: ${what} is not a count`);
    return v;
  };
  if (!Array.isArray(r.ids) || r.ids.length > SNAPSHOT_ID_WINDOW || !r.ids.every((id) => typeof id === "string")) throw new Error("guard snapshot: bad ids");
  const idCount = num(r.idCount, "idCount");
  // Keys are stored as `messageIdKey` made them; a duplicate would make the held count smaller than the ids it stands for.
  if (!(r.ids as unknown[]).every(isStoredKey) || new Set(r.ids as string[]).size !== r.ids.length) throw new Error("guard snapshot: bad ids");
  if (idCount < r.ids.length) throw new Error("guard snapshot: idCount below the ids held");
  let fired: RunLimit | null = null;
  if (r.fired !== null) {
    const f = r.fired as Record<string, unknown> | undefined;
    if (typeof f !== "object" || f === null || !RUN_LIMIT_KINDS.includes(f.kind as string) || typeof f.limit !== "number" || typeof f.observed !== "number") {
      throw new Error("guard snapshot: bad fired limit");
    }
    fired = { kind: f.kind as RunLimit["kind"], limit: f.limit, observed: f.observed };
  }
  return {
    limits,
    startedMs: num(r.startedMs, "startedMs"),
    silentSinceMs: r.silentSinceMs === null ? null : num(r.silentSinceMs, "silentSinceMs"),
    lastRiseMs: r.lastRiseMs === null ? null : num(r.lastRiseMs, "lastRiseMs"),
    idCount,
    ids: r.ids as string[],
    ...(r.helpers === undefined ? {} : { helpers: num(r.helpers, "helpers") }),
    meter: r.meter as UsageMeterSnapshot, // validated by createUsageMeter({ restore })
    fired,
  };
}

/** H14c-5c-2a (X-1/X-4): asked when `run_time` or `model_calls` is reached. */
export interface GuardExtension {
  /** The kind's new limit (same unit as `limit.limit`), or undefined to end the run. */
  decide(limit: RunLimit): Promise<number | undefined>;
  /** Called once the guard has applied the new limit; not called for a decision that came too late. */
  applied(limit: RunLimit, newLimit: number): void;
  /** Bound on `decide`: past it the run ends with the limit that was asked about. Default 30 s. */
  decisionTimeoutMs?: number;
}

export const DEFAULT_DECISION_TIMEOUT_MS = 30_000;

/**
 * `onLimit` is called at most once, with the first limit reached (an extended limit is not reached).
 * `restore` (RLR-2) is a `GuardSnapshot` from an earlier guard of the same run: the limits in force, the clock's
 * start, the id count, the meter and an already-reached limit come from it, and `initial` is ignored.
 */
export function createRunGuard(initial: RunLimits, onLimit: (limit: RunLimit) => void, extension?: GuardExtension, restore?: unknown): RunGuard {
  const snap = restore === undefined ? undefined : parseGuardSnapshot(restore);
  const limits = { ...(snap?.limits ?? initial) };
  const ids = new Set<string>(snap?.ids);
  /** Distinct ids counted that `ids` no longer holds (only a restore leaves any); the parse refused duplicates, so the set is the array. */
  const idsDropped = snap === undefined ? 0 : snap.idCount - ids.size;
  const idCount = (): number => idsDropped + ids.size;
  let helpers = snap?.helpers ?? 0;
  const meter = createUsageMeter({ restore: snap?.meter });
  let wall: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let decisionTimer: ReturnType<typeof setTimeout> | undefined;
  let startedAt = snap?.startedMs ?? 0;
  let silentSince = snap?.silentSinceMs ?? 0;
  let lastRise: number | undefined = snap?.lastRiseMs ?? undefined;
  let fired = snap?.fired != null;
  let firedLimit: RunLimit | null = snap?.fired ?? null;
  let deciding = false;
  let stopped = false;
  const finish = (limit: RunLimit): void => {
    if (fired) return;
    fired = true;
    firedLimit = limit;
    guard.stop();
    onLimit(limit);
  };
  const fire = (limit: RunLimit): void => {
    if (fired) return;
    if (!extension || (limit.kind !== "run_time" && limit.kind !== "model_calls")) return finish(limit);
    // One decision at a time. A limit reached meanwhile is not dropped: when the
    // decision settles without ending the run, the wall clock is re-armed from its
    // deadline (immediately if past) and the call count is checked again, so the
    // other limit is asked about as its own extension request. Events keep being
    // counted and metered meanwhile; the silence timer still runs.
    if (deciding) return;
    deciding = true;
    let settled = false;
    decisionTimer = setTimeout(() => {
      if (settled || fired || stopped) return;
      settled = true;
      deciding = false;
      finish(limit); // a decision that never settles ends the run at the limit that was asked about
    }, extension.decisionTimeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS);
    decisionTimer.unref?.();
    void Promise.resolve()
      .then(() => extension.decide(limit))
      .catch(() => undefined)
      .then((next) => {
        if (settled) return;
        settled = true;
        clearTimeout(decisionTimer);
        deciding = false;
        if (fired || stopped) return;
        if (next === undefined || !(next > limit.limit)) return finish(limit);
        if (limit.kind === "run_time") limits.maxRunMs = next;
        else limits.maxModelCalls = next;
        try {
          extension.applied(limit, next);
        } catch (err) {
          // a throwing observer does not undo the extension, nor leave the limits unarmed
          reportError(err, { stage: "run.limit_applied" });
        }
        // Whichever limit was raised, the other may have run out while the decision was pending.
        armWall();
        if (idCount() > limits.maxModelCalls) fire({ kind: "model_calls", limit: limits.maxModelCalls, observed: idCount() });
      });
  };
  const armWall = (): void => {
    clearTimeout(wall);
    wall = setTimeout(
      () => fire({ kind: "run_time", limit: limits.maxRunMs, observed: Date.now() - startedAt }),
      Math.max(limits.maxRunMs - (Date.now() - startedAt), 0),
    );
    wall.unref?.();
  };
  const armSilence = (since = Date.now()): void => {
    clearTimeout(silence);
    silentSince = since;
    silence = setTimeout(
      () => finish({ kind: "silence", limit: limits.meteringSilenceMs, observed: Date.now() - silentSince }),
      Math.max(limits.meteringSilenceMs - (Date.now() - since), 0),
    );
    silence.unref?.();
  };
  const guard: RunGuard = {
    start() {
      stopped = false;
      // A restored guard keeps the original start, so a handover does not give the run a fresh window.
      if (!(snap !== undefined && snap.startedMs > 0)) startedAt = Date.now();
      if (fired) return; // the limit was already reached and acted on
      armWall();
      // A restored guard counts silence from where the earlier one began it (as the wall clock counts from its start): a handover is not a rise.
      armSilence(snap?.silentSinceMs != null && snap.silentSinceMs > 0 ? snap.silentSinceMs : undefined);
    },
    observe(event) {
      if (fired) return;
      if (event.type === "assistant" && typeof event.messageId === "string") {
        const key = messageIdKey(event.messageId);
        if (event.helper && !ids.has(key)) helpers += 1;
        ids.add(key);
        if (idCount() > limits.maxModelCalls) fire({ kind: "model_calls", limit: limits.maxModelCalls, observed: idCount() });
        if (fired) return;
      }
      if (meter.observe(event) !== undefined && silence !== undefined) {
        lastRise = Date.now();
        armSilence();
      }
    },
    turnsLimit(resultSubtype) {
      if (resultSubtype !== CLI_MAX_TURNS_SUBTYPE || idCount() < limits.maxTurns) return undefined;
      return { kind: "turns", limit: limits.maxTurns, observed: idCount() };
    },
    modelCalls: idCount,
    turns: () => idCount() - helpers,
    lastRiseAt: () => lastRise,
    current: () => ({ ...limits }),
    snapshot: () => ({
      limits: { ...limits },
      startedMs: startedAt,
      silentSinceMs: silentSince > 0 ? silentSince : null,
      lastRiseMs: lastRise ?? null,
      idCount: idCount(),
      ids: newestWithinWindow([...ids]),
      ...(helpers === 0 ? {} : { helpers }),
      meter: meter.snapshot(),
      fired: firedLimit === null ? null : { ...firedLimit },
    }),
    stop() {
      stopped = true;
      clearTimeout(wall);
      clearTimeout(silence);
      clearTimeout(decisionTimer);
      wall = silence = decisionTimer = undefined;
    },
  };
  return guard;
}

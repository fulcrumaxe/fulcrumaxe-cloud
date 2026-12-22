import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import {
  IdempotencyKeyTakenError,
  acceptQueuedRunnerRun,
  buildExecutionRun,
  DEFAULT_BACKEND,
  sliceFactsOf,
  type SliceRunFacts,
  failClosedOnQueued,
  readRunExecutionMode,
  resolveExecutionTarget,
  startAgentRun,
  writeRunStatus,
  type ExecutionTargetRegistry,
  type StartAgentRunInput,
} from "@fx/runner";
import { resumeAgentRun, type RunLaunch } from "@fx/pipeline";
import type { RunStarter } from "./preview.js";

/**
 * D#2 H14c-3-3a: the production run starter (preview.ts's S2). Package-internal: it is not exported from
 * index.ts and is not on the Worker, because it hands the caller's `inCreateTransaction` to the run's create
 * transaction, and only the preview performer may do that.
 *
 *  - Idempotent on `input.idempotency.key`: a key that already has a run returns that run and starts nothing
 *    (no second sandbox, no second reservation, no second follower).
 *  - `startAgentRun` gets the input as it came, `inCreateTransaction` untouched (the same function, not a wrapper).
 *  - The run's reservations are committed before this returns: `admit` reserves on its own connection, and the
 *    start is not run inside any transaction of ours.
 *  - A run that is running is handed to `follow` (apps/web starts the follower workflow there). The starter
 *    awaits only `follow`'s acceptance, never the run.
 *  - A run the runner target queued (`pending`, no hook) is the caller's choice, named in `queued`. `"accept"` is for a
 *    caller whose wait is a status poll that credits queued time (the work-item advance): the run stays pending for a
 *    runner to claim, no follower starts, and the id is returned. `"refuse"` is for a caller that waits on the run's end
 *    in a way a runner run cannot satisfy (the preview): the run is cancelled and the start throws.
 */

/** What the follower needs to find one run's end. The token is the target-generated one and is passed on, never logged. */
export interface FollowArgs {
  runId: string;
  accountId: string;
  hookToken: string;
  /** How long the follower waits before it treats the run as lost: the run's own sandbox timeout plus a margin, never a fixed hours-long default. */
  watchdogMs: number;
  /** D#2 RLR-5: present for a run whose log is read in slices: when its agent command started (epoch ms), and the figures its slices decide against. */
  slice?: { startedMs: number; run: SliceRunFacts };
}

/** Added to the run's sandbox timeout to get the follower's watchdog. */
export const WATCHDOG_MARGIN_MS = 5 * 60_000;
/** Starts whatever follows a running run to its end. Resolves once that has been accepted. */
export type RunFollower = (args: FollowArgs) => Promise<void>;

/** What a starter does with a run the runner target queued. There is no default: each composition names it. */
export type QueuedPolicy = "accept" | "refuse";

export interface RunStarterDeps {
  /** The runner login's pool. */
  pool: Pool;
  registry: ExecutionTargetRegistry;
  follow: RunFollower;
  queued: QueuedPolicy;
}

/** One structured line for the smoke to read in the runtime logs: a fixed event code and ids, nothing else. */
const logEvent = (event: string, runId: string, accountId: string): void => console.info(JSON.stringify({ event, run_id: runId, account_id: accountId }));

/** What a run with no timeout of its own gets for the follower's watchdog: the sandbox target's own default. */
const DEFAULT_RUN_TIMEOUT_MS = 2 * 60 * 60_000;

export type FollowerDeps = Pick<RunStarterDeps, "pool" | "registry" | "follow">;

/**
 * Hands a running run to its follower. `input` is what the run was started or resumed with (the follower's slice facts must equal the ones the target stored).
 * A running sandbox nobody follows would run, and spend, to its timeout with nothing reading it: when the follower cannot be started the run is stopped and
 * failed, and the error surfaces.
 */
async function followRun(deps: FollowerDeps, asked: StartAgentRunInput, started: { id: string; hookToken: string; startedMs?: number; dispatchPr?: number }): Promise<void> {
  // The follower names the sandbox from these facts, so they carry the key the run was dispatched under.
  const input = started.dispatchPr === undefined ? asked : { ...asked, pr: started.dispatchPr };
  logEvent("run.started", started.id, input.accountId);
  try {
    await deps.follow({ runId: started.id, accountId: input.accountId, hookToken: started.hookToken, watchdogMs: (input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS) + WATCHDOG_MARGIN_MS, ...(started.startedMs !== undefined && { slice: { startedMs: started.startedMs, run: sliceFactsOf(buildExecutionRun(started.id, input)) } }) });
  } catch (err) {
    // D#599 PL-2: the run's own recorded mode, never the repo's or the item's now: a placement change while it ran must not stop it on the wrong side.
    const recorded = await readRunExecutionMode(deps.pool, input.accountId, started.id).catch(() => null);
    const target = recorded === null ? undefined : resolveExecutionTarget(recorded, deps.registry);
    await target?.cancel(buildExecutionRun(started.id, input)).catch(() => undefined);
    await writeRunStatus(deps.pool, { accountId: input.accountId, runId: started.id, from: "running", to: "failed", failureReason: "internal_error" }).catch(() => undefined);
    throw err;
  }
}

/** A resume (the pipeline's `resumeAgentRun`, or the port a composition hands in for it) whose running run is read in slices by a follower started here. */
export function followedResume<R extends { id: string; status: string }>(
  follow: RunFollower,
  resume: (pool: Pool, registry: ExecutionTargetRegistry, input: StartAgentRunInput) => Promise<R>,
): (pool: Pool, registry: ExecutionTargetRegistry, input: StartAgentRunInput) => Promise<R> {
  return async (pool, registry, input) => {
    // The resumed run is built with the session's backend, which `resumeAgentRun` requires to equal this: named here so the follower's facts match the stored ones.
    const sliced: StartAgentRunInput = { ...input, backend: input.backend ?? DEFAULT_BACKEND, slice: true };
    const out = await resume(pool, registry, sliced);
    const { hookToken, startedMs, dispatchPr } = out as R & { hookToken?: string; startedMs?: number; dispatchPr?: number };
    if (out.status === "running" && hookToken !== undefined) await followRun({ pool, registry, follow }, sliced, { id: out.id, hookToken, ...(startedMs !== undefined && { startedMs }), ...(dispatchPr !== undefined && { dispatchPr }) });
    return out;
  };
}

/**
 * The start and resume for every caller outside the run starter whose run may outlast its own invocation (a continuation, a person's Retry): the same opt-in to
 * sliced reading and the same follower, never one without the other. A queued or refused run is returned as it came, with no follower.
 */
export function createRunLaunch(follow: RunFollower): RunLaunch {
  return {
    async start(pool, registry, input) {
      const sliced: StartAgentRunInput = { ...input, slice: true };
      const out = await startAgentRun(pool, registry, sliced);
      if (out.status === "running") await followRun({ pool, registry, follow }, sliced, out);
      return out;
    },
    resume: followedResume(follow, resumeAgentRun),
  };
}

export function createRunStarter(deps: RunStarterDeps): RunStarter {
  const claimed = (accountId: string, key: string): Promise<string | undefined> =>
    withTenant(deps.pool, accountId, async (client) => {
      const { rows } = await client.query<{ run_id: string }>("SELECT run_id FROM agent_run_idempotency_keys WHERE account_id = $1 AND idempotency_key = $2", [accountId, key]);
      return rows[0]?.run_id;
    });

  return {
    async start(input) {
      // The watchdog comes from the seat's timeout; a run without one has nothing to derive it from.
      if (typeof input.timeoutMs !== "number" || !Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) throw new Error("run starter: the run has no positive timeoutMs to derive a watchdog from");
      const key = input.idempotency?.key;
      if (key !== undefined) {
        const existing = await claimed(input.accountId, key);
        if (existing !== undefined) return { runId: existing };
      }
      let started;
      try {
        // A queued runner run has no hook for `follow`. "accept" leaves it pending for a runner and starts no follower;
        // "refuse" cancels it and fails, for a caller that waits on the run's end.
        // This starter follows every run it starts (just below), so its runs may be read in slices by that follower; `slice` is set in this file only.
        const result = await startAgentRun(deps.pool, deps.registry, { ...input, slice: true });
        started = deps.queued === "accept" ? await acceptQueuedRunnerRun(deps.pool, input.accountId, result) : await failClosedOnQueued(deps.pool, input.accountId, result);
      } catch (err) {
        // A concurrent start with the same key won the claim: that run is the answer.
        const winner = err instanceof IdempotencyKeyTakenError && key !== undefined ? await claimed(input.accountId, key) : undefined;
        if (winner === undefined) throw err;
        return { runId: winner };
      }
      // D#6 C12 A4: the target's own reason, unchanged. It is a closed code (`AdmitDenyReason`, or the fixed fallback), never free text.
      if (started.status === "refused_spend") return { runId: started.id, refused: "reason" in started ? started.reason : "refused_spend" };
      if (started.status !== "running") return { runId: started.id };

      await followRun(deps, input, started);
      return { runId: started.id };
    },
  };
}

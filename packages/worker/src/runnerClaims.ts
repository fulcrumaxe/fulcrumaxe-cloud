import { createHash, randomInt } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { CHECK_ONLY_CAPABILITY, CHECK_RUN_ROLE,
  CLAIM_IDLE_RETRY_AFTER_SECONDS,
  BROWSER_CAPABILITY_FOR_METHOD,
  BROWSER_JOB_ROLES,
  BROWSER_JOB_SLOTS_PER_RUNNER,
  CLAIM_QUEUED_RETRY_AFTER_SECONDS,
  LIGHT_JOB_ROLES,
  isBrowserJobRole,
  RUNNER_ELIGIBLE_ROLES,
  RUNNER_LEASE_SECONDS,
  SURVEY_ROLE,
  SURVEY_PUBLIC_CAPABILITY,
  publicRepoAllowed,
  SignedJobSchema,
  JOB_BINDING_PROTOCOL,
  canonicalJson,
  type BindJobInput,
  capacityFreeSlots,
  redactDeep,
  type ClaimCapacity,
  type LocalOnlyEvent,
  type RunEndedReason,
  type SignedJob,
  type StopReason,
} from "@fulcrumaxe/runner-protocol";
import { markRunnerWork, markWorkPending, readRunnerDue, remarkRunnerDue } from "@fx/core/src/pendingWork.js";
import { RUNNER_RUN_CATALOGUE_VERSION } from "@fx/db/src/runnerPlanDial.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { MAX_RAW_TOOL_EVENTS_PER_RUN, RAW_CAPPED_TYPES, RUNNER_MODES_SQL, effectiveModeSql, insertRunnerEvent, eventForStorage, noteRunnerActivityCap, projectRunnerProgress, writeRunStatusOn, type FailureReason, type RepoVisibilityPort } from "@fx/runner";
import { guarded, requireUuid, RunActionInputError, RunActionRefusedError } from "./runActions.js";
import { runnerLimits, type RunnerLimitsSource } from "./runnerLimits.js";
import { accountCeiling, hostedLimitsFromPlanData, type HostedLimitsSource } from "./runnerAccountCeiling.js";
import { recordRunnerUsage } from "./runnerUsage.js";
import { ROUTING_JOIN_SQL, ROUTING_WHERE_SQL, loadPollRouting, rolesForCapabilities, routingParams } from "./runnerRouting.js";
import { requestFollowUp, settleFollowUp, type FollowUpOutcome, type FollowUpPorts } from "./runnerFollowUp.js";

/** `CASE` from a signed browser method to the capability it needs, built from the protocol's table so the two cannot drift. Constants only; nothing from a row or a request goes into it. */
const BROWSER_METHOD_CAPABILITY_SQL = `CASE a.job_signed #>> '{job,browser_method}' ${Object.entries(BROWSER_CAPABILITY_FOR_METHOD).map(([method, cap]) => `WHEN '${method}' THEN '${cap}'`).join(" ")} END`;

/**
 * D#6 R2b-3 (C9 section 1, C12 section 2.6, C14, C21): the runner lease facade on the `Worker`. Claim, heartbeat and events are
 * the routes' only way to `agent_runs`' lease columns and status, which only the run-writer login may write (CARRY-8), so each
 * is a method here that takes and returns plain data. Every write is one tenant transaction: the fence
 * (`agent_run_runner_lease`, migration 0754) locks the run row, and whatever the call then writes commits with it or not at all.
 *
 * AUTHORITY WARNING. These methods do not decide who may call them. `accountId` and `runnerId` MUST be the ones a verified
 * runner request carries (the signature verifier in packages/runner-cloud); nothing here reads them from a request body.
 *
 * A runner that does not exist in the account or is revoked is a `RunActionRefusedError("42501")` (the routes answer 401).
 */

/** Candidates one claim looks at before it gives up for this poll. */
const CLAIM_CANDIDATES = 5;

export interface ClaimRunnerRunInput {
  accountId: string;
  runnerId: string;
  /**
   * What the runner declared on this claim (D#6 C43-2b). The claim hands it a run only for a class with a free slot, `limit - in_use`
   * (never below 0), and holds it to the ceilings. Absent counts as one job in total, any class (an older runner).
   */
  capacity?: ClaimCapacity;
  /**
   * D#893 (the run-kind gate of the claim): `false` means the account does not have the `pipeline` surface, so the runner is handed a run of an engine kind only (a survey) and never one
   * of a cloud-only kind (an executor, a reviewer, a verifier, any role this file does not know). Required, with no default: the route (packages/runner-cloud `claimRun`) always says, and a caller that forgets is a compile error. Gates the START only: heartbeat, events and `done` of a run already held never read it.
   */
  pipelineRuns: boolean;
}

/** D#893: the engine kinds of run, the only ones an account without the pipeline surface is handed. A role not named here is cloud-only (fail closed). */
export const ENGINE_RUN_ROLES: readonly string[] = [SURVEY_ROLE];

/** True for a run of an engine kind: the survey role on a survey task. Everything else is a pipeline run. */
export const isEngineRun = (role: string, taskKind: string): boolean => ENGINE_RUN_ROLES.includes(role) && taskKind === "survey";

export type ClaimRunnerRunResult =
  | { kind: "claimed"; signedJob: SignedJob; runId: string; leaseGeneration: number }
  /** Nothing to hand out. `retryAfter` is seconds: 60 with nothing waiting, 5 to 15 with work queued. */
  | { kind: "idle"; retryAfter: number };

/** Why a lease check did not say `ok` (the verdicts of `agent_run_runner_lease`). Every one of them answers the runner 409 `{continue:false, reason}`. */
export type LeaseVerdict = "ok" | "unknown" | "stale" | "not_running" | "revoked" | "expired" | "wall_clock";

/**
 * The reason a runner is told when it no longer holds a run (C21 section 1). It is derived from the verdict and never stored.
 * A revoked runner's runs are ended by the revoke itself, so `revoked` is a finished run to the runner that still sees it.
 */
export function stopReasonFor(verdict: Exclude<LeaseVerdict, "ok">): StopReason {
  switch (verdict) {
    case "unknown":
    case "stale":
      return "stale_generation";
    case "expired":
      return "lease_expired";
    case "wall_clock":
      return "wall_clock_limit";
    case "not_running":
    case "revoked":
      return "run_terminal";
  }
}

export interface HeartbeatRunnerRunInput {
  accountId: string;
  runnerId: string;
  runId: string;
  leaseGeneration: number;
}

export interface IngestRunnerEventsInput extends HeartbeatRunnerRunInput {
  events: readonly LocalOnlyEvent[];
}

export type HeartbeatRunnerRunResult = { verdict: "ok"; leaseExpiresAt: Date } | { verdict: Exclude<LeaseVerdict, "ok">; reason: StopReason };

export type IngestRunnerEventsResult =
  | {
      outcome: "accepted";
      /** Events newly written. */
      stored: number;
      /** Events the database guard dropped: already stored under that number, with the same body or another one. */
      duplicates: number;
      /** Of `duplicates`, the ones whose body differed from the stored one. A count only; the dropped body is never kept. */
      conflicts: number;
      ended: RunnerEndReason | null;
      /** The lease's new end; unchanged when this batch ended the run. */
      leaseExpiresAt: Date;
    }
  /** The batch's numbers do not strictly increase: 400 `seq_order`. Nothing was read or written. */
  | { outcome: "seq_order" }
  /** The batch starts at or below the last accepted number: 409 `seq_not_increasing`, naming that number. Nothing was written. */
  | { outcome: "seq_not_increasing"; lastAcceptedSeq: number }
  | { outcome: "fenced"; verdict: Exclude<LeaseVerdict, "ok">; reason: StopReason };

export interface RunnerClaimFacade {
  /** Hands the runner one run it may take, or says to ask again later. */
  claimRunnerRun(input: ClaimRunnerRunInput): Promise<ClaimRunnerRunResult>;
  /** Extends the lease by 90 seconds when the runner still holds the run. */
  heartbeatRunnerRun(input: HeartbeatRunnerRunInput): Promise<HeartbeatRunnerRunResult>;
  /**
   * Stores a batch of the runner's events and extends the lease. A `usage_limit_reached` or `credential_mismatch` event ends the
   * run `failed`; a usage limit also makes the follow-up run, claimable at the reset time the runner reported (C21 section 4).
   * A `run_ended` event ends it as C24 section 1's table says (`RUN_ENDED_ENDINGS`); only its `runner_shutdown` reason makes a follow-up.
   */
  ingestRunnerEvents(input: IngestRunnerEventsInput): Promise<IngestRunnerEventsResult>;
}

export interface RunnerClaimDeps {
  visibility: RepoVisibilityPort;
  /**
   * PH-4.10x: signs the claim-time binding (the job-signing key, held by the worker). A runner of `JOB_BINDING_PROTOCOL` or later is handed only a bound job; without this port such a
   * runner is offered nothing (the job stays queued), because it would refuse an unbound one. A runner below that protocol is never bound and gets the shape it always did.
   */
  bindJob?: (signed: SignedJob, input: BindJobInput) => SignedJob;
  /** Tests inject a fixed clock (milliseconds since the epoch). */
  now?: () => number;
  /** A whole number in [min, max]; tests pin it. */
  randomBetween?: (min: number, max: number) => number;
  /** The concurrency and wall-clock figures per account (C21 section 8). Defaults to `runnerLimits`. */
  limits?: RunnerLimitsSource;
  /** A hosted plan's runner figures (D#605 FL-12a). Defaults to the plan data; tests inject fixed ones. */
  hostedLimits?: HostedLimitsSource;
  /**
   * D#6 RUNNER-WAKE: the deployment's wake gate, read on every claim. Open: a wake-capable runner between its safety claims still counts as a live
   * peer for routing and toward the account ceiling (`runnerLiveSql`). Absent: closed, the plain 120-second test.
   */
  wakeEnabled?: () => boolean;
  /** Dispatches the follow-up run after a usage limit. Absent: the child is made (pending, without a job) and the queue sweep expires it. */
  followUp?: FollowUpPorts;
  /** Told when the work after an accepted batch (the follow-up's dispatch) failed; the batch itself stays accepted. */
  onError?: (runId: string, error: unknown) => void;
  /** D#599 HO-2b: called once a batch that stored the runner's `run_ended handed_off` has committed, to finish the handoff (read the head, make the child). Its failure is reported through `onError`; the sweep tries again. */
  onHandedOff?: (input: { accountId: string; runId: string }) => Promise<unknown>;
  /**
   * D#7 DW-R7: raises the "run on a member's plan" asks that a subscription runner's idle claim leaves unanswered (runnerPlanAsk.ts); the number raised. It reports its own
   * failure and never throws: the claim's answer does not depend on it.
   */
  raiseMemberPlanAsks?: (input: { accountId: string; runnerId: string; roles: readonly string[] }) => Promise<number>;
}

interface CandidateRow {
  id: string;
  role: string;
  dispatch_repo_id: string;
  job_signed: unknown;
}

/** The jobs a runner holds as the cloud counts them, per class. */
interface RunningByClass {
  light: number;
  heavy: number;
}

/** Free slots for one claim: the declared capacity when there is one, else one job in total in any class (an older runner). */
function freeSlotsFor(capacity: ClaimCapacity | undefined, running: RunningByClass): { light: number; heavy: number; total: number } {
  if (capacity) return capacityFreeSlots(capacity, running);
  const free = Math.max(0, 1 - running.light - running.heavy);
  return { light: free, heavy: free, total: free };
}

/** What an ending event writes: the run's new status and failure reason, and whether the same transaction makes a follow-up run. */
interface Ending {
  to: "failed" | "timed_out";
  reason: FailureReason;
  followUp: boolean;
}

/** The `FailureReason` an event can end a run with. */
export type RunnerEndReason = "usage_limit" | "credential_mismatch" | "job_refused" | "public_repo" | "agent_failed" | "wall_clock_limit" | "runner_setup_failed" | "runner_lost" | "push_rejected" | "resource_limit" | "turn_limit";

/**
 * What each terminal event records (the first one stored in a batch wins). `run_ended` (D#6 R4a-2, correction C24 section 1) is keyed
 * by its closed `reason`, which the protocol schema has already checked; every value recorded comes from this table and none from the
 * event, so nothing the runner sends becomes free text. Only a usage limit and a shutdown make a follow-up run: the others would end
 * the same way again. A shutdown is a lost runner told early, so it counts toward the same limit of two losses.
 */
const ENDING_EVENTS = { usage_limit_reached: "usage_limit", credential_mismatch: "credential_mismatch" } as const satisfies Record<string, FailureReason>;
const RUN_ENDED_ENDINGS = {
  job_refused: { to: "failed", reason: "job_refused", followUp: false },
  repo_not_private: { to: "failed", reason: "public_repo", followUp: false },
  agent_failed: { to: "failed", reason: "agent_failed", followUp: false },
  wall_clock: { to: "timed_out", reason: "wall_clock_limit", followUp: false },
  runner_setup: { to: "failed", reason: "runner_setup_failed", followUp: false },
  runner_shutdown: { to: "failed", reason: "runner_lost", followUp: true },
  // D#6 R4a-3b (C25 section 1.4): the fix round's branch moved while the agent worked. A retry runs on the new head, so no automatic follow-up.
  push_rejected: { to: "failed", reason: "push_rejected", followUp: false },
  // D#6 RUNNER-AGENT-NO-FULLCHECK: the job's own memory limit ended the agent. The same job would hit the same limit, so no automatic follow-up.
  resource_limit: { to: "failed", reason: "resource_limit", followUp: false },
  // The job's turn limit stopped the agent. Another run would spend as long and stop the same way, so there is no automatic follow-up.
  turn_limit: { to: "failed", reason: "turn_limit", followUp: false },
} as const satisfies Record<Exclude<RunEndedReason, "handed_off" | "check_failed">, Ending>;
/**
 * D#599 HO-1: `handed_off` is deliberately not in the table. The event is stored and ends nothing here; the handoff completion
 * (HO-2b, `runHandoffs.ts`) makes the parent terminal and the child run in one transaction, after this batch commits (`onHandedOff`),
 * because it must ask GitHub for the branch head first and a network call does not belong inside this transaction.
 * D#6 R-CHK-3 (C47): `check_failed` is not in it either. The runner sends that event first, then `done`; the event is stored and ends nothing, so the `done` that follows is
 * accepted and the cloud ends the run from its `check` (`failed check_failed`), never from the event alone.
 */
const RUN_ENDED_ENDINGS_BY_REASON: Readonly<Partial<Record<RunEndedReason, Ending>>> = RUN_ENDED_ENDINGS;

/** The ending a stored event causes, or null for an event that ends nothing. */
function endingOf(event: LocalOnlyEvent): Ending | null {
  if (event.type === "usage_limit_reached") return { to: "failed", reason: ENDING_EVENTS.usage_limit_reached, followUp: true };
  if (event.type === "credential_mismatch") return { to: "failed", reason: ENDING_EVENTS.credential_mismatch, followUp: false };
  // Own-property lookup: a reason that is not a key of the table (such as "constructor") ends nothing, whatever parsed the event.
  if (event.type === "run_ended" && event.reason !== undefined && Object.hasOwn(RUN_ENDED_ENDINGS_BY_REASON, event.reason)) return RUN_ENDED_ENDINGS_BY_REASON[event.reason] ?? null;
  return null;
}

/** The fence (`agent_run_runner_lease`, 0754) on a client already inside the tenant transaction. Shared with the sweeper. */
export const leaseVerdict = async (client: PoolClient, i: HeartbeatRunnerRunInput, now: Date, extendSeconds: number, maxWallClockMs: number): Promise<LeaseVerdict> => {
  const { rows } = await client.query<{ verdict: LeaseVerdict }>("SELECT agent_run_runner_lease($1::uuid, $2::uuid, $3::uuid, $4::int, $5::timestamptz, $6::int, $7::bigint) AS verdict", [
    i.accountId,
    i.runId,
    i.runnerId,
    i.leaseGeneration,
    now,
    extendSeconds,
    maxWallClockMs,
  ]);
  return rows[0]!.verdict;
};

/** How many more raw `tool_use` / `file_changed` rows this run may store (C42-1). */
async function rawToolRoom(client: PoolClient, accountId: string, runId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM run_events WHERE run_id = $1 AND account_id = $2 AND kind = 'runner.event' AND payload->>'type' IN ('tool_use', 'file_changed')",
    [runId, accountId],
  );
  return MAX_RAW_TOOL_EVENTS_PER_RUN - rows[0]!.n;
}

async function rawStageStored(client: PoolClient, accountId: string, runId: string, stage: string | undefined): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT 1 FROM run_events WHERE run_id = $1 AND account_id = $2 AND kind = 'runner.event' AND payload->>'type' = 'stage' AND payload->>'stage' = $3 LIMIT 1",
    [runId, accountId, stage ?? ""],
  );
  return rows.length > 0;
}

/** C42-5: how long after its run ended the runner that held it may still report its `usage` (the lease length). */
export const LATE_USAGE_GRACE_SECONDS = RUNNER_LEASE_SECONDS;

/**
 * C42-5: a batch that arrives after `done` (or any end) ended the run is refused with the stop reply, as always. But the tokens the run spent
 * are not lost: when the SAME runner at the SAME generation sends it within the grace, its `usage` events (and only those) are stored once
 * and added to the run's usage row. Every other kind is dropped unstored. A replay stores nothing, so it adds no tokens.
 */
async function recordLateUsage(client: PoolClient, input: IngestRunnerEventsInput, at: Date): Promise<void> {
  const { rows } = await client.query<{ ok: boolean }>(
    `SELECT true AS ok FROM agent_runs WHERE account_id = $1 AND id = $2 AND runtime = 'runner' AND runner_id = $3 AND lease_generation = $4
        AND status NOT IN ('pending', 'running') AND updated_at >= $5::timestamptz - make_interval(secs => $6)`,
    [input.accountId, input.runId, input.runnerId, input.leaseGeneration, at, LATE_USAGE_GRACE_SECONDS],
  );
  if (rows.length !== 1) return;
  const last = await client.query<{ last: string | null }>("SELECT max(runner_seq) AS last FROM run_events WHERE run_id = $1 AND account_id = $2", [input.runId, input.accountId]);
  const floor = last.rows[0]?.last == null ? -1 : Number(last.rows[0].last);
  const stored: LocalOnlyEvent[] = [];
  for (const event of input.events) {
    if (event.type !== "usage" || event.seq <= floor) continue;
    const outcome = await insertRunnerEvent(client, {
      accountId: input.accountId,
      runId: input.runId,
      runnerSeq: event.seq,
      bodySha256: createHash("sha256").update(canonicalJson(event), "utf8").digest("hex"),
      payload: redactDeep(event, []) as unknown as Record<string, unknown>,
    });
    if (outcome === "stored") stored.push(event);
  }
  await recordRunnerUsage(client, { accountId: input.accountId, runId: input.runId, runnerId: input.runnerId, stored });
}

export function requireLease(input: HeartbeatRunnerRunInput): void {
  if (typeof input !== "object" || input === null) throw new RunActionInputError();
  requireUuid(input.accountId);
  requireUuid(input.runnerId);
  requireUuid(input.runId);
  if (!Number.isSafeInteger(input.leaseGeneration) || input.leaseGeneration < 0) throw new RunActionInputError();
}

/** Package-internal: `runnerPool` is the runner login's pool and is captured here, never exposed. */
export function createRunnerClaimFacade(runnerPool: Pool, deps: RunnerClaimDeps): RunnerClaimFacade {
  const now = deps.now ?? Date.now;
  const between = deps.randomBetween ?? ((min, max) => randomInt(min, max + 1));
  const limits = deps.limits ?? runnerLimits;
  const hostedLimits = deps.hostedLimits ?? hostedLimitsFromPlanData;
  const wakeEnabled = (): boolean => deps.wakeEnabled?.() === true;

  async function loadRunner(accountId: string, runnerId: string) {
    const runner = await withTenant(runnerPool, accountId, async (client) => {
      const { rows } = await client.query<{ registered_by: string; credential_mode: string; allowed_repo_ids: string[]; allowed_roles: string[]; revoked_at: Date | null; protocol_version: number | null; capabilities: string[] | null }>(
        "SELECT r.registered_by, r.credential_mode, r.allowed_repo_ids, r.allowed_roles, r.revoked_at, r.protocol_version, cap.capabilities FROM runners r LEFT JOIN runner_capabilities cap ON cap.runner_id = r.id AND cap.account_id = r.account_id WHERE r.id = $1 AND r.account_id = $2",
        [runnerId, accountId],
      );
      return rows[0];
    });
    if (!runner || runner.revoked_at !== null) throw new RunActionRefusedError("42501");
    return runner;
  }

  /**
   * The consumer's half of the runner-work hint (see markRunnerWork in core): the stored "due" value keeps only the earliest future
   * claimable_after, so after a claim the next one still in the future is read from the rows and written back. One LIMIT 1 read, run only
   * when the claim handed out work or the stored due time has passed; the idle path otherwise adds none. A failure is a lost hint.
   */
  const rederiveDue = async (accountId: string): Promise<void> => {
    try {
      const next = await withTenant(runnerPool, accountId, async (client) => {
        const { rows } = await client.query<{ claimable_after: Date }>(
          "SELECT claimable_after FROM agent_runs WHERE account_id = $1 AND runtime = 'runner' AND status = 'pending' AND job_signed IS NOT NULL AND claimable_after > $2::timestamptz ORDER BY claimable_after LIMIT 1",
          [accountId, new Date(now())],
        );
        return rows[0]?.claimable_after ?? null;
      });
      await remarkRunnerDue(accountId, next === null ? null : next.getTime());
    } catch {
      // fx-swallow-ok: the wake hint only; the runner's slow claim still finds the work, and the claim's own answer must not change
    }
  };

  const idle = async (accountId: string, offered: readonly string[] | null = null): Promise<ClaimRunnerRunResult> => {
    // A run held back until a reset time, and one with no job yet (a dispatch that has not finished or never will), is not work a
    // runner could take now, so neither shortens the poll (C22 section 3).
    const queued = await withTenant(runnerPool, accountId, async (client) => {
      const { rows } = await client.query(
        "SELECT 1 FROM agent_runs WHERE account_id = $1 AND runtime = 'runner' AND status = 'pending' AND job_signed IS NOT NULL AND (claimable_after IS NULL OR claimable_after <= $2::timestamptz) AND ($3::text[] IS NULL OR role = ANY($3::text[])) LIMIT 1",
        [accountId, new Date(now()), offered],
      );
      return rows.length > 0;
    });
    const storedDue = await readRunnerDue(accountId);
    if (storedDue !== null && storedDue <= now()) await rederiveDue(accountId);
    return { kind: "idle", retryAfter: queued ? between(CLAIM_QUEUED_RETRY_AFTER_SECONDS.min, CLAIM_QUEUED_RETRY_AFTER_SECONDS.max) : CLAIM_IDLE_RETRY_AFTER_SECONDS };
  };

  /**
   * The repos of this runner's list on which the claim would approve a run for it by itself (D#6 R2b-4a, C31 section 2.2 conditions 1 to
   * 4): the runner is a live subscription runner, its registrant is still a member, its consent is on and the repo's dial is not `ask`.
   * The database decides (`runner_plan_auto_approvable`, 0767), the same function the read model calls. Empty for an api_key runner. This
   * only chooses which runs to try; the approval itself is re-checked, with the run locked, inside the claim's transaction.
   */
  async function autoApprovableRepos(accountId: string, runnerId: string, runner: { credential_mode: string; allowed_repo_ids: string[] }): Promise<string[]> {
    if (runner.credential_mode !== "subscription" || runner.allowed_repo_ids.length === 0) return [];
    return withTenant(runnerPool, accountId, async (client) => {
      const { rows } = await client.query<{ repo_id: string }>("SELECT r.repo_id FROM unnest($1::uuid[]) AS r(repo_id) WHERE runner_plan_auto_approvable($2::uuid, r.repo_id)", [runner.allowed_repo_ids, runnerId]);
      return rows.map((row) => row.repo_id);
    });
  }

  /** What the runner holds now, per class, counted from the rows. */
  async function runningByClass(client: PoolClient, accountId: string, runnerId: string): Promise<RunningByClass> {
    const { rows } = await client.query<{ light: string; heavy: string }>(
      "SELECT count(*) FILTER (WHERE role = ANY($3::text[])) AS light, count(*) FILTER (WHERE NOT role = ANY($3::text[])) AS heavy FROM agent_runs WHERE account_id = $1 AND runner_id = $2 AND runtime = 'runner' AND status = 'running'",
      [accountId, runnerId, LIGHT_JOB_ROLES],
    );
    return { light: Number(rows[0]!.light), heavy: Number(rows[0]!.heavy) };
  }

  /**
   * D#845 ON-10b1 (Ruling 88 item 6): a survey run is offered only to its repo's CURRENT placement, and only while its setup waits for exactly this run. The machine must also be the one the start's seat was decided for
   * (`survey_runner_id` in the run's `run.input` meta, CWE-367). It authorizes, so it is a claim condition and not a routing rule; the claim re-checks it under the run's lock. The expressions are SQL operands the caller owns.
   */
  const surveyPinSql = (runExpr: string, runnerExpr: string, roleExpr: string, accountExpr: string): string =>
    `(${roleExpr} <> '${SURVEY_ROLE}' OR EXISTS (SELECT 1 FROM project_setups s JOIN project_placements pp ON pp.account_id = s.account_id AND pp.repo_id = s.repo_id
        WHERE s.account_id = ${accountExpr} AND s.survey_run_id = ${runExpr} AND s.phase = 'survey' AND s.state = 'started' AND pp.runner_id = ${runnerExpr}
        AND EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = ${accountExpr} AND e.run_id = ${runExpr} AND e.kind = 'run.input' AND e.payload #>> '{meta,survey_runner_id}' = ${runnerExpr}::uuid::text)))`;

  /** The claim of one candidate, in one transaction. */
  async function claimOne(
    accountId: string,
    runnerId: string,
    candidate: { id: string; role: string; dispatch_repo_id: string },
    runner: { credential_mode: string; registered_by: string },
    capacity: ClaimCapacity | undefined,
  ): Promise<{ generation: number } | "at_limit" | "heavy_limit" | "repo_limit" | "runner_full" | "taken"> {
    const runId = candidate.id;
    const heavy = !LIGHT_JOB_ROLES.includes(candidate.role);
    return withTenant(runnerPool, accountId, async (client) => {
      // One claimer per account at a time, so the counts below cannot be raced past their limits.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [`runner_claim:${accountId}`]);
      const account = await client.query<{ total: string; heavy: string }>(
        "SELECT count(*) AS total, count(*) FILTER (WHERE NOT role = ANY($2::text[])) AS heavy FROM agent_runs WHERE account_id = $1 AND runtime = 'runner' AND status = 'running'",
        [accountId, LIGHT_JOB_ROLES],
      );
      // The account's ceiling by its plan (D#605 FL-12a): the runner plan's flat figures, or a hosted plan's setting held under its live runners' capacity.
      const caps = await accountCeiling(client, { accountId, claimingRunnerId: runnerId, nowMs: now(), runnerPlan: limits(accountId), hosted: hostedLimits, wakeEnabled: wakeEnabled() });
      if (Number(account.rows[0]!.total) >= caps.total) return "at_limit" as const;
      if (heavy && Number(account.rows[0]!.heavy) >= caps.heavy) return "heavy_limit" as const;
      if (caps.perRepo !== null) {
        const onRepo = await client.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs WHERE account_id = $1 AND runtime = 'runner' AND status = 'running' AND dispatch_repo_id = $2", [accountId, candidate.dispatch_repo_id]);
        if (Number(onRepo.rows[0]!.n) >= caps.perRepo) return "repo_limit" as const;
      }
      // The runner's own cap: its free slots in this run's class, counted under the same lock the account count uses.
      const free = freeSlotsFor(capacity, await runningByClass(client, accountId, runnerId));
      if ((heavy ? free.heavy : free.light) <= 0) return "runner_full" as const;
      // D#749 V2a: a browser job (the deploy verifier) needs the machine's one Chrome, so a runner holds at most BROWSER_JOB_SLOTS_PER_RUNNER of them at once, on top of the
      // heavy slot it also takes. Counted under the same lock, so two claims cannot both pass.
      if (isBrowserJobRole(candidate.role)) {
        const held = await client.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs WHERE account_id = $1 AND runner_id = $2 AND runtime = 'runner' AND status = 'running' AND role = ANY($3::text[])", [accountId, runnerId, BROWSER_JOB_ROLES]);
        if (Number(held.rows[0]!.n) >= BROWSER_JOB_SLOTS_PER_RUNNER) return "runner_full" as const;
      }
      const locked = await client.query<{ initiated_by: string | null; approved_by: string | null }>(
        "SELECT initiated_by, approved_by FROM agent_runs WHERE account_id = $1 AND id = $2 AND status = 'pending' AND runner_id IS NULL FOR UPDATE SKIP LOCKED",
        [accountId, runId],
      );
      if (locked.rows.length === 0) return "taken" as const;
      // The survey's pin again, with the run locked: a placement that moved since the candidate was read gives `taken`, never a claim by the wrong machine.
      if (candidate.role === SURVEY_ROLE && (await client.query(`SELECT 1 WHERE ${surveyPinSql("$2::uuid", "$3::uuid", "$4::text", "$1::uuid")}`, [accountId, runId, runnerId, candidate.role])).rows.length === 0) return "taken" as const;
      // A subscription runner takes, as it stands, only a run its registrant started or approved. Any other run is taken only if the claim
      // approves it for the registrant here (C31 section 2.2): the database re-checks the runner, its registrant's membership and consent,
      // the repo's dial and the run itself with the run locked, and writes approved_by, the audit row and the receipt in this transaction.
      // approved_by is written only now, so a pending run never carries an approval that a later dial or consent change could contradict.
      const own = locked.rows[0]!.initiated_by === runner.registered_by || locked.rows[0]!.approved_by === runner.registered_by;
      let autoApproved = false;
      if (runner.credential_mode === "subscription" && !own) {
        const approved = await client.query<{ ok: boolean }>("SELECT agent_run_runner_auto_approve($1::uuid, $2::uuid, $3::timestamptz, $4::int) AS ok", [runId, runnerId, new Date(now()), RUNNER_RUN_CATALOGUE_VERSION]);
        if (approved.rows[0]?.ok !== true) return "taken" as const;
        autoApproved = true;
      }
      const moved = await writeRunStatusOn(client, { accountId, runId, from: "pending", to: "running" });
      if (!moved.updated) {
        // The run is locked by this transaction, so a refused move after the claim approved it is not an ordinary race. Answering "taken" would
        // COMMIT approved_by, the audit row and the receipt for a run that never started, and approved_by cannot be written twice. Throwing
        // rolls all three back, so the run stays as it was and can be tried again.
        if (autoApproved) throw new RunActionRefusedError("55000");
        return "taken" as const;
      }
      const { rows } = await client.query<{ generation: number | null }>("SELECT agent_run_runner_claim($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::int) AS generation", [
        accountId,
        runId,
        runnerId,
        new Date(now()),
        RUNNER_LEASE_SECONDS,
      ]);
      const generation = rows[0]?.generation;
      // Throwing rolls the status move back with it: a run is never `running` without a lease.
      if (generation === null || generation === undefined) throw new RunActionRefusedError("55000");
      return { generation };
    });
  }

  return {
    claimRunnerRun: (input) =>
      guarded(async () => {
        if (typeof input !== "object" || input === null) throw new RunActionInputError();
        const accountId = requireUuid(input.accountId);
        const runnerId = requireUuid(input.runnerId);
        const runner = await loadRunner(accountId, runnerId);
        // An empty `allowed_roles` means every runner-eligible role; a non-empty one narrows the set, and the eligible set is always the hard limit (C21 section 3).
        const eligible: readonly string[] = RUNNER_ELIGIBLE_ROLES;
        // D#483 S4-b2c: a capability-gated role (the claim verifier) only for a runner whose latest hello advertised it (`runner_capabilities`, rewritten on
        // every hello). A runner built before it never sees such a job; its strict job parse would refuse the role anyway.
        const permitted = rolesForCapabilities(runner.allowed_roles.length === 0 ? [...eligible] : runner.allowed_roles.filter((role) => eligible.includes(role)), runner.capabilities);
        // D#893: without the pipeline surface only the engine kinds are offered (the candidate query takes this list; the parsed job is checked again below).
        const pipelineRuns = input.pipelineRuns === true;
        // A check-only run is stored under its own role (`CHECK_RUN_ROLE`): it goes to a runner that may take executor work and can run a check with no model.
        const checkRuns = pipelineRuns && permitted.includes("executor") && (runner.capabilities ?? []).includes(CHECK_ONLY_CAPABILITY);
        const roles = pipelineRuns ? (checkRuns ? [...permitted, CHECK_RUN_ROLE] : permitted) : permitted.filter((role) => ENGINE_RUN_ROLES.includes(role));
        if (runner.allowed_repo_ids.length === 0 || roles.length === 0) return idle(accountId, pipelineRuns ? null : ENGINE_RUN_ROLES);

        const autoRepos = await autoApprovableRepos(accountId, runnerId, runner);
        // A run on a member's plan under the repo's "ask" setting is why a subscription runner may be offered none: that run is asked about (once). Asked on every way out of this poll
        // (nothing to hand out, the account at its ceiling, or a run handed out), so a runner that is always busy still raises the ask.
        const askAbout = async (): Promise<void> => {
          if (runner.credential_mode === "subscription" && deps.raiseMemberPlanAsks) await deps.raiseMemberPlanAsks({ accountId, runnerId, roles });
        };
        // D#605 FL-4: this runner's facts and labels and its available preferred peers, read once for the poll; the rules in the candidate query only narrow what it allows.
        const routing = await withTenant(runnerPool, accountId, (client) => loadPollRouting(client, { accountId, runnerId, nowMs: now(), wakeEnabled: wakeEnabled() }));
        const tried: string[] = [];
        let heavyBlocked = false; // the account's heavy cap was met under the lock: stop offering heavy runs this poll
        const seen = new Map<string, "private" | "public" | "unknown">();
        for (let attempt = 0; attempt < CLAIM_CANDIDATES; attempt++) {
          // Free slots per class, from the declared capacity and the rows. No free slot, no run to offer; a class with none is left out of the query.
          const free = freeSlotsFor(input.capacity, await withTenant(runnerPool, accountId, (client) => runningByClass(client, accountId, runnerId)));
          if (free.total <= 0) break;
          const candidates = await withTenant(runnerPool, accountId, async (client) => {
            // Repos already at their running limit offer no candidate: left in, their oldest runs would fill the few candidates each poll
            // looks at and starve every other repo. The claim re-checks the count under the account lock, so a stale read here costs a skip, not a breach.
            const ceiling = await accountCeiling(client, { accountId, claimingRunnerId: runnerId, nowMs: now(), runnerPlan: limits(accountId), hosted: hostedLimits, wakeEnabled: wakeEnabled() });
            const fullRepos = ceiling.perRepo === null ? [] : (await client.query<{ repo_id: string }>(
              "SELECT dispatch_repo_id AS repo_id FROM agent_runs WHERE account_id = $1 AND runtime = 'runner' AND status = 'running' AND dispatch_repo_id IS NOT NULL GROUP BY dispatch_repo_id HAVING count(*) >= $2::int",
              [accountId, ceiling.perRepo],
            )).rows.map((row) => row.repo_id);
            const { rows } = await client.query<CandidateRow>(
              `SELECT a.id, a.role, a.dispatch_repo_id, a.job_signed
                 FROM agent_runs a
                 JOIN repos r ON r.account_id = a.account_id AND r.id = a.dispatch_repo_id
                 -- The run's item, aliased w: the one work_items join this query carries (a later change that needs the item shares it, no second alias).
                 -- Placement lives on the item, so the claim keys on the effective mode now, not on the mode recorded at creation. Same repo only, as readRunSide does.
                 LEFT JOIN work_items w ON w.account_id = a.account_id AND w.id = a.work_item_id AND w.repo_id = r.id
                 LEFT JOIN agent_runs p ON p.account_id = a.account_id AND p.id = a.parent_run_id
                 ${ROUTING_JOIN_SQL}
                WHERE a.account_id = $1 AND a.status = 'pending' AND a.runtime = 'runner' AND a.execution_mode IN (${RUNNER_MODES_SQL})
                  AND a.runner_id IS NULL AND a.job_signed IS NOT NULL
                  AND ${effectiveModeSql("w", "r")} IN (${RUNNER_MODES_SQL})
                  AND (a.execution_mode <> 'runner_verified' OR r.execution_mode IN (${RUNNER_MODES_SQL}))
                  AND a.dispatch_repo_id = ANY($2::uuid[]) AND a.role = ANY($3::text[])
                  AND ($4 <> 'subscription' OR a.initiated_by = $5 OR a.approved_by = $5 OR (a.approved_by IS NULL AND a.dispatch_repo_id = ANY($9::uuid[]) AND NOT runner_plan_declined(a.id)))
                  AND a.id <> ALL($6::uuid[]) AND a.dispatch_repo_id <> ALL($13::uuid[])
                  AND (a.excluded_runner_id IS NULL OR a.excluded_runner_id <> $7)
                  -- D#845 ON-10b1: a survey goes only to the machine its repo is placed on.
                  AND ${surveyPinSql("a.id", "$7", "a.role", "a.account_id")}
                  AND (a.claimable_after IS NULL OR a.claimable_after <= $8::timestamptz)
                  -- D#599 PL-2b: a job in the cross-side shape is read by no runner that predates it (its strict parse would fail the whole reply). NULL means any runner;
                  -- a runner that has not said hello (no stored version) counts as below every version.
                  AND (a.min_protocol_version IS NULL OR a.min_protocol_version <= $20::int)
                  -- D#749 V2a: a browser job is offered only to a runner that holds none (the claim re-checks under the lock).
                  AND (NOT a.role = ANY($21::text[]) OR NOT EXISTS (SELECT 1 FROM agent_runs b WHERE b.account_id = a.account_id AND b.runner_id = $7 AND b.runtime = 'runner' AND b.status = 'running' AND b.role = ANY($21::text[])))
                  -- D#749 V2c-1: a job that names a browser method (the deploy verifier's, signed by the cloud) is offered only to a runner whose latest hello lists that method's capability.
                  -- A method the cloud does not know matches nothing (the CASE is NULL), so it is never offered.
                  AND (a.job_signed #>> '{job,browser_method}' IS NULL OR (${BROWSER_METHOD_CAPABILITY_SQL}) = ANY($22::text[]))
                  -- D#845 ON-10e1: a job that names a public repo (the survey's alone) goes only to a runner whose latest hello lists survey_public_v1; an old runner is never handed a job it would refuse.
                  AND (a.job_signed #>> '{job,repo,private}' IS DISTINCT FROM 'false' OR 'survey_public_v1' = ANY($22::text[]))
                  AND (CASE WHEN a.role = ANY($10::text[]) THEN $11::int ELSE $12::int END) > 0
                  ${ROUTING_WHERE_SQL}
                ORDER BY ($4 = 'subscription' AND COALESCE(a.initiated_by = $5 OR a.approved_by = $5, false)) DESC, (p.runner_id IS NOT NULL AND p.runner_id = $7) DESC, a.created_at, a.id
                LIMIT 1`,
              [accountId, runner.allowed_repo_ids, roles, runner.credential_mode, runner.registered_by, tried, runnerId, new Date(now()), autoRepos, LIGHT_JOB_ROLES, free.light, heavyBlocked ? 0 : free.heavy, fullRepos, ...routingParams(routing), runner.protocol_version ?? 0, BROWSER_JOB_ROLES, runner.capabilities ?? []],
            );
            return rows;
          });
          const candidate = candidates[0];
          if (!candidate) break;
          tried.push(candidate.id);

          const parsed = SignedJobSchema.safeParse(candidate.job_signed);
          // A job that does not parse, or has expired, is left for the sweeper; a runner would refuse it anyway.
          if (!parsed.success || Date.parse(parsed.data.job.expires_at) <= now()) continue;
          // D#893: the same rule again on the parsed job (the query's role list is the first line): a run of a cloud-only kind is never claimed for an account without the pipeline surface.
          if (!pipelineRuns && !isEngineRun(parsed.data.job.role, parsed.data.job.task.kind)) continue;
          // PH-4.10x: a runner that requires the binding is never claimed for while this worker cannot sign one: the run stays queued instead of ending on the runner's refusal.
          const bound = (runner.protocol_version ?? 0) >= JOB_BINDING_PROTOCOL;
          if (bound && deps.bindJob === undefined) continue;
          // D#749 V2c-1: the same capability rule again on the parsed job (the query is the first line, this is the second): a browser job goes only to a runner that lists its method's capability.
          if (parsed.data.job.browser_method !== undefined && !(runner.capabilities ?? []).includes(BROWSER_CAPABILITY_FOR_METHOD[parsed.data.job.browser_method])) continue;

          // The repo may have been made public since dispatch, and a visibility that cannot be read is not private (C12 section 5).
          let visibility = seen.get(candidate.dispatch_repo_id);
          if (!visibility) {
            visibility = await deps.visibility.visibility({ accountId, repoId: candidate.dispatch_repo_id }).catch((): "unknown" => "unknown");
            seen.set(candidate.dispatch_repo_id, visibility);
          }
          // D#845 ON-10e1: the survey role on a survey task may name a public repo, for a runner that lists survey_public_v1 (the query above is the first line of that rule, this the second). `unknown` never passes.
          const publicOk = visibility === "public" && publicRepoAllowed(parsed.data.job.role, parsed.data.job.task.kind) && parsed.data.job.repo.private === false && (runner.capabilities ?? []).includes(SURVEY_PUBLIC_CAPABILITY);
          if (visibility !== "private" && !publicOk) {
            const failureReason: FailureReason = visibility === "public" ? "public_repo" : "repo_visibility_unknown";
            await withTenant(runnerPool, accountId, (client) => writeRunStatusOn(client, { accountId, runId: candidate.id, from: "pending", to: "failed", failureReason }));
            continue;
          }

          const claimed = await claimOne(accountId, runnerId, candidate, runner, input.capacity);
          if (claimed === "taken" || claimed === "runner_full" || claimed === "repo_limit") continue;
          if (claimed === "heavy_limit") {
            heavyBlocked = true;
            continue;
          }
          if (claimed === "at_limit") {
            await askAbout();
            return idle(accountId, pipelineRuns ? null : ENGINE_RUN_ROLES);
          }
          // Tells the runner sweeper when this lease ends, so its cron tick does not open the database before then (D#454 H3c's
          // marker; best effort, and an earlier marker is never pushed later). Heartbeats do not mark: a tick that connects
          // re-derives the next due time from the rows.
          void markWorkPending("runner-sweeper", { since: now() + RUNNER_LEASE_SECONDS * 1000 });
          await rederiveDue(accountId);
          await askAbout();
          // PH-4.10x: signed now, for this runner, this account and this lease generation, and good for one lease and a margin; the job's own queue-time signature is unchanged.
          const signedJob = bound && deps.bindJob ? deps.bindJob(parsed.data, { accountId, runnerId, leaseGeneration: claimed.generation, now: new Date(now()) }) : parsed.data;
          return { kind: "claimed", signedJob, runId: candidate.id, leaseGeneration: claimed.generation };
        }
        await askAbout();
        return idle(accountId, pipelineRuns ? null : ENGINE_RUN_ROLES);
      }),

    heartbeatRunnerRun: (input) =>
      guarded(async () => {
        requireLease(input);
        const at = new Date(now());
        const verdict = await withTenant(runnerPool, input.accountId, (client) => leaseVerdict(client, input, at, RUNNER_LEASE_SECONDS, limits(input.accountId).maxRunWallClockMs));
        if (verdict !== "ok") return { verdict, reason: stopReasonFor(verdict) };
        return { verdict, leaseExpiresAt: new Date(at.getTime() + RUNNER_LEASE_SECONDS * 1000) };
      }),

    ingestRunnerEvents: (input) =>
      guarded(async () => {
        requireLease(input);
        if (!Array.isArray(input.events) || input.events.length === 0) throw new RunActionInputError();
        // In the batch the numbers strictly increase (C21 section 2); a batch that does not is refused before anything is read.
        for (let i = 1; i < input.events.length; i++) if (input.events[i]!.seq <= input.events[i - 1]!.seq) return { outcome: "seq_order" };
        const maxWallClockMs = limits(input.accountId).maxRunWallClockMs;
        const result = await withTenant(runnerPool, input.accountId, async (client): Promise<IngestRunnerEventsResult & { followUp?: FollowUpOutcome | null; handedOff?: boolean; queued?: boolean }> => {
          const at = new Date(now());
          // Fence first, without moving the lease: a refused batch must leave it alone. The fence takes the run row's lock and
          // holds it to the end of this transaction, so the last accepted number read below cannot move under it.
          const held = await leaseVerdict(client, input, at, 0, maxWallClockMs);
          if (held !== "ok") {
            // C42-5: the answer is still the stop, but a `usage` event of a run this runner just finished is not lost.
            if (held === "not_running") await recordLateUsage(client, input, at);
            return { outcome: "fenced", verdict: held, reason: stopReasonFor(held) };
          }
          const last = await client.query<{ last: string | null }>("SELECT max(runner_seq) AS last FROM run_events WHERE run_id = $1 AND account_id = $2", [input.runId, input.accountId]);
          if (last.rows[0]?.last != null && input.events[0]!.seq <= Number(last.rows[0].last)) return { outcome: "seq_not_increasing", lastAcceptedSeq: Number(last.rows[0].last) };

          let stored = 0;
          let duplicates = 0;
          let conflicts = 0;
          let ending: Ending | null = null;
          let handedOff = false;
          const newlyStored: LocalOnlyEvent[] = [];
          const cleanStored: LocalOnlyEvent[] = [];
          // C42-1: at most this many raw tool_use / file_changed rows per run. Past it they are acknowledged and not stored; every other type always is.
          let rawRoom: number | null = null;
          for (const event of input.events) {
            if (RAW_CAPPED_TYPES.includes(event.type)) {
              rawRoom ??= await rawToolRoom(client, input.accountId, input.runId);
              if (rawRoom <= 0) {
                stored++;
                continue;
              }
            }
            // C42-1: one raw row per stage per run; a repeat is acknowledged and not stored.
            if (event.type === "stage" && (await rawStageStored(client, input.accountId, input.runId, event.stage))) {
              stored++;
              continue;
            }
            // G2 at ingest: the runner redacts before it sends, and the cloud does it again before anything is stored.
            const clean = redactDeep(event, []);
            // `ON CONFLICT (run_id, runner_seq) DO NOTHING` is the defence against a race; a body that differs from the stored one is counted and dropped.
            const outcome = await insertRunnerEvent(client, {
              accountId: input.accountId,
              runId: input.runId,
              runnerSeq: event.seq,
              bodySha256: createHash("sha256").update(canonicalJson(event), "utf8").digest("hex"),
              // The body hash above covers what the runner sent; the stored copy holds the reduced activity (never the runner's own command line).
              payload: eventForStorage(clean) as unknown as Record<string, unknown>,
            });
            if (outcome === "stored") {
              stored++;
              newlyStored.push(event);
              cleanStored.push(clean);
              if (rawRoom !== null && RAW_CAPPED_TYPES.includes(event.type)) rawRoom--;
            } else {
              duplicates++;
              if (outcome === "conflict") conflicts++;
            }
            if (outcome === "stored" && ending === null) ending = endingOf(event);
            if (outcome === "stored" && event.type === "run_ended" && event.reason === "handed_off") handedOff = true;
          }
          // D#6 R2b-5a: the API-equivalent figure for the usage events stored just now. Information only; it is written to its own table.
          await recordRunnerUsage(client, { accountId: input.accountId, runId: input.runId, runnerId: input.runnerId, stored: newlyStored });
          // C42-1: the same activity and stage rows a sandbox run writes, from what was stored just now (so a resent batch makes none).
          await projectRunnerProgress(client, { accountId: input.accountId, runId: input.runId, stored: cleanStored });
          if (ending === null) {
            await leaseVerdict(client, input, at, RUNNER_LEASE_SECONDS, maxWallClockMs);
            return { outcome: "accepted", stored, duplicates, conflicts, ended: null, leaseExpiresAt: new Date(at.getTime() + RUNNER_LEASE_SECONDS * 1000), ...(handedOff ? { handedOff } : {}) };
          }
          await noteRunnerActivityCap(client, { accountId: input.accountId, runId: input.runId });
          await writeRunStatusOn(client, { accountId: input.accountId, runId: input.runId, from: "running", to: ending.to, failureReason: ending.reason });
          // A usage limit or a shutdown makes the run that follows it, in this same transaction: the child commits with the status move or not at all.
          const followUp = ending.followUp ? await requestFollowUp(client, input.runId) : null;
          const lease = await client.query<{ lease_expires_at: Date }>("SELECT lease_expires_at FROM agent_runs WHERE id = $1 AND account_id = $2", [input.runId, input.accountId]);
          // A run that ended frees the account's capacity; if claimable runs are waiting, a runner can take one now.
          const queued = (await client.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND runtime = 'runner' AND status = 'pending' AND job_signed IS NOT NULL LIMIT 1", [input.accountId])).rows.length > 0;
          return { outcome: "accepted", stored, duplicates, conflicts, ended: ending.reason as RunnerEndReason, leaseExpiresAt: lease.rows[0]!.lease_expires_at, followUp, queued };
        });
        const { followUp, handedOff, queued, ...reply } = result as IngestRunnerEventsResult & { followUp?: FollowUpOutcome | null; handedOff?: boolean; queued?: boolean };
        // After the commit: the run's end freed capacity while runs wait (a no-DB hint; never awaited, never fails the batch).
        if (queued) void markRunnerWork(input.accountId);
        // After the commit, and whatever happens the batch stays accepted: the handoff finishes here or on the next sweep tick.
        if (handedOff && deps.onHandedOff) await deps.onHandedOff({ accountId: input.accountId, runId: input.runId }).catch((error: unknown) => deps.onError?.(input.runId, error));
        if (followUp && deps.followUp) {
          // After the commit. The batch is accepted whatever happens here; a child that could not be dispatched has been failed by the port.
          await settleFollowUp(deps.followUp, input.accountId, input.runId, followUp).catch((error: unknown) => deps.onError?.(input.runId, error));
        }
        return reply;
      }),
  };
}

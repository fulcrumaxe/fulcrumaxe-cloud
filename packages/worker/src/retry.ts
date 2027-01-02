import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { hasBlockingRetryChild } from "@fx/core/src/runActions/retryChild.js";
import { LIVE_REVIEWER_INDEX, originKeySql, retryKind, reviewRetryBlock, reviewRetryAnswer, type RetryKind, type RetryRefusal } from "@fx/core/src/runActions/retryKind.js";
import { BUILD_BRANCH_KIND, itemIdBranch } from "@fx/core/src/work-items/buildIdentity.js";
import { readPublishScanHalt } from "@fx/core/src/repos/planePushRecord.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { IdempotencyKeyTakenError, NoSpecVersionError, RunPrecheckRefusedError, StartBlockedError, WorkItemHaltedError, ExecutionModeChangedError, recordBuildBranch, RUNNER_RUN_BRANCH, isRunnerMode, cancelRun, acceptQueuedRunnerRun, checkRetryAuthor, EXECUTOR_ROLE, startAgentRun, type AuthorCheckProvider, type ExecutionTargetRegistry, type StartAgentRunInput } from "@fx/runner";
import { basePrompt, notedSeatPrompt, restartReviewBase } from "./continuation.js";
import { resolveRunLimits } from "@fx/core/src/run-limits/resolve.js";
import { readChainNote } from "@fx/core/src/work-items/reviewNoteChain.js";
import { createRunLaunch, type RunFollower } from "./starter.js";
import { advanceRunInput, PUBLISH_HALTED, type AdvanceRunRequest } from "./advance.js";
// A relative import: @fx/model-router is not a dependency of this package and this change may not touch the lockfile.
import { escalate, type PreviousRun } from "../../model-router/src/escalate.js";
import { reportError } from "@fx/telemetry";
import type { FixRoundHeadPorts } from "./fixRoundHeads.js";
import { CAPACITY_WAIT, CapacityWaitingError, createCapacityGate, type CapacityPort } from "./capacityGate.js";
import { decisionStartFor, type DecisionStart } from "./decisionStart.js";
import { PREVIEW_SEAT_REFUSALS, type PreviewSeatConfig } from "./preview.js";
import { RunActionInputError, RunActionRefusedError, RunActionUnavailableError, type PerformResult } from "./runActions.js";

/**
 * D#31 API-6b-2: the worker side of `retry_run`. `performRetryRun` turns a claimed action into ONE new run
 * of the same role on the same work item, with the failed run's start prompt, on the customer's money.
 *
 * Order, and why: (1) who it runs as, from `run_action_perform_principal` (session principals only);
 * (2) the failed run, tenant-scoped; (3) every refusal that costs nothing; (4) the author check (R2c), the binding
 * gate (the route's is advisory), BEFORE the seat and the start; (5) the seat; (6) one tier of escalation; (7) the start,
 * keyed `run-action:<id>` so a replay finds the same run. Nothing is spent before step 7.
 */

/**
 * What a retry of a review or a build does with each field of the pipeline's start request. A field added to `AdvanceRunRequest` fails the type check here
 * until someone says what a retry does with it. `restored`: read back and passed to the same input builder. `not_kept`: a figure or file of the first
 * start's prompt that no record holds. `fresh`: made anew for the new run. `checked`: the retry's own check stands in for it.
 */
export const RETRY_OF_START_REQUEST: Record<keyof AdvanceRunRequest, "restored" | "not_kept" | "fresh" | "checked"> = {
  accountId: "restored", workItemId: "restored", role: "restored", prompt: "restored", clone: "restored", pr: "restored", headSha: "restored",
  expectedExecutionMode: "restored", reviewBase: "restored", specVersionId: "restored", parentRunId: "restored", buildBranch: "restored", fixedBranch: "restored",
  contextSections: "not_kept", contextAssembly: "not_kept", contextSpill: "not_kept", memoryTokens: "not_kept", jobMemory: "not_kept", roundRoles: "not_kept",
  step: "fresh", runId: "fresh", decisionSnapshot: "fresh", lastReviewRun: "fresh",
  haltEpoch: "checked", exclusive: "checked",
};

/** Thrown inside the create transaction when the review moved on after the pre-check: rolls back this attempt's run row. */
class RetryMovedError extends Error {
  constructor(readonly reason: RetryRefusal) {
    super(reason);
  }
}

/** Thrown inside the create transaction when a racing performer's child won: rolls back this attempt's run row. */
class RetryBlockedError extends Error {}

/** 0680: at most one live child per parent and role. The loser of a retry race hits it at the insert, before the in-transaction recheck. */
const ONE_LIVE_CHILD_INDEX = "agent_runs_one_live_continuation_per_parent";

/** A retry's seat: everything the run needs but what the performer supplies itself. */
export type RetrySeatConfig = PreviewSeatConfig;
export type RetrySeatResult = { ok: true; seat: RetrySeatConfig } | { ok: false; reason: string };
/**
 * The seat source (Q-6b-3 stand-in). Real piece: H14c-3-2d-2's resolveRunSeat for `{ accountId, role, workItemId }`.
 * Null in the production composition root until that merges: a retry is then refused `retry_unavailable`.
 */
export interface RetrySeatSource {
  retrySeat(input: { accountId: string; role: string; workItemId: string }): Promise<RetrySeatResult>;
}

export interface RetryModuleDeps {
  seats: RetrySeatSource | null;
  /** BuiltWorker.authorCheck: the lookup and the allowlist intake uses. Read at perform time, never cached. */
  authorCheck: AuthorCheckProvider;
  /** D#483 S5-k3b-h: the capacity queue the advance module's gate asks (the same port). With none, a retry starts as it did before the gate. */
  capacity?: CapacityPort | null;
  /** Starts the follower of a retried run, whose log it then reads in slices (the retrying request ends long before the run). Absent (no follower wired): read by the retrying process. */
  follow?: RunFollower | null;
  /** The head of a branch of the item's repository, or null when there is none; a throw means GitHub could not say. Absent: a sandbox build is not retried. */
  branchHead?: FixRoundHeadPorts["privateHead"];
}

export interface RetryFacade {
  /**
   * Performs a CLAIMED `retry_run` action. Takes the action id and nothing else. Outcome
   * `{ run_id, model, escalated_from_model }`; a replay returns the same run and starts nothing. Refusals:
   * principal_not_authorised, kind_mismatch, target_not_found, run_not_retryable (not finished, no work item, or already retried or continued),
   * retry_has_verdict (a review that gave an answer), retry_environment (a reviewer that could not run the tests), retry_branch_exists and retry_branch_unread (a sandbox build whose branch is there, or could not be read),
   * retry_stage, retry_fix_round, retry_delta, retry_build_again (a kind of run a retry cannot remake), retry_moved_on, retry_newer_run, publish_halted, execution_mode_changed, no_repo,
   * retry_unavailable (no seat source), prompt_not_retained, decision_snapshot_unavailable (the decision offer could not be read, so nothing started), untrusted_author, a seat refusal, or the DenyReason of a denied start.
   * An author check that cannot answer THROWS AuthorCheckUnavailableError, so the action stays accepted with backoff.
   */
  performRetryRun(actionId: string): Promise<PerformResult>;
}

/** The author check could not answer (no provider, over the cap, past the deadline, a GitHub error). Retried with backoff. */
export class AuthorCheckUnavailableError extends Error {
  constructor() {
    super("retry: author check unavailable");
    this.name = "AuthorCheckUnavailableError";
  }
}

export const RETRY_TERMINAL_STATUSES = ["succeeded", "failed", "timed_out", "killed_spend", "refused_spend", "cancelled"] as const;
const SEAT_REFUSALS: readonly string[] = PREVIEW_SEAT_REFUSALS;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** The reason R2b's sweeper records when a queued runner run expires unclaimed (`FailureReason` in @fx/runner). */
const QUEUE_TTL_REASON = "queue_ttl";
const refused = (errorCode: string): PerformResult => ({ result: "refused", errorCode });
/** H22's `runStatus` words for the terminal statuses that escalate (a spend kill is deliberately not passed on). */
const ESCALATING: Readonly<Record<string, PreviousRun["runStatus"]>> = { failed: "fail", timed_out: "timed_out" };

interface PrincipalRow {
  allowed: boolean;
  account_id: string;
  kind: string;
  target_id: string;
  principal_kind: string;
  user_id: string | null;
}
interface RunRow {
  id: string;
  status: string;
  role: string;
  work_item_id: string | null;
  /** A bigint column: node-postgres returns it as a string. */
  dispatch_pr_number: string | number | null;
  head_sha: string | null;
  execution_mode: string | null;
  spec_version_id: string | null;
}
/** What step 2 reads in one tenant transaction. */
interface Found {
  run: RunRow | undefined;
  /** The `failureReason` the run's last move to its terminal status recorded, when it recorded one (a closed code). */
  failureReason: string | null;
  /** The retained start prompt; null when no `run.input` row exists or only its hash was kept. */
  prompt: string | null;
  /** What was recorded with that row. */
  meta: unknown;
  /** What a retry of this run can start (see `retryKind`). */
  kind: RetryKind;
}

/** Package-internal: `runnerPool` is the runner login's pool and is captured here, never exposed. */
export function createRetryModule(runnerPool: Pool, registry: ExecutionTargetRegistry, deps: RetryModuleDeps): RetryFacade {
  const key = (actionId: string): string => `run-action:${actionId}`;
  // A person's Retry meets the same capacity gate as every other start: with every hosted slot in use the item waits in the queue instead of starting.
  const gate = deps.capacity ? createCapacityGate(runnerPool, deps.capacity) : null;
  const startRun = deps.follow ? createRunLaunch(deps.follow).start : startAgentRun;
  const begin = (input: StartAgentRunInput) => (gate ? gate.run(input, (i) => startRun(runnerPool, registry, i)) : startRun(runnerPool, registry, input));

  const startedBy = async (accountId: string, userId: string, actionId: string): Promise<{ id: string; status: string } | undefined> =>
    withTenant(runnerPool, accountId, userId, async (client) => {
      const { rows } = await client.query<{ id: string; status: string }>(
        "SELECT r.id, r.status FROM agent_run_idempotency_keys k JOIN agent_runs r ON r.account_id = k.account_id AND r.id = k.run_id WHERE k.account_id = $1 AND k.idempotency_key = $2",
        [accountId, key(actionId)],
      );
      return rows[0];
    });

  /** The first attempt's answer, read back from what it stored with the run (its model facts, or the denial's reason). */
  async function recorded(accountId: string, userId: string, run: { id: string; status: string }): Promise<PerformResult> {
    const read = (sql: string) => withTenant(runnerPool, accountId, userId, async (c) => (await c.query<{ v: unknown }>(sql, [run.id])).rows[0]?.v);
    if (run.status === "refused_spend") {
      const reason = await read("SELECT payload->>'failureReason' AS v FROM run_events WHERE run_id = $1 AND kind = 'run.status_changed' AND payload->>'to' = 'refused_spend' ORDER BY seq LIMIT 1");
      return refused(typeof reason === "string" && CODE_RE.test(reason) ? reason : "refused_spend");
    }
    const meta = (await read("SELECT payload->'meta' AS v FROM run_events WHERE run_id = $1 AND kind = 'run.input' ORDER BY seq LIMIT 1")) as { model?: string; escalated_from_model?: string | null } | null | undefined;
    return { result: "done", outcome: { run_id: run.id, model: meta?.model ?? null, escalated_from_model: meta?.escalated_from_model ?? null } };
  }

  /** A later run of the target exists. If it is THIS action's own (a kick and a sweep at once) answer with it; else another action's run won. */
  async function blockedOrOwn(accountId: string, userId: string, actionId: string): Promise<PerformResult> {
    const own = await startedBy(accountId, userId, actionId);
    return own ? recorded(accountId, userId, own) : refused("run_not_retryable");
  }

  /**
   * R-NO: a start that threw leaves the run THIS attempt created (if it got that far) cancelled and its claim released,
   * so the next attempt starts clean. Only `createdId` is touched: the claim may by now belong to a racing performer's live run.
   */
  async function cleanUp(accountId: string, userId: string, actionId: string, createdId: string | undefined): Promise<void> {
    const run = await startedBy(accountId, userId, actionId);
    if (!run || run.id !== createdId) return;
    if (!(RETRY_TERMINAL_STATUSES as readonly string[]).includes(run.status)) {
      // The status write commits before the target is asked to release, so a throw after it still leaves the run terminal.
      await cancelRun({ pool: runnerPool, principal: { accountId, userId, kind: "session" } }, run.id, registry).catch(() => undefined);
    }
    await withTenant(runnerPool, accountId, userId, (client) => client.query("SELECT agent_run_release_idempotency_key($1::uuid, $2::text)", [accountId, key(actionId)]));
  }

  async function perform(actionId: string): Promise<PerformResult> {
    if (typeof actionId !== "string" || !UUID_RE.test(actionId)) throw new RunActionInputError();
    const principal = (await runnerPool.query<PrincipalRow>("SELECT * FROM run_action_perform_principal($1::uuid)", [actionId])).rows[0];
    if (!principal || !principal.allowed || principal.user_id === null || principal.principal_kind !== "session") return refused("principal_not_authorised");
    if (principal.kind !== "retry_run") return refused("kind_mismatch");
    const { account_id: accountId, user_id: userId, target_id: runId } = principal;

    const found = await withTenant(runnerPool, accountId, userId, async (client): Promise<Found> => {
      const run = (
        await client.query<RunRow>("SELECT id, status, role, work_item_id, dispatch_pr_number, head_sha, execution_mode, spec_version_id FROM agent_runs WHERE id = $1 AND account_id = $2", [runId, accountId])
      ).rows[0];
      const input = (await client.query<{ payload: { prompt?: unknown; meta?: unknown } }>("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'run.input' ORDER BY seq LIMIT 1", [runId])).rows[0];
      const prompt = typeof input?.payload.prompt === "string" ? input.payload.prompt : null;
      const why = (
        await client.query<{ v: string | null }>(
          "SELECT payload->>'failureReason' AS v FROM run_events WHERE run_id = $1 AND kind = 'run.status_changed' AND payload->>'to' = $2 ORDER BY seq DESC LIMIT 1",
          [runId, run?.status ?? ""],
        )
      ).rows[0]?.v;
      const origin = run ? (await client.query<{ key: string | null }>(`SELECT ${originKeySql("$1::uuid")} AS key`, [runId])).rows[0]?.key ?? null : null;
      return { run, prompt, meta: input?.payload.meta, kind: retryKind(run?.role ?? "", origin), failureReason: typeof why === "string" && CODE_RE.test(why) ? why : null };
    });
    const run = found.run;
    if (!run) return refused("target_not_found");
    // A replay (a second kick, a sweep, a crash after the start) is answered from the claim: nothing more is spent.
    const earlier = await startedBy(accountId, userId, actionId);
    if (earlier) return recorded(accountId, userId, earlier);

    if (!(RETRY_TERMINAL_STATUSES as readonly string[]).includes(run.status)) return refused("run_not_retryable");
    // K7: a null link cannot prove the run never carried an outside author's text (the link is SET NULL when the item is deleted).
    if (run.work_item_id === null) return refused("run_not_retryable");
    // The PR number is a bigint (a string from the driver); the run start needs a positive safe integer, so anything else is refused, never NaN.
    // Digits only (no sign, space, exponent or fraction), then a safe-integer check.
    const dispatchPr = run.dispatch_pr_number === null ? undefined : /^[1-9][0-9]*$/.test(String(run.dispatch_pr_number)) ? Number(run.dispatch_pr_number) : Number.NaN;
    if (dispatchPr !== undefined && !Number.isSafeInteger(dispatchPr)) return refused("run_not_retryable");
    // RETRY-ONCE: a live or started same-role child (a retry, a continuation) means Retry belongs on that newer run.
    if (await withTenant(runnerPool, accountId, userId, (client) => hasBlockingRetryChild(client, accountId, run.id))) return blockedOrOwn(accountId, userId, actionId);
    const kind = found.kind;
    const answer = await withTenant(runnerPool, accountId, userId, (client) => reviewRetryAnswer(client, run.id));
    if (answer !== null) return refused(answer);
    if (kind.kind === "none") return refused(kind.reason);
    if (deps.seats === null) return refused("retry_unavailable");
    if (found.prompt === null) return refused("prompt_not_retained");

    // R2c: the binding author check, with the same provider the route's advisory one uses, before the seat and any start.
    const check = deps.authorCheck();
    const verdict = await checkRetryAuthor({ pool: runnerPool, accountId, userId, workItemId: run.work_item_id, lookup: check?.lookup ?? null, allowlist: check?.allowlist ?? [] });
    if (verdict === "untrusted") return refused("untrusted_author");
    if (verdict === "unavailable") throw new AuthorCheckUnavailableError();

    // The pipeline's own kind of start (a review of one head, a build) needs the item's repository to clone; a review also needs its head and round to be current.
    let pipeline: { repoId: string; owner: string; name: string; branch: string | undefined } | null = null;
    if (kind.kind === "review" || kind.kind === "build") {
      const workItemId = run.work_item_id;
      const facts = await withTenant(runnerPool, accountId, userId, async (client) => {
        const repo = (
          await client.query<{ repo_id: string | null; gh_owner: string | null; gh_name: string | null }>(
            "SELECT w.repo_id, r.gh_owner, r.gh_name FROM work_items w LEFT JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id WHERE w.id = $1 AND w.account_id = $2",
            [workItemId, accountId],
          )
        ).rows[0];
        const blocked =
          kind.kind !== "review"
            ? null
            : run.head_sha !== kind.headSha
              ? ("retry_moved_on" as const)
              : ((await reviewRetryBlock(client, { accountId, workItemId, runId: run.id, role: run.role, headSha: kind.headSha, rereview: kind.rereview })) ??
                ((await readPublishScanHalt(client, accountId, workItemId)) !== null ? PUBLISH_HALTED : null));
        const branch =
          kind.kind === "build"
            ? ((await client.query<{ b: string | null }>("SELECT payload->>'branch' AS b FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 LIMIT 1", [accountId, run.id, BUILD_BRANCH_KIND])).rows[0]?.b ?? null)
            : null;
        return { repo, blocked, branch };
      });
      // The other performer of this same action (the kick and the sweep) may have started the run since the pre-check: it is the newer run seen here.
      if (facts.blocked !== null) {
        const own = await startedBy(accountId, userId, actionId);
        return own ? recorded(accountId, userId, own) : refused(facts.blocked);
      }
      if (!facts.repo?.repo_id || !facts.repo.gh_owner || !facts.repo.gh_name) return refused("no_repo");
      // A branch named after the first run ("Build again") cannot be recorded for a second one, so its pull request would not be tied to the retry.
      // The fixed branch of an item with no issue has a run branch's shape and names no run.
      if (facts.branch !== null && facts.branch !== itemIdBranch(run.work_item_id!) && (RUNNER_RUN_BRANCH.test(facts.branch) || facts.branch.includes(run.id))) return refused("retry_build_again");
      // A sandbox build starts from a clean clone of the base, in the sandbox the first try used, and pushes the same branch again. Nothing records what the first try
      // pushed, so a branch that exists may hold its work or somebody else's: the retry would throw the first away or be refused at the push. It is left alone.
      if (kind.kind === "build" && !isRunnerMode(run.execution_mode ?? "sandbox")) {
        if (facts.branch === null) return refused("retry_build_again");
        let head: string | null;
        try {
          if (!deps.branchHead) return refused("retry_branch_unread");
          head = await deps.branchHead({ repo: { id: facts.repo.repo_id, owner: facts.repo.gh_owner, name: facts.repo.gh_name }, branch: facts.branch });
        } catch {
          // fx-swallow-ok: the cause can carry a repository name or a token; only the fixed code survives
          return refused("retry_branch_unread");
        }
        if (head !== null) return refused("retry_branch_exists");
      }
      pipeline = { repoId: facts.repo.repo_id, owner: facts.repo.gh_owner, name: facts.repo.gh_name, branch: facts.branch ?? undefined };
    }

    // D#7 DP4b-3c: a retry is a new run, so it is offered what the dials and the catalogue say now, never the failed run's snapshot, and gets a snapshot of its own in its create
    // transaction with the matching block in its prompt. Only an executor run may decide (the other seats declare nothing, so they get no block and no row). If the offer cannot be
    // read, nothing starts: a run must never begin without a snapshot its prompt agrees with. This costs nothing, so it comes before the seat.
    let dec: DecisionStart | null = null;
    if (run.role === EXECUTOR_ROLE) {
      try {
        dec = await decisionStartFor(runnerPool, accountId, run.work_item_id);
      } catch (err) {
        // The cause goes to the error report only; the refusal carries the fixed code and nothing from the error.
        reportError(err, { stage: "retry.decision_offer" });
        return refused("decision_snapshot_unavailable");
      }
    }

    const seated = await deps.seats.retrySeat({ accountId, role: run.role, workItemId: run.work_item_id });
    if (!seated.ok) return refused(SEAT_REFUSALS.includes(seated.reason) ? seated.reason : "seat_refused");
    const seat = seated.seat;
    // D#6 C12 section 2.9 / A5: a run that sat in a runner's queue until it expired never ran, so the model was never at fault.
    // Its retry keeps the seat's model; every other timeout escalates as before.
    const up = found.failureReason === QUEUE_TTL_REASON ? undefined : escalate({ role: run.role, model: seat.model as PreviousRun["model"], tableVersion: 0, runStatus: ESCALATING[run.status] });
    const model = up?.model ?? seat.model;

    // The id of a run this attempt's own create transaction made (set before it commits; compared with the claim in cleanUp).
    let createdId: string | undefined;
    // A review whose runs noted something gets that note again: without it the new run could answer none of it, and nothing it says could pass.
    const noted = kind.kind === "review" && !isRunnerMode(run.execution_mode ?? "sandbox")
      ? await withTenant(runnerPool, accountId, userId, async (client) => {
          const note = await readChainNote(client, run.id, true);
          const first = note === null ? undefined : await basePrompt(client, accountId, { id: run.id, workItemId: run.work_item_id!, role: run.role });
          if (note === null || first === undefined) return null;
          const minutes = (await resolveRunLimits(client, { accountId, role: run.role })).max_run_minutes;
          return { base: first.id, ...notedSeatPrompt(first.prompt, run.role, minutes, note, undefined) };
        })
      : null;
    const prompt = dec ? dec.prompt(found.prompt) : (noted?.prompt ?? found.prompt);
    // A review or a build starts with the input the pipeline's own start builds (checkout, head, mode, Spec version); any other run as it always did.
    const base: Omit<StartAgentRunInput, "idempotency"> = pipeline
      ? advanceRunInput(seat, { repoId: pipeline.repoId, cloneFrom: { owner: pipeline.owner, name: pipeline.name } }, {
          accountId,
          workItemId: run.work_item_id,
          role: run.role,
          prompt,
          clone: true,
          // The branch a review compares with, as it was recorded with the run being retried.
          ...(kind.kind === "review" ? restartReviewBase(found.meta, found.prompt!) : {}),
          pr: seat.pr ?? dispatchPr,
          ...((seat.headSha ?? run.head_sha) === null ? {} : { headSha: (seat.headSha ?? run.head_sha)! }),
          ...(run.execution_mode === null ? {} : { expectedExecutionMode: run.execution_mode }),
          ...(run.spec_version_id === null ? {} : { specVersionId: run.spec_version_id }),
          parentRunId: run.id,
        })
      : { ...seat, accountId, role: run.role, workItemId: run.work_item_id, parentRunId: run.id, pr: seat.pr ?? dispatchPr, headSha: seat.headSha ?? run.head_sha, prompt };
    const workItemId = run.work_item_id;
    const input: StartAgentRunInput = {
      ...base,
      model,
      startMeta: { model, escalated_from_model: up ? seat.model : null, ...(noted ? { continuation_base_run_id: noted.base, note_shown: noted.shown } : {}) },
      // Under the work item's exposure lock: a racing performer's child, committed since the pre-check, is seen here and this attempt rolls back.
      inCreateTransaction: async (client, id) => {
        if (await hasBlockingRetryChild(client, accountId, run.id, id)) throw new RetryBlockedError();
        // The verdict can land between the press and this start.
        const answered = await reviewRetryAnswer(client, run.id);
        if (answered !== null) throw new RetryMovedError(answered);
        if (kind.kind === "review") {
          const moved = await reviewRetryBlock(client, { accountId, workItemId, runId: run.id, role: run.role, headSha: kind.headSha, rereview: kind.rereview, exceptRunId: id });
          if (moved !== null) throw new RetryMovedError(moved);
        }
        createdId = id;
        if (pipeline?.branch !== undefined) await recordBuildBranch(client, accountId, id, pipeline.branch, pipeline.branch);
        // The snapshot goes in last: a failure here rolls the whole create back (no run, no claim).
        if (dec) await dec.inCreateTransaction()(client, id);
      },
      idempotency: { key: key(actionId), requestHash: createHash("sha256").update(`retry_run:${run.id}`).digest("hex") },
    };
    let started;
    try {
      // A retry on a runner repo is queued for a runner and nothing waits on it here: it is accepted and its id returned.
      started = await acceptQueuedRunnerRun(runnerPool, accountId, await begin(input));
    } catch (err) {
      if (err instanceof RetryBlockedError) return blockedOrOwn(accountId, userId, actionId);
      if (err instanceof RetryMovedError) {
        const own = await startedBy(accountId, userId, actionId);
        return own ? recorded(accountId, userId, own) : refused(err.reason);
      }
      // The repository moved between the sandbox and a runner since the run: its prompt was written for the other side.
      if (err instanceof ExecutionModeChangedError) return refused("execution_mode_changed");
      // Our servers are full: the item is queued and nothing ran. A run a 429 ended is released with its claim, so the next Retry starts clean.
      if (err instanceof CapacityWaitingError) {
        await cleanUp(accountId, userId, actionId, createdId).catch(() => undefined);
        return refused(CAPACITY_WAIT);
      }
      // The item was halted: the trigger refused the insert, so nothing exists. The person resumes with Approve or Build again.
      if (err instanceof WorkItemHaltedError) return refused(err instanceof StartBlockedError ? err.reason : "item_halted");
      // D#6 R4d-5c (C36): the run being retried has no Spec version to inherit (built before the pin). Nothing was written; the way on is Re-spec, then Build again.
      if (err instanceof NoSpecVersionError) return refused("no_spec_version");
      // The guards of the run's own side refused it before a row was written: nothing to clean up, and the reason is the answer.
      if (err instanceof RunPrecheckRefusedError) return refused(err.reason);
      const pg = err as { code?: unknown; constraint?: unknown } | null;
      if (pg?.code === "23505" && pg.constraint === ONE_LIVE_CHILD_INDEX) {
        return blockedOrOwn(accountId, userId, actionId);
      }
      // One live reviewer per role and head: this action's own run from a second performer, or another start of that reviewer. Nothing was written.
      if (pg?.code === "23505" && pg.constraint === LIVE_REVIEWER_INDEX) {
        const winner = await startedBy(accountId, userId, actionId);
        return winner ? recorded(accountId, userId, winner) : refused("already_running");
      }
      // Two performers raced and the other's claim won: it owns the one run.
      if (err instanceof IdempotencyKeyTakenError) {
        const winner = await startedBy(accountId, userId, actionId);
        if (winner) return recorded(accountId, userId, winner);
      }
      await cleanUp(accountId, userId, actionId, createdId).catch(() => undefined);
      throw err;
    }
    if ("reason" in started) return refused(CODE_RE.test(started.reason) ? started.reason : "refused_spend");
    return { result: "done", outcome: { run_id: started.id, model, escalated_from_model: up ? seat.model : null } };
  }

  /** Fixed errors only: a driver message can carry a host, a user or statement values. */
  async function guarded(actionId: string): Promise<PerformResult> {
    try {
      return await perform(actionId);
    } catch (err) {
      const { code, syscall } = (err ?? {}) as { code?: unknown; syscall?: unknown };
      if (err instanceof RunActionInputError || err instanceof AuthorCheckUnavailableError) throw err;
      if (typeof syscall === "string" || (typeof code === "string" && (/^(08|28|53|57P|3D)/.test(code) || /^E[A-Z]+$/.test(code)))) throw new RunActionUnavailableError();
      if (typeof code === "string" && ["42501", "P0002", "22023", "55000", "23514"].includes(code)) throw new RunActionRefusedError(code);
      if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) throw new RunActionUnavailableError();
      throw err;
    }
  }

  return { performRetryRun: guarded };
}

import { sleep } from "workflow";
import type { AdvanceContinueOut, ContinuationSite, AdvanceRunStart, AdvanceStartArgs, AdvanceTriageResult, DecisionStepCode, FixGateStepInput, FixGateStepOut, StartGateStepInput, StartGateStepOut } from "@fx/worker";
import { getWorker } from "../lib/worker";
import { conflictGateBody, conflictStartBody, conflictWaitBody, enqueueBody, rerouteStartBody, runnerConflictBody, runnerOrderRerouteBody, waitBody, type ConflictStartOut, type ConflictWaitOut, type QueueWaitOut } from "../lib/mergeQueueWait";
import { getIssueReader } from "../lib/github/issueRead";
import { openInstallationHttp } from "../lib/github/installationHttp";
import { publishLightSpecBody, startLightSpecBody, type LightPublished } from "../lib/advanceLightSteps";
import { publishRespecBody, startRespecBody, type RespecPublished } from "../lib/advanceRespecSteps";
import { loadBody, runOutcomeBody, startClassifyBody, triageBody, type ClassifyOutcome, type LoadedAdvance, type TriageLoaded } from "../lib/advanceSteps";
import { buildBody, buildFailedBody, buildOutcomeBody, cancelRunBody, cancelStepRunsBody, checkFixBody, continueBody, type CheckFixOut, decisionBody, fixGateBody, followUpsBody, noChangeBody, panelBody, specBody, stageBody, startGateBody, type BuildRunOutcome, type StepOutcome } from "../lib/advanceStageSteps";
import {
  cancelBody,
  eventBody,
  findPrBody,
  fixDescentBody,
  onlyBaseMergedBody,
  mergeGateBody,
  closingCheckBody,
  mergeOrderBody,
  prFoundBody,
  recordMergeOnlyBody,
  recordRoundBody,
  reviewLoadBody,
  reviewPlanBody,
  reviewRerunBody,
  reviewRunsBody,
  verifiedGateBody,
  reviewerOutcomeBody,
  startFixBody,
  startReviewerBody,
  type DescentOut,
  type FixOut,
  type GateOut,
  type MergeOrderOut,
  type MergeOnlyOut,
  type PrLookup,
  type ReviewCtx,
  type ReviewLoaded,
  type PrFound,
  type ReviewPlanOut,
  type ReviewerOutcome,
  type RerunOut,
  type RoundOut,
  type StartedReviewer,
  type VerifiedGateOut,
} from "../lib/advanceReviewSteps";

/**
 * D#483 P1 + P2 + P3: the stage driver for one approved work item, as a durable workflow so it can wait on an agent run
 * for as long as the run takes. The entry is chosen by where the item is when the person approves it (the one table in
 * @fx/core's work-items/advance.ts says which):
 *
 *   Triaged:        load the item and its issue -> a trusted label, or one classify run, decides the category -> the
 *                   pipeline's triage (the discussion, the root item that becomes the issue's one card) -> for a critical
 *                   or feature item, the panel and the Spec. The item ends at Spec ready. (A project is planned, not
 *                   specified: the driver stops there and says so.)
 *   Discussing:     the same panel and Spec, again: the item was left without a Spec by a panel or Spec step that failed.
 *   Spec ready:     the build. The executor runs on the published Spec; the pull request it opens moves the item (the
 *                   webhook); then the review below follows in the same workflow.
 *   PR open (pr_opened, changes_requested, review_passed):
 *                   the review. The required reviewers run on the pull request's EXACT head commit; every verdict of the
 *                   head is gathered, then recorded (passes first, so a needs-fix is never overwritten by a later pass).
 *                   All passed: the merge gate. A needs-fix: an executor fix round that RESUMES the build's sandbox and
 *                   session, then the review again on the new head. A fix that proved no change needed (it ended with nothing pushed) sends the
 *                   reviewers that asked for it back to the SAME head, once per head; a second such fix on it, a reviewer's `fail`, and
 *                   the fix-round limit used each stop the driver with a recorded outcome.
 *
 * Rules this file keeps (each learned live):
 *  - A workflow body cannot import a Node module, so it imports no value from a package. Every prompt and all I/O are
 *    inside the `"use step"` functions below, which call plain bodies in ../lib.
 *  - Waiting on an agent run is a durable sleep plus a status read, never a held connection.
 *  - One step has a function time limit; a panel round plus the PM does not fit in it, so the panel and the Spec are TWO
 *    steps (packages/pipeline/src/advance/specFlow.ts pins the arithmetic), and every run is keyed, so a step the platform
 *    cuts short and replays follows the runs it already started instead of starting new ones.
 *  - Steps are idempotent. Reviewer runs are keyed by (head, role); a fix run by (head, approval); the build by the Spec
 *    version and the approval; the PM run by the approval. A second press of Approve while any run is live is refused
 *    (409) before it gets here, and a replay finds the runs it already started.
 *  - Every refusal is data with a fixed reason code (never a throw, which the service would retry). Every exit logs one
 *    `advance.*` line with ids and fixed codes only, and the decisions the insight view shows are recorded as driver
 *    events (a fixed vocabulary, no text): no issue text, no label text, no login, no model output.
 *  - The Spec the person approved is the Spec used: its version is read when the workflow starts and pinned for the build
 *    and every review step.
 */

/**
 * D#6 C12 A3: every wait below counts only the time a run is NOT queued on a runner. A queued runner run (`pending`, and
 * `runtime = 'runner'`) sits there until a runner on the customer's machine claims it; that is waiting for a person's
 * machine, not for work, so it does not use up the budget meant for the work. The time slept after such a read goes to
 * `pendingWaited` instead of `waited`, and `pendingWaited` has its own ceiling (RUNNER_PENDING_CEILING_MS): reaching it ends
 * the wait exactly like the normal wait timeout does (the loop exits not done, and the existing timeout path runs), so no
 * wait is unbounded. A `pending` run of any other runtime is never credited: it counts against the normal budget.
 */

/** Same value as `RUNNER_PENDING_CEILING_MS` in @fx/pipeline (a test pins it): the runner queue TTL of 72 hours plus a one hour margin. A workflow body imports no value from a package, so it is repeated here. */
const RUNNER_PENDING_CEILING_MS = 73 * 3_600_000;
/** How often, and for how long, the workflow looks at its merge queue entry. After the bound the entry stays in the queue and the tick still merges it. */
const MERGE_QUEUE_WAIT_POLL_MS = 2 * 60_000;
const MERGE_QUEUE_WAIT_MAX_MS = 24 * 60 * 60_000;
/** D#483 S5-j2a1: how often, and for how long, the direct merge gate is asked again while another merge holds the repository. */
const MERGE_REPO_BUSY_POLL_MS = 30_000;
/** The answers that mean "asked too early, ask again": another merge holds the repository, or the item's own merge lock was not got in time. */
const isMergeBusy = (code: string | null | undefined): boolean => code === "merge_repo_busy" || code === "item_busy";
const MERGE_REPO_BUSY_WAIT_MS = 60 * 60_000;
/** The pauses before GitHub is asked again whether a held part's head holds the other parts' work, after it could not be asked. */
const CLOSING_ASK_PAUSES_MS = [60_000, 5 * 60_000];
/** D#519 MQ4-e1-a: how often a conflict round that cannot be followed is looked for again before the item goes to a person. */
const CONFLICT_REENTRIES_MAX = 5;
/** How many times the plane-order path has asked again after a block that time clears (a busy repository, an unreadable resource). */
type OrderAsks = { busy: number; unreadable: number };
/**
 * The merge step re-enters itself after a wait, a conflict round or a re-ask. Its helpers (waitForMergeOrder, conflictRound) take it as an argument instead of calling
 * it by name: the Vercel workflow build's graph extractor follows calls by name, and the cycle of named calls made it recurse until the stack ran out, which dropped
 * the graph of every workflow from the build manifest.
 */
type MergeAfterPass = (args: AdvanceStartArgs, pr: { number: number; headSha: string }, afterConflict?: boolean, reentries?: number, asks?: OrderAsks) => Promise<Result | null>;
/** D#483 S5-j2e: the only gate reasons a round is started for (a workflow body imports no value from a package; the gate's own words). */
const ORDER_REROUTE_REASONS: readonly string[] = ["overlap_unreviewed", "ordered_resource_out_of_order"];

/**
 * D#6 C29: the word a panel or Spec step answers with when it hands control back because its seats or the PM are queued on (or
 * running on) a runner and the step's own time is used up. Same value as `QUEUED_ON_RUNNER` in @fx/pipeline (a test pins it).
 */
const QUEUED_ON_RUNNER = "queued_on_runner";
/**
 * The step time a hand-back means was spent waiting. Same value as `STEP_YIELD_MS` in @fx/pipeline (a test pins it). Each call that
 * answers `waiting` is credited this much on top of the sleep, so `RUNNER_PENDING_CEILING_MS` bounds the real wait and not just the sleeps.
 */
const STEP_YIELD_MS = 180_000;

/**
 * D#599 PL-2 (AC4): the failure reason of a run PL-1's item-scoped cancel ended because its item moved to the other side, and how many times one step
 * restarts after it. Same values as `PLACEMENT_CHANGED` and `PLACEMENT_RESTARTS_MAX` in @fx/worker (a test pins them). The restart is the same keyed start step
 * again: the worker picks the next key (`:p1`...) from the rows, so a replay of this step returns the restarted run and starts nothing.
 */
const PLACEMENT_CHANGED = "placement_changed";
const PLACEMENT_RESTARTS_MAX = 3;

/** How often a waiting workflow reads the classify run's status. */
const POLL_MS = 20_000;
/** Past this, the workflow gives up waiting (the run's own timeout is shorter). */
const CLASSIFY_WAIT_MS = 15 * 60_000;
/**
 * How a poll loop paces itself: the pause for a wait that has lasted `elapsed` is that of the last tier whose start it has passed. Long waits ask less
 * often because the answer is rarely early: each ask is a step (a function call, a database read, workflow events), so a four-hour wait at one ask a
 * minute is 240 steps and at the tiers below about 70. Every loop that uses it adds the pause it actually slept to its budget, so no budget changes
 * length, and nothing else in the workflow depends on how often these asks are made (the waiting facts that the stalled-item check and the parked-stage
 * sweep read are written by the capacity, build-slot and spend waits, which keep their own fixed polls).
 */
function tieredPause(elapsed: number, tiers: ReadonlyArray<readonly [startMs: number, pauseMs: number]>): number {
  let pause = tiers[0]![1];
  for (const [start, ms] of tiers) if (elapsed >= start) pause = ms;
  return pause;
}
/** How often the build waits read the executor run (a run lasts up to four hours): every minute for ten minutes (a start that fails does so early), every two minutes to the first hour, every four after. */
const BUILD_POLL_TIERS: ReadonlyArray<readonly [number, number]> = [[0, 60_000], [10 * 60_000, 120_000], [60 * 60_000, 240_000]];
/** The run's own ceiling is 240 minutes and its watchdog adds five; the workflow gives up a little after that. */
const BUILD_WAIT_MS = 250 * 60_000;
/**
 * D#2 H14c-3-3b-2 (C88 R1, section 3): the run statuses that end an executor run at a limit and may be continued; the most continuations of one work item (a
 * workflow body imports no value from a package, so a test holds this equal to `MAX_CONTINUATIONS_PER_WORK_ITEM`); and how a busy answer is waited out.
 */
const LIMIT_END_STATUSES: readonly string[] = ["timed_out", "killed_spend"];
const MAX_CONTINUATIONS_PER_WORK_ITEM = 10;
const CONTINUE_BUSY_SLEEP_MS = 30_000;
const CONTINUE_BUSY_RETRIES = 3;
/** D#6 R-CHK-3: a hard stop on check fix rounds in one driver run, above any `maxFixRounds()` the plan sets. The worker is what enforces the plan's limit. */
const CHECK_FIX_ROUNDS_CEILING = 20;
/** After a run that succeeded, how long to wait for the pull request to reach the item (the webhook is a moment behind). */
const PR_GRACE_POLL_MS = 20_000;
const PR_GRACE_POLLS = 9;
/** Reviewer runs: how often they are read, and how long a review may take before the driver cancels it and counts it as a fail. */
const REVIEW_POLL_TIERS: ReadonlyArray<readonly [number, number]> = [[0, 30_000], [5 * 60_000, 60_000], [20 * 60_000, 120_000]];
const REVIEW_WAIT_MS = 45 * 60_000;
/** Past `REVIEW_WAIT_MS` a review is waited for only while its run records events, and at most this long past its own run limit (the run's limit ends it first). */
const REVIEW_LIMIT_MARGIN_MS = 10 * 60_000;
const REVIEW_IDLE_DEAD_MS = 15 * 60_000;
/** D#598 P7b: how often a round that met unfinished CI or repo-wide guards asks again, and how long it waits before the driver stops (`ci_wait_timeout`). */
const CI_POLL_MS = 60_000;
/**
 * D#6 PUBLIC-MERGE PR2b: how often a workflow whose gate handed the merge to the customer's runner (`merge_delegated`) looks at the order, and the most looks it makes.
 * The order's own deadline (60 minutes, enforced by the step) ends the wait first; the count only bounds the loop. The polling exists only while an order is open.
 */
const MERGE_ORDER_POLL_MS = 30_000;
const MERGE_ORDER_MAX_POLLS = 130;
/** After the first ten minutes the round asks every two minutes, and after thirty every five: a long wait costs a fraction of the GitHub calls. */
const CI_POLL_TIERS: ReadonlyArray<readonly [number, number]> = [[0, CI_POLL_MS], [10 * 60_000, 120_000], [30 * 60_000, 300_000]];
const CI_WAIT_MS = 120 * 60_000;
/**
 * A bound on review rounds in one workflow, so no path loops. The real bound is the fix-round limit (from the plan data), enforced by
 * the round decision; this one must exceed it (a test pins MAX_REVIEW_ROUNDS >= the fix-round limit + 2): the rounds, one more
 * review of the last fix, and a review of a head that moved under the merge gate.
 */
const MAX_REVIEW_ROUNDS = 6;
/**
 * Turns of the review loop that only followed the branch being brought up to date with its base, which do not count against MAX_REVIEW_ROUNDS: in a round of
 * five items each of the other four moves the base once by merging, and one more is a push to it from outside. Past this they count, so the loop still ends.
 */
const MAX_BASE_UPDATE_TURNS = 5;
/** D#6 R5b-2a: how many times one review waits out a cloud-verified pull request's quiet period (each wait is at most ten minutes) before the driver gives up. */
const MAX_QUIET_CHECKS = 36;
/** The fixed codes "Check the build" records when its lookup could not decide (the activity route turns them into a notice sentence). */
const CHECK_UNAVAILABLE = "check_build_unavailable";
const CHECK_AMBIGUOUS = "check_build_ambiguous";
/**
 * A start that meets a reaper claim on the executor's sandbox (the worker answers `start_sandbox_reaping`, nothing written) waits and
 * starts again: Build again must not fail because a delete was in flight. The waits add up to 705 s, past the claim's own
 * 10-minute expiry, so the last try always sees an expired claim. Eight retries; the build step is keyed, so a replay is safe.
 */
const BUILD_REAPING_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 120_000, 120_000, 120_000, 120_000];
const BUILD_REAPING_REASON = "start_sandbox_reaping";
/**
 * D#483 S5-c1: the start answered that the item cannot take a build slot yet (packages/pipeline buildSlots.ts BUILD_WAIT_REASONS; a test holds the two lists
 * equal, because the workflow bundle imports no server package). Each poll leaves a `build_waiting` fact, and the slot module counts an item as waiting only while its latest one is under three polls old (a test holds the two numbers together).
 */
const BUILD_SLOT_WAIT_REASONS: readonly string[] = ["waiting_for_build_slot_repo", "waiting_for_build_slot_account"];
const BUILD_SLOT_POLL_MS = 60_000;
const BUILD_SLOT_WAIT_MS = 4 * 3_600_000;
/**
 * D#483 S5-k1: the start answered that a spending limit denied the run (packages/pipeline reservationPauses.ts RESERVATION_PAUSE_REASONS; a test holds the two lists equal).
 * The item stays where it is and the workflow asks again every five minutes, up to four hours. Each ask is a new attempt (its own run key), because a denied start leaves a
 * keyed `refused_spend` run that a replay of the same key would find again; five minutes keeps those rows to 48 in the wait.
 */
const RESERVATION_PAUSE_REASONS: readonly string[] = ["account_budget_reached", "compute_cap_reached", "item_cap_reached", "run_limit_below_estimate", "envelope_reached", "model_credits_exhausted"];
/**
 * A reviewer the runner refused for its daily run limit (packages/pipeline reservationPauses.ts RUNNER_DAILY_LIMIT_PAUSE; a test holds the two equal). Not a spend pause:
 * the round records one waiting fact and ends `review_paused:runner_daily_limit` with no re-asking, and the parked-stage sweep starts it again after the next UTC midnight.
 */
const RUNNER_DAILY_LIMIT_PAUSE = "runner_daily_limit";
/**
 * The not-started refusals that clear by themselves (packages/pipeline notStartedRefusals.ts SELF_CLEARING_REVIEW_WAITS and SELF_CLEARING_MAX_PARKS; a test holds the copies equal).
 * A round whose every refused reviewer was refused for the daily limit or one of these parks like the daily limit does: one waiting fact naming the cause, the workflow ends
 * `review_paused:<cause>`, the sweep restarts it. Every other refusal (a person to act, or permanent) stops the round with its own code, and decides a mixed round.
 */
const SELF_CLEARING_REVIEW_WAITS: readonly string[] = ["sandbox_reaping", "repo_visibility_unknown", "execution_mode_changed", "worker_unavailable", "starter_unavailable"];
const parkable = (reason: string | null | undefined): boolean => typeof reason === "string" && (reason === RUNNER_DAILY_LIMIT_PAUSE || SELF_CLEARING_REVIEW_WAITS.includes(reason));
/** The wait a round of refused starts becomes (null: it stops). A cause that never clears is ended by the sweep, which counts the restarts (stageResume.ts). */
function parkFor(reasons: ReadonlyArray<string | null | undefined>): string | null {
  if (reasons.length === 0 || !reasons.every(parkable)) return null;
  return SELF_CLEARING_REVIEW_WAITS.find((c) => reasons.includes(c)) ?? RUNNER_DAILY_LIMIT_PAUSE;
}
const BUILD_SPEND_POLL_MS = 300_000;
const BUILD_SPEND_WAIT_MS = 4 * 3_600_000;
/**
 * D#483 S5-k3b-2b: the start answered that the provider has no room (packages/pipeline reservationPauses.ts CAPACITY_WAIT_REASONS; a test holds the two lists equal).
 * Not a spend pause: the workflow asks again every minute on its own four-hour clock, keeps the attempt (a capacity answer writes no run row), and never adds to the
 * spend clock. The wait fact is written on every ask with a per-minute key, so it stays fresh. After four hours it ends `<stage>_paused:waiting_for_capacity`.
 */
const CAPACITY_WAIT_REASONS: readonly string[] = ["waiting_for_capacity"];
const CAPACITY_POLL_MS = 60_000;
const CAPACITY_WAIT_MS = 4 * 3_600_000;
/** C44-7: the fixed reason when a second fix on one head also changed nothing. */
const NO_CHANGE_REPEATED = "fix_no_change_repeated";
/** `CI_RED_PREFIX` of @fx/core: a reason that names a check still red. */
const CI_RED_PREFIX = "red_";
/** The marks `startFixBody` reads the failed check names behind (lib/advanceReviewSteps.ts). */
const CI_FAILED_MARK = "ci-failed:";
const CI_STILL_RED_MARK = "ci-still-red:";
/** The short-Spec PM run: one run reading a repository, like the classify run. */
const LIGHT_SPEC_WAIT_MS = 20 * 60_000;
/** The Spec step's answer when the PM's deadline fired before its run had done the work (same value as the pipeline's refusal code; a test pins it). */
const PM_TIMED_OUT_EARLY = "pm_timed_out_early";
/** The short Spec's named answer checks that earn a second ask. Same values as `LIGHT_SPEC_RETRY_CODES` in @fx/pipeline (a workflow body imports no value from a package; a test pins the two equal). */
const LIGHT_SPEC_RETRY_CODES: readonly string[] = ["light_answer_missing", "light_answer_too_large", "light_spec_empty", "light_split_flag_missing", "light_private_unclassified", "light_change_marks_missing", "light_no_browser_point"];

export async function advanceLoadStep(accountId: string, workItemId: string): Promise<LoadedAdvance> {
  "use step";
  return loadBody(await getWorker(), getIssueReader(), accountId, workItemId);
}

export async function advanceStartClassifyStep(accountId: string, workItemId: string, haltEpoch: number, actionId: string, loaded: TriageLoaded, attempt?: number): Promise<AdvanceRunStart> {
  "use step";
  return startClassifyBody(await getWorker(), accountId, workItemId, haltEpoch, actionId, loaded, attempt);
}

export async function advanceRunOutcomeStep(accountId: string, runId: string): Promise<ClassifyOutcome> {
  "use step";
  return runOutcomeBody(await getWorker(), accountId, runId);
}

export async function advanceTriageStep(accountId: string, workItemId: string, loaded: TriageLoaded, category: string): Promise<AdvanceTriageResult> {
  "use step";
  return triageBody(await getWorker(), accountId, { workItemId, loaded, category });
}

/** The panel: round 1 and, if a seat asks for it or dissents, the one challenge round. */
export async function advancePanelStep(accountId: string, userId: string, workItemId: string, haltEpoch: number): Promise<StepOutcome> {
  "use step";
  return panelBody(await getWorker(), { accountId, userId, workItemId, haltEpoch });
}

/** The pipeline's Spec step: re-enters the panel (all finished), runs the PM, publishes the Spec. `actionId` names this attempt's PM run. */
export async function advanceSpecStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, actionId: string, spendAttempt?: number): Promise<StepOutcome> {
  "use step";
  return specBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, actionId, spendAttempt);
}

/** Starts the executor and records Spec ready -> In progress once the run exists. `pinned` is the Spec version the person approved. */
export async function advanceBuildStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, actionId: string, pinned: number | null, spendAttempt?: number): Promise<StepOutcome> {
  "use step";
  return buildBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, actionId, pinned, spendAttempt);
}

export async function advanceBuildOutcomeStep(accountId: string, runId: string): Promise<BuildRunOutcome> {
  "use step";
  return buildOutcomeBody(await getWorker(), accountId, runId);
}

export async function advanceNoChangeStep(accountId: string, workItemId: string, runId: string): Promise<"closed" | "needs_person" | "unchanged"> {
  "use step";
  return noChangeBody(await getWorker(), accountId, workItemId, runId);
}

/** D#6 R-CHK-3: the fix round after a build run whose approved check failed. */
export async function advanceCheckFixStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, failedRunId: string): Promise<CheckFixOut> {
  "use step";
  return checkFixBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, failedRunId);
}

/**
 * D#2 H14c-3-3b-2 (C88 R1): an executor run the workflow waited on ended at a limit. Continues it when the customer's run limits allow. The answer is one fixed
 * word (and a run id); the step never throws for a refusal, and a replay answers the child the first pass started.
 */
export async function advanceContinueStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, endedRunId: string, site?: ContinuationSite): Promise<AdvanceContinueOut> {
  "use step";
  return continueBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, endedRunId, site);
}

export async function advanceStageStep(accountId: string, workItemId: string): Promise<string | null> {
  "use step";
  return stageBody(await getWorker(), accountId, workItemId);
}

/** Records a build that ended without a pull request as Needs human. `reason` is a run status or a fixed word. */
export async function advanceBuildFailedStep(accountId: string, workItemId: string, runId: string | null, reason: string, attempt?: string): Promise<StepOutcome> {
  "use step";
  return buildFailedBody(await getWorker(), accountId, workItemId, runId, reason, attempt);
}

/** D#7 DP4b-2: reads a succeeded executor run's decision fields. The answer is one fixed word (`parked`, a halt, or carry on). */
export async function advanceDecisionStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, runId: string): Promise<DecisionStepCode> {
  "use step";
  return decisionBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, runId);
}

/** D#483 S5-b2d-1: records a succeeded executor run's follow-ups after its pull request was found. Returns nothing and never throws; a replay records nothing new. */
export async function advanceFollowUpsStep(accountId: string, runId: string): Promise<void> {
  "use step";
  return followUpsBody(await getWorker().catch(() => null), accountId, runId);
}

/** Halts an item whose refused public change nothing has cleared (the merge gate's own halt, asked for after a scan round that failed). */
export async function advanceHaltUnpublishedStep(accountId: string, userId: string, workItemId: string, haltEpoch: number): Promise<void> {
  "use step";
  await (await getWorker())?.advanceHaltUnpublished({ accountId, userId, workItemId, haltEpoch });
}

/** Stops a live run of the item (the wait for it ran out). The existing cancel path, as the approver. Safe on a finished run. */
export async function advanceCancelStep(accountId: string, userId: string, workItemId: string, runId: string): Promise<void> {
  "use step";
  return cancelRunBody(await getWorker(), { accountId, userId, workItemId, haltEpoch: 0 }, runId);
}

/** Stops the live runs of the panel or Spec step (their wait ran out), queued and unclaimed ones included, and the tail of each follow-up chain. */
export async function advanceCancelStepRunsStep(accountId: string, userId: string, workItemId: string, step: "panel" | "spec", actionId: string): Promise<void> {
  "use step";
  return cancelStepRunsBody(await getWorker(), { accountId, userId, workItemId, haltEpoch: 0 }, step, actionId);
}

/**
 * D#7 start gate (b): the start decision. The advance was filed by a person's click, so the click is the decision (a PERSON start receipt, never an ask);
 * only an item that came in small and that triage found larger is asked, and then the workflow ends waiting for the answer. The answer files the next
 * `advance_work_item` (keyed `startask:<ask id>`), which re-enters at the item's stage (the short Spec, or the panel) and does not come back here for a
 * small start: the pair is already started. Fixed words only.
 */
export async function advanceStartGateStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, input: StartGateStepInput): Promise<StartGateStepOut> {
  "use step";
  return startGateBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, input);
}

/**
 * D#483 S5-b2a part 2: the fix-round gate (a review fix round only). Cautious asks, Balanced writes its receipt and the card says so, an unknown state asks or stops.
 * Fixed words only. Not a start: nothing here reserves or spends.
 */
export async function advanceFixGateStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, input: FixGateStepInput): Promise<FixGateStepOut> {
  "use step";
  return fixGateBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, input);
}

/** One structured line: a fixed event code and ids/codes. Never text from the issue or from a model. */
export async function advanceLogStep(event: string, fields: Record<string, string | number | boolean | null>): Promise<void> {
  "use step";
  console.info(JSON.stringify({ event, ...fields }));
}

type EventFields = Parameters<typeof eventBody>[2];

/** One recorded fact of the item (the fixed vocabulary of @fx/core's driverEvents). A repeat of the same key writes nothing. */
export async function advanceEventStep(accountId: string, userId: string, workItemId: string, event: EventFields): Promise<void> {
  "use step";
  return eventBody(await getWorker(), { accountId, userId, workItemId, haltEpoch: 0 }, event);
}

// ---- the short Spec (small, bug, doc: no panel) ---------------------------------------------------------------------

export async function advanceStartLightSpecStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, input: { category: string; title: string; body: string }, actionId: string, attempt?: number, retry?: string): Promise<AdvanceRunStart> {
  "use step";
  return startLightSpecBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, input, actionId, attempt, retry);
}

/** Publishes the short Spec from the finished PM run. The PM's text stays in the run. */
export async function advanceLightSpecPublishStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, runId: string, actionId: string, retried?: boolean): Promise<LightPublished> {
  "use step";
  return publishLightSpecBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, runId, actionId, retried);
}

// ---- Re-spec (D#6 R4d-5b): the project manager's file list for a Spec that has none, then the next Spec version ----------

export async function advanceStartRespecStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, specVersion: number | null, actionId: string, attempt?: number): Promise<AdvanceRunStart> {
  "use step";
  return startRespecBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, specVersion, actionId, attempt);
}

/** Publishes version N+1 (the same text plus the list) from the finished PM run. The PM's output stays in the run. */
export async function advanceRespecPublishStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, runId: string, actionId: string, specVersion: number): Promise<RespecPublished> {
  "use step";
  return publishRespecBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, runId, actionId, specVersion);
}

// ---- review steps ---------------------------------------------------------------------------------------------------

export async function advanceReviewLoadStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, pinned: number | null): Promise<ReviewLoaded> {
  "use step";
  return reviewLoadBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, pinned);
}

export async function advanceFindPrStep(ctx: Pick<ReviewCtx, "repoId" | "owner" | "name" | "issue" | "branch" | "executionMode" | "prExecutionMode" | "recordedPr" | "acceptanceFiles">): Promise<PrLookup> {
  "use step";
  return findPrBody(openInstallationHttp, ctx);
}

/** "Check the build" found the pull request while the item sits at In progress: records PR opened so the review can record. Answers the stage after. */
export async function advancePrFoundStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, prNumber: number): Promise<string | null> {
  "use step";
  return prFoundBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, prNumber);
}

export async function advanceVerifiedGateStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, pr: { number: number; headSha: string }, seenHead: string | null): Promise<VerifiedGateOut> {
  "use step";
  return verifiedGateBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, pr, seenHead);
}

export async function advanceReviewPlanStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, ctx: Pick<ReviewCtx, "tier" | "debaterEnabled">, pr: { number: number; headSha: string; securityCodes: string[] }, flagged: boolean): Promise<ReviewPlanOut> {
  "use step";
  return reviewPlanBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, ctx, pr, flagged);
}

export async function advanceStartReviewerStep(
  accountId: string,
  userId: string,
  workItemId: string,
  haltEpoch: number,
  ctx: ReviewCtx,
  pr: { number: number; headSha: string; baseRef: string; branch: string; outsideSpec?: Array<{ path: string; reason: string | null }> },
  role: string,
  prior: Array<{ role: string; runId: string }>,
  rereview = 0,
  attempt = 0,
  retryReason?: string,
  roundRoles?: string[],
): Promise<StartedReviewer> {
  "use step";
  return startReviewerBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, ctx, pr, role, prior, rereview, attempt, undefined, retryReason, roundRoles);
}

/** D#483 S5-k1d: the reviewer runs of this head and re-review round that really started, so a restarted review asks only for the roles that have none. */
export async function advanceReviewRunsStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, headSha: string, rereview: number): Promise<Array<{ role: string; runId: string }>> {
  "use step";
  return reviewRunsBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, headSha, rereview);
}

/** Whether a reviewer whose run ended without a verdict is started again, and under which attempt (bounded by the fix-round limit; see reviewRerunBody). */
export async function advanceReviewRerunStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, headSha: string, rereview: number, role: string, ends: number, endCode?: string | null): Promise<RerunOut> {
  "use step";
  return reviewRerunBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, headSha, rereview, role, ends, endCode);
}

export async function advanceReviewerOutcomeStep(accountId: string, runId: string): Promise<ReviewerOutcome> {
  "use step";
  return reviewerOutcomeBody(await getWorker(), accountId, runId);
}

export async function advanceRecordRoundStep(
  accountId: string,
  userId: string,
  workItemId: string,
  haltEpoch: number,
  input: { headSha: string; prNumber: number; requiredRoles: string[]; verdicts: Array<{ role: string; runId: string; verdict: string; environmentFailure?: boolean; unverifiable?: boolean; noVerdict?: boolean; endCode?: string }> },
): Promise<RoundOut> {
  "use step";
  return recordRoundBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, input);
}

/** D#598 P7c: is this head only a merge of the base branch? If so (and its CI has finished) it is recorded as re-checked and the reviewers do not run. */
export async function advanceRecordMergeOnlyStep(
  accountId: string,
  userId: string,
  workItemId: string,
  haltEpoch: number,
  input: { headSha: string; prNumber: number; baseRef: string; requiredRoles: string[] },
): Promise<MergeOnlyOut> {
  "use step";
  return recordMergeOnlyBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, input);
}

export async function advanceStartFixStep(
  accountId: string,
  userId: string,
  workItemId: string,
  haltEpoch: number,
  ctx: ReviewCtx,
  pr: { number: number; headSha: string; branch: string },
  actionId: string,
  round: number,
  failing: Array<{ role: string; runId: string }>,
  retry = 0,
  spendAttempt = 0,
  person = false,
  scan = false,
): Promise<FixOut> {
  "use step";
  return startFixBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, ctx, pr, actionId, round, failing, retry, spendAttempt, person, scan);
}

export async function advanceFixDescentStep(ctx: Pick<ReviewCtx, "repoId" | "owner" | "name" | "executionMode" | "prExecutionMode">, base: string, head: string): Promise<DescentOut> {
  "use step";
  return fixDescentBody(openInstallationHttp, ctx, base, head);
}

export async function advanceOnlyBaseMergedStep(ctx: Pick<ReviewCtx, "repoId" | "owner" | "name" | "executionMode">, baseRef: string, from: string, head: string): Promise<boolean> {
  "use step";
  return onlyBaseMergedBody(openInstallationHttp, ctx, baseRef, from, head);
}

export async function advanceMergeOrderStep(accountId: string, userId: string, workItemId: string, haltEpoch: number): Promise<MergeOrderOut> {
  "use step";
  return mergeOrderBody(await getWorker(), { accountId, userId, workItemId, haltEpoch });
}

export async function advanceMergeGateStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, prNumber: number): Promise<GateOut> {
  "use step";
  return mergeGateBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, prNumber);
}

export async function advanceClosingCheckStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, input: { headSha: string; prNumber: number; branch: string }): Promise<"none" | "updated" | "review" | "look" | "held" | "unsynced" | "unanswered"> {
  "use step";
  return closingCheckBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, input);
}

/** D#519 MQ3-b-2b: puts a hosted, unpaired item's approved pull request in its repo's merge queue (`queued: false`: the direct gate applies). */
export async function advanceMergeQueueEnqueueStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, input: { prNumber: number; headSha: string }): Promise<{ queued: boolean }> {
  "use step";
  return enqueueBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, input);
}

/** D#519 MQ3-b-2b: one look at the item's queue entry (it also moves a running delta review on). */
export async function advanceMergeQueueWaitStep(accountId: string, userId: string, workItemId: string, haltEpoch: number): Promise<QueueWaitOut> {
  "use step";
  return waitBody(await getWorker(), { accountId, userId, workItemId, haltEpoch });
}

/** D#519 MQ4-e1-a: starts the merge-conflict fix round of an item with no queue entry, after the direct gate answered `merge_conflict`. */
export async function advanceConflictStartStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, expectedHead: string, reviewedHead: string): Promise<ConflictStartOut> {
  "use step";
  return conflictStartBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, expectedHead, reviewedHead);
}

/** D#483 S5-j2e: starts the round for an item with no queue entry after the direct gate answered `overlap_unreviewed` (the conflict round: the agent merges the default branch) or `ordered_resource_out_of_order` (the renumber round). */
export async function advanceRerouteStartStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, kind: "overlap" | "renumber", expectedHead: string): Promise<ConflictStartOut> {
  "use step";
  return rerouteStartBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, kind, expectedHead);
}

/** D#519 MQ4-e2-b: starts the round of a `runner_local` item whose merge order the runner ended with a conflict verdict (or stops it, for a foreign one). */
export async function advanceRunnerConflictStep(accountId: string, userId: string, workItemId: string, haltEpoch: number): Promise<ConflictStartOut> {
  "use step";
  return runnerConflictBody(await getWorker(), { accountId, userId, workItemId, haltEpoch });
}

/** D#483 S5-j2e-RUNNER: starts the round of a `runner_local` item whose plane-merge order the gate blocked for an overlap, from the facts its runner sent. */
export async function advanceRunnerOrderRerouteStep(accountId: string, userId: string, workItemId: string, haltEpoch: number): Promise<ConflictStartOut> {
  "use step";
  return runnerOrderRerouteBody(await getWorker(), { accountId, userId, workItemId, haltEpoch });
}

/** D#519 MQ4-e1-a: the gate asked again for the merge commit a conflict round produced (it must show the CI signals the round's first pre-round head showed). */
export async function advanceConflictGateStep(accountId: string, userId: string, workItemId: string, haltEpoch: number, prNumber: number): Promise<GateOut> {
  "use step";
  return conflictGateBody(await getWorker(), { accountId, userId, workItemId, haltEpoch }, prNumber);
}

/** D#519 MQ4-e1-a: one look at that round (it also moves the round's end and its delta review on). */
export async function advanceConflictWaitStep(accountId: string, userId: string, workItemId: string, haltEpoch: number): Promise<ConflictWaitOut> {
  "use step";
  return conflictWaitBody(await getWorker(), { accountId, userId, workItemId, haltEpoch });
}

type Result = { status: string; detail?: string };

/**
 * Null: go on. Otherwise the workflow's end: waiting for an answer, a hold, or a refusal (nothing was started, nothing was spent). The gate is asked on EVERY
 * entry. Whether the run is a person's click is the explicit fact `personFiled` (set only by the start a person's own session made), never the attempt number: a
 * restart by the parked-stage sweep or the slot wake asks as `unattended`, so it goes on only for a pair already started (or an item not gated), and otherwise the
 * dial decides, a hold stays, and no person receipt is recorded.
 */
async function startGatePhase(args: AdvanceStartArgs, itemId: string, input: Omit<StartGateStepInput, "origin">): Promise<Result | null> {
  const gateInput: StartGateStepInput = { ...input, origin: args.personFiled === true ? "person_click" : "unattended", ...(args.dialFiled === true && input.mode === "triage_end" ? { fromItemId: args.workItemId } : {}) };
  const out = await advanceStartGateStep(args.accountId, args.userId, itemId, args.haltEpoch, gateInput);
  // Going on leaves the receipt as its record and no log line; a stop says why.
  if (out.proceed) return null;
  await advanceLogStep("advance.start_gate_stopped", { work_item_id: itemId, at: gateInput.mode, reason: out.reason, blocked_by: out.blockedBy });
  if (out.reason === "asked") return { status: "waiting", detail: "start_ask_open" };
  if (out.reason === "held") return { status: "stopped", detail: "start_held" };
  return { status: "stopped", detail: `start_blocked:${out.blockedBy ?? "none"}` };
}

/**
 * D#483 S5-b2a part 2: null to go on with the review fix round (or, given `checkFailedRunId`, the check fix round of that failed run), else the workflow's end. An ask ends it waiting (the answer files one advance that comes back here
 * and finds the receipt); everything else that is not a go is a recorded stop. Never called for a person's Request changes round or for a continuation.
 */
async function fixGatePhase(args: AdvanceStartArgs, checkFailedRunId?: string): Promise<Result | null> {
  const out = await advanceFixGateStep(args.accountId, args.userId, args.workItemId, args.haltEpoch, { personFiled: args.personFiled === true, ...(checkFailedRunId === undefined ? {} : { checkFailedRunId }) });
  if (out.proceed) return null;
  await advanceLogStep("advance.fix_gate_stopped", { work_item_id: args.workItemId, reason: out.reason, blocked_by: out.blockedBy });
  if (out.reason === "asked") return { status: "waiting", detail: "fix_launch_ask_open" };
  if (out.blockedBy === "halted") return haltedEnd(args, "fix_gate");
  await stopped(args, "fix_gate", out.blockedBy ?? "fix_launch_blocked");
  return { status: "stopped", detail: `fix_launch_blocked:${out.blockedBy ?? "none"}` };
}

/** D#483 S5-k1c: the stages before the build that wait on a limit (packages/pipeline waitingStages.ts; a test holds the names). */
type EarlyWaitStage = "classify" | "spec" | "respec" | "panel";
/** D#483 S5-k1d: and the two after it, which wait on one head of the open pull request. */
type WaitStage = EarlyWaitStage | "review" | "fix_round";

/** The wait reason when an answer is a spending-limit denial (a named pause) or a wait for capacity, else null: a start, a halt and every other refusal end the wait. */
const pauseOf = (reason: string | null | undefined): string | null => (typeof reason === "string" && (RESERVATION_PAUSE_REASONS.includes(reason) || CAPACITY_WAIT_REASONS.includes(reason)) ? reason : null);
const isCapacityWait = (reason: string | null | undefined): boolean => typeof reason === "string" && CAPACITY_WAIT_REASONS.includes(reason);

/** The two clocks of a start's wait. A capacity wait adds only to `capacity` and a spend pause only to `spend`, so neither runs the other's four hours down. */
interface WaitClocks {
  spend: number;
  capacity: number;
}
const newClocks = (): WaitClocks => ({ spend: 0, capacity: 0 });
const waitedOn = (clocks: WaitClocks, pause: string): number => (isCapacityWait(pause) ? clocks.capacity : clocks.spend);
const outOfTime = (clocks: WaitClocks, pause: string): boolean => waitedOn(clocks, pause) >= (isCapacityWait(pause) ? CAPACITY_WAIT_MS : BUILD_SPEND_WAIT_MS);
/** The dedupe tail of a wait fact: a capacity ask keeps its attempt, so the minute it was asked in keeps the fact fresh; a spend ask is told apart by its attempt. */
const waitTail = (clocks: WaitClocks, pause: string): string => (isCapacityWait(pause) ? `:c${clocks.capacity / CAPACITY_POLL_MS}` : "");
/** Sleeps the wait's own poll and adds it to the wait's own clock. Answers whether the next ask is a new attempt (a spend ask is; a capacity ask is not). */
async function sleepOn(clocks: WaitClocks, pause: string): Promise<boolean> {
  if (isCapacityWait(pause)) {
    await sleep(CAPACITY_POLL_MS);
    clocks.capacity += CAPACITY_POLL_MS;
    return false;
  }
  await sleep(BUILD_SPEND_POLL_MS);
  clocks.spend += BUILD_SPEND_POLL_MS;
  return true;
}

/** The attempt number a restart by the parked-stage sweep begins at (0 on every start a person's approval makes). */
const firstAttemptOf = (args: AdvanceStartArgs): number => (Number.isSafeInteger(args.startAttempt) && args.startAttempt! > 0 ? args.startAttempt! : 0);

/**
 * D#483 S5-k1c: one start before the build, asked until a spending limit allows it. The first ask is attempt `first`; while a limit denies it the item stays
 * where it is, each denied ask leaves the stage's waiting fact, and the next ask (five minutes later, up to four hours) is a new attempt with its own run key.
 * Any answer that is not a limit pause (a start, a halt, `account_not_active`, any other refusal) ends the wait and is returned as it came. After the four hours a
 * pause is still the answer: the caller ends `<stage>_paused:<pause>`, which is no failure, and the sweep starts the stage again when the limit allows it.
 */
async function askUntilAllowed<T>(args: AdvanceStartArgs, stage: EarlyWaitStage, itemId: string, first: number, ask: (attempt: number) => Promise<T>, reasonOf: (answer: T) => string | null | undefined): Promise<{ answer: T; attempt: number; pause: string | null }> {
  let attempt = first;
  const clocks = newClocks();
  let answer = await ask(attempt);
  for (;;) {
    const reason = reasonOf(answer);
    const pause = pauseOf(reason);
    if (pause === null) {
      // A restart by the sweep that ends in a refusal which is not a limit (and not a halt) leaves a stop after the waiting fact: the sweep reads it and does not
      // start the stage again every pass. A start a person's approval made ends as it always did, with no extra fact.
      if (first > 0 && typeof reason === "string" && !isHaltReason(reason)) await advanceEventStep(args.accountId, args.userId, itemId, { kind: "stopped", dedupeKey: `refused:${stage}:${args.actionId}:${attempt}`, code: `${stage}_refused` });
      return { answer, attempt, pause: null };
    }
    await advanceEventStep(args.accountId, args.userId, itemId, { kind: "stage_waiting", stage, code: pause, attempt, dedupeKey: `wait:${stage}:${args.actionId}:${attempt}${waitTail(clocks, pause)}` });
    if (outOfTime(clocks, pause)) return { answer, attempt, pause };
    if (waitedOn(clocks, pause) === 0) await advanceLogStep("advance.stage_waiting", { work_item_id: itemId, at: `${stage}_start`, reason: pause });
    if (await sleepOn(clocks, pause)) attempt += 1;
    answer = await ask(attempt);
  }
}

/** The workflow's end when the four hours are up and a limit still denies the start: not a failure, nothing stamped, the item where it was. */
async function pausedEnd(itemId: string, stage: WaitStage, pause: string, attempt: number): Promise<Result> {
  await advanceLogStep("advance.paused", { work_item_id: itemId, at: `${stage}_start`, reason: pause, attempt });
  return { status: "paused", detail: `${stage}_paused:${pause}` };
}

export async function workItemAdvanceWorkflow(started: AdvanceStartArgs): Promise<Result> {
  "use workflow";
  // A workflow started before the halt marker existed replays without a haltEpoch: read as 0, the epoch of an item never halted.
  const args: AdvanceStartArgs = { ...started, haltEpoch: (started as { haltEpoch?: number }).haltEpoch ?? 0 };
  // The item the job is working on now: the triage may make another card of it, and that one carries the rest.
  const at = { itemId: args.workItemId };
  try {
    return await advanceItem(args, at);
  } catch (error) {
    // A step that still failed after its retries, or a fault of this body. A wait or a suspension never arrives here: those promises do not settle. Nothing is restarted.
    await jobFailed(args, at.itemId, error);
    throw error;
  }
}

/** The class name of a thrown value, the only part of an error that is logged: its text can carry anything from outside. */
const errorName = (error: unknown): string => (error instanceof Error ? error.name.slice(0, 60) : "unknown");

/** Records that the job for the item failed, so the stalled list shows it. A failure of this write is logged beside the first error and never takes its place. */
async function jobFailed(args: AdvanceStartArgs, itemId: string, error: unknown): Promise<void> {
  let recordError: string | null = null;
  try {
    // A failed re-spec has a code of its own, so that no build is offered for it (@fx/core jobFailed.ts has both words; a test holds them).
    await advanceEventStep(args.accountId, args.userId, itemId, { kind: "stopped", dedupeKey: `jobfail:${args.actionId}:${Date.now()}`, code: args.respec === true ? "job_failed_respec" : "job_failed" });
  } catch (err) {
    recordError = errorName(err);
  }
  await advanceLogStep("advance.job_failed", { work_item_id: itemId, error: errorName(error), recorded: recordError === null, record_error: recordError }).catch(() => undefined);
}

async function advanceItem(args: AdvanceStartArgs, at: { itemId: string }): Promise<Result> {
  const { accountId, workItemId, actionId } = args;

  // Re-spec (`respec_work_item`): not an advance. It needs no issue read and stops once the next Spec version is published.
  if (args.respec === true) return respecPhase(args);
  // D#7 DP11c: `resume_decision` has already started the resumed executor run. Follow it as a build is followed (outcome, decisions, pull request, review).
  if (args.resumeRunId !== undefined) return buildPhase(args, args.specVersion ?? null);

  const loaded = await advanceLoadStep(accountId, workItemId);
  if (!loaded.ok) {
    await advanceLogStep("advance.failed", { work_item_id: workItemId, at: "load", reason: loaded.reason });
    return { status: "failed", detail: loaded.reason };
  }
  // The Spec the person approved: the version read when the approval was performed (carried in the arguments), else the one
  // this load read. A newer version appearing since refuses the build and the review.
  const pinned = (read: number | null): number | null => (args.specVersion !== undefined ? args.specVersion : read);
  if (loaded.mode === "build") {
    // D#483 S5-b2b / A-S5-8: the person's approval of a Spec that plans several pull requests made the children; the item itself is never built. It stays at Spec ready, the
    // children are launched by their own gate, and nothing here is a failure or a refusal (the build start's `parent_splits` is only the backstop).
    if (loaded.splits === true) {
      await advanceLogStep("advance.children_launched", { work_item_id: workItemId, at: "build", version: loaded.specVersion });
      return { status: "children_launched" };
    }
    // D#483 S5-b2b: a re-spec to a single pull request on a parent that already has children is not started as a build. The build start refuses it with a fixed stop
    // (`parent_has_children`, a card sentence); the start gate is skipped because it would only ask or reserve for a build that cannot happen.
    if (loaded.hasChildren === true) return buildPhase(args, pinned(loaded.specVersion));
    // D#587: a restart nobody clicked (the sweep) on a repository whose `approve_spec_build` dial is `act`: the dial already answered "build this Spec", so the start gate is not asked again.
    const gate = args.specBuildByDial === true ? null : await startGatePhase(args, workItemId, { mode: "build", category: null, cameInAs: null });
    return gate ?? buildPhase(args, pinned(loaded.specVersion));
  }
  // Build again, for an item at Needs a person: a fresh build, unless a pull request is still open for the issue's branch.
  if (loaded.mode === "rebuild") return rebuildPhase(args, pinned(loaded.specVersion), { repoId: loaded.repoId, owner: loaded.owner, name: loaded.name, issue: loaded.number, branch: loaded.branch, executionMode: loaded.executionMode, recordedPr: loaded.recordedPr, prExecutionMode: loaded.prExecutionMode, acceptanceFiles: null }, loaded.reviewHold === true);
  if (loaded.mode === "review") return reviewPhase(args, pinned(loaded.specVersion));
  // An item left at In progress with nothing running: look for its pull request (found: the review; none: Needs human).
  // D#483 S5-b2a part 3: the newest build run failed its check and the fix round was asked about (or decided): follow that run's check fix round, behind the same gate. A person's answer
  // (or an unattended restart) lands here; with no question on record for the run, "Check the build" is what it always was.
  if (loaded.mode === "check_build" && loaded.checkFailedRunId !== null) return buildPhase({ ...args, resumeRunId: loaded.checkFailedRunId }, pinned(loaded.specVersion));
  if (loaded.mode === "check_build") return checkBuildPhase(args, pinned(loaded.specVersion), loaded.executorRunId);
  // The pipeline's own root item, left at Discussing without a Spec: the panel and the Spec once more.
  if (loaded.mode === "spec") {
    // A click on an item whose reclassify ask is still open (or was held) answers it or decides again; an item with no such pair goes straight on.
    const gate = await startGatePhase(args, workItemId, { mode: "spec", category: null, cameInAs: null });
    return gate ?? specPhase(args, workItemId, firstAttemptOf(args));
  }
  // A small, bug or doc item the pipeline triaged earlier and has no Spec: the short Spec again, from the issue as it reads now.
  if (loaded.mode === "light") {
    // A follow-up child's launch was the start decision (the dial's receipt or a person's click), so the start gate does not ask a second time.
    const gate = loaded.followUp === true ? null : await startGatePhase(args, workItemId, { mode: "light", category: loaded.category, cameInAs: null });
    return gate ?? lightPhase(args, workItemId, { category: loaded.category, title: loaded.title, body: loaded.body }, firstAttemptOf(args));
  }

  let category: string;
  if (loaded.decided !== null) {
    // A label a trusted actor applied decided it: no run, no spend. The log line is the record.
    category = loaded.decided;
    await advanceLogStep("advance.label_decided", { work_item_id: workItemId, category });
  } else {
    const asked = await askUntilAllowed(args, "classify", workItemId, firstAttemptOf(args), (n) => advanceStartClassifyStep(accountId, workItemId, args.haltEpoch, actionId, loaded, n > 0 ? n : undefined), (r) => (r.ok ? null : r.reason));
    const started = asked.answer;
    if (!started.ok) {
      if (asked.pause !== null) return pausedEnd(workItemId, "classify", asked.pause, asked.attempt);
      if (isHaltReason(started.reason)) return haltedEnd(args, "classify_start");
      await advanceLogStep("advance.failed", { work_item_id: workItemId, at: "classify_start", reason: started.reason });
      return { status: "failed", detail: `classify_refused:${started.reason}` };
    }
    const followed = await followSeat(args, workItemId, "classify", started.runId, (id) => advanceRunOutcomeStep(accountId, id), CLASSIFY_WAIT_MS);
    if ("end" in followed) return followed.end;
    const outcome = followed.outcome;
    if (!outcome.done) {
      // The run is stopped, not left to a runner that keeps answering its heartbeat: only a cancelled run is fenced (409) at the next one, so the runner ends its work.
      await advanceCancelStep(accountId, args.userId, workItemId, outcome.tailRunId ?? started.runId);
      await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: outcome.tailRunId ?? started.runId, at: "classify_wait", reason: "wait_timeout" });
      return { status: "failed", detail: "classify_wait_timeout" };
    }
    const word = outcome.category;
    await advanceLogStep("advance.classified", { work_item_id: workItemId, run_id: started.runId, run_status: outcome.status, has_category: word !== null, hints: loaded.hints.length });
    if (outcome.status !== "succeeded" || word === null) {
      await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: started.runId, at: "classify", reason: outcome.status !== "succeeded" ? `run_${outcome.status}` : "no_category" });
      return { status: "failed", detail: outcome.status !== "succeeded" ? `classify_${outcome.status}` : "classify_no_category" };
    }
    category = word;
  }

  // The category the item came in as: one trusted label that named a small kind (bug, documentation, docs, small), and no trusted label asking for urgency. A label that
  // DECIDED the category leaves no hint, and nothing was reclassified. The names repeat packages/pipeline's DECISIVE_LABELS and ESCALATING_LABELS (a workflow imports no value).
  const labelKinds = new Set(loaded.hints.map((h) => h.toLowerCase()).map((h) => (h === "bug" ? "bug" : h === "documentation" || h === "docs" || h === "doc" ? "doc" : h === "small" ? "small" : "")).filter((k) => k !== ""));
  const urgent = loaded.hints.some((h) => ["critical", "urgent", "blocker", "security"].includes(h.toLowerCase()));
  const cameInAs: string | null = labelKinds.size === 1 && !urgent ? [...labelKinds][0]! : null;

  const triaged = await advanceTriageStep(accountId, workItemId, loaded, category);
  if (triaged.workItemId) at.itemId = triaged.workItemId;
  await advanceLogStep(triaged.status === "triaged" ? "advance.triaged" : "advance.stopped", {
    work_item_id: workItemId,
    at: "triage",
    status: triaged.status,
    reason: triaged.reason ?? null,
    root_id: triaged.workItemId ?? null,
    stage: triaged.stage ?? null,
  });
  if (triaged.status === "triaged" && triaged.stage === "discussing" && triaged.workItemId) {
    // A project is planned, not specified: the panel runs for critical and feature work only. This is a stop, not a failure.
    if (triaged.category === "project") {
      await advanceLogStep("advance.stopped", { work_item_id: triaged.workItemId, at: "spec", reason: "project_not_specified" });
      await advanceEventStep(accountId, args.userId, triaged.workItemId, { kind: "stopped", dedupeKey: `project:${actionId}`, code: "project_not_specified" });
      return { status: "stopped", detail: "project_not_specified" };
    }
    // An item that came in small, bug or doc (a trusted label said so) and that triage found larger is asked before the panel runs, click or not.
    if ((cameInAs !== null || args.dialFiled === true) && (triaged.category === "feature" || triaged.category === "critical")) {
      const gate = await startGatePhase(args, triaged.workItemId, { mode: "triage_end", category: triaged.category, cameInAs });
      if (gate !== null) return gate;
    }
    return specPhase(args, triaged.workItemId, 0);
  }
  // Small, bug and doc run no panel: the project manager writes a short Spec straight from the issue, then the build.
  if (triaged.status === "triaged" && triaged.stage === "triaged" && triaged.workItemId && (triaged.category === "small" || triaged.category === "bug" || triaged.category === "doc")) {
    const gate = await startGatePhase(args, triaged.workItemId, { mode: "triage_end", category: triaged.category, cameInAs });
    if (gate !== null) return gate;
    return lightPhase(args, triaged.workItemId, { category: triaged.category, title: loaded.title, body: loaded.body }, 0);
  }
  // A question stays at Triaged, answered in its thread.
  return { status: triaged.status, detail: triaged.reason };
}

/** The panel, then the Spec, for the pipeline's root item. Ends at Spec ready, or with the pipeline's own outcome. */
async function specPhase(args: AdvanceStartArgs, rootId: string, firstAttempt: number): Promise<Result> {
  const { accountId, userId, actionId } = args;

  // D#6 C29: on a runner repository a step hands control back (`waiting`) instead of overrunning its time limit. No run was
  // stopped: sleep, then call the same step again (every run is keyed, so it follows the ones already started). The time spent
  // counts toward the pending ceiling and never toward a work budget; the seats' and the PM's own budgets are measured from their
  // runs' records, so a re-entry does not reset them.
  let pendingWaited = 0;
  const reenter = async (call: () => Promise<StepOutcome>): Promise<StepOutcome> => {
    let out = await call();
    while (out.status === "waiting" && out.reason === QUEUED_ON_RUNNER && pendingWaited < RUNNER_PENDING_CEILING_MS) {
      await sleep(POLL_MS);
      pendingWaited += POLL_MS + STEP_YIELD_MS;
      out = await call();
    }
    return out;
  };

  // D#483 S5-k1e: a seat's start can be denied by a spending limit; the step then answers the pause as its refusal (the seats that posted stay posted) and is asked again,
  // which starts only the seats that were denied. After four hours the workflow ends `panel_paused:<pause>` and the sweep takes over.
  const panelAsk = await askUntilAllowed(args, "panel", rootId, firstAttemptOf(args), () => reenter(() => advancePanelStep(accountId, userId, rootId, args.haltEpoch)), (r) => (r.status === "refused" ? r.reason : null));
  const panel = panelAsk.answer;
  if (panelAsk.pause !== null) return pausedEnd(rootId, "panel", panelAsk.pause, panelAsk.attempt);
  // D#483 S5-k1e: the panel waited on a limit (this run's own waits, or a restart by the sweep) and no limit holds it now, whatever comes of the Spec. The fact is also written
  // when a sweep restart passes through the panel without it having waited (a spec or classify restart) and when the panel answered failed or halted; that is harmless, since
  // any later pause writes a newer waiting fact. Without a fact after the
  // last wait the sweep would restart a whole panel on every pass whenever the Spec step then ends without a stop (needs_owner_action, spec_too_large). The code is
  // packages/pipeline PANEL_WHOLE_CODE (a test holds the two equal); the panel entry lists `stopped` among its progress kinds.
  if (firstAttemptOf(args) > 0 || panelAsk.attempt > firstAttemptOf(args)) await advanceEventStep(accountId, userId, rootId, { kind: "stopped", dedupeKey: `panel_whole:${actionId}:${panelAsk.attempt}`, code: "panel_whole" });
  await advanceLogStep(panel.status === "completed" ? "advance.panelled" : "advance.failed", {
    work_item_id: rootId,
    at: "panel",
    status: panel.status,
    reason: panel.reason,
    complete: panel.complete,
    missing: panel.missing,
  });
  // A seat that did not post is not a failure here: the Spec records it as "DID NOT POST". Only a refusal ends the run.
  if (isHaltReason(panel.reason)) return haltedEnd(args, "panel");
  if (panel.status === "waiting" && panel.reason === QUEUED_ON_RUNNER) await advanceCancelStepRunsStep(accountId, userId, rootId, "panel", actionId);
  if (panel.status !== "completed") return { status: "failed", detail: panel.status === "waiting" && panel.reason === QUEUED_ON_RUNNER ? "panel_wait_timeout" : `panel_${panel.status}:${panel.reason ?? "none"}` };

  // D#483 S5-k1c: the PM's start can be denied by a spending limit; the Spec step then answers the pause as its refusal and is asked again.
  const askSpec = (first: number) => askUntilAllowed(args, "spec", rootId, first, (n) => reenter(() => advanceSpecStep(accountId, userId, rootId, args.haltEpoch, actionId, n > 0 ? n : undefined)), (r) => (r.status === "refused" ? r.reason : null));
  let specAsk = await askSpec(firstAttempt);
  // The PM's deadline fired while its runner run had hardly been working (the budget went on something other than the PM): ask ONCE more, as a new ask with its own run key. A
  // second early deadline is the plain `pm_timed_out`; a deadline after real work was never retried.
  if (specAsk.pause === null && specAsk.answer.status === "refused" && specAsk.answer.reason === PM_TIMED_OUT_EARLY) {
    await advanceLogStep("advance.pm_retry", { work_item_id: rootId, at: "spec", reason: PM_TIMED_OUT_EARLY });
    specAsk = await askSpec(specAsk.attempt + 1);
    if (specAsk.pause === null && specAsk.answer.status === "refused" && specAsk.answer.reason === PM_TIMED_OUT_EARLY) specAsk = { ...specAsk, answer: { ...specAsk.answer, reason: "pm_timed_out" } };
  }
  const spec = specAsk.answer;
  if (specAsk.pause !== null) return pausedEnd(rootId, "spec", specAsk.pause, specAsk.attempt);
  if (spec.status === "waiting" && spec.reason === QUEUED_ON_RUNNER) {
    // Still queued when the ceiling was reached: the pipeline's own wait limit, like every other wait here. The PM's run (and any panel run still live) is stopped, not left to a runner that claims it later.
    // (The Spec step re-enters the panel, so a panel seat may be the live run.)
    await advanceCancelStepRunsStep(accountId, userId, rootId, "spec", actionId);
    await advanceCancelStepRunsStep(accountId, userId, rootId, "panel", actionId);
    await advanceLogStep("advance.failed", { work_item_id: rootId, at: "spec", reason: "wait_timeout" });
    return { status: "failed", detail: "spec_wait_timeout" };
  }
  if (spec.status === "published") {
    await advanceLogStep("advance.spec_ready", { work_item_id: rootId, at: "spec", version: spec.version, stage: spec.stage });
    // D#587: the repository's `approve_spec_build` dial, read by the Spec step itself (it recorded the fact). Under `act` (Autonomous) the person's one approval of the item carries on into
    // the build, pinned to this Spec; under `ask` the item waits at Spec ready for "Approve the Spec and build". A split Spec, an outside item and a halt are never `buildByDial`.
    if (spec.buildByDial !== true) return { status: "spec_ready" };
    await advanceLogStep("advance.spec_build_by_dial", { work_item_id: rootId, at: "spec", version: spec.version });
    const { startAttempt: _spent, ...forBuild } = args;
    return buildPhase({ ...forBuild, workItemId: rootId }, spec.version ?? null);
  }
  await advanceLogStep(spec.status === "refused" ? "advance.failed" : "advance.stopped", { work_item_id: rootId, at: "spec", status: spec.status, reason: spec.reason });
  if (isHaltReason(spec.reason)) return haltedEnd(args, "spec");
  // needs_owner_action (the Spec is too large to store) and external_requires_human are the pipeline's own outcomes.
  if (spec.status === "refused") return { status: "failed", detail: `spec_${spec.reason ?? "none"}` };
  return { status: spec.status, detail: spec.reason ?? undefined };
}

/**
 * The short Spec for a small, bug or doc item (`rootId` is the pipeline's card for the issue), then the build. The PM first
 * judges whether the request can be built as written; `not_feasible` stops BEFORE anything is published or built, leaving
 * the item at Triaged with the PM's explanation as its run's summary and the stop as a recorded fact. Approving again after
 * the issue was edited runs a fresh PM (the run is keyed per approval).
 */
async function lightPhase(args: AdvanceStartArgs, rootId: string, issue: { category: string; title: string; body: string }, firstAttempt: number): Promise<Result> {
  const { accountId, userId, actionId } = args;
  // The PM is asked at most twice. The second ask happens only when the first answer failed one of the named checks of publishLightSpec (LIGHT_SPEC_RETRY_CODES): it names
  // the check, runs under its own key, and its refusal (any) is final. `retry` is that check's code for the second round, undefined for the first.
  let retry: string | undefined;
  let published: LightPublished;
  // The first answer's run, when what it failed still leaves a Spec that could be published: a second ask that yields nothing must not lose it.
  let publishable: string | undefined;
  const publishFirst = async (): Promise<LightPublished | undefined> => {
    if (publishable === undefined) return undefined;
    const first = await advanceLightSpecPublishStep(accountId, userId, rootId, args.haltEpoch, publishable, actionId, true);
    return first.status === "published" ? first : undefined;
  };
  for (;;) {
    const asked = await askUntilAllowed(args, "spec", rootId, firstAttempt, (n) => advanceStartLightSpecStep(accountId, userId, rootId, args.haltEpoch, issue, actionId, n > 0 ? n : undefined, retry), (r) => (r.ok ? null : r.reason));
    const started = asked.answer;
    if (!started.ok) {
      if (asked.pause !== null) return pausedEnd(rootId, "spec", asked.pause, asked.attempt);
      if (isHaltReason(started.reason)) return haltedEnd(args, "light_spec_start");
      const kept = await publishFirst();
      if (kept !== undefined) {
        published = kept;
        break;
      }
      await advanceLogStep("advance.failed",{ work_item_id: rootId, at: "light_spec_start", reason: started.reason });
      return { status: "failed", detail: `light_spec_refused:${started.reason}` };
    }
    const followed = await followSeat(args, rootId, "light_spec", started.runId, (id) => advanceBuildOutcomeStep(accountId, id), LIGHT_SPEC_WAIT_MS);
    if ("end" in followed) return followed.end;
    const outcome = followed.outcome;
    if (!outcome.done) {
      await advanceCancelStep(accountId, userId, rootId, outcome.tailRunId);
      const kept = await publishFirst();
      if (kept !== undefined) {
        published = kept;
        break;
      }
      await advanceLogStep("advance.stopped", { work_item_id: rootId, at: "light_spec", reason: "wait_timeout" });
      return { status: "light_spec_failed", detail: "wait_timeout" };
    }
    if (outcome.status !== "succeeded") {
      const kept = await publishFirst();
      if (kept !== undefined) {
        published = kept;
        break;
      }
      await advanceLogStep("advance.stopped", { work_item_id: rootId, at: "light_spec", reason: `run_${outcome.status}` });
      return { status: "light_spec_failed", detail: `run_${outcome.status}` };
    }
    published = await advanceLightSpecPublishStep(accountId, userId, rootId, args.haltEpoch, followed.runId, actionId, retry === undefined ? undefined : true);
    if (retry === undefined && published.status === "refused" && published.reason !== null && LIGHT_SPEC_RETRY_CODES.includes(published.reason)) {
      await advanceLogStep("advance.light_spec_retry", { work_item_id: rootId, at: "light_spec", reason: published.reason });
      retry = published.reason;
      if (["light_private_unclassified", "light_change_marks_missing", "light_no_browser_point"].includes(retry)) publishable = followed.runId;
      continue;
    }
    break;
  }
  if (published.status === "not_feasible") {
    await advanceLogStep("advance.stopped", { work_item_id: rootId, at: "light_spec", reason: "not_feasible" });
    return { status: "not_feasible" };
  }
  if (isHaltReason(published.reason)) return haltedEnd(args, "light_spec");
  if (published.status !== "published") {
    await advanceLogStep("advance.stopped", { work_item_id: rootId, at: "light_spec", reason: published.reason ?? "refused" });
    return { status: "light_spec_refused", detail: published.reason ?? undefined };
  }
  await advanceLogStep("advance.spec_ready", { work_item_id: rootId, at: "light_spec", version: published.version });
  // D#483 S5-b2b / A-S5-8: a Spec that plans two or more pull requests is a split. It waits at Spec ready like a panel Spec does: a person's approval of the Spec makes the
  // children (the only place they are made), and the item itself is never built.
  if (published.split === true) return { status: "spec_ready" };
  // D#6: a Spec that leaves the browser check nothing is not built on the earlier approval, which was given before there was a Spec to read.
  if (published.nothingByBrowser === true) return { status: "spec_ready" };
  // The Spec is published: the build, pinned to this version, then the review. The pipeline's card for the issue is the root.
  // The build asks from its own first attempt: a restart attempt of the short Spec's start is not the build's.
  const { startAttempt: _spent, ...forBuild } = args;
  return buildPhase({ ...forBuild, workItemId: rootId }, published.version);
}

/**
 * Re-spec (D#6 R4d-5b, C34 section 2.3), for an item at Spec ready or Needs a person whose newest Spec has no readable file list. The project manager runs in
 * file-list mode on the Spec version the person saw; its list is validated and the next version is published (the same text plus the list). From Needs a person
 * the publish also moves the item to Spec ready, in its own transaction. Nothing is built: the person presses Build again. A list that cannot be read publishes
 * nothing and is recorded as a fact of the item (the card's notice says so).
 */
async function respecPhase(args: AdvanceStartArgs): Promise<Result> {
  const { accountId, userId, workItemId, actionId } = args;
  const version = args.specVersion ?? null;
  const asked = await askUntilAllowed(args, "respec", workItemId, firstAttemptOf(args), (n) => advanceStartRespecStep(accountId, userId, workItemId, args.haltEpoch, version, actionId, n > 0 ? n : undefined), (r) => (r.ok ? null : r.reason));
  const started = asked.answer;
  if (!started.ok) {
    if (asked.pause !== null) return pausedEnd(workItemId, "respec", asked.pause, asked.attempt);
    if (isHaltReason(started.reason)) return haltedEnd(args, "respec_start");
    await advanceLogStep("advance.failed", { work_item_id: workItemId, at: "respec_start", reason: started.reason });
    return { status: "failed", detail: `respec_refused:${started.reason}` };
  }
  const followed = await followSeat(args, workItemId, "respec", started.runId, (id) => advanceBuildOutcomeStep(accountId, id), LIGHT_SPEC_WAIT_MS);
  if ("end" in followed) return followed.end;
  const outcome = followed.outcome;
  if (!outcome.done) {
    await advanceCancelStep(accountId, userId, workItemId, outcome.tailRunId);
    await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "respec", reason: "wait_timeout" });
    return { status: "respec_failed", detail: "wait_timeout" };
  }
  if (outcome.status !== "succeeded") {
    await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "respec", reason: `run_${outcome.status}` });
    return { status: "respec_failed", detail: `run_${outcome.status}` };
  }
  const published = await advanceRespecPublishStep(accountId, userId, workItemId, args.haltEpoch, followed.runId, actionId, version as number);
  if (isHaltReason(published.reason)) return haltedEnd(args, "respec");
  if (published.status !== "published") {
    await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "respec", reason: published.reason ?? "refused" });
    return { status: "respec_refused", detail: published.reason ?? undefined };
  }
  await advanceLogStep("advance.respec_published", { work_item_id: workItemId, at: "respec", version: published.version });
  return { status: "respec_published" };
}

/**
 * Build again, for an item at Needs a person that still has its Spec. The sandbox executor's branch is `fx/issue-<n>` (a runner run's pull request is the one its run recorded), and a pull
 * request still open for it is somebody's work in review (the review stage handed the item over, or a person opened one): a
 * fresh build would replace its branch under it. So the driver looks first. Open: it stops with a recorded code and starts
 * nothing (close that pull request on GitHub, then press the button again). None open: the build, exactly as for Spec ready
 * but from `needs_human` (its own run key, so the failed run is never reused). A lookup that failed decides nothing: it stops
 * too, since a build must not start on a guess.
 */
async function rebuildPhase(args: AdvanceStartArgs, pinned: number | null, repo: Pick<ReviewCtx, "repoId" | "owner" | "name" | "issue" | "branch" | "executionMode" | "prExecutionMode" | "recordedPr" | "acceptanceFiles">, reviewHold = false): Promise<Result> {
  const found = await advanceFindPrStep(repo);
  // A reviewer kept ending without a verdict and the pull request is still open: the person pressed Approve to review it again (the reviewers check its latest commit).
  if (found.ok && reviewHold) return reviewPhase(args, pinned);
  if (found.ok) {
    await stopped(args, "rebuild_pr", "rebuild_pr_open", { pr: found.number });
    return { status: "stopped", detail: "rebuild_pr_open" };
  }
  if (found.reason !== "no_open_pr") {
    await stopped(args, "rebuild_pr", "rebuild_check_unavailable");
    return { status: "stopped", detail: "rebuild_check_unavailable" };
  }
  return buildPhase(args, pinned);
}

/** The build for an item at Spec ready: start the executor, wait for it, then review the pull request it opened. */
async function buildPhase(args: AdvanceStartArgs, pinned: number | null): Promise<Result> {
  const { accountId, userId, workItemId, actionId } = args;

  // D#483 S5-k1b: a restart by the parked-stage sweep begins at the next unused attempt, never the unsuffixed key (that key's run is the first `refused_spend` one).
  let spendAttempt = Number.isSafeInteger(args.startAttempt) && args.startAttempt! > 0 ? args.startAttempt! : 0;
  let started: StepOutcome =
    args.resumeRunId !== undefined
      ? { status: "started", reason: null, stage: null, version: null, complete: null, missing: null, runId: args.resumeRunId }
      : await advanceBuildStep(accountId, userId, workItemId, args.haltEpoch, actionId, pinned, spendAttempt > 0 ? spendAttempt : undefined);
  // Three waits, each with its own bound. A reaper claim on the sandbox: a few backoffs. No build slot (the person's concurrency setting, D#483 S5-c1): the
  // item stays at Spec ready and asks again every minute, up to four hours (as many polls as the run wait below already makes in one workflow, so no new event-count risk); a start that finds no slot has run nothing and spent nothing. A halt or any other
  // refusal ends the loop at once.
  let reapingTries = 0;
  let slotWaitedMs = 0;
  let lastSlotReason: string | null = null;
  // S5-k1: a spending limit denied the run. The item stays at Spec ready; every ask after the first is attempt 1, 2, ... (the run key).
  let spendWaitedMs = 0;
  let lastSpendReason: string | null = null;
  // S5-k3b-2b: the provider had no room. Its own minute poll and four hours; the attempt stays (no run row exists to collide with).
  let capacityWaitedMs = 0;
  let lastCapacityReason: string | null = null;
  for (;;) {
    if (started.reason === BUILD_REAPING_REASON && reapingTries < BUILD_REAPING_BACKOFF_MS.length) {
      await advanceLogStep("advance.build_waiting", { work_item_id: workItemId, at: "build_start", reason: "sandbox_reaping", attempt: reapingTries + 1 });
      await sleep(BUILD_REAPING_BACKOFF_MS[reapingTries]!);
      reapingTries++;
    } else if (started.reason !== null && BUILD_SLOT_WAIT_REASONS.includes(started.reason) && slotWaitedMs < BUILD_SLOT_WAIT_MS) {
      // Logged when the reason first appears or changes, not on every poll: the poll itself leaves the liveness fact (the worker's `build_waiting` event).
      if (started.reason !== lastSlotReason) await advanceLogStep("advance.build_waiting", { work_item_id: workItemId, at: "build_start", reason: started.reason });
      lastSlotReason = started.reason;
      await sleep(BUILD_SLOT_POLL_MS);
      slotWaitedMs += BUILD_SLOT_POLL_MS;
    } else if (started.reason !== null && RESERVATION_PAUSE_REASONS.includes(started.reason) && spendWaitedMs < BUILD_SPEND_WAIT_MS) {
      if (started.reason !== lastSpendReason) await advanceLogStep("advance.build_waiting", { work_item_id: workItemId, at: "build_start", reason: started.reason });
      lastSpendReason = started.reason;
      await sleep(BUILD_SPEND_POLL_MS);
      spendWaitedMs += BUILD_SPEND_POLL_MS;
      spendAttempt++;
    } else if (isCapacityWait(started.reason) && capacityWaitedMs < CAPACITY_WAIT_MS) {
      if (started.reason !== lastCapacityReason) await advanceLogStep("advance.build_waiting", { work_item_id: workItemId, at: "build_start", reason: started.reason });
      lastCapacityReason = started.reason;
      await sleep(CAPACITY_POLL_MS);
      capacityWaitedMs += CAPACITY_POLL_MS;
    } else break;
    started = await advanceBuildStep(accountId, userId, workItemId, args.haltEpoch, actionId, pinned, spendAttempt > 0 ? spendAttempt : undefined);
  }
  if (isHaltReason(started.reason)) return haltedEnd(args, "build_start");
  // D#483 S5-k1b: the four hours are up and a spending limit still denies the start. That is not a failure: the item stays at Spec ready with its approval, nothing is
  // stamped, and the parked-stage sweep (every 15 minutes) starts the build again, with no person, when the limit allows it. Any other refusal ends as it did.
  if (started.status !== "started" && pauseOf(started.reason) !== null) {
    await advanceLogStep("advance.paused", { work_item_id: workItemId, at: "build_start", reason: started.reason, attempt: spendAttempt });
    return { status: "paused", detail: `build_paused:${started.reason}` };
  }
  if (started.status !== "started" || started.runId === null) {
    // Nothing was spent and the item did not move: it stays at Spec ready, where it can be approved again. The refusal is
    // recorded as a fact of the item (by the worker).
    await advanceLogStep("advance.failed", { work_item_id: workItemId, at: "build_start", status: started.status, reason: started.reason });
    return { status: "failed", detail: `build_refused:${started.reason ?? "none"}` };
  }
  let runId = started.runId;
  await advanceLogStep("advance.build_started", { work_item_id: workItemId, run_id: runId });

  let waited = 0;
  let outcome = await advanceBuildOutcomeStep(accountId, runId);
  let pendingWaited = 0;
  for (let restarts = 0; ; restarts++) {
    while (!outcome.done && waited < BUILD_WAIT_MS && pendingWaited < RUNNER_PENDING_CEILING_MS) {
      const queued = outcome.queuedOnRunner;
      const pause = tieredPause(waited + pendingWaited, BUILD_POLL_TIERS);
      await sleep(pause);
      if (queued) pendingWaited += pause;
      else waited += pause;
      outcome = await advanceBuildOutcomeStep(accountId, runId);
    }
    // D#599 PL-2: the run was queued on a side the item has left. The same step starts again on the new side; the wait goes on with that run.
    if (outcome.done && outcome.failureReason === PLACEMENT_CHANGED && restarts < PLACEMENT_RESTARTS_MAX && args.resumeRunId === undefined) {
      const again = await advanceBuildStep(accountId, userId, workItemId, args.haltEpoch, actionId, pinned, spendAttempt > 0 ? spendAttempt : undefined);
      if (again.status === "started" && again.runId !== null && again.runId !== runId) {
        await advanceLogStep("advance.build_restarted", { work_item_id: workItemId, from_run_id: runId, run_id: again.runId, reason: PLACEMENT_CHANGED });
        runId = again.runId;
        outcome = await advanceBuildOutcomeStep(accountId, runId);
        continue;
      }
    }
    break;
  }
  // D#2 H14c-3-3b-2: a build that ended at a limit is continued (or parked with its reason) before any failure is recorded.
  {
    const next = await continueLimitEnds(args, runId, outcome);
    if ("end" in next) return next.end;
    runId = next.runId;
    outcome = next.outcome;
  }
  // D#6 R-CHK-3 (C47): a run whose approved check failed has no pull request, and its work is on the run branch. Each fix round resumes it and is waited for like the build;
  // the worker refuses a round past the plan's `maxFixRounds()` (`escalated`), and the item then goes to Needs human. Bounded here as well, so the loop cannot run on.
  for (let round = 1; round <= CHECK_FIX_ROUNDS_CEILING && outcome.done && outcome.status === "failed" && outcome.failureReason === "check_failed"; round++) {
    // A check that was never run because the changed files lie outside the Spec's list: no round can help, so nothing is asked and nothing starts (the worker refuses it as well).
    // The outcome carries `checkNotRun` only when the check-fix step could not widen the job either (bug 153: `scopeWidening` is the one rule); a widenable one falls through to the round below.
    if (outcome.checkNotRun === "out_of_scope") return stopOutsideScope(args, runId, outcome.tailRunId, "check_fix");
    if (outcome.checkNotRun === "sandbox_unavailable") return stopNoSandbox(args, runId, outcome.tailRunId, "check_fix");
    // D#483 S5-b2a part 3: the dial decides whether THIS check fix round (the failed run it resumes) starts. An ask ends the workflow waiting; the answer files an advance that comes back here.
    const checkGate = await fixGatePhase(args, outcome.tailRunId);
    if (checkGate !== null) return checkGate;
    let fix = await advanceCheckFixStep(accountId, userId, workItemId, args.haltEpoch, outcome.tailRunId);
    // D#483 S5-k3b-2b: a spending limit, or no room at the provider, holds this round back. It waits like the other starts (the same call, each wait on its own poll and
    // four-hour clock) and is never a failure. After four hours the workflow ends `fix_round_paused:<pause>`, and the parked-stage sweep starts it again when it can.
    const clocks = newClocks();
    let asked = 0;
    for (let pause = pauseOf(fix.reason); pause !== null; pause = pauseOf(fix.reason)) {
      const tail = isCapacityWait(pause) ? waitTail(clocks, pause) : `:m${asked++}`;
      await advanceEventStep(accountId, userId, workItemId, { kind: "stage_waiting", stage: "fix_round", code: pause, attempt: 0, dedupeKey: `wait:check_fix:${outcome.tailRunId}${tail}` });
      if (outOfTime(clocks, pause)) return pausedEnd(workItemId, "fix_round", pause, 0);
      if (waitedOn(clocks, pause) === 0) await advanceLogStep("advance.stage_waiting", { work_item_id: workItemId, at: "check_fix_start", reason: pause });
      await sleepOn(clocks, pause);
      fix = await advanceCheckFixStep(accountId, userId, workItemId, args.haltEpoch, outcome.tailRunId);
    }
    if (fix.status === "escalated") {
      const recorded = await advanceBuildFailedStep(accountId, workItemId, outcome.tailRunId, "check_rounds_used");
      await buildStopped(args, outcome.tailRunId, "build_check_rounds_used");
      await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: runId, at: "check_fix", reason: "check_rounds_used", recorded: recorded.status });
      return { status: "failed", detail: "build_check_rounds_used" };
    }
    // D#6 FU-CHECK-CROSS-SIDE-BRANCH: the round could not tell which branch to continue. Needs human under its own word (the card says why), not as a generic failed run.
    // FIXROUND-REFRESH-HEAD: the same for a paired public branch changed outside the cloud, or one GitHub could not read (nothing was started; the card gives
    // the fixed sentence of each). FIXROUND-BASE-SYNC: and for a branch that conflicts with its base, or could not be brought up to date with it.
    // And for a check that failed only in test files the change did not touch: a fix round cannot repair that, so the worker refuses to start one and no attempt is spent.
    if (fix.reason === "check_fix_branch_unknown" || fix.reason === "public_branch_moved" || fix.reason === "public_head_unavailable" || fix.reason === "base_sync_conflict" || fix.reason === "base_sync_unavailable" || fix.reason === "republish_base_missing" || fix.reason === "republish_stacked_unsupported" || fix.reason === "republish_stack_parent_ended" || fix.reason === "republish_stack_parent_closed" || fix.reason === "republish_stack_parent_open" || fix.reason === "republish_stack_parent_off_main" || fix.reason === "republish_stack_parent_no_pull_request" || fix.reason === "check_failed_outside_change" || fix.reason === "check_not_run_out_of_scope" || fix.reason === "check_not_run_sandbox" || fix.reason === "session_overwritten") {
      const stop = fix.reason === "check_fix_branch_unknown" ? "build_check_fix_branch_unknown" : fix.reason;
      const recorded = await advanceBuildFailedStep(accountId, workItemId, outcome.tailRunId, fix.reason);
      await buildStopped(args, outcome.tailRunId, stop);
      await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: runId, at: "check_fix", reason: fix.reason, recorded: recorded.status });
      return { status: "failed", detail: stop };
    }
    if (fix.runId === null) break;
    runId = fix.runId;
    await advanceLogStep("advance.check_fix_started", { work_item_id: workItemId, run_id: runId, round });
    waited = 0;
    pendingWaited = 0;
    outcome = await advanceBuildOutcomeStep(accountId, runId);
    while (!outcome.done && waited < BUILD_WAIT_MS && pendingWaited < RUNNER_PENDING_CEILING_MS) {
      const queued = outcome.queuedOnRunner;
      const pause = tieredPause(waited + pendingWaited, BUILD_POLL_TIERS);
      await sleep(pause);
      if (queued) pendingWaited += pause;
      else waited += pause;
      outcome = await advanceBuildOutcomeStep(accountId, runId);
    }
    // D#2 H14c-3-3b-2: the same for a check fix round that ended at a limit.
    const next = await continueLimitEnds(args, runId, outcome);
    if ("end" in next) return next.end;
    runId = next.runId;
    outcome = next.outcome;
  }
  if (!outcome.done) {
    // The wait ran out. The run must not keep going (and spending) behind a card that says Needs human.
    // A run that was lost or hit a usage limit has a follow-up: the run still going is the end of that chain, not the one started here.
    await advanceCancelStep(accountId, userId, workItemId, outcome.tailRunId);
    const recorded = await advanceBuildFailedStep(accountId, workItemId, outcome.tailRunId, "wait_timeout");
    await buildStopped(args, outcome.tailRunId, "build_wait_timeout");
    await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: runId, at: "build_wait", reason: "wait_timeout", recorded: recorded.status });
    return { status: "failed", detail: "build_wait_timeout" };
  }
  await advanceLogStep("advance.build_ended", { work_item_id: workItemId, run_id: runId, run_status: outcome.status, has_summary: outcome.hasSummary });
  if (outcome.status !== "succeeded") {
    // A runner build that changed nothing ends with no commit: that is not a failed run.
    const unchanged = outcome.changedNothing ? await endUnchanged(args, runId, outcome.tailRunId) : null;
    if (unchanged !== null) return unchanged;
    // The run recorded is the end of the chain: the one whose summary and failure say why (a lost or limited run's child, or the last run when no child could be made).
    const recorded = await advanceBuildFailedStep(accountId, workItemId, outcome.tailRunId, outcome.status);
    // D#6 CHECKFIX-SUCCESS-AS-FAILED: the cloud's scope check refused the run's pull request (a file outside the Spec's list): the stop names that result, not a generic failed run.
    const scopeWord = outcome.status === "failed" && (outcome.failureReason === "scope_violation" || outcome.failureReason === "scope_unknown") ? outcome.failureReason : null;
    // A builder that wrote its account and no report block says so on the card: its pushed work is there to look at (@fx/core BUILD_REPORT_MISSING_STOP_CODE).
    const stopCode = outcome.failureReason === "report_block_missing" ? "build_report_block_missing" : scopeWord === null ? `build_run_${outcome.status}` : `build_${scopeWord}`;
    await buildStopped(args, outcome.tailRunId, stopCode);
    await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: runId, at: "build", reason: scopeWord ?? `run_${outcome.status}`, recorded: recorded.status });
    return { status: "failed", detail: scopeWord === null ? `build_${outcome.status}` : `build_${scopeWord}` };
  }

  // D#7 DP4b-2: a succeeded run may have asked a question or reported decisions. A question parks the item (this workflow ends, the stage stays); the rest carries on.
  const decision = await advanceDecisionStep(accountId, userId, workItemId, args.haltEpoch, outcome.tailRunId);
  if (isHaltReason(decision)) return haltedEnd(args, "decision");
  if (decision === "parked") return waitingOnAnswer(args, outcome.tailRunId);

  // A build that changed no file has no pull request to wait for, and nothing to review.
  const unchanged = outcome.changedNothing ? await endUnchanged(args, runId, outcome.tailRunId) : null;
  if (unchanged !== null) return unchanged;

  // The run says it finished. The pull request it opened reaches the item through the webhook; give it a moment.
  let stage = await advanceStageStep(accountId, workItemId);
  for (let i = 0; i < PR_GRACE_POLLS && stage === "in_progress"; i++) {
    await sleep(PR_GRACE_POLL_MS);
    stage = await advanceStageStep(accountId, workItemId);
  }
  if (stage === "in_progress") {
    // The webhook may never move the item: it reads "Closes #N" in the PR body, and a runner's pull request carries fixed text
    // with no issue reference. Look for the pull request the way "Check the build" does before calling it missing.
    const looked = await findBuiltPr(args, pinned);
    if ("end" in looked) return looked.end;
    stage = looked.stage;
  }
  if (stage === "in_progress") {
    // The run succeeded and opened no pull request (live: the Spec said the work was not buildable, and the executor
    // correctly made none). The item goes to Needs human; the executor's own summary, in the run, is the reason.
    const recorded = await advanceBuildFailedStep(accountId, workItemId, outcome.tailRunId, "no_pull_request");
    await buildStopped(args, outcome.tailRunId, "build_no_pull_request");
    await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: runId, at: "build_pr", reason: "no_pull_request", recorded: recorded.status });
    return { status: "failed", detail: "build_no_pull_request" };
  }
  await advanceLogStep("advance.built", { work_item_id: workItemId, run_id: runId, stage });
  // D#483 S5-b2d-1: the build succeeded and its pull request is found: its follow-ups are recorded (the run whose envelope says them is the end of the chain).
  await advanceFollowUpsStep(accountId, outcome.tailRunId);
  // The pull request is open: the reviewers are next, in this same workflow.
  // The review asks from its own first attempt: a restart attempt of the build's start is not the reviewers'.
  if (stage === "pr_opened" || stage === "changes_requested" || stage === "review_passed") {
    const forReview: AdvanceStartArgs = { ...args };
    delete forReview.startAttempt;
    delete forReview.startRereview;
    return reviewPhase(forReview, pinned);
  }
  return { status: "built", detail: stage ?? undefined };
}

/**
 * The build's fallback when the webhook has not moved the item: the same lookup "Check the build" uses (the item's review
 * context, then the open pull request by branch or by what a runner's `done` recorded). Found: the item moves to PR opened
 * and the stage after is answered. None open: the stage stays In progress, so the caller reports `no_pull_request` as before.
 * A lookup that decided nothing ends the driver with the same fixed codes "Check the build" records.
 */
async function findBuiltPr(args: AdvanceStartArgs, pinned: number | null): Promise<{ stage: string | null } | { end: Result }> {
  const { accountId, userId, workItemId } = args;
  const loaded = await advanceReviewLoadStep(accountId, userId, workItemId, args.haltEpoch, pinned);
  if (!loaded.ok && isHaltReason(loaded.reason)) return { end: await haltedEnd(args, "build_pr_load") };
  if (!loaded.ok) {
    await stopped(args, "build_pr_load", CHECK_UNAVAILABLE);
    return { end: { status: "failed", detail: `check_build_${loaded.reason}` } };
  }
  const ctx: ReviewCtx = { repoId: loaded.repoId, owner: loaded.owner, name: loaded.name, issue: loaded.issue, tier: loaded.tier, specVersion: loaded.specVersion, acceptanceFiles: loaded.acceptanceFiles, debaterEnabled: loaded.debaterEnabled, executionMode: loaded.executionMode, recordedPr: loaded.recordedPr, prExecutionMode: loaded.prExecutionMode, branch: loaded.branch, ...(loaded.child ? { child: true as const } : {}) };
  const found = await advanceFindPrStep(ctx);
  if (found.ok) return { stage: await advancePrFoundStep(accountId, userId, workItemId, args.haltEpoch, found.number) };
  if (found.reason === "no_open_pr") return { stage: "in_progress" };
  await stopped(args, "build_pr", found.reason === "ambiguous_pr" ? CHECK_AMBIGUOUS : CHECK_UNAVAILABLE);
  return { end: { status: "no_pr", detail: found.reason } };
}

/**
 * "Check the build", for an item at In progress with no run live (its build ended, or its workflow was lost, and nobody
 * recorded what came of it). The executor's pull request (`fx/issue-<n>`, or the one a runner run recorded) is looked for: found, the item is moved to PR opened
 * if the webhook never did, and the review follows in this same workflow; none open, the item goes to Needs human against the
 * executor's newest run, whose own summary says why. A lookup that failed (GitHub unavailable, an ambiguous answer) decides
 * nothing: the driver stops and the item stays where it is.
 */
async function checkBuildPhase(args: AdvanceStartArgs, pinned: number | null, executorRunId: string | null): Promise<Result> {
  const { accountId, userId, workItemId, actionId } = args;
  const loaded = await advanceReviewLoadStep(accountId, userId, workItemId, args.haltEpoch, pinned);
  if (!loaded.ok && isHaltReason(loaded.reason)) return haltedEnd(args, "check_build_load");
  if (!loaded.ok) {
    await stopped(args, "check_build_load", CHECK_UNAVAILABLE);
    return { status: "failed", detail: `check_build_${loaded.reason}` };
  }
  const ctx: ReviewCtx = { repoId: loaded.repoId, owner: loaded.owner, name: loaded.name, issue: loaded.issue, tier: loaded.tier, specVersion: loaded.specVersion, acceptanceFiles: loaded.acceptanceFiles, debaterEnabled: loaded.debaterEnabled, executionMode: loaded.executionMode, recordedPr: loaded.recordedPr, prExecutionMode: loaded.prExecutionMode, branch: loaded.branch, ...(loaded.child ? { child: true as const } : {}) };
  const found = await advanceFindPrStep(ctx);
  if (found.ok) {
    const stage = await advancePrFoundStep(accountId, userId, workItemId, args.haltEpoch, found.number);
    await advanceLogStep("advance.build_checked", { work_item_id: workItemId, found: true, pr: found.number, stage });
    // Only an item now at a pull-request stage can be reviewed; anything else (closed meanwhile) is left alone.
    if (stage !== "pr_opened" && stage !== "changes_requested" && stage !== "review_passed") return { status: "unchanged", detail: stage ?? undefined };
    return reviewPhase(args, pinned);
  }
  if (found.reason !== "no_open_pr") {
    // The lookup failed, so nothing is decided and the item keeps its stage. The stop is recorded under a fixed code the card
    // reads (the activity route's notice), so the person sees that the check did not complete and can press the button again.
    await stopped(args, "check_build_pr", found.reason === "ambiguous_pr" ? CHECK_AMBIGUOUS : CHECK_UNAVAILABLE);
    return { status: "no_pr", detail: found.reason };
  }
  // No pull request: a person must look. Recorded against the executor's newest run (whose summary is the reason shown), or
  // with no run at all when the item never had an executor run.
  const recorded = await advanceBuildFailedStep(accountId, workItemId, executorRunId, "no_pull_request", actionId);
  await buildStopped(args, executorRunId, "build_no_pull_request");
  await advanceLogStep("advance.build_checked", { work_item_id: workItemId, found: false, run_id: executorRunId, recorded: recorded.status });
  return { status: "failed", detail: "build_no_pull_request" };
}

/** Ends an item whose build changed nothing (a follow-up closes; anything else goes to a person). Null: nothing was decided, and the build is handled the ordinary way. */
async function endUnchanged(args: AdvanceStartArgs, runId: string, tailRunId: string): Promise<Result | null> {
  const how = await advanceNoChangeStep(args.accountId, args.workItemId, tailRunId);
  if (how === "unchanged") return null;
  await advanceLogStep("advance.build_changed_nothing", { work_item_id: args.workItemId, run_id: runId, ended: how });
  if (how === "closed") return { status: "closed", detail: "build_no_change" };
  await buildStopped(args, tailRunId, "build_no_change");
  return { status: "failed", detail: "build_no_change" };
}

/** A build that ended without a pull request, as a fact of the item: a fixed code and the executor's run, whose summary says why. */
async function buildStopped(args: AdvanceStartArgs, runId: string | null, code: string, reasons: string[] = []): Promise<void> {
  await advanceEventStep(args.accountId, args.userId, args.workItemId, { kind: "stopped", dedupeKey: `build:${runId ?? args.actionId}`, code: code.replace(/[^a-z0-9_]/g, "_").slice(0, 64), ...(reasons.length === 0 ? {} : { reasons }), ...(runId === null ? {} : { runId }) });
}

/** The closed code a run stops with when its check was never run because the files it changed lie outside the Spec's list (the worker's `CHECK_NOT_RUN_OUT_OF_SCOPE`). */
const CHECK_NOT_RUN_OUT_OF_SCOPE = "check_not_run_out_of_scope";
/** The closed codes of a check the runner could not start a sandbox for (the core's `CHECK_NOT_RUN_SANDBOX`, `..._FIX`, `..._CHANGES`). */
const CHECK_NOT_RUN_SANDBOX = "check_not_run_sandbox";
const CHECK_NOT_RUN_SANDBOX_FIX = "check_not_run_sandbox_fix";
const CHECK_NOT_RUN_SANDBOX_CHANGES = "check_not_run_sandbox_changes";
/** The closed code of a fix round that said it cannot fix the finding (the core's `FIX_CANNOT_IN_CODE`). */
const FIX_CANNOT_IN_CODE = "fix_cannot_in_code";

/**
 * A build or fix run ended `check_failed` with its check not run, the changed files being outside the Spec's file list. Another round resumes the same agent with the same list, so none
 * starts, and none is asked for (the dial could only ask about a round that cannot help). The item moves to Needs a person with the closed code, which frees the repository's build
 * slot, and the stop is recorded for the card. Used for the first build, every check fix round, and a review-requested fix round (the item is then at a pull request stage).
 */
async function stopOutsideScope(args: AdvanceStartArgs, runId: string, tailRunId: string, at: string): Promise<Result> {
  const recorded = await advanceBuildFailedStep(args.accountId, args.workItemId, tailRunId, CHECK_NOT_RUN_OUT_OF_SCOPE);
  await buildStopped(args, tailRunId, CHECK_NOT_RUN_OUT_OF_SCOPE);
  await advanceLogStep("advance.failed", { work_item_id: args.workItemId, run_id: runId, at, reason: CHECK_NOT_RUN_OUT_OF_SCOPE, recorded: recorded.status });
  return { status: "failed", detail: CHECK_NOT_RUN_OUT_OF_SCOPE };
}

/**
 * A build whose check the runner could not start a sandbox for. The work was not judged, so no fix round starts and nothing is run again by itself: the item moves to
 * Needs a person at once, where Build again is, and the failed run is the record the card reads.
 */
async function stopNoSandbox(args: AdvanceStartArgs, runId: string, tailRunId: string, at: string): Promise<Result> {
  const recorded = await advanceBuildFailedStep(args.accountId, args.workItemId, tailRunId, CHECK_NOT_RUN_SANDBOX);
  await buildStopped(args, tailRunId, CHECK_NOT_RUN_SANDBOX);
  await advanceLogStep("advance.failed", { work_item_id: args.workItemId, run_id: runId, at, reason: CHECK_NOT_RUN_SANDBOX, recorded: recorded.status });
  return { status: "failed", detail: CHECK_NOT_RUN_SANDBOX };
}

/**
 * The same for a fix round on an open pull request: the item stays where it is, at changes requested, with the sentence that names the one button for this round. A
 * `stopped` fact is also what keeps the parked-stage sweep from starting the stage again after an earlier wait.
 */
async function stopFixNoSandbox(args: AdvanceStartArgs, runId: string, tailRunId: string, at: string, code: string): Promise<Result> {
  await buildStopped(args, tailRunId, code);
  await advanceLogStep("advance.stopped", { work_item_id: args.workItemId, run_id: runId, at, reason: code });
  return { status: "fix_failed", detail: code };
}

/** A review fix round that said it cannot fix the finding: the item moves to Needs a person, and the stop (with that run) is what the card reads the reason from. */
async function stopCannotFix(args: AdvanceStartArgs, runId: string, tailRunId: string): Promise<Result> {
  const recorded = await advanceBuildFailedStep(args.accountId, args.workItemId, tailRunId, FIX_CANNOT_IN_CODE);
  await buildStopped(args, tailRunId, FIX_CANNOT_IN_CODE);
  await advanceLogStep("advance.stopped", { work_item_id: args.workItemId, run_id: runId, at: "fix", reason: FIX_CANNOT_IN_CODE, recorded: recorded.status });
  return { status: "needs_human", detail: FIX_CANNOT_IN_CODE };
}

/**
 * D#2 H14c-3-3b-2 (C88 R1, section 3): an executor run the workflow waits on (the build, a check fix round, a review fix round) that ended at a limit is
 * continued, or parked with a fixed reason, before any failure is recorded. `outcome` is the run's end as the caller read it. Answers the run to carry on
 * with and how it stands (the caller's own handling follows: a child that is still running when its wait runs out ends like any run whose wait ran
 * out), or the end of the workflow. A result `today` (and anything the step does not name) hands the outcome back unchanged, so the caller records the failure exactly as
 * it did before continuation existed.
 *
 * Bounded three ways: at most `MAX_CONTINUATIONS_PER_WORK_ITEM + 1` looks at this call site (the bound is per call site, not per workflow), the step's own count of stored
 * continuations (the cap that bounds the whole workflow and survives a restart), and the database's one live continuation per parent. A busy answer is slept on at most three times.
 * C88 R5 / the run-extension dial seam: the worker step is the one place that decides whether a limit end continues on its own; the dial of H14c-5c-3 joins there, not here.
 */
async function continueLimitEnds(args: AdvanceStartArgs, startRunId: string, startOutcome: BuildRunOutcome): Promise<{ runId: string; outcome: BuildRunOutcome } | { end: Result }> {
  const { accountId, userId, workItemId, haltEpoch } = args;
  let runId = startRunId;
  let outcome = startOutcome;
  for (let looks = 0; looks <= MAX_CONTINUATIONS_PER_WORK_ITEM && outcome.done && LIMIT_END_STATUSES.includes(outcome.status); looks++) {
    let step = await advanceContinueStep(accountId, userId, workItemId, haltEpoch, outcome.tailRunId);
    for (let busy = 0; step.code === "busy" && busy < CONTINUE_BUSY_RETRIES; busy++) {
      await sleep(CONTINUE_BUSY_SLEEP_MS);
      step = await advanceContinueStep(accountId, userId, workItemId, haltEpoch, outcome.tailRunId);
    }
    if ((step.code === "continued" || step.code === "duplicate") && step.runId !== null && step.runId !== outcome.tailRunId) {
      await advanceLogStep("advance.continued", { work_item_id: workItemId, from_run_id: outcome.tailRunId, run_id: step.runId, replay: step.code === "duplicate" });
      runId = step.runId;
      outcome = await waitForExecutorRun(accountId, runId);
      continue;
    }
    if (step.code === "parked" && step.parkedAs !== null) {
      const monthly = step.parkedAs === "monthly_budget_reached";
      // C7's park already wrote the move to Needs a person; only the card's fact and the end are ours.
      await buildStopped(args, outcome.tailRunId, monthly ? "monthly_budget_parked" : "run_limit_parked", monthly ? [] : [step.parkedAs]);
      await advanceLogStep("advance.failed", { work_item_id: workItemId, run_id: runId, at: "build", reason: "run_limit_parked", parked_as: step.parkedAs });
      return { end: { status: "failed", detail: `build_parked:${step.parkedAs}` } };
    }
    if (step.code === "work_item_closed") return { end: { status: "failed", detail: "build_item_closed" } };
    if (step.code === "waiting_on_answer") return { end: await waitingOnAnswer(args, outcome.tailRunId) };
    if (step.code === "halted") return { end: await haltedEnd(args, "continue") };
    break;
  }
  return { runId, outcome };
}

/** The wait for one executor run the workflow did not start itself (a continuation): the same poll and the same two budgets as the build's, counted afresh for this run. */
async function waitForExecutorRun(accountId: string, runId: string): Promise<BuildRunOutcome> {
  let waited = 0;
  let pendingWaited = 0;
  let outcome = await advanceBuildOutcomeStep(accountId, runId);
  while (!outcome.done && waited < BUILD_WAIT_MS && pendingWaited < RUNNER_PENDING_CEILING_MS) {
    const queued = outcome.queuedOnRunner;
    const pause = tieredPause(waited + pendingWaited, BUILD_POLL_TIERS);
    await sleep(pause);
    if (queued) pendingWaited += pause;
    else waited += pause;
    outcome = await advanceBuildOutcomeStep(accountId, runId);
  }
  return outcome;
}

/**
 * D#2 H14c-3-3b-3 (C89): a seat other than the executor (classify, the short Spec, re-spec, a reviewer) whose run ended at a limit. One question to the worker step, at a
 * fixed `site`; the answer is the child run to wait for, the end of the workflow, or null: today's path, nothing started. A busy answer is slept on at most three times.
 * The child's task is the seat's own stored prompt (the worker reads it, never this file), so nothing about the seat's text passes through here.
 */
async function continueSeat(args: AdvanceStartArgs, workItemId: string, site: ContinuationSite, endedRunId: string): Promise<{ runId: string } | { end: Result } | null> {
  const { accountId, userId, haltEpoch } = args;
  let step = await advanceContinueStep(accountId, userId, workItemId, haltEpoch, endedRunId, site);
  for (let busy = 0; step.code === "busy" && busy < CONTINUE_BUSY_RETRIES; busy++) {
    await sleep(CONTINUE_BUSY_SLEEP_MS);
    step = await advanceContinueStep(accountId, userId, workItemId, haltEpoch, endedRunId, site);
  }
  if ((step.code === "continued" || step.code === "duplicate") && step.runId !== null && step.runId !== endedRunId) {
    await advanceLogStep("advance.continued", { work_item_id: workItemId, from_run_id: endedRunId, run_id: step.runId, replay: step.code === "duplicate", site });
    return { runId: step.runId };
  }
  // C7's park already wrote the move to Needs a person; only the end is ours (no card sentence: the sentences name the build).
  if (step.code === "parked" && step.parkedAs !== null) return { end: { status: "failed", detail: `${site}_parked:${step.parkedAs}` } };
  if (step.code === "work_item_closed") return { end: { status: "failed", detail: `${site}_item_closed` } };
  if (step.code === "waiting_on_answer") return { end: await waitingOnAnswer(args, endedRunId) };
  if (step.code === "halted") return { end: await haltedEnd(args, "continue") };
  return null;
}

/**
 * The wait for a seat run and, when it ends at a limit, for each continuation of it (at most `MAX_CONTINUATIONS_PER_WORK_ITEM`, each with its own wait budgets).
 * Answers the last run and how it ended, or the end of the workflow. A seat that cannot be continued ends exactly as it did before continuation existed.
 */
async function followSeat<T extends { done: boolean; status: string; queuedOnRunner: boolean; tailRunId?: string }>(
  args: AdvanceStartArgs, workItemId: string, site: ContinuationSite, firstRunId: string, read: (runId: string) => Promise<T>, waitMs: number,
): Promise<{ runId: string; outcome: T } | { end: Result }> {
  let runId = firstRunId;
  for (let looks = 0; ; looks++) {
    let waited = 0;
    let pendingWaited = 0;
    let outcome = await read(runId);
    while (!outcome.done && waited < waitMs && pendingWaited < RUNNER_PENDING_CEILING_MS) {
      const queued = outcome.queuedOnRunner;
      await sleep(POLL_MS);
      if (queued) pendingWaited += POLL_MS;
      else waited += POLL_MS;
      outcome = await read(runId);
    }
    if (!outcome.done || !LIMIT_END_STATUSES.includes(outcome.status) || looks >= MAX_CONTINUATIONS_PER_WORK_ITEM) return { runId, outcome };
    const next = await continueSeat(args, workItemId, site, outcome.tailRunId ?? runId);
    if (next === null) return { runId, outcome };
    if ("end" in next) return next;
    runId = next.runId;
  }
}

interface Verdict {
  role: string;
  runId: string;
  verdict: string;
  securityNeeded: boolean;
  environmentFailure: boolean;
  /** The reviewer could not verify some criteria in its environment: its `fail` is not a judgment of the code, and no fix round comes of it. */
  unverifiable: boolean;
  /** The run ended without a verdict (it failed, was cancelled, ran out of time, or left none): its `fail` is not a judgment. */
  noVerdict: boolean;
  endCode: string | null;
}

/** Waits for one reviewer run. A run still going when the wait ends is cancelled: it has no verdict (a review that could not finish is never a pass, and never a fail either). */
async function waitForReviewer(args: AdvanceStartArgs, role: string, firstRunId: string, restart: () => Promise<string | null>, mayContinue: boolean, oneShot: boolean, headStands: () => Promise<"same" | "moved" | "unknown">): Promise<(Verdict & { secondRun: boolean }) | { end: Result }> {
  const { accountId, userId, workItemId } = args;
  let runId = firstRunId;
  let waited = 0;
  let out = await advanceReviewerOutcomeStep(accountId, runId);
  let pendingWaited = 0;
  let continued = 0;
  // A first run left a note and could not be continued (a setting or a limit refuses it): a fresh run would not see what it found, so it goes to a person.
  let stranded = false;
  for (let restarts = 0; ; restarts++) {
    // A run that is at work is waited for until its own limit has passed, however long this driver has watched it (seats are watched one after another, and a run's age is
    // its own). A run that has said nothing for a while is given up on as early as ever.
    const atWork = (o: typeof out): boolean => o.alive !== undefined && o.alive.idleMs < REVIEW_IDLE_DEAD_MS && o.alive.ageMs < o.alive.limitMs + REVIEW_LIMIT_MARGIN_MS;
    while (!out.done && (waited < REVIEW_WAIT_MS || atWork(out)) && pendingWaited < RUNNER_PENDING_CEILING_MS) {
      const queued = out.queuedOnRunner;
      const pause = tieredPause(waited + pendingWaited, REVIEW_POLL_TIERS);
      await sleep(pause);
      if (queued) pendingWaited += pause;
      else waited += pause;
      out = await advanceReviewerOutcomeStep(accountId, runId);
    }
    // D#599 PL-2: the run was queued on a side the item has left; the same review starts again on the new side (keyed by the worker) and is waited for here.
    if (out.done && out.failureReason === PLACEMENT_CHANGED && restarts < PLACEMENT_RESTARTS_MAX) {
      const again = await restart();
      if (again !== null && again !== runId) {
        await advanceLogStep("advance.review_restarted", { work_item_id: workItemId, from_run_id: runId, run_id: again, role, reason: PLACEMENT_CHANGED });
        runId = again;
        out = await advanceReviewerOutcomeStep(accountId, runId);
        continue;
      }
    }
    // D#2 H14c-3-3b-3 (C89): the reviewer ended at a limit. It is run again from its stored prompt and the child's verdict is the one recorded. A stop (halted, parked, waiting on an answer, item closed)
    // ends the workflow here, like every other seat: no re-run follows a stop that was already recorded. Today's path (null) reads the run as a review with no verdict.
    // A cloud review has at most two runs: one continuation, and only while the pull request is still on the head the first run's note was written for. A runner's review is
    // continued as any seat is.
    const mayGoOn = oneShot ? mayContinue && continued < 1 && out.lastRun !== true : continued < MAX_CONTINUATIONS_PER_WORK_ITEM;
    if (out.done && LIMIT_END_STATUSES.includes(out.status) && mayGoOn) {
      const head = oneShot ? await headStands() : "same";
      if (head === "same") {
        const next = await continueSeat(args, workItemId, "reviewer", out.tailRunId);
        if (next !== null && "end" in next) return next;
        if (next !== null) {
          continued++;
          runId = next.runId;
          waited = 0;
          pendingWaited = 0;
          out = await advanceReviewerOutcomeStep(accountId, runId);
          continue;
        }
      }
      // A head that could not be read is not a moved head: the note still stands, and no run may start without it.
      stranded = oneShot && head !== "moved" && out.noted === true;
    }
    break;
  }
  const secondRun = oneShot && (continued > 0 || !mayContinue || stranded || out.lastRun === true);
  if (!out.done) {
    await advanceCancelStep(accountId, userId, workItemId, out.tailRunId);
    await advanceLogStep("advance.review_wait_timeout", { work_item_id: workItemId, run_id: runId, role });
    return { role, runId, verdict: "fail", securityNeeded: false, environmentFailure: false, unverifiable: false, noVerdict: true, endCode: secondRun ? "time_limit" : "wait_timeout", secondRun };
  }
  return { role, runId, verdict: out.verdict, securityNeeded: out.securityNeeded, environmentFailure: out.environmentFailure, unverifiable: out.unverifiable === true, noVerdict: out.noVerdict === true, endCode: secondRun && out.noVerdict === true && out.status === "timed_out" ? "time_limit" : (out.endCode ?? null), secondRun };
}

/**
 * One reviewer, waited for until it gives a verdict. A run that ends without one (killed at a memory limit, a lost runner, cancelled, out of time) is never
 * used as a verdict: the reviewer is started again on the same head under a new attempt key, until its runs have ended that way twice (one re-run, `noVerdictEndsBound()`; or
 * fewer, when the fix-round limit is lower). Then the entry goes back marked `noVerdict` and the round hands the item to a person. A spending limit that
 * denies a re-run is a pause, like any reviewer start's.
 */
async function reviewUntilVerdict(args: AdvanceStartArgs, ctx: ReviewCtx, pr: { number: number; headSha: string; baseRef: string; branch: string }, role: string, firstRunId: string, prior: Array<{ role: string; runId: string }>, rereview: number, attemptOf: Map<string, number>): Promise<{ verdict: Verdict; pause: { pause: string; attempt: number } | null } | { end: Result }> {
  const { accountId, userId, workItemId } = args;
  let runId = firstRunId;
  for (let ends = 1; ; ends++) {
    const v = await waitForReviewer(args, role, runId, async () => (await advanceStartReviewerStep(accountId, userId, workItemId, args.haltEpoch, ctx, pr, role, prior, rereview, (attemptOf.get(role) ?? 0) > 0 ? attemptOf.get(role) : undefined)).runId, ends === 1, ctx.executionMode !== "runner_local",
      // The head is asked of GitHub again: a note is void on a head that moved, and the round then reviews the new one. Only an answer naming another head says it moved.
      async () => {
        for (let tries = 0; ; tries++) {
          const now = await advanceFindPrStep(ctx);
          if (now.ok) return now.headSha === pr.headSha ? "same" : "moved";
          if (tries >= CONTINUE_BUSY_RETRIES) return "unknown";
          await sleep(CONTINUE_BUSY_SLEEP_MS);
        }
      });
    if ("end" in v) return v;
    if (!v.noVerdict) return { verdict: v, pause: null };
    // A run that replaced a lost one, or a continuation, was the second: there is no third.
    const next = v.secondRun ? { rerun: false, attempt: 0 } : await advanceReviewRerunStep(accountId, userId, workItemId, args.haltEpoch, pr.headSha, rereview, role, ends, v.endCode);
    if (!next.rerun) {
      await advanceLogStep("advance.review_no_verdict", { work_item_id: workItemId, role, run_id: v.runId, reason: v.endCode, ends });
      return { verdict: v, pause: null };
    }
    const again = await advanceStartReviewerStep(accountId, userId, workItemId, args.haltEpoch, ctx, pr, role, prior, rereview, next.attempt, v.endCode ?? "no_verdict");
    const pause = pauseOf(again.reason);
    if (pause !== null) {
      await waitOnHead(args, "review", pause, next.attempt, pr, rereview);
      return { verdict: v, pause: { pause, attempt: next.attempt } };
    }
    // A start that did not give a NEW run cannot be waited for again: the round goes to a person with this reviewer's missing verdict.
    if (again.runId === null || again.runId === runId) {
      await advanceLogStep("advance.review_no_verdict", { work_item_id: workItemId, role, run_id: v.runId, reason: again.reason ?? v.endCode, ends });
      return { verdict: v, pause: null };
    }
    await advanceLogStep("advance.review_rerun", { work_item_id: workItemId, role, from_run_id: runId, run_id: again.runId, reason: v.endCode, ends });
    attemptOf.set(role, next.attempt);
    runId = again.runId;
  }
}

/**
 * D#483 S5-k1d: a wait fact of a review or a fix round. Besides the pause and the attempt it carries the head, the pull request and the re-review round the ask was
 * for, so the sweep resumes only while that head is still the head, and restarts the review at the round it was in.
 */
async function waitOnHead(args: AdvanceStartArgs, stage: "review" | "fix_round", pause: string, attempt: number, pr: { number: number; headSha: string }, rereview: number, tail = ""): Promise<void> {
  await advanceEventStep(args.accountId, args.userId, args.workItemId, {
    kind: "stage_waiting",
    stage,
    code: pause,
    attempt,
    dedupeKey: `wait:${stage}:${pr.headSha}:${rereview}:${attempt}${tail}`,
    headSha: pr.headSha,
    prNumber: pr.number,
    round: rereview,
  });
}

/** The worker's reason for a reviewer of an item halted for a refused public change (`PUBLISH_HALTED` in the worker; a workflow body imports no value from a package). */
const PUBLISH_HALTED = "publish_halted";

/**
 * Starts the given roles in parallel (each keyed by head and role) and waits for each; a role that could not start has no verdict.
 *
 * D#483 S5-k1d: a reviewer a spending limit denied is a wait, not a refusal. The roles that started keep running; only the denied ones are asked again (five minutes
 * later, each ask a new attempt with its own key), for up to four hours. Reviewer runs of this head and round that already exist (an earlier ask of this review, or a
 * restart of it by the sweep) are used as they are and never asked for again. After the four hours a pause is still the answer: the caller ends `review_paused:<pause>`,
 * which is no failure, and the sweep starts the review again when the limit allows it.
 */
async function runReviewers(args: AdvanceStartArgs, ctx: ReviewCtx, pr: { number: number; headSha: string; baseRef: string; branch: string }, roles: string[], prior: Array<{ role: string; runId: string }>, round: number, rereview = 0, askDue = false): Promise<{ verdicts: Verdict[]; refused: string[]; refusedWhy: Record<string, string>; paused: { pause: string; attempt: number } | null; end?: Result; scanDue?: true }> {
  const { accountId, userId, workItemId } = args;
  const answers = new Map<string, StartedReviewer>();
  const attemptOf = new Map<string, number>();
  for (const k of await advanceReviewRunsStep(accountId, userId, workItemId, args.haltEpoch, pr.headSha, rereview)) if (roles.includes(k.role)) answers.set(k.role, { role: k.role, runId: k.runId, reason: null });
  let attempt = firstAttemptOf(args);
  const clocks = newClocks();
  let pending = roles.filter((r) => !answers.has(r));
  for (;;) {
    const asked = await Promise.all(
      pending.map((role) => {
        attemptOf.set(role, attempt);
        // The roles asked together are named, so that a spending question prices all of them and not the one whose refusal came first.
        return advanceStartReviewerStep(accountId, userId, workItemId, args.haltEpoch, ctx, pr, role, prior, rereview, attempt > 0 ? attempt : undefined, undefined, pending.length > 1 ? pending : undefined);
      }),
    );
    for (const a of asked) answers.set(a.role, a);
    const denied = asked.filter((a) => a.runId === null && pauseOf(a.reason) !== null);
    if (denied.length === 0) break;
    // A spend denial left a keyed run row, so it decides (clock and attempt) when it is in the mix; an all-capacity round keeps its attempt.
    const pause = (denied.find((d) => !isCapacityWait(d.reason)) ?? denied[0]!).reason as string;
    await waitOnHead(args, "review", pause, attempt, pr, rereview, waitTail(clocks, pause));
    if (outOfTime(clocks, pause)) return { verdicts: [], refused: [], refusedWhy: {}, paused: { pause, attempt } };
    if (waitedOn(clocks, pause) === 0) await advanceLogStep("advance.stage_waiting", { work_item_id: workItemId, at: "review_start", reason: pause });
    if (await sleepOn(clocks, pause)) attempt += 1;
    // The wait may have outlasted what the review was loaded with: while nobody of this round has started, ask again whether the scan's fix round is due.
    if (askDue && [...answers.values()].every((a) => a.runId === null)) {
      const now = await advanceReviewLoadStep(accountId, userId, workItemId, args.haltEpoch, null);
      if (now.ok && now.scanFixPending) return { verdicts: [], refused: [], refusedWhy: {}, paused: null, scanDue: true };
    }
    pending = denied.map((d) => d.role);
  }
  const started = roles.map((role) => answers.get(role) as StartedReviewer);
  await advanceLogStep("advance.review_started", {
    work_item_id: workItemId,
    round,
    rereview,
    pr: pr.number,
    head: pr.headSha.slice(0, 12),
    started: started.filter((s) => s.runId !== null).map((s) => s.role).join(","),
    refused: started.filter((s) => s.runId === null).map((s) => `${s.role}:${s.reason ?? "none"}`).join(","),
  });
  // The item was halted for a public change the scan refuses and a fix did not clear: it is at Needs a person already, so the review ends here with nothing recorded.
  if (started.length > 0 && started.every((s) => s.runId === null && s.reason === PUBLISH_HALTED)) {
    await stopped(args, "review", PUBLISH_HALTED, { head: pr.headSha, pr: pr.number });
    return { verdicts: [], refused: [], refusedWhy: {}, paused: null, end: { status: "needs_human", detail: PUBLISH_HALTED } };
  }
  // The runner's daily limit refused every reviewer that did not start: the round waits for the day to roll over (one fact, then the workflow ends; the sweep resumes it).
  // The fact is written NOW, when the refusal happened, not after the started reviewers reach their verdicts: the sweep measures the reset from it, so a sibling that runs past
  // UTC midnight must not push the resume a day out. The started reviewers are still followed to their verdicts below; the restart finds them by their keys.
  // Any other refusal in the mix keeps the stop.
  const refusedStarts = started.filter((s) => s.runId === null);
  const waitAttempt = Math.max(0, ...refusedStarts.map((s) => attemptOf.get(s.role) ?? attempt));
  const parkedFor = parkFor(refusedStarts.map((s) => s.reason));
  if (parkedFor !== null) {
    await waitOnHead(args, "review", parkedFor, waitAttempt, pr, rereview);
    await advanceLogStep("advance.stage_waiting", { work_item_id: workItemId, at: "review_start", reason: parkedFor });
  }
  const verdicts: Verdict[] = [];
  for (const s of started) {
    if (s.runId !== null) {
      const got = await reviewUntilVerdict(args, ctx, pr, s.role, s.runId, prior, rereview, attemptOf);
      if ("end" in got) return { verdicts: [], refused: [], refusedWhy: {}, paused: null, end: got.end };
      if (got.pause !== null) return { verdicts: [], refused: [], refusedWhy: {}, paused: got.pause };
      verdicts.push(got.verdict);
    }
  }
  if (parkedFor !== null) return { verdicts: [], refused: [], refusedWhy: {}, paused: { pause: parkedFor, attempt: waitAttempt } };
  // Who was refused, and the worker's closed reason for each (a role setting, the runner's daily limit, ...): the stop's code names the reason, so the card and Needs you can say it.
  const refusedWhy: Record<string, string> = {};
  for (const s of started) if (s.runId === null && s.reason !== null && s.reason !== undefined) refusedWhy[s.role] = s.reason;
  return { verdicts, refused: started.filter((s) => s.runId === null).map((s) => s.role), refusedWhy, paused: null };
}

/**
 * D#483 S5-k1d: the executor's fix round start, asked until a spending limit allows it. The first ask is attempt `firstAttempt`; while a limit denies it the pull request
 * stays where it is, each denied ask leaves the stage's wait fact on the head, and the next ask (five minutes later, up to four hours) is a new attempt with its own key.
 * Any answer that is not a limit pause (a start, a halt, any other refusal) ends the wait and is returned as it came.
 */
async function askFixUntilAllowed(args: AdvanceStartArgs, ctx: ReviewCtx, pr: { number: number; headSha: string; branch: string }, round: number, failing: Array<{ role: string; runId: string }>, rereview: number, person = false, scan = false): Promise<{ fix: FixOut; attempt: number; pause: string | null }> {
  const { accountId, userId, workItemId, actionId } = args;
  let attempt = firstAttemptOf(args);
  const clocks = newClocks();
  for (;;) {
    const fix = await advanceStartFixStep(accountId, userId, workItemId, args.haltEpoch, ctx, pr, actionId, round, failing, rereview, attempt > 0 ? attempt : undefined, person, ...(scan ? [scan] : []));
    const pause = fix.ok ? null : pauseOf(fix.reason);
    if (pause === null) return { fix, attempt, pause: null };
    await waitOnHead(args, "fix_round", pause, attempt, pr, rereview, waitTail(clocks, pause));
    if (outOfTime(clocks, pause)) return { fix, attempt, pause };
    if (waitedOn(clocks, pause) === 0) await advanceLogStep("advance.stage_waiting", { work_item_id: workItemId, at: "fix_start", reason: pause });
    if (await sleepOn(clocks, pause)) attempt += 1;
  }
}

/** The two answers a step gives when the item was halted: still halted, or halted and resumed since this workflow started. */
const isHaltReason = (reason: string | null | undefined): boolean => reason === "item_halted" || reason === "halted_since_approval";

/** A halt ends this workflow with one recorded stop. It never retries and never polls: only a person's later approval starts a new one. */
async function haltedEnd(args: AdvanceStartArgs, at: string): Promise<Result> {
  await stopped(args, at, "halted");
  return { status: "stopped", detail: "halted" };
}

/** D#7 DP4b-2: the run asked a question that waits for a person. One `stopped` fact, then this workflow ends: it does not poll and does not retry. The stage is unchanged. */
async function waitingOnAnswer(args: AdvanceStartArgs, runId: string): Promise<Result> {
  await advanceLogStep("advance.stopped", { work_item_id: args.workItemId, at: "decision", reason: "waiting_on_answer", run_id: runId });
  await advanceEventStep(args.accountId, args.userId, args.workItemId, { kind: "stopped", dedupeKey: `decision:${runId}`, code: "waiting_on_answer", runId });
  return { status: "stopped", detail: "waiting_on_answer" };
}

/** A fact of the item: the driver stopped, and why. One per approval and reason. */
async function stopped(args: AdvanceStartArgs, at: string, code: string, extra: { head?: string; pr?: number; round?: number; reasons?: string[] } = {}): Promise<void> {
  const { accountId, userId, workItemId, actionId } = args;
  if (isHaltReason(code)) code = "halted";
  await advanceLogStep("advance.stopped", { work_item_id: workItemId, at, reason: code });
  await advanceEventStep(accountId, userId, workItemId, {
    kind: "stopped",
    dedupeKey: `stop:${actionId}:${at}:${code}`.slice(0, 200),
    code: code.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^[^a-z]+/, "x").slice(0, 64),
    ...(extra.head ? { headSha: extra.head } : {}),
    ...(extra.pr ? { prNumber: extra.pr } : {}),
    ...(extra.round !== undefined ? { round: extra.round } : {}),
    ...(extra.reasons !== undefined && extra.reasons.length > 0 ? { reasons: extra.reasons } : {}),
  });
}

/**
 * D#6 R5b-2a (body R5b.4): waits out a cloud-verified pull request's quiet period. Each pass reads the head from GitHub again and asks the worker
 * whether the reviewers may start on it; a push in between (seen by the webhook, or by the head having moved) restarts the ten minutes. Answers the
 * head and context to review, or the end of the workflow: no key (`review_key_missing`, the gate's recorded reason; a later press of Approve
 * or Check the build reviews the current head once a key is connected again), or a repository that left the mode (it is reviewed the way its new
 * mode is: the context is loaded again and the normal path goes on).
 */
async function awaitVerifiedQuiet(args: AdvanceStartArgs, ctx: ReviewCtx, first: PrFound, pinned: number | null): Promise<{ ctx: ReviewCtx; found: PrFound } | { end: Result }> {
  const { accountId, userId, workItemId } = args;
  let found = first;
  let seen: string | null = null;
  for (let i = 0; i < MAX_QUIET_CHECKS; i++) {
    const gate = await advanceVerifiedGateStep(accountId, userId, workItemId, args.haltEpoch, { number: found.number, headSha: found.headSha }, seen);
    seen = found.headSha;
    if (gate.state === "dispatch") return { ctx, found };
    if (gate.state === "wait") {
      await sleep(gate.waitMs);
      const again = await advanceFindPrStep(ctx);
      if (!again.ok) {
        await stopped(args, "review_pr", again.reason);
        return { end: { status: "no_pr", detail: again.reason } };
      }
      found = again;
      continue;
    }
    if (gate.state === "not_verified") {
      const loaded = await advanceReviewLoadStep(accountId, userId, workItemId, args.haltEpoch, pinned);
      if (!loaded.ok) {
        if (isHaltReason(loaded.reason)) return { end: await haltedEnd(args, "review_load") };
        await stopped(args, "review_load", loaded.reason);
        return { end: { status: "failed", detail: `review_${loaded.reason}` } };
      }
      const next: ReviewCtx = { repoId: loaded.repoId, owner: loaded.owner, name: loaded.name, issue: loaded.issue, tier: loaded.tier, specVersion: loaded.specVersion, acceptanceFiles: loaded.acceptanceFiles, fixRoundsStarted: loaded.fixRoundsStarted, debaterEnabled: loaded.debaterEnabled, executionMode: loaded.executionMode, recordedPr: loaded.recordedPr, prExecutionMode: loaded.prExecutionMode, branch: loaded.branch, ...(loaded.child ? { child: true as const } : {}) };
      const again = await advanceFindPrStep(next);
      if (!again.ok) {
        await stopped(args, "review_pr", again.reason);
        return { end: { status: "no_pr", detail: again.reason } };
      }
      return { ctx: next, found: again };
    }
    if (gate.state === "round_cap" || gate.state === "compute_cap") {
      // D#6 R5b-2b-i: no reviewer is started. The gate's outcome is "ready, a person merges" with the cap as its reason, and the stop is recorded so the gate line shows.
      const code = gate.state === "round_cap" ? "review_round_cap" : "review_compute_cap";
      await advanceEventStep(accountId, userId, workItemId, { kind: "merge_gate", dedupeKey: `${found.headSha}:ready_human_merges:${code}`, code: "ready_human_merges", reasons: [code], headSha: found.headSha, prNumber: found.number });
      await stopped(args, "review", code, { head: found.headSha, pr: found.number });
      return { end: { status: "ready_human_merges", detail: code } };
    }
    if (gate.state === "key_missing") {
      await stopped(args, "review", "review_key_missing", { head: found.headSha, pr: found.number });
      return { end: { status: "needs_human", detail: "review_key_missing" } };
    }
    if (isHaltReason(gate.reason)) return { end: await haltedEnd(args, "review_quiet") };
    await stopped(args, "review", gate.reason ?? "review_gate_refused", { head: found.headSha, pr: found.number });
    return { end: { status: "needs_human", detail: gate.reason ?? "review_gate_refused" } };
  }
  await stopped(args, "review", "review_quiet_period_unsettled", { head: found.headSha, pr: found.number });
  return { end: { status: "needs_human", detail: "review_quiet_period_unsettled" } };
}

/**
 * D#598 P7b: records a round's verdicts once the head's CI and repo-wide guards have finished. The recording step itself refuses (`ci_pending`, nothing
 * written) while they run; this only asks again every minute. After two hours the answer is `ci_wait_timeout`, which stops the item for a person.
 */
async function recordWhenCiSettled(args: AdvanceStartArgs, input: Parameters<typeof advanceRecordRoundStep>[4]): Promise<RoundOut> {
  let round = await advanceRecordRoundStep(args.accountId, args.userId, args.workItemId, args.haltEpoch, input);
  for (let waited = 0; round.decision === "ci_pending" && waited < CI_WAIT_MS; ) {
    const pause = tieredPause(waited, CI_POLL_TIERS);
    await sleep(pause);
    waited += pause;
    round = await advanceRecordRoundStep(args.accountId, args.userId, args.workItemId, args.haltEpoch, input);
  }
  if (round.decision === "ci_pending") {
    await advanceLogStep("advance.ci_wait_timeout", { work_item_id: args.workItemId, pr: input.prNumber, head: input.headSha.slice(0, 12), ci_reasons: (round.ciStop ?? []).join(",") });
    return { ...round, decision: "ci_wait_timeout" };
  }
  return round;
}

/**
 * D#598 P7c: the delta re-check of a head that is only a merge of the base branch. Not being one answers `full_review` at once (no wait, nothing recorded).
 * Being one waits for the head's CI like a full review does (same cadence and limit as `recordWhenCiSettled`), then records it.
 */
async function recheckMergeOnly(args: AdvanceStartArgs, input: Parameters<typeof advanceRecordMergeOnlyStep>[4]): Promise<MergeOnlyOut> {
  let out = await advanceRecordMergeOnlyStep(args.accountId, args.userId, args.workItemId, args.haltEpoch, input);
  for (let waited = 0; out.decision === "ci_pending" && waited < CI_WAIT_MS; ) {
    const pause = tieredPause(waited, CI_POLL_TIERS);
    await sleep(pause);
    waited += pause;
    out = await advanceRecordMergeOnlyStep(args.accountId, args.userId, args.workItemId, args.haltEpoch, input);
  }
  if (out.decision === "ci_pending") {
    await advanceLogStep("advance.ci_wait_timeout", { work_item_id: args.workItemId, pr: input.prNumber, head: input.headSha.slice(0, 12), ci_reasons: (out.ciStop ?? []).join(",") });
    return { decision: "ci_wait_timeout", reason: null, ...(out.ciStop ? { ciStop: out.ciStop } : {}) };
  }
  return out;
}

/**
 * The review of an open pull request: reviewers on the head, all verdicts gathered, then recorded; the merge gate when
 * everyone passed; a fix round (a RESUME of the build's session) when someone asked for changes; then the review again on
 * the new head. See the file header for every way it stops.
 */
/**
 * Waits for a fix run to end, restarting it on the new side when its item moved there (D#599 PL-2, keyed by the worker). Answers the run followed last and
 * how it stands: `done` false when the wait ran out.
 */
/** The closed code a failed fix round is recorded under. A round that wrote no report block has a code of its own, with the card's words (@fx/core FIX_REPORT_MISSING_STOP_CODE). */
function fixRunCode(fixed: BuildRunOutcome): string {
  return fixed.failureReason === "report_block_missing" ? "fix_report_block_missing" : `run_${fixed.status}`.replace(/[^a-z0-9_]/g, "_");
}

async function followFix(args: AdvanceStartArgs, ctx: ReviewCtx, pr: { number: number; headSha: string; branch: string }, round: number, failing: Array<{ role: string; runId: string }>, rereview: number, runId: string, attempt: number, person = false, scan = false): Promise<{ runId: string; fixed: BuildRunOutcome; end?: Result }> {
  const { accountId, userId, workItemId, actionId } = args;
  let waited = 0;
  let fixed = await advanceBuildOutcomeStep(accountId, runId);
  let pendingWaited = 0;
  for (let restarts = 0; ; restarts++) {
    while (!fixed.done && waited < BUILD_WAIT_MS && pendingWaited < RUNNER_PENDING_CEILING_MS) {
      const queued = fixed.queuedOnRunner;
      const pause = tieredPause(waited + pendingWaited, BUILD_POLL_TIERS);
      await sleep(pause);
      if (queued) pendingWaited += pause;
      else waited += pause;
      fixed = await advanceBuildOutcomeStep(accountId, runId);
    }
    // D#599 PL-2: the fix run was queued on a side the item has left; the same fix round starts again on the new side (keyed by the worker).
    if (fixed.done && fixed.failureReason === PLACEMENT_CHANGED && restarts < PLACEMENT_RESTARTS_MAX) {
      const again = await advanceStartFixStep(accountId, userId, workItemId, args.haltEpoch, ctx, pr, actionId, round, failing, rereview, attempt > 0 ? attempt : undefined, person, ...(scan ? [scan] : []));
      if (again.ok && again.runId !== null && again.runId !== runId) {
        await advanceLogStep("advance.fix_restarted", { work_item_id: workItemId, from_run_id: runId, run_id: again.runId, reason: PLACEMENT_CHANGED });
        runId = again.runId;
        fixed = await advanceBuildOutcomeStep(accountId, again.runId);
        continue;
      }
    }
    // D#2 H14c-3-3b-2: a fix round that ended at a limit is continued (or parked with its reason) before the caller records a failed round.
    const next = await continueLimitEnds(args, runId, fixed);
    if ("end" in next) return { runId, fixed, end: next.end };
    return { runId: next.runId, fixed: next.outcome };
  }
}

/**
 * The one automatic fix round after the scan refused a first publish. The worker appends the refusal list; publishing the round's change (and halting the item
 * when it is refused again or changed nothing) is what every fix round after such a refusal already does, so this only runs the round. When the round cannot
 * start, the review goes on as it would without it and the merge gate halts the item.
 */
async function scanFixRound(args: AdvanceStartArgs, ctx: ReviewCtx): Promise<{ ctx: ReviewCtx } | { end: Result }> {
  const { accountId, userId, workItemId, actionId } = args;
  const found = await advanceFindPrStep(ctx);
  if (!found.ok) return { ctx };
  const pr = { number: found.number, headSha: found.headSha, branch: found.branch };
  const gate = await fixGatePhase(args);
  if (gate !== null) return { end: gate };
  const round = (ctx.fixRoundsStarted ?? 0) + 1;
  const ask = await askFixUntilAllowed(args, ctx, pr, round, [], 0, false, true);
  if (ask.pause !== null) return { end: await pausedEnd(workItemId, "fix_round", ask.pause, ask.attempt) };
  if (isHaltReason(ask.fix.reason)) return { end: await haltedEnd(args, "scan_fix") };
  if (!ask.fix.ok || ask.fix.runId === null) {
    await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "scan_fix", reason: ask.fix.reason ?? "none" });
    // A round is already live: reviewing now could halt the item under it.
    return ask.fix.reason === "already_running" ? { end: { status: "fix_refused", detail: "already_running" } } : { ctx };
  }
  const next: ReviewCtx = { ...ctx, fixRoundsStarted: round };
  const { runId, fixed, end } = await followFix(args, next, pr, round, [], 0, ask.fix.runId, ask.attempt, false, true);
  if (end) return { end };
  const failed = async (code: string, halt = false): Promise<{ end: Result }> => {
    await advanceEventStep(accountId, userId, workItemId, { kind: "fix_round_failed", dedupeKey: `fixfail:${pr.headSha}:${actionId}:scan`, code, headSha: pr.headSha, runId });
    // The round ran and published nothing: the item goes to a person with the recorded scan code instead of waiting at changes requested.
    if (halt) await advanceHaltUnpublishedStep(accountId, userId, workItemId, args.haltEpoch);
    return { end: { status: "fix_failed", detail: code } };
  };
  if (!fixed.done) {
    await advanceCancelStep(accountId, userId, workItemId, fixed.tailRunId);
    // Still queued on a runner: the round never ran for want of capacity, so the item is left as it was.
    return failed("wait_timeout", !fixed.queuedOnRunner);
  }
  await advanceLogStep("advance.fixed", { work_item_id: workItemId, round, run_id: runId, run_status: fixed.status, scan: true });
  if (fixed.status === "succeeded") {
    const decision = await advanceDecisionStep(accountId, userId, workItemId, args.haltEpoch, fixed.tailRunId);
    if (isHaltReason(decision)) return { end: await haltedEnd(args, "decision") };
    if (decision === "parked") return { end: await waitingOnAnswer(args, fixed.tailRunId) };
  }
  const noCommit = fixed.status === "failed" && fixed.failureReason === "no_commit";
  if (fixed.status === "failed" && fixed.checkNotRun === "out_of_scope") return { end: await stopOutsideScope(args, runId, fixed.tailRunId, "fix") };
  if (fixed.status === "failed" && fixed.checkNotRun === "sandbox_unavailable") return { end: await stopFixNoSandbox(args, runId, fixed.tailRunId, "scan_fix", CHECK_NOT_RUN_SANDBOX_FIX) };
  // A cancelled run (a person, or no room for it) and one a spending limit refused are left as they are; a run that failed of itself halts.
  if (fixed.status !== "succeeded" && !noCommit) return failed(fixRunCode(fixed), fixed.status !== "cancelled" && fixed.status !== "refused_spend");
  const after = await advanceFindPrStep(next);
  if (!after.ok) {
    await stopped(args, "review_pr", after.reason);
    return { end: { status: "no_pr", detail: after.reason } };
  }
  if (fixed.status === "succeeded") await advanceFollowUpsStep(accountId, fixed.tailRunId);
  // Nothing pushed. A round whose publish was settled has already halted the item and the review below starts no run; one whose publish never ran leaves it to the merge gate's halt.
  if (after.headSha === pr.headSha) return { ctx: next };
  const descent = await advanceFixDescentStep(next, pr.headSha, after.headSha);
  if (descent.state !== "descends" && descent.state !== "not_needed") return failed(descent.state === "rewritten" ? "branch_rewritten" : "compare_unavailable");
  if (fixed.status !== "succeeded") return failed(fixRunCode(fixed));
  return { ctx: next };
}

/**
 * The one fix round owed after a publish was refused because the public main moved in the same places and the merge conflicts. The worker tells the run to merge the
 * base (and refuses once it is no longer owed); publishing its change is what every fix round's end already does. It counts toward the item's fix rounds and waits on
 * spending limits as they do. When it cannot start, the refusal stays as recorded: an item already at Needs a person stops there, any other is reviewed as before.
 */
async function baseFixRound(args: AdvanceStartArgs, ctx: ReviewCtx): Promise<{ ctx: ReviewCtx } | { end: Result }> {
  const { accountId, userId, workItemId, actionId } = args;
  const found = await advanceFindPrStep(ctx);
  if (!found.ok) return { ctx };
  const pr = { number: found.number, headSha: found.headSha, branch: found.branch };
  const cannot = async (reason: string): Promise<{ ctx: ReviewCtx } | { end: Result }> => {
    await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "base_fix", reason });
    return (await advanceStageStep(accountId, workItemId)) === "needs_human" ? { end: { status: "needs_human", detail: reason } } : { ctx };
  };
  const gate = await fixGatePhase(args);
  if (gate !== null) return { end: gate };
  const round = (ctx.fixRoundsStarted ?? 0) + 1;
  const withMerge: ReviewCtx = { ...ctx, mergeBase: true };
  const ask = await askFixUntilAllowed(args, withMerge, pr, round, [], 0);
  if (ask.pause !== null) return { end: await pausedEnd(workItemId, "fix_round", ask.pause, ask.attempt) };
  if (isHaltReason(ask.fix.reason)) return { end: await haltedEnd(args, "base_fix") };
  // A round is already live: reviewing now would be of a head it is about to move.
  if (ask.fix.reason === "already_running") return { end: { status: "fix_refused", detail: "already_running" } };
  if (!ask.fix.ok || ask.fix.runId === null) return cannot(ask.fix.reason ?? "refused");
  const next: ReviewCtx = { ...ctx, fixRoundsStarted: round };
  const { runId, fixed, end } = await followFix(args, { ...next, mergeBase: true }, pr, round, [], 0, ask.fix.runId, ask.attempt);
  if (end) return { end };
  const failed = async (code: string): Promise<{ end: Result }> => {
    await advanceEventStep(accountId, userId, workItemId, { kind: "fix_round_failed", dedupeKey: `fixfail:${pr.headSha}:${actionId}:base`, code, headSha: pr.headSha, runId });
    return { end: { status: "fix_failed", detail: code } };
  };
  if (!fixed.done) {
    await advanceCancelStep(accountId, userId, workItemId, fixed.tailRunId);
    return failed("wait_timeout");
  }
  await advanceLogStep("advance.fixed", { work_item_id: workItemId, round, run_id: runId, run_status: fixed.status, base: true });
  if (fixed.status === "failed" && fixed.checkNotRun === "sandbox_unavailable") return { end: await stopFixNoSandbox(args, runId, fixed.tailRunId, "base_fix", CHECK_NOT_RUN_SANDBOX_FIX) };
  // The prompt offers `cannot_fix` here too: a round that says so and left the branch where it was goes to a person, as in the review loop. A base merge that did move the head goes on.
  const noCommit = fixed.status === "failed" && fixed.failureReason === "no_commit";
  if (fixed.cannotFix === true && (fixed.status === "succeeded" || noCommit)) {
    let now = noCommit ? null : await advanceFindPrStep(ctx);
    // The head decides whether the round pushed: a read that fails is made once more, and if it fails again a person gets the item rather than the answer being dropped.
    if (now !== null && !now.ok) now = await advanceFindPrStep(ctx);
    if (now === null || !now.ok || now.headSha === pr.headSha) return { end: await stopCannotFix(args, runId, fixed.tailRunId) };
  }
  if (fixed.status !== "succeeded") return failed(fixRunCode(fixed));
  const decision = await advanceDecisionStep(accountId, userId, workItemId, args.haltEpoch, fixed.tailRunId);
  if (isHaltReason(decision)) return { end: await haltedEnd(args, "decision") };
  if (decision === "parked") return { end: await waitingOnAnswer(args, fixed.tailRunId) };
  await advanceFollowUpsStep(accountId, fixed.tailRunId);
  return { ctx: next };
}

/** The fixed code the driver stops with when a person's fix round pushed nothing: the person asked for a change and none was made, so nothing is reviewed or merged. */
const PERSON_FIX_NO_CHANGE = "person_fix_pushed_nothing";

/**
 * A person's Request changes: one fix round on the pull request's current head, before any review. The executor gets the person's note (a fenced run
 * note the worker adds and stamps applied) and the findings of any reviewer that asked for changes on this head. The round counts toward the item's fix
 * rounds and waits on spending limits as every fix round does. Answers the context to review the new head with, or the end of the workflow.
 */
async function personFixRound(args: AdvanceStartArgs, ctx: ReviewCtx, answered = false): Promise<{ ctx: ReviewCtx } | { end: Result }> {
  const { accountId, userId, workItemId, actionId } = args;
  const found = await advanceFindPrStep(ctx);
  if (!found.ok) {
    await stopped(args, "person_fix_pr", found.reason);
    return { end: { status: "no_pr", detail: found.reason } };
  }
  const pr = { number: found.number, headSha: found.headSha, branch: found.branch };
  // Reviewers that asked for changes on this very head: their findings go to the executor with the note. A pass, or a run with no verdict, adds nothing.
  const failing: Array<{ role: string; runId: string }> = [];
  // The Replace round (D#598 P1g-3a-2) carries no finding: its prompt is fixed words only.
  for (const r of answered ? [] : await advanceReviewRunsStep(accountId, userId, workItemId, args.haltEpoch, pr.headSha, 0)) {
    const o = await advanceReviewerOutcomeStep(accountId, r.runId);
    // So do the findings of a review that did not finish: nothing else would hand them on, and no fix round starts for them by itself.
    if (o.done && (o.unfinishedFindings === true || (!o.noVerdict && !o.environmentFailure && o.unverifiable !== true && o.verdict === "needs-fix"))) failing.push({ role: r.role, runId: r.runId });
  }
  const round = (ctx.fixRoundsStarted ?? 0) + 1;
  // D#598 P1g-3a-2: the Replace round's context carries the flag that gives its prompt the fixed words; the context the review goes on with never does.
  const roundCtx = <C extends ReviewCtx>(c: C): C => (answered ? { ...c, replaceRound: true as const } : c);
  const ask = await askFixUntilAllowed(args, roundCtx(ctx), pr, round, failing, 0, true);
  if (ask.pause !== null) return { end: await pausedEnd(workItemId, "fix_round", ask.pause, ask.attempt) };
  if (isHaltReason(ask.fix.reason)) return { end: await haltedEnd(args, "person_fix") };
  if (!ask.fix.ok || ask.fix.runId === null) {
    // D#598 P1g-3a-2: rounds used up, for the round an answer asks for: the answer stays waiting and the stop says so.
    const code = answered && ask.fix.reason === "max_fix_rounds" ? "branch_answer_rounds_used" : (ask.fix.reason ?? "refused");
    await stopped(args, "person_fix", code, { head: pr.headSha, pr: pr.number, round });
    return { end: { status: "fix_refused", detail: ask.fix.reason ?? undefined } };
  }
  const next: ReviewCtx = { ...ctx, fixRoundsStarted: round };
  const { runId, fixed, end } = await followFix(args, roundCtx(next), pr, round, failing, 0, ask.fix.runId, ask.attempt, true);
  if (end) return { end };
  const failed = async (code: string): Promise<{ end: Result }> => {
    await advanceEventStep(accountId, userId, workItemId, { kind: "fix_round_failed", dedupeKey: `fixfail:${pr.headSha}:${actionId}`, code, headSha: pr.headSha, runId });
    return { end: { status: "fix_failed", detail: code } };
  };
  if (!fixed.done) {
    await advanceCancelStep(accountId, userId, workItemId, fixed.tailRunId);
    return failed("wait_timeout");
  }
  await advanceLogStep("advance.fixed", { work_item_id: workItemId, round, run_id: runId, run_status: fixed.status, person: true });
  if (fixed.status === "succeeded") {
    const decision = await advanceDecisionStep(accountId, userId, workItemId, args.haltEpoch, fixed.tailRunId);
    if (isHaltReason(decision)) return { end: await haltedEnd(args, "decision") };
    if (decision === "parked") return { end: await waitingOnAnswer(args, fixed.tailRunId) };
  }
  const noCommit = fixed.status === "failed" && fixed.failureReason === "no_commit";
  if (fixed.status === "failed" && fixed.checkNotRun === "out_of_scope") return { end: await stopOutsideScope(args, runId, fixed.tailRunId, "person_fix") };
  if (fixed.status === "failed" && fixed.checkNotRun === "sandbox_unavailable") return { end: await stopFixNoSandbox(args, runId, fixed.tailRunId, "person_fix", CHECK_NOT_RUN_SANDBOX_CHANGES) };
  if (fixed.status !== "succeeded" && !noCommit) return failed(fixRunCode(fixed));
  const after = await advanceFindPrStep(next);
  if (!after.ok) {
    await stopped(args, "review_pr", after.reason);
    return { end: { status: "no_pr", detail: after.reason } };
  }
  // D#483 S5-b2d-1: a succeeded fix round whose pull request is found again records its follow-ups.
  if (fixed.status === "succeeded") await advanceFollowUpsStep(accountId, fixed.tailRunId);
  if (after.headSha === pr.headSha && answered) {
    // The refused round's change is already on the private branch, so a round with nothing more to add is not a failure: the sandbox's end publishes it, and the review follows.
    await advanceLogStep("advance.fix_no_change", { work_item_id: workItemId, run_id: runId, run_status: fixed.status, head: pr.headSha.slice(0, 12), roles: "answer" });
    return { ctx: next };
  }
  if (after.headSha === pr.headSha) {
    // Nothing was pushed for the person's request: stop and say so. The reviewers do not look again at a commit the person asked to change.
    await advanceEventStep(accountId, userId, workItemId, { kind: "fix_pushed_nothing", dedupeKey: `nothing:${pr.headSha}:${actionId}:person`, code: "person_request", headSha: pr.headSha, prNumber: pr.number, runId });
    await stopped(args, "person_fix", PERSON_FIX_NO_CHANGE, { head: pr.headSha, pr: pr.number, round });
    return { end: { status: "needs_human", detail: PERSON_FIX_NO_CHANGE } };
  }
  const descent = await advanceFixDescentStep(next, pr.headSha, after.headSha);
  if (descent.state !== "descends" && descent.state !== "not_needed") return failed(descent.state === "rewritten" ? "branch_rewritten" : "compare_unavailable");
  if (fixed.status !== "succeeded") return failed(fixRunCode(fixed));
  return fixed.baseFixOwed ? baseFixRound(args, next) : { ctx: next };
}

/**
 * D#6 PUBLIC-MERGE PR2b: the gate placed a merge order and the customer's runner merges the public pull request. Waits (a durable sleep, then one read of the order)
 * until it is over: merged (GitHub says so, read by the cloud), a head moved (review again), or a stop for a person with the order's fixed reason. An order past its
 * 60-minute deadline is expired by the step itself (`runner_merge_timeout`).
 */
async function waitForMergeOrder(args: AdvanceStartArgs, pr: { number: number; headSha: string }, reentries = 0, afterConflict = false, asks: OrderAsks, reenter: MergeAfterPass): Promise<{ next: "continue" } | { next: "end"; result: Result }> {
  const { accountId, userId, workItemId } = args;
  const stop = async (code: string, record: boolean): Promise<{ next: "end"; result: Result }> => {
    if (record) await advanceEventStep(accountId, userId, workItemId, { kind: "merge_gate", dedupeKey: `${pr.headSha}:order:${code}`, code: "ready_human_merges", reasons: [code], headSha: pr.headSha, prNumber: pr.number });
    await advanceLogStep("advance.merge_order", { work_item_id: workItemId, pr: pr.number, state: "stopped", code });
    return { next: "end", result: { status: "ready_human_merges", detail: code } };
  };
  for (let polls = 0; polls < MERGE_ORDER_MAX_POLLS; polls++) {
    const order = await advanceMergeOrderStep(accountId, userId, workItemId, args.haltEpoch);
    if (order.state === "merged") {
      await advanceLogStep("advance.merge_order", { work_item_id: workItemId, pr: pr.number, state: "merged", code: order.code ?? "" });
      return { next: "end", result: { status: "merged" } };
    }
    // D#694 B7-1: the runner put the pull request in GitHub's merge queue and the cloud saw the entry. The merge is recorded from GitHub's own events, so this wait ends.
    if (order.state === "enqueued") {
      await advanceLogStep("advance.merge_order", { work_item_id: workItemId, pr: pr.number, state: "enqueued", code: order.code ?? "" });
      return { next: "end", result: { status: "waiting", detail: "merge_enqueued" } };
    }
    if (order.state === "head_moved") {
      await advanceLogStep("advance.merge_order", { work_item_id: workItemId, pr: pr.number, state: "head_moved", code: order.code ?? "" });
      return { next: "continue" };
    }
    // D#483 S5-j2e-RUNNER: the direct gate waits on a busy repository and asks again after an unreadable resource; so does this path, bounded the same way (the busy wait's hour, one more ask
    // for an unreadable resource). The new ask places a new order. Past the bound the block is today's stop.
    if (order.state === "blocked" && ((isMergeBusy(order.code) && asks.busy < MERGE_REPO_BUSY_WAIT_MS / MERGE_REPO_BUSY_POLL_MS) || (order.code === "ordered_resource_unreadable" && asks.unreadable < 1))) {
      await advanceLogStep("advance.merge_order", { work_item_id: workItemId, pr: pr.number, state: "reask", code: order.code });
      await sleep(MERGE_REPO_BUSY_POLL_MS);
      const again = await reenter(args, pr, afterConflict, reentries, isMergeBusy(order.code) ? { ...asks, busy: asks.busy + 1 } : { ...asks, unreadable: asks.unreadable + 1 });
      return again === null ? { next: "continue" } : { next: "end", result: again };
    }
    // D#483 S5-j2e-RUNNER: a block for an overlap starts the round from the facts the runner sent (the step checks the gate's reasons); anything else about it is today's stop.
    if (order.state === "blocked" && (order.code === "overlap_unreviewed" || order.code === "ordered_resource_out_of_order")) {
      const round = await conflictRound(args, pr, reentries, advanceRunnerOrderRerouteStep, reenter);
      if (round !== "not_applicable") return round === null ? { next: "continue" } : { next: "end", result: round };
    }
    // The go phase already recorded the gate's own reasons for a block it found; a stop the gate never saw (a claim-time takeover or pairing change, a go phase
    // that was refused or found the pull request closed) is recorded here, so the card says why.
    if (order.state === "blocked") return stop(order.code ?? "runner_merge_failed", order.gateRecorded !== true);
    // D#519 MQ4-e2-b: a failed order that carries the runner's conflict verdict starts the round (or the foreign stop); anything else about it is today's stop.
    if (order.state === "failed" && (order.code === "merge_conflict_runner" || order.code === "merge_conflict_foreign")) {
      const round = await conflictRound(args, pr, reentries, advanceRunnerConflictStep, reenter);
      if (round !== "not_applicable") return round === null ? { next: "continue" } : { next: "end", result: round };
    }
    if (order.state === "failed") return stop(order.code ?? "runner_merge_failed", true);
    if (order.state === "refused") {
      await stopped(args, "merge_order", order.code ?? "refused", { head: pr.headSha, pr: pr.number });
      return { next: "end", result: { status: "needs_human", detail: order.code ?? "refused" } };
    }
    // `none` (an order that should exist does not) is a stop, not a wait.
    if (order.state === "none") return stop("runner_merge_failed", true);
    await sleep(MERGE_ORDER_POLL_MS);
  }
  return stop("runner_merge_timeout", true);
}

/**
 * Every required reviewer passed on `pr`'s head. A hosted, unpaired repo's item goes into its repo's merge queue and this waits on the entry (D#519
 * MQ3-b-2b); every other item calls the gate itself, as before. Null: review the (new) head. Otherwise the workflow's result.
 */
async function mergeAfterPass(args: AdvanceStartArgs, pr: { number: number; headSha: string }, afterConflict = false, reentries = 0, asks: OrderAsks = { busy: 0, unreadable: 0 }): Promise<Result | null> {
  const { accountId, userId, workItemId } = args;
  if ((await advanceMergeQueueEnqueueStep(accountId, userId, workItemId, args.haltEpoch, { prNumber: pr.number, headSha: pr.headSha })).queued) {
    // One line per change of state, not one per poll: every log line here is itself a step, and a long wait made as many of them as looks.
    let loggedState: string | null = null;
    for (let waited = 0; waited < MERGE_QUEUE_WAIT_MAX_MS; waited += MERGE_QUEUE_WAIT_POLL_MS) {
      const look = await advanceMergeQueueWaitStep(accountId, userId, workItemId, args.haltEpoch);
      if (look.state !== loggedState) await advanceLogStep("advance.merge_queue", { work_item_id: workItemId, pr: pr.number, state: look.state });
      loggedState = look.state;
      if (look.state === "halted") return haltedEnd(args, "merge_queue");
      // Back in review: a person pushed, or a delta review found a problem. The review loop reads the PR's head and goes on from there.
      if (look.state === "in_review") return null;
      if (look.state === "merged") return { status: "merged" };
      if (look.state === "stopped") {
        await stopped(args, "merge_queue", look.reason, { head: pr.headSha, pr: pr.number });
        return { status: "needs_human", detail: look.reason };
      }
      if (look.state !== "waiting") return { status: look.state };
      await sleep(MERGE_QUEUE_WAIT_POLL_MS);
    }
    return { status: "waiting", detail: "merge_queue_wait_ended" };
  }
  const askGate = () => (afterConflict ? advanceConflictGateStep(accountId, userId, workItemId, args.haltEpoch, pr.number) : advanceMergeGateStep(accountId, userId, workItemId, args.haltEpoch, pr.number));
  let gate = await askGate();
  // D#483 S5-j2a1: another merge on this repository (a direct merge, or the queue's slot) holds it. A wait, not a stop: ask again a short while later, for a bounded time.
  const busy = () => gate.outcome === "ready_human_merges" && gate.reasons.length === 1 && isMergeBusy(gate.reasons[0]);
  for (let waited = 0; busy() && waited < MERGE_REPO_BUSY_WAIT_MS; waited += MERGE_REPO_BUSY_POLL_MS) {
    await sleep(MERGE_REPO_BUSY_POLL_MS);
    gate = await askGate();
  }
  if (busy()) return { status: "waiting", detail: "merge_repo_busy" };
  // Only the checks still missing: green checks of the repository's own can also answer a runner check that did not run.
  const ciAlone = (reasons: readonly string[]) => reasons.includes("ci_not_green") && reasons.every((r) => r === "ci_not_green" || r === "check_not_run");
  // A head a conflict round produced has had no CI yet: wait for it (same cadence and limit as a review's), and ask the gate again when it is the only thing missing.
  // Any head, not only a conflict round's: the gate can read CI a moment before GitHub settles it, and the check-finished webhook that
  // would ask again can arrive before this answer is recorded (it then skips as moved_on), leaving a green item waiting for a person. Ask again while CI alone blocks.
  for (let waited = 0; gate.outcome === "ready_human_merges" && ciAlone(gate.reasons) && waited < CI_WAIT_MS; ) {
    const pause = tieredPause(waited, CI_POLL_TIERS);
    await sleep(pause);
    waited += pause;
    gate = await askGate();
  }
  await advanceLogStep("advance.merge_gate", { work_item_id: workItemId, pr: pr.number, outcome: gate.outcome, reasons: gate.reasons.join(","), status: gate.status });
  // The head moved while the gate ran: review the new head.
  if (gate.outcome === "head_moved") return null;
  if (gate.outcome === "merge_delegated") {
    const waited = await waitForMergeOrder(args, pr, reentries, afterConflict, asks, mergeAfterPass);
    return waited.next === "continue" ? null : waited.result;
  }
  // D#519 MQ4-e1-a: the pull request does not merge cleanly. An item with no queue entry and no public copy gets a fix round; any other item stops as it always did.
  // The round starts from the head the gate read: a start (and every capacity-wait poll) for a different head answers review-again.
  const gateHead = gate.headSha ?? pr.headSha;
  if (gate.outcome === "ready_human_merges" && gate.reasons.includes("merge_conflict")) {
    const round = await conflictRound(args, pr, reentries, (accountId, userId, workItemId, haltEpoch) => advanceConflictStartStep(accountId, userId, workItemId, haltEpoch, gateHead, pr.headSha), mergeAfterPass);
    if (round !== "not_applicable") return round;
    // Bug 132: the pull request conflicts and no round applies to this item. Ending here with only the gate's fact showed "Started" on the card and left nothing running, so
    // the end is recorded as a stop with its own fixed sentence (the gate's own fact is deduped per head, and a second press would have left no trace at all).
    await stopped(args, "merge_conflict", "conflict_round_unavailable", { head: pr.headSha, pr: pr.number });
  }
  // D#483 S5-j2e: a clean overlap with what the default branch gained, or a migration number out of order, goes into the same round, but only when ordering is the SOLE stop: any other
  // reason (a reviewer, CI, a person's merge setting, the author, a draft, a stacked item) keeps the gate's own stop, so no paid round or platform push runs for an item held for a person.
  // The start answers `not_applicable` for a public copy or a repository the cloud does not read.
  const orderOnly = gate.outcome === "ready_human_merges" && gate.reasons.length > 0 && gate.reasons.every((r) => ORDER_REROUTE_REASONS.includes(r));
  const reroute = orderOnly ? (gate.reasons.includes("overlap_unreviewed") ? "overlap" : "renumber") : null;
  if (reroute !== null) {
    const round = await conflictRound(args, pr, reentries, (accountId, userId, workItemId, haltEpoch) => advanceRerouteStartStep(accountId, userId, workItemId, haltEpoch, reroute, gateHead), mergeAfterPass);
    if (round !== "not_applicable") return round;
  }
  if (gate.outcome === "error" || gate.outcome === "refused") await stopped(args, "merge_gate", gate.reasons[0] ?? gate.outcome, { head: pr.headSha, pr: pr.number });
  return { status: gate.outcome, detail: gate.reasons.join(",") || undefined };
}

/**
 * D#519 MQ4-e1-a: the fix round of a pull request that conflicts, for an item with no queue entry. Starts the round, then waits on it (a durable sleep and one read per poll, as the
 * queue wait does). `not_applicable`: not this path's item, so the gate's own stop stands. Null: review the (new) head. A passed delta review of the merge commit re-enters the gate.
 */
async function conflictRound(args: AdvanceStartArgs, pr: { number: number; headSha: string }, reentries: number, startStep: (accountId: string, userId: string, workItemId: string, haltEpoch: number) => Promise<ConflictStartOut>, reenter: MergeAfterPass): Promise<Result | null | "not_applicable"> {
  const { accountId, userId, workItemId } = args;
  let started = await startStep(accountId, userId, workItemId, args.haltEpoch);
  for (let waited = 0; started.state === "waiting" && waited < MERGE_QUEUE_WAIT_MAX_MS; waited += MERGE_QUEUE_WAIT_POLL_MS) {
    await sleep(MERGE_QUEUE_WAIT_POLL_MS);
    started = await startStep(accountId, userId, workItemId, args.haltEpoch);
  }
  await advanceLogStep("advance.merge_conflict", { work_item_id: workItemId, pr: pr.number, state: started.state });
  if (started.state === "not_applicable") return "not_applicable";
  // The head is not the one the gate read: the review loop reads the new head and goes on from there.
  if (started.state === "in_review") return null;
  if (started.state === "halted") return haltedEnd(args, "merge_conflict");
  if (started.state === "stopped") {
    await stopped(args, "merge_conflict", started.reason, { head: pr.headSha, pr: pr.number });
    return { status: "needs_human", detail: started.reason };
  }
  if (started.state === "waiting") return { status: "waiting", detail: "conflict_round_not_started" };
  let loggedWait: string | null = null; // one line per change of state, not per poll (each log line is a step)
  for (let waited = 0; waited < MERGE_QUEUE_WAIT_MAX_MS; waited += MERGE_QUEUE_WAIT_POLL_MS) {
    const look = await advanceConflictWaitStep(accountId, userId, workItemId, args.haltEpoch);
    if (look.state !== loggedWait) await advanceLogStep("advance.merge_conflict", { work_item_id: workItemId, pr: pr.number, state: `wait_${look.state}` });
    loggedWait = look.state;
    if (look.state === "halted") return haltedEnd(args, "merge_conflict");
    // The round ended back in review (a person pushed, or the checks of its end said so): the review loop reads the head and goes on from there.
    if (look.state === "in_review") return null;
    if (look.state === "passed") return reenter(args, { number: pr.number, headSha: look.headSha }, true);
    if (look.state === "merged" || look.state === "closed") return { status: look.state };
    if (look.state === "stopped") {
      await stopped(args, "merge_conflict", look.reason, { head: pr.headSha, pr: pr.number });
      return { status: "needs_human", detail: look.reason };
    }
    // No open round and nothing to follow (the next round is waiting for capacity, or the item moved): the gate decides again.
    // A bounded number of times, a poll apart; then a fixed stop for a person (the round cannot be followed).
    if (look.state === "none") {
      if (reentries >= CONFLICT_REENTRIES_MAX) {
        await stopped(args, "merge_conflict", "conflict_round_unreadable", { head: pr.headSha, pr: pr.number });
        return { status: "needs_human", detail: "conflict_round_unreadable" };
      }
      await sleep(MERGE_QUEUE_WAIT_POLL_MS);
      return reenter(args, pr, false, reentries + 1);
    }
    await sleep(MERGE_QUEUE_WAIT_POLL_MS);
  }
  return { status: "waiting", detail: "conflict_round_wait_ended" };
}

async function reviewPhase(args: AdvanceStartArgs, pinned: number | null): Promise<Result> {
  const { accountId, userId, workItemId, actionId } = args;

  const loaded = await advanceReviewLoadStep(accountId, userId, workItemId, args.haltEpoch, pinned);
  if (!loaded.ok && isHaltReason(loaded.reason)) return haltedEnd(args, "review_load");
  if (!loaded.ok) {
    await stopped(args, "review_load", loaded.reason);
    return { status: "failed", detail: `review_${loaded.reason}` };
  }
  let ctx: ReviewCtx = { repoId: loaded.repoId, owner: loaded.owner, name: loaded.name, issue: loaded.issue, tier: loaded.tier, specVersion: loaded.specVersion, acceptanceFiles: loaded.acceptanceFiles, fixRoundsStarted: loaded.fixRoundsStarted, debaterEnabled: loaded.debaterEnabled, executionMode: loaded.executionMode, recordedPr: loaded.recordedPr, prExecutionMode: loaded.prExecutionMode, branch: loaded.branch, ...(loaded.child ? { child: true as const } : {}) };
  // A person pressed Request changes: their fix round comes first, on the pull request's current head. The review below then checks the new head, as after any fix.
  // D#598 P1g-3a-2: the same round, for a person's answer to a refused update's request: Replace publishes at its end, Keep never touches the public branch.
  if (loaded.personRequestPending || loaded.branchAnswerPending) {
    const person = await personFixRound(args, ctx, loaded.branchAnswerPending);
    if ("end" in person) return person.end;
    ctx = person.ctx;
  } else if (loaded.baseFixPending) {
    const base = await baseFixRound(args, ctx);
    if ("end" in base) return base.end;
    ctx = base.ctx;
  } else if (loaded.scanFixPending) {
    // The public push scan refused this change and nothing has tried to fix it: one fix round, BEFORE any review. The merge gate halts the item for an
    // unpublished refusal, so a round started any later would never run.
    const scan = await scanFixRound(args, ctx);
    if ("end" in scan) return scan.end;
    ctx = scan.ctx;
  }

  // C44-7: a fix round that proved "no change needed" asks the reviewers that wanted the fix to look again at the SAME head, once per head.
  // `again` is that pending look; `lookedAgain` holds the heads already given theirs (workflow state, rebuilt by a replay from the same step results).
  let again: { head: string; roles: string[]; passes: Array<{ role: string; runId: string }>; n: number; redChecks: boolean } | null = null;
  const lookedAgain = new Set<string>();
  // The last planned part of a split change, where something was left to a part, gets a full review of a head that holds them all before the gate is asked
  // (advanceClosingCheck): once per head. `fullReview` is the head that must not be passed by the merge-only re-check.
  let fullReview: string | null = null;
  // A held part started again by the merge of what it waited for: that head gets one acceptance review, the other passes standing through the merge of the base.
  let lookOnly: string | null = null;
  let lookPending = loaded.partLookPending === true;
  const closingCheck = async (pr: { number: number; headSha: string; branch: string }) => {
    if (!ctx.child) return "none" as const;
    const ask = () => advanceClosingCheckStep(accountId, userId, workItemId, args.haltEpoch, { headSha: pr.headSha, prNumber: pr.number, branch: pr.branch });
    let owed = await ask();
    // GitHub could not be asked: a passing fault is not a reason to call a person, so it is asked again after a pause first.
    for (let again = 0; owed === "unanswered" && again < CLOSING_ASK_PAUSES_MS.length; again++) {
      await sleep(CLOSING_ASK_PAUSES_MS[again]!);
      owed = await ask();
    }
    return owed === "unanswered" ? ("unsynced" as const) : owed;
  };
  // The passes are for the head the reviewers read. A branch brought up to date while they ran leaves the gate asking for passes on the new head, which nothing
  // else starts: answer "review again", so the loop reads that head (a merge of the base alone carries the passes over). Each such turn is one of MAX_REVIEW_ROUNDS.
  const mergeReviewed = async (pr: { number: number; headSha: string }): Promise<Result | null> => {
    const done = await mergeAfterPass(args, pr);
    if (done === null || done.status !== "ready_human_merges" || !done.detail?.includes("missing_run_")) return done;
    const now = await advanceFindPrStep(ctx);
    return now.ok && now.headSha !== pr.headSha ? null : done;
  };
  // Asked at most once after a wait: a round that could not start then is not asked for again by this workflow.
  let askDue = true;
  // The failed tests the last fix round was told about, as hashes: a test red again after it is named as such to the next one. Held by this run of the
  // workflow only; a run started afresh says nothing about the round before it.
  let redBefore: string[] = [];
  // The head the last turn looked at, and whether that turn started a builder: only a turn that did not, followed by a head that is the base merged in, is free.
  let last: { head: string; built: boolean } | null = null;
  let baseUpdates = 0;
  // No round is left to review what a builder would push now.
  const lastRound = (attempt: number): boolean => attempt + 1 - baseUpdates >= MAX_REVIEW_ROUNDS;
  for (let attempt = 0; attempt < MAX_REVIEW_ROUNDS + MAX_BASE_UPDATE_TURNS; attempt++) {
    let found = await advanceFindPrStep(ctx);
    if (!found.ok) {
      await stopped(args, "review_pr", found.reason);
      return { status: "no_pr", detail: found.reason };
    }
    // D#6 R5b-2a: a cloud-verified pull request is reviewed only after its quiet period, and with a model key. Every other mode goes straight on.
    if (ctx.executionMode === "runner_verified") {
      const quiet = await awaitVerifiedQuiet(args, ctx, found, pinned);
      if ("end" in quiet) return quiet.end;
      ctx = quiet.ctx;
      found = quiet.found;
    }
    const pr = { number: found.number, headSha: found.headSha, baseRef: found.baseRef, branch: found.branch, ...(found.outsideSpec ? { outsideSpec: found.outsideSpec } : {}) };
    if (last !== null && !last.built && last.head !== pr.headSha && baseUpdates < MAX_BASE_UPDATE_TURNS && (await advanceOnlyBaseMergedStep(ctx, pr.baseRef, last.head, pr.headSha))) baseUpdates++;
    if (attempt - baseUpdates >= MAX_REVIEW_ROUNDS) break;
    last = { head: pr.headSha, built: false };
    // Started for that look: the base is merged in before anything is reviewed, so nothing is reviewed on the head that is about to go.
    if (lookPending) {
      lookPending = false;
      const owed = await closingCheck(pr);
      if (owed === "updated") continue;
      // The base could not be taken in (a conflict, or no answer), or a person is to merge: nothing is reviewed on the old head. The gate answers, and owes the
      // conflict round where that is it.
      if (owed === "unsynced" || owed === "held") {
        const done = await mergeReviewed(pr);
        if (done !== null) return done;
        continue;
      }
    }
    // A push since the "no change" fix makes it a new head: it gets the full review, not the narrow one.
    if (again !== null && again.head !== pr.headSha) again = null;
    const carried: Array<{ role: string; runId: string }> = again?.passes ?? [];
    // The last fix changed nothing although it was given failed checks: if they are still red, the next round is told so.
    const emptyRed = again?.redChecks === true;
    // A restart by the sweep begins in the re-review round the parked review was in (the waiting fact carries it); every later pass of the loop has its own.
    const rereview: number = again?.n ?? (attempt === 0 ? (Number.isSafeInteger(args.startRereview) && args.startRereview! > 0 ? args.startRereview! : 0) : 0);

    // Who must review this head: code and acceptance always; security when the item is critical, the diff touches a
    // security surface, or (below) the code reviewer asks for it; the debater when the repo's role setting allows it.
    let plan = await advanceReviewPlanStep(accountId, userId, workItemId, args.haltEpoch, ctx, found, false);
    // D#598 P7c: a head that is only a merge of the base branch into the reviewed one gets the delta re-check, not a full review: no reviewer runs,
    // the reviewed head's passes stand for it, and the merge gate follows. A head with any code change falls through to the full review below.
    if (again === null && fullReview !== pr.headSha) {
      const delta = await recheckMergeOnly(args, { headSha: pr.headSha, prNumber: pr.number, baseRef: pr.baseRef, requiredRoles: plan.roles });
      if (delta.decision === "halted") return haltedEnd(args, "review");
      // The head moved while the re-check waited for CI: nothing was recorded; look at the new head.
      if (delta.decision === "head_moved") continue;
      if (delta.decision === "all_passed") {
        await advanceLogStep("advance.reviewed", { work_item_id: workItemId, round: attempt, rereview, pr: pr.number, head: pr.headSha.slice(0, 12), decision: "merge_only", recorded: "" });
        const owed = await closingCheck(pr);
        if (owed === "review" || owed === "look") fullReview = pr.headSha;
        if (owed === "look") lookOnly = pr.headSha;
        if (owed === "review" || owed === "look" || owed === "updated") continue;
        const done = await mergeReviewed(pr);
        if (done !== null) return done;
        continue;
      }
      if (delta.decision !== "full_review") {
        // CI never finished, or the step was refused: nothing is decided, nothing is merged.
        await stopped(args, "review", delta.decision, { head: pr.headSha, pr: pr.number, ...(delta.decision === "ci_wait_timeout" && delta.ciStop ? { reasons: delta.ciStop } : {}) });
        return { status: "needs_human", detail: delta.decision };
      }
    }
    const look = lookOnly === pr.headSha;
    const roundOne = look ? ["acceptance-tester"] : again !== null ? again.roles.filter((r) => r !== "debater") : plan.roles.filter((r) => r !== "debater");
    const first = await runReviewers(args, ctx, pr, roundOne, [], attempt, rereview, askDue);
    if (first.end) return first.end;
    if (first.scanDue) {
      if (lastRound(attempt)) break;
      last.built = true;
      askDue = false;
      const scan = await scanFixRound(args, ctx);
      if ("end" in scan) return scan.end;
      ctx = scan.ctx;
      continue;
    }
    if (first.paused !== null) return pausedEnd(workItemId, "review", first.paused.pause, first.paused.attempt);
    const verdicts = [...first.verdicts];
    let refused = [...first.refused];
    let refusedWhy: Record<string, string> = { ...first.refusedWhy };

    // The code reviewer's "security review needed" flag adds the security reviewer for this head.
    if (verdicts.some((v) => v.role === "code-reviewer" && v.securityNeeded)) {
      plan = await advanceReviewPlanStep(accountId, userId, workItemId, args.haltEpoch, ctx, found, true);
      const extra = plan.roles.filter((r) => r !== "debater" && !roundOne.includes(r) && !carried.some((c) => c.role === r));
      if (extra.length > 0) {
        const more = await runReviewers(args, ctx, pr, extra, [], attempt, rereview);
        if (more.end) return more.end;
        if (more.paused !== null) return pausedEnd(workItemId, "review", more.paused.pause, more.paused.attempt);
        verdicts.push(...more.verdicts);
        refused = [...refused, ...more.refused];
        refusedWhy = { ...refusedWhy, ...more.refusedWhy };
      }
    }

    // The debater tries to refute a pass: it runs only after everyone else has passed.
    const others = plan.roles.filter((r) => r !== "debater");
    let debaterRan = false;
    if (plan.roles.includes("debater") && refused.length === 0 && others.every((r) => carried.some((c) => c.role === r) || verdicts.some((v) => v.role === r && v.verdict === "pass"))) {
      const passes = [...carried, ...verdicts.filter((v) => v.verdict === "pass").map((v) => ({ role: v.role, runId: v.runId }))];
      debaterRan = true;
      const debate = await runReviewers(args, ctx, pr, ["debater"], passes, attempt, rereview);
      if (debate.end) return debate.end;
      if (debate.paused !== null) return pausedEnd(workItemId, "review", debate.paused.pause, debate.paused.attempt);
      verdicts.push(...debate.verdicts);
      refused = [...refused, ...debate.refused];
      refusedWhy = { ...refusedWhy, ...debate.refusedWhy };
    }

    // The one look passed. No round is recorded for it: the newest recorded one stays the carry from the reviewed head, so a later merge of the base still
    // finds every role's pass there. The gate reads this run on this head like any other.
    if (look && refused.length === 0 && verdicts.every((v) => v.verdict === "pass" && !v.environmentFailure && !v.unverifiable && !v.noVerdict)) {
      await advanceLogStep("advance.reviewed", { work_item_id: workItemId, round: attempt, rereview, pr: pr.number, head: pr.headSha.slice(0, 12), decision: "look_passed", recorded: "" });
      const done = await mergeReviewed(pr);
      if (done !== null) return done;
      continue;
    }

    // Every verdict is in: record them, passes first and non-passes last, in ONE step.
    const round = await recordWhenCiSettled(args, {
      headSha: pr.headSha,
      prNumber: pr.number,
      // The debater is required only once it has been started: it runs after everyone else passed, so a needs-fix from
      // another reviewer must start a fix round, not stop as "incomplete" for want of a debater verdict. (The merge gate
      // still demands its pass: it reads the full plan.)
      requiredRoles: look ? ["acceptance-tester"] : plan.roles.filter((r) => (r !== "debater" || debaterRan) && !carried.some((c) => c.role === r)),
      verdicts: verdicts.map((v) => ({ role: v.role, runId: v.runId, verdict: v.verdict, ...(v.environmentFailure ? { environmentFailure: true } : {}), ...(v.unverifiable ? { unverifiable: true } : {}), ...(v.noVerdict ? { noVerdict: true, endCode: v.endCode ?? "no_verdict" } : {}) })),
    });
    again = null;
    await advanceLogStep("advance.reviewed", { work_item_id: workItemId, round: attempt, rereview, pr: pr.number, head: pr.headSha.slice(0, 12), decision: round.decision, recorded: round.recorded.join(","), ...(round.reason ? { why: round.reason } : {}) });

    if (round.decision === "halted") return haltedEnd(args, "review");
    // A person merged or closed it while the review ran: the verdicts are kept, and there is nothing left to do or to tell.
    if (round.decision === "item_ended") return { status: round.ended === "merged" ? "merged" : "closed" };
    // D#598 P7b: the head moved while the round waited for CI (a push to the pull request): nothing was recorded; review the new head.
    if (round.decision === "head_moved") continue;
    if (round.decision === "all_passed") {
      // The base was just merged in: the new head is reviewed. Anything else that is still owed stops at the gate.
      if ((await closingCheck(pr)) === "updated") continue;
      const done = await mergeReviewed(pr);
      if (done !== null) return done;
      continue;
    }
    // Another run of this workflow has these verdicts and its builder is at work: this one ends, with no notice, no second start and no round used.
    if (round.decision === "fix_running") {
      await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "review", reason: "already_running" });
      return { status: "fix_refused", detail: "already_running" };
    }
    if (round.decision === "escalated") {
      await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "review", reason: "max_fix_rounds" });
      return { status: "escalated", detail: "max_fix_rounds" };
    }
    if (round.decision === "environment_failure") {
      // D#598 P7d: a reviewer could not run the tests. The worker recorded the fact; no verdict was recorded and no fix round starts.
      await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "review", reason: "reviewer_environment" });
      return { status: "needs_human", detail: "reviewer_environment" };
    }
    if (round.decision === "unverifiable") {
      // A reviewer could not verify some criteria in its environment. The worker recorded the escalation (the item is at Needs a person, the criteria stay in the
      // reviewer's run) and no verdict; no fix round starts, because an executor cannot change the reviewer's environment.
      await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "review", reason: "reviewer_unverifiable", roles: verdicts.filter((v) => v.unverifiable).map((v) => v.role).join(",") });
      return { status: "needs_human", detail: "reviewer_unverifiable" };
    }
    if (round.decision === "reviewer_no_verdict") {
      // A reviewer kept ending without a verdict: the worker recorded the escalation (which reviewer, how it ended) and moved the item to Needs a person.
      const missing = verdicts.filter((v) => v.noVerdict);
      await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "review", reason: "reviewer_no_verdict", roles: missing.map((v) => v.role).join(","), ends: missing.map((v) => v.endCode ?? "none").join(",") });
      return { status: "needs_human", detail: "reviewer_no_verdict" };
    }
    if (round.decision === "reviewer_fail") {
      await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "review", reason: "reviewer_fail" });
      return { status: "needs_human", detail: "reviewer_fail" };
    }
    if (round.decision !== "fix") {
      // incomplete (a required reviewer could not start) or refused: nothing is decided, nothing is merged.
      // The code names the worker's reason when it gave one (`not_started_runner_daily_limit`), the role otherwise: the person reading the card needs the cause, not only the role.
      // In a mixed round the code is a refusal a person or nothing can clear (a parkable one would have parked the round if it stood alone).
      const decisive = refused.find((r) => !parkable(refusedWhy[r])) ?? refused[0];
      await stopped(args, "review", decisive !== undefined ? `not_started_${refusedWhy[decisive] ?? decisive}` : round.decision, { head: pr.headSha, pr: pr.number, ...(round.decision === "ci_wait_timeout" && round.ciStop ? { reasons: round.ciStop } : round.reason ? { reasons: [round.reason] } : {}) });
      return { status: "needs_human", detail: refused.length > 0 ? `reviewer_not_started:${refused.join(",")}` : round.decision };
    }

    // A fix round: the executor RESUMES the build's sandbox and session with the findings, then the head is read again.
    const failing: Array<{ role: string; runId: string; redBefore?: string[] }> = verdicts.filter((v) => v.verdict !== "pass" && !v.unverifiable).map((v) => ({ role: v.role, runId: v.runId }));
    // A fix round on a red head carries the failed checks as a finding, beside any reviewer's own. After a fix that changed nothing on this head, the finding says so.
    if (round.ciFailed && round.ciFailed.length > 0) {
      // The code reviewer's verdict was recorded as needs-fix for it (roundDecision.ts): its run is the round's recorded failing run, then the CI finding.
      const code = verdicts.find((v) => v.role === "code-reviewer");
      if (code && !failing.some((f) => f.runId === code.runId)) failing.unshift({ role: code.role, runId: code.runId });
      failing.push({ role: "ci", runId: `${emptyRed ? CI_STILL_RED_MARK : CI_FAILED_MARK}${round.ciFailed.join("|")}`, ...(redBefore.length > 0 ? { redBefore } : {}) });
    }
    // The tester's pass was recorded as needs-fix for a criterion it could not leave to another part (roundDecision.ts).
    if (round.partClaimsRejected && !failing.some((f) => f.runId === round.partClaimsRejected)) failing.unshift({ role: "acceptance-tester", runId: round.partClaimsRejected });
    if (round.behaviourGaps) {
      // The tester's pass was recorded as needs-fix for what its list does not show (roundDecision.ts): its run is a failing run of the round, then the gaps.
      const { runId, codes } = round.behaviourGaps;
      if (!failing.some((f) => f.runId === runId)) failing.unshift({ role: "acceptance-tester", runId });
      failing.push({ role: "behaviours", runId: `${runId}|${codes.join("|")}` });
    }
    // Nothing is built, asked for or charged for a fix that could not be reviewed: a person gets the item with the findings recorded.
    if (lastRound(attempt)) break;
    last.built = true;
    const fixGate = await fixGatePhase(args);
    if (fixGate !== null) return fixGate;
    const fixAsk = await askFixUntilAllowed(args, ctx, pr, round.nextRound ?? round.round + 1, failing, rereview);
    if (fixAsk.pause !== null) return pausedEnd(workItemId, "fix_round", fixAsk.pause, fixAsk.attempt);
    let fix: FixOut = fixAsk.fix;
    if (isHaltReason(fix.reason)) return haltedEnd(args, "fix");
    redBefore = fix.redKeys ?? [];
    // The fix round is now started: the next review of this item is the round after it (the security reviewer's step-back counts these).
    ctx = { ...ctx, fixRoundsStarted: round.nextRound ?? round.round + 1 };
    if (!fix.ok || fix.runId === null) {
      await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "fix", reason: fix.reason ?? "none" });
      return { status: "fix_refused", detail: fix.reason ?? undefined };
    }
    const followed = await followFix(args, ctx, pr, round.nextRound ?? round.round + 1, failing, rereview, fix.runId, fixAsk.attempt);
    if (followed.end) return followed.end;
    fix = { ...fix, runId: followed.runId };
    const fixed = followed.fixed;
    if (!fixed.done) {
      await advanceCancelStep(accountId, userId, workItemId, fixed.tailRunId);
      await advanceEventStep(accountId, userId, workItemId, { kind: "fix_round_failed", dedupeKey: `fixfail:${pr.headSha}:${actionId}`, code: "wait_timeout", headSha: pr.headSha, runId: fix.runId });
      return { status: "fix_failed", detail: "wait_timeout" };
    }
    await advanceLogStep("advance.fixed", { work_item_id: workItemId, round: round.nextRound ?? round.round + 1, run_id: fix.runId, run_status: fixed.status });
    if (fixed.status === "succeeded") {
      // D#7 DP4b-2: the same read after a succeeded fix round, before the next review.
      const decision = await advanceDecisionStep(accountId, userId, workItemId, args.haltEpoch, fixed.tailRunId);
      if (isHaltReason(decision)) return haltedEnd(args, "decision");
      if (decision === "parked") return waitingOnAnswer(args, fixed.tailRunId);
    }
    // A runner fix run whose agent finished and pushed nothing ends `failed no_commit`; a sandbox one ends `succeeded` with the head unmoved. Both are
    // "no change", and the head decides it (below), so only a fix that failed some other way, or is not the runner's no-commit, stops here.
    const noCommit = fixed.status === "failed" && fixed.failureReason === "no_commit";
    // The fix run's check was never run (its changed files lie outside the Spec's list): the item goes to a person and frees the slot, not left at Changes requested with no notice.
    if (fixed.status === "failed" && fixed.checkNotRun === "out_of_scope") return stopOutsideScope(args, followed.runId, fixed.tailRunId, "fix");
    if (fixed.status === "failed" && fixed.checkNotRun === "sandbox_unavailable") return (await stopFixNoSandbox(args, followed.runId, fixed.tailRunId, "fix", CHECK_NOT_RUN_SANDBOX_FIX));
    // The round pushed nothing and says no change it may make fixes the finding: a person gets it now, with the reason, and no further round is spent. A round
    // that pushed goes on as any other, whatever it says. The platform may have merged the base into the branch before the round, which moves the head although
    // the round pushed nothing. The answer only ever sends the item to a person.
    if (fixed.cannotFix === true && (fixed.status === "succeeded" || noCommit)) {
      let pushedNothing = noCommit;
      if (!pushedNothing) {
        let now = await advanceFindPrStep(ctx);
        // A read that fails is made once more; failing again, a person gets the item rather than the answer being dropped.
        if (!now.ok) now = await advanceFindPrStep(ctx);
        pushedNothing = !now.ok || now.headSha === pr.headSha || (await advanceOnlyBaseMergedStep(ctx, now.baseRef, pr.headSha, now.headSha));
      }
      if (pushedNothing) return stopCannotFix(args, followed.runId, fixed.tailRunId);
    }
    if (fixed.status !== "succeeded" && !noCommit) {
      await advanceEventStep(accountId, userId, workItemId, { kind: "fix_round_failed", dedupeKey: `fixfail:${pr.headSha}:${actionId}`, code: fixRunCode(fixed), headSha: pr.headSha, runId: fix.runId });
      return { status: "fix_failed", detail: fixed.status };
    }
    // The round's change could not be published because the public main moved where it is and the merge conflicts: one round merges it, then the new head is reviewed.
    if (fixed.baseFixOwed) {
      const base = await baseFixRound(args, ctx);
      if ("end" in base) return base.end;
      ctx = base.ctx;
      continue;
    }
    // A fix that did not move the PR's head pushed nothing: stop and say so. Never review the same commit in a loop.
    const after = await advanceFindPrStep(ctx);
    if (!after.ok) {
      await stopped(args, "review_pr", after.reason);
      return { status: "no_pr", detail: after.reason };
    }
    // D#483 S5-b2d-1: the same for a fix round of the review loop.
    if (fixed.status === "succeeded") await advanceFollowUpsStep(accountId, fixed.tailRunId);
    if (after.headSha === pr.headSha) {
      // "No change needed": the fix proved the code right and pushed nothing. The reviewers that asked for the fix look once more at this same head; a second
      // "no change" on it is a disagreement the driver cannot settle, and goes to a person. The fix-round limit still bounds the whole.
      const repeat = lookedAgain.has(pr.headSha);
      await advanceEventStep(accountId, userId, workItemId, { kind: "fix_pushed_nothing", dedupeKey: `nothing:${pr.headSha}:${actionId}:${rereview}`, code: repeat ? NO_CHANGE_REPEATED : "rereview", headSha: pr.headSha, prNumber: pr.number, runId: fix.runId });
      if (repeat) {
        await advanceLogStep("advance.stopped", { work_item_id: workItemId, at: "fix", reason: NO_CHANGE_REPEATED, head: pr.headSha.slice(0, 12) });
        // Two empty rounds with the same checks still red: the stop names them, as codes.
        const red = emptyRed ? (round.ciFailed ?? []).slice(0, 5).map((n) => `${CI_RED_PREFIX}${n.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/_+$/, "")}`.slice(0, 64)) : [];
        await advanceEventStep(accountId, userId, workItemId, { kind: "escalated", dedupeKey: `${NO_CHANGE_REPEATED}:${pr.headSha}`, code: NO_CHANGE_REPEATED, ...(red.length > 0 ? { reasons: [...new Set(red)] } : {}), headSha: pr.headSha, prNumber: pr.number, runId: fix.runId });
        return { status: "needs_human", detail: NO_CHANGE_REPEATED };
      }
      lookedAgain.add(pr.headSha);
      await advanceLogStep("advance.fix_no_change", { work_item_id: workItemId, run_id: fix.runId, run_status: fixed.status, head: pr.headSha.slice(0, 12), roles: failing.map((f) => f.role).join(",") });
      // The CI finding is not a reviewer; re-reviewing it would be refused as invalid_input.
      // A role that looks again is not also carried as passed: a reviewer's pass that red CI turned into the needs-fix is in both lists, and the round would then ask for no role at all.
      const roles = failing.filter((f) => f.role !== "ci" && f.role !== "behaviours").map((f) => f.role);
      again = { head: pr.headSha, roles, passes: verdicts.filter((v) => v.verdict === "pass").map((v) => ({ role: v.role, runId: v.runId })).concat(carried).filter((p) => !roles.includes(p.role)), n: rereview + 1, redChecks: failing.some((f) => f.role === "ci") };
      continue;
    }
    // D#599 PL-2b-2 (security model 5): a cross-side sandbox round pushes without --force; GitHub must say its new head descends from the head it started on.
    // A rewritten branch ends the round `failed branch_rewritten` and nothing is reviewed. A runner round's push is fast-forward by construction.
    const descent = await advanceFixDescentStep(ctx, pr.headSha, after.headSha);
    if (descent.state !== "descends" && descent.state !== "not_needed") {
      const code = descent.state === "rewritten" ? "branch_rewritten" : "compare_unavailable";
      await advanceEventStep(accountId, userId, workItemId, { kind: "fix_round_failed", dedupeKey: `fixfail:${pr.headSha}:${actionId}`, code, headSha: pr.headSha, runId: fix.runId });
      return { status: "fix_failed", detail: code };
    }
    // The fix changed the head. A run that FAILED yet moved the head is not a "no change": it stays a failed fix, as before.
    if (fixed.status !== "succeeded") {
      await advanceEventStep(accountId, userId, workItemId, { kind: "fix_round_failed", dedupeKey: `fixfail:${pr.headSha}:${actionId}`, code: fixRunCode(fixed), headSha: pr.headSha, runId: fix.runId });
      return { status: "fix_failed", detail: fixed.status };
    }
  }
  await stopped(args, "review", "review_rounds_used");
  return { status: "needs_human", detail: "review_rounds_used" };
}

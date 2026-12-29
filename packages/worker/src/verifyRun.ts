import { readVerifyPutBackState, readVerifyChanges } from "@fx/core/src/verify/changes.js";
import { saveShortfall } from "@fx/core/src/verify/saves.js";
import { unrecordedPoints, type ServerThing } from "@fx/core/src/verify/changeMark.js";
import { practiceCardTitle, practiceItemTitle, practiceNeeds } from "@fx/core/src/verify/practice.js";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { readVerifyRefusedNames } from "@fx/core/src/work-items/itemVerify.js";
import { DEPLOY_VERIFIER_ROLE, isBrowserMethod, type BrowserMethod } from "@fulcrumaxe/runner-protocol";
import { overCheckUsd, overRepoDailyUsd, testerStartsToday, verifyStageRunKey } from "@fx/core/src/plan/proposalVerifyLimits.js";
import { BugItemNotAttachedError, fileBugItem } from "@fx/core/src/verify/bugItem.js";
import { VerifyInputError, type Journey } from "@fx/core/src/verify/journeys.js";
import { readPersistence } from "@fx/core/src/verify/criteria.js";
import { MAX_PARTS, PART_SIZE, answeredIds, combineParts, countedParts, groupPoints, goesOn, holdFailuresAfterPutBack, nextPartPoints, plannedUsd, type VerifyPart } from "@fx/core/src/verify/parts.js";
import { MAX_SANDBOX_STARTS, MAX_SIGN_IN_PARKS, SIGN_IN_WAIT_HOURS, endPart, finishVerifyRow, isSandboxStartFailure, isVerifyDetailCode,parkVerifyRow, readVerifyRow, setVerifyHold, startRunning, runFailureReasonSql, verifyWaitOf, type FinishInput, type JourneyResult, type NotCheckedWhy, type VerifyDetailCode,type VerifyHoldReason, type VerifyMethod, type VerifyReasonCode, type VerifyRow } from "@fx/core/src/verify/rows.js";
import { RUNNER_EVENT_KIND } from "@fx/core/src/onboarding/previewProgress.js";
import { readVerifySettings } from "@fx/core/src/verify/settings.js";
import { readSignInReports, signInGate } from "@fx/core/src/verify/signIn.js";
import { readVerifyTurn } from "@fx/core/src/verify/queue.js";
import { cancelOpenOrders } from "@fx/core/src/verify/orders.js";
import { AGENT_STARTING_EVENT, DispatchFailedError,RunPrecheckRefusedError, SANDBOX_ANSWER_KEY, SANDBOX_VERIFY_METHOD, VERIFIER_WORKDIR, isRunnerMode, readExecutionMode, type StartAgentRunInput } from "@fx/runner";
import { reportError } from "@fx/telemetry";
import { checkHeadroom } from "@fx/spend";
import { headroomSpendFor } from "./panelHeadroom.js";
import type { RunStarter } from "./preview.js";
import type { SeatResult } from "./seat.js";
import type { VerifySandbox } from "./verifySandbox.js";
import { deployVerifyCapUsd, deployVerifyFigures } from "./deployVerifyFigures.js";
import type { ReadyOutcome, Requalify, VerifyStageDeps } from "./verifyStage.js";

/**
 * D#749 V3b: the verify stage's two hand-offs, the pieces `verifyStage.ts` calls once a row is ready and while it is running.
 *
 *  - `ready` (a deployed commit qualified for the row): the browser job needs a runner, so a repository that does not run work on one ends the row
 *    `unverified: no_browser` (never a weaker silent check). Otherwise the repository's daily cap (`overRepoDailyUsd` on its 'tester' side: this stage's runs only, against its own cap) holds the row `deploying` and the next tick asks again. Otherwise the seat is resolved and ONE tester job starts through the runner starter,
 *    role deploy-verifier, the checkout pinned to the merge commit (on the paired public repository for a two-plane repository), keyed `verify-stage:<row_id>` so a replay
 *    starts nothing. The row moves to `running` with the run id and the method the job was SIGNED with (`browser_method`, read back from the run, never from anything the job later reports).
 *  - `settle` (the row is running): the job's end is read. A job that ended without succeeding ends the row `unverified: run_failed`. A succeeded job's envelope goes through
 *    the pipeline's strict rules (injected: this package does not import it), which turn it into the row's outcome; a hollow pass is `unverified`. The outcome, the
 *    `verify_*` fact and, for a failed row, the one bug item are written in ONE transaction. A cannot-verify outcome files no bug item (it is not a product defect). The
 *    streak is derived from the finished rows (`readStreak`), so every outcome moves it by rule: a pass counts, a fail or an unverified row resets it. The neutral exceptions: `unverified: no_visible_journeys`, and a `verified` row that passed on standing journeys alone (no Spec-criterion journey passed), neither count nor reset.
 *
 * The pipeline decides everything here (R-597-1): nothing a page or a model wrote reaches a prompt, a label or a decision. This file writes verify rows, their facts, a
 * cancelled deploy order and the bug item, and imports no merge call site.
 */
const ENDED = new Set(["succeeded", "refused_spend", "failed", "timed_out", "killed_spend", "cancelled"]);

const failedOf = (row: VerifyRow): string[] => (row.result ?? []).filter((r) => r.result === "fail").map((r) => r.id);

/** Each journey's result as the browser server's answer file has it, before any rule of ours changed it. */
function reportedResults(envelope: unknown): Map<string, JourneyResult["result"]> {
  const journeys = (envelope as { [SANDBOX_ANSWER_KEY]?: { answer?: { journeys?: unknown } } } | null | undefined)?.[SANDBOX_ANSWER_KEY]?.answer?.journeys;
  return new Map((Array.isArray(journeys) ? (journeys as Array<{ id: string; result: JourneyResult["result"] } | null>) : []).flatMap((j) => (j === null ? [] : [[j.id, j.result] as const])));
}

/** D#6 P5: how long a sandbox check waits after the sandbox capacity refused it before it asks again. Capacity can only be asked by trying, and each try leaves a run row. */
export const RUN_WAIT_RETRY_MINUTES = 30;

/** D#6 P5: how long a sandbox run may stay unstarted. A start is timed out at 15 minutes, so past this nobody is starting it, and its sign-in is still alive to be revoked. */
export const UNSTARTED_RUN_BOUND_SECONDS = 20 * 60;

/**
 * D#6: a sandbox that did not start is tried again on a later pass. Passes run about every 15 minutes, so that is how far apart the tries are; this only keeps two
 * passes that happen to follow closely from trying at once.
 */
export const SANDBOX_RESTART_MINUTES = 5;

/**
 * The HTTP status of a provider's refusal. The SDK's own `APIError` keeps it on `response.status`; our sandbox port turns that into `SandboxPortError.status`; either
 * may sit under a wrapper as its `cause`.
 */
function providerStatusOf(error: unknown): number | undefined {
  for (let e = error, depth = 0; typeof e === "object" && e !== null && depth < 3; e = (e as { cause?: unknown }).cause, depth += 1) {
    const { status, response } = e as { status?: unknown; response?: { status?: unknown } | null };
    const found = typeof status === "number" ? status : response?.status;
    if (typeof found === "number") return found;
  }
  return undefined;
}

/** Refusals that waiting does not mend: a person has to pay or change the account's access, so the check is not tried again. */
const NOT_REPEATED: ReadonlySet<VerifyDetailCode> = new Set<VerifyDetailCode>(["sandbox_start_unpaid", "sandbox_start_not_allowed"]);

/** Faults of our own set-up that every later try would meet the same way. */
const PERMANENT_ERRORS: ReadonlySet<string> = new Set(["SandboxImageConfigError", "SandboxPolicyRequiredError", "VerifyPolicyRefusedError", "UnsupportedFundingError", "GithubForwardConfigError"]);

/** A start that will fail again however often it is asked: a refusal only a person can lift, a fault of our set-up, or a job the issuer refused for good. */
function isPermanent(error: unknown, detail: VerifyDetailCode): boolean {
  const e = error as { name?: unknown; retryable?: unknown } | null | undefined;
  if (typeof e?.name === "string" && (PERMANENT_ERRORS.has(e.name) || (e.name === "JobIssueError" && e.retryable !== true))) return true;
  return NOT_REPEATED.has(detail);
}

/** D#6: what the card says when the last try to start a check's sandbox failed: the provider's refusal as far as our closed words go (never its message). */
function startFailureDetail(failureReason: string, providerError?: unknown): VerifyDetailCode {
  if (failureReason === "agent_start_timeout") return "sandbox_start_timed_out";
  if (failureReason === "sandbox_busy") return "sandbox_start_busy";
  const status = providerStatusOf(providerError);
  if (status === 402) return "sandbox_start_unpaid";
  return status === 401 || status === 403 ? "sandbox_start_not_allowed" : "sandbox_not_started";
}

/** How often a result the database refuses is tried before the row ends without it. */
const RESULT_TRIES = 3;
/**
 * How long after its run ended a row is still tried when saving fails in a way not known to be permanent (a lost grant, an internal error). Long on purpose: an
 * outage ends and the next try saves the real verdict, so only a fault that outlasts it ends a row without one.
 */
export const SAVE_GIVE_UP_SECONDS = 6 * 60 * 60;
/** A fault in working out a verdict from the stored answer: it reads nothing else, so it would fail the same way next time. */
class UnjudgeableAnswerError extends Error {}
type SettleInput = Parameters<Required<Pick<VerifyStageDeps, "settle">>["settle"]>[0];
const judge = <T>(work: () => T): T => {
  try {
    return work();
  } catch {
    throw new UnjudgeableAnswerError("verdict");
  }
};
/** A failure that the same input will meet again: data or a constraint the database refuses, a rule of our own, or a fault judging the stored answer. Anything else (an outage) is retried. */
const isRefusedResult = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return err instanceof VerifyInputError || err instanceof BugItemNotAttachedError || err instanceof UnjudgeableAnswerError || (typeof code === "string" && /^(?:2[23]|54)[0-9A-Z]{3}$|^P0001$/.test(code));
};

/** How long a further part waits for the earlier one's put-back before the check goes to a person. The sweep retries it on every pass until then. */
export const PUT_BACK_WAIT_MINUTES = 30;
const PLAN_DATA_CODES: ReadonlySet<string> = new Set(["deploy_verify_unconfigured", "deploy_verify_run_over_daily"]);
/** The hold reason each plan-data refusal is stored as on the row (migration 1013): the code without its `deploy_verify_` prefix. */
const HOLD_OF_PLAN_CODE: Readonly<Record<string, VerifyHoldReason>> = { deploy_verify_unconfigured: "unconfigured", deploy_verify_run_over_daily: "run_over_daily" };

export interface VerifyRunLimits {
  /** What one tester job may spend: its cap and its reservation. */
  runUsd: number;
  /** What the repository's tester runs may spend in a UTC day: the stage's OWN cap (`deployVerifyPerRepoDailyUsd`), counted over the tester's runs only; the shared cap and the claim verifier's and analyst's spend are not part of it. */
  perRepoDailyUsd: number;
  /** D#6: how many tester jobs one repository may start in a UTC day, automatic and pressed ones together. */
  perRepoDailyRuns: number;
}
/** An answer refused as a whole is logged with the rule that refused it: closed words, never a value of the answer. */
function logRefused(runId: string | null, outcome: VerifyOutcome): void {
  if (outcome.input.status !== "unverified" || outcome.input.reason !== "envelope_rejected") return;
  const rule = [outcome.rejection ?? "record", outcome.rule].filter((word) => word !== undefined).join(":");
  console.info(JSON.stringify({ event: "verify.answer_refused", run_id: runId, rule }));
}

/** What the pipeline's rules (`outcomeFromAnswer`) answer. */
export interface VerifyOutcome {
  input: FinishInput;
  failedJourneyIds: string[];
  /** D#749 VERIFY-SIGNIN-EXPIRY: the row waits for a new sign-in instead of finishing (see pipeline's `RowOutcome.park`). When the park limit is used, `input` (`unverified: sign_in_expired`) is written instead. */
  park?: "needs_sign_in";
  /** Set when the answer was refused as a whole: the closed reason (D#749: stored on the row's fact, so a person and the card can see why). */
  rejection?: string;
  /** Which rule refused, beside a `bad_value` (pipeline's `RowOutcome.rule`): for the log only. */
  rule?: string;
  /** D#6: passed points that said their change is saved on the server (pipeline's `RowOutcome.savedOnServer`). */
  savedOnServer?: number;
  /** D#6: passed points the server's record must show a change of (pipeline's `RowOutcome.needsRecord`). */
  needsRecord?: { id: string; thing: ServerThing }[];
  serverUndo?: number;
  unclear?: boolean;
  refusalsPlaced?: boolean;
}

export interface VerifyRunDeps {
  /** D#6 P5: absent, no repository is checked in our sandbox. */
  sandbox?: VerifySandbox;
  /** D#6 P5: `@fx/runner`'s `endUnstartedRun`, for a sandbox run that stayed `pending` or `paused` past its bound. */
  endUnstarted?: (accountId: string, runId: string) => Promise<boolean>;
  /** pipeline's `sandboxVerdict`, injected like `outcome`. */
  sandboxOutcome?: (journeys: readonly Journey[], envelope: unknown, context: { runId: string; origin: string; testAccountLabel: string; saves?: boolean; cut?: NotCheckedWhy }) => VerifyOutcome;
  /** The runner login's pool. */
  pool: Pool;
  /** A starter that leaves a queued runner run pending for a runner to claim (`queued: "accept"`). */
  starter: RunStarter;
  /** The tester's seat. Refused (no card, no model, no installation): the row waits and the refusal is reported. */
  resolveSeat: (request: { accountId: string; repoId: string; role: string; purpose: "deploy_verify"; capUsd: number; points: number }) => Promise<SeatResult>;
  /** The figures, read when needed (plan data in production). A throw fails closed: nothing starts. */
  limits: () => VerifyRunLimits;
  /** pipeline's `buildVerifyPrompt`. */
  prompt: (input: { baseUrl: string; mergeSha: string; deployedCommit: string; journeys: readonly Journey[]; sandbox?: { saves: boolean; practiceItem?: string; practicePicture?: boolean; practiceCards?: string } }) => string;
  /** The `verify.browser_driver` setting of the repository (and the runner), when one is stored. Not given, or null: the default method. A throw fails closed: nothing starts. */
  browserDriver?: (input: { accountId: string; repoId: string }) => Promise<string | null>;
  /** pipeline's `outcomeFromAnswer`, given the repository's configured test account and the row's signed method (the account is judged from the envelope's `signed_in_as`, written by the verify server on a playwright runner only). */
  outcome: (journeys: readonly Journey[], raw: unknown, context: { testAccountLabel: string | null; method: VerifyMethod | null }) => VerifyOutcome;
}

/**
 * D#749 V2c-1: how the tester drives its browser. The runner's own Playwright browser unless the repository or the runner says `verify.browser_driver = "chrome"` (set only after the owner's smoke run
 * shows the CLI attaches Claude in Chrome with the runner's token). Anything else, an unreadable value included, is the default. The choice is the cloud's: it goes into the job as `browser_method`,
 * and the claim then hands the job only to a runner holding that method's capability.
 */
export const chooseBrowserMethod = (driver: string | null | undefined): BrowserMethod => (driver === "chrome" ? "chrome_runner" : "playwright_runner");

/** The repository's `browser_driver` setting (migration 1007), read under its tenant. Null when the repository has no settings row. */
export async function readBrowserDriver(pool: Pool, q: { accountId: string; repoId: string }): Promise<string | null> {
  return withTenant(pool, q.accountId, async (client) => {
    const { rows } = await client.query<{ browser_driver: string }>("SELECT browser_driver FROM verify_settings WHERE account_id = $1 AND repo_id = $2", [q.accountId, q.repoId]);
    return rows[0]?.browser_driver ?? null;
  });
}

const requestHash = (row: VerifyRow, deployed: string): string => createHash("sha256").update(JSON.stringify(["verify-stage", row.id, row.merge_sha, deployed])).digest("hex");

export function createVerifyRun(deps: VerifyRunDeps): Required<Pick<VerifyStageDeps, "ready" | "settle" | "opened" | "dailyHold">> {
  const tenant = <T>(accountId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> => withTenant(deps.pool, accountId, fn);
  /** `<repo>:<UTC day>` keys of today's daily-cap holds already reported. Keys of earlier days are dropped on the next report, so the set stays as small as one day's held repositories. */
  const reportedDailyHold = new Set<string>();

  /** Ends a deploying row `unverified` and calls off its deploy order; true when this call ended it. */
  async function endUnverified(accountId: string, rowId: string, reason: VerifyReasonCode, why?: string, accountCheck?: "unverifiable"): Promise<boolean> {
    return tenant(accountId, async (client) => {
      // A refused start says why beside the reason, when the card has words for it.
      const r = await finishVerifyRow(client, accountId, rowId, { status: "unverified", reason, ...(accountCheck ? { accountCheck } : {}), ...(isVerifyDetailCode(why) ? { detail: why } : {}) });
      if (r.moved) await cancelOpenOrders(client, accountId, [rowId]);
      // A check made in parts may end `failed` here, on what an earlier part found.
      if (r.moved && r.row.status === "failed") await fileBug(client, accountId, rowId, failedOf(r.row), false);
      return r.moved;
    });
  }

  /** Ends a run's sign-in. A failure is reported and nothing more: the sign-in ends by itself. */
  const revoke = async (runId: string): Promise<void> => {
    await deps.sandbox?.revoke(runId).catch((err: unknown) => reportError(err, { stage: "verify_run.revoke" }));
  };

  /**
   * Writes why this row is waiting (or, with null, that it no longer waits on one of the three limits) so the card can say so. A write that fails is reported and never changes what the pass does:
   * the hold itself (nothing starts) is decided before and independent of this note.
   */
  async function noteHold(accountId: string, rowId: string, reason: VerifyHoldReason | null, since?: Date): Promise<void> {
    try {
      await tenant(accountId, (client) => setVerifyHold(client, accountId, rowId, reason, since));
    } catch (err) {
      reportError(err, { stage: "verify_run.hold_note" });
    }
  }

  /** A hold for the day's amount or count, dated to the day it was last found: the line puts today's behind the others (core's verify/queue.ts). */
  async function noteDailyHold(accountId: string, rowId: string, reason: VerifyHoldReason, current: VerifyRow): Promise<void> {
    if (current.hold_reason === reason && current.hold_since !== null && current.hold_since.toISOString().slice(0, 10) < new Date().toISOString().slice(0, 10)) await noteHold(accountId, rowId, null);
    await noteHold(accountId, rowId, reason);
  }

  const ready: Required<Pick<VerifyStageDeps, "ready">>["ready"] = async ({ accountId, repoId, row, deployedCommit }): Promise<ReadyOutcome> => {
    const mode = await readExecutionMode(deps.pool, accountId, repoId);
    // D#6 P5: a repository with no runner is checked in our sandbox when verification sessions are on for it, and not at all otherwise.
    const sandbox = !isRunnerMode(mode) && deps.sandbox?.enabled(repoId) === true ? deps.sandbox : undefined;
    // D#6: parts are the sandbox's own. A repository now checked another way would drop the finished ones, so the row is a person's, never a pass.
    if (row.parts.length > 0 && sandbox === undefined) {
      await endUnverified(accountId, row.id, "method_changed");
      return "ended";
    }
    if (!isRunnerMode(mode) && sandbox === undefined) {
      await endUnverified(accountId, row.id, "no_browser");
      return "ended";
    }
    // D#6: a sandbox check of many points is made in parts; this run takes the next one. A runner's job takes them all, as before.
    const split = sandbox !== undefined && row.journeys.length > PART_SIZE;
    // The app may have changed since the earlier parts (a deploy by hand, a rollback, a merge after the two-hour place ran out): see `countedParts`.
    const standing = split ? countedParts(row.parts, deployedCommit) : [];
    if (standing === null) {
      await endUnverified(accountId, row.id, "versions_differ");
      return "ended";
    }
    const repeating = answeredIds(standing).size < answeredIds(row.parts).size;
    const done = answeredIds(standing);
    const open = row.journeys.filter((j) => !done.has(j.id));
    // Asking points again must fit the table's parts as a whole, or it is not begun.
    if (repeating && row.parts.length + groupPoints(open).length > MAX_PARTS) {
      await endUnverified(accountId, row.id, "versions_differ");
      return "ended";
    }
    const points = split ? nextPartPoints(row.journeys, standing) : row.journeys;
    // D#6: a further part starts only on what the earlier ones left as they found it.
    if (split && row.parts.length > 0) {
      const putBack = await tenant(accountId, (client) => readVerifyPutBackState(client, accountId, row.id));
      if (putBack === "pending" && Date.now() - Date.parse(row.parts.at(-1)!.at) <= PUT_BACK_WAIT_MINUTES * 60_000) return "held";
      if (putBack !== "done") {
        await endUnverified(accountId, row.id, "put_back_failed");
        return "ended";
      }
    }
    // D#749 VERIFY-SIGNIN-EXPIRY: a row parked and started again takes a key of its own (the first job's key would replay the first job).
    let key = verifyStageRunKey(row.id, row.sign_in_parks, row.parts.length);
    const baseKey = key;
    let budgetRefused = false;
    if (sandbox !== undefined) {
      // A run the budget or the capacity refused, or whose sandbox did not start, keeps its key, so the next ask takes a key of its own.
      const next = await nextSandboxKey(accountId, key);
      if (next === null) return "held";
      // A tester command may have run and the run never got to running: the process that was starting it died, or the start failed after it. Never a second one.
      if (next.lost !== undefined) {
        if (next.lost.open) {
          if (!next.lost.overdue || deps.endUnstarted === undefined || !(await deps.endUnstarted(accountId, next.lost.runId))) return "held";
          await revoke(next.lost.runId);
        }
        await endUnverified(accountId, row.id, "run_failed", "sandbox_start_unconfirmed");
        return "ended";
      }
      // Closed or halted by a person between two tries: nothing more is started for it.
      if (next.retry === true && (await itemStopped(accountId, row.work_item_id))) {
        await endUnverified(accountId, row.id, "run_failed", "sandbox_not_started");
        return "ended";
      }
      if (next.startsExhausted !== undefined) {
        await endUnverified(accountId, row.id, "run_failed", next.startsExhausted);
        return "ended";
      }
      // A start already under way, or one whose pass died: the row is not running until its run is. Past the bound the run is ended for good
      // (compare-and-set: a start that comes up late reads that before it starts a tester, and stops its sandbox), and a later pass starts again.
      if (next.pending !== undefined) {
        if (!next.pending.overdue || deps.endUnstarted === undefined || !(await deps.endUnstarted(accountId, next.pending.runId))) return "held";
        await revoke(next.pending.runId);
        return afterFailedStart(accountId, row.id, baseKey, "agent_start_timeout");
      }
      // A wait for the account's budget has a limit like the others: then a person.
      if (next.budgetExpired) {
        await endUnverified(accountId, row.id, "budget_wait_expired");
        return "ended";
      }
      ({ key, budgetRefused } = next);
    }
    let limits: VerifyRunLimits;
    try {
      limits = deps.limits();
    } catch (err) {
      // Fail closed: figures that cannot be read start nothing; the next tick asks again.
        // Only the plan data's named refusals travel as their own code, so the report says which figure is wrong; any other failure keeps the error's own code.
      reportError(err, { stage: "verify_run.limits", code: err instanceof Error && PLAN_DATA_CODES.has(err.message) ? err.message : undefined });
      const why = err instanceof Error ? HOLD_OF_PLAN_CODE[err.message] : undefined;
      await noteHold(accountId, row.id, why ?? null);
      return "held";
    }
    // What this run may spend grows with its points; the configured per-run figure is the ceiling.
    const runUsd = deployVerifyCapUsd(limits.runUsd, points.length);
    const state = await tenant(accountId, async (client) => {
      const current = await readVerifyRow(client, accountId, row.id);
      const started = await client.query("SELECT 1 FROM agent_run_idempotency_keys WHERE account_id = $1 AND idempotency_key = $2", [accountId, key]);
      // A job that already started is answered, not held back by the cap it was counted in.
      const over = started.rows.length > 0 ? false : await overRepoDailyUsd(client, accountId, repoId, runUsd, limits.perRepoDailyUsd, "tester");
      // D#6: a check made in parts may cost no more than the day's amount altogether: at its start all planned parts, before each later run what it has used and that run.
      // Points asked again for a new version are begun only when all that is left of the check fits.
      const need = repeating ? plannedUsd(open, (n) => deployVerifyCapUsd(limits.runUsd, n)) : row.parts.length === 0 && row.sign_in_parks === 0 ? plannedCost(row, limits) : runUsd;
      const tooCostly = split && started.rows.length === 0 && (await overCheckUsd(client, accountId, row.id, need, limits.perRepoDailyUsd));
      // D#6: the count of the day, read in the same pass as the money and protected by the same thing only: the sweep's lock (verifyStage.ts). A second starter of these
      // jobs would need its own protection, or two could take the last place.
      const startedToday = started.rows.length > 0 ? 0 : await testerStartsToday(client, accountId, repoId);
      const full = started.rows.length === 0 && startedToday >= limits.perRepoDailyRuns;
      const settings = await readVerifySettings(client, repoId);
      const repo = await client.query<{ gh_owner: string | null; gh_name: string | null }>("SELECT gh_owner, gh_name FROM repos WHERE id = $1 AND account_id = $2", [repoId, accountId]);
      const pairing = await client.query<{ code_repo: string }>("SELECT code_repo FROM repo_pairing WHERE repo_id = $1 AND account_id = $2", [repoId, accountId]);
      return { current, over, full, tooCostly, settings, repo: repo.rows[0], codeRepo: pairing.rows[0]?.code_repo ?? null };
    });
    // The row moved on (ended by a switch-off, or started by another pass): nothing to do.
    if (state.current === null || state.current.status !== "deploying") return "held";
    if (state.tooCostly) {
      await endUnverified(accountId, row.id, repeating ? "versions_differ" : "over_daily_amount");
      return "ended";
    }
    // D#749 VERIFY-SIGNIN-EXPIRY: the runners' saved sign-in is gone (every runner that said anything says expired or missing): the job would only come back without an account, so the row waits for a
    // new one. A wait that stood 24 hours ends the row. Nothing is read from a runner but its closed state word; a runner that never said one (an older build) does not hold the row.
    // A row behind another row of the repository that is parked for the sign-in waits on the same one (the park's start): the saved sign-in is as gone for this row's job, and a report newer
    // than that park lets both go. Without it every merge behind a parked row would start a job that comes back without an account.
    const ownHold = state.current.hold_reason === "needs_sign_in" && state.current.hold_since !== null ? state.current.hold_since : null;
    const parkedBefore = ownHold !== null ? null : (await tenant(accountId, (client) => readVerifyTurn(client, accountId, repoId))).parked.find((p) => p.id !== row.id)?.hold_since ?? null;
    const heldForSignIn = ownHold !== null || parkedBefore !== null ? { since: ownHold ?? parkedBefore! } : null;
    // The sandbox's session is made for the run: no runner's saved sign-in plays any part.
    if (sandbox === undefined && signInGate(await tenant(accountId, (client) => readSignInReports(client, accountId)), heldForSignIn) === "park") {
      if (heldForSignIn !== null && Date.now() - heldForSignIn.since.getTime() > SIGN_IN_WAIT_HOURS * 3_600_000) {
        await endUnverified(accountId, row.id, "sign_in_expired");
        return "ended";
      }
      await noteHold(accountId, row.id, "needs_sign_in", parkedBefore ?? undefined);
      return "held";
    }
    if (state.over) {
      // Held by the stage's own daily cap: say so once per repository per UTC day (the same report channel as the other holds), so a row waiting on it is never silent.
      // The day is the process clock's UTC day (the cap's own day is the database's UTC day; the two differ only by clock skew around midnight, which costs at most one repeated log line).
      const today = new Date().toISOString().slice(0, 10);
      const day = `${repoId}:${today}`;
      if (!reportedDailyHold.has(day)) {
        for (const k of reportedDailyHold) if (!k.endsWith(`:${today}`)) reportedDailyHold.delete(k);
        reportedDailyHold.add(day);
        reportError(new Error("deploy_verify_daily_cap"), { stage: "verify_run.daily_cap", code: "deploy_verify_daily_cap" });
      }
      // The log line above is once a day; the note on the row is what the card reads, and it is kept current on every tick (a repeat of the same reason writes nothing).
      await noteDailyHold(accountId, row.id, "daily_cap", state.current);
      return "held";
    }
    if (state.full) {
      const today = new Date().toISOString().slice(0, 10);
      const day = `count:${repoId}:${today}`;
      if (!reportedDailyHold.has(day)) {
        for (const k of reportedDailyHold) if (!k.endsWith(`:${today}`)) reportedDailyHold.delete(k);
        reportedDailyHold.add(day);
        reportError(new Error("deploy_verify_daily_count"), { stage: "verify_run.daily_count", code: "deploy_verify_daily_count" });
      }
      await noteDailyHold(accountId, row.id, "daily_count", state.current);
      return "held";
    }
    // None of the limits holds this row now: whatever reason an earlier tick wrote is gone (a later wait, for the seat or the address, has no reason of its own).
    if (state.current.hold_reason !== null) await noteHold(accountId, row.id, null);
    const [codeOwner, codeName] = state.codeRepo === null ? [] : state.codeRepo.split("/");
    // The merge commit lives on the public repository when the repository is paired with one.
    const clone = codeOwner && codeName ? { owner: codeOwner, name: codeName } : state.repo?.gh_owner && state.repo.gh_name ? { owner: state.repo.gh_owner, name: state.repo.gh_name } : null;
    if ((sandbox === undefined && clone === null) || state.settings.baseUrl === null) return "held";
    const baseUrl = state.settings.baseUrl;
    if (sandbox !== undefined) {
      // No named test account to compare with: the check could never be judged, so nothing is paid for.
      if (state.settings.testAccountLabel === null) {
        await endUnverified(accountId, row.id, "account_unverifiable", undefined, "unverifiable");
        return "ended";
      }
      const problem = await sandbox.check(accountId, baseUrl);
      if (problem !== null) {
        await endUnverified(accountId, row.id, problem === "target_not_allowed" || problem === "sandbox_not_set_up" ? "run_failed" : "sign_in_refused", problem);
        return "ended";
      }
    }

    // The prompt refuses a journey whose id or source is not ours. The row's journeys never change, so that refusal never clears: the row ends rather than being tried every tick.
    let prompt: string;
    // Practice objects only for a check that may save, and only those its points are about.
    const practice = sandbox?.saves() === true ? practiceNeeds(points) : undefined;
    const practiceTitle = practiceItemTitle(row.id);
    try {
      prompt = deps.prompt({ baseUrl: state.settings.baseUrl, mergeSha: row.merge_sha, deployedCommit, journeys: points, ...(sandbox === undefined ? {} : { sandbox: { saves: sandbox.saves(), ...(practice?.item === true ? { practiceItem: practiceTitle } : {}), ...(practice?.wallpaper === true ? { practicePicture: true } : {}), ...(practice?.queue === true ? { practiceCards: practiceCardTitle(practiceTitle) } : {}) } }) });
    } catch (err) {
      reportError(err, { stage: "verify_run.prompt" });
      await endUnverified(accountId, row.id, "run_failed");
      return "ended";
    }

    let browserMethod: BrowserMethod | undefined;
    try {
      if (sandbox === undefined) browserMethod = chooseBrowserMethod(deps.browserDriver === undefined ? null : await deps.browserDriver({ accountId, repoId }));
    } catch (err) {
      reportError(err, { stage: "verify_run.browser_driver" });
      return "held";
    }

    const seat = await deps.resolveSeat({ accountId, repoId, role: DEPLOY_VERIFIER_ROLE, purpose: "deploy_verify", capUsd: runUsd, points: points.length });
    if (!seat.ok) {
      reportError(new Error(seat.reason), { stage: "verify_run.seat", code: seat.reason });
      return "held";
    }
    if (seat.seat.capUsd !== runUsd || seat.seat.spend.estimateModelUsd !== runUsd || seat.seat.spend.perSpawnCapUsd !== runUsd) return "held";
    // Once the budget refused a run, ask by reading before writing another: a sandbox check runs on the operator subscription, so no model money is in it.
    if (budgetRefused) {
      const room = await checkHeadroom(deps.pool, { accountId, ...headroomSpendFor({ ...seat.seat.spend, repoId }, true) });
      if (room.decision === "deny" && verifyWaitOf("refused_spend", room.reason) !== null) return "held";
    }

    const input: StartAgentRunInput = {
      ...seat.seat,
      accountId,
      repoId,
      role: DEPLOY_VERIFIER_ROLE,
      // D#6 P5: a runner is never asked for the sandbox's method; the sandbox run takes no checkout.
      ...(sandbox === undefined ? { browserMethod, cloneRepo: { owner: clone!.owner, name: clone!.name, sha: row.merge_sha } } : { verify: { method: SANDBOX_VERIFY_METHOD, baseUrl, journeys: points.map((j) => j.id), reload: points.filter((j) => readPersistence(j.persistence) !== "view_only").map((j) => j.id) } }),
      product: "team",
      expectedExecutionMode: mode,
      prompt,
      workdir: VERIFIER_WORKDIR,
      headSha: row.merge_sha,
      idempotency: { key, requestHash: requestHash(row, deployedCommit) },
    };
    let started: Awaited<ReturnType<RunStarter["start"]>>;
    try {
      started = await deps.starter.start(input);
    } catch (err) {
      if (sandbox !== undefined && err instanceof DispatchFailedError) {
        // No room for a sandbox: the row waits. Any other failed start is tried again, a bounded number of times. The card reads either from the run.
        await revoke(err.runId);
        if (err.failureReason === "provider_capacity") return "held";
        return afterFailedStart(accountId, row.id, baseKey, err.failureReason, err.originalError);
      }
      if (!(err instanceof RunPrecheckRefusedError)) throw err;
      // Refused before a run row exists: the row cannot be verified. A throw would leave it `deploying` and asked again on every pass, ahead of the repository's other rows.
      await endUnverified(accountId, row.id, "run_failed", err.reason);
      return "ended";
    }
    // A run that was refused never started: no sign-in of it may stay good.
    if (sandbox !== undefined && started.refused !== undefined) await revoke(started.runId);
    // The account's budget is full: the row waits (its card reads that from the run) and asks again later.
    if (sandbox !== undefined && started.refused !== undefined && verifyWaitOf("refused_spend", started.refused) !== null) return "held";
    if (started.refused !== undefined) {
      // Refused at admit: the run row exists and nothing was spent; the row cannot be verified.
      await endUnverified(accountId, row.id, "run_failed", started.refused);
      return "ended";
    }
    const given = deployVerifyFigures(points.length).limits;
    console.info(JSON.stringify({ event: "verify.run_limits", run_id: started.runId, points: points.length, ...(split ? { part: row.parts.length + 1 } : {}), minutes: given.maxRunMs / 60_000, turns: given.maxTurns, model_calls: given.maxModelCalls, cap_usd: runUsd }));
    if (sandbox !== undefined) {
      // Made while the sandbox starts, long before the tester can look. Without them the points about them end blocked; the check itself goes on.
      // Without them the task text would name things that are not there: the run is ended and the row says the fault was ours.
      if (practice !== undefined) {
        const made = await sandbox.practice(started.runId, repoId, practiceTitle, practice).then(() => true, (err: unknown) => {
          reportError(err, { stage: "verify_run.practice" });
          return false;
        });
        if (!made) {
          // Sign-in first, so a sandbox already on its way can do nothing; then the run, when it has not started. A started one is ended by the closing sweep.
          await revoke(started.runId);
          await deps.endUnstarted?.(accountId, started.runId).catch((err: unknown) => reportError(err, { stage: "verify_run.practice_end" }));
          await endUnverified(accountId, row.id, "run_failed", "practice_not_made");
          return "ended";
        }
      }
      // The method is set here, by the cloud: there is no job, and nothing the run reports can name it.
      await tenant(accountId, (client) => startRunning(client, accountId, row.id, { method: SANDBOX_VERIFY_METHOD, deployedCommit, runId: started.runId, partPoints: split ? points.map((j) => j.id) : null }));
      return "started";
    }
    // The row's method is read back from the job the run was signed with: the value the claim gated on and the tool digest covers. Nothing a run reports can reach it. A run without a valid one cannot be
    // checked (the issuer never signs such a job), so the row ends rather than carry a guess.
    const signed = await tenant(accountId, (client) =>
      client.query<{ method: string | null }>("SELECT job_signed #>> '{job,browser_method}' AS method FROM agent_runs WHERE account_id = $1 AND id = $2 AND role = $3 AND head_sha = $4", [accountId, started.runId, DEPLOY_VERIFIER_ROLE, row.merge_sha]),
    );
    const signedMethod = signed.rows[0]?.method;
    if (!isBrowserMethod(signedMethod)) {
      await endUnverified(accountId, row.id, "run_failed");
      return "ended";
    }
    await tenant(accountId, (client) => startRunning(client, accountId, row.id, { method: signedMethod, deployedCommit, runId: started.runId }));
    return "started";
  };

  const itemStopped = async (accountId: string, workItemId: string): Promise<boolean> =>
    tenant(accountId, async (client) =>
      (await client.query("SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 AND (stage IN ('closed', 'closed_unmerged') OR halted_at IS NOT NULL)", [accountId, workItemId])).rows.length > 0);

  /** The sandbox runs made under one key of a row, newest first. `began`: a tester may have run in it, so it is never made again. */
  async function sandboxRuns(accountId: string, base: string) {
    const { rows } = await tenant(accountId, (client) =>
      client.query<{ key: string; run_id: string; status: string; failure_reason: string | null; calls: boolean; ran: boolean; starting: boolean; overdue: boolean; just_ended: boolean; recent: boolean; stale: boolean }>(
        `SELECT k.idempotency_key AS key, r.id AS run_id, r.status, ${runFailureReasonSql("r")} AS failure_reason,
                coalesce(r.metered_model_calls, 0) > 0 AS calls,
                EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = r.account_id AND e.run_id = r.id AND e.kind = 'run.status_changed' AND e.payload->>'to' = 'running') AS ran,
                EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = r.account_id AND e.run_id = r.id AND e.kind = $7) AS starting,
                now() - r.created_at >= make_interval(secs => $5) AS overdue, coalesce(r.ended_at, r.created_at) > now() - make_interval(mins => $6::int) AS just_ended,
                r.created_at > now() - make_interval(mins => $3::int) AS recent, r.created_at <= now() - make_interval(hours => $4::int) AS stale
           FROM agent_run_idempotency_keys k JOIN agent_runs r ON r.account_id = k.account_id AND r.id = k.run_id
          WHERE k.account_id = $1 AND (k.idempotency_key = $2::text OR k.idempotency_key LIKE $2::text || ':w%') ORDER BY r.created_at DESC, r.id DESC`,
        [accountId, base, RUN_WAIT_RETRY_MINUTES, SIGN_IN_WAIT_HOURS, UNSTARTED_RUN_BOUND_SECONDS, SANDBOX_RESTART_MINUTES, AGENT_STARTING_EVENT],
      ),
    );
    return rows.map((r) => {
      // "Starting" says the tester may have been started. A start refused for the rate limit says it was not (sandboxTarget.ts) unless model calls are on record.
      const starting = r.starting && !(r.failure_reason === "sandbox_rate_limited" && !r.calls);
      const began = r.calls || r.ran || starting;
      return { ...r, began, lost: starting && !r.ran, startFailed: !began && isSandboxStartFailure(r.status, r.failure_reason) };
    });
  }

  /**
   * The key of the row's next sandbox run: the one in use, or a new one after each refusal for room and each failed start. Null: refused or failed too recently to
   * ask again. `pending`: the key's run has not started yet. `startsExhausted`: the last try failed and nothing ended the row for it. `lost`: a tester may have started
   * in a run that never got as far as running, so it is not made again. `retry`: the last try did not start.
   */
  async function nextSandboxKey(accountId: string, base: string): Promise<{ key: string; budgetRefused: boolean; budgetExpired?: boolean; pending?: { runId: string; overdue: boolean }; startsExhausted?: VerifyDetailCode; lost?: { runId: string; open: boolean; overdue: boolean }; retry?: boolean } | null> {
    const rows = await sandboxRuns(accountId, base);
    const newest = rows[0];
    if (newest?.lost === true) return { key: newest.key, budgetRefused: false, lost: { runId: newest.run_id, open: newest.status === "pending" || newest.status === "paused", overdue: newest.overdue } };
    const live = rows.find((r) => verifyWaitOf(r.status, r.failure_reason) === null && !r.startFailed);
    if (live !== undefined) return { key: live.key, budgetRefused: false, ...(live.status === "pending" && !live.began ? { pending: { runId: live.run_id, overdue: live.overdue } } : {}) };
    if (rows[0]?.startFailed === true) {
      if (rows.filter((r) => r.startFailed).length >= MAX_SANDBOX_STARTS) return { key: rows[0].key, budgetRefused: false, startsExhausted: startFailureDetail(rows[0].failure_reason ?? "") };
      if (rows[0].just_ended) return null;
    }
    const last = rows[0] === undefined ? null : verifyWaitOf(rows[0].status, rows[0].failure_reason);
    if (last === "sandbox_capacity" && rows[0]!.recent) return null;
    // The wait is counted from the first refusal for the budget: none of these runs ever started.
    const budgetExpired = last === "account_budget" && rows.some((r) => r.stale && verifyWaitOf(r.status, r.failure_reason) === "account_budget");
    return { key: rows.length === 0 ? base : `${base}:w${rows.length}`, budgetRefused: last === "account_budget", budgetExpired, ...(rows[0]?.startFailed === true ? { retry: true } : {}) };
  }

  /**
   * A sandbox that did not start: the row stays in line for another try. The last try, or a failure that waiting does not mend, ends it with what stopped that one. So
   * does a start whose tester command may have run.
   */
  async function afterFailedStart(accountId: string, rowId: string, base: string, failureReason: string, providerError?: unknown): Promise<"held" | "ended"> {
    const detail = startFailureDetail(failureReason, providerError);
    const rows = await sandboxRuns(accountId, base);
    const lost = rows[0]?.lost === true;
    if (!lost && !isPermanent(providerError, detail) && rows.filter((r) => r.startFailed).length < MAX_SANDBOX_STARTS) return "held";
    await endUnverified(accountId, rowId, "run_failed", lost ? "sandbox_start_unconfirmed" : detail);
    return "ended";
  }

  const plannedCost = (row: VerifyRow, limits: VerifyRunLimits): number => plannedUsd(row.journeys, (points) => deployVerifyCapUsd(limits.runUsd, points));

  /** D#6: asked when a row is waiting to start: a check whose planned parts cost more than the day's amount goes to a person at once, before anything is deployed. */
  const opened: Required<Pick<VerifyStageDeps, "opened">>["opened"] = async ({ accountId, repoId, row }) => {
    if (row.journeys.length <= PART_SIZE || row.parts.length > 0 || row.sign_in_parks > 0 || deps.sandbox?.enabled(repoId) !== true) return undefined;
    if (isRunnerMode(await readExecutionMode(deps.pool, accountId, repoId))) return undefined;
    let limits: VerifyRunLimits;
    try {
      limits = deps.limits();
    } catch {
      // fx-swallow-ok: figures that cannot be read decide nothing here; `ready` reports them and holds the row
      return undefined;
    }
    if (plannedCost(row, limits) <= limits.perRepoDailyUsd) return undefined;
    return (await endUnverified(accountId, row.id, "over_daily_amount")) ? "ended" : undefined;
  };

  /** D#6 P5: a sandbox row's end. The verdict reads the stored run only (a cancel or the watchdog may have won the race), never a status someone resumed with. */
  /**
   * Files the bug item of a failed row in the same transaction, and never at the price of the result: when the database refuses the item (or, with `giveUp`, when it
   * has kept failing past the bound) the item alone is undone, the failed result is kept, and the card says the item is missing.
   */
  async function fileBug(client: PoolClient, accountId: string, rowId: string, failed: readonly string[], giveUp: boolean): Promise<void> {
    await client.query("SAVEPOINT verify_bug_item");
    try {
      await fileBugItem(client, accountId, rowId, failed);
    } catch (err) {
      if (!giveUp && !isRefusedResult(err)) throw err;
      await client.query("ROLLBACK TO SAVEPOINT verify_bug_item");
      reportError(new Error("verify_bug_item_not_filed"), { stage: "verify_run.bug_item", code: "verify_bug_item_not_filed" });
    }
  }

  async function settleSandbox(accountId: string, row: VerifyRow, requalify: Requalify, giveUpBug: boolean): Promise<"settled" | "waiting"> {
    const read = await tenant(accountId, async (client) => {
      const run = row.run_id === null ? undefined : (await client.query<{ status: string; envelope: unknown; failure_reason: string | null; overdue: boolean; seconds: number | null; model_calls: number | null; tokens_out: string | null; usd: string | null }>(`SELECT r.status, r.envelope, round(extract(epoch from r.ended_at - r.created_at))::int AS seconds, r.metered_model_calls AS model_calls, r.tokens_out::text AS tokens_out, r.usd::text AS usd,${runFailureReasonSql("r")} AS failure_reason, now() - r.created_at >= make_interval(secs => $5) AS overdue FROM agent_runs r WHERE r.account_id = $1 AND r.id = $2 AND r.role = $3 AND r.head_sha = $4`, [accountId, row.run_id, DEPLOY_VERIFIER_ROLE, row.merge_sha, UNSTARTED_RUN_BOUND_SECONDS])).rows[0];
      return { run, settings: await readVerifySettings(client, row.repo_id) };
    });
    const { run, settings } = read;
    // A run that never started has no end of its own: the pass that was making its sandbox may have died. Past the bound it is ended
    // here (compare-and-set: a start still in flight reads that and stops its sandbox) and the row with it. The closing sweep (verifyCloser.ts) ends it
    // too, also where no pass lists the repository.
    if (run !== undefined && (run.status === "pending" || run.status === "paused")) {
      if (!run.overdue || deps.endUnstarted === undefined || !(await deps.endUnstarted(accountId, row.run_id!))) return "waiting";
      await revoke(row.run_id!);
      await endUnverified(accountId, row.id, "run_failed", "sandbox_not_started");
      return "settled";
    }
    if (run !== undefined && run.status !== "succeeded" && !ENDED.has(run.status)) return "waiting";

    // The points this run was given: all of the row's, unless it is one part of them.
    const split = row.part_points !== null;
    const points = split ? row.journeys.filter((j) => row.part_points!.includes(j.id)) : row.journeys;
    let input: FinishInput;
    let failed: string[] = [];
    let savedOnServer = 0;
    let needsRecord: { id: string; thing: ServerThing }[] = [];
    let serverUndo = 0;
    // A run whose answer file could not be taken is stored as failed, with why: the verdict's own table says what that means.
    const stored = (run?.envelope as { fx_sandbox_answer?: { problem?: unknown; answer?: unknown } } | null | undefined)?.fx_sandbox_answer;
    const problem = stored?.problem;
    // A run that did not end cleanly says what stopped it; with a saved answer in hand, that answer is judged as an unfinished one.
    const cut = run === undefined || run.status === "succeeded" ? undefined : await tenant(accountId, (client) => readRunCut(client, accountId, row.run_id!, run.status));
    const saves = deps.sandbox?.saves() === true;
    const context = { runId: row.run_id ?? "", origin: settings.baseUrl ?? "", testAccountLabel: settings.testAccountLabel ?? "", ...(saves ? { saves } : {}), ...(cut === undefined ? {} : { cut }) };
    const saved = stored?.answer !== undefined;
    if (run !== undefined && run.status !== "succeeded" && typeof problem === "string") {
      const stopped = judge(() => deps.sandboxOutcome!(points, run.envelope, context));
      logRefused(row.run_id, stopped);
      const judged = stopped.input;
      input = judged.status === "unverified" ? judged : { status: "unverified", reason: "run_failed" };
      if (problem === "sandbox_stopped") input = { status: "unverified", reason: "run_failed", detail: "sandbox_stopped" };
    } else if (run === undefined || (run.status !== "succeeded" && !saved)) {
      const limit = cut === undefined ? undefined : LIMIT_DETAIL[cut];
      const detail = run === undefined ? "sandbox_stopped" : (limit ?? sandboxRunEnd(run.status, run.failure_reason));
      // A limit ended the run before anything was saved: every point is named as not checked.
      const result = limit === undefined ? undefined : points.map((j) => ({ id: j.id, result: "unverified" as const, steps: [], console_errors: 0, undo_checked: false, reloaded: false, not_checked: cut! }));
      input = { status: "unverified", reason: "run_failed", ...(detail === null ? {} : { detail }), ...(result === undefined ? {} : { result }) };
    } else {
      // Two records of refusals: our app's `verify.refused` rows (read here) and the browser server's own list in the answer (read by `sandboxOutcome`). Where they
      // differ, neither outranks the other: a refusal in EITHER that is not excused means no pass. Both excuse only the reads in SANDBOX_EXCUSED_READS; the app's own
      // shell asks for those, so they say nothing about a journey. Every other name, and any not matched exactly, counts.
      const refusals = (await tenant(accountId, (client) => readVerifyRefusedNames(client, accountId, row.run_id!))).filter((name) => !deps.sandbox?.excused.has(name));
      const outcome = judge(() => deps.sandboxOutcome!(points, run.envelope, context));
      logRefused(row.run_id, outcome);
      input = outcome.input;
      failed = outcome.failedJourneyIds;
      savedOnServer = outcome.savedOnServer ?? 0;
      needsRecord = outcome.needsRecord ?? [];
      serverUndo = outcome.serverUndo ?? 0;
      // The app refused this run's session something: a click that was refused can never be part of a pass.
      if (input.status === "verified" && refusals.length > 0) input = { status: "unverified", reason: "journey_blocked", result: input.result, accountCheck: input.accountCheck };
      const refused = refusals.length > 0 || ("result" in input && (input.result ?? []).some((j) => (j.refused?.length ?? 0) > 0 || j.refused_more === true));
      // A failure seen on a point where something was refused may be our own limit's doing: that point is blocked, what the tester saw stays on it, marked
      // `reported_fail`, and no bug item is opened for it. `sandboxOutcome` has already done this from the browser server's record, which names the point of each
      // refusal (and for a later point that may follow from it). The app's own record names no point and is not compared refusal by refusal: it holds every
      // failure only when the browser's record places no refusal at all. Once the browser places one, a refusal only the app recorded holds nothing.
      const unplaced = refusals.length > 0 && outcome.refusalsPlaced !== true;
      const reported = reportedResults(run.envelope);
      const turned = "result" in input && (input.result ?? []).some((j) => j.result === "blocked" && j.for_person === undefined && reported.get(j.id) !== "blocked");
      if (input.status === "failed" && unplaced) input = { status: "unverified", reason: "journey_blocked", result: input.result, accountCheck: input.accountCheck };
      // On a row that still fails, a point of its own that was blocked keeps what the tester saw as well; so does a run that was cut short.
      if (input.status !== "verified" && input.result != null) input = { ...input, result: input.result.map((j) => (reported.get(j.id) === "fail" && (unplaced || j.result === "blocked") ? { ...j, result: "blocked" as const, reported_fail: true } : j)) };
      if (input.status === "unverified" && input.reason === "journey_blocked") {
        if (refused) input = { ...input, detail: "person_step" };
        // A point the verdict itself took to a person is not a request that failed.
        else if (outcome.unclear === true) input = { ...input, detail: "save_unclear" };
        // With no refusal by the app behind it, the browser server's record holds a request our own rule stopped, or one that got no answer.
        else if (turned) input = { ...input, detail: "request_not_completed" };
        failed = [];
      }
      // The app did not know the session: a new run with a new session, through the bounded counter a runner's lost sign-in uses.
      if (input.status === "unverified" && input.reason === "sign_in_refused" && row.sign_in_parks < MAX_SIGN_IN_PARKS) {
        const parked = await tenant(accountId, (client) => parkVerifyRow(client, accountId, row.id));
        return parked.moved ? "waiting" : "settled";
      }
      // A check that may save passes only if the server's own record agrees: what it changed is put back first, then read.
      if (input.status === "verified" && saves && row.run_id !== null) {
        await revoke(row.run_id);
        const changes = await tenant(accountId, (client) => readVerifyChanges(client, accountId, row.run_id!));
        const short = saveShortfall(changes, savedOnServer, serverUndo);
        if (short !== null) input = { status: "unverified", reason: "hollow_pass", result: input.result, accountCheck: input.accountCheck, detail: short };
      }
      // Mark, statement and record: a passed point whose thing the record holds no row of goes to a person, however the rest of the row ended.
      if (needsRecord.length > 0 && row.run_id !== null && input.result != null) {
        await revoke(row.run_id);
        const unrecorded = new Set(unrecordedPoints(await tenant(accountId, (client) => readVerifyChanges(client, accountId, row.run_id!)), needsRecord));
        if (unrecorded.size > 0) {
          const result = input.result.map((j) => (unrecorded.has(j.id) && j.result === "pass" ? { ...j, result: "blocked" as const, held_by: "not_in_record" as const } : j));
          input = input.status === "verified" ? { status: "unverified", reason: "journey_blocked", detail: "save_unclear", result, accountCheck: input.accountCheck } : { ...input, result };
        }
      }
      // A part is kept only for a build that holds the merge, whatever it found: the later parts are added to it.
      if (input.status !== "unverified" || (split && (input.result ?? []).some((j) => j.not_checked === undefined))) {
        // The app may have moved on while the check ran: the verdict stands only for a build that still holds the merge.
        const now = await requalify();
        if (now !== "qualified") {
          input = { status: "unverified", reason: now };
          failed = [];
        }
      }
    }
    if (split && "result" in input && input.result != null) {
      if (saves && input.status === "failed") {
        // Every earlier part, superseded ones too: their answers no longer count, but their changes were made and put back all the same.
        const after = holdFailuresAfterPutBack(row.journeys, row.parts, input.result);
        if (after.held > 0) {
          failed = after.result.filter((j) => j.result === "fail").map((j) => j.id);
          input = failed.length > 0 ? { ...input, result: after.result } : { status: "unverified", reason: "journey_blocked", detail: "save_unclear", result: after.result, accountCheck: input.accountCheck };
        }
      }
      const part: VerifyPart = {
        at: new Date().toISOString(), commit: row.deployed_commit!, run_id: row.run_id!, status: input.status, reason: input.status === "unverified" ? input.reason : null,
        detail: input.status === "unverified" ? (input.detail ?? null) : null, account_check: input.accountCheck ?? null, result: input.result ?? [],
      };
      if (goesOn(row.journeys, row.parts, part)) {
        // What this part changed goes back before the next one can start; one that fails here is retried by the sweep, and the next part waits for it.
        await revoke(row.run_id!);
        // The row goes back to the line with this part recorded; the next pass starts the next one. A repeat after a crash finds the run no longer the row's.
        if (await tenant(accountId, (client) => endPart(client, accountId, row.id, part))) {
          console.info(JSON.stringify({ event: "verify.run_used", run_id: row.run_id, status: part.status, part: row.parts.length + 1, points: points.length, answered: answeredIds([part]).size, ...(cut === undefined ? {} : { cut }), seconds: run?.seconds, model_calls: run?.model_calls, tokens_out: run?.tokens_out, usd: run?.usd }));
        }
        return "settled";
      }
      input = combineParts(row.journeys, [...row.parts, part]);
      failed = input.status === "failed" ? input.result.filter((j) => j.result === "fail").map((j) => j.id) : [];
    }
    const moved = await tenant(accountId, async (client) => {
      const done = await finishVerifyRow(client, accountId, row.id, input);
      // The row may end `failed` on an earlier part's finding even when this run's own end says less.
      if (done.moved && done.row.status === "failed") await fileBug(client, accountId, row.id, input.status === "failed" ? failed : failedOf(done.row), giveUpBug);
      return done.moved;
    });
    if (moved && run !== undefined) {
      // What the run used, so the figures in deployVerifyFigures.ts can be corrected from real runs. Counts and closed words only.
      const answered = "result" in input ? (input.result ?? []).filter((j) => j.not_checked === undefined && points.some((p) => p.id === j.id)).length : 0;
      console.info(JSON.stringify({ event: "verify.run_used", run_id: row.run_id, status: input.status, points: points.length, answered, ...(cut === undefined ? {} : { cut }), seconds: run.seconds, model_calls: run.model_calls, tokens_out: run.tokens_out, usd: run.usd }));
    }
    // Backstop for an end the sandbox target did not see (a watchdog or a lost run). The session ends by itself in 45 minutes if this fails.
    if (row.run_id !== null) await revoke(row.run_id);
    return "settled";
  }

  const settleRow = async ({ accountId, row, requalify }: SettleInput, giveUpBug = false): Promise<"settled" | "waiting"> => {
    // Only a row the cloud itself started in the sandbox says this: no runner may name the method.
    if (row.method === SANDBOX_VERIFY_METHOD) return settleSandbox(accountId, row, requalify ?? (async () => "deployment_unreachable"), giveUpBug);
    return tenant(accountId, async (client) => {
      const fresh = await readVerifyRow(client, accountId, row.id);
      if (fresh === null || fresh.status !== "running") return fresh === null ? "waiting" : "settled";
      const run = fresh.run_id === null ? undefined : (await client.query<{ status: string; envelope: unknown }>("SELECT status, envelope FROM agent_runs WHERE account_id = $1 AND id = $2 AND role = $3 AND head_sha = $4", [accountId, fresh.run_id, DEPLOY_VERIFIER_ROLE, fresh.merge_sha])).rows[0];
      let input: FinishInput;
      let failed: string[] = [];
      if (run === undefined || (ENDED.has(run.status) && run.status !== "succeeded")) {
        // D#749: the runner's named end of the job, when it gave one this stage knows (no browser, no saved sign-in, no answer), goes on the fact beside `run_failed`.
        const detail = run === undefined ? null : await runEndDetail(client, accountId, fresh.run_id!);
        input = { status: "unverified", reason: "run_failed", ...(detail === null ? {} : { detail }) };
      } else if (run.status !== "succeeded") {
        return "waiting";
      } else {
        const { testAccountLabel } = await readVerifySettings(client, fresh.repo_id);
        const outcome = judge(() => deps.outcome(fresh.journeys, run.envelope, { testAccountLabel, method: fresh.method }));
        logRefused(fresh.run_id, outcome);
        input = outcome.input.status === "unverified" && outcome.input.reason === "envelope_rejected" && isVerifyDetailCode(outcome.rejection) ? { ...outcome.input, detail: outcome.rejection } : outcome.input;
        failed = outcome.failedJourneyIds;
        // D#749 VERIFY-SIGNIN-EXPIRY: the runner's own marker says the app no longer knew the saved sign-in. The row waits (running -> pending, `needs_sign_in`) and the next ticks start it again once a
        // runner reports a fresh sign-in; the third park ends it instead, so a sign-in that keeps failing cannot loop. The fact of the first start stays; no verdict is written.
        if (outcome.park === "needs_sign_in" && fresh.sign_in_parks < MAX_SIGN_IN_PARKS) {
          const parked = await parkVerifyRow(client, accountId, row.id);
          return parked.moved ? "waiting" : "settled";
        }
      }
      const done = await finishVerifyRow(client, accountId, row.id, input);
      if (!done.moved) return "settled";
      if (input.status === "failed") await fileBug(client, accountId, row.id, failed, giveUpBug);
      return "settled";
    });
  };

  /** True when the row's run ended longer ago than the bound. A read that fails says no: then the failure is an outage and is retried. */
  const endedLongAgo = async ({ accountId, row }: SettleInput): Promise<boolean> => {
    try {
      const { rows } = await tenant(accountId, (client) =>
        client.query<{ long: boolean }>("SELECT ended_at <= now() - make_interval(secs => $3) AS long FROM agent_runs WHERE account_id = $1 AND id = $2", [accountId, row.run_id, SAVE_GIVE_UP_SECONDS]),
      );
      return rows[0]?.long === true;
    } catch {
      // fx-swallow-ok: the caller rethrows the failure it already has
      return false;
    }
  };

  /**
   * Saving a result must never be able to leave a row `running`. What the database will never take is tried a few times; any other failure is retried by each pass
   * until the run ended `SAVE_GIVE_UP_SECONDS` ago. Then the row ends without the result, as not verified, with its own code and none of the text. The run ended
   * already (its holds are closed by its own end); its sign-in is revoked as on the normal path.
   */
  const settle: Required<Pick<VerifyStageDeps, "settle">>["settle"] = async (input) => {
    for (let tries = 1; ; tries++) {
      try {
        return await settleRow(input);
      } catch (err) {
        if (isRefusedResult(err)) {
          if (tries >= RESULT_TRIES) break;
          continue;
        }
        if (!(await endedLongAgo(input))) throw err;
        // Past the bound: where only the bug item fails, the failed result is still kept.
        try {
          return await settleRow(input, true);
        } catch {
          // fx-swallow-ok: the report below says the result was not saved
          break;
        }
      }
    }
    // A fresh error: the failure's own message may quote the text.
    reportError(new Error("verify_result_not_saved"), { stage: "verify_run.result_refused", code: "verify_result_not_saved" });
    await endUnverified(input.accountId, input.row.id, "run_failed", "result_not_saved");
    if (input.row.run_id !== null) await revoke(input.row.run_id);
    return "settled";
  };

  /** The daily limit that would hold this row's next check today, so that no deploy is made for a check that cannot start. Figures that cannot be read answer null: `ready` says why. */
  async function dailyHold({ accountId, repoId, row }: { accountId: string; repoId: string; row: VerifyRow }): Promise<"daily_cap" | "daily_count" | null> {
    let limits: VerifyRunLimits;
    try {
      limits = deps.limits();
    } catch {
      // fx-swallow-ok: `ready` reads the same figures and reports the refusal; here nothing is decided on it
      return null;
    }
    const points = row.journeys.length > PART_SIZE ? nextPartPoints(row.journeys, row.parts) : row.journeys;
    return tenant(accountId, async (client) => {
      if (await overRepoDailyUsd(client, accountId, repoId, deployVerifyCapUsd(limits.runUsd, points.length), limits.perRepoDailyUsd, "tester")) return "daily_cap";
      return (await testerStartsToday(client, accountId, repoId)) >= limits.perRepoDailyRuns ? "daily_count" : null;
    });
  }

  return { ready, settle, opened, dailyHold };
}

/** The detail a limit puts on the card. */
const LIMIT_DETAIL: Readonly<Partial<Record<NotCheckedWhy, VerifyDetailCode>>> = { time: "run_timed_out", steps: "run_step_limit", calls: "run_call_limit", money: "run_money_limit" };
const CHECKPOINT_CUT: Readonly<Record<string, NotCheckedWhy>> = { run_time: "time", turns: "steps", model_calls: "calls", per_run_usd: "money", silence: "stopped" };

/**
 * What stopped a run that did not end cleanly, from its own stored events: the limit its checkpoint names, else what the CLI said it stopped on (its own budget and
 * turn stops end a run `failed`, with no checkpoint), else a spend refusal in mid-run (`killed_spend`), else only that it stopped.
 */
async function readRunCut(client: PoolClient, accountId: string, runId: string, status: string): Promise<NotCheckedWhy> {
  const { rows } = await client.query<{ kind: string | null; subtype: string | null }>(
    `SELECT (SELECT e.payload->>'kind' FROM run_events e WHERE e.account_id = $1 AND e.run_id = $2 AND e.kind = 'checkpoint' ORDER BY e.seq DESC LIMIT 1) AS kind,
            (SELECT e.payload#>>'{endDetail,result_subtype}' FROM run_events e WHERE e.account_id = $1 AND e.run_id = $2 AND e.kind = 'run.status_changed' AND e.payload->>'to' = $3 ORDER BY e.seq DESC LIMIT 1) AS subtype`,
    [accountId, runId, status],
  );
  const { kind, subtype } = rows[0] ?? { kind: null, subtype: null };
  if (kind !== null && Object.hasOwn(CHECKPOINT_CUT, kind)) return CHECKPOINT_CUT[kind]!;
  if (status === "killed_spend" || subtype === "error_max_budget_usd") return "money";
  return subtype === "error_max_turns" ? "steps" : "stopped";
}

/** The closed detail of a sandbox run that ended without succeeding, from the stored status and the platform's own failure code. */
function sandboxRunEnd(status: string, failureReason: string | null): VerifyDetailCode | null {
  // Before the status: a run ended because it never started carries this reason, as `timed_out` or `cancelled`.
  if (failureReason === "agent_start_timeout") return "sandbox_not_started";
  if (status === "timed_out") return "run_timed_out";
  if (status === "cancelled") return "run_cancelled";
  if (failureReason === "empty_agent_output") return "verify_answer_missing";
  if (failureReason === "sandbox_stopped" || failureReason === "sandbox_error") return "sandbox_stopped";
  return failureReason === "sandbox_busy" || failureReason === "sandbox_rate_limited" || failureReason === "internal_error" ? "sandbox_not_started" : null;
}

/**
 * The closed detail of the runner's `run_ended` event for a run, when it is one of the verify stage's detail codes; null otherwise (a cloud run, an event of another kind, a detail this
 * stage does not name). The runner protocol's schema already checked the event; only the stored closed word is read, and only a word on the list is kept.
 */
async function runEndDetail(client: PoolClient, accountId: string, runId: string): Promise<VerifyDetailCode | null> {
  const { rows } = await client.query<{ detail: string | null }>(
    `SELECT payload->>'detail' AS detail FROM run_events WHERE run_id = $1::uuid AND kind = $2::text AND payload->>'type' = 'run_ended' AND payload->>'reason' = 'runner_setup' AND account_id = $3::uuid ORDER BY seq DESC LIMIT 1`,
    [runId, RUNNER_EVENT_KIND, accountId],
  );
  const detail = rows[0]?.detail;
  return isVerifyDetailCode(detail) ? detail : null;
}

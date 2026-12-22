import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { DEPLOY_VERIFIER_ROLE, isBrowserMethod, type BrowserMethod } from "@fulcrumaxe/runner-protocol";
import { overRepoDailyUsd, verifyStageRunKey } from "@fx/core/src/plan/proposalVerifyLimits.js";
import { fileBugItem } from "@fx/core/src/verify/bugItem.js";
import type { Journey } from "@fx/core/src/verify/journeys.js";
import { MAX_SIGN_IN_PARKS, SIGN_IN_WAIT_HOURS, finishVerifyRow, isVerifyDetailCode, parkVerifyRow, readVerifyRow, setVerifyHold, startRunning, type FinishInput, type VerifyDetailCode, type VerifyHoldReason, type VerifyMethod, type VerifyReasonCode, type VerifyRow } from "@fx/core/src/verify/rows.js";
import { RUNNER_EVENT_KIND } from "@fx/core/src/onboarding/previewProgress.js";
import { readVerifySettings } from "@fx/core/src/verify/settings.js";
import { readSignInReports, signInGate } from "@fx/core/src/verify/signIn.js";
import { readVerifyTurn } from "@fx/core/src/verify/queue.js";
import { cancelOpenOrders } from "@fx/core/src/verify/orders.js";
import { RunPrecheckRefusedError, VERIFIER_WORKDIR, isRunnerMode, readExecutionMode, type StartAgentRunInput } from "@fx/runner";
import { reportError } from "@fx/telemetry";
import type { RunStarter } from "./preview.js";
import type { SeatResult } from "./seat.js";
import type { ReadyOutcome, VerifyStageDeps } from "./verifyStage.js";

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

const PLAN_DATA_CODES: ReadonlySet<string> = new Set(["deploy_verify_unconfigured", "deploy_verify_run_over_daily"]);
/** The hold reason each plan-data refusal is stored as on the row (migration 1013): the code without its `deploy_verify_` prefix. */
const HOLD_OF_PLAN_CODE: Readonly<Record<string, VerifyHoldReason>> = { deploy_verify_unconfigured: "unconfigured", deploy_verify_run_over_daily: "run_over_daily" };

export interface VerifyRunLimits {
  /** What one tester job may spend: its cap and its reservation. */
  runUsd: number;
  /** What the repository's tester runs may spend in a UTC day: the stage's OWN cap (`deployVerifyPerRepoDailyUsd`), counted over the tester's runs only; the shared cap and the claim verifier's and analyst's spend are not part of it. */
  perRepoDailyUsd: number;
}
/** What the pipeline's rules (`outcomeFromAnswer`) answer. */
export interface VerifyOutcome {
  input: FinishInput;
  failedJourneyIds: string[];
  /** D#749 VERIFY-SIGNIN-EXPIRY: the row waits for a new sign-in instead of finishing (see pipeline's `RowOutcome.park`). When the park limit is used, `input` (`unverified: sign_in_expired`) is written instead. */
  park?: "needs_sign_in";
  /** Set when the answer was refused as a whole: the closed reason (D#749: stored on the row's fact, so a person and the card can see why). */
  rejection?: string;
}

export interface VerifyRunDeps {
  /** The runner login's pool. */
  pool: Pool;
  /** A starter that leaves a queued runner run pending for a runner to claim (`queued: "accept"`). */
  starter: RunStarter;
  /** The tester's seat. Refused (no card, no model, no installation): the row waits and the refusal is reported. */
  resolveSeat: (request: { accountId: string; repoId: string; role: string; purpose: "deploy_verify"; capUsd: number }) => Promise<SeatResult>;
  /** The figures, read when needed (plan data in production). A throw fails closed: nothing starts. */
  limits: () => VerifyRunLimits;
  /** pipeline's `buildVerifyPrompt`. */
  prompt: (input: { baseUrl: string; mergeSha: string; deployedCommit: string; journeys: readonly Journey[] }) => string;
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

export function createVerifyRun(deps: VerifyRunDeps): Required<Pick<VerifyStageDeps, "ready" | "settle">> {
  const tenant = <T>(accountId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> => withTenant(deps.pool, accountId, fn);
  /** `<repo>:<UTC day>` keys of today's daily-cap holds already reported. Keys of earlier days are dropped on the next report, so the set stays as small as one day's held repositories. */
  const reportedDailyHold = new Set<string>();

  /** Ends a deploying row `unverified` and calls off its deploy order; true when this call ended it. */
  async function endUnverified(accountId: string, rowId: string, reason: VerifyReasonCode, why?: string): Promise<boolean> {
    return tenant(accountId, async (client) => {
      // A refused start says why beside the reason, when the card has words for it.
      const r = await finishVerifyRow(client, accountId, rowId, { status: "unverified", reason, ...(isVerifyDetailCode(why) ? { detail: why } : {}) });
      if (r.moved) await cancelOpenOrders(client, accountId, [rowId]);
      return r.moved;
    });
  }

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

  const ready: Required<Pick<VerifyStageDeps, "ready">>["ready"] = async ({ accountId, repoId, row, deployedCommit }): Promise<ReadyOutcome> => {
    const mode = await readExecutionMode(deps.pool, accountId, repoId);
    if (!isRunnerMode(mode)) {
      await endUnverified(accountId, row.id, "no_browser");
      return "ended";
    }
    // D#749 VERIFY-SIGNIN-EXPIRY: a row parked and started again takes a key of its own (the first job's key would replay the first job).
    const key = verifyStageRunKey(row.id, row.sign_in_parks);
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
    const state = await tenant(accountId, async (client) => {
      const current = await readVerifyRow(client, accountId, row.id);
      const started = await client.query("SELECT 1 FROM agent_run_idempotency_keys WHERE account_id = $1 AND idempotency_key = $2", [accountId, key]);
      // A job that already started is answered, not held back by the cap it was counted in.
      const over = started.rows.length > 0 ? false : await overRepoDailyUsd(client, accountId, repoId, limits.runUsd, limits.perRepoDailyUsd, "tester");
      const settings = await readVerifySettings(client, repoId);
      const repo = await client.query<{ gh_owner: string | null; gh_name: string | null }>("SELECT gh_owner, gh_name FROM repos WHERE id = $1 AND account_id = $2", [repoId, accountId]);
      const pairing = await client.query<{ code_repo: string }>("SELECT code_repo FROM repo_pairing WHERE repo_id = $1 AND account_id = $2", [repoId, accountId]);
      return { current, over, settings, repo: repo.rows[0], codeRepo: pairing.rows[0]?.code_repo ?? null };
    });
    // The row moved on (ended by a switch-off, or started by another pass): nothing to do.
    if (state.current === null || state.current.status !== "deploying") return "held";
    // D#749 VERIFY-SIGNIN-EXPIRY: the runners' saved sign-in is gone (every runner that said anything says expired or missing): the job would only come back without an account, so the row waits for a
    // new one. A wait that stood 24 hours ends the row. Nothing is read from a runner but its closed state word; a runner that never said one (an older build) does not hold the row.
    // A row behind another row of the repository that is parked for the sign-in waits on the same one (the park's start): the saved sign-in is as gone for this row's job, and a report newer
    // than that park lets both go. Without it every merge behind a parked row would start a job that comes back without an account.
    const ownHold = state.current.hold_reason === "needs_sign_in" && state.current.hold_since !== null ? state.current.hold_since : null;
    const parkedBefore = ownHold !== null ? null : (await tenant(accountId, (client) => readVerifyTurn(client, accountId, repoId))).parked.find((p) => p.id !== row.id)?.hold_since ?? null;
    const heldForSignIn = ownHold !== null || parkedBefore !== null ? { since: ownHold ?? parkedBefore! } : null;
    if (signInGate(await tenant(accountId, (client) => readSignInReports(client, accountId)), heldForSignIn) === "park") {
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
      await noteHold(accountId, row.id, "daily_cap");
      return "held";
    }
    // None of the three limits holds this row now: whatever reason an earlier tick wrote is gone (a later wait, for the seat or the address, has no reason of its own).
    if (state.current.hold_reason !== null) await noteHold(accountId, row.id, null);
    const [codeOwner, codeName] = state.codeRepo === null ? [] : state.codeRepo.split("/");
    // The merge commit lives on the public repository when the repository is paired with one.
    const clone = codeOwner && codeName ? { owner: codeOwner, name: codeName } : state.repo?.gh_owner && state.repo.gh_name ? { owner: state.repo.gh_owner, name: state.repo.gh_name } : null;
    if (clone === null || state.settings.baseUrl === null) return "held";

    // The prompt refuses a journey whose id or source is not ours. The row's journeys never change, so that refusal never clears: the row ends rather than being tried every tick.
    let prompt: string;
    try {
      prompt = deps.prompt({ baseUrl: state.settings.baseUrl, mergeSha: row.merge_sha, deployedCommit, journeys: row.journeys });
    } catch (err) {
      reportError(err, { stage: "verify_run.prompt" });
      await endUnverified(accountId, row.id, "run_failed");
      return "ended";
    }

    let browserMethod: BrowserMethod;
    try {
      browserMethod = chooseBrowserMethod(deps.browserDriver === undefined ? null : await deps.browserDriver({ accountId, repoId }));
    } catch (err) {
      reportError(err, { stage: "verify_run.browser_driver" });
      return "held";
    }

    const seat = await deps.resolveSeat({ accountId, repoId, role: DEPLOY_VERIFIER_ROLE, purpose: "deploy_verify", capUsd: limits.runUsd });
    if (!seat.ok) {
      reportError(new Error(seat.reason), { stage: "verify_run.seat", code: seat.reason });
      return "held";
    }
    if (seat.seat.capUsd !== limits.runUsd || seat.seat.spend.estimateModelUsd !== limits.runUsd || seat.seat.spend.perSpawnCapUsd !== limits.runUsd) return "held";

    const input: StartAgentRunInput = {
      ...seat.seat,
      accountId,
      repoId,
      role: DEPLOY_VERIFIER_ROLE,
      browserMethod,
      product: "team",
      expectedExecutionMode: mode,
      prompt,
      workdir: VERIFIER_WORKDIR,
      cloneRepo: { owner: clone.owner, name: clone.name, sha: row.merge_sha },
      headSha: row.merge_sha,
      idempotency: { key, requestHash: requestHash(row, deployedCommit) },
    };
    let started: Awaited<ReturnType<RunStarter["start"]>>;
    try {
      started = await deps.starter.start(input);
    } catch (err) {
      if (!(err instanceof RunPrecheckRefusedError)) throw err;
      // Refused before a run row exists: the row cannot be verified. A throw would leave it `deploying` and asked again on every pass, ahead of the repository's other rows.
      await endUnverified(accountId, row.id, "run_failed", err.reason);
      return "ended";
    }
    if (started.refused !== undefined) {
      // Refused at admit: the run row exists and nothing was spent; the row cannot be verified.
      await endUnverified(accountId, row.id, "run_failed", started.refused);
      return "ended";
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

  const settle: Required<Pick<VerifyStageDeps, "settle">>["settle"] = async ({ accountId, row }) => {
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
        const outcome = deps.outcome(fresh.journeys, run.envelope, { testAccountLabel: (await readVerifySettings(client, fresh.repo_id)).testAccountLabel, method: fresh.method });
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
      if (input.status === "failed") await fileBugItem(client, accountId, row.id, failed);
      return "settled";
    });
  };

  return { ready, settle };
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

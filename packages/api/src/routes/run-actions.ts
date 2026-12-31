import { pressedHash } from "@fx/core/src/runActions/press.js";
import { SPEC_NAMED_CODE, specNamedKey } from "@fx/core/src/work-items/specApproval.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { assertSurfaceOn } from "@fx/features/src/surfaceGuard.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { reportError } from "@fx/telemetry";
import { createHash } from "node:crypto";
import { z } from "zod";
import { withTenant } from "@fx/db/src/withTenant.js";
import { NotFoundError, ForbiddenError } from "@fx/core/src/tenancy/errors.js";
import { checkRetryAuthor, hasBlockingRetryChild, environmentRestartSpent, requestRunAction, reviewRetryAnswer, type AuthorCheckProvider, type RunActionKind, type RunActionSignal } from "@fx/core/src/runActions/index.js";
import type { RouteContext, RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { maxFixRounds } from "@fx/spend";
import { advanceActionFor, FOLLOW_UP_CHILD_START_SUPPORTED } from "@fx/core/src/work-items/advance.js";
import { specOfItemSql } from "@fx/core/src/work-items/stages.js";
import { fromProposalSql, numberedByDiscussionSql, PARENT_UNNUMBERED_SENTENCE, PARTS_UNNUMBERED_SENTENCE, splitPlanSql } from "@fx/core/src/work-items/buildIdentity.js";
import { START_STALE_CODE, isStaleStart } from "@fx/core/src/runActions/staleStart.js";
import { SubItemApprovalError } from "@fx/core/src/decisions/approveSubItem.js";
import { readEscalation, readReviewHold } from "@fx/core/src/work-items/reviewHold.js";
import { fixedCauseSentence } from "@fx/core/src/work-items/activity.js";
import { DEPS_CAUSE_WORDS, afterModelCause, isDepsCause } from "@fx/core/src/runActions/depsCause.js";
import { runDepsCauseSql } from "@fx/core/src/runActions/retryKind.js";
import { STOP_WORDS } from "@fx/core/src/work-items/stalled.js";
import {
  AlreadyRunningError,
  ApiError,
  AuthorCheckUnavailableError,
  EscalateError,
  ExternalRequiresHumanError,
  IdempotencyKeyReusedError,
  NoRepoError,
  NotApprovableError,
  SpecChangedError,
  NotCancellableError,
  RunActionsUnavailableError,
  RunNotRetryableError, RetryHasVerdictError, RetryEnvironmentError,
  UntrustedAuthorError,
} from "../errors.js";

/**
 * Statuses with a legal edge to `cancelled` in packages/runner's
 * RUN_STATUS_TRANSITIONS (D#31 C32 s1). Declared here because @fx/api does not
 * import @fx/runner (D#2 C52 s5 criterion 5); a test reads that file as text and
 * fails on drift. Anything else, an unknown status included, is refused.
 */
export const CANCELLABLE_RUN_STATUSES = ["pending", "running", "paused"] as const;

/** The injected signal seam (D#2 C52 s5 criterion 4). `null` until H14c-3b registers the worker's signal: both POSTs then answer 503. */
export const runActionDeps: {
  getRunActionSignal: () => RunActionSignal | null;
  /**
   * The H07 author check for retry (D#31 API-6b-3): the GitHub lookup and the allowlist intake uses. `null` until
   * production registers it: an external chain then answers 503 `author_check_unavailable`, an internal one is unaffected.
   */
  getAuthorCheck: AuthorCheckProvider;
} = {
  getRunActionSignal: () => null,
  getAuthorCheck: () => null,
};

/**
 * Statuses a run cannot leave (empty edge list in packages/runner's
 * RUN_STATUS_TRANSITIONS). Only these may be retried (D#31 API-6b-1). Declared
 * here for the same reason as CANCELLABLE_RUN_STATUSES; a test reads the runner
 * file as text and fails on drift.
 */
export const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "timed_out", "killed_spend", "refused_spend", "cancelled"] as const;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const STATES = ["accepted", "claimed", "done", "refused", "failed"] as const;

export const acceptedSchema = z.object({ action_id: z.string().uuid(), state: z.enum(STATES) });
const runActionSchema = z.object({
  action_id: z.string().uuid(),
  kind: z.string(),
  target_id: z.string().uuid(),
  state: z.enum(STATES),
  outcome: z.record(z.string(), z.unknown()).nullable(),
  error_code: z.string().nullable(),
  created_at: z.string(),
  finished_at: z.string().nullable(),
});
export const idParamsSchema = z.object({ id: z.string() });

const ACCEPTED_TEXT =
  "Answers 202 `{ action_id, state }`, not a 200 with settled amounts: the final state arrives as the `run.status_changed` event and through `GET /api/v1/run-actions/{id}`. " +
  "A second cancel of the same live target returns the same `action_id`. A request carrying an `Idempotency-Key` that was already used replays its original `action_id` (with `Idempotent-Replayed: true`) and current `state`, even after the target has stopped. ";
const STOPPED_TEXT = "409 `not_cancellable`: nothing left to cancel. Clients should treat it as already stopped. ";

/**
 * Bug 136: the open start request of an item, when it is a stale one (an old row nothing took up, with no run of the item live). Read at answer time; nothing is written.
 * `null` for any other row, so a live start is answered exactly as before.
 */
async function staleStartCode(ctx: RouteContext, row: { kind: string; state: string; target_id: string; created_at: Date }): Promise<typeof START_STALE_CODE | null> {
  if (row.state !== "accepted" && row.state !== "claimed") return null;
  const { accountId, userId, tokenId } = ctx.principal;
  const live = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
    const { rows } = await client.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs WHERE work_item_id = $1 AND NOT (status = ANY($2::text[]))", [row.target_id, TERMINAL_RUN_STATUSES]);
    return Number(rows[0]!.n);
  });
  return isStaleStart({ kind: row.kind, state: row.state, createdAt: row.created_at }, live, new Date()) ? START_STALE_CODE : null;
}

export const notFound = () => new NotFoundError("not found");

/** Definer errors reach the caller as pg codes: 42501 forbidden, P0002 not found, 22023 a reused key (D#31 C32 s3). */
export function mapDbError(err: unknown): never {
  const code = (err as { code?: string } | null)?.code;
  if (code === "42501") throw new ForbiddenError("not permitted");
  if (code === "P0002") throw notFound();
  if (code === "22023") throw new IdempotencyKeyReusedError();
  throw err;
}

async function cancel(ctx: RouteContext, kind: Extract<RunActionKind, "cancel_run" | "cancel_work_item">, id: string) {
  // Route order (D#31 C32 s5): the gates ran in handler.ts; 2 id format, 3 signal, 4 target, 5 keyed replay, 6 cancellable, 7 request.
  if (!UUID_RE.test(id)) throw notFound();
  const signal = runActionDeps.getRunActionSignal();
  if (!signal) throw new RunActionsUnavailableError();
  const { accountId, userId, tokenId } = ctx.principal;
  const key = ctx.idempotencyKey || undefined;
  const actor = tokenId ? `token:${tokenId}` : `session:${userId}`;

  await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
    let status: string | undefined;
    if (kind === "cancel_run") {
      const { rows } = await client.query<{ status: string }>("SELECT status FROM agent_runs WHERE id = $1", [id]);
      if (!rows[0]) throw notFound();
      status = rows[0].status;
    } else {
      const { rows } = await client.query("SELECT 1 FROM work_items WHERE id = $1", [id]);
      if (!rows[0]) throw notFound();
    }
    if (key) {
      const { rows } = await client.query(
        "SELECT 1 FROM run_action_requests WHERE requested_by = $1 AND idempotency_key = $2",
        [actor, key],
      );
      if (rows[0]) return;
    }
    if (kind === "cancel_run") {
      if (!(CANCELLABLE_RUN_STATUSES as readonly string[]).includes(status!)) {
        throw new NotCancellableError(`run is ${status}`);
      }
    } else {
      const { rows } = await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM agent_runs WHERE work_item_id = $1 AND status = ANY($2::text[])",
        [id, CANCELLABLE_RUN_STATUSES],
      );
      if (Number(rows[0]!.n) === 0) throw new NotCancellableError("work item has no cancellable runs");
    }
  });

  const requestHash = createHash("sha256").update(`${kind}:${id.toLowerCase()}`).digest("hex");
  const result = await requestRunAction(
    { pool: ctx.pool, principal: ctx.principal },
    { kind, targetId: id, idempotencyKey: key, requestHash },
    { signal },
  ).catch(mapDbError);
  if (result.replayed) ctx.markReplayed?.();
  return { action_id: result.actionId, state: result.state as (typeof STATES)[number] };
}

/**
 * Retry a finished run. Same shape as `cancel`: read-only refusals first, each
 * writing nothing, then the one request. The worker that performs the retry is
 * a later step; until a signal is registered this answers 503.
 */
async function retry(ctx: RouteContext, id: string) {
  if (!UUID_RE.test(id)) throw notFound();
  const signal = runActionDeps.getRunActionSignal();
  if (!signal) throw new RunActionsUnavailableError();
  const { accountId, userId, tokenId } = ctx.principal;
  const key = ctx.idempotencyKey || undefined;
  const actor = `session:${userId}`;

  const gate = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
    const { rows } = await client.query<{ status: string; work_item_id: string | null }>(
      "SELECT status, work_item_id FROM agent_runs WHERE id = $1",
      [id],
    );
    const run = rows[0];
    if (!run) throw notFound();
    if (key) {
      const { rows: seen } = await client.query(
        "SELECT 1 FROM run_action_requests WHERE requested_by = $1 AND idempotency_key = $2",
        [actor, key],
      );
      // A keyed replay beats the author check (D#31 C32 s2): the action was accepted when the author was trusted.
      if (seen[0]) return { replayed: true as const, workItemId: null };
    }
    if (!(TERMINAL_RUN_STATUSES as readonly string[]).includes(run.status)) {
      throw new RunNotRetryableError(`run is ${run.status}`);
    }
    // A null link cannot prove the run never carried an outside author's text (the link is SET NULL when the item is deleted).
    if (!run.work_item_id) throw new RunNotRetryableError("run has no work item");
    // A review that gave its answer is not run again: the second answer would take the place of the first. One that could not run the tests has its own way on.
    const answer = await reviewRetryAnswer(client, id);
    if (answer === "retry_has_verdict") throw new RetryHasVerdictError();
    if (answer === "retry_environment") throw new RetryEnvironmentError();
    // A run that could never install its dependencies would end the same way on the same commit.
    const { rows: stuck } = await client.query<{ cause: string | null }>(`SELECT ${runDepsCauseSql("r.id", "r.account_id")} AS cause FROM agent_runs r WHERE r.id = $1`, [id]);
    const cause = stuck[0]?.cause;
    if (isDepsCause(cause)) throw new RunNotRetryableError(`${afterModelCause(cause) ? "a person looks at it first" : "it would end the same way"}: ${DEPS_CAUSE_WORDS[cause]}`);
    // RETRY-ONCE: a run that already has a live or started same-role child (a retry or a continuation) is retried on that child.
    if (await hasBlockingRetryChild(client, accountId, id)) throw new RunNotRetryableError("run already has a later run");
    const { rows: n } = await client.query<{ n: string }>(
      // The fix-round count the fix loop escalates on: reviewer verdicts plus a person's requests (a person round is a
      // review round for the safety bound, though the KPI view keeps it out of n_changes_requested).
      "SELECT (n_changes_requested + n_person_change_requests) AS n FROM v_kpi_work_items WHERE work_item_id = $1",
      [run.work_item_id],
    );
    if (Number(n[0]?.n ?? 0) >= maxFixRounds()) throw new EscalateError();
    return { replayed: false as const, workItemId: run.work_item_id };
  });

  // H07 (D#31 API-6b-3): the early, advisory author check. It writes nothing; the worker re-checks before it starts a run.
  // It runs after the transaction above has committed, so no connection is held across a GitHub call.
  if (!gate.replayed && gate.workItemId) {
    const check = runActionDeps.getAuthorCheck();
    const verdict = await checkRetryAuthor({
      pool: ctx.pool,
      accountId,
      userId,
      workItemId: gate.workItemId,
      lookup: check?.lookup ?? null,
      allowlist: check?.allowlist ?? [],
    });
    if (verdict === "untrusted") throw new UntrustedAuthorError();
    if (verdict === "unavailable") throw new AuthorCheckUnavailableError();
  }

  const requestHash = createHash("sha256").update(`retry_run:${id.toLowerCase()}`).digest("hex");
  const result = await requestRunAction(
    { pool: ctx.pool, principal: ctx.principal },
    { kind: "retry_run", targetId: id, idempotencyKey: key, requestHash },
    { signal },
  ).catch(mapDbError);
  if (result.replayed) ctx.markReplayed?.();
  return { action_id: result.actionId, state: result.state as (typeof STATES)[number] };
}


/**
 * D#483 P1: approve one work item into the pipeline. Session only, owner or admin. Same shape as `cancel` and
 * `retry`: read-only refusals first, each writing nothing, then the one request. The worker that performs it
 * re-checks all of it (the item can change between the request and the perform).
 *
 * Accepts only an INTERNAL item with a repo and an issue behind it, at a stage the driver can advance, that has not
 * been triaged by the pipeline yet and has no run live. An external item needs a person to move it.
 */
/** D#483 S5-b2d-2b: tests inject the follow-up flag here (the constant is true). */
export const approveFollowUpDeps: { startSupported: boolean } = { startSupported: FOLLOW_UP_CHILD_START_SUPPORTED };

const approveWorkItemBody = z.object({ spec_version: z.number().int().positive().optional() }).strict().optional();

/** An accepted approval, with the sentence a person needs when the press will start no reviewer again. */
const approvedSchema = acceptedSchema.extend({ notice: z.string().optional() });

async function approve(ctx: RouteContext, id: string, shown?: number) {
  if (!UUID_RE.test(id)) throw notFound();
  const signal = runActionDeps.getRunActionSignal();
  if (!signal) throw new RunActionsUnavailableError();
  const { accountId, userId, tokenId } = ctx.principal;
  const key = ctx.idempotencyKey || undefined;
  const actor = `session:${userId}`;
  // D#893: an approval writes the approval record and starts the pipeline; refused before the first write when the account's pipeline surface is off.
  await assertSurfaceOn(ctx.pool, accountId, "pipeline", "work_item_approve");

  // D#483 S5-b2d-2b: a follow-up child's launch is its Approve at `triaged`; it is made by the approver below, after this transaction.
  const launched: { launch: { parentId: string; key: string } | null } = { launch: null };
  let spent = false;
  await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
    // The facts are the worker's (`performDriven`): a follow-up child carries its key (`child`) and its own kind and Spec, and has no discussion.
    const { rows } = await client.query<{ stage: string; provenance: string; repo_id: string | null; gh_number: string | null; parent_gh_number: string | null; discussion_id: string | null; kind: string | null; has_spec: boolean; follow_up: boolean; child: boolean; parent_id: string | null; planned_pr_key: string | null; from_proposal: boolean; parent_by_discussion: boolean | null; parts_without_issue: boolean }>(
      `SELECT w.stage, w.provenance, w.repo_id, w.gh_number, (SELECT p.gh_number FROM work_items p WHERE p.account_id = w.account_id AND p.id = w.parent_id AND w.planned_pr_key IS NOT NULL) AS parent_gh_number, w.discussion_id, CASE WHEN w.planned_pr_key IS NULL THEN d.kind ELSE w.kind END AS kind, (w.follow_up_id IS NOT NULL) AS follow_up,
              (w.planned_pr_key IS NOT NULL) AS child, w.parent_id, w.planned_pr_key, ${fromProposalSql("w")} AS from_proposal, (SELECT ${numberedByDiscussionSql("p")} FROM work_items p WHERE p.account_id = w.account_id AND p.id = w.parent_id AND w.planned_pr_key IS NOT NULL) AS parent_by_discussion,
              (w.gh_number IS NULL AND w.planned_pr_key IS NULL AND w.discussion_id IS NULL AND ${splitPlanSql("w")}) AS parts_without_issue,
              EXISTS (SELECT 1 FROM spec_versions s WHERE s.account_id = w.account_id AND s.erased_at IS NULL AND ${specOfItemSql("s", "w")}) AS has_spec
         FROM work_items w LEFT JOIN discussions d ON d.id = w.discussion_id
        WHERE w.id = $1`,
      [id],
    );
    const item = rows[0];
    if (!item) throw notFound();
    if (key) {
      const { rows: seen } = await client.query("SELECT 1 FROM run_action_requests WHERE requested_by = $1 AND idempotency_key = $2", [actor, key]);
      // A keyed replay beats the refusals below: the action was accepted when the item was approvable.
      if (seen[0]) return;
    }
    // Fail closed, as the intake gate does: only the exact literal "internal" is internal.
    if (item.provenance !== "internal") throw new ExternalRequiresHumanError();
    if (item.repo_id === null) throw new NoRepoError();
    // A planned PR child has no number of its own (it builds on its parent's issue), so the parent's number answers for it. A follow-up child is also answered by the advance table, with its own sentence.
    // With no number, only an item the product's approval of a proposal made goes on: the build identity's own rule.
    if (item.child ? item.parent_gh_number === null && item.parent_by_discussion !== true : item.gh_number === null && !item.from_proposal) throw new NotApprovableError(item.child ? PARENT_UNNUMBERED_SENTENCE : "work item has no GitHub issue");
    // Refused here, before the approval writes its row and the parts with it.
    if (item.parts_without_issue) throw new NotApprovableError(PARTS_UNNUMBERED_SENTENCE);
    // A project that can never be installed: another review would end the same way, so the press is refused with the sentence the card and row show.
    if (item.stage === "needs_human") {
      const stop = await readEscalation(client, id);
      const fixed = stop.headMoved ? null : fixedCauseSentence(stop.code, stop.reasons, { host: stop.installHost });
      if (fixed !== null) throw new NotApprovableError(fixed);
    }
    const verdict = advanceActionFor({ ...item, follow_up_start_supported: approveFollowUpDeps.startSupported, no_verdict_hold: item.stage === "needs_human" && (await readReviewHold(client, id)) });
    if (!verdict.ok) throw new NotApprovableError(verdict.message);
    const live = await client.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs WHERE work_item_id = $1 AND NOT (status = ANY($2::text[]))", [id, TERMINAL_RUN_STATUSES]);
    if (Number(live.rows[0]!.n) > 0) throw new AlreadyRunningError();
    spent = await environmentRestartSpent(client, id);
    // A child (planned PR or follow-up) is held to its parent's approval, not one of its own (the receipts and the launch rule read the parent's), so no approval row is written for it.
    // At `triaged` its Approve is the launch, made below by the same approver a click on the sub-item uses; at any later stage it is the ordinary advance request.
    if (item.child) {
      // A piece that was launched and has a run behind it is not launched again (the launch would answer "already started" and file nothing): its Approve is the ordinary request.
      if (item.stage === "triaged" && (await client.query("SELECT 1 FROM agent_runs WHERE work_item_id = $1 AND status <> 'cancelled' LIMIT 1", [id])).rows.length === 0) launched.launch = { parentId: item.parent_id!, key: item.planned_pr_key! };
      return;
    }
    // D#483 S5-b2a: the person's click is a record (migration 0906). Written after every refusal above and before the request, so an item whose
    // run starts always has the row; a repeat of an unchanged approval writes nothing.
    const { rows: recorded } = await client.query<{ o_replayed: boolean; o_spec_version_id: string | null }>("SELECT o_replayed, o_spec_version_id FROM work_item_approval_record($1::uuid, 'work_item_approve')", [id]);
    // A press is an approval of what the person was shown. Checked on the version the row names, so a Spec published while the press was on its way is caught too;
    // the throw takes the row back with the rest of this transaction.
    if (shown !== undefined) {
      const named = await client.query<{ version: number }>("SELECT version FROM spec_versions WHERE id = $1", [recorded[0]?.o_spec_version_id ?? null]);
      if (named.rows[0]?.version !== shown) throw new SpecChangedError();
      // Which version the person was shown, kept beside the approval: without it the press starts the work but does not count as having seen this text.
      await recordDriverEvent(client, accountId, { workItemId: id, kind: "platform_check", code: SPEC_NAMED_CODE, dedupeKey: specNamedKey(shown), reasons: [`spec_v${shown}`] });
    }
    // A split parent with no spend limit gets one in this same transaction, or its children stay held. A repeat of the click writes nothing. Loaded here, not at
    // the top: the envelope routes import this file's UNAVAILABLE_TEXT.
    if (recorded[0]?.o_replayed === false) {
      const { attachSplitParentEnvelope } = await import("./split-parent-envelope.js");
      await attachSplitParentEnvelope(client, { accountId, workItemId: id });
    }
  });
  const launch = launched.launch;
  if (launch !== null) {
    // The same approval a person's click on the sub-item makes (`approveSubItem` on the parent with the child's key): the launch checks, the receipt in the person's name, the
    // child's envelope and its advance request. Loaded here: subItemApprovals.ts imports this file.
    const { subItemApprovalDeps, MESSAGES } = await import("./subItemApprovals.js");
    const approver = await subItemApprovalDeps.getApprover();
    if (approver === null) throw new ApiError(503, "sub_item_approval_unavailable", "approvals are not available yet");
    try {
      const done = await approver({ principal: { accountId, userId }, workItemId: launch.parentId, key: launch.key, pressed: true, ...(key ? { idempotencyKey: key } : {}) });
      if (done.advanceActionId === null) throw new AlreadyRunningError();
      const { announceNewRunAction } = await import("@fx/core/src/runActions/index.js");
      await announceNewRunAction({ signal }, { actionId: done.advanceActionId, accountId, kind: "advance_work_item" });
      return { action_id: done.advanceActionId, state: "accepted" as (typeof STATES)[number] };
    } catch (err) {
      if (err instanceof SubItemApprovalError) throw new ApiError(err.status, err.code, MESSAGES[err.code] ?? "this approval is not available");
      throw err;
    }
  }
  // D#483 S5-b2c-2: the approval may have made planned PR children (a hint: the auto-start sweep reads the rows).
  void markWorkPending("proposal-verify-sweep");

  const requestHash = pressedHash(createHash("sha256").update(`advance_work_item:${id.toLowerCase()}`).digest("hex"));
  const result = await requestRunAction(
    { pool: ctx.pool, principal: ctx.principal },
    { kind: "advance_work_item", targetId: id, idempotencyKey: key, requestHash },
    { signal },
  ).catch(mapDbError);
  if (result.replayed) ctx.markReplayed?.();
  // Bug 136: a press that was answered with an old open request nothing took up. Ask the worker to perform it again (it settles it: a round, or a closed refusal),
  // and answer it as stopped now, never as started.
  if (result.replayed && (result.state === "accepted" || result.state === "claimed")) {
    const open = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => (await client.query<{ kind: string; state: string; target_id: string; created_at: Date }>("SELECT kind, state, target_id, created_at FROM run_action_requests WHERE id = $1", [result.actionId])).rows[0]);
    if (open && (await staleStartCode(ctx, open)) !== null) {
      const { announceNewRunAction } = await import("@fx/core/src/runActions/index.js");
      await announceNewRunAction({ signal }, { actionId: result.actionId, accountId, kind: "advance_work_item" });
      return { action_id: result.actionId, state: "failed" as (typeof STATES)[number] };
    }
  }
  // A split parent's approval starts its planned PRs that can start now, in this person's name (the parent never builds). Best-effort: the approval has
  // committed and stands whatever this does, so every step of it (the imports, the approver, the launches) is inside this one try. Loaded here:
  // subItemApprovals.ts imports this file. The approver is asked for only once a ready planned PR is found.
  try {
    const { startSplitParentChildren } = await import("./split-parent-children.js");
    await startSplitParentChildren(ctx, id, { getApprover: async () => (await import("./subItemApprovals.js")).subItemApprovalDeps.getApprover(), signal });
  } catch (err) {
    reportError(err, { stage: "approve.split_children" });
    console.log(JSON.stringify({ event: "approve.children_failed", work_item_id: id, code: "split_children_failed" }));
  }
  return { action_id: result.actionId, state: result.state as (typeof STATES)[number], ...(spent ? { notice: STOP_WORDS.reviewer_environment } : {}) };
}

const cancelCommon = {
  method: "POST",
  principals: ["session", "token"],
  minRole: "member",
  scope: "runs:cancel",
  idempotency: "optional",
  rateClass: "write",
  paramsSchema: idParamsSchema,
  responseSchema: acceptedSchema,
  successStatus: 202,
} as const satisfies Partial<RouteEntry>;

export const UNAVAILABLE_TEXT = "Error `run_actions_unavailable`: no worker is registered to process run actions yet.";

export const runActionRoutes: RouteEntry[] = [
  {
    ...cancelCommon,
    principals: ["session", "token"],
    path: "/api/v1/runs/{id}/cancel",
    operationId: "cancelRun",
    summary: "Ask for a run to be cancelled",
    description: ACCEPTED_TEXT + STOPPED_TEXT + "A run that is not pending, running or paused is refused.",
    extraResponses: { "409": "Error `not_cancellable`: the run is already stopped.", "503": UNAVAILABLE_TEXT },
    handler: (ctx, input) => cancel(ctx, "cancel_run", input.params.id!),
  },
  {
    ...cancelCommon,
    principals: ["session", "token"],
    path: "/api/v1/work-items/{id}/cancel",
    operationId: "cancelWorkItem",
    summary: "Ask for a work item's runs to be cancelled",
    description: ACCEPTED_TEXT + STOPPED_TEXT + "A work item with no pending, running or paused run is refused. The halt also marks the item: nothing starts a run of it until an owner or admin approves it again (Approve, Build again, Back to discussion, Treat as a feature).",
    extraResponses: { "409": "Error `not_cancellable`: the work item has no cancellable run.", "503": UNAVAILABLE_TEXT },
    handler: (ctx, input) => cancel(ctx, "cancel_work_item", input.params.id!),
  },
  {
    method: "POST",
    path: "/api/v1/runs/{id}/retry",
    operationId: "retryRun",
    sessionLimit: SESSION_LIMITS.runRetry,
    summary: "Ask for a finished run to be retried",
    description:
      "Session only; a token is refused. `Idempotency-Key` is required. Answers 202 `{ action_id, state }`: the new run arrives as events and the outcome through `GET /api/v1/run-actions/{id}`. " +
      "The same key, run and user replays the original `action_id` (with `Idempotent-Replayed: true`); the same key from another member is 422. " +
      "409 `run_not_retryable`: the run is still live, or it has already been retried or continued (a run is retried at most once; Retry goes on the newest run). 409 `retry_has_verdict`: the run is a review that already gave an answer. 409 `retry_environment`: the reviewer could not run the tests; starting the item's review again starts it. 409 `escalate`: the work item has used its fix rounds.",
    principals: ["session"],
    minRole: "member",
    idempotency: "required",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    responseSchema: acceptedSchema,
    successStatus: 202,
    extraResponses: {
      "403": "Error `session_required`, `insufficient_role` or `untrusted_author`: the work item came from an outside author who no longer holds write access on the repository. There is no override.",
      "409": "Error `run_not_retryable` (the run is not finished, or already has a later run: retry the newest run), `retry_has_verdict` or `retry_environment` (a review that already answered, or could not run the tests) or `escalate` (fix rounds used up).",
      "503": UNAVAILABLE_TEXT + " Or `author_check_unavailable`: the author's access could not be checked right now, so nothing was started.",
    },
    handler: (ctx, input) => retry(ctx, input.params.id!),
  },
  {
    method: "POST",
    path: "/api/v1/work-items/{id}/approve",
    operationId: "approveWorkItem",
    summary: "Approve a work item into the pipeline",
    description:
      "Session only, owner or admin; a token is refused. The body is optional: `spec_version` names the Spec version the person was shown, and a press for a version that is no longer the newest is refused 409 `spec_changed` with nothing written. A press without it starts the work all the same, but it does not count as an approval of that exact text, so a pull request that changes a protected file waits for a person to merge it. `Idempotency-Key` is optional. Answers 202 `{ action_id, state }`, with a `notice` sentence when the review stopped because a reviewer could not run the tests and this press cannot start it again (it reported findings, or has used its runs): the pipeline starts working on the work item (at `triaged`: it is triaged, then a critical or feature item is discussed by the panel and given a Spec, and a small, bug or doc item gets a short Spec from the project manager and is built; a small, bug or doc item that was triaged earlier and has no Spec gets the short Spec again; at `discussing`: the panel and the Spec run again (a Spec that already exists is superseded by the new version); at `spec_ready`: the executor builds it and opens a pull request; at `needs_human` with a published Spec (\"Build again\"): a fresh build from the same Spec, unless a pull request is still open for the issue's branch, which stops it with nothing started; at `needs_human` because a reviewer kept ending without a verdict (\"Approve\", the pull request is still open): the reviewers check the pull request's latest commit again, with a fresh set of tries for the reviewer that gave up (an Approve is a person's choice to try again), and an item with no open pull request is built again instead; at `in_progress` with nothing running: the pipeline checks whether the build opened a pull request (found: the reviewers run on it; none: the item goes to `needs_human`); at `pr_opened`, `changes_requested` or `review_passed`: the reviewers check the pull request's latest commit, the executor fixes what they ask for, and the merge is checked), and the outcome of the request arrives through `GET /api/v1/run-actions/{id}`. " +
      "Only an internal work item that has a repository and either a GitHub issue behind it or an approved proposal that made it (without an issue, not one whose Spec plans several pull requests), has no live run (pending, running or paused) and either sits at `triaged` and has not been triaged by the pipeline yet (or was, is small, bug or doc and has no Spec), or sits at `discussing` with a panel kind (critical or feature), or sits at `needs_human` with a published Spec of a kind that is built, or sits at `spec_ready` with a published Spec of a kind that is built (not a question or a project), or sits at `in_progress` (with a published Spec), or sits at one of the three pull-request stages with a published Spec, can be approved. A second approval of the same work item while the first is still being processed returns the same `action_id`, and so does a repeat of a keyed request (with `Idempotent-Replayed: true`).",
    principals: ["session"],
    minRole: "admin",
    idempotency: "optional",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    bodySchema: approveWorkItemBody,
    responseSchema: approvedSchema,
    successStatus: 202,
    extraResponses: {
      "403": "Error `session_required`, `insufficient_role` or `external_requires_human`: the work item came from an outside author, and only a person moving it starts it. There is no override.",
      "409": "Error `not_approvable` (not at a stage the pipeline advances from, already triaged, a Spec that is not built, no published Spec, or no GitHub issue behind it), `no_repo` (no repository), `already_running` (agents are already working on it) or `spec_changed` (the named Spec version is not the newest).",
      "503": UNAVAILABLE_TEXT,
    },
    handler: (ctx, input) => approve(ctx, input.params.id!, (input.body as z.infer<typeof approveWorkItemBody>)?.spec_version),
  },
  {
    method: "GET",
    path: "/api/v1/run-actions/{id}",
    operationId: "getRunAction",
    summary: "The state of a run action",
    description: "The fallback to the `run.status_changed` event for the final state. A finished action is kept for 90 days.",
    principals: ["session", "token"],
    minRole: "member",
    scope: "read",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: idParamsSchema,
    responseSchema: runActionSchema,
    async handler(ctx, input) {
      const id = input.params.id!;
      if (!UUID_RE.test(id)) throw notFound();
      const { accountId, userId, tokenId } = ctx.principal;
      const row = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
        const { rows } = await client.query<{
          id: string;
          kind: string;
          target_id: string;
          state: (typeof STATES)[number];
          outcome: Record<string, unknown> | null;
          error_code: string | null;
          created_at: Date;
          finished_at: Date | null;
        }>(
          "SELECT id, kind, target_id, state, outcome, error_code, created_at, finished_at FROM run_action_requests WHERE id = $1",
          [id],
        );
        return rows[0];
      });
      if (!row) throw notFound();
      // Bug 136: an old start nothing took up reads as failed, with a closed code, whatever the row still says.
      const stale = await staleStartCode(ctx, row);
      return {
        action_id: row.id,
        kind: row.kind,
        target_id: row.target_id,
        state: stale === null ? row.state : "failed",
        outcome: row.outcome,
        error_code: stale ?? row.error_code,
        created_at: row.created_at.toISOString(),
        finished_at: row.finished_at?.toISOString() ?? null,
      };
    },
  },
];

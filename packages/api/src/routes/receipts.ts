import type { PoolClient } from "pg";
import { z } from "zod";
import { ReversalRequestError, type ReversalOutcome, type ReversalPrincipal } from "@fx/core/src/decisions/index.js";
import { readItemReceipts } from "@fx/core/src/work-items/itemReceipts.js";
import { FORMER_MEMBER } from "@fx/core/src/corrections/history.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { markReceiptReviewed } from "@fx/db/src/receiptReviews.js";
import { COMPENSATION_COPY, compensationSentence, createLedgerPort, loadReversalPricePort, type ReversalPrice } from "@fx/receipts";
import { ApiError } from "../errors.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import type { RouteEntry } from "../registry.js";
import { assertBoundRepo } from "../boundRepo.js";
import { UUID_RE, idParamsSchema, notFound } from "./run-actions.js";
import { boundedPrState, type PrStateReader, type RevertPrState } from "./reversalPrState.js";

/** What a reversal needs from the worker: it writes receipts and compensation rows through definers only the receipt login may call, a pool this package never holds. */
export interface ReversalService {
  request(input: { principal: ReversalPrincipal; receiptId: string; confirmEstimateUsd?: number }): Promise<ReversalOutcome>;
  confirm(input: { principal: ReversalPrincipal; reversalId: string; confirmEstimateUsd: number }): Promise<ReversalOutcome>;
  /** D#7 DP7-2g: retry a failed compensation on its own row. */
  retry(input: { principal: ReversalPrincipal; reversalId: string }): Promise<ReversalOutcome>;
}
/** The seam apps/web's catch-all installs, like `decisionAskDeps`. Until a worker can be built the two writes are a 503. */
export const receiptReversalDeps: { getService: () => Promise<ReversalService | null>; getPrStateReader: () => PrStateReader | null } = { getService: async () => null, getPrStateReader: () => null };

/**
 * D#7 DP7-2e: the person's entry to a reversal. Session only, never a token. Reading is any member; reversing and confirming are owner or admin (a re-run
 * files Build again in the person's name, which only they may press).
 *
 *  - `GET /work-items/{id}/receipts` lists the item's receipts through the one query the card uses (`readItemReceipts`), and adds only what a reversal needs:
 *    the free deadline, the live price, and where the reversal stands. Everything is derived on every read; nothing is stamped.
 *  - `POST /receipts/{id}/reverse` plans from where the build stands now. A priced re-run answers `awaiting_confirm` with the live estimate and spends nothing
 *    until the person confirms, here through `confirmEstimateUsd` or on the confirm route. A figure below the live estimate is 409 `estimate_changed`
 *    with the new figure. The third reversal on an item raises the question instead (`needs_ask`).
 *  - `POST /reversals/{id}/confirm` confirms a priced reversal.
 *  - `POST /reversals/{id}/retry` (DP7-2g) puts a failed compensation back to waiting, on the same row. No new reversal, so the count does not move.
 *    `pr_state` on a revert row is read from GitHub on each list (one bounded read per such row) and never stored; a read that fails is `unknown`.
 *
 * Undo: a reversal is a receipt and is never edited or undone; the person asks for the work again. Cancelling a priced reversal is simply not confirming it.
 */

const reverseBody = z.object({ confirmEstimateUsd: z.number().finite().min(0).max(1_000_000).optional() }).strict().default({});
const confirmBody = z.object({ confirmEstimateUsd: z.number().finite().min(0).max(1_000_000) }).strict();

const reversalSchema = z.object({
  /** The compensation row; the id the confirm route takes. */
  id: z.string(),
  state: z.enum(["pending", "awaiting_confirm", "running", "done", "failed"]),
  kind: z.string(),
  reason_code: z.string().nullable(),
  estimate_usd: z.number().nullable(),
  pr_number: z.number().nullable(),
  /** Where the revert pull request stands on GitHub now, read at list time and never stored. Null unless the row is a revert with a pull request; `unknown` when GitHub could not be asked. */
  pr_state: z.enum(["open", "merged", "closed_unmerged", "unknown"]).nullable(),
  /** True when a person may press Try again: a failed re-run or revert the worker will not retry by itself. */
  can_retry: z.boolean(),
  /** Fixed words for the state; never GitHub text. */
  text: z.string(),
});
const receiptSchema = z.object({
  id: z.string(),
  /** The owner-approved name of the decision. */
  label: z.string(),
  class: z.number(),
  at: z.string(),
  /** The label and the time to the second, so two receipts of one type are told apart. */
  name: z.string(),
  by: z.enum(["policy", "person"]),
  chosen: z.string(),
  rejected: z.string(),
  /** The receipt this one reverses; null for a receipt that is not a reversal. */
  reverses_receipt_id: z.string().nullable(),
  /** For a reversal, the original's name and time, or `removed item` when it is gone. Empty for any other receipt. */
  reverses_text: z.string(),
  free_until: z.string().nullable(),
  /** The free deadline in words. */
  deadline_text: z.string(),
  price_kind: z.enum(["free_until", "estimate", "unavailable", "not_yet_priced"]),
  price_usd: z.number().nullable(),
  /** The live price in words. */
  price_text: z.string(),
  can_reverse: z.boolean(),
  reversal: reversalSchema.nullable(),
  /** D#7 part 1 of 2: when a person marked this receipt reviewed, or null. */
  reviewed_at: z.string().nullable(),
  /** The reviewer's name, or fixed words ("a former member") once they are no longer visible. Null exactly when `reviewed_at` is null, or when the principal is a delegation token -- the assistant is not shown reviewer names. */
  reviewed_by_name: z.string().nullable(),
  /** True only when a review press on this receipt would be accepted right now: class 2, not yet reviewed, not itself a reversal, and nothing reverses it. Ignores the free-reversal deadline -- the record is still worth having after it. */
  can_review: z.boolean(),
});
const listResponseSchema = z.object({ receipts: z.array(receiptSchema), total: z.number() });
const reviewedSchema = z.object({ reviewed_at: z.string(), reviewed_by_name: z.string() });
const outcomeSchema = z.object({
  status: z.enum(["done", "started", "awaiting_confirm", "refused", "failed", "needs_ask"]),
  reversal_id: z.string().nullable(),
  receipt_id: z.string(),
  kind: z.string().nullable(),
  reason_code: z.string().nullable(),
  estimate_usd: z.number().nullable(),
  ask_id: z.string().nullable(),
  /** The outcome in fixed words. */
  message: z.string(),
});

/** `2026-10-31 14:05:09 UTC`. Seconds, not minutes: two receipts of one type must be told apart by time. */
const stamp = (d: Date): string => `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
const money = (usd: number): string => `$${usd.toFixed(2)}`;
export const REMOVED_ITEM = "removed item";

/** A paired repository, where a fresh build could not be published (or the change is already public): refused before anything is closed, built or charged. */
export const PAIRED_REVERSAL_UNAVAILABLE =
  "this item was built to publish to a public repository and this reversal cannot be carried through there, so nothing was closed, built or charged; to change the work, use Request changes on the item where it is offered or make the change on GitHub, and if it is already merged, ask for the undo in a new item";
/** Also the answer to "Allow another reversal" (decisionAsks.ts). Nothing is started when this is said. */
export const NO_OWN_PULL_REQUEST = "we could not confirm this item's own pull request and the commit it was built at, so nothing was changed";

/** The refusal for a change that never reached review: why, and what the person can do. */
export const PULL_REQUEST_NOT_REVIEWED =
  "this change never reached review, so we have no record of what is on its pull request and have left it open; let the review run and try again, or close the pull request on GitHub yourself";

/** The repository keeps its code local, so its pull request cannot be checked before a close. */
export const LOCAL_ONLY_REVERSAL_UNAVAILABLE = "this repository keeps its code local, so we cannot check on the code host whether its pull request may be closed, and nothing was closed, built or charged; close the pull request yourself if you do not want the change, or use Request changes on the item where it is offered";

const REVERSAL_TEXT = {
  pending: "Waiting to start.",
  running: "In progress.",
  awaiting_confirm: "Waiting for you to confirm the estimate. Nothing has been spent.",
} as const;

function priceText(p: ReversalPrice): string {
  if (p.kind === "free_until") return `Free until ${stamp(p.until)}.`;
  if (p.kind === "estimate") return `About ${money(p.usd)} of your model spend so far on this item.`;
  if (p.kind === "unavailable") return "This decision cannot be reversed.";
  return "No price yet.";
}

function outcomeMessage(o: ReversalOutcome): string {
  switch (o.status) {
    case "needs_ask":
      return "This work has already been reversed twice. A question is waiting for you in Needs you; nothing has been reversed.";
    case "awaiting_confirm":
      return `A fresh build would use about ${money(o.estimateUsd ?? 0)} of your model spend. Nothing is spent until you confirm.`;
    case "started":
      return o.kind === "revert_pr" ? "Reversal recorded. We will open a revert for you to review." : "Reversal recorded. It will start shortly.";
    case "done":
      if (o.kind === "rerun") return compensationSentence({ kind: "rerun", state: "done", reasonCode: null, prNumber: o.pullRequestNumber });
      return o.kind === "none_before_build" || o.kind === "revert_pr" ? COMPENSATION_COPY[o.kind] : "Reversal recorded.";
    default:
      return compensationSentence({ kind: o.kind ?? "refused", state: "failed", reasonCode: o.reasonCode as never, prNumber: o.pullRequestNumber });
  }
}

const toDto = (o: ReversalOutcome) => ({
  status: o.status, reversal_id: o.reversalId, receipt_id: o.receiptId, kind: o.kind, reason_code: o.reasonCode, estimate_usd: o.estimateUsd, ask_id: o.askId, message: outcomeMessage(o),
});

const RETRY_FORBIDDEN = "only an owner or admin can retry a reversal";
const RETRY_MESSAGES: Record<string, string> = { not_retryable: "this reversal cannot be retried", not_found: "not found", session_required: "this route accepts a session principal only" };
const MESSAGES: Record<string, string> = {
  session_required: "this route accepts a session principal only",
  forbidden: "only an owner or admin can reverse a decision",
  not_found: "not found",
  not_reversible: "this receipt cannot be reversed",
  no_own_pull_request: NO_OWN_PULL_REQUEST,
  paired_reversal_unavailable: PAIRED_REVERSAL_UNAVAILABLE,
  pull_request_not_reviewed: PULL_REQUEST_NOT_REVIEWED, local_only_reversal_unavailable: LOCAL_ONLY_REVERSAL_UNAVAILABLE,
};
function mapError(error: unknown, messages: Record<string, string> = MESSAGES): unknown {
  if (!(error instanceof ReversalRequestError)) return error;
  if (messages === RETRY_MESSAGES && error.code === "forbidden") return new ApiError(error.status, error.code, RETRY_FORBIDDEN);
  if (error.code === "estimate_changed") {
    const now = error.estimateUsd ?? 0;
    return new ApiError(409, "estimate_changed", `the estimate is now ${money(now)}; confirm again to go ahead`, undefined, { current_estimate_usd: now });
  }
  return new ApiError(error.status, error.code, messages[error.code] ?? "this reversal cannot be made");
}

/** D#7 part 1 of 2: `receipt_review_mark`'s refusals reach here as pg codes; no database message, SQLSTATE or receipt column reaches the response body. */
function mapReviewError(error: unknown): unknown {
  const code = (error as { code?: string } | null)?.code;
  if (code === "P0002") return notFound();
  if (code === "22023") return new ApiError(409, "not_reviewable", "this receipt cannot be reviewed");
  if (code === "42501") return new ApiError(403, "forbidden", "only an active member can mark a receipt reviewed");
  return error;
}

/** A visible reviewer's name: the first of name and GitHub login that is not blank, else fixed words. Never empty or whitespace. */
const shownName = (name: string | null, login: string | null): string => name?.trim() || login?.trim() || "A team member";

/** The reviewer's name, built the same way `reviewed_by_name` is on the list route: fixed words once the `users` row is no longer visible (deleted, or no longer a member). */
async function reviewerNameFor(client: PoolClient, reviewedBy: string | null): Promise<string> {
  if (reviewedBy === null) return FORMER_MEMBER;
  const { rows } = await client.query<{ name: string | null; github_login: string | null }>("SELECT name, github_login FROM users WHERE id = $1::uuid", [reviewedBy]);
  return rows[0] === undefined ? FORMER_MEMBER : shownName(rows[0].name, rows[0].github_login);
}
async function service(): Promise<ReversalService> {
  const svc = await receiptReversalDeps.getService();
  if (svc === null) throw new ApiError(503, "reversal_unavailable", "reversals are not available right now");
  return svc;
}

interface ExtraRow {
  id: string;
  decision_type: string;
  created_at: Date;
  reversal_free_until: Date | null;
  reverses_receipt_id: string | null;
  orig_type: string | null;
  orig_at: Date | null;
  comp_id: string | null;
  comp_kind: string | null;
  comp_state: "pending" | "awaiting_confirm" | "running" | "done" | "failed" | null;
  comp_reason: string | null;
  comp_estimate: string | null;
  comp_pr: number | null;
  comp_attempts: number | null;
  /** D#7 part 1 of 2: from the two added LEFT JOINs (receipt_reviews, users). `reviewer_visible` is false both for a deleted reviewer and for one `member_visible` now hides (a former member) -- the two are indistinguishable here, same as history.ts's FORMER_MEMBER fallback. */
  review_at: Date | null;
  reviewer_visible: boolean;
  reviewer_name: string | null;
  reviewer_github_login: string | null;
  /** Whether any receipt of the account reverses this one, any chosen -- the same predicate countUnreviewedClass2 uses, read from the existing `rr` join so no new join is added for it. */
  has_reverser: boolean;
}

/** A failed re-run or revert the worker's own tick will not take (it takes `tooling_error` below the cap of three attempts): the person's to retry. Mirrors migration 0945. */
const TICK_ATTEMPT_CAP = 3;
export function isRetryable(r: { kind: string; state: string; reason: string | null; attempts: number }): boolean {
  return (r.kind === "rerun" || r.kind === "revert_pr") && r.state === "failed" && !(r.reason === "tooling_error" && r.attempts < TICK_ATTEMPT_CAP);
}

const retryOutcome = (o: ReversalOutcome) => ({ ...toDto(o), message: "Trying again. It will start shortly." });

export const receiptRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/work-items/{id}/receipts",
    operationId: "listWorkItemReceipts",
    summary: "The decision receipts of a work item, with each one's free deadline, live reversal price and reversal state",
    description:
      "A session of any member, or an assistant delegation token with `read` for an item of its own repo (404 for any other). Newest first, at most 50. Each receipt is named by its owner-approved label and its time to the second. `price_*` is the live price: free until the deadline, then the model spend so far on this item " +
      "(shown for transparency on your own key, never billed). A receipt that reverses another names it by `reverses_text`, or `removed item` when the original is gone. 404 for an unknown work item.",
    // Today session only. The assistant's delegation token may read it (bound to its repo); an ordinary token stays refused, as before.
    principals: ["session", "token"],
    tokens: ["delegation"],
    scope: "read",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    sessionLimit: SESSION_LIMITS.workItemReceiptsRead,
    paramsSchema: idParamsSchema,
    responseSchema: listResponseSchema,
    async handler(ctx, input) {
      const id = input.params.id!;
      if (!UUID_RE.test(id)) throw notFound();
      await assertBoundRepo(ctx, { workItemId: id });
      const { accountId, userId } = ctx.principal;
      const now = new Date();
      const prices = await loadReversalPricePort(createLedgerPort(ctx.pool), accountId, id, () => now);
      return withTenant(ctx.pool, accountId, userId, async (client) => {
        const item = (await client.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1::uuid AND account_id = $2::uuid", [id, accountId])).rows[0];
        if (item === undefined) throw notFound();
        const list = await readItemReceipts(client, id);
        if (list === null) return { receipts: [], total: 0 };
        const isDelegation = ctx.principal.delegation != null;
        const extra = new Map((await client.query<ExtraRow>(
          `SELECT o.id, o.decision_type, o.created_at, o.reversal_free_until, o.reverses_receipt_id, orig.decision_type AS orig_type, orig.created_at AS orig_at,
                  c.id AS comp_id, c.kind AS comp_kind, c.state AS comp_state, c.reason_code AS comp_reason, c.estimate_usd AS comp_estimate, c.pr_number AS comp_pr, c.attempts AS comp_attempts,
                  rev.reviewed_at AS review_at, (u.id IS NOT NULL) AS reviewer_visible, u.name AS reviewer_name, u.github_login AS reviewer_github_login,
                  (rr.id IS NOT NULL) AS has_reverser
             FROM decision_receipts o
             LEFT JOIN decision_receipts orig ON orig.id = o.reverses_receipt_id
             LEFT JOIN decision_receipts rr ON rr.reverses_receipt_id = o.id
             LEFT JOIN reversal_compensations c ON c.reversal_receipt_id = rr.id
             LEFT JOIN receipt_reviews rev ON rev.receipt_id = o.id AND rev.account_id = o.account_id
             LEFT JOIN users u ON u.id = rev.reviewed_by
            WHERE o.id = ANY($1::uuid[]) AND o.account_id = $2::uuid`, [list.receipts.map((r) => r.id), accountId])).rows.map((r) => [r.id, r]));
        const labels = new Map(list.receipts.map((r) => [r.id, r.label]));
        // One bounded GitHub read per revert row, all in parallel, after the database work is done. A reader that is not installed or a read that fails reads `unknown`.
        const reader = receiptReversalDeps.getPrStateReader();
        const prStates = new Map<string, RevertPrState>();
        await Promise.all([...extra.values()].map(async (x) => {
          if (x.comp_id == null || x.comp_kind !== "revert_pr" || x.comp_pr == null) return;
          prStates.set(x.comp_id, reader === null ? "unknown" : await boundedPrState(() => reader.stateOf({ accountId, repoId: item.repo_id, prNumber: x.comp_pr! })));
        }));
        return {
          total: list.total,
          receipts: list.receipts.map((r) => {
            const x = extra.get(r.id);
            const at = new Date(r.at);
            const isReversal = x?.reverses_receipt_id != null;
            const price: ReversalPrice = isReversal || x === undefined
              ? { kind: "unavailable" }
              : prices.priceFor({ decisionType: x.decision_type, createdAt: x.created_at, reversalFreeUntil: x.reversal_free_until });
            const origLabel = x?.reverses_receipt_id == null ? null : (labels.get(x.reverses_receipt_id) ?? null);
            const prState = x?.comp_id == null ? null : (prStates.get(x.comp_id) ?? null);
            const reversal = x?.comp_id == null || x.comp_state == null || x.comp_kind == null ? null : {
              id: x.comp_id, state: x.comp_state, kind: x.comp_kind, reason_code: x.comp_reason, estimate_usd: x.comp_estimate === null ? null : Number(x.comp_estimate), pr_number: x.comp_pr,
              pr_state: prState,
              can_retry: isRetryable({ kind: x.comp_kind, state: x.comp_state, reason: x.comp_reason, attempts: x.comp_attempts ?? 0 }),
              // The row stays `done`; only the words follow where the revert stands now.
              text: x.comp_state === "done" && x.comp_kind === "revert_pr" && prState === "closed_unmerged"
                ? COMPENSATION_COPY.revert_pr_closed_unmerged
                : x.comp_state === "done" || x.comp_state === "failed" ? compensationSentence({ kind: x.comp_kind as never, state: x.comp_state, reasonCode: x.comp_reason as never, prNumber: x.comp_pr }) : REVERSAL_TEXT[x.comp_state],
            };
            return {
              id: r.id,
              label: r.label,
              class: r.class,
              at: r.at,
              name: `${r.label}, ${stamp(at)}`,
              by: r.by,
              chosen: r.chosen,
              rejected: r.rejected,
              reverses_receipt_id: x?.reverses_receipt_id ?? null,
              reverses_text: x?.reverses_receipt_id == null ? "" : x.orig_at == null ? REMOVED_ITEM : `${origLabel ?? REMOVED_ITEM}, ${stamp(new Date(x.orig_at))}`,
              free_until: x?.reversal_free_until == null ? null : new Date(x.reversal_free_until).toISOString(),
              deadline_text: x?.reversal_free_until == null ? "No free window." : `Free to reverse until ${stamp(new Date(x.reversal_free_until))}.`,
              price_kind: price.kind,
              price_usd: price.kind === "estimate" ? price.usd : null,
              price_text: priceText(price),
              can_reverse: price.kind !== "unavailable" && reversal === null,
              reversal,
              reviewed_at: x?.review_at == null ? null : new Date(x.review_at).toISOString(),
              reviewed_by_name: x?.review_at == null || isDelegation ? null : x.reviewer_visible ? shownName(x.reviewer_name, x.reviewer_github_login) : FORMER_MEMBER,
              can_review: r.class === 2 && x?.review_at == null && !isReversal && !(x?.has_reverser ?? false),
            };
          }),
        };
      });
    },
  },
  {
    method: "POST",
    path: "/api/v1/receipts/{id}/reviewed",
    operationId: "markReceiptReviewed",
    summary: "Mark a class 2 receipt reviewed: records that a person looked, once, for good",
    description:
      "Session only, any active member (unlike a reversal, reviewing has no owner-or-admin gate); a token, delegation included, is 403 `session_required`. No body. Records the press once, through a SECURITY DEFINER function: a second " +
      "press -- by the same member or a different one -- changes nothing and answers the first press's `reviewed_at` and `reviewed_by_name`. `reviewed_by_name` is the reviewer's name, or fixed words (\"a former member\") once they are no " +
      "longer visible (deleted, or no longer a member); never null, empty or whitespace on a 200. There is no way to unmark a review. 409 `not_reviewable` for a receipt whose class is not 2 (an answered ask or an automated decision); " +
      "404 for an unknown receipt, a receipt of another account, or an id that is not a UUID.",
    principals: ["session"],
    minRole: "member",
    idempotency: "optional",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    responseSchema: reviewedSchema,
    extraResponses: {
      "403": "Error `session_required`.",
      "409": "Error `not_reviewable`: this receipt's class is not 2.",
    },
    async handler(ctx, input) {
      const id = input.params.id!;
      if (!UUID_RE.test(id)) throw notFound();
      const { accountId, userId } = ctx.principal;
      return withTenant(ctx.pool, accountId, userId, async (client) => {
        try {
          const { reviewedAt, reviewedBy } = await markReceiptReviewed(client, id);
          return { reviewed_at: reviewedAt, reviewed_by_name: await reviewerNameFor(client, reviewedBy) };
        } catch (error) {
          throw mapReviewError(error);
        }
      });
    },
  },
  {
    method: "POST",
    path: "/api/v1/receipts/{id}/reverse",
    operationId: "reverseReceipt",
    summary: "Reverse a decision: the plan, the estimate to confirm, or a fixed refusal",
    description:
      "Session only, owner or admin; a token is 403 `session_required`. Body `{ confirmEstimateUsd? }`. Records the reversal receipt and plans from where the build stands now: free before the build or inside the free window, " +
      "a new build after it (priced: the answer is `awaiting_confirm` with `estimate_usd`, and nothing is spent until the estimate is confirmed), or a revert pull request after merge. A repeat answers the first reversal. " +
      "The third reversal on one work item raises a question instead (`needs_ask`, with `ask_id`). 404 for an unknown receipt or one of another account; 409 `estimate_changed` when `confirmEstimateUsd` is below the live estimate (the new figure is in `data.current_estimate_usd`); " +
      "422 `not_reversible` for a receipt that is itself a reversal or has no run; 503 `reversal_unavailable` while no worker is available.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "optional",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    bodySchema: reverseBody,
    responseSchema: outcomeSchema,
    extraResponses: {
      "403": "Error `session_required` or `forbidden` (owner or admin only).",
      "409": "Error `estimate_changed`: the live estimate is now above the figure confirmed. Error `no_own_pull_request`: the item's own pull request cannot be confirmed, and nothing is recorded. Error `paired_reversal_unavailable`: the item publishes to a public repository and the reversal could not be carried through there; nothing is recorded. Error `pull_request_not_reviewed`: the change never reached review, so nothing is recorded. Error `local_only_reversal_unavailable`: the repository keeps its code local, so its pull request is not closed and nothing is recorded.",
    },
    async handler(ctx, input) {
      const body = (input.body ?? {}) as z.infer<typeof reverseBody>;
      const svc = await service();
      try {
        const { accountId, userId, tokenId } = ctx.principal;
        return toDto(await svc.request({ principal: { accountId, userId, ...(tokenId ? { tokenId } : {}) }, receiptId: input.params.id!, ...(body.confirmEstimateUsd === undefined ? {} : { confirmEstimateUsd: body.confirmEstimateUsd }) }));
      } catch (error) {
        throw mapError(error);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/reversals/{id}/confirm",
    operationId: "confirmReversal",
    summary: "Confirm the estimate of a priced reversal, so it can start",
    description:
      "Session only, owner or admin; a token is 403 `session_required`. Body `{ confirmEstimateUsd }`: the figure shown to the person. A figure below the live estimate is 409 `estimate_changed` and nothing changes; the new figure is in " +
      "`data.current_estimate_usd`. Confirming a reversal that already started answers its state and changes nothing. 404 for an unknown reversal or one of another account; 503 `reversal_unavailable` while no worker is available.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "optional",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    bodySchema: confirmBody,
    responseSchema: outcomeSchema,
    extraResponses: {
      "403": "Error `session_required` or `forbidden` (owner or admin only).",
      "409": "Error `estimate_changed`: the live estimate is now above the figure confirmed. Error `no_own_pull_request`: the item's own pull request cannot be confirmed; the reversal stays waiting and nothing is started. Error `paired_reversal_unavailable`: the item publishes to a public repository and the reversal could not be carried through there; the reversal stays waiting and nothing is started. Error `pull_request_not_reviewed`: the change never reached review; the reversal stays waiting and nothing is started. Error `local_only_reversal_unavailable`: the repository keeps its code local; the reversal stays waiting and nothing is started.",
    },
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof confirmBody>;
      const svc = await service();
      try {
        const { accountId, userId, tokenId } = ctx.principal;
        return toDto(await svc.confirm({ principal: { accountId, userId, ...(tokenId ? { tokenId } : {}) }, reversalId: input.params.id!, confirmEstimateUsd: body.confirmEstimateUsd }));
      } catch (error) {
        throw mapError(error);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/reversals/{id}/retry",
    operationId: "retryReversal",
    summary: "Try a failed reversal again, on the same row",
    description:
      "Session only, owner or admin; a token is 403 `session_required`. No body. Puts a failed re-run or revert, one the worker will not retry by itself (any reason but a temporary tooling error, or one at its attempt cap), " +
      "back to waiting: the same reversal, not a new one, so the reversal count does not move. The answer is `started`. Pressing it again while the reversal waits or runs answers the same and changes nothing. " +
      "404 for an unknown reversal or one of another account; 409 `not_retryable` for a reversal that is not failed, is waiting for a confirmation, is done, or cannot be retried (a refusal); 503 `reversal_unavailable` while no worker is available. " +
      "Every retry that happens is audited.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "optional",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    responseSchema: outcomeSchema,
    extraResponses: {
      "403": "Error `session_required` or `forbidden` (owner or admin only).",
      "409": "Error `not_retryable`: this reversal is not one a person can retry.",
    },
    async handler(ctx, input) {
      const svc = await service();
      try {
        const { accountId, userId, tokenId } = ctx.principal;
        return retryOutcome(await svc.retry({ principal: { accountId, userId, ...(tokenId ? { tokenId } : {}) }, reversalId: input.params.id! }));
      } catch (error) {
        throw mapError(error, RETRY_MESSAGES);
      }
    },
  },
];

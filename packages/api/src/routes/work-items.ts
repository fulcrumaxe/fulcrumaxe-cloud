import { z } from "zod";
import { getWorkItem, listWorkItems, OWN_PLAN_USAGE_STATES, WORK_ITEM_PRIORITIES } from "@fx/core/src/work-items/read.js";
import { WORK_ITEM_STAGES } from "@fx/core/src/work-items/stages.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { PoolClient } from "pg";
import { childFirstRunNeedUsd, childFirstRunUsd, firstRunRoleOf, stillToComeUsd } from "@fx/pipeline";
import { envelopeWaitingList, readItemEnvelope, remainingAccountBudgetUsd, type EnvelopeWaitingItem } from "@fx/spend";
import { usdCeilCents } from "@fx/decisions";
import type { RouteEntry } from "../registry.js";
import { assertBoundRepo, boundListRepo } from "../boundRepo.js";
import { envelopeDeps } from "./proposal-envelopes.js";
import { firstRunTerms } from "@fx/pipeline/estimate";
import { decodeCursor, decodeQueueCursor, encodeCursor, encodeQueueCursor, parseLimit } from "../pagination.js";

/** "The v1 contract" > work item DTO (API-3a criterion 3), corrected by C10: `stage` is `WORK_ITEM_STAGES`, not derived from `work_items.state`. */
export const workItemResponseSchema = z.object({
  id: z.string().uuid(),
  repo_id: z.string().uuid().nullable(),
  kind: z.string().nullable(),
  issue_number: z.number().int().nullable(),
  parent_issue_number: z.number().int().nullable().optional().describe("Present only on a planned PR child, which has no issue number of its own: the GitHub issue number of the item it belongs to, or null when that item has none. Absent on every other item."),
  builds_without_issue: z.literal(true).optional().describe("Present only on an item with no GitHub issue that the product's approval of a proposal made, or on a planned part or follow-up of one: it can be approved and built all the same. Absent on every other item."),
  parts_need_issue: z.literal(true).optional().describe("Present only on an item with neither a GitHub issue nor a discussion number, made by an approved proposal, whose newest Spec plans several pull requests: it can't be approved. Absent on every other item."),
  discussion_number: z.number().int().optional().describe("Present only on an item with no GitHub issue that goes by its discussion's number, and on its planned parts and follow-ups (the number of the item they belong to). It is a discussion number, never a GitHub issue number."),
  follow_up_of: z.string().uuid().optional().describe("Present only on a follow-up of an item that goes by its discussion's number: that item's id. Its discussion is the follow-up's home. Absent on every other item."),
  title: z.string().nullable().describe("A one-line plain-English title: the GitHub issue's title with control characters removed, cut to 120 characters. Untrusted text; show it as text only. Null when the item has none yet."),
  stage: z.enum(WORK_ITEM_STAGES),
  provenance: z.enum(["internal", "external"]),
  priority: z.enum(WORK_ITEM_PRIORITIES),
  queue_rank: z.number().int().nullable(),
  cost_usd: z.number(),
  // D#6 R2b-5a: the API-equivalent of this item's runner runs, kept apart from `cost_usd`; information, never spend.
  own_plan_api_equivalent_usd: z.number().nullable().describe("What this item's runs on the person's own machine would have cost at API prices. Information, never spend. The same figure the stats endpoint calls runner_api_equivalent_usd (named differently there because the stats key guard refuses keys containing plan). Null unless own_plan_usage_state is recorded: a figure that was never recorded or never priced is not zero."),
  own_plan_usage_state: z.enum(OWN_PLAN_USAGE_STATES).describe("recorded: every finished run on the person's machine has a priced usage row (or there is none); not_priced: a run has tokens and no API price; not_recorded: a finished run reported no usage."),
  own_plan_tokens: z.object({ input: z.number(), output: z.number(), cache_read: z.number(), cache_write: z.number() }).describe("The tokens the item's runs on the person's machine reported."),
  context_pct: z.number().int().min(0).max(100).nullable().describe("The whole percent of the model's context window that the item's running run has filled, only once it reaches the warning level; null otherwise (no run going, no figure yet, the window not known, or still below the level)."),
  closed_at: z.string().nullable().describe("When stage is closed, the ISO instant of the newest closed transition; null for every other stage and when no such transition was recorded."),
  created_at: z.string(),
  updated_at: z.string(),
});

/**
 * The spend envelope the item draws on, null when it draws on none. `spent_usd` is the sum admission itself uses (what the item and its siblings have spent or hold, subscription runs
 * at what they cost once over); `next_run_need_usd` is the price the launch check puts on the next executor run, or null when it cannot be priced.
 */
export const workItemEnvelopeSchema = z
  .object({
    id: z.string().uuid(),
    scope: z.enum(["item", "batch", "weekly_autostart"]),
    version: z.number().int(),
    amount_usd: z.number(),
    spent_usd: z.number(),
    next_run_need_usd: z.number().nullable(),
    may_raise: z.boolean().describe("True only for a session principal whose role is owner or admin AND whose scope is not weekly_autostart: PUT /api/v1/envelopes/{id} is session-only and refuses that scope with 409 envelope_scope, so a member, every token principal and the weekly auto-start envelope all see false."),
    waiting_items: z.number().int().min(0).describe("How many of the items waiting to start on this limit it has no room for. The items waiting are those already admitted onto it that have not started (this item excluded), and the planned PR and follow-up children, of every split parent sharing this limit, that only the money or a person's Approve of a follow-up holds back. 0 when the limit has room for all of their first runs."),
    needed_usd: z.number().nullable().describe("The limit that has room for the first run of every waiting item at once, rounded up to the cent: spent_usd plus, for each, what its first run holds against the limit when it starts (not less than next_run_need_usd). It covers this limit only, not the account's monthly budgets. Null when waiting_items is 0 or a first run cannot be priced."),
    to_come_usd: z.number().nullable().describe("On a split's limit, an estimate of everything still to come, rounded up to the cent: what its items have spent or hold, plus every unfinished planned PR and follow-up at its estimated price less what it has used. A limit raised to this is meant to be raised once; needed_usd is only what the next starts could take. Null when the limit is not a split's alone, or something on it cannot be priced."),
    account_left_usd: z.number().nullable().describe("Set only when to_come_usd is above the limit and the account cannot spend that much more this month, so a raise alone will not reach it: what the account can still spend. Null otherwise, for a delegation token, and when the budget cannot be read."),
  })
  .nullable()
  .describe("The spend limit this item draws on, or null when it has none.");

const getWorkItemResponseSchema = workItemResponseSchema.extend({ envelope: workItemEnvelopeSchema });

/** What the account can still spend this month, when that is less than `moreUsd`; else null. The same room a split's limit is cut to when it is sized. */
async function accountShortOf(client: PoolClient, input: { accountId: string; repoId: string; moreUsd: number }): Promise<number | null> {
  const { accountId, repoId, moreUsd } = input;
  const terms = await firstRunTerms(client, { accountId, repoId, operator: envelopeDeps.isOperatorAccount(accountId) });
  // An account that pays no model is not cut to the model budget, here as there.
  if (!terms.modelPaidByAccount) return null;
  const left = await remainingAccountBudgetUsd(client, accountId, new Date(), { modelPaidByAccount: true });
  return moreUsd > left ? Math.floor(left * 100 + 1e-9) / 100 : null;
}

/**
 * How many waiting items the limit has no room for, and the limit that has room for all of them. The first runs hold their room at the same time, so their
 * needs add up; the cheapest are counted as the ones that fit. When one cannot be priced, every waiting item counts and no figure is named.
 */
async function roomForWaiting(
  client: PoolClient,
  input: { accountId: string; fallbackRepoId: string | null; amountUsd: number; spentUsd: number; waiting: EnvelopeWaitingItem[] },
): Promise<{ waitingItems: number; neededUsd: number | null }> {
  const { accountId, fallbackRepoId, waiting } = input;
  // The item read has no repository: `next_run_need_usd` is unknown, and no figure is named beside it.
  if (fallbackRepoId === null) return { waitingItems: waiting.length, neededUsd: null };
  const operator = envelopeDeps.isOperatorAccount(accountId);
  const priced = new Map<string, Promise<number | null>>();
  const needs: number[] = [];
  for (const w of waiting) {
    const repoId = w.repoId ?? fallbackRepoId;
    const role = firstRunRoleOf(w.plannedPr);
    const { placement, executionMode: repoMode } = w;
    const key = `${repoId}:${role}:${placement}:${repoMode}`;
    // fx-swallow-ok: a price that cannot be read (no plan data, a repo that went away) is "unknown" on this screen, not a failed read of the envelope
    if (!priced.has(key)) priced.set(key, childFirstRunNeedUsd(client, { accountId, repoId, role, placement, repoMode, operator }).catch(() => null));
    const need = await priced.get(key)!;
    if (need === null) return { waitingItems: waiting.length, neededUsd: null };
    needs.push(Math.round(need * 10_000));
  }
  const spent = Math.round(input.spentUsd * 10_000);
  let left = Math.round(input.amountUsd * 10_000) - spent;
  let fit = 0;
  for (const need of [...needs].sort((a, b) => a - b)) {
    if (need > left) break;
    left -= need;
    fit += 1;
  }
  const waitingItems = needs.length - fit;
  return { waitingItems, neededUsd: waitingItems === 0 ? null : usdCeilCents(needs.reduce((sum, need) => sum + need, spent) / 10_000) };
}

const listWorkItemsResponseSchema = z.object({
  data: z.array(workItemResponseSchema),
  next_cursor: z.string().nullable(),
});

// Correction C10 item 1: "?stage= accepts only WORK_ITEM_STAGES. Any other
// value returns 422." z.enum -> ZodError -> mapError's 422 validation_failed
// (the contract's own general 422 code; invalid_request is 400-only there).
const listWorkItemsQuerySchema = z.object({
  repo_id: z.string().uuid().optional(),
  stage: z.enum(WORK_ITEM_STAGES).optional(),
  sort: z.enum(["queue"]).optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
  // D#1028 criterion 13: up to 200 characters; 201+ is a ZodError -> the existing 422 validation_failed path. Empty/whitespace-only is handled by
  // listWorkItems itself as no search at all, the same as this param being absent.
  q: z.string().max(200).optional(),
});

const workItemIdParamsSchema = z.object({ id: z.string() });

/** "The v1 contract" > route table: `GET /api/v1/work-items`, `/api/v1/work-items/{id}` | S+T(read), member | API-3a. */
export const workItemRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/work-items",
    operationId: "listWorkItems",
    summary: "The caller's own work items, paginated",
    principals: ["session", "token"],
    tokens: ["api", "delegation"],
    minRole: "member",
    scope: "read",
    idempotency: "never",
    rateClass: "read",
    querySchema: listWorkItemsQuerySchema,
    responseSchema: listWorkItemsResponseSchema,
    async handler(ctx, input) {
      const query = (input.query ?? {}) as z.infer<typeof listWorkItemsQuerySchema>;
      const limit = parseLimit(query.limit);
      // A cursor belongs to the sort that minted it: each decoder refuses the other's payload (422 invalid_cursor).
      const queue = query.sort === "queue";
      const cursor = !query.cursor
        ? undefined
        : queue
          ? decodeQueueCursor(query.cursor)
          : (({ created_at, id }) => ({ createdAt: created_at, id }))(decodeCursor(query.cursor)); // fix round 1: no new Date(...)
      const result = await listWorkItems(
        { pool: ctx.pool, principal: ctx.principal },
        {
          repoId: boundListRepo(ctx.principal, query.repo_id),
          stage: query.stage,
          limit,
          sort: query.sort,
          cursor,
          q: query.q,
          // Security: no route a delegation token may call exposes a discussion body (`getDiscussion`, `listDiscussions`, `listComments` and the
          // activity read all keep tokens: ["api"] / principals: ["session"]); q must not become that route for it.
          searchDescriptions: !ctx.principal.delegation,
        },
      );
      const next = result.nextCursor;
      return {
        data: result.data,
        next_cursor: !next
          ? null
          : queue
            ? encodeQueueCursor({ ...next, priority: next.priority ?? 0, queueRank: next.queueRank ?? null }) // core always sets both under sort=queue
            : encodeCursor(next.createdAt, next.id),
      };
    },
  },
  {
    method: "GET",
    path: "/api/v1/work-items/{id}",
    operationId: "getWorkItem",
    summary: "A single work item the caller's account owns",
    principals: ["session", "token"],
    tokens: ["api", "delegation"],
    minRole: "member",
    scope: "read",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: workItemIdParamsSchema,
    responseSchema: getWorkItemResponseSchema,
    async handler(ctx, input) {
      await assertBoundRepo(ctx, { workItemId: input.params.id! });
      const item = await getWorkItem({ pool: ctx.pool, principal: ctx.principal }, input.params.id!);
      const { accountId, userId } = ctx.principal;
      // PUT /api/v1/envelopes/{id} is session-only and refuses a weekly_autostart envelope with 409 envelope_scope (it is raised through its own route
      // instead): a token principal, whatever its scopes, and that scope both cannot raise the limit through this route. The same gate shape the activity
      // read uses for the planned PR Start offer (packages/api/src/routes/work-item-activity.ts), which can also change between this read and a write.
      const isOwnerOrAdmin = ctx.principal.kind === "session" && (ctx.principal.role === "owner" || ctx.principal.role === "admin");
      const envelope = await withTenant(ctx.pool, accountId, userId, async (client) => {
        const read = await readItemEnvelope(client, accountId, item.id);
        if (read === null) return null;
        // fx-swallow-ok: a price that cannot be read (no plan data, a repo that went away) is "unknown" on this screen, not a failed read of the envelope
        const need = item.repo_id === null ? null : await childFirstRunUsd(client, { accountId, repoId: item.repo_id }).catch(() => null);
        const waiting = await envelopeWaitingList(client, { accountId, envelopeId: read.id, excludeItemId: item.id });
        const { waitingItems, neededUsd } = await roomForWaiting(client, { accountId, fallbackRepoId: item.repo_id, amountUsd: read.amountUsd, spentUsd: read.spentUsd, waiting });
        // fx-swallow-ok: as above, a price that cannot be read leaves the figure unknown
        const toComeUsd = await stillToComeUsd(client, { accountId, envelopeId: read.id }).catch(() => null);
        // A delegation token is refused the account's budget by /usage and /budgets, so it is not told it here either.
        // fx-swallow-ok: a budget that cannot be read leaves this one line out; nothing is queried after it in this read-only transaction
        const accountLeftUsd = !ctx.principal.delegation && toComeUsd !== null && toComeUsd > read.amountUsd && item.repo_id !== null ? await accountShortOf(client, { accountId, repoId: item.repo_id, moreUsd: toComeUsd - read.spentUsd }).catch(() => null) : null;
        return { id: read.id, scope: read.scope, version: read.version, amount_usd: read.amountUsd, spent_usd: read.spentUsd, next_run_need_usd: need, may_raise: isOwnerOrAdmin && read.scope !== "weekly_autostart", waiting_items: waitingItems, needed_usd: neededUsd, to_come_usd: toComeUsd, account_left_usd: accountLeftUsd };
      });
      return { ...item, envelope };
    },
  },
];

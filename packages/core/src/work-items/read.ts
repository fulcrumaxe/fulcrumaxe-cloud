import type { Pool } from 'pg';
import { parseProvenance } from '@fx/trust';
import { toQueueRank } from './priority.js';
import { NotFoundError } from '../tenancy/errors.js';
import { withTenant } from '../tenancy/withTenant.js';
import type { WorkItemStage } from './stages.js';
import { cleanWorkItemTitle } from './title.js';
import { fromProposalSql, numberedByDiscussionSql, splitPlanSql } from './buildIdentity.js';
import { CONTEXT_WARN_PCT } from '@fulcrumaxe/runner-protocol';

/** D#31 comment 18494573 (C7): this module's own local copy of the ctx principal shape. */
export interface Principal {
  accountId: string;
  userId: string;
}

/** D#31 API-3a: `(ctx:{pool, principal}, input)`. */
export interface WorkItemsReadCtx {
  pool: Pool;
  principal: Principal;
}

/** `work_items.priority` 0..3 as the word clients see; the number never leaves the core. */
export const WORK_ITEM_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type WorkItemPriority = (typeof WORK_ITEM_PRIORITIES)[number];

export const OWN_PLAN_USAGE_STATES = ['recorded', 'not_priced', 'not_recorded'] as const;
export type OwnPlanUsageState = (typeof OWN_PLAN_USAGE_STATES)[number];

/** "The v1 contract" > work item DTO (API-3a criterion 3), corrected by C10: `stage` is D#45's `work_items.stage`, not `work_items.state`. `issue_number` is `work_items.gh_number`. */
export interface WorkItemDTO {
  id: string;
  repo_id: string | null;
  kind: string | null;
  issue_number: number | null;
  /**
   * Present only on a planned PR child (a row that carries a planned PR key): the GitHub issue number of the item it belongs to, or null when that item has none or is gone.
   * A child has no issue number of its own (`issue_number` is null by design) and builds on its parent's, so this is what a card needs to offer Approve for it. Absent on every
   * other item, so a client reads "is a child" as "the key is present". Derived on each read, never stored.
   */
  parent_issue_number?: number | null;
  /** Present (true) only on an item with no issue that the product's approval of a proposal made, or on a planned part or follow-up of one: it can be built all the same. */
  builds_without_issue?: true;
  /** Present (true) only on an item with no issue and no discussion number (old data) whose newest Spec plans several pull requests: it can't be approved. */
  parts_need_issue?: true;
  /** Present only on an item with no issue that goes by its discussion's number, and on its planned parts and follow-ups (the parent's number). A discussion number, never a GitHub issue number. */
  discussion_number?: number;
  /** Present only on a follow-up of an item that goes by its discussion's number: that item's id, whose discussion is the follow-up's home. */
  follow_up_of?: string;
  /** A one-line plain-English title (the GitHub issue's, cleaned and cut to 120 characters). Untrusted text: render it as text only. Null when the item has none yet. */
  title: string | null;
  stage: WorkItemStage;
  provenance: 'internal' | 'external';
  priority: WorkItemPriority;
  queue_rank: number | null;
  cost_usd: number;
  /**
   * D#6 R2b-5a: what this item's runner runs would have cost at API prices. Information; NEVER part of `cost_usd` or any spend.
   * C42-5: a number only when `own_plan_usage_state` is `recorded` (every finished runner run has a priced row, or the item has none).
   * `null` otherwise, so "not recorded" and "not priced" are never read as $0.
   */
  own_plan_api_equivalent_usd: number | null;
  /** C42-5: `not_recorded` when a finished runner run has no usage row, else `not_priced` when one has tokens and no price, else `recorded`. */
  own_plan_usage_state: OwnPlanUsageState;
  /** C42-5: the tokens the item's runner runs reported (all zero when none did). */
  own_plan_tokens: { input: number; output: number; cache_read: number; cache_write: number };
  /**
   * D#600 CX-9b: how full the context window of the item's run that is going now is, as a whole percent, only once it reaches the warning level (`CONTEXT_WARN_PCT`); null
   * otherwise (no run going, no figure yet, the model's window not known, or still below the level). Derived on every read from the run's figure row, never stored: a run that
   * has ended, or a later run that starts clear, takes the chip away with no other change.
   */
  context_pct: number | null;
  /** When `stage` is `closed`, the instant of the newest `closed` transition; null for every other stage and when no such transition was recorded. Derived on each read, never stored. */
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface WorkItemRow {
  id: string;
  repo_id: string | null;
  kind: string | null;
  gh_number: string | null;
  is_child: boolean;
  parent_gh_number: string | null;
  builds_without_issue: boolean;
  parts_need_issue: boolean;
  discussion_number: string | null;
  follow_up_of: string | null;
  title: string | null;
  stage: string;
  provenance: string;
  priority: number;
  queue_rank: string | null; // bigint arrives as text
  cost_usd: string;
  own_plan_api_equivalent_usd: string;
  own_plan_unrecorded: string;
  own_plan_unpriced: string;
  own_plan_input: string;
  own_plan_output: string;
  own_plan_cache_read: string;
  own_plan_cache_write: string;
  live_context_pct: string | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  created_at_cursor: string; // fix round 1: see runs/read.ts's RunRow.created_at_cursor
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `cost_usd` is not a stored column -- it's the sum of every run's own
 * `usd` under this work item, the same "derive a cost from agent_runs
 * rather than add a column to keep in sync" shape
 * `role-settings/list.ts`'s median-cost query already uses. `GROUP BY
 * wi.id` alone lets the other `wi.*` columns through ungrouped: `id` is
 * `work_items`' PRIMARY KEY, so every other column is functionally
 * dependent on it.
 */
const WORK_ITEM_SELECT = `
  SELECT wi.id, wi.repo_id, wi.kind, wi.gh_number, (wi.planned_pr_key IS NOT NULL) AS is_child,
         -- A planned PR child's parent's issue number (NULL when the parent has none or is gone); only read for a child, as operatorActions.ts reads it.
         (SELECT p.gh_number FROM work_items p WHERE p.account_id = wi.account_id AND p.id = wi.parent_id AND wi.planned_pr_key IS NOT NULL) AS parent_gh_number,
         ((wi.gh_number IS NULL AND wi.planned_pr_key IS NULL AND ${fromProposalSql("wi")} AND (wi.discussion_id IS NOT NULL OR NOT ${splitPlanSql("wi")}))
          OR (wi.planned_pr_key IS NOT NULL AND EXISTS (SELECT 1 FROM work_items p WHERE p.account_id = wi.account_id AND p.id = wi.parent_id AND ${numberedByDiscussionSql("p")}))) AS builds_without_issue,
         (wi.gh_number IS NULL AND wi.planned_pr_key IS NULL AND wi.discussion_id IS NULL AND ${fromProposalSql("wi")} AND ${splitPlanSql("wi")}) AS parts_need_issue,
         (SELECT d.number FROM work_items n JOIN discussions d ON d.account_id = n.account_id AND d.id = n.discussion_id
           WHERE n.account_id = wi.account_id AND n.id = CASE WHEN wi.planned_pr_key IS NULL THEN wi.id ELSE wi.parent_id END AND ${numberedByDiscussionSql("n")}) AS discussion_number,
         (SELECT p.id FROM work_items p WHERE p.account_id = wi.account_id AND p.id = wi.parent_id AND wi.follow_up_id IS NOT NULL AND ${numberedByDiscussionSql("p")}) AS follow_up_of,
         wi.title, wi.stage, wi.provenance, wi.priority, wi.queue_rank,
         wi.created_at, wi.updated_at,
         to_char(wi.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor,
         COALESCE(SUM(ar.usd), 0) AS cost_usd,
         -- D#6 R2b-5a: its own subquery over its own table, so the join above (and cost_usd) is untouched by runner runs.
         COALESCE((SELECT SUM(u.api_equivalent_usd) FROM runner_run_usage u JOIN agent_runs rr ON rr.account_id = u.account_id AND rr.id = u.run_id
                    WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id), 0) AS own_plan_api_equivalent_usd,
         -- C42-5: a claimed runner run that has finished is "recorded" only if it has a usage row, and "priced" only if that row has a figure.
         (SELECT COUNT(*) FROM agent_runs rr WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id AND rr.runtime = 'runner' AND rr.runner_id IS NOT NULL
             AND rr.status NOT IN ('pending', 'running')
             AND NOT EXISTS (SELECT 1 FROM runner_run_usage u WHERE u.account_id = rr.account_id AND u.run_id = rr.id)) AS own_plan_unrecorded,
         (SELECT COUNT(*) FROM runner_run_usage u JOIN agent_runs rr ON rr.account_id = u.account_id AND rr.id = u.run_id
           WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id AND rr.status NOT IN ('pending', 'running') AND u.api_equivalent_usd IS NULL) AS own_plan_unpriced,
         COALESCE((SELECT SUM(u.input_tokens) FROM runner_run_usage u JOIN agent_runs rr ON rr.account_id = u.account_id AND rr.id = u.run_id WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id), 0) AS own_plan_input,
         COALESCE((SELECT SUM(u.output_tokens) FROM runner_run_usage u JOIN agent_runs rr ON rr.account_id = u.account_id AND rr.id = u.run_id WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id), 0) AS own_plan_output,
         COALESCE((SELECT SUM(u.cache_read_tokens) FROM runner_run_usage u JOIN agent_runs rr ON rr.account_id = u.account_id AND rr.id = u.run_id WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id), 0) AS own_plan_cache_read,
         COALESCE((SELECT SUM(u.cache_write_tokens) FROM runner_run_usage u JOIN agent_runs rr ON rr.account_id = u.account_id AND rr.id = u.run_id WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id), 0) AS own_plan_cache_write,
         -- D#600 CX-9b: the whole percent of the window the item's newest running run has filled (the same floor and cap as contextPct); NULL when that run has no figure or no known window.
         -- The newest running run is picked first and its figure read after, so a newer run with no figure yet (or no known window) shows no chip rather than an older run's.
         (SELECT CASE WHEN f.last_context_tokens IS NULL OR f.window_tokens IS NULL THEN NULL ELSE LEAST((f.last_context_tokens * 100) / f.window_tokens, 100) END
            FROM (SELECT rr.account_id, rr.id FROM agent_runs rr WHERE rr.work_item_id = wi.id AND rr.account_id = wi.account_id AND rr.status = 'running'
                   ORDER BY rr.created_at DESC, rr.id DESC LIMIT 1) newest
            LEFT JOIN run_context_figure f ON f.account_id = newest.account_id AND f.run_id = newest.id) AS live_context_pct,
         -- Surfacing only: the newest closed transition's own at, not a stored column. NULL for any other stage, so an open row pays nothing.
         (SELECT CASE WHEN wi.stage = 'closed' THEN (SELECT MAX(t.at) FROM work_item_transitions t WHERE t.account_id = wi.account_id AND t.work_item_id = wi.id AND t.to_stage = 'closed') END) AS closed_at
    FROM work_items wi
    LEFT JOIN agent_runs ar ON ar.work_item_id = wi.id AND ar.account_id = wi.account_id
`;

function failPriority(value: number): never {
  throw new Error(`work item priority ${value} is out of range`);
}

/** C42-5: the item's runner usage state, derived from current rows on every read. A missing record outranks a missing price. */
function ownPlanState(row: WorkItemRow): OwnPlanUsageState {
  if (Number(row.own_plan_unrecorded) > 0) return 'not_recorded';
  return Number(row.own_plan_unpriced) > 0 ? 'not_priced' : 'recorded';
}

function toDTO(row: WorkItemRow): WorkItemDTO {
  const ownState = ownPlanState(row);
  return {
    id: row.id,
    repo_id: row.repo_id,
    kind: row.kind,
    issue_number: row.gh_number === null ? null : Number(row.gh_number),
    ...(row.builds_without_issue ? { builds_without_issue: true as const } : {}),
    ...(row.parts_need_issue ? { parts_need_issue: true as const } : {}),
    ...(row.discussion_number === null || row.discussion_number === undefined ? {} : { discussion_number: Number(row.discussion_number) }),
    ...(row.follow_up_of ? { follow_up_of: row.follow_up_of } : {}),
    ...(row.is_child ? { parent_issue_number: row.parent_gh_number === null ? null : Number(row.parent_gh_number) } : {}),
    // Cleaned on every read: a root's title is the discussion's (up to 256 characters, as the issue had it).
    title: cleanWorkItemTitle(row.title),
    // The stage CHECK constraint (0610) already restricts this column to
    // WORK_ITEM_STAGES; this cast documents that invariant.
    stage: row.stage as WorkItemStage,
    // D#103 / correction C10: read through parseProvenance, never trusted
    // as a bare string -- throws on anything but 'internal'/'external'.
    provenance: parseProvenance(row.provenance),
    // The priority CHECK (0670) keeps this in 0..3; a stray value fails loudly rather than reading as 'undefined'.
    priority: WORK_ITEM_PRIORITIES[row.priority] ?? failPriority(row.priority),
    queue_rank: toQueueRank(row.queue_rank),
    cost_usd: Number(row.cost_usd),
    own_plan_api_equivalent_usd: ownState === 'recorded' ? Number(row.own_plan_api_equivalent_usd) : null,
    own_plan_usage_state: ownState,
    own_plan_tokens: { input: Number(row.own_plan_input), output: Number(row.own_plan_output), cache_read: Number(row.own_plan_cache_read), cache_write: Number(row.own_plan_cache_write) },
    context_pct: row.live_context_pct !== null && Number(row.live_context_pct) >= CONTEXT_WARN_PCT ? Math.min(Math.floor(Number(row.live_context_pct)), 100) : null,
    closed_at: row.closed_at === null ? null : row.closed_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** D#31 API-3a criterion 2 (CWE-639): see `runs/read.ts`'s `getRun` -- identical reasoning (malformed id -> NotFoundError before any query; RLS handles cross-tenant). */
export async function getWorkItem(ctx: WorkItemsReadCtx, id: string): Promise<WorkItemDTO> {
  if (!UUID_RE.test(id)) {
    throw new NotFoundError(`work item ${id} not found`);
  }
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<WorkItemRow>(`${WORK_ITEM_SELECT} WHERE wi.id = $1::uuid GROUP BY wi.id`, [
      id,
    ]);
    const row = rows[0];
    if (!row) {
      throw new NotFoundError(`work item ${id} not found`);
    }
    return toDTO(row);
  });
}

export interface ListWorkItemsInput {
  repoId?: string;
  stage?: WorkItemStage;
  /** Already validated (1..MAX_LIMIT) by packages/api/src/pagination.ts's parseLimit. */
  limit: number;
  /** `queue`: the pick order (priority, rank with unranked last, created_at, id), ascending. Omitted: newest first. */
  sort?: 'queue';
  /**
   * Already decoded by packages/api/src/pagination.ts. `createdAt` is full-precision text (fix round 1) -- never a JS `Date`.
   * Under `sort: 'queue'` it also carries `priority` and `queueRank` (text, null = unranked).
   */
  cursor?: ListWorkItemsCursor;
  /**
   * The typed search text, split on whitespace into terms: an item matches only when every term matches (title, whole issue number, or the item's own
   * discussion's newest revision body), in any order. Undefined, empty or whitespace-only is no search at all -- the SQL built is then byte-for-byte
   * what a call with no `q` builds (no description predicate, no revisions lateral).
   */
  q?: string;
  /**
   * Security: the newest discussion revision body is joined and tested only when this is true (the default). No route a delegation token may call
   * otherwise exposes a discussion body (`getDiscussion`, `listDiscussions`, `listComments` and the activity read all keep `tokens: ["api"]` /
   * `principals: ["session"]`), so the route sets this false for a delegation principal -- `q` must not become that route.
   */
  searchDescriptions?: boolean;
}

export interface ListWorkItemsCursor {
  createdAt: string;
  id: string;
  priority?: number;
  queueRank?: string | null;
}

export interface ListWorkItemsResult {
  data: WorkItemDTO[];
  nextCursor: ListWorkItemsCursor | null;
}

/**
 * A term matched against a whole GitHub issue number: an optional leading "#" then all digits (no partial match -- "102" is not "1023"). Capped at
 * 18 digits -- below any real issue number but comfortably inside bigint's range (max ~9.2e18) -- so a longer digit run is never sent to
 * `::bigint` and cannot raise Postgres's 22003 "value out of range"; it still matches on title/description.
 */
const Q_NUMBER_TERM_RE = /^#?[0-9]{1,18}$/;

interface QTerm {
  /** `%...%`, with `\`, `%` and `_` escaped so they are looked for as written (ESCAPE '\'). */
  pattern: string;
  /** The digits (leading "#" stripped), cast to bigint for `wi.gh_number =`; null when the term is not all-digits. */
  number: string | null;
}

/** Api-q (D#1028): `%`/`_`/`\` are data, not wildcards -- doubled/escaped so ILIKE ... ESCAPE '\' looks for them as written. */
function likeTermPattern(term: string): string {
  const escaped = term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  return `%${escaped}%`;
}

/** Splits `q` on whitespace into terms; undefined/empty/whitespace-only is no search (returns `[]`), the same as `q` never having been given. */
function parseQTerms(q: string | undefined): QTerm[] {
  const trimmed = q?.trim();
  if (!trimmed) return [];
  return trimmed.split(/\s+/).map((word) => ({
    pattern: likeTermPattern(word),
    number: Q_NUMBER_TERM_RE.test(word) ? word.replace(/^#/, '') : null,
  }));
}

/**
 * One `AND`-ed clause per term, each an OR of title/number(/description) (D#1028 criteria 1-4, 12, 17): `wi.title`/`wi.gh_number` are tested before
 * `dr.body` (the newest discussion revision, joined by the caller only when terms is non-empty and `includeDescription`) so the cheap checks
 * short-circuit the description scan. `includeDescription` is false for a delegation principal (see `searchDescriptions` on `ListWorkItemsInput`),
 * which drops the `dr.body` arm entirely rather than testing and discarding it. `paramsOut` collects the two params (pattern, number) each clause
 * adds, in order, starting right after whatever the caller has already built -- never at QUEUE_AFTER's own fixed placeholder positions, so this
 * never collides with QUEUE_AFTER's conditional placeholders (D#1028: "a `q` placeholder must sit outside the conditional placeholder spread that
 * `sort=queue` uses").
 */
function qWhereClause(terms: QTerm[], paramsSoFar: number, paramsOut: (string | null)[], includeDescription: boolean): string {
  return terms
    .map((term) => {
      const patternIdx = paramsSoFar + paramsOut.length + 1;
      paramsOut.push(term.pattern);
      const numberIdx = paramsSoFar + paramsOut.length + 1;
      paramsOut.push(term.number);
      const descriptionArm = includeDescription ? ` OR dr.body ILIKE $${patternIdx} ESCAPE '\\'` : '';
      return ` AND (wi.title ILIKE $${patternIdx} ESCAPE '\\' OR wi.gh_number = $${numberIdx}::bigint${descriptionArm})`;
    })
    .join('');
}

/** Only added when `q` has at least one term (D#1028 criterion 15: no `q` builds byte-for-byte today's SQL). One row per item -- `LIMIT 1` keeps it out of the `cost_usd` GROUP BY fan-out (criterion 16). */
const DESCRIPTION_JOIN = `
    LEFT JOIN LATERAL (
      SELECT drv.body FROM discussion_revisions drv
       WHERE drv.account_id = wi.account_id AND drv.discussion_id = wi.discussion_id
       ORDER BY drv.rev DESC LIMIT 1
    ) dr ON true`;

/** Keyset predicate for `sort: 'queue'` ($6 priority, $7 rank, with $3/$4 the created_at/id): NULL ranks sort last inside a priority. */
const QUEUE_AFTER = `
          AND ($3::timestamptz IS NULL OR wi.priority > $6::int OR (wi.priority = $6::int AND (
                 ($7::bigint IS NOT NULL AND (wi.queue_rank > $7::bigint OR wi.queue_rank IS NULL))
              OR (wi.queue_rank IS NOT DISTINCT FROM $7::bigint AND (wi.created_at, wi.id) > ($3::timestamptz, $4::uuid)))))`;
const DEFAULT_AFTER = `
          AND ($3::timestamptz IS NULL OR (wi.created_at, wi.id) < ($3::timestamptz, $4::uuid))`;

/**
 * The exact SQL `listWorkItems` runs, split out so it can be asserted on directly (D#1028 criterion 15: a call with no `q` -- undefined, empty or
 * whitespace-only -- builds byte-for-byte what a call before `q` existed built).
 */
export function buildListWorkItemsQuery(input: ListWorkItemsInput): { text: string; params: (string | number | null)[] } {
  const { repoId, stage, limit, cursor, sort } = input;
  const queue = sort === 'queue';
  if (queue && cursor && cursor.priority === undefined) throw new Error('a queue cursor must carry priority and queueRank');
  const terms = parseQTerms(input.q);
  const searchDescriptions = input.searchDescriptions ?? true;
  const baseParams: (string | number | null)[] = [
    repoId ?? null,
    stage ?? null,
    cursor?.createdAt ?? null,
    cursor?.id ?? null,
    limit + 1,
    ...(queue ? [cursor?.priority ?? null, cursor?.queueRank ?? null] : []),
  ];
  const qParams: (string | null)[] = [];
  const qWhere = qWhereClause(terms, baseParams.length, qParams, searchDescriptions);
  const text = `${WORK_ITEM_SELECT}${terms.length > 0 && searchDescriptions ? DESCRIPTION_JOIN : ''}
        WHERE ($1::uuid IS NULL OR wi.repo_id = $1::uuid)
          AND ($2::text IS NULL OR wi.stage = $2::text)
          -- D#483: the webhook's row for an issue, retired by triage in favour of the pipeline's root (a closed transition
          -- sourced "superseded:<root>"), is bookkeeping, not work: the list hides it. getWorkItem still returns it. Only a
          -- closed row can be one, so the lookup (served by the unique (account_id, work_item_id, to_stage, source_ref)
          -- index) runs for closed rows alone.
          AND (wi.stage <> 'closed' OR NOT EXISTS (
                SELECT 1 FROM work_item_transitions st
                 WHERE st.account_id = wi.account_id AND st.work_item_id = wi.id AND st.to_stage = 'closed' AND starts_with(st.source_ref, 'superseded:')))${queue ? QUEUE_AFTER : DEFAULT_AFTER}${qWhere}
        GROUP BY wi.id
        ORDER BY ${queue ? 'wi.priority, wi.queue_rank NULLS LAST, wi.created_at, wi.id' : 'wi.created_at DESC, wi.id DESC'}
        LIMIT $5::int`;
  return { text, params: [...baseParams, ...qParams] };
}

/** D#31 API-3a criterion 1: keyset pagination on `(created_at, id)`, mirroring `runs/read.ts`'s `listRuns` exactly; `sort: 'queue'` pages on the pick order instead. */
export async function listWorkItems(ctx: WorkItemsReadCtx, input: ListWorkItemsInput): Promise<ListWorkItemsResult> {
  const { accountId, userId } = ctx.principal;
  const { limit, sort } = input;
  const queue = sort === 'queue';
  const { text, params } = buildListWorkItemsQuery(input);
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<WorkItemRow>(text, params);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = page[page.length - 1];
    return {
      data: page.map(toDTO),
      nextCursor:
        hasMore && lastRow
          ? {
              createdAt: lastRow.created_at_cursor,
              id: lastRow.id,
              ...(queue ? { priority: lastRow.priority, queueRank: lastRow.queue_rank } : {}),
            }
          : null,
    };
  });
}

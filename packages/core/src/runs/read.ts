import { REFUSAL_REASON_SQL, refusalField } from './refusal.js';
import { originKeySql, retryKind, reviewAnswerSql, runDepsCauseSql } from '../runActions/retryKind.js';
import type { Pool, PoolClient } from 'pg';
import { NotFoundError } from '../tenancy/errors.js';
import { withTenant } from '../tenancy/withTenant.js';
import { RUNNER_USAGE_COLUMN, toRunnerUsage, type RunnerUsage } from './runnerUsage.js';
import { cleanWorkItemTitle } from '../work-items/title.js';

/**
 * D#31 comment 18494573 (C7): every domain module in this codebase keeps
 * its own local copy of this shape rather than sharing one exported type
 * -- this is this module's copy (matches
 * packages/core/src/role-settings/types.ts's `Principal`).
 */
export interface Principal {
  accountId: string;
  userId: string;
}

/** D#31 API-3a: `(ctx:{pool, principal}, input)` -- packages/api's route handlers wrap this directly. */
export interface RunsReadCtx {
  /** app_user pool -- every read here goes through withTenant/RLS. */
  pool: Pool;
  principal: Principal;
}

/** "The v1 contract" > run DTO (API-3a criterion 3). Field order matches the Spec's own list. */
export interface RunDTO {
  id: string;
  work_item_id: string | null;
  parent_run_id: string | null;
  role: string;
  status: string;
  /** D#6 R2b-5a: where the run ran (`sandbox` or `runner`). */
  runtime: string;
  usd: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  /** D#6 R2b-5a: a runner run only (absent on any other): what it would have cost at API prices, never spend. Null until the runner reports usage. */
  runner_usage?: RunnerUsage | null;
  /** A refused run only (status `refused_spend`): the fixed code that says why admit refused it. Absent on any other run. */
  failure_reason?: string;
  /** Present, and false, only for a run a Retry could never be of use to (see `retryKind`). Absent: Retry is offered by status, as before. */
  retry_offered?: false;
  created_at: string;
  updated_at: string;
  /**
   * D#6 R2b-4a follow-up: the member whose Claude plan the run was approved to use, or null while nobody has approved it. Read from the
   * stored `approved_by`, never from the current dial.
   */
  approved_by: { id: string; name: string } | null;
  /**
   * How `approved_by` came to be, from stored facts: `auto` when the claim approved it for the registrant (its decision receipt for
   * `runner_run_on_member_plan` exists), `manual` when a member pressed Approve, null while no one has approved. A later dial or consent change does not
   * move it. A run approved before the receipt existed reads `manual`.
   */
  approval: 'auto' | 'manual' | null;
  /** The run's work item (issue number and cleaned title), or null when the run has none or row security hides the item. */
  work_item: { issue_number: number | null; title: string | null } | null;
}

interface RunRow {
  id: string;
  work_item_id: string | null;
  parent_run_id: string | null;
  role: string;
  status: string;
  runtime: string;
  usd: string | null;
  tokens_in: string | null;
  tokens_out: string | null;
  runner_usage_json: unknown;
  refusal_reason: string | null;
  retry_origin: string | null;
  /** Why a reviewer's run is not retried for what its line already said, or null (see `reviewAnswerSql`). */
  retry_answer: string | null;
  /** The fixed install cause the run failed with, or null. */
  deps_cause: string | null;
  created_at: Date;
  updated_at: Date;
  created_at_cursor: string; // fix round 1: full-precision text cursor, cursor-only, never in the DTO
  approved_by: string | null;
  approved_by_name: string | null;
  work_item_gh_number: string | null;
  work_item_title: string | null;
  work_item_found: boolean;
}

/** Shown where a member has no name on record. Never an email, an id or the word null (the same text the runner read model uses). */
const UNNAMED_MEMBER = 'A team member';

const RUN_COLUMNS = `id, work_item_id, parent_run_id, role, status, runtime, usd, tokens_in, tokens_out, ${RUNNER_USAGE_COLUMN}, ${REFUSAL_REASON_SQL}, ${originKeySql("agent_runs.id")} AS retry_origin, ${reviewAnswerSql("agent_runs.id")} AS retry_answer, ${runDepsCauseSql("agent_runs.id", "agent_runs.account_id")} AS deps_cause, created_at, updated_at, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor, approved_by,
  (SELECT COALESCE(NULLIF(u.name, ''), NULLIF(u.github_login, ''), '${UNNAMED_MEMBER}') FROM users u WHERE u.id = agent_runs.approved_by) AS approved_by_name,
  (SELECT w.gh_number FROM work_items w WHERE w.id = agent_runs.work_item_id) AS work_item_gh_number,
  (SELECT w.title FROM work_items w WHERE w.id = agent_runs.work_item_id) AS work_item_title,
  EXISTS (SELECT 1 FROM work_items w WHERE w.id = agent_runs.work_item_id) AS work_item_found`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The ids, among the given approved runs, that the claim approved by itself: the ones with a `runner_run_on_member_plan` decision receipt whose actor is `policy`.
 * Only the claim's auto-approve definer writes one (through the receipt writer, in the same transaction as `approved_by`); a manual
 * approval writes none, and a Yes answered in Needs you writes one in the person's name, which is not the claim's. `app_user` may read receipts under row security for its own account. One query.
 */
async function autoApprovedIds(client: PoolClient, accountId: string, rows: RunRow[]): Promise<Set<string>> {
  const ids = rows.filter((r) => r.approved_by !== null).map((r) => r.id);
  if (ids.length === 0) return new Set();
  const { rows: found } = await client.query<{ run_id: string }>(
    `SELECT DISTINCT run_id::text AS run_id FROM decision_receipts
      WHERE account_id = $1 AND decision_type = 'runner_run_on_member_plan' AND class = 'human_over_the_loop' AND actor = 'policy' AND run_id = ANY($2::uuid[])`,
    [accountId, ids],
  );
  return new Set(found.map((r) => r.run_id));
}

function toRunDTO(row: RunRow, auto: Set<string>): RunDTO {
  const runnerUsage = toRunnerUsage(row.runtime, row.runner_usage_json);
  return {
    id: row.id,
    work_item_id: row.work_item_id,
    parent_run_id: row.parent_run_id,
    role: row.role,
    status: row.status,
    runtime: row.runtime,
    // usd (numeric) and the two bigint token columns come back from pg as
    // strings; Number(...) is safe here since neither ever nears MAX_SAFE_INTEGER.
    usd: row.usd === null ? null : Number(row.usd),
    tokens_in: row.tokens_in === null ? null : Number(row.tokens_in),
    tokens_out: row.tokens_out === null ? null : Number(row.tokens_out),
    ...(runnerUsage === undefined ? {} : { runner_usage: runnerUsage }),
    ...refusalField(row.refusal_reason),
    ...(row.retry_answer != null || row.deps_cause != null || retryKind(row.role, row.retry_origin).kind === 'none' ? { retry_offered: false as const } : {}),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    approved_by: row.approved_by === null ? null : { id: row.approved_by, name: row.approved_by_name ?? UNNAMED_MEMBER },
    approval: row.approved_by === null ? null : auto.has(row.id) ? 'auto' : 'manual',
    work_item: row.work_item_id === null || !row.work_item_found
      ? null
      : { issue_number: row.work_item_gh_number === null ? null : Number(row.work_item_gh_number), title: cleanWorkItemTitle(row.work_item_title) },
  };
}

/**
 * D#31 API-3a criterion 2 (CWE-639): B's run id, a random uuid, or a
 * malformed id from A's principal all -> 404 not_found with identical
 * bodies. A malformed id must never reach Postgres (a non-uuid bound to
 * agent_runs.id throws 22P02, which mapError has no case for -> 500,
 * same CWE-755 shape pagination.ts's decodeCursor already guards for
 * cursor ids) -- checked here, before any query, so it takes the same
 * NotFoundError path as a nonexistent id. A cross-tenant id needs no
 * separate check: RLS (via withTenant) already returns zero rows for it.
 */
export async function getRun(ctx: RunsReadCtx, id: string): Promise<RunDTO> {
  if (!UUID_RE.test(id)) {
    throw new NotFoundError(`run ${id} not found`);
  }
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM agent_runs WHERE id = $1`, [id]);
    const row = rows[0];
    if (!row) {
      throw new NotFoundError(`run ${id} not found`);
    }
    return toRunDTO(row, await autoApprovedIds(client, accountId, [row]));
  });
}

export interface ListRunsInput {
  workItemId?: string;
  /** Only runs of work items in this repo (a run with no work item has no repo and is left out). Applied in the query, so a page and its cursor never count another repo's rows. */
  repoId?: string;
  status?: string;
  role?: string;
  /** Already validated (1..MAX_LIMIT) by `packages/api/src/pagination.ts`'s `parseLimit`. */
  limit: number;
  /** Already decoded by `packages/api/src/pagination.ts`'s `decodeCursor`. `createdAt` is the raw full-precision text (fix round 1) -- never a JS `Date`. */
  cursor?: { createdAt: string; id: string };
  /** Already resolved by `packages/api/src/window.ts`'s `resolveRunsWindow`. Inclusive lower bound. */
  from?: Date | string;
  /** Already resolved by `packages/api/src/window.ts`'s `resolveRunsWindow`. Strictly-exclusive upper bound. */
  to?: Date | string;
}

export interface ListRunsResult {
  data: RunDTO[];
  /** Raw (createdAt, id) of the row just past the returned page, or null on the last page. The route layer opaquely encodes this with `encodeCursor`. */
  nextCursor: { createdAt: string; id: string } | null;
}

/**
 * D#31 API-3a criterion 1: keyset pagination on `(created_at, id)`,
 * descending -- ties on `created_at` are broken by `id`, so no row is
 * ever duplicated or skipped across pages. Fetches `limit + 1` rows to
 * learn whether a next page exists without a separate COUNT query.
 *
 * `work_item_id`/`status`/`role`/`repo_id` keep the `($n::type IS NULL OR
 * ...)` idiom unchanged -- an equality filter is never an index boundary.
 * The keyset cursor and the `created_at` window are different: each is
 * emitted only when present, as a plain `</>=` comparison with no cast or
 * function on the column itself, so a deep in-window page still gets an
 * index boundary on `agent_runs_account_created_idx` rather than a filter.
 */
export async function listRuns(ctx: RunsReadCtx, input: ListRunsInput): Promise<ListRunsResult> {
  const { accountId, userId } = ctx.principal;
  const { workItemId, repoId, status, role, limit, cursor, from, to } = input;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const params: unknown[] = [workItemId ?? null, status ?? null, repoId ?? null, role ?? null];
    const conditions = [
      '($1::uuid IS NULL OR work_item_id = $1::uuid)',
      '($2::text IS NULL OR status = $2::text)',
      '($3::uuid IS NULL OR work_item_id IN (SELECT w.id FROM work_items w WHERE w.repo_id = $3::uuid))',
      '($4::text IS NULL OR role = $4::text)',
    ];
    if (cursor !== undefined) {
      params.push(cursor.createdAt, cursor.id);
      conditions.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    if (from !== undefined) {
      params.push(from);
      conditions.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (to !== undefined) {
      params.push(to);
      conditions.push(`created_at < $${params.length}::timestamptz`);
    }
    params.push(limit + 1);
    const { rows } = await client.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM agent_runs
        WHERE ${conditions.join(' AND ')}
        ORDER BY created_at DESC, id DESC
        LIMIT $${params.length}::int`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = page[page.length - 1];
    const auto = await autoApprovedIds(client, accountId, page);
    return {
      data: page.map((r) => toRunDTO(r, auto)),
      nextCursor: hasMore && lastRow ? { createdAt: lastRow.created_at_cursor, id: lastRow.id } : null,
    };
  });
}

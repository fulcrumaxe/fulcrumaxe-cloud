import type { Pool } from 'pg';
import { withTenant } from '../tenancy/withTenant.js';

/** D#31 comment 18494573 (C7): this module's own copy of the shared `{accountId, userId}` shape. */
export interface Principal {
  accountId: string;
  userId: string;
}

export interface RunsExportCtx {
  /** app_user pool -- every read here goes through withTenant/RLS. */
  pool: Pool;
  principal: Principal;
}

export interface ExportRunsInput {
  /** Only runs of work items in this repo (a run with no work item, or whose work item row security hides, has no repo and is left out). */
  repoId?: string;
  status?: string;
  role?: string;
}

/** One row of `GET /api/v1/runs/export`, in the export's own column order. */
export interface ExportRunRow {
  id: string;
  role: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** The work item's own uuid -- null when the run has none, or when row security hides that work item (never the run's raw, unchecked FK). */
  workItemId: string | null;
  workItemNumber: number | null;
  usd: number | null;
  runnerApiEquivalentUsd: number | null;
}

/** Rows read from Postgres per page while streaming the export; bounds memory, not the export's length. */
export const EXPORT_PAGE_SIZE = 1000;

/** The most rows one export ever returns, however many match. */
export const RUNS_EXPORT_CAP = 10000;

interface ExportRunDbRow {
  id: string;
  role: string;
  status: string;
  created_at: Date;
  started_at: Date | null;
  ended_at: Date | null;
  work_item_id: string | null;
  work_item_number: string | null;
  usd: string | null;
  runner_api_equivalent_usd: string | null;
  created_at_cursor: string;
}

// One LEFT JOIN work_items (`wi`), one LEFT JOIN runner_run_usage (`uu`) -- never RUN_COLUMNS, and no query of the
// approval-receipt table read.ts's own autoApprovedIds joins: the export answers the filters GET /api/v1/runs
// already exposes, not the heavier approval provenance that route's own per-run subqueries pay for. `wi.id`, not
// `ar.work_item_id`, is read as the work item id, so a work item row security hides answers the same empty cell as
// a run with no work item (RLS already makes the LEFT JOIN miss).
const FROM_CLAUSE = `FROM agent_runs ar
    LEFT JOIN work_items wi ON wi.id = ar.work_item_id
    LEFT JOIN runner_run_usage uu ON uu.account_id = ar.account_id AND uu.run_id = ar.id`;

const WHERE_CLAUSE = `WHERE ($1::text IS NULL OR ar.status = $1::text)
    AND ($2::text IS NULL OR ar.role = $2::text)
    AND ($3::timestamptz IS NULL OR (ar.created_at, ar.id) < ($3::timestamptz, $4::uuid))
    AND ($5::uuid IS NULL OR wi.repo_id = $5::uuid)`;

const EXPORT_COLUMNS = `ar.id, ar.role, ar.status, ar.created_at, ar.started_at, ar.ended_at,
    wi.id AS work_item_id, wi.gh_number AS work_item_number, ar.usd, uu.api_equivalent_usd AS runner_api_equivalent_usd,
    to_char(ar.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor`;

function toExportRunRow(row: ExportRunDbRow): ExportRunRow {
  return {
    id: row.id,
    role: row.role,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at === null ? null : row.started_at.toISOString(),
    endedAt: row.ended_at === null ? null : row.ended_at.toISOString(),
    workItemId: row.work_item_id,
    workItemNumber: row.work_item_number === null ? null : Number(row.work_item_number),
    usd: row.usd === null ? null : Number(row.usd),
    runnerApiEquivalentUsd: row.runner_api_equivalent_usd === null ? null : Number(row.runner_api_equivalent_usd),
  };
}

/**
 * The account's runs for `GET /api/v1/runs/export`, same `role`/`status` filters and account scoping as `listRuns`
 * (`packages/core/src/runs/read.ts`), newest first on `(created_at, id)` -- the same keyset order `listRuns` itself
 * pages on.
 *
 * Reads `EXPORT_PAGE_SIZE` rows at a time, each page through its OWN `withTenant` call -- never one `withTenant`
 * wrapped around the whole generator -- so a long export never holds one tenant transaction or one pool client open
 * for the whole download.
 *
 * Stops at `RUNS_EXPORT_CAP` rows. The generator's return value (not a yielded row) then says whether more matching
 * rows existed past the cap: a probe of one further row, read after the capped rows, at the cost of one more query.
 */
export async function* exportRunRows(ctx: RunsExportCtx, input: ExportRunsInput): AsyncGenerator<ExportRunRow, boolean> {
  const { accountId, userId } = ctx.principal;
  const { repoId, status, role } = input;
  let cursor: { createdAt: string; id: string } | undefined;
  let count = 0;
  for (;;) {
    const limit = Math.min(EXPORT_PAGE_SIZE, RUNS_EXPORT_CAP - count);
    if (limit <= 0) break;
    const rows = await withTenant(ctx.pool, accountId, userId, async (client) => {
      const { rows } = await client.query<ExportRunDbRow>(
        `SELECT ${EXPORT_COLUMNS}
           ${FROM_CLAUSE}
           ${WHERE_CLAUSE}
           ORDER BY ar.created_at DESC, ar.id DESC
           LIMIT $6::int`,
        [status ?? null, role ?? null, cursor?.createdAt ?? null, cursor?.id ?? null, repoId ?? null, limit],
      );
      return rows;
    });
    for (const row of rows) {
      yield toExportRunRow(row);
      count += 1;
    }
    const last = rows[rows.length - 1];
    if (rows.length < limit || !last) return false;
    cursor = { createdAt: last.created_at_cursor, id: last.id };
  }
  const probe = await withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query(
      `SELECT 1
         ${FROM_CLAUSE}
         ${WHERE_CLAUSE}
         LIMIT 1`,
      [status ?? null, role ?? null, cursor?.createdAt ?? null, cursor?.id ?? null, repoId ?? null],
    );
    return rows;
  });
  return probe.length > 0;
}

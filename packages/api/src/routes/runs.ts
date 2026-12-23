import { z } from "zod";
import { getRun, listRuns } from "@fx/core/src/runs/read.js";
import { exportRunRows, RUNS_EXPORT_CAP, type ExportRunRow } from "@fx/core/src/runs/exportRuns.js";
import { csvLine } from "@fx/core/src/runs/csv.js";
import { RawBody, type RouteEntry } from "../registry.js";
import { assertBoundRepo, boundListRepo } from "../boundRepo.js";
import { decodeCursor, encodeCursor, parseLimit } from "../pagination.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { resolveRunsWindow } from "../window.js";

/** D#6 R2b-5a: the API-equivalent usage of a run on the person's own machine. `api_equivalent_usd` is null for a model with no price row. */
export const runnerUsageSchema = z.object({
  credential_mode: z.enum(["subscription", "api_key"]),
  model: z.string().nullable(),
  tokens_in: z.number(),
  tokens_out: z.number(),
  cache_read_tokens: z.number(),
  cache_write_tokens: z.number(),
  api_equivalent_usd: z.number().nullable(),
  price_table_version: z.string().nullable(),
});

/** "The v1 contract" > run DTO (API-3a criterion 3). */
export const runResponseSchema = z.object({
  id: z.string().uuid(),
  work_item_id: z.string().uuid().nullable(),
  parent_run_id: z.string().uuid().nullable(),
  role: z.string(),
  status: z.string(),
  runtime: z.string(),
  usd: z.number().nullable(),
  tokens_in: z.number().nullable(),
  tokens_out: z.number().nullable(),
  // D#6 R2b-5a: a runner run only. What it would have cost at API prices, as information; never part of any spend figure.
  runner_usage: runnerUsageSchema.nullable().optional(),
  // A refused run only: the fixed code that says why it was refused (its status stays refused_spend).
  failure_reason: z.string().optional(),
  // Present, and false, only for a run a Retry could never be of use to (a planning step, a fix round, the verifier).
  retry_offered: z.literal(false).optional(),
  created_at: z.string(),
  updated_at: z.string(),
  approved_by: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  approval: z.enum(['auto', 'manual']).nullable(),
  work_item: z
    .object({
      issue_number: z.number().int().nullable(),
      title: z.string().nullable().describe('Untrusted text (a GitHub issue title): show as text only, never as markup.'),
    })
    .nullable(),
});

const listRunsResponseSchema = z.object({
  data: z.array(runResponseSchema),
  next_cursor: z.string().nullable(),
});

// `limit`/`cursor` stay raw strings -- pagination.ts's parseLimit/decodeCursor own their own validation and their own ApiError-shaped 422s.
// `from`/`to` stay raw strings too, for the same reason: window.ts's resolveRunsWindow owns their 422s, never a bare zod `.datetime()`.
const listRunsQuerySchema = z.object({
  work_item_id: z.string().uuid().optional(),
  status: z.string().optional(),
  role: z.string().optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

const runIdParamsSchema = z.object({ id: z.string() });

const exportRunsQuerySchema = z.object({
  status: z.string().optional(),
  role: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

/** Test seam: the clock the export's filename reads. */
export const exportRunsDeps = { now: (): number => Date.now() };

const EXPORT_HEADER_CELLS = [
  "run_id",
  "role",
  "status",
  "created_at",
  "started_at",
  "ended_at",
  "work_item_id",
  "work_item_number",
  "usd",
  "runner_api_equivalent_usd",
];

/** The trailing `#` line: unchanged wording with no window; names the window (as its raw date parts) when one was given. */
function truncatedLine(windowDescription: string | undefined): string {
  return windowDescription === undefined
    ? `# truncated: the newest ${RUNS_EXPORT_CAP} matching runs are listed; older matching runs were left out.\r\n`
    : `# truncated: the newest ${RUNS_EXPORT_CAP} runs ${windowDescription} are listed; older matching runs in this window were left out.\r\n`;
}

/** A filter value, reduced to `[a-z0-9-]`; `all` when the filter was not asked for. */
function exportFilenameSegment(raw: string | undefined): string {
  return raw === undefined ? "all" : raw.replace(/[^a-z0-9-]/g, "");
}

/** The date part (`YYYY-MM-DD`) of an already-`resolveRunsWindow`-validated raw `from`/`to` query value -- never the parsed `Date`, so the filename and the trailing `#` line keep the picked day even when `to` widened past midnight. */
function rawDatePart(raw: string): string {
  return raw.slice(0, 10);
}

/** Criterion 10's `created <window>` phrase for the trailing `#` line, from the raw query values; undefined when neither bound was given. */
function windowDescription(fromRaw: string | undefined, toRaw: string | undefined): string | undefined {
  if (fromRaw !== undefined && toRaw !== undefined) return `created ${rawDatePart(fromRaw)} to ${rawDatePart(toRaw)}`;
  if (fromRaw !== undefined) return `created from ${rawDatePart(fromRaw)}`;
  if (toRaw !== undefined) return `created to ${rawDatePart(toRaw)}`;
  return undefined;
}

/** Criterion 9's filename, from the raw query values (never the parsed `Date`s) so the filename keeps the picked day. */
function exportFilename(role: string | undefined, status: string | undefined, fromRaw: string | undefined, toRaw: string | undefined): string {
  const roleSeg = exportFilenameSegment(role);
  const statusSeg = exportFilenameSegment(status);
  if (fromRaw !== undefined && toRaw !== undefined) return `runs-${roleSeg}-${statusSeg}-${rawDatePart(fromRaw)}-to-${rawDatePart(toRaw)}.csv`;
  if (fromRaw !== undefined) return `runs-${roleSeg}-${statusSeg}-from-${rawDatePart(fromRaw)}.csv`;
  if (toRaw !== undefined) return `runs-${roleSeg}-${statusSeg}-to-${rawDatePart(toRaw)}.csv`;
  const date = new Date(exportRunsDeps.now()).toISOString().slice(0, 10);
  return `runs-${roleSeg}-${statusSeg}-${date}.csv`;
}

function exportRunLine(row: ExportRunRow): string {
  return csvLine([
    row.id,
    row.role,
    row.status,
    row.createdAt,
    row.startedAt ?? "",
    row.endedAt ?? "",
    row.workItemId ?? "",
    row.workItemNumber === null ? "" : String(row.workItemNumber),
    row.usd === null ? "" : String(row.usd),
    row.runnerApiEquivalentUsd === null ? "" : String(row.runnerApiEquivalentUsd),
  ]);
}

/** The CSV body: the header line, every row, then -- only when the generator says the cap cut matching rows -- the trailing `#` line. */
async function* exportRunsBody(rows: AsyncGenerator<ExportRunRow, boolean>, windowDescription: string | undefined): AsyncGenerator<string> {
  yield csvLine(EXPORT_HEADER_CELLS);
  for (;;) {
    const next = await rows.next();
    if (next.done) {
      if (next.value) yield truncatedLine(windowDescription);
      return;
    }
    yield exportRunLine(next.value);
  }
}

/** "The v1 contract" > route table: `GET /api/v1/runs`, `/api/v1/runs/{id}` | S+T(read), member | API-3a. */
export const runRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/runs",
    operationId: "listRuns",
    summary: "The caller's own runs, paginated",
    principals: ["session", "token"],
    tokens: ["api", "delegation"],
    minRole: "member",
    scope: "read",
    idempotency: "never",
    rateClass: "read",
    querySchema: listRunsQuerySchema,
    responseSchema: listRunsResponseSchema,
    async handler(ctx, input) {
      const query = (input.query ?? {}) as z.infer<typeof listRunsQuerySchema>;
      const limit = parseLimit(query.limit);
      // A delegation token reads its own repo's runs only: the repo is part of the query, not a filter on the page. A work item it names must be
      // in that repo, and an unknown one answers the same 404, so the answer never says whether the item exists.
      const repoId = boundListRepo(ctx.principal, undefined);
      if (repoId !== undefined && query.work_item_id !== undefined) await assertBoundRepo(ctx, { workItemId: query.work_item_id });
      const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
      const { from, to } = resolveRunsWindow(query);
      const result = await listRuns(
        { pool: ctx.pool, principal: ctx.principal },
        {
          workItemId: query.work_item_id,
          repoId,
          status: query.status,
          role: query.role,
          limit,
          cursor: cursor ? { createdAt: cursor.created_at, id: cursor.id } : undefined, // fix round 1: no new Date(...)
          from,
          to,
        },
      );
      return {
        data: result.data,
        next_cursor: result.nextCursor ? encodeCursor(result.nextCursor.createdAt, result.nextCursor.id) : null,
      };
    },
  },
  {
    // Must stay ahead of /api/v1/runs/{id} below: matchRoute is first-match-wins with no
    // literal-over-param precedence, so appended after it this path would resolve to getRun
    // with params.id === "export" -- a quiet 404 -- instead of this entry.
    method: "GET",
    path: "/api/v1/runs/export",
    operationId: "exportRuns",
    summary: "Download the caller's own runs as CSV",
    description:
      "The newest 10,000 runs matching the same `role` and `status` filters, the optional `from`/`to` created_at window, and the same account scoping, as `GET /api/v1/runs`. " +
      "The body is `run_id,role,status,created_at,started_at,ended_at,work_item_id,work_item_number,usd,runner_api_equivalent_usd`, one row per run, newest first; `started_at`/`ended_at` are empty for a run still going, and `work_item_id`/`work_item_number` are empty for a run with no work item. " +
      `When more than ${RUNS_EXPORT_CAP} runs match, the last line begins with \`#\` and says older matching rows (in the window, when one was given) were left out; that line is never a data row.`,
    principals: ["session", "token"],
    tokens: ["api", "delegation"],
    minRole: "member",
    scope: "read",
    idempotency: "never",
    rateClass: "read",
    startsRun: false,
    sessionLimit: SESSION_LIMITS.runsExport,
    querySchema: exportRunsQuerySchema,
    responseSchema: z.string(),
    extraResponses: { "422": "`invalid_request`: a malformed `from` or `to`, with `details` naming the field. `invalid_window`: a resolved `from` at or after a resolved `to`." },
    rawResponse: {
      contentType: "text/csv; charset=utf-8",
      description:
        "CSV, newest run first, capped at 10,000 rows: `run_id,role,status,created_at,started_at,ended_at,work_item_id,work_item_number,usd,runner_api_equivalent_usd`. " +
        "A trailing line starting `#` means the cap cut off older matching runs; it is never a data row.",
      headers: {
        "Content-Disposition":
          'attachment; filename="runs-<role>-<status>-<YYYY-MM-DD>.csv"' +
          ' with no from/to given; filename="runs-<role>-<status>-<from>-to-<to>.csv" with both; filename="runs-<role>-<status>-from-<from>.csv" or filename="runs-<role>-<status>-to-<to>.csv" with one.',
      },
    },
    async handler(ctx, input) {
      const query = (input.query ?? {}) as z.infer<typeof exportRunsQuerySchema>;
      const repoId = boundListRepo(ctx.principal, undefined);
      const { from, to } = resolveRunsWindow(query);
      const filename = exportFilename(query.role, query.status, query.from, query.to);
      const rows = exportRunRows({ pool: ctx.pool, principal: ctx.principal }, { repoId, status: query.status, role: query.role, from, to });
      return new RawBody(
        "text/csv; charset=utf-8",
        { "Content-Disposition": `attachment; filename="${filename}"` },
        exportRunsBody(rows, windowDescription(query.from, query.to)),
      );
    },
  },
  {
    method: "GET",
    path: "/api/v1/runs/{id}",
    operationId: "getRun",
    summary: "A single run the caller's account owns",
    principals: ["session", "token"],
    tokens: ["api", "delegation"],
    minRole: "member",
    scope: "read",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: runIdParamsSchema,
    responseSchema: runResponseSchema,
    async handler(ctx, input) {
      await assertBoundRepo(ctx, { runId: input.params.id! });
      return getRun({ pool: ctx.pool, principal: ctx.principal }, input.params.id!);
    },
  },
];

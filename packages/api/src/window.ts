import { ApiError } from "./errors.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// "ISO 8601 with an offset": a full date-time, a literal "Z" or a numeric
// +hh:mm/-hh:mm offset -- never a bare, offset-less local time. Extracted
// from `stats.ts`'s own `resolveWindow`, which keeps refusing a bare date
// exactly as before; `resolveRunsWindow` below widens one instead of
// refusing it.
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The strict bound parser `GET /api/v1/stats`'s `resolveWindow` has always used: a malformed or offsetless `from`/
 * `to` is 422 `invalid_request`, naming the field. Shared with this module's own `resolveRunsWindow`, which falls
 * back to this for anything that isn't a bare date.
 */
export function parseTimestamp(raw: string, path: "from" | "to"): Date {
  if (!ISO_OFFSET_RE.test(raw)) {
    throw new ApiError(422, "invalid_request", `${path} must be an ISO 8601 timestamp with an offset, got: ${raw}`, [
      { path, code: "invalid_string" },
    ]);
  }
  const value = new Date(raw);
  if (Number.isNaN(value.getTime())) {
    throw new ApiError(422, "invalid_request", `${path} is not a valid timestamp: ${raw}`, [
      { path, code: "invalid_string" },
    ]);
  }
  return value;
}

/** `from` at or after `to`, compared as resolved instants -- `GET /api/v1/stats` and the runs window both throw this the same way. */
export function checkWindowOrder(from: Date, to: Date): void {
  if (from.getTime() >= to.getTime()) {
    throw new ApiError(422, "invalid_window", "from must be earlier than to");
  }
}

/**
 * `GET /api/v1/runs` and `/api/v1/runs/export`'s own window. A bare `YYYY-MM-DD` widens to that whole UTC day --
 * `from` resolves to its start, `to` resolves to the start of the NEXT day -- so a date-only `to` covers through
 * the end of the picked day while the SQL comparison stays a plain, strictly-exclusive `<`. A full offset
 * timestamp is used exactly as written. Unlike `resolveWindow` below, there is no default and no span cap: a full
 * year is accepted, and `from=2026-12-15&to=2026-12-15` is a valid one-day window because the widened `to`
 * (2026-12-16T00:00:00.000Z) is strictly later than the widened `from` (2026-12-15T00:00:00.000Z).
 */
function parseRunsBound(raw: string, path: "from" | "to"): Date {
  if (DATE_ONLY_RE.test(raw)) {
    const value = new Date(`${raw}T00:00:00.000Z`);
    if (Number.isNaN(value.getTime())) {
      throw new ApiError(422, "invalid_request", `${path} is not a valid date: ${raw}`, [
        { path, code: "invalid_string" },
      ]);
    }
    return path === "to" ? new Date(value.getTime() + DAY_MS) : value;
  }
  return parseTimestamp(raw, path);
}

/** Neither value given -> `{}`, so the caller adds no predicate at all. Either value malformed -> 422 `invalid_request`; a resolved `from` at or after a resolved `to` -> 422 `invalid_window`. */
export function resolveRunsWindow(query: { from?: string; to?: string }): { from?: Date; to?: Date } {
  const from = query.from !== undefined ? parseRunsBound(query.from, "from") : undefined;
  const to = query.to !== undefined ? parseRunsBound(query.to, "to") : undefined;
  if (from !== undefined && to !== undefined) checkWindowOrder(from, to);
  return { from, to };
}

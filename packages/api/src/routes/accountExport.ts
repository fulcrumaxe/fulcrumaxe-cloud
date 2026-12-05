import { z } from "zod";
import { ExportTooLargeError, ReauthRequiredError, RateLimitedError } from "../errors.js";
import { RawBody, type RouteEntry } from "../registry.js";
import { EXPORT_CAP_BYTES, chargeAndAuditExport, estimateExportBytes, exportChunks, EXPORT_MAX_SESSION_AGE_MS } from "../account/export.js";
import { accountDeps } from "./account.js";

/** One export per person at a time. Entries expire, so a download that never starts cannot block the person for good. */
const IN_FLIGHT_TTL_MS = 15 * 60 * 1000;
const inFlight = new Map<string, number>();

/** Test seam: the clock the in-flight guard and the file's `exported_at` read. */
export const accountExportDeps = { now: (): number => Date.now() };

/**
 * PH-3.13 H6a (D#454 item 6): `POST /api/v1/account/export`, the account's data as one JSON download.
 *
 * Owner or admin, session only (a token is 403 `session_required`), and the sign-in must be under 15 minutes old (else 403
 * `reauth_required`; nothing is counted). The rows are read as the person through the tenant role, from the one manifest in
 * `account/manifest.ts`. The body is never logged and the response is `no-store`.
 *
 * Served by its own route file (apps/web/app/api/v1/account/export/route.ts) because the catch-all's 30 second limit is too short for a
 * large account; the registry entry here is the same either way.
 */
export const accountExportRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/account/export",
    operationId: "exportAccountData",
    summary: "Download the account's data as JSON",
    description:
      "Owner or admin, session only; a token is 403 `session_required`. The session must have signed in within the last 15 minutes, else 403 `reauth_required`. " +
      "At most 1 export per 10 minutes and 5 per day per account (429 `rate_limited`), and one at a time per person. A file over 25 MB is refused with 413 `export_too_large` before anything is counted. " +
      "Each export writes an `account.export` audit row. The file holds settings, members (sign-in name and role), repos, discussions, work items, runs and run events, usage, this account's audit log and connection metadata; it never holds a key, token, hash, invitee email or anything of another account.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    responseSchema: z.string(),
    rawResponse: {
      contentType: "application/json",
      description: "One JSON object: `{ format_version, exported_at, account_id, tables: { <name>: [rows] } }`.",
      headers: { "Content-Disposition": 'attachment; filename="account-data.json"' },
    },
    async handler(ctx) {
      const { accountId, userId, sessionStartMs } = ctx.principal;
      const now = accountExportDeps.now();
      if (sessionStartMs === undefined || now - sessionStartMs > EXPORT_MAX_SESSION_AGE_MS) throw new ReauthRequiredError("sign in again to download your data");
      const started = inFlight.get(userId);
      if (started !== undefined && now - started < IN_FLIGHT_TTL_MS) throw new RateLimitedError(60, "an export is already running");
      inFlight.set(userId, now);
      try {
        const estimate = await estimateExportBytes(ctx.pool, accountId, userId);
        if (estimate > EXPORT_CAP_BYTES) throw new ExportTooLargeError();
        await chargeAndAuditExport(accountDeps.getPlatformOpsPool(), ctx.pool, accountId, userId, estimate);
      } catch (err) {
        inFlight.delete(userId);
        throw err;
      }
      async function* body(): AsyncGenerator<string> {
        try {
          yield* exportChunks(ctx.pool, accountId, userId, new Date(now));
        } finally {
          inFlight.delete(userId);
        }
      }
      return new RawBody("application/json", { "Content-Disposition": 'attachment; filename="account-data.json"' }, body());
    },
  },
];

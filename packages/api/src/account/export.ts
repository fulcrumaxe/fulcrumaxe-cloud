import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { listAuditLog } from "@fx/core/src/audit/read.js";
import { ExportTooLargeError, RateLimitedError } from "../errors.js";
import { EXPORT_MANIFEST, type ExportEntry } from "./manifest.js";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

/** Plain statements about what the file leaves out, in the file itself. */
export const EXPORT_NOTES = { wallpapers: "Generated wallpaper images are not in this file (they are large). Each one's description and size are listed under `wallpapers`; the images themselves can be downloaded from your wallpaper library in the workspace.", licences: "The licence texts of your own servers are not in this file. An owner of the account finds the text for each server with the licences, in Machines." } as const;
/** D#454 Q6 (owner-accepted): one JSON file, streamed, at most 25 MB, run events included. */
export const EXPORT_CAP_BYTES = 25 * 1024 * 1024;
export const EXPORT_FORMAT_VERSION = 1;
const BATCH_ROWS = 500;

/** The sign-in must be this recent (D#454 SE6). */
export const EXPORT_MAX_SESSION_AGE_MS = 15 * 60 * 1000;
/** 1 export per 10 minutes and 5 per day per account (D#454 section 3). Counted from the audit rows, so there is no second record to drift. */
const EXPORT_WINDOWS = [{ seconds: 600, limit: 1 }, { seconds: 86_400, limit: 5 }] as const;

const key = (e: ExportEntry): string => `(${e.orderBy})::text COLLATE "C"`;
const select = (e: ExportEntry): string => `SELECT ${e.columns.join(", ")} FROM ${e.from} WHERE ${e.accountColumn} = $1`;

/**
 * An upper-ish estimate of the file's size from the rows' stored size, read as the caller (RLS applies). Taken before anything is
 * counted or streamed, so an account that is too big is told `export_too_large` instead of getting a file cut off half way.
 */
export async function estimateExportBytes(pool: Pool, accountId: string, userId: string): Promise<number> {
  return withTenant(pool, accountId, userId, async (client) => {
    let total = 0;
    // The audit trail is not sized here (it is read through the tenant read function, not by SQL); the running total below still stops it.
    for (const e of EXPORT_MANIFEST.filter((x) => !x.audit)) {
      const { rows } = await client.query<{ n: string }>(`SELECT COALESCE(sum(octet_length(row_to_json(t)::text)), 0)::text AS n FROM (${select(e)}) t`, [accountId]);
      total += Number(rows[0]!.n);
    }
    return total;
  });
}

/**
 * Charges the account's export allowance and writes the `account.export` audit row, behind an advisory lock on the account held by
 * the platform_ops transaction that writes the row, so two simultaneous requests cannot both pass. The earlier exports are counted
 * through `listAuditLog` (the tenant read function, as the person), newest first until a row is older than a day; the clock is the
 * database's. The definer function re-checks that the user is an owner or admin of the account. Nothing but the format version and
 * the size estimate goes into the row.
 */
export async function chargeAndAuditExport(platformOps: Pool, appUser: Pool, accountId: string, userId: string, estimatedBytes: number): Promise<void> {
  const client = await platformOps.connect();
  try {
    await client.query("BEGIN");
    await markVerifyTransaction(client);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`account-export:${accountId}`]);
    const nowMs = Number((await client.query<{ ms: string }>("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS ms")).rows[0]!.ms);
    const ages: number[] = [];
    let cursor: { createdAt: string; id: string } | undefined;
    for (;;) {
      const page = await listAuditLog({ pool: appUser, principal: { accountId, userId } }, { limit: 200, cursor });
      let reachedOld = false;
      for (const item of page.data) {
        const age = (nowMs - Date.parse(item.created_at)) / 1000;
        if (age >= EXPORT_WINDOWS[1].seconds) { reachedOld = true; break; }
        if (item.action === "account.export") ages.push(age);
      }
      if (reachedOld || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    for (const w of EXPORT_WINDOWS) {
      const inWindow = ages.filter((a) => a < w.seconds);
      if (inWindow.length >= w.limit) throw new RateLimitedError(Math.max(1, Math.ceil(w.seconds - inWindow[w.limit - 1]!)));
    }
    await client.query("SELECT audit_write_account_action($1, $2, 'account.export', $3::jsonb)", [
      accountId,
      userId,
      JSON.stringify({ format_version: EXPORT_FORMAT_VERSION, estimated_bytes: estimatedBytes }),
    ]);
    await client.query("COMMIT");
    client.release();
  } catch (err) {
    // A failed ROLLBACK leaves the connection in an unknown state: hand it back as broken so the pool drops it.
    const rolledBack = await client.query("ROLLBACK").then(() => true, () => false);
    client.release(rolledBack ? undefined : (err as Error));
    throw err;
  }
}

/**
 * The file, as it is produced: one JSON object, tables in manifest order, each read in key-ordered batches as the caller through
 * `withTenant` (the `app_user` role; never `platform_ops`). Each batch is its own short transaction, so a long export holds no
 * connection between batches. A running total stops the stream with `export_too_large` if the file passes the cap anyway (rows
 * added after the estimate); the download then fails instead of ending as a file that looks whole.
 */
export async function* exportChunks(pool: Pool, accountId: string, userId: string, now: Date, capBytes = EXPORT_CAP_BYTES): AsyncGenerator<string> {
  let bytes = 0;
  const emit = (text: string): string => {
    bytes += Buffer.byteLength(text);
    if (bytes > capBytes) throw new ExportTooLargeError();
    return text;
  };
  yield emit(`{"format_version":${EXPORT_FORMAT_VERSION},"exported_at":${JSON.stringify(now.toISOString())},"account_id":${JSON.stringify(accountId)},"notes":${JSON.stringify(EXPORT_NOTES)},"tables":{`);
  for (const [i, e] of EXPORT_MANIFEST.entries()) {
    yield emit(`${i === 0 ? "" : ","}${JSON.stringify(e.key)}:[`);
    if (e.audit) {
      let firstAudit = true;
      let cursor: { createdAt: string; id: string } | undefined;
      do {
        const page = await listAuditLog({ pool, principal: { accountId, userId } }, { limit: 200, cursor });
        for (const item of page.data) {
          yield emit(`${firstAudit ? "" : ","}${JSON.stringify(item)}`);
          firstAudit = false;
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      yield emit("]");
      continue;
    }
    let after = "";
    let first = true;
    for (;;) {
      const rows = await withTenant(pool, accountId, userId, async (client) => {
        const sql = `SELECT ${e.columns.join(", ")}, ${key(e)} AS __k FROM ${e.from} WHERE ${e.accountColumn} = $1 AND ${key(e)} > $2 ORDER BY __k LIMIT $3`;
        return (await client.query<Record<string, unknown>>(sql, [accountId, after, BATCH_ROWS])).rows;
      });
      for (const { __k, ...row } of rows) {
        void __k;
        yield emit(`${first ? "" : ","}${JSON.stringify(row)}`);
        first = false;
      }
      if (rows.length < BATCH_ROWS) break;
      after = String(rows[rows.length - 1]!.__k);
    }
    yield emit("]");
  }
  yield emit("}}");
}

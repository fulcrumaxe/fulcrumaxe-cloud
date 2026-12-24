import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { MACHINE_JOB_MAX_LIFE_S, type AppBackendJob } from "@fulcrumaxe/runner-protocol";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

/**
 * Forge workspace apps FA-03c-3b: the sweep that stops, then removes, the backend of an app that was uninstalled or deleted. Migration 1177 leaves the backend row as a tombstone (no install row, wanting stopped or deleted, at a higher
 * generation); this pass makes sure a signed stop or delete job exists for each one and removes the tombstone once the assigned runner reported stopped after it was made, or after 30 days.
 *
 * It runs on the platform_ops pool, one account at a time (the three definers of 1177 refuse any session whose account differs from the one they are asked about, and refuse a person's or a runner's session). Accounts are read from
 * `accounts`, the one table the login can list; a cursor kept across passes lets a time budget cut a pass short without starving the accounts at the end of the list. The job is signed here, with the worker's own signer; the
 * api package has no part in it and holds no key. For each tombstone with no current job it first tries the removal (the stopped report may already be in), and only if that says no does it sign and record a job, which replaces a
 * waiting one. A tombstone with a current job is not listed again until the job ends or expires, so a removal can follow its report by up to one job lifetime.
 *
 * Without a signer the pass still removes (aged and stopped-report removals need no key) and counts what it could not issue as `unsigned`; one line at construction says signing is unavailable.
 *
 * It never throws. Every way it can fail is a warn line with fixed fields: the account, the install, the error's class and, only when the error's message is a short snake_case token (a database refusal such as `job_mismatch`), that
 * token as `code`. Never the error's text, which can carry a host, a user or a key. The summary, the failed-delete line and the aged line are written on EVERY way out of a pass, including the one a spent time budget takes.
 */
export const TOMBSTONE_ACCOUNT_PAGE = 200;
export const TOMBSTONE_DUE_LIMIT = 50;
export const TOMBSTONE_TIME_BUDGET_MS = 20_000;
const START = "00000000-0000-0000-0000-000000000000";

export interface TombstoneSweepResult {
  accounts: number;
  /** Signed stop or delete jobs recorded. */
  issued: number;
  /** Tombstones removed after a fresh stopped report from the assigned runner. */
  removed: number;
  /** Delete tombstones removed after a stopped report although the delete job FAILED: the data directory may still exist. Not a success; logged at warn as `app_backend.tombstone_delete_failed`. */
  deleteFailed: number;
  /** Tombstones removed for age, with no such report. */
  aged: number;
  /** Tombstones that needed a job this pass but the worker has no signer. */
  unsigned: number;
  failed: number;
  /** True when the time budget ended the pass early. */
  truncated: boolean;
}

export interface TombstoneSweepDeps {
  /** The platform_ops pool. */
  pool: Pick<Pool, "connect" | "query">;
  /** The worker's own signer (`signAppBackendJob`). Absent: the pass only removes. */
  sign?: ((job: AppBackendJob) => unknown) | undefined;
  warn: (line: string) => void;
  now?: () => Date;
  budgetMs?: number;
}

type Row = { o_install: string; o_runner: string; o_generation: number; o_kind: "app_backend_stop" | "app_backend_delete"; o_origin: "authored" | "marketplace" };

/** What an error may say in a log: its class, and its message only when it is one short snake_case word (the database's own refusals are). */
export function errorFields(error: unknown): { error_class: string; code?: string } {
  const e = error as { constructor?: { name?: string }; message?: unknown; code?: unknown } | null;
  const message = typeof e?.message === "string" && /^[a-z][a-z0-9_]{2,40}$/.test(e.message) ? e.message : undefined;
  const sqlstate = typeof e?.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined;
  return { error_class: typeof e?.constructor?.name === "string" ? e.constructor.name : "unknown", ...(message !== undefined ? { code: message } : sqlstate !== undefined ? { code: sqlstate } : {}) };
}

export function createTombstoneSweeper(deps: TombstoneSweepDeps): () => Promise<TombstoneSweepResult> {
  const now = deps.now ?? ((): Date => new Date());
  let cursor = START;
  if (deps.sign === undefined) deps.warn(JSON.stringify({ event: "app_backend.tombstone_signing_unavailable" }));
  /** One transaction as the worker for one account: the account is the session's, never a person or a machine. */
  const inAccount = async <T>(accountId: string, work: (q: (sql: string, args: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> => {
    const client = await deps.pool.connect();
    try {
      await client.query("BEGIN");
      await markVerifyTransaction(client);
      await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', '', true), set_config('app.runner_id', '', true)", [accountId]);
      const out = await work((sql, args) => client.query(sql, args) as never);
      await client.query("COMMIT");
      return out;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };

  return async () => {
    const out: TombstoneSweepResult = { accounts: 0, issued: 0, removed: 0, deleteFailed: 0, aged: 0, unsigned: 0, failed: 0, truncated: false };
    const began = now().getTime();
    const budget = deps.budgetMs ?? TOMBSTONE_TIME_BUDGET_MS;
    try {
      for (;;) {
        const page = (await deps.pool.query<{ id: string }>("SELECT id FROM accounts WHERE id > $1 ORDER BY id LIMIT $2", [cursor, TOMBSTONE_ACCOUNT_PAGE])).rows;
        if (page.length === 0) {
          cursor = START; // a whole cycle is done; the next pass starts again at the first account
          break;
        }
        for (const { id: accountId } of page) {
          if (now().getTime() - began > budget) {
            out.truncated = true;
            return out;
          }
          cursor = accountId;
          out.accounts++;
          await sweepAccount(accountId, out);
        }
      }
    } catch (error) {
      // fx-swallow-ok: counted and logged as fixed fields; the next pass looks again
      out.failed++;
      deps.warn(JSON.stringify({ event: "app_backend.tombstone_sweep_failed", ...errorFields(error) }));
    } finally {
      report(out);
    }
    return out;
  };

  function report(out: TombstoneSweepResult): void {
    if (out.issued + out.removed + out.deleteFailed + out.aged + out.unsigned + out.failed > 0 || out.truncated) {
      deps.warn(JSON.stringify({ event: "app_backend.tombstones", accounts: out.accounts, issued: out.issued, removed: out.removed, delete_failed: out.deleteFailed, aged: out.aged, unsigned: out.unsigned, failed: out.failed, truncated: out.truncated }));
    }
    if (out.deleteFailed > 0) deps.warn(JSON.stringify({ event: "app_backend.tombstone_delete_failed", count: out.deleteFailed }));
    if (out.aged > 0) deps.warn(JSON.stringify({ event: "app_backend.tombstone_aged", count: out.aged }));
  }

  async function sweepAccount(accountId: string, out: TombstoneSweepResult): Promise<void> {
    let due: Row[];
    try {
      due = await inAccount(accountId, async (q) => (await q("SELECT * FROM app_backend_tombstones_due($1, $2)", [accountId, TOMBSTONE_DUE_LIMIT])).rows as unknown as Row[]);
    } catch (error) {
      // fx-swallow-ok: counted and logged as fixed fields; the next pass looks at this account again
      out.failed++;
      deps.warn(JSON.stringify({ event: "app_backend.tombstone_account_failed", account_id: accountId, ...errorFields(error) }));
      return;
    }
    for (const t of due) {
      try {
        const done = await inAccount(accountId, async (q): Promise<"removed" | "removed_failed_delete" | "aged" | "issued" | "unsigned"> => {
          const why = (await q("SELECT app_backend_tombstone_remove($1, $2) AS why", [accountId, t.o_install])).rows[0]?.["why"];
          if (why === "removed" || why === "removed_failed_delete" || why === "aged") return why;
          if (deps.sign === undefined) return "unsigned";
          const issued = now();
          const expires = new Date(issued.getTime() + MACHINE_JOB_MAX_LIFE_S * 1000);
          const jobId = randomUUID();
          const common = { v: 1 as const, job_id: jobId, runner_id: t.o_runner, install_id: t.o_install, generation: t.o_generation, origin: t.o_origin, requires_engine: "any" as const, issued_at: issued.toISOString(), expires_at: expires.toISOString() };
          const job: AppBackendJob = t.o_kind === "app_backend_stop" ? { ...common, kind: "app_backend_stop", reason: "uninstall" } : { ...common, kind: "app_backend_delete" };
          await q("SELECT app_backend_tombstone_issue($1, $2, $3, $4::jsonb, $5, $6)", [accountId, jobId, t.o_install, JSON.stringify(deps.sign(job)), issued, expires]);
          return "issued";
        });
        if (done === "removed_failed_delete") out.deleteFailed++;
        else out[done]++;
      } catch (error) {
        // fx-swallow-ok: counted and logged as fixed fields; one tombstone's failure leaves the others and the next pass
        out.failed++;
        deps.warn(JSON.stringify({ event: "app_backend.tombstone_failed", account_id: accountId, install_id: t.o_install, ...errorFields(error) }));
      }
    }
  }
}

/** The pass the worker's tick runs: never throws, and the result is not discarded (a pass that failed or was cut short says so by name). */
export async function runTombstoneTick(sweep: (() => Promise<TombstoneSweepResult>) | null, warn: (line: string) => void): Promise<TombstoneSweepResult | null> {
  if (sweep === null) return null;
  try {
    const result = await sweep();
    if (result.failed > 0 || result.truncated) warn(JSON.stringify({ event: "app_backend.tombstone_pass_incomplete", failed: result.failed, truncated: result.truncated }));
    return result;
  } catch (error) {
    // fx-swallow-ok: the sweep never throws; this line is for the day it does
    warn(JSON.stringify({ event: "app_backend.tombstone_pass_threw", ...errorFields(error) }));
    return null;
  }
}

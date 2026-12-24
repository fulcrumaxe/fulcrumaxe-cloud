import type { Pool } from "pg";
import type { ExecutionRun } from "./executionTarget.js";
import { parseSandboxName, sandboxNameFor } from "./sandboxNaming.js";
import type { SandboxHandle, SandboxPort } from "./sandboxPort.js";
import { SnapshotCleanupError } from "./sandboxSnapshots.js";
import { DEFAULT_SDK_CALL_TIMEOUT_MS, SandboxPortError } from "./vercelSandboxPort.js";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

/**
 * D#2 SANDBOX-REAPER-1a (C81, amended by C82): the end-of-item pass. An executor sandbox (`ex-<account>-<repo>-<issue>`) is
 * persistent and keeps a snapshot; this pass deletes it, snapshot included, once EVERY work item that shares the name has ended.
 * Names come only from the database: `sandbox_reap_candidates_terminal` (0731) returns names that run rows recorded and whose
 * guards hold (no live run, no queued or leased run action, every sharing work item terminal, no unexpired claim; compute settled
 * for a delete). The provider's list only counts orphans, never picks a target. Before any provider call the name is re-derived
 * from the run row and a mismatch refused. A delete is claim (database) -> provider delete (no transaction open) -> done, and
 * the claim re-checks every guard. Called only by the worker facade `sweepSandboxReap`.
 *
 * REAPER-1b adds the 1-day safety net (`pass: "ephemeral"`): an `rn-` sandbox whose run ended at least a day ago and whose compute is
 * SETTLED (`sandbox_reap_candidates_ephemeral`, 0760). One whose settle is still owed is never deleted, because the settle needs the
 * stopped sandbox to measure it; it is reported (`sandbox_unsettled_stale`). It also adds the inventory (`sandboxInventory`): the
 * provider's list joined to run rows, written per account by a definer, with the alerts of C81 criterion 15. The kill switch
 * (`off`) lives in the cron handler; this module has no `off` mode and is never called when the switch is off.
 */

/** Provider calls a candidate takes: a state read, then a delete (2 in all; removing its saved copies is bounded inside the delete) or a stop (the stop path makes up to 3). */
const CALLS_STATE_AND_DELETE = 2;
const CALLS_STOP = 3;
/** The longest one candidate can take: a state read and the slowest action, each bounded by one SDK call timeout. */
export const REAP_CANDIDATE_WORST_CASE_MS = 5 * DEFAULT_SDK_CALL_TIMEOUT_MS;
const BATCH = 50;
const MAX_BATCHES = 20;
const ORPHAN_SCAN_MAX_PAGES = 10;
/** A run that ended less than this long ago may still be winding its sandbox down: a still-running sandbox is left alone. */
export const STRAY_RUNNING_GRACE_MS = 10 * 60_000;

export type SandboxReapPass = "terminal" | "ephemeral" | "idle";
export type SandboxReapMode = "dry_run" | "on";

export interface SweepSandboxReapInput {
  pass: SandboxReapPass;
  mode: SandboxReapMode;
  /** Epoch milliseconds; the clock the stray-running grace is measured against. */
  now: number;
  /** The name the previous pass stopped after, or null to start over. */
  cursor: string | null;
  maxCalls: number;
  timeBudgetMs: number;
}

export interface SweepSandboxReapResult {
  cursor: string | null;
  /** True when the pass reached the end of the list (the cursor is then null). */
  wrapped: boolean;
  callsUsed: number;
  deleted: number;
  stopped: number;
  skipped: number;
  candidates: { accountId: string; sandboxName: string; reason: string }[];
  /** Fixed codes, each at most once. */
  alerts: string[];
  /** Listed `ex-` sandboxes that no run row of this database mentions: counted, never touched. */
  orphans: number;
}

export interface SandboxReapDeps {
  /** The runner login's pool. */
  pool: Pool;
  port: SandboxPort;
  /** `SandboxTarget.stopStraySandbox`: false when a newer live run owns the name. */
  stopStray: (run: ExecutionRun) => Promise<boolean>;
  clock?: () => number;
  log?: (line: string) => void;
}

interface CandidateRow {
  account_id: string;
  run_id: string;
  sandbox_name: string;
  reason: string;
}

interface RunRow {
  id: string;
  account_id: string;
  role: string;
  sandbox_name: string | null;
  dispatch_repo_id: string | null;
  dispatch_pr_number: string | null;
  ended_at: Date | null;
}

export async function sweepSandboxReap(deps: SandboxReapDeps, input: SweepSandboxReapInput): Promise<SweepSandboxReapResult> {
  validate(input);
  const listCandidates = `${{ terminal: "sandbox_reap_candidates_terminal", ephemeral: "sandbox_reap_candidates_ephemeral", idle: "sandbox_reap_candidates_idle" }[input.pass]}($1, $2${input.pass === "idle" ? ", $3" : ""})`;
  const clock = deps.clock ?? (() => performance.now());
  const log = deps.log ?? ((line: string) => console.log(line));
  const started = clock();
  const result: SweepSandboxReapResult = { cursor: input.cursor, wrapped: false, callsUsed: 0, deleted: 0, stopped: 0, skipped: 0, candidates: [], alerts: [], orphans: 0 };
  const alert = (code: string): void => {
    if (!result.alerts.includes(code)) result.alerts.push(code);
  };
  const left = (): number => input.maxCalls - result.callsUsed;
  // Stop starting a candidate once the time that is left may not cover one. The reserve is the worst case (a state read and an action,
  // each at its SDK timeout) but never more than half the budget: the reconcile job budget (60 s) is under that worst case, and
  // a reserve above the whole budget would stop the pass before its first candidate. A candidate cut off by the job's own deadline
  // loses nothing: its claim expires and the next pass finishes it.
  const reserveMs = Math.min(REAP_CANDIDATE_WORST_CASE_MS, input.timeBudgetMs / 2);
  const outOfTime = (): boolean => clock() - started + reserveMs > input.timeBudgetMs;

  // First, on a small budget of its own: at the end of a full pass there would be no time or calls left for it.
  if (input.pass === "ephemeral") await reapLeftoverSnapshots(deps, input, alert);

  let stop = false;
  for (let batch = 0; batch < MAX_BATCHES && !stop; batch++) {
    if (batch > 0 && outOfTime()) break;
    const { rows } = await deps.pool.query<CandidateRow>(`SELECT account_id, run_id, sandbox_name, reason FROM ${listCandidates}`, input.pass === "idle" ? [BATCH, result.cursor, SANDBOX_IDLE_CAP_PER_ACCOUNT] : [BATCH, result.cursor]);
    for (const row of rows) {
      if (input.mode === "dry_run") {
        // Computes and reports; no provider call, no claim.
        log(JSON.stringify({ event: "sandbox_reap.candidate", name: row.sandbox_name, reason: row.reason, account_id: row.account_id }));
        result.candidates.push({ accountId: row.account_id, sandboxName: row.sandbox_name, reason: row.reason });
        result.cursor = row.sandbox_name;
        continue;
      }
      if (left() < CALLS_STATE_AND_DELETE || outOfTime()) {
        stop = true;
        break;
      }
      if (!(await reapOne(deps, input, row, result, alert, left))) {
        stop = true;
        break;
      }
      result.candidates.push({ accountId: row.account_id, sandboxName: row.sandbox_name, reason: row.reason });
      result.cursor = row.sandbox_name;
    }
    if (!stop && rows.length < BATCH) {
      result.wrapped = true;
      result.cursor = null;
      break;
    }
  }

  // What is left of the budget counts orphans (read only). A pass that used it all counts none.
  await countOrphans(deps, input.pass === "ephemeral" ? "rn-" : "ex-", result, alert, left);
  if (input.pass === "ephemeral") await reapPublishOrphans(deps, input, result, alert, left);
  return result;
}

/** Leftover copies one daily pass tries. */
export const LEFTOVER_SNAPSHOT_BATCH = 50;

/**
 * Copies a replacement left behind, proven then to be that sandbox's own (migration 1250). Its time is a quarter of the pass's, and its calls are not counted
 * against the pass's. In dry_run nothing is read or removed.
 */
async function reapLeftoverSnapshots(deps: SandboxReapDeps, input: SweepSandboxReapInput, alert: (code: string) => void): Promise<void> {
  if (!deps.port.deleteLeftoverSnapshots || input.mode !== "on") return;
  const { rows } = await deps.pool.query<{ sandbox_name: string; snapshot_id: string }>("SELECT sandbox_name, snapshot_id FROM sandbox_leftover_due($1)", [LEFTOVER_SNAPSHOT_BATCH]);
  if (rows.length === 0) return;
  let done: { gone: string[]; failed: number; untried?: number };
  try {
    done = await deps.port.deleteLeftoverSnapshots(rows.map((r) => r.snapshot_id), { budgetMs: input.timeBudgetMs / 4 });
  } catch {
    // fx-swallow-ok: alerted; the copies stay on the list for the next pass
    alert("sandbox_snapshots_not_deleted");
    return;
  }
  // Also when the time ran out before anything was done: a list that never gets shorter must not be silent.
  if (done.failed > 0 || (done.gone.length === 0 && (done.untried ?? 0) > 0)) alert("sandbox_snapshots_not_deleted");
  const gone = new Set(done.gone);
  for (const name of new Set(rows.map((r) => r.sandbox_name))) {
    const ids = rows.filter((r) => r.sandbox_name === name && gone.has(r.snapshot_id)).map((r) => r.snapshot_id);
    if (ids.length > 0) await deps.pool.query("SELECT sandbox_snapshots_note($1, $2::text[], NULL, NULL)", [name, ids]);
  }
}

/** A listed publish sandbox that is this young is never an orphan: the same grace sandbox_reap_publish_status gives an attempt with no run yet. */
export const PUBLISH_ORPHAN_GRACE_MS = 60 * 60_000;
const NIL_ACCOUNT = "00000000-0000-0000-0000-000000000000";

/**
 * Publish sandboxes ("pp-<attempt id>") that no attempt row and no run row mention have no account, so no sandbox_reaps row can hold
 * them. The provider's list is their only source: each listed name is asked of `sandbox_reap_publish_status` (a name any account owns
 * answers `live`, `terminal` or `refused`, never `orphan`), counted, and deleted when it is older than the grace by the provider's own
 * created time. In dry_run nothing is deleted. Each delete is logged with the name only.
 */
async function reapPublishOrphans(deps: SandboxReapDeps, input: SweepSandboxReapInput, result: SweepSandboxReapResult, alert: (code: string) => void, left: () => number): Promise<void> {
  if (!deps.port.listSandboxes) return;
  const log = deps.log ?? ((line: string) => console.log(line));
  let cursor: string | undefined;
  for (let page = 0; page < ORPHAN_SCAN_MAX_PAGES && left() >= 1; page++) {
    let listed;
    try {
      listed = await deps.port.listSandboxes({ prefix: "pp-", ...(cursor !== undefined && { cursor }) });
    } catch {
      // fx-swallow-ok: the scan is best effort; a failed list changes no decision and the next pass scans again
      result.callsUsed++;
      return;
    }
    result.callsUsed++;
    for (const s of listed.sandboxes) {
      if (!/^pp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s.name)) continue;
      const status = (await deps.pool.query<{ v: string }>("SELECT sandbox_reap_publish_status($1, $2) AS v", [NIL_ACCOUNT, s.name])).rows[0]?.v;
      if (status !== "orphan") continue;
      result.orphans++;
      alert("sandbox_orphan_found");
      if (input.mode !== "on" || !Number.isFinite(s.createdAt) || input.now - s.createdAt <= PUBLISH_ORPHAN_GRACE_MS || left() < 1) continue;
      result.callsUsed++;
      try {
        await deps.port.deleteSandbox({ runId: "publish-orphan", sandboxName: s.name }, { deleteSnapshots: true });
      } catch (err) {
        // fx-swallow-ok: a gone sandbox (404/410) is done; any other failure leaves it for the next pass
        const status2 = (err as { status?: unknown } | null)?.status;
        if (err instanceof SnapshotCleanupError) alert("sandbox_snapshots_not_deleted");
        if (status2 !== 404 && status2 !== 410) continue;
      }
      result.deleted++;
      log(JSON.stringify({ event: "sandbox_reap.publish_orphan_deleted", name: s.name }));
    }
    if (listed.next === null) break;
    cursor = listed.next;
  }
}

/** Handles one candidate; false when the budget cannot cover its next step (the candidate stays for the next pass). */
async function reapOne(deps: SandboxReapDeps, input: SweepSandboxReapInput, row: CandidateRow, result: SweepSandboxReapResult, alert: (code: string) => void, left: () => number): Promise<boolean> {
  const sql = (text: string, ...params: unknown[]) => deps.pool.query<{ v: string }>(text, params);
  const skip = (): true => {
    result.skipped++;
    return true;
  };
  const run = await readRun(deps.pool, row.account_id, row.run_id);
  // Tenant binding: the recorded name must be exactly what this run row derives, and the row must be the candidate's own.
  // A publish sandbox ("pp-<attempt id>") is named by its attempt row, not by anything on the run row, so `nameOf` cannot derive it:
  // its name is checked against the attempt instead (below).
  const publish = row.sandbox_name.startsWith("pp-");
  if (run === null || run.id !== row.run_id || run.accountId !== row.account_id || run.sandboxName !== row.sandbox_name || (!publish && nameOf(run) !== row.sandbox_name)) {
    if (run !== null) {
      alert("sandbox_name_mismatch");
      (deps.log ?? console.log)(JSON.stringify({ event: "sandbox_reap.name_mismatch", account_id: row.account_id, run_id: row.run_id }));
    }
    return skip();
  }
  if (publish) {
    // Only an attempt that has ended (or has no row at all) frees its sandbox; a live attempt, another account's, or any doubt leaves it alone.
    const status = (await sql("SELECT sandbox_reap_publish_status($1, $2) AS v", row.account_id, row.sandbox_name)).rows[0]?.v;
    if (status !== "terminal" && status !== "orphan") return skip();
  }
  const handle: SandboxHandle = { runId: run.id, sandboxName: row.sandbox_name };
  const state = deps.port.sandboxState ? await deps.port.sandboxState(handle) : "unknown";
  result.callsUsed++;
  if (state === "unknown") return skip();
  if (state === "running") {
    // A publish sandbox is stopped by its recorded name or not at all: `stopStray` derives an "rn-" name from the run's role, which is not
    // this sandbox. Left running, it is looked at again on the next pass.
    if (publish) return skip();
    // Ended, yet the provider shows it running: stop it (the target's ownership test applies), delete it on a later pass.
    if (run.endedAt === null || input.now - run.endedAt.getTime() < STRAY_RUNNING_GRACE_MS) return skip();
    if (left() < CALLS_STOP) return false;
    result.callsUsed += CALLS_STOP;
    if (await deps.stopStray(run.run).catch(() => false)) result.stopped++;
    else result.skipped++;
    return true;
  }
  // A name whose compute settle is still owed (`terminal_unsettled`, `ephemeral_unsettled`) is never deleted: the settle needs the
  // stopped sandbox. An ephemeral one that is still at the provider a day after its run ended is reported; one the provider no
  // longer has is nothing to report.
  if (row.reason !== "terminal" && row.reason !== "ephemeral" && row.reason !== "idle" && row.reason !== "cap") {
    if (row.reason === "ephemeral_unsettled" && state === "stopped") alert("sandbox_unsettled_stale");
    return skip();
  }
  // "stopped" or "gone": claim (database), then the provider delete with no transaction open, then done.
  const claim =
    row.reason === "terminal" ? await sql("SELECT sandbox_reap_claim($1, 'terminal') AS v", row.sandbox_name)
    : row.reason === "ephemeral" ? await sql("SELECT sandbox_reap_claim_ephemeral($1) AS v", row.sandbox_name)
    : await sql("SELECT sandbox_reap_claim_idle($1, $2, $3) AS v", row.sandbox_name, row.reason, SANDBOX_IDLE_CAP_PER_ACCOUNT);
  if (claim.rows[0]?.v !== "claimed") return skip();
  if (state === "stopped") {
    result.callsUsed++;
    try {
      await deps.port.deleteSandbox(handle, { deleteSnapshots: true });
    } catch (err) {
      // fx-swallow-ok: the failure is classified by its status below (done, left to expire, or closed as skipped); none is dropped unseen
      const status = (err as { status?: unknown } | null)?.status;
      // Its saved copies could not all be removed, or the sandbox after them. With no delete sent the claim is released at once, so that the item can go on; a
      // delete that was sent can still land, so then the claim is left to expire. The next pass starts again either way.
      if (err instanceof SnapshotCleanupError) {
        alert("sandbox_snapshots_not_deleted");
        if (!err.sent) await sql("SELECT sandbox_reap_done($1, 'skipped')", row.sandbox_name);
        return skip();
      }
      if (typeof status === "number" && (status === 429 || status >= 500)) return skip(); // the claim is left to expire; the next pass tries again
      if (status !== 404 && status !== 410) {
        await sql("SELECT sandbox_reap_done($1, 'skipped')", row.sandbox_name);
        return skip();
      }
    }
  }
  await sql("SELECT sandbox_reap_done($1, 'deleted')", row.sandbox_name);
  result.deleted++;
  return true;
}

/** Counts listed sandboxes under `prefix` (the pass's own) that no run row mentions. Reads at most the pages the remaining budget allows. */
async function countOrphans(deps: SandboxReapDeps, prefix: "ex-" | "rn-", result: SweepSandboxReapResult, alert: (code: string) => void, left: () => number): Promise<void> {
  if (!deps.port.listSandboxes) return;
  let cursor: string | undefined;
  for (let page = 0; page < ORPHAN_SCAN_MAX_PAGES && left() >= 1; page++) {
    let listed;
    try {
      listed = await deps.port.listSandboxes({ prefix, ...(cursor !== undefined && { cursor }) });
    } catch {
      // fx-swallow-ok: the orphan count is a report; a failed list changes no decision and the next pass counts again
      result.callsUsed++;
      return;
    }
    result.callsUsed++;
    // Ours by shape only: a listed name that is not of this pass's kind is neither counted nor sent to the database.
    const kind = prefix === "ex-" ? "executor" : "ephemeral";
    const names = listed.sandboxes.map((s) => s.name).filter((n) => parseSandboxName(n)?.kind === kind);
    for (let i = 0; i < names.length; i += 200) {
      const unknown = (await deps.pool.query<{ v: string[] }>("SELECT sandbox_reap_unknown_names($1::text[]) AS v", [names.slice(i, i + 200)])).rows[0]?.v ?? [];
      result.orphans += unknown.length;
    }
    if (listed.next === null) break;
    cursor = listed.next;
  }
  if (result.orphans > 0) alert("sandbox_orphan_found");
}

function validate(input: SweepSandboxReapInput): void {
  const problem =
    !["terminal", "ephemeral", "idle"].includes(input.pass) ? "pass must be terminal, ephemeral or idle"
    : !["dry_run", "on"].includes(input.mode) ? "mode must be dry_run or on"
    : !Number.isFinite(input.now) ? "now must be a number"
    : input.cursor !== null && !(typeof input.cursor === "string" && (input.pass === "ephemeral" ? /^(rn|pp)-[A-Za-z0-9._-]{1,200}$/ : /^ex-[A-Za-z0-9._-]{1,200}$/).test(input.cursor)) ? "cursor must be null or a sandbox name of the pass's own kind"
    : !Number.isSafeInteger(input.maxCalls) || input.maxCalls < 0 || input.maxCalls > 10_000 ? "maxCalls must be an integer from 0 to 10000"
    : !Number.isFinite(input.timeBudgetMs) || input.timeBudgetMs <= 0 ? "timeBudgetMs must be positive"
    : undefined;
  if (problem !== undefined) throw new TypeError(`sweepSandboxReap: ${problem}`);
}

/** The name `sandboxNameFor` builds from the run row's own fields, or null when the row cannot name a sandbox. */
function nameOf(r: RunRead): string | null {
  try {
    return sandboxNameFor({ role: r.run.role, runId: r.run.id, accountId: r.run.accountId, repoId: r.run.repoId, pr: r.run.pr });
  } catch {
    // fx-swallow-ok: a row that cannot name a sandbox has no derived name; the caller skips it and reports the mismatch
    return null;
  }
}

interface RunRead {
  id: string;
  accountId: string;
  sandboxName: string | null;
  endedAt: Date | null;
  run: ExecutionRun;
}

/** Reads the candidate's run row under its own tenant context. */
async function readRun(pool: Pool, accountId: string, runId: string): Promise<RunRead | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await markVerifyTransaction(client);
    await client.query("SELECT set_config($1, $2, true)", ["app.account_id", accountId]);
    const { rows } = await client.query<RunRow>(
      `SELECT id, account_id, role, sandbox_name, dispatch_repo_id, dispatch_pr_number::text AS dispatch_pr_number, ended_at
         FROM agent_runs WHERE account_id = $1 AND id = $2`,
      [accountId, runId],
    );
    await client.query("COMMIT");
    const r = rows[0];
    if (!r) return null;
    const pr = r.dispatch_pr_number === null ? undefined : Number(r.dispatch_pr_number);
    const run: ExecutionRun = { id: r.id, accountId: r.account_id, role: r.role as ExecutionRun["role"], product: "team", repoId: r.dispatch_repo_id ?? undefined, pr, roleCard: "", prompt: "", model: "", capUsd: 0, spend: { plan: "starter" } };
    return { id: r.id, accountId: r.account_id, sandboxName: r.sandbox_name, endedAt: r.ended_at, run };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.query("RESET app.account_id").catch(() => {});
    client.release();
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The inventory (C81 criterion 14, C82 section 2): the provider's list joined to run rows, one row per account, derived afresh.
// ---------------------------------------------------------------------------------------------------------------------------

/** C81 section 3.3: an account may hold this many idle executor sandboxes; the inventory alerts past it. A constant, not a setting. */
export const SANDBOX_IDLE_CAP_PER_ACCOUNT = 20;
/** C81 criterion 15: more named `ex-` plus `rn-` sandboxes than this in the project raises `sandbox_total_high`. */
export const SANDBOX_TOTAL_HIGH = 1000;
/** Pages read per prefix. A list that is longer than this is incomplete and writes no inventory (the previous rows stand). */
export const INVENTORY_MAX_PAGES_PER_PREFIX = 100;
/** The most names the writer definer takes in one call (it refuses more). */
const INVENTORY_MAX_NAMES = 20_000;

export interface SandboxInventoryDeps {
  /** The runner login's pool. */
  pool: Pool;
  port: SandboxPort;
  log?: (line: string) => void;
}

export interface SandboxInventoryInput {
  /** Epoch milliseconds; the facade takes it as a clock input and does not use it to decide anything. */
  now: number;
  /** The most provider list calls this run may make; none given means only the page cap bounds it. The job passes what its budget has left. */
  maxCalls?: number;
}

export interface SandboxInventoryResult {
  /** Account rows written (0 when the list was incomplete and nothing was written). */
  accounts: number;
  /** Project-wide counts of the named sandboxes the provider listed, orphans included. */
  live: number;
  stoppedExecutor: number;
  stoppedEphemeral: number;
  /** Listed sandboxes whose name no run row of exactly one account owns: counted, never written, never touched. */
  orphans: number;
  /** Fixed codes, each at most once. */
  alerts: string[];
  /** Provider list calls made, for the job to charge against its budget. */
  callsUsed: number;
}

/** The provider's statuses folded to the two the inventory counts: a stopped, failed or aborted sandbox is stopped, any other is live. */
function inventoryStateOf(status: string): "live" | "stopped" {
  return status === "stopped" || status === "failed" || status === "aborted" ? "stopped" : "live";
}

/** A failed inventory pass, carrying a fixed code so the reconcile report names the class instead of `other`. */
export class SandboxInventoryError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusClass: string,
  ) {
    super(`sandbox inventory failed: ${code}`);
    this.name = "SandboxInventoryError";
  }
}

/** The HTTP status folded to its class: "4xx", "5xx", or "none" when no status came back. */
function statusClassOf(status: unknown): string {
  if (typeof status === "number" && status >= 400 && status < 500) return "4xx";
  if (typeof status === "number" && status >= 500 && status < 600) return "5xx";
  return "none";
}

/** The code for a failed provider list: one per real failure class, by the port's operation and status. */
export function inventoryListFailureCode(err: unknown): string {
  if (!(err instanceof SandboxPortError)) return "sandbox_inventory_bad_answer";
  if (err.operation === "getToken") return "sandbox_inventory_credentials";
  const status = err.status;
  if (status === 401 || status === 403) return "sandbox_inventory_denied";
  if (status === 404 || status === 410) return "sandbox_inventory_not_found";
  if (status === 429) return "sandbox_inventory_rate_limited";
  if (typeof status === "number" && status >= 500 && status < 600) return "sandbox_inventory_provider_error";
  if (typeof status === "number" && status >= 400 && status < 500) return "sandbox_inventory_rejected";
  return "sandbox_inventory_no_answer";
}

export async function sandboxInventory(deps: SandboxInventoryDeps, input: SandboxInventoryInput): Promise<SandboxInventoryResult> {
  if (!Number.isFinite(input.now)) throw new TypeError("sandboxInventory: now must be a number");
  if (!deps.port.listSandboxes) throw new Error("sandboxInventory: the sandbox port cannot list");
  const log = deps.log ?? ((line: string) => console.log(line));
  const alerts: string[] = [];
  const listed = new Map<string, "live" | "stopped">();
  let complete = true;
  let callsUsed = 0;
  const maxCalls = input.maxCalls ?? Infinity;
  prefixes: for (const prefix of ["ex-", "rn-", "pp-"] as const) {
    const kind = prefix === "ex-" ? "executor" : prefix === "rn-" ? "ephemeral" : "publish";
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      if (pages++ >= INVENTORY_MAX_PAGES_PER_PREFIX) {
        complete = false;
        break;
      }
      // Out of the job's call budget: stop here. Like the page cap, this leaves the list incomplete, so nothing is written.
      if (callsUsed >= maxCalls) {
        complete = false;
        alerts.push("sandbox_inventory_budget_exhausted");
        break prefixes;
      }
      callsUsed++;
      // A provider failure throws: the job reports it under a code for its class and the previous inventory stands.
      let page: Awaited<ReturnType<NonNullable<SandboxPort["listSandboxes"]>>>;
      try {
        page = await deps.port.listSandboxes({ prefix, ...(cursor !== undefined && { cursor }) });
        if (!Array.isArray(page?.sandboxes)) throw new TypeError("sandbox list answer has no sandboxes array");
      } catch (err) {
        const code = inventoryListFailureCode(err);
        const statusClass = statusClassOf(err instanceof SandboxPortError ? err.status : undefined);
        log(JSON.stringify({ event: "sandbox_inventory.failed", step: "list", prefix, operation: err instanceof SandboxPortError ? err.operation : "shape", status_class: statusClass, code }));
        throw new SandboxInventoryError(code, statusClass);
      }
      // Ours by shape only: a listed name that is not exactly what `sandboxNameFor` builds is neither counted nor sent to the database.
      for (const s of page.sandboxes) if (parseSandboxName(s.name)?.kind === kind) listed.set(s.name, inventoryStateOf(s.status));
      if (page.next === null) break;
      cursor = page.next;
    }
  }
  if (listed.size > INVENTORY_MAX_NAMES) complete = false;
  const states = [...listed.values()];
  const live = states.filter((x) => x === "live").length;
  const stoppedExecutor = [...listed].filter(([name, x]) => x === "stopped" && name.startsWith("ex-")).length;
  const stoppedEphemeral = [...listed].filter(([name, x]) => x === "stopped" && (name.startsWith("rn-") || name.startsWith("pp-"))).length;
  if (listed.size > SANDBOX_TOTAL_HIGH) alerts.push("sandbox_total_high");
  let accounts = 0;
  let orphans = 0;
  if (!complete) {
    log(JSON.stringify({ event: "sandbox_inventory.incomplete", listed: listed.size }));
  } else {
    let rows: { accounts: number; orphans: number; over_cap: number }[];
    try {
      ({ rows } = await deps.pool.query<{ accounts: number; orphans: number; over_cap: number }>("SELECT accounts, orphans, over_cap FROM sandbox_inventory_write($1::text[], $2::text[], $3)", [[...listed.keys()], states, SANDBOX_IDLE_CAP_PER_ACCOUNT]));
    } catch {
      // fx-swallow-ok: the failure is re-thrown as a coded error; the database's own message is not kept
      log(JSON.stringify({ event: "sandbox_inventory.failed", step: "write", operation: "sandbox_inventory_write", status_class: "none", code: "sandbox_inventory_write_failed" }));
      throw new SandboxInventoryError("sandbox_inventory_write_failed", "none");
    }
    accounts = rows[0]?.accounts ?? 0;
    orphans = rows[0]?.orphans ?? 0;
    if (orphans > 0) alerts.push("sandbox_orphan_found");
    if ((rows[0]?.over_cap ?? 0) > 0) alerts.push("sandbox_cap_exceeded");
  }
  log(JSON.stringify({ event: "sandbox_inventory", accounts, live, stopped_executor: stoppedExecutor, stopped_ephemeral: stoppedEphemeral, total: listed.size, orphans, complete }));
  return { accounts, live, stoppedExecutor, stoppedEphemeral, orphans, alerts, callsUsed };
}

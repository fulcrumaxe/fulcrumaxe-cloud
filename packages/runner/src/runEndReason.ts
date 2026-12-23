import { constants } from "node:os";
import type { PoolClient } from "pg";
import { RUN_END_SENTENCES, type RunEndCode } from "@fx/core/src/onboarding/previewProgress.js";
import { reportError } from "@fx/telemetry";
import type { ReaderCause, ReaderFlag } from "./sandboxPort.js";

/**
 * Why a sandbox run that moves `running -> failed` ended, read from facts the reader already saved: the recorder's last record (exit code, signal),
 * the kind of the CLI's last result, the reader's own flags and the time of the last recorded output. Every field is a closed word, a small number or
 * a time: what the agent printed is untrusted and none of it is read, stored or logged here.
 *
 * The record file is writable by the agent, so these facts explain an end that already failed; they never decide a run's status or money. A record the
 * reader found changed (`record_mismatch`, `record_file_tampered`) gives no exit code or signal at all.
 */

const READER_FLAGS = ["record_mismatch", "record_trailer_missing", "record_file_tampered", "reader_unavailable", "log_oversize", "record_launch_refused"] as const;
/** In the order one is picked when a run saved more than one. */
const READER_CAUSES: readonly ReaderCause[] = ["file_truncated", "read_over_cap", "record_over_cap", "run_id", "record_head", "trailer_unconfirmed", "prefix_changed", "trailer_exit", "echo_differs", "echo_hidden"];
const SIGNALS: ReadonlySet<string> = new Set(Object.keys(constants.signals));
const SUBTYPES: ReadonlySet<string> = new Set(["success", "error_during_execution", "error_max_turns", "error_max_budget_usd", "error_max_structured_output_retries"]);
/** 128 + SIGABRT, SIGKILL, SIGSEGV, SIGTERM: the exit code a shell gives a child that a signal ended. */
const SIGNAL_EXIT_CODES: ReadonlySet<number> = new Set([134, 137, 139, 143]);

export interface RunEndDetail {
  exit_code?: number;
  signal?: string;
  /** What the CLI's last result line was: none seen, an error, or a success. Absent when nothing was saved to say. */
  result?: "none" | "error" | "ok";
  result_subtype?: string;
  reader_flags?: string[];
  /** The reader check that found the record changed. */
  reader_cause?: ReaderCause;
  last_output_at?: string;
}

interface SavedFacts {
  trailer: { code: unknown; sig: unknown } | null;
  result_type: string | null;
  is_error: string | null;
  subtype: string | null;
  saved_reader: boolean;
  flags: unknown;
}

/** A cause is saved beside the flags, in the same set (and so in the reader's saved ledger). */
const CAUSE_PREFIX = "record_cause_";
export function noteReaderFlag(flags: Set<string>, flag: ReaderFlag, cause?: ReaderCause): void {
  flags.add(flag);
  if (cause !== undefined) flags.add(`${CAUSE_PREFIX}${cause}`);
}

/** The closed code for a failure that was written with none. Order: the file's own faults, then what the process did, then what the reader could not do. */
export function classifyRunEnd(d: RunEndDetail): RunEndCode {
  const flags = new Set(d.reader_flags);
  if (flags.has("log_oversize")) return "run_log_too_large";
  if (flags.has("record_file_tampered") || flags.has("record_mismatch")) return "run_log_damaged";
  if (d.signal !== undefined || (d.exit_code !== undefined && SIGNAL_EXIT_CODES.has(d.exit_code))) return "agent_killed";
  if (d.exit_code !== undefined && d.exit_code !== 0) return d.result === "error" ? "agent_error" : "agent_exited";
  if (flags.has("record_launch_refused")) return "agent_not_recorded";
  if (flags.has("reader_unavailable")) return "run_log_unreadable";
  if (flags.has("record_trailer_missing")) return "run_log_lost";
  if (d.result === "error") return "agent_error";
  if (d.exit_code === 0 && d.result === "none") return "agent_no_result";
  return "run_ended_unexplained";
}

async function readDetail(client: PoolClient, accountId: string, runId: string, meterFlags: readonly string[]): Promise<RunEndDetail> {
  const saved = (
    await client.query<SavedFacts>(
      `SELECT CASE WHEN jsonb_typeof(state #> '{reader,trailer}') = 'object' THEN state #> '{reader,trailer}' END AS trailer,
              state #>> '{reader,lastResult,type}' AS result_type, state #>> '{reader,lastResult,isError}' AS is_error,
              left(state #>> '{reader,lastResultSubtype}', 64) AS subtype, (state ? 'reader') AS saved_reader, state #> '{ledger,meterFlags}' AS flags
         FROM run_log_readers WHERE run_id = $1::uuid AND account_id = $2::uuid`,
      [runId, accountId],
    )
  ).rows[0];
  const last = (
    await client.query<{ at: Date | null }>("SELECT max(created_at) AS at FROM run_events WHERE run_id = $1::uuid AND account_id = $2::uuid AND kind IN ('agent.output', 'agent.activity')", [runId, accountId])
  ).rows[0]?.at;
  const seen = new Set([...meterFlags, ...(Array.isArray(saved?.flags) ? saved.flags : [])]);
  const flags = READER_FLAGS.filter((f) => seen.has(f));
  const changed = flags.includes("record_mismatch") || flags.includes("record_file_tampered");
  const cause = changed ? READER_CAUSES.find((c) => seen.has(`${CAUSE_PREFIX}${c}`)) : undefined;
  const { code, sig } = (!changed && saved?.trailer) || { code: null, sig: null };
  return {
    ...(typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255 && { exit_code: code }),
    ...(typeof sig === "string" && SIGNALS.has(sig) && { signal: sig }),
    ...(saved?.saved_reader === true && { result: saved.result_type === null ? "none" : saved.result_type === "error" || saved.is_error === "true" ? "error" : "ok" }),
    ...(typeof saved?.subtype === "string" && SUBTYPES.has(saved.subtype) && { result_subtype: saved.subtype }),
    ...(flags.length > 0 && { reader_flags: flags }),
    ...(cause !== undefined && { reader_cause: cause }),
    ...(last && { last_output_at: last.toISOString() }),
  };
}

export interface RunEnd {
  /** The code to store: the caller's own when it gave one. */
  failureReason: string;
  detail: RunEndDetail;
  /** The `run.stage` value that draws the code's sentence, when it has one. */
  stage?: string;
}

/**
 * For a sandbox run's `running -> failed`, on the status write's own transaction. A runner run answers undefined (its runner names the reason).
 * It never fails the write: the reads sit in a savepoint, and a failure there is reported and leaves the code `run_ended_unexplained`.
 */
export async function describeRunEnd(client: PoolClient, p: { accountId: string; runId: string; failureReason?: string; flags?: readonly string[] }): Promise<RunEnd | undefined> {
  const { rows } = await client.query<{ runtime: string }>("SELECT runtime FROM agent_runs WHERE account_id = $1 AND id = $2", [p.accountId, p.runId]);
  if (rows[0] === undefined || rows[0].runtime === "runner") return undefined;
  let detail: RunEndDetail = {};
  await client.query("SAVEPOINT run_end_detail");
  try {
    detail = await readDetail(client, p.accountId, p.runId, p.flags ?? []);
    await client.query("RELEASE SAVEPOINT run_end_detail");
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT run_end_detail");
    reportError(new Error("run_end_detail_unreadable"), { stage: "run.end_detail" });
  }
  const failureReason = p.failureReason ?? classifyRunEnd(detail);
  console.warn(JSON.stringify({ event: "run.failed_why", run_id: p.runId, code: failureReason, ...detail }));
  return { failureReason, detail, ...(Object.hasOwn(RUN_END_SENTENCES, failureReason) && { stage: `ended_${failureReason}` }) };
}

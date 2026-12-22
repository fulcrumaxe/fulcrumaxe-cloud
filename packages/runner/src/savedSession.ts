import type { Pool } from "pg";
import { reportError } from "@fx/telemetry";
import { parseReaderState, type ReaderState } from "./readerState.js";
import { readSavedState } from "./readerStore.js";

/** THIS run's own reader row, keyed by account and run. Undefined with no row, or a state nobody can read (the run still ends as it would have). */
async function savedState(pool: Pool, run: { accountId: string; runId: string }): Promise<ReaderState | undefined> {
  const raw = await readSavedState(pool, run);
  if (raw === null) return undefined;
  try {
    return parseReaderState(raw);
  } catch (err) {
    reportError(err, { stage: "run.saved_session" });
    return undefined;
  }
}

/**
 * The Claude Code session a sliced reader saw and saved with its cursor (at each save, from the first line that named it). Undefined for a run with no reader row
 * or no session yet. `agent_runs.cc_session_id` is written only with a status change, so every end of a run that did not come from its reader copies this onto it.
 */
export async function savedSessionId(pool: Pool, run: { accountId: string; runId: string }): Promise<string | undefined> {
  return (await savedState(pool, run))?.cc;
}

/** What an end written beside the target records in its limit checkpoint: the saved session and the model spend the reader had metered at its last save. */
export async function savedEnd(pool: Pool, run: { accountId: string; runId: string }): Promise<{ sessionId: string | undefined; meteredUsd: number }> {
  const state = await savedState(pool, run);
  const usd = state?.ledger.cumulativeModelUsd;
  return { sessionId: state?.cc, meteredUsd: typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? usd : 0 };
}

import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { closeSpendAskIfDone, type SpendAskClose } from "@fx/core/src/decisions/spendAskState.js";

/**
 * D#6: the tick's pass over the open "raise the limit" questions, on the RECEIPT pool. Each one that nothing waits on any more (or that a newer one replaces) is
 * closed with its reason and an audit row. Every open question is looked at, the old ones too: the answer is read from the rows. It never throws: a failure is
 * counted and logged as a fixed line (never the error's text) and the next tick looks again.
 *
 * A tick reads at most batch * maxBatches questions, so it starts at a random place in the id order and wraps: with more than that open, none is always left out.
 */
export const SPEND_ASK_BATCH = 100;
export const SPEND_ASK_MAX_BATCHES = 20;

export interface SpendAskSweepResult {
  closed: Record<SpendAskClose, number>;
  failed: number;
}

export async function sweepSpendAsks(deps: { pool: Pool; warn: (line: string) => void; batch?: number; maxBatches?: number; from?: string }): Promise<SpendAskSweepResult> {
  const batch = deps.batch ?? SPEND_ASK_BATCH;
  const out: SpendAskSweepResult = { closed: { work_moved_on: 0, limit_covered: 0, superseded: 0 }, failed: 0 };
  const from = deps.from ?? randomUUID();
  let after: string | null = from;
  let wrapped = false;
  try {
    for (let i = 0; i < (deps.maxBatches ?? SPEND_ASK_MAX_BATCHES); i++) {
      const asks: { o_account_id: string; o_ask_id: string }[] = (await deps.pool.query("SELECT o_account_id, o_ask_id FROM decision_ask_spend_open($1::uuid, $2::integer)", [after, batch])).rows;
      for (const a of asks) {
        // After the wrap, ids past the starting place were already looked at.
        if (wrapped && a.o_ask_id > from) break;
        try {
          const reason = await closeSpendAskIfDone(deps.pool, a.o_account_id, a.o_ask_id);
          if (reason !== null) out.closed[reason]++;
        } catch {
          // fx-swallow-ok: one question's failure must not hide the rest; counted and logged below
          out.failed++;
        }
      }
      const last = asks[asks.length - 1]?.o_ask_id;
      if (asks.length === batch && !(wrapped && last! > from)) after = last!;
      else if (!wrapped) {
        wrapped = true;
        after = null;
      } else break;
    }
  } catch {
    // fx-swallow-ok: the list could not be read; counted, and the next tick looks again
    out.failed++;
  }
  const total = out.closed.work_moved_on + out.closed.limit_covered + out.closed.superseded;
  if (total > 0 || out.failed > 0) deps.warn(JSON.stringify({ event: "decision.spend_ask_closed", ...out.closed, total, failed: out.failed }));
  return out;
}

import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { reportError } from "@fx/telemetry";
import { checkHeadroom, envelopeRunUsd } from "@fx/spend";
import type { RaiseEnvelopeAsk } from "./envelopeAsk.js";
import { headroomSpendFor } from "./panelHeadroom.js";
import { SPEND_DENIAL_REASONS } from "./advance.js";
import type { SeatResult } from "./seat.js";

type Spend = Extract<SeatResult, { ok: true }>["seat"]["spend"];
type Who = { accountId: string; workItemId: string };

export interface FixRoundRoom {
  /** The start was refused because it would pass the item's limit: the person is asked for more room (once per item and limit version). */
  ask(who: Who, spend: Spend): Promise<void>;
  /**
   * The limit that still refuses, when the item's last executor run was already refused by a spending limit: asking again would only write another refused run.
   * Null: start it, and let the reservation decide. For the item's own limit the question is raised if it is not there yet. Read-only otherwise.
   */
  stillShort(who: Who, spend: Spend): Promise<string | null>;
}

export function createFixRoundRoom(deps: { pool: Pool; raise: RaiseEnvelopeAsk | null | undefined; isOperatorAccount?: (accountId: string) => boolean }): FixRoundRoom {
  const ask = async (who: Who, spend: Spend): Promise<void> => {
    if (!deps.raise) return;
    try {
      await deps.raise({ accountId: who.accountId, workItemId: who.workItemId, runUsd: envelopeRunUsd(spend) ?? 0 });
    } catch (err) {
      reportError(err, { stage: "advance.envelope_ask" });
    }
  };
  return {
    ask,
    async stillShort(who, spend) {
      const last = await withTenant(deps.pool, who.accountId, (c) =>
        c.query<{ reason: string | null }>(
          `SELECT CASE WHEN a.status = 'refused_spend' THEN (SELECT e.payload->>'failureReason' FROM run_events e WHERE e.account_id = a.account_id AND e.run_id = a.id AND e.kind = 'run.status_changed' AND e.payload->>'to' = 'refused_spend' ORDER BY e.seq DESC LIMIT 1) END AS reason
             FROM agent_runs a WHERE a.account_id = $1 AND a.work_item_id = $2 AND a.role = 'executor' ORDER BY a.created_at DESC LIMIT 1`,
          [who.accountId, who.workItemId],
        ),
      );
      if (!SPEND_DENIAL_REASONS.includes(last.rows[0]?.reason ?? "")) return null;
      const answer = await checkHeadroom(deps.pool, { accountId: who.accountId, ...headroomSpendFor({ ...spend, workItemId: who.workItemId } as Spend, deps.isOperatorAccount?.(who.accountId) === true) });
      if (answer.decision !== "deny" || !SPEND_DENIAL_REASONS.includes(answer.reason)) return null;
      if (answer.reason === "envelope_exceeded") await ask(who, spend);
      return answer.reason;
    },
  };
}

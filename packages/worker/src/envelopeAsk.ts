import type { Pool } from "pg";
import { clampRuleOutcome, evaluateRules, platformAskRequest, tightenAskDisposition, usdCeilCents } from "@fx/decisions";
import { resolveActionRules } from "@fx/db/src/actionRules.js";
import type { ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { raiseLimitLabel } from "@fx/core/src/decisions/envelopeRaise.js";
import { raiseAskMarked } from "@fx/core/src/decisions/raiseAskMarked.js";
import { getCurrentDialSetting } from "@fx/db/src/decisions.js";
import { DIAL_VERSION_CATALOGUE_DEFAULT, writeReceipt } from "@fx/db/src/receiptWriter.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { childEnvelopeRoom, currentEnvelope, envelopeSpentUsd, itemEnvelopeId, recordEnvelopePauseAsk, recordEnvelopePauseReceipt } from "@fx/spend";

/**
 * D#483 S5-d: the `spend_past_envelope` ask. When a run's start is denied because it would pass its item's spend envelope, the person is asked once per item
 * per envelope version: raise the limit, or stop the item. A new version of the envelope (a raise) is a new question, so a second denial after a raise that
 * was still too small asks again; a second denial under the same version does not.
 *
 * Runs on the RECEIPT login's pool (the only login that may call the ask definer), inside one tenant transaction: the "already asked" row and the ask commit or
 * roll back together, and a lock on (item, envelope, version) makes two denials at once raise one ask. The ask is anchored on the item's latest finished
 * run (DP11b can only answer an ask that has one); an item with none yet (a limit below its first run is refused when the envelope is written) is not asked.
 * Nothing in it is customer text: the rationale and the two labels are fixed words and figures.
 *
 * The refusal and this question are two transactions. A hold released in between (another run of the item settling) leaves a step that fits: then nothing is
 * asked and no "already asked" row is written, and the start's own retry path (the workflow's wait, the parked-stage sweep, the planned-PR pass) starts it. So a
 * question is only ever written when what is used plus what is needed is above the limit, and the figure it offers is above the limit too.
 */

/** `fits`: the step fits the limit by the time the question would be written, so there is nothing to ask. `unpriced`: the launch check can no longer price the part, so no figure could be offered; nothing is asked and a later pass tries again. `denied_by_rule`: a customer rule said not to ask. The item stays paused (not cancelled) and the decision is recorded once per envelope version. */
export type EnvelopeAskOutcome = "raised" | "already_asked" | "item_stopped" | "fits" | "unpriced" | "no_envelope" | "no_run" | "denied_by_rule";

const FINISHED = ["succeeded", "failed", "timed_out", "killed_spend"];
const cents = (usd: number): string => `$${(Math.ceil(usd * 100 - 1e-9) / 100).toFixed(2)}`;

export function createEnvelopeAsk(receiptPool: Pool) {
  /**
   * `runUsd` is what the denied run would have reserved: the labelled new limit is what covers it on top of what the envelope has already spent or holds.
   * `childId` is the planned part that had no room in its parent's envelope: its room also leaves a first run for every other part launched and not yet started.
   * `room` is the launch check that refused it; the figures asked with are read from it again here.
   */
  return async function raiseEnvelopeAskOnce(input: { accountId: string; workItemId: string; runUsd: number; childId?: string; room?: ChildLaunchDeps["room"] }): Promise<EnvelopeAskOutcome> {
    const { accountId, workItemId } = input;
    return withTenant(receiptPool, accountId, async (client) => {
      const envelopeId = await itemEnvelopeId(client, accountId, workItemId);
      const envelope = envelopeId === null ? null : await currentEnvelope(client, accountId, envelopeId);
      if (envelopeId === null || envelope === null) return "no_envelope";
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${accountId}:envelope_ask:${workItemId}:${envelopeId}:${envelope.version}`]);
      // A finished or stopped item is not asked about: the withdrawal sweep would take the question back at once, and every later pass would ask it again.
      const stopped = await client.query("SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 AND (stage IN ('merged', 'closed_unmerged', 'closed') OR halted_at IS NOT NULL)", [accountId, workItemId]);
      if (stopped.rows.length > 0) return "item_stopped";
      // A question that was withdrawn (whatever the reason), or answered "raise" or "keep the limit", is forgotten here: a refusal after it asks anew (migration 1234).
      // An open one stands, and so does a person's "stop" or "deny" and a rule's deny under this version.
      const asked = await client.query(
        `SELECT 1 FROM envelope_pause_asks p WHERE p.account_id = $1 AND p.work_item_id = $2 AND p.envelope_id = $3 AND p.envelope_version = $4
            AND NOT EXISTS (SELECT 1 FROM decision_asks a WHERE a.account_id = p.account_id AND a.id = p.ask_id AND (a.state = 'withdrawn' OR (a.state = 'answered' AND a.answered_option = 'raise_limit')))`,
        [accountId, workItemId, envelopeId, envelope.version],
      );
      if (asked.rows.length > 0) return "already_asked";
      const run = (
        await client.query<{ id: string }>(
          "SELECT id FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND status = ANY($3::text[]) ORDER BY COALESCE(ended_at, created_at) DESC, id DESC LIMIT 1",
          [accountId, workItemId, FINISHED],
        )
      ).rows[0];
      if (!run) return "no_run";
      const spent = await envelopeSpentUsd(client, accountId, envelopeId);
      let nextRun = Math.max(0, input.runUsd);
      let waitingUsd = 0;
      if (input.childId !== undefined) {
        const repoId = (await client.query<{ repo_id: string | null }>("SELECT repo_id FROM work_items WHERE account_id = $1 AND id = $2", [accountId, input.childId])).rows[0]?.repo_id;
        const read = input.room && repoId ? await input.room(client, { accountId, repoId, envelopeId, childId: input.childId }) : undefined;
        // Without a price the check set nothing aside for the other parts either, so any figure offered from it could be too small.
        if (read && read.priceUsd === null) return "unpriced";
        nextRun = read?.priceUsd ?? nextRun;
        waitingUsd =
          read?.waitingUsd ??
          (await childEnvelopeRoom(client, { accountId, envelopeId, childId: input.childId, firstRunUsd: nextRun, lock: false })).pendingItems * nextRun;
      }
      // Whole ten-thousandths, the unit the money columns hold and admission compares in: one read of `spent` decides both whether to ask and the figures asked with.
      const need = (Math.round(nextRun * 10_000) + Math.round(waitingUsd * 10_000)) / 10_000;
      const proposed = (Math.round(spent * 10_000) + Math.round(need * 10_000)) / 10_000;
      if (Math.round(proposed * 10_000) <= Math.round(envelope.amountUsd * 10_000)) {
        console.info(JSON.stringify({ event: "envelope_ask.step_fits", work_item_id: workItemId }));
        return "fits";
      }

      // AAP-a4: the customer's rules may only make this stricter. The repo is read here, from the item's own row, never from the caller.
      const item = (
        await client.query<{ repo_id: string | null; owner: string | null; name: string | null; kind: string | null }>(
          `SELECT w.repo_id, r.gh_owner AS owner, r.gh_name AS name, d.kind
             FROM work_items w LEFT JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id
             LEFT JOIN discussions d ON d.id = w.discussion_id
            WHERE w.account_id = $1 AND w.id = $2`,
          [accountId, workItemId],
        )
      ).rows[0];
      const rules = await resolveActionRules(client, item?.repo_id ?? null);
      const facts = {
        spent_usd: usdCeilCents(spent),
        limit_usd: usdCeilCents(envelope.amountUsd),
        next_run_usd: usdCeilCents(nextRun),
        proposed_limit_usd: usdCeilCents(proposed),
        repo: item?.owner && item?.name ? `${item.owner}/${item.name}` : "",
        category: item?.kind ?? "",
      };
      const request = platformAskRequest("spend_past_envelope");
      const decision = evaluateRules(rules.rules, request, facts);
      // The catalogue allows only `ask` here, so `deny` is the only tightening there is.
      const outcome = tightenAskDisposition("spend_past_envelope", "ask", clampRuleOutcome(decision.outcome, "ask"));
      if (outcome === "deny" && decision.ruleId !== null) {
        const dial = item?.repo_id ? await getCurrentDialSetting(client, item.repo_id, "spend_past_envelope") : null;
        const receipt = await writeReceipt(client, {
          class: "human_in_the_loop",
          runId: run.id,
          workItemId,
          decisionType: "spend_past_envelope",
          chosen: "deny",
          rejectedAlternative: "raise_limit",
          dialVersion: dial?.version ?? DIAL_VERSION_CATALOGUE_DEFAULT,
          quotedInputs: [],
          ruleSetVersion: rules.version,
          ruleId: decision.ruleId,
        });
        if (receipt.store !== "decision_receipts") throw new Error("envelope deny receipt was not durable");
        // envelope_pause_receipt_record (0866) is the only writer of the receipt-shaped memory row, and refuses unless that deny receipt exists.
        await recordEnvelopePauseReceipt(client, { workItemId, envelopeId, version: envelope.version, receiptId: receipt.id });
        return "denied_by_rule";
      }
      const askId = await raiseAskMarked(client, {
        class: "human_in_the_loop",
        decisionType: "spend_past_envelope",
        workItemId,
        runId: run.id,
        options: [
          { id: "raise_limit", label: raiseLimitLabel(proposed) },
          { id: "stop_item", label: "Stop this item" },
        ],
        proposed: "raise_limit",
        // Past tense and dated to the asking: the figures are read once. A split item's figure covers only the parts already launched, and says so, because the item
        // itself shows what every waiting part needs.
        rationale: `When this was asked, this item had used ${cents(spent)} of its ${cents(envelope.amountUsd)} limit, and its next step${waitingUsd > 0 ? ", with the parts already launched and waiting to start," : ""} needed about ${cents(need)} more.${input.childId !== undefined ? " Parts not launched yet are not counted in that." : ""} Nothing more starts until you raise the limit or stop the item.`,
        quotedInputs: [],
        ruleSetVersion: rules.version,
      });
      // envelope_pause_ask_record (0865) is the only writer and refuses unless the ask just raised exists, so the memory never stands without its ask.
      await recordEnvelopePauseAsk(client, { workItemId, envelopeId, version: envelope.version, askId });
      // One open question per item: an earlier one (asked under an earlier limit) is replaced by this one, in the same transaction.
      await client.query(
        "SELECT decision_ask_withdraw_spend(id, 'superseded') FROM decision_asks WHERE account_id = $1 AND work_item_id = $2 AND decision_type = 'spend_past_envelope' AND state IN ('open', 'overdue') AND id <> $3",
        [accountId, workItemId, askId],
      );
      return "raised";
    });
  };
}

export type RaiseEnvelopeAsk = ReturnType<typeof createEnvelopeAsk>;

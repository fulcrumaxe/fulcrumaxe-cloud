import type { Pool, PoolClient } from "pg";
import { clampRuleOutcome, evaluateRules, platformAskRequest, tightenAskDisposition, usdCeilCents } from "@fx/decisions";
import { resolveActionRules } from "@fx/db/src/actionRules.js";
import type { ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { raiseLimitLabel } from "@fx/core/src/decisions/envelopeRaise.js";
import { raiseAskMarked } from "@fx/core/src/decisions/raiseAskMarked.js";
import { raisedPastAskSql, realShortfallStands, splitAskSql, SPLIT_ESTIMATE_CODE, splitEstimateKey, weekRenewedAskSql } from "@fx/core/src/decisions/spendAskState.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { getCurrentDialSetting } from "@fx/db/src/decisions.js";
import { DIAL_VERSION_CATALOGUE_DEFAULT, writeReceipt } from "@fx/db/src/receiptWriter.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { reportError } from "@fx/telemetry";
import { stillToComeUsd } from "@fx/pipeline";
import { childEnvelopeRoom, currentEnvelope,envelopeSpentUsd, itemEnvelopeId, recordEnvelopePauseAsk, recordEnvelopePauseReceipt } from "@fx/spend";
import { readStartBlock } from "@fx/core/src/work-items/startBlock.js";

/**
 * The `spend_past_envelope` question ("raise the limit, or stop this item"), and the one rule for it at every stage.
 *
 * THE RULE: work that does not fit its item's limit has exactly one open question. Every path that finds it so calls this: a refused start (advance.ts, fixRoundRoom.ts),
 * a panel round that does not fit as a whole (advance.ts `headroom`), each pass of the parked-stage sweep (stageResume.ts, every stage), and the released-pieces pass.
 *  - Asking again is harmless: while a question is open nothing is written (memory per item and limit version).
 *  - A question that was withdrawn, or answered "raise" (which is also what "keep the limit" answers), is forgotten: work that still does not fit is asked about anew.
 *  - "Stop this item" or a deny stands, under every later version of the limit, until a person approves the item again (migration 1239; a parent's stop stands for its
 *    pieces). While it stands the answer starts nothing (resumeDecision.ts), and neither the parked-stage sweep nor the released-pieces pass starts the item.
 *    It is read again after the older question is withdrawn, so a "stop" pressed while a new question is being written opens nothing.
 *  - A rule's own deny stands for the limit version it was made under.
 *  - None for a finished or halted item. None for anything that is not the item's own limit (the monthly budget, platform holds): only `envelope_exceeded` leads here.
 *  - A planned piece drawing on its parent's limit is asked about on the parent, so pieces sharing one limit have one question between them. A piece at In progress
 *    keeps its own (answering it resumes its build), unless the parent's question is already open. A new question closes the other open ones of the item and its pieces.
 *  - The question hangs on the latest finished run; an item with none (its limit was used up by other work) on its latest refused start; with no run at all, on the item
 *    alone. That is the first round of seats not fitting as a whole: nothing was started or refused, and waiting for a run would wait for ever.
 *
 * A new version of the envelope is a new question. Runs on the RECEIPT login's pool (the only login that may call the ask definer), inside one tenant transaction: the
 * "already asked" row and the ask commit or roll back together, and a lock on (item, envelope, version) makes two denials at once raise one ask.
 * Nothing in it is customer text: the rationale and the two labels are fixed words and figures.
 *
 * The refusal and this question are two transactions. A hold released in between (another run of the item settling) leaves a step that fits: then nothing is
 * asked and no "already asked" row is written, and the start's own retry path (the workflow's wait, the parked-stage sweep, the planned-PR pass) starts it. So a
 * question is only ever written when what is used plus what is needed is above the limit, and the figure it offers is above the limit too.
 */

/** `fits`: the step fits the limit by the time the question would be written, so there is nothing to ask. `unpriced`: the launch check can no longer price the part, so no figure could be offered; nothing is asked and a later pass tries again. `denied_by_rule`: a customer rule said not to ask. The item stays paused (not cancelled) and the decision is recorded once per envelope version. */
export type EnvelopeAskOutcome = "raised" | "already_asked" | "item_stopped" | "fits" | "unpriced" | "no_envelope" | "denied_by_rule";

/** The runs a question may hang on: a finished one first, else a refused start. */
const ANCHORS = ["succeeded", "failed", "timed_out", "killed_spend", "refused_spend"];
const cents = (usd: number): string => `$${(Math.ceil(usd * 100 - 1e-9) / 100).toFixed(2)}`;

/** Thrown to roll a question back: a person's "stop" committed while it was being written. */
class StopPressed extends Error {}

/** The parent whose limit a planned piece draws on, while that parent can still be asked about; null for any other item. */
async function limitParent(client: PoolClient, accountId: string, workItemId: string): Promise<{ id: string; inProgress: boolean } | null> {
  const { rows } = await client.query<{ id: string; in_progress: boolean }>(
    `SELECT p.id, w.stage = 'in_progress' AS in_progress FROM work_items w
       JOIN work_items p ON p.account_id = w.account_id AND p.id = w.parent_id
      WHERE w.account_id = $1 AND w.id = $2 AND w.planned_pr_key IS NOT NULL AND w.envelope_id = p.envelope_id
        AND p.stage NOT IN ('merged', 'closed_unmerged', 'closed') AND p.halted_at IS NULL`,
    [accountId, workItemId],
  );
  return rows[0] ? { id: rows[0].id, inProgress: rows[0].in_progress } : null;
}

/** What every stage calls when its start does not fit the item's limit. A failure is reported and changes nothing: the next ask or pass tries again. */
export async function askForRoom(raise: RaiseEnvelopeAsk | null | undefined, accountId: string, workItemId: string, runUsd: number): Promise<void> {
  if (!raise) return;
  try {
    await raise({ accountId, workItemId, runUsd });
  } catch (err) {
    reportError(err, { stage: "advance.envelope_ask" });
  }
}

export function createEnvelopeAsk(receiptPool: Pool) {
  /**
   * `runUsd` is what the denied run would have reserved: the labelled new limit is what covers it on top of what the envelope has already spent or holds.
   * `childId` is the planned part that had no room in its parent's envelope: its room also leaves a first run for every other part launched and not yet started.
   * `room` is the launch check that refused it; the figures asked with are read from it again here.
   */
  return async function raiseEnvelopeAskOnce(input: { accountId: string; workItemId: string; runUsd: number; childId?: string; room?: ChildLaunchDeps["room"]; split?: { parts: number } }): Promise<EnvelopeAskOutcome> {
    const { accountId } = input;
    return withTenant(receiptPool, accountId, async (client): Promise<EnvelopeAskOutcome> => {
      let { workItemId, childId } = input;
      const parent = childId === undefined ? await limitParent(client, accountId, workItemId) : null;
      /** A real shortfall met the question the split asked: it is asked again in the usual words, which hold. */
      let replacesEarly = false;
      if (parent !== null) {
        // A question a later raise has answered holds nothing (spendAskState.ts), so it does not stand in for one about a piece that no longer fits.
        const open = await client.query<{ early: boolean }>(`SELECT ${splitAskSql('a')} AS early FROM decision_asks a WHERE a.account_id = $1 AND a.work_item_id = $2 AND a.decision_type = 'spend_past_envelope' AND a.state IN ('open', 'overdue') AND NOT ${raisedPastAskSql('a')}`, [accountId, parent.id]);
        replacesEarly = open.rows.length > 0 && open.rows.every((r) => r.early);
        if (parent.inProgress && open.rows.length > 0 && !replacesEarly) return "already_asked";
        if (!parent.inProgress || replacesEarly) [workItemId, childId] = [parent.id, workItemId];
      }
      // The split asks about an estimate; a shortfall that is real already has, or will have, its own question.
      if (input.split && (await realShortfallStands(client, accountId, workItemId))) return "already_asked";
      /** The item asked about and, for a piece, the piece itself. */
      const concerned = childId === undefined ? [workItemId] : [workItemId, childId];
      const envelopeId = await itemEnvelopeId(client, accountId, workItemId);
      const envelope = envelopeId === null ? null : await currentEnvelope(client, accountId, envelopeId);
      if (envelopeId === null || envelope === null) return "no_envelope";
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${accountId}:envelope_ask:${workItemId}:${envelopeId}:${envelope.version}`]);
      // A finished or stopped item is not asked about: the withdrawal sweep would take the question back at once, and every later pass would ask it again.
      const stopped = await client.query("SELECT 1 FROM work_items WHERE account_id = $1 AND id = ANY($2::uuid[]) AND (stage IN ('merged', 'closed_unmerged', 'closed') OR halted_at IS NOT NULL)", [accountId, concerned]);
      if (stopped.rows.length > 0 || ((await readStartBlock(client, childId ?? workItemId)) !== null)) return "item_stopped";
      // A closed question is forgotten (an unlifted "stop" was answered just above). An open one stands, and so does a rule's deny under this version.
      const asked = await client.query<{ early: boolean; renewed: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM decision_asks d WHERE d.account_id = p.account_id AND d.id = p.ask_id AND ${splitAskSql('d')}) AS early,
                EXISTS (SELECT 1 FROM decision_asks w WHERE w.account_id = p.account_id AND w.id = p.ask_id AND ${weekRenewedAskSql('w')}) AS renewed
           FROM envelope_pause_asks p WHERE p.account_id = $1 AND p.work_item_id = $2 AND p.envelope_id = $3 AND p.envelope_version = $4
            AND NOT EXISTS (SELECT 1 FROM decision_asks a WHERE a.account_id = p.account_id AND a.id = p.ask_id AND a.state IN ('withdrawn', 'answered'))`,
        [accountId, workItemId, envelopeId, envelope.version],
      );
      // A weekly question from an earlier week quotes that week's figures: a step that does not fit now is asked about anew (further down, if it does not fit).
      if (asked.rows.length > 0 && (input.split || !asked.rows[0]!.renewed)) {
        if (input.split || !asked.rows[0]!.early) return "already_asked";
        replacesEarly = true;
      }
      const run = (
        await client.query<{ id: string }>(
          "SELECT id FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND status = ANY($3::text[]) ORDER BY status = 'refused_spend', COALESCE(ended_at, created_at) DESC, id DESC LIMIT 1",
          [accountId, workItemId, ANCHORS],
        )
      ).rows[0];
      const spent = await envelopeSpentUsd(client, accountId, envelopeId);
      let nextRun = Math.max(0, input.runUsd);
      let waitingUsd = 0;
      if (childId !== undefined) {
        const repoId = (await client.query<{ repo_id: string | null }>("SELECT repo_id FROM work_items WHERE account_id = $1 AND id = $2", [accountId, childId])).rows[0]?.repo_id;
        const read = input.room && repoId ? await input.room(client, { accountId, repoId, envelopeId, childId }) : undefined;
        // Without a price the check set nothing aside for the other parts either, so any figure offered from it could be too small.
        if (read && read.priceUsd === null) return "unpriced";
        nextRun = read?.priceUsd ?? nextRun;
        waitingUsd =
          read?.waitingUsd ??
          (await childEnvelopeRoom(client, { accountId, envelopeId, childId, firstRunUsd: nextRun, lock: false })).pendingItems * nextRun;
      }
      // Whole ten-thousandths, the unit the money columns hold and admission compares in: one read of `spent` decides both whether to ask and the figures asked with.
      const need = (Math.round(nextRun * 10_000) + Math.round(waitingUsd * 10_000)) / 10_000;
      const proposed = (Math.round(spent * 10_000) + Math.round(need * 10_000)) / 10_000;
      if (Math.round(proposed * 10_000) <= Math.round(envelope.amountUsd * 10_000)) {
        console.info(JSON.stringify({ event: "envelope_ask.step_fits", work_item_id: workItemId }));
        return "fits";
      }

      // A split also shows everything still to come, so that a person can raise once; the button stays what the next starts need. The same figure the item's page shows.
      // fx-swallow-ok: a price that cannot be read leaves the figure out of the question, which is asked all the same
      // At the split the figure asked with is already everything.
      const toCome = input.split ? null : await stillToComeUsd(client, { accountId, envelopeId }).catch(() => null);
      const inAll = toCome !== null && toCome > proposed
        ? ` Everything still to come, every unfinished part and follow-up included, is estimated at ${cents(toCome)} in all, with what is used. The button raises only to ${cents(proposed)}, for the next step${waitingUsd > 0 ? "s" : ""}; the item's page takes the larger figure, to raise once.`
        : "";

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
          runId: run?.id ?? null,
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
      // A batch's limit is one figure for several items: the button raises it for every one of them, so the question says so.
      const scope = (await client.query<{ scope: string }>("SELECT scope FROM approval_envelopes WHERE account_id = $1 AND id = $2 AND version = $3", [accountId, envelopeId, envelope.version])).rows[0]?.scope;
      const shared = scope === "batch";
      // The button does not raise the week's limit (envelopeRaise.ts), so the question says where that is done.
      const weekly = scope === "weekly_autostart" ? "This item started on its own and draws on your weekly auto-start limit, which this button does not raise: change it in Autonomy, then answer here. " : "";
      const askId = await raiseAskMarked(client, {
        class: "human_in_the_loop",
        decisionType: "spend_past_envelope",
        workItemId,
        runId: run?.id ?? null,
        options: [
          { id: "raise_limit", label: raiseLimitLabel(proposed) },
          { id: "stop_item", label: "Stop this item" },
        ],
        proposed: "raise_limit",
        // Past tense and dated to the asking: the figures are read once. A split item's figure covers only the parts already launched, and says so, because the item
        // itself shows what every waiting part needs.
        rationale: weekly + (shared ?"This limit is shared by the items approved together: raising it raises it for all of them. " : "") + (replacesEarly ? "The amount you approved does not reach the next step, and the rest waits. " : "") + (input.split ? `These ${input.split.parts} parts are estimated at about ${cents(proposed)} in all, with what has been used; you approved ${cents(envelope.amountUsd)}. Raise the limit now so that all of them can be built. You can leave this open: the parts that fit your amount are built, and once it is used up the rest wait for your answer here.` : `When this was asked, this item had used ${cents(spent)} of its ${cents(envelope.amountUsd)} limit, and its next step${waitingUsd > 0 ? ", with the parts already launched and waiting to start," : ""} needed about ${cents(need)} more.${childId !== undefined ? " Parts not launched yet are not counted in that." : ""}${inAll} Nothing more starts until you raise the limit or stop the item.`),
        quotedInputs: [],
        ruleSetVersion: rules.version,
      });
      // One open question per limit drawn on by this item: an earlier one, on it or on one of its pieces, is replaced by this one, in the same transaction. Before the
      // memory is written: it moves to the new question only from one that is closed.
      await client.query(
        `SELECT decision_ask_withdraw_spend(a.id, 'superseded') FROM decision_asks a JOIN work_items w ON w.account_id = a.account_id AND w.id = a.work_item_id
          WHERE a.account_id = $1 AND (w.id = $2 OR (w.parent_id = $2 AND w.planned_pr_key IS NOT NULL AND w.envelope_id = $4)) AND a.decision_type = 'spend_past_envelope' AND a.state IN ('open', 'overdue') AND a.id <> $3`,
        [accountId, workItemId, askId, envelopeId],
      );
      // envelope_pause_ask_record (0865) is the only writer and refuses unless the ask just raised exists, so the memory never stands without its ask.
      await recordEnvelopePauseAsk(client, { workItemId, envelopeId, version: envelope.version, askId });
      // What tells this question from a refusal's (spendAskState.ts): while nothing has been refused it holds no merge and no round.
      if (input.split) await recordDriverEvent(client, accountId, { workItemId, kind: "platform_check", code: SPLIT_ESTIMATE_CODE, dedupeKey: splitEstimateKey(askId) });
      // The withdrawal waits out an answer that was in flight: a "stop" that won it is visible now.
      if ((await readStartBlock(client, childId ?? workItemId)) !== null) throw new StopPressed();
      return "raised";
    }).catch((err: unknown): EnvelopeAskOutcome => {
      if (err instanceof StopPressed) return "item_stopped";
      throw err;
    });
  };
}

export type RaiseEnvelopeAsk = ReturnType<typeof createEnvelopeAsk>;

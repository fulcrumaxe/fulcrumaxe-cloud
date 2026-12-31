import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { reportError } from "@fx/telemetry";
import type { RaiseEnvelopeAsk } from "./envelopeAsk.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { readSpecBuildDecision } from "@fx/core/src/decisions/specBuildDial.js";
import { SPLIT_BUDGET_SHORT_CODE } from "@fx/core/src/work-items/activity.js";
import { numberedByDiscussionSql } from "@fx/core/src/work-items/buildIdentity.js";
import { EnvelopeBelowFirstRunError, OverAccountBudgetError } from "@fx/api/src/errors.js";

/**
 * D#587: a split parent (its newest Spec plans two or more pull requests) on a repository whose `approve_spec_build` dial is `act`.
 *
 * A person's "Approve the Spec and build" on such a Spec is what makes the children: `work_item_approval_record` (migration 0906; its `work_item_approval_insert`, as 0919
 * restated it) writes the approval row and, in the same transaction, `planned_pr_children_create` makes one child per planned pull request from the NEWEST Spec version. The
 * card's route (`approve` in packages/api/src/routes/run-actions.ts) then gives a parent with no spend limit one (`attachSplitParentEnvelope`). The dial reuses exactly that, as
 * the person who approved the item (the approver of its own advance request, the one every dial start already runs under): no second child-creation path. That the dial, not a
 * click, did it is the same `spec_build_by_dial` driver event the single-pull-request case writes, claimed in the same transaction so a repeat or a second pass is a no-op.
 *
 * The parent itself never builds. It stays at Spec ready, as after a person's approval; each child is launched by its own gate (the launch dial, the parent's spend limit, the
 * auto-start pass), and the proposal check is woken, as the person's approval wakes it.
 *
 * Idempotent: a parent that already has any planned-PR child gets nothing (a re-spec of a split parent is the person's re-approval, never this).
 */
export type SplitChildrenResult = { made: number } | { skip: "has_children" | "no_spec" | "already_done" | "not_go" | "no_issue" | "budget_short" };

/**
 * D#6: the one question at a split. A parent whose limit is an amount a person set, and whose parts are estimated above what is left of it, is asked to raise it now,
 * before any part is built. It holds nothing: the parts that fit are built while it is unanswered, and as the question stays open no later part asks again. Nothing is
 * asked when the amount is enough, or when nobody set one. A failure is reported and changes nothing: the usual question still comes when the limit is used up.
 */
export async function askAtSplit(pool: Pool, raise: RaiseEnvelopeAsk | null | undefined, input: { accountId: string; userId: string; workItemId: string; isOperatorAccount?: (accountId: string) => boolean }): Promise<void> {
  if (!raise) return;
  const { accountId, userId, workItemId } = input;
  try {
    const { estimateSplitParts } = await import("@fx/api/src/routes/split-parent-envelope.js");
    const estimate = await withTenant(pool, accountId, userId, (client) => estimateSplitParts(client, { accountId, workItemId, ...(input.isOperatorAccount ? { operator: input.isOperatorAccount(accountId) } : {}) }));
    if (estimate) await raise({ accountId, workItemId, runUsd: estimate.usd, split: { parts: estimate.parts } });
  } catch (err) {
    reportError(err, { stage: "advance.split_estimate_ask" });
  }
}

export async function makeSplitChildrenByDial(pool: Pool, input: { accountId: string; userId: string; workItemId: string; isOperatorAccount?: (accountId: string) => boolean; raiseEnvelopeAsk?: RaiseEnvelopeAsk | null | undefined }): Promise<SplitChildrenResult> {
  const { accountId, userId, workItemId } = input;
  const out = await withTenant(pool, accountId, userId, async (client): Promise<SplitChildrenResult> => {
    // The caller read the decision in an earlier transaction. A halt, a hold, a stage move or a dial change can land in between, so it is read again here, in the transaction
    // that writes, before anything is claimed or written (the rows are read, not locked: this narrows the window to one transaction, it does not close it).
    const again = await readSpecBuildDecision(client, accountId, workItemId, { allowSplit: true });
    if (!again.go || !again.split) return { skip: "not_go" };
    // Parts of an item with no issue could never be built unless it goes by its discussion's number, so none are made. The same rule Approve asks.
    const own = await client.query(`SELECT 1 FROM work_items w WHERE w.account_id = $1 AND w.id = $2 AND w.gh_number IS NULL AND w.planned_pr_key IS NULL AND NOT ${numberedByDiscussionSql("w")}`, [accountId, workItemId]);
    if (own.rows.length > 0) return { skip: "no_issue" };
    const existing = await client.query("SELECT 1 FROM work_items WHERE account_id = $1 AND parent_id = $2 AND planned_pr_key IS NOT NULL LIMIT 1", [accountId, workItemId]);
    if (existing.rows.length > 0) return { skip: "has_children" };
    const spec = await client.query<{ version: number }>("SELECT version FROM spec_versions WHERE account_id = $1 AND work_item_id = $2 AND erased_at IS NULL ORDER BY version DESC LIMIT 1", [accountId, workItemId]);
    const version = spec.rows[0]?.version;
    if (version === undefined) return { skip: "no_spec" };
    // Everything below is one unit: the claim, the approval, the children and the spend limit. If the account cannot afford the limit the first run needs, the unit is undone
    // as a whole (below), so the next pass starts clean once the budget is raised.
    await client.query("SAVEPOINT split_by_dial");
    try {
      // The claim and the readable fact in one, per Spec version. It commits or rolls back with the children.
      const claimed = await recordDriverEvent(client, accountId, { workItemId, kind: "spec_build_by_dial", code: "dial_act", dedupeKey: `specsplit:v${version}` });
      if (!claimed.recorded) {
        await client.query("RELEASE SAVEPOINT split_by_dial");
        return { skip: "already_done" };
      }
      await client.query("SELECT * FROM work_item_approval_record($1::uuid, 'work_item_approve')", [workItemId]);
      // The same spend limit the person's click attaches to a parent that has none (nothing when it has one).
      const { attachSplitParentEnvelope } = await import("@fx/api/src/routes/split-parent-envelope.js");
      await attachSplitParentEnvelope(client, { accountId, workItemId, ...(input.isOperatorAccount ? { operator: input.isOperatorAccount(accountId) } : {}) });
      await client.query("RELEASE SAVEPOINT split_by_dial");
    } catch (err) {
      // The account's remaining budget this month is below the first run's reservation (or the limit was refused as over what it can spend): no limit can be planned that
      // would start anything. That is a state of the account, not a fault. Undo the unit, write ONE fact (per Spec version, so every later pass finds it and writes nothing,
      // and no error is reported), and wait: the card says what is needed, and the first pass after the budget is raised makes the children.
      if (!(err instanceof EnvelopeBelowFirstRunError) && !(err instanceof OverAccountBudgetError)) throw err;
      await client.query("ROLLBACK TO SAVEPOINT split_by_dial");
      await recordDriverEvent(client, accountId, { workItemId, kind: "stopped", code: SPLIT_BUDGET_SHORT_CODE, dedupeKey: `splitenv:v${version}` });
      return { skip: "budget_short" };
    }
    const made = await client.query<{ n: string }>("SELECT count(*) AS n FROM work_items WHERE account_id = $1 AND parent_id = $2 AND planned_pr_key IS NOT NULL", [accountId, workItemId]);
    const n = Number(made.rows[0]?.n ?? 0);
    // The Spec planned several pull requests, so none made means the table was refused by the database (it raised above) or is not a plan: roll the fact back with it.
    if (n === 0) throw new Error("split_children_none_made");
    return { made: n };
  });
  if ("made" in out) {
    // Before the pass that launches the parts is woken.
    await askAtSplit(pool, input.raiseEnvelopeAsk, input);
    void markWorkPending("proposal-verify-sweep");
  }
  return out;
}

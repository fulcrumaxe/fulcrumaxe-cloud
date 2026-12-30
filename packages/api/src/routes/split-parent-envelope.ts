import type { PoolClient } from "pg";
import { AmountRequiredError } from "../errors.js";
import { itemSpentUsd } from "@fx/spend";
import { planEnvelope, prefill, priceProposals } from "./proposal-envelopes.js";
import { plannedCategory } from "@fx/pipeline";

/**
 * The spend limit a person's approval gives a split parent: a parent whose approved Spec version planned two or more pull requests.
 *
 * Its children draw on the parent's envelope, so a parent with none holds every child (`parent_no_envelope`). The card's approval is the only
 * place a person can attach one, and by then the item is past Triaged, which the setter normally refuses; the setter (migration 0929) lets exactly this
 * call through: the item has no envelope, and the approval was written in this same transaction with at least two children.
 *
 * The amount is the batch approval's rule: every planned pull request of the approved Spec version is priced by `estimateItem` for its build and review runs only (its own kind as the category, else the
 * discussion's), the estimates are summed, the parent's own spend so far (its panel and Spec) is added on top, times (1 + the account's margin), capped at what the account can still spend this month. A parent with N planned pull requests
 * thus gets room for all N, not for the first one. Runs inside the approval's transaction, so a refusal rolls the approval back.
 *
 * Returns the attached envelope id, or null when nothing was attached (the item already has an envelope, it is not a split parent, or it cannot be priced).
 */
export async function attachSplitParentEnvelope(client: PoolClient, input: { accountId: string; workItemId: string; operator?: boolean }): Promise<string | null> {
  const { rows } = await client.query<{ repo_id: string | null; discussion_kind: string | null; envelope_id: string | null }>(
    `SELECT w.repo_id, (SELECT d.kind FROM discussions d WHERE d.id = w.discussion_id) AS discussion_kind, w.envelope_id FROM work_items w WHERE w.id = $1`,
    [input.workItemId],
  );
  const item = rows[0];
  if (!item || item.envelope_id !== null || item.repo_id === null) return null;
  const planned = await plannedParts(client, input.workItemId, item.repo_id, item.discussion_kind);
  if (planned.length < 2) return null;
  try {
    const attach = await planSplitParentEnvelope(client, { accountId: input.accountId, workItemId: input.workItemId, operator: input.operator, planned });
    return (await attach(client, input.workItemId)).envelope_id;
  } catch (err) {
    // An item that cannot be priced has no pre-fill and this click takes no amount: the approval stands, as it did before, and the children stay held.
    if (err instanceof AmountRequiredError) return null;
    throw err;
  }
}

/** The planned pull requests of the approved Spec version, as the estimate takes them: each is priced on its own, so a figure covers the whole plan and not just its first PR. */
async function plannedParts(client: PoolClient, workItemId: string, repoId: string, discussionKind: string | null) {
  const { rows } = await client.query<{ id: string; title: string; kind: string }>(
    `SELECT c.id, c.title, c.kind FROM work_items c
      WHERE c.parent_id = $1 AND c.planned_pr_key IS NOT NULL
        AND c.planned_pr_spec_version_id = (SELECT a.spec_version_id FROM work_item_approvals a WHERE a.work_item_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT 1)
      ORDER BY c.planned_pr_key`,
    [workItemId],
  );
  return rows.map((c) => ({ id: c.id, repo_id: repoId, title: c.title, summary: null, category_hint: plannedCategory(c.kind, discussionKind) }));
}

/**
 * What a split parent's parts are estimated to cost on top of what has been spent (the pre-fill the split would give them: parts, margin, capped at what the account can
 * still spend), when the parent's limit is an amount a person set before there were any parts. Null otherwise, or when a part cannot be priced: a limit the split itself
 * pre-filled is written in the transaction that makes the parts, so it is never older than them, and the week's auto-start allowance is nobody's amount for this work.
 * Writes nothing.
 */
export async function estimateSplitParts(client: PoolClient, input: { accountId: string; workItemId: string; operator?: boolean }): Promise<{ parts: number; usd: number } | null> {
  const { rows } = await client.query<{ repo_id: string; discussion_kind: string | null }>(
    `SELECT w.repo_id, (SELECT d.kind FROM discussions d WHERE d.id = w.discussion_id) AS discussion_kind FROM work_items w
      WHERE w.id = $1 AND w.account_id = $2 AND w.repo_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM approval_envelopes e WHERE e.account_id = w.account_id AND e.id = w.envelope_id AND e.version = 1 AND e.scope IN ('item', 'batch')
           AND e.created_at < (SELECT min(c.created_at) FROM work_items c WHERE c.account_id = w.account_id AND c.parent_id = w.id AND c.planned_pr_key IS NOT NULL))`,
    [input.workItemId, input.accountId],
  );
  if (!rows[0]) return null;
  const planned = await plannedParts(client, input.workItemId, rows[0].repo_id, rows[0].discussion_kind);
  if (planned.length < 2) return null;
  const priced = await priceProposals(client, { accountId: input.accountId, repoId: rows[0].repo_id, proposals: planned, slotPhaseOnly: true, ...(input.operator === undefined ? {} : { operator: input.operator }) });
  if (priced.needsAmount) return null;
  return { parts: planned.length, usd: prefill(priced.totalUsd, priced.marginPct, priced.remainingUsd, priced.firstRunUsd).amountUsd };
}

/**
 * Sizes and writes the split parent's envelope (not yet attached to the item): the children's build and review runs, with the fix rounds the plan data expects, plus
 * what the parent has already spent.
 *
 * The children build on the parent's Spec, so each is priced for its executor and reviews only (`slotPhaseOnly`), not for a panel and a Spec of its own.
 * The parent's own panel and Spec ran before this envelope existed, yet the spend sum counts every run of the item against its envelope. Taking that out of the
 * amount would leave the children less than they were sized for, so the item's spend so far is added on top (`carriedUsd`): the children keep their full budget, and the
 * account's room still bounds only the new money.
 */
export async function planSplitParentEnvelope(
  client: PoolClient,
  input: { accountId: string; workItemId: string; operator?: boolean | undefined; planned: Array<{ id: string; repo_id: string; title: string; summary: null; category_hint: string | null }> },
): ReturnType<ReturnType<typeof planEnvelope>> {
  const carriedUsd = await itemSpentUsd(client, input.accountId, input.workItemId);
  return planEnvelope({ accountId: input.accountId, scope: "item", operator: input.operator, slotPhaseOnly: true, carriedUsd })(client, input.planned);
}

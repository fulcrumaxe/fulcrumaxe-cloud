import type { PoolClient } from "pg";
import { AmountRequiredError } from "../errors.js";
import { planEnvelope } from "./proposal-envelopes.js";

/** The kinds `estimateItem` can price; a work item's own `kind` is one of them once triage has run, else its discussion's kind is. */
const PRICED_KINDS: ReadonlySet<string> = new Set(["critical", "feature", "small", "bug", "doc"]);

/**
 * The spend limit a person's approval gives a split parent: a parent whose approved Spec version planned two or more pull requests.
 *
 * Its children draw on the parent's envelope, so a parent with none holds every child (`parent_no_envelope`). The card's approval is the only
 * place a person can attach one, and by then the item is past Triaged, which the setter normally refuses; the setter (migration 0929) lets exactly this
 * call through: the item has no envelope, and the approval was written in this same transaction with at least two children.
 *
 * The amount is the batch approval's rule: every planned pull request of the approved Spec version is priced by `estimateItem` (its own kind as the category, else the
 * discussion's), the estimates are summed, times (1 + the account's margin), capped at what the account can still spend this month. A parent with N planned pull requests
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
  // The planned pull requests of the approved Spec version: each is priced on its own, so the limit covers the whole plan and not just its first PR.
  const { rows: children } = await client.query<{ id: string; title: string; kind: string }>(
    `SELECT c.id, c.title, c.kind FROM work_items c
      WHERE c.parent_id = $1 AND c.planned_pr_key IS NOT NULL
        AND c.planned_pr_spec_version_id = (SELECT a.spec_version_id FROM work_item_approvals a WHERE a.work_item_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT 1)
      ORDER BY c.planned_pr_key`,
    [input.workItemId],
  );
  if (children.length < 2) return null;
  const repoId = item.repo_id;
  const planned = children.map((c) => ({ id: c.id, repo_id: repoId, title: c.title, summary: null, category_hint: PRICED_KINDS.has(c.kind) ? c.kind : item.discussion_kind }));
  try {
    const attach = await planEnvelope({ accountId: input.accountId, scope: "item", operator: input.operator })(client, planned);
    return (await attach(client, input.workItemId)).envelope_id;
  } catch (err) {
    // An item that cannot be priced has no pre-fill and this click takes no amount: the approval stands, as it did before, and the children stay held.
    if (err instanceof AmountRequiredError) return null;
    throw err;
  }
}

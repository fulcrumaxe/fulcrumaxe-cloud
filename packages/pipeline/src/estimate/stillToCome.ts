import type { PoolClient } from "pg";
import { envelopeSpentUsd, itemSpentUsd } from "@fx/spend";
import { estimateItem } from "./estimateItem.js";

/** The kinds `estimateItem` can price. */
const PRICED_KINDS: ReadonlySet<string> = new Set(["critical", "feature", "small", "bug", "doc"]);

/** What a planned part or follow-up is priced as: its own kind once it has a priced one, else its parent's discussion's. */
export const plannedCategory = (kind: string | null, discussionKind: string | null): string | null => (kind !== null && PRICED_KINDS.has(kind) ? kind : discussionKind);

/**
 * "Everything still to come" on a split's limit: what its items have spent or hold, plus, for every planned part and made follow-up that is not finished or stopped,
 * its estimated price less what it has already used. A part is priced for its build and reviews (it builds on the parent's Spec), a follow-up with its own Spec too.
 * This is the estimate a person can raise to once. It is NOT `needed_usd`, which is only what the next starts could take.
 *
 * Null when the limit is not a split's alone (another kind of item also draws on it), or when anything on it cannot be priced: then there is no figure to show.
 * An estimate, held nowhere. Must run inside a `withTenant` transaction for `accountId`.
 */
export async function stillToComeUsd(client: PoolClient, input: { accountId: string; envelopeId: string }): Promise<number | null> {
  const { accountId, envelopeId } = input;
  // A split parent: it has planned parts that are not follow-ups.
  const isSplit = (id: string): string =>
    `EXISTS (SELECT 1 FROM work_items k WHERE k.account_id = $1 AND k.parent_id = ${id} AND k.planned_pr_key IS NOT NULL AND k.follow_up_id IS NULL)`;
  const others = await client.query(
    // An item retired into its root still draws on the limit (its spend counts) but has nothing to come, so it is not another kind of item on it.
    `SELECT 1 FROM work_items w WHERE w.account_id = $1 AND w.envelope_id = $2 AND NOT ${isSplit("w.id")} AND NOT (w.planned_pr_key IS NOT NULL AND ${isSplit("w.parent_id")})
        AND NOT EXISTS (SELECT 1 FROM work_item_supersedes s WHERE s.account_id = $1 AND s.old_work_item_id = w.id) LIMIT 1`,
    [accountId, envelopeId],
  );
  if (others.rows.length > 0) return null;
  const { rows: items } = await client.query<{ id: string; repo_id: string | null; title: string; kind: string | null; follow_up: boolean; discussion_kind: string | null; open: boolean }>(
    `SELECT w.id, w.repo_id, w.title, w.kind, w.follow_up_id IS NOT NULL AS follow_up, d.kind AS discussion_kind,
            w.stage NOT IN ('merged', 'closed_unmerged', 'closed') AND w.halted_at IS NULL AS open
       FROM work_items w JOIN work_items p ON p.account_id = w.account_id AND p.id = w.parent_id
       LEFT JOIN discussions d ON d.account_id = p.account_id AND d.id = p.discussion_id
      WHERE w.account_id = $1 AND p.envelope_id = $2 AND w.planned_pr_key IS NOT NULL AND (w.envelope_id IS NULL OR w.envelope_id = $2) AND ${isSplit("p.id")}`,
    [accountId, envelopeId],
  );
  if (items.length === 0) return null;
  let total = await envelopeSpentUsd(client, accountId, envelopeId);
  for (const item of items) {
    if (!item.open) continue;
    if (item.repo_id === null) return null;
    const estimate = await estimateItem(client, { accountId, repoId: item.repo_id, category: plannedCategory(item.kind, item.discussion_kind), title: item.title, ...(!item.follow_up && { slotPhaseOnly: true }) });
    if (estimate.basis === "none") return null;
    total += Math.max(0, estimate.total_usd - (await itemSpentUsd(client, accountId, item.id)));
  }
  // Up to the cent: a limit rounded down would not cover it.
  return Math.ceil(Math.round(total * 10_000) / 100) / 100;
}

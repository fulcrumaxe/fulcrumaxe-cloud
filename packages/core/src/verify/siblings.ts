import type { PoolClient } from 'pg';
import { TERMINAL_WORK_ITEM_STAGES } from '../work-items/stages.js';

/**
 * Bug 174: the sibling gate of the post-merge check. The children of a split parent (planned pull requests: `parent_id` and `planned_pr_key` set, not a follow-up) are each
 * checked against the parent's WHOLE criteria list, so a child that merged alone would be judged on UI a sibling has yet to build. Therefore ONE row serves a split family:
 *
 *  - While any sibling is unfinished (in no terminal stage: not merged, closed or closed unmerged) no child opens a row; a merged child waits.
 *  - When every sibling is finished, the LAST-merged child opens the row (the intake's `siblingGateOpenSql`); its deploy includes every sibling's merge. A sibling that ended
 *    without merging is simply finished: its criteria are not marked verified, the row's list is unchanged and its journeys will not pass.
 *  - Every earlier-merged child has no row of its own. Its card MIRRORS the shared row (`resolveVerifyHome` finds it), so it can show no verdict that no check produced.
 *
 * All of it is derived on each read from the work items and the rows: nothing is stamped (so no migration), and an undo (a reopened sibling, a verify-again) just moves the answer.
 * An item with no parent, or whose parent has a single planned child, is not a family and nothing here applies to it.
 */

const TERMINAL_SQL = TERMINAL_WORK_ITEM_STAGES.map((s) => `'${s}'`).join(', ');

/** SQL: planned siblings `k` of item `w` (same parent, planned, not a follow-up), `k` other than `w` itself. */
const otherSiblingSql = (k: string, w: string): string =>
  `${k}.account_id = ${w}.account_id AND ${k}.parent_id = ${w}.parent_id AND ${k}.planned_pr_key IS NOT NULL AND ${k}.follow_up_id IS NULL AND ${k}.id <> ${w}.id`;
const isPlannedChildSql = (w: string): string => `${w}.parent_id IS NOT NULL AND ${w}.planned_pr_key IS NOT NULL AND ${w}.follow_up_id IS NULL`;
/** SQL: when item `x` merged (its newest move into `merged`). */
const mergedAtSql = (x: string): string =>
  `(SELECT max(t.created_at) FROM work_item_transitions t WHERE t.account_id = ${x}.account_id AND t.work_item_id = ${x}.id AND t.to_stage = 'merged')`;

/** The driver facts that say the PRODUCT merged an item's pull request (the intake's only door: an item without one is never a verify candidate). */
export const PRODUCT_MERGE_KINDS_SQL = "'merged_by_gate', 'merged_via_queue'";
/** SQL: the item `x` is intake-eligible by its merge fact: a product-merge fact naming a pull request. The intake and the gate's last-merged rule both read this one text. */
export const productMergedSql = (x: string): string =>
  `EXISTS (SELECT 1 FROM work_item_driver_events d WHERE d.account_id = ${x}.account_id AND d.work_item_id = ${x}.id AND d.kind IN (${PRODUCT_MERGE_KINDS_SQL}) AND d.pr_number IS NOT NULL)`;

/**
 * SQL (a boolean expression on the work item aliased `w`): the intake may open a row for `w` now. True for an item outside a family; for a family member only when no sibling is
 * unfinished and `w` is the last of the merged siblings the intake can take (those with a product-merge fact: latest merge, the larger id on a tie). A sibling merged outside the
 * product has no row and never becomes the holder: it mirrors, and when NO sibling is eligible nothing opens (as for any non-product merge). A parameterless text, so it sits in a WHERE beside the rest.
 */
export const siblingGateOpenSql = (w = 'w'): string =>
  `(NOT (${isPlannedChildSql(w)} AND EXISTS (SELECT 1 FROM work_items k WHERE ${otherSiblingSql('k', w)}))
    OR (${productMergedSql(w)}
        AND NOT EXISTS (SELECT 1 FROM work_items k WHERE ${otherSiblingSql('k', w)} AND k.stage NOT IN (${TERMINAL_SQL}))
        AND NOT EXISTS (SELECT 1 FROM work_items k WHERE ${otherSiblingSql('k', w)} AND k.stage = 'merged' AND ${productMergedSql('k')}
                          AND (${mergedAtSql('k')}, k.id) > (${mergedAtSql(w)}, ${w}.id))))`;

export interface FamilyMember {
  id: string;
  stage: string;
  /** The child's plan key (`^[a-z0-9-]{1,32}$`): a planned child never has an issue number (a CHECK), so this is its name when no pull request is known. */
  key: string;
  pr_number: number | null;
  merged_at: Date | null;
  has_row: boolean;
}

/** The planned family of an item (itself included), or null when it is not in one (no parent, not planned, a follow-up, or the only planned child). */
export async function readFamily(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<FamilyMember[] | null> {
  const { rows } = await client.query<{ id: string; stage: string; key: string; pr_number: number | null; merged_at: Date | null; has_row: boolean }>(
    `SELECT k.id, k.stage, k.planned_pr_key AS key, ${mergedAtSql('k')} AS merged_at,
            (SELECT d.pr_number FROM work_item_driver_events d WHERE d.account_id = k.account_id AND d.work_item_id = k.id AND d.pr_number IS NOT NULL ORDER BY d.created_at DESC, d.seq DESC LIMIT 1) AS pr_number,
            EXISTS (SELECT 1 FROM verify_rows r WHERE r.account_id = k.account_id AND r.work_item_id = k.id) AS has_row
       FROM work_items w
       JOIN work_items k ON k.account_id = w.account_id AND k.parent_id = w.parent_id AND k.planned_pr_key IS NOT NULL AND k.follow_up_id IS NULL
      WHERE w.id = $1::uuid AND ${isPlannedChildSql('w')}
      ORDER BY k.planned_pr_key, k.id`,
    [workItemId],
  );
  if (rows.length < 2 || !rows.some((r) => r.id === workItemId)) return null;
  return rows.map((r) => ({ id: r.id, stage: r.stage, key: r.key, pr_number: r.pr_number, merged_at: r.merged_at, has_row: r.has_row }));
}

/** Pure: the earliest-listed sibling (other than the item) that is still unfinished, or null when every one is finished. */
export function unfinishedSibling(family: readonly FamilyMember[], workItemId: string): FamilyMember | null {
  return family.find((m) => m.id !== workItemId && !(TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(m.stage)) ?? null;
}

/**
 * The item whose verify rows a card shows: its own when it has any (a row of its own wins, so a family checked before this gate existed reads as it did), else, for a MERGED
 * member of a family, the sibling that holds the shared row (the newest row among them), else the item itself.
 */
export async function resolveVerifyHome(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<{ homeId: string; mirrored: boolean }> {
  const own = await client.query(`SELECT 1 FROM verify_rows WHERE work_item_id = $1::uuid LIMIT 1`, [workItemId]);
  if (own.rows.length > 0) return { homeId: workItemId, mirrored: false };
  const { rows } = await client.query<{ id: string }>(
    `SELECT r.work_item_id AS id
       FROM work_items w
       JOIN work_items k ON k.account_id = w.account_id AND k.parent_id = w.parent_id AND k.planned_pr_key IS NOT NULL AND k.follow_up_id IS NULL AND k.id <> w.id
       JOIN verify_rows r ON r.account_id = k.account_id AND r.work_item_id = k.id
      WHERE w.id = $1::uuid AND w.stage = 'merged' AND ${isPlannedChildSql('w')}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 1`,
    [workItemId],
  );
  return typeof rows[0]?.id === 'string' ? { homeId: rows[0].id, mirrored: true } : { homeId: workItemId, mirrored: false };
}

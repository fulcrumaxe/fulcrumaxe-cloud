import type { PoolClient } from 'pg';
import { blockingReasons } from './mergeReadiness.js';

/**
 * A paired item that passed review and that the merge check stopped only because the public default branch has since changed files it changes too (one that
 * merged before it). The private default branch is then merged into its branch, its public pull request is published again and the new head is reviewed
 * (`overlapUpdate` in the worker's planePublish.ts). Everything here is read from records.
 */

/** On the build's executor run: one such update, `{ from, head }` being the private head before and after it. */
export const OVERLAP_UPDATE_EVENT = 'plane.overlap_update';

/**
 * The most such updates one item gets by itself. Each needs a further change to have merged on shared files, so this is far above what a handful of items
 * built side by side needs; it only ends a loop nobody foresaw. It is counted apart from the merge-conflict rounds and from the retries of a failed publish.
 */
export const OVERLAP_UPDATES_MAX = 8;

/** The heads these updates made for one item. */
export async function countOverlapUpdates(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(DISTINCT e.payload->>'head')::int AS n FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
      WHERE e.account_id = $1::uuid AND r.work_item_id = $2::uuid AND e.kind = $3`, [accountId, workItemId, OVERLAP_UPDATE_EVENT]);
  return rows[0]?.n ?? 0;
}

/** What the merge check says of a paired item that only what merged before it holds. */
const OVERTAKEN = ['overlap_unreviewed', 'ordered_resource_out_of_order'];

/**
 * `update`: the newest merge check is about the private head the public pull request shows now, and shared files are all that holds the merge. `ask`: that
 * update has reached the public pull request and the new head has not been looked at yet. `renumber`: a number was taken as well, and no round for it has
 * stopped: the review is looked at again, and its renumber round takes the private default branch in itself. Null: none of these.
 */
export async function readOverlapUpdateDue(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<'update' | 'ask' | 'renumber' | null> {
  const { rows } = await client.query<{ reasons: string[]; gate_head: string; source_head: string; updated: boolean; stopped: boolean }>(
    `SELECT g.reasons, g.head_sha AS gate_head, p.source_head,
            EXISTS (SELECT 1 FROM work_item_driver_events s WHERE s.account_id = w.account_id AND s.work_item_id = w.id AND s.kind IN ('stopped', 'escalated') AND s.seq > g.seq) AS stopped,
            EXISTS (SELECT 1 FROM run_events u JOIN agent_runs x ON x.account_id = u.account_id AND x.id = u.run_id
                     WHERE u.account_id = w.account_id AND x.work_item_id = w.id AND u.kind = $3 AND u.payload->>'head' = p.source_head AND u.payload->>'from' = g.head_sha) AS updated
       FROM work_items w
       JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id AND p.repo_id = w.repo_id AND p.state = 'pr_opened' AND p.managed_by_person_at IS NULL
       JOIN repo_pairing r ON r.account_id = w.account_id AND r.repo_id = w.repo_id AND lower(r.code_repo) = lower(p.code_repo)
       CROSS JOIN LATERAL (SELECT e.code, e.reasons, e.head_sha, e.seq FROM work_item_driver_events e WHERE e.account_id = w.account_id AND e.work_item_id = w.id AND e.kind = 'merge_gate' ORDER BY e.seq DESC LIMIT 1) g
      WHERE w.account_id = $1::uuid AND w.id = $2::uuid AND w.stage = 'review_passed' AND w.halted_at IS NULL AND w.stack_parent_id IS NULL
        AND g.code = 'ready_human_merges' AND g.head_sha IS NOT NULL AND p.source_head IS NOT NULL
      LIMIT 1`, [accountId, workItemId, OVERLAP_UPDATE_EVENT]);
  const found = rows[0];
  const blocking = found ? blockingReasons(found.reasons) : [];
  if (!found || blocking.length === 0 || !blocking.every((reason) => OVERTAKEN.includes(reason))) return null;
  if (blocking.includes('ordered_resource_out_of_order')) return found.gate_head === found.source_head && !found.stopped ? 'renumber' : null;
  if (found.gate_head !== found.source_head) return found.updated ? 'ask' : null;
  return (await countOverlapUpdates(client, accountId, workItemId)) < OVERLAP_UPDATES_MAX ? 'update' : null;
}

/** The card's sentence while such an update is due: what the item waits for. */
export async function readOverlapWaitSentence(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<string | null> {
  const due = await readOverlapUpdateDue(client, accountId, workItemId);
  if (due === 'update') return 'Waits for the private repository to receive what merged in the public one, which changed files this also changes; then it is brought up to date and reviewed again by itself.';
  if (due === 'renumber') return 'Waits for the private repository to receive what merged in the public one, which took the same number; then it is renumbered and reviewed again by itself.';
  return null;
}

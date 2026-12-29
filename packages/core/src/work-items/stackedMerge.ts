import type { PoolClient } from 'pg';
import { recordDriverEvent } from './driverEvents.js';
import { recordStage } from './recordStage.js';
import { isLegalStageTransition, WorkItemHaltedError } from './stages.js';

/**
 * D#598: a stacked item's pull request can be merged into its parent's branch. That work is not in the main branch, so the item is not `merged`: it goes to Needs a
 * person with a fixed reason, which also gives up its build slot. GitHub moves a stacked pull request to the main branch when the parent's merges first, and a merge
 * from there is an ordinary one.
 */
export const STACKED_MERGED_OFF_MAIN = 'stacked_merged_off_main';

export const STACKED_MERGED_OFF_MAIN_SENTENCE =
  'This pull request was merged into a branch other than main, so it is not counted as merged. Check main once the work it builds on is there: if this change is in it, close this item; if not, plan the change again as a new item.';

/**
 * Records a merge that did not go into the default branch. False: the item is not stacked, so the caller records the merge as it always did. True: the item is
 * stacked and has been dealt with here (moved to Needs a person, or left as it is because it can no longer move there: closed, say).
 */
export async function recordStackedMergeOffMain(
  client: PoolClient,
  input: { workItemId: string; prNumber: number; at: Date; source: 'webhook'; sourceRef: string },
): Promise<boolean> {
  const item = (await client.query<{ account_id: string; stage: string; stack_parent_id: string | null }>('SELECT account_id, stage, stack_parent_id FROM work_items WHERE id = $1::uuid FOR UPDATE', [input.workItemId])).rows[0];
  if (!item || item.stack_parent_id === null) return false;
  if (item.stage !== 'needs_human') {
    if (!isLegalStageTransition(item.stage, 'needs_human')) return true;
    try {
      await recordStage(client, { workItemId: input.workItemId, toStage: 'needs_human', at: input.at, source: input.source, sourceRef: input.sourceRef });
    } catch (err) {
      // A move into Needs a person is open to a stopped item, so this is not expected; if it is ever refused, the item still is not merged.
      if (err instanceof WorkItemHaltedError) return true;
      throw err;
    }
  }
  await recordDriverEvent(client, item.account_id, { workItemId: input.workItemId, kind: 'escalated', dedupeKey: `${STACKED_MERGED_OFF_MAIN}:${input.prNumber}`, code: STACKED_MERGED_OFF_MAIN, prNumber: input.prNumber });
  return true;
}

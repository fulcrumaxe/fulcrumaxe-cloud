import type { PoolClient } from 'pg';
import { RUNNER_VERDICT_PR_SQL } from './activity.js';

/** The `run_events` kind an executor run of a paired sandbox build carries once the PLATFORM has opened its private pull request (`{ outcome, pr }`; packages/worker planePublish.ts writes it). */
export const PRIVATE_PR_MARKER = 'plane.private_pr';

/**
 * The number in that record. A paired sandbox run opens no pull request and its agent reports none, so this record is the only place the number is until a
 * reviewer is dispatched. Written by the platform, so it outranks the agent's envelope. Read from the run's own rows (`agent_runs`).
 */
const PRIVATE_PR_SQL = `(SELECT CASE WHEN m.payload->>'pr' ~ '^[0-9]{1,9}$' THEN m.payload->>'pr' END
    FROM run_events m WHERE agent_runs.role = 'executor' AND m.account_id = agent_runs.account_id AND m.run_id = agent_runs.id AND m.kind = '${PRIVATE_PR_MARKER}'
    ORDER BY m.seq DESC LIMIT 1)`;

/**
 * D#598 P3b: what a stacked item's parent has, read from our own rows: the parent's id (the item's `stack_parent_id`) and the number of the
 * pull request the parent's runs recorded, or null when no run of the parent has named one. This is a pointer, never a fact about the pull
 * request: whether it is open, merged or at which commit is asked of GitHub when it matters. The sources, in order within a run: a reviewer's
 * dispatch target, a runner's recorded number, the number the platform recorded when it opened a paired sandbox build's private pull request,
 * then the number an executor's envelope reports.
 *
 * Run it on a tenant-scoped client (`withTenant`).
 */
export interface StackParentPull {
  parentId: string;
  /** The parent's repository, as the parent's own row says. */
  parentRepoId: string | null;
  prNumber: number | null;
}

export async function readStackParentPull(client: PoolClient, workItemId: string): Promise<StackParentPull | null> {
  const parent = await client.query<{ id: string; repo_id: string | null }>(
    `SELECT p.id, p.repo_id FROM work_items w JOIN work_items p ON p.id = w.stack_parent_id AND p.account_id = w.account_id WHERE w.id = $1`,
    [workItemId],
  );
  if (parent.rows.length === 0) return null;
  const p = parent.rows[0]!;
  const prNumber = await readItemPullNumber(client, p.id);
  return { parentId: p.id, parentRepoId: p.repo_id, prNumber };
}

/**
 * The number of the pull request an item's own records name, or null: the newest run that recorded one (the rule above). It is read from the item's runs
 * only, never from a receipt, a comment or any text a model wrote. D#7 DP6a-WIRING uses it to pin the receipt block's client to one pull request.
 */
export async function readItemPullNumber(client: PoolClient, workItemId: string): Promise<number | null> {
  const runs = await client.query<{ pr_number: string | null }>(
    `SELECT COALESCE(CASE WHEN role <> 'executor' THEN dispatch_pr_number::text END,
                     ${RUNNER_VERDICT_PR_SQL},
                     ${PRIVATE_PR_SQL},
                     CASE WHEN envelope->>'pr_number' ~ '^[0-9]{1,9}$' THEN envelope->>'pr_number' END) AS pr_number
       FROM agent_runs WHERE work_item_id = $1::uuid ORDER BY created_at DESC, id DESC LIMIT 100`,
    [workItemId],
  );
  const hit = runs.rows.find((r) => r.pr_number !== null && Number(r.pr_number) > 0);
  return hit ? Number(hit.pr_number) : null;
}

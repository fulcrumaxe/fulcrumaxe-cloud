/**
 * The times a comparison of the two mains is booked at, and the booking a merge check's hold makes. Nothing is imported but types: the driver events
 * (which `planeParityChecks.ts` reaches, through the Inbox's requests) call into this file.
 */
import type { PoolClient } from 'pg';

/** How long after a push the check is due: pushes tend to come in bursts, and one check covers them. */
export const PARITY_DUE_AFTER_SECONDS = 60;
/** How soon a pairing that is not in step is compared again while it has items in flight (`applyParityOutcome`). */
export const PARITY_BEHIND_RECHECK_SECONDS = 300;

/** What the merge check says of an item whose hold ends only once private main has what public main has. */
const HOLDS_ENDED_BY_PRIVATE_MAIN = ['overlap_unreviewed', 'ordered_resource_out_of_order'];

/**
 * Books a comparison each time the merge check, a person's press included, answers with such a hold: the push that moved public main may have been compared
 * before the item existed, or not heard at all. The check is asked again often, so no comparison comes sooner than the usual repeat after the last one.
 */
export async function markParityDueForHold(client: Pick<PoolClient, 'query'>, input: { accountId: string; workItemId: string; reasons: readonly string[] }): Promise<void> {
  if (!input.reasons.some((reason) => HOLDS_ENDED_BY_PRIVATE_MAIN.includes(reason))) return;
  await client.query(
    `INSERT INTO plane_parity_checks (repo_id, account_id, due_at)
     SELECT g.repo_id, g.account_id, now() + make_interval(secs => $3::integer) FROM work_items w JOIN repo_pairing g ON g.account_id = w.account_id AND g.repo_id = w.repo_id
      WHERE w.account_id = $1::uuid AND w.id = $2::uuid AND account_is_active($1::uuid)
     ON CONFLICT (repo_id) DO UPDATE SET due_at = LEAST(plane_parity_checks.due_at, GREATEST(EXCLUDED.due_at, plane_parity_checks.checked_at + make_interval(secs => $4::integer)))`,
    [input.accountId, input.workItemId, PARITY_DUE_AFTER_SECONDS, PARITY_BEHIND_RECHECK_SECONDS],
  );
}

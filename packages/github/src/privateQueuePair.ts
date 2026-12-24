import type { PoolClient } from 'pg';

/** The pull request number and head the item's own facts name, for a queue delivery. `determined: false`: they could not be tied to the delivery. */
export interface QueuePair {
  prNumber: number;
  headSha: string;
  determined: boolean;
}

/**
 * The one place a queue delivery of a paired item's PUBLIC pull request is turned into the private pair. The merge gate's facts, and every reader of the queue (the card,
 * the retry rule, the receipt, the hold), use the private number and head, and GitHub's delivery names the public ones. Anything that is not the item's public pull request
 * (one plane, or the private copy), and a pull request a runner merges (its facts are public from the start), answers the delivery's own pair.
 * Scoped to the item and to the code repository's own name, so one item's private number is never read as another item's public one.
 */
export async function privateQueuePair(client: PoolClient, accountId: string, workItemId: string, delivery: { repoFullName: string; prNumber: number; headSha: string }): Promise<QueuePair> {
  const own: QueuePair = { prNumber: delivery.prNumber, headSha: delivery.headSha, determined: true };
  const push = (
    await client.query<{ head_sha: string | null; source_head: string | null }>(
      'SELECT head_sha, source_head FROM plane_pushes WHERE account_id = $1 AND work_item_id = $2 AND lower(code_repo) = lower($3) AND pr_number = $4 ORDER BY created_at DESC, id DESC LIMIT 1',
      [accountId, workItemId, delivery.repoFullName, delivery.prNumber],
    )
  ).rows[0];
  if (push === undefined) return own;
  const fact = async (where: string, params: unknown[] = []): Promise<{ code: string | null; pr_number: number; head_sha: string | null } | undefined> =>
    (
      await client.query<{ code: string | null; pr_number: number; head_sha: string | null }>(
        `SELECT code, pr_number, head_sha FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND pr_number IS NOT NULL AND ${where} ORDER BY seq DESC LIMIT 1`,
        [accountId, workItemId, ...params],
      )
    ).rows[0];
  // What the gate sent: its fact holds the private pair, and its key names the public head.
  const sent = await fact("kind = 'merge_gate' AND code = 'merge_enqueued' AND head_sha IS NOT NULL AND dedupe_key LIKE '%:' || $3 || ':merge_enqueued'", [delivery.headSha]);
  if (sent !== undefined && sent.head_sha !== null) return { prNumber: sent.pr_number, headSha: sent.head_sha, determined: true };
  if ((await fact("kind = 'merge_gate'"))?.code === 'merge_delegated') return own;
  // The delivery arrived before the gate wrote its own fact (or a person queued it): the push record names the private head the public one was built from.
  const reviewed = await fact("kind IN ('merge_gate', 'review_status')");
  if (reviewed !== undefined && push.source_head !== null && push.head_sha === delivery.headSha) return { prNumber: reviewed.pr_number, headSha: push.source_head, determined: true };
  const arm = (await fact("kind = 'merge_enqueued' AND head_sha IS NOT NULL")) ?? reviewed;
  return arm !== undefined && arm.head_sha !== null ? { prNumber: arm.pr_number, headSha: arm.head_sha, determined: false } : { ...own, determined: false };
}

import type { PoolClient } from 'pg';

/**
 * D#7 part 1 of 2 (migration 1233): marks a class 2 receipt (`human_over_the_loop`) reviewed, through `receipt_review_mark` -- the only
 * write path to `receipt_reviews`. `client` is a `withTenant` client on the session's account; the account and the user come from the
 * session, not from this call. A second call, by the same member or a different one, writes nothing and answers the first call's
 * `reviewedAt`/`reviewedBy` with `created: false`.
 */
export async function markReceiptReviewed(
  client: PoolClient,
  receiptId: string,
): Promise<{ reviewedAt: string; reviewedBy: string | null; created: boolean }> {
  const { rows } = await client.query<{ o_reviewed_at: Date; o_reviewed_by: string | null; o_created: boolean }>(
    'SELECT * FROM receipt_review_mark($1::uuid)',
    [receiptId],
  );
  const row = rows[0]!;
  return { reviewedAt: row.o_reviewed_at.toISOString(), reviewedBy: row.o_reviewed_by, created: row.o_created };
}

/**
 * How many of the account's class 2 receipts, created at or after `since`, nobody has reviewed and nothing has reversed (a refused
 * reversal still counts as looked at, same as a recorded one). The "not reversed" half is the same predicate `can_review` uses on the
 * work item card (packages/api/src/routes/receipts.ts), so the two cannot drift. Both negatives are `NOT EXISTS`, never a join, so a
 * receipt with several reversal attempts is never counted more than once.
 *
 * No caller yet: part 2 (the periodic digest and its one allowed interruption) is the first reader, and its `since` bound must keep the
 * receipts that pre-date this change -- which all read unreviewed -- out of the first digest. That is intended here, not an oversight.
 */
export async function countUnreviewedClass2(client: PoolClient, accountId: string, since: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM decision_receipts d
      WHERE d.account_id = $1::uuid
        AND d.class = 'human_over_the_loop'
        AND d.created_at >= $2::timestamptz
        AND d.reverses_receipt_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM receipt_reviews rv WHERE rv.receipt_id = d.id AND rv.account_id = d.account_id)
        AND NOT EXISTS (SELECT 1 FROM decision_receipts rr WHERE rr.account_id = d.account_id AND rr.reverses_receipt_id = d.id)`,
    [accountId, since],
  );
  return rows[0]!.n;
}

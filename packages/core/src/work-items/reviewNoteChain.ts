import type { PoolClient } from 'pg';
import { joinReviewNotes, readReviewNote, type ReviewNote } from './reviewNote.js';

/**
 * The notes left by the runs of one review: the run asked about and its parents, as far as they are the same seat on the same head. Only a run that ended at its time warning
 * (`timed_out`) has one. `includeSelf` false reads the parents only. The caller's transaction carries the tenant context.
 */
export async function readChainNote(client: PoolClient, runId: string, includeSelf: boolean): Promise<ReviewNote | null> {
  const { rows } = await client.query<{ note: unknown }>(
    `WITH RECURSIVE chain AS (
       SELECT id, account_id, parent_run_id, role, head_sha, status, envelope->'note' AS note, 0 AS depth FROM agent_runs WHERE id = $1
       UNION ALL
       SELECT p.id, p.account_id, p.parent_run_id, p.role, p.head_sha, p.status, p.envelope->'note', c.depth + 1
         FROM agent_runs p JOIN chain c ON p.account_id = c.account_id AND p.id = c.parent_run_id
        WHERE p.role = c.role AND p.head_sha = c.head_sha AND c.depth < 32)
     SELECT note FROM chain WHERE depth >= $2 AND status = 'timed_out' AND note IS NOT NULL ORDER BY depth DESC`,
    [runId, includeSelf ? 0 : 1],
  );
  return joinReviewNotes(rows.map((r) => readReviewNote(r.note)).filter((n): n is ReviewNote => n !== null));
}

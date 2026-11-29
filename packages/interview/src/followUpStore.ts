import { withTenant } from '@fx/db/src/withTenant.js';
import type { FollowUp } from './followUp.js';
import type { InterviewCtx } from './types.js';

/**
 * What a section's follow-up looks like in `interview_sessions.followups`. `text` is the model's question, kept so the app can show it; the PRD body is built
 * from the answers alone, so it never reaches the body (the person's answer to it renders under the fixed label "Additional detail").
 */
export interface StoredFollowUp {
  status: FollowUp['status'];
  text: string;
  conflicts_with: string | null;
  at: string;
}

/**
 * Stores one section's follow-up on the caller's own live session, in one statement guarded by `rev` (the rev the follow-up was asked at), so a session that changed
 * since is left alone: 'stale'. A section that already has a follow-up is never overwritten ('stale' too: the first one stands). Other sections' follow-ups are kept.
 */
export async function storeFollowUp(
  ctx: Pick<InterviewCtx, 'pool' | 'principal'>,
  input: { sessionId: string; rev: number; sectionId: string; followUp: FollowUp },
): Promise<'stored' | 'stale'> {
  const { accountId, userId } = ctx.principal;
  const value: StoredFollowUp = { status: input.followUp.status, text: input.followUp.followUp ?? '', conflicts_with: input.followUp.conflictsWith, at: new Date().toISOString() };
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE interview_sessions SET followups = followups || jsonb_build_object($1::text, $2::jsonb)
        WHERE id = $3 AND account_id = $4 AND created_by = $5 AND rev = $6 AND status IN ('active', 'capped') AND NOT (followups ? $1::text)`,
      [input.sectionId, JSON.stringify(value), input.sessionId, accountId, userId, input.rev],
    );
    return rowCount === 1 ? 'stored' : 'stale';
  });
}

import { withTenant } from '@fx/db/src/withTenant.js';
import { PROJECT_INTERVIEWER_LIMITS } from '@fx/core/src/run-limits/limits.js';
import type { TurnRefusal } from './turnLedger.js';
import type { InterviewCtx } from './types.js';

/** D#291 section 3 bounds on a model-help turn. Per interview: $2 and 30 calls (the role default). Per account: USD a day by plan. Per person: calls a minute. */
export const INTERVIEW_MAX_TURNS = PROJECT_INTERVIEWER_LIMITS.max_turns;
export const ACCOUNT_DAY_USD = { unpaid: 10, paid: 40 } as const;
export const USER_CALLS_PER_MINUTE = 10;

export type BoundRefusal = TurnRefusal | 'account_day_limit' | 'too_many_requests';

/** What the caller measured before a call. `worstMicroUsd` is the hold this turn would take; `daySpentMicroUsd` is what the account's last 24 hours already hold or spent. */
export interface BoundInput {
  hostedPlanPaid: boolean;
  sessionTurnCount: number;
  userCallsLastMinute: number;
  daySpentMicroUsd: number;
  worstMicroUsd: number;
}

/** The first bound a turn breaks, or null. The session's own dollar cap is the ledger's job (`budget_reached` from admission); the turn count is checked here, before any hold. */
export function checkBounds(i: BoundInput): BoundRefusal | null {
  if (i.sessionTurnCount >= INTERVIEW_MAX_TURNS) return 'budget_reached';
  if (i.userCallsLastMinute >= USER_CALLS_PER_MINUTE) return 'too_many_requests';
  const limit = (i.hostedPlanPaid ? ACCOUNT_DAY_USD.paid : ACCOUNT_DAY_USD.unpaid) * 1_000_000;
  return i.daySpentMicroUsd + i.worstMicroUsd > limit ? 'account_day_limit' : null;
}

/** The person's own turns in the last minute, counted from the turn rows each admitted call writes (a failed call still counts). */
export async function countUserCallsLastMinute(ctx: Pick<InterviewCtx, 'pool' | 'principal'>): Promise<number> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM interview_turns t JOIN interview_sessions s ON s.account_id = t.account_id AND s.id = t.session_id
        WHERE t.account_id = $1 AND s.account_id = $1 AND s.created_by = $2 AND t.created_at > now() - interval '1 minute'`,
      [accountId, userId],
    );
    return Number(rows[0]!.n);
  });
}

const WORDS: Record<BoundRefusal, string> = {
  budget_reached: 'This interview has reached its limit. Finish with what you have, or raise the limit.',
  turn_in_flight: 'The last question is still being checked. Wait a moment, then try again.',
  session_not_active: 'This interview is finished or closed, so it cannot ask for more help.',
  interview_unpriced: 'The model you picked cannot be used for interview help yet. The fixed questions still work.',
  account_day_limit: "Your account has used today's interview help. The fixed questions still work, and help returns tomorrow.",
  too_many_requests: 'You are going a little fast. Wait a minute, then try again.',
};
/** Plain words for a refusal, for the app to show. Never a code, never a number the person cannot act on. */
export const refusalWords = (code: BoundRefusal): string => WORDS[code];

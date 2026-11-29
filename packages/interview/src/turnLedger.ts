import { withTenant } from '@fx/db/src/withTenant.js';
import { priceUsageMicroUsd, worstCaseMicroUsd, type TurnUsage } from '@fx/core/src/assistant/conversations.js';
import { NotFoundError, type InterviewCtx } from './types.js';

/**
 * PI-2b: the interview's turn ledger (migration 1126), the assistant's hold pattern on an interview session. A model call is admitted by a hold
 * of its worst case, and settled once at its real cost; the figures come from the same price table the assistant uses. Nothing here calls a model:
 * `runMeteredTurn` is the one door a call goes through, and it never runs the call without a hold.
 */
export type LedgerCtx = Pick<InterviewCtx, 'pool' | 'principal'>;
export type { TurnUsage };

/** A settle for a hold that is unknown, another session's or already settled. Nothing was changed. */
export class InterviewHoldRefusedError extends Error {
  readonly code = 'interview_hold_refused';
  constructor() {
    super('interview_hold_refused');
    this.name = 'InterviewHoldRefusedError';
  }
}

export type TurnRefusal = 'budget_reached' | 'turn_in_flight' | 'session_not_active' | 'interview_unpriced' | 'account_day_limit' | 'too_many_requests' | 'already_asked';
export type AdmitResult = { admitted: true; holdId: string; heldMicroUsd: number } | { admitted: false; code: TurnRefusal };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFUSAL: Record<string, TurnRefusal> = {
  cap: 'budget_reached',
  max_turns: 'budget_reached',
  in_flight: 'turn_in_flight',
  not_active: 'session_not_active',
  already_asked: 'already_asked',
  rate: 'too_many_requests',
  day: 'account_day_limit',
};

function mapDbError(err: unknown): unknown {
  if ((err as { message?: string } | null)?.message === 'interview_hold_refused') return new InterviewHoldRefusedError();
  // 42501: not the session's owner, not a member, or an unknown session: all read as "not found".
  if ((err as { code?: string } | null)?.code === '42501') return new NotFoundError('interview: no such session');
  return err;
}

/**
 * Admit a turn only if its worst case (input estimate plus max output, priced from the plan-data table) fits under the session's cap. The database decides every
 * other bound in the same call and under its own locks (migration 1132): 30 calls, one follow-up per `sectionId`, 10 calls a minute, the account's day. Nothing the caller measured is trusted.
 */
export async function admitTurn(
  ctx: LedgerCtx,
  input: { sessionId: string; model: string; inputTokensEstimate: number; maxOutputTokens: number; sectionId?: string },
): Promise<AdmitResult> {
  if (!UUID_RE.test(input.sessionId)) throw new NotFoundError('interview: no such session');
  const worst = worstCaseMicroUsd(input.model, input.inputTokensEstimate, input.maxOutputTokens);
  if (worst === undefined) return { admitted: false, code: 'interview_unpriced' };
  const { accountId, userId } = ctx.principal;
  try {
    return await withTenant(ctx.pool, accountId, userId, async (client) => {
      const { rows } = await client.query<{ out_hold: string | null; out_refused: string | null }>('SELECT * FROM interview_turn_charge($1, $2, $3::text)', [input.sessionId, worst, input.sectionId ?? null]);
      const r = rows[0];
      if (r?.out_hold) return { admitted: true, holdId: r.out_hold, heldMicroUsd: worst };
      return { admitted: false, code: REFUSAL[r?.out_refused ?? ''] ?? 'budget_reached' };
    });
  } catch (err) {
    throw mapDbError(err);
  }
}

async function settle(ctx: LedgerCtx, sessionId: string, holdId: string, actual: number | null, usage: TurnUsage | null): Promise<number> {
  if (!UUID_RE.test(sessionId)) throw new NotFoundError('interview: no such session');
  if (!UUID_RE.test(holdId)) throw new InterviewHoldRefusedError();
  const { accountId, userId } = ctx.principal;
  try {
    return await withTenant(ctx.pool, accountId, userId, async (client) => {
      const { rows } = await client.query<{ spent: string }>('SELECT interview_turn_settle($1, $2, $3, $4, $5) AS spent', [
        sessionId,
        holdId,
        actual,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
      ]);
      return Number(rows[0]!.spent);
    });
  } catch (err) {
    throw mapDbError(err);
  }
}

/** Settle ONE admitted turn, once, at its real usage. `usage: null` (the provider gave none) books the held worst case. Returns the session's spent total. */
export async function settleTurn(ctx: LedgerCtx, input: { sessionId: string; holdId: string; model: string; usage: TurnUsage | null }): Promise<number> {
  const actual = input.usage === null ? null : priceUsageMicroUsd(input.model, input.usage);
  if (actual === undefined) throw new RangeError('settleTurn: the model has no price');
  return settle(ctx, input.sessionId, input.holdId, actual, input.usage);
}

/** Close a hold for a turn that cost nothing (the provider refused it): settles at zero, once. */
export async function releaseTurn(ctx: LedgerCtx, input: { sessionId: string; holdId: string }): Promise<number> {
  return settle(ctx, input.sessionId, input.holdId, 0, null);
}

/** What the caller's account holds or spent on interview turns in the last 24 hours, in micro-USD: the figure the charge itself bounds. */
export async function accountDaySpentMicroUsd(ctx: LedgerCtx): Promise<number> {
  const { accountId, userId } = ctx.principal;
  try {
    return await withTenant(ctx.pool, accountId, userId, async (client) => Number((await client.query<{ v: string }>('SELECT interview_account_day_spent() AS v')).rows[0]!.v));
  } catch (err) {
    throw mapDbError(err);
  }
}

export type RanTurn<T> = { ran: true; value: T; spentMicroUsd: number } | { ran: false; code: TurnRefusal };

/**
 * The one door for a metered model call: admit, run `call` only when a hold exists, settle that hold exactly once, whatever `call` does.
 * A call that throws is settled at the held worst case, because a timed-out or half-read call may still have cost money, unless
 * `costOfFailure` says the provider refused it outright ('free'); the error is then rethrown. If the settle itself fails the hold stays open
 * and the session's TTL release frees it, which errs on the side of holding money, never of spending it.
 */
export async function runMeteredTurn<T>(
  ctx: LedgerCtx,
  input: { sessionId: string; model: string; inputTokensEstimate: number; maxOutputTokens: number; sectionId?: string },
  call: (hold: { holdId: string; heldMicroUsd: number }) => Promise<{ value: T; usage: TurnUsage | null }>,
  costOfFailure: (err: unknown) => 'free' | 'held' = () => 'held',
): Promise<RanTurn<T>> {
  const admitted = await admitTurn(ctx, input);
  if (!admitted.admitted) return { ran: false, code: admitted.code };
  const { holdId, heldMicroUsd } = admitted;
  let out: { value: T; usage: TurnUsage | null };
  try {
    out = await call({ holdId, heldMicroUsd });
  } catch (err) {
    const close = costOfFailure(err) === 'free' ? releaseTurn(ctx, { sessionId: input.sessionId, holdId }) : settleTurn(ctx, { ...input, holdId, usage: null });
    // fx-swallow-ok: the call's own error is the one the caller needs; an unsettled hold is freed by the TTL
    await close.catch(() => undefined);
    throw err;
  }
  const spentMicroUsd = await settleTurn(ctx, { sessionId: input.sessionId, holdId, model: input.model, usage: out.usage });
  return { ran: true, value: out.value, spentMicroUsd };
}

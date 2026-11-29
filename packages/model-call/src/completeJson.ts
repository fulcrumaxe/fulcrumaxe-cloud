import type { Pool } from 'pg';
import type { z } from 'zod';
import type { KekSource, Principal } from '@fx/model-connection';
import { replyFrom, type RequestParams } from './hosts.js';
import { callWithKey, ModelCallError } from './keyUse.js';
import { failOnStatus } from './providerStatus.js';

/** S2a: the account is `principal.accountId` and nothing else -- there is no accountId parameter anywhere. */
export interface ModelCallCtx {
  pool: Pool;
  platformOpsPool: Pool;
  principal: Principal;
  kek: KekSource;
  /** Tests inject a fake provider transport; production leaves it unset (global fetch). */
  fetchImpl?: typeof fetch;
}

export interface CompleteJsonParams<T> extends RequestParams {
  /** The caller's role (e.g. 'project-interviewer'); appears in error text only. */
  role: string;
  schema: z.ZodType<T>;
  timeoutMs: number;
}

export interface CompleteJsonResult<T> {
  /** null when the reply was not JSON or failed the schema: the caller treats that as "no follow-up". No retry. */
  value: T | null;
  /** null when the provider reported no complete count: unknown, never zero. The caller settles a null at its held worst case. */
  usage: { inputTokens: number; outputTokens: number } | null;
}

const HARD_TIMEOUT_MS = 30_000;

/**
 * One no-tools, no-streaming model call over the account's own key. Metering is the caller's job.
 * The key is read inside withTenant, whose transaction has ended before the provider call starts
 * (S2f), so no lock is held during it.
 */
export async function completeJson<T>(ctx: ModelCallCtx, p: CompleteJsonParams<T>): Promise<CompleteJsonResult<T>> {
  // S2h: under FX_FORBID_MODEL_CALLS only an injected (fake) transport may run; refuse before touching the DB.
  if (process.env.FX_FORBID_MODEL_CALLS === '1' && !ctx.fetchImpl) {
    throw new ModelCallError('forbidden', 'model-call: FX_FORBID_MODEL_CALLS is set');
  }
  const res = await callWithKey(ctx, ctx.fetchImpl ?? globalThis.fetch, Math.min(p.timeoutMs, HARD_TIMEOUT_MS), p);
  await failOnStatus(ctx, p.role, res);
  let reply: ReturnType<typeof replyFrom> = null;
  try {
    reply = replyFrom(res.provider, JSON.parse(res.text));
  } catch {
    // fx-swallow-ok: an unreadable envelope is handled just below, as a billed call of unknown size
  }
  // The call succeeded, so the provider may have billed it. An envelope we cannot read has an unknown cost, never a zero one:
  // no usage on the error means the caller settles at the held worst case.
  if (reply === null) throw new ModelCallError('empty_reply', 'model-call: the provider reply could not be read');
  // A reply with no readable text is a failure that carries what the provider reported, or nothing when it reported nothing.
  if (reply.text === null || reply.text.trim() === '') throw new ModelCallError('empty_reply', 'model-call: the provider returned an empty reply', undefined, reply.usage ?? undefined);
  let value: T | null = null;
  try {
    const parsed = p.schema.safeParse(JSON.parse(reply.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')));
    if (parsed.success) value = parsed.data;
  } catch {
    // fx-swallow-ok: not JSON is "no follow-up"
  }
  return { value, usage: reply.usage };
}

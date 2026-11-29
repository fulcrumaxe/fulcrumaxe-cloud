import type { ZodType } from 'zod';
import { worstCaseMicroUsd } from '@fx/core/src/assistant/conversations.js';
import { PROJECT_INTERVIEWER_LIMITS } from '@fx/core/src/run-limits/limits.js';
import { checkBounds, countUserCallsLastMinute, refusalWords, type BoundRefusal } from './caps.js';
import { FOLLOW_UP_MAX_OUTPUT_TOKENS, buildPrompt, followUpSchema, inputTokensUpperBound, isThinAnswer, validateFollowUp, type FollowUp, type FollowUpReply } from './followUp.js';
import { runMeteredTurn, type LedgerCtx, type TurnUsage } from './turnLedger.js';
import type { FinishManifestLookup, InterviewSession } from './types.js';

/** The model call, injected: the API passes `completeJson` over the account's own key. Thinking is always asked off, and the reply is JSON of the follow-up schema. */
export type CompleteFollowUp = (p: {
  role: string;
  system: string;
  messages: Array<{ role: 'user'; content: string }>;
  schema: ZodType<FollowUpReply>;
  maxOutputTokens: number;
  timeoutMs: number;
  model?: string;
  thinking: 'off';
}) => Promise<{ value: FollowUpReply | null; usage: TurnUsage | null }>;

export interface TurnDeps {
  ctx: LedgerCtx;
  manifests: FinishManifestLookup;
  complete: CompleteFollowUp;
  /** `priced` is the plan-data price key the ledger holds against; `callId` is the id sent to the provider (its default when unset). */
  model: { priced: string; callId?: string };
  hostedPlanPaid: boolean;
  /** What the account's last 24 hours hold or spent, in micro-USD, summed from the hold table. */
  daySpentMicroUsd: () => Promise<number>;
  timeoutMs?: number;
}

export type TurnOutcome =
  | { kind: 'followup'; followUp: FollowUp; spentMicroUsd: number }
  | { kind: 'thin'; thinQuestionIds: string[] }
  | { kind: 'skipped'; reason: 'already_asked' | 'unknown_section' | 'unknown_manifest' }
  | { kind: 'refused'; code: BoundRefusal; words: string }
  | { kind: 'failed'; reason: 'empty_reply'; spentMicroUsd: number };

const refused = (code: BoundRefusal): TurnOutcome => ({ kind: 'refused', code, words: refusalWords(code) });
const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;
/** A provider refusal (bad key, no credit, no call made) cost nothing; a timeout or a half-read call may have. */
const FREE_FAILURES = new Set(['forbidden', 'subscription_credential', 'key_rejected', 'unsupported_provider', 'unpriced_model', 'credits_exhausted']);

/**
 * One section's follow-up check. Cheap tests first and no model call for them: an unknown section, a follow-up already asked, answers all too thin.
 * Then the bounds, then `runMeteredTurn` is the only way to the model: no hold, no call. Nothing is stored here.
 */
export async function requestFollowUp(deps: TurnDeps, session: InterviewSession, sectionId: string): Promise<TurnOutcome> {
  const manifest = deps.manifests(session.manifestId, session.manifestVersion);
  if (!manifest) return { kind: 'skipped', reason: 'unknown_manifest' };
  if (Object.hasOwn(session.followups, sectionId)) return { kind: 'skipped', reason: 'already_asked' };
  const entries = Object.entries(session.answers[sectionId] ?? {}).flatMap(([questionId, e]) => (e.status === 'answered' && e.text !== undefined ? [{ questionId, text: e.text }] : []));
  const prompt = buildPrompt(manifest, sectionId, entries);
  if (!prompt) return { kind: 'skipped', reason: 'unknown_section' };
  const thin = entries.filter((e) => isThinAnswer(e.text)).map((e) => e.questionId);
  if (thin.length === entries.length) return { kind: 'thin', thinQuestionIds: thin };

  const inputTokensEstimate = inputTokensUpperBound(prompt);
  const worst = worstCaseMicroUsd(deps.model.priced, inputTokensEstimate, FOLLOW_UP_MAX_OUTPUT_TOKENS);
  if (worst === undefined) return refused('interview_unpriced');
  const bound = checkBounds({
    hostedPlanPaid: deps.hostedPlanPaid,
    sessionTurnCount: session.turnCount,
    userCallsLastMinute: await countUserCallsLastMinute(deps.ctx),
    daySpentMicroUsd: await deps.daySpentMicroUsd(),
    worstMicroUsd: worst,
  });
  if (bound) return refused(bound);

  const ran = await runMeteredTurn(
    deps.ctx,
    { sessionId: session.id, model: deps.model.priced, inputTokensEstimate, maxOutputTokens: FOLLOW_UP_MAX_OUTPUT_TOKENS },
    async () => {
      try {
        const r = await deps.complete({
          role: PROJECT_INTERVIEWER_LIMITS.role,
          ...prompt,
          schema: followUpSchema,
          maxOutputTokens: FOLLOW_UP_MAX_OUTPUT_TOKENS,
          timeoutMs: deps.timeoutMs ?? 30_000,
          ...(deps.model.callId ? { model: deps.model.callId } : {}),
          thinking: 'off',
        });
        return { value: validateFollowUp(r.value, manifest) as FollowUp | null, usage: r.usage };
      } catch (err) {
        // An empty reply was billed: settle at what it really used, and tell the caller it failed.
        const usage = (err as { usage?: TurnUsage } | null)?.usage;
        if (codeOf(err) === 'empty_reply' && usage) return { value: null, usage };
        throw err;
      }
    },
    (err) => (FREE_FAILURES.has(codeOf(err) ?? '') ? 'free' : 'held'),
  );
  if (!ran.ran) return refused(ran.code);
  return ran.value === null ? { kind: 'failed', reason: 'empty_reply', spentMicroUsd: ran.spentMicroUsd } : { kind: 'followup', followUp: ran.value, spentMicroUsd: ran.spentMicroUsd };
}

import type { ZodType } from 'zod';
import { worstCaseMicroUsd } from '@fx/core/src/assistant/conversations.js';
import { PROJECT_INTERVIEWER_LIMITS } from '@fx/core/src/run-limits/limits.js';
import { checkBounds, countUserCallsLastMinute, refusalWords, type BoundRefusal } from './caps.js';
import { FOLLOW_UP_MAX_OUTPUT_TOKENS, buildPrompt, followUpSchema, inputTokensUpperBound, isThinAnswer, validateFollowUp, type FollowUp, type FollowUpReply } from './followUp.js';
import { runMeteredTurn, type LedgerCtx, type TurnUsage } from './turnLedger.js';
import { storeFollowUp } from './followUpStore.js';
import type { RepoFacts } from './repoSignals.js';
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

/**
 * The model call's own deadline. The route runs in a function the platform kills at its `maxDuration` (30 s), and the settle must run before that: a call that is
 * killed unsettled is booked at its worst case only after the hold's TTL, so the deadline leaves `FOLLOW_UP_SETTLE_MARGIN_MS` for everything around the call (opening the
 * key, the checks before it, storing the follow-up and the settle). A test pins `FOLLOW_UP_CALL_TIMEOUT_MS + FOLLOW_UP_SETTLE_MARGIN_MS` under the route's `maxDuration`.
 */
export const FOLLOW_UP_CALL_TIMEOUT_MS = 20_000;
export const FOLLOW_UP_SETTLE_MARGIN_MS = 8_000;

export interface TurnDeps {
  ctx: LedgerCtx;
  manifests: FinishManifestLookup;
  complete: CompleteFollowUp;
  /** `priced` is the plan-data price key the ledger holds against; `callId` is the id sent to the provider (its default when unset). */
  model: { priced: string; callId?: string };
  hostedPlanPaid: boolean;
  /** What the account's last 24 hours hold or spent, in micro-USD, summed from the hold table. */
  daySpentMicroUsd: () => Promise<number>;
  /** Where a follow-up is stored: the caller's own session, at the rev the request was made at. Left unset, nothing is stored. The database re-decides every bound in the charge; the pre-checks here only answer early. */
  store?: { rev: number };
  timeoutMs?: number;
  /** Enum facts read from the session's repository (PI-6), if any. Only these ever describe the repository to the model. */
  facts?: RepoFacts;
}

export type TurnOutcome =
  | { kind: 'followup'; followUp: FollowUp; spentMicroUsd: number }
  | { kind: 'thin'; thinQuestionIds: string[] }
  | { kind: 'skipped'; reason: 'already_asked' | 'unknown_section' | 'unknown_manifest' }
  | { kind: 'stale'; spentMicroUsd: number }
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
  const prompt = buildPrompt(manifest, sectionId, entries, deps.facts);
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
    { sessionId: session.id, model: deps.model.priced, inputTokensEstimate, maxOutputTokens: FOLLOW_UP_MAX_OUTPUT_TOKENS, sectionId },
    async () => {
      try {
        const r = await deps.complete({
          role: PROJECT_INTERVIEWER_LIMITS.role,
          ...prompt,
          schema: followUpSchema,
          maxOutputTokens: FOLLOW_UP_MAX_OUTPUT_TOKENS,
          timeoutMs: Math.min(deps.timeoutMs ?? FOLLOW_UP_CALL_TIMEOUT_MS, FOLLOW_UP_CALL_TIMEOUT_MS),
          ...(deps.model.callId ? { model: deps.model.callId } : {}),
          thinking: 'off',
        });
        const followUp = validateFollowUp(r.value, manifest);
        // Stored before the turn settles, while the session still shows a turn in flight: nothing can ask this section again in between.
        const stored = deps.store && followUp.followUp !== null ? await storeFollowUp(deps.ctx, { sessionId: session.id, rev: deps.store.rev, sectionId, followUp }) : 'stored';
        return { value: { followUp, stored } as { followUp: FollowUp; stored: 'stored' | 'stale' } | null, usage: r.usage };
      } catch (err) {
        // An empty reply was billed: settle at what it really used, and tell the caller it failed.
        const usage = (err as { usage?: TurnUsage } | null)?.usage;
        if (codeOf(err) === 'empty_reply' && usage) return { value: null, usage };
        throw err;
      }
    },
    (err) => (FREE_FAILURES.has(codeOf(err) ?? '') ? 'free' : 'held'),
  );
  if (!ran.ran) return ran.code === 'already_asked' ? { kind: 'skipped', reason: 'already_asked' } : refused(ran.code);
  if (ran.value === null) return { kind: 'failed', reason: 'empty_reply', spentMicroUsd: ran.spentMicroUsd };
  return ran.value.stored === 'stale' ? { kind: 'stale', spentMicroUsd: ran.spentMicroUsd } : { kind: 'followup', followUp: ran.value.followUp, spentMicroUsd: ran.spentMicroUsd };
}

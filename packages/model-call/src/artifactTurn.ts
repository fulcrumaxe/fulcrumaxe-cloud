import { hostFor, gatewayPricedModel } from './hosts.js';
import { callWithKeyBuilt, ModelCallError } from './keyUse.js';
import { failOnStatus } from './providerStatus.js';
import { assertDisallowsTraining, isNoTrainingAnswer, NO_TRAINING_PROVIDER_OPTIONS } from './visionTurn.js';
import type { ModelCallCtx } from './completeJson.js';

/** The artifact builder's model. The only model `artifactTurn` serves: a caller cannot name another. */
export const ARTIFACT_MODEL = 'alibaba/qwen4-35b-a3b';

export interface ArtifactTurnParams {
  /** The caller's role; appears in error text only. */
  role: string;
  system: string;
  user: string;
  maxOutputTokens: number;
  timeoutMs: number;
}
export interface ArtifactTurnResult {
  text: string;
  /** null when the provider reported no complete count: unknown, never zero. */
  usage: { inputTokens: number; outputTokens: number } | null;
}

const HARD_TIMEOUT_MS = 120_000;
const UA = 'fulcrumaxe-cloud/model-call 0.1';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** The ONE place an artifact request body is built; the training opt-out is on it and checked before the body can leave (fails closed). */
export function artifactRequestBody(p: Pick<ArtifactTurnParams, 'system' | 'user' | 'maxOutputTokens'>, providerOptions: unknown = NO_TRAINING_PROVIDER_OPTIONS): Record<string, unknown> {
  const body = {
    model: ARTIFACT_MODEL,
    max_tokens: p.maxOutputTokens,
    messages: [
      { role: 'system', content: p.system },
      { role: 'user', content: p.user },
    ],
    providerOptions,
  };
  assertDisallowsTraining(body);
  return body;
}

/**
 * One text turn on the account's OWN AI Gateway key (never a platform key: the key is opened from the account's stored connection inside the call).
 * Exactly one request, with the training opt-out, no retry, no other model. Any key type other than the gateway's sends nothing.
 */
export async function artifactTurn(ctx: ModelCallCtx, p: ArtifactTurnParams): Promise<ArtifactTurnResult> {
  if (process.env.FX_FORBID_MODEL_CALLS === '1' && !ctx.fetchImpl) throw new ModelCallError('forbidden', 'model-call: FX_FORBID_MODEL_CALLS is set');
  const res = await callWithKeyBuilt(ctx, ctx.fetchImpl ?? globalThis.fetch, Math.min(p.timeoutMs, HARD_TIMEOUT_MS), (provider, key) => {
    if (provider !== 'ai_gateway') throw new ModelCallError('unsupported_provider', `model-call (${p.role}): only an AI Gateway key can run this model`);
    if (gatewayPricedModel(ARTIFACT_MODEL) === null) throw new ModelCallError('unpriced_model', `model-call (${p.role}): the model has no price, so no call was made`);
    return { url: `https://${hostFor(provider)}/v1/chat/completions`, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(artifactRequestBody(p)) };
  });
  if (isNoTrainingAnswer(res.status, res.text)) {
    throw new ModelCallError('no_training_provider', `model-call (${p.role}): no provider can serve this request without training on it`, res.status, undefined, res.text);
  }
  await failOnStatus(ctx, p.role, res);
  let json: unknown;
  try {
    json = JSON.parse(res.text);
  } catch {
    // fx-swallow-ok: an unreadable envelope is a billed call of unknown size, reported just below
  }
  if (!isObj(json)) throw new ModelCallError('empty_reply', 'model-call: the provider reply could not be read');
  const first: unknown = Array.isArray(json.choices) ? json.choices[0] : undefined;
  const m = isObj(first) && isObj(first.message) ? first.message : {};
  const u = isObj(json.usage) ? json.usage : {};
  const inTok = count(u.prompt_tokens);
  const outTok = count(u.completion_tokens);
  return { text: typeof m.content === 'string' ? m.content : '', usage: inTok === null || outTok === null ? null : { inputTokens: inTok, outputTokens: outTok } };
}

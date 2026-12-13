import { randomInt } from 'node:crypto';
import { hostFor, gatewayPricedModel } from './hosts.js';
import { callWithKeyBuilt, ModelCallError } from './keyUse.js';
import { failOnStatus } from './providerStatus.js';
import { assertDisallowsTraining } from './visionTurn.js';
import { assertZeroDataRetention, isNoZdrAnswer, servedProviderOf, zdrConfirmedBy, WRONG_PROVIDER, ZDR_NOT_CONFIRMED } from './wallpaperTurn.js';
import type { ModelCallCtx } from './completeJson.js';

/** The model that writes a "Surprise me" wallpaper description. The only model `wallpaperPromptTurn` serves: a caller cannot name another. */
export const WALLPAPER_PROMPT_MODEL = 'meta/muse-ember-1.1';
/** The one provider of that model. It offers zero data retention and no training; there is no other provider to fall back to. */
export const WALLPAPER_PROMPT_PROVIDER = 'meta';
/** What the gateway is asked on EVERY prompt-writer call: only the pinned provider, zero data retention required, no training on the prompt. */
export const WALLPAPER_PROMPT_PROVIDER_OPTIONS = Object.freeze({
  gateway: Object.freeze({ only: Object.freeze([WALLPAPER_PROMPT_PROVIDER]) as readonly string[], zeroDataRetention: true as const, disallowPromptTraining: true as const }),
});
/** The output cap, which is also the worst case the spend guard holds for this step. Room for a model that spends part of it on hidden reasoning: at 300 such a reply can end (finish_reason length) before any text is written. */
export const WALLPAPER_PROMPT_MAX_TOKENS = 1000;
/**
 * The gateway's reasoning control (its `reasoning` extension of the chat-completions body, https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/reasoning):
 * the lowest effort. muse-ember-1.1 is a reasoning model; without this it spent the whole token cap on hidden reasoning and returned no text (finish_reason length, text length 0,
 * seen live 12-13). Reasoning is billed as completion tokens, so the output cap above remains the spend guard's worst case.
 */
export const WALLPAPER_PROMPT_REASONING = Object.freeze({ effort: 'minimal' as const });
export const WALLPAPER_PROMPT_TIMEOUT_MS = 30_000;
export const WALLPAPER_PROMPT_SYSTEM_PROMPT =
  'You write one short description of a desktop wallpaper for an image model. Use the theme and the style the user gives. Answer with one scene in at most 400 characters. Describe only what the picture shows. No text, no letters, no logos, no people by name.';
/** The strict JSON schema of the reply: one string field, nothing else. */
export const WALLPAPER_PROMPT_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({ prompt: Object.freeze({ type: 'string' }) }),
  required: Object.freeze(['prompt']) as readonly string[],
  additionalProperties: false,
});

/** The themes and style words a Surprise draws from (server side, so two taps differ without relying on the model's temperature). Every entry is at most 40 characters. */
export const WALLPAPER_THEMES: readonly string[] = Object.freeze([
  'a misty mountain lake', 'a neon city in the rain', 'a quiet desert at dusk', 'a deep ocean reef', 'a snowy pine forest', 'a floating island sky',
  'an old library at night', 'a lantern-lit harbour', 'a field of wildflowers', 'a stormy coastline', 'a lonely lighthouse', 'a bamboo grove at dawn',
  'a canyon after rain', 'a starry night above a farm', 'an autumn river valley', 'a hot-air balloon festival', 'a glass greenhouse', 'a volcanic island',
  'a rooftop garden in the city', 'a calm tidal marsh', 'a northern lights sky', 'a mossy forest stream', 'an abstract wave of colour', 'a cosy cabin in the hills',
]);
export const WALLPAPER_STYLES: readonly string[] = Object.freeze([
  'soft watercolour', 'cinematic and moody', 'flat geometric shapes', 'dreamy pastel', 'high-contrast ink and wash', 'warm golden hour', 'low-poly 3D',
  'hazy film photograph', 'minimal line art', 'rich oil painting', 'vaporwave colours', 'paper cut layers', 'misty and muted', 'bold gouache', 'dark and quiet',
  'bright and airy',
]);

/** One theme and one style from the lists, drawn with the given integer source (default: `crypto.randomInt`). */
export function pickWallpaperSeed(rand: (maxExclusive: number) => number = (n) => randomInt(n)): { theme: string; style: string } {
  return { theme: WALLPAPER_THEMES[rand(WALLPAPER_THEMES.length)]!, style: WALLPAPER_STYLES[rand(WALLPAPER_STYLES.length)]! };
}

export interface WallpaperPromptTurnParams {
  /** The caller's role; appears in error text only. */
  role: string;
  /** From `pickWallpaperSeed`: fixed-list words, never user text. */
  theme: string;
  style: string;
  timeoutMs?: number;
}
export interface WallpaperPromptTurnResult {
  /** The `prompt` string of the reply, as sent and NOT yet validated; null when the reply was not exactly `{"prompt": "<text>"}` (plain text, an array, a tool-call shape, a missing or extra field). */
  prompt: string | null;
  /** Token counts the gateway reported; null when it reported none (the cost is then unknown, never zero). */
  usage: { inputTokens: number; outputTokens: number } | null;
  servedBy: string | null;
  /** The reply's `finish_reason` (e.g. stop, length), null when absent. For the failure log only. */
  finishReason: string | null;
  /** Length in characters of the reply text the parser saw (0 when there was none). For the failure log only; the text itself is never kept. */
  textLength: number;
}

const UA = 'fulcrumaxe-cloud/model-call 0.1';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** The user message of the prompt step: the two fixed-list words and nothing else. */
export const wallpaperPromptUserMessage = (theme: string, style: string): string => `Theme: ${theme}\nStyle: ${style}`;

/** The ONE place a prompt-writer request body is built; the retention, training and provider requirements are checked on it before it can leave. */
export function wallpaperPromptRequestBody(p: Pick<WallpaperPromptTurnParams, 'theme' | 'style'>, providerOptions: unknown = WALLPAPER_PROMPT_PROVIDER_OPTIONS): Record<string, unknown> {
  const body = {
    model: WALLPAPER_PROMPT_MODEL,
    max_tokens: WALLPAPER_PROMPT_MAX_TOKENS,
    stream: false,
    messages: [
      { role: 'system', content: WALLPAPER_PROMPT_SYSTEM_PROMPT },
      { role: 'user', content: wallpaperPromptUserMessage(p.theme, p.style) },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'wallpaper_prompt', strict: true, schema: WALLPAPER_PROMPT_SCHEMA } },
    reasoning: WALLPAPER_PROMPT_REASONING,
    providerOptions,
  };
  assertDisallowsTraining(body);
  assertZeroDataRetention(body, WALLPAPER_PROMPT_PROVIDER);
  return body;
}

/** The reply text: a string, or a list of content parts (`{type:'text', text}`) joined; anything else is null. */
function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content.filter((x): x is Record<string, unknown> => isObj(x) && typeof x.text === 'string' && (x.type === undefined || x.type === 'text' || x.type === 'output_text'));
  return parts.length === 0 ? null : parts.map((x) => x.text as string).join('');
}

/** The strict `{ "prompt": string }` object out of the text; a markdown code fence around it, or prose around the braces, is tolerated. Anything else is null. */
function promptOf(text: string | null): string | null {
  if (text === null) return null;
  const trimmed = text.trim();
  const fenced = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(trimmed);
  const body = fenced ? fenced[1]! : trimmed;
  const whole = parseJson(body);
  // Text that is valid JSON is judged on that parse alone: an array, or an object with other keys, is refused, never searched for an inner object.
  if (whole.ok) return strictPrompt(whole.value);
  // Not JSON: an object in the middle of prose. The prose around it may not contain any bracket or brace.
  const a = body.indexOf('{');
  const b = body.lastIndexOf('}');
  if (a === -1 || b < a) return null;
  if (/[\[\]{}]/.test(body.slice(0, a) + body.slice(b + 1))) return null;
  const inner = parseJson(body.slice(a, b + 1));
  return inner.ok ? strictPrompt(inner.value) : null;
}

function parseJson(s: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    // fx-swallow-ok: text that is not JSON is the "unparsable" answer, reported as a null prompt
    return { ok: false };
  }
}

function strictPrompt(j: unknown): string | null {
  if (!isObj(j)) return null;
  const keys = Object.keys(j);
  return keys.length === 1 && keys[0] === 'prompt' && typeof j.prompt === 'string' ? j.prompt : null;
}

/**
 * One prompt-writer turn over the account's OWN AI Gateway key. Exactly ONE request (no retry, no other model, no other provider), retention, training and provider
 * requirements checked before it leaves, key only inside `callWithKeyBuilt`'s closure, constant host, redirect refused, redacted errors, no tools. What the model
 * writes is returned as data; the caller validates it and uses it only as a user message.
 */
export async function wallpaperPromptTurn(ctx: ModelCallCtx, p: WallpaperPromptTurnParams): Promise<WallpaperPromptTurnResult> {
  if (process.env.FX_FORBID_MODEL_CALLS === '1' && !ctx.fetchImpl) throw new ModelCallError('forbidden', 'model-call: FX_FORBID_MODEL_CALLS is set');
  const res = await callWithKeyBuilt(ctx, ctx.fetchImpl ?? globalThis.fetch, Math.min(p.timeoutMs ?? WALLPAPER_PROMPT_TIMEOUT_MS, WALLPAPER_PROMPT_TIMEOUT_MS), (provider, key) => {
    if (provider !== 'ai_gateway') throw new ModelCallError('unsupported_provider', `model-call (${p.role}): only an AI Gateway key can run this model`);
    if (gatewayPricedModel(WALLPAPER_PROMPT_MODEL) === null) throw new ModelCallError('unpriced_model', `model-call (${p.role}): the model has no price, so no call was made`);
    return { url: `https://${hostFor(provider)}/v1/chat/completions`, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(wallpaperPromptRequestBody(p)) };
  });
  if (isNoZdrAnswer(res.status, res.text)) throw new ModelCallError('zdr_unavailable', `model-call (${p.role}): no provider can serve this request with zero data retention`, res.status);
  await failOnStatus(ctx, p.role, res);
  let json: unknown;
  try {
    json = JSON.parse(res.text);
  } catch {
    // fx-swallow-ok: an unreadable envelope is a billed call of unknown size, reported just below
  }
  if (!isObj(json)) throw new ModelCallError('empty_reply', 'model-call: the provider reply could not be read');
  const servedBy = servedProviderOf(json);
  if (servedBy !== null && servedBy !== WALLPAPER_PROMPT_PROVIDER) throw new ModelCallError('zdr_unavailable', `model-call (${p.role}): the reply was served by a provider that is not the pinned one`, undefined, undefined, WRONG_PROVIDER);
  if (!zdrConfirmedBy(json)) throw new ModelCallError('zdr_unavailable', `model-call (${p.role}): the reply does not confirm zero data retention`, undefined, undefined, ZDR_NOT_CONFIRMED);
  const first: unknown = Array.isArray(json.choices) ? json.choices[0] : undefined;
  const message = isObj(first) && isObj(first.message) ? first.message : {};
  const u = isObj(json.usage) ? json.usage : {};
  const inTok = count(u.prompt_tokens);
  const outTok = count(u.completion_tokens);
  const text = textOf(message.content);
  const finishReason = isObj(first) && typeof first.finish_reason === 'string' ? first.finish_reason : null;
  return { prompt: promptOf(text), usage: inTok === null || outTok === null ? null : { inputTokens: inTok, outputTokens: outTok }, servedBy, finishReason, textLength: text === null ? 0 : Array.from(text).length };
}

import { GATEWAY_WORDS_MAX } from '@fx/runtime/src/gatewayWords.js';
import { hostFor, gatewayPricedModel } from './hosts.js';
import { callWithKeyBuilt, ModelCallError } from './keyUse.js';
import { failOnStatus } from './providerStatus.js';
import { assertDisallowsTraining } from './visionTurn.js';
import type { ModelCallCtx } from './completeJson.js';

/** The wallpaper image model. The only model `wallpaperTurn` serves: a caller cannot name another. */
export const WALLPAPER_IMAGE_MODEL = 'google/gemini-nano-banana-3';
/**
 * The one provider the call is pinned to. The model's other provider (`google`) does not offer zero data retention, so there is no fallback to it: a call that
 * the pinned provider cannot serve is refused, never sent elsewhere.
 */
export const WALLPAPER_PROVIDER = 'vertex';
/** What the gateway is asked on EVERY wallpaper call: only the pinned provider, zero data retention required, no training on the prompt. */
export const WALLPAPER_PROVIDER_OPTIONS = Object.freeze({
  gateway: Object.freeze({ only: Object.freeze([WALLPAPER_PROVIDER]) as readonly string[], zeroDataRetention: true as const, disallowPromptTraining: true as const }),
});
/** The output cap, which is also the worst case the spend guard holds. The recorded fixture's usage may lower it; it never goes above 8000. */
export const WALLPAPER_MAX_TOKENS = 8000;
export const WALLPAPER_TIMEOUT_MS = 90_000;
export const WALLPAPER_SYSTEM_PROMPT =
  'You make desktop wallpapers. Create one widescreen 16:9 image for the description the user gives. The image must contain no text, no letters, no logos and no watermark.';

export interface WallpaperTurnParams {
  /** The caller's role; appears in error text only. */
  role: string;
  /** The already-validated prompt: the user message, nothing else. */
  prompt: string;
  timeoutMs?: number;
}
export interface WallpaperTurnResult {
  /** Every `image_url.url` the reply carried, as sent: NOT yet validated (the caller runs `validateWallpaperDataUrl`; a URL is never fetched). */
  imageUrls: string[];
  /** The reply stopped on a content filter or safety finish. */
  filtered: boolean;
  /** null when the provider reported no complete count: unknown, never zero. */
  usage: { inputTokens: number; outputTokens: number } | null;
  /** The provider the reply says served it, when its routing metadata names one. */
  servedBy: string | null;
}

/** `ModelCallError.detail` of the one `zdr_unavailable` that happens AFTER the reply: the call was billed, the image is dropped, and the caller raises an alert. */
export const WRONG_PROVIDER = 'wrong_provider';
/** Same shape as WRONG_PROVIDER: a 200 whose gateway metadata does not confirm `enabledZeroDataRetention: true`. Billed, image dropped, alert raised. */
export const ZDR_NOT_CONFIRMED = 'zdr_not_confirmed';
/** The exact `error.type` the gateway answers with (HTTP 400) when no provider of the model can serve the request with zero data retention. */
export const NO_ZDR_ERROR_TYPE = 'no_zdr_providers_available';
const UA = 'fulcrumaxe-cloud/model-call 0.1';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Fails closed BEFORE any request leaves: the body must carry `providerOptions.gateway.zeroDataRetention === true`, `disallowPromptTraining === true` and
 * `only` equal to exactly `[allowedProvider]`. A missing field, a string "true", a second provider, an empty list or no options at all is refused.
 */
export function assertZeroDataRetention(body: unknown, allowedProvider: string): void {
  const po = isObj(body) && isObj(body.providerOptions) ? body.providerOptions : null;
  const gw = po !== null && isObj(po.gateway) ? po.gateway : null;
  const only = gw !== null && Array.isArray(gw.only) ? gw.only : null;
  if (gw === null || gw.zeroDataRetention !== true || gw.disallowPromptTraining !== true || only === null || only.length !== 1 || only[0] !== allowedProvider) {
    throw new ModelCallError('zdr_unavailable', 'model-call: the request does not require zero data retention on the pinned provider, so no call was made');
  }
}

/** The ONE place a wallpaper request body is built; the retention, training and provider requirements are checked on it before it can leave. */
export function wallpaperRequestBody(p: Pick<WallpaperTurnParams, 'prompt'>, providerOptions: unknown = WALLPAPER_PROVIDER_OPTIONS): Record<string, unknown> {
  const body = {
    model: WALLPAPER_IMAGE_MODEL,
    max_tokens: WALLPAPER_MAX_TOKENS,
    modalities: ['text', 'image'],
    stream: false,
    messages: [
      { role: 'system', content: WALLPAPER_SYSTEM_PROMPT },
      { role: 'user', content: p.prompt },
    ],
    providerOptions,
  };
  assertDisallowsTraining(body);
  assertZeroDataRetention(body, WALLPAPER_PROVIDER);
  return body;
}

/**
 * The gateway refusing because no provider can serve the request with zero data retention: HTTP 400 whose error `type` is exactly `no_zdr_providers_available`
 * (the documented answer). Matched on that type only, never on wording: anything else, including a 400 that merely mentions ZDR, stays a plain http_error
 * (a failure, fail closed either way).
 */
export function isNoZdrAnswer(status: number, text: string): boolean {
  if (status !== 400) return false;
  try {
    const j: unknown = JSON.parse(text);
    if (!isObj(j)) return false;
    const e = j.error;
    return (isObj(e) && e.type === NO_ZDR_ERROR_TYPE) || j.type === NO_ZDR_ERROR_TYPE;
  } catch {
    // fx-swallow-ok: a body that is not JSON is not the documented refusal
    return false;
  }
}

/**
 * The gateway's own `message` and `type` from a no-ZDR refusal, each cut to GATEWAY_WORDS_MAX characters; the body was already redacted of the key. The documented body is
 * `{error: "<text>", type, statusCode}`; the wrapped `{error: {message, type}}` form is read too. A field the body lacks comes back empty (type: the matched constant).
 * The prompt is replaced with `[prompt]` BEFORE the cut, so an echo that straddles the cut cannot leave a prefix of it; a tail of 3 or more characters left by the cut that is the start of the prompt is dropped too (a 1-2 character tail is as likely coincidence as echo).
 */
export function noZdrWords(text: string, prompt = ''): { message: string; type: string } {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    // fx-swallow-ok: isNoZdrAnswer already parsed this body; a failure here only costs the words
    return { message: '', type: NO_ZDR_ERROR_TYPE };
  }
  const top = isObj(j) ? j : {};
  const inner = isObj(top.error) ? top.error : top;
  const str = (v: unknown): string => {
    if (typeof v !== 'string') return '';
    const whole = prompt === '' ? v : v.split(prompt).join('[prompt]');
    if (whole.length <= GATEWAY_WORDS_MAX) return whole;
    let cut = whole.slice(0, GATEWAY_WORDS_MAX);
    // The cut can only leave part of the prompt if an echo of it began before the cut and was not replaced whole; the tail is then a prefix of the prompt.
    for (let n = Math.min(prompt.length - 1, cut.length); n >= 3; n--) {
      if (cut.endsWith(prompt.slice(0, n))) {
        cut = cut.slice(0, cut.length - n);
        break;
      }
    }
    return cut;
  };
  return { message: str(inner.message) || str(top.error), type: str(inner.type) || NO_ZDR_ERROR_TYPE };
}

/**
 * The gateway metadata object (`{ routing, enabledZeroDataRetention, ... }`) of a chat-completions reply. The AI Gateway docs put it on the MESSAGE:
 * `choices[0].message.provider_metadata.gateway` (https://vercel.com/docs/ai-gateway/models-and-providers/web-search, field `choices[0].message.provider_metadata.gateway.gatewayToolCalls`;
 * the shape `{ gateway: { routing, enabledZeroDataRetention: true } }` is on https://vercel.com/docs/ai-gateway/security-and-compliance/zdr, "included in successful responses when
 * ZDR is enabled"). The message's `providerMetadata` (camelCase, the AI SDK name) is read too, and so is the top level of the reply as a fallback. null when none carries a `gateway` object.
 * Reading only the top level (the first version of this check) never found the metadata, so every reply was refused.
 */
export function gatewayMetaOf(json: unknown): Record<string, unknown> | null {
  const first: unknown = isObj(json) && Array.isArray(json.choices) ? json.choices[0] : undefined;
  const message = isObj(first) && isObj(first.message) ? first.message : null;
  for (const holder of [message, isObj(json) ? json : null]) {
    if (holder === null) continue;
    for (const key of ['provider_metadata', 'providerMetadata']) {
      const m = holder[key];
      if (isObj(m) && isObj(m.gateway)) return m.gateway;
    }
  }
  return null;
}

/**
 * What a ZDR violation (a 200 reply that cannot be accepted) says about itself, for the failure log line: closed fields only, never reply text. `served_by` is the routing
 * provider name (cut to 60 chars), `zdr` is what `enabledZeroDataRetention` held (true / false / absent / non_boolean), `meta` says whether provider metadata came at all
 * and `gateway_keys` lists the names under `gateway` (at most 8, 30 chars each). The reply's choices, text and images are never read.
 */
export function violationWords(json: unknown, servedBy: string | null, detail: string): { message: string; type: string } {
  const gw = gatewayMetaOf(json);
  const meta = gw;
  const z = gw === null ? undefined : gw.enabledZeroDataRetention;
  const zdr = z === undefined ? 'absent' : typeof z === 'boolean' ? String(z) : 'non_boolean';
  const keys = gw === null ? [] : Object.keys(gw).slice(0, 8).map((k) => k.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 30));
  const served = servedBy === null ? 'none' : servedBy.replace(/[^A-Za-z0-9_.:/-]/g, '?').slice(0, 60);
  return { message: `served_by=${served}; zdr=${zdr}; provider_metadata=${meta === null ? 'absent' : 'present'}; gateway_keys=[${keys.join(',')}]`.slice(0, GATEWAY_WORDS_MAX), type: detail };
}

/** True only when the reply's gateway metadata (see `gatewayMetaOf`) carries `enabledZeroDataRetention === true`. Absent, false, a string or any other value is not a confirmation. */
export function zdrConfirmedBy(json: unknown): boolean {
  return gatewayMetaOf(json)?.enabledZeroDataRetention === true;
}

/** The provider a reply's routing metadata says served it: `gateway.routing.finalProvider`, else the successful entry of `attempts`; null when it names none. */
export function servedProviderOf(json: unknown): string | null {
  const gw = gatewayMetaOf(json);
  const routing = gw !== null && isObj(gw.routing) ? gw.routing : null;
  if (routing === null) return null;
  if (typeof routing.finalProvider === 'string') return routing.finalProvider;
  for (const a of Array.isArray(routing.attempts) ? routing.attempts : []) if (isObj(a) && a.success === true && typeof a.provider === 'string') return a.provider;
  return null;
}

/**
 * One image turn over the account's OWN AI Gateway key. Exactly ONE request per call (no retry, no other model, no other provider), with retention, training and
 * provider requirements checked before it leaves. Key only inside `callWithKeyBuilt`'s closure, constant host, redirect refused, redacted errors, no tools.
 * The model's text output is discarded. A reply that names a provider other than the pinned one is a ZDR violation: refused, the image dropped.
 */
export async function wallpaperTurn(ctx: ModelCallCtx, p: WallpaperTurnParams): Promise<WallpaperTurnResult> {
  if (process.env.FX_FORBID_MODEL_CALLS === '1' && !ctx.fetchImpl) throw new ModelCallError('forbidden', 'model-call: FX_FORBID_MODEL_CALLS is set');
  const res = await callWithKeyBuilt(ctx, ctx.fetchImpl ?? globalThis.fetch, Math.min(p.timeoutMs ?? WALLPAPER_TIMEOUT_MS, WALLPAPER_TIMEOUT_MS), (provider, key) => {
    if (provider !== 'ai_gateway') throw new ModelCallError('unsupported_provider', `model-call (${p.role}): only an AI Gateway key can run this model`);
    if (gatewayPricedModel(WALLPAPER_IMAGE_MODEL) === null) throw new ModelCallError('unpriced_model', `model-call (${p.role}): the model has no price, so no call was made`);
    return { url: `https://${hostFor(provider)}/v1/chat/completions`, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(wallpaperRequestBody(p)) };
  });
  if (isNoZdrAnswer(res.status, res.text)) throw new ModelCallError('zdr_unavailable', `model-call (${p.role}): no provider can serve this request with zero data retention`, res.status, undefined, undefined, noZdrWords(res.text, p.prompt));
  await failOnStatus(ctx, p.role, res);
  let json: unknown;
  try {
    json = JSON.parse(res.text);
  } catch {
    // fx-swallow-ok: an unreadable envelope is a billed call of unknown size, reported just below
  }
  if (!isObj(json)) throw new ModelCallError('empty_reply', 'model-call: the provider reply could not be read');
  const servedBy = servedProviderOf(json);
  if (servedBy !== null && servedBy !== WALLPAPER_PROVIDER) throw new ModelCallError('zdr_unavailable', `model-call (${p.role}): the reply was served by a provider that is not the pinned one`, res.status, undefined, WRONG_PROVIDER, violationWords(json, servedBy, WRONG_PROVIDER));
  if (!zdrConfirmedBy(json)) throw new ModelCallError('zdr_unavailable', `model-call (${p.role}): the reply does not confirm zero data retention`, res.status, undefined, ZDR_NOT_CONFIRMED, violationWords(json, servedBy, ZDR_NOT_CONFIRMED));
  const first: unknown = Array.isArray(json.choices) ? json.choices[0] : undefined;
  const choice = isObj(first) ? first : {};
  const message = isObj(choice.message) ? choice.message : {};
  const imageUrls: string[] = [];
  for (const img of Array.isArray(message.images) ? message.images : []) {
    const u = isObj(img) && isObj(img.image_url) ? img.image_url.url : undefined;
    if (typeof u === 'string') imageUrls.push(u);
  }
  const u = isObj(json.usage) ? json.usage : {};
  const inTok = count(u.prompt_tokens);
  const outTok = count(u.completion_tokens);
  return {
    imageUrls,
    filtered: choice.finish_reason === 'content_filter' || choice.finish_reason === 'safety',
    usage: inTok === null || outTok === null ? null : { inputTokens: inTok, outputTokens: outTok },
    servedBy,
  };
}

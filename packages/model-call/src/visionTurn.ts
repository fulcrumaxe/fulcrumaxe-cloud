import { hostFor, gatewayPricedModel, type StreamToolDef } from './hosts.js';
import { callWithKeyBuilt, ModelCallError } from './keyUse.js';
import { failOnStatus } from './providerStatus.js';
import type { ModelCallCtx } from './completeJson.js';

/** The Visual QA model. The only model `visionTurn` serves: a caller cannot name another. */
export const VISION_MODEL = 'deepseek/deepseek-v4-flash-vision-exp';

export type VisionPart = { type: 'text'; text: string } | { type: 'image'; mediaType: 'image/png' | 'image/jpeg'; base64: string };
export interface VisionToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export type VisionMessage =
  | { role: 'user'; content: VisionPart[] }
  | { role: 'assistant'; text: string; toolCalls: VisionToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface VisionTurnParams {
  /** The caller's role; appears in error text only. */
  role: string;
  system: string;
  messages: VisionMessage[];
  tools: StreamToolDef[];
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface VisionTurnResult {
  text: string;
  toolCalls: VisionToolCall[];
  /** null when the provider reported no complete count: unknown, never zero. The caller settles a null at its held worst case. */
  usage: { inputTokens: number; outputTokens: number } | null;
  /** The provider-metadata object of the reply exactly as the gateway sent it, or null when the reply carried none. Opaque here: visual-qa reads the fields it knows. */
  routing: Record<string, unknown> | null;
}

/**
 * What the gateway is asked on EVERY call: the provider must not train on the prompt. Never `zeroDataRetention` (the only endpoint for this model
 * does not offer it, so every call would be refused); the product says "not used for training", never "not retained".
 */
export const NO_TRAINING_PROVIDER_OPTIONS = Object.freeze({ gateway: Object.freeze({ disallowPromptTraining: true as const }) });

/** Tokens one image can cost (the long side is capped at 1568 px before it gets here). The worst-case hold counts this per image instead of the base64 bytes. */
export const VISION_IMAGE_TOKENS = 2000;
const HARD_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 20_000_000;
const VISION_UA = 'fulcrumaxe-cloud/model-call 0.1';

/** The turn's worst-case usage: the text bytes as input tokens (a token is never more than a byte), an allowance per image, and the full output allowance. */
export function visionWorstCaseUsage(p: Pick<VisionTurnParams, 'system' | 'messages' | 'tools' | 'maxOutputTokens'>): { inputTokens: number; outputTokens: number } {
  let images = 0;
  const text = JSON.stringify([p.system, p.tools, p.messages.map((m) => (m.role === 'user' ? m.content.map((c) => (c.type === 'image' ? (images++, '') : c.text)) : m))]);
  return { inputTokens: Buffer.byteLength(text) + images * VISION_IMAGE_TOKENS, outputTokens: p.maxOutputTokens };
}

function chatMessages(system: string, messages: VisionMessage[]): unknown[] {
  const out: unknown[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content.map((c) => (c.type === 'text' ? { type: 'text', text: c.text } : { type: 'image_url', image_url: { url: `data:${c.mediaType};base64,${c.base64}` } })) });
    } else if (m.role === 'assistant') {
      const calls = m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.input) } }));
      out.push({ role: 'assistant', content: m.text === '' && calls.length > 0 ? null : m.text, ...(calls.length > 0 ? { tool_calls: calls } : {}) });
    } else out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * The ONE place a vision request body is built. The gateway itself is the enforcement point for "not used for training": with the flag below it routes only
 * to providers that do not train on the data, and answers 400 when none is available. So the flag is never optional, and nothing infers the guarantee from
 * the routing metadata of a reply.
 */
export function visionRequestBody(p: Pick<VisionTurnParams, 'system' | 'messages' | 'tools' | 'maxOutputTokens'>): Record<string, unknown> {
  const body = {
    model: VISION_MODEL,
    max_tokens: p.maxOutputTokens,
    messages: chatMessages(p.system, p.messages),
    providerOptions: NO_TRAINING_PROVIDER_OPTIONS,
    ...(p.tools.length > 0 ? { tools: p.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) } : {}),
  };
  assertDisallowsTraining(body);
  return body;
}

/** Fails closed: a body whose `providerOptions.gateway.disallowPromptTraining` is not exactly `true` (missing, false, a string) is refused before any request is made. */
export function assertDisallowsTraining(body: unknown): void {
  const po = isObj(body) && isObj(body.providerOptions) ? body.providerOptions : null;
  const gw = po !== null && isObj(po.gateway) ? po.gateway : null;
  if (gw === null || gw.disallowPromptTraining !== true) throw new ModelCallError('no_training_provider', 'model-call: the request does not forbid prompt training, so no call was made');
}

/**
 * The gateway refusing because no provider can serve the request without training on it. The documented answer is 400 `invalid_request_error` with the message
 * "No providers that disallow prompt training available for model: ...". Matched on that message, on a 400 only.
 */
export function isNoTrainingAnswer(status: number, text: string): boolean {
  // Only the documented answer: HTTP 400 with that message. Any other 4xx (a 404, a 422, a different 400 that merely mentions privacy) stays a plain http_error.
  if (status !== 400) return false;
  let message = text;
  try {
    const j: unknown = JSON.parse(text);
    const e = isObj(j) ? j.error : undefined;
    if (isObj(e) && typeof e.message === 'string') message = e.message;
    else if (typeof e === 'string') message = e;
  } catch {
    // fx-swallow-ok: a body that is not JSON is matched as plain text
  }
  return message.toLowerCase().includes('no providers that disallow prompt training');
}

/**
 * One vision turn over the account's own AI Gateway key: images in, text and tool calls out. Exactly ONE request per call, with the training opt-out on it:
 * there is no retry, no other model and no request without the flag, whatever the answer. Inert until visual-qa calls it.
 * Same rules as completeJson: key only inside the closure (re-opened by every call), constant host, redirect refused, redacted errors, no OAuth-shaped credential.
 */
export async function visionTurn(ctx: ModelCallCtx, p: VisionTurnParams): Promise<VisionTurnResult> {
  if (process.env.FX_FORBID_MODEL_CALLS === '1' && !ctx.fetchImpl) throw new ModelCallError('forbidden', 'model-call: FX_FORBID_MODEL_CALLS is set');
  const res = await callWithKeyBuilt(ctx, ctx.fetchImpl ?? globalThis.fetch, Math.min(p.timeoutMs, HARD_TIMEOUT_MS), (provider, key) => {
    // Only the gateway can serve this model and honour the opt-out; any other key type sends nothing.
    if (provider !== 'ai_gateway') throw new ModelCallError('unsupported_provider', `model-call (${p.role}): only an AI Gateway key can run this model`);
    if (gatewayPricedModel(VISION_MODEL) === null) throw new ModelCallError('unpriced_model', `model-call (${p.role}): the model has no price, so no call was made`);
    const body = JSON.stringify(visionRequestBody(p));
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new ModelCallError('http_error', `model-call (${p.role}): the request is too large, so no call was made`);
    return { url: `https://${hostFor(provider)}/v1/chat/completions`, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': VISION_UA }, body };
  });
  // The one refusal that is not a plain error: the gateway could not honour the opt-out. Checked first, so it is never read as an http_error.
  if (isNoTrainingAnswer(res.status, res.text)) throw new ModelCallError('no_training_provider', `model-call (${p.role}): no provider can serve this request without training on it`, res.status, undefined, res.text);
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
  const text = typeof m.content === 'string' ? m.content : '';
  const toolCalls: VisionToolCall[] = [];
  for (const raw of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
    const fn = isObj(raw) && isObj(raw.function) ? raw.function : null;
    if (!isObj(raw) || !fn || typeof raw.id !== 'string' || typeof fn.name !== 'string' || typeof fn.arguments !== 'string') continue;
    let input: unknown;
    try {
      input = JSON.parse(fn.arguments);
    } catch {
      // fx-swallow-ok: arguments that are not JSON become an empty input, which the caller's argument check rejects
    }
    toolCalls.push({ id: raw.id, name: fn.name, input: isObj(input) ? input : {} });
  }
  const u = isObj(json.usage) ? json.usage : {};
  const inTok = count(u.prompt_tokens);
  const outTok = count(u.completion_tokens);
  // The docs put the gateway metadata on the message (`choices[0].message.provider_metadata.gateway`, AI Gateway "web search" page); the top level is the fallback.
  const msg: unknown = Array.isArray(json.choices) && isObj(json.choices[0]) ? json.choices[0].message : undefined;
  const holders = [isObj(msg) ? msg : {}, json];
  let meta: Record<string, unknown> | null = null;
  for (const h of holders) {
    const m = isObj(h.provider_metadata) ? h.provider_metadata : isObj(h.providerMetadata) ? h.providerMetadata : null;
    if (m !== null) {
      meta = m;
      break;
    }
  }
  return { text, toolCalls, usage: inTok === null || outTok === null ? null : { inputTokens: inTok, outputTokens: outTok }, routing: meta };
}

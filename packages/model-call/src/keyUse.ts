import { withOpenedKey, type KeyAccessCtx } from '@fx/model-connection/keyAccess';
import { matchesShape, redactSecrets, redactText, SK_ANT_OAT_PATTERN_SOURCE } from '@fx/runtime/src/redact.js';
import { requestFor, type RequestParams } from './hosts.js';

export type ModelCallErrorCode = 'forbidden' | 'subscription_credential' | 'key_rejected' | 'timeout' | 'fetch_failed' | 'http_error' | 'credits_exhausted' | 'unsupported_provider' | 'stream_error' | 'unpriced_model' | 'empty_reply' | 'no_training_provider' | 'zdr_unavailable';

/** Every message is fixed text or redacted provider text -- never the key, never a raw fetch/undici error. */
export class ModelCallError extends Error {
  constructor(
    public readonly code: ModelCallErrorCode,
    message: string,
    public readonly status?: number,
    /** Set only on 'empty_reply': the provider billed this much for a reply with no text, so the caller can settle at the real cost. Absent when the reply reported none: the cost is then unknown, not zero. */
    public readonly usage?: { inputTokens: number; outputTokens: number },
    /** Set only on 'no_training_provider': the gateway's own answer text, redacted and cut to 500 characters, so a probe can show it. Never shown by any other caller. */
    public readonly detail?: string,
    /** Set only on the gateway's no-zero-data-retention refusal: its own error `message` and `type`, already redacted of the key and cut to 300 characters. For the failure log line only; never shown to a user. */
    public readonly gateway?: { message: string; type: string },
  ) {
    super(message);
    this.name = 'ModelCallError';
  }
}

const MAX_ERROR_BODY_CHARS = 500;

/** The connection row and key seal a call actually used: a late 401 is tied back to these, never to whatever is stored by then. */
export interface UsedConnection {
  connectionId: string;
  nonce: Buffer;
}

/** S2g: no API-side subscription path -- an OAuth-token-shaped credential is never sent, on the JSON path or the stream path. */
function refuseSubscriptionCredential(key: string): void {
  if (matchesShape(key, SK_ANT_OAT_PATTERN_SOURCE)) {
    throw new ModelCallError('subscription_credential', 'model-call: subscription credentials are not accepted (bring your own API key)');
  }
}

/**
 * S2c: the plaintext key lives only inside this callback's closure -- it builds the request,
 * sends it, and is gone. No module-level state (S2b).
 */
export async function callWithKey(ctx: KeyAccessCtx, fetchImpl: typeof fetch, timeoutMs: number, p: RequestParams) {
  return callWithKeyBuilt(ctx, fetchImpl, timeoutMs, (provider, key) => requestFor(provider, key, p));
}

/**
 * callWithKey with the request built by the caller, inside the same closure (visionTurn builds its image request this way). `build` returns null for a provider
 * shape it will not serve: nothing is then sent. Same constant-host table (through the builder), redirect 'error', redaction and subscription refusal.
 */
export async function callWithKeyBuilt(
  ctx: KeyAccessCtx,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  build: (provider: string, key: string) => { url: string; headers: Record<string, string>; body: string } | null,
) {
  return withOpenedKey(ctx, async ({ provider, key, connectionId, nonce }) => {
    refuseSubscriptionCredential(key);
    const req = build(provider, key);
    if (!req) throw new ModelCallError('unsupported_provider', 'model-call: this call is not available for the connected key type');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // S2e: redirect 'error' -- Node keeps x-api-key on a cross-origin redirect.
      const res = await fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: controller.signal, redirect: 'error' });
      const raw = await res.text();
      // Redact BEFORE truncating: cutting first could split the key and dodge the exact-match redaction.
      // A 2xx body is redacted too (exact key only, no truncation, no shape rules that could alter a real reply): a provider that echoes the key must not carry it out of this closure.
      const text = res.ok ? redactSecrets(raw, [key]) : redactText(raw, [key]).slice(0, MAX_ERROR_BODY_CHARS);
      return { provider, status: res.status, text, used: { connectionId, nonce } };
    } catch {
      // Never interpolate the underlying error: undici embeds header values (the key) in some messages.
      if (controller.signal.aborted) throw new ModelCallError('timeout', `model-call: provider call exceeded ${timeoutMs} ms`);
      throw new ModelCallError('fetch_failed', 'model-call: provider request failed');
    } finally {
      clearTimeout(timer);
    }
  });
}

/**
 * The streaming twin of callWithKey: same key closure, constant host table, redirect 'error', redaction and subscription refusal.
 * A non-2xx answer comes back as redacted text. A 2xx body is read by `consume` INSIDE the closure, so the key never leaves it.
 * `build` returns null for a provider shape with no streaming path (the call then sends nothing).
 */
export async function streamWithKey<T>(
  ctx: KeyAccessCtx,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  build: (provider: string, key: string) => { url: string; headers: Record<string, string>; body: string } | null,
  consume: (body: ReadableStream<Uint8Array> | null, signal: AbortSignal, provider: string) => Promise<T>,
  stop?: AbortSignal,
): Promise<{ status: number; text: string; value: T | null; used: UsedConnection }> {
  return withOpenedKey(ctx, async ({ provider, key, connectionId, nonce }) => {
    refuseSubscriptionCredential(key);
    const req = build(provider, key);
    if (!req) throw new ModelCallError('unsupported_provider', 'model-call: streaming is not available for this provider');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onStop = () => controller.abort();
    if (stop?.aborted) controller.abort();
    stop?.addEventListener('abort', onStop, { once: true });
    try {
      const res = await fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: controller.signal, redirect: 'error' });
      if (!res.ok) return { status: res.status, text: redactText(await res.text(), [key]).slice(0, MAX_ERROR_BODY_CHARS), value: null, used: { connectionId, nonce } };
      return { status: res.status, text: '', value: await consume(res.body, controller.signal, provider), used: { connectionId, nonce } };
    } catch (e) {
      if (e instanceof ModelCallError) throw e;
      if (controller.signal.aborted) throw new ModelCallError('timeout', `model-call: provider call exceeded ${timeoutMs} ms`);
      throw new ModelCallError('fetch_failed', 'model-call: provider request failed');
    } finally {
      clearTimeout(timer);
      stop?.removeEventListener('abort', onStop);
    }
  });
}

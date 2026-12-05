import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { generateSelfSignedCert } from '../../../model-connection/test/helpers/selfSignedCert.js';

/**
 * A local TLS server standing in for `ai-gateway.vercel.sh` (the vision call only), and a `fetch`-shaped transport that reaches it through Node's REAL connection
 * path: real TLS with the server certificate as the explicit `ca`, the real hostname as SNI, and a `lookup` that answers `{ all: true }` the way Node 20+ asks and
 * resolves ONLY the gateway's name (to 127.0.0.1), so nothing here can reach a real provider.
 *
 * Strict where the real gateway is: POST /v1/chat/completions only; `Authorization: Bearer <known key>` (401 otherwise); a JSON content type; a User-Agent
 * (our own rule); a body with model, messages and max_tokens; image parts only as `image_url` data URLs. Every request is recorded with its parsed body, so a test
 * can assert what left the process (the training opt-out above all).
 *
 * Not faked faithfully (the PR says so): the model's wording, the token counts (scripted), the routing metadata and refusal wording (their real shapes come from
 * the live probe, scripts/visual-qa-probe.mjs), and the exact validation wording.
 */
export interface VisionCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyText: string;
  body: Record<string, unknown> | null;
}
export type VisionReply = { status: number; json?: unknown; text?: string };

export interface VisionGateway {
  host: string;
  ca: string;
  port: number;
  knownKeys: Set<string>;
  /** Scripted answers, consumed in order. When empty, the next call is answered 500 and counted in `unscripted`. */
  replies: VisionReply[];
  calls: VisionCall[];
  unscripted: number;
  transport: typeof fetch;
  close(): Promise<void>;
}

const HOST = 'ai-gateway.vercel.sh';

export async function startVisionGateway(keys: string[]): Promise<VisionGateway> {
  const { certPem, keyPem } = generateSelfSignedCert(HOST, 1, { dnsNames: [HOST], ipAddresses: ['127.0.0.1'] });
  const gw: VisionGateway = { host: HOST, ca: certPem, port: 0, knownKeys: new Set(keys), replies: [], calls: [], unscripted: 0, transport: fetch, close: async () => undefined };
  const server = https.createServer({ cert: certPem, key: keyPem }, (req, res) => {
    let bodyText = '';
    req.on('data', (c) => (bodyText += c));
    req.on('end', () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
      let body: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(bodyText);
        body = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        // fx-swallow-ok: an unparseable body is recorded as null and refused below
      }
      const call: VisionCall = { method: req.method ?? '', path: new URL(req.url ?? '/', 'https://x').pathname, headers, bodyText, body };
      gw.calls.push(call);
      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      };
      if (call.method !== 'POST' || call.path !== '/v1/chat/completions') return send(404, { error: { message: 'not found', type: 'invalid_request_error' } });
      const auth = headers['authorization'] ?? '';
      if (!auth.startsWith('Bearer ') || !gw.knownKeys.has(auth.slice(7))) return send(401, { error: { message: 'Invalid API key', type: 'authentication_error' } });
      if (!(headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(400, { error: { message: 'Content-Type must be application/json', type: 'invalid_request_error' } });
      if (!(headers['user-agent'] ?? '').trim()) return send(400, { error: { message: 'fake rule: a User-Agent header is required', type: 'invalid_request_error' } });
      if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages) || body.messages.length === 0 || !Number.isInteger(body.max_tokens)) {
        return send(400, { error: { message: 'model, messages and max_tokens are required', type: 'invalid_request_error' } });
      }
      if (/"type":"image_url"/.test(bodyText) && !/"image_url":\{"url":"data:image\/(png|jpeg);base64,/.test(bodyText)) return send(400, { error: { message: 'image_url must be a data URL', type: 'invalid_request_error' } });
      const reply = gw.replies.shift();
      if (!reply) {
        gw.unscripted += 1;
        return send(500, { error: { message: 'unscripted', type: 'server_error' } });
      }
      send(reply.status, reply.text ?? reply.json ?? {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  gw.port = (server.address() as AddressInfo).port;
  gw.transport = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return new Promise<Response>((resolve, reject) => {
      if (url.hostname !== HOST) return reject(new TypeError('strict transport: refusing a host that is not the gateway fake'));
      if (url.protocol !== 'https:') return reject(new TypeError('strict transport: https only'));
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const req = https.request(
        {
          host: HOST,
          port: gw.port,
          path: url.pathname + url.search,
          method: init?.method ?? 'GET',
          headers,
          ca: certPem,
          servername: HOST,
          signal: init?.signal ?? undefined,
          lookup: (hostname, options, callback) => {
            if (hostname !== HOST) return callback(new Error('strict transport: lookup refused for ' + hostname) as NodeJS.ErrnoException, '', 4);
            if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: '127.0.0.1', family: 4 }]);
            return callback(null, '127.0.0.1', 4);
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (init?.redirect === 'error' && status >= 300 && status < 400) {
            res.resume();
            return reject(new TypeError('strict transport: redirect refused'));
          }
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve(new Response(text, { status })));
        },
      );
      req.on('error', reject);
      req.end(typeof init?.body === 'string' ? init.body : undefined);
    });
  }) as typeof fetch;
  gw.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return gw;
}

/** A gateway answer: text and/or tool calls, scripted token counts, and (unless `meta` is null) provider metadata of the assumed shape. */
export function visionReply(opts: { text?: string; toolCalls?: Array<{ id: string; name: string; args: unknown }>; usage?: { prompt_tokens: number; completion_tokens: number } | null; meta?: unknown | null }): VisionReply {
  const calls = (opts.toolCalls ?? []).map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } }));
  const meta = opts.meta === undefined ? { gateway: { routing: { finalProvider: 'deepinfra', attempts: [{ provider: 'deepinfra', success: true }] } } } : opts.meta;
  return {
    status: 200,
    json: {
      choices: [{ message: { content: opts.text ?? '', ...(calls.length > 0 ? { tool_calls: calls } : {}) } }],
      ...(opts.usage === null ? {} : { usage: opts.usage ?? { prompt_tokens: 100, completion_tokens: 20 } }),
      ...(meta === null ? {} : { provider_metadata: meta }),
    },
  };
}

/**
 * The gateway's documented refusal when `disallowPromptTraining` is set and no provider of the model qualifies (AI Gateway docs, "Disallow prompt training"):
 * HTTP 400, `error` / `type` / `statusCode`, the message naming prompt training. Not faked faithfully: any further fields the real body carries.
 */
export const NO_TRAINING_PROVIDER_400: VisionReply = {
  status: 400,
  json: { error: { message: 'No providers that disallow prompt training available for model: deepseek/deepseek-v4-flash-vision-exp', type: 'invalid_request_error' }, statusCode: 400 },
};

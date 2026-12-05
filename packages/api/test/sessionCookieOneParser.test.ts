import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import type { RouteEntry } from '../src/registry.js';
import { extractCredential } from '../src/sse/credentials.js';
import { resolvePrincipal, sessionCookieFromHeader } from '../src/principal.js';

/**
 * FU-489: the dispatcher reads the session cookie with the ONE shared strict parser (@fx/core/src/auth/sessionCookie.ts). A header naming the session cookie more than once, in any
 * spelling, is 401 on a real route, on the principal resolver and on the event-stream credential reader; a single copy in a whitespace spelling is read the way the web guard reads it.
 * Only the two database lookups are faked; the dispatcher, the cookie parser and `verifySession` are real.
 */
const USER = '00000000-0000-4000-8000-0000000000c1';
const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
vi.mock('@fx/core/src/auth/identity.js', () => ({ getSessionEpochAndRevocation: async () => ({ epoch: 0, revoked: false }) }));
vi.mock('@fx/core/src/tenancy/authorize.js', () => ({ getMemberRole: async () => 'owner' }));
vi.mock('../src/ratelimit/limits.js', async (orig) => ({ ...(await orig<object>()), enforceTokenRateLimits: async () => undefined }));

const ran: string[] = [];
const client = { query: async () => ({ rows: [] }), release: () => undefined };
const pool = { query: async () => ({ rows: [] }), connect: async () => client } as unknown as Pool;
const store = { checkAndIncrement: async () => ({ allowed: true, retryAfterSeconds: 1 }) };
const real = ROUTES.find((r) => r.operationId === 'sendAssistantMessage')!;
const { bodySchema: _b, querySchema: _q, paramsSchema: _p, sessionLimit: _s, ...rest } = real;
const routes: RouteEntry[] = [
  { ...rest, idempotency: 'never', responseSchema: undefined as never, handler: async () => (ran.push('ran'), new Response('{}', { status: 200 })) } as unknown as RouteEntry,
];

const N = SESSION_COOKIE_NAME;
let t = '';
const saved = process.env.FX_SESSION_SECRET;
beforeAll(async () => {
  process.env.FX_SESSION_SECRET = 'x'.repeat(40);
  t = await signSession({ userId: USER, accountId: ACCOUNT });
});
afterAll(() => {
  if (saved === undefined) delete process.env.FX_SESSION_SECRET;
  else process.env.FX_SESSION_SECRET = saved;
});

const req = (cookie: string) => new Request('https://app.example.test/api/v1/assistant/messages', { method: 'POST', headers: { 'content-type': 'application/json', cookie } });
const send = async (cookie: string) => (await handleApiRequest(req(cookie), pool, pool, routes, store as never)).status;
const duplicates = (): Array<[string, string]> => [
  ['own token twice', `${N}=${t}; ${N}=${t}`],
  ['own token then junk', `${N}=${t}; ${N}=x`],
  ['junk then own token', `${N}=x; ${N}=${t}`],
  ['a space before the equals sign on one copy', `${N}=${t}; ${N} =${t}`],
  ['a tab after the semicolon', `${N}=${t};\t${N}=${t}`],
  ['an empty second copy', `${N}=${t}; ${N}=`],
];

describe('API route and principal: one strict session-cookie parser', () => {
  it('a single clean copy, and the whitespace spellings, authenticate and reach the handler', async () => {
    for (const cookie of [`${N}=${t}`, `${N} =${t}`, `a=b;\t${N}=${t}`]) {
      ran.length = 0;
      expect(await send(cookie), cookie).toBe(200);
      expect(ran).toEqual(['ran']);
    }
  });

  it('every duplicate session cookie is 401 and no handler runs', async () => {
    for (const [label, cookie] of duplicates()) {
      ran.length = 0;
      expect(await send(cookie), label).toBe(401);
      expect(ran, label).toEqual([]);
    }
  });

  it('resolvePrincipal refuses every duplicate with a 401 UnauthenticatedError', async () => {
    for (const [label, cookie] of duplicates()) {
      await expect(resolvePrincipal(req(cookie), pool, pool, store as never), label).rejects.toMatchObject({ status: 401 });
    }
  });

  it('the event-stream credential reader refuses a duplicate instead of picking a copy', () => {
    for (const [label, cookie] of duplicates()) {
      expect(() => extractCredential(req(cookie)), label).toThrow();
      expect(() => sessionCookieFromHeader(req(cookie)), label).toThrow();
    }
    expect(extractCredential(req(`${N}=${t}`))).toEqual({ kind: 'session', cookie: t });
  });
});

import { createHash, randomBytes } from 'node:crypto';

/**
 * A stand-in for Vercel's "Sign in with Vercel" server that enforces what the real one does and our code touches (docs: authorization code with PKCE S256,
 * POST https://api.vercel.com/login/oauth/token): the authorize step refuses a client id or redirect address that is not registered (byte for byte) and a
 * request without a code challenge in S256; the token endpoint answers only POST, form encoded, with a User-Agent, the registered client id and secret, the
 * exact redirect address, and a verifier whose SHA-256 is the challenge; a code works once; a refresh token works once (it is rotated). Anything else is
 * 400 {"error":"invalid_grant" | "invalid_request" | "invalid_client"}. It cannot fake: Vercel's consent page, ID tokens, or its real rate limits.
 */
export interface FakeOAuthClient {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export class FakeVercelOAuth {
  readonly client: FakeOAuthClient = { clientId: 'oac_fake1234', clientSecret: 'secret_fake_5678', redirectUri: 'https://app.example.test/api/vercel-connection/callback' };
  /** Every token request the endpoint accepted for processing: just the grant type, so a test can count calls. */
  readonly grants: string[] = [];
  /** Hands out refresh tokens only when the request asked for offline_access, as Vercel does. */
  issueRefresh = true;
  expiresIn = 3600;
  private codes = new Map<string, { challenge: string; redirectUri: string; refresh: boolean }>();
  private refreshTokens = new Set<string>();
  private accessTokens = new Set<string>();
  /** Every refresh token ever issued, including the ones rotated out, so a secret scan covers them all. */
  private everRefresh = new Set<string>();
  private forced: { status: number; body: unknown } | null = null;
  private down = false;
  lastRefresh: string | null = null;

  /** What the browser does at Vercel: validates the authorize request and answers the address Vercel would redirect to, or an error word. */
  authorize(authorizeUrl: string): { redirectTo: string; state: string } | { error: string } {
    const u = new URL(authorizeUrl);
    if (u.origin !== 'https://vercel.com' || u.pathname !== '/oauth/authorize') return { error: 'wrong_endpoint' };
    const q = u.searchParams;
    if (q.get('client_id') !== this.client.clientId) return { error: 'invalid_client' };
    if (q.get('redirect_uri') !== this.client.redirectUri) return { error: 'invalid_redirect_uri' };
    if (q.get('response_type') !== 'code') return { error: 'unsupported_response_type' };
    if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return { error: 'invalid_request' };
    const state = q.get('state');
    if (!state) return { error: 'missing_state' };
    if (!(q.get('scope') ?? '').split(' ').includes('openid')) return { error: 'invalid_scope' };
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, { challenge: q.get('code_challenge')!, redirectUri: q.get('redirect_uri')!, refresh: (q.get('scope') ?? '').split(' ').includes('offline_access') });
    return { redirectTo: `${this.client.redirectUri}?code=${code}&state=${encodeURIComponent(state)}`, state };
  }

  setDown(down: boolean): void {
    this.down = down;
  }
  /** The refresh token Vercel last issued, as a test needs to revoke it. */
  revokeAllRefresh(): void {
    this.refreshTokens.clear();
  }
  /** The next refresh_token request (after the client check) is answered with this status and JSON body, once. */
  failNextRefresh(status: number, body: unknown): void {
    this.forced = { status, body };
  }
  /** Every access and refresh token ever issued, rotated-out ones included. */
  tokensSeen(): string[] {
    return [...this.accessTokens, ...this.everRefresh];
  }

  private issue(refresh: boolean): Response {
    const access = `vcp_${randomBytes(18).toString('hex')}`;
    this.accessTokens.add(access);
    const body: Record<string, unknown> = { access_token: access, token_type: 'Bearer', expires_in: this.expiresIn, scope: 'openid offline_access' };
    if (refresh && this.issueRefresh) {
      const r = `vcr_${randomBytes(18).toString('hex')}`;
      this.refreshTokens.add(r);
      this.everRefresh.add(r);
      this.lastRefresh = r;
      body.refresh_token = r;
    }
    return Response.json(body);
  }

  fetchImpl(): typeof fetch {
    return (async (input: unknown, init?: RequestInit) => {
      if (this.down) throw new TypeError('fetch failed');
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : '');
      if (url.origin !== 'https://api.vercel.com' || url.pathname !== '/login/oauth/token') return new Response('{}', { status: 404 });
      if (init?.method !== 'POST') return new Response('{}', { status: 405 });
      const headers = new Headers(init.headers);
      if (!headers.get('user-agent')) return new Response('{"error":"invalid_request"}', { status: 400 });
      if (!(headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded') || typeof init.body !== 'string') return Response.json({ error: 'invalid_request' }, { status: 400 });
      const f = new URLSearchParams(init.body);
      if (f.get('client_id') !== this.client.clientId || f.get('client_secret') !== this.client.clientSecret) return Response.json({ error: 'invalid_client' }, { status: 401 });
      const grant = f.get('grant_type') ?? '';
      this.grants.push(grant);
      if (grant === 'authorization_code') {
        const entry = this.codes.get(f.get('code') ?? '');
        if (!entry) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        this.codes.delete(f.get('code')!); // single use, even when the rest fails
        const verifier = f.get('code_verifier') ?? '';
        if (f.get('redirect_uri') !== entry.redirectUri) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== entry.challenge) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return this.issue(entry.refresh);
      }
      if (grant === 'refresh_token') {
        if (this.forced) {
          const { status, body } = this.forced;
          this.forced = null;
          return Response.json(body, { status });
        }
        const r = f.get('refresh_token') ?? '';
        if (!this.refreshTokens.delete(r)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return this.issue(true);
      }
      return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
    }) as typeof fetch;
  }
}

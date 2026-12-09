import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { withTenant } from '@fx/db/src/withTenant.js';
import { getMemberRole, requireOwnerOrAdmin } from '@fx/core/src/tenancy/authorize.js';
import { VERCEL_USER_AGENT } from '@fx/core/src/setup-requests/vercelEnvSource.js';
import { fingerprintOf, open, seal } from './crypto.js';
import { buildAad } from './types.js';
import { VercelConnectionError, VERCEL_REFRESH_PURPOSE, VERCEL_TOKEN_PURPOSE, type VercelConnectionCtx, type VercelConnectionView, readView } from './vercelConnection.js';

/**
 * AR-06 (D#934): "Sign in with Vercel" as the second way to fill the account's one Vercel connection (migration 1192).
 *
 * The flow is authorization code with PKCE (S256, which Vercel requires). `startVercelOAuth` writes a state row for the person who pressed the button
 * (account AND user, 10 minutes, the state itself never stored: only its SHA-256) with the PKCE verifier sealed under the platform key, and returns the
 * Vercel address to send the browser to. `completeVercelOAuth` deletes that row as it reads it (so a state works once, even when the exchange then fails),
 * refuses a state started by anyone else or past its time, trades the code for tokens and seals both. The access and refresh tokens leave this file only
 * through `createSealedVercelCredentials` (the env-var check's lookup); every error is a fixed message with a code from a closed list.
 */

export const VERCEL_VERIFIER_PURPOSE = 'vercel_pkce';
export const VERCEL_AUTHORIZE_URL = 'https://vercel.com/oauth/authorize';
export const VERCEL_OAUTH_TOKEN_URL = 'https://api.vercel.com/login/oauth/token';
/** `offline_access` is what makes Vercel issue a refresh token; `openid` is required by the sign-in. */
export const VERCEL_OAUTH_SCOPE = 'openid offline_access';
export const VERCEL_OAUTH_STATE_TTL_MS = 10 * 60_000;

export interface VercelOAuthClient {
  clientId: string;
  clientSecret: string;
  /** The one callback address registered with Vercel, compared by Vercel byte for byte. */
  redirectUri: string;
}
export interface VercelOAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number;
}
export type VercelRefreshOutcome = { status: 'ok'; tokens: VercelOAuthTokens } | { status: 'rejected' } | { status: 'unavailable'; code: VercelRefreshFailureCode };
/** `rejected` means only that Vercel said the grant itself is dead (400 invalid_grant). Every other failure is `unavailable` with one of these fixed codes. */
export type VercelRefreshFailureCode = 'refresh_unreachable' | 'refresh_rate_limited' | 'refresh_refused' | 'refresh_bad_answer';
export interface VercelOAuthExchange {
  /** Throws VercelConnectionError `oauth_exchange_failed` (Vercel refused the code) or `provider_unreachable`. */
  exchangeCode(input: { code: string; codeVerifier: string }): Promise<VercelOAuthTokens>;
  refresh(refreshToken: string): Promise<VercelRefreshOutcome>;
}

const TOKEN_SHAPE = /^[\x21-\x7e]{8,4096}$/;

function parseTokens(body: unknown): VercelOAuthTokens | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const access = b.access_token;
  const refresh = b.refresh_token;
  const expires = b.expires_in;
  if (typeof access !== 'string' || !TOKEN_SHAPE.test(access)) return null;
  if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0 || expires > 31_536_000) return null;
  if (refresh !== undefined && refresh !== null && (typeof refresh !== 'string' || !TOKEN_SHAPE.test(refresh))) return null;
  return { accessToken: access, refreshToken: typeof refresh === 'string' ? refresh : null, expiresInSeconds: Math.floor(expires) };
}

/** The production exchange: one POST per call to Vercel's token endpoint through the caller's net-guarded, address-pinned fetch. Nothing it throws carries a body. */
export function createVercelOAuthExchange(opts: { fetch: typeof fetch; client: VercelOAuthClient; tokenUrl?: string; timeoutMs?: number }): VercelOAuthExchange {
  async function post(form: Record<string, string>): Promise<{ status: number; body: unknown } | null> {
    try {
      const res = await opts.fetch(new URL(opts.tokenUrl ?? VERCEL_OAUTH_TOKEN_URL), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': VERCEL_USER_AGENT },
        body: new URLSearchParams({ ...form, client_id: opts.client.clientId, client_secret: opts.client.clientSecret }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
      });
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        // fx-swallow-ok: a body that is not JSON is treated as no body; only the status decides, and nothing of the body is kept
        body = null;
      }
      return { status: res.status, body };
    } catch {
      // fx-swallow-ok: a network error or timeout is "could not reach Vercel"; its message can carry a host, so nothing of it is kept
      return null;
    }
  }
  return {
    async exchangeCode({ code, codeVerifier }) {
      const res = await post({ grant_type: 'authorization_code', code, redirect_uri: opts.client.redirectUri, code_verifier: codeVerifier });
      if (res === null || res.status >= 500) throw new VercelConnectionError('provider_unreachable');
      const tokens = res.status === 200 ? parseTokens(res.body) : null;
      if (tokens === null) throw new VercelConnectionError('oauth_exchange_failed');
      return tokens;
    },
    async refresh(refreshToken) {
      const res = await post({ grant_type: 'refresh_token', refresh_token: refreshToken });
      if (res === null || res.status >= 500) return { status: 'unavailable', code: 'refresh_unreachable' };
      if (res.status === 200) {
        const tokens = parseTokens(res.body);
        return tokens === null ? { status: 'unavailable', code: 'refresh_bad_answer' } : { status: 'ok', tokens };
      }
      if (res.status === 429) return { status: 'unavailable', code: 'refresh_rate_limited' };
      // Only a 400 whose body says invalid_grant means the refresh token is dead. invalid_client (a wrong or rotated secret on our side), invalid_request and the rest are ours to fix.
      const dead = res.status === 400 && typeof res.body === 'object' && res.body !== null && (res.body as Record<string, unknown>).error === 'invalid_grant';
      return dead ? { status: 'rejected' } : { status: 'unavailable', code: 'refresh_refused' };
    },
  };
}

const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();
const stateAad = (accountId: string, stateHash: Buffer): Buffer => buildAad(accountId, stateHash.toString('hex'), VERCEL_VERIFIER_PURPOSE);

/** Owner/admin only. Returns the Vercel address to send the browser to; one pending sign-in per person (a newer press replaces the older one). */
export async function startVercelOAuth(
  ctx: Pick<VercelConnectionCtx, 'pool' | 'principal' | 'kek'>,
  client: Pick<VercelOAuthClient, 'clientId' | 'redirectUri'>,
  now: () => Date = () => new Date(),
): Promise<{ authorizeUrl: string }> {
  const { accountId, userId } = ctx.principal;
  requireOwnerOrAdmin(await getMemberRole(ctx.pool, accountId, userId));
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const stateHash = sha256(state);
  const kekVersion = ctx.kek.currentVersion();
  const sealed = seal({ kek: ctx.kek.keyFor(kekVersion), aad: stateAad(accountId, stateHash) }, verifier);
  const created = now();
  await withTenant(ctx.pool, accountId, userId, async (client_) => {
    // This person's older pending sign-in is replaced, and every expired one of the account is swept (the admin_clear policy lets an admin delete them).
    await client_.query(`DELETE FROM vercel_oauth_states WHERE account_id = $1 AND (user_id = $2 OR expires_at <= $3)`, [accountId, userId, created]);
    await client_.query(
      `INSERT INTO vercel_oauth_states (state_hash, account_id, user_id, verifier_ciphertext, verifier_nonce, verifier_wrapped_dek, kek_version, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [stateHash, accountId, userId, sealed.ciphertext, sealed.nonce, sealed.wrappedDek, kekVersion, created, new Date(created.getTime() + VERCEL_OAUTH_STATE_TTL_MS)],
    );
  });
  const url = new URL(VERCEL_AUTHORIZE_URL);
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', client.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', VERCEL_OAUTH_SCOPE);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  url.searchParams.set('code_challenge_method', 'S256');
  return { authorizeUrl: url.toString() };
}

/**
 * The callback's work. Owner/admin only, and the state must be the one THIS person started in THIS account. The state row is consumed first and in
 * its own transaction, so a refused or failed attempt cannot be replayed. A sign-in over an existing connection replaces it in place (same row id, so
 * the seal's binding is unchanged); with none it creates one. The previous method's material is overwritten whole in one UPDATE.
 */
export async function completeVercelOAuth(
  ctx: Pick<VercelConnectionCtx, 'pool' | 'principal' | 'kek'> & { exchange: VercelOAuthExchange },
  input: { state: string; code: string },
  now: () => Date = () => new Date(),
): Promise<VercelConnectionView> {
  const { accountId, userId } = ctx.principal;
  requireOwnerOrAdmin(await getMemberRole(ctx.pool, accountId, userId));
  if (input.state.length === 0 || input.state.length > 200 || input.code.length === 0 || input.code.length > 2048) throw new VercelConnectionError('oauth_state_invalid');
  const stateHash = sha256(input.state);
  const consumed = await withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<{ verifier_ciphertext: Buffer; verifier_nonce: Buffer; verifier_wrapped_dek: Buffer; kek_version: number; expires_at: Date }>(
      `DELETE FROM vercel_oauth_states WHERE state_hash = $1 AND account_id = $2 AND user_id = $3
       RETURNING verifier_ciphertext, verifier_nonce, verifier_wrapped_dek, kek_version, expires_at`,
      [stateHash, accountId, userId],
    );
    return rows[0];
  });
  if (!consumed || consumed.expires_at.getTime() <= now().getTime()) throw new VercelConnectionError('oauth_state_invalid');
  let verifier: string;
  try {
    verifier = open(
      { kek: ctx.kek.keyFor(consumed.kek_version), aad: stateAad(accountId, stateHash) },
      { ciphertext: consumed.verifier_ciphertext, nonce: consumed.verifier_nonce, wrappedDek: consumed.verifier_wrapped_dek },
    );
  } catch {
    // fx-swallow-ok: a seal that does not open is an unusable state; the error text names key material, so only the closed code is raised
    throw new VercelConnectionError('oauth_state_invalid');
  }
  const tokens = await ctx.exchange.exchangeCode({ code: input.code, codeVerifier: verifier });

  const kekVersion = ctx.kek.currentVersion();
  const kek = ctx.kek.keyFor(kekVersion);
  const expiresAt = new Date(now().getTime() + tokens.expiresInSeconds * 1000);
  const fingerprint = fingerprintOf(tokens.accessToken, kek);
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const locked = await client.query<{ id: string }>(`SELECT id FROM vercel_connections WHERE account_id = $1 FOR UPDATE`, [accountId]);
    const replacing = locked.rows[0] !== undefined;
    const id = locked.rows[0]?.id ?? randomUUID();
    const access = seal({ kek, aad: buildAad(accountId, id, VERCEL_TOKEN_PURPOSE) }, tokens.accessToken);
    const refresh = tokens.refreshToken === null ? null : seal({ kek, aad: buildAad(accountId, id, VERCEL_REFRESH_PURPOSE) }, tokens.refreshToken);
    const values = [id, accountId, access.ciphertext, access.nonce, access.wrappedDek, kekVersion, fingerprint, expiresAt, refresh?.ciphertext ?? null, refresh?.nonce ?? null, refresh?.wrappedDek ?? null, userId];
    if (replacing) {
      await client.query(
        `UPDATE vercel_connections
            SET token_ciphertext = $3, token_nonce = $4, wrapped_dek = $5, kek_version = $6, token_fingerprint = $7, team_id = NULL, method = 'oauth', expires_at = $8,
                refresh_ciphertext = $9, refresh_nonce = $10, refresh_wrapped_dek = $11, status = 'ok', rejected_at = NULL, rotated_at = now()
          WHERE id = $1 AND account_id = $2`,
        values.slice(0, 11),
      );
    } else {
      await client.query(
        `INSERT INTO vercel_connections (id, account_id, token_ciphertext, token_nonce, wrapped_dek, kek_version, token_fingerprint, method, expires_at,
                                         refresh_ciphertext, refresh_nonce, refresh_wrapped_dek, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'oauth', $8, $9, $10, $11, $12)`,
        values,
      );
    }
    await client.query(`SELECT audit_write($1, $2::jsonb)`, [replacing ? 'vercel_connection.rotate' : 'vercel_connection.connect', JSON.stringify(replacing ? { fingerprint } : { fingerprint, team_scoped: false })]);
    return readView(client, accountId);
  });
}

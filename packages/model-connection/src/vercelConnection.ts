import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { emitDomainEvent } from '@fx/core/src/domain-events/emit.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { getMemberRole, requireOwnerOrAdmin } from '@fx/core/src/tenancy/authorize.js';
import { assertActiveMembership } from '@fx/core/src/tenancy/scopedAccess.js';
import {
  VERCEL_API_BASE,
  VERCEL_TEAM_RE,
  VERCEL_TOKEN_RE,
  VERCEL_USER_AGENT,
  refusalReason,
  type VercelCredential,
  type VercelCredentialResolver,
} from '@fx/core/src/setup-requests/vercelEnvSource.js';
import { fingerprintOf, open, seal } from './crypto.js';
import { NotFoundError } from './errors.js';
import type { KekSource } from './kek.js';
import { buildAad, type Principal } from './types.js';
import type { VercelOAuthExchange } from './vercelOAuth.js';

/**
 * D#598 P8d-2: the "connect Vercel" connection kind. One sealed Vercel API token per account, stored with the same envelope as a model key
 * (crypto.ts seal/open under the platform FX_KEK_V<n>), bound to (account, row, purpose 'vercel_token') so a ciphertext cannot be moved to
 * another account, row or kind.
 *
 * The token enters this file in `connectVercel` / `rotateVercel` and is handed to the validator and to `seal`. It leaves it ONLY through
 * `createSealedVercelCredentials(...).resolve`, the credential lookup the env-var check uses. No view, error, log line or audit row carries it,
 * and every error is a fixed string plus a code from {@link VercelConnectionErrorCode}.
 */

export const VERCEL_TOKEN_PURPOSE = 'vercel_token';
/** AR-06: the sealed OAuth refresh token's own binding, so it cannot be opened as the access token or the other way round. */
export const VERCEL_REFRESH_PURPOSE = 'vercel_refresh';
/** An access token this close to its end counts as expired, so a check never starts with one that dies mid-request. */
const VERCEL_OAUTH_EXPIRY_SKEW_MS = 60_000;

export type VercelConnectionErrorCode =
  | 'invalid_token_format'
  | 'invalid_team_id'
  | 'token_rejected'
  | 'provider_unreachable'
  | 'already_connected'
  | 'not_connected'
  | 'oauth_state_invalid'
  | 'oauth_exchange_failed';

const MESSAGES: Record<VercelConnectionErrorCode, string> = {
  invalid_token_format: 'the Vercel token is not in a form Vercel issues',
  invalid_team_id: 'the Vercel team id is not in a form Vercel issues',
  token_rejected: 'Vercel did not accept the token',
  provider_unreachable: 'Vercel could not be reached to check the token',
  already_connected: 'Vercel is already connected; replace the token instead',
  not_connected: 'Vercel is not connected',
  oauth_state_invalid: 'the Vercel sign-in was not started here, has expired or was already used',
  oauth_exchange_failed: 'Vercel did not accept the sign-in',
};

export class VercelConnectionError extends Error {
  constructor(public readonly code: VercelConnectionErrorCode) {
    super(MESSAGES[code]);
    this.name = 'VercelConnectionError';
  }
}

export type VercelTokenCheck = 'ok' | 'rejected' | 'unreachable';
/** Asks Vercel whether a token (and optional team) can list projects, the one thing the env-var check needs. */
export interface VercelTokenValidator {
  check(input: { token: string; teamId?: string }): Promise<VercelTokenCheck>;
}

/** The production validator: one GET with the caller-supplied (net-guarded, pinned) fetch. 200 ok, 401/403 rejected, anything else unreachable. */
export function createVercelTokenValidator(opts: { fetch: typeof fetch; baseUrl?: string; timeoutMs?: number }): VercelTokenValidator {
  return {
    async check({ token, teamId }) {
      const url = new URL('/v10/projects', opts.baseUrl ?? VERCEL_API_BASE);
      url.searchParams.set('limit', '1');
      if (teamId !== undefined) url.searchParams.set('teamId', teamId);
      try {
        const res = await opts.fetch(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}`, 'user-agent': VERCEL_USER_AGENT, accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
        });
        if (res.status === 200) {
          await res.body?.cancel();
          return 'ok';
        }
        // The same classifier the env-var check and the names read use: a refused token (401, or 403 with invalidToken/missingToken) and a valid token
        // that cannot list this scope (other 403, 404) are both "rejected" at connect time, because a token that cannot list projects is no use to us.
        return (await refusalReason(res)) !== undefined ? 'rejected' : 'unreachable';
      } catch {
        // fx-swallow-ok: a network error or timeout is "could not reach Vercel"; its message can carry a host, so nothing of it is kept
        return 'unreachable';
      }
    },
  };
}

export interface VercelConnectionCtx {
  pool: Pool;
  principal: Principal;
  kek: KekSource;
  validator: VercelTokenValidator;
}

export type VercelConnectionState = 'not_connected' | 'connected' | 'rejected';
export type VercelConnectionMethod = 'token' | 'oauth';
/** The only shape a caller ever sees: a display tail, never the token or any sealed column. */
export interface VercelConnectionView {
  state: VercelConnectionState;
  fingerprint: string | null;
  team_id: string | null;
  connected_at: Date | null;
  rotated_at: Date | null;
  rejected_at: Date | null;
  /** How it was connected; null when it is not. */
  method: VercelConnectionMethod | null;
}

const NOT_CONNECTED: VercelConnectionView = { state: 'not_connected', fingerprint: null, team_id: null, connected_at: null, rotated_at: null, rejected_at: null, method: null };

interface ViewRow {
  token_fingerprint: string;
  team_id: string | null;
  status: 'ok' | 'rejected';
  created_at: Date;
  rotated_at: Date | null;
  rejected_at: Date | null;
  method: VercelConnectionMethod;
  expires_at: Date | null;
  has_refresh: boolean;
}
const VIEW_COLUMNS = 'token_fingerprint, team_id, status, created_at, rotated_at, rejected_at, method, expires_at, (refresh_ciphertext IS NOT NULL) AS has_refresh';

function toView(row: ViewRow): VercelConnectionView {
  return {
    // Derived, not stamped: a sign-in whose access token has run out and that holds no refresh token cannot work again, so it reads as needing a reconnect
    // even before anything has tried it. With a refresh token the next use renews it; only a refusal there marks the row rejected.
    state: row.status === 'ok' && !(row.method === 'oauth' && row.expires_at !== null && row.expires_at.getTime() <= Date.now() && !row.has_refresh) ? 'connected' : 'rejected',
    fingerprint: row.token_fingerprint,
    team_id: row.team_id,
    connected_at: row.created_at,
    rotated_at: row.rotated_at,
    rejected_at: row.rejected_at,
    method: row.method,
  };
}

/** The status of the account's connection through a client already inside the tenant's transaction. */
export async function readView(client: PoolClient, accountId: string): Promise<VercelConnectionView> {
  const { rows } = await client.query<ViewRow>(`SELECT ${VIEW_COLUMNS} FROM vercel_connections WHERE account_id = $1`, [accountId]);
  return rows[0] ? toView(rows[0]) : NOT_CONNECTED;
}

const aadFor = (accountId: string, rowId: string): Buffer => buildAad(accountId, rowId, VERCEL_TOKEN_PURPOSE);

function assertTokenFormat(token: string): void {
  if (!VERCEL_TOKEN_RE.test(token)) throw new VercelConnectionError('invalid_token_format');
}

/** Any member may read the status. */
export async function getVercelConnection(ctx: Pick<VercelConnectionCtx, 'pool' | 'principal'>): Promise<VercelConnectionView> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    await assertActiveMembership(client, accountId, userId);
    const { rows } = await client.query<ViewRow>(`SELECT ${VIEW_COLUMNS} FROM vercel_connections WHERE account_id = $1`, [accountId]);
    return rows[0] ? toView(rows[0]) : NOT_CONNECTED;
  });
}

async function authorize(ctx: VercelConnectionCtx): Promise<void> {
  requireOwnerOrAdmin(await getMemberRole(ctx.pool, ctx.principal.accountId, ctx.principal.userId));
}

/**
 * Connects Vercel. Owner/admin only. The token is checked with Vercel BEFORE anything is encrypted or written, so a refused or unproven token
 * leaves no trace. A second connect is refused (`already_connected`): replacing is {@link rotateVercel}.
 */
export async function connectVercel(ctx: VercelConnectionCtx, input: { token: string; teamId?: string | undefined }): Promise<VercelConnectionView> {
  const { accountId, userId } = ctx.principal;
  await authorize(ctx);
  assertTokenFormat(input.token);
  if (input.teamId !== undefined && !VERCEL_TEAM_RE.test(input.teamId)) throw new VercelConnectionError('invalid_team_id');
  const verdict = await ctx.validator.check({ token: input.token, ...(input.teamId !== undefined ? { teamId: input.teamId } : {}) });
  if (verdict === 'rejected') throw new VercelConnectionError('token_rejected');
  if (verdict === 'unreachable') throw new VercelConnectionError('provider_unreachable');

  const id = randomUUID();
  const kekVersion = ctx.kek.currentVersion();
  const kek = ctx.kek.keyFor(kekVersion);
  const sealed = seal({ kek, aad: aadFor(accountId, id) }, input.token);
  const fingerprint = fingerprintOf(input.token, kek);
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<ViewRow>(
      `INSERT INTO vercel_connections (id, account_id, token_ciphertext, token_nonce, wrapped_dek, kek_version, token_fingerprint, team_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (account_id) DO NOTHING RETURNING ${VIEW_COLUMNS}`,
      [id, accountId, sealed.ciphertext, sealed.nonce, sealed.wrappedDek, kekVersion, fingerprint, input.teamId ?? null, userId],
    );
    if (!rows[0]) throw new VercelConnectionError('already_connected');
    await client.query(`SELECT audit_write('vercel_connection.connect', $1::jsonb)`, [JSON.stringify({ fingerprint, team_scoped: input.teamId !== undefined })]);
    return toView(rows[0]);
  });
}

/**
 * Replaces the stored token. Owner/admin only. The new token must be accepted by Vercel first (else the old one stays, untouched). The swap is
 * one UPDATE of every sealed column in one transaction, under a row lock: a concurrent reader sees the old token or the new one, never a mix.
 * The row keeps its id, so the AAD is unchanged. A rejected connection becomes connected again.
 */
export async function rotateVercel(ctx: VercelConnectionCtx, input: { token: string }): Promise<VercelConnectionView> {
  const { accountId, userId } = ctx.principal;
  await authorize(ctx);
  assertTokenFormat(input.token);
  const current = await getVercelConnection(ctx);
  if (current.state === 'not_connected') throw new VercelConnectionError('not_connected');
  const verdict = await ctx.validator.check({ token: input.token, ...(current.team_id !== null ? { teamId: current.team_id } : {}) });
  if (verdict === 'rejected') throw new VercelConnectionError('token_rejected');
  if (verdict === 'unreachable') throw new VercelConnectionError('provider_unreachable');

  const kekVersion = ctx.kek.currentVersion();
  const kek = ctx.kek.keyFor(kekVersion);
  const fingerprint = fingerprintOf(input.token, kek);
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const locked = await client.query<{ id: string; team_id: string | null }>(`SELECT id, team_id FROM vercel_connections WHERE account_id = $1 FOR UPDATE`, [accountId]);
    if (!locked.rows[0]) throw new VercelConnectionError('not_connected');
    // The token was checked against the team read before the lock; if the connection was replaced in between, it was not checked against this one. Ask again.
    if (locked.rows[0].team_id !== current.team_id) throw new VercelConnectionError('provider_unreachable');
    const sealed = seal({ kek, aad: aadFor(accountId, locked.rows[0].id) }, input.token);
    const { rows } = await client.query<ViewRow>(
      `UPDATE vercel_connections
          SET token_ciphertext = $2, token_nonce = $3, wrapped_dek = $4, kek_version = $5, token_fingerprint = $6,
              method = 'token', expires_at = NULL, refresh_ciphertext = NULL, refresh_nonce = NULL, refresh_wrapped_dek = NULL,
              status = 'ok', rejected_at = NULL, rotated_at = now()
        WHERE id = $1 RETURNING ${VIEW_COLUMNS}`,
      [locked.rows[0].id, sealed.ciphertext, sealed.nonce, sealed.wrappedDek, kekVersion, fingerprint],
    );
    await client.query(`SELECT audit_write('vercel_connection.rotate', $1::jsonb)`, [JSON.stringify({ fingerprint })]);
    return toView(rows[0]!);
  });
}

/** Disconnects Vercel: the row, with its ciphertext and wrapped data key, is deleted. Owner/admin only. */
export async function removeVercel(ctx: Pick<VercelConnectionCtx, 'pool' | 'principal'>): Promise<void> {
  const { accountId, userId } = ctx.principal;
  requireOwnerOrAdmin(await getMemberRole(ctx.pool, accountId, userId));
  await withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rowCount } = await client.query(`DELETE FROM vercel_connections WHERE account_id = $1`, [accountId]);
    // A sign-in started before the disconnect must not be able to finish it: clear every pending state of the account (any admin's, by the admin_clear policy).
    await client.query(`DELETE FROM vercel_oauth_states WHERE account_id = $1`, [accountId]);
    if (!rowCount) throw new NotFoundError('vercel_connections: no connection for this account');
    await client.query(`SELECT audit_write('vercel_connection.remove', $1::jsonb)`, [JSON.stringify({})]);
    // Tell the open windows, in the same transaction (as the model key's removal does).
    await emitDomainEvent(client, { type: 'vercel_connection.changed', accountId, payload: { state: 'removed' } });
  });
}

interface SealedRow {
  id: string;
  token_ciphertext: Buffer;
  token_nonce: Buffer;
  wrapped_dek: Buffer;
  kek_version: number;
  team_id: string | null;
  status: 'ok' | 'rejected';
  method: VercelConnectionMethod;
  expires_at: Date | null;
  refresh_ciphertext: Buffer | null;
  refresh_nonce: Buffer | null;
  refresh_wrapped_dek: Buffer | null;
}
const SEALED_COLUMNS = 'id, token_ciphertext, token_nonce, wrapped_dek, kek_version, team_id, status, method, expires_at, refresh_ciphertext, refresh_nonce, refresh_wrapped_dek';

/**
 * The credential lookup behind the env-var check ({@link VercelCredentialResolver}). This is the only place a stored token is opened.
 * It fails closed: no connection, a rejected one, a KEK version that is not configured, a row whose seal does not open (tampered, moved or
 * wrong version) and any database error all answer `unavailable`, logged by a fixed code. `ref` names the exact stored token (its nonce), so a
 * rejection recorded later never lands on a token that was rotated in meanwhile.
 */
export function createSealedVercelCredentials(opts: {
  pool: Pool;
  kek: KekSource;
  log?: (line: string) => void;
  /** AR-06: renews a signed-in connection's access token. Unset (the sign-in client is not set up): an expired sign-in answers `unavailable`. */
  oauth?: (() => VercelOAuthExchange | null) | null;
  now?: () => Date;
}): VercelCredentialResolver {
  const log = opts.log ?? ((line: string) => console.info(line));
  const note = (code: string): VercelCredential => {
    log(JSON.stringify({ event: 'vercel_credentials.unavailable', code }));
    return { status: 'unavailable' };
  };
  const logged = (code: string): null => {
    note(code);
    return null;
  };
  const clock = opts.now ?? (() => new Date());
  const expiring = (r: SealedRow): boolean => r.method === 'oauth' && r.expires_at !== null && r.expires_at.getTime() - VERCEL_OAUTH_EXPIRY_SKEW_MS <= clock().getTime();

  /**
   * Renews an expiring sign-in under a row lock, so two checks at once make one call to Vercel. Only a dead grant (no refresh token, or Vercel
   * answering 400 invalid_grant) marks the connection rejected, which the screen reads as "reconnect". Everything else (unreachable, 429, 5xx, a wrong or
   * rotated client secret, any other refusal, an answer that does not parse, the client unset) changes nothing: unavailable, with a fixed log code.
   */
  async function renew(accountId: string, id: string): Promise<SealedRow | null> {
    try {
      return await withTenant(opts.pool, accountId, async (client) => {
        const { rows } = await client.query<SealedRow>(`SELECT ${SEALED_COLUMNS} FROM vercel_connections WHERE id = $1 AND account_id = $2 AND status = 'ok' FOR UPDATE`, [id, accountId]);
        const cur = rows[0];
        if (!cur) return null;
        if (!expiring(cur)) return cur; // another request renewed it first
        const reject = async (): Promise<null> => {
          await client.query(`UPDATE vercel_connections SET status = 'rejected', rejected_at = now() WHERE id = $1`, [id]);
          return null;
        };
        if (!cur.refresh_ciphertext || !cur.refresh_nonce || !cur.refresh_wrapped_dek) return reject();
        const exchange = opts.oauth?.() ?? null;
        if (exchange === null) return logged('refresh_unconfigured');
        const refreshToken = open(
          { kek: opts.kek.keyFor(cur.kek_version), aad: buildAad(accountId, id, VERCEL_REFRESH_PURPOSE) },
          { ciphertext: cur.refresh_ciphertext, nonce: cur.refresh_nonce, wrappedDek: cur.refresh_wrapped_dek },
        );
        const outcome = await exchange.refresh(refreshToken);
        if (outcome.status === 'rejected') return reject();
        if (outcome.status === 'unavailable') return logged(outcome.code);
        const kekVersion = opts.kek.currentVersion();
        const kek = opts.kek.keyFor(kekVersion);
        const access = seal({ kek, aad: aadFor(accountId, id) }, outcome.tokens.accessToken);
        // A refresh answer without a new refresh token means the old one stays good.
        const next = outcome.tokens.refreshToken === null ? null : seal({ kek, aad: buildAad(accountId, id, VERCEL_REFRESH_PURPOSE) }, outcome.tokens.refreshToken);
        const done = await client.query<SealedRow>(
          `UPDATE vercel_connections
              SET token_ciphertext = $2, token_nonce = $3, wrapped_dek = $4, kek_version = $5, token_fingerprint = $6, expires_at = $7,
                  refresh_ciphertext = COALESCE($8, refresh_ciphertext), refresh_nonce = COALESCE($9, refresh_nonce), refresh_wrapped_dek = COALESCE($10, refresh_wrapped_dek)
            WHERE id = $1 RETURNING ${SEALED_COLUMNS}`,
          [id, access.ciphertext, access.nonce, access.wrappedDek, kekVersion, fingerprintOf(outcome.tokens.accessToken, kek), new Date(clock().getTime() + outcome.tokens.expiresInSeconds * 1000), next?.ciphertext ?? null, next?.nonce ?? null, next?.wrappedDek ?? null],
        );
        return done.rows[0] ?? null;
      });
    } catch {
      // fx-swallow-ok: a failed renewal is "cannot get a credential"; the error can name key material or a host, so only a fixed code is logged
      return logged('refresh_failed');
    }
  }

  return {
    get configured(): boolean {
      try {
        opts.kek.keyFor(opts.kek.currentVersion());
        return true;
      } catch {
        // fx-swallow-ok: an unset or malformed platform key means no connection can be sealed or opened; reported as unconfigured, nothing of the error kept
        return false;
      }
    },
    async resolve(accountId): Promise<VercelCredential> {
      let row: SealedRow | undefined;
      try {
        row = await withTenant(opts.pool, accountId, async (client) => {
          const { rows } = await client.query<SealedRow>(
            `SELECT ${SEALED_COLUMNS} FROM vercel_connections WHERE account_id = $1`,
            [accountId],
          );
          return rows[0];
        });
      } catch {
        // fx-swallow-ok: a failed read is "cannot get a credential" (check_unavailable); only a fixed code is logged
        return note('read_error');
      }
      if (!row) return { status: 'unavailable' };
      if (row.status !== 'ok') return { status: 'unavailable' };
      if (expiring(row)) {
        const renewed = await renew(accountId, row.id);
        if (renewed === null) return { status: 'unavailable' };
        row = renewed;
      }
      try {
        const token = open(
          { kek: opts.kek.keyFor(row.kek_version), aad: aadFor(accountId, row.id) },
          { ciphertext: row.token_ciphertext, nonce: row.token_nonce, wrappedDek: row.wrapped_dek },
        );
        return { status: 'ok', token, ...(row.team_id !== null ? { teamId: row.team_id } : {}), ref: row.token_nonce.toString('hex') };
      } catch {
        // fx-swallow-ok: a missing KEK version or a seal that does not open fails closed; the error text names key material, so only a fixed code is logged
        return note('open_failed');
      }
    },
    async markRejected(accountId, ref): Promise<boolean> {
      if (ref === undefined || !/^[0-9a-f]{24}$/.test(ref)) return false;
      const done = await withTenant(opts.pool, accountId, (client) =>
        client.query(
          `UPDATE vercel_connections SET status = 'rejected', rejected_at = now()
            WHERE account_id = $1 AND token_nonce = decode($2, 'hex') AND status = 'ok'`,
          [accountId, ref],
        ),
      );
      // false: the stored token is no longer the one that was refused (replaced meanwhile); true: it was marked, or already was
      if (done.rowCount) return true;
      const same = await withTenant(opts.pool, accountId, (client) =>
        client.query(`SELECT 1 FROM vercel_connections WHERE account_id = $1 AND token_nonce = decode($2, 'hex')`, [accountId, ref]),
      );
      return (same.rowCount ?? 0) > 0;
    },
  };
}

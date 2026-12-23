import type { Pool } from 'pg';
import { SignJWT, jwtVerify } from 'jose';
import { parseOperatorAccountIds } from '@fx/runtime/src/operatorSubscription.js';
import { getMemberRole, type MembershipRole } from '../tenancy/authorize.js';
import { withTenant } from '../tenancy/withTenant.js';
import { getSessionEpochAndRevocation, revokeSession } from './identity.js';
import { signinAllowlist } from './signinAllowlist.js';
import { VERIFY_TOKEN_KID, isVerifyTokenShaped } from './verifyTokenShape.js';

export { isVerifyTokenShaped };

/**
 * D#6 P3b: the verification session, a limited sign-in that one post-merge check uses to look at the running app. It is a different
 * kind of credential from a person's session, with its own key: `verifySession` (session.ts) rejects it, including every build made
 * before this file existed. What it may do is decided by the route classes (`@fx/api`'s `verifyClasses.ts`), never by the user's role.
 *
 *   - Staging only. Both `FX_DEPLOY_KIND` and `FX_DEPLOY_ENV` must be exactly `staging`, or nothing is signed and nothing accepted.
 *   - Off unless `FX_VERIFY_SESSION_REPO_IDS` and `FX_VERIFY_SESSION_USER_ID` are both set and well formed. One user, named there.
 *   - The repository's own on/off switch (`verify_settings.enabled`) is on, read at the time of asking.
 *   - One run: its id is the run's id. It ends 45 minutes after the run row was made, however often it is signed, and nothing
 *     re-issues it. It is refused once the run is no longer pending or running, once revoked, or after "sign out everywhere".
 */
export const VERIFY_SESSION_SECONDS = 45 * 60;

const KEY_LABEL = 'fx-verify-session-key-v1';
const TYPE = 'fx-verify';
const RUN_ROLE = 'deploy-verifier';
const LIVE_STATUSES: readonly string[] = ['pending', 'running'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Env = Record<string, string | undefined>;

export interface VerifyPools {
  /** app_user: the membership, the run row and the refusal record, each under the account's own row security. */
  pool: Pool;
  /** platform_ops: the user's session epoch and the revocation list. */
  platformOpsPool: Pool;
}

export interface VerifySubject {
  accountId: string;
  userId: string;
  runId: string;
}

export interface VerifyIdentity extends VerifySubject {
  role: MembershipRole;
  epoch: number;
  /** ms since epoch */
  issuedAtMs: number;
}

export interface VerifySessionSettings {
  repoIds: ReadonlySet<string>;
  userId: string;
}

/** The settings, or null when the feature is off: not staging, or either setting absent or malformed. */
export function verifySessionSettings(env: Env = process.env): VerifySessionSettings | null {
  if (env.FX_DEPLOY_KIND !== 'staging' || env.FX_DEPLOY_ENV !== 'staging') return null;
  const repos = (env.FX_VERIFY_SESSION_REPO_IDS ?? '').split(',').map((part) => part.trim().toLowerCase());
  const userId = (env.FX_VERIFY_SESSION_USER_ID ?? '').trim().toLowerCase();
  if (repos.some((id) => !UUID.test(id)) || !UUID.test(userId)) return null;
  return { repoIds: new Set(repos), userId };
}

/** Whether a session could be signed at all: the signing secret is set and long enough. */
export const verifySigningConfigured = (env: Env): boolean => (env.FX_SESSION_SECRET?.length ?? 0) >= 32;

async function signingKey(env: Env): Promise<Uint8Array | null> {
  if (!verifySigningConfigured(env)) return null;
  const secret = env.FX_SESSION_SECRET!;
  const bytes = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', base, bytes.encode(KEY_LABEL)));
}

/** Everything that must hold now, from settings and rows. Null on any failure: the reason is never told to the caller of the app. */
async function liveRun(
  pools: VerifyPools,
  subject: VerifySubject,
  env: Env,
  nowMs: number,
): Promise<{ role: MembershipRole; epoch: number; deadlineMs: number } | null> {
  const settings = verifySessionSettings(env);
  if (settings === null) return null;
  const { accountId, userId, runId } = subject;
  if (userId.toLowerCase() !== settings.userId) return null;
  if (!parseOperatorAccountIds(env.FX_OPERATOR_ACCOUNT_IDS)?.has(accountId.toLowerCase())) return null;
  // The sign-in allowlist must be on; the epoch read below refuses a user whose login is not on it.
  if (signinAllowlist(env) === null) return null;
  const live = await getSessionEpochAndRevocation(pools.platformOpsPool, userId, runId);
  if (live === null || live.revoked) return null;
  const role = await getMemberRole(pools.pool, accountId, userId);
  if (role === null) return null;
  const run = await withTenant(pools.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<{ role: string; status: string; repo_id: string | null; created_at: Date }>(
      // The repository's own switch is part of the answer: switching checking off ends the session at once, not when the run is ended.
      `SELECT r.role, r.status, r.dispatch_repo_id AS repo_id, r.created_at FROM agent_runs r
         JOIN verify_settings s ON s.account_id = r.account_id AND s.repo_id = r.dispatch_repo_id AND s.enabled
        WHERE r.id = $1 AND r.account_id = $2`,
      [runId, accountId],
    );
    return rows[0];
  });
  if (!run || run.role !== RUN_ROLE || !LIVE_STATUSES.includes(run.status)) return null;
  if (run.repo_id === null || !settings.repoIds.has(run.repo_id.toLowerCase())) return null;
  const deadlineMs = run.created_at.getTime() + VERIFY_SESSION_SECONDS * 1000;
  return nowMs < deadlineMs ? { role, epoch: live.epoch, deadlineMs } : null;
}

/**
 * Signs the session for one run, for the user the setting names. Only the start of a check calls this: there is no route to it.
 * Null when any condition fails. The token is a secret: it goes to the sandbox firewall and nowhere else, never into a log,
 * an error, a stored workflow value or a response.
 */
export async function signVerifySession(
  pools: VerifyPools,
  run: { accountId: string; runId: string },
  env: Env = process.env,
  now: () => number = Date.now,
): Promise<{ token: string; expiresAt: Date } | null> {
  const settings = verifySessionSettings(env);
  const key = await signingKey(env);
  if (settings === null || key === null) return null;
  const subject = { accountId: run.accountId, runId: run.runId, userId: settings.userId };
  const nowMs = now();
  const live = await liveRun(pools, subject, env, nowMs);
  if (live === null) return null;
  const iat = Math.floor(nowMs / 1000);
  // The deadline is on the database's clock and `iat` on this server's: the cap keeps a difference between them from making a token longer than is accepted.
  const exp = Math.min(Math.floor(live.deadlineMs / 1000), iat + VERIFY_SESSION_SECONDS);
  const token = await new SignJWT({ typ: TYPE, run: subject.runId, acct: subject.accountId, uid: subject.userId, ep: live.epoch })
    .setProtectedHeader({ alg: 'HS256', kid: VERIFY_TOKEN_KID })
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(key);
  return { token, expiresAt: new Date(exp * 1000) };
}

/** The identity a token stands for right now, or null. Checked against the settings and the database on every call. */
export async function resolveVerifySession(
  pools: VerifyPools,
  token: string,
  env: Env = process.env,
  now: () => number = Date.now,
): Promise<VerifyIdentity | null> {
  if (verifySessionSettings(env) === null || !isVerifyTokenShaped(token)) return null;
  const key = await signingKey(env);
  if (key === null) return null;
  const nowMs = now();
  let claims: Record<string, unknown>;
  try {
    claims = (await jwtVerify(token, key, { algorithms: ['HS256'], currentDate: new Date(nowMs), requiredClaims: ['exp', 'iat'] })).payload;
  } catch {
    // fx-swallow-ok: a token that does not verify or has expired is an unauthenticated request; its value is never reported
    return null;
  }
  const { typ, run, acct, uid, ep, iat, exp } = claims;
  if (typ !== TYPE || typeof run !== 'string' || typeof acct !== 'string' || typeof uid !== 'string' || typeof ep !== 'number') return null;
  if (typeof iat !== 'number' || typeof exp !== 'number' || exp - iat > VERIFY_SESSION_SECONDS) return null;
  if (!UUID.test(run) || !UUID.test(acct) || !UUID.test(uid)) return null;
  const live = await liveRun(pools, { accountId: acct, userId: uid, runId: run }, env, nowMs);
  if (live === null || live.epoch !== ep) return null;
  return { accountId: acct, userId: uid, runId: run, role: live.role, epoch: ep, issuedAtMs: iat * 1000 };
}

/** Ends the session of a run. The end of a check calls this; it never touches the user's own sign-ins. */
export async function revokeVerifySession(platformOpsPool: Pool, userId: string, runId: string): Promise<void> {
  await revokeSession(platformOpsPool, runId, userId, new Date(Date.now() + VERIFY_SESSION_SECONDS * 1000));
}

export const VERIFY_REFUSED_EVENT = 'verify.refused';
const METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * Writes on the run that the session asked for something it may not do, so that a check whose click was refused can never be read
 * as a pass. `route` is a route's own name (an operationId or a path template), never a request's path, query, headers or body.
 * One row per method and route. If it cannot be written, the session is ended and the error is thrown.
 */
export async function recordVerifyRefusal(pools: VerifyPools, subject: VerifySubject, refused: { method: string; route: string }): Promise<void> {
  const { accountId, userId, runId } = subject;
  // The method is the one request value written here, so only a known one is kept; the route is one of our own names.
  const payload = JSON.stringify({ method: METHODS.includes(refused.method) ? refused.method : 'OTHER', route: refused.route });
  try {
    await withTenant(pools.pool, accountId, userId, async (client) => {
      // The same per-run lock every other writer of run_events takes before choosing a seq (runStatusWriter.ts); a test pins the key.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`run_events_seq:${runId}`]);
      await client.query(
        `INSERT INTO run_events (account_id, run_id, seq, kind, payload)
         SELECT $1, $2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = $2), $3::text, $4::jsonb
          WHERE NOT EXISTS (SELECT 1 FROM run_events WHERE run_id = $2 AND kind = $3::text AND payload = $4::jsonb)`,
        [accountId, runId, VERIFY_REFUSED_EVENT, payload],
      );
    });
  } catch (err) {
    await revokeVerifySession(pools.platformOpsPool, userId, runId);
    throw err;
  }
}

/** What the run's session was refused. A non-empty answer means a check of that run must not be reported as passed. */
export async function readVerifyRefusals(pool: Pool, subject: VerifySubject): Promise<{ method: string; route: string }[]> {
  return withTenant(pool, subject.accountId, subject.userId, async (client) => {
    const { rows } = await client.query<{ payload: { method: string; route: string } }>(
      'SELECT payload FROM run_events WHERE run_id = $1 AND account_id = $2 AND kind = $3 ORDER BY seq',
      [subject.runId, subject.accountId, VERIFY_REFUSED_EVENT],
    );
    return rows.map((r) => r.payload);
  });
}

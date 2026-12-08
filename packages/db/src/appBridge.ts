import type { Pool } from "pg";

/** Forge workspace apps (FA-05a): what the apps bridge reads and records per call (migration 1171). Every call needs app.account_id set by the caller's transaction. */

type Queryable = Pick<Pool, "query">;

/** The one place the daily figure lives: a constant, not plan data. 60 a minute and this many a day per install, whichever is reached first. */
export const BRIDGE_CALLS_PER_DAY = 30_000;

export interface BridgeInstall {
  appId: string;
  appName: string;
  /** The hash the install is pinned to now; a window that loaded another one is stale. */
  bundleSha256: string;
  approvedScopes: string[];
  /** Final rows in the last 24 hours, counted up to the cap passed to resolve. */
  callsToday: number;
}
export interface AppModelLimits {
  dailyCalls: number;
  perMinute: number;
  maxOutputTokens: number;
  maxInputBytes: number;
}
export type BridgePhase = "dispatched" | "final" | "aggregate";
export type BridgeOutcome = "started" | "ok" | "refused" | "error" | "rate_limited";
export interface BridgeAudit {
  userId: string;
  /** Only the session's own install is recorded; any other id writes a row with no app and no install. */
  installId: string | null;
  bundleSha256: string | null;
  op: string;
  phase: BridgePhase;
  outcome: BridgeOutcome;
  errorCode?: string | null;
  /** The inner route's id for a write op. Never an argument value, a body or a result. */
  targetId?: string | null;
  count?: number;
}
export interface BridgeAuditRow {
  id: string;
  userId: string;
  appId: string | null;
  installId: string | null;
  appName: string | null;
  bundleSha256: string | null;
  op: string;
  phase: BridgePhase;
  outcome: BridgeOutcome;
  errorCode: string | null;
  targetId: string | null;
  count: number;
  at: Date;
}

export class AppBridgeStore {
  constructor(private readonly db: Queryable) {}

  /** The install in the session's account, or null: another account's install and a missing one are the same answer. */
  async resolve(installId: string, cap: number = BRIDGE_CALLS_PER_DAY): Promise<BridgeInstall | null> {
    const { rows } = await this.db.query(`SELECT * FROM app_bridge_resolve($1::uuid, $2::integer)`, [installId, cap]);
    const r = rows[0];
    return r === undefined ? null : { appId: r.app_id, appName: r.app_name, bundleSha256: r.bundle_sha256, approvedScopes: r.scopes, callsToday: r.calls_today };
  }

  /**
   * Reserves one call of `op` for the install's app (migration 1182): under an advisory lock keyed on the account and the app, counts the app's reservations in the last 24 hours
   * and writes a `dispatched` row only when the count is under `cap`. Returns the row's id, or null at the cap (nothing written). Commit the transaction before the request goes out.
   */
  async reserveModelCall(userId: string, installId: string, bundleSha256: string, op: string, cap: number): Promise<string | null> {
    const { rows } = await this.db.query(`SELECT app_bridge_reserve_model_call($1::uuid, $2::uuid, $3, $4, $5::integer) AS id`, [userId, installId, bundleSha256, op, cap]);
    const id = rows[0]?.id;
    return id === null || id === undefined ? null : String(id);
  }

  /** The owner's limits for the app, or null when none are set (the caller then uses the built-in defaults). The session's own account only. */
  async getModelLimits(appId: string): Promise<AppModelLimits | null> {
    const { rows } = await this.db.query(`SELECT daily_calls, per_minute, max_output_tokens, max_input_bytes FROM app_model_limits WHERE app_id = $1::uuid`, [appId]);
    const r = rows[0];
    return r === undefined ? null : { dailyCalls: r.daily_calls, perMinute: r.per_minute, maxOutputTokens: r.max_output_tokens, maxInputBytes: r.max_input_bytes };
  }

  /**
   * Stores the owner's limits for an app of the session's account (the caller checks the app is the account's own). The row policy lets only an owner's session write (any other role
   * gets a 42501), and the table's CHECKs refuse a figure above the hard ceilings (23514).
   */
  async setModelLimits(accountId: string, appId: string, userId: string, l: AppModelLimits): Promise<void> {
    await this.db.query(
      `INSERT INTO app_model_limits (account_id, app_id, daily_calls, per_minute, max_output_tokens, max_input_bytes, updated_by) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid)
       ON CONFLICT (account_id, app_id) DO UPDATE SET daily_calls = EXCLUDED.daily_calls, per_minute = EXCLUDED.per_minute, max_output_tokens = EXCLUDED.max_output_tokens,
         max_input_bytes = EXCLUDED.max_input_bytes, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [accountId, appId, l.dailyCalls, l.perMinute, l.maxOutputTokens, l.maxInputBytes, userId],
    );
  }

  async audit(a: BridgeAudit): Promise<void> {
    await this.db.query(`SELECT app_bridge_audit($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9)`, [
      a.userId, a.installId, a.bundleSha256, a.op, a.phase, a.outcome, a.errorCode ?? null, a.targetId ?? null, a.count ?? 1,
    ]);
  }

  async list(limit: number): Promise<BridgeAuditRow[]> {
    const { rows } = await this.db.query(`SELECT * FROM app_bridge_audit_list($1)`, [limit]);
    return rows.map((r) => ({
      id: String(r.id), userId: r.user_id, appId: r.app_id, installId: r.install_id, appName: r.app_name, bundleSha256: r.bundle_sha256, op: r.op, phase: r.phase,
      outcome: r.outcome, errorCode: r.error_code, targetId: r.target_id, count: r.count, at: r.at,
    }));
  }
}

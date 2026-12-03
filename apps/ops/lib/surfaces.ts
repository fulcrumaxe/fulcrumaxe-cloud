import type { Pool, PoolClient } from "pg";
import { SURFACES, isSurfaceKey, type SurfaceKey } from "@fx/features/src/surfaces.js";
import { withStaff } from "./withStaff";

/**
 * The Surfaces page's data and writes. Every database call runs inside withStaff (the one place apps/ops opens a transaction),
 * through the three ops views and functions of migration 1156 and the four setters and clearers of 1154. The console holds no
 * table privilege, so there is no other way in.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_REASON_CHARS = 1000;

export const isAccountId = (value: unknown): boolean => typeof value === "string" && UUID.test(value);

export interface SettingRow {
  surfaceKey: string;
  state: string;
  reason: string;
  changedAt: string;
  changedByName: string | null;
}

export interface AuditRow {
  id: string;
  createdAt: string;
  action: string;
  accountId: string | null;
  reason: string;
  staffName: string | null;
  surfaceKey: string | null;
  state: string | null;
  previous: string | null;
}

export interface SurfacesPageData {
  environment: SettingRow[];
  audit: AuditRow[];
}

/** The account's overrides; `null` when no account has that id. An account without overrides gives an empty list. */
export interface AccountLookup {
  accountId: string;
  overrides: SettingRow[];
}

const iso = (value: unknown): string => (value instanceof Date ? value.toISOString() : String(value));

interface SettingDbRow {
  surface_key: string;
  state: string;
  reason: string;
  changed_at: Date;
  changed_by_name: string | null;
}
const toSetting = (r: SettingDbRow): SettingRow => ({ surfaceKey: r.surface_key, state: r.state, reason: r.reason, changedAt: iso(r.changed_at), changedByName: r.changed_by_name });

async function lookupIn(client: PoolClient, accountId: string): Promise<AccountLookup | null> {
  const { rows } = await client.query<SettingDbRow & { account_id: string }>("SELECT * FROM ops_surface_account_lookup($1::uuid)", [accountId]);
  if (rows.length === 0) return null;
  return { accountId, overrides: rows.filter((r) => r.surface_key !== null).map(toSetting) };
}

export function readSurfacesPage(pool: Pool, staffId: string): Promise<SurfacesPageData> {
  return withStaff(pool, staffId, async (client) => {
    const env = await client.query<SettingDbRow>("SELECT surface_key, state, reason, changed_at, changed_by_name FROM ops_surface_environment");
    const audit = await client.query<{
      id: string;
      created_at: Date;
      action: string;
      account_id: string | null;
      reason: string;
      staff_name: string | null;
      surface_key: string | null;
      state: string | null;
      previous: string | null;
    }>("SELECT id, created_at, action, account_id, reason, staff_name, surface_key, state, previous FROM ops_surface_audit_recent");
    return {
      environment: env.rows.map(toSetting),
      audit: audit.rows.map((r) => ({
        id: r.id,
        createdAt: iso(r.created_at),
        action: r.action,
        accountId: r.account_id,
        reason: r.reason,
        staffName: r.staff_name,
        surfaceKey: r.surface_key,
        state: r.state,
        previous: r.previous,
      })),
    };
  });
}

export function lookupAccount(pool: Pool, staffId: string, accountId: string): Promise<AccountLookup | null> {
  return withStaff(pool, staffId, (client) => lookupIn(client, accountId));
}

// ----------------------------------------------------------------------------------------------------------- changes

export type Scope = "environment" | "account";

export interface Change {
  scope: Scope;
  accountId?: string;
  surfaceKey: SurfaceKey;
  action: "set" | "clear";
  /** Present for `set` only. */
  state?: "on" | "off";
  reason: string;
}

export type Parsed = { ok: true; change: Change } | { ok: false; status: number; error: string };

const refuse = (error: string, status = 400): Parsed => ({ ok: false, status, error });

/** Checks one request body. Returns the first problem as a fixed code; never echoes anything the caller sent. */
export function parseChange(scope: Scope, body: Record<string, unknown> | null): Parsed {
  if (!body) return refuse("bad_request");
  const { surfaceKey, action, state, reason, accountId } = body;
  if (!isSurfaceKey(surfaceKey)) return refuse("unknown_surface");
  if (SURFACES.find((s) => s.key === surfaceKey)?.alwaysOn === true) return refuse("engine_always_on");
  if (action !== "set" && action !== "clear") return refuse("bad_action");
  if (action === "set" && state !== "on" && state !== "off") return refuse("bad_state");
  if (typeof reason !== "string" || reason.trim() === "") return refuse("reason_required");
  if (reason.trim().length > MAX_REASON_CHARS) return refuse("reason_too_long");
  if (scope === "account" && !isAccountId(accountId)) return refuse("bad_account");
  return {
    ok: true,
    change: {
      scope,
      ...(scope === "account" ? { accountId: String(accountId) } : {}),
      surfaceKey,
      action,
      ...(action === "set" ? { state: state as "on" | "off" } : {}),
      reason: reason.trim(),
    },
  };
}

export type Applied = { ok: true; changed: boolean; state?: string } | { ok: false; status: number; error: string };

/** Runs one change as the staff member. An account change for an id that names no account is refused (404) before anything is written. */
export function applyChange(pool: Pool, staffId: string, change: Change): Promise<Applied> {
  return withStaff(pool, staffId, async (client): Promise<Applied> => {
    if (change.scope === "environment") {
      if (change.action === "set") {
        const { rows } = await client.query<{ v: string }>("SELECT ops_set_surface($1, $2, $3) AS v", [change.surfaceKey, change.state, change.reason]);
        return { ok: true, changed: true, state: rows[0]!.v };
      }
      const { rows } = await client.query<{ v: boolean }>("SELECT ops_clear_surface($1, $2) AS v", [change.surfaceKey, change.reason]);
      return { ok: true, changed: rows[0]!.v };
    }
    const accountId = change.accountId!;
    if ((await lookupIn(client, accountId)) === null) return { ok: false, status: 404, error: "unknown_account" };
    if (change.action === "set") {
      const { rows } = await client.query<{ v: string }>("SELECT ops_set_account_surface($1::uuid, $2, $3, $4) AS v", [accountId, change.surfaceKey, change.state, change.reason]);
      return { ok: true, changed: true, state: rows[0]!.v };
    }
    const { rows } = await client.query<{ v: boolean }>("SELECT ops_clear_account_surface($1::uuid, $2, $3) AS v", [accountId, change.surfaceKey, change.reason]);
    return { ok: true, changed: rows[0]!.v };
  });
}

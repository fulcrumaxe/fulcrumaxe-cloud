import type { Pool } from 'pg';
import { ENGINE_NOTIFY_KINDS, type EngineNotifyKind } from './engineNotify.js';

type TenantClient = Pick<Pool, 'query'>;

/** The caller's own choices as a full map: a kind with no row is on. Run inside `withTenant` (the policy reads the session's account and user). */
export async function readEngineNotifyPrefs(client: TenantClient): Promise<Record<EngineNotifyKind, boolean>> {
  const { rows } = await client.query<{ kind: EngineNotifyKind; enabled: boolean }>('SELECT kind, enabled FROM engine_notify_prefs');
  const out = Object.fromEntries(ENGINE_NOTIFY_KINDS.map((k) => [k, true])) as Record<EngineNotifyKind, boolean>;
  for (const r of rows) out[r.kind] = r.enabled;
  return out;
}

/** Sets the caller's choice for the given kinds, creating or updating their own rows. Run inside `withTenant`. */
export async function writeEngineNotifyPrefs(client: TenantClient, accountId: string, userId: string, changes: Partial<Record<EngineNotifyKind, boolean>>): Promise<void> {
  for (const kind of ENGINE_NOTIFY_KINDS) {
    const enabled = changes[kind];
    if (enabled === undefined) continue;
    await client.query(
      `INSERT INTO engine_notify_prefs (account_id, user_id, kind, enabled) VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id, user_id, kind) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
      [accountId, userId, kind, enabled],
    );
  }
}

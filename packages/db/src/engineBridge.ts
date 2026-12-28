import { FORGE_CLOSED_CODE, FORGE_CLOSED_SENTENCE, engineHadSql, engineHasHadSql, forgeIntake } from './forgeIntake.js';
import type { PoolClient } from 'pg';
import { writeEngineAudit } from './engineAudit.js';

/**
 * Engine bridge EB-4: the account's two switches and ticked repos (migration 1027), and the owner's "Delete engine data". Every function runs on a tenant client
 * from `withTenant` (a session; row security refuses a member and a token principal, so a route's own role check is a second lock, not the only one). Every change
 * writes its audit row in the same transaction, so a failed audit write undoes the change.
 */
export interface EngineBridgeSettings {
  watch_enabled: boolean;
  operate_enabled: boolean;
  repo_ids: string[];
}

export async function readEngineBridgeSettings(client: Pick<PoolClient, 'query'>): Promise<EngineBridgeSettings> {
  const s = await client.query<{ watch_enabled: boolean; operate_enabled: boolean }>(`SELECT watch_enabled, operate_enabled FROM engine_bridge_settings`);
  const r = await client.query<{ repo_id: string }>(`SELECT repo_id FROM engine_bridge_repos ORDER BY repo_id`);
  return { watch_enabled: s.rows[0]?.watch_enabled ?? false, operate_enabled: s.rows[0]?.operate_enabled ?? false, repo_ids: r.rows.map((x) => x.repo_id) };
}

/**
 * The per-account lock every writer of the bridge's switches and ticked repos takes before it reads them: `PUT /engine/settings` (through `setEngineBridgeSettings`) and the
 * project confirm route. Both read the switches, decide, then write, so without one shared lock a confirm's consent check ("operate may go on for exactly these repos") can go
 * stale between its read and its write (CWE-367). Held to the end of the transaction; taking it twice in one transaction is harmless.
 */
export async function lockEngineBridge(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('engine_bridge:' || NULLIF(current_setting('app.account_id', true), ''), 0))`);
}

/** Operate would cover a repo that was not read as private before the lock. `code` is the API's 409 code. */
export class EngineOperateRefusal extends Error {
  constructor(readonly code: 'operate_public_pending' | 'repo_visibility_unknown' | typeof FORGE_CLOSED_CODE) {
    super(code === FORGE_CLOSED_CODE ? FORGE_CLOSED_SENTENCE : code === 'operate_public_pending' ? "Operate isn't available for public repos yet. The engine can watch this repo, but won't act on it." : "GitHub didn't say whether that repository is public or private. Try again in a minute");
  }
}

/**
 * CWE-367: the caller reads each repo's visibility (a network read) before the lock, from the settings it saw then. Under the lock the committed state may differ, so the repos that
 * this write would newly operate (all of the final set when operate was off, else only those not already ticked) are computed again, and any that the pre-lock read did not see
 * as private is refused. A repo absent from `read` counts as unknown. Reads nothing itself.
 */
function refuseUnlessOperateRead(before: EngineBridgeSettings, repoIds: readonly string[] | undefined, read: ReadonlyMap<string, 'private' | 'public' | 'unknown'>): void {
  const finalSet = repoIds ?? before.repo_ids;
  const have = new Set(before.repo_ids.map((id) => id.toLowerCase()));
  const need = before.operate_enabled ? finalSet.filter((id) => !have.has(id.toLowerCase())) : [...finalSet];
  let unknown = false;
  for (const id of need) {
    const v = read.get(id.toLowerCase()) ?? 'unknown';
    if (v === 'public') throw new EngineOperateRefusal('operate_public_pending');
    if (v !== 'private') unknown = true;
  }
  if (unknown) throw new EngineOperateRefusal('repo_visibility_unknown');
}

/** While nothing new is taken (forgeIntake.ts): a repo this write would newly operate, or newly tick, must be one the engine has had. */
async function refuseNewToEngine(client: Pick<PoolClient, 'query'>, before: EngineBridgeSettings, operate: boolean, repoIds: readonly string[] | undefined): Promise<void> {
  const final = repoIds ?? before.repo_ids;
  const account = (await client.query<{ id: string }>(`SELECT NULLIF(current_setting('app.account_id', true), '')::uuid AS id`)).rows[0]!.id;
  const operatedBefore = new Set(before.operate_enabled ? before.repo_ids : []);
  const ticked = new Set(before.repo_ids);
  for (const id of final) {
    const operated = operate && !operatedBefore.has(id);
    if (!operated && ticked.has(id)) continue;
    const { rows } = await client.query<{ had: boolean }>(engineHasHadSql({ bridged: false }), [account, id]);
    if (!rows[0]!.had) throw new EngineOperateRefusal(FORGE_CLOSED_CODE);
  }
}

/**
 * Applies a change to the switches and the ticked repos, one audit row per facet that actually changed (`engine_bridge.settings_changed`, payload `kind` of
 * `watch_on`, `watch_off`, `operate_on`, `operate_off`, `repo_added` or `repo_removed`, plus `repo_id` for the repo kinds). Turning watch off while operate is on
 * is refused by the table's own CHECK, so a caller turns operate off first. Whether a repo may be ticked at all (private, `runner_local`) is the route's to check. `operateRead` is required: with operate on after the write, a repo it does not list counts as unknown.
 */
export async function setEngineBridgeSettings(
  client: Pick<PoolClient, 'query'>,
  userId: string,
  patch: { watch_enabled?: boolean; operate_enabled?: boolean; repo_ids?: readonly string[] },
  operateRead: ReadonlyMap<string, 'private' | 'public' | 'unknown'>,
): Promise<EngineBridgeSettings> {
  await lockEngineBridge(client);
  const before = await readEngineBridgeSettings(client);
  const watch = patch.watch_enabled ?? before.watch_enabled;
  const operate = patch.operate_enabled ?? before.operate_enabled;
  // Fail closed: the gate runs whenever operate is on after this write, and a caller with no read passes an empty map (every repo then counts as unknown).
  if (operate) refuseUnlessOperateRead(before, patch.repo_ids, operateRead);
  if (!forgeIntake.open) await refuseNewToEngine(client, before, operate, patch.repo_ids);
  await client.query(
    `INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled, updated_by)
     VALUES (NULLIF(current_setting('app.account_id', true), '')::uuid, $1, $2, $3)
     ON CONFLICT (account_id) DO UPDATE SET watch_enabled = EXCLUDED.watch_enabled, operate_enabled = EXCLUDED.operate_enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [watch, operate, userId],
  );
  if (watch !== before.watch_enabled) await writeEngineAudit(client, 'engine_bridge.settings_changed', { kind: watch ? 'watch_on' : 'watch_off' });
  if (operate !== before.operate_enabled) await writeEngineAudit(client, 'engine_bridge.settings_changed', { kind: operate ? 'operate_on' : 'operate_off' });
  if (patch.repo_ids !== undefined) {
    const want = new Set(patch.repo_ids);
    const have = new Set(before.repo_ids);
    for (const id of have) {
      if (want.has(id)) continue;
      await client.query(`DELETE FROM engine_bridge_repos WHERE repo_id = $1`, [id]);
      await writeEngineAudit(client, 'engine_bridge.settings_changed', { kind: 'repo_removed', repo_id: id });
    }
    for (const id of want) {
      if (have.has(id)) continue;
      await client.query(`INSERT INTO engine_bridge_repos (account_id, repo_id, enabled_by) VALUES (NULLIF(current_setting('app.account_id', true), '')::uuid, $1, $2)`, [id, userId]);
      await writeEngineAudit(client, 'engine_bridge.settings_changed', { kind: 'repo_added', repo_id: id });
    }
  }
  return readEngineBridgeSettings(client);
}

export interface EngineSettingsView {
  watch_enabled: boolean;
  operate_enabled: boolean;
  can_edit: boolean;
  repos: Array<{ repo_id: string; full_name: string; enabled: boolean; eligible: boolean; refusal: 'repo_not_runner_local' | 'repo_visibility_unknown' | null; bridged_runner_id: string | null }>;
}

/**
 * The settings screen's read: the switches and every repo of the account with its `owner/name` (never an id or null on screen: a repo whose name is not known yet
 * reads "Unnamed repository (<first 8 of its id>)"), whether it is ticked, and whether it can be: only a `runner_local` repo whose visibility GitHub answered can. A public repo
 * is eligible (D#845 O-9; the engine track admits it, and its events hold ids and enums only). Whether GitHub answered is a read the route does and passes in as
 * `unknownRepoIds`: such a repo is `eligible: false` with `refusal: 'repo_visibility_unknown'`, and a repo that is not `runner_local` is refused as `repo_not_runner_local` first. `can_edit` is the caller's, given by the route from the session's role.
 */
export async function readEngineSettingsView(client: Pick<PoolClient, 'query'>, canEdit: boolean, unknownRepoIds: ReadonlySet<string> = new Set()): Promise<EngineSettingsView> {
  const s = await readEngineBridgeSettings(client);
  // `bridged_runner_id`: the runner whose bridge last reported for the repo (its newest engine session), or null when none ever has. The account's own
  // `account_id` predicate is explicit on both tables, on top of RLS. Nothing else about the session leaves here: no instance id, no version, no path.
  const { rows } = await client.query<{ id: string; full_name: string | null; execution_mode: string; bridged_runner_id: string | null }>(
    `SELECT r.id, CASE WHEN r.gh_owner IS NOT NULL AND r.gh_name IS NOT NULL THEN r.gh_owner || '/' || r.gh_name END AS full_name, r.execution_mode, b.runner_id AS bridged_runner_id
       FROM repos r
       LEFT JOIN LATERAL (SELECT s.runner_id FROM engine_sessions s WHERE s.repo_id = r.id AND s.account_id = r.account_id ORDER BY s.created_at DESC, s.id LIMIT 1) b ON true
      WHERE r.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid${forgeIntake.open ? '' : ` AND (${engineHadSql('r.account_id', 'r.id', { bridged: false })} OR r.id = ANY($1::uuid[]))`}
      ORDER BY r.gh_owner, r.gh_name, r.id`,
    forgeIntake.open ? [] : [s.repo_ids],
  );
  const on = new Set(s.repo_ids);
  return {
    watch_enabled: s.watch_enabled,
    operate_enabled: s.operate_enabled,
    can_edit: canEdit,
    repos: rows.map((r) => {
      const refusal = r.execution_mode !== 'runner_local' ? ('repo_not_runner_local' as const) : unknownRepoIds.has(r.id) ? ('repo_visibility_unknown' as const) : null;
      return { repo_id: r.id, full_name: r.full_name ?? `Unnamed repository (${r.id.slice(0, 8)})`, enabled: on.has(r.id), eligible: refusal === null, refusal, bridged_runner_id: r.bridged_runner_id };
    }),
  };
}

/** Removes every engine session of the account, with its events and read model (an owner on a session only; the switches stay). Returns how many sessions went. */
export async function deleteEngineData(client: Pick<PoolClient, 'query'>): Promise<number> {
  const { rows } = await client.query<{ n: number }>(`SELECT engine_data_delete() AS n`);
  const n = rows[0]!.n;
  await writeEngineAudit(client, 'engine_bridge.data_deleted', {});
  return n;
}

export interface EngineRepoFreshness {
  /** The repo's newest engine session by the server's clock (its newest bridge session when it has no engine session yet). */
  session_id: string;
  engine_instance_id: string;
  /** Which kind of session `session_id` is. */
  session_kind: 'engine' | 'bridge' | 'detail';
  /** The latest event or heartbeat across every session of the repo, engine and bridge. */
  as_of: string | null;
  /** Seconds since the runner was last heard on any session of the repo (derived on read, never stored). */
  heard_age_s: number | null;
  /** The age of each source the engine reads, as the repo's newest engine session last reported them (a bridge session and the engine host's spool session report none, so they never speak for the sources). */
  source_ages_s: Record<string, number>;
  /** The latest 20 holes in the seq numbers across every session of the repo, newest detected first. A hole in a session of a runner that holds its on-demand events back is expected (they are in the detail session) and is left out. */
  gaps: Array<{ from_seq: number; to_seq: number; before_ts: string | null }>;
  /** Events missing across every session of the repo (the sum over every hole, not only the 20 listed). */
  missing_events: number;
  /** Events the runner holds back on its machine until someone watches: the sum of the lengths of the repo's held holes (they are never counted in `missing_events`). */
  held_events: number;
  /** The lowest seq the repo's detail sessions hold (the cursor for "load older"), or null while none has uploaded. */
  oldest_seq: number | null;
}

/**
 * What every per-repo screen shows about the data's age and completeness (null when the repo has no session): when the last event or heartbeat was, how long
 * since the runner was last heard (derived on read, never stored), the age of each source the engine reads, and every recorded gap. It merges every session of the
 * repo, the engine's and the runner's bridge sessions (v1.6; a bridge heartbeat keeps the data fresh while the engine is quiet): `as_of` is the newest of them all and
 * `heard_age_s` the smallest, never what only the newest session says. Sessions are ordered by the server's clock (`created_at`, `last_heard_at`), never by an
 * event time the runner chose.
 */
export async function readEngineRepoFreshness(client: Pick<PoolClient, 'query'>, repoId: string, accountId: string): Promise<EngineRepoFreshness | null> {
  // Every statement names the account as well as the repo: row security confines a tenant client, and the predicate keeps an RLS-bypassing client (a test, a job) to the one account it names.
  const agg = await client.query(
    `SELECT count(*)::int AS n, max(GREATEST(last_event_at, last_heartbeat_at)) AS as_of, EXTRACT(EPOCH FROM (now() - max(last_heard_at)))::float8 AS heard
       FROM engine_sessions WHERE account_id = $1 AND repo_id = $2`,
    [accountId, repoId],
  );
  const a = agg.rows[0];
  if (a.n === 0) return null;
  const head = await client.query(
    `SELECT id, engine_instance_id, session_kind FROM engine_sessions WHERE account_id = $1 AND repo_id = $2 ORDER BY (session_kind = 'engine') DESC, created_at DESC, id LIMIT 1`,
    [accountId, repoId],
  );
  const ages = await client.query(
    `SELECT source_ages_s FROM engine_sessions WHERE account_id = $1 AND repo_id = $2 AND session_kind IN ('engine', 'detail') AND source_ages_s IS NOT NULL ORDER BY last_heard_at DESC NULLS LAST, created_at DESC, id LIMIT 1`,
    [accountId, repoId],
  );
  const g = await client.query(
    `SELECT from_seq, to_seq, before_ts FROM engine_session_gaps WHERE account_id = $1 AND NOT held AND session_id IN (SELECT id FROM engine_sessions WHERE account_id = $1 AND repo_id = $2) ORDER BY detected_at DESC, session_id, from_seq DESC LIMIT 20`,
    [accountId, repoId],
  );
  const m = await client.query(
    `SELECT COALESCE(sum(to_seq - from_seq + 1) FILTER (WHERE NOT held), 0)::text AS missing, COALESCE(sum(to_seq - from_seq + 1) FILTER (WHERE held), 0)::text AS held
       FROM engine_session_gaps WHERE account_id = $1 AND session_id IN (SELECT id FROM engine_sessions WHERE account_id = $1 AND repo_id = $2)`,
    [accountId, repoId],
  );
  // The lowest seq of any detail session of the repo: one primary-key probe per session.
  const o = await client.query(
    `SELECT min(low)::text AS oldest FROM (
       SELECT (SELECT min(e.seq) FROM engine_events e WHERE e.account_id = $1 AND e.session_id = s.id) AS low
         FROM engine_sessions s WHERE s.account_id = $1 AND s.repo_id = $2 AND s.session_kind = 'detail') d`,
    [accountId, repoId],
  );
  const row = head.rows[0];
  return {
    session_id: row.id,
    engine_instance_id: row.engine_instance_id,
    session_kind: row.session_kind,
    as_of: a.as_of === null ? null : new Date(a.as_of).toISOString(),
    heard_age_s: a.heard === null ? null : Math.max(0, Math.round(a.heard)),
    source_ages_s: ages.rows[0]?.source_ages_s ?? {},
    gaps: g.rows.map((r) => ({ from_seq: Number(r.from_seq), to_seq: Number(r.to_seq), before_ts: r.before_ts === null ? null : new Date(r.before_ts).toISOString() })),
    missing_events: Number(m.rows[0].missing),
    held_events: Number(m.rows[0].held),
    oldest_seq: o.rows[0].oldest === null ? null : Number(o.rows[0].oldest),
  };
}

/** The panels of the Team app that have a read route of their own, and so an "as of" of their own. */
export type EnginePanel = 'agents' | 'lanes' | 'gates' | 'asks' | 'log' | 'usage' | 'stats';

/**
 * The event kinds each panel's reader reads, the same sets as the database's `engine_kind_panels` (a pg test compares the two). `usage` also reads ticks that carried a figure, which
 * is why it is asked with a body test (`usageOnly`).
 */
export const ENGINE_PANEL_KINDS: Readonly<Record<EnginePanel, { kinds: readonly string[]; usageOnly?: readonly string[] }>> = {
  agents: { kinds: ['agent_started', 'agent_linked', 'agent_stopped'] },
  lanes: { kinds: ['merge_lane'] },
  gates: { kinds: ['merge_lane', 'gate_receipt'] },
  asks: { kinds: ['ask_raised', 'ask_cleared'] },
  log: { kinds: ['team_log_line'] },
  usage: { kinds: ['agent_linked'], usageOnly: ['agent_stopped', 'tick_ended'] },
  stats: { kinds: ['agent_started', 'agent_linked', 'agent_stopped', 'merged', 'gate_receipt'] },
};

/**
 * When the repo's newest event for one panel reached the cloud (the server's own `received_at`, never a time the runner chose), across every session of the repo, or null when the panel
 * has had none. One index probe per session and kind (`engine_events_panel_recent`, 1061).
 */
export async function readEnginePanelAsOf(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string, panel: EnginePanel): Promise<string | null> {
  const spec = ENGINE_PANEL_KINDS[panel];
  const { rows } = await client.query<{ at: Date | null }>(
    `SELECT max(t.at) AS at
       FROM engine_sessions s
       CROSS JOIN LATERAL (
         SELECT (SELECT max(e.received_at) FROM engine_events e WHERE e.account_id = $1 AND e.session_id = s.id AND e.kind = k.kind) AS at
           FROM unnest($3::text[]) AS k(kind)
         UNION ALL
         SELECT (SELECT max(e.received_at) FROM engine_events e WHERE e.account_id = $1 AND e.session_id = s.id AND e.kind = u.kind AND e.body ? 'usage') AS at
           FROM unnest($4::text[]) AS u(kind)
       ) t
      WHERE s.account_id = $1 AND s.repo_id = $2`,
    [accountId, repoId, [...spec.kinds], [...(spec.usageOnly ?? [])]],
  );
  const at = rows[0]?.at ?? null;
  return at === null ? null : new Date(at).toISOString();
}

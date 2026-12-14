import type { PoolClient } from 'pg';
import { BRIDGE_REFUSAL_REASONS, ENGINE_STOP_REASONS } from '@fulcrumaxe/runner-protocol';

/**
 * D#845 ON-14b: the session and setup facts of each repo of the engine list, and the derived quota state. Everything is derived on every read from the setup row, the sandbox view, the halt marker and the ingest counters;
 * nothing is stamped. Every field is an enum, a count, a timestamp or a machine name a person of the account typed: no text the engine wrote.
 */

/** The ingest definer's day caps (migration 1027 and every later `engine_events_ingest`): 5000 accepted events a session and 20000 a repo per UTC day. A test pins the migration text to these numbers. */
export const SESSION_EVENT_QUOTA = 5000;
export const REPO_EVENT_QUOTA = 20000;
/** The same 180 s as `LIVE_WITHIN_S` in panels.ts (not imported: panels imports this file). A test pins the two together. */
export const ENGINE_LIVE_WITHIN_S = 180;

export type StopReasonWord = (typeof ENGINE_STOP_REASONS)[number];
export type StartMode = 'created' | 'resumed' | 'fresh';
export type SessionState = 'never' | 'starting' | 'running' | 'stale' | 'stopped' | 'halted' | 'runner_removed';
export type SetupStatus = 'none' | 'open' | 'done';
export type QuotaState = 'ok' | 'session_full' | 'repo_full';

export interface SetupFacts {
  /** `done` once the install finished, `open` while a setup is under way (or failed and waiting for a retry), `none` for a repo with no setup or a removed one. */
  status: SetupStatus;
  phase: string | null;
  sub_step: string | null;
  state: 'started' | 'ok' | 'failed' | null;
  failure_code: string | null;
}
export interface SessionFacts {
  state: SessionState;
  /** How the newest successful start came up; null while no sandbox of the repo is listed (a deleted session has no row to read it from). */
  last_start_mode: StartMode | null;
  last_start_at: string | null;
  /** The signed reason of the stop that ended the session, only while its sandbox is stopped; null for a reason outside the closed list. */
  stopped_reason: StopReasonWord | null;
  /** When the sandbox last changed state, as the runner's inventory reports it; null with no sandbox. */
  state_at: string | null;
}
export interface QuotaFacts {
  state: QuotaState;
  session_used: number;
  session_limit: number;
  repo_used: number;
  repo_limit: number;
  /** The next 00:00 UTC, when both counters start again. */
  resets_at: string;
}
export type BridgeRefusalReason = (typeof BRIDGE_REFUSAL_REASONS)[number];
/**
 * D#587 bug 78: what the runner last said about bridging this repo. `refused` says why (a closed word) and stays until the runner says it bridges again or its bridge is heard from after the refusal;
 * `recovered` is the runner's word that it bridges again. Null when it never said either, or when a refusal was followed by the bridge's own heartbeat.
 */
export interface BridgeFacts {
  state: 'refused' | 'recovered';
  reason: BridgeRefusalReason | null;
  at: string;
  /** The runner that said it: the card names it even when the repo is not placed and no live session names a runner. Null when the session's runner is gone. */
  runner_name: string | null;
}
export interface RepoSessionFacts {
  /** The placed machine's name, or the runner that served the newest session when the repo is not placed; null with neither. */
  machine_name: string | null;
  setup: SetupFacts;
  session: SessionFacts;
  quota: QuotaFacts;
  bridge: BridgeFacts | null;
}

/** Pure. The sandbox states a runner reports: `creating`, `running`, `stopped`, `snapshotted` (read as stopped) and `error`, which says nothing about the engine and falls through to liveness. */
export function sessionStateOf(i: { liveness: 'live' | 'stale' | 'runner_removed' | 'never'; halted: boolean; sandbox: string | null; hostStopped?: boolean; sessionGone?: boolean }): SessionState {
  if (i.liveness === 'runner_removed') return 'runner_removed';
  if (i.halted) return 'halted';
  if (i.sandbox === 'stopped' || i.sandbox === 'snapshotted') return 'stopped';
  if (i.sandbox === 'creating') return 'starting';
  // D#587 live bug 65: a machine host (no listed sandbox) whose newest word is "stopped" is stopped, however lively the bridge beside it still is: the bridge's own heartbeats must not read as a running engine.
  if (i.sandbox === null && i.hostStopped === true) return 'stopped';
  // D#587 bug 100: an engine session the machine started, and whose inventory reported since then no longer lists, is not running (a runner restart ended it, or a stop on the standard tier, which lists only running sessions).
  if (i.sandbox === null && i.sessionGone === true) return 'stopped';
  if (i.liveness === 'live') return 'running';
  if (i.liveness === 'stale') return 'stale';
  return i.sandbox === 'running' ? 'starting' : 'never';
}

/**
 * D#587 live bug 65. The machine host's own words (`host_started`, `host_stopped`, `host_resumed`) say whether it runs; the newest one decides, derived on every read and never stored. `host_stopped` is a stopped host;
 * `host_started` is a running one, and `host_resumed` (a local stop was lifted, but `engine-host resume` starts nothing) is still a stopped host, with no reason word: only `host_started` clears a stop. Pure.
 */
export function hostStoppedOf(newestHostKind: string | null | undefined): boolean {
  return newestHostKind === 'host_stopped' || newestHostKind === 'host_resumed';
}

/**
 * The stop reason a machine host's `host_stopped` carries, in the words the Team page already draws for a stopped session. `operate_off` is dropped while operate is on again (the host is about to be brought back, and
 * "stopped because operate was turned off" beside an operate switch that is on would be false); a reason with no word of its own (`crash_loop`, `machine_shutdown`, or none) reads as a plain stop. Pure.
 */
export function hostStopReasonOf(hostReason: string | null | undefined, operateOn: boolean): StopReasonWord | null {
  if (hostReason === 'stopped_by_person') return 'person';
  if (hostReason === 'halted') return 'halt';
  if (hostReason === 'operate_off') return operateOn ? null : 'operate_off';
  return null;
}

/** Pure. The runner's newest bridging word as a fact: a refusal that the bridge's own heartbeat has since outlived is no refusal, and a reason outside the closed list reads as `unexpected`, never as text. */
export function bridgeFactsOf(i: { kind: string | null | undefined; reason: string | null | undefined; at: Date | string | null | undefined; beatAfter: boolean; runnerName?: string | null }): BridgeFacts | null {
  if (i.at === null || i.at === undefined) return null;
  if (i.kind === 'bridge_recovered') return { state: 'recovered', reason: null, at: new Date(i.at).toISOString(), runner_name: i.runnerName ?? null };
  if (i.kind !== 'bridge_refused' || i.beatAfter) return null;
  const known = (BRIDGE_REFUSAL_REASONS as readonly string[]).includes(i.reason ?? '');
  return { state: 'refused', reason: known ? (i.reason as BridgeRefusalReason) : 'unexpected', at: new Date(i.at).toISOString(), runner_name: i.runnerName ?? null };
}

/** Pure. A counter from a day other than today's is 0: the ingest resets it on the first event of a new UTC day, and a read must not wait for that event. A repo at its cap shows before a session at its own. */
export function quotaOf(i: { today: string; sessionDay: string | null; sessionCount: number; repoDay: string | null; repoCount: number; resetsAt: Date }): QuotaFacts {
  const session_used = i.sessionDay === i.today ? i.sessionCount : 0;
  const repo_used = i.repoDay === i.today ? i.repoCount : 0;
  const state: QuotaState = repo_used >= REPO_EVENT_QUOTA ? 'repo_full' : session_used >= SESSION_EVENT_QUOTA ? 'session_full' : 'ok';
  return { state, session_used, session_limit: SESSION_EVENT_QUOTA, repo_used, repo_limit: REPO_EVENT_QUOTA, resets_at: i.resetsAt.toISOString() };
}

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

export interface SessionFactKey {
  accountId: string;
  repoId: string;
  liveness: 'live' | 'stale' | 'runner_removed' | 'never';
  halted: boolean;
  /** Whether the account's operate switch is on now; absent reads as on (the stop word "operate was turned off" is then never claimed). */
  operateOn?: boolean;
  /** The name of the runner that served the newest session, the fallback for a repo that is not placed. */
  runnerName: string | null;
}

/**
 * The facts for every listed repo, in one query keyed on (account, repo) pairs: each table is joined on both ids, on top of row security, so a repo id of another account (or a second repo of this one) reads nothing.
 * Returned in the order of `keys`.
 */
export async function readRepoSessionFacts(client: PoolClient, keys: SessionFactKey[], unnamedMember: string): Promise<RepoSessionFacts[]> {
  if (keys.length === 0) return [];
  const { rows } = await client.query(
    `SELECT k.ord, ps.phase AS setup_phase, ps.sub_step AS setup_sub_step, ps.state AS setup_state, ps.failure_code AS setup_failure_code,
            sb.state AS sandbox_state, sb.state_at AS sandbox_state_at, sb.stopped_reason, sb.last_start_mode, sb.last_start_at,
            ds.start_mode AS gone_start_mode, ds.ended_at AS gone_start_at, dx.kind AS gone_end_kind, dx.stop_reason AS gone_stop_reason, dx.ended_at AS gone_end_at,
            (rep.seen_at > COALESCE(dx.ended_at, ds.ended_at)) AS reported_after,
            -- D#587 bug 108: the engine's OWN session (not the bridge's) was heard within the live window and after the start job ended: the engine is up, whatever the inventory says (the start job ends before the sandbox is first listed).
            EXISTS (SELECT 1 FROM engine_sessions xs WHERE xs.account_id = k.account_id AND xs.repo_id = k.repo_id AND xs.session_kind = 'engine' AND xs.last_heard_at > COALESCE(dx.ended_at, ds.ended_at)
                       AND xs.last_heard_at > now() - make_interval(secs => $4::float8)) AS engine_heard_since_start,
            pl.runner_id AS placed_runner, rs.name AS placed_name, COALESCE(NULLIF(ru.name, ''), NULLIF(ru.github_login, ''), $3) AS placed_registrant,
            he.kind AS host_kind, he.reason AS host_reason, he.received_at AS host_at,
            br.kind AS bridge_kind, br.reason AS bridge_reason, br.received_at AS bridge_at, br.beat_after AS bridge_beat_after,
            CASE WHEN br.runner_id IS NULL THEN NULL ELSE COALESCE(brs.name, 'Unnamed runner (' || COALESCE(NULLIF(bru.name, ''), NULLIF(bru.github_login, ''), $3) || ')') END AS bridge_runner_name,
            es.quota_count AS session_count, eq.quota_day::text AS repo_day, COALESCE(eq.quota_count, 0) AS repo_count,
            (now() AT TIME ZONE 'utc')::date::text AS today, (((now() AT TIME ZONE 'utc')::date + 1)::timestamp AT TIME ZONE 'utc') AS resets_at
       FROM unnest($1::uuid[], $2::uuid[]) WITH ORDINALITY AS k(account_id, repo_id, ord)
       -- The repo's newest setup; a removed one is no setup.
       LEFT JOIN LATERAL (SELECT s.phase, s.sub_step, s.state, s.failure_code FROM project_setups s
                           WHERE s.account_id = k.account_id AND s.repo_id = k.repo_id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) ps ON true
       LEFT JOIN project_placements pl ON pl.account_id = k.account_id AND pl.repo_id = k.repo_id
       -- The repo's sandbox listing: the placed runner's first (a repo moved between machines can list two, and a late change on the old machine's leftover must not win), then the newest.
       LEFT JOIN LATERAL (SELECT e.state, e.state_at, e.stopped_reason, e.last_start_mode, e.last_start_at FROM engine_session_sandboxes e
                           WHERE e.account_id = k.account_id AND e.repo_id = k.repo_id ORDER BY (e.runner_id = pl.runner_id) DESC NULLS LAST, e.state_at DESC, e.sandbox_name LIMIT 1) sb ON true
       -- D#587 bug 100: the newest done start of the repo on its placed machine, the newest done stop or delete after it, and when that machine last reported its sandbox inventory. A machine that reported after
       -- both and lists no sandbox of the repo is not running its session (the standard tier lists only running sessions; a runner restart ends them).
       LEFT JOIN LATERAL (SELECT j.start_mode, j.ended_at FROM machine_jobs j
                           WHERE j.account_id = k.account_id AND j.repo_id = k.repo_id AND j.runner_id = pl.runner_id AND j.kind = 'engine_session_start' AND j.state = 'done' AND j.ended_at IS NOT NULL
                           ORDER BY j.ended_at DESC, j.id DESC LIMIT 1) ds ON true
       LEFT JOIN LATERAL (SELECT j.kind, j.stop_reason, j.ended_at FROM machine_jobs j
                           WHERE j.account_id = k.account_id AND j.repo_id = k.repo_id AND j.runner_id = pl.runner_id AND j.kind IN ('engine_session_stop', 'engine_session_delete') AND j.state = 'done' AND j.ended_at > ds.ended_at
                           ORDER BY j.ended_at DESC, j.id DESC LIMIT 1) dx ON true
       LEFT JOIN runner_sandbox_reports rep ON rep.account_id = pl.account_id AND rep.runner_id = pl.runner_id
       LEFT JOIN runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id
       LEFT JOIN runner_settings rs ON rs.account_id = rn.account_id AND rs.runner_id = rn.id
       LEFT JOIN users ru ON ru.id = rn.registered_by
       -- D#587 bug 65: the newest word of a machine host (from any session of the repo): stopped or started decides whether the engine runs when no sandbox is listed.
       LEFT JOIN LATERAL (SELECT v.kind, v.body ->> 'reason' AS reason, v.received_at FROM engine_events v JOIN engine_sessions vs ON vs.id = v.session_id AND vs.account_id = v.account_id
                           WHERE vs.account_id = k.account_id AND vs.repo_id = k.repo_id AND v.kind IN ('host_started', 'host_stopped', 'host_resumed')
                           ORDER BY v.received_at DESC, v.seq DESC LIMIT 1) he ON true
       -- D#587 bug 78: the runner's newest word on bridging this repo (bridge_refused with a closed reason, or bridge_recovered), from any bridge session of it: a few rows a repo, through engine_events_panel_recent (session_id, kind, received_at).
       -- A refusal is over once a bridge session of the repo has heartbeat after it (a runner restarted in the meantime says nothing, but its bridge is heard from again); that is read here, so no state is kept.
       LEFT JOIN LATERAL (SELECT v.kind, v.body ->> 'reason' AS reason, v.received_at, vs.runner_id,
                                 EXISTS (SELECT 1 FROM engine_sessions hs WHERE hs.account_id = k.account_id AND hs.repo_id = k.repo_id AND hs.last_heartbeat_at > v.received_at) AS beat_after
                            FROM engine_events v JOIN engine_sessions vs ON vs.id = v.session_id AND vs.account_id = v.account_id
                           WHERE vs.account_id = k.account_id AND vs.repo_id = k.repo_id AND v.kind IN ('bridge_refused', 'bridge_recovered')
                           ORDER BY v.received_at DESC, v.seq DESC LIMIT 1) br ON true
       -- The refusing runner's name, resolved like the placed one and joined on both account and repo's account, so another account's runner never names itself here.
       LEFT JOIN runners brn ON brn.account_id = k.account_id AND brn.id = br.runner_id
       LEFT JOIN runner_settings brs ON brs.account_id = brn.account_id AND brs.runner_id = brn.id
       LEFT JOIN users bru ON bru.id = brn.registered_by
       -- The counters that pause uploads: ingest caps every session kind (engine, bridge, detail) at its own 5000 a day and the runner holds the whole repo on any of them, so the binding count is the highest of the newest session of each kind.
       LEFT JOIN LATERAL (SELECT COALESCE(max(CASE WHEN n.quota_day = (now() AT TIME ZONE 'utc')::date THEN n.quota_count ELSE 0 END), 0) AS quota_count
                            FROM (SELECT DISTINCT ON (x.session_kind) x.quota_day, x.quota_count FROM engine_sessions x
                                   WHERE x.account_id = k.account_id AND x.repo_id = k.repo_id AND x.session_kind IN ('engine', 'bridge', 'detail')
                                   ORDER BY x.session_kind, x.created_at DESC, x.id DESC) n) es ON true
       LEFT JOIN engine_repo_quota eq ON eq.account_id = k.account_id AND eq.repo_id = k.repo_id
      ORDER BY k.ord`,
    [keys.map((k) => k.accountId), keys.map((k) => k.repoId), unnamedMember, ENGINE_LIVE_WITHIN_S],
  );
  return rows.map((r, i): RepoSessionFacts => {
    const key = keys[i]!;
    const phase = r.setup_phase as string | null;
    const status: SetupStatus = phase === null || phase === 'removed' ? 'none' : phase === 'done' ? 'done' : 'open';
    const reasons = ENGINE_STOP_REASONS as readonly string[];
    const sandboxState = (r.sandbox_state ?? null) as string | null;
    const hostStopped = sandboxState === null && hostStoppedOf(r.host_kind);
    // A deleted session has no sandbox to be "stopped": it reads as it did before (liveness), never as a stop.
    const gone = sandboxState === null && !hostStopped && r.gone_start_at !== null && r.gone_end_kind !== 'engine_session_delete' && r.reported_after === true && r.engine_heard_since_start !== true;
    const goneReason = gone && r.gone_stop_reason !== null && reasons.includes(r.gone_stop_reason) ? (r.gone_stop_reason as StopReasonWord) : null;
    return {
      machine_name: r.placed_runner === null ? key.runnerName : (r.placed_name ?? `Unnamed runner (${r.placed_registrant})`),
      setup: status === 'none' ? { status, phase: null, sub_step: null, state: null, failure_code: null } : { status, phase, sub_step: r.setup_sub_step, state: r.setup_state, failure_code: r.setup_failure_code },
      session: {
        state: sessionStateOf({ liveness: key.liveness, halted: key.halted, sandbox: sandboxState, hostStopped, sessionGone: gone }),
        last_start_mode: gone ? (r.gone_start_mode ?? null) : (r.last_start_mode ?? null),
        last_start_at: gone ? iso(r.gone_start_at) : iso(r.last_start_at ?? null),
        stopped_reason: gone ? goneReason : hostStopped ? (r.host_kind === 'host_resumed' ? null : hostStopReasonOf(r.host_reason, key.operateOn !== false)) : r.stopped_reason !== null && r.stopped_reason !== undefined && reasons.includes(r.stopped_reason) ? (r.stopped_reason as StopReasonWord) : null,
        // A session that ended with no stop job (a runner restart) has no time the cloud knows: null, never the time it was noticed.
        state_at: gone ? iso(r.gone_end_at ?? null) : hostStopped ? iso(r.host_at ?? null) : iso(r.sandbox_state_at ?? null),
      },
      quota: quotaOf({ today: r.today, sessionDay: r.today, sessionCount: Number(r.session_count), repoDay: r.repo_day, repoCount: Number(r.repo_count), resetsAt: new Date(r.resets_at) }),
      bridge: bridgeFactsOf({ kind: r.bridge_kind, reason: r.bridge_reason, at: r.bridge_at, beatAfter: r.bridge_beat_after === true, runnerName: r.bridge_runner_name ?? null }),
    };
  });
}

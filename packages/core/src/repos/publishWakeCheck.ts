import type { PoolClient } from 'pg';
import { surfaceOnWith } from '@fx/features/src/surfaceGuard.js';
import { specOfItemSql, TERMINAL_WORK_ITEM_STAGES } from '../work-items/stages.js';
import { NEWER_MAIN_REFUSALS } from './publicChangeCopy.js';
import { PUBLISH_ATTEMPT_LIMIT } from './planePushRecord.js';
import { RUNNER_MODES_SQL } from './runnerModes.js';
import { REFUSED_UPDATE_SQL, UPDATE_WAKE_EVENT, UPDATE_WAKE_LIMIT } from './refusedUpdate.js';

/**
 * THE one answer to "can the cloud still push this refused public change by itself". The worker's wake asks it before and while preparing a push, and the card
 * asks it before it promises one, so the two cannot disagree. It reads only our rows. What only GitHub knows (the branch changed, or it conflicts with main)
 * the wake records on the build's run when it finds it (`WAKE_NOTE_EVENT`), and the card reads that note.
 */

/** A refusal older than this is left to a person. */
export const WAKE_WINDOW_DAYS = 7;

/** On the build's executor run: what the last look found on GitHub, `{ why }`. */
export const WAKE_NOTE_EVENT = 'plane.wake_note';
export type WakeNote = 'branch_changed' | 'conflict' | 'nothing_new';

export type WakeBlock =
  | 'not_refused'
  | 'closed'
  | 'stopped'
  | 'taken_over'
  | 'attempts'
  | 'too_old'
  | 'stacked'
  | 'spec_changed'
  | 'not_connected'
  | 'machine'
  | 'pipeline_off'
  /** An automatic push found commits the platform did not make. */
  | 'branch_changed';

export type WakeCheck =
  | { ok: true; executorRunId: string; refusedHead: string; publicRepoId: string; note: WakeNote | null }
  | { ok: false; why: WakeBlock };

type Row = {
  state: string;
  code: string | null;
  managed: boolean;
  recent: boolean;
  stage: string;
  halted: boolean;
  stacked: boolean;
  machine: boolean;
  pushes: number;
  runtime: string | null;
  refused_head: string | null;
  executor_run: string | null;
  spec_changed: boolean;
  paired: boolean;
  public_repo_id: string | null;
  note: string | null;
};

/**
 * `pipelineOn`: how to read the account's pipeline surface when `client`'s login may not (the surface read is granted to `app_user` and `platform_ops`, and a
 * refused read answers "on"). The worker passes its own; the card reads on its client.
 */
export async function readWakeCheck(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, pushId: string, pipelineOn?: (accountId: string) => Promise<boolean>): Promise<WakeCheck> {
  const { rows } = await client.query<Row>(
    `SELECT p.state, p.code, p.managed_by_person_at IS NOT NULL AS managed, p.updated_at > now() - make_interval(days => $4::integer) AS recent,
            w.stage, w.halted_at IS NOT NULL AS halted, w.stack_parent_id IS NOT NULL AS stacked, rp.execution_mode IN (${RUNNER_MODES_SQL}) AS machine,
            (SELECT count(*)::int FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') AS pushes,
            last.runtime, last.head AS refused_head, b.id AS executor_run,
            EXISTS (SELECT 1 FROM spec_versions s WHERE s.account_id = w.account_id AND ${specOfItemSql('s', 'w')} AND s.created_at > b.created_at) AS spec_changed,
            EXISTS (SELECT 1 FROM repo_pairing g WHERE g.account_id = w.account_id AND g.repo_id = w.repo_id AND lower(g.code_repo) = lower(p.code_repo)) AS paired,
            (SELECT x.id FROM repos x WHERE x.account_id = w.account_id AND x.id <> w.repo_id AND lower(x.gh_owner || '/' || x.gh_name) = lower(p.code_repo) ORDER BY x.id LIMIT 1) AS public_repo_id,
            (SELECT e.payload->>'why' FROM run_events e WHERE e.account_id = w.account_id AND e.run_id = b.id AND e.kind = $5 ORDER BY e.seq DESC LIMIT 1) AS note
       FROM plane_pushes p
       JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id
       JOIN repos rp ON rp.account_id = w.account_id AND rp.id = w.repo_id
       LEFT JOIN LATERAL (SELECT id, created_at FROM agent_runs WHERE account_id = w.account_id AND work_item_id = w.id AND role = 'executor' AND status = 'succeeded' AND runtime = 'production' ORDER BY created_at DESC, id LIMIT 1) b ON true
       LEFT JOIN LATERAL (SELECT a.runtime, r.envelope->'publish'->>'private_head' AS head FROM plane_push_attempts a LEFT JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
                           WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push' ORDER BY a.attempt_no DESC, a.created_at DESC OFFSET 0 LIMIT 1) last ON true
      WHERE p.account_id = $1 AND p.work_item_id = $2 AND p.id = $3`,
    [accountId, workItemId, pushId, WAKE_WINDOW_DAYS, WAKE_NOTE_EVENT],
  );
  const r = rows[0];
  // Once a push nobody pressed found commits the platform did not make, the card says that rather than what else stands against the wake (unless the item is past pushing).
  const no = (why: WakeBlock): WakeCheck => ({ ok: false, why: r?.note === 'branch_changed' && !['not_refused', 'closed', 'stopped', 'taken_over'].includes(why) ? 'branch_changed' : why });
  if (!r || r.state !== 'refused' || r.code === null || !NEWER_MAIN_REFUSALS.includes(r.code)) return no('not_refused');
  if ((TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(r.stage)) return no('closed');
  if (r.halted) return no('stopped');
  if (r.managed) return no('taken_over');
  // One push is made by itself, after the first and only one: the last two of the three are never both used here.
  if (r.pushes >= PUBLISH_ATTEMPT_LIMIT - 1) return no('attempts');
  if (!r.recent) return no('too_old');
  if (r.stacked) return no('stacked');
  if (r.spec_changed) return no('spec_changed');
  if (r.machine) return no('machine');
  if (!r.paired || r.public_repo_id === null) return no('not_connected');
  if (r.runtime !== 'sandbox' || r.executor_run === null || r.refused_head === null) return no('not_refused');
  if (!(await (pipelineOn ? pipelineOn(accountId) : surfaceOnWith(client as PoolClient, accountId, 'pipeline')))) return no('pipeline_off');
  return { ok: true, executorRunId: r.executor_run, refusedHead: r.refused_head, publicRepoId: r.public_repo_id, note: r.note === 'branch_changed' || r.note === 'conflict' ? r.note : null };
}

export type UpdateWakeCheck =
  | { ok: true; executorRunId: string; refusedHead: string; refusedBase: string; refusedCode: string; publicRepoId: string; note: WakeNote | null }
  | { ok: false; why: WakeBlock; refusedCode?: string; refusedBase?: string; note?: WakeNote | null };

/**
 * `readWakeCheck`'s counterpart for a refused UPDATE of an open public pull request (refusedUpdate.ts): the same stops, with up to `UPDATE_WAKE_LIMIT` automatic
 * attempts per build instead of one.
 */
export async function readUpdateWakeCheck(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, pushId: string, pipelineOn?: (accountId: string) => Promise<boolean>): Promise<UpdateWakeCheck> {
  const { rows } = await client.query<{ code: string; head: string; base: string; executor_run: string; recent: boolean; wakes: number; managed: boolean; stage: string; halted: boolean; stacked: boolean; machine: boolean; paired: boolean; public_repo_id: string | null; note: string | null }>(
    `SELECT ru.code, ru.head, ru.base, ru.build_run AS executor_run, ru.finished_at > now() - make_interval(days => $4::integer) AS recent,
            (SELECT count(*)::int FROM run_events e WHERE e.account_id = p.account_id AND e.run_id = ru.build_run AND e.kind = $6) AS wakes,
            p.managed_by_person_at IS NOT NULL AS managed, w.stage, w.halted_at IS NOT NULL AS halted, w.stack_parent_id IS NOT NULL AS stacked, rp.execution_mode IN (${RUNNER_MODES_SQL}) AS machine,
            EXISTS (SELECT 1 FROM repo_pairing g WHERE g.account_id = w.account_id AND g.repo_id = w.repo_id AND lower(g.code_repo) = lower(p.code_repo)) AS paired,
            (SELECT x.id FROM repos x WHERE x.account_id = w.account_id AND x.id <> w.repo_id AND lower(x.gh_owner || '/' || x.gh_name) = lower(p.code_repo) ORDER BY x.id LIMIT 1) AS public_repo_id,
            (SELECT e.payload->>'why' FROM run_events e WHERE e.account_id = p.account_id AND e.run_id = ru.build_run AND e.kind = $5
                AND (e.payload->>'why' IS DISTINCT FROM 'nothing_new' OR e.created_at > ru.finished_at) ORDER BY e.seq DESC LIMIT 1) AS note
       FROM plane_pushes p
       JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id
       JOIN repos rp ON rp.account_id = w.account_id AND rp.id = w.repo_id
       CROSS JOIN ${REFUSED_UPDATE_SQL} ru
      WHERE p.account_id = $1 AND p.work_item_id = $2 AND p.id = $3`,
    [accountId, workItemId, pushId, WAKE_WINDOW_DAYS, WAKE_NOTE_EVENT, UPDATE_WAKE_EVENT],
  );
  const r = rows[0];
  const note: WakeNote | null = r?.note === 'conflict' || r?.note === 'nothing_new' ? r.note : null;
  const no = (why: WakeBlock): UpdateWakeCheck => ({ ok: false, why, ...(r ? { refusedCode: r.code, refusedBase: r.base, note } : {}) });
  if (!r) return no('not_refused');
  if ((TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(r.stage)) return no('closed');
  if (r.halted) return no('stopped');
  if (r.managed) return no('taken_over');
  if (r.wakes >= UPDATE_WAKE_LIMIT) return no('attempts');
  if (r.note === 'branch_changed') return no('branch_changed');
  if (!r.recent) return no('too_old');
  if (r.stacked) return no('stacked');
  if (r.machine) return no('machine');
  if (!r.paired || r.public_repo_id === null) return no('not_connected');
  if (!(await (pipelineOn ? pipelineOn(accountId) : surfaceOnWith(client as PoolClient, accountId, 'pipeline')))) return no('pipeline_off');
  return { ok: true, executorRunId: r.executor_run, refusedHead: r.head, refusedBase: r.base, refusedCode: r.code, publicRepoId: r.public_repo_id, note };
}

import type { PoolClient } from 'pg';
import { surfaceOnWith } from '@fx/features/src/surfaceGuard.js';
import { readItemApprover } from '../work-items/itemApprover.js';
import { specOfItemSql, TERMINAL_WORK_ITEM_STAGES } from '../work-items/stages.js';
import { PUBLISH_ATTEMPT_LIMIT } from './planePushRecord.js';
import { WAKE_NOTE_EVENT, WAKE_WINDOW_DAYS } from './publishWakeCheck.js';

/**
 * A first publish that GitHub not answering (or a publish step that died) left behind: the platform tries it again by itself, with growing gaps. No model run, and
 * always the same push record and branch, so never a second branch or pull request. What a person has to act on is not here: `app_not_installed`,
 * `token_scope_mismatch` and every refusal about the change itself.
 */
export const TRANSIENT_PUBLISH_CODES: readonly string[] = ['public_unavailable', 'hook_crashed', 'stack_base_unavailable'];

/** On the build's executor run, written before each automatic try: `{ push }`. */
export const TRANSIENT_RETRY_EVENT = 'plane.transient_retry';

/** The wait before each try, counted from the try before it (the first from the refusal): about a day in all. The sweep's own period adds to each. */
export const TRANSIENT_RETRY_GAPS_SECONDS: readonly number[] = [600, 1800, 3600, 10_800, 21_600, 43_200];

/** How many automatic tries this push has had. */
export async function readTransientTries(c: PoolClient, accountId: string, workItemId: string, pushId: string): Promise<number> {
  const { rows } = await c.query<{ tries: number }>(
    `SELECT count(*)::int AS tries FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
      WHERE e.account_id = $1 AND r.work_item_id = $2 AND e.kind = $3 AND e.payload->>'push' = $4::text`,
    [accountId, workItemId, TRANSIENT_RETRY_EVENT, pushId],
  );
  return rows[0]?.tries ?? 0;
}

/** A runner's push is the runner's to repeat: the platform never retries it. */
const NO_RUNNER_PUSH = `NOT EXISTS (SELECT 1 FROM plane_push_attempts x WHERE x.account_id = p.account_id AND x.plane_push_id = p.id AND x.runtime = 'runner')`;

export const PUBLISH_RETRYING_SENTENCE = ". The cloud tries again by itself, with longer gaps, for about a day. You don't have to press anything";
export const PUBLISH_GAVE_UP_SENTENCE = '. The cloud has stopped trying by itself. Press Try the push again';
export const OPEN_GAVE_UP_SENTENCE = '. The cloud has stopped trying by itself. Press Open the pull request again';
export const PUBLISH_NEEDS_APPROVAL_SENTENCE = '. A person has to approve this again before it is published';
export const PUBLISH_BRANCH_CHANGED_SENTENCE = '. Someone else changed the branch, so the cloud does not publish it by itself';
export const PUBLISH_CLOSED_PR_SENTENCE = '. A pull request for this change was closed, so the cloud does not open another by itself';

/** On the build's run: a try found something no later try can get past, `{ push, why }`. */
export const TRANSIENT_STOP_EVENT = 'plane.transient_stop';

/** The stages in which the build is still the change to publish. Any other (back to discussing, a fix round or rebuild owed, finished) is not. */
const PUBLISHABLE_STAGES: readonly string[] = ['pr_opened', 'review_passed'];

/**
 * Why nothing is published for this item unless a person acts. `item`: it is stopped, or no longer at a stage where this build is what gets published.
 * `approval`: a newer Spec than the one built, or nobody who approved it is still an owner or admin.
 */
export type PublishStop = 'item' | 'approval' | 'branch_changed' | 'closed_pr';

/**
 * The one answer the card, the stalled list, the list of due tries and both publish paths (again under their locks) all ask, so they cannot drift apart.
 * Null: nothing stands against publishing.
 */
export async function readPublishStop(c: PoolClient, accountId: string, workItemId: string): Promise<PublishStop | null> {
  const { rows } = await c.query<{ item: boolean; spec_changed: boolean; branch_changed: boolean; closed_pr: boolean }>(
    `SELECT w.halted_at IS NOT NULL OR w.stage <> ALL($3::text[]) AS item,
            EXISTS (SELECT 1 FROM spec_versions s WHERE s.account_id = w.account_id AND ${specOfItemSql('s', 'w')} AND s.created_at >
              (SELECT b.created_at FROM agent_runs b WHERE b.account_id = w.account_id AND b.work_item_id = w.id AND b.role = 'executor' AND b.status = 'succeeded' AND b.runtime = 'production'
                ORDER BY b.created_at DESC, b.id DESC LIMIT 1)) AS spec_changed,
            EXISTS (SELECT 1 FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
                     WHERE e.account_id = w.account_id AND r.work_item_id = w.id
                       AND ((e.kind = $4 AND e.payload->>'why' = 'branch_changed' AND e.created_at >= p.created_at) OR (e.kind = $5 AND e.payload->>'push' = p.id::text AND e.payload->>'why' = 'branch_changed'))) AS branch_changed,
            EXISTS (SELECT 1 FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
                     WHERE e.account_id = w.account_id AND r.work_item_id = w.id AND e.kind = $5 AND e.payload->>'push' = p.id::text AND e.payload->>'why' = 'closed_pr') AS closed_pr
       FROM work_items w
       CROSS JOIN LATERAL (SELECT q.id, q.created_at FROM plane_pushes q WHERE q.account_id = w.account_id AND q.work_item_id = w.id ORDER BY q.created_at DESC, q.id DESC LIMIT 1) p
      WHERE w.account_id = $1 AND w.id = $2`,
    [accountId, workItemId, PUBLISHABLE_STAGES, WAKE_NOTE_EVENT, TRANSIENT_STOP_EVENT],
  );
  const r = rows[0];
  if (r === undefined || r.item) return 'item';
  if (r.spec_changed || (await readItemApprover(c, accountId, workItemId)) === null) return 'approval';
  return r.branch_changed ? 'branch_changed' : r.closed_pr ? 'closed_pr' : null;
}

export interface PushOutlook { state: 'refused' | 'pushed_pr_not_opened'; goesOn: boolean; stop: Exclude<PublishStop, 'item'> | null; at: Date }

/**
 * For each of these items whose newest push is one this file is about: whether another automatic try can still come, and since when it has stood. Left out, so
 * that nothing is said of them: an item the stop check calls `item`, a stacked piece's unopened pull request (never tried), a refusal past the window that
 * was never tried, and everything while the pipeline is off (no try comes, and none has been given up).
 */
export async function readTransientOutlook(c: PoolClient, accountId: string, workItemIds: readonly string[]): Promise<Map<string, PushOutlook>> {
  const { rows } = await c.query<{ id: string; state: PushOutlook['state']; at: Date; goes_on: boolean }>(
    `SELECT w.id, p.state, COALESCE(t.last, p.updated_at) AS at,
            t.tries < cardinality($5::int[]) AND p.updated_at > now() - make_interval(days => $7::integer)
              AND (p.state <> 'refused' OR (SELECT count(*) FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') < $4) AS goes_on
       FROM work_items w
       CROSS JOIN LATERAL (SELECT q.* FROM plane_pushes q WHERE q.account_id = w.account_id AND q.work_item_id = w.id ORDER BY q.created_at DESC, q.id DESC LIMIT 1) p
       CROSS JOIN LATERAL (SELECT count(*)::int AS tries, max(e.created_at) AS last FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
                            WHERE e.account_id = p.account_id AND r.work_item_id = p.work_item_id AND e.kind = $2 AND e.payload->>'push' = p.id::text) t
      WHERE w.account_id = $1 AND w.id = ANY($6::uuid[]) AND p.pr_number IS NULL AND p.managed_by_person_at IS NULL
        AND (p.state = 'pushed_pr_not_opened' AND w.stack_parent_id IS NULL OR (p.state = 'refused' AND p.code = ANY($3::text[]))) AND ${NO_RUNNER_PUSH}
        AND (t.tries > 0 OR p.updated_at > now() - make_interval(days => $7::integer))`,
    [accountId, TRANSIENT_RETRY_EVENT, TRANSIENT_PUBLISH_CODES, PUBLISH_ATTEMPT_LIMIT - 1, TRANSIENT_RETRY_GAPS_SECONDS, workItemIds, WAKE_WINDOW_DAYS],
  );
  const out = new Map<string, PushOutlook>();
  if (rows.length === 0 || !(await surfaceOnWith(c, accountId, 'pipeline'))) return out;
  for (const r of rows) {
    const stop = await readPublishStop(c, accountId, r.id);
    if (stop === 'item') continue;
    out.set(r.id, { state: r.state, at: r.at, goesOn: r.goes_on && stop === null, stop });
  }
  return out;
}

/** The card's last words on such a push: '' for any other. */
export async function readTransientSentence(c: PoolClient, accountId: string, workItemId: string): Promise<string> {
  const push = (await readTransientOutlook(c, accountId, [workItemId])).get(workItemId);
  if (push === undefined) return '';
  if (push.stop === 'approval') return PUBLISH_NEEDS_APPROVAL_SENTENCE;
  if (push.stop === 'branch_changed') return PUBLISH_BRANCH_CHANGED_SENTENCE;
  if (push.stop === 'closed_pr') return PUBLISH_CLOSED_PR_SENTENCE;
  return push.goesOn ? PUBLISH_RETRYING_SENTENCE : push.state === 'refused' ? PUBLISH_GAVE_UP_SENTENCE : OPEN_GAVE_UP_SENTENCE;
}

// A push attempt is never made the last one by this: that one stays a person's. A stacked piece's pull request is left to a person to open.
const DUE_SQL = `
  SELECT w.id, w.repo_id FROM plane_pushes p
    JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS tries, max(e.created_at) AS last FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
       WHERE e.account_id = p.account_id AND r.work_item_id = p.work_item_id AND e.kind = $2 AND e.payload->>'push' = p.id::text
    ) t
   WHERE p.account_id = $1 AND p.managed_by_person_at IS NULL AND p.pr_number IS NULL
     AND p.updated_at > now() - make_interval(days => $10::integer) AND ${NO_RUNNER_PUSH}
     AND w.halted_at IS NULL AND w.stage <> ALL($3::text[])
     AND ((p.state = 'pushed_pr_not_opened' AND w.stack_parent_id IS NULL)
          OR (p.state = 'refused' AND p.code = ANY($4::text[])
              AND (SELECT count(*) FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') < $5))
     AND t.tries < cardinality($6::int[])
     AND COALESCE(t.last, p.updated_at) <= now() - make_interval(secs => ($6::int[])[t.tries + 1])
     AND ($7::uuid IS NULL OR w.repo_id = $7) AND ($8::uuid IS NULL OR w.id = $8)
   ORDER BY p.updated_at, w.id LIMIT $9`;

/** The items whose next automatic try is due, of one account (and of one repository, or one item). Read under that account's tenant. */
export async function readTransientDue(c: PoolClient, accountId: string, only: { repoId?: string; workItemId?: string } = {}, limit = 50): Promise<Array<{ id: string; repo_id: string }>> {
  const { rows } = await c.query<{ id: string; repo_id: string }>(DUE_SQL, [
    accountId, TRANSIENT_RETRY_EVENT, TERMINAL_WORK_ITEM_STAGES, TRANSIENT_PUBLISH_CODES, PUBLISH_ATTEMPT_LIMIT - 1, TRANSIENT_RETRY_GAPS_SECONDS,
    only.repoId ?? null, only.workItemId ?? null, limit, WAKE_WINDOW_DAYS,
  ]);
  const due: Array<{ id: string; repo_id: string }> = [];
  for (const row of rows) if ((await readPublishStop(c, accountId, row.id)) === null) due.push(row);
  return due;
}

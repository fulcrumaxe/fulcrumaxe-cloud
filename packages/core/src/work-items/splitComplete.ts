import type { PoolClient } from 'pg';
import { notJobFailedSql } from './jobFailed.js';
import { recordStage } from './recordStage.js';
import { STACKED_MERGED_OFF_MAIN } from './stackedMerge.js';
import { WorkItemHaltedError } from './stages.js';
import { cleanWorkItemTitle } from './title.js';

/**
 * A split item (one Spec, several planned pull requests) closes itself once it is done. It is never built itself and its parts' pull requests only refer to its issue, so
 * nothing else would ever move it on. Done means, all of it read from the rows as they are now:
 *   - it is at `spec_ready`, not stopped, and its newest approval is of its newest Spec;
 *   - every planned part of that Spec has an item, and that item's pull request was merged INTO THE DEFAULT BRANCH. The merge's own transition row says so
 *     (`merged_into_default`); a merge recorded without the fact is not guessed at, and a person decides;
 *   - no follow-up of the family is open: no follow-up item that is not finished, and no follow-up still to be made into one;
 *   - the family is at rest: no run going, no start asked for, and nothing has happened for `SPLIT_SETTLE_MS`. Follow-ups are recorded just after a run ends and no row says
 *     that the recording finished, so the quiet time is what stands for it;
 *   - if a person reopened it, a part has merged since.
 * The reason shown in History is derived from the transition's `split_complete:` source ref (activity.ts); nothing else is stored.
 *
 * A family that has stopped moving with a part that does not count is HELD: nothing closes it, and the stalled list says which part and why (stalled.ts).
 *
 * Afterwards: only `spec_ready` items are closed here, so one a person reopens is left alone. A follow-up recorded later than all this cannot become an item while the
 * parent is closed; reopening the parent allows it again.
 */
export const SPLIT_SETTLE_MS = 15 * 60_000;
export const SPLIT_COMPLETE_REF_PREFIX = 'split_complete:';
export const SPLIT_COMPLETE_REASON = 'Every planned pull request was merged and no follow-up was left open.';
/** The same, for an item whose issue GitHub will not close. Its source ref starts with this. */
export const SPLIT_ISSUE_LEFT_REF_PREFIX = `${SPLIT_COMPLETE_REF_PREFIX}issue_left:`;
export const SPLIT_ISSUE_LEFT_REASON = `${SPLIT_COMPLETE_REASON} Its issue could not be closed on GitHub.`;

/** Why a part does not count: its pull request was closed, a person closed the item, it merged into another branch, or where it merged is not on record. */
export type SplitHoldKind = 'closed_unmerged' | 'closed' | 'off_main' | 'unknown';

export type SplitState =
  | { state: 'moving' }
  | { state: 'held'; kind: SplitHoldKind; part: string; since: Date }
  | {
      state: 'done';
      specVersionId: string;
      /** The item's own issue, to close with it: only an item that came from an issue, and never in a `runner_local` repository (no issue call is open there). */
      issue: { repo: { id: string; owner: string; name: string }; number: number } | null;
    };

const MOVING = { state: 'moving' } as const;

/** `off_main_stop`: the webhook or the stale read sent this stacked part to a person because it merged into another branch, so it has no move to `merged` at all. */
interface Part { id: string; title: string | null; planned_pr_key: string | null; follow_up: boolean; stage: string; merged_at: Date | null; into_default: boolean | null; off_main_stop: boolean }

/** Must run in a `withTenant` transaction. `lock` takes the item's row lock, so two passes cannot both close it. */
export async function readSplitState(client: PoolClient, accountId: string, parentId: string, now: number, lock = false): Promise<SplitState> {
  const parent = (await client.query<{ stage: string; halted: boolean; kind: string | null; gh_number: string | number | null; repo_id: string | null; planned_pr_key: string | null; opened: number | null }>(
    `SELECT stage, halted_at IS NOT NULL AS halted, kind, gh_number, repo_id, planned_pr_key, CASE WHEN opened_issue_state = 'open' THEN opened_issue_number END AS opened FROM work_items WHERE account_id = $1::uuid AND id = $2::uuid${lock ? ' FOR UPDATE' : ''}`, [accountId, parentId])).rows[0];
  if (parent === undefined || parent.stage !== 'spec_ready' || parent.halted || parent.planned_pr_key !== null) return MOVING;

  const spec = (await client.query<{ approved: string | null; newest: string | null; keys: string[] }>(
    `SELECT a.spec_version_id AS approved,
            (SELECT s.id FROM spec_versions s WHERE s.account_id = a.account_id AND s.work_item_id = a.work_item_id AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1) AS newest,
            COALESCE((SELECT array_agg(e ->> 'key') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.frontmatter -> 'planned_prs') = 'array' THEN v.frontmatter -> 'planned_prs' ELSE '[]'::jsonb END) e), ARRAY[]::text[]) AS keys
       FROM work_item_approvals a JOIN spec_versions v ON v.account_id = a.account_id AND v.id = a.spec_version_id
      WHERE a.account_id = $1::uuid AND a.work_item_id = $2::uuid ORDER BY a.created_at DESC, a.id DESC LIMIT 1`, [accountId, parentId])).rows[0];
  if (spec === undefined || spec.approved === null || spec.approved !== spec.newest || spec.keys.length === 0) return MOVING;

  const children = (await client.query<Part>(
    `SELECT c.id, c.title, c.planned_pr_key, c.follow_up_id IS NOT NULL AS follow_up, c.stage, m.at AS merged_at, m.into_default,
            -- Only the newest stop counts: a part rebuilt since, that stopped for another reason, is not the off-main case any more.
            c.stage IN ('needs_human', 'closed') AND (SELECT e.code FROM work_item_driver_events e WHERE e.account_id = c.account_id AND e.work_item_id = c.id AND e.kind IN ('escalated', 'stopped') AND ${notJobFailedSql('e.code')} ORDER BY e.seq DESC LIMIT 1) IS NOT DISTINCT FROM $3 AS off_main_stop
       FROM work_items c
       LEFT JOIN LATERAL (SELECT t.created_at AS at, t.merged_into_default AS into_default FROM work_item_transitions t
                           WHERE t.account_id = c.account_id AND t.work_item_id = c.id AND t.to_stage = 'merged' ORDER BY t.created_at DESC, t.id DESC LIMIT 1) m ON true
      WHERE c.account_id = $1::uuid AND c.parent_id = $2::uuid`, [accountId, parentId, STACKED_MERGED_OFF_MAIN])).rows;
  const finished = (c: Part): boolean => c.stage === 'merged' || c.stage === 'closed_unmerged' || c.stage === 'closed' || c.off_main_stop;
  if (children.some((c) => !finished(c))) return MOVING;
  const planned = children.filter((c) => !c.follow_up);
  if (!spec.keys.every((k) => planned.some((c) => c.planned_pr_key === k))) return MOVING;

  const family = [parentId, ...children.map((c) => c.id)];
  // A follow-up of a follow-up item is never made by itself, so one of those does not hold the parent.
  const open = await client.query(
    `SELECT 1 FROM work_item_follow_ups f JOIN work_items src ON src.account_id = f.account_id AND src.id = f.work_item_id
      WHERE f.account_id = $1::uuid AND f.work_item_id = ANY ($2::uuid[]) AND f.disposition = 'child' AND f.child_id IS NULL AND src.follow_up_id IS NULL LIMIT 1`, [accountId, family]);
  if (open.rows.length > 0) return MOVING;

  const busy = (await client.query<{ live: boolean; last: Date | null; reopened: Date | null }>(
    `SELECT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = $1::uuid AND r.work_item_id = ANY ($2::uuid[])
                      AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))
            OR EXISTS (SELECT 1 FROM run_action_requests q WHERE q.account_id = $1::uuid AND q.target_id = ANY ($2::uuid[]) AND q.state IN ('accepted', 'claimed')) AS live,
            GREATEST((SELECT max(r.updated_at) FROM agent_runs r WHERE r.account_id = $1::uuid AND r.work_item_id = ANY ($2::uuid[])),
                     (SELECT max(t.created_at) FROM work_item_transitions t WHERE t.account_id = $1::uuid AND t.work_item_id = ANY ($2::uuid[])),
                     (SELECT max(f.created_at) FROM work_item_follow_ups f WHERE f.account_id = $1::uuid AND f.work_item_id = ANY ($2::uuid[]))) AS last,
            (SELECT max(t.created_at) FROM work_item_transitions t WHERE t.account_id = $1::uuid AND t.work_item_id = $3::uuid AND t.from_stage = 'closed') AS reopened`,
    [accountId, family, parentId])).rows[0]!;
  if (busy.live) return MOVING;

  // A part counts when its merge reached the default branch, whether or not a person closed its item afterwards.
  const counts = (c: Part): boolean => c.stage !== 'closed_unmerged' && c.into_default === true;
  for (const key of spec.keys) {
    const items = planned.filter((c) => c.planned_pr_key === key);
    if (items.some(counts)) continue;
    const c = items[0]!;
    const kind: SplitHoldKind = c.off_main_stop && c.merged_at === null ? 'off_main' : c.stage === 'closed_unmerged' ? 'closed_unmerged' :c.stage === 'closed' && c.merged_at === null ? 'closed' : c.into_default === false ? 'off_main' : 'unknown';
    return { state: 'held', kind, part: cleanWorkItemTitle(c.title) ?? key, since: busy.last ?? new Date(now) };
  }

  if (now - (busy.last?.getTime() ?? 0) < SPLIT_SETTLE_MS) return MOVING;
  const reopened = busy.reopened;
  if (reopened !== null && !planned.some((c) => c.merged_at !== null && c.merged_at > reopened)) return MOVING;

  let issue: Extract<SplitState, { state: 'done' }>['issue'] = null;
  // Its own issue, or the one the platform opened for it (migration 1276).
  const number = parent.kind === 'issue' && parent.gh_number !== null ? Number(parent.gh_number) : parent.opened;
  if (number !== null && parent.repo_id !== null) {
    const repo = (await client.query<{ id: string; owner: string | null; name: string | null }>(
      "SELECT id, gh_owner AS owner, gh_name AS name FROM repos WHERE account_id = $1::uuid AND id = $2::uuid AND execution_mode <> 'runner_local'", [accountId, parent.repo_id])).rows[0];
    if (repo?.owner && repo.name) issue = { repo: { id: repo.id, owner: repo.owner, name: repo.name }, number };
  }
  return { state: 'done', specVersionId: spec.approved, issue };
}

/** Closes a done split item. Call in the same transaction as the `readSplitState` that said it is done. False: the item was stopped, so it is left as it is. */
export async function closeSplitParent(client: PoolClient, parentId: string, specVersionId: string, issueLeft = false): Promise<boolean> {
  // The time written is the real one, not the pass's: a stage move may not be dated ahead of the database's clock.
  const at = new Date();
  try {
    await recordStage(client, { workItemId: parentId, toStage: 'closed', at, source: 'control_plane', sourceRef: `${issueLeft ? SPLIT_ISSUE_LEFT_REF_PREFIX : SPLIT_COMPLETE_REF_PREFIX}${specVersionId}:${at.getTime()}` });
  } catch (err) {
    if (err instanceof WorkItemHaltedError) return false;
    throw err;
  }
  return true;
}

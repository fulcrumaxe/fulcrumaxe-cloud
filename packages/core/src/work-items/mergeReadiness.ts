import { protectedFileNote } from './driverEvents.js';
import type { PoolClient } from 'pg';
import { DEQUEUE_SUCCESS_CODES, DEQUEUE_UNSPECIFIED, PLATFORM_HOLD_CODE, answersPlatformHoldSql, unconfirmedTakeBackSql } from './driverEvents.js';
import { ACTOR_YOU } from './queueIntent.js';

/**
 * Which merge-gate reasons leave an item "ready to merge", that is, only a person's press on Merge is missing. The gate files every stop where a person decides
 * under one outcome (`ready_human_merges`) and attaches the reasons; the outcome alone does not say that a pull request exists, is open, is green or is
 * reviewed. An item is ready when its newest gate answer holds no reasons, or only reasons in this set. Any other reason, including a code this list has never
 * heard of, means something still blocks the merge (fail closed).
 *
 * The Pipeline app keeps a copy of this list in plain script (apps/workspace/apps/pipeline/pipeline-insight.js); a test pins the two equal.
 */
export const PERSON_MERGES_REASONS: readonly string[] = Object.freeze([
  // The repository's setting: the cloud does not merge, a person does.
  'auto_merge_not_allowed',
  // The repository's visibility alone holds the merge: a repository that is not clearly private never merges by itself.
  'public_repo_clamp',
  // The tester's list still shows gaps and no fix round is made for them: only the automatic merge is held.
  'behaviour_unshown',
  // Something left to another planned part has not been looked at since that part merged or closed, or two parts leave it to each other: only the automatic merge is held.
  'left_out_unproven',
  // A review did not record its dependency install: only the automatic merge is held.
  'install_unrecorded',
  // The base branch requires no check of the repository's own, so only a person knows what green means there.
  'no_required_checks',
  'human_merge_only',
  // Reviews passed on the person's machine, or the repository runs on it and the cloud does not merge there.
  'local_review_not_enabled',
  'local_reviews_passed_advisory',
  'runner_merge_unavailable',
  'runner_merge_timeout',
  'runner_merge_failed',
  'runner_report_mismatch',
  // A person took over the public branch: the merge is theirs.
  'public_branch_person_managed',
  // No automatic review runs (the caps), a person reviews and merges.
  'review_round_cap',
  'review_compute_cap',
  // A paired change whose Spec also asks for private-only files: the person does those, and merges (privateNeeds.ts).
  'private_paths_left',
  // Protected files under a Spec version no person approved: only the automatic merge is held.
  'protected_spec_unapproved',
  // The same hold where the file list was not read in full, so that no protected file could be ruled out.
  'spec_unapproved_files_unread',
]);

/** Pure: whether a gate answer's reasons leave only the person's press on Merge. No reasons counts as ready. */
export function onlyPersonMerges(reasons: readonly string[]): boolean {
  return reasons.every((r) => PERSON_MERGES_REASONS.includes(r));
}

/** The reasons that still block the merge, in the order the gate recorded them. The note naming a protected file is not one. */
export function blockingReasons(reasons: readonly string[]): string[] {
  return reasons.filter((r) => !PERSON_MERGES_REASONS.includes(r) && protectedFileNote(r) === null);
}

// ---- D#694 B6-3: "Queued to merge", derived (never stored) ----------------------------------------------------------------------------------------------

/** The label and subtitle every reader shows for an item waiting in GitHub's merge queue. Fixed text; a test pins both. */
export const QUEUED_TO_MERGE_LABEL = 'Queued to merge';
export const QUEUED_TO_MERGE_SUBTITLE = "Waiting for GitHub's merge queue to build and merge it";

/** GitHub's own success reasons for a dequeue (the entry left because it merged): they end nothing and never count as a removal. */
const SUCCESS_CODES_SQL = `ARRAY[${DEQUEUE_SUCCESS_CODES.map((c) => `'${c}'`).join(', ')}]::text[]`;

/**
 * SQL for one item's queue state, judged by the newest `merge_enqueued` fact of ITS pull request (`pr`: a SQL expression for the number; left out, the pull request of the
 * item's newest merge-gate answer, so a body-linked pull request's facts never speak for the item). The enqueue stands until a later fact of the same pull request ends it:
 * `merged_via_queue`, a removal of the same head that is not GitHub's success reason, or a push of another head. The scalar answers the enqueued head, or NULL when the item
 * is not queued. `account` and `item` are SQL expressions for the account id and the work item id (a column or a `$n`).
 */
export function queuedHeadSql(account: string, item: string, pr?: string): string {
  const itemPr = pr ?? `(SELECT g.pr_number FROM work_item_driver_events g WHERE g.account_id = ${account} AND g.work_item_id = ${item} AND g.kind = 'merge_gate' AND g.pr_number IS NOT NULL ORDER BY g.seq DESC LIMIT 1)`;
  return `(SELECT l.head_sha FROM (SELECT q.seq, q.head_sha, q.pr_number FROM work_item_driver_events q
             WHERE q.account_id = ${account} AND q.work_item_id = ${item} AND q.kind = 'merge_enqueued' AND q.pr_number = ${itemPr}
             ORDER BY q.seq DESC LIMIT 1) l
           WHERE NOT EXISTS (SELECT 1 FROM work_item_driver_events f
                              WHERE f.account_id = ${account} AND f.work_item_id = ${item} AND f.seq > l.seq AND f.pr_number = l.pr_number
                                AND (f.kind = 'merged_via_queue'
                                     OR (f.kind = 'merge_dequeued' AND f.head_sha = l.head_sha AND NOT (COALESCE(f.code, '') = ANY(${SUCCESS_CODES_SQL})))
                                     OR (f.kind = 'pr_head_pushed' AND f.head_sha IS DISTINCT FROM l.head_sha))))`;
}

/** SQL boolean: the item is waiting in GitHub's merge queue (see `queuedHeadSql`). */
export const isQueuedSql = (account: string, item: string, pr?: string): string => `(${queuedHeadSql(account, item, pr)} IS NOT NULL)`;

/** Whether one removal fact is one the product retries after: GitHub's own (not a person's), and the first for its head. */
export function removalRetryAllowed(removals: ReadonlyArray<{ reasons: readonly string[] }>): boolean {
  const last = removals[removals.length - 1];
  return removals.length === 1 && last !== undefined && !removedByPerson(last.reasons);
}

/** D#694 B6-5: a removal a person made (on GitHub: `actor_user`; with the Remove button: `actor_you`), or may have made (`actor_unknown`). None is ever retried by the product. */
export const removedByPerson = (reasons: readonly string[]): boolean => reasons.includes('actor_user') || reasons.includes('actor_unknown') || reasons.includes(ACTOR_YOU);

/**
 * The item's queued-to-merge state for a reader: the enqueued head and pull request number, or null when it is not queued. The label never shows without both
 * (a fact with no number or head reads as not queued), so no screen can say "Queued to merge" about nothing.
 */
export async function readQueuedToMerge(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, prNumber?: number): Promise<{ headSha: string; prNumber: number } | null> {
  const { rows } = await client.query<{ head_sha: string | null; pr_number: number | null }>(
    `SELECT l.head_sha, l.pr_number FROM (SELECT head_sha, pr_number FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' ${prNumber === undefined ? '' : 'AND pr_number = $3'} ORDER BY seq DESC LIMIT 1) l
      WHERE ${queuedHeadSql('$1', '$2', prNumber === undefined ? undefined : '$3')} IS NOT NULL`,
    prNumber === undefined ? [accountId, workItemId] : [accountId, workItemId, prNumber],
  );
  const r = rows[0];
  return r && r.head_sha !== null && r.pr_number !== null ? { headSha: r.head_sha, prNumber: r.pr_number } : null;
}

// ---- D#694 B6-5: the item's merge-queue state, derived (never stored) -----------------------------------------------------------------------------------

/** The `escalated` code B6-4's reconcile writes when the host stayed silent for the bound (pipeline's NO_ANSWER_REASON; a test holds the two equal). */
export const NO_ANSWER_CODE = 'merge_queue_no_answer';

export interface MergeQueueState {
  /** `queued`: waiting in the host's queue. `removed`: the queue took it out unmerged. `not_in_queue`: it was enqueued, then the head moved on (a new commit, waiting for review). `no_answer`: the host said nothing for the bound (B6-4 stopped it) and no removal is on record. */
  state: 'queued' | 'removed' | 'not_in_queue' | 'no_answer';
  position?: number;
  removed_by?: 'you' | 'person' | 'unknown' | 'github';
  /** The host's removal reason as a plain code (never text), only when the host removed it and gave one. */
  reason?: string;
  /** When the enqueue (queued) or the removal or push (the others) was recorded. */
  at: string;
}

/**
 * The state the Pipeline board, the merge-ready list, Inbox and the stalled list agree on, from the item's own pull request's facts only: the newest enqueue, and the first fact after it that
 * ends it. Null when the item was never enqueued (or the queue merged it): there is nothing to say. `position` is left out: the enqueue fact does not keep it.
 */
export async function readMergeQueueState(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<MergeQueueState | null> {
  const { rows } = await client.query<{ seq: string; head_sha: string | null; pr_number: number | null; created_at: Date }>(
    `SELECT q.seq, q.head_sha, q.pr_number, q.created_at FROM work_item_driver_events q
      WHERE q.account_id = $1 AND q.work_item_id = $2 AND q.kind = 'merge_enqueued'
        AND q.pr_number = (SELECT g.pr_number FROM work_item_driver_events g WHERE g.account_id = $1 AND g.work_item_id = $2 AND g.kind = 'merge_gate' AND g.pr_number IS NOT NULL ORDER BY g.seq DESC LIMIT 1)
      ORDER BY q.seq DESC LIMIT 1`,
    [accountId, workItemId],
  );
  const enq = rows[0];
  if (!enq || enq.head_sha === null || enq.pr_number === null) return null;
  const after = await client.query<{ kind: string; code: string | null; reasons: string[]; head_sha: string | null; created_at: Date; ours: boolean; unconfirmed: boolean }>(
    `SELECT f.kind, f.code, f.reasons, f.head_sha, f.created_at, (f.kind = 'merge_dequeued' AND ${answersPlatformHoldSql('f')}) AS ours,
            (f.kind = 'merge_dequeued' AND ${unconfirmedTakeBackSql('f')}) AS unconfirmed FROM work_item_driver_events f
      WHERE f.account_id = $1 AND f.work_item_id = $2 AND f.seq > $3 AND f.pr_number = $4 AND f.kind IN ('merged_via_queue', 'merge_dequeued', 'pr_head_pushed', 'escalated') ORDER BY f.seq`,
    [accountId, workItemId, enq.seq, enq.pr_number],
  );
  let takenBack = false;
  for (const f of after.rows) {
    if (f.kind === 'merged_via_queue') return null;
    // Taken back for a hold: not waiting in the queue, and not a removal by anyone there. The hold's own sentence says what happened. A later removal still counts.
    if (f.kind === 'merge_dequeued' && f.head_sha === enq.head_sha && (f.code === PLATFORM_HOLD_CODE || f.ours)) {
      takenBack = true;
      continue;
    }
    if (f.kind === 'merge_dequeued' && f.head_sha === enq.head_sha && !DEQUEUE_SUCCESS_CODES.includes(f.code ?? '')) {
      const removed_by = f.reasons.includes(ACTOR_YOU) ? 'you' : f.reasons.includes('actor_user') ? 'person' : f.reasons.includes('actor_unknown') || f.unconfirmed ? 'unknown' : 'github';
      const reason = removed_by === 'github' && f.code !== null && f.code !== DEQUEUE_UNSPECIFIED ? { reason: f.code } : {};
      return { state: 'removed', removed_by, ...reason, at: f.created_at.toISOString() };
    }
    if (takenBack) continue;
    if (f.kind === 'escalated' && f.code === NO_ANSWER_CODE && f.head_sha === enq.head_sha) return { state: 'no_answer', at: f.created_at.toISOString() };
    if (f.kind === 'pr_head_pushed' && f.head_sha !== enq.head_sha) return { state: 'not_in_queue', at: f.created_at.toISOString() };
  }
  return takenBack ? null : { state: 'queued', at: enq.created_at.toISOString() };
}

// ---- D#519 MQ4-d: what the card says about a merge-conflict fix round, derived on this read (never stored) -----------------------------------------------

export interface ConflictRoundView {
  running: true;
  /**
   * `renumber` for a round that renumbers the pull request's new numbered files; `conflict` for a merge-conflict fix round. D#483 S5-j2e-RUNNER: `overlap` is the round of a runner's plane-merge order held
   * for an overlap while the agent merges the base branch in; `overlap_review` is the same round once that merge is judged and its delta review runs.
   */
  kind: 'conflict' | 'renumber' | 'overlap' | 'overlap_review';
  attempt: number;
  of: number;
  base_ref: string | null;
}

export interface ConflictStopView {
  /** `attempts_spent`: fix rounds were tried. `foreign_commits`: the conflict files hold commits the platform did not write. `direct`: no fix round ran. */
  kind: 'attempts_spent' | 'foreign_commits' | 'direct';
  attempts: number;
  files: string[];
  base_ref: string | null;
}

/** D#483 S5-j2e-RUNNER: an open round with no queue entry whose item's latest plane-merge order was blocked for an overlap. Derived on this read; null for any other item. */
async function readOverlapRound(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, of: number): Promise<{ conflict_round: ConflictRoundView } | null> {
  const r = (await client.query<{ round: number; base_ref: string | null; to_sha: string | null }>(`SELECT round, base_ref, to_sha FROM merge_conflict_rounds WHERE account_id = $1 AND work_item_id = $2 AND entry_id IS NULL AND outcome IS NULL ORDER BY round DESC LIMIT 1`, [accountId, workItemId])).rows[0];
  if (!r) return null;
  const o = (await client.query<{ state: string; outcome_code: string | null }>(`SELECT state, outcome_code FROM plane_merge_orders WHERE account_id = $1 AND work_item_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`, [accountId, workItemId])).rows[0];
  if (o?.state !== 'blocked' || o.outcome_code !== 'overlap_unreviewed') return null;
  return { conflict_round: { running: true, kind: r.to_sha === null ? 'overlap' : 'overlap_review', attempt: r.round, of, base_ref: r.base_ref } };
}

/**
 * The item's one product-queue entry, read for the card. A running round is an entry in `awaiting_work`/`conflict` with a round row (`attempt` is that row's
 * `round`); the answer is gone on the next read after the entry leaves that state. A `merge_conflict` stop is told apart from the newest `stopped` fact for the
 * same pull request and round count: its sub-code, its attempt count and the detail row of migration 0957. Null when there is nothing to say. `of` is the
 * bound, passed by the caller (the pipeline owns it).
 */
export async function readConflictState(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, of: number): Promise<{ conflict_round: ConflictRoundView } | { conflict_stop: ConflictStopView } | null> {
  const { rows } = await client.query<{ id: string; state: string; work_kind: string | null; reason: string | null; pr_number: number; conflict_rounds: number; updated_at: Date }>(
    `SELECT id, state, work_kind, reason, pr_number, conflict_rounds, updated_at FROM merge_queue_entries WHERE account_id = $1 AND work_item_id = $2`,
    [accountId, workItemId],
  );
  const e = rows[0];
  if (!e) return readOverlapRound(client, accountId, workItemId, of);
  if (e.state === 'awaiting_work' && (e.work_kind === 'conflict' || e.work_kind === 'renumber')) {
    const r = (await client.query<{ round: number; base_ref: string | null }>(`SELECT round, base_ref FROM merge_conflict_rounds WHERE account_id = $1 AND entry_id = $2 ORDER BY round DESC LIMIT 1`, [accountId, e.id])).rows[0];
    return r ? { conflict_round: { running: true, kind: e.work_kind === 'renumber' ? 'renumber' : 'conflict', attempt: r.round, of, base_ref: r.base_ref } } : null;
  }
  if (e.state !== 'stopped' || e.reason !== 'merge_conflict') return null;
  const ev = (
    await client.query<{ reasons: string[]; conflict_files: string[] | null; base_ref: string | null }>(
      `SELECT v.reasons, d.conflict_files, d.base_ref FROM work_item_driver_events v LEFT JOIN work_item_driver_event_details d ON d.driver_event_id = v.id AND d.account_id = v.account_id
        WHERE v.account_id = $1 AND v.work_item_id = $2 AND v.kind = 'stopped' AND v.code = 'merge_conflict' AND v.pr_number = $3 AND v.round = $4 AND v.created_at BETWEEN $5::timestamptz - interval '60 seconds' AND $5::timestamptz + interval '60 seconds'
        ORDER BY v.seq DESC LIMIT 1`,
      [accountId, workItemId, e.pr_number, e.conflict_rounds, e.updated_at],
    )
  ).rows[0];
  const attempts = e.conflict_rounds;
  if (ev?.reasons[0] === 'foreign_commits') return { conflict_stop: { kind: 'foreign_commits', attempts, files: ev.conflict_files ?? [], base_ref: ev.base_ref } };
  if (attempts === 0) return { conflict_stop: { kind: 'direct', attempts, files: [], base_ref: ev?.base_ref ?? null } };
  const last = (await client.query<{ conflict_files: string[]; base_ref: string }>(`SELECT conflict_files, base_ref FROM merge_conflict_rounds WHERE account_id = $1 AND work_item_id = $2 ORDER BY round DESC LIMIT 1`, [accountId, workItemId])).rows[0];
  return { conflict_stop: { kind: 'attempts_spent', attempts, files: last?.conflict_files ?? [], base_ref: last?.base_ref ?? ev?.base_ref ?? null } };
}

// ---- D#519 MQ5-c1: where an item stands in the product merge queue, derived on each read (never stored) -------------------------------------------------

/** The stop codes whose card sentence is filled from structured fields (the queue's own `reason` on the entry). */
export const QUEUE_WAIT_STOP_CODES = ['branch_behind', 'branch_protection_refused', 'ordered_resource_out_of_order', 'merge_dependency_closed', 'history_rewritten'] as const;

export interface QueueWait {
  ahead?: number;
  branch?: string | null;
  resource?: string | null;
  key?: string | null;
  main_key?: string | null;
  parent_pr?: number | null;
}

const TOKEN_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BRANCH_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** The value of the first `<prefix>_<value>` code in a fact's reasons, or null when none parses by shape (a token that does not parse is left out). */
function reasonToken(reasons: readonly string[], prefix: string): string | null {
  for (const r of reasons) {
    if (!r.startsWith(`${prefix}_`)) continue;
    const v = r.slice(prefix.length + 1);
    if (TOKEN_SHAPE.test(v)) return v;
  }
  return null;
}

/**
 * The item's own queue entry for the card: `ahead` while it waits (`queued` / `awaiting_work`, counted by `countAhead` over the same account and repository), and the
 * per-code fields once it stopped with one of the codes above, from the newest `stopped` fact of the same pull request and round within 60 seconds of the entry's last change
 * (matched as `readConflictState` matches) and its detail row. `countAhead` is passed in because the pipeline package owns it. Null for no entry or any other state. Only counts
 * and the item's own tokens are returned: no other item's id, title, branch or pull request number.
 */
export async function readQueueWait(
  client: Pick<PoolClient, 'query'>,
  accountId: string,
  workItemId: string,
  countAhead: (client: Pick<PoolClient, 'query'>, accountId: string, entryId: string) => Promise<number>,
): Promise<QueueWait | null> {
  const { rows } = await client.query<{ id: string; state: string; reason: string | null; pr_number: number; conflict_rounds: number; updated_at: Date; parent_pr: number | null }>(
    `SELECT id, state, reason, pr_number, conflict_rounds, updated_at, depends_on_pr_number AS parent_pr FROM merge_queue_entries WHERE account_id = $1 AND work_item_id = $2`,
    [accountId, workItemId],
  );
  const e = rows[0];
  if (!e) return null;
  if (e.state === 'queued' || e.state === 'awaiting_work') return { ahead: await countAhead(client, accountId, e.id) };
  if (e.state !== 'stopped' || e.reason === null || !(QUEUE_WAIT_STOP_CODES as readonly string[]).includes(e.reason)) return null;
  const out: QueueWait = {};
  if (e.reason === 'merge_dependency_closed') {
    if (e.parent_pr !== null) out.parent_pr = e.parent_pr;
    return out;
  }
  const ev = (
    await client.query<{ reasons: string[]; base_ref: string | null }>(
      `SELECT v.reasons, d.base_ref FROM work_item_driver_events v LEFT JOIN work_item_driver_event_details d ON d.driver_event_id = v.id AND d.account_id = v.account_id
        WHERE v.account_id = $1 AND v.work_item_id = $2 AND v.kind = 'stopped' AND v.code = $3 AND v.pr_number = $4 AND v.round = $5 AND v.created_at BETWEEN $6::timestamptz - interval '60 seconds' AND $6::timestamptz + interval '60 seconds'
        ORDER BY v.seq DESC LIMIT 1`,
      [accountId, workItemId, e.reason, e.pr_number, e.conflict_rounds, e.updated_at],
    )
  ).rows[0];
  if (!ev) return out;
  const branch = reasonToken(ev.reasons, 'branch') ?? (ev.base_ref !== null && BRANCH_SHAPE.test(ev.base_ref) ? ev.base_ref : null);
  if (branch !== null) out.branch = branch;
  if (e.reason === 'ordered_resource_out_of_order') {
    const resource = reasonToken(ev.reasons, 'resource');
    const key = reasonToken(ev.reasons, 'key');
    const mainKey = reasonToken(ev.reasons, 'highest');
    if (resource !== null) out.resource = resource;
    if (key !== null) out.key = key;
    if (mainKey !== null) out.main_key = mainKey;
  }
  return out;
}

// ---- D#598 P3c: a stacked child's place in the product merge queue, derived (never stored) ---------------------------------------------------------------

export const STACKED_WAIT_STATES = ['waiting', 'moving', 'conflict', 'parent_closed', 'retarget_failed'] as const;
export interface StackedWait {
  state: (typeof STACKED_WAIT_STATES)[number];
  /** The parent's pull request number as the child's queue entry records it (`depends_on_pr_number`); never read from text a model wrote. */
  parent_pr: number | null;
}

/**
 * Where a stacked child stands, from its own queue entry and its parent's entry on each read. Null when the item is not a queued stacked child, or has nothing to say (the entry
 * merged, ended, or is not in a state this describes). `moving` covers the child from the moment its parent merged until its own merge: its base moves to the default branch first.
 */
export async function readStackedWait(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<StackedWait | null> {
  const r = await client.query<{ state: string; work_kind: string | null; reason: string | null; parent_pr: number | null; parent_state: string | null }>(
    `SELECT c.state, c.work_kind, c.reason, c.depends_on_pr_number AS parent_pr, p.state AS parent_state
       FROM merge_queue_entries c
       LEFT JOIN merge_queue_entries p ON p.account_id = c.account_id AND p.repo_id = c.repo_id AND p.pr_number = c.depends_on_pr_number
      WHERE c.account_id = $1 AND c.work_item_id = $2 AND c.depends_on_pr_number IS NOT NULL`,
    [accountId, workItemId],
  );
  const e = r.rows[0];
  if (!e) return null;
  const at = (state: StackedWait['state']): StackedWait => ({ state, parent_pr: e.parent_pr });
  if (e.state === 'stopped') return e.reason === 'merge_dependency_closed' ? at('parent_closed') : e.reason === 'retarget_failed' ? at('retarget_failed') : null;
  if (e.parent_state === 'closed' || e.parent_state === 'cancelled') return e.state === 'queued' || e.state === 'awaiting_work' ? at('parent_closed') : null;
  const merged = e.parent_state === 'merged';
  if (e.state === 'awaiting_work' && e.work_kind === 'conflict') return merged ? at('conflict') : null;
  if (e.state === 'queued' || e.state === 'in_flight') return merged ? at('moving') : e.state === 'queued' ? at('waiting') : null;
  return null;
}

// ---- A merge in the repository that may have left this item's pull request conflicting, derived (never stored) ------------------------------------------------------

/**
 * The waiting fact the worker's sibling-conflict wake records (`SIBLING_WAKE_CODE` and `afterPrReason` in packages/worker siblingConflictWake.ts; @fx/core cannot import that
 * package, and a test there holds these copies equal): code `sibling_merged`, with the merged pull request's number as one reason, `after_pr_<n>`.
 */
export const SIBLING_MERGED_WAIT_CODE = 'sibling_merged';
export const AFTER_PR_REASON_PREFIX = 'after_pr_';
const AFTER_PR_REASON = /^after_pr_([1-9][0-9]{0,8})$/;

/**
 * The merged pull request's number while the item's NEWEST waiting fact (`stage_waiting`, any stage) is the sibling wake's, else null. A later waiting fact of any other code
 * (a review parked for a limit, a slot wait) ends it, and a newer sibling wake for a different merge replaces the number. The caller offers it only at the pull-request
 * stages, where the wake can have been recorded. Only the integer in the fact's own `after_pr_<n>` reason is returned; a fact without a parseable one says nothing.
 */
export async function readSiblingConflict(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<{ after_pr: number } | null> {
  const { rows } = await client.query<{ code: string | null; reasons: string[] | null }>(
    `SELECT e.code, e.reasons FROM work_item_driver_events e
      WHERE e.account_id = $1 AND e.work_item_id = $2 AND e.kind = 'stage_waiting' ORDER BY e.seq DESC LIMIT 1`,
    [accountId, workItemId],
  );
  const fact = rows[0];
  if (!fact || fact.code !== SIBLING_MERGED_WAIT_CODE) return null;
  for (const reason of fact.reasons ?? []) {
    const m = AFTER_PR_REASON.exec(reason);
    if (m) return { after_pr: Number(m[1]) };
  }
  return null;
}

/**
 * Live bug 138: where the merge gate ended when it left the pull request for a person. The gate files every such stop as a `merge_gate` driver fact with code
 * `ready_human_merges` and its reasons; the card used to read them only from the run-action outcomes, which an advance never fills with the gate's answer, so the
 * card kept saying "Ready to merge ... auto-merge will do it" over a stop that only a person could end. This reads that stored fact: the item's NEWEST merge-gate fact,
 * only when it is a person's stop and no head push was recorded after it (a new head makes the answer stale, and the gate is asked again). Null otherwise.
 */
export async function readMergeGateStop(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<{ reasons: string[]; at: Date } | null> {
  const { rows } = await client.query<{ seq: string; code: string | null; reasons: string[] | null; created_at: Date }>(
    `SELECT seq::text, code, reasons, created_at FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1`,
    [accountId, workItemId],
  );
  const gate = rows[0];
  if (!gate || gate.code !== 'ready_human_merges') return null;
  const pushed = await client.query(`SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'pr_head_pushed' AND seq > $3::bigint LIMIT 1`, [accountId, workItemId, gate.seq]);
  if (pushed.rows.length > 0) return null;
  return { reasons: [...(gate.reasons ?? [])], at: gate.created_at };
}

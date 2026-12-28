import type { PoolClient } from 'pg';
import { emitDomainEvent } from '../domain-events/emit.js';
import { markWorkPending } from '../pendingWork.js';
import { ingestDeferredRoleProposals } from '../memory/deferredRole.js';
import {
  assertLegalStageTransition,
  StageInputError,
  WorkItemHaltedError,
  WorkItemNotFoundError,
  WORK_ITEM_STAGES_REQUIRING_REVIEWER,
  WORK_ITEM_TRANSITION_REVIEWERS,
  type WorkItemStage,
  type WorkItemTransitionReviewer,
} from './stages.js';

const REVIEWER_STAGES = new Set<string>(WORK_ITEM_STAGES_REQUIRING_REVIEWER);
const VALID_REVIEWERS = new Set<string>(WORK_ITEM_TRANSITION_REVIEWERS);
const VALID_SOURCES = new Set(['webhook', 'control_plane']);

/** The stages that hold a build slot (packages/pipeline buildSlots.ts BUILD_SLOT_STAGES; a test holds the two lists equal). */
export const SLOT_HOLDING_STAGES: ReadonlySet<string> = new Set(['in_progress', 'pr_opened', 'changes_requested', 'review_passed']);

const AT_WINDOW_MS = 5 * 60 * 1000;

export interface RecordStageInput {
  workItemId: string;
  toStage: WorkItemStage;
  at: Date;
  source: 'webhook' | 'control_plane';
  sourceRef: string;
  runId?: string | null;
  reviewer?: WorkItemTransitionReviewer | null;
  /**
   * Who is moving the item. `'automatic'` (the default, so a writer added later is covered) may not take a halted item
   * out of its halt; `'person'` is passed only by an explicit person action (Close, Reopen, Back to discussion, and a
   * Spec published by a signed-in person).
   */
  actor?: 'automatic' | 'person';
  /** `merged` only: whether the merge went into the repository's default branch. Kept on the transition; left out, it is not known, and nothing assumes it did. */
  intoDefault?: boolean;
}

export type RecordStageResult =
  | { recorded: true; transitionId: string }
  | { recorded: false; reason: 'duplicate' };

/**
 * D#45 S1 criterion 9. The single sanctioned writer of `work_item_transitions`
 * (criterion 10: a static test fails if `INSERT INTO work_item_transitions`
 * appears anywhere else under packages/** or apps/**, other than migration
 * files and test files) and of `work_items.stage`.
 *
 * `client` is expected to already be scoped to one tenant -- normally the
 * `PoolClient` `withTenant` hands its callback, so RLS confines every query
 * below to that tenant's own rows. This function never begins, commits or
 * rolls back a transaction itself (criterion 9g): it only issues statements
 * against the client it's given, so a caller can run it inside its own
 * `BEGIN ... ROLLBACK` or inside `withTenant`'s transaction.
 *
 * Order of checks (criterion 9's own scenarios pin this order):
 *   1. `reviewer` <-> `toStage` requiredness (StageInputError), pure, before any query.
 *   2. `SELECT ... FOR UPDATE` the work item row (also gives the DB's
 *      `now()` and serializes concurrent callers, criterion 9h). Zero rows
 *      -> WorkItemNotFoundError (an unknown id and a cross-tenant id both
 *      land here, since RLS already scopes the SELECT).
 *   3. `at` more than 5 minutes after the DB's `now()` -> StageInputError.
 *   4. Duplicate check on `(account_id, work_item_id, to_stage,
 *      source_ref)`, BEFORE legality and not derived from the item's
 *      current stage, so a duplicate is still recognised after the item has
 *      since moved on (criterion 9b) rather than throwing
 *      IllegalStageTransitionError for what is really a duplicate.
 *   5. DP-C6: a halted item refuses an automatic control-plane move out of the halt (WorkItemHaltedError).
 *   5b. `assertLegalStageTransition(fromStage, toStage)`.
 *   6. INSERT the transition row, then UPDATE `work_items.stage`.
 */
export async function recordStage(
  client: PoolClient,
  input: RecordStageInput,
): Promise<RecordStageResult> {
  const { workItemId, toStage, at, source, sourceRef, runId = null, reviewer = null, actor = 'automatic' } = input;

  const reviewerRequired = REVIEWER_STAGES.has(toStage);
  if (reviewerRequired && reviewer == null) {
    throw new StageInputError(`recordStage: reviewer is required for to_stage "${toStage}"`);
  }
  if (!reviewerRequired && reviewer != null) {
    throw new StageInputError(`recordStage: reviewer must be omitted for to_stage "${toStage}"`);
  }
  if (reviewer != null && !VALID_REVIEWERS.has(reviewer)) {
    throw new StageInputError(`recordStage: unknown reviewer "${reviewer}"`);
  }
  if (!VALID_SOURCES.has(source)) {
    throw new StageInputError(`recordStage: unknown source "${source}"`);
  }

  const { rows } = await client.query<{ stage: string; account_id: string; db_now: Date; halted: boolean }>(
    `SELECT stage, account_id, now() AS db_now, halted_at IS NOT NULL AS halted FROM work_items WHERE id = $1 FOR UPDATE`,
    [workItemId],
  );
  if (rows.length === 0) {
    throw new WorkItemNotFoundError(workItemId);
  }
  const { stage: fromStage, account_id: accountId, db_now: dbNow, halted } = rows[0]!;

  if (at.getTime() > dbNow.getTime() + AT_WINDOW_MS) {
    throw new StageInputError(
      `recordStage: "at" (${at.toISOString()}) is more than 5 minutes after the database's now() (${dbNow.toISOString()})`,
    );
  }

  const dup = await client.query(
    `SELECT id FROM work_item_transitions
       WHERE account_id = $1 AND work_item_id = $2 AND to_stage = $3 AND source_ref = $4`,
    [accountId, workItemId, toStage, sourceRef],
  );
  if (dup.rows.length > 0) {
    return { recorded: false, reason: 'duplicate' };
  }

  // A customer halt is left only by a person. A webhook is a fact about GitHub and is recorded; a move INTO needs_human
  // is the park itself (the halt, an escalation, a failed build). Checked after the duplicate test (a replay is still
  // a duplicate) and before legality.
  if (halted && source === 'control_plane' && actor === 'automatic' && toStage !== 'needs_human') {
    throw new WorkItemHaltedError(workItemId);
  }

  assertLegalStageTransition(fromStage, toStage);

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO work_item_transitions
       (account_id, work_item_id, from_stage, to_stage, reviewer, at, source, source_ref, run_id, merged_into_default)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [accountId, workItemId, fromStage, toStage, reviewer, at, source, sourceRef, runId, toStage === 'merged' ? (input.intoDefault ?? null) : null],
  );
  const transitionId = inserted.rows[0]!.id;

  await client.query(`UPDATE work_items SET stage = $1, updated_at = now() WHERE id = $2`, [
    toStage,
    workItemId,
  ]);

  // D#483 S5-k3b (C20, C23): closing an item is the one thing that ENDS its waiting capacity-queue entry (cancelled by a person), in the same transaction as the
  // move, so the places behind it move up on the next read. This covers every writer of `closed`: the /close route (operatorMoves), a withdrawn proposal and any
  // other recordStage caller. `client` is a tenant client (the lock above already needs the tenant's row), and the definer reads the account from the session.
  // An item that ends in another way (merged, closed_unmerged, retire_superseded_work_item) is not cancelled here: its entry is skipped by the claim instead.
  if (toStage === 'closed') {
    await client.query('SELECT capacity_end_cancelled($1)', [workItemId]);
  }

  // D#483 P3: every recorded move tells the live channel, in the same transaction as the move, so a board open in a
  // browser applies it without a reload. Ids and stage words only (resolved disagreement 8). The board never trusts the
  // stages in it: it reads the item again. The event is for the stream; it is not a webhook event type.
  await emitDomainEvent(client, {
    type: 'work_item.stage_changed',
    accountId,
    subjectId: workItemId,
    payload: { workItemId, fromStage, toStage },
  });

  // D#598 P1f-5d: an item that reaches a final stage may have branches to remove. This only wakes the cleanup cron (a hint: the stage is read again, and
  // the standard backstop looks now and then); nothing about the move is stamped.
  if (toStage === 'merged' || toStage === 'closed_unmerged' || toStage === 'closed') {
    // D#601 MEM-9: role lessons proposed by this item's runs wait for this move; they are taken in now, in this transaction (a failure here never fails the move).
    await ingestDeferredRoleProposals(client, workItemId);
    void markWorkPending('branch-cleanup');
    // The end-of-item sandbox reap pass (a 15-minute reconcile job) is what looks at this item's sandbox; the reconciler is otherwise on a slow cadence.
    void markWorkPending('reconcile');
  }

  // D#483 S5-b2c-2: a planned PR that merged may release a sibling that waits on it (`depends_on`). Wake the auto-start sweep (a hint; the sweep reads the rows).
  if (toStage === 'merged') {
    const child = await client.query('SELECT 1 FROM work_items WHERE id = $1 AND planned_pr_key IS NOT NULL', [workItemId]);
    // D#587 bug 163: kicked, not only marked: the sibling is released within seconds of the merge, not at the next 15-minute tick.
    if (child.rows.length > 0) void markWorkPending('proposal-verify-sweep', { kick: true });
    // D#749 V3a: a merge in a repository whose post-merge verification is on wakes the same tick: its verify pass opens the row. Only a hint (off by default; the pass reads the rows).
    const verifies = await client.query('SELECT 1 FROM verify_settings s JOIN work_items w ON w.account_id = s.account_id AND w.repo_id = s.repo_id WHERE w.id = $1 AND s.enabled', [workItemId]);
    if (verifies.rows.length > 0) void markWorkPending('proposal-verify-sweep', { kick: true });
  }

  // A move out of a stage that holds a build slot frees it. An item waiting for that slot whose workflow is gone has nothing left that asks again, so this wakes
  // the parked-stage sweep (a hint, as above: the sweep reads the rows). A replay is a duplicate and returned before this line, so it wakes nothing.
  if (SLOT_HOLDING_STAGES.has(fromStage) && !SLOT_HOLDING_STAGES.has(toStage)) {
    void markWorkPending('stage-resume-sweep', { kick: true });
  }

  return { recorded: true, transitionId };
}

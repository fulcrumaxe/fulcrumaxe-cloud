import type { PoolClient } from 'pg';

/**
 * Bug 132: Check the merge on a Review-passed item whose pull request conflicts with its base must either start the update (merge-conflict) round or refuse with a
 * closed code before anything is launched. It must never answer "started" with nothing started.
 *
 * The update round is not a review fix round: it has its own bound (`CONFLICT_ROUNDS_MAX`, counted in `merge_conflict_rounds`) and its own start decision
 * (packages/pipeline mergeQueue/conflict.ts). This file holds the facts the worker reads before it launches the review workflow, and the one decision on them.
 */

/** Update rounds per item, separate from review's fix-round bound. packages/pipeline `MAX_CONFLICT_ROUNDS` is this value. */
export const CONFLICT_ROUNDS_MAX = 2;

/** The closed code of the refusal, and of the stop the workflow records when it ends with no round started. */
export const CONFLICT_ROUND_UNAVAILABLE = 'conflict_round_unavailable';

/** The one sentence for the code, on the card (a test pins the Pipeline app's copy equal). Fixed text: nothing from GitHub or the item is put in. */
export const CONFLICT_ROUND_UNAVAILABLE_SENTENCE =
  "This pull request conflicts with its base branch and the cloud can't update it itself: its update rounds are used up, or the public copy is not one the cloud can update. Nothing was started. Update the branch on GitHub, or merge or close the pull request there.";

export interface ConflictRoundFacts {
  /** The newest merge-gate fact of the item, or null. */
  gate: { seq: number; code: string | null; reasons: readonly string[] } | null;
  /** A `pr_head_pushed` fact newer than that gate answer: the head changed since, so the gate is asked afresh. */
  headPushedAfterGate: boolean;
  /** Update rounds recorded for the item, and whether one is still open. */
  roundsUsed: number;
  openRound: boolean;
  /** The item has a merge-queue entry that is not over (the queue owns the conflict then). */
  queueEntryLive: boolean;
  /** The repository runs on the customer's runner: its round starts from the runner's own verdict, not from here. */
  runnerLocal: boolean;
  /** The repository is paired with a public one: `open` is whether an open public pull request is recorded, `managed` whether a person took it over, `state` its push state. */
  paired: { open: boolean; managed: boolean; state: string | null } | null;
}

/** Pure: true when the newest gate answer is a conflict and no update round can start for it. */
export function conflictRoundUnavailable(f: ConflictRoundFacts, max: number = CONFLICT_ROUNDS_MAX): boolean {
  if (f.gate === null || f.gate.code !== 'ready_human_merges' || !f.gate.reasons.includes('merge_conflict')) return false;
  if (f.headPushedAfterGate || f.openRound || f.queueEntryLive || f.runnerLocal) return false;
  if (f.roundsUsed >= max) return true;
  return f.paired !== null && (!f.paired.open || f.paired.managed || f.paired.state !== 'pr_opened');
}

/** Reads the facts above for one item (inside the caller's tenant transaction). */
export async function readConflictRoundFacts(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<ConflictRoundFacts> {
  const gate = (
    await client.query<{ seq: string; code: string | null; reasons: string[] }>(
      `SELECT seq::text, code, reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1`,
      [accountId, workItemId],
    )
  ).rows[0];
  const pushed =
    gate === undefined
      ? false
      : (await client.query(`SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'pr_head_pushed' AND seq > $3::bigint LIMIT 1`, [accountId, workItemId, gate.seq])).rows.length > 0;
  const rounds = (
    await client.query<{ used: number; open: boolean }>(
      `SELECT count(*)::int AS used, COALESCE(bool_or(outcome IS NULL), false) AS open FROM merge_conflict_rounds WHERE account_id = $1 AND work_item_id = $2`,
      [accountId, workItemId],
    )
  ).rows[0]!;
  const queue = (await client.query(`SELECT 1 FROM merge_queue_entries WHERE account_id = $1 AND work_item_id = $2 AND state NOT IN ('merged', 'closed', 'cancelled') LIMIT 1`, [accountId, workItemId])).rows.length > 0;
  const repo = (
    await client.query<{ execution_mode: string | null; paired: boolean }>(
      `SELECT r.execution_mode, EXISTS (SELECT 1 FROM repo_pairing rp WHERE rp.account_id = w.account_id AND rp.repo_id = w.repo_id) AS paired
         FROM work_items w LEFT JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id WHERE w.account_id = $1 AND w.id = $2`,
      [accountId, workItemId],
    )
  ).rows[0];
  let paired: ConflictRoundFacts['paired'] = null;
  if (repo?.paired) {
    // The same row `readPublicPullRequest` reads (packages/pipeline review/publicPullRequest.ts): the push record is of the item's own repository, the pairing must still exist and still
    // name the same code repository, and the code repository must read as owner/name. A different test here would let this pre-check and the round's start disagree.
    const push = (
      await client.query<{ state: string; managed: boolean }>(
        `SELECT p.state, (p.managed_by_person_at IS NOT NULL) AS managed
           FROM plane_pushes p
           JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id AND w.repo_id = p.repo_id
           JOIN repo_pairing rp ON rp.account_id = p.account_id AND rp.repo_id = p.repo_id AND lower(rp.code_repo) = lower(p.code_repo)
          WHERE p.account_id = $1 AND p.work_item_id = $2 AND p.pr_number IS NOT NULL AND p.state NOT IN ('pr_closed', 'pr_merged', 'scope_refused')
            AND p.code_repo ~ '^[^/]+/[^/]+$'
          ORDER BY p.created_at DESC, p.id DESC LIMIT 1`,
        [accountId, workItemId],
      )
    ).rows[0];
    paired = push === undefined ? { open: false, managed: false, state: null } : { open: true, managed: push.managed, state: push.state };
  }
  return {
    gate: gate === undefined ? null : { seq: Number(gate.seq), code: gate.code, reasons: gate.reasons },
    headPushedAfterGate: pushed,
    roundsUsed: rounds.used,
    openRound: rounds.open,
    queueEntryLive: queue,
    runnerLocal: repo?.execution_mode === 'runner_local',
    paired,
  };
}

import type { PoolClient } from 'pg';
import { readReviewHold, readStoppedReviewStage } from './reviewHold.js';
import { readSpecBuildDecision } from '../decisions/specBuildDial.js';
import { SPLIT_BUDGET_SHORT_CODE } from './driverEvents.js';
import { jobFailuresSpentSql, notJobFailedSql } from './jobFailed.js';
import { readsOwnSpecSql, specOfItemSql } from './stages.js';
import { automaticRestartHolds } from '../decisions/childLaunch.js';
import { readStartBlock } from './startBlock.js';

/**
 * The one place that decides whether a parked stage may be started again with no person: the worker's sweep (packages/worker stageResume.ts `planFor`) calls it to
 * decide, and the build card's "starts by itself" sentence calls it to say what the sweep will do, so the two cannot drift. Read under the item's own tenant.
 * Stops at the first no and answers its reason; on a yes it answers what the restart needs.
 */

/** Run statuses a run cannot leave (the worker's STAGE_RESUME_TERMINAL_STATUSES re-exports this one). */
/** The failure reason a run is cancelled with when the provider had no room (D#483 S5-k3b-2: set by the start path in S5-k3b-2c). */
export const CAPACITY_ENDED_REASON = 'provider_capacity';

export const STAGE_TERMINAL_STATUSES: readonly string[] = Object.freeze(['succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled']);
const SESSION_RE = /^session:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** What a stage that has no `progressKinds` of its own treats as "it ended in a refusal that is not a limit". */
const DEFAULT_PROGRESS_KINDS: readonly string[] = Object.freeze(['build_refused', 'stopped']);
const SPEC_OF_ITEM = specOfItemSql('s', 'w');
const likeEscape = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** The parts of a registry entry the decision reads. */
export interface StageGateEntry {
  stage: string;
  itemStages: readonly string[];
  /**
   * Item stages at which a planned PR child (an item with a planned key under a parent) may be parked, besides `itemStages`. A child waits at Triaged, and its Spec is the
   * one its parent planned for it, not one of its own. Also lets the child's waiting launch request count as its approval (see the approval query). Absent: no child.
   */
  childItemStages?: readonly string[];
  approval: { kind: 'advance_work_item' | 'respec_work_item'; from: 'self' | 'origin' };
  needsSpec: boolean;
  runKeyLikes(workItemId: string, actionId: string, headSha?: string | null): string[];
  startedRunsOk?: boolean;
  progressKinds?: readonly string[];
}

/** The build stage's part of its registry entry; the pipeline's entry spreads this, so the registry and the build card's sentence read one definition. */
export const BUILD_STAGE_GATE = Object.freeze({
  itemStages: Object.freeze(['spec_ready']) as readonly string[],
  // A planned PR child waits for the slot at Triaged (the launch gate starts it there); the slot wake covers it under the launch it already has.
  childItemStages: Object.freeze(['triaged']) as readonly string[],
  approval: Object.freeze({ kind: 'advance_work_item', from: 'self' }) as { kind: 'advance_work_item'; from: 'self' },
  needsSpec: true,
  // `advance:<item>:build:v<spec version>:<approval>[:s<n>][:n<pin>]` (startBuildForItem; the worker prefixes the item).
  runKeyLikes: (workItemId: string, actionId: string): string[] => [`advance:${likeEscape(workItemId)}:build:v%:${likeEscape(actionId)}%`],
});

export type StageGateResult<H> =
  | { skip: string }
  | { approval: { id: string; userId: string }; haltEpoch: number; specVersion: number | null; keys: string[]; head: H | null };

/** `head`: for a stage bound to a head, reads it between the progress check and the key check (the keys name it). Answers a skip or the head. */
export async function stageApprovalGate<H extends { sha: string }>(
  client: PoolClient,
  accountId: string,
  workItemId: string,
  entry: StageGateEntry,
  head?: () => Promise<{ skip: string } | { head: H }>,
  /**
   * D#587: `specChangeOk` is true only when the repository's `approve_spec_build` dial says `act`: the person decided, by setting the dial, that a Spec written after their
   * approval needs no second look. It lifts the `spec_changed` stop and nothing else (the approval, its person, halts, live runs and earlier runs are all still checked).
   * `splitParentOk` (D#587): lifts the `parent_splits` skip so the dial's pass can read the approver of a split parent (to make its children); the caller never builds the parent.
   */
  opts: { specChangeOk?: boolean; splitParentOk?: boolean } = {},
): Promise<StageGateResult<H>> {
  const item = (
    await client.query<{ stage: string; provenance: string; halted: boolean; halt_epoch: number; version: number | null; spec_at: Date | null; changed_at: Date | null; is_child: boolean; planned_count: number | null }>(
      // A planned PR child's Spec is the version its parent planned for it (the worker's SPEC_OF_ITEM_SQL); any other item's is its own.
      `SELECT w.stage, w.provenance, w.halted_at IS NOT NULL AS halted, w.halt_epoch, (w.planned_pr_key IS NOT NULL AND w.parent_id IS NOT NULL) AS is_child,
              (SELECT max(s.version) FROM spec_versions s WHERE s.account_id = w.account_id AND s.erased_at IS NULL AND ${SPEC_OF_ITEM}) AS version,
              (SELECT max(s.created_at) FROM spec_versions s WHERE s.account_id = w.account_id AND ${SPEC_OF_ITEM}) AS spec_at,
              -- When the Spec last changed AFTER its first version. A follow-up child's launch is its approval, and the first version is the short Spec that launch wrote (D#483 C29-2b-2):
              -- a later one (a re-spec) is a different Spec, as for any item. Any other item: the same time as spec_at.
              (SELECT max(s.created_at) FROM spec_versions s WHERE s.account_id = w.account_id AND ${SPEC_OF_ITEM} AND (w.follow_up_id IS NULL OR s.version > 1)) AS changed_at,
              (SELECT CASE WHEN jsonb_typeof(s.frontmatter -> 'planned_prs') = 'array' THEN jsonb_array_length(s.frontmatter -> 'planned_prs') ELSE 0 END FROM spec_versions s
                WHERE ${readsOwnSpecSql('w')} AND s.account_id = w.account_id AND s.work_item_id = w.id AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1) AS planned_count
         FROM work_items w WHERE w.id = $1 AND w.account_id = $2`,
      [workItemId, accountId],
    )
  ).rows[0];
  if (!item) return { skip: 'item_gone' };
  if (item.halted) return { skip: 'halted' };
  const childHere = item.is_child && (entry.childItemStages ?? []).includes(item.stage);
  if (item.provenance !== 'internal' || !(entry.itemStages.includes(item.stage) || childHere)) return { skip: 'not_parked_here' };
  // A parent whose newest Spec plans two or more pull requests never builds (its workflow answers `children_launched`), so it has no build to restart. A waiting
  // fact it left before it stopped waiting would otherwise wake it every pass, and as the older item in the queue it would take the repository's one start each
  // time, ahead of the children that do wait for the slot.
  if (entry.stage === 'build' && !item.is_child && opts.splitParentOk !== true && Number(item.planned_count ?? 0) >= 2) return { skip: 'parent_splits' };
  // A review re-entered from Needs a person parks there. Only an item still held for a missing verdict is that review: any other cause of Needs a person is a build to
  // run again, and the workflow would start that instead of the review the old waiting fact was for.
  // What a person stopped is taken up by a person's press only, never from here, also should the halt be gone.
  if (entry.stage === 'review' && item.stage === 'needs_human' && (!(await readReviewHold(client, workItemId)) || (await readStoppedReviewStage(client, workItemId)) !== null)) return { skip: 'not_parked_here' };
  if (entry.needsSpec && (item.version === null || item.spec_at === null)) return { skip: 'no_spec' };

  // The cards an approval of this stage may sit on: the item itself and, where the entry says so, the card this one replaced (retired with `superseded:<this item>`).
  const targets = [workItemId];
  if (entry.approval.from === 'origin') {
    // The proof is the record `retire_superseded_work_item` writes (same account, same repo, card retired from Triaged). The ref text on a closing transition is free text
    // the app can write, so it is never read here.
    const origin = await client.query<{ old_work_item_id: string }>('SELECT old_work_item_id FROM work_item_supersedes WHERE account_id = $1 AND root_work_item_id = $2', [accountId, workItemId]);
    targets.push(...origin.rows.map((r) => r.old_work_item_id));
  }
  // The build's own rule (`self`): a person who pressed "Approve and start" on a PROPOSAL filed that click on the card the proposal first made; triage retires that card and
  // carries on in a new root. It counts only for a retired card of an APPROVED proposal that now points at this item (the record is written only by the retire step).
  if (entry.approval.from === 'self') {
    const born = await client.query<{ old_work_item_id: string }>(
      `SELECT s.old_work_item_id FROM work_item_supersedes s
         JOIN proposals p ON p.account_id = s.account_id AND p.work_item_id = s.root_work_item_id AND p.state = 'approved'
        WHERE s.account_id = $1 AND s.root_work_item_id = $2`,
      [accountId, workItemId],
    );
    targets.push(...born.rows.map((r) => r.old_work_item_id));
  }
  // Any request of this kind that is still waiting to be performed means a person is acting right now: leave it to them.
  const open = await client.query("SELECT 1 FROM run_action_requests WHERE account_id = $1 AND target_id = ANY($2::uuid[]) AND kind IN ('advance_work_item', 'respec_work_item') AND state IN ('accepted', 'claimed') LIMIT 1", [accountId, targets]);
  if (open.rows.length > 0) return { skip: 'approval_in_flight' };
  const approval = (
    await client.query<{ id: string; target_id: string; requested_by: string; principal_kind: string; finished_at: Date }>(
      // A child that is parked at its stage accepts a launch that settled `waiting` for the slot as its approval: the launch gate's dial request (key `dial:<receipt>`) or a
      // person's own launch, both filed by a session. Nothing else is an approval of a child, and no item but a child gets this.
      `SELECT id, target_id, requested_by, principal_kind, finished_at FROM run_action_requests
        WHERE account_id = $1 AND target_id = ANY($2::uuid[]) AND kind = $3 AND state = 'done'
          AND (outcome ->> 'advance' = 'started' OR ($4::boolean AND outcome ->> 'advance' = 'waiting' AND principal_kind = 'session'))
        ORDER BY finished_at DESC, id DESC LIMIT 1`,
      [accountId, targets, entry.approval.kind, childHere],
    )
  ).rows[0];
  if (!approval) return { skip: 'no_approval' };
  const who = SESSION_RE.exec(approval.requested_by);
  if (!who || approval.principal_kind !== 'session') return { skip: 'no_approval' };
  // The Spec the person approved is the newest one: one written after the approval was performed is a different Spec, and the person decides about it.
  // A click on a retired card is older than the Spec by nature (the Spec is written after it), so there the question is whether that Spec was let through since.
  if (opts.specChangeOk !== true && entry.needsSpec && item.changed_at !== null && item.changed_at.getTime() > approval.finished_at.getTime()) {
    const let_through = approval.target_id !== workItemId && (await laterSpecLetThrough(client, accountId, workItemId, entry.stage, Number(item.version), approval.id));
    if (!let_through) return { skip: 'spec_changed' };
  }
  const member = await client.query<{ role: string }>('SELECT role FROM account_members WHERE account_id = $1 AND user_id = $2', [accountId, who[1]]);
  const role = member.rows[0]?.role;
  if (role !== 'owner' && role !== 'admin') return { skip: 'approver_gone' };
  // A live workflow or run is working on the item: nothing to resume.
  const live = await client.query<{ n: string }>('SELECT count(*) AS n FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND NOT (status = ANY($3::text[]))', [accountId, workItemId, [...STAGE_TERMINAL_STATUSES]]);
  if (Number(live.rows[0]?.n ?? 0) > 0) return { skip: 'run_live' };

  // A restart that ended in a refusal that is not a limit (or a stop) left a newer fact than the waiting one: that is not this sweep's to retry every pass.
  // Only a new waiting fact (a later limit pause) or a person's new approval makes the item this sweep's again. A review or a fix round also leaves its own
  // progress facts (the reviewers started, a verdict, a fix round), and any of them after the wait means the stage has moved on.
  const refusedAfterWait = await client.query(
    `SELECT 1 FROM work_item_driver_events e
      WHERE e.account_id = $1 AND e.work_item_id = $2 AND e.kind = ANY($3::text[])
        -- A split parent waiting on the account's budget (live bug 141) is waiting, not refused: the first pass after the budget is raised makes its children.
        AND NOT (e.kind = 'stopped' AND e.code = $4::text)
        -- A failed job of the app refused nothing: the parked-stage sweep is there for exactly the item whose job is gone.
        AND ${notJobFailedSql('e.code')}
        AND e.seq > COALESCE((SELECT max(w.seq) FROM work_item_driver_events w WHERE w.account_id = $1 AND w.work_item_id = $2 AND w.kind IN ('stage_waiting', 'build_waiting')), 0)
      LIMIT 1`,
    [accountId, workItemId, [...(entry.progressKinds ?? DEFAULT_PROGRESS_KINDS)], SPLIT_BUDGET_SHORT_CODE],
  );
  if (refusedAfterWait.rows.length > 0) return { skip: entry.progressKinds === undefined ? 'refused_after_wait' : 'moved_on_after_wait' };
  // Failed jobs are read past only so often: without a bound a job that always fails would be started again at every pass, and no person told.
  const spent = await client.query<{ spent: boolean }>(`SELECT ${jobFailuresSpentSql('$1::uuid', '$2::uuid')} AS spent`, [accountId, workItemId]);
  if (spent.rows[0]?.spent === true) return { skip: 'job_keeps_failing' };

  let onHead: H | null = null;
  if (head) {
    const h = await head();
    if ('skip' in h) return h;
    onHead = h.head;
  }
  // D#483 S5-k3b-2b: an attempt the platform ended because our servers were full (`cancelled` with `provider_capacity`) did not really run the stage either.
  const keys = await client.query<{ idempotency_key: string; status: string | null; capacity_ended: boolean }>(
    `SELECT k.idempotency_key, r.status,
            (r.status = 'cancelled' AND EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = r.account_id AND e.run_id = r.id AND e.kind = 'run.status_changed'
                                                  AND e.payload->>'to' = 'cancelled' AND e.payload->>'failureReason' = $3)) AS capacity_ended
       FROM agent_run_idempotency_keys k LEFT JOIN agent_runs r ON r.account_id = k.account_id AND r.id = k.run_id
      WHERE k.account_id = $1 AND k.idempotency_key LIKE ANY($2::text[])`,
    [accountId, entry.runKeyLikes(workItemId, approval.id, onHead?.sha ?? null), CAPACITY_ENDED_REASON],
  );
  // A run of this stage that really started (it did not end `refused_spend`) means the stage was allowed once: what came of it is the workflow's own outcome.
  // (A review starts several reviewers; a started one beside a denied one is the normal partial start, and the restart finds it by its key.)
  if (entry.startedRunsOk !== true && keys.rows.some((r) => r.status !== 'refused_spend' && !r.capacity_ended)) return { skip: 'stage_already_ran' };
  return { approval: { id: approval.id, userId: who[1]! }, haltEpoch: item.halt_epoch, specVersion: item.version === null ? null : Number(item.version), keys: keys.rows.map((r) => r.idempotency_key), head: onHead };
}

/**
 * Whether the Spec version `version`, written after the click on the retired card, may be worked on under that click. Before the build: the repository's
 * `approve_spec_build` dial says `act`, the person's decision that a later Spec needs no second look. After it: a build of exactly this version really ran under the click.
 */
async function laterSpecLetThrough(client: PoolClient, accountId: string, workItemId: string, stage: string, version: number, actionId: string): Promise<boolean> {
  if (stage === 'build') return (await readSpecBuildDecision(client, accountId, workItemId, { allowSplit: true })).go;
  const built = await client.query(
    `SELECT 1 FROM agent_run_idempotency_keys k JOIN agent_runs r ON r.account_id = k.account_id AND r.id = k.run_id
      WHERE k.account_id = $1 AND k.idempotency_key LIKE $2 AND r.status <> 'refused_spend' LIMIT 1`,
    [accountId, `advance:${likeEscape(workItemId)}:build:v${version}:${likeEscape(actionId)}%`],
  );
  return built.rows.length > 0;
}

/** Whether the worker's slot wake will start this item's build when its slot frees: the build stage's gate, no more and no less. */
export async function buildStartsByItself(client: PoolClient, workItemId: string): Promise<boolean> {
  const row = (await client.query<{ account_id: string }>('SELECT account_id FROM work_items WHERE id = $1::uuid', [workItemId])).rows[0];
  if (!row) return false;
  if ((await readStartBlock(client, workItemId)) !== null || !(await automaticRestartHolds(client, row.account_id, workItemId))) return false;
  return !('skip' in (await stageApprovalGate(client, row.account_id, workItemId, { stage: 'build', ...BUILD_STAGE_GATE })));
}

/**
 * The ways a person gets a stuck work item moving, or ends it: Build again, Re-spec, Back to discussion, Treat as a feature,
 * Close and Reopen. ONE table for all of them, asked by the routes (@fx/api), by the activity read the Pipeline app draws its
 * buttons from, and by the tests. The Pipeline app keeps no rule of its own: it shows a button only when the server's
 * activity read lists the action.
 *
 * Build again is not decided here: it is the stage driver's own `rebuild` action (advance.ts, the Needs-a-person row),
 * so this file asks `advanceActionFor` and the two cannot disagree. The other three are rules of their own.
 *
 * Every move these actions make is a legal edge of the stage graph (stages.ts) and goes through `recordStage`; no edge
 * is added for them (a test pins each one against the graph).
 *
 * Pure: facts in, a verdict out.
 */
import { readCheckAgain } from './checkAgain.js';
import type { PoolClient } from 'pg';
import { readVerifyAgain } from '../verify/rows.js';
import { loadPlanData } from '@fx/plan-data';
import { mayOpenPublicPullRequest, mayPushHeldUpdate, mayPushRefusedUpdate, mayPushUnsent, mayRetryPublish, readRetryFacts, type RetryFacts } from '../repos/planePushRecord.js';
import { parseAcceptanceScope } from '../specs/acceptanceScope.js';
import { ADVANCE_PANEL_KINDS, advanceActionFor, type AdvanceFacts } from './advance.js';
import { fromProposalSql, numberedByDiscussionSql, PARENT_UNNUMBERED_SENTENCE as PARENT_UNNUMBERED } from './buildIdentity.js';
import { reviewFixRoundsSql } from './driverEvents.js';
import { QUEUE_ESCALATION_CODES, readEscalationCode, readReviewHold } from './reviewHold.js';
import { STACKED_MERGED_OFF_MAIN } from './stackedMerge.js';
import { readMergeQueueState, type MergeQueueState } from './mergeReadiness.js';
import { isLegalStageTransition, specOfItemSql } from './stages.js';

/**
 * Every transition Back to discussion records has a source that starts with this. The panel and the Spec step count them to
 * know which panel this is (the first, or a new one asked for after a send-back), and the activity read shows only the
 * current panel's comments.
 */
export const BACK_TO_DISCUSSION_REF_PREFIX = 'back_to_discussion:';

export const OPERATOR_ACTIONS = ['check_again', 'request_changes', 'continue_review', 'build_again', 'respec', 'back_to_discussion', 'treat_as_feature', 'close', 'reopen', 'verify_again', 'retry_push', 'open_pr', 'remove_from_queue', 'queue_again'] as const;
export type OperatorAction = (typeof OPERATOR_ACTIONS)[number];

/**
 * The stages Close is offered at: an open item with no pull request, where `closed` is a legal edge. A merged item is
 * done, and a closed-unmerged one is already closed on GitHub; neither is "open".
 */
export const CLOSABLE_STAGES: readonly string[] = Object.freeze(['triaged', 'discussing', 'spec_ready', 'in_progress', 'needs_human']);

/**
 * Reopen is offered only at `closed`. `merged` and `closed_unmerged` are outcomes of a pull request, not a closing by a
 * person, so they are never reopened from here (the graph's `closed_unmerged -> in_progress` is the stage driver's own).
 */
export const REOPENABLE_STAGES: readonly string[] = Object.freeze(['closed']);

/**
 * The stages with an open pull request. The graph ends these in `closed_unmerged`, and closing the pull request on
 * GitHub already drives that through the webhook. So Close is NOT offered here (it would write a stage the pull request
 * contradicts, and leave it open on GitHub); the app says to close the pull request on GitHub instead.
 */
export const CLOSE_ON_GITHUB_STAGES: readonly string[] = Object.freeze(['pr_opened', 'changes_requested', 'review_passed']);

/**
 * Request changes: a person asks for a fix round on the item's open pull request, with a short note the executor reads. Offered at the three pull-request
 * stages, and at Needs a person when the item reached it from one of them (its pull request was open then; the stage driver looks it up on GitHub again
 * before the fix round starts). Every transition it records into Changes requested has a source that starts with this, followed by the note's correction id.
 */
export const REQUEST_CHANGES_REF_PREFIX = 'request_changes:';
/** The most characters a Request changes note may hold (the corrections table's own limit is higher). */
export const REQUEST_CHANGES_NOTE_MAX = 2000;
/** The most characters a Close reason may hold (D#1013): a reason is a sentence, not a brief, so this is well under a Request changes note. */
export const CLOSE_REASON_MAX = 500;

/** What the table needs to know about an item and the person asking. */
export interface OperatorFacts extends AdvanceFacts {
  provenance: string;
  repo_id: string | null;
  gh_number: string | number | null;
  /**
   * The item is a planned PR child (it carries a planned PR key). It has no issue number of its own and builds on its parent's, so its driven actions ask `parent_gh_number`
   * instead. Absent or false: every other item, as before.
   */
  child?: boolean;
  /** A planned PR child's parent's issue number, or null when the parent has none or is gone. Read only for a child. */
  parent_gh_number?: string | number | null;
  /** A planned PR child's parent has no issue and goes by its discussion's number (`numberedByDiscussionSql`). Read only for a child. */
  parent_by_discussion?: boolean | null;
  /** The product's approval of a proposal made the item (`fromProposalSql`): it is driven without an issue number of its own. Absent: unknown, and an item with none is refused. */
  from_proposal?: boolean;
  /** Any agent run of the item is pending, running or paused. */
  live_run: boolean;
  /** The caller's role in the account. */
  role: string;
  /**
   * D#6 R4d-5b (C34 section 2.3): the newest unerased Spec version stores a file list the done check can read (the same parser). Re-spec is offered only
   * while this is false. False too when the item has no Spec (the table then refuses for that reason first).
   */
  spec_file_list_known: boolean;
  /** D#598 P1f-6b: the item's change to its paired public repository (absent or null: it has none). Asked by Try the push again and Open the pull request again. */
  push?: RetryFacts | null;
  /**
   * The item has an open pull request as far as the platform's own records say: it is at a pull-request stage, or at Needs a person having come there from
   * one. Absent: unknown, and Request changes is refused (fail closed). Read by `readOperatorFacts`.
   */
  pr_open?: boolean;
  /** At Needs a person and pressing on reviews the open pull request again (`readReviewHold`). Absent: no. */
  review_hold?: boolean;
  /** D#694 B6-5: the item's merge-queue state (derived, `readMergeQueueState`). Absent: unknown, and neither queue action is offered (fail closed). */
  merge_queue?: MergeQueueState['state'] | null;
  /** D#694 B6-5: the item's newest escalation is one the merge queue made (`merge_queue_retry_used`, `merge_queue_no_answer`). Absent: unknown, and Queue again is not offered at Needs a person. */
  queue_hold?: boolean;
  /** Fix rounds already started for the item (its `fix_round_started` driver events). Absent: unknown, and Request changes is refused. */
  fix_rounds_started?: number;
  /**
   * D#749: the post-merge check can be run again by a person: the item is merged, verification is on for its repository and its newest verify row is finished
   * `unverified` or `failed` (`readVerifyAgain`, derived). Absent: unknown, and Verify again is not offered (fail closed).
   */
  verify_again?: boolean;
  /** D#6: the item is held by its check and it may be ordered again (`readCheckAgain`, derived). Absent: not offered. */
  check_again?: boolean;
}

export type OperatorRefusal = 'role' | 'external' | 'no_repo' | 'no_issue' | 'live' | 'stage' | 'state' | 'rounds';
export type OperatorVerdict = { ok: true } | { ok: false; reason: OperatorRefusal; message: string };

const no = (reason: OperatorRefusal, message: string): OperatorVerdict => ({ ok: false, reason, message });

/** The actions the stage driver carries out (they need the repository and the issue behind the item). */
const DRIVEN: readonly OperatorAction[] = ['request_changes', 'continue_review', 'build_again','respec', 'back_to_discussion', 'treat_as_feature', 'queue_again'];

/** Whether the caller may do `action` to the item now; or why not. The first refusal in this order wins: who, what, where, busy, stage. */
export function operatorVerdict(action: OperatorAction, f: OperatorFacts): OperatorVerdict {
  if (f.role !== 'owner' && f.role !== 'admin') return no('role', 'only an owner or an admin can do this');
  // Fail closed, as the intake gate does: only the exact literal "internal" is internal.
  if (f.provenance !== 'internal') return no('external', 'only an internal work item can be moved from here');
  if (DRIVEN.includes(action)) {
    if (f.repo_id === null) return no('no_repo', 'work item has no repository');
    // A planned PR child builds on its parent's issue, so that number answers for it; the sentence names the parent when that is what is missing.
    if (f.child === true) {
      if ((f.parent_gh_number === undefined || f.parent_gh_number === null) && f.parent_by_discussion !== true) return no('no_issue', PARENT_UNNUMBERED);
      // With no number, an item the product's approval of a proposal made goes on: the build identity's own rule (`fromProposalSql`). Absent: unknown, and refused.
    } else if (f.gh_number === null && f.from_proposal !== true) return no('no_issue', 'work item has no GitHub issue');
  }
  if (f.live_run) return no('live', 'agents are already working on this work item');
  const stageFacts = { stage: f.stage, discussion_id: f.discussion_id, kind: f.kind, has_spec: f.has_spec, ...(f.follow_up === true ? { follow_up: true } : {}), ...(f.child === true ? { child: true } : {}) };
  switch (action) {
    // D#6: only the repository's check, on the commit the app holds; no agent runs. The route reads the commit itself.
    case 'check_again':
      return f.check_again === true ? { ok: true } : no('state', 'there is no held check to run again');
    case 'request_changes': {
      const prStage = CLOSE_ON_GITHUB_STAGES.includes(f.stage);
      if (!(prStage || f.stage === 'needs_human') || f.pr_open !== true || !isLegalStageTransition(f.stage, 'changes_requested')) return no('stage', `work item is ${f.stage} with no open pull request`);
      if (!f.has_spec) return no('state', 'work item has no published Spec to fix against');
      // The next fix round must be one the plan allows: the same bound the reviewers' fix rounds use (`checkFixRound` in @fx/spend reads the same number).
      if (f.fix_rounds_started === undefined || f.fix_rounds_started + 1 > loadPlanData().caps.maxFixRounds) return no('rounds', 'this pull request has used all its fix rounds');
      return { ok: true };
    }
    case 'build_again': {
      const v = advanceActionFor(stageFacts);
      if (!v.ok) return no(v.reason, v.message);
      // Held for a review with its pull request open, the press reviews it (`continue_review`) and builds nothing.
      return v.action === 'rebuild' && !(f.review_hold === true && f.pr_open === true) ? { ok: true } : no('stage', `work item is ${f.stage}`);
    }
    case 'continue_review': {
      if (f.stage !== 'needs_human' || f.review_hold !== true || f.pr_open !== true) return no('stage', `work item is ${f.stage}`);
      const v = advanceActionFor({ ...stageFacts, no_verdict_hold: true });
      return v.ok ? { ok: true } : no(v.reason, v.message);
    }
    case 'respec': {
      // A planned PR is held to one version of its parent's Spec, and has no Spec of its own to write again: the parent is re-specced.
      if (f.child === true) return no('state', 'a planned PR is built from its parent\'s Spec; re-spec the parent');
      // D#6 R4d-5b (C34 section 2.3): at Spec ready or Needs a person (the two stages a build can start from), when the latest Spec has no readable file list.
      // The stage and the buildable-kind rules are the build's own, asked of the one table, so the two cannot disagree about where a Spec is built.
      const v = advanceActionFor(stageFacts);
      if (!v.ok) return no(v.reason, v.message);
      if (v.action !== 'build' && v.action !== 'rebuild') return no('stage', `work item is ${f.stage}`);
      if (f.spec_file_list_known) return no('state', 'the latest Spec already has a file list');
      return { ok: true };
    }
    case 'back_to_discussion':
      if (f.child === true) return no('state', 'a planned PR has no discussion of its own; send its parent back');
      if (f.stage !== 'needs_human' || !isLegalStageTransition(f.stage, 'discussing')) return no('stage', `work item is ${f.stage}`);
      if (f.discussion_id === null) return no('state', 'work item has no discussion');
      if (!f.has_spec) return no('state', 'work item has no published Spec');
      if (f.kind === null || !(ADVANCE_PANEL_KINDS as readonly string[]).includes(f.kind)) return no('state', `a ${f.kind ?? 'work item'} has no panel`);
      return { ok: true };
    case 'treat_as_feature':
      if (f.stage !== 'discussing') return no('stage', `work item is ${f.stage}`);
      if (f.discussion_id === null) return no('state', 'work item has no discussion');
      if (f.kind !== 'project') return no('state', `a ${f.kind ?? 'work item'} is not a project`);
      return { ok: true };
    case 'close':
      if (!CLOSABLE_STAGES.includes(f.stage) || !isLegalStageTransition(f.stage, 'closed')) return no('stage', `work item is ${f.stage}`);
      return { ok: true };
    // D#598 P1f-6b: both ask the one predicate in planePushRecord.ts that the worker's own retry asks, so the page never offers what the worker would refuse.
    case 'retry_push':
      if (f.push?.publishing === true) return no('state', 'the push is being tried again right now');
      return f.push && (mayRetryPublish(f.push) || mayPushHeldUpdate(f.push) || mayPushRefusedUpdate(f.push) || mayPushUnsent(f.push)) ? { ok: true } : no('state', 'there is no refused push to try again');
    case 'open_pr':
      if (f.push && mayOpenPublicPullRequest(f.push)) return { ok: true };
      return no('state', f.push?.state === 'pushed_pr_not_opened' && f.push.scopeRefused === true ? 'the build was refused for the files it changed, so its branch is not turned into a pull request' : 'there is no pushed branch waiting for a pull request');
    // D#694 B6-5: Remove from queue only while the item waits in the host's queue; Queue again only after the queue took it out. Both at the pull request's review-passed stage.
    case 'remove_from_queue':
      return f.stage === 'review_passed' && f.merge_queue === 'queued' ? { ok: true } : no('state', 'the pull request is not in the merge queue');
    // Queue again also from Needs a person, when the queue put it there (a used-up retry, or the host's silence): the normal advance re-enters the review there (`no_verdict_hold`, see reviewHold.ts).
    case 'queue_again':
      return (f.stage === 'review_passed' || (f.stage === 'needs_human' && f.queue_hold === true)) && (f.merge_queue === 'removed' || f.merge_queue === 'no_answer') ? { ok: true } : no('state', 'the queue has not taken the pull request out');
    // D#749: only on a merged item whose newest post-merge check ended `unverified` or `failed`, with verification on and no check in flight. The row is opened by openVerifyAgainRow.
    case 'verify_again':
      return f.verify_again === true ? { ok: true } : no('state', 'there is no finished post-merge check to run again');
    case 'reopen':
      if (!REOPENABLE_STAGES.includes(f.stage) || !isLegalStageTransition(f.stage, 'triaged')) return no('stage', `work item is ${f.stage}`);
      return { ok: true };
  }
}

/** Why the card draws no approve button on an item at Triaged. Fixed words; the app owns each sentence. */
export const APPROVE_BLOCKED_CODES = ['question', 'already_triaged'] as const;
export type ApproveBlockedCode = (typeof APPROVE_BLOCKED_CODES)[number];

/**
 * An item the pipeline has already sorted can stay at Triaged, where the approve route refuses it. This asks the one table the route asks (`advanceActionFor`), so the
 * card does not offer that start. Null: the table allows it, or the item is not such a case. The route's other refusals (external, no repository, no issue number,
 * a live run) are read from data the card already has. Other stages are refused for their state only when a Spec is missing where one was published, and are not asked.
 */
export function approveBlockedFor(f: OperatorFacts): ApproveBlockedCode | null {
  if (f.provenance !== 'internal' || f.stage !== 'triaged' || f.child === true || f.follow_up === true || f.discussion_id === null) return null;
  if (advanceActionFor({ stage: f.stage, discussion_id: f.discussion_id, kind: f.kind, has_spec: f.has_spec }).ok) return null;
  return f.kind === 'question' ? 'question' : 'already_triaged';
}

/** The actions the caller may do to the item right now, in the order the app draws them. */
export function operatorActionsFor(f: OperatorFacts): OperatorAction[] {
  return OPERATOR_ACTIONS.filter((a) => operatorVerdict(a, f).ok);
}

/** True when the item is internal, at a pull-request stage, and the caller is an owner or admin: the app tells them to close the pull request on GitHub. */
export function closeOnGithub(f: Pick<OperatorFacts, 'stage' | 'provenance' | 'role'>): boolean {
  return CLOSE_ON_GITHUB_STAGES.includes(f.stage) && f.provenance === 'internal' && (f.role === 'owner' || f.role === 'admin');
}

/**
 * Reads the facts the table needs, on a tenant-scoped client (RLS confines it to the caller's account). `lock` takes the
 * work item's row lock (`FOR UPDATE`), which `recordStage` takes too, so two people pressing at once are serialised and the
 * second sees the first's stage. Null when the item does not exist for this account.
 */
export async function readOperatorFacts(client: PoolClient, workItemId: string, role: string, lock = false): Promise<OperatorFacts | null> {
  const { rows } = await client.query<{ account_id: string; stage: string; provenance: string; repo_id: string | null; gh_number: string | null; child: boolean; parent_gh_number: string | null; discussion_id: string | null; kind: string | null; follow_up: boolean; has_spec: boolean; acceptance_files: unknown; live_run: boolean; needs_human_from: string | null; fix_rounds_started: string }>(
    `SELECT w.account_id, w.stage, w.provenance, w.repo_id, w.gh_number, w.discussion_id, CASE WHEN w.planned_pr_key IS NULL THEN d.kind ELSE w.kind END AS kind, (w.follow_up_id IS NOT NULL) AS follow_up,
            (w.planned_pr_key IS NOT NULL) AS child, (SELECT p.gh_number FROM work_items p WHERE p.account_id = w.account_id AND p.id = w.parent_id AND w.planned_pr_key IS NOT NULL) AS parent_gh_number,
            (w.planned_pr_key IS NULL AND ${fromProposalSql('w')}) AS from_proposal,
            (SELECT ${numberedByDiscussionSql('p')} FROM work_items p WHERE p.account_id = w.account_id AND p.id = w.parent_id AND w.planned_pr_key IS NOT NULL) AS parent_by_discussion,
            EXISTS (SELECT 1 FROM spec_versions s WHERE s.account_id = w.account_id AND s.erased_at IS NULL AND ${specOfItemSql('s', 'w')}) AS has_spec,
            (SELECT s.frontmatter -> 'acceptance_files' FROM spec_versions s WHERE s.work_item_id = w.id AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1) AS acceptance_files,
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = w.id AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled')) AS live_run,
            (SELECT t.from_stage FROM work_item_transitions t WHERE t.work_item_id = w.id AND t.to_stage = 'needs_human' ORDER BY t.at DESC, t.created_at DESC LIMIT 1) AS needs_human_from,
            (SELECT count(*)::text FROM work_item_driver_events e WHERE e.work_item_id = w.id AND ${reviewFixRoundsSql('e')}) AS fix_rounds_started
       FROM work_items w LEFT JOIN discussions d ON d.id = w.discussion_id
      WHERE w.id = $1::uuid${lock ? ' FOR UPDATE OF w' : ''}`,
    [workItemId],
  );
  const r = rows[0];
  if (!r) return null;
  const { account_id: accountId, acceptance_files: acceptanceFiles, needs_human_from: needsHumanFrom, fix_rounds_started: fixRounds, ...rest } = r;
  // Derived, never stamped: a pull-request stage has its pull request open (closing or merging it moves the stage), and so does Needs a person reached from one.
  const prOpen = CLOSE_ON_GITHUB_STAGES.includes(r.stage) || (r.stage === 'needs_human' && needsHumanFrom !== null && CLOSE_ON_GITHUB_STAGES.includes(needsHumanFrom));
  const escalation = (await readEscalationCode(client, workItemId)) ?? '';
  return { ...rest, role, spec_file_list_known: parseAcceptanceScope(acceptanceFiles).kind === 'known', push: await readRetryFacts(client, workItemId), merge_queue: (await readMergeQueueState(client, accountId, workItemId))?.state ?? null,
    queue_hold: QUEUE_ESCALATION_CODES.includes(escalation),
    // A pull request merged into another branch is closed, whatever stage the item came from: there is nothing to ask changes on.
    pr_open: prOpen && !(r.stage === 'needs_human' && escalation === STACKED_MERGED_OFF_MAIN), fix_rounds_started: Number(fixRounds),
    review_hold: r.stage === 'needs_human' && (await readReviewHold(client, workItemId)),
    verify_again: (await readVerifyAgain(client, workItemId)) !== null,
    check_again: await readCheckAgain(client, accountId, workItemId) };
}

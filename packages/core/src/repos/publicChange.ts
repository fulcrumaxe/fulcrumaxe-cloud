import { estimateOnlyAskSql, raisedPastAskSql } from '../decisions/spendAskState.js';
import type { PoolClient } from 'pg';
import { loadPlanData } from '@fx/plan-data';
import { operatorVerdict, type OperatorFacts } from '../work-items/operatorActions.js';
import { RESTACK_CURES, isDeterministicScanRefusal, mayPushRefusedUpdate, readBaseFixDue, readHeldHead, readPlanePush, readRestackFailed, readRetryCommit, readRetryFacts, restackBlock, type PlanePushRow } from './planePushRecord.js';
import { SCAN_FIXABLE, readScanFixDue } from './scanFixDue.js';
import { readHeldRestackSentence } from '../work-items/restackHold.js';
import { readHeldSendSentence } from '../work-items/personObjection.js';
import { readUpdateWakeCheck, readWakeCheck } from './publishWakeCheck.js';
import { readTransientSentence } from './publishTransient.js';
import { REPUBLISH_BRANCH_CHANGED, REPUBLISH_BRANCH_CHANGED_SENTENCE, REPUBLISH_NO_RECORD_SENTENCE } from '../work-items/baseSync.js';
import { KEY_ADVICE, KEY_REFUSAL_KIND, NEWER_MAIN_REFUSALS,OVERLAY_PATH_REFUSAL_KIND, PRIVATE_READ_CLASS_SENTENCE, PRIVATE_READ_REFUSAL_KIND, SCAN_FIX_NEXT, isPublicChangeState, scanRefusalPlaces, publicChangeNextStep, publicChangeSentence, refusedUpdateSentence, type PublicChangeState } from './publicChangeCopy.js';

/** What the caller may do to a public change. `build_again` is reserved for the runner-run refusal: the item's top-level `actions` already lists it. */
export type PublicChangeAction = 'retry_push' | 'open_pr' | 'build_again';

/** D#598 P1f-6a: the item's change to its paired public repo, as the activity read returns it. */
export interface PublicChange {
  state: PublicChangeState;
  code: string | null;
  sentence: string;
  /** The public repository's full name, owner/name. */
  repo: string;
  branch: string;
  pr_number: number | null;
  pr_url: string | null;
  head_sha: string | null;
  actions: PublicChangeAction[];
  /** The private commit a press of Try the push again is for: the card shows it and the press sends it back. Null when none is known, or the button is not offered. */
  retry_commit: string | null;
}

/** The buttons the page may draw under the public change: each one the action table (operatorActions.ts) says the caller may press now. */
export function publicChangeActions(facts: OperatorFacts | null): PublicChangeAction[] {
  if (facts === null) return [];
  return (['retry_push', 'open_pr'] as const).filter((a) => operatorVerdict(a, facts).ok);
}

/** For `private_read_failed`, the stored class as fixed text, shown to an owner or admin only. Empty for anyone else or a class the copy does not know. */
function failureClassSentence(push: { state: string; code: string | null; refusals: ReadonlyArray<{ kind: string; rule_key: string }> }, facts: OperatorFacts | null): string {
  if (push.state !== 'refused' || push.code !== 'private_read_failed' || facts === null || (facts.role !== 'owner' && facts.role !== 'admin')) return '';
  const cls = push.refusals.find((r) => r.kind === PRIVATE_READ_REFUSAL_KIND)?.rule_key;
  return cls !== undefined && Object.hasOwn(PRIVATE_READ_CLASS_SENTENCE, cls) ? ` ${PRIVATE_READ_CLASS_SENTENCE[cls]}` : '';
}

/**
 * The code the card words. A refusal stored as `scan_refused` whose every entry is a private-only path (a record from before the code existed) reads as the new code, so an
 * item already stuck on it gets the sentence that names the paths.
 */
function shownCode(push: { state: string; code: string | null; refusals: ReadonlyArray<{ kind: string; place: string }> }): string | null {
  if (push.state === 'refused' && push.code === 'scan_refused' && push.refusals.length > 0 && push.refusals.every((r) => r.kind === OVERLAY_PATH_REFUSAL_KIND)) return 'private_path_change';
  return push.code;
}

/** An open pull request whose update was held back for a person says so, in the same words the item does. */
function heldUpdateSentence(facts: OperatorFacts | null): string | null {
  const code = facts?.push?.heldUpdate;
  return code == null ? null : (code === REPUBLISH_BRANCH_CHANGED ? REPUBLISH_BRANCH_CHANGED_SENTENCE : REPUBLISH_NO_RECORD_SENTENCE) + heldCommitSentence(facts?.push?.heldHead ?? null);
}

/** Which commit a hold was about, so a press covers what the card showed. */
const heldCommitSentence = (head: string | null): string => (head === null ? '' : ` The commit held is ${head.slice(0, 7)}.`);

const RESTACK_FAILED ='The pull request this change was stacked on has merged, but the cloud could not move this change onto the default branch.';
/** Said while both ways of trying again are open to the person reading. */
export const RESTACK_FAILED_SENTENCE = `${RESTACK_FAILED} It tries again when that branch is next updated, or press Try the push again.`;
const RESTACK_BLOCKED: Readonly<Record<NonNullable<ReturnType<typeof restackBlock>>, string>> = {
  closed: '',
  taken_over: ' A person has taken the branch over, so the cloud does not move it.',
  attempts: ' The push has been tried three times, so close this item and start the change as a new one.',
  stopped: ' This item is stopped, so the cloud does not try again while it is.',
};

/** A piece whose merged parent could not be taken in (`readRestackFailed`): said in place of the refusal's own words, and promising only what `restackBlock` and the button still allow. */
async function restackFailedSentence(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, push: { id: string; managedByPersonAt: unknown }, live: boolean, button: boolean): Promise<string> {
  const { rows } = await client.query<{ stage: string; halted: boolean; attempts: number }>(
    `SELECT w.stage, w.halted_at IS NOT NULL AS halted,
            (SELECT count(*)::int FROM plane_push_attempts a WHERE a.account_id = w.account_id AND a.plane_push_id = $3 AND a.kind = 'push') AS attempts
       FROM work_items w WHERE w.account_id = $1 AND w.id = $2`,
    [accountId, workItemId, push.id],
  );
  if (live) return `${RESTACK_FAILED} The push is being tried again now.`;
  const item = rows[0];
  const block = item === undefined ? 'closed' : restackBlock({ stage: item.stage, halted: item.halted, managedByPerson: push.managedByPersonAt !== null, pushAttempts: item.attempts });
  if (block !== null) return RESTACK_FAILED + RESTACK_BLOCKED[block];
  return button ? RESTACK_FAILED_SENTENCE : `${RESTACK_FAILED} It tries again when that branch is next updated.`;
}

/** A conflict with the default branch owes one merge round, and "Try the push again" sends nothing until the branch has changed: the card says what does change it. */
function mergeRoundSentence(owed: boolean, facts: OperatorFacts | null): string {
  if (!owed) return '';
  const verdict = facts === null ? null : operatorVerdict('request_changes', facts);
  if (verdict !== null && !verdict.ok && verdict.reason === 'rounds') {
    return '. The branch and main conflict, and this item has used all its fix rounds: merge main into the branch on its pull request yourself and resolve the conflict, then press Try the push again';
  }
  return '. The branch and main conflict, so Try the push again sends nothing yet: an owner or admin can press Request changes, once no agents are working, to run a round that merges main, resolves the conflict and publishes again';
}

/** Appends a tail that opens with a full stop. A sentence that already ends in one (the private paths one) does not get a second. */
const joinSentence = (said: string, tail: string): string => said + (said.endsWith('.') && tail.startsWith('.') ? tail.slice(1) : tail);

/** What happens next for a refused push: that it is being tried right now, or for a refusal a newer main cures, what the cloud and the person do. */
function nextStepSentence(state: string, code: string | null, latest: { runtime: string; kind: string; finished_at: Date | null; auto: boolean; live: boolean; pushes: number; stacked: boolean } | undefined, owed: boolean, blocked: string | null): string {
  if (state !== 'refused' || latest === undefined || latest.kind !== 'push') return '';
  if (latest.live) return '. The push is being tried again now';
  // A runner's card has its own hint, and an owed merge round has its own sentence.
  if (latest.runtime !== 'sandbox' || code === null || !NEWER_MAIN_REFUSALS.includes(code) || owed) return '';
  const next = publicChangeNextStep({ code, pushes: latest.pushes, autoAt: latest.auto && latest.pushes > 1 ? latest.finished_at : null, stacked: latest.stacked, blocked });
  return next === '' ? '' : `. ${next}`;
}

/** The same open question the worker reads before it asks another: the driver starts nothing past the limit while it stands. */
async function spendQuestionOpen(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(`SELECT 1 FROM decision_asks a WHERE a.account_id = $1 AND a.work_item_id = $2 AND a.decision_type = 'spend_past_envelope' AND a.state IN ('open', 'overdue') AND NOT ${raisedPastAskSql('a')} AND NOT ${estimateOnlyAskSql('a')} LIMIT 1`, [accountId, workItemId]);
  return rows.length > 0;
}

/**
 * For a change the scan refused and never published: where the hits are and whether the app or a person fixes it. Empty for every other state, and for a record with
 * no entries (an older one), which keeps the plain sentence.
 */
async function scanRefusalSentence(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, push: PlanePushRow, code: string | null, pushing: boolean, facts: OperatorFacts | null): Promise<string> {
  if (push.state !== 'refused' || code === null || !SCAN_FIXABLE.includes(code) || push.prNumber !== null || push.refusals.length === 0) return '';
  const next = await scanFixNext(client, accountId, workItemId, push.id, pushing, facts);
  // The private-paths sentence already names its paths.
  const places = code === 'private_path_change' ? '' : scanRefusalPlaces(push.refusals, facts?.role === 'owner' || facts?.role === 'admin');
  const advice = push.refusals.some((r) => r.kind === KEY_REFUSAL_KIND) ? `. ${KEY_ADVICE.replace(/\.$/, '')}` : '';
  return `${places === '' ? '' : `. Found at: ${places}`}${advice}${next === '' ? '' : `. ${next}`}`;
}

/**
 * The second half of that sentence. A person is asked for only when nothing is running or about to run: not while a push is live (the card says so), not on a
 * finished item, and not between the fix round ending and its change being pushed. A round the plan's limit no longer allows is not called owed.
 */
async function scanFixNext(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, pushId: string, pushing: boolean, facts: OperatorFacts | null): Promise<string> {
  if (pushing) return '';
  const { rows } = await client.query<{ stage: string; halted: boolean; running: boolean; unpublished: boolean }>(
    `SELECT w.stage, w.halted_at IS NOT NULL AS halted,
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id AND r.role = 'executor' AND r.status IN ('pending', 'running')) AS running,
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id AND r.role = 'executor' AND r.status = 'succeeded'
                       AND r.created_at > (SELECT max(a.created_at) FROM plane_push_attempts a WHERE a.account_id = w.account_id AND a.plane_push_id = $3 AND a.kind = 'push')) AS unpublished
       FROM work_items w WHERE w.account_id = $1 AND w.id = $2`,
    [accountId, workItemId, pushId],
  );
  const item = rows[0];
  if (item === undefined || ['merged', 'closed_unmerged', 'closed'].includes(item.stage)) return '';
  if (item.running) return SCAN_FIX_NEXT.fixing;
  if ((await readScanFixDue(client as PoolClient, accountId, workItemId)) === null) {
    return item.unpublished && !item.halted && item.stage !== 'needs_human' ? SCAN_FIX_NEXT.publishing : SCAN_FIX_NEXT.person;
  }
  if (facts?.fix_rounds_started !== undefined && facts.fix_rounds_started + 1 > loadPlanData().caps.maxFixRounds) return SCAN_FIX_NEXT.person;
  return (await spendQuestionOpen(client, accountId, workItemId)) ? SCAN_FIX_NEXT.spendQuestion : SCAN_FIX_NEXT.due;
}

/**
 * Reads `plane_pushes` and the latest attempt (only to word a refusal on a run on the person's machine). Null for an item with no push record,
 * so a single-repository item is unchanged. The record is a stamp: it is shown as recorded. `actions` come from the same table the action routes ask.
 */
export async function readPublicChange(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, facts: OperatorFacts | null = null): Promise<PublicChange | null> {
  const push = await readPlanePush(client, accountId, workItemId);
  if (push === null || !isPublicChangeState(push.state)) return null;
  const attempt = await client.query<{ runtime: string; kind: string; finished_at: Date | null; auto: boolean; live: boolean; pushes: number; stacked: boolean }>(
    `SELECT a.runtime, a.kind, a.finished_at, COALESCE(r.envelope->'publish'->>'auto' = 'true', false) AS auto,
            COALESCE(a.finished_at IS NULL AND r.status IN ('pending', 'running'), false) AS live,
            (SELECT count(*)::int FROM plane_push_attempts x WHERE x.account_id = a.account_id AND x.plane_push_id = a.plane_push_id AND x.kind = 'push') AS pushes,
            EXISTS (SELECT 1 FROM work_items w WHERE w.account_id = a.account_id AND w.id = $3 AND w.stack_parent_id IS NOT NULL) AS stacked
       FROM plane_push_attempts a LEFT JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
      WHERE a.account_id = $1 AND a.plane_push_id = $2 ORDER BY a.created_at DESC, a.attempt_no DESC LIMIT 1`,
    [accountId, push.id, workItemId],
  );
  const latest = attempt.rows[0];
  const code = shownCode(push);
  const paths = push.refusals.filter((r) => r.kind === OVERLAY_PATH_REFUSAL_KIND && r.place !== '' && r.place !== '-').map((r) => r.place);
  const owed = push.state === 'refused' && code === 'base_diverged' && (await readBaseFixDue(client, accountId, workItemId));
  const scan = await scanRefusalSentence(client, accountId, workItemId, push, code, latest?.live === true, facts);
  // What stands against the one automatic push, from the same check the wake itself makes: the card promises only what can still come.
  let blocked: string | null = null;
  if (push.state === 'refused' && code !== null && NEWER_MAIN_REFUSALS.includes(code) && latest?.runtime === 'sandbox' && latest.kind === 'push' && !latest.live && !owed) {
    const wake = await readWakeCheck(client, accountId, workItemId, push.id);
    blocked = wake.ok ? wake.note : wake.why;
  }
  const actions = publicChangeActions(facts);
  const restackFailed = push.state === 'refused' && RESTACK_CURES.includes(code ?? '') && (await readRestackFailed(client, accountId, workItemId));
  // An open pull request whose newest update a moved main refused: said in place of "the pull request is open", which would hide that the fix is not on it.
  let notThere: string | null = null;
  if (push.state === 'pr_opened' && latest?.live !== true) {
    const retry = await readRetryFacts(client, workItemId);
    if (retry !== null && mayPushRefusedUpdate(retry)) {
      const wake = await readUpdateWakeCheck(client, accountId, workItemId, push.id);
      // What a person's last press found is said, unless nothing can be pushed at all.
      const final = !wake.ok && ['closed', 'stopped', 'taken_over'].includes(wake.why);
      notThere = refusedUpdateSentence(!wake.ok && (final || !wake.note) ? wake.why : (wake.note ?? null)) + (actions.includes('retry_push') ? ` The commit to push is ${retry.refusedHead!.slice(0, 7)}.` : '');
    }
  }
  // GitHub not answering is retried by the platform (publishTransient.ts): the card says so, or that it has stopped.
  const retrying = push.state === 'refused' || push.state === 'pushed_pr_not_opened' ? await readTransientSentence(client as PoolClient, accountId, workItemId) : '';
  // A person's note holds every send nobody presses for: no other sentence may promise one.
  // A send held for a person's note and never made is owed too.
  const unsent = facts?.push?.unsent != null;
  const retryCommit = actions.includes('retry_push') ? await readRetryCommit(client, accountId, workItemId) : null;
  const held = await readHeldSendSentence(client as PoolClient, accountId, workItemId, { owed: unsent || notThere !== null || push.state === 'refused' || push.state === 'pushed_pr_not_opened', canPress: actions.includes('retry_push'), canRequest: facts !== null && operatorVerdict('request_changes', facts).ok });
  // A commit other than the one the send was held at is said to be a new one, not only shown as another id.
  const moved = retryCommit !== null && unsent && facts!.push!.unsent!.head !== retryCommit;
  const named = retryCommit === null ? '' : moved ? ` The branch has changed since; this is the new version: ${retryCommit.slice(0, 7)}.` : ` The commit to push is ${retryCommit.slice(0, 7)}.`;
  // A first publish held for a person names the commit the press will send, also after a press that was refused for something else. A record the scan
  // refused, with a send held since, keeps the refusal named and names the commit the press sends.
  const heldCommit = push.state !== 'refused' ? '' : unsent && retryCommit !== null && isDeterministicScanRefusal(code) ? named : heldCommitSentence(await readHeldHead(client, accountId, workItemId));
  // The note has been withdrawn and nothing has gone out yet.
  const notSent = unsent && push.state === 'pr_opened' && notThere === null && actions.includes('retry_push') ? `This version has not been sent. Press Try the push again to send it.${named}` : null;
  return {
    state: push.state,
    code: push.state === 'refused' ? code : null,
    sentence: (held !== null && held.includes('Press Try the push again') ? held + named : held) ?? heldUpdateSentence(facts) ?? notThere ?? notSent ??(push.state === 'refused' ? await readHeldRestackSentence(client as PoolClient, accountId, workItemId, facts) : null) ?? (restackFailed
      ? await restackFailedSentence(client, accountId, workItemId, push, latest?.live === true, actions.includes('retry_push'))
      : [scan, nextStepSentence(push.state, code, latest, owed, blocked), mergeRoundSentence(owed, facts), retrying].reduce(joinSentence, publicChangeSentence(push.state, code, scan === '' ? (latest?.runtime ?? null) : null, [...new Set(paths)])) + failureClassSentence(push, facts) + heldCommit),
    repo: push.codeRepo,
    branch: push.branch,
    pr_number: push.prNumber,
    pr_url: push.prUrl,
    head_sha: push.headSha,
    actions,
    retry_commit: retryCommit,
  };
}

import type { PoolClient } from 'pg';
import { operatorVerdict, type OperatorFacts } from '../work-items/operatorActions.js';
import { readBaseFixDue, readPlanePush } from './planePushRecord.js';
import { OVERLAY_PATH_REFUSAL_KIND, PRIVATE_READ_CLASS_SENTENCE, PRIVATE_READ_REFUSAL_KIND, isPublicChangeState, publicChangeSentence, type PublicChangeState } from './publicChangeCopy.js';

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

/** A conflict with the default branch owes one merge round, and "Try the push again" sends nothing until the branch has changed: the card says what does change it. */
function mergeRoundSentence(owed: boolean, facts: OperatorFacts | null): string {
  if (!owed) return '';
  const verdict = facts === null ? null : operatorVerdict('request_changes', facts);
  if (verdict !== null && !verdict.ok && verdict.reason === 'rounds') {
    return '. The branch and main conflict, and this item has used all its fix rounds: merge main into the branch on its pull request yourself and resolve the conflict, then press Try the push again';
  }
  return '. The branch and main conflict, so Try the push again sends nothing yet: an owner or admin can press Request changes, once no agents are working, to run a round that merges main, resolves the conflict and publishes again';
}

/**
 * Reads `plane_pushes` and the latest attempt (only to word a refusal on a run on the person's machine). Null for an item with no push record,
 * so a single-repository item is unchanged. The record is a stamp: it is shown as recorded. `actions` come from the same table the action routes ask.
 */
export async function readPublicChange(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, facts: OperatorFacts | null = null): Promise<PublicChange | null> {
  const push = await readPlanePush(client, accountId, workItemId);
  if (push === null || !isPublicChangeState(push.state)) return null;
  const attempt = await client.query<{ runtime: string }>(
    'SELECT runtime FROM plane_push_attempts WHERE account_id = $1 AND plane_push_id = $2 ORDER BY created_at DESC, attempt_no DESC LIMIT 1',
    [accountId, push.id],
  );
  const code = shownCode(push);
  const paths = push.refusals.filter((r) => r.kind === OVERLAY_PATH_REFUSAL_KIND && r.place !== '' && r.place !== '-').map((r) => r.place);
  const owed = push.state === 'refused' && code === 'base_diverged' && (await readBaseFixDue(client, accountId, workItemId));
  return {
    state: push.state,
    code: push.state === 'refused' ? code : null,
    sentence: publicChangeSentence(push.state, code, attempt.rows[0]?.runtime ?? null, [...new Set(paths)]) + mergeRoundSentence(owed, facts) + failureClassSentence(push, facts),
    repo: push.codeRepo,
    branch: push.branch,
    pr_number: push.prNumber,
    pr_url: push.prUrl,
    head_sha: push.headSha,
    actions: publicChangeActions(facts),
  };
}

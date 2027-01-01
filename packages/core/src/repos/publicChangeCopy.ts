/**
 * D#598 P1f-6a: the fixed words the Pipeline shows for a work item's change to its paired PUBLIC repository.
 * Every sentence is chosen from the stored state and refusal code; nothing here comes from a model, a repository or GitHub.
 * A code this file does not know reads as `PUBLIC_CHANGE_UNKNOWN_REFUSAL`, never as the raw code.
 */

/** The states the item view words today. The record also allows later states; the reader shows no block for those. */
export const PUBLIC_CHANGE_STATES = ['building', 'scanning', 'pushed', 'pr_opened', 'refused', 'pushed_pr_not_opened', 'no_public_change', 'pr_merged'] as const;
export type PublicChangeState = (typeof PUBLIC_CHANGE_STATES)[number];

export const PUBLIC_CHANGE_STATE_SENTENCE: Record<Exclude<PublicChangeState, 'refused'>, string> = {
  building: 'Building the public change',
  scanning: 'Scanning',
  pushed: 'Pushed',
  pr_opened: 'PR opened',
  pushed_pr_not_opened: 'Pushed, PR not opened',
  no_public_change: 'No public change',
  pr_merged: 'PR merged',
};

/** The reason after "Refused: ", per stored code: the push route's codes, then the worker's own (`retry_limit`, `pairing_off`, `hook_crashed`, `report_mismatch`). */
export const PUBLIC_CHANGE_REFUSAL_REASON: Readonly<Record<string, string>> = {
  bad_input: 'the change could not be read',
  private_read_failed: "the run's commits could not be read from the private repository",
  publish_branch_changed: 'the private branch holds a commit the cloud did not make, so it was not sent by itself; look at the branch, then press Try the push again to send it as it stands',
  publish_no_record: 'the cloud has no complete record of how the private branch got its newest commits, so they were not sent by themselves; look at the branch, then press Try the push again to send it as it stands',
  base_not_ancestor: 'the recorded start of the run is not an ancestor of its last commit',
  base_unavailable: "the run's last commit and the branch it is based on have no common starting point, so the change cannot be published from this build; retrying will not help, so close the item and start the change as a new one",
  base_not_on_parent: "the run started from a commit its parent no longer has (the parent was rewound), so its change cannot be told apart from the parent's dropped work; retrying will not help, so close the item and start the change as a new one",
  stack_base_unavailable: "the item this change is stacked on is closed, was merged into a branch other than the default branch, or could not be read; if it is closed or merged elsewhere, if reading it keeps failing, or once the push has been tried three times, close this item and start the change as a new one; otherwise try the push again",
  merge_in_change: "the change holds a merge that cannot be shown to carry only the finished work of the item it builds on or of the default branch (other work was merged, or the merge was edited by hand), so it cannot be told apart from work that is not merged yet; if the item it builds on has merged, try the push again; if it is refused the same way, close the item and start the change as a new one",
  base_not_on_default: "the run started from a commit that is not on the default branch, so its change cannot be told apart from work that is not merged yet; retrying will not help, so close the item and start the change as a new one",
  pairing_self: 'the public repository is this repository',
  pairing_changed: 'the pairing changed while the change was being prepared',
  pairing_off: 'the pairing is off',
  base_diverged: 'the public repository changed the same files since the build started',
  parent_not_on_default: 'the pull request this change was stacked on has merged, but the default branch of this repository does not show its work yet. The cloud moves this change onto that branch and publishes it when the branch is updated; if it already was and this stays, close this item and start the change again',
  no_changes: 'there was nothing to send',
  scan_refused: 'the scan found something that must not be public',
  // The words come from `privatePathChangeSentence`, which names the paths; this is the reason when no path is known.
  private_path_change: 'the change edits private-only paths, which the public repository never receives',
  scan_identity_mismatch: 'the scan did not check the change that was built',
  rule_files_not_private: 'the rule files are not private paths; add them to the private paths in the pairing',
  public_unavailable: 'the public repository could not be reached',
  public_tip_moved: 'the public repository moved on while the change was being prepared',
  app_not_installed: 'the GitHub App is not installed on the public repository',
  token_scope_mismatch: 'the access granted for the public repository was wrong',
  branch_exists: 'the branch already exists in the public repository',
  republish_tip_moved: 'public main moved, try again',
  public_branch_moved: 'the public branch was changed outside the cloud',
  republish_base_missing: 'the round had no signed base to rebuild the public change from',
  push_failed: 'the push to the public repository failed',
  unsafe_git_config: 'the git settings of the build were not safe to push from',
  pr_failed: 'the pull request could not be opened',
  retry_limit: 'the push has already been tried three times',
  hook_crashed: 'the publish step stopped before it finished',
  report_mismatch: 'the public repository did not match what was reported',
  // D#483 S5-b2c-4: a planned PR child whose build identity was refused when its change was published. The words are the launch rule's (`childLaunchSentence`), lower-cased for "Refused: ".
  child_orphaned: 'the item this planned PR belonged to was deleted',
  parent_closed: 'the item this planned PR belongs to is closed',
  respec_needs_approval: 'the Spec changed and needs approval again',
  key_not_in_approved_spec: 'this planned PR is no longer in the approved Spec',
  no_issue_link: 'the item this planned PR belongs to has no GitHub issue',
  not_found: 'the item could not be found',
  child_body_closing_keyword: 'the pull request text would have closed an issue, so nothing was sent',
};

/** The refusal entry that carries a failed private read's closed class (`rule_key`). */
export const PRIVATE_READ_REFUSAL_KIND = 'private_read';
/** Fixed words for the class, shown to an account owner or admin after the refusal sentence. A class not listed shows nothing. */
export const PRIVATE_READ_CLASS_SENTENCE: Readonly<Record<string, string>> = {
  auth_denied: 'The private repository refused the read (access denied).',
  not_found: 'The private repository did not have the commit.',
  object_check_failed: 'The commits came across but failed their integrity check.',
  other: 'The read failed for a reason that could not be classed.',
};

export const PUBLIC_CHANGE_UNKNOWN_REFUSAL = 'Refused: the change was not sent';

/** Added after a refusal on a run on the person's machine: that run has ended and cannot push again, so the way forward is a new build. */
export const PUBLIC_CHANGE_RUNNER_HINT = 'Use Build again to try once more.';

/** The refusal entry kind the push scan gives a changed path that is on the repository's private (overlay) list. */
export const OVERLAY_PATH_REFUSAL_KIND = 'overlay_path';
const MAX_SHOWN_PATHS = 5;

/**
 * The card's sentence for a change that edits private-only paths. It names the PATHS (never their contents) and says what to change: a Build again would
 * rebuild the same file set and be refused the same way, so unlike the other refusals it carries no "Build again" hint.
 */
export function privatePathChangeSentence(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_SHOWN_PATHS).join(', ');
  const more = paths.length > MAX_SHOWN_PATHS ? ` and ${paths.length - MAX_SHOWN_PATHS} more` : '';
  const which = paths.length === 0 ? '' : ` (${shown}${more})`;
  return `Refused: the change edits private-only paths${which}, which the public repository never receives. Take them out of the Spec's file list and build the change without them, or make that edit in the private repository by hand. The other checks run once the private paths are gone.`;
}

/** The refusal entry of a key shape: its `rule_key` is the shape's name, which anyone may see (unlike a private rule's). */
export const KEY_REFUSAL_KIND = 'secret_shaped';

/** What a person does about a key, said after the places. */
export const KEY_ADVICE = 'Take the value out; a made-up one in a test is put together from parts.';

/**
 * Where the scan's hits are, as a card says it: `path:line`, with the rule's name only for someone who may see it (a rule name can be a key of the private plan data).
 * A key shape's kind is said to everyone. Empty when nothing can be named. Never the matched value: none is stored.
 */
export function scanRefusalPlaces(refusals: ReadonlyArray<{ kind?: string; place: string; rule_key: string }>, showRules: boolean): string {
  const all = refusals.map((r) => {
    const place = r.place === '-' ? '' : r.place;
    const rule = r.kind === KEY_REFUSAL_KIND ? `looks like a key: ${r.rule_key}` : showRules ? r.rule_key : '';
    if (rule === '') return place;
    return place === '' ? rule : `${place} (${rule})`;
  });
  const named = [...new Set(all.filter((t) => t !== ''))];
  if (named.length === 0) return '';
  return `${named.slice(0, MAX_SHOWN_PATHS).join(', ')}${named.length > MAX_SHOWN_PATHS ? ` and ${named.length - MAX_SHOWN_PATHS} more` : ''}`;
}

/** What happens next for a change the scan refused, said after the places. */
export const SCAN_FIX_NEXT = {
  fixing: 'The app is fixing it now.',
  publishing: 'The fix round has finished and its change has not been published yet.',
  due: "One automatic fix round is still owed. It has not started, and it starts only when the item's review runs and its spending, round and approval limits allow it.",
  spendQuestion: 'No fix has started: the spending question on this item is still open. Answer it first.',
  person: 'A person is needed: the app will not try again by itself.',
} as const;

/**
 * The Needs a person sentence of an item halted because the scan refused its public change and nothing left to run will change that. It names each refusal by place
 * and rule key only; the matched value and the file's content are never stored, so they cannot be shown.
 */
export function publishScanHaltSentence(code: string, refusals: ReadonlyArray<{ kind?: string; place: string; rule_key: string }>, showRules = false): string {
  // Private paths have their own sentence: it names the paths, and it does not offer Build again, which would be refused the same way.
  if (code === 'private_path_change') return privatePathChangeSentence([...new Set(refusals.map((r) => r.place).filter((p) => p !== '' && p !== '-'))]);
  const reason = Object.hasOwn(PUBLIC_CHANGE_REFUSAL_REASON, code) ? PUBLIC_CHANGE_REFUSAL_REASON[code]! : 'the change was not sent';
  const places = scanRefusalPlaces(refusals, showRules);
  const where = places === '' ? '' : `: ${places}`;
  const advice = refusals.some((r) => r.kind === KEY_REFUSAL_KIND) ? `${KEY_ADVICE} ` : '';
  return `The public change was refused, so nothing was published and no further review or fix was started. Refused: ${reason}${where}. ${advice}If the item's pull request is still open, close it on GitHub, then press Build again.`;
}

/** The refusals a newer main can cure, so their card says what happens next (the worker's `wakeRetry` retries the same two). */
export const NEWER_MAIN_REFUSALS: readonly string[] = ['base_diverged', 'public_tip_moved'];

/**
 * What to do next on the card of a sandbox build refused for one of those. The one automatic push is promised only while it can still come (`blocked` is what
 * the wake's own check, publishWakeCheck.ts, says against it); after it, the card says when it was made and promises nothing. `pushes` is how many of the three push attempts were made; `autoAt` is when the latest one, made with nobody
 * pressing, ended. Only for the refused item's card, never inside another sentence.
 */
export function publicChangeNextStep(f: { code: string; pushes: number; autoAt: Date | null; stacked: boolean; blocked?: string | null }): string {
  if (f.blocked === 'closed') return '';
  if (f.blocked === 'stopped') return 'This item is stopped, so the cloud does not push it by itself';
  if (f.blocked === 'taken_over') return 'A person has taken the branch over, so the cloud does not push it';
  if (f.blocked === 'conflict') return 'The branch and main now conflict, so the cloud does not push by itself. Press Try the push again: that asks for the round that merges main, and the card then says how to run it';
  const close ='close this item and start the change as a new one';
  const press = f.pushes < 3 ? `Press Try the push again, or ${close}` : `The push has been tried three times, so ${close}`;
  if (f.autoAt !== null) return `The cloud tried once more by itself at ${f.autoAt.toISOString().slice(0, 16).replace('T', ' ')} UTC and was refused again. ${press}`;
  if (f.blocked === 'branch_changed') return `The branch has changed since the build, so the cloud does not push by itself. ${press}`;
  if (f.pushes === 1 && !f.stacked && !f.blocked) return `The public and the private copy don't match right now. The cloud tries once more by itself as soon as the default branch of this repository holds those public changes. If this stays, ${press.charAt(0).toLowerCase()}${press.slice(1)}`;
  return press;
}

/**
 * The card of an OPEN public pull request whose update a moved main refused (refusedUpdate.ts): the fix is not on it, and what happens next. `blocked` is what the
 * wake's own check says against an automatic attempt (null: one can still come; `conflict`: the last one found the branch and main conflicting).
 */
export function refusedUpdateSentence(blocked: string | null): string {
  const said = 'The fix has not reached the public pull request: the main branch had moved on.';
  const press = 'Press Try the push again.';
  if (blocked === null) return `${said} The cloud pushes it by itself once the default branch of this repository holds the public changes and no run is going on this item. You can also press Try the push again.`;
  if (blocked === 'closed') return said;
  if (blocked === 'stopped') return `${said} This item is stopped, so the cloud does not push it by itself. ${press}`;
  if (blocked === 'taken_over') return `${said} A person has taken the branch over, so the cloud does not push it.`;
  if (blocked === 'attempts') return `${said} The cloud tried three times by itself. ${press}`;
  if (blocked === 'nothing_new') return `${said} The default branch of this repository has nothing new since the cloud last tried, so nothing was sent. Bring the public changes into it, then press Try the push again.`;
  if (blocked === 'conflict') return `${said} The branch and main now conflict, so the cloud does not push by itself. ${press}`;
  if (blocked === 'branch_changed') return `${said} The branch has changed since the build, so the cloud does not push by itself. ${press}`;
  return `${said} The cloud does not push it by itself. ${press}`;
}

/**
 * Codes whose reason says retrying will not help (close the item and start the change again). A card that adds "press Request changes" after one of these would contradict itself,
 * so the republish-failed sentence ends on the reason alone for them.
 */
export const PUBLIC_CHANGE_TERMINAL_CODES: readonly string[] = ['base_unavailable', 'base_not_on_parent', 'base_not_on_default'];
/** Codes left out of the republish-failed lookup: `private_path_change` has its own sentence naming paths, and `stack_base_unavailable` says both "close" and "try again", so it keeps the generic sentence. */
const REPUBLISH_REASON_EXCLUDED: readonly string[] = ['private_path_change', 'stack_base_unavailable'];
/** The fixed reason words for a stored attempt code on the republish-failed card, or null (unknown or excluded code: the generic sentence stays). */
export function republishFailedReason(code: string | null | undefined): { text: string; terminal: boolean } | null {
  if (code == null || !Object.hasOwn(PUBLIC_CHANGE_REFUSAL_REASON, code) || REPUBLISH_REASON_EXCLUDED.includes(code)) return null;
  return { text: PUBLIC_CHANGE_REFUSAL_REASON[code]!, terminal: PUBLIC_CHANGE_TERMINAL_CODES.includes(code) };
}

export function publicChangeSentence(state: PublicChangeState, code: string | null, runtime: string | null = null, paths: readonly string[] = []): string {
  if (state !== 'refused') return PUBLIC_CHANGE_STATE_SENTENCE[state];
  if (code === 'private_path_change') return privatePathChangeSentence(paths);
  if (code === null || !Object.hasOwn(PUBLIC_CHANGE_REFUSAL_REASON, code)) return PUBLIC_CHANGE_UNKNOWN_REFUSAL;
  const base = `Refused: ${PUBLIC_CHANGE_REFUSAL_REASON[code]}`;
  return runtime === 'runner' && code !== 'retry_limit' ? `${base}. ${PUBLIC_CHANGE_RUNNER_HINT}` : base;
}

export const isPublicChangeState = (s: string): s is PublicChangeState => (PUBLIC_CHANGE_STATES as readonly string[]).includes(s);

import { protectedFileReason } from '../src/work-items/driverEvents.js';
import { blockingReasons } from '../src/work-items/mergeReadiness.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SILENT_MS, STALE_WAIT_MS, STALL_ACTION_LABELS, STALL_STAGES, TRANSIENT_GATE_REASONS, DEQUEUED_SENTENCE, classifyStall, stallActionLabel, type StallFacts } from '../src/work-items/stalled.js';

/**
 * R6: the pure half of the stalled-items list. Every kind of evidence, and every reason NOT to list an item (something is running, a question is open, a
 * request is in flight, the item is halted, it is waiting for a person by design). The database half, with real rows and the route, is
 * packages/api/test/stalled-items.test.ts.
 */
const NOW = new Date('2026-10-25T20:00:00.000Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const MIN = 60_000;

function facts(over: Partial<StallFacts> = {}): StallFacts {
  return { stage: 'pr_opened', halted: false, liveRun: false, pendingRequest: false, waitingAsk: false, last: null, lastActivity: ago(5 * MIN), now: NOW, ...over };
}
const last = (kind: string, code: string | null = null, reasons: string[] = [], ageMs = 10 * MIN) => ({ kind, code, reasons, at: ago(ageMs) });

describe('R6: what counts as stalled', () => {
  it('a review that stopped because a reviewer could not start (live: the runner daily limit, cloud#673) is stalled, and says why', () => {
    const s = classifyStall(facts({ last: last('stopped', 'not_started_runner_daily_limit') }));
    expect(s).toMatchObject({ code: 'stopped' });
    expect(s!.why).toContain('daily limit');
  });

  it('a build refused because its job is too large to send is stalled, and the card says the job is too large and what to shrink', () => {
    const s = classifyStall(facts({ stage: 'spec_ready', last: last('build_refused', 'job_too_large') }));
    expect(s).toMatchObject({ code: 'refused' });
    expect(s!.why).toContain('too large to send');
    expect(s!.why).toContain("file list");
    expect(s!.why).not.toContain('job_too_large');
  });

  it('an older stop that names the role instead of a reason still reads as a sentence', () => {
    const s = classifyStall(facts({ last: last('stopped', 'not_started_security_reviewer') }));
    expect(s!.why).toBe("A reviewer couldn't start (security reviewer), so the review stopped before it could finish.");
  });

  it('a merge gate answer that ended before the pull request could pass (live: draft, checks not green, public copy not open) is stalled', () => {
    const s = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['pr_draft', 'local_review_not_enabled', 'ci_not_green', 'public_pr_not_open']) }));
    expect(s).toMatchObject({ code: 'gate_not_ready' });
    expect(s!.why).toContain('pr draft, ci not green, public pr not open');
  });

  it('a merge held on a runner check is listed with its reason and way out, also with automatic merge off', () => {
    for (const code of ['check_failed', 'check_failed_old_runner', 'check_not_run']) {
      const s = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['auto_merge_not_allowed', code]) }));
      expect(s).toMatchObject({ code: 'gate_not_ready' });
      expect(s!.why).toContain('The app holds the merge');
      expect(s!.why).toContain('merge it yourself on GitHub');
    }
  });

  it('D#694 B5: a pull request the merge queue of GitHub holds (the newest fact is merge_enqueued) is not silent, however long the queue takes', () => {
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_enqueued', 'queue', [], 3 * 60 * MIN), lastActivity: ago(3 * 60 * MIN) }))).toBeNull();
  });

  it('D#694 B6-3: queued to merge is active work even when other facts followed the enqueue; the age bound is B6-4\'s', () => {
    expect(classifyStall(facts({ stage: 'review_passed', queued: true, last: last('review_status', 'posted', [], 5 * 60 * MIN), lastActivity: ago(5 * 60 * MIN) }))).toBeNull();
  });

  it('queued over a day and the press answered that the pull request is not open: the row offers no press', () => {
    const s = classifyStall(facts({ stage: 'review_passed', queued: true, enqueuedAt: ago(25 * 60 * MIN), last: last('merge_gate', 'pr_not_open', [], MIN), lastActivity: ago(MIN) }));
    expect(s).toMatchObject({ code: 'wait_stale', noPress: true });
    expect(s!.why).toContain('already merged or closed');
  });

  it('D#694 B6-3: a removal nothing answered is stalled at once when a person made it, and after the stale-wait time when GitHub did (its retry is due)', () => {
    const person = classifyStall(facts({ stage: 'review_passed', last: last('merge_dequeued', 'manual', ['actor_user'], MIN) }));
    expect(person).toMatchObject({ code: 'dequeued', why: DEQUEUED_SENTENCE });
    // D#694 B6-5: your own removal from the card is a person's too: stalled at once, because nothing queues it again but you.
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_dequeued', 'manual', ['actor_you'], MIN) }))).toMatchObject({ code: 'dequeued' });
    expect(DEQUEUED_SENTENCE).toBe("GitHub's merge queue removed this pull request and it has not been put back in the queue.");
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_dequeued', 'ci_failure', ['actor_app'], MIN) }))).toBeNull();
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_dequeued', 'ci_failure', ['actor_app'], STALE_WAIT_MS + MIN) }))).toMatchObject({ code: 'dequeued' });
  });

  it('D#694 B6-3: the retry used up is handed over in fixed words, with no text from GitHub', () => {
    const s = classifyStall(facts({ stage: 'needs_human', last: last('escalated', 'merge_queue_retry_used') }));
    expect(s).toMatchObject({ code: 'handed_over', why: "GitHub's merge queue removed this pull request again after the one automatic retry, so the pipeline stopped for a person." });
  });

  it('D#694 B5: a merge queue state that could not be read is a stop that asks to try again, in its own words', () => {
    const s = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['merge_queue_unreadable']) }));
    expect(s).toMatchObject({ code: 'gate_not_ready' });
    expect(s!.why).toContain("GitHub's merge queue state could not be read; try again or merge by hand");
  });

  it('a gate answer that is really ready (only reasons no waiting clears) is not stalled: it is a pull request for a person to merge', () => {
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['local_review_not_enabled', 'local_reviews_passed_advisory']) }))).toBeNull();
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['auto_merge_not_allowed']) }))).toBeNull();
  });

  it.each([
    ['stopped', 'build_report_block_missing', /^The build's agent finished without the closing report.*before you press Build again\.$/],
    ['fix_round_failed', 'fix_report_block_missing', /^The fix round's agent finished without the closing report.*before you press Continue the review\.$/],
  ])("a run that ended with no report block (%s %s) shows the card's sentence, never the code", (kind, code, why) => {
    const s = classifyStall(facts({ stage: kind === 'stopped' ? 'in_progress' : 'changes_requested', last: last(kind, code) }));
    expect(s!.why).toMatch(why);
    expect(s!.why).not.toContain('report block missing');
  });

  it.each(['build_refused', 'fix_round_refused', 'fix_round_failed', 'resume_refused'])('the newest fact %s is a stop', (kind) => {
    expect(classifyStall(facts({ stage: 'spec_ready', last: last(kind, 'no_model') }))).toMatchObject({ code: 'refused' });
  });

  it('a parent whose Spec plans several pull requests is refused its own build (parent_splits) and the card says so in a fixed sentence, never the code', () => {
    const s = classifyStall(facts({ stage: 'spec_ready', last: last('build_refused', 'parent_splits') }));
    expect(s).toMatchObject({ code: 'refused' });
    expect(s!.why).toBe('This Spec is split into several pull requests, so this item is not built itself. Each planned pull request is built as its own item once the Spec is approved.');
  });

  it('a parent that already has planned pull requests is refused a build of its own (parent_has_children) with a fixed sentence, never the code', () => {
    const s = classifyStall(facts({ stage: 'spec_ready', last: last('build_refused', 'parent_has_children') }));
    expect(s).toMatchObject({ code: 'refused' });
    expect(s!.why).toBe('This item still has planned pull requests in progress, so the new Spec does not build it. They stay as they are: decide what happens to them, then start the work again.');
  });

  it('an answer to the public-branch request that finds the fix rounds used up says so and what to do', () => {
    const s = classifyStall(facts({ stage: 'needs_human', last: last('stopped', 'branch_answer_rounds_used') }));
    expect(s).not.toBeNull();
    expect(s!.why).toContain('fix rounds are used up');
    expect(s!.why).toContain('Keep their version');
  });

  it('an escalation to a person is a stop, in words', () => {
    const s = classifyStall(facts({ stage: 'needs_human', last: last('escalated', 'max_fix_rounds') }));
    expect(s).toMatchObject({ code: 'handed_over' });
    expect(s!.why).toContain('fix rounds');
  });

  it('a needs-a-person item with no fact at all is still a stop whose workflow ended', () => {
    expect(classifyStall(facts({ stage: 'needs_human' }))).toMatchObject({ code: 'needs_person' });
  });

  it('a wait that is not being refreshed any more is stalled; a fresh one is a workflow (or the sweep) still looking', () => {
    expect(classifyStall(facts({ stage: 'spec_ready', last: last('stage_waiting', 'waiting_for_build_slot_repo', [], STALE_WAIT_MS + MIN) }))).toMatchObject({ code: 'wait_stale' });
    expect(classifyStall(facts({ stage: 'spec_ready', last: last('stage_waiting', 'waiting_for_build_slot_repo', [], STALE_WAIT_MS - MIN) }))).toBeNull();
  });

  it('silence longer than the longest silent wait (the two-hour CI wait) is stalled; shorter is a workflow waiting for checks', () => {
    expect(classifyStall(facts({ last: last('review_started'), lastActivity: ago(SILENT_MS + MIN) }))).toMatchObject({ code: 'silent' });
    expect(classifyStall(facts({ last: last('review_started'), lastActivity: ago(SILENT_MS - MIN) }))).toBeNull();
    // CI waits up to two hours; the silence bound must clear it.
    expect(SILENT_MS).toBeGreaterThan(2 * 60 * MIN);
  });

  it('a merge gate answer that is a fine place to sit is never silence, however old: ready for a person, merge handed to the runner, a merge order waiting', () => {
    const aged = SILENT_MS + 60 * MIN;
    for (const [code, reasons] of [['ready_human_merges', ['local_review_not_enabled']], ['merge_queue_waiting', []], ['ready_human_merges', ['auto_merge_not_allowed']]] as const) {
      expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', code, [...reasons], aged), lastActivity: ago(aged) }))).toBeNull();
    }
    // An order handed to the runner is a wait only as long as an order lasts.
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'merge_delegated', [], 90 * MIN), lastActivity: ago(90 * MIN) }))).toBeNull();
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'merge_delegated', [], aged), lastActivity: ago(aged) }))).toMatchObject({ code: 'wait_stale' });
    // The transient answer is still a stop at any age.
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['ci_not_green'], aged), lastActivity: ago(aged) }))).toMatchObject({ code: 'gate_not_ready' });
  });

  it('a paired item\'s stop names the public pull request the gate judged; an unpaired item\'s words are unchanged', () => {
    const aged = 61 * MIN;
    const base = { stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['ci_not_green'], aged), lastActivity: ago(aged) };
    expect(classifyStall(facts({ ...base, judgedPr: 826 }))!.why).toContain('The merge check ran on public pull request #826 before it was ready (');
    expect(classifyStall(facts(base))!.why).toContain('The merge check ran before the pull request was ready (');
  });

  it('names the protected file of a stop, a long path by the file name, and never reads the note as a reason of its own', () => {
    const why = (path: string) => classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['protected_file_outside_spec', protectedFileReason(path)], 600), lastActivity: ago(600) }))!.why;
    expect(why('docs/CLAUDE.md')).toContain("CLAUDE.md, AGENTS.md, .claude), so a person has to merge it: docs/CLAUDE.md");
    expect(why(`packages/${'very-long-folder-name/'.repeat(4)}AGENTS.md`)).toContain('so a person has to merge it: AGENTS.md');
    expect(why('docs/CLAUDE.md')).not.toContain('file_');
    // A reason that starts like the note but is one of the gate's own: it keeps its words and names no file.
    const incomplete = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['file_list_incomplete'], 600), lastActivity: ago(600) }))!.why;
    expect(incomplete).toContain('list of changed files');
    expect(incomplete).not.toContain('listncomplete');
    // Both stops on one change: two reasons block, two sentences, and the file is named once.
    const both = ['protected_file_outside_spec', 'file_list_incomplete', protectedFileReason('.claude/a.md')];
    expect(blockingReasons(both)).toEqual(['protected_file_outside_spec', 'file_list_incomplete']);
    const two = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', both, 600), lastActivity: ago(600) }))!.why;
    expect(two).toContain('a person has to merge it: .claude/a.md');
    expect(two).toContain('list of changed files');
    expect(two).not.toContain('listncomplete');
    expect(protectedFileReason(`a/${'x'.repeat(200)}`)).toMatch(/^file__[a-z0-9_]{1,58}$/);
    expect(blockingReasons(['protected_file_outside_spec', protectedFileReason('.claude/a.md')])).toEqual(['protected_file_outside_spec']);
  });

  it('live bug 138: an unrecorded or unreviewed public head is a stop for a person, worded like the card, never "not asked again"', () => {
    const aged = 61 * MIN;
    for (const reason of ['public_head_unrecorded', 'public_head_not_reviewed']) {
      const s = classifyStall(facts({ stage: 'review_passed', judgedPr: 839, last: last('merge_gate', 'ready_human_merges', [reason], aged), lastActivity: ago(aged) }));
      expect(s).toMatchObject({ code: 'gate_not_ready' });
      expect(s!.why).toContain('A person has to merge public pull request #839 on GitHub.');
      expect(s!.why).not.toContain('not asked again');
      expect(s!.why).not.toMatch(/[_]/);
    }
    expect(classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['public_head_unrecorded'], aged), lastActivity: ago(aged) }))!.why).toContain('A person has to merge it on GitHub.');
    // The other waits say what to press, and promise nothing: the app asks again by itself for some answers and only for a few days.
    for (const age of [aged, 8 * 24 * 60 * MIN]) {
      const why = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['ci_not_green'], age), lastActivity: ago(age) }))!.why;
      expect(why).toContain('Press Check the merge to ask again.');
      expect(why).not.toMatch(/not asked again|by itself|asks again/);
    }
  });

  it('D#483 S5-j2a1: an item that gave up waiting on a busy repository is on the stalled list, with its own words, and is a transient answer the gate may be asked again on', () => {
    const aged = 61 * MIN;
    const s = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['merge_repo_busy'], aged), lastActivity: ago(aged) }));
    expect(s).toMatchObject({ code: 'gate_not_ready' });
    expect(s!.why).toContain('another merge on this repository was still finishing');
    expect(TRANSIENT_GATE_REASONS).toContain('merge_repo_busy');
  });

  it('D#483 S5-j2a2: an unreadable migration-order check is transient, and has words of its own on the stalled list', () => {
    const aged = 61 * MIN;
    const s = classifyStall(facts({ stage: 'review_passed', last: last('merge_gate', 'ready_human_merges', ['ordered_resource_unreadable'], aged), lastActivity: ago(aged) }));
    expect(s).toMatchObject({ code: 'gate_not_ready' });
    expect(s!.why).toContain('could not be checked');
    expect(TRANSIENT_GATE_REASONS).toContain('ordered_resource_unreadable');
  });

  it('a Spec ready feature waiting for its Approve is not stalled, however long it waits: a person is the next step by design', () => {
    expect(classifyStall(facts({ stage: 'spec_ready', last: null, lastActivity: ago(30 * 24 * 60 * MIN) }))).toBeNull();
  });

  it.each([
    ['an agent is working on it', { liveRun: true }],
    ['a question is waiting for an answer', { waitingAsk: true }],
    ['a request of a person is in flight', { pendingRequest: true }],
    ['the item was halted', { halted: true }],
  ] as const)('not stalled while %s, whatever the newest fact says', (_why, over) => {
    expect(classifyStall(facts({ ...over, last: last('stopped', 'not_started_runner_daily_limit') }))).toBeNull();
  });

  it('the stop that is only "waiting on an answer" is the ask, not a stall', () => {
    expect(classifyStall(facts({ last: last('stopped', 'waiting_on_answer') }))).toBeNull();
  });

  it('terminal and early stages are never listed', () => {
    for (const stage of ['triaged', 'discussing', 'merged', 'closed', 'closed_unmerged']) expect(classifyStall(facts({ stage, last: last('stopped', 'x') }))).toBeNull();
  });
});

describe('R6: the action is the card\'s top button', () => {
  const base = { discussionId: 'd', kind: 'small', hasSpec: true, noVerdictHold: false };

  it('names the same button the Pipeline app draws at each stage', () => {
    const src = readFileSync(new URL('../../../apps/workspace/apps/pipeline/pipeline-actions.js', import.meta.url), 'utf8');
    const block = /export const LABELS = \{([^}]*)\}/.exec(src)![1]!;
    // Spec ready's label is the app's APPROVE_BUILD_LABEL constant; the others are written in the table.
    expect(block).toContain('spec_ready: APPROVE_BUILD_LABEL');
    expect(src).toContain(`APPROVE_BUILD_LABEL = "${STALL_ACTION_LABELS.spec_ready}"`);
    for (const [stage, label] of Object.entries(STALL_ACTION_LABELS)) if (stage !== 'spec_ready') expect(block).toContain(`${stage}: "${label}"`);
    for (const stage of ['spec_ready', 'in_progress', 'pr_opened', 'changes_requested', 'review_passed']) expect(stallActionLabel(stage, base)).toBe(STALL_ACTION_LABELS[stage]);
  });

  it('at Needs a person it is the stage driver\'s own choice: Build again, or the review when a reviewer kept ending without a verdict', () => {
    expect(stallActionLabel('needs_human', base)).toBe('Build again');
    expect(stallActionLabel('needs_human', { ...base, noVerdictHold: true })).toBe('Continue the review');
  });

  it('at Needs a person with the pull request still open Build again is a dead end (the rebuild stops at the open pull request): the row offers no press and the card names Request changes', () => {
    expect(stallActionLabel('needs_human', { ...base, prOpen: true })).toBeNull();
    // The review hold still re-enters the review, which works with the pull request open; a closed or absent pull request still builds again.
    expect(stallActionLabel('needs_human', { ...base, prOpen: true, noVerdictHold: true })).toBe('Continue the review');
    expect(stallActionLabel('needs_human', { ...base, prOpen: false })).toBe('Build again');
    // Only Needs a person is affected: the pull request stages keep their labels.
    expect(stallActionLabel('pr_opened', { ...base, prOpen: true })).toBe(STALL_ACTION_LABELS.pr_opened);
  });

  it('is null where the driver cannot advance (no Spec to build from), so the row offers nothing it would refuse', () => {
    expect(stallActionLabel('needs_human', { ...base, hasSpec: false })).toBeNull();
    expect(stallActionLabel('pr_opened', { ...base, hasSpec: false })).toBeNull();
    expect(stallActionLabel('spec_ready', { ...base, kind: 'question' })).toBeNull();
  });

  it('every stage the list reads is one the driver\'s table knows or is the labelled Needs a person', () => {
    for (const stage of STALL_STAGES) expect(stage === 'needs_human' || STALL_ACTION_LABELS[stage] !== undefined).toBe(true);
    expect(TRANSIENT_GATE_REASONS).toContain('public_pr_not_open');
  });
});

describe('a reviewer that could not run the tests: the sentence names the button this stage draws', () => {
  const words = (stage: string) => classifyStall(facts({ stage, last: last('stopped', 'reviewer_environment', ['acceptance_tester']) }))!.why;
  it.each(['pr_opened', 'changes_requested', 'review_passed', 'needs_human'])('at %s', (stage) => {
    // At Needs a person the stage is held for the review, which is the one way such a stop happens there.
    const button = stallActionLabel(stage, { discussionId: 'd', kind: 'feature', hasSpec: true, noVerdictHold: stage === 'needs_human' })!;
    expect(words(stage)).toContain(`press ${button}: that reviewer starts again`);
    for (const other of ['Approve and review', 'Continue the review', 'Check the merge']) if (other !== button) expect(words(stage)).not.toContain(other);
  });
});

describe('a reviewer could not verify, and the checks did not stand in: the card says why', () => {
  const why = (reasons: string[]) => classifyStall(facts({ stage: 'needs_human', last: last('escalated', 'reviewer_unverifiable', reasons) }))!.why;
  it('a private copy', () => {
    expect(why(['acceptance_tester', 'ci_private_copy'])).toContain('nothing has tested this: it is not a pass');
    expect(why(['acceptance_tester', 'ci_private_copy'])).toContain('Press Continue the review to read the checks again');
  });
  it('a skipped check', () => expect(why(['acceptance_tester', 'ci_no_cover'])).toContain('do not show that the tests for this change ran'));
  it('neither: the sentence is as before', () => expect(why(['code_reviewer'])).toBe('A reviewer could not check some of the criteria in its environment.'));
});

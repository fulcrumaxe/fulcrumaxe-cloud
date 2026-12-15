import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONFLICT_ROUNDS_MAX, CONFLICT_ROUND_UNAVAILABLE, CONFLICT_ROUND_UNAVAILABLE_SENTENCE, conflictRoundUnavailable, type ConflictRoundFacts } from '../src/work-items/conflictRound.js';
import { STOP_WORDS } from '../src/work-items/stalled.js';

const base = (over: Partial<ConflictRoundFacts> = {}): ConflictRoundFacts => ({
  gate: { seq: 5, code: 'ready_human_merges', reasons: ['merge_conflict'] },
  headPushedAfterGate: false,
  roundsUsed: 0,
  openRound: false,
  queueEntryLive: false,
  runnerLocal: false,
  paired: null,
  ...over,
});

describe('conflictRoundUnavailable (bug 132: Check the merge never says started when no update round can start)', () => {
  it('the update rounds are used up: refused', () => {
    expect(conflictRoundUnavailable(base({ roundsUsed: CONFLICT_ROUNDS_MAX }))).toBe(true);
  });

  it('a round is left and the item is unpaired: a round can start, so the press is allowed (mutation: the bound test)', () => {
    expect(conflictRoundUnavailable(base({ roundsUsed: CONFLICT_ROUNDS_MAX - 1 }))).toBe(false);
  });

  it('a paired item whose public copy is open, the cloud\'s own and pr_opened can start a round, with every fix round used up (fix rounds are not update rounds)', () => {
    expect(conflictRoundUnavailable(base({ paired: { open: true, managed: false, state: 'pr_opened' } }))).toBe(false);
  });

  it.each([
    ['no open public pull request', { open: false, managed: false, state: null }],
    ['a copy a person took over', { open: true, managed: true, state: 'managed_by_person' }],
    ['a pr_opened copy a person took over (managed_by_person_at set)', { open: true, managed: true, state: 'pr_opened' }],
    ['a copy mid-update', { open: true, managed: false, state: 'updating' }],
  ])('a paired item with %s cannot start a round: refused (conflict_public_copy is not widened)', (_n, paired) => {
    expect(conflictRoundUnavailable(base({ paired }))).toBe(true);
  });

  it('only a conflict answer counts: another gate reason, another code or no answer is never refused here', () => {
    expect(conflictRoundUnavailable(base({ roundsUsed: 9, gate: { seq: 1, code: 'ready_human_merges', reasons: ['ci_not_green'] } }))).toBe(false);
    expect(conflictRoundUnavailable(base({ roundsUsed: 9, gate: { seq: 1, code: 'merged', reasons: ['merge_conflict'] } }))).toBe(false);
    expect(conflictRoundUnavailable(base({ roundsUsed: 9, gate: null }))).toBe(false);
  });

  it.each([
    ['a head pushed since the answer', { headPushedAfterGate: true }],
    ['a round still open', { openRound: true }],
    ['a live merge-queue entry', { queueEntryLive: true }],
    ['a runner_local repository (its round starts from the runner\'s own verdict)', { runnerLocal: true }],
  ])('%s: the gate is asked afresh, never refused', (_n, over) => {
    expect(conflictRoundUnavailable(base({ roundsUsed: 9, ...over }))).toBe(false);
  });

  it('the code has its card sentence, and the pipeline app\'s copy says the same words', () => {
    expect(STOP_WORDS[CONFLICT_ROUND_UNAVAILABLE]).toBe(CONFLICT_ROUND_UNAVAILABLE_SENTENCE);
    const app = readFileSync(new URL('../../../apps/workspace/apps/pipeline/pipeline-actions.js', import.meta.url), 'utf8');
    expect(app).toContain(CONFLICT_ROUND_UNAVAILABLE_SENTENCE);
    expect(app).toContain(`"${CONFLICT_ROUND_UNAVAILABLE}"`);
  });
});

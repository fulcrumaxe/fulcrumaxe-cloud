import { describe, expect, it } from 'vitest';
import { reviewerUnverifiableSentence } from '../src/work-items/activity.js';

describe('reviewerUnverifiableSentence', () => {
  it('one criterion: names the reviewer, the criterion and why, and says nothing was sent back to the builder', () => {
    const s = reviewerUnverifiableSentence(['acceptance_tester'], [{ criterion: 'AC4', reason: 'the test is skipped here' }]);
    expect(s).toBe('The acceptance tester could not verify this criterion where it ran, so no changes were requested and nothing was sent back to the builder. A person needs to verify it, then merge or close the pull request on GitHub:\n1. AC4 (could not verify because: the test is skipped here)');
  });

  it('several criteria: numbered, in order; a criterion with no reason has no "because"', () => {
    const s = reviewerUnverifiableSentence(['acceptance_tester'], [{ criterion: 'A', reason: 'r1' }, { criterion: 'B', reason: '' }])!;
    expect(s).toContain('these criteria');
    expect(s.split('\n').slice(1)).toEqual(['1. A (could not verify because: r1)', '2. B']);
  });

  it('is bounded: ten long items stay within the cap', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ criterion: `c${i}${'x'.repeat(500)}`, reason: 'y'.repeat(500) }));
    expect(reviewerUnverifiableSentence(['acceptance_tester'], items)!.length).toBeLessThanOrEqual(3500);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])('a reviewer code that is the object property "%s" is not a reviewer: null', (key) => {
    expect(reviewerUnverifiableSentence([key], [{ criterion: 'A', reason: 'r' }])).toBeNull();
  });

  it.each([undefined, null, [], 'AC4', [{ reason: 'x' }], [{ criterion: 3 }], {}])('a stored value with no usable item (%j) says there is no list that can be read', (stored) => {
    expect(reviewerUnverifiableSentence(['code_reviewer', 'list_unread'], stored)).toBe('The code reviewer could not check something and gave no list of it that can be read, so no changes were requested and nothing was sent back to the builder. A person needs to check the change, then merge or close the pull request on GitHub.');
  });

  it('no reasons: null', () => {
    expect(reviewerUnverifiableSentence([], [{ criterion: 'A', reason: 'r' }])).toBeNull();
  });
});

describe('the activity notice says why the checks did not stand in', () => {
  const items = [{ criterion: 'AC1', reason: 'no browser' }];
  it('a private copy, a check that did not run, and neither', () => {
    expect(reviewerUnverifiableSentence(['acceptance_tester', 'ci_private_copy'], items)).toContain('nothing has tested this: it is not a pass. The change to merge is the public pull request');
    expect(reviewerUnverifiableSentence(['acceptance_tester', 'ci_no_cover'], items)).toContain('do not show that the tests for this change ran');
    expect(reviewerUnverifiableSentence(['acceptance_tester'], items)).not.toContain('not a pass');
  });
});

describe('the card names every reviewer that could not check', () => {
  const items = [{ criterion: 'AC1', reason: 'no browser' }];
  const differing = 'The code reviewer also gave two different verdicts in this review. Nothing listed here covers that: check the change itself too.';
  const unlisted = 'The security reviewer also could not check something, and it is not listed here. Check the change for that too.';
  it('beside the list, before it, so a long list cannot cut it', () => {
    const reasons = ['acceptance_tester', 'code_reviewer', 'security_reviewer', 'code_reviewer_differs', 'verdicts_differ'];
    const s = reviewerUnverifiableSentence(reasons, items)!;
    expect(s.split('\n').slice(1)).toEqual([differing, unlisted, '1. AC1 (could not verify because: no browser)']);
    const long = Array.from({ length: 10 }, (_, i) => ({ criterion: `c${i}${'x'.repeat(500)}`, reason: 'y'.repeat(500) }));
    expect(reviewerUnverifiableSentence(reasons, long)).toContain(`${differing}\n${unlisted}`);
  });

  it('where the shown run has no list, or differs itself', () => {
    expect(reviewerUnverifiableSentence(['acceptance_tester', 'security_reviewer'], undefined)).toContain(unlisted);
    const s = reviewerUnverifiableSentence(['code_reviewer', 'security_reviewer', 'code_reviewer_differs', 'verdicts_differ'], undefined)!;
    expect(s.startsWith('The code reviewer gave two different verdicts in one review')).toBe(true);
    expect(s).toContain(unlisted);
  });
});

describe('entries of the list that cannot be read', () => {
  it('are counted, not dropped in silence', () => {
    const one = reviewerUnverifiableSentence(['acceptance_tester'], [{ criterion: 'A', reason: 'r' }, { reason: 'no criterion' }])!;
    expect(one.split('\n').slice(1)).toEqual(['One entry of the list could not be read.', '1. A (could not verify because: r)']);
    expect(one).toContain('verify them');
    expect(reviewerUnverifiableSentence(['acceptance_tester'], [{ criterion: 'A', reason: '' }, 3, null])).toContain('2 entries of the list could not be read.');
  });

  it('says how many readable entries past the tenth are not shown, before the list', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ criterion: `C${i + 1}`, reason: '' }));
    expect(reviewerUnverifiableSentence(['acceptance_tester'], many(10))).not.toContain('not shown here');
    expect(reviewerUnverifiableSentence(['acceptance_tester'], many(11))!.split('\n').slice(1, 3)).toEqual(['One more entry is on the list and not shown here.', '1. C1']);
    const both = reviewerUnverifiableSentence(['acceptance_tester'], [...many(13), 7])!;
    expect(both.split('\n').slice(1, 4)).toEqual(['One entry of the list could not be read.', '3 more entries are on the list and not shown here.', '1. C1']);
  });
});

import { describe, expect, it } from 'vitest';
import { classifyStall, type StallFacts } from '../src/work-items/stalled.js';

const NOW = new Date('2027-01-01T12:00:00Z');
const facts = (stage: string): StallFacts => ({
  now: NOW,
  stage,
  halted: false,
  liveRun: false,
  pendingRequest: false,
  waitingAsk: false,
  last: { kind: 'stopped', code: 'review_rounds_used', reasons: [], at: NOW },
  lastActivity: NOW,
});

describe('a review that used up its rounds says so on the card', () => {
  it.each([
    ['pr_opened', 'Approve and review'],
    ['changes_requested', 'Continue the review'],
    ['review_passed', 'Check the merge'],
  ])('at %s it says what happened and names the button that stage shows', (stage, button) => {
    expect(classifyStall(facts(stage))).toMatchObject({
      code: 'stopped',
      why: `The review used up all its rounds for one start, so it stopped without building anything more that it could not review. Press ${button} to go on with new rounds.`,
    });
  });
});

import { describe, expect, it } from 'vitest';
import { classifyStall, MAIN_MOVED_SENTENCE, PRIVATE_BEHIND_SENTENCE, PRIVATE_BEHIND_WAIT_MS, type StallFacts } from '../src/work-items/stalled.js';

const NOW = new Date('2026-12-31T20:00:00.000Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

function stalled(mainRefused: StallFacts['mainRefused'], reasons = ['public_pr_not_open']) {
  return classifyStall({
    stage: 'review_passed',
    halted: false,
    liveRun: false,
    pendingRequest: false,
    waitingAsk: false,
    last: { kind: 'merge_gate', code: 'ready_human_merges', reasons, at: ago(60_000) },
    lastActivity: ago(60_000),
    now: NOW,
    mainRefused,
  });
}

describe('a first public push refused because public main is ahead of private main', () => {
  it('waits while the cloud can still push by itself', () => {
    expect(stalled({ at: ago(PRIVATE_BEHIND_WAIT_MS - 1000), selfPush: true })).toBeNull();
  });
  it('after the wait, says that the private repository is behind', () => {
    expect(stalled({ at: ago(PRIVATE_BEHIND_WAIT_MS), selfPush: true })).toMatchObject({ code: 'gate_not_ready', why: PRIVATE_BEHIND_SENTENCE });
  });
  it('does not wait, or promise anything, when the cloud will not push by itself', () => {
    expect(stalled({ at: ago(1000), selfPush: false })).toMatchObject({ why: MAIN_MOVED_SENTENCE });
  });
  it('leaves every other missing public pull request as it was', () => {
    expect(stalled(null)!.why).toContain('public pr not open');
  });
});

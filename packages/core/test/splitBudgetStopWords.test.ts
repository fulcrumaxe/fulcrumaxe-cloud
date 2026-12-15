import { expect, it } from 'vitest';
import { SPLIT_BUDGET_SHORT_CODE } from '../src/work-items/driverEvents.js';
import { classifyStall, type StallFacts } from '../src/work-items/stalled.js';

// Live bug 141: the fact a split parent waits on the account's budget with is a `stopped` row; the stall list must word it, never show its code.
it('a newest split_envelope_short stop reads as a wait sentence, not as "The pipeline stopped (...)"', () => {
  const facts: StallFacts = {
    stage: 'spec_ready',
    halted: false,
    liveRun: false,
    pendingRequest: false,
    waitingAsk: false,
    last: { kind: 'stopped', code: SPLIT_BUDGET_SHORT_CODE, reasons: [], at: new Date(0) },
    lastActivity: new Date(0),
    now: new Date(60 * 60_000),
  };
  const why = classifyStall(facts)!.why;
  expect(why).toContain("Waiting for the account's budget");
  expect(why).not.toContain('split envelope short');
});

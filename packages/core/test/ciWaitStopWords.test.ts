import { describe, expect, it } from 'vitest';
import { assertDriverEvent, ciWaitStopReasons, decodeCheckName, encodeCheckName } from '../src/work-items/driverEvents.js';
import { ciWaitTimeoutWords, classifyStall, STOP_WORDS, type StallFacts } from '../src/work-items/stalled.js';

const stopped = (reasons: string[]): StallFacts => ({
  stage: 'pr_opened',
  halted: false,
  liveRun: false,
  pendingRequest: false,
  waitingAsk: false,
  last: { kind: 'stopped', code: 'ci_wait_timeout', reasons, at: new Date(0) },
  lastActivity: new Date(0),
  now: new Date(60 * 60_000),
});

describe('ci_wait_timeout stop reasons', () => {
  it('keeps the wait reason words, then one missing_<check> code per required check, and drops anything else', () => {
    expect(ciWaitStopReasons(['required_missing', 'check_running', 'surprise'], ['fx-gate1', 'Audit Guard'])).toEqual(['required_missing', 'check_running', 'missing_fx_gate1', 'missing_audit_guard']);
    expect(ciWaitStopReasons(undefined, undefined)).toEqual([]);
  });

  it('names the checks that had not finished as running_<check>, after the missing ones', () => {
    expect(ciWaitStopReasons(['check_running'], undefined, ['pr-gates', 'e2e'])).toEqual(['check_running', 'running_pr_gates', 'running_e2e']);
    expect(ciWaitStopReasons(['required_missing', 'check_running'], ['fx-gate1'], ['pr-gates'])).toEqual(['required_missing', 'check_running', 'missing_fx_gate1', 'running_pr_gates']);
    expect(() => assertDriverEvent({ workItemId: 'w', kind: 'stopped', dedupeKey: 'k', code: 'ci_wait_timeout', reasons: ciWaitStopReasons(['check_running'], undefined, ['9 lives', 'a/b']) })).not.toThrow();
  });

  it('are plain codes the driver-event store accepts, at most five names, whatever the check is called', () => {
    const reasons = ciWaitStopReasons(['required_missing'], ['9lives', 'x'.repeat(200), 'a/b', 'c', 'd', 'e', 'f']);
    expect(reasons).toHaveLength(1 + 5);
    expect(() => assertDriverEvent({ workItemId: 'w', kind: 'stopped', dedupeKey: 'k', code: 'ci_wait_timeout', reasons })).not.toThrow();
  });
});

describe('the card words for a ci_wait_timeout stop', () => {
  it('names the checks that had not reported finished', () => {
    const why = classifyStall(stopped(ciWaitStopReasons(['check_running'], undefined, ['pr-gates'])))!.why;
    expect(why).toContain('a check was still running');
    expect(why).toContain('the check pr_gates had not reported finished');
  });

  it('names the required check that never reported', () => {
    const s = classifyStall(stopped(ciWaitStopReasons(['required_missing'], ['fx-gate1'])))!;
    expect(s.code).toBe('stopped');
    expect(s.why).toContain('the required check fx_gate1 never reported');
    expect(s.why).toContain('two hours');
  });

  it('for a cancelled run says which check, whether a newer run exists, and the one thing to press', () => {
    const reasons = ciWaitStopReasons(['check_cancelled', 'gate1_waiting'], undefined, undefined, ['check-static', 'check'], ['check']);
    expect(reasons).toEqual(['check_cancelled', 'gate1_waiting', 'cancelled_check_dstatic', 'cancelled_check', 'replaced_check']);
    const why = ciWaitTimeoutWords(reasons);
    expect(why).toContain('the checks "check-static", "check" were still red only because their runs were cancelled or started again');
    expect(why).toContain('A newer run of "check" exists, but the cancelled one still counts.');
    expect(why).toContain('Open the CI run on GitHub and press "Re-run all jobs"');
    expect(why).not.toContain('Check the merge');
    const one = ciWaitTimeoutWords(['check_cancelled', 'cancelled_check']);
    expect(one).toContain('the check "check" was still red only because its run was cancelled');
    expect(one).not.toContain('newer run');
  });

  it('keeps a check name as GitHub shows it, cut with dots when too long, and never more reasons than a stop holds', () => {
    for (const name of ['check-tests (1/4)', 'workspace-e2e-shard (desktop 2/3)', 'Build & Test_v2.1: x, y', 'caf\u00e9']) expect(decodeCheckName(encodeCheckName(name, 54))).toBe(name);
    const turned = 'a\u202Eb\u2066c\u200Bd\u2028e\u2029f\u0085g\u0007h\u{E0041}i';
    expect(decodeCheckName(encodeCheckName(turned, 200))).toBe('abcdefghi');
    const long = encodeCheckName('a very long check name '.repeat(5), 54);
    expect(long.length).toBeLessThanOrEqual(54);
    expect(long).toMatch(/^[a-z0-9_]+$/);
    expect(decodeCheckName(long)).toMatch(/^a very long check name .*\.\.\.$/);
    const five = ['a', 'b', 'c', 'd', 'e'];
    const all = ciWaitStopReasons(['check_cancelled', 'check_running', 'status_pending', 'required_missing', 'gate1_waiting'], five, five, five, five);
    expect(all).toHaveLength(20);
    expect(all.filter((r) => r.startsWith('cancelled_'))).toHaveLength(5);
    // Five words, five cancelled, five newer, five missing and five running: 25, so 19 are kept and 6 counted.
    expect(all[19]).toBe('more_6');
    expect(ciWaitTimeoutWords(all)).toContain(' 6 more checks or reasons are not named here.');
    // Cancelled names after the fifth are counted too.
    const six = ciWaitStopReasons(['check_cancelled'], [], [], [...five, 'f'], []);
    expect(six.at(-1)).toBe('more_1');
    expect(ciWaitTimeoutWords(six)).toContain(' 1 more check or reason is not named here.');
    const red = 'If it ends red, pressing the button starts a fix round for the failed checks.';
    expect(ciWaitTimeoutWords(six)).toContain(red);
    expect(ciWaitTimeoutWords(['check_running'])).toContain(red);
  });

  it('says so when nothing visible is left of a check name', () => {
    const blank = ciWaitStopReasons(['check_cancelled'], [], [], ['\u200B \u202E'], ['\u200B \u202E']);
    const why = ciWaitTimeoutWords(blank);
    expect(why).toContain('After two hours of waiting, a check without a readable name was still red');
    expect(why).toContain('A newer run of a check without a readable name exists');
    expect(why).not.toContain('""');
  });

  it('says several checks, and what else was still running', () => {
    const why = ciWaitTimeoutWords(['check_running', 'required_missing', 'missing_a', 'missing_b']);
    expect(why).toContain('a check was still running and the required checks a, b never reported');
  });

  it('a required check with no name recorded (an older stop) still says it never reported', () => {
    expect(ciWaitTimeoutWords(['required_missing'])).toContain('a required check never reported');
  });

  it.each([
    ['gate1_waiting', "the cloud's Gate 1 was still waiting for a full CI run"],
    ['gate1_attest_off', "the cloud's Gate 1 is turned off for this repository"],
  ])('the Gate 1 reason %s is kept on the stop and named on the card', (code, words) => {
    const reasons = ciWaitStopReasons(['required_missing', code], ['fx-gate1']);
    expect(reasons).toEqual(['required_missing', code, 'missing_fx_gate1']);
    expect(ciWaitTimeoutWords(reasons)).toContain(`${words} and the required check fx_gate1 never reported`);
  });

  it('a stop with no reasons keeps the plain sentence', () => {
    expect(classifyStall(stopped([]))!.why).toBe(STOP_WORDS.ci_wait_timeout);
  });
});

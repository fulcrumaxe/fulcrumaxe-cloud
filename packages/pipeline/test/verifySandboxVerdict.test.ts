import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { sandboxAnswerEnvelope } from '@fx/runner';
import { outcomeFromAnswer } from '../src/verify/rules.js';
import { sandboxVerdict, type SandboxVerdictContext } from '../src/verify/sandboxVerdict.js';

/** D#6 P4b: the verdict on a sandbox verification's stored record. */
const ORIGIN = 'https://app.example.test';
const CONTEXT: SandboxVerdictContext = { runId: 'run-1', origin: `${ORIGIN}/`, testAccountLabel: 'octo', refusals: {} };
const JOURNEYS: Journey[] = [{ id: 'c1', source: 'criterion', text: 'The list shows its count' }, { id: 'c2', source: 'criterion', text: 'The filter keeps its value' }];

const journey = (id: string, patch: Record<string, unknown> = {}) => ({
  id, result: 'pass', steps: [{ did: 'opened the page', dom_fact: '3 items' }], console_errors: 0, undo_checked: true, reloaded: true, ...patch,
});
const answer = (patch: Record<string, unknown> = {}, c1: Record<string, unknown> = {}) => ({
  journeys: [journey('c1', c1), journey('c2')], signed_in_as: 'octo', writes_seen: { c1: 0, c2: 0 }, reloads_seen: { c1: 1, c2: 1 }, ...patch,
});
// Through JSON, as the file is: a key set to undefined here is an absent key.
const stored = (a: Record<string, unknown>, runId = 'run-1', origin = ORIGIN) => sandboxAnswerEnvelope(runId, { ok: true, origin, answer: JSON.parse(JSON.stringify(a)) as Record<string, unknown> });
const judge = (envelope: unknown, context: Partial<SandboxVerdictContext> = {}) => sandboxVerdict(JOURNEYS, envelope, { ...CONTEXT, ...context }).input;

describe('sandboxVerdict', () => {
  it('verifies an evidenced answer from this run for this app', () => {
    expect(judge(stored(answer()))).toMatchObject({ status: 'verified', accountCheck: 'matched' });
  });

  it('rejects what is not the record: a model envelope, the bare answer, extra keys', () => {
    for (const envelope of [null, { verdict: 'pass' }, answer(), { ...stored(answer()), verdict: 'pass' }]) {
      expect(judge(envelope)).toEqual({ status: 'unverified', reason: 'envelope_rejected' });
    }
    // Without this function the record verifies nothing either.
    expect(outcomeFromAnswer(JOURNEYS, stored(answer()), { testAccountLabel: 'octo', method: 'playwright_sandbox' }).input.status).toBe('unverified');
  });

  it('rejects another version, run or address', () => {
    const wrongVersion = { fx_sandbox_answer: { ...(stored(answer()).fx_sandbox_answer as object), v: 2 } };
    for (const envelope of [wrongVersion, stored(answer(), 'run-2'), stored(answer(), 'run-1', 'https://other.example.test')]) {
      expect(judge(envelope)).toEqual({ status: 'unverified', reason: 'envelope_rejected' });
    }
    expect(judge(stored(answer()), { origin: 'not an address' })).toEqual({ status: 'unverified', reason: 'envelope_rejected' });
  });

  it.each([
    ['missing', { reason: 'run_failed', detail: 'verify_answer_missing' }],
    ['sandbox_stopped', { reason: 'run_failed' }],
    ['unavailable', { reason: 'run_failed' }],
    ['unreadable', { reason: 'run_failed' }],
    ['too_large', { reason: 'envelope_rejected', detail: 'too_large' }],
    ['malformed', { reason: 'envelope_rejected', detail: 'not_json' }],
    ['link', { reason: 'envelope_rejected' }],
    ['not_file', { reason: 'envelope_rejected' }],
  ] as const)('no answer (%s) is not verified', (problem, expected) => {
    expect(judge(sandboxAnswerEnvelope('run-1', { ok: false, reason: problem }))).toEqual({ status: 'unverified', ...expected });
  });

  it.each(['[redacted]', 'Spent: [redacted]', '[REDACTED]', 'redacted', '[removed]', '[reda', '［redacted］', '[red​acted]', 'acted]', 'dacted', 'edacted', 'emoved', 'moved', 'Removed', 'act', 'Key: [re', 'Key [', 'ved] total', '/redacted-address',
    '[redac…', 'Key: [redac...', 'Key: [redacted.', 'Key: [redac)', '"[redac"', '(redacted)', 'Key: redac', '[redac ted]', 'Redaction log',
    'Key: [red… total', '( red ) 3', '[re... more', '[r e m o] more', '{removed.} 2', 'was cted] total', 'x (mov.ed) y', 'was re mo ved] total', 'was r ed act ed] total'])('the fact %j is no evidence', (fact) => {
    expect(judge(stored(answer({}, { steps: [{ did: 'read the figure', dom_fact: fact, number: 3 }] })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
  });

  it.each(['Removed 3', 'Reduced', 'Active', 'Movement', '(approved)', 'Grade (A to D)', 'Status (Active)', 'Items (3)', '(Remote) 2', '2 [new] items', 'Address'])('the page\'s own words %j are evidence', (fact) => {
    expect(judge(stored(answer({}, { steps: [{ did: 'read it', dom_fact: fact }] })))).toMatchObject({ status: 'verified' });
  });

  it('one evidenced step is enough beside a withheld one', () => {
    expect(judge(stored(answer({}, { steps: [{ did: 'a', dom_fact: '[redacted]' }, { did: 'b', dom_fact: 'Removed 3' }] })))).toMatchObject({ status: 'verified' });
  });

  it('a journey the server never began cannot pass', () => {
    expect(judge(stored(answer({ reloads_seen: { c2: 1 } }, { reloaded: false })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
    expect(judge(stored(answer({ reloads_seen: undefined })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
  });

  it('with no record of refusals nothing passes, and a failure still fails', () => {
    expect(judge(stored(answer()), { refusals: null })).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
    expect(judge(stored(answer({}, { result: 'fail' })), { refusals: null })).toMatchObject({ status: 'failed' });
  });

  it.each(['pass', 'fail'])('a refused request makes a %s blocked', (result) => {
    const out = sandboxVerdict(JOURNEYS, stored(answer({}, { result })), { ...CONTEXT, refusals: { c1: 1 } });
    expect(out.input).toMatchObject({ status: 'unverified', reason: 'journey_blocked' });
    expect(out.failedJourneyIds).toEqual([]);
  });

  it('the account is the server\'s, and a lost session is a refused sign-in', () => {
    expect(judge(stored(answer({ signed_in_as: 'someone' })))).toMatchObject({ reason: 'wrong_account' });
    expect(judge(stored(answer({ signed_in_as: undefined })))).toMatchObject({ reason: 'wrong_account' });
    const lost = sandboxVerdict(JOURNEYS, stored(answer({ signed_in_as: undefined, signed_in_as_unavailable: 'sign_in_expired' })), CONTEXT);
    expect(lost).toEqual({ input: { status: 'unverified', reason: 'sign_in_refused' }, failedJourneyIds: [] });
  });

  it('a malformed answer keeps the parser\'s word, and long text is cut', () => {
    expect(judge(stored({ journeys: 'all pass' }))).toEqual({ status: 'unverified', reason: 'envelope_rejected', detail: 'bad_shape' });
    const out = judge(stored(answer({}, { steps: [{ did: 'd'.repeat(5_000), dom_fact: 'f'.repeat(5_000) }] })));
    const step = (out as { result: Array<{ steps: Array<{ did: string; dom_fact: string }> }> }).result[0]!.steps[0]!;
    expect(step.did.length).toBeLessThanOrEqual(300);
    expect(step.dom_fact.length).toBeLessThanOrEqual(300);
  });
});

import { fitVerifyResult } from '@fx/core/src/verify/rows.js';
import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { sandboxAnswerEnvelope } from '@fx/runner';
import { outcomeFromAnswer } from '../src/verify/rules.js';
import { sandboxVerdict, type SandboxVerdictContext } from '../src/verify/sandboxVerdict.js';

/** D#6 P4b: the verdict on a sandbox verification's stored record. */
const ORIGIN = 'https://app.example.test';
const CONTEXT: SandboxVerdictContext = { runId: 'run-1', origin: `${ORIGIN}/`, testAccountLabel: 'octo' };
const JOURNEYS: Journey[] = [{ id: 'c1', source: 'criterion', text: 'The list shows its count' }, { id: 'c2', source: 'criterion', text: 'The filter keeps its value' }];

const journey = (id: string, patch: Record<string, unknown> = {}) => ({
  id, result: 'pass', steps: [{ did: 'opened the page', dom_fact: '3 items' }], console_errors: 0, undo_checked: true, reloaded: true, ...patch,
});
const list = (entries: unknown[] = [], more = false) => ({ entries, more });
const record = (c1: unknown = list(), c2: unknown = list()) => ({ journeys: { c1, c2 }, outside: list() });
const refused = (method: string, path: string, patch: Record<string, unknown> = {}) => ({ method, path, kind: method === 'GET' ? 'read' : 'write', why: '403', count: 1, ...patch });
const answer = (patch: Record<string, unknown> = {}, c1: Record<string, unknown> = {}) => ({
  schema: 1, refusals: record(),
  journeys: [journey('c1', c1), journey('c2')], signed_in_as: 'octo', writes_seen: { c1: 0, c2: 0 }, reloads_seen: { c1: 1, c2: 1 }, ...patch,
});
// Through JSON, as the file is: a key set to undefined here is an absent key.
const stored = (a: Record<string, unknown>, runId = 'run-1', origin = ORIGIN) => sandboxAnswerEnvelope(runId, { ok: true, origin, answer: JSON.parse(JSON.stringify(a)) as Record<string, unknown> });
const judge = (envelope: unknown, context: Partial<SandboxVerdictContext> = {}) => sandboxVerdict(JOURNEYS, envelope, { ...CONTEXT, ...context }).input;

describe('a fail the verify server would not rely on', () => {
  const first = (patch: Record<string, unknown>) => (judge(stored(answer({}, patch))) as unknown as { result: Array<Record<string, unknown>> }).result[0]!;
  it('is marked as one the tester saw, with why', () => {
    expect(first({ result: 'blocked', seen_fail_unsure: 'page_too_large' })).toMatchObject({ result: 'blocked', reported_fail: true, seen_unsure: 'page_too_large' });
  });
  it('an answer without the mark, as an older runner writes it, reads as before', () => {
    expect(first({ result: 'blocked' })).not.toHaveProperty('reported_fail');
  });
});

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
    // D#6 P5: the sandbox's browser server is a source for the account and the write counts, as the runner's is.
    const plain = Object.fromEntries(Object.entries(answer()).filter(([key]) => key !== 'schema' && key !== 'refusals'));
    expect(outcomeFromAnswer(JOURNEYS, plain, { testAccountLabel: 'octo', method: 'playwright_sandbox' }).input.status).toBe('verified');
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

  it.each([
    ['absent', undefined], ['null', null], ['a list', []], ['true', true], ['a word', 'x'], ['no journeys', { outside: list() }], ['journeys as a list', { journeys: [], outside: list() }],
    ['no outside list', { journeys: { c1: list(), c2: list() } }], ['a list with no more flag', record({ entries: [] })], ['an entry that is not one', record(list([null]))],
    ['an unknown kind', record(list([refused('POST', '/api/x', { kind: 'other' })]))], ['an unknown cause', record(list([refused('POST', '/api/x', { why: '500' })]))],
  ])('with the record of refusals %s nothing passes, nothing throws, and a failure is blocked, never a defect', (_name, refusals) => {
    expect(judge(stored(answer({ refusals })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
    expect(judge(stored(answer({ refusals }, { result: 'fail' })))).toMatchObject({ status: 'unverified', result: [{ id: 'c1', result: 'blocked' }, {}] });
  });

  it('a journey the record has no list for cannot pass', () => {
    expect(judge(stored(answer({ refusals: { journeys: { c2: list() }, outside: list() } })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
  });

  it.each([undefined, 2, '1'])('an answer with schema %j is rejected', (schema) => {
    expect(judge(stored(answer({ schema })))).toEqual({ status: 'unverified', reason: 'envelope_rejected' });
  });

  it.each(['pass', 'fail', 'blocked', 'unverified'])('a refused write makes a %s blocked, and the row names it for a person', (result) => {
    const out = sandboxVerdict(JOURNEYS, stored(answer({ refusals: record(list([refused('POST', '/api/v1/approvals')])) }, { result })), CONTEXT);
    expect(out.input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'person_step' });
    expect((out.input as { result: Array<{ result: string; refused?: string[] }> }).result.map((r) => [r.result, r.refused])).toEqual([['blocked', ['POST /api/v1/approvals']], ['pass', undefined]]);
    expect(out.failedJourneyIds).toEqual([]);
  });

  it.each([['A new discussion can be started', 'The comment count reads 1'], ['An item can be closed', 'The Closed filter shows it']])(
    'a failure after a refused write on another point is blocked, whatever the two are about (%s, then %s)', (first, second) => {
      const journeys = JOURNEYS.map((j, i) => ({ ...j, text: i === 0 ? first : second }));
      const said = answer({ refusals: record(list([refused('POST', '/api/v1/discussions')])), journeys: [journey('c1', { result: 'blocked' }), journey('c2', { result: 'fail' })] });
      const out = sandboxVerdict(journeys, stored(said), { ...CONTEXT, saves: true });
      expect(out.failedJourneyIds).toEqual([]);
      expect((out.input as { result: Array<{ result: string }> }).result.map((r) => r.result)).toEqual(['blocked', 'blocked']);
    });

  it.each([
    ['a refused page', list([refused('GET', '/settings', { kind: 'document' })])],
    ['a refused read that is not excused', list([refused('GET', '/api/v1/tokens')])],
    ['the excused path as a page', list([refused('GET', '/api/plans', { kind: 'document' })])],
    ['a read only a billing page makes', list([refused('GET', '/api/v1/usage')])],
    ['a path under an excused one', list([refused('GET', '/api/v1/account/audit')])],
    ['the excused path written to', list([refused('POST', '/api/plans')])],
  ])('%s blocks', (_name, c1) => {
    expect(judge(stored(answer({ refusals: record(c1) })))).toMatchObject({ reason: 'journey_blocked', detail: 'person_step' });
  });

  it.each([
    ['an unknown result', list([refused('POST', '/api/x', { why: 'no_response' })])],
    ['the excused path with no response', list([refused('GET', '/api/plans', { why: 'no_response' })])],
    ['a request our own rule stopped', list([refused('GET', '(other origin)', { why: 'rule' })])],
  ])('%s blocks, with no action for a person to do', (_name, c1) => {
    const out = judge(stored(answer({ refusals: record(c1) })));
    expect(out).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'request_not_completed' });
    expect((out as unknown as { result: Array<Record<string, unknown>> }).result[0]).not.toHaveProperty('refused');
  });

  it('an overflow alone blocks and says nothing it does not know', () => {
    const out = judge(stored(answer({ refusals: record(list([], true)) })));
    expect(out).toMatchObject({ status: 'unverified', reason: 'journey_blocked' });
    expect(out).not.toHaveProperty('detail');
  });

  it.each([
    ['outside every journey', { ...record(), outside: list([refused('POST', '/api/x')]) }],
    ['under an id the row does not have', { journeys: { c1: list(), c2: list(), scratch: list([refused('POST', '/api/x')]) }, outside: list() }],
  ])('a refusal %s is charged to every journey of the row', (_name, refusals) => {
    const out = judge(stored(answer({ refusals })));
    expect(out).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'person_step' });
    expect((out as { result: Array<{ result: string; refused?: string[] }> }).result.map((r) => [r.result, r.refused])).toEqual([['blocked', ['POST /api/x']], ['blocked', ['POST /api/x']]]);
  });

  it.each([
    ['outside', { ...record(), outside: list([], true) }],
    ['of a journey the row does not have', { journeys: { c1: list(), c2: list(), scratch: list([], true) }, outside: list() }],
  ])('an overflow %s blocks every journey', (_name, refusals) => {
    const out = judge(stored(answer({ refusals })));
    expect((out as { result: Array<{ result: string }> }).result.map((r) => r.result)).toEqual(['blocked', 'blocked']);
  });

  it('a list under another id that is not in the expected shape means no record', () => {
    const refusals = { journeys: { c1: list(), c2: list(), scratch: 'x' }, outside: list() };
    expect(judge(stored(answer({ refusals })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
  });

  it.each([
    ['a list under an unknown key', { ...record(), inside: list([refused('POST', '/api/x')]) }],
    ['an unknown key in a list', record({ ...list(), dropped: 3 })],
    ['an unknown key in an entry', record(list([{ ...refused('GET', '/api/plans'), note: 'x' }]))],
    ['a count that is no number', record(list([refused('GET', '/api/plans', { count: '1' })]))],
    ['outside of the wrong type', { ...record(), outside: [] }],
    ['no record', undefined],
  ])('%s passes nothing, and a reported fail beside it is blocked', (_name, refusals) => {
    expect(judge(stored(answer({ refusals })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
    const out = sandboxVerdict(JOURNEYS, stored(answer({ refusals }, { result: 'fail' })), CONTEXT);
    expect(out.input).toMatchObject({ result: [{ id: 'c1', result: 'blocked' }, {}] });
    expect(out.input.status).not.toBe('failed');
    expect(out.failedJourneyIds).toEqual([]);
  });

  it.each([1, 3, 40])('steps at their longest (%i refused names each) are cut to fit the row, longest first, and nothing else is lost', (names) => {
    const ids = Array.from({ length: 60 }, (_, i) => `c${i}`);
    const rows: Journey[] = ids.map((id) => ({ id, source: 'criterion', text: 'The list shows its count' }));
    // As long as a step may be, and the whole answer still under the 1 MiB an answer may be.
    const long = 'x'.repeat(250) + 'é'.repeat(50);
    const entries = Array.from({ length: names }, (_, i) => refused('POST', `/api/${'é'.repeat(150)}/${i}`));
    const a = {
      ...answer({ refusals: { journeys: {}, outside: list(entries) } }),
      journeys: ids.map((id) => journey(id, { result: 'fail', steps: [{ did: 'short', dom_fact: 'kept whole' }, ...Array.from({ length: 19 }, () => ({ did: long, dom_fact: long }))] })),
    };
    const out = sandboxVerdict(rows, stored(a), CONTEXT).input as { status: string; result: Array<{ result: string; steps: Array<{ did: string; dom_fact: string }>; refused?: string[] }> };
    expect(out.result).toHaveLength(60);
    expect(out.result.every((r) => r.result === 'blocked' && r.refused!.length > 0)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(out.result, null, 1)).length).toBeLessThanOrEqual(262_144);
    expect(out.result[0]!.steps[0]).toEqual({ did: 'short', dom_fact: 'kept whole' });
    expect(out.result[0]!.steps[1]!.dom_fact.endsWith('… [cut]')).toBe(true);
  });

  it('drops middle steps before refused names', () => {
    const rows: Journey[] = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, source: 'criterion' as const, text: 'The list shows its count' }));
    const entries = Array.from({ length: 12 }, (_, i) => refused('POST', `/api/${'é'.repeat(100)}/${i}`));
    const a = {
      ...answer({ refusals: { journeys: {}, outside: list(entries) } }),
      journeys: rows.map((r) => journey(r.id, { steps: Array.from({ length: 20 }, () => ({ did: 'd'.repeat(100), dom_fact: 'f'.repeat(100) })) })),
    };
    const out = sandboxVerdict(rows, stored(a), CONTEXT).input as { result: Array<{ steps: unknown[]; refused?: string[]; refused_more?: boolean }> };
    expect(out.result.every((r) => r.steps.length === 2 && r.refused!.length === 12 && r.refused_more === undefined)).toBe(true);
  });

  it('a text that reads like a tiny number costs no more than its letters', () => {
    const rows: Journey[] = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, source: 'criterion' as const, text: 'The list shows its count' }));
    const text = '1e-9 '.repeat(20);
    const result = rows.map((r) => ({ journey_id: r.id, result: 'pass' as const, steps: Array.from({ length: 10 }, () => ({ did: text, dom_fact: text, number: 1 })) }));
    expect(fitVerifyResult(result as never)).toEqual(result);
  });

  it('a result that fits is left as it is', () => {
    const out = judge(stored(answer({}, { steps: [{ did: 'd'.repeat(300), dom_fact: 'f'.repeat(300) }] }))) as { result: Array<{ steps: unknown[] }> };
    expect(JSON.stringify(out.result[0]!.steps)).not.toContain('[cut]');
  });

  it('cuts the names, and says so, rather than pass the stored row\'s size limit', () => {
    const ids = Array.from({ length: 60 }, (_, i) => `c${i}`);
    const rows: Journey[] = ids.map((id) => ({ id, source: 'criterion', text: 'The list shows its count' }));
    const entries = Array.from({ length: 20 }, (_, i) => refused('POST', `/api/${'é'.repeat(100)}${'x'.repeat(100)}/${i}`));
    const a = {
      ...answer({ refusals: { journeys: {}, outside: list(entries) } }),
      journeys: ids.map((id) => journey(id, { steps: Array.from({ length: 3 }, () => ({ did: 'd'.repeat(300), dom_fact: 'f'.repeat(300) })) })),
    };
    const out = sandboxVerdict(rows, stored(a), CONTEXT).input as { result: Array<{ refused?: string[]; refused_more?: boolean }> };
    expect(out.result).toHaveLength(60);
    expect(out.result.every((r) => r.refused_more === true && r.refused!.length > 0)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(out.result, null, 1)).length).toBeLessThanOrEqual(262_144);
  });

  it('the excused reads block nothing, in a journey or outside one', () => {
    const excused = [refused('GET', '/api/plans'), refused('GET', '/api/v1/account', { why: '401' }), refused('GET', '/api/v1/account/autostart-envelope'), refused('GET', '/api/v1/repos/r1/proposals/estimate'), refused('GET', '/api/v1/engine/repos/r1/usage'), refused('GET', '/api/v1/sites/s1/billing')];
    const refusals = { journeys: { c1: list(excused), c2: list(), scratch: list(excused) }, outside: list(excused) };
    expect(judge(stored(answer({ refusals })))).toMatchObject({ status: 'verified' });
  });

  it('only the tester\'s own writes hold a later failure, and only with saving on', () => {
    const after = (path: string, saves: boolean) => {
      const said = answer({ refusals: record(list([refused('POST', path, { why: 'no_response' })])), journeys: [journey('c1'), journey('c2', { result: 'fail' })] });
      return sandboxVerdict(JOURNEYS, stored(said), { ...CONTEXT, saves }).failedJourneyIds;
    };
    for (const own of ['/api/rum', '/api/csp-report', '/api/shell/session', '/api/preferences']) expect(after(own, true), own).toEqual(['c2']);
    expect(after('/api/v1/discussions', true)).toEqual([]);
    expect(after('/api/v1/discussions', false)).toEqual(['c2']);
  });

  it('another journey failing leaves the refused one named beside it', () => {
    // The refused write is on the second point, so the failure of the first, checked before it, is its own.
    const a = answer({ refusals: record(list(), list([refused('POST', '/api/x')])) });
    a.journeys[0] = journey('c1', { result: 'fail' });
    const out = sandboxVerdict(JOURNEYS, stored(a), CONTEXT);
    expect(out.input).toMatchObject({ status: 'failed', result: [{ id: 'c1', result: 'fail' }, { id: 'c2', result: 'blocked', refused: ['POST /api/x'] }] });
    expect(out.failedJourneyIds).toEqual(['c1']);
    // The other way round, with saving on, the later failure goes to a person and files nothing.
    const later = answer({ refusals: record(list([refused('POST', '/api/x')])) });
    later.journeys[1] = journey('c2', { result: 'fail' });
    expect(sandboxVerdict(JOURNEYS, stored(later), { ...CONTEXT, saves: true }).failedJourneyIds).toEqual([]);
  });

  it('the account is the server\'s, and a lost session is a refused sign-in', () => {
    expect(judge(stored(answer({ signed_in_as: 'someone' })))).toMatchObject({ reason: 'wrong_account' });
    expect(judge(stored(answer({ signed_in_as: undefined })))).toMatchObject({ reason: 'wrong_account' });
    const lost = sandboxVerdict(JOURNEYS, stored(answer({ signed_in_as: undefined, signed_in_as_unavailable: 'sign_in_expired' })), CONTEXT);
    expect(lost).toEqual({ input: { status: 'unverified', reason: 'sign_in_refused' }, failedJourneyIds: [] });
  });

  it('a malformed answer keeps the parser\'s word, and long text is cut', () => {
    expect(judge(stored({ schema: 1, journeys: 'all pass' }))).toEqual({ status: 'unverified', reason: 'envelope_rejected', detail: 'bad_shape' });
    const out = judge(stored(answer({}, { steps: [{ did: 'd'.repeat(5_000), dom_fact: 'f'.repeat(5_000) }] })));
    const step = (out as { result: Array<{ steps: Array<{ did: string; dom_fact: string }> }> }).result[0]!.steps[0]!;
    expect(step.did.length).toBeLessThanOrEqual(300);
    expect(step.dom_fact.length).toBeLessThanOrEqual(300);
  });
});

/** D#6: an answer that is not a finished one (a limit ended the run, or the tester never made its final call). It can fail a row; it can never verify one. */
describe('an unfinished answer', () => {
  const CUTS = [['time', 'run_timed_out'], ['steps', 'run_step_limit'], ['calls', 'run_call_limit'], ['money', 'run_money_limit'], ['stopped', undefined]] as const;
  // As the server writes it: its counts name only the journeys the answer holds.
  const ONE = { writes_seen: { c1: 0 }, reloads_seen: { c1: 1 } };
  const onlyC1 = (patch: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => stored(answer({ partial: true, journeys: [journey('c1', patch)], ...ONE, ...over }));

  it.each(CUTS)('a %s limit: the saved point is kept, the other is named as not checked, and nothing is verified', (cut, detail) => {
    for (const envelope of [onlyC1(), stored(answer({ journeys: [journey('c1')], ...ONE }))]) {
      const out = judge(envelope, { cut });
      expect(out).toMatchObject({ status: 'unverified', reason: 'run_failed', ...(detail === undefined ? {} : { detail }) });
      expect((out as { result: unknown[] }).result).toMatchObject([{ id: 'c1', result: 'pass' }, { id: 'c2', result: 'unverified', steps: [], not_checked: cut }]);
      expect(fitVerifyResult((out as unknown as { result: Parameters<typeof fitVerifyResult>[0] }).result)).toHaveLength(2);
    }
  });

  it.each(CUTS)('a %s limit after every point was saved, with only the final call missing, is still not verified', (cut) => {
    expect(judge(stored(answer({ partial: true })), { cut })).toMatchObject({ status: 'unverified', reason: 'run_failed' });
    // Even a whole answer without the mark does not pass a run that a limit ended.
    expect(judge(stored(answer()), { cut })).toMatchObject({ status: 'unverified', reason: 'run_failed' });
  });

  it('a tester that ended without its final call is not verified, with every point or with some', () => {
    expect(judge(stored(answer({ partial: true })))).toMatchObject({ status: 'unverified', reason: 'journeys_missing', detail: 'answer_not_final' });
    const some = judge(onlyC1());
    expect(some).toMatchObject({ status: 'unverified', reason: 'journeys_missing', detail: 'answer_not_final' });
    expect((some as { result: unknown[] }).result).toMatchObject([{ id: 'c1' }, { id: 'c2', not_checked: 'not_final' }]);
  });

  it('a saved fail still fails the row', () => {
    const out = sandboxVerdict(JOURNEYS, onlyC1({ result: 'fail' }), { ...CONTEXT, cut: 'time' });
    expect(out.input).toMatchObject({ status: 'failed' });
    expect(out.failedJourneyIds).toEqual(['c1']);
    expect((out.input as { result: unknown[] }).result).toMatchObject([{ id: 'c1', result: 'fail' }, { id: 'c2', not_checked: 'time' }]);
  });

  it('nothing saved names every point as not checked, and a wrong account stays the reason', () => {
    const none = judge(stored(answer({ partial: true, journeys: [], writes_seen: {}, reloads_seen: {} })), { cut: 'steps' });
    expect(none).toMatchObject({ status: 'unverified', reason: 'run_failed', detail: 'run_step_limit', result: [{ id: 'c1', not_checked: 'steps' }, { id: 'c2', not_checked: 'steps' }] });
    expect(judge(onlyC1({}, { signed_in_as: 'someone-else' }), { cut: 'time' })).toMatchObject({ status: 'unverified', reason: 'wrong_account' });
  });

  it('only the server\'s own mark counts as the mark', () => {
    expect(judge(stored(answer({ partial: false })))).toMatchObject({ status: 'unverified', reason: 'envelope_rejected' });
  });
});

describe('D#6: a sandbox check that may save', () => {
  // `saved`: whether one of the point's own writes was answered 2xx, as the browser server records it.
  const MARKED: Journey[] = [{ ...JOURNEYS[0]!, change: 'exclude-rule' }, { ...JOURNEYS[1]!, text: 'The filter shows its value', change: 'none' }];
  const ruleSaved = () => ({ ...list(), saved: true, wrote: ['PUT /api/v1/context-rules'] });
  const run = (c1: Record<string, unknown>, writes = 1, saved = writes > 0) => sandboxVerdict(MARKED, stored(answer({ writes_seen: { c1: writes, c2: 0 }, refusals: record(saved ? ruleSaved() : list()), seen_after_reload: ['c1', 'c2'] }, c1)), { ...CONTEXT, saves: true });

  it('D#6: a saved point needs its own write to be a write of the thing its mark names', () => {
    const out = (wrote: string[]) => sandboxVerdict(MARKED, stored(answer({ writes_seen: { c1: 1, c2: 0 }, refusals: record({ ...list(), saved: true, wrote }), seen_after_reload: ['c1'] }, { kept: 'server' })), { ...CONTEXT, saves: true }).input;
    expect(out(['PUT /api/v1/context-rules'])).toMatchObject({ status: 'verified' });
    expect(out(['POST /api/v1/discussions'])).toMatchObject({ status: 'unverified', detail: 'save_unclear' });
    expect(out([])).toMatchObject({ status: 'unverified', detail: 'save_unclear' });
  });

  it('a saved change passes only if the browser server read it after the last change', () => {
    const out = sandboxVerdict(MARKED, stored(answer({ writes_seen: { c1: 1, c2: 0 }, refusals: record({ ...list(), saved: true }), seen_after_reload: ['c2'] }, { kept: 'server' })), { ...CONTEXT, saves: true });
    expect(out.input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'save_unclear', result: [{ id: 'c1', result: 'blocked' }, { id: 'c2', result: 'pass' }] });
  });

  it('a thing the app keeps no record of goes to a person, and the card says so', () => {
    const out = sandboxVerdict([{ ...JOURNEYS[0]!, change: 'other' }, MARKED[1]!], stored(answer({ writes_seen: { c1: 1, c2: 0 }, refusals: record({ ...list(), saved: true }), seen_after_reload: ['c1'] }, { kept: 'server' })), { ...CONTEXT, saves: true });
    expect(out.input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', result: [{ id: 'c1', result: 'blocked', for_person: 'The app keeps no record of this kind of change.' }, { id: 'c2', result: 'pass' }] });
    expect(out.needsRecord).toBeUndefined();
  });

  it('a pass with nothing done stands only where the tester says it judged by looking, and says so', () => {
    const looked = (c2: Record<string, unknown>, acted: string[] | undefined = ['c1']) =>
      sandboxVerdict(MARKED, stored(answer({ journeys: [journey('c1', { kept: 'server' }), journey('c2', { kept: 'nothing', ...c2 })], writes_seen: { c1: 1, c2: 0 }, refusals: record(ruleSaved()), seen_after_reload: ['c1'], acted })), { ...CONTEXT, saves: true }).input;
    const stood = looked({ judged_without_acting: true }) as unknown as { status: string; result: Record<string, unknown>[] };
    expect(stood.status).toBe('verified');
    expect(stood.result[1]).toMatchObject({ result: 'pass', judged_without_acting: true });
    for (const c2 of [{}, { judged_without_acting: false }]) {
      expect(looked(c2)).toMatchObject({ status: 'unverified', reason: 'journey_blocked', result: [{ result: 'pass' }, { result: 'blocked', held_by: 'nothing_done' }] });
    }
    // Where the server saw something done, or does not say, the tester's statement is not kept.
    for (const acted of [['c1', 'c2'], undefined]) {
      const out = looked({ judged_without_acting: true }, acted === undefined ? (null as unknown as undefined) : acted) as unknown as { result: Record<string, unknown>[] };
      expect(out.result[1]).not.toHaveProperty('judged_without_acting');
    }
  });

  const untouched = (text: string) => sandboxVerdict([MARKED[0]!, { ...MARKED[1]!, text }], stored(answer({ journeys: [journey('c1', { kept: 'server' }), journey('c2', { kept: 'nothing', judged_without_acting: true })], writes_seen: { c1: 1, c2: 0 }, refusals: record(ruleSaved()), seen_after_reload: ['c1'], acted: ['c1'] })), { ...CONTEXT, saves: true }).input;

  it.each([
    'Clicking the button opens the window', 'Click the row and the detail shows', 'Press Escape and the menu is gone', 'Tap an item to see its date', 'Type a name and the list narrows',
    'Choose the second tab: the chart shows', 'Drag the card to Done', 'The panel is opened by the gear button', 'Click Details and the line shows',
  ])('holds a point that names an action where nothing was done, whatever the tester says: %s', (text) => {
    expect(untouched(text)).toMatchObject({ status: 'unverified', result: [{ result: 'pass' }, { result: 'blocked', held_by: 'nothing_done' }] });
  });

  // Some of these words also ask for a change, and that rule then names the hold: either way the point is not passed with nothing done.
  it.each([
    'Press "Save": a toast appears.', 'Click "Save" and the dialog closes.', "Click 'Save': the row stays.", 'Tap "Add" to see the row', 'Choose "Dark": the page turns dark',
    'Select "All" and the list grows', 'Type "abc" and the hint shows', 'Choose Dark.', 'Select two files.', 'PRESS SAVE', 'Toggle the switch and the hint hides',
    'Switch to the History tab: the runs show', 'Search for "api": one row shows', 'Sort by name: the first row is Alpha', 'Submit the form: a toast appears', 'Open the account menu: Sign out is there',
  ])('does not pass an order of another wording where nothing was done: %s', (text) => {
    expect(untouched(text)).toMatchObject({ status: 'unverified', result: [{ result: 'pass' }, { result: 'blocked' }] });
  });

  it.each([
    'The list shows the file type of each item','The card says what was clicked last', 'The page shows the selected theme', 'The button reads "Click here to start"',
    'A click count is shown for each link', 'The row shows when you chose it', 'The press release is listed', 'Each entry has its date by its name',
    'Results sort by date, newest first', 'The theme switches to dark at night', 'The search for runs box is shown', 'The submit button is greyed',
    'The open menu shows three entries', 'The Choose Theme panel is visible', 'The label reads "PRESS HERE"','Each file shows its type "image"', 'A hint says "Select two files to compare"',
  ])('leaves a point that is only looked at to pass: %s', (text) => {
    expect(untouched(text)).toMatchObject({ status: 'verified' });
  });

  it('names the thing each saved point must be in the record for', () => {
    expect(run({ kept: 'server' }).needsRecord).toEqual([{ id: 'c1', thing: 'exclude-rule' }]);
    expect(run({ kept: 'nothing' }, 0).needsRecord).toBeUndefined();
  });

  it('a point with no mark goes to a person, and the card says why', () => {
    const out = sandboxVerdict([MARKED[0]!, JOURNEYS[1]!], stored(answer({ writes_seen: { c1: 1, c2: 0 }, refusals: record(ruleSaved()),seen_after_reload: ['c1'] }, { kept: 'server' })), { ...CONTEXT, saves: true });
    expect(out.input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'save_unclear', result: [{ id: 'c1', result: 'pass' }, { id: 'c2', result: 'blocked', for_person: expect.stringContaining('does not say if this needs a change') }] });
    // Without saving on, nothing turns on the mark.
    expect(sandboxVerdict(JOURNEYS, stored(answer()), CONTEXT).input).toMatchObject({ status: 'verified' });
  });

  it('a browser-kept change passes only if the server saw it again after a reload, and the tester cannot mark that itself', () => {
    const journeys: Journey[] = [{ id: 'c1', source: 'criterion', text: 'The theme is saved', change: 'theme' }, MARKED[1]!];
    const out = (seen: string[] | undefined, c1: Record<string, unknown> = { kept: 'browser' }) => sandboxVerdict(journeys, stored(answer({ seen_after_reload: seen }, c1)), { ...CONTEXT, saves: true });
    expect(out(['c1']).input).toMatchObject({ status: 'verified' });
    for (const seen of [undefined, [], ['c2']]) expect(out(seen).input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'save_unclear' });
    expect(out(['c1'], { kept: 'browser', seen_after_reload: ['c1'] }).input).toMatchObject({ status: 'unverified', reason: 'envelope_rejected' });
    expect(out(['c1'], { kept: 'browser', change: 'none' }).input).toMatchObject({ status: 'unverified', reason: 'envelope_rejected' });
  });

  it('a point whose own write was not answered 2xx goes to a person, whatever other points saved', () => {
    expect(run({ kept: 'server' }, 1, false).input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'save_unclear' });
    // Another point's write does not count for this one.
    const other = sandboxVerdict(JOURNEYS, stored(answer({ writes_seen: { c1: 1, c2: 1 }, refusals: record(list(), { ...list(), saved: true }) }, { kept: 'server' })), { ...CONTEXT, saves: true });
    expect(other.input).toMatchObject({ status: 'unverified', detail: 'save_unclear' });
  });

  it.each(['nothing', 'browser'])('a recorded write of the point\'s own contradicts "%s", with the count unknown and no word of saving', (kept) => {
    const out = sandboxVerdict(JOURNEYS, stored(answer({ writes_seen: {}, refusals: record({ ...list(), saved: true }) }, { kept })), { ...CONTEXT, saves: true });
    expect(out.input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'save_unclear' });
  });

  it.each(['pass', 'blocked'])('a point left to a person never passes, though the tester calls it %s', (result) => {
    const outcome = run({ result, for_person: 'approve', kept: 'nothing' }, 0).input;
    expect(outcome).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'person_step' });
    expect((outcome as { result: unknown[] }).result[0]).toMatchObject({ result: 'blocked', for_person: 'Pipeline: approve the item.' });
  });

  it.each([null, true, 7])('a for_person of %j still says on the card why the point is blocked', (word) => {
    const out = run({ result: 'pass', for_person: word }, 0).input;
    expect((out as { result: unknown[] }).result[0]).toMatchObject({ result: 'blocked', for_person: "A step the check couldn't name." });
  });

  it('a step nobody can name is said as that', () => {
    expect((run({ result: 'pass', for_person: 'other' }, 0).input as { result: unknown[] }).result[0]).toMatchObject({ result: 'blocked', for_person: "A step the check couldn't name." });
    // A word that is not one of ours leaves that point to a person, and the rest of the answer stands.
    const out = run({ result: 'pass', for_person: 'something-made-up' }, 0).input;
    expect(out).toMatchObject({ status: 'unverified', reason: 'journey_blocked' });
    expect((out as { result: unknown[] }).result[0]).toMatchObject({ result: 'blocked', for_person: "A step the check couldn't name." });
  });

  it('a point said to be saved by the app, with no write seen, does not pass', () => {
    expect(run({ kept: 'server' }, 0).input).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
    expect(run({ kept: 'server' }).input).toMatchObject({ status: 'verified' });
  });

  it('what the app cannot undo is stored as put back by the server, never as an undo the tester checked', () => {
    const outcome = run({ kept: 'server', undo_checked: false, put_back_by_server: true });
    expect(outcome).toMatchObject({ input: { status: 'verified' }, savedOnServer: 1, serverUndo: 1 });
    const stored1 = (outcome.input as { result: Array<{ undo_checked: boolean; put_back_by_server?: boolean }> }).result[0]!;
    expect(stored1).toMatchObject({ undo_checked: false, put_back_by_server: true });
    // Said of something kept in the browser, it goes to a person.
    expect(run({ kept: 'browser', undo_checked: false, put_back_by_server: true }, 0).input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'save_unclear' });
    // Without saving on, the words are the model's own and count for nothing.
    expect(judge(stored(answer({}, { undo_checked: false, put_back_by_server: true })))).toMatchObject({ status: 'unverified', reason: 'hollow_pass' });
  });

  it('a step the card says is a person\'s, left untried, reaches the person with screen and action', () => {
    const outcome = run({ result: 'blocked', for_person: 'approve' }, 0).input;
    expect(outcome).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'person_step' });
    const point = (outcome as { result: Array<{ refused?: string[]; for_person?: string }> }).result[0]!;
    expect(point.for_person).toBe('Pipeline: approve the item.');
    // Nothing was refused: nothing was tried.
    expect(point).not.toHaveProperty('refused');
  });
});

describe('item 427: the record of acts and the kinds of console error', () => {
  const acts = { acts_v: 1, acts: { journeys: { c1: { list: [{ t: 'click', words: ['delete'], writes: 0, quiet: 0 }], more: false } } } };

  it('change no verdict', () => {
    expect(judge(stored(answer(acts)))).toEqual(judge(stored(answer())));
  });

  it('put the kinds on their point, and only text in the shape the browser server writes', () => {
    const kinds = ['request failed: GET /api/v1/things/:id 404', 'page error: TypeError', 'Sentence from the page', 'request failed: GET /a b 404', 7];
    const result = (judge(stored(answer({ console_kinds: { c1: kinds }, ...acts }))) as unknown as { result: Array<Record<string, unknown>> }).result;
    expect(result[0]!.console_kinds).toEqual(['request failed: GET /api/v1/things/:id 404', 'page error: TypeError']);
    expect(result[1]).not.toHaveProperty('console_kinds');
  });
});

describe('under which point a change was undone', () => {
  const on = ['0b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c11'];
  const sent = (verb: string, n: number) => ({ route: `POST /api/v1/work-items/:id/${verb}`, on, act: 0, n });
  const acts = { journeys: { c1: { list: [], sent: [sent('close', 0)] }, c2: { list: [], sent: [sent('reopen', 1)] } } };
  const rows = (context: Partial<SandboxVerdictContext>) =>
    (sandboxVerdict(JOURNEYS, stored(answer({ acts, acts_v: 1, writes_seen: { c1: 1, c2: 1 } })), { ...CONTEXT, ...context }).input as unknown as { result: Array<Record<string, unknown>> }).result;

  it('is noted on the point from the record of accepted writes, on a check that may save, and changes no result', () => {
    const [c1, c2] = rows({ saves: true });
    expect([c1!.undone_under, c2!.undone_under]).toEqual(['c2', undefined]);
    expect(rows({ saves: true }).map((r) => r.result)).toEqual((sandboxVerdict(JOURNEYS, stored(answer({ writes_seen: { c1: 1, c2: 1 } })), { ...CONTEXT, saves: true }).input as unknown as { result: Array<{ result: string }> }).result.map((r) => r.result));
    expect(rows({}).map((r) => r.undone_under)).toEqual([undefined, undefined]);
  });

  it('cannot be said by the tester: an answer naming it is rejected', () => {
    const out = judge(stored(answer({}, { undone_under: 'c2' }))) as unknown as { status: string };
    expect(out.status).toBe('unverified');
  });
});


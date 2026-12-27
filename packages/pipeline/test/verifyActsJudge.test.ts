import { describe, expect, it } from 'vitest';
import { fitVerifyResult, RESULT_MAX_BYTES, type JourneyResult } from '@fx/core/src/verify/rows.js';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { viewJourney } from '@fx/core/src/work-items/verifyDetail.js';
import { sandboxAnswerEnvelope } from '@fx/runner';
import { judgeActs, shadowOf } from '../src/verify/actsJudge.js';
import type { ShadowNoted } from '@fx/core/src/verify/rows.js';
import { sandboxVerdict } from '../src/verify/sandboxVerdict.js';

/** Item 427 step 3: the judge by the server's record of acts, in shadow. It is compared with the verdict and nothing reads it. */
const look = { dialogs: 0, backs: 0 };
const open = { t: 'open', before: look, after: look, writes: 0, quiet: 0 };
const press = (words: string[], patch: Record<string, unknown> = {}) => ({ t: 'click', role: 'button', words, before: look, after: look, writes: 0, quiet: 0, ...patch });
const seen = { before: 'seen', after: 'seen', reloaded: 'seen' };
const answerWith = (list: unknown[], kept: Record<string, unknown> = {}, patch: Record<string, unknown> = {}) => ({
  acts_v: 2, writes_seen: { c1: 0 }, acts: { journeys: { c1: { more: false, list, facts: [seen], ...kept } } }, ...patch,
});
const backOut = [open, press(['delete'], { after: { dialogs: 1, backs: 1 } }), press(['keep'], { before: { dialogs: 1, backs: 1 } })];

describe('the judge by acts', () => {
  it('passes a back-out that the server saw do nothing', () => {
    expect(judgeActs(answerWith(backOut), 'c1')).toEqual([]);
  });

  it.each([
    ['a write the count saw', answerWith(backOut, {}, { writes_seen: { c1: 1 } }), ['wrote']],
    ['no write count', answerWith(backOut, {}, { writes_seen: {} }), ['writes_unknown']],
    ['a save that is not counted as one', answerWith([open, press(['keep'], { quiet: 1 })]), ['uncounted_write']],
    ['storage changed by an act', answerWith([open, press(['keep'], { stored: 2 })]), ['storage_changed']],
    ['storage changed between acts', answerWith([open, press(['keep'], { stored_between: 1 })]), ['storage_changed']],
    ['a write no act holds', answerWith(backOut, { loose: { writes: 1, quiet: 0 } }), ['wrote']],
    ['storage changed with no point being checked', answerWith(backOut, {}, { acts: { rest: { writes: 0, quiet: 0, stored: 1 }, journeys: { c1: { more: false, list: backOut, facts: [seen] } } } }), ['storage_changed']],
    ['a failed act', answerWith([open, press(['keep'], { failed: true })]), ['act_failed']],
    ['an act not seen', answerWith([open, press(['keep'], { unseen: true })]), ['act_unseen']],
    ['no look after the act', answerWith([open, press(['keep'], { after: undefined })]), ['act_unseen']],
    ['a confirm in the question', answerWith([open, press(['ok'], { before: { dialogs: 1, backs: 1 } })]), ['confirmed']],
    ['Delete that opens no question', answerWith([open, press(['delete'])]), ['delete_outside_question']],
    ['the Delete key with no question', answerWith([open, { t: 'key', key: 'delete', before: look, after: look, writes: 0, quiet: 0 }]), ['delete_outside_question']],
    ['Enter on a button we have no word for', answerWith([open, { ...press([]), t: 'key', key: 'enter' }]), ['unknown_button']],
    ['a quoted line never read where it speaks', answerWith(backOut, { facts: [seen, { before: 'seen', after: 'absent', reloaded: 'unread' }] }), ['fact_unread']],
    ['no quoted line at all', answerWith(backOut, { facts: [] }), ['fact_unread']],
    ['only the act\'s own read after typing', answerWith([open, { t: 'type', before: look, after: look, writes: 0, quiet: 0 }], { facts: [{ before: 'seen', after: 'seen', reloaded: 'unread' }] }), ['fact_unread']],
  ])('holds %s', (_name, answer, why) => {
    expect(judgeActs(JSON.parse(JSON.stringify(answer)) as Record<string, unknown>, 'c1')).toEqual(why);
  });

  it.each([
    ['an act without a write count', answerWith([open, press(['keep'], { writes: undefined })])],
    ['an act without the other count', answerWith([open, press(['keep'], { quiet: undefined })])],
    ['a damaged sum of loose writes', answerWith(backOut, { loose: {} })],
  ])('holds %s as no record, never as nothing written', (_name, answer) => {
    expect(judgeActs(JSON.parse(JSON.stringify(answer)) as Record<string, unknown>, 'c1')).toEqual(['no_record']);
  });

  it.each(['save', 'apply'])('holds a %s outside a question that sent nothing, whatever opened after it', (word) => {
    expect(judgeActs(answerWith([open, press([word])]), 'c1')).toEqual(['save_unsent']);
    expect(judgeActs(answerWith([open, press([word], { after: { dialogs: 1, backs: 1 } })]), 'c1')).toEqual(['save_unsent']);
  });

  it.each([
    ['a clickable element that is no button', press([], { role: 'link' }), ['pressed_other']],
    ['a button calling itself cancel, with no question to close', press(['cancel']), ['pressed_back']],
    ['a button that claims to have opened a question', press([], { after: { dialogs: 1, backs: 0 } }), ['opened_by_page']],
  ])('passes %s and counts it apart', (_name, act, noted) => {
    const answer = answerWith([open, act]);
    const got = new Set<ShadowNoted>();
    expect(judgeActs(answer, 'c1', got)).toEqual([]);
    expect([...got]).toEqual(noted);
    expect(shadowOf(answer, 'c1')).toEqual({ v: 1, why: [], noted });
  });

  it.each([
    ['a quoted line seen only between the acts', answerWith(backOut, { facts: [{ before: 'absent', between: 'seen', after: 'absent', reloaded: 'unread' }] }), ['fact_unread'], ['fact_between']],
    ['a click that failed and then worked', answerWith([open, press(['keep'], { failed: true, after: { dialogs: 0, backs: 0 }, before: { dialogs: 1, backs: 1 } }), press(['keep'], { before: { dialogs: 1, backs: 1 } })]), ['act_failed'], ['retried_click']],
    ['a Close button', answerWith([open, press(['close'], { before: { dialogs: 1, backs: 0 } })]), ['unknown_button'], ['menu_or_close']],
    ['a button that opens a menu', answerWith([open, press([], { popup: true })]), ['unknown_button'], ['menu_or_close']],
    ['a point that only downloads', answerWith([open, press([], { t: 'download', role: 'link' })], { facts: [{ before: 'seen', after: 'unread', reloaded: 'unread' }] }), ['fact_unread'], ['pressed_other', 'download_only']],
    ['Tab or an arrow key, still read as typing', answerWith([open, { t: 'key', key: 'move', before: look, after: look, writes: 0, quiet: 0 }], { facts: [{ before: 'seen', after: 'seen', reloaded: 'unread' }] }), ['fact_unread'], ['moved_by_key']],
  ])('counts %s and leaves the verdict as it was', (_name, answer, why, noted) => {
    const got = new Set<ShadowNoted>();
    expect(judgeActs(JSON.parse(JSON.stringify(answer)) as Record<string, unknown>, 'c1', got)).toEqual(why);
    expect([...got].sort()).toEqual([...noted].sort());
  });

  it('notes nothing on a back-out that closed its question', () => {
    expect(shadowOf(answerWith(backOut), 'c1')).toEqual({ v: 1, why: [] });
  });

  it('takes a reload\'s read after typing', () => {
    expect(judgeActs(answerWith([open, { t: 'type', before: look, after: look, writes: 0, quiet: 0 }]), 'c1')).toEqual([]);
  });

  it.each([
    ['no record', {}],
    ['another point only', answerWith(backOut, {}, { acts: { journeys: {} } })],
    ['a cut list', answerWith(backOut, { more: true })],
    ['an empty list', answerWith([])],
    ['a damaged act', answerWith([open, 'x'])],
  ])('holds %s as no record', (_name, answer) => {
    expect(judgeActs(answer, 'c1')).toEqual(['no_record']);
  });

  it('says nothing of a record of another version', () => {
    expect(shadowOf({ ...answerWith(backOut), acts_v: 1 }, 'c1')).toBeUndefined();
  });
});

describe('the shadow entry beside the verdict', () => {
  it('goes before any real step text is cut, when the result is near the table limit', () => {
    const step = { did: 'a', dom_fact: 'x'.repeat(RESULT_MAX_BYTES - 700) };
    const entry = { id: 'c1', result: 'pass' as const, steps: [step], console_errors: 0, undo_checked: true, reloaded: true };
    const why = Array.from({ length: 40 }, () => 'uncounted_write' as const);
    const [kept] = fitVerifyResult([{ ...entry, shadow: { v: 1, why } }]);
    expect(kept).not.toHaveProperty('shadow');
    expect(kept!.steps[0]!.dom_fact).toBe(step.dom_fact);
  });

  const JOURNEYS: Journey[] = [{ id: 'c1', source: 'criterion', text: 'The list shows its count', change: 'none' }, { id: 'c2', source: 'criterion', text: 'The filter keeps its value', change: 'none' }];
  const context = { runId: 'run-1', origin: 'https://app.example.test', testAccountLabel: 'octo', saves: true };
  const point = (id: string, result = 'pass') => ({ id, result, steps: [{ did: 'opened the page', dom_fact: '3 items' }], console_errors: 0, undo_checked: true, reloaded: true, kept: 'nothing' });
  const list = { entries: [], more: false };
  const answer = (extra: Record<string, unknown>) => ({
    schema: 1, refusals: { journeys: { c1: list, c2: list }, outside: list }, journeys: [point('c1'), point('c2', 'blocked')], signed_in_as: 'octo',
    writes_seen: { c1: 0, c2: 0 }, reloads_seen: { c1: 1, c2: 1 }, acted: ['c1'], seen_after_reload: ['c1'], ...extra,
  });
  const judged = (extra: Record<string, unknown>) =>
    sandboxVerdict(JOURNEYS, sandboxAnswerEnvelope('run-1', { ok: true, origin: context.origin, answer: answer(extra) }), context).input as unknown as { result: JourneyResult[] };

  it('stands on a no-change point the tester passed, and changes nothing else of the result', () => {
    const without = judged({});
    const withRecord = judged({ acts_v: 2, acts: { journeys: { c1: { more: false, list: [open, press(['keep'], { stored: 1 })], facts: [seen] } } } });
    expect(withRecord.result[0]!.shadow).toEqual({ v: 1, why: ['storage_changed'], noted: ['pressed_back'] });
    expect(withRecord.result[1]).not.toHaveProperty('shadow');
    expect(withRecord.result.map(({ shadow: _shadow, ...r }) => r)).toEqual(without.result);
    expect({ ...withRecord, result: null }).toEqual({ ...without, result: null });
  });

  it('is not sent to the page, and is the first thing dropped from a result too large to store', () => {
    const entry = { id: 'c1', result: 'pass' as const, steps: [{ did: 'a', dom_fact: 'b' }], console_errors: 0, undo_checked: true, reloaded: true, shadow: { v: 1 as const, why: ['wrote' as const] } };
    const view = viewJourney({ id: 'c1', source: 'criterion', text: 't' }, entry, true, null, 'playwright_sandbox');
    expect(view).toMatchObject({ id: 'c1' });
    expect(JSON.stringify(view)).not.toContain('shadow');
    const big = fitVerifyResult([{ ...entry, console_kinds: ['x'.repeat(RESULT_MAX_BYTES)] }]);
    expect(big[0]).not.toHaveProperty('shadow');
  });
});

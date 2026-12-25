import { describe, expect, it } from 'vitest';
import { HELD_SENTENCES } from '@fx/core/src/verify/why.js';
import { viewJourney } from '@fx/core/src/work-items/verifyDetail.js';
import { sandboxAnswerEnvelope } from '@fx/runner';
import { sandboxVerdict } from '../src/verify/sandboxVerdict.js';

/**
 * D#6: a point that only backs out passes only where the page was read on a load after the last action. Where that one read is missing, the card has to say so,
 * and never that the words ask for a change. The same from the browser server's own answer: fx-runner's test/verifyBrowser/readAfterLast.test.ts.
 */
const ORIGIN = 'https://app.example.test';
const TEXT = 'Press Delete on a row, press Escape: the row is back and the dialog stays open. Press Escape again: the dialog closes.';

/** `read`: the server saw a fact read on a load after the last action. */
function judged(read: boolean, patch: { text?: string; kept?: string } = {}) {
  const empty = { entries: [], more: false };
  const answer = {
    schema: 1,
    refusals: { journeys: { c5: empty }, outside: empty },
    journeys: [{ id: 'c5', result: 'pass', ...(patch.kept === '' ? {} : { kept: patch.kept ?? 'nothing' }), steps: [{ did: 'reloaded and pressed Escape', dom_fact: 'My wallpapers' }], console_errors: 0, undo_checked: true, reloaded: true }],
    signed_in_as: 'octo', writes_seen: { c5: 0 }, reloads_seen: { c5: 1 }, acted: ['c5'], seen_after_reload: read ? ['c5'] : [],
  };
  const out = sandboxVerdict([{ id: 'c5', source: 'criterion', text: patch.text ?? TEXT, change: 'none' }], sandboxAnswerEnvelope('run-1', { ok: true, origin: ORIGIN, answer }), { runId: 'run-1', origin: `${ORIGIN}/`, testAccountLabel: 'octo', saves: true }).input;
  const result = out.result![0]!;
  return { status: out.status, held: result.held_by, why: viewJourney({ id: 'c5', source: 'criterion', text: patch.text ?? TEXT } as never, result, true, null, 'playwright_sandbox')!.why };
}

describe('D#6: the read after the last action', () => {
  it('passes with it, and without it is held for that, not for the words', () => {
    expect(judged(true)).toMatchObject({ status: 'verified' });
    expect(judged(false)).toEqual({ status: 'unverified', held: 'not_read_after_last', why: HELD_SENTENCES.not_read_after_last });
  });

  it('a missing read is what is named where the tester also left out what it saved', () => {
    expect(judged(false, { kept: '' })).toMatchObject({ held: 'not_read_after_last' });
    expect(judged(true, { kept: '', text: 'The dialog stays open' })).toMatchObject({ held: 'kept_not_said' });
  });

  it('every reason that would still hold it is named at once, so that one attempt tells them all', () => {
    expect(judged(false, { kept: '', text: 'The dialog stays open' }).why).toBe(`${HELD_SENTENCES.not_read_after_last} It is also held because the tester did not say whether it saved anything.`);
    const words = judged(false, { text: 'Press Delete on a row, press Escape: the "Sea" row glows and the dialog stays open.' });
    expect(words.why).toContain('It is also held because the page was not read again after the last action.');
    const saidSaved = judged(false, { kept: 'server' });
    expect(saidSaved.held).toBe('said_saved');
    expect(saidSaved.why).toContain('It is also held because the page was not read again after the last action.');
  });

  it('a reason stored twice is written once', () => {
    const view = viewJourney({ id: 'c5', source: 'criterion' }, { id: 'c5', result: 'blocked', steps: [], console_errors: 0, undo_checked: true, reloaded: true, held_by: 'not_read_after_last', held_also: ['kept_not_said', 'kept_not_said', 'not_read_after_last'] }, true, null, 'playwright_sandbox')!;
    expect(view.why).toBe(`${HELD_SENTENCES.not_read_after_last} It is also held because the tester did not say whether it saved anything.`);
  });

  it('names the unread part where the words say something is kept, too', () => {
    const out = judged(true, { text: 'Press Delete on a row, press Escape: the "Sea" row is still glowing and stays put.' });
    expect(out.held).toBe('words_say_kept');
    expect(out.why).toContain("did not read \"the 'Sea' row is still glowing\"");
  });

  it('verifies a row whose two buttons come back, named in quotes, and names the first part where one is something else', () => {
    const point = 'With a row asking, Escape puts the row back to "Apply"/"Delete", the dialog stays open; Escape again still closes the dialog.';
    expect(judged(true, { text: point })).toMatchObject({ status: 'verified' });
    const other = judged(true, { text: point.replace('"Apply"', '"Halted"') });
    expect(other.status).toBe('unverified');
    expect(other.why).toContain('did not read "Escape puts the row back to \'Halted\'');
  });

  it('where the words would hold it with the read too, the card says the words', () => {
    for (const read of [true, false]) {
      const out = judged(read, { text: 'Press Delete on a row, press Escape: the "Sea" row glows and the dialog stays open.' });
      expect(out.held).toBe('words_ask_change');
      expect(out.why).toContain("the point's words ask for one");
      expect(out.why).toContain("did not read \"the 'Sea' row glows\"");
    }
  });
});

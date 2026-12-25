import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { sandboxAnswerEnvelope } from '@fx/runner';
import { sandboxVerdict, type SandboxVerdictContext } from '../src/verify/sandboxVerdict.js';

const ORIGIN = 'https://app.example.test';
const CONTEXT: SandboxVerdictContext = { runId: 'run-1', origin: `${ORIGIN}/`, testAccountLabel: 'octo', saves: true };
const list = (extra: Record<string, unknown> = {}, entries: unknown[] = []) => ({ entries, more: false, ...extra });
const wrote = (...writes: string[]) => ({ saved: true, wrote: writes });
const DELETE = 'DELETE /api/v1/account/wallpapers/w1';

/** One passed point, judged as the sandbox check's answer is. */
function judge(point: Journey, said: Record<string, unknown>, own: unknown, writes: number, seen = true, extra: Record<string, unknown> = {}) {
  const journey = { id: point.id, result: 'pass', steps: [{ did: 'Read the page after a reload', dom_fact: 'My wallpapers, empty' }], console_errors: 0, undo_checked: false, reloaded: true, ...said };
  const answer = {
    schema: 1, signed_in_as: 'octo', journeys: [journey], reloads_seen: { [point.id]: 1 }, writes_seen: { [point.id]: writes },
    refusals: { journeys: { [point.id]: own }, outside: list() }, acted: [point.id], seen_after_reload: seen ? [point.id] : [], ...extra,
  };
  return sandboxVerdict([point], sandboxAnswerEnvelope('run-1', { ok: true, origin: ORIGIN, answer }), CONTEXT);
}

describe('D#6: a deletion the server itself recorded needs no phrase from the tester', () => {
  const point: Journey = { id: 'c4', source: 'criterion', text: 'Delete the practice picture for good: after a reload it is gone', change: 'picture' };
  const left = { put_back_by_server: true };

  it.each([undefined, 'nothing', 'browser'])('passes when the tester said %s and the record holds its accepted delete', (kept) => {
    const out = judge(point, { ...left, ...(kept === undefined ? {} : { kept }) }, list(wrote(DELETE)), 1);
    expect(out.input).toMatchObject({ status: 'verified', result: [{ id: 'c4', result: 'pass', noted: { mark: 'picture', wrote: 1, ...(kept === undefined ? {} : { kept }) } }] });
    expect(out.needsRecord).toEqual([{ id: 'c4', thing: 'picture' }]);
    expect(out).toMatchObject({ savedOnServer: 1, serverUndo: 1 });
  });

  it.each([
    ['there is no write of its own', list(), 0, 'put_back_unsaved'],
    ['its write was of another thing', list(wrote('POST /api/v1/discussions/d1/comments')), 1, 'put_back_unsaved'],
    ['the app refused the write', list({}, [{ method: 'DELETE', path: '/api/v1/account/wallpapers/w1', kind: 'write', why: '403', count: 1 }]), 1, 'app_refused'],
  ])('is held when %s', (_name, own, writes, heldBy) => {
    const out = judge(point, left, own, writes);
    expect(out.input).toMatchObject({ status: 'unverified', result: [{ id: 'c4', result: 'blocked', held_by: heldBy }] });
    expect(out.needsRecord).toBeUndefined();
  });

  const TAKEN = [
    ['Deleting a comment removes it', 'comment', 'DELETE /api/v1/comments/c1'],
    ['Dismissing a notice removes it from the list', 'notice', 'POST /api/v1/account/notices/n1/dismiss'],
    ['Removing the exclusion brings the file back', 'exclude-rule', 'DELETE /api/v1/context-rules/r1'],
    ['Closing removes the item from the list', 'item', 'POST /api/v1/work-items/i1/close'],
    ['Erase the comment', 'comment', 'DELETE /api/v1/comments/c1'],
  ] as const;

  it.each(TAKEN.flatMap((row) => [[...row, 'server'], [...row, 'nothing']] as const))('counts the write that takes away: %s (%s, %s, tester said %s)', (text, change, write, kept) => {
    expect(judge({ ...point, text, change }, { undo_checked: true, kept }, list(wrote(write)), 1).input).toMatchObject({ status: 'verified' });
  });

  it.each([
    ['Deleting a comment removes it', 'server', 'other_thing_saved'], ['Deleting a comment removes it', 'nothing', 'mark_needs_change'],
    ['Erase the comment', 'server', 'other_thing_saved'], ['The comment is gone once you discard it', 'server', 'other_thing_saved'],
    ['Clear away your comment', 'server', 'other_thing_saved'], ['Dismiss the comment', 'server', 'other_thing_saved'],
  ])('does not take a new comment for a deleted one: %s (tester said %s)', (text, kept, heldBy) => {
    const posted = judge({ ...point, text, change: 'comment' }, { undo_checked: true, kept }, list(wrote('POST /api/v1/discussions/d1/comments')), 1);
    expect(posted.input).toMatchObject({ status: 'unverified', result: [{ result: 'blocked', held_by: heldBy }] });
    expect(posted.needsRecord).toBeUndefined();
  });

  it.each([
    ['Removing the exclude rule brings the file back', 'exclude-rule', 'PUT /api/v1/context-rules'],
    ['Deleting a comment removes it', 'comment', 'PATCH /api/v1/comments/c1'],
    ['Delete takes the picture away', 'picture', 'POST /api/v1/account/wallpapers'],
  ] as const)('asks for the delete route where the app has one: %s', (text, change, write) => {
    expect(judge({ ...point, text, change }, { undo_checked: true, kept: 'server' }, list(wrote(write)), 1).input).toMatchObject({ status: 'unverified', result: [{ result: 'blocked', held_by: 'other_thing_saved' }] });
  });

  it.each(['Excluding a file removes it from the list', 'Ignore a folder and it is removed from what the agent reads'])('counts the saved rule where excluding is the action: %s', (text) => {
    expect(judge({ ...point, text, change: 'exclude-rule' }, { undo_checked: true, kept: 'server' }, list(wrote('PUT /api/v1/context-rules')), 1).input).toMatchObject({ status: 'verified' });
  });

  it.each(['Removing the exclude rule brings the excluded file back', 'The exclusion is deleted and the file is no longer ignored', 'Excluding can be undone: remove the rule', 'Remove the pattern that excludes logs', 'Remove a hidden file from the exclude list', 'Clicking Remove on a path in the exclude list stops hiding it', 'Undo excluding a file: the row is removed', 'Ignoring stops once the path is removed', 'Stop ignoring a path removes it from the list'])('asks for the DELETE where the rule itself goes: %s', (text) => {
    expect(judge({ ...point, text, change: 'exclude-rule' }, { undo_checked: true, kept: 'server' }, list(wrote('PUT /api/v1/context-rules')), 1).input).toMatchObject({ result: [{ result: 'blocked', held_by: 'other_thing_saved' }] });
  });

  it('does not take an empty line that is "gone" for a deletion', () => {
    const made: Journey = { ...point, text: 'A posted comment shows and the empty line is gone', change: 'comment' };
    expect(judge(made, { undo_checked: true, kept: 'server' }, list(wrote('POST /api/v1/discussions/d1/comments')), 1).input).toMatchObject({ status: 'verified' });
  });

  it('is held when the tester claims a save the record does not hold', () => {
    expect(judge(point, { ...left, kept: 'server' }, list(), 1).input).toMatchObject({ result: [{ result: 'blocked', held_by: 'no_write_seen' }] });
  });

  it.each(['browser', 'server', undefined])('says the mark is wrong when a browser-kept point made an accepted server write (tester said %s)', (kept) => {
    const out = judge({ ...point, change: 'wallpaper' }, { ...left, ...(kept === undefined ? {} : { kept }) }, list(wrote(DELETE)), 1);
    expect(out.input).toMatchObject({ status: 'unverified', reason: 'journey_blocked', detail: 'save_unclear', result: [{ result: 'blocked', held_by: 'mark_unfit', noted: { mark: 'wallpaper', wrote: 1 } }] });
    expect(out.needsRecord).toBeUndefined();
  });

  it('keeps the first console error with the point, and judges the same', () => {
    const out = judge(point, left, list(wrote(DELETE)), 1, true, { console_first: { c4: 'Failed to load resource', c9: 'not a point of this row' } });
    expect(out.input).toMatchObject({ status: 'verified', result: [{ console_first: 'Failed to load resource' }] });
  });
});

describe('D#6: a point that changes nothing, whose words say something stays on screen', () => {
  // A point the Spec-time check lets through (`wordsAgainstMark`), as every point that reaches a tester was.
  const point: Journey = { id: 'c5', source: 'criterion', text: 'Escape only takes the question back and the dialog stays open. A second Escape closes the dialog.', change: 'none' };

  it('passes on no write at all and a page read after the reload', () => {
    expect(judge(point, { kept: 'nothing', undo_checked: true }, list(), 0).input).toMatchObject({ status: 'verified', result: [{ id: 'c5', result: 'pass' }] });
  });

  // A point the closed rule of backing out reads clause by clause.
  const backsOut: Journey = { ...point, text: 'Keep puts the row back as it was. Escape does the same and does not close the dialog.' };

  it.each([undefined, 'nothing'])('passes a point that only backs out, with all of our own proof (tester said %s)', (kept) => {
    const said = { undo_checked: true, ...(kept === undefined ? {} : { kept }) };
    expect(judge(backsOut, said, list(), 0, true).input).toMatchObject({ status: 'verified', result: [{ id: 'c5', result: 'pass' }] });
  });

  it.each([
    ['the page was not read after the reload', {}, list(), 0, false],
    ['a write was counted', {}, list(), 1, true],
    ['it has a write of its own that the count missed', {}, list(wrote(DELETE)), 0, true],
    ['there is no page fact', { steps: [] }, list(), 0, true],
  ])('does not pass it when %s', (_name, said, own, writes, seen) => {
    expect(judge(backsOut, { undo_checked: true, ...said }, own, writes, seen).input.status).not.toBe('verified');
  });

  it.each([
    ['a write was counted', { kept: 'nothing' }, list(), 1, true],
    ['it has a write of its own', { kept: 'nothing' }, list(wrote(DELETE)), 1, true],
    ['the tester says the server saved something', { kept: 'server' }, list(), 0, true],
    ['the tester says nothing about what it saved', {}, list(), 0, true],
    ['the page was not read after the reload', { kept: 'nothing' }, list(), 0, false],
  ])('goes to a person when %s', (_name, said, own, writes, seen) => {
    expect(judge(point, { undo_checked: true, ...said }, own, writes, seen).input).toMatchObject({ status: 'unverified', result: [{ id: 'c5', result: 'blocked' }] });
  });

  it.each([
    'Drag a card to Done: it stays in Done', 'The deleted comment stays gone', 'The new name stays', 'The item stays closed', 'The choice stays when you reload the page',
    'The window stays open when you come back tomorrow', 'The panel is still open the next time the app is opened', 'The menu stays open again later',
    'The panel stays open after you sign in again', 'The window stays open on the next visit', 'The menu stays open the next day',
    'The dialog stays open across reloads','The dialog stays open when you reload the page', 'The dialog stays open and the card stays in Done','The row is still selected', 'The switch puts the list in order',
    'The button closes the issue', 'Press Close on the discussion: this closes it', 'The dialog stays open after a reload', 'The row is kept in the list and remembered',
    // A broken save: the page shows the new value and nothing was ever sent. The record is as clean as for a point that changes nothing, so the words must hold it.
    'Press Save: the new name is shown',
    // A broken delete, and a Cancel that does something: nothing was sent, and the words must hold them.
    'Press Delete on a row, answer the question with Delete: the list has two rows', 'Press Delete on a row and choose Delete in the question: two rows are left',
    'Press Delete on a row, then the Delete button in the question: two rows are left', 'Press Delete on a row: a question asks whether to delete it. Press Enter: the list has two rows',
    'Click Remove on a row, answer the question: the count goes down', 'Press Remove on a row: no question is asked and the count goes down',
    'Press Cancel in the menu of the run: the run shows Halted', 'Press Cancel and answer the question: the plan is Free',
  ])('still goes to a person when the words speak of keeping or changing: %s', (text) => {
    expect(judge({ ...point, text }, { kept: 'nothing', undo_checked: true }, list(), 0).input).toMatchObject({ status: 'unverified', result: [{ result: 'blocked', held_by: expect.stringMatching(/^words_(?:ask_change|say_kept)$/) }] });
  });
});

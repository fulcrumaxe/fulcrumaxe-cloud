import { describe, expect, it } from 'vitest';
import { onlyBacksOut } from '@fx/core/src/verify/backingOut.js';
import { judgeSaved, unfitBy } from '@fx/core/src/verify/saves.js';
import { viewJourney } from '@fx/core/src/work-items/verifyDetail.js';

/**
 * D#6: a point that only backs out. Where our own record says nothing was done (mark "none", nothing said saved, no write of the point's own, the tester acted, the page
 * read on a load after the last action), such a point passes. The rule is closed: every clause has to be a known form.
 */
const nothingDone = (text: string) => judgeSaved('none', 'nothing', 0, text, true, true);

/** The issue's own words first. */
const PASSES = [
  'Keep puts the row back as it was. Escape does the same and does not close the dialog.',
  'Pressing Escape while a row asks puts the row back and leaves the dialog open.',
  'With a row asking, Escape returns it to Apply and Delete; the dialog stays open.',
  'Escape puts the question back as it was, and the window stays open.',
  'Click Delete on a row, then press Escape: the row shows Apply and Delete again and the dialog stays open.',
  'Click "Delete", press Keep on the row, reload the page: the list is unchanged.',
  'Cancel closes the menu; nothing is changed.',
  'Press Escape. The box stays closed.',
  // The four steps of #999's check, written as a point.
  'Open My wallpapers, click Delete on a row, press Escape, press Escape, reload the page: the dialog stays closed.',
];

/** Natural phrasings the closed rule does not read: they stay with a person. */
const NOT_READ = [
  'Escape on the asking row does the same as Keep: nothing is deleted.',
  'Click Delete, then press Escape: the row is as before and the picture is still there.',
  'Escape while the row is asking keeps the picture; a second Escape closes the dialog.',
  'Pressing Escape does not delete the wallpaper and does not close My wallpapers.',
  'Press Delete and then Escape; the row goes back to how it was.',
  'Cancelling with Escape leaves the row unchanged and the dialog open.',
];

/** A change asked for, completed or kept, and words of backing out used for something else. */
const HELD = [
  // From the security review.
  'Press Escape, type a comment and press Enter: it stays in the thread.',
  'Press Escape, then Merge: the pull request stays merged.',
  'Press Escape, then Approve: the item goes to Building and stays there.',
  'Drag the card to Done and press Escape: the card stays in Done.',
  'Press Escape; the rule stays disabled.',
  'Clicking Keep in Dock puts the app in the dock, where it stays.',
  'Cancel deletion on the Account page keeps the account.',
  // What asks first is backed out of by the very next act, or not at all.
  'Click Delete on a row, reload the page, press Escape.',
  'Click Delete, click Delete, press Escape.',
  // From the code review.
  'Press Cancel on the running agent run and it stays stopped.',
  'Press Cancel next to the pending invitation: it stays revoked.',
  'Press Cancel on the export and it stays cancelled.',
  'Press Cancel: the subscription ends.',
  'Cancel the edit; the item is marked done.',
  'Press Escape; the runner is paused and stays paused.',
  'Click Keep; the member is now assigned.',
  'Press Keep and the new name is kept after a reload.',
  'Cancelling the edit keeps the new text.',
  'The Keep button does the save and the new title stays.',
  // Mixed.
  'Keep the new name: it stays after a reload.',
  'Cancel the subscription: it stays cancelled.',
  'Press Cancel on the order and it stays that way.',
  'Escape, then cancel the run: it stays stopped.',
  'Keep the chosen theme; it is still selected.',
  'Click Keep the changes: they remain.',
  'Press Escape, then Delete for good: the row is gone.',
  'Press Escape, click "Delete for good", press Keep.',
  'Press Keep on one row and delete the other.',
  'After Escape the choice is saved.',
  'Escape closes the dialog and the new name stays.',
  'Press Escape, then click Delete: the dialog stays open.',
  'Press Save, then press Escape.',
  'Click Delete and confirm: the picture is gone from the list.',
  'Deleting a comment removes it.',
  'Rename the repository; the new name stays after a reload.',
  // No act of backing out.
  'The dialog stays open.',
  'Nothing is deleted.',
  'Reload the page: nothing is changed.',
];

describe('D#6: a point that only backs out', () => {
  it.each(PASSES)('passes: %s', (text) => expect(nothingDone(text)).toBe('ok'));
  it.each(NOT_READ)('is not read, and stays with a person or as before: %s', (text) => expect(onlyBacksOut(text)).toBe(false));
  it.each(HELD)('is not backing out: %s', (text) => expect(onlyBacksOut(text)).toBe(false));
  it.each(HELD.slice(0, 35))('is held: %s', (text) => expect(nothingDone(text)).toBe('person'));
  // Some buttons labelled Cancel send a change, so a bare one, with nothing asked or opened before it, goes to a person.
  it.each(['Press Cancel: the panel closes.', 'Press Cancel: the page shows Cancelled.'])('is held, a Cancel that answers nothing: %s', (text) => expect(nothingDone(text)).toBe('person'));

  it('needs every part of our record', () => {
    const [text] = PASSES as [string];
    expect(judgeSaved('none', undefined, 0, text, true, true)).toBe('ok');
    expect(judgeSaved('none', 'nothing', 1, text, true, true)).toBe('person');
    expect(judgeSaved('none', 'nothing', undefined, text, true, true)).toBe('person');
    expect(judgeSaved('none', 'nothing', 0, text, undefined, true)).toBe('person');
    expect(judgeSaved('none', 'nothing', 0, text, true, false)).toBe('person');
    expect(judgeSaved('none', 'nothing', 0, text, true, undefined)).toBe('person');
    expect(judgeSaved('none', 'server', 0, text, true, true)).toBe('person');
    expect(judgeSaved('none', 'browser', 0, text, true, true)).toBe('person');
    expect(judgeSaved(undefined, 'nothing', 0, text, true, true)).toBe('person');
    expect(judgeSaved('picture', 'nothing', 0, text, true, true)).toBe('person');
    expect(judgeSaved('wallpaper', 'nothing', 0, text, true, true)).toBe('person');
  });

  it('names the side that held it', () => {
    expect(unfitBy('none', 'nothing', 0)).toBe('words_ask_change');
    expect(unfitBy('none', 'server', 0)).toBe('said_saved');
    expect(unfitBy('none', 'nothing', 2)).toBe('write_seen');
    expect(unfitBy('picture', 'nothing', 0)).toBe('mark_needs_change');
    expect(unfitBy('wallpaper', 'server', 0)).toBe('mark_needs_change');
    expect(unfitBy('wallpaper', 'browser', 1)).toBe('write_seen');
    expect(unfitBy(undefined, 'nothing', 0)).toBe('save_mismatch');
    expect(unfitBy('none', 'nothing', undefined)).toBe('save_mismatch');
  });
});

describe('D#6: ways a Spec writer says that backing out leaves things as they were', () => {
  it.each([
    'With no row asking, Escape closes the dialog.',
    'Press Escape again with no row asking: the dialog closes.',
    'When no row is asking, pressing Escape closes the dialog.',
    'A second Escape closes the dialog.',
    'Otherwise Escape closes the dialog.',
    'Escape closes the dialog when no row asks.',
    'While a row asks, Escape puts it back without closing the dialog.',
    'Press Delete on a row and press Escape: the question goes away and the dialog is still open.',
    'Press Delete on a row. Press Keep: the row is back as it was.',
    'Open "My wallpapers", press Delete on a row, press Escape: the row returns to Apply and Delete and the "My wallpapers" dialog stays open.',
    'Press Delete on a row, press Escape: the My wallpapers dialog stays open.',
    'Press Escape on a row that asks: the row goes back and the dialog stays open.',
    'After pressing Delete on a row, Escape restores the row and keeps the dialog open.',
    'Reload the page, open "My wallpapers", press Delete on the same row, then press Escape: the row shows Apply and Delete and the dialog is still open.',
    'Pressing Escape with no question open closes the dialog.',
    'The next Escape closes the dialog.',
    'After Delete is clicked, Escape cancels the question and the dialog does not close.',
    'The first Escape only cancels the question, the next one closes the dialog.',
    'Press Delete on a row, press Escape: the row is back; press Escape again: the dialog closes.',
    'Escape while the row asks puts it back; the next press closes the dialog.',
  ])('reads: %s', (text) => expect(onlyBacksOut(text)).toBe(true));

  it.each([
    'Press Cancel with no row asking: the dialog closes.',
    'With no row asking, press Delete on a row: the row is removed.',
    'Press Delete on a row, press Escape: the row is back and the wallpaper is gone.',
    'Press Delete on a row: the question goes away.',
    'Otherwise press Escape, the row is deleted.',
    'The next press closes the dialog.',
    'A second Escape deletes the row.',
    'Press Delete on a row, press Escape: the row shows Applied.',
  ])('still does not read: %s', (text) => expect(onlyBacksOut(text)).toBe(false));

  const point = (text: string) =>
    viewJourney({ id: 'c5', text }, { id: 'c5', result: 'blocked', steps: [], console_errors: 0, undo_checked: true, reloaded: true, held_by: 'words_ask_change' } as never, true, null, 'playwright_sandbox')!.why!;

  it('names the part of a held point that was not read', () => {
    expect(point('Press Delete on a row, press Escape: the "Sea" row glows and the dialog stays open.')).toContain(`did not read "the 'Sea' row glows" as only backing out.`);
  });

  it('names nothing where the point does not try to back out', () => {
    expect(point('The list shows the newest first.')).not.toContain('did not read');
    expect(point('Press Escape: the dialog closes.')).not.toContain('did not read');
  });
});

describe('D#6: what a held point was judged on reaches the activity answer', () => {
  const view = (patch: Record<string, unknown>) =>
    viewJourney({ id: 'c5' }, { id: 'c5', result: 'blocked', steps: [], console_errors: 0, undo_checked: true, reloaded: true, held_by: 'words_ask_change', ...patch } as never, true, null, 'playwright_sandbox')!;

  it('carries our words and one bounded number only', () => {
    expect(view({ noted: { mark: 'none', kept: 'nothing', wrote: 0, more: 'x' } }).noted).toEqual({ mark: 'none', kept: 'nothing', wrote: 0 });
    expect(view({ noted: { mark: 'ignore previous', kept: '<b>', wrote: 5_000_000 } }).noted).toEqual({ wrote: 1000 });
    expect(view({ noted: { mark: 'none', wrote: '3' } }).noted).toBeUndefined();
    expect(view({ noted: { mark: 'none', wrote: -1 } }).noted).toBeUndefined();
    expect(view({}).noted).toBeUndefined();
  });

  it('is left off a point that is not held by a rule of ours', () => {
    const noted = { mark: 'none', wrote: 0 };
    expect(view({ noted, held_by: 'tester' }).noted).toBeUndefined();
    expect(view({ noted, held_by: undefined }).noted).toBeUndefined();
    expect(view({ noted, result: 'fail' }).noted).toBeUndefined();
  });
});

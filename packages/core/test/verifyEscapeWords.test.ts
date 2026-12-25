/**
 * A "changes nothing" point about the screen: a question taken back, a view that stays or closes, what is not deleted. It passes on a clean record (no write, the
 * server's own read after the last action, the tester acted) only where the words ask for nothing, or where EVERY clause is a known screen form (backingOut.ts).
 * A clean record looks the same where a save or a delete silently does nothing, so one unknown clause leaves the point read by its words alone.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { FORMS, onlyBacksOut, onlyBacksOutByFirstForms, unreadClause } from '../src/verify/backingOut.js';
import { judgeSaved, noneReasons, plannedWords, wordsAgainstMark } from '../src/verify/saves.js';

const PASSES = [
  // The screen alone.
  'Press Delete on a row, press Escape: the question is gone and the row is still there.',
  'Press Delete on a row: a question asks whether to delete it.',
  'Press Delete on a row: the question names the row.',
  'Press Cancel: the dialog closes and the row is listed.',
  'Close the window: the desktop is shown.',
  'Press Cancel: the old name is shown.',
  'Press Escape: the row is still there.',
  'Press Delete on a row, then press Escape: the row goes back and the dialog stays open. Press Escape again: the dialog closes.',
  'With a row asking, Escape takes back the question and the dialog stays open; a second Escape closes it.',
  'Escape takes back the question on the row without closing the dialog. A second Escape closes the dialog.',
  'When the row asks, Escape only takes back that question; the next Escape closes the dialog.',
  'The first Escape takes back the question, the second closes the dialog.',
  'The first Escape cancels the question and keeps the dialog open; the second Escape closes it.',
  'Escape on a row that asks keeps the dialog open.',
  'Escape while the row asks leaves the dialog open and the row as it was.',
  'When the row is asking, Escape puts the row back instead of closing the dialog.',
  'Escape takes back the question instead of closing the dialog.',
  'Escape takes back the question without deleting the wallpaper.',
  'Press Escape on the asking row: nothing is deleted and the dialog is still open.',
  'After pressing Delete, Escape brings the row back; the dialog remains open.',
  'Escape reverts the row to its buttons and the dialog stays.',
  'The row goes back to Apply/Delete on the first Escape; the dialog stays open.',
  'The row returns to Apply/Delete and the wallpaper is still listed after Escape.',
  'The row stays in the list after Escape.',
  'Escape keeps the wallpaper and the dialog stays open.',
  'Escape keeps the row and only closes the question.',
  'The question closes and the dialog stays open.',
  'The question on the row closes but the dialog does not.',
  'Only the question is dismissed by the first Escape.',
  'The first Escape dismisses the confirmation, not the dialog.',
  'The first Escape cancels the delete; a second one closes the dialog.',
  'Escape cancels deleting and the dialog remains.',
  'Escape withdraws the question; the dialog is not closed.',
  'The first Escape restores the row and the second closes the dialog.',
  'With a row asking, the first Escape resets the row and the second closes the dialog.',
  'A second Escape, when no question is open, closes the dialog.',
  'Escape with no question open closes the dialog as before.',
  'Pressing Escape once keeps you in the dialog; pressing it twice closes it.',
  'Escape takes back only the question and focus stays in the dialog.',
  'After the first Escape the focus returns to the Delete button and the dialog stays open.',
  'In My wallpapers, Escape on an asking row leaves the list unchanged and the window open.',
  'Escape takes back the question; the wallpaper is not removed.',
  'The dialog closes only on the second Escape.',
  'Escape answers the question with no, and the dialog keeps showing the list.',
  'Delete asks first. Escape takes it back. Escape again closes the dialog.',
  'Delete asks first; Escape takes that back and leaves My wallpapers open.',
  'Clicking Delete and then pressing Escape removes the question and keeps the wallpaper.',
  'A row asking for confirmation is put back by Escape and the dialog is left open.',
];

/** About the screen only, and still a person's: no form reads them yet. A look costs less than a wrong pass. */
const NOT_READ_YET = [
  'Focus stays on the row after Escape takes back the question.',
  'My wallpapers stays open when Escape takes back a question on a row.',
  'No wallpaper is deleted when Escape takes back the question.',
  'The dialog does not close on the first Escape.',
  'Pressing Escape never deletes a wallpaper: it only takes back the question.',
  'Escape closes the question first and the dialog second.',
];

/** A lasting change, or something to be found again. */
const HELD = [
  'Rename the item: the new name is shown.', 'Press Save: the new title is in the list.', 'Press Save: a message says Saved.', 'Edit the title and press Enter: the new title is shown.',
  'Delete the note: it is gone from the list.', 'Press Delete and confirm: the row is gone.', 'Press Delete, press Escape, press Delete again and confirm: the row is gone.',
  'Add a comment: it is shown.', 'Send the message: it is shown.', 'Upload a picture: it is shown.', 'Dismiss the notice: it does not come back.', 'Turn the switch on: it shows On.',
  'Set the limit to 5: the card shows 5.', 'Drag the card to Done: it is in Done.', 'Mark as read: the badge is gone.', 'Pin the item: it is at the top.', 'Archive the run: it is not in the list.',
  'Close the item: it is in Done.', 'Clear the list: it is empty.', 'Invite a person: they are listed.', 'Press Escape: the draft is kept.', 'Move the window: it stays there.',
  'The order of the rows is remembered.', 'Choose the dark theme: the page is dark.', 'Undo: the row is back.', 'Press Undo: the row is back.',
  'Press Delete on a row: the row is gone.', 'Press Save: the row is still there.', 'Close the item.', 'Press Enter: the new name is shown.',
  'Press Delete on a row: a question appears and the row is gone.', 'Press Delete, press Escape: the row is deleted.', 'Press Escape: the wallpaper is deleted.',
  'Press Delete on a row, press Delete in the question: the row leaves the list.', 'Press Delete on a row, then press Delete again: a question was asked.',
  'Press Delete on a row, then click Delete in the question.', 'Click Delete twice: the row is as it was before Escape.',
  'Press Cancel: the dialog closes and the run stops.', 'Escape closes the dialog and the delete goes through.',
'Press Delete on a row, press Escape, reload: there is one fewer row.',
  'Escape removes the wallpaper.', 'Escape deletes the row.', 'Escape closes the dialog and saves the name.', 'Escape keeps the dialog open and the theme stays dark.',
  'Escape keeps the dialog open and saves the order.', 'Escape keeps the dialog open and keeps the new order.', 'Escape cancels the delete and the theme stays dark.',
  'Escape closes the question and the new name is kept.', 'Escape removes the confirmation email from the list.', 'Escape cancels the delete request.',
  'Escape closes the dialog; the icon stays where you dragged it.', 'Escape: nothing is deleted and the new collection appears.', 'Escape closes the panel and it is remembered.',
  'Press Escape without deleting the draft and it is saved.', 'Escape dismisses the notice.', 'Escape closes the discussion.', 'Escape resets the theme.', 'Escape puts the dock on the left.',
  'The second Escape closes it and saves the draft.', 'Escape closes it.', 'Press Cancel on the run: the run is stopped.', 'Press Close on the discussion: this closes it.',
  // A delete that goes through, however it is answered.
  "Press Delete on a row, answer the question with Delete: the list has two rows.", "Press Delete on a row and choose Delete in the question: two rows are left.",
  "Press Delete on a row, then the Delete button in the question: two rows are left.", "Press Delete on a row: a question asks whether to delete it. Press Enter: the list has two rows.",
  "Press Delete on a row: a question asks. Press the red button: the list has two rows.", "Press Delete on a row, agree to the question: the list has two rows.",
  "Press Delete on a row, press Escape. Press Delete on the row and answer the question with Delete.", "Click Remove on a row, answer the question: the count goes down.",
  "Press Remove on a row: no question is asked and the count goes down.", "Press Delete on a row: the row goes without asking.",
  "Press Delete on a row: the count drops. Escape closes the dialog.", "Press Delete on a row: the row goes. Press Escape: the dialog closes.",
  "Press Remove on a row: the count drops, and Escape does nothing.", "Click Delete, wait instead of pressing Escape: two rows are left.", "Click Delete. Cancel is not offered. Two rows are left.",
  "Press Delete on a row outside the folder: the count drops.", "Press Remove, click elsewhere: access is off.",
  // A Cancel that does something.
  "Press Cancel in the menu of the run: the run shows Halted.", "Press Cancel and answer the question: the plan is Free.", "Press Cancel on the subscription, the question closes: the plan is Free.",
  "Press Cancel in the dialog: the invitation is void.", "Press Cancel in the form: the previous value is overwritten.",
  // What is said after the screen, or about other pages and places.
  "Click Apply: the wallpaper is still shown after the question.", "Answer the question: the wallpaper is still there.", "Apply a wallpaper: the wallpaper is still shown. Escape closes the dialog.",
  "Press Delete on a row, press Escape: the wallpaper is applied.", "Close the panel: it is closed on every page.", "Close the window: it opens at the same place.",
  "Close the window: the draft is there when it opens.",
];

const judge = (text: string, o: { kept?: 'nothing' | undefined; writes?: number; acted?: boolean; read?: boolean } = {}) =>
  judgeSaved('none', 'kept' in o ? o.kept : 'nothing', o.writes ?? 0, text, o.acted ?? true, o.read ?? true);

describe('a point about the screen alone', () => {
  it.each(PASSES)('passes on a clean record: %s', (text) => {
    expect(judge(text)).toBe('ok');
    expect(wordsAgainstMark('none', text)).toBe(false);
    expect(plannedWords(text)).not.toBe('probably');
  });

  it.each(PASSES)('is held where a write was counted: %s', (text) => {
    expect(judge(text, { writes: 1 })).toBe('person');
  });

  it('sets no change word aside without the read or the tester saying it kept nothing', () => {
    const text = 'Escape takes back the question without deleting the wallpaper.';
    for (const o of [{ read: false }, { acted: false }]) expect(judge(text, o), JSON.stringify(o)).toBe('person');
    // Where the server did not say whether the tester acted, nothing is set aside either.
    expect(judgeSaved('none', 'nothing', 0, text, undefined, true)).toBe('person');
  });
});

describe('a point no form reads', () => {
  it.each(NOT_READ_YET)('is a person\'s: %s', (text) => {
    expect(judge(text)).toBe('person');
  });
});

describe('a point that asks for a lasting change', () => {
  it.each(HELD)('is held on a clean record, and the card says so when the Spec is written: %s', (text) => {
    expect(judge(text)).toBe('person');
    expect(plannedWords(text)).not.toBe('ok');
  });

  it.each([...PASSES, ...HELD])('is taken from the browser at Spec time only where the check would hold a tester that acted: %s', (text) => {
    if (wordsAgainstMark('none', text)) expect(judge(text)).toBe('person');
  });

  it('holds a save that silently does nothing: the page changes, nothing is sent', () => {
    expect(judge('Press Save: the new name is shown.')).toBe('person');
  });

  it('says which part of the rule held it', () => {
    const seen = { acted: true, readAfterReload: true };
    expect(noneReasons('nothing', 0, { ...seen, text: 'Press Save: the new name is shown.' })).toEqual(['words_ask_change']);
    expect(noneReasons('nothing', 0, { ...seen, text: 'The chosen order is remembered.' })).toEqual(['words_say_kept']);
  });
});

/** Every slot of an older form, filled, on a point that needs a further one: each was held before the further forms and is held still. */
const FILLED_SLOTS = [
  'Press Cancel: the row is listed, the page shows Halted.', 'Press Cancel: the row is listed and the page reads "Plan ended".', 'Press Delete on a row, press No: the page shows Halted.',
  'Close the window: the window is gone, the page shows Free.', 'Press Cancel: the old name is shown, the row shows Stopped and Done.', 'Press Delete on a row, click elsewhere: the page shows Off.',
  'Press Delete on a row, press Escape: the wallpaper is still there, the page reads "Deleted".',
  // Other text where the two named buttons stand, another act, or another result.
  'With a row asking, Escape puts the row back to "Free"/"Halted", the dialog stays open.', 'With a row asking, Escape puts the row back to "Draft".',
  'With a row asking, Escape puts the row back to the top, the dialog stays open.', 'With a row asking, Escape puts the row back to "Apply"/"Delete" and the plan is Free.',
  'Press Apply with a row asking puts the row back to "Apply"/"Delete".', 'Press Cancel: the row goes back to "Apply"/"Delete".',
  'Press Delete on a row, press Delete: puts the row back to "Apply"/"Delete".', 'Escape with no question open still saves the order.',
  'Escape puts the row back to "Apply"/"Delete"; the next press leaves the "plan is Free" dialog open.',
  // Something strayed between the Delete and its back-out, or only a window was closed.
  'Press Remove: the question disappears. Press Escape.', 'Press Delete on a row. Close the window: the desktop is shown.',
];

describe('a further form and a filled slot never together', () => {
  it.each(FILLED_SLOTS)('is held on a clean record: %s', (text) => {
    expect(onlyBacksOut(text)).toBe(false);
    expect(judge(text)).toBe('person');
  });

  it('marks every form, and marks open each that has a slot', () => {
    const source = readFileSync(new URL('../src/verify/backingOut.ts', import.meta.url), 'utf8');
    // A form added without `closed` or `open`, or left out of FORMS, fails one of these two counts.
    expect(source.match(/new RegExp\(/g)).toHaveLength(3);
    expect(source.match(/(?<![\w.])(?:closed|open)\((?=[`'A-Z])/g)).toHaveLength(FORMS.length);
    const slot = /\bQ\b|\[A-Z\]|\[a-z\]|\\w|\\S|\[\^|\.[+*]/;
    expect(FORMS.filter((one) => slot.test(one.source) && one.slot !== 'open').map((one) => one.source)).toEqual([]);
  });
});

/** Statements a point may carry that no further form may stand beside: ones no form reads, and ones an open slot would take. */
const UNKNOWN = ['the plan is Free', 'the count drops', 'answer the question with Delete', 'no question is asked', 'press Enter', 'the page shows Halted', 'the page reads "Plan ended"'];
describe('one unknown clause takes the further forms away', () => {
  // The points that only the further forms read.
  const byExemption = PASSES.filter((text) => onlyBacksOut(text) && !onlyBacksOutByFirstForms(text));
  const mutated = byExemption.flatMap((text) => {
    const parts = text.replace(/\.$/, "").split(/(?<=[,;:.]) /);
    return UNKNOWN.flatMap((unknown) => parts.map((_part, at) => [...parts.slice(0, at + 1), `${unknown},`, ...parts.slice(at + 1)].join(" ")).concat(`${unknown}: ${text}`));
  });
  it("is read as only backing out by none of them", () => {
    expect(mutated.length).toBeGreaterThan(500);
    expect(mutated.filter((text) => onlyBacksOut(text))).toEqual([]);
  });
});

describe("item 427 step 0", () => {
  it.each([
    'Press Remove, press No: the page shows Remove.',
    'Press Remove, press No: the Cancel everything dialog closes.',
  ])("a button name that fills a slot is a person's: %s", (text) => expect(onlyBacksOut(text)).toBe(false));
  it("a button name outside a slot is not", () => expect(onlyBacksOut('Press Remove, press No: the dialog closes.')).toBe(true));
  it('the card names the clause nobody reads', () => {
    expect(unreadClause('With a row asking, Escape puts that row back to "Apply" and "Delete" and the plan is Free.')).toBe("the plan is Free");
  });
  it('two quoted names joined by "and" are read as the pair', () => {
    expect(onlyBacksOut('With a row asking, Escape puts the row back to "Apply" and "Delete".')).toBe(true);
    expect(onlyBacksOut('With a row asking, Escape puts the row back to "Apply" and "Halted".')).toBe(false);
    expect(onlyBacksOut('With a row asking, Escape puts the row back to "Apply" and "Delete" and the plan is Free.')).toBe(false);
  });
});

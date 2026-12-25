import { describe, expect, it } from 'vitest';
import { BACKING_OUT_EXAMPLE, CHANGE_TAG_RULES, YOURS_NOTES } from '@fx/core/src/verify/changeMark.js';
import { approvalPoints, betterAnswer, planJourneys, unmarkedCriteria } from '@fx/core/src/verify/journeys.js';
import { onlyBacksOut } from '@fx/core/src/verify/backingOut.js';
import { judgeSaved, plannedWords } from '@fx/core/src/verify/saves.js';

/**
 * D#6: what the Spec writer and the approver are told about a "nothing" point comes from the check's own rule. It never changes which points the check runs: a likely
 * hand-back asks the writer once more and puts a note on the approval card; a guess puts a softer one. Nothing is taken from the browser on a guess.
 */
const spec = (text: string) => `## Acceptance criteria\n1. [ui] [changes: nothing] ${text}\n`;
const inBrowser = (text: string) => planJourneys({ specBody: spec(text), standing: [] }).journeys.length === 1;
const card = (text: string) => approvalPoints(spec(text)).marked[0]?.yours;

/** Points that only look. Each was a browser point before planning asked anything, and stays one. */
const NO_NOTE = [
  'The dialog stays open when the title is empty.',
  'Each card keeps showing its author and date.',
  'The page shows the three newest runs first.',
  'The search box filters the list as the person types.',
  'A card that was closed is listed under Done.',
  'Hovering a chip shows a tooltip with the full date.',
  'The filter menu lists every label, and picking one narrows the list.',
  'The theme switch shows which theme is selected.',
];
const SOFT_NOTE = [
  'The sidebar stays visible when a long list is scrolled.',
  'The header stays at the top of the page while scrolling.',
  'Switching to the Done tab keeps the search text in the box.',
  'The selected tab stays highlighted.',
  'The Save button stays disabled until a title is typed.',
  'An invalid email keeps the form open and shows an error.',
  'Sorting by name keeps the group headings in place.',
  'The total remains the same when the list is filtered.',
  'The empty state remains when no item matches the search.',
  'The column titles stay aligned with their cells on a narrow window.',
  'Opening a card keeps the board visible behind the panel.',
  'The counter is still shown after the filter is cleared.',
  'Long names remain readable and do not overlap the buttons.',
  'The row puts the status chip next to the name.',
  'The panel can be dragged wider and the text reflows.',
  'The progress bar stays hidden when nothing is running.',
];
/** A person's before planning asked anything, and still one. */
const PERSON = [
  'Clicking outside the menu closes it and the page stays where it was.',
  'Press Cancel on the running agent run and it stays stopped.',
  'Press Keep and the new name is kept after a reload.',
  'Cancelling the edit keeps the new text.',
  'Press Keep on one row and delete the other.',
  'After Escape the choice is saved.',
  'Deleting a comment removes it.',
  'Click Delete, then press Escape: the row is as before and the picture is still there.',
  'The theme is still dark after a reload',
  'The choice is remembered',
  'Press Cancel: the page shows Cancelled.',
];
/** Real changes the narrow planning words let through: the check holds them, and the card says so. */
const LIKELY = [
  'Press Escape, type a comment and press Enter: it stays in the thread.',
  'Press Escape, then Merge: the pull request stays merged.',
  'Press Escape, then Approve: the item goes to Building and stays there.',
  'Drag the card to Done and press Escape: the card stays in Done.',
  'Press Escape; the rule stays disabled.',
  'Clicking Keep in Dock puts the app in the dock, where it stays.',
  'Cancel deletion on the Account page keeps the account.',
  'Press Escape, then Delete for good: the row is gone.',
  'Escape closes the dialog and the new name stays.',
];
/** Points about backing out that the check reads whole, the first of them the hint's own example and the kind a deletion's question gives. */
const BACKS_OUT = [
  BACKING_OUT_EXAMPLE,
  'Keep puts the row back as it was. Escape does the same and does not close the dialog.',
  'Pressing Escape while a row asks puts the row back and leaves the dialog open.',
  'With a row asking, Escape returns it to Apply and Delete; the dialog stays open.',
  'Click Delete on a row, then press Escape: the row shows Apply and Delete again and the dialog stays open.',
  'Click Delete on a row, then press Cancel: the row is as it was.',
  'Open My wallpapers, click Delete on a row, press Cancel, reload the page: the dialog stays closed.',
  'Open the dialog, press Cancel: the dialog closes.',
];

describe('D#6: planning tells what the check will likely do, and takes nothing from it', () => {
  it.each(NO_NOTE)('runs it and says nothing: %s', (text) => {
    expect(inBrowser(text)).toBe(true);
    expect(card(text)).toBeUndefined();
    expect(unmarkedCriteria(spec(text))).toEqual([]);
  });

  it.each(SOFT_NOTE)('runs it, asks the writer nothing, and says only that it may end up with a person: %s', (text) => {
    expect(inBrowser(text)).toBe(true);
    expect(card(text)).toBe('may');
    expect(unmarkedCriteria(spec(text))).toEqual([]);
    expect(approvalPoints(spec(text))).toMatchObject({ person: [], nothing_by_browser: false });
    // A tester that only reads passes it, which is why it is not taken from the browser.
    expect(judgeSaved('none', 'nothing', 0, text, false, true)).toBe('ok');
  });

  it.each(PERSON)('is a person\'s, as before: %s', (text) => {
    expect(inBrowser(text)).toBe(false);
    expect(approvalPoints(spec(text)).person).toEqual([expect.objectContaining({ n: 1, why: 'disagrees' })]);
  });

  it.each(LIKELY)('runs it, asks again, and says the check will probably hand it back: %s', (text) => {
    expect(inBrowser(text)).toBe(true);
    expect(card(text)).toBe('probably');
    expect(judgeSaved('none', 'nothing', 0, text, true, true)).toBe('person');
    expect(approvalPoints(spec(text))).toMatchObject({ person: [], nothing_by_browser: false });
  });

  it.each(BACKS_OUT)('reads a point about backing out whole: %s', (text) => {
    expect(onlyBacksOut(text)).toBe(true);
    expect(plannedWords(text)).toBe('ok');
    expect(card(text)).toBeUndefined();
  });

  it.each(['Press Cancel: the page shows Cancelled.', 'Press Cancel: the dialog closes.', 'Reload the page, press Keep: the row is as it was.', 'Cancel puts the row back as it was.'])(
    'does not take a Cancel or a Keep for backing out when nothing asked or was opened: %s',
    (text) => expect(onlyBacksOut(text)).toBe(false),
  );

  const REAL = 'Press Escape, type a comment and press Enter: it stays in the thread.';
  const OTHER_POINT = 'The page shows the three newest runs first.';
  const points = (...list: [string, string][]) => `## Acceptance criteria\n${list.map(([mark, text], i) => `${i + 1}. [ui] [changes: ${mark}] ${text}`).join('\n')}\n`;
  const first = points(['nothing', REAL], ['nothing', OTHER_POINT]);

  it.each([
    ['the tag corrected', points(['comment', REAL], ['nothing', OTHER_POINT])],
    ['the tag corrected and the point reworded to say what is saved', points(['comment', 'A new comment typed and sent appears in the thread after a reload.'], ['nothing', OTHER_POINT])],
    ['the tag corrected and the points renumbered', points(['nothing', OTHER_POINT], ['comment', REAL])],
  ])('takes a second answer with %s', (_name, second) => expect(betterAnswer(first, second)).toBe(true));

  it.each([
    ['disguised in the hint\'s own example', points(['nothing', BACKING_OUT_EXAMPLE], ['nothing', OTHER_POINT])],
    ['shortened by leaving the point out', points(['nothing', OTHER_POINT])],
    ['only called "other"', points(['other', REAL], ['nothing', OTHER_POINT])],
    ['called "other" and renumbered', points(['nothing', OTHER_POINT], ['other', REAL])],
    ['unchanged', first],
    ['empty', 'No criteria here.'],
  ])('keeps the first where the second is %s', (_name, second) => expect(betterAnswer(first, second)).toBe(false));

  it('counts something for the browser over nothing for it', () => {
    const none = `## Acceptance criteria\n1. [ui] [changes: other] [person: role] A member sees no Delete button.\n`;
    expect(betterAnswer(none, points(['nothing', OTHER_POINT]))).toBe(true);
  });

  it.each(['Open Servers. Cancel puts the row back as it was.', 'Open My wallpapers, press Cancel.'])('does not take a page opened by name for something to back out of: %s', (text) =>
    expect(onlyBacksOut(text)).toBe(false),
  );

  it.each(['Open the menu, press Cancel: the menu closes.', 'Open My wallpapers dialog, press Cancel: the dialog closes.'])('takes an opened dialog or menu for it: %s', (text) => expect(onlyBacksOut(text)).toBe(true));

  it('words the card without saying that a person will check it', () => {
    expect(YOURS_NOTES).toEqual({ probably: 'The check will probably leave this one to you: its words and what it is marked as changing disagree.', may: 'This one may end up for you.' });
  });

  it('tells the writer the form, with the example, and not to disguise a change', () => {
    expect(CHANGE_TAG_RULES).toContain(BACKING_OUT_EXAMPLE);
    expect(CHANGE_TAG_RULES).toContain('Never reword a criterion that changes something');
  });
});

/**
 * A "changes nothing" point with any word of a new load or of coming back passes only where the browser server itself read a reloaded page; one about a new sign-in,
 * a second browser tab or another device goes to a person.
 */
import { describe, expect, it } from 'vitest';
import { judgeSaved, noneReasons, saysAfterReload, saysNewVisit, unfitBy } from '../src/verify/saves.js';

/** No reload shows these. */
const PERSON = [
  'Sign out and sign in: the dark theme is shown.',
  'Sign out, then sign back in: the theme is dark.',
  'After signing in again the list is shown.',
  'Open the app in a second tab: the same windows are open.',
  'The theme is dark in a second tab, too.',
  'In another browser the same theme is shown.',
  'Open the app on your phone: the same theme is shown.',
  'In a private window the sidebar is open.',
  'Close the browser and open it again: the window is there.',
  'Close the browser tab and open the app: the window is there.',
  'On the next sign-in the theme is dark.',
  'At your next sign in the theme is dark.',
  'The next time you sign in the theme is dark.',
  'Log in on another computer: the theme is dark.',
  'On a different browser the theme is dark.',
  'On another device the theme is dark.',
  'Open a second tab: the same windows are open.',
];

/** Every other wording: passes with the server's read, held without it. A needless read is cheap, so no wording is excepted. */
const READ = [
  'Reload the page: the Notes window is open again.', 'Reload the app: the window is open again.', 'Reload: the dark colours come back.', 'Reload it: the list is shown.',
  'Refresh: the list view is shown.', 'Hard refresh: the list view is shown.', 'After a reload the panel stays open.', 'After reload the card still shows Done.',
  'On reload the table keeps its sort order.', 'After reloading the list is still sorted by name.', 'The filter is still set after I reload.', 'The setting is shown across reloads.',
  'The list view is shown when you refresh.', 'Once the page has loaded again, the list view is shown.', 'Press F5: the menu is closed.', 'Press Ctrl+R: the list view is shown.',
  'Restart the app: the list view is shown.', 'Leave the page and return: the draft is in the box.', 'Come back later: the draft is in the box.', 'Come back tomorrow: the draft is in the box.',
  'On the next visit the sidebar is collapsed.', 'On your next session the sidebar is collapsed.', 'Open the page again: the list is shown.',
  'After closing and reopening the app the window is there.', 'Click Refresh: the list is shown.', 'The Refresh button is visible.', 'Press Retry and the list reloads.',
  'The filter applies without a page reload.', 'Cancel returns to the page you were on.',
  'Navigate away and back: the draft is in the box.', 'Open the page anew: the list is shown.', 'After the page loads a second time the list is shown.',
];

const THIS_VISIT = [
  'Open the dialog, press Cancel: nothing changed.',
  'Cancel, then open the dialog again: the field is empty.',
  'Press Escape: the dialog closes.',
  'The banner says "Reload the page to see changes".',
  "The banner says 'Reload the page to see changes'.",
  'The link opens in a new tab.',
  'Select the second tab: its rows are listed.',
  'Press Sign out: the sign in page is shown.',
  'The card shows another browser as unsupported.',
];

const judge = (text: string, read: boolean, acted = true) => judgeSaved('none', 'nothing', 0, text, acted, read);

describe('what a point says about a new load or a new visit', () => {
  it.each(PERSON)('goes to a person even with the read: %s', (text) => {
    expect(judge(text, true)).toBe('person');
    expect(noneReasons('nothing', 0, { text, acted: true, readAfterReload: true })).toContain('visit_not_proven');
  });

  it.each(READ)('is held without the read: %s', (text) => {
    expect(saysNewVisit(text)).toBe(false);
    expect(judge(text, false)).toBe('person');
    expect(judge(text, false, false)).toBe('person');
  });

  it.each(THIS_VISIT)('is neither: %s', (text) => {
    expect(saysAfterReload(text) || saysNewVisit(text)).toBe(false);
  });

  it('passes with the read where the words ask for nothing else', () => {
    for (const text of ['Reload the page: the Notes window is open again.', 'Click Refresh: the list is shown.', 'On the next visit the sidebar is collapsed.']) {
      expect(judge(text, true), text).toBe('ok');
    }
  });

  it('gives its own reason, in place of the one about the last action', () => {
    expect(noneReasons('nothing', 0, { text: 'Reload the page: the Notes window is open again.', acted: true, readAfterReload: false })).toEqual(['reload_not_read']);
  });

  it('names the reload or the visit where the writes could not be counted', () => {
    const seen = { acted: true, readAfterReload: false };
    expect(unfitBy('none', 'nothing', undefined, { ...seen, text: 'Reload the page: the list is shown.' })).toBe('reload_not_read');
    expect(unfitBy('none', 'nothing', undefined, { ...seen, text: 'Open the app in a second tab: the list is shown.' })).toBe('visit_not_proven');
    expect(unfitBy('none', 'nothing', undefined, { ...seen, text: 'The list is shown.' })).toBe('save_mismatch');
  });
});

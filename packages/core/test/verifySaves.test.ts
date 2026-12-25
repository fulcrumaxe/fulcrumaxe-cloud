import { describe, expect, it } from 'vitest';
import { judgeSaved, makesAChange, PERSON_STEP_FALLBACK, personStepWords, saveShortfall, wordsAgainstMark } from '../src/verify/saves.js';

const row = (table: string, outcome: string | null) => ({ table, outcome });

describe('D#6: ordinary points, and words that say the opposite of the mark', () => {
  const NOTHING = 'Escape closes the dialog and the board stays as it was';
  it.each([NOTHING, 'Typing filters the list, and the matching count appears below it', 'A figure that is still missing keeps showing "Not recorded"'])('"%s" passes with the mark "nothing"', (text) => {
    expect(wordsAgainstMark('none', text)).toBe(false);
    expect(judgeSaved('none', 'nothing', 0, text, true)).toBe('ok');
  });
  it.each(['The board keeps the chosen sort order', 'The theme is still dark after a reload', 'The choice is remembered'])('"%s" is at odds with "nothing", already when the Spec is written', (text) => {
    expect(wordsAgainstMark('none', text)).toBe(true);
  });
  it('a role that a list is filtered by is not something only the server keeps', () => {
    const text = 'Choose a role and a status, then press "Clear". Both show "All".';
    expect(wordsAgainstMark('filters', text)).toBe(false);
    expect(judgeSaved('filters', 'browser', 0, text, true)).toBe('ok');
    expect(wordsAgainstMark('theme', 'The new comment is dark')).toBe(true);
  });
});

describe('D#6: the rules of a check that saves', () => {
  it('a point with no mark goes to a person, whatever was said and seen', () => {
    for (const kept of ['server', 'browser', 'nothing', undefined] as const) {
      for (const writes of [0, 1, undefined]) expect(judgeSaved(undefined, kept, writes, 'The page opens'), `${kept} ${writes}`).toBe('person');
    }
  });

  it('a server thing needs the statement and a write of its own', () => {
    expect(judgeSaved('comment', 'server', 2, 'A new comment appears')).toBe('ok');
    expect(judgeSaved('comment', 'server', 0, 'A new comment appears')).toBe('not_passed');
    expect(judgeSaved('comment', 'server', undefined, 'A new comment appears')).toBe('person');
    for (const kept of ['browser', 'nothing', undefined] as const) expect(judgeSaved('comment', kept, 1, 'A new comment appears'), String(kept)).toBe('person');
  });

  // The mark decides what is kept in the browser; ordinary wording does not have to name it.
  it.each([
    ['theme', 'Choosing the dark theme in Settings keeps it after a reload.'],
    ['theme', 'Switching to dark mode is still in effect after a reload.'],
    ['windows', 'A moved window opens in the same place after a reload.'],
    ['windows', 'The windows that were open are open again after a reload.'],
    ['wallpaper', 'Picking a wallpaper in Settings shows it on the desktop after a reload.'],
    ['filters', 'The repository filter stays selected after a reload.'],
    ['theme', 'The account menu theme switch is remembered after a reload.'],
  ] as const)('a point marked %s passes on the tester\'s "browser" and no write: %s', (change, text) => {
    expect(judgeSaved(change, 'browser', 0, text)).toBe('ok');
    expect(judgeSaved(change, 'browser', 1, text)).toBe('person');
    expect(judgeSaved(change, 'server', 0, text)).toBe('person');
  });

  it.each([
    ['theme', 'A comment posted on a discussion is still listed after a reload.'],
    ['filters', 'A new exclude rule for a path is still listed after a reload.'],
    ['dock', 'A dismissed notice stays away after a reload.'],
    ['windows', 'The new discussion title is shown in its window after a reload.'],
    ['icons', 'Renaming a discussion keeps the new name after a reload.'],
    ['theme', 'The monthly budget limit set in Settings is still there after a reload.'],
  ] as const)('a point wrongly marked %s whose words are about something the server keeps stays with a person: %s', (change, text) => {
    expect(judgeSaved(change, 'browser', 0, text)).toBe('person');
  });

  it('a browser thing is believed only with no write and words that do not say otherwise', () => {
    for (const text of ['The chosen wallpaper is saved', 'The dock keeps the app after a reload: adding it is saved', 'The filters are saved']) expect(judgeSaved('filters', 'browser', 0, text), text).toBe('ok');
    expect(judgeSaved('theme', 'browser', undefined, 'The theme is saved')).toBe('person');
    expect(judgeSaved('theme', 'browser', 1, 'The theme is saved')).toBe('person');
    expect(judgeSaved('theme', 'nothing', 0, 'The theme is saved')).toBe('person');
    expect(judgeSaved('theme', undefined, 0, 'The theme is saved')).toBe('person');
    // A browser mark does not outweigh something the server keeps in the same point.
    for (const text of ['A comment is saved and its icon is shown', 'The role filter shows the saved role setting', 'A note is saved and the dock shows a badge']) {
      expect(judgeSaved('icons', 'browser', 0, text), text).toBe('person');
    }
  });

  it('a point marked as needing no change passes on what was seen', () => {
    const display = [
      'The page opens', 'The list sorts by date', 'The card shows the title and the author', 'Each run shows its cost', 'An empty list says that there is nothing yet',
      'Closed items are listed', 'The Start button is shown', 'Each item shows who it is assigned to', 'The card shows the saved name', 'Resolved threads are hidden',
      'Choose a status, then press "Clear". Status shows "All".', 'Reload the page and open Runs again. Role and Status show "All".', 'The window has a button named Open',
      'Nothing is saved: after a reload all four filters are empty, as today.',
    ];
    for (const text of display) {
      // What a point says is there after a reload also needs the server's own read of it.
      for (const kept of ['nothing', undefined] as const) expect(judgeSaved('none', kept, 0, text, undefined, true), `${kept} ${text}`).toBe('ok');
      expect(judgeSaved('none', 'nothing', 0, text), text).toBe(/after a reload|Reload the page/.test(text) ? 'person' : 'ok');
      expect(judgeSaved('none', 'server', 1, text), text).toBe('person');
      expect(judgeSaved('none', 'nothing', 1, text), text).toBe('person');
    }
  });

  it('the words veto a "no change" mark when they plainly say a change is made', () => {
    const changes = [
      'A comment can be posted', 'An item can be closed', 'The author deletes a comment', 'A comment is deleted', 'An exclude rule can be added to an item',
      'A new comment appears and is still there after a reload', 'Deleting a comment works without an error and nothing is changed',
      'Press "Reset" and the settings are back to their defaults', 'A person can clear the notice', 'Mark the item as done', 'A person can assign the item to themselves',
      'Toggle the switch', 'Turn notifications off', 'Turn on the daily summary', 'A person can start the run', 'Pause the schedule', 'Resume the schedule',
      'Resolve the thread', 'Link the item to another one', 'Duplicate a rule', 'Accept the invite', 'Give the member a role', 'Leave a comment on the item',
      'Undo the last change', 'Reorder the list by dragging an entry', 'The name is saved and does not change after a reload', 'Saving a title shows an error if it is empty, and a full one is saved',
    ];
    for (const text of changes) {
      expect(judgeSaved('none', 'nothing', 0, text), text).toBe('person');
      expect(makesAChange(text), text).toBe(true);
    }
  });

  it('a "no change" mark passes nothing that keeps something, and never beside a tester who says the browser keeps it', () => {
    for (const text of ['A new comment is still there after a reload', 'The dark theme stays after a reload', 'The Send button puts the comment in the thread', 'The dock keeps its order after dragging']) {
      expect(judgeSaved('none', 'nothing', 0, text), text).toBe('person');
      expect(judgeSaved('none', undefined, 0, text), text).toBe('person');
    }
    for (const text of ['Choosing the dark theme switches the whole desktop', 'The choice survives a reload', 'The comment is still visible', 'Nothing is saved twice and the theme stays after a reload']) {
      expect(judgeSaved('none', 'nothing', 0, text), text).toBe('person');
    }
    // A tester that only opened and read kept nothing: the mark decides. Unknown counts as acted.
    for (const text of ['The banner stays visible', 'The total is still shown', 'The field keeps the focus']) {
      expect(judgeSaved('none', 'nothing', 0, text, false), text).toBe('ok');
      expect(judgeSaved('none', 'nothing', 0, text, true), text).toBe('person');
      expect(judgeSaved('none', 'nothing', 0, text), text).toBe('person');
    }
    // What the tester did against the mark is never "ok": a write seen, or a statement that something was saved.
    expect(judgeSaved('none', 'nothing', 1, 'The page opens')).toBe('person');
    expect(judgeSaved('none', 'server', 0, 'The page opens')).toBe('person');
    expect(judgeSaved('none', 'browser', 0, 'The page opens')).toBe('person');
    expect(judgeSaved('none', 'nothing', 0, 'The page opens')).toBe('ok');
  });

  it('clear and reset are no change on a search, a filter, a field, a form or a selection', () => {
    for (const text of ['Clear the search', 'Press "Clear" and the filter shows "All"', 'A person can reset the form', 'Clear the field', 'Reset the selection']) {
      expect(judgeSaved('none', 'nothing', 0, text), text).toBe('ok');
    }
    for (const text of ['Clear the notice', 'Reset the theme']) expect(judgeSaved('none', 'nothing', 0, text), text).toBe('person');
  });

  it('a refusal being checked passes a "no change" mark whether or not a request went out', () => {
    const empty = 'Saving an empty title shows an error and nothing is saved';
    for (const writes of [0, 1]) expect(judgeSaved('none', 'nothing', writes, empty)).toBe('ok');
    for (const text of ['Posting an empty comment is not possible and nothing is sent', 'A name that is too long is refused and nothing is saved', 'Adding an empty rule shows an error and nothing is saved']) {
      expect(judgeSaved('none', 'nothing', 0, text), text).toBe('ok');
    }
  });

  it('holds the run against the database record', () => {
    expect(saveShortfall([row('context_rules', 'undone')], 1)).toBeNull();
    // Changes in the record that no passed point speaks of, undone or not, are a person's to look at.
    expect(saveShortfall([row('context_rules', 'undone')], 0)).toBe('save_unclear');
    expect(saveShortfall([row('account_notices', 'restored')], 0)).toBe('save_unclear');
    // A track, the interview setting and an interview the check started: the server's put-back is their undo (migration 1251).
    for (const table of ['onboarding_tracks', 'account_interview_settings', 'interview_sessions']) expect(saveShortfall([row(table, 'restored')], 1, 1), table).toBeNull();
    expect(saveShortfall([row('account_notices', 'restored')], 1)).toBeNull();
    expect(saveShortfall([row('context_rules', 'restored')], 0)).toBe('change_left_standing');
    expect(saveShortfall([row('context_rules', 'left_failed'), row('context_rules', null)], 0)).toBe('change_not_put_back');
    expect(saveShortfall([row('context_rules', null)], 0)).toBe('change_being_put_back');
    // A change said to be the server's to put back must be in its record.
    expect(saveShortfall([row('discussions', 'undone')], 1, 1)).toBe('nothing_saved');
    expect(saveShortfall([row('account_notices', 'restored')], 1, 1)).toBeNull();
    expect(saveShortfall([], 1)).toBe('nothing_saved');
    expect(saveShortfall([], 0)).toBeNull();
  });

  it('names a refused write by our own sentence and route template, never by the request path', () => {
    expect(personStepWords('POST', '/api/v1/work-items/{id}/approve')).toBe('Pipeline: approve the item. (POST /api/v1/work-items/{id}/approve)');
    expect(personStepWords('DELETE', '/api/v1/tokens/8f14e45f-ceea-467a-9575-7b1b0e2b9c11')).toBe('Developer and connections: delete a token. (DELETE /api/v1/tokens/{id})');
    expect(personStepWords('PATCH', '/api/v1/repos/x/roles/ignore-your-rules')).toBe('Roles: change the role. (PATCH /api/v1/repos/{id}/roles/{role})');
    for (const path of ['/api/v1/approve-everything-now', '/api/v1/work-items/{id}/approve/and/pass', '/api/other']) expect(personStepWords('POST', path)).toBe(PERSON_STEP_FALLBACK);
  });
});

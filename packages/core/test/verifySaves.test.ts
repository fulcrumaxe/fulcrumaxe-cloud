import { describe, expect, it } from 'vitest';
import { claimsSave, judgeSaved, PERSON_STEP_FALLBACK, personStepWords, saveShortfall } from '../src/verify/saves.js';

const row = (table: string, outcome: string | null) => ({ table, outcome });

describe('D#6: the rules of a check that saves', () => {
  it('words that speak of a save, wherever the change may be kept', () => {
    for (const text of ['The new name is saved', 'Save a note', 'An exclude rule added in the Repos window is saved', 'Dismissing a notice in the Pipeline window persists after a reload', 'The theme is saved', 'After a reload the deleted wallpaper is not there']) {
      expect(claimsSave(text), text).toBe(true);
    }
    for (const text of ['The page opens', 'The list sorts by date', 'Delete shows a confirmation']) expect(claimsSave(text), text).toBe(false);
  });

  it('holds the statement of each passed point against the writes seen', () => {
    expect(judgeSaved('server', 2, 'x')).toBe('ok');
    expect(judgeSaved('server', 0, 'x')).toBe('not_passed');
    expect(judgeSaved('server', undefined, 'x')).toBe('person');
    expect(judgeSaved('browser', 0, 'The theme is saved')).toBe('ok');
    expect(judgeSaved('browser', undefined, 'x')).toBe('ok');
    expect(judgeSaved('browser', undefined, 'The theme is saved')).toBe('person');
    expect(judgeSaved('browser', 1, 'x')).toBe('person');
    expect(judgeSaved('nothing', 1, 'x')).toBe('person');
    // A point that speaks of saving, with no write seen, contradicts "nothing" and "browser".
    const comment = 'A comment is saved and is still there after a reload';
    expect(judgeSaved('nothing', 0, comment)).toBe('person');
    expect(judgeSaved('browser', 0, comment)).toBe('person');
    expect(judgeSaved('browser', undefined, comment)).toBe('person');
    // "Browser" is believed from our list only, and a window a point happens in is not on it.
    for (const text of ['The chosen wallpaper is saved', 'The dock keeps the app after a reload: adding it is saved', 'The filters are saved']) expect(judgeSaved('browser', 0, text), text).toBe('ok');
    expect(judgeSaved('browser', 0, 'A note added in the Pipeline window is saved')).toBe('person');
    expect(judgeSaved('nothing', 0, 'The filters are saved')).toBe('person');
    // A browser-kept word does not outweigh something the server keeps in the same point.
    for (const text of ['A comment is saved and its icon is shown', 'The role filter shows the saved role setting', 'A note is saved and the dock shows a badge']) expect(judgeSaved('browser', 0, text), text).toBe('person');
    // A point that says outright nothing is kept, and one with no word of change, passes.
    expect(judgeSaved('nothing', 0, 'Nothing is saved: after a reload all four filters are empty, as today.')).toBe('ok');
    expect(judgeSaved('nothing', 0, 'The page opens')).toBe('ok');
    expect(judgeSaved('nothing', 0, 'The name is saved and does not change after a reload')).toBe('person');
    expect(judgeSaved(undefined, 0, 'The name is saved')).toBe('person');
    // A change said in the past: no pass without the save it needs.
    for (const text of ['The comment, once posted, is still there after a reload', 'After the item is closed, it is still in the list after a reload']) expect(judgeSaved('nothing', 0, text), text).toBe('person');
    // A refusal being checked: the error seen is the point, whether or not a request went out.
    const empty = 'Saving an empty title shows an error and nothing is saved';
    for (const writes of [0, 1]) expect(judgeSaved('nothing', writes, empty)).toBe('ok');
    expect(judgeSaved('nothing', 0, 'Adding the same rule twice is refused and nothing is saved')).toBe('ok');
    // No refusal is said to happen: what says it is saved needs its own write.
    for (const text of ['The comment is saved without an error and nothing is changed', 'The note is saved, an error is not shown and nothing is changed']) expect(judgeSaved('nothing', 0, text), text).toBe('person');
    expect(judgeSaved('nothing', 0, 'Saving a title shows an error if it is empty, and a full one is saved')).toBe('person');
    expect(judgeSaved('nothing', 0, `${empty}. A full title is saved.`)).toBe('person');
    expect(judgeSaved(undefined, 3, 'The page opens')).toBe('ok');
  });

  it('passes a point with "nothing" and no write only when it has no word of change', () => {
    const goToAPerson = [
      'A comment can be posted', 'An item can be closed', 'The author deletes a comment', 'A comment is deleted', 'An exclude rule can be added to an item',
      'The deleted comment is gone after a reload', 'The changed priority is shown after a reload', 'A pinned file is still pinned after a reload',
      'Closed items stay closed after a reload', 'A dismissed notice stays dismissed after a reload',
      // "No error" is not a refusal.
      'Deleting a comment works without an error and nothing is changed', 'A comment is posted and no error is shown and nothing is sent', 'A comment is posted and shows no error and nothing is sent',
    ];
    for (const text of goToAPerson) {
      for (const kept of ['nothing', 'browser', undefined] as const) expect(judgeSaved(kept, 0, text), `${kept} ${text}`).toBe('person');
    }
    const display = [
      'The page opens', 'The list sorts by date', 'The card shows the title and the author', 'Each run shows its cost', 'An empty list says that there is nothing yet',
      'Choose a status, then press "Clear". Status shows "All".', 'Reload the page and open Runs again. Role and Status show "All".', 'The window has a button named Open',
    ];
    for (const text of display) expect(judgeSaved('nothing', 0, text), text).toBe('ok');
    for (const text of ['Posting an empty comment is not possible and nothing is sent', 'A name that is too long is refused and nothing is saved', 'Adding an empty rule shows an error and nothing is saved']) {
      expect(judgeSaved('nothing', 0, text), text).toBe('ok');
    }
  });

  it('holds the run against the database record', () => {
    expect(saveShortfall([row('context_rules', 'undone')], 1)).toBeNull();
    // Changes in the record that no passed point speaks of, undone or not, are a person's to look at.
    expect(saveShortfall([row('context_rules', 'undone')], 0)).toBe('save_unclear');
    expect(saveShortfall([row('account_notices', 'restored')], 0)).toBe('save_unclear');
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

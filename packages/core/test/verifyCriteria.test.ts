import { describe, expect, it } from 'vitest';
import { classifyCriterion, classifyCriteria, CRITERION_TAG_RULES } from '../src/verify/criteria.js';
import { planJourneys } from '../src/verify/journeys.js';
import { nextStreak, streakOf, type StreakInput } from '../src/verify/rows.js';

const kind = (s: string) => classifyCriterion(s).kind;

describe('classifyCriterion: the criteria of issue 766', () => {
  it('code-level criteria are code', () => {
    expect(kind('`repoLabel({full_name: "acme/widgets"})` is `"acme/widgets"`')).toBe('code');
    expect(kind('`repoLabel({full_name: null, name: "w"})` is `"w"`')).toBe('code');
    expect(kind('`pickRepoId` returns the only repository id when the list has one entry')).toBe('code');
    expect(kind('`pickRepoId([])` returns `null`')).toBe('code');
    expect(kind('The helper `pickRepoId` throws for a list that is not an array')).toBe('code');
  });
  it('a person acting is for the browser', () => {
    expect(kind('A person opens Settings and sees the repository name instead of its id')).toBe('visible');
    expect(kind('After a reload the list is in the same order')).toBe('visible');
  });
  it('naming the test account is not naming test data: the check signs in with it', () => {
    expect(kind('[ui] A person signs in with the test account and sees the list')).toBe('visible');
  });
  it('a screen word alone is not enough for the browser: with no [ui] tag a person judges it', () => {
    expect(kind('The Autonomy picker\'s option texts are exactly ["Ask me", "Auto"]')).toBe('person');
    expect(kind('The Apply-to select lists every connected repository by name')).toBe('person');
  });
  it('other code subjects: files, SQL, status codes, tests', () => {
    expect(kind('Migration 1010 adds the column and keeps existing rows')).toBe('code');
    expect(kind('GET /api/v1/x answers status 404 for another account')).toBe('code');
    expect(kind('packages/core/src/verify/rows.ts exports nextStreak')).toBe('code');
    expect(kind('A unit test covers the empty list')).toBe('code');
  });
  it('a code lead that names a screen is neither clearly code nor tagged for the browser', () => {
    expect(kind("`pickRepoId` returns the id of the picker's selected option")).toBe('person');
  });
  it('a line about showing or handing something to a person is not clearly code', () => {
    expect(kind('The json export is offered as a download in the Runs window')).toBe('person');
    expect(kind('The payload is rendered as a chart')).toBe('person');
    for (const word of ['offered', 'shown', 'rendered', 'displayed', 'downloaded']) expect(kind(`The payload is ${word} to them`), word).toBe('person');
    expect(kind('The payload appears there')).toBe('person');
  });
  it('unsure goes to a person', () => {
    expect(classifyCriterion('Everything keeps working')).toMatchObject({ kind: 'person', by: 'default' });
  });
});

describe('classifyCriterion: tags override the rule', () => {
  it('[ui] and [code] win, and are removed from the text', () => {
    expect(classifyCriterion('[code] The retry helper has a function')).toMatchObject({ kind: 'code', by: 'tag', text: 'The retry helper has a function' });
    expect(classifyCriterion('[ui] `repoLabel` is exported')).toMatchObject({ kind: 'visible', by: 'tag', text: '`repoLabel` is exported' });
    expect(classifyCriterion('**[UI]** The page shows a toast')).toMatchObject({ kind: 'visible', text: 'The page shows a toast' });
    expect(classifyCriterion('[Code]: only the build is involved')).toMatchObject({ kind: 'code', text: 'only the build is involved' });
  });
  it('screen words never take a [code] criterion from the checks', () => {
    for (const t of ['[code] The Settings page lists every repository by name', '[code] `f` returns 1', '[code] Everything keeps working', '[code] The Roles tab labels come from `repoLabel` in the picker', '[code] The Roles tab labels come from repoLabel in roles-autonomy.js']) expect(kind(t), t).toBe('code');
    expect(kind('[ui] migration 1010 adds a column')).toBe('visible');
  });
  it('a [code] criterion with a person acting is for a person to judge; a person named only in backticks changes nothing', () => {
    for (const t of ['[code] A person opens Settings and sees the repository name instead of its id', '[code] A person sees the name that `repoLabel` returns']) expect(kind(t), t).toBe('person');
    expect(kind('[code] `a person clicks` is the label `f` returns')).toBe('code');
  });
  it('a browser criterion that names a fixture, seed data, a mock or a test file is for a person: the running app has none', () => {
    for (const t of ['[ui] The row of the seeded account shows Paused', '[ui] With the fixture repository, the picker lists two entries', '[ui] The mock provider\'s name is shown', 'A person opens the page listed in `runs.test.ts` and sees one row', '[ui] The page named in the test file opens']) {
      expect(classifyCriterion(t), t).toMatchObject({ kind: 'person', by: 'fixture' });
    }
    expect(kind('[code] The fixture covers an empty list')).toBe('code');
  });
  it('untagged: display verbs and screen words leave it to a person', () => {
    for (const t of ['After the migration, existing repositories still appear in Settings with their names', 'The Inbox shows the new item; the endpoint returns 201', 'The Settings API returns the repo names, which appear in the Apply-to list']) expect(kind(t), t).toBe('person');
  });
  it('an unknown tag is not a tag', () => {
    expect(classifyCriterion('[todo] fix the button').by).not.toBe('tag');
  });
  it('the Spec writer prompt text names both tags', () => {
    expect(CRITERION_TAG_RULES).toContain('[ui]');
    expect(CRITERION_TAG_RULES).toContain('[code]');
  });
  it('the Spec writer prompt says a [ui] criterion uses real app data, never a fixture, and says how to reach rare or old items', () => {
    expect(CRITERION_TAG_RULES).toContain('never a test fixture name, seed id or test file');
    expect(CRITERION_TAG_RULES).toContain('an older run, reached with Show more');
  });
});

describe('planJourneys', () => {
  const spec = ['## Spec', '1. [code] `repoLabel({full_name: "a/b"})` is `"a/b"`', '2. [ui] The picker option texts are exactly [A, B]', '3. `pickRepoId([])` returns `null`', '4. A person opens the page and sees a button', '5. The picker still works'].join('\n');
  it('only visible criteria become journeys, keeping the Spec numbers', () => {
    const plan = planJourneys({ specBody: spec, standing: [] });
    expect(plan.journeys.map((j) => j.id)).toEqual(['c2', 'c4']);
    expect(plan.checksOnly).toEqual([1, 3]);
    expect(plan.personCriteria).toEqual([5]);
  });
  it('a criterion carried from a failed row is checked again, so it is not also listed for a person', () => {
    const plan = planJourneys({ specBody: spec, standing: [], carried: [{ id: 'c5', text: 'again' }] });
    expect(plan.journeys.map((j) => j.id)).toEqual(['c2', 'c4', 'c5']);
    expect(plan.personCriteria).toEqual([]);
  });
  it('standing journeys are kept; a recheck of a left-out id is added after', () => {
    const plan = planJourneys({ specBody: spec, standing: [{ id: 'login', text: 'Sign in' }], carried: [{ id: 'c1', text: 'again' }] });
    expect(plan.journeys.map((j) => j.id)).toEqual(['c2', 'c4', 's_login', 'c1']);
  });
  it('a Spec with only code criteria and no standing journey has none', () => {
    const plan = planJourneys({ specBody: '1. `f` returns 1\n2. [code] a column exists', standing: [] });
    expect(plan.journeys).toEqual([]);
    expect(plan.checksOnly).toEqual([1, 2]);
  });
  it('classifyCriteria numbers from 1', () => {
    expect(classifyCriteria(['a', 'b']).map((c) => c.n)).toEqual([1, 2]);
  });
});

describe('streak: unverified no_visible_journeys is neutral', () => {
  const clean: StreakInput = { status: 'verified', method: 'chrome_runner', mergedByProduct: true, deployByOrder: true, personStep: false, criterionPassed: true };
  const neutral: StreakInput = { ...clean, status: 'unverified', method: null, reason: 'no_visible_journeys' };
  it('neither counts nor resets', () => {
    expect(nextStreak(2, neutral)).toBe(2);
    expect(nextStreak(0, neutral)).toBe(0);
    expect(streakOf([clean, clean, neutral, clean])).toBe(3);
  });
  it('a verified row that passed on standing journeys alone is neutral; one with a criterion journey passed counts', () => {
    expect(nextStreak(2, { ...clean, criterionPassed: false })).toBe(2);
    expect(nextStreak(2, clean)).toBe(3);
    expect(nextStreak(2, { ...clean, criterionPassed: false, deployByOrder: false })).toBe(0);
    expect(nextStreak(2, { ...clean, criterionPassed: false, status: 'failed' })).toBe(0);
  });
  it('a verified row with points left for a person is neutral: it does not count and does not reset; a failure still resets', () => {
    expect(nextStreak(2, clean)).toBe(3);
    expect(nextStreak(2, { ...clean, waitsForPerson: true })).toBe(2);
    expect(streakOf([clean, { ...clean, waitsForPerson: true }, clean])).toBe(2);
    expect(nextStreak(2, { ...clean, waitsForPerson: true, status: 'failed' })).toBe(0);
    expect(nextStreak(2, { ...clean, waitsForPerson: true, personStep: true })).toBe(0);
  });
  it('every other unverified reason still resets', () => {
    expect(nextStreak(2, { ...neutral, reason: 'journey_blocked' })).toBe(0);
    expect(nextStreak(2, { ...neutral, reason: null })).toBe(0);
  });
  it('a merge the product did not make is skipped, and a person step on it still resets', () => {
    expect(nextStreak(2, { ...neutral, mergedByProduct: false })).toBe(2);
    expect(nextStreak(2, { ...neutral, personStep: true })).toBe(0);
  });
});

describe('a person is the safe answer', () => {
  const kind = (line: string) => classifyCriterion(line).kind;
  it.each([
    // The review's lines.
    'The header turns red when the budget is used up',
    'The query results stay sorted newest first',
    'The API key field is masked',
    'The route /settings no longer flashes white on load',
    'Export downloads a CSV of the runs',
    'Scrolling the list keeps the column header fixed',
    '`Verified in part` is the first line of the item',
    '`Retry` does nothing when the run already ended',
    '[code] Users can delete a wallpaper from the collection',
    '[code] Clicking Delete removes the wallpaper',
    // Lines that carry a code word and are still about what a person finds.
    'The test connection result is green',
    'The package summary is bold',
    'The migration banner disappears after a minute',
    'The endpoint indicator turns green when connected',
    'The column widths stay the same after sorting',
    'The status column is sortable',
    'The payment method is saved for next time',
    'The script editor keeps the cursor position',
    '`/settings` is dark when the system theme is dark',
    'The index of wallpapers is empty at first',
    '[code] When a member drags a card, the order is stored',
    '[code] Delete is clicked twice and only one row goes',
    '[code] An owner removes the last key',
    'The schema version is hidden from members',
  ])('leaves to a person: %s', (line) => {
    expect(kind(line)).toBe('person');
  });

  it.each([
    '`repoLabel({full_name: "acme/widgets"})` is `"acme/widgets"`',
    'The `parseScope` function returns null for an empty list',
    'The migration adds a nullable column',
    'The new SQL query returns at most 50 rows',
    'The endpoint returns 404 for another account',
    'GET /api/v1/things answers 401 without a session',
    'Unit tests pass for both branches',
    'The database column is nullable',
    '`MAX_STEPS` is 20',
    'scripts/check.sh exits 0 on a clean tree',
    'The helper never throws on an empty body',
    'A request without a token returns 401',
    '[code] The reducer keeps unknown fields',
  ])('leaves to the code checks: %s', (line) => {
    expect(kind(line)).toBe('code');
  });
});

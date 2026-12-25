import { describe, expect, it } from 'vitest';
import { parseEnvelope } from '../src/verify/envelope.js';

/** What a step's words are stored as: the one way a tester's words reach a card, for a local runner and for a sandbox alike. */
function stored(text: string): string {
  const parsed = parseEnvelope({ journeys: [{ id: 'c1', result: 'pass', steps: [{ did: 'look', dom_fact: text }], console_errors: 0, undo_checked: true, reloaded: true }] });
  if (!parsed.ok) throw new Error(parsed.rejection);
  return parsed.journeys[0]!.steps[0]!.dom_fact;
}

// Made-up values, built from parts so that no secret scan takes this file for one.
const TAIL = ['Q7m2Xk9p', 'L4vN8rT1', 'wZ6cY3hB', 'd5Fj0GsA', 'e2Ku9MnP'].join('');
const KEYS: readonly (readonly [string, string])[] = [
  ['a gateway key', ['vck', TAIL.slice(0, 24)].join('_')],
  ['a code host token', ['ghp', TAIL.slice(0, 36)].join('_')],
  ['a model key', ['sk-ant', 'api03', TAIL.slice(0, 30)].join('-')],
  ['a payment key', ['sk', 'live', TAIL.slice(0, 24)].join('_')],
  ['a cloud access key', ['AKIA', 'QX7M2K9PL4VN8RT1'].join('')],
  ['a package registry token', ['npm', TAIL.slice(0, 36)].join('_')],
  ['a Google API key', ['AIza', TAIL.slice(0, 35)].join('')],
  ['a GitLab token', ['glpat', TAIL.slice(0, 20)].join('-')],
];
const BREAKS: readonly (readonly [string, string])[] = [['a line break', '\n'], ['a space', ' '], ['a no-break space', '\u00a0'], ['a combining mark', '\u0338'], ['a blank braille cell', '\u2800']];

describe('D#6: a key shown in pieces is not stored', () => {
  it.each(KEYS.flatMap(([kind, key]) => BREAKS.map(([name, gap]) => [kind, name, key, gap] as const)))('%s broken by %s', (_kind, _name, key, gap) => {
    const middle = Math.ceil(key.length * 0.6);
    const text = stored(`Your key ${key.slice(0, middle)}${gap}${key.slice(middle)} was made`);
    expect(text).toContain('[redacted]');
    expect(text).not.toContain(key.slice(middle));
    expect(text).not.toContain(key.slice(10, middle));
    expect(text).toContain('was made');
  });

  it.each([['a NUL', '\u0000', ''], ['an escape', '\u001b', ''], ['a space, behind a long run of line breaks', ' ', '\n'.repeat(9_000)]] as const)('a key broken by %s', (_name, gap, before) => {
    const key = KEYS[0]![1];
    const text = stored(`${before}Your key ${key.slice(0, 18)}${gap}${key.slice(18)} was made`);
    expect(text).toBe('Your key [redacted] was made');
  });

  it('a package registry token in one piece', () => {
    for (const [, token] of KEYS.slice(-3)) expect(stored(`Your token ${token} was made`)).toBe('Your token [redacted] was made');
  });

  it.each([
    'The file is AizawlDistrictAnnualWaterSupplyReport2026FinalVersion.pdf',
    'Run npm_config_registry_mirror_for_the_whole_team_workspace before the build',
    'The branch is glpat-rotation-notes and the job id is 7f3c9a1e-44b2-4d0a-9c1e-2b6f8a0d5e13',
    'Build 20261225-AIza-nightly of fulcrumaxe-workspaces-desktop-preview finished',
    'Open the gitlab-pat settings and the Google Maps key page',
    'Commit 9f4a0be6ada2a0fd44988ca07fe7c2e9e0dcb461 is deployed as dpl_8sJkQ2mNpVxY4tRb',
  ])('keeps an ordinary long name or id: %s', (text) => {
    expect(stored(text)).toBe(text);
  });

  // The last piece of a key can be lower-case letters, and an ordinary word follows it: it is still part of the key.
  it.each([
    ['a GitLab token', ['glpat', `${TAIL.slice(0, 17)}nqv`].join('-')],
    ['an npm token', ['npm', `${TAIL.slice(0, 33)}nqv`].join('_')],
  ])('%s whose last piece reads as a word', (_kind, key) => {
    expect(stored(`Your key ${key.slice(0, -3)} ${key.slice(-3)} was made`)).toBe('Your key [redacted] was made');
  });

  // Cut into one width, a key in lower-case letters reads as words all through: the even cut is what tells it.
  const LOWER = ['vck', 'qmzkbtrwpxncdhvyjsgflaoeiubk'].join('_');
  const cut = (key: string) => key.match(/.{1,6}/g)!.join(' ');

  it('a lower-case key cut into one width', () => {
    for (const stop of ['', '.']) expect(stored(`Your key ${cut(LOWER)}${stop}`)).toBe(`Your key [redacted]${stop}`);
    expect(stored(`Your key ${cut(LOWER)} was made`)).not.toContain(LOWER.slice(10, 28));
  });

  it('a word after a mixed-case key cut into one width stays, though it has that width', () => {
    const key = ['vck', TAIL.slice(0, 28)].join('_');
    expect(stored(`Your key ${key.match(/.{1,8}/g)!.join(' ')} accepted today`)).toBe('Your key [redacted] accepted today');
  });

  it('a key broken in three places', () => {
    const key = KEYS[0]![1];
    expect(stored(`${key.slice(0, 7)} ${key.slice(7, 15)}\n${key.slice(15)}`)).toBe('[redacted]');
  });

  it.each([
    'The vck_ keys expire after 90 days',
    'Paste a key that starts with sk-ant-api03- and is shown once',
    'Use sk_live_ or sk_test_ keys from the settings page',
    'Tokens that start with ghp_ belong to you, not to the team',
    'The ask-me-anything panel stays open while you are away from it',
    'AKIA is the start of every access key id in the console',
    'Keys that start with vcp_ need v2 accounts from the 2nd of May',
  ])('leaves ordinary words alone: %s', (text) => {
    expect(stored(text)).toBe(text);
  });
});

describe('D#6: a form message about a field stays readable', () => {
  it.each(['Password: must be at least 8 characters', 'Token: is required', 'Secret: cannot be empty.'])('%s', (text) => {
    expect(stored(text)).toBe(text);
  });

  it('a value after such a name is still masked', () => {
    const value = ['K9x2mQ7', 'pL4vN8'].join('');
    for (const text of [`${'Pass'}word: ${value}`, `${'Pass'}word: must-${value}`, `${'Pass'}word: must be ${value}`]) expect(stored(text)).not.toContain(value);
  });
});

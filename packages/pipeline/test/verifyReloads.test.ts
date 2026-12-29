import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { parseEnvelope } from '../src/verify/envelope.js';
import { outcomeFromAnswer } from '../src/verify/rules.js';

// Bug 177 (D#587): the top-level `reloads_seen`, written only by the verify server of a playwright runner.
const journeys: Journey[] = [
  { id: 'c1', source: 'criterion', text: 'Renaming the run shows the new name.' },
  { id: 'c2', source: 'criterion', text: 'Deleting the run removes it from the list.' },
];
const answered = (id: string, over: Record<string, unknown> = {}) => ({ id, result: 'pass', steps: [{ did: 'did a thing', dom_fact: 'the page showed it' }], console_errors: 0, undo_checked: true, reloaded: true, ...over });
const env = (extra: Record<string, unknown> = {}) => ({ journeys: journeys.map((j) => answered(j.id)), ...extra });
const playwright = { testAccountLabel: null, method: 'playwright_runner' as const };
const chrome = { testAccountLabel: null, method: 'chrome_runner' as const };

describe('parseEnvelope and reloads_seen', () => {
  it('attaches each journey its own count, 0 for one the map does not name', () => {
    const p = parseEnvelope(env({ reloads_seen: { c1: 2 } }));
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.journeys.map((j) => j.reloads_seen)).toEqual([2, 0]);
  });
  it('without the key nothing is attached (an older runner)', () => {
    const p = parseEnvelope(env());
    expect(p.ok && p.journeys.every((j) => !('reloads_seen' in j))).toBe(true);
  });
  it.each([
    ['not an object', 'x'],
    ['an array', [1, 1]],
    ['a key that is no journey id', { 'C 9': 1 }],
    ['a negative count', { c1: -1 }],
    ['a fraction', { c1: 1.5 }],
    ['a string', { c1: '1' }],
    ['too large', { c1: 1e10 }],
    ['null', null],
  ])('rejects %s', (_n, v) => expect(parseEnvelope(env({ reloads_seen: v }))).toEqual({ ok: false, rejection: 'bad_value', rule: 'reloads_seen' }));
  it('passes over a count for a journey the answer does not have', () => {
    const p = parseEnvelope(env({ reloads_seen: { c99: 4, c1: 1 } }));
    expect(p.ok && p.journeys.map((j) => j.reloads_seen)).toEqual([1, 0]);
  });
});

describe('outcomeFromAnswer and the reloads a playwright runner counted', () => {
  const writes = { c1: 1, c2: 1 };
  it('a claimed reload the driver never did is an unproven pass, not verified', () => {
    const out = outcomeFromAnswer(journeys, env({ writes_seen: writes, reloads_seen: { c1: 1, c2: 0 } }), playwright);
    expect(out.input.status).toBe('unverified');
    if (out.input.status === 'unverified') {
      expect(out.input.reason).toBe('hollow_pass');
      expect(out.input.result?.map((r) => r.result)).toEqual(['pass', 'unverified']);
    }
  });
  it('a claimed reload the driver did verifies', () => {
    expect(outcomeFromAnswer(journeys, env({ writes_seen: writes, reloads_seen: { c1: 1, c2: 3 } }), playwright).input.status).toBe('verified');
  });
  it('a map that leaves a journey out reads that journey as never reloaded', () => {
    expect(outcomeFromAnswer(journeys, env({ writes_seen: writes, reloads_seen: { c1: 1 } }), playwright).input.status).toBe('unverified');
  });
  it('no map (an older runner) keeps the model\'s claim', () => {
    expect(outcomeFromAnswer(journeys, env({ writes_seen: writes }), playwright).input.status).toBe('verified');
  });
  it('a map on any other method is the model\'s own text: dropped, so it cannot be used either way', () => {
    expect(outcomeFromAnswer(journeys, env({ reloads_seen: { c1: 0, c2: 0 } }), chrome).input.status).toBe('verified');
    expect(outcomeFromAnswer(journeys, env({ reloads_seen: { c1: 0, c2: 0 } }), { testAccountLabel: null, method: null }).input.status).toBe('verified');
  });
});

import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { parseEnvelope } from '../src/verify/envelope.js';
import { outcomeFromAnswer } from '../src/verify/rules.js';

// Bug 175 (D#587): the top-level `writes_seen`, written only by the verify server of a playwright runner.
const journeys: Journey[] = [
  { id: 'c13', source: 'criterion', text: 'Setting or changing either date reloads the list for that window.' },
  { id: 'c14', source: 'criterion', text: 'Renaming the run shows the new name.' },
];
const answered = (id: string, over: Record<string, unknown> = {}) => ({ id, result: 'pass', steps: [{ did: 'did a thing', dom_fact: 'the page showed it' }], console_errors: 0, undo_checked: true, reloaded: false, ...over });
const env = (extra: Record<string, unknown> = {}) => ({ journeys: journeys.map((j) => answered(j.id)), ...extra });
const playwright = { testAccountLabel: null, method: 'playwright_runner' as const };
const chrome = { testAccountLabel: null, method: 'chrome_runner' as const };

describe('parseEnvelope and writes_seen', () => {
  it('attaches each journey its own count', () => {
    const p = parseEnvelope(env({ writes_seen: { c13: 0, c14: 2 } }));
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.journeys.map((j) => j.writes_seen)).toEqual([0, 2]);
  });
  it('leaves a journey without a count unobserved, and an envelope without the key as before', () => {
    const p = parseEnvelope(env({ writes_seen: { c13: 0 } }));
    if (p.ok) expect(p.journeys.map((j) => j.writes_seen)).toEqual([0, undefined]);
    const q = parseEnvelope(env());
    if (q.ok) expect(q.journeys.every((j) => !('writes_seen' in j))).toBe(true);
  });
  it.each([
    ['not an object', 'x'],
    ['an array', [0, 0]],
    ['a key that is no journey id', { 'C 9': 0 }],
    ['a negative count', { c13: -1 }],
    ['a fraction', { c13: 1.5 }],
    ['a string', { c13: '0' }],
    ['too large', { c13: 1e10 }],
    ['null', null],
  ])('rejects %s', (_n, v) => expect(parseEnvelope(env({ writes_seen: v }))).toEqual({ ok: false, rejection: 'bad_value', rule: 'writes_seen' }));
  it('passes over a count for a journey the answer does not have', () => {
    const p = parseEnvelope(env({ writes_seen: { c99: 4, c13: 1 } }));
    expect(p.ok && p.journeys.map((j) => j.writes_seen)).toEqual([1, undefined]);
  });
  it('still rejects any other unknown key', () => expect(parseEnvelope(env({ writes: { c13: 0 } }))).toEqual({ ok: false, rejection: 'extra_key' }));
});

describe('outcomeFromAnswer and the writes a playwright runner counted', () => {
  it('no write and no reload on a persisted journey does not verify: a count of 0 cannot waive the reload (the date window shape)', () => {
    const out = outcomeFromAnswer(journeys, env({ writes_seen: { c13: 0, c14: 0 } }), playwright);
    expect(out.input.status).toBe('unverified');
    if (out.input.status === 'unverified') expect(out.input.reason).toBe('hollow_pass');
  });
  it('a download journey verifies when answered as the card says (one reload), and not with no reload', () => {
    const download: Journey[] = [{ id: 'c13', source: 'criterion', text: 'The Download this list button downloads the filtered rows.' }];
    const answer = (reloaded: boolean) => ({
      journeys: [answered('c13', { steps: [{ did: 'called download_check on Download this list', dom_fact: 'text/csv' }], reloaded })],
      writes_seen: { c13: 0 },
      reloads_seen: { c13: reloaded ? 1 : 0 },
    });
    expect(outcomeFromAnswer(download, answer(true), playwright).input.status).toBe('verified');
    const old = outcomeFromAnswer(download, answer(false), playwright);
    expect(old.input.status).toBe('unverified');
    if (old.input.status === 'unverified') expect(old.input.reason).toBe('hollow_pass');
  });
  it('a view-only journey with no write and no reload still verifies', () => {
    const viewOnly = journeys.map((j): Journey => ({ ...j, persistence: 'view_only' }));
    expect(outcomeFromAnswer(viewOnly, env({ writes_seen: { c13: 0, c14: 0 } }), playwright).input.status).toBe('verified');
  });
  it('a POST with no reload is an unproven pass, and the row is not verified', () => {
    // c13 is view only and wrote nothing, so only c14's write is what fails here.
    const mixed: Journey[] = [{ ...journeys[0]!, persistence: 'view_only' }, journeys[1]!];
    const out = outcomeFromAnswer(mixed, env({ writes_seen: { c13: 0, c14: 1 } }), playwright);
    expect(out.input.status).toBe('unverified');
    if (out.input.status === 'unverified') {
      expect(out.input.reason).toBe('hollow_pass');
      expect(out.input.result?.map((r) => r.result)).toEqual(['pass', 'unverified']);
    }
  });
  it('a POST with a reload verifies', () => {
    const e = { journeys: journeys.map((j) => answered(j.id, { reloaded: true })), writes_seen: { c13: 0, c14: 1 } };
    expect(outcomeFromAnswer(journeys, e, playwright).input.status).toBe('verified');
  });
  it('no count at all (an older runner) keeps the text rule: a persisted journey with no reload is unproven', () => {
    expect(outcomeFromAnswer(journeys, env(), playwright).input.status).toBe('unverified');
  });
  it('a count on any other method is the model\'s own text: it is dropped, so it cannot waive the reload', () => {
    const out = outcomeFromAnswer(journeys, env({ writes_seen: { c13: 0, c14: 0 } }), chrome);
    expect(out.input.status).toBe('unverified');
    expect(outcomeFromAnswer(journeys, env({ writes_seen: { c13: 0, c14: 0 } }), { testAccountLabel: null, method: null }).input.status).toBe('unverified');
    if (out.input.status === 'unverified') expect(out.input.result?.every((r) => !('writes_seen' in r))).toBe(true);
  });
});

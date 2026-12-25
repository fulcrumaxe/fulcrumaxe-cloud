import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { HELD_BY, type HeldBy } from '@fx/core/src/verify/rows.js';
import { HELD_SENTENCES, UNCONFIRMED_SENTENCE } from '@fx/core/src/verify/why.js';
import { viewJourney } from '@fx/core/src/work-items/verifyDetail.js';
import { sandboxAnswerEnvelope } from '@fx/runner';
import { parseEnvelope } from '../src/verify/envelope.js';
import { sandboxVerdict } from '../src/verify/sandboxVerdict.js';

/** D#6: every rule of ours that holds a point says so on the card, in its own words. Each case goes through the real verdict and the real reader. */
const ORIGIN = 'https://app.example.test';
const TEXT = 'The list shows its count';
const list = (entries: unknown[] = [], more = false) => ({ entries, more });
const saved = (...wrote: string[]) => ({ ...list(), saved: true, wrote });
const refused = (why: string, method = 'POST', route = '/api/v1/work-items/x/approve') => ({ method, path: route, kind: 'write', why, count: 1 });
const RULE_SAVED = saved('PUT /api/v1/context-rules');

interface Case {
  /** The point's mark; `null`: none. */
  change?: Journey['change'] | null;
  c1?: Record<string, unknown>;
  c2?: Record<string, unknown>;
  lists?: { c1?: unknown; c2?: unknown; outside?: unknown } | null;
  writes?: number;
  reloads?: Record<string, number>;
  seenAfterReload?: string[];
  acted?: string[];
  point?: 'c1' | 'c2';
  /** Point c1's words, where the case turns on them. */
  text?: string;
}

function judged(k: Case) {
  const change = k.change === null ? undefined : (k.change ?? 'none');
  const journeys: Journey[] = [
    { id: 'c1', source: 'criterion', text: k.text ?? TEXT,...(change === undefined ? {} : { change }) },
    { id: 'c2', source: 'criterion', text: TEXT, change: 'none' },
  ];
  const journey = (id: string, patch: Record<string, unknown> = {}) => ({ id, result: 'pass', steps: [{ did: 'opened the page', dom_fact: '3 items' }], console_errors: 0, undo_checked: true, reloaded: true, ...patch });
  const answer = {
    schema: 1,
    ...(k.lists === null ? {} : { refusals: { journeys: { c1: k.lists?.c1 ?? list(), c2: k.lists?.c2 ?? list() }, outside: k.lists?.outside ?? list() } }),
    journeys: [journey('c1', k.c1), journey('c2', k.c2)],
    signed_in_as: 'octo',
    writes_seen: { c1: k.writes ?? 0, c2: 0 },
    reloads_seen: k.reloads ?? { c1: 1, c2: 1 },
    ...(k.seenAfterReload === undefined ? {} : { seen_after_reload: k.seenAfterReload }),
    ...(k.acted === undefined ? {} : { acted: k.acted }),
  };
  const envelope = sandboxAnswerEnvelope('run-1', { ok: true, origin: ORIGIN, answer: JSON.parse(JSON.stringify(answer)) as Record<string, unknown> });
  const out = sandboxVerdict(journeys, envelope, { runId: 'run-1', origin: `${ORIGIN}/`, testAccountLabel: 'octo', saves: true });
  const id = k.point ?? 'c1';
  const result = out.input.result!.find((r) => r.id === id)!;
  return { result, view: viewJourney({ id, source: 'criterion' }, result, true, null, 'playwright_sandbox')! };
}

const CASES: Record<Exclude<HeldBy, 'not_in_record'>, Case> = {
  tester: { c1: { result: 'blocked' } },
  nothing_done: { acted: [] },
  person_step: { c1: { for_person: 'approve' } },
  app_refused: { lists: { c1: list([refused('403')]) } },
  rule_stopped: { lists: { c1: list([refused('rule')]) } },
  no_response: { lists: { c1: list([refused('no_response')]) } },
  stray_request: { lists: { outside: list([refused('403')]) } },
  too_many_refusals: { lists: { c1: list([], true) } },
  follows_refusal: { lists: { c1: list([refused('403')]) }, c2: { result: 'fail' }, point: 'c2' },
  no_refusal_record: { lists: null, c1: { result: 'fail' } },
  no_mark: { change: null },
  no_record_kind: { change: 'other' },
  mark_unfit: { change: 'wallpaper', lists: { c1: saved('DELETE /api/v1/account/wallpapers/w1') } },
  put_back_unsaved: { c1: { put_back_by_server: true } },
  other_thing_saved: { change: 'exclude-rule', c1: { kept: 'server' }, writes: 1, lists: { c1: saved('POST /api/v1/discussions') }, seenAfterReload: ['c1'] },
  save_mismatch: { change: 'filters', text: 'The items keep their order', c1: { kept: 'browser' } },
  words_ask_change: { text: 'Renaming the item works', seenAfterReload: ['c1'] },
  not_read_after_last: { text: 'Press Delete on a row, press Escape: the dialog stays open.', c1: { kept: 'nothing' }, acted: ['c1'] },
  words_say_kept: { text: 'The chosen sort order is remembered', seenAfterReload: ['c1'] },
  kept_not_said: {text: 'The dialog stays open', seenAfterReload: ['c1'] },
  visit_not_proven: { text: 'Open the app in a second tab: the sidebar is collapsed.', c1: { kept: 'nothing' }, acted: ['c1'], seenAfterReload: ['c1'] },
  reload_not_read: {text: 'Reload the page: the Notes window is open again.', c1: { kept: 'nothing' }, acted: ['c1'] },
  not_acted: { text: 'Press Delete on a row, press Escape: the dialog stays open.', c1: { kept: 'nothing' }, acted: [], seenAfterReload: ['c1'] },
  said_saved: { c1: { kept: 'server' } },
  write_seen: { writes: 1 },
  mark_needs_change: { change: 'exclude-rule', c1: { kept: 'nothing' } },
  no_write_seen: { change: 'exclude-rule', c1: { kept: 'server' }, writes: 1, seenAfterReload: ['c1'] },
  unexpected_write: { c1: { kept: 'nothing' }, lists: { c1: saved('POST /api/v1/discussions') } },
  not_seen_after_reload: { change: 'exclude-rule', c1: { kept: 'server' }, writes: 1, lists: { c1: RULE_SAVED } },
  nothing_sent: { change: 'exclude-rule', c1: { kept: 'server' }, seenAfterReload: ['c1'] },
  point_not_begun: { reloads: { c2: 1 } },
  fact_removed: { c1: { steps: [{ did: 'opened the page', dom_fact: '[redacted]' }] } },
};

describe('D#6: why a point is held, through the real verdict', () => {
  it('has a case here for every code but the one the worker writes', () => {
    expect([...Object.keys(CASES), 'not_in_record'].sort()).toEqual([...HELD_BY].sort());
  });

  it.each(Object.entries(CASES))('%s', (code, k) => {
    const { result, view } = judged(k);
    expect(result.held_by).toBe(code);
    if (code === 'tester') expect(view.why).toBe('Blocked: the page showed "3 items".');
    else {
      expect(view.why).toBe(HELD_SENTENCES[code as keyof typeof HELD_SENTENCES]);
      expect(view.why).not.toContain('3 items');
    }
  });

  it('a pass that stays a pass carries no code, and a lost mark of ours leaves nothing quoted', () => {
    expect(judged({}).result.held_by).toBeUndefined();
    const { result } = judged({ lists: { c1: list([refused('rule')]) } });
    const unnamed = { ...result, held_by: undefined };
    expect(viewJourney({ id: 'c1', source: 'criterion' }, unnamed, true, null, 'playwright_sandbox')!.why).toBe(UNCONFIRMED_SENTENCE);
  });

  it('a rule that turns a point without naming itself fails here', () => {
    const source = (file: string) => readFileSync(path.resolve(__dirname, file), 'utf8');
    // The one literal is inside `hold`, which takes the code.
    expect(source('../src/verify/sandboxVerdict.ts').match(/result: *['"]blocked['"] *[},]/g)).toEqual(["result: 'blocked' }"]);
    const worker = source('../../worker/src/verifyRun.ts').split('\n').filter((l) => /result: *"blocked"/.test(l));
    expect(worker.length).toBeGreaterThan(0);
    for (const line of worker) expect(line).toMatch(/reported_fail: true|held_by: "/);
  });
});

describe('D#6: a key split by a character nobody sees is masked before it is stored', () => {
  // Put together here so that no scanner reads this file as holding a key.
  const KEYS: [string, string][] = [
    ['GitHub', 'ghp_' + 'a1B2'.repeat(9)],
    ['Anthropic', 'sk-ant-' + 'api03-' + 'a1B2c3D4'.repeat(8)],
    ['Vercel', 'vck_' + 'a1B2c3D4'.repeat(6)],
    ['Stripe', 'sk_' + 'live_' + 'a1B2c3D4'.repeat(4)],
    ['AWS', 'AKIA' + 'IOSFODNN7EXAMPLE'],
  ];
  const UNSEEN = ['\u200b', '\u2060', '\ufe0f', '\u034f', '\u3164'];
  it.each(KEYS)('%s', (_name, key) => {
    for (const gap of UNSEEN) {
      const split = `${key.slice(0, 9)}${gap}${key.slice(9)}`;
      const parsed = parseEnvelope({ journeys: [{ id: 'c1', result: 'fail', steps: [{ did: `typed ${split}`, dom_fact: `shows ${split}` }], console_errors: 0, undo_checked: false, reloaded: false }] });
      if (!parsed.ok) throw new Error(parsed.rejection);
      const stored = JSON.stringify(parsed.journeys);
      expect(stored).not.toContain(key.slice(9));
      expect(stored).not.toContain(key.slice(0, 9) + ' ');
    }
  });
});

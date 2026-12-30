/**
 * The tester's named tests, run in its sandbox with the change and again with the change's own files put back (packages/runner/scripts/behaviour-runs.mjs).
 * What comes back is written in a place the reviewed code can write, so it is a line on the run and nothing more: no gate, review or merge decision reads it.
 */
import { readBehaviours } from './behaviourList.js';

export const BEHAVIOUR_RUNS_EVENT = 'run.behaviour_runs';
/** The most tests one sandbox is asked to run, and the script's own time for all of them. */
export const BEHAVIOUR_RUNS_MAX_TESTS = 20;
export const BEHAVIOUR_RUNS_BUDGET_MS = 90_000;
/** Everything the runs take, the network's closing and the checkout included, where the step has that long; with less than the least, they are not run. */
export const BEHAVIOUR_RUNS_TOTAL_MS = 150_000;
export const BEHAVIOUR_RUNS_LEAST_MS = 90_000;
/** The line for a run whose step had no time left for them. */
export const behaviourRunsNoTime = (tests: number): string => `A note, not proof. The ${count(tests, 'named test was', 'named tests were')} not run with and without the change: no time was left for it.`;
/** What of the script's answer is read; more than this is not an answer. */
export const BEHAVIOUR_RUNS_MAX_CHARS = 200_000;
/** The line is cut here; the run's events are read at most 700 characters long. */
const MAX_LINE = 680;
const NAMED = 3;

export interface NamedTest {
  file: string;
  name: string;
}

/** The tests a tester's answer names, each once. */
export function namedTests(envelope: Record<string, unknown> | null): NamedTest[] {
  const out = new Map<string, NamedTest>();
  for (const b of readBehaviours(envelope) ?? []) {
    if (b.test !== null && b.test.name !== '') out.set(JSON.stringify([b.test.file, b.test.name]), { file: b.test.file, name: b.test.name });
  }
  return [...out.values()].slice(0, BEHAVIOUR_RUNS_MAX_TESTS);
}

type Said = 'shows' | 'passesWithout' | 'failsHere' | 'noService' | 'onceOnly' | 'unknown';
/** The script's two states for one test. Anything it does not say in these words is "not known". */
function said(head: unknown, base: unknown): Said {
  if (head === 'no_service' || (head === 'pass' && base === 'no_service')) return 'noService';
  if (head === 'pass' && base === 'not_repeated') return 'onceOnly';
  if (head === 'fail') return 'failsHere';
  if (head !== 'pass') return 'unknown';
  if (base === 'pass') return 'passesWithout';
  return base === 'fail' ? 'shows' : 'unknown';
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
/** A path as the script echoed it, shown only where it is a plain one. */
const plain = (value: unknown): string | null => (typeof value === 'string' && /^[\w@()[\]./-]{1,100}$/.test(value) ? value : null);

/** The line for the run; null where the answer cannot be read or holds no test. `asked`: what was to be run; no other file name is shown. */
export function behaviourRunsSentence(raw: string, asked: readonly NamedTest[]): string | null {
  const askedFiles = new Set(asked.map((t) => t.file));
  if (raw.length > BEHAVIOUR_RUNS_MAX_CHARS) return null;
  let tests: unknown;
  try {
    tests = (JSON.parse(raw) as { tests?: unknown } | null)?.tests;
  } catch {
    // fx-swallow-ok: the file is written where the reviewed code can write; an answer that is not JSON is no answer, and no line is kept.
    return null;
  }
  if (!Array.isArray(tests)) return null;
  const by: Record<Said, unknown[]> = { shows: [], passesWithout: [], failsHere: [], noService: [], onceOnly: [], unknown: [] };
  for (const t of tests.slice(0, BEHAVIOUR_RUNS_MAX_TESTS)) {
    if (typeof t !== 'object' || t === null) continue;
    const { head, base, file } = t as { head?: unknown; base?: unknown; file?: unknown };
    by[said(head, base)].push(file);
  }
  const total = Object.values(by).reduce((n, list) => n + list.length, 0);
  if (total === 0) return null;
  const files = (list: unknown[]): string => {
    // The answer is written where the reviewed code can write: a name it made up (one shaped like an address, say) is never shown.
    const names = [...new Set(list.map(plain).filter((f) => f !== null && askedFiles.has(f)))];
    if (names.length === 0) return '';
    return ` (${names.slice(0, NAMED).join(', ')}${names.length > NAMED ? ', ...' : ''})`;
  };
  const parts = [
    by.shows.length > 0 ? `${count(by.shows.length, 'fails', 'fail')} without it, as a test of the change should` : '',
    by.passesWithout.length > 0 ? `${count(by.passesWithout.length, 'passes', 'pass')} without it${files(by.passesWithout)}` : '',
    by.failsHere.length > 0 ? `${count(by.failsHere.length, 'fails', 'fail')} with it here${files(by.failsHere)}` : '',
    by.onceOnly.length > 0 ? `${by.onceOnly.length} passed without it once and could not be run a second time` : '',
    by.noService.length > 0 ? `${by.noService.length} cannot be run here, for want of a database or another service` : '',
    by.unknown.length > 0 ? `${by.unknown.length} could not be run or judged` : '',
  ].filter((p) => p !== '');
  // What the line is worth goes first: whatever the cut takes, it is not that.
  return `A note, not proof. The ${count(total, 'named test', 'named tests')}, run here with and without the change: ${parts.join('; ')}.`.slice(0, MAX_LINE);
}

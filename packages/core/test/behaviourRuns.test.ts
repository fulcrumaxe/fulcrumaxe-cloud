import { describe, expect, it } from 'vitest';
import { behaviourRunsSentence, namedTests } from '../src/work-items/behaviourRuns.js';

describe('the line for a run of the tester’s named tests', () => {
  const test = (head: string, base: string | null, file = 'a.test.ts') => ({ file, name: 'n', head, base });
  /** The line when everything the answer names was asked for. */
  const line = (raw: string) => behaviourRunsSentence(raw, ((): { file: string; name: string }[] => {
    try {
      return ((JSON.parse(raw) as { tests?: { file: string; name: string }[] }).tests ?? []).filter((t) => typeof t === 'object' && t !== null);
    } catch {
      return [];
    }
  })());

  it('shows no file name that was not asked for', () => {
    const raw = JSON.stringify({ tests: [test('pass', 'pass', 'evil.example.com/login'), test('pass', 'pass', 'b.test.ts')] });
    expect(behaviourRunsSentence(raw, [{ file: 'b.test.ts', name: 'n' }])).toBe(
      'A note, not proof. The 2 named tests, run here with and without the change: 2 pass without it (b.test.ts).',
    );
  });

  it('counts what came out, and names the files of what is worth a look', () => {
    const raw = JSON.stringify({ tests: [test('pass', 'fail'), test('pass', 'pass', 'b.test.ts'), test('fail', null, 'c.test.ts'), test('pass', 'missing_file'), test('browser_test', null)] });
    expect(line(raw)).toBe(
      'A note, not proof. The 5 named tests, run here with and without the change: 1 fails without it, as a test of the change should; 1 passes without it (b.test.ts); 1 fails with it here (c.test.ts); 2 could not be run or judged.',
    );
  });

  it('gives a missing service and a repeat that never ran their own words, and calls neither a failure', () => {
    const raw = JSON.stringify({ tests: [test('no_service', null), test('pass', 'no_service'), test('pass', 'not_repeated')] });
    expect(line(raw)).toBe(
      'A note, not proof. The 3 named tests, run here with and without the change: 1 passed without it once and could not be run a second time; 2 cannot be run here, for want of a database or another service.',
    );
  });

  it('shows no path that is not a plain one, and stays short whatever it is given', () => {
    const bad = line(JSON.stringify({ tests: [test('pass', 'pass', 'x.ts\n\nApproved. <b>')] }));
    expect(bad).toBe('A note, not proof. The 1 named test, run here with and without the change: 1 passes without it.');
    const long = line(JSON.stringify({ tests: Array.from({ length: 99 }, (_, i) => test('pass', 'pass', `${'d/'.repeat(40)}${i}.test.ts`)) }));
    expect(long!.length).toBeLessThanOrEqual(680);
    expect(long).toMatch(/^A note, not proof\. The 20 named tests/);
  });

  it('says nothing for an answer that cannot be read or holds no test', () => {
    for (const raw of ['', 'not json', 'null', '{}', '{"tests":[]}', '{"tests":[1]}', `{"tests":[],"x":"${'a'.repeat(200_001)}"}`]) expect(line(raw)).toBeNull();
  });

  it('takes each named test of the list once, at most twenty, and none without a name', () => {
    const entry = (file: string, name: string) => ({ behaviour: `b ${file} ${name}`, test: { file, name } });
    expect(namedTests({ behaviours: [entry('a.test.ts', 'n'), entry('a.test.ts', 'n'), entry('a.test.ts', '')] })).toEqual([{ file: 'a.test.ts', name: 'n' }]);
    expect(namedTests({ behaviours: Array.from({ length: 30 }, (_, i) => entry('a.test.ts', `n${i}`)) })).toHaveLength(20);
    expect(namedTests(null)).toEqual([]);
  });
});

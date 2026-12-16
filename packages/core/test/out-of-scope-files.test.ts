import { describe, expect, it } from 'vitest';
import { isTestShapedFile, isWidenableTestFile } from '@fulcrumaxe/runner-protocol';
import { readOutOfScopeFiles, scopeWidenedSentence, widenablePaths } from '../src/work-items/checkFailure.js';

/** Bug 150: the cloud's reader of the runner's `out of scope files (N): ...` line, and the one decision on it. */
const sentence = "the check was not run: 2 changed files are outside the Spec's file list";
const line = (rest: string) => `${sentence}\nout of scope files ${rest}\n`;

describe('the test-file rule (one place: isTestShapedFile)', () => {
  it('a test, tests or __tests__ directory segment, or .test. / .spec. in the file name; never a config file or a plain source file', () => {
    for (const p of ['apps/live-e2e/test/walk-packs.test.ts', 'packages/a/tests/x.ts', 'packages/a/__tests__/x.ts', 'src/a.test.ts', 'src/a.spec.tsx', 'test/helpers/fixture.json']) expect(isTestShapedFile(p), p).toBe(true);
    for (const p of ['src/a.ts', 'src/testing/a.ts', 'src/test.ts', 'src/contest/a.ts', 'vitest.config.ts', 'apps/x/test/vitest.config.ts', 'packages/a/latest.ts']) expect(isTestShapedFile(p), p).toBe(false);
  });
});

describe('readOutOfScopeFiles', () => {
  it('reads kinds and plain paths, sorted as given, with the unnamed count', () => {
    expect(readOutOfScopeFiles(line('(3): modified a/test/x.ts, added b.test.ts (and 1 more)'))).toEqual({ count: 3, files: [{ path: 'a/test/x.ts', kind: 'modified' }, { path: 'b.test.ts', kind: 'added' }], more: 1 });
    expect(readOutOfScopeFiles(line('(2): (and 2 more)'))).toEqual({ count: 2, files: [], more: 2 });
    // bug 162: one non-test file, named; and the lone count with no name the runner used to send
    expect(readOutOfScopeFiles(line('(1): modified src/routes/x.ts'))).toEqual({ count: 1, files: [{ path: 'src/routes/x.ts', kind: 'modified' }], more: 0 });
    expect(readOutOfScopeFiles(line('(1): (and 1 more)'))).toEqual({ count: 1, files: [], more: 1 });
  });

  it('refuses everything it cannot read in full: no line, two lines, a bad kind, a bad path, a repeat, or a count that disagrees', () => {
    expect(readOutOfScopeFiles(sentence)).toBeNull();
    expect(readOutOfScopeFiles(null)).toBeNull();
    expect(readOutOfScopeFiles(`${line('(1): modified a.test.ts')}${line('(1): modified b.test.ts')}`)).toBeNull();
    for (const rest of ['(1): deleted a.test.ts', '(1): modified', '(1): modified a.test.ts extra', '(1): modified ../a.test.ts', '(1): modified /a.test.ts', '(1): modified a b.test.ts', '(1): modified app/[id]/a.test.ts', '(2): modified a.test.ts, modified a.test.ts', '(2): modified a.test.ts', '(1): modified a.test.ts (and 1 more)', '(0): ', '(01): modified a.test.ts', '(x): modified a.test.ts', '(1) modified a.test.ts']) {
      expect(readOutOfScopeFiles(line(rest)), rest).toBeNull();
    }
  });

  it('reads only a line that starts a line: the same words inside the text of other output are not a line', () => {
    expect(readOutOfScopeFiles(`${sentence} out of scope files (1): modified a.test.ts`)).toBeNull();
  });
});

describe('widenablePaths: every path modified AND a test file, read in full, within the cap', () => {
  const ok = (rest: string) => widenablePaths(readOutOfScopeFiles(line(rest)));
  it('widens exactly the named existing test files, sorted', () => {
    expect(ok('(2): modified z/test/z.test.ts, modified apps/live-e2e/test/walk-packs.test.ts')).toEqual(['apps/live-e2e/test/walk-packs.test.ts', 'z/test/z.test.ts']);
  });
  it('refuses an added file, a non-test file, a config file, a cut list and an empty read', () => {
    expect(ok('(1): added a.test.ts')).toBeNull();
    expect(ok('(2): modified a.test.ts, added b.test.ts')).toBeNull();
    expect(ok('(1): modified src/a.ts')).toBeNull();
    expect(ok('(2): modified a.test.ts, modified src/a.ts')).toBeNull();
    expect(ok('(1): modified test/vitest.config.ts')).toBeNull();
    expect(ok('(2): modified a.test.ts (and 1 more)')).toBeNull();
    expect(ok('(1): (and 1 more)')).toBeNull();
    expect(widenablePaths(null)).toBeNull();
  });
  it('a hand-made read whose count does not match its names is refused, and so is a set over the cap', () => {
    expect(widenablePaths({ count: 2, files: [{ path: 'a.test.ts', kind: 'modified' }], more: 0 })).toBeNull();
    const many = Array.from({ length: 21 }, (_, i) => ({ path: `t/test/f${String(i)}.test.ts`, kind: 'modified' as const }));
    expect(widenablePaths({ count: 21, files: many, more: 0 })).toBeNull();
    expect(widenablePaths({ count: 20, files: many.slice(0, 20), more: 0 })).toHaveLength(20);
  });
});

describe('workflow changes are never widened automatically (.github at any depth, any case)', () => {
  it('isWidenableTestFile is isTestShapedFile minus any .github directory; isTestShapedFile itself is unchanged', () => {
    for (const p of ['packages/a/.github/test/x.test.ts', 'a/.GitHub/y.test.ts', '.github/workflows/ci.test.yml', 'a/.GITHUB/tests/z.ts']) {
      expect(isTestShapedFile(p), p).toBe(true);
      expect(isWidenableTestFile(p), p).toBe(false);
    }
    for (const p of ['a/test/x.test.ts', 'a/github/test/x.test.ts', 'a/.githubx/test/x.test.ts']) expect(isWidenableTestFile(p), p).toBe(true);
  });

  it('one such path refuses the whole set, whether read from a line or made by hand', () => {
    expect(widenablePaths(readOutOfScopeFiles(line('(2): modified a/test/x.test.ts, modified packages/a/.github/test/y.test.ts')))).toBeNull();
    expect(widenablePaths({ count: 1, files: [{ path: '.github/workflows/ci.test.yml', kind: 'modified' }], more: 0 })).toBeNull();
    expect(widenablePaths({ count: 2, files: [{ path: 'a/test/x.test.ts', kind: 'modified' }, { path: 'a/.GitHub/test/y.test.ts', kind: 'modified' }], more: 0 })).toBeNull();
  });
});

describe('scopeWidenedSentence', () => {
  it('says in plain words how many existing test files were added and which', () => {
    expect(scopeWidenedSentence(['a.test.ts'])).toBe("Added 1 existing test file to this build's file list: a.test.ts. The check had not run because the change touched it; a new round was started so it runs now.");
    expect(scopeWidenedSentence(['a.test.ts', 'b.test.ts'])).toContain('Added 2 existing test files to this build\'s file list: a.test.ts, b.test.ts.');
    expect(scopeWidenedSentence(Array.from({ length: 12 }, (_, i) => `t${String(i)}.test.ts`))).toContain('(and 2 more)');
  });
});

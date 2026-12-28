import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { lineFor } from '../src/onboarding/previewProgress.js';
import { DEPS_CAUSE_WORDS, depsCauseHelp, type DepsCause } from '../src/runActions/depsCause.js';
import { fixedCauseSentence, reviewerNoVerdictSentence } from '../src/work-items/activity.js';

const capital = (s: string): string => s.replace(/^./, (c) => c.toUpperCase());

describe('a project whose dependencies can never be installed', () => {
  it.each(Object.entries(DEPS_CAUSE_WORDS))('%s: the person is told the reason, not offered a re-run', (cause, words) => {
    const s = reviewerNoVerdictSentence(['code_reviewer', cause])!;
    // The one cause found after the model ran says the answer does not count, never that no model was run.
    const after = cause === 'review_commit_unconfirmed';
    expect(s).toContain(after ? `The code reviewer's answer does not count: ${words}.` : `The code reviewer did not review this pull request: ${words}.`);
    expect(s.includes('No model was run for it')).toBe(!after);
    expect(s).toContain('merge or close it on GitHub');
    expect(s).not.toMatch(/Continue the review|did not install|null|undefined/);
    expect(lineFor('run.stage', { stage: cause })).toBe(capital(words));
  });

  it('the missing lockfile says what to commit', () => {
    expect(reviewerNoVerdictSentence(['code_reviewer', 'deps_lockfile_missing'])).toContain('Commit a pnpm-lock.yaml or package-lock.json');
  });

  it('an unreachable package server is named where its name is a plain host name, and only there', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'deps_other_server'], undefined, { host: 'npm.corp.example' })!;
    expect(s).toContain("this project's packages come from npm.corp.example, a server the run cannot reach. No model was run for it");
    expect(lineFor('run.stage', { stage: 'deps_other_server', host: 'npm.corp.example' })).toBe("This project's packages come from npm.corp.example, a server the run cannot reach");
    for (const host of ['https://npm.corp.example', 'u:p@npm.corp.example', 'npm.corp.example:8443', '*.corp.example', '10.0.0.1', 'UPPER.example', `${'a'.repeat(60)}.${'b'.repeat(60)}.example`, 7, null]) {
      expect(reviewerNoVerdictSentence(['code_reviewer', 'deps_other_server'], undefined, { host: host as string })).toContain("come from a server the run cannot reach.");
    }
  });

  it('a public server that did not answer is told apart, and is not a fixed cause', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'deps_install_failed'], undefined, { serverDown: true })!;
    expect(s).toContain('The public package server did not answer. Try again later.');
    expect(s).toContain('Continue the review');
    expect(lineFor('run.stage', { stage: 'deps_server_down' })).toBe('The public package server did not answer. Try again later.');
    expect(fixedCauseSentence('reviewer_no_verdict', ['code_reviewer', 'deps_install_failed'], { serverDown: true })).toBeNull();
  });

  it("the Needs you app knows every cause by the same words and help", () => {
    const source = readFileSync(new URL('../../../apps/workspace/apps/needs-you/needs-you-model.js', import.meta.url), 'utf8');
    const help = /const READ_IT_YOURSELF = "(.*)";/.exec(source)![1]!;
    const block = /const FIXED_CAUSES = \[([\s\S]*?)\n\];/.exec(source)![1]!;
    const copy = [...block.matchAll(/^ {2}\["(.*?)", (?:READ_IT_YOURSELF|"(.*)")\],$/gm)].map((m) => [m[1]!, m[2] ?? help]);
    expect(copy).toEqual(Object.entries(DEPS_CAUSE_WORDS).map(([code, words]) => [words, depsCauseHelp(code as DepsCause)]));
  });

  it("the Runs app's copy of the words is the same", () => {
    const source = readFileSync(new URL('../../../apps/workspace/apps/runs/runs-detail.js', import.meta.url), 'utf8');
    const block = /const DEPS_CAUSE_LINES = \{([\s\S]*?)\n\};/.exec(source)![1]!;
    const copy = Object.fromEntries([...block.matchAll(/^ {2}(\w+): "(.*)",$/gm)].map((m) => [m[1]!, m[2]!]));
    expect(copy).toEqual(Object.fromEntries(Object.entries(DEPS_CAUSE_WORDS).map(([code, words]) => [code, capital(words)])));
  });
});

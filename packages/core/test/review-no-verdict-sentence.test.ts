import { describe, expect, it } from 'vitest';
import { reviewerNoVerdictSentence } from '../src/work-items/activity.js';

describe('reviewerNoVerdictSentence', () => {
  it('an install check that never answered is said in those words', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'deps_install_unknown'])!;
    expect(s).toContain("did not count: we could not tell whether the project was installed");
    expect(s).not.toMatch(/did not install|null|undefined/);
  });

  it('a pass that was not counted says the install failed, that the cause was not recorded, and what a person can do', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'deps_install_failed'])!;
    expect(s).toContain("The code reviewer's pass did not count: the project's dependencies did not install");
    expect(s).toContain('The platform did not record why');
    expect(s).toContain('add registry.npmjs.org to .fulcrumaxe/runner-sandbox.json');
    expect(s).toContain('Sandbox allowances in the Repos app');
    expect(s).toContain('a clean install from the committed lockfile');
    expect(s).toContain('press Continue the review');
    expect(s).not.toMatch(/null|undefined/);
  });

  it('names the reviewer and how it ended, and names the button that reviews again', () => {
    const s = reviewerNoVerdictSentence(['security_reviewer', 'resource_limit']);
    expect(s).toContain('The security reviewer could not finish reviewing this pull request: it was stopped at its memory limit');
    expect(s).toContain('press Continue the review for this item on the Needs you page');
  });

  it('a reviewer the turn limit stopped is named so, and is not said to have been tried again', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'turn_limit']);
    expect(s).toContain('it was stopped at the turn limit, so it was not run again. No verdict was recorded');
    expect(s).not.toContain('every time');
  });

  it('a review whose change could not be shown says so', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'review_diff_unavailable']);
    expect(s).toContain('could not finish reviewing this pull request: the change could not be shown against its base branch, every time it was tried');
    expect(s).toContain('press Continue the review');
  });

  it.each(['succeeded', 'no_verdict', 'empty_agent_output'])('a run that finished with no verdict block (%s) reads as finished without a verdict, not as an environment problem', (end) => {
    const s = reviewerNoVerdictSentence(['security_reviewer', end]);
    expect(s).toContain('The security reviewer could not finish reviewing this pull request: it finished without giving a verdict');
    expect(s).not.toMatch(/environment|tests/);
    expect(s).toContain('No verdict was recorded and no changes were requested');
  });

  it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf'])('a reviewer code that is the object property "%s" is not a reviewer: null, never an inherited value', (key) => {
    expect(reviewerNoVerdictSentence([key, 'agent_failed'])).toBeNull();
  });

  it.each(['constructor', 'toString', '__proto__'])('an end code that is the object property "%s" reads as the generic end', (key) => {
    expect(reviewerNoVerdictSentence(['code_reviewer', key])).toContain('its run ended without a verdict');
  });

  it('a second run that was lost still shows what the first one noted', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'runner_lost'], { findings: ['the total is wrong'], open: ['migration not run'], checked: [] });
    expect(s).toContain('Found wrong so far: the total is wrong.');
    expect(s).toContain('Not checked: migration not run.');
    // Continue alone starts nothing then, so it is not offered alone.
    expect(s).toContain("press Retry on the reviewer's run");
    expect(s).toContain('Continue the review by itself starts no other run');
    expect(s).not.toContain('ran out of time');
  });

  it('a lost run with nothing noted is continued by the person', () => {
    const s = reviewerNoVerdictSentence(['code_reviewer', 'runner_lost'], { findings: [], open: [], checked: ['read'] });
    expect(s).toContain('can press Continue the review');
    expect(s).not.toContain('press Retry');
  });

  it('no reasons: null', () => {
    expect(reviewerNoVerdictSentence([])).toBeNull();
  });
});

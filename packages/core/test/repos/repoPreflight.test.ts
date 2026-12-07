import { describe, expect, it } from 'vitest';
import { BLOCKS, PREFLIGHT_CHECK_IDS, runRepoPreflight, type PreflightCheck, type PreflightCheckId } from '../../src/repos/repoPreflight.js';
import { classicProtection, githubFake, otherRule, pullRequestRule, statusChecksRule, type FakeSettings } from './fixtures/githubPreflightFake.js';

const repo = { owner: 'acme', name: 'site' };
async function run(s: FakeSettings = {}): Promise<{ by: Record<PreflightCheckId, PreflightCheck>; calls: string[] }> {
  const gh = githubFake(s);
  const checks = await runRepoPreflight(gh, repo);
  expect(checks.map((c) => c.id)).toEqual([...PREFLIGHT_CHECK_IDS]);
  return { by: Object.fromEntries(checks.map((c) => [c.id, c])) as Record<PreflightCheckId, PreflightCheck>, calls: gh.calls };
}

describe('repo preflight', () => {
  it('a repo that does not get in the way is ok on every check, and has a plain sentence and an https GitHub link each', async () => {
    const { by } = await run();
    for (const c of Object.values(by)) {
      expect(c.status).toBe('ok');
      expect(c.message.length).toBeGreaterThan(10);
      expect(c.link).toMatch(/^https:\/\/github\.com\/acme\/site\/settings/);
    }
  });

  it('reads only the repo, the branch rules and the classic rule, and only for the default branch', async () => {
    const { calls } = await run({ defaultBranch: 'trunk' });
    expect(calls).toEqual(['', '/rules/branches/trunk', '/branches/trunk/protection']);
  });

  describe('squash merge', () => {
    it('is fix when squash merging is off', async () => {
      const { by } = await run({ allowSquash: false });
      expect(by.squash_merge.status).toBe('fix');
      expect(by.squash_merge.message).toContain('Allow squash merging');
      expect(by.squash_merge.link).toBe('https://github.com/acme/site/settings');
    });
    it('is unknown, never ok, when GitHub does not report the setting to the App', async () => {
      const { by } = await run({ hideMergeSettings: true });
      expect(by.squash_merge.status).toBe('unknown');
      expect(by.discussions.status).toBe('ok');
    });
  });

  describe('discussions', () => {
    it('is fix when Discussions are off', async () => {
      const { by } = await run({ hasDiscussions: false });
      expect(by.discussions.status).toBe('fix');
      expect(by.discussions.message).toContain('Discussions');
      expect(by.squash_merge.status).toBe('ok');
    });
    it('is unknown, never ok, when GitHub does not report the setting', async () => {
      const { by } = await run({ hideDiscussions: true });
      expect(by.discussions.status).toBe('unknown');
      expect(by.squash_merge.status).toBe('ok');
    });
  });

  describe('branch rules (rulesets)', () => {
    it('is fix for a rule that requires one approving review', async () => {
      const { by } = await run({ rules: [pullRequestRule(1)] });
      expect(by.branch_rulesets.status).toBe('fix');
      expect(by.branch_rulesets.message).toContain('approving reviews');
      expect(by.branch_rulesets.message).toContain(BLOCKS);
      expect(by.branch_rulesets.link).toBe('https://github.com/acme/site/settings/rules');
    });
    it('is ok for a pull request rule that asks for zero approvals', async () => {
      const { by } = await run({ rules: [pullRequestRule(0)] });
      expect(by.branch_rulesets.status).toBe('ok');
    });
    it('is fix for a rule that requires named status checks, and names what it needs', async () => {
      const { by } = await run({ rules: [statusChecksRule(['build'])] });
      expect(by.branch_rulesets.status).toBe('fix');
      expect(by.branch_rulesets.message).toContain('named status checks');
      expect(by.branch_rulesets.message.replace(BLOCKS, '')).not.toContain('approving reviews');
    });
    it('says both when both are required, once each', async () => {
      const { by } = await run({ rules: [pullRequestRule(2), statusChecksRule(['a']), statusChecksRule(['b'])] });
      expect(by.branch_rulesets.message).toContain('approving reviews and named status checks');
    });
    it('is ok for a status checks rule with an empty list and for rules that do not block a merge', async () => {
      const { by } = await run({ rules: [statusChecksRule([]), otherRule('non_fast_forward'), otherRule('deletion')] });
      expect(by.branch_rulesets.status).toBe('ok');
    });
    it('is unknown for a pull request rule whose approval count is missing or not a number', async () => {
      for (const parameters of [undefined, {}, { required_approving_review_count: '2' }, { required_approving_review_count: null }]) {
        const { by } = await run({ rules: [{ ...pullRequestRule(1), parameters }] });
        expect(by.branch_rulesets.status).toBe('unknown');
      }
    });
    it('is unknown for a status checks rule whose list is missing or not a list', async () => {
      for (const parameters of [undefined, {}, { required_status_checks: 'build' }, { required_status_checks: null }]) {
        const { by } = await run({ rules: [{ ...statusChecksRule(['build']), parameters }] });
        expect(by.branch_rulesets.status).toBe('unknown');
      }
    });
    it('still says fix when one rule is readable and blocks while another is unreadable', async () => {
      const { by } = await run({ rules: [pullRequestRule(1), { ...statusChecksRule([]), parameters: {} }] });
      expect(by.branch_rulesets.status).toBe('fix');
    });
    it('is unknown on a 403 and on a server error, never ok', async () => {
      expect((await run({ rules: 'forbidden' })).by.branch_rulesets.status).toBe('unknown');
      expect((await run({ rules: 'error' })).by.branch_rulesets.status).toBe('unknown');
    });
  });

  describe('classic branch protection', () => {
    it('is ok on 404: there is no classic rule', async () => {
      const { by } = await run({ protection: 'none' });
      expect(by.classic_protection.status).toBe('ok');
      expect(by.classic_protection.message).toContain('no classic');
    });
    it('is a soft unknown on 403 (the App has no Administration read), with the settings link, and does not fail the rest', async () => {
      const { by } = await run({ protection: 'admin_only', allowSquash: false });
      expect(by.classic_protection.status).toBe('unknown');
      expect(by.classic_protection.message).toContain("couldn't check");
      expect(by.classic_protection.link).toBe('https://github.com/acme/site/settings/branches');
      expect(by.squash_merge.status).toBe('fix');
    });
    it('is fix for protection that requires an approving review', async () => {
      const { by } = await run({ protection: classicProtection({ approvals: 1 }) });
      expect(by.classic_protection.status).toBe('fix');
      expect(by.classic_protection.message).toContain('approving reviews');
    });
    it('is fix for protection that requires named status checks, by contexts or by checks', async () => {
      const { by } = await run({ protection: classicProtection({ contexts: ['build'] }) });
      expect(by.classic_protection.status).toBe('fix');
      expect(by.classic_protection.message).toContain('named status checks');
      expect(by.classic_protection.message.replace(BLOCKS, '')).not.toContain('approving reviews');
      const viaChecks = await run({ protection: { required_status_checks: { strict: false, contexts: [], checks: [{ context: 'build', app_id: 1 }] } } });
      expect(viaChecks.by.classic_protection.status).toBe('fix');
    });
    it('is ok for protection that asks for zero approvals and no checks', async () => {
      const { by } = await run({ protection: classicProtection({ approvals: 0, contexts: [] }) });
      expect(by.classic_protection.status).toBe('ok');
    });
    it('is unknown when the reviews object has no numeric approval count', async () => {
      for (const reviews of [{}, { required_approving_review_count: '1' }, 'yes']) {
        const { by } = await run({ protection: { required_pull_request_reviews: reviews } });
        expect(by.classic_protection.status).toBe('unknown');
      }
    });
    it('is unknown when the status checks object has no list, or a list of the wrong type', async () => {
      for (const checks of [{ strict: false }, { contexts: 'build' }, { contexts: [], checks: 'build' }, 'yes']) {
        const { by } = await run({ protection: { required_status_checks: checks } });
        expect(by.classic_protection.status).toBe('unknown');
      }
    });
    it('is unknown on a server error', async () => {
      expect((await run({ protection: 'error' })).by.classic_protection.status).toBe('unknown');
    });
  });

  describe('a repository GitHub will not show', () => {
    it('is unknown on every check and asks nothing more', async () => {
      const { by, calls } = await run({ repoForbidden: true });
      expect(Object.values(by).map((c) => c.status)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
      expect(calls).toEqual(['']);
    });
    it('is unknown on every check when the repository is not there (404)', async () => {
      const checks = await runRepoPreflight(githubFake({ owner: 'someone-else' }), repo);
      expect(checks.map((c) => c.status)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
    });
  });

  it('pins the exact sentence that tells the person bypass settings cannot be seen', async () => {
    expect(BLOCKS).toBe(
      "The engine merges its own reviewed pull requests, so this stops it. Turn off required approving reviews and required status checks for the default branch. If you let the engine's identity bypass the rule instead, we can't see bypass settings, so this check keeps showing even after you add it; you can ignore it once you have.",
    );
    const { by } = await run({ rules: [pullRequestRule(1)], protection: classicProtection({ approvals: 1 }) });
    expect(by.branch_rulesets.message.endsWith(BLOCKS)).toBe(true);
    expect(by.classic_protection.message.endsWith(BLOCKS)).toBe(true);
  });

  it("percent-encodes ( ) ! ' * in a branch name so the installation client's path pattern accepts it", async () => {
    const gh = githubFake({ defaultBranch: 'release(1)!' });
    const checks = await runRepoPreflight(gh, repo);
    expect(gh.calls).toEqual(['', '/rules/branches/release%281%29%21', '/branches/release%281%29%21/protection']);
    expect(checks.map((c) => c.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    const odd = githubFake({ defaultBranch: "a'b*c" });
    await runRepoPreflight(odd, repo);
    expect(odd.calls[1]).toBe('/rules/branches/a%27b%2Ac');
    // the installation client's PATH_RE (packages/github/src/installationHttp.ts)
    for (const p of gh.calls.slice(1)) expect(`/repos/acme/site${p}`).toMatch(/^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.~%:/@+=-]*$/);
  });

  it('encodes a branch name with a slash segment by segment', async () => {
    const gh = githubFake({ defaultBranch: 'release/v1' });
    await runRepoPreflight(gh, repo);
    expect(gh.calls).toEqual(['', '/rules/branches/release/v1', '/branches/release/v1/protection']);
  });

  it('lets a dropped connection propagate instead of turning it into a result', async () => {
    await expect(runRepoPreflight(githubFake({ throwOnCall: 2 }), repo)).rejects.toThrow('socket hang up');
  });
});

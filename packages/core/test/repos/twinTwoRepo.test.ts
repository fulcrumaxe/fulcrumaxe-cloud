import { describe, expect, it } from 'vitest';
import { evaluateTwoRepo, protectionIsSource, rulesetIsSource, TWO_REPO_CODES, type TwoRepoCode, type TwoRepoDeps, type TwoRepoFacts } from '../../src/repos/twinTwoRepo.js';
import { actionsPerms, protection, repo, ruleset, rulesetSummary, runners, workflowPerms } from './fixtures/githubTwoRepoShapes.js';

type Reply = { status: number; body: unknown };
const facts: TwoRepoFacts = { publicRepo: { owner: 'acme', name: 'site', installationId: '5', ghRepoId: 11 }, twinRepo: { owner: 'acme', name: 'site-private', installationId: '5', ghRepoId: 12 } };

/** A GitHub where everything is as it should be; a test overrides one path. A path no override and no default names answers 404. */
function github(over: Record<string, Reply | 'throw'> = {}): TwoRepoDeps & { calls: string[] } {
  const calls: string[] = [];
  const table: Record<string, Reply | 'throw'> = {
    'site:': { status: 200, body: repo({ private: false, id: 11 }) },
    'site-private:': { status: 200, body: repo({ private: true, id: 12 }) },
    'site-private:/actions/permissions': { status: 200, body: actionsPerms(false) },
    'site:/actions/permissions/workflow': { status: 200, body: workflowPerms() },
    'site:/actions/runners': { status: 200, body: runners(0) },
    'site:/rulesets?includes_parents=true&per_page=100': { status: 200, body: [rulesetSummary(7)] },
    'site:/rulesets/7': { status: 200, body: ruleset() },
    ...over,
  };
  return {
    appSlug: 'fulcrumaxe-cloud',
    calls,
    github: {
      async get(r, path) {
        calls.push(`${r.name}:${path}`);
        const hit = table[`${r.name}:${path}`];
        if (hit === 'throw') throw new Error('socket hang up');
        return hit ?? { status: 404, body: { message: 'Not Found' } };
      },
    },
  };
}
const run = async (d: TwoRepoDeps, f: TwoRepoFacts = facts) => (await evaluateTwoRepo(f, d)).result;
const refused = (code: TwoRepoCode) => ({ ok: false, code });

describe('two-repo check', () => {
  it('passes when the pair is as expected, and reads the default branch by name', async () => {
    const d = github();
    const out = await evaluateTwoRepo(facts, d);
    expect(out).toEqual({ result: { ok: true }, defaultBranch: 'trunk' });
  });

  it('has exactly the closed codes the database accepts', () => {
    expect([...TWO_REPO_CODES].sort()).toEqual(['actions_can_approve_prs', 'actions_settings_unreadable', 'app_not_on_public_repo', 'default_branch_unreadable', 'github_unavailable', 'no_protected_default_branch', 'not_same_installation', 'public_repo_not_public', 'self_hosted_runners', 'twin_actions_enabled', 'twin_repo_not_private', 'workflow_token_not_read_only'].sort());
  });

  // Every refusal code, once.
  it.each<[TwoRepoCode, () => Promise<unknown>]>([
    ['app_not_on_public_repo', () => run(github({ 'site:': { status: 404, body: {} } }))],
    ['app_not_on_public_repo', () => run(github(), { ...facts, publicRepo: { ...facts.publicRepo, installationId: null } })],
    ['not_same_installation', () => run(github(), { ...facts, twinRepo: { ...facts.twinRepo, installationId: '6' } })],
    ['not_same_installation', () => run(github(), { ...facts, twinRepo: { ...facts.twinRepo, installationId: null } })],
    ['public_repo_not_public', () => run(github({ 'site:': { status: 200, body: repo({ private: true, id: 11 }) } }))],
    ['twin_repo_not_private', () => run(github({ 'site-private:': { status: 200, body: repo({ private: false, id: 12 }) } }))],
    ['app_not_on_public_repo', () => run(github({ 'site:': { status: 200, body: repo({ private: false, id: 99 }) } }))],
    ['app_not_on_public_repo', () => run(github(), { ...facts, publicRepo: { ...facts.publicRepo, ghRepoId: null } })],
    ['not_same_installation', () => run(github({ 'site-private:': { status: 200, body: repo({ private: true, id: 99 }) } }))],
    ['not_same_installation', () => run(github(), { ...facts, twinRepo: { ...facts.twinRepo, ghRepoId: null } })],
    ['twin_actions_enabled', () => run(github({ 'site-private:/actions/permissions': { status: 200, body: actionsPerms(true) } }))],
    ['workflow_token_not_read_only', () => run(github({ 'site:/actions/permissions/workflow': { status: 200, body: workflowPerms({ perms: 'write' }) } }))],
    ['actions_can_approve_prs', () => run(github({ 'site:/actions/permissions/workflow': { status: 200, body: workflowPerms({ approve: true }) } }))],
    ['actions_can_approve_prs', () => run(github({ 'site:/actions/permissions/workflow': { status: 200, body: { default_workflow_permissions: 'read' } } }))],
    ['self_hosted_runners', () => run(github({ 'site:/actions/runners': { status: 200, body: runners(2) } }))],
    ['no_protected_default_branch', () => run(github({ 'site:/rulesets?includes_parents=true&per_page=100': { status: 200, body: [] } }))],
    ['default_branch_unreadable', () => run(github({ 'site:': { status: 200, body: { id: 11, private: false } } }))],
    ['github_unavailable', () => run(github({ 'site:': 'throw' }))],
    ['github_unavailable', () => run(github({ 'site:/actions/runners': { status: 200, body: 'nope' } }))],
    ['github_unavailable', () => run(github({ 'site-private:/actions/permissions': { status: 500, body: {} } }))],
  ])('refuses with %s', async (code, go) => {
    expect(await go()).toEqual(refused(code));
  });

  // Ruling 151a: an Actions read that GitHub will not answer is a closed refusal, never a pass.
  it.each([403, 404])('answers actions_settings_unreadable when workflow permissions, runners or the twin Actions read answer %i', async (status) => {
    expect(await run(github({ 'site:/actions/permissions/workflow': { status, body: {} } }))).toEqual(refused('actions_settings_unreadable'));
    expect(await run(github({ 'site:/actions/runners': { status, body: {} } }))).toEqual(refused('actions_settings_unreadable'));
    expect(await run(github({ 'site-private:/actions/permissions': { status, body: {} } }))).toEqual(refused('actions_settings_unreadable'));
  });

  it('re-reads the default branch every time and follows a rename', async () => {
    const d = github({ 'site:': { status: 200, body: repo({ private: false, default_branch: 'main', id: 11 }) } });
    const out = await evaluateTwoRepo(facts, d);
    expect(out.defaultBranch).toBe('main');
    expect(out.result).toEqual({ ok: true });
    // a ruleset that named the old branch only does not cover the new one
    const d2 = github({ 'site:': { status: 200, body: repo({ private: false, default_branch: 'main', id: 11 }) }, 'site:/rulesets/7': { status: 200, body: ruleset({ include: ['refs/heads/trunk'] }) } });
    expect((await evaluateTwoRepo(facts, d2)).result).toEqual(refused('no_protected_default_branch'));
  });
});

describe('ruleset source (M-3)', () => {
  it('needs current_user_can_bypass to be exactly never', () => {
    expect(rulesetIsSource(ruleset(), 'trunk')).toBe(true);
    for (const bypass of ['always', 'pull_requests_only', 'exempt', 'something_new', ''] as const) expect(rulesetIsSource(ruleset({ bypass }), 'trunk')).toBe(false);
  });

  // Ruling 151a, first answer: the field is not returned to an installation token. That ruleset is not a source.
  it('does not count a ruleset whose response has no current_user_can_bypass', () => {
    expect(rulesetIsSource(ruleset({ bypass: null }), 'trunk')).toBe(false);
  });

  it('is still satisfied by classic protection when the ruleset does not say (the fallback path, end to end)', async () => {
    const d = github({ 'site:/rulesets/7': { status: 200, body: ruleset({ bypass: null }) }, 'site:/branches/trunk/protection': { status: 200, body: protection() } });
    expect((await evaluateTwoRepo(facts, d)).result).toEqual({ ok: true });
    const none = github({ 'site:/rulesets/7': { status: 200, body: ruleset({ bypass: null }) } });
    expect((await evaluateTwoRepo(facts, none)).result).toEqual(refused('no_protected_default_branch'));
  });

  it('refuses a ruleset that is not active, or lacks one required rule or parameter', () => {
    expect(rulesetIsSource(ruleset({ enforcement: 'evaluate' }), 'trunk')).toBe(false);
    expect(rulesetIsSource(ruleset({ enforcement: 'disabled' }), 'trunk')).toBe(false);
    expect(rulesetIsSource(ruleset({ pr: null }), 'trunk')).toBe(false);
    expect(rulesetIsSource(ruleset({ pr: { required_approving_review_count: 0 } }), 'trunk')).toBe(false);
    expect(rulesetIsSource(ruleset({ pr: { dismiss_stale_reviews_on_push: false } }), 'trunk')).toBe(false);
    expect(rulesetIsSource(ruleset({ pr: { require_last_push_approval: false } }), 'trunk')).toBe(false);
    const noNff = { ...ruleset(), rules: ruleset().rules.filter((r) => r.type !== 'non_fast_forward') };
    const noDel = { ...ruleset(), rules: ruleset().rules.filter((r) => r.type !== 'deletion') };
    expect(rulesetIsSource(noNff, 'trunk')).toBe(false);
    expect(rulesetIsSource(noDel, 'trunk')).toBe(false);
  });

  it('an exclude only counts as harmless when every entry is a literal other branch', () => {
    const excl = (...exclude: unknown[]) => rulesetIsSource(ruleset({ exclude: exclude as string[] }), 'trunk');
    expect(excl('refs/heads/release')).toBe(true);
    expect(excl('refs/heads/release', 'refs/heads/dev')).toBe(true);
    for (const bad of ['refs/heads/**', 'refs/heads/m*', 'refs/heads/ma?n', 'refs/heads/[m]ain', 'refs/heads/{a,b}', 'refs/heads/!x', '~DEFAULT_BRANCH', '~ALL', 'refs/heads/trunk', 'refs/heads/', 'trunk', 7, null]) {
      expect(excl(bad), String(bad)).toBe(false);
    }
    expect(excl('refs/heads/release', 'refs/heads/t*')).toBe(false);
  });

  it('covers the default branch only by a name it can be sure of', () => {
    expect(rulesetIsSource(ruleset({ include: ['~ALL'] }), 'trunk')).toBe(true);
    expect(rulesetIsSource(ruleset({ include: ['refs/heads/trunk'] }), 'trunk')).toBe(true);
    expect(rulesetIsSource(ruleset({ include: ['refs/heads/tr*'] }), 'trunk')).toBe(false);
    expect(rulesetIsSource(ruleset({ include: ['~DEFAULT_BRANCH'], exclude: ['~DEFAULT_BRANCH'] }), 'trunk')).toBe(false);
    expect(rulesetIsSource(ruleset({ include: [] }), 'trunk')).toBe(false);
    expect(rulesetIsSource(null, 'trunk')).toBe(false);
    expect(rulesetIsSource({ ...ruleset(), target: 'tag' }, 'trunk')).toBe(false);
  });

  it('is satisfied by one source among several that are not', async () => {
    const d = github({
      'site:/rulesets?includes_parents=true&per_page=100': { status: 200, body: [rulesetSummary(3), rulesetSummary(4, 'disabled'), rulesetSummary(7)] },
      'site:/rulesets/3': { status: 200, body: ruleset({ bypass: 'always' }) },
    });
    expect((await evaluateTwoRepo(facts, d)).result).toEqual({ ok: true });
    expect(d.calls).not.toContain('site:/rulesets/4');
  });
});

describe('classic protection source (M-3)', () => {
  it('needs approvals, a fresh approval, stale dismissal, no force push and no deletion', () => {
    expect(protectionIsSource(protection(), 'fulcrumaxe-cloud')).toBe(true);
    expect(protectionIsSource(protection({ approvals: 0 }), 'x')).toBe(false);
    expect(protectionIsSource(protection({ dismiss: false }), 'x')).toBe(false);
    expect(protectionIsSource(protection({ lastPush: false }), 'x')).toBe(false);
    expect(protectionIsSource(protection({ force: true }), 'x')).toBe(false);
    expect(protectionIsSource(protection({ del: true }), 'x')).toBe(false);
    expect(protectionIsSource({}, 'x')).toBe(false);
  });

  it('refuses when our App is on the pull request bypass list, in any letter case, and when an app is listed and we cannot name ours', () => {
    expect(protectionIsSource(protection({ apps: ['Fulcrumaxe-Cloud'] }), 'fulcrumaxe-cloud')).toBe(false);
    expect(protectionIsSource(protection({ apps: ['other-bot'] }), 'fulcrumaxe-cloud')).toBe(true);
    expect(protectionIsSource(protection({ apps: ['other-bot'] }), '')).toBe(false);
  });

  it('a 403 or 404 on the protection read is no source (and no error)', async () => {
    const d = github({ 'site:/rulesets?includes_parents=true&per_page=100': { status: 403, body: {} }, 'site:/branches/trunk/protection': { status: 404, body: {} } });
    expect((await evaluateTwoRepo(facts, d)).result).toEqual(refused('no_protected_default_branch'));
  });
});

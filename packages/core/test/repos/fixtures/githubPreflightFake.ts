import type { PreflightGithub } from '../../../src/repos/repoPreflight.js';

/**
 * A strict GitHub for the repo preflight. Response shapes are written from GitHub's REST documentation (docs.github.com/en/rest), not recorded from a live call:
 *   - "Get a repository": `default_branch`, `allow_squash_merge`, `has_discussions`, plus the other fields a real answer carries.
 *   - "Get rules for a branch" (`GET /repos/{o}/{r}/rules/branches/{branch}`): an array of `{type, parameters, ruleset_source_type, ruleset_source, ruleset_id}`; the answer is `[]` for a branch no rule covers (never 404).
 *   - "Get branch protection": 200 with `required_pull_request_reviews` / `required_status_checks`, 404 `Branch not protected`, and for an installation without Administration read 403 `Resource not accessible by integration`.
 * What it enforces that GitHub does: only GET, the repository must be the one it holds (404 `Not Found` otherwise), only the paths the documentation names, and a branch other than the default is a 404 on the protection read.
 * Not faithful, and said so: whether a repository response to an installation token that holds only Metadata read carries `allow_squash_merge` is not settled by the documentation, so the fake can omit it (`hideMergeSettings`).
 */
export type Rule = Record<string, unknown>;
export interface FakeSettings {
  owner?: string;
  name?: string;
  defaultBranch?: string;
  allowSquash?: boolean;
  hasDiscussions?: boolean;
  hideMergeSettings?: boolean;
  /** A GitHub that does not report `has_discussions` at all. */
  hideDiscussions?: boolean;
  /** `true`: the repository itself answers 403 (App not on it). */
  repoForbidden?: boolean;
  rules?: Rule[] | 'forbidden' | 'error';
  /** `none` is 404, `admin_only` is the 403 an installation without Administration read gets. */
  protection?: 'none' | 'admin_only' | Record<string, unknown> | 'error';
  /** The fake throws on the n-th call (1-based) to model a dropped connection. */
  throwOnCall?: number;
}

export const pullRequestRule = (count: number): Rule => ({
  type: 'pull_request',
  parameters: { dismiss_stale_reviews_on_push: false, require_code_owner_review: false, require_last_push_approval: false, required_approving_review_count: count, required_review_thread_resolution: false },
  ruleset_source_type: 'Repository',
  ruleset_source: 'acme/site',
  ruleset_id: 11,
});
export const statusChecksRule = (contexts: string[]): Rule => ({
  type: 'required_status_checks',
  parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: contexts.map((context) => ({ context, integration_id: 15368 })) },
  ruleset_source_type: 'Repository',
  ruleset_source: 'acme/site',
  ruleset_id: 12,
});
export const otherRule = (type: string): Rule => ({ type, ruleset_source_type: 'Repository', ruleset_source: 'acme/site', ruleset_id: 13 });

export const classicProtection = (o: { approvals?: number; contexts?: string[] } = {}): Record<string, unknown> => ({
  url: 'https://api.github.com/repos/acme/site/branches/main/protection',
  ...(o.approvals === undefined
    ? {}
    : { required_pull_request_reviews: { url: 'https://api.github.com/repos/acme/site/branches/main/protection/required_pull_request_reviews', dismiss_stale_reviews: false, require_code_owner_reviews: false, require_last_push_approval: false, required_approving_review_count: o.approvals } }),
  ...(o.contexts === undefined
    ? {}
    : { required_status_checks: { url: 'https://api.github.com/repos/acme/site/branches/main/protection/required_status_checks', strict: false, contexts: o.contexts, checks: o.contexts.map((context) => ({ context, app_id: null })) } }),
  enforce_admins: { url: 'https://api.github.com/repos/acme/site/branches/main/protection/enforce_admins', enabled: false },
  allow_force_pushes: { enabled: false },
  allow_deletions: { enabled: false },
});

/** RFC 3986 percent-encoding per segment, written independently of the code under test: only unreserved characters stay bare. */
const enc = (b: string): string => b.split('/').map((seg) => [...seg].map((c) => (/[A-Za-z0-9._~-]/.test(c) ? c : [...new TextEncoder().encode(c)].map((x) => `%${x.toString(16).toUpperCase().padStart(2, '0')}`).join(''))).join('')).join('/');

export function githubFake(s: FakeSettings = {}): PreflightGithub & { calls: string[] } {
  const owner = s.owner ?? 'acme';
  const name = s.name ?? 'site';
  const branch = s.defaultBranch ?? 'main';
  const calls: string[] = [];
  const notFound = { status: 404, body: { message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' } };
  const forbidden = { status: 403, body: { message: 'Resource not accessible by integration', documentation_url: 'https://docs.github.com/rest', status: '403' } };
  return {
    calls,
    async get(repo, path) {
      calls.push(path);
      if (s.throwOnCall === calls.length) throw new Error('socket hang up');
      if (typeof path !== 'string' || (path !== '' && !path.startsWith('/'))) throw new Error(`fake github: a path is '' or starts with '/', got ${JSON.stringify(path)}`);
      if (repo.owner !== owner || repo.name !== name) return notFound;
      if (s.repoForbidden) return forbidden;
      if (path === '') {
        return {
          status: 200,
          body: {
            id: 1296269,
            node_id: 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5',
            name,
            full_name: `${owner}/${name}`,
            private: true,
            owner: { login: owner, id: 1, type: 'Organization' },
            default_branch: branch,
            ...(s.hideMergeSettings ? {} : { allow_squash_merge: s.allowSquash ?? true, allow_merge_commit: true, allow_rebase_merge: true }),
            ...(s.hideDiscussions ? {} : { has_discussions: s.hasDiscussions ?? true }),
            has_issues: true,
          },
        };
      }
      if (path === `/rules/branches/${enc(branch)}`) {
        if (s.rules === 'forbidden') return forbidden;
        if (s.rules === 'error') return { status: 500, body: { message: 'Server Error' } };
        return { status: 200, body: s.rules ?? [] };
      }
      if (path === `/branches/${enc(branch)}/protection`) {
        if (s.protection === 'admin_only') return forbidden;
        if (s.protection === 'error') return { status: 500, body: { message: 'Server Error' } };
        if (s.protection === undefined || s.protection === 'none') return { status: 404, body: { message: 'Branch not protected', documentation_url: 'https://docs.github.com/rest/branches/branch-protection#get-branch-protection', status: '404' } };
        return { status: 200, body: s.protection };
      }
      if (path.startsWith('/rules/branches/') || path.startsWith('/branches/')) return notFound;
      throw new Error(`fake github: the preflight asked for a path it should never read: ${path}`);
    },
  };
}

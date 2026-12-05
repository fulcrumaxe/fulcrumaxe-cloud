/**
 * Response shapes for the two-repo check, written from GitHub's REST documentation (docs.github.com/en/rest), not recorded from a live call. The real answers are checked in TR-11's staging live test (Ruling 151a).
 * Pages and the fields the check reads:
 *   - "Get a repository" (repos/repos#get-a-repository): `private`, `default_branch`.
 *   - "Get a repository ruleset" (repos/rules#get-a-repository-ruleset): `enforcement`, `target`, `conditions.ref_name.{include,exclude}`, `rules[].type`, `rules[].parameters` of `pull_request`
 *     (`required_approving_review_count`, `dismiss_stale_reviews_on_push`, `require_last_push_approval`), `current_user_can_bypass` (`always` | `pull_requests_only` | `never` | `exempt`; the docs say it is for the
 *     caller, and whether an installation token gets it is exactly what is unknown: so a response without it is a shape here too).
 *   - "Get branch protection" (branches/branch-protection#get-branch-protection): `required_pull_request_reviews.{dismiss_stale_reviews, required_approving_review_count, require_last_push_approval,
 *     bypass_pull_request_allowances.apps[].slug}`, `allow_force_pushes.enabled`, `allow_deletions.enabled`.
 *   - "Get default workflow permissions for a repository" (actions/permissions#get-default-workflow-permissions-for-a-repository): `default_workflow_permissions`, `can_approve_pull_request_reviews`.
 *   - "List self-hosted runners for a repository" (actions/self-hosted-runners#list-self-hosted-runners-for-a-repository): `total_count`, `runners[]`.
 *   - "Get GitHub Actions permissions for a repository" (actions/permissions#get-github-actions-permissions-for-a-repository): `enabled`.
 */
export const repo = (o: { private: boolean; default_branch?: string; id?: number }) => ({ id: o.id ?? 1, name: 'site', private: o.private, default_branch: o.default_branch ?? 'trunk' });
export const rulesetSummary = (id: number, enforcement = 'active') => ({ id, name: `r${id}`, target: 'branch', source_type: 'Repository', enforcement });
export const ruleset = (o: { bypass?: string | null; enforcement?: string; include?: string[]; exclude?: string[]; pr?: Record<string, unknown> | null; extra?: string[] } = {}) => ({
  id: 7,
  name: 'protect',
  target: 'branch',
  enforcement: o.enforcement ?? 'active',
  ...(o.bypass === null ? {} : { current_user_can_bypass: o.bypass ?? 'never' }),
  conditions: { ref_name: { include: o.include ?? ['~DEFAULT_BRANCH'], exclude: o.exclude ?? [] } },
  rules: [
    ...(o.pr === null ? [] : [{ type: 'pull_request', parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: true, required_review_thread_resolution: false, ...o.pr } }]),
    { type: 'non_fast_forward' },
    { type: 'deletion' },
    ...(o.extra ?? []).map((type) => ({ type })),
  ],
});
export const protection = (o: { apps?: string[]; approvals?: number; dismiss?: boolean; lastPush?: boolean; force?: boolean; del?: boolean } = {}) => ({
  required_pull_request_reviews: {
    dismiss_stale_reviews: o.dismiss ?? true,
    require_code_owner_reviews: false,
    required_approving_review_count: o.approvals ?? 1,
    require_last_push_approval: o.lastPush ?? true,
    bypass_pull_request_allowances: { users: [], teams: [], apps: (o.apps ?? []).map((slug) => ({ slug, id: 9 })) },
  },
  enforce_admins: { enabled: true },
  allow_force_pushes: { enabled: o.force ?? false },
  allow_deletions: { enabled: o.del ?? false },
});
export const workflowPerms = (o: { perms?: string; approve?: boolean } = {}) => ({ default_workflow_permissions: o.perms ?? 'read', can_approve_pull_request_reviews: o.approve ?? false });
export const runners = (n = 0) => ({ total_count: n, runners: Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `r${i}`, os: 'linux', status: 'online' })) });
export const actionsPerms = (enabled: boolean) => ({ enabled, allowed_actions: 'all' });

// The GitHub webhook events the app handles. Plain ESM with no imports so bare
// `node` (for example an ops script) can import it by relative path without
// pulling in the workspace's dependencies. eventMapper.ts re-exports it.
//
// `installation` is acknowledged but produces no work_items/run mapping --
// installation provisioning is H06's, not the event mapper's.
export const HANDLED_EVENT_NAMES = Object.freeze([
  'installation',
  'installation_repositories',
  'issues',
  'issue_comment',
  'discussion',
  'discussion_comment',
  'pull_request',
  'pull_request_review',
  // D#845 TR-10: a review comment is read by the leak detector only; it maps to no work item change.
  'pull_request_review_comment',
  'push',
  // D#519 MQ3-b: CI results are only a wake-up signal for the merge queue (`onRepoEvent`); they map to no work item change.
  'check_run',
  'check_suite',
  'status',
  // D#845 TR-1: a twin in two-repo mode re-checks the public repo's branch protection, Actions settings and visibility when these arrive (they only mark a check due).
  'repository',
  'repository_ruleset',
  // Classic branch protection changes (the other source the two-repo check accepts).
  'branch_protection_rule',
  'branch_protection_configuration',
]);

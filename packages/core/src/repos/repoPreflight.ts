/**
 * D#893 GAP-PREFLIGHT-G8: the repo preflight. The engine runs on the person's machine and works inside their repo: it opens Discussions and pull requests and squash-merges the ones it has reviewed.
 * This reads the settings that would stop that, so the person can fix them before work starts. It is a "not blocking the engine" check, not a stricter standard (the two-repo check in
 * `twinTwoRepo.ts` asks for much more, for a different purpose), and it never writes anything to GitHub.
 *
 * Each check answers one of three words:
 *   - `ok`      the setting does not get in the engine's way;
 *   - `fix`     it does, and `message` says what to change;
 *   - `unknown` GitHub did not tell our App (or this one read failed), so the person confirms it on the linked page. Never read as `ok`.
 *
 * Only the GitHub App's own installation token is used (through the injected port). Classic branch protection needs the Administration permission, which the App does not hold: a 403 there is the
 * expected answer and reads as `unknown`, a 404 means there is no classic rule. The rulesets read (`GET /repos/{o}/{r}/rules/branches/{b}`) needs no admin.
 * A transport failure (the port throws) is not a check result: it propagates, and the route answers 503.
 */

export type PreflightStatus = 'ok' | 'fix' | 'unknown';
export const PREFLIGHT_CHECK_IDS = ['squash_merge', 'discussions', 'branch_rulesets', 'classic_protection'] as const;
export type PreflightCheckId = (typeof PREFLIGHT_CHECK_IDS)[number];

export interface PreflightCheck {
  id: PreflightCheckId;
  status: PreflightStatus;
  /** One plain sentence for the person: what is fine, what to change, or what we could not see. */
  message: string;
  /** The GitHub settings page where the person looks or changes it. */
  link: string;
}

/** `path` is relative to the repository (`''` is the repository itself). It never throws for an HTTP status; a network failure may throw. */
export interface PreflightGithub {
  get(repo: { owner: string; name: string }, path: string): Promise<{ status: number; body: unknown }>;
}

type Repo = { owner: string; name: string };

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** A branch name as path segments, each encoded, so a name with a slash stays one ref and nothing else can be smuggled into the path. */
const branchPath = (branch: string): string => branch.split('/').map(encodeSegment).join('/');

/** `encodeURIComponent` leaves `( ) ! ' *` bare, but RFC 3986 reserves them and the installation client's path pattern refuses them, so they are percent-encoded too. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export const BLOCKS =
  "The engine merges its own reviewed pull requests, so this stops it. Turn off required approving reviews and required status checks for the default branch. If you let the engine's identity bypass the rule instead, we can't see bypass settings, so this check keeps showing even after you add it; you can ignore it once you have.";

export async function runRepoPreflight(github: PreflightGithub, repo: Repo): Promise<PreflightCheck[]> {
  const base = `https://github.com/${repo.owner}/${repo.name}/settings`;
  const rulesLink = `${base}/rules`;
  const classicLink = `${base}/branches`;
  const unreadable = (id: PreflightCheckId, link: string): PreflightCheck => ({ id, status: 'unknown', message: "We couldn't read this repository's settings from GitHub. Open the settings page to confirm.", link });

  const r = await github.get(repo, '');
  const repoBody = r.status === 200 ? obj(r.body) : null;
  if (repoBody === null) {
    return [unreadable('squash_merge', base), unreadable('discussions', base), unreadable('branch_rulesets', rulesLink), unreadable('classic_protection', classicLink)];
  }

  const squash: PreflightCheck =
    repoBody.allow_squash_merge === true
      ? { id: 'squash_merge', status: 'ok', message: 'Squash merging is allowed.', link: base }
      : repoBody.allow_squash_merge === false
        ? { id: 'squash_merge', status: 'fix', message: 'Squash merging is turned off. The engine merges its pull requests with a squash merge, so turn on "Allow squash merging" in the repository settings.', link: base }
        : { id: 'squash_merge', status: 'unknown', message: 'GitHub didn\'t tell us whether squash merging is allowed. Open the settings page and check that "Allow squash merging" is on.', link: base };

  const discussions: PreflightCheck =
    repoBody.has_discussions === true
      ? { id: 'discussions', status: 'ok', message: 'Discussions are turned on.', link: base }
      : repoBody.has_discussions === false
        ? { id: 'discussions', status: 'fix', message: 'Discussions are turned off. The engine plans its work in Discussions, so turn on "Discussions" in the repository settings.', link: base }
        : { id: 'discussions', status: 'unknown', message: 'GitHub didn\'t tell us whether Discussions are on. Open the settings page and check that "Discussions" is ticked.', link: base };

  const branch = typeof repoBody.default_branch === 'string' && repoBody.default_branch !== '' ? repoBody.default_branch : null;
  if (branch === null) return [squash, discussions, unreadable('branch_rulesets', rulesLink), unreadable('classic_protection', classicLink)];

  return [squash, discussions, await rulesetsCheck(github, repo, branch, rulesLink), await classicCheck(github, repo, branch, classicLink)];
}

async function rulesetsCheck(github: PreflightGithub, repo: Repo, branch: string, link: string): Promise<PreflightCheck> {
  const res = await github.get(repo, `/rules/branches/${branchPath(branch)}`);
  if (res.status !== 200 || !Array.isArray(res.body)) {
    return { id: 'branch_rulesets', status: 'unknown', message: `We couldn't read the rules on ${branch}. Open the rules page to confirm that none requires approving reviews or named status checks.`, link };
  }
  const needs = new Set<string>();
  let unreadableRule = false;
  for (const rule of res.body.map(obj)) {
    if (rule === null) continue;
    const params = obj(rule.parameters);
    if (rule.type === 'pull_request') {
      const n = params?.required_approving_review_count;
      if (typeof n !== 'number') unreadableRule = true;
      else if (n > 0) needs.add('approving reviews');
    }
    if (rule.type === 'required_status_checks') {
      const list = params?.required_status_checks;
      if (!Array.isArray(list)) unreadableRule = true;
      else if (list.length > 0) needs.add('named status checks');
    }
  }
  if (needs.size === 0 && unreadableRule) {
    return { id: 'branch_rulesets', status: 'unknown', message: `A rule on ${branch} is there but we couldn't read its settings. Open the rules page to confirm that none requires approving reviews or named status checks.`, link };
  }
  if (needs.size > 0) return { id: 'branch_rulesets', status: 'fix', message: `A rule on ${branch} requires ${[...needs].join(' and ')}. ${BLOCKS}`, link };
  return { id: 'branch_rulesets', status: 'ok', message: `No rule on ${branch} requires approving reviews or named status checks.`, link };
}

async function classicCheck(github: PreflightGithub, repo: Repo, branch: string, link: string): Promise<PreflightCheck> {
  const res = await github.get(repo, `/branches/${branchPath(branch)}/protection`);
  if (res.status === 404) return { id: 'classic_protection', status: 'ok', message: `${branch} has no classic branch protection rule.`, link };
  const b = res.status === 200 ? obj(res.body) : null;
  if (b === null) {
    return { id: 'classic_protection', status: 'unknown', message: `We couldn't check classic branch protection on ${branch}: GitHub only shows it to a repository admin. Open the branches page to confirm that it doesn't require approving reviews or named status checks.`, link };
  }
  const reviews = obj(b.required_pull_request_reviews);
  const checks = obj(b.required_status_checks);
  const needs: string[] = [];
  let unreadableRule = false;
  if (b.required_pull_request_reviews !== undefined && b.required_pull_request_reviews !== null) {
    const n = reviews?.required_approving_review_count;
    if (typeof n !== 'number') unreadableRule = true;
    else if (n > 0) needs.push('approving reviews');
  }
  if (b.required_status_checks !== undefined && b.required_status_checks !== null) {
    const lists = checks === null ? [] : [checks.contexts, checks.checks];
    if (checks === null || lists.some((l) => l !== undefined && !Array.isArray(l)) || !lists.some(Array.isArray)) unreadableRule = true;
    else if (lists.some((l) => Array.isArray(l) && l.length > 0)) needs.push('named status checks');
  }
  if (needs.length === 0 && unreadableRule) {
    return { id: 'classic_protection', status: 'unknown', message: `The branch protection rule on ${branch} is there but we couldn't read its settings. Open the branches page to confirm that it doesn't require approving reviews or named status checks.`, link };
  }
  if (needs.length > 0) return { id: 'classic_protection', status: 'fix', message: `The branch protection rule on ${branch} requires ${needs.join(' and ')}. ${BLOCKS}`, link };
  return { id: 'classic_protection', status: 'ok', message: `The branch protection rule on ${branch} doesn't require approving reviews or named status checks.`, link };
}

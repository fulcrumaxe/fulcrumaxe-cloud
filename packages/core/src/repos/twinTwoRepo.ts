import type { PoolClient } from 'pg';
import { NotFoundError } from '../tenancy/errors.js';
import { withTenant } from '../tenancy/withTenant.js';
import { assertRepoIdShape } from './read.js';
import { TwinStateError, type RepoTwinCtx } from './twins.js';

/**
 * D#845 TR-1: two-repo mode for a private twin. The mode only becomes `two_repo` when this check passes AND the person has signed the Q5 statement. Everything here fails closed: an answer that is missing, malformed, or that GitHub
 * will not give is a refusal, never a pass. The whole feature sits behind `TWO_REPO_ENABLED` (off).
 *
 * The check reads GitHub through an injected port (`TwoRepoGithub.get`, the App's installation token, set by the app), so this package makes no HTTP call and the unit tests feed it the documented response shapes.
 * What it reads, and what each answer has to be:
 *   - the public repo is readable by our App (else `app_not_on_public_repo`), both repos sit on one installation, the public one is public and the twin private;
 *   - the twin's Actions are off (`GET /actions/permissions`: `enabled: false`);
 *   - the public repo's workflow token is read-only and cannot approve pull requests (`GET /actions/permissions/workflow`); a 403 or 404 there or on the runners list is `actions_settings_unreadable` (Ruling 151a);
 *   - the public repo has no repository-level self-hosted runners (`GET /actions/runners`);
 *   - at least ONE source on the default branch, re-read now by name, makes a pull request with an approval, a fresh approval after a push, stale approvals dismissed on push, no force push and no deletion, and our App cannot
 *     bypass it: an `active` ruleset whose `current_user_can_bypass` is exactly `never` (a ruleset that does not say is not a source: Ruling 151a), or classic branch protection whose bypass allowances do not name our App.
 */
export const TWO_REPO_ENABLED = false;

export const TWO_REPO_CODES = [
  'app_not_on_public_repo',
  'not_same_installation',
  'public_repo_not_public',
  'twin_repo_not_private',
  'twin_actions_enabled',
  'actions_settings_unreadable',
  'workflow_token_not_read_only',
  'actions_can_approve_prs',
  'self_hosted_runners',
  'no_protected_default_branch',
  'default_branch_unreadable',
  'github_unavailable',
] as const;
export type TwoRepoCode = (typeof TWO_REPO_CODES)[number];
export type TwoRepoResult = { ok: true } | { ok: false; code: TwoRepoCode };

/** `path` is relative to the repository (`''` is the repository itself, `/actions/runners` its runners). It never throws for an HTTP status; a network failure may throw, and that is `github_unavailable`. */
export interface TwoRepoGithub {
  get(repo: { owner: string; name: string }, path: string): Promise<{ status: number; body: unknown }>;
}
export interface TwoRepoFacts {
  /** `ghRepoId` is the GitHub id we stored for the repo; what GitHub returns for it now must be the same, or the name we hold points at another repository. */
  publicRepo: { owner: string; name: string; installationId: string | null; ghRepoId: number | null };
  twinRepo: { owner: string; name: string; installationId: string | null; ghRepoId: number | null };
}
export interface TwoRepoDeps {
  github: TwoRepoGithub;
  /** Our App's slug, for the classic-protection bypass list. */
  appSlug: string;
  now?: () => number;
}

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const unreadable = (s: number): boolean => s === 403 || s === 404;

/**
 * Does a ruleset's ref condition cover this branch for certain? Include: the default branch by `~DEFAULT_BRANCH`, `~ALL` or its exact ref. Exclude: EVERY entry must be a literal `refs/heads/<name>` with no pattern
 * character, for a branch that is not this one. `~DEFAULT_BRANCH`, `~ALL`, any pattern and any entry that is not a string leaves it uncertain, so the ruleset is not a source (fail closed).
 */
function coversBranch(conditions: unknown, branch: string): boolean {
  const ref = obj(obj(conditions)?.ref_name);
  if (ref === null || !Array.isArray(ref.include) || !Array.isArray(ref.exclude ?? [])) return false;
  const include = ref.include as unknown[];
  const exclude = (ref.exclude ?? []) as unknown[];
  const excludesOnlyOthers = exclude.every((e) => typeof e === 'string' && e.startsWith('refs/heads/') && e.length > 'refs/heads/'.length && !/[*?[\]{}!]/.test(e) && e !== `refs/heads/${branch}`);
  return excludesOnlyOthers && include.some((i) => i === '~DEFAULT_BRANCH' || i === '~ALL' || i === `refs/heads/${branch}`);
}

/** M-3, ruleset source (GitHub REST "Get a repository ruleset"). */
export function rulesetIsSource(rs: unknown, branch: string): boolean {
  const r = obj(rs);
  if (r === null || r.enforcement !== 'active' || r.target !== 'branch' || r.current_user_can_bypass !== 'never' || !coversBranch(r.conditions, branch)) return false;
  const rules = Array.isArray(r.rules) ? r.rules.map(obj).filter((x): x is Record<string, unknown> => x !== null) : [];
  const pr = obj(rules.find((x) => x.type === 'pull_request')?.parameters);
  return (
    pr !== null && typeof pr.required_approving_review_count === 'number' && pr.required_approving_review_count >= 1 &&
    pr.require_last_push_approval === true && pr.dismiss_stale_reviews_on_push === true &&
    rules.some((x) => x.type === 'non_fast_forward') && rules.some((x) => x.type === 'deletion')
  );
}

/** M-3, classic source (GitHub REST "Get branch protection"). Our App must not be on the pull request bypass list; with no slug to look for, any app on the list refuses. */
export function protectionIsSource(p: unknown, appSlug: string): boolean {
  const b = obj(p);
  const rv = obj(b?.required_pull_request_reviews);
  if (b === null || rv === null) return false;
  const apps = obj(rv.bypass_pull_request_allowances)?.apps;
  const names = Array.isArray(apps) ? apps.map((a) => obj(a)?.slug) : [];
  if (apps !== undefined && !Array.isArray(apps)) return false;
  if (names.length > 0 && (appSlug === '' || names.some((n) => typeof n !== 'string' || n.toLowerCase() === appSlug.toLowerCase()))) return false;
  return (
    typeof rv.required_approving_review_count === 'number' && rv.required_approving_review_count >= 1 && rv.require_last_push_approval === true && rv.dismiss_stale_reviews === true &&
    obj(b.allow_force_pushes)?.enabled === false && obj(b.allow_deletions)?.enabled === false
  );
}

export async function evaluateTwoRepo(facts: TwoRepoFacts, deps: TwoRepoDeps): Promise<{ result: TwoRepoResult; defaultBranch: string | null }> {
  const { github: gh } = deps;
  let branch: string | null = null;
  const refuse = (code: TwoRepoCode): { result: TwoRepoResult; defaultBranch: string | null } => ({ result: { ok: false, code }, defaultBranch: branch });
  try {
    const pubRepo = await gh.get(facts.publicRepo, '');
    if (unreadable(pubRepo.status) || facts.publicRepo.installationId === null) return refuse('app_not_on_public_repo');
    const pub = obj(pubRepo.body);
    if (pubRepo.status !== 200 || pub === null) return refuse('github_unavailable');
    if (facts.publicRepo.ghRepoId === null || pub.id !== facts.publicRepo.ghRepoId) return refuse('app_not_on_public_repo');
    // Re-read on every check (M-3): the stored name is never trusted.
    branch = typeof pub.default_branch === 'string' && pub.default_branch !== '' ? pub.default_branch : null;
    if (facts.twinRepo.installationId === null || facts.twinRepo.installationId !== facts.publicRepo.installationId) return refuse('not_same_installation');
    if (pub.private !== false) return refuse('public_repo_not_public');
    const twinRepo = await gh.get(facts.twinRepo, '');
    if (twinRepo.status !== 200 || obj(twinRepo.body) === null) return refuse(unreadable(twinRepo.status) ? 'not_same_installation' : 'github_unavailable');
    if (facts.twinRepo.ghRepoId === null || obj(twinRepo.body)!.id !== facts.twinRepo.ghRepoId) return refuse('not_same_installation');
    if (obj(twinRepo.body)!.private !== true) return refuse('twin_repo_not_private');
    if (branch === null) return refuse('default_branch_unreadable');

    const actions = await gh.get(facts.twinRepo, '/actions/permissions');
    if (unreadable(actions.status)) return refuse('actions_settings_unreadable');
    if (actions.status !== 200 || typeof obj(actions.body)?.enabled !== 'boolean') return refuse('github_unavailable');
    if (obj(actions.body)!.enabled !== false) return refuse('twin_actions_enabled');

    const wf = await gh.get(facts.publicRepo, '/actions/permissions/workflow');
    if (unreadable(wf.status)) return refuse('actions_settings_unreadable');
    const w = obj(wf.body);
    if (wf.status !== 200 || w === null) return refuse('github_unavailable');
    if (w.default_workflow_permissions !== 'read') return refuse('workflow_token_not_read_only');
    if (w.can_approve_pull_request_reviews !== false) return refuse('actions_can_approve_prs');

    const runners = await gh.get(facts.publicRepo, '/actions/runners');
    if (unreadable(runners.status)) return refuse('actions_settings_unreadable');
    const rn = obj(runners.body);
    if (runners.status !== 200 || rn === null || typeof rn.total_count !== 'number' || !Array.isArray(rn.runners)) return refuse('github_unavailable');
    if (rn.total_count !== 0 || rn.runners.length !== 0) return refuse('self_hosted_runners');

    // One qualifying source is enough (rules aggregate on GitHub). A ruleset or protection that cannot be read is just not a source.
    const list = await gh.get(facts.publicRepo, '/rulesets?includes_parents=true&per_page=100');
    const summaries = list.status === 200 && Array.isArray(list.body) ? list.body.map(obj).filter((x) => x !== null && x.enforcement === 'active' && typeof x.id === 'number').slice(0, 30) : [];
    for (const s of summaries) {
      const one = await gh.get(facts.publicRepo, `/rulesets/${String(s!.id)}`);
      if (one.status === 200 && rulesetIsSource(one.body, branch)) return { result: { ok: true }, defaultBranch: branch };
    }
    const classic = await gh.get(facts.publicRepo, `/branches/${encodeURIComponent(branch)}/protection`);
    if (classic.status === 200 && protectionIsSource(classic.body, deps.appSlug)) return { result: { ok: true }, defaultBranch: branch };
    return refuse('no_protected_default_branch');
  } catch {
    // fx-swallow-ok: a failed GitHub call is "could not know"; the answer is the one fixed code and nothing from the error
    return refuse('github_unavailable');
  }
}

/** The person's Q5 statement (Ruling 151): all three are true, and the version names the words they were shown. Kept whole on the audit row. */
export interface TwoRepoStatement {
  version: 'q5-1';
  no_actions_secrets_reachable: true;
  secrets_in_default_branch_environments: true;
  no_self_hosted_runners: true;
}

/** The check was run (or read from the cache) and did not pass. */
export class TwoRepoRefusedError extends Error {
  constructor(readonly code: TwoRepoCode | 'check_missing' | 'check_stale' | 'q5_required') {
    super(`twin: two-repo mode refused: ${code}`);
    this.name = 'TwoRepoRefusedError';
  }
}

const CACHE_MS = 60 * 60 * 1000;

/**
 * Who a check runs for. `userId` is a person (an owner or admin, the mode route) or null: the account alone, the hourly backstop and a runner's code-token ask (D#845 TR-3 / FU-560), which have no person. The definers accept a session with no
 * person, and refuse one that carries a runner id, so this is never run inside a runner session's own transaction.
 */
export interface TwoRepoCheckCtx {
  pool: RepoTwinCtx['pool'];
  principal: { accountId: string; userId: string | null };
}
const tenant = <T>(ctx: TwoRepoCheckCtx, fn: (client: PoolClient) => Promise<T>): Promise<T> =>
  ctx.principal.userId === null ? withTenant(ctx.pool, ctx.principal.accountId, fn) : withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, fn);

async function loadFacts(ctx: TwoRepoCheckCtx, twinId: string): Promise<TwoRepoFacts> {
  const { accountId } = ctx.principal;
  return tenant(ctx, async (client) => {
    const { rows } = await client.query<{ po: string | null; pn: string | null; pi: string | null; pg: string | null; vo: string | null; vn: string | null; vi: string | null; vg: string | null; state: string }>(
      `SELECT pub.gh_owner AS po, pub.gh_name AS pn, pub.installation_id::text AS pi, pub.gh_repo_id::text AS pg, prv.gh_owner AS vo, prv.gh_name AS vn, prv.installation_id::text AS vi, prv.gh_repo_id::text AS vg, t.state
         FROM repo_twins t JOIN repos pub ON pub.account_id = t.account_id AND pub.id = t.public_repo_id LEFT JOIN repos prv ON prv.account_id = t.account_id AND prv.id = t.private_repo_id
        WHERE t.account_id = $1 AND t.id = $2`,
      [accountId, twinId],
    );
    const r = rows[0];
    if (!r) throw new NotFoundError(`twins ${twinId} not found`);
    if (r.state === 'removed' || r.po === null || r.pn === null || r.vo === null || r.vn === null) throw new TwinStateError(r.state as never, 'approve');
    const id = (v: string | null): number | null => (v !== null && /^[0-9]{1,15}$/.test(v) ? Number(v) : null);
    return { publicRepo: { owner: r.po, name: r.pn, installationId: r.pi, ghRepoId: id(r.pg) }, twinRepo: { owner: r.vo, name: r.vn, installationId: r.vi, ghRepoId: id(r.vg) } };
  });
}

/** Runs the check now (a fresh read of everything, the default branch included), stores the answer (one hour, or until a webhook marks it due) and returns it. */
export async function runTwoRepoCheck(ctx: TwoRepoCheckCtx, twinId: string, deps: TwoRepoDeps): Promise<TwoRepoResult> {
  assertRepoIdShape(twinId);
  const out = await evaluateTwoRepo(await loadFacts(ctx, twinId), deps);
  await tenant(ctx, (client) => client.query('SELECT o_result FROM twin_two_repo_check_record($1::uuid, $2::jsonb, $3)', [twinId, JSON.stringify(out.result), out.defaultBranch]));
  return out.result;
}

/**
 * The stored answer when it is under an hour old and not marked due; otherwise a fresh check. Nothing but this and `setTwinMode` should be trusted to say the pair is still safe: EVERY code-token mint (D#845 TR-3, FU-560) asks here.
 * A stored answer that is missing, unreadable or not a known shape is not an answer, and runs the check.
 */
export async function getTwoRepoCheck(ctx: TwoRepoCheckCtx, twinId: string, deps: TwoRepoDeps): Promise<TwoRepoResult> {
  const { accountId } = ctx.principal;
  const cached = await tenant(ctx, async (client) =>
    (await client.query<{ result: unknown; fresh: boolean }>('SELECT result, (NOT due AND checked_at > now() - $3::interval) AS fresh FROM twin_two_repo_checks WHERE account_id = $1 AND twin_id = $2', [accountId, twinId, `${CACHE_MS} milliseconds`])).rows[0],
  );
  const r = obj(cached?.result);
  if (cached?.fresh && r !== null && typeof r.ok === 'boolean' && (r.ok || (typeof r.code === 'string' && (TWO_REPO_CODES as readonly string[]).includes(r.code)))) return r as TwoRepoResult;
  return runTwoRepoCheck(ctx, twinId, deps);
}

/**
 * Owner or admin. To `two_repo`: re-runs the check now, then asks the database to change the mode, which re-reads the stored check and the Q5 statement itself. A refusal throws `TwoRepoRefusedError` with a closed code.
 * To `publish`: no check, one audit row. Answers the mode now.
 */
export async function setTwinMode(ctx: RepoTwinCtx, twinId: string, mode: 'publish' | 'two_repo', q5: TwoRepoStatement | undefined, deps: TwoRepoDeps): Promise<{ mode: 'publish' | 'two_repo'; changed: boolean; publicDefaultBranch: string | null }> {
  assertRepoIdShape(twinId);
  const { accountId, userId } = ctx.principal;
  if (mode === 'two_repo') {
    if (q5 === undefined) throw new TwoRepoRefusedError('q5_required');
    const res = await runTwoRepoCheck(ctx, twinId, deps);
    if (!res.ok) throw new TwoRepoRefusedError(res.code);
  }
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<{ o_result: string; o_code: string | null }>('SELECT o_result, o_code FROM twin_mode_set($1::uuid, $2, $3::jsonb)', [twinId, mode, q5 === undefined ? null : JSON.stringify(q5)]);
    const o = rows[0];
    if (!o || o.o_result === 'not_found') throw new NotFoundError(`twins ${twinId} not found`);
    if (o.o_result === 'bad_state') throw new TwinStateError(null, 'approve');
    if (o.o_result === 'q5_required' || o.o_result === 'check_missing' || o.o_result === 'check_stale') throw new TwoRepoRefusedError(o.o_result);
    if (o.o_result === 'check_failed') throw new TwoRepoRefusedError((o.o_code ?? 'github_unavailable') as TwoRepoCode);
    const now = await client.query<{ public_default_branch: string | null }>('SELECT public_default_branch FROM repo_twins WHERE account_id = $1 AND id = $2', [accountId, twinId]);
    return { mode, changed: o.o_result === 'ok', publicDefaultBranch: now.rows[0]?.public_default_branch ?? null };
  });
}

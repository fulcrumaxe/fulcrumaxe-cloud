import type { PoolClient } from 'pg';

/**
 * A project's GitHub identity (migration 1121): `app` (the default; no row) or `personal`. The write is one SECURITY DEFINER function that checks, inside the database,
 * that the session is a verified owner or admin of an active account. The token never reaches the cloud: this stores the choice and nothing else.
 */
export type GithubIdentity = 'app' | 'personal';

/** The repo is not one of the session account's. The route answers 404. */
export class GithubIdentityRepoNotFound extends Error {
  constructor() {
    super('repoGithubIdentity: no such repo');
    this.name = 'GithubIdentityRepoNotFound';
  }
}

/** The session is not an owner or admin of an active account (42501 from the definer). The route answers 403. */
export class GithubIdentityForbidden extends Error {
  constructor() {
    super('repoGithubIdentity: only an owner or admin can change the GitHub identity');
    this.name = 'GithubIdentityForbidden';
  }
}

/** The repo's identity, `app` when nothing was ever set. Names the account as well as the repo, on top of row security. */
export async function readRepoGithubIdentity(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string): Promise<GithubIdentity> {
  const { rows } = await client.query<{ identity: GithubIdentity }>('SELECT identity FROM repo_github_identity WHERE account_id = $1::uuid AND repo_id = $2::uuid', [accountId, repoId]);
  return rows[0]?.identity ?? 'app';
}

/** What the runner that serves a repo says about the GitHub account signed in on its machine (migration 1134). `userId` is the numeric id as text, compared as text, never shown. */
export interface ServingGithub {
  state: 'ok' | 'invalid' | null;
  userId: string | null;
  login: string | null;
  scopes: string[] | null;
}
export interface RepoIdentityView {
  github_identity: GithubIdentity;
  machine: string | null;
  /** The placed machine's runner id; null when the project is not placed or the runner was removed. Never shown. */
  runnerId: string | null;
  github: ServingGithub;
  /** True from a switch back to the app until the restart of the engine session it asks for has been issued (migration 1137). */
  restartPending: boolean;
}

/**
 * What the setting shows for a repo of the account: the identity, the name of the machine that serves the repo and what that runner reported about the GitHub account signed in there. The serving machine is
 * the project's PLACEMENT (the one the repo token is issued to), never the newest engine session, and a removed runner counts as none (machine and report null, `runnerId` null). null when the repo is not the account's.
 * Account predicates are explicit on every table.
 */
export async function readRepoIdentityView(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string): Promise<RepoIdentityView | null> {
  const { rows } = await client.query<{ identity: GithubIdentity | null; restart: boolean; rid: string | null; machine: string | null; state: 'ok' | 'invalid' | null; uid: string | null; login: string | null; scopes: string[] | null }>(
    `SELECT i.identity, (i.restart_pending_at IS NOT NULL) AS restart, rn.id AS rid, NULLIF(rs.name, '') AS machine, f.github_state AS state, f.github_user_id::text AS uid, f.github_login AS login, f.github_scopes AS scopes
       FROM repos r
       LEFT JOIN repo_github_identity i ON i.account_id = r.account_id AND i.repo_id = r.id
       LEFT JOIN project_placements p ON p.account_id = r.account_id AND p.repo_id = r.id
       LEFT JOIN runners rn ON rn.id = p.runner_id AND rn.account_id = r.account_id AND rn.revoked_at IS NULL
       LEFT JOIN runner_settings rs ON rs.runner_id = rn.id AND rs.account_id = r.account_id
       LEFT JOIN runner_facts f ON f.runner_id = rn.id AND f.account_id = r.account_id
      WHERE r.account_id = $1::uuid AND r.id = $2::uuid`,
    [accountId, repoId],
  );
  const r = rows[0];
  return r ? { github_identity: r.identity ?? 'app', machine: r.machine, runnerId: r.rid, github: { state: r.state, userId: r.uid, login: r.login, scopes: r.scopes }, restartPending: r.restart === true } : null;
}

/** Holds the repo's placement row `FOR SHARE` to the end of the caller's transaction. A move of the project takes the same row `FOR UPDATE`, so a move and a switch to `personal` never interleave. No row, nothing held. */
export async function lockPlacementShared(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string): Promise<void> {
  await client.query('SELECT 1 FROM project_placements WHERE account_id = $1::uuid AND repo_id = $2::uuid FOR SHARE', [accountId, repoId]);
}

/**
 * Whether the repo may act as a person on GitHub right now: true for `app` (and for a repo with no row); for `personal`, true only when the PLACED, live machine is the one the person consented for and the GitHub
 * account it reports is the one that consented (numeric ids). Read at every token issue and start, so a move, a sign-out or a sign-in as someone else ends it at once. Fails closed on any missing piece.
 */
export async function personalBindingHolds(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string): Promise<boolean> {
  const { rows } = await client.query<{ identity: GithubIdentity; holds: boolean }>(
    `SELECT i.identity,
            (i.consent_runner_id IS NOT NULL AND i.consent_github_user_id IS NOT NULL AND p.runner_id = i.consent_runner_id AND rn.id IS NOT NULL
             AND f.github_state = 'ok' AND f.github_user_id = i.consent_github_user_id) AS holds
       FROM repo_github_identity i
       LEFT JOIN project_placements p ON p.account_id = i.account_id AND p.repo_id = i.repo_id
       LEFT JOIN runners rn ON rn.id = p.runner_id AND rn.account_id = i.account_id AND rn.revoked_at IS NULL
       LEFT JOIN runner_facts f ON f.runner_id = rn.id AND f.account_id = i.account_id
      WHERE i.account_id = $1::uuid AND i.repo_id = $2::uuid`,
    [accountId, repoId],
  );
  const r = rows[0];
  return r === undefined || r.identity !== 'personal' || r.holds === true;
}

/** The numeric GitHub id the person's own sign-in stored (users.github_user_id), as text; null when the person has none. Read through the account's membership, so it names the account too. */
export async function readMemberGithubUserId(client: Pick<PoolClient, 'query'>, accountId: string, userId: string): Promise<string | null> {
  const { rows } = await client.query<{ uid: string | null }>(
    'SELECT u.github_user_id::text AS uid FROM users u JOIN account_members m ON m.user_id = u.id AND m.account_id = $1::uuid WHERE u.id = $2::uuid',
    [accountId, userId],
  );
  return rows[0]?.uid ?? null;
}

/** Sets the identity on the caller's tenant transaction; `personal` records who consented (their GitHub id) and the machine they consented for, `app` clears both. `changed` is false for a repeat: the caller writes the audit row only when it is true. */
export async function setRepoGithubIdentity(
  client: Pick<PoolClient, 'query'>, repoId: string, identity: GithubIdentity, consent?: { githubUserId: string; runnerId: string },
): Promise<{ previous: GithubIdentity; changed: boolean }> {
  try {
    const { rows } = await client.query<{ previous: GithubIdentity; changed: boolean }>('SELECT previous, changed FROM repo_github_identity_set($1::uuid, $2::text, $3::bigint, $4::uuid)', [repoId, identity, consent?.githubUserId ?? null, consent?.runnerId ?? null]);
    return rows[0]!;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'P0002') throw new GithubIdentityRepoNotFound();
    if (code === '42501') throw new GithubIdentityForbidden();
    throw error;
  }
}

/** The ids among `repoIds` of the account whose identity is `personal` (every other repo is `app`), in one read that names the account on top of row security. */
export async function readPersonalRepoIds(client: Pick<PoolClient, 'query'>, accountId: string, repoIds: string[]): Promise<Set<string>> {
  const { rows } = await client.query<{ repo_id: string }>("SELECT repo_id FROM repo_github_identity WHERE account_id = $1::uuid AND repo_id = ANY($2::uuid[]) AND identity = 'personal'", [accountId, repoIds]);
  return new Set(rows.map((r) => r.repo_id));
}

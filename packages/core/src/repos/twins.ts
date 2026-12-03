import type { Pool, PoolClient } from 'pg';
import { assertActiveMembership } from '../tenancy/scopedAccess.js';
import { NotFoundError } from '../tenancy/errors.js';
import { withTenant } from '../tenancy/withTenant.js';
import { assertRepoIdShape } from './read.js';

/**
 * D#845 ON-27a: the private twin of a public repo. The row is `repo_twins` (migration 1097): app users read it under RLS and every write is one of two
 * SECURITY DEFINER functions (`twin_record` at the create's callback, `twin_change` for pause, resume and remove), each owner/admin only and each audited.
 * We never delete a GitHub repo: "remove" ends the row's life here and leaves the private repo on GitHub for the person to delete there.
 */

/** The kill switch (a server constant). On since ON-27d4c; set to false, every twin route answers 503 `not_configured` and no card shows. */
export const TWIN_ENABLED = true;

export type TwinState = 'creating' | 'not_connected' | 'seeding' | 'ready' | 'paused' | 'conflict' | 'refused' | 'failed' | 'removed';
export type TwinAction = 'pause' | 'resume' | 'remove';
/** What a refused twin action names: the three changes, and Check again. */
export type TwinStateAction = TwinAction | 'check' | 'merge' | 'approve';

export interface RepoTwin {
  id: string;
  publicRepoId: string;
  privateRepoId: string | null;
  /** The private repo's name (the owner is the public repo's), for the links the card shows. */
  privateName: string;
  state: TwinState;
  overlayGlobs: string[];
  publishedPrivateSha: string | null;
  syncedPublicSha: string | null;
  publishPr: number | null;
  syncPr: number | null;
  failureCode: string | null;
  /** Changes merged on the twin that the last parity check found waiting to publish; null before any check has run. */
  mergedCount: number | null;
  /** Changes on the public repo that the last parity check found waiting to come in; null before any check has run. */
  newChangesCount: number | null;
  /**
   * FU-413: while the twin is refused because a declared rule file is not the approved one, what the publish saw (git shas only, never content): the published base and the head it looked at, and per rule file its path and
   * object sha before (the approved one, else the base's; null when it was not there) and now. Null otherwise.
   */
  ruleChange: TwinRuleChange | null;
  /** A closed word the cloud keeps beside the state: `public_repo_private` when the public repo has turned private (the twin keeps working), else null. */
  note: 'public_repo_private' | null;
  createdAt: string;
  updatedAt: string;
}

export interface TwinRuleChange {
  base: string;
  head: string;
  files: Array<{ slot: 'identifier' | 'plan_data'; path: string; old: string | null; new: string }>;
}

export interface RepoTwinCtx {
  /** app_user pool: every read and write goes through withTenant/RLS. */
  pool: Pool;
  principal: { accountId: string; userId: string };
}

/** `twin_change` refused: the twin's state does not allow the action (`state` is what it is now). */
export class TwinStateError extends Error {
  constructor(readonly state: TwinState | null, readonly action: TwinStateAction) {
    super(`twin: cannot ${action} a twin that is ${state}`);
    this.name = 'TwinStateError';
  }
}

/** A live twin holds this repo (or the public repo it would be paired with), so it cannot be paired (D#598): one repo never has two publishers. */
export class TwinExistsError extends Error {
  constructor() {
    super('twin: the repo belongs to a live private twin');
    this.name = 'TwinExistsError';
  }
}

/** The twin's row with the counts of its last parity check (`twin_parity_checks`, 1112; app users read it under row security). No row, or a check that has not run, reads as null counts, never as zero. */
const COLUMNS = `t.id, t.public_repo_id, t.private_repo_id, t.private_name, t.state, t.overlay_globs, t.published_private_sha, t.synced_public_sha, t.publish_pr, t.sync_pr, t.failure_code, t.note,
  CASE WHEN t.state = 'refused' AND t.failure_code = 'scan_refused' AND t.failure_reason = 'rule_file_changed' THEN t.rule_change END AS rule_change,
  CASE WHEN c.last_result IS NULL THEN NULL ELSE c.publish_count END AS merged_count, CASE WHEN c.last_result IS NULL THEN NULL ELSE c.sync_count END AS new_changes_count,
  to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at, to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`;
const FROM = 'repo_twins t LEFT JOIN twin_parity_checks c ON c.account_id = t.account_id AND c.twin_id = t.id';

interface Row {
  id: string;
  public_repo_id: string;
  private_repo_id: string | null;
  private_name: string;
  state: TwinState;
  overlay_globs: string[];
  published_private_sha: string | null;
  synced_public_sha: string | null;
  publish_pr: number | null;
  sync_pr: number | null;
  failure_code: string | null;
  merged_count: number | null;
  new_changes_count: number | null;
  note: 'public_repo_private' | null;
  rule_change: unknown;
  created_at: string;
  updated_at: string;
}

const SHA40 = /^[0-9a-f]{40}$/;

/** The pending rule change as the card gets it, or null when it is missing or does not have the shape the definer writes (never a half-shown change). */
function readRuleChange(raw: unknown): TwinRuleChange | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.base !== 'string' || !SHA40.test(r.base) || typeof r.head !== 'string' || !SHA40.test(r.head)) return null;
  const files: TwinRuleChange['files'] = [];
  for (const slot of ['identifier', 'plan_data'] as const) {
    const f = r[slot] as Record<string, unknown> | undefined;
    if (f === undefined) continue;
    if (typeof f !== 'object' || f === null || typeof f.path !== 'string' || typeof f.new !== 'string' || !SHA40.test(f.new) || !(f.old === null || (typeof f.old === 'string' && SHA40.test(f.old)))) return null;
    files.push({ slot, path: f.path, old: f.old, new: f.new });
  }
  return files.length === 0 ? null : { base: r.base, head: r.head, files };
}

const toTwin = (r: Row): RepoTwin => ({
  id: r.id, publicRepoId: r.public_repo_id, privateRepoId: r.private_repo_id, privateName: r.private_name, state: r.state, overlayGlobs: r.overlay_globs,
  publishedPrivateSha: r.published_private_sha, syncedPublicSha: r.synced_public_sha, publishPr: r.publish_pr, syncPr: r.sync_pr, failureCode: r.failure_code, mergedCount: r.merged_count, newChangesCount: r.new_changes_count, note: r.note, ruleChange: readRuleChange(r.rule_change),
  createdAt: r.created_at, updatedAt: r.updated_at,
});

/** Any active member. The live twin that has this repo as either half, the public repo or the private twin (a removed one reads as none), or null. The repo must be the caller's own: another tenant's is a NotFoundError. */
export async function getRepoTwin(ctx: RepoTwinCtx, repoId: string): Promise<RepoTwin | null> {
  assertRepoIdShape(repoId);
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    await assertActiveMembership(client, accountId, userId);
    if ((await client.query('SELECT 1 FROM repos WHERE account_id = $1 AND id = $2', [accountId, repoId])).rows.length === 0) throw new NotFoundError(`repos ${repoId} not found`);
    const { rows } = await client.query<Row>(`SELECT ${COLUMNS} FROM ${FROM} WHERE t.account_id = $1 AND (t.public_repo_id = $2 OR t.private_repo_id = $2) AND t.state <> 'removed' ORDER BY (t.public_repo_id = $2) DESC, t.created_at, t.id`, [accountId, repoId]);
    return rows[0] ? toTwin(rows[0]) : null;
  });
}

/**
 * Throws TwinExistsError when a live twin holds `repoId`, or the repo `codeRepo` names (`owner/name`, in this account), as either of its repos. It first takes the one lock on those
 * repo rows (FOR UPDATE, in id order, the same lock `twin_record` takes), so a pairing and a twin made at the same moment cannot both pass. Runs in the caller's transaction, so the pairing write and this check commit together.
 */
export async function assertNoLiveTwin(client: PoolClient, accountId: string, repoId: string, codeRepo: string): Promise<void> {
  const locked = await client.query<{ id: string }>(
    `SELECT id FROM repos WHERE account_id = $1 AND (id = $2 OR lower(gh_owner || '/' || gh_name) = lower($3)) ORDER BY id FOR UPDATE`,
    [accountId, repoId, codeRepo],
  );
  const { rows } = await client.query(
    `SELECT 1 FROM repo_twins WHERE account_id = $1 AND state <> 'removed' AND (public_repo_id = ANY($2::uuid[]) OR private_repo_id = ANY($2::uuid[]))`,
    [accountId, locked.rows.map((r) => r.id)],
  );
  if (rows.length > 0) throw new TwinExistsError();
}

/**
 * Owner or admin. Pause, resume or remove (Stop publishing, or a cancel before the seed). The answer is the twin as it now is. A twin that is not the caller's is a
 * NotFoundError; a state that does not allow the action is a TwinStateError and changes nothing.
 */
export async function changeRepoTwin(ctx: RepoTwinCtx, twinId: string, action: TwinAction): Promise<RepoTwin> {
  assertRepoIdShape(twinId);
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<{ o_result: 'ok' | 'not_found' | 'bad_state'; o_state: TwinState | null }>('SELECT o_result, o_state FROM twin_change($1, $2)', [twinId, action]);
    const r = rows[0];
    if (!r || r.o_result === 'not_found') throw new NotFoundError(`twins ${twinId} not found`);
    if (r.o_result === 'bad_state') throw new TwinStateError(r.o_state, action);
    const after = await client.query<Row>(`SELECT ${COLUMNS} FROM ${FROM} WHERE t.account_id = $1 AND t.id = $2`, [accountId, twinId]);
    return toTwin(after.rows[0]!);
  });
}

/**
 * Owner or admin. "Check again": marks the twin's parity check due through `twin_parity_mark_due` (1112), the same definer a push to either repository calls, naming the public repository as the pushed side. The twin sweep
 * lists what is marked and compares the two repositories on its next tick (the mark's own delay is 60 seconds). Only a ready or conflicting twin has a comparison to run: any other state is a TwinStateError and nothing changes.
 * A twin that is not the caller's is a NotFoundError. The answer is the twin as it now reads.
 */
export async function checkRepoTwinAgain(ctx: RepoTwinCtx, twinId: string): Promise<RepoTwin> {
  assertRepoIdShape(twinId);
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const own = await client.query<{ public_repo_id: string; state: TwinState }>('SELECT public_repo_id, state FROM repo_twins WHERE account_id = $1 AND id = $2', [accountId, twinId]);
    const twin = own.rows[0];
    if (!twin) throw new NotFoundError(`twins ${twinId} not found`);
    const { rows } = await client.query<{ o_result: string }>('SELECT o_result FROM twin_parity_mark_due($1::uuid, $2::uuid, NULL)', [twinId, twin.public_repo_id]);
    const result = rows[0]?.o_result;
    if (result === 'not_found') throw new NotFoundError(`twins ${twinId} not found`);
    if (result !== 'ok') throw new TwinStateError(twin.state, 'check');
    const after = await client.query<Row>(`SELECT ${COLUMNS} FROM ${FROM} WHERE t.account_id = $1 AND t.id = $2`, [accountId, twinId]);
    return toTwin(after.rows[0]!);
  });
}

export interface TwinCreateFacts {
  /** `owner/name` of the public repo from the last sync, or null before one. */
  fullName: string | null;
  hasTwin: boolean;
  hasPairing: boolean;
}

/** Owner or admin. What the create needs to know about one of the caller's own repos before GitHub is asked anything. Another tenant's repo is a NotFoundError. */
export async function getTwinCreateFacts(ctx: RepoTwinCtx, publicRepoId: string): Promise<TwinCreateFacts> {
  assertRepoIdShape(publicRepoId);
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    await assertActiveMembership(client, accountId, userId);
    const { rows } = await client.query<{ gh_owner: string | null; gh_name: string | null; has_twin: boolean; has_pairing: boolean }>(
      `SELECT r.gh_owner, r.gh_name,
              EXISTS (SELECT 1 FROM repo_twins t WHERE t.account_id = r.account_id AND t.state <> 'removed' AND (t.public_repo_id = r.id OR t.private_repo_id = r.id)) AS has_twin,
              EXISTS (SELECT 1 FROM repo_pairing p WHERE p.account_id = r.account_id AND p.repo_id = r.id) AS has_pairing
         FROM repos r WHERE r.account_id = $1 AND r.id = $2`,
      [accountId, publicRepoId],
    );
    const r = rows[0];
    if (!r) throw new NotFoundError(`repos ${publicRepoId} not found`);
    return { fullName: r.gh_owner && r.gh_name ? `${r.gh_owner}/${r.gh_name}` : null, hasTwin: r.has_twin, hasPairing: r.has_pairing };
  });
}

/** FU-413: the shas a person approved did not match the pending change (a newer one arrived, or the rule file's path moved). Nothing was written; the card reads the twin again. */
export class TwinRuleChangedError extends Error {
  constructor() {
    super('twin: the rule change is not the one that was approved');
    this.name = 'TwinRuleChangedError';
  }
}

/**
 * FU-413. Owner or admin. Approves the rule change a refused twin is waiting on, by the git object shas the person was shown (per rule file; a pending file needs its sha and a file that is not pending takes none).
 * It pins them and puts the twin back to ready (`twin_rules_approve`, migration 1153: one audit row, ids and shas only). A twin that is not the caller's is a NotFoundError; one that is not waiting on a rule change is a
 * TwinStateError; shas that are not the pending ones are a TwinRuleChangedError. The answer is the twin as it now reads.
 */
export async function approveTwinRules(ctx: RepoTwinCtx, twinId: string, shas: { identifier?: string; planData?: string }): Promise<RepoTwin> {
  assertRepoIdShape(twinId);
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const { rows } = await client.query<{ o_result: 'ok' | 'not_found' | 'bad_state' | 'changed' }>('SELECT o_result FROM twin_rules_approve($1::uuid, $2, $3)', [twinId, shas.identifier ?? null, shas.planData ?? null]);
    const result = rows[0]?.o_result;
    if (!result || result === 'not_found') throw new NotFoundError(`twins ${twinId} not found`);
    if (result === 'bad_state') {
      const now = await client.query<{ state: TwinState }>('SELECT state FROM repo_twins WHERE account_id = $1 AND id = $2', [accountId, twinId]);
      throw new TwinStateError(now.rows[0]?.state ?? null, 'approve');
    }
    if (result === 'changed') throw new TwinRuleChangedError();
    const after = await client.query<Row>(`SELECT ${COLUMNS} FROM ${FROM} WHERE t.account_id = $1 AND t.id = $2`, [accountId, twinId]);
    return toTwin(after.rows[0]!);
  });
}

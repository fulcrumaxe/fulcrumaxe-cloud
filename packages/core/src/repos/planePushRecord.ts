import { lostCheckSql } from '../work-items/checkFailure.js';
import { TERMINAL_WORK_ITEM_STAGES } from '../work-items/stages.js';
import { SCOPE_REFUSAL_EVENT } from '../work-items/scopeRefusal.js';
import { HELD_UPDATE_CODES } from '../work-items/baseSync.js';
import { REFUSED_UPDATE_SQL } from './refusedUpdate.js';
import { KEY_REFUSAL_KIND } from './publicChangeCopy.js';
import { publishKeyShape } from '@fulcrumaxe/runner-protocol/redact';
import { markParityDueForRefusedPush } from './planeParityChecks.js';
import type { PoolClient } from 'pg';
import { pairingDigest } from '@fulcrumaxe/runner-protocol/pairingDigest';

/**
 * D#598 P1f-1: the platform's record of what it pushed to a paired PUBLIC repo for a work item (migration 0831, `plane_pushes`).
 * Every function takes a `PoolClient` already inside a tenant transaction (`withTenant`), so the caller decides what commits with it.
 * Nothing here calls GitHub: `derivePlanePush` is handed a port that reads a branch head.
 *
 * The row is a STAMP of what the platform last saw, never the truth. GitHub's branch head wins on every read: `derivePlanePush`
 * returns GitHub's value and says whether the stamp is stale, and it never writes GitHub's value over the stamp. The pairing is read
 * ONCE, at build start (`stampPlanePush`): later pushes compare their own reading with the stored digest, so a pairing that moved
 * after the build began is noticed (`pairing_changed`) instead of silently followed.
 */

type Queryable = Pick<PoolClient, 'query'>;

/** The P1f states and the P1g states, together (the database enforces the same list). */
export const PLANE_PUSH_STATES = [
  'building',
  'scanning',
  'pushed',
  'pr_opened',
  'refused',
  'pushed_pr_not_opened',
  'no_public_change',
  'updating',
  'updated',
  'waiting_person_pushed',
  'managed_by_person',
  'pr_closed',
  'pr_merged',
  'scope_refused',
] as const;
export type PlanePushState = (typeof PLANE_PUSH_STATES)[number];

/** A state a P1f outcome may be recorded as. */
export type PlanePushOutcomeState = 'scanning' | 'pushed' | 'pr_opened' | 'refused' | 'pushed_pr_not_opened' | 'no_public_change';

/** The states a P1f outcome never overwrites: a pull request exists, or someone has taken the branch over. */
const SETTLED: readonly PlanePushState[] = ['pr_opened', 'updating', 'updated', 'waiting_person_pushed', 'managed_by_person', 'pr_closed', 'pr_merged', 'scope_refused'];
/** The states a new build may re-stamp (a fresh attempt at the same item). */
export const RESTAMPABLE: readonly PlanePushState[] = ['building', 'scanning', 'refused', 'no_public_change'];

/** A push has at most this many attempts per row (the schema checks the same number). */
export const PUBLISH_ATTEMPT_LIMIT = 3;

/** What the retry predicate needs: the push row's state, the runtime of its latest push attempt, and how many push attempts it has. */
export interface RetryFacts {
  state: PlanePushState;
  lastPushRuntime: 'runner' | 'sandbox' | 'hosted' | null;
  pushAttempts: number;
  managedByPerson: boolean;
  /** The refusal code the row carries, when it is refused. */
  code?: string | null;
  /** True when a run that pushed or updated this row's branch recorded a scope refusal (`run.scope_refused`): the branch holds refused content, so no public pull request is opened from it. */
  scopeRefused?: boolean;
  /** True while a push attempt of this row is running: the retry is not offered beside it. */
  publishing?: boolean;
  /** The code a fix round's update was held back under (`HELD_UPDATE_CODES`), while no update has been tried since; else null. */
  heldUpdate?: string | null;
  /** The private commit that hold was about: the one the card names, and the only one a press sends (with nothing but the platform's merges on top). */
  heldHead?: string | null;
  /** The private commit of an update of the open public pull request that a moved main refused and nothing has replaced (refusedUpdate.ts); else null. */
  refusedHead?: string | null;
  /** A send held for a person's note that no longer waits and that nothing has delivered: the commit it was about, and the build run it was for. Else null. */
  unsent?: { head: string; runId: string } | null;
}

/** On a build run: a send was held for a person's note, `{ why, head }`. */
export const SEND_HELD_EVENT = 'plane.send_held';

/** Rows of `plane.send_held` events (`e`, on the build run `r`) of the push row `p` that no publish attempt has come after. */
export const UNSENT_HELD_SQL = `run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
  WHERE r.account_id = p.account_id AND r.work_item_id = p.work_item_id AND e.kind = '${SEND_HELD_EVENT}'
    AND NOT EXISTS (SELECT 1 FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.created_at >= e.created_at)`;

/** Whether "Try the push again" applies to a send that was held for a person's note and never made. */
export function mayPushUnsent(f: RetryFacts): boolean {
  // A refused record only for the scan's refusals: a changed branch can pass those. Any other refused record is the ordinary retry's, or none at all.
  const where = ['building', 'scanning', 'pr_opened'].includes(f.state) || (f.state === 'refused' && isDeterministicScanRefusal(f.code));
  return f.unsent != null && where && f.publishing !== true && !f.managedByPerson && (f.state === 'pr_opened' || hasPushAttemptLeft(f.pushAttempts));
}

/** Whether "Try the push again" applies to an open public pull request whose update was refused because a main branch had moved on. */
export function mayPushRefusedUpdate(f: RetryFacts): boolean {
  return f.state === 'pr_opened' && f.refusedHead != null && f.heldUpdate == null && !f.managedByPerson;
}

/** On the executor run whose first publish was held for a person: `{ head }`, the private commit the press is for. */
export const PROOF_HELD_EVENT = 'plane.publish_held';

/**
 * The commit a press of the item's first publish is bound to, once it has been held; else null. A press that is refused for another reason (a moved main) does not
 * release it: only a newer hold, or a commit the platform has since accounted for itself, replaces it.
 */
export async function readHeldHead(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<string | null> {
  const { rows } = await client.query<{ head: string | null }>(
    `SELECT e.payload->>'head' AS head FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
      WHERE r.account_id = $1 AND r.work_item_id = $2 AND e.kind = $3
      ORDER BY e.created_at DESC, e.seq DESC LIMIT 1`,
    [accountId, workItemId, PROOF_HELD_EVENT],
  );
  return rows[0]?.head ?? null;
}

/**
 * The private commit the card names for "Try the push again". A press carries it back, and the worker sends that commit, alone or with only the platform's own
 * recorded merges on top. A held update or publish: the commit the hold is about. Otherwise the commit the latest push attempt read. Null: nothing is known to
 * name, so a press sends nothing and records what the branch holds, for the card to name.
 */
export async function readRetryCommit(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<string | null> {
  const facts = await readRetryFacts(client, workItemId);
  if (facts === null) return null;
  if (mayPushHeldUpdate(facts)) return facts.heldHead ?? null;
  if (mayPushRefusedUpdate(facts)) return facts.refusedHead ?? null;
  if (mayPushUnsent(facts) && !mayRetryPublish(facts)) return facts.unsent!.head;
  const held = await readHeldHead(client, accountId, workItemId);
  if (held !== null) return held;
  const { rows } = await client.query<{ head: string | null }>(
    `SELECT r.envelope->'publish'->>'private_head' AS head FROM plane_push_attempts a JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
      WHERE a.account_id = $1 AND a.kind = 'push' AND r.envelope->'publish'->>'private_head' IS NOT NULL
        AND a.plane_push_id = (SELECT p.id FROM plane_pushes p WHERE p.account_id = $1 AND p.work_item_id = $2 ORDER BY p.created_at DESC, p.id DESC LIMIT 1)
      ORDER BY a.attempt_no DESC LIMIT 1`,
    [accountId, workItemId],
  );
  return rows[0]?.head ?? null;
}

/** Whether "Try the push again" applies to an open public pull request whose update was held back for a person. */
export function mayPushHeldUpdate(f: RetryFacts): boolean {
  return f.state === 'pr_opened' && f.heldUpdate != null && !f.managedByPerson;
}

/**
 * The push scan's own refusals. The scan is deterministic: the same content is refused again, so the only thing that changes the answer is changed content.
 * Each is one of the push route's `PLANE_REFUSAL_CODES` (a test holds that).
 */
export const DETERMINISTIC_SCAN_REFUSALS: readonly string[] = ['scan_refused', 'private_path_change', 'scan_identity_mismatch'];

export function isDeterministicScanRefusal(code: string | null | undefined): boolean {
  return code != null && DETERMINISTIC_SCAN_REFUSALS.includes(code);
}

/** Refusals that repeat on every attempt (the recorded start of the run, or for the scan the content, cannot change), so a retry would only spend attempts: "Try the push again" is not offered for them. */
export const DETERMINISTIC_PUBLISH_REFUSALS: readonly string[] = ['base_not_on_default', 'base_not_on_parent', 'base_unavailable', 'scan_refused', 'private_path_change', 'scan_identity_mismatch'];

/** On the executor run whose publish met a merge conflict with a moved main: one merge round is owed to the item. */
export const BASE_FIX_OWED = 'plane.base_fix_owed';

/** The item's newest executor run that ran owes the merge round (nothing has been started since the refusal). A spend denial or a cancelled run does not spend it, so it can be asked again. */
export async function readBaseFixDue(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query<{ owed: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = r.account_id AND e.run_id = r.id AND e.kind = $3) AS owed
       FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.role = 'executor' AND r.status NOT IN ('refused_spend', 'cancelled')
        AND NOT EXISTS (SELECT 1 FROM run_checks c WHERE c.account_id = r.account_id AND c.run_id = r.id AND ${lostCheckSql('c')}) ORDER BY r.created_at DESC, r.id LIMIT 1`,
    [accountId, workItemId, BASE_FIX_OWED],
  );
  return rows[0]?.owed === true;
}

/** The publish refusals a restack can cure (worker restack.ts). */
export const RESTACK_CURES: readonly string[] = ['base_diverged', 'merge_in_change', 'parent_not_on_default'];

/** Whether another push may be made: "Try the push again" and the restack both need one to publish with. */
export function hasPushAttemptLeft(pushAttempts: number): boolean {
  return pushAttempts < PUBLISH_ATTEMPT_LIMIT;
}

/**
 * THE one answer to "can a stacked piece still be moved onto the default branch", asked by the worker's restack wake (which the default branch's pushes and
 * "Try the push again" both go through) and by the card before it promises either. Null: it can.
 */
export function restackBlock(f: { stage: string; halted: boolean; managedByPerson: boolean; pushAttempts: number }): 'closed' | 'taken_over' | 'attempts' | 'stopped' | null {
  if ((TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(f.stage)) return 'closed';
  if (f.managedByPerson) return 'taken_over';
  if (!hasPushAttemptLeft(f.pushAttempts)) return 'attempts';
  return f.halted ? 'stopped' : null;
}

/** `plane.restack` is written on a restack round's run; a piece gets `MAX_RESTACKS` rounds that ran (worker restack.ts). */
export const RESTACK_EVENT = 'plane.restack';
export const MAX_RESTACKS = 2;

/** On the item's newest executor run: the piece could not take its merged stack parent in (worker restack.ts), and the event that says a later look got through. */
export const RESTACK_FAILED_EVENT = 'plane.restack_failed';
export const RESTACK_CLEARED_EVENT = 'plane.restack_cleared';

/** Whether the item's newest of those two events says the move failed. */
export async function readRestackFailed(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query<{ kind: string }>(
    `SELECT e.kind FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
      WHERE e.account_id = $1 AND r.work_item_id = $2 AND e.kind IN ($3, $4) ORDER BY e.created_at DESC, e.seq DESC LIMIT 1`,
    [accountId, workItemId, RESTACK_FAILED_EVENT, RESTACK_CLEARED_EVENT],
  );
  return rows[0]?.kind === RESTACK_FAILED_EVENT;
}

/**
 * THE one predicate for "may this item try the push again now": a refused push of a sandbox build with fewer than three push attempts. The worker's
 * `retryPublish` enforces it, and the `retry_push` operator action and the item view's `actions` list themselves from it, so the page never offers a retry that
 * would be refused. (A `pushed_pr_not_opened` item is not here: that retry opens the PR with no sandbox, and its action is `open_pr`.)
 */
export function mayRetryPublish(f: RetryFacts): boolean {
  return f.state === 'refused' && f.lastPushRuntime === 'sandbox' && f.publishing !== true && hasPushAttemptLeft(f.pushAttempts) && !f.managedByPerson && !(f.code != null && DETERMINISTIC_PUBLISH_REFUSALS.includes(f.code));
}

/**
 * Whether "Open the pull request again" applies: the branch is pushed, no pull request exists, nobody has taken the branch over, and the cloud did not refuse the build that made it
 * for scope (a refused build's branch is never turned into a public pull request).
 */
export function mayOpenPublicPullRequest(f: RetryFacts): boolean {
  return f.state === 'pushed_pr_not_opened' && !f.managedByPerson && f.scopeRefused !== true;
}

/**
 * The one address a pull request of the paired repository has: `https://github.com/<code_repo>/pull/<number>`. A recorded or reported address must be exactly this
 * (the repository's case is GitHub's and is not compared), so a link on the page can never lead to another repository or another pull request.
 */
export function publicPullRequestUrlMatches(codeRepo: string, prNumber: number, url: unknown): boolean {
  return typeof url === 'string' && Number.isSafeInteger(prNumber) && prNumber > 0 && url.toLowerCase() === `https://github.com/${codeRepo}/pull/${prNumber}`.toLowerCase();
}

export interface PlanePushRow {
  id: string;
  accountId: string;
  workItemId: string;
  repoId: string;
  codeRepo: string;
  pairingDigest: string;
  /** `fx/p-<id>`, generated by the database from the row's own id. */
  branch: string;
  headSha: string | null;
  tipSha: string | null;
  /** The private head the public head was built from (null for a row written before the column, or before any push). */
  sourceHead: string | null;
  prNumber: number | null;
  prUrl: string | null;
  state: PlanePushState;
  code: string | null;
  refusals: PlaneRefusalEntry[];
  managedByPersonAt: Date | null;
  /** A person's confirmed Replace: the one public head the next fix round may take its lease on (D#598 P1g-3a). Single-use; null otherwise. */
  replaceAuthorizedHead: string | null;
  /** The head a person's Keep covered (their commit); null unless the branch is managed by a person. */
  keptHead: string | null;
  /** Set when an update landed after the Keep was recorded, replacing the kept commit (the Keep lost to a round already under way). */
  keptReplacedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What a refusal may say: which kind, where, and which rule. Never the matched value, a file's content or a token. */
export interface PlaneRefusalEntry {
  kind: string;
  place: string;
  rule_key: string;
}

export const MAX_REFUSALS = 100;

interface Row {
  id: string;
  account_id: string;
  work_item_id: string;
  repo_id: string;
  code_repo: string;
  pairing_digest: string;
  branch: string;
  head_sha: string | null;
  tip_sha: string | null;
  source_head: string | null;
  pr_number: number | null;
  pr_url: string | null;
  state: PlanePushState;
  code: string | null;
  refusals: PlaneRefusalEntry[];
  managed_by_person_at: Date | null;
  replace_authorized_head: string | null;
  kept_head: string | null;
  kept_replaced_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = `id, account_id, work_item_id, repo_id, code_repo, pairing_digest, branch, head_sha, tip_sha, source_head, pr_number, pr_url, state, code, refusals, managed_by_person_at, replace_authorized_head, kept_head, kept_replaced_at, created_at, updated_at`;

function toRow(r: Row): PlanePushRow {
  return {
    id: r.id,
    accountId: r.account_id,
    workItemId: r.work_item_id,
    repoId: r.repo_id,
    codeRepo: r.code_repo,
    pairingDigest: r.pairing_digest,
    branch: r.branch,
    headSha: r.head_sha,
    tipSha: r.tip_sha,
    sourceHead: r.source_head,
    prNumber: r.pr_number,
    prUrl: r.pr_url,
    state: r.state,
    code: r.code,
    refusals: r.refusals,
    managedByPersonAt: r.managed_by_person_at,
    replaceAuthorizedHead: r.replace_authorized_head,
    keptHead: r.kept_head,
    keptReplacedAt: r.kept_replaced_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class PlanePushRecordError extends Error {
  constructor(
    readonly code: 'bad_outcome',
    message: string,
  ) {
    super(message);
    this.name = 'PlanePushRecordError';
  }
}

/**
 * The pairing digest has one copy, in the runner protocol package (the pairing reply recomputes it and the runner-side code cannot import this
 * package). Re-exported so the stamp and the routes keep one import path.
 */
export { pairingDigest, type PairingForDigest } from '@fulcrumaxe/runner-protocol/pairingDigest';

export interface StampInput {
  accountId: string;
  workItemId: string;
  /** The PRIVATE repo the item is built in. */
  repoId: string;
  /**
   * A replay of a build step that already started its run: make sure the row exists, but leave an existing one exactly as it is (the run
   * may already have moved it on). A fresh build, or a Build again, leaves this off and re-stamps.
   */
  replay?: boolean;
}

/**
 * Called at build start. If the repo has a pairing row, writes (or re-stamps) the item's `plane_pushes` row with the repo's full name,
 * the pairing digest and the branch the database generated; returns it. If the repo has NO pairing row it writes nothing and returns
 * null: no row means the single-repo path, exactly as today.
 *
 * A second build of the same item (Build again) re-stamps the digest and sets the state back to `building` only while the row is in a
 * state a new attempt may replace (`building`, `scanning`, `refused`, `no_public_change`). A row that has pushed, or has a pull request,
 * keeps its record: the branch exists and nothing here may pretend otherwise. The row is returned either way.
 *
 * D#6 REFUSAL-BUILD-AGAIN-FRESH, expand step: the insert names the LIVE-row predicate (`WHERE state <> 'scope_refused'`). Postgres infers the item's unique index from it against today's
 * full index and against the partial index a later migration will swap in, so this statement runs on both shapes (a statement without the predicate fails 42P10 on the partial one). Once
 * a row can be `scope_refused` (final, written by a later step) the refused row stays as the record of what was refused and the build gets a NEW row: its own id, so its own public branch
 * `fx/p-<id>`, never the refused content. The newest row is the one returned.
 */
export async function stampPlanePush(client: Queryable, input: StampInput): Promise<PlanePushRow | null> {
  const { rows: pairs } = await client.query<{ code_repo: string; overlay_globs: string[]; identifier_rules_path: string | null; plan_data_rules_path: string | null }>(
    'SELECT code_repo, overlay_globs, identifier_rules_path, plan_data_rules_path FROM repo_pairing WHERE repo_id = $1 AND account_id = $2',
    [input.repoId, input.accountId],
  );
  const pair = pairs[0];
  if (!pair) return null;
  const digest = pairingDigest({ codeRepo: pair.code_repo, overlayGlobs: pair.overlay_globs, identifierRulesPath: pair.identifier_rules_path, planDataRulesPath: pair.plan_data_rules_path });
  // The record of an item is its LIVE row: one that is not `scope_refused`. A refused row is final; a fresh build inserts a new one beside it (new id, so a new public
  // branch). A replay of a step that already started its run inserts only when the item has no row at all, so a replayed old step never starts a second record after a refusal.
  const live = 'ON CONFLICT (account_id, work_item_id, lower(code_repo)) WHERE state <> \'scope_refused\'';
  if (input.replay === true) {
    await client.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest)
       SELECT $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
        WHERE NOT EXISTS (SELECT 1 FROM plane_pushes WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND lower(code_repo) = lower($4::text))
       ${live} DO NOTHING`,
      [input.accountId, input.workItemId, input.repoId, pair.code_repo, digest],
    );
  } else {
    await client.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest)
       VALUES ($1, $2, $3, $4, $5)
       ${live} DO UPDATE
         SET pairing_digest = EXCLUDED.pairing_digest, state = 'building', code = NULL, refusals = '[]'::jsonb
       WHERE plane_pushes.state = ANY ($6::text[])`,
      [input.accountId, input.workItemId, input.repoId, pair.code_repo, digest, RESTAMPABLE],
    );
  }
  const { rows } = await client.query<Row>(`SELECT ${COLUMNS} FROM plane_pushes WHERE account_id = $1 AND work_item_id = $2 AND lower(code_repo) = lower($3) ORDER BY created_at DESC, id DESC LIMIT 1`, [
    input.accountId,
    input.workItemId,
    pair.code_repo,
  ]);
  return rows[0] ? toRow(rows[0]) : null;
}

/** The item's record for one paired repo, or null when it has none (an unpaired item). */
export async function readPlanePush(client: Queryable, accountId: string, workItemId: string): Promise<PlanePushRow | null> {
  const { rows } = await client.query<Row>(`SELECT ${COLUMNS} FROM plane_pushes WHERE account_id = $1 AND work_item_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`, [accountId, workItemId]);
  return rows[0] ? toRow(rows[0]) : null;
}

/** A paired item's public pull request (the one GitHub's merge holds), from its publish record. Null for an unpaired item, or one with no public pull request yet. */
export async function readPublicPull(client: Queryable, accountId: string, workItemId: string): Promise<{ owner: string; name: string; prNumber: number } | null> {
  const push = await readPlanePush(client, accountId, workItemId);
  if (push === null || push.prNumber == null) return null;
  const [owner, name] = push.codeRepo.split('/');
  return owner && name ? { owner, name, prNumber: push.prNumber } : null;
}

/**
 * The publish refusal an item is halted for: it is at Needs a person, the newest move there was recorded for a scan refusal (`build_failed:<code>:...`), and the
 * refusal it names. Null otherwise. Derived from the rows as they are, so Build again (which leaves Needs a person) ends it.
 */
export async function readPublishScanHalt(client: Queryable, accountId: string, workItemId: string): Promise<{ code: string; refusals: PlaneRefusalEntry[] } | null> {
  const { rows } = await client.query<{ source_ref: string }>(
    `SELECT t.source_ref FROM work_items w
       JOIN LATERAL (SELECT source_ref FROM work_item_transitions t WHERE t.account_id = w.account_id AND t.work_item_id = w.id AND t.to_stage = 'needs_human'
                      ORDER BY t.created_at DESC, t.id DESC LIMIT 1) t ON true
      WHERE w.id = $1 AND w.account_id = $2 AND w.stage = 'needs_human'`,
    [workItemId, accountId],
  );
  const [kind, code] = rows[0]?.source_ref.split(':') ?? [];
  if (kind !== 'build_failed' || !isDeterministicScanRefusal(code)) return null;
  const push = await readPlanePush(client, accountId, workItemId);
  return { code: code!, refusals: push !== null && push.state === 'refused' ? push.refusals : [] };
}

export interface VerifiedOutcome {
  state: PlanePushOutcomeState;
  /** For `refused`: one of the push route's fixed refusal codes. */
  code?: string;
  refusals?: readonly PlaneRefusalEntry[];
  headSha?: string;
  tipSha?: string;
  /** The private head this public head was built from; stored with the head and never overwritten by an outcome that carries none. */
  sourceHead?: string;
  prNumber?: number;
  prUrl?: string;
}

const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const KIND = /^[a-z][a-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Fixed-shape text only: control characters removed, length capped. A value that would not fit is cut, never rewritten. */
function clean(text: unknown, max: number): string {
  return typeof text === 'string' ? text.replace(CONTROL, ' ').slice(0, max) : '';
}

/** At most 100 entries, each `{kind, place, rule_key}` and nothing else: any other field a caller supplies is dropped here. A place that holds a key shape is not kept. */
export function cleanRefusals(list: readonly PlaneRefusalEntry[] | undefined): PlaneRefusalEntry[] {
  return (list ?? []).slice(0, MAX_REFUSALS).map((r) => {
    const place = clean(r?.place, 300);
    return {
      kind: KIND.test(String(r?.kind)) ? String(r.kind) : 'unknown',
      place: publishKeyShape(place) === null ? place : '-',
      rule_key: clean(r?.rule_key, 200),
    };
  });
}

/**
 * What an update of the open public pull request was refused for, kept so the card can name the places: only the key findings, and empty for any other refusal, so
 * an earlier update's places are never shown for a later one. The row's state and code are left alone.
 */
export async function recordUpdateKeyRefusals(client: Queryable, accountId: string, pushId: string, refusals: readonly PlaneRefusalEntry[] | undefined): Promise<void> {
  await client.query('UPDATE plane_pushes SET refusals = $3::jsonb WHERE account_id = $1 AND id = $2', [accountId, pushId, JSON.stringify(cleanRefusals(refusals?.filter((r) => r.kind === KEY_REFUSAL_KIND)))]);
}

/** The states in which the item's public pull request can be the one a merge names. */
const PUBLIC_PR_LIVE: readonly PlanePushState[] = ['pr_opened', 'updating', 'updated', 'waiting_person_pushed'];

/**
 * The one answer to "which branch did this merge land on?" for every path that records a merge: `true` the default branch, `false` another branch, `null` not
 * known (a base or a default branch that cannot be read). Only `false` may send an item to a person or be stored as not on the default branch.
 */
export const landedInDefaultBranch = (baseRef: unknown, defaultBranch: unknown): boolean | null =>
  typeof baseRef === 'string' && baseRef !== '' && typeof defaultBranch === 'string' && defaultBranch !== '' ? baseRef === defaultBranch : null;

/** For a write that needs the default branch to be proven (the public push record): not known is no. */
export const mergedIntoDefaultBranch = (baseRef: unknown, defaultBranch: unknown): boolean => landedInDefaultBranch(baseRef, defaultBranch) === true;

/**
 * The only place that writes `pr_merged`; nothing else does, so a merge from before this was recorded stays as it is. A merge into any branch but the default
 * one writes nothing: the change is not there, and the private copies must stay open. The work item is locked before the push record, the order every other
 * writer of the two takes, so two paths that record one merge at the same moment wait for each other instead of deadlocking.
 */
async function writePublicMerge(client: Queryable, workItemId: string, intoDefault: boolean, sql: string, values: unknown[]): Promise<boolean> {
  if (intoDefault !== true) return false;
  await client.query('SELECT 1 FROM work_items WHERE id = $1 FOR UPDATE', [workItemId]);
  const { rows } = await client.query(sql, values);
  return rows.length > 0;
}

/**
 * The item's public pull request merged: the push record says so, whoever merged it. Only a row of this item that names this repository, number and branch
 * moves; a branch a person took over keeps its own state.
 */
export async function recordPublicMerge(client: Queryable, input: { accountId: string; workItemId: string; codeRepo: string; prNumber: number; branch?: string; intoDefault: boolean }): Promise<boolean> {
  return writePublicMerge(
    client,
    input.workItemId,
    input.intoDefault,
    `UPDATE plane_pushes SET state = 'pr_merged', code = NULL, refusals = '[]'::jsonb
      WHERE account_id = $1 AND work_item_id = $2 AND lower(code_repo) = lower($3) AND pr_number = $4 AND ($5::text IS NULL OR branch = $5)
        AND managed_by_person_at IS NULL AND state = ANY ($6::text[])
      RETURNING id`,
    [input.accountId, input.workItemId, input.codeRepo, input.prNumber, input.branch ?? null, PUBLIC_PR_LIVE],
  );
}

/**
 * The same write for the app's own merge (the merge queue's tick and settle), which knows the item and the pull request it merged and not the delivery's repository:
 * the row is the one with that number for the repository the item's repository is paired with now, so the merge is recorded even when the delivery for it is lost.
 */
export async function recordOwnPublicMerge(client: Queryable, workItemId: string, prNumber: number, intoDefault: boolean): Promise<boolean> {
  return writePublicMerge(
    client,
    workItemId,
    intoDefault,
    `UPDATE plane_pushes p SET state = 'pr_merged', code = NULL, refusals = '[]'::jsonb
       FROM repo_pairing rp
      WHERE p.work_item_id = $1 AND rp.account_id = p.account_id AND rp.repo_id = p.repo_id AND lower(rp.code_repo) = lower(p.code_repo)
        AND p.pr_number = $3 AND p.managed_by_person_at IS NULL AND p.state = ANY ($2::text[])
      RETURNING p.id`,
    [workItemId, PUBLIC_PR_LIVE, prNumber],
  );
}

/**
 * Records an outcome the caller has ALREADY verified against GitHub (a runner's report is a hint; the hosted side reads the branch and
 * the PR first). The record is a stamp: this does not read GitHub. Returns the row, or null when nothing was recorded because the row is
 * settled (its state says a pull request exists or a person has the branch, or `managed_by_person_at` is set): a late report from a retried attempt cannot move it back.
 */
export async function recordVerifiedOutcome(client: Queryable, input: { accountId: string; id: string; outcome: VerifiedOutcome; reverify?: { runId: string; leaseGeneration: number } }): Promise<PlanePushRow | null> {
  const o = input.outcome;
  const bad = (why: string): never => {
    throw new PlanePushRecordError('bad_outcome', `plane push outcome ${o.state}: ${why}`);
  };
  const needSha = o.state === 'pushed' || o.state === 'pr_opened' || o.state === 'pushed_pr_not_opened';
  if (needSha && (!o.headSha || !SHA.test(o.headSha) || !o.tipSha || !SHA.test(o.tipSha))) bad('needs the pushed head and the tip it was built on');
  if (o.headSha !== undefined && !SHA.test(o.headSha)) bad('head is not a full sha');
  if (o.tipSha !== undefined && !SHA.test(o.tipSha)) bad('tip is not a full sha');
  if (o.sourceHead !== undefined && !SHA.test(o.sourceHead)) bad('source head is not a full sha');
  if (o.state === 'pr_opened' && (!Number.isSafeInteger(o.prNumber) || o.prNumber! <= 0 || typeof o.prUrl !== 'string')) bad('needs the pull request number and url');
  if (o.state === 'refused' && (o.code === undefined || !CODE.test(o.code))) bad('needs a refusal code');
  if (o.state !== 'refused' && o.code !== undefined) bad('only a refusal carries a code');
  if (o.state !== 'pr_opened' && (o.prNumber !== undefined || o.prUrl !== undefined)) bad('only an opened pull request carries a number and url');

  if (o.state === 'pr_opened') {
    const { rows: repo } = await client.query<{ code_repo: string }>('SELECT code_repo FROM plane_pushes WHERE id = $1 AND account_id = $2', [input.id, input.accountId]);
    if (!repo[0]) return null;
    if (!publicPullRequestUrlMatches(repo[0].code_repo, o.prNumber!, o.prUrl)) bad('the pull request url is not this pull request in the paired repository');
  }

  const { rows } = await client.query<Row>(
    `UPDATE plane_pushes
        SET state = $3,
            code = $4,
            refusals = $5::jsonb,
            head_sha = COALESCE($6, head_sha),
            tip_sha = COALESCE($7, tip_sha),
            pr_number = COALESCE($8, pr_number),
            pr_url = COALESCE($9, pr_url),
            source_head = CASE WHEN $6::text IS NULL THEN source_head ELSE $11::text END
      WHERE id = $1 AND account_id = $2 AND managed_by_person_at IS NULL AND NOT (state = ANY ($10::text[]))
        AND ($12::uuid IS NULL OR ${REVERIFY_BOUND})
      RETURNING ${COLUMNS}`,
    [
      input.id,
      input.accountId,
      o.state,
      o.state === 'refused' ? o.code! : null,
      JSON.stringify(o.state === 'refused' ? cleanRefusals(o.refusals) : []),
      o.headSha ?? null,
      o.tipSha ?? null,
      o.prNumber ?? null,
      o.prUrl ?? null,
      SETTLED,
      o.sourceHead ?? null,
      input.reverify?.runId ?? null,
      input.reverify?.leaseGeneration ?? null,
      o.prNumber ?? null,
    ],
  );
  if (rows[0] && o.state === 'refused' && o.code === 'base_diverged') await markParityDueForRefusedPush(client, { accountId: input.accountId, pushId: input.id });
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * D#6 PLANE-PUSH-REVERIFY-BOUND: the extra condition of a re-checked report (a refused row that GitHub now confirms). The row must still be the `report_mismatch` refusal, the named
 * attempt (that run and lease generation, and no other) must be the row's newest and have ended as `report_mismatch` with a stored check, and the head and tip being recorded ($6, $7)
 * must equal the ones that attempt reported. Nothing else may move a refused row to "pushed": another run's head, or a head the runner names now, matches nothing here.
 */
const REVERIFY_BOUND = `state = 'refused' AND code = 'report_mismatch' AND EXISTS (
          SELECT 1 FROM plane_push_attempts a
           WHERE a.account_id = plane_pushes.account_id AND a.plane_push_id = plane_pushes.id AND a.runtime = 'runner'
             AND a.run_id = $12::uuid AND a.lease_generation = $13::integer
             AND a.finished_at IS NOT NULL AND a.outcome = 'report_mismatch' AND a.refused_check IS NOT NULL
             AND a.refused_head_sha = $6::text AND a.refused_tip_sha = $7::text
             AND (a.refused_pr_number IS NULL OR a.refused_pr_number = $14::integer)
             AND NOT EXISTS (SELECT 1 FROM plane_push_attempts b WHERE b.account_id = a.account_id AND b.plane_push_id = a.plane_push_id AND b.id <> a.id AND b.created_at >= a.created_at))`;

/** The fixed code, and the run event that carries it, for an update that landed on a branch a person had already chosen to keep (their Keep lost to a round under way). */
export const UPDATED_AFTER_KEEP = 'updated_after_keep';
export const UPDATED_AFTER_KEEP_EVENT = 'plane.updated_after_keep';
/** The payload of that event: the code, the branch's new head and the person's commit it replaced. Shas only. */
export function updatedAfterKeepPayload(row: PlanePushRow): { code: string; head: string | null; replaced: string | null } {
  return { code: UPDATED_AFTER_KEEP, head: row.headSha, replaced: row.keptHead };
}

/**
 * FIXROUND-REPUBLISH (R2-c1): moves the stamp to the head a fix round's update pushed (verified against GitHub by the caller). The state stays: the same pull request, a new head.
 * An open, platform-owned row moves as before. A row a person marked as managed (Keep) while the round was under way moves too, because the push really happened (its lease was
 * on the person's head): the record must hold the head that is on the branch, and `kept_replaced_at` says the Keep lost, so the page can tell the person. Any other state is left alone and
 * null comes back. The caller records the fixed-code event when the returned row has `keptReplacedAt`.
 */
export async function recordUpdatedHead(client: Queryable, input: { accountId: string; id: string; headSha: string; tipSha: string; sourceHead: string | null }): Promise<PlanePushRow | null> {
  if (!SHA.test(input.headSha) || !SHA.test(input.tipSha) || (input.sourceHead !== null && !SHA.test(input.sourceHead))) throw new PlanePushRecordError('bad_outcome', 'plane push update: head and tip must be full shas');
  const { rows } = await client.query<Row>(
    `UPDATE plane_pushes SET head_sha = $3, tip_sha = $4, source_head = $5, replace_authorized_head = NULL,
            kept_replaced_at = CASE WHEN managed_by_person_at IS NOT NULL THEN now() ELSE kept_replaced_at END
      WHERE id = $1 AND account_id = $2 AND ((state = 'pr_opened' AND managed_by_person_at IS NULL) OR (state = 'managed_by_person' AND managed_by_person_at IS NOT NULL))
      RETURNING ${COLUMNS}`,
    [input.id, input.accountId, input.headSha, input.tipSha, input.sourceHead],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** Reads a branch's head on the public repo: the 40-hex sha, or null when the branch does not exist. The caller supplies the adapter: `createPlanePushApi().branchHead` takes a token, so P1f-2 wraps it in one that mints a fresh token and revokes it around the read. */
export interface BranchHeadPort {
  branchHead(input: { accountId: string; codeRepo: string; branch: string }): Promise<string | null>;
}

export interface DerivedPlanePush {
  row: PlanePushRow;
  /** GitHub's value (null: no such branch). This is the one to act on. */
  headSha: string | null;
  /** True when the stamp's `head_sha` is not what GitHub says. The stamp is NOT changed. */
  stale: boolean;
}

/**
 * FIXROUND-REFRESH-HEAD: the code a fix round is refused with when the paired public branch is not at the head the platform pushed (someone changed it
 * outside the cloud), and the fixed sentence the item's notice shows for it. The words are fixed text: nothing from GitHub or the branch is put in.
 */
export const PUBLIC_BRANCH_MOVED = 'public_branch_moved';
/** The code (and the sentence) when the public branch could not be read on GitHub before a fix round: nothing was started. */
export const PUBLIC_HEAD_UNAVAILABLE = 'public_head_unavailable';
export const PUBLIC_HEAD_UNAVAILABLE_SENTENCE = "Couldn't read the public pull request's branch on GitHub, so the fix round was not started. Nothing was changed. Press Build again in a moment.";
export const PUBLIC_BRANCH_MOVED_SENTENCE = "The public pull request's branch was changed outside the cloud. Nothing was started. Close it or reset its branch, then press Build again.";

/**
 * The truth for a read: asks GitHub for the branch head and returns it next to the stamp. When they differ the result says `stale`
 * and carries GitHub's value; nothing is written. A caller that acts on a mismatch (a fix round, a state shown to a person) uses
 * `headSha`, and `recordVerifiedOutcome` is the only way the stamp moves. A port failure is the caller's to handle: this does not
 * fall back to the stamp, because a stamp presented as GitHub's answer is exactly the mistake this exists to prevent.
 */
export async function derivePlanePush(client: Queryable, input: { accountId: string; id: string }, port: BranchHeadPort): Promise<DerivedPlanePush | null> {
  const { rows } = await client.query<Row>(`SELECT ${COLUMNS} FROM plane_pushes WHERE id = $1 AND account_id = $2`, [input.id, input.accountId]);
  if (!rows[0]) return null;
  const row = toRow(rows[0]);
  const headSha = await port.branchHead({ accountId: input.accountId, codeRepo: row.codeRepo, branch: row.branch });
  return { row, headSha, stale: headSha !== row.headSha };
}

/** The labels a finished push or fix-round attempt ends with when its outcome recorded a pushed head: the sandbox publish's `pr_failed` and `pr_opened`, and the runner's `pushed`, `pr_failed`, `pr_opened` (a fix round's landed update is `updated`). */
export const PUSHED_HEAD_ATTEMPT_LABELS = ['pr_failed', 'pr_opened', 'pushed', 'updated'] as const;

/**
 * True (for a `plane_pushes` row aliased `p`) when the branch the row holds was last written by a run whose scope refusal was recorded: the newest FINISHED push or fix-round
 * attempt whose outcome recorded a pushed head (ordered `created_at DESC, id DESC`) was made by a run that has a `run.scope_refused` event, or by a run whose parent has one (a
 * sandbox publish run is the child of the executor run whose scope the cloud checks). The event names the run, not the branch, so the branch is tied to the refusal through the attempt
 * that wrote its head.
 * A build again re-stamps the SAME row (`stampPlanePush`, for building, scanning, refused and no_public_change) and keeps its old attempts, so only the newest pushing attempt counts: a
 * refused build followed by a clean one that pushed is not held, and a clean push followed by a refused one is. An attempt that has not finished, or that pushed nothing, never
 * decides: a clean attempt still under way after a refused one does not lift the hold. Shared by the facts read here and the worker's own re-check, so the card and the handler cannot disagree.
 */
export const SCOPE_REFUSED_BRANCH_SQL = `COALESCE((SELECT EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = a.account_id AND e.kind = '${SCOPE_REFUSAL_EVENT}' AND e.run_id IN (w.id, w.parent_run_id))
                                                     FROM plane_push_attempts a JOIN agent_runs w ON w.account_id = a.account_id AND w.id = a.run_id
                                                    WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind IN ('push', 'fix_round') AND a.finished_at IS NOT NULL
                                                      AND a.outcome IN (${PUSHED_HEAD_ATTEMPT_LABELS.map((l) => `'${l}'`).join(', ')})
                                                    ORDER BY a.created_at DESC, a.id DESC LIMIT 1), false)`;

/**
 * The facts the two retry predicates need for an item's latest push row (the row `readPublicChange` shows). An item refused before any sandbox was started
 * has no attempt yet; its executor ran in the sandbox, so the retry is a sandbox retry (the worker's reader makes the same reading). Null for an item with no row.
 */
export async function readRetryFacts(client: Queryable, workItemId: string): Promise<RetryFacts | null> {
  const { rows } = await client.query<{ state: PlanePushState; code: string | null; managed: boolean; publishing: boolean; n: number; last: RetryFacts['lastPushRuntime']; sandbox_side: boolean | null; scope_refused: boolean; held: [string, string | null] | null; refused_update: string | null; unsent: [string | null, string] | null }>(
    `SELECT p.state, p.code, p.managed_by_person_at IS NOT NULL AS managed,
            (SELECT json_build_array(e.code, e.head_sha) FROM work_item_driver_events e WHERE e.account_id = p.account_id AND e.work_item_id = p.work_item_id AND e.kind = 'escalated' AND e.code = ANY($2::text[])
                AND NOT EXISTS (SELECT 1 FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'fix_round' AND a.created_at > e.created_at)
              ORDER BY e.seq DESC LIMIT 1) AS held,
            EXISTS (SELECT 1 FROM plane_push_attempts a JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
                     WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push' AND a.finished_at IS NULL AND r.status IN ('pending', 'running')) AS publishing,
            (SELECT count(*)::int FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') AS n,
            (SELECT (array_agg(a.runtime ORDER BY a.attempt_no DESC))[1] FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') AS last,
            (SELECT r.job_signed IS NULL AND r.runtime = 'production' FROM agent_runs r WHERE r.account_id = p.account_id AND r.work_item_id = p.work_item_id AND r.role = 'executor'
              ORDER BY r.created_at DESC, r.id LIMIT 1) AS sandbox_side,
            ${SCOPE_REFUSED_BRANCH_SQL} AS scope_refused,
            (SELECT ru.head FROM ${REFUSED_UPDATE_SQL} ru) AS refused_update,
            (SELECT json_build_array(e.payload->>'head', r.id) FROM ${UNSENT_HELD_SQL}
                AND NOT EXISTS (SELECT 1 FROM work_item_corrections c JOIN work_item_transitions t ON t.account_id = c.account_id AND t.work_item_id = c.work_item_id AND t.source_ref = 'request_changes:' || c.id::text
                                 WHERE c.account_id = p.account_id AND c.work_item_id = p.work_item_id AND c.kind = 'run_note' AND c.status = 'accepted' AND t.to_stage = 'changes_requested')
                AND NOT EXISTS (SELECT 1 FROM agent_runs x WHERE x.account_id = p.account_id AND x.work_item_id = p.work_item_id AND x.role = 'executor' AND x.status IN ('pending', 'running'))
              ORDER BY e.created_at DESC, e.seq DESC LIMIT 1) AS unsent
       FROM plane_pushes p WHERE p.work_item_id = $1 ORDER BY p.created_at DESC, p.id DESC LIMIT 1`,
    [workItemId, HELD_UPDATE_CODES],
  );
  const r = rows[0];
  if (!r) return null;
  return { heldUpdate: r.held?.[0] ?? null, heldHead: r.held?.[1] ?? null, state: r.state, code: r.code, managedByPerson: r.managed === true, publishing: r.publishing === true, pushAttempts: r.n, lastPushRuntime: r.last ?? (r.sandbox_side === true ? 'sandbox' : null), scopeRefused: r.scope_refused === true, refusedHead: r.refused_update ?? null, unsent: r.unsent?.[0] ? { head: r.unsent[0], runId: r.unsent[1]! } : null };
}

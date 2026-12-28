import type { PoolClient } from "pg";
import { writeEngineAudit } from "@fx/db/src/engineAudit.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import { cleanWorkItemTitle } from "@fx/core/src/work-items/title.js";
import type { EngineUpdateMergeState, HeadChecks, PullRequestRepo, SetupInstallPort } from "./runPullRequest.js";
import { engineUpdateBranch } from "./engineUpdatePr.js";
import { githubFailure } from "./setupJobs.js";

/**
 * D#587: the "Merge update" button of the Team card's third step. The engine update's pull request is the record; this only lets an owner or admin merge it from the card instead of going to GitHub.
 *
 * `readEngineUpdateMerge` (GET /api/v1/engine/repos/:id/update/merge) says whether the button is enabled and, when it is not, the closed reason the card turns into words. `mergeEngineUpdate` (POST, same path) merges.
 * Both take the update, its pull request number and the head commit the runner pushed from OUR rows (never the request) and ask GitHub for that pull request (A40). `assessEngineUpdateMerge` is the one place that decides, and
 * the merge goes through `runEngineUpdateMerge`: the pull request must still be the one this cloud opened (open, a branch of this repository named for the update's version, the recorded head commit, into the default branch),
 * not a draft, and GitHub must say it is mergeable in the clean state with the head commit's checks passed (none failing or pending). GitHub's own rules (required checks, reviews, branch protection) are never bypassed: the call
 * names the head commit it saw (`sha`), so GitHub itself refuses when it moved, and it uses the first merge method the repository allows (squash, then merge commit, then rebase). A refusal from GitHub is `blocked`, never retried
 * with another method.
 *
 * The POST moves nothing on: the merge is a pull request event like a person's, and the webhook's watch (`engine_update_pr_closed`) takes the update from `await_merge` to its restart. The GET does settle the update when the webhook
 * was lost: it asks GitHub (or, for an update the placed machine's engine already finished, the machine's own report), and when the pull request is merged or closed it moves the update on itself, behind the same fences as the
 * webhook, and issues the restart. A GET may do this because the caller cannot choose the outcome: it only ever moves to what GitHub or the machine reports, and a second caller finds nothing waiting. The audit row of the POST is
 * written in the same transaction as the call and rolls back with a refusal.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{40}$/;
const NO_STORE = { "cache-control": "no-store" };
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);

/** Why the update's pull request cannot be merged from the card now. A closed list: the card chooses its words by it, and the POST answers 409 with it as the code. */
export const ENGINE_MERGE_REASONS = ["not_waiting", "pr_changed", "merged", "draft", "computing", "conflicts", "behind", "checks_pending", "checks_failed", "checks_unread", "blocked", "merge_method", "no_checks", "no_required_checks"] as const;
export type EngineMergeReason = (typeof ENGINE_MERGE_REASONS)[number];

export interface EngineUpdateMergeFacts {
  updateId: string;
  repo: PullRequestRepo;
  number: number;
  head: string;
  to: string;
}

/** How long after the head commit a head with no checks at all is waited for before it counts as "this repository runs no checks on it". */
export const NO_CHECKS_WAIT_MS = 10 * 60 * 1000;
/** `confirmNoChecks` is the person's explicit second click; the automatic path never sets it. `now` is a test seam. */
export interface AssessOptions { confirmNoChecks?: boolean; now?: number; /** Set by the automatic path only: a person's click merges as before. */ requireOwnCheck?: boolean }

export type EngineMergeAssessment = { ok: true; method: "squash" | "merge" | "rebase" } | { ok: false; reason: EngineMergeReason };

/** Why a head's checks hold a merge. `check` is the name of one red or still running check, cleaned (it is GitHub's text), or null. */
export interface HeadChecksRefusal { reason: "checks_unread" | "checks_failed" | "checks_pending" | "no_checks"; check: string | null; tooMany?: true }

/**
 * The one rule about checks for every merge the cloud makes (engine update, engine install, private twin publish): no I/O, null lets the merge go on.
 * A list that was not read in full is never "no checks". An empty list waits while the commit is young, since CI may not have registered yet, and after that
 * only a person's explicit confirmation lets it through.
 */
export function judgeHeadChecks(c: HeadChecks, opts: AssessOptions = {}): HeadChecksRefusal | null {
  if (!c.read) return { reason: "checks_unread", check: null, ...(c.tooMany === true ? { tooMany: true as const } : {}) };
  if (c.red.length > 0) return { reason: "checks_failed", check: cleanWorkItemTitle(c.red[0]) };
  if (c.running.length > 0) return { reason: "checks_pending", check: cleanWorkItemTitle(c.running[0]) };
  if (c.total > 0) return null;
  const at = c.youngSince === null ? Number.NaN : Date.parse(c.youngSince);
  if (!Number.isFinite(at) || (opts.now ?? Date.now()) - at < NO_CHECKS_WAIT_MS) return { reason: "checks_pending", check: null };
  return opts.confirmNoChecks === true ? null : { reason: "no_checks", check: null };
}

/** The refusal in one sentence, for the two buttons that show the server's words or have none of their own. */
export function headChecksSentence({ reason, check, tooMany }: HeadChecksRefusal): string {
  if (tooMany === true) return "The pull request has more than 100 checks, more than the cloud reads. Merge it on GitHub.";
  if (reason === "checks_unread") return "The cloud could not read the checks on the pull request. Try again.";
  if (reason === "no_checks") return "This repository ran no checks on the pull request.";
  if (reason === "checks_failed") return `${check === null ? "A check" : `The check "${check}"`} is failing on the pull request. Fix it on GitHub, then try again.`;
  return check === null ? "No check has reported on the pull request yet. Try again in a few minutes." : `The check "${check}" is still running. Try again when it has finished.`;
}

/** The decision, from GitHub's answers and our row: no I/O. The order puts what makes the pull request a different one before what is only not ready yet. */
export function assessEngineUpdateMerge(f: Pick<EngineUpdateMergeFacts, "head" | "to">, s: EngineUpdateMergeState | null, checks: HeadChecks, opts: AssessOptions = {}): EngineMergeAssessment {
  if (s === null) return { ok: false, reason: "pr_changed" };
  if (s.merged || s.state === "MERGED") return { ok: false, reason: s.headSha === f.head ? "merged" : "pr_changed" };
  if (s.state !== "OPEN" || !s.sameRepository || s.headRef !== engineUpdateBranch(f.to) || s.headSha !== f.head || s.defaultBranch === null || s.baseRef !== s.defaultBranch) return { ok: false, reason: "pr_changed" };
  if (s.draft || s.mergeState === "DRAFT") return { ok: false, reason: "draft" };
  if (s.mergeable === "CONFLICTING" || s.mergeState === "DIRTY") return { ok: false, reason: "conflicts" };
  const refused = judgeHeadChecks(checks, opts);
  if (refused !== null) return { ok: false, reason: refused.reason };
  if (s.mergeable !== "MERGEABLE" || s.mergeState === "UNKNOWN") return { ok: false, reason: "computing" };
  if (s.mergeState === "BEHIND") return { ok: false, reason: "behind" };
  // UNSTABLE is a failing check that is not required: still not a pass of every check, so it is not merged from here.
  if (s.mergeState === "UNSTABLE") return { ok: false, reason: "checks_failed" };
  if (s.mergeState !== "CLEAN") return { ok: false, reason: "blocked" };
  const method = s.allowed.squash ? "squash" : s.allowed.merge ? "merge" : s.allowed.rebase ? "rebase" : null;
  return method === null ? { ok: false, reason: "merge_method" } : { ok: true, method };
}

/** Runs one GitHub call; anything but one of our own refusals becomes the fixed 502 or 503. */
async function github<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof RunnerHttpError) throw error;
    return githubFailure(error);
  }
}

/** The recorded head's checks, asked only of an open pull request: every other state is refused or settled before the checks matter. */
const checksOf = async (port: SetupInstallPort, f: EngineUpdateMergeFacts, s: EngineUpdateMergeState | null): Promise<HeadChecks> =>
  s !== null && s.state === "OPEN" && !s.merged ? port.headChecks({ repo: f.repo, number: f.number, head: f.head }) : { read: false };

export type EngineMergeOutcome ={ merged: true; already: boolean; sha: string; number: number } | { merged: false; reason: EngineMergeReason };

/**
 * The one code path of every merge of an engine update's pull request (the card's button, and the automatic merge of D#587 B): read, assess, then merge exactly that number at exactly that head with the
 * method assessed. `beforeMerge` runs after the assessment and before the call (the person's audit row); a throw from it stops the merge. GitHub's `changed` (409: the head moved) is `pr_changed`, and `blocked` (405) is `blocked`.
 */
export async function runEngineUpdateMerge(port: SetupInstallPort, f: EngineUpdateMergeFacts, beforeMerge: () => Promise<void>, opts: AssessOptions = {}): Promise<EngineMergeOutcome> {
  const seen = await github(() => port.engineUpdateMergeState({ repo: f.repo, number: f.number }));
  const verdict = assessEngineUpdateMerge(f, seen, await checksOf(port, f, seen), opts);
  // The automatic path never merges where the base branch requires no check of the repository's own, or where that cannot be read: CLEAN then says nothing about CI the project chose.
  if (verdict.ok && opts.requireOwnCheck === true && !(await port.engineUpdateOwnRequiredCheck({ repo: f.repo, number: f.number, head: f.head }))) return { merged: false, reason: "no_required_checks" };
  if (!verdict.ok) {
    // Merged at the recorded head: whoever merged it (the webhook moves the update on), this call has nothing to add.
    if (verdict.reason === "merged") return { merged: true, already: true, sha: f.head, number: f.number };
    return { merged: false, reason: verdict.reason };
  }
  await beforeMerge();
  const out = await github(() => port.mergeInstall({ repo: f.repo, number: f.number, sha: f.head, method: verdict.method }));
  if (out === "changed") return { merged: false, reason: "pr_changed" };
  if (out === "blocked") return { merged: false, reason: "blocked" };
  return { merged: true, already: false, sha: f.head, number: f.number };
}

/** The update waiting for its merge, from our own rows: the newest update of the repository, and only when it waits at `await_merge` with a recorded pull request and head commit. */
export async function readAwaitingEngineUpdate(client: PoolClient, accountId: string, repoId: string): Promise<EngineUpdateMergeFacts | null> {
  const { rows } = await client.query<{ id: string; phase: string; pr: number | null; head_sha: string | null; to_version: string; gh_owner: string | null; gh_name: string | null }>(
    `SELECT u.id, u.phase, u.pr, u.head_sha, u.to_version, r.gh_owner, r.gh_name FROM engine_updates u JOIN repos r ON r.account_id = u.account_id AND r.id = u.repo_id
      WHERE u.account_id = $1 AND u.repo_id = $2 ORDER BY u.created_at DESC, u.id DESC LIMIT 1`,
    [accountId, repoId],
  );
  const u = rows[0];
  if (!u || u.phase !== "await_merge" || u.pr === null || u.head_sha === null || !SHA.test(u.head_sha) || u.gh_owner === null || u.gh_name === null) return null;
  return { updateId: u.id, repo: { id: repoId, owner: u.gh_owner, name: u.gh_name }, number: u.pr, head: u.head_sha, to: u.to_version };
}

/** What the pull request's state on GitHub says about the update: it is in (`merged`), or it was closed without merging (`closed`), or neither (`null`). The fences are the webhook's: this repository's own branch for this update's version, into the default branch. */
export function pullRequestFate(f: Pick<EngineUpdateMergeFacts, "to">, s: EngineUpdateMergeState | null): "merged" | "closed" | null {
  if (s === null || !s.sameRepository || s.defaultBranch === null || s.baseRef !== s.defaultBranch || s.headRef !== engineUpdateBranch(f.to)) return null;
  if (s.merged || s.state === "MERGED") return "merged";
  return s.state === "CLOSED" ? "closed" : null;
}

/**
 * The one way an update leaves `await_merge`, for the webhook and for the card's read alike: `engine_update_pr_closed` (migration 1109) on a tenant session, fenced to the update that waits at this number and this branch. Merged moves the
 * update to its restart and the installed version to the update's; closed unmerged fails it `pr_closed`. A second call (the late webhook after the read, or the read after the webhook) finds nothing waiting and answers `none`: a no-op.
 */
export async function advanceEngineUpdate(client: PoolClient, f: EngineUpdateMergeFacts, merged: boolean): Promise<"finished" | "failed" | "none"> {
  const { rows } = await client.query<{ r: string }>("SELECT engine_update_pr_closed($1::uuid, $2::int, $3::boolean, $4) AS r", [f.repo.id, f.number, merged, engineUpdateBranch(f.to)]);
  const r = rows[0]?.r;
  return r === "finished" || r === "failed" ? r : "none";
}

/** True when the placed machine's own engine has reported a session, after this update began, at or above the update's version: the machine runs the update, so its pull request is in whatever GitHub's webhook said. */
export async function engineReportsUpdate(client: PoolClient, accountId: string, f: Pick<EngineUpdateMergeFacts, "updateId" | "repo">): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM engine_updates u
       JOIN engine_sessions es ON es.account_id = u.account_id AND es.repo_id = u.repo_id AND es.session_kind = 'engine'
       JOIN project_placements pl ON pl.account_id = es.account_id AND pl.repo_id = es.repo_id AND pl.runner_id = es.runner_id
      WHERE u.account_id = $1 AND u.repo_id = $2 AND u.id = $3 AND u.phase = 'await_merge' AND es.created_at > u.created_at
        AND es.engine_version ~ '^[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}$' AND string_to_array(es.engine_version, '.')::int[] >= string_to_array(u.to_version, '.')::int[] LIMIT 1`,
    [accountId, f.repo.id, f.updateId],
  );
  return rows.length > 0;
}

const need = (deps: RunnerCloudDeps, repoId: string): SetupInstallPort => {
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  return deps.setupInstall ?? (() => { throw refuse(503, "not_configured", "the cloud cannot read GitHub now"); })();
};
const MERGE_WORDS: Record<EngineMergeReason, string> = {
  not_waiting: "no engine update is waiting to be merged",
  pr_changed: "the update's pull request was closed or changed on GitHub",
  merged: "the update's pull request is already merged",
  draft: "the update's pull request is a draft",
  computing: "GitHub is still working out whether the pull request can be merged",
  conflicts: "the update's pull request has conflicts",
  behind: "the update's branch is behind the default branch",
  checks_pending: "the checks on the pull request have not finished",
  checks_failed: "a check on the pull request is failing",
  checks_unread: "the cloud could not read the checks on the pull request",
  blocked: "GitHub will not merge the pull request yet",
  merge_method: "the repository allows no merge method the cloud may use",
  no_checks: "this repository runs no checks on the update",
  no_required_checks: "the default branch requires no check of this repository's own",
};

/** The setting of one project: `{enabled, set_by}`. No row is off. Runs on a tenant transaction. */
export async function readAutoApply(client: Pick<PoolClient, "query">, accountId: string, repoId: string): Promise<{ enabled: boolean; setBy: string | null }> {
  const { rows } = await client.query<{ enabled: boolean; set_by: string | null }>(`SELECT enabled, set_by FROM engine_update_auto_apply WHERE account_id = $1 AND repo_id = $2`, [accountId, repoId]);
  return { enabled: rows[0]?.enabled === true, setBy: rows[0]?.set_by ?? null };
}

export interface EngineUpdateMergeRead { pr: number | null; can_merge: boolean; reason: EngineMergeReason | null; /** Present only when the update can be merged, "apply updates automatically" is on, and that path will not merge it: no required check of the repository's own could be read on the base branch. */ auto_held?: true;/** Present only when this read moved the update on (its webhook never came): `merged` (restarting) or `closed` (failed `pr_closed`). The card reads the list again. */ advanced?: "merged" | "closed" }

/**
 * GET /api/v1/engine/repos/:id/update/merge. An owner or admin, on a session, reads whether the update's pull request can be merged from the card now.
 *
 * D#587 bug 79: it is also the way out of a lost webhook. The card asks this on every read while the update waits at step 3, and the answer is already a read of the pull request, so the same answer settles the update: the machine's own engine
 * reporting the update's version (no GitHub call), or GitHub saying the pull request is merged or closed, moves the update on through `advanceEngineUpdate`, the webhook's own function, so a late webhook is a no-op. It adds no GitHub call
 * to the read. A merged update then has its restart issued at once (`afterEngineUpdateMerged`).
 */
export async function readEngineUpdateMerge(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string): Promise<RunnerHttpResponse> {
  const port = need(deps, repoId);
  const id = repoId.toLowerCase();
  const tenant = <T>(fn: (client: PoolClient) => Promise<T>) => withTenant(deps.appUserPool, principal.accountId, principal.userId, fn);
  const f = await tenant(async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can merge the engine update");
    return readAwaitingEngineUpdate(client, principal.accountId, id);
  });
  if (f === null) return { status: 200, body: { pr: null, can_merge: false, reason: "not_waiting" } satisfies EngineUpdateMergeRead, headers: NO_STORE };
  let advanced: "merged" | "closed" | null = null;
  const settle = async (merged: boolean): Promise<void> => {
    const out = await tenant((client) => advanceEngineUpdate(client, f, merged));
    advanced = out === "finished" ? "merged" : out === "failed" ? "closed" : null;
  };
  if (await tenant((client) => engineReportsUpdate(client, principal.accountId, f))) await settle(true);
  let seen: EngineUpdateMergeState | null = null;
  if (advanced === null) {
    seen = await github(() => port.engineUpdateMergeState({ repo: f.repo, number: f.number }));
    const fate = pullRequestFate(f, seen);
    if (fate !== null) await settle(fate === "merged");
  }
  if (advanced === "merged") {
    try {
      deps.afterEngineUpdateMerged?.(principal.accountId, id);
    } catch (error) {
      // fx-swallow-ok: the restart is the reconcile tick's to issue (it counts a waiting restart as work); the read is already settled and answered
      (deps.log ?? console.warn)(JSON.stringify({ event: "engine_update.after_merged_failed", code: error instanceof Error ? error.name.slice(0, 64) : "unknown" }));
    }
  }
  let body: EngineUpdateMergeRead;
  if (advanced !== null) body = { pr: f.number, can_merge: false, reason: advanced === "merged" ? "merged" : "pr_changed", advanced };
  else {
    const verdict = assessEngineUpdateMerge(f, seen, await checksOf(port, f, seen));
    body = { pr: f.number, can_merge: verdict.ok, reason: verdict.ok ? null : verdict.reason };
    // Asked only where it changes what the card says: the button could merge and "apply automatically" is on.
    if (verdict.ok && (await tenant((client) => readAutoApply(client, principal.accountId, id))).enabled && !(await port.engineUpdateOwnRequiredCheck({ repo: f.repo, number: f.number, head: f.head }))) body.auto_held = true;
  }
  return { status: 200, body, headers: NO_STORE };
}

/**
 * POST /api/v1/engine/repos/:id/update/merge `{confirm_no_checks?: true}`. An owner or admin, on a session, merges the update's pull request: 200 `{pr, merged: true, already}`, or 409 with the closed reason as the code (`ENGINE_MERGE_REASONS`).
 * `confirm_no_checks` is the card's second click for a repository that runs no checks on the head commit; without it that case is refused as `no_checks`.
 * Audit: once the assessment passes and before the call, one row (`engine_command.issued`, kind `update_merge`, outcome `attempted`) is committed in its own transaction, so a merge whose answer was lost still has its record; after the call a second row
 * names the outcome (`merged`, or the closed refusal). No transaction is open while GitHub is called. A refusal before the assessment passes writes nothing.
 */
export async function mergeEngineUpdate(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string, body: unknown = null): Promise<RunnerHttpResponse> {
  const port = need(deps, repoId);
  const id = repoId.toLowerCase();
  const confirm = readConfirm(body);
  const f = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can merge the engine update");
    return readAwaitingEngineUpdate(client, principal.accountId, id);
  });
  if (f === null) throw refuse(409, "not_waiting", MERGE_WORDS.not_waiting);
  const audit = (outcome: string) => withTenant(deps.appUserPool, principal.accountId, principal.userId, (client) => writeEngineAudit(client, "engine_command.issued", { repo_id: id, kind: "update_merge", head_sha: f.head, pr_number: f.number, outcome }));
  let attempted = false;
  // A throw after the attempt row (GitHub unreachable, the answer lost) leaves "attempted" as the record: the pull request on GitHub is the truth of what happened.
  const out = await runEngineUpdateMerge(port, f, async () => { attempted = true; await audit("attempted"); }, { confirmNoChecks: confirm });
  if (attempted) await audit(out.merged ? "merged" : out.reason).catch(() => undefined); // fx-swallow-ok: the merge call has been answered; the attempt row is already committed and the caller must get the answer
  if (!out.merged) throw refuse(409, out.reason, MERGE_WORDS[out.reason]);
  return { status: 200, body: { pr: out.number, merged: true, already: out.already }, headers: NO_STORE };
}

/** The body is absent, or exactly `{confirm_no_checks: boolean}`; anything else is a 400. */
function readConfirm(body: unknown): boolean {
  if (body === null || body === undefined) return false;
  if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "confirm_no_checks") || (("confirm_no_checks" in body) && typeof (body as { confirm_no_checks: unknown }).confirm_no_checks !== "boolean")) throw refuse(400, "invalid_body", "the body may only be {confirm_no_checks: true or false}");
  return (body as { confirm_no_checks?: boolean }).confirm_no_checks === true;
}

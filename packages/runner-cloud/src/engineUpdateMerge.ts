import type { PoolClient } from "pg";
import { writeEngineAudit } from "@fx/db/src/engineAudit.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import type { EngineUpdateMergeState, PullRequestRepo, SetupInstallPort } from "./runPullRequest.js";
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
 * Nothing here moves the update on. The merge is a pull request event like a person's: the webhook's watch (`engine_update_pr_closed`) takes the update from `await_merge` to its restart. The audit row is written in the same
 * transaction as the call and rolls back with a refusal.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{40}$/;
const NO_STORE = { "cache-control": "no-store" };
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);

/** Why the update's pull request cannot be merged from the card now. A closed list: the card chooses its words by it, and the POST answers 409 with it as the code. */
export const ENGINE_MERGE_REASONS = ["not_waiting", "pr_changed", "merged", "draft", "computing", "conflicts", "behind", "checks_pending", "checks_failed", "blocked", "merge_method", "no_checks"] as const;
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
export interface AssessOptions { confirmNoChecks?: boolean; now?: number }

export type EngineMergeAssessment = { ok: true; method: "squash" | "merge" | "rebase" } | { ok: false; reason: EngineMergeReason };

/** The decision, from GitHub's answer and our row: no I/O. The order puts what makes the pull request a different one before what is only not ready yet. */
export function assessEngineUpdateMerge(f: Pick<EngineUpdateMergeFacts, "head" | "to">, s: EngineUpdateMergeState | null, opts: AssessOptions = {}): EngineMergeAssessment {
  if (s === null) return { ok: false, reason: "pr_changed" };
  if (s.merged || s.state === "MERGED") return { ok: false, reason: s.headSha === f.head ? "merged" : "pr_changed" };
  if (s.state !== "OPEN" || !s.sameRepository || s.headRef !== engineUpdateBranch(f.to) || s.headSha !== f.head || s.defaultBranch === null || s.baseRef !== s.defaultBranch) return { ok: false, reason: "pr_changed" };
  if (s.draft || s.mergeState === "DRAFT") return { ok: false, reason: "draft" };
  if (s.mergeable === "CONFLICTING" || s.mergeState === "DIRTY") return { ok: false, reason: "conflicts" };
  if (s.checks === "FAILURE" || s.checks === "ERROR") return { ok: false, reason: "checks_failed" };
  if (s.checks === "PENDING" || s.checks === "EXPECTED") return { ok: false, reason: "checks_pending" };
  if (s.checks === null) {
    // No checks on the head commit. Young: CI may not have registered yet, so wait. Old and still none: the repository runs no checks on it, which only a person's explicit confirmation lets through (never the automatic path, which passes no confirmation).
    const at = s.headCommittedAt === null ? Number.NaN : Date.parse(s.headCommittedAt);
    const now = opts.now ?? Date.now();
    if (!Number.isFinite(at) || now - at < NO_CHECKS_WAIT_MS) return { ok: false, reason: "checks_pending" };
    if (opts.confirmNoChecks !== true) return { ok: false, reason: "no_checks" };
  }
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

export type EngineMergeOutcome = { merged: true; already: boolean; sha: string; number: number } | { merged: false; reason: EngineMergeReason };

/**
 * The one code path of every merge of an engine update's pull request (the card's button, and the automatic merge of D#587 B): read, assess, then merge exactly that number at exactly that head with the
 * method assessed. `beforeMerge` runs after the assessment and before the call (the person's audit row); a throw from it stops the merge. GitHub's `changed` (409: the head moved) is `pr_changed`, and `blocked` (405) is `blocked`.
 */
export async function runEngineUpdateMerge(port: SetupInstallPort, f: EngineUpdateMergeFacts, beforeMerge: () => Promise<void>, opts: AssessOptions = {}): Promise<EngineMergeOutcome> {
  const seen = await github(() => port.engineUpdateMergeState({ repo: f.repo, number: f.number }));
  const verdict = assessEngineUpdateMerge(f, seen, opts);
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
  blocked: "GitHub will not merge the pull request yet",
  merge_method: "the repository allows no merge method the cloud may use",
  no_checks: "this repository runs no checks on the update",
};

export interface EngineUpdateMergeRead { pr: number | null; can_merge: boolean; reason: EngineMergeReason | null }

/** GET /api/v1/engine/repos/:id/update/merge. An owner or admin, on a session, reads whether the update's pull request can be merged from the card now. Only reads. */
export async function readEngineUpdateMerge(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string): Promise<RunnerHttpResponse> {
  const port = need(deps, repoId);
  const id = repoId.toLowerCase();
  const f = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can merge the engine update");
    return readAwaitingEngineUpdate(client, principal.accountId, id);
  });
  let body: EngineUpdateMergeRead;
  if (f === null) body = { pr: null, can_merge: false, reason: "not_waiting" };
  else {
    const seen = await github(() => port.engineUpdateMergeState({ repo: f.repo, number: f.number }));
    const verdict = assessEngineUpdateMerge(f, seen);
    body = { pr: f.number, can_merge: verdict.ok, reason: verdict.ok ? null : verdict.reason };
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

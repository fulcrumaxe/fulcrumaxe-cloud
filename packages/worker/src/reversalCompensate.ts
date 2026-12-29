import { createHash, randomUUID } from "node:crypto";
import { BOT_EMAIL, BOT_NAME, SANDBOX_RERUN_BRANCH_SCHEME, mergeQueue } from "@fx/pipeline";
import type { Pool, PoolClient } from "pg";
import { REVERSAL_KEY_PREFIX } from "@fx/core/src/work-items/automaticKeys.js";
import { BuildStateUnreadableError, compensate, createBuildStatePort, localOnlySql, createGitPort, planReversal, planWithoutBuild, readPersonManaged, sandboxRerunHasOwnBranch, type CompensateOutcome, type CompensateSubject, type PullsHttp, type RebuildPort, type ReversalPlan } from "@fx/receipts";
import { claimCompensation, finishCompensation, listDueCompensations, type ClaimedCompensation, type CompensationReason } from "@fx/db/src/reversalCompensation.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { resolveBuildIdentity } from "@fx/core/src/work-items/buildIdentity.js";
import { operatorVerdict, readOperatorFacts } from "@fx/core/src/work-items/operatorActions.js";
import { recordStage } from "@fx/core/src/work-items/recordStage.js";
import { isLegalStageTransition } from "@fx/core/src/work-items/stages.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { InstallationHttpError, type InstallationHttp, type InstallationHttpKind, type InstallationHttpTarget } from "@fx/github";
import { effectiveModeSql, insertRunEvent, sideOfMode } from "@fx/runner";

/**
 * D#7 DP7-2d: the worker step that carries out reversals. Called from the ask window tick on the RECEIPT pool. For each due row (0936's lister):
 *   1. claim it (0933's compare-and-set, so two workers ticking at once run it once);
 *   2. read what the reversal needs under the row's tenant, and release the connection;
 *   3. plan it again from where the build stands NOW (`planReversal`), and carry it out (`compensate`) with the real GitPort and the RebuildPort below.
 *      No database connection is held while GitHub is called: each port that reads takes its own short transaction;
 *   4. finish the row with the outcome's fixed code, then, after `done`, re-render the item's receipt block through the existing `receipt_block` writer.
 *
 * A row that fails with `tooling_error` is listed again at the next tick until the attempts cap; any other failure waits for a person (C26 undo paths).
 * Uninstalling the App ends the row `failed` with `no_installation` and writes no receipt block; an item whose repository row is gone ends `repo_gone`.
 *
 * The close and the webhook. Closing the original pull request makes GitHub send a pull_request.closed delivery, which would move the item to
 * `closed_unmerged`, from where Build again cannot start. While a re-run row is `running`, and after it is `done` for that pull request, the webhook and the
 * stale pull-request sweep leave the close to us (`reversalHoldsClose`), so the item ends at Needs a person with Build again filed in whichever order the
 * delivery and our move arrive. A refusal that costs nothing (the person may no longer start a build, or a run is live) is checked before anything is closed.
 *
 * The delivery can still arrive after a row has failed, and move the item to `closed_unmerged`. A close is recorded on the item's run before it is sent, and only a
 * pull request this row is recorded as closing lets its retry file the build from that stage: never one a person closed.
 *
 * Every line logged is one fixed code; no GitHub text, repository name, token or installation id is ever written.
 */

/** The two installation clients the web app opens for this step (apps/web/lib/github/reversalGit.ts). */
export interface ReversalGitOpeners {
  /** The pull-request client behind the local-only fence: the list of one head branch and the close of one pull request. */
  openPulls(target: { repoId: string; owner: string; name: string }): Promise<PullsHttp>;
  /** A client that reads one pull request and its commits (GET only is used). Never asked for a `runner_local` repository. */
  openCommits(target: { repoId: string; owner: string; name: string }): Promise<PullsHttp>;
  /** Our App's bot login on the repository, for the commits GitHub makes in its name. Absent or a failed read: those count as not ours. */
  appLogin?(repoId: string): Promise<string>;
  /** The installation opener `openRevertPullRequest` asks for its one revert client. */
  openRevert(kind: InstallationHttpKind, target: InstallationHttpTarget): Promise<InstallationHttp>;
}

export interface ReversalCompensateDeps {
  /** The receipt login's pool: it may call 0933's and 0936's definers. */
  pool: Pool;
  git: ReversalGitOpeners;
  warn: (line: string) => void;
  /** The receipt block writer's `refresh` (createReceiptBlockRefresher). Absent: no block is written. */
  refreshBlock?: (input: { accountId: string; workItemId: string }) => Promise<unknown>;
  now?: () => Date;
  limit?: number;
}

/** What a row ends with: compensate's outcome, whose codes the worker widens with the two only it can see (0936). */
type Outcome = Omit<CompensateOutcome, "reasonCode"> & { reasonCode: CompensationReason | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RowFacts {
  actor: string;
  receipt: { decisionType: string; createdAt: Date; reversalFreeUntil: Date | null };
  repo: { id: string; owner: string; name: string } | null;
  side: "runner" | "cloud";
  /** A cloud item only: false for a planned PR child whose build identity does not resolve for a start (C27 R4 case 2). */
  identityResolved: boolean;
  /** The item's code stays local: this cloud does not read its commits, so its pull request is never closed here. */
  localOnly: boolean;
}

async function readFacts(client: PoolClient, row: ClaimedCompensation): Promise<RowFacts | null> {
  const r = (await client.query<{ actor: string | null; decision_type: string; created_at: Date; reversal_free_until: Date | null }>(
    `SELECT rr.actor, o.decision_type, o.created_at, o.reversal_free_until FROM decision_receipts rr JOIN decision_receipts o ON o.id = rr.reverses_receipt_id
      WHERE rr.id = $1::uuid AND rr.account_id = $2::uuid`, [row.reversalReceiptId, row.accountId])).rows[0];
  if (!r) return null;
  const item = (await client.query<{ repo_id: string | null; owner: string | null; name: string | null; mode: string | null; local_only: boolean }>(
    `SELECT w.repo_id, r.gh_owner AS owner, r.gh_name AS name, ${effectiveModeSql("w", "r")} AS mode, ${localOnlySql("w", "r")} AS local_only
       FROM work_items w LEFT JOIN repos r ON r.id = w.repo_id AND r.account_id = w.account_id WHERE w.id = $1::uuid AND w.account_id = $2::uuid`,
    [row.workItemId, row.accountId])).rows[0];
  if (!item) return null;
  const repo = item.repo_id !== null && item.owner !== null && item.name !== null ? { id: item.repo_id, owner: item.owner, name: item.name } : null;
  const side = sideOfMode(item.mode);
  let identityResolved = true;
  if (side === "cloud") {
    const start = await resolveBuildIdentity(client, row.accountId, row.workItemId, "start");
    identityResolved = start.ok || !start.isChild;
  }
  return {
    actor: r.actor ?? "",
    receipt: { decisionType: r.decision_type, createdAt: new Date(r.created_at), reversalFreeUntil: r.reversal_free_until === null ? null : new Date(r.reversal_free_until) },
    repo,
    side,
    identityResolved,
    localOnly: item.local_only,
  };
}

type Json = Record<string, unknown>;
const at = (v: unknown, k: string): unknown => (v !== null && typeof v === "object" ? (v as Json)[k] : undefined);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * Whether one entry of a pull request's commit list is the platform's: the identity every build and fix prompt commits as (author AND committer), or a commit
 * GitHub made for our App (its branch update: signed by GitHub, our App the author). Anything else, an unknown author included, is not. The first test is only
 * two names anyone can set, so it protects a person's work from being closed by us and is never a permission for anything.
 */
export function isPlatformCommit(entry: Readonly<Record<string, unknown>>, appLogin: string | null): boolean {
  const commit = at(entry, "commit");
  const bot = (who: unknown): boolean => at(who, "name") === BOT_NAME && at(who, "email") === BOT_EMAIL;
  if (bot(at(commit, "author")) && bot(at(commit, "committer"))) return true;
  const verification = at(commit, "verification");
  return (
    appLogin !== null &&
    mergeQueue.platformRefreshIdentity(
      { authorLogin: text(at(at(entry, "author"), "login")), committerLogin: text(at(at(entry, "committer"), "login")), verified: at(verification, "verified") === true, verificationReason: text(at(verification, "reason")) ?? "" } as Parameters<typeof mergeQueue.platformRefreshIdentity>[0],
      appLogin,
    ).ok
  );
}

/** Where the item is, and why Build again would be refused once it is at Needs a person (null: it would not be). */
type Verdict = { stage: string | null; refusal: "refused" | "state_changed" | null };

/** The same table a click goes through (`operatorVerdict`), asked as of Needs a person, for the person who asked for the reversal. */
async function verdictFor(client: PoolClient, workItemId: string, accountId: string, userId: string, lock: boolean, ownClose: boolean): Promise<Verdict> {
  const role = (await client.query<{ role: string }>("SELECT role FROM account_members WHERE account_id = $1 AND user_id = $2", [accountId, userId])).rows[0]?.role ?? "none";
  const f = await readOperatorFacts(client, workItemId, role, lock);
  // `closed_unmerged` by our own close: the build is filed from Needs a person, reached through In progress (the two legal edges).
  const reachable = f !== null && (f.stage === "needs_human" || isLegalStageTransition(f.stage, "needs_human") || (ownClose && f.stage === "closed_unmerged"));
  if (f === null || !reachable) return { stage: f?.stage ?? null, refusal: "state_changed" };
  return { stage: f.stage, refusal: operatorVerdict("build_again", { ...f, stage: "needs_human", no_verdict_hold: false }).ok ? null : "refused" };
}

/**
 * The real RebuildPort, for one compensation row. In ONE transaction under the item's row lock (recordStage takes it too): the move to Needs a person on
 * the legal edge, then `advance_work_item` filed in the person's own name (`run_action_request` under `withTenant(..., userId)`), keyed on the row so a
 * retry files nothing twice. A refusal by the table still moves the item (its pull request is closed by then), so a person can press Build again.
 */
export function createRebuildPort(pool: Pool, compensationId: string, attempt: number): RebuildPort {
  return {
    async buildAgain({ accountId, workItemId, userId, closedOwnPullRequest }) {
      const r = await withTenant(pool, accountId, userId, async (client) => {
        await stillMine(client, compensationId, attempt);
        const v = await verdictFor(client, workItemId, accountId, userId, true, closedOwnPullRequest === true);
        if (v.refusal === "state_changed") return { ok: false as const, code: v.refusal };
        // Its own `sourceRef` after a close delivery: an earlier attempt may already have recorded this row's move to Needs a person, which would be taken as a repeat.
        const move = { workItemId, at: new Date(), source: "control_plane" as const, sourceRef: v.stage === "closed_unmerged" ? `reversal:${compensationId}:${randomUUID()}` : `reversal:${compensationId}` };
        if (v.stage === "closed_unmerged") await recordStage(client, { ...move, toStage: "in_progress" });
        if (v.stage !== "needs_human") await recordStage(client, { ...move, toStage: "needs_human" });
        if (v.refusal !== null) return { ok: false as const, code: v.refusal };
        const hash = createHash("sha256").update(`advance_work_item:${workItemId.toLowerCase()}`).digest("hex");
        const filed = (await client.query<{ action_id: string; replayed: boolean }>("SELECT action_id, replayed FROM run_action_request($1, $2, $3, $4)", ["advance_work_item", workItemId, `${REVERSAL_KEY_PREFIX}${compensationId}`, hash])).rows[0]!;
        // Filed by this step, possibly long after the person asked for the reversal: it is not a press that ends a later "stop" (migration 1239).
        if (!filed.replayed) await client.query("SELECT run_action_mark_automatic($1::uuid)", [filed.action_id]);
        return { ok: true as const, runActionId: filed.action_id };
      });
      if (r.ok) void markWorkPending("run-action-sweep");
      return r;
    },
  };
}

/** The platform's run event written when GitHub refused the close: it did not happen. */
export const CLOSE_REFUSED_EVENT = "reversal.close_refused";

/** The row is no longer this attempt's: it was taken for stopped and claimed again, or ended. */
class ClaimLostError extends Error {}

/** Every write an attempt makes is made only while the row is still its own (1237). */
async function stillMine(client: PoolClient, rowId: string, attempt: number): Promise<void> {
  const r = await client.query("SELECT 1 FROM reversal_compensations WHERE id = $1::uuid AND state = 'running' AND attempts = $2", [rowId, attempt]);
  if (r.rows.length === 0) throw new ClaimLostError("the reversal row was claimed again");
}

/** The platform's run event written before a reversal sends a close: the reversal row's id, the pull request and the head it is closed at. */
export const CLOSE_SENT_EVENT = "reversal.close_sent";

/** Writes a close record on the item's newest executor run. With no run to write it on this throws, and nothing is sent. */
async function recordClose(client: PoolClient, row: ClaimedCompensation, kind: string, number: number, headSha: string): Promise<void> {
  await stillMine(client, row.id, row.attempts);
  const run = (await client.query<{ id: string }>("SELECT id FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND role = 'executor' ORDER BY created_at DESC, id DESC LIMIT 1", [row.accountId, row.workItemId])).rows[0];
  if (!run) throw new Error("no run to record the close on");
  await insertRunEvent(client, row.accountId, run.id, kind, { reversal_id: row.id, pr_number: number, head_sha: headSha });
}

/**
 * The pull request an earlier attempt of this row asked GitHub to close, or null. The row's `pr_number` alone is not enough: a row written before the event existed
 * can name a number that was never sent. The event alone is not enough either: a close GitHub refused leaves the row without the number. `runner_seq IS NULL`: a
 * runner's own events carry one, so a runner cannot write this.
 */
async function readCloseAsked(client: PoolClient, rowId: string): Promise<SentBefore | null> {
  const r = (await client.query<{ kind: string; pr_number: string; head_sha: string }>(
    `SELECT e.kind, e.payload->>'pr_number' AS pr_number, e.payload->>'head_sha' AS head_sha
       FROM reversal_compensations c
       JOIN agent_runs r ON r.account_id = c.account_id AND r.work_item_id = c.work_item_id
       JOIN run_events e ON e.account_id = r.account_id AND e.run_id = r.id AND e.kind IN ($2, $3) AND e.runner_seq IS NULL
        AND e.payload->>'reversal_id' = c.id::text AND (c.pr_number IS NULL OR e.payload->>'pr_number' = c.pr_number::text)
      WHERE c.id = $1::uuid ORDER BY e.created_at DESC, e.seq DESC LIMIT 1`, [rowId, CLOSE_SENT_EVENT, CLOSE_REFUSED_EVENT])).rows[0];
  return r && r.kind === CLOSE_SENT_EVENT ? { number: Number(r.pr_number), headSha: r.head_sha } : null;
}

/**
 * What has happened to the item since this reversal was asked for that its stage and pull request do not show: another reversal of it was carried out (its build may not
 * have started yet, so this one would file a second), or a person stopped it (filing a build lifts a stop). `actorRole` is the asking person's role now.
 */
async function readSince(client: PoolClient, row: ClaimedCompensation, actor: string): Promise<{ moved: boolean; actorRole: string }> {
  const moved = (await client.query<{ moved: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM reversal_compensations o WHERE o.account_id = c.account_id AND o.work_item_id = c.work_item_id AND o.id <> c.id
                      AND o.state = 'done' AND o.kind NOT IN ('none_before_build', 'refused', 'unavailable') AND o.updated_at > c.created_at)
         OR EXISTS (SELECT 1 FROM work_items w WHERE w.account_id = c.account_id AND w.id = c.work_item_id AND w.halted_at > c.created_at) AS moved
       FROM reversal_compensations c WHERE c.id = $1::uuid`, [row.id])).rows[0]?.moved === true;
  const actorRole = UUID.test(actor) ? ((await client.query<{ role: string }>("SELECT role FROM account_members WHERE account_id = $1 AND user_id = $2", [row.accountId, actor])).rows[0]?.role ?? "none") : "policy";
  return { moved, actorRole };
}

type SentBefore = { number: number; headSha: string };

/** Whether this re-run's build request is filed already, and whether any build of the item started after the reversal was asked for. */
async function readFiled(client: PoolClient, row: ClaimedCompensation): Promise<{ runActionId: string | null; builtSince: boolean }> {
  const r = (await client.query<{ run_action_id: string | null; built_since: boolean }>(
    `SELECT (SELECT q.id FROM run_action_requests q WHERE q.account_id = c.account_id AND q.target_id = c.work_item_id AND q.kind = 'advance_work_item' AND q.idempotency_key = 'reversal:' || c.id::text LIMIT 1) AS run_action_id,
            EXISTS (SELECT 1 FROM agent_runs a WHERE a.account_id = c.account_id AND a.work_item_id = c.work_item_id AND a.role = 'executor' AND a.created_at > c.created_at) AS built_since
       FROM reversal_compensations c WHERE c.id = $1::uuid`, [row.id])).rows[0];
  return { runActionId: r?.run_action_id ?? null, builtSince: r?.built_since === true };
}

/** One claimed row, start to finish. Never throws. */
async function runRow(deps: ReversalCompensateDeps, row: ClaimedCompensation, sentBefore: SentBefore | null, now: () => Date): Promise<Outcome> {
  const { pool } = deps;
  // A row that already asked for a close keeps saying so, whatever this attempt ends with.
  const earlier = sentBefore?.number ?? null;
  const failed = (reasonCode: CompensationReason): Outcome => ({ kind: row.kind, state: "failed", reasonCode, prNumber: earlier, runActionId: null });
  const facts = await withTenant(pool, row.accountId, (c) => readFacts(c, row));
  if (facts === null) return failed("state_changed");
  if (row.kind === "rerun") {
    const done = await withTenant(pool, row.accountId, (c) => readFiled(c, row));
    // This reversal's build is already asked for: an earlier attempt did everything and stopped before ending the row. Nothing is read from GitHub or touched.
    if (done.runActionId !== null) return { kind: row.kind, state: "done", reasonCode: null, prNumber: earlier, runActionId: done.runActionId };
    // An automatic retry plans from the item as it stands, so after a newer build it would close that build's pull request, with nobody asking.
    if (row.attempts > 1 && done.builtSince) return failed("built_since");
  }
  if (facts.repo === null) return failed("repo_gone");
  let plan: ReversalPlan | null = planWithoutBuild(facts.receipt, now);
  let blocked = false;
  if (plan === null) {
    try {
      const state = await createBuildStatePort(pool).stateOf(row.accountId, row.workItemId);
      blocked = state.publishBlocked === true;
      plan = planReversal(facts.receipt, state, now);
    } catch (err) {
      // fx-swallow-ok: no pull request that is surely the item's own, so nothing is done to any; the row says so with its fixed code
      if (err instanceof BuildStateUnreadableError) return failed("state_changed");
      throw err;
    }
  }
  // A retry checks what a new reversal checks, against the item as it stands now. Everything here is before anything is closed, filed or opened. A plan that needs no
  // build state (the free window) acts on nothing, so it passes.
  if (planWithoutBuild(facts.receipt, now) === null) {
    if (blocked && "pr" in plan) return failed("rerun_would_overwrite_branch");
    // Read again here: the repository can have changed since the person asked.
    if (facts.localOnly && plan.kind === "rerun" && plan.pr !== null) return failed("local_only");
    // The stage now calls for something else than this row was asked to do (merged since, or back before the build): its words would be untrue of that.
    if (plan.kind !== row.kind) return failed("state_changed");
    const since = await withTenant(pool, row.accountId, (c) => readSince(c, row, facts.actor));
    if (since.moved) return failed("state_changed");
    // A re-run asks this of the person again below (`verdictFor`); a revert has no other check of it.
    if (plan.kind !== "rerun" && !["owner", "admin", "policy"].includes(since.actorRole)) return failed("state_changed");
  }
  // The close an earlier attempt sent is this one's only when it was of this pull request at this head.
  const pr = "pr" in plan ? plan.pr : null;
  const closeAsked = sentBefore !== null && pr?.number === sentBefore.number && pr.headSha === sentBefore.headSha ? sentBefore.number : null;
  // The branch of the very read that named the number.
  const branch = ("pr" in plan ? plan.pr?.branch : undefined) ?? null;
  const subject: CompensateSubject = { accountId: row.accountId, workItemId: row.workItemId, repo: `${facts.repo.owner}/${facts.repo.name}`, side: facts.side, actor: facts.actor, rerunBranch: { scheme: SANDBOX_RERUN_BRANCH_SCHEME, identityResolved: facts.identityResolved }, closeAsked };
  // Refuse before anything is closed when Build again could not be filed anyway (compensate itself refuses a cloud item without its own branch and a policy actor first).
  if (plan.kind === "rerun" && (facts.side === "runner" || sandboxRerunHasOwnBranch(subject.rerunBranch)) && UUID.test(facts.actor)) {
    const v = await withTenant(pool, row.accountId, facts.actor, (c) => verdictFor(c, row.workItemId, row.accountId, facts.actor, false, closeAsked !== null));
    if (v.refusal !== null) return failed(v.refusal === "refused" ? "rerun_refused" : "state_changed");
  }
  // The installation is gone when an opener says so; the GitPort turns that into `unavailable`, so it is noted here and named on the row.
  let gone = false;
  const watch = <T>(open: () => Promise<T>): Promise<T> =>
    open().catch((err: unknown) => {
      if (err instanceof InstallationHttpError && err.reason === "no_installation") gone = true;
      throw err;
    });
  const repo = facts.repo;
  // Only a re-run closes a pull request. A login that cannot be read makes GitHub's own commits for our App count as not ours, which only refuses.
  const appLogin = plan.kind !== "rerun" ? null : await (deps.git.appLogin?.(repo.id) ?? Promise.resolve(null)).then((l) => l?.trim() || null, () => null);
  const git = createGitPort({
    repo,
    branch,
    openPulls: () => watch(() => deps.git.openPulls({ repoId: repo.id, owner: repo.owner, name: repo.name })),
    openRevert: (kind, target) => watch(() => deps.git.openRevert(kind, target)),
    personManaged: () => withTenant(pool, row.accountId, (c) => readPersonManaged(c, row.accountId, row.workItemId)),
    // Code that stays local is refused above; should a close be reached anyway, the commits cannot be read and nothing is closed.
    commits: { open: () => (facts.localOnly ? Promise.reject(new Error("local only")) : watch(() => deps.git.openCommits({ repoId: repo.id, owner: repo.owner, name: repo.name }))), isOwn: (c) => isPlatformCommit(c, appLogin) },
    closeIntent: async (number, headSha) => {
      await withTenant(pool, row.accountId, (c) => recordClose(c, row, CLOSE_SENT_EVENT, number, headSha));
    },
    closeRefused: async (number, headSha) => {
      await withTenant(pool, row.accountId, (c) => recordClose(c, row, CLOSE_REFUSED_EVENT, number, headSha));
    },
    // A first claim is a person's own press (the reversal, or Try again, which starts the count over). A later one is the tick retrying on its own. Once a close has
    // been asked for, answered or not, it never sends one again for a pull request it finds open: a person may have opened it again.
    ...(row.attempts > 1 && sentBefore !== null ? { leaveOpen: sentBefore.number } : {}),
  });
  const out = await compensate(plan, subject, { git, rebuild: createRebuildPort(pool, row.id, row.attempts) });
  if (out.state !== "failed") return out;
  return { ...out, prNumber: out.prNumber ?? earlier, ...(gone ? { reasonCode: "no_installation" as const } : {}) };
}

/** One pass: every due row, each claimed, carried out and finished. Never throws; counts and fixed lines only. */
export async function runReversalCompensations(deps: ReversalCompensateDeps): Promise<{ done: number; failed: number }> {
  const now = deps.now ?? (() => new Date());
  const counts = { done: 0, failed: 0 };
  let ids: string[];
  try {
    ids = await listDueCompensations(deps.pool, deps.limit);
  } catch {
    // fx-swallow-ok: a lost pass; the rows stay due and the next tick lists them again
    deps.warn(JSON.stringify({ event: "reversal.compensation_list_failed" }));
    return counts;
  }
  for (const id of ids) {
    let row: ClaimedCompensation | null;
    try {
      row = await claimCompensation(deps.pool, id);
    } catch {
      // fx-swallow-ok: not claimed, so nothing ran; the row stays due
      deps.warn(JSON.stringify({ event: "reversal.compensation_claim_failed" }));
      continue;
    }
    if (row === null) continue;
    let out: Outcome;
    let sentBefore: SentBefore | null = null;
    try {
      // The pull request an earlier attempt of a re-run asked GitHub to close (claim and retry both keep the row's number).
      if (row.kind === "rerun") sentBefore = await withTenant(deps.pool, row.accountId, (c) => readCloseAsked(c, row!.id));
      out = await runRow(deps, row, sentBefore, now);
    } catch {
      // fx-swallow-ok: a read that failed is tooling_error on the row (retried at the next tick, up to the cap); its text can carry request details
      out = { kind: row.kind, state: "failed", reasonCode: "tooling_error", prNumber: sentBefore?.number ?? null, runActionId: null };
    }
    try {
      const kept = await finishCompensation(deps.pool, row.id, { state: out.state, reasonCode: out.reasonCode, prNumber: out.prNumber, runActionId: out.runActionId }, row.attempts);
      // Claimed again while this attempt was still at work: the row is the other one's to end.
      if (!kept) continue;
    } catch {
      // fx-swallow-ok: the row stays running and is not listed again; the line names the code only
      deps.warn(JSON.stringify({ event: "reversal.compensation_finish_failed" }));
      continue;
    }
    counts[out.state] += 1;
    deps.warn(JSON.stringify({ event: "reversal.compensation", state: out.state, reason: out.reasonCode }));
    if (out.state === "done" && deps.refreshBlock) await deps.refreshBlock({ accountId: row.accountId, workItemId: row.workItemId }).catch(() => undefined);
  }
  return counts;
}

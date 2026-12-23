import type { Pool, PoolClient } from "pg";
import { restackScript } from "@fulcrumaxe/runner-protocol/restackBase";
import { withTenant } from "@fx/db/src/withTenant.js";
import { readStackParentForRead } from "@fx/core/src/work-items/stackParentPublish.js";
import { retryTransientRead } from "@fx/core/src/github/transientRead.js";
import { BASE_FIX_OWED, MAX_RESTACKS, PUBLISH_ATTEMPT_LIMIT, readPlanePush, RESTACK_EVENT, readRestackFailed, RESTACK_CLEARED_EVENT, RESTACK_CURES, RESTACK_FAILED_EVENT, restackBlock } from "@fx/core/src/repos/planePushRecord.js";
import { TERMINAL_WORK_ITEM_STAGES } from "@fx/core/src/work-items/stages.js";
import { resolveBuildIdentity } from "@fx/core/src/work-items/buildIdentity.js";
import { checkoutBranchCommand, decideStackStart, parentReadInput } from "@fx/pipeline";
import { claimHeldRestack, returnHeldRestack } from "@fx/core/src/work-items/restackHold.js";
import { insertRunEvent } from "@fx/runner";
import type { FixRoundHeadPorts } from "./fixRoundHeads.js";

/**
 * Restack: a piece whose stack parent merged can hold an older version of the parent than the default branch does (the public pull request was corrected before it merged, or the parent moved after the piece last took it
 * in). Its publish is then refused. The cure is one merge commit on the piece's own branch: parents the piece's head and the default branch, tree the piece's own changes laid on the default branch. The publish hook
 * recomputes that tree (packages/runner planePublish/hook.ts). The commit is made by an ordinary sandbox fix round with the exact commands below: the publish sandbox can only read the private repository, and is not
 * given more. A piece gets one restack commit in its life; after it the default branch comes in through an ordinary merge.
 *
 * States, all of them only while the piece's push stands refused for something a restack cures. Waiting: the parent merged but the private default branch does not hold it yet (that arrives with a push of its own):
 * no round and no automatic publish. Due: no round has moved the branch and fewer than two were started. Started: `plane.restack` on the round's run, naming the parent commit and the branch head it started from. Over:
 * the branch has moved from such a head (whatever that run's status), or two rounds left it where it was; the publish refusal and its sentence stand.
 * Owed with nobody pressing: after a refused publish (the driver starts it), and when the default branch is pushed while a piece is refused (`wakeRestacks`): the merged parent reaches the private default branch only
 * with a push of its own, after the public merge, so that push is the moment the piece can take it in.
 */
export { MAX_RESTACKS, RESTACK_EVENT };
/** The push row's code while the merged parent is not on the private default branch yet. */
export const RESTACK_WAITING = "parent_not_on_default";
export { RESTACK_CURES };

type Who = { accountId: string; workItemId: string };
type Repo = { id: string; owner: string; name: string };
const SHA = /^[0-9a-f]{40}$/;

/**
 * A swallowed failure as words that may go in a log: the error's class and, when it carries a fixed one, its code or reason. Never its message, which can hold a repository name or a token; a code is taken only when it
 * is letters and underscores (our reasons, Node's codes) or a five-character database state.
 */
function failureWords(err: unknown): { error: string; code?: string } {
  const e = (typeof err === "object" && err !== null ? err : {}) as { name?: unknown; reason?: unknown; code?: unknown };
  const word = (v: unknown): v is string => typeof v === "string" && (/^[A-Za-z_]{1,60}$/.test(v) || /^[0-9A-Z]{5}$/.test(v));
  const error = word(e.name) ? e.name : typeof err;
  const code = [e.reason, e.code].find(word);
  return code === undefined ? { error } : { error, code };
}

/**
 * The card's note that a move failed (read by `readPublicChange`): one event when it starts failing, one when a later look gets through, on the item's newest executor run. A push that succeeds ends it too, as
 * the card shows it only while the push stands refused. Its own failure is logged and changes nothing else.
 */
async function noteRestackFailed(pool: Pool, who: Who, failed: boolean): Promise<void> {
  try {
    await withTenant(pool, who.accountId, async (c) => {
      const run = (await c.query<{ id: string }>("SELECT id FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND role = 'executor' ORDER BY created_at DESC, id LIMIT 1", [who.accountId, who.workItemId])).rows[0];
      if (run === undefined || (await readRestackFailed(c, who.accountId, who.workItemId)) === failed) return;
      await insertRunEvent(c, who.accountId, run.id, failed ? RESTACK_FAILED_EVENT : RESTACK_CLEARED_EVENT, {});
    });
  } catch (err) {
    // fx-swallow-ok: the card keeps what it said; only fixed words are logged
    console.warn(JSON.stringify({ event: "plane.restack_note_failed", work_item_id: who.workItemId, ...failureWords(err) }));
  }
}

/** Restack rounds of this item, newest first: the parent commit each was for, the branch head it started from, and its run's status. */
async function readRestacks(client: PoolClient, who: Who): Promise<Array<{ parentHead: string; start: string | null; status: string }>> {
  const { rows } = await client.query<{ parentHead: string; start: string | null; status: string }>(
    `SELECT e.payload->>'parent_head' AS "parentHead", e.payload->>'head' AS start, r.status FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
      WHERE e.account_id = $1 AND r.work_item_id = $2 AND e.kind = $3 ORDER BY r.created_at DESC, r.id`,
    [who.accountId, who.workItemId, RESTACK_EVENT],
  );
  return rows;
}

/** The parent commit the publish compares a restacked piece against: the one its newest restack round was told. Null when the piece was never restacked. */
export async function restackedParentHead(client: PoolClient, who: Who): Promise<string | null> {
  return (await readRestacks(client, who))[0]?.parentHead ?? null;
}

export interface RestackDue {
  parentHead: string;
}

/**
 * Whether a restack is due. The piece's push stands refused for something a restack cures; it has a stack parent that merged into the default branch (asked of GitHub); the parent's last commit can be read; fewer than
 * two rounds that ran were started; the piece's branch is still at the head each of them started from (a round that pushed anything counts, however its run ended); and the private default branch holds the parent's
 * work. "waiting": all but that last one, which includes an answer that cannot be read. The parent's private branch is preferred over the last commit the platform published: commits added by hand before the merge are
 * the parent's too.
 */
export async function restackState(pool: Pool, ports: FixRoundHeadPorts | null | undefined, who: Who, repo: Repo, told: { over?: boolean } = {}): Promise<RestackDue | "waiting" | null> {
  if (!ports?.stackBase || !ports.privateHead || !ports.retargetToDefault || !ports.holdsParent) return null;
  // What was being read when something threw, for the log.
  let step = "read_records";
  // Set once GitHub said the parent merged: from there on a stop is a move that failed, and the card says so.
  let parentMerged = false;
  try {
    const rows = await withTenant(pool, who.accountId, async (c) => {
      const mine = await readPlanePush(c, who.accountId, who.workItemId);
      if (mine === null || mine.state !== "refused" || !RESTACK_CURES.includes(mine.code ?? "") || mine.managedByPersonAt !== null) return null;
      const parent = await readStackParentForRead(c, who.accountId, who.workItemId);
      if (parent === null || (parent.prNumber === null && parent.publicPr === null)) return null;
      const identity = await resolveBuildIdentity(c, who.accountId, parent.parentId, "observe");
      const own = await resolveBuildIdentity(c, who.accountId, who.workItemId, "observe");
      return { parent, branch: identity.ok ? identity.identity.branch : null, ownBranch: own.ok ? own.identity.branch : null, published: (await readPlanePush(c, who.accountId, parent.parentId))?.sourceHead ?? null, restacks: await readRestacks(c, who) };
    });
    if (rows === null) return null;
    // A run that a spending limit or a cancel stopped before it did anything does not use one of the two; what it pushed still counts, below.
    // No round is left, or one has moved the branch: a failed move noted earlier is over too.
    const over = async (): Promise<null> => ((told.over = true), await noteRestackFailed(pool, who, false), null);
    if (rows.restacks.filter((r) => r.status !== "refused_spend" && r.status !== "cancelled").length >= MAX_RESTACKS) return over();
    if (rows.restacks.length > 0) {
      step = "read_piece_branch";
      const live = rows.ownBranch === null ? null : await ports.privateHead({ repo, branch: rows.ownBranch });
      if (live === null) return null;
      if (rows.restacks.some((r) => r.start !== live)) return over();
    }
    const stackBase = ports.stackBase;
    step = "read_parent";
    const decided = decideStackStart(await retryTransientRead(() => stackBase.readParent(parentReadInput(who.accountId, repo, rows.parent))));
    if (!decided.ok || decided.base !== null) return null;
    parentMerged = true;
    step = "read_parent_branch";
    const parentHead = (rows.branch === null ? null : await ports.privateHead({ repo, branch: rows.branch })) ?? rows.published;
    if (parentHead === null || !SHA.test(parentHead)) {
      console.warn(JSON.stringify({ event: "plane.restack_unavailable", work_item_id: who.workItemId, step: "read_published_commit", error: "missing" }));
      await noteRestackFailed(pool, who, true);
      return null;
    }
    step = "read_default_branch";
    const holds = await ports.holdsParent({ repo, parentHead }).catch((err: unknown) => {
      // fx-swallow-ok: an unreadable or cut-short answer is "not yet", so nothing merges the default branch in meanwhile
      console.warn(JSON.stringify({ event: "plane.restack_unavailable", work_item_id: who.workItemId, step, ...failureWords(err) }));
      return false;
    });
    await noteRestackFailed(pool, who, false);
    if (!holds) return "waiting";
    return { parentHead };
  } catch (err) {
    // fx-swallow-ok: the cause can carry a repository name or a token; no restack is planned, and the round or the refusal goes on as it did without one
    console.warn(JSON.stringify({ event: "plane.restack_unavailable", work_item_id: who.workItemId, step, ...failureWords(err) }));
    if (parentMerged) await noteRestackFailed(pool, who, true);
    return null;
  }
}

/** For a push refused for something a restack cures, while the merged parent is not on the default branch yet: writes the waiting code on the push row, so the card says so. True when waiting. */
export async function markRestackWaiting(pool: Pool, ports: FixRoundHeadPorts | null | undefined, who: Who, repo: Repo): Promise<boolean> {
  if ((await restackState(pool, ports, who, repo)) !== "waiting") return false;
  await withTenant(pool, who.accountId, (c) => c.query("UPDATE plane_pushes SET code = $3 WHERE account_id = $1 AND work_item_id = $2 AND state = 'refused' AND code = ANY($4::text[])", [who.accountId, who.workItemId, RESTACK_WAITING, RESTACK_CURES]));
  return true;
}

export async function restackDue(pool: Pool, ports: FixRoundHeadPorts | null | undefined, who: Who, repo: Repo, told: { over?: boolean } = {}): Promise<RestackDue | null> {
  const state = await restackState(pool, ports, who, repo, told);
  return state === "waiting" ? null : state;
}

/** What the restack round is told: fixed text, the branch name and commit ids. */
export function restackNote(branch: string, baseRef: string, baseSha: string, headSha: string, parentHead: string): string {
  return [
    `Note: the pull request this change was stacked on has merged into ${baseRef}, and this branch still holds an older version of it. Before anything else in this round, move this change onto ${baseRef} with exactly the commands below. Do not run git merge, rebase or reset for it: the change cannot be published if this commit is made any other way.`,
    `Bring your checkout to the branch at commit ${headSha} with the full history of both branches: ${checkoutBranchCommand(branch, baseRef, headSha, true)}`,
    ["```sh", restackScript(parentHead, baseSha), "```"].join("\n"),
    "If it prints a line starting STOP, stop and change nothing, and report that line.",
    `If any file it conflicted in now holds conflict markers (git grep -nE '^(<<<<<<<|=======|>>>>>>>)'), resolve those files only, keeping what is on ${baseRef} and what this change does, remove every marker line, then git add them and git commit --amend --no-edit. Change no other file in that commit. Make any other change of this round in later commits.`,
    `If the merged work of the pull request this change was stacked on is not in commit ${baseSha}, stop and change nothing.`,
    `Never merge the old branch of that pull request again. Run the checks, and push the branch as a plain fast-forward. Never rebase, squash or force-push.`,
  ].join("\n");
}

/** Owes one restack round on an executor run of the item, once; true when this call recorded it. The driver's merge round spends it. */
export async function oweRestack(pool: Pool, who: Who, runId: string): Promise<boolean> {
  return withTenant(pool, who.accountId, async (c) => {
    // Serialised on the run's row, so two deliveries at once record it once.
    await c.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND id = $2 FOR UPDATE", [who.accountId, runId]);
    const owed = await c.query("SELECT 1 FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 LIMIT 1", [who.accountId, runId, BASE_FIX_OWED]);
    if (owed.rows.length > 0) return false;
    await insertRunEvent(c, who.accountId, runId, BASE_FIX_OWED, {});
    return true;
  });
}

/** After a first publish refused for something a restack cures: owes the round when one is due and a push attempt is left to publish it. */
export async function oweRestackAfterRefusal(pool: Pool, ports: FixRoundHeadPorts | null | undefined, who: Who, repo: Repo, runId: string): Promise<void> {
  if (await markRestackWaiting(pool, ports, who, repo)) return;
  const push = await withTenant(pool, who.accountId, (c) => readPlanePush(c, who.accountId, who.workItemId));
  if (push === null || push.state !== "refused" || !RESTACK_CURES.includes(push.code ?? "")) return;
  const attempts = await withTenant(pool, who.accountId, async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM plane_push_attempts WHERE account_id = $1 AND plane_push_id = $2 AND kind = 'push'", [who.accountId, push.id])).rows[0]!.n);
  if (attempts >= PUBLISH_ATTEMPT_LIMIT || (await restackDue(pool, ports, who, repo)) === null) return;
  await oweRestack(pool, who, runId);
}

/** What a wake learnt besides its yes or no. `ended`: it will not start however often it is asked again. */
export interface RestackWakeTold {
  step: string;
  ended?: "approval" | "no_round" | "attempts" | "other";
}

export interface RestackWakeDeps {
  startAdvance: ((input: { accountId: string; userId: string; workItemId: string; actionId: string; haltEpoch: number }) => Promise<unknown>) | null;
  /** The item's standing approval, or why it has none (the sibling wake's own gate). */
  approval(client: PoolClient, accountId: string, workItemId: string): Promise<{ skip: string } | { approval: { id: string; userId: string }; haltEpoch: number }>;
}

/**
 * Starts the restack owed to a piece whose publish was refused, with nobody pressing. Nothing for a piece that is closed, halted or has a run going, one with no push attempt left, or one already asked for this
 * parent commit and this attempt number. `pressed`: a person asked ("Try the push again"), so an owed round that never started is started again.
 * A held start (restackHold.ts) is claimed before it is started, so it is started once; `held`: the caller is the pass that starts held ones, which starts nothing it did not claim.
 */
export async function wakeRestack(pool: Pool, ports: FixRoundHeadPorts | null | undefined, deps: RestackWakeDeps, who: Who, pressed = false, at: RestackWakeTold = { step: "" }, held = false): Promise<boolean> {
  at.step = "read_piece";
  const found = await withTenant(pool, who.accountId, async (c) => {
    const { rows } = await c.query<{ repo_id: string; owner: string; name: string; run_id: string | null; live: boolean; halted: boolean; stage: string; attempts: number; push_id: string }>(
      `SELECT r.id AS repo_id, r.gh_owner AS owner, r.gh_name AS name, w.stage, w.halted_at IS NOT NULL AS halted, p.id AS push_id,
              EXISTS (SELECT 1 FROM agent_runs x WHERE x.account_id = w.account_id AND x.work_item_id = w.id AND x.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled')) AS live,
              (SELECT x.id FROM agent_runs x WHERE x.account_id = w.account_id AND x.work_item_id = w.id AND x.role = 'executor' AND x.status NOT IN ('refused_spend', 'cancelled') ORDER BY x.created_at DESC, x.id LIMIT 1) AS run_id,
              (SELECT count(*)::int FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') AS attempts
         FROM work_items w
         JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id
         JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id
        WHERE w.account_id = $1 AND w.id = $2 AND w.stack_parent_id IS NOT NULL AND p.state = 'refused' AND p.code = ANY($3::text[]) AND p.managed_by_person_at IS NULL
        ORDER BY p.created_at DESC, p.id LIMIT 1`,
      [who.accountId, who.workItemId, RESTACK_CURES],
    );
    return rows[0];
  });
  if (!found || found.live || found.run_id === null) return false;
  const block = restackBlock({ stage: found.stage, halted: found.halted, managedByPerson: false, pushAttempts: found.attempts });
  if (block !== null) at.ended = block === "attempts" ? "attempts" : "other";
  if (block !== null || deps.startAdvance === null) return false;
  at.step = "check_due";
  // Read before the look below, which unsays it: a start that failed had already owed its round, so only this lets the next push of the default branch start it again, as the card says.
  const failedBefore = await withTenant(pool, who.accountId, (c) => readRestackFailed(c, who.accountId, who.workItemId));
  const repo = { id: found.repo_id, owner: found.owner, name: found.name };
  const told: { over?: boolean } = {};
  const due = await restackDue(pool, ports, who, repo, told);
  if (due === null) {
    if (told.over) at.ended = "no_round";
    return false;
  }
  at.step = "read_approval";
  const approved = await withTenant(pool, who.accountId, (c) => deps.approval(c, who.accountId, who.workItemId));
  if ("skip" in approved) {
    at.ended = "approval";
    return false;
  }
  at.step = "record_owed";
  let claimed = false;
  try {
    if (!(await oweRestack(pool, who, found.run_id)) && !pressed && !failedBefore) return false;
    at.step = "claim_held";
    claimed = await withTenant(pool, who.accountId, (c) => claimHeldRestack(c, who.accountId, who.workItemId, insertRunEvent));
    if (held && !claimed) return false;
    at.step = "start_advance";
    await deps.startAdvance({ accountId: who.accountId, userId: approved.approval.userId, workItemId: who.workItemId, actionId: approved.approval.id, haltEpoch: approved.haltEpoch });
  } catch (err) {
    // The claim is given back, so the pass tries this held start again.
    if (claimed) await withTenant(pool, who.accountId, (c) => returnHeldRestack(c, who.accountId, who.workItemId, insertRunEvent));
    await noteRestackFailed(pool, who, true);
    throw err;
  }
  console.info(JSON.stringify({ event: "plane.restack_started", work_item_id: who.workItemId }));
  return true;
}

/** The default branch was pushed: a refused piece of this repository whose parent merged can now take the merged work in. Each piece on its own. */
export async function wakeRestacks(pool: Pool, ports: FixRoundHeadPorts | null | undefined, deps: RestackWakeDeps, input: { accountId: string; repoId: string }): Promise<number> {
  const { rows } = await withTenant(pool, input.accountId, (c) =>
    c.query<{ id: string }>(
      `SELECT DISTINCT w.id FROM work_items w JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id
        WHERE w.account_id = $1 AND w.repo_id = $2 AND w.stack_parent_id IS NOT NULL AND p.state = 'refused' AND p.code = ANY($3::text[])
          -- Pieces that could not be started are left out before the limit, so they never crowd out one that can.
          AND w.halted_at IS NULL AND w.stage <> ALL($4::text[]) AND p.managed_by_person_at IS NULL
          AND (SELECT count(*) FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') < $5
          AND NOT EXISTS (SELECT 1 FROM agent_runs x WHERE x.account_id = w.account_id AND x.work_item_id = w.id AND x.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))
        ORDER BY w.id LIMIT 10`,
      [input.accountId, input.repoId, RESTACK_CURES, TERMINAL_WORK_ITEM_STAGES, PUBLISH_ATTEMPT_LIMIT],
    ),
  );
  let started = 0;
  for (const row of rows) {
    const at = { step: "" };
    try {
      if (await wakeRestack(pool, ports, deps, { accountId: input.accountId, workItemId: row.id }, false, at)) started++;
    } catch (err) {
      // fx-swallow-ok: the piece keeps its refusal and its "Try the push again"
      console.warn(JSON.stringify({ event: "plane.restack_wake_failed", work_item_id: row.id, step: at.step, ...failureWords(err) }));
    }
  }
  return started;
}

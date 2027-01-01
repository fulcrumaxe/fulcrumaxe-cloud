import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import type { BranchSyncOutcome } from "@fx/github";
import type { StackBasePort } from "@fx/pipeline";
import { PUBLIC_BRANCH_MOVED, PUBLIC_HEAD_UNAVAILABLE, readPlanePush, type BranchHeadPort } from "@fx/core/src/repos/planePushRecord.js";
import { clearBranchPushedByPerson, clearReplaceAuthorization, raiseBranchPushedByPerson } from "@fx/core/src/setup-requests/branchPushed.js";

/**
 * FIXROUND-REFRESH-HEAD: what a fix round checks on GitHub before it starts anything.
 *
 * A pull request's branch can move while the cloud is not looking (a person presses "Update branch", and the webhook that would have told us is lost).
 * A round built on the head the cloud last recorded would then start from a stale commit, and its push would not be a fast-forward.
 *
 *  - The private pull request: its branch head is read through the same port the job issuer uses for a continuation's base (`ContinuationBasePort`, the
 *    runner pull-request installation token). A head that differs from the one the round was asked for is recorded as the webhook would have recorded it (a
 *    `pr_head_pushed` fact, code `observed`), and the round goes on: the issuer reads the branch again at dispatch, and the runner resumes a kept workspace
 *    only when it is exactly at that tip (fx-runner gitPath `resume`), so the round starts from the latest commit. Asked for runner rounds only: those are
 *    the rounds that continue a branch through that port.
 *  - The paired public pull request (a repository with a pairing, whose item already pushed): the public branch is read (a `plane_push`
 *    token minted and revoked around the read, outside any transaction) and compared with the stamp, as `derivePlanePush` does. A head that is not the one the platform pushed means someone changed the public branch outside the cloud;
 *    the cloud cannot push over it, so the round is refused `public_branch_moved` and nothing starts. The live head is recorded on a `stopped` fact; the
 *    stamp in `plane_pushes` is left alone (only a verified push moves it), so resetting the branch to the pushed head clears the refusal.
 *
 * Either read failing refuses the round with a named code; nothing ever falls back to the recorded head.
 */
export interface FixRoundHeadPorts {
  /** Parts of a planned change: whether `head` holds each of these merged pull requests' merge commits. A throw is "GitHub could not be asked". */
  holdsPulls?: (input: { repo: { id: string; owner: string; name: string }; head: string; prNumbers: readonly number[] }) => Promise<boolean>;
  /** The private branch's head now, or null when the branch does not exist. A throw is "GitHub could not be asked". */
  privateHead?: (input: { repo: { id: string; owner: string; name: string }; branch: string }) => Promise<string | null>;
  /** The paired public branch's head now, or null when the branch does not exist. A throw is "GitHub could not be asked". */
  publicHead?: BranchHeadPort["branchHead"];
  /** FIXROUND-BASE-SYNC: merges the pull request's base branch into its private branch (fixRoundBase.ts). A throw is "GitHub could not be asked". */
  syncBase?: (input: { repo: { id: string; owner: string; name: string }; branch: string; prNumber: number; publicCopy?: boolean; readOnly?: boolean; stackBranch?: string }) => Promise<BranchSyncOutcome>;
  /** D#6 FIXROUND-REPUBLISH-STACKED: reads the pull request a stacked change is stacked on, so a sandbox fix round can go on while it is open. Absent: a stacked change with a public copy is refused. */
  stackBase?: StackBasePort;
  /** Restack: whether the private default branch holds the merged parent's work yet. Absent: no restack is planned. */
  holdsParent?: (input: { repo: { id: string; owner: string; name: string }; parentHead: string }) => Promise<boolean>;
  /** Restack: sets the private pull request's base to the default branch. A base that is already the default branch is left as it is. Absent: no restack is planned. */
  retargetToDefault?: (input: { repo: { id: string; owner: string; name: string }; prNumber: number; branch: string }) => Promise<void>;
}

export const PR_HEAD_UNAVAILABLE = "pr_head_unavailable";
export const PR_BRANCH_MISSING = "pr_branch_missing";
/** The run line a round that found its branch moved carries (`run.stage`, see @fx/core previewProgress `lineFor`). */
export const BRANCH_MOVED_STAGE = "branch_moved";

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
type Who = { accountId: string; workItemId: string };

/**
 * The public side. Null when the round may go on: the item has no pairing row, has not pushed yet, or a person took the public branch over (the platform
 * pushes nothing then), or the public branch is exactly where the platform left it. Otherwise the refusal code.
 */
export async function checkPublicBranch(pool: Pool, ports: FixRoundHeadPorts | null | undefined, who: Who): Promise<string | null> {
  const row = await withTenant(pool, who.accountId, (client) => readPlanePush(client, who.accountId, who.workItemId));
  if (row === null || row.headSha === null || row.managedByPersonAt !== null) return null;
  const publicHead = ports?.publicHead;
  if (!publicHead) return PUBLIC_HEAD_UNAVAILABLE;
  // The GitHub read happens outside any transaction (no connection is held while a token is minted, used and revoked). It is the comparison
  // `derivePlanePush` makes: GitHub's head against the stamp, and the stamp is never written over.
  let live: string | null;
  try {
    live = await publicHead({ accountId: who.accountId, codeRepo: row.codeRepo, branch: row.branch });
  } catch {
    // fx-swallow-ok: the cause can carry a repository name or a token; only the fixed code survives
    console.warn(JSON.stringify({ event: "advance.public_head_unavailable", work_item_id: who.workItemId }));
    return PUBLIC_HEAD_UNAVAILABLE;
  }
  // Anything that is neither a commit id nor "no such branch" is not an answer: fail closed.
  if (live !== null && !SHA.test(live)) return PUBLIC_HEAD_UNAVAILABLE;
  // D#598 P1g-3a: a person confirmed Replace at one head. A branch still exactly there lets the round go on, and the round takes its lease on that head (both paths); nothing else is allowed.
  if (row.replaceAuthorizedHead !== null && live === row.replaceAuthorizedHead) return null;
  if (live === row.headSha) {
    // D#598 P1g-2: a person reset the branch to where the platform left it: the request they were asked about closes, and the pull request is updated again.
    if (row.state === "waiting_person_pushed" || row.replaceAuthorizedHead !== null) await withTenant(pool, who.accountId, (client) => clearBranchPushedByPerson(client, { workItemId: who.workItemId }));
    return null;
  }
  // Anywhere else, an authorization is spent: a push after the confirmation is asked about again (the request below holds the new head).
  if (row.replaceAuthorizedHead !== null) await withTenant(pool, who.accountId, (client) => clearReplaceAuthorization(client, who.workItemId));
  await withTenant(pool, who.accountId, (client) =>
    recordDriverEvent(client, who.accountId, {
      workItemId: who.workItemId,
      kind: "stopped",
      // One fact per change seen (pushed head to live head), so a second refusal of the same change writes nothing new.
      dedupeKey: `public_moved:${row.headSha}..${live ?? "none"}`,
      code: PUBLIC_BRANCH_MOVED,
      ...(live !== null ? { headSha: live } : {}),
      ...(row.prNumber !== null ? { prNumber: row.prNumber } : {}),
    }),
  );
  // D#598 P1g-2: a branch that exists and is not where the platform left it is asked about, not just refused. The request holds the head seen; a missing branch is not a person's push.
  // It is written on its own, after the fact above is committed, and never throws: a failure here leaves the refusal exactly as it was and the next round raises the request.
  if (live !== null) await raiseBranchPushed(pool, who, live);
  console.info(JSON.stringify({ event: "advance.public_branch_moved", work_item_id: who.workItemId }));
  return PUBLIC_BRANCH_MOVED;
}

/**
 * The private side. `{ moved }` when the round may go on (true: the head on GitHub was not the one asked for, and the move is recorded); otherwise a refusal.
 * `pr` is the pull request the round continues (number and branch); `askedHead` the head the round was asked for.
 */
export async function checkPrivateHead(
  pool: Pool,
  ports: FixRoundHeadPorts | null | undefined,
  who: Who,
  input: { repo: { id: string; owner: string; name: string }; pr: { number: number; branch: string }; askedHead: string },
): Promise<{ ok: true; moved: boolean; head: string } | { ok: false; reason: string }> {
  const privateHead = ports?.privateHead;
  if (!privateHead) return { ok: false, reason: PR_HEAD_UNAVAILABLE };
  let live: string | null;
  try {
    live = await privateHead({ repo: input.repo, branch: input.pr.branch });
  } catch {
    // fx-swallow-ok: the cause can carry a repository name or a token; only the fixed code survives
    console.warn(JSON.stringify({ event: "advance.pr_head_unavailable", work_item_id: who.workItemId }));
    return { ok: false, reason: PR_HEAD_UNAVAILABLE };
  }
  if (live === null) return { ok: false, reason: PR_BRANCH_MISSING };
  if (!SHA.test(live)) return { ok: false, reason: PR_HEAD_UNAVAILABLE };
  if (live === input.askedHead) return { ok: true, moved: false, head: live };
  // The synchronize webhook's own fact, as the verified-review gate records a push it saw itself: keyed on the change, so A, B, A is two pushes.
  await withTenant(pool, who.accountId, (client) =>
    recordDriverEvent(client, who.accountId, { workItemId: who.workItemId, kind: "pr_head_pushed", dedupeKey: `observed:${input.askedHead}..${live}`, code: "observed", headSha: live, prNumber: input.pr.number }),
  );
  console.info(JSON.stringify({ event: "advance.pr_head_moved", work_item_id: who.workItemId }));
  return { ok: true, moved: true, head: live };
}

/**
 * D#598 P1g-2: an item held by a "someone pushed" request still looks at the branch whenever a step is asked of it: a newer push moves what the person
 * sees (the request is refreshed), and a branch put back where the platform left it closes the request, so the hold lifts without a click.
 */
export async function refreshWaitingBranch(pool: Pool, ports: FixRoundHeadPorts | null | undefined, who: Who): Promise<void> {
  const row = await withTenant(pool, who.accountId, (client) => readPlanePush(client, who.accountId, who.workItemId));
  if (row !== null && row.state === "waiting_person_pushed") await checkPublicBranch(pool, ports, who);
}

/** The request raised with the head seen, outside the caller's transaction. It never throws: a failure leaves the refusal as it was and the next round raises the request. */
async function raiseBranchPushed(pool: Pool, who: Who, seenHead: string): Promise<void> {
  try {
    await withTenant(pool, who.accountId, (client) => raiseBranchPushedByPerson(client, { workItemId: who.workItemId, seenHead }));
  } catch {
    // fx-swallow-ok: the cause can carry a repository name or a token; the round is refused either way and the next round raises the request
    console.warn(JSON.stringify({ event: "advance.branch_pushed_raise_failed", work_item_id: who.workItemId }));
  }
}

/**
 * D#598 P1g-2: a fix round's update was refused because the public branch was not where the platform left it (the lease failed at the push). The branch is
 * read now, outside any transaction, and the request is raised with the head seen. A read that fails raises nothing: the item already shows the round's
 * refusal, and the next fix round's own check (above) raises it. Never throws.
 */
export async function raiseAfterLeaseFailure(pool: Pool, publicHead: BranchHeadPort["branchHead"] | undefined, who: Who): Promise<void> {
  if (!publicHead) return;
  try {
    const row = await withTenant(pool, who.accountId, (client) => readPlanePush(client, who.accountId, who.workItemId));
    if (row === null || row.headSha === null || row.managedByPersonAt !== null) return;
    const live = await publicHead({ accountId: who.accountId, codeRepo: row.codeRepo, branch: row.branch });
    if (live === null || !SHA.test(live) || live === row.headSha) return;
    await raiseBranchPushed(pool, who, live);
  } catch {
    // fx-swallow-ok: the cause can carry a repository name or a token; the item already shows the refusal and the next round raises the request
    console.warn(JSON.stringify({ event: "advance.branch_pushed_raise_failed", work_item_id: who.workItemId }));
  }
}

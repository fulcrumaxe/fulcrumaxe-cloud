import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { reportError } from "@fx/telemetry";
import { isOwnRequiredCheck } from "@fx/core/src/requiredChecks.js";
import { REVIEW_INCOMPLETE } from "@fx/core/src/work-items/reviewNote.js";
import { readListHead } from "@fx/core/src/work-items/behaviourList.js";
import { readClosingState } from "@fx/core/src/work-items/partContext.js";
import { defectUnverifiableSql, environmentSql, findingsSql, incompleteSql,installUnrecordedSql, passNotCountedSql, passWordSql, rejectionWordSql, rejectsSql, unreadUnverifiableSql, verdictsDifferSql } from "@fx/core/src/runActions/retryKind.js";
import { MAX_REFRESHES } from "../mergeQueue/policy.js";
import { effectiveRunRows, type HeadRuns } from "../mergeQueue/carryForward.js";
import { requiredReviewers, shouldDispatchDebater } from "./requiredReviewers.js";
import type { PipelineRole, PullRequestRef, WorkItemTier } from "./types.js";

/**
 * D#2 H14b: the merge gate (H14 criterion 3 as REPLACED by correction C11).
 *
 * The gate runs as a workflow step outside any sandbox. It reads the PR's
 * current head SHA from GitHub, then requires every condition below FOR
 * THAT SHA, and otherwise marks the PR "ready, human merges":
 *
 *   - each required role's latest `agent_runs` row for this work item and
 *     this head SHA has `status = 'succeeded'`, `runtime = 'production'`
 *     (an allowlist: `'local'` and a future `'runner'` never count) and
 *     `envelope.verdict = 'pass'`;
 *   - CI is green for that SHA (check runs and statuses read by SHA);
 *   - `autoMergeAllowed` (H07) is exactly `true`;
 *   - the merge call carries GitHub's `sha` parameter set to that SHA, so
 *     a push after review makes GitHub refuse instead of letting stale
 *     verdicts carry the merge.
 *
 * WHAT THE GATE NEVER READS. Labels are display only (C11). The gate's
 * ports return structured state only -- a head SHA, `agent_runs` columns,
 * check-run and status enums -- so nothing a PR author, a commenter or a
 * model wrote (a PR body, a comment, a label, a summary in the envelope)
 * has a path into the decision. `envelope.verdict` is compared with `===`
 * against the literal `"pass"`; every other value, shape or spelling
 * blocks the merge. Every branch fails closed.
 *
 * Reading of C11 recorded here, not silently picked: C11 says
 * acceptance-tester's "latest row on that SHA must not be a fail". H14a
 * always dispatches acceptance-tester (`requiredReviewers`), so the gate
 * treats it like every other required role: a row must exist and pass. A
 * missing or unparsed acceptance result therefore blocks, which is the
 * stricter of the two readings and can never merge something the looser
 * one would refuse.
 *
 * A REJECTION ALWAYS VETOES. The required set comes from caller inputs
 * (`tier`, `securityDiffTriggerFired`, `debaterEnabled`) that are not tied
 * to the head SHA, so the gate loads rows for EVERY gated role. A role
 * outside the required set is not demanded, but if its latest TERMINAL row
 * on this exact SHA is not a succeeded pass, the merge is refused whatever
 * the caller's inputs say (CWE-636: a tier downgrade or a flipped trigger
 * must never turn a recorded needs-fix into a merge). A newer pending /
 * running / paused row does not displace that terminal row, and any status
 * outside that non-terminal list counts as terminal (fail closed).
 *
 * H14c-1 (hardening): CI snapshots must be complete (`CiSnapshot` doc), the
 * veto path shares the required path's definition of a pass (production
 * runtime), and overlapping live runs of one reviewer role on one head
 * cannot exist (migration 0643 + `dispatchReviewers`'s `already_dispatched`
 * outcome). The production port is `githubMergePort.ts`.
 *
 * D#6 R3b (correction C12 section 1, the owner ruling). For a `runner_local` repo ONLY, reviews run on the customer's machine
 * and may count, when ALL of the following hold; every other repo keeps the `production` rule above exactly:
 *   (a) the repo's admin-set opt-in is on (`reviewMode: "runner_local_on"`; until the opt-in exists the port says off, so
 *       `runner_local_off` is what the gate sees and it never merges);
 *   (b) the verdict row is a succeeded `runtime = 'runner'` run of a `runner_local` run on this exact head whose `runner_id`
 *       names a runner of this account that is not revoked and whose `registered_by` holds owner or admin NOW (computed in SQL
 *       at evaluation; a runner registered by anyone else is advisory and blocks);
 *   (c) GitHub still decides CI and protection: CI green on the head AS READ FROM GITHUB, at least one check or status that is
 *       NOT our own `fulcrumaxe/review` (a repo's own CI, so a faked pass cannot be its own CI signal), and the base branch
 *       protected (a classic protection rule or a ruleset). Each missing piece is its own block reason;
 *   (d) the `fulcrumaxe/review` status says "Local review" (githubReads.ts);
 *   (e) same reviewers and role cards (the job carries them).
 * A `runner_local` repo with the opt-in off never merges here, whatever the rows say (`local_review_not_enabled`).
 *
 * WIRING (H14c). This module is not wired to anything yet. H14c is where
 * `isAutoMergeAllowed` (H07's `autoMergeAllowed` from `@fx/trust`) and
 * `requestReviews` (H14a's `dispatchReviewers`) get their production
 * wiring, alongside the real GitHub port and the workflow step.
 *
 * NOT here (C25): `openMergeApproval()` when the gate passes but
 * auto-merge is off. `packages/merge-approvals` (D#29 BV10) is not on
 * main; C25 says BV10 adds that call if it lands after H14. The
 * `markReadyForHumanMerge` port is the single place it will attach.
 */

/** The PR as GitHub reports it through our App. Structured fields only. */
export interface PullRequestState {
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  /** D#598 P3b: the branch the PR merges INTO, and the repository's default branch, both as GitHub reports them on the PR. The gate merges
   * only when they are equal; a port that cannot read either throws (it is never "the default"). */
  baseRef: string;
  defaultBranch: string;
  /** D#598 P1d-1: the `user.login` of the pull request's author as GitHub reports it (null when missing or blank), and whether the repository it is in is
   * public (`base.repo.private === false`; null when GitHub did not say). A port that reports neither is read as an unknown author in a public repository. */
  authorLogin?: string | null;
  repoPublic?: boolean | null;
  /** Auto-merge is switched on for the pull request (it stays on across new commits). A port that does not say is read as armed. */
  autoMergeArmed?: boolean;
  /** A label on it holds the app's merge (`HOLD_LABELS`). A port that does not say has none. */
  labelHeld?: boolean;
}

/**
 * A person holds the app's merge with either label on the pull request (GitHub lets triage access and above set one). A label can only hold, never release
 * anything. It is read with the pull request and again right before the merge or enqueue call. It does not stop a pull request already in GitHub's merge queue
 * or on auto-merge.
 */
export const HOLD_LABELS: readonly string[] = ["do-not-merge", "wip"];
export const isHoldLabel = (name: unknown): boolean => typeof name === "string" && HOLD_LABELS.includes(name.toLowerCase());

/** D#598 P1d-1: who opened the pull request that merges, as the gate's author port answers. Only `trusted` lets a merge go on. */
export type PullRequestAuthorTrust = "trusted" | "untrusted" | "unverified";

export interface CheckRunState {
  name: string;
  status: string;
  conclusion: string | null;
  /** The run's GitHub id (a number as text). The production port fills it in; the main-branch guard orders reruns of one name by it. */
  id?: string;
  /** The GitHub App that reported the run. Absent or null never satisfies an
   * app-bound required check. */
  appId?: number | null;
  /** The check suite of the run, filled in for a red run only: a red run of a suite that was cancelled or is running again is not yet a failure of the code. */
  suite?: { status: string; conclusion: string | null };
}

/** A required check that protection or a ruleset binds to one GitHub App:
 * only a check run of that name reported by that app satisfies it. */
export interface RequiredAppCheck {
  context: string;
  appId: number;
}

export interface CommitStatusState {
  context: string;
  state: string;
}

/**
 * CI for ONE commit. `headSha` is the SHA GitHub attributed the data to;
 * the gate re-checks it against the head it is gating, so a port that
 * answered for the wrong commit (a branch lookup, a stale cache) cannot
 * turn a green older commit into a green head. `statuses` is the combined
 * status: the LATEST state per context.
 *
 * A SNAPSHOT MUST BE COMPLETE (H14c-CI-1..3). A port that reads only the
 * first page of check runs, or that reads before a slower CI system has
 * posted anything, would otherwise look green. So the snapshot carries:
 *   - the API's own `total_count` for check runs and for statuses; a
 *     snapshot whose collected list is not exactly that long is incomplete
 *     and is NOT green;
 *   - `requiredContexts`: the status-check contexts the base branch's
 *     protection or rulesets require (empty = none configured). Each must
 *     be present on the SHA and successful.
 * A port that cannot establish any of these must throw (the step retries),
 * never return a best-effort snapshot.
 */
export interface CiSnapshot {
  headSha: string;
  checkRuns: readonly CheckRunState[];
  checkRunsTotalCount: number;
  statuses: readonly CommitStatusState[];
  statusesTotalCount: number;
  requiredContexts: readonly string[];
  /** The subset of `requiredContexts` that is bound to an app (also present
   * by name in `requiredContexts`). Required: an omitted list is a malformed
   * snapshot, not "no bindings". */
  requiredAppChecks: readonly RequiredAppCheck[];
  /** D#6 R3b: the base branch is protected (a classic protection rule or a ruleset that applies to it), as GitHub says. Absent
   * reads as not protected: only a `runner_local` repo's gate asks for it, and it fails closed. */
  baseBranchProtected?: boolean;
  /** The branch-protection read was refused (403) or answered 404 without GitHub's own messages, so the required checks are UNKNOWN,
   * not empty. CI is never green from such a snapshot, in any mode. */
  protectionUnreadable?: boolean;
  /** `fx-gate1` = success on this commit was posted by our App's bot, as read by the caller (mergeGateRun.ts, ciWait.ts). Never set by a snapshot read. */
  gate1ByOurApp?: true;
}

/**
 * What the one merge call answered. Two planes, `runner_local`: the port's merge call does not merge. It hands the merge to the customer's runner (an order
 * placed, or the single write credential authorized) and answers `delegated: true`; or, when it could not even do that, `delegated: false` with the reason a
 * person sees. Neither is a refusal by the host, so neither is classified from a re-read.
 */
export type MergeCallOutcome = { merged: true } | { merged: false; httpStatus: number } | { merged: false; delegated: true } | { merged: false; delegated: false; reason: MergeBlockReason };

/** GitHub's documented `mergeable_state` values. A value GitHub adds later reads as `unknown`, which never classifies anything. */
export type MergeableState = "clean" | "behind" | "dirty" | "blocked" | "unstable" | "has_hooks" | "draft" | "unknown";

/**
 * D#519 MQ1: the pull request as GitHub reports its mergeability. `mergeable` is `null` while GitHub is still computing it in the
 * background; a port polls that itself (bounded) and returns `null` only when the bound was spent, which no caller may read as
 * either answer. `behind` is reported only when the base branch requires up-to-date branches, so "is it behind" for any other repo
 * comes from `compareToBase`, never from this.
 */
export interface PullRequestMergeability {
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: MergeableState;
  /** GitHub's `merged_by.type` (`User`, `Bot`) when the pull request is merged; null when it did not say or the read does not carry it. */
  mergedBy?: string | null;
  /** A label on it holds the app's merge (`HOLD_LABELS`), from the same read. Absent from a port that does not say. */
  labelHeld?: boolean;
  /** D#598 P3c: the branch the pull request merges into and the repository's default, from the same read. Absent from a port that does not say. */
  baseRef?: string;
  defaultBranch?: string;
}

/** GitHub's compare `status`: the head relative to the base branch. */
export type CompareStatus = "ahead" | "behind" | "diverged" | "identical";

/**
 * D#519 MQ1: `GET /compare/{base}...{head}`. `behindBy` is how many commits the base branch has that the head lacks. `files` is the
 * set of paths the head changed since the merge base (a rename lists both names), or `null` when the caller did not ask for them.
 * GitHub returns files on one response only and at most 300 for the whole comparison. When the cap is reached `filesTruncated` is
 * true and `files` is `null`: the set is unknown, so a caller MUST treat it as overlapping anything (never as disjoint).
 */
export interface BranchComparison {
  status: CompareStatus;
  aheadBy: number;
  behindBy: number;
  files: readonly string[] | null;
  filesTruncated: boolean;
}

/**
 * D#519 MQ1: what GitHub's update-branch endpoint amounted to. `accepted` is only the 202: GitHub merges the base into the branch
 * LATER, so the head has not changed yet and nothing has been refreshed. `conflict` is a 422 with an unmoved head and `mergeable:
 * false`; `head_moved` is a 422 whose re-read head differs from the `expected_head_sha` sent. Any other answer throws.
 */
export type UpdateBranchOutcome = { outcome: "accepted" } | { outcome: "conflict" } | { outcome: "head_moved"; newHeadSha: string };

/**
 * D#694 B5: what the base branch does with a merge. `queue`: GitHub's merge queue is on (the GraphQL read and the branch rules agree). `direct`: both say there is none.
 * `unknown`: the read failed or the two disagree; the gate never enqueues and never merges then. `source` is a closed code for the log, never GitHub's text.
 */
export type MergeQueueMode = {
  mode: "queue" | "direct" | "unknown";
  source: string;
  /** D#694 B6-3: `queue` only: the active rule's `max_entries_to_build`, when it is a whole number from 1 to 100. Absent when the rule does not state one. */
  maxEntries?: number;
};

/**
 * TWO-LANE-QUEUE: how a jump went. `applied`: the entry was placed at the front. `refused`: a jump was asked for, GitHub refused it, and the retry without jump
 * put the pull request at the back of the queue (the rule is still enforced; the pull request only lost its place). Absent: no jump was asked for.
 */
export type QueueJump = "applied" | "refused";

/**
 * D#694 B5: what the enqueue call answered. `via: "queue"` carries the entry GitHub made; `via: "auto_merge"` is the fallback taken only when the queue call itself was
 * refused for the app's permissions (GitHub names no entry then). `head_moved`: GitHub said the head is not the one sent. `unavailable`: the app may not enqueue and
 * may not switch on auto-merge either. Any other failure throws (the workflow step retries).
 */
export type EnqueueOutcome =
  | { enqueued: true; via: "queue"; entryId: string; position: number | null; jump?: QueueJump }
  | { enqueued: true; via: "auto_merge"; entryId: null; position: null }
  | { enqueued: false; reason: "head_moved" | "unavailable" };

/**
 * D#694 B6-1: what the dequeue call answered. `not_queued`: GitHub holds no entry for the pull request, so nothing changed. `unavailable`: the app may not dequeue.
 * Any other failure throws (the workflow step retries). Nothing calls it yet.
 */
export type DequeueOutcome = { dequeued: true; entryId: string } | { dequeued: false; reason: "not_queued" | "unavailable" };

/** D#694 B6-1: GitHub's own states of a queue entry, lower-cased. */
export type QueueEntryState = "awaiting_checks" | "locked" | "mergeable" | "queued" | "unmergeable";

/**
 * D#694 B6-1: one read of a pull request and its queue entry. `entry` is null when the pull request is not in the queue. Structured fields only; the head is the
 * pull request's current head (B6-2 compares it with the gated head).
 */
export interface QueueEntryReading {
  state: "open" | "closed";
  merged: boolean;
  headSha: string;
  entry: { id: string; state: QueueEntryState; position: number | null } | null;
}

/**
 * D#694 B6-6: the newest "removed from the merge queue" event of a pull request, as GitHub answered. `actorType` is the actor's GraphQL type (`User`, `Bot`), `reason` GitHub's code,
 * and `beforeCommitOid` the head that was queued. Any of the three may be null (GitHub did not say).
 */
export interface QueueRemovalReading {
  createdAt: string;
  reason: string | null;
  actorType: string | null;
  beforeCommitOid: string | null;
}

export interface MergeGateGitHubPort {
  getPullRequest(pr: PullRequestRef): Promise<PullRequestState>;
  /** D#519 MQ1: the pull request's mergeability, with `mergeable: null` already polled (see `PullRequestMergeability`). With `gatedHeadSha`, polling stops as soon as the head differs from it (a moved head needs no mergeability). */
  getMergeability(pr: PullRequestRef, opts?: { gatedHeadSha?: string }): Promise<PullRequestMergeability>;
  /** D#598 P3c: `PATCH .../pulls/{n}` with `base`: the pull request's base becomes `base` (no commit changes). `moved: false` is a refusal; a transport failure throws. Absent: the queue stops the entry. */
  retargetPullRequest?(pr: PullRequestRef, args: { base: string }): Promise<{ moved: boolean }>;
  /** D#519 MQ1: `PUT .../update-branch` with `expected_head_sha`. Asynchronous on GitHub's side (see `UpdateBranchOutcome`). */
  updateBranch(pr: PullRequestRef, args: { expectedHeadSha: string }): Promise<UpdateBranchOutcome>;
  /** D#519 MQ1: the base branch against `headSha`. `files` asks for the changed paths too (every page). */
  compareToBase(pr: PullRequestRef, headSha: string, opts?: { files?: boolean }): Promise<BranchComparison>;
  /** D#519 MQ1: whether protection or a ruleset on the base branch requires branches to be up to date. A read that cannot be made throws; it is never "not required". */
  requiresUpToDateBranch(pr: PullRequestRef): Promise<boolean>;
  /** `allRuns` (D#519 MQ-MAIN-RED-GUARD) lists EVERY run of the sha, reruns included, instead of the newest run of each check. Absent: the newest only. */
  getCiSnapshot(pr: PullRequestRef, headSha: string, opts?: { allRuns?: boolean }): Promise<CiSnapshot>;
  /** Must send GitHub's `sha` parameter. */
  mergePullRequest(pr: PullRequestRef, args: { sha: string }): Promise<MergeCallOutcome>;
  /** The "ready, human merges" marking. Display only; `reasons` are
   * closed-vocabulary codes, never free text. */
  markReadyForHumanMerge(pr: PullRequestRef, args: { headSha: string; reasons: readonly MergeBlockReason[] }): Promise<void>;
  /**
   * D#694 B5: whether the pull request's base branch (`baseRef`, the base the gate just read) is behind GitHub's merge queue. Absent: a port that has no queue
   * (a test double, a fence that offers none) is `direct`, which is today's behaviour. A throw is read as `unknown`.
   */
  getMergeQueueMode?(pr: PullRequestRef, baseRef: string): Promise<MergeQueueMode>;
  /** D#694 B6-3: the merge mode of the pull request's base branch and the batch size of its queue (1 when unreadable), for the product queue's in-flight bound. */
  getMergeQueueInfo?(pr: PullRequestRef): Promise<{ mode: MergeQueueMode["mode"]; maxEntries: number }>;
  /** D#694 B5: puts the pull request in the merge queue, bound to `expectedHeadOid` (GitHub refuses if the head is any other commit). Only called when the mode is `queue`. */
  enqueuePullRequest?(pr: PullRequestRef, args: { expectedHeadOid: string; jump?: boolean }): Promise<EnqueueOutcome>;
  /** D#694 B6-1 (inert): takes the pull request out of the merge queue. Not called by the gate. */
  dequeuePullRequest?(pr: PullRequestRef): Promise<DequeueOutcome>;
  /** D#694 B6-1 (inert): the pull request and its queue entry now. Not called by the gate. */
  getQueueEntry?(pr: PullRequestRef): Promise<QueueEntryReading>;
  /** D#694 B6-6: the pull request's newest removal event from the merge queue, or null when it has none. Read by the reconcile only. */
  getLastQueueRemoval?(pr: PullRequestRef): Promise<QueueRemovalReading | null>;
}

/** The lease the gate holds while it runs: freed on every exit, re-confirmed right before the merge call, and optionally held on for an entry waiting in GitHub's queue. */
export interface MergeLeaseHandle {
  release(): Promise<void>;
  holdForHostQueue?(prNumber: number): Promise<void>;
  confirm?(): Promise<boolean>;
  /** D#483 S5-j2c1: the lease is a runner's order lease: a gate that hands the order over (`merge_delegated`) keeps it until the order ends; every other exit frees it. */
  heldUntilOrderEnds?: true;
}

/** What `isAutoMergeAllowed` answers when the settings and the dial allow auto-merge and only the repository's visibility holds it: the gate files `public_repo_clamp` instead of `auto_merge_not_allowed`. Still not `true`: the merge is held either way. */
export const PUBLIC_REPO_CLAMP_HOLD = "public_repo_clamp" as const;

export interface MergeGateDeps {
  /** The hold on this item right now, as a gate reason, or null. Production always wires it (`runMergeGateForItem`); absent: no check (a test double). */
  mergeHold?: () => Promise<MergeBlockReason | null>;
  /**
   * Taken right before the merge or enqueue call: reads what a person has said under the item's lock and writes down that a call is out, or says why not to
   * make it. `done` writes down how the call ended. Nothing is held while the call is made (core personObjection.ts). Absent: a test double.
   */
  claimMerge?: (headSha: string) => Promise<{ reason: MergeBlockReason } | { done: (merged: boolean) => Promise<void> }>;
  /** What the runners' checks hold on the head being merged (review/checkHold.ts). Read at the stop and again right before the merge or enqueue call. */
  checkHold?: () => Promise<"failed" | "failed_old_runner" | "not_run" | null>;
  pool: Pool;
  github: MergeGateGitHubPort;
  /** H07's `autoMergeAllowed(workItem, repoSettings)`, resolved by the
   * caller from `work_items.provenance` and the repo's guard settings.
   * Only the exact boolean `true` counts. Injected because this package
   * does not depend on `@fx/trust`. */
  isAutoMergeAllowed(input: { accountId: string; workItemId: string }): Promise<unknown>;
  /** Called when the merge is refused because the head moved, and when the
   * head being gated has no reviewer rows at all: request the reviews on
   * that SHA (H14c wires this to `dispatchReviewers`). */
  requestReviews(pr: PullRequestRef, newHeadSha: string): Promise<void>;
  /** D#598 P3b: the number of the open pull request this one builds on (the stack parent's), for the sentence a person reads. Absent or
   * null: not known; the stop still holds. A throw is read as not known: it can only change the wording, never the stop. */
  stackParentPullNumber?(input: { accountId: string; workItemId: string }): Promise<number | null>;
  /**
   * D#598 P1d-1: decides whether the author of the pull request that merges is one the platform merges for. The gate asks it for a paired item's public pull request
   * and for any pull request GitHub reports in a public repository. Absent, or a throw, or any answer but the three words: `unverified` (nothing merges).
   */
  pullRequestAuthorTrust?(pr: PullRequestRef, author: { login: string | null; repoPublic: boolean | null }): Promise<PullRequestAuthorTrust>;
  /**
   * D#483 S5-j2a1: takes the repository's merge lease, or answers null while another merge holds the repository (a live lease, or an `in_flight` queue entry). The gate takes it
   * before it reads anything for the merge decision and calls `release` on every exit. Absent: no lease (a test double, or the queue tick, whose slot is the exclusion).
   */
  acquireMergeLease?(): Promise<MergeLeaseHandle | null | "unreadable_hold">;
  /**
   * D#483 S5-j2a2: the ordering and overlap check of the merge, from reads made now under the lease. Answers reasons only (`MERGE_ORDER_REASONS`); it never merges, stops an entry or
   * writes. A throw, or an answer outside that list, is `ordered_resource_unreadable`. Absent: no check (a test double; production always wires it in `runMergeGateForItem`).
   */
  mergeOrder?(input: { accountId: string; workItemId: string; pr: PullRequestRef; headSha: string }): Promise<readonly MergeBlockReason[]>;
  /**
   * D#483 S5-j2a2 (R-C35-4): whether the pull request adds an ordered-resource file. Asked once, after the gate put it in GitHub's merge queue: only then is the lease held until the entry settles.
   * Absent, a throw, or an unreadable list is `true` (the lease is held).
   */
  addsOrderedFile?(input: { accountId: string; workItemId: string; pr: PullRequestRef }): Promise<boolean>;
  /**
   * TWO-LANE-QUEUE: whether this pull request asks for the front of GitHub's merge queue. `jump`: ask for it. `throttled`: the rule would allow a jump but the
   * repository's last one is too recent (the pull request is enqueued at the back and the fact says why). `none`: no jump (switch off, repository not eligible).
   * Only the cloud's own gate has this dep: a team pull request never passes through here. Absent, or a throw: `none`.
   */
  queueJump?(pr: PullRequestRef): Promise<"jump" | "throttled" | "none">;
  /**
   * TWO-LANE-QUEUE: called right after GitHub took the entry, while the repository's merge lease is still held (the lease is freed in `runMergeGate`'s `finally`, after this returns).
   * The composition root writes the `merge_enqueued` fact here, so the jump throttle can see a jump before any other gate can take the lease. A throw is reported and swallowed: the entry is already
   * enqueued, so the ordered-resource hold must still be taken, and step 5 writes the same fact under the same keys. A fact that is never written (a throw here, or the process
   * dying between the enqueue and the write) leaves a jump the throttle cannot see until step 5 writes it.
   */
  onEnqueued?(result: Extract<MergeGateResult, { outcome: "merge_enqueued" }>): Promise<void>;
}

export interface MergeGateInput {
  accountId: string;
  workItemId: string;
  pr: PullRequestRef;
  tier: WorkItemTier;
  securityDiffTriggerFired: boolean;
  debaterEnabled: boolean;
  /**
   * D#6 R3b: how the repo's reviews are judged. Absent or `"cloud"`: today's rule, `runtime = 'production'` only.
   * `"runner_local_off"`: a `runner_local` repo whose admin has not turned auto-merge on for runner reviews (the default):
   * the production rule, plus a block that always holds. `"runner_local_on"`: runner verdicts that meet (b) count, and (c) applies.
   */
  reviewMode?: ReviewMode;
  /**
   * D#6 M1G-a: the operator locked this repository to human merges (`humanMergeOnly(repoGhId)` in @fx/db, read by the caller
   * once per request). When `true` the gate adds `human_merge_only` and never calls merge, whatever the review mode, the opt-in
   * or `autoMerge` says. Absent or false: today's rule.
   */
  humanMergeOnly?: boolean;
  /**
   * Two planes: the head the reviewers judged, when the pull request merged is a different commit (a paired item's public pull request; the reviewers
   * ran on the private run branch's head). Reviewer records are read at this head. CI, the `sha` bound to the merge and the marking stay on the head
   * of `pr`. Absent: the head of `pr` is both, as for a single-plane repository.
   */
  reviewedHeadSha?: string;
  /**
   * Two planes: the head of `pr` the caller already checked (its stamp, its changed files). The gate reads the pull request itself and, when that head is
   * not this one, stops with `head_moved` BEFORE reading CI or merging, so every decision is made for one commit. Absent: no such check.
   */
  expectedHeadSha?: string;
  /** The caller saw a hold label and only wants that recorded: the gate answers `label_hold` and goes no further, also if the label is gone by now. */
  labelHeld?: boolean;
  /** True only when the change's whole file list was read and holds no workflow or local action: the one case the repository's own green check can stand in for a runner check. */
  workflowsUntouched?: boolean;
  /** Stops the caller already knows (e.g. `public_head_unrecorded`); any entry means the gate does not merge and marks the pull request for a person. */
  extraBlockReasons?: readonly MergeBlockReason[];
  /** Stops that apply only where the gate would otherwise merge: with auto-merge off the person merges anyway, and the answer (and any receipt) stays as it was. */
  autoMergeHolds?: readonly MergeBlockReason[];
  /** D#519 MQ3-b: check-run names and status contexts that were green on the reviewed head; each must be present and green on the head gated (`missingExpectedSignals`). Absent: none expected. */
  expectedSignals?: readonly string[];
  /**
   * Two planes, `runner_local`: the cloud never calls merge for such a repository's public pull request (its merge belongs to the customer's runner or to a
   * person). When every other condition is met, the gate stops here instead of merging and marks the pull request for a person with this reason. Absent:
   * today's rule. A condition that already blocks is reported as it is; this reason appears only on a pull request that would otherwise have merged.
   */
  mergeUnavailableReason?: MergeBlockReason;
  /** D#598 P1d-1: the pull request is the public one of a pairing. Its author is always checked, whatever the repository reports about itself. */
  pairedPublic?: boolean;
}

export type ReviewMode = "cloud" | "runner_local_off" | "runner_local_on";

export type MergeBlockReason =
  /** A hold read at the moment of the merge or enqueue call (core heldStarts.ts `mergeHoldReason`): nothing is merged, and the gate is asked again when it lifts. */
  | "held_stopped_by_person"
  | "held_parent_halted"
  | "held_parent_ended"
  | "held_spend_question_open"
  | "held_start_needs_person"
  /** A person's label on the pull request (`HOLD_LABELS`): nothing is merged, and the gate is asked again when it comes off. */
  | "label_hold"
  | "pr_draft"
  | "head_sha_malformed"
  | "missing_run_code_reviewer"
  | "missing_run_security_reviewer"
  | "missing_run_acceptance_tester"
  | "missing_run_debater"
  | "run_not_succeeded_code_reviewer"
  | "run_not_succeeded_security_reviewer"
  | "run_not_succeeded_acceptance_tester"
  | "run_not_succeeded_debater"
  | "run_not_production_code_reviewer"
  | "run_not_production_security_reviewer"
  | "run_not_production_acceptance_tester"
  | "run_not_production_debater"
  | "runner_not_trusted_code_reviewer"
  | "runner_not_trusted_security_reviewer"
  | "runner_not_trusted_acceptance_tester"
  | "runner_not_trusted_debater"
  | "verdict_not_pass_code_reviewer"
  | "verdict_not_pass_security_reviewer"
  | "verdict_not_pass_acceptance_tester"
  | "verdict_not_pass_debater"
  | "run_timestamp_invalid"
  | "ci_not_green"
  | "repo_ci_missing"
  | "no_branch_protection"
  | "local_review_not_enabled"
  | "local_reviews_passed_advisory"
  | "auto_merge_not_allowed"
  /** D#845 ON-10e2b: the settings and the merge dial allow auto-merge and only the repository's visibility (not clearly private) holds the merge for a person. */
  | "public_repo_clamp"
  /** The tester's list shows gaps on this head (no fix round for them, or one asked and nothing pushed yet, review/behaviourGate.ts): the automatic merge is held, a merge by hand is not. */
  | "behaviour_unshown"
  /** The last planned part of a split change, where something was left to a part and the whole has not been looked at since (partContext.ts): the automatic merge is held. */
  | "left_out_unproven"
  /** A review this merge stands on did not record whether the dependencies were installed: the automatic merge is held, a merge by hand is not. */
  | "install_unrecorded"
  /** The base branch requires no check of the repository's own, or its rules could not be read: the automatic merge is held, a merge by hand is not. */
  | "no_required_checks"
  | "human_merge_only"
  /** A person pressed Request changes and this version is the one they objected to, or no fix run has taken their note yet (core personObjection.ts). */
  | "changes_requested_by_person" | "change_request_not_taken"
  /** The item's merge lock was not got in time: nothing was merged, and the gate is asked again. */
  | "item_busy"
  /** The item was sent back, is not built again yet, or waits for a person who has not pressed for it (core personObjection.ts `readStageAgainstMerge`). */
  | "item_sent_back"
  /** A runner's check on the work failed, or was not run or never reported, and nothing independent has passed on the head (review/checkHold.ts). */
  | "check_failed" | "check_failed_old_runner"
  | "check_not_run"
  /** A person took it out of GitHub's merge queue (with the Remove button, or on GitHub) and has not pressed for the item since. */
  | "removed_from_merge_queue_by_you"
  | "removed_from_merge_queue_by_person"
  /** It left GitHub's merge queue and nothing says who took it out: held like a person's removal. */
  | "removed_from_merge_queue_unknown"
  /** D#598 P1d-1: the pull request was opened by someone who is not an admin or maintainer of its repository, the platform's app or on the allowlist. Nothing in the product merges it. */
  | "pr_author_untrusted"
  /** D#598 P1d-1: who opened the pull request could not be checked now (a failed or refused read); nothing merged, and the next run asks again. */
  | "pr_author_unverified"
  /** Two planes: the public pull request's head is not the one the platform last pushed (a push not recorded yet, or a branch changed by someone else). */
  | "public_head_unrecorded"
  /** Two planes: a person took the public branch over, so what it holds was not reviewed here; the merge is theirs. */
  | "public_branch_person_managed"
  /** Two planes: the public head was built from a private head other than the one the reviewers cleared. */
  | "public_head_not_reviewed"
  /** A cloud sandbox change to CI, review, merge, scope or spend rules that the Spec does not list: a person decides (review/specList.ts). */
  | "protected_file_outside_spec"
  /** A cloud sandbox change whose file list could not be read in full: nothing shows it stays inside the Spec's list. */
  | "file_list_incomplete"
  /** Two planes: the approved Spec asks for changes to private-only paths, which a paired change never makes: a person does them, and merges. */
  | "private_paths_left"
  /** The change touches protected places and no person approved this very version of the Spec: the automatic merge is held, a merge by hand is not. */
  | "protected_spec_unapproved"
  /** The same hold where the file list was not read in full, so that no protected file could be ruled out. */
  | "spec_unapproved_files_unread"
  /** The same while GitHub's own auto-merge is switched on for the pull request: the platform's status is left unset, so a person switches it off first. */
  | "protected_spec_unapproved_armed"
  /** D#6 CLOUD-POSTS-FX-GATE1 PR 1c: a cloud item's public head carries an `fx-gate1` that our App's bot did not post (a person, a token or another app); it is not counted. */
  | "gate1_status_foreign"
  /** Two planes: the item's repository is paired and its public pull request is not open (not opened yet, closed or merged). The private copy never merges in its place. */
  | "public_pr_not_open"
  /** Two planes, `runner_local`: everything else is met, but the cloud does not merge such a repository's pull request and no runner step exists yet; a person merges. */
  | "runner_merge_unavailable"
  /** Two planes, `runner_local`: the runner did not finish a merge order in time (60 minutes); a person merges. */
  | "runner_merge_timeout"
  /** D#694 B7-1: the code repository merges through GitHub's queue and the runner on the customer's machine does not know it yet; nothing was issued, the runner needs updating. */
  | "runner_update_required"
  /** Two planes, `runner_local`: the runner's merge order failed (its attempts ran out, or the credential could not be issued); a person merges. */
  | "runner_merge_failed"
  /** Two planes, `runner_local`: the runner said it merged and GitHub does not say so (or names another head); nothing is recorded as merged and a person looks. */
  | "runner_report_mismatch"
  /** D#598 P3b (C3 R-598-P5b-6): the PR's base is not the repository's default branch, so it builds on a pull request that has not merged. */
  | "stacked_on_open_pr"
  /** Rides with `stacked_on_open_pr` when the parent's pull request number is known: the number the page puts in its sentence. */
  | `stacked_on_pr_${number}`
  /** The residual: GitHub refused the merge and nothing below explains it. */
  | "merge_call_refused"
  // D#519: the merge queue's distinct stops. `merge_conflict`, `branch_behind` and `branch_protection_refused` are what the gate
  // itself answers after a refused merge (MQ1); the rest are produced by the queue and the ordered-resource check (MQ2 to MQ5).
  | "merge_queue_waiting"
  /** D#694 B5: GitHub's merge queue state could not be read (or the read and the rules disagree): nothing was enqueued or merged; a person decides or tries again. */
  | "merge_queue_unreadable"
  /** D#694 B5: the base branch is behind GitHub's merge queue and the app may neither enqueue nor switch on auto-merge; a person merges. */
  | "merge_queue_unavailable"
  | "branch_behind"
  | "merge_conflict"
  /** D#519 MQ4-e1-a: a merge-conflict fix round of the item is running (its newest round has no outcome); nothing merges under it. */
  | "conflict_round_running"
  | "branch_protection_refused"
  | "ordered_resource_out_of_order"
  /** D#483 S5-j2a2: the ordered-resource check could not read what it needs (a failed read, a cut-short tree or file list); nothing merges, and the next ask reads again. */
  | "ordered_resource_unreadable"
  /** D#483 S5-j2f: the pull request adds a file whose path is past the glob matcher's bound under a configured ordered resource; the queue entry stops, and the card shows the sentence of this code. */
  | "ordered_resource_path_too_long"
  /** D#483 S5-j2a2: the base branch gained changes to files this pull request changes since its merge base, and no review covers them. */
  | "overlap_unreviewed"
  /** D#483 S5-j2a2: a `runner_local` item with another live item on its repository, until the runner can attest migration order. */
  | "runner_ordered_unsupported"
  /** D#483 S5-j2a1: another merge on this repository (a direct merge, or the queue's slot) is finishing; nothing was read or merged, and the next ask goes again. A wait, not a stop for a person. */
  | "merge_repo_busy"
  /** D#519 MQ5-b2: the renumber round changed paths outside the renamed resource files and the files that refer to them. */
  | "renumber_out_of_scope"
  /** D#598 P5c-b: a plan write-back changes something the platform did not compute; a person looks. */
  | "writeback_content_mismatch"
  /** The queue entry's pull request is not the one the plan write-back record names; a person looks. */
  | "writeback_pr_mismatch"
  /** D#598 P5c-b: the comparison for a plan write-back could not finish; nothing merged and a person merges. */
  | "writeback_check_unfinished"
  /** The write-back's switch is on but the repo's merge dial says ask; a person merges until the dial is moved. */
  | "writeback_merge_dial_ask"
  | "merge_dependency_closed"
  | "history_rewritten";

export type MergeGateResult =
  | { outcome: "merged"; headSha: string }
  /** Two planes, `runner_local`: every condition was met and the merge was handed to the customer's runner (see `MergeCallOutcome`). Nothing merged, nothing marked. */
  | { outcome: "merge_delegated"; headSha: string }
  /** D#694 B5: the base branch is behind GitHub's merge queue and the pull request was put in it (bound to `headSha`). The merge itself is GitHub's, seen later. `entryId` and `position` are null for `via: "auto_merge"`. */
  | { outcome: "merge_enqueued"; headSha: string; entryId: string | null; position: number | null; via: "queue" | "auto_merge"; jump?: QueueJump | "throttled"; foundInQueue?: true }
  | { outcome: "ready_human_merges"; headSha: string; reasons: MergeBlockReason[] }
  /** The PR is closed or already merged: nothing to gate, nothing marked
   * (a merged PR must never be labelled "ready, human merges"). */
  | { outcome: "pr_not_open"; headSha: string }
  /** GitHub refused the merge because the head moved (409/422 and the
   * head really is different now): nothing merged, reviews requested. */
  | { outcome: "head_moved"; staleHeadSha: string; newHeadSha: string };

export type GatedRole = Extract<PipelineRole, "code-reviewer" | "security-reviewer" | "acceptance-tester" | "debater">;

const ROLE_CODE: Record<GatedRole, string> = {
  "code-reviewer": "code_reviewer",
  "security-reviewer": "security_reviewer",
  "acceptance-tester": "acceptance_tester",
  debater: "debater",
};

const ALL_GATED_ROLES = Object.keys(ROLE_CODE) as GatedRole[];

/** `agent_runs.status` values that are still in flight. `status` has no
 * CHECK constraint, so the gate enumerates the NON-terminal set and treats
 * every other value, including one it has never heard of, as terminal: an
 * unknown status carrying a rejection must veto, not hide (fail closed). */
export const NON_TERMINAL_STATUSES: readonly string[] = ["pending", "running", "paused"];

/** The required roles: H14a's dispatch set, plus the debater where it is
 * enabled for a Feature or Critical item. One source of truth with what
 * `dispatchReviewers`/`dispatchDebaterIfNeeded` actually run. */
export function gatedRoles(input: Pick<MergeGateInput, "tier" | "securityDiffTriggerFired" | "debaterEnabled">): GatedRole[] {
  const roles: GatedRole[] = requiredReviewers({ tier: input.tier, securityDiffTriggerFired: input.securityDiffTriggerFired });
  if (shouldDispatchDebater(input.tier, input.debaterEnabled)) {
    roles.push("debater");
  }
  return roles;
}

/** The commit status context the platform posts when its reviewers pass (also in review/githubReads.ts, which imports this). */
export const REVIEW_STATUS_CONTEXT_NAME = "fulcrumaxe/review";

/**
 * The repository's own CI passed on this commit. Counts only a check run that has completed with `success` or `neutral`
 * (a `skipped`, failed, cancelled or still-running check proves nothing), and a commit status in state `success`, from
 * anything other than the platform's own review status. Names are compared case-insensitively, so a differently cased
 * `fulcrumaxe/review` is still ours and never counts as the repository's CI.
 */
export function hasRepoOwnCi(snapshot: CiSnapshot): boolean {
  const ours = REVIEW_STATUS_CONTEXT_NAME.toLowerCase();
  return (
    snapshot.checkRuns.some((c) => c.name.toLowerCase() !== ours && c.status === "completed" && (c.conclusion === "success" || c.conclusion === "neutral")) ||
    snapshot.statuses.some((s) => s.context.toLowerCase() !== ours && s.state === "success")
  );
}

export { isOwnRequiredCheck };

/**
 * A required check of the repository's OWN concluded `success` on this head: not skipped, not neutral, from the bound app where the rule names one. Our own review
 * status never counts, and rules that could not be read prove nothing.
 */
export function hasOwnRequiredSuccess(snapshot: CiSnapshot, headSha: string): boolean {
  if (snapshot.headSha !== headSha || snapshot.protectionUnreadable === true || !Array.isArray(snapshot.requiredContexts)) return false;
  return snapshot.requiredContexts.filter(isOwnRequiredCheck).some((context) => {
    const bound = snapshot.requiredAppChecks.filter((r) => r.context === context);
    const runs = snapshot.checkRuns.filter((c) => c.name === context);
    if (bound.length > 0) return bound.every((r) => runs.some((c) => c.appId === r.appId) && runs.filter((c) => c.appId === r.appId).every((c) => c.status === "completed" && c.conclusion === "success"));
    const statuses = snapshot.statuses.filter((s) => s.context === context);
    return runs.length + statuses.length > 0 && runs.every((c) => c.status === "completed" && c.conclusion === "success") && statuses.every((s) => s.state === "success");
  });
}

/** The base branch requires at least one check or status of the repository's own. Rules that could not be read count as none. */
export function hasRequiredCheckOfItsOwn(snapshot: CiSnapshot): boolean {
  return snapshot.protectionUnreadable !== true && Array.isArray(snapshot.requiredContexts) && snapshot.requiredContexts.some(isOwnRequiredCheck);
}

/**
 * Whether the suites that would test a change can be said to have run on this commit: there is at least one check run and every one concluded `success`, or
 * Gate 1's status (`fx-gate1`, posted only for a full-scope run) is a success on it AND our App posted it (`gate1ByOurApp`, set only by a caller that read
 * the poster). A `skipped` or `neutral` run is a suite that may not have run, and a head with no check run shows none. This says nothing about green: the
 * caller asks that first. It is what lets a green stand in for a test a reviewer could not run (the round decision and this gate).
 */
export function ranEverySuite(snapshot: CiSnapshot): boolean {
  const ours = REVIEW_STATUS_CONTEXT_NAME.toLowerCase();
  const runs = snapshot.checkRuns.filter((c) => c.name.toLowerCase() !== ours);
  return snapshot.gate1ByOurApp === true || (runs.length > 0 && runs.every((c) => c.conclusion === "success"));
}

/**
 * The repository's own CI is still running on this commit: a check run of another name that has not completed, or a commit status of another context that
 * is pending. A commit whose only CI is on its way has CI (`ci_not_green` says it has not finished, and the checks finishing clears that), so it must not also
 * carry `repo_ci_missing`, which only a person can fix: the gate's re-ask would never fire for a pull request seen in its first minutes.
 */
export function repoOwnCiRunning(snapshot: CiSnapshot): boolean {
  const ours = REVIEW_STATUS_CONTEXT_NAME.toLowerCase();
  return snapshot.checkRuns.some((c) => c.name.toLowerCase() !== ours && c.status !== "completed") || snapshot.statuses.some((s) => s.context.toLowerCase() !== ours && s.state === "pending");
}

export const SHA_PATTERN =/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The conclusions that say a check found a failure. Cancelled, stale, action_required and neutral runs are not something code can fix. */
export const isRedConclusion = (conclusion: string | null): boolean => conclusion === "failure" || conclusion === "timed_out";

/** Check-run conclusions that count as green. `neutral` and `skipped` are
 * GitHub's non-blocking outcomes; everything else (failure, cancelled,
 * timed_out, action_required, stale, null) is not green. */
const GREEN_CONCLUSIONS: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

export function isGreenCheck(c: CheckRunState): boolean {
  return c.status === "completed" && c.conclusion !== null && GREEN_CONCLUSIONS.has(c.conclusion);
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * Green means: the snapshot is for this exact SHA and is COMPLETE (each
 * list is exactly as long as the API's `total_count`), there is at least one
 * check or status (a commit with no CI signal is not proven green), every
 * check run has completed with a green conclusion, every status context is
 * `success`, and every required context is present and green. Anything the
 * snapshot does not show is not assumed.
 */
export function isCiGreen(snapshot: CiSnapshot, headSha: string): boolean {
  if (snapshot.headSha !== headSha) return false;
  if (snapshot.protectionUnreadable === true) return false;
  if (!Array.isArray(snapshot.checkRuns) || !Array.isArray(snapshot.statuses)) return false;
  if (!isCount(snapshot.checkRunsTotalCount) || snapshot.checkRuns.length !== snapshot.checkRunsTotalCount) return false;
  if (!isCount(snapshot.statusesTotalCount) || snapshot.statuses.length !== snapshot.statusesTotalCount) return false;
  if (!Array.isArray(snapshot.requiredContexts) || !snapshot.requiredContexts.every((c) => typeof c === "string")) return false;
  if (
    !Array.isArray(snapshot.requiredAppChecks) ||
    !snapshot.requiredAppChecks.every((r) => typeof r?.context === "string" && typeof r.appId === "number")
  ) {
    return false;
  }
  if (snapshot.checkRuns.length + snapshot.statuses.length === 0) return false;
  if (!snapshot.checkRuns.every(isGreenCheck)) return false;
  if (!snapshot.statuses.every((s) => s.state === "success")) return false;
  // A same-named run from another app (and any commit status, which has no
  // app) does not satisfy an app-bound requirement.
  if (!snapshot.requiredAppChecks.every((r) => snapshot.checkRuns.some((c) => c.name === r.context && c.appId === r.appId))) return false;
  return snapshot.requiredContexts.every((ctx) => {
    const checks = snapshot.checkRuns.filter((c) => c.name === ctx);
    const statuses = snapshot.statuses.filter((s) => s.context === ctx);
    // Present under that name and, given the every-signal rule above, green.
    return checks.length + statuses.length > 0;
  });
}

/**
 * D#519 MQ3-b, the expected-signal rule. Every check-run name and status context that was present and green on the REVIEWED head must
 * be present and green on a head the queue refreshed, or the new head is not proven: a slow CI system may not have posted its checks
 * yet, and "only our own `fulcrumaxe/review` has posted" is not CI. Our own review status is left out, because the gate itself posts it
 * on the head it merges. Names are compared exactly, like `requiredContexts`.
 */
export function greenSignalNames(snapshot: CiSnapshot): string[] {
  const ours = REVIEW_STATUS_CONTEXT_NAME.toLowerCase();
  const names = [...snapshot.checkRuns.filter(isGreenCheck).map((c) => c.name), ...snapshot.statuses.filter((s) => s.state === "success").map((s) => s.context)];
  return [...new Set(names.filter((n) => n.toLowerCase() !== ours))];
}

/**
 * The signals a refreshed head must show: EVERY check-run name and status context present on the reviewed head, whatever state its newest
 * run is in now. A check that was green there and is being re-run (in progress, cancelled, failed) must not drop out of the set, or the
 * refreshed head could merge without that check ever running on it. Our own review status is left out, as in `greenSignalNames`.
 */
export function expectedSignalNames(snapshot: CiSnapshot): string[] {
  const ours = REVIEW_STATUS_CONTEXT_NAME.toLowerCase();
  return [...new Set([...snapshot.checkRuns.map((c) => c.name), ...snapshot.statuses.map((s) => s.context)].filter((n) => n.toLowerCase() !== ours))];
}

/** The expected signals the snapshot does not show as green. A run of that name that has not completed green, or none at all, is missing. */
export function missingExpectedSignals(snapshot: CiSnapshot, expected: readonly string[]): string[] {
  const green = new Set(greenSignalNames(snapshot));
  return expected.filter((name) => !green.has(name));
}

export type CiVerdict = "green" | "red" | "pending";

/**
 * Our own `fulcrumaxe/review` is not the repository's CI: left `failure` or `pending` by a hold, it must not read as a failed or unfinished check, or nothing
 * would ever rewrite it. It is read as passed only where the commit shows another signal, so a commit with nothing but our mark is never green by this. The hold
 * itself is read from the rows, by the gate, right before any merge call.
 */
export function withoutOwnMark(snapshot: CiSnapshot): CiSnapshot {
  if (!Array.isArray(snapshot.checkRuns) || !Array.isArray(snapshot.statuses)) return snapshot;
  if (snapshot.checkRuns.length === 0 && !snapshot.statuses.some((s) => s.context !== REVIEW_STATUS_CONTEXT_NAME)) return snapshot;
  return { ...snapshot, statuses: snapshot.statuses.map((s) => (s.context === REVIEW_STATUS_CONTEXT_NAME ? { ...s, state: "success" } : s)) };
}

/**
 * D#519 MQ3-b: what the queue does with the CI of one head. `green` is exactly what the gate would accept, plus the expected signals.
 * `red` is a run that COMPLETED without a green conclusion, or a failed status: waiting cannot fix that. Everything else (a run still
 * going, a signal not posted yet, a snapshot for another sha, an unreadable protection rule) is `pending`: it waits, bounded by the
 * queue's CI wait, and is never read as green.
 */
export function classifyCi(raw: CiSnapshot, headSha: string, expected: readonly string[] = []): CiVerdict {
  const snapshot = withoutOwnMark(raw);
  if (isCiGreen(snapshot, headSha) && missingExpectedSignals(snapshot, expected).length === 0) return "green";
  if (snapshot.headSha !== headSha || !Array.isArray(snapshot.checkRuns) || !Array.isArray(snapshot.statuses)) return "pending";
  const failedRun = snapshot.checkRuns.some((c) => c.status === "completed" && !isGreenCheck(c));
  const failedStatus = snapshot.statuses.some((s) => s.state === "failure" || s.state === "error");
  return failedRun || failedStatus ? "red" : "pending";
}

export interface RunRow {
  role: string;
  status: string;
  runtime: string;
  verdict: string | null;
  /** Computed in SQL: the row is TERMINAL and its `created_at` equals the
   * greatest `created_at` among the role's terminal rows on this SHA. A
   * newer in-flight row does not displace it. */
  is_latest_terminal: boolean;
  /** Computed in SQL: this row's `created_at` equals the greatest
   * `created_at` among the rows for its role on this SHA. */
  is_latest: boolean;
  /** Computed in SQL: `created_at` is a finite timestamp. node-pg cannot
   * parse 'infinity' into a Date, so the timestamp is never read in JS. */
  ts_ok: boolean;
  /** Computed in SQL (D#6 R3b, safeguard (b)): the row is a `runner_local` runner run whose runner is of this account, not revoked,
   * and registered by someone who holds owner or admin on the account right now. False for every other row. */
  runner_admin_ok?: boolean;
  /** Computed in SQL (`installUnrecordedSql`): the run should say how the project was set up and does not. */
  install_unrecorded?: boolean;
  /** Computed in SQL: the round recorded gaps in this run's list of behaviours, sent with a fix round or only noted. */
  behaviour_unshown?: boolean;
}

/** SQL for `RunRow.runner_admin_ok`, for a query over `agent_runs` aliased `ar`. One definition, shared with the security-flag read. */
export const RUNNER_ADMIN_OK_SQL = `(ar.runtime = 'runner' AND ar.execution_mode = 'runner_local' AND ar.runner_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM runners rn
           JOIN account_members am ON am.account_id = rn.account_id AND am.user_id = rn.registered_by AND am.role IN ('owner', 'admin')
          WHERE rn.account_id = ar.account_id AND rn.id = ar.runner_id AND rn.revoked_at IS NULL))`;

/** Whether a run row's runtime counts toward the gate: `production`, or (local review on) a trusted runner's run. */
function runtimeCounts(r: RunRow, localOn: boolean): boolean {
  return r.runtime === "production" || (localOn && r.runtime === "runner" && r.runner_admin_ok === true);
}

function runtimeReason(role: GatedRole, r: RunRow, localOn: boolean): MergeBlockReason | null {
  if (runtimeCounts(r, localOn)) return null;
  // A runner run under local review that fails (b) is named as such; everything else is the old reason.
  if (localOn && r.runtime === "runner") return `runner_not_trusted_${ROLE_CODE[role]}` as MergeBlockReason;
  return `run_not_production_${ROLE_CODE[role]}` as MergeBlockReason;
}

/**
 * The reasons a REQUIRED role's runs on this SHA do not pass. The latest
 * row is the one with the greatest `created_at` (chosen in SQL); if
 * several share that exact timestamp they must ALL pass (an unresolvable
 * tie must not pick the passing one).
 */
export function roleReasons(role: GatedRole, rows: readonly RunRow[], localOn = false): MergeBlockReason[] {
  const mine = rows.filter((r) => r.role === role);
  const latest = mine.filter((r) => r.is_latest);
  // No rows, or rows but none marked latest (defence in depth): nothing can
  // be shown to have passed.
  if (latest.length === 0) return [`missing_run_${ROLE_CODE[role]}` as MergeBlockReason];
  const reasons: MergeBlockReason[] = [];
  if (latest.some((r) => r.status !== "succeeded")) reasons.push(`run_not_succeeded_${ROLE_CODE[role]}` as MergeBlockReason);
  for (const r of latest) {
    const why = runtimeReason(role, r, localOn);
    if (why !== null && !reasons.includes(why)) reasons.push(why);
  }
  if (latest.some((r) => r.verdict !== "pass")) reasons.push(`verdict_not_pass_${ROLE_CODE[role]}` as MergeBlockReason);
  return reasons;
}

/** A role that is NOT required is not demanded, but a completed rejection
 * on this SHA still vetoes. The verdict that counts is the role's latest
 * TERMINAL row: a newer pending/running/paused row does not mask it (a
 * paused re-run must not hide a needs-fix indefinitely). That row must have
 * succeeded, be a production run AND say `pass`; a failed / timed-out / unknown-status row
 * vetoes even when its envelope claims a pass. A role with no terminal row
 * is not a veto. */
export function vetoReasons(role: GatedRole, rows: readonly RunRow[], localOn = false): MergeBlockReason[] {
  const latest = rows.filter((r) => r.role === role && r.is_latest_terminal);
  const reasons: MergeBlockReason[] = [];
  if (latest.some((r) => r.status !== "succeeded")) reasons.push(`run_not_succeeded_${ROLE_CODE[role]}` as MergeBlockReason);
  // H14c-RT-1: the same definition of a pass as `roleReasons` -- succeeded,
  // production, verdict pass. A newer succeeded `local` pass must not turn
  // an older production needs-fix into a merge.
  for (const r of latest) {
    const why = runtimeReason(role, r, localOn);
    if (why !== null && !reasons.includes(why)) reasons.push(why);
  }
  if (latest.some((r) => r.verdict !== "pass")) reasons.push(`verdict_not_pass_${ROLE_CODE[role]}` as MergeBlockReason);
  return reasons;
}

/**
 * D#6 R3c (C35 section 3.3): `reviewerReasons`, with one honest change for a `runner_local` repo whose opt-in is off. There the
 * per-role runtime reasons would tell the person that reviews are missing, when every required role has a trusted runner pass on
 * this head. When that is so (the same rows clear the head under the opt-in-on rules), they are replaced by the single
 * `local_reviews_passed_advisory`. The block itself is not touched: `local_review_not_enabled` is added by the gate as before. A role
 * without a trusted pass keeps today's reasons.
 */
export function gateReviewerReasons(roles: readonly GatedRole[], rows: readonly RunRow[], mode: ReviewMode): MergeBlockReason[] {
  const reasons = reviewerReasons(roles, rows, mode);
  if (mode === "runner_local_off" && reasons.length > 0 && reviewerReasons(roles, rows, "runner_local_on").length === 0) return ["local_reviews_passed_advisory"];
  return reasons;
}

/**
 * D#598 P7c: the head whose reviewer runs stand for `headSha`, when the platform recorded a merge-only re-check of it (a merge of the
 * default branch into the branch, with the pull request's own diff unchanged). The fact is a `review_verdicts` driver event with the code
 * `merge_only_recheck`; the head that holds the runs is its `rows_<sha>` reason. Null when there is none. Only the platform writes this
 * event, after reading GitHub: a person's push cannot make one.
 */
export async function carriedRunsHead(client: PoolClient, accountId: string, workItemId: string, headSha: string): Promise<string | null> {
  const { rows } = await client.query<{ reasons: string[] }>(
    `SELECT reasons FROM work_item_driver_events
      WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_verdicts' AND code = 'merge_only_recheck' AND head_sha = $3
      ORDER BY seq DESC LIMIT 1`,
    [accountId, workItemId, headSha],
  );
  const m = /^rows_([0-9a-f]{40})$/.exec((rows[0]?.reasons ?? []).find((r) => r.startsWith("rows_")) ?? "");
  return m ? m[1]! : null;
}

export const loadRunsOnSha = (pool: Pool, accountId: string, workItemId: string, headSha: string): Promise<RunRow[]> =>
  withTenant(pool, accountId, (client) => readRunsOnSha(client, accountId, workItemId, headSha));

/** `loadRunsOnSha` on a client the caller already holds (the queue tick reads the rows in its own tenant transaction): the one definition of the rows that speak for a head. */
export async function readRunsOnSha(client: PoolClient, accountId: string, workItemId: string, headSha: string): Promise<RunRow[]> {
  // D#598 P7c: the runs of the head a merge-only re-check carried forward count for this head too (never more than one extra head).
  const carried = await carriedRunsHead(client, accountId, workItemId, headSha);
  const heads = carried === null ? [headSha] : [headSha, carried];
  // A head made by a merge of the base branch whose tester was asked for no list: what was recorded for the head it was made from still holds it.
  const listed = await readListHead(client, workItemId, carried ?? headSha);
  const listRunElsewhere = listed.headSha === (carried ?? headSha) ? null : listed.runId;
  // `envelope->>'verdict'` is NULL unless the top-level key exists, so a
  // nested or renamed verdict never reads as a pass. Rows are matched on
  // the work item AND the exact head SHA: a run on another item or on an
  // older commit is invisible here.
  // Ordering is decided here, not in JS: `created_at` can hold values
  // (infinity) that node-pg returns as strings, and a throw on one row
  // must not wedge the step's retry loop.
  const { rows } = await client.query<RunRow>(
    // A reviewer that could not run the tests is never a pass, whatever word it wrote; findings it reported hold against a later pass of its role on this head.
    // A retry (or follow-up) never hides the verdict its line already gave: where a run on the same line rejected the change, a later `pass` on that line reads as
    // that rejection. A line is a run and the runs made from it (`parent_run_id`, same role and head); a run the pipeline itself started begins a new one.
    `WITH RECURSIVE rows_on_head AS (
       SELECT a.id, a.role, a.head_sha, a.parent_run_id, a.status, a.envelope,
              EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = a.account_id AND k.run_id = a.id AND starts_with(k.idempotency_key, 'advance:')) AS pipeline
         FROM agent_runs a
        WHERE a.account_id = $1 AND a.work_item_id = $2 AND a.head_sha = ANY($3::text[]) AND a.role = ANY($4::text[])
     ), line(id, root) AS (
       SELECT c.id, c.id FROM rows_on_head c
        WHERE c.pipeline OR NOT EXISTS (SELECT 1 FROM rows_on_head p WHERE p.id = c.parent_run_id AND p.role = c.role AND p.head_sha = c.head_sha)
       UNION
       SELECT c.id, l.root FROM line l JOIN rows_on_head p ON p.id = l.id
         JOIN rows_on_head c ON c.parent_run_id = p.id AND c.role = p.role AND c.head_sha = p.head_sha AND NOT c.pipeline
     ), rejected(root, verdict) AS (
       SELECT l.root, min(${rejectionWordSql("r")}) FROM line l JOIN rows_on_head r ON r.id = l.id
        WHERE ${rejectsSql("r")}
        GROUP BY l.root
     )
     SELECT role, status, runtime,
            CASE WHEN EXISTS (SELECT 1 FROM rows_on_head e WHERE e.role = ar.role AND ${incompleteSql("e")}) THEN '${REVIEW_INCOMPLETE}'
                 WHEN ${passWordSql("ar")} AND (${environmentSql("ar")} OR ${passNotCountedSql("ar.id", "ar.account_id")}) THEN 'fail'
                 -- The round turned this run's pass, or its "could not check" that green CI would cover, into needs-fix for what its list of behaviours does not show
                 -- (review/behaviourGate.ts). Or for a criterion it could not leave to another planned part (roundDecision.ts).
                 WHEN EXISTS (SELECT 1 FROM work_item_driver_events g WHERE g.account_id = $1 AND g.work_item_id = $2 AND g.kind = 'review_verdicts' AND g.code IN ('behaviour_gaps', 'part_claim_rejected') AND g.run_id = ar.id) THEN 'needs-fix'
                 WHEN status = 'succeeded' AND ${passWordSql("ar")}
                 THEN COALESCE((SELECT x.verdict FROM line l JOIN rejected x ON x.root = l.root WHERE l.id = ar.id),
                               (SELECT min(${rejectionWordSql("e")}) FROM rows_on_head e WHERE e.role = ar.role AND ${environmentSql("e")} AND ${findingsSql("e")}),
                               'pass')
                 WHEN ${defectUnverifiableSql("ar")} THEN 'needs-fix'
                 -- With no readable list, or two different verdicts, there is nothing for green CI to cover.
                 WHEN envelope ->> 'verdict' = 'unverifiable' AND (${unreadUnverifiableSql("ar")} OR ${verdictsDifferSql("ar")}) THEN 'fail'
                 ELSE envelope ->> 'verdict' END AS verdict,
            COALESCE(created_at = max(created_at) OVER (PARTITION BY role), false) AS is_latest,
            COALESCE(
              (status IS NULL OR status <> ALL($5::text[]))
              AND created_at = max(created_at) FILTER (WHERE status IS NULL OR status <> ALL($5::text[])) OVER (PARTITION BY role),
              false
            ) AS is_latest_terminal,
            isfinite(created_at) AS ts_ok,
            COALESCE(${RUNNER_ADMIN_OK_SQL}, false) AS runner_admin_ok,
            ${installUnrecordedSql("ar")} AS install_unrecorded,
            EXISTS (SELECT 1 FROM work_item_driver_events g WHERE g.account_id = $1 AND g.work_item_id = $2 AND g.kind = 'review_verdicts' AND g.code IN ('behaviour_note', 'behaviour_sent') AND cardinality(g.reasons) > 0
                      AND (g.run_id = ar.id OR (ar.role = 'acceptance-tester' AND g.run_id = $6::uuid))) AS behaviour_unshown
       FROM agent_runs ar
      WHERE account_id = $1 AND work_item_id = $2 AND head_sha = ANY($3::text[]) AND role = ANY($4::text[])
      ORDER BY created_at DESC, id`,
    [accountId, workItemId, heads, [...ALL_GATED_ROLES], [...NON_TERMINAL_STATUSES], listRunElsewhere],
  );
  return rows;
}

/**
 * D#519 MQ3-a: the rows that speak for `headSha`. Its own rows, and, for a role with none, the rows of the head it was refreshed from,
 * but ONLY through a `head_refreshes` row, which the queue writes after it has verified a platform update-branch merge. A head with no
 * such row has its own rows and nothing else (a person's merge of the default branch carries nothing). Where the refresh's files
 * overlapped, the code reviewer's pass does not carry (see `effectiveRunRows`).
 */
export async function loadEffectiveRunsOnSha(pool: Pool, accountId: string, workItemId: string, headSha: string): Promise<RunRow[]> {
  const own = await loadRunsOnSha(pool, accountId, workItemId, headSha);
  const hops = await withTenant(pool, accountId, async (client) =>
    (await client.query<{ from_sha: string; to_sha: string; files_overlap: boolean }>(
      // A hop whose delta review was skipped because the merge touched none of the PR's files (C4 2.4) carries like a disjoint one.
      `SELECT from_sha, to_sha, (files_overlap AND delta_review_skipped IS NULL) AS files_overlap FROM head_refreshes WHERE account_id = $1 AND work_item_id = $2`,
      [accountId, workItemId],
    )).rows,
  );
  const chain: HeadRuns[] = [{ rows: own, refreshOverlap: false }];
  const seen = new Set([headSha]);
  let cur = headSha;
  while (chain.length <= MAX_REFRESHES) {
    const into = hops.filter((h) => h.to_sha === cur);
    const hop = into[0];
    if (!hop || seen.has(hop.from_sha)) break;
    // Two rows into one head would be a recording error: the stricter answer stands.
    chain[chain.length - 1]!.refreshOverlap = into.some((h) => h.files_overlap);
    chain.push({ rows: await loadRunsOnSha(pool, accountId, workItemId, hop.from_sha), refreshOverlap: false });
    seen.add(hop.from_sha);
    cur = hop.from_sha;
  }
  return chain.length === 1 ? own : effectiveRunRows(chain);
}

/**
 * The reviewer half of the gate: why the recorded runs on one head do not clear the required roles. Empty means every
 * required role has a latest succeeded production pass AND no other gated role has a terminal rejection on this head.
 * `runMergeGate` uses it, and so does anything that has to ask "would the reviewers clear this head" without the CI and
 * auto-merge halves (the platform's `fulcrumaxe/review` status), so there is one definition of it.
 */
export function reviewerReasons(roles: readonly GatedRole[], rows: readonly RunRow[], mode: ReviewMode = "cloud"): MergeBlockReason[] {
  const reasons: MergeBlockReason[] = [];
  const localOn = mode === "runner_local_on";
  if (rows.some((r) => !r.ts_ok)) reasons.push("run_timestamp_invalid");
  for (const role of roles) reasons.push(...roleReasons(role, rows, localOn));
  for (const role of ALL_GATED_ROLES) {
    if (!roles.includes(role)) reasons.push(...vetoReasons(role, rows, localOn));
  }
  return reasons;
}

/**
 * D#598 P5c-b: the one merge call for the platform's own plan write-back, pinned to the recorded head. It lives here, with the gate's other merge call, so no
 * composition root names the mutation. It carries no checks of its own: every caller must run the write-back gate first. Its caller (`runWritebackGate`) has already compared the file byte for byte and checked the switch and both locks.
 */
export function mergeRecordedHead(port: Pick<MergeGateGitHubPort, "mergePullRequest">, pr: PullRequestRef, sha: string): Promise<MergeCallOutcome> {
  return port.mergePullRequest(pr, { sha });
}

/**
 * Evaluates every gate condition for the PR's current head and either
 * merges (exactly one merge call, `sha` = that head) or marks the PR
 * "ready, human merges". Nothing here throws on a failed condition; a
 * port error propagates to the workflow step's own retry policy and is
 * never read as permission to merge.
 */
export async function runMergeGate(deps: MergeGateDeps, input: MergeGateInput): Promise<MergeGateResult> {
  // D#483 S5-j2a1: the repository's merge lease comes first, before the gate reads anything for the decision, and goes back on every exit: merged, stopped, thrown,
  // head moved, enqueued, delegated. The `finally` below is the only place it is freed. A busy repository is a wait (no marking, no merge): the caller asks again.
  const lease = deps.acquireMergeLease ? await deps.acquireMergeLease() : undefined;
  if (lease === null) return { outcome: "ready_human_merges", headSha: input.expectedHeadSha ?? "", reasons: ["merge_repo_busy"] };
  // D#483 S5-j2a2 (R-C35-2): a hold for GitHub's queue whose entry could not be read three times running. Busy, and put before a person in the words of `ordered_resource_unreadable`.
  if (lease === "unreadable_hold") return { outcome: "ready_human_merges", headSha: input.expectedHeadSha ?? "", reasons: ["merge_repo_busy", "ordered_resource_unreadable"] };
  let heldForHostQueue = false;
  try {
    const out = await runMergeGateLeased(deps, input, lease ?? undefined);
    // D#483 S5-j2c1: the runner's order now holds the credential and merges on its own clock. The lease stays with the order (freed where the order ends, or when a read of it says it is over).
    if (out.outcome === "merge_delegated" && lease?.heldUntilOrderEnds === true) heldForHostQueue = true;
    // D#483 S5-j2a2 (R-C34-F4, R-C35-4): a pull request put in GitHub's merge queue that adds an ordered-resource file keeps the lease until its entry settles (the webhook, or a read of
    // the entry after 30 minutes). Any other pull request gives it back at once, so a repository behind GitHub's queue keeps its batching.
    if (out.outcome === "merge_enqueued" && lease?.holdForHostQueue && (await addsOrderedFile(deps, input))) {
      await lease.holdForHostQueue(input.pr.prNumber);
      heldForHostQueue = true;
    }
    return out;
  } finally {
    if (lease && !heldForHostQueue) await lease.release();
  }
}

/** The reasons `mergeOrder` may answer. Anything else it answers is read as unreadable, never as "nothing". */
export const MERGE_ORDER_REASONS: readonly MergeBlockReason[] = ["merge_repo_busy", "ordered_resource_out_of_order", "ordered_resource_unreadable", "overlap_unreviewed", "runner_ordered_unsupported"];

/** D#483 S5-j2a2: the order check's reasons. A failed check is a stop (`ordered_resource_unreadable`), never a pass. */
async function mergeOrderReasons(deps: MergeGateDeps, input: MergeGateInput, headSha: string): Promise<MergeBlockReason[]> {
  if (deps.mergeOrder === undefined) return [];
  try {
    const got = await deps.mergeOrder({ accountId: input.accountId, workItemId: input.workItemId, pr: input.pr, headSha });
    return Array.isArray(got) && got.every((r) => MERGE_ORDER_REASONS.includes(r)) ? [...got] : ["ordered_resource_unreadable"];
  } catch (err) {
    reportError(err, { stage: "merge_gate.merge_order" });
    return ["ordered_resource_unreadable"];
  }
}

/** Whether the pull request adds an ordered-resource file; anything but a clear "no" is yes. */
async function addsOrderedFile(deps: MergeGateDeps, input: MergeGateInput): Promise<boolean> {
  if (deps.addsOrderedFile === undefined) return true;
  try {
    return (await deps.addsOrderedFile({ accountId: input.accountId, workItemId: input.workItemId, pr: input.pr })) !== false;
  } catch (err) {
    reportError(err, { stage: "merge_gate.adds_ordered_file" });
    return true;
  }
}

async function runMergeGateLeased(deps: MergeGateDeps, input: MergeGateInput, lease?: MergeLeaseHandle): Promise<MergeGateResult> {
  const pr = await deps.github.getPullRequest(input.pr);
  const headSha = pr.headSha;
  const reasons: MergeBlockReason[] = [];

  // A closed or merged PR is not ours to mark or merge.
  if (pr.state !== "open" || pr.merged) return { outcome: "pr_not_open", headSha: String(headSha) };
  if (pr.draft !== false) reasons.push("pr_draft");
  // D#598 P3b: a PR whose base is not the default branch is never merged here. Merging it would put the child into its parent's branch,
  // not into main. Strict equality on two strings GitHub reported: a missing, empty or different value is a stop (fail closed). After
  // D#519 MQ3 the queue keeps a stacked child waiting and retargets it, so on the normal path this does not fire; it is the backstop.
  if (typeof pr.baseRef !== "string" || pr.baseRef === "" || pr.baseRef !== pr.defaultBranch) {
    reasons.push("stacked_on_open_pr");
    let parentPr: number | null = null;
    try {
      parentPr = (await deps.stackParentPullNumber?.({ accountId: input.accountId, workItemId: input.workItemId })) ?? null;
    } catch {
      // fx-swallow-ok: the number only words the sentence; the stop above already holds and nothing merges
    }
    if (typeof parentPr === "number" && Number.isSafeInteger(parentPr) && parentPr > 0) reasons.push(`stacked_on_pr_${parentPr}`);
  }
  if (typeof headSha !== "string" || !SHA_PATTERN.test(headSha)) {
    // Without a well-formed SHA there is nothing to bind verdicts or CI to.
    reasons.push("head_sha_malformed");
    return markHuman(deps, input.pr, String(headSha), reasons);
  }

  // Two planes: the caller checked one head of this pull request; if it is not the head now, nothing below (CI, reviewer rows, the merge) is for it.
  if (input.expectedHeadSha !== undefined && input.expectedHeadSha !== headSha) {
    return { outcome: "head_moved", staleHeadSha: input.expectedHeadSha, newHeadSha: headSha };
  }
  // A reviewed head that is given must be well formed; it is never replaced by the pull request's own head.
  if (input.reviewedHeadSha !== undefined && !SHA_PATTERN.test(input.reviewedHeadSha)) {
    reasons.push("head_sha_malformed");
    return markHuman(deps, input.pr, headSha, reasons);
  }
  // Held by its label: nothing further is read, marked or started.
  if (input.labelHeld === true || pr.labelHeld === true) return { outcome: "ready_human_merges", headSha, reasons: ["label_hold"] };
  // D#598 P1d-1 (R-P1d-1): the one place every merge mechanism passes. A reason here is a stop before the merge, queue, auto-merge and delegate call sites below.
  if (input.pairedPublic === true || pr.repoPublic !== false) reasons.push(...(await authorReasons(deps, input.pr, pr)));
  const roles = gatedRoles(input);
  const evidenceHead = input.reviewedHeadSha ?? headSha;
  const rows = await loadEffectiveRunsOnSha(deps.pool, input.accountId, input.workItemId, evidenceHead);
  // A head with no reviewer rows at all has never had its reviews
  // dispatched (or a dispatch after a moved head threw before writing any):
  // request them, so a retry cannot strand a new head with no reviews.
  // A throw propagates to the step's retry, which lands here again.
  if (rows.length === 0) await deps.requestReviews(input.pr, headSha);
  const mode: ReviewMode = input.reviewMode ?? "cloud";
  reasons.push(...gateReviewerReasons(roles, rows, mode));
  // A runner_local repo whose admin has not opted in never merges on this gate, whatever the rows say.
  if (mode === "runner_local_off") reasons.push("local_review_not_enabled");

  const ci = await deps.github.getCiSnapshot(input.pr, headSha);
  const judgedCi = withoutOwnMark(ci);
  const ciGreen = isCiGreen(judgedCi, headSha) && missingExpectedSignals(ci, input.expectedSignals ?? []).length === 0;
  if (!ciGreen) reasons.push("ci_not_green");
  // A runner check that failed holds whatever GitHub shows: a required check of the repository's own says nothing about what failed. One that was not run or never
  // reported is stood in for by such a check on this head, and only when the change left the workflows alone.
  const checkStop = async (): Promise<MergeBlockReason | null> => {
    const held = (await deps.checkHold?.()) ?? null;
    if (held === null) return null;
    if (held === "failed") return "check_failed";
    if (held === "failed_old_runner") return "check_failed_old_runner";
    return input.workflowsUntouched === true && hasOwnRequiredSuccess(ci, headSha) ? null : "check_not_run";
  };
  const unchecked = await checkStop();
  if (unchecked !== null) reasons.push(unchecked);
  // Asked again with every other hold, right before the merge or enqueue call.
  const otherHold = deps.mergeHold;
  // The labels are read again there too: one may have been set while the checks above ran.
  deps = { ...deps, mergeHold: async () => (await otherHold?.()) ?? (await checkStop()) ?? ((await deps.github.getPullRequest(input.pr)).labelHeld === true ? "label_hold" : null) };
  // The round decision counts the acceptance tester's `unverifiable` as covered when CI is green on this head and ran the suites
  // (`ranEverySuite`); the gate reads the tester's own run verdict, so it applies the same rule here: that green, a succeeded latest tester run whose verdict is `unverifiable`.
  // A check run or status the repository owns must be among the green signals: our own review status can never be the only one.
  if (ciGreen && hasRepoOwnCi(ci) && ranEverySuite(ci) && reasons.includes("verdict_not_pass_acceptance_tester")) {
    const tester = rows.filter((r) => r.role === "acceptance-tester" && r.is_latest);
    if (tester.length > 0 && tester.every((r) => r.status === "succeeded" && r.verdict === "unverifiable")) {
      reasons.splice(reasons.indexOf("verdict_not_pass_acceptance_tester"), 1);
      console.log(JSON.stringify({ event: "merge_gate.unverifiable_covered_by_ci", head: headSha.slice(0, 12) }));
    }
  }
  if (mode === "runner_local_on") {
    // (c): GitHub, not a runner, decides CI and protection. Our own status must not be the only CI signal.
    if (!hasRepoOwnCi(ci) && !repoOwnCiRunning(ci)) reasons.push("repo_ci_missing");
    if (ci.baseBranchProtected !== true) reasons.push("no_branch_protection");
  }

  const allowed = await deps.isAutoMergeAllowed({ accountId: input.accountId, workItemId: input.workItemId });
  if (allowed === PUBLIC_REPO_CLAMP_HOLD) reasons.push("public_repo_clamp");
  else if (allowed !== true) reasons.push("auto_merge_not_allowed");
  if (allowed === true) reasons.push(...(input.autoMergeHolds ?? []));
  // A review with no install mark may not have run the project at all, so the cloud does not merge on it by itself: a missing mark is never permission.
  if (allowed === true && rows.some((r) => r.is_latest && r.install_unrecorded === true && (roles as readonly string[]).includes(r.role))) reasons.push("install_unrecorded");
  // Gaps nobody has pushed a fix for wait for a person, like findings after the last round: a red check that turns green on a re-run of the same head must not merge them.
  if (allowed === true && rows.some((r) => r.is_latest && r.behaviour_unshown === true && (roles as readonly string[]).includes(r.role))) reasons.push("behaviour_unshown");
  // Recorded also where a person merges anyway, so that they see it before they press.
  if ((await withTenant(deps.pool, input.accountId, (c) => readClosingState(c, input.accountId, input.workItemId))) !== "none") reasons.push("left_out_unproven");
  // Checks that are merely green are not a rule: unless the base branch requires one of the repository's own, a check that has not posted yet cannot be told from one that does not exist.
  if (allowed === true && !hasRequiredCheckOfItsOwn(ci)) reasons.push("no_required_checks");
  // D#6 M1G-a: the operator's lock. A reason is always added, so the merge call below is unreachable for a locked repo.
  if (input.humanMergeOnly === true) reasons.push("human_merge_only");
  for (const r of input.extraBlockReasons ?? []) if (!reasons.includes(r)) reasons.push(r);
  // D#483 S5-j2a2: the order check, under the lease, before the stop. Its reasons join the others and the merge call below is unreachable with one. A pull request that is not on the
  // default branch is stopped above (`stacked_on_open_pr`) and is judged against the default branch once it is retargeted.
  if (!reasons.includes("stacked_on_open_pr")) for (const r of await mergeOrderReasons(deps, input, headSha)) if (!reasons.includes(r)) reasons.push(r);

  // Bug 147: a pull request GitHub reports as conflicting gets the automatic conflict round even when a stop that only a person (or a head record) can clear also holds. Before this, such a stop
  // returned here and the merge call that would have discovered the conflict was never reached, so the conflict fix round never started. The reason is added to the stops, never in place of one.
  if (reasons.length > 0 && !reasons.includes("merge_conflict") && reasons.every((r) => CONFLICT_FIRST_STOPS.includes(r)) && (await isConflicting(deps.github, input.pr, headSha))) reasons.push("merge_conflict");
  if (reasons.length > 0) {
    return markHuman(deps, input.pr, headSha, reasons);
  }
  // The caller says this pull request is never merged by the cloud: stop before the one merge call below.
  if (input.mergeUnavailableReason !== undefined) return markHuman(deps, input.pr, headSha, [input.mergeUnavailableReason]);

  // D#694 B5: a base branch behind GitHub's merge queue is never merged directly, even where the app could bypass the queue. An unreadable queue state stops here.
  const queue = await readQueueMode(deps.github, input.pr, pr.baseRef);
  if (queue === "unknown") return markHuman(deps, input.pr, headSha, ["merge_queue_unreadable"]);
  // D#483 S5-j2a2 (R-C35-5): the lease is renewed and re-confirmed right before the merge or the enqueue. A gate that stalled and lost it merges nothing.
  if (lease?.confirm && !(await lease.confirm())) return { outcome: "ready_human_merges", headSha, reasons: ["merge_repo_busy"] };
  if (queue === "queue") return enqueueIntoQueue(deps, input.pr, headSha);

  const sent = await send(deps, headSha, () => deps.github.mergePullRequest(input.pr, { sha: headSha }), (out) => out.merged === true, input.pr);
  if ("held" in sent) return sent.held;
  const outcome = sent.out;
  if (outcome.merged === true) {
    return { outcome: "merged", headSha };
  }
  if ("delegated" in outcome) return outcome.delegated ? { outcome: "merge_delegated", headSha } : markHuman(deps, input.pr, headSha, [outcome.reason]);
  // A refused merge is classified from structured re-reads (D#519 MQ1), never from GitHub's message text and never by assuming a
  // status means one thing: 405 covers a conflict, an out-of-date branch and a protection refusal alike, and a 422 may or may not
  // be a moved head.
  const status = outcome.httpStatus;
  // A 5xx does not say whether GitHub merged: the answer can fail after the merge happened. Re-read; a pull request merged at the gated head is the gate's merge (it carries the
  // `merged_by_gate` fact and the receipt), not a person's. Only a merge GitHub attributes to a bot (our app) is claimed: a person's merge at the same head in that window is theirs.
  // An unreadable PR, one not merged at this head, or one merged by anyone else stays a stop. (Another bot's merge in the window is a stated limit.)
  if (status >= 500) {
    // fx-swallow-ok: an unreadable pull request is the stop below (merge_call_refused); nothing is claimed as merged
    const seen = await deps.github.getMergeability(input.pr, { gatedHeadSha: headSha }).catch(() => null);
    if (seen !== null && seen.merged === true && seen.headSha === headSha && seen.mergedBy === "Bot") return { outcome: "merged", headSha };
  }
  if (status !== 405 && status !== 403 && status !== 409 && status !== 422) return markHuman(deps, input.pr, headSha, ["merge_call_refused"]);
  // Re-read the PR from GitHub (never from the refusal). `getMergeability` has already polled a null `mergeable`.
  const after = await deps.github.getMergeability(input.pr, { gatedHeadSha: headSha });
  if (after.headSha !== headSha && (status === 409 || status === 422)) {
    // A moved head is not an error: review the new commit. The re-read head goes to requestReviews (and into a dispatch), so it
    // must pass the same pattern as the first read. Junk: a human decides.
    if (typeof after.headSha !== "string" || !SHA_PATTERN.test(after.headSha)) {
      return markHuman(deps, input.pr, headSha, ["head_sha_malformed"]);
    }
    await deps.requestReviews(input.pr, after.headSha);
    return { outcome: "head_moved", staleHeadSha: headSha, newHeadSha: after.headSha };
  }
  // A 409 with an unmoved head, or any refusal on a head other than the one gated, is not explained by what was read.
  if (status === 409 || after.headSha !== headSha) return markHuman(deps, input.pr, headSha, ["merge_call_refused"]);
  return markHuman(deps, input.pr, headSha, [await classifyRefusal(deps.github, input.pr, headSha, after)]);
}

/**
 * Bug 147: the stops under which a conflicting pull request is still sent to the conflict round: the ones whose only cure is a person's merge setting, and which a conflict
 * fix does not make worse. `public_head_unrecorded` is NOT here: the round's start answers review-again for a public head that is not the stamped one, so it would start nothing and loop the review. Every other stop (a reviewer, CI, the author, a draft, a stacked item, a person-managed branch, an unreviewed public head, order, a busy repository) keeps the gate's own
 * answer: no paid round runs for an item held for those. The stop itself stays in the reasons; the gate runs all its checks again once the round has put a new head up.
 */
const CONFLICT_FIRST_STOPS: readonly MergeBlockReason[] = ["human_merge_only", "auto_merge_not_allowed", "public_repo_clamp", "private_paths_left", "protected_spec_unapproved", "spec_unapproved_files_unread", "behaviour_unshown", "left_out_unproven", "install_unrecorded", "no_required_checks"];

/** Bug 147: whether GitHub now calls the pull request conflicting at the gated head. Only a clear `dirty` with `mergeable: false` counts; a read that fails or is not settled is "no" (the stop stands as it was). */
async function isConflicting(github: MergeGateGitHubPort, pr: PullRequestRef, headSha: string): Promise<boolean> {
  try {
    const m = await github.getMergeability(pr, { gatedHeadSha: headSha });
    return m.headSha === headSha && m.state === "open" && m.merged !== true && m.mergeable === false && m.mergeableState === "dirty";
  } catch {
    // fx-swallow-ok: an unreadable mergeability leaves the gate's own stop exactly as it was; the next ask reads again
    return false;
  }
}

/** D#598 P1d-1: the stop for the author of the pull request that merges. No port, a throw or an unknown answer is `unverified`, never trusted. */
async function authorReasons(deps: MergeGateDeps, ref: PullRequestRef, pr: PullRequestState): Promise<MergeBlockReason[]> {
  const login = typeof pr.authorLogin === "string" && pr.authorLogin.trim() !== "" ? pr.authorLogin : null;
  let answer: unknown = "unverified";
  try {
    if (deps.pullRequestAuthorTrust !== undefined) answer = await deps.pullRequestAuthorTrust(ref, { login, repoPublic: typeof pr.repoPublic === "boolean" ? pr.repoPublic : null });
  } catch {
    // fx-swallow-ok: an author that cannot be checked is a stop (pr_author_unverified); nothing merges and the next run asks again
  }
  return answer === "trusted" ? [] : answer === "untrusted" ? ["pr_author_untrusted"] : ["pr_author_unverified"];
}

/** D#694 B5: the port's answer, or `direct` when it has no queue; anything but a well-formed answer (or a throw) is `unknown`, never `direct`. */
async function readQueueMode(github: MergeGateGitHubPort, pr: PullRequestRef, baseRef: string): Promise<MergeQueueMode["mode"]> {
  if (github.getMergeQueueMode === undefined) return "direct";
  try {
    const m = await github.getMergeQueueMode(pr, baseRef);
    return m.mode === "queue" || m.mode === "direct" ? m.mode : "unknown";
  } catch {
    // fx-swallow-ok: an unreadable queue state is a stop for a person (merge_queue_unreadable); nothing is enqueued or merged
    return "unknown";
  }
}

/**
 * The last thing before GitHub is told to merge or enqueue, so a stop or a question that lands while the checks above ran still counts. Nothing is marked on GitHub:
 * the item is held, not ready. A read that throws merges nothing.
 */
async function heldNow(deps: MergeGateDeps, headSha: string): Promise<MergeGateResult | null> {
  const reason = deps.mergeHold ? await deps.mergeHold() : null;
  return reason === null ? null : { outcome: "ready_human_merges", headSha, reasons: [reason] };
}

/** The merge or enqueue call, after the last hold read and inside the item's claim (`claimMerge`). `merged`: GitHub answered with a merge. */
async function send<T>(deps: MergeGateDeps, headSha: string, call: () => Promise<T>, merged: (out: T) => boolean, pr: PullRequestRef): Promise<{ held: MergeGateResult } | { out: T }> {
  const held = await heldNow(deps, headSha);
  if (held !== null) return { held };
  const claim = await deps.claimMerge?.(headSha);
  if (claim !== undefined && "reason" in claim) return { held: { outcome: "ready_human_merges", headSha, reasons: [claim.reason] } };
  let answered = false;
  let made = false;
  try {
    const out = await call();
    made = merged(out);
    // A 5xx does not say whether GitHub did what was asked.
    answered = !((out as { httpStatus?: number }).httpStatus! >= 500);
    return { out };
  } finally {
    // A lost answer (a 5xx, a broken connection): the call is written down as over only once GitHub has been read again, so a press that waits for it is not
    // accepted over a merge that happened. When that read fails too, the call ends by itself (MERGE_CALL_LASTS).
    if (claim !== undefined) {
      // fx-swallow-ok: an unreadable pull request leaves the call open
      const seen = answered ? null : await deps.github.getMergeability(pr, { gatedHeadSha: headSha }).catch(() => null);
      if (answered || seen !== null) await claim.done(made || (seen?.merged === true && seen.headSha === headSha));
    }
  }
}

/** D#694 B5: the one enqueue call, bound to the gated head. A moved head is classified from a re-read, as for the direct merge. */
async function enqueueIntoQueue(deps: MergeGateDeps, pr: PullRequestRef, headSha: string): Promise<MergeGateResult> {
  if (deps.github.enqueuePullRequest === undefined) return markHuman(deps, pr, headSha, ["merge_queue_unavailable"]);
  // TWO-LANE-QUEUE: ask for the front of the queue only when the composition root's rule says so. A rule that cannot answer is "no jump" (the plain enqueue is always safe).
  let want: "jump" | "throttled" | "none" = "none";
  if (deps.queueJump !== undefined) {
    try {
      want = await deps.queueJump(pr);
    } catch {
      // fx-swallow-ok: a jump rule that cannot be read means no jump; the pull request is enqueued at the back, which is what every other enqueue does
    }
  }
  const host = deps.github.enqueuePullRequest.bind(deps.github);
  // GitHub refuses to enqueue what is already queued (a person's Check the merge after a long silence): the entry it has is the answer, read back, never assumed.
  let found = false;
  let unmergeable = false;
  const enqueue = async (ref: PullRequestRef, args: { expectedHeadOid: string; jump?: boolean }): Promise<EnqueueOutcome> => {
    try {
      return await host(ref, args);
    } catch (err) {
      const now = (await deps.github.getQueueEntry?.(ref).catch(() => null)) ?? null;
      if (now === null || now.entry === null || now.headSha !== headSha) throw err;
      // An entry GitHub cannot merge is not "queued": nothing would come of waiting for it.
      if (now.entry.state === "unmergeable") {
        unmergeable = true;
        return { enqueued: false, reason: "head_moved" };
      }
      found = true;
      return { enqueued: true, via: "queue", entryId: now.entry.id, position: now.entry.position };
    }
  };
  const sent = await send(deps, headSha, () => enqueue(pr, want === "jump" ? { expectedHeadOid: headSha, jump: true } : { expectedHeadOid: headSha }), () => false, pr);
  if ("held" in sent) return sent.held;
  if (unmergeable) return markHuman(deps, pr, headSha, ["merge_call_refused"]);
  const out = sent.out;
  if (out.enqueued) {
    const jump = out.via === "queue" && out.jump !== undefined ? out.jump : want === "throttled" ? "throttled" : undefined;
    const enqueued: Extract<MergeGateResult, { outcome: "merge_enqueued" }> = { outcome: "merge_enqueued", headSha, entryId: out.entryId, position: out.position, via: out.via, ...(jump !== undefined ? { jump } : {}), ...(found ? { foundInQueue: true as const } : {}) };
    if (deps.onEnqueued !== undefined) {
      try {
        await deps.onEnqueued(enqueued);
      } catch (err) {
        // fx-swallow-ok: the entry is already in GitHub's queue, so the ordered-resource hold must still be taken after this returns; step 5 writes the same fact under the same keys
        reportError(err, { stage: "merge_gate.on_enqueued" });
      }
    }
    return enqueued;
  }
  if (out.reason === "unavailable") return markHuman(deps, pr, headSha, ["merge_queue_unavailable"]);
  const after = await deps.github.getMergeability(pr, { gatedHeadSha: headSha });
  if (after.headSha !== headSha) {
    if (typeof after.headSha !== "string" || !SHA_PATTERN.test(after.headSha)) return markHuman(deps, pr, headSha, ["head_sha_malformed"]);
    await deps.requestReviews(pr, after.headSha);
    return { outcome: "head_moved", staleHeadSha: headSha, newHeadSha: after.headSha };
  }
  // GitHub said the head differs and a re-read says it does not: not explained by what was read.
  return markHuman(deps, pr, headSha, ["merge_call_refused"]);
}

/**
 * D#519 MQ1: the reason for a refused merge, from the re-read `mergeable` and `mergeable_state` (and the compare, to tell an
 * out-of-date branch from a protection rule). Fails closed: `mergeable: null` after the poll bound, an unknown state and a state that
 * contradicts `mergeable` all stay `merge_call_refused`, and nothing here ever calls the merge endpoint again.
 */
async function classifyRefusal(github: MergeGateGitHubPort, pr: PullRequestRef, headSha: string, m: PullRequestMergeability): Promise<MergeBlockReason> {
  if (m.mergeable === null) return "merge_call_refused";
  if (m.mergeableState === "dirty") return m.mergeable === false ? "merge_conflict" : "merge_call_refused";
  if (m.mergeableState === "behind") return "branch_behind";
  if (m.mergeableState !== "blocked") return "merge_call_refused";
  // Blocked. When the repo requires up-to-date branches and the head lacks base commits, the branch is what is out of date.
  try {
    if (await github.requiresUpToDateBranch(pr)) {
      const cmp = await github.compareToBase(pr, headSha);
      if (cmp.behindBy > 0) return "branch_behind";
    }
  } catch {
    // fx-swallow-ok: the extra read only refines which stop this is; when it cannot be made the generic protection stop stands and nothing merges
  }
  return "branch_protection_refused";
}

async function markHuman(
  deps: MergeGateDeps,
  pr: PullRequestRef,
  headSha: string,
  reasons: MergeBlockReason[],
): Promise<MergeGateResult> {
  await deps.github.markReadyForHumanMerge(pr, { headSha, reasons });
  return { outcome: "ready_human_merges", headSha, reasons };
}

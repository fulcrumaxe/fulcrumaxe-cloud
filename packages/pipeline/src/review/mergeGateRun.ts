import { SPEC_JUDGED_CODE } from "@fx/core/src/work-items/specApproval.js";
import { GATE_ASK_HELD, isMergeHoldReason, mergeHoldReason, readMergeStartHold, recordHeldStart, STATUS_ASK_KEY, STATUS_WRITE_TRIES } from "@fx/core/src/work-items/heldStarts.js";
import { landedInDefaultBranch } from "@fx/core/src/repos/planePushRecord.js";
import { readPersonRemovalHold } from "@fx/core/src/work-items/queueRemovalHold.js";
import { endMergeCall, isLockTimeout, lockMergeDecision, readStageAgainstMerge, readStandingObjection, startMergeCall } from "@fx/core/src/work-items/personObjection.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { PLANE_MERGE_ORDER_DEADLINE_MINUTES } from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { enqueueDedupeKey, enqueueGeneration, recordDriverEvent, toCode, protectedFileReason, SEEN_IN_QUEUE_REASON } from "@fx/core/src/work-items/driverEvents.js";
import { PERSON_REQUEUE_REASON, queueAgainPending } from "@fx/core/src/work-items/queueIntent.js";
import { readStackParentPull } from "@fx/core/src/work-items/stackParentPull.js";
import { readPrivateOnlyNeeds } from "@fx/core/src/work-items/privateNeeds.js";
import { humanMergeOnly } from "@fx/db/src/humanMergeOnly.js";
import { reportError } from "@fx/telemetry";
import { decideQueueJump, JUMP_REFUSED_REASON, JUMP_THROTTLED_REASON, QUEUE_JUMP_REASON, type QueueJumpSettings } from "./queueJump.js";
import { readMergeDial, type MergeDial } from "@fx/db/src/mergeDial.js";
import { clampForVisibility, type ClampVisibility } from "@fx/db/src/publicRepoClamp.js";
import { recordMergeReceiptOn, type MergeReceiptCall, type MergeReceiptResult } from "@fx/db/src/mergeReceipt.js";
import { autoMergeAllowed } from "@fx/trust";
import { readRecordedRunnerPullRequest } from "@fx/runner";
import { createGitHubMergeGatePort, isLocalGitHubHttp, type GitHubHttp, type LocalGitHubHttp, type MergeQueueDocuments } from "../build/githubMergePort.js";
import { createPullRequestAuthorTrust } from "../build/authorTrust.js";
import { carriedRunsHead, gateReviewerReasons, loadRunsOnSha, runMergeGate, hasOwnRequiredSuccess, PUBLIC_REPO_CLAMP_HOLD, RUNNER_ADMIN_OK_SQL, SHA_PATTERN, type MergeBlockReason, type ReviewMode } from "../build/mergeGate.js";
import { readCheckHold } from "./checkHold.js";
import { listChangedFiles, listChangedFilesLocal, postReviewStatus, type ListFilesResult } from "./githubReads.js";
import type { ChangedFile } from "./securityTrigger.js";
import { checkPublicContent, type ContentCheck } from "./publicContentMatch.js";
import { acquireMergeLease, orderHolder, readHostHoldState } from "../mergeQueue/mergeLease.js";
import { createMergeOrder } from "../mergeQueue/mergeOrderCheck.js";
import { loadReviewContext, type ReviewContext } from "./context.js";
import type { PublicPullRequest, PublicPullRequestLookup } from "./publicPullRequest.js";
import { reviewPlanFor } from "./reviewPlan.js";
import { securityTriggers } from "./securityTrigger.js";
import { isProtectedPath, outsideSpecList, touchesProtectedPath } from "./specList.js";
import { attestGate1Head, gate1AttestEnabled, GATE1_CONTEXT } from "./gate1Attest.js";
import { readGate1CreatorFor } from "./gate1Creator.js";

/**
 * D#483 P3: the merge gate for one work item whose reviewers have passed, with the real GitHub port.
 *
 * In order:
 *  1. Read the pull request's head (the gate's own port does, and it is the head every later step binds to).
 *  2. Work out who is required on THAT head: the same `reviewPlanFor` the driver used, with the diff check re-run on the
 *     head's files and the code reviewer's security flag read from its recorded run on that head.
 *  3. Owner ruling B: when every required reviewer passed on that head BY OUR RECORDS (the same `reviewerReasons` the gate
 *     applies, vetoes included), post the commit status `fulcrumaxe/review` = success on it. That is the CI signal for a
 *     repository without CI; a repository with CI must pass its own checks too, because the gate still requires every
 *     check and status on the commit to be green.
 *  4. `runMergeGate`, with `autoMergeAllowed` from `@fx/trust` over the repository's guard settings as written. Nothing
 *     here decides to merge: the gate merges (with GitHub's `sha` parameter) or marks the PR for a person.
 *  5. Record the outcome as driver events (the gate's outcome code and its block reasons; whether the status was
 *     posted; that the gate itself merged).
 *
 * D#6 R3b (C12 section 1): for a `runner_local` repo the reviewers ran on the customer's machine. When the repo's admin has turned
 * on auto-merge for runner reviews (`LocalReviewOptInPort`, stored in repo_local_review_optins by migration 0733 and read by `createPgLocalReviewOptIn`; off with no stored opt-in, and off on any failure to read it),
 * a trusted runner's verdict counts, the repo's own CI and branch protection are required (see build/mergeGate.ts), and the
 * status description says "Local review". With it off, the gate never merges such a repo.
 *
 * Failure: a GitHub read that fails throws (the step's own retry), never "merge anyway". The status post is best
 * effort: if it fails the gate still runs and, for a repository with no other CI, says `ci_not_green`; the failure is
 * recorded.
 */

/**
 * D#6 R3b, safeguard (a): whether an owner or admin of the repo's account turned on auto-merge for runner reviews on this one
 * repo. R2b adds the stored setting (0733) and the real port (`createPgLocalReviewOptIn`); a caller that passes none gets off.
 * A throw is off too.
 */
export interface LocalReviewOptInPort {
  enabled(input: { accountId: string; repoId: string }): Promise<boolean>;
}
export const localReviewOptInOff: LocalReviewOptInPort = { enabled: async () => false };

export interface MergeGateRunInput {
  accountId: string;
  workItemId: string;
  prNumber: number;
  /**
   * The GO phase of a paired `runner_local` item's merge order: the whole gate again from fresh reads, with the content attested by the runner for the fixed
   * shas. The security trigger and the tier come from `attestation.paths`; `same: false` adds `public_head_not_reviewed`; the live public head must be the
   * attested one and the live private head the attested reviewed head (else `head_moved`). No `fulcrumaxe/review` status is posted and none is read as authority.
   */
  goPhase?: { attestation: GoAttestation; orderId?: string };
  /** D#519 MQ3-b: the signals that were green on the reviewed head, for a head the queue refreshed (see `missingExpectedSignals`). */
  expectedSignals?: readonly string[];
  /**
   * D#519 MQ3-b: the head the caller checked CI on. The gate stops with `head_moved` if the pull request's head is any other commit when
   * it reads it, so a push (or a force-push back to an older head) after the caller's check can never be merged on that check. A paired
   * item's own binding (below) takes precedence.
   */
  expectedHeadSha?: string;
  /**
   * D#483 S5-j2a1: the caller is the merge queue's tick, which already holds the repository's slot (an `in_flight` entry); the slot is its exclusion, so the gate takes no
   * merge lease. Every other caller takes one: a direct merge and a queue slot exclude each other on a repository.
   */
  underQueueSlot?: true;
  /** The queue saw a hold label on the pull request: the gate only records `label_hold` (see `MergeGateInput.labelHeld`). */
  labelHeld?: true;
}

/** D#483 S5-j2c1: how long a runner's order lease is written for: the order's own deadline. A read of the order, not this length, decides whether it still holds. */
const ORDER_LEASE_SECONDS = PLANE_MERGE_ORDER_DEADLINE_MINUTES * 60;

export type StatusOutcome = "posted" | "skipped" | "failed";

type MergeGateRunOutcome = "merged" | "merge_delegated" | "merge_enqueued" | "ready_human_merges" | "pr_not_open" | "head_moved";
/** What the gate's merge landed: the merged pull request's number (the public one for a paired item), and the branch it is on, read after the merge (`landedInDefaultBranch`; `null`: not known). */
export interface LandedPublicMerge {
  prNumber: number;
  intoDefault: boolean | null;
}
export type MergeGateRunResult = { outcome: "refused"; reason: string } | { outcome: MergeGateRunOutcome; headSha: string; reasons: MergeBlockReason[]; status: StatusOutcome; landed?: LandedPublicMerge };
/** The go phase's answer: a `runner_local` repository is never put in GitHub's merge queue (D#694 B5 is the hosted path only), so `merge_enqueued` cannot come back. */
export type MergeGateGoResult = { outcome: "refused"; reason: string } | { outcome: Exclude<MergeGateRunOutcome, "merge_enqueued">; headSha: string; reasons: MergeBlockReason[]; status: StatusOutcome };

/**
 * Two planes, `runner_local`: what the customer's runner attests about the CONTENT of the two commits (fixed shas; the runner has the git objects, the cloud
 * must not). `paths` is the public change set, `incomplete` means the runner could not know (it implies `same` false). The go phase uses nothing else about
 * content: its security trigger and tier rest on these paths, never on a live file list.
 */
export interface GoAttestation {
  reviewedHead: string;
  publicHead: string;
  same: boolean;
  incomplete: boolean;
  paths: readonly string[];
  /**
   * D#483 S5-j2c1: the runner's latest hello listed `ordered_facts_v1`, and, when it sent one, its ordering fact (shas, a closed verdict and code characters; its word is a hint, combined with
   * the cloud's own lease and gate). A capable runner with no fact is read as `unknown`. Absent `orderedCapable`: a runner without the capability.
   */
  orderedCapable?: boolean;
  ordered?: { verdict: "ok" | "none" | "out_of_order" | "unknown"; resource?: string; key?: string; highest?: string; tip_sha: string; behind: boolean; overlap: boolean };
}

/**
 * The hand-over of a paired `runner_local` item's merge, called by the gate's single merge call site once every condition is met. The ORDER phase places a
 * merge order; the GO phase authorizes the single write credential. Either answers `delegated: true`, or `delegated: false` with the reason a person sees.
 * Nothing here merges, and the gate never learns what the credential is.
 */
export type MergeDelegate = (
  args: { accountId: string; workItemId: string; sha: string; reviewedHead: string },
  /** D#694 B7-1: the code repository's merge mode as the gate read it through the fence; the runner is told it and re-reads it. */
  context: { mergeMode: "queue" | "direct" },
) => Promise<{ delegated: true } | { delegated: false; reason: MergeBlockReason }>;

/** The pull request the item's runner run recorded with its `done` (its number and run branch), or null: the item's OWN pull request, which the reviewers judged. */
export async function readItemRecordedPullRequest(pool: Pool, accountId: string, workItemId: string): Promise<{ number: number; branch: string } | null> {
  const recorded = await withTenant(pool, accountId, (client) => readRecordedRunnerPullRequest(client, { accountId, workItemId }));
  return recorded === null ? null : { number: recorded.number, branch: recorded.branch };
}

/** Whether this head's code-reviewer run set the security flag: a succeeded production run whose envelope says `security_review_needed` is exactly true. */
export async function reviewerFlaggedSecurity(pool: Pool, accountId: string, workItemId: string, headSha: string, localOn: boolean): Promise<boolean> {
  return withTenant(pool, accountId, async (client) => {
    // D#598 P7c: a head carried forward by a merge-only re-check keeps the flag its reviewed head's code reviewer set.
    const carried = await carriedRunsHead(client, accountId, workItemId, headSha);
    // Amended for runner_local repos with local review on (D#6 C12): a trusted runner's run counts here exactly as it does in the gate.
    const { rows } = await client.query<{ flagged: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM agent_runs ar
          WHERE ar.account_id = $1 AND ar.work_item_id = $2 AND ar.head_sha = ANY($3::text[]) AND ar.role = 'code-reviewer'
            AND ar.status = 'succeeded' AND (ar.runtime = 'production' OR ($4::boolean AND ${RUNNER_ADMIN_OK_SQL}))
            AND (ar.envelope -> 'security_review_needed') = 'true'::jsonb
       ) AS flagged`,
      [accountId, workItemId, carried === null ? [headSha] : [headSha, carried], localOn],
    );
    return rows[0]?.flagged === true;
  });
}

/** A workflow, or an action of the repository's own that a workflow runs. */
const WORKFLOW_PATH = /^\.github\/(workflows|actions)\//i;

/**
 * The GitHub port the review stage reads through, for one item's pull request: the merge gate's port, over the injected transport. For a
 * `runner_local` repo it is built on the local-only client and the run's recorded branch (D#6 R3c), and a transport that is not the local-only
 * one is refused before a call. The merge gate and the CI wait (ciWait.ts) both use it, so they read the same way.
 */
export function createReviewGitHubPort(deps: { pool: Pool; http: GitHubHttp; queueDocuments?: MergeQueueDocuments; pairedQueueReads?: boolean }, ctx: ReviewContext, ids: MergeGateRunInput & { recordedBranch?: string }) {
  const { pool, http } = deps;
  const { accountId, workItemId, prNumber } = ids;
  const localHttp = ctx.executionMode === "runner_local" ? http : null;
  if (localHttp !== null && !isLocalGitHubHttp(localHttp)) throw new Error("merge gate: a runner_local repo needs the local-only GitHub client");
  return createGitHubMergeGatePort({
    http,
    ...(deps.queueDocuments !== undefined ? { queueDocuments: deps.queueDocuments } : {}),
    ...(deps.pairedQueueReads === true ? { pairedQueueReads: true } : {}),
    ...(localHttp !== null && isLocalGitHubHttp(localHttp)
      ? {
          local: {
            http: localHttp,
            // The branch the run recorded with its `done`. The pull request the workflow found must be that one.
            recordedBranch: async () => {
              // A paired item's PUBLIC pull request: its branch is the one our own push record names (`plane_pushes.branch`), not a run's.
              if (ids.recordedBranch !== undefined) return ids.recordedBranch;
              const recorded = await withTenant(pool, accountId, (client) => readRecordedRunnerPullRequest(client, { accountId, workItemId }));
              if (recorded === null || recorded.number !== prNumber) throw new Error("merge gate: the pull request is not the run's recorded one");
              return recorded.branch;
            },
          },
        }
      : {}),
    resolveRepo: async () => ({ owner: ctx.owner, name: ctx.name }),
    // The block reasons are recorded as a driver event below, right after the gate answers: that is the marking.
    markReadyForHumanMerge: async () => undefined,
    mergeMethod: "squash",
  });
}

/**
 * Two planes. A paired item has a private pull request (the run branch's copy, which the reviewers judged) and a public one on the code repository (the
 * one that can merge: private main only moves by sync commits). When `publicPlane` is given and the item has an open public pull request (its `read`), the gate reads and merges THAT pull request at its live head: its CI and required contexts, its changed files (for the
 * security and tier decisions), the review status and the merge. Reviewer records stay bound to the private head the reviewers judged, because that
 * is the commit they saw; the two heads are different commits by construction. What binds the public head to the platform's own push is its stamp
 * (`plane_pushes.head_sha`): a live head that is not the stamped one (and no person took the branch over) adds `public_head_unrecorded`, so nothing
 * merges. The auto-merge opt-in, the operator's human-merge lock and every ruleset refusal apply unchanged, and a refused merge stays a human merge.
 * The private copy is not merged here. A paired item whose public pull request is not open (not opened yet, closed, merged) stops with `public_pr_not_open`:
 * the private copy never merges in its place, in either runtime.
 *
 * A `runner_local` repo is judged the same way, on the public pull request, but through the local-only fence (paths and states, never contents), and the
 * cloud never merges it: the fence for the code repository leaves out the merge call, and the gate stops with `runner_merge_unavailable` when every other
 * condition is met. What the fence cannot read (the trees that prove the public head holds what was reviewed) is not checked here; the changed paths of both
 * pull requests stand in for the security trigger and the tier, and a person merges.
 */
export type OpenPublicHttp = (ctx: { repoId: string; owner: string; name: string; executionMode: string }) => Promise<GitHubHttp>;

export interface PublicPlanePort {
  open: OpenPublicHttp;
  /** Finds the item's public pull request (`readPublicPullRequest(pool)`); injected so this file names no repository or plane. */
  read: PublicPullRequestLookup;
}

/**
 * D#598 P1d-1: the inputs of the author rule that only the web app knows: the platform's own App bot logins and the intake allowlist. Absent, nobody is trusted by
 * either (an author is then trusted only on an `admin` or `maintain` permission read), so leaving it out only narrows who merges.
 */
export interface AuthorTrustInputs {
  botLogins(): Promise<readonly string[]>;
  allowlist(): readonly string[] | null;
}

/** D#6 R3b: how a repo's reviews are judged. Only a runner_local repo with the admin's opt-in on is "on"; a failed read is off. The gate and the merge queue's tick both read it here. */
export async function reviewModeOf(optIn: LocalReviewOptInPort | undefined, accountId: string, ctx: Pick<ReviewContext, "executionMode" | "repoId">): Promise<ReviewMode> {
  if (ctx.executionMode !== "runner_local") return "cloud";
  const optedIn = await (optIn ?? localReviewOptInOff).enabled({ accountId, repoId: ctx.repoId }).then((v) => v === true, () => false);
  return optedIn ? "runner_local_on" : "runner_local_off";
}

/**
 * D#483 S5-j2f: what the merge gate reads about an item's reviews before it judges a head: the review mode, and the security flag the head's code reviewer set. The merge queue's tick
 * asks it for the head a conflict round left, so it judges that head by the gate's own rule. A context that cannot be loaded throws: the caller reads that as no evidence.
 */
export async function readReviewJudgement(pool: Pool, optIn: LocalReviewOptInPort | undefined, input: { accountId: string; workItemId: string; headSha: string }): Promise<{ mode: ReviewMode; flagged: boolean }> {
  const loaded = await loadReviewContext(pool, input.accountId, input.workItemId);
  if (!loaded.ok) throw new Error(`review judgement: ${loaded.reason}`);
  const mode = await reviewModeOf(optIn, input.accountId, loaded.ctx);
  return { mode, flagged: await reviewerFlaggedSecurity(pool, input.accountId, input.workItemId, input.headSha, mode === "runner_local_on") };
}

/**
 * D#6 CLOUD-POSTS-FX-GATE1 PR 1c/1e: for a cloud item (a paired item, runner_local or hosted, whose code repository is listed in `FX_GATE1_ATTEST_REPOS`), the gate counts
 * `fx-gate1` only when our App's bot posted it. `ourLogin` is the login of the App that serves the item's repository. Unlisted, or absent: no read, as before.
 */
export interface Gate1StatusCheck {
  repos: ReadonlySet<string>;
  ourLogin: (repoId: string) => Promise<string>;
  /**
   * An item already in flight when the setting went on never met the review round's attester. With `attest: true` the gate attests the head it is about to
   * judge when our success is not on it (the same attester, rules and writes the CI wait uses). Only for a code-repository client that holds the attester's
   * fence entries (the order phase's, or a hosted one); the go phase's read-only client leaves it off.
   */
  attest?: boolean;
}

export type MergeGateRunDeps = { pool: Pool; http: GitHubHttp; localReviewOptIn?: LocalReviewOptInPort; publicPlane?: PublicPlanePort; mergeDelegate?: MergeDelegate; queueDocuments?: MergeQueueDocuments; authorTrust?: AuthorTrustInputs; gate1Status?: Gate1StatusCheck; /** TWO-LANE-QUEUE: the jump rule (switch, eligible repositories, throttle). Absent: no jump, as before. */ queueJump?: QueueJumpSettings; /** D#845 ON-10e2b: the live read of whether the DIAL's repo (the private one of a pair) is private. Anything but "private" (a failed read included): the merge dial reads `ask`, so a public repo never auto-merges. Required, so no caller can leave it out. */ repoVisibility: (accountId: string, repoId: string) => Promise<ClampVisibility> };

export function runMergeGateForItem(deps: MergeGateRunDeps, input: MergeGateRunInput & { goPhase: { attestation: GoAttestation; orderId?: string } }): Promise<MergeGateGoResult>;
export function runMergeGateForItem(deps: MergeGateRunDeps, input: MergeGateRunInput): Promise<MergeGateRunResult>;
export async function runMergeGateForItem(deps: MergeGateRunDeps, input: MergeGateRunInput): Promise<MergeGateRunResult> {
  const { pool, http } = deps;
  const { accountId, workItemId, prNumber } = input;
  const loaded = await loadReviewContext(pool, accountId, workItemId);
  if (!loaded.ok) return { outcome: "refused", reason: loaded.reason };
  const ctx = loaded.ctx;
  // D#6 R3b: how this repo's reviews are judged. Only a runner_local repo with the admin's opt-in on is "on"; a failed read is off.
  const reviewMode = await reviewModeOf(deps.localReviewOptIn, accountId, ctx);
  const debaterEnabled = ctx.debaterMode === "always" || ctx.debaterMode === "feature_critical";

  const pr = { repoId: ctx.repoId, prNumber };
  // D#6 R3c: a runner_local repo's whole review and merge path goes through the local-only client. Anything else refuses before a call.
  const runnerLocal = ctx.executionMode === "runner_local";
  const localHttp = runnerLocal ? http : null;
  const port = createReviewGitHubPort({ pool, http, ...(deps.queueDocuments !== undefined ? { queueDocuments: deps.queueDocuments } : {}) }, ctx, { accountId, workItemId, prNumber });

  // 1. The head the reviewers judged (the item's own pull request), and, for a paired item, the public pull request that merges.
  const head = await port.getPullRequest(pr);
  const headSha = head.headSha;
  const go = input.goPhase;
  if (go !== undefined) {
    // The go phase only exists for a paired runner_local item, and only for the private head the order was placed for.
    if (!runnerLocal || deps.publicPlane === undefined || deps.mergeDelegate === undefined) return { outcome: "refused", reason: "go_not_applicable" };
    if (headSha !== go.attestation.reviewedHead) return { outcome: "head_moved", headSha, reasons: [], status: "skipped" };
  }
  const lookup = deps.publicPlane !== undefined ? await deps.publicPlane.read(accountId, workItemId) : null;
  const publicPr: PublicPullRequest | null = lookup?.pr ?? null;
  // Paired: the repository has a pairing, whether or not its public pull request is open.
  const paired = lookup !== null;
  let mergeHttp = http;
  let mergeTarget = { owner: ctx.owner, name: ctx.name, prNumber };
  let mergePort = port;
  let mergeRef = pr;
  let mergeHead = headSha;
  let mergeOpen = head.state === "open" && !head.merged;
  let mergeBaseRef = head.baseRef;
  const extraBlockReasons: MergeBlockReason[] = [];
  let workflowsUntouched = false;
  const readHold = () => withTenant(pool, accountId, (client) => readCheckHold(client, { accountId, workItemId, repoId: ctx.repoId, head: headSha }));
  let humanLocked = humanMergeOnly(ctx.ghRepoId);
  // The numeric GitHub id of the repository that merges (the code repository for a paired item): what a hold for GitHub's queue is keyed on, so a rename changes nothing.
  let mergeGhId: string | null = ctx.ghRepoId;
  // A paired item merges its public pull request or nothing: the private copy is never the fallback.
  if (paired && publicPr === null) extraBlockReasons.push("public_pr_not_open");
  if (publicPr !== null && deps.publicPlane !== undefined) {
    mergeHttp = await deps.publicPlane.open({ repoId: ctx.repoId, owner: publicPr.owner, name: publicPr.name, executionMode: ctx.executionMode });
    mergeTarget = { owner: publicPr.owner, name: publicPr.name, prNumber: publicPr.number };
    mergePort = createReviewGitHubPort({ pool, http: mergeHttp, pairedQueueReads: true, ...(deps.queueDocuments !== undefined ? { queueDocuments: deps.queueDocuments } : {}) }, { ...ctx, owner: publicPr.owner, name: publicPr.name }, { accountId, workItemId, prNumber: publicPr.number, recordedBranch: publicPr.branch });
    // The operator's lock names a repository by its GitHub id: either half of the pairing listed means a person merges.
    const publicGhId = await readRepoGhId(mergeHttp, publicPr.owner, publicPr.name);
    mergeGhId = publicGhId === null ? null : String(publicGhId);
    if (!humanLocked) humanLocked = humanMergeOnly(publicGhId);
    // Defence in depth for `runner_local`: the cloud never calls merge on this pull request, whatever client it was given. The gate's merge call site is the
    // delegate (an order, or the single write credential) when one is wired, and a refusal to merge otherwise.
    if (runnerLocal) {
      const delegate = deps.mergeDelegate;
      const read = mergePort;
      // D#694 B7-1 (C9): the code repository's mode is read through the fence's queue reads. `unknown` stops the gate (`merge_queue_unreadable`); `queue` and `direct` alike go
      // to the delegate, which carries the mode to the runner: the cloud never merges or enqueues here, and the enqueue document is not on the fence.
      mergePort = {
        ...mergePort,
        getMergeQueueMode: async (ref, baseRef) => {
          const m = await read.getMergeQueueMode!(ref, baseRef);
          return m.mode === "unknown" ? m : { mode: "direct", source: "paired_runner" };
        },
        mergePullRequest: async (_ref, { sha }) => {
          if (delegate === undefined) throw new Error("merge gate: the cloud does not merge a runner_local repository's pull request");
          const mode = (await read.getMergeQueueMode!(mergeRef, mergeBaseRef)).mode;
          if (mode === "unknown") return { merged: false, delegated: false, reason: "merge_queue_unreadable" };
          const out = await delegate({ accountId, workItemId, sha, reviewedHead: headSha }, { mergeMode: mode });
          return out.delegated ? { merged: false, delegated: true } : { merged: false, delegated: false, reason: out.reason };
        },
      };
    }
    // PR 1c: the CI read the gate makes. An `fx-gate1` on the head that our App's bot did not post (A17, read right after the snapshot), or any check run
    // named `fx-gate1`, is not counted: it reads as failed, and the gate stops with `gate1_status_foreign` (the reason joins the caller's stops, which the
    // gate reads after its CI read).
    // PR 1e: both paths, by the client the code repository was opened with: a runner_local pair's fenced client reads who posted it through A17, a hosted
    // pair's plain merge_gate client through REST `commits/{sha}/statuses`. Either way an unreadable answer is a throw, never green.
    const g1 = deps.gate1Status;
    if (g1 !== undefined && gate1AttestEnabled(g1.repos, publicPr.owner, publicPr.name)) {
      const statusHttp = mergeHttp;
      const code = { owner: publicPr.owner, name: publicPr.name };
      const ci = mergePort;
      const foreign = () => {
        if (!extraBlockReasons.includes("gate1_status_foreign")) extraBlockReasons.push("gate1_status_foreign");
      };
      mergePort = {
        ...mergePort,
        getCiSnapshot: async (ref, sha, opts) => {
          let snap = await ci.getCiSnapshot(ref, sha, opts);
          const hasStatus = (x: typeof snap) => x.statuses.some((s) => s.context === GATE1_CONTEXT);
          let loginRead: string | null = null;
          const login = async () => (loginRead ??= await g1.ourLogin(ctx.repoId));
          let who = hasStatus(snap) ? await readGate1CreatorFor(statusHttp, { ...code, sha }, await login()) : null;
          // An item in flight before the setting went on never met the CI wait's attester: when our success is not on the head (none, or someone else's), the head
          // is attested now (only a head the platform pushed), then GitHub is read again. A wait is the gate's own pending answer; a posted failure is the failure path.
          let waiting = false;
          if (g1.attest === true && !(who !== null && who.ours && who.state === "SUCCESS") && !publicPr.managedByPerson && publicPr.stampedHead === sha) {
            const out = await attestGate1Head(statusHttp, { repos: g1.repos, ...code, number: publicPr.number, sha, ourLogin: login, readHead: async () => (await ci.getPullRequest(ref)).headSha });
            if (out.kind === "posted" || out.kind === "already") {
              snap = await ci.getCiSnapshot(ref, sha, opts);
              who = hasStatus(snap) ? await readGate1CreatorFor(statusHttp, { ...code, sha }, await login()) : null;
              // A read right after our own post can still lag behind it: on a success (posted or already), one more read before the gate would stop as
              // foreign on a head where our own success was just posted. A posted failure takes the failure path below on this one read, as before.
              if (!(who !== null && who.ours && who.state === "SUCCESS") && (out.kind === "already" || out.state === "success")) {
                snap = await ci.getCiSnapshot(ref, sha, opts);
                who = hasStatus(snap) ? await readGate1CreatorFor(statusHttp, { ...code, sha }, await login()) : null;
                if (!(who !== null && who.ours && who.state === "SUCCESS")) waiting = true;
              }
            } else if (out.kind !== "off") waiting = true;
          }
          // Our App only ever posts fx-gate1 as a commit STATUS. A CHECK RUN of that name (any app, any state) is someone else's: it reads as a failed
          // run and the gate stops as foreign, whether or not a status of ours is also there.
          if (snap.checkRuns.some((c) => c.name === GATE1_CONTEXT)) {
            foreign();
            snap = { ...snap, checkRuns: snap.checkRuns.map((c) => (c.name === GATE1_CONTEXT ? { ...c, status: "completed", conclusion: "failure" } : c)) };
          }
          // The attester said wait: ours is not on the head yet, so the gate waits on it (a pending fx-gate1, even where the branch does not list it as required)
          // instead of stopping as foreign or passing for want of one.
          if (waiting) return { ...snap, statuses: hasStatus(snap) ? snap.statuses.map((s) => (s.context === GATE1_CONTEXT ? { ...s, state: "pending" } : s)) : [...snap.statuses, { context: GATE1_CONTEXT, state: "pending" }], ...(hasStatus(snap) ? {} : { statusesTotalCount: snap.statusesTotalCount + 1 }) };
          if (who === null) return snap;
          if (who.ours && who.state === "SUCCESS") return { ...snap, gate1ByOurApp: true as const };
          if (!who.ours) foreign();
          return { ...snap, statuses: snap.statuses.map((s) => (s.context === GATE1_CONTEXT ? { ...s, state: "failure" } : s)) };
        },
      };
    }
    mergeRef = { repoId: ctx.repoId, prNumber: publicPr.number };
    const live = await mergePort.getPullRequest(mergeRef);
    mergeHead = live.headSha;
    mergeOpen = live.state === "open" && !live.merged;
    mergeBaseRef = live.baseRef;
    // Every one of these is a stop: a person's branch is theirs to merge, and a head the platform did not push from the head the reviewers cleared is unproven.
    if (publicPr.managedByPerson) extraBlockReasons.push("public_branch_person_managed");
    else if (!SHA_PATTERN.test(mergeHead) || publicPr.stampedHead === null || publicPr.stampedHead !== mergeHead || publicPr.sourceHead === null) extraBlockReasons.push("public_head_unrecorded");
    else if (publicPr.sourceHead !== headSha) extraBlockReasons.push("public_head_not_reviewed");
  }
  let status: StatusOutcome = "skipped";
  let heldWriteFailed = false;
  let gateSecurityTrigger = false;

  // A paired item is judged on its public pull request: the private copy being closed or merged does not skip the file read below.
  const readable = publicPr !== null ? mergeOpen && SHA_PATTERN.test(mergeHead) && SHA_PATTERN.test(headSha) : head.state === "open" && !head.merged && SHA_PATTERN.test(headSha);
  // The changed files (security trigger, tier) are read for the public head checked here; the gate re-reads the pull request and stops if it moved.
  if (publicPr !== null && mergeOpen && !readable) extraBlockReasons.push("head_sha_malformed");
  // Why a person has to merge whatever the reviewers say (specList.ts): a protected file outside the Spec's list, or a file list that could
  // not be read in full. Decided before the review status is posted: on a held head the status is withheld when auto-merge is switched on,
  // so it cannot complete on this head. Otherwise the status is posted as ever, so the person can merge where it is a required check.
  const personStops: Array<"protected_file_outside_spec" | "file_list_incomplete" | "protected_spec_unapproved_armed"> = [];
  let protectedFile: string | undefined;
  // A protected place listed in the Spec is let through because a person approved the Spec with that list. Where no person approved this very version, the cloud
  // does not merge by itself, whichever protected place it is; a list not read, or not read whole, cannot rule one out.
  let specUnapproved = !ctx.specApproved;
  // Whether that hold is only for a list that could not rule a protected file out: the person is told which.
  let listUnread = false;
  // A paired change never makes the Spec's private-only edits, so it is not the whole item: a person merges (privateNeeds.ts). Read from the Spec and the pairing each time, in every execution mode.
  const privateLeft = publicPr !== null && (await withTenant(pool, accountId, (client) => readPrivateOnlyNeeds(client, accountId, workItemId))) !== null;
  if (readable) {
    // 2. Who is required on that head.
    // A paired item reads NO live file list: its changed files (for the security trigger and the tier) are the public change set at the bound commits, which the
    // content check below computes. When it could not (or a stop is already known), the list is incomplete, which fires the security trigger.
    let content: ContentCheck | null = null;
    // A runner_local repo is read through the paths-only fence: the trees and patches the content check needs are not reachable, and the cloud must not receive them.
    if (go !== undefined && !go.attestation.same && !extraBlockReasons.includes("public_head_not_reviewed")) extraBlockReasons.push("public_head_not_reviewed");
    if (publicPr !== null && !runnerLocal) {
      content = extraBlockReasons.length > 0
        ? { same: false, files: [], incomplete: false }
        : await checkPublicContent({
            privateHttp: http,
            privateRepo: { owner: ctx.owner, name: ctx.name },
            privateBaseRef: head.baseRef,
            reviewedHead: headSha,
            publicHttp: mergeHttp,
            publicRepo: { owner: mergeTarget.owner, name: mergeTarget.name },
            publicBaseRef: mergeBaseRef,
            publicHead: mergeHead,
            overlayGlobs: publicPr.overlayGlobs,
          });
      if (extraBlockReasons.length === 0 && !content.same) extraBlockReasons.push("public_head_not_reviewed");
    }
    // The go phase reads NO live list: the attested paths of the fixed shas stand (a file with no diff shown, as in every runner_local list, so the security
    // trigger fires exactly as it did when the order was placed).
    const files = go !== undefined
      ? ({ ok: true, files: go.attestation.paths.map((path): ChangedFile => ({ path, previousPath: null, patch: null, changes: 1 })), truncated: go.attestation.incomplete } as const)
      : content !== null
      ? ({ ok: true, files: content.files, truncated: content.incomplete } as const)
      : publicPr !== null && localHttp !== null && isLocalGitHubHttp(localHttp) && isLocalGitHubHttp(mergeHttp)
        ? extraBlockReasons.length > 0
          ? ({ ok: true, files: [], truncated: false } as const)
          : await provisionalLocalFiles(localHttp, mergeHttp, { owner: ctx.owner, name: ctx.name, pr: prNumber }, { owner: publicPr.owner, name: publicPr.name, pr: publicPr.number })
        : localHttp !== null && isLocalGitHubHttp(localHttp)
        ? await listChangedFilesLocal(localHttp, { owner: ctx.owner, name: ctx.name, pr: prNumber })
        : await listChangedFiles(http, { owner: ctx.owner, name: ctx.name, pr: prNumber });
    if (!files.ok) throw new Error(`merge gate: files ${files.reason}`);
    // An empty list is one that was not read here (a stop made it moot, or a place that names no files), never proof.
    workflowsUntouched = !files.truncated && files.files.length > 0 && !files.files.some((f) => f.previousPathUnknown === true) && !files.files.some((f) => [f.path, f.previousPath].some((p) => typeof p === "string" && WORKFLOW_PATH.test(p)));
    // A runner_local change is held to the list at `done`, and its unseen diff already requires the security reviewer.
    const outside = runnerLocal ? null : outsideSpecList(files.files, ctx.acceptanceFiles);
    protectedFile = outside?.paths.find(isProtectedPath);
    if (protectedFile !== undefined) personStops.push("protected_file_outside_spec");
    if (outside !== null && files.truncated) personStops.push("file_list_incomplete");
    const touchesProtected = touchesProtectedPath(files.files);
    // A rename whose old name was not given (the paths-only read of a `runner_local` repository) may have left a protected place: the list is then not whole.
    const listPartial = files.truncated || files.files.some((f) => f.previousPathUnknown === true);
    specUnapproved &&= listPartial || files.files.length === 0 || touchesProtected;
    listUnread = !touchesProtected;
    const plan = reviewPlanFor({
      tier: ctx.tier,
      securityDiffTriggerFired: securityTriggers({ files: files.files, truncated: files.truncated, outsideSpecList: outside !== null && outside.paths.length > 0, protectedPath: outside !== null && touchesProtectedPath(files.files) }).length > 0,
      reviewerFlaggedSecurity: await reviewerFlaggedSecurity(pool, accountId, workItemId, headSha, reviewMode === "runner_local_on"),
      debaterEnabled,
    });
    gateSecurityTrigger = plan.gateSecurityTrigger;
    // 3. Owner ruling B: only when the reviewers clear this head by our records.
    const rows = await loadRunsOnSha(pool, accountId, workItemId, headSha);
    // Never in `runner_local_off`: the opt-in is off, so the gate cannot merge on these reviews and our status must not say it can.
    // The status goes on the commit that merges (the public head for a paired item), and only on a head the platform pushed.
    // A paired item's public head is read once more right before the post: a status never goes on a head that moved after the checks above.
    const merging = publicPr === null ? null : await mergePort.getPullRequest(mergeRef);
    const stillThere = merging === null || merging.headSha === mergeHead;
    const labelled = input.labelHeld === true || head.labelHeld === true || merging?.labelHeld === true;
    // The go phase posts nothing: the status is the order phase's signal for a repository without CI, and never merge authority (the rows above decide).
    const heldAndArmed = (personStops.length > 0 || privateLeft || specUnapproved) && (await mergePort.getPullRequest(mergeRef)).autoMergeArmed !== false;
    // With GitHub's auto-merge switched on, our unposted status is what keeps it from completing; the stop then says so, so that a person can switch it off.
    if (specUnapproved && heldAndArmed && extraBlockReasons.length === 0) personStops.push("protected_spec_unapproved_armed");
    // The one writer of the commit's status, from the state that is true now: a runner's check that holds it over everything, else success where the reviews clear it.
    // A check not run that a required check of the repository's own stands in for does not hold.
    const readStanding = async () => {
      const held = await readHold();
      return held === "not_run" && workflowsUntouched && hasOwnRequiredSuccess(await mergePort.getCiSnapshot(mergeRef, mergeHead), mergeHead) ? null : held;
    };
    const write = async (held?: "failed" | "not_run" | "lifted"): Promise<boolean> => {
      try {
        return (await postReviewStatus(mergeHttp, { owner: mergeTarget.owner, name: mergeTarget.name, sha: mergeHead, ...(held !== undefined ? { held } : { local: reviewMode === "runner_local_on" }) })).ok;
      } catch {
        // fx-swallow-ok: recorded below as a write that failed and asked again; the gate and any take-back go on, and the error text can name a repository
        return false;
      }
    };
    // With GitHub's auto-merge on, a success we posted earlier on this commit would let it complete under a Spec version no person approved: it is taken back.
    const successOnRecord = () => withTenant(pool, accountId, async (client) =>
      (await client.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_status' AND code = 'posted' AND head_sha = $3 LIMIT 1", [accountId, workItemId, headSha])).rows.length > 0);
    const takeBackSuccess = specUnapproved && heldAndArmed && (await successOnRecord());
    const live = go === undefined && stillThere;
    let standing = live ? await readStanding() : null;
    const clears = live && standing === null && reviewMode !== "runner_local_off" && extraBlockReasons.length === 0 && !heldAndArmed && gateReviewerReasons(plan.roles, rows, reviewMode).length === 0;
    // A run a label holds writes nothing that is already on the commit: our own status comes back as a delivery, and would only be asked about again.
    const onCommit = async (): Promise<boolean> =>
      (await withTenant(pool, accountId, (client) =>
        client.query(
          `SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_status' AND code = 'posted' AND (dedupe_key = $3 OR starts_with(dedupe_key, $4))
             AND COALESCE((SELECT code FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_status' AND starts_with(dedupe_key, $5) ORDER BY seq DESC LIMIT 1), 'held_lifted') = 'held_lifted' LIMIT 1`,
          [accountId, workItemId, publicPr === null ? `status:${headSha}` : `status:${headSha}:${mergeHead}`, `posted:${mergeHead}`, `held:${mergeHead}:`],
        ),
      )).rows.length > 0;
    if (clears && labelled && (await onCommit())) status = "posted";
    else if (clears) {
      status = (await write()) ? "posted" : "failed";
      // Read again: a result, or another gate's hold, may have landed between the read and the write.
      standing = await readStanding();
    }
    // Never on a public head the platform did not push, or a pull request a person has taken over: nothing they push could clear it. Another stop, or local reviews switched off, does not leave an older success standing.
    if (live && !extraBlockReasons.some((r) => r === "public_head_unrecorded" || r === "public_head_not_reviewed" || r === "public_branch_person_managed")) {
      const marked = await withTenant(pool, accountId, async (client) =>
        (await client.query<{ code: string; n: string }>(
          "SELECT code, count(*) OVER ()::text AS n FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_status' AND starts_with(dedupe_key, $3) ORDER BY seq DESC LIMIT 1",
          [accountId, workItemId, `held:${mergeHead}:`],
        )).rows[0],
      );
      const wasHeld = marked !== undefined && marked.code !== "held_lifted";
      const next = standing !== null ? (standing === "not_run" ? "not_run" : "failed") : (wasHeld && !clears) || takeBackSuccess ? "lifted" : null;
      // A success that did not post leaves the hold on the commit: not lifted, and asked again like any other write.
      const written = next !== null ? await write(next) : !(clears && wasHeld && status !== "posted");
      heldWriteFailed = !written;
      // The record of what our status last said of a hold on this commit, so that a hold that ends is taken off it again.
      const code = !written ? "held_write_failed" : standing !== null ? "held_written" : wasHeld ? "held_lifted" : null;
      if (code !== null && code !== marked?.code) {
        await withTenant(pool, accountId, (client) => recordDriverEvent(client, accountId, { workItemId, kind: "review_status", dedupeKey: `held:${mergeHead}:${marked?.n ?? "0"}`, code, headSha, prNumber }));
      }
    }
    if (go === undefined) {
      const kept = await withTenant(pool, accountId, (client) =>
        recordDriverEvent(client, accountId, { workItemId, kind: "review_status", dedupeKey: publicPr === null ? `status:${headSha}` : `status:${headSha}:${mergeHead}`, code: status, headSha, prNumber }),
      );
      // Only the first answer for a commit is kept under that key. A success that follows another answer is recorded under its own, so the take-back above finds it.
      if (!kept.recorded && status === "posted" && !(await successOnRecord())) await withTenant(pool, accountId, (client) => recordDriverEvent(client, accountId, { workItemId, kind: "review_status", dedupeKey: `posted:${mergeHead}`, code: "posted", headSha, prNumber }));
      // The card says why a person's own auto-merge is waiting: the status was left unset for the private work (privateNeeds.ts).
      if (privateLeft && heldAndArmed) await withTenant(pool, accountId, (client) => recordDriverEvent(client, accountId, { workItemId, kind: "review_status", dedupeKey: `armed:${mergeHead}`, code: "held_armed", headSha, prNumber }));
    }
  }

  extraBlockReasons.push(...personStops);
  // A person took it out of GitHub's queue: nothing is queued or merged until they press for the item again (queueRemovalHold.ts). Every route to a merge comes through here.
  const removalHold = async (): Promise<MergeBlockReason | null> => {
    const by = await withTenant(pool, accountId, (client) => readPersonRemovalHold(client, accountId, workItemId, headSha));
    return by === null ? null : by === "you" ? "removed_from_merge_queue_by_you" : by === "person" ? "removed_from_merge_queue_by_person" : "removed_from_merge_queue_unknown";
  };
  const removed = await removalHold();
  if (removed !== null) extraBlockReasons.push(removed);
  // A person's Request changes against this version, and a stage the item is not merged from (core personObjection.ts). For a paired item `headSha` is the private
  // head and the public one is merged.
  const objectedOn = async (client: PoolClient, head: string): Promise<MergeBlockReason | null> => {
    const objection = await readStandingObjection(client, accountId, workItemId, head);
    if (objection !== null) return objection === "not_taken" ? "change_request_not_taken" : "changes_requested_by_person";
    return (await readStageAgainstMerge(client, accountId, workItemId)) ? "item_sent_back" : null;
  };
  const objected = async (): Promise<MergeBlockReason | null> => {
    const head = publicPr === null ? headSha : (await port.getPullRequest(pr)).headSha;
    return withTenant(pool, accountId, (client) => objectedOn(client, head));
  };
  const objection = await objected();
  if (objection !== null) extraBlockReasons.push(objection);

  // 4. The gate. It merges (bound to the head's sha) or marks the PR for a person.
  // The merge dial as the gate read it (D#7 DW-R4); what the receipt names. No row: the catalogue default at version 0.
  let mergeDial: MergeDial = { disposition: "act", version: 0 };
  // Whether the gate read the dial at all: a stop before that read has no dial to name, so its facts carry no version.
  let dialRead = false;
  // D#694 B5: a pull request put in GitHub's queue is a one-time stamp of what was sent. `merged_by_gate` stays for the direct path only; the merge itself is the webhook's to record.
  // TWO-LANE-QUEUE: written by the gate's `onEnqueued` while the repository's merge lease is still held, so the throttle (which reads this fact back) sees a jump before another gate can take
  // the lease and decide. The gate's own result is the only input; the facts below read the same variables the step 5 facts do.
  let enqueueRecorded = false;
  const recordEnqueued = async (e: { headSha: string; entryId: string | null; via: "queue" | "auto_merge"; jump?: "applied" | "refused" | "throttled"; foundInQueue?: true }): Promise<void> => {
    const enqueuedRow = publicPr !== null ? (SHA_PATTERN.test(headSha) ? headSha : null) : SHA_PATTERN.test(e.headSha) ? e.headSha : null;
    const dialFact = dialRead ? { dialVersion: mergeDial.version } : {};
    const keyHead = publicPr !== null ? `${enqueuedRow ?? "nohead"}:${SHA_PATTERN.test(e.headSha) ? e.headSha : "nopublic"}` : (enqueuedRow ?? "nohead");
    await withTenant(pool, accountId, async (client) => {
      // The gate's own fact first, with the key step 5 writes for this outcome (so step 5's write is then a no-op): the order of the two facts is what it always was.
      await recordDriverEvent(client, accountId, {
        ...dialFact,
        workItemId,
        kind: "merge_gate",
        dedupeKey: `${keyHead}:${go !== undefined ? "go:" : ""}merge_enqueued`,
        code: toCode("merge_enqueued"),
        reasons: [],
        headSha: enqueuedRow,
        prNumber,
      });
      // An entry read back from GitHub's queue is a person's unless the app recorded its id for this item before: a hold takes out only the app's own.
      const notOurs =
        e.foundInQueue === true &&
        (await client.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' AND queue_entry_id = $3 AND NOT ($4 = ANY(reasons)) LIMIT 1", [accountId, workItemId, e.entryId, SEEN_IN_QUEUE_REASON])).rows.length === 0;
      await recordDriverEvent(client, accountId, {
        ...dialFact,
        workItemId,
        kind: "merge_enqueued",
        // A head whose arm went (the queue took it out, or a hold found nothing armed) and that the gate armed again is a new fact, not the first one again.
        // Removals and hold looks are recorded under the head the item's facts carry: a paired item's private one.
        // A paired item's older "queued again" facts, and what was counted on them, carry the sent public head instead: both are counted, so such an item arms afresh.
        dedupeKey: enqueueDedupeKey(
          e.headSha,
          (await enqueueGeneration(client, accountId, workItemId, enqueuedRow ?? e.headSha, prNumber)) +
            (enqueuedRow !== null && enqueuedRow !== e.headSha ? await enqueueGeneration(client, accountId, workItemId, e.headSha, prNumber) : 0),
        ),
        code: e.via,
        // D#694 B6-5: an enqueue that answers a person's Queue again says so; the retry rule then counts only the removals after it.
        reasons: [
          ...(notOurs ? [SEEN_IN_QUEUE_REASON] : []),
          ...(enqueuedRow !== null && (await queueAgainPending(client, accountId, workItemId, prNumber, enqueuedRow)) ? [PERSON_REQUEUE_REASON] : []),
          // TWO-LANE-QUEUE: the jump is recorded on the fact itself (the queue record), and the throttle reads these facts back.
          ...(e.jump === "applied" ? [QUEUE_JUMP_REASON] : e.jump === "refused" ? [JUMP_REFUSED_REASON] : e.jump === "throttled" ? [JUMP_THROTTLED_REASON] : []),
        ],
        headSha: enqueuedRow,
        prNumber,
        ...(e.entryId !== null ? { queueEntryId: e.entryId } : {}),
      });
      // The unapproved Spec version this arm was judged under: the take-back compares a later one with it, and never with a time (holdDisarm.ts). An approved
      // one needs no note, as the take-back passes over approved versions.
      if (!ctx.specApproved) await recordDriverEvent(client, accountId, { workItemId, kind: "platform_check", code: SPEC_JUDGED_CODE, dedupeKey: `specjudged:${keyHead}:${ctx.specVersion}:${e.entryId ?? "none"}`, reasons: [`spec_v${ctx.specVersion}`], prNumber });
    });
    enqueueRecorded = true;
  };
  const out = await runMergeGate(
    {
      pool,
      github: mergePort,
      onEnqueued: recordEnqueued,
      // The private head the reviewers judged is what a runner checked, also where a public copy merges.
      checkHold: readHold,
      // Every merge and enqueue this product makes for a work item passes here: a stop, an unanswered spending question or the dial holds it (core heldStarts.ts).
      mergeHold: async () => {
        // Read again here: a person may take it out of the queue while the checks above run.
        const removedSince = await removalHold();
        if (removedSince !== null) return removedSince;
        const objectedSince = await objected();
        if (objectedSince !== null) return objectedSince;
        const hold = await withTenant(pool, accountId, (client) => readMergeStartHold(client, accountId, workItemId));
        if (hold !== null) return mergeHoldReason(hold) as MergeBlockReason;
        return publicPr !== null && (await port.getPullRequest(pr)).labelHeld === true ? "label_hold" : null;
      },
      // A person's presses take the same lock (core operatorMoves.ts, worker runActions.ts): each is before this read or waits for the call's answer. One short
      // transaction on one connection, and nothing is held while GitHub is called: a lock holder never waits for the pool.
      claimMerge: async (head) => {
        const token = randomUUID();
        try {
          const refused = await withTenant(pool, accountId, async (client) => {
            await lockMergeDecision(client, accountId, workItemId);
            const objection = await objectedOn(client, head);
            if (objection !== null) return objection;
            const start = await readMergeStartHold(client, accountId, workItemId);
            if (start !== null) return mergeHoldReason(start) as MergeBlockReason;
            await startMergeCall(client, accountId, workItemId, token);
            return null;
          });
          if (refused !== null) return { reason: refused };
        } catch (err) {
          if (!isLockTimeout(err)) throw err;
          return { reason: "item_busy" as const };
        }
        return {
          done: async (merged) => {
            try {
              await withTenant(pool, accountId, async (client) => {
                await lockMergeDecision(client, accountId, workItemId);
                await endMergeCall(client, accountId, workItemId, token, merged ? head : null);
              });
            } catch (err) {
              // fx-swallow-ok: the call's answer stands; a call with no end written is over by itself (MERGE_CALL_LASTS), and step 5 records the merge
              reportError(err, { stage: "merge_gate.merge_call_end" });
            }
          },
        };
      },
      // D#483 S5-j2a1: the repository's merge lease, taken before the gate reads anything and freed on every exit. The queue tick holds the slot instead and takes none.
      ...(input.underQueueSlot === true
        ? {}
        : {
            acquireMergeLease: async () => {
              // D#483 S5-j2c1: the go phase of a runner's merge order takes an `order` lease named for the order; a gate that hands the credential over keeps it until the order ends.
              const orderId = go?.orderId;
              const lease = await acquireMergeLease(pool, {
                accountId,
                repoId: ctx.repoId,
                ...(orderId !== undefined ? { kind: "order" as const, holder: orderHolder(orderId), leaseSeconds: ORDER_LEASE_SECONDS } : {}),
                // R-C35-2: a lapsed hold for GitHub's queue is read against the pull request's queue entry (awaiting checks included); a hold taken for another repository cannot be read from here.
                // A hold with no repository id (0), or for another repository, is not read from here: it stays, and counts toward its 24 hours.
                hostQueueEntry: async (n, repoGhId, holdWorkItemId) => {
                  if (mergeGhId === null || repoGhId === "0" || repoGhId !== mergeGhId || mergePort.getQueueEntry === undefined) return "unreadable";
                  return readHostHoldState(pool, { accountId, workItemId: holdWorkItemId, read: () => mergePort.getQueueEntry!({ repoId: ctx.repoId, prNumber: n }) });
                },
              });
              if (lease.taken === false) return lease.stuck === true ? "unreadable_hold" : null;
              return { release: lease.release, confirm: lease.confirm, holdForHostQueue: (n: number) => lease.holdForHostQueue(n, mergeGhId, workItemId), ...(orderId !== undefined ? { heldUntilOrderEnds: true as const } : {}) };
            },
          }),
      // D#483 S5-j2a2: the ordering and overlap check, read on the client that reads the repository that merges (the public one for a paired item), whatever the caller.
      ...createMergeOrder({ pool, github: mergePort, runnerLocal, paired, attestation: go?.attestation }),
      // @fx/trust's autoMergeAllowed over the repository's guard settings, exactly, AND the merge dial (D#7 DW-R4): both must allow, and `ask` leaves the merge to a person.
      // A failed dial read throws (the step retries); it is never read as an `act`.
      isAutoMergeAllowed: async () => {
        mergeDial = await withTenant(pool, accountId, (client) => readMergeDial(client, ctx.repoId));
        dialRead = true;
        // D#845 ON-10e2b (Ruling 89 section 2.4): the repository's visibility, read live and outside any transaction. Anything but "private" (a failed read included) asks. `mergeDial` stays the row that was stored, so the
        // facts name its version and a hold gets a receipt only when that dial itself says ask: a hold the visibility alone causes names no dial, like one the role setting alone causes.
        const visibility: ClampVisibility = await deps.repoVisibility(accountId, ctx.repoId).catch((): ClampVisibility => "unknown");
        const allowedBySettings = autoMergeAllowed({ provenance: ctx.provenance }, { autoMerge: ctx.autoMerge, blockExternalAutoMerge: ctx.blockExternalAutoMerge });
        if (clampForVisibility(mergeDial.disposition, visibility) !== "ask") return allowedBySettings;
        // Held. When the dial itself does not say ask and the settings allow it, the visibility alone is the cause: name it (the hold is the same either way).
        return allowedBySettings && mergeDial.disposition !== "ask" ? PUBLIC_REPO_CLAMP_HOLD : false;
      },
      // The driver reviews the head itself; nothing is dispatched from inside the gate.
      requestReviews: async () => undefined,
      // TWO-LANE-QUEUE: this gate only ever handles the cloud's own pull requests; whether this one jumps is the switch, the repository list and the throttle (queueJump.ts).
      ...(deps.queueJump !== undefined
        ? { queueJump: () => withTenant(pool, accountId, (client) => decideQueueJump(deps.queueJump, client, { accountId, repoId: ctx.repoId, owner: mergeTarget.owner, name: mergeTarget.name })) }
        : {}),
      // D#598 P3b: the parent's pull request number, for the sentence on a stacked stop. Our rows only; no GitHub call.
      stackParentPullNumber: async () => (await withTenant(pool, accountId, (client) => readStackParentPull(client, workItemId)))?.prNumber ?? null,
      // D#598 P1d-1: the author of the pull request that merges (the public one for a paired item), read on the client that reads it. A fenced `runner_local` client is never asked.
      pullRequestAuthorTrust: createPullRequestAuthorTrust({
        http: mergeHttp,
        owner: mergeTarget.owner,
        name: mergeTarget.name,
        fenced: runnerLocal,
        botLogins: deps.authorTrust?.botLogins ?? (async () => []),
        allowlist: deps.authorTrust?.allowlist ?? (() => null),
      }),
    },
    // D#6 M1G-a: read from the environment now, on this request. A malformed setting locks every repo; an unknown repo id
    // counts as locked while any id is listed.
    {
      accountId,
      workItemId,
      pr: mergeRef,
      // The go phase binds to the head the runner attested (the order's); the order phase to the head just read.
      // The head read here, or the one the caller names: the file list above and the merge are of one commit, and a head that moved answers `head_moved`.
      ...(publicPr !== null ? { reviewedHeadSha: headSha, expectedHeadSha: go?.attestation.publicHead ?? mergeHead } : { expectedHeadSha: input.expectedHeadSha ?? headSha }),
      extraBlockReasons,
      // For a paired item either pull request's label holds. The one that merges is read by the gate itself.
      ...(input.labelHeld === true || (publicPr !== null && head.labelHeld === true) ? { labelHeld: true } : {}),
      workflowsUntouched,
      // Only the automatic merge is held: a person merges as before. Beside another stop it is not added: nothing merges anyway, and that stop may have left the files unread.
      autoMergeHolds: [...(privateLeft ? ["private_paths_left" as const] : []), ...(specUnapproved && extraBlockReasons.length === 0 ? [listUnread ? ("spec_unapproved_files_unread" as const) : ("protected_spec_unapproved" as const)] : [])],
      // D#598 P1d-1: a paired item's public pull request has its author checked whatever its repository reports about itself.
      ...(publicPr !== null ? { pairedPublic: true } : {}),
      ...(input.expectedSignals !== undefined ? { expectedSignals: input.expectedSignals } : {}),
      // A paired runner_local item is merged by its runner or a person, never by the cloud (the runner side is not built yet: a person).
      ...(paired && runnerLocal && deps.mergeDelegate === undefined ? { mergeUnavailableReason: "runner_merge_unavailable" as const } : {}),
      tier: ctx.tier,
      securityDiffTriggerFired: gateSecurityTrigger,
      debaterEnabled,
      reviewMode,
      humanMergeOnly: humanLocked,
    },
  );

  // 5. The outcome, as facts.
  const reasons = out.outcome === "ready_human_merges" ? out.reasons : [];
  // D#483 S5-j2a1: another merge on the repository holds it. The gate read nothing, so it has no head of its own to report: the head this call read stands in. The fact gets its own dedupe
  // key (below), so it is recorded once per head, shows the person why nothing moved, and can never hide a later real stop on the same head.
  const busy = out.outcome === "ready_human_merges" && out.reasons.includes("merge_repo_busy");
  // A hold whose only reason is the auto-merge rule: its own fact key, so a head first seen with other reasons (CI still red) and later held only by that rule is recorded again, and the receipt can name it.
  const policyHold = out.outcome === "ready_human_merges" && out.reasons.length === 1 && out.reasons[0] === "auto_merge_not_allowed";
  const outHead = busy ? mergeHead : out.outcome === "head_moved" ? out.staleHeadSha : out.headSha;
  // The card's rows speak of the head the reviewers judged and the item's own pull request; a paired item's public head rides in the dedupe key.
  const headForRow = publicPr !== null ? (SHA_PATTERN.test(headSha) ? headSha : null) : SHA_PATTERN.test(outHead) ? outHead : null;
  const keyHead = publicPr !== null ? `${headForRow ?? "nohead"}:${SHA_PATTERN.test(outHead) ? outHead : "nopublic"}` : (headForRow ?? "nohead");
  // A go phase's answer is one per ORDER, not one per head: a second order on the same head (the person asked again) must leave its own fact, or the reroute that reads "the gate's answer at or after this order" finds nothing. A go call
  // with no order named (a caller outside the plane merge) keeps the head-only key.
  const goKey = go === undefined ? "" : go.orderId !== undefined ? `go:${go.orderId}:` : "go:";
  // The key carries a short hash of the reasons of a stop for a person: a later answer on the same heads with other reasons (live bug 138: CI went green, the public head stayed unrecorded) is its own fact, not dropped behind the first.
  const reasonKey = out.outcome === "ready_human_merges" && reasons.length > 0 ? `:r${createHash("sha1").update([...reasons].sort().join(",")).digest("hex").slice(0, 8)}` : "";
  // A hold is recorded anew each time it stops a merge: the same head held again after it was let go is its own answer, so it is asked again again.
  const heldReason = reasons.some((r) => isMergeHoldReason(r));
  // A label hold is keyed the same way, so a label taken off and set again is asked again each time. It is not a held start: only the label's removal asks.
  const holdKey = heldReason || reasons.includes("label_hold") ? `:h${await withTenant(pool, accountId, async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'stage_waiting' AND code = 'gate_reask'", [accountId, workItemId])).rows[0]!.n)}` : "";
  // Migration 0990: the version the gate read is written on its own facts, so a receipt written later names it instead of re-reading the dial by time.
  const dialFact = dialRead ? { dialVersion: mergeDial.version } : {};
  await withTenant(pool, accountId, async (client) => {
    await recordDriverEvent(client, accountId, {
      ...dialFact,
      workItemId,
      kind: "merge_gate",
      dedupeKey: `${keyHead}:${goKey}${out.outcome}${policyHold ? ":policy_hold" : ""}${reasonKey}${holdKey}${busy ? (out.outcome === "ready_human_merges" && out.reasons.includes("ordered_resource_unreadable") ? ":merge_repo_busy_unreadable" : ":merge_repo_busy") : ""}`,
      code: toCode(out.outcome),
      // The note that names the protected file is stored beside the reasons for the card's sentence; nothing decides on it.
      reasons: [...reasons.map((r) => toCode(r)), ...(protectedFile !== undefined && reasons.includes("protected_file_outside_spec") ? [protectedFileReason(protectedFile)] : [])],
      headSha: headForRow,
      prNumber,
    });
    // A hold's status GitHub did not take is written by asking this gate again (the sweep over held asks), a few times for one commit.
    if (heldWriteFailed) {
      const tries = (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'platform_check' AND starts_with(dedupe_key, $3)", [accountId, workItemId, `${STATUS_ASK_KEY}${outHead}:`])).rows[0]!.n;
      if (tries < STATUS_WRITE_TRIES) await recordHeldStart(client, accountId, { workItemId, code: GATE_ASK_HELD, dedupeKey: `${STATUS_ASK_KEY}${outHead}:${tries}` });
    }
    if (heldReason) {
      const seq = (await client.query<{ seq: string }>("SELECT seq::text FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1", [accountId, workItemId])).rows[0]!.seq;
      await recordHeldStart(client, accountId, { workItemId, code: GATE_ASK_HELD, dedupeKey: `held:${seq}` });
    }
    if (out.outcome === "merged") {
      await recordDriverEvent(client, accountId, { ...dialFact, workItemId, kind: "merged_by_gate", dedupeKey: `merged:${out.headSha}`, headSha: headForRow, prNumber });
    }
  });
  // A label taken off while this gate ran woke nothing: the answer that would have been asked about was not on record yet. With the answer recorded, look once
  // more, and ask again if no label is left (a look that fails asks too: the gate then reads for itself).
  const labelLifted =
    reasons.includes("label_hold") &&
    !(await Promise.all([mergePort.getPullRequest(mergeRef), ...(publicPr !== null ? [port.getPullRequest(pr)] : [])]).then(
      (pulls) => pulls.some((p) => p.labelHeld === true),
      () => false, // fx-swallow-ok: the ask below is the safe side
    ));
  if (labelLifted) {
    await withTenant(pool, accountId, async (client) => {
      const seq = (await client.query<{ seq: string }>("SELECT seq::text FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1", [accountId, workItemId])).rows[0]!.seq;
      await recordHeldStart(client, accountId, { workItemId, code: GATE_ASK_HELD, dedupeKey: `held:label:${seq}` });
    });
  }
  // Held: the parked-stage sweep asks the gate again once the hold lifts.
  if (heldReason || labelLifted) await markWorkPending("stage-resume-sweep");
  // A no-op when `onEnqueued` already wrote it (same dedupe keys); the safety net for a gate that returned `merge_enqueued` without calling it.
  // Once written it is not asked again: a hold's look in between would make the same arm a second fact.
  if (out.outcome === "merge_enqueued" && !enqueueRecorded) await recordEnqueued(out);
  // TWO-LANE-QUEUE: a refused jump is reported in the closed set (the pull request is queued at the back; the fact above says so). Never fails the gate.
  if (out.outcome === "merge_enqueued" && out.jump === "refused") reportError(new Error("merge queue jump refused; enqueued without it"), { stage: "merge.queue", code: "merge_queue_jump_refused" });
  // 6. The receipt (D#7 DW-R4), after the facts: a merge the gate made, or a pull request the policy alone left for a person. It never fails or undoes the merge.
  // A hold is receipted only when the merge dial itself says ask: a hold the role setting alone causes names no dial, so it gets none.
  if (headForRow !== null && (out.outcome === "merged" || (policyHold && mergeDial.disposition === "ask"))) {
    await recordMergeReceipt(pool, { accountId, workItemId, eventHead: headForRow, reviewHeads: [headSha], outcome: out.outcome === "merged" ? "merged" : "ready", dial: mergeDial });
  }
  if (out.outcome !== "merged") return { outcome: out.outcome, headSha: outHead, reasons, status };
  // The base the change landed on, read once after the merge: the pull request can be retargeted between the gate's check and the merge call.
  // fx-swallow-ok: an unreadable base is "not known"; the merge delivery, or the stale pull-request read, records it
  const after = await mergePort.getPullRequest(mergeRef).catch(() => null);
  return { outcome: out.outcome, headSha: outHead, reasons, status, landed: { prNumber: mergeTarget.prNumber, intoDefault: landedInDefaultBranch(after?.baseRef, after?.defaultBranch) } };
}

/**
 * D#7 DW-R4: writes the receipt behind a merge by policy (`merged`) or behind a pull request the policy left for a person (`ready`), through the database's
 * `merge_receipt_write` (see `recordMergeReceiptOn` in @fx/db, which the webhook and the queue reconcile use for the host queue's merge). It runs AFTER the
 * gate's facts are recorded, which is what the database checks, and it can not fail the merge: a miss is reported through the closed telemetry set and the merge
 * stands. A merge with a fact and no receipt is a missed one. `dial` is what the gate read when it decided; a caller that did not leaves it out and the version the
 * `decidedBy` fact names is used (a fact with none: the dial as of its time; no `decidedBy`: now).
 */
export async function recordMergeReceipt(pool: Pool, input: MergeReceiptCall & { accountId: string }): Promise<MergeReceiptResult> {
  try {
    return await withTenant(pool, input.accountId, (client) => recordMergeReceiptOn(client, input));
  } catch (error) {
    // A connection, BEGIN or COMMIT failure after a real merge: the merge stands, the miss is reported.
    reportError(error, { stage: "merge.receipt", code: "merge_receipt_failed" });
    return "failed";
  }
}

/** The GitHub id of a repository (`GET /repos/{owner}/{repo}`, allowlisted as A2 for a runner_local repo). Null when the answer carries no usable id: the lock then counts it as listed. */
export async function readRepoGhId(http: GitHubHttp, owner: string, name: string): Promise<number | null> {
  const res = await http.request({ method: "GET", path: `/repos/${owner}/${name}` });
  if (res.status !== 200) throw new Error(`merge gate: repository read answered ${res.status}`);
  const id = typeof res.body === "object" && res.body !== null ? (res.body as { id?: unknown }).id : undefined;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * The changed paths of a paired runner_local item's two pull requests (paths only, through the fence): the private one the reviewers judged and the public
 * one. They decide the security trigger and the tier, never a merge (the cloud does not merge this item). Either list cut short makes the whole list so.
 */
async function provisionalLocalFiles(priv: LocalGitHubHttp, pub: LocalGitHubHttp, a: { owner: string; name: string; pr: number }, b: { owner: string; name: string; pr: number }): Promise<ListFilesResult> {
  const first = await listChangedFilesLocal(priv, a);
  if (!first.ok) return first;
  const second = await listChangedFilesLocal(pub, b);
  if (!second.ok) return second;
  const seen = new Set(first.files.map((f) => f.path));
  // An entry with an unknown old name is kept beside a same-named one, so that the combined list still says so.
  return { ok: true, files: [...first.files, ...second.files.filter((f) => !seen.has(f.path) || f.previousPathUnknown === true)], truncated: first.truncated || second.truncated };
}

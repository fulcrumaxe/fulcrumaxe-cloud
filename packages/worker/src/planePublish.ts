import { reportError } from "@fx/telemetry";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { PLANE_REFUSAL_CODES, type PlaneRefusalCode } from "@fulcrumaxe/runner-protocol/planePush";
import { CHILD_BODY_CLOSING_CODE, buildPlanePushText, prFooterSkipReason } from "@fulcrumaxe/runner-protocol/planePushText";
import { safeChildTitle } from "@fx/core/src/work-items/childTitle.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { PRIVATE_READ_CLASS_SENTENCE, PRIVATE_READ_REFUSAL_KIND } from "@fx/core/src/repos/publicChangeCopy.js";
import { PUBLISH_ATTEMPT_LIMIT, PROOF_HELD_EVENT, hasPushAttemptLeft, isDeterministicScanRefusal, readHeldHead, mayPushHeldUpdate, mayPushRefusedUpdate, mayPushUnsent, mayRetryPublish,readRetryFacts, pairingDigest, publicPullRequestUrlMatches, readPlanePush, recordUpdateKeyRefusals, recordUpdatedHead,SCOPE_REFUSED_BRANCH_SQL, recordVerifiedOutcome, UPDATED_AFTER_KEEP_EVENT, updatedAfterKeepPayload, type PlanePushState, type RetryFacts, type VerifiedOutcome } from "@fx/core/src/repos/planePushRecord.js";
import { proveHead, type Unproven } from "./publishProof.js";
import { BASE_SYNCED, REPUBLISH_BRANCH_CHANGED, REPUBLISH_NO_RECORD, REPUBLISH_PARTS_NOT_SHOWN, REPLACE_ROUND_CODES,REPUBLISH_BRANCH_MOVED,REPUBLISH_FAILED, REPUBLISH_NO_CHANGE, REPUBLISH_PAIRING_OFF, REPUBLISH_PR_CLOSED, REPUBLISH_PR_MERGED, REPUBLISH_TIP_MOVED } from "@fx/core/src/work-items/baseSync.js";
import { TERMINAL_WORK_ITEM_STAGES } from "@fx/core/src/work-items/stages.js";
import { hasNoteSince, isLockTimeout, IN_DISCUSSION_STAGES, lockMergeDecision, readHeldSends, readPublishHold, SEND_HELD_EVENT } from "@fx/core/src/work-items/personObjection.js";
import { readPublishStop, readTransientDue, TRANSIENT_PUBLISH_CODES, TRANSIENT_RETRY_EVENT, TRANSIENT_STOP_EVENT } from "@fx/core/src/repos/publishTransient.js";
import { readLookDue, readMergedParts, readNamedParts, readPublishedWithParts, recordPartsContained} from "@fx/core/src/work-items/partContext.js";
import { readUpdateWakeCheck, readWakeCheck, WAKE_NOTE_EVENT, type WakeNote } from "@fx/core/src/repos/publishWakeCheck.js";
import { resumeAfterRefusedUpdate, UPDATE_WAKE_EVENT } from "@fx/core/src/repos/refusedUpdate.js";
import { resolveBuildIdentity, type BuildIdentity, type BuildPurpose } from "@fx/core/src/work-items/buildIdentity.js";
import { cleanWorkItemTitle } from "@fx/core/src/work-items/title.js";
import { FIX_BASE_EVENT, recordRepublishRefusal } from "./fixRoundBase.js";
import { readItemApprover } from "@fx/core/src/work-items/itemApprover.js";
import { countOverlapUpdates, OVERLAP_UPDATE_EVENT, readOverlapDue } from "@fx/core/src/work-items/overlapUpdate.js";
import { haltOnScanRefusal } from "./publishHalt.js";
import { raiseAfterLeaseFailure, type FixRoundHeadPorts } from "./fixRoundHeads.js";
import { BASE_FIX_OWED, MAX_UPDATE_RECOVERIES, bringUpToDate, hasRunEvent, oweBaseFix } from "./publishRecovery.js";
import { RESTACK_CURES, RESTACK_EVENT, RESTACK_WAITING, markRestackWaiting, oweRestackAfterRefusal, restackedParentHead } from "./restack.js";

// The retry predicate and the attempt limit live in @fx/core (the item view and the operator actions list themselves from them); re-exported so this module keeps its names.
export { PUBLISH_ATTEMPT_LIMIT, mayRetryPublish, type RetryFacts };
import { RUNNER_REPLACE_ROUND_KIND, PLANE_PUBLISH_ROLE, PLANE_PUBLISH_VCPUS, recordChildCodePullRequest, insertAgentRun, insertRunEvent, runPublishSandbox, sandboxNameFor, writeRunStatus, writeRunStatusOn, type ExecutionRun, type LostRunOutcome, type NetworkPolicyRule, type PlanePublishInput, type PlanePublishLine, type SandboxPort } from "@fx/runner";
import { sandboxRunCost } from "@fx/spend";
import { retryTransientRead } from "@fx/core/src/github/transientRead.js";
import { readStackParentForRead } from "@fx/core/src/work-items/stackParentPublish.js";
import { PRIVATE_PR_MARKER } from "@fx/core/src/work-items/stackParentPull.js";
import { decideStackStart, markBuildNeedsHuman, parentReadInput, type StackBasePort } from "@fx/pipeline";
import { loadRunPullRequestText, type RunPullRequestPort } from "@fx/runner-cloud";

/**
 * D#598 P1f-5b: the worker's publish step for a paired repository's SANDBOX build, and "Try the push again" (`retryPublish`).
 *
 * After an executor run settles `succeeded` on a paired repository, `publishPairedChange` makes ONE attempt: it commits the attempt row and the
 * `plane_publish` run row together (the unique `(plane_push_id, attempt_no)` index and a row lock refuse a second attempt for the same number
 * BEFORE any sandbox exists), then creates the one-shot publish sandbox named `pp-<attempt id>`, runs the built hook, and records what GitHub
 * confirms. The hook's output is a hint: nothing is recorded as pushed or opened until the hosted side has read the branch and the pull request.
 *
 * What is decided from our rows alone: the repository, the public branch (the push row's), the private base (the executor run's recorded head), the
 * pairing (read now), the PR text and the commit identity. Nothing the agent or the hook says chooses any of them.
 */

/**
 * What the stored code `public_unavailable` honestly means, for the sentence P1f-6 shows. The hosted side cannot tell these apart, because each one fails the same
 * step (making a token for, or reading, the public repository): the App is not installed on it, a token could not be minted, or GitHub did not answer.
 */
export const PUBLIC_UNAVAILABLE_NOTE = "The public repository could not be reached: the GitHub App may not be installed there, a token could not be made, or GitHub did not answer. The platform cannot tell these apart.";

/** The `run_events` kind the executor run carries once its private pull request is open: the per-run marker, so a replay opens nothing, and the record the item's pull request number is read from. */
export { PRIVATE_PR_MARKER };
/** The notice an executor run carries when the pairing's PR footer was left off: the item has no issue number (`no_issue_number`), or it is a planned PR child and the footer would close its parent's issue (`child_closing_keyword`). */
export const PR_FOOTER_SKIPPED = "plane.pr_footer_skipped";

/** The worker's own refusal codes, next to the hook's (`PlaneRefusalCode`). They are stored as the item's code and the attempt's label. */
export const PUBLISH_CODES = { retryLimit: "retry_limit", pairingOff: "pairing_off", hookCrashed: "hook_crashed", reportMismatch: "report_mismatch" } as const;

export interface PlanePublishDeps {
  pool: Pool;
  port: SandboxPort;
  /** The built `fx-plane-publish.mjs` (its text), from the build step; never read from a path at run time. */
  hook: () => string;
  /** The proxy-only egress policy; throws when the GitHub proxy is not configured. */
  networkPolicy: () => Promise<NetworkPolicyRule[]>;
  /** The platform commit identity (the two hosted settings), or null when missing or malformed. */
  identity: () => { name: string; email: string } | null;
  /** The head of the private branch as GitHub says now, or null when there is no such branch. A throw means GitHub could not be asked. */
  privateHead: (input: { repo: { id: string; owner: string; name: string }; branch: string }) => Promise<string | null>;
  /** The head of the private repository's default branch as GitHub says now, or null when there is none. A throw means GitHub could not be asked. The publish rules are read at it. */
  privateDefaultHead: (input: { repo: { id: string; owner: string; name: string } }) => Promise<string | null>;
  /** The hosted side's reads of the public repo, each with its own short-lived token. */
  hosted: {
    verifyPushed(input: { accountId: string; codeRepo: string; branch: string; headSha: string; tipSha: string }): Promise<boolean>;
    verifyPullRequest(input: { accountId: string; codeRepo: string; branch: string; number: number }): Promise<{ url: string } | null>;
    /** D#6 PLANE-PUSH-REVERIFY-BOUND: the one open pull request that is exactly the pushed head, if there is one. Read before "open the pull request again" opens one, so a pull request that already exists is adopted, not duplicated. Absent: opens as before. */
    findOpenPullRequest?(input: { accountId: string; codeRepo: string; branch: string; headSha: string }): Promise<{ number: number; url: string } | null>;
    /** Whether a pull request from this branch (at this head, when given) is closed. Read before an automatic try. Absent: none is known. A throw means GitHub could not be asked. */
    hasClosedPullRequest?(input: { accountId: string; codeRepo: string; branch: string; headSha?: string }): Promise<boolean>;
    /** D#6 REPUBLISH-CLOSED-PR: the public pull request's live state, read before a republish pushes. Absent, unreadable or `unknown`: the republish stops with the failed code (fail closed). A throw means GitHub could not be asked. */
    pullRequestState?(input: { accountId: string; codeRepo: string; number: number }): Promise<"open" | "closed" | "merged" | "unknown">;
    /** D#598 P1f-5c: opens the pull request on the paired repo's already-pushed branch (base `main`), with a fresh token it revokes before it returns. No git. Throws an error with `code` `pr_failed` or `public_unavailable`. */
    openPullRequest(input: { accountId: string; codeRepo: string; branch: string; title: string; body: string }): Promise<{ number: number; url: string }>;
    /** D#6 ONE-CI-PER-ITEM: `ci:full` on a pull request the sandbox hook just opened (listed repositories only; best-effort, never throws). Absent: nothing is labelled here. */
    ensureFullCiLabel?(input: { accountId: string; codeRepo: string; number: number }): Promise<unknown>;
    /** FIXROUND-REFRESH-HEAD: the public branch's head (null: no such branch), with a fresh token revoked before it returns. Absent: a fix round of a paired item that pushed is refused. */
    branchHead?(input: { accountId: string; codeRepo: string; branch: string }): Promise<string | null>;
  };
  /** D#598 P1f-5c: the PRIVATE repo's pull request side, the same port a runner run's `done` opens its pull request with. Absent: the platform opens none. */
  pullRequests?: RunPullRequestPort;
  /** The ports the fix round's base sync uses (merge the base into the private branch). Absent: a `base_diverged` refusal is not recovered from. */
  fixHeads?: FixRoundHeadPorts | null;
  /**
   * Whether the two main branches now agree on every file the change touches (`base`..`head`), read from GitHub only. It is what says the cause of a
   * `base_diverged` or `public_tip_moved` refusal is gone. Absent: no refused publish is retried by itself.
   */
  mainHoldsChange?: (input: { repo: { id: string; owner: string; name: string }; publicRepoId: string; codeRepo: string; overlayGlobs: readonly string[]; base: string; head: string }) => Promise<boolean>;
  /**
   * Whether the private default branch holds what the merge of public pull request `prNumber`, built on public commit `tip`, did; read from GitHub only. A part that waits for a merged one starts only then
   * (autoStartSweep.ts). Absent: no arrival is ever recorded.
   */
  mainCarries?: (input: { at?: string; repo: { id: string; owner: string; name: string }; publicRepoId: string; codeRepo: string; overlayGlobs: readonly string[]; tip: string; head: string; accountId: string; prNumber: number }) => Promise<boolean>;
  /**
   * Whether the private branch moved from `from` to `head` only by the platform's own merges of the default branch (platformMerges.ts). It lets the wake go on
   * after a crash between such a merge and its push. `made` is the ids of the merges our base sync recorded for the item. Absent: a branch that moved at all is left to a person.
   */
  onlyBaseMerges?: (input: { repo: { id: string; owner: string; name: string }; branch: string; from: string; head: string; made: readonly string[]; parent?: { branch: string; head: string } }) => Promise<boolean>;
  /** Whether the account's pipeline surface is on, read on a login that may read it. The composition root provides it; absent, the wake reads it on `pool`. */
  pipelineOn?: (accountId: string) => Promise<boolean>;
  /** D#598 P1f-5c: a stacked item's pull request opens against its parent's branch, read through the build step's own port. */
  stackBase?: StackBasePort;
  now?: () => number;
  /**
   * Ask the merge gate once about a public head the platform has just put there (`reaskMergeGate` with `publishedHead`): the gate had stopped because that head was
   * not reviewed, or (`opened`, a first publish) because there was no public pull request. Absent: the card's own buttons remain.
   */
  askGate?: (input: { accountId: string; workItemId: string; publicHead: string; opened?: boolean }) => Promise<void>;
  /**
   * Start the one review of a held part of a paired repository, once its public pull request shows `privateHead` (`lookUpdate`). `prNumber` is that pull request,
   * `mergedPr` the other part's. Absent: such a part is left to a person.
   */
  askLook?: (input: { accountId: string; workItemId: string; privateHead: string; prNumber: number; codeRepo: string; mergedPr: number; /** The new head of an item held for shared files (`overlapUpdate`). */ overlap?: true; /** The private default head a look for a taken number is about: one look for each. */ since?: string }) => Promise<void>;
  /** `observe`: what a push nobody pressed cannot account for is logged and sent as before. Absent or anything else: it is held for a person (`publishProof.ts`). */
  proofMode?: "enforce" | "observe";
  /** The waits for a late push record; a real timer when absent. */
  sleep?: (ms: number) => Promise<void>;
}

/** The refusals a newer main can cure by itself. `parent_not_on_default` is the restack wake's (restack.ts); content and permission refusals are never here. */
export const WAKE_RETRY_CODES: readonly string[] = ["base_diverged", "public_tip_moved"];

/** Why a publish was refused `bad_input` before any attempt: a closed set, so the log says which input was missing while the stored code stays one word. */
export type BadInputReason = "no_identity" | "base_missing" | "head_missing" | "default_tip_missing";

export type PublishResult =
  /** Nothing to do: the item is unpaired, the run is not a finished sandbox executor run, or the item may not retry now. No run row, no sandbox. */
  | { kind: "skipped"; why: "not_paired" | "not_done" | "not_retryable" | "busy" }
  /** The push was refused (or the platform could not start it); `attemptNo` is set when a sandbox attempt was made. */
  | { kind: "refused"; code: string; attemptNo: number | null; reason?: BadInputReason }
  | { kind: "published"; state: "pr_opened" | "pushed_pr_not_opened" | "no_public_change"; attemptNo: number }
  /** FIXROUND-REPUBLISH (R2-c2): a sandbox fix round's change replaced the head of the open public pull request's branch. */
  | { kind: "updated"; attemptNo: number }
  /** The worker was built without the publish ports: nothing was read, recorded or started. */
  | { kind: "not_configured" };

interface Facts {
  runId: string;
  status: string;
  sandboxSide: boolean;
  /** The private head the public branch was last built from. */
  sourceHead: string | null;
  baseSha: string | null;
  workItemId: string;
  repo: { id: string; owner: string; name: string };
  title: string;
  pushId: string;
  codeRepo: string;
  branch: string;
  stampedDigest: string;
  state: PlanePushState;
  managedByPerson: boolean;
  pushAttempts: number;
  /** Push attempts whose publish run is a child of THIS executor run (a Build again run starts from none, whatever the record already holds). */
  runPushAttempts: number;
  /** This executor run already opened (or reused) its private pull request: a replay opens nothing, and a pull request a person closed is never reopened. */
  privatePrDone: boolean;
  lastPushRuntime: RetryFacts["lastPushRuntime"];
  /** The push row's refusal code (a deterministic refusal is not retried). */
  code: string | null;
  /** FIXROUND-REPUBLISH (R2-c2): the head the platform last left on the public branch (the stamp), the base a sandbox fix round was brought up to date with, and the update attempts this run already has. */
  stamp: string | null;
  /** The push row's recorded pull request number (the live state is read for it). */
  prNumber: number | null;
  /** The work item's stage now: a pull request closed or merged on GitHub leaves the push row at `pr_opened`, and it is the item that records it. */
  itemStage: string;
  fixBase: { sha: string; branch: string; conflict: boolean } | null;
  updateAttempts: number;
  pairing: { codeRepo: string; overlayGlobs: string[]; identifierRulesPath: string | null; planDataRulesPath: string | null; prFooter: string | null } | null;
}

/**
 * The executor run (named, or the item's newest sandbox executor run), its push row, the attempts so far and the pairing as it is now. An item
 * paired to two repos over time has two push rows: the one whose `code_repo` is the CURRENT pairing's is chosen (case-folded); with no pairing, or
 * none matching, the newest row is returned and the caller refuses on the mismatch. The choice never depends on row order.
 */
async function readFacts(client: PoolClient, accountId: string, which: { runId: string } | { workItemId: string }): Promise<Facts | null> {
  const byRun = "runId" in which;
  const { rows } = await client.query(
    `SELECT r.id AS run_id, r.status, r.job_signed IS NULL AND r.runtime = 'production' AS sandbox_side, r.head_sha, r.work_item_id, r.dispatch_repo_id,
            rp.gh_owner, rp.gh_name, COALESCE(w.title, '') AS title, w.stage AS item_stage
       FROM agent_runs r
       JOIN work_items w ON w.account_id = r.account_id AND w.id = r.work_item_id
       JOIN repos rp ON rp.account_id = r.account_id AND rp.id = r.dispatch_repo_id
      WHERE r.account_id = $1 AND r.role = 'executor' AND ${byRun ? "r.id = $2" : "r.work_item_id = $2 AND r.status = 'succeeded' AND r.runtime = 'production'"}
      ORDER BY r.created_at DESC, r.id LIMIT 1`,
    [accountId, byRun ? which.runId : which.workItemId],
  );
  const r = rows[0];
  if (!r) return null;
  // The base the build started from is the ORIGINAL build run's: fix rounds are executor runs that continue the chain (each one's parent is the previous executor run),
  // and their head is where the round ended, never the build's base. Walk to the root of the chain.
  const { rows: roots } = await client.query<{ head_sha: string | null }>(
    `WITH RECURSIVE chain AS (
       SELECT id, parent_run_id, head_sha, 0 AS depth FROM agent_runs WHERE account_id = $1 AND id = $2
       UNION ALL
       SELECT p.id, p.parent_run_id, p.head_sha, c.depth + 1 FROM chain c
         JOIN agent_runs p ON p.account_id = $1 AND p.id = c.parent_run_id AND p.role = 'executor' AND p.work_item_id = $3
        WHERE c.depth < 50
     ) SELECT head_sha FROM chain ORDER BY depth DESC LIMIT 1`,
    [accountId, r.run_id, r.work_item_id],
  );
  // A restack round is always a later round: one with no link to the run before it would read its own start as the build's, and the publish hook would skip the restack check. It has no base.
  const { rows: unlinked } = await client.query("SELECT 1 FROM agent_runs x JOIN run_events e ON e.account_id = x.account_id AND e.run_id = x.id AND e.kind = $3 WHERE x.account_id = $1 AND x.id = $2 AND x.parent_run_id IS NULL LIMIT 1", [accountId, r.run_id, RESTACK_EVENT]);
  const buildBase = unlinked.length > 0 ? null : roots[0] ? roots[0].head_sha : r.head_sha;
  const { rows: pairs } = await client.query<{ code_repo: string; overlay_globs: string[]; identifier_rules_path: string | null; plan_data_rules_path: string | null; pr_footer: string | null }>(
    "SELECT code_repo, overlay_globs, identifier_rules_path, plan_data_rules_path, pr_footer FROM repo_pairing WHERE repo_id = $1 AND account_id = $2",
    [r.dispatch_repo_id, accountId],
  );
  const p = pairs[0];
  const { rows: pushes } = await client.query(
    `SELECT id, code, code_repo, branch, pairing_digest, state, head_sha, source_head, replace_authorized_head, pr_number, managed_by_person_at IS NOT NULL AS managed FROM plane_pushes
      WHERE account_id = $1 AND work_item_id = $2 AND repo_id = $3
      ORDER BY COALESCE(lower(code_repo) = lower($4::text), false) DESC, created_at DESC, id DESC LIMIT 1`,
    [accountId, r.work_item_id, r.dispatch_repo_id, p?.code_repo ?? null],
  );
  const push = pushes[0];
  if (!push) return null;
  const { rows: stats } = await client.query<{ n: number; last: RetryFacts["lastPushRuntime"] }>(
    `SELECT count(*)::int AS n, (array_agg(runtime ORDER BY attempt_no DESC))[1] AS last FROM plane_push_attempts WHERE account_id = $1 AND plane_push_id = $2 AND kind = 'push'`,
    [accountId, push.id],
  );
  const { rows: own } = await client.query<{ pushes: number; marked: boolean }>(
    `SELECT (SELECT count(*)::int FROM plane_push_attempts a JOIN agent_runs pr ON pr.account_id = a.account_id AND pr.id = a.run_id
              WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'push' AND pr.parent_run_id = $3) AS pushes,
            EXISTS (SELECT 1 FROM run_events WHERE account_id = $1 AND run_id = $3 AND kind = $4) AS marked`,
    [accountId, push.id, r.run_id, PRIVATE_PR_MARKER],
  );
  // The base the cloud wrote when it started a sandbox fix round that must update the public pull request (a malformed one reads as none: the round then publishes nothing).
  const { rows: bases } = await client.query<{ payload: { base_sha?: unknown; branch?: unknown } | null }>("SELECT payload FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 ORDER BY seq DESC LIMIT 1", [accountId, r.run_id, FIX_BASE_EVENT]);
  const b = bases[0]?.payload;
  const fixBase = b && typeof b.base_sha === "string" && SHA.test(b.base_sha) && typeof b.branch === "string" && UPDATE_BRANCH.test(b.branch) && !b.branch.includes("..") ? { sha: b.base_sha, branch: b.branch, conflict: (b as { conflict?: unknown }).conflict === true } : null;
  const { rows: updates } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM plane_push_attempts a JOIN agent_runs pr ON pr.account_id = a.account_id AND pr.id = a.run_id
      WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'fix_round' AND pr.parent_run_id = $3`,
    [accountId, push.id, r.run_id],
  );
  return {
    itemStage: r.item_stage as string,
    stamp: typeof push.replace_authorized_head === "string" ? push.replace_authorized_head : typeof push.head_sha === "string" ? push.head_sha : null, fixBase, updateAttempts: updates[0]?.n ?? 0, prNumber: typeof push.pr_number === "number" ? push.pr_number : null,
    runId: r.run_id, status: r.status, sandboxSide: r.sandbox_side === true, baseSha: buildBase, workItemId: r.work_item_id,
    repo: { id: r.dispatch_repo_id, owner: r.gh_owner, name: r.gh_name }, title: r.title,
    sourceHead: typeof push.source_head === "string" ? push.source_head : null,
    pushId: push.id, code: typeof push.code === "string" ? push.code : null, codeRepo: push.code_repo, branch: push.branch, stampedDigest: push.pairing_digest, state: push.state, managedByPerson: push.managed === true,
    // An item refused before any sandbox was started has no attempt yet; its executor ran in the sandbox, so a retry is a sandbox retry.
    pushAttempts: stats[0]?.n ?? 0, runPushAttempts: own[0]?.pushes ?? 0, privatePrDone: own[0]?.marked === true, lastPushRuntime: stats[0]?.last ?? (r.sandbox_side === true ? "sandbox" : null),
    pairing: p ? { codeRepo: p.code_repo, overlayGlobs: p.overlay_globs, identifierRulesPath: p.identifier_rules_path, planDataRulesPath: p.plan_data_rules_path, prFooter: p.pr_footer } : null,
  };
}

const SHA = /^[0-9a-f]{40}$/;
/** The private branch of a fix round's pull request: the item's issue branch or a runner's run branch, both under `fx/`. */
const UPDATE_BRANCH = /^fx\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

const digestOf = (p: NonNullable<Facts["pairing"]>): string => pairingDigest({ codeRepo: p.codeRepo, overlayGlobs: p.overlayGlobs, identifierRulesPath: p.identifierRulesPath, planDataRulesPath: p.planDataRulesPath });

/** Thrown inside the create transaction when the row already has its three push attempts: the run row and the attempt row roll back together. */
class AttemptLimitReached extends Error {}
/** Thrown inside the create transaction when a first attempt finds an earlier push attempt (a replay that raced the first one). */
class AttemptOutOfOrder extends Error {}
/** Thrown inside the create transaction when, under the row lock, the push row is no longer in the state this attempt was read in, or a person has taken the branch over. */
class PushRowChanged extends Error {}
/** The schema index that allows one live publish run per executor run (0680): the only unique violation that means "another attempt is in flight". */
const LIVE_CHILD_INDEX = "agent_runs_one_live_continuation_per_parent";

/** `after_refusal`: the one publish a fix round gets for an item whose first publish the scan refused. It is a first publish from a refused record. */
/** `recover`: the one automatic push after `base_diverged`, once the private branch was brought up to date. `auto`: the same for a stacked piece whose parent's change landed. */
/** `wake`: the one push the platform makes by itself after a refusal a newer main cured (see `wakeRetry`). */
type Mode = "first" | "retry" | "after_refusal" | "recover" | "auto" | "wake";

/**
 * THE question every send passes. A person who pressed for exactly this send is its own answer, unless they asked for changes after that press. Nothing else goes
 * out while a person's Request changes waits (no run has taken the note, or the run that did has not succeeded), and the version the note was about never goes
 * out by itself: `head` is the private commit this send would publish. A held send is written on the build's run, so that the wake finds it once nothing holds
 * it (`readHeldSends`).
 */
async function heldForNote(deps: PlanePublishDeps, accountId: string, facts: Facts, branch: string, head: string, press: Press | null): Promise<boolean> {
  // The job that carries a press can run late, or again: a note made since is the person's newer word.
  if (press !== null && !(press.at && (await withTenant(deps.pool, accountId, (c) => hasNoteSince(c, accountId, facts.workItemId, press.at!))))) return false;
  const hold = await withTenant(deps.pool, accountId, (c) => readPublishHold(c, accountId, facts.workItemId));
  let why: HeldWhy | null = hold.waiting === null ? null : "waiting";
  for (const from of why === null ? hold.turnedDown : []) {
    try {
      // Held too when it is that version with only the platform's own merges on top: a base brought up to date changes nothing the person saw.
      if (from === head || (await deps.onlyBaseMerges?.({ repo: facts.repo, branch, from, head, made: await recordedMerges(deps.pool, accountId, facts.workItemId), ...(await publishedParent(deps, accountId, facts.workItemId)) })) === true) why = "turned_down";
    } catch {
      // fx-swallow-ok: GitHub could not be asked whether this is still that version, so nothing is sent; the next look asks again
      why = "unread";
    }
    if (why !== null) break;
  }
  if (why !== null) await noteHeldSend(deps, accountId, facts.runId, why, head);
  return why !== null;
}

type HeldWhy = "waiting" | "turned_down" | "unread";

/** Once for a run, a reason and a commit. The commit is the one the card names for the person's press. */
async function noteHeldSend(deps: PlanePublishDeps, accountId: string, runId: string, why: HeldWhy, head: string): Promise<void> {
  await withTenant(deps.pool, accountId, async (c) => {
    const { rows } = await c.query("SELECT 1 FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 AND payload->>'why' = $4 AND payload->>'head' = $5 LIMIT 1", [accountId, runId, SEND_HELD_EVENT, why, head]);
    if (rows.length === 0) await insertRunEvent(c, accountId, runId, SEND_HELD_EVENT, { why, head });
  });
}

/** The half of that question that the records alone answer, asked again under the item's lock where a send's run is created, so that a press and a send cannot miss each other. */
async function noteStops(client: PoolClient, accountId: string, workItemId: string, press: Press | null): Promise<boolean> {
  await lockMergeDecision(client, accountId, workItemId);
  if (press === null) return (await readPublishHold(client, accountId, workItemId)).waiting !== null;
  // A person's press is stopped only by a note made since they pressed, which may have landed while the send was being prepared.
  return press.at ? hasNoteSince(client, accountId, workItemId, press.at) : false;
}

/**
 * Whether the platform may act on the item without being asked: not finished, closed or stopped by a person, no person's note waiting for a run that did it,
 * and (where `otherThan` is given) with no run still going besides that one. It stops the work before a send; the send itself asks `heldForNote`.
 */
async function mayActUnasked(client: PoolClient, accountId: string, workItemId: string, otherThan?: string | null): Promise<boolean> {
  const { rows } = await client.query<{ stage: string; halted: boolean; live: boolean }>(
    `SELECT w.stage, w.halted_at IS NOT NULL AS halted,
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id AND r.id IS DISTINCT FROM $3::uuid AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled')) AS live
       FROM work_items w WHERE w.account_id = $1 AND w.id = $2`,
    [accountId, workItemId, otherThan ?? null],
  );
  const item = rows[0];
  return item !== undefined && !item.halted && !(TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(item.stage) && !IN_DISCUSSION_STAGES.includes(item.stage) && (otherThan === undefined || !item.live) && (await readPublishHold(client, accountId, workItemId)).waiting === null;
}

/** A person's press of Try the push again: the private commit the card showed them, or null when it showed none. */
type Press = { commit: string | null; /** When the person pressed, where the press was carried out later. */ at?: string | null };

/**
 * `expectedHead` (the wake): the private branch is sent only while it is still at that commit. `shown` (a press, mode `retry`): the branch is sent only when it is
 * at that commit, or at that commit with nothing but the platform's own recorded merges on top. The id checked here is the one the sandbox is handed and fetches, so
 * a branch that moves afterwards changes nothing that is sent.
 */
async function attempt(deps: PlanePublishDeps, accountId: string, which: { runId: string } | { workItemId: string }, mode: Mode, press: Press | null, expectedHead?: string): Promise<PublishResult> {
  const shown = press?.commit ?? null;
  const now = deps.now ?? Date.now;
  const facts = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, which));
  if (!facts || !facts.sandboxSide) return { kind: "skipped", why: "not_paired" };
  if (facts.status !== "succeeded") return { kind: "skipped", why: "not_done" };
  /** Records a refusal on the item with no attempt spent (nothing was started), e.g. a limit reached or a pairing now off. */
  const refuse = async (code: string, reason?: BadInputReason): Promise<PublishResult> => {
    // Nobody asked for the wake's push: what stops it before it starts is written nowhere, so the refusal the next look is chosen by stays as it was.
    if (mode === "wake") return { kind: "skipped", why: "not_retryable" };
    await withTenant(deps.pool, accountId, (c) => recordVerifiedOutcome(c, { accountId, id: facts.pushId, outcome: { state: "refused", code } }));
    // A retry's reason is logged by the retry workflow's own line; a first publish has none, so it logs here.
    if (reason !== undefined && mode === "first") console.info(JSON.stringify({ event: "plane.publish_refused", work_item_id: facts.workItemId, code, reason }));
    return { kind: "refused", code, attemptNo: null, ...(reason === undefined ? {} : { reason }) };
  };

  if (mode === "retry" || mode === "auto" || mode === "wake") {
    if (!mayRetryPublish(facts)) {
      if (facts.state === "refused" && facts.lastPushRuntime === "sandbox" && facts.pushAttempts >= PUBLISH_ATTEMPT_LIMIT && !facts.managedByPerson) return refuse(PUBLISH_CODES.retryLimit);
      return { kind: "skipped", why: "not_retryable" };
    }
    if (facts.pairing === null) return refuse(PUBLISH_CODES.pairingOff);
  } else if (mode !== "recover" && (facts.runPushAttempts > 0 || (mode === "first" && facts.state !== "building" && facts.state !== "scanning"))) {
    // The first attempt runs once per executor run: a replay of this run must not start a second sandbox. A Build again run is a new run, so it publishes
    // (the record-wide cap of three push attempts still applies, below).
    // (An item whose record already moved on, such as an open public pull request, is not at the start of its public change.)
    return { kind: "skipped", why: "busy" };
  } else if (facts.pairing === null || digestOf(facts.pairing) !== facts.stampedDigest) {
    // The pairing moved since the build started: nothing is pushed (C4). A retry reads the pairing as it is now; Build again re-stamps.
    return refuse("pairing_changed");
  }
  const pairing = facts.pairing!;
  // The pairing now names another public repo than this push row: the retry would push to the repo the owner unpaired. Nothing starts, no attempt is spent.
  if (pairing.codeRepo.toLowerCase() !== facts.codeRepo.toLowerCase()) return refuse("pairing_changed");
  const givenDigest = digestOf(pairing);

  // Everything the platform can check BEFORE it spends an attempt: a problem here is `public_unavailable` and leaves the retry available.
  const identity = deps.identity();
  if (identity === null) return refuse("bad_input", "no_identity");
  if (facts.baseSha === null || !SHA.test(facts.baseSha)) return refuse("bad_input", "base_missing");
  // D#483 S5-b2c-4 (R9): the issue number and the private branch are the build identity's, never `gh_number` or an `fx/issue-<n>` built here. A new publish starts something (`start`); a retry reads what already
  // happened (`observe`). A refusal stores the resolver's code for a planned PR child; a top-level item keeps `bad_input`, as before.
  const resolved = await resolveIdentity(deps.pool, accountId, facts.workItemId, mode === "first" ? "start" : "observe");
  if (!resolved.ok) return refuse(resolved.code);
  const build = resolved.identity;
  // Final guard, before any attempt is spent: a child's finished body that would still close an issue is never published.
  if (childTextRefused(facts.title, facts.runId, pairing.prFooter, build)) return refuse(CHILD_BODY_CLOSING_CODE);
  let policy: NetworkPolicyRule[];
  let head: string | null;
  let defaultTip: string | null;
  try {
    policy = await deps.networkPolicy();
    head = await deps.privateHead({ repo: facts.repo, branch: build.branch });
    defaultTip = await deps.privateDefaultHead({ repo: facts.repo });
  } catch {
    // fx-swallow-ok: the proxy host or GitHub could not be used; nothing was started, the item shows the fixed unavailable refusal
    return refuse("public_unavailable");
  }
  if (head === null) return refuse("bad_input", "head_missing");
  if (expectedHead !== undefined && head !== expectedHead) return { kind: "skipped", why: "not_retryable" };
  if (await heldForNote(deps, accountId, facts, build.branch, head, press)) return { kind: "skipped", why: "not_retryable" };
  const heldHead = () => withTenant(deps.pool, accountId, (c) => readHeldHead(c, accountId, facts.workItemId));
  /** Holds the first publish for a person, at this commit. */
  const hold = async (why: Unproven): Promise<PublishResult> => {
    await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, PROOF_HELD_EVENT, { head }));
    return refuse(why === "branch_changed" ? "publish_branch_changed" : "publish_no_record");
  };
  // The publish at the end of a run, with nobody pressing. The other unpressed pushes prove their head against the refused one before they get here (`unpressedHead`, the wake).
  // With the pushes used up nothing can be sent, so nothing is proven: the item ends at the retry limit, as it did.
  if (((mode === "first" && press === null) || mode === "after_refusal") && hasPushAttemptLeft(facts.pushAttempts)) {
    const why = await unproven(deps, accountId, facts, build.branch, head);
    if (why !== null) return hold(why);
    // An item held before is bound from here to what the platform has now accounted for.
    if ((await heldHead()) !== null) await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, PROOF_HELD_EVENT, { head }));
  }
  if (defaultTip === null || !SHA.test(defaultTip)) return refuse("bad_input", "default_tip_missing");
  // A press is for the commit the card showed, which the press carries: what the record names by now may be something an earlier press has only just written. The hold
  // records the branch's commit, so the card names it.
  // Refused before any attempt, the card had no commit to show: the branch's is recorded for it to name, and the reason the item was refused for stays as it is.
  if (mode === "retry" && shown === null && facts.pushAttempts === 0 && facts.code !== null) {
    await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, PROOF_HELD_EVENT, { head }));
    return { kind: "refused", code: facts.code, attemptNo: null };
  }
  if (press !== null && (shown === null || !(await onlyPlatformMerges(deps, accountId, facts, build.branch, shown, head)))) return hold(shown === null ? "no_record" : "branch_changed");
  // D#6 FIRST-PUBLISH-BASE-DRIFT: a round before this publish may have merged the pull request's base into the branch, so the diff base is read by the hook from the fetched commits, never from a record. A change on the default
  // branch is diffed from the merge base of its head with the default branch. A stacked change is diffed from the merge base of its head with its parent's branch tip as the build step's own port reads it now (an open parent whose
  // pull request head and branch tip agree). A parent that merged into the default branch left its work there, so the change is a default-branch change; any other end, or a parent that cannot be read, refuses the publish before any
  // attempt is spent, never a guess at an older base. The parent is read AFTER the branch head, so a round that merges the parent in between cannot leave its delta in the diff.
  const parentRow = await withTenant(deps.pool, accountId, (c) => readStackParentForRead(c, accountId, facts.workItemId));
  let baseMode: { baseIsDefaultMergeBase: true; parentMerged?: true; parentFinalHead?: string } | { privateBaseTip: string } | null = parentRow === null ? { baseIsDefaultMergeBase: true } : null;
  if (parentRow !== null) {
    try {
      if (deps.stackBase && (parentRow.prNumber !== null || parentRow.publicPr !== null)) {
        const decided = decideStackStart(await retryTransientRead(() => deps.stackBase!.readParent(parentReadInput(accountId, facts.repo, parentRow))));
        if (decided.ok) baseMode = decided.base !== null && SHA.test(decided.base.sha) ? { privateBaseTip: decided.base.sha } : decided.base === null ? { baseIsDefaultMergeBase: true, parentMerged: true, ...(await parentPublishedHead(deps, accountId, parentRow.parentId, facts.workItemId)) } : null;
      }
    } catch {
      // fx-swallow-ok: the parent could not be read; the publish is refused with the fixed reason and nothing from GitHub is kept
      baseMode = null;
    }
    if (baseMode === null) return refuse("stack_base_unavailable");
  }

  // The attempt row and the run row commit TOGETHER, and BEFORE any sandbox exists. The name is `pp-` plus exactly this attempt's id.
  const attemptId = randomUUID();
  const name = sandboxNameFor({ role: PLANE_PUBLISH_ROLE, runId: attemptId, attemptId });
  let attemptNo = 0;
  let publishRunId: string;
  try {
    publishRunId = (
      await insertAgentRun(deps.pool, {
        id: randomUUID(), accountId, workItemId: facts.workItemId, parentRunId: facts.runId, role: PLANE_PUBLISH_ROLE, runtime: "production", dispatchRepoId: facts.repo.id,
        beforeCreate: async (client) => {
          if (await noteStops(client, accountId, facts.workItemId, press)) throw new PushRowChanged();
        },
        inCreateTransaction: async (client, runId) => {
          const { rows: locked } = await client.query<{ state: string; code: string | null; managed: boolean }>(
            "SELECT state, code, managed_by_person_at IS NOT NULL AS managed FROM plane_pushes WHERE account_id = $1 AND id = $2 FOR UPDATE",
            [accountId, facts.pushId],
          );
          // The facts above were read before this lock: a person may have taken the branch over, or the row moved on, since. Act only on what is true now.
          const now = locked[0];
          const stateOk = mode === "first" ? now?.state === "building" || now?.state === "scanning" : now?.state === "refused";
          if (!now || now.managed || !stateOk) throw new PushRowChanged();
          // Nobody asked for an automatic push: the item may have been closed or stopped, or a run started, since it was chosen.
          if ((mode === "recover" || mode === "auto" || mode === "wake") && !(await mayActUnasked(client, accountId, facts.workItemId, runId))) throw new PushRowChanged();
          // A try after an outage: the stop check again, under the lock.
          if (mode === "auto" && TRANSIENT_PUBLISH_CODES.includes(now.code ?? "") && (await readPublishStop(client, accountId, facts.workItemId)) !== null) throw new PushRowChanged();
          // The wake's whole check again, under the lock: the repository may have been switched or the surface turned off while this was being prepared.
          if (mode === "wake" && !(await readWakeCheck(client, accountId, facts.workItemId, facts.pushId, deps.pipelineOn)).ok) throw new PushRowChanged();
          // Numbered per kind, like the runner path (migration 0882): past the highest PUSH number, so a PR-open retry never uses one up.
          const { rows } = await client.query<{ pushes: number; top: number; own: number }>(
            `SELECT count(*)::int AS pushes, COALESCE(max(a.attempt_no), 0)::int AS top, (count(*) FILTER (WHERE pr.parent_run_id = $3))::int AS own
               FROM plane_push_attempts a LEFT JOIN agent_runs pr ON pr.account_id = a.account_id AND pr.id = a.run_id
              WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'push'`,
            [accountId, facts.pushId, facts.runId],
          );
          const pushes = rows[0]?.pushes ?? 0;
          attemptNo = (rows[0]?.top ?? 0) + 1;
          // A recovery acts only while no other attempt of this run has been made since its facts were read.
          if (mode === "recover" ? (rows[0]?.own ?? 0) !== facts.runPushAttempts : mode !== "retry" && mode !== "auto" && mode !== "wake" && (rows[0]?.own ?? 0) !== 0) throw new AttemptOutOfOrder();
          // The push nobody asked for is made only while no other attempt was made since its facts were read: it never takes the last one.
          if (mode === "wake" && pushes !== facts.pushAttempts) throw new AttemptOutOfOrder();
          if (pushes >= PUBLISH_ATTEMPT_LIMIT || attemptNo > PUBLISH_ATTEMPT_LIMIT) throw new AttemptLimitReached();
          await client.query(`INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no) VALUES ($1, $2, $3, $4, 'sandbox', 'push', $5)`, [attemptId, accountId, facts.pushId, runId, attemptNo]);
          await client.query("SELECT agent_run_sandbox_mark($1::uuid, $2::uuid, true, NULL, false, NULL, NULL, $3::text)", [accountId, runId, name]);
        },
      })
    ).id;
  } catch (err) {
    if (err instanceof AttemptLimitReached) return refuse(PUBLISH_CODES.retryLimit);
    if (err instanceof AttemptOutOfOrder) return { kind: "skipped", why: "busy" };
    // Where a note made meanwhile is what changed, the held send is written down like the one above.
    if (err instanceof PushRowChanged) return (await heldForNote(deps, accountId, facts, build.branch, head, press)) ?{ kind: "skipped", why: "not_retryable" } : { kind: "skipped", why: mode === "retry" ? "not_retryable" : "busy" };
    if (isLockTimeout(err)) return { kind: "skipped", why: "busy" };
    // Another attempt is in flight (the live-child index). Any other unique violation is a real fault and is not hidden as "busy".
    const pg = err as { code?: string; constraint?: string } | undefined;
    if (pg?.code === "23505" && pg.constraint === LIVE_CHILD_INDEX) return { kind: "skipped", why: "busy" };
    throw err;
  }

  // From here the attempt is real: whatever happens, it ends terminal and the sandbox ends deleted (runPublishSandbox's finally).
  const text = buildPlanePushText({ itemTitle: textTitle(facts.title, build), runId: facts.runId, prFooter: pairing.prFooter, issueNumber: build.issueNumber, child: build.isChild });
  await noteFooterSkipped(deps.pool, accountId, facts.runId, pairing.prFooter, build);
  const input: PlanePublishInput = {
    own: { owner: facts.repo.owner, name: facts.repo.name }, codeRepo: facts.codeRepo, privateBase: facts.baseSha, privateHead: head, privateDefaultTip: defaultTip, ...baseMode!, branch: facts.branch, title: text.title, body: text.body,
    identity, commitTime: Math.floor(now() / 1000),
    pairing: { overlayGlobs: pairing.overlayGlobs, identifierRulesPath: pairing.identifierRulesPath, planDataRulesPath: pairing.planDataRulesPath },
  };
  const began = await writeRunStatus(deps.pool, { accountId, runId: publishRunId, from: "pending", to: "running" });
  if (!began.updated) {
    // Cancelled before it started: no sandbox. The attempt is finished and the item can try again.
    await finishAttempt(deps.pool, accountId, { pushId: facts.pushId, attemptId, runId: publishRunId, outcome: { state: "refused", code: PUBLISH_CODES.hookCrashed }, label: PUBLISH_CODES.hookCrashed, failed: true, usd: 0, envelope: null });
    return { kind: "refused", code: PUBLISH_CODES.hookCrashed, attemptNo };
  }
  const started = now();
  let outcome: VerifiedOutcome;
  let label: string;
  let crashed = false;
  try {
    const run = await runPublishSandbox(deps.port, { sandboxName: name, hook: deps.hook(), input, networkPolicy: policy });
    if (run.kind === "crashed") {
      crashed = true;
      ({ outcome, label } = { outcome: { state: "refused", code: PUBLISH_CODES.hookCrashed }, label: PUBLISH_CODES.hookCrashed });
    } else {
      // The pairing is hook INPUT, so the hook cannot see a later change: the worker re-reads its digest now and trusts nothing from the hook if it moved.
      const after = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
      ({ outcome, label } = after?.pairing && digestOf(after.pairing) === givenDigest ? await verify(deps, accountId, facts, run.terminal) : { outcome: { state: "refused", code: "pairing_changed" }, label: "pairing_changed" });
    }
  } catch {
    // fx-swallow-ok: the sandbox, the write or GitHub failed in a way the hook's output cannot explain; the item shows the fixed crash refusal
    crashed = true;
    ({ outcome, label } = { outcome: { state: "refused", code: PUBLISH_CODES.hookCrashed }, label: PUBLISH_CODES.hookCrashed });
  }
  // The public head is stamped with the private head it was built from (read before the sandbox started), so the merge gate can tie the two.
  if (outcome.headSha !== undefined) outcome = { ...outcome, sourceHead: head };
  const seconds = Math.max(0, Math.round((now() - started) / 1000));
  // The price comes from the vCPUs this sandbox was created with (1), not the pinned 2 every agent sandbox has.
  const cost = sandboxRunCost([{ ownDurationMs: seconds * 1000 }], { vcpus: PLANE_PUBLISH_VCPUS });
  await finishAttempt(deps.pool, accountId, {
    pushId: facts.pushId, attemptId, runId: publishRunId, outcome, label, failed: crashed, usd: cost.usd,
    envelope: { publish: { attempt_no: attemptNo, outcome: label, seconds, vcpus: PLANE_PUBLISH_VCPUS, usd: cost.usd, basis: cost.basis, private_head: head, ...(mode === "recover" || mode === "auto" || mode === "wake" ? { auto: true } : {}) } },
    // R9: the hosted side confirmed the pull request, so a planned PR child's binding to it is written in the same transaction as the push row's outcome (set once).
    ...(build.isChild && outcome.state === "pr_opened" && outcome.prNumber !== undefined ? { after: (client: PoolClient) => bindChildCodePullRequest(client, accountId, facts, outcome.prNumber!) } : {}),
  });
  if (outcome.state === "refused") {
    // One structured line per refused publish: the item, the code and (for a private read) the closed class. Nothing else.
    logPublishRefused(facts.workItemId, outcome.code!, outcome.refusals?.find((r) => r.kind === PRIVATE_READ_REFUSAL_KIND)?.rule_key);
    return { kind: "refused", code: outcome.code!, attemptNo };
  }
  return askGateAbout(deps, accountId, facts.workItemId, { kind: "published", state: outcome.state as "pr_opened" | "pushed_pr_not_opened" | "no_public_change", attemptNo });
}

interface Finish {
  pushId: string;
  attemptId: string;
  runId: string;
  /** Null for an update attempt (a fix round): it never writes the push row's outcome; `after` records what it found. */
  outcome: VerifiedOutcome | null;
  after?: (client: PoolClient) => Promise<void>;
  label: string;
  failed: boolean;
  usd: number;
  envelope: Record<string, unknown> | null;
  /** The run's status now; `running` unless the run never got that far (the lost-run settle). */
  from?: "pending" | "running";
}

/**
 * The one final record of an attempt, in ONE transaction: the item's outcome, the attempt's `finished_at` and label, and the run's terminal status.
 * The run's status write is a compare-and-set from `running`; a run something else already ended (a cancel mid-flight) is simply left as it is, and
 * the outcome and the stamp are still written: a cancelled run never rolls back what the attempt found.
 */
async function finishAttempt(pool: Pool, accountId: string, f: Finish): Promise<void> {
  await withTenant(pool, accountId, async (client) => {
    if (f.outcome !== null) await recordVerifiedOutcome(client, { accountId, id: f.pushId, outcome: f.outcome });
    if (f.after) await f.after(client);
    await client.query("UPDATE plane_push_attempts SET finished_at = COALESCE(finished_at, now()), outcome = COALESCE(outcome, $3) WHERE account_id = $1 AND id = $2", [accountId, f.attemptId, f.label]);
    await writeRunStatusOn(client, {
      accountId, runId: f.runId, from: f.from ?? "running", to: f.failed ? "failed" : "succeeded", ...(f.failed ? { failureReason: PUBLISH_CODES.hookCrashed } : {}),
      result: { usd: f.usd, ...(f.envelope ? { envelope: f.envelope } : {}) },
    });
  });
}

/** A publish run still `running` this long after its sandbox was requested is lost even if the provider still lists the sandbox (it was created with a 75-minute timeout). */
export const PUBLISH_LOST_AFTER_MS = 80 * 60_000;

/**
 * The lost-run settle for publish runs, which the existing lost-run sweep calls for the `plane_publish` role in place of the sandbox target's (that one derives
 * an `rn-` name from the role). It acts only on the RECORDED name, and only when that name is exactly `pp-` plus the id of the attempt row whose `run_id` is this
 * run. A run whose sandbox is gone (or older than the sandbox's own timeout) ends `failed`, its attempt finishes `hook_crashed`, and the item's push row goes to
 * `refused` so "Try the push again" is offered. The sandbox is stopped and deleted by its recorded name, best effort (the reaper is the net).
 */
export function createPublishSettler(deps: { pool: Pool; port: SandboxPort; now?: () => number }): { settleIfLost(run: Pick<ExecutionRun, "id" | "accountId">): Promise<LostRunOutcome> } {
  const now = deps.now ?? Date.now;
  return {
    async settleIfLost(run) {
      const row = await withTenant(deps.pool, run.accountId, async (client) => {
        const { rows } = await client.query(
          `SELECT r.status, r.sandbox_name, r.sandbox_requested_at, r.work_item_id, r.parent_run_id, a.id AS attempt_id, a.plane_push_id, a.finished_at, a.kind
             FROM agent_runs r JOIN plane_push_attempts a ON a.account_id = r.account_id AND a.run_id = r.id
            WHERE r.account_id = $1 AND r.id = $2 AND r.role = $3`,
          [run.accountId, run.id, PLANE_PUBLISH_ROLE],
        );
        return rows[0];
      });
      if (!row || (row.status !== "running" && row.status !== "pending") || row.sandbox_name !== `pp-${row.attempt_id}`) return "alive";
      const handle = { runId: run.id, sandboxName: row.sandbox_name as string };
      const aged = row.sandbox_requested_at !== null && now() - new Date(row.sandbox_requested_at).getTime() > PUBLISH_LOST_AFTER_MS;
      // Still pending: its worker died before the sandbox was made, so only its age says anything (no sandbox is what a run about to start looks like too).
      if (row.status === "pending" && !aged) return "alive";
      let exists: boolean;
      try {
        exists = await deps.port.sandboxExists(handle);
      } catch {
        // fx-swallow-ok: the provider could not answer; a later tick looks again
        return "unknown";
      }
      if (exists && !aged) return "alive";
      if (exists) {
        try {
          await deps.port.stop(handle);
          await deps.port.deleteSandbox(handle);
        } catch {
          // fx-swallow-ok: the reaper deletes a publish sandbox whose run is terminal
        }
      }
      // A lost UPDATE of the open public pull request leaves the push row as it is (it still shows the earlier change) and sends the item to a person.
      const update = row.kind === "fix_round";
      await finishAttempt(deps.pool, run.accountId, {
        pushId: row.plane_push_id, attemptId: row.attempt_id, runId: run.id, from: row.status, outcome: update ? null : { state: "refused", code: PUBLISH_CODES.hookCrashed }, label: PUBLISH_CODES.hookCrashed, failed: true, usd: 0, envelope: null,
        ...(update ? { after: async (client: PoolClient) => void (await recordRepublishRefusal(client, { accountId: run.accountId, workItemId: row.work_item_id }, { code: REPUBLISH_FAILED, prNumber: null, moveToNeedsPerson: true, attempt: row.parent_run_id ?? run.id, keepCode: true })) } : {}),
      });
      return "settled";
    },
  };
}

/** One structured line per refused publish: the item, the code and (for a private read) the closed class. Nothing else; no tool text reaches this process. */
function logPublishRefused(workItemId: string, code: string, failureClass?: string): void {
  // A class is logged only for `private_read_failed` and only from the closed set: any other code's refusal entries are the sandbox's own text.
  const cls = code === "private_read_failed" && failureClass !== undefined && Object.hasOwn(PRIVATE_READ_CLASS_SENTENCE, failureClass) ? failureClass : undefined;
  console.info(JSON.stringify({ event: "plane.publish_refused", work_item_id: workItemId, code, ...(cls === undefined ? {} : { class: cls }) }));
}

/** The attempt label of a conflict round's republish that sat on the wrong parent or was rejected by the history check (C11-e1-4c); the conflict round's end reads it. */
export const HISTORY_REWRITTEN = "history_rewritten";

const REFUSED = (code: string, refusals?: PlanePublishLine["refusals"]): { outcome: VerifiedOutcome; label: string } => ({ outcome: { state: "refused", code, ...(refusals ? { refusals } : {}) }, label: code });

/** What an update attempt ends with: the stamp moves (`updated`), or the item goes to a person with the code the round's refusal is recorded under. */
type UpdateEnd = { kind: "updated"; headSha: string; tipSha: string } | { kind: "refused"; code: string; label: string; failureClass?: string; refusals?: PlanePublishLine["refusals"] };

/** The hook's terminal line for an UPDATE, believed only after GitHub confirms it (the same read of the branch as a first push). Anything doubtful is a failed update. */
async function verifyUpdate(deps: PlanePublishDeps, accountId: string, facts: Facts, line: PlanePublishLine, roundTip: string | null = null): Promise<UpdateEnd> {
  const failed = (label: string): UpdateEnd => ({ kind: "refused", code: REPUBLISH_FAILED, label, ...(label === "private_read_failed" ? { failureClass: line.failure_class ?? "other" } : {}), ...(label === "scan_refused" ? { refusals: line.refusals } : {}) });
  switch (line.phase) {
    case "no_change":
      return { kind: "refused", code: REPUBLISH_NO_CHANGE, label: "no_change" };
    case "refused":
      return line.code === "public_branch_moved" ? { kind: "refused", code: REPUBLISH_BRANCH_MOVED, label: "public_branch_moved" } : line.code === "public_tip_moved" ? { kind: "refused", code: REPUBLISH_TIP_MOVED, label: "public_tip_moved" } : failed(line.code !== undefined && (PLANE_REFUSAL_CODES as readonly string[]).includes(line.code) ? line.code : PUBLISH_CODES.reportMismatch);
    case "updated": {
      if (line.head_sha === undefined || line.tip_sha === undefined || (line.branch !== undefined && line.branch !== facts.branch)) return failed(PUBLISH_CODES.reportMismatch);
      try {
        // D#519 MQ4-e1-b (C11-e1-4c): a conflict round's republish must sit on the public main tip the PLATFORM read (before the sandbox ran, or now), not on the tip the hook reports;
        // anything else, or a head `verifyPushed` rejects, is a rewritten history. A review round is judged as before.
        const conflict = facts.fixBase?.conflict === true;
        const tipNow = conflict ? ((await deps.hosted.branchHead?.({ accountId, codeRepo: facts.codeRepo, branch: "main" })) ?? null) : null;
        if (conflict && line.tip_sha !== roundTip && line.tip_sha !== tipNow) return failed(HISTORY_REWRITTEN);
        return (await deps.hosted.verifyPushed({ accountId, codeRepo: facts.codeRepo, branch: facts.branch, headSha: line.head_sha, tipSha: line.tip_sha }))
          ? { kind: "updated", headSha: line.head_sha, tipSha: line.tip_sha }
          : failed(conflict ? HISTORY_REWRITTEN : PUBLISH_CODES.reportMismatch);
      } catch {
        // fx-swallow-ok: GitHub could not be asked; nothing is stored from the line and the item goes to a person
        return failed("public_unavailable");
      }
    }
    default:
      return failed(PUBLISH_CODES.reportMismatch);
  }
}

/** The live state of the recorded public pull request; `unknown` for a missing port or number, a 404, or a read that could not be made (a rate limit or 5xx is never "closed"). */
async function livePullRequestState(deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<"open" | "closed" | "merged" | "unknown"> {
  if (!deps.hosted.pullRequestState || facts.prNumber === null) return "unknown";
  try {
    return await deps.hosted.pullRequestState({ accountId, codeRepo: facts.codeRepo, number: facts.prNumber });
  } catch {
    // fx-swallow-ok: GitHub could not be asked; the republish stops with the failed sentence and pushes nothing
    return "unknown";
  }
}

/**
 * FIXROUND-REPUBLISH (R2-c2): after a SANDBOX fix round whose item has an open public pull request, replaces the head of the platform's public branch with ONE new commit on the current public main, in a
 * publish sandbox like a first push. The checks that need no sandbox come first and spend nothing: the record must still be an open, platform-owned pull request, the pairing must still name its
 * repository, and the round must carry the base the cloud signed in its create transaction. Whatever goes wrong ends with the item in Needs a person and the push row untouched (it still shows the
 * earlier change), never `refused`: nothing here offers "Try the push again", which would be a first push.
 */
async function republish(deps: PlanePublishDeps, accountId: string, facts: Facts, press: Press | null, recovering = false, wake?: { head: string; /** Not one of the retries of a refused update. */ uncounted?: true }): Promise<PublishResult> {
  const now = deps.now ?? Date.now;
  const fixBase = facts.fixBase!;
  const who = { accountId, workItemId: facts.workItemId };
  const stopWith = async (code: string, held?: string): Promise<PublishResult> => {
    const recorded = await withTenant(deps.pool, accountId, (c) => recordRepublishRefusal(c, who, { code, prNumber: null, moveToNeedsPerson: true, attempt: facts.runId, ...(held === undefined ? {} : { headSha: held }) }));
    // D#598 P1g-3a-3: a round a person's Replace started is recorded under its Replace code, and the question is raised again.
    if (REPLACE_ROUND_CODES.includes(recorded)) await raiseAfterLeaseFailure(deps.pool, deps.hosted.branchHead, who);
    return { kind: "refused", code: recorded, attemptNo: null };
  };
  // An open, platform-owned pull request; anything else is not ours to update. A replay of this run is not a second update.
  if (!["pr_opened", "pr_closed", "pr_merged"].includes(facts.state) || facts.managedByPerson || facts.stamp === null) return { kind: "skipped", why: "not_paired" };
  // A replay is not a second update. The one exception is a recovery that was interrupted: the last update ended `base_diverged` and nothing has been recorded for it yet.
  if (facts.updateAttempts > 0 && !recovering) return (await recoveryUnfinished(deps, accountId, facts)) ? recoverUpdate(deps, accountId, facts, null) : { kind: "skipped", why: "busy" };
  // D#598 P1g-1: a public pull request that ended (the push row says so, or the item recorded it) is said in words and pauses the item, never skipped quietly. A cancelled item stays a skip.
  if (facts.state === "pr_merged" || facts.itemStage === "merged") return stopWith(REPUBLISH_PR_MERGED);
  if (facts.state === "pr_closed" || facts.itemStage === "closed_unmerged") return stopWith(REPUBLISH_PR_CLOSED);
  if ((TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(facts.itemStage)) return { kind: "skipped", why: "not_paired" };
  if (facts.pairing === null) return stopWith(REPUBLISH_PAIRING_OFF);
  if (facts.pairing.codeRepo.toLowerCase() !== facts.codeRepo.toLowerCase()) return stopWith(REPUBLISH_FAILED);
  const identity = deps.identity();
  if (identity === null) return stopWith(REPUBLISH_FAILED);
  // The round was started through the resolver already; reading it again (`observe`) keeps a parent deleted since from stranding a change that is built and ready to publish.
  const resolved = await resolveIdentity(deps.pool, accountId, facts.workItemId, "observe");
  if (!resolved.ok) return stopWith(REPUBLISH_FAILED);
  const build = resolved.identity;
  if (childTextRefused(facts.title, facts.runId, facts.pairing.prFooter, build)) return stopWith(REPUBLISH_FAILED);
  const pairing = facts.pairing;
  const stamp = facts.stamp;
  const givenDigest = digestOf(pairing);
  let policy: NetworkPolicyRule[];
  let head: string | null;
  let defaultTip: string | null;
  let roundTip: string | null = null;
  // Where nobody pressed, something that could not be read is passing trouble: nothing is recorded, no attempt is counted, and the next wake looks again.
  const unreadable = async (): Promise<PublishResult> => (wake !== undefined ? { kind: "skipped", why: "busy" } : stopWith(REPUBLISH_FAILED));
  try {
    policy = await deps.networkPolicy();
    head = await deps.privateHead({ repo: facts.repo, branch: fixBase.branch });
    // The trusted private default tip, read by the platform as for a first push: the pairing's rules are read there, and the rule-file guard runs from merge-base(base, tip) to the head.
    defaultTip = await deps.privateDefaultHead({ repo: facts.repo });
    if (fixBase.conflict) roundTip = (await deps.hosted.branchHead?.({ accountId, codeRepo: facts.codeRepo, branch: "main" })) ?? null;
  } catch {
    // fx-swallow-ok: the proxy host or GitHub could not be used; nothing was started, the item shows the fixed failure sentence (a wake records nothing)
    return unreadable();
  }
  if (head === null || defaultTip === null || !/^[0-9a-f]{40}$/.test(defaultTip) || (fixBase.conflict && roundTip === null)) return unreadable();
  if (await heldForNote(deps, accountId, facts, fixBase.branch, head, press)) return { kind: "skipped", why: "not_retryable" };
  // The wake proved one commit: a branch that moved since is looked at again at the next push of the default branch, and nothing is spent.
  if (wake !== undefined && head !== wake.head) return { kind: "skipped", why: "busy" };

  // D#6 REPUBLISH-CLOSED-PR: our record can say "open" while GitHub already shows the pull request closed or merged (the webhook has not landed). The live state is read for every attempt, before
  // the sandbox exists, and stamped nowhere: a pull request reopened on GitHub republishes on the next try. Only an open pull request goes on; anything unreadable stops with the failed code.
  const live = await livePullRequestState(deps, accountId, facts);
  if (live === "closed") return stopWith(REPUBLISH_PR_CLOSED);
  if (live === "merged") return stopWith(REPUBLISH_PR_MERGED);
  if (live !== "open") return unreadable();
  if (press !== null) {
    // A press is for the commit the card named, as the press carries it: never for what the record names by now.
    if (press.commit === null || !(await onlyPlatformMerges(deps, accountId, facts, fixBase.branch, press.commit, head))) return stopWith(REPUBLISH_BRANCH_CHANGED, head);
  } else {
    // What an earlier attempt of this run was allowed to send stays allowed with the platform's merges on top: a recovery after a press goes on, a commit added since does not.
    const sent = facts.updateAttempts > 0 ? (await lastUpdate(deps, accountId, facts)).head : null;
    const why = sent !== null && (await onlyPlatformMerges(deps, accountId, facts, fixBase.branch, sent, head)) ? null : await unproven(deps, accountId, facts, fixBase.branch, head);
    if (why !== null) return stopWith(why === "branch_changed" ? REPUBLISH_BRANCH_CHANGED : REPUBLISH_NO_RECORD, head);
  }

  const attemptId = randomUUID();
  const name = sandboxNameFor({ role: PLANE_PUBLISH_ROLE, runId: attemptId, attemptId });
  let attemptNo = 0;
  let publishRunId: string;
  try {
    publishRunId = (
      await insertAgentRun(deps.pool, {
        id: randomUUID(), accountId, workItemId: facts.workItemId, parentRunId: facts.runId, role: PLANE_PUBLISH_ROLE, runtime: "production", dispatchRepoId: facts.repo.id,
        beforeCreate: async (client) => {
          if (await noteStops(client, accountId, facts.workItemId, press)) throw new PushRowChanged();
        },
        inCreateTransaction: async (client, runId) => {
          const { rows: locked } = await client.query<{ state: string; managed: boolean; head_sha: string | null; replace_authorized_head: string | null }>(
            "SELECT state, managed_by_person_at IS NOT NULL AS managed, head_sha, replace_authorized_head FROM plane_pushes WHERE account_id = $1 AND id = $2 FOR UPDATE",
            [accountId, facts.pushId],
          );
          // The facts were read before this lock: act only on what is true now (still open, still ours, still at the head read above).
          const row = locked[0];
          if (!row || row.managed || row.state !== "pr_opened" || (row.replace_authorized_head ?? row.head_sha) !== stamp) throw new PushRowChanged();
          // The item may have been closed or merged since the facts were read.
          const { rows: item } = await client.query<{ stage: string }>("SELECT stage FROM work_items WHERE account_id = $1 AND id = $2", [accountId, facts.workItemId]);
          if (!item[0] || (TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(item[0].stage)) throw new PushRowChanged();
          // Another attempt of this run was made since the facts were read (two recoveries at once): only one goes on.
          const { rows: own } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM plane_push_attempts a JOIN agent_runs pr ON pr.account_id = a.account_id AND pr.id = a.run_id WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'fix_round' AND pr.parent_run_id = $3", [accountId, facts.pushId, facts.runId]);
          if (own[0]!.n !== facts.updateAttempts) throw new PushRowChanged();
          // Numbered on its own kind: an update is not one of the three pushes of a first publish.
          const { rows: next } = await client.query<{ n: number }>("SELECT COALESCE(max(attempt_no), 0)::int + 1 AS n FROM plane_push_attempts WHERE account_id = $1 AND plane_push_id = $2 AND kind = 'fix_round'", [accountId, facts.pushId]);
          attemptNo = next[0]!.n;
          await client.query(`INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no) VALUES ($1, $2, $3, $4, 'sandbox', 'fix_round', $5)`, [attemptId, accountId, facts.pushId, runId, attemptNo]);
          await client.query("SELECT agent_run_sandbox_mark($1::uuid, $2::uuid, true, NULL, false, NULL, NULL, $3::text)", [accountId, runId, name]);
          // Counted with the attempt it starts, so only an update that was really tried uses one of the automatic ones.
          if (wake !== undefined && wake.uncounted !== true) await insertRunEvent(client, accountId, facts.runId, UPDATE_WAKE_EVENT, { head: wake.head });
        },
      })
    ).id;
  } catch (err) {
    if (err instanceof PushRowChanged) return (await heldForNote(deps, accountId, facts, fixBase.branch, head, press)) ?{ kind: "skipped", why: "not_retryable" } : { kind: "skipped", why: "not_paired" };
    if (isLockTimeout(err)) return { kind: "skipped", why: "busy" };
    const pg = err as { code?: string; constraint?: string } | undefined;
    if (pg?.code === "23505" && pg.constraint === LIVE_CHILD_INDEX) return { kind: "skipped", why: "busy" };
    throw err;
  }

  const text = buildPlanePushText({ itemTitle: textTitle(facts.title, build), runId: facts.runId, prFooter: pairing.prFooter, issueNumber: build.issueNumber, child: build.isChild });
  await noteFooterSkipped(deps.pool, accountId, facts.runId, pairing.prFooter, build);
  const input: PlanePublishInput = {
    own: { owner: facts.repo.owner, name: facts.repo.name }, codeRepo: facts.codeRepo, privateBase: fixBase.sha, privateHead: head, privateDefaultTip: defaultTip, branch: facts.branch, updateOf: stamp, title: text.title, body: text.body,
    identity, commitTime: Math.floor(now() / 1000),
    pairing: { overlayGlobs: pairing.overlayGlobs, identifierRulesPath: pairing.identifierRulesPath, planDataRulesPath: pairing.planDataRulesPath },
  };
  const sourceHead: string = head;
  let recorded: string | null = null;
  // A refusal for a moved base is recorded only after recovery gave up.
  // The wake is itself a recovery: a refusal of it is recorded and waits for the next one.
  const recoverable = wake === undefined && (await mayRecoverRound(deps, accountId, facts));
  const toRecover = (end: UpdateEnd): boolean => recoverable && end.kind === "refused" && end.label === "base_diverged";
  const finish = (end: UpdateEnd, extra: { failed: boolean; usd: number; envelope: Record<string, unknown> | null }) =>
    finishAttempt(deps.pool, accountId, {
      pushId: facts.pushId, attemptId, runId: publishRunId, outcome: null, label: end.kind === "updated" ? "updated" : end.label, ...extra,
      after: async (client) => {
        if (end.kind === "updated") {
          // An open, platform-owned row moves. A row a person chose to keep during the run moves too (the push happened, the lease being on their head): the record must hold the head that is on
          // the branch, and a fixed-code event on the executor run says the Keep lost.
          const moved = await recordUpdatedHead(client, { accountId, id: facts.pushId, headSha: end.headSha, tipSha: end.tipSha, sourceHead });
          if (moved?.keptReplacedAt) await insertRunEvent(client, accountId, facts.runId, UPDATED_AFTER_KEEP_EVENT, updatedAfterKeepPayload(moved));
          // A later send of a refused update: the item leaves the stop that refusal put it in.
          if (wake !== undefined || press !== null) await resumeAfterRefusedUpdate(client, accountId, facts.workItemId, attemptId);
        } else if (!toRecover(end)) {
          await recordUpdateKeyRefusals(client, accountId, facts.pushId, end.refusals);
          recorded =await recordRepublishRefusal(client, who, { code: end.code, prNumber: null, moveToNeedsPerson: true, attempt: facts.runId });
        }
      },
    });
  /** The one ending of an attempt, after `finish`: a lease that failed because a person pushed to the branch (D#598 P1g-2), and a Replace round that ended without a landed update (recorded under its Replace code), are asked about again. */
  const conclude = async (end: UpdateEnd): Promise<PublishResult> => {
    if (end.kind === "refused" && (end.code === REPUBLISH_BRANCH_MOVED || (recorded !== null && REPLACE_ROUND_CODES.includes(recorded)))) await raiseAfterLeaseFailure(deps.pool, deps.hosted.branchHead, who);
    return end.kind === "updated" ? { kind: "updated", attemptNo } : { kind: "refused", code: recorded ?? end.code, attemptNo };
  };
  const began = await writeRunStatus(deps.pool, { accountId, runId: publishRunId, from: "pending", to: "running" });
  if (!began.updated) {
    const refused: UpdateEnd = { kind: "refused", code: REPUBLISH_FAILED, label: PUBLISH_CODES.hookCrashed };
    await finish(refused, { failed: true, usd: 0, envelope: null });
    return conclude(refused);
  }
  const started = now();
  let end: UpdateEnd;
  let crashed = false;
  try {
    const run = await runPublishSandbox(deps.port, { sandboxName: name, hook: deps.hook(), input, networkPolicy: policy });
    if (run.kind === "crashed") {
      crashed = true;
      end = { kind: "refused", code: REPUBLISH_FAILED, label: PUBLISH_CODES.hookCrashed };
    } else {
      // The pairing is hook INPUT: re-read now, and trust nothing from the hook if it moved.
      const after = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
      end = after?.pairing && digestOf(after.pairing) === givenDigest ? await verifyUpdate(deps, accountId, facts, run.terminal, roundTip) : { kind: "refused", code: REPUBLISH_FAILED, label: "pairing_changed" };
    }
  } catch {
    // fx-swallow-ok: the sandbox, the write or GitHub failed in a way the hook's output cannot explain; the item shows the fixed failure sentence
    crashed = true;
    end = { kind: "refused", code: REPUBLISH_FAILED, label: PUBLISH_CODES.hookCrashed };
  }
  const seconds = Math.max(0, Math.round((now() - started) / 1000));
  if (end.kind === "refused") logPublishRefused(facts.workItemId, end.label, end.failureClass);
  const cost = sandboxRunCost([{ ownDurationMs: seconds * 1000 }], { vcpus: PLANE_PUBLISH_VCPUS });
  await finish(end, { failed: crashed, usd: cost.usd, envelope: { publish: { attempt_no: attemptNo, kind: "fix_round", outcome: end.kind === "updated" ? "updated" : end.label, seconds, vcpus: PLANE_PUBLISH_VCPUS, usd: cost.usd, basis: cost.basis, private_head: head, private_base: fixBase.sha } } });
  if (!toRecover(end)) return conclude(end);
  const next = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
  return next === null || next.fixBase === null ? conclude(end) : recoverUpdate(deps, accountId, next, press);
}

/** The private base the newest update attempt of this run was built from, and how it ended. */
async function lastUpdate(deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<{ outcome: string | null; base: string | null; head: string | null }> {
  const { rows } = await withTenant(deps.pool, accountId, (c) =>
    c.query<{ outcome: string | null; base: string | null; head: string | null }>(
      `SELECT a.outcome, pr.envelope->'publish'->>'private_base' AS base, pr.envelope->'publish'->>'private_head' AS head FROM plane_push_attempts a JOIN agent_runs pr ON pr.account_id = a.account_id AND pr.id = a.run_id
        WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'fix_round' AND pr.parent_run_id = $3 ORDER BY a.attempt_no DESC LIMIT 1`,
      [accountId, facts.pushId, facts.runId],
    ),
  );
  return rows[0] ?? { outcome: null, base: null, head: null };
}

/** Not a person's Replace round (its lease is single-use) or a merge-conflict round (judged on its own history rules). */
const mayRecoverRound = async (deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<boolean> =>
  facts.fixBase?.conflict !== true && !(await hasRunEvent(deps.pool, accountId, facts.runId, RUNNER_REPLACE_ROUND_KIND));

/** True when the last update was refused for a moved base and the item carries no record of that refusal: the recovery did not finish. */
async function recoveryUnfinished(deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<boolean> {
  if (!(await mayRecoverRound(deps, accountId, facts)) || (await lastUpdate(deps, accountId, facts)).outcome !== "base_diverged") return false;
  const { rows } = await withTenant(deps.pool, accountId, (c) =>
    // Recorded after the last attempt: one an earlier press recorded before any attempt says nothing about this recovery.
    c.query(
      `SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'escalated' AND code = $3
          AND created_at > (SELECT max(a.created_at) FROM plane_push_attempts a WHERE a.account_id = $1 AND a.plane_push_id = $4 AND a.kind = 'fix_round')`,
      [accountId, facts.workItemId, REPUBLISH_FAILED, facts.pushId],
    ),
  );
  return rows.length === 0;
}

/**
 * The update of the open public pull request was refused because the public main moved. The private branch is brought up to date and, if that changed the base it is
 * built from, the update is attempted again (every check and scan runs again). Otherwise the refusal is recorded as before: the item goes to a person, and where the
 * merge conflicts one fix round is owed.
 */
async function recoverUpdate(deps: PlanePublishDeps, accountId: string, facts: Facts, press: Press | null): Promise<PublishResult> {
  const who = { accountId, workItemId: facts.workItemId };
  const fixBase = facts.fixBase!;
  const giveUp = async (): Promise<PublishResult> => {
    const code = await withTenant(deps.pool, accountId, (c) => recordRepublishRefusal(c, who, { code: REPUBLISH_FAILED, prNumber: null, moveToNeedsPerson: true, attempt: facts.runId }));
    return { kind: "refused", code, attemptNo: facts.updateAttempts };
  };
  if (facts.updateAttempts > MAX_UPDATE_RECOVERIES) return giveUp();
  const last = await lastUpdate(deps, accountId, facts);
  const up = await bringUpToDate(deps.pool, deps.fixHeads, who, facts.repo, fixBase.branch, `publish:${facts.runId}:${facts.updateAttempts}`);
  if (up.kind === "conflict" && !up.stacked) {
    await oweBaseFix(deps.pool, accountId, facts.runId);
    return giveUp();
  }
  // Nothing new to build from (the private repository does not have the public change yet, or a parent has not taken it in): another attempt would be refused the same way.
  if (up.kind !== "ok" || up.baseSha === last.base) return giveUp();
  await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, FIX_BASE_EVENT, { base_sha: up.baseSha, branch: fixBase.branch }));
  console.info(JSON.stringify({ event: "plane.base_recovery", work_item_id: facts.workItemId, attempt: facts.updateAttempts }));
  const next = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
  return next === null || next.fixBase === null ? giveUp() : republish(deps, accountId, next, press, true);
}

/**
 * Brings the branch of a first publish up to date. `newer`: there is something to send that was not refused. `same`: the branch was read and holds nothing
 * newer, so another attempt would be refused the same way. `conflict`: the branch and its base conflict. `unknown`: bringing up to date does not apply here (the stack parent
 * is closed, no private pull request) or GitHub could not be asked. `parent_merged`: the stack parent merged since.
 */
async function freshenForPush(deps: PlanePublishDeps, accountId: string, facts: Facts, wake?: { head?: string }): Promise<"newer" | "same" | "unknown" | "parent_merged" | "conflict"> {
  const resolved = await resolveIdentity(deps.pool, accountId, facts.workItemId, "observe");
  if (!resolved.ok) return "unknown";
  const up = await bringUpToDate(deps.pool, deps.fixHeads, { accountId, workItemId: facts.workItemId }, facts.repo, resolved.identity.branch, `publish:${facts.runId}:p${facts.pushAttempts}`);
  if (up.kind === "conflict") {
    // The wake owes no round: nobody asked for one.
    if (!wake && !up.stacked) await oweBaseFix(deps.pool, accountId, facts.runId);
    return "conflict";
  }
  // A parent that has merged changes what the change is compared with, so the recorded head is worth sending again as it is.
  if (up.kind === "parent_merged") return "parent_merged";
  if (up.kind !== "ok") return "unknown";
  if (wake) wake.head = up.head;
  const { rows } = await withTenant(deps.pool, accountId, (c) =>
    c.query<{ head: string | null }>(
      `SELECT r.envelope->'publish'->>'private_head' AS head FROM plane_push_attempts a JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
        WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'push' ORDER BY a.attempt_no DESC LIMIT 1`,
      [accountId, facts.pushId],
    ),
  );
  return rows[0]?.head === up.head ? "same" : "newer";
}

/** The parent's last published private head, as our own push record has it: never read from the piece's branch or from anything an agent wrote. Absent, the hook refuses a piece that holds a merge commit. */
async function parentPublishedHead(deps: PlanePublishDeps, accountId: string, parentId: string, workItemId: string): Promise<{ parentFinalHead?: string }> {
  // A restacked piece is compared against the parent commit its restack round was told, so the hook recomputes the same commit.
  const restacked = await withTenant(deps.pool, accountId, (c) => restackedParentHead(c, { accountId, workItemId }));
  if (restacked !== null && SHA.test(restacked)) return { parentFinalHead: restacked };
  const push = await withTenant(deps.pool, accountId, (c) => readPlanePush(c, accountId, parentId));
  return push?.sourceHead != null && SHA.test(push.sourceHead) ? { parentFinalHead: push.sourceHead } : {};
}

/** Whether `head` is `from`, or `from` with nothing but the platform's recorded merges on top. A read that fails answers no. */
async function onlyPlatformMerges(deps: PlanePublishDeps, accountId: string, facts: Facts, branch: string, from: string, head: string): Promise<boolean> {
  if (head === from) return true;
  try {
    return (await deps.onlyBaseMerges?.({ repo: facts.repo, branch, from, head, made: await recordedMerges(deps.pool, accountId, facts.workItemId), ...(await publishedParent(deps, accountId, facts.workItemId)) })) === true;
  } catch {
    // fx-swallow-ok: GitHub could not be asked, so nothing is shown to be only merges
    return false;
  }
}

/** Why `head` must not be sent without a person, or null. In `observe` it is only logged. */
async function unproven(deps: PlanePublishDeps, accountId: string, facts: Facts, branch: string, head: string): Promise<Unproven | null> {
  const why = await proveHead(deps.pool, {
    accountId, workItemId: facts.workItemId, runId: facts.runId, repoId: facts.repo.id, branch, head, published: facts.sourceHead, ...(deps.sleep ? { sleep: deps.sleep } : {}),
    onlyMerges: (from, to) => onlyPlatformMerges(deps, accountId, facts, branch, from, to),
  });
  if (why === null) return null;
  const mode = deps.proofMode === "observe" ? "observe" : "enforce";
  console.info(JSON.stringify({ event: "plane.publish_unproven", work_item_id: facts.workItemId, reason: why, mode }));
  return mode === "observe" ? null : why;
}

/** A stacked item's parent as the platform published it: its branch, and the head our push record has. */
async function publishedParent(deps: PlanePublishDeps, accountId: string, workItemId: string): Promise<{ parent?: { branch: string; head: string } }> {
  const row = await withTenant(deps.pool, accountId, (c) => readStackParentForRead(c, accountId, workItemId));
  if (row === null) return {};
  const branch = await resolveIdentity(deps.pool, accountId, row.parentId, "observe");
  const { parentFinalHead } = await parentPublishedHead(deps, accountId, row.parentId, workItemId);
  return branch.ok && parentFinalHead !== undefined ? { parent: { branch: branch.identity.branch, head: parentFinalHead } } : {};
}

/**
 * The private head a push nobody pressed may send after a refusal: the refused commit itself, or only the platform's own merges of the default branch on top of it.
 * Null: nothing is sent and nothing is spent. A branch holding anything else is said on the card, and a person's "Try the push again" still sends it.
 */
async function unpressedHead(deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<string | null> {
  const resolved = await resolveIdentity(deps.pool, accountId, facts.workItemId, "observe");
  const { rows } = await withTenant(deps.pool, accountId, (c) =>
    c.query<{ head: string | null }>(
      `SELECT r.envelope->'publish'->>'private_head' AS head FROM plane_push_attempts a JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
        WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'push' ORDER BY a.attempt_no DESC LIMIT 1`,
      [accountId, facts.pushId],
    ),
  );
  const refused = rows[0]?.head ?? null;
  if (!resolved.ok || refused === null) return null;
  const branch = resolved.identity.branch;
  try {
    const head = await deps.privateHead({ repo: facts.repo, branch });
    if (head === null) return null;
    if (head === refused || (await deps.onlyBaseMerges?.({ repo: facts.repo, branch, from: refused, head, made: await recordedMerges(deps.pool, accountId, facts.workItemId), ...(await publishedParent(deps, accountId, facts.workItemId)) }))) return head;
  } catch {
    // fx-swallow-ok: GitHub could not be asked; nothing is sent and the refusal stays
    return null;
  }
  await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, WAKE_NOTE_EVENT, { why: "branch_changed" satisfies WakeNote }));
  return null;
}

/** After a first publish refused `base_diverged`: one automatic push of the updated branch. The last of the three push attempts is left for a person's "Try the push again". */
async function recoverPush(deps: PlanePublishDeps, accountId: string, runId: string, result: PublishResult): Promise<PublishResult> {
  if (result.kind !== "refused" || result.code !== "base_diverged") return result;
  const facts = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId }));
  if (!facts || facts.state !== "refused" || facts.managedByPerson || facts.pushAttempts >= PUBLISH_ATTEMPT_LIMIT - 1) return result;
  if (!(await withTenant(deps.pool, accountId, (c) => mayActUnasked(c, accountId, facts.workItemId)))) return result;
  // While the merged parent is not on the default branch yet, nothing merges that branch in.
  if (await markRestackWaiting(deps.pool, deps.fixHeads, { accountId, workItemId: facts.workItemId }, facts.repo)) return result;
  if ((await freshenForPush(deps, accountId, facts)) !== "newer") return result;
  // Read after the merge, and pinned: what is proven is what is sent.
  const head = await unpressedHead(deps, accountId, facts);
  if (head === null) return result;
  console.info(JSON.stringify({ event: "plane.base_recovery", work_item_id: facts.workItemId, attempt: facts.pushAttempts }));
  const next = await attempt(deps, accountId, { runId }, "recover", null, head);
  return next.kind === "skipped" ? result : next;
}

/**
 * A piece stacked on this item whose first publish was refused because the public main moved can only take main in through its parent's branch. So when the parent's
 * public change lands, such a piece is tried again (its branch takes the parent's tip first). A piece that is finished, closed, stopped or has a run going is left
 * alone, and nothing newer to send spends nothing.
 */
async function retryStackedPieces(deps: PlanePublishDeps, accountId: string, workItemId: string): Promise<void> {
  try {
    const { rows } = await withTenant(deps.pool, accountId, (c) =>
      c.query<{ id: string }>(
        `SELECT w.id FROM work_items w JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id
          WHERE w.account_id = $1 AND w.stack_parent_id = $2 AND p.state = 'refused' AND p.code = 'base_diverged' ORDER BY w.created_at, w.id LIMIT 10`,
        [accountId, workItemId],
      ),
    );
    for (const child of rows) {
      // Each piece on its own: a refusal for one (the database refuses a run for an item halted a moment ago) must not leave the others untried.
      try {
        if (!(await withTenant(deps.pool, accountId, (c) => mayActUnasked(c, accountId, child.id, null)))) continue;
        await retry(deps, accountId, child.id, "auto");
      } catch {
        // fx-swallow-ok: the piece keeps its refusal and its "Try the push again"
        console.warn(JSON.stringify({ event: "plane.stacked_recovery_failed", work_item_id: child.id }));
      }
    }
  } catch {
    // fx-swallow-ok: the parent's own publish stands; the piece keeps its refusal and its "Try the push again"
    console.warn(JSON.stringify({ event: "plane.stacked_recovery_failed", work_item_id: workItemId }));
  }
}

/**
 * "Try the push again". After a newer-main refusal the branch is brought up to date first, and a conflict pushes nothing. After `base_diverged` a person's press
 * also spends no attempt when the branch was read and has nothing newer (after `public_tip_moved` the same commit can pass, so it is sent); where bringing up
 * to date could not be done it is tried as it is. The automatic path (`auto`) pushes only something newer.
 */
async function retry(deps: PlanePublishDeps, accountId: string, workItemId: string, mode: "retry" | "auto", commit: string | null = null, at: string | null = null): Promise<PublishResult> {
  const facts = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { workItemId }));
  // A person's press on a fix round's held-back update: the same update, for the commit that was held. A press cut off between its two attempts is finished.
  if (mode === "retry" && facts !== null && facts.sandboxSide && facts.fixBase !== null) {
    const push = await withTenant(deps.pool, accountId, (c) => readRetryFacts(c, facts.workItemId));
    if (push !== null && mayPushHeldUpdate(push)) return askGateAbout(deps, accountId, facts.workItemId, await republish(deps, accountId, facts, { commit, at }, true));
    if (facts.state === "pr_opened" && facts.status === "succeeded" && facts.updateAttempts > 0 && (await recoveryUnfinished(deps, accountId, facts))) return askGateAbout(deps, accountId, facts.workItemId, await recoverUpdate(deps, accountId, facts, { commit, at }));

    // An update a moved main refused: the branch is brought up to date and the same change is sent again, for the commit the card showed.
    if (push !== null && facts.status === "succeeded" && mayPushRefusedUpdate(push)) return pressRefusedUpdate(deps, accountId, facts, { commit, at });
  }
  // A send that was held for a person's note and never made: the update of the open pull request (brought up to date as after a refusal), or else the first publish.
  if (mode === "retry" && facts !== null && facts.sandboxSide && facts.status === "succeeded") {
    const push = await withTenant(deps.pool, accountId, (c) => readRetryFacts(c, facts.workItemId));
    if (push !== null && mayPushUnsent(push) && !mayRetryPublish(push)) {
      // A record the scan refused has had its first attempt: it goes the way a changed branch goes after that refusal.
      if (facts.state === "refused") return askGateAbout(deps, accountId, facts.workItemId, await publishAfterScanRefusal(deps, accountId, facts, { commit, at }));
      if (facts.state !== "pr_opened") return askGateAbout(deps, accountId, facts.workItemId, await attempt(deps, accountId, { runId: facts.runId }, "first", { commit, at }));
      if (facts.fixBase !== null) return pressRefusedUpdate(deps, accountId, facts, { commit, at });
    }
  }
  // A piece waiting for its merged parent has nothing a push could change: none is made, so none of the three attempts is used.
  if (facts !== null && RESTACK_CURES.includes(facts.code ?? "") && mayRetryPublish(facts) && (await markRestackWaiting(deps.pool, deps.fixHeads, { accountId, workItemId: facts.workItemId }, facts.repo))) return { kind: "refused", code: RESTACK_WAITING, attemptNo: null };
  if (facts !== null && WAKE_RETRY_CODES.includes(facts.code ?? "") && deps.fixHeads && mayRetryPublish(facts)) {
    const fresh = await freshenForPush(deps, accountId, facts);
    if (fresh === "conflict" && facts.code !== "base_diverged") {
      // Whatever it was refused for, it is now a conflict with main: the card and the merge round's publish both go by that code.
      await withTenant(deps.pool, accountId, (c) => recordVerifiedOutcome(c, { accountId, id: facts.pushId, outcome: { state: "refused", code: "base_diverged" } }));
      return { kind: "refused", code: "base_diverged", attemptNo: null };
    }
    if (fresh === "conflict" || (fresh === "same" && facts.code === "base_diverged") || (mode === "auto" && fresh === "unknown")) return { kind: "refused", code: facts.code!, attemptNo: null };
  }
  // A stacked piece tried again because its parent landed: nobody pressed, so only a proven branch is sent. A person's press is not held to this.
  if (mode === "auto" && facts !== null && facts.sandboxSide && mayRetryPublish(facts)) {
    const head = await unpressedHead(deps, accountId, facts);
    return head === null ? { kind: "skipped", why: "not_retryable" } : attempt(deps, accountId, { workItemId }, mode, null, head);
  }
  return attempt(deps, accountId, { workItemId }, mode, mode === "retry" ? { commit, at } : null);
}

/** The merge commits our own base sync made on the item's branch, as `syncRunBranch` wrote them from GitHub's answer to its merge call (`base_synced:<first>..<merge>`). */
async function recordedMerges(pool: Pool, accountId: string, workItemId: string): Promise<string[]> {
  const { rows } = await withTenant(pool, accountId, (c) =>
    c.query<{ head_sha: string }>("SELECT head_sha FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'pr_head_pushed' AND code = $3 AND head_sha IS NOT NULL", [accountId, workItemId, BASE_SYNCED]),
  );
  return rows.map((r) => r.head_sha);
}

/**
 * After a refused update has reached the public pull request, or a first publish has opened it: one ask of the merge gate, about that head. A first publish can come
 * after the item's review has ended (the private main was behind for longer), and then nothing else asks. A failure is logged; a later check result or the card's
 * buttons remain.
 */
async function askGateAbout(deps: PlanePublishDeps, accountId: string, workItemId: string, result: PublishResult): Promise<PublishResult> {
  const opened = result.kind === "published" && result.state === "pr_opened";
  if ((result.kind !== "updated" && !opened) || !deps.askGate) return result;
  try {
    const { rows } = await withTenant(deps.pool, accountId, (c) =>
      c.query<{ head_sha: string }>("SELECT head_sha FROM plane_pushes WHERE account_id = $1 AND work_item_id = $2 AND state = 'pr_opened' AND head_sha IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1", [accountId, workItemId]),
    );
    if (rows[0]) await deps.askGate({ accountId, workItemId, publicHead: rows[0].head_sha, ...(opened ? { opened } : {}) });
  } catch {
    // fx-swallow-ok: the push is made and recorded; only the ask failed, and it is logged
    console.warn(JSON.stringify({ event: "plane.gate_ask_failed", work_item_id: workItemId }));
  }
  return result;
}

/** A person's press on a refused update: the branch takes the default branch in (a conflict owes the merge round), and the same change is sent again. */
async function pressRefusedUpdate(deps: PlanePublishDeps, accountId: string, facts: Facts, press: Press): Promise<PublishResult> {
  const fixBase = facts.fixBase!;
  const up = await bringUpToDate(deps.pool, deps.fixHeads, { accountId, workItemId: facts.workItemId }, facts.repo, fixBase.branch, `publish:${facts.runId}:u${facts.updateAttempts}`);
  // A press that pushes nothing says so on the card, as a note on the build's run.
  const found = (why: WakeNote): Promise<unknown> => withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, WAKE_NOTE_EVENT, { why }));
  if (up.kind === "conflict") {
    if (!up.stacked) await oweBaseFix(deps.pool, accountId, facts.runId);
    await found("conflict");
    return { kind: "refused", code: "base_diverged", attemptNo: null };
  }
  // With nothing new on the default branch a diverged update would be refused the same way: nothing is spent. After `public_tip_moved` the same commit can pass.
  const last = await withTenant(deps.pool, accountId, (c) => readUpdateWakeCheck(c, accountId, facts.workItemId, facts.pushId, deps.pipelineOn));
  if (last.refusedCode === "base_diverged" && up.kind === "ok" && up.baseSha === last.refusedBase) {
    await found("nothing_new");
    return { kind: "skipped", why: "not_retryable" };
  }
  if (up.kind === "ok") await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, FIX_BASE_EVENT, { base_sha: up.baseSha, branch: fixBase.branch }));
  const next = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
  if (next === null || next.fixBase === null) return { kind: "skipped", why: "not_retryable" };
  return askGateAbout(deps, accountId, facts.workItemId, await republish(deps, accountId, next, press, true));
}

/**
 * `wakeRetry` for a refused UPDATE of an open public pull request (refusedUpdate.ts), with the same proofs as for a first push: the rows say an attempt can still
 * come, no run of the item is going, only the platform's own merges lie on top of the refused commit, both main branches agree on every file the change touches,
 * and no other publish of the repository runs. A conflict with main owes the merge round.
 */
async function wakeUpdate(deps: PlanePublishDeps, accountId: string, workItemId: string, facts: Facts): Promise<PublishResult> {
  const no = (why: "not_retryable" | "busy"): PublishResult => ({ kind: "skipped", why });
  const { fixBase, pairing } = facts;
  if (!deps.mainHoldsChange || !deps.onlyBaseMerges || !deps.fixHeads || fixBase === null || pairing === null || facts.status !== "succeeded") return no("not_retryable");
  const check = () => withTenant(deps.pool, accountId, (c) => readUpdateWakeCheck(c, accountId, workItemId, facts.pushId, deps.pipelineOn));
  const state = await check();
  if (!state.ok) return no("not_retryable");
  const idle = () => withTenant(deps.pool, accountId, (c) => mayActUnasked(c, accountId, workItemId, null));
  // A run still going (the reviewers, often) is waited out: the sweep asks again.
  if (!(await idle())) return no("busy");
  const { rows: live } = await withTenant(deps.pool, accountId, (c) =>
    c.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = $2 AND dispatch_repo_id = $3 AND status IN ('pending', 'running') LIMIT 1", [accountId, PLANE_PUBLISH_ROLE, facts.repo.id]),
  );
  if (live.length > 0) return no("busy");
  const branch = fixBase.branch;
  const note = async (why: WakeNote): Promise<PublishResult> => {
    if (state.note !== why) await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, state.executorRunId, WAKE_NOTE_EVENT, { why }));
    return no("not_retryable");
  };
  const onlyOurs = async (head: string): Promise<boolean> =>
    head === state.refusedHead || (await deps.onlyBaseMerges!({ repo: facts.repo, branch, from: state.refusedHead, head, made: await recordedMerges(deps.pool, accountId, workItemId), ...(await publishedParent(deps, accountId, workItemId)) }));
  let sent: string;
  try {
    const head = await deps.privateHead({ repo: facts.repo, branch });
    if (head === null) return no("not_retryable");
    if (!(await onlyOurs(head))) return await note("branch_changed");
    if (!(await deps.mainHoldsChange({ repo: facts.repo, publicRepoId: state.publicRepoId, codeRepo: facts.codeRepo, overlayGlobs: pairing.overlayGlobs, base: state.refusedBase, head: state.refusedHead }))) return no("not_retryable");
    // Asked again just before the private branch gets its merge: the item may have been closed or stopped while GitHub was being read.
    if (!(await check()).ok || !(await idle())) return no("not_retryable");
    const up = await bringUpToDate(deps.pool, deps.fixHeads, { accountId, workItemId }, facts.repo, branch, `publish:${facts.runId}:w${facts.updateAttempts}`);
    if (up.kind === "conflict") {
      if (!up.stacked) await oweBaseFix(deps.pool, accountId, facts.runId);
      return await note("conflict");
    }
    // Only a branch that was brought up to date goes on; otherwise nothing is spent.
    if (up.kind !== "ok") return no("not_retryable");
    // Nothing new since a diverged refusal: it would be refused the same way, so none of the automatic attempts is used.
    if (state.refusedCode === "base_diverged" && up.baseSha === state.refusedBase) return no("not_retryable");
    const after = await deps.privateHead({ repo: facts.repo, branch });
    if (after === null) return no("not_retryable");
    if (!(await onlyOurs(after))) return await note("branch_changed");
    sent = after;
    await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, FIX_BASE_EVENT, { base_sha: up.baseSha, branch }));
  } catch {
    // fx-swallow-ok: GitHub could not be asked; nothing is spent and the next push of the default branch asks again
    return no("not_retryable");
  }
  const next = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
  if (next === null || next.fixBase === null) return no("not_retryable");
  console.info(JSON.stringify({ event: "plane.refused_update_wake", work_item_id: workItemId }));
  return askGateAbout(deps, accountId, workItemId, await republish(deps, accountId, next, null, true, { head: sent }));
}

/** `test` of each in turn, stopping at the first no. */
async function everyPart<T>(parts: readonly T[], test: (part: T) => Promise<boolean>): Promise<boolean> {
  for (const part of parts) if (!(await test(part))) return false;
  return true;
}

/** On the build's executor run: the private head a held part was brought to for its one look. A second pass goes on with it and does not merge again. */
const PART_LOOK_HEAD_EVENT = "plane.part_look";

/**
 * A planned part of a paired repository that waited for what it left to another part, once that has merged. The merge is in the public repository, so: once the
 * private default branch holds it, that branch is merged into the part's private branch, the open public pull request is updated from there as after a refused
 * update (`republish`, every guard and scan), and then one review looks at the private head the public one now shows. Each step is read from the records, so a
 * pass that was cut off is taken up where it stopped. Null: not such an item.
 */
async function lookUpdate(deps: PlanePublishDeps, accountId: string, workItemId: string, facts: Facts): Promise<PublishResult | null> {
  if (facts.itemStage !== "review_passed" || facts.pairing === null || !(await withTenant(deps.pool, accountId, (c) => readLookDue(c, accountId, workItemId)))) return null;
  const no = (why: "not_retryable" | "busy"): PublishResult => ({ kind: "skipped", why });
  const { askLook, mainCarries } = deps;
  const { sourceHead, prNumber } = facts;
  if (!askLook || !mainCarries || !deps.onlyBaseMerges || !deps.fixHeads || facts.managedByPerson || facts.status !== "succeeded" || sourceHead === null || prNumber === null) return no("not_retryable");
  const who = { accountId, workItemId };
  // A piece stacked on another pull request takes main in only through that one, so nothing here would show that it holds the parts.
  const { rows: stacked } = await withTenant(deps.pool, accountId, (c) => c.query("SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 AND stack_parent_id IS NOT NULL", [accountId, workItemId]));
  if (stacked.length > 0) return no("not_retryable");
  // Read before the parts and the base: a part that merges while this runs is not written down as held.
  const named = await withTenant(deps.pool, accountId, (c) => readNamedParts(c, accountId, workItemId));
  const parts = await withTenant(deps.pool, accountId, (c) => readMergedParts(c, accountId, workItemId));
  const ask = async (head: string): Promise<void> => askLook({ accountId, workItemId, privateHead: head, prNumber, codeRepo: facts.codeRepo, mergedPr: parts.at(-1)?.prNumber ?? prNumber });
  const { rows: claims } = await withTenant(deps.pool, accountId, (c) => c.query<{ head: string | null }>("SELECT payload->>'head' AS head FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 ORDER BY seq DESC LIMIT 1", [accountId, facts.runId, PART_LOOK_HEAD_EVENT]));
  // Published already for this look: only the review can still be missing. Not where a part has merged since, which that head is not recorded as holding: it is
  // then brought up to date and published again.
  if (claims[0]?.head === sourceHead && (await withTenant(deps.pool, accountId, (c) => readPublishedWithParts(c, accountId, workItemId, sourceHead)))) {
    await ask(sourceHead);
    return no("not_retryable");
  }
  if (!(await withTenant(deps.pool, accountId, (c) => mayActUnasked(c, accountId, workItemId)))) return no("not_retryable");
  if (!(await withTenant(deps.pool, accountId, (c) => mayActUnasked(c, accountId, workItemId, null)))) return no("busy");
  const { rows: live } = await withTenant(deps.pool, accountId, (c) =>
    c.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = $2 AND dispatch_repo_id = $3 AND status IN ('pending', 'running') LIMIT 1", [accountId, PLANE_PUBLISH_ROLE, facts.repo.id]),
  );
  if (live.length > 0) return no("busy");
  const refuse = async (code: string): Promise<PublishResult> => ({ kind: "refused", code: await withTenant(deps.pool, accountId, (c) => recordRepublishRefusal(c, who, { code, prNumber: null, moveToNeedsPerson: true, attempt: facts.runId })), attemptNo: null });
  // A named part with no record of what it published cannot be shown to have reached the private repository, so no head is written down as holding it.
  if (named !== null && named.keys.some((key) => !parts.some((p) => p.key === key))) return refuse(REPUBLISH_PARTS_NOT_SHOWN);
  const resolved = await resolveIdentity(deps.pool, accountId, workItemId, "observe");
  if (!resolved.ok) return no("not_retryable");
  const branch = resolved.identity.branch;
  // Whether private main holds what a part merged; at the commit `at` where one is given.
  const carries = async (part: (typeof parts)[number], at?: string): Promise<boolean> => {
    const { rows } = await withTenant(deps.pool, accountId, (c) => c.query<{ id: string }>("SELECT id FROM repos WHERE account_id = $1 AND id <> $2 AND lower(gh_owner || '/' || gh_name) = lower($3) ORDER BY id LIMIT 1", [accountId, facts.repo.id, part.codeRepo]));
    return rows[0] !== undefined && (await mainCarries({ repo: facts.repo, publicRepoId: rows[0].id, codeRepo: part.codeRepo, overlayGlobs: facts.pairing!.overlayGlobs, tip: part.tip, head: part.head, accountId, prNumber: part.prNumber, ...(at === undefined ? {} : { at }) }));
  };
  let base: string;
  let head: string;
  try {
    // Every merged part of the change, not only the named one: the review looks at them together.
    for (const part of parts.filter((p) => !p.arrived)) {
      if (!(await carries(part))) return no("not_retryable");
      await withTenant(deps.pool, accountId, (c) => c.query("UPDATE plane_pushes SET private_arrived_at = now() WHERE account_id = $1 AND id = $2 AND private_arrived_at IS NULL", [accountId, part.pushId]));
    }
    // The published head may hold the parts already, however far private main has moved since: it is then written down, and nothing is merged or sent, so a
    // review it has passed counts and is not paid for again.
    if (named !== null && (await everyPart(parts, (part) => carries(part, sourceHead)))) {
      await withTenant(deps.pool, accountId, async (c) => {
        await insertRunEvent(c, accountId, facts.runId, PART_LOOK_HEAD_EVENT, { head: sourceHead });
        await recordPartsContained(c, accountId, workItemId, sourceHead, prNumber, named.keys);
      });
      await ask(sourceHead);
      return no("not_retryable");
    }
    // The cap on a run's automatic updates lives with the callers of `republish`, so it is held here as well.
    // Updates made because a sibling merged first are not retries and are not held against it.
    if (facts.updateAttempts - (await withTenant(deps.pool, accountId, (c) => countOverlapUpdates(c, accountId, workItemId))) > MAX_UPDATE_RECOVERIES) return refuse(REPUBLISH_FAILED);
    const up = await bringUpToDate(deps.pool, deps.fixHeads, who, facts.repo, branch, `publish:${facts.runId}:look:${sourceHead}`);
    if (up.kind === "conflict") {
      if (up.stacked) return no("not_retryable");
      // The fix round that resolves it is started by the same review workflow, and everything it pushes is reviewed by all.
      await oweBaseFix(deps.pool, accountId, facts.runId);
      await ask(sourceHead);
      return { kind: "refused", code: "base_diverged", attemptNo: null };
    }
    if (up.kind !== "ok") return no("not_retryable");
    base = up.baseSha;
    head = up.head;
  } catch {
    // fx-swallow-ok: GitHub could not be asked; nothing is spent and the next pass asks again
    return no("not_retryable");
  }
  // Checked here too, whatever `proofMode` says: nothing but the platform's merges may be sent without a person.
  if (!(await onlyPlatformMerges(deps, accountId, facts, branch, sourceHead, head))) return refuse(REPUBLISH_BRANCH_CHANGED);
  await withTenant(deps.pool, accountId, async (c) => {
    await insertRunEvent(c, accountId, facts.runId, FIX_BASE_EVENT, { base_sha: base, branch });
    await insertRunEvent(c, accountId, facts.runId, PART_LOOK_HEAD_EVENT, { head });
    // This head has the private main in it, which carries every merged part: what lets a passed review of it count.
    if (named !== null) await recordPartsContained(c, accountId, workItemId, head, prNumber, named.keys);
  });
  // The private branch held the parts already: the public pull request shows this head as it is.
  if (head === sourceHead) {
    await ask(head);
    return no("not_retryable");
  }
  const next = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
  if (next === null || next.fixBase === null) return no("not_retryable");
  console.info(JSON.stringify({ event: "plane.part_look_update", work_item_id: workItemId }));
  const result = await republish(deps, accountId, next, null, true, { head });
  if (result.kind === "updated") await ask(head);
  return result;
}

/**
 * A paired item that passed review and is held only because public main has since changed files it changes too (`readOverlapUpdateDue`). Once private main
 * holds those changes, all of them together, it is merged into the item's branch, the public pull request is updated from there (`republish`, every guard and
 * scan) and the new private head is reviewed. No model run but that review; a merge that conflicts owes the ordinary merge round instead. Null: not such an item.
 */
async function overlapUpdate(deps: PlanePublishDeps, accountId: string, workItemId: string, facts: Facts): Promise<PublishResult | null> {
  if (facts.itemStage !== "review_passed" || facts.pairing === null) return null;
  const found = await withTenant(deps.pool, accountId, (c) => readOverlapDue(c, accountId, workItemId));
  if (found === null) return null;
  const due = found.state;
  const no =(why: "not_retryable" | "busy"): PublishResult => ({ kind: "skipped", why });
  const { askLook, mainHoldsChange } = deps;
  const { sourceHead, prNumber } = facts;
  const base = facts.fixBase?.sha ?? facts.baseSha;
  if (!askLook || !mainHoldsChange || !deps.onlyBaseMerges || !deps.fixHeads || facts.managedByPerson || facts.status !== "succeeded" || sourceHead === null || prNumber === null || base === null) return no("not_retryable");
  const ask = async (head: string, since?: string): Promise<void> => askLook({ accountId, workItemId, privateHead: head, prNumber, codeRepo: facts.codeRepo, mergedPr: prNumber, overlap: true, ...(since ? { since } : {}) });
  if (due === "ask") {
    await ask(sourceHead);
    return no("not_retryable");
  }
  // A taken number: nothing is merged or published here. The review's gate answers again and starts the renumber round, which does both.
  if (due === "renumber") {
    const main = await deps.privateDefaultHead({ repo: facts.repo }).catch(() => null);
    if (main !== null) await ask(sourceHead, main);
    return no("not_retryable");
  }
  // Already published for the answer on record, and no newer one came: only the merge check is owed. Nothing is sent and no attempt is counted.
  if (due === "asked") {
    await askGateAbout(deps, accountId, workItemId, { kind: "updated", attemptNo: 0 });
    return no("not_retryable");
  }
  // The public pull request changes only under an approval that still stands; the card says a person has to give it again.
  if ((await withTenant(deps.pool, accountId, (c) => readItemApprover(c, accountId, workItemId))) === null) return no("not_retryable");
  if (!(await withTenant(deps.pool, accountId, (c) => mayActUnasked(c, accountId, workItemId)))) return no("not_retryable");
  if (!(await withTenant(deps.pool, accountId, (c) => mayActUnasked(c, accountId, workItemId, null)))) return no("busy");
  // The private head this works from: the one the public pull request shows, or (`publish`) the reviewed one that never reached it. `republish` proves either.
  const from = due === "publish" ? found.gateHead : sourceHead;
  const { rows: live } =await withTenant(deps.pool, accountId, (c) =>
    c.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = $2 AND dispatch_repo_id = $3 AND status IN ('pending', 'running') LIMIT 1", [accountId, PLANE_PUBLISH_ROLE, facts.repo.id]),
  );
  if (live.length > 0) return no("busy");
  const resolved = await resolveIdentity(deps.pool, accountId, workItemId, "observe");
  if (!resolved.ok) return no("not_retryable");
  const branch = resolved.identity.branch;
  let mainSha: string;
  let head: string;
  try {
    const { rows } = await withTenant(deps.pool, accountId, (c) => c.query<{ id: string }>("SELECT id FROM repos WHERE account_id = $1 AND id <> $2 AND lower(gh_owner || '/' || gh_name) = lower($3) ORDER BY id LIMIT 1", [accountId, facts.repo.id, facts.codeRepo]));
    if (!rows[0] || !(await mainHoldsChange({ repo: facts.repo, publicRepoId: rows[0].id, codeRepo: facts.codeRepo, overlayGlobs: facts.pairing.overlayGlobs, base, head: from }))) return no("not_retryable");
    const up = await bringUpToDate(deps.pool, deps.fixHeads, { accountId, workItemId }, facts.repo, branch, `publish:${facts.runId}:overlap:${from}`);
    if (up.kind === "conflict") {
      if (up.stacked) return no("not_retryable");
      await oweBaseFix(deps.pool, accountId, facts.runId);
      await ask(sourceHead);
      return { kind: "refused", code: "base_diverged", attemptNo: null };
    }
    if (up.kind !== "ok") return no("not_retryable");
    mainSha = up.baseSha;
    head = up.head;
  } catch {
    // fx-swallow-ok: GitHub could not be asked; nothing is spent and the next pass asks again
    return no("not_retryable");
  }
  if (!(await onlyPlatformMerges(deps, accountId, facts, branch, from, head))) {
    return { kind: "refused", code: await withTenant(deps.pool, accountId, (c) => recordRepublishRefusal(c, { accountId, workItemId }, { code: REPUBLISH_BRANCH_CHANGED, prNumber: null, moveToNeedsPerson: true, attempt: facts.runId })), attemptNo: null };
  }
  await withTenant(deps.pool, accountId, async (c) => {
    await insertRunEvent(c, accountId, facts.runId, FIX_BASE_EVENT, { base_sha: mainSha, branch });
    await insertRunEvent(c, accountId, facts.runId, OVERLAP_UPDATE_EVENT, { from, head });
  });
  const next = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { runId: facts.runId }));
  if (next === null || next.fixBase === null) return no("not_retryable");
  console.info(JSON.stringify({ event: "plane.overlap_update", work_item_id: workItemId }));
  const result = await republish(deps, accountId, next, null, true, { head, uncounted: true });
  if (result.kind !== "updated") return result;
  // A reviewed head published as it is (the one already shown, on a newer public main, or `publish`'s): its reviews stand, and only the merge check is asked.
  if (head === from) {
    await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, OVERLAP_UPDATE_EVENT, { from, head, answer: found.answer }));
    return askGateAbout(deps, accountId, workItemId, result);
  }
  await ask(head);
  return result;
}

/**
 * One refused publish, retried with nobody pressing, after a main branch moved on. Nothing is pushed, and no attempt is spent, unless all of this holds:
 * the rows say a push can still come (`readWakeCheck`, the same answer the card gives); no run of the item is going; its branch is at the commit that was
 * refused, or only the platform's own merges of the default branch lie on top of it; and GitHub shows both main branches now agreeing on every file the change
 * touches. Only then is the branch brought up to date and exactly that commit pushed. No model run.
 */
/**
 * Whether a pull request from this branch (and head, where one is known) was already closed: then an automatic try would open a second one for a change somebody
 * turned away. Recorded, so the card says it. A GitHub that cannot be asked also stops this try, without the record.
 */
async function closedAlready(deps: PlanePublishDeps, accountId: string, on: { workItemId: string; runId: string; pushId: string; codeRepo: string }, branch: string, headSha?: string): Promise<boolean> {
  try {
    if (!(await deps.hosted.hasClosedPullRequest?.({ accountId, codeRepo: on.codeRepo, branch, ...(headSha ? { headSha } : {}) }))) return false;
  } catch {
    // fx-swallow-ok: GitHub could not be asked; nothing is opened and the next try asks again
    return true;
  }
  await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, on.runId, TRANSIENT_STOP_EVENT, { push: on.pushId, why: "closed_pr" }));
  return true;
}

/**
 * The next automatic try of a publish GitHub did not answer (publishTransient.ts), when it is due. The try is counted before it is made, so a try that dies is
 * counted too. No model run: a pushed branch gets its pull request opened, or the same commit is pushed, on the same record. A push that never had an attempt is
 * proven the way the first publish proves it; one that had is sent only where the branch still holds the refused commit or the platform's own merges on it.
 */
async function transientRetry(deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<PublishResult> {
  const no = (why: "not_retryable" | "busy"): PublishResult => ({ kind: "skipped", why });
  const { workItemId } = facts;
  const opening = facts.state === "pushed_pr_not_opened";
  if (!opening && (!facts.sandboxSide || !mayRetryPublish(facts))) return no("not_retryable");
  const due = await withTenant(deps.pool, accountId, async (c) => (await mayActUnasked(c, accountId, workItemId, null)) && (await readTransientDue(c, accountId, { workItemId })).length > 0);
  if (!due || (deps.pipelineOn && !(await deps.pipelineOn(accountId)))) return no("not_retryable");
  // One publish at a time for a repository: a try that cannot start is not counted.
  const { rows: live } = await withTenant(deps.pool, accountId, (c) =>
    c.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = $2 AND dispatch_repo_id = $3 AND status IN ('pending', 'running') LIMIT 1", [accountId, PLANE_PUBLISH_ROLE, facts.repo.id]),
  );
  if (live.length > 0) return no("busy");
  await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, TRANSIENT_RETRY_EVENT, { push: facts.pushId }));
  console.info(JSON.stringify({ event: "plane.transient_publish_retry", work_item_id: workItemId, code: facts.code }));
  if (opening) {
    const opened = await openPublicPullRequest(deps, accountId, workItemId, null);
    if (opened.kind !== "opened") return opened.kind === "refused" ? { kind: "refused", code: opened.code, attemptNo: opened.attemptNo } : no("not_retryable");
    return askGateAbout(deps, accountId, workItemId, { kind: "published", state: "pr_opened", attemptNo: opened.attemptNo });
  }
  const resolved = await resolveIdentity(deps.pool, accountId, workItemId, "observe");
  if (!resolved.ok) return no("not_retryable");
  // A push that died may have opened its pull request first; one that somebody closed since is not opened again.
  // The public repository is asked, so by the public branch's name.
  if (await closedAlready(deps, accountId, facts, facts.branch)) return no("not_retryable");
  let head: string | null;
  if (facts.pushAttempts > 0) head = await unpressedHead(deps, accountId, facts);
  else {
    try {
      head = await deps.privateHead({ repo: facts.repo, branch: resolved.identity.branch });
      if (head !== null && (await unproven(deps, accountId, facts, resolved.identity.branch, head)) !== null) {
        await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, TRANSIENT_STOP_EVENT, { push: facts.pushId, why: "branch_changed" }));
        head = null;
      }
    } catch {
      // fx-swallow-ok: GitHub could not be asked; nothing is sent, and the next try is later
      head = null;
    }
  }
  return head === null ? no("not_retryable") : attempt(deps, accountId, { workItemId }, "auto", null, head);
}

async function wakeRetry(deps: PlanePublishDeps, accountId: string, workItemId: string): Promise<PublishResult> {
  const no = (why: "not_retryable" | "busy"): PublishResult => ({ kind: "skipped", why });
  const facts = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { workItemId }));
  // A part's owed look first: it takes private main in too, so its one review answers both.
  if (facts !== null && facts.sandboxSide && facts.state === "pr_opened") return (await lookUpdate(deps, accountId, workItemId, facts)) ?? (await overlapUpdate(deps, accountId, workItemId, facts)) ?? wakeUpdate(deps, accountId, workItemId, facts);
  if (facts !== null && (facts.state === "pushed_pr_not_opened" || (facts.state === "refused" && TRANSIENT_PUBLISH_CODES.includes(facts.code ?? "")))) return transientRetry(deps, accountId, facts);
  if (!facts || !facts.sandboxSide || !deps.mainHoldsChange || !deps.fixHeads || !WAKE_RETRY_CODES.includes(facts.code ?? "")) return no("not_retryable");
  if (!mayRetryPublish(facts) || facts.pairing === null || facts.baseSha === null) return no("not_retryable");
  const check = () => withTenant(deps.pool, accountId, async (c) => ((await mayActUnasked(c, accountId, workItemId, null)) ? readWakeCheck(c, accountId, workItemId, facts.pushId, deps.pipelineOn) : null));
  const state = await check();
  if (state === null || !state.ok) return no("not_retryable");
  // One publish at a time for a repository: several pieces waiting on the same main are taken in turn.
  const { rows: live } = await withTenant(deps.pool, accountId, (c) =>
    c.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = $2 AND dispatch_repo_id = $3 AND status IN ('pending', 'running') LIMIT 1", [accountId, PLANE_PUBLISH_ROLE, facts.repo.id]),
  );
  if (live.length > 0) return no("busy");
  const resolved = await resolveIdentity(deps.pool, accountId, workItemId, "observe");
  if (!resolved.ok) return no("not_retryable");
  const branch = resolved.identity.branch;
  /** What only GitHub knows, kept on the build's run for the card. Written once per finding. */
  const note = async (why: WakeNote): Promise<PublishResult> => {
    if (state.note !== why) await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, state.executorRunId, WAKE_NOTE_EVENT, { why }));
    return no("not_retryable");
  };
  try {
    const head = await deps.privateHead({ repo: facts.repo, branch });
    if (head === null) return no("not_retryable");
    if (head !== state.refusedHead && !(await deps.onlyBaseMerges?.({ repo: facts.repo, branch, from: state.refusedHead, head, made: await recordedMerges(deps.pool, accountId, facts.workItemId) }))) return await note("branch_changed");
    // What the item changes is read at the refused commit: a merge of main on top of it is main's content, not the item's.
    if (!(await deps.mainHoldsChange({ repo: facts.repo, publicRepoId: state.publicRepoId, codeRepo: facts.codeRepo, overlayGlobs: facts.pairing.overlayGlobs, base: facts.baseSha, head: state.refusedHead }))) return no("not_retryable");
  } catch {
    // fx-swallow-ok: GitHub could not be asked; nothing is spent and the next push of the default branch asks again
    return no("not_retryable");
  }
  // Asked again just before the private branch gets its merge: the item may have been closed or stopped while GitHub was being read.
  if (!(await check())?.ok) return no("not_retryable");
  const found: { head?: string } = {};
  const fresh = await freshenForPush(deps, accountId, facts, found);
  // After `public_tip_moved` the same commit can pass (a person's press sends it), and the two mains were just found to agree: it is sent as it is, by the one
  // automatic push. After `base_diverged` the same commit would be refused the same way, so only something newer is.
  const again = fresh === "same" && facts.code === "public_tip_moved";
  if ((fresh !== "newer" && !again) || found.head === undefined) return fresh === "conflict" ? note("conflict") : no("not_retryable");
  try {
    // The head read after the merge also holds anything pushed since the check above: everything from the refused commit to it must be the platform's merges.
    if (!(await deps.onlyBaseMerges?.({ repo: facts.repo, branch, from: state.refusedHead, head: found.head, made: await recordedMerges(deps.pool, accountId, facts.workItemId) }))) return await note("branch_changed");
  } catch {
    // fx-swallow-ok: GitHub could not be asked; nothing is pushed and the next push of the default branch asks again
    return no("not_retryable");
  }
  console.info(JSON.stringify({ event: "plane.refused_publish_wake", work_item_id: workItemId, code: facts.code }));
  return attempt(deps, accountId, { workItemId }, "wake", null, found.head);
}

/** True when a person has taken the branch over by now (read fresh: the attempt's own facts were read before the hook ran). A row that cannot be read counts as managed, so nothing is labelled on a doubt. */
async function managedNow(deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<boolean> {
  try {
    return await withTenant(deps.pool, accountId, async (c) => {
      const { rows } = await c.query<{ managed: boolean }>("SELECT managed_by_person_at IS NOT NULL AS managed FROM plane_pushes WHERE account_id = $1 AND id = $2", [accountId, facts.pushId]);
      return rows[0]?.managed !== false;
    });
  } catch {
    // fx-swallow-ok: an unreadable row means no label; the attester adds it later if the item goes on
    return true;
  }
}

/** The hook's terminal line becomes an outcome only after GitHub confirms it (report verification, C4 point 1a). Anything doubtful is `report_mismatch`, storing nothing from the line. */
async function verify(deps: PlanePublishDeps, accountId: string, facts: Facts, line: PlanePublishLine): Promise<{ outcome: VerifiedOutcome; label: string }> {
  const mismatch = REFUSED(PUBLISH_CODES.reportMismatch);
  switch (line.phase) {
    case "no_change":
      return { outcome: { state: "no_public_change" }, label: "no_change" };
    case "refused":
      if (line.code === undefined || !(PLANE_REFUSAL_CODES as readonly string[]).includes(line.code)) return mismatch;
      // The failure class of a private read is stored as one closed refusal entry (kind, no place, the class as the rule key): the existing column carries it.
      return REFUSED(line.code as PlaneRefusalCode, line.code === "private_read_failed" ? [{ kind: PRIVATE_READ_REFUSAL_KIND, place: "-", rule_key: line.failure_class ?? "other" }] : line.refusals?.filter((r) => r.kind !== PRIVATE_READ_REFUSAL_KIND));
    case "pr_opened":
    case "pr_failed": {
      if (line.head_sha === undefined || line.tip_sha === undefined || (line.branch !== undefined && line.branch !== facts.branch)) return mismatch;
      if (line.phase === "pr_opened" && line.pr_number === undefined) return mismatch;
      try {
        // The branch is the push row's, whatever the line says.
        if (!(await deps.hosted.verifyPushed({ accountId, codeRepo: facts.codeRepo, branch: facts.branch, headSha: line.head_sha, tipSha: line.tip_sha }))) return mismatch;
        if (line.phase === "pr_failed") return { outcome: { state: "pushed_pr_not_opened", headSha: line.head_sha, tipSha: line.tip_sha }, label: "pr_failed" };
        const pr = await deps.hosted.verifyPullRequest({ accountId, codeRepo: facts.codeRepo, branch: facts.branch, number: line.pr_number! });
        if (pr !== null && publicPullRequestUrlMatches(facts.codeRepo, line.pr_number!, pr.url) && !(await managedNow(deps, accountId, facts))) await deps.hosted.ensureFullCiLabel?.({ accountId, codeRepo: facts.codeRepo, number: line.pr_number! }).catch((err: unknown) => reportError(err, { stage: "plane_push.ci_full_label" }));
        return pr === null || !publicPullRequestUrlMatches(facts.codeRepo, line.pr_number!, pr.url) ? mismatch : { outcome: { state: "pr_opened", headSha: line.head_sha, tipSha: line.tip_sha, prNumber: line.pr_number!, prUrl: pr.url }, label: "pr_opened" };
      } catch {
        // fx-swallow-ok: GitHub could not be asked; nothing is stored from the line and the item shows the fixed unavailable refusal
        return REFUSED("public_unavailable");
      }
    }
    default:
      return mismatch;
  }
}

/** How the platform's own opening of the private pull request ended. `skipped`: nothing to do or no GitHub port; `failed`: GitHub or the rows could not say (the driver then finds no pull request, as it always has). */
export type PrivatePullRequest = "opened" | "reused" | "skipped" | "failed";

/**
 * D#598 P1f-5c (Q1): opens the private pull request for a paired sandbox build, as a runner run's `done` does: a draft (or the open one on the branch, if our App opened it),
 * made ready at once (a hosted build has no file-scope check to wait for). Repo, branch, base and text come from our rows; nothing the agent wrote chooses any of them.
 */
async function openPrivatePullRequest(deps: PlanePublishDeps, accountId: string, facts: Facts): Promise<PrivatePullRequest> {
  const port = deps.pullRequests;
  if (!port) return "skipped";
  try {
    // The private draft is opened on the build identity's branch: `fx/issue-<n>`, or a planned PR child's own `fx/<parent#>-<key>`. A refusal opens nothing.
    const resolved = await resolveIdentity(deps.pool, accountId, facts.workItemId, "observe");
    if (!resolved.ok) return "skipped";
    const { text, parent } = await withTenant(deps.pool, accountId, async (c) => ({ text: await loadRunPullRequestText(c, { accountId, runId: facts.runId }), parent: await readStackParentForRead(c, accountId, facts.workItemId) }));
    if (text === null) return "failed";
    let base = await port.defaultBranch(facts.repo);
    if (parent !== null) {
      // A stacked item's run branched from its parent's branch, so its pull request goes against that branch (a parent that merged since is the default branch).
      if ((parent.prNumber === null && parent.publicPr === null) || !deps.stackBase) return "failed";
      const decided = decideStackStart(await deps.stackBase.readParent(parentReadInput(accountId, facts.repo, parent)));
      if (!decided.ok) return "failed";
      if (decided.base !== null) base = decided.base.branch;
    }
    const pr = await port.openDraft({ repo: facts.repo, branch: resolved.identity.branch, base, run: text });
    if (pr.draft) {
      try {
        await port.markReady({ repo: facts.repo, pullRequest: pr });
      } catch {
        // fx-swallow-ok: as in `done`, a refusal to mark ready leaves a good pull request open as a draft; someone with write access marks it ready
      }
    }
    // The marker: this run's private pull request is open. Written once it is, so a replay opens nothing and a pull request a person closes stays closed.
    try {
      await withTenant(deps.pool, accountId, (c) => insertRunEvent(c, accountId, facts.runId, PRIVATE_PR_MARKER, { outcome: pr.reused ? "reused" : "opened", pr: pr.number }));
    } catch {
      // fx-swallow-ok: the pull request is open; a missing marker only means a replay looks for it again and reuses it
    }
    return pr.reused ? "reused" : "opened";
  } catch {
    // fx-swallow-ok: any failure here is the existing "no pull request" outcome for a person to look at; it never stops the publish step
    return "failed";
  }
}

/** "Open the pull request again" for `pushed_pr_not_opened`, either runtime: the hosted side opens it with a fresh token. No sandbox, no run row, no git. */
export type OpenPublicResult =
  | { kind: "opened"; prNumber: number; attemptNo: number }
  | { kind: "refused"; code: string; attemptNo: number | null }
  | { kind: "skipped"; why: "not_retryable" }
  | { kind: "not_configured" };

/**
 * The build identity of an item, in a short transaction of its own (`start` takes a planned PR child's launch lock). A refusal carries the code to store: the resolver's for a planned PR
 * child, `bad_input` for a top-level item (its stored word for an item with no issue number, unchanged).
 */
async function resolveIdentity(pool: Pool, accountId: string, workItemId: string, purpose: BuildPurpose): Promise<{ ok: true; identity: BuildIdentity } | { ok: false; code: string }> {
  const r = await withTenant(pool, accountId, (c) => resolveBuildIdentity(c, accountId, workItemId, purpose));
  return r.ok ? r : { ok: false, code: r.isChild ? r.reason : "bad_input" };
}

/** The title the public text is built from: a child's goes through `cleanWorkItemTitle` first, as everything a person reads does (the text builder then cleans it again for the public plane). */
const textTitle = (stored: string, build: TextIdentity): string => (build.isChild ? safeChildTitle(cleanWorkItemTitle(stored)) : stored);

/** True when a planned PR child's finished public body would still close an issue (the final guard in `buildPlanePushText`). */
export function childTextRefused(title: string, runId: string, prFooter: string | null, build: TextIdentity): boolean {
  if (!build.isChild) return false;
  try {
    buildPlanePushText({ itemTitle: textTitle(title, build), runId, prFooter, issueNumber: build.issueNumber, child: true });
    return false;
  } catch (err) {
    if (err instanceof Error && err.message === CHILD_BODY_CLOSING_CODE) return true;
    throw err;
  }
}

/** R9: records the code-plane pull request on the child's executor run, once: `{ branch: the push row's public branch, prNumber, plane: "code", codeRepo }`. A second record for the run adds nothing. */
async function bindChildCodePullRequest(client: PoolClient, accountId: string, facts: Pick<Facts, "runId" | "branch" | "codeRepo">, prNumber: number): Promise<void> {
  await recordChildCodePullRequest(client, accountId, facts.runId, { branch: facts.branch, prNumber, codeRepo: facts.codeRepo });
}

/** A footer that is left off the body (it needs an issue number the item lacks, or, for a planned PR child, it would close the parent's issue): the run records a notice line so the person can see why. */
type TextIdentity = { issueNumber: number | null; isChild: boolean };
async function noteFooterSkipped(pool: Pool, accountId: string, runId: string, footer: string | null, build: TextIdentity): Promise<void> {
  const reason = prFooterSkipReason(footer, build.issueNumber, { child: build.isChild });
  if (reason === null) return;
  await withTenant(pool, accountId, (c) => insertRunEvent(c, accountId, runId, PR_FOOTER_SKIPPED, { reason }));
}

/** Without a press the shared stop check is asked again under the lock, a pull request somebody closed is not opened anew, and a person's note holds it like any send. */
async function openPublicPullRequest(deps: PlanePublishDeps, accountId: string, workItemId: string, press: Press | null): Promise<OpenPublicResult> {
  const unasked = press === null;
  const { rows } = await withTenant(deps.pool, accountId, (c) =>
    c.query<{ id: string; code_repo: string; branch: string; state: PlanePushState; head_sha: string | null; tip_sha: string | null; source_head: string | null; managed: boolean; scope_refused: boolean; title: string; run_id: string | null; pairing_repo: string | null; pr_footer: string | null }>(
      `SELECT p.id, p.code_repo, p.branch, p.state, p.head_sha, p.tip_sha, p.source_head, p.managed_by_person_at IS NOT NULL AS managed, ${SCOPE_REFUSED_BRANCH_SQL} AS scope_refused, COALESCE(w.title, '') AS title,
              (SELECT r.id FROM agent_runs r WHERE r.account_id = p.account_id AND r.work_item_id = p.work_item_id AND r.role = 'executor' ORDER BY r.created_at DESC, r.id LIMIT 1) AS run_id,
              (SELECT rp.code_repo FROM repo_pairing rp WHERE rp.account_id = p.account_id AND rp.repo_id = p.repo_id) AS pairing_repo,
              (SELECT rp.pr_footer FROM repo_pairing rp WHERE rp.account_id = p.account_id AND rp.repo_id = p.repo_id) AS pr_footer
         FROM plane_pushes p JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id
        WHERE p.account_id = $1 AND p.work_item_id = $2
        ORDER BY p.created_at DESC, p.id DESC LIMIT 1`,
      [accountId, workItemId],
    ),
  );
  const p = rows[0];
  if (!p || p.state !== "pushed_pr_not_opened" || p.managed || p.scope_refused || p.head_sha === null || p.tip_sha === null || p.run_id === null) return { kind: "skipped", why: "not_retryable" };
  // The pairing is read now. A pairing that is off or points elsewhere writes nothing to the public repo and records nothing: the pushed branch stays as it is.
  if (p.pairing_repo === null) return { kind: "refused", code: PUBLISH_CODES.pairingOff, attemptNo: null };
  if (p.pairing_repo !== p.code_repo) return { kind: "refused", code: "pairing_changed", attemptNo: null };

  // The issue number is the build identity's (a planned PR child's is its parent's). A top-level item with no number keeps the old behaviour: no footer that needs one.
  // Resolved, and the child's final text guard run, BEFORE the attempt row exists: a refusal here leaves no attempt behind, as on the other paths.
  const found = await withTenant(deps.pool, accountId, (c) => resolveBuildIdentity(c, accountId, workItemId, "observe"));
  if (!found.ok && found.isChild) return { kind: "refused", code: found.reason, attemptNo: null };
  const build: TextIdentity = found.ok ? found.identity : { issueNumber: null, isChild: false };
  if (childTextRefused(p.title, p.run_id, p.pr_footer, build)) return { kind: "refused", code: CHILD_BODY_CLOSING_CODE, attemptNo: null };

  if (unasked && (await closedAlready(deps, accountId, { workItemId, runId: p.run_id, pushId: p.id, codeRepo: p.code_repo }, p.branch, p.head_sha))) return { kind: "skipped", why: "not_retryable" };
  if (unasked && found.ok && p.source_head !== null) {
    const facts = await withTenant(deps.pool, accountId, (c) => readFacts(c, accountId, { workItemId }));
    if (facts !== null && (await heldForNote(deps, accountId, facts, found.identity.branch, p.source_head, null))) return { kind: "skipped", why: "not_retryable" };
  }
  const attemptId = randomUUID();
  const attemptNo = await withTenant(deps.pool, accountId, async (c) => {
    await c.query("SELECT 1 FROM plane_pushes WHERE account_id = $1 AND id = $2 FOR UPDATE", [accountId, p.id]);
    if (unasked) {
      const { rows: now } = await c.query<{ state: string; managed: boolean }>("SELECT state, managed_by_person_at IS NOT NULL AS managed FROM plane_pushes WHERE account_id = $1 AND id = $2", [accountId, p.id]);
      if (now[0]?.state !== "pushed_pr_not_opened" || now[0].managed || !(await mayActUnasked(c, accountId, workItemId, null)) || (await readPublishStop(c, accountId, workItemId)) !== null) return null;
    }
    // Numbered per kind (migration 0882): a PR-open retry counts its own, and never takes a number a push attempt may use.
    const { rows: n } = await c.query<{ n: number }>("SELECT COALESCE(max(attempt_no), 0)::int + 1 AS n FROM plane_push_attempts WHERE account_id = $1 AND plane_push_id = $2 AND kind = 'pr_open'", [accountId, p.id]);
    await c.query("INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no) VALUES ($1, $2, $3, NULL, 'hosted', 'pr_open', $4)", [attemptId, accountId, p.id, n[0]!.n]);
    return n[0]!.n;
  });
  if (attemptNo === null) return { kind: "skipped", why: "not_retryable" };
  const end = async (outcome: string, record?: VerifiedOutcome, after?: (c: PoolClient) => Promise<void>): Promise<void> =>
    withTenant(deps.pool, accountId, async (c) => {
      if (record) await recordVerifiedOutcome(c, { accountId, id: p.id, outcome: record });
      if (after) await after(c);
      await c.query("UPDATE plane_push_attempts SET finished_at = now(), outcome = $3 WHERE account_id = $1 AND id = $2", [accountId, attemptId, outcome]);
    });
  const stop = async (code: string): Promise<OpenPublicResult> => {
    await end(code);
    return { kind: "refused", code, attemptNo };
  };
  try {
    // The branch must still hold exactly what was pushed, on the tip it was built on: nothing else is turned into a pull request.
    if (!(await deps.hosted.verifyPushed({ accountId, codeRepo: p.code_repo, branch: p.branch, headSha: p.head_sha, tipSha: p.tip_sha }))) return await stop(PUBLISH_CODES.reportMismatch);
    // The footer is validated when the pairing is written. This path pushes nothing and has no rule files to scan with; the push paths scan the body they send.
    const text = buildPlanePushText({ itemTitle: textTitle(p.title, build), runId: p.run_id, prFooter: p.pr_footer, issueNumber: build.issueNumber, child: build.isChild });
    await noteFooterSkipped(deps.pool, accountId, p.run_id, p.pr_footer, build);
    const existing = (await deps.hosted.findOpenPullRequest?.({ accountId, codeRepo: p.code_repo, branch: p.branch, headSha: p.head_sha })) ?? null;
    const opened = existing ?? (await deps.hosted.openPullRequest({ accountId, codeRepo: p.code_repo, branch: p.branch, title: text.title, body: text.body }));
    const pr = await deps.hosted.verifyPullRequest({ accountId, codeRepo: p.code_repo, branch: p.branch, number: opened.number });
    if (pr === null || !publicPullRequestUrlMatches(p.code_repo, opened.number, pr.url)) return await stop(PUBLISH_CODES.reportMismatch);
    await end("pr_opened", { state: "pr_opened", headSha: p.head_sha, tipSha: p.tip_sha, ...(p.source_head !== null ? { sourceHead: p.source_head } : {}), prNumber: opened.number, prUrl: pr.url }, build.isChild ? (c) => bindChildCodePullRequest(c, accountId, { runId: p.run_id!, branch: p.branch, codeRepo: p.code_repo }, opened.number) : undefined);
    return { kind: "opened", prNumber: opened.number, attemptNo };
  } catch (err) {
    // fx-swallow-ok: GitHub's answer becomes one of two fixed words; the item stays "pushed, pull request not opened" and can be tried again
    return stop((err as { code?: string } | undefined)?.code === "pr_failed" ? "pr_failed" : "public_unavailable");
  }
}

export interface PlanePublish {
  /**
   * D#598 P1f-5c: after a SANDBOX executor run settles `succeeded` on a paired repository: open the private pull request, then make the publish attempt. The two are
   * independent (a failure of one never stops the other). An item that is not at the start of its public change (a fix round, a replay, an unpaired repo) does nothing.
   */
  /** `baseFixOwed`: the public main moved and the merge conflicts, so the driver owes this item one fix round. */
  settlePairedBuild(input: { accountId: string; executorRunId: string }): Promise<{ privatePullRequest: PrivatePullRequest; publish: PublishResult; baseFixOwed?: true }>;
  /** "Open the pull request again" for an item in `pushed_pr_not_opened`. */
  openPublicPullRequest(input: { accountId: string; workItemId: string }): Promise<OpenPublicResult>;
  /** After an executor run settles: one publish attempt, or a skip (unpaired, not a finished sandbox executor run). */
  publishPairedChange(input: { accountId: string; executorRunId: string }): Promise<PublishResult>;
  /**
   * "Try the push again": the next attempt (2 or 3), or the stored refusal `retry_limit` / `pairing_off`, or a skip when the item may not retry. `commit` is the
   * private commit the card showed (null: none). Only that commit, alone or under the platform's recorded merges, is sent; otherwise the refusal names what the
   * branch holds now.
   */
  retryPublish(input: { accountId: string; workItemId: string; commit: string | null; pressedAt?: string | null }): Promise<PublishResult>;
  /** The platform's own retry after a main branch moved on (`wakeRetry`). `skipped: busy` means another publish of the repository is running: ask again. */
  autoRetryPublish(input: { accountId: string; workItemId: string }): Promise<PublishResult>;
}

/**
 * A fix round that ended on a change the scan refused. The private head is compared with the one the refused attempt read: the same head cannot publish, so the item
 * halts. A changed head gets one publish; the scan refusing that too halts the item. A head that cannot be read decides nothing (the next settle asks again).
 */
async function publishAfterScanRefusal(deps: PlanePublishDeps, accountId: string, facts: Facts, press: Press | null): Promise<PublishResult> {
  const halt = async (code: string): Promise<void> => void (await haltOnScanRefusal(deps.pool, { accountId, workItemId: facts.workItemId, runId: facts.runId, code }));
  // All the pushes are used: nothing can publish, and another attempt would replace the refusal's places and rule keys with `retry_limit`.
  if (facts.pushAttempts >= PUBLISH_ATTEMPT_LIMIT) {
    await halt(facts.code!);
    return { kind: "skipped", why: "not_retryable" };
  }
  const resolved = await resolveIdentity(deps.pool, accountId, facts.workItemId, "observe");
  const refusedHead = await withTenant(deps.pool, accountId, async (c) => {
    const { rows } = await c.query<{ head: string | null }>(
      `SELECT r.envelope->'publish'->>'private_head' AS head FROM plane_push_attempts a JOIN agent_runs r ON r.account_id = a.account_id AND r.id = a.run_id
        WHERE a.account_id = $1 AND a.plane_push_id = $2 AND a.kind = 'push' ORDER BY a.attempt_no DESC LIMIT 1`,
      [accountId, facts.pushId],
    );
    return rows[0]?.head ?? null;
  });
  if (!resolved.ok) return { kind: "skipped", why: "not_retryable" };
  let head: string | null;
  try {
    head = await deps.privateHead({ repo: facts.repo, branch: resolved.identity.branch });
  } catch {
    // fx-swallow-ok: GitHub could not be asked; the refusal stays as recorded and nothing is published
    return { kind: "skipped", why: "not_retryable" };
  }
  if (head === null) return { kind: "skipped", why: "not_retryable" };
  if (head === refusedHead) {
    await halt(facts.code!);
    return { kind: "skipped", why: "not_retryable" };
  }
  const publish = await attempt(deps, accountId, { runId: facts.runId }, "after_refusal", press);
  if (publish.kind === "refused" && isDeterministicScanRefusal(publish.code)) await halt(publish.code);
  return publish;
}

export function createPlanePublish(deps: PlanePublishDeps | null): PlanePublish {
  if (deps === null) {
    return {
      publishPairedChange: async () => ({ kind: "not_configured" }),
      retryPublish: async () => ({ kind: "not_configured" }),
      autoRetryPublish: async () => ({ kind: "not_configured" }),
      openPublicPullRequest: async () => ({ kind: "not_configured" }),
      settlePairedBuild: async () => ({ privatePullRequest: "skipped", publish: { kind: "not_configured" } }),
    };
  }
  const settle = async (i: { accountId: string; executorRunId: string }): Promise<{ privatePullRequest: PrivatePullRequest; publish: PublishResult }> => {
    const facts = await withTenant(deps.pool, i.accountId, (c) => readFacts(c, i.accountId, { runId: i.executorRunId }));
    // A sandbox fix round that was started to update the open public pull request (it carries the base the cloud signed): the update, and no private pull request (it has one).
    if (facts !== null && facts.sandboxSide && facts.status === "succeeded" && facts.fixBase !== null) return { privatePullRequest: "skipped", publish: await republish(deps, i.accountId, facts, null) };
    // Only the start of an item's public change: a sandbox executor run that finished, on a record that is still at the start (building or scanning). "Already settled" is
    // judged per executor run, not per record: Build again re-stamps a refused record to building and keeps its old attempts, and its new run must still open the private
    // pull request and publish.
    const atStart = facts !== null && facts.sandboxSide && facts.status === "succeeded" && (facts.state === "building" || facts.state === "scanning");
    // A later executor run (a fix round) on a first publish the scan refused: publish its change once, or halt.
    if (facts !== null && facts.sandboxSide && facts.status === "succeeded" && facts.state === "refused" && isDeterministicScanRefusal(facts.code) && !facts.managedByPerson && facts.runPushAttempts === 0) {
      return { privatePullRequest: "skipped", publish: await publishAfterScanRefusal(deps, i.accountId, facts, null) };
    }
    // A later executor run on a first publish refused for a moved base (the merge round, or any fix round that merged the base): publish its change. Not while its merged parent is still on its way
    // to the private default branch: the push would be refused again and use one of the three attempts (restack.ts wakes the piece when that branch is pushed).
    if (facts !== null && facts.sandboxSide && facts.status === "succeeded" && facts.state === "refused" && RESTACK_CURES.includes(facts.code ?? "") && !facts.managedByPerson && facts.runPushAttempts === 0 && facts.pushAttempts < PUBLISH_ATTEMPT_LIMIT
      && !(await markRestackWaiting(deps.pool, deps.fixHeads, { accountId: i.accountId, workItemId: facts.workItemId }, facts.repo))) {
      return { privatePullRequest: "skipped", publish: await recoverPush(deps, i.accountId, i.executorRunId, await attempt(deps, i.accountId, { runId: i.executorRunId }, "after_refusal", null)) };
    }
    // A recovery cut off after the refusal was recorded: the run's one push is there and nothing followed it. A replay of the step takes it up.
    if (facts !== null && facts.sandboxSide && facts.status === "succeeded" && facts.fixBase === null && facts.state === "refused" && facts.code === "base_diverged" && facts.runPushAttempts === 1) {
      return { privatePullRequest: "skipped", publish: await recoverPush(deps, i.accountId, i.executorRunId, { kind: "refused", code: "base_diverged", attemptNo: null }) };
    }
    if (!facts || !atStart || (facts.privatePrDone && facts.runPushAttempts > 0)) return { privatePullRequest: "skipped", publish: { kind: "skipped", why: "not_paired" } };
    const privatePullRequest = facts.privatePrDone ? "skipped" : await openPrivatePullRequest(deps, i.accountId, facts);
    const publish = await recoverPush(deps, i.accountId, i.executorRunId, await attempt(deps, i.accountId, { runId: i.executorRunId }, "first", null));
    // The record already holds its three push attempts: nothing is published, and the item says why instead of waiting on a public change that will never come.
    if (publish.kind === "refused" && publish.code === PUBLISH_CODES.retryLimit && publish.attemptNo === null) await markBuildNeedsHuman(deps.pool, i.accountId, facts.workItemId, facts.runId, "push_cap_reached");
    return { privatePullRequest, publish };
  };
  return {
    async settlePairedBuild(i) {
      const settled = await settle(i);
      if (settled.publish.kind === "updated" || (settled.publish.kind === "published" && settled.publish.state === "pr_opened")) {
        const done = await withTenant(deps.pool, i.accountId, (c) => readFacts(c, i.accountId, { runId: i.executorRunId }));
        if (done !== null) await retryStackedPieces(deps, i.accountId, done.workItemId);
      }
      // A stacked piece refused for holding an older version of its merged parent owes a restack round (restack.ts).
      if (settled.publish.kind === "refused" && RESTACK_CURES.includes(settled.publish.code)) {
        const facts = await withTenant(deps.pool, i.accountId, (c) => readFacts(c, i.accountId, { runId: i.executorRunId }));
        if (facts !== null && facts.sandboxSide) await oweRestackAfterRefusal(deps.pool, deps.fixHeads, { accountId: i.accountId, workItemId: facts.workItemId }, facts.repo, i.executorRunId);
      }
      // Said on every call, replays included: the driver starts the merge round the refusal owes.
      return (await hasRunEvent(deps.pool, i.accountId, i.executorRunId, BASE_FIX_OWED)) ? { ...settled, baseFixOwed: true as const } : settled;
    },
    // Only the card's own button asks this port: a person pressed.
    openPublicPullRequest: (i) => openPublicPullRequest(deps, i.accountId, i.workItemId, { commit: null }),
    publishPairedChange: (i) => attempt(deps, i.accountId, { runId: i.executorRunId }, "first", null),
    retryPublish: (i) => retry(deps, i.accountId, i.workItemId, "retry", i.commit, i.pressedAt ?? null),
    async autoRetryPublish(i) {
      // A send held for a person's note, before anything was pushed: nothing holds it now, so the build run is settled again.
      const held = await withTenant(deps.pool, i.accountId, async (c) => {
        const [row] = await readHeldSends(c, i.accountId, { workItemId: i.workItemId }, { limit: 1 });
        return row !== undefined && (await mayActUnasked(c, i.accountId, i.workItemId, null)) ? row : null;
      });
      if (held === null) return wakeRetry(deps, i.accountId, i.workItemId);
      const { publish } = await this.settlePairedBuild({ accountId: i.accountId, executorRunId: held.run_id });
      return askGateAbout(deps, i.accountId, i.workItemId, publish);
    },
  };
}

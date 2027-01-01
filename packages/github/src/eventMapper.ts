import { HANDLED_EVENT_NAMES } from './handledEventNames.js';
import { privateQueuePair } from './privateQueuePair.js';
import { reportSyncFailure } from './syncFailureTag.js';
import type { Pool, PoolClient } from 'pg';
import {
  canCreateWork,
  type AuthorTrust,
  type ClassifyAuthorInput,
  type RepoPermission,
  type Provenance,
} from '@fx/trust';
import { classifyAuthor } from '@fx/trust';
import { recordStage } from '@fx/core/src/work-items/recordStage.js';
import { landedInDefaultBranch, recordPublicMerge } from '@fx/core/src/repos/planePushRecord.js';
import { recordStackedMergeOffMain } from '@fx/core/src/work-items/stackedMerge.js';
import { cleanWorkItemTitle } from '@fx/core/src/work-items/title.js';
import { isOpenedIssue } from '@fx/core/src/work-items/openedIssue.js';
import { DEQUEUE_SUCCESS_CODES, HEAD_UNKNOWN, HOLD_SEEN, PLATFORM_HOLD_CODE, QUEUE_FAILURE_CODES, dequeueReasonCode, queueRemovalActor, enqueuedHead, recordDriverEvent, removalFactReason } from '@fx/core/src/work-items/driverEvents.js';
import { removeIntentRecent } from '@fx/core/src/work-items/queueIntent.js';
import { reportError } from '@fx/telemetry';
import { IllegalStageTransitionError } from '@fx/core/src/work-items/stages.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { isLeakEvent, runLeakDetector, type LeakDetectorDeps } from './leakDetector.js';
import { recordMergeReceiptOn } from '@fx/db/src/mergeReceipt.js';
import { queueDiscoveries, type QueuedDiscovery } from '@fx/db/src/discoveryRuns.js';
import { reversalHoldsClose } from '@fx/db/src/reversalCompensation.js';
import { scopeRefusalHoldsClose } from '@fx/core/src/work-items/scopeRefusal.js';
import { withPlatformOps } from '@fx/core/src/tenancy/withPlatformOps.js';
import { syncFailureTag } from './syncFailureTag.js';
import { installationDiscoveryRef } from './installDiscovery.js';
import { decideOwnerProcess, PRODUCT_LABEL } from '@fx/core/src/plan/ownerProcess.js';
import { isLabelPermission, setProposalOwnerFromLabel, type LabelPermission } from '@fx/core/src/plan/ownerFromLabel.js';
import { labelNeedsIntake, productLabelDelivery } from './productLabel.js';
import { markWorkPending } from '@fx/core/src/pendingWork.js';
import { logSurfaceSkip, surfaceOnFor } from '@fx/features/src/surfaceGuard.js';
import { CHILD_BINDING_KIND, CHILD_BINDING_PR_KIND, recordChildPullRequest } from '@fx/runner';
import { applyIssueChange, fencedIssueSummary, proposalOrigin, proposalTitle, proposeFromIssue, type IssueChange, type ProposalOrigin, type ProposeOutcome } from './issueProposal.js';

/**
 * D#2 H13a body criterion 2: the 8 events this webhook handles.
 * `installation` is acknowledged but produces no work_items/run mapping --
 * installation provisioning is H06's, not this task's.
 * The list lives in a dependency-free module so bare node can import it.
 */
export { HANDLED_EVENT_NAMES };

export type GithubWebhookEventName = (typeof HANDLED_EVENT_NAMES)[number];

export function isHandledEventName(value: string): value is GithubWebhookEventName {
  return (HANDLED_EVENT_NAMES as readonly string[]).includes(value);
}

/**
 * GitHub's `author_association` enum, present on issue/comment/discussion/
 * pull_request payloads -- the only permission-shaped signal a webhook
 * payload carries without an extra GitHub API call (H13b's territory).
 * Conservative/fail-closed: only OWNER maps to a trusted tier. MEMBER
 * (org membership, not repo access) and COLLABORATOR (an unspecified
 * access level) both map to `read`, not assumed higher. Everything else
 * maps to `none`.
 */
export function authorAssociationToRepoPermission(
  association: string | null | undefined,
): RepoPermission {
  switch (association) {
    case 'OWNER':
      return 'admin';
    case 'MEMBER':
      return 'read';
    case 'COLLABORATOR':
      return 'read';
    default:
      return 'none';
  }
}

/** GitHub's own PR/commit closing keywords (case-insensitive) -- the ONLY
 * text H13a extracts from a PR body: a bounded digit reference, never
 * anything executed or stored as prose. */
const CLOSES_KEYWORD_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*#(\d+)\b/gi;

/**
 * D#2 H13c (correction C27, H13c-3): GitHub's own login grammar --
 * alphanumeric with single internal hyphens, never leading/trailing,
 * 1-39 characters. Covers both user and org logins (one grammar).
 * Application-layer mirror of migration 0619's `repos_gh_owner_format_check`
 * -- checked here too so a malformed entry is a safe skip, not a thrown
 * DB error mid-delivery.
 */
export const GH_OWNER_LOGIN_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/**
 * Mirror of migration 0619's `repos_gh_name_format_check`, and of this
 * file's own `REPO_FULL_NAME_RE` per-segment grammar below.
 */
export const GH_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** The issue number a PR body closes via GitHub's native linking keywords,
 * or null. Only the first match is used -- D#45: "one work item has at
 * most one open PR at a time". */
export function extractClosesIssueNumber(body: string | null | undefined): number | null {
  if (!body) return null;
  CLOSES_KEYWORD_RE.lastIndex = 0;
  const match = CLOSES_KEYWORD_RE.exec(body);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** D#483 P1: an author's real repository permission as GitHub reports it right now. Never stored. */
export interface LookedUpPermission {
  login: string;
  permission: RepoPermission;
}

export interface WebhookAuthor {
  login: string | null | undefined;
  authorAssociation: string | null | undefined;
}

export interface MapEventInput {
  /** Re-resolved fresh on every call (packages/trust/README.md rule 2) -- never cached across events. */
  allowlist: readonly string[];
  allowWritePermission?: boolean;
  /**
   * D#483 P1: for an `issues.opened` whose author is not the repository's OWNER, the author's real permission (see
   * `GithubWebhookDbDeps.issueAuthorPermission`). On an organization repo even the org owner's issue arrives as MEMBER, or
   * CONTRIBUTOR when the membership is private, so `author_association` alone could never trust anyone there. Whatever the
   * permission is, the usual rule decides: admin and maintain are trusted, write only with the `allowWritePermission` opt-in.
   *
   * D#483 S4-d: when a lookup is wired the answer is AUTHORITATIVE, in both directions. `undefined` means no lookup is wired (the
   * association decides, as for every other event); `null` means one is wired but gave no usable answer (an error, no answer, or a
   * different login than the payload's), which fails closed to no permission. The association text is then never what trusts an
   * author: an `OWNER` claim with a lookup answering `read` is an outsider.
   */
  authorPermission?: LookedUpPermission | null;
  /** D#483: for the product label's `labeled` / `unlabeled`, the SENDER's real permission, read for this delivery. Only maintain and admin act. */
  labelSenderPermission?: RepoPermission | null;
}

/** issue.opened / discussion.created: creates a work_items row, gated by canCreateWork. */
export interface CreateWorkItemEvent {
  kind: 'create_work_item';
  workItemKind: 'issue' | 'discussion';
  ghNumber: number;
  /** The issue's (or discussion's) title, cleaned and cut to 120 characters (untrusted text); null when it had none. */
  title: string | null;
  trust: AuthorTrust;
  canCreateWork: boolean;
}

/** D#845 ON-8f2b: the head branch of a project setup's install pull request (the engine version in its name). */
const SETUP_INSTALL_BRANCH = /^fx\/engine-install-[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/;
/** D#845 ON-15c: the head branch of an engine update's pull request (the release it brings in its name). */
const ENGINE_UPDATE_BRANCH = /^fx\/engine-update-[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/;
/** D#845 ON-27c2: the branch a private twin's publish pushes to the public repository (named from the private head). */
const TWIN_PUBLISH_BRANCH = /^fx\/publish-[0-9a-f]{12}$/;
const TWIN_SYNC_BRANCH = /^fx\/twin-sync-[0-9a-f]{12}$/;

/** pull_request.opened / .closed: transitions an existing, linked work item. */
export interface TransitionPrEvent {
  kind: 'transition_pr';
  toStage: 'pr_opened' | 'merged' | 'closed_unmerged';
  at: Date;
  prNumber: number;
  /** Issue number the PR body closes; null when unlinked -- applyMappedEvent
   * then finds no matching row and treats it as a safe no-op. */
  linkedIssueNumber: number | null;
  trust: AuthorTrust;
  /** CWE-863: true when pull_request.head.repo differs from base.repo (or is null) -- a fork or inaccessible head. */
  isFork: boolean;
  /** The head branch name, or null when the payload carries none. Only the paired-repository lookup reads it (it must be the branch the platform pushed). */
  headRef?: string | null;
  /** True when the pull request's base branch is the repository's default branch, false when it is another branch, absent when the delivery does not say. A planned PR child's number is bound only from true. */
  baseIsDefault?: boolean;
  /** D#694 B6-2: the pull request's head commit as the delivery states it. A merge compares it with the head the gate sent to the host's merge queue. */
  headSha?: string;
}

/** Removal reasons that name GitHub's own cause, whoever the sender is: a delivery that cannot be tied to what was sent is still GitHub's when it carries one. */
const GITHUB_OWN_CAUSES: ReadonlySet<string> = new Set(QUEUE_FAILURE_CODES);

/**
 * D#694 B6-3: who removed a pull request from the merge queue. The host's own reason is the primary signal: `manual` is a person. Only when the host gave no reason does the
 * sender's type decide (a `User`). Any other reason is the queue's own doing, whoever the sender is. (GitHub's documented reason values could not be confirmed from its docs
 * when this was written, so `manual` is the one value relied on; the product's own removal, B6-5, will be told apart by the intent it records itself.)
 */
export function queueActor(reasonCode: string | null, senderType: unknown): 'user' | 'app' {
  // A removal that states neither a reason nor who sent it cannot be told from a person's, and is held as one.
  if (senderType === undefined && (reasonCode === null || reasonCode === 'unspecified')) return 'user';
  return queueRemovalActor(reasonCode, senderType);
}

/**
 * D#694 B6-2: `pull_request.enqueued` / `.dequeued`, the host's merge queue taking a pull request in or out. Recorded as a fact of the linked work item (`merge_enqueued`,
 * `merge_dequeued`) and guarded exactly as `transition_pr` is. `reason` is the host's dequeue reason as a plain code (never text), null for `enqueued`; `actor` is `user` when a
 * person removed it and `app` for anything else.
 */
export interface RecordQueueEvent {
  kind: 'record_queue_event';
  action: 'enqueued' | 'dequeued';
  prNumber: number;
  headSha: string;
  reason: string | null;
  actor: 'user' | 'app';
  linkedIssueNumber: number | null;
  trust: AuthorTrust;
  isFork: boolean;
  headRef?: string | null;
  baseIsDefault?: boolean;
}

/**
 * pull_request.synchronize (D#6 R5b-2a): the pull request's head moved to `headSha`. Recorded as a fact of the linked work item, which is
 * what restarts the quiet period of a cloud-verified review. Guarded exactly as `transition_pr` is.
 */
export interface RecordPrPushEvent {
  kind: 'record_pr_push';
  prNumber: number;
  headSha: string;
  linkedIssueNumber: number | null;
  trust: AuthorTrust;
  isFork: boolean;
  /** The head branch name, or null when the payload carries none. Only the planned PR child lookup reads it. */
  headRef?: string | null;
  baseIsDefault?: boolean;
}

/** push touching .mcp.json on the default branch: routes to the C25 hook point. */
export interface RouteMcpConfigEvent {
  kind: 'route_mcp_config';
}

/**
 * D#2 H13c (correction C27, H13c-3): `installation.created`'s own
 * `repositories` list, ready to write. `ownerLogin` is the installation's
 * single GitHub account login; `repos` is the subset of the payload's
 * list this event carries ids/names for at all (malformed entries are
 * dropped by mapEvent itself, never carried to the DB layer).
 */
export interface WriteRepoNamesEvent {
  kind: 'write_repo_names';
  ownerLogin: string;
  repos: ReadonlyArray<{ ghRepoId: number; name: string }>;
}

/** D#2 H17b-2: `installation_repositories`, ids only. Removed repos detach; any added repo asks for a post-commit sync. */
export interface InstallationReposEvent {
  kind: 'installation_repos';
  removedGhRepoIds: number[];
  addedCount: number;
  /** D#845 TR-1: the added repositories' GitHub ids, for the two-repo check's due mark. */
  addedGhRepoIds: number[];
}

/** D#845 TR-1: `repository` and `repository_ruleset` carry the repository's GitHub id; a twin in two-repo mode that holds it has its check marked due (nothing else happens). */
export interface TwoRepoMarkEvent {
  kind: 'two_repo_mark_due';
  ghRepoIds: number[];
}

/**
 * D#483 S4-d: `issues.opened` by an author without admin or maintain permission. The issue becomes a proposal (external, fenced,
 * verification pending), never a work item. `owner` is filled in by the delivery before it is applied (it needs a read of the
 * repository); a mapped event without it is not applied.
 */
export interface ProposeIssueEvent {
  kind: 'propose_issue';
  ghNumber: number;
  title: string;
  summary: string | null;
  owner?: 'product' | 'internal_loop';
  /** D#483: set when a maintainer's product label brought this issue in; the proposal is then owned by the product even if one already exists. */
  labelPermission?: LabelPermission;
  /** The issue author's login from the payload. Used only to decide `origin`; never stored. */
  authorLogin?: string | null;
  /** True when the issue carries the label the cloud puts on a copy of a public issue it brought into the private repository. Used only to decide `origin`; never stored. */
  fromPublic?: boolean;
  /** Filled in by the delivery: `agent_run` only when the author is one of the platform App's own bot logins. Absent means `other`. */
  origin?: ProposalOrigin;
}

/** D#483: a maintainer or admin applied or removed the product label on an issue that already has a proposal or work item; the move is the definer's (proposal_owner_from_label). */
export interface ProductLabelEvent {
  kind: 'product_label';
  change: 'labeled' | 'unlabeled';
  ghNumber: number;
  permission: LabelPermission;
}

/** D#483 S4-d: `issues.closed`, `.reopened` and `.edited` for the proposal an outside author's issue became (no proposal: nothing changes). */
export interface IssueProposalChangeEvent {
  kind: 'issue_proposal_change';
  change: IssueChange;
}

/** Every event mapped to "no work_items/run action" -- still a real
 * mapping decision (criterion 2), not an unhandled case. */
export interface IgnoredEvent {
  kind: 'ignored';
  reason: string;
}

export type MappedEvent =
  | CreateWorkItemEvent
  | ProposeIssueEvent
  | ProductLabelEvent
  | IssueProposalChangeEvent
  | TransitionPrEvent
  | RecordPrPushEvent
  | RecordQueueEvent
  | RouteMcpConfigEvent
  | WriteRepoNamesEvent
  | InstallationReposEvent
  | TwoRepoMarkEvent
  | IgnoredEvent;

/** `{ login }` on an issue/comment/discussion/PR/review actor. */
type Actor = { login: string | null } | null;

/** Minimal shape read from each webhook payload -- ids, enums, booleans and
 * timestamps only; the one free-text field (a PR body) is only ever
 * regex-scanned for a bounded digit reference. */
export interface GithubIssuePayload {
  action: string;
  issue: { number: number; title?: unknown; body?: unknown; user: Actor; author_association: string | null; state?: unknown; pull_request?: unknown; created_at?: unknown; labels?: unknown };
  /** `labeled` and `unlabeled`: the label the event is about, and who did it. */
  label?: { name?: unknown } | null;
  sender?: { login?: unknown } | null;
  repository?: unknown;
  installation?: unknown;
}
export interface GithubIssueCommentPayload {
  action: string;
  comment: { user: Actor; author_association: string | null };
  issue: { number: number; title?: unknown; body?: unknown; user?: Actor; author_association?: string | null; state?: unknown; pull_request?: unknown; created_at?: unknown; labels?: unknown };
  repository?: unknown;
  installation?: unknown;
}
export interface GithubDiscussionPayload {
  action: string;
  discussion: { number: number; title?: unknown; user: Actor; author_association?: string | null };
}
export interface GithubDiscussionCommentPayload {
  action: string;
  comment: { user: Actor };
  discussion: { number: number };
}
export interface GithubPullRequestPayload {
  action: string;
  pull_request: {
    number: number;
    body: string | null;
    created_at: string;
    merged_at: string | null;
    merged: boolean;
    user: Actor;
    author_association: string | null;
    /** CWE-863: null/differing id vs base.repo.id means a fork. */
    head: { repo: { id: number } | null; sha?: string; ref?: string };
    base: { repo: { id: number }; ref?: string };
  };
  /** D#694 B6-2: `dequeued` carries the host's reason (read as a plain code only); `sender.type` tells a person from an app. */
  reason?: unknown;
  sender?: { type?: unknown } | null;
  /** GitHub sends the repository on every delivery; only its default branch is read, to decide whether a pull request targets it. */
  repository?: { default_branch?: string };
}
export interface GithubPullRequestReviewPayload {
  action: string;
  review: { user: Actor; author_association: string | null };
}
/** `pull_request_review_comment`: read by the leak detector only (D#845 TR-10). */
export interface GithubReviewCommentPayload {
  action: string;
  comment: { id?: unknown; node_id?: unknown; body?: unknown; user?: { id?: unknown } | null };
  pull_request?: unknown;
  sender?: { id?: unknown } | null;
}
/** `check_run` / `check_suite` / `status`: read by the merge queue's trigger only (`onRepoEvent`), never by `mapEvent`. */
export interface GithubCiPayload {
  action?: string;
  sha?: string;
  check_run?: { head_sha?: string; pull_requests?: Array<{ number?: number }> };
  check_suite?: { head_sha?: string; pull_requests?: Array<{ number?: number }> };
}
export interface GithubInstallationPayload {
  action: string;
  /** Present on every `installation.*` delivery. `account.login` is the
   * single GitHub owner every repo in `repositories` shares -- a GitHub
   * App installation is always scoped to exactly one user or org. */
  installation?: { id: number; account: { login: string | null | undefined } };
  /** Present on `installation.created` (H13c-3's own fixture) and
   * `installation.deleted`; absent on `suspend`/`unsuspend`/
   * `new_permissions_accepted`. Only `id`/`name` are read. */
  repositories?: Array<{ id: number; name: string }>;
}
export interface GithubInstallationRepositoriesPayload {
  action: string;
  installation?: { id: number };
  repositories_added?: Array<{ id: number }>;
  repositories_removed?: Array<{ id: number }>;
}
/** `repository` and `repository_ruleset` deliveries: only the repository's id is read. */
export interface GithubRepositoryPayload {
  action?: string;
  repository?: { id?: number };
}
export interface GithubPushPayload {
  ref: string;
  repository: { default_branch: string };
  commits: Array<{ added: string[]; removed: string[]; modified: string[] }>;
}

export type GithubWebhookPayload =
  | GithubIssuePayload
  | GithubIssueCommentPayload
  | GithubDiscussionPayload
  | GithubDiscussionCommentPayload
  | GithubPullRequestPayload
  | GithubPullRequestReviewPayload
  | GithubInstallationPayload
  | GithubInstallationRepositoriesPayload
  | GithubPushPayload
  | GithubRepositoryPayload
  | GithubCiPayload
  | GithubReviewCommentPayload;

function trustOf(
  author: WebhookAuthor,
  allowlist: readonly string[],
  allowWritePermission: boolean,
  lookedUp?: LookedUpPermission | null,
): { trust: AuthorTrust; canCreateWork: boolean } {
  // The author's REAL repository permission, asked of GitHub for this delivery. When a lookup was wired (not undefined) its answer decides, and
  // only for the very login the payload names (a mismatch, or no answer, is no permission at all). The association is the fallback only
  // where no lookup exists.
  const fromAssociation = authorAssociationToRepoPermission(author.authorAssociation);
  let permission: RepoPermission = fromAssociation;
  if (lookedUp !== undefined) {
    permission = lookedUp !== null && !!author.login && lookedUp.login.toLowerCase() === author.login.toLowerCase() ? lookedUp.permission : 'none';
  }
  const input: ClassifyAuthorInput = {
    login: author.login,
    repoPermission: permission,
    allowlist,
    allowWritePermission,
  };
  const trust = classifyAuthor(input);
  return { trust, canCreateWork: canCreateWork({ ...input, body: '' }) };
}

/**
 * D#2 H13a body criterion 2: pure decision layer, no I/O -- exhaustively
 * fixture-tested in test/eventMapper.test.ts. applyMappedEvent (below)
 * does the actual database work, using the decision this produces.
 */
export function mapEvent(
  eventName: GithubWebhookEventName,
  payload: GithubWebhookPayload,
  input: MapEventInput,
): MappedEvent {
  const allowWritePermission = input.allowWritePermission ?? false;

  switch (eventName) {
    case 'issues': {
      const p = payload as GithubIssuePayload;
      const n = p.issue.number;
      if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) {
        return { kind: 'ignored', reason: `issue.${String(p.action).slice(0, 40)}: no usable issue number` };
      }
      if (p.action === 'closed' || p.action === 'reopened') {
        return { kind: 'issue_proposal_change', change: { change: p.action, ghNumber: n } };
      }
      if (p.action === 'edited') {
        return { kind: 'issue_proposal_change', change: { change: 'edited', ghNumber: n, title: proposalTitle(p.issue.title, n), summary: fencedIssueSummary(p.issue.body) } };
      }
      if (p.action === 'labeled' || p.action === 'unlabeled') {
        const d = productLabelDelivery('issues', p);
        if (d && isLabelPermission(input.labelSenderPermission)) {
          return { kind: 'product_label', change: d.action, ghNumber: d.ghNumber, permission: input.labelSenderPermission };
        }
      }
      if (p.action !== 'opened') {
        return { kind: 'ignored', reason: `issue.${String(p.action).slice(0, 40)}: only opened, edited, closed and reopened act` };
      }
      const { trust, canCreateWork: allowed } = trustOf(
        { login: p.issue.user?.login, authorAssociation: p.issue.author_association },
        input.allowlist,
        allowWritePermission,
        input.authorPermission,
      );
      if (!allowed) {
        // D#483 S4-d: an author without admin or maintain permission (by the permission lookup, never the association text) is a proposal.
        return { kind: 'propose_issue', ghNumber: n, title: proposalTitle(p.issue.title, n), summary: fencedIssueSummary(p.issue.body), authorLogin: p.issue.user?.login ?? null, fromPublic: hasFromPublicLabel(p.issue.labels) };
      }
      return { kind: 'create_work_item', workItemKind: 'issue', ghNumber: n, title: cleanWorkItemTitle(p.issue.title), trust, canCreateWork: allowed };
    }

    case 'discussion': {
      const p = payload as GithubDiscussionPayload;
      if (p.action !== 'created') {
        return { kind: 'ignored', reason: `discussion.${p.action}: only 'created' creates a work item in H13a` };
      }
      const { trust, canCreateWork: allowed } = trustOf(
        { login: p.discussion.user?.login, authorAssociation: p.discussion.author_association ?? null },
        input.allowlist,
        allowWritePermission,
      );
      if (!allowed) {
        return { kind: 'ignored', reason: 'discussion.created: untrusted author, H07 gate refuses work creation' };
      }
      return { kind: 'create_work_item', workItemKind: 'discussion', ghNumber: p.discussion.number, title: cleanWorkItemTitle(p.discussion.title), trust, canCreateWork: allowed };
    }

    case 'issue_comment': {
      const p = payload as GithubIssueCommentPayload;
      // Classified for completeness (H07 rule 2), but H13a makes no
      // work_items/run decision from a comment -- H15 (triage) is the
      // consumer of comment activity, not this task.
      trustOf({ login: p.comment.user?.login, authorAssociation: p.comment.author_association }, input.allowlist, allowWritePermission);
      return { kind: 'ignored', reason: 'issue_comment: informational only, no work_items mutation in H13a' };
    }

    case 'discussion_comment': {
      return { kind: 'ignored', reason: 'discussion_comment: informational only, no work_items mutation in H13a' };
    }

    case 'pull_request': {
      const p = payload as GithubPullRequestPayload;
      const { trust } = trustOf(
        { login: p.pull_request.user?.login, authorAssociation: p.pull_request.author_association },
        input.allowlist,
        allowWritePermission,
      );
      const linkedIssueNumber = extractClosesIssueNumber(p.pull_request.body);
      const prNumber = p.pull_request.number;
      const headRepoId = p.pull_request.head.repo?.id ?? null;
      const isFork = headRepoId == null || headRepoId !== p.pull_request.base.repo.id;
      const headRef = typeof p.pull_request.head.ref === 'string' ? p.pull_request.head.ref : null;
      const baseRef = p.pull_request.base.ref;
      const defaultBranch = p.repository?.default_branch;
      const baseIsDefault = landedInDefaultBranch(baseRef, defaultBranch) ?? undefined;
      if (p.action === 'opened') {
        return { kind: 'transition_pr', toStage: 'pr_opened', at: new Date(p.pull_request.created_at), prNumber, linkedIssueNumber, trust, isFork, headRef, baseIsDefault };
      }
      if (p.action === 'closed') {
        const closedAt = p.pull_request.merged_at ?? p.pull_request.created_at;
        const toStage = p.pull_request.merged ? 'merged' : 'closed_unmerged';
        const mergedHead = p.pull_request.head.sha;
        return { kind: 'transition_pr', toStage, at: new Date(closedAt), prNumber, linkedIssueNumber, trust, isFork, headRef, baseIsDefault, ...(typeof mergedHead === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(mergedHead) ? { headSha: mergedHead } : {}) };
      }
      if (p.action === 'synchronize') {
        const headSha = p.pull_request.head.sha;
        if (typeof headSha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) {
          return { kind: 'ignored', reason: 'pull_request.synchronize: no head commit id' };
        }
        return { kind: 'record_pr_push', prNumber, headSha, linkedIssueNumber, trust, isFork, headRef, baseIsDefault };
      }
      if (p.action === 'enqueued' || p.action === 'dequeued') {
        const queuedHead = p.pull_request.head.sha;
        if (typeof queuedHead !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(queuedHead)) {
          return { kind: 'ignored', reason: `pull_request.${p.action}: no head commit id` };
        }
        return { kind: 'record_queue_event', action: p.action, prNumber, headSha: queuedHead, reason: p.action === 'dequeued' ? dequeueReasonCode(p.reason) : null, actor: queueActor(p.action === 'dequeued' ? dequeueReasonCode(p.reason) : null, p.sender?.type), linkedIssueNumber, trust, isFork, headRef, baseIsDefault };
      }
      return { kind: 'ignored', reason: `pull_request.${p.action}: not opened/closed/synchronize/enqueued/dequeued, no stage change` };
    }

    case 'pull_request_review': {
      return { kind: 'ignored', reason: 'pull_request_review: native reviews never drive work_items.stage (only hosted reviewer runs do, via H14)' };
    }

    case 'installation': {
      // D#2 H13c (C27, H13c-3): installation provisioning (creating the
      // `installations` row itself) is still H06 scope. What H13a's own
      // intake now ALSO does for this event: when the delivery carries a
      // `repositories` list (installation.created; installation.deleted
      // also carries one but there is nothing useful to write from a
      // deletion), write the GitHub owner/repo-name strings the H13c
      // proxy resolver reads. `suspend`/`unsuspend`/
      // `new_permissions_accepted` carry no `repositories` field at all
      // and fall through to the same 'ignored' this case always returned.
      const p = payload as GithubInstallationPayload;
      const ownerLogin = p.installation?.account?.login;
      const repositories = p.repositories;
      if (p.action !== 'created' || !ownerLogin || !Array.isArray(repositories) || repositories.length === 0) {
        return { kind: 'ignored', reason: 'installation: no repositories list to write names for' };
      }
      if (!GH_OWNER_LOGIN_RE.test(ownerLogin)) {
        return { kind: 'ignored', reason: 'installation: owner login fails GitHub name grammar, no names written' };
      }
      const repos = repositories
        .filter((r) => typeof r?.id === 'number' && typeof r?.name === 'string' && GH_REPO_NAME_RE.test(r.name))
        .map((r) => ({ ghRepoId: r.id, name: r.name }));
      if (repos.length === 0) {
        return { kind: 'ignored', reason: 'installation: no repositories with a valid id/name to write' };
      }
      return { kind: 'write_repo_names', ownerLogin, repos };
    }

    case 'installation_repositories': {
      const p = payload as GithubInstallationRepositoriesPayload;
      const ids = (list: unknown): number[] =>
        Array.isArray(list)
          ? list.map((r) => (r as { id?: unknown } | null)?.id).filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
          : [];
      if (p.action === 'added' || p.action === 'removed') {
        return { kind: 'installation_repos', removedGhRepoIds: ids(p.repositories_removed), addedCount: ids(p.repositories_added).length, addedGhRepoIds: ids(p.repositories_added) };
      }
      return { kind: 'ignored', reason: `installation_repositories.${String(p.action).slice(0, 40)}: only added/removed act` };
    }

    case 'repository':
    case 'repository_ruleset':
    case 'branch_protection_rule':
    case 'branch_protection_configuration': {
      const id = (payload as GithubRepositoryPayload).repository?.id;
      if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return { kind: 'two_repo_mark_due', ghRepoIds: [id] };
      return { kind: 'ignored', reason: `${eventName}: no usable repository id` };
    }

    case 'push': {
      const p = payload as GithubPushPayload;
      const isDefaultBranchPush = p.ref === `refs/heads/${p.repository.default_branch}`;
      const touchesMcpJson = p.commits.some(
        (c) => c.added.includes('.mcp.json') || c.modified.includes('.mcp.json') || c.removed.includes('.mcp.json'),
      );
      if (isDefaultBranchPush && touchesMcpJson) {
        return { kind: 'route_mcp_config' };
      }
      return {
        kind: 'ignored',
        reason: isDefaultBranchPush ? 'push: default branch, but no commit touches .mcp.json' : 'push: not the default branch',
      };
    }

    case 'check_run':
    case 'check_suite':
    case 'status':
      return { kind: 'ignored', reason: `${eventName}: a CI result, a wake-up signal for the merge queue only` };

    case 'pull_request_review_comment':
      return { kind: 'ignored', reason: 'pull_request_review_comment: read by the leak detector only (D#845 TR-10), never by the mapper' };
  }
}

// ---------------------------------------------------------------------
// DB application layer. Touches Postgres through the `client` the caller
// already opened via withTenant -- this file never begins/commits/rolls
// back a transaction itself, same discipline as recordStage.ts.
// ---------------------------------------------------------------------

/** D#31 API-4's not-yet-landed shape (C26 section 3, C7) -- kept local,
 * not imported from packages/core/src/domain-events, which does not
 * exist on main yet. */
export interface DomainEvent {
  type: string;
  accountId: string;
  payload: Record<string, string | number | boolean | null>;
}
export type EmitDomainEvent = (client: PoolClient, event: DomainEvent) => Promise<void>;

/** D#47 M12's not-yet-landed shape (C26 section 3, C25 item 2). */
export interface RepoRef {
  accountId: string;
  repoId: string;
  ghRepoId: number;
  fullName: string;
}
export type SyncDefaultBranchMcpConfig = (repo: RepoRef) => Promise<void>;

export interface ApplyHooks {
  /** C7: called once, with the SAME client passed to recordStage, only
   * when recordStage returned `recorded: true`. Not wired until API-4
   * lands -- same documented-hook-point shape as
   * packages/runner/src/runStatusWriter.ts:153-156's precedent, plus the
   * addition C26 asks for: a spy test pinning the call site. */
  emitDomainEvent?: EmitDomainEvent;
  /** C25 item 2: called once for a verified default-branch push touching
   * .mcp.json. Production does not wire it until M12 lands. */
  syncDefaultBranchMcpConfig?: SyncDefaultBranchMcpConfig;
}

export interface ApplyEventCtx {
  accountId: string;
  /** S2 (fix round 1, D#2 C27): the `installations.id` of the installation
   * that sent THIS delivery, resolved by `resolveTenant` from the
   * verified `installation.id` on the webhook envelope. `write_repo_names`
   * binds its UPDATE to this, not just `(account_id, gh_repo_id)` -- an
   * account can have more than one GitHub App installation, and nothing
   * says two of them can never see the same `gh_repo_id` (S1's own
   * UNIQUE(gh_installation_id) is a different column and doesn't help
   * here either). Without this, one installation's delivery could rename
   * a repo row that actually belongs to a DIFFERENT installation under
   * the same account. */
  installationId: string;
  repoId: string;
  repo: RepoRef;
  /** X-GitHub-Delivery -- recordStage's source_ref; C18's dedup key. */
  deliveryId: string;
  hooks?: ApplyHooks;
  /**
   * D#893: true when the account's `pipeline` surface is off. The delivery then writes nothing for the pipeline (work items, proposals, stage moves,
   * push and queue facts); the engine's own pull-request watches (setup, engine update, twin) still run. Absent means on, so a direct caller keeps its behaviour;
   * `handleGithubWebhookEvent` always sets it from the account's surfaces, which fail closed.
   */
  pipelineOff?: boolean;
}

/** The mapped kinds that only the pipeline uses. `transition_pr` is split inside its own case, because the setup, update and twin watches share it. */
const PIPELINE_ONLY_KINDS: ReadonlySet<MappedEvent['kind']> = new Set(['create_work_item', 'propose_issue', 'product_label', 'issue_proposal_change', 'record_pr_push', 'record_queue_event']);

export type ApplyResult =
  | { applied: 'created'; workItemId: string }
  | { applied: 'transitioned'; workItemId: string; recorded: boolean }
  | { applied: 'proposed'; created: boolean; ownerMoved?: true }
  | { applied: 'proposal_owner_changed'; to: 'product' | 'internal_loop'; count: number }
  | { applied: 'proposal_rate_limited' }
  | { applied: 'proposal_changed'; count: number }
  | { applied: 'pr_push_recorded'; workItemId: string; recorded: boolean }
  | { applied: 'setup_install_pr_closed'; outcome: 'finished' | 'failed' | 'recorded' }
  | { applied: 'engine_update_pr_closed'; outcome: 'finished' | 'failed' | 'recorded'; /** The tenant the update belongs to, so a merge can issue its restart in the same request (bug 54). */ accountId: string; repoId: string }
  | { applied: 'twin_publish_pr_closed'; outcome: 'merged' | 'closed'; /** A close unmerged: the commit the twin had recorded for the publish branch, read before the definer cleared it, so the caller can delete the branch while it still holds that commit. */ publishHead?: string; branch?: string }
  | { applied: 'twin_sync_pr_closed'; outcome: 'merged' | 'closed' }
  | { applied: 'queue_event_recorded'; workItemId: string; recorded: boolean }
  | { applied: 'mcp_config_routed' }
  | { applied: 'repo_names_written'; count: number }
  | { applied: 'repos_detached'; count: number; installationId: string; syncRequested: boolean }
  | { applied: 'two_repo_marked'; count: number }
  | { applied: 'skipped'; reason: string };

/** D#845 TR-1: `twin_two_repo_mark_due` per repository id (migration 1167). It marks only twins already in two-repo mode and never reads GitHub; returns how many twins it marked. */
async function markTwoRepoDue(client: PoolClient, ghRepoIds: number[]): Promise<number> {
  let marked = 0;
  for (const id of new Set(ghRepoIds)) {
    const { rows } = await client.query<{ o_count: number }>('SELECT o_count FROM twin_two_repo_mark_due($1::bigint)', [id]);
    marked += rows[0]?.o_count ?? 0;
  }
  return marked;
}

const PR_URL_BASE = 'https://github.com';
/** D#31 resolved disagreement 8's own pattern: a repo.full_name that
 * fails this is omitted from any emitted event payload. */
const REPO_FULL_NAME_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

/** An enqueue delivery the arm's key already holds, after a hold had recorded something about that arm (packages/worker holdDisarm.ts). One row per delivery. */
async function recordQueuedAgain(client: PoolClient, accountId: string, workItemId: string, at: { deliveryId: string; headSha: string; prNumber: number }): Promise<void> {
  const { rows } = await client.query(
    `SELECT 1 FROM work_item_driver_events s WHERE s.account_id = $1 AND s.work_item_id = $2
        AND ((s.kind = 'platform_check' AND s.code = ANY($3)) OR (s.kind = 'merge_dequeued' AND s.code = $4))
        AND s.seq > COALESCE((SELECT max(e.seq) FROM work_item_driver_events e WHERE e.account_id = $1 AND e.work_item_id = $2 AND e.kind = 'merge_enqueued'), 0) LIMIT 1`,
    [accountId, workItemId, Object.values(HOLD_SEEN), PLATFORM_HOLD_CODE],
  );
  if (rows.length === 0) return;
  await recordDriverEvent(client, accountId, { workItemId, kind: 'platform_check', dedupeKey: `hold:queued_again:${at.deliveryId}`, code: HOLD_SEEN.queuedAgain, headSha: at.headSha, prNumber: at.prNumber });
}

/** D#694 B6-2: the newest `merge_enqueued` fact of an item: the head the gate (or a person) sent to the host's queue, and the entry GitHub named for it (null when it named none). */
async function latestEnqueue(client: PoolClient, accountId: string, workItemId: string): Promise<{ headSha: string | null; queueEntryId: string | null; dedupeKey: string } | null> {
  const { rows } = await client.query<{ head_sha: string | null; queue_entry_id: string | null; dedupe_key: string }>(
    `SELECT head_sha, queue_entry_id, dedupe_key FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' ORDER BY seq DESC LIMIT 1`,
    [accountId, workItemId],
  );
  return rows[0] ? { headSha: rows[0].head_sha, queueEntryId: rows[0].queue_entry_id, dedupeKey: rows[0].dedupe_key } : null;
}

/**
 * D#694 B6-2: a merge of an item that has a `merge_enqueued` fact is the host's queue (or its auto-merge) merging it: `merged_via_queue` is recorded once per pull request and head. The
 * head GitHub merged must be the head that was sent to the queue (`enqueuedHead`: on a paired item the public one); a difference (or a merge whose head the delivery does not state) is recorded as `escalated` (`merged_head_differs`) and raised to
 * the error reporter, and never undone, because GitHub has merged. A merge with no `merge_enqueued` fact (a person, the direct path) records nothing here.
 */
async function recordQueueMerge(client: PoolClient, accountId: string, workItemId: string, mapped: TransitionPrEvent): Promise<void> {
  const sent = await latestEnqueue(client, accountId, workItemId);
  if (sent === null || sent.headSha === null) return;
  const merged = mapped.headSha ?? null;
  await recordDriverEvent(client, accountId, {
    workItemId,
    kind: 'merged_via_queue',
    dedupeKey: `mergedq:${mapped.prNumber}:${merged ?? sent.headSha}`,
    headSha: merged ?? sent.headSha,
    prNumber: mapped.prNumber,
    ...(sent.queueEntryId !== null ? { queueEntryId: sent.queueEntryId } : {}),
  });
  // D#7 DW-R4: the receipt for a merge the gate sent to the host's queue (a merge with no `merge_enqueued` fact, a person's, returned above). The dial is the one the gate read
  // when it enqueued. An enqueue the gate did not decide (a person pressed GitHub's own "Merge when ready", or another tool enqueued; the fact above is only this delivery's)
  // gets no receipt: `recordMergeReceiptOn` answers `not_policy` when no gate fact of ours stands at that head. A failed write never fails this delivery (savepoint, reported).
  await recordMergeReceiptOn(client, { accountId, workItemId, eventHead: merged ?? sent.headSha, reviewHeads: [merged ?? sent.headSha, sent.headSha], outcome: 'merged', decidedBy: { kind: 'merge_enqueued', head: sent.headSha } });
  if (merged === enqueuedHead(sent.dedupeKey, sent.headSha)) return;
  const { recorded } = await recordDriverEvent(client, accountId, {
    workItemId,
    kind: 'escalated',
    dedupeKey: `merged_head_differs:${mapped.prNumber}:${merged ?? 'unstated'}`,
    code: 'merged_head_differs',
    ...(merged !== null ? { headSha: merged } : {}),
    prNumber: mapped.prNumber,
  });
  if (recorded) reportError(new Error('merged head differs from the head the merge gate sent to the merge queue'), { stage: 'github.merged_head_differs' });
}

/** Looks up the work_items row that carries a GitHub number in a repo --
 * the linkage a pull_request event transitions. Never creates a row: an
 * unlinked/unmatched PR is a safe no-op (see TransitionPrEvent).
 *
 * D#483 P1: matched on the NUMBER, not on the kind. The pipeline's root for an issue carries the issue's number but its
 * own kind (feature, bug, ...), not 'issue', and the webhook's own row for that issue is closed as superseded. Issues,
 * pull requests and Discussions share one number space per repo, so a number names at most one thing there. When more
 * than one work item carries it, the OPEN one wins (stage <> 'closed'), then the newest, so a PR that says "Closes #N"
 * moves the live card and never the retired one. */
async function findLinkedWorkItem(
  client: PoolClient,
  accountId: string,
  repoId: string,
  ghNumber: number,
): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM work_items WHERE account_id = $1 AND repo_id = $2 AND gh_number = $3
      ORDER BY (stage = 'closed') ASC, created_at DESC, id DESC LIMIT 1`,
    [accountId, repoId, ghNumber],
  );
  return rows[0]?.id ?? null;
}

/**
 * D#483 P1: the work item whose runner run opened this pull request, or null.
 *
 * The cloud opens a runner run's pull request itself, with fixed text and no "Closes #N" line, and records the number it opened on the run's own
 * verdict event (`viaRunnerDone`, `prNumber`, written in the transaction that finishes the run). That record is the platform's own binding of the
 * number to the item, so a close or merge of such a pull request moves its item whatever the body says. It is the ONLY binding read here: the number
 * must be one a succeeded runner executor run of an item in THIS repository recorded, so a pull request from anyone else (a number no run recorded)
 * finds nothing and stays a no-op. Nothing the pull request itself says, its author, its body or its branch, takes part. When more than one item
 * carries the number the open one wins, then the newest, as findLinkedWorkItem does.
 */
async function findRunnerOpenedPrItem(client: PoolClient, accountId: string, repoId: string, prNumber: number): Promise<string | null> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  const { rows } = await client.query<{ id: string }>(
    `SELECT w.id
       FROM work_items w
       JOIN agent_runs r ON r.account_id = w.account_id AND r.work_item_id = w.id AND r.runtime = 'runner' AND r.role = 'executor'
       JOIN run_events e ON e.account_id = r.account_id AND e.run_id = r.id AND e.kind = 'run.status_changed'
                        AND e.payload->>'viaRunnerDone' = 'true' AND e.payload->>'to' = 'succeeded' AND e.payload->>'prNumber' = $3::text
      WHERE w.account_id = $1 AND w.repo_id = $2
      ORDER BY (w.stage = 'closed') ASC, w.created_at DESC, w.id DESC LIMIT 1`,
    [accountId, repoId, String(prNumber)],
  );
  return rows[0]?.id ?? null;
}

/**
 * D#598: the item whose PUBLIC pull request this is, for a repository paired with a public code repository. The platform recorded the pull request it
 * opened on the paired repository (`plane_pushes`: the repository, the pull request number, the public branch `fx/p-<id>`); that record is the binding, as
 * a runner's done is for its own. The pull request must be on exactly that repository (the delivery's own full name, compared without case), carry exactly that
 * number, and come from exactly that branch, so a pull request of anyone else, a same-number pull request on another repository and a branch of the same
 * name elsewhere find nothing. The pull request body takes no part. Newest item first when more than one carries the record (a re-opened item).
 * A planned PR child is never found here: its code-plane pull request maps only through `findPairedChildCodePullRequest`, which also needs the run's own binding.
 */
async function findPublicPullRequestItem(client: PoolClient, accountId: string, repoFullName: string, prNumber: number, headRef: string | null): Promise<string | null> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || headRef === null || !REPO_FULL_NAME_RE.test(repoFullName)) return null;
  const { rows } = await client.query<{ id: string }>(
    `SELECT w.id
       FROM plane_pushes p JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id
      WHERE p.account_id = $1 AND lower(p.code_repo) = lower($2) AND p.pr_number = $3 AND p.branch = $4
        AND w.planned_pr_key IS NULL
      ORDER BY (w.stage = 'closed') ASC, w.created_at DESC, w.id DESC LIMIT 1`,
    [accountId, repoFullName, prNumber, headRef],
  );
  return rows[0]?.id ?? null;
}

const unlinkedReason = (linkedIssueNumber: number | null): string =>
  linkedIssueNumber == null
    ? 'pull_request: no Closes/Fixes/Resolves #N reference in body, and no run recorded this pull request'
    : `pull_request: no work item linked to issue #${linkedIssueNumber}`;

/**
 * A planned PR child's branch: `fx/<parent#>-<key>`, or (SANDBOX-RERUN-BRANCH-a) a sandbox rebuild's `fx/<run id>-g1`. Nothing else is ever looked up as a child's. The run shape only gets this far: the lookups
 * below find the child by the branch a run of it recorded itself (`child.binding`), and the writer records a run-shaped branch only as that run's own, so a run-shaped name no run of the child recorded finds no child.
 */
const CHILD_BRANCH_RE = /^fx\/(?:[0-9]{1,12}-[a-z0-9-]{1,32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-g1)$/;

/**
 * D#483 S5-b2c-4 (R9): the planned PR child whose PUBLIC pull request this is, or null. A paired child's pull request is on the code plane: it maps only when the child's executor run holds the
 * binding the publish step wrote after the hosted side confirmed the pull request (`child.binding_pr`, `plane: "code"`, the code repository and the number) AND the child's own `plane_pushes`
 * row says the same repository, the same number and the same public branch. A row of the parent or of a sibling, a number in another repository and a branch of another name find nothing.
 * The delivery's own repository is compared without case. Nothing in the pull request but those three facts takes part.
 */
async function findPairedChildCodePullRequest(client: PoolClient, accountId: string, repoFullName: string, prNumber: number, headRef: string | null): Promise<string | null> {
  if (headRef === null || !Number.isSafeInteger(prNumber) || prNumber <= 0 || !REPO_FULL_NAME_RE.test(repoFullName)) return null;
  const { rows } = await client.query<{ id: string }>(
    `SELECT w.id
       FROM plane_pushes p
       JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id AND w.planned_pr_key IS NOT NULL
       JOIN agent_runs r ON r.account_id = w.account_id AND r.work_item_id = w.id AND r.role = 'executor'
       JOIN run_events n ON n.account_id = r.account_id AND n.run_id = r.id AND n.kind = $5
                        AND n.payload->>'plane' = 'code' AND lower(n.payload->>'codeRepo') = lower($2)
                        AND n.payload->>'prNumber' = $6::text AND n.payload->>'branch' = $4
      WHERE p.account_id = $1 AND lower(p.code_repo) = lower($2) AND p.pr_number = $3 AND p.branch = $4
      ORDER BY (w.stage = 'closed') ASC, r.created_at DESC, r.id DESC LIMIT 1`,
    [accountId, repoFullName, prNumber, headRef, CHILD_BINDING_PR_KIND, String(prNumber)],
  );
  return rows[0]?.id ?? null;
}

/** The run event a paired item's executor run carries once its private pull request is open (`{ outcome, pr }`, written by the publish step; packages/worker planePublish.ts `PRIVATE_PR_MARKER`). */
const PRIVATE_PR_MARKER_KIND = 'plane.private_pr';

/**
 * D#483 S5-b2c-4 (R9): the paired planned PR child whose PRIVATE draft pull request this is, or null. Only the run's marker maps it: the child's executor run wrote `plane.private_pr` with exactly
 * this number, in THIS repository, and recorded exactly this head branch (`child.binding`). The head must be in the base repository (the caller refuses a fork before this). Before the marker exists
 * nothing maps, whatever the branch is called.
 */
async function findPairedChildPrivatePullRequest(client: PoolClient, accountId: string, repoId: string, prNumber: number, headRef: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT w.id
       FROM work_items w
       JOIN agent_runs r ON r.account_id = w.account_id AND r.work_item_id = w.id AND r.role = 'executor'
       JOIN run_events m ON m.account_id = r.account_id AND m.run_id = r.id AND m.kind = $5 AND m.payload->>'pr' = $3::text
       JOIN run_events b ON b.account_id = r.account_id AND b.run_id = r.id AND b.kind = $6 AND b.payload->>'branch' = $4
      WHERE w.account_id = $1 AND w.repo_id = $2 AND w.planned_pr_key IS NOT NULL
        AND EXISTS (SELECT 1 FROM plane_pushes pp WHERE pp.account_id = w.account_id AND pp.work_item_id = w.id)
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    [accountId, repoId, String(prNumber), headRef, PRIVATE_PR_MARKER_KIND, CHILD_BINDING_KIND],
  );
  return rows[0]?.id ?? null;
}

/**
 * D#483 S5-b2c-2 (R1): the planned PR child whose executor run recorded this pull request, or null. Looked up FIRST on open, push, close and merge, so a child's pull request
 * never moves its parent (its body names the parent's issue without a closing keyword, and the parent is never found by it).
 *
 *   - Recorded: a run of a child in THIS repository recorded exactly this number AND exactly this branch (`child.binding_pr`). Only the recorded number maps after that.
 *   - Not recorded yet (the opened delivery can arrive before the run ends): the child's newest run that recorded exactly this branch and no number maps, only for a pull request
 *     whose head repository is the base repository and whose author is trusted. That first match records the number, once.
 *
 * A fork's pull request of the same branch name, a second pull request on a branch whose number is set, a pull request of the same number in another repository (the lookup is by
 * the delivery's own repository) and a pull request with only a body link to the parent find no child.
 */
async function findChildPullRequestItem(client: PoolClient, accountId: string, repoId: string, repoFullName: string, prNumber: number, headRef: string | null, from: { isFork: boolean; trusted: boolean; baseIsDefault: boolean }): Promise<string | null> {
  if (from.isFork || headRef === null || !Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  // D#483 S5-b2c-4: a PAIRED child's pull requests are the code plane's (binding plus its push row) and its private draft (the run's marker). Neither is found by the branch-only rules below.
  const onCodePlane = await findPairedChildCodePullRequest(client, accountId, repoFullName, prNumber, headRef);
  if (onCodePlane) return onCodePlane;
  if (!CHILD_BRANCH_RE.test(headRef)) return null;
  const marked = await findPairedChildPrivatePullRequest(client, accountId, repoId, prNumber, headRef);
  if (marked) return marked;
  return findItemByRecordedBranch(client, accountId, repoId, prNumber, headRef, from, PLANNED_CHILD_ITEMS);
}

/** The two kinds of item whose pull request is found by the branch its run recorded, because its body closes no issue of its own. Fixed SQL, never built from input. */
const PLANNED_CHILD_ITEMS = 'w.planned_pr_key IS NOT NULL';
const ISSUELESS_ITEMS = 'w.planned_pr_key IS NULL AND w.gh_number IS NULL';

/**
 * The item with no issue whose executor run recorded this pull request's branch, or null. The same rules as a planned child's: the recorded number maps, else a trusted
 * author's pull request into the default branch, from the repository itself, binds it once. It is an ordinary item in every other way, so it is not treated as a child.
 */
async function findIssuelessPullRequestItem(client: PoolClient, accountId: string, repoId: string, prNumber: number, headRef: string | null, from: { isFork: boolean; trusted: boolean; baseIsDefault: boolean }): Promise<string | null> {
  if (from.isFork || headRef === null || !Number.isSafeInteger(prNumber) || prNumber <= 0 || !CHILD_BRANCH_RE.test(headRef)) return null;
  return findItemByRecordedBranch(client, accountId, repoId, prNumber, headRef, from, ISSUELESS_ITEMS);
}

async function findItemByRecordedBranch(client: PoolClient, accountId: string, repoId: string, prNumber: number, headRef: string, from: { trusted: boolean; baseIsDefault: boolean }, items: typeof PLANNED_CHILD_ITEMS | typeof ISSUELESS_ITEMS): Promise<string | null> {
  const recorded = await client.query<{ id: string }>(
    `SELECT w.id
       FROM work_items w
       JOIN agent_runs r ON r.account_id = w.account_id AND r.work_item_id = w.id AND r.role = 'executor'
       JOIN run_events n ON n.account_id = r.account_id AND n.run_id = r.id AND n.kind = $5
                        AND n.payload->>'prNumber' = $3::text AND n.payload->>'branch' = $4 AND COALESCE(n.payload->>'plane', 'private') <> 'code'
      WHERE w.account_id = $1 AND w.repo_id = $2 AND ${items}
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    [accountId, repoId, String(prNumber), headRef, CHILD_BINDING_PR_KIND],
  );
  if (recorded.rows[0]) return recorded.rows[0].id;
  // Binding a number the first time needs a trusted author AND a pull request into the repository's default branch: a same-head pull request into another base is not the child's.
  if (!from.trusted || !from.baseIsDefault) return null;
  const open = await client.query<{ id: string; run_id: string }>(
    `SELECT w.id, r.id AS run_id
       FROM work_items w
       JOIN agent_runs r ON r.account_id = w.account_id AND r.work_item_id = w.id AND r.role = 'executor'
       JOIN run_events b ON b.account_id = r.account_id AND b.run_id = r.id AND b.kind = $4 AND b.payload->>'branch' = $3
      WHERE w.account_id = $1 AND w.repo_id = $2 AND ${items}
        AND NOT EXISTS (SELECT 1 FROM run_events n WHERE n.account_id = r.account_id AND n.run_id = r.id AND n.kind = $5)
        AND NOT EXISTS (SELECT 1 FROM plane_pushes pp WHERE pp.account_id = w.account_id AND pp.work_item_id = w.id)
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    [accountId, repoId, headRef, CHILD_BINDING_KIND, CHILD_BINDING_PR_KIND],
  );
  const row = open.rows[0];
  if (!row) return null;
  await recordChildPullRequest(client, accountId, row.run_id, headRef, prNumber);
  return row.id;
}

/** The item a pull request event acts on: the one a runner run recorded this pull request for, else the one its body closes. Null when neither names one. */
async function findPullRequestItem(
  client: PoolClient,
  accountId: string,
  repoId: string,
  prNumber: number,
  linkedIssueNumber: number | null,
  publicPr?: { repoFullName: string; headRef: string | null },
): Promise<string | null> {
  const recorded = await findRunnerOpenedPrItem(client, accountId, repoId, prNumber);
  if (recorded) return recorded;
  const onPaired = publicPr ? await findPublicPullRequestItem(client, accountId, publicPr.repoFullName, prNumber, publicPr.headRef) : null;
  if (onPaired) return onPaired;
  return findBodyLinkedItem(client, accountId, repoId, linkedIssueNumber);
}

/** The item a pull request body closes ("Closes #N"), or null when it names none. */
async function findBodyLinkedItem(client: PoolClient, accountId: string, repoId: string, linkedIssueNumber: number | null): Promise<string | null> {
  return linkedIssueNumber == null ? null : findLinkedWorkItem(client, accountId, repoId, linkedIssueNumber);
}

/**
 * D#2 H13a body criterion 2 (INSERT), C18 (recordStage), C7 and C25 item
 * 2 (hook points), all in one place -- the orchestration a verified
 * webhook's transaction runs, given the pure decision mapEvent produced.
 */
export async function applyMappedEvent(client: PoolClient, ctx: ApplyEventCtx, mapped: MappedEvent): Promise<ApplyResult> {
  if (ctx.pipelineOff === true && PIPELINE_ONLY_KINDS.has(mapped.kind)) return { applied: 'skipped', reason: 'surface_off' };
  switch (mapped.kind) {
    case 'ignored':
      return { applied: 'skipped', reason: mapped.reason };

    case 'create_work_item': {
      // Idempotent against redelivery: work_items has no UNIQUE
      // constraint on (repo_id, kind, gh_number), so this existence
      // check is H13a's own dedup for the creation path (a repeat is a
      // no-op, not an error).
      // The check and the insert sit under one per-issue lock, so two deliveries for the same issue (an `opened` and a recovery
      // from an `edited`, or the reconciler's import) cannot both pass the check.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`work_item_intake:${ctx.repoId}:${mapped.ghNumber}`]);
      const existing = await findLinkedWorkItem(client, ctx.accountId, ctx.repoId, mapped.ghNumber);
      if (existing) {
        return { applied: 'created', workItemId: existing };
      }
      // CWE-1188: derived from mapEvent's own trust decision, never a caller-suppliable default that could fail open.
      const provenance: Provenance = mapped.trust === 'trusted' ? 'internal' : 'external';
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO work_items (account_id, repo_id, kind, gh_number, provenance, title) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [ctx.accountId, ctx.repoId, mapped.workItemKind, mapped.ghNumber, provenance, mapped.title],
      );
      return { applied: 'created', workItemId: rows[0]!.id };
    }

    case 'propose_issue': {
      // Never reached without an owner: the delivery resolves it (a read of the repository) or ignores the event.
      if (!mapped.owner) return { applied: 'skipped', reason: 'issue.opened: owner process unknown, left for the next discovery' };
      const out: ProposeOutcome = await proposeFromIssue(client, ctx.accountId, ctx.repoId, { ghNumber: mapped.ghNumber, title: mapped.title, summary: mapped.summary, owner: mapped.owner, origin: mapped.origin });
      if (out.outcome === 'proposal_rate_limited') return { applied: 'proposal_rate_limited' };
      // A proposal that already existed (an `opened` that landed first) keeps its owner on conflict; the label's hand-over still applies to it.
      const moved = mapped.labelPermission && !out.created ? await setProposalOwnerFromLabel(client, ctx.repoId, mapped.ghNumber, 'product', mapped.labelPermission) : false;
      return { applied: 'proposed', created: out.created, ...(moved ? { ownerMoved: true as const } : {}) };
    }

    case 'product_label': {
      const to = mapped.change === 'labeled' ? 'product' : 'internal_loop';
      const moved = await setProposalOwnerFromLabel(client, ctx.repoId, mapped.ghNumber, to, mapped.permission);
      return { applied: 'proposal_owner_changed', to, count: moved ? 1 : 0 };
    }

    case 'issue_proposal_change':
      return { applied: 'proposal_changed', count: await applyIssueChange(client, ctx.repoId, mapped.change) };

    case 'transition_pr': {
      // CWE-863: a fork PR from an untrusted author must never drive a stage transition.
      if (mapped.isFork && mapped.trust !== 'trusted') {
        return { applied: 'skipped', reason: 'pull_request: fork or untrusted head repo, no stage transition' };
      }
      // D#845 ON-8f2b (Ruling 83): the watch on a project setup's install pull request. A close or merge of a pull request from the engine's install branch, in this repository, from this repository's own
      // branch (never a fork), into the default branch, is the setup's own business when the setup has such a pull request (or is just about to record one); the definer checks the branch against the setup's
      // own job. A pull request it does not know goes on as any other, so a branch of that name that is not ours still takes the ordinary path.
      if ((mapped.toStage === 'merged' || mapped.toStage === 'closed_unmerged') && !mapped.isFork && mapped.baseIsDefault === true && typeof mapped.headRef === 'string' && SETUP_INSTALL_BRANCH.test(mapped.headRef)) {
        const { rows } = await client.query<{ r: string }>('SELECT setup_install_pr_closed($1::uuid, $2::int, $3::boolean, $4) AS r', [ctx.repoId, mapped.prNumber, mapped.toStage === 'merged', mapped.headRef]);
        const outcome = rows[0]?.r;
        if (outcome === 'finished' || outcome === 'failed' || outcome === 'recorded') return { applied: 'setup_install_pr_closed', outcome };
      }
      // D#845 ON-15c: the same watch for an engine update's pull request; the definer holds the branch to the update's own version and the number to the update's own record.
      if ((mapped.toStage === 'merged' || mapped.toStage === 'closed_unmerged') && !mapped.isFork && mapped.baseIsDefault === true && typeof mapped.headRef === 'string' && ENGINE_UPDATE_BRANCH.test(mapped.headRef)) {
        const { rows } = await client.query<{ r: string }>('SELECT engine_update_pr_closed($1::uuid, $2::int, $3::boolean, $4) AS r', [ctx.repoId, mapped.prNumber, mapped.toStage === 'merged', mapped.headRef]);
        const outcome = rows[0]?.r;
        if (outcome === 'finished' || outcome === 'failed' || outcome === 'recorded') return { applied: 'engine_update_pr_closed', outcome, accountId: ctx.accountId, repoId: ctx.repoId };
      }
      // D#845 ON-27c2: the watch on a private twin's publish pull request, on the PUBLIC repository (the twin's public repo is this repository). A close or merge of a pull request from the publish branch (the merged head commit goes with it: the anchor is the job that pushed it), in this repository, from this
      // repository's own branch (never a fork), into the default branch: the definer checks the branch against the twin's own publish job and the number against the one it recorded. A pull request it does not know goes on as any other.
      if ((mapped.toStage === 'merged' || mapped.toStage === 'closed_unmerged') && !mapped.isFork && mapped.baseIsDefault === true && typeof mapped.headRef === 'string' && TWIN_PUBLISH_BRANCH.test(mapped.headRef)) {
        // A close unmerged clears the twin's recorded head (the only record of what the branch held), so it is read first; the branch is deleted after the delivery commits (see `deleteTwinPublishBranch`).
        let recorded: string | null = null;
        if (mapped.toStage === 'closed_unmerged') {
          const head = await client.query<{ publish_head: string | null }>('SELECT publish_head FROM repo_twins WHERE account_id = $1 AND public_repo_id = $2 AND state <> \'removed\' AND publish_head IS NOT NULL', [ctx.accountId, ctx.repoId]);
          const h = head.rows[0]?.publish_head;
          if (typeof h === 'string' && /^[0-9a-f]{40}$/.test(h) && h.startsWith(mapped.headRef.slice('fx/publish-'.length))) recorded = h;
        }
        const { rows } = await client.query<{ r: string }>('SELECT twin_publish_pr_closed($1::uuid, $2::int, $3::boolean, $4, $5) AS r', [ctx.repoId, mapped.prNumber, mapped.toStage === 'merged', mapped.headRef, mapped.headSha ?? null]);
        const outcome = rows[0]?.r;
        if (outcome === 'closed' && recorded !== null) return { applied: 'twin_publish_pr_closed', outcome, publishHead: recorded, branch: mapped.headRef };
        if (outcome === 'merged' || outcome === 'closed') return { applied: 'twin_publish_pr_closed', outcome };
      }
      // D#845 ON-27d3: the same watch for a private twin's SYNC pull request, on the PRIVATE repository (the twin's private repo is this repository): a merge moves `synced_public_sha`, a close unmerged refuses a ready twin.
      if ((mapped.toStage === 'merged' || mapped.toStage === 'closed_unmerged') && !mapped.isFork && mapped.baseIsDefault === true && typeof mapped.headRef === 'string' && TWIN_SYNC_BRANCH.test(mapped.headRef)) {
        const { rows } = await client.query<{ r: string }>('SELECT twin_sync_pr_closed($1::uuid, $2::int, $3::boolean, $4) AS r', [ctx.repoId, mapped.prNumber, mapped.toStage === 'merged', mapped.headRef]);
        const outcome = rows[0]?.r;
        if (outcome === 'merged' || outcome === 'closed') return { applied: 'twin_sync_pr_closed', outcome };
      }
      // D#893: everything above is shared (setup, engine update, twin); from here the delivery is the pipeline's stage move.
      if (ctx.pipelineOff === true) return { applied: 'skipped', reason: 'surface_off' };
      // D#483 P1: a close or merge also finds the item a runner run opened this pull request for (its body carries no "Closes #N"). An open or a push never does: those keep the body link.
      const closing = mapped.toStage === 'merged' || mapped.toStage === 'closed_unmerged';
      // D#483 S5-b2c-2: a planned PR child's own pull request is found first, on every action; it never falls through to the parent's issue.
      const child = await findChildPullRequestItem(client, ctx.accountId, ctx.repoId, ctx.repo.fullName, mapped.prNumber, mapped.headRef ?? null, { isFork: mapped.isFork, trusted: mapped.trust === 'trusted', baseIsDefault: mapped.baseIsDefault === true });
      const own = child ?? (await findIssuelessPullRequestItem(client, ctx.accountId, ctx.repoId, mapped.prNumber, mapped.headRef ?? null, { isFork: mapped.isFork, trusted: mapped.trust === 'trusted', baseIsDefault: mapped.baseIsDefault === true }));
      const workItemId = own ? own : closing ? await findPullRequestItem(client, ctx.accountId, ctx.repoId, mapped.prNumber, mapped.linkedIssueNumber, { repoFullName: ctx.repo.fullName, headRef: mapped.headRef ?? null }) : await findBodyLinkedItem(client, ctx.accountId, ctx.repoId, mapped.linkedIssueNumber);
      if (!workItemId) return { applied: 'skipped', reason: unlinkedReason(mapped.linkedIssueNumber) };
      // D#7 DP7-2d: a close a reversal made is the worker's to record (it moves the item to Needs a person and files Build again), whether this
      // delivery lands before that move or after it. Read under the same tenant; a running row stops holding after a fixed time.
      if (mapped.toStage === 'closed_unmerged' && !child && (await reversalHoldsClose(client, workItemId, mapped.prNumber))) {
        return { applied: 'skipped', reason: 'pull_request.closed: closed by a reversal, which records the move itself' };
      }
      // D#6 CHECKFIX-SUCCESS-AS-FAILED: a close the cloud made itself for a run its scope check refused is not a person's decision. The run's recorded refusal (written before the close) leaves the
      // item at In progress, and the driver moves it to Needs a person with the scope result named. A close of any other pull request, a person's included, is recorded as before.
      // The hold names the repository the delivery came from and that repository's own number: the private pull request, or its public copy on a paired repository (both are the cloud's own closes).
      if (mapped.toStage === 'closed_unmerged' && (await scopeRefusalHoldsClose(client, workItemId, ctx.repo.fullName, mapped.prNumber))) {
        return { applied: 'skipped', reason: 'pull_request.closed: closed by the cloud after its scope check refused the run, which records the move itself' };
      }

      // D#6 CHECKFIX-SUCCESS-AS-FAILED: the opened delivery of a pull request the cloud has already refused (its scope check ended the run and the refusal is recorded) can arrive after the driver moved the
      // item to Needs a person; it must not put the item back at PR opened for a pull request that is closed. The driver moves the item itself, from wherever it is.
      if (mapped.toStage === 'pr_opened' && (await scopeRefusalHoldsClose(client, workItemId, ctx.repo.fullName, mapped.prNumber))) {
        return { applied: 'skipped', reason: 'pull_request.opened: the cloud already refused this pull request (scope check), which records the move itself' };
      }

      // A merge whose branch the delivery does not say is not recorded: the item stays at its pull-request stage and the stale pull-request read records it with the branch.
      if (mapped.toStage === 'merged' && mapped.baseIsDefault === undefined) return { applied: 'skipped', reason: 'pull_request.closed: the merged-into branch is not stated' };

      // The push record learns of a public merge here, whoever pressed Merge (the app, a person or a merge queue): every one of them sends this delivery. Written
      // before the stage move, so that a read that moved the item first does not lose it.
      if (mapped.toStage === 'merged' && !mapped.isFork && typeof mapped.headRef === 'string') {
        await recordPublicMerge(client, { accountId: ctx.accountId, workItemId, codeRepo: ctx.repo.fullName, prNumber: mapped.prNumber, branch: mapped.headRef, intoDefault: mapped.baseIsDefault === true });
      }

      // D#598: a stacked item merged into a branch other than the default one has not reached main.
      if (mapped.toStage === 'merged' && mapped.baseIsDefault === false && (await recordStackedMergeOffMain(client, { workItemId, prNumber: mapped.prNumber, at: mapped.at, source: 'webhook', sourceRef: ctx.deliveryId }))) {
        return { applied: 'transitioned', workItemId, recorded: true };
      }

      let result;
      try {
        result = await recordStage(client, {
          workItemId,
          toStage: mapped.toStage,
          at: mapped.at,
          source: 'webhook',
          sourceRef: ctx.deliveryId,
          ...(mapped.toStage === 'merged' ? { intoDefault: mapped.baseIsDefault === true } : {}),
        });
      } catch (err) {
        // A pull_request.opened that arrives after the item is already at a pull-request stage (the stage driver's
        // "Check the build" moved it first) is an idempotent no-op, not a failed delivery. recordStage refuses the
        // transition BEFORE writing anything (its only statement so far is the row lock), so the transaction is intact.
        if (
          err instanceof IllegalStageTransitionError &&
          mapped.toStage === 'pr_opened' &&
          (err.from === 'pr_opened' || err.from === 'changes_requested' || err.from === 'review_passed')
        ) {
          return { applied: 'transitioned', workItemId, recorded: false };
        }

        // D#598: the same for a close or a merge that arrives after the item is already at that very stage (the worker read the pull request's state
        // back from GitHub when this delivery was late or lost, packages/worker prSlotReconcile.ts, and recorded the same move). Also refused before
        // anything is written, so it is a no-op and not a failed delivery.
        // A planned PR child that a person closed: its pull request's later merge or close leaves it closed (the platform never touches the pull request).
        if (err instanceof IllegalStageTransitionError && child !== null && err.from === 'closed') {
          return { applied: 'transitioned', workItemId, recorded: false };
        }
        if (err instanceof IllegalStageTransitionError && (mapped.toStage === 'merged' || mapped.toStage === 'closed_unmerged') && err.from === mapped.toStage) {
          // The item may already be merged by a read that beat this delivery: the queue's merge is still recorded (one row, keyed on the pull request and head).
          if (mapped.toStage === 'merged') await recordQueueMerge(client, ctx.accountId, workItemId, mapped);
          return { applied: 'transitioned', workItemId, recorded: false };
        }
        // A paired item merges by its public pull request, and the platform then closes the private one: that close, from the private repository, is nothing new.
        if (err instanceof IllegalStageTransitionError && mapped.toStage === 'closed_unmerged' && err.from === 'merged') {
          const { rowCount } = await client.query(`SELECT 1 FROM plane_pushes WHERE account_id = $1 AND work_item_id = $2 AND state = 'pr_merged' AND lower(code_repo) <> lower($3)`, [ctx.accountId, workItemId, ctx.repo.fullName]);
          if (rowCount) return { applied: 'transitioned', workItemId, recorded: false };
        }
        throw err;
      }

      if (mapped.toStage === 'merged') await recordQueueMerge(client, ctx.accountId, workItemId, mapped);

      // C7: only on a genuine (non-duplicate) pr_opened transition, the
      // SAME client recordStage was given, and only ids/enums (D#31
      // resolved disagreement 8).
      if (mapped.toStage === 'pr_opened' && result.recorded && ctx.hooks?.emitDomainEvent) {
        const fullName = REPO_FULL_NAME_RE.test(ctx.repo.fullName) ? ctx.repo.fullName : null;
        await ctx.hooks.emitDomainEvent(client, {
          type: 'pr.opened',
          accountId: ctx.accountId,
          payload: {
            ...(fullName ? { repoFullName: fullName } : {}),
            prNumber: mapped.prNumber,
            prUrl: `${PR_URL_BASE}/${fullName ?? ctx.repo.fullName}/pull/${mapped.prNumber}`,
            workItemId,
            stage: mapped.toStage,
          },
        });
      }

      return { applied: 'transitioned', workItemId, recorded: result.recorded };
    }

    case 'record_pr_push': {
      if (mapped.isFork && mapped.trust !== 'trusted') {
        return { applied: 'skipped', reason: 'pull_request: fork or untrusted head repo, no push recorded' };
      }
      const workItemId = (await findChildPullRequestItem(client, ctx.accountId, ctx.repoId, ctx.repo.fullName, mapped.prNumber, mapped.headRef ?? null, { isFork: mapped.isFork, trusted: mapped.trust === 'trusted', baseIsDefault: mapped.baseIsDefault === true })) ?? (await findIssuelessPullRequestItem(client, ctx.accountId, ctx.repoId, mapped.prNumber, mapped.headRef ?? null, { isFork: mapped.isFork, trusted: mapped.trust === 'trusted', baseIsDefault: mapped.baseIsDefault === true })) ?? (await findBodyLinkedItem(client, ctx.accountId, ctx.repoId, mapped.linkedIssueNumber));
      if (!workItemId) return { applied: 'skipped', reason: unlinkedReason(mapped.linkedIssueNumber) };
      // One row per delivery (GitHub keeps the delivery id on a redelivery, so that stays a no-op). Keyed on the delivery, not the head: a push back
      // to a head seen before (A, B, A) is a new push and restarts the quiet period.
      const { recorded } = await recordDriverEvent(client, ctx.accountId, { workItemId, kind: 'pr_head_pushed', dedupeKey: `push:${ctx.deliveryId}`, code: 'synchronize', headSha: mapped.headSha, prNumber: mapped.prNumber });
      return { applied: 'pr_push_recorded', workItemId, recorded };
    }

    case 'record_queue_event': {
      if (mapped.isFork && mapped.trust !== 'trusted') {
        return { applied: 'skipped', reason: 'pull_request: fork or untrusted head repo, no queue fact recorded' };
      }
      const workItemId =
        (await findChildPullRequestItem(client, ctx.accountId, ctx.repoId, ctx.repo.fullName, mapped.prNumber, mapped.headRef ?? null, { isFork: mapped.isFork, trusted: mapped.trust === 'trusted', baseIsDefault: mapped.baseIsDefault === true })) ??
        (await findIssuelessPullRequestItem(client, ctx.accountId, ctx.repoId, mapped.prNumber, mapped.headRef ?? null, { isFork: mapped.isFork, trusted: mapped.trust === 'trusted', baseIsDefault: mapped.baseIsDefault === true })) ??
        (await findPullRequestItem(client, ctx.accountId, ctx.repoId, mapped.prNumber, mapped.linkedIssueNumber, { repoFullName: ctx.repo.fullName, headRef: mapped.headRef ?? null }));
      if (!workItemId) return { applied: 'skipped', reason: unlinkedReason(mapped.linkedIssueNumber) };
      // A paired item's public pull request is recorded under the private pair (privateQueuePair.ts). The key of an enqueue stays the public head, which is what was sent.
      const found = await privateQueuePair(client, ctx.accountId, workItemId, { repoFullName: ctx.repo.fullName, prNumber: mapped.prNumber, headSha: mapped.headSha });
      if (mapped.action === 'enqueued') {
        const at = found.determined ? found : { prNumber: mapped.prNumber, headSha: mapped.headSha };
        // The gate's own row for this head has the same key, so whichever arrives first is the one row (a manual enqueue has no gate row).
        const { recorded } = await recordDriverEvent(client, ctx.accountId, { workItemId, kind: 'merge_enqueued', dedupeKey: `enqueued:${mapped.headSha}`, code: 'queue', headSha: at.headSha, prNumber: at.prNumber });
        // The key is taken (by the gate, or an earlier enqueue of this head). Where a hold has since said something about the arm, say that it is queued again, as its own
        // fact: not a second enqueue fact, so a replayed old delivery cannot make a removed head read as queued. The hold's sweep then reads GitHub and corrects it.
        if (!recorded) await recordQueuedAgain(client, ctx.accountId, workItemId, { deliveryId: ctx.deliveryId, headSha: at.headSha, prNumber: at.prNumber });
        return { applied: 'queue_event_recorded', workItemId, recorded };
      }
      // One row per delivery: a second removal of the same head is a second row (the retry rule counts them), a redelivery is not.
      const entry = await latestEnqueue(client, ctx.accountId, workItemId);
      // D#694 B6-5: a removal that follows the Remove button's recorded intent (an audit row for this head, within minutes) is the person's own, "you"; the queue's success reasons are never a removal.
      const byYou = !DEQUEUE_SUCCESS_CODES.includes(mapped.reason ?? 'unspecified') && (await removeIntentRecent(client, ctx.accountId, workItemId, found.prNumber, found.headSha));
      const { recorded } = await recordDriverEvent(client, ctx.accountId, {
        workItemId,
        kind: 'merge_dequeued',
        dedupeKey: `dequeued:${ctx.deliveryId}`,
        code: mapped.reason ?? 'unspecified',
        // A removal that cannot be tied to what was sent is nobody's we can name: it holds rather than retries.
        reasons: [removalFactReason(byYou, found.determined ? mapped.actor : GITHUB_OWN_CAUSES.has(mapped.reason ?? '') ? 'app' : 'unknown'), ...(found.determined ? [] : [HEAD_UNKNOWN])],
        headSha: found.headSha,
        prNumber: found.prNumber,
        ...(entry !== null && entry.headSha === found.headSha && entry.queueEntryId !== null ? { queueEntryId: entry.queueEntryId } : {}),
      });
      return { applied: 'queue_event_recorded', workItemId, recorded };
    }

    case 'route_mcp_config': {
      if (ctx.hooks?.syncDefaultBranchMcpConfig) {
        await ctx.hooks.syncDefaultBranchMcpConfig(ctx.repo);
      }
      return { applied: 'mcp_config_routed' };
    }

    case 'write_repo_names': {
      // D#2 H13c (C27, H13c-3): app_user already has table-wide UPDATE
      // on `repos` (0001_core.sql) -- no new grant needed for this
      // writer, unlike the resolver's own platform_ops read (migration
      // 0619). `ctx.repoId`/`ctx.repo` are meaningless for an
      // `installation` event (it carries a repositories LIST, not one
      // repo -- resolveTenant's own comment on `readEnvelope`) --
      // `ctx.accountId`/`ctx.installationId` are the only context fields
      // this case uses. Idempotent by construction: writing the same
      // owner/name twice (a redelivery) is just the same UPDATE again,
      // not a new row, so H13c-3's "a redelivery writes nothing new"
      // needs no separate dedup key the way work_items' INSERT path does.
      //
      // S2 (fix round 1, D#2 C27): scoped to `ctx.installationId`, not
      // just `(account_id, gh_repo_id)` -- an account can have more than
      // one installation, and this delivery only speaks for the ONE that
      // sent it. Without this, a repo row that actually belongs to a
      // different installation under the same account could get renamed
      // from this delivery's owner login.
      let written = 0;
      for (const repo of mapped.repos) {
        const { rowCount } = await client.query(
          `UPDATE repos SET gh_owner = $1, gh_name = $2, updated_at = now()
             WHERE account_id = $3 AND gh_repo_id = $4 AND installation_id = $5`,
          [mapped.ownerLogin, repo.name, ctx.accountId, repo.ghRepoId, ctx.installationId],
        );
        written += rowCount ?? 0;
      }
      return { applied: 'repo_names_written', count: written };
    }

    case 'two_repo_mark_due':
      return { applied: 'two_repo_marked', count: await markTwoRepoDue(client, mapped.ghRepoIds) };

    case 'installation_repos': {
      // H17b-2: never deletes. Only rows attached to THIS delivery's installation
      // (ctx.installationId, resolved from the verified envelope) are detached.
      let count = 0;
      if (mapped.removedGhRepoIds.length > 0) {
        const { rowCount, rows } = await client.query<{ id: string }>(
          `UPDATE repos SET installation_id = NULL, updated_at = now()
             WHERE account_id = $1 AND installation_id = $2 AND product = 'team' AND gh_repo_id = ANY($3::bigint[]) RETURNING id`,
          [ctx.accountId, ctx.installationId, mapped.removedGhRepoIds],
        );
        // D#600 CX-3a: a detached repository keeps no cached repository map (same transaction).
        await client.query('DELETE FROM repo_context_maps WHERE account_id = $1 AND repo_id = ANY($2::uuid[])', [ctx.accountId, rows.map((r) => r.id)]);
        count = rowCount ?? 0;
      }
      // D#845 TR-1: a repository added to or removed from the installation changes what the two-repo check sees (the App on the public repo, one installation).
      await markTwoRepoDue(client, [...mapped.removedGhRepoIds, ...mapped.addedGhRepoIds]);
      return { applied: 'repos_detached', count, installationId: ctx.installationId, syncRequested: mapped.addedCount > 0 };
    }
  }
}

// ---------------------------------------------------------------------
// Top-level orchestration: tenant resolution + mapEvent + applyMappedEvent
// in one call, so apps/web's handler.ts stays a thin NextRequest/
// NextResponse translation layer (matching the
// apps/web/app/api/stripe/webhook/handler.ts precedent).
// ---------------------------------------------------------------------

export interface GithubWebhookDbDeps {
  /** Migration 1276: closes the issues the platform opened for items of this repository whose work is in (worker's `closeOpenedIssues`). */
  closeOpenedIssues?(target: { accountId: string; repoId: string }): Promise<unknown>;
  /** D#845 TR-10: the leak detector's bot id and host-side actions. Absent (tests only): the detector does not run. The production wiring always sets it. */
  leakDetector?: LeakDetectorDeps;
  /** app_user pool -- every tenant-scoped read/write goes through withTenant on this. */
  appUserPool: Pool;
  /** platform_ops pool -- resolves gh_installation_id/gh_repo_id to
   * account_id/repo_id (migration 0613's new grant). */
  platformOpsPool: Pool;
  allowlist?: readonly string[];
  allowWritePermission?: boolean;
  hooks?: ApplyHooks;
  /** H17b-2: repo sync, run after the delivery's transaction commits. */
  syncRepos?: (installationId: string) => Promise<unknown>;
  warn?: (message: string) => void;
  /**
   * D#483 P1, S4-d: the issue author's real repository permission, asked of GitHub (the retry author check's lookup), for every
   * `issues.opened`, an OWNER claim included. Called after the tenant is resolved and before the event is mapped, for that delivery
   * only; nothing is stored or reused. When it is wired its answer decides in both directions (an association saying OWNER does not
   * outrank a lookup saying read). Any failure (a throw, no answer, a different login than the payload's) is no permission: the
   * author is not trusted and the issue becomes a proposal. Absent (no lookup wired, tests only): the association decides.
   */
  issueAuthorPermission?: (input: { repoId: string; owner: string; name: string; number: number }) => Promise<LookedUpPermission | null>;
  /**
   * D#483 S4-d: whether the repository's default branch holds the engine loop's project file, which decides who owns a proposal
   * (`internal_loop` or `product`, S3 rule E6). Asked only for an issue that is about to become a proposal. Absent, or any failure:
   * the proposal is not written now and the next discovery reads the issue.
   */
  repoHasEngineLoop?: (input: { repoId: string; owner: string; name: string }) => Promise<boolean>;
  /**
   * The login of every GitHub App bot this platform runs (the merge gate's source, platformBotLogins). Asked only for an issue that is about to
   * become a proposal, to label one opened by our own agent runs. Absent, or any failure: no label (the proposal is `other`); trust, verification
   * and the dial never read it.
   */
  botLogins?: () => Promise<readonly string[]>;
  /** D#483: the real permission of the person who applied or removed the product label, asked for that one delivery and never stored. Absent, or a failure: the label is not honoured. */
  senderPermission?: (input: { repoId: string; owner: string; name: string; login: string }) => Promise<RepoPermission>;
  /**
   * A private twin's publish pull request closed unmerged on GitHub: deletes `branch` on the twin's public repository only while it still holds `headSha` (the head the twin had recorded). Called after the delivery's transaction commits; a throw is logged
   * with a fixed line and never fails the delivery. Absent (tests only): the branch is left.
   */
  deleteTwinPublishBranch?: (input: { accountId: string; repoId: string; codeRepo: string; ghRepoId: number; branch: string; headSha: string }) => Promise<void>;
  /** D#483: whether the issue has the label now (a live read). A label delivery acts only if this agrees with its action, so a replayed old payload moves nothing. Absent, or a failure: the label is not honoured. */
  issueHasLabel?: (input: { repoId: string; owner: string; name: string; number: number; label: string }) => Promise<boolean>;
  /**
   * D#483 S4-c: called after the delivery's transaction (and, for added repositories, the repo sync) with the discoveries this
   * delivery queued, so a runner can start them. Queuing itself needs no hook: it is written by the delivery, once per repository and
   * delivery. A throw here never fails the delivery.
   */
  onDiscoveryQueued?: (accountId: string, runs: readonly QueuedDiscovery[]) => Promise<unknown>;
  /**
   * D#519 MQ3-b: called after the delivery's transaction with the repository it concerned and the verified payload, for the events that can
   * change what the merge queue should do (a pull request opened, pushed to, closed or retargeted; a check or status finished; a push to
   * the default branch). It only wakes the queue; a throw here is logged as a fixed line and never fails the delivery.
   */
  onRepoEvent?: (event: { accountId: string; repoId: string; eventName: GithubWebhookEventName; payload: GithubWebhookPayload; pipelineOn?: boolean }) => Promise<unknown>;
}

export type HandleWebhookResult =
  | { handled: true; result: ApplyResult }
  | { handled: false; reason: string };

interface WebhookEnvelope {
  installationId: number | null;
  ghRepoId: number | null;
  repoFullName: string | null;
}

/** The only fields read before the event's own shape is known -- every
 * webhook payload carries `installation`, and every payload except
 * installation.* itself carries `repository`. */
function readEnvelope(payload: unknown): WebhookEnvelope {
  const p = payload as { installation?: { id?: number }; repository?: { id?: number; full_name?: string } };
  return {
    installationId: typeof p.installation?.id === 'number' ? p.installation.id : null,
    ghRepoId: typeof p.repository?.id === 'number' ? p.repository.id : null,
    repoFullName: typeof p.repository?.full_name === 'string' ? p.repository.full_name : null,
  };
}

async function resolveTenant(
  platformOpsPool: Pool,
  envelope: WebhookEnvelope,
): Promise<{ accountId: string; installationId: string; repoId: string; repo: RepoRef } | null> {
  if (envelope.installationId == null) return null;

  return withPlatformOps(platformOpsPool, async (client: PoolClient) => {
    // CWE-639/706: no UNIQUE constraint on gh_installation_id yet, so an ambiguous match must fail closed, not pick rows[0].
    const { rows: installationRows } = await client.query<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM installations WHERE gh_installation_id = $1`,
      [envelope.installationId],
    );
    if (installationRows.length !== 1) return null;
    const { id: installationId, account_id: accountId } = installationRows[0]!;

    // installation.* events carry no `repository` key -- mapEvent always
    // maps 'installation' to 'ignored', so this is never used for one.
    if (envelope.ghRepoId == null) {
      return { accountId, installationId, repoId: '', repo: { accountId, repoId: '', ghRepoId: 0, fullName: '' } };
    }

    const { rows: repoRows } = await client.query<{ id: string }>(
      `SELECT id FROM repos WHERE account_id = $1 AND gh_repo_id = $2`,
      [accountId, envelope.ghRepoId],
    );
    if (repoRows.length !== 1) return null;
    const repoId = repoRows[0]!.id;

    return {
      accountId,
      installationId,
      repoId,
      repo: { accountId, repoId, ghRepoId: envelope.ghRepoId, fullName: envelope.repoFullName ?? '' },
    };
  });
}

/** F5: the label a twin's brought copy of a public issue carries (the same text as `FROM_PUBLIC_LABEL` in runner-cloud, which this package cannot import). */
const FROM_PUBLIC = 'from-public';
export function hasFromPublicLabel(labels: unknown): boolean {
  return Array.isArray(labels) && labels.some((l) => (typeof l === 'string' ? l : l !== null && typeof l === 'object' ? (l as { name?: unknown }).name : undefined) === FROM_PUBLIC);
}

const RECOVERY_ISSUE_ACTIONS: readonly string[] = ['edited', 'labeled', 'reopened', 'assigned'];

/**
 * An `opened` delivery that GitHub never got through to us is not retried, so a later event for the same OPEN issue is the next chance to
 * bring it in. This turns `issues` (edited, labeled, reopened, assigned) and `issue_comment` (created) for an open issue into the `issues.opened`
 * payload the normal intake handles, so the trust check, the proposal rule and the work item rule are the opened path's own, not a copy.
 * Pull requests (an `issue_comment` on one carries `issue.pull_request`), closed issues, and issues with no readable `created_at` give null.
 * `issueNeedsIntake` then refuses an issue created before the repository's own row (CWE-863: an outsider's comment on an old maintainer issue
 * must not start work nobody approved).
 */
export function missedOpenedCandidate(eventName: GithubWebhookEventName, payload: GithubWebhookPayload): GithubIssuePayload | null {
  const p = payload as GithubIssuePayload & GithubIssueCommentPayload;
  const issue = p?.issue;
  if (!issue || typeof issue !== 'object') return null;
  const ok = eventName === 'issues' ? RECOVERY_ISSUE_ACTIONS.includes(p.action) : eventName === 'issue_comment' && p.action === 'created';
  if (!ok) return null;
  if (issue.state !== 'open' || issue.pull_request != null) return null;
  if (!Number.isSafeInteger(issue.number) || issue.number < 1 || issue.number > 2147483647) return null;
  if (typeof issue.created_at !== 'string' || !Number.isFinite(Date.parse(issue.created_at))) return null;
  return {
    action: 'opened',
    issue: { number: issue.number, title: issue.title, body: issue.body, user: issue.user ?? null, author_association: issue.author_association ?? null, state: 'open', created_at: issue.created_at, labels: issue.labels },
    repository: p.repository,
    installation: p.installation,
  } as GithubIssuePayload;
}

/**
 * True when this repository is attached to an installation, the issue was created at or after the repository's own row, and there is neither a work
 * item nor a proposal for the number. An unparseable date is false.
 */
export async function issueNeedsIntake(client: PoolClient, accountId: string, repoId: string, ghNumber: number, issueCreatedAt: string): Promise<boolean> {
  if (!Number.isFinite(Date.parse(issueCreatedAt))) return false;
  const { rows } = await client.query<{ needs: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM repos WHERE id = $2 AND installation_id IS NOT NULL AND created_at <= $5::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM work_items WHERE account_id = $1 AND repo_id = $2 AND gh_number = $3)
        AND NOT EXISTS (SELECT 1 FROM proposals WHERE repo_id = $2 AND dedupe_key = $4) AS needs`,
    [accountId, repoId, ghNumber, `gh:issue:${ghNumber}`, issueCreatedAt],
  );
  return rows[0]?.needs === true;
}

/** After the delivery committed: the branch of a publish pull request closed unmerged on GitHub is deleted (while it holds the recorded head). Never throws. */
export async function deleteClosedTwinPublishBranch(deps: Pick<GithubWebhookDbDeps, 'deleteTwinPublishBranch' | 'warn'>, tenant: { accountId: string; repoId: string; repo: RepoRef }, result: ApplyResult): Promise<void> {
  if (result.applied !== 'twin_publish_pr_closed' || result.publishHead === undefined || result.branch === undefined || !deps.deleteTwinPublishBranch) return;
  try {
    await deps.deleteTwinPublishBranch({ accountId: tenant.accountId, repoId: tenant.repoId, codeRepo: tenant.repo.fullName, ghRepoId: tenant.repo.ghRepoId, branch: result.branch, headSha: result.publishHead });
  } catch {
    // fx-swallow-ok: the delivery already committed; a fixed line is logged (no repository, branch or commit) and the branch stays until a person removes it
    (deps.warn ?? console.warn)('github webhook: deleting the closed publish branch failed');
  }
}

/** `isOpenedIssue` for a delivery: the author is GitHub's own field of the signed payload, matched against our app's logins (a failed read: not ours). */
async function isOurOpenedIssue(deps: GithubWebhookDbDeps, accountId: string, repoId: string, payload: GithubWebhookPayload): Promise<boolean> {
  const issue = (payload as GithubIssuePayload)?.issue;
  if (!issue || (issue as { pull_request?: unknown }).pull_request != null || !Number.isSafeInteger(issue.number)) return false;
  const byOurApp = async () => (await proposalOrigin(issue.user?.login, deps.botLogins, deps.warn)) === 'agent_run';
  return withTenant(deps.appUserPool, accountId, (client) => isOpenedIssue(client, accountId, repoId, { number: issue.number, title: String(issue.title ?? ''), body: typeof issue.body === 'string' ? issue.body : null, byOurApp }));
}

/**
 * D#2 H13a: the one function a verified webhook delivery drives end to
 * end -- resolve tenant, map the event, apply it inside one withTenant
 * transaction. `eventName` must already be a HANDLED_EVENT_NAMES member
 * (the caller checks isHandledEventName first).
 */
export async function handleGithubWebhookEvent(
  deps: GithubWebhookDbDeps,
  eventName: GithubWebhookEventName,
  payload: GithubWebhookPayload,
  deliveryId: string,
): Promise<HandleWebhookResult> {
  const envelope = readEnvelope(payload);
  const tenant = await resolveTenant(deps.platformOpsPool, envelope);
  if (!tenant) {
    return { handled: false, reason: 'unknown_tenant' };
  }

  const [repoOwner, repoName] = (envelope.repoFullName ?? '').split('/');

  // D#845 TR-10: the leak detector reads what our bot wrote on a two-repo twin's public repo, before anything else decides whether the delivery matters (a surface that is off does not
  // switch it off). It does nothing for any other repository. A database fault in it fails the delivery; a host action that fails is recorded on the finding instead.
  if (deps.leakDetector && tenant.repoId && isLeakEvent(eventName)) {
    await runLeakDetector(deps.leakDetector, deps.appUserPool, { accountId: tenant.accountId, repoId: tenant.repoId, ghRepoId: tenant.repo.ghRepoId, owner: repoOwner, name: repoName }, eventName, payload);
  }

  // An issue we opened for an item (migration 1276) is that item's, never new work: no event of it goes further, also one that arrives before its number is stored.
  if ((eventName === 'issues' || eventName === 'issue_comment') && tenant.repoId && (await isOurOpenedIssue(deps, tenant.accountId, tenant.repoId, payload))) {
    return { handled: false, reason: 'opened_by_us' };
  }

  // D#893: one read of the account's surfaces per delivery (30 s memo; a failed read answers the catalogue defaults, engine only in production). A delivery the
  // pipeline alone uses is acknowledged and skipped before it costs a GitHub call or a write; a shared one still runs, minus its pipeline parts.
  const pipelineOn = await surfaceOnFor(deps.appUserPool, tenant.accountId, 'pipeline');
  if (!pipelineOn && eventName === 'issues') {
    logSurfaceSkip('pipeline', `webhook.${eventName}`);
    return { handled: false, reason: 'surface_off' };
  }

  // A later event for an open issue we never took in (its `opened` delivery was lost) is handled as the `opened` it stands in for.
  // Issues we already know (a work item or a proposal) keep their usual handling, and cost no GitHub call.
  let intakeName: GithubWebhookEventName = eventName;
  let intakePayload: GithubWebhookPayload = payload;
  // D#483: the product label's sender permission is read for this label only; a lesser sender, a failed read or no reader leaves the event to the ordinary rules.
  const labelPermission = tenant.repoId ? await readLabelSenderPermission(deps, tenant.repoId, repoOwner, repoName, eventName, payload) : null;
  const candidate = tenant.repoId ? missedOpenedCandidate(eventName, payload) : null;
  const labelIntake =
    labelPermission !== null && candidate !== null && (payload as GithubIssuePayload).action === 'labeled' &&
    (await withTenant(deps.appUserPool, tenant.accountId, (client) => labelNeedsIntake(client, tenant.accountId, tenant.repoId, candidate.issue.number)));
  if (candidate && (labelIntake || (await withTenant(deps.appUserPool, tenant.accountId, (client) => issueNeedsIntake(client, tenant.accountId, tenant.repoId, candidate.issue.number, String(candidate.issue.created_at)))))) {
    intakeName = 'issues';
    intakePayload = candidate;
  }

  let authorPermission: LookedUpPermission | null | undefined;
  if (intakeName === 'issues' && deps.issueAuthorPermission) {
    const p = intakePayload as GithubIssuePayload;
    authorPermission = null;
    if (p.action === 'opened' && repoOwner && repoName && tenant.repoId && Number.isSafeInteger(p.issue?.number)) {
      try {
        authorPermission = await deps.issueAuthorPermission({ repoId: tenant.repoId, owner: repoOwner, name: repoName, number: p.issue.number });
      } catch {
        // fx-swallow-ok: fail closed by design; a fixed line is logged (no login, no repository, no driver text) and the author is not trusted
        (deps.warn ?? console.warn)('github webhook: author permission lookup failed; the author is not trusted');
        authorPermission = null;
      }
    }
  }

  let mapped = mapEvent(intakeName, intakePayload, { allowlist: deps.allowlist ?? [], allowWritePermission: deps.allowWritePermission, authorPermission, labelSenderPermission: labelPermission });
  if (mapped.kind === 'propose_issue') mapped = await withProposalOwner(deps, tenant.repoId, repoOwner, repoName, mapped, labelIntake ? labelPermission : null);
  // F5: a bot-opened copy of a PUBLIC issue was written by an outsider, not by an agent run; it is not labelled as one.
  if (mapped.kind === 'propose_issue') mapped = { ...mapped, origin: mapped.fromPublic === true ? 'other' : await proposalOrigin(mapped.authorLogin, deps.botLogins, deps.warn) };

  const result = await withTenant(deps.appUserPool, tenant.accountId, (client) =>
    applyMappedEvent(
      client,
      { accountId: tenant.accountId, installationId: tenant.installationId, repoId: tenant.repoId, repo: tenant.repo, deliveryId, hooks: deps.hooks, ...(pipelineOn ? {} : { pipelineOff: true }) },
      mapped,
    ),
  );
  if (!pipelineOn && result.applied === 'skipped' && result.reason === 'surface_off') logSurfaceSkip('pipeline', `webhook.${eventName}`);

  // D#483 S4-b2b: a proposal is `pending` for the claim verifier from the moment its row commits: a new outsider proposal (intake), or an
  // edited one sent back through `proposal_requeue_verification`. Marked after the commit, void and best-effort, so an idle platform's
  // sweep connects on its next tick instead of waiting out the backstop.
  if (
    (result.applied === 'proposed' && (result.created || result.ownerMoved === true)) ||
    (result.applied === 'proposal_owner_changed' && result.count > 0 && result.to === 'product') ||
    (result.applied === 'proposal_changed' && result.count > 0 && mapped.kind === 'issue_proposal_change' && mapped.change.change === 'edited')
  ) {
    // The same marker plus the signed kick (as discovery's does): the proposal is checked within seconds, not at the next 15-minute tick. Both are fire and forget and never fail the delivery.
    void markWorkPending('proposal-verify-sweep', { kick: true });
  }

  await deleteClosedTwinPublishBranch(deps, tenant, result);

  // H17b-2: the transaction has committed. A sync failure never fails the delivery.
  if (result.applied === 'repos_detached' && result.syncRequested && deps.syncRepos) {
    try {
      await deps.syncRepos(result.installationId);
    } catch (err) {
      reportSyncFailure(err, "/api/github/webhook");
      (deps.warn ?? console.warn)(`github repo sync failed (${syncFailureTag(err)}); the next event retries`);
    }
  }

  // D#893: discovery feeds the pipeline's inbox; with the surface off nothing is queued.
  if (pipelineOn) await queueDiscoveryForDelivery(deps, tenant, eventName, payload, deliveryId);

  // Migration 1276: a merge is when the issues we opened for items are closed. After the commit; a failure never fails the delivery.
  if (eventName === 'pull_request' && tenant.repoId && deps.closeOpenedIssues && (payload as { pull_request?: { merged?: unknown } }).pull_request?.merged === true) {
    try {
      await deps.closeOpenedIssues({ accountId: tenant.accountId, repoId: tenant.repoId });
    } catch {
      // fx-swallow-ok: the delivery already committed; a fixed line is logged and the repository's next merge asks again
      (deps.warn ?? console.warn)('github webhook: closing an opened issue failed');
    }
  }

  if (deps.onRepoEvent) {
    try {
      await deps.onRepoEvent({ accountId: tenant.accountId, repoId: tenant.repoId, eventName, payload, pipelineOn });
    } catch {
      // fx-swallow-ok: the delivery already committed; a fixed line is logged (no repository, no payload) and the sweep wakes the queue anyway
      (deps.warn ?? console.warn)('github webhook: waking the merge queue failed');
    }
  }

  return { handled: true, result };
}

/**
 * D#483: the permission of whoever applied or removed the product label when it is maintain or admin, else null; no GitHub call for any other
 * event or label. Removing the label hands an issue back only where the engine loop is installed (elsewhere everything is the product's).
 */
async function readLabelSenderPermission(deps: GithubWebhookDbDeps, repoId: string, owner: string | undefined, name: string | undefined, eventName: GithubWebhookEventName, payload: GithubWebhookPayload): Promise<LabelPermission | null> {
  const d = productLabelDelivery(eventName, payload);
  if (!d || !deps.senderPermission || !owner || !name) return null;
  try {
    const permission = await deps.senderPermission({ repoId, owner, name, login: d.senderLogin });
    if (!isLabelPermission(permission)) return null;
    if (d.action === 'unlabeled') {
      if (!deps.repoHasEngineLoop || !(await deps.repoHasEngineLoop({ repoId, owner, name }))) return null;
    }
    // The payload may be an old one delivered again: the live labels must agree with the action too (only a maintainer or admin gets this far).
    if (!deps.issueHasLabel) return null;
    if ((await deps.issueHasLabel({ repoId, owner, name, number: d.ghNumber, label: PRODUCT_LABEL })) !== (d.action === 'labeled')) return null;
    return permission;
  } catch {
    // fx-swallow-ok: fail closed by design; a fixed line is logged (no login, no repository, no driver text) and the label changes nothing
    (deps.warn ?? console.warn)('github webhook: product label sender permission lookup failed; the label is not honoured');
    return null;
  }
}

/** S4-d: fills in who owns the proposal (S3 rule E6), or turns the event into an ignored one when that cannot be read (fail closed). */
async function withProposalOwner(deps: GithubWebhookDbDeps, repoId: string, owner: string | undefined, name: string | undefined, mapped: ProposeIssueEvent, label: LabelPermission | null = null): Promise<MappedEvent> {
  // A maintainer's label brought this issue in: the one owner function gives `product` (the engine loop's presence does not matter for it).
  if (label) return { ...mapped, owner: decideOwnerProcess({ repoHasEngineLoop: true, kind: 'issue', labels: [{ name: PRODUCT_LABEL, actorPermission: label }] }), labelPermission: label };
  if (!deps.repoHasEngineLoop || !owner || !name || !repoId) return { kind: 'ignored', reason: 'issue.opened: owner process not readable, left for the next discovery' };
  try {
    const hasLoop = await deps.repoHasEngineLoop({ repoId, owner, name });
    return { ...mapped, owner: decideOwnerProcess({ repoHasEngineLoop: hasLoop, kind: 'issue' }) };
  } catch {
    // fx-swallow-ok: fail closed; a fixed line is logged (no repository, no issue text) and the next discovery reads the issue
    (deps.warn ?? console.warn)('github webhook: reading the repository owner process failed; left for the next discovery');
    return { kind: 'ignored', reason: 'issue.opened: owner process not readable, left for the next discovery' };
  }
}

/**
 * D#483 S4-c: `installation` created and `installation_repositories` added queue one discovery per product repository (a
 * replayed delivery has the same id and queues nothing). A failure here is logged as a fixed line and never fails the delivery.
 */
async function queueDiscoveryForDelivery(
  deps: GithubWebhookDbDeps,
  tenant: { accountId: string; installationId: string },
  eventName: GithubWebhookEventName,
  payload: GithubWebhookPayload,
  deliveryId: string,
): Promise<void> {
  const ids = (list: unknown): number[] =>
    Array.isArray(list) ? list.map((r) => (r as { id?: unknown } | null)?.id).filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0) : [];
  let trigger: 'installation_created' | 'repos_added';
  let ghRepoIds: number[] | undefined;
  if (eventName === 'installation' && (payload as GithubInstallationPayload).action === 'created') {
    trigger = 'installation_created';
    const listed = ids((payload as GithubInstallationPayload).repositories);
    ghRepoIds = listed.length > 0 ? listed : undefined;
  } else if (eventName === 'installation_repositories' && (payload as GithubInstallationRepositoriesPayload).action === 'added') {
    trigger = 'repos_added';
    ghRepoIds = ids((payload as GithubInstallationRepositoriesPayload).repositories_added);
    if (ghRepoIds.length === 0) return;
  } else {
    return;
  }
  try {
    // installation_created uses the installation's own reference, shared with the install callback (which queues after its repo sync),
    // so whichever of the two runs second queues nothing again. A repos_added delivery keeps its delivery id.
    const ghInstallationId = (payload as { installation?: { id?: unknown } }).installation?.id;
    const ref = trigger === 'installation_created' && typeof ghInstallationId === 'number' && Number.isSafeInteger(ghInstallationId) ? installationDiscoveryRef(ghInstallationId) : deliveryId;
    const runs = await queueDiscoveries(deps.appUserPool, tenant.accountId, { kind: 'installation', installationId: tenant.installationId, ...(ghRepoIds ? { ghRepoIds } : {}) }, trigger, ref);
    if (runs.length > 0 && deps.onDiscoveryQueued) await deps.onDiscoveryQueued(tenant.accountId, runs);
  } catch {
    // fx-swallow-ok: the delivery already committed; a fixed line is logged (no repository, no id) and the next trigger or sweep discovers
    (deps.warn ?? console.warn)('github webhook: queuing discovery failed');
  }
}

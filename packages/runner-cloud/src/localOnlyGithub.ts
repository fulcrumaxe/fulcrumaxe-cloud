/**
 * D#6 R2b-3 (body criterion 9, C22 section 6): the GitHub ALLOWLIST for a `runner_local` repo. For these repos our cloud must
 * never receive the customer's source files or diffs, so every call our App makes about one goes through this wrapper, and a
 * call goes through only if it is one of the few the run path makes. Everything else is refused before the request is made, with
 * `LocalOnlyGithubError("not_allowlisted")`. (The first version was a deny list. It let the tarball, the zipball, the readme,
 * pull review comments and a raw `POST /graphql` through, which is why a list of what is forbidden cannot be the fence.)
 *
 * The allowlist is `LOCAL_ONLY_ALLOWLIST` (A1 to A6 below). A request matches an entry only when ALL of these hold:
 *
 *   - its method is the entry's, spelled exactly;
 *   - its path, put in canonical form, has exactly the shape of one of the entry's templates. Canonical form is how a server would
 *     read the path: percent-decoded (twice, so `%252e` cannot hide a dot), lower-cased for matching, repeated slashes collapsed,
 *     and the query and fragment taken off. `{owner}` and `{repo}` match `[a-z0-9_.-]{1,100}` and are never `.` or `..`; `{n}` and
 *     `{id}` match `\d{1,19}`. A path that still holds `?`, `#`, a backslash or a control character after decoding is refused, and
 *     an encoded slash makes extra segments, so it cannot stand for one;
 *   - every query key (from `query` and from a query string written in the path) is one the entry lists, with a value of its shape;
 *   - its body has the entry's shape (a GET has none);
 *   - an `Accept` header, if the caller supplied one, is `application/vnd.github+json` or `application/vnd.github.v3+json`, so a
 *     diff or patch media type is refused whatever the path. A call that supplies none is sent with the first, so no call this
 *     wrapper forwards ever leaves it to GitHub's default media type.
 *
 * `POST /graphql` (A1) is allowed only for five documents fixed in this module, byte for byte, with variables of their own
 * schema. A caller never supplies a query (`graphql(op, variables)` takes the operation's name and looks the text up here); the documents select refs, counts, oids and changed paths with their change type, and
 * none selects a patch, a diff, text, a blob, contents or a body (a test holds that).
 *
 * D#6 R3c (C35 section 3.3) adds the review driver's and the merge gate's calls, each as narrow as the call itself:
 *   A7   POST /repos/{owner}/{repo}/statuses/{sha}, body exactly { state, context, description } with our review context
 *   A8   GET  /repos/{owner}/{repo}/branches/{branch}/protection (one path segment for the branch; D#599 PL-2b-2 also takes, and only takes,
 *        the two branch shapes of a cross-side continuation as ONE percent-encoded segment: `fx%2Fissue-<n>` (ITEM_PR_BRANCH) and
 *        `fx%2F<run id>-g<n>` (RUNNER_RUN_BRANCH), see `foldContinuationBranchPath`)
 *   A9   the fixed GraphQL document `CommitChecks`, keyed by pull request number and reading its last commit (check-run name, status, conclusion and app id; status-context name and state)
 *   A10  PUT  /repos/{owner}/{repo}/pulls/{n}/merge, body exactly { sha, merge_method: "squash" }
 *
 * D#694 B7-0 (C9) adds three reads of a paired item's queue facts, each as narrow as the call itself, and no write:
 *   A11  GET  /repos/{owner}/{repo}/rules/branches/{branch} (one path segment, no continuation fold; only the paging keys `per_page` and `page`)
 *   A12  the fixed GraphQL document `MergeQueueRead` (`mergeQueue { id }`), variables exactly owner, name, branch
 *   A13  the fixed GraphQL document `MergeQueueEntry` (the pull request's state, head oid and queue entry), variables exactly owner, name, integer number
 * The enqueue, dequeue and auto-merge documents stay refused: the cloud never writes the merge or the queue for a paired item.
 *
 * D#6 CLOUD-POSTS-FX-GATE1 PR 0 adds what the cloud's own `fx-gate1` attester needs on a paired item's CODE repository, and nothing more. These
 * entries are opt-in: they hold only on a client built with `gate1Attest: true` (the review round's code-repository client, which also leaves out
 * A10); every other client refuses them exactly as before. Nothing here posts or labels by itself: it only lets the exact calls through.
 *   A14  POST /repos/{owner}/{repo}/issues/{n}/labels, body exactly { labels: ["ci:full"] }
 *   A15  the fixed GraphQL document `Gate1CheckRuns`: the check runs on one commit by sha (name, status, conclusion, startedAt, completedAt, app id, the suite's status and conclusion), no output text
 *   A16  the fixed GraphQL document `Gate1LabelEvents`: a pull request's labeled and unlabeled events (label name and createdAt), nothing else
 *   A7   widened on that client only: also context exactly "fx-gate1", state success or failure, description one of `FX_GATE1_DESCRIPTIONS`
 * The REST check-runs and issue-events reads stay refused on every client.
 * PR 1 adds one more read on that same client only (TL ruling 11-07 00:35):
 *   A17  the fixed GraphQL document `Gate1Status`: for one commit by sha, only the status context named exactly "fx-gate1", its state and its
 *        creator's type and login (whether our App's bot posted it), nothing else
 * PR 1c (TL ruling 11-07 01:00) lets A17, and only A17, onto one more client: the go phase's code-repository client, built with `gate1Status: true`, so the
 * merge gate can check that the `fx-gate1` it counts was posted by our App. That option opens no write: not A14, not A7's `fx-gate1` shape, not A15 or A16.
 * PR 1d (TL ruling 11-07 01:00) adds one read on the attester's client only, for the merge-queue entry commit:
 *   A18  the fixed GraphQL document `Gate1QueueEntries`: the code repository's merge queue for one branch, and of each entry only its position, the entry's
 *        head and base commit oids, and its pull request's number and head oid; never a title, a body, an author or a commit's contents
 *
 * Calls not listed are refused until a numbered correction adds them with their own negative tests. Reading CI state uses only a
 * fixed GraphQL document that selects state and conclusion, never a check run's output text, summary or annotations.
 */

import { ITEM_PR_BRANCH, RUNNER_RUN_BRANCH } from "@fulcrumaxe/runner-protocol";

/**
 * D#599 PL-2b-2 (TL ruling R-599-PL2b2-1): the narrowest widening of A8. The protection read of a cross-side continuation's branch names a branch with a slash
 * (`fx/issue-12`, `fx/<run id>-g1`), which GitHub takes only as one percent-encoded segment and which the canonical form below would read as extra segments.
 * This reads the RAW path, before any decoding, and folds it to the one-segment form A8 already holds only when ALL of these are true:
 *   - the owner and repository are plain name characters (no escape in them);
 *   - the branch segment is exactly `fx%2F` (capital `%2F`, the form `encodeURIComponent` writes) and then lower-case letters, digits and dashes;
 *   - the decoded branch matches the shared `ITEM_PR_BRANCH` or the shared `RUNNER_RUN_BRANCH`, nothing else;
 *   - nothing follows `/protection`: no trailing slash, query or fragment.
 * Anything else is returned unchanged and meets the old rule (a slash makes extra segments, so it is refused): other `fx/...` names, extra segments, a double
 * encoding (`%252F`), `..`, a lower-case `%2f`, a trailing slash, a leading zero. The method, query, body and Accept rules apply to the folded path as before.
 */
const CONTINUATION_PROTECTION_PATH = /^\/repos\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/branches\/fx%2F([a-z0-9-]{1,80})\/protection$/;
export function foldContinuationBranchPath(path: string): string {
  const m = CONTINUATION_PROTECTION_PATH.exec(path);
  if (!m) return path;
  const branch = `fx/${m[3]}`;
  if (!ITEM_PR_BRANCH.test(branch) && !RUNNER_RUN_BRANCH.test(branch)) return path;
  return `/repos/${m[1]}/${m[2]}/branches/fx-continuation/protection`;
}

/** The shape of the App client's request. The Accept header is optional because the production client sends none of its own. */
export interface GithubRequest {
  method: string;
  path: string;
  query?: Readonly<Record<string, string | number>>;
  headers?: Readonly<Record<string, string>>;
  body?: unknown;
}
export interface GithubResponse {
  status: number;
  body: unknown;
}
export interface GithubClient {
  request(req: GithubRequest): Promise<GithubResponse>;
  /** Releases the client's credential (a `setup_labels` client revokes its token here; it never throws). Clients with nothing to release have none. */
  close?(): Promise<void>;
}

/** Thrown, before any request is made, for a call the allowlist does not hold. The message names the rule, never the path. */
export class LocalOnlyGithubError extends Error {
  constructor(readonly rule: string) {
    super(`local-only github: refused (${rule})`);
    this.name = "LocalOnlyGithubError";
  }
}

/** The GraphQL documents A1 allows, fixed here. They select refs, counts, oids, changed paths and their change type, and check names and states; nothing that carries source. */
export const GITHUB_GRAPHQL_DOCUMENTS = Object.freeze({
  RunBranchState: `query RunBranchState($owner: String!, $name: String!, $head: String!, $base: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { oid } }
    ref(qualifiedName: $head) { name target { oid } }
    baseRef: ref(qualifiedName: $base) { compare(headRef: $head) { aheadBy } }
  }
}`,
  // A count per commit only: whether every commit a branch adds is empty, with no path and no content read.
  RunBranchCommits: `query RunBranchCommits($owner: String!, $name: String!, $head: String!, $base: String!) {
  repository(owner: $owner, name: $name) {
    baseRef: ref(qualifiedName: $base) { compare(headRef: $head) { commits(first: 100) { totalCount nodes { changedFilesIfAvailable parents { totalCount } } } } }
  }
}`,
  PullRequestFiles: `query PullRequestFiles($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $cursor) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { path changeType }
      }
    }
  }
}`,
  MarkReady: `mutation MarkReady($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { number isDraft } }
}`,
  // D#6 R3c (A9): the CI signal for one commit. Names, statuses, conclusions, the app that ran a check, and status contexts with their
  // state. It never selects a check run's output, summary, text, details or annotations.
  CommitChecks: `query CommitChecks($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $cursor) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun { databaseId name status conclusion completedAt checkSuite { status conclusion app { databaseId } } }
                  ... on StatusContext { context state }
                }
              }
            }
          }
        }
      }
    }
  }
}`,
});
/**
 * D#694 B7-0 (A12, A13): the two queue-read documents. Byte for byte the hosted client's `MERGE_QUEUE_READ_DOCUMENT` and `MERGE_QUEUE_ENTRY_DOCUMENT`
 * (a test holds them equal; this package does not depend on `@fulcrumaxe/github`). They select ids, states, a position, a head oid and the merged flag.
 */
export const MERGE_QUEUE_READ_DOCUMENTS = Object.freeze({
  MergeQueueRead: "query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } } }",
  MergeQueueEntry:
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state merged headRefOid mergeQueueEntry { id state position } } } }",
});
/**
 * D#6 CLOUD-POSTS-FX-GATE1 PR 0 (A15, A16): the attester's two reads. A15 selects, for the commit named by its sha, only the check runs in its status
 * rollup (GitHub's latest run per name), with name, status, conclusion, start time and the app that ran it: never output, summary, text or annotations,
 * and no status context. A16 selects a pull request's label events with the label's name and the time: never an actor, a body or another item type.
 */
export const GATE1_ATTEST_DOCUMENTS = Object.freeze({
  Gate1CheckRuns: `query Gate1CheckRuns($owner: String!, $name: String!, $sha: GitObjectID!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) {
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first: 100, after: $cursor) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun { name status conclusion startedAt completedAt checkSuite { status conclusion app { databaseId } } }
            }
          }
        }
      }
    }
  }
}`,
  Gate1LabelEvents: `query Gate1LabelEvents($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(last: 100, before: $cursor, itemTypes: [LABELED_EVENT, UNLABELED_EVENT]) {
        totalCount
        pageInfo { hasPreviousPage startCursor }
        nodes {
          __typename
          ... on LabeledEvent { createdAt label { name } }
          ... on UnlabeledEvent { createdAt label { name } }
        }
      }
    }
  }
}`,
});
/**
 * D#6 CLOUD-POSTS-FX-GATE1 PR 1 (A17): who posted `fx-gate1` on one commit. `Status.context(name:)` names the one context, fixed in the text: no other
 * context, no description, no target url, and of the creator only its type and login (a bot's login, which no user account can hold under that type).
 */
export const GATE1_STATUS_DOCUMENTS = Object.freeze({
  Gate1Status: `query Gate1Status($owner: String!, $name: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) {
      ... on Commit {
        oid
        status { context(name: "fx-gate1") { state creator { __typename login } } }
      }
    }
  }
}`,
});
/**
 * D#6 CLOUD-POSTS-FX-GATE1 PR 1d (A18): the queue's entries for one branch, each with its position, head and base commit oids and pull request number and
 * head oid. The base oid is the sha GitHub writes into the entry's `gh-readonly-queue/<base>/pr-<n>-<sha>` branch name.
 */
export const GATE1_QUEUE_DOCUMENTS = Object.freeze({
  Gate1QueueEntries: `query Gate1QueueEntries($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $branch) {
      entries(first: 100) {
        totalCount
        nodes { position headCommit { oid } baseCommit { oid } pullRequest { number headRefOid } }
      }
    }
  }
}`,
});
/**
 * D#845 ON-8f2a (A25): the parents of ONE commit named by its sha, as commit ids and their count: nothing else of the commit (no message, author, tree or file). The install step reads it to hold the
 * pushed commit to the job's base before it opens a pull request (the head is directly on the base in a pull request job, and a root commit in direct mode). Opt-in (`setupInstall`): no other client holds it.
 */
export const SETUP_INSTALL_DOCUMENTS = Object.freeze({
  CommitParents: `query CommitParents($owner: String!, $name: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) {
      ... on Commit {
        oid
        parents(first: 5) { totalCount nodes { oid } }
      }
    }
  }
}`,
  /**
   * D#845 C-A1 (A36): the names of what is at the repository root, in `docs`, `epics`, `.autonomous-team` and `.claude/commands` on the default branch's head, each with its kind: the setup's layout check reads it before a job is issued.
   * Names and kinds, and the object id of each file in `docs` and `epics` (to tell the plan's own PRD from another): no file content, no commit, no author. A folder that does not exist is null.
   */
  RepoLayout: `query RepoLayout($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    root: object(expression: "HEAD:") { ... on Tree { entries { name type mode } } }
    docs: object(expression: "HEAD:docs") { ... on Tree { entries { name type mode oid } } }
    epics: object(expression: "HEAD:epics") { ... on Tree { entries { name type mode oid } } }
    team: object(expression: "HEAD:.autonomous-team") { ... on Tree { entries { name type mode } } }
    commands: object(expression: "HEAD:.claude/commands") { ... on Tree { entries { name type mode } } }
  }
}`,
  /** D#845 ON-20a (A30): the install pull request's state, its head commit and, per file, the path, change type and added and deleted line counts (counts only: no patch, no content). */
  InstallPullRequest: `query InstallPullRequest($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number state merged headRefOid mergedBy { __typename login }
      files(first: 100, after: $cursor) { totalCount pageInfo { hasNextPage endCursor } nodes { path changeType additions deletions } }
    }
  }
}`,
});
/**
 * D#845 ON-8f2b (A26): the engine's 11 labels, as the engine's own label bootstrap script creates them (a test reads that script against this table). The install step creates them in the project's
 * repository after the engine's files are pushed, one call each. The call is allowed only with exactly one of these rows as its body, so a runner, a job or a person can never choose a label.
 */
/** D#845 ON-27f: the one label a brought issue carries in the private twin. */
export const FROM_PUBLIC_LABEL = "from-public";
/** D#845 ON-27f: a brought issue's body is at most this many characters: GitHub refuses an issue body over 65,536. */
export const BROUGHT_ISSUE_BODY_MAX = 65_536;
export const TWIN_SYNC_LABEL: Readonly<{ name: string; color: string; description: string }> = Object.freeze({ name: "fx-twin-sync", color: "5319E7", description: "Changes made on the public repository, brought into this private working copy" });
export const SETUP_INSTALL_LABELS: readonly Readonly<{ name: string; color: string; description: string }>[] = Object.freeze(
  [
    { name: "code-review-passed", color: "0E8A16", description: "Code review passed — ready for next gate" },
    { name: "code-review-needs-fix", color: "B60205", description: "Code review found issues — needs fixes" },
    { name: "acceptance-passed", color: "0E8A16", description: "Acceptance tests passed" },
    { name: "acceptance-failed", color: "B60205", description: "Acceptance tests failed" },
    { name: "security-review-passed", color: "0E8A16", description: "Security review passed" },
    { name: "security-needs-fix", color: "B60205", description: "Security review found issues — needs fixes" },
    { name: "browser-test-passed", color: "0E8A16", description: "Browser test passed — dashboard-conditional gate" },
    { name: "debater-confirmed", color: "0E8A16", description: "Debater pass confirmed — gate off by default" },
    { name: "SPEC_READY", color: "0E8A16", description: "Discussion spec is finalized — ready for implementation" },
    { name: "team-log", color: "1D76DB", description: "Marks the team-log tracking issue" },
    { name: "verification-substance-absent", color: "FBCA04", description: "Backend PR has no verification substance of any recognised shape — flags, does not block (D#2008)" },
  ].map((row) => Object.freeze(row)),
);

/**
 * D#845 ON-13a4 (A27): the finish phase's Discussion calls, on a client built with `setupFinish` only. Three fixed documents: the repository's node id, whether Discussions are on and its categories (names and ids);
 * the newest Discussions, of which the step reads only the number of one whose body carries our own marker (`<!-- fx-seed:<setup>:<row key> -->`) AND whose author is our own App (the author's type and login are all it
 * reads of a person), and drops everything else it sees; and the one write, creating a
 * Discussion. The write's body must end with that marker, so a runner, a job or a person can never choose what is posted, and it names no repository: only a node id this step just read.
 */
export const SETUP_FINISH_DOCUMENTS = Object.freeze({
  SeedTarget: `query SeedTarget($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    id
    hasDiscussionsEnabled
    discussionCategories(first: 25) { nodes { id name } }
  }
}`,
  SeedDiscussions: `query SeedDiscussions($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    discussions(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number body author { __typename login } }
    }
  }
}`,
  SeedCreateDiscussion: `mutation SeedCreateDiscussion($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
  createDiscussion(input: { repositoryId: $repositoryId, categoryId: $categoryId, title: $title, body: $body }) {
    discussion { number }
  }
}`,
});
/** The hidden marker that ends every seeded Discussion's body, and the one the team-log issue carries: ids of our own rows only. */
export const SEED_MARKER = /<!-- fx-seed:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[A-Z][A-Z0-9-]{0,15} -->$/;
export const TEAM_LOG_MARKER = /<!-- fx-team-log:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} -->$/;
export const TEAM_LOG_LABEL = "team-log";
/**
 * D#893 NS-C-B3 (A38, A39): the engine update's layout read and its pull request retitle, on a client built with `engineUpdate` ONLY, which holds these two entries and nothing else.
 * A38 is the one read of a file's text this fence lets through for a customer repository, and its path is fixed in the document: `.autonomous-team/engine-install.json` at the default branch's head, the engine's own
 * install record. It selects the record's size, whether the text was cut and the text, and no other file, ref or field. A39 sets the title and body of the update's own pull request, and only to the fixed texts below.
 */
export const ENGINE_INSTALL_RECORD_PATH = ".autonomous-team/engine-install.json";
/** The largest record the layout read accepts, in bytes: the real record is a few hundred. A larger one, or a cut one, reads as unknown. */
export const ENGINE_INSTALL_RECORD_MAX_BYTES = 65_536;
export const ENGINE_UPDATE_DOCUMENTS = Object.freeze({
  EngineInstallRecord: `query EngineInstallRecord($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    record: object(expression: "HEAD:${ENGINE_INSTALL_RECORD_PATH}") { ... on Blob { byteSize isTruncated text } }
  }
}`,
  /**
   * D#587 (A40): what the update merge needs to decide whether the update's own pull request may be merged now: the repository's default branch and which merge methods it allows, and of the pull request only its state,
   * draft flag, branch names, head commit, base, head repository, GitHub's own mergeable answer and merge state. No check, file, patch, comment, review text or author.
   * The checks are read by `EngineUpdateRequiredChecks`, on the one token that may read them.
   */
  EngineUpdateMerge: `query EngineUpdateMerge($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner defaultBranchRef { name } squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    pullRequest(number: $number) {
      number state merged isDraft headRefName headRefOid baseRefName mergeable mergeStateStatus
      headRepository { nameWithOwner }
      commits(last: 1) { nodes { commit { oid } } }
    }
  }
}`,
  /**
   * The head commit's checks: each one's name, state and whether the base branch requires it, never its output or annotations. Asked before a merge the cloud
   * makes (engine update, engine install, private twin publish) and for the update card, on its own read-only token (`checks: read`, `statuses: read`). The
   * same text, byte for byte, is pinned there (`@fx/github` `REQUIRED_CHECKS_READ_DOCUMENT`).
   */
  EngineUpdateRequiredChecks:
    "query EngineUpdateRequiredChecks($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid createdAt commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { ... on CheckRun { name status conclusion isRequired(pullRequestNumber: $number) } ... on StatusContext { context state isRequired(pullRequestNumber: $number) } } } } } } } } } }",
});
/** The two pull request bodies A39 takes, and the shape of the titles (`engineUpdatePullRequestText` writes them): fixed words and two versions. */
export const ENGINE_UPDATE_PR_BODIES: Readonly<{ update: string; migrate: string }> = Object.freeze({
  update: "Updates this project's engine files, as prepared on your machine. Review the files and merge to finish the update; the engine restarts on the new version after the merge.",
  migrate: "Moves this project's engine files to the new layout under .fulcrumaxe/engine/, as prepared on your machine. The migration report in that folder lists what moved and what was left where it was. Review the files and merge to finish the move; the engine restarts after the merge.",
});
const ENGINE_UPDATE_PR_TITLE = /^(?:Update the engine|Move the engine to the new layout)(?: \(v\d{1,6}\.\d{1,6}\.\d{1,6} to v\d{1,6}\.\d{1,6}\.\d{1,6}\))?$/;
const ALL_DOCUMENTS: Readonly<Record<string, string>> = Object.freeze({ ...ENGINE_UPDATE_DOCUMENTS, ...GITHUB_GRAPHQL_DOCUMENTS, ...SETUP_FINISH_DOCUMENTS, ...MERGE_QUEUE_READ_DOCUMENTS, ...GATE1_ATTEST_DOCUMENTS, ...GATE1_STATUS_DOCUMENTS, ...GATE1_QUEUE_DOCUMENTS, ...SETUP_INSTALL_DOCUMENTS });
export type GithubGraphqlOperation = keyof typeof GITHUB_GRAPHQL_DOCUMENTS | keyof typeof MERGE_QUEUE_READ_DOCUMENTS | keyof typeof GATE1_ATTEST_DOCUMENTS | keyof typeof GATE1_STATUS_DOCUMENTS | keyof typeof GATE1_QUEUE_DOCUMENTS | keyof typeof SETUP_INSTALL_DOCUMENTS | keyof typeof SETUP_FINISH_DOCUMENTS | keyof typeof ENGINE_UPDATE_DOCUMENTS;

/** D#6 CLOUD-POSTS-FX-GATE1 PR 0: the one label A14 may add, the one extra status context A7 takes on the attester's client, and its only descriptions. */
export const FX_GATE1_LABEL = "ci:full";
export const FX_GATE1_STATUS_CONTEXT = "fx-gate1";
export const FX_GATE1_DESCRIPTIONS = Object.freeze({
  success: "Gate 1: full public CI green (cloud)",
  failure: Object.freeze({
    ci_red: "Gate 1: full public CI failed (cloud)",
    ci_paths: "Gate 1: the change touches CI files (cloud)",
    foreign_app: "Gate 1: a required check was not run by GitHub Actions (cloud)",
  }),
});

/** One allowed call. `paths` are templates; `query` lists the only query keys; `body` says in words what the body must be. */
export interface LocalOnlyAllowlistEntry {
  id: string;
  method: "GET" | "POST" | "PATCH" | "PUT";
  paths: readonly string[];
  query: readonly string[];
  body: string;
  /** Present on an opt-in entry: it holds only on a client built with that option, and every other client refuses it. */
  only?: "gate1Attest" | "engineRemove" | "setupInstall" | "setupFinish" | "engineUpdate";
  /** An opt-in entry that ALSO holds on a client built with this read-only option (A17 alone). */
  alsoOn?: "gate1Status";
}

/** The calls R2b-3 makes (C22 section 6) and R3c adds (C35 section 3.3), nothing else. A test holds this list equal to the table in the Spec. */
export const LOCAL_ONLY_ALLOWLIST: readonly LocalOnlyAllowlistEntry[] = Object.freeze(
  [
    { id: "A1", method: "POST", paths: ["/graphql"], query: [], body: "{ query: one of the three fixed documents, variables: that document's schema }" },
    { id: "A2", method: "GET", paths: ["/repos/{owner}/{repo}", "/repositories/{id}"], query: [], body: "none" },
    { id: "A3", method: "GET", paths: ["/repos/{owner}/{repo}/pulls"], query: ["head", "base", "state", "per_page"], body: "none" },
    { id: "A4", method: "POST", paths: ["/repos/{owner}/{repo}/pulls"], query: [], body: "{ title, head, base, body, draft: boolean }" },
    { id: "A5", method: "PATCH", paths: ["/repos/{owner}/{repo}/pulls/{n}"], query: [], body: '{ state: "closed" }' },
    { id: "A6", method: "POST", paths: ["/app/installations/{id}/access_tokens"], query: [], body: "none, or { repository_ids: [the repo id] }" },
    { id: "A7", method: "POST", paths: ["/repos/{owner}/{repo}/statuses/{sha}"], query: [], body: '{ state, context: "fulcrumaxe/review", description }; with gate1Attest also { state: success|failure, context: "fx-gate1", description: a fixed one }' },
    { id: "A8", method: "GET", paths: ["/repos/{owner}/{repo}/branches/{branch}/protection"], query: [], body: "none" },
    { id: "A10", method: "PUT", paths: ["/repos/{owner}/{repo}/pulls/{n}/merge"], query: [], body: '{ sha, merge_method: "squash" }' },
    { id: "A11", method: "GET", paths: ["/repos/{owner}/{repo}/rules/branches/{branch}"], query: ["per_page", "page"], body: "none" },
    { id: "A12", method: "POST", paths: ["/graphql"], query: [], body: "{ query: MergeQueueRead, variables: exactly owner, name, branch }" },
    { id: "A13", method: "POST", paths: ["/graphql"], query: [], body: "{ query: MergeQueueEntry, variables: exactly owner, name, number }" },
    { id: "A14", method: "POST", paths: ["/repos/{owner}/{repo}/issues/{n}/labels"], query: [], body: '{ labels: ["ci:full"] }', only: "gate1Attest" },
    { id: "A15", method: "POST", paths: ["/graphql"], query: [], body: "{ query: Gate1CheckRuns, variables: exactly owner, name, sha, optional cursor }", only: "gate1Attest" },
    { id: "A16", method: "POST", paths: ["/graphql"], query: [], body: "{ query: Gate1LabelEvents, variables: exactly owner, name, number, optional cursor }", only: "gate1Attest" },
    { id: "A17", method: "POST", paths: ["/graphql"], query: [], body: "{ query: Gate1Status, variables: exactly owner, name, sha }", only: "gate1Attest", alsoOn: "gate1Status" },
    { id: "A18", method: "POST", paths: ["/graphql"], query: [], body: "{ query: Gate1QueueEntries, variables: exactly owner, name, branch }", only: "gate1Attest" },
    // D#845 ON-16b: the engine removal pull request, built through the data API. Opt-in (`engineRemove`); on that client ONLY these and A1 to A4 hold.
    { id: "A19", method: "GET", paths: ["/repos/{owner}/{repo}/pulls/{n}"], query: [], body: "none", only: "engineRemove" },
    { id: "A20", method: "GET", paths: ["/repos/{owner}/{repo}/git/trees/{sha}"], query: ["recursive"], body: "none", only: "engineRemove" },
    { id: "A21", method: "GET", paths: ["/repos/{owner}/{repo}/git/ref/heads/{branch}"], query: [], body: "none", only: "engineRemove" },
    { id: "A22", method: "POST", paths: ["/repos/{owner}/{repo}/git/trees"], query: [], body: "{ base_tree, tree: 1 to 500 entries: a deletion { path, mode, type: blob, sha: null }, or (CLAUDE.md and .gitignore only) an edit { path, mode, type: blob, content } }", only: "engineRemove" },
    { id: "A23", method: "POST", paths: ["/repos/{owner}/{repo}/git/commits"], query: [], body: "{ message, tree, parents: [one commit] }", only: "engineRemove" },
    { id: "A24", method: "POST", paths: ["/repos/{owner}/{repo}/git/refs"], query: [], body: "{ ref: refs/heads/fx/engine-remove-<major.minor.patch>, sha }", only: "engineRemove" },
    // D#845 ON-8f2a: the install step's one extra read, on a client built with `setupInstall` only.
    { id: "A25", method: "POST", paths: ["/graphql"], query: [], body: "{ query: CommitParents, variables: exactly owner, name, sha }", only: "setupInstall" },
    // D#845 ON-8f2b: the engine's labels, on the same opt-in client.
    { id: "A26", method: "POST", paths: ["/repos/{owner}/{repo}/labels"], query: [], body: "{ name, color, description }: exactly one row of SETUP_INSTALL_LABELS", only: "setupInstall" },
    // D#845 ON-13a4: the finish phase, on a client built with `setupFinish` only.
    { id: "A27", method: "POST", paths: ["/graphql"], query: [], body: "{ query: SeedTarget, SeedDiscussions or SeedCreateDiscussion, variables: that document's schema; a create body ends with the fx-seed marker }", only: "setupFinish" },
    { id: "A28", method: "GET", paths: ["/repos/{owner}/{repo}/issues"], query: ["labels", "state", "per_page"], body: "none; labels is required and is exactly team-log", only: "setupFinish" },
    { id: "A29", method: "POST", paths: ["/repos/{owner}/{repo}/issues"], query: [], body: '{ title, body ending with the fx-team-log marker, labels: ["team-log"] }', only: "setupFinish" },
    // D#845 ON-20a: the install pull request's file stats, on the same opt-in client. A10 is held on a setupInstall client only when it is pinned to one pull request and one head (`installMerge`).
    { id: "A30", method: "POST", paths: ["/graphql"], query: [], body: "{ query: InstallPullRequest, variables: exactly owner, name, number, optional cursor }", only: "setupInstall" },
    // D#845 ON-27d3: the twin's sync pull request carries one label, made with A26 (the one extra row, TWIN_SYNC_LABEL) and put on the pull request here.
    { id: "A31", method: "POST", paths: ["/repos/{owner}/{repo}/issues/{n}/labels"], query: [], body: '{ labels: ["fx-twin-sync"] }', only: "setupInstall" },
    // D#845 ON-27d3: the verified sync commit's changes against its parent, with a renamed file's old path (GitHub's REST compare, two 40-hex commit ids, no query).
    { id: "A32", method: "GET", paths: ["/repos/{owner}/{repo}/compare/{range}"], query: [], body: "none", only: "setupInstall" },
    // D#845 ON-27f: bringing one public issue into the private twin, on the same opt-in client (the `setup_labels` token: issues write, nothing else): the open issues (A33), one issue (A34), the one copy (A35).
    { id: "A33", method: "GET", paths: ["/repos/{owner}/{repo}/issues"], query: ["state", "per_page"], body: "none; state is required and is exactly open", only: "setupInstall" },
    { id: "A34", method: "GET", paths: ["/repos/{owner}/{repo}/issues/{n}"], query: [], body: "none", only: "setupInstall" },
    { id: "A35", method: "POST", paths: ["/repos/{owner}/{repo}/issues"], query: [], body: '{ title, body, labels: ["from-public"] }', only: "setupInstall" },
    // D#845 C-A1: the setup's layout check reads the names at the repository root, in docs and in epics (no content), on the same opt-in client.
    { id: "A36", method: "POST", paths: ["/graphql"], query: [], body: "{ query: RepoLayout, variables: exactly owner, name }", only: "setupInstall" },
    // D#845 C-A2: the one read of a file's text, on the removal client: the blob of CLAUDE.md or .gitignore, to take the engine's marked section out. Which blob is the builder's code (the fence cannot tie a sha to a path).
    { id: "A37", method: "GET", paths: ["/repos/{owner}/{repo}/git/blobs/{sha}"], query: [], body: "none", only: "engineRemove" },
    // D#893 NS-C-B3: the engine update's layout read and retitle, on a client built with `engineUpdate` only (it holds these two and nothing else).
    { id: "A38", method: "POST", paths: ["/graphql"], query: [], body: "{ query: EngineInstallRecord, variables: exactly owner, name }", only: "engineUpdate" },
    { id: "A39", method: "PATCH", paths: ["/repos/{owner}/{repo}/pulls/{n}"], query: [], body: "{ title, body }: a fixed engine update title shape and one of ENGINE_UPDATE_PR_BODIES", only: "engineUpdate" },
    // D#587: the engine update's own pull request, read before the cloud merges it (A10 on a client pinned to that one pull request and head).
    { id: "A40", method: "POST", paths: ["/graphql"], query: [], body: "{ query: EngineUpdateMerge, variables: exactly owner, name, number }", only: "engineUpdate" },
    { id: "A41", method: "POST", paths: ["/graphql"], query: [], body: "{ query: EngineUpdateRequiredChecks, variables: exactly owner, name, number }", only: "engineUpdate" },
  ].map((entry) => Object.freeze(entry) as LocalOnlyAllowlistEntry),
);

/**
 * The only entries an `engineRemove` client holds besides its own: the repository, the pull request list, A4 opening a pull request only from the removal branch,
 * and A1 narrowed to the PullRequestFiles read. Every other write is refused there. Known limit: that the commit holds deletions ONLY is the builder's code
 * (`buildEngineRemovalPr`), not the fence: A23 takes any tree sha, so the fence alone cannot tell a deletions-only tree from another.
 */
const ENGINE_REMOVE_BASE_IDS: readonly string[] = ["A1", "A2", "A3", "A4"];
const NOT_ALLOWLISTED = "not_allowlisted";
const ACCEPT_RULE = "accept";
/** The media type every forwarded call carries. */
const JSON_ACCEPT = "application/vnd.github+json";
const ACCEPT = /^application\/vnd\.github(?:\.v3)?\+json$/i;

const NAME = /^[a-z0-9_.-]{1,100}$/;
const DIGITS = /^\d{1,19}$/;
const PLACEHOLDERS: Readonly<Record<string, (segment: string) => boolean>> = {
  "{owner}": (s) => NAME.test(s) && s !== "." && s !== "..",
  "{repo}": (s) => NAME.test(s) && s !== "." && s !== "..",
  "{n}": (s) => DIGITS.test(s),
  "{id}": (s) => DIGITS.test(s),
  "{sha}": (s) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s),
  "{branch}": (s) => NAME.test(s) && s !== "." && s !== "..",
  "{range}": (s) => /^[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/.test(s),
};

function decoded(value: string): string {
  let out = value;
  for (let i = 0; i < 2; i++) {
    try {
      out = decodeURIComponent(out);
    } catch {
      // fx-swallow-ok: a malformed escape is read as written, and a path that still holds a percent sign matches no template
      return out;
    }
  }
  return out;
}

/** A query key or value, as a server reads it: decoded once. (A key spelled `%2568ead` is `%68ead` to a server, which is not `head`.) */
function decodedOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // fx-swallow-ok: a malformed escape is read as written, which matches no key and no value shape
    return value;
  }
}

/** The path's segments in canonical form and the query keys written in it, or null when the path cannot be read as one plain path. */
function canonical(path: string): { segments: string[]; keys: string[] } | null {
  const cut = path.search(/[?#]/);
  const pathPart = cut < 0 ? path : path.slice(0, cut);
  const queryPart = cut >= 0 && path[cut] === "?" ? path.slice(cut + 1).split("#")[0]! : "";
  const text = decoded(pathPart).toLowerCase();
  // After decoding, a query or fragment mark, a backslash or a control character would be read differently by a server than by us.
  if (/[?#\\\u0000-\u001f\u007f]/.test(text)) return null;
  const segments = text.split("/").filter((s) => s.length > 0);
  const keys = queryPart.length === 0 ? [] : queryPart.split("&").filter((p) => p.length > 0).map((p) => decodedOnce(p.split("=")[0]!));
  return { segments, keys };
}

function templateMatches(template: string, segments: readonly string[]): boolean {
  const parts = template.split("/").filter((s) => s.length > 0);
  if (parts.length !== segments.length) return false;
  return parts.every((part, i) => {
    const check = PLACEHOLDERS[part];
    return check ? check(segments[i]!) : part === segments[i];
  });
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
};
const hasExactKeys = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean => {
  const keys = Object.keys(value);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
};

const OWNER_OR_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,254}$/;
const CURSOR = /^[A-Za-z0-9+/=_-]{1,200}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The context of the platform's own commit status. A test in the pipeline package holds it equal to the gate's constant. */
export const LOCAL_ONLY_REVIEW_STATUS_CONTEXT = "fulcrumaxe/review";
const NODE_ID = /^[A-Za-z0-9_=+/-]{1,100}$/;
const str = (value: unknown, pattern: RegExp): boolean => typeof value === "string" && pattern.test(value) && !value.includes("..");
/** An owner or repository name: the pattern, and never `.` or `..` themselves (a name may hold two dots in a row). */
const ownerOrName = (value: unknown): boolean => typeof value === "string" && OWNER_OR_NAME.test(value) && value !== "." && value !== "..";
const positiveInt = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** The variables each fixed document takes. */
const VARIABLES: Readonly<Record<keyof typeof GITHUB_GRAPHQL_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  RunBranchState: (v) => hasExactKeys(v, ["owner", "name", "head", "base"]) && ownerOrName(v.owner) && ownerOrName(v.name) && str(v.head, REF_NAME) && str(v.base, REF_NAME),
  RunBranchCommits: (v) => hasExactKeys(v, ["owner", "name", "head", "base"]) && ownerOrName(v.owner) && ownerOrName(v.name) && str(v.head, REF_NAME) && str(v.base, REF_NAME),
  PullRequestFiles: (v) =>
    hasExactKeys(v, ["owner", "name", "number"], ["cursor"]) && ownerOrName(v.owner) && ownerOrName(v.name) && positiveInt(v.number) && (v.cursor === undefined || v.cursor === null || str(v.cursor, CURSOR)),
  MarkReady: (v) => hasExactKeys(v, ["id"]) && str(v.id, NODE_ID),
  CommitChecks: (v) =>
    hasExactKeys(v, ["owner", "name", "number"], ["cursor"]) && ownerOrName(v.owner) && ownerOrName(v.name) && positiveInt(v.number) && (v.cursor === undefined || v.cursor === null || str(v.cursor, CURSOR)),
};
const QUEUE_VARIABLES: Readonly<Record<keyof typeof MERGE_QUEUE_READ_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  MergeQueueRead: (v) => hasExactKeys(v, ["owner", "name", "branch"]) && ownerOrName(v.owner) && ownerOrName(v.name) && str(v.branch, REF_NAME),
  MergeQueueEntry: (v) => hasExactKeys(v, ["owner", "name", "number"]) && ownerOrName(v.owner) && ownerOrName(v.name) && positiveInt(v.number),
};
const optionalCursor = (v: Record<string, unknown>): boolean => v.cursor === undefined || v.cursor === null || str(v.cursor, CURSOR);
const GATE1_VARIABLES: Readonly<Record<keyof typeof GATE1_ATTEST_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  Gate1CheckRuns: (v) => hasExactKeys(v, ["owner", "name", "sha"], ["cursor"]) && ownerOrName(v.owner) && ownerOrName(v.name) && typeof v.sha === "string" && SHA.test(v.sha) && optionalCursor(v),
  Gate1LabelEvents: (v) => hasExactKeys(v, ["owner", "name", "number"], ["cursor"]) && ownerOrName(v.owner) && ownerOrName(v.name) && positiveInt(v.number) && optionalCursor(v),
};
const GATE1_STATUS_VARIABLES: Readonly<Record<keyof typeof GATE1_STATUS_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  Gate1Status: (v) => hasExactKeys(v, ["owner", "name", "sha"]) && ownerOrName(v.owner) && ownerOrName(v.name) && typeof v.sha === "string" && SHA.test(v.sha),
};
const SETUP_INSTALL_VARIABLES: Readonly<Record<keyof typeof SETUP_INSTALL_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  CommitParents: (v) => hasExactKeys(v, ["owner", "name", "sha"]) && ownerOrName(v.owner) && ownerOrName(v.name) && typeof v.sha === "string" && SHA.test(v.sha),
  RepoLayout: (v) => hasExactKeys(v, ["owner", "name"]) && ownerOrName(v.owner) && ownerOrName(v.name),
  InstallPullRequest: (v) => hasExactKeys(v, ["owner", "name", "number"], ["cursor"]) && ownerOrName(v.owner) && ownerOrName(v.name) && positiveInt(v.number) && optionalCursor(v),
};
const ENGINE_UPDATE_VARIABLES: Readonly<Record<keyof typeof ENGINE_UPDATE_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  EngineInstallRecord: (v) => hasExactKeys(v, ["owner", "name"]) && ownerOrName(v.owner) && ownerOrName(v.name),
  EngineUpdateMerge: (v) => hasExactKeys(v, ["owner", "name", "number"]) && ownerOrName(v.owner) && ownerOrName(v.name) && positiveInt(v.number),
  EngineUpdateRequiredChecks: (v) => hasExactKeys(v, ["owner", "name", "number"]) && ownerOrName(v.owner) && ownerOrName(v.name) && positiveInt(v.number),
};
const SETUP_FINISH_VARIABLES: Readonly<Record<keyof typeof SETUP_FINISH_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  SeedTarget: (v) => hasExactKeys(v, ["owner", "name"]) && ownerOrName(v.owner) && ownerOrName(v.name),
  SeedDiscussions: (v) => hasExactKeys(v, ["owner", "name"], ["cursor"]) && ownerOrName(v.owner) && ownerOrName(v.name) && optionalCursor(v),
  SeedCreateDiscussion: (v) =>
    hasExactKeys(v, ["repositoryId", "categoryId", "title", "body"]) && str(v.repositoryId, NODE_ID) && str(v.categoryId, NODE_ID) &&
    typeof v.title === "string" && seedTitleFits(v.title) && typeof v.body === "string" && seedBodyFits(v.body, SEED_MARKER),
};
/** A title of 1 to 256 characters with no control character; a body of at most 4000 characters ending with the marker the caller names (and holding no other comment). */
const seedTitleFits = (t: string): boolean => t.length >= 1 && t.length <= 256 && !/[\u0000-\u001f\u007f]/.test(t);
const seedBodyFits = (b: string, marker: RegExp): boolean => b.length <= 4000 && marker.test(b) && (b.match(/<!--/g) ?? []).length === 1;
const GATE1_QUEUE_VARIABLES: Readonly<Record<keyof typeof GATE1_QUEUE_DOCUMENTS, (v: Record<string, unknown>) => boolean>> = {
  Gate1QueueEntries: (v) => hasExactKeys(v, ["owner", "name", "branch"]) && ownerOrName(v.owner) && ownerOrName(v.name) && str(v.branch, REF_NAME),
};
const ENGINE_REMOVE_REF = /^refs\/heads\/fx\/engine-remove-[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/;
const TREE_PATH = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\u0000-\u001f\u007f\\]{1,500}$/;
const isSha = (v: unknown): boolean => typeof v === "string" && SHA.test(v);
/** The only two files whose text the removal may rewrite (the engine's marked sections), and the size of text it may write back. */
export const ENGINE_REMOVE_EDITABLE_PATHS: readonly string[] = Object.freeze(["CLAUDE.md", ".gitignore"]);
const ENGINE_REMOVE_EDIT_MAX = 1_048_576;
/** A22: deletions (sha null) of files and links, or an edit of text for CLAUDE.md or .gitignore only (a regular file), from one base tree. A23: one commit on one parent. A24: only the removal branch. */
const engineRemoveBodyFits = (id: string, body: unknown): boolean => {
  if (!isPlainObject(body)) return false;
  if (id === "A24") return hasExactKeys(body, ["ref", "sha"]) && typeof body.ref === "string" && ENGINE_REMOVE_REF.test(body.ref) && isSha(body.sha);
  if (id === "A23") return hasExactKeys(body, ["message", "tree", "parents"]) && typeof body.message === "string" && body.message.length >= 1 && body.message.length <= 500 && isSha(body.tree) && Array.isArray(body.parents) && body.parents.length === 1 && isSha(body.parents[0]);
  return (
    hasExactKeys(body, ["base_tree", "tree"]) && isSha(body.base_tree) && Array.isArray(body.tree) && body.tree.length >= 1 && body.tree.length <= 500 &&
    body.tree.every((e) => isPlainObject(e) && typeof e.path === "string" && TREE_PATH.test(e.path) && e.type === "blob" && (hasExactKeys(e, ["path", "mode", "type", "sha"]) ? (e.mode === "100644" || e.mode === "100755" || e.mode === "120000") && e.sha === null : hasExactKeys(e, ["path", "mode", "type", "content"]) && ENGINE_REMOVE_EDITABLE_PATHS.includes(e.path) && (e.mode === "100644" || e.mode === "100755") && typeof e.content === "string" && Buffer.byteLength(e.content, "utf8") <= ENGINE_REMOVE_EDIT_MAX))
  );
};
const FX_GATE1_FAILURE_DESCRIPTIONS: readonly string[] = Object.values(FX_GATE1_DESCRIPTIONS.failure);
/** A7's extra shape on the attester's client: `fx-gate1`, with success and the one success text, or failure and one of the failure texts. */
const gate1StatusFits = (body: Record<string, unknown>): boolean =>
  body.context === FX_GATE1_STATUS_CONTEXT &&
  ((body.state === "success" && body.description === FX_GATE1_DESCRIPTIONS.success) || (body.state === "failure" && typeof body.description === "string" && FX_GATE1_FAILURE_DESCRIPTIONS.includes(body.description)));

/** A body for the entry whose document is `documents[name]`: exactly { query, variables }, the query that document byte for byte. */
function documentBodyFits(body: unknown, documents: Readonly<Record<string, string>>, checks: Readonly<Record<string, (v: Record<string, unknown>) => boolean>>, only?: string): boolean {
  if (!isPlainObject(body) || !hasExactKeys(body, ["query", "variables"])) return false;
  const op = Object.keys(checks).find((name) => documents[name] === body.query);
  return op !== undefined && (only === undefined || op === only) && isPlainObject(body.variables) && checks[op]!(body.variables);
}

/** Whether the body has the shape the entry names. */
function bodyFits(entry: LocalOnlyAllowlistEntry, body: unknown, gate1Attest: boolean, engineRemove = false, anyMergeMethod = false): boolean {
  switch (entry.id) {
    case "A1":
      return documentBodyFits(body, GITHUB_GRAPHQL_DOCUMENTS, VARIABLES, engineRemove ? "PullRequestFiles" : undefined);
    case "A12":
      return documentBodyFits(body, MERGE_QUEUE_READ_DOCUMENTS, QUEUE_VARIABLES, "MergeQueueRead");
    case "A13":
      return documentBodyFits(body, MERGE_QUEUE_READ_DOCUMENTS, QUEUE_VARIABLES, "MergeQueueEntry");
    case "A14":
      return isPlainObject(body) && hasExactKeys(body, ["labels"]) && Array.isArray(body.labels) && body.labels.length === 1 && body.labels[0] === FX_GATE1_LABEL;
    case "A15":
      return documentBodyFits(body, GATE1_ATTEST_DOCUMENTS, GATE1_VARIABLES, "Gate1CheckRuns");
    case "A16":
      return documentBodyFits(body, GATE1_ATTEST_DOCUMENTS, GATE1_VARIABLES, "Gate1LabelEvents");
    case "A17":
      return documentBodyFits(body, GATE1_STATUS_DOCUMENTS, GATE1_STATUS_VARIABLES, "Gate1Status");
    case "A18":
      return documentBodyFits(body, GATE1_QUEUE_DOCUMENTS, GATE1_QUEUE_VARIABLES, "Gate1QueueEntries");
    case "A25":
      return documentBodyFits(body, SETUP_INSTALL_DOCUMENTS, SETUP_INSTALL_VARIABLES, "CommitParents");
    case "A36":
      return documentBodyFits(body, SETUP_INSTALL_DOCUMENTS, SETUP_INSTALL_VARIABLES, "RepoLayout");
    case "A38":
      return documentBodyFits(body, ENGINE_UPDATE_DOCUMENTS, ENGINE_UPDATE_VARIABLES, "EngineInstallRecord");
    case "A40":
      return documentBodyFits(body, ENGINE_UPDATE_DOCUMENTS, ENGINE_UPDATE_VARIABLES, "EngineUpdateMerge");
    case "A41":
      return documentBodyFits(body, ENGINE_UPDATE_DOCUMENTS, ENGINE_UPDATE_VARIABLES, "EngineUpdateRequiredChecks");
    case "A39":
      return isPlainObject(body) && hasExactKeys(body, ["title", "body"]) && typeof body.title === "string" && ENGINE_UPDATE_PR_TITLE.test(body.title) && (body.body === ENGINE_UPDATE_PR_BODIES.update || body.body === ENGINE_UPDATE_PR_BODIES.migrate);
    case "A27":
      return documentBodyFits(body, SETUP_FINISH_DOCUMENTS, SETUP_FINISH_VARIABLES);
    case "A29":
      return isPlainObject(body) && hasExactKeys(body, ["title", "body", "labels"]) && typeof body.title === "string" && seedTitleFits(body.title) && typeof body.body === "string" && seedBodyFits(body.body, TEAM_LOG_MARKER) && Array.isArray(body.labels) && body.labels.length === 1 && body.labels[0] === TEAM_LOG_LABEL;
    case "A30":
      return documentBodyFits(body, SETUP_INSTALL_DOCUMENTS, SETUP_INSTALL_VARIABLES, "InstallPullRequest");
    case "A26":
      return isPlainObject(body) && hasExactKeys(body, ["name", "color", "description"]) && [...SETUP_INSTALL_LABELS, TWIN_SYNC_LABEL].some((row) => row.name === body.name && row.color === body.color && row.description === body.description);
    case "A35":
      return isPlainObject(body) && hasExactKeys(body, ["title", "body", "labels"]) && typeof body.title === "string" && seedTitleFits(body.title) && typeof body.body === "string" && body.body.length <= BROUGHT_ISSUE_BODY_MAX && Array.isArray(body.labels) && body.labels.length === 1 && body.labels[0] === FROM_PUBLIC_LABEL;
    case "A31":
      return isPlainObject(body) && hasExactKeys(body, ["labels"]) && Array.isArray(body.labels) && body.labels.length === 1 && body.labels[0] === TWIN_SYNC_LABEL.name;
    case "A22":
    case "A23":
    case "A24":
      return engineRemoveBodyFits(entry.id, body);
    case "A4":
      return (
        isPlainObject(body) &&
        hasExactKeys(body, ["title", "head", "base", "body", "draft"]) &&
        typeof body.title === "string" && body.title.length >= 1 && body.title.length <= 256 &&
        str(body.head, REF_NAME) &&
        (!engineRemove || (typeof body.head === "string" && ENGINE_REMOVE_REF.test(`refs/heads/${body.head}`))) &&
        str(body.base, REF_NAME) &&
        typeof body.body === "string" && body.body.length <= 65536 &&
        typeof body.draft === "boolean"
      );
    case "A7":
      if (!isPlainObject(body) || !hasExactKeys(body, ["state", "context", "description"])) return false;
      if (gate1Attest && gate1StatusFits(body)) return true;
      return (
        (body.state === "success" || body.state === "failure" || body.state === "pending" || body.state === "error") &&
        body.context === LOCAL_ONLY_REVIEW_STATUS_CONTEXT &&
        typeof body.description === "string" && body.description.length <= 140
      );
    case "A10":
      return isPlainObject(body) && hasExactKeys(body, ["sha", "merge_method"]) && typeof body.sha === "string" && SHA.test(body.sha) && (body.merge_method === "squash" || (anyMergeMethod && (body.merge_method === "merge" || body.merge_method === "rebase")));
    case "A5":
      return isPlainObject(body) && hasExactKeys(body, ["state"]) && body.state === "closed";
    case "A6": {
      if (body === undefined || body === null) return true;
      if (!isPlainObject(body)) return false;
      if (Object.keys(body).length === 0) return true;
      return hasExactKeys(body, ["repository_ids"]) && Array.isArray(body.repository_ids) && body.repository_ids.length === 1 && positiveInt(body.repository_ids[0]);
    }
    default:
      // The GETs: no body at all.
      return body === undefined || body === null;
  }
}

const QUERY_VALUES: Readonly<Record<string, (value: string) => boolean>> = {
  head: (v) => REF_NAME.test(v) && !v.includes(".."),
  base: (v) => REF_NAME.test(v) && !v.includes(".."),
  recursive: (v) => v === "1",
  state: (v) => v === "open" || v === "closed" || v === "all",
  labels: (v) => v === TEAM_LOG_LABEL,
  per_page: (v) => /^\d{1,3}$/.test(v) && Number(v) >= 1 && Number(v) <= 100,
  page: (v) => /^\d{1,3}$/.test(v) && Number(v) >= 1 && Number(v) <= 100,
};

/**
 * D#845 ON-20a: the one repository, pull request and head commit an install merge may name. A client with this pin holds A10 and nothing else, and A10 only for exactly this repository, number and `sha`;
 * a `setupInstall` client without it holds no A10 at all.
 */
export interface InstallMergePin {
  owner: string;
  name: string;
  number: number;
  sha: string;
  /** D#587: the merge method the call must name; absent is `squash`, the only one the install merge uses. The engine update merge names the one its repository allows. */
  method?: "squash" | "merge" | "rebase";
}

/** The rule a call breaks, or null when it is on the allowlist. `not_allowlisted` for anything the list does not hold; `accept` for a media type other than JSON. */
export function localOnlyViolation(req: Pick<GithubRequest, "method" | "path" | "query" | "headers" | "body">, exclude: readonly string[] = [], options: { gate1Attest?: boolean; gate1Status?: boolean; engineRemove?: boolean; engineUpdate?: boolean; setupInstall?: boolean; setupFinish?: boolean; markReadyOnly?: boolean; installMerge?: InstallMergePin } = {}): string | null {
  const pin = options.installMerge;
  const engineRemove = options.engineRemove === true;
  const engineUpdate = options.engineUpdate === true;
  const gate1Attest = options.gate1Attest === true;
  const gate1Status = options.gate1Status === true;
  const setupInstall = options.setupInstall === true;
  const setupFinish = options.setupFinish === true;
  const markReadyOnly = options.markReadyOnly === true;
  if (typeof req.method !== "string" || typeof req.path !== "string") return NOT_ALLOWLISTED;
  const where = canonical(foldContinuationBranchPath(req.path));
  if (where === null) return NOT_ALLOWLISTED;
  const entry = LOCAL_ONLY_ALLOWLIST.find((e) => !exclude.includes(e.id) && (!markReadyOnly || (e.id === "A1" && documentBodyFits(req.body, GITHUB_GRAPHQL_DOCUMENTS, VARIABLES, "MarkReady"))) && (pin !== undefined ? e.id === "A10" : !(setupInstall && e.id === "A10")) && (engineUpdate ? e.only === "engineUpdate" : e.only === "engineUpdate" ? false : engineRemove ? e.only === "engineRemove" || ENGINE_REMOVE_BASE_IDS.includes(e.id) : e.only !== "engineRemove" && (e.only === undefined || (e.only === "setupInstall" ? setupInstall : e.only === "setupFinish" ? setupFinish : gate1Attest || (gate1Status && e.alsoOn === "gate1Status")))) && e.method === req.method && e.paths.some((template) => templateMatches(template, where.segments)) && bodyFits(e, req.body, gate1Attest, engineRemove, pin?.method !== undefined) && (pin === undefined || e.id !== "A10" || (where.segments[1] === pin.owner.toLowerCase() && where.segments[2] === pin.name.toLowerCase() && where.segments[4] === String(pin.number) && isPlainObject(req.body) && req.body.sha === pin.sha && req.body.merge_method === (pin.method ?? "squash"))));
  if (!entry) return NOT_ALLOWLISTED;

  const given = Object.entries(req.query ?? {});
  for (const key of [...where.keys, ...given.map(([k]) => k)]) if (!entry.query.includes(key)) return NOT_ALLOWLISTED;
  for (const [key, value] of given) if (!QUERY_VALUES[key]?.(String(value))) return NOT_ALLOWLISTED;
  // A key written in the path carries a value too; it is held to the same shape.
  const cut = req.path.search(/[?#]/);
  // A28 lists issues: without the label it would list every issue of the repository, so the label is REQUIRED, and as a query key (never written in the path).
  if (entry.id === "A28" && (cut >= 0 || (req.query ?? {}).labels !== TEAM_LOG_LABEL)) return NOT_ALLOWLISTED;
  // A33 lists issues: only the open ones, as a query key (never written in the path).
  if (entry.id === "A33" && (cut >= 0 || (req.query ?? {}).state !== "open")) return NOT_ALLOWLISTED;
  if (cut >= 0 && req.path[cut] === "?") {
    for (const pair of req.path.slice(cut + 1).split("#")[0]!.split("&").filter((p) => p.length > 0)) {
      const [rawKey, ...rest] = pair.split("=");
      if (!QUERY_VALUES[decodedOnce(rawKey!)]?.(decodedOnce(rest.join("=")))) return NOT_ALLOWLISTED;
    }
  }

  for (const [name, value] of Object.entries(req.headers ?? {})) {
    if (name.toLowerCase() === "accept" && !ACCEPT.test(value)) return ACCEPT_RULE;
  }
  return null;
}

/** The wrapped client: `request` for the REST calls on the allowlist, and `graphql` for the three fixed documents. */
export interface LocalOnlyGithub extends GithubClient {
  /**
   * Runs one of the fixed documents by name. The caller never supplies query text: an unknown name (including a prototype key such as
   * `toString`) is refused as `not_allowlisted`, and the variables are held to that document's schema by the same check as every call.
   * The answer is GitHub's, as received: a GraphQL error arrives as status 200 with an `errors` array, so the caller must read it.
   */
  graphql(op: GithubGraphqlOperation, variables: Readonly<Record<string, unknown>>): Promise<GithubResponse>;
}

/**
 * Wraps `inner`: every call is checked first, and one the allowlist does not hold throws `LocalOnlyGithubError` without reaching `inner`.
 * `exclude` leaves entries out of the list for this client (by id): the client for a paired repository's code repository leaves out A10, so the
 * cloud cannot call merge on it at all and a runner or a person merges there. `gate1Attest` turns on the opt-in entries (A14 to A16, and A7's
 * `fx-gate1` shape) for this client only. `markReadyOnly` (D#845 ON-24a, FU-322) narrows a client to A1 with the one `MarkReady` document, whatever else the other options would allow.
 * The `setup_ready` client, which holds contents write, is built with it.
 * `gate1Status` turns on A17 alone (a read), and nothing that writes.
 */
export function localOnlyGithub(inner: GithubClient, options: { exclude?: readonly string[]; gate1Attest?: boolean; gate1Status?: boolean; engineRemove?: boolean; engineUpdate?: boolean; setupInstall?: boolean; setupFinish?: boolean; markReadyOnly?: boolean; installMerge?: InstallMergePin } = {}): LocalOnlyGithub {
  const installMerge = options.installMerge;
  if (installMerge !== undefined && !(ownerOrName(installMerge.owner) && ownerOrName(installMerge.name) && Number.isSafeInteger(installMerge.number) && installMerge.number >= 1 && SHA.test(installMerge.sha) && (installMerge.method === undefined || installMerge.method === "squash" || installMerge.method === "merge" || installMerge.method === "rebase"))) throw new TypeError("localOnlyGithub: installMerge needs a repository, a pull request number and a commit id");
  const exclude = options.exclude ?? [];
  const gate1Attest = options.gate1Attest === true;
  const gate1Status = options.gate1Status === true;
  const engineRemove = options.engineRemove === true;
  const engineUpdate = options.engineUpdate === true;
  const setupInstall = options.setupInstall === true;
  const setupFinish = options.setupFinish === true;
  const markReadyOnly = options.markReadyOnly === true;
  const send = (req: GithubRequest): Promise<GithubResponse> => {
    const rule = localOnlyViolation(req, exclude, { gate1Attest, gate1Status, engineRemove, engineUpdate, setupInstall, setupFinish, markReadyOnly, ...(installMerge === undefined ? {} : { installMerge }) });
    if (rule !== null) return Promise.reject(new LocalOnlyGithubError(rule));
    const hasAccept = Object.keys(req.headers ?? {}).some((name) => name.toLowerCase() === "accept");
    return inner.request(hasAccept ? req : { ...req, headers: { ...req.headers, accept: JSON_ACCEPT } });
  };
  return {
    request: send,
    ...(inner.close === undefined ? {} : { close: () => inner.close!() }),
    graphql(op, variables) {
      if (typeof op !== "string" || !Object.hasOwn(ALL_DOCUMENTS, op)) return Promise.reject(new LocalOnlyGithubError(NOT_ALLOWLISTED));
      return send({ method: "POST", path: "/graphql", body: { query: ALL_DOCUMENTS[op], variables } });
    },
  };
}

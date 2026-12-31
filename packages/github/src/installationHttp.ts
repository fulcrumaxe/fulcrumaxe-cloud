import type { AppCredentialsSource } from "./appCredentials.js";
import { ADD_DISCUSSION_COMMENT_DOCUMENT, type RetractionSurface } from "./retraction.js";
import { GH_OWNER_LOGIN_RE, GH_REPO_NAME_RE } from "./eventMapper.js";
import { CHECK_ANNOTATIONS_PERMISSIONS, ENGINE_CHECKS_READ_PERMISSIONS, getInstallationToken, ISSUE_READ_PERMISSIONS, PLANE_PARITY_PERMISSIONS, RECEIPT_BLOCK_PERMISSIONS, RETRACTION_PERMISSIONS, REVERT_PR_PERMISSIONS, SETUP_FINISH_PERMISSIONS, SETUP_LABELS_PERMISSIONS, SETUP_READY_PERMISSIONS, type AccessTokenRequester, type InstallationTokenCache } from "./installationToken.js";
import { REVERT_PR_DOCUMENT, revertPrVariables } from "./revertPr.js";
import { MERGE_ARM_READ_DOCUMENT, pinnedMergeGateBody, pinnedMergeQueueReadBody, pinnedRequiredChecksBody } from "./mergeGateGraphql.js";
import { DISABLE_AUTO_MERGE_DOCUMENT, LEAK_DISMISS_MESSAGE } from "./leakDetector.js";

/**
 * D#483 P3: an HTTP client for ONE repository's GitHub API, authenticated as the write App's installation, for the stage
 * driver's own calls (it is not the gh-proxy: nothing here forwards a sandbox's request).
 *
 *   - `read`       finds the executor's pull request and lists its changed files. Token: metadata:read and
 *                  pull_requests:read, one repository.
 *   - `merge_gate` the merge gate: check runs, statuses and branch protection (reads), the platform's commit status and
 *                  the merge (writes). Token: the `merge_gate` purpose's fixed permission set (installationToken.ts).
 *   - `runner_pr`  D#6 R2b-3e: the cloud's own pull request for a `runner_local` run (find, open as a draft, read its changed
 *                  paths, mark ready, close), and the repository's branch state, through `POST /graphql` as well as the
 *                  repository's REST paths. Token: metadata:read, contents:read (GraphQL refs need it), pull_requests:write,
 *                  one repository. Because contents:read could otherwise reach file contents, this kind has its own exact list:
 *                  `POST /graphql`, `GET` the repository, `GET` and `POST` its `/pulls`, and `PATCH /pulls/<digits>`; every other
 *                  method and path is `path_refused` (D#845 ON-27d3 adds one read: `GET compare/<40 hex>...<40 hex>`, no query). Which GraphQL documents and bodies are sent is `localOnlyGithub`'s job
 *                  (runner-cloud's `createRunPullRequestPort` applies it itself), since this package cannot see them.
 *
 *                  A restack also uses it for a stacked piece's private pull request (apps/web/lib/github/runnerPullRequest.ts `createAppPrRetarget`): list the open pull requests of one head, and `PATCH` the base to the default branch.
 *
 *   - `repo_map`   D#600 CX-3a: the repository's file tree at one commit, for the prompt's repository map. Token: metadata:read and
 *                  contents:read, one repository. Because contents:read could otherwise reach file contents, this kind has its own
 *                  exact list, GET only: the repository, one branch ref, one tree and one blob by id, and one compare of two commit ids. Not commits, not `contents`.
 *                  Also read by the restack's wait (apps/web/lib/github/defaultHoldsParent.ts): the default branch's ref, the one compare for the merge base and three trees.
 *
 *   - `branch_delete` D#598 P1f-5d: removes ONE branch of a private repository and nothing else. Token: the `branch_delete` purpose
 *                  (`contents: write`, one repository, minted fresh and revoked by `close()`). The client is pinned to the one branch it was
 *                  opened for, which must be one of the shapes the platform pushes (`fx/issue-<n>`, a planned PR child's `fx/<parent#>-<key>`, or `fx/<run id>-g<generation>`), and
 *                  allows exactly: `GET` the repository, `GET` that branch's ref, and `DELETE` that branch's ref ONCE. A push, a second
 *                  branch, a second delete and every other path are refused before a token is used.
 *
 *   - `branch_sync` FIXROUND-BASE-SYNC: brings ONE private pull request branch up to date with its base. Token: the `branch_sync` purpose (`contents: write`,
 *                  `pull_requests: read`, one repository, minted fresh and revoked by `close()`). The client is pinned to the branch (one of the two shapes the
 *                  platform pushes) and the pull request number it was opened for, and allows exactly: `GET` the repository, `GET` that pull request, `GET` a
 *                  branch ref, and `POST /merges` ONCE, whose body is exactly `base` = the pinned branch, `head` = a commit id and `commit_message`.
 *
 *   - `receipt_block` D#7 DP6a (C22 B4): the decision-receipt block in ONE pull request's body. Token: the `receipt_block` purpose (`pull_requests: write`, `checks: read`,
 *                  one repository). The client is pinned to the pull request number it was opened for, and allows exactly: `GET` that pull request (to read the current
 *                  body), `PATCH` it with a JSON body whose only key is `body` (a string), and `GET /commits/<sha>/check-runs`. Every other method, path and body key is
 *                  refused before a request is sent.
 *   - `revert_pr`  D#7 DP7-2w: a draft revert of ONE merged pull request. Token: the `revert_pr` purpose (`contents: write`, `pull_requests: write`, one repository, fresh, revoked by `close()`).
 *                  Pinned to the pull request number it was opened for; allows exactly `GET` that pull request (its node id is read from the answer) and `POST /graphql` ONCE,
 *                  whose body is the pinned document (revertPr.ts) with that node id, `draft` true and the fixed title and body. Anything else is `path_refused` before a request is sent.
 *
 *   - `setup_labels` D#845 ON-8f2b: the install step's creation of the engine's labels in ONE customer repository, which `runner_pr` cannot do (its path list holds no `/labels` and its token holds no `issues` write).
 *                  Token: the `setup_labels` purpose (`issues: write` and `metadata: read`, one repository, minted fresh and revoked by `close()`). The client allows exactly `POST /repos/<owner>/<name>/labels`
 *                  with a JSON body of exactly `name`, `color` and `description` (strings) and no query; there is no read (a label that exists answers 422, which the caller counts as made). Everything else is `path_refused`.
 *   - `twin_issue` D#845 ON-27f: bringing one public issue into a private twin: the ONE copy in the twin's private repository. Token: the `setup_labels` purpose (`issues: write` and `metadata: read`, one repository, fresh, revoked by `close()`).
 *                  The client allows exactly `POST /repos/<owner>/<name>/issues` with a body of exactly `title`, `body` and `labels: ["from-public"]` and no query. Nothing else, so no read, no label and no other issue route. Its repository is the
 *                  one the caller opened it for, which the cloud takes from the twin's own row.
 *   - `item_issue_open` The issue a person asks for, for a work item with none (migration 1276). Token: the `setup_labels` purpose (`issues: write` and `metadata: read`, one repository, fresh, revoked by `close()`).
 *                  Allows exactly: `GET` the repository, `GET` its issues with `state=all` and a `creator` (and optionally `since`, `per_page`), and `POST` one issue with a body of exactly `title` and `body`.
 *   - `issue_read` D#845 ON-27f (FU-324): the read of a twin's PUBLIC repository's issues. Token: the `issue_read` purpose (`issues: read` and `metadata: read`, one repository, fresh, revoked by `close()`). GET alone, and exactly two
 *                  routes: `GET /repos/<owner>/<name>/issues` with `state=open` (and optionally `per_page`), and `GET /repos/<owner>/<name>/issues/<n>`. Everything else is `path_refused`; the shared `read` kind is not widened.
 *   - `repo_signals` D#291 PI-6b: the project interview's read of the shape of ONE repository, on the read-only (`team_readonly`) App ONLY: a client for any other App kind is refused before a token is minted. Token: the
 *                  `preview_read` purpose (cached like any `preview_read` one; the path list below is the boundary, since that token holds contents:read). GET alone, no query, no body, and
 *                  exactly: `languages`, the root `contents` listing, `contents/<one of package.json, pyproject.toml, go.mod, Cargo.toml>` and `contents/<a README name>`. Everything else is `path_refused`, and its log line never carries GitHub's message.
 *   - `check_annotations` what a failed check said, for a fix round. Token: the `check_annotations` purpose (`checks: read`, `pull_requests: read`, one repository, fresh, revoked by `close()`). GET alone, three routes:
 *                  `commits/<40 hex>/check-runs`, `check-runs/<digits>/annotations` and `pulls/<digits>/files`. Everything else is `path_refused`.
 *   - `retraction` D#7 DP7b-w: a correction on the ONE surface a deprecation notice was recorded on. Token: the `retraction` purpose (one key, by surface: `contents: write` for a
 *                  release, `issues: write` for a comment, `discussions: write` for a Discussion; one repository, minted fresh and revoked by `close()`). The client is pinned to
 *                  the surface it was opened for and allows exactly: a release, `GET` it and `PATCH` it once with a body whose only key is `body`; a comment, `POST /issues/<n>/comments`
 *                  once with a body whose only key is `body`; a Discussion, `POST /graphql` once with exactly the pinned discussion-comment mutation document and the pinned node id.
 *
 *   - `leak_response` D#845 TR-10: the host-side answer to a bot act on a twin's PUBLIC repository: dismiss ONE review, or disable auto-merge on ONE pull request. Token: the `receipt_block` purpose (`pull_requests: write` and
 *                  `checks: read`, one repository; the same set, so the same token cache). The client is pinned to the pull request it was opened for and to ONE action, and allows exactly that action once:
 *                  `PUT /pulls/<n>/reviews/<id>/dismissals` with a body whose only key is the fixed `message`, or `POST /graphql` with exactly the pinned `disablePullRequestAutoMerge` document and the pinned node id.
 *
 * What it keeps, so a bug in a caller cannot widen it:
 *   - the host is api.github.com and the path must start with `/repos/<owner>/<name>/` for the repository the client was
 *     opened for: any other path throws before a token is used;
 *   - a path may hold only URL-path characters (no `..`, no query or fragment: query goes in `query`). The one exception is
 *     `mergeGateCompareAllowed` below: a `merge_gate` client's three-dot compare of a base and an explicit head commit;
 *   - redirects are an error, every call has a timeout, a non-JSON body reads as `null`;
 *   - the optional `log` hears the method, the path with the repository masked, the status and, for an error status,
 *     GitHub's own `message` cut short. It never hears a token, a header or a request body.
 */

export type InstallationHttpKind = "check_annotations" | "read" | "merge_gate" | "runner_pr" | "repo_map" | "branch_delete" | "branch_sync" | "receipt_block" | "retraction" | "revert_pr" | "plane_parity" | "setup_labels" | "twin_issue" | "item_issue_close" | "item_issue_open" | "issue_read" | "engine_checks_read" | "setup_finish" | "setup_ready" | "repo_signals" | "leak_response";

export interface InstallationHttpRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Starts with `/repos/<owner>/<name>/`; `runner_pr` may also name `/graphql` (POST only). */
  path: string;
  query?: Readonly<Record<string, string | number>>;
  body?: unknown;
}
export interface InstallationHttpResponse {
  status: number;
  body: unknown;
}
export interface InstallationHttp {
  /** Resolves for any HTTP status; rejects only on a transport failure (or a request this client refuses). */
  request(req: InstallationHttpRequest): Promise<InstallationHttpResponse>;
  /** A `branch_delete` client revokes its token here (`DELETE /installation/token`); it never throws. Other kinds have nothing to release. */
  close?(): Promise<void>;
}

export interface InstallationHttpLogEntry {
  method: string;
  path: string;
  status: number;
  message: string | null;
}

export interface InstallationHttpDeps {
  resolveInstallation: (repoId: string) => Promise<{ installationId: number; appKind: string } | null>;
  appCredentials: AppCredentialsSource;
  requester: AccessTokenRequester;
  cache: InstallationTokenCache;
  fetchImpl?: typeof fetch;
  log?: (entry: InstallationHttpLogEntry) => void;
}

export interface InstallationHttpTarget {
  repoId: string;
  owner: string;
  name: string;
  /**
   * D#6 R3c: lets a `read` or `merge_gate` client send `POST /graphql` (and nothing else beyond its own list). Off by default. Only a
   * caller that puts the client behind `localOnlyGithub` sets it: this package cannot see which document or variables are sent, so the
   * fence, not this flag, decides what a GraphQL call may ask for. A `runner_pr` client always may.
   */
  allowGraphql?: boolean;
  /** `branch_delete` only: the one branch the client may read and delete. Required for that kind, refused for every other. */
  branch?: string;
  /** `branch_sync` and `receipt_block` only: the one pull request the client may read (and, for `receipt_block`, update). Required for those kinds, refused for every other. */
  prNumber?: number;
  /** `retraction` only: the one surface the client may write to. Required for that kind, refused for every other. */
  retraction?: RetractionSurface;
  /** `leak_response` only: the one action the client may take, on `prNumber`. Required for that kind, refused for every other. */
  leak?: { kind: "dismiss_review"; reviewId: number } | { kind: "disable_auto_merge"; nodeId: string };
}

/**
 * The branches the platform pushes to a private repository: the item's pull request branch (`fx/issue-<n>`, or a planned PR child's `fx/<parent#>-<key>`, D#483 S5-b2c-3),
 * or a runner run's branch. Nothing else is ever deleted. Whose branch it is, is decided by the grant's recorded head and the caller, never by this shape.
 */
export const DELETABLE_BRANCH = /^fx\/(?:issue-[1-9][0-9]{0,9}|[1-9][0-9]{0,11}-[a-z0-9-]{1,32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-g[1-9][0-9]{0,5})$/;

const CALL_TIMEOUT_MS = 15_000;
const RUNNER_PR_PERMISSIONS = Object.freeze({ metadata: "read", contents: "read", pull_requests: "write" } as const);
const REPO_MAP_PERMISSIONS = Object.freeze({ metadata: "read", contents: "read" } as const);
const GRAPHQL_PATH = "/graphql";
const PATH_RE = /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.~%:/@+=-]*$/;
/** A branch ref read for `branch_sync`: `git/ref/heads/<name>`, the name made of the characters a branch the platform follows can hold. */
const BRANCH_REF_PATH = /^git\/ref\/heads\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,5}$/;
/** The longest comment or release body a `retraction` client sends (GitHub's own cap is 65536). */
export const RETRACTION_BODY_MAX = 20_000;
const NODE_ID_RE = /^[A-Za-z0-9_=-]{1,200}$/;
const validRetractionSurface = (s: RetractionSurface): boolean =>
  s.kind === "release" ? Number.isSafeInteger(s.releaseId) && s.releaseId >= 1 : s.kind === "comment" ? Number.isSafeInteger(s.number) && s.number >= 1 : s.kind === "discussion" && NODE_ID_RE.test(s.discussionId);
/** The files a `repo_signals` client may read at the repository root (mirrors `SIGNAL_FILES` and the README name in @fx/interview; a test in @fx/api holds the two together). */
const SIGNAL_FILE_NAMES: ReadonlySet<string> = new Set(["package.json", "pyproject.toml", "go.mod", "Cargo.toml"]);
const SIGNAL_README_RE = /^README(?:\.(?:md|markdown|txt|rst))?$/i;
/** `repo_signals`: GET, no query, no body, and one of the fixed reads below the repository. Plain string checks, no backtracking. */
export function repoSignalsAllowed(method: string, path: string, query: Readonly<Record<string, string>> | undefined, body: unknown, prefix: string): boolean {
  if (method !== "GET" || query !== undefined || body !== undefined || !path.startsWith(prefix)) return false;
  const rest = path.slice(prefix.length);
  if (rest === "languages" || rest === "contents") return true;
  if (!rest.startsWith("contents/")) return false;
  const name = rest.slice("contents/".length);
  return SIGNAL_FILE_NAMES.has(name) || (name.length <= 20 && SIGNAL_README_RE.test(name));
}
const MESSAGE_RE = /[^\x20-\x7e]/g;

/** Kinds whose log line never carries GitHub's own `message` (method, masked path and status only). Per kind, so each new write kind opts in. Shared by `revert_pr` and `retraction`. */
const QUIET_ERROR_KINDS: ReadonlySet<InstallationHttpKind> = new Set<InstallationHttpKind>(["revert_pr", "retraction", "plane_parity", "repo_signals", "leak_response"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export class InstallationHttpError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`installationHttp: ${reason}`);
    this.name = "InstallationHttpError";
    this.reason = reason;
  }
}

/**
 * The one path with `..` in it that any kind may send, and only a `merge_gate` client: GitHub's three-dot compare, `GET compare/<base>...<head>`, where
 * each side is a commit id or a branch name of plain segments (letters, digits, `_`, `-`, and single dots inside a segment; no empty segment, no leading or
 * trailing dot, no `%`, at most ten segments). So the only `..` in the path is the separator itself: no `..` segment, no two-dot or four-dot compare, no
 * trailing slash; and a path ending `.diff` or `.patch` is refused whatever the head is. No body; the query is empty or exactly `per_page=1`. The merge gate
 * reads a merge base, ahead/behind counts and a pull request's change set this way (the public content check of a paired item, the ordering overlap, the
 * merge queue's refresh and conflict reads, the merge-only recheck); its token already holds `contents`, so a compare reaches nothing the token could not.
 * A `runner_local` repository's client is a `merge_gate` client behind runner-cloud's `localOnlyGithub`, whose allowlist holds no compare: it stays refused there.
 */
const COMPARE_REF = "[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*(?:/[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*){0,9}";
const MERGE_GATE_COMPARE_RE = new RegExp(`^compare/${COMPARE_REF}\\.\\.\\.${COMPARE_REF}$`);
export function mergeGateCompareAllowed(method: string, path: string, query: Readonly<Record<string, string>> | undefined, body: unknown, prefix: string): boolean {
  if (method !== "GET" || body !== undefined || !path.startsWith(prefix) || /\.(?:diff|patch)$/i.test(path)) return false;
  if (!MERGE_GATE_COMPARE_RE.test(path.slice(prefix.length))) return false;
  const keys = query === undefined ? [] : Object.keys(query);
  return keys.length === 0 || (keys.length === 1 && keys[0] === "per_page" && query!["per_page"] === "1");
}

/** D#845 ON-27d3 (A32): the one compare a `runner_pr` client may read, `compare/<40 hex>...<40 hex>` with no query. The token already holds contents:read, so it reaches nothing the token could not. */
const RUNNER_PR_COMPARE_RE = /^compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/;
export function runnerPrCompareAllowed(method: string, path: string, query: Readonly<Record<string, string>> | undefined, body: unknown, prefix: string): boolean {
  return method === "GET" && body === undefined && (query === undefined || Object.keys(query).length === 0) && path.startsWith(prefix) && RUNNER_PR_COMPARE_RE.test(path.slice(prefix.length));
}

/**
 * The one compare a `repo_map` client may read, `compare/<40 hex>...<40 hex>` with no query and no body: the restack's wait asks it for a merge base. The token
 * holds contents:read and may already read any blob by id, so the answer's patches reach nothing it could not.
 */
export function repoMapCompareAllowed(method: string, path: string, query: Readonly<Record<string, string>> | undefined, body: unknown, prefix: string): boolean {
  return runnerPrCompareAllowed(method, path, query, body, prefix);
}

/** The only REST calls a `runner_pr` client may make (the allowlist A2 to A5 of runner-cloud's `localOnlyGithub`, at path level). */
function runnerPrAllowed(method: string, path: string, prefix: string): boolean {
  const repoRoot = prefix.slice(0, -1);
  if (method === "GET") return path === repoRoot || path === `${prefix}pulls`;
  if (method === "POST") return path === `${prefix}pulls`;
  if (method === "PATCH") return path.startsWith(`${prefix}pulls/`) && /^\d+$/.test(path.slice(prefix.length + "pulls/".length));
  return false;
}

/** The only REST calls a `setup_finish` client may make: the issue list and one issue create (and `POST /graphql`, whose documents `localOnlyGithub` fixes). */
function setupFinishAllowed(method: string, path: string, prefix: string): boolean {
  return path === `${prefix}issues` && (method === "GET" || method === "POST");
}

/** The only REST calls a `repo_map` client may make: the repository, one branch ref, one tree and one blob (by 40-hex id), and `repoMapCompareAllowed`. */
function repoMapAllowed(method: string, path: string, prefix: string): boolean {
  if (method !== "GET") return false;
  if (path === prefix.slice(0, -1)) return true;
  const rest = path.startsWith(prefix) ? path.slice(prefix.length) : "";
  return /^git\/(trees|blobs)\/[0-9a-f]{40}$/.test(rest) || /^git\/ref\/heads\/[A-Za-z0-9._/-]{1,200}$/.test(rest);
}

/**
 * The only calls a `plane_parity` client may make (GET only; the token holds `contents: read`, so this exact list is the security boundary):
 * the repository (no trailing slash), the ref `heads/main` and no other, one recursive tree by 40-hex id, and a commit list from a 40-hex id: the public side
 * `per_page` 1 to 30, the private side `per_page=100` with `page` 1 or 2. Commit lists, refs and trees carry ids, parents and paths, never a diff. There is
 * deliberately no `compare` (its answer holds every changed file's `patch`, so it would reach file content), no `contents`, blob, archive or raw path, no other
 * query key, and no write. The generic `..` refusal applies to every path of this kind.
 */
const HEX40 = "[0-9a-f]{40}";
const PARITY_TREE_RE = new RegExp(`^git/trees/${HEX40}$`);
const PARITY_SHA_RE = new RegExp(`^${HEX40}$`);
/** A plain branch name (D#845 TR-8: a twin's public repository may have any default branch, not only main). Slash-separated segments of letters, digits, `.`, `_`, `-`; no `..`, no `.lock` ending. */
const PARITY_BRANCH_RE = /^(?!.*\.\.)(?!.*\.lock(?:\/|$))[A-Za-z0-9][A-Za-z0-9._-]{0,60}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,60}){0,3}$/;
export function planeParityAllowed(method: string, path: string, query: Readonly<Record<string, string>> | undefined, prefix: string): boolean {
  if (method !== "GET") return false;
  // The repository path has no trailing slash; everything below it must name something.
  const rest = path === prefix.slice(0, -1) ? "" : path.startsWith(prefix) && path.length > prefix.length ? path.slice(prefix.length) : null;
  if (rest === null) return false;
  const keys = query === undefined ? [] : Object.keys(query).sort();
  const val = (k: string): string => query![k]!;
  if (rest === "" || (rest.startsWith("git/ref/heads/") && PARITY_BRANCH_RE.test(rest.slice(14)))) return keys.length === 0;
  if (PARITY_TREE_RE.test(rest)) return keys.join() === "recursive" && val("recursive") === "1";
  if (rest === "commits") {
    if (!(keys.includes("sha") && PARITY_SHA_RE.test(val("sha")))) return false;
    if (keys.join() === "per_page,sha") return /^[0-9]{1,2}$/.test(val("per_page")) && Number(val("per_page")) >= 1 && Number(val("per_page")) <= 30;
    return keys.join() === "page,per_page,sha" && val("per_page") === "100" && (val("page") === "1" || val("page") === "2");
  }
  return false;
}

export function createInstallationHttp(deps: InstallationHttpDeps): (kind: InstallationHttpKind, target: InstallationHttpTarget) => Promise<InstallationHttp> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  /** `DELETE /installation/token` with the token itself as the bearer; a failure leaves the token to lapse at GitHub's own expiry. */
  const revokeInstallationToken = async (token: string): Promise<void> => {
    try {
      await fetchImpl("https://api.github.com/installation/token", {
        method: "DELETE",
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "fulcrumaxe-cloud", "x-github-api-version": "2022-11-28" },
        redirect: "error",
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch {
      // fx-swallow-ok: a revoke that cannot be made leaves the token to lapse at GitHub's own expiry; nothing else can use it (it never leaves this closure)
    }
  };

  return async (kind, target) => {
    if (!GH_OWNER_LOGIN_RE.test(target.owner) || !GH_REPO_NAME_RE.test(target.name)) throw new InstallationHttpError("invalid_coordinates");
    if ((kind === "branch_sync" || kind === "receipt_block" || kind === "revert_pr" || kind === "leak_response") !==(target.prNumber !== undefined) || (target.prNumber !== undefined && !(Number.isSafeInteger(target.prNumber) && target.prNumber >= 1))) throw new InstallationHttpError("invalid_coordinates");
    if ((kind === "branch_delete" || kind === "branch_sync") !== (target.branch !== undefined) || (target.branch !== undefined && !DELETABLE_BRANCH.test(target.branch))) throw new InstallationHttpError("invalid_coordinates");
    if ((kind === "leak_response") !== (target.leak !== undefined) || (target.leak !== undefined && !(target.leak.kind === "dismiss_review" ? Number.isSafeInteger(target.leak.reviewId) && target.leak.reviewId >= 1 : target.leak.kind === "disable_auto_merge" && NODE_ID_RE.test(target.leak.nodeId)))) throw new InstallationHttpError("invalid_coordinates");
    if ((kind === "retraction") !== (target.retraction !== undefined) || (target.retraction !== undefined && !validRetractionSurface(target.retraction))) throw new InstallationHttpError("invalid_coordinates");
    const installation = await deps.resolveInstallation(target.repoId);
    if (!installation) throw new InstallationHttpError("no_installation");
    // `repo_signals` reads through the read-only App and no other: the kind checks the installation's own record, whatever the caller believed.
    if (kind === "repo_signals" && installation.appKind !== "team_readonly") throw new InstallationHttpError("installation_not_readonly");
    const token = await getInstallationToken({
      installationId: installation.installationId,
      appKind: installation.appKind,
      purpose: kind === "retraction" ? "retraction" : kind === "merge_gate" ? "merge_gate" : kind === "branch_delete" ? "branch_delete" : kind === "branch_sync" ? "branch_sync" : kind === "receipt_block" ? "receipt_block" : "run",
      role: kind === "retraction" ? "retraction" : kind === "merge_gate" ? "merge_gate" : kind === "branch_delete" ? "branch_delete" : kind === "branch_sync" ? "branch_sync" : kind === "receipt_block" ? "receipt_block" : kind === "runner_pr" ? "runner_pr" : kind === "repo_map" ? "repo_map" : "pr_read",
      scope: { repositories: [target.name], permissions: kind === "retraction" ? RETRACTION_PERMISSIONS[target.retraction!.kind] : kind === "merge_gate" ? {} : kind === "receipt_block" ? RECEIPT_BLOCK_PERMISSIONS : kind === "runner_pr" ? RUNNER_PR_PERMISSIONS : kind === "repo_map" ? REPO_MAP_PERMISSIONS : { metadata: "read", pull_requests: "read" } },
      appCredentials: deps.appCredentials,
      requester: deps.requester,
      cache: deps.cache,
      ...(kind === "branch_delete" || kind === "branch_sync" || kind === "retraction" ? { revoke: revokeInstallationToken } : {}),
      // D#7 DP7-2w: the `revert_pr` purpose, its fixed permission set and its revoke (these override the generic choices above).
      // D#598 P1d-2: the `plane_parity` purpose and its fixed read set, revoked on close.
      // D#845 TR-10: `leak_response` mints the `receipt_block` purpose's fixed set (pull_requests: write, checks: read), the narrowest existing one that can dismiss a review and disable auto-merge. Cached like that purpose; the client below is what narrows it.
      ...(kind === "leak_response" ? { purpose: "receipt_block" as const, role: "receipt_block", scope: { repositories: [target.name] as [string], permissions: RECEIPT_BLOCK_PERMISSIONS } } : {}),
      ...(kind === "plane_parity" ? { purpose: "plane_parity" as const, role: "plane_parity", scope: { repositories: [target.name] as [string], permissions: PLANE_PARITY_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
      ...(kind === "revert_pr" ? { purpose: "revert_pr" as const, role: "revert_pr", scope: { repositories: [target.name] as [string], permissions: REVERT_PR_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
      // D#845 ON-8f2b: the `setup_labels` purpose, its fixed permission set and its revoke.
      // D#845 ON-13a4 (FU-261): the `setup_finish` purpose, its fixed permission set and its revoke: fresh for each client, never cached, revoked by `close()`.
      ...(kind === "setup_finish" ? { purpose: "setup_finish" as const, role: "setup_finish", scope: { repositories: [target.name] as [string], permissions: SETUP_FINISH_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
      // D#845 ON-24a (FU-322): the `setup_ready` purpose (contents and pull requests write, one repository): fresh for each client, never cached, revoked by `close()`.
      ...(kind === "setup_ready" ? { purpose: "setup_ready" as const, role: "setup_ready", scope: { repositories: [target.name] as [string], permissions: SETUP_READY_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
      // D#291 PI-6b: the `preview_read` purpose for the read-only App, in its own cache role.
      ...(kind === "repo_signals" ? { purpose: "preview_read" as const, role: "repo_signals" } : {}),
      ...(kind === "issue_read" ? { purpose: "issue_read" as const, role: "issue_read", scope: { repositories: [target.name] as [string], permissions: ISSUE_READ_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
      ...(kind === "check_annotations" ? { purpose: "check_annotations" as const, role: "check_annotations", scope: { repositories: [target.name] as [string], permissions: CHECK_ANNOTATIONS_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
      ...(kind === "engine_checks_read" ? { purpose: "engine_checks_read" as const, role: "engine_checks_read", scope: { repositories: [target.name] as [string], permissions: ENGINE_CHECKS_READ_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
      ...(kind === "setup_labels" || kind === "twin_issue" || kind === "item_issue_close" || kind === "item_issue_open" ? { purpose: "setup_labels" as const, role: "setup_labels", scope: { repositories: [target.name] as [string], permissions: SETUP_LABELS_PERMISSIONS }, revoke: revokeInstallationToken } : {}),
    });
    const prefix = `/repos/${target.owner}/${target.name}/`;
    // The repository itself (`GET /repos/<owner>/<name>`, no trailing slash) is also allowed, for GET only: D#6 R3b reads its `private` flag.
    const repoRoot = prefix.slice(0, -1);
    let deleted = false;
    /** `revert_pr` only: the pinned pull request's node id, read from the answer to the one GET; the mutation may name nothing else. */
    let revertNodeId: string | undefined;
    let revertSent = false;
    /** `merge_gate` only: node ids this client's own arm read of its own repository answered. Auto-merge is switched off for these and no other. */
    const readNodeIds = new Set<string>();

    return {
      async close() {
        if (kind === "branch_delete" || kind === "branch_sync" || kind === "retraction" || kind === "revert_pr" || kind === "plane_parity" || kind === "setup_labels" || kind === "twin_issue" || kind === "item_issue_close" || kind === "item_issue_open" || kind === "issue_read" || kind === "engine_checks_read" || kind === "check_annotations" || kind === "setup_finish" || kind === "setup_ready") await revokeInstallationToken(token);
      },
      async request(raw) {
        // Snapshot every field of the request exactly once; from here on only the snapshot is used (checks, URL, body, log), so a caller's accessor
        // or `toJSON` cannot answer one thing to a check and another to the send. The body is a JSON round trip: the checked value IS the sent bytes.
        const method: unknown = raw.method;
        const path: unknown = raw.path;
        const rawQuery: unknown = raw.query;
        const rawBody: unknown = raw.body;
        if (typeof method !== "string" || typeof path !== "string" || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new InstallationHttpError("path_refused");
        let snapBody: unknown;
        try {
          const text = rawBody === undefined ? undefined : JSON.stringify(rawBody);
          snapBody = text === undefined ? undefined : JSON.parse(text);
        } catch {
          // fx-swallow-ok: a body that cannot be serialized is refused before anything is sent
          throw new InstallationHttpError("path_refused");
        }
        // Query values become strings here, once: a value whose `toString` changes between calls cannot pass a check as one thing and be sent as another.
        const queryText: Record<string, string> | undefined =
          rawQuery === undefined || rawQuery === null ? undefined : Object.fromEntries(Object.entries(rawQuery as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
        const req = { method: method as typeof raw.method, path, query: queryText, body: snapBody };
        const graphql = (kind === "runner_pr" || kind === "setup_finish" || kind === "setup_ready" || kind === "retraction" || target.allowGraphql === true) && req.method === "POST" && req.path === GRAPHQL_PATH;
        // `revert_pr` may name `/graphql` too, but only the one exact mutation checked below.
        // D#694 B5a: the hosted `merge_gate` client may send `POST /graphql` only for one of eight pinned documents (mergeGateGraphql.ts); never a blanket flag.
        // D#694 B7-2: the hosted `read` client may send the one queue read (MERGE_QUEUE_READ_DOCUMENT) and no other document, with the same checks.
        const pinnedBody = (kind === "merge_gate" || kind === "read") && req.method === "POST" && req.path === GRAPHQL_PATH && req.query === undefined ? (kind === "merge_gate" ? pinnedMergeGateBody : pinnedMergeQueueReadBody)(req.body, { owner: target.owner, name: target.name }) : undefined;
        const pinnedGate = pinnedBody !== undefined;
        // The one pinned document that names a pull request by node id: never one from a row, a webhook or a request, only one read here just before.
        if (pinnedBody !== undefined && pinnedBody["query"] === DISABLE_AUTO_MERGE_DOCUMENT && !readNodeIds.has((pinnedBody["variables"] as { id: string }).id)) throw new InstallationHttpError("path_refused");
        const allowed = graphql || pinnedGate || (kind === "engine_checks_read" && req.path === GRAPHQL_PATH) ||((kind === "revert_pr" || kind === "leak_response") && req.method === "POST" && req.path === GRAPHQL_PATH) || (req.method === "GET" && req.path === repoRoot) || (req.path.startsWith(prefix) && PATH_RE.test(req.path));
        if (!allowed || (req.path.includes("..") && !((kind === "merge_gate" && mergeGateCompareAllowed(req.method, req.path, req.query, req.body, prefix)) || (kind === "runner_pr" && runnerPrCompareAllowed(req.method, req.path, req.query, req.body, prefix)) || (kind === "repo_map" && repoMapCompareAllowed(req.method, req.path, req.query, req.body, prefix))))) throw new InstallationHttpError("path_refused");
        // `plane_parity` holds contents:read, so it gets its own EXACT list (no compare, no contents, no other ref).
        if (kind === "plane_parity" && !planeParityAllowed(req.method, req.path, req.query, prefix)) throw new InstallationHttpError("path_refused");
        // `repo_signals` holds contents:read (and issues:read, which `preview_read` carries), so it gets its own EXACT list: the languages, the root listing and the few named files.
        if (kind === "repo_signals" && !repoSignalsAllowed(req.method, req.path, req.query, req.body, prefix)) throw new InstallationHttpError("path_refused");
        // `runner_pr` holds contents:read, so it gets its own EXACT list rather than the prefix rule above (CWE-284): a caller that
        // names this kind must not be able to read file contents, patches or commits. Everything else is refused here, PUT included.
        if (kind === "runner_pr" && !(graphql || runnerPrAllowed(req.method, req.path, prefix) || runnerPrCompareAllowed(req.method, req.path, req.query, req.body, prefix))) throw new InstallationHttpError("path_refused");
        // `setup_finish` holds issues and discussions write, so it gets an exact list too: `POST /graphql`, `GET` and `POST` of the repository's issues. Nothing else, PUT and PATCH included.
        if (kind === "setup_finish" && !(graphql || setupFinishAllowed(req.method, req.path, prefix))) throw new InstallationHttpError("path_refused");
        // `setup_ready` holds contents:write, so it may send `POST /graphql` and nothing else (the one document is fixed by the fence in front of it: `localOnlyGithub` `markReadyOnly`). No REST call at all.
        if (kind === "setup_ready" && !graphql) throw new InstallationHttpError("path_refused");
        // `setup_labels` holds issues:write, so it gets the narrowest list there is: create a label, with exactly the three fields of one label row.
        if (kind === "setup_labels") {
          const b = req.body;
          const create =
            req.method === "POST" && req.path === `${prefix}labels` && req.query === undefined && isRecord(b) && Object.keys(b).sort().join() === "color,description,name" &&
            typeof b["name"] === "string" && typeof b["color"] === "string" && typeof b["description"] === "string";
          // D#845 ON-27d3: and the one label the twin's sync pull request carries, put on a pull request of this repository.
          const label = req.method === "POST" && req.path.startsWith(`${prefix}issues/`) && req.path.endsWith("/labels") && /^[1-9][0-9]{0,9}$/.test(req.path.slice(`${prefix}issues/`.length, -"/labels".length)) && req.query === undefined && isRecord(b) && Object.keys(b).join() === "labels" && Array.isArray(b["labels"]) && b["labels"].length === 1 && b["labels"][0] === "fx-twin-sync";
          if (!create && !label) throw new InstallationHttpError("path_refused");
        }
        // `item_issue_close` holds issues:write, so it gets the narrowest list there is: read one issue by number, and close it as completed. Nothing else.
        if (kind === "item_issue_close") {
          const number = req.path.startsWith(`${prefix}issues/`) ? req.path.slice(`${prefix}issues/`.length) : "";
          const b = req.body;
          const read = req.method === "GET" && b === undefined;
          const close = req.method === "PATCH" && isRecord(b) && Object.keys(b).sort().join() === "state,state_reason" && b["state"] === "closed" && b["state_reason"] === "completed";
          if (!/^[1-9][0-9]{0,9}$/.test(number) || req.query !== undefined || !(read || close)) throw new InstallationHttpError("path_refused");
        }
        // `item_issue_open` holds issues:write: read the repository (is it public), list the issues one login opened (to find one whose answer was lost), and open
        // one issue with exactly a title and a body. No label, no edit, no comment, no other route.
        if (kind === "item_issue_open") {
          const b = req.body;
          const q = req.query;
          const repository = req.method === "GET" && req.path === repoRoot && b === undefined && q === undefined;
          const mine = req.method === "GET" && req.path === `${prefix}issues` && b === undefined && q !== undefined && q["state"] === "all" && typeof q["creator"] === "string" && Object.keys(q).every((k) => k === "state" || k === "creator" || k === "since" || k === "per_page");
          const open = req.method === "POST" && req.path === `${prefix}issues` && q === undefined && isRecord(b) && Object.keys(b).sort().join() === "body,title" && typeof b["title"] === "string" && typeof b["body"] === "string";
          if (!repository && !mine && !open) throw new InstallationHttpError("path_refused");
        }
        // `check_annotations`: three reads of this repository and nothing else.
        if (kind === "check_annotations" && !(req.method === "GET" && req.body === undefined && req.path.startsWith(prefix) && /^(commits\/[0-9a-f]{40}\/check-runs|check-runs\/[1-9][0-9]{0,18}\/annotations|pulls\/[1-9][0-9]{0,9}\/files)$/.test(req.path.slice(prefix.length)))) throw new InstallationHttpError("path_refused");
        // `engine_checks_read`: `POST /graphql` with the one pinned document, for this repository. Nothing else.
        if (kind === "engine_checks_read" && !(req.method === "POST" && req.path === GRAPHQL_PATH && req.query === undefined && pinnedRequiredChecksBody(req.body, { owner: target.owner, name: target.name }) !== undefined)) throw new InstallationHttpError("path_refused");
        // `issue_read` holds issues:read, so it gets the narrowest list there is: the open issues, and one issue by number; GET only.
        if (kind === "issue_read") {
          const issues = `${prefix}issues`;
          const list = req.method === "GET" && req.path === issues && req.body === undefined && req.query !== undefined && req.query["state"] === "open" && Object.keys(req.query).every((k) => k === "state" || k === "per_page");
          const one = req.method === "GET" && req.path.startsWith(`${issues}/`) && /^[1-9][0-9]{0,9}$/.test(req.path.slice(issues.length + 1)) && req.query === undefined && req.body === undefined;
          if (!list && !one) throw new InstallationHttpError("path_refused");
        }
        // `twin_issue` holds issues:write, so it gets the narrowest list there is: open the one copy, with exactly title, body and the one label.
        if (kind === "twin_issue") {
          const b = req.body;
          const copy =
            req.method === "POST" && req.path === `${prefix}issues` && req.query === undefined && isRecord(b) && Object.keys(b).sort().join() === "body,labels,title" && typeof b["title"] === "string" && typeof b["body"] === "string" &&
            Array.isArray(b["labels"]) && b["labels"].length === 1 && b["labels"][0] === "from-public";
          if (!copy) throw new InstallationHttpError("path_refused");
        }
        // `repo_map` holds contents:read, so it too gets an exact list (no `contents`, commits or archives, and no `..` but the one compare of two commit ids).
        if (kind === "repo_map" && !(repoMapAllowed(req.method, req.path, prefix) || repoMapCompareAllowed(req.method, req.path, req.query, req.body, prefix))) throw new InstallationHttpError("path_refused");
        // `branch_delete` holds contents:write, so it gets the narrowest list there is: read the one branch, delete the one branch, once.
        if (kind === "branch_delete") {
          const read = req.method === "GET" && (req.path === repoRoot || req.path === `${prefix}git/ref/heads/${target.branch}`);
          const remove = req.method === "DELETE" && req.path === `${prefix}git/refs/heads/${target.branch}` && req.query === undefined && req.body === undefined;
          if (!read && !remove) throw new InstallationHttpError("path_refused");
          if (remove && deleted) throw new InstallationHttpError("already_used");
          if (remove) deleted = true;
        }
        // `branch_sync` holds contents:write, so it gets an exact list too: the pull request, a branch ref, and one merge into the pinned branch.
        if (kind === "branch_sync") {
          const read = req.method === "GET" && req.query === undefined && (req.path === repoRoot || req.path === `${prefix}pulls/${target.prNumber}` || BRANCH_REF_PATH.test(req.path.slice(prefix.length)));
          const b = req.body as Record<string, unknown> | undefined;
          const merge =
            req.method === "POST" && req.path === `${prefix}merges` && req.query === undefined && typeof b === "object" && b !== null && Object.keys(b).sort().join() === "base,commit_message,head" &&
            b["base"] === target.branch && typeof b["head"] === "string" && /^[0-9a-f]{40}$/.test(b["head"]) && typeof b["commit_message"] === "string";
          if (!read && !merge) throw new InstallationHttpError("path_refused");
          if (merge && deleted) throw new InstallationHttpError("already_used");
          if (merge) deleted = true;
        }
        // `receipt_block` holds pull_requests:write, so it gets an exact list: the one pull request (read, and a PATCH whose only key is `body`) and a commit's check runs.
        if (kind === "receipt_block") {
          const b = req.body as Record<string, unknown> | undefined;
          const pr = req.path === `${prefix}pulls/${target.prNumber}` && req.query === undefined;
          const readPr = req.method === "GET" && pr && b === undefined;
          const writePr = req.method === "PATCH" && pr && typeof b === "object" && b !== null && !Array.isArray(b) && Object.keys(b).join() === "body" && typeof b["body"] === "string";
          const runs = req.method === "GET" && b === undefined && req.path.startsWith(`${prefix}commits/`) && /^[0-9a-f]{40}\/check-runs$/.test(req.path.slice(prefix.length + "commits/".length));
          if (!readPr && !writePr && !runs) throw new InstallationHttpError("path_refused");
        }
        // `retraction` holds a write on ONE surface, so it gets an exact list for that surface alone (see the header): everything else, and a second write, is refused.
        if (kind === "retraction") {
          const s = target.retraction!;
          const b = req.body as Record<string, unknown> | undefined;
          const obj = typeof b === "object" && b !== null && !Array.isArray(b);
          const bodyOnly = obj && Object.keys(b).join() === "body" && typeof b["body"] === "string" && b["body"].length <= RETRACTION_BODY_MAX;
          const v = obj ? (b["variables"] as Record<string, unknown> | null | undefined) : undefined;
          const read = s.kind === "release" && req.method === "GET" && req.path === `${prefix}releases/${s.releaseId}` && req.query === undefined && b === undefined;
          const write =
            req.query === undefined &&
            ((s.kind === "release" && req.method === "PATCH" && req.path === `${prefix}releases/${s.releaseId}` && bodyOnly) ||
              (s.kind === "comment" && req.method === "POST" && req.path === `${prefix}issues/${s.number}/comments` && bodyOnly) ||
              (s.kind === "discussion" && req.method === "POST" && req.path === GRAPHQL_PATH && obj && Object.keys(b).sort().join() === "query,variables" && b["query"] === ADD_DISCUSSION_COMMENT_DOCUMENT &&
                typeof v === "object" && v !== null && Object.keys(v).sort().join() === "body,discussionId" && v["discussionId"] === s.discussionId && typeof v["body"] === "string" && v["body"].length <= RETRACTION_BODY_MAX));
          if (!read && !write) throw new InstallationHttpError("path_refused");
          if (write && deleted) throw new InstallationHttpError("already_used");
          if (write) deleted = true;
        }
        // `leak_response` holds pull_requests:write, so it gets the narrowest list there is: its one action, once (see the header).
        if (kind === "leak_response") {
          const l = target.leak!;
          const b = req.body as Record<string, unknown> | undefined;
          const v = isRecord(b) ? b["variables"] : undefined;
          const dismiss =
            l.kind === "dismiss_review" && req.method === "PUT" && req.path === `${prefix}pulls/${target.prNumber}/reviews/${l.reviewId}/dismissals` && req.query === undefined && isRecord(b) && Object.keys(b).join() === "message" && b["message"] === LEAK_DISMISS_MESSAGE;
          const disable =
            l.kind === "disable_auto_merge" && req.method === "POST" && req.path === GRAPHQL_PATH && req.query === undefined && isRecord(b) && Object.keys(b).sort().join() === "query,variables" && b["query"] === DISABLE_AUTO_MERGE_DOCUMENT &&
            isRecord(v) && JSON.stringify(v) === JSON.stringify({ id: l.nodeId });
          if (!dismiss && !disable) throw new InstallationHttpError("path_refused");
          if (deleted) throw new InstallationHttpError("already_used");
          deleted = true;
        }
        // `revert_pr` holds contents:write and pull_requests:write, so it gets the narrowest list there is: read the one pull request, then send the one pinned mutation, once.
        if (kind === "revert_pr") {
          const b = req.body as Record<string, unknown> | undefined;
          const v = isRecord(b) ? b["variables"] : undefined;
          const readPr = req.method === "GET" && req.path === `${prefix}pulls/${target.prNumber}` && req.query === undefined && b === undefined;
          const mutate =
            req.method === "POST" && req.path === GRAPHQL_PATH && req.query === undefined && isRecord(b) && Object.keys(b).sort().join() === "query,variables" && b["query"] === REVERT_PR_DOCUMENT &&
            revertNodeId !== undefined && isRecord(v) && JSON.stringify(v) === JSON.stringify(revertPrVariables(revertNodeId));
          if (!readPr && !mutate) throw new InstallationHttpError("path_refused");
          if (mutate && revertSent) throw new InstallationHttpError("path_refused");
          if (mutate) revertSent = true;
        }
        if (kind === "read" && req.method !== "GET" && !graphql && !pinnedGate) throw new InstallationHttpError("method_refused");
        // PATCH is for `runner_pr` (closing a pull request), and a few exact ones; the other kinds never needed it and never get it.
        if (req.method === "PATCH" && kind !== "runner_pr" && kind !== "receipt_block" && kind !== "retraction" && kind !== "merge_gate" && kind !== "item_issue_close") throw new InstallationHttpError("method_refused");
        // D#598 P3c: `merge_gate` (pull_requests:write) may PATCH one thing: a pull request's base, a body of exactly `{ base }`. Any other body, a query, or any other path is refused.
        if (kind === "merge_gate" && req.method === "PATCH") {
          const b = req.body as Record<string, unknown> | undefined;
          if (!(req.query === undefined && req.path.startsWith(`${prefix}pulls/`) && /^\d+$/.test(req.path.slice(prefix.length + "pulls/".length)) && isRecord(b) && Object.keys(b).join() === "base" && typeof b["base"] === "string" && b["base"] !== "")) throw new InstallationHttpError("method_refused");
        }
        // DELETE is for `branch_delete` alone, and only on its pinned ref (checked above).
        if (req.method === "DELETE" && kind !== "branch_delete") throw new InstallationHttpError("method_refused");
        if (kind === "runner_pr" && req.method === "PUT") throw new InstallationHttpError("method_refused");
        const sendBody = pinnedBody ?? req.body; // a pinned body is the checked copy, so the bytes sent are the bytes checked
        const url = new URL(`https://api.github.com${req.path}`);
        for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, String(v));
        let res: Response;
        try {
          res = await fetchImpl(url, {
            method: req.method,
            headers: {
              accept: "application/vnd.github+json",
              authorization: `Bearer ${token}`,
              ...(kind === "branch_delete" || kind === "receipt_block" || kind === "retraction" || kind === "revert_pr" || kind === "plane_parity" || kind === "setup_labels" || kind === "twin_issue" || kind === "item_issue_open" || kind === "issue_read" || kind === "repo_signals" || kind === "setup_finish" || kind === "setup_ready" || kind === "leak_response" ? { "user-agent": "fulcrumaxe-cloud" } : {}),
              "x-github-api-version": "2022-11-28",
              ...(sendBody !== undefined ? { "content-type": "application/json" } : {}),
            },
            body: sendBody === undefined ? undefined : JSON.stringify(sendBody),
            redirect: "error",
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          });
        } catch (err) {
          // fx-swallow-ok: rethrown as a fixed-message error; the original's text can carry the request URL and headers
          // A moved issue answers 301, which is refused (`redirect: "error"`): for this kind that is not passing trouble, so it is named apart.
          if (kind === "item_issue_close" && (err as { cause?: { message?: unknown } } | null)?.cause?.message === "unexpected redirect") throw new InstallationHttpError("redirect_refused");
          throw new InstallationHttpError("request_failed");
        }
        const text = await res.text();
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          // fx-swallow-ok: a body that is not JSON reads as null, which every caller treats as "not the shape expected"
          body = null;
        }
        const message = !QUIET_ERROR_KINDS.has(kind) && res.status >= 400 && body !== null && typeof body === "object" && "message" in body && typeof (body as { message: unknown }).message === "string" ? (body as { message: string }).message.replace(MESSAGE_RE, "").slice(0, 120) : null;
        if (kind === "merge_gate" && res.status === 200 && pinnedBody?.["query"] === MERGE_ARM_READ_DOCUMENT) {
          const data = isRecord(body) && isRecord(body["data"]) ? body["data"] : undefined;
          const repository = data !== undefined && isRecord(data["repository"]) ? data["repository"] : undefined;
          const pull = repository !== undefined && isRecord(repository["pullRequest"]) ? repository["pullRequest"] : undefined;
          if (pull !== undefined && typeof pull["id"] === "string") readNodeIds.add(pull["id"]);
        }
        if (kind === "revert_pr" && req.method === "GET" && res.status === 200 && isRecord(body) && typeof body["node_id"] === "string" && /^[A-Za-z0-9_=-]{4,100}$/.test(body["node_id"])) revertNodeId = body["node_id"];
        deps.log?.({ method: req.method, path: req.path.replace(/^\/repos\/[^/]+\/[^/]+/, "/repos/:o/:r").replace(/\/collaborators\/[^/]+\/permission$/, "/collaborators/:login/permission"), status: res.status, message });
        return { status: res.status, body };
      },
    };
  };
}

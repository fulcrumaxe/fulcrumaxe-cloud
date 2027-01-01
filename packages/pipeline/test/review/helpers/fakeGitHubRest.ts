import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT, MERGE_QUEUE_REMOVAL_DOCUMENT, pinnedMergeGateBody } from "../../../../github/src/mergeGateGraphql.js";
import type { GitHubHttp, GitHubHttpRequest, GitHubHttpResponse } from "../../../src/build/githubMergePort.js";
import type { Gate1World } from "./fakeGitHubLocal.js";

/**
 * A fake of the part of GitHub's REST API the stage driver touches, written to answer like the real one where our code
 * could be fooled by a lazier fake:
 *
 *  - every list is cut at `per_page` (100 at most) and `total_count` is the whole set's;
 *  - the combined status of a commit holds the LATEST state per context, and a commit with no status at all is
 *    `pending` with `total_count: 0` (which `isCiGreen` must not read as green);
 *  - `POST /statuses/{sha}` needs a full 40-hex sha (else 404 "No commit found for SHA"), a state in the real enum
 *    (else 422), and a description of at most 140 characters (else 422); it answers 201;
 *  - the single-PR read carries `mergeable` (boolean, or null while GitHub computes it) and `mergeable_state`, as the real one does;
 *  - `PUT /pulls/{n}/merge` merges whatever the head is when `sha` is absent, answers 409 when a `sha` is given and the
 *    head has moved, 405 when the pull request is not mergeable, 422 for a `merge_method` outside the real enum;
 *  - branch protection answers 404 "Branch not protected" when none is set;
 *  - a closed or merged pull request still answers its state;
 *  - the files list gives `patch` only for files GitHub shows, and none for a binary file.
 *
 * What it cannot fake faithfully: rate limits, secondary rate limits, eventual consistency between a status post and
 * the next combined-status read, and the exact wording of every message.
 */
export interface FakeFile {
  filename: string;
  patch?: string;
  previous_filename?: string;
  /** What GitHub reports for a changed file: its change type and the blob sha. */
  status?: string;
  sha?: string;
  /** The file mode in the commit's tree (default 100644). */
  mode?: string;
  changes?: number;
}

export interface FakeCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  /** The run's app; `null` is a run GitHub reports with no app. Unset is a run from app 1. */
  app?: { id: number } | null;
  /** When the run started (GitHub sets it on every run, a queued one included); read only by the fx-gate1 attester's document. */
  startedAt?: string;
  /** When the run finished. Unset: GitHub's rule, a completed run has a time and any other has none. Set explicitly to model a run GitHub reports half-updated (a conclusion and a time under a status that is not `completed`). */
  completedAt?: string | null;
  /** The run's check suite, when a test needs it (a cancelled one, or one running again). Unset: the fake says nothing about suites. */
  suite?: { status: string; conclusion: string | null };
}

/** GitHub sets a completion time on every completed run and none on an unfinished one. */
export function fakeCompletedAt(c: FakeCheckRun): string | null {
  return c.completedAt !== undefined ? c.completedAt : c.status === "completed" ? (c.startedAt ?? "2026-11-07T09:00:00Z") : null;
}

export interface FakeRepoState {
  owner: string;
  name: string;
  prNumber: number;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  /** The label names on the pull request. */
  labels?: string[];
  headSha: string;
  baseRef: string;
  /** The repository default branch GitHub reports on the PR (`base.repo.default_branch`); "main" when a fixture says nothing. */
  defaultBranch?: string;
  files: FakeFile[];
  /** Check runs by commit sha. */
  checks: Record<string, FakeCheckRun[]>;
  /** Commit statuses by sha: context -> state (latest wins). */
  statuses: Record<string, Record<string, string>>;
  /**
   * The full status history of a sha, oldest first, each with its REST creator. When set, `commits/{sha}/statuses` (the hosted attester's read) lists
   * it newest first instead of one entry per context; an `fx-gate1` post is appended to it.
   */
  statusLog?: Record<string, Array<{ context: string; state: string; creator: { login: string; type: string } }>>;
  requiredContexts: string[];
  /** The base branch has a classic protection rule that requires no status checks: GitHub answers 404 "Required status checks not enabled" instead of "Branch not protected". */
  protectedWithoutChecks?: boolean;
  /** Ruleset rules GitHub applies to the base branch (a rule of a type other than required_status_checks protects it too). */
  rulesetRules?: Array<{ type: string; enforcement?: string }>;
  /** The branch protection read answers with this status and a "Forbidden"/"Not Found" body (a private repository on a plan without protection, or no permission). */
  protectionStatus?: number;
  /** What the single-PR read says about mergeability (D#519 MQ1): `mergeable` is boolean, or null while GitHub computes it. Default: true / "clean". */
  mergeable?: boolean | null;
  mergeableState?: string;
  /** Auto-merge is switched on for the pull request (the single-PR read's `auto_merge`). */
  autoMergeArmed?: boolean;
  /** Branch protection answered as `Branch not protected` unless required contexts are set. */
  mergeStatus: number | null;
  /** Runs when the merge request arrives (a push racing the merge may change `headSha`). */
  onMerge?: (s: FakeRepoState) => void;
  /** Status posts answered with this status instead of 201 (a failure to post). */
  statusPostFails?: number;
  /** Reads of the files list answered with this status. */
  filesFail?: number;
  merges: Array<{ sha: string | undefined; method: unknown }>;
  posts: Array<{ sha: string; body: Record<string, unknown> }>;
  requests: GitHubHttpRequest[];
  /** Git trees by commit sha (recursive listing). A commit with none gets a tree synthesized from `files`: the head holds every file not removed, the merge base every file not added. */
  trees?: Record<string, Array<{ path: string; mode: string; type: string; sha: string }>>;
  /** Tree reads answer `truncated: true`. */
  treesTruncated?: boolean;
  /** Parents by commit sha for `GET /commits/{sha}` (default: the one merge base commit). */
  commitParents?: Record<string, string[]>;
  /** The files a compare lists, when they differ from `files` (a compare that lists fewer than the tree diff holds). */
  compareFiles?: FakeFile[];
  /** A compare of two explicit shas (the files read) answered with this status; a compare against the default branch name still works. */
  compareFilesFail?: number;
  /** Compare reads answered with this status. */
  compareFails?: number;
  /** D#483 S5-j2a2: commits the default branch has that the head lacks (`behind_by` of a compare against the default branch). Default 0. */
  behindBy?: number;
  /** D#483 S5-j2a2: the files a compare of the head to the default branch's tip lists (what the tip gained since the merge base). Default none. */
  tipGained?: FakeFile[];
  /** D#6 R3c: the pull request's head branch as the local-only fake lists it (a runner run's `fx/<run>-g<n>`). */
  runBranch?: string;
  /**
   * D#694 B5: a merge queue on the base branch. `exists` is what `Repository.mergeQueue` answers (the branch rules come from `rulesetRules`). Unset: no queue and no GraphQL
   * endpoint at all. `POST /graphql` refuses, as the hosted `merge_gate` client does, anything but a pinned document with well-formed variables (it throws; nothing is
   * recorded). `enqueue`/`autoMerge` choose the mutation's answer: `ok`, `forbidden` ("Resource not accessible by integration") or, for `enqueue`, `head_moved`
   * ("Head branch was modified"; GitHub checks `expectedHeadOid` against the real head either way). Every mutation that reached GitHub is in `mutations`.
   */
  mergeQueue?: {
    exists: boolean;
    /** `already`: GitHub refuses a pull request that is in the queue already, and `entry` is what the entry read then reports. `refused`: any other refusal. */
    enqueue?: "ok" | "forbidden" | "head_moved" | "already" | "refused";
    autoMerge?: "ok" | "forbidden";
    /** B6-1: `dequeuePullRequest` answers `ok` (the entry it removed), `forbidden`, or `not_queued` (GitHub's refusal for a pull request with no entry). */
    dequeue?: "ok" | "forbidden" | "not_queued";
    /** B6-1: the pull request's queue entry as the entry read reports it (default: none). A successful dequeue clears it. */
    entry?: { id: string; state: string; position: number | null } | null;
    mutations: Array<{ kind: "enqueue" | "enqueue_jump" | "auto_merge" | "dequeue"; variables: Record<string, unknown> }>;
    /**
     * TWO-LANE-QUEUE: what GitHub does with `jump: true`. It enforces the contract the real host does: only an actor the ruleset lets bypass may jump, and anyone else gets
     * the same FORBIDDEN answer as any refused write ("Resource not accessible by integration"). `jumpAllowed` (default false: no bypass) says whether the actor is a bypass actor.
     * `jumpError` makes an allowed jump fail anyway with a non-permission error (a transient host error). A successful jump answers position 1 and counts the entries
     * that were in progress in `rebuilt` (GitHub rebuilds all of them); a plain enqueue answers the next position and rebuilds nothing.
     */
    jumpAllowed?: boolean;
    jumpError?: boolean;
    /** The jumping document is answered with this non-200 status (a gateway error): the host never gets to say anything about the jump. */
    jumpStatus?: number;
    /** Entries already building when the next enqueue arrives. */
    inProgress?: number;
    rebuilt?: number;
    readFails?: boolean;
    /** B6-6: the newest REMOVED_FROM_MERGE_QUEUE_EVENT as GitHub's timeline answers (default: none). `removalFails` answers the removal read with a 502. */
    removal?: { createdAt: string; reason: string | null; actor: { __typename: string } | null; beforeCommit: { oid: string } | null };
    removalFails?: boolean;
  };
  /**
   * D#598 P1d-1: the pull request's author (`user.login`; GitHub's own shape is `{ login }`) and whether the repository is public (`base.repo.private` is the opposite).
   * Unset: a private repository and an author the gate does not look at. `collaborators` answers `GET .../collaborators/{login}/permission` with GitHub's body
   * (`permission` is the legacy word that folds maintain into write and triage into read; `role_name` is exact); a login it does not list is a 404. Logins are compared
   * case-insensitively, as GitHub does. `permissionFails` answers every such read with that status. Every login asked about is in `permissionReads`.
   */
  isPublic?: boolean;
  authorLogin?: string | null;
  collaborators?: Record<string, string>;
  permissionReads?: string[];
  /** The repository's GitHub id as `GET /repos/{owner}/{repo}` reports it (default: `defaultGhId(owner, name)`, different for every repository). */
  ghId?: number;
}

/**
 * The id `GET /repos/{owner}/{repo}` reports when a test names none: a stable number derived from the repository's full name, so two repositories never share one
 * (a lock that read the WRONG repository's id would then show up as a different number, not by luck as the same one). Range 1,000,000 to 9,999,999.
 */
export function defaultGhId(owner: string, name: string): number {
  let h = 2166136261;
  for (const ch of `${owner}/${name}`.toLowerCase()) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return 1_000_000 + (h % 9_000_000);
}

export function freshRepo(over: Partial<FakeRepoState> = {}): FakeRepoState {
  return {
    owner: "acme",
    name: "widgets",
    prNumber: 41,
    state: "open",
    merged: false,
    draft: false,
    headSha: "a".repeat(40),
    baseRef: "main",
    files: [{ filename: "src/ui/button.tsx", patch: "@@ -1 +1 @@\n+export const x = 1;", changes: 1 }],
    checks: {},
    statuses: {},
    requiredContexts: [],
    mergeStatus: null,
    merges: [],
    posts: [],
    requests: [],
    ...over,
  };
}

/** The merge base every compare answers with, and the commit whose tree is the "before" side. */
export const FAKE_MERGE_BASE = "9".repeat(40);
const json = (status: number, body: unknown): GitHubHttpResponse => ({ status, body });
const NOT_FOUND = json(404, { message: "Not Found" });
const STATE_ENUM = ["error", "failure", "pending", "success"];
const MERGE_METHODS = ["merge", "squash", "rebase"];

function page<T>(all: T[], q: GitHubHttpRequest["query"]): T[] {
  const per = Math.min(100, Number(q?.per_page ?? 30));
  const p = Number(q?.page ?? 1);
  return all.slice((p - 1) * per, p * per);
}

/**
 * `gate1` (D#6 CLOUD-POSTS-FX-GATE1, the hosted attester): adds GitHub's REST shapes for the attester's reads and writes. Issue events come oldest first,
 * with non-label events mixed in; `commits/{sha}/statuses` lists newest first with a REST `creator` (`login`, `type`; an App's bot login ends in `[bot]`);
 * a label add answers 200 with every label; an `fx-gate1` post must be exactly `{ state, context, description }` and is credited to our App's bot.
 */
function gate1Rest(s: FakeRepoState, g1: Gate1World, req: GitHubHttpRequest, base: string): GitHubHttpResponse | null {
  if (req.method === "GET" && req.path === `${base}/issues/${s.prNumber}/events`) {
    const all = [{ id: 1, event: "head_ref_force_pushed", created_at: "2026-11-07T08:00:00Z", actor: { login: "someone" } }, ...g1.labelEvents.map((e, i) => ({ id: i + 2, event: e.event, created_at: e.createdAt, label: { name: e.label, color: "ededed" }, actor: { login: "someone" } }))];
    return json(200, page(all, req.query));
  }
  const list = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/statuses$/.exec(req.path);
  if (req.method === "GET" && list) {
    const sha = list[1]!;
    const creator = (context: string) => (context === "fx-gate1" && g1.creators[sha] ? { login: g1.creators[sha]!.login, type: g1.creators[sha]!.__typename } : { login: "fixture-poster", type: "User" });
    const log = s.statusLog?.[sha];
    if (log !== undefined) return json(200, page(log.map((e, i) => ({ id: i + 1, ...e, description: null })).reverse(), req.query));
    const all = Object.entries(s.statuses[sha] ?? {}).map(([context, state], i) => ({ id: i + 1, context, state, description: null, creator: creator(context) }));
    return json(200, page(all.reverse(), req.query));
  }
  if (req.method === "POST" && req.path === `${base}/issues/${s.prNumber}/labels`) {
    if (req.query !== undefined || JSON.stringify(req.body) !== JSON.stringify({ labels: ["ci:full"] })) throw new Error("fake: label add body or query");
    g1.labelAdds += 1;
    if (!g1.labels.includes("ci:full")) {
      g1.labels.push("ci:full");
      g1.labelEvents.push({ event: "labeled", label: "ci:full", createdAt: g1.now });
    }
    return json(200, g1.labels.map((name) => ({ name })));
  }
  const post = /^\/repos\/[^/]+\/[^/]+\/statuses\/(.+)$/.exec(req.path);
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (req.method === "POST" && post && b.context === "fx-gate1") {
    if (!/^[0-9a-f]{40}$/.test(post[1]!) || Object.keys(b).sort().join(",") !== "context,description,state") throw new Error("fake: fx-gate1 post shape");
    g1.creators[post[1]!] = { __typename: "Bot", login: `${g1.appSlug}[bot]` };
    s.statusLog?.[post[1]!]?.push({ context: "fx-gate1", state: b.state as string, creator: { login: `${g1.appSlug}[bot]`, type: "Bot" } });
  }
  return null;
}

export function fakeGitHubRest(s: FakeRepoState, opts: { gate1?: Gate1World } = {}): GitHubHttp {
  const base = `/repos/${s.owner}/${s.name}`;
  const g1 = opts.gate1;
  return {
    async request(req) {
      s.requests.push(req);
      const path = req.path;
      if (g1 !== undefined) {
        const answer = gate1Rest(s, g1, req, base);
        if (answer !== null) return answer;
      }
      if (req.method === "GET" && path === `${base}/pulls/${s.prNumber}`) {
        return json(200, { node_id: `PR_kwDOfake${s.prNumber}`, number: s.prNumber, state: s.state, merged: s.merged, draft: s.draft, labels: (s.labels ?? []).map((name, id) => ({ id, name })), auto_merge: s.autoMergeArmed === true ? { merge_method: "squash" } : null, mergeable: s.mergeable === undefined ? true : s.mergeable, mergeable_state: s.mergeableState ?? "clean", head: { sha: s.headSha, ref: `fx/issue-7`, repo: { full_name: `${s.owner}/${s.name}` } }, base: { ref: s.baseRef, repo: { full_name: `${s.owner}/${s.name}`, default_branch: s.defaultBranch ?? "main", private: s.isPublic !== true } }, user: s.authorLogin === null ? null : { login: s.authorLogin ?? "fixture-author" } });
      }
      const perm = new RegExp(`^${base}/collaborators/([^/]+)/permission$`).exec(path);
      if (req.method === "GET" && perm) {
        const login = decodeURIComponent(perm[1]!);
        (s.permissionReads ??= []).push(login);
        const role = Object.entries(s.collaborators ?? {}).find(([k]) => k.toLowerCase() === login.toLowerCase())?.[1];
        if (role === undefined) return NOT_FOUND;
        const legacy = role === "maintain" ? "write" : role === "triage" ? "read" : role;
        return json(200, { permission: legacy, role_name: role, user: { login } });
      }
      if (req.method === "GET" && path === `${base}/pulls/${s.prNumber}/files`) {
        if (s.filesFail) return json(s.filesFail, { message: "Server Error" });
        return json(200, page(s.files, req.query));
      }
      const checks = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path);
      if (req.method === "GET" && checks) {
        const sha = checks[1]!;
        if (req.query?.filter !== undefined && req.query.filter !== "latest" && req.query.filter !== "all") return json(422, { message: "Validation Failed" });
        const list = (s.checks[sha] ?? []).map((c, i) => ({ id: i + 1, head_sha: sha, name: c.name, status: c.status, conclusion: c.conclusion, started_at: c.startedAt ?? "2026-11-07T09:00:00Z", completed_at: fakeCompletedAt(c), app: c.app === undefined ? { id: 1 } : c.app, ...(c.suite ? { check_suite: { id: i + 1 } } : {}) }));
        return json(200, { total_count: list.length, check_runs: page(list, req.query) });
      }
      const suites = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-suites$/.exec(path);
      if (req.method === "GET" && suites) {
        const list = (s.checks[suites[1]!] ?? []).flatMap((c, i) => (c.suite ? [{ id: i + 1, ...c.suite }] : []));
        return json(200, { total_count: list.length, check_suites: page(list, req.query) });
      }
      const status = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/status$/.exec(path);
      if (req.method === "GET" && status) {
        const sha = status[1]!;
        const latest = Object.entries(s.statuses[sha] ?? {}).map(([context, state]) => ({ context, state }));
        const combined = latest.length === 0 ? "pending" : latest.every((x) => x.state === "success") ? "success" : "failure";
        return json(200, { sha, state: combined, total_count: latest.length, statuses: page(latest, req.query) });
      }
      if (req.method === "GET" && path === `${base}/branches/${s.baseRef}/protection/required_status_checks`) {
        if (s.protectionStatus !== undefined) return json(s.protectionStatus, { message: s.protectionStatus === 403 ? "Upgrade to GitHub Pro or make this repository public to enable this feature." : "Not Found" });
        if (s.requiredContexts.length === 0 && s.protectedWithoutChecks) return json(404, { message: "Required status checks not enabled" });
        return s.requiredContexts.length === 0 ? json(404, { message: "Branch not protected" }) : json(200, { contexts: s.requiredContexts, checks: s.requiredContexts.map((context) => ({ context, app_id: null })) });
      }
      if (req.method === "GET" && path === `${base}/rules/branches/${s.baseRef}`) return json(200, s.rulesetRules ?? []);
      if (req.method === "POST" && path === "/graphql" && s.mergeQueue !== undefined) {
        const q = s.mergeQueue;
        const accepted = pinnedMergeGateBody(req.body, { owner: s.owner, name: s.name });
        if (accepted === undefined) throw new Error("path_refused");
        if (q.readFails || (q.removalFails && accepted["query"] === MERGE_QUEUE_REMOVAL_DOCUMENT)) return json(502, { message: "Bad Gateway" });
        const query = accepted["query"] as string;
        const variables = accepted["variables"] as Record<string, unknown>;
        if (query === MERGE_QUEUE_READ_DOCUMENT) return json(200, { data: { repository: { mergeQueue: q.exists ? { id: "MQ_kwDOfake" } : null } } });
        if (query === MERGE_QUEUE_ENTRY_DOCUMENT) {
          // GitHub reads the pull request by number inside the repository; the state is the GraphQL enum (OPEN, CLOSED, MERGED).
          if (variables["number"] !== s.prNumber) return json(200, { data: { repository: { pullRequest: null } } });
          const state = s.merged ? "MERGED" : s.state === "open" ? "OPEN" : "CLOSED";
          return json(200, { data: { repository: { pullRequest: { state, merged: s.merged, headRefOid: s.headSha, mergeQueueEntry: q.entry ?? null } } } });
        }
        if (query === MERGE_QUEUE_REMOVAL_DOCUMENT) {
          // `timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT])`: at most the newest one.
          if (variables["number"] !== s.prNumber) return json(200, { data: { repository: { pullRequest: null } } });
          return json(200, { data: { repository: { pullRequest: { timelineItems: { nodes: q.removal ? [q.removal] : [] } } } } });
        }
        if (query === DEQUEUE_PULL_REQUEST_DOCUMENT) {
          q.mutations.push({ kind: "dequeue", variables });
          const mode = q.dequeue ?? "ok";
          if (mode === "forbidden") return json(200, { data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
          if (mode === "not_queued" || q.entry == null) return json(200, { data: null, errors: [{ type: "UNPROCESSABLE", message: "Pull request is not in the merge queue" }] });
          const removed = q.entry;
          q.entry = null;
          return json(200, { data: { dequeuePullRequest: { mergeQueueEntry: { id: removed.id } } } });
        }
        const auto = query.includes("enablePullRequestAutoMerge");
        const jumping = query === ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT;
        q.mutations.push({ kind: auto ? "auto_merge" : jumping ? "enqueue_jump" : "enqueue", variables });
        if (jumping) {
          if (q.jumpStatus !== undefined) return json(q.jumpStatus, { message: "Bad Gateway" });
          if (q.jumpAllowed !== true) return json(200, { data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
          if (q.jumpError === true) return json(200, { data: null, errors: [{ type: "INTERNAL", message: "Something went wrong while executing your query." }] });
          if (variables["expectedHeadOid"] !== s.headSha) return json(200, { data: null, errors: [{ type: "UNPROCESSABLE", message: "Head branch was modified. Review and try the merge again." }] });
          q.rebuilt = (q.rebuilt ?? 0) + (q.inProgress ?? 0);
          return json(200, { data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_kwDOfake1", position: 1 } } } });
        }
        const mode = auto ? (q.autoMerge ?? "ok") : (q.enqueue ?? "ok");
        if (mode === "forbidden") return json(200, { data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
        if (mode === "already" || mode === "refused") return json(200, { data: null, errors: [{ type: "UNPROCESSABLE", message: mode === "already" ? "Pull request is already in the merge queue" : "Pull request is not mergeable" }] });
        if (variables["expectedHeadOid"] !== s.headSha || mode === "head_moved") return json(200, { data: null, errors: [{ type: "UNPROCESSABLE", message: "Head branch was modified. Review and try the merge again." }] });
        return json(200, { data: auto ? { enablePullRequestAutoMerge: { pullRequest: { id: `PR_kwDOfake${s.prNumber}` } } } : { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_kwDOfake1", position: 1 } } } });
      }
      const post = /^\/repos\/[^/]+\/[^/]+\/statuses\/(.+)$/.exec(path);
      if (req.method === "POST" && post) {
        const sha = post[1]!;
        if (!/^[0-9a-f]{40}$/.test(sha)) return json(404, { message: "No commit found for SHA: " + sha });
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (!STATE_ENUM.includes(body.state as string) || typeof body.context !== "string" || (typeof body.description === "string" && body.description.length > 140)) {
          return json(422, { message: "Validation Failed" });
        }
        if (s.statusPostFails) return json(s.statusPostFails, { message: "Server Error" });
        s.posts.push({ sha, body });
        (s.statuses[sha] ??= {})[body.context as string] = body.state as string;
        return json(201, { state: body.state, context: body.context });
      }
      if (req.method === "PUT" && path === `${base}/pulls/${s.prNumber}/merge`) {
        const body = (req.body ?? {}) as { sha?: string; merge_method?: unknown };
        if (body.merge_method !== undefined && !MERGE_METHODS.includes(body.merge_method as string)) return json(422, { message: "Validation Failed" });
        s.onMerge?.(s);
        s.merges.push({ sha: body.sha, method: body.merge_method });
        if (s.mergeStatus) return json(s.mergeStatus, { message: "Pull Request is not mergeable" });
        if (body.sha !== undefined && body.sha !== s.headSha) return json(409, { message: "Head branch was modified. Review and try the merge again." });
        s.merged = true;
        s.state = "closed";
        return json(200, { merged: true, sha: "f".repeat(40) });
      }
      if (req.method === "GET" && path === base) return json(200, { id: s.ghId ?? defaultGhId(s.owner, s.name), full_name: `${s.owner}/${s.name}`, default_branch: s.defaultBranch ?? "main", private: s.isPublic === undefined ? false : !s.isPublic });
      const commit = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})$/.exec(path);
      if (req.method === "GET" && commit) return json(200, { sha: commit[1], parents: (s.commitParents?.[commit[1]!] ?? [FAKE_MERGE_BASE]).map((sha) => ({ sha })) });
      const compare = /^\/repos\/[^/]+\/[^/]+\/compare\/(.+)\.\.\.([0-9a-f]{40})$/.exec(path);
      if (req.method === "GET" && compare) {
        if (s.compareFails) return json(s.compareFails, { message: "Not Found" });
        // A branch NAME is compared as the repository knows it: only its default branch exists here. A sha is compared as given.
        const from = compare[1]!;
        if (!/^[0-9a-f]{40}$/.test(from) && from !== (s.defaultBranch ?? "main")) return json(404, { message: "Not Found" });
        if (s.compareFilesFail && /^[0-9a-f]{40}$/.test(from)) return json(s.compareFilesFail, { message: "Server Error" });
        // The default branch's tip is the commit `FAKE_MERGE_BASE`: a compare of a head to it lists what the tip gained (`tipGained`), counted as `behindBy` commits.
        const toTip = /^[0-9a-f]{40}$/.test(from) && compare[2] === FAKE_MERGE_BASE;
        return json(200, { status: toTip ? "ahead" : (s.behindBy ?? 0) > 0 ? "diverged" : "ahead", ahead_by: toTip ? (s.behindBy ?? 0) : 1, behind_by: toTip ? 0 : (s.behindBy ?? 0), merge_base_commit: { sha: FAKE_MERGE_BASE }, total_commits: 1, // GitHub lists at most 300 files in a compare and does not page them (paging applies to its commits).
        files: (toTip ? (s.tipGained ?? []) : (s.compareFiles ?? s.files)).slice(0, 300) });
      }
      // D#483 S5-j2a2: the default branch's tip (the commit `FAKE_MERGE_BASE`) and a commit's tree id (the data API; the tree id is the commit sha here).
      if (req.method === "GET" && path === `${base}/git/ref/heads/${s.defaultBranch ?? "main"}`) return json(200, { ref: `refs/heads/${s.defaultBranch ?? "main"}`, object: { sha: FAKE_MERGE_BASE, type: "commit" } });
      const dataCommit = /^\/repos\/[^/]+\/[^/]+\/git\/commits\/([0-9a-f]{40})$/.exec(path);
      if (req.method === "GET" && dataCommit) return json(200, { sha: dataCommit[1], tree: { sha: dataCommit[1] }, parents: [] });
      const tree = /^\/repos\/[^/]+\/[^/]+\/git\/trees\/([0-9a-f]{40})$/.exec(path);
      if (req.method === "GET" && tree) {
        const sha = tree[1]!;
        const own = s.trees?.[sha];
        const entries =
          own ??
          (sha === FAKE_MERGE_BASE
            ? s.files.filter((f) => f.status !== "added").map((f) => ({ path: f.filename, mode: "100644", type: "blob", sha: f.status === "removed" ? (f.sha ?? "1".repeat(40)) : "2".repeat(40) }))
            : s.files.filter((f) => f.status !== "removed").map((f) => ({ path: f.filename, mode: f.mode ?? "100644", type: "blob", sha: f.sha ?? "1".repeat(40) })));
        return json(200, { sha, truncated: s.treesTruncated === true, tree: entries });
      }
      return NOT_FOUND;
    },
  };
}

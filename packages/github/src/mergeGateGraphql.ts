import { GH_OWNER_LOGIN_RE } from "./eventMapper.js";
import { DISABLE_AUTO_MERGE_DOCUMENT } from "./leakDetector.js";

/**
 * D#694 B5a, B6-1 and B6-6: the eight GraphQL documents the hosted `merge_gate` client may send, and the shape check for each one's variables.
 *
 * Threat model: a compromised or buggy caller of the hosted merge client tries to send an arbitrary GraphQL document with the
 * installation's write token. So the client (installationHttp.ts) lets `POST /graphql` through only when the `query` is `===` one of
 * these literal strings (no trimming, no parsing) and the variables pass that document's check below, with no extra keys.
 * Changing a document is a visible edit: the snapshot test pins all eight. Nothing here can switch auto-merge ON: it would stay armed across new commits, past
 * any hold. The one document that switches it OFF takes a node id, which the client accepts only when its own arm read answered it (installationHttp.ts).
 */
export const MERGE_QUEUE_READ_DOCUMENT = "query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } } }";
export const ENQUEUE_PULL_REQUEST_DOCUMENT =
  "mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) { mergeQueueEntry { id position } } }";
/**
 * TWO-LANE-QUEUE: the enqueue with `jump: true`, which puts the pull request at the front of the queue. A document of its own, with the flag fixed in the text
 * and not a variable, so the pinned client can only ever send `true` and a plain enqueue can never be turned into a jump by a variable. GitHub rebuilds every
 * in-progress entry behind a jump. The port sends it for the cloud's own pull requests only, when its switch is on and the per-repository throttle allows.
 */
export const ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT =
  "mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid, jump: true }) { mergeQueueEntry { id position } } }";
/** A hold's one read of a pull request: what can still merge it (auto-merge, a queue entry) and the node id the two ways back take. */
export const MERGE_ARM_READ_DOCUMENT =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id state merged headRefOid autoMergeRequest { enabledBy { __typename login ... on Bot { id } } } mergeQueueEntry { id enqueuer { __typename login ... on Bot { id } } } } } }";
/** D#694 B6-1: take one pull request out of the merge queue (`DequeuePullRequestInput.id` is the pull request's node id). Nothing calls it yet. */
export const DEQUEUE_PULL_REQUEST_DOCUMENT = "mutation($pullRequestId: ID!) { dequeuePullRequest(input: { id: $pullRequestId }) { mergeQueueEntry { id } } }";
/** D#694 B6-1: one pull request's state and its queue entry (null when it is not queued), read by number inside the pinned repository. */
export const MERGE_QUEUE_ENTRY_DOCUMENT =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state merged headRefOid mergeQueueEntry { id state position } } } }";

/**
 * D#694 B6-6: the newest removal of one pull request from the merge queue, read by number inside the pinned repository. `reason` is GitHub's own code, `actor.__typename` says whether a
 * person (`User`) or an app (`Bot`) did it, and `beforeCommit.oid` is the head that was queued.
 */
export const MERGE_QUEUE_REMOVAL_DOCUMENT =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes { ... on RemovedFromMergeQueueEvent { createdAt reason actor { __typename } beforeCommit { oid } } } } } } }";

/**
 * Which checks on a pull request's head the base branch requires, read before an engine update is merged automatically. The same text, byte for byte, as
 * `EngineUpdateRequiredChecks` in @fx/runner-cloud (a test in apps/web holds them together).
 */
export const REQUIRED_CHECKS_READ_DOCUMENT =
  "query EngineUpdateRequiredChecks($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid createdAt commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { ... on CheckRun { name status conclusion isRequired(pullRequestNumber: $number) } ... on StatusContext { context state isRequired(pullRequestNumber: $number) } } } } } } } } } }";

/** The largest request body the allowance accepts, measured on the JSON the client would send. */
export const MERGE_GATE_GRAPHQL_MAX_BYTES = 4096;

const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NODE_ID_RE = /^[A-Za-z0-9_=-]{1,100}$/;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, re: RegExp): boolean => typeof v === "string" && re.test(v);
/** Exactly these keys: the count matches and each named key is an own property (no comma-joined name can fake it). */
const keysAre = (v: Record<string, unknown>, keys: string): boolean => {
  const want = keys.split(",");
  return Object.keys(v).length === want.length && want.every((k) => Object.hasOwn(v, k));
};

const CHECKS: ReadonlyMap<string, (v: Record<string, unknown>) => boolean> = new Map([
  [MERGE_QUEUE_READ_DOCUMENT, (v) => keysAre(v, "branch,name,owner") && str(v["owner"], GH_OWNER_LOGIN_RE) && str(v["name"], NAME_RE) && typeof v["branch"] === "string" && v["branch"].length >= 1 && v["branch"].length <= 255 && !CONTROL_RE.test(v["branch"])],
  [ENQUEUE_PULL_REQUEST_DOCUMENT, (v) => keysAre(v, "expectedHeadOid,pullRequestId") && str(v["pullRequestId"], NODE_ID_RE) && str(v["expectedHeadOid"], OID_RE)],
  [ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT, (v) => keysAre(v, "expectedHeadOid,pullRequestId") && str(v["pullRequestId"], NODE_ID_RE) && str(v["expectedHeadOid"], OID_RE)],
  [DEQUEUE_PULL_REQUEST_DOCUMENT, (v) => keysAre(v, "pullRequestId") && str(v["pullRequestId"], NODE_ID_RE)],
  [MERGE_QUEUE_ENTRY_DOCUMENT, (v) => keysAre(v, "name,number,owner") && str(v["owner"], GH_OWNER_LOGIN_RE) && str(v["name"], NAME_RE) && typeof v["number"] === "number" && Number.isSafeInteger(v["number"]) && v["number"] >= 1],
  [MERGE_QUEUE_REMOVAL_DOCUMENT, (v) => keysAre(v, "name,number,owner") && str(v["owner"], GH_OWNER_LOGIN_RE) && str(v["name"], NAME_RE) && typeof v["number"] === "number" && Number.isSafeInteger(v["number"]) && v["number"] >= 1],
  [MERGE_ARM_READ_DOCUMENT, (v) => keysAre(v, "name,number,owner") && str(v["owner"], GH_OWNER_LOGIN_RE) && str(v["name"], NAME_RE) && typeof v["number"] === "number" && Number.isSafeInteger(v["number"]) && v["number"] >= 1],
  [DISABLE_AUTO_MERGE_DOCUMENT, (v) => keysAre(v, "id") && str(v["id"], NODE_ID_RE)],
]);

/**
 * Returns the body to send, or undefined to refuse. The body is serialized once and the CHECKED value is that text parsed back, so what is
 * validated is what goes on the wire (a `toJSON` cannot make the two differ). Accepted only when it is exactly `{ query, variables }`,
 * `query` is `===` a pinned document, the variables pass that document's check, and the serialized body is at most 4 KiB.
 */
export function pinnedMergeGateBody(body: unknown, repo: { owner: string; name: string }, maxBytes: number = MERGE_GATE_GRAPHQL_MAX_BYTES): Record<string, unknown> | undefined {
  let text: string | undefined;
  try {
    text = JSON.stringify(body);
  } catch {
    // fx-swallow-ok: a body that cannot be serialized is refused, nothing is sent
    return undefined;
  }
  if (text === undefined || Buffer.byteLength(text, "utf8") > maxBytes) return undefined;
  const copy: unknown = JSON.parse(text);
  if (!isRecord(copy) || !keysAre(copy, "query,variables")) return undefined;
  const query = copy["query"];
  const variables = copy["variables"];
  if (typeof query !== "string" || !isRecord(variables)) return undefined;
  const check = CHECKS.get(query);
  // The queue reads name the repository: it must be the one this client is pinned to.
  if ((query === MERGE_QUEUE_READ_DOCUMENT || query === MERGE_QUEUE_ENTRY_DOCUMENT || query === MERGE_QUEUE_REMOVAL_DOCUMENT || query === MERGE_ARM_READ_DOCUMENT) &&(variables["owner"] !== repo.owner || variables["name"] !== repo.name)) return undefined;
  return check !== undefined && check(variables) ? copy : undefined;
}

/** What the `engine_checks_read` client may send over `POST /graphql`: the required-checks read alone, pinned to the client's repository. Returns the checked copy, or undefined to refuse. Not one of the merge gate's documents. */
export function pinnedRequiredChecksBody(body: unknown, repo: { owner: string; name: string }): Record<string, unknown> | undefined {
  if (!isRecord(body) || !keysAre(body, "query,variables") || body["query"] !== REQUIRED_CHECKS_READ_DOCUMENT || !isRecord(body["variables"])) return undefined;
  const v = body["variables"];
  if (!keysAre(v, "name,number,owner") || v["owner"] !== repo.owner || v["name"] !== repo.name || typeof v["number"] !== "number" || !Number.isSafeInteger(v["number"]) || v["number"] < 1) return undefined;
  return { query: REQUIRED_CHECKS_READ_DOCUMENT, variables: { owner: repo.owner, name: repo.name, number: v["number"] } };
}

/** D#694 B7-2: what the hosted `read` client may send over `POST /graphql`: the queue read alone, pinned to the client's repository. Returns the checked copy, or undefined to refuse. */
export function pinnedMergeQueueReadBody(body: unknown, repo: { owner: string; name: string }): Record<string, unknown> | undefined {
  const pinned = pinnedMergeGateBody(body, repo);
  return pinned !== undefined && pinned["query"] === MERGE_QUEUE_READ_DOCUMENT ? pinned : undefined;
}

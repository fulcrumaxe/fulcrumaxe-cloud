import { transientReadError } from "@fx/core/src/github/transientRead.js";
import { SHA_PATTERN } from "../build/mergeGate.js";

/**
 * D#598 P3b: where a stacked child's executor starts. An item with a `stack_parent_id` builds on its parent's open pull request, so the
 * run starts from that pull request's head and its own pull request is opened against the parent's branch (not the default branch).
 *
 * Nothing here looks at which repository or which plan: the same rules hold for every connected repo. The one place it looks at a pairing is how the parent ENDED: a parent whose push row names a public pull request is asked about that
 * public pull request (the copy that merges). The private one is read for a parent with no public copy, and for the branch a child builds on while the public one is still open (`readParent`).
 *
 * The check that makes the start safe is the one in the Spec: the head sha GitHub gives for the parent's pull request must equal the tip
 * of the parent's branch as fetched (a second, separate read). When they differ the parent is moving, or the read is stale, and the start
 * is refused with a reason; it is never "built from whichever one". The prompt carries the same sha and tells the sandbox to check it
 * again after its own fetch, because the branch may move between this read and the clone.
 *
 * The number read for a parent may be only what an agent reported, so it is never enough: the pull request's head branch must be the branch our
 * records say is the parent's (`StackParentPull.branch`), in the repository itself. Anything else is not the parent's pull request.
 */

/** What GitHub says about the parent's pull request and its branch, two reads. */
export interface StackParentFacts {
  state: "open" | "closed";
  merged: boolean;
  /** `head.sha` of the pull request. */
  headSha: string;
  /** `head.ref`: the parent's branch. */
  headRef: string;
  /** Whether the branch lives in the repository itself (a fork's branch cannot be fetched from `origin`). */
  headInBaseRepo: boolean;
  /** The tip of `headRef` as the branch read (`GET git/ref/heads/<ref>`) says. */
  branchTipSha: string;
  /** `base.ref`: the branch the pull request targets, i.e. where a merged one merged. Empty when the read did not carry it. */
  baseRef: string;
  /** `base.repo.default_branch`: the repository's default branch as that same read says. Empty when it did not carry it. */
  defaultBranch: string;
}

/** The parent's public pull request when the platform opened one (a paired repository): the copy that merges. */
export interface PublicParentPull {
  accountId: string;
  codeRepo: string;
  number: number;
}

export interface StackBasePort {
  /**
   * Reads the parent's pull request and its branch tip. A read that cannot be made throws. With `publicPr` (the parent has a public copy), how the parent ENDED is asked of that public pull request, not of the
   * private one: the private copy is closed unmerged by the sweep, or stays open until it runs, and neither says where the public one merged.
   */
  readParent(input: { repoId: string; owner: string; name: string; prNumber: number | null; headBranch: string | null; publicPr?: PublicParentPull }): Promise<StackParentFacts>;
}

/**
 * The parent has no pull request to read, and none will appear by reading again: no private number on record (needed for an unpaired parent, or a paired one whose public copy is still open, which is the branch the child builds on),
 * the number on record is of a pull request that is not the parent's, or the public pull request its push row names does not exist. Callers answer it with a fixed permanent code, not "unavailable".
 */
export class StackParentMissingError extends Error {
  constructor() {
    super("stack parent: no pull request to read");
    this.name = "StackParentMissingError";
  }
}

/** The input a caller gives `readParent` for a parent read from our rows (`readStackParentForRead`): the private number (null when none is recorded), the branch that pull request must be on, and the public copy when it has one. */
export function parentReadInput(accountId: string, repo: { id: string; owner: string; name: string }, parent: { prNumber: number | null; branch: string | null; publicPr: { codeRepo: string; number: number } | null }): Parameters<StackBasePort["readParent"]>[0] {
  return { repoId: repo.id, owner: repo.owner, name: repo.name, prNumber: parent.prNumber, headBranch: parent.branch, ...(parent.publicPr ? { publicPr: { accountId, ...parent.publicPr } } : {}) };
}

/** What the public read says: `state`, the merge bit, the branch the pull request targeted and the repository's default branch (empty when not shown). Null: no such pull request. */
export type PublicPullFacts = { state: "open" | "closed"; merged: boolean; baseRef: string; defaultBranch: string } | null;

/** The refusals a start can answer with for a stacked item. Fixed codes, never text. */
export const STACK_START_REFUSALS = [
  "stack_parent_no_pull_request",
  "stack_parent_merged_no_record",
  "stack_parent_closed",
  "stack_parent_merged_off_main",
  "stack_parent_branch_unusable",
  "stack_parent_head_moved",
  "stack_parent_unreadable",
  "stack_parent_publish_refused",
  "stack_base_unavailable",
  "stack_runtime_unsupported",
] as const;
export type StackStartRefusal = (typeof STACK_START_REFUSALS)[number];

/** A branch name that is safe to put in a git command line and a pull request's `base`. Stricter than git: no leading `-`, no `..`, no `@{`. */
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
export function isSafeBranchName(ref: string): boolean {
  return SAFE_BRANCH.test(ref) && !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".") && !ref.endsWith(".lock");
}

export type StackStart =
  /** Start from the parent's branch at exactly this commit; open the pull request against this branch. */
  | { ok: true; base: { branch: string; sha: string } }
  /** The parent already merged: the child builds on the default branch as any item does. (P3c handles a child whose pull request already exists.) */
  | { ok: true; base: null }
  | { ok: false; reason: StackStartRefusal };

/** The decision, from what GitHub said. Pure, so the table of cases is a plain test. */
export function decideStackStart(facts: StackParentFacts): StackStart {
  if (facts.state === "closed") {
    if (!facts.merged) return { ok: false, reason: "stack_parent_closed" };
    // Merged counts only when it merged into the default branch: a parent merged into another open branch left its work out of main, and a child built on or retargeted to main would publish it.
    if (facts.baseRef === "" || facts.defaultBranch === "") return { ok: false, reason: "stack_parent_unreadable" };
    return facts.baseRef === facts.defaultBranch ? { ok: true, base: null } : { ok: false, reason: "stack_parent_merged_off_main" };
  }
  if (facts.state !== "open" || facts.merged) return { ok: false, reason: "stack_parent_unreadable" };
  if (!facts.headInBaseRepo || !isSafeBranchName(facts.headRef)) return { ok: false, reason: "stack_parent_branch_unusable" };
  if (!SHA_PATTERN.test(facts.headSha) || !SHA_PATTERN.test(facts.branchTipSha)) return { ok: false, reason: "stack_parent_unreadable" };
  if (facts.headSha !== facts.branchTipSha) return { ok: false, reason: "stack_parent_head_moved" };
  return { ok: true, base: { branch: facts.headRef, sha: facts.headSha } };
}

interface Json {
  [k: string]: unknown;
}
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

export interface StackBaseHttp {
  request(req: { method: "GET"; path: string }): Promise<{ status: number; body: unknown }>;
}

/**
 * The real port over read-only repository clients. Two GETs: the pull request (the `read` client: metadata and pull requests) and the branch ref (the `repo_map` client, whose exact path list includes one branch ref and nothing else of the code). Anything unexpected throws (the start
 * answers `stack_parent_unreadable`), so a malformed answer is never read as an open pull request.
 */
export function createStackBasePort(deps: { open(kind: "read" | "repo_map", r: { repoId: string; owner: string; name: string }): Promise<StackBaseHttp>; publicPull?(input: PublicParentPull): Promise<PublicPullFacts> }): StackBasePort {
  /** THE one public read of a parent's end (a retry wraps this function). Ended (merged or closed): the facts, built from the public pull request. Still open: null, and the private copy answers (it is the branch the child builds on). Anything else throws. */
  async function readPublicEnd(publicPr: PublicParentPull): Promise<StackParentFacts | null> {
    if (!deps.publicPull) throw new Error("stack parent: no public read");
    const pub = await deps.publicPull(publicPr);
    if (pub === null) throw new StackParentMissingError();
    if (pub.state === "open") return null;
    return { state: "closed", merged: pub.merged, headSha: "", headRef: "", headInBaseRepo: false, branchTipSha: "", baseRef: pub.baseRef, defaultBranch: pub.defaultBranch };
  }
  return {
    async readParent({ repoId, owner, name, prNumber, headBranch, publicPr }) {
      const ended = publicPr ? await readPublicEnd(publicPr) : null;
      if (ended !== null) return ended;
      // The private copy is the branch the child builds on: needed for a parent with no public copy, and for one whose public copy is still open.
      if (prNumber === null) throw new StackParentMissingError();
      const facts = await readPrivateParent({ repoId, owner, name, prNumber, headBranch });
      // A parent whose public copy is still open has not merged, whatever its private copy says.
      return publicPr && facts.state === "closed" ? { ...facts, merged: false } : facts;
    },
  };
  async function readPrivateParent({ repoId, owner, name, prNumber, headBranch }: { repoId: string; owner: string; name: string; prNumber: number; headBranch: string | null }): Promise<StackParentFacts> {
    if (!NAME.test(owner) || !NAME.test(name) || !Number.isSafeInteger(prNumber) || prNumber <= 0) throw new Error("stack parent: invalid repository or pull request number");
    const target = { repoId, owner, name };
    const http = await deps.open("read", target);
    const repo = `/repos/${owner}/${name}`;
    const pull = await http.request({ method: "GET", path: `${repo}/pulls/${prNumber}` });
    // A 5xx is marked as a blip so a caller may read again (D#6 REPUBLISH-TRANSIENT-RETRY); the message is the same.
    if (pull.status >= 500) throw transientReadError(`stack parent: pull request read answered ${pull.status}`);
    if (pull.status !== 200 || !isObj(pull.body)) throw new Error(`stack parent: pull request read answered ${pull.status}`);
    const b = pull.body;
    const head = b.head;
    const base = b.base;
    if (!isObj(head) || typeof head.sha !== "string" || typeof head.ref !== "string" || !isObj(base) || !isObj(base.repo) || typeof base.repo.full_name !== "string") throw new Error("stack parent: malformed pull request");
    if (b.state !== "open" && b.state !== "closed") throw new Error("stack parent: malformed pull request state");
    const headInBaseRepo = isObj(head.repo) && typeof head.repo.full_name === "string" && head.repo.full_name.toLowerCase() === base.repo.full_name.toLowerCase();
    // Whatever named the number, it is the parent's only on the parent's own branch of this repository. Checked for a closed or merged one too: another pull request's merge says nothing about the parent's work.
    if (headBranch === null || head.ref !== headBranch || (b.state === "closed" && !headInBaseRepo)) throw new StackParentMissingError();
    // The branch tip is only read for a branch we could use; a merged or closed pull request needs no tip.
    let branchTipSha = "";
    if (b.state === "open" && headInBaseRepo && isSafeBranchName(head.ref)) {
      const ref = await (await deps.open("repo_map", target)).request({ method: "GET", path: `${repo}/git/ref/heads/${head.ref.split("/").map(encodeURIComponent).join("/")}` });
      if (ref.status >= 500) throw transientReadError(`stack parent: branch read answered ${ref.status}`);
      if (ref.status !== 200 || !isObj(ref.body) || !isObj(ref.body.object) || typeof ref.body.object.sha !== "string") throw new Error(`stack parent: branch read answered ${ref.status}`);
      branchTipSha = ref.body.object.sha;
    }
    const merged = b.merged === true || (typeof b.merged_at === "string" && b.state === "closed");
    const baseRef = typeof base.ref === "string" ? base.ref : "";
    const defaultBranch = typeof base.repo.default_branch === "string" ? base.repo.default_branch : "";
    return { state: b.state, merged, headSha: head.sha, headRef: head.ref, headInBaseRepo, branchTipSha, baseRef, defaultBranch };
  }
}

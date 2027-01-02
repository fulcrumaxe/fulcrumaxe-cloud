import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncoveredRuleFiles, type RepoPairing } from "./repoPairing.js";
import { PLANE_IDENTITY_EMAIL, PLANE_IDENTITY_NAME } from "./planePushIdentity.js";
import { PLANE_TITLE_LINE } from "./planePushText.js";
import { publishKeyShape, scanKeys, secretShaped } from "./planePushSecretShaped.js";

/** The pairing as the route needs it: defined once, in ./repoPairing.ts (the cloud's core pairing module re-exports it). */
export type { RepoPairing };
import { baseNameRules, compileOverlay, type BaseNameSpec, parseIdentifierRules, parsePlanData, scanPlanePush, scanText, type IdentifierRuleSet, type PlanData, type Refusal } from "./planePush.js";
import { git, gitCommitSource } from "./planePushGit.js";
import { privateSourceRefusals } from "./planePushPrivateSource.js";
import { PUBLIC_BASE_BRANCH, branchNameOk, type PublicGitTransport } from "./planePushTransport.js";

/**
 * Executor push routing for a repo that is paired with a public code repo (D#598 item 1).
 *
 * With no pairing the answer is `single`: the repo and base the item uses today, and nothing here runs. With a pairing, the item's
 * change goes out as ONE commit whose only parent is the public repo's main tip, never as private history:
 *
 *   1. read the public tip; refuse a pairing whose rule files are not private paths, and an item that changes, adds or removes a declared rule
 *      file; take the item's changed paths between its private base and head;
 *   2. refuse a path the public tip has moved on since the item's base (applying our blob would silently revert someone else's edit);
 *   3. build the commit from git plumbing in a temporary index (public tip's tree plus those paths), with a fixed platform identity;
 *   4. scan it on its git objects (`scanPlanePush`), and scan the WHOLE raw commit object, the PR title and the PR body with the same
 *      rules (`scanText`): the scan reads changed files, not the commit's own message, author or committer lines. The rule files are read
 *      at the private default branch's tip as the platform read it, so the current rules always apply (an item that started before a rule
 *      update is scanned by the updated rules). A rule-file change anywhere between the RULE BASE (the merge base of the item's recorded
 *      base and that tip) and the item's head is refused: neither the item's commits nor a stacked parent's unmerged ones may touch one;
 *   5. mint a token for the paired repo alone, with contents and pull_requests write alone;
 *   6. at push time, check again: the pairing is unchanged and does not point at this repo, the public tip is still the one the commit
 *      was built and scanned on, the scan reported exactly this commit and this base, and the branch does not exist yet;
 *   7. push (never forced) and open the PR.
 *
 * Every doubt is a refusal and no refusal pushes anything. A refusal names a place (path, line) and a rule key, never matched text.
 * A second push to a branch that already exists is refused as `branch_exists`, unless the caller says it is an UPDATE of the head the platform last pushed (`updateOf`, from the cloud's own stamp): then the
 * public branch must be at that head right now, and the new commit (built the same way, on the current public main) replaces it by a compare-and-swap push; anyone's commit in between makes it
 * `public_branch_moved` and the branch keeps it. No pull request is opened; the open one follows the branch.
 */

export type PlaneRefusalCode =
  | "bad_input"
  | "pairing_self"
  | "pairing_changed"
  | "base_diverged"
  | "no_changes"
  | "scan_refused"
  | "private_path_change"
  | "scan_identity_mismatch"
  | "public_unavailable"
  | "public_tip_moved"
  | "app_not_installed"
  | "token_scope_mismatch"
  | "branch_exists"
  | "public_branch_moved"
  | "republish_base_missing"
  | "push_failed"
  | "unsafe_git_config"
  | "rule_files_not_private"
  | "private_read_failed"
  | "base_not_ancestor"
  | "base_unavailable"
  | "base_not_on_default"
  | "base_not_on_parent"
  | "merge_in_change"
  | "pr_failed"
  | "republish_pr_closed"
  | "republish_pr_merged"
  | "republish_pairing_off";

export const PLANE_REFUSAL_CODES: readonly PlaneRefusalCode[] = [
  "bad_input", "pairing_self", "pairing_changed", "base_diverged", "no_changes", "scan_refused", "private_path_change", "scan_identity_mismatch", "public_unavailable",
  "public_tip_moved", "app_not_installed", "token_scope_mismatch", "branch_exists", "push_failed", "pr_failed", "unsafe_git_config", "public_branch_moved", "republish_base_missing",
  "rule_files_not_private", "private_read_failed", "base_not_ancestor", "base_unavailable", "base_not_on_default", "base_not_on_parent", "merge_in_change",
  // The stops the cloud refuses a fix round's token with (the route never throws them): a new runner reports the code it was refused with.
  "republish_pr_closed", "republish_pr_merged", "republish_pairing_off",
];

export class PlaneRouteError extends Error {
  constructor(
    readonly code: PlaneRefusalCode,
    message: string,
    /** For `scan_refused`: what the scan found, by place and rule key. */
    readonly refusals: readonly Refusal[] = [],
    /** True once a branch was sent to the public repo (`pr_failed` only): the branch exists and only the PR is missing. */
    readonly pushed = false,
    /** For `pr_failed`: the commit that was pushed to the branch, so a caller can tell its own branch from one somebody else moved. */
    readonly commit: string | null = null,
  ) {
    super(message);
    this.name = "PlaneRouteError";
  }
}

/** The calls to the public repo's GitHub API. Production: `createPlanePushApi` in `@fx/github`. Failures carry a string `code`. */
export interface PublicApi {
  /** A token for the paired repo alone with contents and pull_requests write alone; throws `{code: "app_not_installed" | "token_scope_mismatch"}`. */
  mintPushToken(codeRepo: string): Promise<string>;
  branchExists(input: { codeRepo: string; branch: string; token: string }): Promise<boolean>;
  /** The branch's head, or null when it does not exist. Needed for an update only. */
  branchHead?(input: { codeRepo: string; branch: string; token: string }): Promise<string | null>;
  openPullRequest(input: { codeRepo: string; branch: string; base: string; title: string; body: string; token: string }): Promise<{ number: number; url: string }>;
}

export interface OwnRepo {
  owner: string;
  name: string;
}

export type RouteDecision =
  | { plane: "single"; repo: string; base: string }
  | { plane: "paired"; repo: string; base: typeof PUBLIC_BASE_BRANCH; pairing: RepoPairing & { enabled: true; codeRepo: string } };

const fullName = (own: OwnRepo): string => `${own.owner}/${own.name}`;
const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The plane for an item. No pairing (or one that is off) is the single-repo path, unchanged. A pairing that names this repo is refused. */
export function routeFor(pairing: RepoPairing, own: OwnRepo, defaultBranch: string): RouteDecision {
  if (!pairing.enabled || pairing.codeRepo === null) return { plane: "single", repo: fullName(own), base: defaultBranch };
  if (sameRepo(pairing.codeRepo, fullName(own))) throw new PlaneRouteError("pairing_self", "the paired public repo is this repo; nothing is pushed");
  return { plane: "paired", repo: pairing.codeRepo, base: PUBLIC_BASE_BRANCH, pairing: pairing as RepoPairing & { enabled: true; codeRepo: string } };
}

export interface PlaneRouteInput {
  /** A private clone that holds both the item's commits and (after the fetch) the public repo's objects. */
  repoDir: string;
  /** The private commit the item started from, and its work: full 40-hex ids. */
  privateBase: string;
  privateHead: string;
  /**
   * The private default branch's tip as the PLATFORM read it (never a value the item's run supplied), present in `repoDir`. The rules are read
   * here; the rule-file change check runs from its merge base with `privateBase` to the head.
   */
  privateDefaultTip: string;
  own: OwnRepo;
  defaultBranch: string;
  /** The public branch to create. */
  branch: string;
  /** An update of the branch, not a creation: the head the platform last pushed to it. Only the cloud's own stamp. */
  updateOf?: string;
  /** Plain text, one line. Scanned with the commit. */
  title: string;
  body: string;
  /** The platform's own identity on the public commit; the item's private author and committer are never copied. */
  identity: { name: string; email: string };
  /** Seconds since the epoch for author and committer dates. */
  commitTime: number;
  /**
   * `"export"` (ON-27c1, the private twin's publish): private paths are DROPPED from the change set instead of refused, a rule file may change
   * between base and head (the rules are read at `privateHead`), binary files pass only under the pairing's `binaryGlobs`, and the always-on
   * `secret_shaped` rule runs. Absent or `"refuse"`: D#598's mode, unchanged.
   */
  mode?: "refuse" | "export";
  /**
   * Export only: name rules the cloud put in the signed job (the private repository's owner/name, its slug variants and its bare name, with the public repository's own names masked). They are scanned for
   * on top of any declared rule file, so a twin with no rule file declared is still scanned for the private names. Export mode refuses when there
   * is neither a declared rule file nor a name: a scan with no rules checks nothing.
   */
  baseRules?: BaseNameSpec;
}

export interface PlaneRouteDeps {
  loadPairing(): Promise<RepoPairing>;
  loadOwn(): Promise<OwnRepo>;
  api: PublicApi;
  transport: PublicGitTransport;
  /** Called once when an UPDATE rebuilds because the public main moved while it was being prepared (a counter a test can read). */
  onRebuild?: () => void;
}

export type PlaneRouteResult =
  | { plane: "single"; repo: string; base: string }
  | { plane: "paired"; repo: string; number: number; url: string; branch: string; commit: string; tip: string }
  | { plane: "updated"; repo: string; branch: string; commit: string; tip: string };

const OBJECT_ID = /^[0-9a-f]{40}$/;
const ZERO_ID = "0".repeat(40);
const GIT_SAFE_LINE = PLANE_TITLE_LINE;
const IDENTITY = PLANE_IDENTITY_NAME;
const EMAIL = PLANE_IDENTITY_EMAIL;
const MAX_BODY = 60_000;
const LS_BATCH = 100;

interface Change {
  /** The path as git reports it, one byte per char. */
  key: string;
  deleted: boolean;
  mode: string;
  sha: string;
}

interface TreeEntry {
  mode: string;
  sha: string;
}

const decoder = new TextDecoder("utf-8");

function validateInput(i: PlaneRouteInput): void {
  const bad = (why: string): never => {
    throw new PlaneRouteError("bad_input", why);
  };
  if (!OBJECT_ID.test(i.privateBase) || !OBJECT_ID.test(i.privateHead) || !OBJECT_ID.test(i.privateDefaultTip)) bad("the private base, head and default tip must be full 40-hex commit ids");
  if (!branchNameOk(i.branch)) bad("the branch name is not usable on the public repo");
  if (i.mode !== undefined && i.mode !== "refuse" && i.mode !== "export") bad("the mode must be refuse or export");
  if (i.updateOf !== undefined && !OBJECT_ID.test(i.updateOf)) bad("the head to update must be a full 40-hex commit id");
  if (!GIT_SAFE_LINE.test(i.title) || i.title.trim() !== i.title) bad("the title must be one plain line of at most 256 characters");
  if (i.body.length === 0 || i.body.length > MAX_BODY || /\u0000/.test(i.body)) bad("the body must be non-empty text of at most 60000 characters");
  if (!IDENTITY.test(i.identity.name) || !EMAIL.test(i.identity.email)) bad("the platform identity is malformed");
  if (!Number.isSafeInteger(i.commitTime) || i.commitTime < 0) bad("the commit time must be whole seconds");
}

/** The paths the item changes between its private base and head, with the new mode and blob (or a delete). */
async function itemChanges(repoDir: string, base: string, head: string): Promise<Change[]> {
  const raw = (await git(repoDir, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", base, head, "--"])).toString("latin1").split("\0");
  const out: Change[] = [];
  for (let n = 0; n + 1 < raw.length; n += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]{40}) ([0-9a-f]{40}) (\w)$/.exec(raw[n] ?? "");
    if (!m) throw new Error("git diff --raw output is not understood");
    out.push({ key: raw[n + 1] as string, deleted: m[5] === "D", mode: m[2] as string, sha: m[4] as string });
  }
  return out;
}

/** Mode and blob at `rev` for each of `keys` (absent paths are missing from the map). Matches paths literally. */
async function treeEntries(repoDir: string, rev: string, keys: readonly string[]): Promise<Map<string, TreeEntry>> {
  const out = new Map<string, TreeEntry>();
  for (let n = 0; n < keys.length; n += LS_BATCH) {
    const batch = keys.slice(n, n + LS_BATCH);
    // Keys are latin1 (one char per byte, so distinct byte strings stay distinct); argv wants the UTF-8 text. A name that is not valid
    // UTF-8 finds nothing here and is refused by the scan as a malformed path.
    const buf = await git(repoDir, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", rev, "--", ...batch.map((k) => Buffer.from(k, "latin1").toString("utf8"))]);
    for (const rec of buf.toString("latin1").split("\0")) {
      const m = /^(\d+) (\w+) ([0-9a-f]{40})\t([\s\S]*)$/.exec(rec);
      if (m) out.set(m[4] as string, { mode: m[1] as string, sha: m[3] as string });
    }
  }
  return out;
}

/**
 * Refuses when the public tip has moved on a path the item changes since the item's private base: building from our blob would
 * revert the public edit. A path the tip already has exactly as the item wants it is fine. Overlay paths are skipped here, because
 * the scan refuses them by name, which is the more useful message.
 */
async function assertNoBaseGap(repoDir: string, changes: readonly Change[], privateBase: string, privateHead: string, tip: string, overlayMatch: (p: string) => boolean): Promise<void> {
  const keys = changes.filter((c) => !overlayMatch(Buffer.from(c.key, "latin1").toString("utf8"))).map((c) => c.key);
  if (keys.length === 0) return;
  const ordinal = new Map(changes.map((c, n) => [c.key, n + 1]));
  const [atBase, atTip, atHead] = await Promise.all([treeEntries(repoDir, privateBase, keys), treeEntries(repoDir, tip, keys), treeEntries(repoDir, privateHead, keys)]);
  const same = (a?: TreeEntry, b?: TreeEntry): boolean => (a === undefined && b === undefined) || (a !== undefined && b !== undefined && a.mode === b.mode && a.sha === b.sha);
  const diverged: string[] = [];
  for (const k of keys) if (!same(atTip.get(k), atBase.get(k)) && !same(atTip.get(k), atHead.get(k))) diverged.push(`changed path #${ordinal.get(k)}`);
  if (diverged.length > 0) throw new PlaneRouteError("base_diverged", `the public repo changed ${diverged.slice(0, 5).join(", ")} since this item started; refresh the item and run it again`);
}

/** One commit on `tip` with the item's paths applied, built in a throwaway index. No ref, working tree or real index is touched. */
async function buildCommit(i: PlaneRouteInput, changes: readonly Change[], tip: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "plane-route-"));
  try {
    const env = {
      GIT_INDEX_FILE: join(dir, "index"),
      GIT_AUTHOR_NAME: i.identity.name,
      GIT_AUTHOR_EMAIL: i.identity.email,
      GIT_AUTHOR_DATE: `${i.commitTime} +0000`,
      GIT_COMMITTER_NAME: i.identity.name,
      GIT_COMMITTER_EMAIL: i.identity.email,
      GIT_COMMITTER_DATE: `${i.commitTime} +0000`,
    };
    await git(i.repoDir, ["read-tree", tip], undefined, env);
    const info = Buffer.concat(
      changes.map((c) => Buffer.concat([Buffer.from(c.deleted ? `0 ${ZERO_ID}\t` : `${c.mode} ${c.sha}\t`, "latin1"), Buffer.from(c.key, "latin1"), Buffer.from([0])])),
    );
    await git(i.repoDir, ["update-index", "-z", "--index-info"], info, env);
    const tree = (await git(i.repoDir, ["write-tree"], undefined, env)).toString("utf8").trim();
    const tipTree = (await git(i.repoDir, ["rev-parse", "--verify", `${tip}^{tree}`])).toString("utf8").trim();
    if (tree === tipTree) throw new PlaneRouteError("no_changes", "the item changes nothing the public repo does not already have");
    return (await git(i.repoDir, ["commit-tree", tree, "-p", tip, "-F", "-"], `${i.title}\n`, env)).toString("utf8").trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Reads a declared rule file at `rev`. The route passes the default branch's tip only: no commit of the item (or of a parent it is stacked on) chooses the rules it is scanned by. */
async function readRuleFile(repoDir: string, rev: string, path: string): Promise<Uint8Array | null> {
  try {
    return await git(repoDir, ["cat-file", "blob", `${rev}:${path}`]);
  } catch {
    // fx-swallow-ok: null is the answer here; the caller refuses a declared rule file that is not there
    return null; // missing, or unreadable: either way a declared rule file that is not there refuses the push
  }
}

const RULE_FIELDS = ["identifierRulesPath", "planDataRulesPath"] as const;

/** The git object a declared rule file is at `rev`; "" when there is no such path (or it cannot be read). */
async function ruleObjectAt(repoDir: string, rev: string, rulePath: string): Promise<string> {
  try {
    return (await git(repoDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}:${rulePath}`])).toString("utf8").trim();
  } catch {
    // fx-swallow-ok: no such path at that commit is the empty answer
    return "";
  }
}

/**
 * Refuses an item that changes, adds or removes a declared rule file between its private base and head (`scan_refused`, `rule_file_changed`).
 * Compared by the object each commit holds at that path; a path that is absent (or unreadable) at a commit is the empty answer. Runs before
 * anything is built or scanned, for every caller of the route.
 *
 * Export mode (FU-413) with a pin on the pairing (`ruleShaPins`): a pinned file is held to the approved object at the head, whatever the base holds, so an approved change passes and any other one refuses. An unpinned file is held to
 * the base, as before. A refusal names every changed file with its object shas (the approved one, else the base's, and the head's), so the cloud can show a person exactly what they are asked to approve.
 */
export async function assertRuleFilesUnchanged(repoDir: string, base: string, head: string, pairing: Pick<RepoPairing, "identifierRulesPath" | "planDataRulesPath" | "ruleShaPins">, exportMode = false): Promise<void> {
  const refusals: Refusal[] = [];
  for (const field of RULE_FIELDS) {
    const rulePath = pairing[field];
    if (!rulePath) continue;
    const pin = exportMode ? pairing.ruleShaPins?.[field] : undefined;
    const atBase = await ruleObjectAt(repoDir, base, rulePath);
    const atHead = await ruleObjectAt(repoDir, head, rulePath);
    if (pin === undefined ? atBase === atHead : atHead === pin) continue;
    const before = pin ?? atBase;
    refusals.push({
      kind: "rule_file_changed",
      path: rulePath,
      message: exportMode ? `the declared rule file ${rulePath} is not the approved one: it changed since ${pin === undefined ? "the last published version" : "it was approved"}, and a person must approve the change` : `the declared rule file ${rulePath} was changed by this item`,
      ...(exportMode ? { ruleFile: { field, old: before === "" ? null : before, new: atHead === "" ? null : atHead } } : {}),
    });
  }
  if (refusals.length > 0) {
    throw new PlaneRouteError("scan_refused", exportMode ? "a declared rule file is not the one approved, so this range cannot be published until a person approves the rule change. Nothing is pushed" : "a declared rule file was changed by this item; nothing is pushed", refusals);
  }
}

/** Export mode: whether an approved rule change rides in this range, a pinned file that is at the head what the pin says and not what the base holds. The rules are then read at the head (every other declared file is the same object there). */
export async function rulesApprovedAtHead(repoDir: string, base: string, head: string, pairing: Pick<RepoPairing, "identifierRulesPath" | "planDataRulesPath" | "ruleShaPins">): Promise<boolean> {
  for (const field of RULE_FIELDS) {
    const rulePath = pairing[field];
    const pin = pairing.ruleShaPins?.[field];
    if (!rulePath || pin === undefined) continue;
    if ((await ruleObjectAt(repoDir, head, rulePath)) === pin && (await ruleObjectAt(repoDir, base, rulePath)) !== pin) return true;
  }
  return false;
}

/**
 * Where the rule-file change check starts: the merge base of the item's recorded base and the platform's read of the private default branch.
 * For an item that started on the default branch that is its base; for a stacked item it is where the stack left the default branch. No
 * merge base, or a commit that is not in the repository, refuses (`bad_input`).
 */
async function ruleBaseOf(repoDir: string, privateBase: string, defaultTip: string): Promise<string> {
  let out = "";
  try {
    out = (await git(repoDir, ["merge-base", privateBase, defaultTip])).toString("utf8").trim();
  } catch {
    // fx-swallow-ok: replaced by the closed refusal below
  }
  if (!OBJECT_ID.test(out)) throw new PlaneRouteError("bad_input", "the item's base and the private default branch share no commit; nothing is pushed");
  return out;
}

/** Refuses a pairing whose declared rule files are not private paths (`rule_files_not_private`): one stored before the pairing check refused it. */
function assertRuleFilesPrivate(pairing: RepoPairing): void {
  const fields = uncoveredRuleFiles(pairing);
  if (fields.length === 0) return;
  const paths = fields.map((f) => pairing[f] as string);
  throw new PlaneRouteError(
    "rule_files_not_private",
    "rule files must be private paths; add a private path that covers each rule file to the pairing. Nothing is pushed",
    paths.map((path) => ({ kind: "rule_file_not_private", path, message: `the declared rule file ${path} is not under a private path` })),
  );
}

function failure(err: unknown, fallback: PlaneRefusalCode, message: string): PlaneRouteError {
  if (err instanceof PlaneRouteError) return err;
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return new PlaneRouteError(typeof code === "string" && (PLANE_REFUSAL_CODES as readonly string[]).includes(code) ? (code as PlaneRefusalCode) : fallback, message);
}

/** The pairing as it must still be at push time: on, and the same repo, overlay list and rule files that were scanned. */
function samePairing(a: RepoPairing, b: RepoPairing): boolean {
  return (
    a.enabled && b.enabled && a.codeRepo !== null && b.codeRepo !== null && sameRepo(a.codeRepo, b.codeRepo) &&
    a.identifierRulesPath === b.identifierRulesPath && a.planDataRulesPath === b.planDataRulesPath &&
    a.overlayGlobs.length === b.overlayGlobs.length && a.overlayGlobs.every((g, n) => g === b.overlayGlobs[n]) &&
    (a.binaryGlobs ?? []).length === (b.binaryGlobs ?? []).length && (a.binaryGlobs ?? []).every((g, n) => g === (b.binaryGlobs ?? [])[n])
  );
}

/**
 * A first push keeps today's plain refusal when the public main moves under it. An UPDATE (`updateOf`) rebuilds the commit on the new tip and scans it
 * again, exactly once; a second move refuses with the same code and there is no further loop.
 */
export async function routeAndPush(input: PlaneRouteInput, deps: PlaneRouteDeps): Promise<PlaneRouteResult> {
  try {
    return await routeAndPushOnce(input, deps);
  } catch (err) {
    if (input.updateOf === undefined || !(err instanceof PlaneRouteError) || err.code !== "public_tip_moved") throw err;
    deps.onRebuild?.();
    return routeAndPushOnce(input, deps);
  }
}

/** The binary allow list as a matcher; an unusable list matches everything, so a move that depends on it refuses (the scan refuses the list itself). */
function binaryGlobMatcher(globs: readonly string[]): (p: string) => boolean {
  if (globs.length === 0) return () => false;
  const compiled = compileOverlay([...globs]);
  return "error" in compiled ? () => true : compiled.match;
}

async function routeAndPushOnce(input: PlaneRouteInput, deps: PlaneRouteDeps): Promise<PlaneRouteResult> {
  const pairing = await deps.loadPairing();
  const own = await deps.loadOwn();
  const decision = routeFor(pairing, own, input.defaultBranch);
  if (decision.plane === "single") return decision;
  validateInput(input);
  const exportMode = input.mode === "export";
  const codeRepo = decision.repo;
  const { overlayGlobs } = decision.pairing;

  let tip: string;
  try {
    tip = await deps.transport.fetchTip(input.repoDir, codeRepo);
  } catch (err) {
    throw failure(err, "public_unavailable", "the public repo's main could not be read");
  }
  const overlay = compileOverlay(overlayGlobs);
  if ("error" in overlay) throw new PlaneRouteError("scan_refused", overlay.error, [{ kind: "overlay_list_invalid", message: overlay.error }]);
  // The rules come from the default branch's tip. A rule file must be private, and nothing between the rule base and the item's head may
  // touch one (the item's own commits, or a stacked parent's unmerged ones): both before anything is built.
  assertRuleFilesPrivate(decision.pairing);
  // Export: the rules are the ones at the last published base, and a range that changes a rule file is refused (the engine writes the private head, so the head must never choose its own rules). Default mode: from the rule base, as always.
  const ruleBase = exportMode ? input.privateBase : await ruleBaseOf(input.repoDir, input.privateBase, input.privateDefaultTip);
  await assertRuleFilesUnchanged(input.repoDir, ruleBase, input.privateHead, decision.pairing, exportMode);
  const baseSpec = exportMode ? input.baseRules : undefined;
  const baseRules = baseSpec ? baseNameRules(baseSpec) : [];
  if (exportMode && baseRules.length === 0 && !decision.pairing.identifierRulesPath && !decision.pairing.planDataRulesPath) {
    throw new PlaneRouteError("scan_refused", "no scan rules exist for this twin, so nothing can be checked; nothing is pushed", [{ kind: "no_rules", message: "no declared rule file and no cloud name rules: a scan with no rules is refused" }]);
  }
  // Export: the rules are the published base's, or the head's when a pinned rule file was approved in this range (the guard above made every other declared file the same object at both).
  const ruleRev = exportMode ? ((await rulesApprovedAtHead(input.repoDir, input.privateBase, input.privateHead, decision.pairing)) ? input.privateHead : input.privateBase) : input.privateDefaultTip;

  const allChanges = await itemChanges(input.repoDir, input.privateBase, input.privateHead);
  // Export: a change at a private path is not published and not refused. It is dropped here, before anything is built; the scan below still refuses an overlay path in the commit.
  const changes = exportMode ? allChanges.filter((c) => !overlay.match(Buffer.from(c.key, "latin1").toString("utf8"))) : allChanges;
  if (changes.length === 0) throw new PlaneRouteError("no_changes", "the item changes no files");
  await assertNoBaseGap(input.repoDir, changes, input.privateBase, input.privateHead, tip, overlay.match);
  // Content that comes from a private-only path is refused whatever name it has on the public side (rename, copy, same blob, symlink).
  const fromPrivate = await privateSourceRefusals(input.repoDir, changes, input.privateBase, input.privateHead, overlay.match, undefined, exportMode, exportMode ? binaryGlobMatcher(decision.pairing.binaryGlobs ?? []) : undefined);
  if (fromPrivate.length > 0) {
    throw new PlaneRouteError("private_path_change", `the change takes content from private-only paths and was not sent: ${fromPrivate.slice(0, 5).map((r) => r.message).join("; ")}${fromPrivate.length > 5 ? ` (and ${fromPrivate.length - 5} more)` : ""}`, fromPrivate.slice(0, 100));
  }
  const commit = await buildCommit(input, changes, tip);

  // The scan: changed files by git object, then every other line of text that will be published, with the same rules.
  const ruleFiles = {
    ...(decision.pairing.identifierRulesPath ? { identifierRules: decision.pairing.identifierRulesPath } : {}),
    ...(decision.pairing.planDataRulesPath ? { planData: decision.pairing.planDataRulesPath } : {}),
  };
  const scan = await scanPlanePush({
    overlay: overlayGlobs,
    keyShape: publishKeyShape,
    ruleFiles,
    readRuleFile: (p) => readRuleFile(input.repoDir, ruleRev, p),
    ...(baseSpec ? { baseRules: baseSpec } : {}),
    source: gitCommitSource({ repoDir: input.repoDir, commit, base: tip }),
    ...(exportMode ? { export: { binaryGlobs: decision.pairing.binaryGlobs ?? [], secretShaped } } : {}),
  });
  const refusals: Refusal[] = [...scan.refusals];
  if (scan.ok) {
    let identifierRules: IdentifierRuleSet | undefined;
    let planData: PlanData | undefined;
    const idBytes = ruleFiles.identifierRules ? await readRuleFile(input.repoDir, ruleRev, ruleFiles.identifierRules) : null;
    const pdBytes = ruleFiles.planData ? await readRuleFile(input.repoDir, ruleRev, ruleFiles.planData) : null;
    const idParsed = idBytes ? parseIdentifierRules(decoder.decode(idBytes)) : undefined;
    const pdParsed = pdBytes ? parsePlanData(decoder.decode(pdBytes)) : undefined;
    if (idParsed && !("error" in idParsed)) identifierRules = idParsed;
    if (baseRules.length > 0) identifierRules = { rules: [...(identifierRules?.rules ?? []), ...baseRules] };
    if (pdParsed && !("error" in pdParsed)) planData = pdParsed;
    if ((ruleFiles.identifierRules && !identifierRules) || (ruleFiles.planData && !planData)) {
      refusals.push({ kind: "rule_file_invalid", message: "a declared rule file could not be read again for the text scan" });
    } else {
      // The raw commit object: tree and parent lines, author and committer identities, any extra header, and the message.
      const object = decoder.decode(await git(input.repoDir, ["cat-file", "commit", commit]));
      refusals.push(
        ...scanText("commit object", object, { identifierRules, planData }),
        ...scanText("branch name", input.branch, { identifierRules, planData }),
        ...scanText("pull request title", input.title, { identifierRules, planData }),
        ...scanText("pull request body", input.body, { identifierRules, planData }),
      );
    }
  }
  // A key in the text around the files is refused in every mode too, whatever the file scan found: the commit object (its message), the branch, the title, the body.
  const published = decoder.decode(await git(input.repoDir, ["cat-file", "commit", commit]));
  refusals.push(
    ...scanKeys("commit object", published),
    ...scanKeys("branch name", input.branch),
    ...scanKeys("pull request title", input.title),
    ...scanKeys("pull request body", input.body),
  );
  // A change whose ONLY refusals are overlay (private-only) paths is not a leak the scan found in text: the item edited a file the public repo never receives. It gets
  // its own code so the card can name the paths and say what to change, instead of the generic "something must not be public".
  if (refusals.length > 0 && refusals.every((r) => r.kind === "overlay_path")) {
    const paths = [...new Set(refusals.map((r) => r.path).filter((p): p is string => typeof p === "string"))];
    throw new PlaneRouteError("private_path_change", `the change edits private-only paths and was not sent: ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` (and ${paths.length - 5} more)` : ""}`, refusals.slice(0, 100));
  }
  if (refusals.length > 0) {
    throw new PlaneRouteError("scan_refused", `the change was not sent: ${refusals.slice(0, 5).map((r) => r.message).join("; ")}${refusals.length > 5 ? ` (and ${refusals.length - 5} more)` : ""}`, refusals.slice(0, 100));
  }

  let token: string;
  try {
    token = await deps.api.mintPushToken(codeRepo);
  } catch (err) {
    throw failure(err, "public_unavailable", "a token for the public repo could not be minted");
  }

  // ---- push time: nothing above is trusted any more -------------------------------------------------------------------------
  const nowPairing = await deps.loadPairing();
  const nowOwn = await deps.loadOwn();
  if (nowPairing.enabled && nowPairing.codeRepo !== null && sameRepo(nowPairing.codeRepo, fullName(nowOwn))) {
    throw new PlaneRouteError("pairing_self", "the paired public repo is this repo; nothing is pushed");
  }
  if (!samePairing(pairing, nowPairing)) throw new PlaneRouteError("pairing_changed", "the pairing changed while the item was being prepared; nothing is pushed");
  let freshTip: string;
  try {
    freshTip = await deps.transport.fetchTip(input.repoDir, codeRepo);
  } catch (err) {
    throw failure(err, "public_unavailable", "the public repo's main could not be read again before the push");
  }
  if (freshTip !== tip) throw new PlaneRouteError("public_tip_moved", "the public repo's main moved while the item was being prepared; run it again");
  if (!scan.scanned || scan.scanned.commit !== commit || scan.scanned.base !== freshTip) {
    throw new PlaneRouteError("scan_identity_mismatch", "the scan did not cover exactly this commit on the public repo's current main; nothing is pushed");
  }
  if (input.updateOf !== undefined) {
    const stamp = input.updateOf;
    const headNow = async (): Promise<string | null> => {
      if (!deps.api.branchHead) throw new PlaneRouteError("bad_input", "this caller cannot update a branch");
      return deps.api.branchHead({ codeRepo, branch: input.branch, token });
    };
    const moved = new PlaneRouteError("public_branch_moved", "the public branch is not where the platform left it; nothing is pushed");
    let live: string | null;
    try {
      live = await headNow();
    } catch (err) {
      throw failure(err, "public_unavailable", "the public branch could not be read before the update");
    }
    if (live !== stamp) throw moved;
    try {
      await deps.transport.push({ repoDir: input.repoDir, codeRepo, commit, branch: input.branch, token, expectedHead: stamp });
    } catch (err) {
      // A push the server refused because the branch moved in between is told apart by reading the branch again, never by the tool's text. A branch that is at OUR commit
      // means the server applied the update and only the client failed: the update stands (the cloud reads GitHub again before it records it).
      const after = await headNow().catch(() => undefined);
      if (after !== commit) {
        if (after !== undefined && after !== stamp) throw moved;
        throw failure(err, "push_failed", "the update of the public branch failed");
      }
    }
    return { plane: "updated", repo: codeRepo, branch: input.branch, commit, tip: freshTip };
  }
  try {
    if (await deps.api.branchExists({ codeRepo, branch: input.branch, token })) throw new PlaneRouteError("branch_exists", "that branch already exists on the public repo; nothing is pushed");
    await deps.transport.push({ repoDir: input.repoDir, codeRepo, commit, branch: input.branch, token });
  } catch (err) {
    throw failure(err, "push_failed", "the push to the public repo failed");
  }
  try {
    const pr = await deps.api.openPullRequest({ codeRepo, branch: input.branch, base: PUBLIC_BASE_BRANCH, title: input.title, body: input.body, token });
    return { plane: "paired", repo: codeRepo, number: pr.number, url: pr.url, branch: input.branch, commit, tip: freshTip };
  } catch (err) {
    const e = failure(err, "pr_failed", "the branch was pushed but the pull request could not be opened");
    throw new PlaneRouteError("pr_failed", e.message, [], true, commit);
  }
}

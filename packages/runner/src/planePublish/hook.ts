import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PLANE_REFUSAL_CODES,
  PlaneRouteError,
  assertSafeLocalConfig,
  createGitTransport,
  planePushGit,
  restackBase,
  restackSides,
  routeAndPush,
  undoneOnDefault,
  type PlaneRefusalCode,
  type PublicApi,
  type PublicGitTransport,
  type Refusal,
} from "@fulcrumaxe/runner-protocol/planePush";
import { phaseLine, type PlanePublishInput, type PlanePublishLine, type PrivateReadClass } from "./protocol.js";

/**
 * D#598 P1f-5a: the publish hook that runs inside a `pp-` sandbox, built to `fx-plane-publish.mjs` and written there by the worker.
 *
 * Threat model. In: a hostile private branch (the agent's output: crafted files, paths, objects, a config or hook planted to run during a
 * transfer), and text the agent wrote trying to reach the public repository. Not in: a compromised GitHub, proxy or provider.
 *  - The sandbox holds no credential and no model connection (env = the CA paths only), and its network is GitHub's two hosts forwarded to the
 *    gh-proxy, which decides every request (read of the two repositories; create of the one recorded branch; that branch's ref; the PR) and
 *    attaches its own per-request token outside this VM. This file never sees, builds, logs or writes a token. The one value sent where a token
 *    would go (`BROKERED`) is a fixed marker the proxy discards.
 *  - No shell: every child is `git` with an argv through `planePushGit` (scrubbed `GIT_*`, config, hooks and replace objects pinned off).
 *  - The repository is made here with `git init --bare` in a fresh 0700 directory, so no `remote.*`, `branch.*` or `user.*` key exists
 *    (`assertSafeLocalConfig` checks it before each transfer), and it is removed on every outcome.
 *  - The branch, the PR text and the identity come from the worker's input, never from the repository. Output is `phaseLine`s only: codes and
 *    place-plus-rule-key entries, never a matched value, file content or error text.
 * Accepted residual: the pairing is read by the worker before it starts this hook, so a pairing edited during the run is not seen here; the
 * worker re-reads it afterwards and the hosted side verifies the branch against GitHub before recording.
 */

/** The marker where a token would be: the proxy replaces the whole credential, so the value is not secret and means nothing to GitHub. */
export const BROKERED = "brokered-at-proxy";

/** The system bundle the role env exports (`SANDBOX_CA_ENV`); a test keeps the two equal. Pinned so git never depends on its compiled-in default. */
export const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const HARDENING = (origin: string): string[] => [
  "-c", "protocol.allow=never", "-c", `protocol.${new URL(origin).protocol === "https:" ? "https" : "http"}.allow=always`,
  "-c", "http.proxy=", "-c", "http.sslVerify=true", "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "core.askPass=",
  "-c", "transfer.fsckObjects=true", "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
  "-c", `http.sslCAInfo=${SYSTEM_CA_BUNDLE}`,
];
const NO_PROMPT = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", GIT_CONFIG_NOSYSTEM: "1" } as const;
const CALL_TIMEOUT_MS = 15_000;
const MAX_REPLY_BYTES = 256 * 1024;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,330}$/;

class ApiError extends Error {
  constructor(readonly code: "public_unavailable" | "pr_failed" | "token_scope_mismatch") {
    super(code);
  }
}

/** The two calls the route makes to the public API, with no `Authorization` header: the proxy decides them and adds the credential. */
export function createProxyPublicApi(codeRepo: string, apiOrigin: string, fetchFn: typeof fetch = fetch): PublicApi {
  const call = async (method: "GET" | "POST", pathname: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    try {
      const res = await fetchFn(new URL(pathname, apiOrigin), {
        method,
        headers: { accept: "application/vnd.github+json", "user-agent": "fulcrumaxe-publish", "x-github-api-version": "2022-11-28", ...(body !== undefined && { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const raw = (await res.text()).slice(0, MAX_REPLY_BYTES);
      let json: unknown = null;
      try {
        json = raw ? JSON.parse(raw) : null;
      } catch {
        // fx-swallow-ok: a body that is not JSON reads as the wrong shape, which every caller refuses
      }
      return { status: res.status, json: typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {} };
    } catch {
      // fx-swallow-ok: replaced by a closed code; the original text can carry the request address
      throw new ApiError("public_unavailable");
    }
  };
  const [owner, name] = codeRepo.split("/") as [string, string];
  return {
    async mintPushToken(repo) {
      if (repo.toLowerCase() !== codeRepo.toLowerCase()) throw new ApiError("token_scope_mismatch");
      return BROKERED;
    },
    async branchExists({ codeRepo: repo, branch }) {
      if (repo !== codeRepo || !BRANCH.test(branch) || branch.includes("..")) throw new ApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
      if (res.status === 200) return true;
      if (res.status === 404) return false;
      throw new ApiError("public_unavailable");
    },
    async branchHead({ codeRepo: repo, branch }) {
      if (repo !== codeRepo || !BRANCH.test(branch) || branch.includes("..")) throw new ApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
      if (res.status === 404) return null;
      const object = res.json.object;
      const sha = typeof object === "object" && object !== null ? (object as { sha?: unknown }).sha : undefined;
      if (res.status !== 200 || typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new ApiError("public_unavailable");
      return sha;
    },
    async openPullRequest({ codeRepo: repo, branch, base, title, body }) {
      if (repo !== codeRepo) throw new ApiError("public_unavailable");
      const res = await call("POST", `/repos/${owner}/${name}/pulls`, { title, head: branch, base, body, maintainer_can_modify: false });
      const { number, html_url: url } = res.json;
      const pull = new RegExp(`^https://github\\.com/${owner}/${name.replace(/[.]/g, "\\.")}/pull/(\\d+)$`, "i");
      if (res.status !== 201 || typeof number !== "number" || !Number.isSafeInteger(number) || typeof url !== "string" || pull.exec(url)?.[1] !== String(number)) {
        throw new ApiError(res.status >= 500 || res.status === 429 ? "public_unavailable" : "pr_failed");
      }
      return { number, url };
    },
  };
}

const codeOf = (error: unknown): PlaneRefusalCode | undefined => {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && (PLANE_REFUSAL_CODES as readonly string[]).includes(code) ? (code as PlaneRefusalCode) : undefined;
};

/**
 * Sorts a failed fetch from the private repository into a closed class from its stderr. Only the class leaves this function: the text
 * (which can carry an address) is read here and dropped. Anything unrecognised is `other`.
 */
export function classifyPrivateRead(error: unknown): PrivateReadClass {
  // Only the head of stderr is read, and no pattern has an unbounded gap, so a hostile or huge message cannot make this slow.
  const stderr = (typeof error === "object" && error !== null && typeof (error as { stderr?: unknown }).stderr === "string" ? (error as { stderr: string }).stderr : "").slice(0, 8192);
  if (/returned error: (401|403)\b|authentication failed|permission denied|could not read (username|password)|access denied|forbidden/i.test(stderr)) return "auth_denied";
  if (/not our ref|couldn't find remote ref|repository not found|returned error: 404\b|unadvertised object|no such remote ref|does not appear to be a git repository/i.test(stderr)) return "not_found";
  if (/fsck|missing (blob|tree|commit|object)|bad object|did not receive expected object|unpack-objects|index-pack|object file [^\n]{0,512} is empty|corrupt|connectivity check/i.test(stderr)) return "object_check_failed";
  return "other";
}

const shown = (s: string): string => s.replace(/[^\x20-\x7e]/g, "?").slice(0, 300) || "-";
/** The route's refusals as the output carries them: a kind, a place (path and line) and a rule key. Matched text is never in a `Refusal`. */
function closed(refusals: readonly Refusal[]): NonNullable<PlanePublishLine["refusals"]> {
  return refusals.slice(0, 100).map((r) => ({ kind: shown(r.kind), place: shown(r.path === undefined ? "-" : `${r.path}${r.line === undefined ? "" : `:${r.line}`}`), rule_key: shown(r.rule ?? r.kind) }));
}

const refusedMerge = (): PlaneRouteError => new PlaneRouteError("merge_in_change", "a merge commit between the recorded start of the run and its last commit cannot be shown to carry only the parent's or the default branch's work");

/**
 * The diff base of a change whose stack parent merged and which merged its parent's branch (or the default branch) since it started. The platform merges the parent's tip into a stacked branch before a fix round, so this is an ordinary history.
 *
 * Accepted only when, for every merge commit that is neither in the parent's final head nor on the default branch: it has two parents, the merged-in one is in one of those two histories, and its tree is exactly what git makes of the two
 * without help (no conflict resolved by hand, nothing added in the merge); and the recorded start is on the head's first-parent line. The base is then what the head already holds of both: the merge of (head's merge base with the parent's final head) and (head's merge base with the default
 * branch). The route's own checks run on the diff from it, so a path the public repo holds differently from that base is refused rather than overwritten.
 *
 * One other merge is accepted: the restack. Its second parent is on the default branch, and its tree is the piece's own changes, measured from the base `restackBase` defines, laid on that commit of the default branch. That is how a piece holding an older version of a
 * since-merged parent takes the merged version. Where the two conflict, only the conflicted files may differ from what git computes, each must be a file the piece itself changed from that same base, and none may keep a conflict marker line. After a restack verified here, the piece
 * is compared with the default branch alone, and the parent's branch may not be merged in again.
 */
async function baseAfterParentMerges(work: string, input: PlanePublishInput, gitOrigin: string, unreadable: (cls: PrivateReadClass) => void): Promise<string> {
  if (input.parentFinalHead === undefined) throw refusedMerge();
  const git = async (args: string[], env?: Record<string, string>, raw?: "utf8" | "latin1"): Promise<string> => {
    const out = await planePushGit(work, args, undefined, env);
    return raw === undefined ? out.toString("utf8").trim() : out.toString(raw);
  };
  const inHistory = async (commit: string, ref: string): Promise<boolean> => {
    try {
      await git(["merge-base", "--is-ancestor", commit, ref]);
      return true;
    } catch {
      // fx-swallow-ok: not an ancestor (or unreadable) is the answer "no", which only ever refuses
      return false;
    }
  };
  const names = (out: string): string[] => out.split("\0").filter(Boolean);
  const who = { GIT_AUTHOR_NAME: input.identity.name, GIT_AUTHOR_EMAIL: input.identity.email, GIT_COMMITTER_NAME: input.identity.name, GIT_COMMITTER_EMAIL: input.identity.email };
  const isRestack = async (commit: string, first: string, second: string): Promise<boolean> => {
    try {
      const found = await restackBase(git, first, second, "refs/fx/parentfinal", who);
      // A parent commit the default branch holds was not squashed: there is nothing to restack.
      if (found === null || (await inHistory(found.held, second))) return false;
      const [ontoSide, headSide] = restackSides(first, second, found.base);
      const sides = [await git(ontoSide, who), await git(headSide, who)];
      let out: string;
      try {
        out = await git(["-c", "merge.renames=true", "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ...sides]);
      } catch (error) {
        // fx-swallow-ok: exit 1 is merge-tree's answer "conflicts", read from its output; anything else is "not a restack", which only refuses
        const failed = error as { exitCode?: unknown; stdout?: Buffer };
        if (failed.exitCode !== 1 || failed.stdout === undefined) return false;
        out = failed.stdout.toString("utf8");
      }
      const [tree, ...conflicts] = names(out);
      if (tree === undefined || !/^[0-9a-f]{40}$/.test(tree)) return false;
      const own = new Set(names(await git(["diff", "--name-only", "--no-renames", "-z", found.base, first])));
      const conflicted = new Set(conflicts);
      if (conflicts.some((file) => !own.has(file))) return false;
      if (names(await git(["diff", "--name-only", "--no-renames", "-z", tree, `${commit}^{tree}`])).some((file) => !conflicted.has(file))) return false;
      for (const file of conflicted) {
        // A conflicted file the restack deleted has nothing to read.
        if ((await git(["ls-tree", "--name-only", commit, "--", file])) === "") continue;
        // Only in files that conflicted: a line of equals signs is ordinary text elsewhere.
        if (/^(<{7} |={7}\r?$|>{7} |\|{7} )/m.test(await git(["cat-file", "blob", `${commit}:${file}`]))) return false;
      }
      return true;
    } catch {
      // fx-swallow-ok: not shown to be a restack is the answer "no", which only ever refuses
      return false;
    }
  };
  const mergedTree = async (a: string, b: string): Promise<string> => {
    try {
      // Renames as git merges by default: the hook's git pins `diff.renames=false`, which a merge inherits, and a clean platform merge of a file the parent renamed would then not be reproduced. The comparison stays exact.
      return await git(["-c", "merge.renames=true", "merge-tree", "--write-tree", "--no-messages", a, b]);
    } catch {
      // fx-swallow-ok: replaced by the closed refusal; the tool's text is dropped
      throw refusedMerge();
    }
  };
  try {
    await planePushGit(work, [...HARDENING(gitOrigin), "fetch", "--no-tags", "--quiet", "--no-write-fetch-head", `${gitOrigin}/${input.own.owner}/${input.own.name}.git`, `${input.parentFinalHead}:refs/fx/parentfinal`], undefined, NO_PROMPT);
  } catch (error) {
    // fx-swallow-ok: replaced by the closed refusal, which a later try can cure, and a closed class; the tool's text is dropped
    unreadable(classifyPrivateRead(error));
    throw new PlaneRouteError("private_read_failed", "the last commit of the parent could not be read");
  }
  if (!(await inHistory(input.privateBase, "refs/fx/parentfinal"))) throw new PlaneRouteError("base_not_on_parent", "the recorded start of the run is not in its parent's history");
  // The branch's own line (first parents) must lead back to the recorded start. A merge made the other way round, on top of other work with the parent's tip as its second parent, would put that work in the diff as the piece's.
  const line = await git(["rev-list", "--first-parent", "--parents", "refs/fx/head", `^${input.privateBase}`]);
  if (line !== "" && line.split("\n").at(-1)!.split(" ")[1] !== input.privateBase) throw refusedMerge();
  const merges = await git(["rev-list", "--parents", "--merges", "refs/fx/head", "^refs/fx/parentfinal", "^refs/fx/default"]);
  const restacks: string[] = [];
  /** Merges that brought in the parent's branch rather than the default branch. */
  const ofParentBranch: string[] = [];
  for (const line of merges === "" ? [] : merges.split("\n")) {
    const [commit, first, second, ...more] = line.split(" ");
    if (commit === undefined || first === undefined || second === undefined || more.length > 0) throw refusedMerge();
    const fromDefault = await inHistory(second, "refs/fx/default");
    if (!fromDefault) {
      if (!(await inHistory(second, "refs/fx/parentfinal"))) throw refusedMerge();
      ofParentBranch.push(commit);
    }
    // A plain merge git cannot make is a conflict: only a restack may resolve one.
    let plain: string | null = null;
    try {
      plain = await mergedTree(first, second);
    } catch {
      // fx-swallow-ok: no plain merge; the commit must then be shown to be a restack, or it is refused below
      plain = null;
    }
    if ((await git(["rev-parse", `${commit}^{tree}`])) === plain) continue;
    if (!fromDefault || !(await isRestack(commit, first, second))) throw refusedMerge();
    restacks.push(commit);
  }
  // One restack in a piece's life: a second would measure from a base holding lines the parent's review dropped, and read their absence as the piece removing them.
  if (restacks.length > 1) throw refusedMerge();
  for (const restack of restacks) for (const merge of ofParentBranch) if (await inHistory(restack, merge)) throw refusedMerge();
  // One best common ancestor each: with several, one of them would leave part of the parent's work in the diff.
  const held = async (ref: string): Promise<string> => {
    let found = "";
    try {
      found = await git(["merge-base", "--all", "refs/fx/head", ref]);
    } catch {
      // fx-swallow-ok: replaced by the closed refusal
    }
    if (!/^[0-9a-f]{40}$/.test(found)) throw refusedMerge();
    return found;
  };
  const ofDefault = await held("refs/fx/default");
  // A restacked piece holds the parent's work as the default branch has it: the default branch alone is what it is compared with.
  if (restacks.length > 0) return ofDefault;
  const ofParent = await held("refs/fx/parentfinal");
  if (await inHistory(ofParent, ofDefault)) return ofDefault;
  if (await inHistory(ofDefault, ofParent)) return ofParent;
  // A commit of its own, never pushed or referenced: it only gives the two histories one name for the diff.
  const combined = await git(["commit-tree", await mergedTree(ofParent, ofDefault), "-p", ofParent, "-p", ofDefault, "-m", "diff base"], who);
  // Parent work the default branch has since taken out, which the piece holds as taken out, would be published as the piece's removal.
  if (await undoneOnDefault(git, { head: "refs/fx/head", held: ofParent, seen: ofDefault, base: combined })) throw refusedMerge();
  return combined;
}

export interface PlanePublishDeps {
  /** `https://github.com` and `https://api.github.com` in the sandbox; a loopback http origin in a test. */
  gitOrigin: string;
  apiOrigin: string;
  say: (line: string) => void;
  fetchFn?: typeof fetch;
  tmpRoot?: string;
}

export async function runPlanePublish(input: PlanePublishInput, deps: PlanePublishDeps): Promise<void> {
  const say = (l: PlanePublishLine): void => deps.say(phaseLine(l));
  say({ phase: "building" });
  const inner = createGitTransport({ origin: deps.gitOrigin, caInfo: SYSTEM_CA_BUNDLE });
  let tip: string | undefined;
  let commit: string | undefined;
  let scanning = false;
  const transport: PublicGitTransport = {
    async fetchTip(dir, repo) {
      tip = await inner.fetchTip(dir, repo);
      if (!scanning) {
        scanning = true;
        say({ phase: "scanning" });
      }
      return tip;
    },
    async push(i) {
      await inner.push(i);
      commit = i.commit;
      // An update reports once, at the end, as `updated`; `pushed` is the first push of a branch.
      if (tip !== undefined && i.expectedHead === undefined) say({ phase: "pushed", branch: i.branch, head_sha: i.commit, tip_sha: tip });
    },
  };
  const pairing = { enabled: true as const, codeRepo: input.codeRepo, overlayGlobs: input.pairing.overlayGlobs, identifierRulesPath: input.pairing.identifierRulesPath, planDataRulesPath: input.pairing.planDataRulesPath };
  let work: string | undefined;
  let final: PlanePublishLine;
  let failureClass: PrivateReadClass | undefined;
  try {
    work = mkdtempSync(path.join(deps.tmpRoot ?? tmpdir(), "fx-pp-"));
    await planePushGit(work, ["init", "--bare", "--quiet", "--template="]);
    await assertSafeLocalConfig(work);
    try {
      await planePushGit(
        work,
        [...HARDENING(deps.gitOrigin), "fetch", "--no-tags", "--quiet", "--no-write-fetch-head", `${deps.gitOrigin}/${input.own.owner}/${input.own.name}.git`, `${input.privateHead}:refs/fx/head`, `${input.privateBase}:refs/fx/base`, `${input.privateDefaultTip}:refs/fx/default`, ...(input.privateBaseTip === undefined ? [] : [`${input.privateBaseTip}:refs/fx/parent`])],
        undefined,
        NO_PROMPT,
      );
    } catch (error) {
      // fx-swallow-ok: replaced by the closed refusal and a closed class; the tool's text can carry an address and is dropped here
      failureClass = classifyPrivateRead(error);
      throw new PlaneRouteError("private_read_failed", "the run's commits could not be read from the private repository");
    }
    try {
      await planePushGit(work, ["merge-base", "--is-ancestor", input.privateBase, input.privateHead]);
    } catch {
      // fx-swallow-ok: replaced by the closed refusal; the tool's text is dropped
      throw new PlaneRouteError("base_not_ancestor", "the recorded base is not an ancestor of the run's head");
    }
    // The base a round before this publish may have moved: for a change on the default branch it is where the head's history leaves the default branch; for a stacked change, where it leaves its parent's branch. Both are read here from the fetched commits.
    let privateBase = input.privateBase;
    // A change on the default branch must start on it. The one exception is a change whose stack parent merged: a squash merge leaves the parent's commits off the default branch, so its recorded start is not on it. That change is diffed
    // from its recorded start (what the code did before this check existed), which is only trustworthy when nothing was merged into the branch since: a merge commit in that range means a round (or the agent) brought in other work.
    let diffFromRecordedStart = false;
    if (input.baseIsDefaultMergeBase === true) {
      let startOnDefault = true;
      try {
        await planePushGit(work, ["merge-base", "--is-ancestor", input.privateBase, "refs/fx/default"]);
      } catch {
        // fx-swallow-ok: the answer is the refusal below, or the squash rule; the tool's text is dropped
        startOnDefault = false;
      }
      if (!startOnDefault) {
        if (input.parentMerged !== true) throw new PlaneRouteError("base_not_on_default", "the recorded start of the run is not on the default branch");
        const merges = (await planePushGit(work, ["rev-list", "--merges", "-n", "1", `${input.privateBase}..refs/fx/head`])).toString("utf8").trim();
        // A merge commit is accepted only when the parent's final head, from the platform's own record, shows it brought in nothing but the parent's (or the default branch's) work; the diff base is then worked out from those commits.
        if (merges !== "") privateBase = await baseAfterParentMerges(work, input, deps.gitOrigin, (cls) => (failureClass = cls));
        diffFromRecordedStart = true;
      }
    }
    if (input.privateBaseTip !== undefined) {
      // A stacked change's recorded start must be in its parent's history as the parent is now: a parent that was rewound or force-pushed has dropped it, and the merge base would then publish the dropped work.
      try {
        await planePushGit(work, ["merge-base", "--is-ancestor", input.privateBase, "refs/fx/parent"]);
      } catch {
        // fx-swallow-ok: replaced by the closed refusal; the tool's text is dropped
        throw new PlaneRouteError("base_not_on_parent", "the recorded start of the run is not in its parent's history");
      }
    }
    if ((input.baseIsDefaultMergeBase === true && !diffFromRecordedStart) || input.privateBaseTip !== undefined) {
      try {
        privateBase = (await planePushGit(work, ["merge-base", "refs/fx/head", input.privateBaseTip === undefined ? "refs/fx/default" : "refs/fx/parent"])).toString("utf8").trim();
        if (!/^[0-9a-f]{40}$/.test(privateBase)) throw new Error("no merge base");
      } catch {
        // fx-swallow-ok: replaced by the closed refusal; the tool's text is dropped
        throw new PlaneRouteError("base_unavailable", "the run's last commit and the branch it is based on have no common starting point");
      }
    }
    const result = await routeAndPush(
      { repoDir: work, privateBase, privateHead: input.privateHead, privateDefaultTip: input.privateDefaultTip, own: input.own, defaultBranch: "main", branch: input.branch, ...(input.updateOf === undefined ? {} : { updateOf: input.updateOf }), title: input.title, body: input.body, identity: input.identity, commitTime: input.commitTime },
      { loadPairing: async () => pairing, loadOwn: async () => input.own, api: createProxyPublicApi(input.codeRepo, deps.apiOrigin, deps.fetchFn), transport },
    );
    final =
      result.plane === "paired"
        ? { phase: "pr_opened", branch: result.branch, head_sha: result.commit, tip_sha: result.tip, pr_number: result.number }
        : result.plane === "updated"
          ? { phase: "updated", branch: result.branch, head_sha: result.commit, tip_sha: result.tip }
          : { phase: "refused", code: "bad_input" };
  } catch (error) {
    // fx-swallow-ok: the failure becomes the terminal line's closed code and place; its text is never sent
    if (error instanceof PlaneRouteError && error.code === "no_changes") final = { phase: "no_change" };
    else if (error instanceof PlaneRouteError && error.code === "pr_failed" && error.pushed && commit !== undefined && tip !== undefined) final = { phase: "pr_failed", branch: input.branch, head_sha: commit, tip_sha: tip };
    else {
      // A closed code (a route refusal, or the config check's own) is a refusal. Anything else (a failed mkdtemp, an unexpected git failure) is
      // not a decision about the change: it is rethrown after the cleanup below, so the run ends with no terminal line and reads as a crash.
      const code = codeOf(error);
      if (code === undefined) throw error;
      const refusals = error instanceof PlaneRouteError ? closed(error.refusals) : [];
      final = { phase: "refused", code, ...(code === "private_read_failed" && { failure_class: failureClass ?? "other" }), ...(refusals.length > 0 && { refusals }) };
    }
  } finally {
    // A detached `git gc --auto` can still be writing as the transfer ends; the retries cover it.
    if (work !== undefined) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  // After the removal: a run killed before this line leaves no terminal line, which the worker reads as a crash.
  say(final);
}

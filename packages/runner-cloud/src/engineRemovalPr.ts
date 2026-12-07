import { ENGINE_SECTION_MARKERS, isPyBlank, stripEngineSection } from "./engineMarkedSection.js";
import type { LocalOnlyGithub } from "./localOnlyGithub.js";

/**
 * D#845 ON-16b: the pull request that takes the engine's files out of a project's repository again. The cloud builds it itself, through the App and the
 * data API of the repository (trees, one commit, one ref, one pull request), never through a machine job, and it reads only paths, modes and blob ids,
 * never a file's contents.
 *
 * It deletes a file only when the merged install pull request ADDED it and its blob id is still the one the install left. A file the install only changed,
 * and a file somebody changed since, stays where it is and is listed in the pull request's body. Nothing here can delete the repository (the client is
 * `localOnlyGithub` with `engineRemove`, whose list holds no DELETE at all) or any branch other than the one it creates.
 *
 * D#845 C-A2: the one exception to "paths only". For `CLAUDE.md` and `.gitignore` alone it reads the file at the default branch's head and takes the engine's marked section
 * out (`engineMarkedSection.ts`), writing the rest back unchanged. Nothing else's text is read, and the text is held in memory only: it is never logged, never put in an error
 * or in the pull request body. Unreadable, oversized, non-UTF-8, symlinked or unclear-marker files are left alone and listed as `markers_unclear`.
 */
export type EngineRemovalCode = "install_pr_not_merged" | "tree_truncated" | "removal_branch_conflict" | "github_unavailable";
export class EngineRemovalError extends Error {
  constructor(readonly code: EngineRemovalCode) {
    super(`engine removal: ${code}`);
    this.name = "EngineRemovalError";
  }
}

export interface EngineRemovalInput {
  owner: string;
  repo: string;
  /** The merged install pull request's number. */
  installPr: number;
  /** The engine version the install put in, `major.minor.patch`. */
  version: string;
  /** The install pull request's head branch, when the caller knows it: the pull request is refused unless it matches. */
  installBranch?: string;
}
export interface EngineRemovalResult {
  outcome: "opened" | "exists" | "nothing_to_remove";
  prNumber: number | null;
  branch: string;
  removed: string[];
  /** Files whose engine section the pull request takes out (the rest of the file is written back as it was). */
  edited: string[];
  /** Paths left in place, with why. */
  left: Array<{ path: string; why: "changed_by_install" | "changed_since" | "markers_unclear" | "section_edited" | "user_file" }>;
}

type Entry = { sha: string; mode: string };
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const SHA = /^[0-9a-f]{40}$/;
const LIST_MAX = 100;
/** GitHub lists at most 3000 files of a pull request, 100 a page. */
const MAX_PAGES = 30;
const BODY_MAX = 60_000;
/** Files that belong to the project, not the engine, even when the install pull request added them: the removal never deletes them (the cloud's own config under `.fulcrumaxe/`, and the plan's PRD). */
const USER_FILES: readonly string[] = [".fulcrumaxe/runner-sandbox.json", ".fulcrumaxe/env.yaml", ".fulcrumaxe/roadmap.json", "docs/PRD.md"];
/** The most entries one tree call may hold (the fence's cap, `engineRemoveBodyFits`). */
const TREE_ENTRIES_MAX = 500;
/** The largest file whose text is read or written back (the fence holds the write to the same size). */
const TEXT_MAX = 1_048_576;
const fail = (): never => {
  throw new EngineRemovalError("github_unavailable");
};

export async function buildEngineRemovalPr(github: LocalOnlyGithub, input: EngineRemovalInput): Promise<EngineRemovalResult> {
  const { owner, repo, installPr, version } = input;
  const root = `/repos/${owner}/${repo}`;
  const branch = `fx/engine-remove-${version}`;
  const get = async (path: string, query?: Record<string, string>): Promise<Record<string, unknown>> => {
    const res = await github.request({ method: "GET", path, ...(query ? { query } : {}) });
    return res.status === 200 ? rec(res.body) : fail();
  };
  const findOpenPr = async (): Promise<number | null> => {
    const res = await github.request({ method: "GET", path: `${root}/pulls`, query: { head: `${owner}:${branch}`, state: "open", per_page: 1 } });
    if (res.status !== 200 || !Array.isArray(res.body)) return fail();
    const n = rec(res.body[0])["number"];
    return typeof n === "number" ? n : null;
  };
  const filesOf = async (number: number): Promise<Array<{ path: string; changeType: string }>> => {
    const out: Array<{ path: string; changeType: string }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await github.graphql("PullRequestFiles", { owner, name: repo, number, cursor });
      const files = rec(rec(rec(rec(rec(res.body)["data"])["repository"])["pullRequest"])["files"]);
      if (res.status !== 200 || !Array.isArray(files["nodes"]) || rec(res.body)["errors"] !== undefined) return fail();
      for (const n of files["nodes"] as unknown[]) {
        const { path, changeType } = rec(n);
        if (typeof path !== "string" || typeof changeType !== "string") return fail();
        out.push({ path, changeType });
      }
      const info = rec(files["pageInfo"]);
      if (info["hasNextPage"] !== true) return out;
      cursor = typeof info["endCursor"] === "string" ? info["endCursor"] : fail();
    }
    return fail();
  };
  const result = (outcome: EngineRemovalResult["outcome"], prNumber: number | null, removed: string[] = [], left: EngineRemovalResult["left"] = [], edited: string[] = []): EngineRemovalResult => ({ outcome, prNumber, branch, removed, edited, left });

  const installed = await get(`${root}/pulls/${installPr}`);
  const mergeSha = installed["merge_commit_sha"];
  if (installed["merged"] !== true || typeof mergeSha !== "string" || !SHA.test(mergeSha)) throw new EngineRemovalError("install_pr_not_merged");
  const baseName = (await get(root))["default_branch"];
  const headRef = rec(installed["head"])["ref"];
  if (typeof baseName !== "string" || rec(installed["base"])["ref"] !== baseName || typeof headRef !== "string" || headRef === branch || (input.installBranch !== undefined && headRef !== input.installBranch)) return fail();

  // What the install added, and what it only changed (a rename or a delete is a change too: that path is not ours to take).
  const added = new Set<string>();
  const changed = new Set<string>();
  for (const f of await filesOf(installPr)) (f.changeType === "ADDED" ? added : changed).add(f.path);

  // A rerun finds its open pull request and stops, but only when that pull request is OUR removal: it deletes exactly the set this run computes, nothing more
  // and nothing less. Anything else on that branch name was not made by us and is refused (the person closes it, deletes the branch and retries).
  const existing = async (deleted: readonly string[], edited: readonly string[]): Promise<number | null> => {
    const n = await findOpenPr();
    if (n === null) return null;
    const files = await filesOf(n);
    const want = new Map<string, string>([...deleted.map((p) => [p, "DELETED"] as const), ...edited.map((p) => [p, "MODIFIED"] as const)]);
    if (files.length !== want.size || !files.every((f) => want.get(f.path) === f.changeType)) throw new EngineRemovalError("removal_branch_conflict");
    return n;
  };

  const entries = (tree: Record<string, unknown>): Map<string, Entry> => {
    if (tree["truncated"] === true) throw new EngineRemovalError("tree_truncated");
    if (!Array.isArray(tree["tree"])) return fail();
    const out = new Map<string, Entry>();
    for (const e of tree["tree"] as unknown[]) {
      const { path, type, sha, mode } = rec(e);
      if (type === "blob" && typeof path === "string" && typeof sha === "string" && typeof mode === "string") out.set(path, { sha, mode });
    }
    return out;
  };
  const headCommit = rec(rec(await get(`${root}/git/ref/heads/${baseName}`))["object"])["sha"];
  if (typeof headCommit !== "string" || !SHA.test(headCommit)) return fail();
  const atInstall = entries(await get(`${root}/git/trees/${mergeSha}`, { recursive: "1" }));
  const headTree = await get(`${root}/git/trees/${headCommit}`, { recursive: "1" });
  const nowTree = entries(headTree);
  if (typeof headTree["sha"] !== "string" || !SHA.test(headTree["sha"])) return fail();

  const left: EngineRemovalResult["left"] = [...changed].sort().map((path) => ({ path, why: "changed_by_install" as const }));
  const deletions: Array<{ path: string; mode: string; type: "blob"; sha: null }> = [];
  for (const path of [...added].sort()) {
    const then = atInstall.get(path);
    const now = nowTree.get(path);
    if (now === undefined) continue; // already gone
    if (USER_FILES.includes(path)) left.push({ path, why: "user_file" });
    else if (then !== undefined && then.sha === now.sha && then.mode === now.mode) deletions.push({ path, mode: now.mode, type: "blob", sha: null });
    else left.push({ path, why: "changed_since" });
  }
  // The engine's marked sections in CLAUDE.md and .gitignore: read at the head, stripped in memory, written back. A file we are already deleting whole is not read.
  const edits: Array<{ path: string; mode: string; type: "blob"; content: string }> = [];
  for (const path of Object.keys(ENGINE_SECTION_MARKERS)) {
    const now = nowTree.get(path);
    if (now === undefined || deletions.some((d) => d.path === path)) continue;
    const text = now.mode === "120000" ? null : await readText(github, root, now.sha);
    // The same file as the install left it. A section somebody changed since is theirs now: it is kept, like a whole file changed since.
    const then = atInstall.get(path);
    const installed = text === null ? null : then === undefined || then.mode === "120000" ? null : then.sha === now.sha ? text : await readText(github, root, then.sha);
    const out = text === null ? ({ kind: "unclear" } as const) : stripEngineSection(path, text, installed);
    if (out.kind === "absent") continue;
    const i = left.findIndex((l) => l.path === path);
    if (i >= 0) left.splice(i, 1);
    if (out.kind === "unclear") left.push({ path, why: "markers_unclear" });
    else if (out.kind === "edited") left.push({ path, why: "section_edited" });
    else if (isPyBlank(out.text)) deletions.push({ path, mode: now.mode, type: "blob", sha: null });
    else edits.push({ path, mode: now.mode, type: "blob", content: out.text });
  }
  left.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const paths = deletions.map((d) => d.path);
  const editedPaths = edits.map((e) => e.path);
  const already = await existing(paths, editedPaths);
  if (already !== null) return result("exists", already, paths, left, editedPaths);
  if (deletions.length + edits.length === 0) return result("nothing_to_remove", null, [], left);
  const changes = [...deletions, ...edits];
  // One tree call holds at most 500 entries (the fence's cap), and an engine install is far bigger (layout 2's `.fulcrumaxe/engine/` alone is over a thousand files): the changes go in
  // as a chain of commits, each on the one before, and the branch is created at the last. Nothing is visible until the ref exists, so a failure part way leaves no branch.
  const parts = Math.ceil(changes.length / TREE_ENTRIES_MAX);
  let parent = headCommit;
  let baseTree: string = headTree["sha"];
  for (let i = 0; i < parts; i++) {
    const tree = await github.request({ method: "POST", path: `${root}/git/trees`, body: { base_tree: baseTree, tree: changes.slice(i * TREE_ENTRIES_MAX, (i + 1) * TREE_ENTRIES_MAX) } });
    const treeSha = rec(tree.body)["sha"];
    if (tree.status !== 201 || typeof treeSha !== "string") return fail();
    const message = `Remove the engine from the repository (v${version})${parts > 1 ? `, part ${i + 1} of ${parts}` : ""}`;
    const commit = await github.request({ method: "POST", path: `${root}/git/commits`, body: { message, tree: treeSha, parents: [parent] } });
    const commitSha = rec(commit.body)["sha"];
    if (commit.status !== 201 || typeof commitSha !== "string") return fail();
    parent = commitSha;
    baseTree = treeSha;
  }
  const commitSha = parent;
  // 422: the name is taken (or collides with another ref). A ref under `fx/` cannot be read through the fence, so a branch we did not just make is never trusted.
  const ref = await github.request({ method: "POST", path: `${root}/git/refs`, body: { ref: `refs/heads/${branch}`, sha: commitSha } });
  if (ref.status === 422) throw new EngineRemovalError("removal_branch_conflict");
  if (ref.status !== 201) return fail();

  const why = { changed_by_install: "the install changed it, it did not add it", changed_since: "changed since the install", markers_unclear: "the engine's section could not be found with certainty, so the file was not touched", section_edited: "the engine's section was edited since the install, so the file was not touched", user_file: "it is your project's own file, not the engine's, so it is kept" } as const;
  const rows = left.map((l) => `- \`${l.path.replaceAll("`", "'")}\` (${why[l.why]})`);
  const more = rows.length > LIST_MAX ? `\n- and ${rows.length - LIST_MAX} more` : "";
  const leftText = left.length === 0 ? "" : `\n\nLeft in place (${left.length}):\n\n${rows.slice(0, LIST_MAX).join("\n")}${more}`;
  const editText = editedPaths.length === 0 ? "" : ` It also takes the engine's own section out of ${editedPaths.map((p) => `\`${p}\``).join(" and ")}; the rest of ${editedPaths.length === 1 ? "that file is" : "those files are"} unchanged.${editedPaths.includes(".gitignore") ? " Taking the section out of `.gitignore` stops git ignoring the engine's local runtime files (for example the dashboard token file under `.autonomous-team`): delete them, or keep them ignored, before you commit anything." : ""}`;
  const body = `Removes the ${deletions.length} file(s) the engine install added and nobody has changed since.${editText} Nothing else is touched, and the repository stays.${leftText}`.slice(0, BODY_MAX);
  const pr = await github.request({ method: "POST", path: `${root}/pulls`, body: { title: `Remove the engine (v${version})`, head: branch, base: baseName, body, draft: false } });
  if (pr.status === 201 && typeof rec(pr.body)["number"] === "number") return result("opened", rec(pr.body)["number"] as number, paths, left, editedPaths);
  if (pr.status === 422) {
    const n = await existing(paths, editedPaths); // somebody opened it between our check and our call
    if (n !== null) return result("exists", n, paths, left, editedPaths);
  }
  return fail();
}

/** One file's text from its blob id, or null when it cannot be read with certainty (too big, not base64 UTF-8, a different blob than asked for). Never logged. */
async function readText(github: LocalOnlyGithub, root: string, sha: string): Promise<string | null> {
  const res = await github.request({ method: "GET", path: `${root}/git/blobs/${sha}` });
  if (res.status !== 200) return fail();
  const b = rec(res.body);
  if (b["sha"] !== sha || b["encoding"] !== "base64" || typeof b["content"] !== "string" || typeof b["size"] !== "number" || b["size"] > TEXT_MAX) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(b["content"].replace(/\n/g, ""), "base64"));
  } catch {
    // fx-swallow-ok: text that is not valid UTF-8 is "cannot read with certainty": the file is left alone and listed, and nothing from it is logged.
    return null;
  }
}

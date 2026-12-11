import { createHash } from "node:crypto";
import { LAYOUT_PATHS_MAX, classifyPlanPath, isLayoutPath, planFilePaths, type CurrentEntry } from "@fulcrumaxe/runner-protocol";
import { RunnerHttpError } from "./http.js";
import { RunPullRequestError, type PullRequestRepo, type RepoLayout, type SetupInstallPort } from "./runPullRequest.js";

/**
 * D#845 C-A1: the setup's layout check, run before a `project_setup` job is issued (so before any runner work, sandbox or bootstrap).
 *
 * The engine's installer writes into three folders of the repository root and replaces any file of the same name in them: `backend/`, `scripts/` and `hooks/`. It also replaces three files of `.claude/commands/`:
 * `coldstart.md`, `start-the-day.md` and `update.md`. (It leaves an existing `requirements.txt`, `.mcp.json` and `CLAUDE.md` alone, adds to `.gitignore` and to `.claude/settings.json` by markers and merges, and creates
 * `.autonomous-team/`: none of those is an overwrite.) The approved plan is written as `docs/PRD.md` and `epics/NN-<key>.md`. A path in either set that already exists in the repository is a collision, and the install is
 * refused with the paths named.
 *
 * Two exceptions. A repository that already holds an engine install (`.autonomous-team/engine-install.json` is a file) is an UPDATE: the engine's own installer then backs up what it replaces, so the engine folders and
 * the three commands are not clashes. And a `docs/PRD.md` that is byte for byte the PRD this install would write is no clash (the same install again): its git object id is compared, no file content is read.
 *
 * Fail closed: a repository whose files could not be read is `repo_tree_unknown`, never a pass. The tree is read through the App (the install client's A36 read: names, kinds and the ids of the files in `docs`).
 */
export const ENGINE_OVERWRITE_ROOTS: readonly string[] = Object.freeze(["backend", "scripts", "hooks"]);
export const ENGINE_OVERWRITE_COMMANDS: readonly string[] = Object.freeze(["coldstart.md", "start-the-day.md", "update.md"]);

const refuse = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): RunnerHttpError => new RunnerHttpError(status, code, message, extra);

/** The git object id of a file with this text: sha1 of `blob <bytes>\0` and the bytes. The text is what the runner's renderer writes for the PRD (`render.ts`): LF line ends, no trailing blank lines, one final newline. */
export function prdBlobId(prdMd: string): string {
  const body = Buffer.from(`${prdMd.replace(/\r\n?/g, "\n").trimEnd()}\n`, "utf8");
  return createHash("sha1").update(`blob ${String(body.length)}\0`).update(body).digest("hex");
}

/** GitHub's file modes (as integers) of a regular file: 100644 and 100755. A symlink is typed `blob` by the GraphQL tree but has mode 120000, so the type alone never says "a file". */
const REGULAR_MODES: readonly number[] = [0o100644, 0o100755];
const isRegularFile = (entry: { type: string; mode?: number }): boolean => entry.type === "blob" && entry.mode !== undefined && REGULAR_MODES.includes(entry.mode);

/** Whether the repository already holds an engine install: `.autonomous-team/engine-install.json` is a regular file there (a symlink of that name is no marker, as in finalize). */
export const isEngineUpdate = (layout: Pick<RepoLayout, "team">): boolean => Array.isArray(layout.team) && layout.team.some((e) => e.name === "engine-install.json" && isRegularFile(e));

/** The clashing paths of a layout, by the class that makes each a clash (`planPathClass.ts`). */
export interface LayoutClashes {
  /** How many paths clash, before the list is cut. */
  all: number;
  /** The clashing paths, sorted, each once, at most `LAYOUT_PATHS_MAX`. */
  paths: string[];
  /** The same paths by kind: edited since we wrote them, no recorded id, or not ours. A path is in one group only. */
  groups: { ours_edited: string[]; no_hash: string[]; foreign: string[] };
  /** The plan files that exist, are ours and are unchanged: the install replaces them (no clash). Sorted, at most `LAYOUT_PATHS_MAX`. */
  replaced: string[];
  /** Whether the engine install marker is there. */
  marker: boolean;
}

/**
 * The clashing paths of a layout, sorted, each once, at most `LAYOUT_PATHS_MAX`. A name that is not a plain repo path is left out of the list (the refusal stands).
 * `prdOid` is the blob id of the PRD the plan would write (null: unknown); `recorded` is the marker's `plan_files` (repo path to `git:<oid>`; empty for an old marker). The cloud holds no engine template, so it cannot render
 * the epics and cannot tell an epic that is the new plan's from another: an epic is `same` only in finalize, which compares the bytes; here it is judged by the recorded id alone.
 */
export function layoutClashes(layout: Pick<RepoLayout, "root" | "docs" | "epics" | "team" | "commands">, planned: readonly string[], prdOid: string | null = null, recorded: Readonly<Record<string, string>> = {}): LayoutClashes {
  const groups = { ours_edited: new Set<string>(), no_hash: new Set<string>(), foreign: new Set<string>() };
  const replaced = new Set<string>();
  const marker = isEngineUpdate(layout);
  if (!marker) {
    for (const entry of layout.root) if (ENGINE_OVERWRITE_ROOTS.includes(entry.name)) groups.foreign.add(entry.name);
    if (Array.isArray(layout.commands)) for (const entry of layout.commands) if (ENGINE_OVERWRITE_COMMANDS.includes(entry.name)) groups.foreign.add(`.claude/commands/${entry.name}`);
  }
  const wanted = new Set(planned);
  for (const [folder, held] of [["docs", layout.docs], ["epics", layout.epics]] as const) {
    if (held === null) continue;
    if (held === "file") {
      // the folder's name is taken by a file or a link: nothing of the plan can be written under it
      if (planned.some((path) => path.startsWith(`${folder}/`))) groups.foreign.add(folder);
      continue;
    }
    for (const entry of held) {
      const path = `${folder}/${entry.name}`;
      if (!wanted.has(path)) continue;
      const current: CurrentEntry = isRegularFile(entry) ? { kind: "file", oid: entry.oid ?? null } : { kind: "other" };
      const cls = classifyPlanPath({ current, marker, recorded: recorded[path], planned: path === "docs/PRD.md" ? prdOid : null });
      if (cls === "ours_unchanged") replaced.add(path);
      else if (cls === "ours_edited" || cls === "no_hash" || cls === "foreign") groups[cls].add(path);
    }
  }
  const sortedPlain = (set: Set<string>): string[] => [...set].sort().filter(isLayoutPath);
  const every = [...groups.ours_edited, ...groups.no_hash, ...groups.foreign].sort();
  const paths = every.filter(isLayoutPath).slice(0, LAYOUT_PATHS_MAX);
  const shown = new Set(paths);
  const only = (set: Set<string>): string[] => sortedPlain(set).filter((p) => shown.has(p));
  return { all: every.length, paths, groups: { ours_edited: only(groups.ours_edited), no_hash: only(groups.no_hash), foreign: only(groups.foreign) }, replaced: sortedPlain(replaced).slice(0, LAYOUT_PATHS_MAX), marker };
}

/** What the layout read says of the repository for one plan: the clashes, the files that would be replaced, and whether the engine's marker is there (the person may then keep the existing engine). */
export async function readLayoutState(port: SetupInstallPort | null | undefined, repo: PullRequestRepo, plan: { roadmap: ReadonlyArray<{ row_key: string }>; prd_md?: string }): Promise<LayoutClashes> {
  if (!port) throw refuse(503, "repo_tree_unknown", "the repository's files could not be read now");
  let layout: RepoLayout;
  let recorded: Record<string, string> = {};
  try {
    layout = await port.repoLayout({ repo });
    // one small read of the manifest, only when there is one; an unreadable or oversize manifest is an old marker (no recorded ids), never a pass
    if (isEngineUpdate(layout)) recorded = (await port.engineInstallPlanFiles({ repo })) ?? {};
  } catch (error) {
    if (error instanceof RunnerHttpError) throw error;
    // fx-swallow-ok: replaced by the closed code; the failure's text can carry a repository name or a token
    if (error instanceof RunPullRequestError || error instanceof Error) throw refuse(503, "repo_tree_unknown", "the repository's files could not be read now");
    throw error;
  }
  return layoutClashes(layout, planFilePaths(plan), typeof plan.prd_md === "string" ? prdBlobId(plan.prd_md) : null, recorded);
}

/**
 * Throws the refusal, or returns when the repository holds none of the paths the install writes. 409 `layout_collision` carries `paths`; 503 `repo_tree_unknown` is any failure to read the repository (or no port to read it with).
 * Nothing of GitHub's answer reaches the caller beyond the names of the clashing paths.
 */
export async function requireCleanLayout(port: SetupInstallPort | null | undefined, repo: PullRequestRepo, plan: { roadmap: ReadonlyArray<{ row_key: string }>; prd_md?: string }): Promise<LayoutClashes> {
  const state = await readLayoutState(port, repo, plan);
  if (state.all > 0) throw refuse(409, "layout_collision", "the repository already has files the install would write", { paths: state.paths, groups: state.groups, engine_present: state.marker, all: state.all });
  return state;
}

import { createHash } from "node:crypto";
import { LAYOUT_PATHS_MAX, isLayoutPath, planFilePaths } from "@fulcrumaxe/runner-protocol";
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

/** Whether the repository already holds an engine install: `.autonomous-team/engine-install.json` is a file there. */
export const isEngineUpdate = (layout: Pick<RepoLayout, "team">): boolean => Array.isArray(layout.team) && layout.team.some((e) => e.name === "engine-install.json" && e.type === "blob");

/** The clashing paths of a layout, sorted, each once, at most `LAYOUT_PATHS_MAX`. A name that is not a plain repo path is left out of the list (the refusal stands). */
export function layoutClashes(layout: Pick<RepoLayout, "root" | "docs" | "epics" | "team" | "commands">, planned: readonly string[], prdOid: string | null = null): { all: number; paths: string[] } {
  const hit = new Set<string>();
  const update = isEngineUpdate(layout);
  if (!update) {
    for (const entry of layout.root) if (ENGINE_OVERWRITE_ROOTS.includes(entry.name)) hit.add(entry.name);
    if (Array.isArray(layout.commands)) for (const entry of layout.commands) if (ENGINE_OVERWRITE_COMMANDS.includes(entry.name)) hit.add(`.claude/commands/${entry.name}`);
  }
  const wanted = new Set(planned);
  for (const [folder, held] of [["docs", layout.docs], ["epics", layout.epics]] as const) {
    if (held === null) continue;
    if (held === "file") {
      // the folder's name is taken by a file or a link: nothing of the plan can be written under it
      if (planned.some((path) => path.startsWith(`${folder}/`))) hit.add(folder);
      continue;
    }
    for (const entry of held) {
      const path = `${folder}/${entry.name}`;
      if (!wanted.has(path)) continue;
      // the plan's own PRD, byte for byte, is the same install again: no clash
      if (path === "docs/PRD.md" && prdOid !== null && entry.type === "blob" && entry.oid === prdOid) continue;
      hit.add(path);
    }
  }
  const sorted = [...hit].sort();
  return { all: sorted.length, paths: sorted.filter(isLayoutPath).slice(0, LAYOUT_PATHS_MAX) };
}

/**
 * Throws the refusal, or returns when the repository holds none of the paths the install writes. 409 `layout_collision` carries `paths`; 503 `repo_tree_unknown` is any failure to read the repository (or no port to read it with).
 * Nothing of GitHub's answer reaches the caller beyond the names of the clashing paths.
 */
export async function requireCleanLayout(port: SetupInstallPort | null | undefined, repo: PullRequestRepo, plan: { roadmap: ReadonlyArray<{ row_key: string }>; prd_md?: string }): Promise<void> {
  if (!port) throw refuse(503, "repo_tree_unknown", "the repository's files could not be read now");
  let layout: RepoLayout;
  try {
    layout = await port.repoLayout({ repo });
  } catch (error) {
    if (error instanceof RunnerHttpError) throw error;
    // fx-swallow-ok: replaced by the closed code; the failure's text can carry a repository name or a token
    if (error instanceof RunPullRequestError || error instanceof Error) throw refuse(503, "repo_tree_unknown", "the repository's files could not be read now");
    throw error;
  }
  const clash = layoutClashes(layout, planFilePaths(plan), typeof plan.prd_md === "string" ? prdBlobId(plan.prd_md) : null);
  if (clash.all > 0) throw refuse(409, "layout_collision", "the repository already has files the install would write", { paths: clash.paths });
}


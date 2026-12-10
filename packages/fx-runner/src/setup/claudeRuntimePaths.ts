/**
 * What Claude Code writes while it runs is never part of an engine install or update: its per-project transcripts and memory, todo lists, statistics, shell snapshots and session logs, and, as a backstop, its
 * local settings. A setup guest's commit must hold none of it (a customer repository once received an update pull request carrying twenty memory files: the engine's bootstrap copies its memory files into
 * `.claude/projects/-<slug>/memory/` on purpose, and the slug was the guest's work directory; the source is fixed separately in the engine). Two layers use this list: the guest resets these paths to the base commit's state
 * before it commits (`guestScripts.ts`; a file the base already tracks is left as it is), and the host refuses a bundle whose commit changes one (`setupPolicy.ts`). The list is a denylist because the engine's declared
 * install paths are not known to the runner; a new Claude Code runtime location needs adding here.
 */
/** Git pathspecs, relative to the repository root, case-insensitive like the host matcher. The `glob` form keeps `*` inside one path segment, so `.claude/*.jsonl` means session logs directly under `.claude`. */
export const CLAUDE_RUNTIME_PATHSPECS: readonly string[] = Object.freeze([
  ":(icase).claude/projects",
  ":(icase).claude/todos",
  ":(icase).claude/statsig",
  ":(icase).claude/shell-snapshots",
  ":(icase,glob).claude/*.jsonl",
  ":(icase).claude/settings.local.json",
]);

const RUNTIME_DIRS = new Set(["projects", "todos", "statsig", "shell-snapshots"]);
const RUNTIME_FILES = new Set(["settings.local.json"]);

/** True for a repository-relative path under a Claude Code runtime location, on lower-cased segments so a case-folding file system cannot get around it. */
export const isClaudeRuntimePath = (relative: string): boolean => {
  const parts = relative.toLowerCase().split("/");
  const second = parts[1];
  if (parts[0] !== ".claude" || second === undefined) return false;
  return RUNTIME_DIRS.has(second) || (parts.length === 2 && (second.endsWith(".jsonl") || RUNTIME_FILES.has(second)));
};

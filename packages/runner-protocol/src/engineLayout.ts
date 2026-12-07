/**
 * Where an engine install keeps its files. Layout 1 (the legacy install) puts them at the repository root (`backend/`, `scripts/`, `hooks/`); layout 2 puts everything the engine owns under
 * `.fulcrumaxe/engine/`. The install record, `.autonomous-team/engine-install.json`, says which one in its `layout` key; a record without the key is layout 1.
 *
 * `layoutOf` is the one place the cloud decides it, from what the caller has read: the record's parsed JSON (or undefined when there is none) and the repository's paths (or none). It never
 * guesses past the record: an explicit `layout` of 1 or 2 is the answer, and any other value is `null` (unknown), never layout 1. A repository with neither a record nor an engine folder is `null` too.
 */
export type EngineLayout = 1 | 2;

/** The folder layout 2 keeps the engine in, from the repository root. */
export const ENGINE_DIR_V2 = ".fulcrumaxe/engine";

/** Whether a repository path is inside layout 2's engine folder. */
export const isEngineDirPath = (path: string): boolean => path.startsWith(`${ENGINE_DIR_V2}/`);

export function layoutOf(input: { record?: unknown; paths?: Iterable<string> }): EngineLayout | null {
  const hasEngineDir = (): boolean => {
    for (const p of input.paths ?? []) if (isEngineDirPath(p)) return true;
    return false;
  };
  const record = input.record;
  if (typeof record === "object" && record !== null && !Array.isArray(record)) {
    if (!("layout" in record)) return hasEngineDir() ? 2 : 1;
    const layout = (record as { layout?: unknown }).layout;
    return layout === 1 || layout === 2 ? layout : null;
  }
  if (record !== undefined) return null;
  return hasEngineDir() ? 2 : null;
}

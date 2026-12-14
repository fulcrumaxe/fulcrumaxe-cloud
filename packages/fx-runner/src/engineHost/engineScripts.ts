import { lstatSync } from "node:fs";
import path from "node:path";
import { ENGINE_DIR_V2, type EngineLayout } from "@fulcrumaxe/runner-protocol";
import { readEngineLayout } from "../engineBridge/engineVersion.js";

/**
 * D#587 bug 116: where the engine's own scripts are in the checkout, chosen by the install's RECORDED layout (`readEngineLayout`: the install record's `layout`, read with the bridge's safety rules).
 * A layout 2 install (the cloud's) keeps everything the engine owns under `.fulcrumaxe/engine/`, so its poll is `<checkout>/.fulcrumaxe/engine/scripts/engine-team-log-poll.py`; a layout 1 install
 * keeps it at `<checkout>/scripts/`. The host used to hard-code the second place, so on a layout 2 install it found no script. The two places are never both searched: a layout 1 install never runs
 * anything from `.fulcrumaxe/engine/`, and a layout 2 install never falls back to `scripts/`, so a file planted in the folder the install does not use is not run. An unknown layout (no record, or
 * an unsafe one) finds nothing. The script and every folder above it must be real (a link is refused, never followed). The name is looked up at each use, because the engine can be installed while
 * the host runs.
 */
export interface EngineScriptLookup {
  /** Whether a regular file is there; the real one uses `lstat` and refuses a link. */
  exists?: ((file: string) => boolean) | undefined;
  /** The install's layout, or null; left out, read from the checkout's install record. */
  layout?: ((checkout: string) => EngineLayout | null) | undefined;
}

/** A regular file whose own name and whose folders below `checkout` are not links. */
function realFile(checkout: string, rel: string): boolean {
  try {
    let at = checkout;
    const parts = rel.split("/");
    for (const [i, part] of parts.entries()) {
      at = path.join(at, part);
      const info = lstatSync(at, { throwIfNoEntry: false });
      if (info === undefined || info.isSymbolicLink()) return false;
      if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()) return false;
    }
    return true;
  } catch {
    // fx-swallow-ok: a path that cannot be examined holds no script for the host to run
    return false;
  }
}

/** The install record and its marker must belong to the checkout's own owner (and not be links or open to others: `readEngineLayout`'s rules). */
const realLayout = (checkout: string): EngineLayout | null => {
  try {
    return readEngineLayout(checkout, lstatSync(checkout).uid);
  } catch {
    // fx-swallow-ok: a checkout that cannot be examined has no known layout
    return null;
  }
};

/** The script's path below the checkout for the recorded layout, or undefined when the layout is unknown or the script is not there. `name` is a plain file name. */
export function engineScriptRel(checkout: string, name: string, lookup: EngineScriptLookup = {}): string | undefined {
  if (checkout === "" || name !== path.basename(name)) return undefined;
  const layout = (lookup.layout ?? realLayout)(checkout);
  if (layout === null) return undefined;
  const rel = layout === 2 ? `${ENGINE_DIR_V2}/scripts/${name}` : `scripts/${name}`;
  const there = lookup.exists === undefined ? realFile(checkout, rel) : lookup.exists(path.join(checkout, rel));
  return there ? rel : undefined;
}

/** The script's absolute path, or undefined. */
export function engineScriptPath(checkout: string, name: string, lookup?: EngineScriptLookup): string | undefined {
  const rel = engineScriptRel(checkout, name, lookup);
  return rel === undefined ? undefined : path.join(checkout, rel);
}

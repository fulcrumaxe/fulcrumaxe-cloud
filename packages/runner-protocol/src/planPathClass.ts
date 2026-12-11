/**
 * Bug 7 (re-place over an existing engine install): the ONE rule that decides each plan path (`docs/PRD.md`, `epics/NN-<key>.md`), used by the cloud's layout check (`layoutClashes`) and held equal, by a shared
 * table test, to the runner's finalize script (a shell program in `fx-runner`, `guestScripts.ts`, which cannot import this).
 *
 * Six classes. A clash is `ours_edited`, `no_hash` or `foreign`; the other three let the plan file be written:
 *   absent          the path does not exist
 *   same            the current blob id equals the new plan's blob id (the same install again)
 *   ours_unchanged  the install marker records an id for this path and the file still has it: ours, replaceable
 *   ours_edited     the marker records an id for this path and the file has another one: a person edited it
 *   no_hash         the marker is there but records no id for this path (an old marker, or a path the install did not write)
 *   foreign         there is no marker at all, or the path is a folder, link or other non-file
 * The marker records ids as `git:<40 hex>` (the git object id of the exact bytes written) under `plan_files`, repo path to id. Only ids ever cross to the cloud, never content.
 */
import { createHash } from "node:crypto";

export const PLAN_PATH_CLASSES = ["absent", "same", "ours_unchanged", "ours_edited", "no_hash", "foreign"] as const;
export type PlanPathClass = (typeof PLAN_PATH_CLASSES)[number];
/** The classes that refuse the install. */
export const CLASHING_CLASSES: readonly PlanPathClass[] = Object.freeze(["ours_edited", "no_hash", "foreign"]);
export const PLAN_FILES_KEY = "plan_files";
/** The most ids a manifest's `plan_files` may hold when it is read: the plan's row cap plus the PRD, with room. */
export const PLAN_FILES_MAX = 300;
const RECORDED_ID = /^git:[0-9a-f]{40}$/;
const PLAN_PATH = /^(?:docs\/PRD\.md|epics\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,150})$/;

/** What a path holds now: nothing (`null`), a plain file with its git object id, or something that is not a plain file (a folder, a link, a submodule). */
export type CurrentEntry = { kind: "file"; oid: string | null } | { kind: "other" } | null;

export interface PlanPathInput {
  current: CurrentEntry;
  /** Whether the engine install marker is there. */
  marker: boolean;
  /** The id the marker records for this path (`git:<oid>`), or undefined. */
  recorded: string | undefined;
  /** The blob id of what the new plan would write at this path, or null when the reader cannot know it (the cloud cannot render the epics: it holds no engine template). */
  planned: string | null;
}

export function classifyPlanPath(input: PlanPathInput): PlanPathClass {
  const { current, marker, recorded, planned } = input;
  if (current === null) return "absent";
  if (current.kind === "other") return "foreign";
  if (planned !== null && current.oid !== null && current.oid === planned) return "same";
  if (!marker) return "foreign";
  if (recorded === undefined) return "no_hash";
  // a file whose id the reader could not get is never proven unchanged
  return current.oid !== null && recorded === `git:${current.oid}` ? "ours_unchanged" : "ours_edited";
}

/** The git object id of these bytes: sha1 of `blob <n>\0` and the bytes. */
export function gitBlobId(bytes: Buffer | string): string {
  const body = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  return createHash("sha1").update(`blob ${String(body.length)}\0`).update(body).digest("hex");
}

/**
 * The `plan_files` map of a parsed manifest, strictly: an object of plan paths to `git:<40 hex>`, at most `PLAN_FILES_MAX` entries. Anything else (no key, a wrong type, one bad entry, too many) is an OLD MARKER: `{}`, which
 * records no ids and is never a pass.
 */
export function parsePlanFiles(manifest: unknown): Record<string, string> {
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return {};
  const raw = (manifest as Record<string, unknown>)[PLAN_FILES_KEY];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > PLAN_FILES_MAX) return {};
  const out: Record<string, string> = {};
  for (const [path, id] of entries) {
    if (!PLAN_PATH.test(path) || typeof id !== "string" || !RECORDED_ID.test(id)) return {};
    out[path] = id;
  }
  return out;
}

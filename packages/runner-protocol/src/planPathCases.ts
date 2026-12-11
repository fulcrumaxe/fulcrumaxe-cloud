/**
 * Bug 7: the table both implementations of the plan path rule are held to (`planPathClass.ts`): the cloud's layout check (`layoutClashes`) and the runner's finalize script. Each case is a concrete repository state, not a
 * class name, so each side builds it its own way (a tree listing and an id map in the cloud, a scratch git repository and a marker file in the guest) and must answer the same class. The new plan writes `NEW_PRD` at `docs/PRD.md`.
 */
import type { PlanPathClass } from "./planPathClass.js";

export const PLAN_CASE_NEW_PRD = "# Plan\n\nThe plan.\n";
export const PLAN_CASE_OLD_PRD = "# Old plan\n\nWhat we wrote before.\n";
export const PLAN_CASE_EDITED_PRD = "# Old plan\n\nWhat we wrote before, and a line a person added.\n";

/** `symlink`: a link at the path (GitHub types it `blob`, with mode 120000: it is not a file we may replace). */
export type PlanCaseExisting = { kind: "none" } | { kind: "file"; content: string } | { kind: "folder" } | { kind: "symlink" };
/** `symlink`: the marker's name is a link, which is no marker. `ids`: the marker records the git blob id of this content at the case's path (or at `at`). `old`: a marker with no `plan_files`. `none`: no marker file. */
export type PlanCaseMarker = { kind: "none" } | { kind: "symlink" } | { kind: "old" } | { kind: "ids"; content: string; at?: string };
export interface PlanPathCase { name: string; path: string; existing: PlanCaseExisting; marker: PlanCaseMarker; expected: PlanPathClass }

export const PLAN_PATH_CASES: readonly PlanPathCase[] = Object.freeze([
  { name: "absent: nothing at the path, an install of ours is there", path: "docs/PRD.md", existing: { kind: "none" }, marker: { kind: "ids", content: PLAN_CASE_OLD_PRD }, expected: "absent" },
  { name: "absent: nothing at the path, no install", path: "docs/PRD.md", existing: { kind: "none" }, marker: { kind: "none" }, expected: "absent" },
  { name: "same: the file is the new plan's, no install", path: "docs/PRD.md", existing: { kind: "file", content: PLAN_CASE_NEW_PRD }, marker: { kind: "none" }, expected: "same" },
  { name: "same: the file is the new plan's, an old marker", path: "docs/PRD.md", existing: { kind: "file", content: PLAN_CASE_NEW_PRD }, marker: { kind: "old" }, expected: "same" },
  { name: "ours_unchanged: the marker records the id the file still has", path: "docs/PRD.md", existing: { kind: "file", content: PLAN_CASE_OLD_PRD }, marker: { kind: "ids", content: PLAN_CASE_OLD_PRD }, expected: "ours_unchanged" },
  { name: "ours_edited: the marker records an id and the file has another", path: "docs/PRD.md", existing: { kind: "file", content: PLAN_CASE_EDITED_PRD }, marker: { kind: "ids", content: PLAN_CASE_OLD_PRD }, expected: "ours_edited" },
  { name: "no_hash: an old marker records no ids", path: "docs/PRD.md", existing: { kind: "file", content: PLAN_CASE_OLD_PRD }, marker: { kind: "old" }, expected: "no_hash" },
  { name: "no_hash: the marker records an id for another path only", path: "epics/01-A1.md", existing: { kind: "file", content: PLAN_CASE_OLD_PRD }, marker: { kind: "ids", content: PLAN_CASE_OLD_PRD, at: "docs/PRD.md" }, expected: "no_hash" },
  { name: "foreign: a file and no marker at all", path: "docs/PRD.md", existing: { kind: "file", content: PLAN_CASE_OLD_PRD }, marker: { kind: "none" }, expected: "foreign" },
  { name: "foreign: a folder at the path, with a marker", path: "docs/PRD.md", existing: { kind: "folder" }, marker: { kind: "ids", content: PLAN_CASE_OLD_PRD }, expected: "foreign" },
  { name: "foreign: a symlink at the path, with a marker recording an id", path: "docs/PRD.md", existing: { kind: "symlink" }, marker: { kind: "ids", content: PLAN_CASE_OLD_PRD }, expected: "foreign" },
  { name: "foreign: a symlink at an epic path, no marker", path: "epics/01-A1.md", existing: { kind: "symlink" }, marker: { kind: "none" }, expected: "foreign" },
  { name: "foreign: the marker's name is a symlink (no marker) and the file differs from the new plan's", path: "docs/PRD.md", existing: { kind: "file", content: PLAN_CASE_OLD_PRD }, marker: { kind: "symlink" }, expected: "foreign" },
]);

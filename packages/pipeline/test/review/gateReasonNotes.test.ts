import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { protectedFileNote, protectedFileReason, toCode } from "@fx/core/src/work-items/driverEvents.js";
import { blockingReasons, onlyPersonMerges } from "@fx/core/src/work-items/mergeReadiness.js";

// Every reason the merge gate can answer, read from the type that lists them, so a new one is covered without touching this file.
const source = readFileSync(new URL("../../src/build/mergeGate.ts", import.meta.url), "utf8");
const union = source.slice(source.indexOf("export type MergeBlockReason ="));
const code = union.slice(0, union.search(/;\s*\n(?!\s*(\||\/))/m)).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
const REASONS = [...code.matchAll(/["`]([a-z][a-z0-9_]*(?:\$\{number\})?)["`]/g)].map((m) => toCode(m[1]!.replace("${number}", "7")));

describe("the note that names a protected file, beside the gate's reasons", () => {
  it("reads the whole list of reasons", () => {
    expect(REASONS.length).toBeGreaterThan(60);
    for (const known of ["held_stopped_by_person", "file_list_incomplete", "protected_file_outside_spec", "stacked_on_pr_7", "merge_call_refused", "merge_queue_waiting"]) expect(REASONS).toContain(known);
  });

  it("takes no gate reason for a note, and no reason holds the note's two underscores", () => {
    expect(REASONS.filter((r) => protectedFileNote(r) !== null || r.includes("__"))).toEqual([]);
    for (const reason of REASONS) if (!onlyPersonMerges([reason])) expect(blockingReasons([reason])).toEqual([reason]);
  });

  it("leaves out only the note, with file_list_incomplete alone and together with the protected-file reason", () => {
    const note = protectedFileReason("docs/CLAUDE.md");
    expect(protectedFileNote(note)).not.toBeNull();
    expect(blockingReasons(["file_list_incomplete"])).toEqual(["file_list_incomplete"]);
    expect(blockingReasons(["protected_file_outside_spec", "file_list_incomplete", note])).toEqual(["protected_file_outside_spec", "file_list_incomplete"]);
  });
});

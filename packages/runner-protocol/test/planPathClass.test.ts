import { describe, expect, it } from "vitest";
import { PLAN_CASE_NEW_PRD, PLAN_CASE_OLD_PRD, PLAN_PATH_CASES, classifyPlanPath, gitBlobId, parsePlanFiles, type CurrentEntry } from "../src/index.js";

/** Bug 7: the plan path rule (six classes), the blob ids it compares and the manifest map it reads. */
const idOf = (content: string): string => gitBlobId(content);

describe("gitBlobId", () => {
  it("is git's own blob id (fixed vectors made with `git hash-object`)", () => {
    expect(gitBlobId(PLAN_CASE_NEW_PRD)).toBe("f3af3b5212d3ffdec97c3fd7ed9e0aa9ca25e96a");
    expect(gitBlobId(PLAN_CASE_OLD_PRD)).toBe("03da4827dbce33aebdd6368399c8a2255800f512");
    expect(gitBlobId("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(gitBlobId("")).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(gitBlobId(Buffer.from("hello\n"))).toBe(gitBlobId("hello\n"));
  });
});

describe("classifyPlanPath over the shared cases", () => {
  for (const c of PLAN_PATH_CASES) {
    it(c.name, () => {
      const current: CurrentEntry = c.existing.kind === "none" ? null : c.existing.kind === "folder" || c.existing.kind === "symlink" ? { kind: "other" } : { kind: "file", oid: idOf(c.existing.content) };
      const recorded = c.marker.kind === "ids" && (c.marker.at ?? c.path) === c.path ? `git:${idOf(c.marker.content)}` : undefined;
      expect(classifyPlanPath({ current, marker: c.marker.kind !== "none" && c.marker.kind !== "symlink", recorded, planned: c.path === "docs/PRD.md" ? idOf(PLAN_CASE_NEW_PRD) : null })).toBe(c.expected);
    });
  }

  it("a file whose id could not be read is never proven unchanged, and an epic the reader cannot render is judged by the recorded id alone", () => {
    expect(classifyPlanPath({ current: { kind: "file", oid: null }, marker: true, recorded: "git:" + "a".repeat(40), planned: null })).toBe("ours_edited");
    expect(classifyPlanPath({ current: { kind: "file", oid: "b".repeat(40) }, marker: true, recorded: "git:" + "b".repeat(40), planned: null })).toBe("ours_unchanged");
  });
  it("an epic path of `.` or `..` is no plan path: a manifest naming one is an old marker", () => {
    const id = "git:" + "c".repeat(40);
    expect(parsePlanFiles({ plan_files: { "epics/..": id } })).toEqual({});
    expect(parsePlanFiles({ plan_files: { "epics/.": id } })).toEqual({});
    expect(parsePlanFiles({ plan_files: { "epics/.a": id, "epics/a..": id } })).toEqual({ "epics/.a": id, "epics/a..": id });
  });
});

describe("parsePlanFiles", () => {
  const id = "git:" + "c".repeat(40);
  it("reads a well-formed map", () => {
    expect(parsePlanFiles({ plan_files: { "docs/PRD.md": id, "epics/01-A1.md": id } })).toEqual({ "docs/PRD.md": id, "epics/01-A1.md": id });
  });
  it("anything else is an old marker: no key, wrong types, one bad entry, a path outside the plan, too many", () => {
    const many = Object.fromEntries(Array.from({ length: 301 }, (_, i) => [`epics/${i}-A.md`, id]));
    for (const bad of [null, undefined, 3, [], {}, { plan_files: null }, { plan_files: [] }, { plan_files: "x" }, { plan_files: { "docs/PRD.md": id, "epics/01-A1.md": "sha1:x" } }, { plan_files: { "docs/PRD.md": 1 } }, { plan_files: { "../x": id } }, { plan_files: { "scripts/a.sh": id } }, { plan_files: { "docs/PRD.md": "git:" + "C".repeat(40) } }, { plan_files: many }]) {
      expect(parsePlanFiles(bad), JSON.stringify(bad)?.slice(0, 60)).toEqual({});
    }
  });
});

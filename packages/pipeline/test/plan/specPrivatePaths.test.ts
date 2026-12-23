import { describe, expect, it } from "vitest";
import { buildSpecPrompt } from "../../src/plan/spec.js";
import { privateListsOf, privateListsSection, unclassifiedPrivatePaths } from "../../src/prompt/privatePaths.js";

const input = { title: "T", body: "B", comments: [], missingRoles: [] };

describe("the PM of a paired repository is told the private-only paths before a build is paid for", () => {
  it("names them, keeps them out of the file list and the criteria, and asks for the private work to be listed for a person", () => {
    const p = buildSpecPrompt({ ...input, privatePaths: ["tools/private/"] });
    expect(p).toContain("`tools/private/`");
    expect(p).toContain("Do not list them in `acceptance_files`");
    expect(p).toContain("Left for a person");
  });

  it("a Spec that names a private path in no list is the one sent back, and the approver reads both lists", () => {
    const answer = { summary: "s", spec: "1. Nothing in `docs/ops/staging.md` changes.", acceptance_files: ["src/a.ts"] };
    expect(unclassifiedPrivatePaths(["docs/ops/**"], answer, answer.acceptance_files)).toEqual(["docs/ops/staging.md"]);
    for (const list of ["private_files", "private_mentioned"]) expect(unclassifiedPrivatePaths(["docs/ops/**"], { ...answer, [list]: ["docs/ops/staging.md"] }, ["src/a.ts"]), list).toEqual([]);
    expect(buildSpecPrompt({ ...input, privatePaths: ["docs/ops/**"], classify: ["docs/ops/staging.md"] })).toContain("does it need a change there");
    const body = privateListsSection(privateListsOf({ private_files: ["docs/ops/a.md"], private_mentioned: ["docs/ops/b.md"] })).join("\n");
    expect(body).toContain("Needs a change (left for a person):\n- `docs/ops/a.md`");
    expect(body).toContain("Mentioned only:\n- `docs/ops/b.md`");
    // Model text never leaves the path characters, and a value that is no list still counts as an entry.
    expect(privateListsOf({ private_files: "rm -rf `x`" }).privateWork).toEqual(["rm?-rf??x?"]);
    expect(privateListsSection(privateListsOf({}))).toEqual([]);
  });

  it("an unpaired repository's prompt is unchanged", () => {
    expect(buildSpecPrompt({ ...input, privatePaths: [] })).toBe(buildSpecPrompt(input));
    expect(buildSpecPrompt(input)).not.toContain("private-only");
  });
});

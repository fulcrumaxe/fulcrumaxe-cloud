import { describe, expect, it } from "vitest";
import { buildSpecPrompt } from "../../src/plan/spec.js";

const input = { title: "T", body: "B", comments: [], missingRoles: [] };

describe("the PM of a paired repository is told the private-only paths before a build is paid for", () => {
  it("names them, keeps them out of the file list and the criteria, and asks for the private work to be listed for a person", () => {
    const p = buildSpecPrompt({ ...input, privatePaths: ["tools/private/"] });
    expect(p).toContain("`tools/private/`");
    expect(p).toContain("Do not list them in `acceptance_files`");
    expect(p).toContain("Left for a person");
  });

  it("an unpaired repository's prompt is unchanged", () => {
    expect(buildSpecPrompt({ ...input, privatePaths: [] })).toBe(buildSpecPrompt(input));
    expect(buildSpecPrompt(input)).not.toContain("private-only");
  });
});

import { describe, expect, it } from "vitest";
import { fixPrivatePathsLine, privatePathsLine, reviewerPrivatePathsLine, specPrivatePathsLines } from "../src/prompt/privatePaths.js";

/** A pairing may hold 100 paths: every prompt that states the rule names all of them, so none is judged or edited as if it were public. */
const PATHS = Array.from({ length: 100 }, (_, i) => `tools/private-${i}/`);

describe("the private-only lines name every path a pairing can hold", () => {
  const lines: Array<[string, string]> = [
    ["builder", privatePathsLine(PATHS)],
    ["reviewers", reviewerPrivatePathsLine(PATHS)],
    ["fix round", fixPrivatePathsLine(PATHS, false)],
    ["refused-publish round", fixPrivatePathsLine(PATHS, true)],
    ["Spec writer", specPrivatePathsLines(PATHS).join("\n")],
  ];
  for (const [who, text] of lines) {
    it(who, () => {
      for (const path of PATHS) expect(text).toContain(`\`${path}\``);
    });
  }
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { failureText } from "../apps/runs/runs-detail.js";

// The activity line's sentences are read as text, not imported: apps/workspace declares no dependency on @fx/core.
const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "core", "src", "onboarding", "previewProgress.ts"), "utf8");
const literal = /export const RUN_END_SENTENCES = Object\.freeze\((\{[\s\S]*?\n\})\);/.exec(SRC)?.[1];
const SENTENCES = literal ? new Function(`return (${literal});`)() : {};

describe("why a sandbox run failed: the run view and the activity line say the same thing", () => {
  it("reads the list it checks against (so a moved list cannot make the check vacuous)", () => {
    expect(Object.keys(SENTENCES).length).toBeGreaterThanOrEqual(13);
  });

  it.each(Object.keys(SENTENCES))("%s", (code) => {
    expect(failureText({ failure_reason: code })).toBe(SENTENCES[code]);
  });
});

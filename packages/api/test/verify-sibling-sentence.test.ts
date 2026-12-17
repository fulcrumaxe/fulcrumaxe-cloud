import { describe, expect, it } from "vitest";
import { verifySiblingWaitSentence, verifyWithSiblingSentence } from "../src/routes/work-item-activity.js";

/** Bug 174: the lines a split family's merged child shows. Fixed words around a pull request number or a plan key (a planned child never has an issue number). */
describe("verifySiblingWaitSentence", () => {
  it("names the sibling by its pull request once it has one", () => {
    expect(verifySiblingWaitSentence({ pr_number: 1918, key: "ui" })).toBe("Checks once #1918 merges.");
  });

  it("names it by its plan key before it has a pull request, and never prints null or undefined", () => {
    const line = verifySiblingWaitSentence({ pr_number: null, key: "ui" });
    expect(line).toBe('Checks once the "ui" pull request merges.');
    expect(line).not.toMatch(/null|undefined/);
  });

  it("has a generic fallback when nothing names it", () => {
    expect(verifySiblingWaitSentence({ pr_number: null, key: "" })).toBe("Checks once the other planned pull request merges.");
  });
});

describe("verifyWithSiblingSentence", () => {
  it("says which merge the shared check ran on", () => {
    expect(verifyWithSiblingSentence({ pr_number: 1918, key: "ui" })).toBe("Checked together with #1918, which merged last and included this merge.");
    expect(verifyWithSiblingSentence({ pr_number: null, key: "ui" })).toBe('Checked together with the "ui" pull request, which merged last and included this merge.');
    expect(verifyWithSiblingSentence({ pr_number: null, key: "" })).not.toMatch(/null|undefined/);
  });
});

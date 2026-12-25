import { describe, expect, it } from "vitest";
import { groundAnswer } from "../../src/verifyBrowser/ground.js";

const answer = (extra: Record<string, unknown>) => ({ journeys: [{ id: "c1", result: "blocked", steps: [], console_errors: 0, undo_checked: false, reloaded: false, ...extra }] });
const trace = { sawFact: () => true, sawNumber: () => true };

describe("the tester's statement that a point was judged by looking", () => {
  it.each([true, false])("is taken as %s", (said) => {
    expect(groundAnswer(answer({ judged_without_acting: said }), trace).ok).toBe(true);
  });
  it("must be true or false", () => {
    expect(groundAnswer(answer({ judged_without_acting: "yes" }), trace).ok).toBe(false);
  });
});

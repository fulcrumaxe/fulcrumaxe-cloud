import { describe, expect, it } from "vitest";
import { verifyTurnSentence } from "../src/routes/work-item-activity.js";

/** Bug 173: the line a post-merge check shows while it waits behind another item's check. Fixed words around one number. */
describe("verifyTurnSentence", () => {
  it("names the item by its issue number and says the checks run one at a time", () => {
    expect(verifyTurnSentence({ pr_number: 1904, issue_number: 77 })).toBe("Waits for issue #77's check to finish. This repository's checks run one at a time.");
  });

  it("falls back to the pull request when the item has no issue number, and never prints null or undefined", () => {
    const line = verifyTurnSentence({ pr_number: 1904, issue_number: null });
    expect(line).toBe("Waits for pull request #1904's check to finish. This repository's checks run one at a time.");
    expect(line).not.toMatch(/null|undefined/);
  });
});

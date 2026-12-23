// apps/workspace/test/pipeline-merge-hold.test.mjs
//
// A hold saved after a merge was handed to GitHub: the server writes what could and could not be done about it (`merge_hold`), and the card shows that
// sentence as it is. Anything else draws nothing.
import { describe, expect, it } from "vitest";
import { buildInsight } from "../apps/pipeline/pipeline-insight.js";

const BASE = { stage: "changes_requested", repo: { owner: "acme", name: "widgets" }, issue_number: 7, pr_number: 57, auto_merge: true, steps: [], comments: [], runs: [], actions: [] };
const SENTENCE = "Someone turned on auto-merge for this pull request on GitHub. GitHub may still merge it.";

describe("the merge hold line", () => {
  it("is the server's sentence", () => {
    expect(buildInsight({ ...BASE, merge_hold: { sentence: SENTENCE } }, "UTC").mergeHold).toBe(SENTENCE);
  });

  it.each([undefined, null, {}, { sentence: "" }, { sentence: 7 }])("is nothing for %j", (merge_hold) => {
    expect(buildInsight({ ...BASE, merge_hold }, "UTC").mergeHold).toBeNull();
  });
});

import { describe, it, expect } from "vitest";
import { reviewRounds } from "../apps/pipeline/pipeline-card.js";
import { verdictView } from "../apps/runs/runs-detail.js";

const reviewer = (verdict, findings, role = "debater") => ({ role, verdict, findings, findings_more: 0, findings_unshown: 0, summary: null, not_checked: null, unverified: [], earlier_asked_changes: false, earlier_findings: [], earlier_findings_more: 0, earlier_findings_unshown: 0 });
const titles = (...reviewers) => reviewRounds([{ head: "a".repeat(40), at: "2026-12-29T00:00:00Z", reviewers }], () => "Second reviewer");

describe("the second reviewer on the card", () => {
  it("says it passed with notes, and says where it asked for changes without proof", () => {
    const model = titles(reviewer("pass", ["one", "two"]), reviewer("unproven", ["one"]), reviewer("pass", []));
    expect(model.rounds[0].reviewers.map((r) => r.title)).toEqual(["Second reviewer passed with 2 notes", "Second reviewer said needs fix, without proof; 1 note", "Second reviewer passed"]);
    expect(model.open).toBe(false);
    expect(titles(reviewer("needs-fix", ["one"])).rounds[0].reviewers[0].title).toBe("Second reviewer asked for changes");
  });

  it("leaves another reviewer's pass with findings as it was", () => {
    expect(titles(reviewer("pass", ["one"], "code-reviewer")).rounds[0].reviewers[0].title).toBe("Second reviewer passed");
  });

  it("names it on the run too", () => {
    expect(verdictView("needs-fix-unproven")).toEqual({ label: "said needs fix, without proof", tone: "plain" });
  });
});

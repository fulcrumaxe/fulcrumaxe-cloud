import { describe, expect, it } from "vitest";
import { buildSeatPrompt } from "../src/plan/panel.js";

// Bug 135 part 2, condition 1: the researcher has no checkout, so the comments of seats that read the private repository must never reach it.
const prior = [
  { role: "technical-architect" as const, comment: "SECRET-R1-ARCHITECT see src/internal/billing.ts" },
  { role: "security-expert" as const, comment: "SECRET-R1-SECURITY the key lives in config/private" },
];

describe("the researcher's panel prompt", () => {
  it("holds no round 1 comment in round 2, and no heading for them", () => {
    const prompt = buildSeatPrompt({ role: "researcher", round: 2, title: "T", body: "B", priorComments: prior });
    expect(prompt).not.toContain("SECRET-R1");
    expect(prompt).not.toContain("ROUND 1 COMMENTS");
    expect(prompt).toContain("BODY:");
  });

  it("still gives every other seat the round 1 comments in round 2", () => {
    const prompt = buildSeatPrompt({ role: "technical-architect", round: 2, title: "T", body: "B", priorComments: prior });
    expect(prompt).toContain("SECRET-R1-SECURITY");
    expect(prompt).toContain("ROUND 1 COMMENTS");
  });
});

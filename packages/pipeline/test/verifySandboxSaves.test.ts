import { describe, expect, it } from "vitest";
import { BILLING_LINE, KEPT_LINE, PERSON_LINE, SAVES_ON_LINE, buildVerifyPrompt } from "../src/verify/prompt.js";

describe("D#6: what a sandbox check is told it may save", () => {
  const input = { baseUrl: "https://app.example.test", mergeSha: "a".repeat(40), deployedCommit: "a".repeat(40), journeys: [{ id: "c1", source: "criterion" as const, text: "Open the page" }] };
  const lines = (sandbox?: { saves: boolean }) => buildVerifyPrompt({ ...input, ...(sandbox === undefined ? {} : { sandbox }) }).split("\n");
  it("with saving off the card is the same as for any check, to the character", () => {
    expect(buildVerifyPrompt({ ...input, sandbox: { saves: false } })).toBe(buildVerifyPrompt(input));
  });

  it("a sandbox that may save is told about billing, what it may save and how to say where it is kept", () => {
    const added = lines({ saves: true }).filter((l) => !lines().includes(l));
    expect(added).toEqual([BILLING_LINE, SAVES_ON_LINE, KEPT_LINE, PERSON_LINE]);
  });
});

import { describe, expect, it } from "vitest";
import { BILLING_LINE, KEPT_LINE, LOOKED_LINE, PERSON_LINE, SAVES_ON_LINE, buildVerifyPrompt } from "../src/verify/prompt.js";

describe("D#6: what a sandbox check is told it may save", () => {
  const input = { baseUrl: "https://app.example.test", mergeSha: "a".repeat(40), deployedCommit: "a".repeat(40), journeys: [{ id: "c1", source: "criterion" as const, text: "Open the page" }] };
  const lines = (sandbox?: { saves: boolean }) => buildVerifyPrompt({ ...input, ...(sandbox === undefined ? {} : { sandbox }) }).split("\n");
  it("with saving off the card is the same as for any check, to the character", () => {
    expect(buildVerifyPrompt({ ...input, sandbox: { saves: false } })).toBe(buildVerifyPrompt(input));
  });

  it("a sandbox that may save is told about billing, what it may save and how to say where it is kept", () => {
    const added = lines({ saves: true }).filter((l) => !lines().includes(l));
    expect(added).toEqual([BILLING_LINE, SAVES_ON_LINE, KEPT_LINE, LOOKED_LINE, PERSON_LINE]);
  });

  it("a check with practice cards is told their titles and that only they may be prioritised and moved", () => {
    const added = buildVerifyPrompt({ ...input, sandbox: { saves: true, practiceCards: "Practice card 1234abcd" } }).split("\n").filter((l) => !lines({ saves: true }).includes(l));
    expect(added).toHaveLength(1);
    expect(added[0]).toContain('titled "Practice card 1234abcd A" to "Practice card 1234abcd E"');
    expect(added[0]).toContain("on them, and on no other item, you may set the priority and move cards");
    // A priority change gives up the card's place, so the card says which cards are for which, what order to work in, and that a refusal here is ours.
    expect(added[0]).toContain("Change priority only on A and B. Move only C, D and E, and only among themselves, never past another item.");
    expect(added[0]).toContain("if one point needs both on one card, move it before you change its priority");
    expect(added[0]).toContain('A refused save on these cards is this check\'s own limit, not a fault of the app: answer that point "blocked", never failed.');
  });

  it("billing pages are closed to the tester, who reads figures on the card instead", () => {
    expect(BILLING_LINE).toContain("do not open it, not even to check a figure");
    expect(BILLING_LINE).toContain("on the item's card");
    expect(BILLING_LINE).toContain("A journey that asks what a billing page shows, even as one step, is blocked: a figure read anywhere else is not that page.");
  });
});

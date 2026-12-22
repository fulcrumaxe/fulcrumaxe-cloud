import { UNTRUSTED_DELIMITER_END } from "@fx/trust";
import { describe, expect, it } from "vitest";
import { SCAN_NOTE_LIST_MAX, scanRefusalNote } from "../src/scanFix.js";

const entry = (place: string, rule_key = "rule.key") => ({ kind: "plan_data", place, rule_key });

describe("the refusal list a scan fix round is told", () => {
  it.each([
    ["an unclosed comment opener", "apps/<!--x.ts:1"],
    ["a fullwidth one", "apps/\uFF1C!--x.ts:1"],
    ["one split by an invisible character", "apps/<\u200B!--x.ts:1"],
  ])("a place holding %s hides no later entry", (_n, place) => {
    const note = scanRefusalNote([entry(place), entry("apps/second.ts:2", "second.rule"), entry("apps/third.ts:3")]);
    expect(note).toContain("apps/_!--x.ts:1: rule.key");
    expect(note).toContain("apps/second.ts:2: second.rule");
    expect(note).toContain("apps/third.ts:3: rule.key");
  });

  it("is cut at whole entries, and says how many were left out", () => {
    // NFKC turns each of these ligatures into many characters, so a stored entry can grow far past its stored length.
    const refusals = Array.from({ length: 100 }, (_v, i) => entry(`apps/${i}/${"\uFDFA".repeat(40)}.ts:1`));
    const note = scanRefusalNote(refusals);
    const lines = note.split("\n").filter((l) => l.startsWith("apps/"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(100);
    expect(lines.every((l) => l.endsWith(".ts:1: rule.key"))).toBe(true);
    expect(lines.join("\n").length).toBeLessThanOrEqual(SCAN_NOTE_LIST_MAX);
    expect(note.endsWith(`${UNTRUSTED_DELIMITER_END}\n(${100 - lines.length} more refused locations are not listed here.)`)).toBe(true);
  });

  it("says nothing about omissions when every entry fits", () => {
    expect(scanRefusalNote([entry("apps/a.ts:1")])).not.toContain("not listed");
  });
});

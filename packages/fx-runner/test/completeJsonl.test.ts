import { describe, expect, it } from "vitest";
import { completeJsonl } from "./completeJsonl.js";

describe("completeJsonl", () => {
  it("returns only the complete records when the last line is cut mid-JSON", () => {
    const text = `${JSON.stringify({ event: "start" })}\n${JSON.stringify({ event: "user", text: "x".repeat(5000) })}\n{"event":"us`;
    expect(completeJsonl(text).map((r) => r.event)).toEqual(["start", "user"]);
  });
  it("returns nothing for a first line with no newline yet, and for an empty file", () => {
    expect(completeJsonl('{"event":"sta')).toEqual([]);
    expect(completeJsonl("")).toEqual([]);
  });
  it("still throws on a corrupt complete line", () => {
    expect(() => completeJsonl("not json\n")).toThrow();
  });
});

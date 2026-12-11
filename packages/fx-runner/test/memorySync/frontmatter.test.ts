import { describe, expect, it } from "vitest";
import { kindOf, parseMemoryFile, whyOf } from "../../src/memorySync/frontmatter.js";

describe("memory file frontmatter", () => {
  it("reads the closed keys and the body after the block, trimmed", () => {
    const parsed = parseMemoryFile('---\nname: "a b"\ndescription: why it matters\ntype: user\nother: ignored\n---\n\n  The body.\n\n');
    expect(parsed).toEqual({ meta: { name: "a b", description: "why it matters", type: "user" }, body: "The body." });
  });

  it("a file with no closed block, or none at all, has no frontmatter", () => {
    expect(parseMemoryFile("no block")).toBeUndefined();
    expect(parseMemoryFile("---\nname: x\nno end")).toBeUndefined();
  });

  it("handles CRLF and a byte order mark", () => {
    expect(parseMemoryFile("﻿---\r\ntype: project\r\n---\r\nbody\r\n")).toEqual({ meta: { type: "project" }, body: "body" });
  });

  it("maps types to kinds, with fx_kind winning and unknown words falling back to fact", () => {
    expect(kindOf({ type: "feedback" })).toBe("convention");
    expect(kindOf({ type: "user" })).toBe("preference");
    expect(kindOf({ type: "reference" })).toBe("fact");
    expect(kindOf({ type: "feedback", fx_kind: "decision" })).toBe("decision");
    expect(kindOf({ type: "feedback", fx_kind: "nonsense" })).toBe("convention");
    expect(kindOf({})).toBe("fact");
  });

  it("cuts the description to 256 bytes on a character boundary", () => {
    const why = whyOf({ description: "é".repeat(200) });
    expect(new TextEncoder().encode(why ?? "").length).toBeLessThanOrEqual(256);
    expect(why).toBe("é".repeat(128));
    expect(whyOf({ description: "  " })).toBeUndefined();
  });
});

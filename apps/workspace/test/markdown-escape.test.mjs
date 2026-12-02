// apps/workspace/test/markdown-escape.test.mjs
//
// PH-4.7-F2: the interview text escaper (packages/interview escapeAnswer) and the workspace
// renderer (apps/_lib/markdown.js) must agree. Escaped text shows as exactly what the person
// typed and never becomes a link.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMarkdown, renderMarkdown } from "../apps/_lib/markdown.js";

class FakeNode {}
class FakeText extends FakeNode {
  constructor(t) { super(); this.text = t; }
}
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; }
  set className(v) { this.attrs.class = v; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener() {}
  appendChild(c) { this.children.push(c); }
}
for (const k of ["href", "rel", "target"]) {
  Object.defineProperty(FakeEl.prototype, k, { set(v) { this.attrs[k] = v; }, get() { return this.attrs[k]; }, configurable: true });
}
const all = (n, out = []) => (out.push(n), n instanceof FakeEl && n.children.forEach((c) => all(c, out)), out);
const tags = (n) => all(n).filter((x) => x instanceof FakeEl).map((x) => x.tag);

beforeEach(() => {
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("document", { createElement: (t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) });
});
afterEach(() => vi.unstubAllGlobals());

const flat = (nodes) => nodes.map((n) => (n.c ? flat(n.c) : n.v ?? "")).join("");
const plainText = (md) => parseMarkdown(md).map((b) => (b.t === "p" ? flat(b.c) : "")).join("\n");
const noLink = (md) => !JSON.stringify(parseMarkdown(md)).includes('"t":"link"');

describe("backslash escapes (PH-4.7-F2)", () => {
  it("a backslash before punctuation is that character and starts nothing", () => {
    expect(plainText("\\[a\\](https://evil.example/x)")).toBe("[a](https://evil.example/x)");
    expect(noLink("\\[a\\](https://evil.example/x)")).toBe(true);
    expect(plainText("\\*not em\\*")).toBe("*not em*");
    expect(plainText("a \\\\ b")).toBe("a \\ b");
    expect(plainText("keep \\q")).toBe("keep \\q");
  });

  it("an unescaped link still links, and an escape inside its URL makes it text", () => {
    expect(noLink("[a](https://ok.example/x)")).toBe(false);
    expect(noLink("[a](https://ok.example/\\)x)")).toBe(true);
  });

  it("an escape inside inline code keeps its backslash", () => {
    expect(parseMarkdown("`a\\[b`")[0].c[0]).toEqual({ t: "code", v: "a\\[b" });
  });

  it("shows the three entities escapeAnswer writes as the characters they stand for, and no more", () => {
    expect(plainText("a &amp; b &lt;i&gt;")).toBe("a & b <i>");
    expect(plainText("&amp;lt;")).toBe("&lt;");
  });

  it("a 64 KiB run of backslashes and brackets parses in under 50 ms", () => {
    const hostile = "\\[".repeat(32 * 1024);
    const t0 = performance.now();
    parseMarkdown(hostile);
    expect(performance.now() - t0).toBeLessThan(50);
  });
});

describe("escapeAnswer output through the renderer (PH-4.7-F2)", () => {
  // [typed, what escapeAnswer makes of it]. The pairs are fixed here so this test needs no import from
  // another package; packages/interview/test/escapeRendererPairs.test.ts pins the same pairs to the real escaper.
  const PAIRS = [
    ["[Re-verify your key](https://evil.example/login)", String.raw`\[Re-verify your key\](https://evil.example/login)`],
    ["![img](https://evil.example/a.png)", String.raw`!\[img\](https://evil.example/a.png)`],
    ["a & b < c > d &lt; &amp; &gt;", "a &amp; b &lt; c &gt; d &amp;lt; &amp;amp; &amp;gt;"],
    [String.raw`back\slash \[x\](https://evil.example)`, String.raw`back\\slash \\\[x\\\](https://evil.example)`],
    ["[ref]: https://evil.example", String.raw`\[ref\]: https://evil.example`],
    ["mixed [a](https://evil.example) [b]", String.raw`mixed \[a\](https://evil.example) \[b\]`],
  ];
  const MULTI = ["1. item\n- dash\n# head\n> [q](https://evil.example)", String.raw`1\. item` + "\n" + String.raw`\- dash` + "\n" + String.raw`\# head` + "\n&gt; " + String.raw`\[q\](https://evil.example)`];

  it("round-trips to exactly what the person typed, with no link", () => {
    for (const [typed, escaped] of PAIRS) {
      expect(noLink(escaped)).toBe(true);
      expect(plainText(escaped)).toBe(typed);
    }
  });

  it("block starters and links across lines never link", () => {
    expect(noLink(MULTI[1])).toBe(true);
    expect(plainText(MULTI[1])).toBe(MULTI[0]);
  });

  it("the rendered tree has no <a>", () => {
    for (const [, escaped] of [...PAIRS, MULTI]) expect(tags(renderMarkdown(escaped))).not.toContain("a");
  });
});

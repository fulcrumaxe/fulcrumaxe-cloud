import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { findChromium, launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase, type BasePin } from "../../src/verifyBrowser/pin.js";
import { pageRedactor, redactingDriver } from "../../src/verifyBrowser/sandbox.js";
import { MAX_ELEMENTS, MAX_SNAPSHOT_CHARS, maskSplit, snapshotBody } from "../../src/verifyBrowser/snapshot.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { useSourcePlaywright } from "./sourceLoader.js";
import { SPLIT_SHAPES } from "./planted.js";

/** A long board followed by the detail pane it opens: what the model is shown must hold what a person would see, however long the list is. */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

const board = (cards: number, extra = "") => `<!doctype html><style>body{margin:0;font:14px sans-serif}#list{height:600px;overflow:auto;width:600px}#list button{display:block;width:100%}
aside{position:fixed;top:0;right:0;width:400px;height:300px;overflow:auto;background:#fff}.gap{height:500px}</style>
<div id="list">${Array.from({ length: cards }, (_v, i) => `<button onclick="openCard(${i + 1})">Card ${i + 1}: a title long enough to take some of the character budget</button>`).join("")}</div>
<aside id="pane" hidden></aside>${extra}
<script>
function openCard(n) {
  const pane = document.getElementById("pane");
  pane.innerHTML = '<button id="back">Back</button><h2>Card ' + n + '</h2><p>Limit <b>$17.82</b>, used $6.39.</p><input type="password" value="hunter2-planted"><input type="hidden" value="hidden-planted"><div class="gap"></div><button onclick="this.textContent=\\'Raised\\'">Raise the limit</button>';
  pane.hidden = false;
  document.getElementById("back").focus();
}
</script>`;

const EMAIL = "jane.roe@example.org";
const NPM = `npm_${"a1B2".repeat(9)}`;
/** Parts of one line: each must reach the tester whole, so that the redactor knows an address or a token when it sees one. */
const TOGETHER = `<!doctype html><body>
<p id="spans"><span>jane</span><span>.roe@</span><span>example</span><span>.org</span></p>
<p id="nodes"></p>
<p>jane.roe@<wbr>example.org</p>
<p><span>${NPM.slice(0, 10)}</span><b>${NPM.slice(10)}</b></p>
<p>Sum <span>1</span><span>+</span><span>7</span></p>
<p>Total <span>1,</span><span>250</span> items</p>
<p>spaced <span>one</span> <span>two</span></p>
<script>document.getElementById("nodes").append("jane.roe", "@example.org");</script>`;
const APART = `<!doctype html><body>
<p>above<br>below</p>
<table><tr><td>cell1</td><td>cell2</td></tr></table>
<div style="display:flex;gap:12px"><span>flex1</span><span>flex2</span></div>
<p><span style="display:inline-block;margin-right:8px">block1</span><span style="display:inline-block">block2</span></p>
<p>words<div>x</div>`;
const HIDDEN = `<!doctype html><body style="margin:0">
<p>shown words <span style="visibility:hidden">veiled-planted</span><span style="display:none">gone-planted</span></p>
<p style="opacity:0">clear-planted <span>clear-child-planted</span></p>
<p style="visibility:hidden">veiled-block-planted <span style="visibility:visible">peeking</span></p>
<textarea>textarea-planted</textarea><details><summary>More</summary>folded-planted</details>
<select><option>First choice</option><option>Second choice</option></select>
<div style="height:3000px"></div>
<p>far below the window <span style="display:none">tail-gone-planted</span><span style="visibility:hidden">tail-veiled-planted</span></p>
<textarea>tail-textarea-planted</textarea>`;
const DRAWER = `<!doctype html><body><h1>Front page</h1><aside style="position:fixed;top:0;left:0;width:300px;transform:translateX(-400px)"><button id="d">Drawer button</button><p>Drawer words</p></aside>
<script>document.getElementById("d").focus({ preventScroll: true });</script>`;

type Split = (a: string, b: string) => string;
const two = (a: string, b: string, style = "") => `<span style="${style}">${a}</span><span style="${style}">${b}</span>`;
const mono = (a: string, b: string) => `<div style="position:relative;height:20px;font:16px monospace"><span style="position:absolute;left:0">${a}</span><span style="position:absolute;left:${a.length}ch">${b}</span></div>`;
/** Markup in which two parts touch on screen: [name, the two parts as the table has them, the markup]. */
const JOINED: Array<[string, string, string, Split]> = [
  ["inline spans", "jane@ex", ".org", two],
  ["own styles", "jane@ex", ".org", (a, b) => `<b style="color:red">${a}</b><i>${b}</i>`],
  ["a comment between", "jane@ex", ".org", (a, b) => `${a}<!---->${b}`],
  ["wbr between", "jane@ex", ".org", (a, b) => `${a}<wbr>${b}`],
  ["contents", "jane@ex", ".org", (a, b) => two(a, b, "display:contents")],
  ["hidden element between", "jane@ex", ".org", (a, b) => `${a}<span style="display:none">zz</span>${b}`],
  ["inline-block", "jane@ex", ".org", (a, b) => two(a, b, "display:inline-block")],
  ["inline-flex", "jane@ex", ".org", (a, b) => `${a}<span style="display:inline-flex">${b}</span>`],
  ["flex, no gap", "jane@ex", ".org", (a, b) => `<div style="display:flex">${two(a, b)}</div>`],
  ["inline-grid columns, no gap", "jane@ex", ".org", (a, b) => `<div style="display:inline-grid;grid-auto-flow:column">${two(a, b)}</div>`],
  ["absolute, touching", "abcd", "efgh", mono],
  ["font sizes differ", "$17", ".82", (a, b) => `<span style="font-size:32px">${a}</span><span style="font-size:12px">${b}</span>`],
  ["superscript", "17", "82", (a, b) => `${a}<sup>${b}</sup>`],
  ["kerned", "AV", "AT", (a, b) => `<i>${a}</i><b>${b}</b>`],
  ["wide letter-spacing", "17", "5", (a, b) => `<span style="letter-spacing:6px">${two(a, b)}</span>`],
  ["negative letter-spacing", "17", "5", (a, b) => `<span style="letter-spacing:-1.5px">${two(a, b)}</span>`],
  ["scaled", "17", "5", (a, b) => `<div style="transform:scale(2);transform-origin:0 0">${two(a, b, "display:inline-block")}</div>`],
  ["1px margin", "17", "5", (a, b) => `<span style="margin-right:1px">${a}</span><span>${b}</span>`],
  ["2px margin", "17", "5", (a, b) => `<span style="margin-right:2px">${a}</span><span>${b}</span>`],
  ["wrapped by break-all", "abcdef", "ghijkl", (a, b) => `<div style="width:60px;word-break:break-all">${two(a, b)}</div>`],
  ["wrapped at wbr", "jane.roe@", "example", (a, b) => `<div style="width:70px">${a}<wbr>${b}</div>`],
  ["inline spans in a narrow box", "jane.roe@", "example.org", (a, b) => `<div style="width:80px">${two(a, b)}</div>`],
];
const HEBREW: Array<[string, string]> = [
  ["hebrew, rtl", `<div dir="rtl">${two("\u05d0\u05d1\u05d2", "\u05d3\u05d4\u05d5")}</div>`],
  ["hebrew, ltr page", `<div>${two("\u05d0\u05d1\u05d2", "\u05d3\u05d4\u05d5")}</div>`],
];
const gapped = (first: string, rest = "<span>5</span>") => `<span style="${first}">17</span>${rest}`;
const APART_CASES: Array<[string, string, string]> = [
  ["3px margin", "17 5", gapped("margin-right:3px")],
  ["4px margin", "17 5", gapped("margin-right:4px")],
  ["24px margin", "17 5", gapped("margin-right:24px")],
  ["padding", "17 5", gapped("padding-right:8px")],
  ["moved aside", "17 5", gapped("", '<span style="position:relative;left:30px">5</span>')],
  ["inline-block with margin", "17 5", gapped("display:inline-block;margin-right:8px")],
  ["inline-block with a source space", "17 5", `<span style="display:inline-block">17</span> <span style="display:inline-block">5</span>`],
  ["flex gap", "17 5", `<div style="display:flex;gap:12px">${two("17", "5")}</div>`],
  ["space-between", "17 5", `<div style="display:flex;justify-content:space-between">${two("17", "5")}</div>`],
  ["br", "17\n5", "17<br>5"],
  ["two divs", "17\n5", "<div>17</div><div>5</div>"],
  ["table cells", "17\n5", "<table><tr><td>17</td><td>5</td></tr></table>"],
  ["collapsed table cells", "17\n5", '<table style="border-collapse:collapse"><tr><td style="padding:0">17</td><td style="padding:0">5</td></tr></table>'],
  ["list items in a row", "17\n5", '<ul style="display:flex;padding:0"><li>17</li><li>5</li></ul>'],
  ["generated content", "17 5", '<style>.s::after{content:" / "}</style><span class="s">17</span><span>5</span>'],
  ["an image between", "17 5", '17<img style="width:30px">5'],
  ["invisible text between", "17 5", '17<span style="visibility:hidden">000</span>5'],
  ["transparent text between", "17 5", '17<span style="opacity:0">000</span>5'],
  ["turned", "17\n55", '17<span style="display:inline-block;transform:rotate(90deg)">55</span>'],
  ["inline-blocks that wrap", "alpha\nbeta", `<div style="width:40px">${two("alpha", "beta", "display:inline-block")}</div>`],
  ["text then a block", "words\nx", "words<div>x</div>"],
  // Known limit, pinned: parts drawn in reverse order read in the order of the document, and are not joined for the redactor either.
  ["drawn in reverse", ".org\njane@ex", `<div style="display:flex;flex-direction:row-reverse;justify-content:flex-end">${two(".org", "jane@ex")}</div>`],
];
/** Parts stacked or apart on screen with no source whitespace: the text shows them apart, and the redactor still gets both. */
const STACKED: Array<[string, Split]> = [
  ["inline-blocks that wrap", (a, b) => `<div style="width:80px">${two(a, b, "display:inline-block")}</div>`],
  ["a flex column", (a, b) => `<div style="display:flex;flex-direction:column">${two(a, b)}</div>`],
  ["a gap", (a, b) => `<div style="display:flex;gap:20px">${two(a, b)}</div>`],
  ["a br", (a, b) => `${a}<br>${b}`],
  ["inside one table cell", (a, b) => `<table><tr><td><div style="display:flex;flex-direction:column">${two(a, b)}</div></td></tr></table>`],
];
const EMAIL_PARTS: [string, string] = ["jane.roe@", "example.org"];
const NPM_PARTS: [string, string] = [NPM.slice(0, 10), NPM.slice(10)];
const UNTOUCHED = `<table><tr><th>Name</th><th>Email</th><th>Role</th></tr><tr><td>Jane Roe</td><td>nobody at example</td><td>Admin</td></tr></table>
<table><tr><td>Owner</td><td>@jane</td><td>Repo</td><td>site.dev</td><td>Status</td></tr></table><ul><li>icon@</li><li>logo.png</li></ul>`;
const page = (body: string) => `<!doctype html><meta charset="utf-8"><body style="margin:0;font:16px sans-serif">${body}`;
const parts = (a: string, b: string): Array<[string, string]> => [[a, b], ["jane@ex", ".org"], [NPM.slice(0, 10), NPM.slice(10)]];
const CASE_PAGES: Record<string, string> = Object.fromEntries([
  ...JOINED.flatMap(([, a, b, make], i) => parts(a, b).map(([x, y], j) => [`/joined/${i}/${j}`, page(make(x, y))])),
  ...HEBREW.map(([, body], i) => [`/hebrew/${i}`, page(body)]),
  ...APART_CASES.map(([, , body], i) => [`/apart/${i}`, page(body)]),
  ...STACKED.flatMap(([, make], i) => [EMAIL_PARTS, NPM_PARTS].map(([x, y], j) => [`/stacked/${i}/${j}`, page(make(x, y))])),
  ["/overlap", page('<div style="position:relative;height:20px"><span style="position:absolute;left:0">17</span><span style="position:absolute;left:0">5</span></div>')],
  ["/untouched", page(UNTOUCHED)],
  ["/fading", page('<div style="opacity:0"><p>Ready soon</p></div>')],
  ["/deep", page('<script>let at = document.body; for (let i = 0; i < 1500; i += 1) at = at.appendChild(document.createElement("div")); at.innerHTML = "<span>jane@ex</span><span>.org</span>";</script>')], // built by script: the parser stops nesting at 512
  ["/rtl-address", page(`<div dir="rtl">${two(...["jane.roe@", "example.org"] as const)}</div>`)],
]);

const PAGES: Record<string, string> = {
  ...CASE_PAGES,
  "/together": TOGETHER,
  "/apart": APART,
  "/hidden": HIDDEN,
  "/drawer": DRAWER,
  "/10": board(10),
  "/180": board(180),
  "/400": board(400),
  "/dialog": `<!doctype html>${"<button>Behind</button>".repeat(300)}<div style="position:fixed;inset:0;background:#fff"><button>In front</button><p>Front words</p></div>`,
};

let app: Server;
let base: BasePin;
let work = "";
beforeAll(async () => {
  work = mkdtempSync(path.join(tmpRoot(), "pw-order-"));
  app = createServer((q, res) => void res.writeHead(200, { "content-type": "text/html" }).end(PAGES[q.url ?? ""] ?? ""));
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = parseBase(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)!;
});
afterAll(() => {
  app?.close();
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

const withPage = async (at: string, run: (d: PageDriver, snap: () => Promise<ReturnType<typeof snapshotBody> & { refs: Map<string, string> }>) => Promise<void>) => {
  const driver = await launchDriver({ base, executablePath: EXE!, jobDir: work, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
  try {
    await driver.go(`${base.origin}${at}`);
    await run(driver, async () => {
      const page = await driver.scan();
      expect(new Set(page.elements.map((e) => e.ref)).size).toBe(page.elements.length);
      expect(page.elements.length).toBeLessThanOrEqual(MAX_ELEMENTS);
      const body = snapshotBody(page.elements, page.text, page.omitted);
      expect(body.text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
      return { ...body, refs: new Map(page.elements.map((e) => [e.name, e.ref])) };
    });
  } finally {
    await driver.close();
  }
};
const pageText = (text: string) => text.split("\n--- page text ---\n")[1]!;
const card = (n: number) => `Card ${n}: a title long enough to take some of the character budget`;

describe.skipIf(EXE === undefined || NO_SANDBOX)("a real browser", () => {
  it.each([10, 180, 400])("shows the opened pane's controls and text with %i cards, and a ref clicks exactly the element listed", async (cards) => {
    await withPage(`/${cards}`, async (driver, snap) => {
      await driver.click((await snap()).refs.get(card(3))!, 1);
      const open = await snap();
      expect(open.text).toContain('button "Back"');
      expect(open.text).toContain('h2 "Card 3"');
      expect(open.text).toContain('button "Raise the limit"'); // below the pane's own fold: in the focused pane, not in the window
      expect(pageText(open.text).startsWith("Back")).toBe(true);
      expect(pageText(open.text)).toContain("Limit $17.82, used $6.39.");
      expect(open.text).not.toContain("planted");
      await driver.click(open.refs.get("Raise the limit")!, 1);
      expect((await snap()).refs.has("Raised")).toBe(true);
    });
  }, 90_000);

  it("lists a long list in order with what is seen first, and counts what did not fit", async () => {
    await withPage("/400", async (_driver, snap) => {
      const first = await snap();
      const listed = first.text.split("\n").filter((l) => /^e\d+ button/.test(l));
      expect(listed[0]).toContain(card(1));
      expect(listed[1]).toContain(card(2));
      expect(listed.length).toBeGreaterThan(100);
      expect(listed.length + first.omitted).toBe(400);
      expect(pageText(first.text).startsWith(card(1))).toBe(true);
    });
  }, 90_000);

  it("puts what lies on top before what it covers", async () => {
    await withPage("/dialog", async (_driver, snap) => {
      const seen = await snap();
      expect(seen.text.split("\n")[0]).toBe('e1 button "In front"');
      // The mark stands where the covered buttons were left out.
      expect(pageText(seen.text).startsWith("[covered]\nIn front\nFront words")).toBe(true);
    });
  }, 90_000);

  it("keeps the parts of one line together, so the sandbox's redactor removes an address or a token split over them", async () => {
    await withPage("/together", async (driver) => {
      const raw = pageText(snapshotBody([], (await driver.scan()).text).text);
      expect(raw.split(EMAIL).length - 1).toBe(3);
      expect(raw).toContain(NPM);
      expect(raw).toContain("Sum 1+7\nTotal 1,250 items\nspaced one two");
      const clean = (await redactingDriver(driver, pageRedactor(redactShapes), SPLIT_SHAPES).scan()).text;
      expect(clean.split("[redacted]").length - 1).toBe(4);
      expect(clean).not.toMatch(/jane|example|npm_|a1B2/);
    });
  }, 90_000);

  it("keeps separate lines, cells and boxes apart", async () => {
    await withPage("/apart", async (driver) => {
      expect((await driver.scan()).text.split("\n")).toEqual(["above", "below", "cell1", "cell2", "flex1 flex2", "block1 block2", "words", "x"]);
    });
  }, 90_000);

  it("leaves hidden text out, both in what is visible and in the rest of the page", async () => {
    await withPage("/hidden", async (driver) => {
      const { text } = await driver.scan();
      expect(text).not.toContain("planted");
      const lines = text.split("\n");
      expect(lines.slice(0, 5)).toEqual(["shown words", "peeking", "More", "First choice", "Second choice"]);
      expect(lines.at(-1)).toBe("far below the window");
    });
  }, 90_000);

  it("does not put a closed drawer first, though it holds the focus", async () => {
    await withPage("/drawer", async (driver) => {
      const page = await driver.scan();
      expect(page.text.startsWith("Front page")).toBe(true);
      expect(page.elements[0]!.name).toBe("Front page");
    });
  }, 90_000);

  it("refuses a ref from an older snapshot instead of clicking whatever has that number now", async () => {
    await withPage("/10", async (driver, snap) => {
      const old = (await snap()).refs.get(card(3))!;
      const fresh = (await snap()).refs.get(card(3))!;
      expect(fresh).not.toBe(old);
      await expect(driver.click(old, 1)).rejects.toThrow("stale_ref");
      await driver.click(fresh, 1);
      expect((await snap()).refs.has("Back")).toBe(true);
    });
  }, 90_000);
});

describe.skipIf(EXE === undefined || NO_SANDBOX)("page text joined by what is on screen", () => {
  let driver: PageDriver;
  beforeAll(async () => {
    driver = await launchDriver({ base, executablePath: EXE!, jobDir: work, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
  });
  afterAll(() => driver?.close());
  const read = async (at: string) => {
    await driver.go(`${base.origin}${at}`);
    return { raw: pageText(snapshotBody([], (await driver.scan()).text).text), clean: (await redactingDriver(driver, pageRedactor(redactShapes), SPLIT_SHAPES).scan()).text };
  };

  it.each(JOINED.map(([name, a, b], i) => [name, i, a, b] as const))("joins %s", async (_name, i, a, b) => {
    for (const [j, [x, y]] of parts(a, b).entries()) {
      const { raw, clean } = await read(`/joined/${i}/${j}`);
      expect(raw).toBe(`${x}${y}`);
      if (j > 0) expect(clean).toBe("[redacted]");
    }
  }, 90_000);

  it.each(HEBREW.map(([name], i) => [name, i] as const))("joins %s", async (_name, i) => {
    expect((await read(`/hebrew/${i}`)).raw).toBe("\u05d0\u05d1\u05d2\u05d3\u05d4\u05d5");
  }, 90_000);

  it.each(APART_CASES.map(([name, expected], i) => [name, i, expected] as const))("keeps %s apart", async (_name, i, expected) => {
    expect((await read(`/apart/${i}`)).raw).toBe(expected);
  }, 90_000);

  it("keeps one layer apart from the one over it", async () => {
    expect((await read("/overlap")).raw).toContain("17\n5");
  }, 90_000);

  it.each(STACKED.map(([name], i) => [name, i] as const))("masks each part of a value split by %s", async (_name, i) => {
    for (const j of [0, 1]) {
      const { raw, clean } = await read(`/stacked/${i}/${j}`);
      expect(raw.split(/\s/)).toHaveLength(2);
      expect(clean.split(/\s/)).toEqual(["[redacted]", "[redacted]"]);
    }
  }, 90_000);

  it("masks nothing across table cells and list items", async () => {
    const { clean } = await read("/untouched");
    expect(clean).not.toContain("[redacted]");
    expect(clean).toContain("Owner\n@jane\nRepo\nsite.dev\nStatus\nicon@\nlogo.png");
  }, 90_000);

  it("says that there is text none of which is shown", async () => {
    await driver.go(`${base.origin}/fading`);
    expect(await driver.scan()).toMatchObject({ text: "", unshown: true });
    expect((await redactingDriver(driver, pageRedactor(redactShapes), SPLIT_SHAPES).scan()).unshown).toBe(true);
    await driver.go(`${base.origin}/untouched`);
    expect((await driver.scan()).unshown).toBe(false);
  }, 90_000);

  it("masks an address in a right-to-left block, however the rule splits it", async () => {
    expect((await read("/rtl-address")).clean).not.toMatch(/jane|example/);
  }, 90_000);

  it("reads a page nested very deep", async () => {
    expect((await read("/deep")).raw).toBe("jane@ex.org");
  }, 30_000);
});

describe("the count of what was left out", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -3, 1.5, 2 ** 60])("ignores %s from the page", (count) => {
    expect(snapshotBody([], "", count).omitted).toBe(0);
  });
});

describe("masking a value split over parts", () => {
  const SHAPES = [/[a-z.]+@[a-z]+\.[a-z]+/g];
  it("masks the covered characters of every part, and leaves a part that matches alone", () => {
    expect(maskSplit("jane@\nsite.dev!", [[[0, 5], [6, 14]]], SHAPES)).toBe("[redacted]\n[redacted]!");
    expect(maskSplit("a@site.dev\nActive", [[[0, 10], [11, 17]]], SHAPES)).toBe("a@site.dev\nActive");
    expect(maskSplit("ja\u00adne@\nsite.dev", [[[0, 6], [7, 15]]], SHAPES)).toBe("[redacted]\n[redacted]");
  });
  it("holds offsets from the page to the text and to reading order", () => {
    for (const glued of [undefined, "x", [null], [[null, [1.5, 3]]], [[[-4, 2], [90, 99]]], [[[6, 14], [0, 5]]]]) expect(maskSplit("jane@\nsite.dev", glued, SHAPES)).toBe("jane@\nsite.dev");
  });
});

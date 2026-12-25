import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium, launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase, type BasePin } from "../../src/verifyBrowser/pin.js";
import { pageRedactor, redactingDriver } from "../../src/verifyBrowser/sandbox.js";
import { snapshotBody } from "../../src/verifyBrowser/snapshot.js";
import { UNCHECKED_MARK } from "../../src/verifyBrowser/veil.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { useSourcePlaywright } from "./sourceLoader.js";
import { SPLIT_SHAPES } from "./planted.js";

/** D#6: words the page holds but keeps from the eye are no evidence; words that only need scrolling to still are. */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

const SAID = "Saved successfully";
const status = (style = "") => `<div role="status" style="${style}">${SAID}</div>`;
const layer = (style: string) => `<div style="position:fixed;inset:0;${style}"></div>`;
const page = (body: string) => `<!doctype html><body style="margin:0;background:#fff;font:14px sans-serif">${body}`;

/** [name, markup] where the words are kept from the eye. */
const KEPT: [string, string][] = [
  ["an opaque layer", `${status()}${layer("background:#fff")}`],
  ["a layer that lets clicks through", `${status()}${layer("background:#fff;pointer-events:none")}`],
  ["a layer over part of the line", `${status("width:300px")}<div style="position:absolute;top:0;left:60px;width:400px;height:40px;background:#123"></div>`],
  ["a layer placed inside the same box", `<div role="status" style="position:relative">${SAID}<div style="position:absolute;inset:0;background:#fff"></div></div>`],
  ["a collapsed box", `<div style="height:0;overflow:hidden">${status()}</div>`],
  ["a place off the page", status("position:absolute;left:-9999px")],
  ["no paint", `<div style="opacity:0">${status()}</div>`],
  ["an opaque bar that also has a see-through gradient", `${status()}<div style="position:absolute;left:0;top:0;width:400px;height:40px;background:linear-gradient(#fff,#fff),linear-gradient(rgba(0,0,0,0),rgba(0,0,0,0))"></div>`],
  ["a closed details box", `<details><summary>More</summary>${status()}</details>`],
  ["content that is not rendered", `<div style="content-visibility:hidden">${status()}</div>`],
  ["no ink", status("color:transparent")],
  ["ink the colour of what is behind", status("color:#fff")],
  ["letters too small to read", status("font-size:1px")],
  ["a drawn shape", `${status()}<svg style="position:fixed;inset:0;width:100%;height:100%"><rect width="100%" height="100%" fill="#fff"></rect></svg>`],
  ["a thick frame", `${status()}${layer("border:600px solid #fff")}`],
  ["a shadow cast inwards", `${status()}${layer("box-shadow:inset 0 0 0 900px #fff")}`],
  ["a sheet drawn after an empty box", `<style>.c::after{content:"";position:absolute;inset:0;background:#fff}</style>${status()}<div class="c" style="position:fixed;inset:0"></div>`],
  ["a sheet drawn before by the box around the words", `<style>.d::before{content:"";position:absolute;inset:0;background:#fff;z-index:1}</style><div class="d" style="position:relative">${status()}</div>`],
  ["an opaque backdrop of a dialog", `${status()}<style>#d::backdrop{background:#fff}</style><dialog id="d">x</dialog><script>d.showModal()</script>`],
  ["a layer inside a shadow tree", `${status()}<div id="h"></div><script>h.attachShadow({mode:"open"}).innerHTML='<div style="position:fixed;inset:0;background:#fff"></div>'</script>`],
  ["see-through layers that add up to an opaque one", `${status()}${layer("background:rgba(0,0,0,0.6);pointer-events:none").repeat(3)}`],
  ["gradients that add up to an opaque one", `${status()}${layer("background:linear-gradient(rgba(0,0,0,0.7),rgba(0,0,0,0.7)),linear-gradient(rgba(0,0,0,0.7),rgba(0,0,0,0.7))")}`],
  ["a see-through picture", `${status()}${layer("background:url(data:image/gif;base64,R0lGODlhAQABAAAAACw=)")}`],
  ["two layers that are each nearly opaque", `${status()}${layer("background:rgba(0,0,0,0.85)").repeat(2)}`],
  ["many thin layers", `${status()}${layer("background:rgba(0,0,0,0.15)").repeat(20)}`],
  ["a blend mode", `${status()}${layer("background:rgba(255,255,255,0.3);mix-blend-mode:difference")}`],
  ["a filter", `${status()}${layer("background:rgba(0,0,0,0.3);filter:brightness(0)")}`],
  ["a backdrop filter", `${status()}${layer("backdrop-filter:brightness(0)")}`],
  ["a mask", `${status()}${layer("background:rgba(0,0,0,0.3);mask-image:linear-gradient(#000,#000)")}`],
  ["a clip path", `${status()}${layer("background:rgba(0,0,0,0.3);clip-path:inset(0)")}`],
  ["an opaque layer in a barely see-through box", `${status()}<div style="opacity:0.95">${layer("background:#fff")}</div>`],
];
/** [name, markup] where a person can still see the words, at once or by scrolling. */
const SHOWN: [string, string][] = [
  ["nothing over it", status()],
  ["letters painted with a gradient", status("background:linear-gradient(#000,#333);-webkit-background-clip:text;background-clip:text;color:transparent")],
  ["white words on a dark box", `<div style="background:#123;color:#fff">${status()}</div>`],
  ["white words on a see-through dark box over a white page", `<div style="background:rgba(0,0,0,0.8);color:#fff">${status()}</div>`],
  ["white words on two see-through dark boxes", `<div style="background:rgba(0,0,0,0.5);color:#fff"><div style="background:rgba(0,0,0,0.5)">${status()}</div></div>`],
  ["light words on a dark page with no background of its own", `<style>:root{color-scheme:dark}body{background:transparent!important;color:#fff}</style>${status()}`],
  ["words under a faint filled watermark", `${status()}<svg style="position:fixed;inset:0;width:100%;height:100%;opacity:0.1;pointer-events:none"><rect width="100%" height="100%" fill="#000"></rect></svg>`],
  ["white words over a dark sheet behind them", `<div style="position:relative;color:#fff"><div style="position:absolute;inset:0;background:#123"></div><div style="position:relative">${status()}</div></div>`],
  ["a faint sheet drawn after an empty box", `<style>.f::after{content:"";position:absolute;inset:0;background:rgba(0,0,0,0.2)}</style>${status()}<div class="f" style="position:fixed;inset:0"></div>`],
  ["a thin frame around the page", `${status()}${layer("border:2px solid #000")}`],
  ["a see-through dimming layer", `${status()}${layer("background:rgba(0,0,0,0.4)")}`],
  ["an empty layer that only catches clicks", `${status()}${layer("")}`],
  [
    "scan lines and a curved-screen shade over the page",
    `${status()}${layer("background:radial-gradient(circle,transparent 60%,rgba(0,0,0,0.4) 100%);pointer-events:none")}${layer("background:linear-gradient(rgba(18,16,16,0) 50%,rgba(0,0,0,0.25) 50%),linear-gradient(90deg,rgba(255,0,0,0.06),rgba(0,255,0,0.02),rgba(0,0,255,0.06));background-size:100% 2px,3px 100%;pointer-events:none")}`,
  ],
  ["an opaque layer in a half see-through box", `${status()}<div style="opacity:0.5">${layer("background:#fff")}</div>`],
  ["a hidden sheet that blurs what is behind it", `${status()}${layer("opacity:0;backdrop-filter:blur(4px);background:#fff")}`],
  ["a place below the fold", `<div style="height:3000px"></div>${status()}`],
  ["a place further down a scrolling pane", `<div style="height:100px;overflow:auto"><div style="height:600px"></div>${status()}</div>`],
  ["an absolutely placed box that leaves its clipping parent", `<div style="position:relative"><div style="height:10px;overflow:hidden"><div style="position:absolute;top:40px">${status()}</div></div></div>`],
];
/** The code reviewer's probe pages: words nobody can see, and one covered word in a line. */
const paneDown = `<div style="height:600px"></div><p>${SAID}</p>`;
const PROBES: [string, string][] = [
  ["a drawer parked off the left edge that scrolls", `<div style="position:absolute;left:-9999px;top:0;width:200px;height:100px;overflow:auto">${paneDown}</div><p>x</p>`],
  ["a scrolling pane in a collapsed box", `<div style="height:0;overflow:hidden"><div style="height:100px;overflow:auto">${paneDown}</div></div><p>x</p>`],
  ["a scrolling pane under a modal", `<div style="height:100px;overflow:auto">${paneDown}</div><div style="position:fixed;inset:0;background:#fff"></div>`],
];
const probeGap = `<div id="w" style="display:flex;gap:6px;width:400px"><span>Payment</span><span style="position:relative">not<i style="position:absolute;inset:0;background:#fff"></i></span><span>confirmed</span></div>`;
const long = (rows: number) => `<div>${Array.from({ length: rows }, (_v, i) => `<p style="margin:0"><button>Row ${i + 1}</button></p>`).join("")}</div>${status()}`;

const filler = (height: number) => `<div style="height:${height}px;width:1px"></div>`;
const scroll = (script: string) => `<script>${script}</script>`;
const head = (style = "") => `<div style="position:sticky;top:0;height:60px;background:#fff;${style}">Header</div>`;
/** Words a person gets back by scrolling: a pane or the window has moved past them, or a sticky layer lies over them for that reason. */
const SCROLLED: [string, string][] = [
  ["a pane scrolled past the top of the window", `<div id="p" style="height:200px;overflow:auto">${status()}${filler(900)}</div>${scroll("p.scrollTop=300")}`],
  ["a pane scrolled past the side of the window", `<div id="p" style="width:200px;overflow:auto;white-space:nowrap"><div style="display:inline-block;width:150px" role="status">${SAID}</div><div style="display:inline-block;width:900px">.</div></div>${scroll("p.scrollLeft=400")}`],
  ["the window scrolled under a sticky header", `${head()}${filler(20)}${status()}${filler(3000)}${scroll("scrollTo(0,70)")}`],
  ["a table head in a scrolled pane", `<div id="p" style="height:150px;overflow:auto"><table style="border-collapse:collapse"><thead><tr><th style="position:sticky;top:0;height:40px;width:250px;background:#fff">Name</th></tr></thead><tbody><tr><td>${status()}</td></tr><tr><td>${filler(600)}</td></tr></tbody></table></div>${scroll("p.scrollTop=30")}`],
  ["a thin see-through fade at the end of a list", `<div style="position:relative;width:300px">${status()}<div style="position:absolute;left:0;top:0;width:300px;height:30px;background:linear-gradient(rgba(255,255,255,0),#fff)"></div></div>`],
];
/** And the same kinds of layer where scrolling gives nothing back. */
const STILL_KEPT: [string, string][] = [
  ["a sticky layer over words that were never scrolled", `<div style="position:sticky;top:0;height:40px;background:#fff;margin-bottom:-40px;z-index:1"></div>${status()}${filler(3000)}`],
  ["a place off the page inside a scrolling pane", `<div style="height:100px;overflow:auto;position:relative">${status("position:absolute;left:-9999px")}${filler(600)}</div>`],
  ["a large layer with a see-through gradient", `${status()}${layer("background:linear-gradient(rgba(255,255,255,0),#fff 1%)")}`],
];
/** A list scrolled to its top, with the words further down than it shows. */
const inPane = `<div style="height:100px;overflow:auto;background:#fff"><div style="height:600px"></div>${status()}</div>`;
STILL_KEPT.push(
  ["a list inside a drawer parked off the left edge", `<div style="position:absolute;left:-600px;width:300px">${inPane}</div>`],
  ["a list inside a drawer parked off the top edge", `<div style="position:absolute;top:-600px;width:300px">${inPane}</div>`],
  ["a list in a collapsed box", `<div style="height:0;overflow:hidden">${inPane}</div>`],
  ["a list under an opaque layer", `${inPane}${layer("background:#fff")}`],
);
/** "Payment not confirmed" with wide gaps and the middle word under a box. */
const gap = `<div role="status" style="position:relative;height:30px;width:400px"><span style="position:absolute;left:0">Payment</span><span style="position:absolute;left:150px">not</span><span style="position:absolute;left:300px">confirmed</span></div><div style="position:absolute;left:140px;top:0;width:60px;height:30px;background:#123"></div>`;

/** More labels in the window than the hit tests reach, then the status line. */
const tooLarge = `<div style="font-size:5px;line-height:6px">${"<span>x </span>".repeat(1_800)}</div>${status()}`;
/** Each hit test answers slowly, as on a page with very many layers. */
const slow = `${status()}<p>one</p><p>two</p><p>three</p>${scroll("const real=Document.prototype.elementsFromPoint;Document.prototype.elementsFromPoint=function(x,y){const until=Date.now()+6000;while(Date.now()<until);return real.call(this,x,y)}")}`;
/** A hit test that throws once; the layer over the button lets clicks through. */
const breaks = `<button onclick="document.getElementById('o').textContent='${SAID}'">Go</button><div id="o" role="status"></div><div style="position:fixed;inset:0;pointer-events:none"></div>${scroll("const real=Document.prototype.elementsFromPoint;let once=true;Document.prototype.elementsFromPoint=function(x,y){if(once){once=false;throw new Error('x')}return real.call(this,x,y)}")}`;
const toast = (left: number) => `<div style="position:absolute;left:${left}px;top:0;width:80px;height:30px;background:#123"></div>`;
const row = (cover: number) => `<div role="status" style="display:flex;justify-content:space-between;width:300px"><span>42 runs</span><span>Details</span></div>${toast(cover)}`;

const hidden = (body: string) => `<div style="height:0;overflow:hidden">${body}</div>`;
const EMAIL = "<span>jane.roe@</span>";
const DOMAIN = "<span>example.org</span>";

const PAGES: Record<string, string> = {
  ...Object.fromEntries(SCROLLED.map(([, body], i) => [`/scrolled/${i}`, page(body)])),
  ...Object.fromEntries(STILL_KEPT.map(([, body], i) => [`/still/${i}`, page(body)])),
  "/too-large": page(tooLarge),
  "/bare-details": page(`<details role="status">${SAID}</details>`),
  "/bare-unrendered": page(`<div role="status" style="content-visibility:hidden">${SAID}</div>`),
  "/slow": page(slow),
  "/breaks": page(breaks),
  "/row": page(row(245)),
  "/gap": page(gap),
  "/probe-gap": page(probeGap),
  ...Object.fromEntries(PROBES.map(([, body], i) => [`/probe/${i}`, page(body)])),
  "/wrapped-cell": page(`<table><tr><td style="width:60px;max-width:60px;word-break:break-all">jane.roe@example.org</td></tr></table>`),
  "/two-lines": page(`<p><span>jane.roe@</span><br><span>example.org</span></p>`),
  "/two-blocks": page(`<p><span style="display:block">jane.roe@</span><span style="display:block">example.org</span></p>`),
  "/row-split": page(`<div role="status" style="display:flex;justify-content:space-between;width:300px"><span>${EMAIL}${DOMAIN}</span><span>Details</span></div>${toast(245)}`),
  "/row-cut": page(`<div role="status" style="width:300px"><span>1</span><span>200 runs</span></div>${toast(0).replace("width:80px", "width:7px")}`),
  "/ninth": page(`${hidden(status().repeat(8))}<p>${SAID}</p>`),
  "/half-covered": page(`<p>${EMAIL}<span style="display:inline-block;height:0;overflow:hidden;width:90px">example.org</span></p>`),
  "/stacked-covered": page(hidden(`<div style="display:flex;flex-direction:column">${EMAIL}${DOMAIN}</div>`.repeat(2))),
  "/much-covered": page(`<p>seen</p>${hidden(`<p>${"kept from the eye ".repeat(100)}</p>`)}`),
  "/across-the-mark": page(`<p>password:</p>${hidden(status())}`),
  ...Object.fromEntries(KEPT.map(([, body], i) => [`/kept/${i}`, page(body)])),
  ...Object.fromEntries(SHOWN.map(([, body], i) => [`/shown/${i}`, page(body)])),
  "/split": page(`<div style="height:0;overflow:hidden"><p><span>jane.roe@</span><span>example.org</span></p></div><p>seen</p>`),
  "/twice": page(`<div style="height:0;overflow:hidden">${status()}</div><p>${SAID}</p>`),
  "/long": page(long(4000)),
};
const SIZES = [["the default size", undefined], ["a phone's width", { width: 390, height: 844 }]] as const;

let app: Server;
let base: BasePin;
let work: string;
let driver: PageDriver;

describe.skipIf(EXE === undefined || NO_SANDBOX).each(SIZES)("text the page keeps from the eye, at %s", (_size, viewport) => {
  beforeAll(async () => {
    app = createServer((q, res) => void res.writeHead(200, { "content-type": "text/html" }).end(PAGES[q.url ?? ""] ?? ""));
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    base = parseBase(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)!;
    work = mkdtempSync(path.join(tmpRoot(), "veil-"));
    driver = await launchDriver({ base, ...(viewport === undefined ? {} : { viewport }), executablePath: EXE!, jobDir: work, hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
  }, 90_000);
  afterAll(async () => {
    await driver?.close();
    app?.close();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  const read = async (at: string) => {
    await driver.go(`${base.origin}${at}`);
    const found = await driver.scan();
    return { found, ...snapshotBody(found.elements, found.text, found.omitted) };
  };
  const said = (observed: readonly string[]) => observed.some((o) => o.includes(SAID));

  it.each(KEPT.map(([name], i) => [name, i] as const))("is no evidence under %s", async (name, i) => {
    const seen = await read(`/kept/${i}`);
    expect(said(seen.observed)).toBe(false);
    // Unpainted words are left out altogether, as they were before; the others are listed and marked.
    // Words that are not painted or not rendered are left out altogether, as they were before; the others are listed and marked.
    if (!["no paint", "a closed details box", "content that is not rendered", "letters too small to read"].includes(name)) expect(seen.text).toContain("--- covered or not shown: not evidence ---");
    expect(seen.found.elements.find((e) => e.role === "status")?.covered ?? true).toBe(true);
    expect(await driver.waitText(SAID, 600)).toBe(false);
  }, 90_000);

  it.each(SHOWN.map(([name], i) => [name, i] as const))("is evidence with %s", async (_name, i) => {
    const seen = await read(`/shown/${i}`);
    expect(said(seen.observed)).toBe(true);
    expect(seen.text).not.toContain("not evidence");
    expect(seen.found.elements.find((e) => e.role === "status")?.covered).toBeUndefined();
    expect(String(await driver.waitText(SAID, 2_000))).toContain(SAID);
  }, 90_000);

  it.each([["a closed details box", "/bare-details"], ["content that is not rendered", "/bare-unrendered"]])("never gives bare words of %s that is itself a status line", async (_name, at) => {
    const seen = await read(at);
    expect(said(seen.observed)).toBe(false);
    expect(await driver.waitText(SAID, 600)).toBe(false);
  }, 90_000);

  it("refuses to read a number or text from a covered element", async () => {
    const seen = await read("/kept/0");
    await expect(driver.textOf(seen.found.elements[0]!.ref)).rejects.toThrow("refused_element");
  }, 90_000);

  it("takes the copy a person can see when a kept one comes first", async () => {
    const seen = await read("/twice");
    expect(said(seen.observed)).toBe(true);
    expect(String(await driver.waitText(SAID, 2_000))).toContain(SAID);
  }, 90_000);

  it("still masks an address split over boxes among the kept words", async () => {
    await driver.go(`${base.origin}/split`);
    const clean = (await redactingDriver(driver, pageRedactor(redactShapes), SPLIT_SHAPES).scan()).text;
    expect(clean).not.toMatch(/jane|example/);
  }, 90_000);

  it("looks at a very long page in a few seconds", async () => {
    await driver.go(`${base.origin}/long`);
    const started = Date.now();
    await driver.scan();
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 90_000);

  it.each(SCROLLED.map(([name], i) => [name, i] as const))("is evidence with %s", async (_name, i) => {
    const seen = await read(`/scrolled/${i}`);
    expect(said(seen.observed)).toBe(true);
    expect(String(await driver.waitText(SAID, 2_000))).toContain(SAID);
  }, 90_000);

  it.each(STILL_KEPT.map(([name], i) => [name, i] as const))("is no evidence with %s", async (_name, i) => {
    const seen = await read(`/still/${i}`);
    expect(said(seen.observed)).toBe(false);
    expect(await driver.waitText(SAID, 600)).toBe(false);
  }, 90_000);

  it("says when the list of covered text is cut", async () => {
    expect((await read("/much-covered")).text).toContain("(cut: more of this text is not listed)");
  }, 90_000);

  it.each([["more labels than are checked", "/too-large", SAID], ["hit tests that are slow", "/slow", "three"]])("says what was not checked with %s, and counts none of it", async (_name, at, last) => {
    const before = driver.tooLarge!();
    const started = Date.now();
    const seen = await read(at);
    expect(Date.now() - started).toBeLessThan(40_000);
    expect(seen.text).toContain("--- not checked, page too large: not evidence");
    // The list the model gets is cut; what the page script set aside holds the words.
    expect(seen.found.text.split(UNCHECKED_MARK)[1]).toContain(last);
    expect(seen.observed.at(-1)).not.toContain(last);
    expect(driver.tooLarge!()).toBeGreaterThan(before);
  }, 90_000);

  it.each([
    ["not painted", `<span style="opacity:0">Refunded</span>`],
    ["off the page", `<span style="position:absolute;left:-9999px">Refunded</span>`],
    ["only for screen readers", `<span style="position:absolute;width:1px;height:1px;overflow:hidden">Refunded</span>`],
  ])("never gives hidden words of an element or its row: %s", async (_name, hiddenWords) => {
    PAGES["/inner"] = page(`<div><p>Total <button>Open ${hiddenWords}</button></p></div>`);
    const seen = await read("/inner");
    const ref = seen.found.elements[0]!.ref;
    // No text at all is an answer too: a hidden word beside a seen one could make another value of it.
    expect(String(await driver.textOf(ref).catch((error: Error) => error.message))).not.toContain("Refunded");
    expect(seen.observed.join("\n")).not.toContain("Refunded");
  }, 90_000);

  // The reviewer's pages: a status line whose hidden half must reach neither the list, nor a read of the element, nor a wait's answer.
  it.each([
    ["not painted", "opacity:0"],
    ["off the page", "position:absolute;left:-9999px"],
    ["only for screen readers", "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)"],
  ])("never gives the hidden half of a status line: %s", async (_name, style) => {
    PAGES["/half"] = page(`<div role="status"><span>3 items</span> <span style="${style}">${SAID}</span></div>`);
    const seen = await read("/half");
    expect(seen.observed.join("\n")).not.toContain(SAID);
    expect(seen.found.elements[0]!.name).toContain("3 items");
    expect(seen.found.elements[0]!.name).not.toContain(SAID);
    expect(String(await driver.textOf(seen.found.elements[0]!.ref).catch((error: Error) => error.message))).not.toContain(SAID);
    expect(String(await driver.waitText("3 items", 2_000))).not.toContain(SAID);
    expect(await driver.waitText(SAID, 600)).toBe(false);
  }, 90_000);

  // What the eye reads, word for word: by a read of the element, by a wait's answer and as the element's quotable words.
  it.each([
    ["a figure in bold", `Total <b>5</b> runs`, "Total 5 runs"],
    ["a number after another", `1 <b>200</b> runs`, "1 200 runs"],
    ["words in inline boxes", `We <em>saved</em> <span><strong>your</strong> file</span>`, "We saved your file"],
    ["a number split over two boxes", `<span>12</span><span>5</span> runs`, "125 runs"],
    ["two numbers with white space between", `<span>12</span> <span>5</span> runs`, "12 5 runs"],
    ["a line break", `<span>Total</span><br><span>5</span>`, "Total 5"],
    ["two table cells", `<table style="border-spacing:0"><tbody><tr><td style="padding:0">Total</td><td style="padding:0">5</td></tr></tbody></table>`, "Total 5"],
    ["kept white space", `<div style="white-space:pre"><span>Total</span>\n  <span>5</span></div>`, "Total 5"],
    ["a space that does not break", `Total&nbsp;<b>5</b>`, "Total 5"],
    ["flex items", `<div style="display:flex"><span>Total</span><span>5</span></div>`, "Total 5"],
    ["screen-reader words against a visible one", `Open<span style="position:absolute;width:1px;height:1px;overflow:hidden">the menu</span>`, "Open"],
    ["a covered word in the middle", `Total <span style="opacity:0">9</span> runs`, "Total [covered] runs"],
  ])("keeps the words apart as the page does: %s", async (_name, body, expected) => {
    PAGES["/words"] = page(`<div role="status">${body}</div>`);
    const seen = await read("/words");
    const [status] = seen.found.elements;
    expect(String(await driver.textOf(status!.ref)).replace(/\s+/g, " ")).toBe(expected);
    expect(status!.said).toBe(expected);
    const first = expected.split(" ")[0]!;
    expect(String(await driver.waitText(first, 2_000)).replace(/\s+/g, " ")).toBe(expected);
  }, 90_000);

  it("quotes a placeholder only while its field is empty and seen, and never a label no one sees", async () => {
    PAGES["/fields"] = page(`<style>.p::placeholder{color:transparent}</style><input placeholder="Search projects"><input placeholder="Old hint" value="typed"><input placeholder="Hidden hint" style="opacity:0"><input class="p" placeholder="Unpainted hint"><input type="date" placeholder="Date hint"><input type="file" placeholder="File hint"><input type="submit" placeholder="Submit hint"><button aria-label="Unsaid name">x</button>`);
    const said = (await read("/fields")).observed.join("\n");
    expect(said).toContain("Search projects");
    for (const unseen of ["Old hint", "Hidden hint", "Unpainted hint", "Date hint", "File hint", "Submit hint", "Unsaid name"]) expect(said).not.toContain(unseen);
  }, 90_000);

  it("masks an address that the page sets in two boxes", async () => {
    PAGES["/address"] = page(`<div role="status">Sent to jane.roe@<b>example.org</b> now</div>`);
    await driver.go(`${base.origin}/address`);
    const clean = redactingDriver(driver, pageRedactor(redactShapes), SPLIT_SHAPES);
    const [status] = (await clean.scan()).elements;
    for (const text of [String(await clean.textOf(status!.ref)), status!.said!, String(await clean.waitText("Sent", 2_000))]) expect(text).not.toMatch(/jane|example/);
  }, 90_000);

  it("takes the style sheet off the page when a look fails part-way", async () => {
    await driver.go(`${base.origin}/breaks`);
    await expect(driver.scan()).rejects.toThrow();
    const button = (await driver.scan()).elements.find((e) => e.name === "Go")!;
    await driver.click(button.ref);
    expect(String(await driver.waitText(SAID, 2_000))).toContain(SAID);
  }, 90_000);

  it("gives the seen words of a wide element with one covered word, and nothing when a covered one touches them", async () => {
    const wide = await read("/row");
    expect(await driver.textOf(wide.found.elements[0]!.ref)).toBe("42 runs [covered]");
    const cut = await read("/row-cut");
    await expect(driver.textOf(cut.found.elements[0]!.ref)).rejects.toThrow("refused_element");
  }, 90_000);

  it("marks where a covered word stood between two seen ones, however far apart they are", async () => {
    const seen = await read("/gap");
    const said = (await driver.textOf(seen.found.elements[0]!.ref)).toLowerCase();
    expect(said).toContain("[covered]");
    expect(said).not.toMatch(/payment\s+confirmed/);
    for (const piece of seen.observed) expect(piece.replace(/\s+/g, " ").toLowerCase()).not.toContain("payment confirmed");
  }, 90_000);

  it.each(PROBES.map(([name], i) => [name, i] as const))("is no evidence in %s", async (_name, i) => {
    const before = driver.unseen!();
    const seen = await read(`/probe/${i}`);
    expect(said(seen.observed)).toBe(false);
    expect(await driver.waitText(SAID, 600)).toBe(false);
    expect(driver.unseen!()).toBeGreaterThan(before);
  }, 90_000);

  it("marks the covered word of a line in the page text, in the element's text and in the row of a found word", async () => {
    const seen = await read("/probe-gap");
    expect(seen.text).toContain("[covered]");
    for (const piece of seen.observed) expect(piece.split("[covered]").join("|").replace(/\s+/g, " ")).not.toContain("Payment confirmed");
    expect(String(await driver.waitText("confirmed", 2_000))).toContain("[covered]");
  }, 90_000);

  it("keeps a value split over touching spans whole when a covered word is left out, so it is masked", async () => {
    await driver.go(`${base.origin}/row-split`);
    const clean = redactingDriver(driver, pageRedactor(redactShapes), SPLIT_SHAPES);
    const found = await clean.scan();
    expect(await driver.textOf(found.elements[0]!.ref)).toBe("jane.roe@example.org [covered]");
    expect(await clean.textOf(found.elements[0]!.ref)).toBe("[redacted] [covered]");
  }, 90_000);

  it("finds the ninth copy of a text when the first eight are kept from the eye", async () => {
    await driver.go(`${base.origin}/ninth`);
    expect(String(await driver.waitText(SAID, 2_000))).toContain(SAID);
  }, 90_000);

  it.each(["/half-covered", "/stacked-covered", "/wrapped-cell", "/two-lines", "/two-blocks"])("masks an address whose halves are apart in the snapshot (%s)", async (at) => {
    await driver.go(`${base.origin}${at}`);
    const clean = (await redactingDriver(driver, pageRedactor(redactShapes), SPLIT_SHAPES).scan()).text;
    expect(clean).not.toMatch(/jane|example/);
  }, 90_000);

  it("keeps covered words apart when a mask reaches from the shown text into them", async () => {
    await driver.go(`${base.origin}/across-the-mark`);
    const found = await redactingDriver(driver, (text) => text.replace(/(?:password:\s*)+\S+/g, "[redacted]"), SPLIT_SHAPES).scan();
    expect(said(snapshotBody(found.elements, found.text).observed)).toBe(false);
  }, 90_000);
});

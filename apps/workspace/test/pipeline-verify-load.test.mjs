// The check section of the Pipeline item card loads its own module (pipeline-verify.js) the first time it is needed. While it loads, and when the load fails,
// the card keeps everything else and says so in the section's own place; the next refresh asks again. No jsdom here: a small stand-in for the DOM calls the panel makes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const attempts = vi.hoisted(() => {
  const gate = {};
  gate.opened = new Promise((open) => (gate.open = open));
  return { n: 0, fail: 1, gate };
});
// The first load fails (offline, a lost file); later ones get the real module.
vi.mock("../apps/pipeline/pipeline-verify.js", async (original) => {
  attempts.n += 1;
  await attempts.gate.opened; // a slow line: the test sees the card while the module is on its way
  if (attempts.n <= attempts.fail) throw new Error("offline");
  return await original();
});

const { createInsightPanel, VERIFY_CARD_LOADING, VERIFY_CARD_UNAVAILABLE, VERIFY_HEADING } = await import("../apps/pipeline/pipeline-insight.js");

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1", "getWorkItemActivity", "200-verify-failed.json");
const activity = JSON.parse(readFileSync(FIXTURE, "utf8"));

class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.kids = []; this.className = ""; this.open = false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener() {}
  appendChild(c) { this.kids.push(c); return c; }
  replaceChildren(...c) { this.kids = c; }
  contains(n) { return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n)); }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  focus() {}
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
}
const byId = (el, id, out = []) => (el.getAttribute("data-testid") === id && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && byId(k, id, out)), out);

describe("the check section's own module", () => {
  beforeEach(() => {
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the rest of the card while it loads and when the load fails, and draws the check after a later refresh", async () => {
    let tick = null;
    const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(activity)), setInterval: (f) => ((tick = f), 1), clearInterval: () => {} });
    panel.start("wi_1");
    await vi.waitFor(() => expect(byId(panel.el, "pl-verify-loading")[0]?.textContent).toBe(VERIFY_HEADING + VERIFY_CARD_LOADING));
    expect(byId(panel.el, "pl-running")).toHaveLength(1);
    attempts.gate.open();
    await vi.waitFor(() => expect(byId(panel.el, "pl-verify-loading")[0]?.textContent).toBe(VERIFY_HEADING + VERIFY_CARD_UNAVAILABLE));
    expect(byId(panel.el, "pl-running")).toHaveLength(1);
    expect(byId(panel.el, "pl-verify")).toHaveLength(0);
    // The same answer again: the section is not redrawn as "loading", and the check appears once the module has come.
    tick();
    await vi.waitFor(() => expect(byId(panel.el, "pl-verify")).toHaveLength(1));
    expect(byId(panel.el, "pl-verify-loading")).toHaveLength(0);
    expect(byId(panel.el, "pl-running")).toHaveLength(1);
    panel.stop();
  });
});

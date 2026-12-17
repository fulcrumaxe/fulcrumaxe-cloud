// apps/workspace/test/pipeline-child-start.test.mjs
//
// D#587 bug 163: a planned PR child that nothing holds back shows a Start button (the server says so with `offers: "start"` and the sub-item approve route's target).
// One press is one POST with no body to that route. The pure half runs on the line model; the click half uses the same small DOM stand-in as pipeline-verify-again.test.mjs.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childLaunchLine, createInsightPanel, CHILD_START_LABEL, CHILD_START_STARTED } from "../apps/pipeline/pipeline-insight.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1");
const OK = JSON.parse(readFileSync(join(FIXTURES, "getWorkItemActivity", "200-ok.json"), "utf8"));
const READY = { code: null, sentence: "Nothing holds this planned PR back. If it has not started on its own, you can start it now.", offers: "start", start: { work_item_id: "parent-1", key: "ui" }, warning: null };

describe("the planned PR child's Start offer, the line model", () => {
  it("offers start only with a target for the approve route", () => {
    expect(childLaunchLine({ child_launch: READY })).toMatchObject({ offers: "start", start: { workItemId: "parent-1", key: "ui" }, blocked: false });
    expect(childLaunchLine({ child_launch: { ...READY, sentence: null, start: undefined } })).toBeNull();
    expect(childLaunchLine({ child_launch: { ...READY, sentence: null, start: { work_item_id: 1, key: "ui" } } })).toBeNull();
  });
  it("still shows the sibling warning with the button, and a blocked child has no button", () => {
    const warned = childLaunchLine({ child_launch: { ...READY, sentence: null, warning: { code: "waiting_on_planned_pr", sentence: "Waits for The API to merge." } } });
    expect(warned).toMatchObject({ offers: "start", warning: "Waits for The API to merge.", text: "" });
    expect(childLaunchLine({ child_launch: { code: "key_not_in_approved_spec", sentence: "Gone.", offers: "close", warning: null } })).toMatchObject({ offers: "close", start: null, blocked: true });
  });
  it("words nothing with a code", () => {
    expect(READY.sentence).not.toMatch(/_|null|undefined/);
    expect(CHILD_START_STARTED.endsWith(".")).toBe(true);
  });
});

class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.kids = []; this.on = {}; this.className = ""; this.open = false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.on[t] = f; }
  appendChild(c) { this.kids.push(c); return c; }
  replaceChildren(...c) { this.kids = c; }
  contains(n) { return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n)); }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  focus() {}
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);
const byId = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id);
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("the planned PR child's Start button", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const failNext = [];
  function make(reads) {
    const posts = [];
    let n = 0;
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const call = vi.fn(async (method, url, body, signal, opts) => {
      if (method === "POST") {
        // The approve route requires an Idempotency-Key: the real api() sends one only through this fifth argument.
        if (!opts || !UUID.test(opts.idempotencyKey)) throw Object.assign(new Error("idempotency_key_required"), { status: 400, code: "idempotency_key_required" });
        posts.push({ path: url, body, key: opts.idempotencyKey });
        if (failNext.length > 0) throw failNext.shift();
        return { receipt_id: "r" };
      }
      return structuredClone(reads[Math.min(n++, reads.length - 1)]);
    });
    return { panel: createInsightPanel({ call, setInterval: () => 1, clearInterval: () => {} }), posts };
  }

  it("is drawn with the sentence, and one press is one POST to the sub-item approve route", async () => {
    const { panel, posts } = make([{ ...OK, child_launch: READY }, OK]);
    panel.start("child-1");
    await flush();
    expect(byId(panel.el, "pl-child-start").map((b) => b.textContent)).toEqual([CHILD_START_LABEL]);
    expect(byId(panel.el, "pl-child-launch")[0].textContent).toBe(READY.sentence);
    byId(panel.el, "pl-child-start")[0].on.click();
    await flush();
    expect(posts).toEqual([{ path: "/api/v1/work-items/parent-1/sub-items/ui/approve", body: undefined, key: expect.any(String) }]);
    expect(byId(panel.el, "pl-child-start-say")[0].textContent).toBe(CHILD_START_STARTED);
    // The next read says it started: the button is gone.
    expect(byId(panel.el, "pl-child-start")).toHaveLength(0);
  });

  it("keeps the same Idempotency-Key across a press that failed, so a retry is a replay", async () => {
    failNext.push(Object.assign(new Error("x"), { status: 500, code: "boom" }));
    const { panel, posts } = make([{ ...OK, child_launch: READY }]);
    panel.start("child-1");
    await flush();
    byId(panel.el, "pl-child-start")[0].on.click();
    await flush();
    byId(panel.el, "pl-child-start")[0].on.click();
    await flush();
    expect(posts).toHaveLength(2);
    expect(posts[1].key).toBe(posts[0].key);
  });

  it("is not drawn when the server offers nothing", async () => {
    const { panel } = make([OK]);
    panel.start("child-1");
    await flush();
    expect(byId(panel.el, "pl-child-start")).toHaveLength(0);
  });
});

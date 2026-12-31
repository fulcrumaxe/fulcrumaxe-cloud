// apps/workspace/test/pipeline-search.test.mjs
//
// D#1028 description-match: the board search's description half, which lives in pipeline-app.js (the debounce, the
// abort, the stale-answer discard and the two fixed sentences) and pipeline-storage.js (getAllPages carrying a
// params argument, and the new searchItemDescriptions read). Title/number matching, the haystack cache and the
// filtered-move wiring are the board-field PR's own tests (pipeline-storage.test.mjs, pipeline-priority-move.test.mjs)
// and are not repeated here. This file mounts pipeline-app.js the same way pipeline-priority-move.test.mjs's own
// last describe blocks do -- that file's own comment explains why: pipeline-app.js has no test file of its own, and
// the Spec's own test plan assigns this coverage to a file by name.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const appD = vi.hoisted(() => ({ api: null, board: null, insight: null, def: null }));
const none = vi.hoisted(() => () => () => {});
const section = vi.hoisted(() => () => new Proxy({ el: document.createElement("div"), state: {} }, { get: (t, k) => (k in t ? t[k] : () => false) }));
vi.mock("../apps/_lib/api.js", async (orig) => ({ ...(await orig()), api: (...a) => appD.api(...a) }));
vi.mock("../core/cloud-live.js", async (orig) => ({ ...(await orig()), on: none(), onRefresh: none() }));
vi.mock("../apps/needs-you/needs-you-model.js", async (orig) => ({ ...(await orig()), readNeedsYouCount: async () => 0 }));
vi.mock("../apps/pipeline/pipeline-storage.js", async (orig) => ({
  ...(await orig()),
  createBoard: ({ onChange }) => ((appD.board.onChange = onChange), appD.board),
  loadTimeline: async () => ({ transitions: [] }),
}));
vi.mock("../apps/pipeline/pipeline-insight.js", async (orig) => ({
  ...(await orig()),
  createInsightPanel: () => {
    appD.insight = { el: document.createElement("section"), start: vi.fn(), stop: vi.fn(), refresh: vi.fn(), setItem: vi.fn(), setMoveNeighbors: vi.fn(), getState: () => ({ status: "idle", data: null }) };
    return appD.insight;
  },
  createPlan: () => section(),
}));
vi.mock("../apps/pipeline/pipeline-actions.js", async (orig) => ({
  ...(await orig()),
  createOperatorPanel: () => section(),
  createRunsPanel: () => section(),
  createFollowUpsPanel: () => section(),
  createAssistantPanel: () => ({ ...section(), el: document.createElement("div"), hold: () => () => {}, destroy() {} }),
  createEnvelopePanel: () => ({ ...section(), el: document.createElement("div"), hold: () => () => {}, destroy() {} }),
  createApprove: () => section(),
  createInbox: () => section(),
  canApprove: () => false,
  whyNoBuildButton: () => null,
}));

// The same small FakeEl pipeline-priority-move.test.mjs's own mounted-app blocks use.
class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag;
    this.attrs = {};
    this.kids = [];
    this.on = {};
    this.className = "";
    this.hidden = false;
    this.childNodes = this.kids;
    this.style = {};
  }
  get dataset() { return { testid: this.attrs["data-testid"], id: this.attrs["data-id"] }; }
  get firstChild() { return this.kids[0] || null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.on[t] = f; }
  appendChild(c) { this.kids.push(c); return c; }
  replaceChildren(...c) {
    const held = document.activeElement;
    if (held && held !== this && this.contains(held)) document.activeElement = null;
    this.kids = this.childNodes = c;
  }
  querySelector(sel) {
    const m = /\[data-(testid|id)="([^"]+)"\]/.exec(sel);
    if (m) return findAll(this, (e) => e.getAttribute("data-" + m[1]) === m[2])[0] || null;
    return findAll(this, (e) => "." + e.className === sel)[0] || null;
  }
  getBoundingClientRect() { return { top: 0 }; }
  focus() { globalThis.document.activeElement = this; }
  contains(n) { return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n)); }
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
  set textContent(t) { this.kids = this.childNodes = [{ text: String(t) }]; }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);

/** A fake `api`: every call is recorded with a signal and held open until the test resolves or rejects it by hand. */
function fakeApi() {
  const calls = [];
  const api = (method, url, body, signal) => {
    let resolve, reject;
    const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
    calls.push({ method, url, signal, resolve, reject, promise });
    return promise;
  };
  api.calls = calls;
  return api;
}
const queryOf = (url) => new URL(url, "http://x").searchParams;

const X = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", repo_id: "r", stage: "triaged", kind: "feature", priority: "normal", queue_rank: 1, title: "Apple pie", issue_number: 1, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
const Y = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", repo_id: "r", stage: "triaged", kind: "feature", priority: "normal", queue_rank: 2, title: "Banana split", issue_number: 2, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" };
const Z = { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", repo_id: "r", stage: "triaged", kind: "feature", priority: "normal", queue_rank: 3, title: "Cherry cake", issue_number: 3, created_at: "2026-01-03T00:00:00.000Z", updated_at: "2026-01-03T00:00:00.000Z" };

let host, Mod;
beforeEach(async () => {
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("requestAnimationFrame", undefined);
  vi.stubGlobal("cancelAnimationFrame", undefined);
  vi.stubGlobal("window", { FULC: { register: (d) => (appD.def = d) }, innerHeight: 800, addEventListener() {}, removeEventListener() {} });
  appD.api = fakeApi();
  const items = new Map([X, Y, Z].map((i) => [i.id, i]));
  appD.board = {
    items,
    getState: () => ({ status: "ready", items, repos: new Map(), orderStale: false }),
    connectLive() {},
    load: vi.fn(),
    markOrderStale: vi.fn(),
    destroy() {},
    applyItem: vi.fn(async () => {}),
    trigger: vi.fn(async () => {}),
  };
  Mod = await import("../apps/pipeline/pipeline-app.js");
  host = new FakeEl("div");
  appD.def.onOpen({ contentEl: host });
});
afterEach(() => {
  appD.def.onClose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const input = () => host.querySelector('[data-testid="pl-search-input"]');
const count = () => host.querySelector('[data-testid="pl-search-count"]').textContent;
const type = (text) => input().on.input({ target: { value: text } });

describe("D#1028 description-match: the debounced description read (pipeline-app.js)", () => {
  it("criterion 19: sends at most one request per settled text, 250ms after the last keystroke, asking for limit=200", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    type("a");
    await vi.advanceTimersByTimeAsync(100);
    type("ap");
    await vi.advanceTimersByTimeAsync(100);
    type("app");
    await vi.advanceTimersByTimeAsync(100); // 300ms since "a", but each keystroke restarted the 250ms window
    expect(appD.api.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150); // 250ms since "app" settled
    expect(appD.api.calls).toHaveLength(1);
    const q = queryOf(appD.api.calls[0].url);
    expect(q.get("q")).toBe("app");
    expect(q.get("limit")).toBe("200");
  });

  it("criterion 19: aborts the in-flight read, through its own AbortController, when a newer one fires", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    type("app");
    await vi.advanceTimersByTimeAsync(250);
    expect(appD.api.calls).toHaveLength(1);
    const first = appD.api.calls[0];
    expect(first.signal.aborted).toBe(false);
    type("apple");
    await vi.advanceTimersByTimeAsync(250);
    expect(appD.api.calls).toHaveLength(2);
    expect(first.signal.aborted).toBe(true); // superseded before it ever answered
  });

  it("criterion 11: a late answer for an earlier text that a newer request has already overtaken changes nothing", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    type("first"); // matches no title or number of X/Y/Z: only a description answer could add a card
    await vi.advanceTimersByTimeAsync(250);
    const firstCall = appD.api.calls[0];
    type("second");
    await vi.advanceTimersByTimeAsync(250);
    const secondCall = appD.api.calls[1];
    expect(count()).toContain("Searching descriptions...");
    // The newer request answers first, naming Z.
    secondCall.resolve({ data: [{ id: Z.id }], next_cursor: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(count()).toBe("1 work item matches.");
    // The stale (first) request's late answer, naming Y too, must change nothing.
    firstCall.resolve({ data: [{ id: Y.id }, { id: Z.id }], next_cursor: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(count()).toBe("1 work item matches.");
  });

  it("criterion 11: an answer for a text the user has already typed past -- while that read is still in flight and unaborted, its own debounce for the new text not yet fired -- changes nothing", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    type("first"); // matches no title or number of X/Y/Z: only a description answer could add a card
    await vi.advanceTimersByTimeAsync(250);
    const firstCall = appD.api.calls[0];
    type("second"); // also matches no title or number; changes the text before "first"'s read answers or is aborted
    expect(appD.api.calls).toHaveLength(1); // the new text's own debounce has not fired yet, so nothing new was sent or aborted
    expect(firstCall.signal.aborted).toBe(false);
    // "first"'s answer comes back naming Y. Without the forText guard (status === "ready" alone), Y would wrongly show.
    firstCall.resolve({ data: [{ id: Y.id }], next_cursor: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(count()).toBe("No work items match.");
  });

  it("criterion 10: a failed read keeps the title/number matches and carries the failure sentence; a later successful keystroke clears it", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    type("apple"); // matches X's title directly, with no description needed
    await vi.advanceTimersByTimeAsync(250);
    appD.api.calls[0].reject(Object.assign(new Error("down"), { status: 500 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(count()).toBe("1 work item matches. " + Mod.SEARCH_DESCRIPTIONS_FAILED_SENTENCE);
    type("apple pie"); // still matches X's title; this read succeeds
    await vi.advanceTimersByTimeAsync(250);
    appD.api.calls[1].resolve({ data: [], next_cursor: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(count()).toBe("1 work item matches.");
  });

  it("clearing the field cancels a pending read and sends no request", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    type("app");
    await vi.advanceTimersByTimeAsync(100);
    host.querySelector('[data-testid="pl-search-clear"]').on.click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(appD.api.calls).toHaveLength(0);
  });
});

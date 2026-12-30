// apps/workspace/test/pipeline-priority-move.test.mjs
//
// D#1023: the Move up / Move down buttons in the Pipeline item pane (pipeline-priority.js), against a fake call()
// and a small stand-in for the few DOM calls it makes (no jsdom here, the same pattern as pipeline-priority.test.mjs
// and pipeline-actions.test.mjs). The comparator and the grouping that give `prevId`/`nextId` their values are
// pipeline-order.test.mjs's and pipeline-storage.test.mjs's own tests. The last describe block below is the
// exception: it mounts pipeline-app.js itself (the same pattern as "the open card in the app" in
// pipeline-envelope.test.mjs), with every other card section replaced by an empty one, to cover the one-shot
// detail-repaint flag and the moveNeighborsFor/setMoveNeighbors wiring -- both live in pipeline-app.js, which has
// no test file of its own, and the Spec's own test plan assigns that coverage here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOVE_DOWN_LAST_SENTENCE, MOVE_FILTERED_SENTENCE, MOVE_STALE_SENTENCE, MOVE_UP_FIRST_SENTENCE,PRIORITY_FORBIDDEN_SENTENCE, PRIORITY_NOT_SAVED_SENTENCE, mount } from "../apps/pipeline/pipeline-priority.js";

const ITEM = "11111111-1111-4111-8111-111111111111";
const PREV = "22222222-2222-4222-8222-222222222222";
const NEXT = "33333333-3333-4333-8333-333333333333";
const fail = (status, code) => Object.assign(new Error("server text that must never be shown"), { status, code });
const flush = () => new Promise((r) => setTimeout(r, 0));

const appD = vi.hoisted(() => ({ api: null, board: null, insight: null, insightDeps: null, def: null }));
const none = vi.hoisted(() => () => () => {});
/** An empty card section (pipeline-envelope.test.mjs's own helper): an element, and every method the app calls on it. */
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
  createInsightPanel: (deps) => {
    appD.insightDeps = deps;
    appD.insight = {
      el: document.createElement("section"),
      start: vi.fn(),
      stop: vi.fn(),
      refresh: vi.fn(),
      setItem: vi.fn(),
      setMoveNeighbors: vi.fn(),
      getState: () => ({ status: "idle", data: null }),
    };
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

// A fuller FakeEl than pipeline-priority.test.mjs's own (it needs no settable textContent or focus): sayLive
// (pipeline-actions.js) sets textContent directly, and the focus test needs a real place to track it. The last
// describe block below needs more still (querySelector, dataset, firstChild) to mount pipeline-app.js itself.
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
const byTest = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id)[0];

beforeEach(() => {
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }), addEventListener() {}, removeEventListener() {} });
  // sayLive falls back to setTimeout(0) with no requestAnimationFrame: real timers, flushed with `flush()`.
  vi.stubGlobal("requestAnimationFrame", undefined);
  vi.stubGlobal("cancelAnimationFrame", undefined);
});
afterEach(() => vi.unstubAllGlobals());

/** A `call` that resolves (or, with `fails`, rejects) the given answer every time, and records every request. */
function fakeCall(answer, fails) {
  const requests = [];
  const call = async (method, path, body) => {
    requests.push({ method, path, body });
    if (fails) throw fails;
    return answer;
  };
  call.requests = requests;
  return call;
}

function panel(opts = {}) {
  const host = new FakeEl("div");
  const saved = [];
  const moved = [];
  const refusals = [];
  const p = mount(host, {
    priority: "normal",
    itemId: ITEM,
    prevId: PREV,
    nextId: NEXT,
    onSaved: (id) => saved.push(id),
    onMoved: () => moved.push(true),
    onRefusal: () => refusals.push(true),
    ...opts,
  });
  const errorText = () => {
    const e = byTest(host, "pl-priority-error-text");
    return e ? e.textContent : undefined;
  };
  return {
    host,
    panel: p,
    saved,
    moved,
    refusals,
    select: () => byTest(host, "pl-priority-select"),
    upBtn: () => byTest(host, "pl-priority-move-up"),
    downBtn: () => byTest(host, "pl-priority-move-down"),
    upWhy: () => byTest(host, "pl-priority-move-up-why").textContent,
    downWhy: () => byTest(host, "pl-priority-move-down-why").textContent,
    live: () => byTest(host, "pl-priority-move-live").textContent,
    error: errorText,
  };
}

describe("the buttons' availability follows prevId/nextId", () => {
  it("both usable with a card on each side", () => {
    const { upBtn, downBtn, upWhy, downWhy } = panel();
    expect(upBtn().getAttribute("aria-disabled")).toBe("false");
    expect(downBtn().getAttribute("aria-disabled")).toBe("false");
    expect(upWhy()).toBe("");
    expect(downWhy()).toBe("");
  });

  it("Move up is unavailable and says why when it is first of its priority (prevId null)", () => {
    const { upBtn, upWhy } = panel({ prevId: null });
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
    expect(upWhy()).toBe(MOVE_UP_FIRST_SENTENCE);
    expect(upBtn().getAttribute("aria-describedby")).toBeTruthy();
  });

  it("Move down is unavailable and says why when it is last of its priority (nextId null)", () => {
    const { downBtn, downWhy } = panel({ nextId: null });
    expect(downBtn().getAttribute("aria-disabled")).toBe("true");
    expect(downWhy()).toBe(MOVE_DOWN_LAST_SENTENCE);
  });

  it("pressing an unavailable button sends no request and changes nothing", async () => {
    const call = fakeCall({ id: ITEM });
    const { upBtn } = panel({ call, prevId: null });
    await upBtn().on.click();
    expect(call.requests).toEqual([]);
  });

  it("setMoveTargets updates availability without rebuilding the buttons", () => {
    const { panel: p, upBtn, downBtn, upWhy, downWhy } = panel({ prevId: null, nextId: null });
    const up = upBtn();
    const down = downBtn();
    expect(upWhy()).toBe(MOVE_UP_FIRST_SENTENCE);
    expect(downWhy()).toBe(MOVE_DOWN_LAST_SENTENCE);
    p.setMoveTargets(PREV, NEXT);
    expect(upBtn()).toBe(up); // the same node: a held focus survives
    expect(downBtn()).toBe(down);
    expect(upBtn().getAttribute("aria-disabled")).toBe("false");
    expect(downBtn().getAttribute("aria-disabled")).toBe("false");
    expect(upWhy()).toBe("");
    expect(downWhy()).toBe("");
    p.setMoveTargets(null, null);
    expect(upWhy()).toBe(MOVE_UP_FIRST_SENTENCE);
    expect(downWhy()).toBe(MOVE_DOWN_LAST_SENTENCE);
  });
});

describe("what each button sends", () => {
  it("Move up sends { move: { before: prevId } } to this item's own id", async () => {
    const call = fakeCall({ id: ITEM });
    const { upBtn } = panel({ call });
    await upBtn().on.click();
    expect(call.requests).toEqual([{ method: "PATCH", path: "/api/v1/work-items/" + ITEM + "/priority", body: { move: { before: PREV } } }]);
  });

  it("Move down sends { move: { before: itemId } } to the card below's id, not this item's", async () => {
    const call = fakeCall({ id: NEXT });
    const { downBtn } = panel({ call });
    await downBtn().on.click();
    expect(call.requests).toEqual([{ method: "PATCH", path: "/api/v1/work-items/" + NEXT + "/priority", body: { move: { before: ITEM } } }]);
  });

  it("on success, announces the move and tells the caller to re-read the list through the board's coalescing trigger", async () => {
    const call = fakeCall({ id: ITEM });
    const { upBtn, moved, live, error } = panel({ call });
    await upBtn().on.click();
    expect(moved).toEqual([true]);
    expect(error()).toBeUndefined();
    await flush();
    expect(live()).toContain("Moved up");
  });
});

describe("the in-flight lockout", () => {
  it("disables the select and both buttons while a move is out, and a second press sends no second request", async () => {
    let resolve;
    const call = async () => new Promise((r) => (resolve = r));
    const { select, upBtn, downBtn } = panel({ call });
    const inFlight = upBtn().on.click();
    expect(select().disabled).toBe(true);
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
    expect(downBtn().getAttribute("aria-disabled")).toBe("true");
    await upBtn().on.click(); // sent while busy: nothing
    await downBtn().on.click();
    resolve({ id: ITEM });
    await inFlight;
    expect(select().disabled).toBe(false);
  });

  it("a priority change in flight also locks the move buttons", async () => {
    let resolve;
    const call = async () => new Promise((r) => (resolve = r));
    const { select, upBtn } = panel({ call });
    const inFlight = select().on.change({ target: { value: "urgent" } });
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
    resolve({ id: ITEM, priority: "urgent" });
    await inFlight;
    expect(upBtn().getAttribute("aria-disabled")).toBe("false");
  });

  it("the save awaits onMoved before unlocking: not until the list re-read has settled", async () => {
    const call = fakeCall({ id: ITEM });
    let resolveMoved;
    const onMoved = () => new Promise((r) => (resolveMoved = r));
    const { select, upBtn } = panel({ call, onMoved });
    const inFlight = upBtn().on.click();
    await flush();
    expect(select().disabled).toBe(true); // the PATCH has settled, but the board re-read it kicked off has not
    resolveMoved();
    await inFlight;
    expect(select().disabled).toBe(false);
  });
});

describe("a refusal", () => {
  for (const code of ["forbidden", "insufficient_role"]) {
    it(`${code} (403) on Move down still shows in this pane, even though the request named the card below`, async () => {
      const call = fakeCall(null, fail(403, code));
      const { downBtn, error, moved, refusals } = panel({ call });
      await downBtn().on.click();
      expect(error()).toBe(PRIORITY_FORBIDDEN_SENTENCE);
      expect(moved).toEqual([]);
      expect(refusals).toEqual([]);
    });
  }

  const OTHER_FAILURES = [
    ["a 409 not_reorderable", fail(409, "not_reorderable")],
    ["a 422 validation_failed", fail(422, "validation_failed")],
    ["a 5xx", fail(500, "server_error")],
    ["a transport error", fail(0, "offline")],
  ];
  for (const [label, err] of OTHER_FAILURES) {
    it(`${label} on Move up: the not-saved sentence and a re-read of the list`, async () => {
      const call = fakeCall(null, err);
      const { upBtn, error, moved, refusals } = panel({ call });
      await upBtn().on.click();
      expect(error()).toBe(PRIORITY_NOT_SAVED_SENTENCE);
      expect(moved).toEqual([]);
      expect(refusals).toEqual([true]);
    });
  }
});

describe("focus", () => {
  it("stays on the pressed button after a successful move, even though it may now be unavailable", async () => {
    const call = fakeCall({ id: ITEM });
    const { upBtn, panel: p } = panel({ call, prevId: PREV });
    upBtn().focus();
    expect(document.activeElement).toBe(upBtn());
    await upBtn().on.click();
    p.setMoveTargets(null, NEXT); // the board's re-read says this card is now first of its priority
    expect(document.activeElement).toBe(upBtn()); // never rebuilt, so the focus a screen reader held is never lost
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
  });
});

describe("destroy", () => {
  it("leaving while a move is out draws nothing afterward, and the board is still read again", async () => {
    let resolve;
    const call = async () => new Promise((r) => (resolve = r));
    const { host, panel: p, upBtn, moved, refusals } = panel({ call });
    const inFlight = upBtn().on.click();
    p.destroy();
    expect(host.kids).toEqual([]);
    resolve({ id: ITEM });
    await inFlight;
    expect(host.kids).toEqual([]);
    expect(moved).toEqual([true]);
    expect(refusals).toEqual([]);
  });

  for (const [label, err, reads] of [["a lost answer", fail(0, "offline"), 1], ["a 403", fail(403, "forbidden"), 0]]) {
    it(`leaving while a move is out, then ${label}: the list is read again ${reads} time(s)`, async () => {
      let reject;
      const call = async () => new Promise((_r, j) => (reject = j));
      const { panel: p, upBtn, refusals } = panel({ call });
      const inFlight = upBtn().on.click();
      p.destroy();
      reject(err);
      await inFlight;
      expect(refusals.length).toBe(reads);
    });
  }
});

describe("while the list has not been read again since a change", () => {
  it("neither button is usable, a sentence says why, and a press sends nothing; a fresh list unlocks them", async () => {
    const call = fakeCall({ id: ITEM });
    const { host, panel: p, upBtn, downBtn, upWhy, downWhy } = panel({ call });
    const why = () => byTest(host, "pl-priority-move-stale").textContent;
    p.setMoveTargets(PREV, NEXT, true);
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
    expect(downBtn().getAttribute("aria-disabled")).toBe("true");
    expect(why()).toBe(MOVE_STALE_SENTENCE);
    expect([upWhy(), downWhy()]).toEqual(["", ""]);
    await upBtn().on.click();
    await downBtn().on.click();
    expect(call.requests).toEqual([]);
    p.setMoveTargets(PREV, NEXT);
    expect(upBtn().getAttribute("aria-disabled")).toBe("false");
    expect(why()).toBe("");
  });

  it("a panel opened while the list is out of date starts locked", () => {
    const { upBtn } = panel({ stale: true });
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
  });
});

// D#1028: the board's "Find a work item" field (pipeline-app.js) sets this flag whenever it holds text; the
// neighbours are never read from a filtered grouping (pipeline-app.js's own moveNeighborsFor), so prevId/nextId
// here are always the board's true ones, while this flag alone turns both buttons off.
describe("while a search is on", () => {
  it("neither button is usable, a sentence says why distinct from the stale one, and a press sends nothing; clearing the flag unlocks them", async () => {
    const call = fakeCall({ id: ITEM });
    const { host, panel: p, upBtn, downBtn, upWhy, downWhy } = panel({ call });
    const why = () => byTest(host, "pl-priority-move-filtered").textContent;
    p.setMoveTargets(PREV, NEXT, false, true);
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
    expect(downBtn().getAttribute("aria-disabled")).toBe("true");
    expect(why()).toBe(MOVE_FILTERED_SENTENCE);
    expect(why()).not.toBe(MOVE_STALE_SENTENCE);
    expect([upWhy(), downWhy()]).toEqual(["", ""]);
    await upBtn().on.click();
    await downBtn().on.click();
    expect(call.requests).toEqual([]);
    p.setMoveTargets(PREV, NEXT);
    expect(upBtn().getAttribute("aria-disabled")).toBe("false");
    expect(why()).toBe("");
  });

  it("a panel opened with the search already on starts locked", () => {
    const { upBtn } = panel({ filtered: true });
    expect(upBtn().getAttribute("aria-disabled")).toBe("true");
  });
});

describe("the reasons stand under both buttons", () => {
  it("the two buttons share a row, and every sentence comes after it", () => {
    const { host, upBtn, downBtn } = panel({ prevId: null, nextId: null });
    const [group] = findAll(host, (e) => e.getAttribute("role") === "group");
    expect(group.kids[0].kids).toEqual([upBtn(), downBtn()]);
    expect(group.kids.slice(1).map((k) => k.getAttribute("data-testid"))).toEqual(["pl-priority-move-up-why", "pl-priority-move-down-why", "pl-priority-move-stale", "pl-priority-move-filtered"]);
  });
});

describe("the priority choice keeps the keyboard focus across its save", () => {
  // A disabled select is blurred by the browser; the fake does that by hand while the request is out.
  for (const [label, moveTo, expected] of [["nowhere else", null, "select"], ["to another control", "other", "other"]]) {
    it(`when the focus went ${label} meanwhile, it ends on the ${expected}`, async () => {
      const other = new FakeEl("button");
      const call = async () => {
        document.activeElement = moveTo && other;
        return { id: ITEM, priority: "urgent" };
      };
      const { select } = panel({ call });
      select().focus();
      await select().on.change({ target: { value: "urgent" } });
      expect(document.activeElement).toBe(expected === "select" ? select() : other);
    });
  }
});

// D#1023: the forceDetailRepaint one-shot flag and the moveNeighborsFor/setMoveNeighbors wiring are pipeline-app.js's
// own (pipeline-app.js:228-259,384-394,420-432,620) -- this mounts the real app, every other card section replaced
// by an empty one, the same way pipeline-envelope.test.mjs's own "the open card in the app" block does.
describe("the open item's detail and its move neighbours follow the board without a reload (pipeline-app.js)", () => {
  const stage = "discussing";
  const A = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", repo_id: "r", stage, kind: "feature", priority: "normal", queue_rank: 1, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
  const B = { id: ITEM, repo_id: "r", stage, kind: "feature", priority: "normal", queue_rank: 2, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" };
  const C = { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", repo_id: "r", stage, kind: "feature", priority: "normal", queue_rank: 3, created_at: "2026-01-03T00:00:00.000Z", updated_at: "2026-01-03T00:00:00.000Z" };
  let host, items, orderStale;
  const cardFor = (id) => host.querySelector('[data-id="' + id + '"]');

  beforeEach(async () => {
    vi.stubGlobal("window", { FULC: { register: (d) => (appD.def = d) }, innerHeight: 800, addEventListener() {}, removeEventListener() {} });
    appD.api = async () => ({ data: [], next_cursor: null });
    items = new Map([A, B, C].map((i) => [i.id, i]));
    appD.board = {
      items,
      getState: () => ({ status: "ready", items, repos: new Map(), orderStale }),
      connectLive() {},
      load: vi.fn(),
      markOrderStale: vi.fn(() => {
        orderStale = true;
        appD.board.onChange();
      }),
      destroy() {},
      applyItem: vi.fn(async () => {}),
      // A real move's `onPriorityMoved` awaits this (criterion 16); the fake stands in for the board's own
      // coalescing re-read by firing the same onChange() a settled trigger() would.
      trigger: vi.fn(async () => appD.board.onChange()),
    };
    orderStale = false;
    await import("../apps/pipeline/pipeline-app.js");
    host = new FakeEl("div");
    appD.def.onOpen({ contentEl: host });
    cardFor(B.id).on.click(); // opens B, the middle card of the three, same priority band
    await flush();
  });
  afterEach(() => appD.def.onClose());

  it("repaints the open item once after a move's one-shot flag, then leaves it alone on the next, flagless paint", async () => {
    expect(appD.insight.setItem).toHaveBeenCalledTimes(1); // from open()
    appD.insight.setItem.mockClear();
    await appD.insightDeps.onPriorityMoved(); // sets the flag and awaits the board's coalescing re-read (criterion 16)
    await flush(); // the repaint the flag forces runs in a queueMicrotask (pipeline-app.js:437)
    expect(appD.insight.setItem).toHaveBeenCalledTimes(1);
    expect(appD.insight.setItem).toHaveBeenCalledWith(B);
    appD.insight.setItem.mockClear();
    appD.board.onChange(); // a flagless paint: e.g. a run.status_changed tick that touches no field of B
    await flush();
    expect(appD.insight.setItem).not.toHaveBeenCalled();
  });

  it("reads prevId/nextId from the grouping paint() already built, and keeps them current as other cards change", async () => {
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: A.id, nextId: C.id });
    appD.insight.setItem.mockClear(); // open() has already called it once; only the trigger below is under test
    // D, inserted between A and B by queue_rank, becomes B's new prevId -- with none of B's own fields touched.
    const D = { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", repo_id: "r", stage, kind: "feature", priority: "normal", queue_rank: 1.5, created_at: "2026-01-01T12:00:00.000Z", updated_at: "2026-01-01T12:00:00.000Z" };
    items.set(D.id, D);
    appD.board.onChange();
    await flush();
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: D.id, nextId: C.id });
    expect(appD.insight.setItem).not.toHaveBeenCalled(); // B's own fields never changed, so its detail is not rebuilt
  });

  it("after a move the list is read through the board's coalescing trigger, not a direct load, and the order is marked out of date first", async () => {
    appD.board.load.mockClear(); // the app's own first load
    await appD.insightDeps.onPriorityMoved();
    expect(appD.board.trigger).toHaveBeenCalledTimes(1);
    expect(appD.board.load).not.toHaveBeenCalled();
    expect(appD.board.markOrderStale.mock.invocationCallOrder[0]).toBeLessThan(appD.board.trigger.mock.invocationCallOrder[0]);
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: A.id, nextId: C.id, stale: true });
  });

  it("after a refused move the list is read again, and the order counts as out of date until it has been", async () => {
    appD.board.load.mockClear();
    await appD.insightDeps.onPriorityRefusal();
    expect(appD.board.load).toHaveBeenCalledTimes(1);
    expect(appD.board.markOrderStale.mock.invocationCallOrder[0]).toBeLessThan(appD.board.load.mock.invocationCallOrder[0]);
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: A.id, nextId: C.id, stale: true });
  });

  it("a button focused in the open item's pane keeps the focus through the redraw a move forces", async () => {
    const button = new FakeEl("button");
    appD.insight.el.appendChild(button);
    button.focus();
    await appD.insightDeps.onPriorityMoved();
    await flush();
    expect(document.activeElement).toBe(button);
  });

  it("criterion 19: the open item loses its move neighbours at the next paint when it advances out of the waiting stages", async () => {
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: A.id, nextId: C.id });
    items.set(B.id, { ...B, stage: "in_progress", updated_at: "2026-01-02T01:00:00.000Z" });
    appD.board.onChange();
    await flush();
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith(null);
  });

  it("criterion 9: a card that sorts next to the open item but in a different priority band is not a neighbour", async () => {
    // Priority band is the comparator's primary key, so X (high) sorts immediately before the normal band and Y (low)
    // immediately after it: list order becomes [X, A, B, C, Y]. X is adjacent to A and Y is adjacent to C, but
    // neither shares A's or C's band, so moveNeighborsFor must null them out rather than treat them as neighbours.
    const X = { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", repo_id: "r", stage, kind: "feature", priority: "high", queue_rank: 1, created_at: "2025-12-31T00:00:00.000Z", updated_at: "2025-12-31T00:00:00.000Z" };
    const Y = { id: "ffffffff-ffff-4fff-8fff-ffffffffffff", repo_id: "r", stage, kind: "feature", priority: "low", queue_rank: 1, created_at: "2026-01-04T00:00:00.000Z", updated_at: "2026-01-04T00:00:00.000Z" };
    items.set(X.id, X);
    items.set(Y.id, Y);
    cardFor(A.id).on.click(); // opens A; X sorts directly before it but is a different band
    await flush();
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: null, nextId: B.id });
    cardFor(C.id).on.click(); // opens C; Y sorts directly after it but is a different band
    await flush();
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: B.id, nextId: null });
  });

  it("D#1028 criterion 8: a search that still matches the open card sets filtered, read from the board's true neighbours, not a filtered grouping; Clear restores it", async () => {
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: A.id, nextId: C.id });
    // A title only B holds, so the search keeps B's card and drops A's and C's -- if moveNeighborsFor read the
    // filtered grouping instead of the board's own, prevId/nextId would come back null here. A and C keep no
    // title here, so this is also the one card the term matches: the count line must read as the singular sentence.
    items.set(B.id, { ...B, title: "A searchable title" });
    appD.board.onChange();
    await flush();
    const input = host.querySelector('[data-testid="pl-search-input"]');
    input.on.input({ target: { value: "searchable" } });
    await flush();
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: A.id, nextId: C.id, filtered: true });
    expect(host.querySelector('[data-testid="pl-search-count"]').textContent).toBe("1 work item matches.");
    host.querySelector('[data-testid="pl-search-clear"]').on.click();
    await flush();
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: A.id, nextId: C.id });
  });

  it("D#1028 criterion 8: a card opened for the first time while a search is already on is filtered too, not only one opened before the search started", async () => {
    byTest(host, "pl-back").on.click(); // close B (opened in beforeEach); no card is open while the search starts
    items.set(A.id, { ...A, title: "A searchable title" });
    appD.board.onChange();
    await flush();
    const input = host.querySelector('[data-testid="pl-search-input"]');
    input.on.input({ target: { value: "searchable" } });
    await flush();
    cardFor(A.id).on.click(); // open() itself, not a later paint(), must pass filtered through
    await flush();
    expect(appD.insight.setMoveNeighbors).toHaveBeenLastCalledWith({ prevId: null, nextId: B.id, filtered: true });
  });

  it("criterion 20: a keystroke that keeps the open item on the board, unchanged, neither repaints its detail nor refreshes its insight", async () => {
    appD.insight.setItem.mockClear(); // open() in beforeEach already called it once; only the keystroke below is under test
    appD.insight.refresh.mockClear();
    const input = host.querySelector('[data-testid="pl-search-input"]');
    input.on.input({ target: { value: "nothing in any of these titles" } }); // filters B (open) off the board; B's own data is untouched
    await flush();
    expect(appD.insight.setItem).not.toHaveBeenCalled();
    expect(appD.insight.refresh).not.toHaveBeenCalled();
  });
});

describe("the status line never says the board is empty while a search is on, even when it truly is (pipeline-app.js)", () => {
  let host;
  beforeEach(async () => {
    vi.stubGlobal("window", { FULC: { register: (d) => (appD.def = d) }, innerHeight: 800, addEventListener() {}, removeEventListener() {} });
    appD.api = async () => ({ data: [], next_cursor: null });
    const items = new Map(); // the board itself holds zero items -- not criterion 6's case, where a search filters 3 down to 0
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
    await import("../apps/pipeline/pipeline-app.js");
    host = new FakeEl("div");
    appD.def.onOpen({ contentEl: host });
    await flush();
  });
  afterEach(() => appD.def.onClose());

  it("typing a search still reads 'No work items match.' on the count line, and the status line never says 'No work items yet.'", () => {
    const input = host.querySelector('[data-testid="pl-search-input"]');
    input.on.input({ target: { value: "anything" } });
    expect(host.querySelector('[data-testid="pl-status"]').textContent).not.toBe("No work items yet.");
    expect(host.querySelector('[data-testid="pl-search-count"]').textContent).toBe("No work items match.");
  });
});

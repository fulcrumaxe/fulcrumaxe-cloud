// apps/workspace/test/pipeline-priority.test.mjs
//
// D#1023: the Priority choice in the Pipeline item pane (pipeline-priority.js), against a fake call() and a small
// stand-in for the few DOM calls it makes (no jsdom here, the same pattern as pipeline-insight.test.mjs and
// pipeline-actions.test.mjs).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRIORITY_FORBIDDEN_SENTENCE, PRIORITY_NOT_SAVED_SENTENCE, mount } from "../apps/pipeline/pipeline-priority.js";

const ITEM = "11111111-1111-4111-8111-111111111111";
const fail = (status, code) => Object.assign(new Error("server text that must never be shown"), { status, code });

class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag;
    this.attrs = {};
    this.kids = [];
    this.on = {};
    this.className = "";
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.on[t] = f; }
  appendChild(c) { this.kids.push(c); return c; }
  replaceChildren(...c) { this.kids = c; }
  contains(n) { return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n)); }
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);
const byTest = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id)[0];

beforeEach(() => {
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("document", { activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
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
  const refusals = [];
  const p = mount(host, {
    priority: "normal",
    itemId: ITEM,
    onSaved: (id) => saved.push(id),
    onRefusal: () => refusals.push(true),
    ...opts,
  });
  const errorText = () => {
    const e = byTest(host, "pl-priority-error-text");
    return e ? e.textContent : undefined;
  };
  return { host, panel: p, saved, refusals, select: () => byTest(host, "pl-priority-select"), error: errorText };
}

describe("mount: the select shows the stored priority", () => {
  it("shows the given priority", () => {
    const { select } = panel({ priority: "urgent" });
    expect(select().value).toBe("urgent");
  });

  it("a missing or unknown priority string is shown as normal, the same rule the board's comparator follows", () => {
    expect(panel({ priority: undefined }).select().value).toBe("normal");
    expect(panel({ priority: "sideways" }).select().value).toBe("normal");
  });
});

describe("a priority change", () => {
  it("sends { priority } with no move", async () => {
    const call = fakeCall({ id: ITEM, priority: "high" });
    const { select } = panel({ call });
    await select().on.change({ target: { value: "high" } });
    expect(call.requests).toEqual([{ method: "PATCH", path: "/api/v1/work-items/" + ITEM + "/priority", body: { priority: "high" } }]);
  });

  it("on success shows the new value and tells the caller to re-read that item onto the board", async () => {
    const call = fakeCall({ id: ITEM, priority: "high" });
    const { select, error, saved } = panel({ call, priority: "normal" });
    await select().on.change({ target: { value: "high" } });
    expect(select().value).toBe("high");
    expect(error()).toBeUndefined();
    expect(saved).toEqual([ITEM]);
  });

  it("a 200 answer is success even when it looks like nothing changed: no error, the choice keeps the saved value", async () => {
    // The server never actually sends a literal "changed" flag back (work-item-priority.ts returns the plain item);
    // any 2xx is success, whether or not the returned row differs from what was already shown.
    const call = fakeCall({ id: ITEM, priority: "normal" });
    const { select, error, saved } = panel({ call, priority: "normal" });
    await select().on.change({ target: { value: "normal" } });
    expect(select().value).toBe("normal");
    expect(error()).toBeUndefined();
    expect(saved).toEqual([ITEM]);
  });
});

describe("the in-flight lockout", () => {
  it("disables the select while a save is out, and a second change sends no second request", async () => {
    let resolve;
    const requests = [];
    const call = async (method, path, body) => {
      requests.push({ method, path, body });
      return new Promise((r) => (resolve = r));
    };
    const { select } = panel({ call, priority: "normal" });
    const inFlight = select().on.change({ target: { value: "urgent" } });
    expect(select().disabled).toBe(true);
    select().on.change({ target: { value: "low" } }); // sent while busy: nothing
    expect(requests).toHaveLength(1);
    resolve({ id: ITEM, priority: "urgent" });
    await inFlight;
    expect(select().disabled).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

describe("a refusal", () => {
  for (const code of ["forbidden", "insufficient_role"]) {
    it(`${code} (403): the fixed sentence, the choice reverts, and no re-read is asked for`, async () => {
      const call = fakeCall(null, fail(403, code));
      const { select, error, saved, refusals } = panel({ call, priority: "normal" });
      await select().on.change({ target: { value: "urgent" } });
      expect(error()).toBe(PRIORITY_FORBIDDEN_SENTENCE);
      expect(select().value).toBe("normal");
      expect(saved).toEqual([]);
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
    it(`${label}: the not-saved sentence, the choice reverts, and a re-read is asked for`, async () => {
      const call = fakeCall(null, err);
      const { select, error, saved, refusals } = panel({ call, priority: "normal" });
      await select().on.change({ target: { value: "urgent" } });
      expect(error()).toBe(PRIORITY_NOT_SAVED_SENTENCE);
      expect(select().value).toBe("normal");
      expect(saved).toEqual([]);
      expect(refusals).toEqual([true]);
    });
  }
});

describe("the save awaits onSaved/onRefusal before unlocking: not until the save and the re-read have both settled", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("on success, the select stays disabled until the onSaved promise (the board re-read) settles", async () => {
    const call = fakeCall({ id: ITEM, priority: "high" });
    let resolveSaved;
    const onSaved = () => new Promise((r) => (resolveSaved = r));
    const { select } = panel({ call, priority: "normal", onSaved });
    const inFlight = select().on.change({ target: { value: "high" } });
    await flush();
    expect(select().disabled).toBe(true); // the PATCH has settled, but the board re-read it kicked off has not
    resolveSaved();
    await inFlight;
    expect(select().disabled).toBe(false);
  });

  it("on a non-403 refusal, the select stays disabled until the onRefusal promise (the list re-read) settles", async () => {
    const call = fakeCall(null, fail(500, "server_error"));
    let resolveRefusal;
    const onRefusal = () => new Promise((r) => (resolveRefusal = r));
    const { select } = panel({ call, priority: "normal", onRefusal });
    const inFlight = select().on.change({ target: { value: "urgent" } });
    await flush();
    expect(select().disabled).toBe(true); // the PATCH has failed, but the list re-read it kicked off has not settled
    resolveRefusal();
    await inFlight;
    expect(select().disabled).toBe(false);
  });

  it("a non-promise onSaved/onRefusal return (treated as already settled) still unlocks the select", async () => {
    const call = fakeCall({ id: ITEM, priority: "high" });
    const { select } = panel({ call, priority: "normal", onSaved: () => undefined });
    await select().on.change({ target: { value: "high" } });
    expect(select().disabled).toBe(false);
  });
});

describe("show: what the server now says", () => {
  it("replaces the shown value", () => {
    const { panel: p, select } = panel({ priority: "normal" });
    p.show("low");
    expect(select().value).toBe("low");
  });

  for (const [label, settle, after] of [
    ["a success", (ok) => ok({ id: ITEM, priority: "urgent" }), "high"],
    ["a failure", (ok, no) => no(fail(500, "server_error")), "high"],
  ]) {
    it(`does not overwrite a choice being saved, and is shown after ${label}`, async () => {
      let ok, no;
      const call = () => new Promise((r, j) => ((ok = r), (no = j)));
      const { panel: p, select } = panel({ call, priority: "normal" });
      const inFlight = select().on.change({ target: { value: "urgent" } });
      select().value = "urgent"; // what the browser does before the event
      p.show("high");
      expect(select().value).toBe("urgent");
      settle(ok, no);
      await inFlight;
      expect(select().value).toBe(after);
    });
  }
});

describe("destroy", () => {
  it("clears the host; an answer that arrives afterward draws nothing but still tells the board to read the item again", async () => {
    let resolve;
    const call = async () => new Promise((r) => (resolve = r));
    const { host, panel: p, select, saved } = panel({ call, priority: "normal" });
    const inFlight = select().on.change({ target: { value: "urgent" } });
    p.destroy();
    expect(host.kids).toEqual([]);
    resolve({ id: ITEM, priority: "urgent" });
    await inFlight;
    expect(host.kids).toEqual([]);
    expect(saved).toEqual([ITEM]);
  });
});

// apps/workspace/test/onboarding-new-verdict.test.mjs
//
// PH-4.9-F3 (CWE-807): the picker takes "this project is new" from the SERVER's read of GitHub (`new_check` in the picker answer), never from the address. A crafted
// `?create=ok&repo=<an existing repo's id>` opens Confirm labelled as an existing project and sends `kind: "existing"`. Same DOM stand-in as onboarding-picker-confirm.test.mjs.

import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = [];
let verdict = null; // what the picker answer's `new_check` says: "new" | "existing" | "unknown" | null (absent)
let placeAnswers = [];
const R1 = "11111111-1111-4111-8111-111111111111";
const R2 = "22222222-2222-4222-8222-222222222222";
vi.mock("../apps/_lib/api.js", () => {
  class ApiFailure extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
  }
  const M1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  return {
    ApiFailure,
    api: async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.split("?")[0] === "/api/runners/repos/picker") {
        const id = new URLSearchParams(path.split("?")[1] || "").get("new_check");
        return {
          repos: [{ id: R1, name: "acme/api", visibility: "private", active_preset: "balanced" }, { id: R2, name: "acme/web", visibility: "private", active_preset: "balanced" }],
          owners: [],
          // The server answers new_check only when asked, and says its own word, whatever the address claimed.
          ...(id && verdict ? { new_check: { id, newness: verdict } } : {}),
        };
      }
      if (path === "/api/runners") return { runners: [{ id: M1, name: "box", state: "online_idle", facts: { engine: "microvm" } }] };
      if (path === "/api/machines") return { machines: [{ id: M1, name: "box", tier: "microvm", live: true, running: null }] };
      if (path === "/api/v1/engine/settings") return { watch_enabled: true, operate_enabled: false, can_edit: true, repos: [] };
      if (method === "GET" && /^\/api\/v1\/repos\/[^/]+\/twin$/.test(path)) throw new ApiFailure(503, "not_configured", "SERVER WORDS");
      if (method === "POST" && path.endsWith("/place")) {
        const next = placeAnswers.shift();
        if (next) throw new ApiFailure(next.status, next.code, "SERVER WORDS");
        return {};
      }
      throw new Error("unexpected " + method + " " + path);
    },
  };
});

class FakeNode {}
class FakeText extends FakeNode { constructor(t) { super(); this.text = t; } }
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.className = ""; }
  appendChild(c) { this.children.push(c); return c; }
  replaceChildren(...n) { this.children = n.map((x) => (x instanceof FakeNode ? x : new FakeText(String(x)))); }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; }
  addEventListener(t, f) { this.listeners[t] = f; }
  get textContent() { return this.children.map((c) => (c instanceof FakeText ? c.text : c.textContent)).join(""); }
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) if (c instanceof FakeEl) c.find(pred, out); return out; }
}
globalThis.Node = FakeNode;
globalThis.document = { body: { tag: "body" }, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) };

const { mountProjectPicker } = await import("../apps/onboarding/onboarding-engine.js");

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await tick(); }
  throw new Error("timed out");
}

function mount(search) {
  const host = { root: null, replaceChildren(...n) { this.root = n[0] ?? null; }, contains: () => false, querySelector: () => null };
  const cleared = [];
  const env = { signal: undefined, search, clearReturn() { cleared.push(true); }, announce() {}, canOpen: () => false, openApp() {}, onPlaced() {}, wait: () => Promise.resolve() };
  mountProjectPicker(host, env);
  const byId = (id) => host.root?.find((e) => e.attrs["data-testid"] === id)[0];
  return { host, byId, cleared, click: (id) => byId(id).listeners.click({ type: "click", isTrusted: true }) };
}
const places = () => calls.filter((c) => c.path.endsWith("/place"));
const pickerReads = () => calls.filter((c) => c.path.startsWith("/api/runners/repos/picker"));

beforeEach(() => { calls.length = 0; verdict = null; placeAnswers = []; });

describe("the picker takes newness from the server, not the address (PH-4.9-F3)", () => {
  it("asks the server about the repo the address names, and sends kind new only when the server says new", async () => {
    verdict = "new";
    const m = mount(`?create=ok&repo=${R1}`);
    await until(() => m.byId("ob-pick-confirm"));
    expect(pickerReads().map((c) => c.path)).toEqual([`/api/runners/repos/picker?new_check=${R1}`]);
    expect(m.byId("ob-pick-vis-line").textContent).toContain("new repo");
    expect(m.cleared).toHaveLength(1);
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(places()[0].body.kind).toBe("new");
  });

  it("a crafted link to a repo the server says already has code opens Confirm as an existing project and sends kind existing", async () => {
    verdict = "existing";
    const m = mount(`?create=ok&repo=${R2}`);
    await until(() => m.byId("ob-pick-confirm"));
    expect(m.byId("ob-pick-vis-line").textContent).not.toContain("new repo");
    expect(m.byId("ob-pick-dials").textContent).not.toMatch(/Balanced \(the starting setting\)/);
    expect(m.byId("ob-pick-note").textContent).toMatch(/already has code/);
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(places()[0].path).toBe(`/api/runners/repos/${R2}/place`);
    expect(places()[0].body.kind).toBe("existing");
  });

  it("an answer the server could not give is treated as existing, with its note", async () => {
    verdict = "unknown";
    const m = mount(`?create=ok&repo=${R1}`);
    await until(() => m.byId("ob-pick-confirm"));
    expect(m.byId("ob-pick-vis-line").textContent).not.toContain("new repo");
    expect(m.byId("ob-pick-note").textContent).toMatch(/didn't say whether acme\/api is empty/);
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(places()[0].body.kind).toBe("existing");
  });

  it("a missing new_check (an older server) is never new", async () => {
    verdict = null;
    const m = mount(`?create=ok&repo=${R1}`);
    await until(() => m.byId("ob-pick-confirm"));
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(places()[0].body.kind).toBe("existing");
  });

  it("a plain open (no address) reads the picker without a new_check and never offers new", async () => {
    const m = mount("");
    await until(() => m.byId("ob-pick-repo"));
    expect(pickerReads().map((c) => c.path)).toEqual(["/api/runners/repos/picker"]);
    m.click("ob-pick-repo");
    await until(() => m.byId("ob-pick-confirm"));
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(places()[0].body.kind).toBe("existing");
  });

  it("an id in the address that is not an id is never put in the request path", async () => {
    verdict = "new";
    const m = mount("?create=ok&repo=../../x%3Fy");
    await until(() => m.byId("ob-pick-repo"));
    expect(pickerReads().map((c) => c.path)).toEqual(["/api/runners/repos/picker"]);
  });

  it("if the server refuses kind new for a repo (repo_not_new), the label flips to existing and the sentence says why", async () => {
    verdict = "new";
    placeAnswers = [{ status: 409, code: "repo_not_new" }];
    const m = mount(`?create=ok&repo=${R1}`);
    await until(() => m.byId("ob-pick-confirm"));
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-error"));
    expect(m.byId("ob-pick-error").textContent).toMatch(/already has code, so it can't be set up as a new project/);
    expect(m.byId("ob-pick-error").textContent).not.toMatch(/SERVER WORDS/);
    expect(m.byId("ob-pick-vis-line").textContent).not.toContain("new repo");
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(places().map((c) => c.body.kind)).toEqual(["new", "existing"]);
  });
});

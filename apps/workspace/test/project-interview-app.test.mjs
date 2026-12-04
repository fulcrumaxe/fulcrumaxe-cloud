// D#291 PI-7a: the Project interview app's registration. The shell reads only a manifest's id, entry and styles (build/first-party.mjs), so `group` is
// not shown anywhere yet; it is set so the app is already filed under Onboarding when the shell grows sections, and this test is the one place that says so.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const json = (p) => JSON.parse(read(p));

describe("project-interview registration", () => {
  it("has a manifest in the Onboarding group whose files exist", () => {
    const m = json("apps/project-interview/manifest.json");
    expect(m).toEqual({ id: "project-interview", group: "Onboarding", entry: "project-interview-app.js", styles: ["project-interview-app.css"] });
    for (const f of [m.entry, ...m.styles]) expect(read("apps/project-interview/" + f).length).toBeGreaterThan(0);
  });

  it("sits directly after Onboarding in the cloud profile's modules and dock", () => {
    const p = json("profiles/cloud.json");
    expect(p.app_modules.indexOf("project-interview")).toBe(p.app_modules.indexOf("onboarding") + 1);
    expect(p.dock_order.indexOf("project-interview")).toBe(p.dock_order.indexOf("onboarding") + 1);
    expect(json("e2e/apps-under-test.json")).toContain("project-interview");
  });

  it("says every refusal of the interview routes in its own words", () => {
    const src = read("apps/project-interview/project-interview-app.js");
    for (const code of ["interview_members_disabled", "stale_rev", "session_not_active", "interview_limit", "invalid_input", "finish_incomplete", "interview_unconfigured"]) expect(src, code).toMatch(new RegExp("\\b" + code + ":"));
  });

  it("never sets markup from the server's words, and keeps nothing in web storage", () => {
    const src = read("apps/project-interview/project-interview-app.js");
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|indexedDB/);
  });
});

// The window gaining focus calls the app's onFocus. A browser delivers it between a press on "Start the interview" and the release, so a redraw there would replace the
// button under the pointer and the click would never fire. Run against a small stand-in for the DOM calls the app makes (there is no jsdom in this package).
const calls = [];
let live = [];
let refusal = null;
let repoList = [{ id: "r1", full_name: "acme/api" }];
// FU-477: the shell's live client, with the handlers the app registered so a test can deliver an event.
const handlers = {};
let refreshHandlers = [];
vi.mock("../shell/core/cloud-live.js", () => ({
  on: (type, fn) => { (handlers[type] ||= []).push(fn); return () => { handlers[type] = (handlers[type] || []).filter((f) => f !== fn); }; },
  onRefresh: (fn) => { refreshHandlers.push(fn); return () => { refreshHandlers = refreshHandlers.filter((f) => f !== fn); }; },
}));
vi.mock("../apps/_lib/api.js", () => ({
  api: async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === "/api/v1/interview-manifests") return { manifests: [{ id: "m1", version: 1, title: "Plan a project" }] };
    if (path === "/api/v1/repos") return { data: repoList };
    if (path.startsWith("/api/v1/interview-sessions?")) return { sessions: live };
    if (method === "POST" && path === "/api/v1/interview-sessions") return { id: "s1", rev: 1, answers: {} };
    if (method === "POST" && path === "/api/v1/repos/r1/new-project-interview") { if (refusal) throw refusal; return { setup_id: "u1", session: { id: "s1", rev: 1, answers: {}, setup_id: "u1", repo_id: "r1" } }; }
    if (path.startsWith("/api/v1/interview-sessions/s1/question")) return { rev: 1, status: "active", unanswered_required: ["a"], followups: [], question: { section_id: "a", question_id: "q1", heading: "Goals", prompt: "What is it for?", required: true, position: 1, total: 2 } };
    if (path === "/api/v1/interview-sessions/s1/prd") return { session_id: "s1", rev: 1, status: "active", markdown: "## Goals\n\n_Not answered._\n", title: "Plan a project", unanswered_required: ["a"], finish_ready: false, sections: [{ section_id: "a", heading: "Goals", required: true, question_ids: ["q1"] }] };
    throw new Error("unexpected " + method + " " + path);
  },
}));

class FakeNode {}
class FakeText extends FakeNode { constructor(t) { super(); this.text = t; } }
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.className = ""; this.value = ""; this.disabled = false; this.tagName = tag.toUpperCase(); }
  appendChild(c) { this.children.push(c); return c; }
  replaceChildren(...n) { this.children = n.map((x) => (x instanceof FakeNode ? x : new FakeText(String(x)))); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  fire(t, ev = {}) { for (const f of this.listeners[t] || []) f({ target: this, ...ev }); }
  contains(n) { return n === this || this.children.some((c) => c instanceof FakeEl && c.contains(n)); }
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) if (c instanceof FakeEl) c.find(pred, out); return out; }
  byId(id) { return this.find((e) => e.attrs["data-testid"] === id)[0]; }
}
const winListeners = {};
let registered = null;
globalThis.Node = FakeNode;
globalThis.document = { createElement: (t) => new FakeEl(t), createTextNode: (t) => new FakeText(t), activeElement: null };
globalThis.window = { location: { search: "" }, FULC: { register: (spec) => { registered = spec; } }, addEventListener: (t, f) => { (winListeners[t] ||= []).push(f); }, removeEventListener: () => {} };
const { newProjectStartView } = await import("../apps/project-interview/project-interview-app.js");

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn) { for (let i = 0; i < 200; i++) { if (fn()) return; await tick(); } throw new Error("timed out"); }
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

async function mountStart() {
  const host = new FakeEl("div");
  registered.onOpen({ contentEl: host, launchArg: undefined });
  await until(() => host.byId("pi-start"));
  const sel = host.byId("pi-repo"); sel.value = "r1"; sel.fire("change");
  return host;
}

describe("project-interview focus refresh", () => {
  beforeEach(() => { calls.length = 0; live = []; refusal = null; document.activeElement = null; });

  it("keeps the Start button when the window gains focus between pointerdown and click, so the click still starts the interview", async () => {
    const host = await mountStart();
    const button = host.byId("pi-start");
    host.children[0].fire("pointerdown");
    registered.onFocus();
    await settle();
    expect(host.byId("pi-start")).toBe(button);
    for (const f of winListeners.pointerup) f({});
    button.fire("click");
    await until(() => calls.some((c) => c.method === "POST" && c.path === "/api/v1/repos/r1/new-project-interview"));
    await until(() => host.byId("pi-prompt"));
  });

  it("keeps the nodes when a focus refresh finds the same data, and redraws when the data changed", async () => {
    const host = await mountStart();
    const button = host.byId("pi-start");
    registered.onFocus(); await settle();
    expect(host.byId("pi-start")).toBe(button);
    live = [{ id: "s0", rev: 1, started_at: "2026-01-01T00:00:00Z" }];
    registered.onFocus(); await settle();
    expect(host.byId("pi-resume")).toBeTruthy();
    expect(host.byId("pi-start")).not.toBe(button);
  });

  it("does not redraw under a focused select, even when the data changed", async () => {
    const host = await mountStart();
    const button = host.byId("pi-start");
    document.activeElement = host.byId("pi-repo");
    live = [{ id: "s0", rev: 1, started_at: "2026-01-01T00:00:00Z" }];
    registered.onFocus(); await settle();
    expect(host.byId("pi-start")).toBe(button);
    expect(host.byId("pi-resume")).toBeUndefined();
  });

  it("keeps a half-typed answer and its textarea through a focus refresh on the question screen", async () => {
    const host = await mountStart();
    host.byId("pi-start").fire("click");
    await until(() => host.byId("pi-text"));
    const ta = host.byId("pi-text");
    ta.value = "half an answ";
    ta.fire("input");
    registered.onFocus(); await settle();
    expect(host.byId("pi-text")).toBe(ta);
    expect(ta.value).toBe("half an answ");
  });
});

// FU-477: Repos > Refresh from GitHub adds repos while this window is behind it. The picker hears the shell's repo events and re-reads, without a reload or a focus.
describe("project-interview repo picker follows the repo list (FU-477)", () => {
  beforeEach(() => { calls.length = 0; live = []; refusal = null; document.activeElement = null; repoList = [{ id: "r1", full_name: "acme/api" }]; for (const k of Object.keys(handlers)) delete handlers[k]; refreshHandlers = []; });
  const options = (host) => host.byId("pi-repo").find((e) => e.tag === "option").map((o) => o.attrs.value || o.value);

  it("adds the new repos to the picker when repos.changed arrives, and again for installation.changed and the shell's refresh", async () => {
    const host = await mountStart();
    expect(options(host)).toContain("r1");
    expect(options(host)).not.toContain("r2");
    repoList = [{ id: "r1", full_name: "acme/api" }, { id: "r2", full_name: "acme/new-one" }];
    for (const f of handlers["repos.changed"]) f();
    await until(() => options(host).includes("r2"));
    repoList = [...repoList, { id: "r3", full_name: "acme/third" }];
    for (const f of handlers["installation.changed"]) f();
    await until(() => options(host).includes("r3"));
    repoList = [...repoList, { id: "r4", full_name: "acme/fourth" }];
    for (const f of refreshHandlers) f();
    await until(() => options(host).includes("r4"));
  });

  it("never redraws under a focused select, and stops listening when the window closes", async () => {
    const host = await mountStart();
    document.activeElement = host.byId("pi-repo");
    repoList = [{ id: "r1", full_name: "acme/api" }, { id: "r2", full_name: "acme/new-one" }];
    for (const f of handlers["repos.changed"]) f();
    await settle();
    expect(options(host)).not.toContain("r2");
    document.activeElement = null;
    registered.onClose();
    expect(handlers["repos.changed"]).toEqual([]);
    expect(handlers["installation.changed"]).toEqual([]);
    expect(refreshHandlers).toEqual([]);
  });
});

describe("project-interview preview", () => {
  beforeEach(() => { calls.length = 0; live = []; document.activeElement = null; });

  it("draws the server's document beside the question, and a section's Edit re-opens that section's first question", async () => {
    const host = await mountStart();
    host.byId("pi-start").fire("click");
    await until(() => host.byId("pi-doc"));
    expect(calls.some((c) => c.method === "GET" && c.path === "/api/v1/interview-sessions/s1/prd")).toBe(true);
    expect(host.find((e) => e.tag === "h4")[0].children[0].text).toBe("Goals");
    expect(host.byId("pi-tab-preview")).toBeTruthy();
    host.byId("pi-edit-a").fire("click");
    await until(() => calls.some((c) => c.path === "/api/v1/interview-sessions/s1/question?question_id=q1"));
    await until(() => host.byId("pi-edit-done"));
  });
});

// D#291 FU-383: Start from the repo picker asks the server what the repository is; the app never decides from its list.
const CODES = ["plan_has_draft", "setup_past_plan", "project_not_new", "project_placed", "another_setup_live", "forbidden", "no_eligible_machine", "machine_not_eligible", "engine_quantity", "repo_visibility_unknown", "account_not_active"];
const BUTTONS = { project_placed: "Open Repos", plan_has_draft: "Open the plan review", setup_past_plan: "Open Onboarding", another_setup_live: "Open Onboarding", no_eligible_machine: "Open Runners", machine_not_eligible: "Open Runners", engine_quantity: "Open Budget & billing" };
describe("newProjectStartView (FU-383)", () => {
  it("maps every code the route can refuse with to words and, where there is a way on, one button; no placeholder text", () => {
    for (const code of CODES) {
      const v = newProjectStartView({ code, message: "Finish or remove acme/other first." });
      expect(v.words, code).toMatch(/\S/);
      expect(v.words, code).not.toMatch(/\b(null|undefined|nan)\b/i);
      expect(v.button && v.button.label, code).toBe(BUTTONS[code] || null);
    }
    expect(newProjectStartView({ code: "another_setup_live", message: "Finish or remove acme/other first." }).words).toContain("acme/other");
    expect(newProjectStartView({ code: "another_setup_live", message: null }).words).not.toMatch(/null|undefined/);
    expect(newProjectStartView({ code: "interview_unconfigured" })).toEqual({ words: "The project interview is not set up here yet.", button: null });
  });

  it("calls the new route with the interview and no setup, and shows a refusal in words with its button, without opening an interview", async () => {
    refusal = Object.assign(new Error("x"), { code: "plan_has_draft", status: 409 });
    const host = await mountStart();
    host.byId("pi-start").fire("click");
    await until(() => host.byId("pi-fix"));
    const post = calls.find((c) => c.method === "POST");
    expect(post).toEqual({ method: "POST", path: "/api/v1/repos/r1/new-project-interview", body: { manifest_id: "m1", manifest_version: 1 } });
    expect(host.byId("pi-error").children[0].text).toMatch(/already has a plan draft/);
    expect(host.byId("pi-fix").children[0].text).toBe("Open the plan review");
    expect(host.byId("pi-prompt")).toBeUndefined();
    expect(host.byId("pi-new-hint").textContent).toBe("Start a new project in acme/api");
  });

  it("opens the interview the server names when Start answers interview_exists", async () => {
    refusal = Object.assign(new Error("x"), { code: "interview_exists", status: 409, sessionId: "s1" });
    const host = await mountStart();
    host.byId("pi-start").fire("click");
    await until(() => calls.some((c) => c.method === "GET" && c.path === "/api/v1/interview-sessions/s1"));
  });
});

describe("the onboarding launch handler (FU-383)", () => {
  it("re-reads the track when the interview hands over a setup, and passes the setup on from the finished screen", () => {
    const onb = read("apps/onboarding/onboarding-app.js");
    expect(onb).toMatch(/launch\(arg\) \{[^}]*typeof arg\.setup_id === "string"\) load\(\)/);
    expect(read("apps/project-interview/project-interview-app.js")).toMatch(/repo_id: st\.session\.repo_id, \.\.\.\(st\.session\.setup_id \? \{ setup_id: st\.session\.setup_id \} : \{\}\)/);
  });
});

describe("project-interview start refusal", () => {
  beforeEach(() => { calls.length = 0; live = []; document.activeElement = null; });

  it("shows the refusal beside the Start button, with its way forward, and marks the dock while it is on screen", async () => {
    refusal = Object.assign(new Error("full"), { code: "no_eligible_machine" });
    const badges = [];
    window.FULCTaskbar = { setAppBadge: (id, text) => badges.push([id, text]) };
    const host = await mountStart();
    host.byId("pi-start").fire("click");
    await until(() => host.byId("pi-start-refusal"));
    expect(host.byId("pi-start-refusal").children.map((c) => c.text).join("")).toBe("Every machine is full or offline. Add a machine, or free one up.");
    expect(host.byId("pi-start-fix")).toBeTruthy();
    expect(badges.at(-1)).toEqual(["project-interview", "!"]);
    refusal = null;
    host.byId("pi-start").fire("click");
    await until(() => host.byId("pi-prompt"));
    expect(badges.at(-1)).toEqual(["project-interview", ""]);
    delete window.FULCTaskbar;
  });
});

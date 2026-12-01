// D#291 PI-6c: the suggestions panel of the Project interview app, run against a small stand-in for the DOM calls the app makes (there is no jsdom in this package).
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = [];
// What the next signals read answers with, and the write answers; each test sets them.
const fake = { signals: null, signalsHold: null, accept: null, rev: 1, answers: {} };
const QS = [
  { section_id: "a", question_id: "q1", heading: "Goals", prompt: "What is it for?", required: true, position: 1, total: 2 },
  { section_id: "a", question_id: "q2", heading: "Goals", prompt: "Who is it for?", required: true, position: 2, total: 2 },
];
const questionBody = (id) => {
  const q = QS.find((x) => x.question_id === id) || QS[0];
  return { rev: fake.rev, status: "active", unanswered_required: ["a"], followups: [], question: q };
};
vi.mock("../apps/_lib/api.js", () => ({
  api: async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === "/api/v1/interview-manifests") return { manifests: [{ id: "m1", version: 1, title: "Plan a project" }] };
    if (path === "/api/v1/repos") return { data: [{ id: "r1", full_name: "acme/api" }] };
    if (path.startsWith("/api/v1/interview-sessions?")) return { sessions: [] };
    if (method === "POST" && path === "/api/v1/interview-sessions") return { id: "s1", rev: fake.rev, answers: fake.answers };
    if (method === "POST" && path === "/api/v1/repos/r1/new-project-interview") return { setup_id: "u1", session: { id: "s1", rev: fake.rev, answers: fake.answers, setup_id: "u1", repo_id: "r1" } };
    if (path.startsWith("/api/v1/interview-sessions/s1/question")) return questionBody(new URL("http://x" + path).searchParams.get("question_id"));
    if (path === "/api/v1/interview-sessions/s1/prd") return { session_id: "s1", rev: fake.rev, status: "active", markdown: "## Goals\n\n_Not answered._\n", title: "Plan", unanswered_required: ["a"], finish_ready: false, sections: [{ section_id: "a", heading: "Goals", required: true, question_ids: ["q1", "q2"] }] };
    if (method === "POST" && path === "/api/v1/interview-sessions/s1/signals") {
      if (fake.signalsHold) await fake.signalsHold;
      const r = fake.signals;
      if (r instanceof Error) throw r;
      return r;
    }
    if (method === "POST" && path === "/api/v1/interview-sessions/s1/signals/accept") {
      if (fake.accept instanceof Error) throw fake.accept;
      fake.rev += 1;
      return { id: "s1", rev: fake.rev, answers: { a: { q1: { status: "answered", text: "stored text for " + body.suggestion_id } } } };
    }
    if (method === "POST" && path === "/api/v1/interview-sessions/s1/clear") { fake.rev += 1; return { id: "s1", rev: fake.rev, answers: {} }; }
    if (path === "/api/v1/interview-sessions/s1") return { id: "s1", rev: fake.rev, answers: {} };
    throw new Error("unexpected " + method + " " + path);
  },
}));

class FakeNode {}
class FakeText extends FakeNode { constructor(t) { super(); this.text = t; } }
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.className = ""; this.value = ""; this.disabled = false; this.hidden = false; this.tagName = tag.toUpperCase(); }
  appendChild(c) { this.children.push(c); return c; }
  replaceChildren(...n) { this.children = n.map((x) => (x instanceof FakeNode ? x : new FakeText(String(x)))); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  fire(t, ev = {}) { for (const f of this.listeners[t] || []) f({ target: this, ...ev }); }
  contains(n) { return n === this || this.children.some((c) => c instanceof FakeEl && c.contains(n)); }
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) if (c instanceof FakeEl) c.find(pred, out); return out; }
  byId(id) { return this.find((e) => e.attrs["data-testid"] === id)[0]; }
  all(id) { return this.find((e) => e.attrs["data-testid"] === id); }
  /** Every text node below, joined: what a person would read. */
  get text() { return this.children.map((c) => (c instanceof FakeEl ? c.text : c.text)).join(""); }
}
let registered = null;
globalThis.Node = FakeNode;
globalThis.document = { createElement: (t) => new FakeEl(t), createTextNode: (t) => new FakeText(t), activeElement: null };
globalThis.window = { location: { search: "" }, FULC: { register: (spec) => { registered = spec; } }, addEventListener: () => {}, removeEventListener: () => {} };
await import("../apps/project-interview/project-interview-app.js");

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn) { for (let i = 0; i < 200; i++) { if (fn()) return; await tick(); } throw new Error("timed out"); }

async function toQuestion() {
  const host = new FakeEl("div");
  registered.onOpen({ contentEl: host, launchArg: undefined });
  await until(() => host.byId("pi-repo"));
  const sel = host.byId("pi-repo"); sel.value = "r1"; sel.fire("change");
  host.byId("pi-start").fire("click");
  await until(() => host.byId("pi-text"));
  return host;
}
const inferred = (suggestions) => ({ outcome: "inferred", reason: null, note: null, facts: [], suggestions });
const sg = (o) => ({ id: "facts:default", kind: "facts", section_id: "a", question_id: "q1", text: "It is a TypeScript project.", source: "repo_signal", ...o });
const signalCalls = () => calls.filter((c) => c.path.endsWith("/signals"));

describe("project-interview suggestions panel", () => {
  beforeEach(() => { calls.length = 0; fake.signals = inferred([]); fake.signalsHold = null; fake.accept = null; fake.rev = 1; fake.answers = {}; document.activeElement = null; });

  it("asks the signals route for the person's own session, naming the question on screen as both targets", async () => {
    const host = await toQuestion();
    await until(() => signalCalls().length === 1);
    expect(signalCalls()[0]).toEqual({ method: "POST", path: "/api/v1/interview-sessions/s1/signals", body: { facts_target: { section_id: "a", question_id: "q1" }, readme_target: { section_id: "a", question_id: "q1" } } });
    expect(host.byId("pi-sugg")).toBeTruthy();
  });

  it("says it is loading while the read is out, with an accessible name and busy state", async () => {
    let release;
    fake.signalsHold = new Promise((r) => { release = r; });
    const host = await toQuestion();
    expect(host.byId("pi-sugg-loading").text).toBe("Looking at your repository…");
    const panel = host.byId("pi-sugg");
    expect(panel.attrs.role).toBe("region");
    expect(panel.attrs["aria-labelledby"]).toBe("pi-sugg-title");
    expect(panel.attrs["aria-busy"]).toBe("true");
    expect(host.find((e) => e.attrs.id === "pi-sugg-title")[0].text).toBe("Suggestions from your repository");
    release();
    await until(() => host.byId("pi-sugg-empty"));
    expect(panel.attrs["aria-busy"]).toBe("false");
  });

  it("shows an empty state when the repository suggests nothing for this question", async () => {
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-empty"));
    expect(host.byId("pi-sugg-empty").text).toMatch(/Nothing in your repository/);
    expect(host.byId("pi-sugg-list")).toBeUndefined();
  });

  it("drops a suggestion that names another question, rather than offer it here", async () => {
    fake.signals = inferred([sg({ question_id: "q2" })]);
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-empty"));
  });

  it("lists each suggestion with its source and an Accept button named for it", async () => {
    fake.signals = inferred([sg({}), sg({ kind: "readme", text: "A tool for planning." })]);
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-list"));
    expect(host.all("pi-sugg-text").map((e) => e.text)).toEqual(["It is a TypeScript project.", "A tool for planning."]);
    const accepts = [host.byId("pi-sugg-accept-0"), host.byId("pi-sugg-accept-1")];
    expect(accepts.map((b) => b.tag)).toEqual(["button", "button"]);
    expect(accepts.map((b) => b.attrs["aria-label"])).toEqual(["Use this suggestion as my answer: Facts from your repository", "Use this suggestion as my answer: From your README"]);
    for (const b of accepts) expect(b.attrs.type).toBe("button"); // a native button: reachable and operable by keyboard
  });

  it("renders markup in a suggestion as literal text, never as elements", async () => {
    const evil = '<img src=x onerror="alert(1)"><script>alert(2)</script> **bold** [link](javascript:alert(3))';
    fake.signals = inferred([sg({ text: evil })]);
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-list"));
    const node = host.byId("pi-sugg-text");
    expect(node.children).toHaveLength(1);
    expect(node.children[0]).toBeInstanceOf(FakeText);
    expect(node.children[0].text).toBe(evil);
    expect(host.find((e) => ["img", "script", "a"].includes(e.tag))).toHaveLength(0);
  });

  it("Accept posts exactly {rev, section_id, question_id, suggestion_id} to the accept route, with the id and never the text and moves on to the next question", async () => {
    fake.signals = inferred([sg({ id: "facts:abc123", text: "Edited by nobody." })]);
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-accept-0"));
    host.byId("pi-sugg-accept-0").fire("click");
    await until(() => calls.some((c) => c.path === "/api/v1/interview-sessions/s1/signals/accept"));
    const post = calls.find((c) => c.path === "/api/v1/interview-sessions/s1/signals/accept");
    expect(post.method).toBe("POST");
    expect(post.body).toEqual({ rev: 1, section_id: "a", question_id: "q1", suggestion_id: "facts:abc123" });
    expect(Object.keys(post.body).sort()).toEqual(["question_id", "rev", "section_id", "suggestion_id"]);
    expect(JSON.stringify(post.body)).not.toContain("Edited by nobody.");
    await until(() => signalCalls().length === 2); // the next question gets its own read
  });

  it("a rev conflict is answered in words, keeps the typed draft and offers Reload, as any other write does", async () => {
    fake.signals = inferred([sg({})]);
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-accept-0"));
    const ta = host.byId("pi-text"); ta.value = "half"; ta.fire("input");
    const stale = Object.assign(new Error("SERVER WORDS"), { code: "stale_rev", status: 409 });
    fake.accept = stale;
    host.byId("pi-sugg-accept-0").fire("click");
    await until(() => host.byId("pi-reload"));
    expect(host.byId("pi-error").text).toMatch(/changed somewhere else/);
    expect(host.byId("pi-text").value).toBe("half");
    expect(host.byId("pi-sugg-accept-0")).toBeTruthy();
  });

  for (const [label, prior] of [["an answer", { status: "answered", text: "old" }], ["a skip", { status: "skipped" }]]) {
    it("accepting over " + label + " is one write at the revision on screen, with no clear first", async () => {
      fake.answers = { a: { q1: prior } };
      fake.signals = inferred([sg({})]);
      const host = await toQuestion();
      await until(() => host.byId("pi-sugg-accept-0"));
      host.byId("pi-sugg-accept-0").fire("click");
      await until(() => calls.some((c) => c.path.endsWith("/signals/accept")));
      const writes = calls.filter((c) => c.method === "POST" && /\/(clear|edit|answer|skip|not-sure|signals\/accept)$/.test(c.path));
      expect(writes.map((c) => [c.path.split("/s1/")[1], c.body.rev])).toEqual([["signals/accept", 1]]);
      expect(writes[0].body).toEqual({ rev: 1, section_id: "a", question_id: "q1", suggestion_id: "facts:default" });
    });
  }

  it("a failed accept makes no earlier write, so the question keeps what it had", async () => {
    fake.answers = { a: { q1: { status: "answered", text: "old" } } };
    fake.signals = inferred([sg({})]);
    fake.accept = new Error("network down");
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-accept-0"));
    host.byId("pi-sugg-accept-0").fire("click");
    await until(() => host.byId("pi-error"));
    expect(calls.filter((c) => c.method === "POST" && c.path.endsWith("/clear"))).toEqual([]);
  });

  it("shows the server's one-line note for a skip, and no list", async () => {
    fake.signals = { outcome: "skipped", reason: "not_connected", note: "This repository is no longer connected, so there are no suggestions from it.", facts: [], suggestions: [] };
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-note"));
    expect(host.byId("pi-sugg-note").text).toBe("This repository is no longer connected, so there are no suggestions from it.");
    expect(host.byId("pi-sugg-list")).toBeUndefined();
  });

  it("shows a skipped note as text, never markup", async () => {
    fake.signals = { outcome: "skipped", reason: "unreadable", note: "<b>x</b>", facts: [], suggestions: [] };
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-note"));
    expect(host.byId("pi-sugg-note").children[0]).toBeInstanceOf(FakeText);
    expect(host.find((e) => e.tag === "b")).toHaveLength(0);
  });

  it("hides the whole panel when the repository is connected to the write App only", async () => {
    fake.signals = { outcome: "skipped", reason: "write_app_only", note: "This repository is connected with write access only, so we skip suggestions from it.", facts: [], suggestions: [] };
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg").hidden === true);
    expect(host.byId("pi-sugg").children).toHaveLength(0);
    expect(host.byId("pi-sugg-note")).toBeUndefined();
  });

  it("shows an error state in words with Try again, and a retry reads again", async () => {
    fake.signals = Object.assign(new Error("SERVER WORDS"), { code: "interview_unconfigured", status: 503 });
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-error"));
    expect(host.byId("pi-sugg-error").text).toMatch(/not set up here yet/);
    expect(host.find((e) => e.attrs.role === "alert" && e.text.includes("not set up")).length).toBeGreaterThan(0);
    fake.signals = inferred([sg({})]);
    host.byId("pi-sugg-retry").fire("click");
    await until(() => host.byId("pi-sugg-list"));
    expect(signalCalls()).toHaveLength(2);
  });

  it("a failed suggestions read never stops the walk: the question and its buttons stay", async () => {
    fake.signals = new Error("boom");
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-error"));
    expect(host.byId("pi-save")).toBeTruthy();
    expect(host.byId("pi-text")).toBeTruthy();
  });

  it("keeps the textarea node while the read finishes (no redraw under the person's typing)", async () => {
    let release;
    fake.signalsHold = new Promise((r) => { release = r; });
    fake.signals = inferred([sg({})]);
    const host = await toQuestion();
    const ta = host.byId("pi-text");
    ta.value = "typing"; ta.fire("input");
    release();
    await until(() => host.byId("pi-sugg-list"));
    expect(host.byId("pi-text")).toBe(ta);
    expect(ta.value).toBe("typing");
  });

  it("a stale Accept (422 unknown_suggestion) re-fetches the suggestions exactly once", async () => {
    fake.signals = inferred([sg({})]);
    const host = await toQuestion();
    await until(() => host.byId("pi-sugg-accept-0"));
    const before = signalCalls().length;
    fake.accept = Object.assign(new Error("SERVER WORDS"), { code: "unknown_suggestion", status: 422 });
    host.byId("pi-sugg-accept-0").fire("click");
    await until(() => signalCalls().length === before + 1);
    for (let i = 0; i < 20; i++) await tick(); // let any second read show up before judging
    expect(signalCalls()).toHaveLength(before + 1);
    expect(calls.filter((c) => c.path.endsWith("/signals/accept"))).toHaveLength(1);
  });

  for (const err of [
    Object.assign(new Error("SERVER WORDS"), { code: "stale_rev", status: 409 }),
    Object.assign(new Error("SERVER WORDS"), { code: "invalid_body", status: 422 }),
    new Error("network down"),
  ]) {
    it("a failed Accept with " + (err.code || "no code") + " does not re-fetch the suggestions", async () => {
      fake.signals = inferred([sg({})]);
      const host = await toQuestion();
      await until(() => host.byId("pi-sugg-accept-0"));
      const before = signalCalls().length;
      fake.accept = err;
      host.byId("pi-sugg-accept-0").fire("click");
      await until(() => host.byId("pi-error"));
      for (let i = 0; i < 20; i++) await tick();
      expect(signalCalls()).toHaveLength(before);
    });
  }

  it("source keeps text-only rendering and no web storage for the panel", () => {
    const src = readFileSync(new URL("../apps/project-interview/project-interview-app.js", import.meta.url), "utf8");
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|indexedDB|dangerouslySet/);
  });
});

// apps/workspace/test/apps-engine-command.test.mjs
//
// D#473 FA-06.2: the engine command confirmation (shell/core/apps-engine-command.js) against a small fake DOM, with the Console's real phrase parser.
// The real-Chromium spec is e2e/apps-engine-command.spec.ts.
import { describe, expect, it } from "vitest";
import { APP_COMMAND_KINDS, ARM_MS, COMMAND_SCOPE, COOLDOWN_MS, createEngineCommand, defaultWatchRegain, makeSharedState } from "../shell/core/apps-engine-command.js";
import { mapError } from "../shell/core/apps-bridge-schema.js";
import { parseCommand } from "../apps/team/team-command-bar.js";

const REPO = "22222222-2222-4222-8222-222222222222";
const HASH = "a".repeat(64);
class Node_ {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.handlers = {}; this.textContent = ""; this.className = ""; this.disabled = false; this.focusCount = 0; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(t, f) { this.handlers[t] = f; }
  append(...n) { this.children.push(...n); }
  replaceChildren(...n) { this.children = [...n]; }
  focus() { this.focusCount += 1; }
  walk() { return this.children.flatMap((c) => (typeof c === "string" || !c.walk ? [c] : [c, ...c.walk()])); }
  find(pred) { return this.walk().find((n) => n.tag && pred(n)); }
}
const doc = { createElement: (t) => new Node_(t), createTextNode: (s) => s };
const text = (n) => n.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");

function world(over = {}) {
  const mount = new Node_("div");
  const calls = [];
  const clock = { t: 1_000_000, timers: [] };
  const regain = [];
  const engine = createEngineCommand({
    doc, mount, mapError, parse: parseCommand, state: makeSharedState(),
    loadScopes: async () => [COMMAND_SCOPE], loadRepos: async () => [{ repo_id: REPO, full_name: "acme/widgets" }],
    serverCall: async (c) => { calls.push(c); return { status: 200, body: { result: {} } }; }, uuid: () => "key-1",
    now: () => clock.t,
    setTimer: (fn, ms) => { const t = { fn, at: clock.t + ms }; clock.timers.push(t); return t; },
    clearTimer: (t) => { clock.timers = clock.timers.filter((x) => x !== t); },
    watchRegain: (cb) => { regain.push(cb); return () => {}; },
    ...over,
  });
  const button = (k) => mount.find((n) => n.attrs["data-confirm-action"] === k);
  /** Moves the clock and fires the timers that fell due. */
  const advance = (ms) => { clock.t += ms; for (const t of [...clock.timers]) if (t.at <= clock.t) { clock.timers = clock.timers.filter((x) => x !== t); t.fn(); } };
  const decisions = () => calls.map((c) => c.decision);
  const sends = () => calls.filter((c) => c.decision === "send");
  return { engine, mount, calls, sends, decisions, button, advance, regain, settle: () => new Promise((r) => setTimeout(r, 0)) };
}
const good = { repo_id: REPO, text: "pause" };
/** A card, armed: the arming delay has passed. */
async function armed(w, args = good) {
  const p = w.engine.run("i", args, HASH);
  await w.settle();
  w.advance(ARM_MS);
  return p;
}

describe("scope first", () => {
  it("an install without the approved scope gets scope_not_approved, and no card is drawn", async () => {
    const w = world({ loadScopes: async () => ["engine:timeline:read", "engine:repos:read"] });
    expect(await w.engine.run("i", good)).toEqual({ ok: false, code: "scope_not_approved" });
    expect(w.mount.children).toEqual([]);
    expect(w.calls).toEqual([]);
  });
  it("an unreadable scope list is a refusal, never a card", async () => {
    const w = world({ loadScopes: async () => { throw new Error("down"); } });
    expect(await w.engine.run("i", good)).toEqual({ ok: false, code: "internal" });
    expect(w.mount.children).toEqual([]);
  });
  it("the scope is read again at the click: a revoke while the card is open sends nothing and closes the card", async () => {
    let scopes = [COMMAND_SCOPE];
    const w = world({ loadScopes: async () => scopes });
    const p = armed(w);
    await w.settle();
    scopes = [];
    w.button("send").handlers.click();
    expect(await p).toEqual({ ok: false, code: "scope_not_approved" });
    expect(w.sends()).toEqual([]);
    expect(w.mount.children).toEqual([]);
  });
});

describe("what the card says comes from the shell", () => {
  it.each([
    ["extra key", { ...good, kind: "stop_agent" }], ["no text", { repo_id: REPO }], ["repo id not a uuid", { ...good, repo_id: "x" }],
    ["text that is not a command", { ...good, text: "delete everything" }], ["text of the wrong type", { ...good, text: 5 }],
  ])("%s is invalid_request and draws nothing", async (_n, args) => {
    const w = world();
    expect(await w.engine.run("i", args)).toEqual({ ok: false, code: "invalid_request" });
    expect(w.mount.children).toEqual([]);
  });
  it("a repo the server's list does not have is not_found", async () => {
    const w = world({ loadRepos: async () => [] });
    expect(await w.engine.run("i", good)).toEqual({ ok: false, code: "not_found" });
  });
  it.each(["approve ask 0123456789abcdef", "decline ask 0123456789abcdef", "defer ask 0123456789abcdef"])("%s (an approval sentence) is op_not_allowed: no card, no server call", async (phrase) => {
    const w = world();
    expect(await w.engine.run("i", { repo_id: REPO, text: phrase })).toEqual({ ok: false, code: "op_not_allowed" });
    expect(w.mount.children).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(APP_COMMAND_KINDS).not.toContain("answer_ask");
  });
  it("the card names the repo from the list and words the command with the Console's own sentence", async () => {
    const w = world();
    const p = w.engine.run("i", { repo_id: REPO, text: "stop agent a1_b-2" });
    await w.settle();
    expect(w.mount.find((n) => "data-confirm-repo" in n.attrs).textContent).toBe("Project: acme/widgets");
    expect(text(w.mount.find((n) => "data-confirm-command" in n.attrs))).toContain("Stop the agent ");
    w.button("cancel").handlers.click();
    await p;
  });
});

describe("the server's checks come first and the click goes through the server", () => {
  it("a refusal of the check (a paused workspace, an old version, a rate limit) draws no card", async () => {
    const w = world({ serverCall: async () => ({ status: 403, body: { error: { code: "workspace_paused" } } }) });
    expect(await w.engine.run("i", good)).toEqual({ ok: false, code: "workspace_paused" });
    expect(w.mount.children).toEqual([]);
  });
  it("check, then send: both name the install's bundle, the repo and the command as the shell parsed them", async () => {
    const w = world();
    const p = armed(w);
    await w.settle();
    w.button("send").handlers.click();
    expect(await p).toEqual({ ok: true, result: { state: "sent" } });
    expect(w.decisions()).toEqual(["check", "send"]);
    expect(w.sends()).toEqual([{ installId: "i", bundleSha256: HASH, decision: "send", repoId: REPO, kind: "pause_loop", args: {}, key: "key-1" }]);
  });
  it("a cancel is recorded as a decline", async () => {
    const w = world();
    const p = w.engine.run("i", good, HASH);
    await w.settle();
    w.button("cancel").handlers.click();
    expect(await p).toEqual({ ok: false, code: "declined" });
    expect(w.decisions()).toEqual(["check", "decline"]);
  });
});

describe("only the click sends", () => {
  it("cancel sends nothing and answers declined", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    w.button("cancel").handlers.click();
    expect(await p).toEqual({ ok: false, code: "declined" });
    expect(w.sends()).toEqual([]);
    expect(w.mount.children).toEqual([]);
  });
  it("an auto-send without a click: a card left alone, however long, sends nothing and stays open", async () => {
    const w = world();
    let settled = false;
    const p = w.engine.run("i", good).then((r) => { settled = true; return r; });
    await w.settle();
    for (let i = 0; i < 20; i++) { w.advance(ARM_MS); await w.settle(); }
    expect(w.sends()).toEqual([]);
    expect(settled).toBe(false);
    expect(w.button("send").disabled).toBe(false);
    w.button("cancel").handlers.click();
    await p;
  });
  it("ten calls without a click draw one card and send nothing; one click, even twice, sends one command", async () => {
    const w = world();
    const first = armed(w);
    await w.settle();
    const rest = await Promise.all(Array.from({ length: 9 }, () => w.engine.run("i", good)));
    expect(rest.every((r) => r.ok === false && r.code === "rate_limited")).toBe(true);
    expect(w.sends()).toEqual([]);
    w.button("send").handlers.click();
    w.button("send").handlers.click();
    expect(await first).toEqual({ ok: true, result: { state: "sent" } });
    expect(w.sends()).toHaveLength(1);
  });
  it("two windows of one install share the one card", async () => {
    const state = makeSharedState();
    const a = world({ state });
    const b = world({ state });
    const first = a.engine.run("i", good);
    await a.settle();
    expect(await b.engine.run("i", good)).toEqual({ ok: false, code: "rate_limited" });
    a.button("cancel").handlers.click();
    await first;
  });
  it("a refusal from the route is mapped to the closed table, and a window that goes away drops the card without sending", async () => {
    const w = world({ serverCall: async (c) => (c.decision === "send" ? { status: 409, body: { error: { code: "operate_off" } } } : { status: 200, body: {} }) });
    const p = armed(w);
    await w.settle();
    w.button("send").handlers.click();
    expect(await p).toEqual({ ok: false, code: "invalid_request" });
    const gone = world();
    const q = gone.engine.run("i", good);
    await gone.settle();
    gone.engine.cancelOpen();
    expect(await q).toEqual({ ok: false, code: "declined" });
    expect(gone.sends()).toEqual([]);
  });
});

describe("the arming delay", () => {
  it("Send is disabled when the card appears, and a click before ARM_MS sends nothing", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    expect(w.button("send").disabled).toBe(true);
    expect(w.button("send").attrs["data-armed"]).toBe("false");
    w.button("send").handlers.click();
    w.advance(ARM_MS - 1);
    w.button("send").handlers.click();
    await w.settle();
    expect(w.sends()).toEqual([]);
    w.advance(1);
    expect(w.button("send").disabled).toBe(false);
    expect(w.button("send").attrs["data-armed"]).toBe("true");
    w.button("cancel").handlers.click();
    await p;
  });
  it("regaining visibility or focus starts the delay again", async () => {
    const w = world();
    const p = armed(w);
    await w.settle();
    expect(w.button("send").disabled).toBe(false);
    w.regain[0]();
    expect(w.button("send").disabled).toBe(true);
    w.button("send").handlers.click();
    w.advance(ARM_MS - 1);
    expect(w.button("send").disabled).toBe(true);
    w.advance(1);
    expect(w.button("send").disabled).toBe(false);
    w.button("cancel").handlers.click();
    await p;
  });
  it("a click whose pointerdown came before the button was armed is ignored; one pressed after arming works", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    const send = w.button("send");
    send.handlers.pointerdown();
    w.advance(ARM_MS);
    send.handlers.click({ detail: 1, isTrusted: true });
    await w.settle();
    expect(w.sends()).toEqual([]);
    send.handlers.pointerdown();
    send.handlers.click({ detail: 1, isTrusted: true });
    expect(await p).toEqual({ ok: true, result: { state: "sent" } });
  });
  it("keyboard activation follows the same rule: a key pressed before arming does not send when released after", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    const send = w.button("send");
    send.handlers.keydown({ key: " " });
    w.advance(ARM_MS);
    send.handlers.click({ detail: 0, isTrusted: true });
    await w.settle();
    expect(w.sends()).toEqual([]);
    send.handlers.keydown({ key: "Enter" });
    send.handlers.click({ detail: 0, isTrusted: true });
    expect(await p).toEqual({ ok: true, result: { state: "sent" } });
  });
  it("a script-made click (not trusted) never sends", async () => {
    const w = world();
    const p = armed(w);
    await w.settle();
    w.button("send").handlers.click({ detail: 0, isTrusted: false });
    await w.settle();
    expect(w.sends()).toEqual([]);
    w.button("cancel").handlers.click();
    await p;
  });
});

describe("the cooldown after a decline", () => {
  it("the same install gets declined at once, with no card and no server call, for COOLDOWN_MS; then it can ask again", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    w.button("cancel").handlers.click();
    await p;
    const before = w.calls.length;
    for (let i = 0; i < 5; i++) expect(await w.engine.run("i", good)).toEqual({ ok: false, code: "declined" });
    expect(w.mount.children).toEqual([]);
    expect(w.calls).toHaveLength(before);
    w.advance(COOLDOWN_MS - 1);
    expect(await w.engine.run("i", good)).toEqual({ ok: false, code: "declined" });
    w.advance(1);
    const again = w.engine.run("i", good);
    await w.settle();
    expect(w.mount.children).toHaveLength(1);
    w.button("cancel").handlers.click();
    await again;
  });
  it("another install is not held by it", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    w.button("cancel").handlers.click();
    await p;
    const other = w.engine.run("j", good);
    await w.settle();
    expect(w.mount.children).toHaveLength(1);
    w.button("cancel").handlers.click();
    await other;
  });
});

describe("tab order", () => {
  it("Cancel is the last button before the frame (Shift+Tab out of the app lands on it, never on Send) and takes focus when the card opens", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    const row = w.mount.find((n) => n.className === "app-confirm-buttons");
    expect(row.children.map((b) => b.attrs["data-confirm-action"])).toEqual(["send", "cancel"]);
    expect(w.button("cancel").focusCount).toBe(1);
    expect(w.button("send").focusCount).toBe(0);
    w.button("cancel").handlers.click();
    await p;
  });
});

describe("pressing Send while it is disarmed starts the delay again", () => {
  it("a press during the delay restarts it, so clicking every 100 ms for 3 s never arms the button", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    for (let t = 0; t < 3000; t += 100) {
      w.button("send").handlers.pointerdown();
      w.advance(100);
      expect(w.button("send").disabled).toBe(true);
    }
    w.button("send").handlers.click();
    await w.settle();
    expect(w.sends()).toEqual([]);
    w.advance(ARM_MS - 100); // the person stops: the delay runs out ARM_MS after the last press
    expect(w.button("send").disabled).toBe(false);
    w.button("cancel").handlers.click();
    await p;
  });
  it("a press that lands on Send's spot is caught at the card too, because a disabled button may not get the event", async () => {
    const w = world();
    const p = w.engine.run("i", good);
    await w.settle();
    const card = w.mount.children[0];
    w.button("send").getBoundingClientRect = () => ({ left: 10, right: 110, top: 10, bottom: 40 });
    w.advance(ARM_MS - 100);
    card.handlers.pointerdown({ target: card, clientX: 500, clientY: 500 }); // elsewhere on the card: no effect
    w.advance(100);
    expect(w.button("send").disabled).toBe(false);
    w.regain[0](); // disarm again, then press on the spot while disarmed
    w.advance(ARM_MS - 100);
    card.handlers.pointerdown({ target: card, clientX: 50, clientY: 20 });
    w.advance(100);
    expect(w.button("send").disabled).toBe(true);
    w.advance(ARM_MS - 100);
    expect(w.button("send").disabled).toBe(false);
    w.button("cancel").handlers.click();
    await p;
  });
  it("a press on an armed Send does not disarm it", async () => {
    const w = world();
    const p = armed(w);
    await w.settle();
    w.button("send").handlers.pointerdown();
    expect(w.button("send").disabled).toBe(false);
    w.button("send").handlers.click({ detail: 1 });
    expect(await p).toEqual({ ok: true, result: { state: "sent" } });
    expect(w.sends()).toHaveLength(1);
  });
});

describe("a member is told their role is the reason", () => {
  it("a 403 from the owner list is forbidden_role, not scope_not_approved, and nothing is drawn or sent", async () => {
    const real = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (u) => { urls.push(String(u)); return { status: 403, json: async () => ({ error: { code: "insufficient_role" } }) }; };
    try {
      const w = world({ loadScopes: undefined });
      expect(await w.engine.run("i", good, HASH)).toEqual({ ok: false, code: "forbidden_role" });
      expect(urls).toEqual(["/api/v1/apps"]);
      expect(w.mount.children).toEqual([]);
      expect(w.calls).toEqual([]);
    } finally { globalThis.fetch = real; }
  });
  it("the same refusal at the click closes the card and sends nothing", async () => {
    let reads = 0;
    const w = world({ loadScopes: async () => { if (++reads > 1) throw Object.assign(new Error("x"), { code: "forbidden_role" }); return [COMMAND_SCOPE]; } });
    const p = armed(w);
    await w.settle();
    w.button("send").handlers.click();
    expect(await p).toEqual({ ok: false, code: "forbidden_role" });
    expect(w.sends()).toEqual([]);
  });
});

describe("the regain watcher: only a real regain starts the delay", () => {
  function page(over = {}) {
    const listeners = { doc: {}, win: {} };
    const timers = [];
    const polls = [];
    const d = {
      visibilityState: "visible", activeElement: { tagName: "BODY" }, hasFocus: () => true,
      addEventListener: (t, f) => { listeners.doc[t] = f; }, removeEventListener: (t) => { delete listeners.doc[t]; },
      defaultView: { addEventListener: (t, f) => { listeners.win[t] = f; }, removeEventListener: (t) => { delete listeners.win[t]; } },
      ...over,
    };
    let regains = 0;
    const stop = defaultWatchRegain(d, () => { regains += 1; }, (fn) => { timers.push(fn); return timers.length; }, (id) => { timers[id - 1] = null; },
      (fn, ms) => { polls.push({ fn, ms, live: true }); return polls.length; }, (id) => { polls[id - 1].live = false; });
    const tick = () => { for (const p of polls) if (p.live) p.fn(); };
    const livePolls = () => polls.filter((p) => p.live).length;
    const flush = () => { for (let i = 0; i < timers.length; i++) { const f = timers[i]; timers[i] = null; if (f) f(); } };
    return { d, listeners, stop, flush, tick, livePolls, polls, regains: () => regains };
  }
  it("visible to hidden to visible counts once; a visibility event that is not a return does not", () => {
    const pg = page();
    pg.listeners.doc.visibilitychange();
    expect(pg.regains()).toBe(0);
    pg.d.visibilityState = "hidden";
    pg.listeners.doc.visibilitychange();
    expect(pg.regains()).toBe(0);
    pg.d.visibilityState = "visible";
    pg.listeners.doc.visibilitychange();
    expect(pg.regains()).toBe(1);
    pg.listeners.doc.visibilitychange();
    expect(pg.regains()).toBe(1);
  });
  it("focus with nothing before it counts (the window got focus back from outside the page)", () => {
    const pg = page();
    pg.listeners.win.focus();
    expect(pg.regains()).toBe(1);
  });
  it("focus coming back from the app's iframe does not count, once, and the next real regain does", () => {
    const pg = page();
    pg.d.activeElement = { tagName: "IFRAME" };
    pg.listeners.win.blur(); // the person clicked into the app: the page itself still has focus
    pg.flush();
    pg.d.activeElement = { tagName: "BUTTON" };
    pg.listeners.win.focus(); // the press on Send brings focus back
    expect(pg.regains()).toBe(0);
    pg.listeners.win.focus(); // a later regain with no blur before it
    expect(pg.regains()).toBe(1);
  });
  it("the whole window losing focus while the app's iframe held it is a real regain when focus returns", () => {
    const pg = page({ hasFocus: () => false });
    pg.d.activeElement = { tagName: "IFRAME" };
    pg.listeners.win.blur();
    pg.flush();
    pg.listeners.win.focus();
    expect(pg.regains()).toBe(1);
  });
  it("a blur with the focus outside any frame is a real regain on return", () => {
    const pg = page();
    pg.listeners.win.blur();
    pg.flush();
    pg.listeners.win.focus();
    expect(pg.regains()).toBe(1);
  });
  it("blur into the app's frame, then the whole window loses focus (no second blur), is a real regain when focus returns", () => {
    let has = true;
    const pg = page({ hasFocus: () => has });
    pg.d.activeElement = { tagName: "IFRAME" };
    pg.listeners.win.blur();
    pg.flush();
    expect(pg.livePolls()).toBe(1);
    expect(pg.polls[0].ms).toBe(200);
    pg.tick(); // still focused: still the skip
    expect(pg.livePolls()).toBe(1);
    has = false; // the browser window is left, the frame holding focus; the shell hears nothing
    pg.tick();
    expect(pg.livePolls()).toBe(0);
    has = true;
    pg.listeners.win.focus();
    expect(pg.regains()).toBe(1);
  });
  it("the plain return from the iframe still does not count, and ends the poll", () => {
    const pg = page();
    pg.d.activeElement = { tagName: "IFRAME" };
    pg.listeners.win.blur();
    pg.flush();
    pg.tick();
    pg.tick();
    pg.listeners.win.focus();
    expect(pg.regains()).toBe(0);
    expect(pg.livePolls()).toBe(0);
  });
  it("stopping while the skip is armed leaves no interval running", () => {
    const pg = page();
    pg.d.activeElement = { tagName: "IFRAME" };
    pg.listeners.win.blur();
    pg.flush();
    expect(pg.livePolls()).toBe(1);
    pg.stop();
    expect(pg.livePolls()).toBe(0);
  });
  it("a second blur replaces the poll rather than stacking one", () => {
    const pg = page();
    pg.d.activeElement = { tagName: "IFRAME" };
    pg.listeners.win.blur();
    pg.flush();
    pg.listeners.win.blur();
    pg.flush();
    expect(pg.livePolls()).toBe(1);
  });
  it("stopping removes every listener", () => {
    const pg = page();
    pg.stop();
    expect(pg.listeners).toEqual({ doc: {}, win: {} });
  });
});

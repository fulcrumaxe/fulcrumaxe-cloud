// apps/workspace/test/team-command-bar.test.mjs
//
// The Console's command bar (apps/team/team-command-bar.js), no DOM: the phrase parser for all seven kinds, unknown and edge input, the halted guard, and the card's life with a fake client.
// The page is in e2e/team-command-bar.spec.ts.
import { describe, expect, it, vi } from "vitest";
import { BAR_WORDS, HALT_OK, MAX_TEXT, blockedWords, clean, createCommandBar, parseCommand, progressOf } from "../apps/team/team-command-bar.js";
import { readCommands } from "../apps/team/team-operate.js";
import { REPO_A, makeFixtures } from "./fixtures/team/fixtures.mjs";

const T0 = Date.parse("2026-12-03T15:00:00.000Z");
const F = makeFixtures(T0);
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };
const text = (p) => p.parts.map((x) => (typeof x === "string" ? x : x.bdi)).join("");
const norm = (over) => readCommands({ commands: [F.command(over)] })[0];
const ASK = "0123456789abcdef";

describe("the phrase parser", () => {
  it.each([
    ["start the day", "start_day", {}], ["Start day.", "start_day", {}], ["pause", "pause_loop", {}], ["Pause the loop", "pause_loop", {}], ["resume the loop", "resume_loop", {}],
    ["approve ask " + ASK, "answer_ask", { ask_id: ASK, choice: "approve" }], ["DECLINE " + ASK.toUpperCase(), "answer_ask", { ask_id: ASK, choice: "decline" }], ["defer ask #" + ASK, "answer_ask", { ask_id: ASK, choice: "defer" }],
    ["set merge standard to level 3", "set_dial", { dial_class: "merge.standard", level: 3, ttl: "for_today" }],
    ["set Standard merges to 5 until I change it", "set_dial", { dial_class: "merge.standard", level: 5, ttl: "none" }],
    ["set deps.bump 1 for today", "set_dial", { dial_class: "deps.bump", level: 1, ttl: "for_today" }],
    ["start an executor on D#12", "request_spawn", { role: "executor", discussion: 12 }], ["request a code reviewer agent for #7", "request_spawn", { role: "code-reviewer", discussion: 7 }],
    ["stop agent a1_b-2", "stop_agent", { agent_id: "a1_b-2" }], ["Stop Agent AbC_9-Z", "stop_agent", { agent_id: "AbC_9-Z" }], // an id keeps its case
  ])("%s -> %s", (phrase, kind, args) => {
    const p = parseCommand(phrase);
    expect(p).toMatchObject({ ok: true, kind, args });
    expect(Object.keys(p.args)).not.toContain("note"); // nothing typed becomes a note
  });
  it("covers all seven kinds, with a card sentence each", () => {
    const ps = ["start the day", "pause", "resume", "approve " + ASK, "set merge.standard to 2", "start an executor on D#1", "stop agent x"].map((s) => parseCommand(s));
    expect(ps.map((p) => p.kind).sort()).toEqual(["answer_ask", "pause_loop", "request_spawn", "resume_loop", "set_dial", "start_day", "stop_agent"]);
    expect(text(ps[3])).toBe("Approve the ask " + ASK + ". No note is sent.");
    expect(text(ps[4])).toBe("Set Standard merges to level 2, for today.");
    expect(text(ps[5])).toBe("Ask the engine to start an executor agent for D#1.");
  });
  it.each([["", "empty"], ["   \n\t ", "empty"], [null, "empty"], [undefined, "empty"], ["a".repeat(MAX_TEXT + 1), "long"], ["hello", "unknown"], ["delete everything", "unknown"], ["<b>pause</b>", "unknown"],
    ["pause the loop and resume it", "unknown"], ["approve ask 123", "unknown"], ["approve ask " + ASK + " with note: ok", "unknown"], ["stop agent", "unknown"], ["stop agent a b", "unknown"], ["stop the day", "unknown"],
    ["set merge standard to 9", "level"], ["set merge standard to 0", "level"], ["set nothing to 3", "unknown"], ["set sandbox.modify to 3", "unknown"], ["start a wizard on D#4", "role"], ["start an executor on D#0", "discussion"],
    ["start an executor on D#99999999999", "discussion"], ["start a __proto__ on D#4", "role"], ["set constructor to 3", "unknown"], ["start a toString on D#4", "role"]])("%j -> %s, sends nothing", (phrase, reason) => {
    expect(parseCommand(phrase)).toEqual({ ok: false, reason });
  });
  it("reads control characters and runs of space as one plain line", () => {
    expect(clean("  pause\u0000\n  the\tloop. ")).toBe("pause the loop");
    expect(parseCommand("pause\u202ethe loop").ok).toBe(true);
  });
});

describe("what a card may be approved for", () => {
  const settings = { canEdit: true, watch: true, operate: true };
  const repo = { id: REPO_A, operate: true, halted: false, haltPending: false };
  it("a halted repo keeps only the three kinds the server still takes", () => {
    const halted = { ...repo, halted: true };
    for (const k of ["start_day", "resume_loop", "request_spawn", "set_dial"]) expect(blockedWords(k, settings, halted)).toBe("The engine is halted.");
    for (const k of HALT_OK) expect(blockedWords(k, settings, halted)).toBe("");
    expect(blockedWords("start_day", settings, repo)).toBe("");
  });
  it("operate off, watch off and a member each give their own sentence", () => {
    expect(blockedWords("pause_loop", { ...settings, operate: false }, repo)).toBe("Operate is off.");
    expect(blockedWords("pause_loop", { ...settings, watch: false }, repo)).toBe("Engine watch is off.");
    expect(blockedWords("pause_loop", { ...settings, canEdit: false }, repo)).toBe(BAR_WORDS.noRights);
  });
});

describe("a card's life", () => {
  const mk = () => {
    const sent = [], listeners = {}, timers = [], clock = { t: T0 };
    let list = [];
    const keys = [], post = { fail: null };
    const call = vi.fn(async (method, path, body, _signal, opts) => {
      if (method === "POST") { keys.push(opts && opts.idempotencyKey); if (post.fail) throw post.fail; sent.push(body); return { command_id: "c" + sent.length, state: "pending", expires_at: F.iso(-540) }; }
      return { commands: list };
    });
    const bar = createCommandBar({ call, now: () => clock.t, setTimer: (fn, ms) => { timers.push([fn, ms]); return timers.length; }, clearTimer: () => {}, uuid: () => "00000000-0000-4000-8000-00000000000" + (keys.length % 10), listen: (n, fn) => { listeners[n] = fn; return () => { delete listeners[n]; }; } });
    bar.show(REPO_A);
    return { bar, call, sent, listeners, timers, clock, keys, post, setList: (l) => { list = l; } };
  };
  it("unknown text shows help and sends nothing", () => {
    const { bar, call } = mk();
    expect(bar.submit("make me a sandwich")).toBe("");
    expect(bar.state.help).toBe("unknown");
    expect(bar.state.cards).toEqual([]);
    expect(call).not.toHaveBeenCalled();
  });
  it("a typed phrase is only a card until Approve; Cancel sends nothing", async () => {
    const { bar, call } = mk();
    const key = bar.submit("pause the loop");
    expect(bar.state.cards[0]).toMatchObject({ phase: "proposed", kind: "pause_loop" });
    bar.cancel(key);
    expect(bar.state.cards[0].phase).toBe("dropped");
    await bar.approve(key, "");
    expect(call).not.toHaveBeenCalled();
  });
  it("Approve posts the commands route once, however often it is pressed, and a locked repo posts nothing", async () => {
    const { bar, call, sent } = mk();
    const key = bar.submit("set merge standard to 3");
    expect(await bar.approve(key, "The engine is halted.")).toBe(false);
    expect(call).not.toHaveBeenCalled();
    await Promise.all([bar.approve(key, ""), bar.approve(key, ""), bar.approve(key, "")]);
    expect(call).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ kind: "set_dial", args: { dial_class: "merge.standard", level: 3, ttl: "for_today" } }]);
    expect(bar.state.cards[0]).toMatchObject({ phase: "waiting", id: "c1" });
  });
  it("follows the command on notices: applied only with the runner's report, refused with its sentence, no timer poll", async () => {
    const { bar, listeners, timers, setList, call, clock } = mk();
    await bar.approve(bar.submit("pause"), "");
    await bar.approve(bar.submit("stop agent a1"), "");
    const armed = timers.length; // each send arms its two one-shot wakes, nothing else
    expect(armed).toBe(4);
    setList([F.command({ id: "c1", state: "applied", acked_at: null }), F.command({ id: "c2", kind: "stop_agent", state: "refused", refusal: "unknown_agent" })]);
    listeners["engine.changed"]({ data: { repo_id: REPO_A, panels: ["log"] } });
    expect(timers).toHaveLength(armed + 1); // one settle, then one read
    expect(call).toHaveBeenCalledTimes(2);
    clock.t += 1000; timers[armed][0](); await flush();
    const by = Object.fromEntries(bar.state.cards.map((c) => [c.id, c]));
    expect(by.c1.phase).toBe("waiting"); // applied with no report from the runner is still delivered
    expect(by.c2).toMatchObject({ phase: "refused", detail: "Refused. That agent is not running." });
    setList([F.command({ id: "c1", state: "applied", acked_at: F.iso(5) })]);
    listeners["engine.changed"]({ data: { repo_id: REPO_A, panels: ["agents"] } });
    clock.t += 11000; timers[timers.length - 1][0](); await flush();
    expect(bar.state.cards.find((c) => c.id === "c1")).toMatchObject({ phase: "applied", detail: BAR_WORDS.applied });
  });
  it("progressOf names each end state in words", () => {
    expect(progressOf(norm({ state: "applied", acked_at: F.iso(1) }), T0).detail).toBe(BAR_WORDS.applied);
    expect(progressOf(norm({ state: "refused", refusal: "halted" }), T0).detail).toBe("Refused. The engine is halted.");
    expect(progressOf(norm({ state: "refused", refusal: "nonsense" }), T0).detail).toBe("Refused. The runner refused it.");
    expect(progressOf(norm({ state: "not_confirmed" }), T0)).toMatchObject({ phase: "not_confirmed" });
    expect(progressOf(norm({ state: "pending", expires_at: F.iso(5) }), T0).phase).toBe("expired");
    expect(progressOf(norm({ state: "delivered" }), T0).phase).toBe("waiting");
  });
  it("reads nothing while no card is waiting, and ignores another repo's notice", async () => {
    const { bar, listeners, timers } = mk();
    listeners["engine.changed"]({ data: { repo_id: REPO_A, panels: ["log"] } });
    expect(timers).toEqual([]);
    await bar.approve(bar.submit("pause"), "");
    listeners["engine.changed"]({ data: { repo_id: "other", panels: ["log"] } });
    expect(timers).toHaveLength(2); // only the send's own two wakes
  });
  it("a timed-out send keeps its card retryable with the same key and never says Not sent", async () => {
    const { bar, keys, post, sent } = mk();
    const key = bar.submit("start an executor on D#5");
    post.fail = Object.assign(new Error("t"), { status: 0, code: "timeout" });
    expect(await bar.approve(key, "")).toBe(false);
    expect(bar.state.cards[0]).toMatchObject({ phase: "unsure", detail: BAR_WORDS.unsure });
    expect(bar.state.cards[0].detail).not.toMatch(/^Not sent/);
    post.fail = Object.assign(new Error("b"), { status: 409, code: "idempotency_in_progress" });
    await bar.approve(key, "");
    expect(bar.state.cards[0].phase).toBe("unsure");
    post.fail = Object.assign(new Error("s"), { status: 503 });
    await bar.approve(key, "");
    expect(bar.state.cards[0].phase).toBe("unsure");
    post.fail = null;
    expect(await bar.approve(key, "")).toBe(true);
    expect(new Set(keys).size).toBe(1); // one key for every try
    expect(keys.length).toBe(4);
    expect(sent).toHaveLength(1);
    expect(bar.state.cards[0]).toMatchObject({ phase: "waiting", idem: "" });
  });
  it("a final 4xx settles the card as failed, and a new card gets its own key", async () => {
    const { bar, keys, post } = mk();
    const key = bar.submit("pause");
    post.fail = Object.assign(new Error("h"), { status: 409, code: "halted" });
    await bar.approve(key, "");
    expect(bar.state.cards[0]).toMatchObject({ phase: "failed", idem: "" });
    expect(bar.state.cards[0].detail).toMatch(/^Not sent\. /);
    expect(await bar.approve(key, "")).toBe(false);
    post.fail = null;
    await bar.approve(bar.submit("pause"), "");
    expect(keys).toHaveLength(2);
  });
  it("a sent card with no notice still reaches Expired, and then Not confirmed, on its two one-shot reads", async () => {
    const { bar, timers, clock, setList } = mk();
    await bar.approve(bar.submit("pause"), "");
    expect(timers.map((t) => t[1])).toEqual([540000 + 1000, 540000 + 900000 + 1000]);
    setList([F.command({ id: "c1", state: "pending", expires_at: F.iso(-540) })]);
    clock.t += 541000; timers[0][0](); await flush();
    expect(bar.state.cards[0].phase).toBe("expired");
    await bar.approve(bar.submit("resume"), "");
    setList([F.command({ id: "c2", kind: "resume_loop", state: "not_confirmed" })]);
    clock.t += 901000; timers[timers.length - 1][0](); await flush();
    expect(bar.state.cards[0].phase).toBe("not_confirmed");
  });
  it("a settled card stays settled when a later list differs, and Cancel on a sent card does nothing", async () => {
    const { bar, listeners, timers, clock, setList, call } = mk();
    const key = bar.submit("pause"); await bar.approve(key, "");
    bar.cancel(key);
    expect(bar.state.cards[0].phase).toBe("waiting"); // never "Cancelled. Nothing was sent." for a sent command
    setList([F.command({ id: "c1", state: "refused", refusal: "halted" })]);
    listeners["engine.changed"]({ data: { repo_id: REPO_A, panels: ["log"] } });
    clock.t += 1000; timers[timers.length - 1][0](); await flush();
    expect(bar.state.cards[0].phase).toBe("refused");
    setList([F.command({ id: "c1", state: "applied", acked_at: F.iso(1) })]);
    timers[0][0](); await flush(); // a late wake finds no waiting card and reads nothing
    expect(bar.state.cards[0].phase).toBe("refused");
    expect(call.mock.calls.filter((c) => c[0] === "GET")).toHaveLength(1);
  });
});

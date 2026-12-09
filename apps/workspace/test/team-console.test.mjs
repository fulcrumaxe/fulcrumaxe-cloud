// apps/workspace/test/team-console.test.mjs
//
// The Console model (apps/team/team-console.js), no DOM: lanes, the fail-closed read, gap and data-age words, and the reads. The page is in e2e/team-console.spec.ts.
import { describe, expect, it } from "vitest";
import { CWORDS, TICK_MS, buildLanes, createConsole, describeConsole, feedRows, readTimeline, timelineUrl } from "../apps/team/team-console.js";
import { PANEL_GATE_MS, SAFETY_MS, UNKNOWN_AFTER_MS } from "../apps/team/team-model.js";
import { REPO_A, REPO_B, makeFixtures } from "./fixtures/team/fixtures.mjs";

const T0 = Date.parse("2026-11-16T15:00:00.000Z");
const F = makeFixtures(T0);
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };
const SID = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const item = (seq, agoS, kind, detail, session_id = SID) => ({ session_id, seq, ts: F.iso(agoS), kind, detail });
const view = (items, over) => describeConsole({ env: readTimeline(F.timeline(items, over)), failed: false }, T0);

describe("the lane model", () => {
  const lanes = buildLanes(readTimeline(F.timeline()).items, T0, true);
  it("makes one lane per agent, newest start first, joining start, link and stop", () => {
    expect(lanes.map((l) => [l.role, l.state, l.verdict, l.pr, l.discussion])).toEqual([["code-reviewer", "running", "", 0, 43], ["executor", "stopped", "pass", 7, 42]]);
    expect([lanes[1].start, lanes[1].stop]).toEqual([F.iso(900), F.iso(300)]);
  });
  it("shows the four token counts as sent, and no figure (never zero) when a stop carried none or half", () => {
    const d = view();
    expect(d.lanes[1].tokenWords).toBe("in 1,200 · out 340 · cache read 9,000 · cache write 150");
    expect(d.lanes[0].tokenWords).toBe(CWORDS.noFigure);
    expect(buildLanes([item(1, 10, "agent_stopped", { agent_id: "a", role: "x", usage: { input: 1 } })], T0, true)[0].tokens).toBeNull();
  });
  it("a stop with no start in the page started earlier; a verdict the table lacks is shown as sent", () => {
    const d = view([item(1, 10, "agent_stopped", { agent_id: "a", role: "executor", verdict: "needs-fix", duration_s: 90 })]);
    expect(d.lanes[0].when).toMatch(/^started earlier · stopped \d\d:\d\d · 1 min$/);
    expect([d.lanes[0].verdictWord, view().lanes[1].verdictWord]).toEqual(["needs-fix", "passed"]);
  });
  it("a lane with no stop is running only while the engine is live and the start under 3 h old, else unknown", () => {
    const start = (agoS) => [item(1, agoS, "agent_started", { spawn_id: "s", role: "executor" })];
    expect([buildLanes(start(60), T0, true)[0].state, buildLanes(start(60), T0, false)[0].state, buildLanes(start(UNKNOWN_AFTER_MS / 1000 + 5), T0, true)[0].state]).toEqual(["running", "unknown", "unknown"]);
  });
});

describe("the events and the words", () => {
  it("draws the other kinds as one sentence each, and leaves agent and tick kinds to the lanes", () => {
    expect(feedRows(F.timelineItems().concat(item(20, 5, "loop_tick", { origin: "x" }))).map((r) => r.text)).toEqual(["PR #7 merged", "Spawn of security-reviewer D#43 blocked: dial_denied"]);
  });
  it("a person's stop on the machine and the resume that lifts it are each a line, the stop with its Why link and the resume without one", () => {
    const rows = feedRows([item(2, 5, "host_resumed", {}), item(1, 10, "host_stopped", { reason: "stopped_by_person" })]);
    expect(rows.map((r) => r.text)).toEqual(["Resumed on the machine", "Engine stopped: stopped_by_person"]);
    expect(rows.map((r) => r.why)).toEqual([null, { group: "host_stopped", code: "stopped_by_person", gate: "" }]);
  });
  it("a verdict or kind named like an Object property is shown as sent or left out, never as a function", () => {
    const d = view([item(3, 4, "constructor", {}), item(2, 5, "__proto__", {}), item(1, 10, "agent_stopped", { agent_id: "a", role: "r", verdict: "constructor" })]);
    expect([d.lanes[0].verdictWord, d.feed]).toEqual(["constructor", []]);
  });
  it("fails closed: a body without the gap list, the missing count, the withheld count or the items is a failed read", () => {
    for (const key of ["gaps", "missing_events", "withheld_events", "items"]) { const raw = F.timeline(); delete raw[key]; expect(readTimeline(raw)).toBeNull(); }
    expect([readTimeline(null), describeConsole({ env: null, failed: true }, T0)]).toEqual([null, { kind: "failed", text: CWORDS.failed }]);
  });
  it("shows a gap banner for missing and for withheld events, and none for a clean read", () => {
    expect(view().gap).toBe("");
    expect(view(undefined, { missing_events: 3, gaps: [{ from_seq: 4, to_seq: 6, before_ts: F.iso(500) }], withheld_events: 2 }).gap).toMatch(/^Events missing since \d\d:\d\d \(3 events\)\. 2 events on this page could not be shown$/);
  });
  it("carries a data age per panel, and the engine's last word when it is stale", () => {
    const d = view();
    expect([d.asOf, d.warn]).toEqual([expect.stringMatching(/^As of \d\d:\d\d \(0 min ago\)$/), ""]);
    expect(view(undefined, { heard_age_s: 1200 }).warn).toBe("last seen 20 min ago");
  });
});

/** Timers and a clock moved by hand, a fake call that counts reads, and the shell's hooks as plain functions. */
function rig({ hidden = false } = {}) {
  let time = T0, id = 0;
  const timers = new Map(), calls = [], hooks = {}, r = { calls, hooks, state: { hidden } };
  Object.assign(r, {
    now: () => time, setTimer: (fn, ms) => { timers.set(++id, { fn, at: time + ms }); return id; }, clearTimer: (i) => timers.delete(i),
    call: async (_m, path) => { calls.push(path); return F.timeline(); },
    async advance(ms) {
      const end = time + ms;
      for (let next; (next = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0]); ) { time = Math.max(time, next[1].at); timers.delete(next[0]); next[1].fn(); await flush(); }
      time = end; await flush();
    },
  });
  r.make = (extra = {}) => createConsole({ call: r.call, now: r.now, setTimer: r.setTimer, clearTimer: r.clearTimer, hidden: () => r.state.hidden, ...extra,
    subscribe: (fn) => { hooks.nudge = fn; return () => delete hooks.nudge; }, listen: (_e, fn) => { hooks.notice = fn; return () => delete hooks.notice; }, visibility: (fn) => { hooks.visible = fn; return () => delete hooks.visible; } });
  r.console = r.make();
  return r;
}
const notice = (repo, panels) => ({ data: { repo_id: repo, ...(panels ? { panels } : {}) } });

describe("the reads", () => {
  it("makes no read until the tab is shown, and none after it is left", async () => {
    const r = rig();
    await r.advance(5 * 60_000);
    r.console.show(REPO_A); await flush();
    expect(r.calls).toEqual([timelineUrl(REPO_A)]);
    r.console.show("");
    await r.advance(10 * 60_000);
    expect([r.calls.length, r.hooks.notice]).toEqual([1, undefined]);
  });
  it("follows a notice with one read; any number inside 10 s make one more read at the gate's end; nothing is read on a timer", async () => {
    const r = rig();
    r.console.show(REPO_A); await flush();
    for (let i = 0; i < 5; i++) { r.hooks.notice(notice(REPO_A, ["agents"])); await r.advance(1500); }
    expect(r.calls.length).toBe(1);
    await r.advance(PANEL_GATE_MS);
    expect(r.calls.length).toBe(2);
    await r.advance(5 * 60_000);
    expect(r.calls.length).toBe(2);
  });
  it("ignores another repo's notice, parts the timeline does not show, and everything while the page is hidden", async () => {
    const r = rig();
    r.console.show(REPO_A); await flush();
    await r.advance(PANEL_GATE_MS);
    r.hooks.notice(notice(REPO_B, ["agents"])); r.hooks.notice(notice(REPO_A, ["plan", "usage"]));
    await r.advance(PANEL_GATE_MS);
    r.state.hidden = true; r.hooks.notice(notice(REPO_A, ["agents"])); r.hooks.nudge("resync");
    await r.advance(PANEL_GATE_MS);
    expect(r.calls.length).toBe(1);
  });
  it("reads a notice naming nothing, a resync at once, and a plain nudge only after the safety interval", async () => {
    const r = rig();
    r.console.show(REPO_A); await flush();
    r.hooks.nudge("tick"); await r.advance(PANEL_GATE_MS + 1000);
    expect(r.calls.length).toBe(1);
    await r.advance(SAFETY_MS); r.hooks.nudge("tick"); await r.advance(PANEL_GATE_MS + 1000);
    r.hooks.nudge("resync"); await flush();
    expect(r.calls.length).toBe(3);
    await r.advance(PANEL_GATE_MS); r.hooks.notice(notice(REPO_A)); await r.advance(PANEL_GATE_MS);
    expect(r.calls.length).toBe(4);
  });
  it("shows the same repo again through the gate, a new repo at once, and a page shown again with one gated read", async () => {
    const r = rig();
    r.console.show(REPO_A); await flush();
    r.console.show(""); r.console.show(REPO_A); await flush();
    expect(r.calls.length).toBe(1);
    await r.advance(PANEL_GATE_MS);
    r.console.show(REPO_B); await flush();
    expect(r.calls[2]).toBe(timelineUrl(REPO_B));
    r.hooks.visible(); await r.advance(PANEL_GATE_MS);
    expect(r.calls.length).toBe(4);
  });
  it("the display clock redraws and reads nothing; a read that fails says so; an answer for a repo since left is dropped", async () => {
    const r = rig();
    let paints = 0, release;
    const c = r.make({ onChange: () => { paints += 1; } });
    c.show(REPO_A); await flush();
    const before = paints;
    await r.advance(TICK_MS * 3);
    expect([paints, r.calls.length]).toEqual([before + 3, 1]);
    c.stop(); await r.advance(TICK_MS * 3);
    expect(paints).toBe(before + 3);
    const slow = r.make({ call: () => new Promise((res) => { release = () => res(F.timeline()); }) });
    slow.show(REPO_A); slow.show(""); release(); await flush();
    expect(slow.state.env).toBeNull();
    const bad = r.make({ call: async () => { throw new Error("server text"); } });
    bad.show(REPO_A); await flush();
    expect([bad.state.failed, describeConsole(bad.state, T0).text]).toEqual([true, CWORDS.failed]);
  });
});

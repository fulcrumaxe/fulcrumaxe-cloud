/**
 * HOST-CONTINUOUS-TURNS. The fixtures are the engine's own output, not shapes made up here:
 *  - `spawn-queue.json` is what `fx_engine.spawn_queue.SpawnQueue` wrote after two `enqueue` calls and one `dequeue` (the engine at the time of writing);
 *  - the `engine-events.jsonl` lines are what `scripts/lib/engine_emit.py` wrote for `agent_started`, `agent_linked`, `ask_raised`, `ask_cleared` and `merge_lane`
 *    (the emitter refuses a line that does not fit `schemas/engine-events.v1.json`, so these are valid by construction).
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPendingWorkReader, hasWork, QUEUE_MAX_BYTES, type PendingWork } from "../../src/engineHost/pendingWork.js";
import { openHostInbox, HOST_INBOX_DIR } from "../../src/engineHost/hostInbox.js";
import { CHAIN_MAX_CONSECUTIVE, CHAIN_MAX_PER_HOUR, createTicker, POLL_MS, type TickEvent, type Ticker } from "../../src/engineHost/ticks.js";
import { renderPrompt } from "../../src/engineHost/prompts.js";

const uid = process.getuid?.() ?? -1;
const MIN = 60_000;
const NOW =Date.parse("2026-12-08T21:20:00.000Z");
const INST = "41d1d988-5172-46b0-83e7-16916ca21cbc";

/** The queue as the engine wrote it: one pending executor item for D#587, one active code-reviewer item for D#588. */
const QUEUE = {
  pending: [{ id: "158965ca", role: "executor", discussion: 587, pr: null, priority: 20, enqueued_at: "2026-12-08T21:17:14+00:00", ttl_seconds: 7200, requested_by: "team-lead", prompt_context: "x", trace_id: "" }],
  active: [{ id: "06364ff0", role: "code-reviewer", discussion: 588, priority: 10, enqueued_at: "2026-12-08T21:17:14+00:00", requested_by: "team-lead", started_at: "2026-12-08T21:17:14+00:00" }],
  completed: [],
  failed: [],
};
const ev = (seq: number, rest: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, ts: "2026-12-08T21:17:19.018Z", engine_instance_id: INST, ...rest });
const STARTED = ev(8, { kind: "agent_started", spawn_id: "toolu_01ABC", role: "executor", discussion: 587, background: true, isolation: "worktree" });
const LINKED = ev(9, { kind: "agent_linked", spawn_id: "toolu_01ABC", agent_id: "a1b2c3d4e5f6a7b8c" });
const STOPPED = ev(10, { kind: "agent_stopped", agent_id: "a1b2c3d4e5f6a7b8c", role: "executor", verdict: "done", credential_mode: "subscription", discussion: 587 });
const ASK_D = ev(4, { kind: "ask_raised", ask_id: "aaaaaaaaaaaaaaaa", ask_kind: "owner_decision", source: "team_log", discussion: 600 });
const ASK_D587 = ev(4, { kind: "ask_raised", ask_id: "cccccccccccccccc", ask_kind: "owner_decision", source: "team_log", discussion: 587 });
const ASK_BUDGET = ev(5, { kind: "ask_raised", ask_id: "bbbbbbbbbbbbbbbb", ask_kind: "budget", source: "team_log" });
const CLEARED_BUDGET = ev(6, { kind: "ask_cleared", ask_id: "bbbbbbbbbbbbbbbb", how: "answered_cloud" });
const CLEARED_587 = ev(6, { kind: "ask_cleared", ask_id: "cccccccccccccccc", how: "answered_cloud" });
const LANE = ev(7, { kind: "merge_lane", pr: 77, discussion: 587, state: "testing" });
const LANE_MERGED = ev(8, { kind: "merge_lane", pr: 77, discussion: 587, state: "merged" });

let dir: string;
let checkout: string;
let state: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "fx-hct1x-"));
  checkout = path.join(dir, "repo");
  state = path.join(dir, "state");
  mkdirSync(path.join(checkout, ".autonomous-team"), { recursive: true });
  mkdirSync(path.join(state, HOST_INBOX_DIR), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(state, "engine-inbox", "done"), { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const putQueue = (q: unknown): void => writeFileSync(path.join(checkout, ".autonomous-team", "spawn-queue.json"), JSON.stringify(q, null, 2), { mode: 0o644 });
const putEvents = (...lines: string[]): void => writeFileSync(path.join(state, "engine-events.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
const read = (now = NOW): PendingWork | undefined => createPendingWorkReader({ stateDir: state, checkout, uid, now: () => now })();

describe("the pending-work reader, on the engine's own file formats", () => {
  it("counts the ready queue and the active queue entries", () => {
    putQueue(QUEUE);
    expect(read()).toMatchObject({ ready: 1, inFlight: 1, lanes: 0, held: 0 });
    expect(hasWork(read()!)).toBe(true);
  });
  it("counts an agent in flight until its linked id is stopped, and an open merge lane until it is merged", () => {
    putEvents(STARTED, LINKED, LANE);
    expect(read()).toMatchObject({ ready: 0, inFlight: 1, lanes: 1 });
    putEvents(STARTED, LINKED, STOPPED, LANE, LANE_MERGED);
    const w = read()!;
    expect(w).toMatchObject({ ready: 0, inFlight: 0, lanes: 0 });
    expect(hasWork(w)).toBe(false);
  });
  it("does not count work an open ask holds, and counts it again once the ask is cleared", () => {
    putQueue(QUEUE);
    putEvents(ASK_D587);
    expect(read()).toMatchObject({ ready: 0, inFlight: 1, held: 1 }); // D#587's item is held, D#588's reviewer is not
    putEvents(ASK_D587, CLEARED_587);
    expect(read()).toMatchObject({ ready: 1, inFlight: 1, held: 0 });
    putEvents(ASK_D);
    expect(read()).toMatchObject({ ready: 1, held: 0 }); // an ask for another Discussion holds nothing here
  });
  it("lets a budget ask with no target hold everything", () => {
    putQueue(QUEUE);
    putEvents(STARTED, LINKED, LANE, ASK_BUDGET);
    const w = read()!;
    expect(hasWork(w)).toBe(false);
    expect(w.held).toBe(4);
    putEvents(STARTED, LINKED, LANE, ASK_BUDGET, CLEARED_BUDGET);
    expect(hasWork(read()!)).toBe(true);
  });
  it("drops a queue item past its ttl and an active one that has run longer than any role may", () => {
    putQueue(QUEUE);
    expect(read(NOW + 3 * 60 * 60_000)).toMatchObject({ ready: 0, inFlight: 0 });
  });
  it("changes its fingerprint when the work changes", () => {
    putQueue(QUEUE);
    const a = read()!.fingerprint;
    putQueue({ ...QUEUE, pending: [] });
    expect(read()!.fingerprint).not.toBe(a);
  });
  const queueFile = (): string => path.join(checkout, ".autonomous-team", "spawn-queue.json");
  const eventsFile = (): string => path.join(state, "engine-events.jsonl");
  it("has no work when the files are missing or the queue is not JSON", () => {
    expect(read()).toMatchObject({ ready: 0, inFlight: 0, lanes: 0 });
    writeFileSync(queueFile(), "{not json", { mode: 0o644 });
    expect(hasWork(read()!)).toBe(false);
  });
  it("does not refuse a group-writable file (umask 002 is normal)", () => {
    putQueue(QUEUE);
    chmodSync(queueFile(), 0o664);
    expect(read()).toMatchObject({ ready: 1 });
  });
  it("answers unknown for a symlinked queue, a symlinked events file and an oversized queue", () => {
    writeFileSync(path.join(dir, "elsewhere.json"), JSON.stringify(QUEUE));
    symlinkSync(path.join(dir, "elsewhere.json"), queueFile());
    expect(read()).toBeUndefined();
    rmSync(queueFile());
    putQueue({ ...QUEUE, pending: [], padding: "x".repeat(QUEUE_MAX_BYTES) });
    expect(read()).toBeUndefined();
    rmSync(queueFile());
    putQueue(QUEUE);
    expect(read()).toMatchObject({ ready: 1 });
    writeFileSync(path.join(dir, "elsewhere.jsonl"), `${ASK_D587}\n`);
    symlinkSync(path.join(dir, "elsewhere.jsonl"), eventsFile());
    expect(read()).toBeUndefined();
  });
  it("keeps an old ask holding its work however much the events file has grown since", () => {
    putQueue(QUEUE);
    const heartbeat = ev(1, { kind: "engine_heartbeat", origin: "host" });
    putEvents(ASK_D587, ...Array.from({ length: 30_000 }, () => heartbeat.padEnd(120, " ")));
    expect(statSync(eventsFile()).size).toBeGreaterThan(3 * 1024 * 1024); // longer than any tail window
    expect(read()).toMatchObject({ ready: 0, held: 1 });
  });
  it("finds an ask in the rotated .1 file, and follows a rotation while running", () => {
    putQueue(QUEUE);
    writeFileSync(`${eventsFile()}.1`, `${ASK_D587}\n`, { mode: 0o600 });
    putEvents(STARTED);
    const reader = createPendingWorkReader({ stateDir: state, checkout, uid, now: () => NOW });
    expect(reader()).toMatchObject({ ready: 0, held: 2 }); // the queued item and the agent, both D#587
    // the engine rotates: the current file (with the clearing line appended) becomes .1 and a new one starts
    appendFileSync(eventsFile(), `${CLEARED_587}\n`);
    renameSync(eventsFile(), `${eventsFile()}.1`);
    writeFileSync(eventsFile(), `${LANE}\n`, { mode: 0o600 });
    expect(reader()).toMatchObject({ ready: 1, lanes: 1 }); // ASK_D587 was in the old .1 and is gone with it; the cleared one is in the new .1
  });
  it("carries an open ask across a rescan: the ask sits in .1, a second rotation overwrites .1, and its work stays held until an ask_cleared arrives", () => {
    putQueue(QUEUE);
    writeFileSync(`${eventsFile()}.1`, `${ASK_D587}\n`, { mode: 0o600 });
    putEvents(LANE);
    const reader = createPendingWorkReader({ stateDir: state, checkout, uid, now: () => NOW });
    expect(reader()).toMatchObject({ ready: 0, held: 2 }); // the queued item and the lane, both D#587
    // second rotation: the current file becomes .1 and the old .1 (with the ask) is gone
    renameSync(eventsFile(), `${eventsFile()}.1`);
    writeFileSync(eventsFile(), `${STARTED}\n`, { mode: 0o600 });
    expect(reader()).toMatchObject({ ready: 0 });
    expect(reader()!.held).toBeGreaterThan(0);
    appendFileSync(eventsFile(), `${CLEARED_587}\n`);
    expect(reader()).toMatchObject({ ready: 1, held: 0 });
  });
  it("drops merged lanes and caps the agents it remembers", () => {
    putQueue({ ...QUEUE, pending: [], active: [] });
    putEvents(LANE, LANE_MERGED);
    expect(read()).toMatchObject({ lanes: 0 });
    putEvents(...Array.from({ length: 2500 }, (_, i) => ev(i, { kind: "agent_started", spawn_id: `toolu_${i}`, role: "executor", background: true, isolation: "worktree" })));
    expect(read()!.inFlight).toBeLessThanOrEqual(2000);
  });
  it("answers unknown when the history cannot be read in full", () => {
    putQueue(QUEUE);
    writeFileSync(`${eventsFile()}.1`, "", { mode: 0o600 });
    chmodSync(`${eventsFile()}.1`, 0o000);
    const asRoot = process.getuid?.() === 0;
    if (!asRoot) expect(read()).toBeUndefined();
  });
});

describe("a turn that ends with work pending starts the next one at once", () => {
  interface W {
    sent: string[];
    events: TickEvent[];
    t: { now: number };
    gate: { v: "halted" | "operate_off" | undefined };
    work: { v: PendingWork | undefined };
    ticker: Ticker;
  }
  let w: W;
  const pending = (fingerprint: string, over: Partial<PendingWork> = {}): PendingWork => ({ ready: 1, inFlight: 0, lanes: 0, held: 0, fingerprint, ...over });
  const make = (chain?: { maxPerHour?: number; maxConsecutive?: number }): W => {
    const world = { sent: [], events: [], t: { now: NOW }, gate: { v: undefined }, work: { v: undefined } } as unknown as W;
    world.ticker = createTicker({
      send: (text) => (world.sent.push(text), true),
      touch: () => true,
      emit: (e) => world.events.push(e),
      now: () => world.t.now,
      after: () => () => undefined,
      settings: () => ({ loopMin: 5 }),
      localClock: () => ({ date: "2026-12-08", hhmm: "10:00" }),
      credentialMode: () => "subscription",
      repoGhId: 4242,
      gate: () => world.gate.v,
      inbox: openHostInbox(state, uid),
      pendingWork: () => world.work.v,
      chain,
    });
    world.ticker.start();
    return world;
  };
  const CONTINUE = renderPrompt("continue");
  const startDay = (): void => void w.ticker.request("start_day");
  const turn = (ok = true): void => w.ticker.onTurn({ ok });

  it("chains the next turn right after a start_day turn that left ready work, instead of waiting 15 minutes", () => {
    w = make();
    w.work.v = pending("q:158965ca");
    startDay();
    expect(w.sent).toEqual([renderPrompt("start_day_scheduled")]);
    turn(); // the turn ends "ready, holding": no time has passed
    expect(w.sent).toEqual([renderPrompt("start_day_scheduled"), CONTINUE]);
    expect(w.events.filter((e) => e.kind === "tick_started").map((e) => e.tick_kind)).toEqual(["start_day", "loop"]); // a chained turn is a loop tick on the wire
    expect(w.ticker.counts().chained).toBe(1);
  });
  it("keeps chaining while the work changes, and stops when a turn leaves it exactly as it was", () => {
    w = make();
    w.work.v = pending("a");
    startDay();
    turn();
    w.work.v = pending("b");
    turn();
    expect(w.sent.length).toBe(3);
    turn(); // the third turn changed nothing
    expect(w.sent.length).toBe(3);
  });
  it("stops at the cap on turns in a row, and at the cap per hour, then goes on once the hour has passed", () => {
    w = make({ maxConsecutive: 100, maxPerHour: 3 });
    startDay();
    for (let i = 0; i < 10; i++) {
      w.work.v = pending(`w${i}`);
      turn();
    }
    expect(w.ticker.counts().chained).toBe(3);
    expect(w.sent.length).toBe(4);
    expect(w.ticker.counts().chainCapped).toBeGreaterThan(0);
    w.t.now += 61 * 60_000;
    startDay();
    w.work.v = pending("later");
    turn();
    expect(w.ticker.counts().chained).toBe(4);
  });
  it("counts a run of chained turns against the in-a-row cap and lets any other tick start a new run", () => {
    w = make({ maxConsecutive: 2, maxPerHour: 100 });
    startDay();
    for (let i = 0; i < 6; i++) {
      w.work.v = pending(`w${i}`);
      turn();
    }
    expect(w.ticker.counts().chained).toBe(2);
    // a timed tick ends the run
    w.t.now += 15 * 60_000;
    w.ticker.poll(); // loop tick due, goes out at once
    expect(w.sent.length).toBe(4);
    w.work.v = pending("x");
    turn();
    expect(w.ticker.counts().chained).toBe(3);
  });
  it("never chains for a running agent alone: an hour of 5-minute loop ticks with one agent in flight and nothing ready sends the loop ticks and no chained turn", () => {
    w = make();
    w.work.v = pending("s:toolu_01ABC", { ready: 0, inFlight: 1 });
    for (let i = 0; i < 12; i++) {
      w.t.now += 5 * MIN;
      w.ticker.poll();
      turn();
    }
    expect(w.ticker.counts().chained).toBe(0);
    expect(w.sent).toEqual(Array.from({ length: 12 }, () => renderPrompt("loop")));
  });
  it("keeps 'nothing changed' across ordinary ticks: ready work left as it was after a chained turn does not chain again after the next loop tick", () => {
    w = make();
    w.work.v = pending("q:158965ca");
    startDay();
    turn(); // chained once
    turn(); // the chained turn changed nothing: no second chain
    expect(w.ticker.counts().chained).toBe(1);
    w.t.now += 5 * MIN;
    w.ticker.poll(); // a loop tick goes out
    turn();
    expect(w.ticker.counts().chained).toBe(1);
    w.work.v = pending("q:158965ca,q:2"); // something new is ready
    w.t.now += 5 * MIN;
    w.ticker.poll();
    turn();
    expect(w.ticker.counts().chained).toBe(2);
  });
  it("uses the documented default caps", () => {
    expect([CHAIN_MAX_PER_HOUR, CHAIN_MAX_CONSECUTIVE]).toEqual([12, 6]);
  });
  it("does not chain when the engine is idle, or when the state cannot be read", () => {
    w = make();
    startDay();
    w.work.v = pending("", { ready: 0 });
    turn();
    expect(w.sent.length).toBe(1);
    startDay();
    w.work.v = undefined;
    turn();
    expect(w.sent.length).toBe(2);
    expect(w.ticker.counts().chained).toBe(0);
  });
  it("does not chain work that waits on an ask, and chains again after the ask is answered", () => {
    w = make();
    startDay();
    w.work.v = pending("", { ready: 0, held: 2 }); // everything pending is held by an ask
    turn();
    expect(w.sent.length).toBe(1);
    // the owner answers: the answer turn is sent as a command, and what it freed is picked up when it ends
    startDay();
    w.work.v = pending("q:158965ca"); // the ask was cleared, the item is ready
    turn();
    expect(w.sent.at(-1)).toBe(CONTINUE);
  });
  it("does not chain after a failed turn, or while halted", () => {
    w = make();
    w.work.v = pending("a");
    startDay();
    turn(false);
    expect(w.sent.length).toBe(1);
    startDay();
    w.gate.v = "halted";
    turn();
    expect(w.sent.length).toBe(2);
    expect(w.ticker.counts().chained).toBe(0);
    expect(POLL_MS).toBeGreaterThan(0);
  });
  it("never chains without a reader", () => {
    w = make();
    const bare = createTicker({ send: (t) => (w.sent.push(t), true), touch: () => true, emit: () => undefined, now: () => w.t.now, after: () => () => undefined, settings: () => ({}), localClock: () => ({ date: "2026-12-08", hhmm: "10:00" }), credentialMode: () => "subscription", repoGhId: 4242, gate: () => undefined, inbox: openHostInbox(state, uid) });
    bare.request("start_day");
    bare.onTurn({ ok: true });
    expect(w.sent.length).toBe(1);
    bare.close();
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { groundAnswer } from "../../src/verifyBrowser/ground.js";
import { rig, type FakePage } from "./harness.js";

// Bug 175 (D#587): the server writes the writes the browser saw, per journey, into the answer; the model never can.
const PAGES: Record<string, FakePage> = { "/": { text: "Runs\nCount: 3", elements: [{ name: "Save", tag: "button" }] } };
const answer = (ids: string[], extra: Record<string, unknown> = {}) => ({
  journeys: ids.map((id) => ({ id, result: "pass", steps: [{ did: "read", dom_fact: "Count: 3" }], console_errors: 0, undo_checked: true, reloaded: false })),
  ...extra,
});
const written = (jobDir: string): { writes_seen?: Record<string, number>; journeys: Array<{ id: string }> } => JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8"));

describe("the verify server records the writes of each journey", () => {
  it("attributes the writes counted while a journey was current to that journey, and none to a journey that only read", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c13" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await r.call("click", { ref: "e1" });
    await r.call("begin_journey", { id: "c14" });
    r.driver()!.writeCount = 0;
    await r.call("snapshot");
    await r.call("begin_journey", { id: "c15" });
    r.driver()!.writeCount = 2;
    await r.call("snapshot");
    // A write seen after the last call of c15 still lands in c15 at the answer.
    r.driver()!.writeCount = 3;
    expect((await r.call("submit_answer", { envelope: answer(["c13", "c14", "c15"]) })).isError).toBe(false);
    expect(written(r.jobDir).writes_seen).toEqual({ c13: 0, c14: 0, c15: 3 });
    await r.server.stop();
  });

  it("a write seen under one journey is not charged to another one that is begun later", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    r.driver()!.writeCount = 1;
    await r.call("begin_journey", { id: "c2" });
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1", "c2"]) })).isError).toBe(false);
    expect(written(r.jobDir).writes_seen).toEqual({ c1: 1, c2: 0 });
    await r.server.stop();
  });

  it("keeps the count of a journey the answer leaves out, so a write cannot leave the record that way", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c9" });
    await r.call("open", { path: "/" });
    r.driver()!.writeCount = 2;
    await r.call("snapshot");
    await r.call("begin_journey", { id: "c1" });
    await r.call("snapshot");
    await r.call("begin_journey", { id: "c8" });
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1"]) })).isError).toBe(false);
    // c8 was begun and wrote nothing: it says nothing the cloud needs.
    expect(written(r.jobDir).writes_seen).toEqual({ c9: 2, c1: 0 });
    await r.server.stop();
  });

  it("does not begin a journey the check does not have, where it was given the list", async () => {
    const r = rig(PAGES, { journeyIds: new Set(["c1", "c2"]) }, false);
    const refused = await r.call("begin_journey", { id: "c9" });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("This check has only these ids: c1, c2.");
    expect((await r.call("begin_journey", { id: "c2" })).isError).toBe(false);
    await r.server.stop();
  });

  it("a journey that is begun again keeps adding to its own count", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    r.driver()!.writeCount = 1;
    await r.call("snapshot");
    await r.call("begin_journey", { id: "c2" });
    await r.call("begin_journey", { id: "c1" });
    r.driver()!.writeCount = 3;
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1"]) })).isError).toBe(false);
    expect(written(r.jobDir).writes_seen).toEqual({ c1: 3 });
    await r.server.stop();
  });

  it("writes nothing when no browser ever started: the count is then not observed", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    const blocked = { journeys: [{ id: "c1", result: "blocked", steps: [], console_errors: 0, undo_checked: false, reloaded: false }] };
    expect((await r.call("submit_answer", { envelope: blocked })).isError).toBe(false);
    expect(written(r.jobDir).writes_seen).toBeUndefined();
    await r.server.stop();
  });

  it("names only the journeys it saw begun", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    const mixed = answer(["c1"]);
    mixed.journeys.push({ id: "c2", result: "blocked", steps: [], console_errors: 0, undo_checked: false, reloaded: false } as never);
    expect((await r.call("submit_answer", { envelope: mixed })).isError).toBe(false);
    expect(Object.keys(written(r.jobDir).writes_seen!)).toEqual(["c1"]);
    await r.server.stop();
  });

  it("refuses an answer in which the model wrote its own writes_seen", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    const out = await r.call("submit_answer", { envelope: answer(["c1"], { writes_seen: { c1: 0 } }) });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("writes_seen_not_allowed");
    await r.server.stop();
  });
});

describe("a count the server cannot trust is left out (unknown)", () => {
  const run = async (script: (r: ReturnType<typeof rig>, d: NonNullable<ReturnType<ReturnType<typeof rig>["driver"]>>) => Promise<void>, ids: string[]) => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: ids[0]! });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await script(r, r.driver()!);
    expect((await r.call("submit_answer", { envelope: answer(ids) })).isError).toBe(false);
    const out = written(r.jobDir).writes_seen;
    await r.server.stop();
    return out;
  };
  it("a socket event during a journey leaves that journey out, and only that one", async () => {
    const out = await run(async (r, d) => {
      d.act.socketEvents = 2;
      await r.call("snapshot");
      await r.call("begin_journey", { id: "c2" });
      await r.call("snapshot");
    }, ["c1", "c2"]);
    expect(out).toEqual({ c2: 0 });
  });
  it("a socket still open in the next journey makes that one unknown too, for as long as it is open", async () => {
    const out = await run(async (r, d) => {
      d.act.socketEvents = 1;
      d.act.socketsOpen = 1;
      await r.call("snapshot");
      await r.call("begin_journey", { id: "c2" });
      await r.call("snapshot");
      await r.call("begin_journey", { id: "c3" });
      d.act.socketsOpen = 0;
      await r.call("snapshot");
    }, ["c1", "c2", "c3"]);
    expect(out).toEqual({ c3: 0 });
  });
  it("a socket that was opened and closed inside a journey does not taint the next one", async () => {
    const out = await run(async (r, d) => {
      d.act.socketEvents = 3;
      await r.call("snapshot");
      await r.call("begin_journey", { id: "c2" });
      await r.call("snapshot");
    }, ["c1", "c2"]);
    expect(out?.c2).toBe(0);
  });
  it("a request in flight as a journey is begun away from leaves it out; the same with a write seen under 500 ms ago", async () => {
    for (const act of [{ inFlight: 1, lastWriteAgoMs: null }, { inFlight: 0, lastWriteAgoMs: 100 }]) {
      const out = await run(async (r, d) => {
        Object.assign(d.act, act);
        await r.call("begin_journey", { id: "c2" });
        Object.assign(d.act, { inFlight: 0, lastWriteAgoMs: null });
        await r.call("snapshot");
      }, ["c1", "c2"]);
      expect(out).toEqual({ c2: 0 });
    }
  });
  it("a write a while ago and nothing in flight keeps the count", async () => {
    const out = await run(async (r, d) => {
      d.act.lastWriteAgoMs = 900;
      await r.call("begin_journey", { id: "c2" });
      await r.call("snapshot");
    }, ["c1", "c2"]);
    expect(out).toEqual({ c1: 0, c2: 0 });
  });
  it("a write still in flight when the answer is submitted leaves the last journey out", async () => {
    const out = await run(async (r, d) => {
      d.act.inFlight = 1;
      await r.call("snapshot");
    }, ["c1"]);
    expect(out).toBeUndefined();
  });
  it("mid-journey tool calls do not apply the quiet rule (a write seen a moment ago is normal there)", async () => {
    const out = await run(async (r, d) => {
      d.act.lastWriteAgoMs = 50;
      d.act.inFlight = 1;
      await r.call("snapshot");
      d.act.lastWriteAgoMs = null;
      d.act.inFlight = 0;
    }, ["c1"]);
    expect(out).toEqual({ c1: 0 });
  });
});

describe("groundAnswer and writes_seen", () => {
  const trace = { sawFact: () => true, sawNumber: () => true };
  it("accepts the server's key only for the reader of the finished file, and checks its shape", () => {
    const ok = answer(["c1"], { writes_seen: { c1: 2 } });
    expect(groundAnswer(ok, trace)).toMatchObject({ ok: false, reason: "writes_seen_not_allowed" });
    expect(groundAnswer(ok, trace, { signedInAs: true })).toMatchObject({ ok: true });
    for (const bad of [{ c1: -1 }, { c1: 1.5 }, { c1: "1" }, { C1: 1 }, { c1: 1e10 }, [1], "x", null]) {
      expect(groundAnswer(answer(["c1"], { writes_seen: bad }), trace, { signedInAs: true })).toMatchObject({ ok: false });
    }
  });
});

describe("the quiet wait at a journey boundary (bug 178)", () => {
  const begin = async (max: number) => {
    const r = rig(PAGES, { quietMaxMs: max }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    return r;
  };
  it("waits for a request in flight to finish, then charges what it wrote to the journey that began it", async () => {
    const r = await begin(3000);
    const d = r.driver()!;
    d.act.inFlight = 1;
    setTimeout(() => {
      d.act.inFlight = 0;
      d.writeCount = 1;
    }, 300);
    await r.call("begin_journey", { id: "c2" });
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1", "c2"]) })).isError).toBe(false);
    expect(written(r.jobDir).writes_seen).toEqual({ c1: 1, c2: 0 });
    await r.server.stop();
  });
  it("waits until no request has started for 500 ms", async () => {
    const r = await begin(3000);
    const d = r.driver()!;
    d.act.lastStartAgoMs = 100;
    const t0 = Date.now();
    setTimeout(() => (d.act.lastStartAgoMs = 600), 200);
    await r.call("begin_journey", { id: "c2" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    await r.server.stop();
  });
  it("waits for a write to be 500 ms old too, when the driver stamped it a moment after the request started", async () => {
    // The start is already 600 ms old, but the route handler saw the write only 450 ms ago (it runs after the request event, later on a loaded machine): not yet quiet, so the write stays with the journey that made it.
    const r = await begin(3000);
    const d = r.driver()!;
    d.act.lastStartAgoMs = 600;
    d.act.lastWriteAgoMs = 450;
    d.writeCount = 1;
    const t0 = Date.now();
    // Flipped after the 500 ms since the last action (the snapshot in begin) has passed, so only the write age can be holding the wait.
    setTimeout(() => (d.act.lastWriteAgoMs = 550), 900);
    await r.call("begin_journey", { id: "c2" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(850);
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1", "c2"]) })).isError).toBe(false);
    expect(written(r.jobDir).writes_seen).toEqual({ c1: 1, c2: 0 });
    await r.server.stop();
  });
  it("gives up at the bound and leaves the journey out when it is still not quiet", async () => {
    const r = await begin(200);
    r.driver()!.act.inFlight = 1;
    const t0 = Date.now();
    await r.call("begin_journey", { id: "c2" });
    expect(Date.now() - t0).toBeLessThan(2500);
    r.driver()!.act.inFlight = 0;
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1", "c2"]) })).isError).toBe(false);
    expect(written(r.jobDir).writes_seen).toEqual({ c2: 0 });
    await r.server.stop();
  });
});

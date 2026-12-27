import { snapshotBody } from "../../src/verifyBrowser/snapshot.js";
import { VEIL_MARK } from "../../src/verifyBrowser/veil.js";
import { Trace } from "../../src/verifyBrowser/trace.js";
import { describe, expect, it } from "vitest";
import { acceptedWrite, AcceptedWrites, ACCEPTED_MAX, RECORD_MAX_CHARS, ActLog, ACTS_PER_JOURNEY, actKey, SENT_PER_JOURNEY, failedLoadKind, pageErrorKind, readSight, type SentWrite } from "../../src/verifyBrowser/acts.js";

describe("what of a page reaches the record of acts", () => {
  it("takes our words and counts, and nothing of any other shape", () => {
    expect(readSight({ dialogs: 1, backs: 2, on: { role: "button", words: ["keep", "anything"], only: false }, extra: "x" })).toEqual({ dialogs: 1, backs: 2, on: { role: "button", words: ["keep"], only: false } });
    for (const bad of [null, "x", { dialogs: -1, backs: 0 }, { dialogs: "1", backs: 0 }, { dialogs: 0, backs: 0, on: { role: "evil", words: [], only: true } }]) expect(readSight(bad)).toBeUndefined();
  });

  it("names a failed load by method, path without ids, and status", () => {
    expect(failedLoadKind("GET", "https://a.test/api/v1/account/wallpapers/0b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c11/image?token=abc", 404)).toBe("request failed: GET /api/v1/account/wallpapers/:id/image 404");
    expect(failedLoadKind("BREW", "not an address", 0)).toBe("request failed: OTHER / 0");
    expect(failedLoadKind("POST", "https://a.test/u/someone%40example.com/17", 500)).toBe("request failed: POST /:id/:id/:id 500");
    expect(failedLoadKind("GET", "https://a.test/api/v1/repos/john-smith/reset", 404)).toBe("request failed: GET /api/v1/repos/:id/reset 404");
    expect(pageErrorKind("TypeError")).toBe("page error: TypeError");
    expect(pageErrorKind("the page's own words")).toBe("page error: Error");
    expect([actKey("Enter"), actKey("Space"), actKey("ArrowDown"), actKey("Tab"), actKey("Home")]).toEqual(["enter", "space", "move", "move", "other"]);
  });

  it("says when a journey's list was cut", async () => {
    const log = new ActLog();
    log.journey("c1");
    for (let i = 0; i <= ACTS_PER_JOURNEY; i += 1) await log.before({ writes: () => 0 }, "c1", { t: "type" });
    const { c1 } = log.report().acts.journeys;
    expect([c1!.list.length, c1!.more, c1!.list[0]!.unseen]).toEqual([ACTS_PER_JOURNEY, true, true]);
  });

  const seen = { dialogs: 0, backs: 0 };
  const never = (): Promise<unknown> => new Promise(() => undefined);

  it("gives up on a look that never comes back, before an act and after it", { timeout: 5_000 }, async () => {
    for (const answered of [0, 1]) {
      let asked = 0;
      const driver = { writes: () => 0, look: () => (asked++ < answered ? Promise.resolve(seen) : never()) };
      const log = new ActLog(20);
      log.journey("c1");
      await log.before(driver, "c1", { t: "click" });
      await log.after();
      await log.before(driver, "c1", { t: "click" });
      // The document that did not answer is not asked again; a reload brings another, which is.
      expect(asked).toBe(answered + 1);
      await log.before(driver, "c1", { t: "reload" });
      await log.after();
      expect(asked).toBe(answered + 2);
      expect(log.report().acts.journeys.c1!.list.map((a) => [a.unseen === true, a.before !== undefined])).toEqual([[true, answered === 1], [true, false], [true, false]]);
    }
  });

  it("places every write: on an act, between acts, or on none", async () => {
    let writes = 2;
    let quiet = 0;
    const driver = { writes: () => writes, quietWrites: () => quiet, look: async () => ((writes += 1), seen) };
    const log = new ActLog();
    log.journey("c1");
    await log.before(driver, "c1", { t: "click" });
    writes += 4;
    quiet += 1;
    await log.before(driver, "c1", { t: "click" });
    writes += 2;
    log.journey("c2");
    writes += 5;
    quiet += 3;
    log.report();
    const { journeys, rest } = log.report().acts;
    expect(journeys.c1!.list.map((a) => [a.between, a.writes, a.quiet])).toEqual([[3, 4, 1], [1, 2, 0]]);
    expect([rest, journeys.c1!.loose, journeys.c2!.loose, writes]).toEqual([undefined, undefined, { writes: 5, quiet: 3 }, 15]);
  });

  it("places each change of storage like a write, and leaves the field out where there was none", async () => {
    let stored = 0;
    const driver = { writes: () => 0, stored: () => stored, look: async () => seen };
    const log = new ActLog();
    log.journey("c1");
    await log.before(driver, "c1", { t: "click" });
    stored += 2;
    await log.before(driver, "c1", { t: "click" });
    await log.before(driver, "c1", { t: "key" });
    stored += 1;
    log.journey("c2");
    stored += 3;
    const { journeys } = log.report(new Map([["c1", [{ before: "seen", after: "absent", reloaded: "unread" }]]])).acts;
    expect(journeys.c1!.list.map((a) => [a.stored, a.stored_between])).toEqual([[2, undefined], [undefined, undefined], [1, undefined]]);
    expect([journeys.c1!.loose, journeys.c2!.loose]).toEqual([undefined, { writes: 0, quiet: 0, stored: 3 }]);
    expect([journeys.c1!.facts, journeys.c2!.facts]).toEqual([[{ before: "seen", after: "absent", reloaded: "unread" }], undefined]);
  });

  it("says where a quoted fact was read: before the first act, after the last, and on a page loaded again", () => {
    const trace = new Trace(0);
    trace.begin("c1");
    trace.observe("row Alpha", 0);
    trace.observe("row Beta", 0);
    const marks = { first: 2, last: 2, reloads: 0 };
    expect(trace.factReads("c1", "row Alpha", marks)).toEqual({ before: "seen", between: "unread", after: "unread", reloaded: "unread" });
    trace.observe("the list is empty", 0, 0, true);
    trace.observe("row Alpha again: row Alpha", 1, 0, true);
    expect(trace.factReads("c1", "row Alpha", marks)).toEqual({ before: "seen", between: "unread", after: "absent", reloaded: "seen" });
    expect(trace.factReads("c1", "row Alpha")).toEqual({ before: "seen", after: "unread", reloaded: "unread" });
    expect(trace.factReads("c1", "", marks)).toEqual({ before: "unread", between: "unread", after: "absent", reloaded: "absent" });
    // A line that was there between the first act and the last, and nowhere else.
    expect(trace.factReads("c1", "row Beta", { first: 1, last: 2, reloads: 0 }).between).toBe("seen");
    expect(trace.factReads("never", "row Alpha", marks)).toEqual({ before: "unread", between: "unread", after: "unread", reloaded: "unread" });
  });

  it("never says absent of a read that could not show it: empty, covered, cut or one line", () => {
    const trace = new Trace(0);
    trace.begin("c1");
    for (const [text, whole] of [["", true], ["Ready", false]] as const) trace.observe(text, 0, 0, whole);
    expect(trace.factReads("c1", "row Alpha").before).toBe("unread");
    const marks = { first: trace.mark("c1"), last: trace.mark("c1"), reloads: 0 };
    trace.observe("", 0, 0, true);
    expect(trace.factReads("c1", "row Alpha", marks).after).toBe("unread");
    expect(snapshotBody([], "row Beta").whole).toBe(true);
    const element = { ref: "e1", tag: "button", role: "button", name: "Go", value: "", type: "", disabled: false, download: false };
    for (const cut of [snapshotBody([], "row Beta", 2), snapshotBody([{ ...element, covered: true }], "x"), snapshotBody([], `x${VEIL_MARK}row Alpha`), snapshotBody([], "a [redacted] b"), snapshotBody([], "w ".repeat(20_000))]) expect(cut.whole).toBe(false);
  });

  it("keeps of an accepted write its route in our words and the ids in its path, on the journey it came in", async () => {
    const id = "0b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c11";
    expect(acceptedWrite("POST", `https://a.test/api/v1/work-items/${id.toUpperCase()}/close?why=private`)).toEqual({ route: "POST /api/v1/work-items/:id/close", on: [id] });
    expect(acceptedWrite("DELETE", "https://a.test/u/john-smith/9")).toEqual({ route: "DELETE /:id/:id/:id" });
    const sent: SentWrite[] = [];
    const driver = { writes: () => sent.length, accepted: () => sent, look: async () => seen };
    const log = new ActLog();
    const write = (by = "c2"): void => void sent.push({ route: "PUT /api/v1/x", by });
    log.journey("c1");
    await log.before(driver, "c1", { t: "click" });
    write("c1");
    log.journey("c2");
    write();
    await log.before(driver, "c2", { t: "click" });
    for (let i = 0; i < SENT_PER_JOURNEY; i += 1) write();
    const { c1, c2 } = log.report().acts.journeys;
    expect(c1!.sent).toEqual([{ route: "PUT /api/v1/x", act: 0, n: 0 }]);
    expect([c2!.sent![0]!.act, c2!.sent![1]!.act, c2!.sent!.length, c2!.sent_more]).toEqual([-1, 0, SENT_PER_JOURNEY, true]);
  });

  it("puts a write on the point that sent it, also when its answer comes after the switch, and one sent before any point on none", async () => {
    const sent: SentWrite[] = [];
    const driver = { writes: () => sent.length, accepted: () => sent, look: async () => seen };
    const log = new ActLog();
    log.journey("c1");
    await log.before(driver, "c1", { t: "click" });
    log.journey("c2");
    await log.before(driver, "c2", { t: "click" });
    sent.push({ route: "PUT /api/v1/late", by: "c1" }, { route: "PUT /api/v1/nobody" });
    const { c1, c2 } = log.report().acts.journeys;
    expect(c1!.sent).toEqual([{ route: "PUT /api/v1/late", act: 0, n: 0 }]);
    expect(c2!.sent).toBeUndefined();
  });

  it("marks the sender's list, the current one and every later one once the run's limit on accepted writes is passed", async () => {
    const writes = new AcceptedWrites();
    const driver = { writes: () => writes.all().length, accepted: () => writes.all(), lostWrites: () => writes.lost(), look: async () => seen };
    const log = new ActLog();
    log.journey("c1");
    log.journey("c2");
    await log.before(driver, "c2", { t: "click" });
    for (let i = 0; i < ACCEPTED_MAX; i += 1) writes.add({ route: "PUT /api/v1/x" }, undefined);
    log.journey("c3");
    await log.before(driver, "c3", { t: "click" });
    expect(writes.lost()).toBeUndefined();
    writes.add({ route: "PUT /api/v1/over" }, "c1");
    log.journey("c4");
    log.journey("c5");
    const { journeys } = log.report().acts;
    expect(Object.fromEntries(Object.entries(journeys).map(([id, kept]) => [id, kept.sent_more ?? false]))).toEqual({ c1: true, c2: false, c3: true, c4: true, c5: true });
  });

  it("cuts a record too large for the answer, from the last point back, and says which lists are cut", async () => {
    const sent: SentWrite[] = [];
    const driver = { writes: () => sent.length, accepted: () => sent, look: async () => seen };
    const log = new ActLog();
    for (let j = 0; j < 100; j += 1) {
      log.journey(`c${j}`);
      for (let i = 0; i < 6; i += 1) await log.before(driver, `c${j}`, { t: "click" });
      for (let i = 0; i < SENT_PER_JOURNEY; i += 1) sent.push({ route: `POST /${":id/".repeat(28)}`, on: ["0b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c11"], by: `c${j}` });
    }
    const { acts } = log.report();
    expect(JSON.stringify(acts).length).toBeLessThanOrEqual(RECORD_MAX_CHARS);
    const kept = Object.values(acts.journeys);
    expect([kept[0]!.sent?.length, kept[0]!.sent_more]).toEqual([SENT_PER_JOURNEY, undefined]);
    expect([kept[99]!.sent, kept[99]!.sent_more]).toEqual([undefined, true]);
    expect(kept.every((k) => k.sent !== undefined || k.sent_more === true)).toBe(true);
  });
});


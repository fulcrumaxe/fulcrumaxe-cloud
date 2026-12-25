import { describe, expect, it } from "vitest";
import { ActLog, ACTS_PER_JOURNEY, actKey, failedLoadKind, pageErrorKind, readSight } from "../../src/verifyBrowser/acts.js";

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
    expect([actKey("Enter"), actKey("Space"), actKey("ArrowDown")]).toEqual(["enter", "space", "other"]);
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
});

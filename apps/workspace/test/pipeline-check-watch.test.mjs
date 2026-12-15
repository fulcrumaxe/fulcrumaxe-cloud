// The Being checked list is read again while it shows a proposal, so a finished check shows without a reload. No DOM: timers and visibility are injected.
import { describe, expect, it } from "vitest";
import { CHECK_WATCH_MS, FILTERS, createCheckWatch } from "../apps/pipeline/pipeline-actions.js";

function harness() {
  const timers = [];
  const applied = [];
  let reads = 0;
  const state = { active: true, hidden: false, fail: false };
  const watch = createCheckWatch({
    every: 100,
    setT: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearT: () => {},
    hidden: () => state.hidden,
    active: () => state.active,
    read: async () => {
      reads += 1;
      if (state.fail) throw new Error("down");
      return reads;
    },
    apply: (v) => void applied.push(v),
  });
  const fire = async () => {
    const t = timers.pop();
    await t.fn();
  };
  return { watch, timers, applied, state, fire, reads: () => reads };
}

describe("the Being checked watch", () => {
  it("reads on a timer and hands each answer to apply, then schedules the next", async () => {
    const h = harness();
    h.watch.start();
    expect(h.timers).toHaveLength(1);
    await h.fire();
    expect(h.applied).toEqual([1]);
    expect(h.timers).toHaveLength(1);
  });
  it("stops by itself once the list is no longer worth watching", async () => {
    const h = harness();
    h.watch.start();
    h.state.active = false;
    await h.fire();
    expect(h.reads()).toBe(0);
    expect(h.timers).toHaveLength(0);
  });
  it("reads nothing while the page is hidden but keeps the timer going", async () => {
    const h = harness();
    h.watch.start();
    h.state.hidden = true;
    await h.fire();
    expect(h.reads()).toBe(0);
    expect(h.timers).toHaveLength(1);
  });
  it("a failed read keeps the list and is tried again", async () => {
    const h = harness();
    h.watch.start();
    h.state.fail = true;
    await h.fire();
    expect(h.applied).toEqual([]);
    expect(h.timers).toHaveLength(1);
  });
  it("start twice makes one timer; stop ends it for good", async () => {
    const h = harness();
    h.watch.start();
    h.watch.start();
    expect(h.timers).toHaveLength(1);
    h.watch.stop();
    await h.fire();
    expect(h.reads()).toBe(0);
    expect(h.timers).toHaveLength(0);
  });
  it("the interval is a few seconds, and the tab says how long a check takes", () => {
    expect(CHECK_WATCH_MS).toBeGreaterThanOrEqual(5000);
    expect(CHECK_WATCH_MS).toBeLessThanOrEqual(15000);
    expect(FILTERS.find((f) => f.key === "being_checked").intro).toContain("Usually done in about a minute.");
  });
});

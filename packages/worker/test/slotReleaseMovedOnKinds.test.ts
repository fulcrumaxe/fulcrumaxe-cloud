import { describe, expect, it } from "vitest";
import { GATE_ANSWER_MOVED_ON_KINDS } from "@fx/core/src/work-items/slotRelease.js";
import { MOVED_ON_KINDS } from "../src/gateReask.js";

/**
 * The slot release (core) and the gate re-ask (worker) both ask "did the item move after the merge check answered". The core package cannot import the worker, so the
 * slot release keeps its own list; this pins the two equal. The re-ask also treats `escalated` and `stopped` as movement; the slot release leaves those to its
 * newest-fact rule (an escalated or stopped fact that releases is already released, and one that does not is not a reason to hold on its own).
 */
describe("slot release and gate re-ask agree on what moves an item on", () => {
  it("the slot release's list is the re-ask's list without escalated and stopped", () => {
    const expected = MOVED_ON_KINDS.filter((k) => k !== "escalated" && k !== "stopped");
    expect([...GATE_ANSWER_MOVED_ON_KINDS].sort()).toEqual([...expected].sort());
    expect(MOVED_ON_KINDS).toContain("escalated");
    expect(MOVED_ON_KINDS).toContain("stopped");
  });
});

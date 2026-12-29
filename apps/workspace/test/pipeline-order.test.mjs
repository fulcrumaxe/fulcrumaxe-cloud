// apps/workspace/test/pipeline-order.test.mjs
//
// compareBoardOrder (pipeline-storage.js), the board's own mirror of the server's
// compareQueueOrder (packages/core/src/work-items/queueOrder.ts), which the app cannot import
// (no @fx/core dependency). Pure function, no DOM.
import { describe, expect, it } from "vitest";
import { PRIORITIES, compareBoardOrder, groupByColumn } from "../apps/pipeline/pipeline-storage.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const base = { id: ID_A, priority: "normal", queue_rank: null, created_at: "2026-01-01T00:00:00.000Z" };
const wi = (over) => ({ ...base, ...over });

describe("compareBoardOrder", () => {
  it("lists the four priorities, urgent first", () => {
    expect(PRIORITIES).toEqual(["urgent", "high", "normal", "low"]);
  });

  it("orders strictly by priority first, in pick order, not string order", () => {
    for (const [hi, lo] of [["urgent", "high"], ["high", "normal"], ["normal", "low"]]) {
      expect(compareBoardOrder(wi({ priority: hi }), wi({ priority: lo }))).toBeLessThan(0);
      expect(compareBoardOrder(wi({ priority: lo }), wi({ priority: hi }))).toBeGreaterThan(0);
    }
  });

  it("an unknown or missing priority string counts as normal", () => {
    expect(compareBoardOrder(wi({ priority: "normal" }), wi({ priority: "sideways" }))).toBe(0);
    expect(compareBoardOrder(wi({ priority: "normal" }), wi({ priority: undefined }))).toBe(0);
    expect(compareBoardOrder(wi({ priority: "sideways" }), wi({ priority: "low" }))).toBeLessThan(0);
    expect(compareBoardOrder(wi({ priority: "high" }), wi({ priority: "sideways" }))).toBeLessThan(0);
  });

  it("within one priority, a non-null queue_rank sorts ascending and beats a null one, which always goes last", () => {
    expect(compareBoardOrder(wi({ queue_rank: 1 }), wi({ queue_rank: 2 }))).toBeLessThan(0);
    expect(compareBoardOrder(wi({ queue_rank: 2 }), wi({ queue_rank: 1 }))).toBeGreaterThan(0);
    expect(compareBoardOrder(wi({ queue_rank: 1 }), wi({ queue_rank: null }))).toBeLessThan(0);
    expect(compareBoardOrder(wi({ queue_rank: null }), wi({ queue_rank: 1 }))).toBeGreaterThan(0);
  });

  it("with equal priority and queue_rank, created_at breaks the tie, ascending", () => {
    const earlier = wi({ created_at: "2026-01-01T00:00:00.000Z" });
    const later = wi({ created_at: "2026-01-02T00:00:00.000Z" });
    expect(compareBoardOrder(earlier, later)).toBeLessThan(0);
    expect(compareBoardOrder(later, earlier)).toBeGreaterThan(0);
  });

  it("an unparseable created_at counts as 0 (the Unix epoch), not NaN", () => {
    const bad = wi({ created_at: "not a date" });
    const epoch = wi({ created_at: new Date(0).toISOString() });
    expect(compareBoardOrder(bad, epoch)).toBe(0); // same id too, so only created_at is in play
    expect(Number.isNaN(compareBoardOrder(bad, epoch))).toBe(false);
    // Against a real, later date the bad one (0) sorts first, not last as NaN comparisons would.
    expect(compareBoardOrder(wi({ id: ID_A, created_at: "not a date" }), wi({ id: ID_B, created_at: "2026-06-01T00:00:00.000Z" }))).toBeLessThan(0);
  });

  it("with everything else equal, id breaks the tie, ascending -- a strict total order, never 0 for two different ids", () => {
    expect(compareBoardOrder(wi({ id: ID_A }), wi({ id: ID_B }))).toBeLessThan(0);
    expect(compareBoardOrder(wi({ id: ID_B }), wi({ id: ID_A }))).toBeGreaterThan(0);
  });

  it("orders the three waiting columns by it; the other six, Done included, stay by updated_at descending", () => {
    const triaged = [
      wi({ id: ID_B, priority: "low", updated_at: "2026-01-05T00:00:00.000Z" }),
      wi({ id: ID_A, priority: "urgent", updated_at: "2026-01-01T00:00:00.000Z", stage: "triaged" }),
    ].map((i) => ({ ...i, stage: "triaged" }));
    const done = [
      { ...wi({ id: ID_B, priority: "low" }), stage: "merged", updated_at: "2026-01-01T00:00:00.000Z" },
      { ...wi({ id: ID_A, priority: "urgent" }), stage: "closed", updated_at: "2026-01-05T00:00:00.000Z" },
    ];
    const groups = groupByColumn([...triaged, ...done]);
    expect(groups.triaged.map((i) => i.id)).toEqual([ID_A, ID_B]); // urgent first, despite the older updated_at
    expect(groups.done.map((i) => i.id)).toEqual([ID_A, ID_B]); // the newest updated_at first, priority ignored
  });
});

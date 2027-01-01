// apps/workspace/test/pipeline-follow-up-state.test.mjs
//
// The state line of one follow-up row. A note was never going to become an item by itself, so on an ended item it still reads as a note.
import { describe, expect, it } from "vitest";
import { FU_COPY, followUpStateText } from "../apps/pipeline/pipeline-actions.js";

describe("followUpStateText on an ended item", () => {
  it("a note reads as a note", () => {
    expect(followUpStateText({ state: "parent_closed", disposition: "note" })).toBe(FU_COPY.note);
  });
  it("one that was marked to become an item still says the item closed first", () => {
    expect(followUpStateText({ state: "parent_closed", disposition: "child" })).toBe(FU_COPY.parentClosed);
  });
});

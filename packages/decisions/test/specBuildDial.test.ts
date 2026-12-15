import { describe, expect, it } from "vitest";
import { getCatalogueEntry } from "../src/catalogue.js";
import { decide } from "../src/decide.js";
import { DECISION_LABELS } from "../src/labels.js";
import type { PresetName } from "../src/types.js";

// D#587: the dial for "build a feature once its Spec is written". Autonomous acts; Balanced and Cautious keep asking ("Approve the Spec and build").
const request = { type: "approve_spec_build", options: ["build", "wait"], proposed: "build", rationale: "r" };
const PRESET_NAMES: readonly PresetName[] = ["cautious", "balanced", "autonomous"];

describe("approve_spec_build", () => {
  const entry = getCatalogueEntry("approve_spec_build");

  it("is a class 2 dial reversible before the build, and with no row it asks", () => {
    expect(entry?.class).toBe("human_over_the_loop");
    expect(entry?.reversal.availability).toBe("reversible_before_build");
    expect(entry?.defaultDisposition).toBe("ask");
    expect(entry?.timeoutOutcomes).toEqual(["stop_and_flag"]);
  });

  it("Cautious asks, Balanced asks (announce is not offered, so it clamps to ask) and Autonomous acts", () => {
    expect(entry?.allowedDispositions).toEqual(["act", "ask"]);
    expect(PRESET_NAMES.map((preset) => decide(entry, { preset }, request).disposition)).toEqual(["ask", "ask", "act"]);
  });

  it("is named for a person in plain words, not by its id", () => {
    expect(DECISION_LABELS.approve_spec_build).toBe("Building a feature once its Spec is written");
  });
});

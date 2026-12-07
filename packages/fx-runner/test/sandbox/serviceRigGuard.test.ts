import { describe, expect, it } from "vitest";
import { inCi, suiteMaySkip, suiteRequired } from "../helpers/serviceRig.js";

describe("the real-bubblewrap service suite never skips where it is required", () => {
  it("is required on CI under Node 22 only (the Node 24 general step has no Node 22 to start the service)", () => {
    expect(suiteRequired({ CI: "true" }, "22.22.2")).toBe(true);
    expect(suiteRequired({ CI: "true" }, "24.1.0")).toBe(false);
    expect(suiteRequired({}, "22.22.2")).toBe(false);
    expect(suiteRequired({ CI: "false" }, "22.22.2")).toBe(false);
  });
  it("may skip when unusable and not required, never when required, never when usable", () => {
    expect(suiteMaySkip(false, {}, "22.22.2")).toBe(true);
    expect(suiteMaySkip(false, { CI: "" }, "22.22.2")).toBe(true);
    expect(suiteMaySkip(false, { CI: "true" }, "24.1.0")).toBe(true);
    expect(suiteMaySkip(false, { CI: "true" }, "22.22.2")).toBe(false);
    expect(suiteMaySkip(false, { CI: "1" }, "22.23.2")).toBe(false);
    expect(suiteMaySkip(true, {}, "22.22.2")).toBe(false);
    expect(suiteMaySkip(true, { CI: "true" }, "22.22.2")).toBe(false);
  });
  it("reads CI as set unless it is empty, false or 0", () => {
    expect(inCi({ CI: "true" })).toBe(true);
    expect(inCi({ CI: "0" })).toBe(false);
    expect(inCi({})).toBe(false);
  });
});

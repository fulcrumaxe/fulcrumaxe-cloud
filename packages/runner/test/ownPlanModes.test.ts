import { expect, it } from "vitest";
import { OWN_PLAN_EXECUTION_MODES } from "@fx/spend";
import { RUNNER_MODES } from "../src/runnerModes.js";

// The spend package cannot import this one, so it keeps its own copy of the runner modes for "who pays for the model" (live bug 141). They must stay equal.
it("the spend package's own-plan modes are exactly the runner modes", () => {
  expect([...OWN_PLAN_EXECUTION_MODES].sort()).toEqual([...RUNNER_MODES].sort());
});

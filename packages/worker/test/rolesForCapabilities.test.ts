import { describe, expect, it } from "vitest";
import { DEPLOY_VERIFIER_ROLE } from "@fulcrumaxe/runner-protocol";
import { rolesForCapabilities } from "../src/runnerRouting.js";

/** D#749 V2c-1: the role-level capability gate. The deploy verifier needs ANY one of the two browser capabilities; which one a job needs is checked per job in the claim query. */
describe("rolesForCapabilities and the deploy verifier", () => {
  const roles = [DEPLOY_VERIFIER_ROLE, "executor", "proposal-verifier"];
  it("keeps the deploy verifier for a runner listing either browser capability, or both", () => {
    for (const caps of [["browser_chrome_v1"], ["browser_playwright_v1"], ["browser_chrome_v1", "browser_playwright_v1"]]) {
      expect(rolesForCapabilities(roles, caps), caps.join()).toContain(DEPLOY_VERIFIER_ROLE);
    }
  });

  it("drops it for a runner with neither, one with only deploy_order_v1, one with no row, and leaves the other roles as they were", () => {
    for (const caps of [[], ["deploy_order_v1", "proposal_verifier"], null, undefined]) {
      expect(rolesForCapabilities(roles, caps), String(caps)).toEqual(["executor", ...(caps?.includes("proposal_verifier") ? ["proposal-verifier"] : [])]);
    }
  });
});

/** Bug 135: the UX designer seat is a capability-gated role, so routing (which peer may take a held run) never lists it for a runner that did not advertise `ux_designer_v1`. */
describe("rolesForCapabilities and the ux-designer seat", () => {
  const roles = ["ux-designer", "executor"];
  it("keeps it only for a runner listing ux_designer_v1", () => {
    expect(rolesForCapabilities(roles, ["ux_designer_v1"])).toEqual(["ux-designer", "executor"]);
    for (const caps of [[], ["proposal_verifier", "discovery_analyst", "survey_v1"], null, undefined]) expect(rolesForCapabilities(roles, caps), String(caps)).toEqual(["executor"]);
  });
});

/** Bug 135 part 2: the researcher seat is gated by `researcher_web_v1` the same way, and the UX designer's capability does not stand in for it. */
describe("rolesForCapabilities and the researcher seat", () => {
  const roles = ["researcher", "executor"];
  it("keeps it only for a runner listing researcher_web_v1", () => {
    expect(rolesForCapabilities(roles, ["researcher_web_v1"])).toEqual(["researcher", "executor"]);
    for (const caps of [[], ["ux_designer_v1", "proposal_verifier", "survey_v1"], null, undefined]) expect(rolesForCapabilities(roles, caps), String(caps)).toEqual(["executor"]);
  });
});

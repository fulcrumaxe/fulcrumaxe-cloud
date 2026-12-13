import { describe, expect, it } from "vitest";
// The sentence as the route sends it (`issueEngineSessionStart` puts this prefix before the reason). The Team page tests (apps/workspace/test/team-next.test.mjs, e2e/team.spec.ts) hold the same text: change all three together.
const ROUTE_PREFIX = "this machine can't start the engine: ";
const RECORDED = "this machine can't start the engine: its runner does not offer an engine session yet: it needs a systemd user scope, the engine supervisor with a passing sandbox test and a stored model token, or it needs a newer runner. Run fx-runner doctor on the machine to see which; a fix on the machine is picked up without a restart";
import { ENGINE_START_CAPABILITY, startRefusalFor, startRefusalFromLists } from "../src/machineJob.js";

// D#587 bug 21 PR4: the refusal never blames the tier; a runner that did not list the session gets a true sentence that names what to check.
describe("startRefusalFor", () => {
  const standard = { protocol_version: 22, capabilities: ["project_setup_v1"], sandbox_engine: "os_sandbox" as const };

  it("a machine that lists the session is not refused", () => {
    expect(startRefusalFor({ ...standard, capabilities: [ENGINE_START_CAPABILITY] })).toBeNull();
  });

  it("a standard-tier machine that did not list it is refused without saying the standard tier cannot", () => {
    const text = startRefusalFor(standard) ?? "";
    expect(text).not.toMatch(/standard tier/i);
    expect(text).not.toMatch(/only a machine on the microVM/i);
    expect(text).toContain("systemd user scope");
    expect(text).toContain("engine supervisor");
    expect(text).toContain("stored model token");
    expect(text).toContain("newer runner");
    expect(text).toContain("fx-runner doctor");
  });

  it("the same sentence for a microVM machine, and a runner below the protocol keeps its own words", () => {
    expect(startRefusalFor({ ...standard, sandbox_engine: "microvm" })).toBe(startRefusalFor(standard));
    expect(startRefusalFor({ ...standard, protocol_version: 21 })).toBe("the runner on it is out of date; update it and try again");
  });

  it("a machine that said no hello at all is not judged; the lists variant agrees", () => {
    expect(startRefusalFor({ protocol_version: 0, capabilities: [] })).toBeNull();
    expect(startRefusalFromLists({ protocol: 22, listed: false })).toBe(startRefusalFor(standard));
    expect(startRefusalFromLists({ protocol: 22, listed: true })).toBeNull();
  });

  it("the whole 409 message stays within what the Team page shows (400 characters) and has no markup characters; it is the recorded one the page tests use", () => {
    const full = ROUTE_PREFIX + (startRefusalFor(standard) ?? "");
    expect(full).toBe(RECORDED);
    expect(full.length).toBeLessThanOrEqual(400);
    expect(full).not.toMatch(/[`<>]/);
    expect(full).toContain("without a restart");
  });
});

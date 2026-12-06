// apps/workspace/test/onboarding-fleet-helper.test.mjs
//
// D#845 ON-17a3: MockFleet (e2e/helpers/onboarding-fleet.ts), the stand-in J4 runs against, keeps the rules the journey relies on, with no browser: one project per machine on every tier, a
// machine's claim holds only its own project's jobs, a removed machine leaves the machines list and takes nothing, and a code is single use. A mock that drifted from these would make J4 pass for nothing.
import { describe, expect, it } from "vitest";
import { LINK_CODE_B, MACHINE_B, MockFleet, PROJECT_B, PROJECT_C } from "../e2e/helpers/onboarding-fleet.ts";

const place = (m, repo, machine) => m.handle("POST", `/api/runners/repos/${repo.id}/place`, "", { kind: "existing", runner_id: machine.id });
const code = (r) => r.json.error?.code;

describe("MockFleet", () => {
  it("links a second machine by its own code only, once", () => {
    const m = new MockFleet();
    expect(m.handle("POST", "/api/v1/runners/device/lookup", "", { user_code: "NOPE-0000" }).status).toBe(404);
    expect(m.handle("POST", "/api/v1/runners/device/lookup", "", { user_code: LINK_CODE_B }).json.facts.hostname).toBe(MACHINE_B);
    expect(m.handle("POST", "/api/v1/runners/device/approve", "", { user_code: LINK_CODE_B }).status).toBe(404); // no confirm
    expect(m.handle("POST", "/api/v1/runners/device/approve", "", { user_code: LINK_CODE_B, confirm: true }).status).toBe(200);
    expect(m.handle("POST", "/api/v1/runners/device/approve", "", { user_code: LINK_CODE_B, confirm: true }).status).toBe(404); // used
    expect(m.machines.map((x) => x.name)).toHaveLength(2);
  });

  it("holds one project per machine, refuses a revoked machine, and answers nothing it did not place", () => {
    const m = new MockFleet();
    m.handle("POST", "/api/v1/runners/device/approve", "", { user_code: LINK_CODE_B, confirm: true });
    const [a, b] = m.machines;
    expect(code(place(m, PROJECT_C, a))).toBe("machine_single_project");
    expect(place(m, PROJECT_B, b).status).toBe(200);
    expect(code(place(m, PROJECT_C, b))).toBe("machine_single_project");
    expect(m.placements.map((p) => p.status)).toEqual([409, 200, 409]);
    expect(m.handle("GET", "/api/runners/repos/picker").json.repos.map((r) => r.name)).toEqual([PROJECT_C.name]);
    expect(code(place(m, { id: "99999999-9999-4999-8999-99999999ffff" }, a))).toBe("not_found");
  });

  it("a machine claims only the jobs of its own project, and a removed machine claims none and is not listed", () => {
    const m = new MockFleet();
    m.handle("POST", "/api/v1/runners/device/approve", "", { user_code: LINK_CODE_B, confirm: true });
    const [a, b] = m.machines;
    expect([m.claimable(a.id), m.claimable(b.id)]).toEqual([1, 0]);
    place(m, PROJECT_B, b);
    expect(m.claimable(b.id)).toBe(0); // project B has no job waiting, and A's job is not B's machine's
    expect(m.handle("POST", `/api/runners/${a.id}/remove`).status).toBe(200);
    expect(m.handle("POST", `/api/runners/${a.id}/remove`).status).toBe(409);
    expect(m.claimable(a.id)).toBe(0);
    expect(m.handle("GET", "/api/machines").json.machines.map((x) => x.id)).toEqual([b.id]);
    const fleet = m.handle("GET", "/api/runners").json.runners.find((r) => r.id === a.id);
    expect([fleet.state, fleet.controls, fleet.repos]).toEqual(["revoked", null, []]);
    expect(code(place(m, PROJECT_C, a))).toBe("machine_not_eligible");
    expect(m.probe(b.id)).toBe("refused");
  });
});

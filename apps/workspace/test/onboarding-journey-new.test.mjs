// apps/workspace/test/onboarding-journey-new.test.mjs
//
// D#845 ON-17b: J2's mock (e2e/helpers/onboarding-new.ts), with no browser. A new project's setup waits at the plan step with no survey, the interview's finish moves it to an interview draft,
// and every published answer fits the api package's schema.
import { describe, expect, it } from "vitest";
import { MockNew } from "../e2e/helpers/onboarding-new.ts";

describe("the J2 mock answers in published shapes", () => {
  it("J2: a new project's setup waits at plan with no survey, finish moves it to an interview draft, and every published answer fits", () => {
    const m = new MockNew();
    m.handle("POST", "/api/v1/repos/create-intent", "", { owner_gh_id: 5, name: "fresh", visibility: "private", auto_init: false });
    m.created = true;
    expect(m.handle("GET", "/api/runners/repos/picker").json.repos).toHaveLength(1);
    m.handle("POST", "/api/runners/repos/x/place", "", { kind: "new" });
    const setup = () => m.handle("GET", "/api/v1/onboarding").json.tracks[1].setup;
    expect(setup()).toMatchObject({ kind: "new", phase: "plan", state: "started", survey_run_id: null });
    expect(m.handle("GET", "/api/v1/setups/s/draft").status).toBe(404);
    const sid = "/api/v1/interview-sessions/88888888-8888-4888-8888-888888888888";
    expect(m.handle("POST", "/api/v1/interview-sessions", "", {}).status).toBe(201);
    expect(m.handle("GET", sid + "/question").json.question.question_id).toBe("purpose_one");
    expect(m.handle("POST", sid + "/finish", "", { rev: 2 }).status).toBe(409);
    m.handle("POST", sid + "/answer", "", { text: "A tool." });
    expect(m.handle("POST", sid + "/finish", "", { rev: 3 }).status).toBe(200);
    expect(m.handle("GET", "/api/v1/setups/s/draft").json.draft).toMatchObject({ source: "interview", prd_md: "## Purpose\n\nA tool.\n" });
    expect(setup()).toMatchObject({ kind: "new", phase: "plan", state: "ok" });
    expect(m.failures).toEqual([]);
  });
});

// apps/workspace/test/onboarding-startfail.test.mjs
//
// The Onboarding engine step's line for a start that expired or failed: read from the engine list's `start_failed` for the setup's repo, closed words only,
// a missing time reads "no figure", and the line is said only while the live step is not done.
import { describe, expect, it } from "vitest";
import { START_FAILED_WORDS, describeStep, startFailedFor } from "../apps/onboarding/onboarding-engine.js";

const REPO = "11111111-1111-4111-8111-111111111111";
const list = (sf, id = REPO) => ({ items: [{ repo_id: id, full_name: "a/b", start_failed: sf }] });
const steps = (state) => ["machine", "claude", "github_app", "project", "plan", "install", "live"].map((step) => ({ step, state: step === "live" ? state : "done", completed_at: step === "live" && state !== "done" ? null : "2026-11-16T10:00:00.000Z", failure: null }));
const live = (state, ctx) => describeStep(steps(state), 6, { name: "Studio", isAdmin: true, ...ctx });

describe("startFailedFor", () => {
  it("says an expired start in words with its clock time", () => {
    const v = startFailedFor(list({ code: "job_expired", reason: null, at: "2026-11-16T14:55:00.000Z" }), REPO);
    expect(v.text).toBe("The engine didn't start (the machine didn't pick up the start in time).");
    expect(v.time).toMatch(/^Time: \d\d:\d\d$/);
  });
  it("is null when the repo has none, is not in the list, or the body is not a list", () => {
    expect(startFailedFor(list(null), REPO)).toBeNull();
    expect(startFailedFor(list({ code: "job_expired", reason: null, at: "x" }, "other"), REPO)).toBeNull();
    for (const b of [null, undefined, {}, { items: "x" }, []]) expect(startFailedFor(b, REPO)).toBeNull();
  });
  it("reads an unknown code as the plain sentence, a reason when the code has none, and a missing time as no figure", () => {
    expect(startFailedFor(list({ code: "brand_new", reason: null, at: "" }), REPO)).toEqual({ text: "The engine didn't start.", time: "Time: no figure" });
    expect(startFailedFor(list({ code: "brand_new", reason: "vm_boot_failed", at: "" }), REPO).text).toBe("The engine didn't start (the sandbox didn't start).");
    expect(startFailedFor(list({ code: "<b>x</b>", reason: "<i>", at: "<script>" }), REPO)).toEqual({ text: "The engine didn't start.", time: "Time: no figure" });
  });
});

describe("startFailedFor: a start the runner refused because Ubuntu's bubblewrap profile blocks the sandbox (D#587)", () => {
  it("says the cause and the next step, and the reason wins over the plain code", () => {
    expect(startFailedFor(list({ code: "vm_boot_failed", reason: "apparmor_bwrap_profile", at: "" }), REPO).text).toBe("The engine didn't start (Ubuntu's AppArmor profile for bubblewrap blocks the engine's sandbox on this machine; run fx-runner doctor there for the fix).");
    expect(startFailedFor(list({ code: "vm_boot_failed", reason: "guest", at: "" }), REPO).text).toBe("The engine didn't start (the sandbox didn't start).");
  });
});

describe("the live step", () => {
  const startFailed = startFailedFor(list({ code: "job_expired", reason: null, at: "" }), REPO);
  it("carries the line while the step is not done, beside whatever else it says", () => {
    expect(live("active", { live: { startFailed } }).lines).toEqual([startFailed.text, "Time: no figure"]);
    expect(live("active", { live: { starting: true, startFailed } }).lines).toEqual(["Starting the engine on Studio…", startFailed.text, "Time: no figure"]);
  });
  it("does not carry it once the step is done, or when there is none", () => {
    expect(live("done", { live: { startFailed } }).lines).toEqual([]);
    expect(live("active", {}).lines).toEqual([]);
    expect(START_FAILED_WORDS.noFigure).toBe("no figure");
  });
});

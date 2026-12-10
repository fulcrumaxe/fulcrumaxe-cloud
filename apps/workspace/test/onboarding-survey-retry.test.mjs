// apps/workspace/test/onboarding-survey-retry.test.mjs
//
// D#845 live bug 6: a failed survey says "Try again", so the plan step carries that button (and says who can press it), a refused retry says why in words, and a public repo's retry asks for the consent again.
import { describe, expect, it } from "vitest";
import { describeStep, surveyBlankRefusal, surveyDetail, surveyRetryRefusal } from "../apps/onboarding/onboarding-engine.js";

const IDS = ["machine", "claude", "github_app", "project", "plan", "install", "live"];
const T = "2026-11-20T10:00:00.000Z";
const track = (planState, code = "survey_failed") => IDS.map((id) => {
  const state = id === "plan" ? planState : IDS.indexOf(id) < 4 ? "done" : "pending";
  return { step: id, state, completed_at: state === "done" ? T : null, tier: null, failure: state === "failed" ? { code, at: T } : null };
});
// The setup object has the fields the real onboarding read returns (packages/api engineSetupSchema): no failure_code, a closed failure_reason. The reason words come from it alone.
const failedRow = { id: "s1", phase: "survey", state: "failed", survey_run_id: "r1", repo_id: "p1", kind: "existing", failure_reason: "deadline" };
const plan = (steps, ctx) => describeStep(steps, 4, { name: "box-1", isAdmin: true, setup: failedRow, ...ctx });
const err = (status, code, more = {}) => ({ status, code, ...more });

describe("the failed survey's plan step", () => {
  it("failed: the reason in words and a Try again action that runs", () => {
    const v = plan(track("failed"));
    expect(v.failed).toBe(true);
    expect(v.lines[0]).toBe("The survey stopped (it ran past 20 minutes). Try again, or write your own plan");
    expect(v.actions).toEqual([{ id: "retry_survey", label: "Try again", run: true }, { id: "blank_survey", label: "Write my own plan", run: true }]);
  });
  it("an unknown or absent reason reads as plain \"The survey stopped.\", never a code or a placeholder", () => {
    for (const failure_reason of [null, undefined, "not_a_known_word", "constructor"]) {
      const v = plan(track("failed"), { setup: { ...failedRow, failure_reason } });
      expect(v.lines[0]).toBe("The survey stopped. Try again, or write your own plan");
      expect(v.lines.join(" ")).not.toMatch(/undefined|null|NaN|not_a_known_word|constructor/);
    }
  });
  it("a member is told who can retry and gets no button", () => {
    const v = plan(track("failed"), { isAdmin: false });
    expect(v.actions).toEqual([]);
    expect(v.lines).toContain("Ask an owner or admin to try again");
    expect(v.actions.map((a) => a.id)).not.toContain("blank_survey");
  });
  it("failed again: the new reason replaces the old one", () => {
    const row = { ...failedRow, failure_reason: "no_output" };
    const v = plan(track("failed"), { setup: row });
    expect(v.lines[0]).toContain("(it gave no answer)");
    expect(v.actions.map((a) => a.id)).toEqual(["retry_survey", "blank_survey"]);
  });
  it("a refusal's note sits under the failure and the button stays", () => {
    const v = plan(track("failed"), { surveyNote: "Just tried. Try again in 7 seconds." });
    expect(v.lines.at(-1)).toBe("Just tried. Try again in 7 seconds.");
    expect(v.actions.map((a) => a.id)).toEqual(["retry_survey", "blank_survey"]);
  });
  it("a public repo's retry shows the consent copy and \"Start the survey\" instead of Try again", () => {
    const v = plan(track("failed"), { surveyConsent: { sha7: "abc1234", machine: "box-1" } });
    expect(v.lines.join(" ")).toContain("This repo is public. The survey reads its code at abc1234 on box-1");
    expect(v.actions).toEqual([{ id: "retry_survey_consent", label: "Start the survey", run: true }, { id: "blank_survey", label: "Write my own plan", run: true }]);
  });
  it("retrying and succeeded: no failure words and no retry button", () => {
    const started = { ...failedRow, state: "started" };
    const running = plan(track("active"), { setup: started });
    expect(running.actions.map((a) => a.id)).not.toContain("retry_survey");
    expect(running.actions.map((a) => a.id)).not.toContain("blank_survey");
    expect(running.lines.join(" ")).toContain("Reading your code and docs");
    const done = plan(track("done"), { setup: { ...started, phase: "plan" } });
    expect(done.actions).toEqual([]);
    expect(done.lines).toEqual(["Your plan is approved"]);
  });
  it("another failed step never gets the survey's button", () => {
    const steps = track("done").map((s) => (s.step === "install" ? { ...s, state: "failed", failure: { code: "pr_failed", at: T } } : s));
    const v = describeStep(steps, 5, { name: "box-1", isAdmin: true, setup: { ...failedRow, phase: "install" } });
    expect(v.actions.map((a) => a.id)).not.toContain("retry_survey");
    expect(v.actions.map((a) => a.id)).not.toContain("blank_survey");
  });
  it("surveyDetail names the reason from a row with no failure_code, and from one with a survey code, and from no other code", () => {
    expect(surveyDetail(failedRow)).toEqual({ detail: { reason: "it ran past 20 minutes" } });
    expect(surveyDetail({ ...failedRow, failure_code: "survey_timeout" }).detail.reason).toBe("it ran past 20 minutes");
    expect(surveyDetail({ ...failedRow, failure_code: "mirror_failed" })).toEqual({});
  });
});

describe("surveyBlankRefusal", () => {
  it("says fixed words for each closed code and re-reads when the setup moved on", () => {
    expect(surveyBlankRefusal(err(429, "rate_limited", { retryAfter: 7 }))).toEqual({ text: "Just tried. Try again in 7 seconds.", reread: false });
    for (const code of ["setup_phase", "not_found"]) expect(surveyBlankRefusal(err(409, code))).toEqual({ text: "This setup has moved on. Reloading.", reread: true });
    expect(surveyBlankRefusal(err(409, "survey_running"))).toEqual({ text: "A survey is running now. Wait for it to finish.", reread: true });
    expect(surveyBlankRefusal(err(403, "forbidden")).text).toContain("Only owners and admins");
  });
  it("an unknown failure or no error reads in plain words, never the server's message", () => {
    for (const e of [err(500, "internal", { message: "internal detail" }), err(0, "", { message: "internal detail", kind: "server_error" }), null]) {
      expect(surveyBlankRefusal(e)).toEqual({ text: "The empty plan couldn't be made. Try again.", reread: false });
    }
  });
});

describe("surveyRetryRefusal", () => {
  it("the rate limit says how long to wait, from the number only, and a missing number reads as the default", () => {
    expect(surveyRetryRefusal(err(429, "rate_limited", { retryAfter: 7 }))).toEqual({ text: "Just tried. Try again in 7 seconds.", reread: false, consent: false });
    expect(surveyRetryRefusal(err(429, "rate_limited")).text).toBe("Just tried. Try again in 10 seconds.");
    expect(surveyRetryRefusal(err(429, "rate_limited", { retryAfter: 600 })).text).toBe("Just tried. Try again in 10 minutes.");
  });
  it("a setup that moved on or a survey already running is read again", () => {
    for (const code of ["not_retryable", "setup_phase", "not_found"]) expect(surveyRetryRefusal(err(409, code))).toMatchObject({ reread: true, consent: false });
    expect(surveyRetryRefusal(err(409, "survey_running"))).toMatchObject({ reread: true, text: "A survey is running now. Wait for it to finish." });
  });
  it("a public repo asks for consent with its commit and machine", () => {
    expect(surveyRetryRefusal(err(409, "public_survey_consent_required", { sha7: "abc1234", machine: "box-1" }))).toEqual({ text: "", reread: false, consent: { sha7: "abc1234", machine: "box-1" } });
  });
  it("a member, an old runner and an unknown failure read in words, never the server's message or a code", () => {
    expect(surveyRetryRefusal(err(403, "forbidden")).text).toContain("Only owners and admins");
    expect(surveyRetryRefusal(err(409, "survey_needs_runner_update", { machine: "box-1" })).text).toBe("Update fx-runner on box-1 to survey a public repo.");
    const other = surveyRetryRefusal(err(409, "survey_not_started", { message: "internal detail" }));
    expect(other.text).toBe("The survey didn't start. Try again, or write your own plan.");
    expect(surveyRetryRefusal(null).text).toBe("The survey didn't start. Try again, or write your own plan.");
    expect(JSON.stringify(other)).not.toMatch(/internal detail|undefined|null|NaN/);
  });
});

// apps/workspace/test/onboarding-finish-retry.test.mjs
//
// D#845 FU-484 and FU-485: the finish retry follows the setup until its pass reports, and the failure words name the repository.

import { describe, expect, it } from "vitest";
import { describeStep, finishNotReported, liveFailureKey, repoFullName } from "../apps/onboarding/onboarding-engine.js";

const IDS = ["machine", "claude", "github_app", "project", "plan", "install", "live"];
const T = "2026-11-20T10:00:00.000Z";
const track = (states, code = "seed_failed") => IDS.map((id) => {
  const state = states[id] || "pending";
  return { step: id, state, completed_at: state === "done" ? T : null, tier: null, failure: state === "failed" ? { code, at: T } : null };
});
const upTo = { machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: "done" };
const at = (steps, ctx) => describeStep(steps, IDS.indexOf("live"), { name: "box-1", origin: "https://cloud.example.test", ...ctx });

describe("FU-484: the live step after Retry finishing", () => {
  const failed = (code) => track({ ...upTo, live: "failed" }, code);
  it("the failure key is the code and its time, and empty when the live step is not failed", () => {
    expect(liveFailureKey(failed())).toBe("seed_failed@" + T);
    expect(liveFailureKey(track({ ...upTo, live: "active" }))).toBe("");
    expect(liveFailureKey(track({ ...upTo, live: "done" }))).toBe("");
    expect(liveFailureKey(null)).toBe("");
  });
  it("the page keeps reading while the very same failure shows, and stops once the step moved on or the failure is a new one", () => {
    const before = liveFailureKey(failed());
    expect(finishNotReported(failed(), before)).toBe(true);
    expect(finishNotReported(track({ ...upTo, live: "done" }), before)).toBe(false);
    expect(finishNotReported(track({ ...upTo, live: "active" }), before)).toBe(false);
    expect(finishNotReported(failed("retries_exhausted"), before)).toBe(false);
    expect(finishNotReported(failed(), "")).toBe(false);
  });
  it("once the pass succeeded the step no longer carries the old failure words", () => {
    const setup = { id: "s1", phase: "finish", state: "failed", survey_run_id: null, repo_id: "r1", kind: "new" };
    expect(at(failed(), { setup, isAdmin: true, detail: { repo: "acme/shop" } }).lines.join(" | ")).toContain("Turn on Discussions");
    const after = at(track({ ...upTo, live: "done" }), { setup: null, isAdmin: true });
    expect(after.lines.join(" | ")).not.toContain("Turn on Discussions");
    expect(after.failed).toBe(false);
  });
});

describe("FU-485: the failure words name the repository", () => {
  const setup = { id: "s1", phase: "finish", state: "failed", survey_run_id: null, repo_id: "r1", kind: "new" };
  it("seed_failed names the repository it was given, and falls back to the plain word without one", () => {
    const steps = track({ ...upTo, live: "failed" });
    expect(at(steps, { setup, isAdmin: true, detail: { repo: "acme/shop" } }).lines.join(" | ")).toContain("Turn on Discussions in acme/shop's settings");
    expect(at(steps, { setup, isAdmin: true }).lines.join(" | ")).toContain("in the repository's settings");
  });
  it("repoFullName takes a plain owner/name and nothing else", () => {
    expect(repoFullName({ full_name: "acme/shop-2.x" })).toBe("acme/shop-2.x");
    for (const bad of [{ full_name: null }, { full_name: "<b>x</b>/y" }, { full_name: "no-slash" }, { full_name: 5 }, null, {}]) expect(repoFullName(bad)).toBe("");
  });
});

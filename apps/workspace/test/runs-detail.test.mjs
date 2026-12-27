// apps/workspace/test/runs-detail.test.mjs
//
// D#483 P5: the Runs detail's model half (runs-detail.js, pure), on the contract fixtures for every state. The DOM half
// (collapsing, overflow on phone and tablet, hostile text under the production CSP) is in e2e/runs-detail.spec.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { costRows, durationText, factRows, failureText, githubLinks, isReviewer, linkedRunText, readInsight, ROLE_OPTIONS, titleOf, verdictView, workItemLineText } from "../apps/runs/runs-detail.js";
import { STATUS_LABELS } from "../apps/runs/runs-storage.js";
import { COPY } from "../../../packages/runner-protocol/src/copy.ts";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages");
const fx = (name) => JSON.parse(readFileSync(join(PACKAGES, "api", "fixtures", "v1", "getRunInsight", name), "utf8"));
const REVIEW = fx("200-review-needs-fix.json");
const EXEC = fx("200-executor-done.json");
const BARE = fx("200-running-bare.json");
const RUNNER = fx("200-runner.json");

describe("titles and verdicts", () => {
  it("names a role with its phase, and an unknown role plainly", () => {
    expect(titleOf("code-reviewer")).toBe("Review · Code reviewer");
    expect(titleOf("executor")).toBe("Build · Executor");
    expect(titleOf("deploy-verifier")).toBe("Verify · Deploy verifier");
    expect(titleOf("proposal-verifier")).toBe("Verify · Proposal verifier");
    expect(titleOf("discovery-analyst")).toBe("Discovery · Discovery analyst");
    expect(titleOf("something-new")).toBe("something new");
    expect(titleOf("")).toBe("Agent run");
    expect(titleOf(undefined)).toBe("Agent run");
  });
  it("labels the three review verdicts, shows another word as itself, and says nothing for none", () => {
    expect(verdictView("pass")).toEqual({ label: "Pass", tone: "ok" });
    expect(verdictView("needs-fix")).toEqual({ label: "Needs fix", tone: "warn" });
    expect(verdictView("fail")).toEqual({ label: "Fail", tone: "bad" });
    expect(verdictView("checkpoint")).toEqual({ label: "checkpoint", tone: "plain" });
    for (const none of [null, undefined, "", 5]) expect(verdictView(none)).toBeNull();
  });
  it("knows which roles review", () => {
    expect(isReviewer("code-reviewer")).toBe(true);
    expect(isReviewer("executor")).toBe(false);
  });
});

// D#37 (issue #828) criterion 2: the Role picker's options are ROLE_WORDS' own keys, each named by titleOf.
describe("ROLE_OPTIONS", () => {
  it("is every role titleOf knows, in its own order, each named by titleOf", () => {
    expect(ROLE_OPTIONS).toEqual([
      "project-manager", "technical-architect", "product-owner", "performance-expert", "security-expert", "cost-analyst",
      "executor", "check-runner", "code-reviewer", "acceptance-tester", "security-reviewer", "debater", "accessibility-reviewer",
      "browser-tester", "deploy-verifier", "proposal-verifier", "discovery-analyst",
    ]);
    for (const role of ROLE_OPTIONS) expect(titleOf(role)).not.toBe(role);
    expect(ROLE_OPTIONS).toContain("executor");
    expect(titleOf("executor")).toBe("Build · Executor");
  });
});

// D#37 (issue #828) criterion 1: the row's second line.
describe("workItemLineText", () => {
  it("is '#<issue_number> <title>', or just whichever one is present, or '' for neither", () => {
    expect(workItemLineText({ issue_number: 912, title: "Show which work item each run is for" })).toBe("#912 Show which work item each run is for");
    expect(workItemLineText({ issue_number: 912, title: null })).toBe("#912");
    expect(workItemLineText({ issue_number: null, title: "No issue number" })).toBe("No issue number");
    expect(workItemLineText({ issue_number: null, title: null })).toBe("");
    expect(workItemLineText(null)).toBe("");
    expect(workItemLineText(undefined)).toBe("");
    expect(workItemLineText({ issue_number: 0, title: "" })).toBe("");
  });
});

describe("duration", () => {
  it("measures a finished run between its two instants and a live run to the server's clock", () => {
    expect(durationText(REVIEW.run, REVIEW.server_time)).toBe("12m 30s");
    expect(durationText({ started_at: "2026-10-03T10:00:00Z", ended_at: null }, "2026-10-03T10:00:42Z")).toBe("42s");
    expect(durationText({ started_at: "2026-10-03T10:00:00Z", ended_at: "2026-10-03T12:05:00Z" }, "")).toBe("2h 05m");
  });
  it("says nothing when the run never started or the times are wrong", () => {
    expect(durationText({ started_at: null, ended_at: null }, "2026-10-03T10:00:00Z")).toBeNull();
    expect(durationText({ started_at: "2026-10-03T10:10:00Z", ended_at: "2026-10-03T10:00:00Z" }, "")).toBeNull();
    expect(durationText({ started_at: "nope", ended_at: null }, "also nope")).toBeNull();
  });
});

describe("cost: model and compute are separate, each with whose bill it is on", () => {
  it("shows a customer-key run's model usage with its tokens and key, and compute apart", () => {
    const [model, compute] = costRows(REVIEW.cost, "succeeded");
    expect(model).toMatchObject({ key: "model", label: "Model usage", value: "$1.2345", bill: "On your Anthropic key", detail: "182,000 in, 9,400 out" });
    expect(compute).toMatchObject({ key: "compute", label: "Sandbox compute", value: "$0.0412", bill: "Sandbox compute, billed to the workspace" });
  });
  it("shows an operator-subscription run as no per-token charge, on the operator's subscription", () => {
    const [model] = costRows(EXEC.cost, "succeeded");
    expect(model).toMatchObject({ value: "No per-token charge", bill: "On the operator's subscription" });
  });
  it("names the gateway key too", () => {
    expect(costRows({ model: { usd: 2, source: "customer_gateway" }, compute: {} }, "succeeded")[0].bill).toBe("On your AI Gateway key");
  });
  it("says counting or settled-later while a run goes, and not recorded once it ended with nothing", () => {
    const live = costRows(BARE.cost, "running");
    expect(live[0].value).toBe("Counting…");
    expect(live[1].value).toBe("Settled when the run ends");
    const done = costRows(BARE.cost, "failed");
    expect(done.map((r) => r.value)).toEqual(["Not recorded", "Not recorded"]);
    expect(done.every((r) => r.bill === null)).toBe(true);
  });
  it("copes with a missing cost object", () => {
    expect(costRows(undefined, "succeeded").map((r) => r.value)).toEqual(["Not recorded", "Not recorded"]);
  });
});

describe("facts and links", () => {
  it("lists what was recorded: model, the 7-character head commit, the limits now set", () => {
    const rows = factRows(REVIEW);
    expect(rows.find((r) => r[0] === "Model")[1]).toBe("sonnet-5");
    expect(rows.find((r) => r[0] === "Head commit")).toEqual(["Head commit", "9b708c1", REVIEW.run.head_sha]);
    expect(rows.find((r) => r[0] === "Limits now set for this role")[1]).toContain("Time 60 min");
    expect(rows.find((r) => r[0] === "Limits now set for this role")[1]).toContain("Auto resume on");
  });
  it("lists nothing about model or commit when none was recorded", () => {
    const rows = factRows(BARE);
    expect(rows.map((r) => r[0])).toEqual(["Limits now set for this role"]);
  });
  it("names the execution mode with the Repos picker's own words, held equal to COPY", () => {
    expect(factRows(RUNNER).find((r) => r[0] === "Runs in")).toEqual(["Runs in", "Local-only"]);
    expect(factRows(EXEC).find((r) => r[0] === "Runs in")).toEqual(["Runs in", "Sandbox"]);
    expect(factRows({ run: { ...RUNNER.run, execution_mode: "runner_verified" } }).find((r) => r[0] === "Runs in")).toEqual(["Runs in", "Cloud-verified"]);
    expect(factRows(RUNNER).find((r) => r[0] === "Runs in")[1]).toBe(COPY.modeLocalOnly);
    expect(factRows(EXEC).find((r) => r[0] === "Runs in")[1]).toBe(COPY.modeSandbox);
    expect(factRows({ run: { ...RUNNER.run, execution_mode: "runner_verified" } }).find((r) => r[0] === "Runs in")[1]).toBe(COPY.modeCloudVerified);
  });
  it("falls back to plain words for a mode it does not know, and shows no row when none was recorded", () => {
    expect(factRows({ run: { ...RUNNER.run, execution_mode: "some_new_mode" } }).find((r) => r[0] === "Runs in")).toEqual(["Runs in", "some new mode"]);
    expect(factRows(BARE).find((r) => r[0] === "Runs in")).toBeUndefined();
    expect(factRows({ run: { ...RUNNER.run, execution_mode: "" } }).find((r) => r[0] === "Runs in")).toBeUndefined();
    expect(factRows({ run: { ...RUNNER.run, execution_mode: undefined } }).find((r) => r[0] === "Runs in")).toBeUndefined();
  });
  it("links the issue and the PR only when the repo and the numbers are recorded and safe", () => {
    expect(githubLinks(REVIEW)).toEqual([
      { label: "Issue #42", href: "https://github.com/acme/docs/issues/42" },
      { label: "PR #57", href: "https://github.com/acme/docs/pull/57" },
    ]);
    expect(githubLinks(BARE)).toEqual([]);
    expect(githubLinks({ work_item: { repo: { owner: "a/b", name: "docs" }, issue_number: 1 }, pr_number: 2 })).toEqual([]);
    expect(githubLinks({ work_item: { repo: { owner: "acme", name: "docs" }, issue_number: null }, pr_number: 0 })).toEqual([]);
    expect(githubLinks({ work_item: { repo: null, issue_number: 5 }, pr_number: 5 })).toEqual([]);
  });
  it("never links a pull request whose number is the issue's own (an executor's dispatch target is the issue)", () => {
    const item = { repo: { owner: "acme", name: "docs" }, issue_number: 64 };
    expect(githubLinks({ work_item: item, pr_number: 64 })).toEqual([{ label: "Issue #64", href: "https://github.com/acme/docs/issues/64" }]);
    expect(githubLinks({ work_item: item, pr_number: 70 }).map((l) => l.label)).toEqual(["Issue #64", "PR #70"]);
  });
});

describe("linked runs", () => {
  const run = { id: "00000000-0000-4000-8000-000000000001", role: "code-reviewer", status: "killed_spend" };
  it("names the status with the Runs app's own label", () => {
    expect(linkedRunText("Continues", run)).toBe("Continues: Review · Code reviewer, Stopped at the spend limit");
  });
  it("uses STATUS_LABELS for every status it knows", () => {
    for (const key of Object.keys(STATUS_LABELS)) {
      expect(linkedRunText("Continues", { ...run, status: key })).toBe("Continues: Review · Code reviewer, " + STATUS_LABELS[key]);
    }
    expect(linkedRunText("Continues", { ...run, status: "succeeded" })).toBe("Continues: Review · Code reviewer, Succeeded");
    expect(linkedRunText("Continues", { ...run, status: "timed_out" })).toBe("Continues: Review · Code reviewer, Timed out");
    expect(linkedRunText("Continues", { ...run, status: "refused_spend" })).toBe("Continues: Review · Code reviewer, Not started");
    expect(linkedRunText("Continues", { ...run, status: "pending" })).toBe("Continues: Review · Code reviewer, Waiting");
  });
  it("falls back to plain words for a status it does not know, inventing nothing", () => {
    expect(linkedRunText("Continues", { ...run, status: "some_new_state" })).toBe("Continues: Review · Code reviewer, some new state");
    expect(linkedRunText("Continues", { ...run, status: "" })).toBe("Continues: Review · Code reviewer, ");
  });
});

describe("failure reason", () => {
  it("says why a run failed in a fixed sentence per known code, and names an unknown code safely", () => {
    expect(failureText({ failure_reason: "sandbox_busy" })).toMatch(/still using this item's sandbox/);
    expect(failureText({ failure_reason: "sandbox_error" })).toMatch(/sandbox could not be created or started/);
    // D#483 S5-k3b-2c: an attempt our servers had room for is not a failure and not the person's cancel; the approved fixed line.
    expect(failureText({ failure_reason: "provider_capacity" })).toBe("Ended before it started: our servers were full. The item is waiting for room.");
    expect(failureText({ failure_reason: "brand_new_code" })).toBe("The run failed (reason code: brand_new_code).");
    expect(failureText({ failure_reason: "<b>x</b>" })).toBe("The run failed (reason code: bxb).");
  });
  it("a refused run whose code has no sentence was not started, not failed", () => {
    const refused = (failure_reason) => failureText({ run: { status: "refused_spend" }, failure_reason });
    expect(refused("brand_new_code")).toBe("This run was not started (reason code: brand_new_code).");
    expect(refused("<b>x</b>")).toBe("This run was not started (reason code: bxb).");
    expect(refused("")).toBeNull();
  });
  it("says nothing for a run that recorded no reason", () => {
    for (const none of [{ failure_reason: null }, {}, { failure_reason: "" }, { failure_reason: 5 }, null, undefined]) expect(failureText(none)).toBeNull();
    expect(failureText(EXEC)).toBeNull();
  });
});

describe("readInsight", () => {
  it("accepts every fixture and keeps what it needs", () => {
    for (const f of [REVIEW, EXEC, BARE]) expect(readInsight(f)).not.toBeNull();
    expect(readInsight(REVIEW).outcome.findings).toHaveLength(2);
    expect(readInsight(BARE).outcome).toBeNull();
  });
  it("refuses a body that is not an insight (the run row the detail loads is not one)", () => {
    for (const bad of [null, undefined, "x", [], {}, { id: "1", role: "build", status: "running" }, { run: { id: "1", role: "x", status: "y" } }, { run: { id: 1 }, lines: [], cost: {} }]) {
      expect(readInsight(bad)).toBeNull();
    }
  });
  it("drops malformed lines, linked runs and findings instead of failing", () => {
    const got = readInsight({
      ...REVIEW,
      lines: [{ at: "2026-10-03T10:00:00.000Z", text: "ok" }, { text: "no time" }, null, 5],
      parent: { id: "bad" },
      children: [{ id: "x" }, EXEC.children[0]],
      outcome: { ...REVIEW.outcome, findings: ["fine", 3, null, { a: 1 }] },
    });
    expect(got.lines).toHaveLength(1);
    expect(got.parent).toBeNull();
    expect(got.children).toHaveLength(1);
    expect(got.outcome.findings).toEqual(["fine"]);
  });
  it("never lets the tool's two-word name through, however it is spelled", () => {
    const got = readInsight({
      ...REVIEW,
      outcome: { ...REVIEW.outcome, summary: "Claude​ Code found it", findings: ["claude_code", "CLAUDE-CODE", "Claude&nbsp;Code"] },
      lines: [{ at: "2026-10-03T10:00:00.000Z", text: "Ran: echo Claude   Code" }],
    });
    const all = JSON.stringify(got);
    expect(all).not.toMatch(/claude[\s_\-. ​]*code/i);
    expect(got.outcome.summary).toBe("Claude found it");
  });
});

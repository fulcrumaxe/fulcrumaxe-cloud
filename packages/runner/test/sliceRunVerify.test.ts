import { describe, expect, it } from "vitest";
import { parseSliceFacts, runOfSliceFacts, sliceFactsOf } from "../src/sliceRun.js";
import { sandboxVerifyMcpConfig } from "../src/sandboxVerify.js";
import type { ExecutionRun } from "../src/executionTarget.js";

/** D#6 P5: a sliced verifier run carries its launch spec through the workflow's facts, and nothing but a method and a bare https origin. */
const run: ExecutionRun = {
  id: "11111111-1111-4111-8111-111111111111", accountId: "22222222-2222-4222-8222-222222222222", repoId: "33333333-3333-4333-8333-333333333333",
  role: "deploy-verifier", product: "team", roleCard: "rc", prompt: "p", model: "sonnet-5", capUsd: 5,
  spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground", estimateModelUsd: 1, monthlyModelBudgetUsd: 10, perSpawnCapUsd: 5 },
  verify: { method: "playwright_sandbox", baseUrl: "https://app.example.test" },
};

describe("slice facts carry the verifier's launch spec", () => {
  it("round trips through JSON", () => {
    const facts = parseSliceFacts(JSON.parse(JSON.stringify(sliceFactsOf(run))));
    expect(facts).toBeDefined();
    expect(runOfSliceFacts(run.accountId, run.id, facts!).verify).toEqual(run.verify);
  });

  it("carries the journeys that need a reload, into the server's arguments", () => {
    const verify = { ...run.verify!, reload: ["c1", "c3"] };
    const facts = parseSliceFacts(JSON.parse(JSON.stringify(sliceFactsOf({ ...run, verify }))));
    expect(runOfSliceFacts(run.accountId, run.id, facts!).verify).toEqual(verify);
    expect(JSON.stringify(sandboxVerifyMcpConfig(verify))).toContain('"--reload","c1,c3"');
    expect(JSON.stringify(sandboxVerifyMcpConfig(run.verify!))).not.toContain("--reload");
  });

  it("carries the check's journey ids the same way", () => {
    const verify = { ...run.verify!, journeys: ["c1", "c2"], reload: ["c2"] };
    const facts = parseSliceFacts(JSON.parse(JSON.stringify(sliceFactsOf({ ...run, verify }))));
    expect(runOfSliceFacts(run.accountId, run.id, facts!).verify).toEqual(verify);
    expect(JSON.stringify(sandboxVerifyMcpConfig(verify))).toContain('"--journeys","c1,c2"');
    expect(parseSliceFacts(JSON.parse(JSON.stringify(sliceFactsOf({ ...run, verify: { ...verify, journeys: ["../x"] } }))))).toBeUndefined();
  });

  it.each([
    ["a list that is not ids", { method: "playwright_sandbox", baseUrl: "https://app.example.test", reload: ["../x"] }],
    ["another method", { method: "playwright_runner", baseUrl: "https://app.example.test" }],
    ["a plain http address", { method: "playwright_sandbox", baseUrl: "http://app.example.test" }],
    ["an address with a path", { method: "playwright_sandbox", baseUrl: "https://app.example.test/x" }],
    ["an extra key", { method: "playwright_sandbox", baseUrl: "https://app.example.test", sessionToken: "a.b.c" }],
    ["not an object", "playwright_sandbox"],
  ])("refuses %s", (_label, verify) => {
    const facts = { ...(JSON.parse(JSON.stringify(sliceFactsOf(run))) as object), verify };
    expect(parseSliceFacts(facts)).toBeUndefined();
  });
});

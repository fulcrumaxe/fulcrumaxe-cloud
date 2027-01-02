import { describe, expect, it, vi } from "vitest";
import { startReviewerBody, type ReviewCtx } from "./advanceReviewSteps";

/** What the step that starts a review tells it about the reviews before it, from the stored answers, the same on the cloud and on a person's own machine. */
const WHO = { accountId: "a", userId: "u", workItemId: "w", haltEpoch: 0 };
const HEAD = "b".repeat(40);
const BEFORE = "c".repeat(40);
const PR = { number: 41, headSha: HEAD, branch: "fx/issue-7", baseRef: "main" };
const NARROWED = "On code unchanged since then, these and no others";
const FIRST = "Look for product faults first";

function fixture(executionMode: string, earlier?: Array<{ role: string; envelope: Record<string, unknown>; comparable?: boolean }>) {
  const started = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, runId: "r1" }));
  const asked = vi.fn(async (..._args: unknown[]) => (earlier ?? []).map((e) => ({ comparable: true, ...e, runId: "r0", headSha: BEFORE })));
  const recorded = vi.fn(async (..._args: unknown[]) => undefined);
  const worker = {
    advanceLoadSpecText: async () => ({ version: 3, body: "1. The list can be refreshed." }),
    advanceStartRun: started,
    advanceRecordEvent: recorded,
    ...(earlier ? { advanceEarlierReviews: asked } : {}),
  };
  const ctx = { repoId: "r", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", tier: "t", specVersion: 3, debaterEnabled: false, executionMode, fixRoundsStarted: 1 } as unknown as ReviewCtx;
  const prompt = (): string => (started.mock.calls[0]!.at(-1) as { prompt: string }).prompt;
  return { worker: worker as never, ctx, prompt, asked, recorded };
}

describe.each(["sandbox", "runner_local"])("what a later review is told (%s)", (mode) => {
  it.each(["code-reviewer", "acceptance-tester"])("%s: its own finished review narrows what blocks and hands on its findings", async (role) => {
    const f = fixture(mode, [{ role, envelope: { verdict: "needs-fix", findings: ["queue.js:291 - the old error stays"], summary: "s" } }]);
    await startReviewerBody(f.worker, WHO, f.ctx, PR, role, []);
    expect(f.asked).toHaveBeenCalledWith(WHO, { headSha: HEAD, prNumber: 41, specVersion: 3 });
    // The start says which Spec version it was made on, so that the next review can tell.
    expect(f.recorded).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "review_started", prNumber: 41, reasons: [role.replace("-", "_"), "spec_v3"] }));
    expect(f.prompt()).toContain(NARROWED);
    expect(f.prompt()).toContain(`git diff --no-ext-diff --no-textconv --text ${BEFORE} HEAD`);
    expect(f.prompt()).toContain("queue.js:291 - the old error stays");
    expect(f.prompt()).not.toContain(FIRST);
  });

  it.each([
    ["could not verify", { verdict: "unverifiable", summary: "no suite" }],
    ["was cut off", { verdict: "review_incomplete", findings: ["a.ts:1 - half"] }],
    ["failed in its environment", { verdict: "needs-fix", findings: ["a.ts:1 - half"], environment_failure: true }],
    ["gave findings and no verdict", { findings: ["a.ts:1 - half"] }],
  ] as const)("after one that %s nothing is narrowed", async (_l, envelope) => {
    const f = fixture(mode, [{ role: "code-reviewer", envelope: { ...envelope } }]);
    await startReviewerBody(f.worker, WHO, f.ctx, PR, "code-reviewer", []);
    expect(f.prompt()).toContain(FIRST);
    expect(f.prompt()).not.toContain(NARROWED);
  });

  it("a finished review that may not be compared (another pull request or Spec version, or one the merge check would not count) narrows nothing and is still handed on", async () => {
    const f = fixture(mode, [{ role: "code-reviewer", comparable: false, envelope: { verdict: "needs-fix", findings: ["a.ts:1 - seen before"] } }]);
    await startReviewerBody(f.worker, WHO, f.ctx, PR, "code-reviewer", []);
    expect(f.prompt()).toContain(FIRST);
    expect(f.prompt()).not.toContain(NARROWED);
    expect(f.prompt()).toContain("a.ts:1 - seen before");
  });

  it("with no earlier review to be had it is a first look", async () => {
    for (const f of [fixture(mode, []), fixture(mode)]) {
      await startReviewerBody(f.worker, WHO, f.ctx, PR, "code-reviewer", []);
      expect(f.prompt()).toContain(FIRST);
      expect(f.prompt()).not.toContain(NARROWED);
    }
  });

  it.each(["security-reviewer", "debater"])("%s is not told, and nothing is looked up for it", async (role) => {
    const f = fixture(mode, [{ role: "code-reviewer", envelope: { verdict: "pass", summary: "fine" } }]);
    await startReviewerBody(f.worker, WHO, f.ctx, PR, role, []);
    expect(f.asked).not.toHaveBeenCalled();
    expect(f.prompt()).not.toContain(NARROWED);
  });
});

describe("the review of a merge commit alone", () => {
  it("looks nothing up", async () => {
    const f = fixture("sandbox", [{ role: "code-reviewer", envelope: { verdict: "pass" } }]);
    const delta = { mergeCommitSha: HEAD, parents: [BEFORE, "d".repeat(40)] as const, parentRoles: ["pr_side", "main_side"] as const, changedFiles: ["src/a.ts"], trigger: "refresh_overlap" as const };
    await startReviewerBody(f.worker, WHO, f.ctx, PR, "code-reviewer", [], 0, 0, delta);
    expect(f.asked).not.toHaveBeenCalled();
    expect(f.prompt()).not.toContain(FIRST);
  });
});

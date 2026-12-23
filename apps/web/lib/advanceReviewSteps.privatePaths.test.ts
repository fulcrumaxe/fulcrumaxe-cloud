import { describe, expect, it, vi } from "vitest";
import { startLightSpecBody } from "./advanceLightSteps";
import { startFixBody, startReviewerBody, type ReviewCtx } from "./advanceReviewSteps";

/**
 * A repository paired with a public one: the builder is forbidden to edit the private-only paths, so a Spec that asks for work there is built without it.
 * The reviewers and the fix round must be told the same rule, or they fail the build for leaving out what it was forbidden to do.
 */
const WHO = { accountId: "a", userId: "u", workItemId: "w", haltEpoch: 0 };
const HEAD = "b".repeat(40);
const SPEC = "1. The page shows the year. 2. tools/private/run.sh prints it.";
const PR = { number: 41, headSha: HEAD, branch: "fx/issue-7", baseRef: "main" };
const PRIVATE = ["tools/private/", "notes/internal/"];

function fixture(executionMode: string, privatePaths?: string[]) {
  const started = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, runId: "r1" }));
  const worker = {
    advanceLoadSpecText: async () => ({ version: 3, body: SPEC, ...(privatePaths ? { privatePaths } : {}) }),
    advanceRunOutcome: async () => ({ status: "succeeded", done: true, envelope: { verdict: "needs-fix", findings: ["a.ts:1 - bad"], summary: "s" } }),
    advanceStartFix: started,
    advanceStartRun: started,
    advanceRecordEvent: async () => undefined,
  };
  const ctx = { repoId: "r", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", tier: "t", specVersion: 3, debaterEnabled: false, executionMode } as unknown as ReviewCtx;
  const prompt = (): string => (started.mock.calls[0]!.at(-1) as { prompt: string }).prompt;
  return { worker: worker as never, ctx, prompt };
}

describe("reviewers of a paired repository are told the builder's private-only rule", () => {
  for (const role of ["code-reviewer", "acceptance-tester", "security-reviewer", "debater"]) {
    for (const mode of ["sandbox", "runner_local"]) {
      it(`${role} (${mode}): the private paths, that the builder could not edit them, and that their absence is not a finding`, async () => {
        const f = fixture(mode, PRIVATE);
        await startReviewerBody(f.worker, WHO, f.ctx, PR, role, []);
        expect(f.prompt()).toContain("`tools/private/`, `notes/internal/`");
        expect(f.prompt()).toContain("The builder was not allowed to create, change or delete a file under them");
        expect(f.prompt()).toContain("is not missing from this change");
        expect(f.prompt()).toContain("Left for a person");
      });
    }
  }

  it("the review of a merge commit alone gets the same rule", async () => {
    const f = fixture("sandbox", PRIVATE);
    const delta = { mergeCommitSha: HEAD, parents: ["c".repeat(40), "d".repeat(40)] as const, parentRoles: ["pr_side", "main_side"] as const, changedFiles: ["src/a.ts"], trigger: "refresh_overlap" as const };
    await startReviewerBody(f.worker, WHO, f.ctx, PR, "code-reviewer", [], 0, 0, delta);
    expect(f.prompt()).toContain("`tools/private/`, `notes/internal/`");
    expect(f.prompt()).toContain("Left for a person");
  });

  it("the short Spec's writer is told, in a paired repository only", async () => {
    for (const paths of [PRIVATE, []]) {
      const f = fixture("sandbox");
      await startLightSpecBody({ ...(f.worker as object), advancePrivatePaths: async () => paths } as never, WHO, { category: "small", title: "t", body: "b" }, "act");
      if (paths.length > 0) expect(f.prompt()).toContain("Left for a person (private paths, not built here):");
      else expect(f.prompt()).not.toContain("private-only");
    }
  });

  it("an unpaired repository's review prompt says nothing about it", async () => {
    const f = fixture("sandbox");
    await startReviewerBody(f.worker, WHO, f.ctx, PR, "code-reviewer", []);
    expect(f.prompt()).not.toContain("private-only");
  });

  for (const mode of ["sandbox", "runner_local"]) {
    it(`only the round answering a refused publish (${mode}) is told to put such a file back`, async () => {
      const f = fixture(mode, PRIVATE);
      await startFixBody(f.worker, WHO, f.ctx, PR, "act", 1, [], 0, 0, false, true);
      expect(f.prompt()).toContain("Do not create, change or delete a file under them");
      expect(f.prompt()).toContain("put that file back");
    });

    it(`a fix round (${mode}) is told not to add changes under them`, async () => {
      const f = fixture(mode, PRIVATE);
      await startFixBody(f.worker, WHO, f.ctx, PR, "act", 1, [{ role: "code-reviewer", runId: "x" }]);
      expect(f.prompt()).toContain("`tools/private/`, `notes/internal/`");
      expect(f.prompt()).toContain("Do not create, change or delete a file under them");
      expect(f.prompt()).not.toContain("put that file back");
    });
  }
});

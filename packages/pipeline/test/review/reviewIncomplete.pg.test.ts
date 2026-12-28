import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REVIEW_INCOMPLETE, mergeReviewNote, type ReviewNote } from "@fx/core/src/work-items/reviewNote.js";
import { reviewerUnverifiableSentence } from "@fx/core/src/work-items/activity.js";
import { readReviewHold } from "@fx/core/src/work-items/reviewHold.js";
import { listDriverEvents } from "@fx/core/src/work-items/driverEvents.js";
import { readUnverifiableStop } from "@fx/core/src/work-items/criteriaVerification.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { gateReviewerReasons, loadRunsOnSha, type GatedRole } from "../../src/build/mergeGate.js";
import { createCiGate } from "../../src/review/ciWait.js";
import { recordRound } from "../../src/review/roundDecision.js";
import { readVerdict, type GatheredVerdict } from "../../src/review/verdicts.js";
import { discussingItem } from "../plan/helpers/panelFixtures.js";
import { createFakeExecutionTarget } from "../build/helpers/fakeExecutionTarget.js";
import { seedAccount, seedRepo } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";
import { fakeGitHubRest, freshRepo, type FakeRepoState } from "./helpers/fakeGitHubRest.js";

/**
 * [pg] A continued review with an open point nobody explicitly said it checked is never a pass, whatever the run wrote and whatever else is green. One table over
 * every reviewer role, spelling of the verdict, way of not answering and CI result, through the round decision and the merge gate's own reading of the runs.
 */
const h = pgHarness();
const HEAD = "a".repeat(40);
const PR = 41;
const registry = { sandbox: createFakeExecutionTarget().target };
type Role = GatedRole;
const ROLES: readonly Role[] = ["code-reviewer", "security-reviewer", "acceptance-tester", "debater"];
const WORDS: ReadonlyArray<string | undefined> = ["pass", "PASS", "Pass", " pass ", "needs-fix", "fail", "unverifiable", "", undefined];
const NOTE: ReviewNote = { findings: [], open: ["tenant isolation"], checked: ["the diff"] };
const SHOWN = new Set(["O1"]);
/** Every way of leaving the point unanswered. */
const UNANSWERED: ReadonlyArray<[string, unknown]> = [
  ["nothing", undefined],
  ["says not checked", [{ id: "O1", result: "not checked" }]],
  ["checked false", [{ id: "O1", checked: false, result: "ran out of time" }]],
  ["checked as a word", [{ id: "O1", checked: "true", result: "looked" }]],
];

async function world(ci: "success" | "failure"): Promise<{ accountId: string; workItemId: string; gh: FakeRepoState }> {
  const accountId = randomUUID();
  const repoId = randomUUID();
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("UPDATE repos SET gh_owner = 'customer-co', gh_name = 'storefront' WHERE id = $1", [repoId]);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year.", category: "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'pr_opened', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
  const body = "1. The footer shows the year.";
  await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', '{\"acceptance_files\":[\"*\",\"src/**\"]}')", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex")]);
  return { accountId, workItemId, gh: freshRepo({ owner: "customer-co", name: "storefront", prNumber: PR, headSha: HEAD, checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: ci }] } }) };
}

async function run(w: { accountId: string; workItemId: string }, role: Role, envelope: Record<string, unknown>): Promise<GatheredVerdict> {
  const id = randomUUID();
  await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, role, JSON.stringify(envelope), HEAD]);
  const v = readVerdict("succeeded", envelope);
  return { role, runId: id, verdict: v.verdict, ...(v.unverifiable ? { unverifiable: true } : {}), ...(v.environmentFailure ? { environmentFailure: true } : {}), ...(role === "debater" ? { debatedRole: "code-reviewer" as const } : {}) };
}

/** A round in which every required reviewer but `role` passes, and `role` answered with `envelope`. */
async function round(role: Role, envelope: Record<string, unknown>, ci: "success" | "failure") {
  const w = await world(ci);
  const required: Role[] = role === "debater" ? ["code-reviewer"] : [...new Set<Role>(["code-reviewer", role])];
  const verdicts = [await run(w, role, envelope)];
  for (const other of required.filter((r) => r !== role)) verdicts.push(await run(w, other, { verdict: "pass" }));
  const out = await recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: required, verdicts }, createCiGate({ pool: h.runWriterPool, openHttp: async () => fakeGitHubRest(w.gh) }));
  const stage = (await h.admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1", [w.workItemId])).rows[0]!.stage;
  const reasons = async () => gateReviewerReasons(required, await loadRunsOnSha(h.runWriterPool, w.accountId, w.workItemId, HEAD), "cloud");
  return { w, out, stage, reasons, verdicts };
}

describe("an open point nobody said they checked", () => {
  it("control: with the point answered by an explicit yes, a pass is a pass, and green checks still cover a tester's `unverifiable`", async () => {
    const answered = mergeReviewNote({ verdict: "pass", findings: [], answered: [{ id: "O1", checked: true, result: "done" }] }, NOTE, SHOWN);
    for (const role of ROLES.filter((r) => r !== "debater")) {
      const got = await round(role, answered, "success");
      expect([got.out.decision, await got.reasons()], role).toEqual(["all_passed", []]);
    }
    const covered = await round("acceptance-tester", { verdict: "unverifiable", unverifiable: [{ criterion: "c", reason: "r" }] }, "success");
    expect(covered.out.decision).toBe("all_passed");
  });

  for (const role of ROLES) {
    for (const ci of ["success", "failure"] as const) {
      it(`${role}, checks ${ci}: never all_passed or ready`, async () => {
        for (const word of WORDS) {
          for (const [how, answered] of UNANSWERED) {
            const label = `${JSON.stringify(word)} / ${how}`;
            const envelope = mergeReviewNote({ ...(word === undefined ? {} : { verdict: word }), findings: [], answered }, NOTE, SHOWN);
            expect(envelope.verdict, label).toBe(REVIEW_INCOMPLETE);
            const got = await round(role, envelope, ci);
            expect([got.out.decision, got.stage], label).toEqual(["unverifiable", "needs_human"]);
            // Nothing is recorded for the unfinished review itself; with a red check another reviewer's pass may be recorded as needs-fix, never as a pass.
            expect(got.out.recorded.filter((r) => r.runId === got.verdicts[0]!.runId || r.verdict === "pass"), label).toEqual([]);
            expect(await got.reasons(), label).toContain(`verdict_not_pass_${role.replace("-", "_")}`);
          }
        }
      }, 120_000);
    }

    it(`${role}: a later plain pass of the same role on the same commit does not stand in`, async () => {
      const got = await round(role, mergeReviewNote({ verdict: "pass" }, NOTE, SHOWN), "success");
      await run(got.w, role, { verdict: "pass" });
      expect(await got.reasons()).toContain(`verdict_not_pass_${role.replace("-", "_")}`);
    });
  }

  it("beside another role's plain `unverifiable` there is nothing to confirm", async () => {
    const got = await round("acceptance-tester", mergeReviewNote({ verdict: "pass" }, NOTE, SHOWN), "success");
    await run(got.w, "code-reviewer", { verdict: "unverifiable", unverifiable: [{ criterion: "c", reason: "r" }] });
    expect(await withTenant(h.runWriterPool, got.w.accountId, (c) => readUnverifiableStop(c, got.w.workItemId))).toBeNull();
  });

  it.each(["success", "failure"] as const)("beside it, a reviewer that could not run the tests has no verdict recorded either, checks %s", async (ci) => {
    const w = await world(ci);
    const open = await run(w, "acceptance-tester", mergeReviewNote({ verdict: "pass" }, NOTE, SHOWN));
    const broken = await run(w, "code-reviewer", { verdict: "fail", environment_failure: true });
    const out = await recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: ["code-reviewer", "acceptance-tester"], verdicts: [open, broken] }, createCiGate({ pool: h.runWriterPool, openHttp: async () => fakeGitHubRest(w.gh) }));
    expect([out.decision, out.recorded]).toEqual(["unverifiable", []]);
    expect((await h.admin.query("SELECT 1 FROM work_item_transitions WHERE work_item_id = $1 AND reviewer IS NOT NULL", [w.workItemId])).rows).toEqual([]);
    const event = (await withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId))).find((e) => e.code === "reviewer_unverifiable")!;
    expect(event.reasons).toEqual(["acceptance_tester", REVIEW_INCOMPLETE, "environment_failure"]);
    expect(event.run_id).toBe(open.runId);
  });

  it("a review that did not finish and could not run the tests either shows its open points", async () => {
    const got = await round("code-reviewer", mergeReviewNote({ verdict: "fail", environment_failure: true }, NOTE, SHOWN), "success");
    expect([got.out.decision, got.stage]).toEqual(["unverifiable", "needs_human"]);
    const event = (await withTenant(h.runWriterPool, got.w.accountId, (c) => listDriverEvents(c, got.w.workItemId))).find((e) => e.code === "reviewer_unverifiable")!;
    expect(event.reasons).toEqual(["code_reviewer", REVIEW_INCOMPLETE, "environment_failure"]);
    const sentence = reviewerUnverifiableSentence(event.reasons, [{ criterion: "O1: tenant isolation", reason: "left open" }]);
    expect(sentence).toContain("could not run the tests");
    expect(sentence).toContain("1. O1: tenant isolation");
  });

  it("the person is told the points, and is offered no button that would stand in for the check", async () => {
    const got = await round("acceptance-tester", mergeReviewNote({ verdict: "pass" }, NOTE, SHOWN), "success");
    const event = (await withTenant(h.runWriterPool, got.w.accountId, (c) => listDriverEvents(c, got.w.workItemId))).find((e) => e.code === "reviewer_unverifiable")!;
    expect(event.reasons).toEqual(["acceptance_tester", REVIEW_INCOMPLETE]);
    const stored = (await h.admin.query<{ list: unknown }>("SELECT envelope -> 'unverifiable' AS list FROM agent_runs WHERE id = $1", [got.verdicts[0]!.runId])).rows[0]!.list;
    expect(reviewerUnverifiableSentence(event.reasons, stored)).toContain("1. O1: tenant isolation");
    expect(await withTenant(h.runWriterPool, got.w.accountId, (c) => readReviewHold(c, got.w.workItemId))).toBe(false);
  });
});

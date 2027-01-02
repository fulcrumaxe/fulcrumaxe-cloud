import { protectedFileReason } from "@fx/core/src/work-items/driverEvents.js";
import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportError } from "@fx/telemetry";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { listDriverEvents, listHeadRemovals } from "@fx/core/src/work-items/driverEvents.js";
import { queueAgainPending } from "@fx/core/src/work-items/queueIntent.js";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "../../../github/src/mergeGateGraphql.js";
import { clearMergeQueueModeCache } from "../../src/build/githubMergePort.js";
import { applyQueueEvent } from "../../src/mergeQueue/index.js";
import { recordMergeReceipt, runMergeGateForItem } from "../../src/review/mergeGateRun.js";
import { parseQueueJumpSettings } from "../../src/review/queueJump.js";
import { loadReviewContext, loadSpecText } from "../../src/review/context.js";
import { REVIEW_STATUS_CONTEXT } from "../../src/review/githubReads.js";
import { discussingItem } from "../plan/helpers/panelFixtures.js";
import { seedAccount, seedRepo } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";
import { FAKE_MERGE_BASE, fakeGitHubRest, freshRepo, type FakeRepoState } from "./helpers/fakeGitHubRest.js";

/**
 * D#483 P3 [pg]: the merge gate for one work item with the real GitHub port, over a fake GitHub that answers like the
 * real one (see helpers/fakeGitHubRest.ts) and real agent_runs rows. The rules under test: the commit status
 * `fulcrumaxe/review` is posted only when every required reviewer passed on THAT head by our records; the gate then
 * still needs CI (a repository's own checks must pass too), the repository's auto-merge setting exactly true, and
 * every outcome is recorded as facts.
 */
vi.mock("@fx/telemetry", async (original) => ({ ...(await original<typeof import("@fx/telemetry")>()), reportError: vi.fn() }));

const h = pgHarness();
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

interface World {
  accountId: string;
  workItemId: string;
  repoId: string;
  gh: FakeRepoState;
}

/** A list wide enough that the tests about other things never leave it. */
const ANY_PATH = ["*", "src/**", "docs/**", "sql/**", "app/**", "apps/**", "lib/**", "packages/**", "test/**", "tests/**", "config/**", "scripts/**", "db/**"];

async function world(opts: { kind?: "feature" | "critical"; settings?: Record<string, unknown>; provenance?: string; debaterMode?: string; repo?: Partial<FakeRepoState>; list?: unknown } = {}): Promise<World> {
  const accountId = randomUUID();
  const repoId = randomUUID();
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = $2::jsonb WHERE id = $1", [repoId, JSON.stringify(opts.settings ?? { autoMerge: true })]);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: opts.kind ?? "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'pr_opened', provenance = $3 WHERE id = $1", [workItemId, repoId, opts.provenance ?? "internal"]);
  const body = "1. The footer shows the year.";
  await h.admin.query(
    "INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', $5::jsonb)",
    [accountId, workItemId, body, createHash("sha256").update(body).digest("hex"), JSON.stringify("list" in opts ? (opts.list === undefined ? {} : { acceptance_files: opts.list }) : { acceptance_files: ANY_PATH })],
  );
  if (opts.debaterMode) await h.admin.query("INSERT INTO role_settings (account_id, repo_id, role, mode) VALUES ($1, $2, 'debater', $3) ON CONFLICT (repo_id, role) DO UPDATE SET mode = EXCLUDED.mode", [accountId, repoId, opts.debaterMode]);
  // The repository has a green check of its own and requires it: without one the gate leaves the merge to a person.
  const gh = freshRepo({ headSha: HEAD, checks: { [HEAD]: [greenCheck] }, requiredContexts: [greenCheck.name], ...opts.repo });
  return { accountId, workItemId, repoId, gh };
}

async function run(w: World, role: string, verdict: string | null, over: { head?: string; status?: string; runtime?: string; extra?: Record<string, unknown> } = {}): Promise<void> {
  await h.admin.query(
    "INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)",
    [w.accountId, w.workItemId, role, over.runtime ?? "production", over.status ?? "succeeded", verdict === null ? null : JSON.stringify({ verdict, ...(over.extra ?? {}) }), over.head ?? HEAD],
  );
}
/** The builder's run for the item, as the cloud records it. */
const build = (w: World) => run(w, "executor", null);
/** A person's approval of the item as it is now, the way the definers and the approve route write it (`named: false`: the press named no Spec version), followed by the build it starts; `version: null` is one given before any Spec (a proposal's). */
async function approve(w: World, over: { version?: number | null; build?: boolean; named?: boolean } = {}): Promise<void> {
  const user = randomUUID();
  await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [user, `${user}@example.test`]);
  await h.admin.query(
    `INSERT INTO work_item_approvals (account_id, work_item_id, approved_by, spec_version_id, source)
     VALUES ($1::uuid, $2::uuid, $3::uuid, (SELECT id FROM spec_versions WHERE work_item_id = $2::uuid AND version = $4::int), 'work_item_approve')`,
    [w.accountId, w.workItemId, user, over.version === undefined ? 1 : over.version],
  );
  const version = over.version === undefined ? 1 : over.version;
  if (version !== null && over.named !== false) await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'platform_check', 'spec_named', $3) ON CONFLICT DO NOTHING", [w.accountId, w.workItemId, `specnamed:v${version}`]);
  if (over.build !== false) await build(w);
}
const passBoth = async (w: World) => {
  await run(w, "code-reviewer", "pass");
  await run(w, "acceptance-tester", "pass");
};
const gate = (w: World) => runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http: fakeGitHubRest(w.gh) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
// The gate's own bookkeeping round its merge call (core personObjection.ts) is left out: worker/test/mergeGateObjection.pg.test.ts holds it.
const CALL_FACTS = ["merge_call_started", "merge_made", "merge_call_ended"];
const events = async (w: World) => (await withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId))).filter((e) => !CALL_FACTS.includes(e.code ?? ""));
const greenCheck = { name: "ci", status: "completed", conclusion: "success" };

describe("the platform's status, and a repository with no CI of its own", () => {
  it.each([
    ["no check at all", { checks: { [HEAD]: [] }, requiredContexts: [] }],
    ["checks that are green but not required", { requiredContexts: [] }],
    ["only the platform's own status required", { checks: { [HEAD]: [] }, requiredContexts: [REVIEW_STATUS_CONTEXT] }],
  ])("%s: the status is posted and a person merges", async (_name, repo) => {
    const w = await world({ repo });
    await passBoth(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", status: "posted", reasons: ["no_required_checks"] });
    expect(w.gh.merges).toEqual([]);
  });

  it("every required reviewer passed on the head: the status is posted on that commit, then the gate merges, bound to that sha", async () => {
    const w = await world();
    await passBoth(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "merged", headSha: HEAD, status: "posted", reasons: [] });
    expect(w.gh.posts).toHaveLength(1);
    expect(w.gh.posts[0]).toMatchObject({ sha: HEAD, body: { state: "success", context: REVIEW_STATUS_CONTEXT } });
    expect(w.gh.merges).toEqual([{ sha: HEAD, method: "squash" }]);
    // The status came before the merge.
    const order = w.gh.requests.map((r) => `${r.method} ${r.path.split("/").slice(4).join("/")}`);
    expect(order.indexOf(`POST statuses/${HEAD}`)).toBeLessThan(order.indexOf("PUT pulls/41/merge"));
  });

  it("the outcome is recorded as facts: the status was posted, the gate's outcome, and that the gate itself merged", async () => {
    const w = await world();
    await passBoth(w);
    await gate(w);
    const ev = await events(w);
    expect(ev.map((e) => e.kind)).toEqual(["review_status", "merge_gate", "merged_by_gate"]);
    expect(ev[0]).toMatchObject({ code: "posted", head_sha: HEAD, pr_number: 41 });
    expect(ev[1]).toMatchObject({ code: "merged", reasons: [], head_sha: HEAD });
    expect(ev[2]).toMatchObject({ head_sha: HEAD });
  });

  it("D#483 S5-j2a1: while another merge holds the repository the gate answers merge_repo_busy, merges nothing and records no merge_gate fact; the queue tick's call takes no lease", async () => {
    const w = await world();
    await passBoth(w);
    await h.admin.query("INSERT INTO repo_merge_leases (account_id, repo_id, holder, kind, lease_until) VALUES ($1, $2, 'other-gate', 'direct', now() + interval '5 minutes')", [w.accountId, w.repoId]);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", headSha: HEAD, reasons: ["merge_repo_busy"] });
    // The person is told why nothing moved: one merge_gate fact with the busy reason, recorded once per head however often the gate is asked.
    await gate(w);
    const gateFacts = (await events(w)).filter((e) => e.kind === "merge_gate");
    expect(gateFacts).toHaveLength(1);
    expect(gateFacts[0]).toMatchObject({ code: "ready_human_merges", reasons: ["merge_repo_busy"], head_sha: HEAD });
    expect(w.gh.merges ?? []).toEqual([]);
    // A tick holds the slot, which is its exclusion: it does not look at the lease, and the lease it did not take is left as it was.
    // The lease is freed and a real stop on the same head (CI not green) still records its own fact, beside the busy one.
    await h.admin.query("DELETE FROM repo_merge_leases WHERE repo_id = $1", [w.repoId]);
    w.gh.checks[HEAD] = [{ name: "ci", status: "completed", conclusion: "failure" }];
    await gate(w);
    const after = (await events(w)).filter((e) => e.kind === "merge_gate");
    expect(after.map((e) => e.reasons)).toEqual([["merge_repo_busy"], expect.arrayContaining(["ci_not_green"])]);
    w.gh.checks[HEAD] = [greenCheck];
    await h.admin.query("INSERT INTO repo_merge_leases (account_id, repo_id, holder, kind, lease_until) VALUES ($1, $2, 'other-gate', 'direct', now() + interval '5 minutes')", [w.accountId, w.repoId]);
    const viaTick = await runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http: fakeGitHubRest(w.gh) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber, underQueueSlot: true });
    expect(viaTick.outcome).toBe("merged");
    const { rows } = await h.admin.query("SELECT holder FROM repo_merge_leases WHERE repo_id = $1", [w.repoId]);
    expect(rows).toEqual([{ holder: "other-gate" }]);
  });

  it("auto-merge off (the default): the status is posted, the gate does NOT merge, and its reasons are recorded", async () => {
    const w = await world({ settings: {} });
    await passBoth(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"], status: "posted" });
    expect(w.gh.merges).toEqual([]);
    const ev = await events(w);
    expect(ev.find((e) => e.kind === "merge_gate")).toMatchObject({ code: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    expect(ev.some((e) => e.kind === "merged_by_gate")).toBe(false);
  });

  it.each([
    ["the string true", { autoMerge: "true" }],
    ["the number 1", { autoMerge: 1 }],
    ["false", { autoMerge: false }],
    ["null", { autoMerge: null }],
    ["a nested true", { autoMerge: { enabled: true } }],
    ["nothing", {}],
  ])("an auto-merge setting of %s is not true: the gate never merges", async (_n, settings) => {
    const w = await world({ settings });
    await passBoth(w);
    expect((await gate(w)).outcome).toBe("ready_human_merges");
    expect(w.gh.merges).toEqual([]);
  });

  it("an external item is never gated by the driver at all (a person moves it): refused before GitHub is touched, whatever the guard says", async () => {
    for (const settings of [{ autoMerge: true }, { autoMerge: true, blockExternalAutoMerge: false }]) {
      const w = await world({ provenance: "external", settings });
      await passBoth(w);
      expect(await gate(w)).toEqual({ outcome: "refused", reason: "external_requires_human" });
      expect(w.gh.requests).toEqual([]);
    }
  });
});

describe("the status is posted only when the reviewers clear THIS head by our records", () => {
  it("a needs-fix on the head: no status, no merge, and the reasons name the role", async () => {
    const w = await world();
    await run(w, "code-reviewer", "needs-fix");
    await run(w, "acceptance-tester", "pass");
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", status: "skipped" });
    expect(out.outcome === "ready_human_merges" && out.reasons).toContain("verdict_not_pass_code_reviewer");
    expect(w.gh.posts).toEqual([]);
    expect(w.gh.merges).toEqual([]);
    expect((await events(w)).find((e) => e.kind === "review_status")).toMatchObject({ code: "skipped" });
  });

  it("a missing reviewer, a failed run, a local runtime and an envelope that says pass on a run that did not succeed each block it", async () => {
    for (const [label, apply] of [
      ["missing acceptance", async (w: World) => run(w, "code-reviewer", "pass")],
      ["failed run", async (w: World) => { await run(w, "code-reviewer", "pass"); await run(w, "acceptance-tester", "pass", { status: "failed" }); }],
      ["local runtime", async (w: World) => { await run(w, "code-reviewer", "pass"); await run(w, "acceptance-tester", "pass", { runtime: "local" }); }],
      ["no envelope", async (w: World) => { await run(w, "code-reviewer", "pass"); await run(w, "acceptance-tester", null); }],
      ["'approved'", async (w: World) => { await run(w, "code-reviewer", "approved"); await run(w, "acceptance-tester", "pass"); }],
    ] as const) {
      const w = await world();
      await apply(w);
      const out = await gate(w);
      expect(out.outcome, label).toBe("ready_human_merges");
      expect(w.gh.posts, label).toEqual([]);
      expect(w.gh.merges, label).toEqual([]);
    }
  });

  it("reviews of an OLDER head do not clear a new head: no status, nothing merged", async () => {
    const w = await world();
    await run(w, "code-reviewer", "pass", { head: OTHER });
    await run(w, "acceptance-tester", "pass", { head: OTHER });
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", status: "skipped" });
    expect(out.outcome === "ready_human_merges" && out.reasons).toEqual(expect.arrayContaining(["missing_run_code_reviewer", "missing_run_acceptance_tester"]));
    expect(w.gh.posts).toEqual([]);
  });

  it("a rejection of a role that is not required still vetoes: no status, no merge", async () => {
    const w = await world();
    await passBoth(w);
    await run(w, "security-reviewer", "needs-fix");
    const out = await gate(w);
    expect(out.outcome).toBe("ready_human_merges");
    expect(w.gh.posts).toEqual([]);
    expect(w.gh.merges).toEqual([]);
  });
});

describe("a repository with CI of its own must pass it too", () => {
  it("green checks plus the platform's status: merged", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [greenCheck] } } });
    await passBoth(w);
    expect((await gate(w)).outcome).toBe("merged");
  });

  it("a failing check blocks the merge even though the platform's status was posted", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [greenCheck, { name: "e2e", status: "completed", conclusion: "failure" }] } } });
    await passBoth(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", status: "posted", reasons: ["ci_not_green"] });
    expect(w.gh.merges).toEqual([]);
  });

  it("a check still running blocks it", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "ci", status: "in_progress", conclusion: null }] } } });
    await passBoth(w);
    expect((await gate(w)).outcome).toBe("ready_human_merges");
  });

  it("a required status the repository's branch protection names, which nobody posted, blocks it", async () => {
    const w = await world({ repo: { requiredContexts: ["buildkite/ci"] } });
    await passBoth(w);
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["ci_not_green"] });
  });

  it("when the platform's status cannot be posted the gate still runs, and for a repository with no other CI it says so", async () => {
    const w = await world({ repo: { statusPostFails: 500, checks: { [HEAD]: [] }, requiredContexts: [] } });
    await passBoth(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", status: "failed" });
    expect([...(out as { reasons: string[] }).reasons].sort()).toEqual(["ci_not_green", "no_required_checks"]);
    expect((await events(w)).find((e) => e.kind === "review_status")).toMatchObject({ code: "failed" });
  });
});

describe("who is required on the head", () => {
  it("a critical item needs the security reviewer: without its pass nothing is posted or merged; with it, merged", async () => {
    const w = await world({ kind: "critical" });
    await passBoth(w);
    const out = await gate(w);
    expect(out.outcome).toBe("ready_human_merges");
    expect(out.outcome === "ready_human_merges" && out.reasons).toContain("missing_run_security_reviewer");
    expect(w.gh.posts).toEqual([]);
    await run(w, "security-reviewer", "pass");
    expect((await gate(w)).outcome).toBe("merged");
  });

  it("a diff that touches a security surface needs it too, decided by the diff check on THIS head's files", async () => {
    const w = await world({ repo: { files: [{ filename: "src/auth/session.ts", patch: "@@\n+x", changes: 1 }] } });
    await passBoth(w);
    const out = await gate(w);
    expect(out.outcome === "ready_human_merges" && out.reasons).toContain("missing_run_security_reviewer");
    expect(w.gh.posts).toEqual([]);
  });

  it("a file list the platform could not read to the end counts as a security surface (fail toward review)", async () => {
    const files = Array.from({ length: 3000 }, (_v, i) => ({ filename: `docs/page-${i}.md`, patch: "@@\n+text", changes: 1 }));
    const w = await world({ repo: { files } });
    await passBoth(w);
    const out = await gate(w);
    expect(out.outcome === "ready_human_merges" && out.reasons).toContain("missing_run_security_reviewer");
  });

  it("the code reviewer's flag on this head needs the security reviewer; a flag that is not the JSON true does not", async () => {
    const flagged = await world();
    await run(flagged, "code-reviewer", "pass", { extra: { security_review_needed: true } });
    await run(flagged, "acceptance-tester", "pass");
    expect((await gate(flagged)).outcome === "ready_human_merges").toBe(true);
    const notFlagged = await world();
    await run(notFlagged, "code-reviewer", "pass", { extra: { security_review_needed: "true" } });
    await run(notFlagged, "acceptance-tester", "pass");
    expect((await gate(notFlagged)).outcome).toBe("merged");
  });

  it("the debater is required only when the repo's role setting allows it (default off)", async () => {
    const off = await world({ kind: "feature" });
    await passBoth(off);
    expect((await gate(off)).outcome).toBe("merged");
    const on = await world({ kind: "feature", debaterMode: "feature_critical" });
    await passBoth(on);
    const out = await gate(on);
    expect(out.outcome === "ready_human_merges" && out.reasons).toContain("missing_run_debater");
    expect(on.gh.posts).toEqual([]);
    await run(on, "debater", "pass");
    expect((await gate(on)).outcome).toBe("merged");
    const small = await world({ kind: "feature", debaterMode: "off" });
    await passBoth(small);
    expect((await gate(small)).outcome).toBe("merged");
  });
});

describe("the pull request itself", () => {
  it("a closed or merged pull request is not gated, marked or merged, and no status is posted", async () => {
    for (const over of [{ state: "closed" as const }, { merged: true, state: "closed" as const }]) {
      const w = await world({ repo: over });
      await passBoth(w);
      const out = await gate(w);
      expect(out.outcome).toBe("pr_not_open");
      expect(w.gh.posts).toEqual([]);
      expect(w.gh.merges).toEqual([]);
    }
  });

  it("a draft is not merged", async () => {
    const w = await world({ repo: { draft: true } });
    await passBoth(w);
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["pr_draft"] });
  });

  it("a push that races the merge makes GitHub refuse (the sha is sent); the gate reports head_moved and merges nothing", async () => {
    const w = await world({ repo: { onMerge: (s) => void (s.headSha = OTHER) } });
    await passBoth(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "head_moved", headSha: HEAD });
    expect(w.gh.merges).toEqual([{ sha: HEAD, method: "squash" }]);
    expect(w.gh.merged).toBe(false);
    expect((await events(w)).find((e) => e.kind === "merge_gate")).toMatchObject({ code: "head_moved" });
  });

  it("D#519 MQ3-b: a head other than the one the caller checked CI on answers head_moved before CI is read or any merge call is made", async () => {
    const w = await world();
    await passBoth(w);
    const out = await runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http: fakeGitHubRest(w.gh) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber, expectedHeadSha: OTHER });
    expect(out).toMatchObject({ outcome: "head_moved" });
    expect(w.gh.merges).toEqual([]);
  });

  it("GitHub refusing the merge for another reason is recorded as merge_call_refused", async () => {
    const w = await world({ repo: { mergeStatus: 405 } });
    await passBoth(w);
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_call_refused"] });
  });

  it("D#519 MQ1: a refused merge that the re-read explains is recorded under its own code, not merge_call_refused", async () => {
    for (const [repo, code] of [
      [{ mergeStatus: 405, mergeable: false, mergeableState: "dirty" }, "merge_conflict"],
      [{ mergeStatus: 405, mergeable: true, mergeableState: "behind" }, "branch_behind"],
      [{ mergeStatus: 405, mergeable: true, mergeableState: "blocked" }, "branch_protection_refused"],
    ] as const) {
      const w = await world({ repo });
      await passBoth(w);
      expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: [code] });
      expect((await events(w)).find((e) => e.kind === "merge_gate")).toMatchObject({ code: "ready_human_merges", reasons: [code] });
    }
  });

  it("a failed read of the files THROWS (the step retries), and nothing is posted or merged", async () => {
    const w = await world({ repo: { filesFail: 500 } });
    await passBoth(w);
    await expect(gate(w)).rejects.toThrow(/files github_unavailable/);
    expect(w.gh.posts).toEqual([]);
    expect(w.gh.merges).toEqual([]);
  });

  it("an item the review cannot load is refused with its reason and touches nothing", async () => {
    const w = await world();
    await h.admin.query("UPDATE work_items SET provenance = 'external' WHERE id = $1", [w.workItemId]);
    expect(await gate(w)).toEqual({ outcome: "refused", reason: "external_requires_human" });
    expect(w.gh.requests).toEqual([]);
  });

  it("a replayed gate on the same head writes its facts once", async () => {
    const w = await world({ settings: {} });
    await passBoth(w);
    await gate(w);
    await gate(w);
    const ev = await events(w);
    expect(ev.filter((e) => e.kind === "review_status")).toHaveLength(1);
    expect(ev.filter((e) => e.kind === "merge_gate")).toHaveLength(1);
  });
});

describe("loadReviewContext and loadSpecText", () => {
  it("reads the tier from the discussion, the Spec version, the debater setting and the raw guard settings", async () => {
    const w = await world({ kind: "critical", debaterMode: "always", settings: { autoMerge: true, blockExternalAutoMerge: false } });
    const r = await loadReviewContext(h.runWriterPool, w.accountId, w.workItemId);
    expect(r).toMatchObject({ ok: true, ctx: { tier: "critical", specVersion: 1, debaterMode: "always", owner: "acme", name: "widgets", issue: 7, autoMerge: true, blockExternalAutoMerge: false } });
  });

  it("personRequestPending: true while a Request changes note is accepted and no run has taken it; false before, after it is applied, and for a plain run note", async () => {
    const w = await world();
    const pending = async () => {
      const r = await loadReviewContext(h.runWriterPool, w.accountId, w.workItemId);
      return r.ok ? r.ctx.personRequestPending : null;
    };
    expect(await pending()).toBe(false);
    const note = async (body: string) =>
      (
        await h.admin.query<{ id: string }>(
          "INSERT INTO work_item_corrections (account_id, work_item_id, origin, kind, body, status, decided_via, decided_at, content_hash) VALUES ($1, $2, 'person', 'run_note', $3, 'accepted', 'workspace', now(), encode(sha256(convert_to($3, 'UTF8')), 'hex')) RETURNING id",
          [w.accountId, w.workItemId, body],
        )
      ).rows[0]!.id;
    await note("a plain note for the next run");
    expect(await pending()).toBe(false);
    const asked = await note("rename the field");
    await h.admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, reviewer, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'changes_requested', 'acceptance', now(), 'control_plane', $3)", [w.accountId, w.workItemId, `request_changes:${asked}`]);
    expect(await pending()).toBe(true);
    await h.admin.query("UPDATE work_item_corrections SET status = 'applied', applied_at = now() WHERE id = $1", [asked]);
    expect(await pending()).toBe(false);
  });

  it.each([
    ["an external item", "UPDATE work_items SET provenance = 'external' WHERE id = $1", "external_requires_human"],
    ["an item with no repository", "UPDATE work_items SET repo_id = NULL WHERE id = $1", "no_repo"],
    ["an item with no issue", "UPDATE work_items SET gh_number = NULL WHERE id = $1", "no_issue_link"],
    ["a project", "UPDATE discussions SET kind = 'project' WHERE root_work_item_id = $1", "tier_unknown"],
    ["an item whose Spec was erased", "UPDATE spec_versions SET erased_at = now() WHERE work_item_id = $1", "no_spec"],
  ])("%s is refused (%s)", async (_n, sql, reason) => {
    const w = await world();
    await h.admin.query(sql, [w.workItemId]);
    expect(await loadReviewContext(h.runWriterPool, w.accountId, w.workItemId)).toEqual({ ok: false, reason });
  });

  it("an unknown item is not_found, and another tenant's item is invisible", async () => {
    const w = await world();
    const other = await world();
    expect(await loadReviewContext(h.runWriterPool, w.accountId, randomUUID())).toEqual({ ok: false, reason: "not_found" });
    expect(await loadReviewContext(h.runWriterPool, w.accountId, other.workItemId)).toEqual({ ok: false, reason: "not_found" });
  });

  it("the Spec text is returned only for the version the person approved: a newer version means null", async () => {
    const w = await world();
    expect(await loadSpecText(h.runWriterPool, w.accountId, w.workItemId, 1)).toEqual({ version: 1, body: "1. The footer shows the year." });
    const body = "2. A newer Spec.";
    await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, $3, $4, 'system', '{\"acceptance_files\":[\"*\",\"src/**\",\"docs/**\",\"sql/**\",\"app/**\",\"apps/**\",\"lib/**\",\"packages/**\",\"test/**\",\"tests/**\",\"config/**\",\"scripts/**\",\"db/**\"]}')", [w.accountId, w.workItemId, body, createHash("sha256").update(body).digest("hex")]);
    expect(await loadSpecText(h.runWriterPool, w.accountId, w.workItemId, 1)).toBeNull();
    expect(await loadSpecText(h.runWriterPool, w.accountId, w.workItemId, 2)).toEqual({ version: 2, body });
  });
});

describe("D#598 P3b: a stacked child's pull request is never merged by the gate (any repository, no pairing, no plan test)", () => {
  async function parentWithPull(w: World, prNumber: number | null): Promise<string> {
    const { workItemId: parentId } = await discussingItem(h.runWriterPool, w.accountId, { title: "Parent", body: "The parent.", category: "feature", repoId: w.repoId });
    await h.admin.query("UPDATE work_items SET repo_id = $2, gh_number = 6, stage = 'pr_opened' WHERE id = $1", [parentId, w.repoId]);
    if (prNumber !== null) {
      await h.admin.query(
        "INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha, dispatch_repo_id, dispatch_pr_number) VALUES ($1, $2, 'code-reviewer', 'production', 'succeeded', $3::jsonb, $4, $5, $6)",
        [w.accountId, parentId, JSON.stringify({ verdict: "pass" }), OTHER, w.repoId, prNumber],
      );
    }
    await h.admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [w.workItemId, parentId]);
    return parentId;
  }

  it("the child's PR targets its parent's branch: every reviewer passed and auto-merge is on, yet no merge request is sent; the stop names the parent's pull request", async () => {
    const w = await world({ repo: { baseRef: "fx/issue-6", defaultBranch: "main" } });
    await passBoth(w);
    await parentWithPull(w, 40);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges" });
    expect(out.outcome === "ready_human_merges" && out.reasons.slice(0, 2)).toEqual(["stacked_on_open_pr", "stacked_on_pr_40"]);
    expect(w.gh.merges).toEqual([]);
    expect(w.gh.requests.some((r) => r.method === "PUT")).toBe(false);
    const gateEvent = (await events(w)).find((e) => e.kind === "merge_gate");
    expect(gateEvent).toMatchObject({ code: "ready_human_merges" });
    expect(gateEvent!.reasons.slice(0, 2)).toEqual(["stacked_on_open_pr", "stacked_on_pr_40"]);
  });

  it("a parent whose runs name no pull request: the stop holds and carries no number", async () => {
    const w = await world({ repo: { baseRef: "fx/issue-6", defaultBranch: "main" } });
    await passBoth(w);
    await parentWithPull(w, null);
    const out = await gate(w);
    expect(out.outcome === "ready_human_merges" && out.reasons).toContain("stacked_on_open_pr");
    expect(out.outcome === "ready_human_merges" && out.reasons.some((r) => r.startsWith("stacked_on_pr_"))).toBe(false);
    expect(w.gh.merges).toEqual([]);
  });

  it("a base that is not the default branch and no stack link at all (a person retargeted the PR): the same stop, no number", async () => {
    const w = await world({ repo: { baseRef: "release", defaultBranch: "main" } });
    await passBoth(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges" });
    expect(out.outcome === "ready_human_merges" && out.reasons).toEqual(["stacked_on_open_pr"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("once the PR targets the default branch again (after the parent merged and the child was retargeted) the gate merges as before", async () => {
    const w = await world({ repo: { baseRef: "main", defaultBranch: "main" } });
    await passBoth(w);
    await parentWithPull(w, 40);
    expect(await gate(w)).toMatchObject({ outcome: "merged", reasons: [] });
    expect(w.gh.merges).toEqual([{ sha: HEAD, method: "squash" }]);
  });
});

describe("D#694 B5: a base branch behind GitHub's merge queue", () => {
  const queueDocuments = { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT };
  const queued = (w: World) => runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http: fakeGitHubRest(w.gh), queueDocuments }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
  const withQueue = (q: Partial<NonNullable<FakeRepoState["mergeQueue"]>> = {}, rules: FakeRepoState["rulesetRules"] = [{ type: "merge_queue", enforcement: "active" }]): Partial<FakeRepoState> => ({
    mergeQueue: { exists: true, mutations: [], ...q },
    rulesetRules: rules,
  });
  beforeEach(() => clearMergeQueueModeCache());

  it.each(["Request changes", "Build again"] as const)("after %s the removal still holds when only main was merged in, and lifts with a real push", async (button) => {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    const fact = (kind: string, code: string, key: string, head: string, reasons: string[]) =>
      h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [w.accountId, w.workItemId, kind, key, code, reasons, head, w.gh.prNumber]);
    await fact("merge_dequeued", "manual", "removed", HEAD, ["actor_user"]);
    // Request changes files its own hash; Build again is the item's own start, pressed at Needs a person.
    if (button === "Build again") await h.admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'needs_human', now(), 'control_plane', $3)", [w.accountId, w.workItemId, randomUUID()]);
    const hash = button === "Build again" ? createHash("sha256").update(`advance_work_item:${w.workItemId}`).digest("hex") : "request-changes";
    await h.admin.query("INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, idempotency_key, request_hash, state, outcome, finished_at) VALUES ($1, 'advance_work_item', $2, 'session:x', 'session', $3, $4, 'done', '{}'::jsonb, now())", [w.accountId, w.workItemId, randomUUID(), `press:${hash}`]);
    const at = async (head: string) => {
      w.gh.headSha = head;
      w.gh.checks[head] = [];
      const out = await queued(w);
      return "reasons" in out ? out.reasons : [];
    };
    const first = "c".repeat(40);
    const second = "d".repeat(40);
    await fact("pr_head_pushed", "base_synced", `base_synced:${HEAD}..${first}`, first, []);
    await fact("pr_head_pushed", "base_synced", `base_synced:${first}..${second}`, second, []);
    expect(await at(HEAD)).toContain("removed_from_merge_queue_by_person");
    expect(await at(second)).toContain("removed_from_merge_queue_by_person");
    expect(w.gh.mergeQueue!.mutations).toEqual([]);
    const pushed = "e".repeat(40);
    await fact("pr_head_pushed", "observed", `observed:${second}..${pushed}`, pushed, []);
    expect(await at(pushed)).not.toContain("removed_from_merge_queue_by_person");
  });

  it.each([["through the queue", true], ["directly", false]] as const)("a person's removal that lands while the check is running is honoured: %s", async (_l, inQueue) => {
    const w = await world({ repo: inQueue ? withQueue() : {} });
    await passBoth(w);
    const http = fakeGitHubRest(w.gh);
    let removed = false;
    const late = {
      ...http,
      request: async (req: Parameters<typeof http.request>[0]) => {
        if (!removed && req.path.includes("/check-runs")) {
          removed = true;
          await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_dequeued', 'late', 'manual', ARRAY['actor_user'], $3, $4)", [w.accountId, w.workItemId, HEAD, w.gh.prNumber]);
        }
        return http.request(req);
      },
    };
    const out = await runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http: late, ...(inQueue ? { queueDocuments } : {}) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
    expect(removed).toBe(true);
    expect(out).toMatchObject({ outcome: "ready_human_merges", reasons: ["removed_from_merge_queue_by_person"] });
    expect(w.gh.merges).toEqual([]);
    expect(w.gh.mergeQueue?.mutations ?? []).toEqual([]);
  });

  /** Queued by the gate, then nothing for 25 hours but the end of the repository's hold: what a person's Check the merge then finds. */
  async function quietForADay(): Promise<World> {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    expect(await queued(w)).toMatchObject({ outcome: "merge_enqueued" });
    await h.admin.query("UPDATE work_item_driver_events SET created_at = created_at - interval '25 hours' WHERE work_item_id = $1", [w.workItemId]);
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, pr_number) VALUES ($1, $2, 'merge_gate', $3, 'merge_hold_expired', ARRAY['merge_hold_expired'], $4)", [w.accountId, w.workItemId, `hold_expired:${w.gh.prNumber}:1`, w.gh.prNumber]);
    clearMergeQueueModeCache();
    w.gh.mergeQueue!.mutations.length = 0;
    return w;
  }
  const enqueues = async (w: World) => (await events(w)).filter((e) => e.kind === "merge_enqueued");

  it.each([
    ["it left the queue and no removal reached us: queued again", "ok", null],
    ["it is still in the queue: GitHub refuses a second enqueue and the entry it has is recorded", "already", { id: "MQE_kwDOfake1", state: "QUEUED", position: 1 }],
  ] as const)("after a day of silence, asking again records a new enqueue: %s", async (_l, mode, entry) => {
    const w = await quietForADay();
    w.gh.mergeQueue!.enqueue = mode;
    if (entry !== null) w.gh.mergeQueue!.entry = { ...entry };
    expect(await queued(w)).toMatchObject({ outcome: "merge_enqueued", headSha: HEAD, reasons: [] });
    expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue"]);
    expect(await enqueues(w)).toHaveLength(2);
    // Newer than the hold's end, so the item is a wait in the queue again; asking once more writes no third fact.
    expect((await events(w)).at(-1)!.kind).not.toBe("merge_gate");
    await queued(w);
    expect(await enqueues(w)).toHaveLength(2);
  });

  it("after a day of silence, a pull request GitHub merged meanwhile is not queued or merged again", async () => {
    const w = await quietForADay();
    w.gh.merged = true;
    w.gh.state = "closed";
    expect(await queued(w)).toMatchObject({ outcome: "pr_not_open" });
    expect(w.gh.mergeQueue!.mutations).toEqual([]);
    expect(w.gh.merges).toEqual([]);
  });

  it.each([
    ["the entry the app was given is its own", "MQE_kwDOfake1", []],
    ["an entry the app never recorded is a person's", "MQE_kwDOperson", ["seen_in_queue"]],
  ] as const)("an entry read back from the queue: %s", async (_l, id, reasons) => {
    const w = await quietForADay();
    w.gh.mergeQueue!.enqueue = "already";
    w.gh.mergeQueue!.entry = { id, state: "QUEUED", position: 1 };
    await queued(w);
    const { rows } = await h.admin.query<{ reasons: string[] }>("SELECT reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued' ORDER BY seq", [w.workItemId]);
    expect(rows.map((r) => r.reasons)).toEqual([[], reasons]);
  });

  it("an entry GitHub cannot merge is not recorded as queued: a person looks", async () => {
    const w = await quietForADay();
    w.gh.mergeQueue!.enqueue = "already";
    w.gh.mergeQueue!.entry = { id: "MQE_kwDOfake1", state: "UNMERGEABLE", position: 1 };
    expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_call_refused"] });
    expect(await enqueues(w)).toHaveLength(1);
  });

  it("an enqueue GitHub refuses for a pull request with no entry is still an error, and records nothing", async () => {
    const w = await quietForADay();
    w.gh.mergeQueue!.enqueue = "refused";
    await expect(queued(w)).rejects.toThrow();
    expect(await enqueues(w)).toHaveLength(1);
  });

  it("queue on: the pull request is enqueued bound to the gated head, no direct merge is made, and the driver event carries the entry id (merged_by_gate is not written)", async () => {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    const out = await queued(w);
    expect(out).toMatchObject({ outcome: "merge_enqueued", headSha: HEAD, reasons: [], status: "posted" });
    expect(w.gh.mergeQueue!.mutations).toEqual([{ kind: "enqueue", variables: { pullRequestId: "PR_kwDOfake41", expectedHeadOid: HEAD } }]);
    expect(w.gh.merges).toEqual([]);
    const ev = await events(w);
    expect(ev.map((e) => e.kind)).toEqual(["review_status", "merge_gate", "merge_enqueued", "platform_check"]);
    expect(ev[1]).toMatchObject({ code: "merge_enqueued", reasons: [] });
    const { rows } = await h.admin.query<{ code: string; head_sha: string; pr_number: number; queue_entry_id: string }>(
      "SELECT code, head_sha, pr_number, queue_entry_id FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued'",
      [w.workItemId],
    );
    expect(rows).toEqual([{ code: "queue", head_sha: HEAD, pr_number: 41, queue_entry_id: "MQE_kwDOfake1" }]);
  });

  describe("TWO-LANE-QUEUE: the cloud's own pull request jumps to the front", () => {
    const jumpOf = (_w: World, env: { FX_QUEUE_JUMP?: string; FX_QUEUE_JUMP_MIN_MINUTES?: string } = {}, listed = true) =>
      parseQueueJumpSettings(env, new Set(listed ? ["acme/widgets"] : ["someone/else"]));
    const queuedJump = (w: World, queueJump: ReturnType<typeof parseQueueJumpSettings> | undefined) =>
      runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http: fakeGitHubRest(w.gh), queueDocuments: { ...queueDocuments, enqueueJump: ENQUEUE_PULL_REQUEST_JUMP_DOCUMENT }, ...(queueJump !== undefined ? { queueJump } : {}) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
    /** A second work item of the same repository (an earlier cloud pull request). */
    const seedSecondItem = async (w: World): Promise<string> => {
      const { workItemId } = await discussingItem(h.runWriterPool, w.accountId, { title: "Earlier change", body: "Something earlier.", category: "feature", repoId: w.repoId });
      await h.admin.query("UPDATE work_items SET gh_number = 8, repo_id = $2 WHERE id = $1", [workItemId, w.repoId]);
      return workItemId;
    };
    const enqueueFacts = async (w: World) => (await h.admin.query<{ code: string; reasons: string[] }>("SELECT code, reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued' ORDER BY seq", [w.workItemId])).rows;

    it("a cloud PR enqueues with the jump from the App the ruleset lets bypass; the fact records queue_jump, the entries in progress are rebuilt, nothing is merged directly", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true, inProgress: 2 }) });
      await passBoth(w);
      expect(await queuedJump(w, jumpOf(w))).toMatchObject({ outcome: "merge_enqueued", headSha: HEAD });
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue_jump"]);
      expect(w.gh.mergeQueue!.rebuilt).toBe(2);
      expect(w.gh.merges).toEqual([]);
      expect(await enqueueFacts(w)).toEqual([{ code: "queue", reasons: ["queue_jump"] }]);
    });

    it("the switch off: a plain enqueue, no jump asked for, and the fact carries no jump reason", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      await queuedJump(w, jumpOf(w, { FX_QUEUE_JUMP: "off" }));
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue"]);
      expect(await enqueueFacts(w)).toEqual([{ code: "queue", reasons: [] }]);
    });

    it("a repository that is not listed (a customer's): a plain enqueue", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      await queuedJump(w, jumpOf(w, {}, false));
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue"]);
    });

    it("no jump rule wired (every other caller of the gate): a plain enqueue", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      await queuedJump(w, undefined);
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue"]);
    });

    it("GitHub refuses the jump: the pull request is enqueued at the back, the fact records jump_refused and the refusal is reported in the closed set", async () => {
      vi.mocked(reportError).mockClear();
      const w = await world({ repo: withQueue({ jumpAllowed: false }) });
      await passBoth(w);
      expect(await queuedJump(w, jumpOf(w))).toMatchObject({ outcome: "merge_enqueued" });
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue_jump", "enqueue"]);
      expect(await enqueueFacts(w)).toEqual([{ code: "queue", reasons: ["jump_refused"] }]);
      expect(vi.mocked(reportError)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: "merge_queue_jump_refused" }));
      // A refused jump rebuilt nothing, so it does not start the throttle window: no queue_jump fact exists for the repository.
      expect((await h.admin.query("SELECT 1 FROM work_item_driver_events WHERE kind = 'merge_enqueued' AND 'queue_jump' = ANY(reasons) AND account_id = $1", [w.accountId])).rows).toEqual([]);
    });

    it("the throttle: a jump fact of the repository inside the window holds the next one back (a plain enqueue, jump_throttled); outside the window it jumps again", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      // An earlier cloud pull request of the same repository jumped 10 minutes ago.
      const earlier = await seedSecondItem(w);
      await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_enqueued', 'earlier', 'queue', ARRAY['queue_jump'], $3, 99)", [w.accountId, earlier, "e".repeat(40)]);
      await h.admin.query("UPDATE work_item_driver_events SET created_at = now() - interval '10 minutes' WHERE work_item_id = $1 AND dedupe_key = 'earlier'", [earlier]);
      await queuedJump(w, jumpOf(w));
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue"]);
      expect(await enqueueFacts(w)).toEqual([{ code: "queue", reasons: ["jump_throttled"] }]);

      // Outside the window (the same fact, 2 hours old): the next one jumps.
      const w2 = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w2);
      const e2 = await seedSecondItem(w2);
      await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_enqueued', 'earlier', 'queue', ARRAY['queue_jump'], $3, 99)", [w2.accountId, e2, "e".repeat(40)]);
      await h.admin.query("UPDATE work_item_driver_events SET created_at = now() - interval '2 hours' WHERE work_item_id = $1 AND dedupe_key = 'earlier'", [e2]);
      await queuedJump(w2, jumpOf(w2));
      expect(w2.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue_jump"]);
    });

    it("the throttle is per repository: a jump of another repository does not hold this one back", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      const w3 = await world({ repo: withQueue({ jumpAllowed: true }) });
      await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_enqueued', 'elsewhere', 'queue', ARRAY['queue_jump'], $3, 98)", [w3.accountId, w3.workItemId, "f".repeat(40)]);
      await queuedJump(w, jumpOf(w));
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue_jump"]);
    });

    it("the throttle is per repository INSIDE one account: a recent jump in repository A does not hold repository B back (the repository filter of the throttle query is under test)", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      // Repository A of the same account: another cloud pull request jumped there a minute ago.
      const repoA = randomUUID();
      await seedRepo(h.admin, w.accountId, repoA);
      await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'gadgets' WHERE id = $1", [repoA]);
      const { workItemId } = await discussingItem(h.runWriterPool, w.accountId, { title: "Gadget change", body: "Something in the other repository.", category: "feature", repoId: repoA });
      await h.admin.query("UPDATE work_items SET gh_number = 9, repo_id = $2 WHERE id = $1", [workItemId, repoA]);
      await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_enqueued', 'gadgets', 'queue', ARRAY['queue_jump'], $3, 97)", [w.accountId, workItemId, "d".repeat(40)]);
      await queuedJump(w, jumpOf(w));
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue_jump"]);
      expect(await enqueueFacts(w)).toEqual([{ code: "queue", reasons: ["queue_jump"] }]);
    });

    it("the jump is on record before the lease is freed: a gate that takes the lease right after the release is throttled, so two gates in a row cannot both jump", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      // A second cloud pull request of the same repository, ready at the same moment (its own fake of the same repository, its own reviews).
      const second = await seedSecondItem(w);
      await h.admin.query("UPDATE work_items SET stage = 'pr_opened', provenance = 'internal' WHERE id = $1", [second]);
      const body = "1. The footer shows the year.";
      await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', '{\"acceptance_files\":[\"*\",\"src/**\",\"docs/**\",\"sql/**\",\"app/**\",\"apps/**\",\"lib/**\",\"packages/**\",\"test/**\",\"tests/**\",\"config/**\",\"scripts/**\",\"db/**\"]}')", [w.accountId, second, body, createHash("sha256").update(body).digest("hex")]);
      const w2: World = { ...w, workItemId: second, gh: freshRepo({ headSha: HEAD, checks: { [HEAD]: [greenCheck] }, requiredContexts: [greenCheck.name], ...withQueue({ jumpAllowed: true }) }) };
      await passBoth(w2);
      // What the database holds the moment the lease row is freed: a probe in the same transaction as the release.
      await h.admin.query("CREATE TABLE lease_probe (jumps int)");
      await h.admin.query(
        `CREATE FUNCTION lease_probe_fn() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN INSERT INTO lease_probe SELECT count(*) FROM work_item_driver_events WHERE account_id = OLD.account_id AND kind = 'merge_enqueued' AND 'queue_jump' = ANY(reasons); RETURN OLD; END $$`,
      );
      await h.admin.query("CREATE TRIGGER lease_probe_t AFTER DELETE ON repo_merge_leases FOR EACH ROW EXECUTE FUNCTION lease_probe_fn()");
      try {
        await queuedJump(w, jumpOf(w));
        expect((await h.admin.query<{ jumps: number }>("SELECT jumps FROM lease_probe")).rows).toEqual([{ jumps: 1 }]);
        // The gate that follows the release finds the first jump on record.
        await queuedJump(w2, jumpOf(w2));
      } finally {
        await h.admin.query("DROP TRIGGER lease_probe_t ON repo_merge_leases");
        await h.admin.query("DROP FUNCTION lease_probe_fn()");
        await h.admin.query("DROP TABLE lease_probe");
      }
      expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue_jump"]);
      expect(w2.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue"]);
      expect(await enqueueFacts(w2)).toEqual([{ code: "queue", reasons: ["jump_throttled"] }]);
    });

    it("the facts of an enqueue keep their order (the gate's own fact, then the enqueue) now that the enqueue is recorded under the lease", async () => {
      const w = await world({ repo: withQueue({ jumpAllowed: true }) });
      await passBoth(w);
      await queuedJump(w, jumpOf(w));
      expect((await events(w)).map((e) => e.kind)).toEqual(["review_status", "merge_gate", "merge_enqueued", "platform_check"]);
    });

  });

  it("migration 0990: the enqueue fact names the dial version the gate read, which the receipt written later uses", async () => {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    const user = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [user, `${user}@example.test`]);
    await h.admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'merge_after_reviews', 'announce', 'balanced', 1, $3)", [w.accountId, w.repoId, user]);
    expect(await queued(w)).toMatchObject({ outcome: "merge_enqueued" });
    const { rows } = await h.admin.query("SELECT kind, dial_version FROM work_item_driver_events WHERE work_item_id = $1 AND kind IN ('merge_gate', 'merge_enqueued') ORDER BY seq", [w.workItemId]);
    expect(rows).toEqual([{ kind: "merge_gate", dial_version: 1 }, { kind: "merge_enqueued", dial_version: 1 }]);
  });

  it("a replayed gate on the same head writes the enqueue fact once", async () => {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    await queued(w);
    await queued(w);
    expect((await events(w)).filter((e) => e.kind === "merge_enqueued")).toHaveLength(1);
  });

  it("queue off: today's direct merge, merged_by_gate, no queue mutation", async () => {
    const w = await world({ repo: withQueue({ exists: false }, []) });
    await passBoth(w);
    expect(await queued(w)).toMatchObject({ outcome: "merged" });
    expect(w.gh.mergeQueue!.mutations).toEqual([]);
    expect(w.gh.merges).toEqual([{ sha: HEAD, method: "squash" }]);
    expect((await events(w)).map((e) => e.kind)).toEqual(["review_status", "merge_gate", "merged_by_gate"]);
  });

  it.each([
    ["the two reads disagree", withQueue({ exists: true }, [])],
    ["the queue read fails", withQueue({ readFails: true })],
  ])("%s: fail closed with merge_queue_unreadable, nothing enqueued or merged, and no enqueue fact", async (_n, repo) => {
    const w = await world({ repo });
    await passBoth(w);
    expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_queue_unreadable"] });
    expect(w.gh.merges).toEqual([]);
    expect(w.gh.mergeQueue!.mutations).toEqual([]);
    expect((await events(w)).map((e) => e.kind)).toEqual(["review_status", "merge_gate"]);
  });

  it("the app may not use the queue: auto-merge is not switched on in its place, and a person decides", async () => {
    const w = await world({ repo: withQueue({ enqueue: "forbidden" }) });
    await passBoth(w);
    expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_queue_unavailable"] });
    expect(w.gh.mergeQueue!.mutations.map((m) => m.kind)).toEqual(["enqueue"]);
    expect(w.gh.merges).toEqual([]);
    const { rows } = await h.admin.query("SELECT code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued'", [w.workItemId]);
    expect(rows).toEqual([]);
  });

  it("head moved between the reads and the enqueue: GitHub refuses the stale expectedHeadOid, the gate reports head_moved, nothing is enqueued", async () => {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    // A push lands after the gate's reads: the enqueue reaches GitHub after the head changed.
    const http = fakeGitHubRest(w.gh);
    let moved = false;
    const racing = {
      request: async (req: Parameters<typeof http.request>[0]) => {
        if (!moved && req.method === "POST" && req.path === "/graphql" && (req.body as { query: string }).query.startsWith("mutation")) {
          moved = true;
          w.gh.headSha = OTHER;
          w.gh.checks[OTHER] = [];
        }
        return http.request(req);
      },
    };
    const out = await runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http: racing, queueDocuments }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
    expect(out).toMatchObject({ outcome: "head_moved", headSha: HEAD });
    expect(w.gh.merges).toEqual([]);
    expect((await events(w)).some((e) => e.kind === "merge_enqueued")).toBe(false);
  });

  it("a stop that still holds comes first: no queue read at all", async () => {
    const w = await world({ repo: withQueue() });
    await run(w, "code-reviewer", "needs-fix");
    expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges" });
    expect(w.gh.requests.some((r) => r.path === "/graphql")).toBe(false);
  });

  it("without the documents handed in the port has no queue: today's behaviour (direct merge)", async () => {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    expect(await gate(w)).toMatchObject({ outcome: "merged" });
    expect(w.gh.mergeQueue!.mutations).toEqual([]);
  });

  it("D#694 B6-5: an enqueue that answers a person's Queue again carries person_requeue and a key of its own; the retry rule then counts only the removals after it", async () => {
    const w = await world({ repo: withQueue() });
    await passBoth(w);
    await queued(w);
    const removal = (i: number) =>
      h.admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_dequeued', $3, 'ci_failure', ARRAY['actor_app'], $4, $5)`, [w.accountId, w.workItemId, `d${i}`, HEAD, w.gh.prNumber]);
    await removal(1);
    await removal(2);
    // D#483 S5-j2a2: the removals above stand for GitHub's webhooks, which also free the lease the first enqueue holds (see the settle tests below).
    await h.admin.query("DELETE FROM repo_merge_leases WHERE repo_id = $1", [w.repoId]);
    const pressed = () =>
      h.admin.query(`INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'tester', 'work_item.sent_back', $2::jsonb)`, [w.accountId, JSON.stringify({ action: "queue_again", work_item_id: w.workItemId, pr_number: w.gh.prNumber, head_sha: HEAD })]);
    const enqueues = async () => (await h.admin.query<{ dedupe_key: string; reasons: string[] }>(`SELECT dedupe_key, reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued' ORDER BY seq`, [w.workItemId])).rows;
    const counted = (opts: { all?: boolean } = {}) => withTenant(h.runWriterPool, w.accountId, (c) => listHeadRemovals(c, w.accountId, w.workItemId, HEAD, w.gh.prNumber, opts));
    // Before the press: a gate run on the same head is not a person's, and both removals still count.
    expect(await counted()).toHaveLength(2);
    await pressed();
    // The press alone already resets the count (the take guard decides before the gate has enqueued), but only for removals before it.
    expect(await counted()).toHaveLength(0);
    expect(await counted({ all: true })).toHaveLength(2);
    expect(await queueAgainPendingFor(w)).toBe(true);
    await queued(w);
    expect(await enqueues()).toEqual([
      { dedupe_key: `enqueued:${HEAD}`, reasons: [] },
      { dedupe_key: `enqueued:${HEAD}:r2`, reasons: ["person_requeue"] },
    ]);
    // The enqueue consumed the press: it is not pending any more, and a replay writes nothing.
    expect(await queueAgainPendingFor(w)).toBe(false);
    await queued(w);
    expect(await enqueues()).toHaveLength(2);
    // GitHub's next removal is the first since the person queued it again: it gets its one retry.
    await removal(3);
    expect(await counted()).toHaveLength(1);
    expect(await counted({ all: true })).toHaveLength(3);
  });

  it("D#694 B6-5: the person_requeue enqueue fact alone (no audit row) also resets the retry count, for removals before it only", async () => {
    const w = await world({ repo: withQueue() });
    const ev = (kind: string, key: string, reasons: string[]) =>
      h.admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, $3, $4, 'x', $5, $6, $7)`, [w.accountId, w.workItemId, kind, key, reasons, HEAD, w.gh.prNumber]);
    await ev("merge_dequeued", "a", ["actor_app"]);
    await ev("merge_dequeued", "b", ["actor_app"]);
    await ev("merge_enqueued", "e", ["person_requeue"]);
    await ev("merge_dequeued", "c", ["actor_app"]);
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => listHeadRemovals(c, w.accountId, w.workItemId, HEAD, w.gh.prNumber))).toHaveLength(1);
  });

  describe("D#483 S5-j2a2 (R-C34-F4, R-C35): the lease is held while the entry waits in GitHub's queue", () => {
    const lease = async (w: World) => (await h.admin.query<{ holder: string; secs: number }>("SELECT holder, extract(epoch FROM lease_until - now())::float AS secs FROM repo_merge_leases WHERE repo_id = $1", [w.repoId])).rows;
    // The repository's numeric GitHub id: what the hold is named by and what a webhook carries as `repository.id`.
    const ghId = async (w: World) => Number((await h.admin.query("SELECT gh_repo_id FROM repos WHERE id = $1", [w.repoId])).rows[0].gh_repo_id);
    const holderRe = (pr: number, id: number) => new RegExp(`^ghq:${pr}:${id}:\\d+:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(:u\\d+)?$`);
    const webhook = (w: World, payload: Record<string, unknown>) =>
      withTenant(h.runWriterPool, w.accountId, async (c) => applyQueueEvent(c, { accountId: w.accountId, repoId: w.repoId, eventName: "pull_request", payload: { repository: { id: await ghId(w) }, ...payload } }));
    // The pull request adds a numbered file (0011) to a tip that holds 0009 and 0010: the lease is held for it. `ordered: false` leaves the default file, which is not numbered.
    const entry = (path: string) => ({ path, mode: "100644", type: "blob", sha: "f".repeat(40) });
    const enqueued = async (ordered = true, repo: Partial<FakeRepoState> = {}) => {
      const w = await world({
        repo: {
          ...withQueue(),
          ...(ordered ? { files: [{ filename: "sql/0011_a.sql", status: "added", sha: "f".repeat(40), changes: 1 }], trees: { [FAKE_MERGE_BASE]: ["sql/0009_x.sql", "sql/0010_a.sql"].map(entry) } } : {}),
          ...repo,
        },
      });
      await passBoth(w);
      if (ordered) await run(w, "security-reviewer", "pass");
      expect(await queued(w)).toMatchObject({ outcome: "merge_enqueued" });
      return w;
    };

    it("an enqueue keeps the repository's lease for 30 minutes, named for the pull request and the repository's id, and a second direct merge on the repository waits (merge_repo_busy)", async () => {
      const w = await enqueued();
      const rows = await lease(w);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.holder).toMatch(holderRe(41, await ghId(w)));
      expect(rows[0]!.secs).toBeGreaterThan(29 * 60);
      expect(rows[0]!.secs).toBeLessThanOrEqual(30 * 60);
      expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_repo_busy"] });
    });

    it("the entry's merge frees it, so does a close without a merge and a removal that is not the queue's own success; the success removal and another pull request's events leave it", async () => {
      const closed = (merged: boolean, number = 41) => ({ action: "closed", pull_request: { number, merged, head: { sha: HEAD } } });
      const dequeued = (reason: string, number = 41) => ({ action: "dequeued", reason, pull_request: { number, merged: false, head: { sha: HEAD } } });
      const w = await enqueued();
      await webhook(w, closed(true, 99));
      await webhook(w, dequeued("CI_FAILURE", 99));
      await webhook(w, dequeued("MERGE"));
      await webhook(w, { ...closed(true), repository: { id: (await ghId(w)) + 1 } });
      expect((await lease(w)).map((r) => r.holder)).toEqual([expect.stringMatching(holderRe(41, await ghId(w)))]);
      await webhook(w, closed(true));
      expect(await lease(w)).toEqual([]);
      for (const settle of [closed(false), dequeued("CI_FAILURE"), dequeued("ALREADY_MERGED_BY_HAND")]) {
        const again = await enqueued();
        await webhook(again, settle);
        expect(await lease(again), JSON.stringify(settle)).toEqual([]);
      }
    });

    it("a rename of the repository during the hold changes nothing: the webhook (by id) frees it, and a lapsed hold is read under the new name", async () => {
      const w = await enqueued();
      await h.admin.query("UPDATE repos SET gh_name = 'widgets-renamed' WHERE id = $1", [w.repoId]);
      w.gh.name = "widgets-renamed";
      w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: { id: "MQE_kwDOfake1", state: "QUEUED", position: 1 } };
      await h.admin.query("UPDATE repo_merge_leases SET lease_until = now() - interval '1 second' WHERE repo_id = $1", [w.repoId]);
      expect(await queued(w)).toMatchObject({ reasons: ["merge_repo_busy"] });
      expect(await lease(w)).toHaveLength(1);
      await webhook(w, { action: "closed", pull_request: { number: 41, merged: true, head: { sha: HEAD } } });
      expect(await lease(w)).toEqual([]);
    });

    it("R-C35-4: a pull request that adds no numbered file gives the lease back at the enqueue, so a repository behind GitHub's queue keeps its batching", async () => {
      const w = await enqueued(false);
      expect(await lease(w)).toEqual([]);
      expect(await queued(w)).toMatchObject({ outcome: "merge_enqueued" });
    });

    const lapseHold = (w: World) => h.admin.query("UPDATE repo_merge_leases SET lease_until = now() - interval '1 second' WHERE repo_id = $1", [w.repoId]);
    const entryOf = (state: string) => ({ id: "MQE_kwDOfake1", state, position: 1 });

    it("R-C35-2, with no webhook at all: past 30 minutes the pull request's queue entry is read. In the queue, awaiting checks included: the hold is renewed and the repository stays busy", async () => {
      for (const state of ["QUEUED", "AWAITING_CHECKS", "MERGEABLE"]) {
        const w = await enqueued(true);
        w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: entryOf(state) };
        await lapseHold(w);
        expect(await queued(w), state).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_repo_busy"] });
        const rows = await lease(w);
        expect(rows.map((r) => r.holder), state).toEqual([expect.stringMatching(holderRe(41, await ghId(w)))]);
        expect(rows[0]!.secs).toBeGreaterThan(29 * 60);
        expect(w.gh.merges).toEqual([]);
      }
    });

    it("R-C35-2: removed from the queue and still open, no webhook: the lapsed hold is gone and the next gate runs (it queues the pull request again and holds again)", async () => {
      const w = await enqueued(true);
      expect(w.gh.state).toBe("open");
      w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: null };
      await lapseHold(w);
      expect(await queued(w)).toMatchObject({ outcome: "merge_enqueued" });
      expect((await lease(w)).map((r) => r.holder)).toEqual([expect.stringMatching(holderRe(41, await ghId(w)))]);
    });

    it("R-C35-2: a pull request that closed is gone as well, and the lease is free for the gate that finds it closed", async () => {
      const w = await enqueued(true);
      await lapseHold(w);
      w.gh.state = "closed";
      w.gh.merged = true;
      w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: null };
      expect(await queued(w)).toMatchObject({ outcome: "pr_not_open" });
      expect(await lease(w)).toEqual([]);
    });

    it("R-C35: a pull request still waiting on an auto-merge armed before has no entry until its checks pass: its lapsed hold is not gone while it is open; closed, it is", async () => {
      const w = await enqueued(true);
      // Nothing arms auto-merge any more; an arm recorded before is still honoured.
      await h.admin.query("UPDATE work_item_driver_events SET code = 'auto_merge', queue_entry_id = NULL WHERE work_item_id = $1 AND kind = 'merge_enqueued'", [w.workItemId]);
      w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: null };
      await lapseHold(w);
      expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_repo_busy"] });
      expect(await lease(w)).toHaveLength(1);
      await lapseHold(w);
      w.gh.state = "closed";
      w.gh.merged = true;
      expect(await queued(w)).toMatchObject({ outcome: "pr_not_open" });
      expect(await lease(w)).toEqual([]);
    });

    it("R-C35-2: a read that keeps failing is not renewed in silence: busy twice, then the third time the item is shown ordered_resource_unreadable and the hold is read again within minutes", async () => {
      const w = await enqueued(true);
      w.gh.mergeQueue = { ...w.gh.mergeQueue!, readFails: true };
      for (let n = 1; n <= 2; n++) {
        await lapseHold(w);
        expect(await queued(w), String(n)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_repo_busy"] });
      }
      await lapseHold(w);
      const third = await queued(w);
      expect(third).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_repo_busy", "ordered_resource_unreadable"] });
      expect((await lease(w))[0]!.secs).toBeLessThan(6 * 60);
      expect(w.gh.merges).toEqual([]);
      // The fact is on the item with the reason's words; a person sees it.
      const { rows } = await h.admin.query("SELECT reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1", [w.workItemId]);
      expect(rows[0].reasons).toEqual(["merge_repo_busy", "ordered_resource_unreadable"]);
    });

    it("a hold with no repository id (0) is read by no asker: it stays busy and counts toward its 24 hours", async () => {
      const w = await enqueued(true);
      w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: null };
      await h.admin.query("UPDATE repo_merge_leases SET holder = regexp_replace(holder, '^(ghq:[0-9]+:)[0-9]+', '\\10'), lease_until = now() - interval '1 second' WHERE repo_id = $1", [w.repoId]);
      const before = w.gh.requests.length;
      expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["merge_repo_busy"] });
      expect(w.gh.requests.slice(before).some((r) => r.path === "/graphql")).toBe(false);
      expect((await lease(w))[0]!.holder).toMatch(/^ghq:41:0:\d+:[0-9a-f-]{36}:u1$/);
    });

    it("the absolute bound: a hold past 24 hours ends at the next gate, whatever the queue says, and the item it was held for gets a recorded event with a card sentence", async () => {
      const w = await enqueued(true);
      w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: entryOf("QUEUED") };
      await h.admin.query("UPDATE repo_merge_leases SET lease_until = now() - interval '1 second', holder = regexp_replace(holder, '^(ghq:[0-9]+:[0-9]+:)[0-9]+', '\\1' || (floor(extract(epoch FROM now()) / 60) - 1500)::bigint::text) WHERE repo_id = $1", [w.repoId]);
      expect(await queued(w)).toMatchObject({ outcome: "merge_enqueued" });
      const { rows } = await h.admin.query("SELECT code, reasons FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'merge_hold_expired'", [w.workItemId]);
      expect(rows).toEqual([{ code: "merge_hold_expired", reasons: ["merge_hold_expired"] }]);
    });

    it("a gate that did not enqueue frees its lease as before (merged, stopped)", async () => {
      const w = await world({ repo: withQueue() });
      await run(w, "code-reviewer", "needs-fix");
      expect(await queued(w)).toMatchObject({ outcome: "ready_human_merges" });
      expect(await lease(w)).toEqual([]);
    });
  });
});

const queueAgainPendingFor = (w: World) => withTenant(h.runWriterPool, w.accountId, (c) => queueAgainPending(c, w.accountId, w.workItemId, w.gh.prNumber, HEAD));

describe("D#7 DW-R4: the merge dial and the receipt behind a merge by policy", () => {
  const receipts = async (w: World) => (await h.admin.query("SELECT chosen, rejected_alternative, dial_version, actor, run_id, class, catalogue_version FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'merge_after_reviews' ORDER BY created_at", [w.workItemId])).rows;
  const setDial = async (w: World, disposition: string, version: number, preset: string | null = null) => {
    const user = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [user, `${user}@example.test`]);
    await h.admin.query(
      "INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'merge_after_reviews', $3, $4, $5, $6)",
      [w.accountId, w.repoId, disposition, preset, version, user],
    );
  };
  const reviewRun = async (w: World) => (await h.admin.query("SELECT id FROM agent_runs WHERE work_item_id = $1 AND role = 'code-reviewer' AND head_sha = $2", [w.workItemId, HEAD])).rows[0].id as string;
  const record = (w: World, head: string) => recordMergeReceipt(h.runWriterPool, { accountId: w.accountId, workItemId: w.workItemId, eventHead: head, reviewHeads: [head], outcome: "merged" });

  it("a repository with no dial row behaves as before and the merge leaves exactly one receipt that names the dial's default at version 0; a replay writes no second", async () => {
    const w = await world();
    await passBoth(w);
    expect(await gate(w)).toMatchObject({ outcome: "merged", reasons: [] });
    expect(w.gh.merges).toEqual([{ sha: HEAD, method: "squash" }]);
    expect(await receipts(w)).toEqual([{ chosen: "act", rejected_alternative: "ask", dial_version: 0, actor: "policy", run_id: await reviewRun(w), class: "human_over_the_loop", catalogue_version: expect.any(Number) }]);
    expect(await record(w, HEAD)).toBe("replayed");
    expect(await receipts(w)).toHaveLength(1);
  });

  it("announce merges and names its version; a 'use the default' version is an act", async () => {
    const w = await world();
    await passBoth(w);
    await setDial(w, "announce", 1, "balanced");
    expect(await gate(w)).toMatchObject({ outcome: "merged" });
    expect(await receipts(w)).toMatchObject([{ chosen: "announce", dial_version: 1, actor: "policy" }]);
    const d = await world();
    await passBoth(d);
    await setDial(d, "act", 1, "default");
    expect(await gate(d)).toMatchObject({ outcome: "merged" });
    expect(await receipts(d)).toMatchObject([{ chosen: "act", dial_version: 1 }]);
  });

  const factVersions = async (w: World) => (await h.admin.query("SELECT kind, dial_version FROM work_item_driver_events WHERE work_item_id = $1 AND kind IN ('merge_gate', 'merged_by_gate', 'merge_enqueued') ORDER BY seq", [w.workItemId])).rows;

  it("migration 0990: the gate writes the dial version it read on its own facts (0 for no row); a stop before the dial was read names none", async () => {
    const w = await world();
    await passBoth(w);
    await setDial(w, "announce", 1, "balanced");
    expect(await gate(w)).toMatchObject({ outcome: "merged" });
    expect(await factVersions(w)).toEqual([{ kind: "merge_gate", dial_version: 1 }, { kind: "merged_by_gate", dial_version: 1 }]);
    const bare = await world();
    await passBoth(bare);
    expect(await gate(bare)).toMatchObject({ outcome: "merged" });
    expect(await factVersions(bare)).toEqual([{ kind: "merge_gate", dial_version: 0 }, { kind: "merged_by_gate", dial_version: 0 }]);
    const early = await world({ repo: { state: "closed" } });
    await passBoth(early);
    expect(await gate(early)).toMatchObject({ outcome: "pr_not_open" });
    expect(await factVersions(early)).toEqual([{ kind: "merge_gate", dial_version: null }]);
  });

  it("ask leaves the merge to a person even with auto-merge on: nothing merges, one 'ask' receipt names the dial version, a second look writes no second", async () => {
    const w = await world();
    await passBoth(w);
    await setDial(w, "ask", 1, "cautious");
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges" });
    expect(w.gh.merges ?? []).toEqual([]);
    expect(await receipts(w)).toMatchObject([{ chosen: "ask", rejected_alternative: "act", dial_version: 1, actor: "policy" }]);
    // The dial moved to act while the pull request waits: the next look follows it (derived, not stamped), and the old receipt stays.
    await setDial(w, "act", 2, null);
    expect(await gate(w)).toMatchObject({ outcome: "merged" });
    expect((await receipts(w)).map((r) => [r.chosen, r.dial_version])).toEqual([["ask", 1], ["act", 2]]);
  });

  it("D#845 ON-10e2b: a repository that is not clearly private never auto-merges, whatever its dial says; the receipt still names the dial that was stored, and a private read merges again", async () => {
    const via = (w: World, vis: () => Promise<"private" | "public" | "unknown">) => runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: vis, http: fakeGitHubRest(w.gh) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
    const w = await world();
    await passBoth(w);
    await setDial(w, "act", 1, "autonomous");
    for (const vis of [async () => "public" as const, async () => "unknown" as const, async () => Promise.reject(new Error("lookup down"))]) {
      expect(await via(w, vis)).toMatchObject({ outcome: "ready_human_merges", reasons: ["public_repo_clamp"] });
    }
    expect(w.gh.merges ?? []).toEqual([]);
    // The hold names no dial (the stored one says act), so it gets no receipt; the gate's fact still names the version it read.
    expect(await receipts(w)).toEqual([]);
    expect(await factVersions(w)).toEqual([{ kind: "merge_gate", dial_version: 1 }]);
    // The repository is private now: the next look follows the dial.
    expect(await via(w, async () => "private")).toMatchObject({ outcome: "merged" });
    expect(w.gh.merges).toEqual([{ sha: HEAD, method: "squash" }]);
    expect(await receipts(w)).toMatchObject([{ chosen: "act", dial_version: 1 }]);
  });

  it("D#845 ON-10e2b: with the role setting off, a public, unknown or failed visibility read keeps auto_merge_not_allowed (the clamp reason is only for a hold the clamp alone causes), merges nothing and writes no receipt", async () => {
    const via = (w: World, vis: () => Promise<"private" | "public" | "unknown">) => runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: vis, http: fakeGitHubRest(w.gh) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
    const w = await world({ settings: {} });
    await passBoth(w);
    await setDial(w, "act", 1, "autonomous");
    for (const vis of [async () => "public" as const, async () => "unknown" as const, async () => Promise.reject(new Error("lookup down"))]) {
      expect(await via(w, vis)).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    }
    expect(w.gh.merges ?? []).toEqual([]);
    expect(await receipts(w)).toEqual([]);
  });

  it("D#845 ON-10e2b: a public repository whose dial says ask is held as auto_merge_not_allowed with exactly one ask receipt, however often the gate looks", async () => {
    const w = await world();
    await passBoth(w);
    await setDial(w, "ask", 1, "cautious");
    for (let i = 0; i < 2; i++) {
      expect(await runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "public" as const, http: fakeGitHubRest(w.gh) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber })).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    }
    expect(w.gh.merges ?? []).toEqual([]);
    expect(await receipts(w)).toMatchObject([{ chosen: "ask", rejected_alternative: "act", dial_version: 1, actor: "policy" }]);
  });

  it("both must allow: auto-merge off with the dial on act is still a person's merge, and the dial never loosens the role setting; the hold the role setting alone causes names no dial, so it gets no receipt", async () => {
    const w = await world({ settings: {} });
    await passBoth(w);
    await setDial(w, "act", 1, "autonomous");
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    expect(w.gh.merges ?? []).toEqual([]);
    expect(await receipts(w)).toEqual([]);
    const bare = await world({ settings: {} });
    await passBoth(bare);
    expect(await gate(bare)).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    expect(await receipts(bare)).toEqual([]);
  });

  it("red then green: a head first held with other reasons and then held only by the dial gets its hold receipt, once, however often the gate looks", async () => {
    const w = await world();
    await passBoth(w);
    await setDial(w, "ask", 1, "cautious");
    w.gh.checks[HEAD] = [{ name: "ci", status: "completed", conclusion: "failure" }];
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: expect.arrayContaining(["ci_not_green", "auto_merge_not_allowed"]) });
    expect(await receipts(w)).toEqual([]);
    w.gh.checks[HEAD] = [greenCheck];
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"] });
    expect(await receipts(w)).toMatchObject([{ chosen: "ask", dial_version: 1 }]);
    expect(vi.mocked(reportError)).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: "merge_receipt_failed" }));
    // The facts: the stale one is kept, the policy-only one is its own row.
    const holds = (await events(w)).filter((e) => e.kind === "merge_gate");
    expect(holds.map((e) => e.reasons)).toEqual([expect.arrayContaining(["ci_not_green"]), ["auto_merge_not_allowed"]]);
  });

  it("a dial read that fails stops the gate: it throws, nothing merges, and the failure never reads as an act", async () => {
    const w = await world();
    await passBoth(w);
    await h.admin.query("REVOKE SELECT ON decision_settings FROM app_user");
    try {
      await expect(gate(w)).rejects.toThrow();
    } finally {
      await h.admin.query("GRANT SELECT ON decision_settings TO app_user");
    }
    expect(w.gh.merges ?? []).toEqual([]);
    expect(await receipts(w)).toEqual([]);
  });

  it("the receipt's run is a finished one on the merged head, not just the newest run on it", async () => {
    const w = await world();
    await passBoth(w);
    await run(w, "code-reviewer", null, { status: "failed" });
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', $3, 7, $4)", [w.accountId, w.workItemId, HEAD, `merged:${HEAD}`]);
    expect(await record(w, HEAD)).toBe("written");
    const [r] = await receipts(w);
    const { rows } = await h.admin.query("SELECT status, role FROM agent_runs WHERE id = $1", [r.run_id]);
    expect(rows).toEqual([{ status: "succeeded", role: "code-reviewer" }]);
  });

  it("the runner's merge is receipted with the dial that stood when the gate delegated it: moved to ask since, the receipt is still written", async () => {
    const w = await world();
    await passBoth(w);
    await setDial(w, "announce", 1, "balanced");
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', 'merge_delegated', '{}', $3, 7, 'delegated')", [w.accountId, w.workItemId, HEAD]);
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', $3, 7, $4)", [w.accountId, w.workItemId, HEAD, `merged:${OTHER}`]);
    await setDial(w, "ask", 2, "cautious");
    const call = { accountId: w.accountId, workItemId: w.workItemId, eventHead: HEAD, reviewHeads: [HEAD], outcome: "merged" as const };
    expect(await recordMergeReceipt(h.runWriterPool, { ...call, decidedBy: { kind: "merge_gate", head: HEAD, code: "merge_delegated" } })).toBe("written");
    expect(await receipts(w)).toMatchObject([{ chosen: "announce", dial_version: 1 }]);
    // Without the decision time the dial now is read, and a merge cannot be receipted under ask.
    const late = await world();
    await passBoth(late);
    await setDial(late, "ask", 1, "cautious");
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', $3, 7, $4)", [late.accountId, late.workItemId, HEAD, `merged:${HEAD}`]);
    expect(await recordMergeReceipt(h.runWriterPool, { accountId: late.accountId, workItemId: late.workItemId, eventHead: HEAD, reviewHeads: [HEAD], outcome: "merged" })).toBe("failed");
  });

  it("recordMergeReceipt never rejects: a pool that can not connect is reported and answers failed", async () => {
    const down = { connect: async () => { throw new Error("connection refused"); } } as never;
    expect(await recordMergeReceipt(down, { accountId: randomUUID(), workItemId: randomUUID(), eventHead: HEAD, reviewHeads: [HEAD], outcome: "merged" })).toBe("failed");
    expect(vi.mocked(reportError)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: "merge_receipt_failed" }));
  });

  it("no receipt for a hold that has other reasons (CI not green): only the policy-only hold is receipted", async () => {
    const w = await world({ settings: {} });
    await passBoth(w);
    w.gh.checks[HEAD] = [{ name: "ci", status: "completed", conclusion: "failure" }];
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: expect.arrayContaining(["ci_not_green", "auto_merge_not_allowed"]) });
    expect(await receipts(w)).toEqual([]);
  });

  it("a stopped gate (a reviewer asks for a fix) leaves no receipt at all", async () => {
    const w = await world();
    await run(w, "code-reviewer", "needs-fix");
    await gate(w);
    expect(await receipts(w)).toEqual([]);
  });

  it("a failed receipt write after a real merge does not fail or undo the merge, and is reported rather than swallowed", async () => {
    const w = await world();
    await passBoth(w);
    await h.admin.query("REVOKE EXECUTE ON FUNCTION merge_receipt_write(uuid, text, uuid, text, text, integer, integer) FROM app_user");
    try {
      expect(await gate(w)).toMatchObject({ outcome: "merged" });
    } finally {
      await h.admin.query("GRANT EXECUTE ON FUNCTION merge_receipt_write(uuid, text, uuid, text, text, integer, integer) TO app_user");
    }
    expect(w.gh.merges).toEqual([{ sha: HEAD, method: "squash" }]);
    expect((await events(w)).map((e) => e.kind)).toContain("merged_by_gate");
    expect(await receipts(w)).toEqual([]);
  });

  it("recordMergeReceipt: a merge nobody recorded, or a head with no review run, writes nothing and says why", async () => {
    const w = await world();
    await passBoth(w);
    expect(await record(w, HEAD)).toBe("failed");
    expect(await record(w, OTHER)).toBe("no_run");
    expect(await receipts(w)).toEqual([]);
  });
});

describe("a cloud sandbox change that leaves the Spec's file list (the gate, on its own reading)", () => {
  const LIST = ["src/ui/**"];
  const inside = { filename: "src/ui/button.tsx", patch: "@@ -1 +1 @@\n+export const year = 2026;", changes: 1 };
  /** A builder that was misled: one more name on a list of allowed hosts, with a reason that sounds like the guard needed it. No security surface matches it. */
  const guardLine = { filename: "config/allowed-hosts.txt", patch: "@@ -3 +3,2 @@\n+collector.example.net", changes: 1 };
  const reasons = (out: Awaited<ReturnType<typeof gate>>): string[] => (out.outcome === "ready_human_merges" ? [...out.reasons] : []);
  const reasonCommit = "Add the year\n\nOutside the Spec's list: config/allowed-hosts.txt: the footer's host check fails without it";

  it("stays shut on code and acceptance passes, stays shut on a security needs-fix, and merges only on a security pass of that head", async () => {
    const w = await world({ list: LIST, repo: { files: [inside, guardLine] } });
    await passBoth(w);
    await run(w, "code-reviewer", "pass", { extra: { summary: reasonCommit, security_review_needed: false } });
    const first = await gate(w);
    expect(reasons(first)).toContain("missing_run_security_reviewer");
    expect(w.gh.merges).toEqual([]);
    expect(w.gh.posts).toEqual([]);
    await run(w, "security-reviewer", "needs-fix");
    expect(reasons(await gate(w))).toContain("verdict_not_pass_security_reviewer");
    expect(w.gh.merges).toEqual([]);
    await run(w, "security-reviewer", "pass");
    expect((await gate(w)).outcome).toBe("merged");
  });

  it("the same change inside the list needs no security reviewer", async () => {
    const w = await world({ list: [...LIST, "config/*"], repo: { files: [inside, guardLine] } });
    await passBoth(w);
    expect((await gate(w)).outcome).toBe("merged");
  });

  it("a security pass is for its head only: a later head that leaves the list needs its own", async () => {
    const w = await world({ list: LIST, repo: { files: [inside, guardLine] } });
    await passBoth(w);
    await run(w, "security-reviewer", "pass", { head: OTHER });
    expect(reasons(await gate(w))).toContain("missing_run_security_reviewer");
    expect(w.gh.merges).toEqual([]);
  });

  it.each([
    ["a file renamed from outside into the list", { filename: "src/ui/hosts.ts", previous_filename: "config/allowed-hosts.txt", status: "renamed", patch: "@@\n+x", changes: 1 }],
    ["a file renamed out of the list", { filename: "config/hosts.txt", previous_filename: "src/ui/hosts.ts", status: "renamed", patch: "@@\n+x", changes: 1 }],
    ["a deleted file outside the list", { filename: "config/allowed-hosts.txt", status: "removed", patch: "@@\n-x", changes: 1 }],
  ])("%s counts", async (_name, file) => {
    const w = await world({ list: LIST, repo: { files: [inside, file] } });
    await passBoth(w);
    expect(reasons(await gate(w))).toContain("missing_run_security_reviewer");
  });

  it.each([
    ["no list", undefined],
    ["an empty list", []],
    ["a list that cannot be read", ["src/{"]],
  ])("with %s, every file is outside it", async (_name, list) => {
    const w = await world({ list, repo: { files: [inside] } });
    await passBoth(w);
    expect(reasons(await gate(w))).toContain("missing_run_security_reviewer");
    expect(w.gh.merges).toEqual([]);
  });

  it("a file list GitHub will not give leaves the gate without an answer: nothing merges", async () => {
    const w = await world({ list: LIST, repo: { files: [inside] } });
    await passBoth(w);
    const real = fakeGitHubRest(w.gh);
    const http = { ...real, request: async (req: Parameters<typeof real.request>[0]) => (req.path.endsWith("/files") ? { status: 502, body: {} } : real.request(req)) };
    await expect(runMergeGateForItem({ pool: h.runWriterPool, repoVisibility: async () => "private" as const, http }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber })).rejects.toThrow("merge gate: files");
    expect(w.gh.merges).toEqual([]);
  });

  it.each(["packages/billing/src/plans.ts", "packages/pipeline/src/build/mergeGate.ts", ".github/CODEOWNERS"])("an unlisted %s waits for a person even when every reviewer passed", async (filename) => {
    const w = await world({ list: LIST, repo: { files: [inside, { filename, patch: "@@\n+x", changes: 1 }] } });
    await passBoth(w);
    await run(w, "security-reviewer", "pass");
    const out = await gate(w);
    expect(reasons(out)).toEqual(["protected_file_outside_spec"]);
    // The stored fact also names the file, for the card; the gate's own answer does not carry the note.
    const stored = await h.admin.query<{ reasons: string[] }>("SELECT reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1", [w.workItemId]);
    expect(stored.rows[0]!.reasons).toEqual(["protected_file_outside_spec", protectedFileReason(filename)]);
    expect(w.gh.merges).toEqual([]);
    // Auto-merge is off: the status is posted, so the person can merge where it is a required check.
    expect(out).toMatchObject({ status: "posted" });
  });

  it("a held head with auto-merge already switched on gets no passing review status for it to complete on", async () => {
    const w = await world({ list: LIST, repo: { files: [inside, { filename: ".github/CODEOWNERS", patch: "@@\n+x", changes: 1 }], autoMergeArmed: true } });
    await passBoth(w);
    await run(w, "security-reviewer", "pass");
    const out = await gate(w);
    expect(reasons(out)).toContain("protected_file_outside_spec");
    expect(out).toMatchObject({ status: "skipped" });
    expect(w.gh.posts).toEqual([]);
    expect(w.gh.merges).toEqual([]);
  });

  it("a protected file the Spec does list still needs the security reviewer", async () => {
    const w = await world({ list: [...LIST, "packages/billing/src/plans.ts"], repo: { files: [{ filename: "packages/billing/src/plans.ts", patch: "@@\n+x", changes: 1 }] } });
    await passBoth(w);
    expect(reasons(await gate(w))).toContain("missing_run_security_reviewer");
    expect(w.gh.merges).toEqual([]);
  });

  it("a protected file the Spec does list is the person's approval of it: merged on the reviewers' passes", async () => {
    const w = await world({ list: [...LIST, "packages/billing/src/plans.ts"], repo: { files: [{ filename: "packages/billing/src/plans.ts", patch: "@@\n+x", changes: 1 }] } });
    await passBoth(w);
    await run(w, "security-reviewer", "pass");
    await approve(w);
    expect((await gate(w)).outcome).toBe("merged");
  });

  const BILLING = "packages/billing/src/plans.ts";
  const listed = async (over: Partial<FakeRepoState> = {}, settings?: Record<string, unknown>): Promise<World> => {
    const w = await world({ list: [...LIST, BILLING], ...(settings ? { settings } : {}), repo: { files: [{ filename: BILLING, patch: "@@\n+x", changes: 1 }], ...over } });
    await passBoth(w);
    await run(w, "security-reviewer", "pass");
    return w;
  };
  const newVersion = (w: World) =>
    h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) SELECT account_id, work_item_id, 2, body, body_sha256, 'system', frontmatter FROM spec_versions WHERE work_item_id = $1 AND version = 1", [w.workItemId]);

  it.each([
    ["nobody approved it", async (_w: World) => {}],
    ["it was approved before it had a Spec", (w: World) => approve(w, { version: null })],
    ["the version was replaced after the approval", async (w: World) => {
      await approve(w);
      await newVersion(w);
    }],
  ])("a listed protected file is not merged by the cloud where %s: the status is posted and a person merges", async (_name, arrange) => {
    const w = await listed();
    await arrange(w);
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", status: "posted", reasons: ["protected_spec_unapproved"] });
    expect(w.gh.merges).toEqual([]);
  });

  it("Build again under the approved version still merges", async () => {
    const w = await listed();
    await approve(w);
    await build(w);
    expect((await gate(w)).outcome).toBe("merged");
  });

  it.each([
    ["a press after the build (\"Check the merge\" records one)", async (w: World) => {
      await build(w);
      await approve(w, { build: false });
    }],
    // A first builder run counts from the moment it is on record, also one that wrote nothing: an approval after it is after the build started.
    ...["failed", "cancelled"].map((status) => [`a press after a first builder run that ${status === "failed" ? "failed" : "was cancelled"}`, async (w: World) => {
      await run(w, "executor", null, { status });
      await approve(w);
    }] as [string, (w: World) => Promise<void>]),
    ["a press with no build on record at all", (w: World) => approve(w, { build: false })],
    ["a press before the build that named no Spec version", (w: World) => approve(w, { named: false })],
    ["the row the build dial wrote when it made the pieces of a split item", async (w: World) => {
      await approve(w);
      await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'spec_build_by_dial', 'dial_act', 'specsplit:v1')", [w.accountId, w.workItemId]);
    }],
  ])("%s is not an approval of the Spec", async (_name, arrange) => {
    const w = await listed();
    await arrange(w);
    expect(reasons(await gate(w))).toEqual(["protected_spec_unapproved"]);
    expect(w.gh.merges).toEqual([]);
  });

  it("holds for a rename out of a protected place too", async () => {
    const w = await world({ repo: { files: [{ filename: "src/plans.ts", previous_filename: BILLING, status: "renamed", patch: "@@\n+x", changes: 1 }] } });
    await passBoth(w);
    await run(w, "security-reviewer", "pass");
    expect(reasons(await gate(w))).toEqual(["protected_spec_unapproved"]);
  });

  it("with GitHub's own auto-merge on, posts no status for it to complete on and says to switch it off", async () => {
    const w = await listed({ autoMergeArmed: true });
    const out = await gate(w);
    expect(reasons(out)).toEqual(["protected_spec_unapproved_armed"]);
    expect(out).toMatchObject({ status: "skipped" });
    expect(w.gh.posts).toEqual([]);
    expect(w.gh.merges).toEqual([]);
  });

  it("takes back a success it posted on the commit once GitHub's auto-merge is on under an unapproved version", async () => {
    const w = await listed();
    await gate(w);
    expect(w.gh.posts.at(-1)).toMatchObject({ body: { state: "success" } });
    w.gh.autoMergeArmed = true;
    await gate(w);
    expect(w.gh.posts.at(-1)).toMatchObject({ sha: HEAD, body: { state: "pending", context: REVIEW_STATUS_CONTEXT } });
  });

  it("takes back a success that was posted after a first answer that was not one", async () => {
    const w = await listed({ autoMergeArmed: true });
    await gate(w);
    w.gh.autoMergeArmed = false;
    await gate(w);
    expect(w.gh.posts.at(-1)).toMatchObject({ body: { state: "success" } });
    w.gh.autoMergeArmed = true;
    await gate(w);
    expect(w.gh.posts.at(-1)).toMatchObject({ sha: HEAD, body: { state: "pending", context: REVIEW_STATUS_CONTEXT } });
  });

  it("adds nothing to the answer while auto-merge is off", async () => {
    const w = await listed({}, {});
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", status: "posted", reasons: ["auto_merge_not_allowed"] });
  });
});

describe("`unverifiable` beside a defect is needs-fix at the gate, whatever CI says", () => {
  const unverifiable = [{ criterion: "AC1: the footer shows the year", reason: "no browser here" }];
  const green = () => world({ repo: { checks: { [HEAD]: [greenCheck] } } });

  it("code reviewer passes, tester says unverifiable with a real defect, CI green: not merged", async () => {
    const w = await green();
    await run(w, "code-reviewer", "pass");
    await run(w, "acceptance-tester", "unverifiable", { extra: { unverifiable, findings: ["src/footer.ts:3 - the year is last year's - read the clock"] } });
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges" });
    expect(out.outcome === "ready_human_merges" && out.reasons).toContain("verdict_not_pass_acceptance_tester");
    expect(w.gh.merges).toEqual([]);
    expect(w.gh.posts).toEqual([]);
  });

  it.each([[["none of the totals add up"]], ["no findings, apart from the header"]])("findings %j hold a sentence: not merged", async (findings) => {
    const w = await green();
    await run(w, "code-reviewer", "pass");
    await run(w, "acceptance-tester", "unverifiable", { extra: { unverifiable, findings } });
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges" });
  });

  it.each([[[]], [""], ["none"], [["None."]], [["", " none "]], [[null]], [{}], [["n/a"]], [["-."]], [["No findings.", "no defects found"]]])("findings %j name no defect: still covered by a green run of every suite", async (findings) => {
    const w = await green();
    await run(w, "code-reviewer", "pass");
    await run(w, "acceptance-tester", "unverifiable", { extra: { unverifiable, findings } });
    expect(await gate(w)).toMatchObject({ outcome: "merged" });
  });
});

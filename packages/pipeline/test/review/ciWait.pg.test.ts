import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { listDriverEvents } from "@fx/core/src/work-items/driverEvents.js";
import type { GitHubHttp } from "../../src/build/githubMergePort.js";
import { createCiGate, type CiGate } from "../../src/review/ciWait.js";
import { rejectionWordSql, unreadUnverifiableSql } from "@fx/core/src/runActions/retryKind.js";
import { readUnverifiable } from "@fx/core/src/work-items/unverifiable.js";
import { readPublicPullRequest } from "../../src/review/publicPullRequest.js";
import { recordRound } from "../../src/review/roundDecision.js";
import { readVerdict } from "../../src/review/verdicts.js";
import { namesDefect } from "@fx/core/src/runActions/retryKind.js";
import { combineReviewAnswer } from "@fulcrumaxe/runner-protocol";
import { reviewerUnverifiableSentence } from "@fx/core/src/work-items/activity.js";
import { readReviewHold } from "@fx/core/src/work-items/reviewHold.js";
import { discussingItem } from "../plan/helpers/panelFixtures.js";
import { createFakeExecutionTarget } from "../build/helpers/fakeExecutionTarget.js";
import { seedAccount, seedRepo } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";
import { fakeGitHubRest, freshRepo, type FakeRepoState } from "./helpers/fakeGitHubRest.js";
import { fakeGitHubLocal, gate1World, type Gate1World } from "./helpers/fakeGitHubLocal.js";
import { ACTIONS_APP_ID, GATE1_WORKFLOW_CONTEXTS, parseGate1AttestRepos } from "../../src/review/gate1Attest.js";
import { startMergeTlsGitHub, type MergeTlsGitHub } from "./helpers/fakeGitHubMergeTls.js";

/**
 * D#598 P7b [pg]: a verdict is not recorded while the head's CI or a repo-wide guard is still running.
 *
 * Real Postgres (work items, reviewer runs, transitions), and the CI read goes through the real GitHub port: once over the REST fake that
 * answers like the real API (fakeGitHubRest.ts), once over a strict TLS server (fakeGitHubMergeTls.ts) so the request goes through Node's
 * real connection path with the headers GitHub demands. Everything is a fixture customer repository: another owner and name than ours, a
 * single plane, no pairing, no setting of any kind.
 *
 * Not faked faithfully (said in the PR): how long GitHub takes to start a check after a push, and rate limits. A test moves time by changing
 * the fake's state between two calls.
 */
const h = pgHarness();
const HEAD = "a".repeat(40);
const PR = 41;
const registry = { sandbox: createFakeExecutionTarget().target };
const REQUIRED = ["code-reviewer", "acceptance-tester"] as const;

interface World {
  accountId: string;
  workItemId: string;
  gh: FakeRepoState;
}

async function world(over: { owner?: string; name?: string; repo?: Partial<FakeRepoState> } = {}): Promise<World> {
  const accountId = randomUUID();
  const repoId = randomUUID();
  const owner = over.owner ?? "customer-co";
  const name = over.name ?? "storefront";
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("UPDATE repos SET gh_owner = $2, gh_name = $3 WHERE id = $1", [repoId, owner, name]);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'pr_opened', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
  const body = "1. The footer shows the year.";
  await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', '{\"acceptance_files\":[\"*\",\"src/**\",\"docs/**\",\"sql/**\",\"app/**\",\"apps/**\",\"lib/**\",\"packages/**\",\"test/**\",\"tests/**\",\"config/**\",\"scripts/**\",\"db/**\"]}')", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex")]);
  return { accountId, workItemId, gh: freshRepo({ owner, name, prNumber: PR, headSha: HEAD, checks: { [HEAD]: [] }, ...over.repo }) };
}

async function verdicts(w: World, spec: Array<["code-reviewer" | "acceptance-tester", "pass" | "needs-fix"]>) {
  const out = [];
  for (const [role, verdict] of spec) {
    const id = randomUUID();
    await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, role, JSON.stringify({ verdict }), HEAD]);
    out.push({ role, verdict, runId: id });
  }
  return out;
}

const gateOver = (w: World, http: GitHubHttp = fakeGitHubRest(w.gh)): CiGate => createCiGate({ pool: h.runWriterPool, openHttp: async () => http });
const record = async (w: World, spec: Array<["code-reviewer" | "acceptance-tester", "pass" | "needs-fix"]>, gate: CiGate = gateOver(w), prNumber = PR) =>
  recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber, requiredRoles: REQUIRED, verdicts: await verdicts(w, spec) }, gate);
const stageOf = async (w: World) => (await h.admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE account_id = $1 AND id = $2", [w.accountId, w.workItemId])).rows[0]!.stage;
const transitions = async (w: World) => (await h.admin.query("SELECT to_stage FROM work_item_transitions WHERE work_item_id = $1 AND to_stage IN ('changes_requested', 'review_passed')", [w.workItemId])).rows;
const verdictEvents = async (w: World) => (await withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId))).filter((e) => e.kind === "review_verdicts");
const PASS_BOTH: Array<["code-reviewer" | "acceptance-tester", "pass"]> = [["code-reviewer", "pass"], ["acceptance-tester", "pass"]];

/** Nothing of the round reached the database: no stage change, no transition, no verdict event. */
async function expectNothingRecorded(w: World) {
  expect(await stageOf(w)).toBe("pr_opened");
  expect(await transitions(w)).toEqual([]);
  expect(await verdictEvents(w)).toEqual([]);
}

describe("a pass recorded while CI is running", () => {
  it("is refused: ci_pending, nothing recorded, and the item stays at pr_opened", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "in_progress", conclusion: null }] } } });
    const out = await record(w, PASS_BOTH);
    expect(out).toMatchObject({ decision: "ci_pending", recorded: [], ciReasons: ["check_running"] });
    await expectNothingRecorded(w);
  });

  it("is recorded after CI turns green: the same verdicts, asked again, all_passed and review_passed", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "queued", conclusion: null }] } } });
    const input = await verdicts(w, [["code-reviewer", "pass"], ["acceptance-tester", "pass"]]);
    const ask = () => recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: REQUIRED, verdicts: input }, gateOver(w));
    expect((await ask()).decision).toBe("ci_pending");
    await expectNothingRecorded(w);
    w.gh.checks[HEAD] = [{ name: "build", status: "completed", conclusion: "success" }];
    const out = await ask();
    expect(out.decision).toBe("all_passed");
    expect(await stageOf(w)).toBe("review_passed");
    expect(await verdictEvents(w)).toHaveLength(1);
  });

  it("a needs-fix is a verdict too: it is not recorded while CI runs, and starts the fix round decision once CI finishes", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "in_progress", conclusion: null }] } } });
    const spec: Array<["code-reviewer" | "acceptance-tester", "pass" | "needs-fix"]> = [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]];
    expect((await record(w, spec)).decision).toBe("ci_pending");
    await expectNothingRecorded(w);
    w.gh.checks[HEAD] = [{ name: "build", status: "completed", conclusion: "success" }];
    expect((await record(w, spec)).decision).toBe("fix");
    expect(await stageOf(w)).toBe("changes_requested");
  });

  it("is recorded straight away when CI has already finished green", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: "success" }] } } });
    expect((await record(w, PASS_BOTH)).decision).toBe("all_passed");
    expect(await stageOf(w)).toBe("review_passed");
  });

  it("a repository with no CI at all has nothing to wait for", async () => {
    const w = await world();
    expect((await record(w, PASS_BOTH)).decision).toBe("all_passed");
  });

  it("a check that finished red with the code reviewer's pass: recorded as the code reviewer's needs-fix, a fix round, and the failed check names come back", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: "failure" }, { name: "lint", status: "completed", conclusion: "success" }] } } });
    const out = await record(w, PASS_BOTH);
    expect(out).toMatchObject({ decision: "fix", nextRound: 1, ciFailed: ["build"] });
    expect(await stageOf(w)).toBe("changes_requested");
    expect(out.recorded.map((r) => `${r.role}:${r.verdict}`)).toContain("code-reviewer:needs-fix");
  });

  it("a check that finished red beside the code reviewer's own needs-fix: the failed check names come back too, and the verdicts stay as they were given", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: "failure" }] } } });
    const out = await record(w, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
    expect(out).toMatchObject({ decision: "fix", nextRound: 1, ciFailed: ["build"] });
    expect(out.recorded.map((r) => `${r.role}:${r.verdict}`).sort()).toEqual(["acceptance-tester:pass", "code-reviewer:needs-fix"]);
  });

  it("the code reviewer's needs-fix with a green check carries no failed check", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: "success" }] } } });
    const out = await record(w, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
    expect(out.decision).toBe("fix");
    expect(out.ciFailed).toBeUndefined();
  });

  it("a check that was only cancelled is not red: the verdicts are recorded as given", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: "cancelled" }] } } });
    const out = await record(w, PASS_BOTH);
    expect(out.decision).toBe("all_passed");
    expect(out.ciFailed).toBeUndefined();
  });
});

describe("a repo-wide guard that has not run yet", () => {
  const GUARDS = ["telemetry-error-codes", "audit-log-guard"];

  it("the base branch requires guards that have not appeared on the head: pending until each has reported", async () => {
    const w = await world({ repo: { requiredContexts: GUARDS, checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: "success" }] } } });
    expect(await record(w, PASS_BOTH)).toMatchObject({ decision: "ci_pending", ciReasons: ["required_missing"], ciMissing: ["audit-log-guard", "telemetry-error-codes"] });
    await expectNothingRecorded(w);
    // One guard reports; the other has not started.
    w.gh.checks[HEAD]!.push({ name: "telemetry-error-codes", status: "completed", conclusion: "success" });
    expect((await record(w, PASS_BOTH)).decision).toBe("ci_pending");
    // The last guard is running, then done.
    w.gh.checks[HEAD]!.push({ name: "audit-log-guard", status: "in_progress", conclusion: null });
    expect(await record(w, PASS_BOTH)).toMatchObject({ decision: "ci_pending", ciReasons: ["check_running"] });
    w.gh.checks[HEAD]![2] = { name: "audit-log-guard", status: "completed", conclusion: "success" };
    expect((await record(w, PASS_BOTH)).decision).toBe("all_passed");
  });

  it("a guard reported as a commit status counts the same", async () => {
    const w = await world({ repo: { requiredContexts: ["legacy/guard"], statuses: { [HEAD]: { "legacy/guard": "pending" } } } });
    expect(await record(w, PASS_BOTH)).toMatchObject({ decision: "ci_pending", ciReasons: ["status_pending"] });
    w.gh.statuses[HEAD]!["legacy/guard"] = "success";
    expect((await record(w, PASS_BOTH)).decision).toBe("all_passed");
  });
});

describe("the wait needs GitHub's answer", () => {
  it("an unreadable CI state (GitHub 500) throws and records nothing; it is never read as settled", async () => {
    const w = await world();
    const broken: GitHubHttp = { request: async (req) => (req.path.includes("/check-runs") ? { status: 500, body: { message: "Server Error" } } : fakeGitHubRest(w.gh).request(req)) };
    await expect(record(w, PASS_BOTH, gateOver(w, broken))).rejects.toThrow();
    await expectNothingRecorded(w);
  });

  it("a head that is not a full sha is refused before any call", async () => {
    const w = await world();
    await expect(gateOver(w).read({ accountId: w.accountId, workItemId: w.workItemId, prNumber: PR, headSha: "main" })).rejects.toThrow();
    expect(w.gh.requests).toEqual([]);
  });
});

describe("every account's runs (D#598 C1 section 2 item 3), on a fixture customer repository", () => {
  it("another owner and name, no pairing, no setting: the same refusal and the same record, with no change to the repo row beyond its coordinates", async () => {
    const w = await world({ owner: "some-shop", name: "web", repo: { checks: { [HEAD]: [{ name: "ci", status: "in_progress", conclusion: null }] } } });
    expect((await record(w, PASS_BOTH)).decision).toBe("ci_pending");
    w.gh.checks[HEAD] = [{ name: "ci", status: "completed", conclusion: "success" }];
    expect((await record(w, PASS_BOTH)).decision).toBe("all_passed");
    // The reads went to the customer's own repository.
    expect(w.gh.requests.every((r) => r.path.startsWith("/repos/some-shop/web/"))).toBe(true);
  });
});

describe("through Node's real connection path (TLS, User-Agent, API version and bearer checked by the server)", () => {
  const open: MergeTlsGitHub[] = [];
  afterEach(async () => {
    while (open.length > 0) await open.pop()!.close();
  });

  it("check runs in progress: pending; completed: recorded; the server saw the check-runs and status reads of the head", async () => {
    const w = await world({ owner: "acme", name: "widgets" });
    const g = await startMergeTlsGitHub({ prNumber: 7, headSha: HEAD, checkRuns: [{ name: "build", status: "in_progress", conclusion: null }, { name: "audit-log-guard", status: "queued", conclusion: null }] });
    open.push(g);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = (SELECT repo_id FROM work_items WHERE id = $1)", [w.workItemId]);
    const gate = gateOver(w, g.http);
    expect((await record(w, PASS_BOTH, gate, 7)).decision).toBe("ci_pending");
    await expectNothingRecorded(w);
    g.world.checkRuns = [{ name: "build", status: "completed", conclusion: "success" }, { name: "audit-log-guard", status: "completed", conclusion: "success" }];
    expect((await record(w, PASS_BOTH, gate, 7)).decision).toBe("all_passed");
    const paths = g.world.calls.map((c) => c.path);
    expect(paths).toContain(`/repos/acme/widgets/commits/${HEAD}/check-runs`);
    expect(paths).toContain(`/repos/acme/widgets/commits/${HEAD}/status`);
  });

  it("a commit status still pending over TLS holds the verdict back too", async () => {
    const w = await world({ owner: "acme", name: "widgets" });
    const g = await startMergeTlsGitHub({ prNumber: 7, headSha: HEAD, checkNames: [], requiredChecks: [], statuses: { "ci/legacy": "pending" } });
    open.push(g);
    expect((await record(w, PASS_BOTH, gateOver(w, g.http), 7)).decision).toBe("ci_pending");
    g.world.statuses = { "ci/legacy": "success" };
    expect((await record(w, PASS_BOTH, gateOver(w, g.http), 7)).decision).toBe("all_passed");
  });
});

// ---- Fix round 1 on #325: a moved head is its own answer ----------------------------------------------------------------------

const MOVED = "b".repeat(40);
const RUN_BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";

/** A runner_local world: the run recorded its pull request and branch with its `done`, as the review port reads them. */
async function localWorld(repo: Partial<FakeRepoState> = {}): Promise<World> {
  const w = await world({ repo: { runBranch: RUN_BRANCH, ...repo } });
  await h.admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = (SELECT repo_id FROM work_items WHERE id = $1)", [w.workItemId]);
  const executor = randomUUID();
  await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode) VALUES ($1, $2, $3, 'executor', 'runner', 'succeeded', 'runner_local')", [executor, w.accountId, w.workItemId]);
  await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)", [w.accountId, executor, JSON.stringify({ from: "running", to: "succeeded", viaRunnerDone: true, prNumber: PR, branch: RUN_BRANCH })]);
  return w;
}
const localGate = (w: World): CiGate => createCiGate({ pool: h.runWriterPool, openHttp: async () => fakeGitHubLocal(w.gh).http });

describe("a push to the pull request while the reviewers ran (the head moved)", () => {
  it("runner_local: the CommitChecks read follows the PR's last commit, so a moved head answers head_moved at once: nothing recorded, no wait", async () => {
    // The reviewers judged HEAD; the pull request's last commit is now MOVED, whose checks are still running.
    const w = await localWorld({ headSha: MOVED, checks: { [HEAD]: [], [MOVED]: [{ name: "build", status: "in_progress", conclusion: null }] } });
    const out = await record(w, PASS_BOTH, localGate(w));
    expect(out).toMatchObject({ decision: "head_moved", recorded: [] });
    expect(out.ciReasons).toBeUndefined();
    await expectNothingRecorded(w);
  });

  it("runner_local: a needs-fix on the old head is not recorded either", async () => {
    const w = await localWorld({ headSha: MOVED, checks: { [MOVED]: [] } });
    expect((await record(w, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]], localGate(w))).decision).toBe("head_moved");
    await expectNothingRecorded(w);
  });

  it("runner_local: when the head has not moved the wait is as before (running: ci_pending; finished: recorded)", async () => {
    const w = await localWorld({ checks: { [HEAD]: [{ name: "build", status: "queued", conclusion: null }] } });
    expect((await record(w, PASS_BOTH, localGate(w))).decision).toBe("ci_pending");
    w.gh.checks[HEAD] = [{ name: "build", status: "completed", conclusion: "success" }];
    expect((await record(w, PASS_BOTH, localGate(w))).decision).toBe("all_passed");
  });

  it("sandbox: the read is of the reviewed sha's own checks, so the behaviour is unchanged (the verdicts are recorded; the merge gate's head_moved sends the driver back later)", async () => {
    const w = await world({ repo: { headSha: MOVED, checks: { [HEAD]: [{ name: "build", status: "completed", conclusion: "success" }], [MOVED]: [{ name: "build", status: "in_progress", conclusion: null }] } } });
    expect((await record(w, PASS_BOTH)).decision).toBe("all_passed");
  });

  it("sandbox: the reviewed sha's own checks still running keep the wait (ci_pending), whatever the PR's head is", async () => {
    const w = await world({ repo: { headSha: MOVED, checks: { [HEAD]: [{ name: "build", status: "in_progress", conclusion: null }], [MOVED]: [] } } });
    expect((await record(w, PASS_BOTH)).decision).toBe("ci_pending");
    await expectNothingRecorded(w);
  });
});

/**
 * Two planes: a paired item has a private pull request (reviewed) and a public one on the code repository (the one that merges, with the real CI).
 * The wait reads the public one. Both repositories are fakes that answer like GitHub (fakeGitHubRest.ts), and each opener refuses any coordinates
 * but the expected ones, so a wait that read the private repository's copy, or guessed the code repository, fails here.
 */
describe("a paired item: the wait reads the public pull request's CI", () => {
  const PUB_HEAD = "c".repeat(40);
  const PUB_PR = 12;
  const PUB_REPO = { owner: "customer-co", name: "storefront-public" };
  const green = [{ name: "build", status: "completed", conclusion: "success" }];

  async function pairedWorld(opts: { priv?: FakeRepoState["checks"]; pub?: FakeRepoState["checks"]; prNumber?: number | null; stamp?: string | null; state?: string; managed?: boolean; pubHead?: string; pairing?: boolean; pairedWith?: string; local?: boolean; authorized?: string; required?: string[]; gate1World?: Gate1World; gate1Repos?: string }) {
    const privChecks = opts.priv ?? { [HEAD]: [{ name: "build", status: "queued", conclusion: null }] };
    const w = opts.local === true ? await localWorld({ checks: privChecks }) : await world({ repo: { checks: privChecks } });
    const pubHead = opts.pubHead ?? PUB_HEAD;
    const pub = freshRepo({ ...PUB_REPO, prNumber: PUB_PR, headSha: pubHead, checks: opts.pub ?? { [pubHead]: green }, ...(opts.required ? { requiredContexts: opts.required } : {}) });
    const repoId = (await h.admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [w.workItemId])).rows[0]!.repo_id;
    if (opts.pairing !== false) await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, $3, ARRAY['.autonomous-team/**'])", [repoId, w.accountId, opts.pairedWith ?? "customer-co/storefront-public"]);
    const withPr = opts.prNumber !== null;
    const stamp = opts.stamp === undefined ? PUB_HEAD : opts.stamp;
    await h.admin.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state${withPr ? ", head_sha, tip_sha, pr_number, pr_url" : ""}${opts.managed ? ", managed_by_person_at" : ""})
       VALUES ($1, $2, $3, 'customer-co/storefront-public', $4, ${withPr ? `'${opts.state ?? "pr_opened"}', $5, $5, $6, $7` : "'building'"}${opts.managed ? ", now()" : ""})`,
      withPr ? [w.accountId, w.workItemId, repoId, "a".repeat(64), stamp, opts.prNumber ?? PUB_PR, `https://github.com/customer-co/storefront-public/pull/${opts.prNumber ?? PUB_PR}`] : [w.accountId, w.workItemId, repoId, "a".repeat(64)],
    );
    // D#598 P1g-3a: a person's confirmed Replace, not yet used by an update.
    if (opts.authorized !== undefined) await h.admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [w.workItemId, opts.authorized]);
    const opened: string[] = [];
    const privLocal = opts.local === true ? fakeGitHubLocal(w.gh) : null;
    const privHttp = privLocal !== null ? privLocal.http : fakeGitHubRest(w.gh);
    // A runner_local pair: the code repository is read through its own fence, and its pull request is found by the branch our push record names.
    if (opts.local === true && withPr) pub.runBranch = String((await h.admin.query("SELECT branch FROM plane_pushes WHERE work_item_id = $1", [w.workItemId])).rows[0].branch);
    const pubLocal = opts.local === true ? fakeGitHubLocal(pub, { exclude: ["A10"], ...(opts.gate1World ? { gate1: opts.gate1World } : {}) }) : null;
    const pubHttp = pubLocal !== null ? pubLocal.http : fakeGitHubRest(pub, opts.gate1World ? { gate1: opts.gate1World } : {});
    const gate = createCiGate({
      pool: h.runWriterPool,
      ...(opts.gate1Repos !== undefined ? { gate1: { repos: parseGate1AttestRepos(opts.gate1Repos), ourLogin: async () => "fx-cloud-app[bot]" } } : {}),
      publicPullRequest: readPublicPullRequest(h.runWriterPool),
      openHttp: async (c) => {
        expect(`${c.owner}/${c.name}`).toBe("customer-co/storefront");
        opened.push("private");
        return privHttp;
      },
      openPublicHttp: async (c) => {
        expect(`${c.owner}/${c.name}`).toBe("customer-co/storefront-public");
        expect(c.repoId).toBe(repoId);
        opened.push("public");
        return pubHttp;
      },
    });
    return { w, pub, gate, opened, privLocal, pubLocal };
  }

  /** The code reviewer passed; the acceptance tester could not run a criterion's test where it ran. */
  async function recordUnverifiable(w: World, gate: CiGate, role: "code-reviewer" | "acceptance-tester" = "acceptance-tester") {
    const out: import("../../src/review/verdicts.js").GatheredVerdict[] = [];
    for (const r of REQUIRED) {
      const id = randomUUID();
      const envelope = r === role ? { verdict: "unverifiable", unverifiable: [{ criterion: "AC1: the footer shows the year", reason: "no browser here" }] } : { verdict: "pass" };
      await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, r, JSON.stringify(envelope), HEAD]);
      out.push({ role: r, verdict: r === role ? ("fail" as const) : ("pass" as const), runId: id, ...(r === role ? { unverifiable: true } : {}) });
    }
    const again = () => recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: REQUIRED, verdicts: out }, gate);
    return { out: await again(), again };
  }
  const stops = async (w: World) => (await withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId))).filter((e) => e.code === "reviewer_unverifiable");
  const holds = (w: World) => withTenant(h.runWriterPool, w.accountId, (c) => readReviewHold(c, w.workItemId));
  const skippedToo = [...green, { name: "tests", status: "completed", conclusion: "skipped" }];

  it("no public pull request: the private copy's green is no cover, the item waits for a person, and nothing is a pass or a complaint", async () => {
    const t = await pairedWorld({ priv: { [HEAD]: green }, prNumber: null });
    const { out } = await recordUnverifiable(t.w, t.gate);
    expect(out.decision).toBe("unverifiable");
    expect(t.opened).toEqual(["private"]);
    expect(await stageOf(t.w)).toBe("needs_human");
    expect(await transitions(t.w)).toEqual([]);
    expect((await verdictEvents(t.w)).flatMap((e) => e.reasons ?? []).sort()).toEqual(["acceptance_tester_unverifiable", "code_reviewer_pass"]);
    expect((await stops(t.w))[0]!.reasons).toEqual(["acceptance_tester", "ci_private_copy"]);
    expect(await holds(t.w)).toBe(true);
  });

  it("the way on: once the public pull request is open and green on a head built from the reviewed one, the same stored verdicts are read as passed", async () => {
    const t = await pairedWorld({ priv: { [HEAD]: green }, prNumber: null });
    const round = await recordUnverifiable(t.w, t.gate);
    expect(round.out.decision).toBe("unverifiable");
    await h.admin.query("UPDATE plane_pushes SET state = 'pr_opened', head_sha = $2, tip_sha = $2, source_head = $3, pr_number = $4, pr_url = $5 WHERE work_item_id = $1", [t.w.workItemId, PUB_HEAD, HEAD, PUB_PR, `https://github.com/customer-co/storefront-public/pull/${PUB_PR}`]);
    expect((await round.again()).decision).toBe("all_passed");
    expect(await stageOf(t.w)).toBe("review_passed");
  });

  it.each([
    ["built from the reviewed head, all green", HEAD, {}, "all_passed"],
    ["built from another head", "d".repeat(40), {}, "unverifiable"],
    ["with no recorded source head", null, {}, "unverifiable"],
    ["taken over by a person", HEAD, { managed: true }, "unverifiable"],
    ["with a skipped check", HEAD, { pub: { [PUB_HEAD]: skippedToo } }, "unverifiable"],
  ] as const)("a public pull request %s: %s", async (_name, source, opts, decision) => {
    const t = await pairedWorld({ ...opts });
    await h.admin.query("UPDATE plane_pushes SET source_head = $2 WHERE work_item_id = $1", [t.w.workItemId, source]);
    expect((await recordUnverifiable(t.w, t.gate)).out.decision).toBe(decision);
  });

  it.each([
    ["every check succeeded", green, [], "all_passed"],
    ["one check was skipped", skippedToo, [], "unverifiable"],
    ["one check was neutral", [...green, { name: "tests", status: "completed", conclusion: "neutral" }], [], "unverifiable"],
    ["every check was skipped", [skippedToo[1]!], [], "unverifiable"],
    ["a check was skipped and someone set an fx-gate1 success, which no App of ours can post here", skippedToo, [{ context: "fx-gate1", state: "success" }], "unverifiable"],
  ] as const)("a repository with one plane where %s: %s", async (_name, checks, statuses, decision) => {
    const w = await world({ repo: { checks: { [HEAD]: [...checks] }, statuses: { [HEAD]: Object.fromEntries(statuses.map((s) => [s.context, s.state])) } } });
    expect((await recordUnverifiable(w, gateOver(w))).out.decision).toBe(decision);
    expect((await stops(w)).flatMap((e) => e.reasons ?? [])).toEqual(decision === "unverifiable" ? ["acceptance_tester", "ci_no_cover"] : []);
  });

  it("a runner_local repository with one plane and green checks is covered as before", async () => {
    const w = await localWorld({ checks: { [HEAD]: green } });
    expect((await recordUnverifiable(w, localGate(w))).out.decision).toBe("all_passed");
  });

  it("a code reviewer that could not verify is never covered, so the stop says nothing about the checks", async () => {
    const w = await world({ repo: { checks: { [HEAD]: green } } });
    expect((await recordUnverifiable(w, gateOver(w), "code-reviewer")).out.decision).toBe("unverifiable");
    expect((await stops(w))[0]!.reasons).toEqual(["code_reviewer"]);
    expect(await holds(w)).toBe(false);
  });

  it("an acceptance tester whose two verdicts differ is never covered by a green run", async () => {
    const w = await world({ repo: { checks: { [HEAD]: green } } });
    const out: import("../../src/review/verdicts.js").GatheredVerdict[] = [];
    for (const r of REQUIRED) {
      const id = randomUUID();
      const envelope = r === "acceptance-tester" ? { verdict: "unverifiable", unverifiable: [{ criterion: "The review gave two different verdicts.", reason: "x" }], verdicts_differ: true } : { verdict: "pass" };
      await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, r, JSON.stringify(envelope), HEAD]);
      out.push({ role: r, verdict: r === "acceptance-tester" ? "fail" : "pass", runId: id, ...(r === "acceptance-tester" ? { unverifiable: true } : {}) });
    }
    const round = await recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: REQUIRED, verdicts: out }, gateOver(w));
    expect(round.decision).toBe("unverifiable");
  });

  it.each([
    ["a defect only in the block beside a structured [\"none\"]", { verdict: "unverifiable", findings: ["none"], unverifiable: [{ criterion: "AC1", reason: "no browser" }] }, { verdict: "unverifiable", findings: ["the total is wrong"], unverifiable: [{ criterion: "AC1", reason: "no browser" }] }, "fix"],
    ["two different verdicts, stored without a list", { verdict: "pass" }, { verdict: "unverifiable", unverifiable: [{ criterion: "AC1", reason: "no browser" }] }, "unverifiable"],
    ["a defect in a block with no verdict word beside a structured pass", { verdict: "pass" }, { findings: ["the total is wrong"] }, "fix"],
  ] as const)("an acceptance tester with %s, under a green run: %s", async (_name, structured, block, decision) => {
    const w = await world({ repo: { checks: { [HEAD]: green } } });
    const stored = combineReviewAnswer({ ...structured }, { ...block }).answer!;
    const out: import("../../src/review/verdicts.js").GatheredVerdict[] = [];
    for (const r of REQUIRED) {
      const id = randomUUID();
      const envelope = r === "acceptance-tester" ? stored : { verdict: "pass" };
      await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, r, JSON.stringify(envelope), HEAD]);
      out.push({ ...readVerdict("succeeded", envelope), role: r, runId: id });
    }
    const round = await recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: REQUIRED, verdicts: out }, gateOver(w));
    expect(round.decision).toBe(decision);
    if (decision === "unverifiable") expect((await stops(w))[0]!.reasons).toEqual(["acceptance_tester", "acceptance_tester_differs", "verdicts_differ"]);
  });

  it("one reviewer's verdicts differ and another has a list: the stop names the listed run first and says both", async () => {
    const w = await world({ repo: { checks: { [HEAD]: green } } });
    const listed = { verdict: "unverifiable", unverifiable: [{ criterion: "AC1", reason: "no browser" }] };
    const out: import("../../src/review/verdicts.js").GatheredVerdict[] = [];
    const ids: Record<string, string> = {};
    for (const r of REQUIRED) {
      const id = (ids[r] = randomUUID());
      const envelope = r === "code-reviewer" ? listed : combineReviewAnswer({ verdict: "pass" }, { verdict: "unverifiable" }).answer!;
      await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, r, JSON.stringify(envelope), HEAD]);
      out.push({ ...readVerdict("succeeded", envelope), role: r, runId: id });
    }
    const round = await recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: REQUIRED, verdicts: out }, gateOver(w));
    expect(round.decision).toBe("unverifiable");
    const [stop] = await stops(w);
    expect(stop).toMatchObject({ reasons: ["code_reviewer", "acceptance_tester", "acceptance_tester_differs", "verdicts_differ"] });
    // The card reads the list from the run this fact names.
    expect((await h.admin.query("SELECT run_id FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'reviewer_unverifiable'", [w.workItemId])).rows).toEqual([{ run_id: ids["code-reviewer"] }]);
  });

  const THREE = ["code-reviewer", "security-reviewer", "acceptance-tester"] as const;
  const ORDERS = [["list", "nolist", "differ"], ["list", "differ", "nolist"], ["nolist", "list", "differ"], ["nolist", "differ", "list"], ["differ", "list", "nolist"], ["differ", "nolist", "list"]] as const;
  it.each(ORDERS)("three reviewers that could not check (%s, %s, %s): the card shows the list and names the other two rightly", async (...kinds) => {
    const w = await world({ repo: { checks: { [HEAD]: skippedToo } } });
    const envelopes = {
      list: { verdict: "unverifiable", unverifiable: [{ number: 1, criterion: "AC1", reason: "no browser" }] },
      nolist: { verdict: "unverifiable" },
      differ: combineReviewAnswer({ verdict: "pass" }, { verdict: "unverifiable" }).answer!,
    };
    const out: import("../../src/review/verdicts.js").GatheredVerdict[] = [];
    for (const [i, r] of THREE.entries()) {
      const id = randomUUID();
      const envelope = envelopes[kinds[i]!];
      await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, r, JSON.stringify(envelope), HEAD]);
      out.push({ ...readVerdict("succeeded", envelope), role: r, runId: id });
    }
    await recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: HEAD, prNumber: PR, requiredRoles: THREE, verdicts: out }, gateOver(w));
    const card = reviewerUnverifiableSentence((await stops(w))[0]!.reasons!, envelopes.list.unverifiable)!;
    const name = (kind: string) => THREE[kinds.indexOf(kind as "list")]!.replace("-", " ");
    expect(card).toContain(`The ${name("list")} could not verify`);
    expect(card).toContain(`The ${name("nolist")} also could not check something`);
    expect(card).toContain(`The ${name("differ")} also gave two different verdicts`);
  });

  const OUR_APP = { __typename: "Bot", login: "fx-cloud-app[bot]" };
  const PUB_SLUG = "customer-co/storefront-public";
  it.each([
    ["our App", OUR_APP, PUB_SLUG, "all_passed"],
    ["a person", { __typename: "User", login: "autonomous-agent-7" }, PUB_SLUG, "unverifiable"],
    ["another app's bot", { __typename: "Bot", login: "other-app[bot]" }, PUB_SLUG, "unverifiable"],
    ["our App, on a repository that is not listed", OUR_APP, "someone/else", "unverifiable"],
  ] as const)("a skipped check and an fx-gate1 success posted by %s: %s", async (_who, creator, listed, decision) => {
    for (const local of [false, true]) {
      const t = await pairedWorld({ local, pub: { [PUB_HEAD]: skippedToo }, gate1World: gate1World({ creators: { [PUB_HEAD]: creator } }), gate1Repos: listed });
      await h.admin.query("UPDATE plane_pushes SET source_head = $2 WHERE work_item_id = $1", [t.w.workItemId, HEAD]);
      t.pub.statuses[PUB_HEAD] = { "fx-gate1": "success" };
      expect((await recordUnverifiable(t.w, t.gate)).out.decision, `runner_local ${local}`).toBe(decision);
      expect(t.pubLocal?.denied ?? []).toEqual([]);
    }
  });

  it("a runner_local pair where only a ruleset requires fx-gate1: the round reads it, asks for the full run, waits, and then passes", async () => {
    const g = gate1World({ now: "2026-11-07T10:00:00Z" });
    const full = (startedAt: string) => [
      ...GATE1_WORKFLOW_CONTEXTS.map((name) => ({ name, status: "completed", conclusion: "success", startedAt, app: { id: ACTIONS_APP_ID } })),
      { name: "rerun-ci-at-full-scope", status: "completed", conclusion: "skipped", startedAt, app: { id: ACTIONS_APP_ID } },
    ];
    const t = await pairedWorld({ local: true, pub: { [PUB_HEAD]: full("2026-11-07T09:00:00Z") }, gate1World: g, gate1Repos: PUB_SLUG });
    await h.admin.query("UPDATE plane_pushes SET source_head = $2 WHERE work_item_id = $1", [t.w.workItemId, HEAD]);
    const rule = { type: "required_status_checks", parameters: { required_status_checks: [{ context: "fx-gate1" }] } };
    t.pub.rulesetRules = [rule];
    const round = await recordUnverifiable(t.w, t.gate);
    expect(round.out).toMatchObject({ decision: "ci_pending", ciReasons: ["required_missing", "gate1_waiting"] });
    expect(g.labelAdds).toBe(1);
    await expectNothingRecorded(t.w);
    t.pub.checks[PUB_HEAD] = full("2026-11-07T10:05:00Z");
    expect((await round.again()).decision).toBe("all_passed");
    expect(await stageOf(t.w)).toBe("review_passed");
    expect(t.pub.posts.filter((p) => p.body.context === "fx-gate1")).toHaveLength(1);
    expect(t.pubLocal!.denied).toEqual([]);
    expect(t.pubLocal!.refused).toEqual([]);
  });

  // A cancelled run's summary job ends "failure" though no test did. The attester reads that as a red CI and would post `fx-gate1` = failure, which is final.
  it.each([
    ["cancelled", "failure", { status: "completed", conclusion: "cancelled" }],
    ["running again", "failure", { status: "in_progress", conclusion: null }],
  ] as const)("a full run that is %s: the wait does not ask the attester, so no fx-gate1 failure ends it", async (_name, conclusion, suite) => {
    for (const local of [false, true]) {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      g.labelEvents.push({ event: "labeled", label: "ci:full", createdAt: "2026-11-07T09:30:00Z" });
      const full = GATE1_WORKFLOW_CONTEXTS.map((name) => ({ name, status: "completed", conclusion, suite, startedAt: "2026-11-07T10:05:00Z", app: { id: ACTIONS_APP_ID } }));
      const t = await pairedWorld({ local, pub: { [PUB_HEAD]: full }, gate1World: g, gate1Repos: PUB_SLUG });
      await h.admin.query("UPDATE plane_pushes SET source_head = $2 WHERE work_item_id = $1", [t.w.workItemId, HEAD]);
      for (const read of [1, 2]) {
        expect(await record(t.w, PASS_BOTH, t.gate), `runner_local ${local}, read ${read}`).toMatchObject({ decision: "ci_pending", recorded: [], ciReasons: ["check_cancelled"] });
      }
      expect(t.pub.posts.filter((p) => p.body.context === "fx-gate1")).toEqual([]);
      expect(g.labelAdds).toBe(0);
      await expectNothingRecorded(t.w);
    }
  });

  it("the private copy's CI never finishes but the public one is green: the round proceeds and the pass is recorded", async () => {
    const t = await pairedWorld({});
    const out = await record(t.w, PASS_BOTH, t.gate);
    expect(out.decision).toBe("all_passed");
    expect(await stageOf(t.w)).toBe("review_passed");
    expect(t.opened).toEqual(["public"]);
    // Nothing was asked of the private repository's pull request or checks.
    expect(t.w.gh.requests).toEqual([]);
  });

  it("the public CI still running: ci_pending, nothing recorded, even though the private copy is green", async () => {
    const t = await pairedWorld({ priv: { [HEAD]: green }, pub: { [PUB_HEAD]: [{ name: "build", status: "in_progress", conclusion: null }] } });
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", recorded: [], ciReasons: ["check_running"] });
    await expectNothingRecorded(t.w);
    // It finishes: the same verdicts, asked again, are recorded.
    t.pub.checks[PUB_HEAD] = green;
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("all_passed");
  });

  it("a required guard missing on the public head keeps the wait", async () => {
    const t = await pairedWorld({});
    t.pub.requiredContexts = ["audit-log-guard"];
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["required_missing"] });
  });

  it("a public check that finished red is a fix round, as on a single plane: the public check's name comes back", async () => {
    const t = await pairedWorld({ pub: { [PUB_HEAD]: [{ name: "build", status: "completed", conclusion: "failure" }] } });
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "fix", ciFailed: ["build"] });
  });

  it("a public head that is not the one the platform pushed is a wait (wrong_head), unless a person took the branch over", async () => {
    const moved = "d".repeat(40);
    const t = await pairedWorld({ pubHead: moved, pub: { [moved]: green } });
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["wrong_head"] });
    await expectNothingRecorded(t.w);
    const mine = await pairedWorld({ pubHead: moved, pub: { [moved]: green }, managed: true });
    expect((await record(mine.w, PASS_BOTH, mine.gate)).decision).toBe("all_passed");
  });

  it("D#598 P1g-3a: after a confirmed Replace and before the update, the person's head on the public branch is a wait (wrong_head): nothing recorded, whatever its checks say", async () => {
    const theirs = "d".repeat(40);
    for (const checks of [green, [{ name: "build", status: "queued", conclusion: null }]]) {
      const t = await pairedWorld({ pubHead: theirs, pub: { [theirs]: checks }, authorized: theirs });
      expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", recorded: [] });
      await expectNothingRecorded(t.w);
    }
    const settled = await pairedWorld({ pubHead: theirs, pub: { [theirs]: green }, authorized: theirs });
    expect(await record(settled.w, PASS_BOTH, settled.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["wrong_head"] });
  });

  // The push state and the stamp are read from our own row. A pending answer reads the live head only: no checks and no status call (C22-6).
  const readsChecks = (reqs: { path: string }[]) => reqs.filter((r) => /check-runs|\/status|\/statuses/.test(r.path));

  it("C22-1, C22-6: a null stamp is a wait (wrong_head), nothing recorded, and no checks are read", async () => {
    const t = await pairedWorld({ stamp: null, state: "updated" });
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", recorded: [], ciReasons: ["wrong_head"] });
    await expectNothingRecorded(t.w);
    expect(readsChecks(t.pub.requests)).toEqual([]);
    expect(t.pub.requests.length).toBeGreaterThan(0);
  });

  it.each(["updating", "waiting_person_pushed"])("C22-2, C22-6: state %s with the stamp equal to the live head is a wait, nothing recorded, no checks read", async (state) => {
    const t = await pairedWorld({ state });
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", recorded: [], ciReasons: ["wrong_head"] });
    await expectNothingRecorded(t.w);
    expect(readsChecks(t.pub.requests)).toEqual([]);
  });

  it.each(["updated", "pr_opened"])("C22-3: state %s, stamp equal to the live head, green CI: the verdicts are recorded", async (state) => {
    const t = await pairedWorld({ state });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("all_passed");
  });

  it("C22-4: a person's takeover with a null stamp and state updating reads the live head's CI as before", async () => {
    const t = await pairedWorld({ stamp: null, state: "updating", managed: true });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("all_passed");
  });

  it("C22-5, C22-6: a paired runner_local item waits the same way on a null stamp and on an update in flight, without a checks read", async () => {
    for (const opts of [{ stamp: null, state: "updated" }, { state: "updating" }, { state: "waiting_person_pushed" }] as const) {
      const t = await pairedWorld({ local: true, ...opts });
      expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", recorded: [], ciReasons: ["wrong_head"] });
      await expectNothingRecorded(t.w);
      expect(t.pubLocal!.calls.map((c) => c.label)).not.toContain("A9 CommitChecks");
      expect(t.pubLocal!.denied).toEqual([]);
      expect(t.pubLocal!.refused).toEqual([]);
    }
    const ok = await pairedWorld({ local: true, state: "updated" });
    expect((await record(ok.w, PASS_BOTH, ok.gate)).decision).toBe("all_passed");
  });

  it("the public pull request is not open yet: the private copy is read, as before", async () => {
    const t = await pairedWorld({ prNumber: null });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
    expect(t.opened).toEqual(["private"]);
  });

  it("the public pull request is already merged: the private copy is read, as before", async () => {
    const t = await pairedWorld({ state: "pr_merged" });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
    expect(t.opened).toEqual(["private"]);
  });

  it("a pairing that was cleared returns the item to the single-repository read", async () => {
    const t = await pairedWorld({ pairing: false });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
    expect(t.opened).toEqual(["private"]);
  });

  it("a paired runner_local item: the wait reads the PUBLIC pull request through the code repository's fence, and the private copy is never asked", async () => {
    const t = await pairedWorld({ local: true });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("all_passed");
    expect(t.opened).toEqual(["public"]);
    expect(t.privLocal!.calls).toEqual([]);
    expect(t.pubLocal!.calls.map((c) => c.label)).toEqual(expect.arrayContaining(["A3", "A8", "A9 CommitChecks"]));
    expect(t.pubLocal!.denied).toEqual([]);
    expect(t.pubLocal!.refused).toEqual([]);
  });

  describe("D#6 CLOUD-POSTS-FX-GATE1: fx-gate1 the only missing context on the public head", () => {
    const REQUIRED = [...GATE1_WORKFLOW_CONTEXTS, "fx-gate1"];
    const runs = (startedAt: string) => GATE1_WORKFLOW_CONTEXTS.map((name) => ({ name, status: "completed", conclusion: "success", startedAt, app: { id: ACTIONS_APP_ID } }));
    const LISTED = "customer-co/storefront-public";

    it("calls the attester, which adds ci:full and waits; after a green full run it posts and the re-read reading is returned (recorded)", async () => {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      const t = await pairedWorld({ local: true, required: REQUIRED, pub: { [PUB_HEAD]: runs("2026-11-07T09:00:00Z") }, gate1World: g, gate1Repos: LISTED });
      expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["required_missing", "gate1_waiting"] });
      expect(g.labelAdds).toBe(1);
      await expectNothingRecorded(t.w);
      t.pub.checks[PUB_HEAD] = runs("2026-11-07T10:05:00Z");
      expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("all_passed");
      expect(t.pub.posts.filter((p) => p.body.context === "fx-gate1")).toEqual([{ sha: PUB_HEAD, body: { state: "success", context: "fx-gate1", description: "Gate 1: full public CI green (cloud)" } }]);
      expect(t.pubLocal!.denied).toEqual([]);
      expect(t.pubLocal!.refused).toEqual([]);
    });

    it("a hosted pair attests too, through the merge_gate client's REST reads: label, wait, then a green full run posts and the round records", async () => {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      const t = await pairedWorld({ required: REQUIRED, pub: { [PUB_HEAD]: runs("2026-11-07T09:00:00Z") }, gate1World: g, gate1Repos: LISTED });
      expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["required_missing", "gate1_waiting"] });
      expect(g.labelAdds).toBe(1);
      t.pub.checks[PUB_HEAD] = runs("2026-11-07T10:05:00Z");
      expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("all_passed");
      expect(t.pub.posts.filter((p) => p.body.context === "fx-gate1")).toEqual([{ sha: PUB_HEAD, body: { state: "success", context: "fx-gate1", description: "Gate 1: full public CI green (cloud)" } }]);
      expect(t.pub.requests.some((r) => r.method === "POST" && r.path === "/graphql")).toBe(false);
    });

    // The guard in front of the attester: only a head the platform pushed. Green full runs after the label are there, so a missing guard would post.
    it.each([
      ["the live head is not the platform's push stamp", { stamp: "e".repeat(40) }],
      ["the branch is managed by a person", { managed: true }],
    ])("%s: never calls it, nothing posted or labelled", async (_what, over) => {
      const g = gate1World({ labels: ["ci:full"], labelEvents: [{ event: "labeled", label: "ci:full", createdAt: "2026-11-07T10:00:00Z" }] });
      const t = await pairedWorld({ local: true, required: REQUIRED, pub: { [PUB_HEAD]: runs("2026-11-07T10:05:00Z") }, gate1World: g, gate1Repos: LISTED, ...over });
      expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["required_missing"] });
      expect(t.pubLocal!.calls.map((c) => c.label).filter((l) => ["A14", "A15", "A16", "A17", "A7"].includes(l))).toEqual([]);
      expect(t.pub.posts).toEqual([]);
      expect(g.labelAdds).toBe(0);
      await expectNothingRecorded(t.w);
    });

    it("a snapshot also missing another guard still calls it (it only labels or waits); the reading keeps its reasons plus gate1_waiting and nothing is posted", async () => {
      const g = gate1World();
      const t = await pairedWorld({ local: true, required: [...REQUIRED, "other-guard"], pub: { [PUB_HEAD]: runs("2026-11-07T10:05:00Z") }, gate1World: g, gate1Repos: LISTED });
      expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["required_missing", "gate1_waiting"] });
      expect(g.labelAdds).toBe(1);
      expect(t.pub.posts).toEqual([]);
      await expectNothingRecorded(t.w);
    });

    it("the first CI still running and no ci:full label: the label is added during the wait, the round stays pending", async () => {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      const running = [...runs("2026-11-07T09:00:00Z").slice(1), { name: GATE1_WORKFLOW_CONTEXTS[0]!, status: "in_progress", conclusion: null, app: { id: ACTIONS_APP_ID } }];
      const t = await pairedWorld({ required: REQUIRED, pub: { [PUB_HEAD]: running }, gate1World: g, gate1Repos: LISTED });
      const out = await record(t.w, PASS_BOTH, t.gate);
      expect(out.decision).toBe("ci_pending");
      expect(out.ciReasons).toContain("check_running");
      expect(g.labelAdds).toBe(1);
      expect(t.pub.posts).toEqual([]);
      await expectNothingRecorded(t.w);
    });

    // In the real setup fx-gate1 is required, so a finished red first run is still pending on required_missing: it goes through onlyGate1Missing as before this change
    // (label, full run, ci_red, fix round). Only a setup whose required list has no fx-gate1 settles red straight away, and then the attester is never reached.
    it("the first CI red with fx-gate1 not required: settles red, no label, no post", async () => {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      const red = [{ name: GATE1_WORKFLOW_CONTEXTS[0]!, status: "completed", conclusion: "failure", startedAt: "2026-11-07T09:00:00Z", app: { id: ACTIONS_APP_ID } }];
      const t = await pairedWorld({ required: [...GATE1_WORKFLOW_CONTEXTS], pub: { [PUB_HEAD]: [...runs("2026-11-07T09:00:00Z").slice(1), ...red] }, gate1World: g, gate1Repos: LISTED });
      expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "fix", ciFailed: [GATE1_WORKFLOW_CONTEXTS[0]] });
      expect(g.labelAdds).toBe(0);
      expect(t.pub.posts).toEqual([]);
    });

    // Production shape: the wait's port reads no rulesets, so fx-gate1 is NOT in the required list; "still missing" must come from the head's statuses.
    it("fx-gate1 not in the required list (rules unread), first CI running, no fx-gate1 status: the label is added during the wait", async () => {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      const running = [...runs("2026-11-07T09:00:00Z").slice(1), { name: GATE1_WORKFLOW_CONTEXTS[0]!, status: "in_progress", conclusion: null, app: { id: ACTIONS_APP_ID } }];
      const t = await pairedWorld({ required: [...GATE1_WORKFLOW_CONTEXTS], pub: { [PUB_HEAD]: running }, gate1World: g, gate1Repos: LISTED });
      const out = await record(t.w, PASS_BOTH, t.gate);
      expect(out.decision).toBe("ci_pending");
      expect(out.ciReasons).toContain("check_running");
      expect(g.labelAdds).toBe(1);
      await expectNothingRecorded(t.w);
    });

    it("fx-gate1 not in the required list, another poster's fx-gate1 status on the head, first CI running: the attester is not called", async () => {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      const running = [...runs("2026-11-07T09:00:00Z").slice(1), { name: GATE1_WORKFLOW_CONTEXTS[0]!, status: "in_progress", conclusion: null, app: { id: ACTIONS_APP_ID } }];
      const t = await pairedWorld({ required: [...GATE1_WORKFLOW_CONTEXTS], pub: { [PUB_HEAD]: running }, gate1World: g, gate1Repos: LISTED });
      t.pub.statuses[PUB_HEAD] = { "fx-gate1": "pending" };
      const out = await record(t.w, PASS_BOTH, t.gate);
      expect(out.decision).toBe("ci_pending");
      expect(g.labelAdds).toBe(0);
      expect(t.pub.posts).toEqual([]);
    });

    const g1Posts = (t: { pub: { posts: Array<{ body: { context?: string; state?: string; description?: string } }> } }) => t.pub.posts.filter((p) => p.body.context === "fx-gate1");
    const AFTER_LABEL = "2026-11-07T10:05:00Z";
    const labelled = () => gate1World({ now: "2026-11-07T10:10:00Z", labels: ["ci:full"], labelEvents: [{ event: "labeled", label: "ci:full", createdAt: "2026-11-07T10:00:00Z" }] });
    const stillRunning = (name: string) => ({ name, status: "in_progress", conclusion: null, startedAt: AFTER_LABEL, app: { id: ACTIONS_APP_ID } });

    it("the label on, one context red after it and another still running, polled twice: the failure is posted once, not on every poll", async () => {
      const g = labelled();
      const [first, second, ...rest] = runs(AFTER_LABEL);
      const checks = [{ ...first!, conclusion: "failure" }, stillRunning(second!.name), ...rest];
      const t = await pairedWorld({ required: REQUIRED, pub: { [PUB_HEAD]: checks }, gate1World: g, gate1Repos: LISTED });
      for (let i = 0; i < 2; i++) expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
      expect(g1Posts(t)).toHaveLength(1);
      expect(g1Posts(t)[0]!.body.state).toBe("failure");
    });

    it("a change touching .github/, polled twice while the first CI runs: exactly one ci_paths failure post", async () => {
      const g = gate1World({ now: "2026-11-07T10:00:00Z" });
      const first = runs("2026-11-07T09:00:00Z");
      const checks = [stillRunning(first[0]!.name), ...first.slice(1)];
      const t = await pairedWorld({ required: REQUIRED, pub: { [PUB_HEAD]: checks }, gate1World: g, gate1Repos: LISTED });
      t.pub.files = [{ filename: ".github/workflows/ci.yml" }];
      for (let i = 0; i < 2; i++) expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
      expect(g1Posts(t)).toHaveLength(1);
      expect(g1Posts(t)[0]!.body.state).toBe("failure");
      expect(g.labelAdds).toBe(0);
    });

    it("a failure fx-gate1 from another poster, all five full runs green, the wait pending on a required context that never reported: nothing is posted over it", async () => {
      const g = labelled();
      g.creators[PUB_HEAD] = { __typename: "User", login: "someone" };
      const checks = [...runs(AFTER_LABEL)];
      const t = await pairedWorld({ local: true, required: [...REQUIRED, "other-check"], pub: { [PUB_HEAD]: checks }, gate1World: g, gate1Repos: LISTED });
      t.pub.statuses[PUB_HEAD] = { "fx-gate1": "failure" };
      for (let i = 0; i < 2; i++) expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
      expect(g1Posts(t)).toEqual([]);
      expect(g.labelAdds).toBe(0);
    });

    it("the label is on and the full run still running: it waits, nothing is posted or labelled again", async () => {
      const g = gate1World({ now: "2026-11-07T10:10:00Z", labels: ["ci:full"], labelEvents: [{ event: "labeled", label: "ci:full", createdAt: "2026-11-07T10:00:00Z" }] });
      const running = [...runs("2026-11-07T10:05:00Z").slice(1), { name: GATE1_WORKFLOW_CONTEXTS[0]!, status: "in_progress", conclusion: null, startedAt: "2026-11-07T10:05:00Z", app: { id: ACTIONS_APP_ID } }];
      const t = await pairedWorld({ required: REQUIRED, pub: { [PUB_HEAD]: running }, gate1World: g, gate1Repos: LISTED });
      const out = await record(t.w, PASS_BOTH, t.gate);
      expect(out.decision).toBe("ci_pending");
      expect(out.ciReasons).toContain("gate1_waiting");
      expect(g.labelAdds).toBe(0);
      expect(t.pub.posts).toEqual([]);
      await expectNothingRecorded(t.w);
    });

    it("with FX_GATE1_ATTEST_REPOS unset it never calls it (gate1_attest_off); with the repository unlisted it never calls it either", async () => {
      for (const repos of [undefined, "", "acme/other"]) {
        const g = gate1World();
        const t = await pairedWorld({ local: true, required: REQUIRED, pub: { [PUB_HEAD]: runs("2026-11-07T10:05:00Z") }, gate1World: g, ...(repos !== undefined ? { gate1Repos: repos } : {}) });
        expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: repos === "acme/other" ? ["required_missing"] : ["required_missing", "gate1_attest_off"] });
        expect(t.pubLocal!.calls.map((c) => c.label).filter((l) => ["A14", "A15", "A16", "A17", "A7"].includes(l)), String(repos)).toEqual([]);
        expect(t.pub.posts).toEqual([]);
      }
    });
  });

  it("a paired runner_local item: the public CI still running holds the round although the private copy is green; a green one releases it", async () => {
    const t = await pairedWorld({ local: true, priv: { [HEAD]: green }, pub: { [PUB_HEAD]: [{ name: "build", status: "in_progress", conclusion: null }] } });
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["check_running"] });
    await expectNothingRecorded(t.w);
    t.pub.checks[PUB_HEAD] = green;
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("all_passed");
  });

  it("a paired runner_local item: a public head the platform did not push is a wait (wrong_head); a failed public read throws and records nothing", async () => {
    const moved = "d".repeat(40);
    const t = await pairedWorld({ local: true, pubHead: moved, pub: { [moved]: green } });
    expect(await record(t.w, PASS_BOTH, t.gate)).toMatchObject({ decision: "ci_pending", ciReasons: ["wrong_head"] });
    const ok = await pairedWorld({ local: true });
    ok.pub.runBranch = "fx/p-not-ours";
    const gate = createCiGate({ pool: h.runWriterPool, publicPullRequest: readPublicPullRequest(h.runWriterPool), openHttp: async () => ok.privLocal!.http, openPublicHttp: async () => fakeGitHubLocal(ok.pub, { exclude: ["A10"] }).http });
    await expect(record(ok.w, PASS_BOTH, gate)).rejects.toThrow(/not listed/);
    await expectNothingRecorded(ok.w);
  });

  it("a paired runner_local item whose public pull request is not open yet: the private copy is read through its own fence, as before", async () => {
    const t = await pairedWorld({ local: true, prNumber: null });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
    expect(t.opened).toEqual(["private"]);
  });

  it("a stale pairing that names another code repository does not match the push record: the private copy is read", async () => {
    const t = await pairedWorld({ pairedWith: "other-co/elsewhere" });
    expect((await record(t.w, PASS_BOTH, t.gate)).decision).toBe("ci_pending");
    expect(t.opened).toEqual(["private"]);
  });

  it("a single-plane item is unchanged, with a public opener wired", async () => {
    const w = await world({ repo: { checks: { [HEAD]: [{ name: "build", status: "queued", conclusion: null }] } } });
    const calls: string[] = [];
    const gate = createCiGate({
      pool: h.runWriterPool,
      publicPullRequest: readPublicPullRequest(h.runWriterPool),
      openHttp: async () => fakeGitHubRest(w.gh),
      openPublicHttp: async () => {
        calls.push("public");
        throw new Error("must not open");
      },
    });
    expect((await record(w, PASS_BOTH, gate)).decision).toBe("ci_pending");
    w.gh.checks[HEAD] = green;
    expect((await record(w, PASS_BOTH, gate)).decision).toBe("all_passed");
    expect(calls).toEqual([]);
  });

  it("a failed public read throws and records nothing (the step retries), never falling back to the private copy", async () => {
    const t = await pairedWorld({ priv: { [HEAD]: green } });
    const gate = createCiGate({ pool: h.runWriterPool, publicPullRequest: readPublicPullRequest(h.runWriterPool), openHttp: async () => fakeGitHubRest(t.w.gh), openPublicHttp: async () => ({ request: async () => ({ status: 500, body: { message: "Server Error" } }) }) });
    await expect(record(t.w, PASS_BOTH, gate)).rejects.toThrow();
    await expectNothingRecorded(t.w);
  });
});

describe("the merge gate's SQL reads an `unverifiable` list as the reader does", () => {
  const read = async (envelope: unknown) =>
    (await h.admin.query<{ unread: boolean; word: string }>(`SELECT ${unreadUnverifiableSql("r")} AS unread, ${rejectionWordSql("r")} AS word FROM (SELECT 'code-reviewer' AS role, 'succeeded' AS status, $1::jsonb AS envelope) r`, [JSON.stringify(envelope)])).rows[0]!;

  it("a criterion of white space only is unreadable in both, for every character `trim` takes off", async () => {
    const spaces = Array.from({ length: 0x10000 }, (_, i) => String.fromCharCode(i)).filter((c) => c.trim() === "");
    for (const space of spaces) {
      const list = [{ criterion: space, reason: "x" }];
      expect(readUnverifiable(list), `U+${space.charCodeAt(0).toString(16)}`).toEqual([]);
      expect((await read({ verdict: "unverifiable", unverifiable: list })).unread, `U+${space.charCodeAt(0).toString(16)}`).toBe(true);
    }
    expect((await read({ verdict: "unverifiable", unverifiable: [{ criterion: "\u00a0AC1\u3000" }] })).unread).toBe(false);
  });

  // The word an earlier run on a line of runs stands for, when a later one on it says pass.
  it("a rejecting `unverifiable` with no readable list stands for `fail`; with one it stays; with a defect it is `needs-fix`", async () => {
    expect((await read({ verdict: "unverifiable" })).word).toBe("fail");
    expect((await read({ verdict: "unverifiable", unverifiable: [{ criterion: "AC1" }] })).word).toBe("unverifiable");
    expect((await read({ verdict: "unverifiable", findings: ["the footer is gone"] })).word).toBe("needs-fix");
    expect((await read({ verdict: "unverifiable", unverifiable: [{ criterion: "AC1" }], verdicts_differ: true })).word).toBe("fail");
  });
});

describe("the runner's list of entries that say nothing is the cloud's", () => {
  it.each(["", " none ", "None.", "N/A", "-", "no findings", "No defects found.", "nothing wrong", "none of the tests run", "no"])("%j", (entry) => {
    const kept = combineReviewAnswer({ verdict: "fail", findings: [entry] }, { verdict: "fail" }).answer!.findings as unknown[];
    expect(kept.length === 1).toBe(namesDefect([entry]));
  });
});

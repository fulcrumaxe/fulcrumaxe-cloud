import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Records what the security trigger is asked, so a test can see WHICH paths reached it (the gate itself only answers with reasons).
const triggerCalls = vi.hoisted(() => [] as Array<{ files: Array<{ path: string }>; truncated?: boolean }>);
vi.mock("../../src/review/securityTrigger.js", async (original) => {
  const real = await original<typeof import("../../src/review/securityTrigger.js")>();
  return { ...real, securityTriggers: (input: Parameters<typeof real.securityTriggers>[0]) => (triggerCalls.push({ files: input.files.map((f) => ({ path: f.path })), truncated: input.truncated }), real.securityTriggers(input)) };
});
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { listDriverEvents, readGateBlockReasonsSince } from "@fx/core/src/work-items/driverEvents.js";
import { LocalOnlyGithubError } from "@fx/runner-cloud";
import { clearMergeQueueModeCache, type GitHubHttp, type LocalGitHubHttp } from "../../src/build/githubMergePort.js";
import { LOCAL_REVIEW_DESCRIPTION, REVIEW_STATUS_CONTEXT } from "../../src/review/githubReads.js";
import type { PoolClient } from "pg";
import { completeEntrylessRound, createRoundGitHub, listConflictRounds, startEntrylessFromRunnerFacts, type ConflictCompletionPorts, type ConflictSubject, type RoundFence } from "../../src/mergeQueue/index.js";
import { expectedSignalNames } from "../../src/build/mergeGate.js";
import { loadReviewContext } from "../../src/review/context.js";
import { createReviewGitHubPort, runMergeGateForItem, type Gate1StatusCheck, type GoAttestation, type LocalReviewOptInPort, type MergeDelegate } from "../../src/review/mergeGateRun.js";
import { ACTIONS_APP_ID, GATE1_DESCRIPTIONS, GATE1_WORKFLOW_CONTEXTS } from "../../src/review/gate1Attest.js";
import { securityTriggers } from "../../src/review/securityTrigger.js";
import { readPublicPullRequest } from "../../src/review/publicPullRequest.js";
import { discussingItem } from "../plan/helpers/panelFixtures.js";
import { seedAccount, seedRepo } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";
import { withScopeRefusedSchema } from "@fx/db/test/helpers/scopeRefusedSchema.js";
import { QUEUE_DOCS, fakeGitHubLocal, gate1World, type QueueState } from "./helpers/fakeGitHubLocal.js";
import { fakeGitHubRest, freshRepo, type FakeRepoState } from "./helpers/fakeGitHubRest.js";

/** D#598 P1d-1: the platform's own App bot opened the public pull request (the normal case), so the author rule trusts it without a permission read. */
const BOT_LOGIN = "fulcrumaxe-app[bot]";
const BOT_TRUST = { botLogins: async () => [BOT_LOGIN], allowlist: () => null };

/**
 * Two planes, `runner_local` [pg]: the merge gate of a paired item whose repository runs on the customer's machine judges the PUBLIC pull request (its
 * draft state, CI, protection, stamps, locks), never the private draft copy, and the cloud never merges it.
 *
 * Both repositories are the strict local-only fake (helpers/fakeGitHubLocal.ts) behind the real `localOnlyGithub` fence, over real Postgres (work item,
 * runner reviews, pairing, the platform's push record). The code repository's fence is built the way production builds it, without A10. Every "no merge"
 * is read from the fakes' merge logs and from the calls that reached them, not from the gate's own answer.
 *
 * Not faked faithfully (said in the PR): that GitHub's schema accepts the CommitChecks document, rate limits, whether the App's installation covers the
 * code repository, and the content check of the public head (the cloud cannot make it behind the fence; the runner will, in a later change).
 */
const h = pgHarness();
/** What a runner's install records on its review runs; a review without it holds the automatic merge. */
const markInstalled = (workItemId: string) =>
  h.admin.query(
    `INSERT INTO run_events (account_id, run_id, seq, kind, payload) SELECT a.account_id, a.id, 1, 'run.stage', '{"stage":"deps_installed"}'::jsonb FROM agent_runs a
      WHERE a.work_item_id = $1 AND a.runtime = 'runner' AND a.role <> 'executor' AND NOT EXISTS (SELECT 1 FROM run_events e WHERE e.run_id = a.id AND e.seq = 1)`,
    [workItemId],
  );
const HEAD = "a".repeat(40);
const PUB_HEAD = "c".repeat(40);
const OTHER = "d".repeat(40);
const PUB_PR = 12;
const BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
const green = { name: "build", status: "completed", conclusion: "success" };
const file = (filename: string) => ({ filename, status: "modified", sha: "f".repeat(40), changes: 1 });
/** A sandbox repo's file list carries patches (the security trigger can read them); a runner_local one never does. */
const patched = (filename: string) => ({ ...file(filename), patch: "@@ -1 +1 @@\n+x" });
const ENV = "FX_HUMAN_MERGE_ONLY_REPO_IDS";
const saved = process.env[ENV];
afterEach(() => {
  clearMergeQueueModeCache();
  if (saved === undefined) delete process.env[ENV];
  else process.env[ENV] = saved;
});

interface Opts {
  autoMerge?: boolean;
  stamp?: string | null;
  source?: string | null;
  managed?: boolean;
  /** The push record's state; "pr_merged" / "pr_closed" mean the public pull request is no longer open. */
  state?: string;
  /** No pull request number recorded at all (nothing opened yet). */
  noPr?: boolean;
  pairing?: boolean;
  executionMode?: string;
  pub?: Partial<FakeRepoState>;
  priv?: Partial<FakeRepoState>;
  /** D#694 B7-1: how the code repository merges, as the queue reads see it. */
  queue?: QueueState;
}

async function world(o: Opts = {}) {
  const accountId = randomUUID();
  const repoId = randomUUID();
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  const local = (o.executionMode ?? "runner_local") === "runner_local";
  await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = $2, settings = $3::jsonb WHERE id = $1", [repoId, o.executionMode ?? "runner_local", JSON.stringify({ autoMerge: o.autoMerge ?? true })]);
  const ghRepoId = Number((await h.admin.query("SELECT gh_repo_id FROM repos WHERE id = $1", [repoId])).rows[0].gh_repo_id);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'pr_opened', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
  const body = "1. The footer shows the year.";
  await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', '{\"acceptance_files\":[\"*\",\"src/**\",\"docs/**\",\"sql/**\",\"app/**\",\"apps/**\",\"lib/**\",\"packages/**\",\"test/**\",\"tests/**\",\"config/**\",\"scripts/**\",\"db/**\"]}')", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex")]);
  const admin = randomUUID();
  await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [admin, `${admin}@fixture.test`]);
  await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')", [accountId, admin]);
  const runnerId = randomUUID();
  const k = randomUUID().replace(/-/g, "").padEnd(43, "k");
  await h.admin.query("INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, $4::jsonb, $5, 'subscription')", [runnerId, accountId, admin, JSON.stringify({ kty: "OKP", crv: "Ed25519", x: k }), k]);
  const priv = freshRepo({ ghId: ghRepoId, headSha: HEAD, draft: true, checks: { [HEAD]: [green] }, requiredContexts: [green.name], runBranch: BRANCH, files: [(local ? file : patched)("src/ui/button.tsx")], ...o.priv });
  if (local) {
    // What the runner's `done` recorded: the private pull request and the run branch it came from.
    const executor = randomUUID();
    await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, runner_id) VALUES ($1, $2, $3, 'executor', 'runner', 'succeeded', 'runner_local', $4)", [executor, accountId, workItemId, runnerId]);
    await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)", [accountId, executor, JSON.stringify({ from: "running", to: "succeeded", viaRunnerDone: true, prNumber: priv.prNumber, branch: BRANCH })]);
    for (const role of ["code-reviewer", "acceptance-tester", "security-reviewer"]) {
      await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha, execution_mode, runner_id) VALUES ($1, $2, $3, 'runner', 'succeeded', '{\"verdict\":\"pass\"}'::jsonb, $4, 'runner_local', $5)", [accountId, workItemId, role, HEAD, runnerId]);
    }
    await markInstalled(workItemId);
  } else {
    for (const role of ["code-reviewer", "acceptance-tester"]) {
      await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha, execution_mode) VALUES ($1, $2, $3, 'production', 'succeeded', '{\"verdict\":\"pass\"}'::jsonb, $4, 'sandbox')", [accountId, workItemId, role, HEAD]);
    }
  }
  if (o.pairing !== false) {
    await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['.autonomous-team/**'])", [repoId, accountId]);
    const stamp = o.stamp === undefined ? PUB_HEAD : o.stamp;
    if (o.noPr) {
      await h.admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state) VALUES ($1, $2, $3, 'acme/widgets-public', $4, 'building')", [accountId, workItemId, repoId, "a".repeat(64)]);
    } else {
      await h.admin.query(
        `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head${o.managed ? ", managed_by_person_at" : ""})
         VALUES ($1, $2, $3, 'acme/widgets-public', $4, $5, $6, $6, $7, 'https://github.com/acme/widgets-public/pull/12', $8${o.managed ? ", now()" : ""})`,
        [accountId, workItemId, repoId, "a".repeat(64), o.state ?? (stamp === null ? "updating" : "pr_opened"), stamp, PUB_PR, o.source === undefined ? HEAD : o.source],
      );
    }
  }
  const pubBranch = o.pairing === false ? "fx/none" : String((await h.admin.query("SELECT branch FROM plane_pushes WHERE work_item_id = $1", [workItemId])).rows[0].branch);
  const pubHead = o.pub?.headSha ?? PUB_HEAD;
  const pub = freshRepo({ owner: "acme", name: "widgets-public", prNumber: PUB_PR, isPublic: true, authorLogin: BOT_LOGIN, headSha: pubHead, checks: { [pubHead]: [green] }, requiredContexts: [o.pub?.checks?.[pubHead]?.[0]?.name ?? green.name], runBranch: pubBranch, files: [(local ? file : patched)("src/ui/button.tsx")], ghId: 8123456, ...o.pub });
  return { accountId, workItemId, repoId, ghRepoId, priv, pub, pubBranch, local, privLocal: fakeGitHubLocal(priv), pubLocal: fakeGitHubLocal(pub, { exclude: ["A10"], ...(o.queue ? { queue: o.queue } : {}) }) };
}
type World = Awaited<ReturnType<typeof world>>;

const on: LocalReviewOptInPort = { enabled: async () => true };
const off: LocalReviewOptInPort = { enabled: async () => false };
const gate = (w: World, o: { optIn?: LocalReviewOptInPort; pubHttp?: GitHubHttp; privHttp?: GitHubHttp; seen?: { opened: Array<{ owner: string; name: string; executionMode: string }> } } = {}) =>
  runMergeGateForItem(
    {
      pool: h.runWriterPool,
      repoVisibility: async () => "private" as const,
      authorTrust: BOT_TRUST,
      queueDocuments: QUEUE_DOCUMENTS,
      http: o.privHttp ?? (w.local ? w.privLocal.http : fakeGitHubRest(w.priv)),
      localReviewOptIn: o.optIn ?? on,
      publicPlane: {
        open: async (c) => {
          expect(`${c.owner}/${c.name}`).toBe("acme/widgets-public");
          expect(c.repoId).toBe(w.repoId);
          o.seen?.opened.push({ owner: c.owner, name: c.name, executionMode: c.executionMode });
          return o.pubHttp ?? (w.local ? w.pubLocal.http : fakeGitHubRest(w.pub));
        },
        read: readPublicPullRequest(h.runWriterPool),
      },
    },
    { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber },
  );
const reasons = (out: Awaited<ReturnType<typeof gate>>) => (out.outcome === "ready_human_merges" ? out.reasons : []);
const events = (w: World) => withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId));
/** Nothing in either repository was merged, and no call to a merge endpoint reached either fake. */
function expectNoMergeAnywhere(w: World) {
  expect(w.pub.merges).toEqual([]);
  expect(w.priv.merges).toEqual([]);
  expect([...w.pubLocal.calls, ...w.privLocal.calls].filter((c) => c.label === "A10")).toEqual([]);
}

describe("a paired runner_local item: the gate judges the public pull request", () => {
  it("every condition met on the public pull request: a human merge for the one reason the cloud does not merge, and the private draft copy is not read for its draft state", async () => {
    const w = await world();
    expect(w.priv.draft).toBe(true);
    const seen = { opened: [] as Array<{ owner: string; name: string; executionMode: string }> };
    const out = await gate(w, { seen });
    expect(out).toMatchObject({ outcome: "ready_human_merges", headSha: PUB_HEAD, reasons: ["runner_merge_unavailable"], status: "posted" });
    expect(reasons(out)).not.toContain("pr_draft");
    expectNoMergeAnywhere(w);
    // The local-only status goes on the PUBLIC head with the local-review wording; the private copy gets nothing.
    expect(w.pub.posts).toHaveLength(1);
    expect(w.pub.posts[0]).toMatchObject({ sha: PUB_HEAD, body: { state: "success", context: REVIEW_STATUS_CONTEXT, description: LOCAL_REVIEW_DESCRIPTION } });
    expect(w.priv.posts).toEqual([]);
    expect(seen.opened).toEqual([{ owner: "acme", name: "widgets-public", executionMode: "runner_local" }]);
    // Every call that reached either repository is on the allowlist, and the public pull request was found by the branch our own push record names.
    expect(w.pubLocal.denied).toEqual([]);
    expect(w.pubLocal.refused).toEqual([]);
    expect(w.pubLocal.calls.map((c) => c.label).sort()).toEqual(expect.arrayContaining(["A2", "A3", "A7", "A8", "A9 CommitChecks"]));
    expect(w.pubLocal.calls.some((c) => c.path.endsWith(`/pulls`) && c.label === "A3")).toBe(true);
    // The gate's driver event speaks of the reviewed head and the item's own pull request, as for a sandbox pair.
    const ev = (await events(w)).find((e) => e.kind === "merge_gate");
    expect(ev).toMatchObject({ code: "ready_human_merges", head_sha: HEAD, pr_number: w.priv.prNumber, reasons: ["runner_merge_unavailable"] });
  });

  it("a draft PUBLIC pull request is pr_draft, and the card says so rather than the merge reason", async () => {
    const w = await world({ pub: { draft: true } });
    const out = await gate(w);
    expect(reasons(out)).toEqual(["pr_draft"]);
    expectNoMergeAnywhere(w);
  });

  it("a ready private copy does not stand in for a draft public one (and the reverse is the default above)", async () => {
    const w = await world({ priv: { draft: false }, pub: { draft: true } });
    expect(reasons(await gate(w))).toContain("pr_draft");
    expectNoMergeAnywhere(w);
  });

  it("the public CI red or still running: ci_not_green, even though the private copy is green", async () => {
    const red = await world({ pub: { checks: { [PUB_HEAD]: [{ name: "build", status: "completed", conclusion: "failure" }] } } });
    expect(reasons(await gate(red))).toContain("ci_not_green");
    const running = await world({ pub: { checks: { [PUB_HEAD]: [{ name: "build", status: "in_progress", conclusion: null }] } } });
    expect(reasons(await gate(running))).toContain("ci_not_green");
    expectNoMergeAnywhere(red);
    expectNoMergeAnywhere(running);
  });

  it("the public repository has no CI of its own, or no protection on its default branch: the stops the opt-in requires", async () => {
    const noCi = await world({ pub: { checks: { [PUB_HEAD]: [] } } });
    expect(reasons(await gate(noCi))).toContain("repo_ci_missing");
    const open = await world({ pub: { requiredContexts: [] } });
    expect(reasons(await gate(open)).sort()).toEqual(["no_branch_protection", "no_required_checks"]);
    // A private copy that has all of it does not change that.
    expect(open.priv.requiredContexts).toEqual(["build"]);
    expectNoMergeAnywhere(noCi);
    expectNoMergeAnywhere(open);
  });

  it("CI that is still running is ci_not_green ALONE, so the checks finishing re-asks the gate; no CI at all, only skipped checks, or a failed one, still carry repo_ci_missing", async () => {
    for (const checks of [[{ name: "build", status: "in_progress", conclusion: null }], [{ name: "build", status: "queued", conclusion: null }]]) {
      const w = await world({ pub: { checks: { [PUB_HEAD]: checks } } });
      expect(reasons(await gate(w)), JSON.stringify(checks)).toEqual(["ci_not_green"]);
    }
    for (const checks of [[], [{ name: "build", status: "completed", conclusion: "skipped" }], [{ name: "build", status: "completed", conclusion: "failure" }]]) {
      const w = await world({ pub: { checks: { [PUB_HEAD]: checks } } });
      expect(reasons(await gate(w)), JSON.stringify(checks)).toContain("repo_ci_missing");
    }
  });

  describe("a code repository guarded by a ruleset (and a merge queue) instead of a classic protection rule", () => {
    const requiresBuild = { type: "required_status_checks", enforcement: "active", parameters: { required_status_checks: [{ context: "build" }] } };
    const ruleset = { pub: { requiredContexts: [], rulesetRules: [{ type: "pull_request", enforcement: "active" }, requiresBuild] } };

    it("is protected: the stop is the cloud's own merge reason, never no_branch_protection, and the ruleset was read through A11", async () => {
      const w = await world({ ...ruleset, queue: { graphql: true, rules: true } });
      expect(reasons(await gate(w))).toEqual(["runner_merge_unavailable"]);
      expect(w.pubLocal.calls.map((c) => c.label)).toContain("A11");
      expect(w.pubLocal.denied).toEqual([]);
      expectNoMergeAnywhere(w);
    });

    it("and with the order phase wired, a green public pull request is handed to the runner with no person step (the head to merge is the public one)", async () => {
      const w = await world({ ...ruleset, queue: { graphql: true, rules: true } });
      const { run, calls, contexts } = delegating(w, { queueDocuments: true });
      expect(await run()).toMatchObject({ outcome: "merge_delegated", headSha: PUB_HEAD, reasons: [] });
      expect(calls).toEqual([{ accountId: w.accountId, workItemId: w.workItemId, sha: PUB_HEAD, reviewedHead: HEAD }]);
      expect(contexts).toEqual([{ mergeMode: "queue" }]);
      expectNoMergeAnywhere(w);
    });

    it("a ruleset that is not active, or that only forbids deletion, is not protection", async () => {
      for (const rules of [[{ type: "pull_request", enforcement: "evaluate" }], [{ type: "deletion", enforcement: "active" }], []]) {
        const w = await world({ pub: { requiredContexts: [], rulesetRules: rules } });
        expect(reasons(await gate(w)).sort(), JSON.stringify(rules)).toEqual(["no_branch_protection", "no_required_checks"]);
      }
    });

    it("a check the ruleset requires that the head has not reported is ci_not_green, and once it reports the gate passes", async () => {
      const required = { type: "required_status_checks", enforcement: "active", parameters: { required_status_checks: [{ context: "e2e" }] } };
      const missing = await world({ pub: { requiredContexts: [], rulesetRules: [required] } });
      expect(reasons(await gate(missing))).toEqual(["ci_not_green"]);
      const reported = await world({ pub: { requiredContexts: [], rulesetRules: [required], checks: { [PUB_HEAD]: [green, { name: "e2e", status: "completed", conclusion: "success" }] } } });
      expect(reasons(await gate(reported))).toEqual(["runner_merge_unavailable"]);
    });

    it("CI still running with a ruleset in place is ci_not_green ALONE: the one reason that time clears", async () => {
      const w = await world({ pub: { ...ruleset.pub, checks: { [PUB_HEAD]: [{ name: "build", status: "in_progress", conclusion: null }] } }, queue: { graphql: true, rules: true } });
      expect(reasons(await gate(w))).toEqual(["ci_not_green"]);
    });

    it("a rules read that fails is a throw (the step's retry): it is never read as unprotected, which would be a lasting stop for a failure that passes", async () => {
      const w = await world({ ...ruleset, queue: { graphql: true, rules: true, fail: true } });
      await expect(gate(w)).rejects.toThrow("GitHub branch rules");
      expectNoMergeAnywhere(w);
    });

    it("an UNPAIRED runner_local repository is unchanged: its ruleset stays invisible, no rules read is made, and it reads as unprotected", async () => {
      const w = await world({ pairing: false, priv: { requiredContexts: [], rulesetRules: [{ type: "pull_request", enforcement: "active" }] } });
      const out = await gate(w);
      expect(reasons(out)).toContain("no_branch_protection");
      expect(w.privLocal.calls.map((c) => c.label)).not.toContain("A11");
    });
  });

  it("the opt-in off: local_review_not_enabled, no status, and the merge reason does not hide it", async () => {
    const w = await world();
    const out = await gate(w, { optIn: off });
    expect(reasons(out)).toContain("local_review_not_enabled");
    expect(reasons(out)).not.toContain("runner_merge_unavailable");
    expect(out).toMatchObject({ status: "skipped" });
    expect(w.pub.posts).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("auto-merge off for the repository: auto_merge_not_allowed", async () => {
    const w = await world({ autoMerge: false });
    expect(reasons(await gate(w))).toEqual(["auto_merge_not_allowed"]);
    expectNoMergeAnywhere(w);
  });

  it("a reviewer needs-fix on the reviewed head blocks, as on any plane", async () => {
    const w = await world();
    await h.admin.query("UPDATE agent_runs SET envelope = '{\"verdict\":\"needs-fix\"}'::jsonb WHERE work_item_id = $1 AND role = 'code-reviewer'", [w.workItemId]);
    const out = await gate(w);
    expect(reasons(out)).toContain("verdict_not_pass_code_reviewer");
    expect(w.pub.posts).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("a base that is not the default branch: stacked_on_open_pr", async () => {
    const w = await world({ pub: { baseRef: "feature", defaultBranch: "main", protectedWithoutChecks: true } });
    // The protection read is of the base branch named by the pull request; the fake answers it, so only the stack stop is under test here.
    expect(reasons(await gate(w))).toContain("stacked_on_open_pr");
    expectNoMergeAnywhere(w);
  });
});

describe("a paired runner_local item: each stop the platform's own record adds", () => {
  it("a branch a person took over: public_branch_person_managed, no status", async () => {
    const w = await world({ managed: true });
    const out = await gate(w);
    expect(reasons(out)).toEqual(["public_branch_person_managed"]);
    expect(out).toMatchObject({ status: "skipped" });
    expect(w.pub.posts).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("a public head the platform did not push, or no stamp at all, or no recorded source head: public_head_unrecorded", async () => {
    const moved = await world({ stamp: OTHER });
    expect(reasons(await gate(moved))).toEqual(["public_head_unrecorded"]);
    const none = await world({ stamp: null });
    expect(reasons(await gate(none))).toEqual(["public_head_unrecorded"]);
    const noSource = await world({ source: null });
    expect(reasons(await gate(noSource))).toEqual(["public_head_unrecorded"]);
    for (const w of [moved, none, noSource]) {
      expect(w.pub.posts).toEqual([]);
      expectNoMergeAnywhere(w);
    }
  });

  it("the public head was built from a private head other than the one the reviewers cleared: public_head_not_reviewed", async () => {
    const w = await world({ source: OTHER });
    const out = await gate(w);
    expect(reasons(out)).toEqual(["public_head_not_reviewed"]);
    expect(out).toMatchObject({ status: "skipped" });
    expectNoMergeAnywhere(w);
  });

  it("a malformed public head: head_sha_malformed", async () => {
    const w = await world({ pub: { headSha: "not-a-sha", checks: {} } });
    expect(reasons(await gate(w))).toContain("head_sha_malformed");
    expectNoMergeAnywhere(w);
  });

  it("the public head moves after the first read (before the status): head_moved, no status", async () => {
    const w = await world();
    w.pub.checks[OTHER] = [green];
    let lists = 0;
    const real = w.pubLocal.http;
    const moving: LocalGitHubHttp = {
      request: async (req) => {
        if (req.method === "GET" && req.path === "/repos/acme/widgets-public/pulls" && ++lists === 2) w.pub.headSha = OTHER;
        return real.request(req);
      },
      graphql: (op, v) => real.graphql(op, v),
    };
    const out = await gate(w, { pubHttp: moving });
    expect(out.outcome).toBe("head_moved");
    expect(w.pub.posts).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("the public head moves between the status and the gate's own read: head_moved", async () => {
    const w = await world();
    w.pub.checks[OTHER] = [green];
    let lists = 0;
    const real = w.pubLocal.http;
    const moving: LocalGitHubHttp = {
      request: async (req) => {
        if (req.method === "GET" && req.path === "/repos/acme/widgets-public/pulls" && ++lists === 3) w.pub.headSha = OTHER;
        return real.request(req);
      },
      graphql: (op, v) => real.graphql(op, v),
    };
    expect((await gate(w, { pubHttp: moving })).outcome).toBe("head_moved");
    expectNoMergeAnywhere(w);
  });

  it("the changed paths of BOTH pull requests reach the security trigger: a sensitive path only on the public side is in the list (the reviewer row stays, so the stop is not an artefact of its absence)", async () => {
    const w = await world({ pub: { files: [file("src/ui/button.tsx"), file("packages/auth/session.ts")] } });
    expect(w.priv.files.map((f) => f.filename)).toEqual(["src/ui/button.tsx"]);
    triggerCalls.length = 0;
    const out = await gate(w);
    const asked = triggerCalls.at(-1)!;
    expect(asked.files.map((f) => f.path).sort()).toEqual(["packages/auth/session.ts", "src/ui/button.tsx"]);
    // By path alone (a runner_local list never shows a diff, which fires the trigger by itself) the private list is clean and the public one is not,
    // so the sensitive path reached the trigger through the PUBLIC pull request's paths and no other way.
    const byPath = (paths: string[]) => securityTriggers({ files: paths.map((path) => ({ path })), truncated: false });
    expect(byPath(w.priv.files.map((f) => f.filename))).toEqual([]);
    expect(byPath(asked.files.map((f) => f.path))).toContain("auth_sessions_tokens");
    // Both lists were read through the paths-only document (one each), and the security reviewer's row is still there and passes.
    expect([...w.privLocal.calls, ...w.pubLocal.calls].filter((c) => c.label === "A1 PullRequestFiles")).toHaveLength(2);
    expect((await h.admin.query("SELECT 1 FROM agent_runs WHERE work_item_id = $1 AND role = 'security-reviewer'", [w.workItemId])).rowCount).toBe(1);
    expect(reasons(out)).toEqual(["runner_merge_unavailable"]);
    expectNoMergeAnywhere(w);
    // And without the public-side path the list the trigger sees does not hold it.
    const plain = await world();
    triggerCalls.length = 0;
    await gate(plain);
    expect(triggerCalls.at(-1)!.files.map((f) => f.path)).toEqual(["src/ui/button.tsx"]);
  });
});

describe("the operator's human-merge lock names either repository", () => {
  it("the private repository listed: human_merge_only", async () => {
    const w = await world();
    process.env[ENV] = String(w.ghRepoId);
    expect(reasons(await gate(w))).toEqual(["human_merge_only"]);
    expectNoMergeAnywhere(w);
  });

  it("only the CODE repository listed: human_merge_only too", async () => {
    const w = await world();
    process.env[ENV] = String(w.pub.ghId);
    expect(w.pub.ghId).not.toBe(w.ghRepoId);
    expect(reasons(await gate(w))).toEqual(["human_merge_only"]);
    expectNoMergeAnywhere(w);
  });

  it("another repository listed (control): the lock does not fire, and the merge reason is the only stop", async () => {
    const w = await world();
    process.env[ENV] = "999";
    expect(reasons(await gate(w))).toEqual(["runner_merge_unavailable"]);
  });

  it("a sandbox pair: only the CODE repository listed locks it too (the same rule in both runtimes), and the sandbox control merges", async () => {
    const locked = await world({ executionMode: "sandbox" });
    process.env[ENV] = String(locked.pub.ghId);
    expect(reasons(await gate(locked))).toEqual(["human_merge_only"]);
    expect(locked.pub.merges).toEqual([]);
    process.env[ENV] = "999";
    const control = await world({ executionMode: "sandbox", pub: { mergeQueue: { exists: false, mutations: [] }, rulesetRules: [] } });
    expect((await gate(control)).outcome).toBe("merged");
    expect(control.pub.merges).toEqual([{ sha: PUB_HEAD, method: "squash" }]);
  });

  it("a malformed list locks everything", async () => {
    const w = await world();
    process.env[ENV] = "12, 13";
    expect(reasons(await gate(w))).toEqual(["human_merge_only"]);
  });

  it("a code repository answer without a usable id counts as listed while any id is configured", async () => {
    const w = await world();
    process.env[ENV] = "999";
    const real = w.pubLocal.http;
    const noId: LocalGitHubHttp = { request: async (req) => (req.method === "GET" && req.path === "/repos/acme/widgets-public" ? { status: 200, body: { full_name: "acme/widgets-public" } } : real.request(req)), graphql: (op, v) => real.graphql(op, v) };
    expect(reasons(await gate(w, { pubHttp: noId }))).toEqual(["human_merge_only"]);
  });
});

describe("a paired item whose public pull request is not open: public_pr_not_open, never a fall-through to the private copy", () => {
  it.each([
    ["merged", { state: "pr_merged" }],
    ["closed", { state: "pr_closed" }],
    ["not opened yet", { noPr: true }],
  ])("runner_local, public pull request %s", async (_name, over) => {
    const w = await world(over);
    // The private copy is ready, green and approved: it still does not merge.
    w.priv.draft = false;
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", reasons: expect.arrayContaining(["public_pr_not_open"]) });
    expect(reasons(out)).not.toContain("runner_merge_unavailable");
    expect(w.pub.requests).toEqual([]);
    expect(w.pubLocal.calls).toEqual([]);
    expect(out).toMatchObject({ status: "skipped" });
    expectNoMergeAnywhere(w);
  });

  it("a sandbox pair, public pull request merged: the private copy does not merge in its place", async () => {
    const w = await world({ executionMode: "sandbox", state: "pr_merged" });
    w.priv.draft = false;
    const out = await gate(w);
    expect(reasons(out)).toEqual(["public_pr_not_open"]);
    expect(w.priv.merges).toEqual([]);
    expect(w.pub.requests).toEqual([]);
  });

  it("a sandbox pair, nothing opened yet: public_pr_not_open", async () => {
    const w = await world({ executionMode: "sandbox", noPr: true });
    w.priv.draft = false;
    expect(reasons(await gate(w))).toEqual(["public_pr_not_open"]);
    expect(w.priv.merges).toEqual([]);
  });

  it("a pairing that now names another code repository counts as no open public pull request", async () => {
    const w = await world();
    await h.admin.query("UPDATE repo_pairing SET code_repo = 'other-co/elsewhere' WHERE repo_id = $1", [w.repoId]);
    w.priv.draft = false;
    expect(reasons(await gate(w))).toEqual(expect.arrayContaining(["public_pr_not_open"]));
    expectNoMergeAnywhere(w);
  });

  it("an item with no pairing is a single-plane item: the public plane is never opened, and a runner_local merge stays the private client's own", async () => {
    const w = await world({ pairing: false });
    w.priv.draft = false;
    const out = await runMergeGateForItem(
      {
        pool: h.runWriterPool,
        repoVisibility: async () => "private" as const,
        authorTrust: BOT_TRUST,
        http: w.privLocal.http,
        localReviewOptIn: on,
        publicPlane: {
          open: async () => {
            throw new Error("the public plane must not be opened");
          },
          read: readPublicPullRequest(h.runWriterPool),
        },
      },
      { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber },
    );
    expect(out).toMatchObject({ outcome: "merged", headSha: HEAD });
    expect(w.priv.merges).toEqual([{ sha: HEAD, method: "squash" }]);
  });
});

describe("the public pull request lookup tells 'paired, nothing open' from 'not paired'", () => {
  const read = (w: World) => readPublicPullRequest(h.runWriterPool)(w.accountId, w.workItemId);

  it("an open public pull request carries the branch of our own push record", async () => {
    const w = await world();
    const got = await read(w);
    expect(got).toMatchObject({ paired: true, pr: { owner: "acme", name: "widgets-public", number: PUB_PR, branch: w.pubBranch, stampedHead: PUB_HEAD, sourceHead: HEAD } });
    expect(w.pubBranch).toMatch(/^fx\/p-[0-9a-f-]{36}$/);
  });

  it("closed, merged, never opened and a re-pointed pairing are paired with no pull request; no pairing is null", async () => {
    expect(await read(await world({ state: "pr_closed" }))).toEqual({ paired: true, pr: null });
    expect(await read(await world({ state: "pr_merged" }))).toEqual({ paired: true, pr: null });
    // D#6 REFUSAL-BUILD-AGAIN-FRESH: a scope-refused record's public pull request was closed by the cloud; it is never the item's open one. (The later schema, applied by hand for this check.)
    const restore = await withScopeRefusedSchema(h.admin);
    try {
      expect(await read(await world({ state: "scope_refused" }))).toEqual({ paired: true, pr: null });
    } finally {
      await restore();
    }
    expect(await read(await world({ noPr: true }))).toEqual({ paired: true, pr: null });
    const moved = await world();
    await h.admin.query("UPDATE repo_pairing SET code_repo = 'other-co/elsewhere' WHERE repo_id = $1", [moved.repoId]);
    expect(await read(moved)).toEqual({ paired: true, pr: null });
    expect(await read(await world({ pairing: false }))).toBeNull();
  });

  it("another account's item is never read", async () => {
    const a = await world();
    const b = await world();
    expect(await readPublicPullRequest(h.runWriterPool)(b.accountId, a.workItemId)).toBeNull();
  });
});

describe("the cloud cannot call merge on a runner_local pair's code repository", () => {
  it("the code repository's fence refuses the merge call before any request, whatever the body", async () => {
    const w = await world();
    for (const body of [{ sha: PUB_HEAD, merge_method: "squash" }, { sha: PUB_HEAD, merge_method: "merge" }, undefined]) {
      await expect(w.pubLocal.http.request({ method: "PUT", path: `/repos/acme/widgets-public/pulls/${PUB_PR}/merge`, body })).rejects.toBeInstanceOf(LocalOnlyGithubError);
    }
    expect(w.pubLocal.refused).toEqual(["not_allowlisted", "not_allowlisted", "not_allowlisted"]);
    expect(w.pubLocal.calls).toEqual([]);
    expect(w.pub.merges).toEqual([]);
  });

  it("the private repository's fence is unchanged (a single-plane runner_local merge still goes through A10 there)", async () => {
    const w = await world();
    const res = await w.privLocal.http.request({ method: "PUT", path: `/repos/acme/widgets/pulls/${w.priv.prNumber}/merge`, body: { sha: HEAD, merge_method: "squash" } });
    expect(res.status).toBe(200);
  });

  it("even a code-repository client that DID allow merge is never asked to: the gate stops before the one merge call, and the port it merges through refuses", async () => {
    const w = await world();
    const unfenced = fakeGitHubLocal(w.pub);
    const out = await gate(w, { pubHttp: unfenced.http });
    expect(out).toMatchObject({ outcome: "ready_human_merges", reasons: ["runner_merge_unavailable"] });
    expect(unfenced.calls.filter((c) => c.label === "A10")).toEqual([]);
    expect(w.pub.merges).toEqual([]);
    expect(w.priv.merges).toEqual([]);
  });

  it("all of it while every condition is met and the run's reviews are in: the item always ends as a human merge", async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await gate(w);
    expectNoMergeAnywhere(w);
    expect(w.pub.state).toBe("open");
  });
});

describe("failure paths: a read that fails is a throw (the step's retry), never a merge or a green answer", () => {
  it("a code-repository client that is not the local-only one is refused before a call", async () => {
    const w = await world();
    const plain = fakeGitHubRest(w.pub);
    await expect(gate(w, { pubHttp: plain })).rejects.toThrow(/local-only GitHub client/);
    expect(w.pub.requests).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("the public pull request is not listed under the branch our record names: the read throws", async () => {
    const w = await world({ pub: { runBranch: "fx/p-someone-elses-branch" } });
    await expect(gate(w)).rejects.toThrow(/not listed/);
    expectNoMergeAnywhere(w);
  });

  it("the repository read fails: the gate throws and nothing is posted or merged", async () => {
    const w = await world();
    const real = w.pubLocal.http;
    const failing: LocalGitHubHttp = { request: async (req) => (req.method === "GET" && req.path === "/repos/acme/widgets-public" ? { status: 500, body: { message: "Server Error" } } : real.request(req)), graphql: (op, v) => real.graphql(op, v) };
    await expect(gate(w, { pubHttp: failing })).rejects.toThrow(/repository read answered 500/);
    expect(w.pub.posts).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("the public changed-path read fails: the gate throws, no status", async () => {
    const w = await world({ pub: { filesFail: 502 } });
    await expect(gate(w)).rejects.toThrow(/files/);
    expect(w.pub.posts).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("the status post fails: it is recorded as failed and the item is still a human merge, never a merge", async () => {
    const w = await world({ pub: { statusPostFails: 500 } });
    const out = await gate(w);
    expect(out).toMatchObject({ outcome: "ready_human_merges", status: "failed" });
    expectNoMergeAnywhere(w);
  });

  it("the public pull request is closed on GitHub while the record still says open: pr_not_open, nothing marked or merged", async () => {
    const w = await world({ pub: { state: "closed" } });
    expect((await gate(w)).outcome).toBe("pr_not_open");
    expectNoMergeAnywhere(w);
  });

  it("every allowlisted call the fakes saw is a paths-and-states read: no answer carries a patch or a body", async () => {
    const w = await world();
    await gate(w);
    for (const answer of [...w.pubLocal.answers, ...w.privLocal.answers]) expect(JSON.stringify(answer)).not.toMatch(/"patch"/);
  });
});


// ---- D#6 PUBLIC-MERGE PR2b: the order phase and the go phase ----

const attest = (o: Partial<GoAttestation> = {}): GoAttestation => ({ reviewedHead: HEAD, publicHead: PUB_HEAD, same: true, incomplete: false, paths: ["src/ui/button.tsx"], ...o });
type DelegateCall = Parameters<MergeDelegate>[0];
/** The documents the port is given (the hosted client's pinned strings in production). The read ones are the fence's; the writes are only strings the fence must refuse. */
const QUEUE_DOCUMENTS = {
  read: QUEUE_DOCS.MergeQueueRead!,
  entry: QUEUE_DOCS.MergeQueueEntry!,
  enqueue: "mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) { mergeQueueEntry { id position } } }",
  autoMerge: "mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!, $mergeMethod: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid, mergeMethod: $mergeMethod }) { pullRequest { id } } }",
  dequeue: "mutation($pullRequestId: ID!) { dequeuePullRequest(input: { id: $pullRequestId }) { mergeQueueEntry { id } } }",
};

/** The gate with the merge handed to a delegate (the order phase), or with the runner's attestation as well (the go phase). The delegate records its calls. */
function delegating(w: World, o: { go?: Partial<GoAttestation>; optIn?: LocalReviewOptInPort; pubHttp?: GitHubHttp; delegate?: MergeDelegate; queueDocuments?: boolean; visibility?: () => Promise<unknown> } = {}) {
  const calls: DelegateCall[] = [];
  const contexts: Array<Parameters<MergeDelegate>[1]> = [];
  const delegate: MergeDelegate = o.delegate ?? (async () => ({ delegated: true }));
  const run = () =>
    runMergeGateForItem(
      {
        pool: h.runWriterPool,
        repoVisibility: async () => (await o.visibility?.(), "private" as const),
        authorTrust: BOT_TRUST,
        http: w.privLocal.http,
        localReviewOptIn: o.optIn ?? on,
        publicPlane: { open: async () => o.pubHttp ?? w.pubLocal.http, read: readPublicPullRequest(h.runWriterPool) },
        mergeDelegate: async (a, c) => (calls.push(a), contexts.push(c), delegate(a, c)),
        // A paired gate is wired with the queue documents unless a case says otherwise: without them the gate stops (merge_queue_unreadable).
        ...(o.queueDocuments !== false ? { queueDocuments: QUEUE_DOCUMENTS } : {}),
      },
      { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber, ...(o.go !== undefined ? { goPhase: { attestation: attest(o.go) } } : {}) },
    );
  return { run, calls, contexts };
}
const filesReads = (w: World) => [...w.privLocal.calls, ...w.pubLocal.calls].filter((c) => c.label === "A1 PullRequestFiles").length;

describe("the order phase: the gate's single merge call hands the merge to the delegate", () => {
  it("every condition met: merge_delegated for the PUBLIC head, the delegate called once with both shas, nothing merged, the status posted as before", async () => {
    const w = await world();
    const { run, calls } = delegating(w);
    const out = await run();
    expect(out).toMatchObject({ outcome: "merge_delegated", headSha: PUB_HEAD, reasons: [], status: "posted" });
    expect(calls).toEqual([{ accountId: w.accountId, workItemId: w.workItemId, sha: PUB_HEAD, reviewedHead: HEAD }]);
    expectNoMergeAnywhere(w);
    expect(w.pub.posts).toHaveLength(1);
    const ev = (await events(w)).find((e) => e.kind === "merge_gate");
    expect(ev).toMatchObject({ code: "merge_delegated", head_sha: HEAD, pr_number: w.priv.prNumber, reasons: [] });
  });

  it.each([["the order phase", undefined], ["the go phase", {}]] as const)("a question raised just before the merge call holds %s: the delegate, and so the runner, gets nothing", async (_phase, go) => {
    const w = await world();
    let asked = false;
    const { run, calls } = delegating(w, {
      ...(go !== undefined ? { go } : {}),
      visibility: async () => {
        if (asked) return;
        asked = true;
        await h.admin.query(
          `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
           VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag')`,
          [w.accountId, w.workItemId],
        );
      },
    });
    expect(await run()).toMatchObject({ outcome: "ready_human_merges", reasons: ["held_spend_question_open"] });
    expect(calls).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("a delegate that cannot place the order gives its reason, and the item is a human merge", async () => {
    const w = await world();
    const { run, calls } = delegating(w, { delegate: async () => ({ delegated: false, reason: "public_head_unrecorded" }) });
    const out = await run();
    expect(out).toMatchObject({ outcome: "ready_human_merges", reasons: ["public_head_unrecorded"] });
    expect(calls).toHaveLength(1);
    expectNoMergeAnywhere(w);
  });

  it("a blocked condition never reaches the delegate", async () => {
    const w = await world({ pub: { checks: { [PUB_HEAD]: [{ name: "build", status: "completed", conclusion: "failure" }] } } });
    const { run, calls } = delegating(w);
    expect(reasons(await run())).toContain("ci_not_green");
    expect(calls).toEqual([]);
  });

  /** A runner of the world's account that covers the repository and lists (or not) ordered_facts_v1, and a live sibling item on the repository. */
  async function capableRunner(w: World, caps: string[], sibling: boolean) {
    if (sibling) {
      const other = await discussingItem(h.runWriterPool, w.accountId, { title: "Other", body: "Other work.", category: "feature", repoId: w.repoId });
      await h.admin.query("UPDATE work_items SET gh_number = 8, repo_id = $2, stage = 'in_progress', provenance = 'internal' WHERE id = $1", [other.workItemId, w.repoId]);
    }
    const runner = (await h.admin.query("SELECT id FROM runners WHERE account_id = $1", [w.accountId])).rows[0].id;
    await h.admin.query("UPDATE runners SET allowed_repo_ids = ARRAY[$2]::uuid[] WHERE id = $1", [runner, w.repoId]);
    await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[])", [runner, w.accountId, caps]);
  }

  it("an UNPAIRED runner_local item with a capable runner and a live sibling is refused with runner_ordered_unsupported and no merge call happens (the order phase is not passed on to a go phase it does not have)", async () => {
    const w = await world({ pairing: false });
    w.priv.draft = false;
    await capableRunner(w, ["plane_merge_v1", "ordered_facts_v1"], true);
    const { run, calls } = delegating(w);
    expect(await run()).toMatchObject({ outcome: "ready_human_merges", reasons: ["runner_ordered_unsupported"] });
    expect(calls).toEqual([]);
    expect(w.priv.merges).toEqual([]);
  });

  it("an UNPAIRED runner_local item with a capable runner, no sibling and no merge since its start still merges through the fence", async () => {
    const w = await world({ pairing: false });
    w.priv.draft = false;
    await capableRunner(w, ["plane_merge_v1", "ordered_facts_v1"], false);
    expect(await delegating(w).run()).toMatchObject({ outcome: "merged", headSha: HEAD });
    expect(w.priv.merges).toEqual([{ sha: HEAD, method: "squash" }]);
  });

  it("a PAIRED item whose repository has a runner that keeps ordered_facts_v1 passes the order phase with a live sibling and is handed to the delegate (the go phase judges the order); without the capability it stops", async () => {
    const w = await world();
    const sibling = await discussingItem(h.runWriterPool, w.accountId, { title: "Other", body: "Other work.", category: "feature", repoId: w.repoId });
    await h.admin.query("UPDATE work_items SET gh_number = 8, repo_id = $2, stage = 'in_progress', provenance = 'internal' WHERE id = $1", [sibling.workItemId, w.repoId]);
    const runner = (await h.admin.query("SELECT id FROM runners WHERE account_id = $1", [w.accountId])).rows[0].id;
    await h.admin.query("UPDATE runners SET allowed_repo_ids = ARRAY[$2]::uuid[] WHERE id = $1", [runner, w.repoId]);
    await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, ARRAY['plane_merge_v1'])", [runner, w.accountId]);
    const without = delegating(w);
    expect(await without.run()).toMatchObject({ outcome: "ready_human_merges", reasons: ["runner_ordered_unsupported"] });
    expect(without.calls).toEqual([]);
    await h.admin.query("UPDATE runner_capabilities SET capabilities = ARRAY['plane_merge_v1','ordered_facts_v1'] WHERE runner_id = $1", [runner]);
    const withCap = delegating(w);
    expect(await withCap.run()).toMatchObject({ outcome: "merge_delegated", reasons: [] });
    expect(withCap.calls).toHaveLength(1);
    expectNoMergeAnywhere(w);
  });

  it("a single-plane runner_local item still merges through the fence (A10 on its own repository); the delegate is not called", async () => {
    const w = await world({ pairing: false });
    w.priv.draft = false;
    const { run, calls } = delegating(w);
    expect(await run()).toMatchObject({ outcome: "merged", headSha: HEAD });
    expect(calls).toEqual([]);
    expect(w.priv.merges).toEqual([{ sha: HEAD, method: "squash" }]);
  });

  it("the delegate never receives a way to merge: the code repository's fence has no A10, so even a delegate that tried could not", async () => {
    const w = await world();
    const { run } = delegating(w, {
      delegate: async () => {
        await expect(w.pubLocal.http.request({ method: "PUT", path: "/repos/acme/widgets-public/pulls/12/merge", body: { sha: PUB_HEAD, merge_method: "squash" } })).rejects.toBeInstanceOf(LocalOnlyGithubError);
        return { delegated: true };
      },
    });
    expect((await run()).outcome).toBe("merge_delegated");
    expectNoMergeAnywhere(w);
  });
});

describe("the go phase: the whole gate again from fresh reads, with the runner's attestation", () => {
  it("nothing blocks: merge_delegated, the delegate called once, NO status posted and none recorded, no live file list read, nothing merged", async () => {
    const w = await world();
    const { run, calls } = delegating(w, { go: {} });
    const out = await run();
    expect(out).toMatchObject({ outcome: "merge_delegated", headSha: PUB_HEAD, status: "skipped" });
    expect(calls).toHaveLength(1);
    expect(w.pub.posts).toEqual([]);
    expect(filesReads(w)).toBe(0);
    expect((await events(w)).filter((e) => e.kind === "review_status")).toEqual([]);
    expect((await events(w)).find((e) => e.kind === "merge_gate")).toMatchObject({ code: "merge_delegated" });
    expectNoMergeAnywhere(w);
  });

  it("the security trigger and the tier use the ATTESTED paths, not a live list: a sensitive attested path is in the trigger's input, the live (clean) lists are never read", async () => {
    const w = await world();
    triggerCalls.length = 0;
    const { run } = delegating(w, { go: { paths: ["packages/auth/session.ts", "src/ui/button.tsx"] } });
    await run();
    expect(triggerCalls.at(-1)!.files.map((f) => f.path)).toEqual(["packages/auth/session.ts", "src/ui/button.tsx"]);
    expect(filesReads(w)).toBe(0);
    // A live list that changed after the check cannot matter: whatever the live public list holds, the attested one is what the trigger saw.
    const live = await world({ pub: { files: [file("docs/readme.md")] } });
    triggerCalls.length = 0;
    await delegating(live, { go: { paths: ["packages/auth/session.ts"] } }).run();
    expect(triggerCalls.at(-1)!.files.map((f) => f.path)).toEqual(["packages/auth/session.ts"]);
  });

  it("an attested path that needs a security reviewer the order phase did not need blocks (fail closed): no security row, no go", async () => {
    const w = await world();
    await h.admin.query("DELETE FROM agent_runs WHERE work_item_id = $1 AND role = 'security-reviewer'", [w.workItemId]);
    const { run, calls } = delegating(w, { go: { paths: ["packages/auth/session.ts"] } });
    const out = await run();
    expect(out.outcome).toBe("ready_human_merges");
    expect(reasons(out).some((r) => r.includes("security"))).toBe(true);
    expect(calls).toEqual([]);
  });

  it("the content check said the heads differ (same: false), or could not tell (incomplete): public_head_not_reviewed, and an incomplete list fires the trigger", async () => {
    const differs = await world();
    const a = delegating(differs, { go: { same: false } });
    expect(reasons(await a.run())).toContain("public_head_not_reviewed");
    expect(a.calls).toEqual([]);
    const unknown = await world();
    triggerCalls.length = 0;
    const b = delegating(unknown, { go: { same: false, incomplete: true } });
    expect(reasons(await b.run())).toContain("public_head_not_reviewed");
    expect(triggerCalls.at(-1)!.truncated).toBe(true);
    expect(b.calls).toEqual([]);
    expectNoMergeAnywhere(differs);
    expectNoMergeAnywhere(unknown);
  });

  it("the fulcrumaxe/review status on the public head is NOT merge authority: a green status with the reviewer rows gone is a stop, and a status alone is not the repository's CI", async () => {
    const noReviewer = await world();
    noReviewer.pub.statuses[PUB_HEAD] = { [REVIEW_STATUS_CONTEXT]: "success" };
    await h.admin.query("DELETE FROM agent_runs WHERE work_item_id = $1 AND role IN ('security-reviewer', 'code-reviewer')", [noReviewer.workItemId]);
    const a = delegating(noReviewer, { go: {} });
    const out = await a.run();
    expect(out.outcome).toBe("ready_human_merges");
    expect(reasons(out).length).toBeGreaterThan(0);
    expect(a.calls).toEqual([]);
    const onlyStatus = await world({ pub: { checks: { [PUB_HEAD]: [] } } });
    onlyStatus.pub.statuses[PUB_HEAD] = { [REVIEW_STATUS_CONTEXT]: "success" };
    const b = delegating(onlyStatus, { go: {} });
    expect(reasons(await b.run())).toContain("repo_ci_missing");
    expect(b.calls).toEqual([]);
  });

  it("a head that moved: the live public head is not the attested one, or the private head is not the reviewed one, or the public head moves while the gate reads (head_moved, no delegate)", async () => {
    const pubMoved = await world();
    const a = delegating(pubMoved, { go: { publicHead: OTHER } });
    expect(await a.run()).toMatchObject({ outcome: "head_moved" });
    const privMoved = await world();
    const b = delegating(privMoved, { go: { reviewedHead: OTHER } });
    expect(await b.run()).toMatchObject({ outcome: "head_moved", headSha: HEAD });
    const racing = await world();
    racing.pub.checks[OTHER] = [green];
    let lists = 0;
    const real = racing.pubLocal.http;
    const moving: LocalGitHubHttp = {
      request: async (req) => {
        if (req.method === "GET" && req.path === "/repos/acme/widgets-public/pulls" && ++lists === 2) racing.pub.headSha = OTHER;
        return real.request(req);
      },
      graphql: (op, v) => real.graphql(op, v),
    };
    const c = delegating(racing, { go: {}, pubHttp: moving });
    expect((await c.run()).outcome).toBe("head_moved");
    for (const x of [a, b, c]) expect(x.calls).toEqual([]);
    for (const w of [pubMoved, privMoved, racing]) expectNoMergeAnywhere(w);
  });

  describe("every #487 block reason still applies (from fresh reads, between the order and the go)", () => {
    const cases: Array<[string, () => Promise<World>, string, () => void]> = [
      ["a person took the branch over", () => world({ managed: true }), "public_branch_person_managed", () => undefined],
      ["the public head is not the stamped one", () => world({ stamp: OTHER }), "public_head_unrecorded", () => undefined],
      ["no stamp", () => world({ stamp: null }), "public_head_unrecorded", () => undefined],
      ["no source head", () => world({ source: null }), "public_head_unrecorded", () => undefined],
      ["built from another private head", () => world({ source: OTHER }), "public_head_not_reviewed", () => undefined],
      ["auto-merge turned off", () => world({ autoMerge: false }), "auto_merge_not_allowed", () => undefined],
      ["CI turned red", () => world({ pub: { checks: { [PUB_HEAD]: [{ name: "build", status: "completed", conclusion: "failure" }] } } }), "ci_not_green", () => undefined],
      ["the public pull request became a draft", () => world({ pub: { draft: true } }), "pr_draft", () => undefined],
      ["the base is not the default branch", () => world({ pub: { baseRef: "feature", defaultBranch: "main" } }), "stacked_on_open_pr", () => undefined],
      ["the repository has no branch protection", () => world({ pub: { requiredContexts: [] } }), "no_branch_protection", () => undefined],
      ["the public repository has no CI of its own", () => world({ pub: { checks: { [PUB_HEAD]: [] } } }), "repo_ci_missing", () => undefined],
      ["the public pull request merged or closed", () => world({ state: "pr_merged" }), "public_pr_not_open", () => undefined],
      ["the operator locked the private repository", async () => { const w = await world(); process.env[ENV] = String(w.ghRepoId); return w; }, "human_merge_only", () => undefined],
      ["the operator locked the code repository", async () => { const w = await world(); process.env[ENV] = String(w.pub.ghId); return w; }, "human_merge_only", () => undefined],
    ];
    it.each(cases)("%s", async (_name, make, reason) => {
      const w = await make();
      const { run, calls } = delegating(w, { go: {} });
      const out = await run();
      expect(out.outcome).toBe("ready_human_merges");
      expect(reasons(out)).toContain(reason);
      expect(calls).toEqual([]);
      expectNoMergeAnywhere(w);
    });

    it("the opt-in turned off between the order and the go: local_review_not_enabled", async () => {
      const w = await world();
      const { run, calls } = delegating(w, { go: {}, optIn: off });
      const out = await run();
      expect(reasons(out)).toContain("local_review_not_enabled");
      expect(calls).toEqual([]);
    });

    it("a reviewer's needs-fix on the reviewed head", async () => {
      const w = await world();
      await h.admin.query("UPDATE agent_runs SET envelope = '{\"verdict\":\"needs-fix\"}'::jsonb WHERE work_item_id = $1 AND role = 'code-reviewer'", [w.workItemId]);
      const { run, calls } = delegating(w, { go: {} });
      expect(reasons(await run())).toContain("verdict_not_pass_code_reviewer");
      expect(calls).toEqual([]);
    });

    it("the lock reads each repository's OWN id: a list that holds neither fake id locks nothing, and one that holds the code repository's id locks it", async () => {
      const w = await world();
      expect(w.priv.ghId).toBe(w.ghRepoId);
      expect(w.pub.ghId).not.toBe(w.priv.ghId);
      process.env[ENV] = "999";
      expect((await delegating(w, { go: {} }).run()).outcome).toBe("merge_delegated");
    });
  });

  it("the go phase exists only for a paired runner_local item with a delegate: anything else is refused, and nothing is read as a go", async () => {
    const sandbox = await world({ executionMode: "sandbox" });
    const calls: DelegateCall[] = [];
    const out = await runMergeGateForItem(
      { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: BOT_TRUST, http: fakeGitHubRest(sandbox.priv), localReviewOptIn: on, publicPlane: { open: async () => fakeGitHubRest(sandbox.pub), read: readPublicPullRequest(h.runWriterPool) }, mergeDelegate: async (a) => (calls.push(a), { delegated: true }) },
      { accountId: sandbox.accountId, workItemId: sandbox.workItemId, prNumber: sandbox.priv.prNumber, goPhase: { attestation: attest() } },
    );
    expect(out).toEqual({ outcome: "refused", reason: "go_not_applicable" });
    const local = await world();
    const noDelegate = await runMergeGateForItem(
      { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: BOT_TRUST, http: local.privLocal.http, localReviewOptIn: on, publicPlane: { open: async () => local.pubLocal.http, read: readPublicPullRequest(h.runWriterPool) } },
      { accountId: local.accountId, workItemId: local.workItemId, prNumber: local.priv.prNumber, goPhase: { attestation: attest() } },
    );
    expect(noDelegate).toEqual({ outcome: "refused", reason: "go_not_applicable" });
    expect(calls).toEqual([]);
  });
});

// ---- D#694 B7-1 (C9): a paired item's queue mode is the CODE repository's, read through the fence's queue reads ----

describe("a paired item and the merge queue: the mode is read on the public repository, and the cloud never enqueues", () => {
  // The mode answer is kept five minutes per repository and branch, in the process: every case here reads afresh.
  beforeEach(() => clearMergeQueueModeCache());
  const queueReads = (f: { calls: Array<{ label: string }> }) => f.calls.filter((c) => ["A11", "A12", "A13"].includes(c.label)).map((c) => c.label);

  it("survey item 1: the gate's queue read is made against the PUBLIC pull request, none against the private repository (the old short-circuit would have answered direct without a call)", async () => {
    const w = await world({ queue: { graphql: true, rules: true } });
    const { run, calls, contexts } = delegating(w, { queueDocuments: true });
    expect(await run()).toMatchObject({ outcome: "merge_delegated", headSha: PUB_HEAD });
    expect(queueReads(w.pubLocal)).toEqual(expect.arrayContaining(["A11", "A12"]));
    expect(queueReads(w.privLocal)).toEqual([]);
    expect(calls).toHaveLength(1);
    // The delegate is told what was read; the cloud merged and enqueued nothing, and the fence refused nothing (the port never sent a write).
    expect(contexts).toEqual([{ mergeMode: "queue" }]);
    expectNoMergeAnywhere(w);
    expect(w.pubLocal.refused).toEqual([]);
    expect(w.pubLocal.denied).toEqual([]);
  });

  it("a direct repository: the delegate is told direct; a queue read that is unreadable is merge_queue_unreadable and the delegate is not called (a failing rules read throws before the gate answers: see the ruleset tests)", async () => {
    const direct = await world({ queue: { graphql: false, rules: false } });
    const a = delegating(direct, { queueDocuments: true });
    expect(await a.run()).toMatchObject({ outcome: "merge_delegated" });
    expect(a.contexts).toEqual([{ mergeMode: "direct" }]);
    for (const queue of [{ graphql: true, rules: false }, { graphql: false, rules: true }]) {
      clearMergeQueueModeCache();
      const w = await world({ queue });
      const b = delegating(w, { queueDocuments: true });
      const out = await b.run();
      expect(reasons(out), JSON.stringify(queue)).toEqual(["merge_queue_unreadable"]);
      expect(b.calls).toEqual([]);
      expectNoMergeAnywhere(w);
    }
  });

  it("the fence keeps refusing the writes for the code repository: enqueue, dequeue and auto-merge documents are not on the allowlist, whatever the port was given", async () => {
    const w = await world({ queue: { graphql: true, rules: true } });
    for (const document of [QUEUE_DOCUMENTS.enqueue, QUEUE_DOCUMENTS.dequeue, QUEUE_DOCUMENTS.autoMerge]) {
      await expect(w.pubLocal.http.request({ method: "POST", path: "/graphql", body: { query: document, variables: { pullRequestId: "PR_kwDOAAAAAQ", expectedHeadOid: PUB_HEAD, mergeMethod: "SQUASH" } } })).rejects.toBeInstanceOf(LocalOnlyGithubError);
    }
    expect(w.pubLocal.calls.filter((c) => c.method === "POST")).toEqual([]);
    expectNoMergeAnywhere(w);
  });

  it("a repository that is not paired keeps the old rule: no queue read at all, whatever documents the gate is given, and its own A10 merge", async () => {
    const w = await world({ pairing: false, queue: { graphql: true, rules: true } });
    w.priv.draft = false;
    const { run, calls } = delegating(w, { queueDocuments: true });
    expect(await run()).toMatchObject({ outcome: "merged", headSha: HEAD });
    expect(calls).toEqual([]);
    expect([...queueReads(w.privLocal), ...queueReads(w.pubLocal)]).toEqual([]);
  });

  it("the entry read (A13) works through the fence for the public pull request, and the port reads it only for a paired item", async () => {
    const w = await world({ queue: { graphql: true, rules: true, entry: { id: "MQE_kwDOAAAAAQ", state: "QUEUED", position: 1 } } });
    const port = createReviewGitHubPort({ pool: h.runWriterPool, http: w.pubLocal.http, queueDocuments: QUEUE_DOCUMENTS, pairedQueueReads: true }, { owner: "acme", name: "widgets-public", executionMode: "runner_local" } as never, { accountId: w.accountId, workItemId: w.workItemId, prNumber: PUB_PR, recordedBranch: w.pubBranch });
    expect(await port.getQueueEntry!({ repoId: w.repoId, prNumber: PUB_PR })).toEqual({ state: "open", merged: false, headSha: PUB_HEAD, entry: { id: "MQE_kwDOAAAAAQ", state: "queued", position: 1 } });
    expect(queueReads(w.pubLocal)).toEqual(["A13"]);
    const plain = createReviewGitHubPort({ pool: h.runWriterPool, http: w.pubLocal.http, queueDocuments: QUEUE_DOCUMENTS }, { owner: "acme", name: "widgets-public", executionMode: "runner_local" } as never, { accountId: w.accountId, workItemId: w.workItemId, prNumber: PUB_PR, recordedBranch: w.pubBranch });
    await expect(plain.getQueueEntry!({ repoId: w.repoId, prNumber: PUB_PR })).rejects.toThrow(/allowlist/);
  });

  it("a paired world without queueDocuments is unreadable and the delegate is never invoked", async () => {
    const w = await world({});
    const b = delegating(w, { queueDocuments: false });
    const out = await b.run();
    expect(reasons(out)).toEqual(["merge_queue_unreadable"]);
    expect(b.calls).toEqual([]);
    expectNoMergeAnywhere(w);
  });
});

describe("D#598 P1d-1: a paired item's public pull request is refused when an outsider opened it", () => {
  const asked = (w: World) => [...w.privLocal.calls, ...w.pubLocal.calls].filter((c) => c.path.includes("/collaborators/"));

  it("runner_local, order phase and go phase: a non-bot author is pr_author_unverified with ZERO permission reads, the delegate is never called and no write credential is issued", async () => {
    for (const go of [undefined, {}]) {
      const w = await world({ pub: { authorLogin: "outsider" } });
      const { run, calls } = delegating(w, go === undefined ? {} : { go });
      expect(await run()).toMatchObject({ outcome: "ready_human_merges", reasons: ["pr_author_unverified"] });
      expect(calls).toEqual([]);
      expect(asked(w)).toEqual([]);
      expect([...w.pubLocal.denied, ...w.pubLocal.refused, ...w.privLocal.denied, ...w.privLocal.refused]).toEqual([]);
      expectNoMergeAnywhere(w);
    }
  });

  it("runner_local: the platform's bot in another letter case is delegated; the delegate is called once", async () => {
    const w = await world({ pub: { authorLogin: "FulcrumAXE-App[BOT]" } });
    const { run, calls } = delegating(w);
    expect(await run()).toMatchObject({ outcome: "merge_delegated" });
    expect(calls).toHaveLength(1);
    expect(asked(w)).toEqual([]);
  });

  it("hosted pair: an outsider's public pull request is refused on the direct path, after one permission read of the CODE repository only", async () => {
    const w = await world({ executionMode: "sandbox", pub: { authorLogin: "outsider", collaborators: { outsider: "write" } } });
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["pr_author_untrusted"] });
    expect(w.pub.permissionReads).toEqual(["outsider"]);
    expect(w.priv.permissionReads ?? []).toEqual([]);
    expect(w.pub.merges).toEqual([]);
    expect(w.priv.merges).toEqual([]);
  });

  it("hosted pair: the public pull request's author is checked even when its repository reports itself private", async () => {
    const w = await world({ executionMode: "sandbox", pub: { authorLogin: "outsider", isPublic: false } });
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["pr_author_untrusted"] });
    expect(w.pub.merges).toEqual([]);
  });

  it("hosted pair, queue path: an outsider is refused with no enqueue and no auto-merge; an admin author of the same pull request is enqueued", async () => {
    const queued = { mergeQueue: { exists: true, mutations: [] }, rulesetRules: [{ type: "merge_queue", enforcement: "active" }] };
    const run = (w: World) =>
      runMergeGateForItem(
        { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: BOT_TRUST, http: fakeGitHubRest(w.priv), queueDocuments: QUEUE_DOCUMENTS, publicPlane: { open: async () => fakeGitHubRest(w.pub), read: readPublicPullRequest(h.runWriterPool) } },
        { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber },
      );
    const out = await world({ executionMode: "sandbox", pub: { authorLogin: "outsider", collaborators: { outsider: "triage" }, ...queued } });
    expect(await run(out)).toMatchObject({ outcome: "ready_human_merges", reasons: ["pr_author_untrusted"] });
    expect(out.pub.mergeQueue!.mutations).toEqual([]);
    const admin = await world({ executionMode: "sandbox", pub: { authorLogin: "carol", collaborators: { carol: "admin" }, ...queued } });
    expect(await run(admin)).toMatchObject({ outcome: "merge_enqueued" });
    expect(admin.pub.mergeQueue!.mutations).toHaveLength(1);
  });
});

describe("D#6 CLOUD-POSTS-FX-GATE1 PR 1c: a cloud item counts fx-gate1 only when our App's bot posted it", () => {
  const LISTED: Gate1StatusCheck = { repos: new Set(["acme/widgets-public"]), ourLogin: async () => "fx-cloud-app[bot]" };
  const AGENT = { __typename: "User", login: "autonomous-agent-7" };
  const OURS = { __typename: "Bot", login: "fx-cloud-app" };
  /** The public head carries `fx-gate1` (state as given) from `creator`; the code repository's client is the go phase's (A17 only) unless `fence` says otherwise. */
  async function posted(creator: { __typename: string; login: string } | null, o: { state?: string; fence?: "attest" | "status" } = {}) {
    const w = await world({ pub: creator === null ? {} : { statuses: { [PUB_HEAD]: { "fx-gate1": o.state ?? "success" } } } });
    const pub = fakeGitHubLocal(w.pub, { exclude: ["A10"], queue: { graphql: false, rules: false }, gate1: gate1World({ creators: creator === null ? {} : { [PUB_HEAD]: creator } }), gate1Fence: o.fence ?? "status" });
    const calls: DelegateCall[] = [];
    const run = (gate1Status?: Gate1StatusCheck, go = true) =>
      runMergeGateForItem(
        { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: BOT_TRUST, http: w.privLocal.http, localReviewOptIn: on, publicPlane: { open: async () => pub.http, read: readPublicPullRequest(h.runWriterPool) }, queueDocuments: QUEUE_DOCUMENTS, mergeDelegate: async (a) => (calls.push(a), { delegated: true }), ...(gate1Status ? { gate1Status } : {}) },
        { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber, ...(go ? { goPhase: { attestation: attest() } } : {}) },
      );
    const a17 = () => pub.calls.filter((c) => c.label === "A17").length;
    return { w, pub, calls, run, a17 };
  }

  it("a person's or a token's fx-gate1 (a User), and another app's bot: not green, gate1_status_foreign, nothing delegated, read through A17 on the read-only client", async () => {
    // Lookalikes: another app, our slug as a User or an Organization, case, a longer or shorter slug, and `[bot]` written into a user login.
    const lookalikes = [AGENT, { __typename: "Bot", login: "other-app" }, { __typename: "User", login: "fx-cloud-app" }, { __typename: "Organization", login: "fx-cloud-app" }, { __typename: "Bot", login: "FX-cloud-app" }, { __typename: "Bot", login: "fx-cloud-app-evil" }, { __typename: "Bot", login: "fx-cloud-ap" }, { __typename: "User", login: "fx-cloud-app[bot]" }, { __typename: "Bot", login: "fx-cloud-app[bot]x" }];
    for (const creator of lookalikes) {
      const t = await posted(creator);
      const out = await t.run(LISTED);
      expect(out.outcome, creator.login).toBe("ready_human_merges");
      expect(reasons(out)).toEqual(expect.arrayContaining(["ci_not_green", "gate1_status_foreign"]));
      expect(t.calls).toEqual([]);
      expect(t.a17()).toBeGreaterThan(0);
      expect(t.pub.refused).toEqual([]);
      expect(t.w.pub.posts).toEqual([]);
      expect((await events(t.w)).find((e) => e.kind === "merge_gate")?.reasons).toContain("gate1_status_foreign");
      expectNoMergeAnywhere(t.w);
    }
  });

  it("an untested criterion with a skipped check: our App's fx-gate1 covers it at the gate, a person's does not, and nor does any on a pair that is not listed", async () => {
    const untested = async (creator: typeof OURS) => {
      const t = await posted(creator);
      t.w.pub.checks[PUB_HEAD] = [green, { name: "tests", status: "completed", conclusion: "skipped" }];
      await h.admin.query("UPDATE agent_runs SET envelope = '{\"verdict\":\"unverifiable\",\"unverifiable\":[{\"criterion\":\"AC1\"}]}'::jsonb WHERE work_item_id = $1 AND role = 'acceptance-tester'", [t.w.workItemId]);
      return t;
    };
    const ours = await untested(OURS);
    expect(await ours.run(LISTED)).toMatchObject({ outcome: "merge_delegated", headSha: PUB_HEAD });
    for (const [t, listed] of [[await untested(AGENT), LISTED], [await untested(OURS), undefined]] as const) {
      expect(reasons(await t.run(listed))).toContain("verdict_not_pass_acceptance_tester");
      expect(t.calls).toEqual([]);
    }
  });

  it("our App's bot posted it: green, delegated (go phase, and the order phase on the attester's client)", async () => {
    const go = await posted(OURS);
    expect(await go.run(LISTED)).toMatchObject({ outcome: "merge_delegated", headSha: PUB_HEAD });
    expect(go.calls).toHaveLength(1);
    expect(go.a17()).toBeGreaterThan(0);
    const order = await posted(OURS, { fence: "attest" });
    expect(await order.run(LISTED, false)).toMatchObject({ outcome: "merge_delegated" });
    const foreign = await posted(AGENT, { fence: "attest" });
    expect(reasons(await foreign.run(LISTED, false))).toContain("gate1_status_foreign");
  });

  it("our App's bot posted failure, error or pending: not green and nothing delegated, but not foreign; its REST-style login with [bot] is ours too", async () => {
    for (const state of ["failure", "error", "pending"]) {
      const t = await posted(OURS, { state });
      const r = reasons(await t.run(LISTED));
      expect(r, state).toContain("ci_not_green");
      expect(r, state).not.toContain("gate1_status_foreign");
      expect(t.calls).toEqual([]);
    }
    const rest = await posted({ __typename: "Bot", login: "fx-cloud-app[bot]" });
    expect(await rest.run(LISTED)).toMatchObject({ outcome: "merge_delegated" });
  });

  it("our App's bot posts failure between the CI read and A17 (the snapshot still says success): not green, nothing delegated, not foreign", async () => {
    const t = await posted(OURS);
    const isStatusRead = (body: unknown) => (body as { query?: string } | undefined)?.query?.startsWith("query Gate1Status") === true;
    const pub = fakeGitHubLocal(t.w.pub, {
      exclude: ["A10"], queue: { graphql: false, rules: false },
      gate1: gate1World({ creators: { [PUB_HEAD]: OURS } }),
      gate1Fence: "status",
      transport: (inner) => ({ request: async (req) => (isStatusRead(req.body) && (t.w.pub.statuses[PUB_HEAD]!["fx-gate1"] = "failure"), inner.request(req)) }),
    });
    const calls: DelegateCall[] = [];
    const out = await runMergeGateForItem(
      { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: BOT_TRUST, http: t.w.privLocal.http, localReviewOptIn: on, publicPlane: { open: async () => pub.http, read: readPublicPullRequest(h.runWriterPool) }, mergeDelegate: async (a) => (calls.push(a), { delegated: true }), gate1Status: LISTED, queueDocuments: QUEUE_DOCUMENTS },
      { accountId: t.w.accountId, workItemId: t.w.workItemId, prNumber: t.w.priv.prNumber, goPhase: { attestation: attest() } },
    );
    expect(reasons(out)).toContain("ci_not_green");
    expect(reasons(out)).not.toContain("gate1_status_foreign");
    expect(calls).toEqual([]);
  });

  it("the snapshot shows fx-gate1 but A17 has no creator on it: foreign (fail closed)", async () => {
    const t = await posted(OURS);
    const pub = fakeGitHubLocal(t.w.pub, { exclude: ["A10"], queue: { graphql: false, rules: false }, gate1: gate1World({ creators: {} }), gate1Fence: "status" });
    const out = await runMergeGateForItem(
      { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: BOT_TRUST, http: t.w.privLocal.http, localReviewOptIn: on, publicPlane: { open: async () => pub.http, read: readPublicPullRequest(h.runWriterPool) }, mergeDelegate: async () => ({ delegated: true }), gate1Status: LISTED, queueDocuments: QUEUE_DOCUMENTS },
      { accountId: t.w.accountId, workItemId: t.w.workItemId, prNumber: t.w.priv.prNumber, goPhase: { attestation: attest() } },
    );
    expect(reasons(out)).toEqual(expect.arrayContaining(["ci_not_green", "gate1_status_foreign"]));
  });

  it("a CHECK RUN named fx-gate1 (any app, even a green one) is foreign: alone with no status, and beside our own success status", async () => {
    const run = { name: "fx-gate1", status: "completed", conclusion: "success" };
    for (const app of [{ id: 15368 }, { id: 999 }, null]) {
      // Check run only: no status to read, so no A17 call, and still foreign.
      const only = await posted(null);
      only.w.pub.checks[PUB_HEAD] = [green, { ...run, app }];
      const a = await only.run(LISTED);
      expect(a.outcome, `only ${JSON.stringify(app)}`).toBe("ready_human_merges");
      expect(reasons(a)).toEqual(expect.arrayContaining(["ci_not_green", "gate1_status_foreign"]));
      expect(only.calls).toEqual([]);
      expect(only.a17()).toBe(0);
      expectNoMergeAnywhere(only.w);
      // Our status (SUCCESS, our bot) plus a check run of the same name: still foreign.
      const both = await posted(OURS);
      both.w.pub.checks[PUB_HEAD] = [green, { ...run, app }];
      const b = await both.run(LISTED);
      expect(b.outcome, `both ${JSON.stringify(app)}`).toBe("ready_human_merges");
      expect(reasons(b)).toEqual(expect.arrayContaining(["ci_not_green", "gate1_status_foreign"]));
      expect(both.calls).toEqual([]);
      expectNoMergeAnywhere(both.w);
    }
    // The order phase, on the attester's client: the same.
    const order = await posted(OURS, { fence: "attest" });
    order.w.pub.checks[PUB_HEAD] = [green, run];
    expect(reasons(await order.run(LISTED, false))).toContain("gate1_status_foreign");
    // Unlisted: the gate is as before (a green run of that name counts like any other).
    const off = await posted(null);
    off.w.pub.checks[PUB_HEAD] = [green, run];
    expect(await off.run(undefined)).toMatchObject({ outcome: "merge_delegated" });
  });

  it("the repository unlisted, the setting empty, or no check given: no A17 read, and the gate is as before (a foreign fx-gate1 still counts)", async () => {
    for (const g of [{ repos: new Set(["acme/other"]), ourLogin: LISTED.ourLogin }, { repos: new Set<string>(), ourLogin: LISTED.ourLogin }, undefined]) {
      const t = await posted(AGENT);
      expect(await t.run(g)).toMatchObject({ outcome: "merge_delegated" });
      expect(t.a17()).toBe(0);
    }
  });

  it("no fx-gate1 on the head: no A17 read; an unreadable A17 is a throw, never green", async () => {
    const none = await posted(null);
    expect(await none.run(LISTED)).toMatchObject({ outcome: "merge_delegated" });
    expect(none.a17()).toBe(0);
    const broken = await posted(AGENT);
    await expect(broken.run({ ...LISTED, ourLogin: async () => Promise.reject(new Error("no installation")) })).rejects.toThrow();
    expect(broken.calls).toEqual([]);
  });

  describe("an item in flight when the setting went on: the order phase attests the head through the attester's fence (A14 to A17, A7 only)", () => {
    const T = "2026-11-07T10:00:00Z";
    const AFTER = "2026-11-07T10:05:00Z";
    const ATTEST: Gate1StatusCheck = { ...LISTED, attest: true };
    const actions = (startedAt: string, conclusion: string | null = "success") => GATE1_WORKFLOW_CONTEXTS.map((name) => ({ name, status: "completed", conclusion, startedAt, app: { id: ACTIONS_APP_ID } }));
    async function inFlight(o: { creator?: { __typename: string; login: string } | null; runs?: ReturnType<typeof actions>; labeled?: boolean; fence?: "attest" | "status"; stamp?: string; managed?: boolean } = {}) {
      const creator = o.creator === undefined ? AGENT : o.creator;
      const w = await world({ ...(o.stamp !== undefined ? { stamp: o.stamp } : {}), ...(o.managed !== undefined ? { managed: o.managed } : {}), pub: { checks: { [PUB_HEAD]: o.runs ?? actions(AFTER) }, ...(creator === null ? {} : { statuses: { [PUB_HEAD]: { "fx-gate1": "success" } } }) } });
      const g1 = gate1World({ creators: creator === null ? {} : { [PUB_HEAD]: creator }, ...(o.labeled === false ? {} : { labels: ["ci:full"], labelEvents: [{ event: "labeled" as const, label: "ci:full", createdAt: T }] }) });
      const pub = fakeGitHubLocal(w.pub, { exclude: ["A10"], queue: { graphql: false, rules: false }, gate1: g1, gate1Fence: o.fence ?? "attest" });
      const calls: DelegateCall[] = [];
      const run = (gate1Status?: Gate1StatusCheck) =>
        runMergeGateForItem(
          { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: BOT_TRUST, http: w.privLocal.http, localReviewOptIn: on, publicPlane: { open: async () => pub.http, read: readPublicPullRequest(h.runWriterPool) }, queueDocuments: QUEUE_DOCUMENTS, mergeDelegate: async (a) => (calls.push(a), { delegated: true }), ...(gate1Status ? { gate1Status } : {}) },
          { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber },
        );
      const labels = () => new Set(pub.calls.map((c) => c.label));
      const gate1Posts = () => w.pub.posts.filter((p) => p.sha === PUB_HEAD && (p.body as { context?: string }).context === "fx-gate1").map((p) => p.body);
      return { w, g1, pub, calls, run, labels, gate1Posts };
    }

    it("only a foreign fx-gate1: ours is posted through A7 (fixed body), the status is read again, the merge is delegated; nothing outside the fence's entries", async () => {
      const t = await inFlight();
      expect(await t.run(ATTEST)).toMatchObject({ outcome: "merge_delegated" });
      expect(t.gate1Posts()).toEqual([{ state: "success", context: "fx-gate1", description: GATE1_DESCRIPTIONS.success }]);
      expect(t.pub.denied).toEqual([]);
      expect(t.pub.refused).toEqual([]);
      // The attester's reads are A15 to A17 and its one write A7; no label add (ci:full is already on) and no queue entries document (A18).
      for (const l of ["A15", "A16", "A17", "A7"]) expect(t.labels().has(l), l).toBe(true);
      for (const l of ["A14", "A18"]) expect(t.labels().has(l), l).toBe(false);
      expect(t.calls).toHaveLength(1);
    });

    it("the attester says wait (no ci:full yet): the label is added through A14 (fixed body), nothing is posted, nothing is delegated, and it is not foreign", async () => {
      for (const creator of [AGENT, null]) {
        const t = await inFlight({ creator, labeled: false });
        const out = await t.run(ATTEST);
        expect(out.outcome, String(creator?.login)).toBe("ready_human_merges");
        expect(reasons(out)).toContain("ci_not_green");
        expect(reasons(out)).not.toContain("gate1_status_foreign");
        expect(t.labels().has("A14")).toBe(true);
        expect(t.g1.labelAdds).toBe(1);
        expect(t.gate1Posts()).toEqual([]);
        expect(t.calls).toEqual([]);
      }
    });

    it("a red full run: failure is posted, nothing is delegated", async () => {
      const t = await inFlight({ runs: actions(AFTER, "failure") });
      const out = await t.run(ATTEST);
      expect(out.outcome).toBe("ready_human_merges");
      expect(t.gate1Posts()).toEqual([{ state: "failure", context: "fx-gate1", description: GATE1_DESCRIPTIONS.failure.ci_red }]);
      expect(t.calls).toEqual([]);
    });

    it("the go phase's read-only client (flag off) and an unlisted repository make no attester call: no A14, A15, A16 and no write", async () => {
      const go = await inFlight({ fence: "status", labeled: false });
      expect(reasons(await go.run(LISTED))).toContain("gate1_status_foreign");
      for (const l of ["A14", "A15", "A16"]) expect(go.labels().has(l), l).toBe(false);
      expect(go.g1.labelAdds).toBe(0);
      expect(go.gate1Posts()).toEqual([]);
      const unlisted = await inFlight({ labeled: false });
      await unlisted.run({ repos: new Set(["acme/other"]), ourLogin: LISTED.ourLogin, attest: true });
      for (const l of ["A14", "A15", "A16", "A17"]) expect(unlisted.labels().has(l), l).toBe(false);
      expect(unlisted.gate1Posts()).toEqual([]);
    });

    it("a head the platform did not stamp, or a person's branch, is never attested", async () => {
      for (const o of [{ stamp: "e".repeat(40), creator: null }, { managed: true, creator: null }] as const) {
        const t = await inFlight(o);
        expect(await t.run(ATTEST)).not.toMatchObject({ outcome: "merge_delegated" });
        expect(t.gate1Posts()).toEqual([]);
        expect(t.calls).toEqual([]);
        for (const l of ["A14", "A15", "A16", "A17"]) expect(t.labels().has(l), JSON.stringify(o)).toBe(false);
        expect(t.pub.denied).toEqual([]);
        expect(t.pub.refused).toEqual([]);
      }
    });
  });
});

// ---- D#483 S5-j2e-RUNNER PR 4: the whole hands-free path for a paired runner_local item ----

describe("a paired runner_local item blocked for an overlap: round, delta review, public CI, go [pg]", () => {
  const MERGE = "e".repeat(40);
  const BASE = "d".repeat(40);
  const PUB2 = "f".repeat(40);
  const pass = { verdict: "pass", findings: [], summary: "ok" };
  const tenant = <T>(accountId: string, fn: (c: PoolClient) => Promise<T>) => withTenant(h.pureAppUserPool, accountId, fn);
  const overlapFact = { verdict: "none" as const, tip_sha: BASE, behind: true, overlap: true };
  const ctxOf = async (w: World) => (await loadReviewContext(h.runWriterPool, w.accountId, w.workItemId)) as { ok: true; ctx: Parameters<typeof createReviewGitHubPort>[1] };

  /** The gate asked for the paired item with the runner's fact (the go phase). `expected` is the CI the public pull request showed before the round. */
  function ask(w: World, o: { reviewed: string; pub: string; fact: NonNullable<GoAttestation["ordered"]>; expected?: readonly string[]; orderId?: string }) {
    const calls: DelegateCall[] = [];
    const run = () =>
      runMergeGateForItem(
        {
          pool: h.runWriterPool,
          repoVisibility: async () => "private" as const,
          authorTrust: BOT_TRUST,
          http: w.privLocal.http,
          localReviewOptIn: on,
          publicPlane: { open: async () => w.pubLocal.http, read: readPublicPullRequest(h.runWriterPool) },
          queueDocuments: QUEUE_DOCUMENTS,
          mergeDelegate: async (a) => (calls.push(a), { delegated: true }),
        },
        { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber, ...(o.expected !== undefined ? { expectedSignals: o.expected } : {}), goPhase: { attestation: attest({ reviewedHead: o.reviewed, publicHead: o.pub, orderedCapable: true, ordered: o.fact }), ...(o.orderId !== undefined ? { orderId: o.orderId } : {}) } },
      );
    return { run, calls };
  }

  /** The round's start and end over the real tables, with the private pull request read through the fence the cloud really has (the fence's documents only). */
  async function round(w: World, verdict: "conflict_platform" | "conflict_foreign", expectedSignals?: readonly string[]) {
    const merge = createReviewGitHubPort({ pool: h.runWriterPool, http: w.privLocal.http }, (await ctxOf(w)).ctx, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber });
    const fence: RoundFence = { getMergeability: (pr, opts) => merge.getMergeability(pr, opts), defaultBranchTip: async () => ({ branch: "main", sha: BASE }), prFiles: async () => ["src/ui/button.tsx", "src/ui/theme.ts"] };
    const subject: ConflictSubject = { id: w.workItemId, accountId: w.accountId, repoId: w.repoId, workItemId: w.workItemId, prNumber: w.priv.prNumber, headSha: HEAD, entryId: null, roundsUsed: 0 };
    const startPorts = {
      inTenant: tenant,
      async startConflictRound({ round: r }: { round: { fromSha: string } }) {
        const runId = randomUUID();
        await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, $3, 'executor', 'runner', 'running', $4)", [runId, w.accountId, w.workItemId, r.fromSha]);
        return { ok: true as const, runId };
      },
    };
    const facts = { verdict, baseSha: BASE, baseRef: "main", files: ["src/ui/theme.ts"] };
    const shape = { eventCode: "overlap_unreviewed", ...(expectedSignals === undefined ? {} : { expectedSignals }) };
    const roles: string[] = [];
    const complete = async (stored: unknown) => {
      const all = await tenant(w.accountId, (c) => listConflictRounds(c, w.accountId, w.workItemId));
      const adapter = createRoundGitHub(fence, all[all.length - 1], stored as never, async () => false);
      const ports: ConflictCompletionPorts<ConflictSubject> = {
        github: adapter.github,
        platformCommits: adapter.platformCommits,
        runnerFed: adapter.runnerFed,
        inTenant: tenant,
        plan: async () => ({ ok: true, roles: ["code-reviewer", "acceptance-tester"] }),
        runs: async (_e, sha) => (await h.admin.query("SELECT DISTINCT ON (role) id, role, status FROM agent_runs WHERE account_id = $1 AND head_sha = $2 AND role <> 'executor' ORDER BY role, created_at DESC", [w.accountId, sha])).rows.map((r) => ({ role: r.role as string, runId: r.id as string, attempt: 0, reusable: r.status !== "cancelled" })),
        startRole: async ({ role, delta }) => {
          roles.push(role);
          const id = randomUUID();
          await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha, execution_mode, runner_id) VALUES ($1, $2, $3, $4, 'runner', 'running', $5, 'runner_local', (SELECT id FROM runners WHERE account_id = $2 LIMIT 1))", [id, w.accountId, w.workItemId, role, delta.mergeCommitSha]);
          await markInstalled(w.workItemId);
          return { ok: true, runId: id };
        },
        cancelRun: async () => undefined,
        recordEvent: async () => undefined,
        outcome: async (_e, id) => {
          const r = (await h.admin.query("SELECT status, envelope FROM agent_runs WHERE id = $1", [id])).rows[0];
          return { done: r.status !== "running", verdict: typeof r.envelope?.verdict === "string" ? (r.envelope.verdict as string) : "fail", securityNeeded: false, noVerdict: false };
        },
        roundRunEnded: async (_e, id) => (await h.admin.query("SELECT status FROM agent_runs WHERE id = $1", [id])).rows[0].status !== "running",
        startEntryless: async (s) => startEntrylessFromRunnerFacts(startPorts, s, facts, shape),
      };
      return completeEntrylessRound(ports, { ...subject, roundsUsed: all.length });
    };
    return { start: () => startEntrylessFromRunnerFacts(startPorts, subject, facts, shape), complete, roles };
  }

  it("blocked for the overlap, the round merges the base branch in, the delta review passes, the republished public head's CI is judged against what the public pull request showed before, and the gate goes", async () => {
    const w = await world();
    // The runner's fact blocks the order: the only reason is the overlap (the item is otherwise ready).
    const first = ask(w, { reviewed: HEAD, pub: PUB_HEAD, fact: overlapFact });
    expect(await first.run()).toMatchObject({ outcome: "ready_human_merges", reasons: ["overlap_unreviewed"] });
    expect(first.calls).toEqual([]);
    // What the paired gate reads later is the PUBLIC pull request's CI. The round's start reads the signals from that copy while the head the order was placed on is still its live head (the fence answers
    // for the pull request's last commit only), and records them with the round; the private copy shows none.
    const pubPort = createReviewGitHubPort({ pool: h.runWriterPool, http: w.pubLocal.http }, { ...(await ctxOf(w)).ctx, owner: "acme", name: "widgets-public" }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: PUB_PR, recordedBranch: w.pubBranch });
    const atStart = await pubPort.getCiSnapshot({ repoId: w.repoId, prNumber: PUB_PR }, PUB_HEAD);
    expect(atStart.headSha).toBe(PUB_HEAD);
    const recorded = expectedSignalNames(atStart);
    expect(recorded).toEqual(["build"]);
    // The round starts from the runner's platform-authored facts, and the runner pushes the merge commit.
    const r = await round(w, "conflict_platform", recorded);
    expect(await r.start()).toEqual({ outcome: "started" });
    expect((await tenant(w.accountId, (c) => listConflictRounds(c, w.accountId, w.workItemId)))[0]!.expectedSignals).toEqual(["build"]);
    expect(await r.complete(null)).toEqual({ outcome: "waiting" });
    w.priv.headSha = MERGE;
    await h.admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE account_id = $1 AND role = 'executor' AND status = 'running'", [w.accountId]);
    const att = { head: MERGE, parents: [HEAD, BASE], from_sha: HEAD, base_sha: BASE, history: "descendant", pushed_by_round: true, second_parent_on_default: true, still_conflicting: "no", touched_paths: ["src/ui/theme.ts"], truncated: false };
    expect(await r.complete(att)).toEqual({ outcome: "delta_started" });
    expect(r.roles).toEqual(["code-reviewer", "acceptance-tester"]);
    await h.admin.query("UPDATE agent_runs SET status = 'succeeded', envelope = $2::jsonb WHERE account_id = $1 AND role IN ('code-reviewer', 'acceptance-tester') AND head_sha = $3 AND status = 'running'", [w.accountId, JSON.stringify(pass), MERGE]);
    expect(await r.complete(att)).toEqual({ outcome: "passed" });
    // The runner's plane push republishes the public copy as one commit on the new tip, and its CI is still running: the gate asks again on CI alone, a CI without the expected signal is not green, and the full one goes.
    await h.admin.query("UPDATE plane_pushes SET head_sha = $2, tip_sha = $2, source_head = $3 WHERE work_item_id = $1", [w.workItemId, PUB2, MERGE]);
    await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha, execution_mode, runner_id) VALUES ($1, $2, 'security-reviewer', 'runner', 'succeeded', '{\"verdict\":\"pass\"}'::jsonb, $3, 'runner_local', (SELECT id FROM runners WHERE account_id = $1 LIMIT 1))", [w.accountId, w.workItemId, MERGE]);
    await markInstalled(w.workItemId);
    w.pub.headSha = PUB2;
    // The expected set is what production's gate takes: the first round's record. It is NOT read from the public pull request now, whose last commit is the republished one: asked for the old head,
    // the fence answers for the new one, and what it shows is only what has posted so far.
    w.pub.checks[PUB2] = [{ name: "lint", status: "completed", conclusion: "success" }];
    const nowRead = await pubPort.getCiSnapshot({ repoId: w.repoId, prNumber: PUB_PR }, PUB_HEAD);
    expect(nowRead.headSha).toBe(PUB2);
    expect(expectedSignalNames(nowRead)).toEqual(["lint"]);
    const expected = [...((await tenant(w.accountId, (c) => listConflictRounds(c, w.accountId, w.workItemId)))[0]!.expectedSignals ?? [])];
    expect(expected).toEqual(["build"]);
    const second = () => ask(w, { reviewed: MERGE, pub: PUB2, expected, fact: { verdict: "none", tip_sha: BASE, behind: false, overlap: false } });
    // Only the fast check has posted on the republished head: not green, the slow expected one has not registered.
    expect(reasons(await second().run())).toContain("ci_not_green");
    w.pub.checks[PUB2] = [{ name: "build", status: "in_progress", conclusion: null }];
    expect(await second().run()).toMatchObject({ outcome: "ready_human_merges", reasons: ["ci_not_green"] });
    w.pub.checks[PUB2] = [green];
    const go = second();
    expect(await go.run()).toMatchObject({ outcome: "merge_delegated", headSha: PUB2, reasons: [] });
    expect(go.calls).toEqual([{ accountId: w.accountId, workItemId: w.workItemId, sha: PUB2, reviewedHead: MERGE }]);
    expectNoMergeAnywhere(w);
    expect(w.privLocal.denied).toEqual([]);
    expect(w.pubLocal.denied).toEqual([]);
  });

  it("each blocked go-phase order on the SAME head leaves its own gate fact, and a replay of the same order is still one fact", async () => {
    const w = await world();
    const gateRows = async () => (await h.admin.query("SELECT dedupe_key, reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_gate' AND code = 'ready_human_merges' ORDER BY seq", [w.workItemId])).rows as Array<{ dedupe_key: string; reasons: string[] }>;
    const o1 = randomUUID();
    const o2 = randomUUID();
    expect(await ask(w, { reviewed: HEAD, pub: PUB_HEAD, fact: overlapFact, orderId: o1 }).run()).toMatchObject({ reasons: ["overlap_unreviewed"] });
    expect(await gateRows()).toHaveLength(1);
    // The same order asked again (a retry of one request): the same fact, not a second.
    await ask(w, { reviewed: HEAD, pub: PUB_HEAD, fact: overlapFact, orderId: o1 }).run();
    expect(await gateRows()).toHaveLength(1);
    // The second order is placed now: what the reroute asks is "the gate's answer at or after this order" (the real lookup the web reroute uses). Nothing yet.
    const secondOrderAt = (await h.admin.query("SELECT clock_timestamp() AS t")).rows[0].t as Date;
    const since = () => tenant(w.accountId, (c) => readGateBlockReasonsSince(c, w.accountId, w.workItemId, secondOrderAt));
    expect(await since()).toBeNull();
    // A new order on the unchanged head: its own fact.
    await ask(w, { reviewed: HEAD, pub: PUB_HEAD, fact: overlapFact, orderId: o2 }).run();
    expect(await since()).toEqual(["overlap_unreviewed"]);
    const rows = await gateRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.dedupe_key).some((k) => k.includes(`:go:${o1}:`))).toBe(true);
    expect(rows.map((r) => r.dedupe_key).some((k) => k.includes(`:go:${o2}:`))).toBe(true);
    expect(rows.every((r) => r.reasons.length === 1 && r.reasons[0] === "overlap_unreviewed")).toBe(true);
  });

  it("foreign facts end in a stop for a person: no round row, no run, and the card's code is the gate's own", async () => {
    const w = await world();
    expect(await ask(w, { reviewed: HEAD, pub: PUB_HEAD, fact: overlapFact }).run()).toMatchObject({ reasons: ["overlap_unreviewed"] });
    const r = await round(w, "conflict_foreign");
    expect(await r.start()).toEqual({ outcome: "stopped", reason: "overlap_unreviewed" });
    expect(Number((await h.admin.query("SELECT count(*)::int AS n FROM merge_conflict_rounds WHERE work_item_id = $1", [w.workItemId])).rows[0].n)).toBe(0);
    expect(Number((await h.admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE work_item_id = $1 AND role = 'executor' AND status = 'running'", [w.workItemId])).rows[0].n)).toBe(0);
    const stop = (await events(w)).find((e) => e.kind === "stopped");
    expect(stop).toMatchObject({ code: "overlap_unreviewed", reasons: ["foreign_commits"] });
    expectNoMergeAnywhere(w);
  });
});

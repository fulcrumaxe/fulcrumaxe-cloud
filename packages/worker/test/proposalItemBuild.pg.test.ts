import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { insertAgentRun, recordChildBranch, writeRunStatus, type ExecutionTargetRegistry, type StartAgentRunInput } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { plannedFixture, TABLE, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { makeSplitChildrenByDial } from "../src/splitSpecChildren.js";
import { applyMappedEvent, mapEvent, type GithubPullRequestPayload } from "@fx/github";
import { assembleFixPrompt, assembleReviewPrompt, loadReviewContext } from "@fx/pipeline";
import { startBuildForItem } from "@fx/pipeline/testing/build";
import { createRecordingRunActionSignal } from "@fx/core/src/runActions/index.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { handleApiRequest } from "../../api/src/handler.js";
import { ROUTES } from "../../api/src/routes/index.js";
import { runActionDeps } from "../../api/src/routes/run-actions.js";
import { createRunActionFacade } from "../src/runActions.js";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceReviewDeps, type AdvanceStartArgs } from "../src/advance.js";
import type { FixRoundHeadPorts } from "../src/fixRoundHeads.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatResult } from "../src/seat.js";

/**
 * [pg] An item approved from a proposal has no issue. It is built on `fx/<work item id>-g1`, and that recorded branch is what ties its pull request to it: the build,
 * the pull request, a fix round, the merge and the end. No issue is opened anywhere.
 * Not faked faithfully: GitHub itself (the webhook deliveries go through the real mapper; the head reads are stand-ins that fail on any other branch).
 */
describe("an item with no issue, from its build to its end [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  beforeAll(async () => {
    process.env.FX_SESSION_SECRET = "s".repeat(32);
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    const signal = createRecordingRunActionSignal();
    runActionDeps.getRunActionSignal = () => signal;
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    runActionDeps.getRunActionSignal = () => null;
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool]) await p.end();
  });

  /** The card's Approve, through the real route. */
  async function approveByRoute(f: PlannedFixture, itemId: string): Promise<Response> {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: f.t.accountId, userId: f.t.userId })}` });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${itemId}/approve`, { method: "POST", headers: h }), appPool, opsPool, ROUTES);
  }

  /** The worker's real perform of what the route filed; only the workflow starter is recorded. */
  async function performFiled(itemId: string, kind: "advance_work_item" | "respec_work_item" = "advance_work_item") {
    const started: AdvanceStartArgs[] = [];
    const m = createAdvanceModule(writerPool, { starter: null as never, resolveRunSeat: async () => ({ ok: true }) as never, startAdvance: async (args) => void started.push(args), triage: null, registry: {} as never });
    const filed = (await admin.query<{ id: string }>("SELECT id FROM run_action_requests WHERE target_id = $1 AND kind = $2 AND state = 'accepted'", [itemId, kind])).rows;
    expect(filed).toHaveLength(1);
    const facade = createRunActionFacade(writerPool, {} as never);
    expect(await facade.claimRunAction(filed[0]!.id, 600)).not.toBeNull();
    const outcome = (await (kind === "respec_work_item" ? m.performRespecWorkItem(filed[0]!.id) : m.performAdvanceWorkItem(filed[0]!.id)) as { outcome: unknown }).outcome;
    await facade.settleRunAction(filed[0]!.id, { state: "done", outcome: outcome as never });
    return { outcome, started, loaded: await m.advanceLoadItem(started[0]?.accountId ?? "", itemId) };
  }

  const SEAT: SeatResult = {
    ok: true,
    seat: {
      repoId: "unused", product: "team", roleCard: "card", model: "haiku-4.5", capUsd: 5,
      spend: { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 5, estimateComputeUsd: 0.5, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 },
      limits: { maxRunMs: 30 * 60_000, maxTurns: 100, maxModelCalls: 300, meteringSilenceMs: 15 * 60_000 }, timeoutMs: 40 * 60_000, maxExtensions: 3,
    } as never,
  };
  const HEAD = "a".repeat(40);
  const BASE = "f".repeat(40);
  const PR = 12;
  const GH_REPO_ID = 9001;

  /** A product-approved proposal item at `spec_ready`, with its Spec and no GitHub issue. */
  async function proposalItem(f: PlannedFixture, number: number | null = null): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, $3, 'bug', 'internal', $4)`, [id, f.t.accountId, f.t.repoId, number]);
    await admin.query(
      `INSERT INTO proposals (account_id, repo_id, dedupe_key, sources, discussion_number, title, summary, provenance, owner_process, state, work_item_id, roadmap_position, decided_at)
       VALUES ($1, $2, 'gh:discussion:1', '{github_discussion}', 61, 'From a Discussion', 'the summary', 'external', 'product', 'approved', $3, 1, now())`,
      [f.t.accountId, f.t.repoId, id],
    );
    await atSpecReady(f, id);
    return id;
  }

  /** What triage and the Spec step leave: the item's discussion (which names its kind) and a published Spec, at `spec_ready`. */
  async function atSpecReady(f: PlannedFixture, id: string): Promise<void> {
    const discussion = randomUUID();
    await admin.query("INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, 61, 'bug', 't', $3, 'internal', 'user')", [discussion, f.t.accountId, id]);
    await admin.query(
      `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, 'Do the thing.', encode(sha256(convert_to('Do the thing.', 'UTF8')), 'hex'), 'system', '{}')`,
      [f.t.accountId, id],
    );
    await admin.query("UPDATE work_items SET stage = 'spec_ready', discussion_id = $2 WHERE id = $1", [id, discussion]);
  }

  it.each([
    ["no proposal at all", null],
    ["a product proposal nobody approved", ["product", "new"]],
    ["a proposal the development loop owns", ["internal_loop", "new"]],
    ["a product proposal that was rejected", ["product", "rejected"]],
  ] as const)("an item with no issue and %s cannot be approved for a build: 409, and nothing is recorded", async (_name, proposal) => {
    const f = await account();
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'bug', 'internal')`, [id, f.t.accountId, f.t.repoId]);
    if (proposal !== null)
      await admin.query(
        `INSERT INTO proposals (account_id, repo_id, dedupe_key, sources, discussion_number, title, summary, provenance, owner_process, state, work_item_id, decided_at)
         VALUES ($1, $2, 'gh:discussion:1', '{github_discussion}', 61, 't', 's', 'internal', $3, $4, $5, now())`,
        [f.t.accountId, f.t.repoId, proposal[0], proposal[1], id],
      );
    await atSpecReady(f, id);
    const res = await approveByRoute(f, id);
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([409, "not_approvable"]);
    expect((await admin.query("SELECT 1 FROM run_action_requests WHERE target_id = $1 UNION ALL SELECT 1 FROM work_item_approvals WHERE work_item_id = $1", [id])).rows).toEqual([]);
  });

  async function account(): Promise<PlannedFixture> {
    const f = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null });
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'sandbox' WHERE id = $1", [f.t.repoId]);
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1 AND status IN ('pending', 'running')", [f.t.accountId]);
    return f;
  }

  const stageOf = async (id: string) => (await admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1", [id])).rows[0]!.stage;

  /** One GitHub `pull_request` delivery through the webhook's own mapper. The body names no issue. */
  async function deliver(f: PlannedFixture, ref: string, action: "opened" | "synchronize" | "closed", number = PR) {
    const fullName = "acme/widgets";
    const repo = { id: GH_REPO_ID, full_name: fullName };
    const merged = action === "closed";
    const payload = {
      action, number,
      pull_request: {
        number, state: merged ? "closed" : "open", body: "Does the thing.", created_at: "2026-10-26T12:00:00Z", updated_at: "2026-10-26T12:30:00Z", merged, merged_at: merged ? "2026-10-26T13:00:00Z" : null,
        user: { login: "fulcrumaxe[bot]", type: "Bot" }, author_association: "OWNER",
        head: { ref, sha: HEAD, repo }, base: { ref: "main", sha: BASE, repo },
      },
      repository: { ...repo, default_branch: "main" },
      installation: { id: 4243 },
    } as unknown as GithubPullRequestPayload;
    const ctx = { accountId: f.t.accountId, installationId: randomUUID(), repoId: f.t.repoId, repo: { accountId: f.t.accountId, repoId: f.t.repoId, ghRepoId: GH_REPO_ID, fullName }, deliveryId: `d-${randomUUID()}` };
    return withTenant(appPool, f.t.accountId, (client) => applyMappedEvent(client, ctx, mapEvent("pull_request", payload, { allowlist: [] })));
  }

  /** The build the pipeline starts, with the run row written as the app's ports write it. */
  async function build(f: PlannedFixture, itemId: string) {
    const requests: Array<{ pr?: number; prompt: string; role: string }> = [];
    let runId = "";
    const out = await startBuildForItem(writerPool, f.t.accountId, itemId, randomUUID(), {
      async startRun(req) {
        requests.push(req);
        ({ id: runId } = await insertAgentRun(writerPool, { id: randomUUID(), accountId: f.t.accountId, workItemId: itemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: f.t.repoId, dispatchPrNumber: req.pr ?? null }));
        await writeRunStatus(writerPool, { accountId: f.t.accountId, runId, from: "pending", to: "running" });
        return { ok: true as const, runId };
      },
      async findStep() {
        return null;
      },
      async outcome() {
        return { status: "running" as const, done: false, envelope: null };
      },
      async cancel() {},
    });
    return { out, requests, runId };
  }

  /** A proposal item whose newest Spec plans two pull requests. */
  async function splitItem(f: PlannedFixture): Promise<string> {
    const id = await proposalItem(f);
    const planned = TABLE.slice(0, 2);
    await admin.query(
      `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'In parts.', encode(sha256(convert_to('In parts.', 'UTF8')), 'hex'), 'system', $3::jsonb)`,
      [f.t.accountId, id, JSON.stringify({ planned_prs: planned })],
    );
    return id;
  }
  const nothingMade = async (id: string) =>
    expect((await admin.query(
      "SELECT 'child' AS what FROM work_items WHERE parent_id = $1 UNION ALL SELECT 'approval' FROM work_item_approvals WHERE work_item_id = $1 UNION ALL SELECT 'limit' FROM work_items WHERE id = $1 AND envelope_id IS NOT NULL UNION ALL SELECT 'request' FROM run_action_requests WHERE target_id = $1",
      [id],
    )).rows).toEqual([]);

  it("an item with no issue whose Spec plans several parts is not approved: 409, and no parts, approval, limit or request", async () => {
    const f = await account();
    const id = await splitItem(f);
    const res = await approveByRoute(f, id);
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([409, "not_approvable"]);
    await nothingMade(id);
  });

  it("the Spec-build dial makes no parts for it either", async () => {
    const f = await account();
    const id = await splitItem(f);
    await admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'approve_spec_build', 'act', 'balanced', 1, $3)", [f.t.accountId, f.t.repoId, f.t.userId]);
    expect(await makeSplitChildrenByDial(writerPool, { accountId: f.t.accountId, userId: f.t.userId, workItemId: id })).toEqual({ skip: "no_issue" });
    await nothingMade(id);
  });

  it("is built on fx/<work item id>-g1, gets its pull request from that branch, takes a fix round on it, merges and ends", async () => {
    const f = await account();
    const id = await proposalItem(f);
    const branch = `fx/${id}-g1`;
    // The person's Approve on the card, then the worker performing it: the build starts from there.
    expect((await approveByRoute(f, id)).status).toBe(202);
    const approved = await performFiled(id);
    expect(approved.outcome).toEqual({ work_item_id: id, advance: "started" });
    expect(approved.started.map((s) => s.workItemId)).toEqual([id]);
    expect(approved.loaded).toMatchObject({ ghNumber: null, branch, stage: "spec_ready" });
    const built = await build(f, id);
    expect(built.out).toMatchObject({ status: "started", branch });
    expect(built.requests[0]!.prompt).toContain(branch);
    expect(built.requests[0]!.prompt).not.toMatch(/issue #|#null|#undefined|\b(?:Closes|Fixes|Resolves) #/i);
    await writeRunStatus(writerPool, { accountId: f.t.accountId, runId: built.runId, from: "running", to: "succeeded", result: { sessionId: "cc-session-1", envelope: { summary: "built" } } });

    // The opened delivery binds the number to the run that recorded the branch.
    await deliver(f, branch, "opened");
    const bound = (await admin.query<{ n: string; b: string }>("SELECT payload->>'prNumber' AS n, payload->>'branch' AS b FROM run_events WHERE run_id = $1 AND kind = 'child.binding_pr'", [built.runId])).rows;
    expect(bound).toEqual([{ n: String(PR), b: branch }]);

    // The reviews: the item's own branch and no issue number. Its discussion names the tier.
    const loaded = await loadReviewContext(writerPool, f.t.accountId, id);
    expect(loaded).toMatchObject({ ok: true, ctx: { issue: null, branch, tier: "bug" } });
    if (!loaded.ok) throw new Error(loaded.reason);
    const prompt = assembleReviewPrompt({ role: "code-reviewer", owner: "acme", name: "widgets", issue: loaded.ctx.issue, pr: PR, headSha: HEAD, baseRef: "main", branch, version: 1, spec: "Do the thing." }).prompt;
    expect(prompt).toContain(branch);
    expect(prompt).not.toMatch(/issue #|#null|#undefined|fx\/issue-/i);

    const asked: string[] = [];
    const heads: FixRoundHeadPorts = {
      publicHead: async () => "d".repeat(40),
      privateHead: async ({ branch: b }) => (asked.push(`head ${b}`), HEAD),
      syncBase: async ({ branch: b, prNumber }) => (asked.push(`sync ${b}#${prNumber}`), { kind: "up_to_date", baseSha: BASE, baseRef: "main", stacked: false }),
    };
    const resumed: StartAgentRunInput[] = [];
    const starter: RunStarter = {
      async start(input) {
        resumed.push(input);
        const { id: runId } = await insertAgentRun(writerPool, {
          id: randomUUID(), accountId: input.accountId, workItemId: input.workItemId, parentRunId: input.parentRunId, specParentRunId: input.parentRunId ?? null, role: "executor", runtime: "production",
          executionMode: "sandbox", dispatchRepoId: input.repoId, dispatchPrNumber: input.pr ?? null, idempotency: input.idempotency, inCreateTransaction: input.inCreateTransaction,
        });
        await writeRunStatus(writerPool, { accountId: input.accountId, runId, from: "pending", to: "running" });
        return { runId };
      },
    };
    const review: AdvanceReviewDeps = { load: vi.fn(), recordRound: vi.fn(), resume: async () => { throw new Error("a fix round never resumes a session"); }, mergeGate: vi.fn() } as never;
    const registry = { sandbox: {} } as unknown as ExecutionTargetRegistry;
    const deps: AdvanceModuleDeps = { starter, resolveRunSeat: vi.fn(async () => SEAT), startAdvance: async () => undefined, triage: null, registry, review, fixHeads: heads };
    const module = createAdvanceModule(writerPool, deps);
    const who = { accountId: f.t.accountId, userId: f.t.userId, workItemId: id, haltEpoch: 0 };
    if ((await stageOf(id)) !== "pr_opened") await module.advancePrFound(who, PR);
    expect(await stageOf(id)).toBe("pr_opened");

    const fixText = assembleFixPrompt({ owner: "acme", name: "widgets", issue: null, branch, pr: PR, headSha: HEAD, version: 1, spec: "Do the thing.", findings: [{ role: "code-reviewer", verdict: "needs-fix", findings: ["src/a.ts:3 - off by one"], summary: "one problem" }] }).prompt;
    expect(fixText).toContain(branch);
    expect(fixText).not.toMatch(/issue #|#null|#undefined|fx\/issue-/i);
    const fix = await module.advanceStartFix(who, { issue: null, headSha: HEAD, prompt: "fix it", round: 1, actionId: randomUUID(), reviewer: "code", failingRunId: randomUUID(), pr: { number: PR, branch } });
    expect(fix).toMatchObject({ ok: true });
    expect(asked).toEqual([`head ${branch}`, `sync ${branch}#${PR}`]);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.pr).toBeGreaterThan(0);
    await writeRunStatus(writerPool, { accountId: f.t.accountId, runId: (fix as { runId: string }).runId, from: "running", to: "succeeded", result: { sessionId: "cc-session-2", envelope: { summary: "fixed" } } });

    await deliver(f, branch, "synchronize");
    await deliver(f, branch, "closed");
    expect(["merged", "closed"]).toContain(await stageOf(id));
    // Nothing was made up for the customer's repository: the item still has no issue.
    expect((await admin.query("SELECT gh_number FROM work_items WHERE id = $1", [id])).rows[0]).toEqual({ gh_number: null });
  });

  it("another branch of the same shape, and another item's pull request, move nothing", async () => {
    const f = await account();
    const id = await proposalItem(f);
    const built = await build(f, id);
    await writeRunStatus(writerPool, { accountId: f.t.accountId, runId: built.runId, from: "running", to: "succeeded", result: { envelope: {} } });
    const before = await stageOf(id);
    // Only the item's own name (or the run's) can be recorded: never another item's of the same shape, and not this shape for an item that has an issue.
    const record = (run: string, branch: string) => withTenant(writerPool, f.t.accountId, (c) => recordChildBranch(c, f.t.accountId, run, branch));
    await expect(record(built.runId, `fx/${randomUUID()}-g1`)).rejects.toThrow("not a child branch");
    const numbered = await account();
    const other = await proposalItem(numbered, 88);
    const otherRun = await build(numbered, other);
    await expect(withTenant(writerPool, numbered.t.accountId, (c) => recordChildBranch(c, numbered.t.accountId, otherRun.runId, `fx/${other}-g1`))).rejects.toThrow("not a child branch");
    await deliver(f, `fx/${randomUUID()}-g1`, "closed");
    expect(await stageOf(id)).toBe(before);
    // The number is set once: a second pull request on the item's branch is not the item's.
    await deliver(f, `fx/${id}-g1`, "opened");
    await deliver(f, `fx/${id}-g1`, "closed", PR + 1);
    expect(await stageOf(id)).not.toBe("merged");
  });

  /** A press of one of the card's own buttons, through the real route. */
  async function press(f: PlannedFixture, itemId: string, action: string, body?: unknown): Promise<Response> {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: f.t.accountId, userId: f.t.userId })}`, ...(body === undefined ? {} : { "content-type": "application/json" }) });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${itemId}/${action}`, { method: "POST", headers: h, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), appPool, opsPool, ROUTES);
  }
  const at = async (id: string, stage: string) => void (await admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [id, stage]));

  it.each([
    ["request-changes", "pr_opened", { note: "say it shorter" }, "advance_work_item"],
    ["respec", "spec_ready", undefined, "respec_work_item"],
    ["back-to-discussion", "needs_human", undefined, "advance_work_item"],
  ] as const)("%s works on an item with no issue: 202, and the worker performs it with no number", async (action, stage, body, kind) => {
    const f = await account();
    const id = await proposalItem(f);
    await at(id, stage);
    // Only a feature or a critical item has a panel to go back to.
    if (action === "back-to-discussion") await admin.query("UPDATE discussions SET kind = 'feature' WHERE root_work_item_id = $1", [id]);
    const res = await press(f, id, action, body);
    expect([res.status, await res.clone().text()]).toEqual([202, expect.any(String)]);
    const performed = await performFiled(id, kind);
    expect(performed.outcome).toEqual({ work_item_id: id, advance: "started" });
    expect(performed.loaded).toMatchObject({ ghNumber: null });
  });

  it("treat-as-feature works on an item with no issue", async () => {
    const f = await account();
    const id = await proposalItem(f);
    await admin.query("UPDATE discussions SET kind = 'project' WHERE root_work_item_id = $1", [id]);
    await at(id, "discussing");
    expect((await press(f, id, "treat-as-feature")).status).toBe(202);
    expect((await performFiled(id)).outcome).toEqual({ work_item_id: id, advance: "started" });
  });

  it("an item with no issue that no proposal made is still not moved: 409", async () => {
    const f = await account();
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'bug', 'internal')`, [id, f.t.accountId, f.t.repoId]);
    await atSpecReady(f, id);
    await at(id, "needs_human");
    expect((await press(f, id, "back-to-discussion")).status).toBe(409);
  });

  it("an item with an issue records no branch binding and is built on fx/issue-<n>, as before", async () => {
    const f = await account();
    const id = await proposalItem(f, 77);
    const built = await build(f, id);
    expect(built.out).toMatchObject({ status: "started", branch: "fx/issue-77" });
    expect(built.requests[0]!.pr).toBe(77);
    expect(built.requests[0]!.prompt).toContain("fx/issue-77");
    expect((await admin.query("SELECT 1 FROM run_events WHERE run_id = $1 AND kind = 'child.binding'", [built.runId])).rows).toEqual([]);
  });
});

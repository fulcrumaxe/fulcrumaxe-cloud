import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitHubHttp } from "../../pipeline/src/build/githubMergePort.js";
import { createPool } from "@fx/db/src/pool.js";
import { requestChanges } from "@fx/core/src/work-items/operatorMoves.js";
import { readMergeHoldSentence } from "@fx/core/src/work-items/mergeHold.js";
import { pressedHash } from "@fx/core/src/runActions/press.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { createRunActionFacade, STOP_MAY_MERGE_NOTICE, STOP_MERGED_NOTICE } from "../src/runActions.js";
import { createRunnerPlaneMergeStore } from "../src/runnerPlaneMerge.js";
import { lockMergeDecision } from "@fx/core/src/work-items/personObjection.js";
import { pairingDigest } from "@fx/core/src/repos/planePushRecord.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { runMergeGateForItem } from "../../pipeline/src/review/mergeGateRun.js";
import { readPublicPullRequest } from "../../pipeline/src/review/publicPullRequest.js";
import { discussingItem } from "../../pipeline/test/plan/helpers/panelFixtures.js";
import { seedAccount, seedRepo } from "../../pipeline/test/build/helpers/seed.js";
import { fakeGitHubRest, freshRepo } from "../../pipeline/test/review/helpers/fakeGitHubRest.js";

/**
 * [pg] A person's Request changes against the merge itself: the version they objected to is never merged, and a press that comes after the merge call is told so.
 * The real merge gate over a fake GitHub repository.
 */
const BOT_LOGIN = "fulcrumaxe-app[bot]";
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const file = { filename: "src/ui/button.tsx", status: "modified", sha: "f".repeat(40), patch: "@@ -1 +1 @@\n+x", changes: 1 };
const green = [{ name: "build", status: "completed", conclusion: "success" }];

describe("a person's Request changes and the merge [pg]", () => {
  const h = {} as { adminPool: Pool; admin: PoolClient; runWriterPool: Pool; appUserPool: Pool };
  beforeAll(async () => {
    h.adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    h.admin = await h.adminPool.connect();
    h.runWriterPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    h.appUserPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    h.admin.release();
    await h.adminPool.end();
    await h.runWriterPool.end();
    await h.appUserPool.end();
  });

  async function world() {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const userId = randomUUID();
    await seedAccount(h.admin, accountId);
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')", [accountId, userId]);
    await seedRepo(h.admin, accountId, repoId);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = '{\"autoMerge\": true}' WHERE id = $1", [repoId]);
    const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
    await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'review_passed', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
    const body = "1. The footer shows the year.";
    await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3::text, 'UTF8')), 'hex'), 'system', '{\"acceptance_files\":[\"*\",\"src/**\"]}')", [accountId, workItemId, body]);
    const repo = freshRepo({ headSha: HEAD, checks: { [HEAD]: green, [NEXT]: green }, requiredContexts: ["build"], files: [file], authorLogin: BOT_LOGIN });
    repo.mergeQueue = { exists: false, mutations: [] };
    repo.rulesetRules = [];
    const w = { accountId, userId, workItemId, repo };
    await passed(w, HEAD);
    // The head the item's facts carry, as a push delivery records it.
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key, head_sha, pr_number) VALUES ($1, $2, 'pr_head_pushed', 'synchronize', 'push:first', $3, $4)", [accountId, workItemId, HEAD, repo.prNumber]);
    return w;
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function passed(w: { accountId: string; workItemId: string }, head: string): Promise<void> {
    for (const role of ["code-reviewer", "acceptance-tester"]) {
      await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'production', 'succeeded', '{\"verdict\":\"pass\"}', $4)", [w.accountId, w.workItemId, role, head]);
    }
  }

  const press = (w: World, note = "use the short year") =>
    requestChanges({ pool: h.appUserPool, principal: { accountId: w.accountId, userId: w.userId, role: "owner" }, idempotencyKey: null }, w.workItemId, note);
  const notes = async (w: World) => (await h.admin.query<{ status: string }>("SELECT status FROM work_item_corrections WHERE work_item_id = $1", [w.workItemId])).rows.map((r) => r.status);
  const merges = (w: World) => w.repo.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/merge")).length;
  /** The fix run takes the note, as the executor's start does. */
  const taken = (w: World) => h.admin.query("UPDATE work_item_corrections SET status = 'applied', applied_at = now() WHERE work_item_id = $1", [w.workItemId]);

  async function gate(w: World, http: GitHubHttp = fakeGitHubRest(w.repo), pool: Pool = h.runWriterPool) {
    await h.admin.query("DELETE FROM repo_merge_leases WHERE account_id = $1", [w.accountId]);
    const out = await runMergeGateForItem(
      { pool,repoVisibility: async () => "private" as const, authorTrust: { botLogins: async () => [BOT_LOGIN], allowlist: () => null }, http },
      { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.repo.prNumber },
    );
    return [out.outcome, "reasons" in out ? out.reasons : []];
  }

  /** The fake repository, with `before` run once when the gate first makes a matching request. */
  function on(w: World, match: (method: string, path: string) => boolean, before: () => Promise<void>): GitHubHttp {
    const real = fakeGitHubRest(w.repo);
    let done = false;
    return {
      async request(req) {
        if (!done && match(req.method, req.path)) {
          done = true;
          await before();
        }
        return real.request(req);
      },
    };
  }

  it("the version objected to is not merged, before or after the fix run takes the note", async () => {
    const w = await world();
    await press(w);
    expect(await gate(w)).toEqual(["ready_human_merges", ["change_request_not_taken"]]);
    await taken(w);
    expect(await gate(w)).toEqual(["ready_human_merges", ["changes_requested_by_person"]]);
    expect(merges(w)).toBe(0);
  });

  it("a Request changes accepted before a Stop still holds the version after the item is taken up again", async () => {
    const w = await world();
    await press(w);
    expect(await stop(w)).toMatchObject({ result: "done", outcome: { halted: true } });
    // "Continue the review": the halt is lifted and the item is back at a stage the merge gate reads.
    await h.admin.query("UPDATE work_items SET halted_at = NULL, halt_action_id = NULL, stage = 'review_passed' WHERE id = $1", [w.workItemId]);
    expect(await gate(w)).toEqual(["ready_human_merges", ["change_request_not_taken"]]);
    expect(merges(w)).toBe(0);
  });

  it("the new version merges", async () => {
    const w = await world();
    await press(w);
    await taken(w);
    w.repo.headSha = NEXT;
    await passed(w, NEXT);
    expect(await gate(w)).toEqual(["merged", []]);
  });

  it("a new head does not merge while no fix run has taken the note", async () => {
    const w = await world();
    await press(w);
    w.repo.headSha = NEXT;
    await passed(w, NEXT);
    expect(await gate(w)).toEqual(["ready_human_merges", ["change_request_not_taken"]]);
    expect(merges(w)).toBe(0);
  });

  /** GitHub merges, and its answer is lost: a 5xx, or a broken connection. `unreadable`: the read that follows fails too. */
  function lost(w: World, how: "5xx" | "broken", during: () => void, unreadable = false): GitHubHttp {
    const real = fakeGitHubRest(w.repo);
    let gone = false;
    return {
      async request(req) {
        if (gone && unreadable) return { status: 500, body: {} };
        if (req.method !== "PUT" || !req.path.endsWith("/merge")) return real.request(req);
        during();
        await new Promise((done) => setTimeout(done, 300));
        await real.request(req);
        gone = true;
        if (how === "broken") throw new Error("socket hang up");
        return { status: 502, body: {} };
      },
    };
  }

  it.each(["5xx", "broken"] as const)("GitHub merged and the answer was lost (%s): the waiting Request changes is told, not accepted", async (how) => {
    const w = await world();
    let second: Promise<unknown> = Promise.resolve();
    const http = lost(w, how, () => void (second = press(w).then(() => "accepted", (err: Error) => err.name)));
    await gate(w, http).catch(() => undefined);
    expect(await second).toBe("AlreadyMergedError");
    expect(await notes(w)).toEqual([]);
  });

  it.each(["5xx", "broken"] as const)("the answer was lost (%s) and GitHub cannot be read: the press is not accepted while the call may have merged", async (how) => {
    const w = await world();
    await gate(w, lost(w, how, () => undefined, true)).catch(() => undefined);
    await expect(press(w)).rejects.toMatchObject({ name: "MergeUnderWayError" });
    expect(await notes(w)).toEqual([]);
  }, 30_000);

  it("more gates at once than the pool has connections all finish", async () => {
    const worlds = [];
    for (let i = 0; i < 12; i += 1) worlds.push(await world());
    const pool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!, { max: 3 });
    try {
      const all = Promise.all(worlds.map((w) => gate(w, fakeGitHubRest(w.repo), pool)));
      const stuck = new Promise((done) => setTimeout(() => done("stuck"), 25_000));
      expect(await Promise.race([all, stuck])).toEqual(worlds.map(() => ["merged", []]));
    } finally {
      // Not awaited: a pool whose connections wait on each other never ends.
      void pool.end();
    }
  }, 60_000);

  /** Holds the item's merge lock on a connection of the test's own. */
  async function locked<T>(w: World, work: () => Promise<T>): Promise<T> {
    const client = await h.adminPool.connect();
    try {
      await client.query("BEGIN");
      await lockMergeDecision(client, w.accountId, w.workItemId);
      return await work();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  it("a lock that is not got in time merges nothing, and the next ask merges", async () => {
    const w = await world();
    await locked(w, async () => expect(await gate(w)).toEqual(["ready_human_merges", ["item_busy"]]));
    expect(merges(w)).toBe(0);
    expect(await gate(w)).toEqual(["merged", []]);
  }, 60_000);

  it("a press that does not get the lock in time is refused, and a Stop goes through with its warning", async () => {
    const w = await world();
    await locked(w, async () => {
      await expect(press(w)).rejects.toMatchObject({ name: "MergeUnderWayError" });
      expect(await stop(w)).toMatchObject({ result: "done", outcome: { halted: true, may_still_merge: true, notice: STOP_MAY_MERGE_NOTICE } });
    });
    expect(await notes(w)).toEqual([]);
  }, 60_000);

  it("a merge of an earlier version switches off neither Request changes nor Stop", async () => {
    const w = await world();
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key, head_sha) VALUES ($1, $2, 'platform_check', 'merge_made', $3, $4)", [w.accountId, w.workItemId, `mergemade:${HEAD}`, HEAD]);
    w.repo.headSha = NEXT;
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key, head_sha, pr_number) VALUES ($1, $2, 'pr_head_pushed', 'synchronize', 'push:next', $3, $4)", [w.accountId, w.workItemId, NEXT, w.repo.prNumber]);
    await passed(w, NEXT);
    await press(w);
    expect(await gate(w)).toEqual(["ready_human_merges", ["change_request_not_taken"]]);
    expect(await stop(w)).not.toMatchObject({ outcome: { already_merged: true } });
  });

  it("while the runner's own queue entry holds the version, Request changes is refused and nothing is written; a Stop says it may merge", async () => {
    const w = await world();
    await h.admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE account_id = $1", [w.accountId]);
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key, head_sha, pr_number) VALUES ($1, $2, 'merge_enqueued', 'queue', 'queued:first', $3, $4)", [w.accountId, w.workItemId, HEAD, w.repo.prNumber]);
    await expect(press(w)).rejects.toMatchObject({ name: "QueuedByRunnerError" });
    expect(await notes(w)).toEqual([]);
    expect(await stop(w)).toMatchObject({ result: "done", outcome: { may_still_merge: true } });
  });

  /** An order a runner of the account's own has claimed, and authorized when asked. */
  async function claimed(w: World) {
    const runnerId = await insertRunner(h.admin, w.accountId, w.userId);
    await h.admin.query("UPDATE runners SET allowed_repo_ids = (SELECT array_agg(repo_id) FROM work_items WHERE id = $2) WHERE id = $1", [runnerId, w.workItemId]);
    await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, ARRAY['plane_merge_v1'])", [runnerId, w.accountId]);
    await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) SELECT repo_id, account_id, 'acme/widgets-public', ARRAY['docs/ops/'] FROM work_items WHERE id = $1", [w.workItemId]);
    const digest = pairingDigest({ codeRepo: "acme/widgets-public", overlayGlobs: ["docs/ops/"], identifierRulesPath: null, planDataRulesPath: null });
    await h.admin.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
       SELECT account_id, id, repo_id, 'acme/widgets-public', $2, 'pr_opened', $3, $3, 12, 'https://github.com/acme/widgets-public/pull/12', $4 FROM work_items WHERE id = $1`,
      [w.workItemId, digest, "c".repeat(40), HEAD],
    );
    const store = createRunnerPlaneMergeStore(h.runWriterPool);
    const placed = await store.placeOrder({ accountId: w.accountId, workItemId: w.workItemId, expectedPublicHead: "c".repeat(40), reviewedHead: HEAD });
    expect(placed.kind).toBe("placed");
    const got = await store.claimNext({ accountId: w.accountId, runnerId });
    if (got.kind !== "claimed") throw new Error(`not claimed: ${got.kind}`);
    const lease = { accountId: w.accountId, runnerId, orderId: got.order.id, leaseGeneration: got.order.leaseGeneration };
    return { store, lease };
  }

  it("an order claimed before a Stop is not authorized after it", async () => {
    const w = await world();
    const { store, lease } = await claimed(w);
    await stop(w);
    expect(await store.authorize(lease)).toMatchObject({ kind: "fenced" });
  });

  it("a Stop after the order was authorized goes through and says the version may still be merged", async () => {
    const w = await world();
    const { store, lease } = await claimed(w);
    expect(await store.authorize(lease)).toMatchObject({ kind: "authorized" });
    expect(await stop(w)).toMatchObject({ result: "done", outcome: { halted: true, may_still_merge: true, notice: STOP_MAY_MERGE_NOTICE } });
  });

  it("a paired change: the public head objected to is not merged", async () => {
    const w = await world();
    const pubHead = "c".repeat(40);
    const pub = freshRepo({ owner: "acme", name: "widgets-public", prNumber: 12, isPublic: true, authorLogin: BOT_LOGIN, headSha: pubHead, checks: { [pubHead]: green }, requiredContexts: ["build"], files: [file] });
    pub.mergeQueue = { exists: false, mutations: [] };
    pub.rulesetRules = [];
    await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) SELECT repo_id, account_id, 'acme/widgets-public', ARRAY['.autonomous-team/**'] FROM work_items WHERE id = $1", [w.workItemId]);
    await h.admin.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
       SELECT account_id, id, repo_id, 'acme/widgets-public', $2, 'pr_opened', $3, $3, 12, 'https://github.com/acme/widgets-public/pull/12', $4 FROM work_items WHERE id = $1`,
      [w.workItemId, "a".repeat(64), pubHead, HEAD],
    );
    await press(w);
    await taken(w);
    await h.admin.query("DELETE FROM repo_merge_leases WHERE account_id = $1", [w.accountId]);
    const out = await runMergeGateForItem(
      { pool: h.runWriterPool, repoVisibility: async () => "private" as const, authorTrust: { botLogins: async () => [BOT_LOGIN], allowlist: () => null }, http: fakeGitHubRest(w.repo),
        publicPlane: { open: async () => fakeGitHubRest(pub), read: readPublicPullRequest(h.runWriterPool) } },
      { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.repo.prNumber },
    );
    expect(out).toMatchObject({ outcome: "ready_human_merges", reasons: expect.arrayContaining(["changes_requested_by_person"]) });
    expect(pub.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/merge"))).toEqual([]);
  });

  /** Stop, as a person presses it and the app carries it out. */
  async function stop(w: World): Promise<unknown> {
    const row = await withTenant(h.appUserPool, w.accountId, w.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request('cancel_work_item', $1, $3, $2)", [w.workItemId, "h".repeat(64), `session:${randomUUID()}`])).rows[0]);
    const facade = createRunActionFacade(h.runWriterPool, {} as never);
    await facade.claimRunAction(row.action_id, 600);
    return facade.performCancelWorkItem(row.action_id);
  }

  it("a stop that arrives after the merge call waits for it and is told the change is already merged", async () => {
    const w = await world();
    let second: Promise<unknown> = Promise.resolve();
    let settled = false;
    const http = on(w, (m, p) => m === "PUT" && p.endsWith("/merge"), async () => {
      second = stop(w);
      void second.then(() => (settled = true));
      await new Promise((done) => setTimeout(done, 300));
      expect(settled).toBe(false);
    });
    expect(await gate(w, http)).toEqual(["merged", []]);
    expect(await second).toMatchObject({ result: "done", outcome: { halted: true, already_merged: true, notice: STOP_MERGED_NOTICE } });
  });

  const stageIs = (w: World, stage: string) => h.admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [w.workItemId, stage]);

  it.each(["discussing", "needs_human"])("an item at %s is not merged by the platform", async (stage) => {
    const w = await world();
    if (stage === "needs_human") await h.admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'needs_human', now(), 'control_plane', 'test:parked')", [w.accountId, w.workItemId]);
    await stageIs(w, stage);
    expect(await gate(w)).toEqual(["ready_human_merges", ["item_sent_back"]]);
    expect(merges(w)).toBe(0);
  });

  it("a stopped item whose stage was not parked is not merged by the platform", async () => {
    const w = await world();
    await h.admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [w.workItemId]);
    expect(await gate(w)).toEqual(["ready_human_merges", ["item_sent_back"]]);
    expect(merges(w)).toBe(0);
  });

  it("at needs_human a person's own press lets it merge", async () => {
    const w = await world();
    await h.admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'needs_human', now(), 'control_plane', 'test:parked')", [w.accountId, w.workItemId]);
    await stageIs(w, "needs_human");
    await withTenant(h.appUserPool, w.accountId, w.userId, undefined, (c) => c.query("SELECT * FROM run_action_request('advance_work_item', $1, $3, $2)", [w.workItemId, pressedHash("b".repeat(64)), `session:${randomUUID()}`]));
    expect(await gate(w)).toEqual(["merged", []]);
  });

  it("while a runner holds the order to merge, Request changes is refused and nothing is written", async () => {
    const w = await world();
    await order(w, "now() + interval '20 minutes'");
    await expect(press(w)).rejects.toMatchObject({ name: "MergeUnderWayError" });
    expect(await notes(w)).toEqual([]);
  });

  it("once the order has run out the press is accepted", async () => {
    const w = await world();
    await order(w, "now() - interval '1 minute'");
    await press(w);
    expect(await notes(w)).toEqual(["accepted"]);
  });

  async function order(w: World, deadline: string): Promise<void> {
    const push = randomUUID();
    await h.admin.query(
      `INSERT INTO plane_pushes (id, account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
       SELECT $5, account_id, id, repo_id, 'acme/widgets-public', $2, 'pr_opened', $3, $3, 12, 'https://github.com/acme/widgets-public/pull/12', $4 FROM work_items WHERE id = $1`,
      [w.workItemId, "a".repeat(64), "c".repeat(40), HEAD, push],
    );
    await h.admin.query(
      `INSERT INTO plane_merge_orders (account_id, work_item_id, plane_push_id, repo_id, code_repo, pr_number, expected_public_head, reviewed_head, pairing_digest, deadline_at)
       SELECT account_id, id, $2, repo_id, 'acme/widgets-public', 12, $3, $4, $5, ${deadline} FROM work_items WHERE id = $1`,
      [w.workItemId, push, "c".repeat(40), HEAD, "a".repeat(64)],
    );
  }

  it("an item merged without the change the person asked for says so", async () => {
    const w = await world();
    await press(w);
    await stageIs(w, "merged");
    const sentence = await withTenant(h.appUserPool, w.accountId, w.userId, undefined, (c) => readMergeHoldSentence(c, w.accountId, w.workItemId));
    expect(sentence).toMatch(/^Merged, and your request was not included/);
    await taken(w);
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key, head_sha, pr_number) VALUES ($1, $2, 'pr_head_pushed', 'synchronize', 'push:next', $3, $4)", [w.accountId, w.workItemId, NEXT, w.repo.prNumber]);
    expect(await withTenant(h.appUserPool, w.accountId, w.userId, undefined, (c) => readMergeHoldSentence(c, w.accountId, w.workItemId))).toBeNull();
  });

  it("a press that arrives while the gate is still checking wins", async () => {
    const w = await world();
    const http = on(w, (m, p) => m === "GET" && p.endsWith("/files"), async () => void (await press(w)));
    expect(await gate(w, http)).toEqual(["ready_human_merges", ["change_request_not_taken"]]);
    expect(merges(w)).toBe(0);
  });

  it("a press that arrives after the merge call is told the change is already merged", async () => {
    const w = await world();
    let second: Promise<unknown> = Promise.resolve();
    let settled = false;
    const http = on(w, (m, p) => m === "PUT" && p.endsWith("/merge"), async () => {
      second = press(w).then(
        () => "accepted",
        (err: Error) => err.name,
      );
      void second.then(() => (settled = true));
      await new Promise((done) => setTimeout(done, 300));
      // It waits for the merge call's answer.
      expect(settled).toBe(false);
    });
    expect(await gate(w, http)).toEqual(["merged", []]);
    expect(await second).toBe("AlreadyMergedError");
    expect(await notes(w)).toEqual([]);
  });
});

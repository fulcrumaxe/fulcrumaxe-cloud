import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGitHubMergeGatePort, type GitHubHttp, type GitHubHttpRequest } from "@fx/pipeline";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, DISABLE_AUTO_MERGE_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, MERGE_ARM_READ_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "@fx/github";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { recordDriverEvent, type DriverEventInput } from "@fx/core/src/work-items/driverEvents.js";
import { MERGE_HOLD_SENTENCE, readMergeHoldSentence } from "@fx/core/src/work-items/mergeHold.js";
import { settlePartClaims } from "@fx/core/src/work-items/partContext.js";
import { buildWorker } from "../src/compositionRoot.js";
import { disarmHeld, heldArms, type OpenDisarmGitHub } from "../src/holdDisarm.js";

/** [pg] A merge armed for one part of a split change, before the part it left something to merged. The rows are real; GitHub is a fake behind the real port. */
const HEAD = "a".repeat(40);
const PR = 7;
const ENTRY = "MQE_ours";
const BOT = { __typename: "Bot", id: "BOT_ours1234", login: "fx-app" };

describe("taking back an armed merge for what was left between parts [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let f: PlannedFixture;
  let api: string;
  let gh: { auto: boolean; entry: string | null; merged: boolean; calls: string[]; take: "ok" | "refused" | "under_way" | "merged_meanwhile" };
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool]) await p.end();
  });

  const fact = (itemId: string, e: Partial<DriverEventInput> & Pick<DriverEventInput, "kind" | "dedupeKey">) =>
    withTenant(writerPool, f.t.accountId, (c) => recordDriverEvent(c, f.t.accountId, { workItemId: itemId, headSha: HEAD, prNumber: PR, ...e }));

  beforeEach(async () => {
    f = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null });
    api = f.kids.api!;
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1 AND status IN ('pending', 'running')", [f.t.accountId]);
    await admin.query("UPDATE repos SET settings = '{\"autoMerge\": true}'::jsonb WHERE id = $1", [f.t.repoId]);
    await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [api]);
    gh = { auto: false, entry: ENTRY, merged: false, calls: [], take: "ok" };
    await leaves(api, "ui");
    await fact(api, { kind: "merge_enqueued", dedupeKey: `enqueued:${HEAD}`, code: "queue", queueEntryId: ENTRY });
  });

  /** A tester run of the part that leaves criterion 2 to another, as a review records it. */
  async function leaves(itemId: string, to: string): Promise<void> {
    const runId = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', $4::jsonb, $5)",
      [runId, f.t.accountId, itemId, JSON.stringify({ verdict: "pass", left_to_parts: [{ criterion: 2, part: to }] }), HEAD]);
    await withTenant(writerPool, f.t.accountId, (c) => settlePartClaims(c, f.t.accountId, { workItemId: itemId, runId, headSha: HEAD, prNumber: PR }));
  }
  const merge = async (itemId: string) => {
    await admin.query(
      `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref, merged_into_default) VALUES ($1, $2, 'pr_opened', 'merged', now(), 'webhook', $3, true)`,
      [f.t.accountId, itemId, randomUUID()]);
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [itemId]);
  };

  const http: GitHubHttp = {
    async request(req: GitHubHttpRequest) {
      if (req.path !== "/graphql") return { status: 200, body: { node_id: "PR_1", number: PR, state: "open", merged: gh.merged, draft: false, mergeable: true, mergeable_state: "clean", auto_merge: null, labels: [], head: { sha: HEAD }, base: { ref: "main", repo: { default_branch: "main", private: true } }, user: { login: "fx-app[bot]" } } };
      const { query } = req.body as { query: string };
      if (query === MERGE_ARM_READ_DOCUMENT) {
        gh.calls.push("read");
        return { status: 200, body: { data: { repository: { pullRequest: { id: "PR_1", state: gh.merged ? "MERGED" : "OPEN", merged: gh.merged, headRefOid: HEAD, autoMergeRequest: gh.auto ? { enabledBy: BOT } : null, mergeQueueEntry: gh.entry === null ? null : { id: gh.entry, enqueuer: BOT } } } } } };
      }
      if (query === DISABLE_AUTO_MERGE_DOCUMENT) {
        gh.calls.push("disable");
        gh.auto = false;
        return { status: 200, body: { data: { disablePullRequestAutoMerge: { clientMutationId: null } } } };
      }
      if (query === DEQUEUE_PULL_REQUEST_DOCUMENT) {
        gh.calls.push("dequeue");
        if (gh.take === "refused") return { status: 200, body: { errors: [{ type: "FORBIDDEN", message: "no" }] } };
        if (gh.take === "under_way") return { status: 200, body: { errors: [{ type: "UNPROCESSABLE", message: "This pull request is being merged and cannot be removed" }] } };
        if (gh.take === "merged_meanwhile") {
          gh.merged = true;
          return { status: 200, body: { errors: [{ type: "UNPROCESSABLE", message: "Pull request is not in the merge queue" }] } };
        }
        const id = gh.entry;
        gh.entry = null;
        return { status: 200, body: { data: { dequeuePullRequest: { mergeQueueEntry: { id } } } } };
      }
      throw new Error("unexpected document");
    },
  };
  const openGitHub: OpenDisarmGitHub = async () =>
    Object.assign(
      createGitHubMergeGatePort({
        http,
        resolveRepo: async () => ({ owner: "acme", name: "widgets" }),
        markReadyForHumanMerge: async () => undefined,
        mergeMethod: "squash",
        queueDocuments: { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT, armRead: MERGE_ARM_READ_DOCUMENT, disableAutoMerge: DISABLE_AUTO_MERGE_DOCUMENT },
      }),
      { appBot: async () => ({ id: BOT.id, login: BOT.login }) },
    );

  const disarm = () => disarmHeld({ pool: writerPool, openGitHub }, { accountId: f.t.accountId, workItemId: api });
  const found = async () => (await withTenant(writerPool, f.t.accountId, (c) => heldArms(c, f.t.accountId))).map((r) => r.workItemId);
  const card = () => withTenant(appPool, f.t.accountId, (c) => readMergeHoldSentence(c, f.t.accountId, api));
  const taken = async () => (await admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_dequeued' AND code = 'platform_hold'", [api])).rows.length;

  it("takes the queue entry back once the part it left something to has merged, and not merely because that part passed", async () => {
    expect(await found()).toEqual([]);
    await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [f.kids.ui]);
    expect(await found()).toEqual([]);
    expect(await disarm()).toBe("no_hold");
    await merge(f.kids.ui!);
    expect(await found()).toEqual([api]);
    expect(await disarm()).toBe("taken_back");
    expect(gh.entry).toBeNull();
    expect(await taken()).toBe(1);
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBackForParts);
    expect(await found()).toEqual([]);
  });

  // The wake is what apps/web/lib/gateReask.ts reads from the merged or closed pull request's delivery (tested there).
  it("is run by the delivery of the other part's pull request being merged or closed, and asks nothing of the gate", async () => {
    await merge(f.kids.ui!);
    const worker = await buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "fake-key", modelConnection: { get: async () => { throw new Error("not used"); } }, connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} } },
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => {} }),
      mergeArm: openGitHub,
    });
    expect(await worker.wakeMergeGate({ accountId: f.t.accountId, repoId: f.t.repoId, wake: { repoFullName: "acme/widgets", prNumbers: [PR + 1], headSha: HEAD, closed: true } })).toBe(0);
    expect(gh.entry).toBeNull();
    expect(await taken()).toBe(1);
  });

  // With a paired repository the merge happens in the public one, so its delivery arrives under that repository's row, not the private one that holds the item.
  it("is run by a delivery of the paired public repository for the item of the private one", async () => {
    await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])", [f.t.repoId, f.t.accountId]);
    const publicRepo = randomUUID();
    await admin.query(
      `INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name)
       SELECT $2, account_id, installation_id, $3, product, 'acme', 'widgets-public' FROM repos WHERE id = $1`,
      [f.t.repoId, publicRepo, Math.floor(Math.random() * 1e12)]);
    await merge(f.kids.ui!);
    const worker = await buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "fake-key", modelConnection: { get: async () => { throw new Error("not used"); } }, connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} } },
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => {} }),
      mergeArm: openGitHub,
    });
    expect(await worker.wakeMergeGate({ accountId: f.t.accountId, repoId: publicRepo, wake: { repoFullName: "Acme/Widgets-Public", prNumbers: [PR + 1], headSha: HEAD, closed: true } })).toBe(0);
    expect(gh.entry).toBeNull();
    expect(await taken()).toBe(1);
  });

  it("switches auto-merge off the same way", async () => {
    gh.entry = null;
    gh.auto = true;
    await fact(api, { kind: "merge_enqueued", dedupeKey: "auto", code: "auto_merge" });
    await merge(f.kids.ui!);
    expect(await disarm()).toBe("taken_back");
    expect(gh.auto).toBe(false);
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBackForParts);
  });

  it("takes both of two parts that came to leave something to each other", async () => {
    await leaves(f.kids.ui!, "api");
    expect(await found()).toEqual([api]);
    expect(await disarm()).toBe("taken_back");
  });

  it.each(["refused", "under_way"] as const)("does not say it was taken back where GitHub answers %s", async (take) => {
    gh.take = take;
    await merge(f.kids.ui!);
    expect(await disarm()).toBe("could_not");
    expect(gh.entry).toBe(ENTRY);
    expect(await taken()).toBe(0);
    // A refusal is final; "it is being merged" is asked again, and until then the card says it may still merge.
    expect(await card()).toBe(take === "refused" ? MERGE_HOLD_SENTENCE.couldNot : MERGE_HOLD_SENTENCE.takingBack);
  });

  it("does not say it was taken back where GitHub had merged it meanwhile", async () => {
    gh.take = "merged_meanwhile";
    await merge(f.kids.ui!);
    expect(await disarm()).toBe("merge_won");
    expect(await taken()).toBe(0);
    expect(await card()).not.toBe(MERGE_HOLD_SENTENCE.takenBackForParts);
  });
});

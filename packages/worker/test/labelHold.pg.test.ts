import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { createPool } from "@fx/db/src/pool.js";
import { listDriverEvents } from "@fx/core/src/work-items/driverEvents.js";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "../../github/src/mergeGateGraphql.js";
import { clearMergeQueueModeCache } from "../../pipeline/src/build/githubMergePort.js";
import { runMergeGateForItem } from "../../pipeline/src/review/mergeGateRun.js";
import { discussingItem } from "../../pipeline/test/plan/helpers/panelFixtures.js";
import { seedAccount, seedRepo } from "../../pipeline/test/build/helpers/seed.js";
import { fakeGitHubRest, freshRepo, type FakeRepoState } from "../../pipeline/test/review/helpers/fakeGitHubRest.js";
import { readPublicPullRequest } from "../../pipeline/src/review/publicPullRequest.js";
import { findGateReaskCandidates, reaskMergeGate } from "../src/gateReask.js";

/**
 * [pg] A person's `do-not-merge` or `wip` label holds the app's merge, and taking it off asks the gate again, as often as it is set and taken off. The real gate and
 * port over the fake GitHub, and the real re-ask; the only stand-in is the workflow starter.
 */
vi.mock("@fx/telemetry", async (original) => ({ ...(await original<typeof import("@fx/telemetry")>()), reportError: vi.fn() }));

const h = {} as { adminPool: Pool; admin: PoolClient; runWriterPool: Pool };
beforeAll(async () => {
  h.adminPool = createPool(process.env.WORKER_DATABASE_URL!);
  h.admin = await h.adminPool.connect();
  h.runWriterPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
});
afterAll(async () => {
  h.admin.release();
  await Promise.all([h.adminPool.end(), h.runWriterPool.end()]);
});
const HEAD = "a".repeat(40);
const QUEUE_DOCUMENTS = { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT };

async function world(repo: Partial<FakeRepoState> = {}) {
  const accountId = randomUUID();
  const repoId = randomUUID();
  const userId = randomUUID();
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
  await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')", [accountId, userId]);
  await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = '{\"autoMerge\": true}'::jsonb WHERE id = $1", [repoId]);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'review_passed', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
  const body = "1. The footer shows the year.";
  await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', $5::jsonb)", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex"), JSON.stringify({ tier: "small", routes_to: "executor" })]);
  // All three, so nothing but the label can stop the merge.
  for (const role of ["code-reviewer", "acceptance-tester", "security-reviewer"]) {
    await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'production', 'succeeded', '{\"verdict\": \"pass\"}'::jsonb, $4)", [accountId, workItemId, role, HEAD]);
  }
  // The person's start of the item: the approval the re-ask starts the workflow on.
  const approval = randomUUID();
  await h.admin.query(
    `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
     VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
    [approval, accountId, workItemId, `session:${userId}`, "h".repeat(64), JSON.stringify({ work_item_id: workItemId, advance: "started" })],
  );
  const gh = freshRepo({ headSha: HEAD, checks: { [HEAD]: [{ name: "ci", status: "completed", conclusion: "success" }] }, requiredContexts: ["ci"], ...repo });
  return { accountId, workItemId, gh };
}
type World = Awaited<ReturnType<typeof world>>;

const queueRepo = (): Partial<FakeRepoState> => ({ mergeQueue: { exists: true, mutations: [] }, rulesetRules: [{ type: "merge_queue", enforcement: "active" }] });
/** `between` runs once, after the gate's read of the pull request and before the call that merges or enqueues. */
const gate = (w: World, queue: boolean, between?: () => void) => {
  let ran = false;
  return runMergeGateForItem(
    {
      pool: h.runWriterPool,
      repoVisibility: async () => {
        if (!ran) {
          ran = true;
          between?.();
        }
        return "private" as const;
      },
      http: fakeGitHubRest(w.gh),
      ...(queue ? { queueDocuments: QUEUE_DOCUMENTS } : {}),
    },
    { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber },
  );
};
/** `labelLook`: the delivery of a label coming off; without it, what a commit status or a pushed head asks. */
const ask = (w: World, labelLook = true) => reaskMergeGate(h.runWriterPool, { startAdvance: async () => undefined, log: () => undefined }, { accountId: w.accountId, workItemId: w.workItemId, ...(labelLook ? { labelLook: true } : {}) });
const sent = (w: World) => [...w.gh.merges, ...(w.gh.mergeQueue?.mutations ?? [])];
const answers = async (w: World) => (await withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId))).filter((e) => e.kind === "merge_gate");

describe("a label holds the app's merge", () => {
  beforeEach(() => clearMergeQueueModeCache());

  it("many checks finishing on a held pull request do not run the gate each time: one look once the answer is a few minutes old; the label coming off is immediate", async () => {
    const w = await world();
    w.gh.labels = ["wip"];
    await gate(w, false);
    const look = (labelCheck: boolean) => reaskMergeGate(h.runWriterPool, { startAdvance: async () => undefined, log: () => undefined }, { accountId: w.accountId, workItemId: w.workItemId, labelLook: true, ...(labelCheck ? { labelCheck: true } : {}) });
    for (let check = 1; check <= 10; check++) expect(await look(true)).toEqual({ started: false, reason: "held_by_label" });
    await h.admin.query("UPDATE work_item_driver_events SET created_at = now() - interval '6 minutes' WHERE work_item_id = $1 AND kind = 'merge_gate'", [w.workItemId]);
    expect(await look(true)).toEqual({ started: true });
    expect(await look(true)).toEqual({ started: false, reason: "already_asked" });
    await gate(w, false);
    expect(await look(true)).toEqual({ started: false, reason: "held_by_label" });
    w.gh.labels = [];
    expect(await look(false)).toEqual({ started: true });
  });

  const PUB_HEAD = "c".repeat(40);
  const BOT = "fulcrumaxe-app[bot]";
  /** The item of `world` as a paired one: the public pull request is what merges and what carries our status. */
  async function paired() {
    const w = await world();
    w.gh.checks[HEAD] = [];
    w.gh.requiredContexts = [];
    const pub = freshRepo({ owner: "acme", name: "widgets-public", prNumber: 12, isPublic: true, authorLogin: BOT, headSha: PUB_HEAD, checks: { [PUB_HEAD]: [{ name: "ci", status: "completed", conclusion: "success" }] }, requiredContexts: ["ci"], files: w.gh.files });
    for (const r of [w.gh, pub]) {
      r.mergeQueue = { exists: false, mutations: [] };
      r.rulesetRules = [];
    }
    const repoId = (await h.admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [w.workItemId])).rows[0]!.repo_id;
    await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['.autonomous-team/**'])", [repoId, w.accountId]);
    await h.admin.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
       VALUES ($1, $2, $3, 'acme/widgets-public', $4, 'pr_opened', $5, $5, 12, 'https://github.com/acme/widgets-public/pull/12', $6)`,
      [w.accountId, w.workItemId, repoId, "a".repeat(64), PUB_HEAD, HEAD],
    );
    return { ...w, repoId, pub };
  }

  it.each([
    ["the gate's own run", {}],
    ["a held entry of the app's queue", { labelHeld: true as const }],
  ])("a paired item, %s under a label: our own status coming back starts nothing, and no unchanged status is written again", async (_name, over) => {
    const w = await paired();
    w.gh.labels = ["wip"];
    const gateRun = () =>
      runMergeGateForItem(
        {
          pool: h.runWriterPool,
          repoVisibility: async () => "private" as const,
          authorTrust: { botLogins: async () => [BOT], allowlist: () => null },
          queueDocuments: QUEUE_DOCUMENTS,
          http: fakeGitHubRest(w.gh),
          publicPlane: { open: async () => fakeGitHubRest(w.pub), read: readPublicPullRequest(h.runWriterPool) },
        },
        { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber, ...over },
      );
    let started = 0;
    const deliver = async (sha: string, labelLook: boolean) => {
      expect(await findGateReaskCandidates(h.runWriterPool, w, { repoFullName: "acme/widgets-public", prNumbers: [], headSha: sha })).toEqual([w.workItemId]);
      return (await reaskMergeGate(h.runWriterPool, { startAdvance: async () => void started++, log: () => undefined }, { accountId: w.accountId, workItemId: w.workItemId, ...(labelLook ? { labelLook: true } : {}) })).started;
    };
    expect(await gateRun()).toMatchObject({ reasons: ["label_hold"] });
    // Every status the app writes comes back as a delivery, and a start runs the gate, which could write again. Cut off, so that a loop fails and does not hang.
    for (let seen = 0; seen < w.pub.posts.length && seen < 6; seen++) if (await deliver(w.pub.posts[seen]!.sha, false)) await gateRun();
    await gateRun();
    expect([started, w.pub.posts.length]).toEqual([0, 1]);
    // A finished check run does ask, once: the run it starts writes nothing either.
    expect(await deliver(PUB_HEAD, true)).toBe(true);
    await gateRun();
    expect([started, w.pub.posts.length]).toEqual([1, 1]);
    // A later hold replaced our success on the commit: the earlier one no longer counts as on it, so it is written again.
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, head_sha) VALUES ($1, $2, 'review_status', $3, 'held_written', $4)", [w.accountId, w.workItemId, `held:${PUB_HEAD}:0`, HEAD]);
    await gateRun();
    expect(w.pub.posts.length).toBeGreaterThan(1);
    expect(w.pub.merges).toEqual([]);
  });

  describe.each([
    ["a repository the app merges", false],
    ["a repository behind GitHub's merge queue", true],
  ])("%s", (_name, queue) => {
    it.each(["do-not-merge", "wip", "WIP"])("%s: nothing is merged or enqueued while it is on, set before the gate ran or while it ran", async (label) => {
      const before = await world(queue ? queueRepo() : {});
      before.gh.labels = [label];
      expect(await gate(before, queue)).toMatchObject({ outcome: "ready_human_merges", reasons: ["label_hold"] });
      const during = await world(queue ? queueRepo() : {});
      expect(await gate(during, queue, () => void (during.gh.labels = [label]))).toMatchObject({ outcome: "ready_human_merges", reasons: ["label_hold"] });
      expect([...sent(before), ...sent(during)]).toEqual([]);
      expect((await answers(during)).at(-1)).toMatchObject({ reasons: ["label_hold"] });
    });

    it("set and taken off three times: each removal asks the gate again, once, and the last one lets it go", async () => {
      const w = await world(queue ? queueRepo() : {});
      for (let round = 1; round <= 3; round++) {
        w.gh.labels = ["do-not-merge", "bug"];
        expect((await gate(w, queue)).outcome, `round ${round}`).toBe("ready_human_merges");
        w.gh.labels = ["bug"];
        expect(await ask(w, false), `round ${round}`).toEqual({ started: false, reason: "held_by_label" });
        expect(await ask(w), `round ${round}`).toEqual({ started: true });
        expect(await ask(w), `round ${round}`).toEqual({ started: false, reason: "already_asked" });
      }
      expect(await answers(w)).toHaveLength(3);
      expect(sent(w)).toEqual([]);
      expect((await gate(w, queue)).outcome).toBe(queue ? "merge_enqueued" : "merged");
      expect(sent(w)).toHaveLength(1);
    });
  });
});

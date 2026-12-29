import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { applyMappedEvent, mapEvent, type GithubPullRequestPayload } from "@fx/github";
import type { GitHubHttp } from "../../pipeline/src/build/githubMergePort.js";
import { listStalledItems } from "@fx/core/src/work-items/stalled.js";
import { STACKED_MERGED_OFF_MAIN, STACKED_MERGED_OFF_MAIN_SENTENCE } from "@fx/core/src/work-items/stackedMerge.js";
import { runQueueTick } from "../../pipeline/src/mergeQueue/index.js";
import { runMergeGateForItem } from "../../pipeline/src/review/mergeGateRun.js";
import { seedAccount, seedRepo } from "../../pipeline/test/build/helpers/seed.js";
import { startQueueRepo, type QueueRepo } from "../../pipeline/test/mergeQueue/helpers/queueRepo.js";
import { discussingItem } from "../../pipeline/test/plan/helpers/panelFixtures.js";
import { fakeGitHubRest, freshRepo, type FakeRepoState } from "../../pipeline/test/review/helpers/fakeGitHubRest.js";
import { reconcileHolder } from "../src/prSlotReconcile.js";

/**
 * [pg] Which branch a queue merge landed on, in a repository with no public pair. The merge queue's tick runs with the merge gate's own answer (the gate as the app
 * calls it, over the strict fake GitHub); the delivery goes through the webhook's mapper; a lost delivery is left to the stale pull-request reconcile. Three answers
 * are kept apart: the default branch, another branch, and not known (the read after the merge failed), which records nothing and waits.
 * Not faked faithfully: the queue's own reads before the gate come from a second fake of the same pull request (same number and head), so the merge is seen only by
 * the gate's fake; a retarget between the gate's check and its merge call is a change of the base that fake reports, made as the merge request arrives.
 */
vi.mock("@fx/telemetry", async (original) => ({ ...(await original<typeof import("@fx/telemetry")>()), reportError: vi.fn() }));

const PR = 41;
const ISSUE = 7;
const BRANCH = "fx/issue-7";
const GH_REPO_ID = 9001;
let repos: QueueRepo[] = [];
afterEach(async () => {
  await Promise.all(repos.map((r) => r.close()));
  repos = [];
});

describe("the branch a queue merge landed on, without a public pair [pg]", { timeout: 90_000 }, () => {
  const db = {} as { adminPool: Pool; admin: PoolClient; runWriterPool: Pool; pureAppUserPool: Pool };
  beforeAll(async () => {
    db.adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    db.admin = await db.adminPool.connect();
    db.runWriterPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    db.pureAppUserPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    db.admin.release();
    await Promise.all([db.adminPool.end(), db.runWriterPool.end(), db.pureAppUserPool.end()]);
  });

  /** An item of its own, a stacked one, or a part of a split item. */
  type Kind = "plain" | "stacked" | "part";
  interface Shape {
    /** The base the gate's fake reports once the merge call arrives ("main" unless the pull request was retargeted). */
    landsOn?: string;
    /** The read of the pull request after the merge fails. */
    readFails?: boolean;
  }

  async function world(kind: Kind, shape: Shape = {}) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    const userId = randomUUID();
    await db.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
    await db.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')", [accountId, userId]);
    await db.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = '{\"autoMerge\": true}'::jsonb WHERE id = $1", [repoId]);
    const item = async (title: string): Promise<string> => (await discussingItem(db.runWriterPool, accountId, { title, body: "Show the year in the footer.", category: "feature", repoId })).workItemId;
    const workItemId = await item("Add a footer");
    const other = await item("What it builds on");
    await db.admin.query("UPDATE work_items SET stage = 'merged', repo_id = $2 WHERE id = $1", [other, repoId]);
    await db.admin.query(`UPDATE work_items SET gh_number = $2, repo_id = $3, stage = 'review_passed' WHERE id = $1`, [workItemId, ISSUE, repoId]);
    if (kind !== "plain") await db.admin.query(`UPDATE work_items SET ${kind === "stacked" ? "stack_parent_id" : "parent_id"} = $2 WHERE id = $1`, [workItemId, other]);    const body = "1. The footer shows the year.";
    await db.admin.query(
      "INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', $5::jsonb)",
      [accountId, workItemId, body, createHash("sha256").update(body).digest("hex"), JSON.stringify({ acceptance_files: ["*", "src/**", "docs/**", "app/**", "lib/**", "test/**"] })],
    );
    // The transition into a pull-request stage the reconcile reads the entry time from.
    await db.admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'in_progress', 'pr_opened', '2026-10-26T11:00:00Z', 'webhook', 'seed')", [accountId, workItemId]);

    const r = await startQueueRepo(db, { existing: { accountId, repoId } });
    repos.push(r);
    const queued = await r.addItem(PR, { existingWorkItemId: workItemId });
    const gh: FakeRepoState = freshRepo({ prNumber: PR, headSha: queued.head, checks: { [queued.head]: [{ name: "ci", status: "completed", conclusion: "success" }] }, requiredContexts: ["ci"] });
    const inner = fakeGitHubRest(gh);
    const http: GitHubHttp = {
      async request(req) {
        const merge = req.method === "PUT" && req.path.endsWith(`/pulls/${PR}/merge`);
        if (shape.readFails && gh.merged && req.method === "GET" && req.path.endsWith(`/pulls/${PR}`)) return { status: 502, headers: {}, body: { message: "Server Error" } };
        const out = await inner.request(req);
        if (merge && shape.landsOn !== undefined) gh.baseRef = shape.landsOn;
        return out;
      },
    };

    /** One `pull_request` closed-and-merged delivery, through the webhook's own mapper. */
    const deliver = async (base = shape.landsOn ?? "main"): Promise<void> => {
      const repo = { id: GH_REPO_ID, full_name: "acme/widgets" };
      const payload = {
        action: "closed", number: PR,
        pull_request: {
          number: PR, state: "closed", body: `Closes #${ISSUE}`, created_at: "2026-10-26T12:00:00Z", merged: true, merged_at: "2026-10-26T13:00:00Z",
          user: { login: "fulcrumaxe[bot]", type: "Bot" }, author_association: "OWNER",
          head: { ref: BRANCH, sha: queued.head, repo }, base: { ref: base, sha: "d".repeat(40), repo },
        },
        repository: { ...repo, default_branch: "main" },
        installation: { id: 4243 },
      } as unknown as GithubPullRequestPayload;
      const ctx = { accountId, installationId: randomUUID(), repoId, repo: { accountId, repoId, ghRepoId: GH_REPO_ID, fullName: "acme/widgets" }, deliveryId: `d-${randomUUID()}` };
      await withTenant(db.pureAppUserPool, accountId, (c: PoolClient) => applyMappedEvent(c, ctx, mapEvent("pull_request", payload, { allowlist: [] })));
    };

    /** The queue tick with the gate's real answer, passed on as the app passes it (apps/web/lib/mergeQueue.ts). `between` runs after the merge and before the queue writes. */
    const tick = async (between?: () => Promise<void>): Promise<void> => {
      await runQueueTick(
        r.deps({
          gate: async ({ entry, headSha, expectedSignals }) => {
            const out = await runMergeGateForItem(
              { pool: db.runWriterPool, repoVisibility: async () => "private" as const, http },
              { accountId, workItemId: entry.workItemId!, prNumber: entry.prNumber, expectedSignals, expectedHeadSha: headSha, underQueueSlot: true },
            );
            if (out.outcome !== "merged") throw new Error(`the gate answered ${out.outcome} ${"reasons" in out ? out.reasons.join() : ""}`);
            await between?.();
            return { outcome: "merged" as const, landed: out.landed };
          },
        }),
        r,
      );
    };

    /** The stale pull-request reconcile's one look at this item, over what GitHub lists for its branch. */
    const reconcile = async (base: string | null) => {
      const listed: GitHubHttp = {
        async request() {
          const repo = { full_name: "acme/widgets", default_branch: "main" };
          return { status: 200, headers: {}, body: [{ number: PR, state: "closed", merged_at: "2026-10-26T13:00:00Z", closed_at: "2026-10-26T13:00:00Z", head: { ref: BRANCH, repo }, base: base === null ? null : { ref: base, repo } }] };
        },
      };
      await db.admin.query("DELETE FROM pr_slot_reconciles WHERE work_item_id = $1", [workItemId]);
      return reconcileHolder(db.runWriterPool, async () => listed, accountId, workItemId);
    };

    const state = async () => ({
      stage: (await db.admin.query("SELECT stage FROM work_items WHERE id = $1", [workItemId])).rows[0].stage as string,
      recorded: (await db.admin.query("SELECT merged_into_default AS v FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'merged'", [workItemId])).rows.map((x) => x.v as boolean | null),
      offMain: (await db.admin.query("SELECT count(*)::int AS n FROM work_item_driver_events WHERE work_item_id = $1 AND code = $2", [workItemId, STACKED_MERGED_OFF_MAIN])).rows[0].n as number,
    });
    /** The item's own rows in "Needs you". */
    const rows = async (now = new Date()) => (await listStalledItems({ pool: db.pureAppUserPool, principal: { accountId, userId } }, { limit: 100, now })).items.filter((s) => s.workItemId === workItemId);

    return { tick, deliver, reconcile, state, rows, gh };
  }

  const MERGED = { stage: "merged", recorded: [true], offMain: 0 };

  describe.each(["plain", "stacked", "part"] as const)("a %s item the queue merges into the default branch", (kind) => {
    it("the delivery arrives before the queue writes", async () => {
      const w = await world(kind);
      await w.tick(() => w.deliver());
      expect(await w.state()).toEqual(MERGED);
    });

    it("the delivery arrives after the queue wrote", async () => {
      const w = await world(kind);
      await w.tick();
      expect(await w.state()).toEqual(MERGED);
      await w.deliver();
      expect(await w.state()).toEqual(MERGED);
    });

    it("the delivery is lost", async () => {
      const w = await world(kind);
      await w.tick();
      expect(await w.state()).toEqual(MERGED);
      expect(await w.rows()).toEqual([]);
    });

    it("the read after the merge fails: nothing is claimed, and the delivery fills it in", async () => {
      const w = await world(kind, { readFails: true });
      await w.tick();
      expect(await w.state()).toEqual({ stage: "review_passed", recorded: [], offMain: 0 });
      await w.deliver();
      expect(await w.state()).toEqual(MERGED);
    });

    it("the read after the merge fails and the delivery is lost: the reconcile gets there, and until it can a person has a row", async () => {
      const w = await world(kind, { readFails: true });
      await w.tick();
      // GitHub's answer with no readable base is no answer either.
      expect(await w.reconcile(null)).toBe("malformed");
      expect(await w.state()).toEqual({ stage: "review_passed", recorded: [], offMain: 0 });
      expect(await w.rows(new Date(Date.now() + 151 * 60_000))).toHaveLength(1);
      expect(await w.reconcile("main")).toBe("merged");
      expect(await w.state()).toEqual(MERGED);
    });

    it("the delivery states no base: nothing is claimed", async () => {
      const w = await world(kind, { readFails: true });
      await w.tick();
      await w.deliver("");
      expect(await w.state()).toEqual({ stage: "review_passed", recorded: [], offMain: 0 });
    });
  });

  it("a stacked item retargeted before the merge call still goes to a person", async () => {
    const w = await world("stacked", { landsOn: "fx/parent" });
    await w.tick();
    expect(await w.state()).toEqual({ stage: "needs_human", recorded: [], offMain: 1 });
    expect((await w.rows()).map((r) => r.why)).toEqual([STACKED_MERGED_OFF_MAIN_SENTENCE]);
    await w.deliver();
    expect(await w.state()).toEqual({ stage: "needs_human", recorded: [], offMain: 1 });
  });

  it("a split part retargeted before the merge call is recorded as not on the default branch", async () => {
    const w = await world("part", { landsOn: "fx/parent" });
    await w.tick();
    expect(await w.state()).toEqual({ stage: "merged", recorded: [false], offMain: 0 });
  });
});

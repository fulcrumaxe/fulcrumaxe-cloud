import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { InstallationHttp } from "@fx/github";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { runMigrations } from "@fx/db/src/migrate.js";
import { provisionEphemeralPostgres, type EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { guardedPools } from "@fx/db/test/support/pool-teardown.js";
import { createRunWriterTestLogin, runWriterUrlFrom } from "@fx/db/test/support/run-writer-login.js";
import { enqueueEntry } from "../../../packages/pipeline/src/mergeQueue/store.js";
import { seedAccount, seedRepo } from "../../../packages/pipeline/test/build/helpers/seed.js";
import { discussingItem } from "../../../packages/pipeline/test/plan/helpers/panelFixtures.js";
import { FAKE_MERGE_BASE, fakeGitHubRest, freshRepo } from "../../../packages/pipeline/test/review/helpers/fakeGitHubRest.js";

const BOT = "fulcrumaxe-app[bot]";

vi.mock("@fx/core/src/pendingWork.js", async (original) => ({ ...(await original<typeof import("@fx/core/src/pendingWork.js")>()), markWorkPending: async () => undefined }));
vi.mock("../lib/github/authorTrust", () => ({ mergeGateAuthorTrust: { botLogins: async () => [BOT], allowlist: () => null } }));
vi.mock("../lib/github/repoVisibility", () => ({ createAppRepoVisibility: () => ({ visibility: async () => "private" }) }));

import { createReviewDeps } from "../lib/advanceReview";
import { tickMergeQueueRepo } from "../lib/mergeQueue";

/**
 * [pg] D#6: the app's own gate merge of a paired item, through the wiring the app uses (the queue tick, `createReviewDeps().mergeGate`, the pipeline's gate),
 * with no delivery from GitHub at all. The public pull request's number differs from the private one, so the push record says merged only when every layer
 * between the gate and the tick carries the merged number. GitHub is the pipeline's strict fake, one per repository.
 */
const HEAD = "a".repeat(40);
const PUB_HEAD = "c".repeat(40);
const PUB_PR = 12;
const green = [{ name: "build", status: "completed", conclusion: "success" }];

describe("the queue tick's merge of a paired item, with the delivery lost [pg]", () => {
  let pg: EphemeralPostgres;
  const pools = guardedPools();
  const h = {} as { adminPool: Pool; admin: PoolClient; runWriterPool: Pool };

  beforeAll(async () => {
    pg = await provisionEphemeralPostgres({ database: "fx_web_paired_merge_test", tmpPrefix: "fx-web-paired-merge-" });
    h.adminPool = pools.create(pg.url);
    await runMigrations(h.adminPool);
    await createRunWriterTestLogin(pg.url);
    h.runWriterPool = pools.create(runWriterUrlFrom(pg.appUserUrl));
    h.admin = await h.adminPool.connect();
  }, 180_000);
  afterAll(async () => {
    h.admin?.release();
    await pools.stop(() => pg?.cleanup());
  });

  it.each([
    ["the default branch", "main", "pr_merged"],
    // Retargeted between the gate's own check and the merge: the change is not on the default branch.
    ["another branch", "release", "pr_opened"],
    // The read after the merge fails: nothing is claimed, the delivery records it.
    ["an unreadable base", null, "pr_opened"],
  ])("records the public pull request as merged only when it landed on the default branch: %s", { timeout: 60_000 }, async (_label, base, state) => {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(h.admin, accountId);
    await seedRepo(h.admin, accountId, repoId);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = $2::jsonb WHERE id = $1", [repoId, JSON.stringify({ autoMerge: true })]);
    const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
    await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'review_passed', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
    await h.admin.query(
      "INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, '1. The footer shows the year.', $3, 'system', $4::jsonb)",
      [accountId, workItemId, createHash("sha256").update("1. The footer shows the year.").digest("hex"), JSON.stringify({ acceptance_files: ["src/**"] })],
    );
    for (const role of ["code-reviewer", "acceptance-tester"]) {
      await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'production', 'succeeded', $4::jsonb, $5)", [accountId, workItemId, role, JSON.stringify({ verdict: "pass" }), HEAD]);
    }
    const file = { filename: "src/ui/button.tsx", status: "modified", sha: "f".repeat(40), patch: "@@ -1 +1 @@\n+x", changes: 1 };
    const priv = freshRepo({ headSha: HEAD, checks: { [HEAD]: green, [FAKE_MERGE_BASE]: green }, requiredContexts: ["build"], files: [file] });
    const pub = freshRepo({ owner: "acme", name: "widgets-public", prNumber: PUB_PR, isPublic: true, authorLogin: BOT, headSha: PUB_HEAD, checks: { [PUB_HEAD]: green }, requiredContexts: ["build"], files: [file] });
    for (const r of [priv, pub]) {
      r.mergeQueue = { exists: false, mutations: [] };
      r.rulesetRules = [];
    }
    expect(priv.prNumber).not.toBe(PUB_PR);
    await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['.autonomous-team/**'])", [repoId, accountId]);
    await h.admin.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
       VALUES ($1, $2, $3, 'acme/widgets-public', $4, 'pr_opened', $5, $5, $6, 'https://github.com/acme/widgets-public/pull/12', $7)`,
      [accountId, workItemId, repoId, "a".repeat(64), PUB_HEAD, PUB_PR, HEAD],
    );
    await withTenant(h.runWriterPool, accountId, (c) => enqueueEntry(c, { accountId, repoId, workItemId, prNumber: priv.prNumber, headSha: HEAD, approvedAt: new Date() }));

    // The public repository's fake; after the merge, its pull request reads with the case's base.
    const publicHttp = (): InstallationHttp => {
      const fake = fakeGitHubRest(pub) as InstallationHttp;
      return {
        request: async (req) => {
          if (pub.merges.length > 0 && req.method === "GET" && req.path.endsWith(`/pulls/${PUB_PR}`)) {
            if (base === null) throw new Error("GitHub is away");
            pub.baseRef = base;
          }
          return fake.request(req);
        },
      };
    };
    const open = (async (_kind: string, target: { name: string }) => (target.name === "widgets-public" ? publicHttp() : (fakeGitHubRest(priv) as InstallationHttp))) as never;
    const pool = h.runWriterPool;
    await tickMergeQueueRepo({ pool, orders: {} as never, open, review: createReviewDeps(open), appLogin: async () => BOT, sleep: async () => undefined }, { accountId, repoId });

    expect(pub.merges).toEqual([{ sha: PUB_HEAD, method: "squash" }]);
    expect((await h.admin.query("SELECT state FROM plane_pushes WHERE work_item_id = $1", [workItemId])).rows).toEqual([{ state }]);
  });
});

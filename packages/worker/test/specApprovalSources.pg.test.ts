import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { createRecordingRunActionSignal } from "@fx/core/src/runActions/index.js";
import { listStalledItems } from "@fx/core/src/work-items/stalled.js";
import { handleApiRequest } from "@fx/api/src/handler.js";
import { ROUTES } from "@fx/api/src/routes/index.js";
import { runActionDeps } from "@fx/api/src/routes/run-actions.js";
import { seedAccountWithMember } from "@fx/api/test/helpers/seed.js";
import { runMergeGateForItem } from "../../pipeline/src/review/mergeGateRun.js";
import { loadReviewContext } from "../../pipeline/src/review/context.js";
import { discussingItem } from "../../pipeline/test/plan/helpers/panelFixtures.js";
import { seedRepo } from "../../pipeline/test/build/helpers/seed.js";
import { fakeGitHubRest, freshRepo } from "../../pipeline/test/review/helpers/fakeGitHubRest.js";
import { makeSplitChildrenByDial } from "../src/splitSpecChildren.js";

/**
 * [pg] Which rows count as a person's approval of the Spec a protected file is merged under (specApproval.ts), with the rows written by the product's own code: the
 * approve route (the press behind "Approve", "Continue the review" and "Check the merge"), the build dial's split, and the real merge gate.
 */
const HEAD = "a".repeat(40);
const PROTECTED = "scripts/deploy.sh";

describe("a person's approval of the Spec, as the product records it [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool, writerPool: Pool, appPool: Pool, opsPool: Pool;
  let admin: PoolClient;
  const signal = createRecordingRunActionSignal();

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = "s".repeat(32);
    runActionDeps.getRunActionSignal = () => signal;
  });
  afterAll(async () => {
    runActionDeps.getRunActionSignal = () => null;
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool]) await p.end();
  });

  async function world(stage: string) {
    const who = await seedAccountWithMember(admin, { role: "owner" });
    const repoId = randomUUID();
    await seedRepo(admin, who.accountId, repoId);
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = '{\"autoMerge\": true}' WHERE id = $1", [repoId]);
    const { workItemId } = await discussingItem(writerPool, who.accountId, { title: "Deploy script", body: "Change the deploy script.", category: "feature", repoId });
    await admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = $3, provenance = 'internal' WHERE id = $1", [workItemId, repoId, stage]);
    const body = "1. The script deploys.";
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', $5::jsonb)", [who.accountId, workItemId, body, createHash("sha256").update(body).digest("hex"), JSON.stringify({ acceptance_files: ["scripts/**"] })]);
    const gh = freshRepo({ headSha: HEAD, checks: { [HEAD]: [{ name: "ci", status: "completed", conclusion: "success" }] }, requiredContexts: ["ci"], files: [{ filename: PROTECTED, patch: "@@\n+x", changes: 1 }] });
    return { ...who, repoId, workItemId, gh };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const agentRun = (w: World, role: string, workItemId: string = w.workItemId) =>
    admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'production', 'succeeded', '{\"verdict\":\"pass\"}', $4)", [w.accountId, workItemId, role, HEAD]);
  const built = async (w: World) => {
    await agentRun(w, "executor");
    for (const role of ["code-reviewer", "acceptance-tester", "security-reviewer"]) await agentRun(w, role);
    await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [w.workItemId]);
  };
  async function send(w: World, body?: Record<string, unknown>): Promise<Response> {
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(w)}`, ...(body ? { "content-type": "application/json" } : {}) });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${w.workItemId}/approve`, { method: "POST", headers, ...(body ? { body: JSON.stringify(body) } : {}) }), appPool, opsPool, ROUTES);
  }
  async function press(w: World, body?: Record<string, unknown>): Promise<void> {
    const res = await send(w, body);
    expect([res.status, res.status === 202 ? null : await res.text()]).toEqual([202, null]);
  }
  const gate = (w: World) => runMergeGateForItem({ pool: writerPool, repoVisibility: async () => "private" as const, http: fakeGitHubRest(w.gh) }, { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber });
  const approvals = async (w: World) => (await admin.query("SELECT source FROM work_item_approvals WHERE work_item_id = $1", [w.workItemId])).rows.length;

  it("\"Check the merge\" on a built item records a press, and the protected file is still held", async () => {
    const w = await world("review_passed");
    await built(w);
    await press(w);
    expect(await approvals(w)).toBe(1);
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["protected_spec_unapproved"] });
    expect(w.gh.merges).toEqual([]);
  });

  it("Approve before the build that names the Spec version is the approval of the Spec: the same file merges", async () => {
    const w = await world("spec_ready");
    await press(w, { spec_version: 1 });
    await built(w);
    expect((await gate(w)).outcome).toBe("merged");
  });

  it("a press that names no version starts the work and does not count: the protected file waits for a person", async () => {
    const w = await world("spec_ready");
    await press(w);
    expect(await approvals(w)).toBe(1);
    await built(w);
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges", reasons: ["protected_spec_unapproved"] });
    expect(w.gh.merges).toEqual([]);
  });

  it("\"Check the merge\" on a change that only waits for a person does not turn it into a stalled item", async () => {
    const w = await world("review_passed");
    await built(w);
    await press(w);
    const settle = () => admin.query("UPDATE run_action_requests SET state = 'done', finished_at = now(), outcome = '{}'::jsonb WHERE target_id = $1 AND state <> 'done'", [w.workItemId]);
    await settle();
    expect(await gate(w)).toMatchObject({ outcome: "ready_human_merges" });
    const later = new Date(Date.now() + 7 * 86_400_000);
    const stalled = async () => (await listStalledItems({ pool: appPool, principal: { accountId: w.accountId, userId: w.userId } }, { now: later, limit: 50 })).items.filter((i) => i.workItemId === w.workItemId);
    const before = await stalled();
    await press(w, { spec_version: 1 });
    await settle();
    await gate(w); // the same answer again writes no new fact
    expect(await stalled()).toEqual(before); // the newest fact is now the note of the press
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'platform_check', 'spec_judged', 'specjudged:test')", [w.accountId, w.workItemId]);
    expect(await stalled()).toEqual(before);
    expect(before).toEqual([]); // waiting for a person at the merge is not a stall
  });

  it("a later press that names the version counts although it writes no second approval, but only before the build", async () => {
    for (const beforeBuild of [true, false]) {
      const w = await world("spec_ready");
      await press(w);
      if (!beforeBuild) await built(w);
      await press(w, { spec_version: 1 });
      expect(await approvals(w)).toBe(1);
      if (beforeBuild) await built(w);
      const loaded = await loadReviewContext(writerPool, w.accountId, w.workItemId);
      expect([beforeBuild, loaded.ok ? loaded.ctx.specApproved : loaded.reason]).toEqual([beforeBuild, beforeBuild]);
    }
  });

  it("a press for a Spec version that has been replaced is refused with nothing written; for the newest one it is the approval", async () => {
    const w = await world("spec_ready");
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) SELECT account_id, work_item_id, 2, body, body_sha256, 'system', frontmatter FROM spec_versions WHERE work_item_id = $1", [w.workItemId]);
    const requests = async () => (await admin.query("SELECT 1 FROM run_action_requests WHERE target_id = $1", [w.workItemId])).rows.length;
    const stale = await send(w, { spec_version: 1 });
    expect([stale.status, ((await stale.json()) as { error: { code: string } }).error.code]).toEqual([409, "spec_changed"]);
    expect([await approvals(w), await requests()]).toEqual([0, 0]);
    await press(w, { spec_version: 2 });
    expect([await approvals(w), await requests()]).toEqual([1, 1]);
  });

  it("the pieces the build dial makes are not approved by a person; the same Spec approved by a press first is", async () => {
    for (const byPerson of [false, true]) {
      const w = await world("spec_ready");
      await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [w.accountId]);
      await admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'approve_spec_build', 'act', NULL, 1, $3)", [w.accountId, w.repoId, w.userId]);
      // The person's performed approval of the item, an hour before its newest Spec: what the dial carries on from.
      await admin.query(
        `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
         VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '3 hours', $6::jsonb)`,
        [randomUUID(), w.accountId, w.workItemId, `session:${w.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: w.workItemId, advance: "started" })],
      );
      const planned = JSON.stringify({ acceptance_files: ["scripts/**"], planned_prs: [{ key: "a", title: "First" }, { key: "b", title: "Second" }] });
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'spec 2', encode(sha256(convert_to('spec 2', 'UTF8')), 'hex'), 'system', $3::jsonb)", [w.accountId, w.workItemId, planned]);
      // Either way the approval record makes the pieces; the dial writes its own fact beside the record it files in the person's name.
      if (byPerson) await press(w, { spec_version: 2 });
      else expect(await makeSplitChildrenByDial(writerPool, { accountId: w.accountId, userId: w.userId, workItemId: w.workItemId })).toHaveProperty("made");
      const kids = (await admin.query<{ id: string }>("SELECT id FROM work_items WHERE parent_id = $1", [w.workItemId])).rows;
      expect(kids).toHaveLength(2);
      await agentRun(w, "executor", kids[0]!.id);
      await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [kids[0]!.id]);
      const loaded = await loadReviewContext(writerPool, w.accountId, kids[0]!.id);
      expect([byPerson, loaded.ok ? loaded.ctx.specApproved : loaded.reason]).toEqual([byPerson, byPerson]);
    }
  });
});

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { stageApprovalGate } from "@fx/core/src/work-items/stageApprovalGate.js";
import { registeredStages } from "../../pipeline/src/advance/stageRegistry.js";

/**
 * [pg] Every parked stage the sweep may restart finds the person's approval also on the card that was retired into the item (an item born from a proposal has its
 * "Approve and start" there), and still counts an approval nobody who may approve gave as none.
 */
describe("the parked stages and an approval on the retired card [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let n = 14_000;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });

  const card = async (a: SeedRefs, stage: string) => {
    const id = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', $4, $5)", [id, a.accountId, a.repoId, stage, n++]);
    return id;
  };

  /** An item parked at `stage` whose only approval sits on the card retired into it (none at all where `by` is null). */
  async function born(stage: string, kind: string, by?: string | null) {
    const a = await seedAccount(admin, randomUUID());
    const w = await card(a, stage);
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [a.accountId, w]);
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 days' WHERE work_item_id = $1", [w]);
    const old = await card(a, "closed");
    await admin.query("INSERT INTO work_item_supersedes (account_id, old_work_item_id, root_work_item_id) VALUES ($1, $2, $3)", [a.accountId, old, w]);
    const approval = randomUUID();
    if (by !== null) {
      await admin.query(
        `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
         VALUES ($1, $2, $3, $4, $5, 'session', $6, 'done', now() - interval '1 day', $7::jsonb)`,
        [approval, a.accountId, kind, old, `session:${by ?? a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: old, advance: "started" })],
      );
    }
    return { a, w, approval };
  }

  // The build stage has one more condition (the card must be an approved proposal's): specBuildProposalApproval.pg.test.ts.
  const entries = registeredStages()
    .filter((e) => e.stage !== "build")
    .map((e) => [e.stage, e.nextAttempt.name, e] as const);

  it.each(entries)("%s (%s): restarts under the retired card's approval, and under none that is missing or no longer valid", async (_stage, _label, entry) => {
    const stage = entry.itemStages.find((s) => s !== "needs_human")!;
    const gate = (x: { a: SeedRefs; w: string }) => withTenant(writerPool, x.a.accountId, (c) => stageApprovalGate(c, x.a.accountId, x.w, entry));

    const good = await born(stage, entry.approval.kind);
    expect(await gate(good)).toMatchObject({ approval: { id: good.approval, userId: good.a.userId } });
    expect(await gate(await born(stage, entry.approval.kind, null))).toEqual({ skip: "no_approval" });
    expect(await gate(await born(stage, entry.approval.kind, randomUUID()))).toEqual({ skip: "approver_gone" });
  });

  // The real order for an item born from a proposal: the click first, the Spec after it. What shows that Spec was let through is the build of it under the same click.
  const afterBuild = registeredStages()
    .filter((e) => e.stage === "review" || e.stage === "fix_round")
    .map((e) => [e.stage, e.nextAttempt.name, e] as const);

  it.each(afterBuild)("%s (%s): a Spec written after the click holds the stage until a build of that version ran under the click", async (_stage, _label, entry) => {
    const stage = entry.itemStages.find((s) => s !== "needs_human")!;
    const x = await born(stage, entry.approval.kind);
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '1 hour' WHERE work_item_id = $1", [x.w]);
    const gate = () => withTenant(writerPool, x.a.accountId, (c) => stageApprovalGate(c, x.a.accountId, x.w, entry));
    const buildRun = async (status: string, version: number) => {
      const run = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', $4)", [run, x.a.accountId, x.w, status]);
      await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, repeat('a', 64))", [x.a.accountId, `advance:${x.w}:build:v${version}:${x.approval}:n${status}`, run]);
    };

    expect(await gate()).toEqual({ skip: "spec_changed" });
    await buildRun("refused_spend", 1);
    expect(await gate()).toEqual({ skip: "spec_changed" });
    await buildRun("succeeded", 1);
    expect(await gate()).toMatchObject({ approval: { id: x.approval } });
    // A Spec written since (version 2) was not built under the click.
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 2, 'new', encode(sha256(convert_to('new', 'UTF8')), 'hex'), 'system')", [x.a.accountId, x.w]);
    expect(await gate()).toEqual({ skip: "spec_changed" });
  });
});

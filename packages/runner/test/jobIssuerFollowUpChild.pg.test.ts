import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyJob } from "@fulcrumaxe/runner-protocol";
import { addSpec, plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import type { ExecutionRun } from "../src/executionTarget.js";
import { JobIssueError, createJobIssuer, createJobSigner, createPgJobContext } from "../src/targets/jobIssuer.js";
import { insertAgentRun } from "../src/runStatusWriter.js";
import { createFakeVisibility } from "./helpers/runnerTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";

/**
 * [pg] A follow-up child (made from a review's follow-up on a planned PR child, or on the parent) has its own light Spec and no discussion of its own:
 * its job names the discussion of the item it descends from. Real Postgres and the real follow-up definer; the signature is verified with the real key and schema.
 */
describe("a follow-up child's first build job [pg]", () => {
  const db = pgHarness();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signer = createJobSigner({ keyId: "job-key-1", privateKey });
  const NOW = new Date("2026-12-17T12:00:00.000Z");
  const DISCUSSION = 587;

  /** An approved parent feature (with a discussion unless told not) with a planned child, and a follow-up filed on the child or the parent, made an item by the real definer, with its own Spec v1. */
  async function followUpChild(o: { onChild: boolean; discussion?: boolean }): Promise<{ f: PlannedFixture; child: string; spec: string }> {
    const f = await plannedFixture(db.admin, db.pureAppUserPool, { dial: null, weeklyUsd: null });
    await db.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'runner_local' WHERE id = $1", [f.t.repoId]);
    await db.admin.query("UPDATE work_items SET gh_number = 41 WHERE id = $1", [f.parent]);
    if (o.discussion !== false) {
      await db.admin.query("INSERT INTO discussions (account_id, number, repo_id, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, 'feature', 'Footer', $4, 'internal', 'system')", [f.t.accountId, DISCUSSION, f.t.repoId, f.parent]);
      await db.admin.query("UPDATE work_items SET discussion_id = (SELECT id FROM discussions WHERE account_id = $1 AND root_work_item_id = $2) WHERE id = $2", [f.t.accountId, f.parent]);
    }
    const on = o.onChild ? f.kids.api! : f.parent;
    const followUp = (await db.admin.query<{ id: string }>(
      "INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id",
      [f.t.accountId, on, randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")])).rows[0]!.id;
    const child = await withTenant(db.pureAppUserPool, f.t.accountId, f.t.userId, async (c) => (await c.query<{ o_child_id: string }>("SELECT * FROM follow_up_child_create($1)", [followUp])).rows[0]!.o_child_id);
    return { f, child, spec: await addSpec(db.admin, f.t, child, 1) };
  }
  async function executor(k: { f: PlannedFixture; child: string; spec: string }): Promise<ExecutionRun> {
    const id = randomUUID();
    await insertAgentRun(db.runWriterPool, { id, accountId: k.f.t.accountId, workItemId: k.child, parentRunId: null, specVersionId: k.spec, role: "executor", runtime: "runner", executionMode: "runner_local", dispatchRepoId: k.f.t.repoId, initiatedBy: k.f.t.userId });
    return { id, accountId: k.f.t.accountId, workItemId: k.child, parentRunId: null, role: "executor", product: "team", repoId: k.f.t.repoId, headSha: null, roleCard: "You are the executor.\n", prompt: "Build the follow-up.\n", model: "windowless-model", capUsd: 0, spend: { plan: "starter", estimateComputeUsd: 0 } as never } as unknown as ExecutionRun;
  }
  const issuer = () => createJobIssuer({ pool: db.runWriterPool, signer, visibility: createFakeVisibility("private"), context: createPgJobContext(db.runWriterPool), now: () => NOW, newId: () => "7b9d1c6e-4f0a-4c53-9a58-2f0d5b6c3a11" });
  const codeOf = (p: Promise<unknown>) => p.then(() => "returned", (e) => (e instanceof JobIssueError ? e.code : `other:${String(e)}`));
  const signed = async (id: string) => (await db.admin.query<{ job_signed: unknown }>("SELECT job_signed FROM agent_runs WHERE id = $1", [id])).rows[0]!.job_signed;

  it("a follow-up filed on a planned child is issued, and its Spec names the discussion of the root it descends from", async () => {
    const k = await followUpChild({ onChild: true });
    const run = await executor(k);
    expect(await codeOf(issuer().issue({ run }))).toBe("returned");
    const job = verifyJob(await signed(run.id), { "job-key-1": publicKey }, { now: NOW });
    expect(job.spec).toMatchObject({ discussion: DISCUSSION, version: 1 });
    expect(job.continues).toBeNull();
  });

  it("a follow-up filed on the parent itself is issued the same way", async () => {
    const k = await followUpChild({ onChild: false });
    const run = await executor(k);
    expect(await codeOf(issuer().issue({ run }))).toBe("returned");
    expect(verifyJob(await signed(run.id), { "job-key-1": publicKey }, { now: NOW }).spec?.discussion).toBe(DISCUSSION);
  });

  it("a follow-up whose ancestry holds no discussion at all is still refused, with nothing signed", async () => {
    const k = await followUpChild({ onChild: true, discussion: false });
    const run = await executor(k);
    expect(await codeOf(issuer().issue({ run }))).toBe("spec_without_discussion");
    expect(await signed(run.id)).toBeNull();
  });
});

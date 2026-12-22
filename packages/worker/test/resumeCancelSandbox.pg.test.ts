import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelRun, insertAgentRun, SandboxTarget, sweepComputeSettle, type ExecutionTargetRegistry, type SandboxPort, type SandboxTargetDeps } from "@fx/runner";
import { resumeAgentRun } from "@fx/pipeline";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount } from "@fx/db/test/helpers/seed.js";
import { seedMember } from "../../runner/test/helpers/seed.js";
import { createSandboxTargetHarness } from "../../runner/test/helpers/sandboxTargetFakes.js";

/**
 * [pg] A resumed round is a new run that holds the shared executor sandbox's NAME before it has asked for anything. A cancel in that window, from a
 * person or from the queue time limit, must not stop the sandbox by that name. The real resume, cancel and sandbox target over a fake sandbox.
 */
describe("a resumed round cancelled before it asks for a sandbox [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });

  async function resumeCancelledBy(how: "a person" | "the queue time limit") {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE model_connections SET status = 'ok' WHERE account_id = $1", [a.accountId]);
    await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [a.repoId]);
    const workItemId = randomUUID();
    const userId = randomUUID();
    await seedMember(admin, a.accountId, userId);
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'issue', 'internal', 'discussing', 64)", [workItemId, a.accountId, a.repoId]);
    const prior = randomUUID();
    await insertAgentRun(writerPool, { id: prior, accountId: a.accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, dispatchPrNumber: 64 });
    await admin.query("UPDATE agent_runs SET status = 'timed_out', cc_session_id = 'cc-owned' WHERE id = $1", [prior]);

    const harness = createSandboxTargetHarness(writerPool);
    const stops: string[] = [];
    let resumes = 0;
    const port: SandboxPort = {
      ...harness.deps.sandboxPort,
      resume(...args) {
        resumes += 1;
        return harness.deps.sandboxPort.resume(...args);
      },
      async stop(handle) {
        stops.push(handle.sandboxName);
      },
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let atMaterials: () => Promise<void> = async () => {};
    const modelConnection: SandboxTargetDeps["modelConnection"] = {
      get: async (...args) => {
        await atMaterials();
        return harness.deps.modelConnection.get(...args);
      },
    };
    const target = new SandboxTarget({ ...harness.deps, sandboxPort: port, modelConnection });
    const registry: ExecutionTargetRegistry = { sandbox: target };
    // By work item: the account seed has a `running` run of its own.
    const round = async () => (await admin.query("SELECT id, status FROM agent_runs WHERE work_item_id = $1 AND id <> $2", [workItemId, prior])).rows[0] as { id: string; status: string };
    atMaterials =
      how === "a person"
        ? async () => void (await cancelRun({ pool: writerPool, principal: { accountId: a.accountId, userId, role: "owner" } as never }, (await round()).id, registry))
        : () => held;
    const input = { accountId: a.accountId, repoId: a.repoId, workItemId, role: "executor" as const, pr: 64, product: "team" as const, roleCard: "card", prompt: "p", model: "haiku-4.5", capUsd: 5, spend: { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const } };
    const result = await resumeAgentRun(writerPool, registry, input, how === "a person" ? undefined : 50).catch(() => undefined);
    const atReturn = stops.length;
    release();
    // The held resume goes on after the time limit answered: it must end without stopping or waking anything.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await sweepComputeSettle({ pool: writerPool, target, now: () => new Date(Date.now() + 24 * 3600_000) });
    const open = (await admin.query("SELECT budget FROM spend_reservations WHERE run_id = $1 AND state = 'open'", [(await round()).id])).rows;
    return { result: result?.status, status: (await round()).status, atReturn, stops: stops.length, resumes, open: open.length };
  }

  it("by a person: nothing is stopped by name, nothing is woken and no money stays held", async () => {
    expect(await resumeCancelledBy("a person")).toMatchObject({ status: "cancelled", stops: 0, resumes: 0, open: 0 });
  });

  it("by the queue time limit: nothing is stopped by name, nothing is woken and no money stays held", async () => {
    expect(await resumeCancelledBy("the queue time limit")).toMatchObject({ result: "timed_out", status: "timed_out", atReturn: 0, stops: 0, resumes: 0, open: 0 });
  });
});

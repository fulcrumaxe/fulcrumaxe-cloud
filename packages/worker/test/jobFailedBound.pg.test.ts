import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { jobFailuresSpentSql } from "@fx/core/src/work-items/jobFailed.js";

/** [pg] When the app's failed jobs on one item stop being read past: the one rule, over the facts as they happen, one after another. */
type Step =
  | "fail" | "fail_respec"
  | "wait" | "capacity_wait" | "sweep_claim"
  | "moved"
  | "press" | "continue" | "retry"
  | "released" | "dial" | "reversal" | "setup" | "cancel";

const CASES: [string, Step[], boolean][] = [
  ["two failed jobs are read past", ["fail", "fail"], false],
  ["the third is a stop", ["fail", "fail_respec", "fail"], true],
  ["a job that records a wait and then fails every time", ["wait", "fail", "wait", "fail", "wait", "fail"], true],
  ["a wait for capacity before each failure", ["capacity_wait", "fail", "capacity_wait", "fail", "capacity_wait", "fail"], true],
  ["a sweep's own claim before each failure", ["sweep_claim", "fail", "sweep_claim", "fail", "sweep_claim", "fail"], true],
  ["a long item: the item moved on between the failures", ["fail", "moved", "fail", "moved", "fail"], false],
  ["a person's Start gives a fresh count", ["fail", "fail", "fail", "press"], false],
  ["and three failures after it stop again", ["fail", "fail", "fail", "press", "fail", "fail", "fail"], true],
  ["a person's Continue", ["fail", "fail", "fail", "continue"], false],
  ["a person's Retry of one of the item's runs", ["fail", "fail", "fail", "retry"], false],
  ["a released part the pass started is no press", ["fail", "released", "fail", "released", "fail", "released"], true],
  ["a request the dial filed is no press", ["fail", "dial", "fail", "dial", "fail", "dial"], true],
  ["a rebuild a reversal filed is no press", ["fail", "reversal", "fail", "reversal", "fail", "reversal"], true],
  ["a setup request's restart counts as a press", ["fail", "fail", "fail", "setup"], false],
  ["asking to cancel is no start", ["fail", "fail", "fail", "cancel"], true],
];

describe("the bound on failed jobs [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
  });

  /** One thing happens, after everything before it: each write is its own transaction, so the times rise as the steps go. */
  async function play(a: SeedRefs, w: string, step: Step): Promise<void> {
    const fact = (kind: string, code: string | null, key: string) =>
      admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, attempt, code, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [a.accountId, w, kind, kind === "stage_waiting" ? "build" : null, kind === "stage_waiting" ? 0 : null, code, key]);
    const request = async (kind: string, target: string, key: string | null): Promise<string> =>
      (await admin.query<{ id: string }>(
        `INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, idempotency_key, request_hash, state, finished_at)
         VALUES ($1, $2, $3, $4, 'session', $5, $6, 'done', now()) RETURNING id`,
        [a.accountId, kind, target, `session:${a.userId}`, key, "h".repeat(64)])).rows[0]!.id;
    switch (step) {
      case "fail": await fact("stopped", "job_failed", randomUUID()); break;
      case "fail_respec": await fact("stopped", "job_failed_respec", randomUUID()); break;
      case "wait": await fact("stage_waiting", "account_budget_reached", `wait:build:${randomUUID()}`); break;
      case "capacity_wait": await fact("stage_waiting", "waiting_for_capacity", `wait:build:${randomUUID()}`); break;
      case "sweep_claim": await fact("stage_waiting", "account_budget_reached", `resume:${randomUUID()}`); break;
      case "moved": await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'spec_ready', 'in_progress', now(), 'control_plane', $3)", [a.accountId, w, randomUUID()]); break;
      case "press": await request("advance_work_item", w, null); break;
      case "continue": await request("continue_work_item", w, randomUUID()); break;
      case "cancel": await request("cancel_work_item", w, null); break;
      case "dial": await request("advance_work_item", w, `dial:${randomUUID()}`); break;
      case "released": await request("advance_work_item", w, `released:${w}:${randomUUID()}`); break;
      case "reversal": await request("advance_work_item", w, `reversal:${randomUUID()}`); break;
      case "setup": await request("advance_work_item", w, `setup_request_restart:${randomUUID()}:1`); break;
      case "retry": {
        const run = randomUUID();
        await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', 'failed')", [run, a.accountId, w]);
        await request("retry_run", run, null);
        break;
      }
    }
  }

  it.each(CASES)("%s", async (_name, steps, spent) => {
    const a = await seedAccount(admin, randomUUID());
    const w = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'spec_ready')", [w, a.accountId, a.repoId]);
    for (const step of steps) await play(a, w, step);
    const row = await admin.query<{ spent: boolean }>(`SELECT ${jobFailuresSpentSql("$1::uuid", "$2::uuid")} AS spent`, [a.accountId, w]);
    expect(row.rows[0]!.spent).toBe(spent);
  });
});

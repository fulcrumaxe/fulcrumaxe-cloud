import { randomUUID } from "node:crypto";
import { createPool } from "@fx/spend";

/** Fixture builders for the [pg] tests: an admin pool (seeds, bypasses RLS) and an app-user pool (what the real adapters run on). */
export type Pool = ReturnType<typeof createPool>;

export function pools(): { admin: Pool; app: Pool } {
  const admin = createPool(process.env.RECEIPTS_DATABASE_URL!);
  const app = createPool(process.env.RECEIPTS_DATABASE_URL_APP_USER!);
  return { admin, app };
}

export async function seedAccount(admin: Pool): Promise<string> {
  const id = randomUUID();
  await admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status, hosted_plan_paid) VALUES ($1, 'starter', $2, 'active', true)`, [id, `cus_test_${id}`]);
  return id;
}

export async function seedItem(admin: Pool, accountId: string, stage: string): Promise<string> {
  const id = randomUUID();
  await admin.query(`INSERT INTO work_items (id, account_id, kind, provenance, stage) VALUES ($1, $2, 'feature', 'internal', $3)`, [id, accountId, stage]);
  return id;
}

/** The branch a seeded run is recorded on, as our code records it for every build. `branch: null` seeds a run with no record. */
export const OWN_BRANCH = "fx/own";

export async function seedRun(admin: Pool, accountId: string, workItemId: string, o: { role?: string; envelope?: unknown; ageMinutes?: number; branch?: string | null; runtime?: string } = {}): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, created_at)
     VALUES ($1, $2, $3, $4, $7, 'succeeded', $5::jsonb, now() - ($6::int * interval '1 minute'))`,
    [id, accountId, workItemId, o.role ?? "executor", o.envelope === undefined ? null : JSON.stringify(o.envelope), o.ageMinutes ?? 0, o.runtime ?? "local"],
  );
  if ((o.role ?? "executor") === "executor" && o.branch !== null) {
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 900, 'build.branch', $3::jsonb)", [accountId, id, JSON.stringify({ branch: o.branch ?? OWN_BRANCH })]);
  }
  return id;
}

/**
 * A paired sandbox build as production records it: the branch on the executor run (runner childBinding.ts `recordBuildBranch`), the private pull request as a
 * `plane.private_pr` event on that run (worker planePublish.ts `openPrivatePullRequest`), and the head it was published from on a separate `plane_publish`
 * run whose parent it is (planePublish.ts: the `insertAgentRun` of the attempt, then `finishAttempt`'s envelope). The agent's envelope is its own report.
 */
export async function seedPairedBuild(
  admin: Pool,
  accountId: string,
  workItemId: string,
  o: { pr: number; head: string | null; ageMinutes?: number; branch?: string | null; claim?: number },
): Promise<string> {
  const run = await seedRun(admin, accountId, workItemId, { runtime: "production", ageMinutes: o.ageMinutes, branch: o.branch, envelope: o.claim === undefined ? {} : { pr_number: String(o.claim) } });
  await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 901, 'plane.private_pr', $3::jsonb)", [accountId, run, JSON.stringify({ outcome: "opened", pr: o.pr })]);
  const publish = { publish: { attempt_no: 1, outcome: "pr_opened", ...(o.head === null ? {} : { private_head: o.head }) } };
  await admin.query(
    `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, parent_run_id, envelope, created_at)
     VALUES (gen_random_uuid(), $1, $2, 'plane_publish', 'production', 'succeeded', $3, $4::jsonb, now() - ($5::int * interval '1 minute'))`,
    [accountId, workItemId, run, JSON.stringify(publish), o.ageMinutes ?? 0],
  );
  return run;
}

export async function seedLedger(admin: Pool, accountId: string, runId: string | null, usd: number, kind: "model" | "compute" = "model"): Promise<void> {
  await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id, budget) VALUES ($1, $2, 'workflow', $3, $4, $5)`, [
    accountId,
    kind,
    usd,
    runId,
    kind === "model" ? "model" : "foreground_compute",
  ]);
}

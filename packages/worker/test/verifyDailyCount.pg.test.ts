import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DispatchFailedError, type StartAgentRunInput } from "@fx/runner";
import { verifyExcusedNames } from "../../api/src/verifyExcusedNames.js";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { placeDeployOrder } from "@fx/core/src/verify/orders.js";
import { openVerifyRow, readVerifyRow, startDeploying, type VerifyRow } from "@fx/core/src/verify/rows.js";
import { testerStartsToday } from "@fx/core/src/plan/proposalVerifyLimits.js";
import { readItemVerify } from "@fx/core/src/work-items/itemVerify.js";
import { buildVerifyPrompt } from "../../pipeline/src/verify/prompt.js";
import { outcomeFromAnswer } from "../../pipeline/src/verify/rules.js";
import { sandboxVerdict } from "../../pipeline/src/verify/sandboxVerdict.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatResult } from "../src/seat.js";
import { createVerifyRun, type VerifyRunDeps } from "../src/verifyRun.js";
import type { VerifySandbox } from "../src/verifySandbox.js";
import { createVerifyStageSweep } from "../src/verifyStage.js";

/**
 * [pg] D#6: the count of browser checks one repository may start in a UTC day, against a real Postgres. The starter fake writes a run as the real one does (`pending`, then
 * `running`, which is what stamps `started_at`); a sandbox that never starts ends `failed` from `pending` and carries no stamp.
 */
const RUN_USD = 1.25;
const sha = (c: string): string => c.repeat(40);
const shaN = (n: number): string => n.toString(16).padStart(40, "0");

class Starter implements RunStarter {
  calls: StartAgentRunInput[] = [];
  fail = false;
  wait: Promise<void> = Promise.resolve();
  constructor(private readonly admin: () => PoolClient) {}
  async start(input: StartAgentRunInput) {
    const key = input.idempotency!.key;
    this.calls.push(input);
    await this.wait;
    const admin = this.admin();
    const existing = await admin.query<{ run_id: string }>("SELECT run_id FROM agent_run_idempotency_keys WHERE account_id = $1 AND idempotency_key = $2", [input.accountId, key]);
    if (existing.rows[0] !== undefined) return { runId: existing.rows[0].run_id };
    const runId = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status, head_sha) VALUES ($1, $2, $3, 'local', 'pending', $4)`, [runId, input.accountId, input.role, input.headSha]);
    await admin.query(`INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, $4)`, [input.accountId, key, runId, input.idempotency!.requestHash]);
    await admin.query("UPDATE agent_runs SET status = $2 WHERE id = $1", [runId, this.fail ? "failed" : "running"]);
    // As the real start does: why it failed is on the run's status event.
    if (this.fail) await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', '{"from":"pending","to":"failed","failureReason":"sandbox_busy"}'::jsonb)`, [input.accountId, runId]);
    if (this.fail) throw new DispatchFailedError(runId, new Error("busy"), "sandbox_busy");
    return { runId };
  }
}

describe("D#6: browser checks started per repository and UTC day [pg]", { timeout: 180_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let a: SeedRefs;
  let starter: Starter;
  let dailyRuns: number;

  const sandbox: VerifySandbox = { enabled: () => true, excused: verifyExcusedNames(), saves: () => false, practice: async () => undefined, check: async () => null, open: async () => null, revoke: async () => {} };
  const seatOf = (repoId: string): SeatResult =>
    ({
      ok: true,
      seat: { repoId, product: "team", roleCard: "card", model: "sonnet-5", capUsd: RUN_USD, timeoutMs: 600_000, limits: { maxRunMs: 600_000 }, maxExtensions: 0, spend: { purpose: "run", trigger: "foreground", estimateModelUsd: RUN_USD, estimateComputeUsd: 0, plan: "starter", monthlyModelBudgetUsd: 10, perSpawnCapUsd: RUN_USD } },
    }) as unknown as SeatResult;
  const deps = (): VerifyRunDeps => ({
    pool: writerPool,
    starter,
    resolveSeat: async (req) => seatOf(req.repoId),
    limits: () => ({ runUsd: RUN_USD, perRepoDailyUsd: 100, perRepoDailyRuns: dailyRuns }),
    prompt: buildVerifyPrompt,
    outcome: outcomeFromAnswer,
    sandbox,
    sandboxOutcome: sandboxVerdict,
  });
  const tenant = <T>(who: SeedRefs, fn: (c: PoolClient) => Promise<T>) => withTenant(writerPool, who.accountId, fn);
  async function newRepo(who: SeedRefs, o: { mode?: string; codeRepo?: string } = {}): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', $5)`, [id, who.accountId, who.installationId, Math.floor(Math.random() * 1e9) + 10, `widgets-${id.slice(0, 8)}`]);
    await admin.query("UPDATE repos SET execution_mode = $2 WHERE id = $1", [id, o.mode ?? "sandbox"]);
    await admin.query(`INSERT INTO verify_settings (repo_id, account_id, enabled, base_url, eligibility) VALUES ($1, $2, true, 'https://app.example.test', 'all')`, [id, who.accountId]);
    if (o.codeRepo !== undefined) await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, $3, $4)`, [id, who.accountId, o.codeRepo, ["private/**"]]);
    return id;
  }
  /** A merged, product-merged item with a two-criterion Spec, its row opened and moved to `deploying` by an order (the state a qualified row is in when `ready` is called). */
  async function deployingRow(who: SeedRefs, repo: string, pr = 7, mergeSha = sha("c")): Promise<{ row: VerifyRow; itemId: string }> {
    const itemId = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [itemId, who.accountId, repo]);
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, $4, 'k')`, [who.accountId, itemId, mergeSha, pr]);
    const body = "1. [ui] Open the page\n2. [ui] Save a note";
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'agent')`, [who.accountId, itemId, body]);
    const opened = await tenant(who, (c) => openVerifyRow(c, who.accountId, { workItemId: itemId, prNumber: pr, mergeSha }));
    if (!opened.opened) throw new Error(`not opened: ${opened.reason}`);
    await tenant(who, async (c) => {
      await startDeploying(c, who.accountId, opened.rowId, true);
      await placeDeployOrder(c, who.accountId, { rowId: opened.rowId, repoId: repo, mergeSha });
    });
    return { row: (await tenant(who, (c) => readVerifyRow(c, who.accountId, opened.rowId)))!, itemId };
  }
  let n = 0;
  async function newCheckedRepo() {
    const repo = await newRepo(a);
    await admin.query("UPDATE verify_settings SET test_account_label = 'octo' WHERE repo_id = $1", [repo]);
    return repo;
  }
  const nextRow = (repo: string) => ((n += 1), deployingRow(a, repo, n, shaN(n)));
  const ready = (repo: string, row: VerifyRow) => createVerifyRun(deps()).ready({ accountId: a.accountId, repoId: repo, row, deployedCommit: row.merge_sha });
  const reread = (id: string) => tenant(a, (c) => readVerifyRow(c, a.accountId, id));
  const view = (itemId: string) => tenant(a, (c) => readItemVerify(c, itemId));
  const count = (repo: string) => tenant(a, (c) => testerStartsToday(c, a.accountId, repo));
  /** `started_at` is the database's own stamp; the test stands in for a day passing with triggers off. */
  async function yesterday(rowId: string): Promise<void> {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET started_at = now() - interval '1 day' WHERE id = (SELECT run_id FROM agent_run_idempotency_keys WHERE idempotency_key = $1)", [`verify-stage:${rowId}`]);
    await admin.query("COMMIT");
  }

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    a = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await writerPool.end();
  });
  beforeEach(() => {
    starter = new Starter(() => admin);
    dailyRuns = 1;
  });

  it("at the limit nothing starts: the row waits, the card says how many ran, and it starts by itself once the day has passed", async () => {
    const repo = await newCheckedRepo();
    const first = await nextRow(repo);
    expect(await ready(repo, first.row)).toBe("started");
    const second = await nextRow(repo);
    expect(await ready(repo, second.row)).toBe("held");
    expect(starter.calls).toHaveLength(1);
    expect(await reread(second.row.id)).toMatchObject({ status: "deploying", hold_reason: "daily_count" });
    expect((await view(second.itemId))?.hold).toMatchObject({ reason: "daily_count", sentence: "1 check has run for this repository today. This one starts by itself tomorrow (UTC)." });
    // Another repository has its own day.
    const other = await newCheckedRepo();
    expect(await ready(other, (await nextRow(other)).row)).toBe("started");
    await yesterday(first.row.id);
    expect(await count(repo)).toBe(0);
    expect((await view(second.itemId))?.hold?.sentence).toBeUndefined();
    expect(await ready(repo, second.row)).toBe("started");
    expect(await reread(second.row.id)).toMatchObject({ status: "running", hold_reason: null });
  });

  it("a sandbox that was tried and did not start uses a place, so repeats are bounded by the day", async () => {
    const repo = await newCheckedRepo();
    starter.fail = true;
    const failed = await nextRow(repo);
    expect(await ready(repo, failed.row)).toBe("held");
    expect(await count(repo)).toBe(1);
    expect(await ready(repo, failed.row)).toBe("held");
    expect(starter.calls).toHaveLength(1);
    expect((await view(failed.itemId))?.hold?.reason).toBe("sandbox_restart");
    // Once the wait has passed, the repeat meets the day's count like any start. Only the end is moved: the wait reads that, and the start must stay in today's count
    // (moved back, it lands in yesterday when the test runs just after midnight UTC).
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET ended_at = ended_at - interval '10 minutes' WHERE id = (SELECT run_id FROM agent_run_idempotency_keys WHERE idempotency_key = $1)", [`verify-stage:${failed.row.id}`]);
    await admin.query("COMMIT");
    expect(await ready(repo, failed.row)).toBe("held");
    expect(starter.calls).toHaveLength(1);
    expect((await view(failed.itemId))?.hold?.reason).toBe("daily_count");
    starter.fail = false;
    expect(await ready(repo, (await nextRow(repo)).row)).toBe("held");
  });

  it("zero starts nothing", async () => {
    dailyRuns = 0;
    const repo = await newCheckedRepo();
    expect(await ready(repo, (await nextRow(repo)).row)).toBe("held");
    expect(starter.calls).toEqual([]);
  });

  it("two sweeps at once with one place left start one check: the second finds the stage's lock held", async () => {
    const repo = await newCheckedRepo();
    const { row } = await nextRow(repo);
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE verify_deploy_orders SET state = 'succeeded', exit_code = 0, finished_at = now() WHERE verify_row_id = $1", [row.id]);
    await admin.query("COMMIT");
    let release = () => {};
    starter.wait = new Promise<void>((resolve) => (release = resolve));
    const sweep = () =>
      createVerifyStageSweep({
        pool: writerPool,
        host: { mergeCommit: async () => null, commit: async () => null, relation: async () => "unknown" },
        health: async () => ({ kind: "ok", commit: row.merge_sha }),
        list: async () => [{ account_id: a.accountId, repo_id: repo }],
        ...createVerifyRun(deps()),
      })();
    const one = sweep();
    while (starter.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
    expect(await sweep()).toMatchObject({ idle: "busy", started: 0 });
    release();
    expect(await one).toMatchObject({ started: 1 });
    expect(starter.calls).toHaveLength(1);
    expect(await count(repo)).toBe(1);
  });
});

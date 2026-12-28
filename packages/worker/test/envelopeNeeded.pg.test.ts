import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { plannedFixture, row, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { handleApiRequest } from "@fx/api/src/handler.js";
import { ROUTES } from "@fx/api/src/routes/index.js";
import { envelopeDeps } from "@fx/api/src/routes/proposal-envelopes.js";
import { SandboxTarget, buildExecutionRun } from "@fx/runner";
import { createSandboxTargetHarness } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { createSeatResolver } from "../src/seat.js";

/**
 * [pg] The item read's `needed_usd` against the real admission: the limit is raised through the real route to that figure, then every waiting child is seated by
 * the real seat resolver and admitted by the sandbox target's own `admit` (which calls `reserve()`), all holds open at once. One cent less and one is refused.
 */
describe("needed_usd is what the waiting first runs are admitted with [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool, writerPool: Pool, appPool: Pool, opsPool: Pool;
  let admin: PoolClient;
  const savedOperator = envelopeDeps.isOperatorAccount;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = "s".repeat(32);
  });
  afterAll(async () => {
    envelopeDeps.isOperatorAccount = savedOperator;
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool]) await p.end();
  });

  interface Case {
    /** How many children wait; a child that depends on a sibling is not waiting on the limit, so one waiting child is `a` with `b` behind it. */
    waiting: number;
    spentUsd: number;
    operator?: boolean;
    computeHistory?: boolean;
    mode?: string;
  }

  async function world(c: Case): Promise<PlannedFixture> {
    const table = c.waiting === 1 ? [row("a"), row("b", "Title of b", ["a"])] : Array.from({ length: c.waiting }, (_, i) => row(`k${i}`));
    const f = await plannedFixture(admin, appPool, { table, envelopeUsd: 0.0001, weeklyUsd: null, dial: null });
    await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [f.t.accountId]);
    await admin.query("UPDATE repos SET execution_mode = $2, gh_owner = 'acme', gh_name = 'docs', settings = '{}'::jsonb WHERE id = $1", [f.t.repoId, c.mode ?? "sandbox"]);
    if (c.spentUsd > 0) {
      const run = await runRow(f, f.parent, "project-manager", "succeeded");
      await admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', $3, $2)", [f.t.accountId, run, c.spentUsd]);
    }
    if (c.computeHistory) {
      for (let i = 0; i < 12; i += 1) {
        const run = await runRow(f, null, "executor", "succeeded");
        await admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'compute', 'sandbox', 0.05, $2)", [f.t.accountId, run]);
      }
    }
    envelopeDeps.isOperatorAccount = () => c.operator === true;
    return f;
  }
  const runRow = async (f: PlannedFixture, itemId: string | null, role: string, status: string): Promise<string> =>
    (await admin.query<{ id: string }>("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'local', $4) RETURNING id", [f.t.accountId, itemId, role, status])).rows[0]!.id;

  async function call(f: PlannedFixture, method: string, path: string, body?: unknown): Promise<unknown> {
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(f.t)}` });
    if (body !== undefined) {
      headers.set("content-type", "application/json");
      headers.set("origin", "http://localhost");
    }
    const res = await handleApiRequest(new Request(`http://localhost/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), appPool, opsPool, ROUTES);
    expect(res.status, `${method} ${path}`).toBe(200);
    return res.json();
  }
  type Envelope = { waiting_items: number; needed_usd: number | null; next_run_need_usd: number; spent_usd: number };
  const read = async (f: PlannedFixture) => ((await call(f, "GET", `/work-items/${f.parent}`)) as { envelope: Envelope }).envelope;
  const raise = (f: PlannedFixture, amount: number) => call(f, "PUT", `/envelopes/${f.envelope}`, { amount_usd: amount });

  /** The child's first run as the product makes it: pinned to the envelope, seated, and admitted. The hold stays open. */
  async function admit(f: PlannedFixture, childId: string, role: string, operator: boolean): Promise<string> {
    await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [childId, f.envelope]);
    const seat = await createSeatResolver({ pool: writerPool, isOperatorAccount: () => operator })({ accountId: f.t.accountId, role, workItemId: childId });
    if (!seat.ok) throw new Error(`seat refused: ${seat.reason}`);
    const runId = await runRow(f, childId, role, "pending");
    const harness = createSandboxTargetHarness(writerPool);
    const target = new SandboxTarget({ ...harness.deps, ...(operator && { operatorToken: () => "operator-token" }) });
    const result = await target.admit(buildExecutionRun(runId, { ...seat.seat, accountId: f.t.accountId, role, workItemId: childId, prompt: "go" }), admin);
    return result.admitted ? "admitted" : result.reason;
  }
  async function admitAll(f: PlannedFixture, children: string[], role: string, operator: boolean): Promise<string[]> {
    const out: string[] = [];
    for (const child of children) out.push(await admit(f, child, role, operator));
    return out;
  }
  const waitingKids = (f: PlannedFixture, c: Case): string[] => (c.waiting === 1 ? [f.kids.a!] : Object.values(f.kids));

  const CASES: [string, Case][] = [
    ["own model key, 1 waiting, something already spent", { waiting: 1, spentUsd: 37.13 }],
    ["own model key, 4 waiting, nothing spent", { waiting: 4, spentUsd: 0 }],
    ["own model key, 2 waiting, something already spent", { waiting: 2, spentUsd: 17.37 }],
    ["operator subscription, compute history", { waiting: 1, spentUsd: 37.13, operator: true, computeHistory: true }],
    ["operator subscription, no compute history, 2 waiting", { waiting: 2, spentUsd: 37.13, operator: true }],
  ];

  it.each(CASES)("%s: every waiting child is admitted at exactly needed_usd, and not all at one cent less", async (_name, c) => {
    for (const shortBy of [0, 0.01]) {
      const f = await world(c);
      const before = await read(f);
      expect(before.waiting_items).toBe(c.waiting);
      await raise(f, Math.round((before.needed_usd! - shortBy) * 100) / 100);
      const after = await read(f);
      expect(after.waiting_items).toBe(shortBy === 0 ? 0 : 1);
      const results = await admitAll(f, waitingKids(f, c), "executor", c.operator === true);
      if (shortBy === 0) expect(results).toEqual(Array(c.waiting).fill("admitted"));
      else expect(results.filter((r) => r === "envelope_exceeded")).toHaveLength(1);
    }
  });

  it("with room for one of two, only the other is counted as waiting, and needed_usd still covers both", async () => {
    const c = { waiting: 2, spentUsd: 0 };
    const f = await world(c);
    const before = await read(f);
    await raise(f, Math.ceil((before.needed_usd! / 2) * 100) / 100);
    expect(await read(f)).toMatchObject({ waiting_items: 1, needed_usd: before.needed_usd });
    expect((await admitAll(f, waitingKids(f, c), "executor", false)).sort()).toEqual(["admitted", "envelope_exceeded"]);
  });

  it("a follow-up a person made into an item is counted, at what its first run (the project manager's short Spec) is admitted with", async () => {
    const followUp = async (): Promise<[PlannedFixture, string]> => {
      const f = await world({ waiting: 1, spentUsd: 0 });
      // The first planned part has started and the second waits for it.
      await runRow(f, f.kids.a!, "executor", "succeeded");
      const followUpId = (
        await admin.query<{ id: string }>(
          "INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id",
          [f.t.accountId, f.parent, createHash("sha256").update(randomUUID()).digest("hex")],
        )
      ).rows[0]!.id;
      // A person in the session: the definer writes the `follow_up.made_item` row the dial holds the child on.
      // The project manager's run costs its own cap, so a figure priced as the executor's build does not admit it.
      await admin.query("INSERT INTO run_limits (account_id, role, per_run_usd) VALUES ($1, 'project-manager', 45)", [f.t.accountId]);
      const made = await withTenant(appPool, f.t.accountId, f.t.userId, (c) => c.query<{ o_child_id: string }>("SELECT * FROM follow_up_child_create($1)", [followUpId]));
      // While a planned part is unfinished the follow-up waits for order, not for money: the figure is what the next starts could take.
      expect(await read(f)).toMatchObject({ waiting_items: 0, needed_usd: null });
      await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = ANY($1::uuid[])", [Object.values(f.kids)]);
      // With the parts finished only the money and a person's Approve hold it: it is counted.
      return [f, made.rows[0]!.o_child_id];
    };
    for (const shortBy of [0, 0.01]) {
      const [f, child] = await followUp();
      const before = await read(f);
      expect(before.waiting_items).toBe(1);
      await raise(f, Math.round((before.needed_usd! - shortBy) * 100) / 100);
      expect(await admit(f, child, "project-manager", false)).toBe(shortBy === 0 ? "admitted" : "envelope_exceeded");
    }
  });

  it("a runner repository holds no reservation for the build: needed_usd is the launch check's price per waiting child", async () => {
    const f = await world({ waiting: 2, spentUsd: 0, mode: "runner_local" });
    const before = await read(f);
    expect(before.waiting_items).toBe(2);
    expect(before.needed_usd).toBeCloseTo(Math.ceil(2 * before.next_run_need_usd * 100) / 100, 6);
  });
});

import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { plannedFixture, row, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { approveSubItem } from "@fx/core/src/decisions/approveSubItem.js";
import { handleApiRequest } from "@fx/api/src/handler.js";
import { ROUTES } from "@fx/api/src/routes/index.js";
import { envelopeDeps } from "@fx/api/src/routes/proposal-envelopes.js";
import { childFirstRunUsd } from "@fx/pipeline";
import { SandboxTarget, buildExecutionRun, operatorMode } from "@fx/runner";
import { envelopeRunUsd } from "@fx/spend";
import { autoStartOptions } from "../../../apps/web/lib/autoStartPrice.js";
import { createSandboxTargetHarness } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { createAutoStartSweep } from "../src/autoStartSweep.js";
import { createEnvelopeAsk } from "../src/envelopeAsk.js";
import { createSeatResolver } from "../src/seat.js";

/**
 * [pg] The launch check of a split item's pieces against the real admission. A piece is launched by the product's own check (the one apps/web gives the worker), then
 * seated by the real seat resolver and admitted by the sandbox target's `admit`, which calls `reserve()`. The expected figures come from the seat, never from the check.
 */
const LOGIN = "test_worker_child_room_login";
const tt = (usd: number): number => Math.round(usd * 10_000);

describe("a piece the launch check accepts is admitted by reserve() [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool, writerPool: Pool, appPool: Pool, opsPool: Pool, receiptPool: Pool;
  let admin: PoolClient;
  const saved = { operator: envelopeDeps.isOperatorAccount, env: ["FX_OPERATOR_SUBSCRIPTION", "FX_OPERATOR_ACCOUNT_IDS", "FX_OPERATOR_CLAUDE_OAUTH_TOKEN"].map((name) => [name, process.env[name]] as const) };
  const accounts: string[] = [];
  const child = autoStartOptions.child!;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = "s".repeat(32);
  });
  afterAll(async () => {
    envelopeDeps.isOperatorAccount = saved.operator;
    for (const [name, value] of saved.env) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    for (const p of [adminPool, receiptPool, writerPool, appPool, opsPool]) await p.end();
  });

  // The passes of other suites read every account in the shared database, so nothing is left waiting behind.
  afterEach(async () => void (await admin.query("UPDATE work_items SET stage = 'merged' WHERE account_id = ANY($1::uuid[]) AND stage = 'triaged'", [accounts])));

  interface World { f: PlannedFixture; operator: boolean; keys: string[] }

  /** A parent with `pieces` independent pieces and $3.17 already spent on its limit. */
  async function world(o: { pieces?: number; mode?: string; operator?: boolean; dial?: "act" | null } = {}): Promise<World> {
    const keys = Array.from({ length: o.pieces ?? 1 }, (_, i) => `k${i}`);
    // A Planned PRs table makes children only from two rows up, so a single waiting piece has a second one behind it.
    const table = keys.length === 1 ? [row("k0"), row("behind", "Title of behind", ["k0"])] : keys.map((k) => row(k));
    const f = await plannedFixture(admin, appPool, { table, envelopeUsd: 500, weeklyUsd: o.dial ? 500 : null, dial: o.dial ?? null });
    await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [f.t.accountId]);
    await admin.query("UPDATE repos SET execution_mode = $2, gh_owner = 'acme', gh_name = 'docs', settings = '{}'::jsonb WHERE id = $1", [f.t.repoId, o.mode ?? "sandbox"]);
    await admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', 3.17, $2)", [f.t.accountId, f.pmRun]);
    accounts.push(f.t.accountId);
    const operator = o.operator === true;
    // The check reads the deploy's operator setting as apps/web does; the token is a made-up value of the right shape.
    process.env.FX_OPERATOR_SUBSCRIPTION = "on";
    process.env.FX_OPERATOR_ACCOUNT_IDS = operator ? f.t.accountId : "";
    process.env.FX_OPERATOR_CLAUDE_OAUTH_TOKEN = ["sk", "ant", "oat01", "x".repeat(95)].join("-");
    expect(operatorMode(process.env, f.t.accountId).active).toBe(operator);
    envelopeDeps.isOperatorAccount = () => operator;
    return { f, operator, keys };
  }
  const seatOf = async (w: World, childId: string, role: string) => {
    const seat = await createSeatResolver({ pool: writerPool, isOperatorAccount: () => w.operator })({ accountId: w.f.t.accountId, role, workItemId: childId });
    if (!seat.ok) throw new Error(`seat refused: ${seat.reason}`);
    return seat.seat;
  };
  /**
   * What admission counts against the limit for this piece's first run, read from the seat that run would get. Never under the price estimate: an operator
   * run holds that estimate itself, rounded per part, which can be $0.0001 under the estimate rounded up as a whole.
   */
  async function reserved(w: World, childId: string, role = "executor"): Promise<number> {
    await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [childId, w.f.envelope]);
    const spend = (await seatOf(w, childId, role)).spend;
    await admin.query("UPDATE work_items SET envelope_id = NULL WHERE id = $1", [childId]);
    const held = envelopeRunUsd(spend)!;
    const price = await launchPrice(w);
    expect(held).toBeGreaterThan(price - 0.00015);
    return Math.max(held, price);
  }
  const launchPrice = (w: World) => withTenant(appPool, w.f.t.accountId, w.f.t.userId, (c) => childFirstRunUsd(c, { accountId: w.f.t.accountId, repoId: w.f.t.repoId }));
  let version = 1;
  const setLimit = (w: World, usd: number) =>
    admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, NULL, 'batch', $3, $4, $5)", [w.f.envelope, w.f.t.accountId, usd, ++version, w.f.t.userId]);
  /** The limit that leaves exactly `room` beside what is spent, `cents` short of it. */
  const leave = (w: World, room: number, cents = 0) => setLimit(w, (tt(3.17) + tt(room) - cents * 100) / 10_000);
  const launch = (w: World, key: string) =>
    approveSubItem({ pool: receiptPool, principal: { accountId: w.f.t.accountId, userId: w.f.t.userId }, child }, { workItemId: w.f.parent, key }).then(
      () => "accepted",
      (e: { code?: string }) => e.code ?? "error",
    );
  async function admit(w: World, childId: string, role = "executor"): Promise<string> {
    const seat = await seatOf(w, childId, role);
    const runId = (await admin.query<{ id: string }>("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'local', 'pending') RETURNING id", [w.f.t.accountId, childId, role])).rows[0]!.id;
    const harness = createSandboxTargetHarness(writerPool);
    const target = new SandboxTarget({ ...harness.deps, ...(w.operator && { operatorToken: () => "operator-token" }) });
    const result = await target.admit(buildExecutionRun(runId, { ...seat, accountId: w.f.t.accountId, role, workItemId: childId, prompt: "go" }), admin);
    return result.admitted ? "admitted" : result.reason;
  }
  async function get(w: World, path: string): Promise<unknown> {
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(w.f.t)}` });
    const res = await handleApiRequest(new Request(`http://localhost/api/v1${path}`, { headers }), appPool, opsPool, ROUTES);
    expect(res.status, path).toBe(200);
    return res.json();
  }
  const cardCode = async (w: World, childId: string) => ((await get(w, `/work-items/${childId}/activity`)) as { child_launch?: { code: string | null } }).child_launch?.code ?? null;

  const sweepOf = () => createAutoStartSweep({ receiptPool, firstRunUsd: autoStartOptions.firstRunUsd, child, warn: () => {} });
  const offered = async (w: World) =>
    (await admin.query<{ options: { label: string }[] }>("SELECT options FROM decision_asks WHERE account_id = $1 AND work_item_id = $2 AND decision_type = 'spend_past_envelope'", [w.f.t.accountId, w.f.parent])).rows[0]?.options[0]?.label;

  const HOSTED: [string, { pieces: number; operator?: boolean }][] = [
    ["own model key, one piece", { pieces: 1 }],
    ["own model key, three waiting pieces", { pieces: 3 }],
    ["operator subscription, one piece", { pieces: 1, operator: true }],
    ["operator subscription, three waiting pieces", { pieces: 3, operator: true }],
  ];

  it.each(HOSTED)("hosted, %s: at the exact sum every piece is accepted and admitted", async (_name, o) => {
    const w = await world(o);
    const needs: number[] = [];
    for (const key of w.keys) needs.push(await reserved(w, w.f.kids[key]!));
    // The case only means something where admission holds more than the price estimate (an operator run holds its estimate, so there the two agree).
    if (!w.operator) expect(needs[0]!).toBeGreaterThan(await launchPrice(w));
    await leave(w, needs.reduce((a, b) => a + b, 0));
    for (const key of w.keys) expect(await launch(w, key)).toBe("accepted");
    for (const key of w.keys) expect(await admit(w, w.f.kids[key]!)).toBe("admitted");
  });

  it.each(HOSTED)("hosted, %s: one cent short the last piece is refused at the launch and on its card", async (_name, o) => {
    const w = await world(o);
    let sum = 0;
    for (const key of w.keys) sum += tt(await reserved(w, w.f.kids[key]!));
    await leave(w, sum / 10_000, 1);
    const last = w.keys.at(-1)!;
    for (const key of w.keys.slice(0, -1)) expect(await launch(w, key)).toBe("accepted");
    expect(await cardCode(w, w.f.kids[last]!)).toBe("parent_envelope_reached");
    expect(await launch(w, last)).toBe("parent_envelope_reached");
    await leave(w, sum / 10_000);
    expect(await cardCode(w, w.f.kids[last]!)).toBeNull();
    expect(await launch(w, last)).toBe("accepted");
  });

  it("a waiting follow-up is set aside at its own first run (the project manager's), not at a build's figure", async () => {
    for (const cents of [0, 1]) {
      const w = await world({ dial: "act" });
      // The project manager's run costs its own cap here, above the build's.
      await admin.query("INSERT INTO run_limits (account_id, role, per_run_usd) VALUES ($1, 'project-manager', 45)", [w.f.t.accountId]);
      const followUp = (
        await admin.query<{ id: string }>(
          "INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id",
          [w.f.t.accountId, w.f.parent, createHash("sha256").update(randomUUID()).digest("hex")],
        )
      ).rows[0]!.id;
      const made = (await withTenant(appPool, w.f.t.accountId, w.f.t.userId, (c) => c.query<{ o_child_id: string }>("SELECT * FROM follow_up_child_create($1)", [followUp]))).rows[0]!.o_child_id;
      const piece = w.f.kids.k0!;
      const sum = (tt(await reserved(w, piece)) + tt(await reserved(w, made, "project-manager"))) / 10_000;
      await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [made, w.f.envelope]); // launched, not started
      await leave(w, sum, cents);
      expect(await launch(w, "k0")).toBe(cents === 0 ? "accepted" : "parent_envelope_reached");
      if (cents === 0) {
        expect(await admit(w, made, "project-manager")).toBe("admitted");
        expect(await admit(w, piece)).toBe("admitted");
      } else {
        // The question offers the limit that covers the follow-up's figure beside this piece's own, not this piece's figure twice.
        expect(await sweepOf().gateChild(w.f.t.accountId, piece)).toMatchObject({ outcome: "no_room" });
        expect(await offered(w)).toBe(`Raise the limit to $${(Math.ceil((tt(3.17) + tt(sum)) / 100) / 100).toFixed(2)}`);
      }
    }
  });

  it("a piece of a runner repository placed in the cloud needs the reservation", async () => {
    for (const cents of [1, 0]) {
      const w = await world({ mode: "runner_local" });
      const piece = w.f.kids.k0!;
      await admin.query("UPDATE work_items SET placement = 'cloud' WHERE id = $1", [piece]);
      await leave(w, await reserved(w, piece), cents);
      expect(await launch(w, "k0")).toBe(cents === 0 ? "accepted" : "parent_envelope_reached");
      if (cents === 0) expect(await admit(w, piece)).toBe("admitted");
    }
  });

  it.each([
    ["a local-runner repository", "runner_local", null],
    ["a hosted repository's piece placed on a runner", "sandbox", "runner"],
  ])("%s: no reservation is made for the build, so the check still asks the price estimate", async (_name, mode, placement) => {
    const w = await world({ pieces: 2, mode });
    await admin.query("UPDATE work_items SET placement = $2 WHERE parent_id = $1", [w.f.parent, placement]);
    const price = await launchPrice(w);
    await leave(w, 2 * price, 1);
    expect(await launch(w, "k0")).toBe("accepted");
    expect(await launch(w, "k1")).toBe("parent_envelope_reached");
    await leave(w, 2 * price);
    expect(await launch(w, "k1")).toBe("accepted");
  });

  it("asks nothing when the piece can no longer be priced by the time the question is written, and asks once it can", async () => {
    const w = await world({ pieces: 3, dial: "act" });
    const piece = w.f.kids.k2!;
    await leave(w, 1);
    const ask = createEnvelopeAsk(receiptPool);
    const raise = (room: typeof child.room) => ask({ accountId: w.f.t.accountId, workItemId: w.f.parent, runUsd: 50, childId: piece, room });
    expect(await raise(async () => ({ fits: false, remainingUsd: 0, priceUsd: null, waitingUsd: 0 }))).toBe("unpriced");
    expect(await offered(w)).toBeUndefined();
    expect(await raise(child.room)).toBe("raised");
  });

  it.each([1, 3])("the question a refused piece raises offers the limit that lets it start (%i pieces)", async (pieces) => {
    const w = await world({ pieces, dial: "act" });
    let sum = 0;
    for (const key of w.keys) sum += tt(await reserved(w, w.f.kids[key]!));
    await leave(w, sum / 10_000, 1);
    for (const key of w.keys.slice(0, -1)) expect(await launch(w, key)).toBe("accepted");
    const sweep = sweepOf();
    const last = w.f.kids[w.keys.at(-1)!]!;
    expect(await sweep.gateChild(w.f.t.accountId, last)).toMatchObject({ outcome: "no_room" });
    const limit = Math.ceil((tt(3.17) + sum) / 100) / 100;
    expect(await offered(w)).toBe(`Raise the limit to $${limit.toFixed(2)}`);
    // The card's figure for the same pieces is the one the question offers.
    expect(((await get(w, `/work-items/${w.f.parent}`)) as { envelope: { needed_usd: number | null } }).envelope.needed_usd).toBe(limit);
    await setLimit(w, limit);
    expect(await sweep.gateChild(w.f.t.accountId, last)).toMatchObject({ outcome: "started" });
    for (const key of w.keys) expect(await admit(w, w.f.kids[key]!)).toBe("admitted");
  });
});

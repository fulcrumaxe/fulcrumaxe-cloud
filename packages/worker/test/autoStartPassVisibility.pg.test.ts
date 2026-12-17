import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { plannedFixture, row, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import type { ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { childEnvelopeRoom } from "@fx/spend";
import { AUTOSTART_PASS_BUDGET_MS, createAutoStartSweep } from "../src/autoStartSweep.js";

/**
 * [pg] D#587 bug 169 (staging 12-17): a parent in `spec_ready`, a weekly auto-start limit above 0, the repo's dial at `act`, the first planned PR merged, room under the
 * parent's limit: the second planned PR stayed Triaged through six passes and the log said nothing about it. The pass has a time budget; the children that a pass reached
 * first (the ones held every time) used it, the budget stop left no line, and no count of what a pass listed was kept anywhere.
 */
const LOGIN = "fx_autostart_visibility_test";
const PRICE = 1;

describe("the dial's pass names what it did with the children it listed [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool; let admin: PoolClient; let receiptPool: Pool; let appPool: Pool;
  const room: ChildLaunchDeps["room"] = async (client, input) => {
    const r = await childEnvelopeRoom(client, { accountId: input.accountId, envelopeId: input.envelopeId, childId: input.childId, firstRunUsd: PRICE });
    return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: PRICE };
  };
  const child: ChildLaunchDeps = { buildSupported: true, room };
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = LOGIN; u.password = "";
    receiptPool = createPool(u.toString());
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => { admin.release(); await Promise.all([adminPool.end(), receiptPool.end(), appPool.end()]); });

  const TABLE = [row("first", "First"), row("second", "Second", ["first"])];
  /** The staging shape: parent at spec_ready, weekly limit 49, dial act, room under the parent's limit; `first` has run. */
  async function shape(merged: boolean): Promise<PlannedFixture> {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 150, table: TABLE, dial: "act", weeklyUsd: 49 });
    await admin.query(`UPDATE work_items SET stage = 'spec_ready' WHERE id = $1`, [f.parent]);
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'succeeded')`, [f.t.accountId, f.kids.first]);
    if (merged) await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [f.kids.first]);
    return f;
  }
  const requests = async (f: PlannedFixture, key: string) =>
    (await admin.query(`SELECT 1 FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'`, [f.kids[key]])).rowCount;
  const make = (over: { now?: () => Date; random?: () => number } = {}) => {
    const lines: string[] = [];
    const sweep = createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child, warn: (l) => lines.push(l), ...over });
    const events = (name: string) => lines.map((l) => JSON.parse(l)).filter((l) => l.event === name);
    return { sweep, lines, events };
  };

  it("starts the second planned PR once the first merged, and the pass line counts what it listed and started", async () => {
    const f = await shape(true);
    const { sweep, events } = make();
    const counts = await sweep.sweepAutoStart();
    expect(await requests(f, "second")).toBe(1);
    expect(counts.children?.started).toBeGreaterThanOrEqual(1);
    const [pass] = events("auto_start.pass");
    expect(pass.children.listed).toBeGreaterThanOrEqual(1);
    expect(pass.children.started).toBe(counts.children!.started);
    expect(pass.children.cut_short).toBe(0);
    expect(JSON.stringify(pass)).not.toContain(f.kids.second);
  });

  it("a pass with nothing listed still leaves its line (a pass that does nothing says so)", async () => {
    const { sweep, events } = make();
    await sweep.sweepAutoStart();
    expect(events("auto_start.pass")).toHaveLength(1);
  });

  describe("when earlier children use the pass's time budget", () => {
    /** A clock that moves forward on every read, so a few children are all the budget holds. */
    const slowClock = () => { let t = Date.parse("2026-12-17T16:40:00Z"); return () => new Date((t += AUTOSTART_PASS_BUDGET_MS / 2 + 1)); };
    it("the pass says it ran out of time and how many it did not reach (it was silent)", async () => {
      const waiting = await shape(false); // listed and held (waits on `first`) on every pass, ahead of the target
      const target = await shape(true);
      const { sweep, events } = make({ now: slowClock(), random: () => 0 });
      const counts = await sweep.sweepAutoStart();
      expect(waiting.kids.second).toBeDefined();
      expect(counts.children?.cut_short).toBeGreaterThan(0);
      expect(events("auto_start.pass_cut_short")).toContainEqual({ event: "auto_start.pass_cut_short", pass: "children", not_reached: counts.children!.cut_short });
      expect(events("auto_start.pass")[0].children.cut_short).toBe(counts.children!.cut_short);
      expect(await requests(target, "second")).toBe(0);
    });

    it("rotation processes each listed child exactly once (none twice, none missed), and the pass line's listed equals the lister's count", async () => {
      for (let i = 0; i < 3; i++) await shape(false);
      const target = await shape(true);
      const names = (await receiptPool.query(`SELECT child_id FROM planned_pr_child_list_due(200)`)).rows.map((r) => r.child_id as string);
      expect(new Set(names).size).toBe(names.length);
      const gated: string[] = [];
      const lines: string[] = [];
      // Count the gate's transactions per child through the advisory lock every gate takes first.
      const seen = new Map<string, number>();
      const wrapped = new WeakSet<object>();
      const spy = new Proxy(receiptPool, { get: (t, k) => (k === "connect" ? async () => {
        const client = await t.connect();
        // The pool hands the same client out again: wrap it once.
        if (wrapped.has(client)) return client;
        wrapped.add(client);
        const q = client.query.bind(client) as (...a: unknown[]) => unknown;
        (client as unknown as { query: unknown }).query = (...a: unknown[]) => {
          const text = typeof a[0] === "string" ? a[0] : "";
          const params = Array.isArray(a[1]) ? a[1] : [];
          // Every gate decision starts with the launch rule's blocker for the child it is deciding.
          if (text.includes("planned_pr_child_blocker($1::uuid")) { const id = String(params[0]); seen.set(id, (seen.get(id) ?? 0) + 1); gated.push(id); }
          return q(...a);
        };
        return client;
      } : (() => { const v = (t as unknown as Record<string | symbol, unknown>)[k]; return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v; })()) });
      const counted = createAutoStartSweep({ receiptPool: spy, firstRunUsd: async () => PRICE, child, warn: (l) => lines.push(l), random: () => 0.5 });
      await counted.sweepAutoStart();
      const pass = lines.map((l) => JSON.parse(l)).find((l) => l.event === "auto_start.pass");
      expect(pass.children.listed).toBe(names.length);
      for (const id of names) expect(seen.get(id)).toBe(1);
      expect(gated.filter((id) => names.includes(id))).toHaveLength(names.length);
      expect(await requests(target, "second")).toBe(1);
    });

    /** A pool whose lister answers can be replaced, and a clock that jumps only while a chosen part runs. */
    function slowPart(over: { part: "proposals" | "follow_ups"; fake: Array<Record<string, unknown>> }) {
      let slow = false;
      let t = Date.parse("2026-12-17T16:40:00Z");
      const now = () => new Date((t += slow ? AUTOSTART_PASS_BUDGET_MS + 1 : 1));
      const marker = over.part === "proposals" ? "proposal_gate_list_due" : "follow_up_child_list_due";
      const pool = new Proxy(receiptPool, { get: (target, k) => {
        if (k === "query") {
          return async (...a: unknown[]) => {
            const text = typeof a[0] === "string" ? a[0] : "";
            if (text.includes(marker)) { slow = true; return { rows: over.fake, rowCount: over.fake.length }; }
            slow = false;
            return (target.query as (...x: unknown[]) => unknown).apply(target, a);
          };
        }
        const v = (target as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      } });
      return { pool: pool as Pool, now };
    }
    const fakeRow = (key: string) => ({ account_id: "00000000-0000-4000-8000-000000000001", [key]: "00000000-0000-4000-8000-000000000002", verified_at: new Date(), created_at: new Date() });

    it("a proposal pass that runs out of time says so, and the child passes after it still run on their own budget", async () => {
      const target = await shape(true);
      const { pool, now } = slowPart({ part: "proposals", fake: [fakeRow("proposal_id"), fakeRow("proposal_id")] });
      const lines: string[] = [];
      const sweep = createAutoStartSweep({ receiptPool: pool, firstRunUsd: async () => PRICE, child, warn: (l) => lines.push(l), now, random: () => 0.999999 });
      const counts = await sweep.sweepAutoStart();
      const events = lines.map((l) => JSON.parse(l));
      expect(counts.cut_short).toBe(2);
      expect(events).toContainEqual({ event: "auto_start.pass_cut_short", pass: "proposals", not_reached: 2 });
      expect(events.find((e) => e.event === "auto_start.pass").proposals.cut_short).toBe(2);
      expect(counts.children).toBeDefined();
      expect(await requests(target, "second")).toBe(1);
    });

    it("a follow-up pass that runs out of time says so and reports its counts in the pass line", async () => {
      const { pool, now } = slowPart({ part: "follow_ups", fake: [fakeRow("follow_up_id"), fakeRow("follow_up_id"), fakeRow("follow_up_id")] });
      const lines: string[] = [];
      const sweep = createAutoStartSweep({ receiptPool: pool, firstRunUsd: async () => PRICE, child, followUp: { childStartSupported: true }, warn: (l) => lines.push(l), now });
      const counts = await sweep.sweepAutoStart();
      const events = lines.map((l) => JSON.parse(l));
      expect(counts.follow_ups).toMatchObject({ listed: 3, cut_short: 3, made: 0 });
      expect(events).toContainEqual({ event: "auto_start.pass_cut_short", pass: "follow_ups", not_reached: 3 });
      expect(events.find((e) => e.event === "auto_start.pass").follow_ups).toMatchObject({ listed: 3, cut_short: 3 });
      expect(counts.follow_up_launches).toBeDefined();
    });

    it("the pass does not always begin at the same child: a later child is reached when the pass begins elsewhere", async () => {
      await shape(false);
      const target = await shape(true);
      // The newest listed child is the last in the list; a pass that begins there reaches it before the budget is gone.
      const { sweep } = make({ now: slowClock(), random: () => 0.999999 });
      await sweep.sweepAutoStart();
      expect(await requests(target, "second")).toBe(1);
    });
  });
});

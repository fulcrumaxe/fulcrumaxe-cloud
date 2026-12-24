import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { plannedFixture, row, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { answerAsk } from "@fx/core/src/decisions/answer.js";
import { approveSubItem } from "@fx/core/src/decisions/approveSubItem.js";
import { listPendingAsks } from "@fx/core/src/decisions/pending.js";
import { closeSpendAskIfDone } from "@fx/core/src/decisions/spendAskState.js";
import { childEnvelopeRoom } from "@fx/spend";
import { sweepAskWithdrawals } from "../src/askWithdrawSweep.js";
import { createEnvelopeAsk } from "../src/envelopeAsk.js";
import { createItemEnvelopeRaiser } from "../src/envelopeRaise.js";
import { createResumeModule } from "../src/resumeDecision.js";
import { sweepSpendAsks } from "../src/spendAskSweep.js";

/** D#6 [pg]: a "raise the limit or stop" question closes by itself once nothing waits on it, says what is true while it stays, and a late press starts nothing. */
const LOGIN = "test_worker_spend_ask_close_login";

describe("spending questions close themselves [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool, appPool: Pool, receiptPool: Pool, runnerPool: Pool;
  let admin: PoolClient;
  const accounts: string[] = [];

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    runnerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, appPool, receiptPool, runnerPool]) await p.end();
  });
  // Other suites' passes read every account in the shared database, so nothing is left waiting or open behind.
  afterEach(async () => {
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE account_id = ANY($1::uuid[]) AND stage = 'triaged'", [accounts]);
    await admin.query("UPDATE decision_asks SET state = 'withdrawn', withdrawn_reason = 'item_closed' WHERE account_id = ANY($1::uuid[]) AND state IN ('open', 'overdue')", [accounts]);
  });

  /** A split parent with pieces k0 and k1, $3.10 spent on a $3.50 limit. The pieces are not launched. */
  async function world(table = [row("k0"), row("k1")]): Promise<PlannedFixture> {
    const f = await plannedFixture(admin, appPool, { table, envelopeUsd: 3.5, weeklyUsd: null, dial: null });
    await admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', 3.1, $2)", [f.t.accountId, f.pmRun]);
    accounts.push(f.t.accountId);
    return f;
  }
  const price = 2;
  /** The launch check, with a fixed price of $2 a piece. */
  const room = async (client: PoolClient, i: { accountId: string; envelopeId: string; childId: string }) => {
    const r = await childEnvelopeRoom(client, { accountId: i.accountId, envelopeId: i.envelopeId, childId: i.childId, firstRunUsd: price });
    return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: price, waitingUsd: r.pendingItems * price };
  };
  const child = { buildSupported: true, room };
  /** The question as the released-pieces pass raises it for a piece with no room. It offers what is spent plus the price. */
  const raise = (f: PlannedFixture, key = "k0") => createEnvelopeAsk(receiptPool)({ accountId: f.t.accountId, workItemId: f.parent, runUsd: price, childId: f.kids[key]!, room });
  const asks = async (f: PlannedFixture) =>
    (await admin.query<{ id: string; state: string; withdrawn_reason: string | null; answered_option: string | null; rationale: string }>(
      "SELECT id, state, withdrawn_reason, answered_option, rationale FROM decision_asks WHERE account_id = $1 AND decision_type = 'spend_past_envelope' ORDER BY raised_at, id", [f.t.accountId])).rows;
  const open = async (f: PlannedFixture) => (await asks(f)).filter((a) => a.state === "open" || a.state === "overdue");
  const close = (f: PlannedFixture, askId: string) => closeSpendAskIfDone(receiptPool, f.t.accountId, askId);
  const tick = () => sweepSpendAsks({ pool: receiptPool, warn: () => {} });
  let version = 1;
  const setLimit = (f: PlannedFixture, usd: number) =>
    admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, NULL, 'batch', $3, $4, $5)", [f.envelope, f.t.accountId, usd, ++version, f.t.userId]);
  async function run(f: PlannedFixture, itemId: string, status: string, o: { role?: string; reserved?: boolean; age?: string } = {}): Promise<string> {
    const id = (await admin.query<{ id: string }>("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, created_at) VALUES ($1, $2, $3, 'local', $4, now() - $5::interval) RETURNING id", [f.t.accountId, itemId, o.role ?? "executor", status, o.age ?? "0"])).rows[0]!.id;
    if (o.reserved === true) await reserveFor(f, id);
    return id;
  }
  const reserveFor = (f: PlannedFixture, runId: string, usd = 0.01) =>
    admin.query("INSERT INTO spend_reservations (account_id, run_id, usd_reserved, state, budget, purpose) VALUES ($1, $2, $3, 'open', 'model', 'run')", [f.t.accountId, runId, usd]);
  const startBoth = async (f: PlannedFixture) => {
    for (const id of Object.values(f.kids)) await run(f, id, "succeeded");
  };
  const person = (f: PlannedFixture) => ({ accountId: f.t.accountId, userId: f.t.userId });
  const press = (f: PlannedFixture, askId: string, choice = "raise_limit") => answerAsk({ pool: receiptPool, principal: person(f), envelopeRaise: createItemEnvelopeRaiser(() => false) }, { askId, choice });
  const shown = async (f: PlannedFixture) => (await listPendingAsks({ pool: appPool, principal: person(f) })).asks;

  it("stays open while a piece waits, also once the limit covers it; closes as limit_covered when the pieces have started, with one audit row", async () => {
    const f = await world();
    expect(await raise(f)).toBe("raised");
    const ask = (await open(f))[0]!;
    expect(ask.rationale).toContain("When this was asked, this item had used $3.10 of its $3.50 limit, and its next step needed about $2.00 more. Parts not launched yet are not counted in that.");
    expect(await close(f, ask.id)).toBeNull();
    await setLimit(f, 90);
    expect(await close(f, ask.id)).toBeNull();
    await run(f, f.kids.k0!, "running", { reserved: true });
    expect(await close(f, ask.id)).toBeNull(); // k1 has not started
    await run(f, f.kids.k1!, "succeeded");
    expect(await close(f, ask.id)).toBe("limit_covered");
    expect((await asks(f))[0]).toMatchObject({ state: "withdrawn", withdrawn_reason: "limit_covered", answered_option: null });
    expect(await close(f, ask.id)).toBeNull();
    const audit = await admin.query("SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'decision_ask.closed'", [f.t.accountId]);
    expect(audit.rows).toEqual([{ actor: "system", payload: { ask_id: ask.id, work_item_id: f.parent, decision_type: "spend_past_envelope", reason: "limit_covered" } }]);
  });

  it("a piece at In progress is asked for itself once a raise has answered its parent's question and its build no longer fits", async () => {
    const f = await world();
    expect(await raise(f)).toBe("raised");
    const piece = f.kids.k1!;
    await admin.query("UPDATE work_items SET stage = 'in_progress', envelope_id = $2 WHERE id = $1", [piece, f.envelope]);
    await run(f, piece, "refused_spend");
    const ask = () => createEnvelopeAsk(receiptPool)({ accountId: f.t.accountId, workItemId: piece, runUsd: 100 });
    expect(await ask(), "the open question stands for it").toBe("already_asked");
    await setLimit(f, 90);
    expect(await ask()).toBe("raised");
    expect(await ask()).toBe("already_asked");
    expect((await open(f)).length).toBe(2);
  });

  it("finished work closes it as work_moved_on although the limit is still too low; an unstarted piece keeps it", async () => {
    const f = await world();
    await raise(f);
    const ask = (await open(f))[0]!;
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [f.kids.k0]);
    expect(await close(f, ask.id)).toBeNull();
    await admin.query("UPDATE work_items SET stage = 'closed' WHERE id = $1", [f.kids.k1]);
    expect(await close(f, ask.id)).toBe("work_moved_on");
  });

  it("a piece that ran and failed waits for a person, not for this question; a refused start keeps it open until a later run of that role starts", async () => {
    const f = await world();
    await raise(f);
    const ask = (await open(f))[0]!;
    await run(f, f.kids.k0!, "failed", { reserved: true });
    await run(f, f.kids.k1!, "failed", { reserved: true });
    await run(f, f.kids.k1!, "refused_spend", { role: "code-reviewer" });
    expect(await close(f, ask.id)).toBeNull();
    await run(f, f.kids.k1!, "succeeded"); // another role does not stand in for the refused one
    expect(await close(f, ask.id)).toBeNull();
    await run(f, f.kids.k1!, "pending", { role: "code-reviewer" }); // not reserved: nothing has started
    expect(await close(f, ask.id)).toBeNull();
    await run(f, f.kids.k1!, "succeeded", { role: "code-reviewer" });
    expect(await close(f, ask.id)).toBe("work_moved_on");
  });

  it("an item with no pieces stays until a run of it has started since the question", async () => {
    const f = await world();
    await admin.query("DELETE FROM work_items WHERE parent_id = $1", [f.parent]);
    expect(await createEnvelopeAsk(receiptPool)({ accountId: f.t.accountId, workItemId: f.parent, runUsd: price })).toBe("raised");
    const ask = (await open(f))[0]!;
    await setLimit(f, 90);
    expect(await close(f, ask.id)).toBeNull();
    await run(f, f.parent, "pending");
    expect(await close(f, ask.id)).toBeNull();
    await run(f, f.parent, "running", { reserved: true });
    expect(await close(f, ask.id)).toBe("limit_covered");
  });

  it("a stopped item's question is closed by the withdrawal sweep as item_halted", async () => {
    const f = await world();
    await raise(f);
    await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [f.parent]);
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
    expect((await asks(f))[0]).toMatchObject({ state: "withdrawn", withdrawn_reason: "item_halted" });
  });

  it("the withdrawal sweep does not take a refused or unreserved executor run for newer work, and still takes a started one", async () => {
    const f = await world();
    await raise(f);
    await run(f, f.parent, "refused_spend");
    await run(f, f.parent, "pending");
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
    expect(await open(f)).toHaveLength(1);
    await run(f, f.parent, "running");
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
    expect((await asks(f))[0]).toMatchObject({ state: "withdrawn", withdrawn_reason: "superseded" });
  });

  it("closed, then the limit is lowered: exactly one new question however often the tick and the refusal come round", async () => {
    const f = await world();
    await raise(f);
    await setLimit(f, 90);
    await startBoth(f);
    await tick();
    expect(await open(f)).toHaveLength(0);
    // A third piece's worth of work waits again and the limit no longer covers it.
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE work_item_id = $1", [f.kids.k1]);
    await setLimit(f, 3.5);
    for (let i = 0; i < 3; i++) {
      await raise(f, "k1");
      await tick();
    }
    expect(await asks(f)).toHaveLength(2);
    expect(await open(f)).toHaveLength(1);
  });

  it("closed under a version and refused again under the same version: asked anew once, not every time", async () => {
    const f = await world();
    await raise(f);
    const first = (await open(f))[0]!;
    await startBoth(f);
    expect(await close(f, first.id)).toBe("work_moved_on");
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE work_item_id = $1", [f.kids.k0]);
    expect(await raise(f)).toBe("raised");
    expect(await raise(f)).toBe("already_asked");
    await tick();
    expect(await open(f)).toHaveLength(1);
    expect((await admin.query("SELECT ask_id FROM envelope_pause_asks WHERE account_id = $1", [f.t.accountId])).rows).toEqual([{ ask_id: (await open(f))[0]!.id }]);
  });

  /** A question as rows from before this change can be: a second one open beside the first. */
  const olderStyleAsk = (f: PlannedFixture) =>
    withTenant(receiptPool, f.t.accountId, async (c) =>
      (await c.query<{ id: string }>(
        `SELECT decision_ask_raise('human_in_the_loop', 'spend_past_envelope', $1::uuid, $2::uuid, '[{"id":"raise_limit","label":"Raise the limit to $5.10"},{"id":"stop_item","label":"Stop this item"}]'::jsonb, 'raise_limit', 'because', '[]'::jsonb, 60, 'stop_and_flag', 0) AS id`,
        [f.parent, f.pmRun],
      )).rows[0]!.id);

  it("a new question under a new limit replaces the earlier one at once: one is open", async () => {
    const f = await world();
    await raise(f);
    await setLimit(f, 3.6);
    expect(await raise(f)).toBe("raised");
    expect((await asks(f)).map((a) => [a.state, a.withdrawn_reason])).toEqual([["withdrawn", "superseded"], ["open", null]]);
  });

  it("questions already open beside each other: the tick keeps only the newest while work waits", async () => {
    const f = await world();
    await raise(f);
    await olderStyleAsk(f);
    const newest = await olderStyleAsk(f);
    expect(await open(f)).toHaveLength(3);
    await tick();
    expect((await open(f)).map((a) => a.id)).toEqual([newest]);
    expect((await asks(f)).filter((a) => a.withdrawn_reason === "superseded")).toHaveLength(2);
  });

  // The tick reads every account's open questions in the shared database, so a test that reads only a few gives its own three ids no random (v4) id can fall between:
  // two below every one of them, one above.
  const [LOW_1, LOW_2, HIGH] = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002", "ffffffff-ffff-ffff-ffff-ffffffffffff"];
  const JUST_BELOW_HIGH = "ffffffff-ffff-ffff-ffff-fffffffffffe";
  /** An ask's id is frozen by a trigger; only the test moves it. */
  async function setAskId(from: string, to: string) {
    await admin.query("SET session_replication_role = replica");
    try {
      await admin.query("UPDATE decision_asks SET id = gen_random_uuid() WHERE id = $1", [to]); // an earlier test's closed question
      await admin.query("UPDATE decision_asks SET id = $2 WHERE id = $1", [from, to]);
    } finally {
      await admin.query("RESET session_replication_role");
    }
  }
  async function atTheEnds(f: PlannedFixture) {
    const ids = (await open(f)).map((a) => a.id);
    for (const [i, id] of [LOW_1, LOW_2, HIGH].entries()) await setAskId(ids[i]!, id!);
  }
  /** A question of somebody else's, open while the test reads. */
  async function somebodyElses() {
    const g = await world();
    await raise(g);
  }

  it("questions already open whose work moved on are all closed by one tick, even across batches and starting anywhere in the list", async () => {
    const f = await world();
    await raise(f);
    await olderStyleAsk(f);
    await olderStyleAsk(f);
    await setLimit(f, 90);
    await startBoth(f);
    await atTheEnds(f);
    await somebodyElses();
    const out = await sweepSpendAsks({ pool: receiptPool, warn: () => {}, batch: 1, from: JUST_BELOW_HIGH });
    expect(out.failed).toBe(0);
    expect(await open(f)).toHaveLength(0);
  });

  it("a tick that can only read some of them starts where it is told and wraps, so the last ids are reached", async () => {
    const f = await world();
    await raise(f);
    await olderStyleAsk(f);
    await olderStyleAsk(f);
    await setLimit(f, 90);
    await startBoth(f);
    await atTheEnds(f);
    await somebodyElses();
    const one = (from: string) => sweepSpendAsks({ pool: receiptPool, warn: () => {}, batch: 1, maxBatches: 1, from });
    await one(JUST_BELOW_HIGH); // reads the one after where it was told, not the first in the list
    expect((await open(f)).map((a) => a.id).sort()).toEqual([LOW_1, LOW_2]);
    await sweepSpendAsks({ pool: receiptPool, warn: () => {}, batch: 1, maxBatches: 3, from: JUST_BELOW_HIGH }); // nothing of this test's above: wraps to the lowest
    expect(await open(f)).toHaveLength(0);
  });

  // ---- After a refusal that leaves work waiting, exactly one question is open, whatever closed the earlier one. ----

  /** The refusal, the tick's two passes, three times over: the count of rows and of open ones. */
  async function rounds(f: PlannedFixture, again: () => Promise<unknown>) {
    for (let i = 0; i < 3; i++) {
      await again();
      await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
      await tick();
    }
    return { rows: (await asks(f)).length, open: (await open(f)).length };
  }
  const reasons = async (f: PlannedFixture) => (await asks(f)).map((a) => a.withdrawn_reason ?? a.state);

  it("asked again after item_closed: not while the item is finished, once when it is reopened", async () => {
    const f = await world();
    await raise(f);
    await admin.query("UPDATE work_items SET stage = 'closed' WHERE id = $1", [f.parent]);
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
    expect(await raise(f)).toBe("item_stopped");
    expect(await rounds(f, () => raise(f))).toEqual({ rows: 1, open: 0 });
    expect(await reasons(f)).toEqual(["item_closed"]);
    await admin.query("UPDATE work_items SET stage = 'spec_ready' WHERE id = $1", [f.parent]);
    expect(await rounds(f, () => raise(f))).toEqual({ rows: 2, open: 1 });
  });

  it("asked again after item_halted: not while the item is stopped, once when it goes on", async () => {
    const f = await world();
    await raise(f);
    await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [f.parent]);
    expect(await rounds(f, () => raise(f))).toEqual({ rows: 1, open: 0 });
    expect(await reasons(f)).toEqual(["item_halted"]);
    await admin.query("UPDATE work_items SET halted_at = NULL, halt_action_id = NULL WHERE id = $1", [f.parent]);
    expect(await rounds(f, () => raise(f))).toEqual({ rows: 2, open: 1 });
  });

  it("asked again after superseded: a refused executor run, then one that starts, then a refused review", async () => {
    const f = await world();
    await admin.query("DELETE FROM work_items WHERE parent_id = $1", [f.parent]);
    const refusal = () => createEnvelopeAsk(receiptPool)({ accountId: f.t.accountId, workItemId: f.parent, runUsd: price });
    await run(f, f.parent, "refused_spend");
    await refusal();
    await run(f, f.parent, "running", { reserved: true });
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
    expect(await reasons(f)).toEqual(["superseded"]);
    await run(f, f.parent, "refused_spend", { role: "code-reviewer" });
    expect(await rounds(f, refusal)).toEqual({ rows: 2, open: 1 });
  });

  it("the withdrawal sweep keeps the question while a refused review is unmet, however many executor runs start", async () => {
    const f = await world();
    await raise(f);
    await run(f, f.parent, "refused_spend", { role: "code-reviewer" });
    await run(f, f.parent, "running", { reserved: true });
    expect(await rounds(f, () => raise(f))).toEqual({ rows: 1, open: 1 });
  });

  it("asked again after work_moved_on and after limit_covered", async () => {
    for (const [limit, reason] of [[3.5, "work_moved_on"], [90, "limit_covered"]] as const) {
      const f = await world();
      await raise(f);
      if (limit !== 3.5) await setLimit(f, limit);
      await startBoth(f);
      await tick();
      expect(await reasons(f)).toEqual([reason]);
      await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE work_item_id = $1", [f.kids.k0]);
      if (limit !== 3.5) await setLimit(f, 3.5);
      expect(await rounds(f, () => raise(f))).toEqual({ rows: 2, open: 1 });
    }
  });

  it("answered keep-the-limit and refused again under the same limit: asked again, once", async () => {
    const f = await world();
    await raise(f);
    await setLimit(f, 5.1);
    await raise(f); // the piece fits now: nothing is written
    await press(f, (await open(f))[0]!.id);
    await run(f, f.kids.k0!, "running", { reserved: true });
    const spender = await run(f, f.parent, "succeeded", { role: "project-manager" });
    await admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', 1, $2)", [f.t.accountId, spender]);
    expect(await rounds(f, () => raise(f, "k1"))).toEqual({ rows: 2, open: 1 });
    const second = (await open(f))[0]!.id;
    await admin.query("UPDATE decision_asks SET state = 'answered', answered_option = 'raise_limit', answered_by = $2, answered_at = now() WHERE id = $1", [second, f.t.userId]);
    expect(await rounds(f, () => raise(f, "k1"))).toEqual({ rows: 3, open: 1 });
  });

  it("answered stop or deny: the person's answer stands, no question comes back under that limit", async () => {
    for (const choice of ["stop_item", "deny"]) {
      const f = await world();
      await raise(f);
      await press(f, (await open(f))[0]!.id, choice);
      expect(await rounds(f, () => raise(f))).toEqual({ rows: 1, open: 0 });
    }
  });

  // ---- Every sentence, in the states it can show in. ----
  const ASKED = "When this was asked, this item had used";
  const UNSTARTED = "This was asked under earlier figures, and some of the work has not started yet.";
  const NOBODY = "Nothing is waiting for this answer. This question closes by itself.";
  const COVERS = (usd: string) => `The current limit of ${usd} already covers what this question asked for.`;

  it("unchanged limit, work waiting: the dated text, no notice", async () => {
    const f = await world();
    await raise(f);
    expect((await shown(f))[0]).toMatchObject({ notice: null });
    expect((await shown(f))[0]!.rationale).toContain(ASKED);
  });

  it("limit changed and still below what was asked, work waiting", async () => {
    const f = await world();
    await raise(f);
    await setLimit(f, 4);
    expect((await shown(f))[0]).toMatchObject({ notice: null, rationale: "The limit was changed after this was asked. It is now $4.00, below the $5.10 this question asked for. Set the limit on the item, or stop the item." });
  });

  it("limit exactly what was asked, two pieces: claims only what is known, since the second is then refused", async () => {
    const f = await world();
    await raise(f);
    await setLimit(f, 5.1);
    const card = (await shown(f))[0]!;
    expect(card).toMatchObject({ notice: COVERS("$5.10"), rationale: UNSTARTED });
    const launch = (key: string) => approveSubItem({ pool: receiptPool, principal: person(f), child }, { workItemId: f.parent, key }).then(() => "accepted", (e: { code?: string }) => e.code ?? "error");
    expect(await launch("k0")).toBe("accepted");
    expect(await launch("k1")).toBe("parent_envelope_reached");
  });

  it("a piece waiting on a sibling: nothing waits for the answer, and nothing says it started", async () => {
    const f = await world([row("k0"), row("k1", "Second", ["k0"])]);
    await raise(f);
    await setLimit(f, 90);
    await run(f, f.kids.k0!, "running", { reserved: true });
    expect((await shown(f))[0]).toMatchObject({ notice: null, rationale: NOBODY });
    await expect(press(f, (await open(f))[0]!.id)).rejects.toMatchObject({ status: 409, code: "ask_moved_on" });
  });

  it("finished or started work: the same words, and the kept button has no notice", async () => {
    const f = await world();
    await raise(f);
    await setLimit(f, 90);
    await startBoth(f);
    const card = (await shown(f))[0]!;
    expect(card).toMatchObject({ notice: null, rationale: NOBODY });
    expect(card.options[0]!.label).toBe("Keep the $90.00 limit and continue");
  });

  it("a stopped item and an older duplicate answer a press with ask_moved_on", async () => {
    const f = await world();
    await raise(f);
    const first = (await open(f))[0]!.id;
    await setLimit(f, 3.6);
    await raise(f);
    await expect(press(f, first)).rejects.toMatchObject({ status: 409, code: "ask_moved_on" });
    const second = (await open(f))[0]!.id;
    await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [f.parent]);
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
    await expect(press(f, second)).rejects.toMatchObject({ status: 409, code: "ask_moved_on" });
  });

  it("a press that passed its check and then lost to the tick also gets ask_moved_on, and writes nothing", async () => {
    const f = await world();
    await raise(f);
    const id = (await open(f))[0]!.id;
    const real = createItemEnvelopeRaiser(() => false);
    const envelopeRaise: typeof real = async (client, input) => {
      const out = await real(client, input);
      await admin.query("UPDATE decision_asks SET state = 'withdrawn', withdrawn_reason = 'work_moved_on' WHERE id = $1", [id]);
      return out;
    };
    await expect(answerAsk({ pool: receiptPool, principal: person(f), envelopeRaise }, { askId: id, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "ask_moved_on" });
    expect((await admin.query("SELECT count(*)::int AS n FROM approval_envelopes WHERE id = $1", [f.envelope])).rows[0].n).toBe(1);
  });

  // ---- Runs that started nothing. ----

  it("a paused run has started nothing: the question stays, for a piece and for an item without pieces", async () => {
    const f = await world();
    await raise(f);
    const ask = (await open(f))[0]!;
    await run(f, f.kids.k0!, "paused", { reserved: true });
    await run(f, f.kids.k1!, "succeeded");
    expect(await close(f, ask.id)).toBeNull(); // the limit is still too low for it
    await setLimit(f, 90);
    expect(await close(f, ask.id)).toBe("limit_covered"); // it waits for a person now, not for money; never "work moved on"
    const g = await world();
    await admin.query("DELETE FROM work_items WHERE parent_id = $1", [g.parent]);
    await createEnvelopeAsk(receiptPool)({ accountId: g.t.accountId, workItemId: g.parent, runUsd: price });
    await run(g, g.parent, "paused");
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
    expect(await close(g, (await open(g))[0]!.id)).toBeNull();
  });

  it("a pending run holds its piece's price only as long as a start can take, and not at all once a sweep ended it", async () => {
    const f = await world();
    await setLimit(f, 3.1 + 2 * price - 0.01);
    const launch = (key: string) => approveSubItem({ pool: receiptPool, principal: person(f), child }, { workItemId: f.parent, key }).then(() => "accepted", (e: { code?: string }) => e.code ?? "error");
    expect(await launch("k0")).toBe("accepted");
    await run(f, f.kids.k0!, "pending", { age: "14 minutes" });
    expect(await launch("k1")).toBe("parent_envelope_reached");
    const h = await world();
    await setLimit(h, 3.1 + 2 * price - 0.01);
    const launchH = (key: string) => approveSubItem({ pool: receiptPool, principal: person(h), child }, { workItemId: h.parent, key }).then(() => "accepted", (e: { code?: string }) => e.code ?? "error");
    expect(await launchH("k0")).toBe("accepted");
    await run(h, h.kids.k0!, "pending", { age: "16 minutes" });
    expect(await launchH("k1")).toBe("accepted");
    const g = await world();
    await setLimit(g, 3.1 + 2 * price - 0.01);
    const launchG = (key: string) => approveSubItem({ pool: receiptPool, principal: person(g), child }, { workItemId: g.parent, key }).then(() => "accepted", (e: { code?: string }) => e.code ?? "error");
    expect(await launchG("k0")).toBe("accepted");
    await run(g, g.kids.k0!, "timed_out");
    expect(await launchG("k1")).toBe("accepted");
  });

  it("an answered question is never overwritten, and an answer racing the close has one winner", async () => {
    const f = await world();
    await raise(f);
    const ask = (await open(f))[0]!;
    await press(f, ask.id, "stop_item");
    await startBoth(f);
    expect(await close(f, ask.id)).toBeNull();
    const direct = await withTenant(receiptPool, f.t.accountId, (c) => c.query("SELECT decision_ask_withdraw_spend($1, 'work_moved_on') AS moved", [ask.id]));
    expect(direct.rows[0]).toEqual({ moved: false });
    expect((await asks(f))[0]).toMatchObject({ state: "answered", answered_option: "stop_item", withdrawn_reason: null });

    for (let i = 0; i < 4; i++) {
      const g = await world();
      await raise(g);
      const a = (await open(g))[0]!;
      const [answered, ...closes] = await Promise.allSettled([press(g, a.id, "stop_item"), close(g, a.id), close(g, a.id)]);
      const row0 = (await asks(g))[0]!;
      // A piece still waits, so no close may win.
      expect(answered.status).toBe("fulfilled");
      expect(closes).toEqual([{ status: "fulfilled", value: null }, { status: "fulfilled", value: null }]);
      expect(row0.state).toBe("answered");
      const h = await world();
      await raise(h);
      const b = (await open(h))[0]!;
      await startBoth(h);
      const both = await Promise.all([close(h, b.id), close(h, b.id)]);
      expect(both.filter((r) => r !== null)).toHaveLength(1);
      expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE account_id = $1 AND action = 'decision_ask.closed'", [h.t.accountId])).rows[0].n).toBe(1);
    }
  });

  it("the close definer is for the receipt login only and needs the session's own account", async () => {
    const f = await world();
    await raise(f);
    const ask = (await open(f))[0]!;
    await expect(appPool.query("SELECT decision_ask_withdraw_spend($1, 'superseded')", [ask.id])).rejects.toMatchObject({ code: "42501" });
    await expect(appPool.query("SELECT * FROM decision_ask_spend_open(NULL, 10)")).rejects.toMatchObject({ code: "42501" });
    await expect(receiptPool.query("SELECT decision_ask_withdraw_spend($1, 'superseded')", [ask.id])).rejects.toMatchObject({ code: "42501" });
    const other = await world();
    const moved = await withTenant(receiptPool, other.t.accountId, (c) => c.query("SELECT decision_ask_withdraw_spend($1, 'superseded') AS moved", [ask.id]));
    expect(moved.rows[0]).toEqual({ moved: false });
    await expect(withTenant(receiptPool, f.t.accountId, (c) => c.query("SELECT decision_ask_withdraw_spend($1, 'item_closed')", [ask.id]))).rejects.toMatchObject({ code: "22023" });
    expect(await open(f)).toHaveLength(1);
  });

  it("a press on a question nothing waits on answers nothing and says why, before and after the tick", async () => {
    const f = await world();
    await raise(f);
    const ask = (await open(f))[0]!;
    await setLimit(f, 90);
    await startBoth(f);
    await expect(press(f, ask.id)).rejects.toMatchObject({ status: 409, code: "ask_moved_on" });
    await expect(press(f, ask.id, "stop_item")).rejects.toMatchObject({ status: 409, code: "ask_moved_on" });
    expect((await admin.query("SELECT count(*)::int AS n FROM run_action_requests WHERE account_id = $1", [f.t.accountId])).rows[0].n).toBe(0);
    await tick();
    await expect(press(f, ask.id)).rejects.toMatchObject({ status: 409, code: "ask_moved_on" });
  });

  it("keeping the limit on a split item starts no run of the parent: the pieces are started by their own pass", async () => {
    const f = await world();
    await raise(f);
    const ask = (await open(f))[0]!;
    await setLimit(f, 90);
    await press(f, ask.id);
    const request = (await admin.query<{ id: string }>("SELECT id FROM run_action_requests WHERE kind = 'resume_decision' AND target_id = $1", [ask.id])).rows[0]!;
    await admin.query("UPDATE run_action_requests SET state = 'claimed', claimed_until = now() + interval '5 minutes', attempts = attempts + 1 WHERE id = $1", [request.id]);
    const startRun = vi.fn();
    const startFix = vi.fn();
    const out = await createResumeModule(runnerPool, { startRun, startFix, startAdvance: null }).performResumeDecision(request.id);
    expect(out).toMatchObject({ result: "done" });
    expect(startRun).not.toHaveBeenCalled();
    expect(startFix).not.toHaveBeenCalled();
  });

  it("a piece whose run has not reserved yet is counted once: before it reserves, after it, and when its start dies there", async () => {
    const f = await world();
    await setLimit(f, 3.1 + 2 * price - 0.01); // room for one piece and one cent less than two
    const launch = (key: string) =>
      approveSubItem({ pool: receiptPool, principal: person(f), child }, { workItemId: f.parent, key }).then(() => "accepted", (e: { code?: string }) => e.code ?? "error");
    expect(await launch("k0")).toBe("accepted");
    const first = await run(f, f.kids.k0!, "pending");
    expect(await launch("k1")).toBe("parent_envelope_reached");
    // It reserves less than the launch price: now the reservation is what counts, not the price as well.
    await reserveFor(f, first, 1.5);
    await setLimit(f, 3.1 + 1.5 + price);
    expect(await launch("k1")).toBe("accepted");
    const g = await world();
    await setLimit(g, 3.1 + 2 * price - 0.01);
    const launchG = (key: string) =>
      approveSubItem({ pool: receiptPool, principal: person(g), child }, { workItemId: g.parent, key }).then(() => "accepted", (e: { code?: string }) => e.code ?? "error");
    expect(await launchG("k0")).toBe("accepted");
    const dead = await run(g, g.kids.k0!, "pending");
    expect(await launchG("k1")).toBe("parent_envelope_reached");
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [dead]);
    await setLimit(g, 3.1 + 2 * price);
    expect(await launchG("k1")).toBe("accepted");
  });
});

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AskAnswerError, answerAsk } from "@fx/core/src/decisions/index.js";
import { createPool } from "@fx/db/src/pool.js";
import { isItemWaitingOnAnswer, raiseAsk, withdrawStaleAsks } from "@fx/db/src/decisionAsks.js";
import { writeReceipt } from "@fx/db/src/receiptWriter.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { changeEnvelope, currentEnvelope, envelopeAdmits } from "@fx/spend";
import { listPendingAsks } from "@fx/core/src/decisions/pending.js";
import { readRestackHold } from "@fx/core/src/work-items/restackHold.js";
import { getWorkItemActivity } from "@fx/core/src/work-items/activity.js";
import { createEnvelopeAsk } from "../src/envelopeAsk.js";
import { createItemEnvelopeRaiser, raiseItemEnvelope } from "../src/envelopeRaise.js";

/** Answering "raise the limit" on a spend_past_envelope ask writes the new envelope version, up to the figure the person was shown and no further. */
const INVOKER_LOGIN = "fx_envelope_raise_invoker_test";

describe("answering the envelope ask applies the raise [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${INVOKER_LOGIN}') THEN CREATE ROLE ${INVOKER_LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${INVOKER_LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = INVOKER_LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, receiptPool]) await p.end();
  });

  async function askedItem(a: SeedRefs, runUsd: number, scope: "item" | "weekly_autostart" = "item") {
    const itemId = randomUUID();
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, repo_id, amount_usd, version, created_by) VALUES ($1, $2, $5, $4, 0.5, 1, $3)`, [envelopeId, a.accountId, a.userId, scope === "item" ? a.repoId : null, scope]);
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, envelope_id) VALUES ($1, $2, $3, 'issue', 'internal', 'spec_ready', $4)`, [itemId, a.accountId, a.repoId, envelopeId]);
    const runId = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, ended_at) VALUES ($1, $2, $3, 'project-manager', 'local', 'succeeded', now())`, [runId, a.accountId, itemId]);
    await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id, budget) VALUES ($1, 'model', 'customer_gateway', 0.3, $2, 'model')`, [a.accountId, runId]);
    expect(await createEnvelopeAsk(receiptPool)({ accountId: a.accountId, workItemId: itemId, runUsd })).toBe("raised");
    const ask = (await admin.query(`SELECT id FROM decision_asks WHERE account_id = $1 AND work_item_id = $2 AND decision_type = 'spend_past_envelope'`, [a.accountId, itemId])).rows[0];
    return { itemId, envelopeId, askId: ask.id as string };
  }
  const versions = async (a: SeedRefs, envelopeId: string) => (await admin.query(`SELECT version, amount_usd::float AS amount, created_by FROM approval_envelopes WHERE account_id = $1 AND id = $2 ORDER BY version`, [a.accountId, envelopeId])).rows;
  const ctx = (a: SeedRefs, withRaiser = true) => ({ pool: receiptPool, principal: { accountId: a.accountId, userId: a.userId }, ...(withRaiser ? { envelopeRaise: raiseItemEnvelope } : {}) });

  it("writes the next version at the shown figure, authored by the person, and the next start is admitted", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    expect(await withTenant(receiptPool, a.accountId, (c) => envelopeAdmits(c, a.accountId, s.envelopeId, 0.4))).toBe(false);
    const out = await answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" });
    expect(out.answeredOption).toBe("raise_limit");
    expect(await versions(a, s.envelopeId)).toEqual([
      { version: 1, amount: 0.5, created_by: a.userId },
      { version: 2, amount: 0.7, created_by: a.userId },
    ]);
    expect(await withTenant(receiptPool, a.accountId, (c) => envelopeAdmits(c, a.accountId, s.envelopeId, 0.4))).toBe(true);
    const receipt = (await admin.query(`SELECT chosen FROM decision_receipts WHERE id = $1`, [out.receiptId])).rows[0];
    expect(receipt.chosen).toBe("raise_limit");
  });

  it("stopping the item raises nothing", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    await answerAsk(ctx(a), { askId: s.askId, choice: "stop_item" });
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1]);
  });

  it("a figure above what the account can still spend is refused, nothing is written and the ask stays open", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 900_000);
    await expect(answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "raise_over_budget" });
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1]);
    const ask = (await admin.query(`SELECT state FROM decision_asks WHERE id = $1`, [s.askId])).rows[0];
    expect(ask.state).toBe("open");
    expect((await admin.query(`SELECT 1 FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'spend_past_envelope'`, [s.itemId])).rows).toHaveLength(0);
  });

  it("an item on the weekly auto-start limit: answering never raises the account's week; raised where it is set, the same answer lets the item go on", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4, "weekly_autostart");
    await expect(answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "raise_weekly" });
    expect(await versions(a, s.envelopeId)).toEqual([{ version: 1, amount: 0.5, created_by: a.userId }]);
    expect((await admin.query(`SELECT state FROM decision_asks WHERE id = $1`, [s.askId])).rows[0].state).toBe("open");
    expect((await admin.query(`SELECT rationale FROM decision_asks WHERE id = $1`, [s.askId])).rows[0].rationale).toContain("weekly auto-start limit");
    // The person raises the week's limit themselves.
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'weekly_autostart', 2, 2, $3)`, [s.envelopeId, a.accountId, a.userId]);
    await answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" });
    expect((await versions(a, s.envelopeId)).map((v) => v.amount)).toEqual([0.5, 2]);
    expect((await admin.query(`SELECT state FROM decision_asks WHERE id = $1`, [s.askId])).rows[0].state).toBe("answered");
  });

  const state = async (askId: string) => (await admin.query(`SELECT state FROM decision_asks WHERE id = $1`, [askId])).rows[0].state as string;
  /** Moves the question into an earlier week. Its raise time is frozen for every caller, so the test's superuser turns the triggers off for this one write. */
  const lastWeek = async (askId: string) => {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(`UPDATE decision_asks SET raised_at = raised_at - interval '8 days', answer_due_at = answer_due_at - interval '8 days' WHERE id = $1`, [askId]);
    // The item's run stays older than the question.
    await admin.query(`UPDATE agent_runs SET created_at = created_at - interval '8 days' WHERE work_item_id = (SELECT work_item_id FROM decision_asks WHERE id = $1)`, [askId]);
    await admin.query("COMMIT");
  };
  const hold = (a: SeedRefs, itemId: string) => withTenant(receiptPool, a.accountId, (c) => readRestackHold(c, a.accountId, itemId));
  const shown = async (a: SeedRefs, askId: string) => (await listPendingAsks(ctx(a))).asks.find((x) => x.id === askId)!;

  it("on the weekly limit the button does not offer a raise: it leads to where the limit is set, and once set high enough it goes on", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4, "weekly_autostart");
    expect((await shown(a, s.askId)).options).toEqual([{ id: "raise_limit", label: "Change the weekly limit", opens: "weekly_limit" }, { id: "stop_item", label: "Stop this item" }]);
    // Changed, but to less than the figure: what is true is that it is still too low, not that the question stopped applying.
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'weekly_autostart', 0.6, 2, $3)`, [s.envelopeId, a.accountId, a.userId]);
    await expect(answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "raise_weekly" });
    expect((await shown(a, s.askId)).options[0]).toMatchObject({ label: "Change the weekly limit", opens: "weekly_limit" });
    expect((await shown(a, s.askId)).rationale).toContain("Change it in Autonomy");
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'weekly_autostart', 2, 3, $3)`, [s.envelopeId, a.accountId, a.userId]);
    expect((await shown(a, s.askId)).options[0]).toEqual({ id: "raise_limit", label: "Keep the $2.00 limit and continue" });
  });

  it("a weekly question from last week holds nothing, and answering it closes it without writing a limit", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4, "weekly_autostart");
    expect(await hold(a, s.itemId)).toBe("spend_question_open");
    await lastWeek(s.askId);
    expect(await hold(a, s.itemId)).toBeNull();
    expect((await shown(a, s.askId)).options[0]).toEqual({ id: "raise_limit", label: "Keep the $0.50 limit and continue" });
    expect((await shown(a, s.askId)).rationale).toContain("earlier week");
    await answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" });
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1]);
    expect(await state(s.askId)).toBe("answered");
  });

  it("a step that still does not fit in the new week is asked about anew, in place of last week's question", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4, "weekly_autostart");
    await lastWeek(s.askId);
    expect(await createEnvelopeAsk(receiptPool)({ accountId: a.accountId, workItemId: s.itemId, runUsd: 0.4 })).toBe("raised");
    expect(await state(s.askId)).toBe("withdrawn");
    expect(await hold(a, s.itemId)).toBe("spend_question_open");
    expect(await createEnvelopeAsk(receiptPool)({ accountId: a.accountId, workItemId: s.itemId, runUsd: 0.4 })).toBe("already_asked");
  });

  it("an item's own limit does not renew: last week's question still holds", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    await lastWeek(s.askId);
    expect(await hold(a, s.itemId)).toBe("spend_question_open");
  });

  it("without a raiser configured the raise is refused rather than recorded as a receipt that changes nothing", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    await expect(answerAsk(ctx(a, false), { askId: s.askId, choice: "raise_limit" })).rejects.toBeInstanceOf(AskAnswerError);
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1]);
  });

  it("a limit lowered or voided after the question was asked makes the old question stale: refused, nothing written, ask untouched", async () => {
    for (const amount of [0.4, 0]) {
      const a = await seedAccount(admin, randomUUID());
      const s = await askedItem(a, 0.4);
      await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', $3, 2, $4)`, [s.envelopeId, a.accountId, amount, a.userId]);
      await expect(answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "raise_stale" });
      expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1, 2]);
      expect((await admin.query(`SELECT state FROM decision_asks WHERE id = $1`, [s.askId])).rows[0].state).toBe("open");
      expect((await admin.query(`SELECT 1 FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'spend_past_envelope'`, [s.itemId])).rows).toHaveLength(0);
    }
  });

  it("a limit raised elsewhere to at least the figure since the question was asked: the answer closes the question and writes no limit", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 2, 2, $3)`, [s.envelopeId, a.accountId, a.userId]);
    await answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" });
    const cur = await withTenant(receiptPool, a.accountId, (c) => currentEnvelope(c, a.accountId, s.envelopeId));
    expect(cur).toEqual({ amountUsd: 2, version: 2 });
    expect((await admin.query(`SELECT state FROM decision_asks WHERE id = $1`, [s.askId])).rows[0].state).toBe("answered");
  });

  it("writes the same envelope.changed audit row a settings edit writes: both versions, both amounts, the envelope", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    await answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" });
    const rows = (await admin.query(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'envelope.changed'`, [a.accountId])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({ envelope_id: s.envelopeId, scope: "item", from_version: 1, to_version: 2, from: 0.5, to: 0.7 });
    expect(rows[0].actor).toBe(a.userId);
  });

  it("losing the race for the next version to a settings edit answers 409 raise_conflict and writes nothing", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    const lost: typeof raiseItemEnvelope = async () => "conflict";
    await expect(answerAsk({ ...ctx(a), envelopeRaise: lost }, { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "raise_conflict" });
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1]);
  });

  it("two asks on one item at different versions: the old one is refused, the current one applies", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 0.6, 2, $3)`, [s.envelopeId, a.accountId, a.userId]);
    expect(await createEnvelopeAsk(receiptPool)({ accountId: a.accountId, workItemId: s.itemId, runUsd: 0.5 })).toBe("raised");
    const newer = (await admin.query(`SELECT id FROM decision_asks WHERE account_id = $1 AND work_item_id = $2 AND id <> $3`, [a.accountId, s.itemId, s.askId])).rows[0].id as string;
    await expect(answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "ask_moved_on" }); // the newer question closed it
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1, 2]);
    await answerAsk(ctx(a), { askId: newer, choice: "raise_limit" });
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1, 2, 3]);
  });

  it("an item moved to a different envelope whose version equals the old ask's: refused", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 0.4);
    const other = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 0.5, 1, $3)`, [other, a.accountId, a.userId]);
    await admin.query(`UPDATE work_items SET envelope_id = $1 WHERE id = $2`, [other, s.itemId]);
    await expect(answerAsk(ctx(a), { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "raise_stale" });
    expect((await versions(a, other)).map((v) => v.version)).toEqual([1]);
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1]);
  });

  it("a void or edit that commits on another connection between the check and the write is not overwritten: raise_conflict, nothing written, no audit row", async () => {
    for (const amount of [0, 0.45]) {
      const a = await seedAccount(admin, randomUUID());
      const s = await askedItem(a, 0.4);
      let injected = false;
      const racing: typeof raiseItemEnvelope = async (client, facts) => {
        const proxy = new Proxy(client, {
          get(target, prop, recv) {
            if (prop !== "query") return Reflect.get(target, prop, recv);
            return async (sql: unknown, ...rest: unknown[]) => {
              if (!injected && typeof sql === "string" && sql.startsWith("SELECT scope, repo_id FROM approval_envelopes")) {
                injected = true;
                // Another admin changes the limit in Settings; it commits on its own connection while the answer's transaction is open.
                await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', $3, 2, $4)`, [s.envelopeId, a.accountId, amount, a.userId]);
              }
              return (target.query as (...x: unknown[]) => unknown).call(target, sql, ...rest);
            };
          },
        });
        return raiseItemEnvelope(proxy as PoolClient, facts);
      };
      await expect(answerAsk({ ...ctx(a), envelopeRaise: racing }, { askId: s.askId, choice: "raise_limit" })).rejects.toMatchObject({ status: 409, code: "raise_conflict" });
      expect(injected).toBe(true);
      expect(await versions(a, s.envelopeId)).toEqual([
        { version: 1, amount: 0.5, created_by: a.userId },
        { version: 2, amount, created_by: a.userId },
      ]);
      expect((await admin.query(`SELECT 1 FROM audit_log WHERE account_id = $1 AND action = 'envelope.changed'`, [a.accountId])).rows).toHaveLength(0);
      expect((await admin.query(`SELECT state FROM decision_asks WHERE id = $1`, [s.askId])).rows[0].state).toBe("open");
    }
  });

  // Live bug 141 (recheck): an account whose runs draw no model money from it is not held to its model budget when a limit is RAISED or EDITED either. Model budget 0 throughout.
  it("a raise to a figure far above the account's model budget is applied on a runner_local repository, and refused on a sandbox repository", async () => {
    const run = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [run.repoId]);
    const onRunner = await askedItem(run, 900);
    await answerAsk(ctx(run), { askId: onRunner.askId, choice: "raise_limit" });
    expect((await versions(run, onRunner.envelopeId)).map((v) => v.version)).toEqual([1, 2]);
    const sandbox = await seedAccount(admin, randomUUID());
    const onSandbox = await askedItem(sandbox, 900);
    await expect(answerAsk(ctx(sandbox), { askId: onSandbox.askId, choice: "raise_limit" })).rejects.toMatchObject({ code: "raise_over_budget" });
  });

  it("a raise on an operator account's sandbox repository is applied (the operator decision is the caller's)", async () => {
    const a = await seedAccount(admin, randomUUID());
    const s = await askedItem(a, 900);
    await answerAsk({ ...ctx(a), envelopeRaise: createItemEnvelopeRaiser(() => true) }, { askId: s.askId, choice: "raise_limit" });
    expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1, 2]);
  });

  describe("a question for an item nothing has run for yet", () => {
    /** An item under a $0.50 limit with no run at all: its first round of seats is what does not fit. */
    async function fresh(a: SeedRefs) {
      const itemId = randomUUID();
      const envelopeId = randomUUID();
      await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, repo_id, amount_usd, version, created_by) VALUES ($1, $2, 'item', $4, 0.5, 1, $3)`, [envelopeId, a.accountId, a.userId, a.repoId]);
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, envelope_id) VALUES ($1, $2, $3, 'issue', 'internal', 'discussing', $4)`, [itemId, a.accountId, a.repoId, envelopeId]);
      return { itemId, envelopeId };
    }
    const pass = (a: SeedRefs, itemId: string, runUsd = 0.8) => createEnvelopeAsk(receiptPool)({ accountId: a.accountId, workItemId: itemId, runUsd });
    const asks = async (itemId: string) => (await admin.query(`SELECT id, state, run_id, options->0->>'label' AS label FROM decision_asks WHERE work_item_id = $1 ORDER BY raised_at, id`, [itemId])).rows as Array<{ id: string; state: string; run_id: string | null; label: string }>;
    const waits = (a: SeedRefs, itemId: string) => withTenant(receiptPool, a.accountId, (c) => isItemWaitingOnAnswer(c, itemId));

    it("passes at once and one after another make one open question, which names what the round needs, is listed, and marks the item as waiting", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      expect((await Promise.all([1, 2, 3, 4, 5].map(() => pass(a, s.itemId)))).sort()).toEqual(["already_asked", "already_asked", "already_asked", "already_asked", "raised"]);
      for (let i = 0; i < 3; i += 1) expect(await pass(a, s.itemId)).toBe("already_asked");
      const [only, ...more] = await asks(s.itemId);
      expect(more).toEqual([]);
      expect(only).toMatchObject({ state: "open", run_id: null, label: "Raise the limit to $0.80" });
      expect((await shown(a, only!.id)).rationale).toContain("needed about $0.80 more");
      expect(await waits(a, s.itemId)).toBe(true);
    });

    it("raising it writes the limit shown and the answer is recorded", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      await pass(a, s.itemId);
      const [ask] = await asks(s.itemId);
      const out = await answerAsk(ctx(a), { askId: ask!.id, choice: "raise_limit" });
      expect((await versions(a, s.envelopeId)).map((v) => v.amount)).toEqual([0.5, 0.8]);
      expect((await admin.query(`SELECT run_id, work_item_id, chosen FROM decision_receipts WHERE id = $1`, [out.receiptId])).rows[0]).toEqual({ run_id: null, work_item_id: s.itemId, chosen: "raise_limit" });
      expect(await state(ask!.id)).toBe("answered");
      expect(await waits(a, s.itemId)).toBe(false);
    });

    it("raised by too little elsewhere: asked again with the right figure, in place of the old question", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      await pass(a, s.itemId);
      await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, repo_id, amount_usd, version, created_by) VALUES ($1, $2, 'item', $3, 0.6, 2, $4)`, [s.envelopeId, a.accountId, a.repoId, a.userId]);
      expect(await pass(a, s.itemId, 0.9)).toBe("raised");
      expect((await asks(s.itemId)).map((q) => [q.state, q.label])).toEqual([["withdrawn", "Raise the limit to $0.80"], ["open", "Raise the limit to $0.90"]]);
    });

    it("declining leaves the item paused with nothing raised, and it is not asked again", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      await pass(a, s.itemId);
      await answerAsk(ctx(a), { askId: (await asks(s.itemId))[0]!.id, choice: "deny" });
      expect((await versions(a, s.envelopeId)).map((v) => v.version)).toEqual([1]);
      expect(await pass(a, s.itemId)).toBe("item_stopped");
      expect((await asks(s.itemId)).map((q) => q.state)).toEqual(["answered"]);
    });

    it("stopping the item closes the question", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      await pass(a, s.itemId);
      await admin.query(`UPDATE work_items SET halted_at = now(), halt_action_id = $2 WHERE id = $1`, [s.itemId, randomUUID()]);
      await withdrawStaleAsks(adminPool, 500);
      expect((await asks(s.itemId)).map((q) => q.state)).toEqual(["withdrawn"]);
    });

    it("another account cannot see or answer it, and a plain member cannot either", async () => {
      const a = await seedAccount(admin, randomUUID());
      const other = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      await pass(a, s.itemId);
      const id = (await asks(s.itemId))[0]!.id;
      await expect(answerAsk(ctx(other), { askId: id, choice: "raise_limit" })).rejects.toMatchObject({ status: 404, code: "not_found" });
      expect((await listPendingAsks(ctx(other))).asks.map((x) => x.id)).not.toContain(id);
      await admin.query(`UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2`, [a.accountId, a.userId]);
      await expect(answerAsk(ctx(a), { askId: id, choice: "raise_limit" })).rejects.toMatchObject({ status: 403, code: "forbidden" });
      expect(await state(id)).toBe("open");
    });

    const card = async (a: SeedRefs, itemId: string) => (await getWorkItemActivity({ pool: receiptPool, principal: { accountId: a.accountId, userId: a.userId, role: "owner" } }, itemId)).notice;

    it("the card says that it stands still, why, and the figure on the question's button, and stops saying it once the question is answered", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      expect(await card(a, s.itemId)).toBeNull();
      await pass(a, s.itemId);
      expect(await card(a, s.itemId)).toEqual({ kind: "spend_wait", reason: "This item is waiting: its next step does not fit its spend limit. A limit of $0.80 is enough. Answer the question in Needs you." });
      await answerAsk(ctx(a), { askId: (await asks(s.itemId))[0]!.id, choice: "raise_limit" });
      expect(await card(a, s.itemId)).toBeNull();
    });

    it("the card shows the newest question's figure, and none once a raise made elsewhere covers it", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      await pass(a, s.itemId);
      const limit = (amount: number, version: number) => admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, repo_id, amount_usd, version, created_by) VALUES ($1, $2, 'item', $3, $5, $6, $4)`, [s.envelopeId, a.accountId, a.repoId, a.userId, amount, version]);
      await limit(0.6, 2);
      await pass(a, s.itemId, 0.9);
      expect((await card(a, s.itemId))?.reason).toContain("A limit of $0.90 is enough.");
      await limit(1, 3);
      expect(await card(a, s.itemId)).toBeNull();
    });

    it("on a limit other items draw on, the card does not promise that the figure is still enough", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, envelope_id) VALUES ($1, $2, $3, 'issue', 'internal', 'discussing', $4)`, [randomUUID(), a.accountId, a.repoId, s.envelopeId]);
      await pass(a, s.itemId);
      expect((await card(a, s.itemId))?.reason).toBe("This item is waiting: its next step does not fit its spend limit. The question in Needs you asks to raise it to $0.80. Other items draw on this limit too, so more may be needed by the time it is answered.");
    });

    // The database's own rule, asked directly: the code above it never sends these.
    const asPerson = (a: SeedRefs, sql: string, params: unknown[]) => withTenant(receiptPool, a.accountId, a.userId, (c) => c.query(sql, params));

    it("every other kind of question without a run is still refused by the database", async () => {
      const a = await seedAccount(admin, randomUUID());
      const s = await fresh(a);
      const id = await withTenant(receiptPool, a.accountId, (c) => raiseAsk(c, { class: "human_in_the_loop", decisionType: "reversal_over_cap", workItemId: s.itemId, runId: null,
        options: [{ id: "allow_reversal", label: "Allow another reversal" }, { id: "keep_as_is", label: "Keep it as it is" }], proposed: "keep_as_is", rationale: "x", quotedInputs: [] }));
      await expect(asPerson(a, "SELECT decision_ask_answer($1::uuid, 'deny', $2::uuid)", [id, randomUUID()])).rejects.toThrow(/ask_no_run/);
      expect(await state(id)).toBe("open");
    });

    it("a run-less answer takes only a receipt written for the same item", async () => {
      const a = await seedAccount(admin, randomUUID());
      const one = await fresh(a);
      const two = await fresh(a);
      await pass(a, one.itemId);
      const id = (await asks(one.itemId))[0]!.id;
      await expect(withTenant(receiptPool, a.accountId, a.userId, async (c) => {
        const receipt = await writeReceipt(c, { class: "human_in_the_loop", runId: null, workItemId: two.itemId, decisionType: "spend_past_envelope", chosen: "deny", rejectedAlternative: "raise_limit", dialVersion: 0, quotedInputs: [] });
        if (receipt.store !== "decision_receipts") throw new Error("no receipt");
        await c.query("SELECT decision_ask_answer($1::uuid, 'deny', $2::uuid)", [id, receipt.id]);
      })).rejects.toThrow(/ask_receipt_mismatch/);
      expect(await state(id)).toBe("open");
    });
  });

  it("a settings edit of a runner repository's limit above the model budget, and then below it, is accepted", async () => {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [a.repoId]);
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, repo_id, amount_usd, version, created_by) VALUES ($1, $2, 'item', $3, 422, 1, $4)`, [envelopeId, a.accountId, a.repoId, a.userId]);
    const edit = (amountUsd: number) => withTenant(receiptPool, a.accountId, a.userId, (c) => changeEnvelope(c, { accountId: a.accountId, envelopeId, amountUsd, firstRunUsd: async () => 1 }));
    await edit(500);
    await edit(100);
    expect((await versions(a, envelopeId)).map((v) => v.amount)).toEqual([422, 500, 100]);
    // The same edit on a sandbox repository is held to the account's money.
    await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [a.repoId]);
    await expect(edit(500)).rejects.toMatchObject({ code: "over_account_budget" });
  });
});

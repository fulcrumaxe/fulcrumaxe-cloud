import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { answerAsk } from "@fx/core/src/decisions/index.js";
import { currentEnvelope, envelopeAdmits, reserve, writeEnvelopeVersion } from "@fx/spend";
import { createAdvanceModule, type AdvanceStartArgs } from "../src/advance.js";
import { createEnvelopeAsk } from "../src/envelopeAsk.js";
import { raiseItemEnvelope } from "../src/envelopeRaise.js";
import { createStageResume, type ParkedStageEntryInput } from "../src/stageResume.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatResult } from "../src/seat.js";

/**
 * [pg] The "raise the limit" question is computed after the start was refused, in another transaction. A hold released in between leaves a step that fits:
 * nothing is asked and the item starts again by itself; a question never offers a limit at or below the current one.
 */
const INVOKER_LOGIN = "fx_envelope_fits_invoker_test";

describe("the envelope ask when the step fits after all [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  let runnerPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${INVOKER_LOGIN}') THEN CREATE ROLE ${INVOKER_LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${INVOKER_LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = INVOKER_LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    runnerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, receiptPool, runnerPool]) await p.end();
  });

  /** A Spec-ready item with a 1.30 limit, a finished run that cost 0.52, and (with `holdUsd`) another run's open hold. */
  async function setup(holdUsd = 0) {
    const a: SeedRefs = await seedAccount(admin, randomUUID());
    const itemId = randomUUID();
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 1.3, 1, $3)`, [envelopeId, a.accountId, a.userId]);
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, envelope_id, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'spec_ready', $4, 4101)`, [itemId, a.accountId, a.repoId, envelopeId]);
    const done = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, ended_at) VALUES ($1, $2, $3, 'project-manager', 'local', 'succeeded', now())`, [done, a.accountId, itemId]);
    await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id, budget) VALUES ($1, 'model', 'customer_gateway', 0.52, $2, 'model')`, [a.accountId, done]);
    let release: () => Promise<void> = async () => undefined;
    if (holdUsd > 0) {
      const other = randomUUID();
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, ended_at) VALUES ($1, $2, $3, 'project-manager', 'local', 'succeeded', now())`, [other, a.accountId, itemId]);
      await admin.query(`INSERT INTO spend_reservations (account_id, run_id, usd_reserved, budget, state) VALUES ($1, $2, $3, 'model', 'open')`, [a.accountId, other, holdUsd]);
      release = async () => void (await admin.query(`UPDATE spend_reservations SET state = 'released' WHERE run_id = $1`, [other]));
    }
    return { a, itemId, envelopeId, release };
  }
  const asks = async (a: SeedRefs, itemId: string) => (await admin.query(`SELECT * FROM decision_asks WHERE account_id = $1 AND work_item_id = $2 AND decision_type = 'spend_past_envelope' ORDER BY raised_at`, [a.accountId, itemId])).rows;
  const memory = async (a: SeedRefs) => (await admin.query(`SELECT count(*)::int AS n FROM envelope_pause_asks WHERE account_id = $1`, [a.accountId])).rows[0].n as number;
  const fits = (s: { a: SeedRefs; envelopeId: string }, usd: number) => withTenant(receiptPool, s.a.accountId, (c) => envelopeAdmits(c, s.a.accountId, s.envelopeId, usd));

  it("a hold released between the refusal and the question: no question is written, and the 'already asked' row is not used up", async () => {
    const s = await setup(0.39);
    expect(await fits(s, 0.65)).toBe(false); // spent + held + this step is over the limit
    await s.release();
    const raise = createEnvelopeAsk(receiptPool);
    expect(await raise({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.65 })).toBe("fits");
    expect(await asks(s.a, s.itemId)).toHaveLength(0);
    expect(await memory(s.a)).toBe(0);
    // Under the same version, a later refusal that really does not fit still asks.
    expect(await raise({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.91 })).toBe("raised");
    expect((await asks(s.a, s.itemId))[0].options[0].label).toBe("Raise the limit to $1.43");
  });

  it("a step that exactly reaches the limit fits; a ten-thousandth over asks for more than the limit", async () => {
    const s = await setup();
    const raise = createEnvelopeAsk(receiptPool);
    expect(await raise({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.78 })).toBe("fits");
    expect(await raise({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.7801 })).toBe("raised");
    expect((await asks(s.a, s.itemId))[0].options[0].label).toBe("Raise the limit to $1.31");
  });

  it("two refusals at once: one question when the step does not fit, none when it does", async () => {
    const over = await setup();
    const raise = createEnvelopeAsk(receiptPool);
    const out = await Promise.all(Array.from({ length: 6 }, () => raise({ accountId: over.a.accountId, workItemId: over.itemId, runUsd: 1.17 })));
    expect(out.filter((o) => o === "raised")).toHaveLength(1);
    expect(out.filter((o) => o === "already_asked")).toHaveLength(5);
    const under = await setup();
    const none = await Promise.all(Array.from({ length: 6 }, () => raise({ accountId: under.a.accountId, workItemId: under.itemId, runUsd: 0.13 })));
    expect(new Set(none)).toEqual(new Set(["fits"]));
    expect(await asks(under.a, under.itemId)).toHaveLength(0);
  });

  it("a version that keeps the amount is written only for the current amount of a named envelope, pinned to the version it was read at", async () => {
    const s = await setup();
    const write = (w: { envelopeId?: string; amountUsd: number; fromVersion?: number }) =>
      withTenant(receiptPool, s.a.accountId, s.a.userId, undefined, (c) => writeEnvelopeVersion(c, { accountId: s.a.accountId, scope: "item", keepAmount: true, ...w }));
    const refused = { code: "version_conflict" };
    await expect(write({ envelopeId: s.envelopeId, amountUsd: 2.6, fromVersion: 1 })).rejects.toMatchObject(refused);
    await expect(write({ envelopeId: s.envelopeId, amountUsd: 0.91, fromVersion: 1 })).rejects.toMatchObject(refused);
    await expect(write({ amountUsd: 1.3, fromVersion: 1 })).rejects.toMatchObject(refused);
    await expect(write({ envelopeId: s.envelopeId, amountUsd: 1.3 })).rejects.toMatchObject(refused);
    expect(await currentEnvelope(admin, s.a.accountId, s.envelopeId)).toEqual({ amountUsd: 1.3, version: 1 });
    expect(await write({ envelopeId: s.envelopeId, amountUsd: 1.3, fromVersion: 1 })).toEqual({ envelopeId: s.envelopeId, version: 2 });
  });

  it("another account's item is not read: no envelope, nothing written", async () => {
    const mine = await setup();
    const other = await setup();
    expect(await createEnvelopeAsk(receiptPool)({ accountId: mine.a.accountId, workItemId: other.itemId, runUsd: 1.17 })).toBe("no_envelope");
    expect(await asks(other.a, other.itemId)).toHaveLength(0);
  });

  it("a planned part's room counts the parts launched but not started: the question offers enough for them, never a figure at or below the limit", async () => {
    const s = await setup(); // 0.52 spent of 1.30
    const child = async () => {
      const id = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, envelope_id) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', $4)`, [id, s.a.accountId, s.a.repoId, s.envelopeId]);
      return id;
    };
    await child(); // launched, not started: it will take one step's price
    const next = await child();
    const raise = createEnvelopeAsk(receiptPool);
    // Spent + a step for the waiting part + a step for this one: the parent's own spent + one step would have offered a figure below the limit.
    expect(await raise({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.52, childId: next })).toBe("raised");
    const [ask] = await asks(s.a, s.itemId);
    expect(ask.options[0].label).toBe("Raise the limit to $1.56");
    expect(ask.rationale).toBe("When this was asked, this item had used $0.52 of its $1.30 limit, and its next step, with the parts already launched and waiting to start, needed about $1.04 more. Parts not launched yet are not counted in that. Nothing more starts until you raise the limit or stop the item.");
    const t = await setup();
    const alone = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, envelope_id) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', $4)`, [alone, t.a.accountId, t.a.repoId, t.envelopeId]);
    expect(await raise({ accountId: t.a.accountId, workItemId: t.itemId, runUsd: 0.52, childId: alone })).toBe("fits");
  });

  // ---- the retry path, with the REAL admission (reserve) and the REAL parked-stage sweep ----

  const SPEND = { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 0.65, estimateComputeUsd: 0, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 0.65 } as const;
  const seat = async (): Promise<SeatResult> => ({ ok: true, seat: { repoId: "unused", product: "team", roleCard: "card", model: "haiku-4.5", capUsd: 0.65, spend: SPEND, limits: {}, timeoutMs: 1, maxExtensions: 0 } as never });

  it("the refused start raises nothing when the hold is gone, and the next ask of the same step is admitted: no person, no question, one refusal", async () => {
    const s = await setup(0.39);
    let release = true;
    let starts = 0;
    // What startAgentRun does around the sandbox's admit: a pending run, the real reserve(), and `refused_spend` when it denies.
    const starter: RunStarter = {
      start: async () => {
        starts += 1;
        const runId = randomUUID();
        await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', 'pending')`, [runId, s.a.accountId, s.itemId]);
        const out = await reserve(runnerPool, { accountId: s.a.accountId, runId, workItemId: s.itemId, ...SPEND } as never);
        if (out.decision !== "deny") return { runId };
        await admin.query(`UPDATE agent_runs SET status = 'refused_spend' WHERE id = $1`, [runId]);
        if (release) await s.release(); // the other run settles before the question is computed
        release = false;
        return { runId, refused: out.reason as never };
      },
    };
    const raised: string[] = [];
    const ask = createEnvelopeAsk(receiptPool);
    const mod = createAdvanceModule(runnerPool, { starter, resolveRunSeat: vi.fn(seat), startAdvance: async () => undefined, triage: null, raiseEnvelopeAsk: async (i) => { const out = await ask(i); raised.push(out); return out; } });
    const start = (n: number) => mod.advanceStartRun({ accountId: s.a.accountId, workItemId: s.itemId, step: `build:v1:x:s${n}`, role: "executor", prompt: "p", haltEpoch: 0 } as never);
    expect(await start(0)).toEqual({ ok: false, reason: "envelope_exceeded" });
    expect(raised).toEqual(["fits"]);
    expect(await asks(s.a, s.itemId)).toHaveLength(0);
    // The workflow's own wait asks again as the next attempt (apps/web askUntilAllowed / the build loop).
    expect(await start(1)).toMatchObject({ ok: true });
    expect(starts).toBe(2);
    expect((await currentEnvelope(admin, s.a.accountId, s.envelopeId))).toEqual({ amountUsd: 1.3, version: 1 });
  });

  const entry: ParkedStageEntryInput = {
    stage: "build", itemStages: ["spec_ready"], pauses: ["envelope_reached"], role: "executor", approval: { kind: "advance_work_item", from: "self" }, needsSpec: true, respec: false,
    runKeyLikes: (item, approval) => [`advance:${item}:build:v%:${approval}%`],
    nextAttempt: (keys) => keys.length,
    pauseForDenial: (d) => (d === "envelope_exceeded" ? "envelope_reached" : null),
  };

  /** The item as the workflow leaves it when its four hours are up: a performed approval and an old waiting fact. */
  async function park(s: { a: SeedRefs; itemId: string }) {
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [s.a.accountId, s.itemId]);
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 days' WHERE work_item_id = $1", [s.itemId]);
    const approval = randomUUID();
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 day', $6::jsonb)`,
      [approval, s.a.accountId, s.itemId, `session:${s.a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: s.itemId, advance: "started" })],
    );
    // The start the limit refused, under this pass's run key.
    const refused = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', 'refused_spend')", [refused, s.a.accountId, s.itemId]);
    await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, $4)", [s.a.accountId, `advance:${s.itemId}:build:v1:${approval}`, refused, "0".repeat(64)]);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 'envelope_reached', 0, $3)", [s.a.accountId, s.itemId, randomUUID()]);
    await admin.query("UPDATE work_item_driver_events SET created_at = now() - interval '3 hours' WHERE work_item_id = $1", [s.itemId]);
  }
  async function sweep(itemId: string) {
    const started: AdvanceStartArgs[] = [];
    await createStageResume(runnerPool, { resolveRunSeat: seat as never, startAdvance: async (args) => void started.push(args), log: () => undefined }).sweepParkedStages([entry]);
    return started.filter((x) => x.workItemId === itemId);
  }

  it("with its workflow gone the parked-stage sweep starts it again once, with no question and no person", async () => {
    const s = await setup();
    await park(s);
    expect(await createEnvelopeAsk(receiptPool)({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.65 })).toBe("fits");
    expect(await sweep(s.itemId)).toHaveLength(1);
    expect(await sweep(s.itemId)).toHaveLength(0); // the claim made a fresh wait fact: not started twice in the pass
  });

  it("an open question the limit already covers: answering it leaves the amount, closes it, and the item goes on", async () => {
    for (const newer of [false, true]) {
      const s = await setup();
      await park(s);
      expect(await createEnvelopeAsk(receiptPool)({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.91 })).toBe("raised"); // offers 1.43
      const id = (await asks(s.a, s.itemId))[0].id as string;
      if (newer) {
        // The limit was raised past the offered figure in settings.
        await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 2.6, 2, $3)`, [s.envelopeId, s.a.accountId, s.a.userId]);
      } else {
        // The shape the old code wrote: an offered figure at or below the current limit.
        // An ask's raise-time terms are frozen, so the test writes past the trigger the way the old code would have written it.
        await admin.query("SET session_replication_role = replica");
        await admin.query(`UPDATE decision_asks SET options = jsonb_set(options, '{0,label}', '"Raise the limit to $1.17"') WHERE id = $1`, [id]);
        await admin.query("SET session_replication_role = DEFAULT");
      }
      const before = await currentEnvelope(admin, s.a.accountId, s.envelopeId);
      await answerAsk({ pool: receiptPool, principal: { accountId: s.a.accountId, userId: s.a.userId }, envelopeRaise: raiseItemEnvelope }, { askId: id, choice: "raise_limit" });
      // Raised elsewhere: nothing is written. Still the asked version: the same amount again, as the next version.
      expect(await currentEnvelope(admin, s.a.accountId, s.envelopeId)).toEqual(newer ? before : { amountUsd: before!.amountUsd, version: before!.version + 1 });
      expect((await asks(s.a, s.itemId))[0].state).toBe("answered");
      expect(await sweep(s.itemId)).toHaveLength(1);
    }
  });

  it("after such an answer the next real refusal opens a card, once; also when the account has nothing left to spend", async () => {
    const s = await setup();
    const raise = createEnvelopeAsk(receiptPool);
    const call = () => raise({ accountId: s.a.accountId, workItemId: s.itemId, runUsd: 0.91 });
    expect(await call()).toBe("raised");
    const id = (await asks(s.a, s.itemId))[0].id as string;
    await admin.query("SET session_replication_role = replica");
    await admin.query(`UPDATE decision_asks SET options = jsonb_set(options, '{0,label}', '"Raise the limit to $1.17"') WHERE id = $1`, [id]);
    await admin.query("SET session_replication_role = DEFAULT");
    // No model budget and no compute allowance: the account can spend nothing more.
    await admin.query(`UPDATE accounts SET model_budget_usd_month = 0, hosted_plan_paid = false WHERE id = $1`, [s.a.accountId]);
    expect(await call()).toBe("already_asked"); // unanswered: the open card is the one
    await answerAsk({ pool: receiptPool, principal: { accountId: s.a.accountId, userId: s.a.userId }, envelopeRaise: raiseItemEnvelope }, { askId: id, choice: "raise_limit" });
    expect(await currentEnvelope(admin, s.a.accountId, s.envelopeId)).toEqual({ amountUsd: 1.3, version: 2 });
    expect(await call()).toBe("raised");
    expect(await call()).toBe("already_asked");
    const rows = await asks(s.a, s.itemId);
    expect(rows.map((r) => r.state)).toEqual(["answered", "open"]);
    expect(rows[1].options[0].label).toBe("Raise the limit to $1.43");
  });
});

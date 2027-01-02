import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { insertAgentRun, writeRunStatus, type StartAgentRunInput } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { plannedFixture, row } from "@fx/db/test/helpers/plannedChildren.js";
import { answerAsk } from "@fx/core/src/decisions/answer.js";
import { childEnvelopeRoom, reserve } from "@fx/spend";
import { withTenant } from "@fx/db/src/withTenant.js";
import { approveSubItemIn } from "@fx/core/src/decisions/approveSubItem.js";
import { gateChildLaunch, readChildLaunch } from "@fx/core/src/decisions/childLaunch.js";
import { buildStartsByItself } from "@fx/core/src/work-items/stageApprovalGate.js";
import { STOP_WORDS, listStalledItems } from "@fx/core/src/work-items/stalled.js";
import { applyCheckOutcome, markSetupRequestDoneInTx, proposeSetupRequest } from "@fx/core/src/setup-requests/store.js";
import { CHECK_FIX_PARK, PARKED_STAGE_REGISTRY, type ParkedStageEntry } from "@fx/pipeline";
import { createAdvanceModule } from "../src/advance.js";
import { sweepAskWithdrawals } from "../src/askWithdrawSweep.js";
import { createAutoStartSweep } from "../src/autoStartSweep.js";
import { askForRoom, createEnvelopeAsk } from "../src/envelopeAsk.js";
import { checkRoundHeadroom } from "../src/panelHeadroom.js";
import { createItemEnvelopeRaiser } from "../src/envelopeRaise.js";
import { createResumeModule } from "../src/resumeDecision.js";
import { createRunActionFacade } from "../src/runActions.js";
import { sweepSpendAsks } from "../src/spendAskSweep.js";
import { createStageResume } from "../src/stageResume.js";
import type { AdvanceStartArgs } from "../src/advance.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatRequest, SeatResult } from "../src/seat.js";

/**
 * D#6 [pg]: work parked because its item's limit refuses it has exactly one open "raise the limit or stop" question, at every stage a start can wait at, also after an
 * earlier answer; none after "stop", none for the monthly budget. Real parked-stage sweep with the real registry, real headroom check, real question and answer.
 */
const LOGIN = "test_worker_spend_ask_parked_login";
const HEAD = "a".repeat(40);
const PRICE = 2.05;
const ROLE_PRICES: Readonly<Record<string, number>> = { "code-reviewer": 2.05, "security-reviewer": 3.15, "acceptance-tester": 2.35, debater: 2.45 };

/** `together`: what the parked pass's question adds to the spent money, where the stage starts more than one seat at a time. */
type Case = { name: string; entry: ParkedStageEntry; itemStage: string; kind: string; spec: boolean; approval: string; head: boolean; together?: number };
const entry = (s: keyof typeof PARKED_STAGE_REGISTRY): ParkedStageEntry => PARKED_STAGE_REGISTRY[s]!;
const CASES: Case[] = [
  { name: "build", entry: entry("build"), itemStage: "spec_ready", kind: "feature", spec: true, approval: "advance_work_item", head: false },
  { name: "classify", entry: entry("classify"), itemStage: "triaged", kind: "issue", spec: false, approval: "advance_work_item", head: false },
  { name: "spec", entry: entry("spec"), itemStage: "discussing", kind: "feature", spec: false, approval: "advance_work_item", head: false },
  { name: "respec", entry: entry("respec"), itemStage: "spec_ready", kind: "feature", spec: true, approval: "respec_work_item", head: false },
  // The code reviewer and the acceptance tester.
  { name: "review", entry: entry("review"), itemStage: "pr_opened", kind: "feature", spec: true, approval: "advance_work_item", head: true, together: 4.4 },
  { name: "fix_round", entry: entry("fix_round"), itemStage: "changes_requested", kind: "feature", spec: true, approval: "advance_work_item", head: true },
  { name: "check fix round", entry: CHECK_FIX_PARK, itemStage: "in_progress", kind: "feature", spec: true, approval: "advance_work_item", head: false },
  { name: "panel", entry: entry("panel"), itemStage: "discussing", kind: "feature", spec: false, approval: "advance_work_item", head: false },
];

describe("parked work that does not fit its limit has one open question [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool, receiptPool: Pool, runnerPool: Pool, appPool: Pool;
  let admin: PoolClient;
  const accounts: string[] = [];
  let budget = 1000;
  let n = 51000;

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
  // Other suites' passes read every account in the shared database, so nothing is left parked or open behind.
  afterEach(async () => {
    budget = 1000;
    await admin.query("UPDATE work_items SET stage = 'closed' WHERE account_id = ANY($1::uuid[]) AND stage <> 'closed'", [accounts]);
    await admin.query("UPDATE decision_asks SET state = 'withdrawn', withdrawn_reason = 'item_closed' WHERE account_id = ANY($1::uuid[]) AND state IN ('open', 'overdue')", [accounts]);
  });

  const spend = (role: string, workItemId: string) => ({ plan: "starter", purpose: "run", trigger: "foreground", workItemId, workItemKind: "feature", estimateModelUsd: ROLE_PRICES[role] ?? PRICE, estimateComputeUsd: 0, monthlyModelBudgetUsd: budget, perSpawnCapUsd: 40 }) as const;
  const seat = async (r: SeatRequest): Promise<SeatResult> => ({ ok: true, seat: { repoId: "unused", product: "team", roleCard: "card", model: "haiku-4.5", capUsd: 40, spend: spend(r.role, (r as { workItemId: string }).workItemId), limits: {}, timeoutMs: 1, maxExtensions: 0 } as never });

  interface Parked {
    a: SeedRefs;
    w: string;
    envelope: string;
    spentRun: string;
    spender: string;
    c: Case;
  }

  /** Money other work under the same limit spends. */
  const grow = async (p: { a: SeedRefs; spender: string }, usd: number): Promise<void> => {
    const run = (await admin.query<{ id: string }>("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'project-manager', 'local', 'cancelled') RETURNING id", [p.a.accountId, p.spender])).rows[0]!.id;
    await admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id, budget) VALUES ($1, 'model', 'customer_gateway', $2, $3, 'model')", [p.a.accountId, usd, run]);
  };
  let version = 1;
  const setLimit = (p: { a: SeedRefs; envelope: string }, usd: number) =>
    admin.query("INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', $3, $4, $5)", [p.envelope, p.a.accountId, usd, ++version, p.a.userId]);
  const age = (w: string, by = "20 minutes") => admin.query("UPDATE work_item_driver_events SET created_at = created_at - $2::interval WHERE work_item_id = $1", [w, by]);
  /** A person's press, through the definer every route files with (it writes the audit row the start rule reads), then settled the way the performer leaves it. */
  async function approve(a: SeedRefs, w: string, kind: string, ago: string): Promise<string> {
    const id = await withTenant(appPool, a.accountId, a.userId, undefined, async (c) =>
      (await c.query<{ action_id: string }>("SELECT action_id FROM run_action_request($1, $2, $3, $4)", [kind, w, randomUUID(), "h".repeat(64)])).rows[0]!.action_id);
    await admin.query("UPDATE run_action_requests SET state = 'done', created_at = now() - $2::interval, finished_at = now() - $2::interval, outcome = $3::jsonb WHERE id = $1", [id, ago, JSON.stringify({ work_item_id: w, advance: "started" })]);
    return id;
  }

  /** An item parked at the case's stage on its own 6.10 limit, 5.10 of it used: a finished run, the person's approval, the Spec, and the waiting fact. */
  async function parked(c: Case): Promise<Parked> {
    const a: SeedRefs = await seedAccount(admin, randomUUID());
    accounts.push(a.accountId);
    const envelope = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 6.10, 1, $3)`, [envelope, a.accountId, a.userId]);
    const w = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number, envelope_id) VALUES ($1, $2, $3, $4, 'internal', $5, $6, $7)", [w, a.accountId, a.repoId, c.kind, c.itemStage, n++, envelope]);
    if (c.spec) {
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [a.accountId, w]);
      await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 days' WHERE work_item_id = $1", [w]);
    }
    await approve(a, w, c.approval, "1 day");
    const spentRun = (await admin.query<{ id: string }>("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'project-manager', 'local', 'succeeded') RETURNING id", [a.accountId, w])).rows[0]!.id;
    await admin.query(
      "INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'stage_waiting', $3, 'envelope_reached', 0, $4, $5, $6)",
      [a.accountId, w, c.entry.stage, c.head ? HEAD : null, c.head ? 7 : null, `wait:${randomUUID()}`],
    );
    await age(w, "5 hours");
    const p = { a, w, envelope, spentRun, spender: w, c };
    await grow(p, 5.1);
    return p;
  }

  const started: AdvanceStartArgs[] = [];
  const sweeper = () => createStageResume(runnerPool, { resolveRunSeat: seat, raiseEnvelopeAsk: createEnvelopeAsk(receiptPool), startAdvance: async (x) => void started.push(x), log: () => undefined });
  /** Passes as far apart as production's: each finds the fact the one before it left old enough. */
  async function sweep(p: { w: string }, e: ParkedStageEntry, passes = 1): Promise<boolean> {
    const before = started.filter((s) => s.workItemId === p.w).length;
    for (let i = 0; i < passes; i++) {
      await age(p.w);
      await sweeper().sweepParkedStages([e]);
    }
    return started.filter((s) => s.workItemId === p.w).length > before;
  }
  const ticks = async () => {
    await sweepSpendAsks({ pool: receiptPool, warn: () => {} });
    await sweepAskWithdrawals({ pool: receiptPool, warn: () => {} });
  };
  const asks = async (w: string) =>
    (await admin.query<{ id: string; state: string; withdrawn_reason: string | null; options: { label: string }[] }>("SELECT id, state, withdrawn_reason, options FROM decision_asks WHERE work_item_id = $1 AND decision_type = 'spend_past_envelope' ORDER BY raised_at, id", [w])).rows;
  const open = async (w: string) => (await asks(w)).filter((x) => x.state === "open" || x.state === "overdue").map((x) => x.options[0]!.label);
  const raise = (p: { a: SeedRefs }, w: string, runUsd = PRICE) => createEnvelopeAsk(receiptPool)({ accountId: p.a.accountId, workItemId: w, runUsd });
  const press = async (p: { a: SeedRefs }, w: string, choice: string) => {
    const ask = (await asks(w)).find((x) => x.state === "open")!;
    await answerAsk({ pool: receiptPool, principal: { accountId: p.a.accountId, userId: p.a.userId }, envelopeRaise: createItemEnvelopeRaiser(() => false) }, { askId: ask.id, choice });
  };

  it.each(CASES.map((c) => [c.name, c] as const))("%s: after \"raise\", other spending grows and the parked work no longer fits: exactly one new question, pass after pass", async (_name, c) => {
    const p = await parked(c);
    expect(await raise(p, p.w)).toBe("raised");
    await press(p, p.w, "raise_limit");
    await grow(p, 1.5);
    expect(await sweep(p, c.entry, 3)).toBe(false);
    const again = `Raise the limit to $${(6.6 + (c.together ?? PRICE)).toFixed(2)}`;
    expect(await open(p.w)).toEqual([again]);
    await ticks();
    expect(await open(p.w)).toEqual([again]);
    expect(await asks(p.w)).toHaveLength(2);
    // The way out: the new question is answered and the next pass starts the stage.
    await press(p, p.w, "raise_limit");
    expect(await sweep(p, c.entry)).toBe(true);
  });

  it.each(CASES.map((c) => [c.name, c] as const))("%s: parked and never asked: one question", async (_name, c) => {
    const p = await parked(c);
    expect(await sweep(p, c.entry, 3)).toBe(false);
    expect(await open(p.w)).toEqual([`Raise the limit to $${(5.1 + (c.together ?? PRICE)).toFixed(2)}`]);
    expect(await asks(p.w)).toHaveLength(1);
  });

  // A person's own raise past the figure the question offered is their answer to it.
  it("a raise past the figure asked, made on the limit itself, starts it with the question unanswered", async () => {
    const p = await parked(CASES[0]!);
    await raise(p, p.w);
    await setLimit(p, 40.3);
    expect(await sweep(p, p.c.entry, 2)).toBe(true);
  });

  it("after \"keep the limit\", and the room is used again before the restart: one new question", async () => {
    const p = await parked(CASES[0]!);
    await raise(p, p.w);
    await setLimit(p, 8.2);
    await press(p, p.w, "raise_limit");
    await grow(p, 1.5);
    await sweep(p, p.c.entry, 2);
    expect(await open(p.w)).toEqual(["Raise the limit to $8.65"]);
  });

  /** A feature whose text asks for both extra seats of the panel: five in all. */
  const FIVE = ["technical-architect", "product-owner", "performance-expert", "researcher", "ux-designer"];
  async function fiveSeatPanel(): Promise<Parked> {
    const p = await parked(CASES.find((c) => c.name === "panel")!);
    const d = randomUUID();
    await admin.query("INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, 4402, 'feature', 'Use an npm package', $3, 'internal', 'user')", [d, p.a.accountId, p.w]);
    await admin.query("INSERT INTO discussion_revisions (account_id, discussion_id, rev, body, author_kind) VALUES ($1, $2, 1, 'Add a button.', 'user')", [p.a.accountId, d]);
    await admin.query("UPDATE work_items SET discussion_id = $2 WHERE id = $1", [p.w, d]);
    return p;
  }
  const round = (p: Parked, needsRoom?: (usd: number) => Promise<void>) => checkRoundHeadroom(runnerPool, seat, { accountId: p.a.accountId, workItemId: p.w }, FIVE, undefined, needsRoom);

  it("a panel of five seats: the parked pass's question names all five, not one, and one \"raise\" is enough for the round", async () => {
    const p = await fiveSeatPanel();
    expect(await sweep(p, p.c.entry, 3)).toBe(false);
    // 5.10 used, five seats at 2.05.
    expect(await open(p.w)).toEqual(["Raise the limit to $15.35"]);
    expect(await asks(p.w)).toHaveLength(1);
    await press(p, p.w, "raise_limit");
    expect(await round(p)).toEqual({ ok: true });
    expect(await sweep(p, p.c.entry)).toBe(true);
  });

  it("a panel of five seats, asked as the panel asks before it starts: the same figure", async () => {
    const p = await fiveSeatPanel();
    expect(await round(p, (usd) => askForRoom(createEnvelopeAsk(receiptPool), p.a.accountId, p.w, usd))).toEqual({ ok: false, reason: "envelope_exceeded" });
    expect(await open(p.w)).toEqual(["Raise the limit to $15.35"]);
    expect(await sweep(p, p.c.entry, 2)).toBe(false);
    expect(await asks(p.w)).toHaveLength(1);
  });

  it("a panel of five seats with two posted: the question names the three that are left", async () => {
    const p = await fiveSeatPanel();
    for (const role of FIVE.slice(0, 2)) await admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'local', 'succeeded')", [p.a.accountId, p.w, role]);
    expect(await sweep(p, p.c.entry, 2)).toBe(false);
    expect(await open(p.w)).toEqual(["Raise the limit to $11.25"]);
  });

  it("three reviewers asked together: the first refusal's question names all three, and with one of them running only the two that wait", async () => {
    const roles = ["code-reviewer", "acceptance-tester", "security-reviewer"];
    const refusedStart = async (p: Parked) => {
      const req = { accountId: p.a.accountId, workItemId: p.w, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "review", headSha: HEAD, roundRoles: roles, haltEpoch: 0 } as never;
      expect(await advance().advanceStartRun(req)).toEqual({ ok: false, reason: "envelope_exceeded" });
    };
    const p = await parked(CASES.find((c) => c.name === "review")!);
    await refusedStart(p);
    // 5.10 used; 2.05, 2.35 and 3.15.
    expect(await open(p.w)).toEqual(["Raise the limit to $12.65"]);
    const q = await parked(CASES.find((c) => c.name === "review")!);
    await admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, 'acceptance-tester', 'local', 'running', $3)", [q.a.accountId, q.w, HEAD]);
    await refusedStart(q);
    expect(await open(q.w)).toEqual(["Raise the limit to $10.30"]);
  });

  it("the monthly budget is not the item's limit: the wait goes on with no question", async () => {
    const p = await parked(CASES[0]!);
    await setLimit(p, 40.3);
    budget = 1;
    expect(await sweep(p, p.c.entry, 2)).toBe(false);
    expect(await asks(p.w)).toEqual([]);
  });

  it.each([[null], [6.3]] as const)("after \"stop\" nothing is asked, also under a changed limit (%s)", async (changed) => {
    const p = await parked(CASES[0]!);
    await raise(p, p.w);
    await press(p, p.w, "stop_item");
    if (changed !== null) await setLimit(p, changed);
    await grow(p, 1.5);
    await sweep(p, p.c.entry, 2);
    expect(await open(p.w)).toEqual([]);
  });

  it("\"stop\" pressed just before a new refusal under a changed limit: the refusal opens nothing", async () => {
    const p = await parked(CASES[0]!);
    await raise(p, p.w);
    await setLimit(p, 6.3);
    await press(p, p.w, "stop_item");
    expect(await raise(p, p.w)).toBe("item_stopped");
    await ticks();
    expect(await open(p.w)).toEqual([]);
  });

  it("\"stop\" committed while the new question is being written: the new question is not opened", async () => {
    const p = await parked(CASES[0]!);
    await raise(p, p.w);
    await setLimit(p, 6.3);
    // The press lands between the writing of the new question and the withdrawal of the old one.
    const pool = {
      connect: async () => {
        const client = await receiptPool.connect();
        const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        return new Proxy(client, {
          get(target, key) {
            if (key === "query") return async (...a: unknown[]) => (String(a[0]).includes("decision_ask_withdraw_spend") && (await press(p, p.w, "stop_item")), query(...a));
            const v = Reflect.get(target, key) as unknown;
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      },
    } as unknown as Pool;
    expect(await createEnvelopeAsk(pool)({ accountId: p.a.accountId, workItemId: p.w, runUsd: PRICE })).toBe("item_stopped");
    expect((await asks(p.w)).map((x) => x.state)).toEqual(["answered"]);
  });

  it("after \"stop\" nothing of the item starts, also once the limit has room: not from the answer, not from the sweep", async () => {
    const p = await parked(CASES[0]!);
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [p.w]);
    // The parked build's own run, so the answer has a run and a prompt to resume from.
    const build = (await admin.query<{ id: string }>("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, created_at, ended_at) VALUES ($1, $2, 'executor', 'production', 'succeeded', now() - interval '1 hour', now() + interval '1 second') RETURNING id", [p.a.accountId, p.w])).rows[0]!.id;
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.input', '{\"prompt\":\"build it\"}')", [p.a.accountId, build]);
    await raise(p, p.w);
    const [ask] = await asks(p.w);
    await press(p, p.w, "stop_item");
    await setLimit(p, 9.3);
    const action = (await admin.query<{ id: string }>("SELECT id FROM run_action_requests WHERE kind = 'resume_decision' AND target_id = $1", [ask!.id])).rows[0]!.id;
    await createRunActionFacade(runnerPool, {} as never).claimRunAction(action, 600);
    const [startRun, startFix] = [vi.fn(), vi.fn()];
    expect(await createResumeModule(runnerPool, { startRun, startFix, startAdvance: null }).performResumeDecision(action)).toMatchObject({ result: "done" });
    expect(startRun).not.toHaveBeenCalled();
    expect(startFix).not.toHaveBeenCalled();
    await admin.query("UPDATE work_items SET stage = 'spec_ready' WHERE id = $1", [p.w]);
    expect(await sweep(p, p.c.entry, 2)).toBe(false);
    // "Build again" ends the stop.
    await approve(p.a, p.w, "advance_work_item", "0");
    await age(p.w, "1 day");
    expect(await sweep(p, p.c.entry)).toBe(true);
  });

  it("halted just before a new refusal: nothing is opened", async () => {
    const p = await parked(CASES[0]!);
    await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [p.w]);
    expect(await raise(p, p.w)).toBe("item_stopped");
    expect(await asks(p.w)).toEqual([]);
  });

  it.each([[null], [6.3]] as const)("\"Build again\" after \"stop\" ends the stop: parked work that does not fit is asked about (limit %s)", async (changed) => {
    const p = await parked(CASES[0]!);
    await raise(p, p.w);
    await press(p, p.w, "stop_item");
    if (changed !== null) await setLimit(p, changed);
    await approve(p.a, p.w, "advance_work_item", "0");
    await sweep(p, p.c.entry, 2);
    expect(await open(p.w)).toEqual(["Raise the limit to $7.15"]);
  });

  it("a limit used up before the item's first run finished: the question is anchored on the refused start, and can be answered", async () => {
    const p = await parked(CASES[1]!);
    await admin.query("UPDATE agent_runs SET status = 'refused_spend' WHERE id = $1", [p.spentRun]);
    await sweep(p, p.c.entry, 2);
    expect(await open(p.w)).toEqual(["Raise the limit to $7.15"]);
    await ticks();
    await press(p, p.w, "raise_limit");
    expect(await sweep(p, p.c.entry)).toBe(true);
  });

  /** The admit around a start: a keyed pending run, the real reserve(), and `refused_spend` when it denies. */
  const starter: RunStarter = {
    async start(input: StartAgentRunInput) {
      const { id } = await insertAgentRun(runnerPool, { id: randomUUID(), accountId: input.accountId, workItemId: input.workItemId, role: input.role, runtime: "production", executionMode: "sandbox", dispatchRepoId: input.repoId, dispatchPrNumber: input.pr ?? null, idempotency: input.idempotency });
      const out = await reserve(runnerPool, { accountId: input.accountId, runId: id, ...spend(input.role, input.workItemId!) } as never);
      if (out.decision !== "deny") return { runId: id };
      await writeRunStatus(runnerPool, { accountId: input.accountId, runId: id, from: "pending", to: "refused_spend", failureReason: out.reason as never });
      return { runId: id, refused: out.reason as never };
    },
  } as never;
  const advance = () =>
    createAdvanceModule(runnerPool, {
      starter,
      resolveRunSeat: seat,
      startAdvance: async () => undefined,
      triage: null,
      registry: {} as never,
      raiseEnvelopeAsk: createEnvelopeAsk(receiptPool),
      panel: async (_pool, _a, _w, ports) => {
        const answer = await ports.headroom!(["technical-architect", "product-owner"]);
        return answer.ok ? { status: "completed" } : { status: "refused", reason: "envelope_reached" };
      },
    });

  it.each(Object.keys(ROLE_PRICES))("review, the %s start: after \"raise\", a restarted start that no longer fits asks again", async (role) => {
    const p = await parked(CASES[4]!);
    await raise(p, p.w);
    await press(p, p.w, "raise_limit");
    await grow(p, 3.3);
    const out = await advance().advanceStartRun({ accountId: p.a.accountId, workItemId: p.w, step: `review:${HEAD}:${role}`, role, prompt: "review", haltEpoch: 0 } as never);
    expect(out).toEqual({ ok: false, reason: "envelope_exceeded" });
    expect(await open(p.w)).toHaveLength(1);
  });

  it("a panel round that only fits seat by seat is asked about, for the whole round", async () => {
    const p = await parked(CASES[7]!);
    await setLimit(p, 8.2); // 5.10 used: one seat of 2.05 fits, two do not
    const who = { accountId: p.a.accountId, userId: p.a.userId, workItemId: p.w, haltEpoch: 0 };
    for (let i = 0; i < 2; i++) expect(await advance().advancePanel(who)).toEqual({ status: "refused", reason: "envelope_reached" });
    expect(await open(p.w)).toEqual(["Raise the limit to $9.20"]);
  });

  /** A split parent whose two pieces share its limit, 5.10 of 6.10 used; k0 is parked at its build. */
  async function split(dial: "act" | null, weeklyUsd: number | null = null) {
    const f = await plannedFixture(admin, appPool, { table: [row("k0"), row("k1")], envelopeUsd: 6.1, weeklyUsd, dial });
    accounts.push(f.t.accountId);
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 days' WHERE work_item_id = $1", [f.parent]);
    const p = { a: f.t as SeedRefs, envelope: f.envelope!, spender: f.parent };
    await grow(p, 5.1);
    return { f, p };
  }
  async function parkPiece(s: Awaited<ReturnType<typeof split>>, key: string): Promise<string> {
    const w = s.f.kids[key]!;
    // What a launch does: the piece draws on its parent's limit.
    await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [w, s.f.envelope]);
    await approve(s.p.a, w, "advance_work_item", "1 day");
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 'envelope_reached', 0, $3)", [s.p.a.accountId, w, `wait:${randomUUID()}`]);
    await age(w, "5 hours");
    return w;
  }

  it("a parked piece of a split item whose parent has too little room: one question, on the parent, also when both pieces are parked", async () => {
    const s = await split(null);
    const [k0, k1] = [await parkPiece(s, "k0"), await parkPiece(s, "k1")];
    for (let i = 0; i < 2; i++) {
      await sweep({ w: k0 }, entry("build"));
      await sweep({ w: k1 }, entry("build"));
    }
    expect([...(await open(s.f.parent)), ...(await open(k0)), ...(await open(k1))]).toHaveLength(1);
    expect(await open(s.f.parent)).toHaveLength(1);
    await ticks();
    expect(await open(s.f.parent)).toHaveLength(1);
    // Raised: the next pass starts the parked pieces.
    await press(s.p, s.f.parent, "raise_limit");
    expect(await sweep({ w: k0 }, entry("build"))).toBe(true);
  });

  it("a piece at In progress keeps its own question; the parent's replaces it, and while the parent's is open the piece adds none", async () => {
    const s = await split(null);
    const k0 = await parkPiece(s, "k0");
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [k0]);
    await admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'failed')", [s.p.a.accountId, k0]);
    expect(await raise(s.p, k0)).toBe("raised");
    expect(await open(k0)).toHaveLength(1);
    expect(await raise(s.p, s.f.parent)).toBe("raised");
    expect((await asks(k0)).map((x) => x.withdrawn_reason)).toEqual(["superseded"]);
    expect(await raise(s.p, k0)).toBe("already_asked");
    expect(await open(k0)).toEqual([]);
    expect(await open(s.f.parent)).toHaveLength(1);
  });

  const fits = async () => ({ fits: true, remainingUsd: 20, priceUsd: PRICE, waitingUsd: 0 });
  const autoStart = () => createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child: { buildSupported: true, room: fits }, warn: () => {} });
  const requestsFor = async (w: string) => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM run_action_requests WHERE target_id = $1", [w])).rows[0]!.n);
  const runsFor = async (w: string) => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs WHERE work_item_id = $1 AND status <> 'refused_spend'", [w])).rows[0]!.n);
  const startRun = (a: SeedRefs, w: string) => insertAgentRun(runnerPool, { id: randomUUID(), accountId: a.accountId, workItemId: w, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, dispatchPrNumber: null });

  it("\"stop\" on a split item's question stands for its pieces: the dial's pass starts none, a dial's own request is no approval, and a person's approval of a piece ends it", async () => {
    const s = await split("act", 50.7);
    const k0 = await parkPiece(s, "k0");
    const k1 = s.f.kids.k1!;
    const gate = () => withTenant(receiptPool, s.p.a.accountId, (c) => gateChildLaunch(c, { accountId: s.p.a.accountId, childId: k1, deps: { buildSupported: true, room: fits } }));
    await raise(s.p, s.f.parent);
    await press(s.p, s.f.parent, "stop_item");
    await setLimit(s.p, 30.7);
    // Stopped: the dial's pass starts nothing and files nothing.
    expect((await autoStart().gateChild(s.p.a.accountId, k1)).outcome).toBe("not_ready");
    expect((await gate()).outcome).toBe("not_ready");
    expect(await requestsFor(k1)).toBe(0);
    expect(await sweep({ w: k0 }, entry("build"))).toBe(false);
    await expect(startRun(s.p.a, k1)).rejects.toMatchObject({ reason: "stopped_by_person" });
    expect(await raise(s.p, k0)).toBe("item_stopped");
    await approve(s.p.a, k0, "advance_work_item", "0");
    await setLimit(s.p, 5.3);
    expect(await raise(s.p, k0)).toBe("raised");
    await expect(startRun(s.p.a, k0)).resolves.toBeDefined();
  });

  it("the released-pieces pass files nothing for a stopped piece, and a request it did file in the approver's name is no approval", async () => {
    const s = await split("act");
    await raise(s.p, s.f.parent);
    await press(s.p, s.f.parent, "stop_item");
    await setLimit(s.p, 40.3);
    const k0 = s.f.kids.k0!;
    await autoStart().sweepAutoStart();
    expect([await requestsFor(k0), await requestsFor(s.f.kids.k1!), await runsFor(k0)]).toEqual([0, 0, 0]);
    // A stop answered after the pass had already decided: the request it files in the approver's name, and its audit row, as the pass writes them.
    await withTenant(receiptPool, s.p.a.accountId, s.p.a.userId, undefined, async (c) => {
      const r = await approveSubItemIn(c, { accountId: s.p.a.accountId, userId: s.p.a.userId }, { workItemId: s.f.parent, key: "k0", viaParentApproval: true }, { buildSupported: true, room: fits });
      await c.query("SELECT child_launch_release_audit($1::uuid, $2::uuid)", [k0, r.advanceActionId]);
    });
    expect(await requestsFor(k0)).toBe(1);
    await expect(startRun(s.p.a, k0)).rejects.toMatchObject({ reason: "stopped_by_person" });
  });

  /** An open setup request on the item with an automatic check, and what closes it: the check sweep's write, or a person's "Mark done". */
  async function setupRequest(a: SeedRefs, w: string, by: "check" | "mark_done"): Promise<void> {
    await withTenant(runnerPool, a.accountId, a.userId, undefined, async (c) => {
      const repoId = (await c.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [w])).rows[0]!.repo_id;
      const r = await proposeSetupRequest(c, { userId: a.userId, repoId, workItemId: w, kind: "env_var", target: "staging", envName: "API_KEY", reason: "the build needs it", check: "env_var_present" });
      if (by === "check") expect((await applyCheckOutcome(c, { id: r.id, outcome: { pass: true } })).result).toBe("resolved");
      else expect((await markSetupRequestDoneInTx(c, { id: r.id, userId: a.userId })).restart).not.toBeNull();
    });
  }
  const machineLaunch = (a: SeedRefs, w: string) => withTenant(receiptPool, a.accountId, async (c) => (await c.query<{ how: string | null }>("SELECT work_item_machine_launch($1::uuid) AS how", [w])).rows[0]!.how);

  it.each([["stopped_by_person", "stop"], ["parent_halted", "halt"]] as const)(
    "a setup check that passes by itself files its restart and lifts nothing: still %s; a person's \"Mark done\" does",
    async (reason, how) => {
      const s = await split("act");
      const k0 = s.f.kids.k0!;
      await withTenant(receiptPool, s.p.a.accountId, s.p.a.userId, undefined, async (c) => {
        const r = await approveSubItemIn(c, { accountId: s.p.a.accountId, userId: s.p.a.userId }, { workItemId: s.f.parent, key: "k0", viaParentApproval: true }, { buildSupported: true, room: fits });
        await c.query("SELECT child_launch_release_audit($1::uuid, $2::uuid)", [k0, r.advanceActionId]);
      });
      await admin.query("UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE target_id = $1", [k0]);
      if (how === "stop") {
        await raise(s.p, s.f.parent);
        await press(s.p, s.f.parent, "stop_item");
      } else await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid(), updated_at = now() WHERE id = $1", [s.f.parent]);
      await setLimit(s.p, 40.3);
      await setupRequest(s.p.a, k0, "check");
      expect(await requestsFor(k0)).toBe(2);
      await expect(startRun(s.p.a, k0)).rejects.toMatchObject({ reason });
      expect(await machineLaunch(s.p.a, k0)).toBe("released");
      await admin.query("UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE target_id = $1", [k0]);
      await setupRequest(s.p.a, k0, "mark_done");
      expect(await machineLaunch(s.p.a, k0)).toBeNull();
      await expect(startRun(s.p.a, k0)).resolves.toBeDefined();
    },
  );

  it.each([["halted", "parent_halted"], ["merged", "parent_ended"], ["closed_unmerged", "parent_ended"], ["closed", "parent_ended"]] as const)(
    "a parked piece whose parent is %s is neither started nor asked about, with or without room",
    async (state, reason) => {
      for (const limit of [6.1, 40.3]) {
        const s = await split(null);
        const k0 = await parkPiece(s, "k0");
        await setLimit(s.p, limit);
        if (state === "halted") await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid(), updated_at = now() WHERE id = $1", [s.f.parent]);
        else await admin.query("UPDATE work_items SET stage = $2, updated_at = now() WHERE id = $1", [s.f.parent, state]);
        expect(await sweep({ w: k0 }, entry("build"), 3)).toBe(false);
        expect([...(await asks(k0)), ...(await asks(s.f.parent))]).toEqual([]);
        expect(await raise(s.p, k0)).toBe("item_stopped");
        await expect(startRun(s.p.a, k0)).rejects.toMatchObject({ reason });
        // The way out: a person starts the piece itself.
        await approve(s.p.a, k0, "advance_work_item", "0");
        await expect(startRun(s.p.a, k0)).resolves.toBeDefined();
      }
    },
  );

  it.each(CASES.map((c) => [c.name, c] as const))("%s: after \"stop\" the sweep starts nothing, also once there is room", async (_name, c) => {
    const p = await parked(c);
    await raise(p, p.w);
    await press(p, p.w, "stop_item");
    await setLimit(p, 40.3);
    expect(await sweep(p, c.entry, 3)).toBe(false);
  });

  it("a reviewer's start refused, then \"stop\", then room: the next start of the waiting review is refused as stopped, and no run is made", async () => {
    const p = await parked(CASES[4]!);
    await grow(p, 0.9);
    const req = { accountId: p.a.accountId, workItemId: p.w, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "review", haltEpoch: 0 } as never;
    expect(await advance().advanceStartRun(req)).toEqual({ ok: false, reason: "envelope_exceeded" });
    await press(p, p.w, "stop_item");
    await setLimit(p, 40.3);
    const before = await runsFor(p.w);
    expect(await advance().advanceStartRun({ ...(req as object), step: `review:${HEAD}:code-reviewer:s1` } as never)).toEqual({ ok: false, reason: "stopped_by_person" });
    expect(await runsFor(p.w)).toBe(before);
  });

  it("a stopped item says so at once on the stalled list and promises no start by itself", async () => {
    const p = await parked(CASES[0]!);
    const principal = { accountId: p.a.accountId, userId: p.a.userId };
    const why = async () => (await listStalledItems({ pool: appPool, principal }, { limit: 10, now: new Date(Date.now() + 25 * 3_600_000) })).items.find((i) => i.workItemId === p.w)?.why;
    const starts = () => withTenant(runnerPool, p.a.accountId, (c) => buildStartsByItself(c, p.w));
    expect(await starts()).toBe(true);
    await raise(p, p.w);
    await press(p, p.w, "stop_item");
    expect(await why()).toBe(STOP_WORDS.stopped_by_person);
    expect(await starts()).toBe(false);
  });

  /** k0 launched by the dial itself (the real gate, under the confirmed weekly limit), then parked at its build with room to start. */
  async function dialLaunched(): Promise<{ s: Awaited<ReturnType<typeof split>>; k0: string }> {
    const s = await split("act", 50.7);
    await setLimit(s.p, 40.3);
    const k0 = s.f.kids.k0!;
    expect((await autoStart().gateChild(s.p.a.accountId, k0)).outcome).toBe("started");
    await admin.query("UPDATE run_action_requests SET state = 'done', created_at = now() - interval '1 day', finished_at = now() - interval '1 day', outcome = $2::jsonb WHERE target_id = $1", [k0, JSON.stringify({ work_item_id: k0, advance: "started" })]);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 'envelope_reached', 0, $3)", [s.p.a.accountId, k0, `wait:${randomUUID()}`]);
    await age(k0, "5 hours");
    return { s, k0 };
  }
  const setDial = (a: SeedRefs, disposition: string) =>
    admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', $3, 'balanced', 2, $4)", [a.accountId, a.repoId, disposition, a.userId]);

  it("a piece the dial launched restarts while the dial still starts it", async () => {
    const { k0 } = await dialLaunched();
    expect(await sweep({ w: k0 }, entry("build"))).toBe(true);
  });

  it.each([["the dial now asks", (a: SeedRefs) => setDial(a, "ask")], ["automatic starting is off", async (a: SeedRefs) => {
    await admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 0, version + 1, created_by FROM approval_envelopes WHERE account_id = $1 AND scope = 'weekly_autostart' AND version = 1", [a.accountId]);
  }]] as const)("a piece the dial launched waits for a person once %s, says so, and a person's start restarts it", async (_name, change) => {
    const { s, k0 } = await dialLaunched();
    await change(s.p.a);
    expect(await sweep({ w: k0 }, entry("build"), 3)).toBe(false);
    const said = await admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'stopped' AND code = 'start_needs_person'", [k0]);
    expect(said.rows).toHaveLength(1);
    // Its card says why (a planned PR has no number of its own, so it is on no stalled list).
    const card = () => withTenant(appPool, s.p.a.accountId, s.p.a.userId, (c) => readChildLaunch(c, { accountId: s.p.a.accountId, childId: k0, person: true }));
    // With no run behind it the card still offers Start, and says why it waits.
    expect(await card()).toMatchObject({ offers: "start", sentence: STOP_WORDS.start_needs_person });
    // With the refused run a parked piece has, it counts as started: the card carries the sentence as `waiting`.
    await admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'refused_spend')", [s.p.a.accountId, k0]);
    await admin.query("UPDATE work_item_driver_events SET created_at = now() WHERE work_item_id = $1 AND code = 'start_needs_person'", [k0]).catch(() => undefined);
    expect(await card()).toMatchObject({ started: true, waiting: STOP_WORDS.start_needs_person });
    const waiting = async () => (await card()).waiting;
    // The press starts it itself (the route's own workflow). If that workflow then waits at the limit and is lost, the sweep restarts it again: it is the person's now.
    await approve(s.p.a, k0, "advance_work_item", "0");
    expect(await waiting()).toBeUndefined();
    await expect(startRun(s.p.a, k0)).resolves.toBeDefined();
    await admin.query("UPDATE agent_runs SET status = 'refused_spend' WHERE work_item_id = $1", [k0]);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 'envelope_reached', 0, $3)", [s.p.a.accountId, k0, `wait:${randomUUID()}`]);
    await age(k0, "1 day");
    expect(await sweep({ w: k0 }, entry("build"))).toBe(true);
  });

  it("a piece a person launched keeps their approval when the dial later asks", async () => {
    const s = await split("act");
    await setLimit(s.p, 40.3);
    const k0 = await parkPiece(s, "k0");
    await setDial(s.p.a, "ask");
    expect(await sweep({ w: k0 }, entry("build"))).toBe(true);
  });

  it("the released-pieces pass after \"raise\", the room used again: it asks anew, once", async () => {
    const s = await split("act");
    const room = async (client: PoolClient, i: { accountId: string; envelopeId: string; childId: string }) => {
      const r = await childEnvelopeRoom(client, { accountId: i.accountId, envelopeId: i.envelopeId, childId: i.childId, firstRunUsd: PRICE });
      return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: PRICE, waitingUsd: r.pendingItems * PRICE };
    };
    const pass = createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child: { buildSupported: true, room }, warn: () => {} });
    const gate = () => pass.gateChild(s.p.a.accountId, s.f.kids.k0!);
    expect((await gate()).outcome).toBe("no_room");
    await press(s.p, s.f.parent, "raise_limit");
    await grow(s.p, 1.5);
    expect((await gate()).outcome).toBe("no_room");
    expect((await gate()).outcome).toBe("no_room");
    expect(await open(s.f.parent)).toHaveLength(1);
  });
});

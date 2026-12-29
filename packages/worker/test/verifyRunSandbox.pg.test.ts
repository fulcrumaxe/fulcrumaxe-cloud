import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEPLOY_VERIFIER_ROLE } from "@fulcrumaxe/runner-protocol";
import { DispatchFailedError, JobIssueError, type StartAgentRunInput } from "@fx/runner";
import { providerRefusal } from "../../runner/test/helpers/sdkError.js";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { placeDeployOrder } from "@fx/core/src/verify/orders.js";
import { openVerifyRow, readVerifyRow, startDeploying, type VerifyRow } from "@fx/core/src/verify/rows.js";
import { readSignInNeeds } from "@fx/core/src/verify/signInNeeds.js";
import { readItemVerify } from "@fx/core/src/work-items/itemVerify.js";
import { readVerifyAttempt } from "@fx/core/src/work-items/verifyDetail.js";
import { verifyExcusedNames } from "../../api/src/verifyExcusedNames.js";
import { ROUTES } from "../../api/src/routes/index.js";
import { buildVerifyPrompt } from "../../pipeline/src/verify/prompt.js";
import { outcomeFromAnswer } from "../../pipeline/src/verify/rules.js";
import { getWorkItemActivity } from "../../core/src/work-items/activity.js";
import { SANDBOX_EXCUSED_READS, sandboxVerdict } from "../../pipeline/src/verify/sandboxVerdict.js";
import { SANDBOX_ANSWER_SCHEMA } from "../../runner/src/sandboxAnswer.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatResult } from "../src/seat.js";
import { createVerifyCloser } from "../src/verifyCloser.js";
import { PUT_BACK_WAIT_MINUTES, RUN_WAIT_RETRY_MINUTES, createVerifyRun, type VerifyRunDeps } from "../src/verifyRun.js";
import { deployVerifyCapUsd } from "../src/deployVerifyFigures.js";
import type { VerifySandbox } from "../src/verifySandbox.js";
import { createVerifyStageSweep } from "../src/verifyStage.js";

/**
 * [pg] D#6 P5: a repository with no runner checked in our sandbox, through the verify stage's hand-offs against a real Postgres. The starter is a strict fake of the
 * cloud start (a launch spec, no checkout, no browser method, a `verify-stage:` key, idempotent on it); the session is a fake of `createVerifySandbox` (its own
 * conditions: verifySandbox.pg.test.ts). What it cannot fake: the sandbox, the browser and the app.
 */
const RUN_USD = 1.25;
const BASE = "https://app.example.test";
const KEY_RE = /^verify-stage:[0-9a-f-]{36}(:[1-9])?(:p\d+)?(:w\d+)?$/;
const sha = (c: string): string => c.repeat(40);
const shaN = (n: number): string => n.toString(16).padStart(40, "0");

type StartResult = "running" | "budget" | "capacity" | "not_started" | "broken" | "unauthorized" | "unpaid" | "refused" | "job_refused";
/** Starts that fail in a way no later try would mend, each with what the start threw: the provider's refusal is the installed SDK's own error. */
const PERMANENT: Record<string, () => Error> = { unauthorized: () => providerRefusal(401), unpaid: () => providerRefusal(402), refused: () => providerRefusal(403), job_refused: () => new JobIssueError("no_repository") };

async function statusEvent(admin: PoolClient, accountId: string, runId: string, to: string, failureReason: string | null): Promise<void> {
  await event(admin, accountId, runId, "run.status_changed", { from: "running", to, ...(failureReason === null ? {} : { failureReason }) });
}
async function event(admin: PoolClient, accountId: string, runId: string, kind: string, payload: unknown): Promise<void> {
  await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, (SELECT coalesce(max(seq), 0) + 1 FROM run_events WHERE run_id = $2), $3, $4::jsonb)", [accountId, runId, kind, JSON.stringify(payload)]);
}

class SandboxStarter implements RunStarter {
  calls: StartAgentRunInput[] = [];
  next: StartResult = "running";
  constructor(private readonly admin: () => PoolClient) {}
  async start(input: StartAgentRunInput) {
    const key = input.idempotency?.key ?? "";
    if (input.role !== DEPLOY_VERIFIER_ROLE || !KEY_RE.test(key)) throw new Error("starter: wrong role or key");
    if (input.verify?.method !== "playwright_sandbox" || input.verify.baseUrl !== BASE) throw new Error("starter: no launch spec");
    if (input.browserMethod !== undefined || input.cloneRepo !== undefined) throw new Error("starter: a sandbox check takes no browser method and no checkout");
    if (input.expectedExecutionMode !== "sandbox") throw new Error("starter: not the sandbox mode");
    this.calls.push(input);
    const admin = this.admin();
    const existing = await admin.query<{ run_id: string }>("SELECT run_id FROM agent_run_idempotency_keys WHERE account_id = $1 AND idempotency_key = $2", [input.accountId, key]);
    if (existing.rows[0] !== undefined) return { runId: existing.rows[0].run_id };
    const runId = randomUUID();
    const [status, reason] = { running: ["running", null], budget: ["refused_spend", "model_budget_exceeded"], capacity: ["cancelled", "provider_capacity"], not_started: ["failed", "sandbox_busy"], broken: ["failed", "sandbox_error"], unauthorized: ["failed", "internal_error"], unpaid: ["failed", "internal_error"], refused: ["failed", "internal_error"], job_refused: ["failed", "internal_error"] }[this.next];
    await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status, head_sha) VALUES ($1, $2, $3, 'local', $4, $5)`, [runId, input.accountId, input.role, status, input.headSha]);
    await statusEvent(admin, input.accountId, runId, status!, reason ?? null);
    await admin.query(`INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, $4)`, [input.accountId, key, runId, input.idempotency!.requestHash]);
    if (this.next === "budget") return { runId, refused: "model_budget_exceeded" };
    if (this.next === "capacity") throw new DispatchFailedError(runId, new Error("429"), "provider_capacity");
    if (this.next === "not_started") throw new DispatchFailedError(runId, new Error("busy"), "sandbox_busy");
    if (this.next === "broken") throw new DispatchFailedError(runId, new Error("launch"), "sandbox_error");
    if (PERMANENT[this.next] !== undefined) throw new DispatchFailedError(runId, PERMANENT[this.next]!(), "internal_error");
    return { runId };
  }
}

describe("D#6 P5: the sandbox check's hand-offs [pg]", { timeout: 180_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let a: SeedRefs;
  let starter: SandboxStarter;
  let on: boolean;
  let problem: Awaited<ReturnType<VerifySandbox["check"]>>;
  let revoked: string[];
  let revokeFails: boolean;
  let savesOn = false;
  let practiceFails = false;
  let practised: { runId: string; repoId: string; title: string; needs: { item: boolean; wallpaper: boolean } }[] = [];

  const sandbox: VerifySandbox = {
    enabled: () => on,
    excused: verifyExcusedNames(),
    saves: () => savesOn,
    practice: async (runId, repoId, title, needs) => {
      practised.push({ runId, repoId, title, needs });
      if (practiceFails) throw new Error("practice down");
    },
    check: async () => problem,
    open: async () => null,
    revoke: async (runId) => {
      revoked.push(runId);
      if (revokeFails) throw new Error("revoke down");
    },
  };
  const seatOf = (repoId: string): SeatResult =>
    ({
      ok: true,
      seat: { repoId, product: "team", roleCard: "card", model: "sonnet-5", capUsd: RUN_USD, timeoutMs: 600_000, limits: { maxRunMs: 600_000 }, maxExtensions: 0, spend: { purpose: "run", trigger: "foreground", estimateModelUsd: RUN_USD, estimateComputeUsd: 0, plan: "starter", monthlyModelBudgetUsd: 10, perSpawnCapUsd: RUN_USD } },
    }) as unknown as SeatResult;
  const deps = (): VerifyRunDeps => ({
    pool: writerPool,
    starter,
    resolveSeat: async (req) => seatOf(req.repoId),
    limits: () => ({ runUsd: RUN_USD, perRepoDailyUsd: 100, perRepoDailyRuns: 30 }),
    prompt: buildVerifyPrompt,
    outcome: outcomeFromAnswer,
    sandbox,
    sandboxOutcome: sandboxVerdict,
  });
  const run = () => createVerifyRun(deps());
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
  async function deployingRow(who: SeedRefs, repo: string, pr = 7, mergeSha = sha("c"), points = "1. [ui] Open the page\n2. [ui] Save a note"): Promise<{ row: VerifyRow; itemId: string }> {
    const itemId = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [itemId, who.accountId, repo]);
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, $4, 'k')`, [who.accountId, itemId, mergeSha, pr]);
    const body = points;
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'agent')`, [who.accountId, itemId, body]);
    const opened = await tenant(who, (c) => openVerifyRow(c, who.accountId, { workItemId: itemId, prNumber: pr, mergeSha }));
    if (!opened.opened) throw new Error(`not opened: ${opened.reason}`);
    await tenant(who, async (c) => {
      await startDeploying(c, who.accountId, opened.rowId, true);
      await placeDeployOrder(c, who.accountId, { rowId: opened.rowId, repoId: repo, mergeSha });
    });
    return { row: (await tenant(who, (c) => readVerifyRow(c, who.accountId, opened.rowId)))!, itemId };
  }
  const reread = (id: string) => tenant(a, (c) => readVerifyRow(c, a.accountId, id));
  let n = 0;
  async function fresh(o: { label?: string | null; mode?: string; points?: string } = {}) {
    n += 1;
    const repo = await newRepo(a, o.mode === undefined ? {} : { mode: o.mode });
    await admin.query("UPDATE verify_settings SET test_account_label = $2 WHERE repo_id = $1", [repo, o.label === undefined ? "octo" : o.label]);
    const made = await deployingRow(a, repo, 7, shaN(n), o.points);
    return { repo, ...made };
  }
  const ready = (repo: string, row: VerifyRow) => run().ready({ accountId: a.accountId, repoId: repo, row, deployedCommit: row.merge_sha });
  async function running(o: Parameters<typeof fresh>[0] = {}) {
    const made = await fresh(o);
    expect(await ready(made.repo, made.row)).toBe("started");
    return { ...made, row: (await reread(made.row.id))! };
  }
  async function end(row: VerifyRow, status: string, envelope: unknown, failureReason: string | null = null) {
    await admin.query("UPDATE agent_runs SET status = $2, envelope = $3::jsonb, ended_at = now() WHERE id = $1", [row.run_id, status, envelope === null ? null : JSON.stringify(envelope)]);
    await statusEvent(admin, a.accountId, row.run_id!, status, failureReason);
  }
  const settle = (repo: string, row: VerifyRow, now: "qualified" | "commit_not_deployed" | "deployment_unreachable" = "qualified") => run().settle({ accountId: a.accountId, repoId: repo, row, requalify: async () => now });
  const journey = (id: string, result = "pass") => ({ id, result, steps: [{ did: "opened the page", dom_fact: "the heading reads Hello", number: 1 }], console_errors: 0, undo_checked: true, reloaded: true });
  /** The browser server's own record: a list for every journey it began, `names` against the first. */
  const refused = (row: VerifyRow, names: Array<{ method: string; path: string; why?: string }> = []) => ({ journeys: Object.fromEntries(row.journeys.map((j, i) => [j.id, { entries: (i === 0 ? names : []).map((n) => ({ ...n, kind: n.method === "GET" ? "read" : "write", why: n.why ?? "403" })), more: false }])), outside: { entries: [], more: false } });
  /** The browser server marks a point one of whose own writes was answered 2xx: here, each point the tester calls saved on the server. */
  const answer = (row: VerifyRow, over: Record<string, unknown> = {}) => {
    const out = { schema: SANDBOX_ANSWER_SCHEMA, refusals: refused(row), journeys: row.journeys.map((j) => journey(j.id)), signed_in_as: "octo", reloads_seen: Object.fromEntries(row.journeys.map((j) => [j.id, 1])), seen_after_reload: row.journeys.map((j) => j.id), ...over };
    for (const j of out.journeys as { id: string; kept?: string }[]) if (j.kept === "server") Object.assign((out.refusals as ReturnType<typeof refused>).journeys[j.id] ?? {}, { saved: true, wrote: ["PUT /api/v1/context-rules", "POST /api/v1/discussions/d1/comments"] });
    return { fx_sandbox_answer: { v: 1, run_id: row.run_id, origin: BASE, answer: out } };
  };
  const refuse = (row: VerifyRow, method = "POST", route = "workItemApprove") => event(admin, a.accountId, row.run_id!, "verify.refused", { method, route });
  const view = (itemId: string) => tenant(a, (c) => readItemVerify(c, itemId));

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
    starter = new SandboxStarter(() => admin);
    on = true;
    problem = null;
    revoked = [];
    revokeFails = false;
    savesOn = false;
    practised = [];
  });

  it("off for the repository: ends no_browser, exactly as with no sandbox at all", async () => {
    on = false;
    const off = await fresh();
    const none = await fresh();
    expect(await ready(off.repo, off.row)).toBe("ended");
    const { sandbox: _s, sandboxOutcome: _o, ...bare } = deps();
    expect(await createVerifyRun(bare).ready({ accountId: a.accountId, repoId: none.repo, row: none.row, deployedCommit: none.row.merge_sha })).toBe("ended");
    const stored = async (id: string) => {
      const { id: _i, work_item_id: _w, merge_sha: _m, repo_id: _r, batch_id: _b, pr_number: _p, created_at: _c, updated_at: _u, finished_at: _f, journeys: _j, ...rest } = (await reread(id)) as VerifyRow & Record<string, unknown>;
      return rest;
    };
    expect(await stored(off.row.id)).toEqual(await stored(none.row.id));
    expect((await reread(off.row.id))!.reason_code).toBe("no_browser");
    expect(starter.calls).toEqual([]);
  });

  it("on: starts one sandbox run with the launch spec, and the row is running by playwright_sandbox", async () => {
    const r = await running();
    expect(r.row).toMatchObject({ status: "running", method: "playwright_sandbox" });
    expect(starter.calls).toHaveLength(1);
    // The journeys a reload can prove go to the sandbox, so an incomplete pass is handed back to the tester.
    const reload = r.row.journeys.filter((j) => j.persistence !== "view_only").map((j) => j.id);
    expect(reload.length).toBeGreaterThan(0);
    expect(starter.calls[0]!.verify!.reload).toEqual(reload);
  });

  it("one run per row when a tick repeats and when two overlap", async () => {
    const r = await fresh();
    await Promise.allSettled([ready(r.repo, r.row), ready(r.repo, r.row)]);
    await ready(r.repo, r.row);
    const { rows } = await admin.query("SELECT DISTINCT run_id FROM agent_run_idempotency_keys WHERE idempotency_key LIKE $1", [`verify-stage:${r.row.id}%`]);
    expect(rows).toHaveLength(1);
    expect(new Set(starter.calls.map((c) => c.idempotency!.key)).size).toBe(1);
  });

  it.each([
    ["test_account_missing", "sign_in_refused"],
    ["test_account_not_member", "sign_in_refused"],
    ["test_account_not_allowed", "sign_in_refused"],
    ["target_not_allowed", "run_failed"],
  ] as const)("%s ends the row before any run", async (detail, reason) => {
    problem = detail;
    const r = await fresh();
    expect(await ready(r.repo, r.row)).toBe("ended");
    expect(await view(r.itemId)).toMatchObject({ status: "unverified", reason, detail });
    expect(starter.calls).toEqual([]);
  });

  it("no test account named: nothing is paid for", async () => {
    const r = await fresh({ label: null });
    expect(await ready(r.repo, r.row)).toBe("ended");
    expect(await reread(r.row.id)).toMatchObject({ status: "unverified", reason_code: "account_unverifiable" });
    expect(starter.calls).toEqual([]);
  });

  /** A run's creation time is immutable to every writer; the test stands in for time passing with triggers off, in its own transaction. */
  async function age(rowId: string): Promise<void> {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET created_at = now() - make_interval(mins => $2::int) WHERE id IN (SELECT run_id FROM agent_run_idempotency_keys WHERE idempotency_key = $1)", [`verify-stage:${rowId}`, RUN_WAIT_RETRY_MINUTES + 1]);
    await admin.query("COMMIT");
  }

  it("no budget: the row waits, the card says so, and no further run row is made while the budget is still full", async () => {
    starter.next = "budget";
    const r = await fresh();
    expect(await ready(r.repo, r.row)).toBe("held");
    expect(await reread(r.row.id)).toMatchObject({ status: "deploying" });
    expect((await view(r.itemId))?.hold?.reason).toBe("account_budget");
    // The run was refused, so no sign-in of it stays good.
    expect(revoked).toEqual([(await reread(r.row.id))!.run_id ?? expect.any(String)]);
    // A seat whose compute cannot fit: the read-only check refuses, so nothing is written.
    const full = createVerifyRun({ ...deps(), resolveSeat: async (req) => {
      const seat = seatOf(req.repoId) as Extract<SeatResult, { ok: true }>;
      return { ...seat, seat: { ...seat.seat, spend: { ...seat.seat.spend, estimateComputeUsd: 1_000_000 } } };
    } });
    expect(await full.ready({ accountId: a.accountId, repoId: r.repo, row: r.row, deployedCommit: r.row.merge_sha })).toBe("held");
    expect(starter.calls).toHaveLength(1);
    starter.next = "running";
    expect(await ready(r.repo, r.row)).toBe("started");
    expect(starter.calls.at(-1)!.idempotency!.key).toBe(`verify-stage:${r.row.id}:w1`);
  });

  it("no sandbox capacity: the row waits, the card says so, and it asks again after the wait with a new key", async () => {
    starter.next = "capacity";
    const r = await fresh();
    expect(await ready(r.repo, r.row)).toBe("held");
    expect((await view(r.itemId))?.hold?.reason).toBe("sandbox_capacity");
    expect(revoked).toHaveLength(1);
    expect(await ready(r.repo, r.row)).toBe("held");
    expect(starter.calls).toHaveLength(1);
    await age(r.row.id);
    starter.next = "running";
    expect(await ready(r.repo, r.row)).toBe("started");
    expect(starter.calls.at(-1)!.idempotency!.key).toBe(`verify-stage:${r.row.id}:w1`);
  });

  /** Each excused read in both records: as our app stores a refusal of it, and by its path as the browser server lists it. */
  const stored = SANDBOX_EXCUSED_READS.map(({ path }) => ({ path, route: ROUTES.find((x) => x.method === "GET" && x.path === path)?.operationId ?? path }));

  it.each(stored)("the shell's own refused read of $path neither blocks nor shows; a write on the same path blocks", async ({ path, route }) => {
    const read = await running();
    await refuse(read.row, "GET", route);
    await end(read.row, "succeeded", answer(read.row, { refusals: refused(read.row, [{ method: "GET", path: path.replace("{id}", "r1") }]) }));
    await settle(read.repo, read.row);
    expect(await reread(read.row.id)).toMatchObject({ status: "verified" });
    const write = await running();
    await refuse(write.row, "PUT", route);
    await end(write.row, "succeeded", answer(write.row));
    await settle(write.repo, write.row);
    expect(await view(write.itemId)).toMatchObject({ status: "unverified", reason: "journey_blocked", detail: "person_step" });
  });

  it.each([["GET", "getAccountBuildConcurrency"], ["GET", "/api/v1/account"], ["GET", "(unlisted)"], ["HEAD", "getAccount"]])("a refusal that is not exactly an excused one (%s %s) blocks", async (method, route) => {
    const r = await running();
    await refuse(r.row, method, route);
    await end(r.row, "succeeded", answer(r.row));
    await settle(r.repo, r.row);
    expect(await reread(r.row.id)).toMatchObject({ status: "unverified", reason_code: "journey_blocked" });
  });

  /** Every run of the row, made old enough for its wait to have passed. */
  async function waited(rowId: string): Promise<void> {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET created_at = created_at - interval '1 hour', ended_at = ended_at - interval '1 hour' WHERE id IN (SELECT run_id FROM agent_run_idempotency_keys WHERE idempotency_key LIKE $1)", [`verify-stage:${rowId}%`]);
    await admin.query("COMMIT");
  }

  it.each([
    ["not_started", "sandbox_start_busy"],
    ["broken", "sandbox_not_started"],
  ] as const)("a sandbox that does not start (%s) is tried three times, each under its own key, then ends with why", async (how, detail) => {
    starter.next = how;
    const r = await fresh();
    for (const [i, key] of ["", ":w1"].entries()) {
      expect(await ready(r.repo, r.row)).toBe("held");
      expect((await view(r.itemId))?.hold?.reason).toBe("sandbox_restart");
      // Not before the wait.
      expect(await ready(r.repo, r.row)).toBe("held");
      expect(starter.calls).toHaveLength(i + 1);
      expect(starter.calls.at(-1)!.idempotency!.key).toBe(`verify-stage:${r.row.id}${key}`);
      await waited(r.row.id);
    }
    expect(await ready(r.repo, r.row)).toBe("ended");
    expect(starter.calls.map((c) => c.idempotency!.key)).toEqual(["", ":w1", ":w2"].map((k) => `verify-stage:${r.row.id}${k}`));
    expect(await view(r.itemId)).toMatchObject({ status: "unverified", reason: "run_failed", detail });
    expect(revoked).toHaveLength(3);
  });

  it.each([
    ["unauthorized", "sandbox_start_not_allowed"],
    ["unpaid", "sandbox_start_unpaid"],
    ["refused", "sandbox_start_not_allowed"],
    ["job_refused", "sandbox_not_started"],
  ] as const)("a start that no later try would mend (%s) ends the check at once, with why", async (how, detail) => {
    starter.next = how;
    const r = await fresh();
    expect(await ready(r.repo, r.row)).toBe("ended");
    expect(starter.calls).toHaveLength(1);
    expect(await view(r.itemId)).toMatchObject({ status: "unverified", reason: "run_failed", detail });
  });

  it.each(["closed", "halted"] as const)("an item %s by a person between two tries gets no further one", async (how) => {
    starter.next = "not_started";
    const r = await fresh();
    expect(await ready(r.repo, r.row)).toBe("held");
    await admin.query(how === "closed" ? "UPDATE work_items SET stage = 'closed' WHERE id = $1" : "UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [r.itemId]);
    await waited(r.row.id);
    expect(await ready(r.repo, r.row)).toBe("ended");
    expect(starter.calls).toHaveLength(1);
    expect(await view(r.itemId)).toMatchObject({ status: "unverified", detail: "sandbox_not_started" });
  });

  it("a start that works on the second try runs the check", async () => {
    starter.next = "not_started";
    const r = await fresh();
    expect(await ready(r.repo, r.row)).toBe("held");
    await waited(r.row.id);
    starter.next = "running";
    expect(await ready(r.repo, r.row)).toBe("started");
    expect(await reread(r.row.id)).toMatchObject({ status: "running" });
  });

  it("a reported failure with no readable record of refusals is blocked, kept, and opens no bug item", async () => {
    const r = await running();
    const journeys = r.row.journeys.map((j) => journey(j.id, "fail"));
    await end(r.row, "succeeded", answer(r.row, { journeys, refusals: undefined }));
    await settle(r.repo, r.row);
    const stored = await reread(r.row.id);
    expect(stored).toMatchObject({ status: "unverified", reason_code: "journey_blocked", bug_item_id: null });
    expect(stored!.result![0]).toMatchObject({ result: "blocked", reported_fail: true, steps: [{ dom_fact: "the heading reads Hello" }] });
    expect(await view(r.itemId)).toMatchObject({ detail: "request_not_completed" });
  });

  it("verifies an evidenced answer, and keeps the result when the revoke fails", async () => {
    revokeFails = true;
    const r = await running();
    await end(r.row, "succeeded", answer(r.row));
    expect(await settle(r.repo, r.row)).toBe("settled");
    expect(await reread(r.row.id)).toMatchObject({ status: "verified" });
    expect(revoked).toEqual([r.row.run_id]);
  });

  it.each(["commit_not_deployed", "deployment_unreachable"] as const)("the app has moved on at the end (%s): no verdict", async (now) => {
    const r = await running();
    await end(r.row, "succeeded", answer(r.row));
    await settle(r.repo, r.row, now);
    expect(await reread(r.row.id)).toMatchObject({ status: "unverified", reason_code: now });
  });

  it("the stage reads the deployed commit again at the end", async () => {
    const r = await running();
    await end(r.row, "succeeded", answer(r.row));
    await createVerifyStageSweep({
      pool: writerPool,
      host: { mergeCommit: async () => null, commit: async () => null, relation: async () => "unknown" },
      health: async () => ({ kind: "ok", commit: shaN(999_999) }),
      list: async () => [{ account_id: a.accountId, repo_id: r.repo }],
      ...run(),
    })();
    expect(await reread(r.row.id)).toMatchObject({ status: "unverified", reason_code: "commit_not_deployed" });
  });

  it("a refused write in our app's rows blocks a pass though the browser's record is empty for every journey of the row, and the card names it", async () => {
    const r = await running();
    await refuse(r.row);
    await refuse(r.row);
    // The second line of defence: whatever the browser server failed to record against a journey, our app's own rows still hold.
    const clean = answer(r.row);
    expect(Object.values(clean.fx_sandbox_answer.answer.refusals.journeys).map((list) => list.entries)).toEqual(r.row.journeys.map(() => []));
    await end(r.row, "succeeded", clean);
    await settle(r.repo, r.row);
    expect(await view(r.itemId)).toMatchObject({ status: "unverified", reason: "journey_blocked", detail: "person_step", refused: ["POST workItemApprove"] });
  });

  it("a refusal only the browser server saw is no pass, though our app recorded none", async () => {
    const r = await running();
    await end(r.row, "succeeded", answer(r.row, { refusals: refused(r.row, [{ method: "POST", path: "/api/v1/work-items/{id}/approve" }]) }));
    await settle(r.repo, r.row);
    const card = await view(r.itemId);
    expect(card).toMatchObject({ status: "unverified", reason: "journey_blocked", detail: "person_step" });
    expect(card?.refused).toBeUndefined();
    expect((await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))?.journeys[0]?.refused).toEqual(["POST /api/v1/work-items/{id}/approve"]);
  });

  it("a journey recorded as refused keeps the names for the card, and the row asks for a person", async () => {
    const r = await running();
    await end(r.row, "succeeded", answer(r.row));
    const journeys = r.row.journeys.map((j) => ({ ...journey(j.id, "blocked"), result: "blocked" as const, refused: ["GET billing"] }));
    await createVerifyRun({ ...deps(), sandboxOutcome: () => ({ input: { status: "unverified", reason: "journey_blocked", result: journeys }, failedJourneyIds: [] }) }).settle({ accountId: a.accountId, repoId: r.repo, row: r.row, requalify: async () => "qualified" });
    expect((await view(r.itemId))?.detail).toBe("person_step");
    expect((await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))?.journeys[0]?.refused).toEqual(["GET billing"]);
  });

  const changed = (row: VerifyRow, table: string, outcome: string | null) =>
    admin.query("INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, outcome) VALUES ($1, $2, $3, jsonb_build_object('id', gen_random_uuid()::text), 'update', $4)", [a.accountId, row.run_id, table, outcome]);

  it.each([
    ["undone by the check", "context_rules", "undone", "verified", undefined],
    ["left standing", "context_rules", "restored", "unverified", "change_left_standing"],
    ["given up on", "context_rules", "left_failed", "unverified", "change_not_put_back"],
    ["changed by someone else", "context_rules", "left_changed", "unverified", "change_not_put_back"],
    ["in use", "context_rules", "left_in_use", "unverified", "change_not_put_back"],
    ["still being put back", "context_rules", null, "unverified", "change_being_put_back"],
    ["nothing saved at all", null, null, "unverified", "nothing_saved"],
  ] as const)("a check that may save, with its change %s", async (_name, table, outcome, status, detail) => {
    savesOn = true;
    const r = await running({ points: "1. [ui] Open the page [changes: exclude-rule]\n2. [ui] Save a note [changes: exclude-rule]" });
    expect(starter.calls[0]!.prompt).toContain("You may save only these");
    if (table !== null) await changed(r.row, table, outcome);
    // A practice object the put-back had to leave is nothing a person can find, so the card does not name it.
    if (outcome === "left_failed") {
      await changed(r.row, "work_items", "left_in_use");
      await admin.query("UPDATE verify_changes SET practice = 'made' WHERE run_id = $1 AND table_name = 'work_items'", [r.row.run_id]);
    }
    await end(r.row, "succeeded", answer(r.row, { journeys: r.row.journeys.map((j) => ({ ...journey(j.id), kept: "server" })), writes_seen: Object.fromEntries(r.row.journeys.map((j) => [j.id, 1])) }));
    await settle(r.repo, r.row);
    expect((await reread(r.row.id))!.status).toBe(status);
    expect((await view(r.itemId))?.detail ?? undefined).toBe(detail);
    // The card reads the record afresh, so it follows the sweep: still being tried, given up on, or nothing left to say.
    const shown = (await getWorkItemActivity({ pool: writerPool, principal: { accountId: a.accountId, userId: a.userId } }, r.itemId)).verify?.put_back;
    const rule = ["a pin or exclude rule"];
    const why: Record<string, object> = { left_failed: { pending: false, left: rule }, left_changed: { pending: false, left: [], changed: rule }, left_in_use: { pending: false, left: [], used: rule } };
    expect(shown).toEqual(outcome?.startsWith("left") ? why[outcome] : table !== null && outcome === null ? { pending: true, left: [] } : undefined);
  });

  it("a check that may save: a point that says it saves, with no write seen, is not a pass", async () => {
    savesOn = true;
    const r = await running({ points: "1. [ui] Open the page [changes: nothing]\n2. [ui] Save a note [changes: exclude-rule]" });
    await changed(r.row, "context_rules", "undone");
    await end(r.row, "succeeded", answer(r.row, { journeys: r.row.journeys.map((j) => ({ ...journey(j.id), kept: j.text === "Save a note" ? "server" : "nothing" })), writes_seen: Object.fromEntries(r.row.journeys.map((j) => [j.id, 0])) }));
    await settle(r.repo, r.row);
    expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "hollow_pass" });
    const points = (await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))?.journeys;
    expect(points?.map((p) => p.status === "passed")).toEqual(r.row.journeys.map((j) => j.text !== "Save a note"));
  });

  it.each([
    ["a write was recorded for what it says stayed in the browser", "browser", 1],
    ["it speaks of saving and says nothing about where", undefined, 0],
  ] as const)("a check that may save goes to a person when %s", async (_name, kept, writes) => {
    savesOn = true;
    const r = await running();
    await end(r.row, "succeeded", answer(r.row, { journeys: r.row.journeys.map((j) => ({ ...journey(j.id), ...(kept === undefined ? {} : { kept }) })), writes_seen: Object.fromEntries(r.row.journeys.map((j) => [j.id, writes])) }));
    await settle(r.repo, r.row);
    expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "journey_blocked" });
    expect((await view(r.itemId))?.detail).toBe("save_unclear");
  });

  it.each([
    ["holds a row of the thing the point names", "discussion_comments", "verified"],
    ["holds only rows of something else", "context_rules", "unverified"],
  ] as const)("a check that may save: mark, statement and write pass only when the server's record %s", async (_name, table, status) => {
    savesOn = true;
    const r = await running({ points: "1. [ui] Open the page [changes: nothing]\n2. [ui] A new comment appears [changes: comment]" });
    expect(r.row.journeys.map((j) => [j.text, j.change])).toEqual([["Open the page", "none"], ["A new comment appears", "comment"]]);
    await changed(r.row, table, "undone");
    await end(r.row, "succeeded", answer(r.row, { journeys: r.row.journeys.map((j) => ({ ...journey(j.id), kept: j.change === "none" ? "nothing" : "server" })), writes_seen: { c1: 0, c2: 1 } }));
    await settle(r.repo, r.row);
    expect((await reread(r.row.id))!.status).toBe(status);
    expect((await reread(r.row.id))!.result!.map((j) => j.result)).toEqual(["pass", status === "verified" ? "pass" : "blocked"]);
    if (status !== "verified") expect((await view(r.itemId))?.detail).toBe("save_unclear");
  });

  it.each([true, false])("a check gets practice objects only when it may save (%s), and only those its points ask for", async (may) => {
    savesOn = may;
    const r = await running({ points: "1. [ui] A person closes and reopens an item" });
    expect(practised.map((p) => [p.runId, p.needs])).toEqual(may ? [[r.row.run_id, { item: true, wallpaper: false, queue: false }]] : []);
  });

  it("a point about priority asks for the cards", async () => {
    savesOn = true;
    const r = await running({ points: "1. [ui] Set an item to Urgent and save [changes: item]" });
    expect(practised.map((p) => [p.runId, p.needs])).toEqual([[r.row.run_id, { item: false, wallpaper: false, queue: true }]]);
  });

  it("a check whose practice objects cannot be made is not run, and the row says the fault was ours", async () => {
    savesOn = true;
    practiceFails = true;
    try {
      const made = await fresh({ points: "1. [ui] A person closes and reopens an item" });
      expect(await ready(made.repo, made.row)).toBe("ended");
      const r = { ...made, row: (await reread(made.row.id))! };
      expect(r.row).toMatchObject({ status: "unverified", reason_code: "run_failed", bug_item_id: null });
      expect((await view(r.itemId))?.detail).toBe("practice_not_made");
      expect(revoked).toContain(practised.at(-1)!.runId);
    } finally {
      practiceFails = false;
    }
  });

  it("a journey that fails with evidence fails the row", async () => {
    const r = await running();
    await end(r.row, "succeeded", answer(r.row, { journeys: r.row.journeys.map((j) => journey(j.id, "fail")) }));
    await settle(r.repo, r.row);
    const stored = await reread(r.row.id);
    expect(stored).toMatchObject({ status: "failed" });
    expect(stored!.bug_item_id).not.toBeNull();
    expect(stored!.result![0]).not.toHaveProperty("reported_fail");
  });

  it.each(["our app's rows", "the browser server's record"])("a failure seen while something was refused (in %s) is blocked, keeps what the tester saw, and opens no bug item", async (where) => {
    const r = await running();
    const server = where === "our app's rows";
    if (server) await refuse(r.row);
    const journeys = r.row.journeys.map((j, i) => journey(j.id, i === 0 ? "fail" : "pass"));
    await end(r.row, "succeeded", answer(r.row, { journeys, ...(server ? {} : { refusals: refused(r.row, [{ method: "POST", path: "/api/v1/work-items/{id}/approve" }]) }) }));
    await settle(r.repo, r.row);
    const stored = await reread(r.row.id);
    expect(stored).toMatchObject({ status: "unverified", reason_code: "journey_blocked", bug_item_id: null });
    expect(stored!.result![0]).toMatchObject({ result: "blocked", reported_fail: true, steps: [{ did: "opened the page", dom_fact: "the heading reads Hello" }] });
    expect((await view(r.itemId))?.detail).toBe("person_step");
    const seen = (await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))!.journeys[0]!;
    expect(seen).toMatchObject({ status: "blocked", reported_fail: true, reason: null });
    expect(seen.steps.at(-1)).toMatchObject({ result: "failed", reason: null, note: "the heading reads Hello" });
  });

  it.each(["rule", "no_response"])("a failure seen while a request was stopped (%s) is blocked as not completed, keeps what the tester saw, and opens no bug item", async (why) => {
    const r = await running();
    const journeys = r.row.journeys.map((j, i) => journey(j.id, i === 0 ? "fail" : "pass"));
    await end(r.row, "succeeded", answer(r.row, { journeys, refusals: refused(r.row, [{ method: "POST", path: "/api/v1/work-items/{id}/approve", why }]) }));
    await settle(r.repo, r.row);
    const stored = await reread(r.row.id);
    expect(stored).toMatchObject({ status: "unverified", reason_code: "journey_blocked", bug_item_id: null });
    expect(stored!.result![0]).toMatchObject({ result: "blocked", reported_fail: true, steps: [{ dom_fact: "the heading reads Hello" }] });
    expect(await view(r.itemId)).toMatchObject({ detail: "request_not_completed" });
  });

  it.each(["a step left to a person", "a refused request"])("a failure stays a failure and files its bug when a different point has %s", async (what) => {
    savesOn = true;
    const r = await running();
    const left = what === "a step left to a person";
    const journeys = r.row.journeys.map((j, i) => (i === 0 ? journey(j.id, "fail") : { ...journey(j.id, left ? "blocked" : "pass"), ...(left ? { for_person: "approve" } : {}) }));
    // The refusal the browser server saw is on the second point, and the app's own row says the same.
    const approve = { method: "POST", path: "/api/v1/work-items/{id}/approve", kind: "write", why: "403" };
    const refusals = { journeys: Object.fromEntries(r.row.journeys.map((j, i) => [j.id, { entries: !left && i === 1 ? [approve] : [], more: false }])), outside: { entries: [], more: false } };
    if (!left) await refuse(r.row);
    await end(r.row, "succeeded", answer(r.row, { journeys, refusals }));
    await settle(r.repo, r.row);
    const stored = await reread(r.row.id);
    expect(stored).toMatchObject({ status: "failed" });
    expect(stored!.bug_item_id).not.toBeNull();
    expect(stored!.result![0]).toMatchObject({ result: "fail" });
    expect(stored!.result![0]).not.toHaveProperty("reported_fail");
    expect(stored!.result![1]).toMatchObject(left ? { result: "blocked", for_person: "Pipeline: approve the item." } : { result: "blocked", refused: [expect.stringContaining("approve")] });
  });

  describe("a check with more points than one run holds", () => {
    const eight = Array.from({ length: 8 }, (_, i) => `${i + 1}. [ui] Page number ${i + 1} opens`).join("\n");
    /** The row as the part in flight sees it: only that part's points. */
    const part = (row: VerifyRow): VerifyRow => ({ ...row, journeys: row.journeys.filter((j) => row.part_points!.includes(j.id)) });
    /** The stage's own move for a row between parts: deploying again, on the order that already ran (verifyStage.ts), then ready. */
    async function between(id: string) {
      await tenant(a, (c) => startDeploying(c, a.accountId, id, true));
      return (await reread(id))!;
    }
    async function next(repo: string, id: string) {
      const before = await between(id);
      const said = await ready(repo, before);
      expect([said, (await reread(id))!.hold_reason]).toEqual(["started", null]);
      return (await reread(id))!;
    }

    it("runs the parts one after the other, each with its own run and sign-in, and verifies only at the end", async () => {
      const r = await running({ points: eight });
      expect(r.row.part_points).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
      expect(starter.calls[0]!.prompt).not.toContain("Page number 7 opens");
      await end(r.row, "succeeded", answer(part(r.row)));
      expect(await settle(r.repo, r.row)).toBe("settled");
      const waiting = (await reread(r.row.id))!;
      expect(waiting).toMatchObject({ status: "pending", finished_at: null });
      expect(waiting.parts.map((p) => [p.run_id, p.commit, p.status])).toEqual([[r.row.run_id, r.row.merge_sha, "verified"]]);
      expect(revoked).toEqual([r.row.run_id]);
      // The sweep reading the old row again (a crash between the two parts) adds nothing and repeats nothing.
      await settle(r.repo, r.row);
      expect((await reread(r.row.id))!.parts).toHaveLength(1);
      expect(starter.calls).toHaveLength(1);

      const second = await next(r.repo, r.row.id);
      expect(second.run_id).not.toBe(r.row.run_id);
      expect(second.part_points).toEqual(["c7", "c8"]);
      expect(starter.calls[1]!.prompt).not.toContain("Page number 1 opens");
      // While the second part runs: the first part's points show their result, the others none, and the start is still the first part's.
      const halfway = (await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))!;
      expect(halfway.journeys.map((j) => j.status)).toEqual(["passed", "passed", "passed", "passed", "passed", "passed", "skipped", "skipped"]);
      expect(halfway.started_at).toBe(r.row.started_at!.toISOString());
      await end(second, "succeeded", answer(part(second)));
      await settle(r.repo, second);
      const done = (await reread(r.row.id))!;
      expect(done).toMatchObject({ status: "verified" });
      expect(done.result!.map((x) => [x.id, x.result])).toEqual(second.journeys.map((j) => [j.id, "pass"]));
      expect((await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))!.progress).toEqual({ parts: 2, checked: 8, total: 8, commits_differ: false });
    });

    it("fails on a failure of any part, files one bug, and still checks the rest", async () => {
      const r = await running({ points: eight });
      const first = part(r.row);
      await end(r.row, "succeeded", answer(first, { journeys: first.journeys.map((j, i) => journey(j.id, i === 0 ? "fail" : "pass")) }));
      await settle(r.repo, r.row);
      expect((await reread(r.row.id))!).toMatchObject({ status: "pending", bug_item_id: null });
      // The card says so at once; the bug waits for the end.
      expect((await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))!.progress).toMatchObject({ parts: 1, problem_part: 1 });
      const second = await next(r.repo, r.row.id);
      await end(second, "succeeded", answer(part(second)));
      await settle(r.repo, second);
      const done = (await reread(r.row.id))!;
      expect(done.status).toBe("failed");
      expect(done.bug_item_id).not.toBeNull();
    });

    it("makes practice objects for each part by itself, for that part's points only", async () => {
      savesOn = true;
      const points = ["1. [ui] A person closes and reopens an item", ...Array.from({ length: 6 }, (_, i) => `${i + 2}. [ui] Page number ${i + 2} opens`), "8. [ui] A person can delete a wallpaper"].join("\n");
      const r = await running({ points });
      const held = part(r.row);
      expect(practised.map((p) => [p.runId, p.needs])).toEqual([[r.row.run_id, { item: held.journeys.some((j) => j.id === "c1"), wallpaper: held.journeys.some((j) => j.id === "c8"), queue: false }]]);
      const firstTitle = practised[0]!.title;
      await end(r.row, "succeeded", answer(held));
      await settle(r.repo, r.row);
      const second = await next(r.repo, r.row.id);
      const later = practised.slice(1);
      const rest = part(second).journeys;
      expect(later.map((p) => p.runId)).toEqual(rest.some((j) => j.id === "c1" || j.id === "c8") ? [second.run_id] : []);
      expect(starter.calls[1]!.prompt).not.toContain(firstTitle);
    });

    it("puts a part's changes back before the next part, waits while that is not done, and then gives the check to a person", async () => {
      revokeFails = true;
      const r = await running({ points: eight });
      await end(r.row, "succeeded", answer(part(r.row)));
      await settle(r.repo, r.row);
      expect((await reread(r.row.id))!).toMatchObject({ status: "pending" });
      // The put-back did not happen: one change of the first part is still open.
      await admin.query("INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op) VALUES ($1, $2, 'context_rules', jsonb_build_object('id', gen_random_uuid()::text), 'update')", [a.accountId, r.row.run_id]);
      const waiting = await between(r.row.id);
      expect(await ready(r.repo, waiting)).toBe("held");
      expect(starter.calls).toHaveLength(1);
      // Past the limit it is a person's, and what the first part found stays.
      const old = JSON.stringify([{ ...waiting.parts[0]!, at: new Date(Date.now() - (PUT_BACK_WAIT_MINUTES + 1) * 60_000).toISOString() }]);
      await admin.query("ALTER TABLE verify_rows DISABLE TRIGGER USER");
      try {
        await admin.query("UPDATE verify_rows SET parts = $2::jsonb WHERE id = $1", [r.row.id, old]);
      } finally {
        await admin.query("ALTER TABLE verify_rows ENABLE TRIGGER USER");
      }
      expect(await ready(r.repo, (await reread(r.row.id))!)).toBe("ended");
      const done = (await reread(r.row.id))!;
      expect(done).toMatchObject({ status: "unverified", reason_code: "put_back_failed" });
      expect(done.result!.filter((x) => x.result === "pass")).toHaveLength(6);
    });

    it("gives the check to a person at once when a change could not be put back", async () => {
      const r = await running({ points: eight });
      await end(r.row, "succeeded", answer(part(r.row)));
      await settle(r.repo, r.row);
      await admin.query("INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, outcome) VALUES ($1, $2, 'context_rules', jsonb_build_object('id', gen_random_uuid()::text), 'update', 'left_changed')", [a.accountId, r.row.run_id]);
      expect(await ready(r.repo, await between(r.row.id))).toBe("ended");
      expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "put_back_failed" });
      expect(starter.calls).toHaveLength(1);
    });

    /** The run's spend, as the ledger records it. */
    const spent = (runId: string, usd: number) => admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', $2, $3)", [a.accountId, usd, runId]);
    const daily = (perRepoDailyUsd: number) => createVerifyRun({ ...deps(), limits: () => ({ runUsd: RUN_USD, perRepoDailyUsd, perRepoDailyRuns: 30 }) });
    /** What the two parts of the eight points are planned to cost. */
    const planned = () => deployVerifyCapUsd(RUN_USD, 6) + deployVerifyCapUsd(RUN_USD, 2);

    it("gives a check whose parts together cost more than the day's amount to a person when its row opens", async () => {
      const r = await fresh({ points: eight });
      expect(await daily(planned()).opened({ accountId: a.accountId, repoId: r.repo, row: r.row })).toBeUndefined();
      expect(await daily(planned() - 0.01).opened({ accountId: a.accountId, repoId: r.repo, row: r.row })).toBe("ended");
      expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "over_daily_amount" });
      expect(starter.calls).toHaveLength(0);
    });

    it("stops before a repeated part when what the check has used and that part pass the day's amount, and keeps the earlier answers", async () => {
      const r = await running({ points: eight });
      await spent(r.row.run_id!, 1);
      await end(r.row, "succeeded", answer(part(r.row)));
      await settle(r.repo, r.row);
      const second = await next(r.repo, r.row.id);
      // The app no longer knows the session: the same part is asked again. The money already used is more than the plan had, on whatever day it was spent.
      await spent(second.run_id!, planned());
      await end(second, "succeeded", answer(part(second), { signed_in_as: undefined, signed_in_as_unavailable: "sign_in_expired" }));
      await settle(r.repo, second);
      expect((await reread(r.row.id))!).toMatchObject({ status: "pending", sign_in_parks: 1 });
      const third = await between(r.row.id);
      expect(await daily(planned()).ready({ accountId: a.accountId, repoId: r.repo, row: third, deployedCommit: third.merge_sha })).toBe("ended");
      const done = (await reread(r.row.id))!;
      expect(done).toMatchObject({ status: "unverified", reason_code: "over_daily_amount" });
      expect(done.result!.filter((x) => x.result === "pass")).toHaveLength(6);
      expect(starter.calls).toHaveLength(2);
    });

    it("files the bug when the closing sweep ends a row whose earlier part failed", async () => {
      const r = await running({ points: eight });
      const first = part(r.row);
      await end(r.row, "succeeded", answer(first, { journeys: first.journeys.map((j, i) => journey(j.id, i === 0 ? "fail" : "pass")) }));
      await settle(r.repo, r.row);
      // The list is the database's: only this row is named, as one whose repository is no longer reachable.
      const listing = {
        query: async (sql: string) => ({ rows: sql.includes("verify_row_list_unlisted") ? [{ account_id: a.accountId, row_id: r.row.id, why: "repo_not_reachable" }] : [] }),
        connect: () => writerPool.connect(),
      } as unknown as Pool;
      expect((await createVerifyCloser(listing, async () => false)()).rows).toBe(1);
      const done = (await reread(r.row.id))!;
      expect(done.status).toBe("failed");
      expect(done.bug_item_id).not.toBeNull();
    });

    it("never verifies a row whose repository moved to a runner between parts", async () => {
      const r = await running({ points: eight });
      await end(r.row, "succeeded", answer(part(r.row)));
      await settle(r.repo, r.row);
      await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [r.repo]);
      expect(await ready(r.repo, await between(r.row.id))).toBe("ended");
      expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "method_changed" });
      expect(starter.calls).toHaveLength(1);
    });

    it("gives up a wait for the account's budget after a day", async () => {
      starter.next = "budget";
      const r = await fresh({ points: eight });
      expect(await ready(r.repo, r.row)).toBe("held");
      // Only time passes: the run's creation is moved back a day, with its triggers off.
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("UPDATE agent_runs SET created_at = now() - interval '25 hours' WHERE id IN (SELECT run_id FROM agent_run_idempotency_keys WHERE idempotency_key = $1)", [`verify-stage:${r.row.id}`]);
      await admin.query("COMMIT");
      expect(await ready(r.repo, r.row)).toBe("ended");
      expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "budget_wait_expired" });
      expect(starter.calls).toHaveLength(1);
    });

    /** Ends the part in flight, settles it, and asks the next one on the app's version at `commit`: no deploy order of ours in between. */
    async function thenOn(r: { repo: string; row: VerifyRow }, commit: string, results: (row: VerifyRow) => Record<string, unknown> = () => ({})) {
      const row = (await reread(r.row.id))!;
      await end(row, "succeeded", answer(part(row), results(row)));
      await settle(r.repo, row);
      const later = await between(r.row.id);
      return run().ready({ accountId: a.accountId, repoId: r.repo, row: later, deployedCommit: commit });
    }

    it("asks the earlier points again, once, when the version changed between two parts, and then can verify", async () => {
      const r = await running({ points: eight });
      expect(await thenOn(r, sha("e"))).toBe("started");
      expect((await reread(r.row.id))!.part_points).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
      expect((await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))!.progress).toMatchObject({ asked_again: true });
      expect(await thenOn(r, sha("e"))).toBe("started");
      const last = (await reread(r.row.id))!;
      expect(last.part_points).toEqual(["c7", "c8"]);
      await end(last, "succeeded", answer(part(last)));
      await settle(r.repo, last);
      expect((await reread(r.row.id))!).toMatchObject({ status: "verified" });
      expect((await reread(r.row.id))!.parts).toHaveLength(2);
    });

    it("gives the check to a person, and pays for nothing more, when the version changes a second time", async () => {
      const r = await running({ points: eight });
      expect(await thenOn(r, sha("e"))).toBe("started");
      expect(await thenOn(r, r.row.merge_sha)).toBe("ended");
      expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "versions_differ" });
      expect(starter.calls).toHaveLength(2);
    });

    it("asks nothing again when all that is left no longer fits the day's amount", async () => {
      const r = await running({ points: eight });
      await end(r.row, "succeeded", answer(part(r.row)));
      await settle(r.repo, r.row);
      await spent(r.row.run_id!, deployVerifyCapUsd(RUN_USD, 6));
      const later = await between(r.row.id);
      // Room for the two points that were left, not for all eight again.
      expect(await daily(planned()).ready({ accountId: a.accountId, repoId: r.repo, row: later, deployedCommit: sha("e") })).toBe("ended");
      expect((await reread(r.row.id))!).toMatchObject({ status: "unverified", reason_code: "versions_differ" });
      expect(starter.calls).toHaveLength(1);
    });

    it("goes on to the points not yet asked after a failure, repeats none for a new version, and fails", async () => {
      const r = await running({ points: eight });
      expect(await thenOn(r, sha("e"), (row) => ({ journeys: part(row).journeys.map((j, i) => journey(j.id, i === 0 ? "fail" : "pass")) }))).toBe("started");
      const second = (await reread(r.row.id))!;
      expect(second.part_points).toEqual(["c7", "c8"]);
      await end(second, "succeeded", answer(part(second)));
      await settle(r.repo, second);
      expect((await reread(r.row.id))!).toMatchObject({ status: "failed" });
    });

    it("never asks again a point the tester saw fail: it goes to a person, with the version it was seen on, whatever the new version does", async () => {
      const r = await running({ points: eight });
      // The first part's first point is reported failed while something was refused, so it is held for a person.
      expect(await thenOn(r, sha("e"), (row) => ({ journeys: part(row).journeys.map((j, i) => journey(j.id, i === 0 ? "fail" : "pass")), refusals: refused(part(row), [{ method: "POST", path: "/api/v1/work-items/{id}/approve" }]) }))).toBe("started");
      expect((await reread(r.row.id))!.parts[0]!.result[0]).toMatchObject({ id: "c1", result: "blocked", reported_fail: true });
      // The other points of that part are asked again on the new version; this one is not.
      expect((await reread(r.row.id))!.part_points).not.toContain("c1");
      for (;;) {
        const row = (await reread(r.row.id))!;
        await end(row, "succeeded", answer(part(row)));
        await settle(r.repo, row);
        if ((await reread(r.row.id))!.status !== "pending") break;
        expect(await run().ready({ accountId: a.accountId, repoId: r.repo, row: await between(r.row.id), deployedCommit: sha("e") })).toBe("started");
      }
      expect((await reread(r.row.id))!.status).toBe("unverified");
      const shown = (await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))!.journeys[0]!;
      expect(shown).toMatchObject({ reported_fail: true, seen_on: r.row.merge_sha.slice(0, 7) });
    });

    it("says which daily limit would keep a row's check from starting today", async () => {
      const r = await fresh({ points: eight });
      expect(await daily(planned()).dailyHold({ accountId: a.accountId, repoId: r.repo, row: r.row })).toBeNull();
      expect(await daily(deployVerifyCapUsd(RUN_USD, 6) / 2).dailyHold({ accountId: a.accountId, repoId: r.repo, row: r.row })).toBe("daily_cap");
    });

    it("still holds a failure that may follow from a change a superseded part made and put back", async () => {
      savesOn = true;
      const r = await running({ points: eight.replace("Page number 1 opens", "The person saves a new name") });
      expect(await thenOn(r, sha("e"))).toBe("started");
      const second = (await reread(r.row.id))!;
      await end(second, "succeeded", answer(part(second), { journeys: part(second).journeys.map((j) => journey(j.id, j.id === "c2" ? "fail" : "pass")) }));
      await settle(r.repo, second);
      const stored = (await reread(r.row.id))!;
      expect(stored.parts[1]!.result.find((x) => x.id === "c2")).toMatchObject({ result: "blocked", reported_fail: true });
      expect(stored.status).not.toBe("failed");
    });

    it("cannot be written as verified while a stored part holds a failure", async () => {
      const r = await running({ points: eight });
      await end(r.row, "succeeded", answer(part(r.row), { journeys: part(r.row).journeys.map((j) => journey(j.id, "fail")) }));
      await settle(r.repo, r.row);
      // As an older deployment would: all points again in one run, and a pass.
      const again = await next(r.repo, r.row.id);
      await expect(admin.query("UPDATE verify_rows SET status = 'verified', finished_at = now(), result = '[]'::jsonb WHERE id = $1", [again.id])).rejects.toThrow("a part holds a failure");
    });

    it("waits when the next part finds no room left, and does not end the row", async () => {
      const r = await running({ points: eight });
      // The day's count is of runs that started, which the fake starter does not stamp.
      await admin.query("UPDATE agent_runs SET started_at = now() WHERE id = $1", [r.row.run_id]);
      await end(r.row, "succeeded", answer(part(r.row)));
      await settle(r.repo, r.row);
      const narrow = createVerifyRun({ ...deps(), limits: () => ({ runUsd: RUN_USD, perRepoDailyUsd: RUN_USD * 40, perRepoDailyRuns: 1 }) });
      const waiting = await between(r.row.id);
      expect(await narrow.ready({ accountId: a.accountId, repoId: r.repo, row: waiting, deployedCommit: waiting.merge_sha })).toBe("held");
      expect((await reread(r.row.id))!).toMatchObject({ status: "deploying", hold_reason: "daily_count", finished_at: null });
      expect(starter.calls).toHaveLength(1);
    });
  });

  it("another account is wrong_account", async () => {
    const r = await running();
    await end(r.row, "succeeded", answer(r.row, { signed_in_as: "someone-else" }));
    await settle(r.repo, r.row);
    expect(await reread(r.row.id)).toMatchObject({ status: "unverified", reason_code: "wrong_account" });
  });

  it("an app that does not know the session gets a new run at most three times, then sign_in_refused", async () => {
    let r = await running();
    const runs = new Set<string>();
    for (let i = 0; i <= 3; i++) {
      runs.add(r.row.run_id!);
      await end(r.row, "succeeded", answer(r.row, { signed_in_as: undefined, signed_in_as_unavailable: "sign_in_expired" }));
      await settle(r.repo, r.row);
      const after = (await reread(r.row.id))!;
      if (i === 3) {
        expect(after).toMatchObject({ status: "unverified", reason_code: "sign_in_refused" });
        break;
      }
      expect(after).toMatchObject({ status: "pending", hold_reason: "needs_sign_in" });
      // Nothing is asked of a person: a parked sandbox row is no sign-in wait.
      expect((await tenant(a, (c) => readSignInNeeds(c, a.accountId))).filter((need) => need.repoId === r.repo && need.kind === "waiting")).toEqual([]);
      await tenant(a, async (c) => {
        await startDeploying(c, a.accountId, after.id, true);
        await placeDeployOrder(c, a.accountId, { rowId: after.id, repoId: r.repo, mergeSha: after.merge_sha });
      });
      expect(await ready(r.repo, (await reread(after.id))!)).toBe("started");
      r = { ...r, row: (await reread(after.id))! };
    }
    expect(runs.size).toBe(4);
  });

  it.each([
    ["failed", "sandbox_stopped", { problem: "sandbox_stopped" }, "run_failed", "sandbox_stopped"],
    ["failed", "empty_agent_output", { problem: "sandbox_stopped" }, "run_failed", "sandbox_stopped"],
    ["failed", "empty_agent_output", { problem: "missing" }, "run_failed", "verify_answer_missing"],
    ["failed", "empty_agent_output", { problem: "too_large" }, "envelope_rejected", "too_large"],
    ["failed", "sandbox_error", null, "run_failed", "sandbox_stopped"],
    ["failed", "agent_start_timeout", null, "run_failed", "sandbox_not_started"],
    ["timed_out", null, null, "run_failed", "run_timed_out"],
    ["cancelled", null, null, "run_failed", "run_cancelled"],
  ] as const)("a run stored %s (%s, %j) ends %s / %s", async (status, failureReason, record, reason, detail) => {
    const r = await running();
    await end(r.row, status, record === null ? null : { fx_sandbox_answer: { v: 1, run_id: r.row.run_id, ...record } }, failureReason);
    await settle(r.repo, r.row);
    expect(await view(r.itemId)).toMatchObject({ status: "unverified", reason, detail });
    expect(revoked).toEqual([r.row.run_id]);
  });
  /** How a run at each limit is stored: its checkpoint, or what the CLI said it stopped on. */
  /** A saved answer holding the first point only, its counts naming that point only, as the server writes it. */
  const firstOnly = (row: VerifyRow, result = "pass") => {
    const id = row.journeys[0]!.id;
    return answer(row, { partial: true, journeys: [journey(id, result)], reloads_seen: { [id]: 1 } });
  };
  const LIMIT_ENDS = [
    ["timed_out", "run_time", null, "time", "run_timed_out"],
    ["timed_out", "turns", null, "steps", "run_step_limit"],
    ["timed_out", "model_calls", null, "calls", "run_call_limit"],
    ["killed_spend", "per_run_usd", null, "money", "run_money_limit"],
    ["killed_spend", null, null, "money", "run_money_limit"],
    ["failed", null, "error_max_turns", "steps", "run_step_limit"],
    ["failed", null, "error_max_budget_usd", "money", "run_money_limit"],
  ] as const;
  async function endAtLimit(row: VerifyRow, status: string, checkpoint: string | null, subtype: string | null, envelope: unknown) {
    await admin.query("UPDATE agent_runs SET status = $2, envelope = $3::jsonb, ended_at = now() WHERE id = $1", [row.run_id, status, envelope === null ? null : JSON.stringify(envelope)]);
    if (checkpoint !== null) await event(admin, a.accountId, row.run_id!, "checkpoint", { kind: checkpoint });
    await event(admin, a.accountId, row.run_id!, "run.status_changed", { from: "running", to: status, ...(subtype === null ? {} : { endDetail: { result_subtype: subtype } }) });
  }

  it.each(LIMIT_ENDS)("a run stored %s (%s, %s) keeps the saved point, names the other as not checked for %s, and is not verified", async (status, checkpoint, subtype, why, detail) => {
    const r = await running();
    const [first, second] = r.row.journeys;
    await endAtLimit(r.row, status, checkpoint, subtype, firstOnly(r.row));
    await settle(r.repo, r.row);
    const stored = (await reread(r.row.id))!;
    expect(stored).toMatchObject({ status: "unverified", reason_code: "run_failed" });
    expect(stored.result).toMatchObject([{ id: first!.id, result: "pass" }, { id: second!.id, result: "unverified", not_checked: why }]);
    expect(await view(r.itemId)).toMatchObject({ detail });
    expect((await tenant(a, (c) => readVerifyAttempt(c, r.itemId)))!.journeys[1]).toMatchObject({ status: "skipped", not_checked: why });
  });

  it.each(LIMIT_ENDS)("a run stored %s (%s, %s) with every point saved but no final answer is not verified either", async (status, checkpoint, subtype) => {
    const r = await running();
    await endAtLimit(r.row, status, checkpoint, subtype, answer(r.row, { partial: true }));
    await settle(r.repo, r.row);
    expect(await reread(r.row.id)).toMatchObject({ status: "unverified", reason_code: "run_failed" });
  });

  it("a limit with nothing saved names every point as not checked", async () => {
    const r = await running();
    await endAtLimit(r.row, "timed_out", "turns", null, null);
    await settle(r.repo, r.row);
    const stored = (await reread(r.row.id))!;
    expect(stored.result!.map((j) => j.not_checked)).toEqual(r.row.journeys.map(() => "steps"));
    expect(await view(r.itemId)).toMatchObject({ status: "unverified", detail: "run_step_limit" });
  });

  it("a run cut at a limit keeps, on a failure held by a refusal, that the tester saw it fail", async () => {
    const r = await running();
    await refuse(r.row);
    await endAtLimit(r.row, "timed_out", "run_time", null, firstOnly(r.row, "fail"));
    await settle(r.repo, r.row);
    const stored = (await reread(r.row.id))!;
    expect(stored.status).toBe("unverified");
    expect(stored.result![0]).toMatchObject({ result: "blocked", reported_fail: true });
  });

  it("a saved fail fails the row though the run was stopped at a limit", async () => {
    const r = await running();
    await endAtLimit(r.row, "timed_out", "run_time", null, firstOnly(r.row, "fail"));
    await settle(r.repo, r.row);
    const stored = (await reread(r.row.id))!;
    expect(stored.status).toBe("failed");
    expect(stored.bug_item_id).not.toBeNull();
  });

  it("a sandbox answer with an emoji across the limit and a lone half in a refused path ends the row", async () => {
    const r = await running();
    const journeys = r.row.journeys.map((j) => ({ ...journey(j.id), steps: [{ did: "opened", dom_fact: `${"f".repeat(299)}\u{1F600}`, number: 1 }] }));
    const path = `/api/${"p".repeat(213)}\u{1F600}`;
    await end(r.row, "succeeded", answer(r.row, { journeys, refusals: refused(r.row, [{ method: "POST", path }]) }));
    await settle(r.repo, r.row);
    const stored = (await reread(r.row.id))!;
    expect(stored).toMatchObject({ status: "unverified", reason_code: "journey_blocked" });
    expect(stored.result![0]!.steps[0]!.dom_fact).toBe("f".repeat(299));
  });

  it("a verdict that cannot be worked out from the stored answer ends the row and its sign-in", async () => {
    const r = await running();
    await end(r.row, "succeeded", answer(r.row));
    await createVerifyRun({ ...deps(), sandboxOutcome: () => { throw new TypeError("x is not a function"); } }).settle({ accountId: a.accountId, repoId: r.repo, row: r.row, requalify: async () => "qualified" });
    expect(await reread(r.row.id)).toMatchObject({ status: "unverified", reason_code: "run_failed" });
    expect(revoked).toEqual([r.row.run_id]);
  });

});

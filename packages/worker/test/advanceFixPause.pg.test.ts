import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { insertAgentRun, writeRunStatus, type CancelResult, type ExecutionRun, type ExecutionTargetRegistry, type StartAgentRunInput } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { RESERVATION_DENIAL_PAUSES } from "@fx/pipeline";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceReviewDeps } from "../src/advance.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatResult } from "../src/seat.js";

/**
 * D#483 S5-k1d [pg]: the worker side of a fix round and of the reviewer runs under a spending limit. A fix round a limit denied answers the limit's own denial (so the
 * driver can wait), writes no refusal fact for it, and each later ask is a new attempt with its own key; a replay of a denied key is the denial again, never a start.
 * The reviewer lookup returns the runs that really started for one head and round, and never a refused one. Real rows and real keys throughout; the only fake is the
 * pipeline's resume, which behaves as the real one does at admit (a keyed run row, then `refused_spend` with the admit's reason).
 */
describe("advance: fix rounds and reviewer runs under a spending limit [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });

  const SEAT: SeatResult = {
    ok: true,
    seat: {
      repoId: "unused",
      product: "team",
      roleCard: "card",
      model: "haiku-4.5",
      capUsd: 5,
      spend: { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 5, estimateComputeUsd: 0.5, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 },
      limits: { maxRunMs: 30 * 60_000, maxTurns: 100, maxModelCalls: 300, meteringSilenceMs: 15 * 60_000 },
      timeoutMs: 40 * 60_000,
      maxExtensions: 3,
    } as never,
  };
  const HEAD = "a".repeat(40);
  const OTHER = "b".repeat(40);
  let nextNumber = 9100;
  let nextDiscussion = 900;
  const registry = { sandbox: { cancel: async (_run: ExecutionRun): Promise<CancelResult> => ({ settled_usd: 0, released_usd: 0 }) } } as unknown as ExecutionTargetRegistry;

  /** A resume that behaves like the pipeline's at admit: a keyed run row, then (when told to) `refused_spend` with the admit's reason recorded on the move. */
  function resumeWith(over: { deny?: string | null } = {}) {
    const inputs: StartAgentRunInput[] = [];
    const fn = vi.fn(async (_pool: Pool, _registry: ExecutionTargetRegistry, input: StartAgentRunInput) => {
      inputs.push(input);
      const { id } = await insertAgentRun(writerPool, {
        id: randomUUID(),
        accountId: input.accountId,
        workItemId: input.workItemId,
        parentRunId: input.parentRunId,
        role: "executor",
        runtime: "production",
        executionMode: "sandbox",
        dispatchRepoId: input.repoId,
        dispatchPrNumber: input.pr ?? null,
        idempotency: input.idempotency,
      });
      if (over.deny !== undefined) {
        await writeRunStatus(writerPool, { accountId: input.accountId, runId: id, from: "pending", to: "refused_spend", ...(over.deny !== null ? { failureReason: over.deny } : {}) });
        return over.deny === null ? { id, status: "refused_spend" } : { id, status: "refused_spend", reason: over.deny };
      }
      await writeRunStatus(writerPool, { accountId: input.accountId, runId: id, from: "pending", to: "running" });
      return { id, status: "running" };
    });
    return { fn, inputs };
  }
  function module(resume: ReturnType<typeof resumeWith>["fn"], seat: SeatResult = SEAT) {
    const review: AdvanceReviewDeps = {
      load: vi.fn(async () => ({ ok: true as const, ctx: { workItemId: "x", stage: "pr_opened", repoId: "r", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", tier: "feature", specVersion: 1, acceptanceFiles: null, debaterEnabled: false } })),
      recordRound: vi.fn(async (_p, _r, input) => ({ decision: "all_passed", round: 0, recorded: input.verdicts.map((v: { role: string; runId: string; verdict: string }) => ({ ...v, outcome: "passed" })) })),
      resume: async () => { throw new Error("a fix round never resumes a session"); },
      mergeGate: vi.fn(async () => ({ outcome: "merged", headSha: HEAD, reasons: [], status: "posted", landed: undefined })),
    };
    // D#600 CX-7: a fix round is a fresh session, started through the starter; the stand-in above (named `resume` for the assertions) writes the keyed run row. `review.resume` must stay unused.
    const starter: RunStarter = {
      async start(input) {
        const r = (await resume(writerPool, registry, input)) as { id: string; status: string; reason?: string };
        return r.status === "refused_spend" ? { runId: r.id, refused: r.reason ?? "refused_spend" } : { runId: r.id };
      },
    };
    const deps: AdvanceModuleDeps = { starter, resolveRunSeat: vi.fn(async () => seat), startAdvance: async () => undefined, triage: null, registry, review, fixHeads: { privateHead: async () => HEAD, syncBase: async () => ({ kind: "up_to_date", baseSha: "f".repeat(40), baseRef: "main", stacked: false }) } };
    return createAdvanceModule(writerPool, deps);
  }

  async function item(a: SeedRefs, stage = "changes_requested") {
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    const id = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'issue', 'internal', $4, $5)", [id, a.accountId, a.repoId, stage, nextNumber++]);
    const discussion = randomUUID();
    await admin.query("INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, 'feature', 't', $4, 'internal', 'user')", [discussion, a.accountId, nextDiscussion++, id]);
    await admin.query("UPDATE work_items SET discussion_id = $1 WHERE id = $2", [discussion, id]);
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [a.accountId, id]);
    const spec = (await admin.query<{ id: string }>("SELECT id FROM spec_versions WHERE work_item_id = $1", [id])).rows[0]!.id;
    const { id: buildId } = await insertAgentRun(writerPool, { id: randomUUID(), accountId: a.accountId, workItemId: id, specVersionId: spec, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, dispatchPrNumber: nextNumber - 1 });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: buildId, from: "pending", to: "running" });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: buildId, from: "running", to: "succeeded", result: { sessionId: "cc-session-1", envelope: { verdict: "done" } } });
    return id;
  }
  const who = (a: SeedRefs, workItemId: string) => ({ accountId: a.accountId, userId: a.userId, workItemId, haltEpoch: 0 });
  const numberOf = async (id: string) => Number((await admin.query<{ gh_number: string }>("SELECT gh_number FROM work_items WHERE id = $1", [id])).rows[0]!.gh_number);
  const events = async (id: string) => (await admin.query<{ kind: string; code: string | null }>("SELECT kind, code FROM work_item_driver_events WHERE work_item_id = $1 ORDER BY seq", [id])).rows;
  const fixRequest = async (w: string, over: Record<string, unknown> = {}) => { const issue = await numberOf(w); return { issue, headSha: HEAD, prompt: "fix it", round: 1, actionId: randomUUID(), reviewer: "code" as const, failingRunId: randomUUID(), pr: { number: 41, branch: `fx/issue-${issue}` }, ...over }; };

  /** The item's spending question, answered "stop" (the rows the question and its answer leave). */
  async function stopPressed(a: { accountId: string; userId: string }, w: string): Promise<void> {
    const ask = (await admin.query<{ id: string }>(
      `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`, [a.accountId, w])).rows[0]!.id;
    await admin.query("UPDATE decision_asks SET state = 'answered', answered_option = 'stop_item', answered_by = $2, answered_at = now() WHERE id = $1", [ask, a.userId]);
  }

  it("after \"stop\" on the item's spending question a fix round makes no run and says why", async () => {
    const a = await seedAccount(admin, randomUUID());
    const w = await item(a);
    await stopPressed(a, w);
    const runs = async () => (await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE work_item_id = $1", [w])).rows[0].n;
    const before = await runs();
    expect(await module(resumeWith().fn).advanceStartFix(who(a, w), await fixRequest(w))).toEqual({ ok: false, reason: "stopped_by_person" });
    expect(await runs()).toBe(before);
    expect(await events(w)).toContainEqual({ kind: "fix_round_refused", code: "stopped_by_person" });
  });

  describe("the fix round start", () => {
    it.each(Object.keys(RESERVATION_DENIAL_PAUSES))("S5k1d-1: a %s denial answers that denial (the web step names the pause), moves nothing and writes no refusal fact", async (denial) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      const out = await module(resumeWith({ deny: denial }).fn).advanceStartFix(who(a, w), await fixRequest(w));
      expect(out).toEqual({ ok: false, reason: denial });
      expect((await events(w)).map((e) => e.kind)).not.toContain("fix_round_refused");
      expect((await events(w)).map((e) => e.kind)).not.toContain("fix_round_started");
      const run = await admin.query("SELECT status FROM agent_runs WHERE work_item_id = $1 AND role = 'executor' ORDER BY created_at DESC LIMIT 1", [w]);
      expect(run.rows[0].status).toBe("refused_spend");
    });

    it("C23-3 (worker): a wait for capacity is answered as the wait, with no refusal fact; any other refusal still writes one", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const resume = resumeWith();
      const waiting = await module(resume.fn, { ok: false, reason: "waiting_for_capacity" } as never).advanceStartFix(who(a, w), await fixRequest(w));
      expect(waiting).toEqual({ ok: false, reason: "waiting_for_capacity" });
      expect((await events(w)).map((e) => e.kind)).toEqual([]);
      const other = await module(resume.fn, { ok: false, reason: "no_model" } as never).advanceStartFix(who(a, w), await fixRequest(w));
      expect(other).toEqual({ ok: false, reason: "no_model" });
      expect((await events(w)).filter((e) => e.kind === "fix_round_refused").map((e) => e.code)).toEqual(["no_model"]);
      expect(resume.inputs).toEqual([]);
    });

    it("S5k1d-6: a denial that is not a spending limit keeps its own code (`refused_spend` when the admit gave none) and writes one refusal fact", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      for (const deny of ["account_not_active", null]) {
        const out = await module(resumeWith({ deny }).fn).advanceStartFix(who(a, w), await fixRequest(w));
        expect(out).toEqual({ ok: false, reason: deny ?? "refused_spend" });
      }
      expect((await events(w)).filter((e) => e.kind === "fix_round_refused").map((e) => e.code)).toEqual(["account_not_active", "refused_spend"]);
    });

    it("S5k1d-2: each ask after a denial is a new attempt with its own key (`:s<n>` after the retry `:r<n>`), and the denied key is never replayed as a start", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const denied = resumeWith({ deny: "model_budget_exceeded" });
      const req = await fixRequest(w);
      const m = module(denied.fn);
      expect(await m.advanceStartFix(who(a, w), req)).toEqual({ ok: false, reason: "model_budget_exceeded" });
      // The same ask again (a crashed step replayed): the denial again, not a started run on the refused one.
      expect(await m.advanceStartFix(who(a, w), req)).toEqual({ ok: false, reason: "model_budget_exceeded" });
      expect(denied.fn).toHaveBeenCalledTimes(1);
      // The next ask is attempt 1: another key, a real start now that the limit is raised.
      const ok = resumeWith();
      const started = await module(ok.fn).advanceStartFix(who(a, w), { ...req, spendAttempt: 1 });
      expect(started.ok).toBe(true);
      expect(ok.inputs[0]!.idempotency!.key).toBe(`advance:${w}:fix:${HEAD}:${req.actionId}:s1`);
    });

    it("S5k1d-2: a re-review retry and an attempt are different suffixes and never collide: `:r1`, `:s1` and `:r1:s1` are three keys", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const req = await fixRequest(w, { round: 2 });
      const keys: string[] = [];
      for (const extra of [{ retry: 1 }, { spendAttempt: 1 }, { retry: 1, spendAttempt: 1 }]) {
        const r = resumeWith();
        const out = await module(r.fn).advanceStartFix(who(a, w), { ...req, ...extra });
        expect(out.ok, JSON.stringify(extra)).toBe(true);
        keys.push(r.inputs[0]!.idempotency!.key);
        // The run ends so the next start is not "already running".
        await writeRunStatus(writerPool, { accountId: a.accountId, runId: (out as { runId: string }).runId, from: "running", to: "succeeded", result: { sessionId: "cc-session-2", envelope: { summary: "x" } } });
      }
      expect(keys).toEqual([`advance:${w}:fix:${HEAD}:${req.actionId}:r1`, `advance:${w}:fix:${HEAD}:${req.actionId}:s1`, `advance:${w}:fix:${HEAD}:${req.actionId}:r1:s1`]);
      expect(new Set(keys).size).toBe(3);
    });

    it("an attempt number that is not a whole number in range is refused before anything is written", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const r = resumeWith();
      for (const bad of [-1, 1.5, 100_001, Number.NaN]) expect(await module(r.fn).advanceStartFix(who(a, w), { ...(await fixRequest(w)), spendAttempt: bad })).toEqual({ ok: false, reason: "invalid_input" });
      expect(r.fn).not.toHaveBeenCalled();
    });

    it("the web-side denial list is the pipeline's: every denial the pipeline names as a pause is one the worker passes through", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      for (const denial of Object.keys(RESERVATION_DENIAL_PAUSES)) {
        const out = await module(resumeWith({ deny: denial }).fn).advanceStartFix(who(a, w), await fixRequest(w));
        expect(out).toEqual({ ok: false, reason: denial });
      }
    });
  });

  describe("advanceReviewRuns", () => {
    async function runWithKey(a: SeedRefs, w: string, key: string, status: string, role = "code-reviewer", at?: string): Promise<string> {
      const run = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, $4, 'production', $5)", [run, a.accountId, w, role, status]);
      await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash, created_at) VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()))", [a.accountId, key, run, "0".repeat(64), at ?? null]);
      return run;
    }
    const lookup = (a: SeedRefs, w: string, headSha: string, rereview: number) => module(resumeWith().fn).advanceReviewRuns(who(a, w), { headSha, rereview });

    it("S5k1d-2: returns the runs that really started for the head and round, one per role, and never a refused one", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      const code = await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer`, "succeeded");
      await runWithKey(a, w, `advance:${w}:review:${HEAD}:acceptance-tester`, "refused_spend", "acceptance-tester");
      await runWithKey(a, w, `advance:${w}:review:${HEAD}:acceptance-tester:s1`, "refused_spend", "acceptance-tester");
      const sec = await runWithKey(a, w, `advance:${w}:review:${HEAD}:security-reviewer:s2`, "running", "security-reviewer");
      const out = await lookup(a, w, HEAD, 0);
      expect(out.sort((x, y) => x.role.localeCompare(y.role))).toMatchObject([
        { role: "code-reviewer", runId: code, attempt: 0 },
        { role: "security-reviewer", runId: sec, attempt: 2 },
      ]);
    });

    it("the head and the re-review round are exact: another head's runs and another round's runs are not returned", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      await runWithKey(a, w, `advance:${w}:review:${OTHER}:code-reviewer`, "succeeded");
      const rr1 = await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:rr1`, "succeeded");
      expect(await lookup(a, w, HEAD, 0)).toEqual([]);
      expect(await lookup(a, w, HEAD, 1)).toMatchObject([{ role: "code-reviewer", runId: rr1, attempt: 0 }]);
      expect(await lookup(a, w, HEAD, 2)).toEqual([]);
    });

    it("a re-review round's attempt and a placement generation read through: `:rr1:s3:p1` is the round-1 reviewer", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      const run = await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:rr1:s3:p1`, "succeeded");
      expect(await lookup(a, w, HEAD, 1)).toMatchObject([{ role: "code-reviewer", runId: run, attempt: 3 }]);
      expect(await lookup(a, w, HEAD, 0)).toEqual([]);
    });

    it("a placement generation past 99 reads through: `:rr1:s3:p100` is still the round-1 reviewer at attempt 3", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      const run = await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:rr1:s3:p100`, "succeeded");
      expect(await lookup(a, w, HEAD, 1)).toMatchObject([{ role: "code-reviewer", runId: run, attempt: 3 }]);
    });

    it("the newest run of a role wins", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer`, "succeeded", "code-reviewer", "2026-01-01T00:00:00Z");
      const later = await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s1`, "succeeded", "code-reviewer", "2026-01-02T00:00:00Z");
      expect(await lookup(a, w, HEAD, 0)).toMatchObject([{ role: "code-reviewer", runId: later, attempt: 1 }]);
    });

    it("the attempt is the highest of ALL the role's keys, refused ones included, so a re-run after a run with no verdict never reuses a key", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      const failed = await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer`, "failed", "code-reviewer", "2026-01-01T00:00:00Z");
      await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s2`, "refused_spend", "code-reviewer", "2026-01-02T00:00:00Z");
      expect(await lookup(a, w, HEAD, 0)).toMatchObject([{ role: "code-reviewer", runId: failed, attempt: 2 }]);
    });

    it("another item's runs and another account's runs are never returned, and malformed input answers nothing", async () => {
      const a = await seedAccount(admin, randomUUID());
      const b = await seedAccount(admin, randomUUID());
      const w = await item(a, "pr_opened");
      const w2 = await item(a, "pr_opened");
      const wb = await item(b, "pr_opened");
      await runWithKey(a, w2, `advance:${w2}:review:${HEAD}:code-reviewer`, "succeeded");
      await runWithKey(b, wb, `advance:${wb}:review:${HEAD}:code-reviewer`, "succeeded");
      expect(await lookup(a, w, HEAD, 0)).toEqual([]);
      // Account A asking about B's item: the tenant context hides B's rows.
      expect(await lookup(a, wb, HEAD, 0)).toEqual([]);
      for (const bad of ["", "zz", "A".repeat(40), `${HEAD}%`]) expect(await lookup(a, w, bad, 0)).toEqual([]);
      for (const bad of [-1, 1.5, 101]) expect(await lookup(a, w, HEAD, bad)).toEqual([]);
    });

    describe("advanceEarlierReviews", () => {
      const THIRD = "c".repeat(40);
      const earlier = (a: SeedRefs, w: string, headSha: string) => module(resumeWith().fn).advanceEarlierReviews(who(a, w), { headSha, prNumber: 41, specVersion: 3 });
      const started = (a: SeedRefs, w: string, runId: string, head: string, pr = 41, spec = 3) =>
        module(resumeWith().fn).advanceRecordEvent(who(a, w), { kind: "review_started", dedupeKey: `review:${runId}`, reasons: ["code_reviewer", `spec_v${spec}`], headSha: head, prNumber: pr, runId });
      async function review(a: SeedRefs, w: string, head: string, at: string, envelope: Record<string, unknown> | null, over: { role?: string; status?: string; key?: string; parent?: string; runtime?: "runner" } = {}): Promise<string> {
        const role = over.role ?? "code-reviewer";
        // The head and the time of a run cannot be changed after it is made, so it is made here rather than by `runWithKey`.
        const run = randomUUID();
        // A run on a person's own machine names the runner that did it: one an admin of the account registered.
        const runner = over.runtime === "runner" ? randomUUID() : null;
        if (runner) await admin.query(`INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, '{"kty":"OKP","crv":"Ed25519","x":"AAAA"}', $4, 'subscription')`, [runner, a.accountId, a.userId, randomBytes(32).toString("base64url")]);
        await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha, envelope, created_at, parent_run_id, execution_mode, runner_id) VALUES ($1, $2, $3, $4, $9, $5, $6, $7::jsonb, $8, $10, $11, $12)", [
          run, a.accountId, w, role, over.status ?? "succeeded", head, envelope === null ? null : JSON.stringify(envelope), at, runner ? "runner" : "production", over.parent ?? null, runner ? "runner_local" : null, runner,
        ]);
        await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash, created_at) VALUES ($1, $2, $3, $4, $5)", [a.accountId, over.key ?? `advance:${w}:review:${head}:${role}:${at}`, run, "0".repeat(64), at]);
        return run;
      }

      it("answers each reviewer's newest review that said something on another commit; a run that failed, said nothing or reviewed a merge commit is passed over", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        await review(a, w, OTHER, "2026-01-01T00:00:00Z", { verdict: "needs-fix", findings: ["a"] });
        const newest = await review(a, w, THIRD, "2026-01-02T00:00:00Z", { verdict: "pass" });
        // Newer than the one wanted and holding a verdict, but its run did not succeed.
        await review(a, w, THIRD, "2026-01-03T00:00:00Z", { verdict: "pass" }, { status: "failed" });
        await review(a, w, THIRD, "2026-01-04T00:00:00Z", { summary: "nothing said" });
        await review(a, w, THIRD, "2026-01-05T00:00:00Z", { verdict: "pass" }, { key: `advance:${w}:delta:${THIRD}:code-reviewer` });
        await review(a, w, HEAD, "2026-01-06T00:00:00Z", { verdict: "pass" });
        await review(a, w, OTHER, "2026-01-07T00:00:00Z", { verdict: "pass" }, { role: "security-reviewer" });
        const tester = await review(a, w, OTHER, "2026-01-01T00:00:00Z", { verdict: "unverifiable" }, { role: "acceptance-tester" });
        const out = (await earlier(a, w, HEAD)).sort((x, y) => x.role.localeCompare(y.role));
        expect(out.map((r) => [r.role, r.runId, r.headSha])).toEqual([["acceptance-tester", tester, OTHER], ["code-reviewer", newest, THIRD]]);
      });

      it("after Continue the review, the run that continued answers in place of the one cut off", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        const cut = await review(a, w, OTHER, "2026-01-01T00:00:00Z", { verdict: "review_incomplete", findings: ["half"] });
        const done = await review(a, w, OTHER, "2026-01-02T00:00:00Z", { verdict: "needs-fix", findings: ["whole"] }, { key: `${cut}:continue` });
        expect((await earlier(a, w, HEAD)).map((r) => r.runId)).toEqual([done]);
      });

      it("may narrow only when its start was recorded for this pull request and this Spec version; a continued run counts by the run it continues", async () => {
        const cases: Array<[string, (a: SeedRefs, w: string, run: string) => Promise<unknown>, boolean]> = [
          ["started for this one", (a, w, run) => started(a, w, run, OTHER), true],
          ["no start recorded", async () => undefined, false],
          ["another pull request", (a, w, run) => started(a, w, run, OTHER, 40), false],
          ["another Spec version", (a, w, run) => started(a, w, run, OTHER, 41, 2), false],
        ];
        for (const [name, start, comparable] of cases) {
          const a = await seedAccount(admin, randomUUID());
          const w = await item(a, "pr_opened");
          const run = await review(a, w, OTHER, "2026-01-01T00:00:00Z", { verdict: "pass" });
          await start(a, w, run);
          expect([name, (await earlier(a, w, HEAD)).map((r) => r.comparable)]).toEqual([name, [comparable]]);
        }
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        const cut = await review(a, w, OTHER, "2026-01-01T00:00:00Z", { verdict: "review_incomplete" });
        await started(a, w, cut, OTHER);
        const done = await review(a, w, OTHER, "2026-01-02T00:00:00Z", { verdict: "needs-fix" }, { key: `${cut}:continue`, parent: cut });
        expect((await earlier(a, w, HEAD)).map((r) => [r.runId, r.comparable])).toEqual([[done, true]]);
      });

      it("a pass that was not counted never narrows the next review", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        const run = await review(a, w, OTHER, "2026-01-01T00:00:00Z", { verdict: "pass" });
        await started(a, w, run, OTHER);
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.stage', '{\"stage\": \"pass_not_counted\"}'::jsonb)", [a.accountId, run]);
        expect((await earlier(a, w, HEAD)).map((r) => [r.runId, r.comparable])).toEqual([[run, false]]);
      });

      it("a run from a person's own machine may narrow only where the merge check counts it: the opt-in on and the runner an admin's", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        const run = await review(a, w, OTHER, "2026-01-01T00:00:00Z", { verdict: "pass" }, { runtime: "runner" });
        await started(a, w, run, OTHER);
        const narrow = async () => (await earlier(a, w, HEAD)).map((r) => r.comparable);
        expect(await narrow()).toEqual([false]);
        await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [a.repoId]);
        await admin.query("INSERT INTO repo_local_review_optins (account_id, repo_id, enabled_by) VALUES ($1, $2, $3)", [a.accountId, a.repoId, a.userId]);
        expect(await narrow()).toEqual([true]);
        await admin.query("UPDATE runners SET revoked_at = now() WHERE account_id = $1", [a.accountId]);
        expect(await narrow()).toEqual([false]);
      });

      it("another item's and another account's reviews are never returned, and malformed input answers nothing", async () => {
        const a = await seedAccount(admin, randomUUID());
        const b = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        const w2 = await item(a, "pr_opened");
        const wb = await item(b, "pr_opened");
        await review(a, w2, OTHER, "2026-01-01T00:00:00Z", { verdict: "pass" });
        await review(b, wb, OTHER, "2026-01-01T00:00:00Z", { verdict: "pass" });
        expect(await earlier(a, w, HEAD)).toEqual([]);
        for (const bad of ["", "zz", "A".repeat(40)]) expect(await earlier(a, w2, bad)).toEqual([]);
      });
    });

    describe("advanceDeltaRuns (MQ3-b-2b)", () => {
      const delta = (a: SeedRefs, w: string, headSha: string) => module(resumeWith().fn).advanceDeltaRuns(who(a, w), { headSha });

      it("returns one run per role for the merge commit, the newest attempt speaking for the role, and says whether the run can still be used", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        await runWithKey(a, w, `advance:${w}:delta:${HEAD}:code-reviewer`, "failed", "code-reviewer", "2026-01-01T00:00:00Z");
        const retry = await runWithKey(a, w, `advance:${w}:delta:${HEAD}:code-reviewer:s1`, "running", "code-reviewer", "2026-01-02T00:00:00Z");
        const cancelled = await runWithKey(a, w, `advance:${w}:delta:${HEAD}:debater`, "cancelled", "debater");
        const refused = await runWithKey(a, w, `advance:${w}:delta:${HEAD}:security-reviewer`, "refused_spend", "security-reviewer");
        const out = (await delta(a, w, HEAD)).sort((x, y) => x.role.localeCompare(y.role));
        expect(out).toEqual([
          { role: "code-reviewer", runId: retry, attempt: 1, reusable: true },
          { role: "debater", runId: cancelled, attempt: 0, reusable: false },
          { role: "security-reviewer", runId: refused, attempt: 0, reusable: false },
        ]);
      });

      it("the head is exact, a full-review key for the same head is not a delta run, and keys that do not parse are skipped", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        await runWithKey(a, w, `advance:${w}:delta:${OTHER}:code-reviewer`, "succeeded");
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer`, "succeeded");
        await runWithKey(a, w, `advance:${w}:delta:${HEAD}:code-reviewer:rr1`, "succeeded");
        expect(await delta(a, w, HEAD)).toEqual([]);
      });

      it("another item's and another account's runs are never returned, and malformed input answers nothing", async () => {
        const a = await seedAccount(admin, randomUUID());
        const b = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        const w2 = await item(a, "pr_opened");
        const wb = await item(b, "pr_opened");
        await runWithKey(a, w2, `advance:${w2}:delta:${HEAD}:code-reviewer`, "succeeded");
        await runWithKey(b, wb, `advance:${wb}:delta:${HEAD}:code-reviewer`, "succeeded");
        expect(await delta(a, w, HEAD)).toEqual([]);
        expect(await delta(a, wb, HEAD)).toEqual([]);
        for (const bad of ["", "zz", "A".repeat(40), `${HEAD}%`]) expect(await delta(a, w, bad)).toEqual([]);
      });
    });

    describe("noVerdictEnds (the re-run bound's count, from stored runs)", () => {
      const ends = async (a: SeedRefs, w: string, role = "code-reviewer") => (await lookup(a, w, HEAD, 0)).find((r) => r.role === role)?.noVerdictEnds;
      const escalate = (a: SeedRefs, w: string, key: string) =>
        admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key) VALUES ($1, $2, 'escalated', 'reviewer_no_verdict', '{code_reviewer,agent_failed}'::text[], $3)", [a.accountId, w, key]);

      it("counts the role's terminal runs that left no verdict (failed, cancelled, timed out, or succeeded without a verdict key) on the head, across re-review rounds, and not a verdict, a live run or a spending-limit refusal", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer`, "failed", "code-reviewer", "2026-01-01T00:00:00Z");
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s1`, "cancelled", "code-reviewer", "2026-01-02T00:00:00Z");
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:rr1`, "timed_out", "code-reviewer", "2026-01-03T00:00:00Z");
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s2`, "refused_spend", "code-reviewer", "2026-01-04T00:00:00Z");
        const withVerdict = await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s3`, "succeeded", "code-reviewer", "2026-01-05T00:00:00Z");
        await admin.query("UPDATE agent_runs SET envelope = $2::jsonb WHERE id = $1", [withVerdict, JSON.stringify({ verdict: "pass" })]);
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s4`, "running", "code-reviewer", "2026-01-06T00:00:00Z");
        await runWithKey(a, w, `advance:${w}:review:${OTHER}:code-reviewer`, "failed", "code-reviewer", "2026-01-01T00:00:00Z");
        expect(await ends(a, w)).toBe(3);
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:acceptance-tester`, "failed", "acceptance-tester");
        expect(await ends(a, w, "acceptance-tester")).toBe(1);
        expect(await ends(a, w)).toBe(3);
      });

      it("counts only runs asked after the item's newest reviewer_no_verdict escalation: a person's Approve starts the count again, and a spend-pause resume (no escalation) does not", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, "pr_opened");
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer`, "failed", "code-reviewer", "2026-01-01T00:00:00Z");
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s1`, "failed", "code-reviewer", "2026-01-02T00:00:00Z");
        expect(await ends(a, w)).toBe(2);
        await escalate(a, w, "e1");
        // The escalation event is created now, after both runs: the count restarts from here.
        expect(await ends(a, w)).toBe(0);
        await runWithKey(a, w, `advance:${w}:review:${HEAD}:code-reviewer:s2`, "failed", "code-reviewer");
        expect(await ends(a, w)).toBe(1);
        // Another cause of escalation does not move the boundary.
        await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'escalated', 'reviewer_fail', 'e2')", [a.accountId, w]);
        expect(await ends(a, w)).toBe(1);
      });
    });
  });
});

import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { ContextSection } from "@fulcrumaxe/runner-protocol";
import { setPendingHooks } from "@fx/core/src/pendingWork.js";
import { isAdmitDenyReason, type ExecutionRun } from "../src/executionTarget.js";
import {
  RUNNER_QUEUE_TTL_MS,
  RUNNER_WAITING_NOTICE_MS,
  RUNNER_TARGET_ROLES,
  RunnerTarget,
  unwiredRunnerLimits,
  type RepoVisibility,
} from "../src/targets/runnerTarget.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { seedAccount, seedMember, seedRepo } from "./helpers/seed.js";
import { createFakeJobIssuer, createFakeRunnerLimits, createFakeVisibility } from "./helpers/runnerTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";

/** D#6 R3a: what `RunnerTarget.admit` decides, and what `dispatch`, `resume`, `cancel` and `finalize` do and do not do. */
/** The daily figure these tests inject. Invented, small, and not a plan figure. */
const PER_DAY = 5;

describe("RunnerTarget [pg]", () => {
  const db = pgHarness();

  async function world(): Promise<{ accountId: string; repoId: string }> {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId, { executionMode: "runner_local" });
    return { accountId, repoId };
  }

  /** Inserts a run row as a superuser (the runs the day's count reads) and returns the `ExecutionRun` for it. */
  async function insertRun(
    w: { accountId: string; repoId: string },
    over: { role?: string; runtime?: string; status?: string; createdAt?: string } = {},
  ): Promise<ExecutionRun> {
    const id = randomUUID();
    const role = over.role ?? "code-reviewer";
    await db.admin.query(
      `INSERT INTO agent_runs (id, account_id, role, runtime, status, created_at) VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()))`,
      [id, w.accountId, role, over.runtime ?? "runner", over.status ?? "pending", over.createdAt ?? null],
    );
    return {
      id,
      accountId: w.accountId,
      role,
      product: "team",
      repoId: w.repoId,
      roleCard: "card",
      prompt: "prompt",
      model: "haiku-4.5",
      capUsd: 5,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
  }

  function target(pool: Pool, visibility: RepoVisibility | "throw" = "private") {
    const issuer = createFakeJobIssuer();
    const port = createFakeVisibility(visibility);
    return { target: new RunnerTarget({ limits: createFakeRunnerLimits(PER_DAY), pool, issuer, visibility: port }), issuer, port };
  }

  describe("admit: the role", () => {
    it.each(["executor", "docs-writer", "project-manager", "technical-architect", "code-reviewer", "security-reviewer", "acceptance-tester", "debater", "deploy-verifier", "project-surveyor"])(
      "%s is a role a runner may run in a Local-only repository (the four reviewers by the owner ruling, C12 section 1; the deploy verifier, D#749: the owner's machine is the runner; the project surveyor, D#845 ON-10b1: if a later row makes it a confined read role, its exemption here is required, and this is the guard)",
      async (role) => {
        const w = await world();
        const run = await insertRun(w, { role });
        expect(await target(db.runWriterPool).target.admit(run, db.admin)).toEqual({ admitted: true });
      },
    );

    // Bug 135: the UX designer seat is gated by `ux_designer_v1`. A runner built before the role parses the claim reply strictly and fails it whole, so the run would end as `runner_lost`; with no runner
    // that listed the capability (and covers this repo and role) the start is refused up front as `no_capable_runner`, before a row exists, and precheck and admit agree.
    describe("the ux-designer seat needs a runner that listed ux_designer_v1", () => {
      async function runnerOf(w: { accountId: string; repoId: string }, o: { caps: string[] | null; repos?: string[]; roles?: string[]; revoked?: boolean }): Promise<void> {
        const userId = randomUUID();
        await seedMember(db.admin, w.accountId, userId);
        const id = await insertRunner(db.admin, w.accountId, userId);
        await db.admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[], allowed_roles = $3::text[], revoked_at = CASE WHEN $4::boolean THEN now() ELSE NULL END WHERE id = $1", [id, o.repos ?? [w.repoId], o.roles ?? [], o.revoked === true]);
        if (o.caps !== null) await db.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[])", [id, w.accountId, o.caps]);
      }
      const both = async (w: { accountId: string; repoId: string }) => {
        const t = target(db.runWriterPool).target;
        const run = await insertRun(w, { role: "ux-designer" });
        return { pre: await t.precheck({ accountId: w.accountId, repoId: w.repoId, role: "ux-designer" }), admit: await t.admit(run, db.admin) };
      };

      it("is admitted when a runner of the account that covers the repo and the role listed ux_designer_v1, and precheck agrees", async () => {
        const w = await world();
        await runnerOf(w, { caps: ["proposal_verifier", "ux_designer_v1"] });
        expect(await both(w)).toEqual({ pre: { ok: true }, admit: { admitted: true } });
      });

      it.each([
        ["no runner at all", () => []],
        ["a runner with no capability row (it never said hello)", () => [{ caps: null }]],
        ["a runner that listed the other gated roles but not this one", () => [{ caps: ["proposal_verifier", "discovery_analyst", "survey_v1"] }]],
        ["a revoked runner that listed it", () => [{ caps: ["ux_designer_v1"], revoked: true }]],
        ["a runner whose roles leave the seat out", () => [{ caps: ["ux_designer_v1"], roles: ["executor"] }]],
        ["a runner whose repos leave this repo out", () => [{ caps: ["ux_designer_v1"], repos: [randomUUID()] }]],
      ])("is refused as no_capable_runner with %s, before a row is written and before any spend", async (_name, runners) => {
        const w = await world();
        for (const r of runners()) await runnerOf(w, r as { caps: string[] | null });
        const { pre, admit } = await both(w);
        expect(pre).toEqual({ ok: false, reason: "no_capable_runner" });
        expect(admit).toEqual({ admitted: false, reason: "no_capable_runner" });
        expect(isAdmitDenyReason("no_capable_runner")).toBe(true);
      });

      it("another account's capable runner does not count, and a role with no gate (docs-writer) never asks", async () => {
        const w = await world();
        const other = await world();
        await runnerOf(other, { caps: ["ux_designer_v1"], repos: [w.repoId] });
        expect((await both(w)).admit).toEqual({ admitted: false, reason: "no_capable_runner" });
        const t = target(db.runWriterPool).target;
        expect(await t.admit(await insertRun(w, { role: "docs-writer" }), db.admin)).toEqual({ admitted: true });
      });
    });

    it.each(["researcher", "browser-tester", "feedback-scanner", "incident-commander"])("%s is refused as role_not_runner_eligible, before the repo is asked about", async (role) => {
      const w = await world();
      const run = await insertRun(w, { role });
      const t = target(db.runWriterPool);
      expect(await t.target.admit(run, db.admin)).toEqual({ admitted: false, reason: "role_not_runner_eligible" });
      expect(t.port.calls).toHaveLength(0);
    });

    it("the claim verifier (D#483) is admitted in a Local-only repository", async () => {
      const w = await world();
      const run = await insertRun(w, { role: "proposal-verifier" });
      expect(await target(db.runWriterPool).target.admit(run, db.admin)).toEqual({ admitted: true });
    });

    it.each(["discovery-analyst"])("%s, a confined read role that our cloud re-reads, is still refused in a Local-only repository", async (role) => {
      const w = await world();
      const run = await insertRun(w, { role });
      expect(await target(db.runWriterPool).target.admit(run, db.admin)).toEqual({ admitted: false, reason: "role_not_runner_eligible" });
    });

    it("the eligible set is the runner-protocol list plus the four reviewers, the claim verifier (D#483 S4-b2c), the discovery analyst (S4-f4), the deploy verifier and the project surveyor (D#845 ON-10a), nothing else", () => {
      expect([...RUNNER_TARGET_ROLES].sort()).toEqual(
        [
          "executor", "project-manager", "technical-architect", "product-owner", "cost-analyst", "performance-expert",
          "security-expert", "docs-writer", "accessibility-reviewer", "ux-designer",
          "code-reviewer", "security-reviewer", "acceptance-tester", "debater", "proposal-verifier", "discovery-analyst", "deploy-verifier", "project-surveyor",
        ].sort(),
      );
    });
  });

  describe("admit: the backend (D#221 R1b)", () => {
    it("the job carries no backend, so only the default (or none) is admitted; any other name is refused before anything is asked or issued", async () => {
      const w = await world();
      const base = await insertRun(w);
      for (const backend of [undefined, "claude-code"]) {
        expect(await target(db.runWriterPool).target.admit({ ...base, backend }, db.admin), String(backend)).toEqual({ admitted: true });
      }
      for (const backend of ["codex", "opencode", "", "Claude-Code", "__proto__"]) {
        const t = target(db.runWriterPool);
        const run = { ...base, backend };
        expect(await t.target.admit(run, db.admin), backend).toEqual({ admitted: false, reason: "backend_not_selectable" });
        expect(t.port.calls).toHaveLength(0);
        await expect(t.target.dispatch(run), backend).rejects.toThrow(/backend is not selectable/);
        await expect(t.target.resume(run, "sess-1"), backend).rejects.toThrow(/backend is not selectable/);
        expect(t.issuer.calls).toHaveLength(0);
      }
    });
  });

  describe("admit: the day's run cap", () => {
    it("the last run the plan allows in a UTC day is admitted and the next is refused as runner_daily_limit", async () => {
      const w = await world();
      for (let i = 0; i < PER_DAY - 1; i++) await insertRun(w);
      const last = await insertRun(w);
      const t = target(db.runWriterPool);
      expect(await t.target.admit(last, db.admin)).toEqual({ admitted: true });

      const over = await insertRun(w);
      expect(await t.target.admit(over, db.admin)).toEqual({ admitted: false, reason: "runner_daily_limit" });
    });

    it("the limit is whatever the injected port says, read on every admit (the plan data, not a constant here)", async () => {
      const w = await world();
      await insertRun(w);
      const second = await insertRun(w);
      const tight = new RunnerTarget({ limits: createFakeRunnerLimits(1), pool: db.runWriterPool, issuer: createFakeJobIssuer(), visibility: createFakeVisibility() });
      expect(await tight.admit(second, db.admin)).toEqual({ admitted: false, reason: "runner_daily_limit" });
      const loose = new RunnerTarget({ limits: createFakeRunnerLimits(2), pool: db.runWriterPool, issuer: createFakeJobIssuer(), visibility: createFakeVisibility() });
      expect(await loose.admit(second, db.admin)).toEqual({ admitted: true });
    });

    it("plan data that cannot be read refuses (fails closed) and asks the repo nothing", async () => {
      const w = await world();
      const run = await insertRun(w);
      const visibility = createFakeVisibility();
      const dark = new RunnerTarget({ limits: unwiredRunnerLimits, pool: db.runWriterPool, issuer: createFakeJobIssuer(), visibility });
      expect(await dark.admit(run, db.admin)).toEqual({ admitted: false, reason: "runner_daily_limit" });
      expect(visibility.calls).toHaveLength(0);
    });

    it("runs another account made, runs of another runtime, runs from before today and runs admit already refused do not count", async () => {
      const w = await world();
      const other = await world();
      for (let i = 0; i < 40; i++) await insertRun(other);
      for (let i = 0; i < 40; i++) await insertRun(w, { runtime: "production" });
      for (let i = 0; i < 40; i++) await insertRun(w, { createdAt: new Date(Date.now() - 48 * 3600_000).toISOString() });
      for (let i = 0; i < 40; i++) await insertRun(w, { status: "refused_spend" });
      const run = await insertRun(w);
      expect(await target(db.runWriterPool).target.admit(run, db.admin)).toEqual({ admitted: true });
    });

    it("an over-limit run is refused before the repo is asked about", async () => {
      const w = await world();
      for (let i = 0; i < PER_DAY; i++) await insertRun(w);
      const run = await insertRun(w);
      const t = target(db.runWriterPool);
      expect((await t.target.admit(run, db.admin)).admitted).toBe(false);
      expect(t.port.calls).toHaveLength(0);
    });
  });

  // D#845 ON-10e1: the matrix at the target's gate (`precheck` and `admit` share it): only the survey role passes on a public repo, and an unknown visibility passes for no role.
  describe("the public-repo gate, every role against every visibility", () => {
    const roles = [...RUNNER_TARGET_ROLES];
    it.each(["public", "unknown"] as const)("a %s repo: precheck and admit agree, role by role", async (seen) => {
      const w = await world();
      for (const role of roles) {
        const run = await insertRun(w, { role });
        const t = new RunnerTarget({ limits: createFakeRunnerLimits(1000), pool: db.runWriterPool, issuer: createFakeJobIssuer(), visibility: createFakeVisibility(seen) });
        const pre = await t.precheck({ accountId: w.accountId, repoId: w.repoId, role });
        const admit = await t.admit(run, db.admin);
        expect(pre.ok, `${role} precheck on ${seen}`).toBe(admit.admitted);
        if (seen === "public") expect(pre.ok, `${role} on public`).toBe(role === "project-surveyor");
        if (seen === "unknown") expect(pre.ok, `${role} on unknown`).toBe(false);
        if (!pre.ok) expect(["public_repo", "repo_visibility_unknown", "role_not_runner_eligible"]).toContain(pre.reason);
        if (seen === "public" && role === "project-surveyor") expect(admit).toEqual({ admitted: true });
      }
    });
  });

  describe("admit: the repo's visibility (fails closed)", () => {
    it("a public repo is refused as public_repo", async () => {
      const w = await world();
      const run = await insertRun(w);
      expect(await target(db.runWriterPool, "public").target.admit(run, db.admin)).toEqual({ admitted: false, reason: "public_repo" });
    });

    it.each<RepoVisibility | "throw">(["unknown", "throw"])("a repo whose visibility the port answers %s is refused as repo_visibility_unknown", async (answer) => {
      const w = await world();
      const run = await insertRun(w);
      expect(await target(db.runWriterPool, answer).target.admit(run, db.admin)).toEqual({ admitted: false, reason: "repo_visibility_unknown" });
    });

    it("a port that answers something outside its type is not read as private", async () => {
      const w = await world();
      const run = await insertRun(w);
      const t = new RunnerTarget({ limits: createFakeRunnerLimits(),
        pool: db.runWriterPool,
        issuer: createFakeJobIssuer(),
        visibility: { visibility: async () => "Private" as never },
      });
      expect(await t.admit(run, db.admin)).toEqual({ admitted: false, reason: "repo_visibility_unknown" });
    });

    it("a run with no repo is refused, and the port is asked about the run's own account and repo", async () => {
      const w = await world();
      const run = await insertRun(w);
      const t = target(db.runWriterPool);
      expect((await t.target.admit({ ...run, repoId: undefined }, db.admin)).admitted).toBe(false);
      await t.target.admit(run, db.admin);
      expect(t.port.calls).toEqual([{ accountId: w.accountId, repoId: w.repoId }]);
    });

    it("every reason admit can give is a member of the closed AdmitDenyReason set", () => {
      for (const reason of ["runner_daily_limit", "public_repo", "repo_visibility_unknown", "role_not_runner_eligible", "no_capable_runner"]) {
        expect(isAdmitDenyReason(reason), reason).toBe(true);
      }
    });
  });

  describe("dispatch, resume, cancel and finalize", () => {
    it("dispatch hands the run to the issuer once and answers { queued: true }", async () => {
      const w = await world();
      const run = await insertRun(w);
      const t = target(db.runWriterPool);
      expect(await t.target.dispatch(run)).toEqual({ queued: true });
      expect(t.issuer.calls).toEqual([{ run }]);
    });

    it("resume dispatches with continues (the run it continues and its session) and answers { queued: true }", async () => {
      const w = await world();
      const parentRunId = randomUUID();
      const run = { ...(await insertRun(w, { role: "executor" })), parentRunId };
      const t = target(db.runWriterPool);
      expect(await t.target.resume(run, "session-1")).toEqual({ queued: true });
      expect(t.issuer.calls).toEqual([{ run, continues: { parentRunId, sessionId: "session-1" } }]);
    });

    it("resume passes the branch a follow-up of a fix round must stay on (C22 section 2), and only when the run names one", async () => {
      const w = await world();
      const parentRunId = randomUUID();
      const run = { ...(await insertRun(w, { role: "executor" })), parentRunId, continuesBranch: "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1" };
      const t = target(db.runWriterPool);
      await t.target.resume(run, "session-1");
      expect(t.issuer.calls).toEqual([{ run, continues: { parentRunId, sessionId: "session-1", branch: "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1" } }]);
    });

    // D#600 CX-2b: the cloud's assembled sections are recorded on the run's ledger row when the job is queued.
    describe("records the cloud's assembled sections on the context ledger (D#600 CX-2b)", () => {
      /** A prompt and its section list built the way the assembler does it: sections joined by a blank line, each measured in UTF-8 bytes. */
      function assembled(): { prompt: string; sections: ContextSection[] } {
        const parts: { code: ContextSection["code"]; text: string }[] = [
          { code: "boundary", text: "You are the executor. Stay inside the repository." },
          { code: "card", text: "Role card with a non-ASCII word: héllo." },
          { code: "spec", text: "SPEC (version 3):\nAdd the footer." },
          { code: "output", text: "End with the JSON envelope." },
        ];
        return {
          prompt: parts.map((p) => p.text).join("\n\n"),
          sections: parts.map((p) => ({ code: p.code, bytes: Buffer.byteLength(p.text, "utf8"), sha256: createHash("sha256").update(p.text).digest("hex"), trimmed_bytes: 0 })),
        };
      }
      const ledger = (accountId: string, runId: string) => db.admin.query("SELECT * FROM run_context_ledger WHERE account_id = $1 AND run_id = $2", [accountId, runId]);

      it("dispatch writes one partial row: every section with its bytes, no figure measured (null, never 0), and the bytes fit the dispatched prompt", async () => {
        const w = await world();
        const { prompt, sections } = assembled();
        const run = { ...(await insertRun(w, { role: "executor" })), prompt, contextSections: sections };
        const t = target(db.runWriterPool);
        await t.target.dispatch(run);
        expect(t.issuer.calls[0]!.run.prompt).toBe(prompt);
        const { rows } = await ledger(w.accountId, run.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ basis: "partial", first_turn_input_tokens: null, peak_context_tokens: null, cache_read_tokens: null, cache_write_tokens: null, memory_tokens: null, compactions: 0, tool_output_bytes: {} });
        expect(rows[0].sections).toEqual(sections);
        expect(rows[0].sections.map((s: ContextSection) => s.code)).toEqual(["boundary", "card", "spec", "output"]);
        const total = (rows[0].sections as ContextSection[]).reduce((n, s) => n + s.bytes, 0);
        expect(total).toBeGreaterThan(0);
        expect(total).toBeLessThanOrEqual(Buffer.byteLength(prompt, "utf8"));
      });

      it("D#600 CX-10a: dispatch also records the cloud's assembly time; a runner build has no map lookup, so the cold flag stays null", async () => {
        const w = await world();
        const { prompt, sections } = assembled();
        const run = { ...(await insertRun(w, { role: "executor" })), prompt, contextSections: sections, contextAssembly: { ms: 87 } };
        await target(db.runWriterPool).target.dispatch(run);
        expect((await ledger(w.accountId, run.id)).rows[0]).toMatchObject({ assembly_ms: 87, assembly_cold: null, tool_call_counts: null });
      });

      it("resume writes the same row for the new run", async () => {
        const w = await world();
        const { prompt, sections } = assembled();
        const run = { ...(await insertRun(w, { role: "executor" })), parentRunId: randomUUID(), prompt, contextSections: sections };
        await target(db.runWriterPool).target.resume(run, "session-1");
        expect((await ledger(w.accountId, run.id)).rows[0]).toMatchObject({ basis: "partial", sections });
      });

      it("a run with no sections (or an empty list) writes no row", async () => {
        const w = await world();
        const bare = await insertRun(w, { role: "executor" });
        const empty = { ...(await insertRun(w, { role: "executor" })), contextSections: [] };
        const t = target(db.runWriterPool);
        await t.target.dispatch(bare);
        await t.target.dispatch(empty);
        expect((await ledger(w.accountId, bare.id)).rows).toEqual([]);
        expect((await ledger(w.accountId, empty.id)).rows).toEqual([]);
      });

      it("an issuer that refuses writes no row", async () => {
        const w = await world();
        const { prompt, sections } = assembled();
        const run = { ...(await insertRun(w, { role: "executor" })), prompt, contextSections: sections };
        const refusing = { issue: async (): Promise<void> => { throw new Error("job_not_recorded"); } };
        await expect(
          new RunnerTarget({ limits: createFakeRunnerLimits(PER_DAY), pool: db.runWriterPool, visibility: createFakeVisibility("private"), issuer: refusing }).dispatch(run),
        ).rejects.toThrow("job_not_recorded");
        expect((await ledger(w.accountId, run.id)).rows).toEqual([]);
      });

      it("a ledger write the database refuses does not fail the dispatch: the job is queued and no row is written", async () => {
        const w = await world();
        const { prompt, sections } = assembled();
        const run = { ...(await insertRun(w, { role: "executor" })), prompt, contextSections: [...sections, { code: "not_a_section", bytes: 1, sha256: "c".repeat(64), trimmed_bytes: 0 } as never] };
        const t = target(db.runWriterPool);
        expect(await t.target.dispatch(run)).toEqual({ queued: true });
        expect(t.issuer.calls).toHaveLength(1);
        expect((await ledger(w.accountId, run.id)).rows).toEqual([]);
      });
    });

    describe("tells the runner sweeper when the queue time ends (D#6 R2b, the cron's no-database marker)", () => {
      const marks = new Map<string, number>();
      /** The marker write is fire and forget, with a read before it: give it a moment. */
      const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
      beforeEach(() => {
        marks.clear();
        setPendingHooks({ store: { get: async (k) => marks.get(k), set: async (k, v) => void marks.set(k, v), delete: async (k) => void marks.delete(k) } });
      });
      afterEach(() => setPendingHooks(null));

      it("dispatch and resume each mark the sweep due at the 15 minute notice (the earliest thing due), once the job is recorded", async () => {
        const w = await world();
        const t = target(db.runWriterPool);
        const before = Date.now();
        await t.target.dispatch(await insertRun(w));
        await settle();
        const first = marks.get("pending:runner-sweeper");
        expect(first).toBeGreaterThanOrEqual(before + RUNNER_WAITING_NOTICE_MS);
        expect(first).toBeLessThanOrEqual(Date.now() + RUNNER_WAITING_NOTICE_MS);
        marks.clear();
        await t.target.resume(await insertRun(w, { role: "executor" }), "session-1");
        await settle();
        expect(marks.get("pending:runner-sweeper")).toBeGreaterThanOrEqual(before + RUNNER_WAITING_NOTICE_MS);
      });

      it("dispatch and resume mark the account's runner-work key once the job is recorded, and a failing cache never fails them", async () => {
        const w = await world();
        const t = target(db.runWriterPool);
        const key = `wake:acct:${w.accountId}`;
        const before = Date.now();
        await t.target.dispatch(await insertRun(w));
        await settle();
        expect(marks.get(key)).toBeGreaterThanOrEqual(before);
        marks.clear();
        await t.target.resume(await insertRun(w, { role: "executor" }), "session-1");
        await settle();
        expect(marks.get(key)).toBeGreaterThanOrEqual(before);
        marks.clear();
        const logs: string[] = [];
        const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
        setPendingHooks({ store: { get: async () => undefined, set: async () => { throw new Error("cache down"); }, delete: async () => undefined } });
        expect(await t.target.dispatch(await insertRun(w))).toEqual({ queued: true });
        await settle();
        spy.mockRestore();
        expect(marks.size).toBe(0);
        expect(logs.some((l) => l.includes("runner_work.mark_failed"))).toBe(true);
      });

      it("a dispatch whose job could not be issued marks nothing", async () => {
        const w = await world();
        const t = new RunnerTarget({ limits: createFakeRunnerLimits(), pool: db.runWriterPool, issuer: { issue: async () => Promise.reject(new Error("no key")) }, visibility: createFakeVisibility("private") });
        await expect(t.dispatch(await insertRun(w))).rejects.toThrow("no key");
        await settle();
        expect(marks.size).toBe(0);
      });

      it("a store that fails never fails the dispatch", async () => {
        setPendingHooks({ store: { get: async () => { throw new Error("store down"); }, set: async () => { throw new Error("store down"); }, delete: async () => undefined } });
        const w = await world();
        expect(await target(db.runWriterPool).target.dispatch(await insertRun(w))).toEqual({ queued: true });
      });
    });

    it("an issuer that fails makes dispatch fail: nothing is reported queued without a job behind it", async () => {
      const w = await world();
      const run = await insertRun(w);
      const t = new RunnerTarget({ limits: createFakeRunnerLimits(),
        pool: db.runWriterPool,
        issuer: { issue: async () => Promise.reject(new Error("no key")) },
        visibility: createFakeVisibility("private"),
      });
      await expect(t.dispatch(run)).rejects.toThrow("no key");
    });

    it("cancel and finalize answer zeros and never touch the database (the pool they were built with is unusable)", async () => {
      const w = await world();
      const run = await insertRun(w);
      const unusable = new Proxy({}, { get: () => () => Promise.reject(new Error("the pool must not be used")) }) as unknown as Pool;
      const t = target(unusable);
      expect(await t.target.cancel(run)).toEqual({ settled_usd: 0, released_usd: 0 });
      expect(await t.target.cancel(run)).toEqual({ settled_usd: 0, released_usd: 0 });
      expect(await t.target.finalize(run, { status: "succeeded", usd: 12.5, tokensIn: 5, tokensOut: 6 })).toEqual({ settled_usd: 0, released_usd: 0 });
    });

    it("the queue TTL is 72 hours, a constant of the class that no dependency can change", async () => {
      expect(RUNNER_QUEUE_TTL_MS).toBe(259_200_000);
      const pool = db.runWriterPool;
      const plain = new RunnerTarget({ limits: createFakeRunnerLimits(), pool, issuer: createFakeJobIssuer(), visibility: createFakeVisibility() });
      expect(plain.queueTtlMs).toBe(259_200_000);
      const hostile = new RunnerTarget({ limits: createFakeRunnerLimits(), pool, issuer: createFakeJobIssuer(), visibility: createFakeVisibility(), queueTtlMs: 5, queueTtl: 5 } as never);
      expect(hostile.queueTtlMs).toBe(259_200_000);
    });
  });
});

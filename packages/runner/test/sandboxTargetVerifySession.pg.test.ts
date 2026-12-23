import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { startAgentRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { SandboxTarget, type VerifyAccessPort } from "../src/targets/sandboxTarget.js";
import type { SandboxPort, StartDetachedOptions } from "../src/sandboxPort.js";
import { SandboxPortError } from "../src/vercelSandboxPort.js";
import type { ExecutionRun } from "../src/executionTarget.js";
import { insertReader } from "../src/readerStore.js";
import { sandboxNameFor } from "../src/sandboxNaming.js";
import { seedAccount, seedRepo } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { resultLine, sliceRig } from "./helpers/sliceRig.js";

/**
 * D#6 P5: the sandbox deploy verifier's sign-in in the sandbox target: where the session token goes (the two network policies and nowhere else), what happens when there is
 * no session, the re-attach's launch spec and the revoke at the run's end. [pg] The session port is a fake; the sandbox port's launch check is the real one.
 */
describe("D#6 P5: the sandbox verifier's session [pg]", () => {
  const db = pgHarness();
  const BASE = "https://app.example.test";
  const OPERATOR = "sk-ant-oat01-FAKE-OPERATOR-TOKEN-FOR-TEST-ONLY";
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const TOKEN = `${part({ alg: "HS256", kid: "fx-verify-v1" })}.${part({ sub: "u" })}.sigSIGsigTOKEN`;
  const ORDINARY = `${part({ alg: "HS256", kid: "v1" })}.${part({ sub: "u" })}.sig`;
  const VERIFY = { method: "playwright_sandbox" as const, baseUrl: BASE };
  const BYPASS = "bypass-SECRET-value";
  const spend = { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const, estimateModelUsd: 0.001, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 };

  function access(over: { token?: string | null; revokeFails?: boolean } = {}) {
    const log = { opened: [] as { accountId: string; runId: string; baseUrl: string }[], revoked: [] as string[] };
    const port: VerifyAccessPort = {
      open: async (run) => {
        log.opened.push(run);
        if (over.token === null) return null;
        return { sessionToken: over.token ?? TOKEN, bypassSecret: BYPASS, target: { baseUrl: run.baseUrl, deployKind: "staging", ownHosts: new Set(["app.example.test"]) }, routes: [{ method: "GET", path: "/api/v1/me", open: true }] };
      },
      revoke: async (runId) => {
        log.revoked.push(runId);
        if (over.revokeFails) throw new Error("revoke down");
      },
    };
    return { port, log };
  }

  /** As production: the run is finalized before its hook is resumed (the shared harness switches that off for other tests). */
  function verifierHarness() {
    const h = createSandboxTargetHarness(db.runWriterPool);
    h.deps.finalizeBeforeResume = true;
    return h;
  }

  async function seed() {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await db.admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
    return { accountId, repoId };
  }
  const input = (ids: { accountId: string; repoId: string }, over: Partial<StartAgentRunInput> = {}): StartAgentRunInput => ({
    ...ids, role: "deploy-verifier", product: "team", roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5, spend, verify: VERIFY, ...over,
  });
  const runOf = (ids: { accountId: string; repoId: string }, id: string): ExecutionRun => ({ ...input(ids), id });
  const row = async (id: string) => (await db.admin.query<{ status: string; envelope: unknown }>("SELECT status, envelope FROM agent_runs WHERE id = $1", [id])).rows[0]!;
  const everything = async (id: string) =>
    JSON.stringify([
      (await db.admin.query("SELECT id, account_id, work_item_id, role, runtime, sandbox_name, cc_session_id, parent_run_id, status, envelope, tokens_in, tokens_out, usd, created_at, updated_at, model, route_reason, route_table_version, escalated_from_run_id, expected_usd, all_opus_expected_usd, head_sha, execution_mode, dispatch_repo_id, dispatch_pr_number, started_at, ended_at, resolved_exposure, exposure_digest, spec_version_id, env_digest, env_version_id, image_digest, sandbox_requested_at, sandbox_session_ids, sandbox_stopped_at, sandbox_self_measured, compute_settle_due_at, compute_settle_failures, compute_settle_retry_at, runner_id, lease_generation, lease_expires_at, initiated_by, approved_by, job_signed, backend, metered_model_calls, om_payer_account_id, om_connection_id, om_state, om_reason, om_reads, om_finalized_at, om_next_due_at, om_last_cost, om_last_count, om_read_share_usd, om_flags, om_gateway_usd, om_true_up_usd, om_overhead_usd, claimable_after, claimable_since, min_protocol_version, runner_protocol_version FROM agent_runs WHERE id = $1", [id])).rows,
      (await db.admin.query("SELECT * FROM run_events WHERE run_id = $1", [id])).rows,
    ]);

  function dispatch(over: { token?: string | null; operator?: boolean; revokeFails?: boolean; resumeFirst?: boolean } = {}) {
    const h = verifierHarness();
    const launches: StartDetachedOptions[] = [];
    const idle: SandboxPort = {
      ...h.deps.sandboxPort,
      // The real fake runs the real launch check first; the agent then stays running.
      startDetached: (handle, opts) => (launches.push(opts), h.deps.sandboxPort.startDetached(handle, opts), { handle, hookFired: new Promise(() => undefined), launched: Promise.resolve() }),
      readVerifyAnswer: async () => ({ ok: true, origin: BASE, answer: { journeys: [] } }),
    };
    const a = access(over);
    const target = new SandboxTarget({ ...h.deps, sandboxPort: idle, verifyAccess: a.port, ...(over.resumeFirst && { finalizeBeforeResume: false }), ...(over.operator === false ? {} : { operatorToken: () => OPERATOR }) });
    return { h, target, launches, log: a.log };
  }

  it("signs in for the run id and puts the session in the create and launch policies only", async () => {
    const ids = await seed();
    const d = dispatch();
    const started = await startAgentRun(db.runWriterPool, { sandbox: d.target }, input(ids));
    expect(started.status).toBe("running");
    expect(d.log.opened).toEqual([{ accountId: ids.accountId, runId: started.id, baseUrl: BASE }]);
    const created = d.h.fakeSandbox.state.created[0]!;
    for (const policy of [created.networkPolicy!, d.launches[0]!.networkPolicy!]) {
      expect(policy.map((r) => r.purpose)).toEqual(["model", "verify_target"]);
      expect(policy[1]!.secretHeaders!.cookie).toContain(TOKEN);
      // The secret values are hidden from anything that serialises the policy.
      expect(JSON.stringify(policy)).not.toContain(TOKEN);
      expect(JSON.stringify(policy)).not.toContain(BYPASS);
    }
    expect(d.launches[0]).toMatchObject({ verify: VERIFY });
    expect(d.launches[0]!.installPolicy).toBeUndefined();
    expect(d.launches[0]!.clone).toBeUndefined();
    const { networkPolicy: _p, ...rest } = d.launches[0]!;
    expect(JSON.stringify(rest)).not.toContain(TOKEN);
    expect(await everything(started.id)).not.toContain("sigSIGsigTOKEN");
  });

  it.each([
    ["a refused provider call", new SandboxPortError("runCommand", 400, "bad_request"), { operation: "runCommand", status: 400, code: "bad_request" }],
    ["any other failure", Object.assign(new TypeError(`cookie ${TOKEN}`), { code: "secret value" }), { error_class: "TypeError", code: "launch_error" }],
    ["a database failure", Object.assign(new Error("acme/widgets"), { code: "23505" }), { error_class: "Error", code: "23505" }],
  ])("a launch that fails says where, never the error's words: %s", async (_l, error, words) => {
    const ids = await seed();
    const h = verifierHarness();
    const failing: SandboxPort = { ...h.deps.sandboxPort, startDetached: (handle) => ({ handle, hookFired: new Promise(() => undefined), launched: Promise.reject(error) }) };
    const target = new SandboxTarget({ ...h.deps, sandboxPort: failing, verifyAccess: access().port, operatorToken: () => OPERATOR });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(startAgentRun(db.runWriterPool, { sandbox: target }, input(ids))).rejects.toThrow();
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes("run.agent_start_failed"))!;
    warn.mockRestore();
    expect(JSON.parse(line)).toEqual({ event: "run.agent_start_failed", run_id: expect.any(String), reason: "failed", ...words });
    expect(line).not.toMatch(/sigSIG|widgets|secret/);
  });

  it.each([
    ["no session for this account or address", { token: null }],
    ["an ordinary sign-in in place of a verification session", { token: ORDINARY }],
    ["no operator subscription", { operator: false }],
    ["a hook that would be resumed before the run is finalized", { resumeFirst: true }],
  ])("%s: no sandbox is created", async (_label, over) => {
    const ids = await seed();
    const d = dispatch(over);
    const failure = await startAgentRun(db.runWriterPool, { sandbox: d.target }, input(ids)).then(() => undefined, (e: unknown) => e as Error);
    expect(failure?.name).toBe("DispatchFailedError");
    expect(String(failure?.message)).not.toContain("sigSIG");
    expect(d.h.fakeSandbox.state.created).toHaveLength(0);
  });

  it.each([
    ["succeeded", { status: "succeeded" as const, envelope: {} }],
    ["failed", { status: "failed" as const, envelope: null, failureReason: "sandbox_error" as const }],
  ])("revokes the session when the run ends %s, and keeps the result when the revoke fails", async (status, report) => {
    for (const revokeFails of [false, true]) {
      const ids = await seed();
      const d = dispatch({ revokeFails });
      const started = await startAgentRun(db.runWriterPool, { sandbox: d.target }, input(ids));
      await d.target.finalize(runOf(ids, started.id), report);
      expect(d.log.revoked).toEqual([started.id]);
      expect((await row(started.id)).status).toBe(status);
    }
  });

  it("revokes the session when the run is cancelled", async () => {
    const ids = await seed();
    const d = dispatch();
    const started = await startAgentRun(db.runWriterPool, { sandbox: d.target }, input(ids));
    await d.target.cancel(runOf(ids, started.id));
    expect(d.log.revoked).toEqual([started.id]);
  });

  it("revokes the session when the sandbox is found lost, with no report from the run", async () => {
    const ids = await seed();
    const h = verifierHarness();
    const port: SandboxPort = { ...h.deps.sandboxPort, startDetached: (handle) => ({ handle, hookFired: new Promise(() => undefined), launched: Promise.resolve() }), sandboxState: async () => "stopped" };
    const a = access();
    const target = new SandboxTarget({ ...h.deps, sandboxPort: port, verifyAccess: a.port, operatorToken: () => OPERATOR });
    const started = await startAgentRun(db.runWriterPool, { sandbox: target }, input(ids));
    expect(await target.settleIfLost(runOf(ids, started.id))).toBe("settled");
    expect(a.log.revoked).toEqual([started.id]);
    expect((await row(started.id)).status).toBe("failed");
  });

  /** A started verifier run re-attached to by a later slice, through the real port and its launch check. */
  async function reattached(withVerify: boolean, answer: Record<string, unknown> = { journeys: [] }) {
    const ids = await seed();
    const h = verifierHarness();
    const idle: SandboxPort = { ...h.deps.sandboxPort, startDetached: (handle) => ({ handle, hookFired: new Promise(() => undefined), launched: Promise.resolve() }) };
    const a = access();
    const started = await startAgentRun(db.runWriterPool, { sandbox: new SandboxTarget({ ...h.deps, sandboxPort: idle, verifyAccess: a.port, operatorToken: () => OPERATOR }) }, input(ids));
    const rig = sliceRig({ script: { lines: [resultLine("done")] }, runId: started.id, sandboxName: sandboxNameFor({ role: "deploy-verifier", runId: started.id, ...ids }) });
    const cmdId = await rig.startCommand();
    expect(await insertReader(db.runWriterPool, { accountId: ids.accountId, runId: started.id, cmdId })).toBe(true);
    const port: SandboxPort = { ...rig.port, readVerifyAnswer: async () => ({ ok: true, origin: BASE, answer }) };
    const target = new SandboxTarget({ ...h.deps, sandboxPort: port, verifyAccess: a.port, operatorToken: () => OPERATOR });
    const { verify, ...bare } = runOf(ids, started.id);
    const result = await target.readSlice(withVerify ? { ...bare, verify } : bare, { untilMs: Date.now() + 60_000 });
    return { result, ...(await row(started.id)) };
  }

  it("a re-attach that carries the launch spec reads the tester's answer", async () => {
    const r = await reattached(true);
    expect(r.result).toMatchObject({ done: true, status: "succeeded" });
    expect(JSON.stringify(r.envelope)).toContain("fx_sandbox_answer");
  });

  it("a re-attach without it ends the run failed with no envelope", async () => {
    const r = await reattached(false);
    expect(r.result).toMatchObject({ done: true, status: "failed" });
    expect(r.status).toBe("failed");
    expect(r.envelope).toBeNull();
  });
  it("an answer holding NUL and half a character is stored, and the run ends", async () => {
    const r = await reattached(true, { journeys: [], signed_in_as: "a\u0000\ud83d" });
    expect(r.status).toBe("succeeded");
    expect(JSON.stringify(r.envelope)).toContain("a\ufffd\ufffd");
  });

});

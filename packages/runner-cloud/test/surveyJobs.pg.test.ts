import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SURVEY_ROLE } from "@fulcrumaxe/runner-protocol";
import { seedF2, type F2Fixture } from "@fx/db/test/helpers/members.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { RunPullRequestError } from "../src/runPullRequest.js";
import { RunnerHttpError, draftRoute, requestHandoff, retrySurvey, startSurvey, startSurveyRoute, type RunnerCloudDeps, type RunPullRequestPort, type SurveyRunPort } from "../src/index.js";
import { harness, type Harness } from "./helpers.js";

const HEAD = "d".repeat(40);
const PUBLIC_CAPABLE = ["survey_v1", "survey_public_v1"];
type StartInput = Parameters<SurveyRunPort["startSurveyRun"]>[0];
type StartAnswer = Awaited<ReturnType<SurveyRunPort["startSurveyRun"]>>;

type Deadline = NonNullable<RunnerCloudDeps["surveyDeadline"]>;
type DeadlineArgs = Parameters<Deadline["start"]>[0];
type EndInput = Parameters<SurveyRunPort["endSurveyAtDeadline"]>[0];

/**
 * [pg] D#845 ON-10b1 and ON-10b2 (Ruling 88 item 8): the cloud's start of a survey, as the person. Its own first look is the person's tenant transaction on the web login; the worker's start is a fake port that records what it was given
 * (the worker's own start is tested against the real run starter in packages/worker). Every refusal writes nothing and never reaches the port.
 */
describe("startSurvey [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const github = (o: { head?: string | null; fail?: "unavailable" | "refused" } = {}): RunPullRequestPort =>
    ({
      defaultBranch: async () => {
        if (o.fail === "unavailable") throw new RunPullRequestError("unavailable", 503, {});
        if (o.fail === "refused") throw new RunPullRequestError("rejected", 403, {});
        return "main";
      },
      branchState: async () => ({ exists: o.head !== null, headOid: o.head === undefined ? HEAD : o.head, aheadBy: 0, defaultBranch: "main" }),
    }) as unknown as RunPullRequestPort;

  interface Rig {
    f: F2Fixture;
    repoId: string;
    runnerId: string;
    setupId: string;
    calls: StartInput[];
    /** The deadline Workflow's starts, and the worker's `endSurveyAtDeadline` calls (the start's own failure path). */
    deadlines: DeadlineArgs[];
    ends: EndInput[];
    deps: (over?: Partial<RunnerCloudDeps>) => RunnerCloudDeps;
  }
  async function rig(o: { credential?: "subscription" | "api_key"; registrant?: "o1" | "o2"; engine?: "os_sandbox" | "microvm" | null; place?: boolean; phase?: string; answer?: StartAnswer; visibility?: "private" | "public" | "unknown"; github?: RunPullRequestPort | null; port?: boolean; prior?: boolean; deadline?: "throws" | "missing"; priorStatus?: string; state?: string; caps?: string[] } = {}): Promise<Rig> {
    const f = await seedF2(h.admin);
    const repoId = randomUUID();
    await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', 'widgets', 'runner_local')", [repoId, f.accountId, Math.floor(Math.random() * 1e12)]);
    const runnerId = await insertRunner(h.admin, f.accountId, f[o.registrant ?? "o1"], { credentialMode: o.credential ?? "api_key" });
    if (o.engine !== null) await h.admin.query("INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine) VALUES ($1, $2, 'linux', 'x64', 16, 8, $3)", [runnerId, f.accountId, o.engine ?? "os_sandbox"]);
    if (o.caps !== undefined) await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[])", [runnerId, f.accountId, o.caps]);
    if (o.place !== false) await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [repoId, f.accountId, runnerId]);
    const setupId = randomUUID();
    await h.admin.query("INSERT INTO project_setups (id, account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, $3, 'existing', $4, $5)", [setupId, f.accountId, repoId, o.phase ?? "survey", f.o1]);
    if (o.prior === true) {
      const run = randomUUID();
      await h.admin.query("INSERT INTO agent_runs (id, account_id, role, runtime, status, execution_mode, dispatch_repo_id) VALUES ($1, $2, $3, 'runner', $5, 'runner_local', $4)", [run, f.accountId, SURVEY_ROLE, repoId, o.priorStatus ?? "failed"]);
      await h.admin.query("UPDATE project_setups SET survey_run_id = $2, state = $3 WHERE id = $1", [setupId, run, o.state ?? "failed"]);
    }
    const calls: StartInput[] = [];
    const deadlines: DeadlineArgs[] = [];
    const ends: EndInput[] = [];
    const port: SurveyRunPort = {
      startSurveyRun: async (input) => {
        calls.push(input);
        return o.answer ?? { ok: true, runId: "11111111-1111-4111-8111-111111111111" };
      },
      endSurveyAtDeadline: async (input) => {
        ends.push(input);
        return { final: true };
      },
    };
    const surveyDeadline: Deadline | null =
      o.deadline === "missing"
        ? null
        : {
            start: async (args) => {
              deadlines.push(args);
              if (o.deadline === "throws") throw new Error("workflow refused: secret-detail");
            },
          };
    return {
      f,
      repoId,
      runnerId,
      setupId,
      calls,
      deadlines,
      ends,
      deps: (over = {}) => h.deps({ pullRequests: o.github === undefined ? github() : o.github, repoVisibility: async () => o.visibility ?? "private", surveyRuns: o.port === false ? null : async () => port, surveyDeadline, ...over }),
    };
  }
  const written = async (r: Rig) => ({
    runs: Number((await h.admin.query("SELECT count(*) FROM agent_runs WHERE account_id = $1", [r.f.accountId])).rows[0].count),
    keys: Number((await h.admin.query("SELECT count(*) FROM agent_run_idempotency_keys WHERE account_id = $1", [r.f.accountId])).rows[0].count),
    setup: (await h.admin.query("SELECT phase, state, survey_run_id, survey_started_at FROM project_setups WHERE id = $1", [r.setupId])).rows[0],
  });
  const as = (r: Rig, userId = r.f.o1) => ({ accountId: r.f.accountId, userId });
  async function refusal(p: Promise<unknown>): Promise<RunnerHttpError> {
    try {
      await p;
    } catch (error) {
      expect(error).toBeInstanceOf(RunnerHttpError);
      return error as RunnerHttpError;
    }
    throw new Error("expected a refusal");
  }
  /** A refusal that wrote nothing and never reached the worker. */
  async function refused(r: Rig, status: number, code: string, over: { who?: string; deps?: RunnerCloudDeps; setupId?: string } = {}): Promise<RunnerHttpError> {
    const before = await written(r);
    const error = await refusal(startSurvey(over.deps ?? r.deps(), as(r, over.who), over.setupId ?? r.setupId));
    expect([error.status, error.code]).toEqual([status, code]);
    expect(await written(r)).toEqual(before);
    expect(r.calls).toEqual([]);
    return error;
  }

  describe("the start", () => {
    it("hands the worker the setup, the repo, the placed machine, the read head and the prior run, as the person, and answers the setup and the run", async () => {
      const r = await rig({ prior: true });
      const prior = (await h.admin.query("SELECT survey_run_id FROM project_setups WHERE id = $1", [r.setupId])).rows[0].survey_run_id;
      const out = await startSurvey(r.deps(), as(r), r.setupId.toUpperCase());
      expect(out).toEqual({ setup_id: r.setupId, run_id: "11111111-1111-4111-8111-111111111111" });
      expect(r.calls).toEqual([{ accountId: r.f.accountId, userId: r.f.o1, setupId: r.setupId, repoId: r.repoId, runnerId: r.runnerId, owner: "acme", name: "widgets", headSha: HEAD, priorRunId: prior }]);
      expect("requiresEngine" in r.calls[0]!).toBe(false);
    });

    it("an admin may start it, and a machine whose engine is microvm asks for it; one that never reported an engine asks for none", async () => {
      const vm = await rig({ engine: "microvm" });
      await startSurvey(vm.deps(), as(vm, vm.f.a1), vm.setupId);
      expect(vm.calls[0]).toMatchObject({ userId: vm.f.a1, requiresEngine: "microvm" });
      const none = await rig({ engine: null });
      await startSurvey(none.deps(), as(none), none.setupId);
      expect("requiresEngine" in none.calls[0]!).toBe(false);
    });

    it("the machine is this repo's placement, not another machine of the account that holds a second project", async () => {
      const r = await rig();
      const second = randomUUID();
      await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', 'other', 'runner_local')", [second, r.f.accountId, Math.floor(Math.random() * 1e12)]);
      const other = await insertRunner(h.admin, r.f.accountId, r.f.o1, { credentialMode: "api_key" });
      await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [second, r.f.accountId, other]);
      await startSurvey(r.deps(), as(r), r.setupId);
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]).toMatchObject({ repoId: r.repoId, runnerId: r.runnerId });
      expect(r.calls[0]!.runnerId).not.toBe(other);
    });

    it("a subscription machine registered by the person themselves is fine; an API-key machine registered by someone else is fine too", async () => {
      const own = await rig({ credential: "subscription", registrant: "o1" });
      await startSurvey(own.deps(), as(own), own.setupId);
      expect(own.calls).toHaveLength(1);
      const keyed = await rig({ credential: "api_key", registrant: "o2" });
      await startSurvey(keyed.deps(), as(keyed), keyed.setupId);
      expect(keyed.calls).toHaveLength(1);
    });
  });

  describe("every refusal writes nothing and never reaches the worker", () => {
    it("403 for a member", async () => {
      const r = await rig();
      await refused(r, 403, "forbidden", { who: r.f.m1 });
    });
    it("403 for a user who is not in the account at all", async () => {
      const r = await rig();
      const stranger = await rig();
      await refused(r, 403, "forbidden", { who: stranger.f.o1 });
    });
    it("404 for a setup that does not exist, for a malformed id, and for another account's setup", async () => {
      const r = await rig();
      const other = await rig();
      await refused(r, 404, "not_found", { setupId: randomUUID() });
      await refused(r, 404, "not_found", { setupId: "x" });
      await refused(r, 404, "not_found", { setupId: other.setupId });
      expect(other.calls).toEqual([]);
    });
    it("404 for another account's setup even through a client that bypasses row security (the predicates name the account)", async () => {
      const r = await rig();
      const other = await rig();
      const error = await refusal(startSurvey(r.deps({ appUserPool: h.adminPool }), as(r), other.setupId));
      expect([error.status, error.code]).toEqual([404, "not_found"]);
      expect(r.calls).toEqual([]);
      expect(other.calls).toEqual([]);
    });
    it("409 setup_phase when the setup is past the survey step", async () => {
      for (const phase of ["plan", "install", "done"]) await refused(await rig({ phase }), 409, "setup_phase");
    });
    describe("a private twin is surveyed only when it is ready (ON-27a)", () => {
      const twinOf = async (r: Rig, side: "private" | "public", state: string): Promise<void> => {
        const other = randomUUID();
        await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'acme', 'other')", [other, r.f.accountId, Math.floor(Math.random() * 1e12)]);
        const [pub, priv] = side === "private" ? [other, r.repoId] : [r.repoId, other];
        await h.admin.query(
          `INSERT INTO repo_twins (account_id, public_repo_id, private_repo_id, private_name, state, removed_at) VALUES ($1, $2, $3, 'x-private', $4, CASE WHEN $4 = 'removed' THEN now() END)`,
          [r.f.accountId, pub, priv, state],
        );
      };
      it("409 twin_not_ready in every state but ready, writing nothing and never reaching the worker", async () => {
        for (const state of ["creating", "not_connected", "seeding", "paused", "conflict", "refused", "failed"]) {
          const r = await rig();
          await twinOf(r, "private", state);
          await refused(r, 409, "twin_not_ready");
        }
      });
      it("starts, with no public rules, for the PUBLIC side of a twin that is not ready", async () => {
        const r = await rig();
        await twinOf(r, "public", "seeding");
        await expect(startSurvey(r.deps(), as(r), r.setupId)).resolves.toMatchObject({ setup_id: r.setupId });
        expect(r.calls).toHaveLength(1);
        expect(r.calls[0]!.publicConsented).toBeUndefined();
      });
      // PH-4.10e: the twin's files came from a public repo, so its survey needs the public consent and the survey_public_v1 runner, though the twin itself reads private.
      it("a ready or removed twin's survey needs survey_public_v1 first (409 survey_needs_runner_update), then the person's consent (409 public_survey_consent_required), and writes nothing before", async () => {
        for (const state of ["ready", "removed"]) {
          const old = await rig({ visibility: "private" });
          await twinOf(old, "private", state);
          await refused(old, 409, "survey_needs_runner_update");
          const r = await rig({ visibility: "private", caps: PUBLIC_CAPABLE });
          await twinOf(r, "private", state);
          await refused(r, 409, "public_survey_consent_required");
        }
      });
      it("with the capability and the consent a twin's survey starts, and the run is marked as consented", async () => {
        const r = await rig({ visibility: "private", caps: PUBLIC_CAPABLE });
        await twinOf(r, "private", "ready");
        await expect(startSurvey(r.deps(), as(r), r.setupId, { publicConsented: true })).resolves.toMatchObject({ setup_id: r.setupId });
        expect(r.calls).toHaveLength(1);
        expect(r.calls[0]!.publicConsented).toBe(true);
      });
      it("a twin whose visibility cannot be read is refused as unknown, never started", async () => {
        const r = await rig({ visibility: "unknown", caps: PUBLIC_CAPABLE });
        await twinOf(r, "private", "ready");
        await refused(r, 409, "repo_visibility_unknown");
      });
      // PH-4.10e: Start over on a twin's setup is a new survey, so it asks for the consent again, in its own body; no body is no consent, and a refused start puts the draft back.
      it("Start over on a twin's setup needs {consent} in its body: without it 409 public_survey_consent_required and the draft stays, with it the survey starts consented", async () => {
        const r = await rig({ visibility: "private", caps: PUBLIC_CAPABLE });
        await twinOf(r, "private", "ready");
        await h.admin.query("UPDATE project_setups SET phase = 'plan', state = 'ok' WHERE id = $1", [r.setupId]);
        await h.admin.query("INSERT INTO project_drafts (account_id, repo_id, setup_id, source, prd_md, roadmap, version, from_public) VALUES ($1, $2, $3, 'survey', '# P', '[]'::jsonb, 1, true)", [r.f.accountId, r.repoId, r.setupId]);
        const restart = (body: unknown) => draftRoute(r.deps(), as(r), "POST", r.setupId, "restart", body);
        for (const body of [null, {}, { consent: "yes" }]) expect((await refusal(restart(body))).code).toBe("public_survey_consent_required");
        expect((await refusal(restart({ other: 1 }))).code).toBe("invalid_message");
        expect(r.calls).toEqual([]);
        expect((await h.admin.query("SELECT status FROM project_drafts WHERE setup_id = $1", [r.setupId])).rows[0].status).toBe("draft");
        expect((await h.admin.query("SELECT phase FROM project_setups WHERE id = $1", [r.setupId])).rows[0].phase).toBe("plan");
        await restart({ consent: "public_repo_v1" });
        expect(r.calls).toHaveLength(1);
        expect(r.calls[0]!.publicConsented).toBe(true);
      });
      it("a private repo with no twin keeps needing neither", async () => {
        const r = await rig({ visibility: "private" });
        await startSurvey(r.deps(), as(r), r.setupId);
        expect(r.calls).toHaveLength(1);
        expect(r.calls[0]!.publicConsented).toBeUndefined();
      });
      it("retry is the same start: a twin that is not ready is refused there too", async () => {
        const r = await rig({ prior: true });
        await twinOf(r, "private", "seeding");
        const error = await refusal(retrySurvey(r.deps(), as(r), r.setupId, null));
        expect([error.status, error.code]).toEqual([409, "twin_not_ready"]);
        expect(r.calls).toEqual([]);
      });
    });
    it("409 setup_not_placed when the repo has no machine, and when its machine was revoked", async () => {
      await refused(await rig({ place: false }), 409, "setup_not_placed");
      const r = await rig();
      await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [r.runnerId]);
      await refused(r, 409, "setup_not_placed");
    });
    it("409 survey_needs_machine_owner when the machine's Claude login is a subscription registered by someone else", async () => {
      const r = await rig({ credential: "subscription", registrant: "o2" });
      await refused(r, 409, "survey_needs_machine_owner");
    });
    // D#845 ON-10e1 and ON-10e2a: a runner that lists survey_public_v1 and a start without the consent is 409 public_survey_consent_required; unknown is never public, whatever the runner lists.
    it("409 public_survey_consent_required and repo_visibility_unknown", async () => {
      await refused(await rig({ visibility: "public", caps: PUBLIC_CAPABLE }), 409, "public_survey_consent_required");
      await refused(await rig({ visibility: "unknown", caps: PUBLIC_CAPABLE }), 409, "repo_visibility_unknown");
    });
    it("409 survey_needs_runner_update for a public repo on a machine without survey_public_v1 (none stored, or survey_v1 alone), naming the machine; a private repo needs neither", async () => {
      for (const caps of [undefined, ["survey_v1"]]) {
        const r = await rig({ visibility: "public", ...(caps ? { caps } : {}) });
        await h.admin.query("INSERT INTO runner_settings (runner_id, account_id, name) VALUES ($1, $2, 'Studio Mac') ON CONFLICT (runner_id) DO UPDATE SET name = EXCLUDED.name", [r.runnerId, r.f.accountId]);
        expect((await refused(r, 409, "survey_needs_runner_update")).message).toBe("Update fx-runner on Studio Mac to survey a public repo");
      }
      const unknown = await rig({ visibility: "unknown" });
      await refused(unknown, 409, "repo_visibility_unknown");
      const priv = await rig({ visibility: "private" });
      await startSurvey(priv.deps(), as(priv), priv.setupId);
      expect(priv.calls).toHaveLength(1);
    });
    it("a public repo on a machine that lists survey_public_v1 starts only when the caller says the person consented; a person of another account is refused", async () => {
      const r = await rig({ visibility: "public", caps: PUBLIC_CAPABLE });
      const started = await startSurvey(r.deps(), as(r), r.setupId, { publicConsented: true });
      expect(started.setup_id).toBe(r.setupId);
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]!.publicConsented).toBe(true);
      // Second account: a person of another account naming this account's public setup (placed on a capable machine) is told nothing and nothing starts.
      const stranger = await rig({ visibility: "public", caps: PUBLIC_CAPABLE });
      await refused(stranger, 403, "forbidden", { who: r.f.o1 });
    });
    it("409 default_branch_empty, 503 github_unavailable and 502 github_refused", async () => {
      await refused(await rig({ github: github({ head: null }) }), 409, "default_branch_empty");
      await refused(await rig({ github: github({ fail: "unavailable" }) }), 503, "github_unavailable");
      await refused(await rig({ github: github({ fail: "refused" }) }), 502, "github_refused");
    });
    it("503 not_configured when the worker port, the port's worker or GitHub's port is missing, before anything is read", async () => {
      await refused(await rig({ port: false }), 503, "not_configured");
      const r = await rig();
      await refused(r, 503, "not_configured", { deps: r.deps({ surveyRuns: async () => null }) });
      const g = await rig({ github: null });
      await refused(g, 503, "not_configured");
    });
  });

  describe("what the worker answers", () => {
    it.each([
      [{ ok: false, status: 403, code: "forbidden" } as const, 403, "forbidden", {}],
      [{ ok: false, status: 409, code: "survey_running", runId: "22222222-2222-4222-8222-222222222222" } as const, 409, "survey_running", { run_id: "22222222-2222-4222-8222-222222222222" }],
      [{ ok: false, status: 409, code: "survey_not_started", reason: "model_budget_unset" } as const, 409, "survey_not_started", { reason: "model_budget_unset" }],
      [{ ok: false, status: 500, code: "internal" } as const, 500, "internal", {}],
    ])("%j becomes %i %s", async (answer, status, code, extra) => {
      const r = await rig({ answer });
      const error = await refusal(startSurvey(r.deps(), as(r), r.setupId));
      expect([error.status, error.code, error.extra]).toEqual([status, code, extra]);
      expect(r.calls).toHaveLength(1);
      expect(r.deadlines).toEqual([]);
    });
  });

  describe("the deadline Workflow (ON-10b2)", () => {
    it("is started once after the run exists, with the plain ids of the account, the setup and the run", async () => {
      const r = await rig();
      await startSurvey(r.deps(), as(r), r.setupId);
      expect(r.deadlines).toEqual([{ accountId: r.f.accountId, setupId: r.setupId, runId: "11111111-1111-4111-8111-111111111111" }]);
      expect(r.ends).toEqual([]);
    });
    it("a start that throws ends the run at once as cancelled through the worker, and answers 503 survey_unavailable with nothing of the error in it", async () => {
      const r = await rig({ deadline: "throws" });
      const error = await refusal(startSurvey(r.deps(), as(r), r.setupId));
      expect([error.status, error.code, error.extra]).toEqual([503, "survey_unavailable", {}]);
      expect(error.message).not.toContain("secret-detail");
      expect(r.ends).toEqual([{ accountId: r.f.accountId, setupId: r.setupId, runId: "11111111-1111-4111-8111-111111111111", cancel: true }]);
    });
    it("a missing deadline port is 503 not_configured before anything is written or the worker is reached", async () => {
      await refused(await rig({ deadline: "missing" }), 503, "not_configured");
    });
  });

  describe("retry (ON-10b2)", () => {
    const retry = (r: Rig, over: { who?: string; body?: unknown; setupId?: string } = {}) => retrySurvey(r.deps(), as(r, over.who), over.setupId ?? r.setupId, over.body === undefined ? null : over.body);
    it("works from a failed survey and from a setup with no survey run, and answers the new run", async () => {
      const failed = await rig({ prior: true });
      const out = await retry(failed);
      expect(out).toMatchObject({ status: 200, body: { setup_id: failed.setupId, run_id: "11111111-1111-4111-8111-111111111111" }, headers: { "cache-control": "no-store" } });
      expect(failed.calls).toHaveLength(1);
      expect(failed.calls[0]!.priorRunId).not.toBeNull();
      const none = await rig();
      await retry(none);
      expect(none.calls).toHaveLength(1);
      expect(none.calls[0]!.priorRunId).toBeNull();
    });
    it("works when the setup still says started but its run is over (a move the writer never saw)", async () => {
      const r = await rig({ prior: true, state: "started", priorStatus: "cancelled" });
      await retry(r);
      expect(r.calls).toHaveLength(1);
    });
    it.each(["pending", "running"])("is 409 not_retryable while the survey's run is %s, and writes nothing", async (priorStatus) => {
      const r = await rig({ prior: true, state: "started", priorStatus });
      const before = await written(r);
      const error = await refusal(retry(r));
      expect([error.status, error.code]).toEqual([409, "not_retryable"]);
      expect(await written(r)).toEqual(before);
      expect(r.calls).toEqual([]);
    });
    it("is 409 not_retryable outside the survey step", async () => {
      for (const phase of ["plan", "install", "done"]) {
        const r = await rig({ phase });
        expect((await refusal(retry(r))).code).toBe("not_retryable");
        expect(r.calls).toEqual([]);
      }
    });
    it("two clicks make one run: the loser of the worker's start answers survey_running with the winner's run", async () => {
      const second = await rig({ prior: true, answer: { ok: false, status: 409, code: "survey_running", runId: "33333333-3333-4333-8333-333333333333" } });
      const error = await refusal(retry(second));
      expect([error.status, error.code, error.extra]).toEqual([409, "survey_running", { run_id: "33333333-3333-4333-8333-333333333333" }]);
      expect(second.deadlines).toEqual([]);
    });
    it("a member is 403, a stranger is 403, another account's setup and a malformed id are 404, and a body of any kind is 400", async () => {
      const r = await rig({ prior: true });
      const stranger = await rig();
      const other = await rig();
      expect((await refusal(retry(r, { who: r.f.m1 }))).status).toBe(403);
      expect((await refusal(retry(r, { who: stranger.f.o1 }))).status).toBe(403);
      expect((await refusal(retry(r, { setupId: other.setupId }))).status).toBe(404);
      expect((await refusal(retry(r, { setupId: "x" }))).status).toBe(404);
      for (const body of [[], "x", 0, { run_id: "x" }, { consent: "public_repo_v1", extra: 1 }]) expect((await refusal(retry(r, { body }))).status).toBe(400);
      expect(r.calls).toEqual([]);
    });
    it("a public repo's retry takes the consent from its body: none or a wrong value is 409 public_survey_consent_required with nothing written, the right value starts", async () => {
      const r = await rig({ visibility: "public", caps: PUBLIC_CAPABLE, prior: true });
      const before = await written(r);
      for (const body of [undefined, {}, { consent: "yes" }, { consent: true }, { consent: null }]) expect((await refusal(retry(r, { body }))).code).toBe("public_survey_consent_required");
      expect(await written(r)).toEqual(before);
      expect(r.calls).toEqual([]);
      await retry(r, { body: { consent: "public_repo_v1" } });
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]!.publicConsented).toBe(true);
    });
  });

  describe("the start route (ON-10e2a)", () => {
    const CONSENT = { consent: "public_repo_v1" };
    const start = (r: Rig, over: { who?: string; body?: unknown; setupId?: string; deps?: RunnerCloudDeps } = {}) => startSurveyRoute(over.deps ?? r.deps(), as(r, over.who), over.setupId ?? r.setupId, over.body === undefined ? null : over.body);
    it("a member is refused 403 even with the consent, and nothing is written or started", async () => {
      const r = await rig({ visibility: "public", caps: PUBLIC_CAPABLE });
      const before = await written(r);
      expect((await refusal(start(r, { who: r.f.m1, body: CONSENT }))).status).toBe(403);
      expect(await written(r)).toEqual(before);
      expect(r.calls).toEqual([]);
    });
    it("a public repo without the consent (no body, an empty one, a wrong value) is 409 public_survey_consent_required and nothing is written", async () => {
      const r = await rig({ visibility: "public", caps: PUBLIC_CAPABLE });
      const before = await written(r);
      for (const body of [undefined, {}, { consent: "private_repo_v1" }, { consent: 1 }]) expect((await refusal(start(r, { body }))).code).toBe("public_survey_consent_required");
      expect(await written(r)).toEqual(before);
      expect(r.calls).toEqual([]);
      expect(r.deadlines).toEqual([]);
    });
    it("a public repo with the consent starts and hands the worker the consent flag; the answer is the setup and the run", async () => {
      const r = await rig({ visibility: "public", caps: PUBLIC_CAPABLE });
      const out = await start(r, { body: CONSENT });
      expect(out).toMatchObject({ status: 200, body: { setup_id: r.setupId, run_id: "11111111-1111-4111-8111-111111111111" }, headers: { "cache-control": "no-store" } });
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]).toMatchObject({ publicConsented: true, headSha: HEAD, runnerId: r.runnerId });
    });
    it("a private repo ignores the consent, with or without it, and the worker is never told of one", async () => {
      for (const body of [undefined, CONSENT]) {
        const r = await rig({ visibility: "private" });
        await start(r, { body });
        expect(r.calls).toHaveLength(1);
        expect("publicConsented" in r.calls[0]!).toBe(false);
      }
    });
    it("the consent never lifts the other gates: an unknown visibility, an old runner and another account's setup are all refused", async () => {
      const unknown = await rig({ visibility: "unknown", caps: PUBLIC_CAPABLE });
      expect((await refusal(start(unknown, { body: CONSENT }))).code).toBe("repo_visibility_unknown");
      const old = await rig({ visibility: "public", caps: ["survey_v1"] });
      expect((await refusal(start(old, { body: CONSENT }))).code).toBe("survey_needs_runner_update");
      const mine = await rig({ visibility: "public", caps: PUBLIC_CAPABLE });
      const theirs = await rig({ visibility: "public", caps: PUBLIC_CAPABLE });
      expect((await refusal(start(mine, { body: CONSENT, setupId: theirs.setupId }))).status).toBe(404);
      expect((await refusal(start(mine, { body: CONSENT, who: theirs.f.o1 }))).status).toBe(403);
      for (const r of [unknown, old, mine, theirs]) expect(r.calls).toEqual([]);
    });
    it("two clicks make one run: the loser of the worker's start answers survey_running; a body of another shape is 400", async () => {
      const r = await rig({ visibility: "public", caps: PUBLIC_CAPABLE, answer: { ok: false, status: 409, code: "survey_running", runId: "33333333-3333-4333-8333-333333333333" } });
      const error = await refusal(start(r, { body: CONSENT }));
      expect([error.status, error.code, error.extra]).toEqual([409, "survey_running", { run_id: "33333333-3333-4333-8333-333333333333" }]);
      for (const body of [[], "x", { consent: "public_repo_v1", extra: 1 }]) expect((await refusal(start(r, { body }))).status).toBe(400);
    });
  });

  describe("a survey run is never handed off", () => {
    it("a running survey run has no work item, so moving it is 409 run_not_movable and nothing is changed", async () => {
      const r = await rig();
      const runId = randomUUID();
      await h.admin.query("INSERT INTO agent_runs (id, account_id, role, runtime, status, execution_mode, dispatch_repo_id, runner_id) VALUES ($1, $2, $3, 'runner', 'running', 'runner_local', $4, $5)", [runId, r.f.accountId, SURVEY_ROLE, r.repoId, r.runnerId]);
      for (const to of ["cloud", "runner"]) {
        const error = await refusal(requestHandoff({ appUserPool: h.appPool, runnerJobsConfigured: () => true, repoVisibility: async () => "private" }, as(r), runId, to));
        expect([error.status, error.code]).toEqual([409, "run_not_movable"]);
      }
      expect((await h.admin.query("SELECT status FROM agent_runs WHERE id = $1", [runId])).rows[0].status).toBe("running");
      expect((await h.admin.query("SELECT count(*) FROM run_handoffs WHERE run_id = $1", [runId])).rows[0].count).toBe("0");
    });
  });
});

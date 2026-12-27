import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InstallationHttp } from "@fx/github";
import { decideRound } from "@fx/pipeline";
import { readReviewHold } from "@fx/core/src/work-items/reviewHold.js";
import type { CiGate, CiWaitReading } from "../../pipeline/src/review/ciWait.js";
import { recordRound } from "../../pipeline/src/review/roundDecision.js";
import { writeRunStatus, type ExecutionTarget, type ExecutionTargetRegistry } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount } from "@fx/db/test/helpers/seed.js";
import { createAdvanceModule } from "../src/advance.js";
import { createRunStarter } from "../src/starter.js";
import type { AdvanceRunRequest } from "../src/index.js";

/**
 * [pg] "Continue the review" after a reviewer could not run the tests, through the advance workflow's own steps: the run listing, the reviewer start and
 * the re-run are the worker's real ones on a real Postgres, so the attempt each step asks for is the workflow's own. Only the agent and GitHub are
 * scripted. It lives here, not in apps/web, because only this package may build the advance facade and the run starter from its own modules; apps/web
 * has its own type-check, so its workflow is loaded at run time (as in advanceProposalRoot.pg.test.ts) and only what is called is typed.
 */
vi.mock("../../../apps/web/node_modules/workflow/dist/index.js", () => ({ sleep: vi.fn(async () => undefined) }));
vi.mock("../../../apps/web/node_modules/workflow/dist/api.js", () => ({ resumeHook: vi.fn(), start: vi.fn() }));
// Nothing is queued to merge here; the queue's own steps are tested in apps/web.
vi.mock("../../../apps/web/lib/mergeQueueWait", () => ({ enqueueBody: async () => ({ queued: false }) }));

type Out = { status: string; detail?: string };
type Args = { accountId: string; userId: string; workItemId: string; actionId: string; haltEpoch: number };
let advanceWorkflow: (args: Args) => Promise<Out>;
let setWorkerWiringForTests: (wiring?: { provider: () => unknown; createWorker: () => Promise<unknown> }) => void;
let setInstallationHttpForTests: (open?: () => Promise<InstallationHttp>) => void;
let setIssueReaderForTests: (reader?: () => Promise<{ status: "missing" }>) => void;

describe("continuing a review after a reviewer could not run the tests [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  beforeAll(async () => {
    const web = (file: string) => fileURLToPath(new URL(`../../../apps/web/${file}`, import.meta.url));
    ({ workItemAdvanceWorkflow: advanceWorkflow } = (await import(/* @vite-ignore */ web("workflows/workItemAdvance.ts"))) as { workItemAdvanceWorkflow: typeof advanceWorkflow });
    ({ setWorkerWiringForTests } = (await import(/* @vite-ignore */ web("lib/worker.ts"))) as { setWorkerWiringForTests: typeof setWorkerWiringForTests });
    ({ setInstallationHttpForTests } = (await import(/* @vite-ignore */ web("lib/github/installationHttp.ts"))) as { setInstallationHttpForTests: typeof setInstallationHttpForTests });
    ({ setIssueReaderForTests } = (await import(/* @vite-ignore */ web("lib/github/issueRead.ts"))) as { setIssueReaderForTests: typeof setIssueReaderForTests });
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  }, 180_000);
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool]) await p.end();
  });
  afterEach(() => {
    setWorkerWiringForTests();
    setInstallationHttpForTests();
    setIssueReaderForTests();
    vi.restoreAllMocks();
  });

  const H1 = "a".repeat(40);

  /** What the workflow asks of the worker besides the runs (those are replaced by the real module below), and of GitHub. */
  function setup(repoId: string, workItemId: string) {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const item = { stage: "pr_opened", provenance: "internal", repoId, ghNumber: 7, branch: "fx/issue-7", ghOwner: "acme", ghName: "widgets", hasDiscussion: true, kind: "feature", hasSpec: true, specVersion: 3, executorRunId: null, executionMode: "sandbox", recordedPr: null };
    const worker = {
      advanceLoadItem: vi.fn(async () => item),
      advanceLoadReview: vi.fn(async () => ({ ok: true, ctx: { workItemId, stage: "pr_opened", repoId, owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", tier: "feature", specVersion: 3, debaterEnabled: false, executionMode: "sandbox", recordedPr: null, fixRoundsStarted: 0 } })),
      advanceLoadSpecText: vi.fn(async () => ({ version: 3, body: "SPEC BODY: the footer shows the year." })),
      advanceStartRun: vi.fn(),
      advanceReviewRuns: vi.fn(),
      advanceRunOutcome: vi.fn(),
      advanceRecordRound: vi.fn(async (_who: unknown, input: { requiredRoles: string[]; verdicts: Array<{ role: string; runId: string; verdict: string }> }) => ({
        decision: decideRound({ requiredRoles: input.requiredRoles as never, verdicts: input.verdicts as never, fixRoundsStarted: 0 }) as string,
        round: 0,
        nextRound: 1,
        recorded: input.verdicts.map((v) => ({ role: v.role, runId: v.runId, verdict: v.verdict, outcome: "passed" })),
      })),
      advanceMergeGate: vi.fn(async () => ({ outcome: "merged", reasons: [], status: "posted" })),
      advanceMergeOrder: vi.fn(async () => ({ state: "none", code: null })),
      advanceRecordEvent: vi.fn(async () => ({ recorded: true })),
      advanceStartGate: vi.fn(async () => ({ proceed: true, how: "person_receipt" })),
      advanceFixGate: vi.fn(async () => ({ proceed: true, how: "not_gated", announce: false })),
      advanceVerifiedReviewGate: vi.fn(async () => ({ state: "dispatch" })),
      advanceDecision: vi.fn(async () => "none"),
      advanceCancel: vi.fn(async () => undefined),
      advanceRecordMergeOnly: vi.fn(async () => ({ decision: "full_review", reason: "no_prior_review" })),
    };
    setWorkerWiringForTests({ provider: () => ({}), createWorker: async () => worker });
    const base = "/repos/acme/widgets";
    setInstallationHttpForTests(async () => ({
      async request(req) {
        if (req.method === "GET" && req.path === `${base}/pulls`) return { status: 200, body: [{ number: 41, state: "open", head: { sha: H1, ref: "fx/issue-7", repo: { full_name: "acme/widgets" } }, base: { ref: "main" } }] };
        if (req.method === "GET" && req.path === `${base}/pulls/41/files`) return { status: 200, body: Number(req.query?.page ?? 1) === 1 ? [{ filename: "src/ui/button.tsx", patch: "@@ -1 +1 @@\n+export const x = 1;", changes: 1 }] : [] };
        return { status: 404, body: { message: "Not Found" } };
      },
    }));
    setIssueReaderForTests(async () => ({ status: "missing" }));
    return { worker };
  }

  const ENVIRONMENT = { verdict: "fail", environment_failure: true, findings: [], summary: "the install did not finish" };
  type End = "crash" | { envelope: Record<string, unknown> };

  async function world() {
    const accountId = randomUUID();
    const a = await seedAccount(admin, accountId);
    const itemId = randomUUID();
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'pr_opened', 7)", [itemId, a.accountId, a.repoId]);
    // What the spend check answers for the next starts: a denial reason, else the run is admitted.
    const denials: string[] = [];
    const target = {
      runtime: "production",
      admit: async () => (denials.length > 0 ? { admitted: false, reason: denials.shift()! } : { admitted: true }),
      cancel: async () => ({ settled_usd: 0, released_usd: 0 }),
      finalize: async () => {},
      dispatch: async () => ({ hookToken: "t" }),
      resume: async () => ({ hookToken: "t" }),
    } as unknown as ExecutionTarget;
    const registry = { sandbox: target } as ExecutionTargetRegistry;
    const seat = { repoId: a.repoId, product: "team", roleCard: "card", model: "haiku-4.5", capUsd: 5, spend: { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 5, estimateComputeUsd: 0.5, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 }, limits: { maxRunMs: 30 * 60_000, maxTurns: 100, maxModelCalls: 300, meteringSilenceMs: 15 * 60_000 }, timeoutMs: 40 * 60_000, maxExtensions: 3 };
    const real = createAdvanceModule(writerPool, {
      // The production starter: a key that already has a run answers with that run.
      starter: createRunStarter({ pool: writerPool, registry, follow: async () => {}, queued: "accept" }),
      resolveRunSeat: async () => ({ ok: true as const, seat }),
      startAdvance: async () => undefined,
      triage: null,
      registry,
      review: null,
    } as never);
    const scripts: Record<string, End[]> = {};
    const t = setup(a.repoId, itemId);
    const ids = { accountId: a.accountId, workItemId: itemId };
    const who = (w: { userId: string }) => ({ ...w, ...ids, haltEpoch: 0 });
    Object.assign(t.worker, {
      advanceStartRun: vi.fn(async (req: AdvanceRunRequest) => real.advanceStartRun({ ...req, ...ids })),
      advanceReviewRuns: vi.fn(async (w: { userId: string }, req: { headSha: string; rereview: number }) => real.advanceReviewRuns(who(w), req)),
      advanceRunOutcome: vi.fn(async (_acct: string, runId: string) => {
        const row = (await admin.query("SELECT role, status FROM agent_runs WHERE id = $1", [runId])).rows[0];
        if (row.status === "running") {
          const end = scripts[row.role]?.shift() ?? { envelope: { verdict: "pass", findings: [], summary: "fine" } };
          await writeRunStatus(writerPool, { accountId: a.accountId, runId, from: "running", to: end === "crash" ? "failed" : "succeeded" });
          if (end !== "crash") await admin.query("UPDATE agent_runs SET envelope = $2::jsonb WHERE id = $1", [runId, JSON.stringify(end.envelope)]);
        }
        return real.advanceRunOutcome(a.accountId, runId);
      }),
    });
    const decide = t.worker.advanceRecordRound.getMockImplementation()!;
    t.worker.advanceRecordRound.mockImplementation(async (w, input) => {
      const out = await decide(w, input);
      // What the worker's own round records when a reviewer keeps ending with nothing: the count of such ends starts again from here.
      if (out.decision === "reviewer_no_verdict") await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'escalated', 'reviewer_no_verdict', $3, 41, $4)", [a.accountId, itemId, H1, randomUUID()]);
      return out;
    });
    const press = async () => {
      await withTenant(appPool, a.accountId, a.userId, undefined, (c) => c.query("SELECT * FROM run_action_request('advance_work_item', $1, NULL, $2)", [itemId, "h".repeat(64)]));
      await admin.query("UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE target_id = $1 AND state <> 'done'", [itemId]);
    };
    const go = () => advanceWorkflow({ ...ids, userId: a.userId, actionId: randomUUID(), haltEpoch: 0 });
    const runs = async (role: string) => (await admin.query("SELECT a.status, k.idempotency_key AS key FROM agent_runs a JOIN agent_run_idempotency_keys k ON k.run_id = a.id WHERE a.work_item_id = $1 AND a.role = $2 ORDER BY a.created_at", [itemId, role])).rows as Array<{ status: string; key: string }>;
    const tails = async (role: string) => (await runs(role)).map((r) => `${r.key.slice(r.key.indexOf(role) + role.length)} ${r.status}`);
    const stage = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [itemId])).rows[0].stage as string;
    // The item's stage and whether it is held for the review are read from the database, as the worker reads them.
    const faked = t.worker.advanceLoadItem.getMockImplementation()!;
    t.worker.advanceLoadItem.mockImplementation(async () => {
      const now = await stage();
      return { ...(await faked()), stage: now, reviewHold: now === "needs_human" && (await withTenant(writerPool, a.accountId, (c) => readReviewHold(c, itemId))) };
    });
    const useRealRound = (gate: CiGate) => t.worker.advanceRecordRound.mockImplementation(async (_who, input) => recordRound(writerPool, registry, { ...input, ...ids, prNumber: 41, headSha: H1 } as never, gate) as never);
    return { scripts, denials, press, go, tails, stage, useRealRound, worker: t.worker };
  }

  it("after two runs that gave nothing, the press that follows an environment failure starts the reviewer again, each time up to 3", async () => {
    const t = await world();
    t.scripts["code-reviewer"] = ["crash", "crash"];
    await t.press();
    expect(await t.go()).toMatchObject({ detail: "reviewer_no_verdict" });
    t.scripts["code-reviewer"] = [{ envelope: ENVIRONMENT }];
    await t.press();
    expect(await t.go()).toEqual({ status: "needs_human", detail: "reviewer_environment" });
    for (let n = 0; n < 2; n++) {
      t.scripts["code-reviewer"] = [{ envelope: ENVIRONMENT }];
      const before = (await t.tails("code-reviewer")).length;
      await t.press();
      expect(await t.go()).toEqual({ status: "needs_human", detail: "reviewer_environment" });
      expect((await t.tails("code-reviewer")).length).toBe(before + 1);
    }
    // Three environment runs: another press starts nothing.
    const full = await t.tails("code-reviewer");
    await t.press();
    expect(await t.go()).toEqual({ status: "needs_human", detail: "reviewer_environment" });
    expect(await t.tails("code-reviewer")).toEqual(full);
    expect(await t.tails("acceptance-tester")).toEqual([" succeeded"]);
  });

  it("a round that another run of the workflow already has ends this one: no builder is started and the item does not move", async () => {
    const t = await world();
    t.worker.advanceRecordRound.mockResolvedValue({ decision: "fix_running", round: 2, recorded: [] } as never);
    await t.press();
    expect(await t.go()).toEqual({ status: "fix_refused", detail: "already_running" });
    expect(await t.tails("executor")).toEqual([]);
    expect(await t.stage()).toBe("pr_opened");
  });

  it("after runs the spend check refused, the press that follows an environment failure starts the reviewer again, and a pass then merges", async () => {
    const t = await world();
    // Both first starts and the code reviewer's next ask are refused: the workflow waits and asks a later attempt.
    t.denials.push("model_budget_exceeded", "model_budget_exceeded", "model_budget_exceeded");
    t.scripts["code-reviewer"] = [{ envelope: ENVIRONMENT }];
    await t.press();
    expect(await t.go()).toEqual({ status: "needs_human", detail: "reviewer_environment" });
    const first = await t.tails("code-reviewer");
    expect(first.filter((r) => r.endsWith("refused_spend")).length).toBeGreaterThan(0);
    await t.press();
    expect(await t.go()).toEqual({ status: "merged", detail: undefined });
    const after = await t.tails("code-reviewer");
    expect(after.length).toBe(first.length + 1);
    expect(after.at(-1)).toContain("succeeded");
  });

  it("unverifiable on a private copy stops for a person; Continue the review reads the checks again and the stored answers pass, with no reviewer run again", async () => {
    const t = await world();
    const UNVERIFIABLE = { verdict: "unverifiable", unverifiable: [{ criterion: "AC1: the footer shows the year", reason: "no browser here" }], findings: [], summary: "could not check" };
    t.scripts["acceptance-tester"] = [{ envelope: UNVERIFIABLE }];
    // The real round: its verdicts, its escalation and its stage moves. Only the CI reading is scripted.
    let reading: CiWaitReading = { state: "settled", reasons: [], allGreen: true, privateCopy: true };
    t.useRealRound({ read: async () => reading });
    await t.press();
    expect(await t.go()).toEqual({ status: "needs_human", detail: "reviewer_unverifiable" });
    expect(await t.stage()).toBe("needs_human");
    const before = await t.tails("acceptance-tester");
    reading = { state: "settled", reasons: [], allGreen: true, suitesRan: true };
    await t.press();
    expect(await t.go()).toEqual({ status: "merged", detail: undefined });
    expect(await t.stage()).toBe("review_passed");
    expect(await t.tails("acceptance-tester")).toEqual(before);
  });
});

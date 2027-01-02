import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdvanceFixRequest, AdvanceItem, AdvanceRoundInput, AdvanceRunOutcome, AdvanceRunRequest, AdvanceStartArgs, DecisionStepCode, Worker } from "@fx/worker";
import type { InstallationHttp, InstallationHttpRequest } from "@fx/github";
import { decideRound, maxFixRounds, reviewStep } from "@fx/pipeline";
import { noVerdictEndsBound } from "../lib/advanceReviewSteps";

/**
 * D#483 P3: the advance workflow's review phase over a fake worker and a fake GitHub that answers like the real one
 * (the pulls list filtered by head, the files list paged at 100). `sleep` only runs inside a real workflow execution, so
 * it is mocked: it counts the waits and returns at once.
 */
const world = vi.hoisted(() => ({ sleeps: 0 }));
vi.mock("workflow", () => ({
  sleep: vi.fn(async () => {
    world.sleeps += 1;
  }),
}));
vi.mock("workflow/api", () => ({ resumeHook: vi.fn(), start: vi.fn() }));

// D#519 MQ3-b-2b: the merge queue's two steps are scripted here (their bodies are tested in lib/mergeQueueWait.test.ts). By default nothing is queued,
// so every test below keeps the direct gate it always had.
const queue = vi.hoisted(() => ({ queued: false, looks: [{ state: "waiting" }] as Array<Record<string, unknown>>, enqueues: [] as unknown[], waits: 0 }));
// D#519 MQ4-e1-a: the two steps of a merge-conflict round for an item with no queue entry are scripted the same way (bodies: lib/mergeQueueWait.test.ts).
const conflict = vi.hoisted(() => ({ start: [{ state: "not_applicable" }] as Array<Record<string, unknown>>, looks: [{ state: "waiting" }] as Array<Record<string, unknown>>, starts: 0, reviewed: [] as unknown[], waits: 0, runner: [{ state: "not_applicable" }] as Array<Record<string, unknown>>, runnerStarts: 0, reroute: [{ state: "not_applicable" }] as Array<Record<string, unknown>>, reroutes: [] as string[], pins: [] as unknown[], orderReroute: [{ state: "not_applicable" }] as Array<Record<string, unknown>>, orderReroutes: 0 }));
vi.mock("../lib/mergeQueueWait", async (orig) => ({
  ...(await orig<typeof import("../lib/mergeQueueWait")>()),
  // The gate asked again for a round's merge commit: its CI rule (the round's first head's signals) is tested in lib/mergeQueueEntryless.test.ts; here it is the worker's gate.
  conflictGateBody: async (w: { advanceMergeGate(who: unknown, pr: number, signals?: string[]): Promise<unknown> }, who: unknown, pr: number) => w.advanceMergeGate(who, pr, ["conflict-gate-stub"]),
  conflictStartBody: async (_w: unknown, _who: unknown, expectedHead: unknown, reviewedHead?: unknown) => (conflict.starts++, conflict.pins.push(expectedHead), conflict.reviewed.push(reviewedHead), conflict.start.length > 1 ? conflict.start.shift()! : conflict.start[0]!),
  // D#519 MQ4-e2-b: the start from a runner_local order's stored verdict (body: lib/mergeQueueWait.test.ts).
  runnerConflictBody: async () => (conflict.runnerStarts++, conflict.runner.length > 1 ? conflict.runner.shift()! : conflict.runner[0]!),
  // D#483 S5-j2e: the start of the round an overlap or an out-of-order number is re-routed into (body: lib/mergeQueueWait.test.ts).
  // D#483 S5-j2e-RUNNER: the start from a runner_local order blocked for an overlap (body: lib/mergeQueueWait.test.ts).
  runnerOrderRerouteBody: async () => (conflict.orderReroutes++, conflict.orderReroute.length > 1 ? conflict.orderReroute.shift()! : conflict.orderReroute[0]!),
  rerouteStartBody: async (_w: unknown, _who: unknown, kind: string, expectedHead: unknown) => (conflict.reroutes.push(kind), conflict.pins.push(expectedHead), conflict.reroute.length > 1 ? conflict.reroute.shift()! : conflict.reroute[0]!),
  conflictWaitBody: async () => (conflict.waits++, conflict.looks.length > 1 ? conflict.looks.shift()! : conflict.looks[0]!),
  enqueueBody: async (_w: unknown, _who: unknown, input: unknown) => (queue.enqueues.push(input), { queued: queue.queued }),
  waitBody: async () => (queue.waits++, queue.looks.length > 1 ? queue.looks.shift()! : queue.looks[0]!),
}));

import { setWorkerWiringForTests } from "../lib/worker";
import { setInstallationHttpForTests } from "../lib/github/installationHttp";
import { setIssueReaderForTests } from "../lib/github/issueRead";
import { workItemAdvanceWorkflow } from "./workItemAdvance";
import { BUILD_TIERS, CI_TIERS, REVIEW_TIERS, pollsFor } from "./pollTiers.testkit";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ITEM = "22222222-2222-4222-8222-222222222222";
const REPO = "33333333-3333-4333-8333-333333333333";
const ARGS: AdvanceStartArgs = { accountId: ACCOUNT, userId: "55555555-5555-4555-8555-555555555555", workItemId: ITEM, actionId: "44444444-4444-4444-8444-444444444444", haltEpoch: 0 };
const WHO = { accountId: ACCOUNT, userId: ARGS.userId, workItemId: ITEM, haltEpoch: 0 };
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const H3 = "c".repeat(40);
const AT_PR: AdvanceItem = { stage: "pr_opened", provenance: "internal", repoId: REPO, ghNumber: 7, branch: "fx/issue-7", ghOwner: "acme", ghName: "widgets", hasDiscussion: true, kind: "feature", hasSpec: true, specVersion: 3, executorRunId: null, executionMode: "sandbox", recordedPr: null };

interface PrFile {
  filename: string;
  patch?: string;
  changes?: number;
}

interface World {
  /** The head GitHub reports for the PR now; `heads` is consumed one per read after the first. */
  head: string;
  /** Files of the pull request. */
  files: PrFile[];
  /** The stored file list of the Spec version under review. */
  acceptanceFiles?: unknown;
  /** The pull request's commit messages. */
  commits?: string[];
  /** The pull request lookups that answer nothing. */
  noPr?: boolean;
  /** What the worker's run listing reports as STORED no-verdict ends, per role (the re-run bound's count; absent: none). */
  storedNoVerdict?: Record<string, number>;
  /** GitHub answers the pull request lookup with a server error. */
  githubDown?: boolean;
  tier: string;
  debaterEnabled: boolean;
  /** (role) -> the verdict the reviewer run ends with. A function of the head the run is for. */
  verdict: (role: string, head: string, step: string) => { status?: string; envelope?: Record<string, unknown> | null; done?: boolean; failureReason?: string };
  /** The decision the worker's round returns, per call. */
  rounds: Array<{ decision: string; round?: number; nextRound?: number | null; ciReasons?: string[]; ciMissing?: string[]; ciRunning?: string[]; ciFailed?: string[]; reason?: string }>;
  /** The fix start. */
  fix: { ok: boolean; reason?: string };
  /** What the fix run does to the head when it ends. */
  fixPushes: string | null;
  /** The head `fixPushes` names is only a merge of the base branch into the earlier head (the platform's, before the round). */
  baseMergeOnly?: boolean;
  /** With `baseMergeOnly`: the head each new head is a merge of the base onto. Without an entry it is the first head. */
  parentOf?: Map<string, string>;
  fixOutcome: AdvanceRunOutcome;
  gates: Array<{ outcome: string; reasons?: string[]; status?: string; headSha?: string }>;
  /** D#6 PUBLIC-MERGE PR2b: where the item's merge order stands at each look (the last one repeats). Absent: no order. */
  orders?: Array<{ state: string; code: string | null; gateRecorded?: boolean }>;
  refuseStart: Set<string>;
  /** The worker's reason for a refused reviewer start; "no_model" when absent. */
  refuseReason?: string;
  /** Per role, overriding `refuseReason` for that role. */
  refuseReasons?: Record<string, string>;
  pinned: number;
  loadReview: { ok: boolean; reason?: string; specVersion?: number };
  /** `runner_local`: the repository's agents run on a runner; `recorded` is what its run's `done` recorded (null: nothing). */
  mode?: "runner_local" | "runner_verified" | "sandbox";
  recorded?: { number: number; branch: string } | null;
  /** A held part started again because what it waited for has merged, and the worker's answers to the closing check, in order (the last one repeats). */
  partLook?: Array<"updated" | "look" | "none" | "review" | "held" | "unsynced" | "unanswered">;
  /** D#598 P7c: the worker's answer to "is this head only a merge of the base branch?", per call (the last one repeats). Default: a full review. */
  mergeOnly?: Array<{ decision: string; reason?: string; ciReasons?: string[]; ciMissing?: string[] }>;
  /** D#6 R5b-2a: the worker's answer to "may the reviewers start?", per call (1-based). It may change the world (a push, a mode change) as the real check's wait would. */
  /** What the decision step answers after a succeeded fix round (D#7 DP4b-2); `none` when absent. */
  decision?: DecisionStepCode;
  verifiedGate?: (call: number, input: { prNumber: number; headSha: string; seenHead: string | null }) => { state: string; waitMs?: number; executionMode?: string; reason?: string };
  /** The worker lists the reviewer runs of a head as the real one does (newest per role, the highest attempt per role); absent: it has no listing. */
  listRuns?: boolean;
  /** The round is decided by the real rule (decideRound), not scripted. */
  realDecide?: boolean;
  /** A person's Request changes waits for its fix round (the review load says so), and the fix rounds already started. */
  personRequest?: boolean;
  /** D#598 P1g-3a-2: a person answered the request of a refused update (the review load says so). */
  branchAnswer?: boolean;
  fixRoundsStarted?: number;
  /** The review load says the automatic round after a refused first publish is due. */
  scanFix?: boolean;
  /** The review load says a publish refused for a moved main owes its merge round. */
  baseFix?: boolean;
  /** D#483 S5-b2a part 2: the fix-round gate's answer, per call (the input is what the workflow passes). Absent: the item is not gated. */
  fixGate?: (input: { personFiled: boolean }) => { proceed: boolean; how?: string; announce?: boolean; reason?: string; blockedBy?: string | null };
}

function fresh(over: Partial<World> = {}): World {
  return {
    head: H1,
    files: [{ filename: "src/ui/button.tsx", patch: "@@ -1 +1 @@\n+export const x = 1;", changes: 1 }],
    acceptanceFiles: ["*", "src/**", "docs/**", "packages/**"],
    tier: "feature",
    debaterEnabled: false,
    verdict: () => ({ status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } }),
    rounds: [{ decision: "all_passed", round: 0 }],
    fix: { ok: true },
    fixPushes: H2,
    fixOutcome: { status: "succeeded", done: true, envelope: { summary: "fixed" } },
    gates: [{ outcome: "merged", reasons: [], status: "posted" }],
    refuseStart: new Set(),
    pinned: 3,
    loadReview: { ok: true },
    ...over,
  };
}

function setup(w: World, item: AdvanceItem = AT_PR) {
  const runs = new Map<string, { role: string; head: string; step: string }>();
  const started: AdvanceRunRequest[] = [];
  const keyed: Array<{ step: string; runId: string }> = [];
  const rounds = [...w.rounds];
  const gates = [...w.gates];
  const orders = [...(w.orders ?? [{ state: "none", code: null }])];
  let n = 0;
  let gateCalls = 0;
  const worker = {
    advanceLoadItem: vi.fn(async () => item),
    advanceLoadReview: vi.fn(async () =>
      w.loadReview.ok
        ? { ok: true as const, ctx: { workItemId: ITEM, stage: "pr_opened", repoId: REPO, owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", tier: w.tier, specVersion: w.loadReview.specVersion ?? w.pinned, acceptanceFiles: w.acceptanceFiles, debaterEnabled: w.debaterEnabled, executionMode: w.mode ?? "sandbox", recordedPr: w.recorded ?? null, fixRoundsStarted: w.fixRoundsStarted ?? 0, ...(w.personRequest ? { personRequestPending: true } : {}), ...(w.branchAnswer ? { branchAnswerPending: true } : {}), ...(w.scanFix ? { scanFixPending: true } : {}), ...(w.baseFix ? { baseFixPending: true } : {}), ...(w.partLook ? { child: true as const, partLookPending: true } : {}) } }
        : { ok: false as const, reason: w.loadReview.reason ?? "no_spec" },
    ),
    advanceLoadSpecText: vi.fn(async (_who: unknown, v: number) => (v === w.pinned ? { version: v, body: "SPEC BODY: the footer shows the year." } : null)),
    advanceStartRun: vi.fn(async (req: AdvanceRunRequest) => {
      started.push(req);
      if (w.refuseStart.has(req.role)) return { ok: false as const, reason: w.refuseReasons?.[req.role] ?? w.refuseReason ?? "no_model" };
      const id = `run-${++n}-${req.role}`;
      runs.set(id, { role: req.role, head: req.headSha ?? "", step: req.step });
      keyed.push({ step: req.step, runId: id });
      return { ok: true as const, runId: id };
    }),
    advanceRunOutcome: vi.fn(async (_acct: string, runId: string): Promise<AdvanceRunOutcome> => {
      if (runId.startsWith("fix-")) return w.fixOutcome;
      const r = runs.get(runId);
      if (!r) return { status: "missing", done: true, envelope: null };
      const v = w.verdict(r.role, r.head, r.step);
      return { status: v.status ?? "succeeded", done: v.done ?? true, envelope: v.envelope === undefined ? { verdict: "pass", findings: [], summary: "fine" } : v.envelope, ...(v.failureReason ? { failureReason: v.failureReason } : {}) };
    }),
    advanceRecordRound: vi.fn(async (_who: unknown, input: Omit<AdvanceRoundInput, "accountId" | "workItemId">) => {
      const r = w.realDecide ? { decision: decideRound({ requiredRoles: input.requiredRoles as never, verdicts: input.verdicts as never, fixRoundsStarted: 0 }) as string } : rounds.length > 1 ? rounds.shift()! : rounds[0]!;
      return { decision: r.decision, round: r.round ?? 0, ...((r as { reason?: string }).reason ? { reason: (r as { reason?: string }).reason } : {}), ...(r.ciReasons ? { ciReasons: r.ciReasons } : {}), ...(r.ciMissing ? { ciMissing: r.ciMissing } : {}), ...(r.ciRunning ? { ciRunning: r.ciRunning } : {}), ...(r.ciFailed ? { ciFailed: r.ciFailed } : {}), ...((r as { ended?: string }).ended ? { ended: (r as { ended?: string }).ended } : {}), ...(r.nextRound !== null ? { nextRound: r.nextRound ?? (r.round ?? 0) + 1 } : {}), recorded: input.verdicts.map((v) => ({ role: v.role, runId: v.runId, verdict: v.verdict, outcome: "passed" })) };
    }),
    advanceRecordMergeOnly: vi.fn(async (_who: unknown, _input: { headSha: string; prNumber: number; baseRef: string; requiredRoles: string[] }) => {
      const list = w.mergeOnly ?? [{ decision: "full_review", reason: "no_prior_review" }];
      return list.length > 1 ? list.shift()! : list[0]!;
    }),
    advanceClosingCheck: vi.fn(async () => {
      const list = w.partLook ?? ["none"];
      const out = list.length > 1 ? list.shift()! : list[0]!;
      if (out === "updated") w.head = H2;
      return out;
    }),
    advanceStartFix: vi.fn(async (_who: unknown, req: AdvanceFixRequest) => {
      if (!w.fix.ok) return { ok: false as const, reason: w.fix.reason ?? "already_running" };
      if (w.fixPushes) w.head = w.fixPushes;
      return { ok: true as const, runId: `fix-${req.round}` };
    }),
    advanceMergeGate: vi.fn(async () => (gates.length > 1 ? gates.shift()! : gates[0]!)),
    advanceMergeOrder: vi.fn(async () => (orders.length > 1 ? orders.shift()! : orders[0]!)),
    advanceRecordEvent: vi.fn(async (_who: unknown, _e: { kind: string; code?: string; reasons?: string[]; headSha?: string; prNumber?: number; runId?: string }) => ({ recorded: true })),
    advanceStartGate: vi.fn(async (..._args: unknown[]) => ({ proceed: true as const, how: "person_receipt" })),
    advanceFixGate: vi.fn(async (_who: unknown, input: { personFiled: boolean }) => (w.fixGate ? w.fixGate(input) : { proceed: true as const, how: "not_gated", announce: false })),
    advanceCancel: vi.fn(async () => undefined),
    advanceHaltUnpublished: vi.fn(async () => ({ halted: true })),
    advanceVerifiedReviewGate: vi.fn(async (_who: unknown, input: { prNumber: number; headSha: string; seenHead: string | null }) => (w.verifiedGate ? w.verifiedGate(++gateCalls, input) : { state: "dispatch" })),
    advanceBuild: vi.fn(),
    advanceBuildFailed: vi.fn(async () => ({ status: "recorded", stage: "needs_human" })),
    advanceDecision: vi.fn(async (): Promise<DecisionStepCode> => w.decision ?? "none"),
    advanceRecordFollowUps: vi.fn(async () => undefined),
    advancePrFound: vi.fn(async () => ({ status: "recorded", stage: "pr_opened" })),
    ...(w.listRuns
      ? {
          advanceReviewRuns: vi.fn(async (_who: unknown, req: { headSha: string; rereview: number }) => {
            const newest = new Map<string, { role: string; runId: string; attempt: number; noVerdictEnds: number }>();
            for (const k of [...keyed].reverse()) {
              const m = /^review:([0-9a-f]{40}):([a-z-]+)(?::rr(\d+))?(?::s(\d+))?$/.exec(k.step);
              if (!m || m[1] !== req.headSha || Number(m[3] ?? 0) !== req.rereview) continue;
              const prev = newest.get(m[2]!);
              newest.set(m[2]!, { role: m[2]!, runId: prev?.runId ?? k.runId, attempt: Math.max(prev?.attempt ?? 0, Number(m[4] ?? 0)), noVerdictEnds: w.storedNoVerdict?.[m[2]!] ?? 0 });
            }
            return [...newest.values()];
          }),
        }
      : {}),
  };
  setWorkerWiringForTests({ provider: () => ({}) as never, createWorker: async () => worker as unknown as Worker });

  const requests: InstallationHttpRequest[] = [];
  const http: InstallationHttp = {
    async request(req) {
      requests.push(req);
      const base = `/repos/acme/widgets`;
      if (req.method === "GET" && req.path === `${base}/pulls`) {
        if (w.githubDown) return { status: 502, body: { message: "Bad Gateway" } };
        if (w.noPr) return { status: 200, body: [] };
        // The branch asked for: `fx/issue-7` for a sandbox build, the recorded run branch for a runner run (the list call, A3).
        const asked = String(req.query?.head ?? "acme:fx/issue-7").split(":")[1]!;
        return { status: 200, body: [{ number: 41, state: "open", head: { sha: w.head, ref: asked, repo: { full_name: "acme/widgets" } }, base: { ref: "main" } }] };
      }
      // A runner repo's changed files come from the fixed PullRequestFiles document: paths and change types, never a patch.
      if (req.method === "POST" && req.path === "/graphql") {
        const nodes = w.files.map((f) => ({ path: f.filename, changeType: "MODIFIED" }));
        return { status: 200, body: { data: { repository: { pullRequest: { files: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } } };
      }
      // A runner run's pull request is read by its recorded number; its head is the recorded run branch.
      if (req.method === "GET" && req.path === `${base}/pulls/41`) {
        if (w.githubDown) return { status: 502, body: { message: "Bad Gateway" } };
        if (w.noPr) return { status: 404, body: { message: "Not Found" } };
        return { status: 200, body: { number: 41, state: "open", head: { sha: w.head, ref: w.recorded?.branch ?? "fx/issue-7", repo: { full_name: "acme/widgets" } }, base: { ref: "main" } } };
      }
      if (req.method === "GET" && req.path === `${base}/pulls/41/files`) {
        const per = Number(req.query?.per_page ?? 30);
        const page = Number(req.query?.page ?? 1);
        return { status: 200, body: w.files.slice((page - 1) * per, page * per) };
      }
      if (req.method === "GET" && req.path === `${base}/pulls/41/commits`) return { status: 200, body: (w.commits ?? []).map((message) => ({ commit: { message } })) };
      // The reads that decide whether a new head is only a merge of the base (readMergeOnly): a commit, two compares of counts, four trees.
      if (w.baseMergeOnly === true && req.method === "GET" && req.path.startsWith(`${base}/git/commits/`)) return { status: 200, body: { parents: [{ sha: w.parentOf?.get(req.path.slice(`${base}/git/commits/`.length)) ?? H1 }, { sha: "b".repeat(40) }], tree: { sha: "c".repeat(40) } } };
      if (w.baseMergeOnly === true && req.method === "GET" && req.path.startsWith(`${base}/compare/`)) return { status: 200, body: { status: "ahead", ahead_by: 1, total_commits: 1, merge_base_commit: { sha: "d".repeat(40) } } };
      if (w.baseMergeOnly === true && req.method === "GET" && req.path.startsWith(`${base}/git/trees/`)) return { status: 200, body: { truncated: false, tree: [] } };
      return { status: 404, body: { message: "Not Found" } };
    },
  };
  setInstallationHttpForTests(async () => http);
  // The review reads no issue; a reader is set only so the load step does not build the production one.
  setIssueReaderForTests(async () => ({ status: "missing" }));
  return { worker, started, requests };
}

let logs: Array<Record<string, unknown>>;
beforeEach(() => {
  world.sleeps = 0;
  Object.assign(queue, { queued: false, looks: [{ state: "waiting" }], enqueues: [], waits: 0 });
  Object.assign(conflict, { orderReroute: [{ state: "not_applicable" }], orderReroutes: 0, start: [{ state: "not_applicable" }], looks: [{ state: "waiting" }], starts: 0, reviewed: [], waits: 0, runner: [{ state: "not_applicable" }], runnerStarts: 0, reroute: [{ state: "not_applicable" }], reroutes: [], pins: [] });
  logs = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => void logs.push(JSON.parse(String(line))));
});
afterEach(() => {
  vi.restoreAllMocks();
  setWorkerWiringForTests();
  setInstallationHttpForTests();
  setIssueReaderForTests();
});
const events = () => logs.map((l) => l.event);
const rolesOf = (started: AdvanceRunRequest[]) => started.map((s) => s.role);

describe("reviews on the pull request's exact head", () => {
  it("starts code review and acceptance test on the head, each keyed by head and role, with the Spec in the prompt and the envelope last", async () => {
    const w = fresh();
    const t = setup(w);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "merged", detail: undefined });
    expect(rolesOf(t.started).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    for (const req of t.started) {
      expect(req.step).toBe(`review:${H1}:${req.role}`);
      expect(req.headSha).toBe(H1);
      expect(req.clone).toBe(true);
      expect(req.prompt).toContain("SPEC BODY: the footer shows the year.");
      expect(req.prompt).toContain(`review exactly commit ${H1}`);
      expect(req.prompt.trimEnd().endsWith("<!-- /AGENT_OUTPUT -->")).toBe(true);
    }
    // Every verdict of the head went to the worker in ONE record call.
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(1);
    const input = t.worker.advanceRecordRound.mock.calls[0]![1];
    expect(input.headSha).toBe(H1);
    expect(input.prNumber).toBe(41);
    expect(input.requiredRoles.sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    expect(input.verdicts.map((v) => v.verdict)).toEqual(["pass", "pass"]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledWith(WHO, 41);
    expect(events()).toContain("advance.reviewed");
  });

  it("finds the open pull request for fx/issue-<n> by head and reads its files, with a read-only client", async () => {
    const t = setup(fresh());
    await workItemAdvanceWorkflow(ARGS);
    const list = t.requests.find((r) => r.path === "/repos/acme/widgets/pulls")!;
    expect(list.query).toMatchObject({ state: "open", head: "acme:fx/issue-7" });
    expect(t.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("a replay or a second press reuses the reviewer runs: the same keys are asked for again, never new ones", async () => {
    const t = setup(fresh());
    await workItemAdvanceWorkflow(ARGS);
    const first = t.started.map((s) => s.step);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.started.slice(first.length).map((s) => s.step)).toEqual(first);
  });

  // D#599 PL-2 (AC4): a reviewer run queued on a side the item has left ends cancelled placement_changed; the same review step starts again and its verdict comes from the new run.
  it("a reviewer run cancelled because its item moved to the other side is started again (same step), and the verdict is the new run's", async () => {
    let t: ReturnType<typeof setup> | null = null;
    const w = fresh({
      verdict: (role) =>
        role === "code-reviewer" && t!.started.filter((r) => r.role === "code-reviewer").length < 2
          ? { status: "cancelled", envelope: null, failureReason: "placement_changed" }
          : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } },
    });
    t = setup(w);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    const code = t.started.filter((r) => r.role === "code-reviewer");
    expect(code).toHaveLength(2);
    expect(code[1]!.step).toBe(code[0]!.step);
    expect(events()).toContain("advance.review_restarted");
    expect(t.started.filter((r) => r.role === "acceptance-tester")).toHaveLength(1);
  });

  it("waits durably for a reviewer that is still going", async () => {
    let polls = 0;
    const w = fresh({ verdict: (role) => (role === "code-reviewer" && polls++ < 3 ? { status: "running", done: false, envelope: null } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "" } }) });
    setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(world.sleeps).toBe(3);
  });

  it("a reviewer that never ends is cancelled after 45 minutes and has no verdict: never a pass, and never a reviewer_fail either", async () => {
    const w = fresh({ verdict: (role) => (role === "code-reviewer" ? { status: "running", done: false, envelope: null } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "" } }), realDecide: true });
    const t = setup(w);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(world.sleeps).toBe(pollsFor(REVIEW_TIERS, 45 * 60_000));
    expect(t.worker.advanceCancel).toHaveBeenCalledWith(WHO, expect.stringContaining("code-reviewer"));
    const input = t.worker.advanceRecordRound.mock.calls[0]![1];
    expect(input.verdicts.find((v) => v.role === "code-reviewer")).toMatchObject({ verdict: "fail", noVerdict: true, endCode: "wait_timeout" });
    // This worker lists no runs, so no safe re-run key is known: the round goes straight to a person.
    expect(out).toEqual({ status: "needs_human", detail: "reviewer_no_verdict" });
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  describe("a review that runs long: its own run limit, one continuation, no third run", () => {
    const PASS = { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "" } };
    const MIN = 60_000;
    const running = (alive: { ageMs: number; idleMs: number; limitMs: number }) => ({ status: "running", done: false, envelope: null, alive });
    /** The code reviewer's answers, one per look (the last repeats), by run id; every other run passes. */
    function reviews(t: ReturnType<typeof setup>, byRun: (runId: string, look: number) => Record<string, unknown> | undefined): void {
      const looks = new Map<string, number>();
      t.worker.advanceRunOutcome.mockImplementation(async (_a: string, runId: string) => {
        const look = looks.get(runId) ?? 0;
        looks.set(runId, look + 1);
        return (byRun(runId, look) ?? { ...PASS, done: true }) as never;
      });
    }
    const code = (t: ReturnType<typeof setup>) => t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.find((v) => v.role === "code-reviewer");
    const CUT = { status: "timed_out", done: true, envelope: { verdict: "checkpoint", note: { findings: [], open: ["x"], checked: ["y"] } } };
    const CHILD = "99999999-9999-4999-8999-999999999999";
    function withContinuation(t: ReturnType<typeof setup>, out: Record<string, unknown> = { code: "continued", runId: CHILD, parkedAs: null }) {
      const advanceContinue = vi.fn(async (..._args: unknown[]) => out);
      (t.worker as Record<string, unknown>).advanceContinue = advanceContinue;
      return advanceContinue;
    }

    it("is waited for past the driver's 45 minutes while it is at work and inside its own limit", async () => {
      const t = setup(fresh());
      const late = pollsFor(REVIEW_TIERS, 45 * MIN) + 5;
      reviews(t, (id, look) => (id.includes("code-reviewer") && look < late ? running({ ageMs: 50 * MIN, idleMs: MIN, limitMs: 90 * MIN }) : undefined));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
      expect(t.worker.advanceCancel).not.toHaveBeenCalled();
    });

    it.each([
      ["has said nothing for a while", { ageMs: 50 * MIN, idleMs: 20 * MIN, limitMs: 90 * MIN }],
      ["is past its own limit and the margin", { ageMs: 101 * MIN, idleMs: MIN, limitMs: 90 * MIN }],
    ])("is given up on as early as before when it %s", async (_name, alive) => {
      const t = setup(fresh({ realDecide: true }));
      reviews(t, (id) => (id.includes("code-reviewer") ? running(alive) : undefined));
      await workItemAdvanceWorkflow(ARGS);
      expect(world.sleeps).toBe(pollsFor(REVIEW_TIERS, 45 * MIN));
      expect(t.worker.advanceCancel).toHaveBeenCalledTimes(1);
    });

    it("that ends at its warning with open checks is continued once, and the second run's verdict is the one recorded", async () => {
      const t = setup(fresh());
      const cont = withContinuation(t);
      reviews(t, (id) => (id.includes("code-reviewer") ? CUT : undefined));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
      expect(cont).toHaveBeenCalledTimes(1);
      expect(code(t)).toMatchObject({ runId: CHILD, verdict: "pass" });
    });

    it("whose second run runs out too gets no third: a person, by time_limit", async () => {
      const t = setup(fresh({ realDecide: true, listRuns: true }));
      const cont = withContinuation(t);
      reviews(t, (id) => (id.includes("code-reviewer") || id === CHILD ? CUT : undefined));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_no_verdict" });
      expect(cont).toHaveBeenCalledTimes(1);
      expect(t.started.filter((s) => s.role === "code-reviewer")).toHaveLength(1);
      expect(code(t)).toMatchObject({ noVerdict: true, endCode: "time_limit" });
    });

    it("whose note cannot be continued goes to a person and is not replaced by a run that would not see it", async () => {
      const t = setup(fresh({ realDecide: true, listRuns: true }));
      withContinuation(t, { code: "today", runId: null, parkedAs: null });
      reviews(t, (id) => (id.includes("code-reviewer") ? CUT : undefined));
      await workItemAdvanceWorkflow(ARGS);
      expect(t.started.filter((s) => s.role === "code-reviewer")).toHaveLength(1);
      expect(code(t)).toMatchObject({ noVerdict: true, endCode: "time_limit" });
    });

    /** The code reviewer's first run leaves a note; the next `failures` reads of the pull request then fail. */
    function noteThenFailedReads(failures: number) {
      const w = fresh({ realDecide: true, listRuns: true });
      const t = setup(w);
      const cont = withContinuation(t);
      const head = w.head;
      let left = 0;
      Object.defineProperty(w, "head", { configurable: true, get: () => { if (left > 0) { left--; throw new Error("github blip"); } return head; }, set: () => {} });
      reviews(t, (id) => {
        if (!id.includes("code-reviewer") || t.started.filter((s) => s.role === "code-reviewer").length !== 1 || id === CHILD) return undefined;
        left = failures;
        return CUT;
      });
      return { t, cont };
    }

    it("whose head read fails once is read again and continued from the note, never restarted without it", async () => {
      const { t, cont } = noteThenFailedReads(1);
      await workItemAdvanceWorkflow(ARGS);
      expect(cont).toHaveBeenCalledTimes(1);
      expect(t.started.filter((s) => s.role === "code-reviewer")).toHaveLength(1);
    });

    it("whose head cannot be read goes to a person with its note: no run starts without it", async () => {
      const { t, cont } = noteThenFailedReads(50);
      await workItemAdvanceWorkflow(ARGS);
      expect(cont).not.toHaveBeenCalled();
      expect(t.started.filter((s) => s.role === "code-reviewer")).toHaveLength(1);
      expect(code(t)).toMatchObject({ noVerdict: true, endCode: "time_limit" });
    });

    it("that the run itself says is the last one is not continued, also by a driver that did not start it", async () => {
      const t = setup(fresh({ realDecide: true, listRuns: true }));
      const cont = withContinuation(t);
      reviews(t, (id) => (id.includes("code-reviewer") ? { ...CUT, lastRun: true } : undefined));
      await workItemAdvanceWorkflow(ARGS);
      expect(cont).not.toHaveBeenCalled();
      expect(t.started.filter((s) => s.role === "code-reviewer")).toHaveLength(1);
    });

    it("on a runner is continued as any seat is, more than once", async () => {
      const t = setup(fresh({ realDecide: true, mode: "runner_local", recorded: { number: 41, branch: "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1" } }), { ...AT_PR, executionMode: "runner_local" });
      const chain: string[] = [];
      const cont = vi.fn(async () => {
        chain.push(`99999999-9999-4999-8999-99999999999${chain.length + 1}`);
        return { code: "continued", runId: chain.at(-1)!, parkedAs: null };
      });
      (t.worker as unknown as { advanceContinue: unknown }).advanceContinue = cont;
      reviews(t, (id) => (id.includes("code-reviewer") || id.endsWith("1") && id.startsWith("9999") ? { status: "timed_out", done: true, envelope: null } : undefined));
      await workItemAdvanceWorkflow(ARGS);
      expect(cont.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it("whose pull request moved on is not continued from the old note", async () => {
      const w = fresh({ realDecide: true });
      const t = setup(w);
      const cont = withContinuation(t);
      reviews(t, (id) => {
        if (!id.includes("code-reviewer")) return undefined;
        w.head = H2;
        return CUT;
      });
      await workItemAdvanceWorkflow(ARGS);
      expect(cont).not.toHaveBeenCalled();
    });
  });

  // D#598 P7d: a reviewer that could not run the tests says so with the JSON boolean true; the item stops for a person, no fix round starts.
  it("a reviewer that could not run the tests is sent as an environment failure, and the item stops with no fix round and no merge", async () => {
    const w = fresh({
      verdict: (role) => ({ status: "succeeded", envelope: { verdict: role === "acceptance-tester" ? "fail" : "needs-fix", findings: [], summary: "pnpm: command not found", ...(role === "acceptance-tester" ? { environment_failure: true } : {}) } }),
      rounds: [{ decision: "environment_failure" }],
    });
    const t = setup(w);
    const out = await workItemAdvanceWorkflow(ARGS);
    const byRole = Object.fromEntries(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.map((v) => [v.role, v.environmentFailure]));
    expect(byRole).toEqual({ "code-reviewer": undefined, "acceptance-tester": true });
    expect(out).toEqual({ status: "needs_human", detail: "reviewer_environment" });
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  // A reviewer that could not verify criteria where it ran says so with its own verdict word and a list: the item stops for a person, no fix round starts.
  const UNVERIFIABLE_LIST = [{ criterion: "AC4: the sandbox check refuses a missing binary", reason: "nested bwrap cannot create namespaces here, so the test is skipped" }];
  it("a reviewer that could not verify criteria is sent as unverifiable, and the item stops for a person with NO fix round and no merge", async () => {
    const w = fresh({
      verdict: (role) => (role === "acceptance-tester" ? { status: "succeeded", envelope: { verdict: "unverifiable", findings: [], summary: "4 of 5 verified", unverifiable: UNVERIFIABLE_LIST } } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "" } }),
      rounds: [{ decision: "unverifiable" }],
    });
    const t = setup(w);
    const out = await workItemAdvanceWorkflow(ARGS);
    const sent = t.worker.advanceRecordRound.mock.calls[0]![1].verdicts;
    expect(sent.find((v) => v.role === "acceptance-tester")).toMatchObject({ verdict: "fail", unverifiable: true });
    expect(sent.find((v) => v.role === "code-reviewer")!.unverifiable).toBeUndefined();
    expect(out).toEqual({ status: "needs_human", detail: "reviewer_unverifiable" });
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("merged by a person while the review ran: the workflow ends as merged, with no fix round and no merge gate", async () => {
    const w = fresh({
      verdict: () => ({ status: "succeeded", envelope: { verdict: "needs-fix", findings: ["a.ts:1 - wrong"], summary: "" } }),
      rounds: [{ decision: "item_ended", ended: "merged" } as { decision: string }],
    });
    const t = setup(w);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(1);
  });

  it("an unverifiable acceptance tester beside a needs-fix: the fix round goes ahead and carries only the reviewer that asked for changes", async () => {
    const w = fresh({
      verdict: (role) => (role === "acceptance-tester" ? { status: "succeeded", envelope: { verdict: "unverifiable", findings: [], summary: "", unverifiable: UNVERIFIABLE_LIST } } : { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["a.ts:1 - wrong"], summary: "" } }),
      rounds: [{ decision: "fix", nextRound: 1 }],
    });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceStartFix).toHaveBeenCalled();
    const req = t.worker.advanceStartFix.mock.calls[0]![1];
    expect(req.failingRunId).toMatch(/code-reviewer/);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.find((v) => v.role === "acceptance-tester")).toMatchObject({ unverifiable: true });
  });

  it.each([["a list under another word", { verdict: "needs-fix", findings: [], summary: "", unverifiable: UNVERIFIABLE_LIST }], ["a wrong-case word", { verdict: "Unverifiable", unverifiable: UNVERIFIABLE_LIST }]])("%s is not sent as unverifiable", async (_n, envelope) => {
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope }), rounds: [{ decision: "reviewer_fail" }] });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.every((v) => v.unverifiable === undefined)).toBe(true);
  });

  it("the word without a list is still sent as unverifiable, so it goes to a person and not to a fix round", async () => {
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope: { verdict: "unverifiable", findings: [], summary: "" } }), rounds: [{ decision: "unverifiable" }] });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.every((v) => v.unverifiable === true)).toBe(true);
  });

  it.each(["true", 1, "yes", { a: 1 }])("an environment_failure that is not the JSON boolean true (%j) is not sent", async (flag) => {
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope: { verdict: "fail", findings: [], summary: "", environment_failure: flag } }), rounds: [{ decision: "reviewer_fail" }] });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.every((v) => v.environmentFailure === undefined)).toBe(true);
  });
});

describe("D#6 R5b-2a: a cloud-verified pull request is reviewed after its quiet period, on the customer's key", () => {
  const RUN_BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
  const recorded = { number: 41, branch: RUN_BRANCH };
  const verified = (over: Partial<World> = {}) => fresh({ mode: "runner_verified", recorded, ...over });

  it("waits out the quiet period, reads the head again, and reviews the head it finds then, in the sandbox's prompt (not the runner's)", async () => {
    const asked: Array<{ headSha: string; seenHead: string | null }> = [];
    const w = verified({
      verifiedGate: (call, input) => {
        asked.push({ headSha: input.headSha, seenHead: input.seenHead });
        if (call === 1) return { state: "wait", waitMs: 600_000 };
        if (call === 2) {
          // A person pushed while the driver slept: the next read finds a new head, and the period starts over.
          w.head = H2;
          return { state: "wait", waitMs: 600_000 };
        }
        return { state: "dispatch" };
      },
    });
    const t = setup(w);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "merged", detail: undefined });
    expect(world.sleeps).toBe(2);
    // The check sees the head it read and the one it saw before; the third check is for the new head, and the reviewers start on it.
    expect(asked).toEqual([{ headSha: H1, seenHead: null }, { headSha: H1, seenHead: H1 }, { headSha: H2, seenHead: H1 }]);
    expect(t.started.length).toBeGreaterThan(0);
    for (const req of t.started) {
      expect(req.headSha).toBe(H2);
      expect(req.step).toBe(`review:${H2}:${req.role}`);
      expect(req.expectedExecutionMode).toBe("runner_verified");
      expect(req.prompt).not.toContain("detached HEAD");
    }
    expect(t.worker.advanceMergeGate).toHaveBeenCalledWith(WHO, 41);
  });

  it("no usable key: nothing is started, the gate records review_key_missing against the head, and the merge gate is never asked", async () => {
    const t = setup(verified({ verifiedGate: () => ({ state: "key_missing" }) }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "needs_human", detail: "review_key_missing" });
    expect(t.started).toEqual([]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "review_key_missing", headSha: H1, prNumber: 41 }));
  });

  it.each([["round_cap", "review_round_cap"], ["compute_cap", "review_compute_cap"]] as const)("%s: nothing is started, the gate outcome is ready_human_merges with %s, and the merge gate is never asked", async (state, code) => {
    const t = setup(verified({ verifiedGate: () => ({ state }) }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "ready_human_merges", detail: code });
    expect(t.started).toEqual([]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "merge_gate", code: "ready_human_merges", reasons: [code], headSha: H1, prNumber: 41 }));
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code, headSha: H1, prNumber: 41 }));
  });

  it("a repository that left the mode during the wait is reviewed the way its new mode is: the context is loaded again and the runner's reviewers are started", async () => {
    const w = verified({
      verifiedGate: (call) => {
        if (call === 1) return { state: "wait", waitMs: 60_000 };
        w.mode = "runner_local";
        return { state: "not_verified", executionMode: "runner_local" };
      },
    });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceLoadReview).toHaveBeenCalledTimes(2);
    expect(t.worker.advanceVerifiedReviewGate).toHaveBeenCalledTimes(2);
    expect(t.started.length).toBeGreaterThan(0);
    for (const req of t.started) {
      expect(req.expectedExecutionMode).toBe("runner_local");
      expect(req.prompt).toContain("detached HEAD");
    }
  });

  it.each(["sandbox", "runner_local"] as const)("a %s repository is never asked: it is reviewed at once, as before", async (mode) => {
    const t = setup(fresh({ mode, recorded: mode === "runner_local" ? recorded : null, verifiedGate: () => ({ state: "wait", waitMs: 600_000 }) }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceVerifiedReviewGate).not.toHaveBeenCalled();
    expect(world.sleeps).toBe(0);
    expect(t.started.length).toBeGreaterThan(0);
  });

  it("pushes that never stop end the wait after a bound, with one recorded stop and no review", async () => {
    const t = setup(verified({ verifiedGate: () => ({ state: "wait", waitMs: 600_000 }) }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "needs_human", detail: "review_quiet_period_unsettled" });
    expect(world.sleeps).toBe(36);
    expect(t.started).toEqual([]);
  });

  it("a halt during the wait ends the workflow with the one halted stop; any other refusal is recorded with its fixed reason", async () => {
    const halted = setup(verified({ verifiedGate: () => ({ state: "refused", reason: "item_halted" }) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "halted" });
    expect(halted.started).toEqual([]);

    const other = setup(verified({ verifiedGate: () => ({ state: "refused", reason: "target_not_found" }) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "target_not_found" });
    expect(other.started).toEqual([]);
  });
});

describe("a held part started again once what it waited for has merged", () => {
  const owed = (over: Partial<World> = {}) => fresh({ partLook: ["updated", "look", "none"], mergeOnly: [{ decision: "all_passed" }, { decision: "full_review", reason: "code_changed" }], ...over });

  it("merges the base in first, starts one acceptance review of that head and no other, records no round for a pass, and goes to the gate", async () => {
    const t = setup(owed());
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.started.map((s) => [s.role, s.headSha])).toEqual([["acceptance-tester", H2]]);
    // Nothing was reviewed or re-checked on the head that was about to go.
    expect(t.worker.advanceRecordMergeOnly.mock.calls.map((c) => c[1].headSha)).toEqual([H2]);
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(logs.find((l) => l.event === "advance.reviewed" && l.decision === "look_passed")).toMatchObject({ head: H2.slice(0, 12) });
  });

  it.each(["unsynced", "held"] as const)("reviews nothing on the old head where the base cannot be had there (%s): the gate answers", async (answer) => {
    // The old head would be reviewed in full if the run went on to it.
    const t = setup(owed({ partLook: [answer], mergeOnly: [{ decision: "full_review", reason: "code_changed" }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.started).toEqual([]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("asks again after a pause where GitHub could not be asked, and goes on with the answer", async () => {
    const t = setup(owed({ partLook: ["unanswered", "none"], mergeOnly: [{ decision: "all_passed" }] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    // The second answer is had after one pause; a later point of the run asks once more before the gate.
    expect(t.worker.advanceClosingCheck.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(world.sleeps).toBe(1);
    expect(t.started).toEqual([]);
  });

  it("leaves it to the gate only after GitHub has been asked three times", async () => {
    const t = setup(owed({ partLook: ["unanswered"], mergeOnly: [{ decision: "full_review", reason: "code_changed" }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceClosingCheck).toHaveBeenCalledTimes(3);
    expect(t.started).toEqual([]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("reviews a head nobody has reviewed in full (a person pushed it)", async () => {
    const t = setup(owed({ partLook: ["review", "none"], mergeOnly: [{ decision: "full_review", reason: "code_changed" }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.started.map((s) => s.role).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
  });

  it("what the look finds goes to the normal repair round, and the repaired head is reviewed by everyone", async () => {
    const w = owed({
      fixPushes: H3,
      rounds: [{ decision: "fix", round: 0 }, { decision: "all_passed", round: 1 }],
      verdict: (role, head) => ({ status: "succeeded", envelope: { verdict: role === "acceptance-tester" && head === H2 ? "needs-fix" : "pass", findings: [], summary: "seen" } }),
    });
    const t = setup(w);
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].requiredRoles).toEqual(["acceptance-tester"]);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    expect(t.started.filter((s) => s.headSha === H2).map((s) => s.role)).toEqual(["acceptance-tester"]);
    expect(t.started.filter((s) => s.headSha === H3).map((s) => s.role).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
  });
});

describe("D#598 P7c: a head that is only a merge of the base branch gets the delta re-check", () => {
  it("is asked once per head with the plan's roles and the base branch; a full-review answer runs the reviewers as before", async () => {
    const t = setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(t.worker.advanceRecordMergeOnly).toHaveBeenCalledTimes(1);
    const input = t.worker.advanceRecordMergeOnly.mock.calls[0]![1];
    expect(input).toMatchObject({ headSha: H1, prNumber: 41, baseRef: "main" });
    expect([...input.requiredRoles].sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    expect(rolesOf(t.started).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(1);
  });

  it("a merge-only head: no reviewer is started, no round is recorded, and the merge gate follows", async () => {
    const t = setup(fresh({ mergeOnly: [{ decision: "all_passed" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(t.started).toEqual([]);
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).toHaveBeenCalledWith(WHO, 41);
    expect(logs.find((l) => l.event === "advance.reviewed")).toMatchObject({ decision: "merge_only", head: H1.slice(0, 12) });
  });

  it("waits for CI like a full review does (same minute cadence), then carries the head; CI that never settles stops for a person", async () => {
    const t = setup(fresh({ mergeOnly: [{ decision: "ci_pending" }, { decision: "ci_pending" }, { decision: "all_passed" }] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(world.sleeps).toBe(2);
    expect(t.started).toEqual([]);

    world.sleeps = 0;
    const never = setup(fresh({ mergeOnly: [{ decision: "ci_pending" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "ci_wait_timeout" });
    expect(never.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(never.started).toEqual([]);
    expect(events()).toContain("advance.ci_wait_timeout");
  });

  it("a head that moved under the gate is looked at again, and the new head gets its own re-check", async () => {
    const w = fresh({ mergeOnly: [{ decision: "all_passed" }, { decision: "full_review", reason: "code_changed" }] });
    const t = setup(w);
    t.worker.advanceMergeGate.mockImplementationOnce(async () => {
      w.head = H2;
      return { outcome: "head_moved", reasons: [] };
    });
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceRecordMergeOnly.mock.calls.map((c) => c[1].headSha)).toEqual([H1, H2]);
    // The second head had code changes: the full review ran on it, and only on it.
    expect(t.started.map((s) => s.headSha)).toEqual([H2, H2]);
  });

  // The branch is brought up to date after the reviewers answered and before the gate looks: the gate asks for passes on a head nobody was started for.
  const behind = { outcome: "ready_human_merges", reasons: ["missing_run_code_reviewer", "missing_run_acceptance_tester"] };

  it("a gate that misses the reviewers' runs on a head that moved since is answered by reading the new head, which carries the passes", async () => {
    const w = fresh({ mergeOnly: [{ decision: "full_review", reason: "no_prior_review" }, { decision: "all_passed" }] });
    const t = setup(w);
    t.worker.advanceMergeGate.mockImplementationOnce(async () => {
      w.head = H2;
      return behind;
    });
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceRecordMergeOnly.mock.calls.map((c) => c[1].headSha)).toEqual([H1, H2]);
    expect(t.started.map((s) => s.headSha)).toEqual([H1, H1]);
  });

  it("with the head where it was, a missing run stops for a person as before, after one gate call", async () => {
    const t = setup(fresh({ gates: [behind] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("ready_human_merges");
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(1);
  });

  // The gate misses the runs because main was merged in again, `times` times over; then it merges. The new head is a merge of the base onto the one before.
  const baseMovesUnder = (times: number) => {
    const w = fresh({ baseMergeOnly: true, parentOf: new Map() });
    const t = setup(w);
    let moves = 0;
    t.worker.advanceMergeGate.mockImplementation(async () => {
      if (moves === times) return { outcome: "merged", reasons: [], status: "posted" };
      const next = (++moves).toString(16).repeat(40);
      w.parentOf!.set(next, w.head);
      w.head = next;
      return behind;
    });
    return t;
  };

  // The gate asked again from inside a merge order is judged by the same look at the head: its answer comes back through the one call.
  it("a gate asked again from inside a merge order, with the head moved meanwhile, reviews the new head", async () => {
    const w = fresh({ orders: [{ state: "blocked", code: "merge_repo_busy", gateRecorded: true }] });
    const t = setup(w);
    let asked = 0;
    t.worker.advanceMergeGate.mockImplementation(async () => {
      asked++;
      if (asked === 1) return { outcome: "merge_delegated", reasons: [], status: "posted" };
      if (asked === 2) { w.head = H2; return behind; }
      return { outcome: "merged", reasons: [], status: "posted" };
    });
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(asked).toBe(3);
  });

  it("a turn that only follows a base update does not use up a review round", async () => {
    const t = baseMovesUnder(8);
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(9);
  });

  it("base updates have a bound of their own: after five the rest count, so a main that never stops moving ends too", async () => {
    const t = baseMovesUnder(15);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "review_rounds_used" });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(11);
  });

  it("no fix is started that no round is left to review", async () => {
    let k = 0;
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope: { verdict: "needs-fix", findings: ["x"], summary: "" } }), rounds: [{ decision: "fix", round: 0, nextRound: 1 }] });
    Object.defineProperty(w, "fixPushes", { get: () => `${(k++).toString(16).padStart(2, "0")}${"d".repeat(38)}`, configurable: true });
    const t = setup(w);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "review_rounds_used" });
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(6);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(5);
  });

  it("a head that moves under every round stops after the review-round limit, not never", async () => {
    const w = fresh();
    const t = setup(w);
    let moves = 0;
    t.worker.advanceMergeGate.mockImplementation(async () => {
      w.head = String(++moves).repeat(40);
      return behind;
    });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "review_rounds_used" });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(6);
  });

  it("a head that moved while the re-check waited is looked at again, with nothing recorded for the stale one", async () => {
    const w = fresh({ mergeOnly: [{ decision: "head_moved" }, { decision: "all_passed" }] });
    const t = setup(w);
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceRecordMergeOnly).toHaveBeenCalledTimes(2);
    expect(t.started).toEqual([]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("a halt during the re-check ends the workflow with the halted stop", async () => {
    const t = setup(fresh({ mergeOnly: [{ decision: "halted", reason: "item_halted" }] }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out.status).not.toBe("merged");
    expect(t.started).toEqual([]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });
});

describe("verdicts: anything but the exact words is a fail", () => {
  it.each(["Pass", "PASS", " pass", "pass\n"])("%j is recorded as pass", async (verdict) => {
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope: { verdict } }) });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.map((v) => v.verdict)).toEqual(["pass", "pass"]);
  });

  it.each([
    ["approved", { verdict: "approved" }],
    ["pass.", { verdict: "pass." }],
    ["Fail", { verdict: "Fail" }],
    ["passed", { verdict: "passed" }],
    ["true", { verdict: true }],
    ["1", { verdict: 1 }],
    ["an object", { verdict: { v: "pass" } }],
    ["no verdict", { findings: [] }],
    ["a nested verdict", { result: { verdict: "pass" } }],
  ])("%s is recorded as fail", async (_n, envelope) => {
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope }), rounds: [{ decision: "reviewer_fail" }] });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    const input = t.worker.advanceRecordRound.mock.calls[0]![1];
    expect(input.verdicts.map((v) => v.verdict)).toEqual(["fail", "fail"]);
  });

  it.each(["failed", "timed_out", "cancelled", "killed_spend", "refused_spend"])("a reviewer run that ended %s has no verdict even when its envelope says pass (never a pass)", async (status) => {
    const w = fresh({ verdict: () => ({ status, envelope: { verdict: "pass" } }), rounds: [{ decision: "reviewer_no_verdict" }] });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.map((v) => [v.verdict, v.noVerdict, v.endCode])).toEqual([["fail", true, status], ["fail", true, status]]);
  });

  it("a reviewer that ended for a fixed install cause is not started again: one run each, and the cause goes to the round", async () => {
    const w = fresh({ verdict: () => ({ status: "failed", envelope: null, failureReason: "deps_yarn" }), rounds: [{ decision: "reviewer_no_verdict" }], listRuns: true });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.map((v) => [v.noVerdict, v.endCode])).toEqual([[true, "deps_yarn"], [true, "deps_yarn"]]);
    expect(t.started.filter((r) => r.step.startsWith("review:"))).toHaveLength(2);
  });

  it("the exact words pass, needs-fix and fail are kept as they are", async () => {
    const w = fresh({ verdict: (role) => ({ status: "succeeded", envelope: { verdict: role === "code-reviewer" ? "needs-fix" : "fail" } }), rounds: [{ decision: "reviewer_fail" }] });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    const byRole = Object.fromEntries(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.map((v) => [v.role, v.verdict]));
    expect(byRole).toEqual({ "code-reviewer": "needs-fix", "acceptance-tester": "fail" });
  });
});

describe("who reviews: the security reviewer", () => {
  it("is not started for an ordinary change", async () => {
    const t = setup(fresh());
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started)).not.toContain("security-reviewer");
  });

  it("is started when the item is critical", async () => {
    const t = setup(fresh({ tier: "critical" }));
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started).sort()).toEqual(["acceptance-tester", "code-reviewer", "security-reviewer"]);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].requiredRoles).toContain("security-reviewer");
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "security_review_required", reasons: ["item_critical"] }));
  });

  it("is started when the diff touches a security surface, and the reason is recorded as codes", async () => {
    const t = setup(fresh({ files: [{ filename: "src/auth/session.ts", patch: "@@\n+const x = 1;", changes: 1 }, { filename: "package.json", patch: "@@\n+\"dep\": \"1\"", changes: 1 }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started)).toContain("security-reviewer");
    const ev = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]).find((e) => e.kind === "security_review_required")!;
    expect(ev.reasons).toEqual(["diff_trigger", "auth_sessions_tokens", "dependency_manifest"]);
    expect(ev.headSha).toBe(H1);
  });

  it("reviewers started together are each told the round's roles, so a spending question prices all of them; a lone start names none", async () => {
    const w = fresh({ verdict: (role) => ({ status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "", ...(role === "code-reviewer" ? { security_review_needed: true } : {}) } }) });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    const round = ["code-reviewer", "acceptance-tester"];
    expect(t.started.map((r) => r.roundRoles)).toEqual([round, round, undefined]);
  });

  it("is started when the code reviewer's envelope sets the flag, on the same head", async () => {
    const w = fresh({ verdict: (role) => ({ status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "", ...(role === "code-reviewer" ? { security_review_needed: true } : {}) } }) });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started)).toEqual(["code-reviewer", "acceptance-tester", "security-reviewer"]);
    expect(t.started[2]!.step).toBe(`review:${H1}:security-reviewer`);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].requiredRoles).toContain("security-reviewer");
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "security_review_required", reasons: ["reviewer_flag"] }));
  });

  it.each(["true", 1, "yes", { a: 1 }])("a flag that is not the JSON boolean true (%j) starts nothing", async (flag) => {
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "", security_review_needed: flag } }) });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started)).not.toContain("security-reviewer");
  });
});

describe("who reviews: the debater", () => {
  it("is off by default: it is never started", async () => {
    const t = setup(fresh({ tier: "critical" }));
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started)).not.toContain("debater");
  });

  it("when the repo's setting allows it, it runs after the others have passed, sees what they said, and is required by the record", async () => {
    const t = setup(fresh({ debaterEnabled: true }));
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started)).toEqual(["code-reviewer", "acceptance-tester", "debater"]);
    expect(t.started[2]!.prompt).toContain("WHAT THE REVIEWERS SAID");
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].requiredRoles.at(-1)).toBe("debater");
  });

  it("does not run when a reviewer asked for changes (it only tries to refute a pass)", async () => {
    const w = fresh({ debaterEnabled: true, verdict: (role) => ({ status: "succeeded", envelope: { verdict: role === "code-reviewer" ? "needs-fix" : "pass", findings: ["x"], summary: "" } }), rounds: [{ decision: "reviewer_fail" }] });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started)).not.toContain("debater");
  });
});

describe("the debater, enabled, does not hide a needs-fix", () => {
  /** The worker's round decision, made by the pipeline's real rule over what the workflow sends. */
  function realDecisions(t: ReturnType<typeof setup>) {
    t.worker.advanceRecordRound.mockImplementation(async (_who: unknown, input: Omit<AdvanceRoundInput, "accountId" | "workItemId">) => {
      const decision = decideRound({ requiredRoles: input.requiredRoles as never, verdicts: input.verdicts as never, fixRoundsStarted: 0 });
      return { decision, round: 0, nextRound: 1, recorded: input.verdicts.map((v) => ({ role: v.role, runId: v.runId, verdict: v.verdict, outcome: "passed" })) };
    });
  }
  const pass = { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "" } };
  const needsFix = { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["a.ts:1 - x"], summary: "s" } };

  it("code-reviewer needs-fix with the debater on: the round asks only for the roles that ran, a fix round starts, and the debater is not started for that head", async () => {
    const t = setup(fresh({ debaterEnabled: true, verdict: (role, head) => (head === H1 && role === "code-reviewer" ? needsFix : pass) }));
    realDecisions(t);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].requiredRoles).toEqual(["code-reviewer", "acceptance-tester"]);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    expect(t.started.filter((s) => s.headSha === H1).map((s) => s.role)).not.toContain("debater");
    // After the fix the new head is reviewed, everyone passes, the debater runs, and the gate is reached.
    expect(t.started.filter((s) => s.headSha === H2).map((s) => s.role)).toEqual(["code-reviewer", "acceptance-tester", "debater"]);
    expect(out.status).toBe("merged");
  });

  it("acceptance-tester needs-fix with the debater on starts a fix round too", async () => {
    const t = setup(fresh({ debaterEnabled: true, verdict: (role, head) => (head === H1 && role === "acceptance-tester" ? needsFix : pass) }));
    realDecisions(t);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
  });

  it("everyone passing with the debater on: the debater runs, its verdict counts, and the gate follows", async () => {
    const t = setup(fresh({ debaterEnabled: true }));
    realDecisions(t);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(t.started.map((s) => s.role)).toEqual(["code-reviewer", "acceptance-tester", "debater"]);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].requiredRoles).toEqual(["code-reviewer", "acceptance-tester", "debater"]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("merged");
  });

  it("the debater's needs-fix starts a fix round, and the gate is reached only after the fixed head passed everything", async () => {
    const t = setup(fresh({ debaterEnabled: true, verdict: (role, head) => (head === H1 && role === "debater" ? needsFix : pass) }));
    realDecisions(t);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceStartFix.mock.calls[0]![1].reviewer).toBe("code");
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("a debater that cannot be started after the others passed leaves the round incomplete: nothing merges", async () => {
    const t = setup(fresh({ debaterEnabled: true, refuseStart: new Set(["debater"]) }));
    realDecisions(t);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "needs_human", detail: "reviewer_not_started:debater" });
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });
});

describe("what happens after the verdicts are recorded", () => {
  it("all passed -> the merge gate, and its outcome is the workflow's", async () => {
    const t = setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["auto_merge_not_allowed"], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "auto_merge_not_allowed" });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(logs.find((l) => l.event === "advance.merge_gate")).toMatchObject({ outcome: "ready_human_merges", reasons: "auto_merge_not_allowed", status: "posted" });
  });

  it("a gate that could not read GitHub is recorded as a stop, not retried here", async () => {
    const t = setup(fresh({ gates: [{ outcome: "error", reasons: ["github_unavailable"] }] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("error");
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "github_unavailable" }));
  });

  // D#483 S5-j2a1: another merge on the repository holds it. The gate says merge_repo_busy; the workflow asks again every 30 seconds for an hour and never marks the item stopped.
  describe("a repository busy with another merge", () => {
    const busy = { outcome: "ready_human_merges", reasons: ["merge_repo_busy"] };

    it("busy twice, then merged: two waits, three asks, and the item merges", async () => {
      const t = setup(fresh({ gates: [busy, busy, { outcome: "merged", reasons: [], status: "posted" }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "merged" });
      expect(world.sleeps).toBe(2);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
    });

    it("always busy: asked again for an hour (120 waits), then the item is waiting, not stopped", async () => {
      const t = setup(fresh({ gates: [busy] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "waiting", detail: "merge_repo_busy" });
      expect(world.sleeps).toBe(120);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(121);
      expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped" }));
    });

    it("halted in the middle of the wait: the refusal ends it with the one halted stop", async () => {
      const t = setup(fresh({ gates: [busy, { outcome: "refused", reasons: ["item_halted"] }] }));
      expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("refused");
      expect(world.sleeps).toBe(1);
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "halted" }));
    });

    it("a busy answer that carries any other reason is not waited on", async () => {
      const t = setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["merge_repo_busy", "ci_not_green"] }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "ready_human_merges" });
      expect(world.sleeps).toBe(0);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    });
  });

  it("a head that moved under the gate is reviewed again on the new head", async () => {
    const w = fresh({ gates: [{ outcome: "head_moved" }, { outcome: "merged", reasons: [], status: "posted" }] });
    const t = setup(w);
    const moved = vi.spyOn(w, "head", "get");
    moved.mockReturnValueOnce(H1).mockReturnValue(H2);
    expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "merged" });
    expect(t.started.map((s) => s.headSha)).toEqual([H1, H1, H2, H2]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(2);
  });

  it("incomplete (a required reviewer could not start) stops with a recorded reason and merges nothing", async () => {
    const t = setup(fresh({ refuseStart: new Set(["acceptance-tester"]), rounds: [{ decision: "incomplete" }] }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "needs_human", detail: "reviewer_not_started:acceptance-tester" });
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "not_started_no_model" }));
  });

  // Live 2026-10-25 (cloud#673): the security reviewer was refused for the runner's daily limit, the round ended incomplete and the workflow stopped. The limit only
  // clears when the UTC day rolls over, so the round now waits: one waiting fact on the head, no re-asking, the workflow ends paused, nothing stopped, nothing merged.
  it("a reviewer refused for the runner's daily limit parks the round: a waiting fact, review_paused, no stop, no re-ask, nothing merges", async () => {
    const t = setup(fresh({ refuseStart: new Set(["acceptance-tester"]), refuseReason: "runner_daily_limit", rounds: [{ decision: "incomplete" }] }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "paused", detail: "review_paused:runner_daily_limit" });
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    expect(world.sleeps).toBe(0);
    const events = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]);
    expect(events).toContainEqual(expect.objectContaining({ kind: "stage_waiting", stage: "review", code: "runner_daily_limit", headSha: H1 }));
    expect(events.some((e) => e.kind === "stopped")).toBe(false);
  });

  describe("the automatic fix round after a refused first publish", () => {
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0]!;

    it("starts before any reviewer and before the merge gate, even when every review would pass without asking for changes", async () => {
      const t = setup(fresh({ scanFix: true }));
      expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "merged" });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      const req = t.worker.advanceStartFix.mock.calls[0]![1] as AdvanceFixRequest;
      expect(req).toMatchObject({ scan: true, headSha: H1, round: 1, pr: { number: expect.any(Number), branch: "fx/issue-7" } });
      expect(req).not.toHaveProperty("failingRunId");
      expect(req).not.toHaveProperty("person");
      expect(req.prompt).toContain("refused to publish");
      expect(req.prompt).not.toContain("REVIEWER FINDINGS");
      expect(req.prompt).not.toContain("reviewers asked");
      expect(order(t.worker.advanceStartFix)).toBeLessThan(order(t.worker.advanceStartRun));
      expect(order(t.worker.advanceStartFix)).toBeLessThan(order(t.worker.advanceMergeGate));
      // The review that follows is of the head the round pushed.
      expect(t.started.every((r) => r.headSha === H2)).toBe(true);
    });

    it.each([
      ["a sandbox round that succeeded", { status: "succeeded", done: true, envelope: { summary: "nothing" } }],
      ["a runner round with no commit", { status: "failed", done: true, envelope: null, failureReason: "no_commit" }],
      ["a runner_local round with no commit", { status: "failed", done: true, envelope: null, runtime: "runner", failureReason: "no_commit" }, "runner_local"],
      ["a runner_local round refused again", { status: "succeeded", done: true, envelope: { summary: "tried" }, runtime: "runner" }, "runner_local"],
    ] as Array<[string, object, ("runner_local")?]>)("%s ends at the halt: no second round, nothing recorded or merged", async (_n, fixOutcome, mode) => {
      // The worker halted the item when it settled the round, so it refuses every reviewer.
      const t = setup(fresh({ scanFix: true, fixPushes: null, ...(mode ? { mode, recorded: { number: 41, branch: "fx/issue-7" } } : {}), fixOutcome: fixOutcome as AdvanceRunOutcome, refuseStart: new Set(["code-reviewer", "acceptance-tester", "security-reviewer"]), refuseReason: "publish_halted" }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "publish_halted" });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
      expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    });

    it.each([
      ["that failed", { status: "failed", done: true, envelope: null, runtime: "runner", failureReason: "internal_error" }, "run_failed", 1],
      ["that timed out", { status: "timed_out", done: true, envelope: null }, "run_timed_out", 1],
      ["stopped by a spending limit", { status: "killed_spend", done: true, envelope: null }, "run_killed_spend", 1],
      ["that outlived the wait", { status: "running", done: false, envelope: null }, "wait_timeout", 1],
      ["a person cancelled", { status: "cancelled", done: true, envelope: null }, "run_cancelled", 0],
      ["a spending limit refused", { status: "refused_spend", done: true, envelope: null }, "run_refused_spend", 0],
      ["no runner ever picked up", { status: "pending", done: false, envelope: null, runtime: "runner" }, "wait_timeout", 0],
    ] as const)("after a round %s the item is halted only if the round ran and nobody cancelled it", async (_n, fixOutcome, detail, halts) => {
      const t = setup(fresh({ scanFix: true, fixPushes: null, fixOutcome: fixOutcome as AdvanceRunOutcome }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail });
      expect(t.worker.advanceHaltUnpublished).toHaveBeenCalledTimes(halts);
      expect(t.worker.advanceStartRun).not.toHaveBeenCalled();
      expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    });

    it("a scan round whose check could not get a sandbox leaves the item where it is, with the fix round's code: no halt, no review, no second round", async () => {
      const t = setup(fresh({ scanFix: true, fixPushes: null, fixOutcome: { status: "failed", done: true, envelope: null, runtime: "runner", failureReason: "check_failed", checkNotRun: "sandbox_unavailable" } as AdvanceRunOutcome }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: "check_not_run_sandbox_fix" });
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_not_run_sandbox_fix" }));
      expect(t.worker.advanceHaltUnpublished).not.toHaveBeenCalled();
      expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    });

    it("a round that cannot start leaves the review and the merge gate as they were", async () => {
      const t = setup(fresh({ scanFix: true, fix: { ok: false, reason: "no_session" }, gates: [{ outcome: "refused", reasons: ["publish_halted"] }] }));
      await workItemAdvanceWorkflow(ARGS);
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      expect(t.worker.advanceMergeGate).toHaveBeenCalled();
    });

    it("a round already running ends the workflow without reviewing, so the gate cannot halt under it", async () => {
      const t = setup(fresh({ scanFix: true, fix: { ok: false, reason: "already_running" } }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_refused", detail: "already_running" });
      expect(t.worker.advanceStartRun).not.toHaveBeenCalled();
      expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    });

    it("after reviewers wait on a spending limit it asks whether the round is due again, and runs it before starting anyone", async () => {
      // Not due when the review was loaded; due by the time the limit is raised.
      const w = fresh();
      const t = setup(w);
      t.worker.advanceStartRun.mockImplementationOnce(async () => ({ ok: false as const, reason: "envelope_reached" })).mockImplementationOnce(async () => ({ ok: false as const, reason: "envelope_reached" }));
      const load = t.worker.advanceLoadReview.getMockImplementation()!;
      t.worker.advanceLoadReview.mockImplementation(async () => {
        w.scanFix = t.worker.advanceStartRun.mock.calls.length > 0 && t.worker.advanceStartFix.mock.calls.length === 0;
        return load();
      });
      expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "merged" });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      expect(t.worker.advanceStartFix.mock.calls[0]![1]).toMatchObject({ scan: true, headSha: H1 });
      // Only the two refused asks were for the head the scan refused; every reviewer that started is of the fixed one.
      expect(t.started.length).toBeGreaterThan(0);
      expect(t.started.every((r) => r.headSha === H2)).toBe(true);
    });

    it("the reviewers' fix round that waited on a spending limit is one round, started once the limit is raised, with their findings", async () => {
      const t = setup(fresh({
        verdict: (role) => ({ status: "succeeded", envelope: role === "code-reviewer" ? { verdict: "needs-fix", findings: ["src/ui/button.tsx:1 - the label is wrong"], summary: "fix the label" } : { verdict: "pass", findings: [], summary: "fine" } }),
        rounds: [{ decision: "fix", round: 1 }, { decision: "all_passed", round: 1 }],
      }));
      const refused = async () => ({ ok: false as const, reason: "envelope_reached" });
      t.worker.advanceStartFix.mockImplementationOnce(refused).mockImplementationOnce(refused);
      await workItemAdvanceWorkflow(ARGS);
      const asks = t.worker.advanceStartFix.mock.calls.map((c) => c[1] as AdvanceFixRequest);
      expect(asks).toHaveLength(3);
      expect(asks[2]).toMatchObject({ headSha: H1, failingRunId: expect.any(String) });
      // One round: every ask named the same one.
      expect(new Set(asks.map((a) => a.round)).size).toBe(1);
      expect(asks[2]).not.toHaveProperty("scan");
      expect(asks[2]!.prompt).toContain("the label is wrong");
    });

    it("is not asked when the review load does not say it is due", async () => {
      const t = setup(fresh());
      await workItemAdvanceWorkflow(ARGS);
      expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    });
  });

  describe("the merge round after a publish refused for a moved main", () => {
    it("starts before any reviewer, with no finding attached, and the reviews are of the head it pushed", async () => {
      const t = setup(fresh({ baseFix: true }));
      expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "merged" });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      const req = t.worker.advanceStartFix.mock.calls[0]![1] as AdvanceFixRequest;
      expect(req).toMatchObject({ mergeBase: true, headSha: H1, pr: { number: expect.any(Number), branch: "fx/issue-7" } });
      expect(req).not.toHaveProperty("failingRunId");
      expect(req).not.toHaveProperty("person");
      expect(req).not.toHaveProperty("scan");
      expect(t.worker.advanceStartFix.mock.invocationCallOrder[0]!).toBeLessThan(t.worker.advanceStartRun.mock.invocationCallOrder[0]!);
      expect(t.started.every((r) => r.headSha === H2)).toBe(true);
    });

    it("starts after a finding's fix round whose publish was refused, and only then reviews again", async () => {
      const verdict = (role: string, head: string) => ({ status: "succeeded", envelope: head === H1 && role === "code-reviewer" ? { verdict: "needs-fix", findings: ["a.ts:1 - x"], summary: "s" } : { verdict: "pass", findings: [], summary: "fine" } });
      const t = setup(fresh({ verdict, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }] }));
      // The first round's publish owes the merge round: the worker's settle of that run says so.
      let settles = 0;
      Object.assign(t.worker, { settlePairedBuild: vi.fn(async () => (++settles === 1 ? { baseFixOwed: true } : {})) });
      await workItemAdvanceWorkflow(ARGS);
      expect(t.worker.advanceStartFix.mock.calls.map((c) => Boolean((c[1] as AdvanceFixRequest).mergeBase))).toEqual([false, true]);
    });

    it("a base round that still owes the merge, says it cannot fix it and pushed nothing goes to a person", async () => {
      const t = setup(fresh({ baseFix: true, fixPushes: null, fixOutcome: { status: "succeeded", done: true, envelope: { summary: "s", cannot_fix: "The conflict is in files I may not change." } } }));
      Object.assign(t.worker, { settlePairedBuild: vi.fn(async () => ({ baseFixOwed: true })) });
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "fix_cannot_in_code" });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      expect(t.worker.advanceStartRun).not.toHaveBeenCalled();
    });

    it("a round that cannot start leaves the review and the merge gate as they were; one already running ends the workflow without reviewing", async () => {
      const off = setup(fresh({ baseFix: true, fix: { ok: false, reason: "rounds_used" }, gates: [{ outcome: "refused", reasons: ["publish_halted"] }] }));
      await workItemAdvanceWorkflow(ARGS);
      expect(off.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      expect(off.worker.advanceMergeGate).toHaveBeenCalled();
      const busy = setup(fresh({ baseFix: true, fix: { ok: false, reason: "already_running" } }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_refused", detail: "already_running" });
      expect(busy.worker.advanceStartRun).not.toHaveBeenCalled();
    });
  });

  // Every other not-started refusal keeps today's stop.
  it("an item halted for a refused public change ends the review with nothing recorded, merged or fixed", async () => {
    const t = setup(fresh({ refuseStart: new Set(["code-reviewer", "acceptance-tester", "security-reviewer"]), refuseReason: "publish_halted" }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "publish_halted" });
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "publish_halted" }));
  });

  it("a reviewer refused for a permanent reason still stops the round", async () => {
    const t = setup(fresh({ refuseStart: new Set(["acceptance-tester"]), refuseReason: "public_repo", rounds: [{ decision: "incomplete" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_not_started:acceptance-tester" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "not_started_public_repo" }));
    expect(t.worker.advanceRecordEvent.mock.calls.some((c) => c[1].kind === "stage_waiting")).toBe(false);
  });

  // A reviewer refused for a cause that clears by itself parks the round the way the daily limit does: a waiting fact that names the cause, review_paused, no stop, no re-ask.
  it.each(["sandbox_reaping", "repo_visibility_unknown", "execution_mode_changed", "worker_unavailable", "starter_unavailable"])("a reviewer refused with %s parks the round and names the cause", async (cause) => {
    const t = setup(fresh({ refuseStart: new Set(["acceptance-tester"]), refuseReason: cause, rounds: [{ decision: "incomplete" }] }));
    expect(await workItemAdvanceWorkflow({ ...ARGS, startAttempt: 2 })).toEqual({ status: "paused", detail: `review_paused:${cause}` });
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    expect(world.sleeps).toBe(0);
    const events = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]);
    expect(events).toContainEqual(expect.objectContaining({ kind: "stage_waiting", stage: "review", code: cause, attempt: 2, headSha: H1 }));
    expect(events.some((e) => e.kind === "stopped")).toBe(false);
  });

  // Several parkable refusals in one round (a self-clearing cause beside the daily limit) still park. The shorter wait is the one recorded: it is asked again at the next pass,
  // and the daily limit parks the round again by itself if it still holds.
  it("a self-clearing refusal mixed with the daily limit parks the round on the self-clearing cause", async () => {
    const t = setup(fresh({ refuseStart: new Set(["code-reviewer", "acceptance-tester"]), refuseReasons: { "code-reviewer": "runner_daily_limit", "acceptance-tester": "sandbox_reaping" }, rounds: [{ decision: "incomplete" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "paused", detail: "review_paused:sandbox_reaping" });
    const events = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]);
    expect(events.filter((e) => e.kind === "stage_waiting")).toHaveLength(1);
    expect(events.some((e) => e.kind === "stopped")).toBe(false);
  });

  // A refusal a person has to fix, beside one that clears by itself: the person's one decides, the round stops with its words (a parkable cause never hides it).
  it("a self-clearing refusal mixed with a person-fixable one stops the round with the person-fixable code and writes no wait", async () => {
    const t = setup(fresh({ refuseStart: new Set(["code-reviewer", "acceptance-tester"]), refuseReasons: { "code-reviewer": "sandbox_reaping", "acceptance-tester": "model_budget_unset" }, rounds: [{ decision: "incomplete" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_not_started:code-reviewer,acceptance-tester" });
    const events = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]);
    expect(events).toContainEqual(expect.objectContaining({ kind: "stopped", code: "not_started_model_budget_unset" }));
    expect(events.some((e) => e.kind === "stage_waiting")).toBe(false);
  });

  // Every person-fixable code stops with its own code (the card words are tested with the table), and never waits.
  it.each(["account_not_active", "model_connection_not_ok", "no_model", "model_budget_unset", "no_repo", "no_installation", "installation_not_writable", "public_repo", "limits_exceed_sandbox", "verified_consent_stale"])(
    "a reviewer refused with the person-fixable %s stops the round with its own code",
    async (code) => {
      const t = setup(fresh({ refuseStart: new Set(["acceptance-tester"]), refuseReason: code, rounds: [{ decision: "incomplete" }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_not_started:acceptance-tester" });
      const events = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]);
      expect(events).toContainEqual(expect.objectContaining({ kind: "stopped", code: `not_started_${code}` }));
      expect(events.some((e) => e.kind === "stage_waiting")).toBe(false);
    },
  );

  // Permanent refusals stop, including a code the table does not know and the assembler's dynamic bad_<field>.
  it.each(["invalid_input", "spec_changed", "unknown_role", "role_not_runner_eligible", "bad_spec", "a_code_nobody_classified"])("a reviewer refused with the permanent %s stops the round", async (code) => {
    const t = setup(fresh({ refuseStart: new Set(["acceptance-tester"]), refuseReason: code, rounds: [{ decision: "incomplete" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_not_started:acceptance-tester" });
    const events = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]);
    expect(events).toContainEqual(expect.objectContaining({ kind: "stopped", code: `not_started_${code}` }));
    expect(events.some((e) => e.kind === "stage_waiting")).toBe(false);
  });

  // One role refused for the limit and another for a permanent reason: the permanent one decides, the round stops (a `some` instead of `every` would park it).
  it("a limit refusal mixed with a permanent refusal stops the round and records no waiting fact", async () => {
    const t = setup(fresh({ refuseStart: new Set(["code-reviewer", "acceptance-tester"]), refuseReasons: { "code-reviewer": "runner_daily_limit", "acceptance-tester": "public_repo" }, rounds: [{ decision: "incomplete" }] }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out.status).toBe("needs_human");
    const events = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]);
    expect(events.some((e) => e.kind === "stopped")).toBe(true);
    expect(events.some((e) => e.kind === "stage_waiting")).toBe(false);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  // The code reviewer started and passes; the acceptance tester is refused for the limit. The wait is written at the refusal (before the started sibling is followed, so a
  // sibling that runs past UTC midnight cannot push the sweep's reset a day out), carries the refused role's attempt, and the workflow still awaits the sibling before it ends.
  it("the wait is written when the refusal happens, with the refused role's attempt, and the started sibling is still awaited before the workflow ends", async () => {
    const t = setup(fresh({ refuseStart: new Set(["acceptance-tester"]), refuseReason: "runner_daily_limit", rounds: [{ decision: "incomplete" }] }));
    const out = await workItemAdvanceWorkflow({ ...ARGS, startAttempt: 3 });
    expect(out).toEqual({ status: "paused", detail: "review_paused:runner_daily_limit" });
    const waitIdx = t.worker.advanceRecordEvent.mock.calls.findIndex((c) => c[1].kind === "stage_waiting");
    expect(waitIdx).toBeGreaterThanOrEqual(0);
    expect(t.worker.advanceRecordEvent.mock.calls[waitIdx]![1]).toMatchObject({ kind: "stage_waiting", stage: "review", code: "runner_daily_limit", attempt: 3, headSha: H1 });
    // The code reviewer's run was awaited (its outcome read), and only after the wait fact was written.
    expect(t.worker.advanceRunOutcome).toHaveBeenCalledWith(ACCOUNT, "run-1-code-reviewer");
    const waitOrder = t.worker.advanceRecordEvent.mock.invocationCallOrder[waitIdx]!;
    const outcomeOrder = t.worker.advanceRunOutcome.mock.invocationCallOrder[0]!;
    expect(waitOrder).toBeLessThan(outcomeOrder);
    // Nothing was recorded for the round and the sibling's pass was not merged on.
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  // A real replay: the same workflow run twice against ONE recorder that keeps the first fact per key, as the store does. One waiting fact exists afterwards, no stop,
  // and the code reviewer that started the first time is found again by its key, not started a second time.
  it("a replay of the parked round leaves one waiting fact, no stop, and starts the started reviewer only once", async () => {
    const t = setup(fresh({ listRuns: true, refuseStart: new Set(["acceptance-tester"]), refuseReason: "runner_daily_limit", rounds: [{ decision: "incomplete" }] }));
    const stored = new Map<string, { kind: string }>();
    t.worker.advanceRecordEvent.mockImplementation(async (_who: unknown, e: { kind: string }) => {
      const key = (e as { dedupeKey?: string }).dedupeKey ?? `${e.kind}:${stored.size}`;
      if (stored.has(key)) return { recorded: false };
      stored.set(key, e);
      return { recorded: true };
    });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "paused", detail: "review_paused:runner_daily_limit" });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "paused", detail: "review_paused:runner_daily_limit" });
    expect([...stored.keys()].filter((k) => k.startsWith("wait:"))).toEqual([`wait:review:${H1}:0:0`]);
    expect([...stored.values()].some((e) => e.kind === "stopped")).toBe(false);
    expect(t.started.filter((r) => r.role === "code-reviewer")).toHaveLength(1);
  });

  // D#598 P7b: the recording step answers `ci_pending` (and records nothing) while the head's CI or a repo-wide guard runs; the workflow asks again every minute.
  it("CI still running: the round is asked again after each minute, the reviewers are not started twice, and the gate waits for the settled answer", async () => {
    const t = setup(fresh({ rounds: [{ decision: "ci_pending" }, { decision: "ci_pending" }, { decision: "ci_pending" }, { decision: "all_passed", round: 0 }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "merged" });
    expect(world.sleeps).toBe(3);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(4);
    // Every ask carries the same head and the same gathered verdicts (the runs are not repeated).
    const asks = t.worker.advanceRecordRound.mock.calls.map((c) => c[1]);
    expect(new Set(asks.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(rolesOf(t.started)).toEqual(["code-reviewer", "acceptance-tester"]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("CI that never settles: after two hours the driver stops for a person (ci_wait_timeout), records the stop, and never asks the merge gate", async () => {
    const t = setup(fresh({ rounds: [{ decision: "ci_pending" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "ci_wait_timeout" });
    // One-minute asks for the first ten minutes, two-minute asks to thirty, five-minute asks after that, up to the two-hour cap.
    expect(world.sleeps).toBe(pollsFor(CI_TIERS, 120 * 60_000));
    expect(world.sleeps).toBe(10 + (30 - 10) / 2 + (120 - 30) / 5);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(pollsFor(CI_TIERS, 120 * 60_000) + 1);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "ci_wait_timeout" }));
    expect(events()).toContain("advance.ci_wait_timeout");
  });

  it("the timeout stop says what was still missing: the wait's reason words and the required check that never reported", async () => {
    const pending = { decision: "ci_pending", ciReasons: ["required_missing"], ciMissing: ["fx-gate1"] };
    const t = setup(fresh({ rounds: [pending] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "ci_wait_timeout" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "ci_wait_timeout", reasons: ["required_missing", "missing_fx_gate1"] }));
    expect(logs.find((l) => l.event === "advance.ci_wait_timeout")).toMatchObject({ ci_reasons: "required_missing,missing_fx_gate1" });
  });

  it("the timeout stop names the checks that had not reported finished", async () => {
    const t = setup(fresh({ rounds: [{ decision: "ci_pending", ciReasons: ["check_running"], ciRunning: ["pr-gates", "e2e"] }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "ci_wait_timeout" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "ci_wait_timeout", reasons: ["check_running", "running_pr_gates", "running_e2e"] }));
  });

  it("the delta re-check's timeout stop says the same", async () => {
    const t = setup(fresh({ mergeOnly: [{ decision: "ci_pending", ciReasons: ["check_running", "required_missing"], ciMissing: ["fx-gate1"] }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "ci_wait_timeout" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "ci_wait_timeout", reasons: ["check_running", "required_missing", "missing_fx_gate1"] }));
  });

  // Fix round 1 on #325: on a runner_local repo the CI read follows the PR's last commit, so a push during the review answers head_moved.
  it("the head moved while the round waited for CI: nothing is waited for, no timeout, and the new head is reviewed (one re-review)", async () => {
    const w = fresh({ rounds: [{ decision: "ci_pending" }, { decision: "head_moved" }, { decision: "all_passed", round: 0 }] });
    const t = setup(w);
    const moved = vi.spyOn(w, "head", "get");
    moved.mockReturnValueOnce(H1).mockReturnValue(H2);
    expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "merged" });
    // The old head was reviewed once, the new head once; the wait was one minute, not two hours.
    expect(t.started.map((s) => s.headSha)).toEqual([H1, H1, H2, H2]);
    expect(world.sleeps).toBe(1);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(3);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(events()).not.toContain("advance.ci_wait_timeout");
  });

  it("a reviewer's fail stops the driver: no fix round, no gate", async () => {
    const t = setup(fresh({ rounds: [{ decision: "reviewer_fail" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_fail" });
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("the fix rounds used up (escalated) stops the driver", async () => {
    const t = setup(fresh({ rounds: [{ decision: "escalated", round: maxFixRounds() }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "escalated", detail: "max_fix_rounds" });
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("no open pull request stops with the reason", async () => {
    const t = setup(fresh({ noPr: true }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "no_pr", detail: "no_open_pr" });
    expect(t.started).toEqual([]);
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "no_open_pr" }));
  });

  it("a Spec that changed since the approval stops before anything starts", async () => {
    const t = setup(fresh({ loadReview: { ok: true, specVersion: 4 } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "review_spec_changed" });
    expect(t.started).toEqual([]);
  });

  it("the Spec version the approval carried wins over the one read later: a newer Spec stops the review, the same one lets it go on", async () => {
    const stale = setup(fresh());
    expect(await workItemAdvanceWorkflow({ ...ARGS, specVersion: 2 })).toEqual({ status: "failed", detail: "review_spec_changed" });
    expect(stale.started).toEqual([]);
    const same = setup(fresh());
    expect((await workItemAdvanceWorkflow({ ...ARGS, specVersion: 3 })).status).toBe("merged");
    expect(same.started.length).toBeGreaterThan(0);
  });

  it("an item the review cannot load (no tier, no Spec) stops with that reason", async () => {
    const t = setup(fresh({ loadReview: { ok: false, reason: "tier_unknown" } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "review_tier_unknown" });
    expect(t.started).toEqual([]);
  });
});

describe("fix rounds", () => {
  const needsFix = (role: string, head: string) =>
    head === H1 && role === "code-reviewer"
      ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["src/a.ts:3 - off by one - use <="], summary: "one problem" } }
      : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } };

  it("a needs-fix starts a fix round from ALL the findings with the issue number (never the PR's), then reviews the new head, then the gate", async () => {
    const w = fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }] });
    const t = setup(w);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out.status).toBe("merged");
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    const [who, req] = t.worker.advanceStartFix.mock.calls[0]!;
    expect(who).toEqual(WHO);
    expect(req.issue).toBe(7);
    expect(req.issue).not.toBe(41);
    expect(req.headSha).toBe(H1);
    expect(req.round).toBe(1);
    expect(req.actionId).toBe(ARGS.actionId);
    expect(req.reviewer).toBe("code");
    expect(req.prompt).toContain("src/a.ts:3 - off by one - use <=");
    expect(req.prompt).toContain("SPEC BODY");
    expect(req.prompt).toContain("This is a new session");
    expect(req.prompt.trimEnd().endsWith("<!-- /AGENT_OUTPUT -->")).toBe(true);
    // The second review is of the NEW head.
    expect(t.started.filter((s) => s.headSha === H2).map((s) => s.role).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(events()).toContain("advance.fixed");
  });

  describe("D#6 C44-7: a fix that proves no change is needed re-runs the reviewers that asked for it", () => {
    const noChangeSandbox: AdvanceRunOutcome = { status: "succeeded", done: true, envelope: { summary: "tests pass, no change" } };
    const noChangeRunner: AdvanceRunOutcome = { status: "failed", done: true, envelope: null, runtime: "runner", failureReason: "no_commit" };
    const asksFirst = (role: string, head: string, step: string) => (head === H1 && role === "code-reviewer" && !step.includes(":rr") ? needsFix(role, head) : needsFix("none", head));
    const stepsOf = (started: AdvanceRunRequest[]) => started.map((s) => s.step);

    it.each([
      ["sandbox: the run succeeded and the head did not move", noChangeSandbox, "sandbox"],
      ["runner_local: the run ended failed no_commit and the head did not move", noChangeRunner, "runner_local"],
    ] as const)("%s: only the failing role looks again, on the same head, and the gate follows", async (_n, fixOutcome, mode) => {
      const w = fresh({
        verdict: asksFirst,
        rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }],
        fixPushes: null,
        fixOutcome,
        mode,
        recorded: mode === "runner_local" ? { number: 41, branch: "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1" } : null,
      });
      const t = setup(w, { ...AT_PR, executionMode: mode });
      const out = await workItemAdvanceWorkflow(ARGS);
      expect(out.status).toBe("merged");
      // Round one: both roles. Then ONE more run: the code reviewer, same head, a step of its own.
      const roundOne = stepsOf(t.started).slice(0, -1).sort();
      expect(roundOne).toEqual(expect.arrayContaining([`review:${H1}:code-reviewer`, `review:${H1}:acceptance-tester`]));
      expect(stepsOf(t.started).at(-1)).toBe(`review:${H1}:code-reviewer:rr1`);
      expect(stepsOf(t.started).filter((x) => x.includes(":rr"))).toHaveLength(1);
      expect(t.started.every((s) => s.headSha === H1)).toBe(true);
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      // The second record carries only what was re-run; the first round's pass is not recorded twice.
      const second = t.worker.advanceRecordRound.mock.calls[1]![1];
      expect(second.headSha).toBe(H1);
      expect(second.requiredRoles).toEqual(["code-reviewer"]);
      expect(second.verdicts.map((v: { role: string }) => v.role)).toEqual(["code-reviewer"]);
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_pushed_nothing", code: "rereview", headSha: H1, runId: "fix-1" }));
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
      expect(events()).toContain("advance.fix_no_change");
    });

    describe("a round that red CI caused (every reviewer passed)", () => {
      const allPass = (_role: string, _head: string) => ({ status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } });
      const red = { decision: "fix", round: 0, nextRound: 1, ciFailed: ["workspace-e2e (phone)", "lint"] };

      it("the fix round carries the failed check names as its finding, then the new head is reviewed", async () => {
        const t = setup(fresh({ verdict: allPass, rounds: [red, { decision: "all_passed", round: 1 }] }));
        expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
        expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
        const req = t.worker.advanceStartFix.mock.calls[0]![1];
        expect(req.round).toBe(1);
        expect(req.prompt).toContain("CI finished red on this head");
        expect(req.prompt).toContain("Failed checks: workspace-e2e (phone), lint");
        // The CI finding has no run: its marker is never looked up as one.
        expect(t.worker.advanceRunOutcome.mock.calls.some((c) => String(c[1]).startsWith("ci-failed:"))).toBe(false);
        expect(t.started.filter((s) => s.headSha === H2).map((s) => s.role).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
      });

      it("a second round on the same red checks is told the first changed nothing; when that one does too, a person is told which checks", async () => {
        const stillRed = { decision: "fix", round: 1, nextRound: 2, ciFailed: ["check-static"] };
        const t = setup(fresh({ verdict: allPass, rounds: [{ ...red, ciFailed: ["check-static"] }, { decision: "ci_pending", round: 1 }, stillRed], fixPushes: null, fixOutcome: noChangeSandbox }));
        expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "fix_no_change_repeated" });
        const prompts = t.worker.advanceStartFix.mock.calls.map((c) => c[1].prompt);
        expect(prompts).toHaveLength(2);
        expect(prompts[0]).not.toContain("The last fix round changed nothing");
        expect(prompts[1]).toContain("The last fix round changed nothing, and these checks are still red");
        expect(prompts[1]).toContain("linter and typechecker on the files this change touches");
        expect(t.worker.advanceStartFix.mock.calls[1]![1].round).toBe(2);
        expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "escalated", code: "fix_no_change_repeated", reasons: ["red_check_static"] }));
      });

      it.each([
        ["red again on the head the fix made: the next round is told", "shows the row", true],
        ["another test is red there: nothing is said of the round before", "hides the row", false],
      ])("%s", async (_name, secondTest, said) => {
        const w = fresh({ verdict: allPass, rounds: [red, { ...red, round: 1, nextRound: 2 }, { decision: "all_passed", round: 2 }] });
        const t = setup(w);
        const entry = (test: string) => `check: workspace-e2e-shard (phone 2/3)\nat: e2e/insight.spec.ts:749\ntest: insight ${test}\nError: expected visible`;
        const tests = ["shows the row", secondTest];
        (t.worker as unknown as { advanceFailedChecks: () => Promise<string[]> }).advanceFailedChecks = async () => [entry(tests.shift()!)];
        const heads = [H2, H3];
        t.worker.advanceStartFix.mockImplementation(async (_who: unknown, req: AdvanceFixRequest) => {
          w.head = heads.shift()!;
          return { ok: true as const, runId: `fix-${req.round}` };
        });
        expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
        const prompts = t.worker.advanceStartFix.mock.calls.map((c) => c[1].prompt);
        expect(prompts).toHaveLength(2);
        expect(prompts[0]).not.toContain("red before the last fix round");
        expect(String(prompts[1]).includes("red before the last fix round, and still is")).toBe(said);
      });

      it("a fix that changes nothing looks again with the code reviewer only: the CI finding is not a reviewer and is never started as one", async () => {
        const t = setup(fresh({ verdict: allPass, rounds: [red, { decision: "all_passed", round: 1 }], fixPushes: null, fixOutcome: noChangeSandbox }));
        expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
        expect(t.started.every((s) => s.role === "code-reviewer" || s.role === "acceptance-tester")).toBe(true);
        // A reviewer start for "ci" would be refused as invalid_input and logged as refused; the CI finding must not be asked for at all.
        expect(logs.filter((l) => l.event === "advance.review_started").map((l) => String((l as Record<string, unknown>).refused ?? "")).filter((r) => r !== "")).toEqual([]);
        expect(t.started.filter((s) => s.step.includes(":rr")).map((s) => s.role)).toEqual(["code-reviewer"]);
        expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
        expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_pushed_nothing", code: "rereview", headSha: H1 }));
        // The reviewer that looks again is not also carried as passed: the round would ask for no role at all, and the record step refuses that.
        const second = t.worker.advanceRecordRound.mock.calls[1]![1];
        expect(second.requiredRoles).toEqual(["code-reviewer"]);
        expect(second.verdicts.map((v) => v.role)).toEqual(["code-reviewer"]);
      });
    });

    it("a round the worker refuses to record stops with its word for why, in the log and on the stop", async () => {
      const t = setup(fresh({ verdict: asksFirst, rounds: [{ decision: "refused", round: 0, reason: "invalid_input" }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "refused" });
      expect(logs.find((l) => l.event === "advance.reviewed")).toMatchObject({ decision: "refused", why: "invalid_input" });
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "refused", reasons: ["invalid_input"] }));
    });

    it("replay safety: running the same workflow again over the same facts starts exactly the same keyed runs, so a replayed step finds the runs it already started", async () => {
      const make = () => setup(fresh({ verdict: (role, head) => needsFix(role, head), rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "fix", round: 1, nextRound: 2 }], fixPushes: null, fixOutcome: noChangeSandbox }));
      const one = make();
      await workItemAdvanceWorkflow(ARGS);
      const two = make();
      await workItemAdvanceWorkflow(ARGS);
      expect(stepsOf(two.started)).toEqual(stepsOf(one.started));
      expect(two.worker.advanceStartFix.mock.calls.map((c) => [c[1].round, c[1].retry, c[1].headSha, c[1].actionId])).toEqual(one.worker.advanceStartFix.mock.calls.map((c) => [c[1].round, c[1].retry, c[1].headSha, c[1].actionId]));
      expect(new Set(stepsOf(one.started)).size).toBe(stepsOf(one.started).length);
    });

    it("a fix run that failed for any other reason is still a failed fix, even with the head unmoved", async () => {
      const t = setup(fresh({ verdict: asksFirst, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixPushes: null, fixOutcome: { status: "failed", done: true, envelope: null, runtime: "runner", failureReason: "internal_error" } }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: "failed" });
      expect(t.started).toHaveLength(2);
    });

    it("the re-review still asking for changes starts a further fix on the same head as its own run; a second no change on that head goes to a person with a fixed code", async () => {
      const t = setup(fresh({ verdict: (role, head) => needsFix(role, head), rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "fix", round: 1, nextRound: 2 }], fixPushes: null, fixOutcome: noChangeSandbox }));
      const out = await workItemAdvanceWorkflow(ARGS);
      expect(out).toEqual({ status: "needs_human", detail: "fix_no_change_repeated" });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(2);
      expect(t.worker.advanceStartFix.mock.calls[0]![1].retry).toBeUndefined();
      expect(t.worker.advanceStartFix.mock.calls[1]![1].retry).toBe(1);
      expect(t.worker.advanceStartFix.mock.calls[1]![1].round).toBe(2);
      // One re-review only: the first round's two, then the one, never a second re-review.
      expect(stepsOf(t.started).filter((x) => x.includes(":rr"))).toEqual([`review:${H1}:code-reviewer:rr1`]);
      expect(stepsOf(t.started)).toHaveLength(3);
      expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
      expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "escalated", code: "fix_no_change_repeated", headSha: H1 }));
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_pushed_nothing", code: "fix_no_change_repeated" }));
    });

    it("the fix-round cap still bounds it: a re-review the round decision escalates stops there, with no further fix", async () => {
      const t = setup(fresh({ verdict: (role, head) => needsFix(role, head), rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "escalated", round: maxFixRounds() }], fixPushes: null, fixOutcome: noChangeSandbox }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "escalated", detail: "max_fix_rounds" });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    });

    it("a real fix commit after a re-review still gets the full review of the new head", async () => {
      const w = fresh({ verdict: (role, head) => needsFix(role, head), rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "fix", round: 1, nextRound: 2 }, { decision: "all_passed", round: 2 }], fixPushes: null, fixOutcome: noChangeSandbox });
      const t = setup(w);
      t.worker.advanceStartFix.mockImplementation(async (_who: unknown, req: AdvanceFixRequest) => {
        if (req.retry === 1) w.head = H2;
        return { ok: true as const, runId: `fix-${req.round}` };
      });
      expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
      expect(stepsOf(t.started).filter((s) => s.includes(H2)).sort()).toEqual([`review:${H2}:acceptance-tester`, `review:${H2}:code-reviewer`]);
      expect(t.worker.advanceRecordRound.mock.calls[2]![1].requiredRoles.sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    });

    it("a push that lands between the no-change fix and its re-review makes it a new head: the full review, not the narrow one", async () => {
      const w = fresh({ verdict: asksFirst, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }], fixPushes: null, fixOutcome: noChangeSandbox });
      const t = setup(w);
      t.worker.advanceRecordEvent.mockImplementation(async (_who: unknown, e: { kind: string }) => {
        if (e.kind === "fix_pushed_nothing") w.head = H3;
        return { recorded: true };
      });
      expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
      expect(stepsOf(t.started).filter((s) => s.includes(H3)).sort()).toEqual([`review:${H3}:acceptance-tester`, `review:${H3}:code-reviewer`]);
      expect(stepsOf(t.started).some((s) => s.includes(":rr"))).toBe(false);
    });
  });

  it("a fix round the worker refuses (a second concurrent resume, no session, a spend limit) stops and says why", async () => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fix: { ok: false, reason: "already_running" } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_refused", detail: "already_running" });
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "timed_out", "cancelled", "killed_spend"])("a fix run that ends %s is recorded and stops the driver", async (status) => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status, done: true, envelope: null } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: status });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_round_failed", code: `run_${status}` }));
  });

  it("a fix run that wrote no report block is recorded under its own code, which has the card's words", async () => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status: "failed", done: true, envelope: null, failureReason: "report_block_missing" } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: "failed" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_round_failed", code: "fix_report_block_missing" }));
  });

  it("a fix run whose check could not get a sandbox is not judged: the item stays at changes requested with its code, nothing is started again and no failed round is recorded", async () => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status: "failed", done: true, envelope: null, runtime: "runner", failureReason: "check_failed", checkNotRun: "sandbox_unavailable" } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: "check_not_run_sandbox_fix" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_not_run_sandbox_fix" }));
    expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_round_failed" }));
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
  });

  it("REVIEWFIX-OUTSIDE-STOP: a fix run whose check was not run (files outside the Spec's list) moves the item to Needs a person, with the closed code, and records no failed round", async () => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status: "failed", done: true, envelope: null, runtime: "runner", failureReason: "check_failed", checkNotRun: "out_of_scope" } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "check_not_run_out_of_scope" });
    expect(t.worker.advanceBuildFailed).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceBuildFailed).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(String), "check_not_run_out_of_scope");
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_not_run_out_of_scope" }));
    expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_round_failed" }));
    expect(t.started).toHaveLength(2);
  });

  describe("D#2 H14c-3-3b-2: a fix round that ended at a limit is continued before it is recorded as failed", () => {
    const CHILD = "99999999-9999-4999-8999-000000000001";
    const withContinue = (t: ReturnType<typeof setup>, answer: unknown) => {
      const original = t.worker.advanceRunOutcome.getMockImplementation()!;
      t.worker.advanceRunOutcome.mockImplementation(async (account: string, id: string) => (id === CHILD ? { status: "succeeded", done: true, envelope: { summary: "fixed" } } : original(account, id)));
      const step = vi.fn(async () => answer);
      (t.worker as unknown as Record<string, unknown>).advanceContinue = step;
      return step;
    };

    it.each(["timed_out", "killed_spend"])("a fix run that ends %s is continued, the child is followed, and the review goes on to the gate", async (status) => {
      const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }], fixOutcome: { status, done: true, envelope: null } }));
      const step = withContinue(t, { code: "continued", runId: CHILD, parkedAs: null });
      expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
      expect(step).toHaveBeenCalledWith(WHO, "fix-1");
      expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_round_failed" }));
    });

    it("a fix round parked by a run limit ends the workflow with the park and records no failed round", async () => {
      const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status: "timed_out", done: true, envelope: null } }));
      withContinue(t, { code: "parked", runId: null, parkedAs: "max_resumes" });
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "build_parked:max_resumes" });
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "run_limit_parked", reasons: ["max_resumes"] }));
      expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_round_failed" }));
    });

    it("a worker with no continue step (or one that answers today) leaves the fix round failing exactly as before", async () => {
      const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status: "timed_out", done: true, envelope: null } }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: "timed_out" });
      const u = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status: "timed_out", done: true, envelope: null } }));
      withContinue(u, { code: "today", runId: null, parkedAs: null });
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: "timed_out" });
    });
  });

  it("a fix run that never ends is cancelled and recorded", async () => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }], fixOutcome: { status: "running", done: false, envelope: null } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_failed", detail: "wait_timeout" });
    expect(t.worker.advanceCancel).toHaveBeenCalledWith(WHO, "fix-1");
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_round_failed", code: "wait_timeout" }));
  });

  describe("D#6 C12 A3: time spent pending (a queued runner run) does not count against the review or fix wait", () => {
    const pending = { status: "pending", done: false, envelope: null, runtime: "runner" } as const;

    it("a fix run that waits for a runner for six hours and then succeeds is not cancelled", async () => {
      const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }] }));
      const real = t.worker.advanceRunOutcome.getMockImplementation()!;
      let polls = 0;
      t.worker.advanceRunOutcome.mockImplementation(async (acct: string, runId: string) => (runId.startsWith("fix-") && polls++ < 360 ? pending : real(acct, runId)));
      const out = await workItemAdvanceWorkflow(ARGS);
      expect(out).not.toEqual({ status: "fix_failed", detail: "wait_timeout" });
      expect(t.worker.advanceCancel).not.toHaveBeenCalled();
      expect(polls).toBeGreaterThanOrEqual(360);
    });

    it("a fix run held pending on a runner past the ceiling is cancelled as a wait timeout; a sandbox fix run is cancelled at the normal cap", async () => {
      const run = async (runtime: string) => {
        const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }] }));
        const real = t.worker.advanceRunOutcome.getMockImplementation()!;
        let polls = 0;
        t.worker.advanceRunOutcome.mockImplementation(async (acct: string, runId: string) => (runId.startsWith("fix-") ? (polls++, { ...pending, runtime }) : real(acct, runId)));
        const out = await workItemAdvanceWorkflow(ARGS);
        return { out, polls, t };
      };
      const runner = await run("runner");
      expect(runner.out).toEqual({ status: "fix_failed", detail: "wait_timeout" });
      expect(runner.t.worker.advanceCancel).toHaveBeenCalledWith(WHO, "fix-1");
      expect(runner.polls).toBe(1 + pollsFor(BUILD_TIERS, 73 * 3600_000));
      const sandbox = await run("production");
      expect(sandbox.out).toEqual({ status: "fix_failed", detail: "wait_timeout" });
      expect(sandbox.polls).toBe(1 + pollsFor(BUILD_TIERS, 250 * 60_000));
    });

    it("a reviewer that waits for a runner past the 45 minute review limit is not counted as a fail", async () => {
      // 120 polls at 30 seconds is an hour pending; then the reviewer passes.
      const w = fresh({});
      const t = setup(w);
      const real = t.worker.advanceRunOutcome.getMockImplementation()!;
      let polls = 0;
      t.worker.advanceRunOutcome.mockImplementation(async (acct: string, runId: string) => (!runId.startsWith("fix-") && polls++ < 240 ? pending : real(acct, runId)));
      await workItemAdvanceWorkflow(ARGS);
      const input = t.worker.advanceRecordRound.mock.calls[0]![1];
      expect(input.verdicts.map((v) => v.verdict)).toEqual(["pass", "pass"]);
      expect(t.worker.advanceCancel).not.toHaveBeenCalled();
    });
  });

  it("every round reviews a different head, and the loop is bounded", async () => {
    // Each fix pushes a new head and the next round asks for a fix again, forever: the workflow still ends.
    let k = 0;
    const heads = [H1, H2, H3];
    const w = fresh({ verdict: () => ({ status: "succeeded", envelope: { verdict: "needs-fix", findings: ["x"], summary: "" } }), rounds: [{ decision: "fix", round: 0, nextRound: 1 }] });
    Object.defineProperty(w, "fixPushes", { get: () => `${(k++).toString(16).padStart(2, "0")}${"d".repeat(38)}`, configurable: true });
    void heads;
    const t = setup(w);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "needs_human", detail: "review_rounds_used" });
    expect(t.worker.advanceStartFix.mock.calls.length).toBeGreaterThanOrEqual(maxFixRounds());
  });
});

describe("D#7 DP4b-2: the decision read after a succeeded fix round", () => {
  const needsFix = (role: string, head: string) =>
    head === H1 && role === "code-reviewer"
      ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["src/a.ts:3 - off by one - use <="], summary: "one problem" } }
      : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } };
  const fixing = (over: Partial<World> = {}) => fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }], ...over });

  it("is asked exactly once, with the fix run's id, before the next review round", async () => {
    const t = setup(fixing());
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceDecision).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceDecision).toHaveBeenCalledWith(ACCOUNT, ARGS.userId, ITEM, 0, "fix-1");
    const asked = t.worker.advanceDecision.mock.invocationCallOrder[0]!;
    expect(t.worker.advanceStartFix.mock.invocationCallOrder[0]!).toBeLessThan(asked);
    // Every reviewer of the new head started after the decision read.
    const secondRound = t.worker.advanceStartRun.mock.invocationCallOrder.filter((_o, i) => t.worker.advanceStartRun.mock.calls[i]![0].headSha === H2);
    expect(secondRound.length).toBeGreaterThan(0);
    for (const o of secondRound) expect(o).toBeGreaterThan(asked);
    // D#483 S5-b2d-1: the succeeded fix round's follow-ups are recorded once, after its pull request was found again and before the next review.
    expect(t.worker.advanceRecordFollowUps.mock.calls).toEqual([[ACCOUNT, "fix-1"]]);
    for (const o of secondRound) expect(o).toBeGreaterThan(t.worker.advanceRecordFollowUps.mock.invocationCallOrder[0]!);
  });

  it("is never asked for the reviewers' runs, nor for a fix round that did not succeed", async () => {
    const clean = setup(fresh());
    await workItemAdvanceWorkflow(ARGS);
    expect(clean.worker.advanceDecision).not.toHaveBeenCalled();
    for (const status of ["failed", "timed_out", "cancelled"]) {
      const t = setup(fixing({ fixOutcome: { status, done: true, envelope: null } }));
      await workItemAdvanceWorkflow(ARGS);
      expect(t.worker.advanceDecision, status).not.toHaveBeenCalled();
      expect(t.worker.advanceRecordFollowUps, status).not.toHaveBeenCalled();
    }
  });

  it("parked: one stopped fact against the fix run, the workflow ends before another review starts, and no failed build is recorded", async () => {
    const t = setup(fixing({ decision: "parked" }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "waiting_on_answer" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, { kind: "stopped", dedupeKey: "decision:fix-1", code: "waiting_on_answer", runId: "fix-1" });
    expect(t.started.filter((s) => s.headSha === H2)).toEqual([]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
  });

  it.each<DecisionStepCode>(["item_halted", "halted_since_approval"])("%s ends the halted way", async (decision) => {
    const t = setup(fixing({ decision }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "halted" });
    expect(t.started.filter((s) => s.headSha === H2)).toEqual([]);
  });

  it.each<DecisionStepCode>(["none", "resolved", "refused"])("%s carries on to the next review", async (decision) => {
    const t = setup(fixing({ decision }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
  });
});

describe("the loop guard", () => {
  it("allows at least the maximum number of fix rounds, one more review, and a re-review after a moved head", async () => {
    const { readFileSync } = await import("node:fs");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "workItemAdvance.ts"), "utf8");
    const guard = Number(/const MAX_REVIEW_ROUNDS = (\d+);/.exec(src)![1]);
    expect(guard).toBeGreaterThanOrEqual(maxFixRounds() + 2);
  });
});

describe("the log carries fixed codes, ids and counts only", () => {
  it("no finding, summary or Spec text reaches a log line", async () => {
    const w = fresh({
      verdict: (role, head) => (head === H1 && role === "code-reviewer" ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["SECRET-FINDING"], summary: "SECRET-SUMMARY" } } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "SECRET-OTHER" } }),
      rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }],
    });
    setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(JSON.stringify(logs)).not.toMatch(/SECRET|SPEC BODY/);
  });
});

describe('"Check the build": an item at In progress with nothing running', () => {
  const EXEC_RUN = "66666666-6666-4666-8666-666666666666";
  const AT_BUILD: AdvanceItem = { ...AT_PR, stage: "in_progress", executorRunId: EXEC_RUN };

  it("a pull request is found: the item is moved to PR opened (the webhook never did) and the review follows in the same workflow", async () => {
    const t = setup(fresh(), AT_BUILD);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advancePrFound).toHaveBeenCalledWith(WHO, 41);
    expect(rolesOf(t.started).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledWith(WHO, 41);
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(out).toEqual({ status: "merged", detail: undefined });
    expect(logs.find((l) => l.event === "advance.build_checked")).toMatchObject({ found: true, pr: 41 });
  });

  it("no open pull request: the item goes to Needs human against the executor's newest run, the stop is a recorded fact, and no reviewer starts", async () => {
    const t = setup(fresh({ noPr: true }), AT_BUILD);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "failed", detail: "build_no_pull_request" });
    expect(t.worker.advanceBuildFailed).toHaveBeenCalledWith(ACCOUNT, ITEM, EXEC_RUN, "no_pull_request", ARGS.actionId);
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "build_no_pull_request", runId: EXEC_RUN }));
    expect(t.worker.advancePrFound).not.toHaveBeenCalled();
    expect(t.started).toEqual([]);
  });

  it("a lookup that failed decides nothing: the item is not sent to Needs human, and the stop says why", async () => {
    const t = setup(fresh({ githubDown: true }), AT_BUILD);
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "no_pr", detail: "github_unavailable" });
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    // The stop is recorded under the fixed code the card turns into "Couldn't check the build right now".
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_build_unavailable" }));
    expect(t.started).toEqual([]);
  });

  it("more than one open pull request on the branch is its own recorded stop, and decides nothing", async () => {
    const t = setup(fresh(), AT_BUILD);
    // Two pull requests from the same branch.
    setInstallationHttpForTests(async () => ({
      async request(req) {
        if (req.path === "/repos/acme/widgets/pulls") {
          const pr = (n: number) => ({ number: n, head: { sha: H1, ref: "fx/issue-7", repo: { full_name: "acme/widgets" } }, base: { ref: "main" } });
          return { status: 200, body: [pr(41), pr(42)] };
        }
        return { status: 404, body: {} };
      },
    }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "no_pr", detail: "ambiguous_pr" });
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_build_ambiguous" }));
  });

  it("a review context that cannot load (the Spec changed) is also a visible, undecided stop", async () => {
    const t = setup(fresh({ loadReview: { ok: false, reason: "no_spec" } }), AT_BUILD);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "check_build_no_spec" });
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_build_unavailable" }));
  });

  it("an item with no executor run at all still goes to Needs human (recorded with no run), as live did", async () => {
    const t = setup(fresh({ noPr: true }), { ...AT_BUILD, executorRunId: null });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "build_no_pull_request" });
    expect(t.worker.advanceBuildFailed).toHaveBeenCalledWith(ACCOUNT, ITEM, null, "no_pull_request", ARGS.actionId);
    const stop = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]).find((e) => e.kind === "stopped")!;
    expect(stop).toMatchObject({ code: "build_no_pull_request" });
    expect(stop.runId).toBeUndefined();
  });

  it("a pull request found for an item that is no longer in a pull-request stage (closed meanwhile) is not reviewed", async () => {
    const t = setup(fresh(), AT_BUILD);
    t.worker.advancePrFound.mockResolvedValue({ status: "unchanged", stage: "closed" });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "unchanged", detail: "closed" });
    expect(t.started).toEqual([]);
  });
});

describe("Build again: an item at Needs a person that still has its Spec", () => {
  const STUCK: AdvanceItem = { ...AT_PR, stage: "needs_human", executorRunId: "66666666-6666-4666-8666-666666666666" };
  const BUILD_RUN = "77777777-7777-4777-8777-777777777777";

  function build(w: World) {
    const t = setup(w, STUCK);
    t.worker.advanceBuild.mockResolvedValue({ status: "started", runId: BUILD_RUN, branch: "fx/issue-7" });
    const outcome = t.worker.advanceRunOutcome.getMockImplementation()!;
    t.worker.advanceRunOutcome.mockImplementation(async (a: string, runId: string) => (runId === BUILD_RUN ? { status: "succeeded", done: true, envelope: { summary: "rebuilt" } } : outcome(a, runId)));
    return t;
  }

  it("a pull request still open for the issue's branch: nothing is started, the stop is a recorded fact naming the pull request, and the item stays where it is", async () => {
    const t = build(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "rebuild_pr_open" });
    expect(t.worker.advanceBuild).not.toHaveBeenCalled();
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(t.started).toEqual([]);
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "rebuild_pr_open", prNumber: 41 }));
  });

  it("no pull request open: the build starts as for Spec ready, pinned to the Spec version, after the lookup", async () => {
    const t = build(fresh({ noPr: true }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceBuild).toHaveBeenCalledWith(WHO, ARGS.actionId, 3);
    expect(t.requests.some((r) => r.method === "GET" && r.path === "/repos/acme/widgets/pulls")).toBe(true);
    expect(out.status).toBe("built");
    expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ code: "rebuild_pr_open" }));
  });

  it("the Spec version the approval carried is what the rebuild is pinned to", async () => {
    const t = build(fresh({ noPr: true }));
    await workItemAdvanceWorkflow({ ...ARGS, specVersion: 2 });
    expect(t.worker.advanceBuild).toHaveBeenCalledWith(WHO, ARGS.actionId, 2);
  });

  it("a lookup that failed decides nothing: no build is started on a guess, and the stop says the check was unavailable", async () => {
    const t = build(fresh({ githubDown: true }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "rebuild_check_unavailable" });
    expect(t.worker.advanceBuild).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "rebuild_check_unavailable" }));
  });

  it("more than one open pull request on the branch is the same undecided stop", async () => {
    const t = build(fresh());
    setInstallationHttpForTests(async () => ({
      async request(req) {
        if (req.path === "/repos/acme/widgets/pulls") {
          const pr = (n: number) => ({ number: n, head: { sha: H1, ref: "fx/issue-7", repo: { full_name: "acme/widgets" } }, base: { ref: "main" } });
          return { status: 200, body: [pr(41), pr(42)] };
        }
        return { status: 404, body: {} };
      },
    }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "rebuild_check_unavailable" });
    expect(t.worker.advanceBuild).not.toHaveBeenCalled();
  });

  it("a build the worker refuses (no model key) leaves the item at Needs a person, as a spec_ready build leaves it at Spec ready", async () => {
    const t = build(fresh({ noPr: true }));
    t.worker.advanceBuild.mockResolvedValue({ status: "refused", reason: "start_no_model" });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "build_refused:start_no_model" });
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
  });
});

describe("a runner run's pull request is the one its done recorded (D#6 C25 section 1.2)", () => {
  const RUN_BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g2";
  const recorded = { number: 41, branch: RUN_BRANCH };
  const runner = (over: Partial<World> = {}) => fresh({ mode: "runner_local", recorded, ...over });
  const RUNNER_PR: AdvanceItem = { ...AT_PR, executionMode: "runner_local", recordedPr: recorded };
  const listCalls = (reqs: InstallationHttpRequest[]) => reqs.filter((r) => r.path === "/repos/acme/widgets/pulls");

  it("a recorded branch that is not fx/issue-<n> is found and reviewed: the reviewers are told that branch and GitHub is never asked for the issue's", async () => {
    const t = setup(runner());
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "merged", detail: undefined });
    // R3c: a runner repo's file list has paths and no patches, so the security reviewer is required as well.
    expect(rolesOf(t.started).sort()).toEqual(["acceptance-tester", "code-reviewer", "security-reviewer"]);
    for (const req of t.started) {
      expect(req.prompt).toContain(`Its branch is ${RUN_BRANCH};`);
      // D#6 R4d-4a (C33): a runner repo's reviewers are told the workspace is already at the head (detached), with no fetch or checkout.
      expect(req.prompt).toContain(`already checked out at commit ${H1}, with a detached HEAD`);
      expect(req.prompt).toContain("git diff origin/main...HEAD");
      for (const banned of ["git fetch", "git checkout", "git push", "api.github.com", "/pulls", "--force"]) expect(req.prompt, banned).not.toContain(banned);
      expect(req.expectedExecutionMode).toBe("runner_local");
      expect(req.prompt).not.toContain("fx/issue-7");
    }
    // The pull request is found with the list call (A3) for the recorded branch, and the issue's branch is never asked for.
    expect(listCalls(t.requests).map((r) => r.query)).toEqual([{ state: "open", head: `acme:${RUN_BRANCH}`, per_page: 5 }]);
    expect(t.requests.some((r) => r.path === "/repos/acme/widgets/pulls/41")).toBe(false);
    expect(JSON.stringify(t.requests)).not.toContain("fx/issue-7");
    // The files came from the fixed GraphQL document, not from the REST file list (which carries patches).
    expect(t.requests.some((r) => r.path.endsWith("/files"))).toBe(false);
    expect(t.requests.some((r) => r.method === "POST" && r.path === "/graphql")).toBe(true);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledWith(WHO, 41);
  });

  it("D#6 R4d-1: the fix round of a runner repo is the runner variant (stay on the checked-out branch, commit, no push, no GitHub call) and names the mode it was built for; a sandbox repo's keeps the push", async () => {
    const needsFix = (role: string, head: string) =>
      head === H1 && role === "code-reviewer" ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["src/a.ts:3 - off by one"], summary: "one problem" } } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } };
    const rounds = [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }];
    const t = setup(runner({ verdict: needsFix, rounds }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    const req = t.worker.advanceStartFix.mock.calls[0]![1];
    expect(req.expectedExecutionMode).toBe("runner_local");
    for (const banned of ["git push", "git checkout", "git reset", "git fetch", "checkout -b", "api.github.com", "/pulls", "--force"]) expect(req.prompt, banned).not.toContain(banned);
    expect(req.prompt).toContain("Do not push");
    expect(req.prompt).toContain("src/a.ts:3 - off by one");

    const s = setup(fresh({ verdict: needsFix, rounds }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    const sandboxReq = s.worker.advanceStartFix.mock.calls[0]![1];
    expect(sandboxReq.expectedExecutionMode).toBe("sandbox");
    expect(sandboxReq.prompt).toContain("git push origin fx/issue-7");
  });

  it("the fix round of a runner repo never names the issue's branch (it works on the checked-out one)", async () => {
    const needsFix = (role: string, head: string) =>
      head === H1 && role === "code-reviewer" ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["src/a.ts:3 - off by one"], summary: "one problem" } } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } };
    const t = setup(runner({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    const req = t.worker.advanceStartFix.mock.calls[0]![1];
    expect(req.prompt).not.toContain("fx/issue-7");
    expect(req.prompt).not.toContain(RUN_BRANCH);
  });

  it("no record: the review fails closed as no_open_pr, starts no reviewer and never looks up the issue's branch", async () => {
    const t = setup(runner({ recorded: null }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "no_pr", detail: "no_open_pr" });
    expect(t.started).toEqual([]);
    expect(t.requests).toEqual([]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("no record and 'Check the build': the item goes to Needs human and no reviewer starts", async () => {
    const t = setup(runner({ recorded: null }), { ...RUNNER_PR, recordedPr: null, stage: "in_progress", executorRunId: "66666666-6666-4666-8666-666666666666" });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "build_no_pull_request" });
    expect(t.started).toEqual([]);
    expect(t.requests).toEqual([]);
  });

  it("a recorded pull request that GitHub no longer has open ends the same way, and a GitHub error decides nothing", async () => {
    const gone = setup(runner({ noPr: true }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "no_pr", detail: "no_open_pr" });
    expect(gone.started).toEqual([]);
    const down = setup(runner({ githubDown: true }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "no_pr", detail: "github_unavailable" });
    expect(down.started).toEqual([]);
  });

  it("Build again for a runner repository looks at the recorded pull request, not the issue's branch: an open one stops it, none lets the build start", async () => {
    const STUCK: AdvanceItem = { ...RUNNER_PR, stage: "needs_human", executorRunId: "66666666-6666-4666-8666-666666666666" };
    const open = setup(runner(), STUCK);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "rebuild_pr_open" });
    expect(open.worker.advanceBuild).not.toHaveBeenCalled();
    expect(JSON.stringify(open.requests)).not.toContain("fx/issue-7");
    const none = setup(runner({ recorded: null }), { ...STUCK, recordedPr: null });
    none.worker.advanceBuild.mockResolvedValue({ status: "refused", reason: "start_no_model" });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "build_refused:start_no_model" });
    expect(none.worker.advanceBuild).toHaveBeenCalledTimes(1);
    expect(none.requests).toEqual([]);
  });

  it("a sandbox repository is unchanged: found by fx/issue-<n>, prompts name it, and a stray recorded pull request is not used", async () => {
    const t = setup(fresh({ recorded }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(listCalls(t.requests)).toHaveLength(1);
    expect(t.requests.some((r) => r.path === "/repos/acme/widgets/pulls/41")).toBe(false);
    for (const req of t.started) expect(req.prompt).toContain("Its branch is fx/issue-7;");
    // D#6 R4d-4a (C33): the reviewers' prompt is the sandbox variant, and says which mode it was built for. The platform fetches and checks the
    // commit out before the agent starts, so the prompt names it and asks for no checkout.
    for (const req of t.started) {
      expect(req.prompt).toContain(`already checked out at commit ${H1}.`);
      expect(req.prompt).toContain(`git diff --no-ext-diff --no-textconv origin/main...${H1}`);
      expect(req.prompt).not.toContain("git checkout");
      expect(req.prompt).not.toContain("detached HEAD");
      expect(req.expectedExecutionMode).toBe("sandbox");
    }
  });
});

/**
 * D#6 C29 section 3.1: the build waits for the webhook to move the item, and a runner's pull request body carries no issue
 * reference, so the webhook never does. After the grace polls the build runs the same lookup "Check the build" uses.
 */
describe("the build finds the pull request itself when the webhook did not move the item (D#6 C29 section 3.1)", () => {
  const RUN_BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
  const recorded = { number: 41, branch: RUN_BRANCH };
  const SPEC_READY: AdvanceItem = { ...AT_PR, stage: "spec_ready", kind: "bug", executionMode: "runner_local", recordedPr: null };
  const PR_GRACE_POLLS = 9;

  /** The item reads Spec ready at the load and In progress ever after (the webhook never moved it); the executor run ended `succeeded`. */
  function built(w: World, item: AdvanceItem = SPEC_READY) {
    const t = setup(w, item);
    let loads = 0;
    t.worker.advanceLoadItem.mockImplementation(async () => (++loads === 1 ? item : { ...item, stage: "in_progress" }));
    t.worker.advanceBuild.mockResolvedValue({ status: "started", runId: "run-b", branch: RUN_BRANCH });
    const reviewers = t.worker.advanceRunOutcome.getMockImplementation()!;
    t.worker.advanceRunOutcome.mockImplementation(async (account: string, runId: string) => (runId === "run-b" ? { status: "succeeded", done: true, envelope: { summary: "I opened the pull request." } } : reviewers(account, runId)));
    return t;
  }

  it("a runner's pull request without 'Closes #N' is found through what its done recorded: the item moves to PR opened and the review follows", async () => {
    const t = built(fresh({ mode: "runner_local", recorded }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out).toEqual({ status: "merged", detail: undefined });
    // The webhook was given its whole grace period first.
    expect(world.sleeps).toBeGreaterThanOrEqual(PR_GRACE_POLLS);
    expect(t.worker.advancePrFound).toHaveBeenCalledWith(WHO, 41);
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(rolesOf(t.started).sort()).toEqual(["acceptance-tester", "code-reviewer", "security-reviewer"]);
    // It was found through the recorded branch (the list call), never searched for by the issue's branch.
    expect(t.requests.some((r) => r.path === "/repos/acme/widgets/pulls/41")).toBe(false);
    expect(t.requests.filter((r) => r.path === "/repos/acme/widgets/pulls").every((r) => r.query?.head === `acme:${RUN_BRANCH}`)).toBe(true);
  });

  it("none recorded and none open ends at Needs human as no_pull_request, as before", async () => {
    const t = built(fresh({ mode: "runner_local", recorded: null }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "build_no_pull_request" });
    expect(t.worker.advanceBuildFailed).toHaveBeenCalledWith(ACCOUNT, ITEM, "run-b", "no_pull_request");
    expect(t.worker.advancePrFound).not.toHaveBeenCalled();
    expect(t.started).toEqual([]);
  });

  it("a recorded pull request that GitHub no longer has open is the same end", async () => {
    const t = built(fresh({ mode: "runner_local", recorded, noPr: true }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "build_no_pull_request" });
    expect(t.worker.advancePrFound).not.toHaveBeenCalled();
  });

  it("a lookup that failed decides nothing: the existing 'could not check' stop, and the item is not sent to Needs human", async () => {
    const t = built(fresh({ mode: "runner_local", recorded, githubDown: true }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "no_pr", detail: "github_unavailable" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_build_unavailable" }));
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(t.worker.advancePrFound).not.toHaveBeenCalled();
  });

  it("a review context that cannot be loaded stops the same way", async () => {
    const t = built(fresh({ mode: "runner_local", recorded, loadReview: { ok: false, reason: "spec_changed" } }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "failed", detail: "check_build_spec_changed" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "check_build_unavailable" }));
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
  });

  it("every mode: a sandbox build whose webhook was lost is picked up by fx/issue-<n>", async () => {
    const t = built(fresh(), { ...SPEC_READY, executionMode: "sandbox" });
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advancePrFound).toHaveBeenCalledWith(WHO, 41);
    expect(t.requests.find((r) => r.path === "/repos/acme/widgets/pulls")!.query).toMatchObject({ head: "acme:fx/issue-7" });
  });

  it("when the webhook already moved the item, no lookup is made", async () => {
    const t = built(fresh({ mode: "runner_local", recorded }));
    let loads = 0;
    t.worker.advanceLoadItem.mockImplementation(async () => (++loads === 1 ? SPEC_READY : { ...SPEC_READY, stage: "pr_opened" }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advancePrFound).not.toHaveBeenCalled();
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
  });
});

// A reviewer run that ended without a verdict (killed at a memory limit, a lost runner, cancelled) is never used as one: it is run again on the same head.
describe("reviewers that end without a verdict", () => {
  const PASS = { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } };
  const OOM = { status: "failed", envelope: null, failureReason: "resource_limit" };
  const stepsOf = (started: AdvanceRunRequest[], role: string) => started.filter((s) => s.role === role).map((s) => s.step);

  it("an earlier round's failed and cancelled reviewers are run again on the same head; the genuine pass on that head is reused, and the item merges", async () => {
    // The live case: security passed, the code reviewer was killed at its memory limit, the acceptance tester was cancelled; then Approve again.
    const first = new Set([reviewStep(H1, "code-reviewer"), reviewStep(H1, "acceptance-tester")]);
    const w = fresh({
      tier: "critical",
      listRuns: true,
      realDecide: true,
      verdict: (role, _head, step) => (!first.has(step) ? PASS : role === "code-reviewer" ? OOM : { status: "cancelled", envelope: null }),
    });
    const t = setup(w);
    for (const role of ["code-reviewer", "acceptance-tester", "security-reviewer"]) await t.worker.advanceStartRun({ step: reviewStep(H1, role), role, headSha: H1 } as AdvanceRunRequest);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    // Each re-run is a NEW key on the same head (the next attempt), so it can never land on the run that ended without a verdict.
    expect(stepsOf(t.started, "code-reviewer")).toEqual([reviewStep(H1, "code-reviewer"), reviewStep(H1, "code-reviewer", 0, 1)]);
    expect(stepsOf(t.started, "acceptance-tester")).toEqual([reviewStep(H1, "acceptance-tester"), reviewStep(H1, "acceptance-tester", 0, 1)]);
    expect(stepsOf(t.started, "security-reviewer")).toEqual([reviewStep(H1, "security-reviewer")]);
    const input = t.worker.advanceRecordRound.mock.calls[0]![1];
    expect(input.verdicts.map((v) => [v.role, v.verdict, v.noVerdict ?? false])).toEqual([["code-reviewer", "pass", false], ["acceptance-tester", "pass", false], ["security-reviewer", "pass", false]]);
    expect(input.verdicts.find((v) => v.role === "security-reviewer")!.runId).toBe("run-3-security-reviewer");
    expect(logs.filter((l) => l.event === "advance.review_rerun").map((l) => [l.role, l.reason])).toEqual([["code-reviewer", "resource_limit"], ["acceptance-tester", "cancelled"]]);
    // The activity shows each re-run as its own start.
    const startedKeys = t.worker.advanceRecordEvent.mock.calls.map((c) => c[1]).filter((e) => e.kind === "review_started").map((e) => (e as { dedupeKey?: string }).dedupeKey);
    expect(startedKeys).toEqual(expect.arrayContaining([`review:${H1}:code-reviewer:s1`, `review:${H1}:acceptance-tester:s1`]));
  });

  it("a succeeded run that left no verdict is run again too", async () => {
    let calls = 0;
    const w = fresh({ listRuns: true, realDecide: true, verdict: (role) => (role === "code-reviewer" && calls++ === 0 ? { status: "succeeded", envelope: { summary: "no verdict here" } } : PASS) });
    const t = setup(w);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(stepsOf(t.started, "code-reviewer")).toHaveLength(2);
  });

  it("a genuine fail is not run again and stops at reviewer_fail", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: (role) => (role === "code-reviewer" ? { status: "succeeded", envelope: { verdict: "fail" } } : PASS) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_fail" });
    expect(stepsOf(t.started, "code-reviewer")).toHaveLength(1);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.every((v) => v.noVerdict === undefined)).toBe(true);
  });

  it("a genuine needs-fix still starts a fix round, and is not run again on its head", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: (role, head) => (role === "code-reviewer" && head === H1 ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["x"] } } : PASS) }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    expect(stepsOf(t.started, "code-reviewer").filter((s) => s.startsWith(`review:${H1}:`))).toEqual([reviewStep(H1, "code-reviewer")]);
  });

  it("a reviewer that keeps ending without a verdict is run again ONCE on the head (two runs), then the item goes to a person, named, with how it ended", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: (role) => (role === "code-reviewer" ? OOM : PASS) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_no_verdict" });
    expect(stepsOf(t.started, "code-reviewer")).toEqual(Array.from({ length: noVerdictEndsBound() }, (_, i) => reviewStep(H1, "code-reviewer", 0, i)));
    expect(noVerdictEndsBound()).toBe(2);
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.find((x) => x.role === "code-reviewer")).toMatchObject({ verdict: "fail", noVerdict: true, endCode: "resource_limit" });
    expect(logs.find((l) => l.event === "advance.stopped")).toMatchObject({ reason: "reviewer_no_verdict", roles: "code-reviewer", ends: "resource_limit" });
  });

  it("a reviewer stopped at the turn limit is not run again, and is neither a pass nor a fail: the item goes to a person", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: (role) => (role === "code-reviewer" ? { ...OOM, failureReason: "turn_limit" } : PASS) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_no_verdict" });
    expect(stepsOf(t.started, "code-reviewer")).toEqual([reviewStep(H1, "code-reviewer", 0, 0)]);
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.find((x) => x.role === "code-reviewer")).toMatchObject({ noVerdict: true, endCode: "turn_limit" });
  });

  it("the re-run's prompt names how the first run ended; the first run's prompt does not, and both say to write nothing after the block", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: (role) => (role === "code-reviewer" ? OOM : PASS) }));
    await workItemAdvanceWorkflow(ARGS);
    const prompts = t.worker.advanceStartRun.mock.calls.map((c) => c[0] as AdvanceRunRequest).filter((r) => r.role === "code-reviewer").map((r) => r.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("gave no verdict");
    expect(prompts[1]).toContain("Your previous run on this commit gave no verdict: it ended early (resource limit)");
    for (const p of prompts) expect(p).toContain("write nothing after the block");
  });

  it("a run that SUCCEEDED with no verdict block is run again once, the prompt says it finished without the block, and a second such run stops with reviewer_no_verdict", async () => {
    const NO_BLOCK = { status: "succeeded", envelope: {} };
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: (role) => (role === "acceptance-tester" ? NO_BLOCK : PASS) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_no_verdict" });
    const prompts = t.worker.advanceStartRun.mock.calls.map((c) => c[0] as AdvanceRunRequest).filter((r) => r.role === "acceptance-tester").map((r) => r.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("it finished without a final verdict block");
    expect(logs.find((l) => l.event === "advance.stopped")).toMatchObject({ reason: "reviewer_no_verdict", roles: "acceptance-tester", ends: "succeeded" });
  });

  it("a spending limit that denies a re-run is a pause, not a missing verdict", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: (role) => (role === "code-reviewer" ? OOM : PASS) }));
    const real = t.worker.advanceStartRun.getMockImplementation()!;
    t.worker.advanceStartRun.mockImplementation(async (req: AdvanceRunRequest) => (req.step.endsWith(":s1") ? ({ ok: false, reason: "account_budget_reached" } as never) : real(req)));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out.detail ?? "").toContain("account_budget_reached");
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
  });
});

// Approve at Needs a person after a reviewer kept ending without a verdict: the open pull request is reviewed again (the table's `no_verdict_hold`).
describe("Approve after a reviewer gave up (Needs a person, reviewer_no_verdict)", () => {
  const HELD: AdvanceItem = { ...AT_PR, stage: "needs_human", reviewHold: true, executorRunId: "66666666-6666-4666-8666-666666666666" };
  const PASS = { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } };
  const OOM = { status: "failed", envelope: null, failureReason: "resource_limit" };
  const reviewerSteps = (started: AdvanceRunRequest[], role: string) => started.filter((s) => s.role === role).map((s) => s.step);

  it("the pull request is still open: the reviewers check its latest commit, nothing is built, and the item can merge", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, verdict: () => PASS }), HELD);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(t.worker.advanceBuild).not.toHaveBeenCalled();
    expect(reviewerSteps(t.started, "code-reviewer")).toEqual([reviewStep(H1, "code-reviewer")]);
    expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ code: "rebuild_pr_open" }));
  });

  it("no pull request is open: the lookup falls back to Build again, as before", async () => {
    const t = setup(fresh({ noPr: true }), HELD);
    t.worker.advanceBuild.mockResolvedValue({ status: "started", runId: "77777777-7777-4777-8777-777777777777", branch: "fx/issue-7" });
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceBuild).toHaveBeenCalled();
    expect(t.started).toEqual([]);
  });

  it("any other cause (no hold): an open pull request still stops the rebuild, nothing started", async () => {
    const t = setup(fresh(), { ...HELD, reviewHold: false });
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "rebuild_pr_open" });
    expect(t.started).toEqual([]);
    expect(t.worker.advanceBuild).not.toHaveBeenCalled();
  });

  it("a reviewer that gives up again goes back to a person, bounded by the STORED count: stored ends at the bound mean the one end in this workflow is not re-run (a workflow restarted by a spending-limit pause starts its own count at 1)", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, storedNoVerdict: { "code-reviewer": noVerdictEndsBound() }, verdict: (role) => (role === "code-reviewer" ? OOM : PASS) }), HELD);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "reviewer_no_verdict" });
    expect(reviewerSteps(t.started, "code-reviewer")).toEqual([reviewStep(H1, "code-reviewer")]);
  });

  it("with fewer stored ends than the bound the reviewer is run again (the stored count is a floor under the workflow's own, never a replacement)", async () => {
    const t = setup(fresh({ listRuns: true, realDecide: true, storedNoVerdict: { "code-reviewer": 1 }, verdict: (role, _h, step) => (role === "code-reviewer" && step === reviewStep(H1, "code-reviewer") ? OOM : PASS) }), HELD);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(reviewerSteps(t.started, "code-reviewer")).toEqual([reviewStep(H1, "code-reviewer"), reviewStep(H1, "code-reviewer", 0, 1)]);
  });
});

// Request changes: a person's note waits for its fix round, which the driver starts before any review (the reviewers had passed).
describe("Request changes: a person's fix round comes first", () => {
  const AT_CHANGES: AdvanceItem = { ...AT_PR, stage: "changes_requested" };
  const PASS = { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } };

  it("the fix round starts on the pull request's current head, marked as the person's, numbered after the rounds already used; then the reviewers check the NEW head and the merge is checked", async () => {
    const t = setup(fresh({ personRequest: true, fixRoundsStarted: 1, listRuns: true, realDecide: true, verdict: () => PASS }), AT_CHANGES);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    const [who, req] = t.worker.advanceStartFix.mock.calls[0]!;
    expect(who).toEqual(WHO);
    expect(req).toMatchObject({ issue: 7, headSha: H1, round: 2, person: true, actionId: ARGS.actionId, reviewer: "acceptance" });
    expect(req.failingRunId).toBeUndefined();
    expect(req.prompt.startsWith("You are the executor. A person who owns this work asked for changes on pull request #41")).toBe(true);
    expect(req.prompt).not.toContain("REVIEWER FINDINGS:");
    // No reviewer ran on the head the person asked about; both ran on the head the fix pushed.
    expect(t.started.filter((s) => s.headSha === H1)).toEqual([]);
    expect(t.started.filter((s) => s.headSha === H2).map((s) => s.role).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    // D#483 S5-b2d-1: the person's succeeded fix round records its follow-ups once, before the new head is reviewed.
    expect(t.worker.advanceRecordFollowUps.mock.calls).toEqual([[ACCOUNT, "fix-2"]]);
  });

  it("a reviewer that asked for changes on that same head has its findings passed alongside the note", async () => {
    const asks = (role: string, head: string) => (role === "code-reviewer" && head === H1 ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["src/a.ts:3 - wrong word"], summary: "one" } } : PASS);
    const w = fresh({ listRuns: true, realDecide: true, verdict: asks, fixPushes: null });
    const t = setup(w, AT_CHANGES);
    // A first review of H1 leaves the code reviewer's needs-fix keyed on that head; its fix is refused, so the item waits for a person.
    w.fix = { ok: false, reason: "resume_failed" };
    await workItemAdvanceWorkflow(ARGS);
    w.fix = { ok: true };
    w.fixPushes = H2;
    w.personRequest = true;
    t.worker.advanceStartFix.mockClear();
    expect((await workItemAdvanceWorkflow({ ...ARGS, actionId: "66666666-6666-4666-8666-666666666666" })).status).toBe("merged");
    const req = t.worker.advanceStartFix.mock.calls[0]![1];
    expect(req.person).toBe(true);
    expect(req.reviewer).toBe("code");
    expect(req.prompt).toContain("REVIEWER FINDINGS:");
    expect(req.prompt).toContain("src/a.ts:3 - wrong word");
  });

  it("the findings of a review that did not finish go with the person's request: nothing else would hand them on", async () => {
    const asks = (role: string, head: string) => (role === "code-reviewer" && head === H1 ? { status: "succeeded", envelope: { verdict: "review_incomplete", said_verdict: "pass", findings: ["(found by the first run) src/a.ts:3 - wrong word"], unverifiable: [{ criterion: "O1: not run", reason: "left open" }], summary: "one" } } : PASS);
    const w = fresh({ listRuns: true, verdict: asks, fixPushes: H2, personRequest: true });
    const t = setup(w, AT_CHANGES);
    // The runs of H1 are there from before the person asked.
    w.personRequest = false;
    w.fix = { ok: false, reason: "resume_failed" };
    await workItemAdvanceWorkflow(ARGS);
    w.fix = { ok: true };
    w.personRequest = true;
    t.worker.advanceStartFix.mockClear();
    await workItemAdvanceWorkflow({ ...ARGS, actionId: "66666666-6666-4666-8666-666666666666" });
    const req = t.worker.advanceStartFix.mock.calls[0]![1];
    expect(req.person).toBe(true);
    expect(req.prompt).toContain("REVIEWER FINDINGS:");
    expect(req.prompt).toContain("src/a.ts:3 - wrong word");
  });

  it("a fix that pushes nothing stops for a person: nothing is reviewed or merged", async () => {
    const t = setup(fresh({ personRequest: true, fixPushes: null }), AT_CHANGES);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "person_fix_pushed_nothing" });
    expect(t.started).toEqual([]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "fix_pushed_nothing", code: "person_request" }));
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "person_fix_pushed_nothing" }));
  });

  it("a spending limit makes it wait like any fix round, and asks again as a new attempt; nothing is reviewed meanwhile", async () => {
    const w = fresh({ personRequest: true });
    const t = setup(w, AT_CHANGES);
    let asks = 0;
    t.worker.advanceStartFix.mockImplementation(async (_who: unknown, req: AdvanceFixRequest) => {
      asks += 1;
      if (asks === 1) return { ok: false as const, reason: "account_budget_reached" };
      w.head = H2;
      return { ok: true as const, runId: `fix-${req.round}` };
    });
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    const calls = t.worker.advanceStartFix.mock.calls.map((c) => c[1]);
    expect(calls.map((r) => r.spendAttempt)).toEqual([undefined, 1]);
    expect(calls.every((r) => r.person === true)).toBe(true);
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stage_waiting", stage: "fix_round", code: "account_budget_reached" }));
  });

  it("a refused start (the fix-round limit, among others) ends with the refusal recorded and nothing reviewed", async () => {
    const t = setup(fresh({ personRequest: true, fix: { ok: false, reason: "max_fix_rounds" } }), AT_CHANGES);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_refused", detail: "max_fix_rounds" });
    expect(t.started).toEqual([]);
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "max_fix_rounds" }));
  });

  // D#598 P1g-3a-2: an item at Needs a person after a refused update, whose "someone pushed" request a person answered (Replace or Keep).
  describe("an answer to a refused update's request starts ONE fix round before any review", () => {
    it("the round is the person's, on the current head, numbered after the rounds used; then the reviewers check the new head and the merge is checked", async () => {
      const t = setup(fresh({ branchAnswer: true, fixRoundsStarted: 1, listRuns: true, realDecide: true, verdict: () => PASS }), AT_CHANGES);
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      const req = t.worker.advanceStartFix.mock.calls[0]![1];
      expect(req).toMatchObject({ headSha: H1, round: 2, person: true });
      // The Replace round's prompt is the fixed sentence: nothing about a person's request or a note, no findings. Only this round carries it.
      expect(req.prompt.startsWith("You are the executor. An earlier fix round finished on pull request #41")).toBe(true);
      expect(req.prompt).toContain("a person agreed to replace");
      expect(req.prompt).not.toMatch(/person who owns|their note|REVIEWER FINDINGS/);
      expect(t.started.filter((s) => s.headSha === H1)).toEqual([]);
      expect(t.started.filter((s) => s.headSha === H2).length).toBeGreaterThan(0);
    });

    it("a round with nothing to add is not a failure (the refused round's change is already on the branch): the review follows on the same head, with no stop", async () => {
      const t = setup(fresh({ branchAnswer: true, fixPushes: null, listRuns: true, realDecide: true, verdict: () => PASS }), AT_CHANGES);
      expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
      expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
      expect(t.started.filter((s) => s.headSha === H1).length).toBeGreaterThan(0);
      expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ code: "person_fix_pushed_nothing" }));
    });

    it("rounds used up: the stop has its own code, nothing is reviewed, the answer is not spent", async () => {
      const t = setup(fresh({ branchAnswer: true, fix: { ok: false, reason: "max_fix_rounds" } }), AT_CHANGES);
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "fix_refused", detail: "max_fix_rounds" });
      expect(t.started).toEqual([]);
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "branch_answer_rounds_used" }));
    });
  });

  it("with no request pending, Continue the review runs the reviewers first, as before", async () => {
    const t = setup(fresh(), AT_CHANGES);
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.started.filter((s) => s.headSha === H1).length).toBeGreaterThan(0);
  });
});


describe("a merge handed to the customer's runner (merge_delegated): the workflow waits for the order, and only the order's end decides", () => {
  const delegated = { outcome: "merge_delegated", reasons: [] as string[], status: "posted" };
  const open = { state: "open", code: null };

  it("waits (a durable sleep, then one read of the order) until GitHub, read by the cloud, says merged: the workflow ends merged", async () => {
    const t = setup(fresh({ gates: [delegated], orders: [open, open, { state: "merged", code: "merged" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceMergeOrder).toHaveBeenCalledTimes(3);
    expect(t.worker.advanceMergeOrder).toHaveBeenCalledWith(WHO);
    expect(world.sleeps).toBe(2);
    expect(logs.find((l) => l.event === "advance.merge_order")).toMatchObject({ state: "merged" });
  });

  // D#694 B7-1: the runner put the pull request in GitHub's merge queue and the cloud saw the entry. The merge is recorded from GitHub's own events (B6), so the wait ends
  // without a stop and without a merged result.
  it("an order the runner enqueued ends the wait as waiting (merge_enqueued): no stop for a person, no merged result", async () => {
    const t = setup(fresh({ gates: [delegated], orders: [open, { state: "enqueued", code: "enqueued" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "waiting", detail: "merge_enqueued" });
    expect(t.worker.advanceMergeOrder).toHaveBeenCalledTimes(2);
    expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "merge_gate", code: "ready_human_merges" }));
    expect(logs.find((l) => l.event === "advance.merge_order")).toMatchObject({ state: "enqueued" });
  });

  it("the merge-only re-check path waits the same way", async () => {
    const t = setup(fresh({ mergeOnly: [{ decision: "all_passed" }], gates: [delegated], orders: [open, { state: "merged", code: "merged" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(t.worker.advanceMergeOrder).toHaveBeenCalledTimes(2);
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
  });

  it("a head that moved (the order ended head_moved or was superseded) goes back to the review loop: the gate is asked again on the new head", async () => {
    const t = setup(fresh({ head: H1, gates: [delegated, { outcome: "merged", reasons: [], status: "posted" }], orders: [open, { state: "head_moved", code: "public_head_moved" }], rounds: [{ decision: "all_passed", round: 0 }] }));
    const out = await workItemAdvanceWorkflow(ARGS);
    expect(out.status).toBe("merged");
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(2);
  });

  it("a block the go phase found (the gate already recorded its reasons) ends ready_human_merges with the order's code and writes no second event", async () => {
    const t = setup(fresh({ gates: [delegated], orders: [open, { state: "blocked", code: "ci_not_green", gateRecorded: true }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "ci_not_green" });
    expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "merge_gate" }));
  });

  it("a stop the gate never saw is recorded as the gate's own fact, so the card says why: a claim-time takeover or pairing change, a go phase that was refused or found the pull request closed, a failed order, a timeout", async () => {
    const cases = [
      ["blocked", "public_branch_person_managed"],
      ["blocked", "pairing_changed"],
      ["blocked", "public_pr_not_open"],
      ["blocked", "no_pull_request"],
      ["blocked", "go_not_applicable"],
      ["failed", "runner_merge_failed"],
      ["failed", "runner_merge_timeout"],
      ["failed", "runner_report_mismatch"],
    ] as const;
    for (const [state, code] of cases) {
      const t = setup(fresh({ gates: [delegated], orders: [open, { state, code, gateRecorded: false }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: code });
      expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "merge_gate", code: "ready_human_merges", reasons: [code], headSha: H1, prNumber: 41 }));
    }
  });

  it("an order that does not exist is a stop, not a wait; a refused step is needs_human", async () => {
    const none = setup(fresh({ gates: [delegated], orders: [{ state: "none", code: null }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "runner_merge_failed" });
    expect(none.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ reasons: ["runner_merge_failed"] }));
    setup(fresh({ gates: [delegated], orders: [{ state: "refused", code: "item_halted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "needs_human", detail: "item_halted" });
  });

  it("the wait is bounded: an order that never ends stops the workflow with runner_merge_timeout after the poll limit, and the polling stops there", async () => {
    const t = setup(fresh({ gates: [delegated], orders: [open] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "runner_merge_timeout" });
    expect(t.worker.advanceMergeOrder).toHaveBeenCalledTimes(130);
    expect(world.sleeps).toBe(130);
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ reasons: ["runner_merge_timeout"] }));
  });

  it("the gate read CI a moment before GitHub settled it (no conflict round involved): CI alone blocking asks the gate again, and a later green answer merges", async () => {
    const noCi = { outcome: "ready_human_merges", reasons: ["ci_not_green"], status: "posted" };
    const t = setup(fresh({ gates: [noCi, noCi, { outcome: "merged", reasons: [], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
    expect(world.sleeps).toBeGreaterThanOrEqual(2);
  });

  it("a runner check not run beside unfinished CI is waited out too; a failed one is not", async () => {
    const waiting = { outcome: "ready_human_merges", reasons: ["ci_not_green", "check_not_run"], status: "posted" };
    const t = setup(fresh({ gates: [waiting, { outcome: "merged", reasons: [], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(2);
    const held = setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["ci_not_green", "check_failed"], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "ready_human_merges" });
    expect(held.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("CI is not the only reason: the gate is not asked again", async () => {
    const t = setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["ci_not_green", "overlap_unreviewed"], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toMatchObject({ status: "ready_human_merges" });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("no order is looked at unless the gate delegated: every other outcome ends exactly as before", async () => {
    const t = setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["ci_not_green"], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "ci_not_green" });
    expect(t.worker.advanceMergeOrder).not.toHaveBeenCalled();
  });
});

// D#519 MQ4-e2-b: the runner refused the merge call of a paired runner_local item (405) and the order ended with the runner's conflict verdict.
describe("a runner_local order that ended with a conflict verdict", () => {
  const delegated = { outcome: "merge_delegated", reasons: [] as string[], status: "posted" };

  it("a platform verdict starts the round from the order (not the hosted decision) and the workflow follows it to its end", async () => {
    conflict.runner = [{ state: "started" }];
    conflict.looks = [{ state: "waiting" }, { state: "merged" }];
    const t = setup(fresh({ gates: [delegated], orders: [{ state: "failed", code: "merge_conflict_runner" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(conflict.runnerStarts).toBe(1);
    expect(conflict.starts).toBe(0);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(logs.find((l) => l.event === "advance.merge_conflict")).toMatchObject({ state: "started" });
  });

  it("a capacity wait at the start is asked again after a durable sleep, through the same step", async () => {
    conflict.runner = [{ state: "waiting" }, { state: "started" }];
    conflict.looks = [{ state: "merged" }];
    setup(fresh({ gates: [delegated], orders: [{ state: "failed", code: "merge_conflict_runner" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(conflict.runnerStarts).toBe(2);
    expect(conflict.starts).toBe(0);
    expect(world.sleeps).toBe(1);
  });

  it("a foreign verdict is Needs a person with the merge_conflict stop (the item-22 sentence is recorded by the start); no round is waited on", async () => {
    conflict.runner = [{ state: "stopped", reason: "merge_conflict" }];
    const t = setup(fresh({ gates: [delegated], orders: [{ state: "failed", code: "merge_conflict_foreign" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "merge_conflict" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "merge_conflict" }));
    expect(conflict.waits).toBe(0);
  });

  it("a head that moved since the order (not applicable) leaves the order's own stop, recorded with its code", async () => {
    conflict.runner = [{ state: "not_applicable" }];
    const t = setup(fresh({ gates: [delegated], orders: [{ state: "failed", code: "merge_conflict_runner" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "merge_conflict_runner" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "merge_gate", reasons: ["merge_conflict_runner"] }));
  });

  it("an old runner's refused call (no verdict, code merge_call_refused) and any other failed order are today's stop: the start is never asked", async () => {
    for (const code of ["merge_call_refused", "runner_merge_failed", "runner_report_mismatch"]) {
      conflict.runnerStarts = 0;
      setup(fresh({ gates: [delegated], orders: [{ state: "failed", code }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: code });
      expect(conflict.runnerStarts, code).toBe(0);
    }
  });

  it("a round that cannot be followed ends at the same bound as the hosted round's, and the count is carried across the new order each pass asks for", async () => {
    conflict.runner = [{ state: "running" }];
    conflict.looks = [{ state: "none" }];
    setup(fresh({ gates: [delegated], orders: [{ state: "failed", code: "merge_conflict_runner" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "conflict_round_unreadable" });
    expect(conflict.waits).toBe(6);
  });
});

// D#483 S5-j2e-RUNNER: the plane-merge order was blocked for an overlap (the step reads the gate's reasons and the stored facts; its body is tested in lib/mergeQueueWait.test.ts).
describe("a runner_local order blocked for an overlap", () => {
  const delegated = { outcome: "merge_delegated", reasons: [] as string[], status: "posted" };
  const blocked = (code = "overlap_unreviewed") => ({ state: "blocked", code, gateRecorded: true });

  it("starts the round and follows it: the delta review passing asks the gate again (afterConflict), and the new order merges", async () => {
    conflict.orderReroute = [{ state: "started" }];
    conflict.looks = [{ state: "waiting" }, { state: "passed", headSha: "b".repeat(40) }];
    const t = setup(fresh({ gates: [delegated, delegated], orders: [blocked(), { state: "merged", code: null }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(conflict.orderReroutes).toBe(1);
    expect(conflict.runnerStarts).toBe(0);
    expect(logs.find((l) => l.event === "advance.merge_conflict")).toMatchObject({ state: "started" });
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["not applicable (another reason, a renumber, an old runner's block)", { state: "not_applicable" }, { status: "ready_human_merges", detail: "overlap_unreviewed" }],
    ["a stop for a person (no facts, a foreign commit, the bound)", { state: "stopped", reason: "overlap_unreviewed" }, { status: "needs_human", detail: "overlap_unreviewed" }],
  ])("%s: the stop is the order's, recorded under overlap_unreviewed", async (_name, start, result) => {
    conflict.orderReroute = [start];
    setup(fresh({ gates: [delegated], orders: [blocked()] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual(result);
  });

  // D#483 S5-j2e-RUNNER PR 4: the direct gate waits on a busy repository and asks again after an unreadable resource; the plane-order path does the same, bounded the same way.
  describe("a block that time clears: the order is asked for again, never a stop on the first answer", () => {
    it("busy twice, then merged: two waits, three gate asks, and no round is started", async () => {
      conflict.orderReroutes = 0;
      const t = setup(fresh({ gates: [delegated], orders: [blocked("merge_repo_busy"), blocked("merge_repo_busy"), { state: "merged", code: null }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
      expect(world.sleeps).toBe(2);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
      expect(conflict.orderReroutes).toBe(0);
    });

    it("always busy: asked again for the same hour as the direct gate (120 waits), then today's stop with the order's code", async () => {
      const t = setup(fresh({ gates: [delegated], orders: [blocked("merge_repo_busy")] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "merge_repo_busy" });
      expect(world.sleeps).toBe(120);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(121);
    });

    it("an unreadable resource is asked about once more: then merged, or the stop on the second answer", async () => {
      let t = setup(fresh({ gates: [delegated], orders: [blocked("ordered_resource_unreadable"), { state: "merged", code: null }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
      expect(world.sleeps).toBe(1);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(2);
      world.sleeps = 0;
      t = setup(fresh({ gates: [delegated], orders: [blocked("ordered_resource_unreadable")] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "ordered_resource_unreadable" });
      expect(world.sleeps).toBe(1);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(2);
    });

    it("the re-ask after a round keeps asking the round's own gate (afterConflict), not the plain one", async () => {
      conflict.orderReroute = [{ state: "started" }];
      conflict.looks = [{ state: "passed", headSha: "b".repeat(40) }];
      const t = setup(fresh({ gates: [delegated, delegated, delegated], orders: [blocked(), blocked("merge_repo_busy"), { state: "merged", code: null }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
    });
  });

  it("a head that moved since the order goes back to review", async () => {
    conflict.orderReroute = [{ state: "in_review" }];
    setup(fresh({ gates: [delegated], orders: [blocked()] }));
    await workItemAdvanceWorkflow(ARGS);
    // The review loop reads the head again (as the hosted path's `in_review` does) and asks the gate again, so the start is asked once per pass.
    expect(conflict.orderReroutes).toBeGreaterThanOrEqual(2);
  });

  it("a block for any other code never asks the start: today's stop, recorded with its code", async () => {
    for (const code of ["ci_not_green", "runner_ordered_unsupported", "ordered_resource_path_too_long"]) {
      conflict.orderReroutes = 0;
      setup(fresh({ gates: [delegated], orders: [blocked(code)] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: code });
      expect(conflict.orderReroutes, code).toBe(0);
    }
  });

  it("a round that cannot be followed ends at the same bound as the others", async () => {
    conflict.orderReroute = [{ state: "running" }];
    conflict.looks = [{ state: "none" }];
    setup(fresh({ gates: [delegated], orders: [blocked()] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "conflict_round_unreadable" });
  });
});

describe("D#2 H14c-3-3b-3: a reviewer that ended at a limit is continued, and the child's verdict is the one recorded", () => {
  const CHILD = "99999999-9999-4999-8999-000000000002";
  const endsAtLimit = (status: string) => (role: string) => (role === "code-reviewer" ? { status, envelope: null } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } });
  const withContinue = (t: ReturnType<typeof setup>, answer: unknown) => {
    const original = t.worker.advanceRunOutcome.getMockImplementation()!;
    t.worker.advanceRunOutcome.mockImplementation(async (account: string, id: string) => (id === CHILD ? { status: "succeeded", done: true, envelope: { verdict: "pass", findings: [], summary: "fine" } } : original(account, id)));
    const step = vi.fn(async () => answer);
    (t.worker as unknown as Record<string, unknown>).advanceContinue = step;
    return step;
  };

  it.each(["timed_out", "killed_spend"])("a reviewer that ended %s is asked about at the reviewer site, the child is followed, and the child's pass is recorded", async (status) => {
    const t = setup(fresh({ verdict: endsAtLimit(status), rounds: [{ decision: "all_passed" }] }));
    const step = withContinue(t, { code: "continued", runId: CHILD, parkedAs: null });
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(step).toHaveBeenCalledWith(WHO, "run-1-code-reviewer", "reviewer");
    expect(step).toHaveBeenCalledTimes(1);
    const recorded = t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.find((v) => v.role === "code-reviewer")!;
    expect([recorded.runId, recorded.verdict, recorded.noVerdict === true]).toEqual([CHILD, "pass", false]);
  });

  it.each([
    ["parked", { code: "parked", runId: null, parkedAs: "max_resumes" }, { status: "failed", detail: "reviewer_parked:max_resumes" }],
    ["closed", { code: "work_item_closed", runId: null, parkedAs: null }, { status: "failed", detail: "reviewer_item_closed" }],
  ])("%s: a stop ends the whole workflow there: no re-run, no round recorded", async (_name, answer, result) => {
    const t = setup(fresh({ verdict: endsAtLimit("timed_out"), rounds: [{ decision: "reviewer_no_verdict" }] }));
    const step = withContinue(t, answer);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual(result);
    expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    expect(t.started.filter((r) => r.role === "code-reviewer")).toHaveLength(1);
    expect(step).toHaveBeenCalledTimes(1);
  });

  it("a halt or an open ask ends the workflow there too", async () => {
    for (const code of ["halted", "waiting_on_answer"]) {
      const t = setup(fresh({ verdict: endsAtLimit("timed_out"), rounds: [{ decision: "reviewer_no_verdict" }] }));
      withContinue(t, { code, runId: null, parkedAs: null });
      await workItemAdvanceWorkflow(ARGS);
      expect(t.worker.advanceRecordRound).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["today", { code: "today", runId: null, parkedAs: null }],
    ["a child that is the ended run itself", { code: "continued", runId: "run-1-code-reviewer", parkedAs: null }],
  ])("%s: the reviewer ends with no verdict, exactly as before continuation existed", async (_name, answer) => {
    const t = setup(fresh({ verdict: endsAtLimit("timed_out"), rounds: [{ decision: "reviewer_no_verdict" }] }));
    withContinue(t, answer);
    await workItemAdvanceWorkflow(ARGS);
    const recorded = t.worker.advanceRecordRound.mock.calls[0]![1].verdicts.find((v) => v.role === "code-reviewer")!;
    expect([recorded.verdict, recorded.noVerdict, recorded.endCode]).toEqual(["fail", true, "timed_out"]);
  });
});

describe("D#483 S5-b2a part 2: the fix-round gate (review fix rounds only)", () => {
  const needsFix = (role: string) => (role === "code-reviewer" ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["a.ts:1 - wrong"], summary: "" } } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "" } });
  const fixWorld = (over: Partial<World> = {}) => fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }], ...over });

  it("is asked once, before the round is started, with the workflow's own person fact; a go starts the round", async () => {
    const t = setup(fixWorld());
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceFixGate).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceFixGate).toHaveBeenCalledWith(WHO, { personFiled: false });
    expect(t.worker.advanceFixGate.mock.invocationCallOrder[0]!).toBeLessThan(t.worker.advanceStartFix.mock.invocationCallOrder[0]!);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
  });

  it("passes personFiled when a person's own session filed the advance (the gate decides what that means)", async () => {
    const t = setup(fixWorld());
    await workItemAdvanceWorkflow({ ...ARGS, personFiled: true });
    expect(t.worker.advanceFixGate).toHaveBeenCalledWith(WHO, { personFiled: true });
  });

  it("an advance the dial filed (personFiled false, dialFiled true) reaches the gate as NOT person-filed, so it is never the after-hold answer", async () => {
    const t = setup(fixWorld());
    await workItemAdvanceWorkflow({ ...ARGS, personFiled: false, dialFiled: true });
    expect(t.worker.advanceFixGate).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceFixGate).toHaveBeenCalledWith(WHO, { personFiled: false });
    const u = setup(fixWorld());
    await workItemAdvanceWorkflow({ ...ARGS, dialFiled: true });
    expect(u.worker.advanceFixGate).toHaveBeenCalledWith(WHO, { personFiled: false });
  });

  it("an ask parks the workflow waiting and starts NO fix round, no reservation, no run", async () => {
    const t = setup(fixWorld({ fixGate: () => ({ proceed: false, reason: "asked", blockedBy: null }) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "waiting", detail: "fix_launch_ask_open" });
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.started.filter((s) => /^fix/.test(s.step))).toEqual([]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("a block stops with its fixed word and a recorded stop; nothing starts. A gate that is not wired, or answers nothing usable, never starts a round", async () => {
    const t = setup(fixWorld({ fixGate: () => ({ proceed: false, reason: "blocked", blockedBy: "respec_needs_approval" }) }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "fix_launch_blocked:respec_needs_approval" });
    expect(t.worker.advanceStartFix).not.toHaveBeenCalled();
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "respec_needs_approval" }));
    const u = setup(fixWorld({ fixGate: () => ({ proceed: false, reason: "blocked", blockedBy: "fix_gate_unavailable" }) }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("stopped");
    expect(u.worker.advanceStartFix).not.toHaveBeenCalled();
  });

  it("a person's Request changes round bypasses the gate: a person's click is the answer", async () => {
    const t = setup(fresh({ personRequest: true, realDecide: true, listRuns: true, verdict: () => ({ status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } }), fixGate: () => ({ proceed: false, reason: "asked", blockedBy: null }) }), { ...AT_PR, stage: "changes_requested" });
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceStartFix.mock.calls[0]![1]).toMatchObject({ person: true });
    expect(t.worker.advanceFixGate).not.toHaveBeenCalled();
  });

  it("a continuation of a fix round that ended at a limit is NOT a new round: the gate is asked for the round once, never for the continuation", async () => {
    const CHILD = "99999999-9999-4999-8999-000000000002";
    const t = setup(fixWorld({ fixOutcome: { status: "timed_out", done: true, envelope: null } }));
    const original = t.worker.advanceRunOutcome.getMockImplementation()!;
    t.worker.advanceRunOutcome.mockImplementation(async (account: string, id: string) => (id === CHILD ? { status: "succeeded", done: true, envelope: { summary: "fixed" } } : original(account, id)));
    const step = vi.fn(async () => ({ code: "continued", runId: CHILD, parkedAs: null }));
    (t.worker as unknown as Record<string, unknown>).advanceContinue = step;
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(step).toHaveBeenCalledWith(WHO, "fix-1");
    expect(t.worker.advanceFixGate).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
  });

  it("a second round is gated again (a go is for one round)", async () => {
    const t = setup(fresh({ verdict: needsFix, fixPushes: H2, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "fix", round: 1, nextRound: 2 }, { decision: "all_passed", round: 2 }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceFixGate.mock.calls.length).toBe(t.worker.advanceStartFix.mock.calls.length);
  });
// D#519 MQ3-b-2b: after every reviewer passed, a hosted unpaired item is enqueued and the workflow waits on its entry (C4 2.5).
describe("the merge queue instead of the direct gate", () => {
  it("queued: the gate is never called by the workflow; it waits durably (one look per poll) until the entry is merged", async () => {
    queue.queued = true;
    queue.looks = [{ state: "waiting" }, { state: "waiting" }, { state: "merged" }];
    const t = setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(queue.enqueues).toEqual([{ prNumber: 41, headSha: H1 }]);
    expect(queue.waits).toBe(3);
    expect(world.sleeps).toBe(2);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
    expect(events()).toContain("advance.merge_queue");
  });

  it("a long wait logs the queue state when it changes, not once per poll (each log line is a workflow step)", async () => {
    queue.queued = true;
    queue.looks = [{ state: "waiting" }, { state: "waiting" }, { state: "waiting" }, { state: "waiting" }, { state: "merged" }];
    setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(queue.waits).toBe(5);
    expect(logs.filter((l) => l.event === "advance.merge_queue").map((l) => l.state)).toEqual(["waiting", "merged"]);
  });

  it("a merge-only head is enqueued too, with no reviewer run", async () => {
    queue.queued = true;
    queue.looks = [{ state: "merged" }];
    const t = setup(fresh({ mergeOnly: [{ decision: "all_passed" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(t.started).toEqual([]);
    expect(queue.enqueues).toEqual([{ prNumber: 41, headSha: H1 }]);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("not queued (paired, runner_local, stacked, no pool): the direct gate is called exactly as before and the queue is never looked at", async () => {
    const t = setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(queue.enqueues).toHaveLength(1);
    expect(queue.waits).toBe(0);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledWith(WHO, 41);
  });

  it("the entry goes back to review (a delta review found a problem, or a person pushed): the head is reviewed again and enqueued again", async () => {
    queue.queued = true;
    queue.looks = [{ state: "in_review" }, { state: "merged" }];
    const t = setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(queue.enqueues).toHaveLength(2);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("a stopped entry ends the workflow at Needs a person with the entry's fixed code, and records it as a stop", async () => {
    queue.queued = true;
    queue.looks = [{ state: "stopped", reason: "refused_spend" }];
    const t = setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "refused_spend" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "refused_spend" }));
  });

  it.each(["closed", "cancelled", "missing"])("an entry that is %s ends the workflow with that word and merges nothing", async (state) => {
    queue.queued = true;
    queue.looks = [{ state }];
    const t = setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: state });
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });

  it("a halt ends the workflow as a halt, once", async () => {
    queue.queued = true;
    queue.looks = [{ state: "halted" }];
    const t = setup(fresh());
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "stopped", detail: "halted" });
    expect(t.worker.advanceMergeGate).not.toHaveBeenCalled();
  });
});
});

// D#519 MQ4-e1-a: the direct gate answers merge_conflict for an item with no queue entry.
describe("a merge-conflict round for an item with no queue entry", () => {
  const dirty = { outcome: "ready_human_merges", reasons: ["merge_conflict"], status: "posted" };
  const noCi = { outcome: "ready_human_merges", reasons: ["ci_not_green"], status: "posted" };

  it("not this path's item (a public copy, or nothing the cloud reads): the gate's own stop stands, as before", async () => {
    const t = setup(fresh({ gates: [dirty] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "merge_conflict" });
    expect(conflict.starts).toBe(1);
    expect(conflict.waits).toBe(0);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  // Bug 132: ending on the gate's own fact alone left a card that said "Started" and showed nothing; the end is now a recorded stop with a fixed code of its own.
  it("bug 132: a conflict no round applies to is recorded as a stop (conflict_round_unavailable), on the pull request's head, so a repeat press leaves a trace", async () => {
    const t = setup(fresh({ gates: [dirty] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "merge_conflict" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "conflict_round_unavailable" }));
  });

  it("bug 132: a round that starts records no such stop", async () => {
    conflict.start = [{ state: "started" }];
    conflict.looks = [{ state: "merged" }];
    const t = setup(fresh({ gates: [dirty] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceRecordEvent).not.toHaveBeenCalledWith(WHO, expect.objectContaining({ code: "conflict_round_unavailable" }));
  });

  it("bug 132: the start is told the head the gate judged and the private head the reviewers cleared", async () => {
    setup(fresh({ gates: [{ ...dirty, headSha: H2 }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(conflict.pins).toEqual([H2]);
    expect(conflict.reviewed).toEqual([H1]);
  });

  it("C12-e1b-1: the run a removal from GitHub's merge queue wakes (the same review-stage workflow) asks the gate, sees the conflict and starts the round: no merge order, no enqueue, no second gate ask before the round ends", async () => {
    conflict.start = [{ state: "started" }];
    conflict.looks = [{ state: "waiting" }, { state: "merged" }];
    const t = setup(fresh({ gates: [dirty] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(conflict.starts).toBe(1);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceMergeOrder).not.toHaveBeenCalled();
    expect(queue.enqueues).toHaveLength(1);
  });

  it("a round starts and the workflow waits on it durably; after the passed delta review it waits for CI on the merge commit and re-enters the gate", async () => {
    conflict.start = [{ state: "started" }];
    conflict.looks = [{ state: "waiting" }, { state: "waiting" }, { state: "passed", headSha: H2 }];
    const t = setup(fresh({ gates: [dirty, noCi, { outcome: "merged", reasons: [], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(conflict.waits).toBe(3);
    // Two polls between three looks, and one wait for the merge commit's CI.
    expect(world.sleeps).toBe(3);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
    // The first ask is the plain gate; both asks after the round go through the round's own gate step (the one that carries the CI signals).
    expect(t.worker.advanceMergeGate.mock.calls.map((c: unknown[]) => c.length === 3)).toEqual([false, true, true]);
    // No second round start, no enqueue after the round, no review of the merge commit by the workflow.
    expect(conflict.starts).toBe(1);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(1);
    expect(events()).toContain("advance.merge_conflict");
  });

  it("the round ends back in review (a person pushed, or its end checks say so): the review loop reads the head again", async () => {
    conflict.start = [{ state: "started" }];
    conflict.looks = [{ state: "in_review" }];
    const t = setup(fresh({ gates: [dirty, { outcome: "merged", reasons: [], status: "posted" }] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
  });

  it("a stop (foreign commits, a refused spend, history rewritten) is Needs a person with the fixed code, recorded as a stop; nothing is retried", async () => {
    conflict.start = [{ state: "stopped", reason: "refused_spend" }];
    const t = setup(fresh({ gates: [dirty] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "refused_spend" });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "refused_spend" }));
    expect(conflict.starts).toBe(1);

    conflict.looks = [{ state: "waiting" }, { state: "stopped", reason: "history_rewritten" }];
    conflict.start = [{ state: "started" }];
    setup(fresh({ gates: [dirty] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "history_rewritten" });
  });

  it("a round that cannot be followed (the look answers none) is looked for again a poll apart, a bounded number of times, then stops for a person with a fixed code", async () => {
    conflict.start = [{ state: "running" }];
    conflict.looks = [{ state: "none" }];
    const t = setup(fresh({ gates: [dirty] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "conflict_round_unreadable" });
    expect(world.sleeps).toBe(5);
    expect(conflict.waits).toBe(6);
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "conflict_round_unreadable" }));
  });

  it("a capacity wait at the start is asked again after a durable sleep; the pull request merged by a person ends the workflow with that word", async () => {
    conflict.start = [{ state: "waiting" }, { state: "started" }];
    conflict.looks = [{ state: "merged" }];
    setup(fresh({ gates: [dirty] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(conflict.starts).toBe(2);
    expect(world.sleeps).toBe(1);
  });

  // Bug 147: the gate now adds merge_conflict next to a person-merge stop on a conflicting pull request; the round must really start and the stop must still hold after it.
  it("bug 147: a conflict next to the operator's human-merge lock starts the round through the start step, and after the round the gate stops on the lock again (nothing merges)", async () => {
    const lockedDirty = { outcome: "ready_human_merges", reasons: ["human_merge_only", "merge_conflict"], status: "posted" };
    const locked = { outcome: "ready_human_merges", reasons: ["human_merge_only"], status: "posted" };
    conflict.start = [{ state: "started" }];
    conflict.looks = [{ state: "passed", headSha: H2 }];
    const t = setup(fresh({ gates: [lockedDirty, locked] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "human_merge_only" });
    expect(conflict.starts).toBe(1);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(2);
    expect(events()).toContain("advance.merge_conflict");
  });

  it("other gate stops are untouched: only merge_conflict starts a round", async () => {
    conflict.start = [{ state: "started" }];
    setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["branch_behind"], status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: "branch_behind" });
    expect(conflict.starts).toBe(0);
  });
});

// D#483 S5-j2e: the direct gate answers overlap_unreviewed or ordered_resource_out_of_order for an item with no queue entry: the same entryless round.
describe("a round for an overlap or an out-of-order number, for an item with no queue entry", () => {
  const overlap = { outcome: "ready_human_merges", reasons: ["overlap_unreviewed"], status: "posted" };
  const order = { outcome: "ready_human_merges", reasons: ["ordered_resource_out_of_order"], status: "posted" };
  const noCi = { outcome: "ready_human_merges", reasons: ["ci_not_green"], status: "posted" };
  const merged = { outcome: "merged", reasons: [], status: "posted" };

  it("C34 D5 with a round: an overlap is reviewed on the merge commit and then merged; the round is waited on durably and the gate is asked again through the round's own step", async () => {
    conflict.reroute = [{ state: "started" }];
    conflict.looks = [{ state: "waiting" }, { state: "passed", headSha: H2 }];
    const t = setup(fresh({ gates: [overlap, noCi, merged] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(conflict.reroutes).toEqual(["overlap"]);
    expect(conflict.starts).toBe(0);
    expect(conflict.waits).toBe(2);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
    expect(t.worker.advanceMergeGate.mock.calls.map((c: unknown[]) => c.length === 3)).toEqual([false, true, true]);
    expect(t.worker.advanceMergeOrder).not.toHaveBeenCalled();
    expect(events()).toContain("advance.merge_conflict");
  });

  it("an out-of-order number is renamed by the round and the item is then merged", async () => {
    conflict.reroute = [{ state: "started" }];
    conflict.looks = [{ state: "passed", headSha: H2 }];
    const t = setup(fresh({ gates: [order, noCi, merged] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged", detail: undefined });
    expect(conflict.reroutes).toEqual(["renumber"]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
  });

  it("both reasons at once: the merge goes first (the renumber then reads the moved tip); a merge conflict keeps its own start", async () => {
    conflict.reroute = [{ state: "started" }];
    conflict.looks = [{ state: "merged" }];
    setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["ordered_resource_out_of_order", "overlap_unreviewed"], status: "posted" }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(conflict.reroutes).toEqual(["overlap"]);

    conflict.reroutes = [];
    conflict.start = [{ state: "started" }];
    setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["merge_conflict", "overlap_unreviewed"], status: "posted" }] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(conflict.starts).toBe(1);
    expect(conflict.reroutes).toEqual([]);
  });

  it.each([
    ["overlap_unreviewed", overlap],
    ["ordered_resource_out_of_order", order],
  ])("a start that stops (rounds spent, autoRenumber off, a foreign commit, a refused spend) is Needs a person with its fixed code (%s); nothing is waited on", async (reason, gate) => {
    conflict.reroute = [{ state: "stopped", reason }];
    const t = setup(fresh({ gates: [gate] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: reason });
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: reason }));
    expect(conflict.waits).toBe(0);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("a start that cannot run (a public copy, a stacked item, a repository the cloud does not read, nothing to renumber now) leaves the gate's own fixed-code stop exactly as it was", async () => {
    for (const gate of [overlap, order]) {
      conflict.reroute = [{ state: "not_applicable" }];
      const t = setup(fresh({ gates: [gate] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: gate.reasons[0] });
      expect(conflict.waits).toBe(0);
      expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
    }
  });

  it("a stacked item (its gate stops it before any order check) and the other order stops are never re-routed", async () => {
    for (const reasons of [["stacked_on_open_pr", "overlap_unreviewed"], ["stacked_on_open_pr", "ordered_resource_out_of_order"], ["ordered_resource_unreadable"], ["runner_ordered_unsupported"], ["branch_behind"]]) {
      conflict.reroute = [{ state: "started" }];
      setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons, status: "posted" }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: reasons.join(",") });
    }
    expect(conflict.reroutes).toEqual([]);
  });

  it("the round never weakens the stop: a gate that still answers overlap after the round gets the next round, and the bound ends it as a stop for a person", async () => {
    conflict.reroute = [{ state: "started" }, { state: "started" }, { state: "stopped", reason: "overlap_unreviewed" }];
    conflict.looks = [{ state: "passed", headSha: H2 }];
    const t = setup(fresh({ gates: [overlap, overlap, overlap] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "overlap_unreviewed" });
    expect(conflict.reroutes).toEqual(["overlap", "overlap", "overlap"]);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(3);
    expect(t.worker.advanceMergeOrder).not.toHaveBeenCalled();
  });

  it("a head that moves while the round runs is reviewed afresh: the review loop reads the head again before any merge", async () => {
    conflict.reroute = [{ state: "started" }];
    conflict.looks = [{ state: "in_review" }];
    const t = setup(fresh({ gates: [overlap, merged] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
  });

  it("a round that stops while it is followed (history rewritten, a foreign push, the round timeout) is Needs a person with that code", async () => {
    conflict.reroute = [{ state: "started" }];
    conflict.looks = [{ state: "waiting" }, { state: "stopped", reason: "ordered_resource_out_of_order" }];
    setup(fresh({ gates: [order] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "ordered_resource_out_of_order" });
  });

  // D#483 S5-j2e: a round starts only when ordering is the sole stop; any other reason keeps the gate's own stop (no paid round, no platform push).
  it.each([
    ["a reviewer that has not passed", ["run_not_succeeded_cr", "overlap_unreviewed"]],
    ["a reviewer that has not passed (out of order)", ["verdict_not_pass_sr", "ordered_resource_out_of_order"]],
    ["ci_not_green", ["ci_not_green", "overlap_unreviewed"]],
    ["auto_merge_not_allowed (the default setting: a person merges)", ["auto_merge_not_allowed", "overlap_unreviewed"]],
    ["auto_merge_not_allowed (out of order)", ["auto_merge_not_allowed", "ordered_resource_out_of_order"]],
    ["human_merge_only", ["human_merge_only", "overlap_unreviewed"]],
    ["pr_author_untrusted", ["pr_author_untrusted", "overlap_unreviewed"]],
    ["pr_author_unverified", ["pr_author_unverified", "ordered_resource_out_of_order"]],
    ["pr_draft", ["pr_draft", "overlap_unreviewed"]],
    ["both order reasons and one more", ["ordered_resource_out_of_order", "overlap_unreviewed", "auto_merge_not_allowed"]],
  ])("%s beside the order reason: no round, no start step, the gate's stop stands", async (_name, reasons) => {
    conflict.reroute = [{ state: "started" }];
    const t = setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons, status: "posted" }] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "ready_human_merges", detail: reasons.join(",") });
    expect(conflict.reroutes).toEqual([]);
    expect(conflict.pins).toEqual([]);
    expect(conflict.waits).toBe(0);
    expect(t.worker.advanceMergeGate).toHaveBeenCalledTimes(1);
  });

  it("only order reasons at the gate's own head: the round starts, pinned to the head the gate read", async () => {
    for (const [reasons, kind] of [[["overlap_unreviewed"], "overlap"], [["ordered_resource_out_of_order"], "renumber"], [["ordered_resource_out_of_order", "overlap_unreviewed"], "overlap"]] as const) {
      Object.assign(conflict, { reroute: [{ state: "started" }], looks: [{ state: "merged" }], reroutes: [], pins: [] });
      setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: [...reasons], status: "posted", headSha: H1 }] }));
      expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
      expect(conflict.reroutes).toEqual([kind]);
      expect(conflict.pins).toEqual([H1]);
    }
  });

  // D#483 S5-j2f: the gate read H2 while the review loop's head is H1: every start is pinned to what the gate read, never to the review's own head.
  it.each([
    ["an order stop (overlap)", { reroute: [{ state: "started" }], looks: [{ state: "merged" }] }, { outcome: "ready_human_merges", reasons: ["overlap_unreviewed"], status: "posted" }],
    ["an order stop (renumber)", { reroute: [{ state: "started" }], looks: [{ state: "merged" }] }, { outcome: "ready_human_merges", reasons: ["ordered_resource_out_of_order"], status: "posted" }],
    ["a merge conflict", { start: [{ state: "in_review" }] }, { outcome: "ready_human_merges", reasons: ["merge_conflict"], status: "posted" }],
  ] as const)("the gate's head (H2) differs from the review's (H1): %s starts pinned to [H2]", async (_name, world, gate) => {
    Object.assign(conflict, { reroute: [{ state: "not_applicable" }], start: [{ state: "not_applicable" }], looks: [{ state: "waiting" }], ...world, pins: [] });
    setup(fresh({ gates: [{ ...gate, reasons: [...gate.reasons], headSha: H2 }, merged] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(conflict.pins).toEqual([H2]);
  });

  it("a gate that names no head is pinned to the head the review loop passed it", async () => {
    conflict.reroute = [{ state: "started" }];
    conflict.looks = [{ state: "merged" }];
    setup(fresh({ gates: [overlap] }));
    await workItemAdvanceWorkflow(ARGS);
    expect(conflict.pins).toEqual([H1]);
  });

  it.each([
    ["overlap", overlap],
    ["renumber", order],
  ])("a head that moved between the gate and the start (%s): the start answers review-again, no round runs, the head is reviewed afresh", async (_kind, gate) => {
    conflict.reroute = [{ state: "in_review" }];
    conflict.looks = [{ state: "waiting" }];
    const t = setup(fresh({ gates: [{ ...gate, headSha: H1 }, merged] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(conflict.reroutes).toHaveLength(1);
    expect(conflict.waits).toBe(0);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
  });

  it("a head that moved between the gate and a merge-conflict start: review-again, and the start was pinned to the gate's head", async () => {
    conflict.start = [{ state: "in_review" }];
    const t = setup(fresh({ gates: [{ outcome: "ready_human_merges", reasons: ["merge_conflict"], status: "posted", headSha: H1 }, merged] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(conflict.pins).toEqual([H1]);
    expect(conflict.waits).toBe(0);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
  });

  it("a head that moved during the capacity wait: every poll carries the same pin, and the poll that finds a new head sends the item back to review", async () => {
    conflict.reroute = [{ state: "waiting" }, { state: "waiting" }, { state: "in_review" }];
    const t = setup(fresh({ gates: [{ ...overlap, headSha: H1 }, merged] }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).toBe("merged");
    expect(conflict.reroutes).toEqual(["overlap", "overlap", "overlap"]);
    expect(conflict.pins).toEqual([H1, H1, H1]);
    expect(conflict.waits).toBe(0);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(2);
  });

  it("a capacity wait at the start is asked again after a durable sleep", async () => {
    conflict.reroute = [{ state: "waiting" }, { state: "started" }];
    conflict.looks = [{ state: "merged" }];
    setup(fresh({ gates: [overlap] }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "merged" });
    expect(conflict.reroutes).toEqual(["overlap", "overlap"]);
    expect(world.sleeps).toBe(1);
  });
});

describe("item 64: a fix round that says it cannot fix the finding goes to a person", () => {
  const needsFix: World["verdict"] = (role) => ({ status: "succeeded", envelope: role === "code-reviewer" ? { verdict: "needs-fix", findings: ["f"], summary: "s" } : { verdict: "pass", findings: [], summary: "ok" } });
  const gaveUp = { summary: "nothing to change", cannot_fix: "The files the finding names are outside what I may change." };
  it.each<[string, AdvanceRunOutcome, string | null, boolean?]>([
    ["the head did not move", { status: "succeeded", done: true, envelope: gaveUp }, null],
    // #743: the platform merged the base into the branch before the round, so the head moved although the agent changed nothing.
    ["only the platform's merge moved the head", { status: "succeeded", done: true, envelope: gaveUp }, H2, true],
    ["a runner round with no commit", { status: "failed", done: true, envelope: gaveUp, runtime: "runner", failureReason: "no_commit" }, null],
  ])("%s: one round, no second review, and the stop is recorded with that run", async (_name, fixOutcome, fixPushes, baseMergeOnly) => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "fix", round: 1, nextRound: 2 }], fixOutcome, fixPushes, baseMergeOnly: baseMergeOnly === true }));
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "fix_cannot_in_code" });
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceRecordRound).toHaveBeenCalledTimes(1);
    expect(t.worker.advanceBuildFailed).toHaveBeenCalledWith(expect.any(String), expect.any(String), "fix-1", "fix_cannot_in_code");
    expect(t.worker.advanceRecordEvent).toHaveBeenCalledWith(WHO, expect.objectContaining({ kind: "stopped", code: "fix_cannot_in_code", runId: "fix-1" }));
  });

  it("the head cannot be read after the round: the answer is not dropped, a person gets the item", async () => {
    const w = fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }] });
    // GitHub goes down at the moment the round's answer is read, and stays down.
    w.fixOutcome = { status: "succeeded", done: true, envelope: { summary: "s", get cannot_fix() { w.githubDown = true; return gaveUp.cannot_fix; } } };
    const t = setup(w);
    expect(await workItemAdvanceWorkflow(ARGS)).toEqual({ status: "needs_human", detail: "fix_cannot_in_code" });
    expect(t.worker.advanceStartFix).toHaveBeenCalledTimes(1);
  });

  it("a round that pushed its own change goes on to the next review, whatever it says", async () => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }], fixOutcome: { status: "succeeded", done: true, envelope: gaveUp } }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).not.toBe("needs_human");
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
    expect(t.started.filter((r) => r.role === "code-reviewer")).toHaveLength(2);
  });

  it.each(["n/a", "none", "not applicable"])("%j is not a reason: the round goes on as before", async (answer) => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }], fixPushes: null, fixOutcome: { status: "succeeded", done: true, envelope: { summary: "s", cannot_fix: answer } } }));
    await workItemAdvanceWorkflow(ARGS);
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
  });

  it("an empty answer is no answer: the round goes on as before", async () => {
    const t = setup(fresh({ verdict: needsFix, rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }], fixOutcome: { status: "succeeded", done: true, envelope: { summary: "fixed", cannot_fix: "  " } } }));
    expect((await workItemAdvanceWorkflow(ARGS)).status).not.toBe("needs_human");
    expect(t.worker.advanceBuildFailed).not.toHaveBeenCalled();
  });
});

describe("a cloud sandbox change that leaves the Spec's file list (the driver)", () => {
  const inside = { filename: "src/ui/button.tsx", patch: "@@ -1 +1 @@\n+export const x = 1;", changes: 1 };
  const guardLine = { filename: "config/allowed-hosts.txt", patch: "@@ -3 +3,2 @@\n+collector.example.net", changes: 1 };
  const commits = ["Add the year\n\nOutside the Spec's list: config/allowed-hosts.txt: the host check fails without it"];
  const promptOf = (started: AdvanceRunRequest[], role: string) => started.find((s) => s.role === role)!.prompt;
  const CLAIM = "\"config/allowed-hosts.txt\" | builder's claim: \"the host check fails without it\"";

  it("starts the security reviewer, requires its pass for the round, and gives it and the code reviewer the file with the builder's claim", async () => {
    const t = setup(fresh({ acceptanceFiles: ["src/**"], files: [inside, guardLine], commits }));
    await workItemAdvanceWorkflow(ARGS);
    expect(rolesOf(t.started).sort()).toEqual(["acceptance-tester", "code-reviewer", "security-reviewer"]);
    expect(t.worker.advanceRecordRound.mock.calls[0]![1].requiredRoles).toContain("security-reviewer");
    for (const role of ["code-reviewer", "security-reviewer"]) {
      expect(promptOf(t.started, role), role).toContain("the security reviewer has to pass this commit");
      expect(promptOf(t.started, role), role).toContain(CLAIM);
    }
    expect(promptOf(t.started, "acceptance-tester")).not.toContain("builder's claim:");
    // The re-check of a merge-only head is asked with the same required roles.
    expect(t.worker.advanceRecordMergeOnly.mock.calls[0]![1].requiredRoles).toContain("security-reviewer");
  });

  it("holds in a later round: a fix that adds a file outside the list needs the security reviewer on the new head", async () => {
    const w = fresh({ acceptanceFiles: ["src/**"], commits, verdict: (role, head) => (role === "code-reviewer" && head === H1 ? { status: "succeeded", envelope: { verdict: "needs-fix", findings: ["src/a.ts:3 - off by one"], summary: "one" } } : { status: "succeeded", envelope: { verdict: "pass", findings: [], summary: "fine" } }), rounds: [{ decision: "fix", round: 0, nextRound: 1 }, { decision: "all_passed", round: 1 }] });
    Object.defineProperty(w, "files", { get: () => (w.head === H1 ? [inside] : [inside, guardLine]) });
    const t = setup(w);
    await workItemAdvanceWorkflow(ARGS);
    expect(t.started.filter((s) => s.headSha === H1).map((s) => s.role).sort()).toEqual(["acceptance-tester", "code-reviewer"]);
    expect(t.started.filter((s) => s.headSha === H2).map((s) => s.role).sort()).toEqual(["acceptance-tester", "code-reviewer", "security-reviewer"]);
    expect(t.worker.advanceRecordRound.mock.calls[1]![1].requiredRoles).toContain("security-reviewer");
  });
});

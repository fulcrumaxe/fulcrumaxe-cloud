import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D#519 MQ3-b-2b (C4 2.7 test 11 and the 2.5 table, at the step bodies): which items are enqueued, and what the wait does with each state of
 * the entry. The reads the bodies make (halt marker, review context, pairing, stack parent, the queue's own table) are scripted below; the
 * decisions under test are the bodies'.
 */
const h = vi.hoisted(() => ({
  halt: { halted: false, halt_epoch: 0 },
  ctx: { ok: true, ctx: { repoId: "repo-1", executionMode: "sandbox" } } as { ok: boolean; ctx?: { repoId: string; executionMode: string } },
  paired: null as unknown,
  pairedThrows: null as unknown,
  reported: [] as unknown[][],
  stackParent: null as unknown,
  parentEntry: true,
  enqueue: [] as unknown[],
  enqueueOutcome: "created" as string,
  entry: null as Record<string, unknown> | null,
  cancelled: [] as unknown[],
  pending: [] as unknown[],
  completion: { outcome: "waiting" } as { outcome: string },
  completed: 0,
  github: {} as unknown,
  /** MQ4-c: the conflict-round completion, and what the entry reads as once it has run (null: unchanged). */
  roundDone: 0,
  afterRound: null as Record<string, unknown> | null,
  /** MQ4-e1-a: the item's subject (or why it is not this path's), the start's answer, and the entry-less completion. */
  subject: { id: "item", headSha: "c".repeat(40) } as Record<string, unknown>,
  startOut: { outcome: "started" } as { outcome: string; reason?: string },
  started: [] as unknown[],
  /** S5-j2e: the code a re-routed overlap start was told to record its stops under, and the renumber starts. */
  eventCodes: [] as unknown[],
  renumbers: [] as unknown[],
  entrylessDone: { outcome: "waiting" } as Record<string, unknown>,
  subjectCalls: [] as unknown[][],
  endedWithoutPr: 0,
  /** MQ4-e2-b: the item's latest merge order row (null: none), and the facts the start was given. */
  order: null as Record<string, unknown> | null,
  runnerStarts: [] as unknown[][],
  /** C18-15: what the end-of-round target check answers (null: unchanged). */
  targetChanged: null as null | Record<string, unknown>,
  stops: [] as unknown[][],
  /** S5-j2e-RUNNER: the gate's newest answer (null: none), the fence's reads, and whether the runner round can be opened. */
  gateEvent: null as Record<string, unknown> | null,
  fenceCalls: [] as string[],
  runnerOpen: true,
  /** S5-j2e-RUNNER: what the fence reads of the public pull request: its LAST commit only, whatever sha is asked; the shas asked are kept. */
  publicLive: { head: "1".repeat(40), names: [] as string[], fail: false } as { head: string; names: string[]; fail: boolean },
  publicAsked: [] as string[],
  /** What `readOverlapUpdateDue` answers. */
  overlapDue: null as "update" | "ask" | null,
  /** The item's rounds, as `listConflictRounds` reads them. */
  rounds: [] as Array<{ outcome: string }>,
}));
vi.mock("@fx/core/src/work-items/overlapUpdate.js", () => ({ readOverlapUpdateDue: async () => h.overlapDue }));

vi.mock("@fx/core/src/tenancy/withTenant.js", () => ({
  withTenant: async (_pool: unknown, _account: string, fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => ({ rows: /plane_merge_orders/.test(sql) ? (h.order ? [h.order] : []) : /work_item_driver_events/.test(sql) ? (h.gateEvent ? [h.gateEvent] : []) : /SELECT repo_id FROM work_items/.test(sql) ? [{ repo_id: "repo-1" }] : [h.halt] }) }),
}));
vi.mock("@fx/core/src/pendingWork.js", () => ({ markWorkPending: async (...a: unknown[]) => void h.pending.push(a) }));
vi.mock("@fx/core/src/work-items/stackParentPull.js", () => ({ readStackParentPull: async () => h.stackParent }));
vi.mock("@fx/pipeline", () => ({
  loadReviewContext: async () => h.ctx,
  expectedSignalNames: (s: { names: string[] }) => s.names,
  createReviewGitHubPort: () => ({
    // Like the fence: the answer is for the pull request's last commit, whatever sha is passed in.
    getCiSnapshot: async (_pr: unknown, sha: string) => {
      h.publicAsked.push(sha);
      if (h.publicLive.fail) throw new Error("unreadable");
      return { headSha: h.publicLive.head, names: h.publicLive.names };
    },
  }),
  readPublicPullRequest: () => async () => {
    if (h.pairedThrows) throw h.pairedThrows;
    return h.paired;
  },
  mergeQueue: {
    hasEntryForPr: async () => h.parentEntry,
    enqueueEntry: async (_c: unknown, input: unknown) => (h.enqueue.push(input), { entry: { id: "entry-1" }, outcome: h.enqueueOutcome }),
    getEntryByWorkItem: async () => (h.roundDone > 0 && h.afterRound ? h.afterRound : h.entry),
    cancelWorkItemEntry: async (_c: unknown, input: unknown) => void h.cancelled.push(input),
    startEntrylessConflict: async (_ports: unknown, subject: unknown, eventCode?: unknown) => (h.started.push(subject), h.eventCodes.push(eventCode), h.startOut),
    startEntrylessRenumber: async (_ports: unknown, subject: unknown) => (h.renumbers.push(subject), h.startOut),
    listConflictRounds: async () => h.rounds,
    recordStop: async (...a: unknown[]) => void h.stops.push(a),
    startEntrylessFromRunnerFacts: async (_ports: unknown, subject: unknown, facts: unknown, shape?: unknown) => (h.runnerStarts.push(shape === undefined ? [subject, facts] : [subject, facts, shape]), h.startOut),
  },
}));
vi.mock("@fx/telemetry", () => ({ reportError: (...a: unknown[]) => void h.reported.push(a) }));
vi.mock("./mergeQueue", () => ({ openQueueGitHub: async () => h.github }));
vi.mock("./mergeQueueConflict", () => ({
  bindCompleteConflictRound: () => async () => void h.roundDone++,
  readEntrylessSubject: async (...a: unknown[]) => (h.subjectCalls.push(a.slice(1)), h.subject),
  endRoundWithoutPr: async () => (h.endedWithoutPr++, true),
  entrylessStartPorts: () => ({}),
  runnerStartPorts: () => ({}),
  endRunnerRoundIfTargetChanged: async () => h.targetChanged,
  bindCompleteEntryless: () => async () => h.entrylessDone,
  // The fence of a runner_local repository: only the default branch's tip may be read here; any other read is recorded (and the test that watches it fails).
  openRunnerRound: async () =>
    h.runnerOpen
      ? {
          fence: {
            defaultBranchTip: async () => (h.fenceCalls.push("defaultBranchTip"), { branch: "main", sha: "f".repeat(40) }),
            prFiles: async () => (h.fenceCalls.push("prFiles"), null),
            getMergeability: async () => (h.fenceCalls.push("getMergeability"), {}),
          },
          adapter: {},
          round: undefined,
          ci: async () => (h.fenceCalls.push("ci"), {}),
        }
      : null,
}));
vi.mock("./mergeQueueRenumber", () => ({ entrylessRenumberPorts: () => ({}) }));
vi.mock("./mergeQueueDeltaReview", () => ({ bindCompleteDeltaReview: () => async () => (h.completed++, h.completion) }));
vi.mock("./github/installationHttp", () => ({ openInstallationHttp: async () => ({}) }));
vi.mock("./github/localOnlyHttp", () => ({ openForRepo: async () => ({}) }));

import { RUNNER_CONFLICT_START_ENABLED, RUNNER_ORDER_REROUTE_ENABLED, runnerOrderRerouteBody, conflictStartBody, conflictWaitBody, enqueueBody, rerouteStartBody, runnerConflictBody as runnerConflictBodyWith, waitBody, type QueueWorker } from "./mergeQueueWait";

const WHO = { accountId: "acct", userId: "u", workItemId: "item", haltEpoch: 0 };
const worker = { withRunnerPool: async (fn: (pool: unknown) => unknown) => fn({}) } as unknown as QueueWorker;
const INPUT = { prNumber: 41, headSha: "a".repeat(40) };
/** The head `h.subject` reads as (the live head), which the direct gate's answer names. */
const HEAD = "c".repeat(40);
const MOVED = "d".repeat(40);

beforeEach(() => {
  h.halt = { halted: false, halt_epoch: 0 };
  h.ctx = { ok: true, ctx: { repoId: "repo-1", executionMode: "sandbox" } };
  h.paired = null;
  h.stackParent = null;
  h.parentEntry = true;
  h.enqueue = [];
  h.enqueueOutcome = "created";
  h.entry = null;
  h.cancelled = [];
  h.pending = [];
  h.completion = { outcome: "waiting" };
  h.completed = 0;
  h.roundDone = 0;
  h.afterRound = null;
  h.subject = { id: "item", headSha: "c".repeat(40) };
  h.rounds = [];
  h.gateEvent = null;
  h.overlapDue = null;
  h.github = {};
  h.startOut = { outcome: "started" };
  h.started = [];
  h.eventCodes = [];
  h.renumbers = [];
  h.entrylessDone = { outcome: "waiting" };
  h.subjectCalls = [];
  h.endedWithoutPr = 0;
  h.order = null;
  h.runnerStarts = [];
  h.targetChanged = null;
  h.stops = [];
});

describe("enqueueBody: hosted, unpaired repositories only", () => {
  it("a hosted unpaired item is enqueued once with a fresh approved_at, and the sweep is told there is work", async () => {
    expect(await enqueueBody(worker, WHO, INPUT)).toEqual({ queued: true });
    expect(h.enqueue).toEqual([{ accountId: "acct", repoId: "repo-1", workItemId: "item", prNumber: 41, headSha: INPUT.headSha, dependsOnPrNumber: null, approvedAt: expect.any(Date) }]);
    expect(h.pending).toEqual([["merge-queue-sweep"]]);
  });

  it.each([
    ["a runner_local repository", () => void (h.ctx = { ok: true, ctx: { repoId: "repo-1", executionMode: "runner_local" } })],
    ["a paired item (its public pull request merges by a placed order)", () => void (h.paired = { paired: true, pr: null })],
    ["D#598 P3c: a stacked child whose parent has no pull request number (the direct gate stops it with stacked_on_open_pr)", () => void (h.stackParent = { parentId: "p", parentRepoId: "repo-1", prNumber: null })],
    ["D#598 P3c (C24): a stacked child whose parent has a number but no queue entry (a direct-gate merge, or merged before the child was enqueued)", () => void ((h.stackParent = { parentId: "p", parentRepoId: "repo-1", prNumber: 40 }), (h.parentEntry = false))],
    ["D#598 P3c: a stacked child whose parent's number is only what an agent reported", () => void (h.stackParent = { parentId: "p", parentRepoId: "repo-1", prNumber: 40, claimOnly: true })],
    ["D#598 P3c: a stacked child whose parent is in another repository", () => void (h.stackParent = { parentId: "p", parentRepoId: "repo-2", prNumber: 40 })],
    ["an item halted since the workflow began", () => void (h.halt = { halted: false, halt_epoch: 3 })],
    ["a cancelled item", () => void (h.halt = { halted: true, halt_epoch: 0 })],
    ["an item whose review context cannot be read", () => void (h.ctx = { ok: false })],
  ])("%s: not queued, no entry written, the direct gate applies, nothing woken", async (_name, arrange) => {
    arrange();
    expect(await enqueueBody(worker, WHO, INPUT)).toEqual({ queued: false });
    expect(h.enqueue).toEqual([]);
    expect(h.pending).toEqual([]);
  });

  it("D#598 P3c (C24): a stacked child whose parent has a queue entry is enqueued with the parent's pull request number, and the sweep is told", async () => {
    h.stackParent = { parentId: "p", parentRepoId: "repo-1", prNumber: 40 };
    expect(await enqueueBody(worker, WHO, INPUT)).toEqual({ queued: true });
    expect(h.enqueue).toEqual([expect.objectContaining({ prNumber: 41, dependsOnPrNumber: 40 })]);
    expect(h.pending).toEqual([["merge-queue-sweep"]]);
  });

  it("D#598 P3c (C25): after a retarget_failed stop the wait reports it, and the person's Check the merge (this step again) files the child afresh behind the same parent", async () => {
    h.stackParent = { parentId: "p", parentRepoId: "repo-1", prNumber: 40 };
    h.entry = { state: "stopped", reason: "retarget_failed", workKind: null };
    expect(await waitBody(worker, WHO)).toEqual({ state: "stopped", reason: "retarget_failed" });
    h.enqueueOutcome = "requeued";
    expect(await enqueueBody(worker, WHO, INPUT)).toEqual({ queued: true });
    expect(h.enqueue).toEqual([expect.objectContaining({ workItemId: "item", prNumber: 41, headSha: INPUT.headSha, dependsOnPrNumber: 40 })]);
    expect(h.pending).toEqual([["merge-queue-sweep"]]);
  });

  it("no worker, or a worker with no pool, is not queued", async () => {
    expect(await enqueueBody(null, WHO, INPUT)).toEqual({ queued: false });
    expect(await enqueueBody({} as QueueWorker, WHO, INPUT)).toEqual({ queued: false });
  });

  it("an entry that is already final (merged, closed, cancelled) is not revived", async () => {
    h.enqueueOutcome = "final";
    expect(await enqueueBody(worker, WHO, INPUT)).toEqual({ queued: false });
    expect(h.pending).toEqual([]);
  });
});

describe("waitBody: one look at the entry", () => {
  const at = (state: string, extra: Record<string, unknown> = {}) => void (h.entry = { id: "entry-1", accountId: "acct", repoId: "repo-1", state, workKind: null, reason: null, ...extra });

  it.each([
    ["queued", { state: "waiting" }],
    ["in_flight", { state: "waiting" }],
    ["awaiting_work", { state: "waiting" }],
    ["merged", { state: "merged" }],
    ["in_review", { state: "in_review" }],
    ["closed", { state: "closed" }],
    ["cancelled", { state: "cancelled" }],
  ])("%s -> %j", async (state, out) => {
    at(state);
    expect(await waitBody(worker, WHO)).toEqual(out);
  });

  it("a stopped entry gives its fixed block code", async () => {
    at("stopped", { reason: "refused_spend" });
    expect(await waitBody(worker, WHO)).toEqual({ state: "stopped", reason: "refused_spend" });
  });

  it("no entry is `missing`; no worker is `missing`", async () => {
    expect(await waitBody(worker, WHO)).toEqual({ state: "missing" });
    expect(await waitBody(null, WHO)).toEqual({ state: "missing" });
  });

  it("a delta review that is running is moved on by this look; a pass wakes the sweep (the entry is queued again), anything else does not", async () => {
    at("awaiting_work", { workKind: "delta_review" });
    h.completion = { outcome: "waiting" };
    expect(await waitBody(worker, WHO)).toEqual({ state: "waiting" });
    expect(h.completed).toBe(1);
    expect(h.pending).toEqual([]);
    h.completion = { outcome: "passed" };
    await waitBody(worker, WHO);
    expect(h.pending).toEqual([["merge-queue-sweep"]]);
  });

  it("MQ4-c: a conflict round is moved on by this look; the delta review it starts is followed in the same look; an entry back in the queue wakes the sweep", async () => {
    at("awaiting_work", { workKind: "conflict" });
    expect(await waitBody(worker, WHO)).toEqual({ state: "waiting" });
    expect(h.roundDone).toBe(1);
    expect(h.completed).toBe(0);
    expect(h.pending).toEqual([]);
    // The round ended and its delta review started: that review is completed in the same look.
    h.roundDone = 0;
    h.afterRound = { id: "entry-1", accountId: "acct", repoId: "repo-1", state: "awaiting_work", workKind: "delta_review", reason: null };
    await waitBody(worker, WHO);
    expect(h.roundDone).toBe(1);
    expect(h.completed).toBe(1);
    // A head that conflicts again may be queued again (a capacity wait): the tick has work.
    h.roundDone = 0;
    h.completed = 0;
    h.afterRound = { id: "entry-1", accountId: "acct", repoId: "repo-1", state: "queued", workKind: null, reason: null };
    await waitBody(worker, WHO);
    expect(h.completed).toBe(0);
    expect(h.pending).toEqual([["merge-queue-sweep"]]);
  });

  it("MQ5-b2: a renumber round is moved on by this look the same way: its delta review is followed, and an entry back in the queue wakes the sweep", async () => {
    at("awaiting_work", { workKind: "renumber" });
    expect(await waitBody(worker, WHO)).toEqual({ state: "waiting" });
    expect(h.roundDone).toBe(1);
    expect(h.completed).toBe(0);
    h.roundDone = 0;
    h.afterRound = { id: "entry-1", accountId: "acct", repoId: "repo-1", state: "awaiting_work", workKind: "delta_review", reason: null };
    await waitBody(worker, WHO);
    expect([h.roundDone, h.completed]).toEqual([1, 1]);
    h.roundDone = 0;
    h.afterRound = { id: "entry-1", state: "stopped", workKind: null, reason: "renumber_out_of_scope" };
    expect(await waitBody(worker, WHO)).toEqual({ state: "stopped", reason: "renumber_out_of_scope" });
  });

  it("MQ4-c: a round that ends in review, or stops, is reported as the entry's state", async () => {
    at("awaiting_work", { workKind: "conflict" });
    h.afterRound = { id: "entry-1", state: "in_review", workKind: null, reason: null };
    expect(await waitBody(worker, WHO)).toEqual({ state: "in_review" });
    h.roundDone = 0;
    h.afterRound = { id: "entry-1", state: "stopped", workKind: null, reason: "history_rewritten" };
    expect(await waitBody(worker, WHO)).toEqual({ state: "stopped", reason: "history_rewritten" });
  });

  it("an entry that is not a delta review is not completed", async () => {
    at("queued");
    await waitBody(worker, WHO);
    expect(h.completed).toBe(0);
  });

  it("a cancelled item ends its entry (the cancel already stopped its runs) and the wait answers cancelled", async () => {
    at("awaiting_work", { workKind: "delta_review" });
    h.halt = { halted: true, halt_epoch: 1 };
    expect(await waitBody(worker, WHO)).toEqual({ state: "cancelled" });
    expect(h.cancelled).toEqual([{ accountId: "acct", workItemId: "item" }]);
    expect(h.completed).toBe(0);
  });

  it("an item resumed by a newer approval ends THIS workflow only: its entry is left to the one that took over", async () => {
    at("queued");
    h.halt = { halted: false, halt_epoch: 5 };
    expect(await waitBody(worker, WHO)).toEqual({ state: "halted" });
    expect(h.cancelled).toEqual([]);
  });
});

// D#519 MQ4-e1-a: a merge-conflict round for an item with no queue entry.
describe("conflictStartBody", () => {
  it("starts the round for the item's own subject, and reports the start's answer (started, running, waiting, or a stop with its fixed code)", async () => {
    for (const outcome of ["started", "running", "waiting"]) {
      h.startOut = { outcome };
      expect(await conflictStartBody(worker, WHO, HEAD, HEAD)).toEqual({ state: outcome });
    }
    h.startOut = { outcome: "stopped", reason: "refused_spend" };
    expect(await conflictStartBody(worker, WHO, HEAD, HEAD)).toEqual({ state: "stopped", reason: "refused_spend" });
    expect(h.started).toHaveLength(4);
    expect(h.started[0]).toBe(h.subject);
  });

  it("not this path's item (a public copy, no pull request, a repository the cloud does not read), or no worker: nothing starts", async () => {
    h.subject = { reason: "conflict_public_copy" };
    expect(await conflictStartBody(worker, WHO, HEAD, HEAD)).toEqual({ state: "not_applicable" });
    h.subject = { id: "item", headSha: "c".repeat(40) };
    h.github = null;
    expect(await conflictStartBody(worker, WHO, HEAD, HEAD)).toEqual({ state: "not_applicable" });
    expect(await conflictStartBody(null, WHO, HEAD, HEAD)).toEqual({ state: "not_applicable" });
    expect(h.started).toEqual([]);
  });

  it("D#483 S5-j2e: the round starts only from the head the gate read; a head that moved since is review-again and starts nothing", async () => {
    expect(await conflictStartBody(worker, WHO, MOVED, HEAD)).toEqual({ state: "in_review" });
    expect(h.started).toEqual([]);
    expect(await conflictStartBody(worker, WHO, HEAD, HEAD)).toEqual({ state: "started" });
    expect(h.started).toHaveLength(1);
  });

  // Bug 132: a paired item's gate judges the PUBLIC pull request, so the head it names is the public head, never the private head the round starts from.
  describe("a paired item (pr_opened public copy) whose gate named the public head", () => {
    const PUBLIC = "e".repeat(40);
    const pairedCopy = (over: Record<string, unknown> = {}) => ({ paired: true, pr: { owner: "o", name: "n", number: 981, branch: "fx/p", stampedHead: PUBLIC, pushState: "pr_opened", sourceHead: HEAD, overlayGlobs: [], managedByPerson: false, ...over } });

    it("starts the round: the public head is compared with the recorded public head, the private head with the reviewed one", async () => {
      h.paired = pairedCopy();
      expect(await conflictStartBody(worker, WHO, PUBLIC, HEAD)).toEqual({ state: "started" });
      expect(h.started).toHaveLength(1);
    });

    it("a public head that is not the recorded one (someone pushed to the public branch), or a private head that moved since the review, starts nothing and is review-again", async () => {
      h.paired = pairedCopy();
      expect(await conflictStartBody(worker, WHO, MOVED, HEAD)).toEqual({ state: "in_review" });
      expect(await conflictStartBody(worker, WHO, PUBLIC, MOVED)).toEqual({ state: "in_review" });
      h.paired = pairedCopy({ stampedHead: null });
      expect(await conflictStartBody(worker, WHO, PUBLIC, HEAD)).toEqual({ state: "in_review" });
      expect(h.started).toEqual([]);
    });
  });

  it("a halted item starts nothing", async () => {
    h.halt = { halted: true, halt_epoch: 0 };
    expect(await conflictStartBody(worker, WHO, HEAD, HEAD)).toEqual({ state: "halted" });
    expect(h.started).toEqual([]);
  });
});

// D#483 S5-j2e: the direct gate's overlap and out-of-order answers start the same entryless round.
describe("rerouteStartBody", () => {
  it("overlap starts the conflict round under the gate's own code; out of order starts the renumber round; both report the start's answer and stop with its fixed code", async () => {
    for (const outcome of ["started", "running", "waiting"]) {
      h.startOut = { outcome };
      expect(await rerouteStartBody(worker, WHO, "overlap", HEAD)).toEqual({ state: outcome });
      expect(await rerouteStartBody(worker, WHO, "renumber", HEAD)).toEqual({ state: outcome });
    }
    h.startOut = { outcome: "stopped", reason: "ordered_resource_out_of_order" };
    expect(await rerouteStartBody(worker, WHO, "renumber", HEAD)).toEqual({ state: "stopped", reason: "ordered_resource_out_of_order" });
    h.startOut = { outcome: "not_applicable" };
    expect(await rerouteStartBody(worker, WHO, "renumber", HEAD)).toEqual({ state: "not_applicable" });
    expect(h.started).toHaveLength(3);
    expect(h.eventCodes).toEqual(["overlap_unreviewed", "overlap_unreviewed", "overlap_unreviewed"]);
    expect(h.renumbers).toHaveLength(5);
  });

  it.each([
    ["a paired item (its gate read the code repository, not this one)", () => void (h.paired = { paired: true, pr: null })],
    ["a stacked item", () => void (h.stackParent = { parentId: "p", parentRepoId: "repo-1", prNumber: 40 })],
    ["a repository the cloud does not read (runner_local)", () => void (h.github = null)],
    ["an item that is not this path's (no open pull request)", () => void (h.subject = { reason: "no_open_pr" })],
  ])("%s: nothing starts and the gate's stop stands", async (_name, arrange) => {
    arrange();
    for (const kind of ["overlap", "renumber"] as const) expect(await rerouteStartBody(worker, WHO, kind, HEAD)).toEqual({ state: "not_applicable" });
    expect(await rerouteStartBody(null, WHO, "overlap", HEAD)).toEqual({ state: "not_applicable" });
    expect(h.started).toEqual([]);
    expect(h.renumbers).toEqual([]);
  });

  describe("a paired item whose number a sibling took", () => {
    const PUBLIC = "e".repeat(40);
    const pr = { stampedHead: PUBLIC, sourceHead: HEAD };

    it("starts the renumber round from the published private head, also where the gate's answer names shared files beside it", async () => {
      h.paired = { paired: true, pr };
      expect(await rerouteStartBody(worker, WHO, "renumber", PUBLIC)).toEqual({ state: "started" });
      h.gateEvent = { reasons: ["overlap_unreviewed", "ordered_resource_out_of_order"] };
      expect(await rerouteStartBody(worker, WHO, "overlap", PUBLIC)).toEqual({ state: "started" });
      expect(h.renumbers).toHaveLength(2);
      expect(h.started).toEqual([]);
    });

    it("is in review when the public head moved, and keeps the gate's stop where there is nothing to renumber from", async () => {
      h.paired = { paired: true, pr };
      expect(await rerouteStartBody(worker, WHO, "renumber", MOVED)).toEqual({ state: "in_review" });
      h.subject = { id: "item", headSha: MOVED };
      expect(await rerouteStartBody(worker, WHO, "renumber", PUBLIC)).toEqual({ state: "not_applicable" });
      h.subject = { id: "item", headSha: HEAD };
      h.startOut = { outcome: "not_applicable" };
      expect(await rerouteStartBody(worker, WHO, "renumber", PUBLIC)).toEqual({ state: "not_applicable" });
      h.stackParent = { parentId: "p" };
      expect(await rerouteStartBody(worker, WHO, "renumber", PUBLIC)).toEqual({ state: "not_applicable" });
      expect(h.renumbers).toHaveLength(1);
    });
  });

  it("a paired item held for shared files starts no round here: the retry of its repository is started to update it", async () => {
    h.paired = { paired: true, pr: null };
    const retries: unknown[] = [];
    const startRetry = async (target: { accountId: string; repoId: string }) => void retries.push(target);
    expect(await rerouteStartBody(worker, WHO, "overlap", HEAD, startRetry)).toEqual({ state: "not_applicable" });
    expect(retries).toEqual([]);
    h.overlapDue = "update";
    expect(await rerouteStartBody(worker, WHO, "renumber", HEAD, startRetry)).toEqual({ state: "not_applicable" });
    expect(retries).toEqual([]);
    expect(await rerouteStartBody(worker, WHO, "overlap", HEAD, startRetry)).toEqual({ state: "not_applicable" });
    expect(retries).toEqual([{ accountId: WHO.accountId, repoId: "repo-1" }]);
    h.overlapDue = null;
    expect(h.started).toEqual([]);
  });

  it("a head that moved since the gate read it: review-again, no round of either kind starts (the renumber path included)", async () => {
    for (const kind of ["overlap", "renumber"] as const) expect(await rerouteStartBody(worker, WHO, kind, MOVED)).toEqual({ state: "in_review" });
    expect(h.started).toEqual([]);
    expect(h.renumbers).toEqual([]);
  });

  it("the capacity-wait poll is pinned too: a poll after the head moved answers review-again instead of starting from the new head", async () => {
    h.startOut = { outcome: "waiting" };
    for (const kind of ["overlap", "renumber"] as const) {
      h.subject = { id: "item", headSha: HEAD };
      expect(await rerouteStartBody(worker, WHO, kind, HEAD)).toEqual({ state: "waiting" });
      h.subject = { id: "item", headSha: MOVED };
      expect(await rerouteStartBody(worker, WHO, kind, HEAD)).toEqual({ state: "in_review" });
    }
    expect(h.started).toHaveLength(1);
    expect(h.renumbers).toHaveLength(1);
  });

  it("a halted item starts nothing", async () => {
    h.halt = { halted: true, halt_epoch: 0 };
    expect(await rerouteStartBody(worker, WHO, "overlap", HEAD)).toEqual({ state: "halted" });
    expect(await rerouteStartBody(worker, WHO, "renumber", HEAD)).toEqual({ state: "halted" });
    expect(h.started).toEqual([]);
    expect(h.renumbers).toEqual([]);
  });
});

describe("conflictWaitBody", () => {
  it.each([
    [{ outcome: "waiting" }, { state: "waiting" }],
    [{ outcome: "delta_started" }, { state: "waiting" }],
    [{ outcome: "new_round" }, { state: "waiting" }],
    [{ outcome: "passed" }, { state: "passed", headSha: "c".repeat(40) }],
    [{ outcome: "returned", reason: "not_carried" }, { state: "in_review" }],
    [{ outcome: "stopped", reason: "history_rewritten" }, { state: "stopped", reason: "history_rewritten" }],
    [{ outcome: "settled", as: "merged" }, { state: "merged" }],
    [{ outcome: "settled", as: "closed" }, { state: "closed" }],
    [{ outcome: "not_waiting" }, { state: "none" }],
  ])("a completion of %j is reported as %j", async (done, out) => {
    h.entrylessDone = done;
    expect(await conflictWaitBody(worker, WHO)).toEqual(out);
  });

  it("a paired renumber round the sweep ended first is still owed its whole review", async () => {
    h.entrylessDone = { outcome: "not_waiting" };
    h.rounds = [{ outcome: "paired_renumber" }];
    expect(await conflictWaitBody(worker, WHO)).toEqual({ state: "in_review" });
  });

  it("C18-15: a runner round whose target changed mid-round is stopped by the end-of-round check, and the hosted completion is never run for it", async () => {
    h.targetChanged = { outcome: "stopped", reason: "merge_conflict" };
    h.entrylessDone = { outcome: "passed" };
    expect(await conflictWaitBody(worker, WHO)).toEqual({ state: "stopped", reason: "merge_conflict" });
  });

  it("no subject, no repository, no worker: nothing to follow; a halted item is halted", async () => {
    h.subject = { reason: "invalid_input" };
    expect(await conflictWaitBody(worker, WHO)).toEqual({ state: "none" });
    expect(await conflictWaitBody(null, WHO)).toEqual({ state: "none" });
    h.subject = { id: "item", headSha: "c".repeat(40) };
    h.halt = { halted: true, halt_epoch: 0 };
    expect(await conflictWaitBody(worker, WHO)).toEqual({ state: "halted" });
  });
});

describe("the subject readers' seams", () => {
  it("the wait follows a round that is open, so it reads the subject in the 'ended' mode (the stored-row fallback); the start never does", async () => {
    await conflictWaitBody(worker, WHO);
    await conflictStartBody(worker, WHO, HEAD, HEAD);
    expect(h.subjectCalls).toEqual([["acct", "item", true], ["acct", "item"]]);
  });

  it("a lookup that failed is asked again next poll (waiting); a confirmed no_open_pr with nothing recorded ends the round and reports closed", async () => {
    h.subject = { reason: "try_later" };
    expect(await conflictWaitBody(worker, WHO)).toEqual({ state: "waiting" });
    expect(h.endedWithoutPr).toBe(0);
    h.subject = { reason: "no_open_pr" };
    expect(await conflictWaitBody(worker, WHO)).toEqual({ state: "closed" });
    expect(h.endedWithoutPr).toBe(1);
  });
});

// D#519 MQ4-e2-b: the round of a runner_local item, from the verdict the runner's refused merge call left on the order. No hosted repository client is opened for it
// (`openQueueGitHub` answers null for a runner_local repository, and the body never asks).
// The start is held until the end of a runner_local round exists (MQ4-e2-c): these tests run it switched on, and the held state is tested below.
const runnerConflictBody = (w: QueueWorker | null, who: typeof WHO) => runnerConflictBodyWith(w, who, true);

describe("runnerConflictBody", () => {
  const ORDER = { state: "failed", reviewed_head: "c".repeat(40), conflict_verdict: "conflict_platform", conflict_base_sha: "d".repeat(40), conflict_base_ref: "main", conflict_files: ["src/a.ts"] };
  beforeEach(() => {
    h.order = { ...ORDER };
    h.github = null;
  });

  it("starts the round from the stored facts for the item's own subject, and reports the start's answer", async () => {
    for (const outcome of ["started", "running", "waiting"]) {
      h.startOut = { outcome };
      expect(await runnerConflictBody(worker, WHO)).toEqual({ state: outcome });
    }
    h.startOut = { outcome: "stopped", reason: "merge_conflict" };
    expect(await runnerConflictBody(worker, WHO)).toEqual({ state: "stopped", reason: "merge_conflict" });
    expect(h.runnerStarts[0]).toEqual([h.subject, { verdict: "conflict_platform", baseSha: "d".repeat(40), baseRef: "main", files: ["src/a.ts"] }]);
    // The hosted decision is never used.
    expect(h.started).toEqual([]);
  });

  it("a foreign verdict is handed on as it is (the start makes the item-22 stop)", async () => {
    h.order = { ...ORDER, conflict_verdict: "conflict_foreign" };
    await runnerConflictBody(worker, WHO);
    expect(h.runnerStarts[0]![1]).toMatchObject({ verdict: "conflict_foreign" });
  });

  it.each([
    ["no order", () => void (h.order = null)],
    ["an order that carries no verdict (an old runner, unknown, any other end)", () => void (h.order = { ...ORDER, conflict_verdict: null, conflict_base_sha: null, conflict_base_ref: null, conflict_files: null })],
    ["an order that is not failed", () => void (h.order = { ...ORDER, state: "authorized" })],
    ["a private head that moved since the order was reviewed", () => void (h.subject = { id: "item", headSha: "e".repeat(40) })],
    ["an item that is not this path's", () => void (h.subject = { reason: "conflict_public_copy" })],
  ])("%s: not applicable, nothing starts", async (_name, arrange) => {
    arrange();
    expect(await runnerConflictBody(worker, WHO)).toEqual({ state: "not_applicable" });
    expect(await runnerConflictBody(null, WHO)).toEqual({ state: "not_applicable" });
    expect(h.runnerStarts).toEqual([]);
  });

  it("a halted item starts nothing", async () => {
    h.halt = { halted: true, halt_epoch: 0 };
    expect(await runnerConflictBody(worker, WHO)).toEqual({ state: "halted" });
    expect(h.runnerStarts).toEqual([]);
  });
});

// D#519 MQ4-e2-c3 (C18-14): the start is on. The held-state tests above/below are replaced by tests of the true state; the explicit `false` keeps the old behaviour as the undo path.
describe("runnerConflictBody with the start on (RUNNER_CONFLICT_START_ENABLED)", () => {
  const ORDER = { state: "failed", reviewed_head: "c".repeat(40), conflict_verdict: "conflict_platform", conflict_base_sha: "d".repeat(40), conflict_base_ref: "main", conflict_files: ["src/a.ts"] };
  beforeEach(() => void (h.order = { ...ORDER }));

  it("ships switched on", () => expect(RUNNER_CONFLICT_START_ENABLED).toBe(true));

  it("the default is the constant: a platform verdict starts the round from the stored facts, and records no stop", async () => {
    expect(await runnerConflictBodyWith(worker, WHO)).toEqual({ state: "started" });
    expect(h.runnerStarts).toEqual([[h.subject, { verdict: "conflict_platform", baseSha: "d".repeat(40), baseRef: "main", files: ["src/a.ts"] }]]);
    expect(h.stops).toEqual([]);
  });

  it("the undo path (the constant false): a platform verdict starts nothing and the item stops as merge_conflict with the stored base and paths recorded", async () => {
    expect(await runnerConflictBodyWith(worker, WHO, false)).toEqual({ state: "stopped", reason: "merge_conflict" });
    expect(h.runnerStarts).toEqual([]);
    expect(h.stops).toEqual([[expect.anything(), h.subject, "round_not_started", "c".repeat(40), "merge_conflict", { baseRef: "main", conflictFiles: ["src/a.ts"] }]]);
  });

  it("a foreign verdict takes the foreign stop in both states", async () => {
    h.order = { ...ORDER, conflict_verdict: "conflict_foreign" };
    await runnerConflictBodyWith(worker, WHO, false);
    await runnerConflictBodyWith(worker, WHO);
    expect(h.runnerStarts).toHaveLength(2);
    expect(h.runnerStarts.every((s) => (s[1] as { verdict: string }).verdict === "conflict_foreign")).toBe(true);
    expect(h.stops).toEqual([]);
  });
});

describe("D#519 MQ4-e2-c3 (C18-14, C18-15): what the constant touches, and a runner_local repository never reaches the hosted starter", () => {
  it("only the runner conflict path reads the constant: an ordinary fix round and a sandbox round do not", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const roots = [join(__dirname, ".."), join(__dirname, "../../../packages")];
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".next" || e.name.startsWith(".")) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && readFileSync(p, "utf8").includes("RUNNER_CONFLICT_START_ENABLED")) readers.push(p.replace(/^.*\/(apps|packages)\//, "$1/"));
      }
    };
    for (const r of roots) walk(r);
    expect(readers.sort()).toEqual(["apps/web/lib/mergeQueue.ts", "apps/web/lib/mergeQueueWait.ts"]);
  });

  it("conflictStartBody (the direct gate's hosted decision) never starts a runner_local repository: no hosted client, so nothing starts", async () => {
    h.github = null;
    expect(await conflictStartBody(worker, WHO, HEAD, HEAD)).toEqual({ state: "not_applicable" });
    expect(h.started).toEqual([]);
    expect(h.runnerStarts).toEqual([]);
  });
});

// D#483 S5-j2e-RUNNER: a runner_local item's plane-merge order was blocked for an overlap and the runner sent facts. The facts are a hint: see the lying-runner tests.
describe("runnerOrderRerouteBody", () => {
  const ORDER = { state: "blocked", reviewed_head: "c".repeat(40), created_at: new Date(0), outcome_code: "overlap_unreviewed", conflict_verdict: "conflict_platform", conflict_base_sha: "d".repeat(40), conflict_base_ref: "main", conflict_files: ["src/a.ts"] };
  beforeEach(() => {
    h.order = { ...ORDER };
    h.gateEvent = { reasons: ["overlap_unreviewed"] };
    h.github = null;
    h.runnerOpen = true;
    h.fenceCalls.length = 0;
  });

  it("ships switched on", () => expect(RUNNER_ORDER_REROUTE_ENABLED).toBe(true));

  it("starts the existing round from the stored facts, with the default branch's tip as read now, and records its stops under the gate's code", async () => {
    for (const outcome of ["started", "running", "waiting"]) {
      h.startOut = { outcome };
      expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: outcome });
    }
    expect(h.runnerStarts[0]).toEqual([h.subject, { verdict: "conflict_platform", baseSha: "f".repeat(40), baseRef: "main", files: ["src/a.ts"] }, { eventCode: "overlap_unreviewed" }]);
    expect(h.started).toEqual([]);
    h.startOut = { outcome: "stopped", reason: "overlap_unreviewed" };
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "stopped", reason: "overlap_unreviewed" });
  });

  it("an overlap together with an out-of-order number still re-routes (the round runs for the overlap)", async () => {
    h.gateEvent = { reasons: ["ordered_resource_out_of_order", "overlap_unreviewed"] };
    h.startOut = { outcome: "started" };
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "started" });
  });

  it("a foreign verdict is handed on as it is: the start makes the foreign stop and no round runs", async () => {
    h.order = { ...ORDER, conflict_verdict: "conflict_foreign" };
    await runnerOrderRerouteBody(worker, WHO);
    expect(h.runnerStarts[0]![1]).toMatchObject({ verdict: "conflict_foreign" });
  });

  it.each([
    ["no order", () => void (h.order = null)],
    ["an order that is not blocked", () => void (h.order = { ...ORDER, state: "failed" })],
    ["a block for another code", () => void (h.order = { ...ORDER, outcome_code: "ci_not_green" })],
    ["no gate answer on record", () => void (h.gateEvent = null)],
    ["a gate answer with another reason beside the overlap", () => void (h.gateEvent = { reasons: ["overlap_unreviewed", "ci_not_green"] })],
    ["a number out of order alone (renumber is not automatic on a local runner)", () => void (h.gateEvent = { reasons: ["ordered_resource_out_of_order"] })],
    ["an item that is not this path's", () => void (h.subject = { reason: "conflict_public_copy" })],
    ["a repository the fence cannot open", () => void (h.runnerOpen = false)],
  ])("%s: not applicable, nothing starts", async (_name, arrange) => {
    arrange();
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "not_applicable" });
    expect(await runnerOrderRerouteBody(null, WHO)).toEqual({ state: "not_applicable" });
    expect(h.runnerStarts).toEqual([]);
  });

  it("a head that moved since the order was reviewed goes back to review, nothing starts", async () => {
    h.subject = { id: "item", headSha: "e".repeat(40) };
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "in_review" });
    expect(h.runnerStarts).toEqual([]);
  });

  it("an order with no verdict (an older runner, unknown) is a recorded stop under overlap_unreviewed with its own reason, and no round starts", async () => {
    h.order = { ...ORDER, conflict_verdict: null, conflict_base_sha: null, conflict_base_ref: null, conflict_files: null };
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "stopped", reason: "overlap_unreviewed" });
    expect(h.stops).toEqual([[expect.anything(), h.subject, "overlap_facts_missing", "c".repeat(40), "overlap_unreviewed"]]);
    expect(h.runnerStarts).toEqual([]);
  });

  it("a halted item starts nothing", async () => {
    h.halt = { halted: true, halt_epoch: 0 };
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "halted" });
    expect(h.runnerStarts).toEqual([]);
  });

  it("undo path: with the constant false the answer is not applicable before any read, and the order's stop stands", async () => {
    h.subjectCalls.length = 0;
    expect(await runnerOrderRerouteBody(worker, WHO, false)).toEqual({ state: "not_applicable" });
    expect(h.runnerStarts).toEqual([]);
    expect(h.stops).toEqual([]);
    expect(h.subjectCalls).toEqual([]);
    expect(h.fenceCalls).toEqual([]);
  });

  it("a lying runner: a hundred paths that name nothing change nothing the cloud reads. The only fence read is the default branch's tip, and the paths reach the start as its file list alone", async () => {
    const lie = Array.from({ length: 100 }, (_, i) => `nowhere/${i}.ts`);
    h.order = { ...ORDER, conflict_files: lie };
    h.startOut = { outcome: "started" };
    await runnerOrderRerouteBody(worker, WHO);
    expect(h.fenceCalls).toEqual(["defaultBranchTip"]);
    expect(h.runnerStarts).toHaveLength(1);
    expect((h.runnerStarts[0]![1] as { files: string[] }).files).toEqual(lie);
  });
});

describe("S5-j2e-RUNNER: the paired round records the public CI signal names at its start, once", () => {
  const PRE = "1".repeat(40);
  const ORDER = { state: "blocked", reviewed_head: "c".repeat(40), created_at: new Date(0), outcome_code: "overlap_unreviewed", conflict_verdict: "conflict_platform", conflict_base_sha: "d".repeat(40), conflict_base_ref: "main", conflict_files: ["src/a.ts"], expected_public_head: PRE };
  const COPY = { paired: true, pr: { owner: "o", name: "n", number: 9, branch: "fx/p-1", stampedHead: "b".repeat(40), pushState: "pr_opened", sourceHead: null, overlayGlobs: [], managedByPerson: false } };
  beforeEach(() => {
    h.order = { ...ORDER };
    h.gateEvent = { reasons: ["overlap_unreviewed"] };
    h.github = null;
    h.runnerOpen = true;
    h.paired = COPY;
    h.subject = { id: "item", headSha: "c".repeat(40), roundsUsed: 0 };
    h.publicLive = { head: PRE, names: ["ci/test", "ci/slow"], fail: false };
    h.publicAsked = [];
    h.runnerStarts = [];
    h.startOut = { outcome: "started" };
    h.pairedThrows = null;
    h.reported = [];
  });

  it("when the public pull request cannot be read at all, nothing is recorded (fail closed), the round still starts, and only the error is reported", async () => {
    const boom = new Error("pull request read failed");
    h.pairedThrows = boom;
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "started" });
    expect(h.runnerStarts[0]![2]).toEqual({ eventCode: "overlap_unreviewed" });
    expect(h.reported).toEqual([[boom, { stage: "merge_queue_wait.paired_round_shape" }]]);
  });

  it("the live public head is the order's head: the names go to the start with the shape, and nothing else is read", async () => {
    await runnerOrderRerouteBody(worker, WHO);
    expect(h.runnerStarts[0]![2]).toEqual({ eventCode: "overlap_unreviewed", expectedSignals: ["ci/test", "ci/slow"] });
    expect(h.publicAsked).toEqual([PRE]);
  });

  it("the same for a round started from a failed order's verdict", async () => {
    h.order = { ...ORDER, state: "failed" };
    await runnerConflictBodyWith(worker, WHO);
    expect(h.runnerStarts[0]![2]).toEqual({ expectedSignals: ["ci/test", "ci/slow"] });
  });

  it.each([
    ["a public head that is not the order's (the fence answers for the last commit whatever is asked)", () => void (h.publicLive.head = "2".repeat(40))],
    ["a read that fails", () => void (h.publicLive.fail = true)],
    ["a head that shows no signal", () => void (h.publicLive.names = [])],
    ["a later round (the head was republished by the first)", () => void (h.subject = { id: "item", headSha: "c".repeat(40), roundsUsed: 1 })],
    ["no open public pull request", () => void (h.paired = { paired: true, pr: null })],
    ["an unpaired item", () => void (h.paired = null)],
  ])("records nothing for %s: the round still starts, and the gate then never reads CI as green", async (_name, arrange) => {
    arrange();
    expect(await runnerOrderRerouteBody(worker, WHO)).toEqual({ state: "started" });
    expect(h.runnerStarts[0]![2]).toEqual({ eventCode: "overlap_unreviewed" });
  });
});

// The bound itself lives in the real decision (not mocked here): a lying runner's facts cost at most one round and fail closed when the table would not hold them.
describe("a lying runner's facts at the decision: one bounded round, never more", () => {
  const FACTS = { verdict: "conflict_platform" as const, baseSha: "d".repeat(40), baseRef: "main", files: ["src/a.ts"] };
  const actual = () => vi.importActual<typeof import("../../../packages/pipeline/src/mergeQueue/conflict")>("../../../packages/pipeline/src/mergeQueue/conflict");

  it("with every round used the start refuses (rounds_exhausted), whatever the facts say", async () => {
    const { decideFromRunnerFacts } = await actual();
    const { MAX_CONFLICT_ROUNDS } = await vi.importActual<typeof import("../../../packages/pipeline/src/mergeQueue/policy")>("../../../packages/pipeline/src/mergeQueue/policy");
    expect(MAX_CONFLICT_ROUNDS).toBe(2);
    expect(decideFromRunnerFacts(FACTS, MAX_CONFLICT_ROUNDS - 1)).toMatchObject({ go: true });
    expect(decideFromRunnerFacts(FACTS, MAX_CONFLICT_ROUNDS)).toMatchObject({ go: false, code: "rounds_exhausted" });
  });

  it("facts the table would not hold (a path outside the repository, more than a hundred, an empty list, a bad sha) fail closed as unreadable: no round", async () => {
    const { decideFromRunnerFacts } = await actual();
    for (const files of [["../x"], ["/abs/x"], Array.from({ length: 101 }, (_, i) => `a${i}.ts`), []]) expect(decideFromRunnerFacts({ ...FACTS, files }, 0)).toMatchObject({ go: false, code: "unreadable" });
    expect(decideFromRunnerFacts({ ...FACTS, baseSha: "zz" }, 0)).toMatchObject({ go: false, code: "unreadable" });
  });
});

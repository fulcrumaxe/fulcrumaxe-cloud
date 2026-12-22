import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ loadReviewContext: vi.fn(), attestQueueEntry: vi.fn(), attestGate1Head: vi.fn(), listQueueEntryCandidates: vi.fn() }));
vi.mock("@fx/pipeline", async (original) => ({ ...(await original<typeof import("@fx/pipeline")>()), loadReviewContext: mocks.loadReviewContext, attestQueueEntry: mocks.attestQueueEntry, attestGate1Head: mocks.attestGate1Head, listQueueEntryCandidates: mocks.listQueueEntryCandidates }));

import { GATE1_QUEUE_DOCUMENTS } from "@fx/runner-cloud";
import { MERGE_QUEUE_ENTRY_DOCUMENT } from "@fx/github";
import { MAX_EXIT_RECHECKS, readQueueEntryWake, readQueueExit, wakeGate1QueueEntry } from "../lib/gate1QueueEntry";

/** D#6 CLOUD-POSTS-FX-GATE1 PR 1d: the check_suite wake for a merge-queue entry commit, and how it finds the item and opens the attester's client. */
/** GitHub's branch for PR 12's entry is `gh-readonly-queue/main/pr-12-<BASE>`: the trailing sha is the commit the entry is built on (main's tip, or the
 * entry ahead), not the pull request's head (as this repository's own merge_group runs show). */
const BASE = "2b".repeat(20);
const PR_HEAD = "c3".repeat(20);
const ENTRY = "a2".repeat(20);
const ACCOUNT = "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5e";
const ITEM = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const payload = (over: Record<string, unknown> = {}, suite: Record<string, unknown> = {}) => ({
  action: "completed",
  repository: { full_name: "acme/widgets-public" },
  check_suite: { head_sha: ENTRY, head_branch: `gh-readonly-queue/main/pr-12-${BASE}`, conclusion: "failure", app: { id: 15368 }, pull_requests: [], ...suite },
  ...over,
});

describe("readQueueEntryWake", () => {
  it("a completed GitHub Actions suite on a queue branch, whatever its conclusion: base branch, number, the entry's BASE sha (from the name) and the entry commit", () => {
    for (const conclusion of ["success", "failure", "cancelled", null]) {
      expect(readQueueEntryWake("check_suite", payload({}, { conclusion }))).toEqual({ repoFullName: "acme/widgets-public", base: "main", prNumber: 12, baseSha: BASE, entrySha: ENTRY });
    }
    expect(readQueueEntryWake("check_suite", payload({}, { head_branch: `gh-readonly-queue/release-2.x/pr-7-${BASE}` }))).toMatchObject({ base: "release-2.x", prNumber: 7, baseSha: BASE });
    // The wake never names a pull request head: the attester takes it from the queue's own entry.
    expect(readQueueEntryWake("check_suite", payload())).not.toHaveProperty("prHead");
  });

  it("anything else wakes nothing", () => {
    const branches = [`gh-readonly-queue/main/pr-12-${BASE.slice(1)}`, `gh-readonly-queue/main/pr-012-${BASE}`, `gh-readonly-queue/main/pr-12-${BASE.toUpperCase()}`, `gh-readonly-queue/main/pr-12-${BASE}/x`, `x/gh-readonly-queue/main/pr-12-${BASE}`, `gh-readonly-queue/../pr-12-${BASE}`, `gh-readonly-queue/a..b/pr-12-${BASE}`, `fx/issue-12`, "main"];
    for (const head_branch of branches) expect(readQueueEntryWake("check_suite", payload({}, { head_branch })), head_branch).toBeNull();
    for (const app of [{ id: 1 }, { id: "15368" }, null]) expect(readQueueEntryWake("check_suite", payload({}, { app }))).toBeNull();
    for (const head_sha of ["main", ENTRY.slice(2), null]) expect(readQueueEntryWake("check_suite", payload({}, { head_sha }))).toBeNull();
    for (const action of ["requested", "rerequested", undefined]) expect(readQueueEntryWake("check_suite", payload({ action }))).toBeNull();
    expect(readQueueEntryWake("check_run", payload())).toBeNull();
    expect(readQueueEntryWake("check_suite", payload({ repository: { full_name: "not a repo" } }))).toBeNull();
  });
});

function pool(rows: Array<{ work_item_id: string; managed: boolean }>) {
  const statements: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const client = { query: async (sql: string, params?: unknown[]) => (statements.push({ sql, params }), { rows: /FROM plane_pushes/.test(sql) ? rows : [], rowCount: 0 }), release: () => undefined };
  return { pool: { connect: async () => client } as never, statements };
}
const event = (p: unknown = payload()) => ({ accountId: ACCOUNT, eventName: "check_suite", payload: p });
const LISTED = new Set(["acme/widgets-public"]);

describe("wakeGate1QueueEntry", () => {
  beforeEach(() => {
    mocks.loadReviewContext.mockReset().mockResolvedValue({ ok: true, ctx: { repoId: "r1", owner: "acme", name: "widgets", executionMode: "runner_local" } });
    mocks.attestQueueEntry.mockReset().mockResolvedValue({ kind: "wait", reason: "check_running" });
  });

  it("finds the item by OUR push record and asks the attester through the attester's fenced client (A18 goes, the squash call does not)", async () => {
    const p = pool([{ work_item_id: ITEM, managed: false }]);
    const seen: string[] = [];
    const inner = { request: vi.fn(async (r: { method: string; path: string }) => (seen.push(`${r.method} ${r.path}`), { status: 200, body: {} })) };
    const open = vi.fn(async () => inner as never);
    mocks.attestQueueEntry.mockImplementation(async (http: { graphql: (op: string, v: unknown) => Promise<unknown>; request: (r: unknown) => Promise<unknown> }, input: { ourLogin: () => Promise<string> }) => {
      await http.graphql("Gate1QueueEntries", { owner: "acme", name: "widgets-public", branch: "main" });
      await expect(http.request({ method: "PUT", path: "/repos/acme/widgets-public/pulls/12/merge", body: { sha: PR_HEAD, merge_method: "squash" } })).rejects.toThrow(/refused/);
      expect(await input.ourLogin()).toBe("bot-for-r1");
      return { kind: "posted", state: "success" };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      expect(await wakeGate1QueueEntry(p.pool, event(), { open, repos: LISTED, ourLogin: async (id) => `bot-for-${id}` })).toEqual({ kind: "posted", state: "success" });
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
    const q = p.statements.find((s) => /FROM plane_pushes/.test(s.sql))!;
    expect(q.params).toEqual([ACCOUNT, "acme/widgets-public", 12]);
    // Counted before any filter: the person-managed flag is read, never filtered out in SQL.
    expect(q.sql).toMatch(/managed_by_person_at IS NOT NULL\) AS managed/);
    expect(q.sql).not.toMatch(/WHERE[^]*managed_by_person_at IS NULL/);
    expect(open).toHaveBeenCalledWith("merge_gate", expect.objectContaining({ repoId: "r1", owner: "acme", name: "widgets-public", allowGraphql: true }));
    expect(seen).toEqual(["POST /graphql"]);
    expect((inner.request.mock.calls[0]![0] as unknown as { body: { query: string } }).body.query).toBe(GATE1_QUEUE_DOCUMENTS.Gate1QueueEntries);
    expect(mocks.attestQueueEntry.mock.calls[0]![1]).toMatchObject({ repos: LISTED, owner: "acme", name: "widgets-public", base: "main", prNumber: 12, baseSha: BASE, entrySha: ENTRY });
    expect(mocks.attestQueueEntry.mock.calls[0]![1]).not.toHaveProperty("prHead");
    // A runner_local item is never handed the entry document: its fenced client reads A18.
    expect(mocks.attestQueueEntry.mock.calls[0]![1]).not.toHaveProperty("entryDocument");
  });

  it("PR 1e: a hosted (sandbox) item asks the attester through the plain merge_gate client, with the pinned entry document and no allowGraphql", async () => {
    mocks.loadReviewContext.mockResolvedValue({ ok: true, ctx: { repoId: "r1", owner: "acme", name: "widgets", executionMode: "sandbox" } });
    const inner = { request: vi.fn(async () => ({ status: 200, body: [] })) };
    const open = vi.fn(async () => inner as never);
    mocks.attestQueueEntry.mockImplementation(async (http: unknown, input: { ourLogin: () => Promise<string> }) => {
      // The plain installation client as opened: no fence in front of it (so no fixed documents of the fence).
      expect(http).toBe(inner);
      expect(await input.ourLogin()).toBe("bot-for-r1");
      return { kind: "wait", reason: "entry_not_queued" };
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      expect(await wakeGate1QueueEntry(pool([{ work_item_id: ITEM, managed: false }]).pool, event(), { open, repos: LISTED, ourLogin: async (id) => `bot-for-${id}` })).toEqual({ kind: "wait", reason: "entry_not_queued" });
    } finally {
      info.mockRestore();
    }
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("merge_gate", { repoId: "r1", owner: "acme", name: "widgets-public" });
    expect(mocks.attestQueueEntry.mock.calls[0]![1]).toMatchObject({ repos: LISTED, owner: "acme", name: "widgets-public", base: "main", prNumber: 12, baseSha: BASE, entrySha: ENTRY, entryDocument: MERGE_QUEUE_ENTRY_DOCUMENT });
    // The same person-managed rule as runner_local: any person-managed match stops a hosted item too, before anything is loaded or opened.
    mocks.loadReviewContext.mockClear();
    const open2 = vi.fn();
    expect(await wakeGate1QueueEntry(pool([{ work_item_id: ITEM, managed: false }, { work_item_id: ITEM, managed: true }]).pool, event(), { open: open2, repos: LISTED })).toBeNull();
    expect(mocks.loadReviewContext).not.toHaveBeenCalled();
    expect(open2).not.toHaveBeenCalled();
  });

  it("an unlisted repository (or the setting unset) reads nothing of ours; no item, two items or an unloadable one asks nothing", async () => {
    const saved = process.env.FX_GATE1_ATTEST_REPOS;
    delete process.env.FX_GATE1_ATTEST_REPOS;
    try {
      for (const repos of [new Set(["acme/other"]), new Set<string>(), undefined]) {
        const p = pool([{ work_item_id: ITEM, managed: false }]);
        expect(await wakeGate1QueueEntry(p.pool, event(), { open: vi.fn(), ...(repos ? { repos } : {}) })).toBeNull();
        expect(p.statements).toEqual([]);
      }
    } finally {
      if (saved !== undefined) process.env.FX_GATE1_ATTEST_REPOS = saved;
    }
    // No item; two items; and ANY person-managed match (alone, beside one of ours, or the same item's other record): nothing is loaded or asked.
    const managedCases = [
      [],
      [{ work_item_id: ITEM, managed: false }, { work_item_id: "other", managed: false }],
      [{ work_item_id: ITEM, managed: true }],
      [{ work_item_id: ITEM, managed: false }, { work_item_id: "other", managed: true }],
      [{ work_item_id: "other", managed: true }, { work_item_id: ITEM, managed: false }],
      [{ work_item_id: ITEM, managed: false }, { work_item_id: ITEM, managed: true }],
    ];
    for (const rows of managedCases) {
      mocks.loadReviewContext.mockClear();
      const open = vi.fn();
      expect(await wakeGate1QueueEntry(pool(rows).pool, event(), { open, repos: LISTED }), JSON.stringify(rows)).toBeNull();
      expect(mocks.loadReviewContext).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    }
    for (const loaded of [{ ok: false, reason: "not_found" }]) {
      mocks.loadReviewContext.mockResolvedValueOnce(loaded);
      const open = vi.fn();
      expect(await wakeGate1QueueEntry(pool([{ work_item_id: ITEM, managed: false }]).pool, event(), { open, repos: LISTED })).toBeNull();
      expect(open).not.toHaveBeenCalled();
    }
    expect(mocks.attestQueueEntry).not.toHaveBeenCalled();
    expect(await wakeGate1QueueEntry(pool([]).pool, event(payload({}, { head_branch: "main" })), { open: vi.fn(), repos: LISTED })).toBeNull();
  });
});

describe("wakeGate1QueueEntry: the head attester handed to the queue entry for a group head that lacks our fx-gate1", () => {
  const H11 = "11".repeat(20);
  const ITEM11 = "7a7a7a7a-0000-4000-8000-000000000011";
  /** The records by public pull request number: the entry's own (12) and the group head ahead (11). */
  function pools(byPr: Record<number, Array<{ work_item_id: string; managed: boolean; head_sha: string | null }>>) {
    const statements: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const client = { query: async (sql: string, params?: unknown[]) => (statements.push({ sql, params }), { rows: /FROM plane_pushes/.test(sql) ? (byPr[params![2] as number] ?? []) : [], rowCount: 0 }), release: () => undefined };
    return { pool: { connect: async () => client } as never, statements };
  }
  const own = { 12: [{ work_item_id: ITEM, managed: false, head_sha: PR_HEAD }] };
  type FakeResponse = { status: number; body: Record<string, unknown> };
  /** A hosted entry document's `pullRequest`, still queued, at the given head. */
  const queuedPr = (headRefOid: string) => ({ state: "OPEN", headRefOid, mergeQueueEntry: { id: "q1", state: "QUEUED", position: 0 } });
  /** The default live-head answer for both the fenced A18 document and the hosted pinned entry document: pull request 11 at H11. */
  function liveHeadRequest(r: { body?: { query?: string } }): FakeResponse {
    if (r.body?.query === GATE1_QUEUE_DOCUMENTS.Gate1QueueEntries) return { status: 200, body: { data: { repository: { mergeQueue: { entries: { nodes: [{ pullRequest: { number: 11, headRefOid: H11 } }] } } } } } };
    if (r.body?.query === MERGE_QUEUE_ENTRY_DOCUMENT) return { status: 200, body: { data: { repository: { pullRequest: queuedPr(H11) } } } };
    return { status: 200, body: {} };
  }
  async function handedHead(byPr: Record<number, Array<{ work_item_id: string; managed: boolean; head_sha: string | null }>>, executionMode = "runner_local") {
    mocks.loadReviewContext.mockResolvedValue({ ok: true, ctx: { repoId: "r1", owner: "acme", name: "widgets", executionMode } });
    const inner = { request: vi.fn(async (r: { method: string; path: string; body?: { query?: string; variables?: Record<string, unknown> } }): Promise<FakeResponse> => liveHeadRequest(r)) };
    const open = vi.fn(async () => inner as never);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await wakeGate1QueueEntry(pools(byPr).pool, event(), { open, repos: LISTED, ourLogin: async (id) => `bot-for-${id}` });
    } finally {
      info.mockRestore();
    }
    const input = mocks.attestQueueEntry.mock.calls.at(-1)![1] as { attestHead: (e: { prNumber: number; head: string }) => Promise<boolean> };
    return { attestHead: input.attestHead, open, inner };
  }
  beforeEach(() => {
    mocks.loadReviewContext.mockReset();
    mocks.attestQueueEntry.mockReset().mockResolvedValue({ kind: "wait", reason: "group_head_unattested" });
    mocks.attestGate1Head.mockReset().mockResolvedValue({ kind: "posted", state: "success" });
  });

  it("a group head that is one of our items, stamped at the queue's head: the head attester runs for that pull request, on a client that holds the attester's entries", async () => {
    const { attestHead, open, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] });
    expect(await attestHead({ prNumber: 11, head: H11 })).toBe(true);
    expect(mocks.attestGate1Head).toHaveBeenCalledTimes(1);
    const [, call] = mocks.attestGate1Head.mock.calls[0]!;
    expect(call).toMatchObject({ repos: LISTED, owner: "acme", name: "widgets-public", number: 11, sha: H11 });
    expect(await call.ourLogin()).toBe("bot-for-r1");
    // The live head, not the entry's stamped one: a fresh A18 read through the same fenced client, one per call.
    expect(await call.readHead()).toBe(H11);
    expect(inner.request).toHaveBeenCalledWith({ method: "POST", path: "/graphql", body: { query: GATE1_QUEUE_DOCUMENTS.Gate1QueueEntries, variables: { owner: "acme", name: "widgets-public", branch: "main" } } });
    // The second client (after the entry's own) is the attester's: the fence with A14 to A17 (allowGraphql), never the merge call.
    expect(open).toHaveBeenLastCalledWith("merge_gate", expect.objectContaining({ repoId: "r1", owner: "acme", name: "widgets-public", allowGraphql: true }));
    // The group head that is already attested ("already") counts too.
    mocks.attestGate1Head.mockResolvedValue({ kind: "already" });
    expect(await attestHead({ prNumber: 11, head: H11 })).toBe(true);
  });

  it("a hosted item's group head is attested through the plain client (no fence), with the pinned entry document carrying the number", async () => {
    const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] }, "sandbox");
    expect(await attestHead({ prNumber: 11, head: H11 })).toBe(true);
    expect(mocks.attestGate1Head.mock.calls[0]![0]).toBe(inner);
    const [, call] = mocks.attestGate1Head.mock.calls[0]!;
    expect(await call.readHead()).toBe(H11);
    expect(inner.request).toHaveBeenCalledWith({ method: "POST", path: "/graphql", body: { query: MERGE_QUEUE_ENTRY_DOCUMENT, variables: { owner: "acme", name: "widgets-public", number: 11 } } });
  });

  it("a head that moved reads live as the pushed-to sha (not H11), on both clients", async () => {
    const MOVED = "9".repeat(40);
    for (const executionMode of ["runner_local", "sandbox"]) {
      mocks.attestGate1Head.mockClear();
      const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] }, executionMode);
      const nodes = [{ pullRequest: { number: 11, headRefOid: MOVED } }];
      inner.request.mockImplementation(async (r: { body?: { query?: string } }): Promise<FakeResponse> => (r.body?.query === GATE1_QUEUE_DOCUMENTS.Gate1QueueEntries ? { status: 200, body: { data: { repository: { mergeQueue: { entries: { nodes } } } } } } : r.body?.query === MERGE_QUEUE_ENTRY_DOCUMENT ? { status: 200, body: { data: { repository: { pullRequest: queuedPr(MOVED) } } } } : { status: 200, body: {} }));
      await attestHead({ prNumber: 11, head: H11 });
      const [, call] = mocks.attestGate1Head.mock.calls[0]!;
      expect(await call.readHead(), executionMode).toBe(MOVED);
    }
  });

  it("a pull request no longer in the queue, or a node without a 40-hex head, reads live as a value that cannot equal the sha (the empty string), on both clients", async () => {
    for (const executionMode of ["runner_local", "sandbox"]) {
      for (const nodes of [[{ pullRequest: { number: 11, headRefOid: "zz".repeat(20) } }], [{ pullRequest: { number: 12, headRefOid: H11 } }], [] as Array<{ pullRequest: { number: number; headRefOid: string } }>]) {
        mocks.attestGate1Head.mockClear();
        const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] }, executionMode);
        const node = nodes.find((n) => n.pullRequest.number === 11);
        inner.request.mockImplementation(async (r: { body?: { query?: string } }): Promise<FakeResponse> => (r.body?.query === GATE1_QUEUE_DOCUMENTS.Gate1QueueEntries ? { status: 200, body: { data: { repository: { mergeQueue: { entries: { nodes } } } } } } : r.body?.query === MERGE_QUEUE_ENTRY_DOCUMENT ? { status: 200, body: { data: { repository: { pullRequest: node === undefined ? null : { headRefOid: node.pullRequest.headRefOid } } } } } : { status: 200, body: {} }));
        await attestHead({ prNumber: 11, head: H11 });
        const [, call] = mocks.attestGate1Head.mock.calls[0]!;
        expect(await call.readHead(), JSON.stringify({ executionMode, nodes })).toBe("");
      }
    }
    // The queue gone entirely (a fenced `mergeQueue: null`) answers the same.
    mocks.attestGate1Head.mockClear();
    const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] });
    inner.request.mockImplementation(async (r: { body?: { query?: string } }): Promise<FakeResponse> => (r.body?.query === GATE1_QUEUE_DOCUMENTS.Gate1QueueEntries ? { status: 200, body: { data: { repository: { mergeQueue: null } } } } : { status: 200, body: {} }));
    await attestHead({ prNumber: 11, head: H11 });
    const [, call] = mocks.attestGate1Head.mock.calls[0]!;
    expect(await call.readHead()).toBe("");
  });

  it("a hosted pull request dequeued with its head unchanged reads live as the empty string, not the unchanged sha", async () => {
    for (const pr of [{ state: "OPEN", headRefOid: H11, mergeQueueEntry: null }, { state: "CLOSED", headRefOid: H11, mergeQueueEntry: { id: "q1", state: "LOCKED", position: 0 } }, { state: "OPEN", headRefOid: H11 }]) {
      mocks.attestGate1Head.mockClear();
      const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] }, "sandbox");
      inner.request.mockImplementation(async (r: { body?: { query?: string } }): Promise<FakeResponse> => (r.body?.query === MERGE_QUEUE_ENTRY_DOCUMENT ? { status: 200, body: { data: { repository: { pullRequest: pr } } } } : { status: 200, body: {} }));
      await attestHead({ prNumber: 11, head: H11 });
      const [, call] = mocks.attestGate1Head.mock.calls[0]!;
      expect(await call.readHead(), JSON.stringify(pr)).toBe("");
    }
  });

  it("an unreadable live-head answer throws out of readHead; it never reads as a matching head, on both clients", async () => {
    // Errors alongside otherwise valid, matching data: the errors check alone must still fail it, not the `isObj(data)` check.
    const fencedWithData = { status: 200, body: { data: { repository: { mergeQueue: { entries: { nodes: [{ pullRequest: { number: 11, headRefOid: H11 } }] } } } }, errors: [{ message: "nope" }] } };
    const hostedWithData = { status: 200, body: { data: { repository: { pullRequest: queuedPr(H11) } }, errors: [{ message: "nope" }] } };
    // A non-200 status with an otherwise fully valid, matching body: the status check alone must still fail it.
    const hostedNon200WithData = { status: 500, body: { data: { repository: { pullRequest: queuedPr(H11) } } } };
    const fencedNon200WithData = { status: 500, body: { data: fencedWithData.body.data } };
    const fencedAnswers: FakeResponse[] = [{ status: 500, body: {} }, { status: 200, body: { errors: [{ message: "nope" }] } }, { status: 200, body: {} }, fencedWithData, fencedNon200WithData];
    for (const answer of fencedAnswers) {
      mocks.attestGate1Head.mockClear();
      const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] });
      inner.request.mockImplementation(async (r: { body?: { query?: string } }): Promise<FakeResponse> => (r.body?.query === GATE1_QUEUE_DOCUMENTS.Gate1QueueEntries ? answer : { status: 200, body: {} }));
      await attestHead({ prNumber: 11, head: H11 });
      const [, call] = mocks.attestGate1Head.mock.calls[0]!;
      await expect(call.readHead(), JSON.stringify(answer)).rejects.toThrow(/unreadable/);
    }
    const hostedAnswers: FakeResponse[] = [{ status: 500, body: {} }, { status: 200, body: { errors: [{ message: "nope" }] } }, { status: 200, body: {} }, hostedWithData, hostedNon200WithData];
    for (const answer of hostedAnswers) {
      mocks.attestGate1Head.mockClear();
      const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] }, "sandbox");
      inner.request.mockImplementation(async (r: { body?: { query?: string } }): Promise<FakeResponse> => (r.body?.query === MERGE_QUEUE_ENTRY_DOCUMENT ? answer : { status: 200, body: {} }));
      await attestHead({ prNumber: 11, head: H11 });
      const [, call] = mocks.attestGate1Head.mock.calls[0]!;
      await expect(call.readHead(), JSON.stringify(answer)).rejects.toThrow(/unreadable/);
    }
  });

  it("a hosted node without a 40-hex head reads live as the empty string, isolated from the queued/state checks", async () => {
    for (const headRefOid of ["zz".repeat(20), H11.slice(1), PR_HEAD.toUpperCase()]) {
      mocks.attestGate1Head.mockClear();
      const { attestHead, inner } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] }, "sandbox");
      inner.request.mockImplementation(async (r: { body?: { query?: string } }): Promise<FakeResponse> => (r.body?.query === MERGE_QUEUE_ENTRY_DOCUMENT ? { status: 200, body: { data: { repository: { pullRequest: queuedPr(headRefOid) } } } } : { status: 200, body: {} }));
      await attestHead({ prNumber: 11, head: H11 });
      const [, call] = mocks.attestGate1Head.mock.calls[0]!;
      expect(await call.readHead(), headRefOid).toBe("");
    }
  });

  it("not our item (a team pull request), a person-managed or doubly-recorded one, or a head the platform did not stamp: false, and the head attester is never called", async () => {
    const cases: Array<Record<number, Array<{ work_item_id: string; managed: boolean; head_sha: string | null }>>> = [
      {},
      { 11: [{ work_item_id: ITEM11, managed: true, head_sha: H11 }] },
      { 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }, { work_item_id: ITEM, managed: false, head_sha: H11 }] },
      { 11: [{ work_item_id: ITEM11, managed: false, head_sha: "9".repeat(40) }] },
      { 11: [{ work_item_id: ITEM11, managed: false, head_sha: null }] },
    ];
    for (const c of cases) {
      mocks.attestQueueEntry.mockClear();
      const { attestHead } = await handedHead({ ...own, ...c });
      expect(await attestHead({ prNumber: 11, head: H11 }), JSON.stringify(c)).toBe(false);
    }
    mocks.attestQueueEntry.mockClear();
    const { attestHead } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] });
    mocks.loadReviewContext.mockResolvedValue({ ok: false, reason: "not_found" });
    expect(await attestHead({ prNumber: 11, head: H11 })).toBe(false);
    expect(mocks.attestGate1Head).not.toHaveBeenCalled();
  });

  it("the head attester's wait or a failure it posted is false (the entry then waits); a throw is a throw", async () => {
    const { attestHead } = await handedHead({ ...own, 11: [{ work_item_id: ITEM11, managed: false, head_sha: H11 }] });
    for (const out of [{ kind: "wait", reason: "run_before_label" }, { kind: "label_added" }, { kind: "posted", state: "failure", reason: "ci_red" }, { kind: "off" }]) {
      mocks.attestGate1Head.mockResolvedValue(out);
      expect(await attestHead({ prNumber: 11, head: H11 }), JSON.stringify(out)).toBe(false);
    }
    mocks.attestGate1Head.mockRejectedValue(new Error("gate1 attest: files unreadable"));
    await expect(attestHead({ prNumber: 11, head: H11 })).rejects.toThrow(/files unreadable/);
  });
});

describe("a pull request leaving the merge queue re-checks the entries behind it", () => {
  const exitPayload = (action: string, over: Record<string, unknown> = {}) => ({ action, repository: { full_name: "acme/widgets-public" }, pull_request: { number: 11, merged: action === "closed", base: { ref: "main" } }, ...over });
  const exitEvent = (action = "closed", over: Record<string, unknown> = {}) => ({ accountId: ACCOUNT, eventName: "pull_request", payload: exitPayload(action, over) });
  const E12 = ENTRY;
  const cand = (prNumber: number, entrySha: string) => ({ prNumber, baseSha: BASE, entrySha });
  /** Pull request 12 is ours; 11 (the one that left) is a team pull request; 13 is not ours either. */
  const records = (n: number) => (n === 12 ? [{ work_item_id: ITEM, managed: false, head_sha: PR_HEAD }] : []);
  function pools() {
    const statements: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        if (!/FROM plane_pushes/.test(sql)) return { rows: [], rowCount: 0 };
        // The one-item lookup (no pr_number parameter) opens the client; the per-entry one is by number.
        return { rows: params!.length === 2 ? [{ work_item_id: ITEM }] : records(params![2] as number), rowCount: 0 };
      },
      release: () => undefined,
    };
    return { pool: { connect: async () => client } as never, statements };
  }
  const run = async (e = exitEvent(), repos: ReadonlySet<string> = LISTED) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const open = vi.fn(async () => ({ request: vi.fn(async () => ({ status: 200, body: {} })) }) as never);
    try {
      const out = await wakeGate1QueueEntry(pools().pool, e, { open, repos, ourLogin: async (id) => `bot-for-${id}` });
      return { out, open, info: info.mock.calls.map((c) => JSON.parse(c[0] as string) as Record<string, unknown>) };
    } finally {
      info.mockRestore();
    }
  };
  beforeEach(() => {
    mocks.loadReviewContext.mockReset().mockResolvedValue({ ok: true, ctx: { repoId: "r1", owner: "acme", name: "widgets", executionMode: "runner_local" } });
    mocks.attestQueueEntry.mockReset().mockResolvedValue({ kind: "posted", state: "success" });
    mocks.listQueueEntryCandidates.mockReset().mockResolvedValue([cand(11, "a1".repeat(20)), cand(12, E12), cand(13, "a3".repeat(20))]);
  });

  it("readQueueExit: only a closed or dequeued pull request with a base branch and a number", () => {
    expect(readQueueExit("pull_request", exitPayload("closed"))).toEqual({ repoFullName: "acme/widgets-public", base: "main", prNumber: 11 });
    expect(readQueueExit("pull_request", exitPayload("dequeued"))).toEqual({ repoFullName: "acme/widgets-public", base: "main", prNumber: 11 });
    for (const action of ["opened", "synchronize", "enqueued", "reopened"]) expect(readQueueExit("pull_request", exitPayload(action)), action).toBeNull();
    expect(readQueueExit("check_suite", exitPayload("closed"))).toBeNull();
    expect(readQueueExit("pull_request", exitPayload("closed", { repository: { full_name: "not a repo" } }))).toBeNull();
    expect(readQueueExit("pull_request", exitPayload("closed", { pull_request: { number: 11, base: { ref: "a..b" } } }))).toBeNull();
    expect(readQueueExit("pull_request", exitPayload("closed", { pull_request: { number: 0, base: { ref: "main" } } }))).toBeNull();
  });

  it("the team pull request ahead merged: the entry behind it is asked again (our records only), logged once, and the one that left is not asked", async () => {
    const r = await run();
    expect(r.out).toBeNull();
    // 13 is not ours: not attested. 11 left. Only 12 reaches the attester, with its own entry commit and base.
    expect(mocks.attestQueueEntry).toHaveBeenCalledTimes(1);
    expect(mocks.attestQueueEntry.mock.calls[0]![1]).toMatchObject({ owner: "acme", name: "widgets-public", base: "main", prNumber: 12, baseSha: BASE, entrySha: E12 });
    expect(r.info).toEqual([{ event: "gate1_queue_entry", work_item_id: ITEM, outcome: "posted", trigger: "queue_exit", exited_pr: 11, pr_number: 12 }]);
    expect(mocks.listQueueEntryCandidates.mock.calls[0]![1]).toMatchObject({ repos: LISTED, owner: "acme", name: "widgets-public", base: "main" });
  });

  it("a dequeue (not a merge) of the pull request ahead re-checks too", async () => {
    await run(exitEvent("dequeued"));
    expect(mocks.attestQueueEntry).toHaveBeenCalledTimes(1);
    expect(mocks.attestQueueEntry.mock.calls[0]![1]).toMatchObject({ prNumber: 12, entrySha: E12 });
  });

  it("a replayed exit asks the attester again and the attester answers already: nothing more is posted by this layer, and a group still holding a head that is not ours waits", async () => {
    mocks.attestQueueEntry.mockResolvedValueOnce({ kind: "posted", state: "success" }).mockResolvedValueOnce({ kind: "already" }).mockResolvedValueOnce({ kind: "wait", reason: "group_head_unattested" });
    const outcomes = [] as string[];
    for (let i = 0; i < 3; i++) {
      const r = await run();
      outcomes.push(String(r.info[0]!.outcome) + ((r.info[0] as { reason?: string }).reason ? `:${(r.info[0] as { reason?: string }).reason}` : ""));
    }
    expect(outcomes).toEqual(["posted", "already", "wait:group_head_unattested"]);
  });

  it("is bounded: at most MAX_EXIT_RECHECKS entries per event, and one entry listed twice is asked once", async () => {
    const many = Array.from({ length: 40 }, (_, i) => cand(100 + i, "a1".repeat(20)));
    mocks.listQueueEntryCandidates.mockResolvedValue([...many.slice(0, 3), many[0]!, ...many]);
    const pools2 = { connect: async () => ({ query: async (sql: string, params?: unknown[]) => ({ rows: /FROM plane_pushes/.test(sql) ? (params!.length === 2 ? [{ work_item_id: ITEM }] : [{ work_item_id: ITEM, managed: false, head_sha: PR_HEAD }]) : [], rowCount: 0 }), release: () => undefined }) } as never;
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await wakeGate1QueueEntry(pools2, exitEvent(), { open: vi.fn(async () => ({ request: vi.fn() }) as never), repos: LISTED, ourLogin: async () => "bot" });
    } finally {
      info.mockRestore();
    }
    expect(mocks.attestQueueEntry).toHaveBeenCalledTimes(MAX_EXIT_RECHECKS);
  });

  it("one entry's failed read does not starve the ones behind it, and is thrown afterwards", async () => {
    mocks.listQueueEntryCandidates.mockResolvedValue([cand(12, E12), cand(12 + 1, "a3".repeat(20))]);
    mocks.attestQueueEntry.mockRejectedValueOnce(new Error("gate1 queue entry: Gate1CheckRuns unreadable")).mockResolvedValue({ kind: "posted", state: "success" });
    const pools3 = { connect: async () => ({ query: async (sql: string, params?: unknown[]) => ({ rows: /FROM plane_pushes/.test(sql) ? (params!.length === 2 ? [{ work_item_id: ITEM }] : [{ work_item_id: ITEM, managed: false, head_sha: PR_HEAD }]) : [], rowCount: 0 }), release: () => undefined }) } as never;
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await expect(wakeGate1QueueEntry(pools3, exitEvent(), { open: vi.fn(async () => ({ request: vi.fn() }) as never), repos: LISTED, ourLogin: async () => "bot" })).rejects.toThrow(/unreadable/);
    } finally {
      info.mockRestore();
    }
    expect(mocks.attestQueueEntry).toHaveBeenCalledTimes(2);
  });

  it("an unlisted repository, or one with no item of ours, reads nothing from GitHub", async () => {
    const a = await run(exitEvent(), new Set(["acme/other"]));
    expect(a.open).not.toHaveBeenCalled();
    expect(mocks.listQueueEntryCandidates).not.toHaveBeenCalled();
    expect(mocks.attestQueueEntry).not.toHaveBeenCalled();
    mocks.loadReviewContext.mockResolvedValue({ ok: false, reason: "not_found" });
    const b = await run();
    expect(b.open).not.toHaveBeenCalled();
    expect(mocks.listQueueEntryCandidates).not.toHaveBeenCalled();
  });
});

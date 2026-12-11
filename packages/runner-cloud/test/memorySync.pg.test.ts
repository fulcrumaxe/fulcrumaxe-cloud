import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MEMORY_SYNC_PATH, MemorySyncDownReply, MemorySyncReply } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { memorySyncRun, toResponse, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerLeaseOps } from "../src/index.js";
import { harness, newKey, registerKey, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] D#601 memory sync: POST and GET /api/runner/memory-sync, with a recording stand-in for the worker (the real intake and the project's rows are exercised in packages/worker/test/runnerMemorySync.pg.test.ts).
 * Pinned here are the route's own decisions: the signature and its single-use nonce, the strict message, the runner's `mem_sync_v1` capability, the five-minute limit (stored by the real database function), the
 * count the runner reports, what the worker is told, and that a reply holds names and fixed words, never text.
 */
describe("memory-sync route [pg]", () => {
  let h: Harness;
  let A: SeedRefs;
  let key: TestKey;
  let runnerId: string;
  const calls: Array<Record<string, unknown>> = [];
  let found: Awaited<ReturnType<NonNullable<RunnerLeaseOps["memorySync"]>>>;
  const BODY = "run the tests with pnpm";
  const SHA = "a".repeat(64);
  const file = (name = "feedback_tests.md", over: Record<string, unknown> = {}) => ({ name, sha256: SHA, kind: "convention", body: BODY, why: "from review", ...over });
  const unused = async (): Promise<never> => {
    throw new Error("not used by these tests");
  };
  const leases = (withSync = true): RunnerLeaseOps => ({
    claimRunnerRun: unused, heartbeatRunnerRun: unused, ingestRunnerEvents: unused, beginRunnerDone: unused, finishRunnerDone: unused, gitTicketContext: unused, signGitTicket: unused,
    ...(withSync
      ? {
          memorySync: async (input) => { calls.push({ ...input }); return found; },
          memorySyncDown: async (input) => { calls.push({ down: true, ...input }); return { memories: [{ id: randomUUID(), version: 1, kind: "fact", body: BODY, why: null, content_sha256: SHA }], notApproved: [randomUUID()] }; },
        }
      : {}),
  });
  const deps = (over: Partial<RunnerCloudDeps> = {}): RunnerCloudDeps => h.deps({ leases: leases(), ...over });
  const post = (body: unknown = { files: [file()], unsynced: 3 }, k: TestKey = key, o: Parameters<typeof signed>[3] = {}): RunnerHttpRequest => signed(k, MEMORY_SYNC_PATH, body, o);
  const get = (k: TestKey = key, o: Parameters<typeof signed>[3] = {}): RunnerHttpRequest => ({ ...signed(k, MEMORY_SYNC_PATH, undefined, { ...o, method: "GET", rawBody: Buffer.alloc(0) }) });
  const ask = (r: RunnerHttpRequest, d: RunnerCloudDeps = deps()) => toResponse(() => memorySyncRun(d, r));
  const row = async () => (await h.admin.query("SELECT memory_unsynced, memory_unsynced_at FROM runners WHERE id = $1", [runnerId])).rows[0];
  const setCaps = (caps: string[]) => h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[]) ON CONFLICT (runner_id) DO UPDATE SET capabilities = EXCLUDED.capabilities", [runnerId, A.accountId, caps]);

  beforeAll(async () => {
    h = await harness();
    A = await seedAccount(h.admin, randomUUID());
    key = newKey();
    runnerId = await registerKey(h.admin, A.accountId, A.userId, key);
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    calls.length = 0;
    found = { kind: "ingested", stored: 1, alreadyKnown: 0, refused: 0, files: [{ name: "feedback_tests.md", result: "stored", id: randomUUID() }] };
    await h.admin.query("UPDATE runners SET revoked_at = NULL, memory_unsynced = NULL, memory_unsynced_at = NULL, memory_down_at = NULL WHERE id = $1", [runnerId]);
    await setCaps(["mem_sync_v1"]);
  });

  it("is 200 with counts and per-file words only, no-store, and tells the worker the verified runner and account and the files (no hash of the body, no unsynced count)", async () => {
    const res = await ask(post());
    expect(res.status).toBe(200);
    expect(MemorySyncReply.safeParse(res.body).success).toBe(true);
    expect(res.body).toMatchObject({ stored: 1, already_known: 0, refused: 0, files: [{ name: "feedback_tests.md", result: "stored" }] });
    expect(JSON.stringify(res.body)).not.toContain(BODY);
    expect(res.headers).toMatchObject({ "cache-control": "no-store" });
    expect(calls).toEqual([{ accountId: A.accountId, runnerId, files: [{ name: "feedback_tests.md", sha256: SHA, kind: "convention", body: BODY, why: "from review" }] }]);
  });

  it("stores the unsaved count the runner reports on its own row, with the time", async () => {
    await ask(post({ files: [], unsynced: 7 }));
    const r = await row();
    expect(r.memory_unsynced).toBe(7);
    expect(r.memory_unsynced_at).toBeInstanceOf(Date);
  });

  it("takes the account and runner from the verified signature, whatever the headers say", async () => {
    const r = post();
    r.headers = { ...r.headers, "x-fx-account-id": randomUUID(), "x-fx-runner-id": randomUUID() };
    await ask(r);
    expect(calls[0]).toMatchObject({ accountId: A.accountId, runnerId });
  });

  it("429 rate_limited with retry_after on the 2nd call inside 5 minutes, the worker is not asked and the stored count is the first one's; after 5 minutes it is taken again", async () => {
    expect((await ask(post({ files: [], unsynced: 2 }))).status).toBe(200);
    calls.length = 0;
    const second = await ask(post({ files: [file()], unsynced: 9 }));
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({ error: { code: "rate_limited" } });
    expect((second.body as { retry_after: number }).retry_after).toBeGreaterThan(290);
    expect(calls).toHaveLength(0);
    expect((await row()).memory_unsynced).toBe(2);
    await h.admin.query("UPDATE runners SET memory_unsynced_at = now() - interval '301 seconds' WHERE id = $1", [runnerId]);
    expect((await ask(post({ files: [], unsynced: 1 }))).status).toBe(200);
    expect((await row()).memory_unsynced).toBe(1);
  });

  it("two messages that race are not both taken in", async () => {
    const out = await Promise.all([ask(post({ files: [], unsynced: 4 })), ask(post({ files: [], unsynced: 5 }))]);
    expect(out.map((r) => r.status).sort()).toEqual([200, 429]);
  });

  it("a runner whose hello did not list mem_sync_v1 is 403 capability_missing on POST and GET and nothing is stored or asked", async () => {
    await setCaps(["mem_proposal_v1"]);
    for (const r of [await ask(post()), await ask(get())]) {
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ error: { code: "capability_missing" } });
    }
    await h.admin.query("DELETE FROM runner_capabilities WHERE runner_id = $1", [runnerId]);
    expect((await ask(post())).status).toBe(403);
    expect(calls).toEqual([]);
    expect((await row()).memory_unsynced).toBeNull();
  });

  it("GET answers the memories and the not-approved ids from the worker, signed like any runner request, with no body", async () => {
    const res = await ask(get());
    expect(res.status).toBe(200);
    expect(MemorySyncDownReply.safeParse(res.body).success).toBe(true);
    expect(calls).toEqual([{ down: true, accountId: A.accountId, runnerId }]);
    expect(res.headers).toMatchObject({ "cache-control": "no-store" });
    const withBody = { ...get(), body: Buffer.from("{}") };
    expect((await ask(withBody)).status).toBe(401);
    expect((await ask({ ...post(), method: "PUT" })).status).toBe(405);
  });

  it("a bad signature is 401, a replayed nonce is refused, a revoked runner is 401, and none of them reaches the worker", async () => {
    expect((await ask({ method: "POST", headers: {}, body: Buffer.from(JSON.stringify({ files: [], unsynced: 0 })) })).status).toBe(401);
    const other = newKey();
    expect((await ask(post(undefined, { ...other, jkt: key.jkt }))).status).toBe(401);
    const once = post({ files: [], unsynced: 0 }, key, { nonce: "memory-sync-nonce-000001" });
    expect((await ask(once)).status).toBe(200);
    calls.length = 0;
    expect((await ask(once)).status).toBe(409);
    await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [runnerId]);
    expect((await ask(post())).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("refuses what the strict message refuses, before anything is stored: an extra key, a file key, a directory in the name, a long body, a control character, a repeated name, 21 files, a negative count", async () => {
    const bodies: unknown[] = [
      { files: [], unsynced: 0, repo_id: randomUUID() },
      { files: [file("a.md", { scope: "account" })], unsynced: 0 },
      { files: [file("../a.md")], unsynced: 0 },
      { files: [file("dir/a.md")], unsynced: 0 },
      { files: [file("a.md", { body: "x".repeat(1025) })], unsynced: 0 },
      { files: [file("a.md", { body: "one\u0007two" })], unsynced: 0 },
      { files: [file("a.md"), file("a.md")], unsynced: 0 },
      { files: Array.from({ length: 21 }, (_, i) => file(`f${i}.md`)), unsynced: 0 },
      { files: [], unsynced: -1 },
      { files: [file("a.md", { kind: "feedback" })], unsynced: 0 },
      { unsynced: 0 },
    ];
    for (const body of bodies) expect((await ask(post(body))).status, JSON.stringify(body).slice(0, 70)).toBe(400);
    expect(calls).toEqual([]);
    expect((await row()).memory_unsynced).toBeNull();
  });

  it("hands the worker the notices and the removal report the message carries, and nothing it does not carry", async () => {
    const id = randomUUID();
    await ask(post({ files: [file("a.md")], unsynced: 1, too_large: ["big.md"], gone: ["old.md"], deleted_locally: [id] }));
    expect(calls[0]).toMatchObject({ accountId: A.accountId, runnerId, tooLarge: ["big.md"], gone: ["old.md"], deletedLocally: [id] });
    calls.length = 0;
    await h.admin.query("UPDATE runners SET memory_unsynced_at = NULL, memory_unsynced = NULL WHERE id = $1", [runnerId]);
    await ask(post({ files: [], unsynced: 0 }));
    expect(Object.keys(calls[0]!).sort()).toEqual(["accountId", "files", "runnerId"]);
  });

  it("a message cannot name the runner, the server or the account, and refuses a bad notice list: the strict message answers 400 and nothing is stored", async () => {
    const id = randomUUID();
    const bodies: unknown[] = [
      { files: [], unsynced: 0, runner_id: randomUUID() },
      { files: [], unsynced: 0, server_name: "my server" },
      { files: [file("a.md", { runner_id: randomUUID() })], unsynced: 0 },
      { files: [file("a.md", { server_name: "x" })], unsynced: 0 },
      { files: [], unsynced: 0, deleted_locally: ["not-a-uuid"] },
      { files: [], unsynced: 0, deleted_locally: [id, id] },
      { files: [], unsynced: 0, deleted_locally: Array.from({ length: 21 }, () => randomUUID()) },
      { files: [], unsynced: 0, too_large: ["../x.md"] },
      { files: [], unsynced: 0, too_large: Array.from({ length: 51 }, (_, i) => `f${i}.md`) },
      { files: [file("a.md")], unsynced: 0, too_large: ["a.md"] },
      { files: [], unsynced: 0, too_large: ["a.md"], gone: ["a.md"] },
    ];
    for (const body of bodies) expect((await ask(post(body))).status, JSON.stringify(body).slice(0, 70)).toBe(400);
    expect(calls).toEqual([]);
  });

  it("GET is 429 rate_limited with retry_after on the 2nd read inside 5 minutes and the worker is not asked; after 5 minutes it is taken again; two that race are not both taken", async () => {
    expect((await ask(get())).status).toBe(200);
    calls.length = 0;
    const second = await ask(get());
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({ error: { code: "rate_limited" } });
    expect((second.body as { retry_after: number }).retry_after).toBeGreaterThan(290);
    expect(calls).toHaveLength(0);
    await h.admin.query("UPDATE runners SET memory_down_at = now() - interval '301 seconds' WHERE id = $1", [runnerId]);
    expect((await ask(get())).status).toBe(200);
    await h.admin.query("UPDATE runners SET memory_down_at = NULL WHERE id = $1", [runnerId]);
    expect((await Promise.all([ask(get()), ask(get())])).map((r) => r.status).sort()).toEqual([200, 429]);
  });

  it("the GET limit is separate from the POST limit, and a GET from a runner without mem_sync_v1 does not take the slot", async () => {
    expect((await ask(post({ files: [], unsynced: 1 }))).status).toBe(200);
    expect((await ask(get())).status).toBe(200);
    await h.admin.query("UPDATE runners SET memory_down_at = NULL WHERE id = $1", [runnerId]);
    await setCaps(["mem_proposal_v1"]);
    expect((await ask(get())).status).toBe(403);
    expect((await h.admin.query("SELECT memory_down_at FROM runners WHERE id = $1", [runnerId])).rows[0].memory_down_at).toBeNull();
  });

  it("a worker that is not configured is 503 not_configured, one without the methods too, and a daily allowance used up is 429 with the worker's retry_after", async () => {
    expect((await ask(post(), deps({ leases: undefined }))).status).toBe(503);
    expect((await ask(post(), deps({ leases: leases(false) }))).status).toBe(503);
    await h.admin.query("UPDATE runners SET memory_unsynced_at = NULL, memory_unsynced = NULL WHERE id = $1", [runnerId]);
    found = { kind: "rate_limited", retryAfter: 4000 };
    const res = await ask(post());
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: { code: "rate_limited" }, retry_after: 4000 });
  });
});

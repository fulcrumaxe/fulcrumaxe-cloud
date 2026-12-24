import { describe, expect, it, vi } from "vitest";
import { MAX_SNAPSHOT_PAGES, SnapshotCleanupError } from "../src/sandboxSnapshots.js";
import type { SnapshotCleanupNote } from "../src/sandboxSnapshotNotes.js";
import { createVercelSandboxPort, vercelSnapshots, type SdkSandbox, type VercelSandboxSdk } from "../src/vercelSandboxPort.js";
import { createFakeSandbox } from "../src/fakeSandbox.js";
import type { AgentRuntime } from "../src/types.js";

const noRuntime = { start: async () => undefined, stop: async () => undefined, resume: async () => undefined } as unknown as AgentRuntime;

const http = (status: number): Error => Object.assign(new Error(`http ${status}`), { response: { status } });
const NAME = "ex-acme-repo-1";

/**
 * A stand-in for the service, as seen on 2026-12-24 with a real sandbox: the current copy of a stopped sandbox can be deleted; a deleted copy stays listed and
 * answers `get` with status "deleted"; the sandbox still names it. A copy gone for good answers 404.
 */
function service(opts: { pageSize?: number; callTimeoutMs?: number } = {}) {
  /** What the port told its record, and what it asked each sandbox list for. */
  const notes: SnapshotCleanupNote[] = [];
  const lists: { namePrefix: string; limit?: number }[] = [];
  /** Set, and a create answers: the first time that the name is taken, so that the sandbox of that name is replaced. */
  let taken = false;
  const replace = (): void => void (taken = true);
  const sandboxes = new Map<string, { sessions: string[]; current?: string; createdAt?: number }>();
  const snapshots = new Map<string, { name: string; session: string; status: "created" | "deleted" | "failed"; createdAt?: number }>();
  const calls: string[] = [];
  const orphanFlags: boolean[] = [];
  const failures = new Map<string, number>();
  const stuck = new Set<string>();
  /** Deleted or not, their state cannot be read once a delete was sent. */
  const unanswered = new Set<string>();
  /** Calls that never answer until the test lets them: a time-out as the port sees it. */
  const hangs = new Map<string, Promise<void>>();
  const hang = (op: string): (() => void) => {
    let release = (): void => {};
    hangs.set(op, new Promise<void>((resolve) => (release = resolve)));
    return release;
  };
  const delays = new Map<string, number>();
  const fail = (op: string): void => {
    const status = failures.get(op);
    if (status !== undefined) throw status === 0 ? new Error("aborted") : http(status);
  };
  const page = <T,>(items: T[], cursor: string | undefined, size: number) => {
    const from = Number(cursor ?? 0);
    return { items: items.slice(from, from + size), pagination: { next: from + size < items.length ? String(from + size) : null } };
  };
  const handle = (name: string): SdkSandbox =>
    ({
      name,
      status: "stopped",
      currentSnapshotId: sandboxes.get(name)!.current,
      createdAt: sandboxes.get(name)!.createdAt === undefined ? undefined : new Date(sandboxes.get(name)!.createdAt!),
      currentSession: () => ({ sessionId: `now-${name}` }),
      async delete(p?: { deleteOrphanSnapshots?: boolean }) {
        calls.push(`delete:${name}`);
        orphanFlags.push(p?.deleteOrphanSnapshots === true);
        await hangs.get("sandbox.delete");
        fail("sandbox.delete");
        sandboxes.delete(name);
      },
      async listSessions(p?: { cursor?: string }) {
        const listed = [...sandboxes].filter(([n]) => matches.of(name, n)).flatMap(([, s]) => s.sessions);
        const got = page(listed.map((id) => ({ id })), p?.cursor, opts.pageSize ?? 50);
        return { sessions: got.items, pagination: got.pagination };
      },
    }) as unknown as SdkSandbox;
  /** What a list by name answers; a test can make it answer more than the exact name. */
  const matches = { of: (asked: string, owner: string): boolean => asked === owner };
  const sdk: VercelSandboxSdk = {
    create: async ({ name }) => {
      if (!taken) throw new Error("no create here");
      if (sandboxes.has(name)) throw http(409);
      sandboxes.set(name, { sessions: [], createdAt: 9_000 });
      return handle(name);
    },
    get: async ({ name }) => {
      if (!sandboxes.has(name)) throw http(404);
      return handle(name);
    },
    list: async ({ cursor, namePrefix, limit }) => {
      lists.push({ namePrefix, limit });
      fail("sandbox.list");
      await new Promise((resolve) => setTimeout(resolve, delays.get("sandbox.list") ?? 0));
      const all = [...sandboxes].filter(([n]) => n.startsWith(namePrefix)).map(([name, s]) => ({ name, persistent: true, createdAt: 0, updatedAt: 0, status: "stopped" as const, currentSnapshotId: s.current }));
      const got = page(all, cursor, 2);
      return { sandboxes: got.items, pagination: got.pagination };
    },
    snapshots: {
      list: async ({ name, limit, projectId, cursor, sortOrder }) => {
        await hangs.get("snapshot.list");
        fail("snapshot.list");
        if (projectId !== "prj") throw http(403);
        const all = [...snapshots].filter(([, s]) => matches.of(name, s.name)).map(([id, s]) => ({ id, sourceSessionId: s.session, status: s.status, createdAt: s.createdAt as number }));
        // Newest first when asked, as the service orders them; a deleted copy stays listed.
        const got = page(sortOrder === "desc" ? all.reverse() : all, cursor, Math.min(limit, opts.pageSize ?? limit));
        return { snapshots: got.items, pagination: got.pagination };
      },
      get: async ({ snapshotId }) => {
        fail(`snapshot.get:${snapshotId}`);
        const s = snapshots.get(snapshotId);
        if (s === undefined) throw http(404);
        return {
          status: s.status,
          delete: async () => {
            calls.push(`snapshot.delete:${snapshotId}`);
            await hangs.get(`snapshot.delete:${snapshotId}`);
            fail(`snapshot.delete:${snapshotId}`);
            if (!stuck.has(snapshotId)) s.status = "deleted";
            if (unanswered.has(snapshotId)) failures.set(`snapshot.get:${snapshotId}`, 500);
          },
        };
      },
    },
  };
  const add = (name: string, ids: string[], current = ids.at(-1)) => {
    sandboxes.set(name, { sessions: ids.map((id) => `sess-${id}`), current, createdAt: 1_000 });
    ids.forEach((id, i) => snapshots.set(id, { name, session: `sess-${id}`, status: "created", createdAt: 2_000 + i }));
  };
  const port = createVercelSandboxPort({ sdk, teamId: "team", projectId: "prj", getToken: async () => "t", onSnapshotCleanup: async (n) => void notes.push(n), ...(opts.callTimeoutMs !== undefined && { callTimeoutMs: opts.callTimeoutMs }) });
  const remove = (name = NAME) => port.deleteSandbox({ runId: "r", sandboxName: name }, { deleteSnapshots: true });
  const left = () => [...snapshots].filter(([, s]) => s.status !== "deleted").map(([id]) => id);
  return { sandboxes, snapshots, calls, failures, stuck, unanswered, matches, hang, delays, orphanFlags, add, remove, left, port, notes, lists, replace };
}

const reasonOf = async (work: Promise<unknown>): Promise<string> => {
  const err = await work.then(() => null, (e: unknown) => e);
  return err instanceof SnapshotCleanupError ? err.reason : String((err as Error | null)?.message ?? "resolved");
};

describe("a sandbox's saved copies are removed before the sandbox", () => {
  it("deletes only its own, the one it stands on last, then the sandbox, and logs them", async () => {
    const s = service();
    s.add(NAME, ["s1", "s2", "s3"], "s2");
    s.add(`${NAME}0`, ["o1"]);
    const log = vi.spyOn(console, "log");
    await s.remove();
    expect(s.calls).toEqual(["snapshot.delete:s3", "snapshot.delete:s1", "snapshot.delete:s2", `delete:${NAME}`]);
    expect(s.left()).toEqual(["o1"]);
    expect(log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("sandbox.snapshots_deleted"))).toContain('"count":3');
    log.mockRestore();
  });

  it("leaves a similar name's copies even if the list by name answered more than the exact name", async () => {
    const s = service({ pageSize: 2 });
    s.add(NAME, ["s1"]);
    s.add(`${NAME}0`, ["o1", "o2", "o3"], "o3");
    s.add(`${NAME}00`, ["p1"]);
    s.matches.of = (asked, owner) => owner.startsWith(asked);
    await s.remove();
    expect(s.calls).toEqual(["snapshot.delete:s1", `delete:${NAME}`]);
    expect(s.left()).toEqual(["o1", "o2", "o3", "p1"]);
  });

  it("deletes nothing when a listed copy was made by a session nothing accounts for", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    // A sandbox of a similar name that is gone: its copy is listed, and no session list names its maker.
    s.snapshots.set("orphan", { name: `${NAME}0`, session: "sess-orphan", status: "created", createdAt: 2_500 });
    s.matches.of = (asked, owner) => owner.startsWith(asked);
    expect(await reasonOf(s.remove())).toBe("foreign_snapshot");
    expect(s.calls).toEqual([]);
    expect(s.sandboxes.has(NAME)).toBe(true);
  });

  const failureOf = async (work: Promise<unknown>) => {
    const err = await work.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SnapshotCleanupError);
    const { reason, sent } = err as SnapshotCleanupError;
    return { reason, sent };
  };

  it.each([
    ["listing the copies", "snapshot.list", 500],
    ["listing the copies, with a 404", "snapshot.list", 404],
    ["listing the sandboxes", "sandbox.list", 0],
    ["looking at a copy before its delete", "snapshot.get:s1", 500],
  ])("says no delete was sent when %s fails", async (_label, op, status) => {
    const s = service();
    s.add(NAME, ["s1"]);
    s.failures.set(op, status);
    expect(await failureOf(s.remove())).toEqual({ reason: "provider_error", sent: false });
    expect(s.calls).toEqual([]);
    expect(s.sandboxes.has(NAME)).toBe(true);
  });

  it("sends nothing later either, when it gave up while still listing", async () => {
    const s = service({ callTimeoutMs: 30 });
    s.add(NAME, ["s1"]);
    const release = s.hang("snapshot.list");
    expect(await failureOf(s.remove())).toEqual({ reason: "out_of_time", sent: false });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s.calls).toEqual([]);
  });

  it("says a delete was sent when it gave up waiting for a copy's delete, and begins no other", async () => {
    const s = service({ callTimeoutMs: 30 });
    s.add(NAME, ["s1", "s2"]);
    const release = s.hang("snapshot.delete:s1");
    expect(await failureOf(s.remove())).toEqual({ reason: "out_of_time", sent: true });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s.calls).toEqual(["snapshot.delete:s1"]);
    expect(s.sandboxes.has(NAME)).toBe(true);
  });

  it.each([
    ["is refused", 500],
    ["times out", 0],
  ])("says a delete was sent when the sandbox's own delete %s", async (_label, status) => {
    const s = service();
    s.add(NAME, ["s1"]);
    s.failures.set("sandbox.delete", status);
    expect(await failureOf(s.remove())).toEqual({ reason: "sandbox_not_deleted", sent: true });
  });

  it("gives the listing of the sandboxes time of its own, apart from the deletes", async () => {
    const s = service({ callTimeoutMs: 200 });
    s.add(NAME, ["s1", "s2"]);
    s.delays.set("sandbox.list", 180);
    await s.remove();
    expect(s.sandboxes.has(NAME)).toBe(false);
  });

  it("gives up on a listing that takes more than its own time, however many pages it has", async () => {
    const s = service({ callTimeoutMs: 100 });
    s.add(NAME, ["s1"]);
    for (let i = 0; i < 12; i++) s.add(`ex-other-repo-${i + 10}`, [`n${i}`]);
    s.delays.set("sandbox.list", 80);
    expect(await reasonOf(s.remove())).toBe("sandboxes_incomplete");
    expect(s.calls).toEqual([]);
  });

  it.each([
    ["still listed among the sessions", true],
    ["listed by no session", false],
  ])("leaves a copy made before the sandbox, %s, and still removes the sandbox", async (_label, listed) => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    s.snapshots.set("old", { name: NAME, session: "sess-old", status: "created", createdAt: 999 });
    if (listed) s.sandboxes.get(NAME)!.sessions.push("sess-old");
    const log = vi.spyOn(console, "log");
    await s.remove();
    expect(s.left()).toEqual(["old"]);
    expect(s.sandboxes.has(NAME)).toBe(false);
    // The provider is not asked to drop orphaned copies, which could take the old one.
    expect(s.orphanFlags).toEqual([false]);
    expect(log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("sandbox.snapshots_deleted"))).toContain('"kept":["old"]');
    log.mockRestore();
  });

  it("asks the provider to drop orphaned copies only when no older one is listed", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    await s.remove();
    expect(s.orphanFlags).toEqual([true]);
  });

  it.each([
    ["the sandbox's", (s: ReturnType<typeof service>) => delete s.sandboxes.get(NAME)!.createdAt],
    ["a copy's", (s: ReturnType<typeof service>) => delete s.snapshots.get("s1")!.createdAt],
    ["a copy's unreadable", (s: ReturnType<typeof service>) => (s.snapshots.get("s1")!.createdAt = Number.NaN)],
  ])("deletes nothing when %s creation time is missing", async (_label, spoil) => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    spoil(s);
    expect(await reasonOf(s.remove())).toBe("unknown_age");
    expect(s.calls).toEqual([]);
  });

  it("removes every copy of an item woken many times: the sandbox's creation time does not move", async () => {
    const s = service({ pageSize: 2 });
    s.add(NAME, ["w1", "w2", "w3", "w4", "w5", "w6"]);
    await s.remove();
    expect(s.left()).toEqual([]);
    expect(s.sandboxes.has(NAME)).toBe(false);
  });

  const many = (count: number) => Array.from({ length: count }, (_, i) => `c${String(i).padStart(4, "0")}`);

  it("reads past fifty deleted copies to the live one", async () => {
    const s = service();
    const ids = many(51);
    s.add(NAME, ids);
    for (const id of ids.slice(0, 50)) s.snapshots.get(id)!.status = "deleted";
    await s.remove();
    expect(s.calls).toEqual([`snapshot.delete:${ids[50]}`, `delete:${NAME}`]);
  });

  it("deletes live copies of every page, and the one it stands on last", async () => {
    const s = service({ pageSize: 2 });
    s.add(NAME, ["s1", "s2", "s3", "s4", "s5"], "s5");
    await s.remove();
    expect(s.left()).toEqual([]);
    expect(s.calls.slice(-2)).toEqual(["snapshot.delete:s5", `delete:${NAME}`]);
  });

  it("deletes what one pass reads of a longer list, keeps the sandbox and its current copy, and finishes later", async () => {
    const s = service({ pageSize: 1 });
    const ids = many(MAX_SNAPSHOT_PAGES + 2);
    s.add(NAME, ids);
    expect(await reasonOf(s.remove())).toBe("more_to_do");
    expect(s.left()).toEqual([ids[0], ids[1], ids.at(-1)]);
    expect(s.sandboxes.has(NAME)).toBe(true);
    expect(await reasonOf(s.remove())).toBe("more_to_do");
    // Only deleted ones fill the pages read now; the sandbox is not kept for ever on their account.
    await s.remove();
    expect(s.sandboxes.has(NAME)).toBe(false);
    expect(s.left()).toEqual([ids[0], ids[1]]);
  });

  it("reads every page of the sessions and of the project's sandboxes", async () => {
    const s = service({ pageSize: 2 });
    s.add(NAME, ["s1", "s2"]);
    s.sandboxes.get(NAME)!.sessions.unshift("old-1", "old-2", "old-3");
    s.add("rn-a", []);
    s.add("rn-b", []);
    s.add("rn-c", []);
    await s.remove();
    expect(s.left()).toEqual([]);
  });

  it.each([["snapshot.list", 500], ["snapshot.list", 404], ["sandbox.list", 429]])("deletes nothing and keeps the sandbox when %s fails with %i", async (op, status) => {
    const s = service();
    s.add(NAME, ["s1"]);
    s.failures.set(op, status);
    await expect(s.remove()).rejects.toThrow();
    expect(s.calls).toEqual([]);
    expect(s.sandboxes.has(NAME)).toBe(true);
  });

  it("keeps the sandbox when a delete fails halfway, and finishes on the next pass", async () => {
    const s = service();
    s.add(NAME, ["s1", "s2", "s3"]);
    s.failures.set("snapshot.delete:s1", 500);
    await expect(s.remove()).rejects.toThrow();
    expect(s.left()).toEqual(["s1", "s3"]);
    expect(s.sandboxes.has(NAME)).toBe(true);
    s.failures.clear();
    await s.remove();
    expect(s.left()).toEqual([]);
    expect(s.sandboxes.has(NAME)).toBe(false);
  });

  it("counts a copy answered with 404 as gone, whether the get or the delete says so", async () => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    s.failures.set("snapshot.get:s1", 404);
    s.failures.set("snapshot.delete:s2", 404);
    s.failures.set("snapshot.get:s2", 404);
    await s.remove();
    expect(s.sandboxes.has(NAME)).toBe(false);
  });

  it("does not ask again for a copy the list already shows as deleted", async () => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    s.snapshots.get("s1")!.status = "deleted";
    await s.remove();
    expect(s.calls).toEqual(["snapshot.delete:s2", `delete:${NAME}`]);
  });

  it("keeps the sandbox when a copy still says it exists after its delete", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    s.stuck.add("s1");
    expect(await reasonOf(s.remove())).toBe("not_gone");
    expect(s.sandboxes.has(NAME)).toBe(true);
  });

  it("leaves a copy another sandbox stands on", async () => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    s.sandboxes.set("ex-acme-repo-2", { sessions: [], current: "s1" });
    await s.remove();
    expect(s.left()).toEqual(["s1"]);
    expect(s.sandboxes.has(NAME)).toBe(false);
  });

  it("touches no copy when the caller keeps the copies", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    await s.port.deleteSandbox({ runId: "r", sandboxName: NAME });
    expect(s.left()).toEqual(["s1"]);
    expect(s.calls).toEqual([`delete:${NAME}`]);
  });
});

describe("what a cleanup removed and left is told", () => {
  const create = (s: ReturnType<typeof service>) => {
    s.replace();
    return s.port.createSandbox({ sandboxName: NAME, timeoutMs: 7_200_000, retention: { persistent: true }, vcpus: 2, networkPolicy: [] });
  };

  it("after a removal: the removed ids, also when the cleanup stopped half way", async () => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    s.failures.set("snapshot.delete:s2", 500);
    expect(await reasonOf(s.remove())).toBe("provider_error");
    expect(s.notes).toEqual([{ name: NAME, removed: ["s1"], leftover: [], replaced: null }]);
    s.failures.clear();
    await s.remove();
    expect(s.notes.at(-1)).toEqual({ name: NAME, removed: ["s2"], leftover: [], replaced: null });
  });

  it.each(["still says it exists", "cannot be looked at"])("a copy that %s after its delete was sent is not told as removed, and stays on record", async (how) => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    (how === "still says it exists" ? s.stuck : s.unanswered).add("s1");
    await create(s);
    expect(s.calls).toContain("snapshot.delete:s1");
    expect(s.notes).toEqual([{ name: NAME, removed: [], leftover: ["s2", "s1"], replaced: false }]);
    s.stuck.clear();
    s.unanswered.clear();
    s.failures.clear();
    expect((await s.port.deleteLeftoverSnapshots!(["s1", "s2"])).gone).toEqual(["s1", "s2"]);
  });

  it("the leftover copies have their deletes' time after the listing, and say how many the time ran out before", async () => {
    const s = service();
    s.add("ex-other-repo-2", ["u1"]);
    s.snapshots.set("l1", { name: NAME, session: "x", status: "created", createdAt: 1 });
    s.delays.set("sandbox.list", 30);
    expect(await s.port.deleteLeftoverSnapshots!(["l1"], { budgetMs: 80 })).toEqual({ gone: ["l1"], failed: 0, untried: 0 });
    s.snapshots.set("l2", { name: NAME, session: "y", status: "created", createdAt: 2 });
    expect(await s.port.deleteLeftoverSnapshots!(["l2"], { budgetMs: 0 })).toEqual({ gone: [], failed: 0, untried: 1 });
    expect(s.left()).toEqual(["u1", "l2"]);
  });

  it("asks for the sandboxes a page at a time: first the names beginning with this one, then all", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    await s.remove();
    expect(s.lists.map((l) => [l.namePrefix, l.limit])).toEqual([[NAME, 50], ["", 50]]);
  });

  it("a replacement whose cleanup succeeds: the removed ids, and that it succeeded", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    await create(s);
    expect(s.notes).toEqual([{ name: NAME, removed: ["s1"], leftover: [], replaced: true }]);
  });

  it("a replacement whose cleanup fails: what was proven to be its own and is still there is left on record, and the build goes on", async () => {
    const s = service();
    s.add(NAME, ["s1", "s2"]);
    s.add(`${NAME}0`, ["o1"]);
    s.failures.set("snapshot.delete:s1", 500);
    s.matches.of = (asked, owner) => owner.startsWith(asked);
    await create(s);
    expect(s.notes).toEqual([{ name: NAME, removed: [], leftover: ["s2", "s1"], replaced: false }]);
    expect(s.orphanFlags).toEqual([false]);
    s.failures.clear();
    expect(await s.port.deleteLeftoverSnapshots!(["s1", "s2"])).toEqual({ gone: ["s1", "s2"], failed: 0, untried: 0 });
    expect(s.left()).toEqual(["o1"]);
  });

  it("a replacement that fails before anything is known to be its own leaves nothing on record", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    s.failures.set("sandbox.list", 500);
    await create(s);
    expect(s.notes).toEqual([{ name: NAME, removed: [], leftover: [], replaced: false }]);
  });

  it("a leftover copy that a sandbox stands on is left, one that cannot be removed is counted and stops no other", async () => {
    const s = service();
    s.add(NAME, ["s1"]);
    s.add("ex-other-repo-2", ["u1"]);
    s.snapshots.set("l1", { name: NAME, session: "x", status: "created", createdAt: 1 });
    s.snapshots.set("l2", { name: NAME, session: "y", status: "created", createdAt: 2 });
    s.failures.set("snapshot.delete:l1", 500);
    expect(await s.port.deleteLeftoverSnapshots!(["u1", "l1", "l2", "never-existed"])).toEqual({ gone: ["l2", "never-existed"], failed: 1, untried: 0 });
    expect(s.left()).toEqual(["s1", "u1", "l1"]);
  });

  it("says when the list of copies went on past what was read", async () => {
    const s = service({ pageSize: 1 });
    s.add(NAME, ["s1"]);
    for (let i = 0; i < MAX_SNAPSHOT_PAGES; i++) s.snapshots.set(`d${i}`, { name: NAME, session: "gone", status: "deleted", createdAt: 3_000 + i });
    const log = vi.spyOn(console, "log");
    await s.remove();
    expect(log.mock.calls.map((c) => String(c[0])).some((l) => l.includes("sandbox.snapshots_list_truncated"))).toBe(true);
    expect(s.left()).toEqual(["s1"]);
    log.mockRestore();
  });
});

describe("the fake port answers for leftover copies as the real one does", () => {
  it("gone only when confirmed gone: an unconfirmed delete is failed, a copy in use is left, a missing one is gone, and with no time nothing is begun", async () => {
    const real = service();
    real.add("ex-other-repo-2", ["used"]);
    for (const [id, at] of [["ok", 1], ["stuck", 2]] as const) real.snapshots.set(id, { name: NAME, session: id, status: "created", createdAt: at });
    real.unanswered.add("stuck");
    const fake = createFakeSandbox(noRuntime);
    fake.seedLeftoverSnapshot("ok");
    fake.seedLeftoverSnapshot("stuck", { unconfirmed: true });
    fake.seedLeftoverSnapshot("used", { inUse: true });
    const ids = ["ok", "stuck", "used", "missing"];
    const expected = { gone: ["ok", "missing"], failed: 1, untried: 0 };
    expect(await real.port.deleteLeftoverSnapshots!(ids)).toEqual(expected);
    expect(await fake.port.deleteLeftoverSnapshots!(ids)).toEqual(expected);
    expect(fake.state.leftoverCopies).toEqual(["stuck", "used"]);
    expect(await fake.port.deleteLeftoverSnapshots!(["stuck"], { budgetMs: 0 })).toEqual({ gone: [], failed: 0, untried: 1 });
  });
});

describe("the SDK's snapshot calls, against a stand-in of the HTTP answers", () => {
  it("lists by exact name in the project, one page, and deletes by id", async () => {
    const seen: string[] = [];
    const entry = { id: "snap_1", sourceSessionId: "sess_1", region: "iad1", status: "created", sizeBytes: 1, createdAt: 1, updatedAt: 1 };
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const list = u.pathname.endsWith("/snapshots");
      seen.push(`${init?.method ?? "GET"} ${u.pathname.replace(/^\/api/, "")}${list ? ` project=${u.searchParams.get("project")} name=${u.searchParams.get("name")} limit=${u.searchParams.get("limit")}` : ""}`);
      const body = list ? { snapshots: [entry], pagination: { count: 1, next: null } } : { snapshot: { ...entry, status: init?.method === "DELETE" ? "deleted" : "created" } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    const creds = { teamId: "team", projectId: "prj", token: "t", fetch };
    const listed = await vercelSnapshots.list({ name: NAME, limit: 50, ...creds });
    expect(listed).toMatchObject({ snapshots: [{ id: "snap_1", sourceSessionId: "sess_1" }], pagination: { next: null } });
    await (await vercelSnapshots.get({ snapshotId: "snap_1", ...creds })).delete();
    expect(seen).toEqual([`GET /v2/sandboxes/snapshots project=prj name=${NAME} limit=50`, "GET /v2/sandboxes/snapshots/snap_1", "DELETE /v2/sandboxes/snapshots/snap_1"]);
  });
});

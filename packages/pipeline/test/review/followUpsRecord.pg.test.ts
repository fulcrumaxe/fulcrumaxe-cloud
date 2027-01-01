import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { setPendingHooks } from "@fx/core/src/pendingWork.js";
import { recordStage } from "@fx/core/src/work-items/recordStage.js";
import { NO_CHANGE_CLOSE_REF_PREFIX } from "@fx/core/src/work-items/noChange.js";
import { closeWorkItem, reopenWorkItem } from "@fx/core/src/work-items/operatorMoves.js";
import type { CiGate } from "../../src/review/ciWait.js";
import { recordRunFollowUps } from "../../src/review/followUps.js";
import { recordRound } from "../../src/review/roundDecision.js";
import { recordVerdictsInOrder, type GatheredVerdict } from "../../src/review/verdicts.js";
import { createFakeExecutionTarget } from "../build/helpers/fakeExecutionTarget.js";
import { seedAccount, seedRepo, seedWorkItem } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";

/**
 * [pg] D#483 S5-b2d-1: a review round records each reviewer run's follow-ups after its verdicts (C27-b2d1-1 through the real call site), and a
 * follow-up write that fails never touches the verdict or the stage and leaves one fixed log line (C27-b2d1-5). Envelopes are fixtures.
 */
describe("follow-ups recorded with a review round [pg]", () => {
  const db = pgHarness();
  const HEAD = "c".repeat(40);
  const SETTLED: CiGate = { read: async () => ({ state: "settled", reasons: [] }) };
  afterEach(() => {
    vi.restoreAllMocks();
    setPendingHooks(null);
  });

  async function seed(): Promise<{ accountId: string; workItemId: string; registry: ExecutionTargetRegistry }> {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 9 });
    for (const toStage of ["spec_ready", "in_progress", "pr_opened"] as const) {
      await withTenant(db.runWriterPool, accountId, (c) => recordStage(c, { workItemId, toStage, at: new Date(), source: "control_plane", sourceRef: `seed-${toStage}` }));
    }
    return { accountId, workItemId, registry: { sandbox: createFakeExecutionTarget().target } };
  }
  async function reviewerRun(accountId: string, workItemId: string, role: string, envelope: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    await db.admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)`,
      [id, accountId, workItemId, role, JSON.stringify(envelope), HEAD],
    );
    return id;
  }
  const followUps = async (workItemId: string) =>
    (await db.admin.query<{ title: string; disposition: string; source_role: string }>("SELECT title, disposition, source_role FROM work_item_follow_ups WHERE work_item_id = $1 ORDER BY title", [workItemId])).rows;
  const stageOf = async (workItemId: string) => (await db.admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1", [workItemId])).rows[0]!.stage;
  const passes = (accountId: string, workItemId: string): Promise<GatheredVerdict[]> =>
    Promise.all([
      reviewerRun(accountId, workItemId, "code-reviewer", { verdict: "pass", follow_ups: [{ title: "Add a retry", why: "flaky", file: "src/a.ts" }, { title: "Log the timeout", why: "", file: "src/b.ts" }] }),
      reviewerRun(accountId, workItemId, "security-reviewer", { verdict: "pass", follow_ups: [{ title: " add  a RETRY ", why: "same one" }] }),
      reviewerRun(accountId, workItemId, "debater", { verdict: "pass", follow_ups: [{ title: "Never stored", why: "" }] }),
    ]).then(([c, s, d]) => [
      { role: "code-reviewer", runId: c, verdict: "pass" },
      { role: "security-reviewer", runId: s, verdict: "pass" },
      { role: "debater", runId: d, verdict: "pass", debatedRole: "code-reviewer" },
    ]);

  it("C27-b2d1-1/2 through recordRound: each reviewer run's follow-ups are recorded once, deduplicated across reviewers; the debater's are not", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await passes(accountId, workItemId);
    const input = { accountId, workItemId, headSha: HEAD, prNumber: 3, requiredRoles: ["code-reviewer", "security-reviewer"] as const, verdicts };
    expect((await recordRound(db.runWriterPool, registry, input, SETTLED)).decision).toBe("all_passed");
    expect(await followUps(workItemId)).toEqual([
      { title: "Add a retry", disposition: "child", source_role: "code-reviewer" },
      { title: "Log the timeout", disposition: "child", source_role: "code-reviewer" },
    ]);
    // A replay of the same round records nothing more.
    await recordRound(db.runWriterPool, registry, input, SETTLED);
    expect(await followUps(workItemId)).toHaveLength(2);
  });

  it("an entry with no file to change is a note that never becomes an item, and counts against the run's cap like any other", async () => {
    const { accountId, workItemId } = await seed();
    const runId = await reviewerRun(accountId, workItemId, "code-reviewer", {
      verdict: "pass",
      follow_ups: [{ title: "Run the suite", why: "", file: "" }, { title: "Confirm on staging", why: "" }, { title: "Fix the retry", why: "", file: "src/a.ts" }, { title: "One too many", why: "" }],
    });
    await recordRunFollowUps(db.runWriterPool, accountId, runId);
    expect(await followUps(workItemId)).toEqual([
      { title: "Confirm on staging", disposition: "note", source_role: "code-reviewer" },
      { title: "Fix the retry", disposition: "child", source_role: "code-reviewer" },
      { title: "Run the suite", disposition: "note", source_role: "code-reviewer" },
    ]);
    // The fourth is not lost without a word: the run's log says one was left out, once however often the run is recorded.
    const said = async () => (await db.admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'review.follow_ups_left_out'", [runId])).rows.map((r) => r.payload);
    expect(await said()).toEqual([{ left_out: 1 }]);
    await recordRunFollowUps(db.runWriterPool, accountId, runId);
    expect(await said()).toEqual([{ left_out: 1 }]);
  });

  it("emoji text: a good item beside an over-long emoji item is recorded, the over-long one is dropped, and nothing fails (no 22P02)", async () => {
    const { accountId, workItemId, registry } = await seed();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exact = "😀".repeat(120);
    const runId = await reviewerRun(accountId, workItemId, "code-reviewer", {
      verdict: "pass",
      follow_ups: [{ title: "Add a retry 🔁", why: "flaky 📶" }, { title: "😀".repeat(400), why: "" }, { title: exact, why: "🧪".repeat(600) }],
    });
    await recordVerdictsInOrder(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 3, round: 0, verdicts: [{ role: "code-reviewer", runId, verdict: "pass" }] });
    expect(warn).not.toHaveBeenCalled();
    const rows = (await db.admin.query<{ title: string; why: string; n: number }>("SELECT title, why, char_length(title)::int AS n FROM work_item_follow_ups WHERE work_item_id = $1 ORDER BY n", [workItemId])).rows;
    expect(rows).toEqual([
      { title: "Add a retry 🔁", why: "No file was named. flaky 📶", n: 13 },
      { title: exact, why: "🧪".repeat(600), n: 120 },
    ]);
  });

  it("C27-b2d1-5: a follow-up write that throws leaves the verdicts and the stage as they would be, and logs one fixed line with the run id only", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await passes(accountId, workItemId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The fault: the database refuses the connection, with error text that must never reach the log.
    const broken = { connect: async () => { throw new Error("connection refused: secret-ish detail"); } } as unknown as Pool;
    const out = await recordVerdictsInOrder(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 3, round: 0, verdicts }, (_pool, acct, runId) => recordRunFollowUps(broken, acct, runId));
    expect(out.recorded.map((r) => `${r.role}:${r.verdict}`)).toEqual(["code-reviewer:pass", "security-reviewer:pass", "debater:pass"]);
    expect(await stageOf(workItemId)).toBe("review_passed");
    expect(await followUps(workItemId)).toEqual([]);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toEqual([verdicts[0]!.runId, verdicts[1]!.runId].map((id) => JSON.stringify({ event: "follow_ups.record_failed", run_id: id })));
    expect(lines.join("\n")).not.toMatch(/secret|refused|retry/i);
  });

  it("a writer that throws past its own catch is still outside the verdict writes: everything was recorded before it ran", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await passes(accountId, workItemId);
    await expect(recordVerdictsInOrder(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 3, round: 0, verdicts }, async () => { throw new Error("x"); })).rejects.toThrow();
    expect(await stageOf(workItemId)).toBe("review_passed");
    const ev = await db.admin.query("SELECT count(*)::int AS n FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'review_verdicts'", [workItemId]);
    expect(ev.rows[0].n).toBe(1);
  });

  it("C28-2a (wake): recording at least one follow-up marks the verify sweep as having work, once the rows are committed; recording none marks nothing, and a store that throws changes nothing", async () => {
    const { accountId, workItemId } = await seed();
    const sets: { key: string; atCommit: number }[] = [];
    const count = async () => (await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM work_item_follow_ups WHERE work_item_id = $1", [workItemId])).rows[0]!.n;
    setPendingHooks({ store: { get: async () => null, delete: async () => {}, set: async (key) => void sets.push({ key, atCommit: await count() }) }, keepAlive: () => {} });
    const none = await reviewerRun(accountId, workItemId, "code-reviewer", { verdict: "pass" });
    await recordRunFollowUps(db.runWriterPool, accountId, none);
    await new Promise((r) => setTimeout(r, 20));
    expect(sets).toEqual([]);
    const one = await reviewerRun(accountId, workItemId, "code-reviewer", { verdict: "pass", follow_ups: [{ title: "Add a retry", why: "" }] });
    await recordRunFollowUps(db.runWriterPool, accountId, one);
    await new Promise((r) => setTimeout(r, 20));
    expect(sets.filter((x) => x.key === "pending:proposal-verify-sweep")).toEqual([{ key: "pending:proposal-verify-sweep", atCommit: 1 }]);
    // The same follow-up again is a duplicate: recorded 0, so no second mark.
    const dup = await reviewerRun(accountId, workItemId, "security-reviewer", { verdict: "pass", follow_ups: [{ title: " ADD a retry ", why: "" }] });
    await recordRunFollowUps(db.runWriterPool, accountId, dup);
    await new Promise((r) => setTimeout(r, 20));
    expect(sets.filter((x) => x.key === "pending:proposal-verify-sweep")).toHaveLength(1);
    // A store that throws never reaches the caller: the row is still there.
    setPendingHooks({ store: { get: async () => null, delete: async () => {}, set: async () => { throw new Error("store down"); } }, keepAlive: () => {}, reportError: () => {} });
    const two = await reviewerRun(accountId, workItemId, "code-reviewer", { verdict: "pass", follow_ups: [{ title: "Log the timeout", why: "" }] });
    await expect(recordRunFollowUps(db.runWriterPool, accountId, two)).resolves.toBeUndefined();
    expect(await count()).toBe(2);
  });

  describe("sibling parts are compared (migration 1258)", () => {
    /** A split parent and two planned parts of it. */
    async function split(): Promise<{ accountId: string; parentId: string; a: string; b: string }> {
      const { accountId, workItemId: parentId } = await seed();
      const repoId = (await db.admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [parentId])).rows[0]!.repo_id;
      const part = async (key: string): Promise<string> => {
        const id = randomUUID();
        await seedWorkItem(db.admin, accountId, id, repoId);
        // Only the approval definer may set a planned key; the triggers are set aside to seed one.
        await db.admin.query("SET session_replication_role = replica");
        try {
          await db.admin.query("UPDATE work_items SET planned_pr_key = $3, parent_id = $2, gh_number = NULL WHERE id = $1", [id, parentId, key]);
        } finally {
          await db.admin.query("SET session_replication_role = DEFAULT");
        }
        return id;
      };
      return { accountId, parentId, a: await part("a"), b: await part("b") };
    }
    type Entry = { title: string; why?: string; file?: string };
    const raise = async (accountId: string, workItemId: string, ...entries: Entry[]): Promise<void> => {
      const runId = await reviewerRun(accountId, workItemId, "code-reviewer", { verdict: "pass", follow_ups: entries.map((e) => ({ why: "w", ...e })) });
      await recordRunFollowUps(db.runWriterPool, accountId, runId);
    };
    const rowsOf = async (workItemId: string) =>
      (await db.admin.query<{ title: string; disposition: string; why: string }>("SELECT title, disposition, why FROM work_item_follow_ups WHERE work_item_id = $1 ORDER BY title", [workItemId])).rows;

    it("the same title in another part is a duplicate, whatever its case and spaces", async () => {
      const { accountId, parentId, a, b } = await split();
      await raise(accountId, a, { title: "Pin the close path", file: "test/close.test.ts" });
      await raise(accountId, b, { title: "  pin   the CLOSE path ", file: "test/other.test.ts" }, { title: "Something else", file: "test/x.test.ts" });
      await raise(accountId, parentId, { title: "Pin the close path" });
      expect((await rowsOf(b)).map((r) => r.title)).toEqual(["Something else"]);
      expect(await rowsOf(parentId)).toEqual([]);
    });

    it("the same file in another part is kept as a note that names the other follow-up; another file, or the same item, is an item as usual", async () => {
      const { accountId, a, b } = await split();
      await raise(accountId, a, { title: "Test the 500 path", file: "test/close.test.ts" }, { title: "Test the 404 path", file: "test/close.test.ts" });
      // The two of one call share their time. The one the note names must not hang on their random ids: give the other one the lowest id there is.
      await db.admin.query("SET session_replication_role = replica");
      try {
        await db.admin.query("UPDATE work_item_follow_ups SET id = ('00000000-0000-4000-8000-' || lpad(floor(random() * 1e9)::bigint::text, 12, '0'))::uuid WHERE title = 'Test the 500 path' AND work_item_id = $1", [a]);
      } finally {
        await db.admin.query("SET session_replication_role = DEFAULT");
      }
      await raise(accountId, b, { title: "Pin criterion 15", file: "test/close.test.ts" }, { title: "Pin the list read", file: "test/list.test.ts" });
      expect((await rowsOf(a)).map((r) => r.disposition)).toEqual(["child", "child"]);
      expect(await rowsOf(b)).toEqual([
        { title: "Pin criterion 15", disposition: "note", why: 'Kept as a note: the follow-up "Test the 404 path" of another part already changes this file. w (file: test/close.test.ts)' },
        { title: "Pin the list read", disposition: "child", why: "w (file: test/list.test.ts)" },
      ]);
    });

    it.each([
      ["closed_unmerged", "child"],
      ["merged", "note"],
      ["pr_opened", "note"],
    ] as const)("the other follow-up's item at %s: the new one is a %s", async (stage, disposition) => {
      const { accountId, a, b } = await split();
      await raise(accountId, a, { title: "First", file: "test/close.test.ts" });
      // The item made of it, at the stage under test.
      const repoId = (await db.admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [a])).rows[0]!.repo_id;
      const made = randomUUID();
      await seedWorkItem(db.admin, accountId, made, repoId, { ghNumber: 77 });
      for (const toStage of ["spec_ready", "in_progress", "pr_opened", ...(stage === "pr_opened" ? [] : [stage])] as const) {
        await withTenant(db.runWriterPool, accountId, (c) => recordStage(c, { workItemId: made, toStage, at: new Date(), source: "control_plane", sourceRef: `made-${toStage}` }));
      }
      await db.admin.query("UPDATE work_item_follow_ups SET child_id = $2 WHERE work_item_id = $1", [a, made]);
      await raise(accountId, b, { title: "Second", file: "test/close.test.ts" });
      expect((await rowsOf(b)).map((r) => r.disposition)).toEqual([disposition]);
    });

    it.each([
      ["closed_unmerged", ["Pin the close path"]],
      ["merged", []],
      ["pr_opened", []],
    ] as const)("the same title, the other follow-up's item at %s: recorded in the new part only where that item was closed without a merge", async (stage, expected) => {
      const { accountId, a, b } = await split();
      await raise(accountId, a, { title: "Pin the close path", file: "test/close.test.ts" });
      const repoId = (await db.admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [a])).rows[0]!.repo_id;
      const made = randomUUID();
      await seedWorkItem(db.admin, accountId, made, repoId, { ghNumber: 78 });
      for (const toStage of ["spec_ready", "in_progress", "pr_opened", ...(stage === "pr_opened" ? [] : [stage])] as const) {
        await withTenant(db.runWriterPool, accountId, (c) => recordStage(c, { workItemId: made, toStage, at: new Date(), source: "control_plane", sourceRef: `made-${toStage}` }));
      }
      await db.admin.query("UPDATE work_item_follow_ups SET child_id = $2 WHERE work_item_id = $1", [a, made]);
      await raise(accountId, b, { title: "Pin the close path", file: "test/close.test.ts" });
      expect((await rowsOf(b)).map((r) => [r.title, r.disposition])).toEqual(expected.map((title) => [title, "child"]));
      // The part that has it already does not take it a second time, whatever became of the item.
      await raise(accountId, a, { title: "Pin the close path", file: "test/close.test.ts" });
      expect(await rowsOf(a)).toHaveLength(1);
    });

    /** Part a raises one follow-up and the item made of it is open at triaged, with an owner of the account who can close and reopen it. */
    async function madeFromA() {
      const { accountId, a, b } = await split();
      await raise(accountId, a, { title: "Pin the close path", file: "test/close.test.ts" });
      const repoId = (await db.admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [a])).rows[0]!.repo_id;
      const made = randomUUID();
      await seedWorkItem(db.admin, accountId, made, repoId, { ghNumber: 79 });
      await db.admin.query("UPDATE work_item_follow_ups SET child_id = $2 WHERE work_item_id = $1", [a, made]);
      const userId = randomUUID();
      await db.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
      await db.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')", [accountId, userId]);
      const person = { pool: db.runWriterPool, principal: { accountId, userId, role: "owner" as const } };
      const moved = (sourceRef: string) =>
        withTenant(db.runWriterPool, accountId, (c) => recordStage(c, { workItemId: made, toStage: "closed", at: new Date(), source: "control_plane", sourceRef }));
      return { accountId, a, b, made, person, moved };
    }
    const SAID = 'Kept as a note: a person closed the follow-up "Pin the close path" of another part. w (file: ';

    it.each(["Close", "a withdrawn approval"] as const)("closed by a person (%s): the same title, or the same file, of another part is a note that says so", async (how) => {
      const { accountId, a, b, made, person, moved } = await madeFromA();
      if (how === "Close") await closeWorkItem(person, made, null);
      else await moved("withdraw:some-proposal");
      await raise(accountId, b, { title: "pin the CLOSE path", file: "test/other.test.ts" }, { title: "Pin criterion 15", file: "test/close.test.ts" }, { title: "Unrelated", file: "test/x.test.ts" });
      expect(await rowsOf(b)).toEqual([
        { title: "Pin criterion 15", disposition: "note", why: `${SAID}test/close.test.ts)` },
        { title: "Unrelated", disposition: "child", why: "w (file: test/x.test.ts)" },
        { title: "pin the CLOSE path", disposition: "note", why: `${SAID}test/other.test.ts)` },
      ]);
      // The part that has it already does not take it a second time.
      await raise(accountId, a, { title: "Pin the close path", file: "test/close.test.ts" });
      expect(await rowsOf(a)).toHaveLength(1);
    });

    it.each([`${NO_CHANGE_CLOSE_REF_PREFIX}run`, "superseded:other-item"])("closed by the platform (%s): the same title of another part is an item again", async (sourceRef) => {
      const { accountId, b, moved } = await madeFromA();
      await moved(sourceRef);
      await raise(accountId, b, { title: "Pin the close path", file: "test/close.test.ts" });
      expect((await rowsOf(b)).map((r) => [r.disposition, r.why])).toEqual([["child", "w (file: test/close.test.ts)"]]);
    });

    it("closed by a person and opened again, only the newest state counts: open it holds the file, and closed by the platform afterwards it comes back", async () => {
      const { accountId, b, made, person, moved } = await madeFromA();
      await closeWorkItem(person, made, null);
      await reopenWorkItem(person, made);
      await raise(accountId, b, { title: "Second", file: "test/close.test.ts" });
      expect((await rowsOf(b)).map((r) => [r.disposition, r.why])).toEqual([
        ["note", 'Kept as a note: the follow-up "Pin the close path" of another part already changes this file. w (file: test/close.test.ts)'],
      ]);
      await moved(`${NO_CHANGE_CLOSE_REF_PREFIX}run`);
      await raise(accountId, b, { title: "Pin the close path", file: "test/close.test.ts" });
      expect((await rowsOf(b)).map((r) => [r.title, r.disposition])).toEqual([["Pin the close path", "child"], ["Second", "note"]]);
    });

    it("a row from before the file was kept is compared by title only", async () => {
      const { accountId, a, b } = await split();
      await raise(accountId, a, { title: "First", file: "test/close.test.ts" });
      await db.admin.query("UPDATE work_item_follow_ups SET file = NULL WHERE work_item_id = $1", [a]);
      await raise(accountId, b, { title: "Second", file: "test/close.test.ts" });
      expect((await rowsOf(b)).map((r) => r.disposition)).toEqual(["child"]);
    });

    it("two parts finishing together: the second waits for the first and sees it, so one item is made", async () => {
      const { accountId, a, b } = await split();
      const items = (title: string) => JSON.stringify([{ title, why: "w", file: "test/close.test.ts" }]);
      const firstRun = await reviewerRun(accountId, a, "code-reviewer", { verdict: "pass" });
      const secondRun = await reviewerRun(accountId, b, "code-reviewer", { verdict: "pass" });
      let second: Promise<unknown> = Promise.resolve();
      await withTenant(db.runWriterPool, accountId, async (holder) => {
        await holder.query("SELECT follow_ups_record($1, $2::jsonb)", [firstRun, items("First")]);
        // The first part's transaction is still open here. The second part's call must wait on the parent's lock.
        second = withTenant(db.runWriterPool, accountId, (c) => c.query("SELECT follow_ups_record($1, $2::jsonb)", [secondRun, items("Second")]));
        await vi.waitFor(async () => {
          expect((await db.admin.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows.length).toBeGreaterThan(0);
        });
      });
      await second;
      expect((await rowsOf(a)).map((r) => r.disposition)).toEqual(["child"]);
      expect((await rowsOf(b)).map((r) => r.disposition)).toEqual(["note"]);
    });
  });
});

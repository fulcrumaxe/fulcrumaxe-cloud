import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { recordStage } from "@fx/core/src/work-items/recordStage.js";
import { listDriverEvents, recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import type { CiGate } from "../../src/review/ciWait.js";
import { recordRunFollowUps } from "../../src/review/followUps.js";
import { maxFixRounds, recordRound } from "../../src/review/roundDecision.js";
import type { GatheredVerdict } from "../../src/review/verdicts.js";
import { createFakeExecutionTarget } from "../build/helpers/fakeExecutionTarget.js";
import { seedAccount, seedRepo, seedWorkItem } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";

/**
 * A person merges (or closes) while the review round is not yet recorded. The verdicts and follow-ups are kept all the
 * same, the stage stays, nothing throws, and what a reviewer asked to have changed is left as a note on the item.
 */
describe("recordRound on an item that has already ended [pg]", () => {
  const db = pgHarness();
  const HEAD = "a".repeat(40);
  const SETTLED: CiGate = { read: async () => ({ state: "settled", reasons: [] }) };
  const REQUIRED = ["code-reviewer", "acceptance-tester"] as const;

  async function seed(): Promise<{ accountId: string; workItemId: string; registry: ExecutionTargetRegistry }> {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 7 });
    for (const toStage of ["spec_ready", "in_progress", "pr_opened"] as const) {
      await withTenant(db.runWriterPool, accountId, (c) => recordStage(c, { workItemId, toStage, at: new Date(), source: "control_plane", sourceRef: `seed-${toStage}` }));
    }
    return { accountId, workItemId, registry: { sandbox: createFakeExecutionTarget().target } };
  }

  type Said = [GatheredVerdict["role"], "pass" | "needs-fix", Record<string, unknown>?];
  const gather = async (accountId: string, workItemId: string, said: Said[]): Promise<GatheredVerdict[]> =>
    Promise.all(
      said.map(async ([role, verdict, extra]) => {
        const runId = randomUUID();
        await db.admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)`,
          [runId, accountId, workItemId, role, JSON.stringify({ verdict, ...extra }), HEAD],
        );
        return { role, verdict, runId };
      }),
    );

  const later = (title: string) => ({ title, why: "worth doing", file: "src/a.ts" });
  const USUAL: Said[] = [
    ["code-reviewer", "needs-fix", { findings: ["src/a.ts:3 drops the last row"], follow_ups: [later("name the constant")] }],
    ["acceptance-tester", "pass", { follow_ups: [later("cover the empty list")] }],
  ];

  const end = (accountId: string, workItemId: string, toStage: "merged" | "closed_unmerged") =>
    withTenant(db.runWriterPool, accountId, (c) => recordStage(c, { workItemId, toStage, at: new Date(), source: "webhook", sourceRef: `person-${toStage}` }));
  const stageOf = async (workItemId: string) => (await db.admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1", [workItemId])).rows[0]!.stage;
  const followUps = async (workItemId: string) =>
    (await db.admin.query<{ title: string; why: string; disposition: string }>("SELECT title, why, disposition FROM work_item_follow_ups WHERE work_item_id = $1 ORDER BY title", [workItemId])).rows;
  const reviewMoves = async (workItemId: string) =>
    (await db.admin.query<{ to_stage: string }>("SELECT to_stage FROM work_item_transitions WHERE work_item_id = $1 AND to_stage IN ('changes_requested', 'review_passed', 'needs_human')", [workItemId])).rows.map((r) => r.to_stage);
  const events = async (accountId: string, workItemId: string) => (await withTenant(db.runWriterPool, accountId, (c) => listDriverEvents(c, workItemId))).map((e) => e.kind);

  const round = (s: { accountId: string; workItemId: string; registry: ExecutionTargetRegistry }, verdicts: GatheredVerdict[], ci: CiGate = SETTLED) =>
    recordRound(db.runWriterPool, s.registry, { accountId: s.accountId, workItemId: s.workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, ci);

  const expectKept = async (s: { accountId: string; workItemId: string }, stage: string) => {
    expect(await stageOf(s.workItemId)).toBe(stage);
    const rows = await followUps(s.workItemId);
    const notes = rows.filter((r) => r.title.startsWith("Not fixed"));
    expect(rows.filter((r) => !r.title.startsWith("Not fixed")).map((r) => r.title)).toEqual(["cover the empty list", "name the constant"]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ disposition: "note" });
    expect(notes[0]!.why).toContain("src/a.ts:3 drops the last row");
    expect((await events(s.accountId, s.workItemId)).filter((k) => k === "review_verdicts")).toHaveLength(1);
  };

  it.each(["merged", "closed_unmerged"] as const)("%s before the round is recorded: kept, the stage stays, nothing moves; a repeat writes nothing twice", async (stage) => {
    const s = await seed();
    const verdicts = await gather(s.accountId, s.workItemId, USUAL);
    await end(s.accountId, s.workItemId, stage);
    const out = await round(s, verdicts);
    expect(out).toMatchObject({ decision: "item_ended", ended: stage });
    await expectKept(s, stage);
    expect(await reviewMoves(s.workItemId)).toEqual([]);
    expect((await round(s, verdicts)).decision).toBe("item_ended");
    await expectKept(s, stage);
  });

  it("merged while the checks still run: it does not wait for them", async () => {
    const s = await seed();
    const verdicts = await gather(s.accountId, s.workItemId, USUAL);
    await end(s.accountId, s.workItemId, "merged");
    const out = await round(s, verdicts, { read: async () => ({ state: "pending", reasons: ["checks_running"] }) } as unknown as CiGate);
    expect(out.decision).toBe("item_ended");
    await expectKept(s, "merged");
  });

  it("merged during the recording (after the first look at the item): the same", async () => {
    const s = await seed();
    const verdicts = await gather(s.accountId, s.workItemId, USUAL);
    const merging: CiGate = { read: async () => (await end(s.accountId, s.workItemId, "merged"), { state: "settled", reasons: [] }) };
    expect((await round(s, verdicts, merging)).decision).toBe("item_ended");
    await expectKept(s, "merged");
  });

  it("merged at the same moment, several times over: never an error, never lost", async () => {
    for (let i = 0; i < 6; i++) {
      const s = await seed();
      const verdicts = await gather(s.accountId, s.workItemId, USUAL);
      await Promise.all([round(s, verdicts), end(s.accountId, s.workItemId, "merged")]);
      expect(await stageOf(s.workItemId)).toBe("merged");
      expect((await followUps(s.workItemId)).filter((r) => !r.title.startsWith("Not fixed"))).toHaveLength(2);
    }
  });

  it("recorded first, merged after: as before; the step run again leaves one note and changes nothing else", async () => {
    const s = await seed();
    const verdicts = await gather(s.accountId, s.workItemId, USUAL);
    expect((await round(s, verdicts)).decision).toBe("fix");
    await end(s.accountId, s.workItemId, "merged");
    expect((await round(s, verdicts)).decision).toBe("item_ended");
    expect((await round(s, verdicts)).decision).toBe("item_ended");
    await expectKept(s, "merged");
  });

  it("merged, with the fix rounds used up: no move to Needs a person and no escalation", async () => {
    const s = await seed();
    await withTenant(db.runWriterPool, s.accountId, async (c) => {
      for (let i = 1; i <= maxFixRounds(); i++) await recordDriverEvent(c, s.accountId, { workItemId: s.workItemId, kind: "fix_round_started", dedupeKey: `r${i}`, round: i });
    });
    const verdicts = await gather(s.accountId, s.workItemId, USUAL);
    await end(s.accountId, s.workItemId, "merged");
    expect((await round(s, verdicts)).decision).toBe("item_ended");
    expect(await events(s.accountId, s.workItemId)).not.toContain("escalated");
    await expectKept(s, "merged");
  });

  it("a round that crosses the item's cap of ten: every reviewer's note is kept, because the notes go in before any follow-up", async () => {
    const s = await seed();
    // The build and one fix round, three follow-ups each.
    for (const name of ["b", "f"]) {
      const built = randomUUID();
      await db.admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4::jsonb, $5)`,
        [built, s.accountId, s.workItemId, JSON.stringify({ verdict: "done", follow_ups: [later(`${name}1`), later(`${name}2`), later(`${name}3`)] }), HEAD],
      );
      await recordRunFollowUps(db.runWriterPool, s.accountId, built);
    }
    const said = (r: string): Record<string, unknown> => ({ findings: [`${r} must be fixed`], follow_ups: [later(`${r}1`), later(`${r}2`), later(`${r}3`)] });
    const verdicts = await gather(s.accountId, s.workItemId, [
      ["code-reviewer", "needs-fix", said("code")],
      ["security-reviewer", "needs-fix", said("security")],
      ["acceptance-tester", "needs-fix", said("acceptance")],
    ]);
    await end(s.accountId, s.workItemId, "merged");
    await round(s, verdicts);
    const rows = await followUps(s.workItemId);
    expect(rows.filter((r) => r.title.startsWith("Not fixed"))).toHaveLength(3);
    expect(rows).toHaveLength(10);
  });

  it.each([
    ["a finding cut in the middle of an emoji", `a${"\u{1F600}".repeat(400)}`],
    ["a control character from the upper range", "src/a.ts:3 drops\u0085the last row"],
  ])("%s: the note and the follow-ups are kept", async (_n, finding) => {
    const s = await seed();
    const verdicts = await gather(s.accountId, s.workItemId, [["code-reviewer", "needs-fix", { findings: [finding], follow_ups: [later("name the constant")] }]]);
    await end(s.accountId, s.workItemId, "merged");
    expect((await round(s, verdicts)).decision).toBe("item_ended");
    const rows = await followUps(s.workItemId);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.title.startsWith("Not fixed"))!.why).toMatch(/^[^\p{Cc}\p{Cs}]+$/u);
  });

  it("a reviewer that already raised three follow-ups: what it asked to have changed is still the note", async () => {
    const s = await seed();
    const verdicts = await gather(s.accountId, s.workItemId, [
      ["code-reviewer", "needs-fix", { findings: ["src/a.ts:3 drops the last row"], follow_ups: [later("one"), later("two"), later("three")] }],
    ]);
    await end(s.accountId, s.workItemId, "merged");
    await round(s, verdicts);
    expect((await followUps(s.workItemId)).filter((r) => r.title.startsWith("Not fixed"))).toHaveLength(1);
  });
});

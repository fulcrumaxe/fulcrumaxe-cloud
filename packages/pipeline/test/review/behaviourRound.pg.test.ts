import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { listDriverEvents, recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { readNewestGaps, readNotShownSentence } from "@fx/core/src/work-items/behaviourList.js";
import { maxFixRounds } from "@fx/spend";
import { recordReviewVerdict } from "../../src/build/fixLoop.js";
import { loadRunsOnSha } from "../../src/build/mergeGate.js";
import type { BehaviourFacts, BehaviourSource } from "../../src/review/behaviourGate.js";
import type { CiGate } from "../../src/review/ciWait.js";
import { recordRound } from "../../src/review/roundDecision.js";
import { discussingItem } from "../plan/helpers/panelFixtures.js";
import { createFakeExecutionTarget } from "../build/helpers/fakeExecutionTarget.js";
import { seedAccount, seedRepo } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";

/** [pg] A round with the tester's list of behaviours: real work items, runs, transitions and driver events; CI and GitHub's files are given. */
const h = pgHarness();
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const registry = { sandbox: createFakeExecutionTarget().target };
const ci: CiGate = { read: async () => ({ state: "settled", reasons: [], suitesRan: true }) };
const facts: BehaviourFacts = { files: new Map(), hasTests: true, docsOnly: false };
const source: BehaviourSource = { read: async () => facts };
const NO_TEST = { behaviours: [{ criterion: 1, behaviour: "the footer shows the year", shows: "screen", test: null, tried: "opened the page" }] };

interface World {
  accountId: string;
  workItemId: string;
}

async function world(): Promise<World> {
  const accountId = randomUUID();
  const repoId = randomUUID();
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year.", category: "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'pr_opened', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
  const body = "1. The footer shows the year.";
  await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, $4, 'system')", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex")]);
  return { accountId, workItemId };
}

async function runs(w: World, head: string, tester: Record<string, unknown>) {
  const out = [];
  for (const [role, envelope] of [["code-reviewer", { verdict: "pass" }], ["acceptance-tester", { verdict: "pass", ...tester }]] as const) {
    const id = randomUUID();
    await h.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)", [id, w.accountId, w.workItemId, role, JSON.stringify(envelope), head]);
    out.push({ role, verdict: "pass" as const, runId: id });
  }
  return out;
}

const record = (w: World, head: string, verdicts: Awaited<ReturnType<typeof runs>>, over: { round?: number; source?: BehaviourSource } = {}) =>
  recordRound(h.runWriterPool, registry, { accountId: w.accountId, workItemId: w.workItemId, headSha: head, prNumber: 41, requiredRoles: ["code-reviewer", "acceptance-tester"], verdicts, round: over.round ?? 0 }, ci, over.source ?? source);
const events = async (w: World) => (await withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId))).filter((e) => e.kind === "review_verdicts");
const stageOf = async (w: World) => (await h.admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1", [w.workItemId])).rows[0]!.stage;
const gateReads = async (w: World, head: string) => (await loadRunsOnSha(h.runWriterPool, w.accountId, w.workItemId, head)).map((r) => `${r.role}:${r.verdict}`).sort();

describe("a pass whose list shows a gap", () => {
  it("is recorded as needs-fix once, the merge gate reads it so, and a replay decides the same", async () => {
    const w = await world();
    const verdicts = await runs(w, HEAD, NO_TEST);
    const out = await record(w, HEAD, verdicts);
    expect(out).toMatchObject({ decision: "fix", nextRound: 1, behaviourGaps: { runId: verdicts[1]!.runId, codes: ["no_test_0"] } });
    expect(await stageOf(w)).toBe("changes_requested");
    expect(await gateReads(w, HEAD)).toEqual(["acceptance-tester:needs-fix", "code-reviewer:pass"]);
    expect((await events(w)).map((e) => e.code)).toEqual(["behaviour_gaps", null]);
    expect(await record(w, HEAD, verdicts)).toMatchObject({ decision: "fix", behaviourGaps: { codes: ["no_test_0"] } });
    expect(await events(w)).toHaveLength(2);
  });

  it("only tells the person the second time, and leaves the pass a pass", async () => {
    const w = await world();
    await record(w, HEAD, await runs(w, HEAD, NO_TEST));
    const again = await record(w, NEXT, await runs(w, NEXT, NO_TEST), { round: 1 });
    expect(again.decision).toBe("all_passed");
    expect(again.behaviourGaps).toBeUndefined();
    expect(await gateReads(w, NEXT)).toEqual(["acceptance-tester:pass", "code-reviewer:pass"]);
    // The note is written before the round's own record, which stays the newest.
    expect((await events(w)).map((e) => e.code).slice(-2)).toEqual(["behaviour_note", null]);
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId))).toBe("The checker found behaviours without proof: the footer shows the year (criterion 1).");
    // A later head with no list is only said; one whose list is complete takes the sentence away.
    await record(w, "d".repeat(40), await runs(w, "d".repeat(40), {}), { round: 1 });
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId))).toContain("gave no list");
    const complete = { behaviours: [{ ...NO_TEST.behaviours[0], test: { file: "test/a.test.ts", name: "a" }, assertion: "expect(year).toBe(2026);", undone: "not done" }] };
    await record(w, "c".repeat(40), await runs(w, "c".repeat(40), complete), { round: 1 });
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId))).toBeNull();
  });

  it("sends the gaps along with a fix round that is made anyway, and keeps the one time for a later pass", async () => {
    const w = await world();
    const [code, tester] = await runs(w, HEAD, NO_TEST);
    await h.admin.query("UPDATE agent_runs SET envelope = jsonb_set(envelope, '{verdict}', '\"needs-fix\"') WHERE id = $1", [code!.runId]);
    const out = await record(w, HEAD, [{ ...code!, verdict: "needs-fix" as never }, tester!]);
    expect(out).toMatchObject({ decision: "fix", behaviourGaps: { runId: tester!.runId, codes: ["no_test_0"] } });
    expect((await events(w)).map((e) => e.code)).toEqual(["behaviour_sent", null]);
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId))).toBe("The checker found behaviours without proof: the footer shows the year (criterion 1).");
    // Its pass is left as it wrote it.
    expect(await gateReads(w, HEAD)).toContain("acceptance-tester:pass");
    // The next head's pass is the first one the list turns.
    const next = await record(w, NEXT, await runs(w, NEXT, NO_TEST), { round: 1 });
    expect(next).toMatchObject({ decision: "fix", behaviourGaps: { codes: ["no_test_0"] } });
    expect(await gateReads(w, NEXT)).toEqual(["acceptance-tester:needs-fix", "code-reviewer:pass"]);
  });

  it("costs no fix round for a list that was asked for afterwards: the card says it and the merge gate holds", async () => {
    const asked = { ...NO_TEST, behaviours_asked: true };
    const w = await world();
    const out = await record(w, HEAD, await runs(w, HEAD, asked));
    expect(out.decision).toBe("all_passed");
    expect((await events(w)).map((e) => e.code)).toEqual(["behaviour_note", null]);
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId))).toContain("the footer shows the year");
    expect((await loadRunsOnSha(h.runWriterPool, w.accountId, w.workItemId, HEAD)).some((r) => (r as { behaviour_unshown?: boolean }).behaviour_unshown)).toBe(true);
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => readNewestGaps(c, w.workItemId))).toEqual([]);
    // Nor do they go along with a round that is made anyway.
    const other = await world();
    const [code, tester] = await runs(other, HEAD, asked);
    await h.admin.query("UPDATE agent_runs SET envelope = jsonb_set(envelope, '{verdict}', '\"needs-fix\"') WHERE id = $1", [code!.runId]);
    const made = await record(other, HEAD, [{ ...code!, verdict: "needs-fix" as never }, tester!]);
    expect(made.decision).toBe("fix");
    expect(made.behaviourGaps).toBeUndefined();
  });

  it("has the merge gate read a turned \"could not check\" as needs-fix too", async () => {
    const w = await world();
    const [, tester] = await runs(w, HEAD, NO_TEST);
    await h.admin.query("UPDATE agent_runs SET envelope = envelope || $2::jsonb WHERE id = $1", [tester!.runId, JSON.stringify({ verdict: "unverifiable", unverifiable: [{ criterion: "1", reason: "no browser" }] })]);
    const input = { accountId: w.accountId, workItemId: w.workItemId, role: "acceptance-tester" as const, runId: tester!.runId, verdict: "needs-fix" as const, fixDispatch: "deferred" as const };
    await recordReviewVerdict(h.runWriterPool, registry, {
      ...input,
      alsoWrite: async (client) => void (await recordDriverEvent(client, w.accountId, { workItemId: w.workItemId, kind: "review_verdicts", code: "behaviour_gaps", dedupeKey: "behaviour_gaps", reasons: ["no_test_0"], headSha: HEAD, prNumber: 41, round: 0, runId: tester!.runId })),
    });
    expect(await gateReads(w, HEAD)).toContain("acceptance-tester:needs-fix");
  });

  it("turns the same run's pass again when a step is replayed with no round left, as the merge gate reads it", async () => {
    const w = await world();
    const verdicts = await runs(w, HEAD, NO_TEST);
    await record(w, HEAD, verdicts);
    expect(await record(w, HEAD, verdicts, { round: maxFixRounds() })).toMatchObject({ decision: "fix", behaviourGaps: { codes: ["no_test_0"] } });
    expect(await gateReads(w, HEAD)).toEqual(["acceptance-tester:needs-fix", "code-reviewer:pass"]);
    expect((await events(w)).map((e) => e.code)).toEqual(["behaviour_gaps", null]);
  });

  it("turns the pass again from the stored gaps when the replay cannot read the files", async () => {
    const w = await world();
    const verdicts = await runs(w, HEAD, NO_TEST);
    await record(w, HEAD, verdicts);
    const down = { read: async () => Promise.reject(new Error("GitHub is down")) };
    expect(await record(w, HEAD, verdicts, { source: down })).toMatchObject({ decision: "fix", behaviourGaps: { codes: ["no_test_0"] } });
    expect(await stageOf(w)).not.toBe("review_passed");
  });

  it("keeps what was recorded on a head made by a merge of the base branch, whose short review is asked for no list, until a review there gives one", async () => {
    const w = await world();
    await record(w, HEAD, await runs(w, HEAD, NO_TEST), { round: maxFixRounds() });
    const sentence = () => withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId));
    const held = async (head: string) => (await loadRunsOnSha(h.runWriterPool, w.accountId, w.workItemId, head)).filter((r) => (r as { behaviour_unshown?: boolean }).behaviour_unshown).map((r) => r.role);
    // The queue's own record of the merge; its queue entry is not needed here.
    await h.admin.query("SET session_replication_role = replica");
    await h.admin.query(
      "INSERT INTO head_refreshes (account_id, repo_id, work_item_id, entry_id, from_sha, to_sha, base_sha, files_overlap) SELECT account_id, repo_id, id, $2, $3, $4, $5, false FROM work_items WHERE id = $1",
      [w.workItemId, randomUUID(), HEAD, NEXT, "d".repeat(40)],
    );
    await h.admin.query("SET session_replication_role = DEFAULT");
    await record(w, NEXT, await runs(w, NEXT, {}), { round: maxFixRounds() });
    expect(await held(NEXT)).toEqual(["acceptance-tester"]);
    expect(await sentence()).toContain("the footer shows the year");
    // A head that is no such merge starts clean.
    expect(await held("e".repeat(40))).toEqual([]);
    await runs(w, NEXT, { behaviours: [{ criterion: 1, behaviour: "the footer shows the year", shows: "screen", test: { file: "test/footer.test.ts", name: "year" }, assertion: "expect(footer).toContain(2026);" }] });
    expect(await held(NEXT)).toEqual([]);
  });

  it("keeps it too on a head made by a round in which an agent resolved a conflict", async () => {
    const w = await world();
    await record(w, HEAD, await runs(w, HEAD, NO_TEST), { round: maxFixRounds() });
    await h.admin.query("SET session_replication_role = replica");
    await h.admin.query(
      `INSERT INTO merge_conflict_rounds (account_id, repo_id, work_item_id, round, from_sha, base_sha, base_ref, conflict_files, to_sha, outcome, ended_at)
       SELECT account_id, repo_id, id, 1, $2, $3, 'main', ARRAY['src/a.ts'], $4, 'pushed', now() FROM work_items WHERE id = $1`,
      [w.workItemId, HEAD, "d".repeat(40), NEXT],
    );
    await h.admin.query("SET session_replication_role = DEFAULT");
    await record(w, NEXT, await runs(w, NEXT, {}), { round: maxFixRounds() });
    expect((await loadRunsOnSha(h.runWriterPool, w.accountId, w.workItemId, NEXT)).some((r) => (r as { behaviour_unshown?: boolean }).behaviour_unshown)).toBe(true);
    expect(await withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId))).toContain("the footer shows the year");
  });

  it("drops the card's sentence when the same head is reviewed again and the gap is closed", async () => {
    const w = await world();
    await record(w, HEAD, await runs(w, HEAD, NO_TEST), { round: maxFixRounds() });
    const sentence = () => withTenant(h.runWriterPool, w.accountId, (c) => readNotShownSentence(c, w.workItemId));
    expect(await sentence()).toContain("the footer shows the year");
    await runs(w, HEAD, {});
    expect(await sentence()).toBeNull();
  });

  it("only tells the person when no fix round is left", async () => {
    const w = await world();
    const out = await record(w, HEAD, await runs(w, HEAD, NO_TEST), { round: maxFixRounds() });
    expect(out.decision).toBe("all_passed");
    expect((await events(w)).map((e) => e.code)).toEqual(["behaviour_note", null]);
  });

  it("is left alone with no list, a documents-only change, or files that cannot be read", async () => {
    for (const [tester, from] of [
      [{}, source],
      [NO_TEST, { read: async () => ({ ...facts, docsOnly: true }) }],
      [NO_TEST, { read: async () => Promise.reject(new Error("GitHub is down")) }],
      [{ behaviours: [{ ...NO_TEST.behaviours[0], test: { file: "test/a.test.ts", name: "a" }, assertion: "expect(year).toBe(2026);", undone: "not done" }] }, source],
    ] as const) {
      const w = await world();
      expect((await record(w, HEAD, await runs(w, HEAD, tester), { source: from })).decision).toBe("all_passed");
      expect(await stageOf(w)).toBe("review_passed");
    }
  });

  it("writes nothing of the needs-fix when the mark beside it fails", async () => {
    const w = await world();
    const [, tester] = await runs(w, HEAD, NO_TEST);
    const input = { accountId: w.accountId, workItemId: w.workItemId, role: "acceptance-tester" as const, runId: tester!.runId, verdict: "needs-fix" as const, fixDispatch: "deferred" as const };
    await expect(recordReviewVerdict(h.runWriterPool, registry, { ...input, alsoWrite: async () => Promise.reject(new Error("lost")) })).rejects.toThrow("lost");
    expect(await stageOf(w)).toBe("pr_opened");
  });
});

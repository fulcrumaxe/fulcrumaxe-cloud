import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { PART_LOOK_CODE, readClosingSentence, readClosingState, readLeftToPartsSentence, readNamedParts, recordPartsContained, settlePartClaims } from "@fx/core/src/work-items/partContext.js";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceReviewDeps } from "../src/advance.js";
import type { FixRoundHeadPorts } from "../src/fixRoundHeads.js";
import { createSiblingConflictWake } from "../src/siblingConflictWake.js";

/**
 * [pg] The last planned part of a split change, where something was left to a part on the way: it owes a look at the whole change before anything merges by itself.
 * GitHub's base merge is a strict stand-in; the real one is contract-tested with the fix round's sync.
 */
describe("the look a last part owes [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool]) await p.end();
  });

  const HEAD = "a".repeat(40);
  const BASE = "f".repeat(40);
  const MERGED_HEAD = "c".repeat(40);
  const NEXT = " Merge it yourself, or ask for changes. After a push of your own, press Check the merge to have it reviewed.";
  const registry = { sandbox: { cancel: async () => ({ settled_usd: 0, released_usd: 0 }) } } as unknown as ExecutionTargetRegistry;
  const review: AdvanceReviewDeps = { load: vi.fn(), recordRound: vi.fn(), resume: vi.fn(), mergeGate: vi.fn() } as never;
  const module = (fixHeads?: FixRoundHeadPorts) =>
    createAdvanceModule(writerPool, { startAdvance: async () => undefined, triage: null, registry, review, ...(fixHeads ? { fixHeads } : {}) } as unknown as AdvanceModuleDeps);

  /** `ui` and `docs` are merged; `api` is last. `left`: the key a sibling's tester left something to. */
  async function last(left: string | null = "api"): Promise<{ f: PlannedFixture; id: string }> {
    const f = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null });
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1 AND status IN ('pending', 'running')", [f.t.accountId]);
    const id = f.kids.api!;
    await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [id]);
    for (const key of ["ui", "docs"]) await merged(f, f.kids[key]!);
    if (left !== null) {
      await withTenant(writerPool, f.t.accountId, (c) => recordDriverEvent(c, f.t.accountId, { workItemId: f.kids.ui!, kind: "review_verdicts", code: "left_to_parts", dedupeKey: "left", reasons: [`c0_${left}`], headSha: HEAD, prNumber: 8, round: 0 }));
    }
    return { f, id };
  }
  const merged = async (f: PlannedFixture, id: string) => {
    await admin.query(
      `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref, merged_into_default) VALUES ($1, $2, 'pr_opened', 'merged', now(), 'webhook', $3, true)`,
      [f.t.accountId, id, randomUUID()]);
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [id]);
  };
  const state = (f: PlannedFixture, id: string) => withTenant(writerPool, f.t.accountId, (c) => readClosingState(c, f.t.accountId, id));
  const testerRun = (f: PlannedFixture, id: string, head: string, ago = "0 seconds") =>
    admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha, created_at) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', '{\"verdict\":\"pass\"}', $4, now() - $5::interval)", [randomUUID(), f.t.accountId, id, head, ago]);
  /** `live`: where the branch stands when the base has been looked at. `holdsPulls`: GitHub's answer about the parts' merge commits; absent, it is not asked. */
  const check = (f: PlannedFixture, id: string, syncBase?: FixRoundHeadPorts["syncBase"], headSha = HEAD, live = headSha, holdsPulls?: FixRoundHeadPorts["holdsPulls"]) =>
    module(syncBase || holdsPulls ? { ...(syncBase ? { syncBase, privateHead: async () => live } : {}), ...(holdsPulls ? { holdsPulls } : {}) } : undefined)
      .advanceClosingCheck!({ accountId: f.t.accountId, userId: f.t.userId, workItemId: id, haltEpoch: 0 }, { headSha, prNumber: 9, branch: "fx/41-api" });
  /** The platform has established that `head` holds what the named parts merged. */
  const holds = (f: PlannedFixture, id: string, head: string) =>
    withTenant(writerPool, f.t.accountId, async (c) => {
      const named = await readNamedParts(c, f.t.accountId, id);
      if (named !== null) await recordPartsContained(c, f.t.accountId, id, head, 9, named.keys);
    });
  /** The pull requests the two other parts merged. */
  const pulls = async (f: PlannedFixture) => {
    for (const [key, pr] of [["ui", 7], ["docs", 8]] as const) {
      await withTenant(writerPool, f.t.accountId, (c) => recordDriverEvent(c, f.t.accountId, { workItemId: f.kids[key]!, kind: "merge_gate", code: "merged", dedupeKey: `merged:${pr}`, headSha: HEAD, prNumber: pr }));
    }
  };
  const upToDate: FixRoundHeadPorts["syncBase"] = async () => ({ kind: "up_to_date", baseSha: BASE, baseRef: "main", stacked: false }) as never;
  const mergedIn: FixRoundHeadPorts["syncBase"] = async () => ({ kind: "merged", sha: MERGED_HEAD, parents: [HEAD, BASE], baseSha: BASE, baseRef: "main" }) as never;

  /** `api` passed review and waits: its approval and its pull request's number, as the wake of a merge reads them. */
  async function waiting(f: PlannedFixture, id: string): Promise<void> {
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
      [randomUUID(), f.t.accountId, id, `session:${f.t.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: id, advance: "started" })]);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', $3, 9, 'gate')", [f.t.accountId, id, HEAD]);
  }

  it("starts the waiting part by itself, once, only after the last part it waits for has merged, and its look is one acceptance review", async () => {
    const { f, id } = await last();
    await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = ANY($1::uuid[])", [[f.kids.ui!, f.kids.docs!]]);
    await admin.query("DELETE FROM work_item_transitions WHERE account_id = $1 AND work_item_id = ANY($2::uuid[]) AND to_stage = 'merged'", [f.t.accountId, [f.kids.ui!, f.kids.docs!]]);
    await withTenant(writerPool, f.t.accountId, (c) => recordDriverEvent(c, f.t.accountId, { workItemId: f.kids.docs!, kind: "review_verdicts", code: "left_to_parts", dedupeKey: "left-ui", reasons: ["c1_ui"], headSha: HEAD, prNumber: 8, round: 0 }));
    await withTenant(writerPool, f.t.accountId, (c) => recordDriverEvent(c, f.t.accountId, { workItemId: f.kids.ui!, kind: "review_verdicts", code: "left_to_parts", dedupeKey: "left-docs", reasons: ["c2_docs"], headSha: HEAD, prNumber: 8, round: 0 }));
    await waiting(f, id);
    const repo = (await admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [id])).rows[0]!.repo_id;
    const started: string[] = [];
    const wake = createSiblingConflictWake(writerPool, { startAdvance: async (a) => void started.push(a.workItemId), log: () => undefined });
    const run = (pr: number) => wake.wakeConflictingSiblings({ accountId: f.t.accountId, repoId: repo, merged: { repoFullName: "acme/widgets", prNumber: pr }, isConflicting: async () => false });

    await merged(f, f.kids.ui!);
    expect(await run(21)).toBe(0); // docs is still to come
    await merged(f, f.kids.docs!);
    expect(await run(22)).toBe(1);
    expect(await run(22)).toBe(0);
    expect(await run(23)).toBe(0);
    expect(started).toEqual([id]);
    // It had passed before the last part merged. The base is merged in, and on that new head one acceptance review is what is left, not a review by everyone.
    await testerRun(f, id, HEAD, "1 hour");
    expect(await check(f, id, mergedIn)).toBe("updated");
    expect(await check(f, id, upToDate, MERGED_HEAD)).toBe("look");
    // Nothing is left to a person while that review runs.
    const card = () => withTenant(writerPool, f.t.accountId, (c) => readClosingSentence(c, f.t.accountId, id));
    expect(await card()).toContain("a person merges");
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'running', $4)", [randomUUID(), f.t.accountId, id, MERGED_HEAD]);
    expect(await card()).toBeNull();
  });

  it("starts the waiting part however many older pull requests of the repository are open, and leaves a paired repository's part to a person", async () => {
    const { f, id } = await last();
    await waiting(f, id);
    const repo = (await admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [id])).rows[0]!.repo_id;
    // Twelve older open pull requests: more than the conflict wake reads.
    for (let n = 0; n < 12; n++) {
      const other = randomUUID();
      await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number, created_at) VALUES ($1, $2, $3, 'feature', 'internal', 'pr_opened', $4, now() - interval '1 day')", [other, f.t.accountId, repo, 7000 + n]);
      await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', $3, $4, 'gate')", [f.t.accountId, other, HEAD, 300 + n]);
    }
    const started: string[] = [];
    const wake = createSiblingConflictWake(writerPool, { startAdvance: async (a) => void started.push(a.workItemId), log: () => undefined });
    const run = () => wake.wakeConflictingSiblings({ accountId: f.t.accountId, repoId: repo, merged: { repoFullName: "acme/widgets", prNumber: 22 }, isConflicting: async () => false });
    await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])", [repo, f.t.accountId]);
    expect(await run()).toBe(0);
    expect(await withTenant(writerPool, f.t.accountId, (c) => readClosingSentence(c, f.t.accountId, id))).toContain("a person merges");
    await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [repo]);
    expect(await run()).toBe(1);
    expect(started).toEqual([id]);
  });

  it("is owed once every other part is merged and something was left to a part, until a review of a head that holds them passes", async () => {
    const { f, id } = await last();
    await testerRun(f, id, HEAD, "1 hour");
    expect(await state(f, id)).toBe("needed");
    await holds(f, id, HEAD);
    expect(await state(f, id)).toBe("none"); // a review of that head is the look, however long ago it ran
  });

  it("asks GitHub about the parts' own merge commits, and merges and reviews nothing where the reviewed head holds them, however far the base has moved", async () => {
    const { f, id } = await last();
    await pulls(f);
    // Merged three days ago; the review is of a head made since. The base has moved many times: it is not even asked about.
    await admin.query("UPDATE work_item_transitions SET at = now() - interval '3 days', created_at = now() - interval '3 days' WHERE account_id = $1 AND to_stage = 'merged'", [f.t.accountId]);
    await testerRun(f, id, HEAD);
    const asked: unknown[] = [];
    const never: FixRoundHeadPorts["syncBase"] = async () => { throw new Error("nothing is merged"); };
    expect(await check(f, id, never, HEAD, HEAD, async (input) => (asked.push([input.head, [...input.prNumbers].sort()]), true))).toBe("none");
    expect(asked).toEqual([[HEAD, [7, 8]]]);
    expect(await state(f, id)).toBe("none");
  });

  it("merges the base in where a part's merge commit is missing, and asks again where GitHub gives no answer", async () => {
    const { f, id } = await last();
    await pulls(f);
    await testerRun(f, id, HEAD, "1 hour");
    expect(await check(f, id, mergedIn, HEAD, HEAD, async () => { throw new Error("502"); })).toBe("unanswered");
    expect(await check(f, id, async () => { throw new Error("502"); }, HEAD, HEAD, async () => false)).toBe("unanswered");
    expect(await check(f, id, mergedIn, HEAD, HEAD, async () => false)).toBe("updated");
    // The new head holds them: one acceptance review is what is left.
    expect(await check(f, id, upToDate, MERGED_HEAD, MERGED_HEAD, async () => true)).toBe("look");
  });

  it("does not ask for a comparison of a repository whose code stays on the customer's machine", async () => {
    const { f, id } = await last();
    await pulls(f);
    await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = (SELECT repo_id FROM work_items WHERE id = $1)", [id]);
    expect(await check(f, id, upToDate, HEAD, HEAD, async () => { throw new Error("never asked"); })).toBe("review");
  });

  // THE RULE. Whatever started a run (the codes a start is recorded under, and a press or the sweep, which record none), the look is cleared by one thing only: a
  // passed acceptance review of a head that holds the merge of every other part. The merge gate refuses while the state is not `none`.
  it.each([
    "sibling_merged", PART_LOOK_CODE, "sibling_ask_held", "waiting_for_review", null,
  ])("is not cleared by a review of a head without the parts, whatever started the run (%s)", async (code) => {
    const { f, id } = await last();
    await waiting(f, id);
    if (code !== null) await withTenant(writerPool, f.t.accountId, (c) => recordDriverEvent(c, f.t.accountId, { workItemId: id, kind: "stage_waiting", stage: "review", attempt: 0, code, dedupeKey: code, headSha: HEAD, prNumber: 9 }));
    const load = await createAdvanceModule(writerPool, { startAdvance: async () => undefined, triage: null, registry, review: { ...review, load: async () => ({ ok: true, ctx: {} }) } } as unknown as AdvanceModuleDeps)
      .advanceLoadReview!({ accountId: f.t.accountId, userId: f.t.userId, workItemId: id, haltEpoch: 0 });
    expect(load).toMatchObject({ ok: true, ctx: { partLookPending: true } });
    // The old head, reviewed again by this run: nothing is cleared.
    await testerRun(f, id, HEAD);
    expect(await state(f, id)).toBe("needed");
    // The head with the parts: a review that did not pass clears nothing, and neither does one of another head.
    await holds(f, id, MERGED_HEAD);
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', '{\"verdict\":\"needs-fix\"}', $4)", [randomUUID(), f.t.accountId, id, MERGED_HEAD]);
    await testerRun(f, id, "d".repeat(40));
    expect(await state(f, id)).toBe("needed");
    await testerRun(f, id, MERGED_HEAD);
    expect(await state(f, id)).toBe("none");
  });

  it("starts a run of a paired repository's part as any other: its look is not had here", async () => {
    const { f, id } = await last();
    const repo = (await admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [id])).rows[0]!.repo_id;
    await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])", [repo, f.t.accountId]);
    const load = await createAdvanceModule(writerPool, { startAdvance: async () => undefined, triage: null, registry, review: { ...review, load: async () => ({ ok: true, ctx: {} }) } } as unknown as AdvanceModuleDeps)
      .advanceLoadReview!({ accountId: f.t.accountId, userId: f.t.userId, workItemId: id, haltEpoch: 0 });
    expect(load.ok && load.ctx.partLookPending).toBeUndefined();
  });

  it("asks once about an item that had its look before there was a record, and lets it go on", async () => {
    const { f, id } = await last();
    await testerRun(f, id, HEAD, "1 hour");
    expect(await check(f, id, async () => { throw new Error("no answer"); })).toBe("unanswered");
    expect(await withTenant(writerPool, f.t.accountId, (c) => readClosingSentence(c, f.t.accountId, id))).toContain("After a push of your own, press Check the merge");
    expect(await check(f, id, upToDate)).toBe("none");
    expect(await state(f, id)).toBe("none");
  });

  it("writes down nothing where a part merges while the base is looked at, or the branch has moved from the head it holds", async () => {
    const { f, id } = await last(null);
    await unmerge(f, "ui");
    await unmerge(f, "docs");
    await claimed(f, id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
    await merged(f, f.kids.ui!);
    expect(await check(f, id, upToDate, HEAD, "d".repeat(40))).toBe("unsynced"); // a push since the head was read
    expect((await admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'parts_contained'", [id])).rows).toHaveLength(0);
    // A part merging between the question and the record is not written down as held by that head.
    const other = await last();
    await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [other.f.kids.docs]);
    await admin.query("DELETE FROM work_item_transitions WHERE work_item_id = $1", [other.f.kids.docs]);
    await claimed(other.f, other.id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
    // The second look finds the base moved by that part and takes it in.
    let looks = 0;
    expect(await check(other.f, other.id, async (input) => (++looks === 1 ? (await merged(other.f, other.f.kids.docs!), upToDate(input)) : mergedIn(input)))).toBe("updated");
    const { rows } = await admin.query<{ reasons: string[] }>("SELECT reasons FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'parts_contained'", [other.id]);
    expect(rows.map((r) => r.reasons)).toEqual([["part_ui"]]);
    expect(await state(other.f, other.id)).toBe("needed");
  });

  it("asks again by itself, about every part, where one merges while GitHub is asked and the head has a pass", async () => {
    const { f, id } = await last(null);
    await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [f.kids.docs]);
    await admin.query("DELETE FROM work_item_transitions WHERE work_item_id = $1", [f.kids.docs]);
    await claimed(f, id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
    await pulls(f);
    const asked: number[][] = [];
    expect(await check(f, id, upToDate, HEAD, HEAD, async (input) => {
      asked.push([...input.prNumbers].sort());
      if (asked.length === 1) await merged(f, f.kids.docs!);
      return true;
    })).toBe("none");
    expect(asked).toEqual([[7], [7, 8]]);
  });

  it("writes down nothing on 'up to date' after GitHub said a part is not in the head, or of a base that is not the default branch", async () => {
    const ownBase: FixRoundHeadPorts["syncBase"] = async () => ({ kind: "up_to_date", baseSha: BASE, baseRef: "fx/40-base", stacked: true }) as never;
    for (const [syncBase, answer] of [[upToDate, async () => false], [ownBase, undefined]] as const) {
      const { f, id } = await last(null);
      await claimed(f, id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
      await pulls(f);
      // A person is called: nothing here would ever make this head hold them, so it is not waited for.
      expect(await check(f, id, syncBase, HEAD, HEAD, answer)).toBe("held");
      expect((await admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'parts_contained'", [id])).rows).toHaveLength(0);
    }
  });

  it("keeps the look on a later head of the branch", async () => {
    const { f, id } = await last();
    await holds(f, id, HEAD);
    await testerRun(f, id, HEAD);
    // The head moved (main was merged in, a carried or short pass): no run of this head, and the look still counts.
    expect(await check(f, id, async () => { throw new Error("never asked"); })).toBe("none");
  });

  it("does not take the look for code the builder wrote after it", async () => {
    const { f, id } = await last();
    await holds(f, id, HEAD);
    await testerRun(f, id, HEAD);
    expect(await state(f, id)).toBe("none");
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4)", [randomUUID(), f.t.accountId, id, MERGED_HEAD]);
    expect(await state(f, id)).toBe("needed");
    await holds(f, id, MERGED_HEAD);
    await testerRun(f, id, MERGED_HEAD);
    expect(await state(f, id)).toBe("none");
  });

  it("is not owed where nothing was left, or another part is not merged yet, or the item is not a part", async () => {
    const nothing = await last(null);
    expect(await state(nothing.f, nothing.id)).toBe("none");
    const open = await last();
    await admin.query("DELETE FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'merged'", [open.f.kids.docs]);
    await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [open.f.kids.docs]);
    expect(await state(open.f, open.id)).toBe("none");
    expect(await state(open.f, open.f.parent)).toBe("none");
  });

  /** A tester run of `api` whose claims a review recorded. `keyed`: as the short review of a merge commit is. */
  async function claimed(f: PlannedFixture, id: string, head: string, claims: Array<{ criterion: number; part: string }>, ago: string, keyed = false): Promise<void> {
    const runId = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha, created_at) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', $4::jsonb, $5, now() - $6::interval)",
      [runId, f.t.accountId, id, JSON.stringify({ verdict: "pass", left_to_parts: claims }), head, ago]);
    if (keyed) await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, repeat('a', 64))", [f.t.accountId, `advance:${id}:delta:${head}:acceptance-tester`, runId]);
    await withTenant(writerPool, f.t.accountId, (c) => settlePartClaims(c, f.t.accountId, { workItemId: id, runId, headSha: head, prNumber: 9 }));
  }
  /** Back to open, so that `api` is not the last part. */
  const unmerge = async (f: PlannedFixture, key: string) => {
    await admin.query("DELETE FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'merged'", [f.kids[key]]);
    await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [f.kids[key]]);
  };

  const left = (f: PlannedFixture, key: string, to: string) => claimed(f, f.kids[key]!, HEAD, [{ criterion: 1, part: to }], "1 hour");
  const card = (f: PlannedFixture, id: string) => withTenant(writerPool, f.t.accountId, (c) => readClosingSentence(c, f.t.accountId, id));

  it("holds both of two open parts that leave something to each other, and asks for the look once one has merged", async () => {
    const { f, id } = await last(null);
    await unmerge(f, "ui");
    await unmerge(f, "docs");
    await claimed(f, id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
    expect(await state(f, id)).toBe("none");
    await left(f, "ui", "api");
    expect(await state(f, id)).toBe("mutual");
    expect(await state(f, f.kids.ui!)).toBe("mutual");
    expect(await card(f, id)).toBe("Not checked, so a person merges: criterion 2, left to part ui, which is still open and leaves something to this part too.");
    expect(await check(f, id, async () => { throw new Error("nothing is merged for it"); })).toBe("held");
    await merged(f, f.kids.ui!);
    expect(await state(f, id)).toBe("needed");
    expect(await card(f, id)).toBe(`Not checked, so a person merges: criterion 2, left to part ui, which has merged since.${NEXT}`);
    await holds(f, id, MERGED_HEAD);
    await testerRun(f, id, MERGED_HEAD);
    expect(await state(f, id)).toBe("none");
    expect(await card(f, id)).toBeNull();
  });

  it("holds a ring of three open parts", async () => {
    const { f, id } = await last(null);
    await unmerge(f, "ui");
    await unmerge(f, "docs");
    await claimed(f, id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
    await left(f, "ui", "docs");
    expect(await state(f, id)).toBe("none");
    await left(f, "docs", "api");
    expect(await state(f, id)).toBe("mutual");
  });

  it("does not take a run that goes on with a cut-off short review for the look", async () => {
    const { f, id } = await last(null);
    await claimed(f, id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
    await admin.query("DELETE FROM work_item_transitions WHERE work_item_id = $1", [f.kids.ui]);
    await merged(f, f.kids.ui!);
    const short = randomUUID();
    const next = randomUUID();
    for (const [runId, parent] of [[short, null], [next, short]] as const) {
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha, parent_run_id) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', '{\"verdict\":\"pass\"}', $4, $5)",
        [runId, f.t.accountId, id, MERGED_HEAD, parent]);
    }
    await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, repeat('a', 64))", [f.t.accountId, `advance:${id}:delta:${MERGED_HEAD}:acceptance-tester`, short]);
    await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, repeat('a', 64))", [f.t.accountId, `${short}:continue`, next]);
    await holds(f, id, MERGED_HEAD);
    expect(await state(f, id)).toBe("needed");
    await testerRun(f, id, MERGED_HEAD);
    expect(await state(f, id)).toBe("none");
  });

  it("keeps what the full review left when a short review names something else, also on the card", async () => {
    const { f, id } = await last(null);
    await unmerge(f, "ui");
    await unmerge(f, "docs");
    await claimed(f, id, HEAD, [{ criterion: 5, part: "ui" }], "1 hour");
    await claimed(f, id, MERGED_HEAD, [{ criterion: 7, part: "docs" }], "1 minute", true);
    const card = () => withTenant(writerPool, f.t.accountId, (c) => readLeftToPartsSentence(c, id));
    expect(await card()).toBe("Left to other parts of this change: criterion 5 (part ui); criterion 7 (part docs).");
    await merged(f, f.kids.ui!);
    expect(await state(f, id)).toBe("needed");
    await holds(f, id, MERGED_HEAD);
    await testerRun(f, id, MERGED_HEAD);
    expect(await state(f, id)).toBe("none");
    expect(await card()).toBeNull();
  });

  it("judges a run no round has recorded as well", async () => {
    const { f, id } = await last(null);
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', $4::jsonb, $5)",
      [randomUUID(), f.t.accountId, id, JSON.stringify({ verdict: "pass", left_to_parts: [{ criterion: 3, part: "ui" }] }), HEAD]);
    expect(await state(f, id)).toBe("needed");
  });

  it("cannot be had where what was left names a part closed without a merge", async () => {
    const { f, id } = await last("docs");
    await admin.query("DELETE FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'merged'", [f.kids.docs]);
    await admin.query("UPDATE work_items SET stage = 'closed_unmerged' WHERE id = $1", [f.kids.docs]);
    expect(await state(f, id)).toBe("closed_part");
    expect(await card(f, id)).toBe("Not checked, so a person merges: something, left to part docs, which was closed without being merged.");
    expect(await check(f, id, async () => { throw new Error("nothing is merged for it"); })).toBe("held");
  });

  it("merges the base in first, asks for the review where the branch already has it, and holds where it cannot", async () => {
    const { f, id } = await last();
    const asked: unknown[] = [];
    expect(await check(f, id, async (input) => (asked.push(input.branch), { kind: "merged", sha: MERGED_HEAD, parents: [HEAD, BASE], baseSha: BASE, baseRef: "main" }) as never)).toBe("updated");
    expect(asked).toEqual(["fx/41-api"]);
    const other = await last();
    expect(await check(other.f, other.id, async () => ({ kind: "up_to_date", baseSha: BASE, baseRef: "main", stacked: false }) as never)).toBe("review");
    expect(await check(other.f, other.id, async () => ({ kind: "conflict" }) as never)).toBe("unsynced");
    expect(await check(other.f, other.id)).toBe("unanswered");
    const none = await last(null);
    expect(await check(none.f, none.id, async () => { throw new Error("never asked"); })).toBe("none");
  });

  /** `api` has passed and left criterion 2 to `ui`, which is not merged. Nothing else is left anywhere. */
  async function ahead(): Promise<{ f: PlannedFixture; id: string; ui: string }> {
    const { f, id } = await last(null);
    await unmerge(f, "ui");
    await unmerge(f, "docs");
    await claimed(f, id, HEAD, [{ criterion: 2, part: "ui" }], "1 hour");
    return { f, id, ui: f.kids.ui! };
  }
  const stage = (itemId: string, to: string) => admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [itemId, to]);
  const event = (f: PlannedFixture, itemId: string, kind: "merge_gate" | "merge_enqueued" | "merge_dequeued", code: string) =>
    withTenant(writerPool, f.t.accountId, (c) => recordDriverEvent(c, f.t.accountId, { workItemId: itemId, kind, code, dedupeKey: `${kind}:${code}:${randomUUID()}`, headSha: HEAD, prNumber: 8 }));
  const waits = (stands: string) => `Waits for part ui, which ${stands} (criterion 2 is left to it). You can still merge this one by hand.`;

  it("holds a part while the part it left something to has passed review, is set to merge, needs a person or is stopped, and says which", async () => {
    const { f, id, ui } = await ahead();
    expect(await state(f, id)).toBe("none");
    await stage(ui, "review_passed");
    expect(await state(f, id)).toBe("ahead");
    expect(await card(f, id)).toBe(waits("has passed review and is not merged yet"));
    await event(f, ui, "merge_gate", "ready_human_merges");
    expect(await card(f, id)).toBe(waits("needs you"));
    await event(f, ui, "merge_enqueued", "queue");
    expect(await card(f, id)).toBe(waits("is set to merge"));
    // In GitHub's queue it counts whatever its stage says.
    await stage(ui, "needs_human");
    expect(await state(f, id)).toBe("ahead");
    // This part set to merge first: it will not wait, so the card does not say it does.
    await event(f, id, "merge_enqueued", "queue");
    expect(await state(f, id)).toBe("ahead");
    expect(await card(f, id)).toBeNull();
    await event(f, id, "merge_dequeued", "platform_hold");
    await event(f, ui, "merge_dequeued", "platform_hold");
    expect(await state(f, id)).toBe("none");
    await stage(ui, "review_passed");
    expect(await card(f, id)).toBe(waits("needs you"));
    await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = halt_epoch + 1 WHERE id = $1", [ui, randomUUID()]);
    expect(await card(f, id)).toBe(waits("is stopped"));
  });

  it("asks for no look while the other part is only ahead, also where one was had, and owes it once that part has merged", async () => {
    const { f, id, ui } = await ahead();
    await stage(ui, "review_passed");
    // A newer full review that leaves it again changes nothing.
    await claimed(f, id, MERGED_HEAD, [{ criterion: 2, part: "ui" }], "0 seconds");
    expect(await state(f, id)).toBe("ahead");
    expect(await check(f, id, async () => { throw new Error("nothing is merged for it"); })).toBe("held");
    // Not itself on the way to merging: nothing to say yet.
    await stage(id, "pr_opened");
    expect(await card(f, id)).toBeNull();
    await stage(id, "review_passed");
    await merged(f, ui);
    expect(await state(f, id)).toBe("needed");
    expect(await card(f, id)).toBe(`Not checked, so a person merges: criterion 2, left to part ui, which has merged since.${NEXT}`);
    // Merged by a person's hand: nothing is said or held any more.
    await merged(f, id);
    expect(await card(f, id)).toBeNull();
  });

  it("does not leave parts that have all passed waiting for each other: a pair and a ring of three go to a person", async () => {
    const pair = await ahead();
    await left(pair.f, "ui", "api");
    await stage(pair.ui, "review_passed");
    for (const itemId of [pair.id, pair.ui]) expect(await state(pair.f, itemId)).toBe("mutual");
    expect(await card(pair.f, pair.id)).toMatch(/^Not checked, so a person merges: .*leaves something to this part too\.$/);
    const ring = await ahead();
    await left(ring.f, "ui", "docs");
    await left(ring.f, "docs", "api");
    const all = [ring.id, ring.ui, ring.f.kids.docs!];
    for (const itemId of all) await stage(itemId, "review_passed");
    for (const itemId of all) expect(await state(ring.f, itemId)).toBe("mutual");
  });
});

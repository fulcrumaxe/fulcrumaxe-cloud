import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { readClosingSentence, readClosingState, readLeftToPartsSentence, settlePartClaims } from "@fx/core/src/work-items/partContext.js";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceReviewDeps } from "../src/advance.js";
import type { FixRoundHeadPorts } from "../src/fixRoundHeads.js";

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
  const registry = { sandbox: { cancel: async () => ({ settled_usd: 0, released_usd: 0 }) } } as unknown as ExecutionTargetRegistry;
  const review: AdvanceReviewDeps = { load: vi.fn(), recordRound: vi.fn(), resume: vi.fn(), mergeGate: vi.fn() } as never;
  const module = (syncBase?: FixRoundHeadPorts["syncBase"]) =>
    createAdvanceModule(writerPool, { startAdvance: async () => undefined, triage: null, registry, review, ...(syncBase ? { fixHeads: { syncBase } } : {}) } as unknown as AdvanceModuleDeps);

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
  const check = (f: PlannedFixture, id: string, syncBase?: FixRoundHeadPorts["syncBase"]) =>
    module(syncBase).advanceClosingCheck!({ accountId: f.t.accountId, userId: f.t.userId, workItemId: id, haltEpoch: 0 }, { headSha: HEAD, prNumber: 9, branch: "fx/41-api" });

  it("is owed once every other part is merged and something was left to a part, until a review of this head is started after the last merge", async () => {
    const { f, id } = await last();
    await testerRun(f, id, HEAD, "1 hour");
    expect(await state(f, id)).toBe("needed");
    await testerRun(f, id, HEAD);
    expect(await state(f, id)).toBe("none");
  });

  it("keeps the look on a later head while the parts stand as they did, and drops it when one merges or closes after", async () => {
    const { f, id } = await last();
    await testerRun(f, id, HEAD);
    // The head moved (main was merged in, a carried or short pass): no run of this head, and the look still counts.
    expect(await check(f, id, async () => { throw new Error("never asked"); })).toBe("none");
    await merged(f, f.kids.docs!);
    expect(await state(f, id)).toBe("needed");
  });

  it("does not take the look for code the builder wrote after it", async () => {
    const { f, id } = await last();
    await testerRun(f, id, HEAD);
    expect(await state(f, id)).toBe("none");
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4)", [randomUUID(), f.t.accountId, id, MERGED_HEAD]);
    expect(await state(f, id)).toBe("needed");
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
    expect(await card(f, id)).toBe("Not checked, so a person merges: criterion 2, left to part ui, which has merged since.");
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
    expect(await check(other.f, other.id, async () => ({ kind: "conflict" }) as never)).toBe("held");
    expect(await check(other.f, other.id)).toBe("held");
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
    expect(await card(f, id)).toBe("Not checked, so a person merges: criterion 2, left to part ui, which has merged since.");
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

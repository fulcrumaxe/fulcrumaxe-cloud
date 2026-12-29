import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { applyCheckOutcome, proposeSetupRequest } from "@fx/core/src/setup-requests/store.js";
import { PRESS_NOT_COUNTED_SENTENCE, readStartHoldSentence } from "@fx/core/src/work-items/heldStarts.js";
import { listStalledItems } from "@fx/core/src/work-items/stalled.js";
import { listReadyToMerge } from "@fx/core/src/work-items/readyToMerge.js";
import { requestSiblingAdvance } from "../src/siblingConflictWake.js";
import { reaskMergeGate } from "../src/gateReask.js";
import { releaseHeldStarts } from "../src/heldStarts.js";
import type { AdvanceStartArgs } from "../src/advance.js";

/**
 * The merge gate asked again, and the restart after a setup request's check passed, wait for the holds every automatic start waits for [pg]: real rows, the real
 * approval decision and hold reader, the real sweep. The only stand-ins are the workflow starter and the announcement.
 */
describe("held automatic starts [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let opsPool: Pool;
  const items: string[] = [];
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    // The sweep walks every account: what other files left held on the shared database is halted, so only this file's items are counted.
    await admin.query(
      `UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid()
        WHERE halted_at IS NULL AND id IN (SELECT work_item_id FROM work_item_driver_events WHERE kind = 'platform_check' AND code IN ('gate_ask_held', 'setup_restart_held', 'sibling_ask_held'))`,
    );
  });
  // A halted item's held starts are not looked at: each case counts only its own.
  afterEach(async () => {
    for (const w of items.splice(0)) await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2 WHERE id = $1", [w, randomUUID()]);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, opsPool]) await p.end();
  });

  let n = 9700;
  interface Item {
    a: SeedRefs;
    w: string;
  }

  /** An approved item whose newest gate answer is a stop that time clears. */
  async function atGate(): Promise<Item> {
    const a: SeedRefs = await seedAccount(admin, randomUUID());
    const w = randomUUID();
    items.push(w);
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', 'review_passed', $4, 'Item')", [w, a.accountId, a.repoId, n++]);
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome, created_at)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb, now() - interval '1 hour')`,
      [randomUUID(), a.accountId, w, `session:${a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: w, advance: "started" })],
    );
    await fact({ a, w }, "merge_gate", "ready_human_merges", ["ci_not_green"]);
    return { a, w };
  }
  const fact = (i: Item, kind: string, code: string, reasons: string[]) =>
    admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, dedupe_key) VALUES ($1, $2, $3, $4, $5::text[], $6, 674, $7)", [i.a.accountId, i.w, kind, code, reasons, "a".repeat(40), randomUUID()]);

  /** Makes the item a planned pull request the product launched, which no person has started. */
  async function launched(i: Item): Promise<void> {
    const parent = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', $4, 'Parent')", [parent, i.a.accountId, i.a.repoId, n++]);
    await admin.query("SET session_replication_role = replica");
    try {
      await admin.query("UPDATE work_items SET planned_pr_key = 'a', parent_id = $2, gh_number = NULL WHERE id = $1", [i.w, parent]);
    } finally {
      await admin.query("SET session_replication_role = DEFAULT");
    }
    await admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'system', 'child_launch.released', $2::jsonb)", [i.a.accountId, JSON.stringify({ child_id: i.w })]);
  }
  const dial = (i: Item, disposition: "ask" | "act", version: number) =>
    admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', $3, 'balanced', $4, $5)", [i.a.accountId, i.a.repoId, disposition, version, i.a.userId]);
  const question = async (i: Item): Promise<string> =>
    (await admin.query<{ id: string }>(
      `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
      [i.a.accountId, i.w],
    )).rows[0]!.id;
  const answer = (i: Item, id: string, option: string) => admin.query("UPDATE decision_asks SET state = 'answered', answered_option = $2, answered_by = $3, answered_at = clock_timestamp() WHERE id = $1", [id, option, i.a.userId]);
  const press = (i: Item) =>
    admin.query("INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, created_at) VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'accepted', clock_timestamp())", [randomUUID(), i.a.accountId, i.w, `session:${i.a.userId}`, `press:${"h".repeat(64)}`]);

  const started: AdvanceStartArgs[] = [];
  const reask = { startAdvance: async (x: AdvanceStartArgs) => void started.push(x), log: () => undefined };
  const starts = (i: Item) => started.filter((s) => s.workItemId === i.w).length;
  const ask = (i: Item, dequeued = false) => reaskMergeGate(writerPool, reask, { accountId: i.a.accountId, workItemId: i.w, ...(dequeued ? { dequeued } : {}) });
  const announced: string[] = [];
  const sweep = () => releaseHeldStarts({ runnerPool: writerPool, platformOpsPool: opsPool, reask, announce: (id) => void announced.push(id) });
  const card = (i: Item) => withTenant(writerPool, i.a.accountId, (c) => readStartHoldSentence(c, i.a.accountId, i.w));
  const GATE = "The merge check is not being run again by itself: ";

  describe("the merge gate asked again", () => {
    it("is not asked of an item stopped at its spending question, ever; a person's own start still goes", async () => {
      const i = await atGate();
      await answer(i, await question(i), "stop_item");
      expect(await ask(i)).toEqual({ started: false, reason: "held" });
      expect(await card(i)).toBe(`${GATE}you stopped this item at its spending question. It goes on when an owner or admin presses Check the merge.`);
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(starts(i)).toBe(0);
      await press(i);
      expect(await card(i)).toBeNull();
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(starts(i)).toBe(0);
    });

    it("D#6: the ask of a passed check keeps its run while it waits, so a hold of the check is still asked about once it may start", async () => {
      const i = await atGate();
      await launched(i);
      await fact(i, "merge_gate", "ready_human_merges", ["check_failed"]);
      await dial(i, "ask", 1);
      expect(await reaskMergeGate(writerPool, reask, { accountId: i.a.accountId, workItemId: i.w, checkRunId: randomUUID() })).toEqual({ started: false, reason: "held" });
      expect(await sweep()).toEqual({ waiting: 1 });
      await dial(i, "act", 2);
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(starts(i)).toBe(1);
    });

    it("a job that failed while the ask was held leaves it held, and it is still made once", async () => {
      const i = await atGate();
      await launched(i);
      await dial(i, "ask", 1);
      expect(await ask(i)).toEqual({ started: false, reason: "held" });
      await fact(i, "stopped", "job_failed", []);
      await dial(i, "act", 2);
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(starts(i)).toBe(1);
    });

    it("waits while the dial says ask, and is asked once when it allows again", async () => {
      const i = await atGate();
      await launched(i);
      await dial(i, "ask", 1);
      expect(await ask(i)).toEqual({ started: false, reason: "held" });
      expect(await card(i)).toContain(`${GATE}your settings no longer allow this pull request to be started for you.`);
      expect(await sweep()).toEqual({ waiting: 1 });
      expect(starts(i)).toBe(0);
      await dial(i, "act", 2);
      expect(await card(i)).toBeNull();
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(starts(i)).toBe(1);
    });

    it("waits while a spending question is open, a queue removal included, and is asked once after the raise", async () => {
      const i = await atGate();
      await fact(i, "merge_dequeued", "merge_conflict", ["actor_app"]);
      const id = await question(i);
      expect(await ask(i, true)).toEqual({ started: false, reason: "held" });
      expect(await card(i)).toBe(`${GATE}a spending question about it is not answered yet. It goes on by itself once you raise the limit.`);
      expect(await sweep()).toEqual({ waiting: 1 });
      await answer(i, id, "raise_limit");
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(starts(i)).toBe(1);
    });

    it("is dropped when the gate answered again before the hold lifted", async () => {
      const i = await atGate();
      const id = await question(i);
      await ask(i);
      await fact(i, "merge_gate", "ready_human_merges", ["merge_conflict"]);
      await answer(i, id, "raise_limit");
      expect(await card(i)).toBeNull();
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(starts(i)).toBe(0);
    });

    it("leaves the item on the stalled list as it was", async () => {
      const i = await atGate();
      // Seen between the raise and the sweep's pass, when the held fact is the newest one written.
      const id = await question(i);
      await ask(i);
      await answer(i, id, "raise_limit");
      const listed = await listStalledItems({ pool: writerPool, principal: { accountId: i.a.accountId, userId: i.a.userId } }, { limit: 10 });
      expect(listed.items.filter((x) => x.workItemId === i.w).map((x) => x.code)).toEqual(["gate_not_ready"]);
    });
  });

  /** A question as the worker raises it (the limit it was asked under, and the figure its button offers), and a later change of that limit on the card or in settings. */
  const limited = async (i: Item) => {
    const envelope = randomUUID();
    const version = (usd: number, no: number) =>
      admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, $3, 'item', $4, $5, $6)", [envelope, i.a.accountId, i.a.repoId, usd, no, i.a.userId]);
    await version(5, 1);
    await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [i.w, envelope]);
    const ask = async () => {
      const id = (await admin.query<{ id: string }>(
        `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
         VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise the limit to $8.00"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
        [i.a.accountId, i.w],
      )).rows[0]!.id;
      await admin.query("INSERT INTO envelope_pause_asks (account_id, work_item_id, envelope_id, envelope_version, ask_id) VALUES ($1, $2, $3, (SELECT max(version) FROM approval_envelopes WHERE id = $3), $4)", [i.a.accountId, i.w, envelope, id]);
      return id;
    };
    return { version, ask };
  };
  it("a person's raise past the figure asked is the answer: what waited goes on once", async () => {
    const i = await atGate();
    const l = await limited(i);
    await l.ask();
    expect(await ask(i)).toEqual({ started: false, reason: "held" });
    await l.version(7.99, 2);
    expect(await sweep(), "too small").toEqual({ waiting: 1 });
    await l.version(8, 3);
    expect(await card(i)).toBeNull();
    expect(await sweep()).toEqual({ waiting: 0 });
    expect(starts(i)).toBe(1);
  });

  it("a raise from before the question, or one lowered again, answers nothing; a stop given after the raise wins", async () => {
    const i = await atGate();
    const l = await limited(i);
    await l.version(9, 2);
    const id = await l.ask();
    expect(await ask(i)).toEqual({ started: false, reason: "held" });
    expect(await sweep()).toEqual({ waiting: 1 });
    await l.version(10, 3);
    await l.version(6, 4);
    expect(await sweep()).toEqual({ waiting: 1 });
    await l.version(10, 5);
    await answer(i, id, "stop_item");
    expect(await sweep()).toEqual({ waiting: 0 });
    expect(starts(i)).toBe(0);
    expect(await card(i)).toContain("you stopped this item");
  });

  it("a stop the gate itself recorded is asked again once, when the question is answered with a raise", async () => {
    const i = await atGate();
    await fact(i, "merge_gate", "ready_human_merges", ["held_spend_question_open"]);
    const id = await question(i);
    const seq = (await admin.query<{ seq: string }>("SELECT seq::text FROM work_item_driver_events WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1", [i.w])).rows[0]!.seq;
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'platform_check', 'gate_ask_held', $3)", [i.a.accountId, i.w, `held:${seq}`]);
    expect(await sweep()).toEqual({ waiting: 1 });
    await answer(i, id, "raise_limit");
    expect(await sweep()).toEqual({ waiting: 0 });
    expect(await sweep()).toEqual({ waiting: 0 });
    expect(starts(i)).toBe(1);
  });

  it("the merge wake after a sibling merged waits for an open question, and is made once after the raise", async () => {
    const i = await atGate();
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'review_started', 'x', $3)", [i.a.accountId, i.w, randomUUID()]);
    await admin.query("UPDATE run_action_requests SET finished_at = now() WHERE target_id = $1", [i.w]);
    const id = await question(i);
    const wake = () => requestSiblingAdvance(writerPool, reask, { accountId: i.a.accountId, workItemId: i.w, prNumber: 674, merged: { repoFullName: "acme/web", prNumber: 9 } });
    expect(await wake()).toEqual({ started: false, reason: "spend_question_open" });
    expect(await card(i)).toContain(GATE);
    expect(await sweep()).toEqual({ waiting: 1 });
    await answer(i, id, "raise_limit");
    expect(await sweep()).toEqual({ waiting: 0 });
    expect(await sweep()).toEqual({ waiting: 0 });
    expect(starts(i)).toBe(1);
  });

  it("a press while a request nobody pressed for is open is not counted, and the card says so until that request ends", async () => {
    const i = await atGate();
    await answer(i, await question(i), "stop_item");
    expect(await card(i)).toBeNull();
    await admin.query("INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, created_at) VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'accepted', clock_timestamp())", [randomUUID(), i.a.accountId, i.w, `session:${i.a.userId}`, "h".repeat(64)]);
    expect(await card(i)).toBe(PRESS_NOT_COUNTED_SENTENCE);
    await admin.query("UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE target_id = $1 AND state = 'accepted'", [i.w]);
    expect(await card(i)).toBeNull();
    // A person's own open request is theirs: nothing to say.
    await press(i);
    expect(await card(i)).toBeNull();
  });

  it("the merge-ready list leaves out an item a person stopped", async () => {
    const i = await atGate();
    await fact(i, "merge_gate", "ready_human_merges", ["auto_merge_not_allowed"]);
    const listed = async () => (await listReadyToMerge({ pool: writerPool, principal: { accountId: i.a.accountId, userId: i.a.userId } }, { limit: 10 })).items.map((x) => x.workItemId);
    expect(await listed()).toContain(i.w);
    await answer(i, await question(i), "stop_item");
    expect(await listed()).not.toContain(i.w);
  });

  describe("the restart after a setup request's check passed", () => {
    const pass = async (i: Item) => {
      const inTenant = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(writerPool, i.a.accountId, i.a.userId, undefined, fn);
      const request = await inTenant((c) => proposeSetupRequest(c, { userId: i.a.userId, repoId: i.a.repoId, workItemId: i.w, kind: "env_var", target: "cloud-staging", envName: "STRIPE_KEY", reason: "needed for the build", check: "env_var_present" }));
      return inTenant((c) => applyCheckOutcome(c, { id: request.id, outcome: { pass: true } }));
    };
    const filed = async (i: Item) => (await admin.query("SELECT id FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item' AND state = 'accepted'", [i.w])).rows.map((r) => r.id as string);

    it("waits while the dial says ask, and is filed once when it allows again", async () => {
      const i = await atGate();
      await launched(i);
      await dial(i, "ask", 1);
      expect(await pass(i)).toMatchObject({ result: "resolved", advance: null });
      expect(await filed(i)).toEqual([]);
      expect(await card(i)).toContain("The work is not being started again by itself: your settings no longer allow this pull request to be started for you.");
      expect(await sweep()).toEqual({ waiting: 1 });
      expect(await filed(i)).toEqual([]);
      await dial(i, "act", 2);
      await sweep();
      await sweep();
      const ids = await filed(i);
      expect(ids).toHaveLength(1);
      expect(announced).toContain(ids[0]);
      // Marked as not a person's press, as a restart filed at once is.
      expect((await admin.query("SELECT 1 FROM audit_log WHERE action = 'run_action.automatic' AND payload->>'action_id' = $1", [ids[0]])).rows).toHaveLength(1);
      expect(await card(i)).toBeNull();
    });

    it("waits while a spending question is open, and is filed once after the raise", async () => {
      const i = await atGate();
      const id = await question(i);
      expect(await pass(i)).toMatchObject({ advance: null });
      expect(await sweep()).toEqual({ waiting: 1 });
      expect(await filed(i)).toEqual([]);
      await answer(i, id, "raise_limit");
      await sweep();
      await sweep();
      expect(await filed(i)).toHaveLength(1);
    });

    it("ends, and says so, when the person who asked can no longer start work here", async () => {
      const i = await atGate();
      await launched(i);
      await dial(i, "ask", 1);
      await pass(i);
      const spare = randomUUID();
      await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [spare, `${spare}@example.test`]);
      await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')", [i.a.accountId, spare]);
      await admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [i.a.accountId, i.a.userId]);
      await dial(i, "act", 2);
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(await sweep()).toEqual({ waiting: 0 });
      expect(await filed(i)).toEqual([]);
      expect(await card(i)).toBe("The work was not started again by itself: the person who asked for the setup step can no longer start work here. An owner or admin starts it from this card.");
    });

    it("is filed at once for an item a person started", async () => {
      const i = await atGate();
      await dial(i, "ask", 1);
      expect((await pass(i) as { advance: unknown }).advance).not.toBeNull();
      expect(await card(i)).toBeNull();
    });

    it("is not filed on top of a person's own start", async () => {
      const i = await atGate();
      await launched(i);
      await dial(i, "ask", 1);
      await pass(i);
      await press(i);
      await dial(i, "act", 2);
      await sweep();
      expect(await filed(i)).toHaveLength(1);
      expect(announced).not.toContain((await filed(i))[0]);
    });
  });
});

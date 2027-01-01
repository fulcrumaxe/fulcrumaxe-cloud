import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createGateReask, findGateReaskCandidates, findMissedGateAsks, reaskMergeGate, sweepMissedGateAsks, GATE_REASK_CODE } from "../src/gateReask.js";
import type { AdvanceStartArgs } from "../src/advance.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { PARKED_STAGE_REGISTRY } from "@fx/pipeline";

/**
 * The merge gate asks itself again [pg]: real rows, the real driver-event store, the real approval decision (`stageApprovalGate`) and the real candidate query. The
 * only stand-in is the workflow starter, which records what it was asked to start. The cases are the states an item can be in when the event arrives.
 */
describe("the merge gate re-ask [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });

  const HEAD = "a".repeat(40);
  const CODE_REPO = "Acme/widgets-public";
  let n = 9100;

  /** An item at Review passed whose newest gate answer is `reasons`, approved by the account's owner, with a public pull request (#501) recorded for it. */
  async function atGate(o: { reasons?: string[]; code?: string; stage?: string; halted?: boolean; paired?: boolean; noGate?: boolean } = {}) {
    const a: SeedRefs = await seedAccount(admin, randomUUID());
    const w = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', $4, $5)", [w, a.accountId, a.repoId, o.stage ?? "review_passed", n++]);
    if (o.halted) await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2 WHERE id = $1", [w, randomUUID()]);
    const approval = randomUUID();
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
      [approval, a.accountId, w, `session:${a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: w, advance: "started" })],
    );
    if (o.noGate !== true) await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', $3, $4::text[], $5, 674, $6)", [a.accountId, w, o.code ?? "ready_human_merges", o.reasons ?? ["public_pr_not_open", "auto_merge_not_allowed"], HEAD, randomUUID()]);
    if (o.paired !== false) {
      await admin.query(
        `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) VALUES ($1, $2, $3, $4, $5, $6, $7, 501, 'https://github.com/Acme/widgets-public/pull/501', 'pr_opened')`,
        [a.accountId, w, a.repoId, CODE_REPO, "d".repeat(64), "b".repeat(40), "c".repeat(40)],
      );
    }
    return { a, w, approval };
  }

  const ask = (started: AdvanceStartArgs[], w: string, accountId: string, fail = false) =>
    reaskMergeGate(writerPool, { startAdvance: async (args) => (fail ? Promise.reject(new Error("workflow service down")) : void started.push(args)), log: () => undefined }, { accountId, workItemId: w });
  const claims = async (w: string) => Number((await admin.query("SELECT count(*) AS n FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'stage_waiting' AND code = $2", [w, GATE_REASK_CODE])).rows[0].n);
  const wake = { repoFullName: "acme/widgets-public", prNumbers: [501], headSha: null as string | null };

  it("the public pull request opened (it was not open when the gate ran): the workflow starts once, as the approver, on the approval the item has", async () => {
    const { a, w, approval } = await atGate({ reasons: ["pr_draft", "public_pr_not_open", "auto_merge_not_allowed"] });
    expect(await findGateReaskCandidates(writerPool, { accountId: a.accountId, repoId: a.repoId }, wake)).toEqual([w]);
    const started: AdvanceStartArgs[] = [];
    expect(await ask(started, w, a.accountId)).toEqual({ started: true });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ accountId: a.accountId, userId: a.userId, workItemId: w, actionId: approval, haltEpoch: 0 });
    expect(await claims(w)).toBe(1);
  });

  it("the checks turned green (ci_not_green): a head match finds the item too, with no pull request number in the event", async () => {
    const { a, w } = await atGate({ reasons: ["ci_not_green"] });
    expect(await findGateReaskCandidates(writerPool, { accountId: a.accountId, repoId: a.repoId }, { repoFullName: CODE_REPO, prNumbers: [], headSha: "b".repeat(40) })).toEqual([w]);
    const started: AdvanceStartArgs[] = [];
    expect((await ask(started, w, a.accountId)).started).toBe(true);
  });

  it("a runner check that did not run is asked again when a check turns green; one that failed is not", async () => {
    for (const reasons of [["check_not_run"], ["ci_not_green", "check_not_run"]]) {
      const { a, w } = await atGate({ reasons });
      expect((await ask([], w, a.accountId)).started, reasons.join()).toBe(true);
    }
    for (const reasons of [["check_failed"], ["ci_not_green", "check_failed"], ["check_failed_old_runner"]]) {
      const { a, w } = await atGate({ reasons });
      expect(await ask([], w, a.accountId), reasons.join()).toMatchObject({ started: false, reason: "not_transient" });
    }
  });

  it("D#6: a passed check-only run asks again for any hold of the check, and still not beside another stop", async () => {
    const passed = (w: string, accountId: string, checkRunId = "run-1") => reaskMergeGate(writerPool, { startAdvance: async () => undefined, log: () => undefined }, { accountId, workItemId: w, checkRunId });
    for (const reasons of [["check_failed"], ["check_failed_old_runner"], ["check_not_run"]]) {
      const { a, w } = await atGate({ reasons });
      expect((await passed(w, a.accountId)).started, reasons.join()).toBe(true);
      expect((await passed(w, a.accountId)).started, "the same run twice").toBe(false);
      // The gate answered the same again, so no new answer was recorded: a later passed run still asks.
      expect((await passed(w, a.accountId, "run-2")).started, "a second pass").toBe(true);
    }
    const mixed = await atGate({ reasons: ["check_failed", "changes_requested"] });
    expect(await passed(mixed.w, mixed.a.accountId)).toMatchObject({ started: false, reason: "not_transient" });
  });

  it("asking for a commit's status write has its own claim: it starts each time it is asked, and leaves the answer's own ask for a later green check", async () => {
    const { a, w } = await atGate({ reasons: ["check_not_run"] });
    const started: AdvanceStartArgs[] = [];
    const write = (key: string) => reaskMergeGate(writerPool, { startAdvance: async (args) => void started.push(args), log: () => undefined }, { accountId: a.accountId, workItemId: w, status: key });
    expect((await write("held:status:x:0")).started).toBe(true);
    expect((await write("held:status:x:1")).started).toBe(true);
    expect(await write("held:status:x:1")).toEqual({ started: false, reason: "already_asked" });
    expect((await ask(started, w, a.accountId)).started).toBe(true);
    expect(started).toHaveLength(3);
  });

  it("D#483 S5-j2a2: an unreadable migration-order check is a transient answer: the event that follows asks the gate again; with another stop beside it, it does not", async () => {
    const { a, w } = await atGate({ reasons: ["ordered_resource_unreadable"] });
    const started: AdvanceStartArgs[] = [];
    expect((await ask(started, w, a.accountId)).started).toBe(true);
    const mixed = await atGate({ reasons: ["ordered_resource_unreadable", "head_sha_malformed"] });
    expect(await ask([], mixed.w, mixed.a.accountId)).toMatchObject({ started: false, reason: "not_transient" });
  });

  it("a replay, a second event and two deliveries at once start one workflow: the claim belongs to the gate answer, not the delivery", async () => {
    const { a, w } = await atGate();
    const started: AdvanceStartArgs[] = [];
    const results = await Promise.all([ask(started, w, a.accountId), ask(started, w, a.accountId)]);
    expect(results.filter((r) => r.started)).toHaveLength(1);
    expect(await ask(started, w, a.accountId)).toEqual({ started: false, reason: "already_asked" });
    expect(started).toHaveLength(1);
    expect(await claims(w)).toBe(1);
  });

  it("a gate answer written after the re-ask is a new answer: the next event asks again, once", async () => {
    const { a, w } = await atGate({ reasons: ["ci_not_green"] });
    const started: AdvanceStartArgs[] = [];
    await ask(started, w, a.accountId);
    // The workflow ran and the checks were still running: the gate wrote a fresh answer.
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', ARRAY['ci_not_green'], $3, 674, $4)", [a.accountId, w, HEAD, randomUUID()]);
    expect((await ask(started, w, a.accountId)).started).toBe(true);
    expect(started).toHaveLength(2);
    expect((await ask(started, w, a.accountId)).started).toBe(false);
  });

  describe("the backstop asks about an answer no event will ask about again", () => {
    /** One driver fact written `ago`: the table stamps its own clock, so the stamp's trigger is set aside for this one insert. */
    async function aged(ago: string, item: { a: SeedRefs; w: string }, kind: string, code: string, reasons: string[]) {
      await admin.query("SET session_replication_role = replica");
      try {
        await admin.query(
          "INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, dedupe_key, created_at) VALUES ($1, $2, $3, $4, $5::text[], $6, 674, $7, now() - $8::interval)",
          [item.a.accountId, item.w, kind, code, reasons, HEAD, randomUUID(), ago],
        );
      } finally {
        await admin.query("SET session_replication_role = DEFAULT");
      }
    }
    /** As `atGate`, with the gate's one answer written `ago`. */
    async function waited(ago: string, o: Parameters<typeof atGate>[0] = {}) {
      const item = await atGate({ ...o, noGate: true });
      await aged(ago, item, "merge_gate", "ready_human_merges", o.reasons ?? ["public_pr_not_open"]);
      return item;
    }
    const sweep = async (started: AdvanceStartArgs[], items: Array<{ a: SeedRefs; w: string }>) => {
      const targets: Array<{ accountId: string; workItemId: string }> = [];
      for (const { a } of items) {
        targets.push(...(await withTenant(writerPool, a.accountId, (c) => findMissedGateAsks(c, a.accountId))).map((workItemId) => ({ accountId: a.accountId, workItemId })));
      }
      return sweepMissedGateAsks(writerPool, { startAdvance: async (args) => void started.push(args), log: () => undefined }, targets);
    };
    const untouched = async (items: Array<{ a: SeedRefs; w: string }>, what: string) => {
      const started: AdvanceStartArgs[] = [];
      expect(await sweep(started, items), what).toBe(0);
      expect(started, what).toEqual([]);
      for (const { w } of items) expect(await claims(w), what).toBe(0);
    };

    it("the pull request opened and nobody heard, or passes are missing for the head: one workflow, once per answer", async () => {
      for (const reasons of [["public_pr_not_open", "auto_merge_not_allowed"], ["missing_run_code_reviewer", "missing_run_security_reviewer"]]) {
        const item = await waited("2 hours", { reasons });
        const started: AdvanceStartArgs[] = [];
        expect(await sweep(started, [item]), reasons.join()).toBe(1);
        expect(started[0]).toMatchObject({ workItemId: item.w, actionId: item.approval });
        expect(await sweep(started, [item])).toBe(0);
        expect(started).toHaveLength(1);
      }
    });

    it("a delivery still asks where passes are missing for nobody: only the backstop does that", async () => {
      const item = await waited("2 hours", { reasons: ["missing_run_code_reviewer"] });
      expect(await ask([], item.w, item.a.accountId)).toMatchObject({ started: false, reason: "not_transient" });
    });

    it("the backstop's ask does not use up the ask a later green check needs", async () => {
      const item = await waited("2 hours", { reasons: ["ci_not_green"] });
      const started: AdvanceStartArgs[] = [];
      expect(await sweep(started, [item])).toBe(1);
      expect((await ask(started, item.w, item.a.accountId)).started).toBe(true);
    });

    it("an item a person stopped is untouched: halted, and held at Needs a person for their press, also should the halt be gone", async () => {
      await untouched([await waited("2 hours", { halted: true })], "halted at review passed");
      for (const halted of [true, false]) {
        const item = await waited("2 hours", { halted });
        const stop = randomUUID();
        await admin.query(
          `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
           VALUES ($1, $2, 'cancel_work_item', $3, $4, 'session', $5, 'done', now(), '{}'::jsonb)`,
          [stop, item.a.accountId, item.w, `session:${item.a.userId}`, "s".repeat(64)],
        );
        await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'needs_human', now(), 'control_plane', $3)", [item.a.accountId, item.w, `run-action:${stop}`]);
        await admin.query("UPDATE work_items SET stage = 'needs_human' WHERE id = $1", [item.w]);
        await untouched([item], `held by the stop, halted ${halted}`);
        expect(await ask([], item.w, item.a.accountId), "and no delivery either").toMatchObject({ started: false });
      }
    });

    it("an item on hold by a label, or taken out of the queue by a person, is untouched", async () => {
      await untouched([await waited("2 hours", { reasons: ["label_hold"] })], "label");
      await untouched([await waited("2 hours", { reasons: ["ci_not_green", "removed_from_merge_queue_by_you"] })], "removed");
      // Removed after the answer was given: nothing in the answer's own reasons says so.
      const since = await waited("2 hours");
      await aged("1 hour", since, "merge_dequeued", "manual", ["actor_you"]);
      await untouched([since], "removed since the answer");
    });

    it("an item held at an open spending question is untouched, and nothing is recorded that would start it later", async () => {
      const item = await waited("2 hours");
      await admin.query(
        `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
         VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag')`,
        [item.a.accountId, item.w],
      );
      const before = (await admin.query("SELECT count(*)::int AS n FROM work_item_driver_events WHERE work_item_id = $1", [item.w])).rows[0];
      await untouched([item], "spend question");
      expect((await admin.query("SELECT count(*)::int AS n FROM work_item_driver_events WHERE work_item_id = $1", [item.w])).rows[0]).toEqual(before);
    });

    it("an item whose person asked for a change that still stands is untouched", async () => {
      const item = await waited("2 hours");
      const correction = randomUUID();
      await admin.query("INSERT INTO work_item_corrections (id, account_id, work_item_id, kind, origin, body, status, created_by, decided_by, decided_at, decided_via, content_hash) VALUES ($1, $2, $3, 'run_note', 'person', 'not like this', 'accepted', $4, $4, now(), 'workspace', encode(sha256(convert_to('not like this', 'UTF8')), 'hex'))", [correction, item.a.accountId, item.w, item.a.userId]);
      await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source_ref, at, source, reviewer) VALUES ($1, $2, 'review_passed', 'changes_requested', $3, now(), 'control_plane', 'code')", [item.a.accountId, item.w, `request_changes:${correction}`]);
      await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [item.w]);
      await untouched([item], "change requested");
    });

    it("an item that used up its review rounds after that answer is untouched", async () => {
      const item = await waited("2 hours");
      await aged("1 hour", item, "stopped", "review_rounds_used", []);
      await untouched([item], "rounds used");
    });

    it("an answer eight days old is a person's to press; one from a few minutes ago, or with a run still going, is left alone", async () => {
      await untouched([await waited("8 days")], "old");
      await untouched([await waited("5 minutes")], "fresh");
      const busy = await waited("2 hours");
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, status, runtime) VALUES ($1, $2, $3, 'code-reviewer', 'running', 'production')", [randomUUID(), busy.a.accountId, busy.w]);
      // Not even listed: the start's own approval check would refuse it too, so this holds the scan itself to it.
      expect(await withTenant(writerPool, busy.a.accountId, (c) => findMissedGateAsks(c, busy.a.accountId))).toEqual([]);
      await untouched([busy], "live run");
    });

    it("two passes at once start one workflow", async () => {
      const item = await waited("2 hours");
      const started: AdvanceStartArgs[] = [];
      const [first, second] = await Promise.all([sweep(started, [item]), sweep(started, [item])]);
      expect(first + second).toBe(1);
      expect(started).toHaveLength(1);
      expect(await claims(item.w)).toBe(1);
    });

    it("one pass starts a few at most; the next takes the rest", async () => {
      const items = [];
      for (let i = 0; i < 7; i++) items.push(await waited("2 hours"));
      const started: AdvanceStartArgs[] = [];
      expect(await sweep(started, items)).toBe(5);
      expect(await sweep(started, items)).toBe(2);
      expect(new Set(started.map((s) => s.workItemId)).size).toBe(7);
    });
  });

  it("the acceptance tester's `unverifiable` is a transient answer (CI turning all green covers it): a check finishing asks again, alone or beside ci_not_green; beside any other stop it does not", async () => {
    for (const reasons of [["verdict_not_pass_acceptance_tester"], ["ci_not_green", "verdict_not_pass_acceptance_tester"]]) {
      const { a, w } = await atGate({ reasons });
      expect((await ask([], w, a.accountId)).started, reasons.join()).toBe(true);
    }
    for (const reasons of [["verdict_not_pass_acceptance_tester", "merge_conflict"], ["verdict_not_pass_acceptance_tester", "verdict_not_pass_code_reviewer"]]) {
      const { a, w } = await atGate({ reasons });
      expect(await ask([], w, a.accountId), reasons.join()).toMatchObject({ started: false, reason: "not_transient" });
    }
  });

  describe("a refused update of the public pull request has just been sent", () => {
    const NEW_HEAD = "e".repeat(40);
    /** The three reasons the gate gave when the public pull request did not hold the reviewed change. */
    const SEEN = ["auto_merge_not_allowed", "public_head_not_reviewed", "overlap_unreviewed"];
    const published = (started: AdvanceStartArgs[], w: string, accountId: string) =>
      reaskMergeGate(writerPool, { startAdvance: async (args) => void started.push(args), log: () => undefined }, { accountId, workItemId: w, publishedHead: NEW_HEAD });
    const fact = (accountId: string, w: string, kind: string, code: string | null) =>
      admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, $3, $4, $5, 674, $6)", [accountId, w, kind, code, HEAD, randomUUID()]);

    it("the gate is asked once for the pushed head; a check finishing on that head asks again by itself", async () => {
      const { a, w } = await atGate({ reasons: SEEN });
      const started: AdvanceStartArgs[] = [];
      // What the send itself writes after the gate answered: the refusal, then the platform's merge of the main branch.
      await fact(a.accountId, w, "escalated", "republish_failed");
      await fact(a.accountId, w, "pr_head_pushed", "observed");
      expect(await published(started, w, a.accountId)).toEqual({ started: true });
      expect(await published(started, w, a.accountId)).toEqual({ started: false, reason: "already_asked" });
      expect(started).toHaveLength(1);
      // GitHub's checks on the new head are still running, so that ask ends ci_not_green; their delivery asks again with nobody pressing.
      await admin.query("UPDATE plane_pushes SET head_sha = $2 WHERE work_item_id = $1", [w, NEW_HEAD]);
      await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', ARRAY['ci_not_green', 'auto_merge_not_allowed'], $3, 674, $4)", [a.accountId, w, "f".repeat(40), randomUUID()]);
      const facade = createGateReask(writerPool, { startAdvance: async (args) => void started.push(args), log: () => undefined });
      expect(await facade.wakeMergeGate({ accountId: a.accountId, repoId: a.repoId, wake: { repoFullName: CODE_REPO, prNumbers: [], headSha: NEW_HEAD } })).toBe(1);
      expect(started.map((s) => s.workItemId)).toEqual([w, w]);
    });

    it("at PR open, where the push brought the item back, it is asked without an answer of the gate; another stop after the gate's answer still holds it", async () => {
      const back = await atGate({ reasons: ["merge_conflict"], stage: "pr_opened" });
      const started: AdvanceStartArgs[] = [];
      expect(await published(started, back.w, back.a.accountId)).toEqual({ started: true });
      const other = await atGate({ reasons: SEEN });
      await fact(other.a.accountId, other.w, "escalated", "ci_wait_timeout");
      expect(await published(started, other.w, other.a.accountId)).toEqual({ started: false, reason: "moved_on" });
      expect(started).toHaveLength(1);
    });

    it("a failed job after the gate's answer is not a stop: the gate is still asked", async () => {
      const { a, w } = await atGate({ reasons: SEEN });
      await fact(a.accountId, w, "stopped", "job_failed");
      expect(await published([], w, a.accountId)).toEqual({ started: true });
    });

    it("a stop the push cannot clear asks nothing", async () => {
      for (const reasons of [[...SEEN, "changes_requested"], [...SEEN, "verdict_not_pass_code_reviewer"], ["merge_conflict"], ["auto_merge_not_allowed"]]) {
        const { a, w } = await atGate({ reasons });
        const started: AdvanceStartArgs[] = [];
        expect((await published(started, w, a.accountId)).started, reasons.join()).toBe(false);
        expect(started).toEqual([]);
      }
      for (const over of [{ stage: "needs_human" }, { halted: true }]) {
        const { a, w } = await atGate({ reasons: SEEN, ...over });
        expect((await published([], w, a.accountId)).started, JSON.stringify(over)).toBe(false);
      }
    });
  });

  it("a stop that is not transient is never re-asked: only a person's merge setting is left, or something that still blocks", async () => {
    for (const reasons of [["auto_merge_not_allowed"], ["human_merge_only"], ["head_sha_malformed"], ["ci_not_green", "merge_conflict"], ["ci_not_green", "no_branch_protection"], ["a_code_nobody_has_heard_of"]]) {
      const { a, w } = await atGate({ reasons });
      const started: AdvanceStartArgs[] = [];
      expect((await ask(started, w, a.accountId)).started, reasons.join()).toBe(false);
      expect(started).toEqual([]);
      expect(await claims(w)).toBe(0);
    }
  });

  it("an item no longer at the merge gate starts nothing: another newest answer, another stage, halted, a moved head, a review underway, no approval, a live run", async () => {
    const cases: Array<[string, Awaited<ReturnType<typeof atGate>>]> = [
      ["merged", await atGate({ code: "merged" })],
      ["merge_delegated", await atGate({ code: "merge_delegated", reasons: [] })],
      ["stage", await atGate({ stage: "pr_opened" })],
      ["halted", await atGate({ halted: true })],
    ];
    const moved = await atGate();
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'pr_head_pushed', $3, 501, $4)", [moved.a.accountId, moved.w, "e".repeat(40), randomUUID()]);
    cases.push(["head_moved", moved]);
    const reviewing = await atGate();
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, reasons, head_sha, dedupe_key) VALUES ($1, $2, 'review_started', ARRAY['code_reviewer'], $3, $4)", [reviewing.a.accountId, reviewing.w, HEAD, randomUUID()]);
    cases.push(["review_started", reviewing]);
    const noApproval = await atGate();
    await admin.query("DELETE FROM run_action_requests WHERE target_id = $1", [noApproval.w]);
    cases.push(["no_approval", noApproval]);
    const live = await atGate();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'code-reviewer', 'production', 'running')", [randomUUID(), live.a.accountId, live.w]);
    cases.push(["run_live", live]);
    for (const [name, c] of cases) {
      const started: AdvanceStartArgs[] = [];
      expect((await ask(started, c.w, c.a.accountId)).started, name).toBe(false);
      expect(started, name).toEqual([]);
      expect(await claims(c.w), name).toBe(0);
    }
    // Only the stage and halt cases are also kept out of the candidate list; the rest are decided by the re-ask itself.
    expect(await findGateReaskCandidates(writerPool, { accountId: cases[2]![1].a.accountId, repoId: cases[2]![1].a.repoId }, wake)).toEqual([]);
    expect(await findGateReaskCandidates(writerPool, { accountId: cases[3]![1].a.accountId, repoId: cases[3]![1].a.repoId }, wake)).toEqual([]);
  });

  it("an approved proposal: the approval sits on the retired card this item replaced (the supersede record), and the re-ask starts the advance on it; a card the record does not tie to this item, or only a forged `superseded:<item>` history row, is not counted", async () => {
    // The approval request sits on a closed card. `replacedBy` is the item the supersede record names (null: no record); `ref` is the history row's free-text mark.
    const approvalOnClosedCard = async (c: Awaited<ReturnType<typeof atGate>>, ref: string, replacedBy: string | null) => {
      const card = randomUUID();
      await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'closed', $4)", [card, c.a.accountId, c.a.repoId, n++]);
      await admin.query("UPDATE run_action_requests SET target_id = $2 WHERE target_id = $1", [c.w, card]);
      await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'triaged', 'closed', now(), 'control_plane', $3)", [c.a.accountId, card, ref]);
      if (replacedBy !== null) await admin.query("INSERT INTO work_item_supersedes (account_id, old_work_item_id, root_work_item_id) VALUES ($1, $2, $3)", [c.a.accountId, card, replacedBy]);
    };
    const none = async (c: Awaited<ReturnType<typeof atGate>>) => {
      const started: AdvanceStartArgs[] = [];
      expect(await ask(started, c.w, c.a.accountId)).toEqual({ started: false, reason: "no_approval" });
      expect(started).toEqual([]);
      expect(await claims(c.w)).toBe(0);
    };

    const origin = await atGate({ reasons: ["ci_not_green"] });
    await approvalOnClosedCard(origin, `superseded:${origin.w}`, origin.w);
    const started: AdvanceStartArgs[] = [];
    expect(await ask(started, origin.w, origin.a.accountId)).toEqual({ started: true });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ accountId: origin.a.accountId, userId: origin.a.userId, workItemId: origin.w, actionId: origin.approval });
    expect(await claims(origin.w)).toBe(1);

    // The same approval on a closed card that another item replaced is nobody's approval of this item.
    const unrelated = await atGate({ reasons: ["ci_not_green"] });
    const another = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'spec_ready', $4)", [another, unrelated.a.accountId, unrelated.a.repoId, n++]);
    await approvalOnClosedCard(unrelated, `superseded:${another}`, another);
    await none(unrelated);

    // A history row alone proves nothing: the app can write that text, and only the retire step writes the record.
    const forged = await atGate({ reasons: ["ci_not_green"] });
    await approvalOnClosedCard(forged, `superseded:${forged.w}`, null);
    await none(forged);
  });

  it("another repository's pull request of the same number, and another account's item, are not candidates", async () => {
    const { a, w } = await atGate();
    const other = await atGate();
    expect(await findGateReaskCandidates(writerPool, { accountId: a.accountId, repoId: a.repoId }, { ...wake, repoFullName: "acme/someone-elses" })).toEqual([]);
    expect(await findGateReaskCandidates(writerPool, { accountId: a.accountId, repoId: a.repoId }, wake)).toEqual([w]);
    expect(await findGateReaskCandidates(writerPool, { accountId: other.a.accountId, repoId: other.a.repoId }, wake)).toEqual([other.w]);
  });

  it("an unpaired repository: a finished check of the pull request the gate answered for finds the item", async () => {
    const { a, w } = await atGate({ paired: false, reasons: ["ci_not_green"] });
    expect(await findGateReaskCandidates(writerPool, { accountId: a.accountId, repoId: a.repoId }, { repoFullName: "acme/widgets", prNumbers: [674], headSha: null })).toEqual([w]);
    // The same number on a different repository of the account is not this item's pull request.
    expect(await findGateReaskCandidates(writerPool, { accountId: a.accountId, repoId: randomUUID() }, { repoFullName: "acme/other", prNumbers: [674], headSha: null })).toEqual([]);
  });

  it("the worker's wake finds the item from a delivery's facts and asks it once; the same delivery again asks nothing", async () => {
    const { a, w } = await atGate({ reasons: ["public_pr_not_open"] });
    const started: AdvanceStartArgs[] = [];
    const facade = createGateReask(writerPool, { startAdvance: async (args) => void started.push(args), log: () => undefined });
    const input = { accountId: a.accountId, repoId: a.repoId, wake };
    expect(await facade.wakeMergeGate(input)).toBe(1);
    expect(await facade.wakeMergeGate(input)).toBe(0);
    expect(started.map((s) => s.workItemId)).toEqual([w]);
  });

  it("the workflow service being down leaves the claim (a wait nothing refreshes, shown as stalled) and never throws into the delivery", async () => {
    const { a, w } = await atGate();
    const started: AdvanceStartArgs[] = [];
    expect(await ask(started, w, a.accountId, true)).toEqual({ started: false, reason: "start_failed" });
    expect(await claims(w)).toBe(1);
    expect(await ask(started, w, a.accountId)).toEqual({ started: false, reason: "already_asked" });
  });

  it("D#598 P3c (C25): a child stopped for retarget_failed is not re-filed by the gate's automatic re-ask or listed by the parked-stage sweep: only a person's Check the merge ends that stop", async () => {
    const { a, w } = await atGate({ paired: false, reasons: ["ci_not_green"] });
    // What the queue left behind: the entry stopped, and the workflow's own `stopped` fact recorded after the last gate answer.
    await admin.query(
      `INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, depends_on_pr_number, approved_at, state, reason)
       VALUES ($1, $2, $3, 674, $4, 640, now(), 'stopped', 'retarget_failed')`,
      [a.accountId, a.repoId, w, HEAD],
    );
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'stopped', 'retarget_failed', $3, 674, $4)", [a.accountId, w, HEAD, `stop:${randomUUID()}`]);
    const started: AdvanceStartArgs[] = [];
    expect(await ask(started, w, a.accountId)).toEqual({ started: false, reason: "moved_on" });
    expect(started).toEqual([]);
    const review = PARKED_STAGE_REGISTRY.review!;
    // The lister takes at most eight pauses a call; the review entry has more, so it is listed in chunks as the sweep does.
    const listed: string[] = [];
    for (let at = 0; at < review.pauses.length; at += 8) {
      const part = await writerPool.query<{ work_item_id: string }>("SELECT work_item_id FROM work_item_list_parked_stage($1, $2::text[], $3::text[], 0, 100)", [review.stage, [...review.itemStages], review.pauses.slice(at, at + 8)]);
      listed.push(...part.rows.map((r) => r.work_item_id));
    }
    expect(listed).not.toContain(w);
    const entry = (await admin.query("SELECT state, reason FROM merge_queue_entries WHERE work_item_id = $1", [w])).rows[0];
    expect(entry).toEqual({ state: "stopped", reason: "retarget_failed" });
  });

  // D#519 MQ4-e1-b (C12-e1b-1, C6-e1-3): GitHub's merge queue took a paired item's public pull request out.
  describe("a removal from GitHub's merge queue", () => {
    const dequeue = (a: SeedRefs, w: string, o: { code?: string; reasons?: string[] } = {}) =>
      admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_dequeued', $3, $4::text[], $5, 501, $6)", [a.accountId, w, o.code ?? "merge_conflict", o.reasons ?? ["actor_app"], HEAD, `dequeued:${randomUUID()}`]);
    const askDequeued = (started: AdvanceStartArgs[], w: string, accountId: string) =>
      reaskMergeGate(writerPool, { startAdvance: async (args) => void started.push(args), log: () => undefined }, { accountId, workItemId: w, dequeued: true });

    it("the queue's own removal starts the item's workflow once, as the approver, without the gate answer being transient; nothing is enqueued or merged by the wake", async () => {
      // The newest gate answer is the one the enqueue left: not a transient stop, so the ordinary re-ask would not start it.
      const { a, w, approval } = await atGate({ reasons: ["human_merge_only"] });
      await dequeue(a, w);
      const started: AdvanceStartArgs[] = [];
      expect((await ask(started, w, a.accountId)).started).toBe(false);
      expect(await askDequeued(started, w, a.accountId)).toEqual({ started: true });
      expect(started).toEqual([expect.objectContaining({ accountId: a.accountId, userId: a.userId, workItemId: w, actionId: approval })]);
      expect(await askDequeued(started, w, a.accountId)).toEqual({ started: false, reason: "already_asked" });
      expect(started).toHaveLength(1);
      expect((await admin.query("SELECT kind FROM work_item_driver_events WHERE work_item_id = $1 AND kind IN ('merge_enqueued', 'merged_by_gate')", [w])).rows).toEqual([]);
      // A second removal is a second fact and asks again, once.
      await dequeue(a, w);
      expect((await askDequeued(started, w, a.accountId)).started).toBe(true);
    });

    it("a person's removal, a success, a removal the item has moved on from, and a head that was queued again start nothing", async () => {
      const person = await atGate();
      await dequeue(person.a, person.w, { code: "manual", reasons: ["actor_user"] });
      const merged = await atGate();
      await dequeue(merged.a, merged.w, { code: "merge" });
      const moved = await atGate();
      await dequeue(moved.a, moved.w);
      await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'pr_head_pushed', 'observed', $3, 674, $4)", [moved.a.accountId, moved.w, HEAD, `p:${randomUUID()}`]);
      const requeued = await atGate();
      await dequeue(requeued.a, requeued.w);
      await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_enqueued', 'queue', $3, 501, $4)", [requeued.a.accountId, requeued.w, HEAD, `e:${randomUUID()}`]);
      const never = await atGate();
      const started: AdvanceStartArgs[] = [];
      expect(await askDequeued(started, person.w, person.a.accountId)).toEqual({ started: false, reason: "not_a_conflict_removal" });
      expect(await askDequeued(started, merged.w, merged.a.accountId)).toEqual({ started: false, reason: "not_a_conflict_removal" });
      expect(await askDequeued(started, moved.w, moved.a.accountId)).toEqual({ started: false, reason: "moved_on" });
      expect(await askDequeued(started, requeued.w, requeued.a.accountId)).toEqual({ started: false, reason: "moved_on" });
      expect(await askDequeued(started, never.w, never.a.accountId)).toEqual({ started: false, reason: "not_a_conflict_removal" });
      expect(started).toEqual([]);
    });

    it("the wake reaches the item through its public pull request, and the facade passes the flag on", async () => {
      const { a, w } = await atGate({ reasons: ["human_merge_only"] });
      await dequeue(a, w);
      const started: AdvanceStartArgs[] = [];
      const facade = createGateReask(writerPool, { startAdvance: async (args) => void started.push(args), log: () => undefined });
      expect(await facade.wakeMergeGate({ accountId: a.accountId, repoId: a.repoId, wake: { ...wake, dequeued: true } })).toBe(1);
      expect(started.map((s) => s.workItemId)).toEqual([w]);
      // The same delivery without the flag is the ordinary wake: the gate answer is not transient, so nothing starts.
      const plain = await atGate({ reasons: ["human_merge_only"] });
      await dequeue(plain.a, plain.w);
      expect(await facade.wakeMergeGate({ accountId: plain.a.accountId, repoId: plain.a.repoId, wake })).toBe(0);
    });
  });
});

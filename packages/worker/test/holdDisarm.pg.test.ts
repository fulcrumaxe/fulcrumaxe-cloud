import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { createGitHubMergeGatePort, mergeQueue, type GitHubHttp, type GitHubHttpRequest } from "@fx/pipeline";
import { operatorVerdict, readOperatorFacts } from "@fx/core/src/work-items/operatorActions.js";
import { QUEUE_AGAIN_ACTION, writeQueueAudit } from "@fx/core/src/work-items/queueIntent.js";
import { DISABLE_AUTO_MERGE_DOCUMENT, MERGE_ARM_READ_DOCUMENT } from "@fx/github";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "@fx/github";
import { listHeadRemovals, recordDriverEvent, SEEN_IN_QUEUE_REASON, TAKE_BACK_ASK_KEY,type DriverEventInput } from "@fx/core/src/work-items/driverEvents.js";
import { readPersonRemovalHold } from "@fx/core/src/work-items/queueRemovalHold.js";
import { readMergeQueueState } from "@fx/core/src/work-items/mergeReadiness.js";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { MERGE_HOLD_SENTENCE, readMergeHoldSentence } from "@fx/core/src/work-items/mergeHold.js";
import { disarmHeld, heldArms, type OpenDisarmGitHub, HELD_ARMS_PAGE } from "../src/holdDisarm.js";
import { createRunActionFacade } from "../src/runActions.js";
import { buildWorker } from "../src/compositionRoot.js";
import { releaseHeldStarts } from "../src/heldStarts.js";
import { reaskMergeGate } from "../src/gateReask.js";
import { GATE_ASK_HELD, readStartHoldSentence, recordHeldStart } from "@fx/core/src/work-items/heldStarts.js";
import type { AdvanceStartArgs } from "../src/advance.js";

/** [pg] A hold saved after a merge was armed: what is taken back from GitHub, whose it is, and what is recorded. The rows are real; GitHub is a fake behind the real port. */
const HEAD = "a".repeat(40);
const PR = 7;
const ENTRY = "MQE_ours";

type Actor = { __typename: string; login?: string; id?: string } | null;
type Gh = { open: boolean; merged: boolean; auto: boolean; entry: string | null; calls: string[]; targets: string[]; down: boolean; entryBy: Actor; autoBy: Actor; botUnread: boolean; take: "ok" | "refused" | "lost" | "under_way" | "merged_meanwhile" | "not_queued"; during?: () => Promise<unknown>; autoLost?: boolean; labels?: string[]; ownLabels?: string[]; pullDown?: boolean };
const BOT = { __typename: "Bot", id: "BOT_ours1234", login: "fx-app" };
const SOMEONE = { __typename: "User", login: "dana" };

describe("taking back an armed merge after a hold [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let item: string;
  let gh: Gh;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool]) await p.end();
  });
  beforeEach(async () => {
    a = await seedAccount(admin, randomUUID());
    item = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'issue', 'internal', 'review_passed', 12)", [item, a.accountId, a.repoId]);
    gh = { open: true, merged: false, auto: false, entry: ENTRY, calls: [], targets: [], down: false, entryBy: BOT, autoBy: SOMEONE, botUnread: false, take: "ok" };
  });

  const http: GitHubHttp = {
    async request(req: GitHubHttpRequest) {
      if (gh.down) throw new Error("down");
      if (req.path === "/graphql") {
        const { query } = req.body as { query: string };
        if (query === MERGE_ARM_READ_DOCUMENT) {
          gh.calls.push("read");
          return { status: 200, body: { data: { repository: { pullRequest: { id: "PR_1", state: gh.merged ? "MERGED" : gh.open ? "OPEN" : "CLOSED", merged: gh.merged, headRefOid: HEAD, autoMergeRequest: gh.auto ? { enabledBy: gh.autoBy } : null, mergeQueueEntry: gh.entry === null ? null : { id: gh.entry, enqueuer: gh.entryBy } } } } } };
        }
        if (query === DISABLE_AUTO_MERGE_DOCUMENT) {
          gh.calls.push("disable");
          if (gh.take === "refused") return { status: 200, body: { errors: [{ type: "FORBIDDEN", message: "no" }] } };
          gh.auto = false;
          if (gh.take === "lost" || gh.autoLost === true) throw new Error("lost");
          return { status: 200, body: { data: { disablePullRequestAutoMerge: { clientMutationId: null } } } };
        }
        if (query === DEQUEUE_PULL_REQUEST_DOCUMENT) {
          gh.calls.push("dequeue");
          if (gh.take === "refused") return { status: 200, body: { errors: [{ type: "FORBIDDEN", message: "no" }] } };
          // GitHub does not document these words: the code reads none of them beyond "not in the queue".
          if (gh.take === "under_way") return { status: 200, body: { errors: [{ type: "UNPROCESSABLE", message: "This pull request is being merged and cannot be removed" }] } };
          if (gh.take === "merged_meanwhile") {
            gh.merged = true;
            gh.open = false;
            return { status: 200, body: { errors: [{ type: "UNPROCESSABLE", message: "Pull request is not in the merge queue" }] } };
          }
          await gh.during?.();
          if (gh.take === "not_queued" || gh.entry === null) return { status: 200, body: { errors: [{ type: "UNPROCESSABLE", message: "Pull request is not in the merge queue" }] } };
          const entry = gh.entry;
          gh.entry = null;
          if (gh.take === "lost") throw new Error("lost");
          return { status: 200, body: { data: { dequeuePullRequest: { mergeQueueEntry: entry === null ? null : { id: entry } } } } };
        }
        throw new Error("unexpected document");
      }
      gh.calls.push("get");
      if (gh.pullDown === true) throw new Error("down");
      return { status: 200, body: { node_id: "PR_1", number: PR, state: "open", merged: gh.merged, draft: false, mergeable: true, mergeable_state: "clean", auto_merge: null, labels: ((req.path.startsWith("/repos/acme/widgets/") ? gh.ownLabels : undefined) ?? gh.labels ?? []).map((name) => ({ name })), head: { sha: HEAD }, base: { ref: "main", repo: { default_branch: "main", private: true } }, user: { login: "fx-app[bot]" } } };
    },
  };
  const openGitHub: OpenDisarmGitHub = async (_pool, target) => {
    const repo = target.code ?? { owner: "acme", name: "widgets" };
    gh.targets.push(`${repo.owner}/${repo.name}`);
    const port = createGitHubMergeGatePort({
      http,
      resolveRepo: async () => repo,
      markReadyForHumanMerge: async () => undefined,
      mergeMethod: "squash",
      queueDocuments: { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT, armRead: MERGE_ARM_READ_DOCUMENT, disableAutoMerge: DISABLE_AUTO_MERGE_DOCUMENT },
    });
    return Object.assign(port, {
      appBot: async () => {
        if (gh.botUnread) throw new Error("unreadable");
        return { id: BOT.id, login: BOT.login };
      },
    });
  };
  const disarm = (over: { dialOff?: boolean; checkHeld?: boolean } = {}) => disarmHeld({ pool: writerPool, openGitHub }, { accountId: a.accountId, workItemId: item, ...over });

  const fact = (e: Partial<DriverEventInput> & Pick<DriverEventInput, "kind" | "dedupeKey">) => withTenant(writerPool, a.accountId, (c) => recordDriverEvent(c, a.accountId, { workItemId: item, headSha: HEAD, prNumber: PR, ...e }));
  const armed = (over: Partial<DriverEventInput> = {}) => fact({ kind: "merge_enqueued", dedupeKey: `enqueued:${HEAD}`, code: "queue", queueEntryId: ENTRY, ...over });
  const stop = () => admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = halt_epoch + 1 WHERE id = $1", [item, randomUUID()]);
  const stage = (s: string) => admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [item, s]);
  const recorded = async () => (await admin.query("SELECT kind, code FROM work_item_driver_events WHERE work_item_id = $1 AND kind IN ('merge_dequeued', 'platform_check') AND code IS DISTINCT FROM 'spec_judged' ORDER BY seq", [item])).rows.map((r) => `${r.kind}:${r.code}`);
  const TAKEN = ["platform_check:take_back_asked", "merge_dequeued:platform_hold"];
  const LEFT = ["platform_check:person_arm_left"];

  const question = async (): Promise<string> =>
    (
      await admin.query<{ id: string }>(
        `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
         VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
        [a.accountId, item],
      )
    ).rows[0]!.id;
  const answer = (id: string, option: string) => admin.query("UPDATE decision_asks SET state = 'answered', answered_option = $2, answered_by = $3, answered_at = clock_timestamp() WHERE id = $1", [id, option, a.userId]);
  /** The merge gate answered, a person approved the item earlier, and auto-merge is on: what the gate is asked again from. */
  const approvedAtGate = async () => {
    await admin.query("UPDATE repos SET settings = '{\"autoMerge\": true}'::jsonb WHERE id = $1", [a.repoId]);
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome, created_at)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb, now() - interval '1 hour')`,
      [randomUUID(), a.accountId, item, `session:${a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: item, advance: "started" })],
    );
    await fact({ kind: "merge_gate", dedupeKey: "gate", code: "merge_enqueued" });
  };
  const removals = () => withTenant(appPool, a.accountId, (c) => listHeadRemovals(c, a.accountId, item, HEAD, PR));
  const personHold = () => withTenant(appPool, a.accountId, (c) => readPersonRemovalHold(c, a.accountId, item, HEAD));
  const queueState = () =>withTenant(appPool, a.accountId, (c) => readMergeQueueState(c, a.accountId, item));
  const startHold = () => withTenant(appPool, a.accountId, (c) => readStartHoldSentence(c, a.accountId, item));
  /** What the Queue again button does: the table's answer from the stored facts, then the press's audit row. */
  const pressQueueAgain = () =>
    withTenant(appPool, a.accountId, a.userId, async (c) => {
      expect(operatorVerdict("queue_again", (await readOperatorFacts(c, item, "owner"))!)).toEqual({ ok: true });
      await writeQueueAudit(c, QUEUE_AGAIN_ACTION, { workItemId: item, prNumber: PR, headSha: HEAD });
    });
  const releases = async () => {
    const started: AdvanceStartArgs[] = [];
    await releaseHeldStarts({ runnerPool: writerPool, platformOpsPool: opsPool, reask: { startAdvance: async (x) => void started.push(x), log: () => undefined } });
    return started.filter((s) => s.workItemId === item).length;
  };

  it.each([
    ["answered stop", async () => answer(await question(), "stop_item")],
    ["open", async () => void (await question())],
  ])("a spending question %s takes our entry back, once, and the card says so", async (_l, land) => {
    await approvedAtGate();
    await armed();
    expect(await disarm()).toBe("no_hold");
    expect(await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).toEqual([]);
    await land();
    expect((await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).map((x) => x.workItemId)).toEqual([item]);
    expect(await disarm()).toBe("taken_back");
    expect(gh.entry).toBeNull();
    expect(await recorded()).toEqual(["platform_check:gate_ask_held", "merge_dequeued:platform_hold"]);
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBackForStart);
    expect(await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).toEqual([]);
  });

  it("once the limit is raised the gate is asked once, though GitHub reported our own take-back as a removal", async () => {
    await approvedAtGate();
    await armed();
    const id = await question();
    await disarm();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "unspecified", reasons: ["actor_app"] });
    expect(await releases()).toBe(0);
    await answer(id, "raise_limit");
    expect(await releases()).toBe(1);
    expect(await releases()).toBe(0);
  });

  // The take-back's answer and GitHub's removal delivery are each something the platform may never see: the gate is asked once in every order.
  const orders = ["never", "before the release", "after the release"] as const;
  it.each([
    ...(["auto_merge", "queue"] as const).flatMap((kind) => orders.flatMap((delivery) => (["received", "lost"] as const).map((reply) => [kind, delivery, reply] as const))),
  ])("%s taken back, removal delivery %s, answer %s: one gate start once the hold is gone", async (kind, delivery, reply) => {
    await approvedAtGate();
    if (kind === "queue") await armed();
    else {
      await armed({ code: "auto_merge", queueEntryId: undefined });
      gh.entry = null;
      gh.auto = true;
      gh.autoBy = BOT;
    }
    const woken: AdvanceStartArgs[] = [];
    const deliver = () => fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] }).then(() => reaskMergeGate(writerPool, { startAdvance: async (x) => void woken.push(x), log: () => undefined }, { accountId: a.accountId, workItemId: item, dequeued: true }));
    const id = await question();
    gh.take = reply === "lost" ? "lost" : "ok";
    await disarm();
    gh.take = "ok";
    if (reply === "lost") expect(await disarm()).toBe("nothing_armed");
    if (delivery === "before the release") await deliver();
    expect((await releases()) + woken.length).toBe(0);
    expect(await startHold()).toContain("The merge check is not being run again by itself");
    await answer(id, "raise_limit");
    let started = await releases();
    if (delivery === "after the release") await deliver();
    started += (await releases()) + woken.length;
    expect(started).toBe(1);
    expect(await startHold()).toBeNull();
  });

  it("the hold back again before the start: nothing, then one once it is gone; a hold the gate itself meets after the release is asked once more", async () => {
    await approvedAtGate();
    await armed();
    const first = await question();
    gh.take = "lost";
    await disarm();
    await answer(first, "raise_limit");
    const second = await question();
    expect(await releases()).toBe(0);
    await answer(second, "raise_limit");
    expect(await releases()).toBe(1);
    // The workflow that start began meets a new question at the gate, which records its own answer and what it owes.
    const third = await question();
    await fact({ kind: "merge_gate", dedupeKey: "gate:2", code: "ready_human_merges", reasons: ["held_spend_question_open"] });
    await withTenant(writerPool, a.accountId, (c) => recordHeldStart(c, a.accountId, { workItemId: item, code: GATE_ASK_HELD, dedupeKey: "held:gate2" }));
    expect(await releases()).toBe(0);
    await answer(third, "raise_limit");
    expect(await releases()).toBe(1);
    expect(await releases()).toBe(0);
  });

  // A lost reply leaves no record that the take-back happened: the removal is read as a person's and a press ends it.
  it.each([
    ["manual", "actor_user"],
    ["manual", "actor_app"],
    ["unspecified", "actor_app"],
    ["unspecified", "actor_user"],
    ["roll_back", "actor_app"],
  ])("answer lost, removal reported as %s by %s: it holds until a press, the card says so, one gate start", async (code, actor) => {
    await approvedAtGate();
    await armed();
    const id = await question();
    gh.take = "lost";
    await disarm();
    gh.take = "ok";
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code, reasons: [actor] });
    const by = actor === "actor_user" ? "person" : "unknown";
    expect(await removals()).toEqual([{ reasons: [actor] }]);
    expect(await personHold()).toBe(by);
    expect(await queueState()).toMatchObject({ state: "removed", removed_by: by });
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
    expect(await startHold()).toContain("The merge check is not being run again by itself");
    await disarm();
    expect(await startHold()).not.toBeNull();
    await answer(id, "raise_limit");
    expect(await releases()).toBe(1);
    // Lifting the hold does not end it.
    expect(await personHold()).toBe(by);
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
  });

  it("a take-back GitHub refused discounts nothing: a person's removal afterwards is theirs, and so is a second removal after a lost answer", async () => {
    await approvedAtGate();
    await armed();
    await question();
    gh.take = "refused";
    await disarm();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] });
    expect(await removals()).toEqual([{ reasons: ["actor_user"] }]);
    expect(await queueState()).toMatchObject({ state: "removed", removed_by: "person" });
    // We know we did not take it out, so nothing says we could not tell.
    expect(await card()).not.toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:2", code: "unspecified", reasons: ["actor_app"] });
    expect(await removals()).toHaveLength(2);
  });

  // Every order in which the card says "Press Queue again": the press is offered and it ends the hold.
  it.each((["lost", "not_queued"] as const).flatMap((take) => (["before", "after"] as const).map((when) => [take, when] as const)))(
    "take-back %s, a person's removal reported %s the answer: Queue again is offered and works",
    async (take, when) => {
      await approvedAtGate();
      await armed();
      const id = await question();
      gh.take = take;
      const report = () => fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] });
      if (when === "before") gh.during = report;
      await disarm();
      if (when === "after") await report();
      await answer(id, "raise_limit");
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
      await pressQueueAgain();
      expect(await personHold()).toBeNull();
      expect(await card()).not.toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
    },
  );

  it("the Remove button's removal is never ours, though our dequeue was answered", async () => {
    await approvedAtGate();
    await armed();
    await question();
    await disarm();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_you"] });
    expect(await personHold()).toBe("you");
    expect(await queueState()).toMatchObject({ state: "removed", removed_by: "you" });
  });

  // One answer excuses one removal, also where no report of a new enqueue ever came.
  it.each(
    (["before", "after"] as const).flatMap((when) => [["actor_user", "manual", "person", when] as const, ["actor_app", "unspecified", "unknown", when] as const]),
  )("a second removal (%s, %s) after an answered dequeue is a person's (%s), first report %s the answer", async (actor, code, by, when) => {
    await approvedAtGate();
    await armed();
    const id = await question();
    const first = () => fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] });
    if (when === "before") gh.during = first;
    await disarm();
    if (when === "after") await first();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:2", code, reasons: [actor] });
    expect(await removals()).toEqual([{ reasons: [actor] }]);
    expect(await personHold()).toBe(by);
    expect(await queueState()).toMatchObject({ state: "removed", removed_by: by });
    await answer(id, "raise_limit");
    // We did take it out the first time, so the card does not say we could not confirm it. A person's removal is named, with the button that ends it.
    expect(await card()).not.toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
    expect(await card()).toBe(by === "person" ? MERGE_HOLD_SENTENCE.removedByPerson : MERGE_HOLD_SENTENCE.takenBackForStart);
    await pressQueueAgain();
    expect(await personHold()).toBeNull();
  });

  // GitHub's report can be applied before our own answer is recorded, with the queue's entry settled from it.
  it.each([
    ["manual", "actor_user", 0, false],
    ["unspecified", "actor_app", 1, false],
    ["unspecified", "actor_app", 1, true],
  ] as const)("report (%s, %s) before the answer, %i earlier removal(s), a failed first attempt %s: the item does not go to a person", async (code, actor, earlier, failedFirst) => {
    await approvedAtGate();
    await armed();
    if (earlier === 1) {
      await fact({ kind: "merge_dequeued", dedupeKey: "delivery:0", code: "ci_failure", reasons: ["actor_app"] });
      await armed({ dedupeKey: `enqueued:${HEAD}:r1` });
    }
    await admin.query("INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, approved_at, state) VALUES ($1, $2, $3, $4, $5, now(), 'queued')", [a.accountId, a.repoId, item, PR, HEAD]);
    await question();
    if (failedFirst) {
      gh.take = "under_way";
      await disarm();
      gh.take = "ok";
    }
    gh.during = async () => {
      await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code, reasons: [actor] });
      const payload = { action: "dequeued", number: PR, reason: code, pull_request: { number: PR, head: { sha: HEAD } } };
      await withTenant(writerPool, a.accountId, (c) => mergeQueue.applyQueueEvent(c, { accountId: a.accountId, repoId: a.repoId, eventName: "pull_request", payload }));
    };
    expect(await disarm()).toBe("taken_back");
    expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [item])).rows[0].stage).toBe("review_passed");
    expect((await admin.query("SELECT state FROM merge_queue_entries WHERE work_item_id = $1", [item])).rows[0].state).toBe("queued");
  });

  it("no removal after a lost answer is discounted", async () => {
    await approvedAtGate();
    await armed();
    await question();
    gh.take = "lost";
    await disarm();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_app"] });
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:2", code: "ci_failure", reasons: ["actor_app"] });
    expect(await removals()).toEqual([{ reasons: ["actor_app"] }, { reasons: ["actor_app"] }]);
    expect(await personHold()).toBe("unknown");
  });

  it.each(["lost", "refused", "not_queued"] as const)("after a take-back answered %s, a removal GitHub gives its own reason for is the queue's and holds nothing", async (take) => {
    await approvedAtGate();
    await armed();
    await question();
    gh.take = take;
    await disarm();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "ci_failure", reasons: ["actor_app"] });
    expect(await personHold()).toBeNull();
    expect(await removals()).toEqual([{ reasons: ["actor_app"] }]);
    expect(await card()).not.toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
  });

  it("a person removes the entry before our dequeue gets there: the answer 'not in the queue' makes nothing ours", async () => {
    await approvedAtGate();
    await armed();
    const id = await question();
    gh.during = async () => {
      gh.entry = null;
      await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] });
    };
    await disarm();
    expect(await personHold()).toBe("person");
    expect(await queueState()).toMatchObject({ state: "removed", removed_by: "person" });
    await answer(id, "raise_limit");
    expect(await personHold()).toBe("person");
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.removedUnconfirmed);
  });

  it.each(["before", "after"] as const)("an answered dequeue needs no press, with GitHub's report %s the answer", async (when) => {
    await approvedAtGate();
    await armed();
    const id = await question();
    const report = () => fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] });
    if (when === "before") gh.during = report;
    expect(await disarm()).toBe("taken_back");
    if (when === "after") await report();
    expect(await personHold()).toBeNull();
    expect(await removals()).toEqual([]);
    await answer(id, "raise_limit");
    expect(await releases()).toBe(1);
  });

  it("a dequeue answered on the second try needs no press either, with the report before the answer", async () => {
    await approvedAtGate();
    await armed();
    await question();
    gh.take = "under_way";
    await disarm();
    gh.take = "ok";
    gh.during = () => fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] });
    expect(await disarm()).toBe("taken_back");
    expect(await personHold()).toBeNull();
  });

  /** What a process leaves that dies right after it asked: the record of the ask, and nothing about an answer. */
  const askedThenDied = async () => {
    const seq = (await admin.query("SELECT seq::text AS seq FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued'", [item])).rows[0].seq;
    await fact({ kind: "platform_check", code: "gate_ask_held", dedupeKey: `${TAKE_BACK_ASK_KEY}${seq}` });
  };
  const asks = async () => (await admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'gate_ask_held'", [item])).rows.length;

  it("a person's removal after an attempt that died stays theirs when the next attempt succeeds", async () => {
    await approvedAtGate();
    await armed();
    await question();
    await askedThenDied();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:person", code: "manual", reasons: ["actor_user"] });
    // In the queue again with nothing telling us, then taken back.
    expect(await disarm()).toBe("taken_back");
    expect(await asks()).toBe(2);
    expect(await personHold()).toBe("person");
  });

  it("an attempt that died and is repeated, with no removal between, is one ask", async () => {
    await approvedAtGate();
    await armed();
    await question();
    await askedThenDied();
    expect(await disarm()).toBe("taken_back");
    expect(await asks()).toBe(1);
  });

  it("a later take-back that succeeds does not lift a removal from between the two", async () => {
    await approvedAtGate();
    await armed();
    await question();
    gh.take = "under_way";
    await disarm();
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:person", code: "manual", reasons: ["actor_user"] });
    // In the queue again with nothing telling us, then taken back.
    gh.take = "ok";
    expect(await disarm()).toBe("taken_back");
    expect(await personHold()).toBe("person");
  });

  it("an answered dequeue is ours though auto-merge could not be switched off", async () => {
    await approvedAtGate();
    await armed();
    await question();
    gh.auto = true;
    gh.autoBy = BOT;
    gh.autoLost = true;
    gh.during = () => fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "manual", reasons: ["actor_user"] });
    expect(await disarm()).toBe("could_not");
    expect(await personHold()).toBeNull();
  });

  it.each(["stopped", "question"] as const)("the same auto-merge arm taken back twice (%s hold asks) records a new ask for the gate", async (how) => {
    await approvedAtGate();
    await armed({ code: "auto_merge", queueEntryId: undefined });
    gh.entry = null;
    gh.auto = true;
    gh.autoBy = BOT;
    const asked = async () => (await admin.query("SELECT dedupe_key FROM work_item_driver_events WHERE work_item_id = $1 AND code IN ('gate_ask_held', 'take_back_asked') ORDER BY seq", [item])).rows.length;
    if (how === "stopped") await stop();
    else await question();
    expect(await disarm()).toBe("taken_back");
    gh.auto = true;
    expect(await disarm()).toBe("taken_back");
    expect(await asked()).toBe(2);
  });

  it("an entry someone removed with no take-back of ours owes the gate nothing", async () => {
    await approvedAtGate();
    await armed();
    gh.entry = null;
    const id = await question();
    expect(await disarm()).toBe("nothing_armed");
    await answer(id, "raise_limit");
    expect(await releases()).toBe(0);
  });

  it("the dial asking first takes back a piece the product launched", async () => {
    await approvedAtGate();
    await armed();
    const parent = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', 99, 'Parent')", [parent, a.accountId, a.repoId]);
    await admin.query("SET session_replication_role = replica");
    try {
      await admin.query("UPDATE work_items SET planned_pr_key = 'a', parent_id = $2, gh_number = NULL WHERE id = $1", [item, parent]);
    } finally {
      await admin.query("SET session_replication_role = DEFAULT");
    }
    await admin.query("DELETE FROM run_action_requests WHERE target_id = $1", [item]);
    await admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'system', 'child_launch.released', $2::jsonb)", [a.accountId, JSON.stringify({ child_id: item })]);
    await admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', 'ask', 'balanced', 1, $3)", [a.accountId, a.repoId, a.userId]);
    expect(await disarm()).toBe("taken_back");
  });

  it("a person's own entry is left for an answered stop, and a person's start since an open question keeps ours", async () => {
    await approvedAtGate();
    await armed();
    gh.entryBy = SOMEONE;
    gh.entry = "MQE_theirs";
    await answer(await question(), "stop_item");
    expect(await disarm()).toBe("person_arm_left");
    expect(gh.entry).toBe("MQE_theirs");
    await admin.query("INSERT INTO audit_log (account_id, actor, action, payload, created_at) VALUES ($1, $2, 'run_action.requested', $3::jsonb, clock_timestamp())", [a.accountId, `session:${a.userId}`, JSON.stringify({ kind: "advance_work_item", target_id: item, action_id: randomUUID() })]);
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, created_at)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', 'h', 'done', clock_timestamp(), clock_timestamp())`,
      [randomUUID(), a.accountId, item, `session:${a.userId}`],
    );
    gh.calls.length = 0;
    expect(await disarm()).toBe("no_hold");
    expect(gh.calls).toEqual([]);
  });

  it("reads the newest arm by its number, also where the next number has one digit more", async () => {
    await admin.query("SELECT setval(pg_get_serial_sequence('work_item_driver_events', 'seq'), power(10, length(nextval(pg_get_serial_sequence('work_item_driver_events', 'seq'))::text))::bigint - 2)");
    await armed({ queueEntryId: "MQE_older" });
    await armed({ dedupeKey: `enqueued:${HEAD}:r1` });
    gh.entryBy = SOMEONE;
    await stop();
    expect(await disarm()).toBe("taken_back");
  });

  it("Stop takes our queue entry out, records it once, and uses up no queue retry", async () => {
    await armed();
    await stop();
    expect(await disarm()).toBe("taken_back");
    expect(gh.entry).toBeNull();
    expect(await recorded()).toEqual(TAKEN);
    // GitHub reports the take-back as a removal of its own; neither counts as the queue failing the change.
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "unspecified", reasons: ["actor_app"] });
    await withTenant(appPool, a.accountId, async (c) => {
      expect(await listHeadRemovals(c, a.accountId, item, HEAD, PR)).toEqual([]);
      expect(await listHeadRemovals(c, a.accountId, item, HEAD, PR, { all: true })).toHaveLength(2);
    });
    expect(await disarm()).toBe("nothing_armed");
    expect(await recorded()).toEqual([...TAKEN, "merge_dequeued:unspecified"]);
  });

  it("an item taken back no longer reads as waiting in the queue, and a later removal of a new enqueue still counts", async () => {
    await armed();
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', 'merge_enqueued', $3, $4, 'gate')", [a.accountId, item, HEAD, PR]);
    await stage("changes_requested");
    await disarm();
    await withTenant(appPool, a.accountId, async (c) => expect(await readMergeQueueState(c, a.accountId, item)).toBeNull());
    await armed({ dedupeKey: `enqueued:${HEAD}:r1` });
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:2", code: "unspecified", reasons: ["actor_app"] });
    await withTenant(appPool, a.accountId, async (c) => expect(await listHeadRemovals(c, a.accountId, item, HEAD, PR)).toHaveLength(1));
  });

  it.each(["changes_requested", "closed", "discussing", "needs_human"])("an item sent to %s has our entry taken back", async (s) => {
    await armed();
    await stage(s);
    expect(await disarm()).toBe("taken_back");
    expect(await recorded()).toEqual(TAKEN);
  });

  it("auto-merge turned off takes back what we armed, and only then", async () => {
    await armed();
    expect(await disarm()).toBe("no_hold");
    expect(gh.calls).toEqual([]);
    expect(await disarm({ dialOff: true })).toBe("taken_back");
  });

  it.each([
    ["nothing recorded", async () => undefined],
    ["another entry than the one we recorded", async () => void (await armed({ queueEntryId: "MQE_other" }))],
    ["an entry only read back from GitHub's queue", async () => void (await armed({ reasons: [SEEN_IN_QUEUE_REASON] }))],
  ])("a person's own entry (%s) is left under a stage hold, said once, and taken back by Stop", async (_l, record) => {
    await record();
    gh.entryBy = SOMEONE;
    await fact({ kind: "merge_gate", dedupeKey: "gate", code: "hold" });
    await stage("changes_requested");
    expect(await disarm()).toBe("person_arm_left");
    expect(await disarm()).toBe("person_arm_left");
    expect(gh.entry).toBe(ENTRY);
    expect(await recorded()).toEqual(LEFT);
    await stop();
    expect(await disarm()).toBe("taken_back");
    expect(gh.entry).toBeNull();
  });

  it("a person's auto-merge is left beside our entry, which is taken", async () => {
    await armed();
    gh.auto = true;
    await stage("changes_requested");
    expect(await disarm()).toBe("taken_back");
    expect({ auto: gh.auto, entry: gh.entry }).toEqual({ auto: true, entry: null });
    expect(await recorded()).toEqual([...TAKEN, ...LEFT]);
  });

  it("Stop switches a person's auto-merge off", async () => {
    gh.entry = null;
    gh.auto = true;
    await fact({ kind: "merge_gate", dedupeKey: "gate", code: "hold" });
    await stop();
    expect(await disarm()).toBe("taken_back");
    expect(gh.auto).toBe(false);
  });

  it("nothing to do costs at most one read", async () => {
    gh.entry = null;
    await armed();
    await stop();
    expect(await disarm()).toBe("nothing_armed");
    expect(gh.calls).toEqual(["read"]);
    expect(await recorded()).toEqual(["platform_check:hold_nothing_armed"]);
  });

  it("an item with no pull request costs no read", async () => {
    await stop();
    expect(await disarm()).toBe("nothing_armed");
    expect(gh.calls).toEqual([]);
  });

  it("a merge that already happened is left alone and nothing is recorded", async () => {
    await armed();
    gh.merged = true;
    await stop();
    expect(await disarm()).toBe("merge_won");
    expect(await recorded()).toEqual(["platform_check:hold_merged"]);
  });

  it("a paired item is taken out of the public pull request's repository", async () => {
    await armed();
    await admin.query("INSERT INTO plane_pushes (id, account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url) VALUES ($1, $2, $3, $4, 'acme/widgets-public', repeat('a', 64), 'pr_opened', $5, $5, 826, 'https://github.com/acme/widgets-public/pull/826')", [randomUUID(), a.accountId, item, a.repoId, HEAD]);
    await stop();
    expect(await disarm()).toBe("taken_back");
    expect(gh.targets).toEqual(["acme/widgets-public"]);
  });

  it("a paired item: a label on its own (private) pull request alone takes the public one's arm back", async () => {
    await armed();
    await admin.query("INSERT INTO plane_pushes (id, account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url) VALUES ($1, $2, $3, $4, 'acme/widgets-public', repeat('a', 64), 'pr_opened', $5, $5, 826, 'https://github.com/acme/widgets-public/pull/826')", [randomUUID(), a.accountId, item, a.repoId, HEAD]);
    gh.labels = [];
    gh.ownLabels = ["wip"];
    expect(await disarmHeld({ pool: writerPool, openGitHub }, { accountId: a.accountId, workItemId: item, label: "set" })).toBe("taken_back");
    expect(gh.targets).toEqual(["acme/widgets-public", "acme/widgets"]);
  });

  it("a GitHub that cannot be reached leaves the hold in place and records nothing", async () => {
    await armed();
    await stop();
    gh.down = true;
    expect(await disarm()).toBe("could_not");
    expect(await recorded()).toEqual(["platform_check:hold_retrying"]);
    expect((await admin.query("SELECT halted_at FROM work_items WHERE id = $1", [item])).rows[0].halted_at).not.toBeNull();
  });

  it("a repository on the person's machine is not reached: the arm we recorded could not be taken back", async () => {
    await armed();
    await stop();
    expect(await disarmHeld({ pool: writerPool, openGitHub: async () => null }, { accountId: a.accountId, workItemId: item })).toBe("could_not");
  });

  describe("what the sweep looks at", () => {
    const found = async () => (await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).map((r) => ({ item: r.workItemId, dialOff: r.dialOff }));
    const autoMerge = (on: boolean) => admin.query("UPDATE repos SET settings = jsonb_set(COALESCE(settings, '{}'), '{autoMerge}', $2::jsonb) WHERE id = $1", [a.repoId, String(on)]);

    it("an armed item only while something holds it, and no more once taken back", async () => {
      await autoMerge(true);
      await armed();
      expect(await found()).toEqual([]);
      await stage("changes_requested");
      expect(await found()).toEqual([{ item, dialOff: false }]);
      await disarm();
      expect(await found()).toEqual([]);
    });

    it("a held item behind more healthy armed ones than one page", async () => {
      await autoMerge(true);
      await stage("review_passed");
      // Older arms of items nothing holds: a full page and one more before the held one.
      await admin.query(
        `WITH made AS (
           INSERT INTO work_items (id, account_id, repo_id, kind, provenance, title, stage, gh_number)
           SELECT gen_random_uuid(), $1, $2, 'small', 'internal', 'healthy', 'review_passed', 100000 + n FROM generate_series(1, $3::int) n RETURNING id)
         INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key)
         SELECT $1, id, 'merge_enqueued', 'queue', $4, 1, 'enqueued:healthy' FROM made`,
        [a.accountId, a.repoId, HELD_ARMS_PAGE + 1, HEAD],
      );
      await armed();
      expect(await found()).toEqual([]);
      await question();
      expect(await found()).toEqual([{ item, dialOff: false }]);
    });

    it("an armed item once auto-merge is turned off", async () => {
      await autoMerge(false);
      await armed();
      expect(await found()).toEqual([{ item, dialOff: true }]);
    });

    it("an arm left to its person until Stop is pressed", async () => {
      await autoMerge(true);
      await armed({ reasons: [SEEN_IN_QUEUE_REASON] });
      gh.entryBy = SOMEONE;
      await stage("changes_requested");
      expect(await disarm()).toBe("person_arm_left");
      expect(await found()).toEqual([]);
      await stop();
      expect(await found()).toEqual([{ item, dialOff: false }]);
    });
  });

  describe("what the card says", () => {
    beforeEach(() => admin.query("UPDATE repos SET settings = jsonb_set(COALESCE(settings, '{}'), '{autoMerge}', 'true') WHERE id = $1", [a.repoId]));
    const card = (now?: Date) => withTenant(appPool, a.accountId, (c) => readMergeHoldSentence(c, a.accountId, item, now));

    it("nothing for an item with no hold", async () => {
      await armed();
      expect(await card()).toBeNull();
    });

    it("taking back, then could not once a stop has stood unanswered, then taken back, which stays after the hold is lifted", async () => {
      await armed();
      await stop();
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takingBack);
      expect(await card(new Date(Date.now() + 6 * 60_000))).toBe(MERGE_HOLD_SENTENCE.couldNot);
      await disarm();
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBack);
      await admin.query("UPDATE work_items SET halted_at = NULL, halt_action_id = NULL WHERE id = $1", [item]);
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBack);
      await armed({ dedupeKey: `enqueued:${HEAD}:r1` });
      expect(await card()).toBeNull();
    });

    it("could not at once for a repository on the person's machine", async () => {
      await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [a.repoId]);
      await armed();
      await stop();
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.couldNot);
    });

    it("that a person's own is left, and that GitHub merged first", async () => {
      gh.entryBy = SOMEONE;
      await fact({ kind: "merge_gate", dedupeKey: "gate", code: "hold" });
      await stage("changes_requested");
      await disarm();
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.personsEntry);
      await armed();
      await stop();
      await fact({ kind: "merged_via_queue", dedupeKey: "merged" });
      expect(await card()).toMatch(/^GitHub merged this before the hold could take effect \(merged \d\d:\d\d, held \d\d:\d\d UTC\)\. Nothing was undone/);
    });
  });

  describe("a paired change that leaves private-only work undone", () => {
    const pair = async (privateFiles: string[]) => {
      await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['.autonomous-team/**'])", [a.repoId, a.accountId]);
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, 'Do it.', encode(sha256(convert_to('Do it.', 'UTF8')), 'hex'), 'system', $3::jsonb)", [a.accountId, item, JSON.stringify({ private_files: privateFiles })]);
      // What the gate records with its arm: the version it judged.
      await fact({ kind: "platform_check", code: "spec_judged", dedupeKey: "specjudged", reasons: ["spec_v1"] });
      await admin.query("INSERT INTO plane_pushes (id, account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url) VALUES ($1, $2, $3, $4, 'acme/widgets-public', repeat('a', 64), 'pr_opened', $5, $5, 826, 'https://github.com/acme/widgets-public/pull/826')", [randomUUID(), a.accountId, item, a.repoId, HEAD]);
      await admin.query("UPDATE repos SET settings = jsonb_set(COALESCE(settings, '{}'), '{autoMerge}', 'true') WHERE id = $1", [a.repoId]);
    };
    const found = async () => (await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).map((r) => r.workItemId);
    const card = () => withTenant(appPool, a.accountId, (c) => readMergeHoldSentence(c, a.accountId, item));

    it("has our queue entry taken out of the public repository, once, and the card says a person merges", async () => {
      await pair([".autonomous-team/x.json"]);
      await armed();
      expect(await found()).toEqual([item]);
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takingBack);
      expect(await disarm()).toBe("taken_back");
      expect(gh.entry).toBeNull();
      expect(gh.targets).toEqual(["acme/widgets-public"]);
      expect(await recorded()).toEqual(TAKEN);
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBackForPrivate);
      expect(await found()).toEqual([]);
    });

    it("has auto-merge we armed switched off", async () => {
      await pair([".autonomous-team/x.json"]);
      await armed({ code: "auto_merge", queueEntryId: undefined });
      gh.entry = null;
      gh.auto = true;
      gh.autoBy = BOT;
      expect(await disarm()).toBe("taken_back");
      expect(gh.auto).toBe(false);
    });

    it("leaves a person's own entry", async () => {
      await pair([".autonomous-team/x.json"]);
      await armed({ queueEntryId: "MQE_other" });
      gh.entryBy = SOMEONE;
      expect(await disarm()).toBe("person_arm_left");
      expect(gh.entry).toBe(ENTRY);
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.personsEntry);
      expect(await found()).toEqual([]);
    });

    it("is no hold when the Spec asks for nothing private: no read, no line, not swept", async () => {
      await pair([]);
      await armed();
      expect(await disarm()).toBe("no_hold");
      expect(gh.calls).toEqual([]);
      expect(await found()).toEqual([]);
      expect(await card()).toBeNull();
    });
  });

  // The table: who armed it, how, which hold holds the item, and what GitHub shows now, with the action and the sentence each must give.
  type Hold = "stopped" | "stage" | "dial" | "private" | "start";
  type How = "entry" | "auto";
  const HOLDS: Hold[] = ["stopped", "stage", "dial", "private", "start"];
  const card = () => withTenant(appPool, a.accountId, (c) => readMergeHoldSentence(c, a.accountId, item));
  const found = async () => (await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).map((r) => r.workItemId);
  const rows = async (kind: string) => (await admin.query("SELECT code, reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = $2 AND code IS DISTINCT FROM 'spec_judged' ORDER BY seq", [item, kind])).rows;
  async function hold(kind: Hold): Promise<void> {
    await admin.query("UPDATE repos SET settings = jsonb_set(COALESCE(settings, '{}'), '{autoMerge}', $2::jsonb) WHERE id = $1", [a.repoId, String(kind !== "dial")]);
    if (kind === "stopped") await stop();
    if (kind === "stage") await stage("changes_requested");
    if (kind === "start") await answer(await question(), "stop_item");
    if (kind === "private") {
      await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['.autonomous-team/**'])", [a.repoId, a.accountId]);
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, 'Do it.', encode(sha256(convert_to('Do it.', 'UTF8')), 'hex'), 'system', $3::jsonb)", [a.accountId, item, JSON.stringify({ private_files: [".autonomous-team/x.json"] })]);
      await admin.query("INSERT INTO plane_pushes (id, account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url) VALUES ($1, $2, $3, $4, 'acme/widgets-public', repeat('a', 64), 'pr_opened', $5, $5, 826, 'https://github.com/acme/widgets-public/pull/826')", [randomUUID(), a.accountId, item, a.repoId, HEAD]);
    }
  }
  /** An arm on GitHub and what we recorded of it. `actor`: who GitHub names. `ourRecord`: our enqueue names this arm (the webhook's row, which has no entry id, when not). */
  async function arm(how: How, actor: Actor, ourRecord: boolean): Promise<void> {
    await armed(how === "entry" ? { queueEntryId: ourRecord ? ENTRY : undefined } : { code: "auto_merge", queueEntryId: undefined, headSha: ourRecord ? HEAD : "b".repeat(40) });
    gh.entry = how === "entry" ? ENTRY : null;
    gh.auto = how === "auto";
    gh.entryBy = actor;
    gh.autoBy = actor;
  }
  const left = (how: How) => (how === "entry" ? gh.entry !== null : gh.auto);
  type Owner = "ours" | "person" | "unknown";
  // who, the actor GitHub names, whether our record names this arm, and whose it then is as an entry and as auto-merge.
  const WHO: Array<[string, Actor, boolean, Owner, Owner]> = [
    ["the app, on the webhook's row with no entry id", BOT, false, "ours", "ours"],
    ["our bot typed as a User, by its [bot] login", { __typename: "User", login: "fx-app[bot]" }, false, "ours", "ours"],
    ["our bot with a differently formed id", { __typename: "Bot", id: "BOT_otherform1", login: "fx-app" }, false, "ours", "ours"],
    ["our own record, GitHub naming nobody", null, true, "ours", "ours"],
    ["a person", SOMEONE, false, "person", "person"],
    ["someone, though our record names the arm", SOMEONE, true, "ours", "person"],
    ["another bot", { __typename: "Bot", id: "BOT_other999", login: "dependabot" }, false, "person", "person"],
    ["nobody named and no record", null, false, "unknown", "unknown"],
    ["an actor with no login and no record", { __typename: "User" }, false, "unknown", "unknown"],
  ];
  const table = WHO.flatMap(([who, actor, rec, entry, auto]) => (["entry", "auto"] as How[]).flatMap((how) => HOLDS.map((h) => [who, how, h, actor, rec, how === "entry" ? entry : auto] as const)));

  it.each(table)("armed by %s (%s), held by %s", async (_who, how, h, actor, rec, owner) => {
    await arm(how, actor, rec);
    await hold(h);
    const taken = owner === "ours" || h === "stopped";
    expect(await disarm({ dialOff: h === "dial" })).toBe(taken ? "taken_back" : owner === "person" ? "person_arm_left" : "owner_unknown");
    expect(left(how)).toBe(!taken);
    const sentence = taken
      ? h === "private" ? MERGE_HOLD_SENTENCE.takenBackForPrivate : h === "start" ? MERGE_HOLD_SENTENCE.takenBackForStart : MERGE_HOLD_SENTENCE.takenBack
      : owner === "unknown" ? MERGE_HOLD_SENTENCE.ownerUnknown : how === "entry" ? MERGE_HOLD_SENTENCE.personsEntry : MERGE_HOLD_SENTENCE.personsOwn;
    expect(await card()).toBe(sentence);
    expect((await rows("escalated")).map((r) => r.code)).toEqual(!taken && owner === "unknown" ? ["hold_owner_unknown"] : []);
    // Whatever it came to is finished: the sweep takes no slot for it, and a second look writes nothing more.
    expect(await found()).toEqual([]);
    const before = (await rows("platform_check")).length;
    await disarm({ dialOff: h === "dial" });
    expect((await rows("platform_check")).length).toBe(before);
  });

  it.each(["entry", "auto"] as How[])("our identity not answering is retried like any unanswered read, not settled as unknown (%s)", async (how) => {
    await arm(how, BOT, false);
    await hold("stage");
    gh.botUnread = true;
    expect(await disarm()).toBe("could_not");
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.takingBack);
    expect(await rows("escalated")).toEqual([]);
    expect(await found()).toEqual([item]);
    gh.botUnread = false;
    expect(await disarm()).toBe("taken_back");
    expect(left(how)).toBe(false);
  });

  it("an entry our record names is taken even while our identity does not answer, and so is anything under Stop", async () => {
    await arm("entry", SOMEONE, true);
    await hold("stage");
    gh.botUnread = true;
    expect(await disarm()).toBe("taken_back");
    await arm("auto", BOT, false);
    await stop();
    expect(await disarm()).toBe("taken_back");
  });

  it("our identity not answering with both armed: removing the recorded entry is written down as ours, and the auto-merge is tried again", async () => {
    await arm("entry", BOT, true);
    gh.auto = true;
    gh.autoBy = BOT;
    await hold("stage");
    gh.botUnread = true;
    expect(await disarm()).toBe("could_not");
    expect(gh.entry).toBeNull();
    expect((await rows("merge_dequeued")).map((r) => r.code)).toEqual(["platform_hold"]);
    expect(await found()).toEqual([item]);
    gh.botUnread = false;
    expect(await disarm()).toBe("taken_back");
    expect(gh.auto).toBe(false);
  });

  it.each(["stopped", "stage"] as Hold[])("a take-back given its own hour by each new hold (%s after an older lost one)", async (second) => {
    await arm("entry", BOT, true);
    await hold("stage");
    gh.down = true;
    await disarm();
    // It recovered without anything being recorded, long ago.
    await age(120);
    if (second === "stopped") await stop();
    else await stage("discussing");
    expect(await disarm()).toBe("could_not");
    expect(await found()).toEqual([item]);
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.takingBack);
  });

  it("queued again after a take-back: the card stops saying it was taken back, and the next look reads GitHub", async () => {
    await arm("entry", BOT, true);
    await hold("stage");
    await disarm();
    expect(await found()).toEqual([]);
    await fact({ kind: "platform_check", dedupeKey: "hold:queued_again:d1", code: "hold_queued_again" });
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.queuedAgain);
    expect(await found()).toEqual([item]);
    gh.entry = ENTRY;
    gh.entryBy = SOMEONE;
    // Another entry than ours, queued by a person.
    gh.entry = "MQE_theirs";
    expect(await disarm()).toBe("person_arm_left");
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.personsEntry);
    await stage("review_passed");
    expect(await card()).toBeNull();
  });

  const age = (minutes: number) => admin.query("SET session_replication_role = replica").then(() => admin.query("UPDATE work_item_driver_events SET created_at = created_at - make_interval(mins => $2) WHERE work_item_id = $1 AND code = 'hold_retrying'", [item, minutes])).finally(() => admin.query("SET session_replication_role = DEFAULT"));
  const NOW: Array<[string, () => void, string, string, boolean]> = [
    ["merged", () => (gh.merged = true), "merge_won", "alreadyMerged", false],
    ["closed", () => (gh.open = false), "nothing_armed", "nothingArmed", false],
    ["nothing armed (an earlier dequeue whose answer was lost, or removed for red CI)", () => ((gh.entry = null), (gh.auto = false)), "nothing_armed", "nothingArmed", false],
    ["a refusal to take it back", () => (gh.take = "refused"), "could_not", "couldNot", true],
    ["no answer to the take-back", () => (gh.take = "lost"), "could_not", "takingBack", true],
    ["no answer to the read", () => (gh.down = true), "could_not", "takingBack", true],
  ];
  const states = NOW.flatMap((n) => (["entry", "auto"] as How[]).flatMap((how) => HOLDS.map((h) => [n[0], how, h, n] as const)));

  it.each(states)("GitHub shows %s (%s), held by %s", async (_n, how, h, [, set, outcome, sentence]) => {
    await arm(how, BOT, true);
    await hold(h);
    set();
    expect(await disarm({ dialOff: h === "dial" })).toBe(outcome);
    expect(await card()).toBe(MERGE_HOLD_SENTENCE[sentence as keyof typeof MERGE_HOLD_SENTENCE]);
  });

  it.each(["entry", "auto"] as How[])("an unanswered take-back (%s) is tried again, ends at what GitHub then shows, and is given up after an hour", async (how) => {
    await arm(how, BOT, true);
    await hold("stage");
    gh.down = true;
    await disarm();
    expect(await found()).toEqual([item]);
    // The card stops saying "taking back" after five minutes of no answer.
    await age(6);
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.couldNot);
    await age(60);
    await disarm();
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.couldNot);
    expect(await found()).toEqual([]);
    // A Stop brings it back, and finds it done.
    gh.down = false;
    await stop();
    expect(await found()).toEqual([item]);
    expect(await disarm()).toBe("taken_back");
  });

  it("a take-back that worked with its answer lost ends at nothing armed on the next look", async () => {
    await arm("entry", BOT, true);
    await hold("stage");
    gh.take = "lost";
    await disarm();
    gh.take = "ok";
    expect(await disarm()).toBe("nothing_armed");
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.nothingArmed);
    expect(await found()).toEqual([]);
  });

  it("a queue that removed the entry itself says so at once, and the next look still checks for auto-merge", async () => {
    await arm("entry", BOT, true);
    await hold("stage");
    await fact({ kind: "merge_dequeued", dedupeKey: "delivery:9", code: "ci_failure", reasons: ["actor_app"] });
    gh.entry = null;
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.removed);
    expect(await found()).toEqual([item]);
    expect(await disarm()).toBe("nothing_armed");
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.nothingArmed);
    // A Stop pressed after it finds the same and never claims a failure.
    await stop();
    await disarm();
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.nothingArmed);
  });

  it("a person's entry and auto-merge together are named together", async () => {
    await arm("entry", SOMEONE, false);
    gh.auto = true;
    await hold("dial");
    await disarm({ dialOff: true });
    expect(await card()).toBe(MERGE_HOLD_SENTENCE.personsBoth);
  });

  it("an arm nobody looked at within the sweep's window no longer says it is being taken back", async () => {
    await arm("entry", BOT, true);
    await hold("stage");
    expect(await withTenant(appPool, a.accountId, (c) => readMergeHoldSentence(c, a.accountId, item, new Date(Date.now() + 8 * 86_400_000)))).toBe(MERGE_HOLD_SENTENCE.cannotTell);
  });

  describe("a label set after the merge was armed", () => {
    const card = () => withTenant(appPool, a.accountId, (c) => readMergeHoldSentence(c, a.accountId, item));
    const held = async () => (await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).map((x) => x.workItemId);
    const labelled = (label: "set" | "check" = "set") => disarmHeld({ pool: writerPool, openGitHub }, { accountId: a.accountId, workItemId: item, label });
    const arm = async (kind: "queue" | "auto_merge") => {
      await approvedAtGate();
      if (kind === "queue") await armed();
      else {
        await armed({ code: "auto_merge", queueEntryId: undefined });
        gh.entry = null;
        gh.auto = true;
        gh.autoBy = BOT;
      }
    };

    it.each(["queue", "auto_merge"] as const)("our %s arm is taken back, the card says why, and the gate is asked once", async (kind) => {
      await arm(kind);
      gh.labels = ["do-not-merge"];
      expect(await labelled()).toBe("taken_back");
      expect([gh.entry, gh.auto]).toEqual([null, false]);
      expect(await recorded()).toEqual(["platform_check:gate_ask_held", "merge_dequeued:platform_hold"]);
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBackForLabel);
      expect(await releases()).toBe(1);
      expect(await releases()).toBe(0);
      expect(await labelled()).toBe("nothing_armed");
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBackForLabel);
    });

    it("the same auto-merge arm taken back a second time asks the gate again", async () => {
      await arm("auto_merge");
      for (let round = 1; round <= 2; round++) {
        gh.labels = ["wip"];
        gh.auto = true;
        expect(await labelled()).toBe("taken_back");
        expect(await releases(), `round ${round}`).toBe(1);
        const woken: AdvanceStartArgs[] = [];
        await reaskMergeGate(writerPool, { startAdvance: async (x) => void woken.push(x), log: () => undefined }, { accountId: a.accountId, workItemId: item, dequeued: true });
        expect(woken, `round ${round}, one claim an ask`).toHaveLength(0);
      }
    });

    // The label's take-back, the label off, and in again: what was said of the earlier arm is over, in either order of the gate's answer and the label coming off.
    it.each([["the gate answered before the label came off", true], ["the label came off first", false]] as const)("armed again after a take-back, %s: the card says nothing of the old arm", async (_l, answered) => {
      await arm("queue");
      for (let round = 1; round <= 2; round++) {
        gh.labels = ["wip"];
        expect(await labelled()).toBe("taken_back");
        if (answered) await fact({ kind: "merge_gate", dedupeKey: `gate:held:${round}`, code: "ready_human_merges", reasons: ["label_hold"] });
        gh.labels = [];
        gh.entry = ENTRY;
        await armed({ dedupeKey: `enqueued:${HEAD}:${round}` });
        expect(await card()).toBeNull();
      }
    });

    it.each([["still in the queue", "kept"], ["already gone", "gone"]] as const)("an unanswered take-back, then the label off with the entry %s: a removal reported afterwards holds (%s)", async (_l, entry) => {
      await arm("queue");
      gh.labels = ["wip"];
      gh.take = "lost";
      await labelled();
      gh.take = "ok";
      if (entry === "kept") gh.entry = ENTRY;
      gh.labels = [];
      await disarm();
      expect(await card()).toBeNull();
      expect(await held()).toEqual([]);
      await fact({ kind: "merge_dequeued", dedupeKey: "delivery:person", code: "manual", reasons: ["actor_user"] });
      // Our dequeue was never answered with success, so even with the entry gone nothing says the report is of our own removal.
      expect(await withTenant(appPool, a.accountId, (c) => readPersonRemovalHold(c, a.accountId, item, HEAD))).toBe("person");
    });

    it("a refused take-back is not tried again, and its card line ends when the label comes off", async () => {
      await arm("queue");
      gh.labels = ["wip"];
      gh.take = "refused";
      await labelled();
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.couldNotLabel);
      expect(await held()).toEqual([]);
      gh.labels = [];
      await disarm();
      expect(await card()).toBeNull();
      expect(gh.calls.filter((c) => c === "dequeue")).toHaveLength(1);
      // The entry still stands, so a later hold still sees it.
      await admin.query("UPDATE repos SET settings = '{\"autoMerge\": false}'::jsonb WHERE id = $1", [a.repoId]);
      expect(await held()).toEqual([item]);
    });

    it("taking it back cannot feed itself: our own removal's delivery, a status and more sweeps start nothing further", async () => {
      await arm("queue");
      gh.labels = ["do-not-merge"];
      await labelled();
      expect(await releases()).toBe(1);
      // The gate that run makes answers that the label holds; then GitHub reports the removal we asked for ourselves.
      await fact({ kind: "merge_gate", dedupeKey: "gate:held", code: "ready_human_merges", reasons: ["label_hold"] });
      await fact({ kind: "merge_dequeued", dedupeKey: "delivery:1", code: "unspecified", reasons: ["actor_app"] });
      let started = 0;
      const deliver = (over: { dequeued?: true }) => reaskMergeGate(writerPool, { startAdvance: async () => void started++, log: () => undefined }, { accountId: a.accountId, workItemId: item, ...over });
      for (let i = 0; i < 3; i++) {
        await deliver({ dequeued: true });
        await deliver({});
        started += await releases();
        expect(await labelled()).toBe("nothing_armed");
      }
      expect(started).toBe(0);
      expect(gh.calls.filter((c) => c === "dequeue")).toHaveLength(1);
    });

    it.each(["set", "check"] as const)("asked to look (%s) with no hold label on the pull request: nothing is taken back and nothing is recorded", async (label) => {
      await arm("queue");
      gh.labels = ["bug"];
      expect(await labelled(label)).toBe("no_hold");
      expect(gh.calls).toEqual(["get"]);
      expect(gh.entry).toBe(ENTRY);
      expect(await recorded()).toEqual([]);
      expect(await card()).toBeNull();
    });

    it.each([
      ["GitHub is already merging it", "under_way" as const],
      ["GitHub refuses", "refused" as const],
    ])("%s: the card says the label does not hold it, never that it is held", async (_l, take) => {
      await arm("queue");
      gh.labels = ["wip"];
      gh.take = take;
      expect(await labelled()).toBe("could_not");
      expect((await recorded()).filter((r) => r.startsWith("merge_dequeued"))).toEqual([]);
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.couldNotLabel);
      expect((await queueState())?.state).toBe("queued");
    });

    it("merged while it was being taken back: recorded as merged, not as taken back", async () => {
      await arm("queue");
      gh.labels = ["wip"];
      gh.take = "merged_meanwhile";
      expect(await labelled()).toBe("merge_won");
      expect(await recorded()).toEqual(["platform_check:gate_ask_held", "platform_check:hold_merged"]);
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.alreadyMerged);
    });

    it("an unanswered take-back is tried again by the sweep while the label is on", async () => {
      await arm("queue");
      gh.labels = ["wip"];
      gh.take = "under_way";
      await labelled();
      expect(await held()).toEqual([item]);
      gh.take = "ok";
      expect(await disarm()).toBe("taken_back");
      expect(await card()).toBe(MERGE_HOLD_SENTENCE.takenBackForLabel);
    });

    it("the label came off before the take-back was answered: the sweep takes nothing back and the card's line ends", async () => {
      await arm("queue");
      gh.labels = ["wip"];
      gh.take = "under_way";
      await labelled();
      gh.labels = [];
      gh.take = "ok";
      expect(await disarm()).toBe("no_hold");
      expect(gh.entry).toBe(ENTRY);
      expect(await card()).toBeNull();
      expect(await held()).toEqual([]);
    });

    it("the label cannot be read: a look after arming records nothing, a label GitHub reported is recorded and tried again", async () => {
      await arm("queue");
      gh.pullDown = true;
      expect(await labelled("check")).toBe("could_not");
      expect(await recorded()).toEqual([]);
      expect(await labelled("set")).toBe("could_not");
      expect(await held()).toEqual([item]);
      gh.pullDown = false;
      gh.labels = ["wip"];
      expect(await disarm()).toBe("taken_back");
    });

    it("the delivery of the label being set takes our entry back", async () => {
      await arm("queue");
      gh.labels = ["do-not-merge"];
      const worker = await buildWorker({
        env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
        vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
        ports: { decryptTenantKey: async () => "fake-key", modelConnection: { get: async () => { throw new Error("not used"); } }, connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} } },
        createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => {} }),
        mergeArm: openGitHub,
      });
      await admin.query("UPDATE work_item_driver_events SET pr_number = $2 WHERE work_item_id = $1 AND kind = 'merge_gate'", [item, PR]);
      expect(await worker.wakeMergeGate({ accountId: a.accountId, repoId: a.repoId, wake: { repoFullName: "acme/widgets", prNumbers: [PR], headSha: HEAD, labeled: true } })).toBe(0);
      expect(gh.entry).toBeNull();
      // Put back by hand for the label coming off: a refused or unanswered take-back is settled by that delivery itself, without waiting for a sweep.
      gh.entry = ENTRY;
      await armed({ dedupeKey: `enqueued:${HEAD}:2` });
      gh.take = "refused";
      await labelled();
      gh.take = "ok";
      gh.labels = [];
      await worker.wakeMergeGate({ accountId: a.accountId, repoId: a.repoId, wake: { repoFullName: "acme/widgets", prNumbers: [PR], headSha: HEAD, labelLook: true } });
      expect(await recorded()).toContain("platform_check:hold_still_armed");
      expect(await card()).toBeNull();
    });
  });

  it("after GitHub did not answer, further deliveries leave the item alone for a minute, then ask again", async () => {
    await arm("entry", BOT, true);
    await hold("stage");
    let opened = 0;
    const worker = await buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "fake-key", modelConnection: { get: async () => { throw new Error("not used"); } }, connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} } },
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => {} }),
      mergeArm: async (...args) => (opened++, openGitHub(...args)),
    });
    const wake = () => worker.wakeMergeGate({ accountId: a.accountId, repoId: a.repoId, wake: { repoFullName: "acme/widgets", prNumbers: [], headSha: null, closed: true } });
    gh.down = true;
    for (let i = 0; i < 4; i++) await wake();
    expect(opened).toBe(1);
    const age = () => admin.query("SET session_replication_role = replica").then(() => admin.query("UPDATE work_item_driver_events SET created_at = created_at - interval '2 minutes' WHERE work_item_id = $1 AND code = 'hold_retrying'", [item])).finally(() => admin.query("SET session_replication_role = DEFAULT"));
    // The pause holds again after every unanswered try, not only the first.
    await age();
    for (let i = 0; i < 4; i++) await wake();
    expect(opened).toBe(2);
    await age();
    gh.down = false;
    await wake();
    expect(opened).toBe(3);
    expect(gh.entry).toBeNull();
  });

  it("the gate's wake of a repository takes our entry back first", async () => {
    await arm("entry", BOT, true);
    await hold("stage");
    const worker = await buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "fake-key", modelConnection: { get: async () => { throw new Error("not used"); } }, connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} } },
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => {} }),
      mergeArm: openGitHub,
    });
    await worker.wakeMergeGate({ accountId: a.accountId, repoId: a.repoId, wake: {} as never }).catch(() => 0);
    expect(gh.entry).toBeNull();
  });

  it.each([
    ["takes the entry back", false],
    ["stops the item even when the take-back throws", true],
  ])("the Stop action %s, after the marker is committed", async (_l, throws) => {
    await armed();
    const seen: unknown[] = [];
    const hook = async (accountId: string, workItemId: string) => {
      seen.push((await admin.query("SELECT halted_at IS NOT NULL AS halted FROM work_items WHERE id = $1", [workItemId])).rows[0].halted);
      if (throws) throw new Error("no");
      return disarmHeld({ pool: writerPool, openGitHub }, { accountId, workItemId });
    };
    const facade = createRunActionFacade(writerPool, {} as ExecutionTargetRegistry, hook);
    const action = await withTenant(appPool, a.accountId, a.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request('cancel_work_item', $1, NULL, $2)", [item, "h".repeat(64)])).rows[0].action_id as string);
    await facade.claimRunAction(action, 600);
    expect(await facade.performCancelWorkItem(action)).toMatchObject({ result: "done" });
    expect(seen).toEqual([true]);
    expect(gh.entry).toBe(throws ? ENTRY : null);
  });

  describe("a runner check that holds the merge", () => {
    const sentence = () => withTenant(appPool, a.accountId, (c) => readMergeHoldSentence(c, a.accountId, item));
    const swept = async () => (await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).map((r) => r.workItemId);

    it("our arm is taken back when the gate says so", async () => {
      await admin.query("UPDATE repos SET settings = '{\"autoMerge\": true}'::jsonb WHERE id = $1", [a.repoId]);
      await armed();
      expect(await disarm()).toBe("no_hold");
      expect(await disarm({ checkHeld: true })).toBe("taken_back");
      expect(gh.entry).toBeNull();
      expect(await recorded()).toEqual(["platform_check:gate_ask_held", "merge_dequeued:platform_hold"]);
      expect(await sentence()).toBe(MERGE_HOLD_SENTENCE.takenBackForCheck);
    });

    /** A runner's run of the item whose check failed on the armed head, under a command an owner approved. */
    const failedCheck = async () => {
      await admin.query("UPDATE repos SET settings = '{\"autoMerge\": true}'::jsonb WHERE id = $1", [a.repoId]);
      await admin.query(
        `INSERT INTO repo_runner_sandbox_allowances (account_id, repo_id, version, entries, set_sha256, set_aside, approved_by, check_argv, check_dev_shell, check_timeout_s)
         VALUES ($1, $2, 1, '[]'::jsonb, $3, false, $4, ARRAY['pnpm','test'], false, 600)`,
        [a.accountId, a.repoId, "c".repeat(64), a.userId],
      );
    };

    const failRun = async () => {
      const id = randomUUID();
      // Replica role: the claim's own column is written directly here.
      await admin.query("SET session_replication_role = replica");
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id, runner_protocol_version, check_rules) VALUES ($1, $2, $3, 'executor', 'runner', 'failed', $4, 34, 1)`,
        [id, a.accountId, item, a.repoId],
      );
      await admin.query(`INSERT INTO run_checks (account_id, run_id, exit_code, timed_out, duration_ms, summary, head_sha, lease_generation) VALUES ($1, $2, 1, false, 1, '', $3, 1)`, [a.accountId, id, HEAD]);
      await admin.query("SET session_replication_role = DEFAULT");
    };

    it("a failed check that arrives after the hand-over is found by the sweep from the rows, and the card says so when it cannot be taken back", async () => {
      await failedCheck();
      await armed();
      expect(await swept()).toEqual([]);
      await failRun();
      expect(await swept()).toEqual([item]);
      gh.take = "refused";
      expect(await disarm()).toBe("could_not");
      expect(await sentence()).toBe(MERGE_HOLD_SENTENCE.couldNot);
    });

    it("an arm a person set is left, and the card says it could still merge", async () => {
      await failedCheck();
      await armed({ reasons: [SEEN_IN_QUEUE_REASON] });
      await failRun();
      gh.entryBy = SOMEONE;
      expect(await disarm()).toBe("person_arm_left");
      expect(await sentence()).toBe(MERGE_HOLD_SENTENCE.personsEntry);
    });

    it("an unanswered take-back is tried again only while the hold stands", async () => {
      await failedCheck();
      await armed();
      await failRun();
      gh.take = "lost";
      expect(await disarm()).toBe("could_not");
      gh.take = "ok";
      gh.entry = ENTRY;
      expect(await swept()).toEqual([item]);
      await admin.query("UPDATE repo_runner_sandbox_allowances SET check_argv = NULL, check_dev_shell = NULL, check_timeout_s = NULL WHERE repo_id = $1", [a.repoId]);
      expect(await swept()).toEqual([]);
      expect(await disarm()).toBe("no_hold");
      expect(gh.entry).toBe(ENTRY);
    });
  });

});

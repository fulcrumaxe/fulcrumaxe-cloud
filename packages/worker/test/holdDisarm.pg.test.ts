import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { createGitHubMergeGatePort, type GitHubHttp, type GitHubHttpRequest } from "@fx/pipeline";
import { DISABLE_AUTO_MERGE_DOCUMENT, MERGE_ARM_READ_DOCUMENT } from "@fx/github";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "@fx/github";
import { listHeadRemovals, recordDriverEvent, SEEN_IN_QUEUE_REASON, type DriverEventInput } from "@fx/core/src/work-items/driverEvents.js";
import { readMergeQueueState } from "@fx/core/src/work-items/mergeReadiness.js";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { MERGE_HOLD_SENTENCE, readMergeHoldSentence } from "@fx/core/src/work-items/mergeHold.js";
import { disarmHeld, heldArms, type OpenDisarmGitHub } from "../src/holdDisarm.js";
import { createRunActionFacade } from "../src/runActions.js";
import { buildWorker } from "../src/compositionRoot.js";

/** [pg] A hold saved after a merge was armed: what is taken back from GitHub, whose it is, and what is recorded. The rows are real; GitHub is a fake behind the real port. */
const HEAD = "a".repeat(40);
const PR = 7;
const ENTRY = "MQE_ours";

type Actor = { __typename: string; login?: string; id?: string } | null;
type Gh = { open: boolean; merged: boolean; auto: boolean; entry: string | null; calls: string[]; targets: string[]; down: boolean; entryBy: Actor; autoBy: Actor; botUnread: boolean; take: "ok" | "refused" | "lost" };
const BOT = { __typename: "Bot", id: "BOT_ours1234", login: "fx-app" };
const SOMEONE = { __typename: "User", login: "dana" };

describe("taking back an armed merge after a hold [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let a: SeedRefs;
  let item: string;
  let gh: Gh;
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
          if (gh.take === "lost") throw new Error("lost");
          return { status: 200, body: { data: { disablePullRequestAutoMerge: { clientMutationId: null } } } };
        }
        if (query === DEQUEUE_PULL_REQUEST_DOCUMENT) {
          gh.calls.push("dequeue");
          if (gh.take === "refused") return { status: 200, body: { errors: [{ type: "FORBIDDEN", message: "no" }] } };
          const entry = gh.entry;
          gh.entry = null;
          if (gh.take === "lost") throw new Error("lost");
          return { status: 200, body: { data: { dequeuePullRequest: { mergeQueueEntry: entry === null ? null : { id: entry } } } } };
        }
        throw new Error("unexpected document");
      }
      gh.calls.push("get");
      return { status: 200, body: { node_id: "PR_1", number: PR, state: "open", merged: false, draft: false, head: { sha: HEAD }, base: { ref: "main", repo: { default_branch: "main" } } } };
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
  const disarm = (over: { dialOff?: boolean } = {}) => disarmHeld({ pool: writerPool, openGitHub }, { accountId: a.accountId, workItemId: item, ...over });

  const fact = (e: Partial<DriverEventInput> & Pick<DriverEventInput, "kind" | "dedupeKey">) => withTenant(writerPool, a.accountId, (c) => recordDriverEvent(c, a.accountId, { workItemId: item, headSha: HEAD, prNumber: PR, ...e }));
  const armed = (over: Partial<DriverEventInput> = {}) => fact({ kind: "merge_enqueued", dedupeKey: `enqueued:${HEAD}`, code: "queue", queueEntryId: ENTRY, ...over });
  const stop = () => admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = halt_epoch + 1 WHERE id = $1", [item, randomUUID()]);
  const stage = (s: string) => admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [item, s]);
  const recorded = async () => (await admin.query("SELECT kind, code FROM work_item_driver_events WHERE work_item_id = $1 AND kind IN ('merge_dequeued', 'platform_check') ORDER BY seq", [item])).rows.map((r) => `${r.kind}:${r.code}`);
  const TAKEN = ["merge_dequeued:platform_hold"];
  const LEFT = ["platform_check:person_arm_left"];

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
  type Hold = "stopped" | "stage" | "dial" | "private";
  type How = "entry" | "auto";
  const HOLDS: Hold[] = ["stopped", "stage", "dial", "private"];
  const card = () => withTenant(appPool, a.accountId, (c) => readMergeHoldSentence(c, a.accountId, item));
  const found = async () => (await withTenant(writerPool, a.accountId, (c) => heldArms(c, a.accountId))).map((r) => r.workItemId);
  const rows = async (kind: string) => (await admin.query("SELECT code, reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = $2 ORDER BY seq", [item, kind])).rows;
  async function hold(kind: Hold): Promise<void> {
    await admin.query("UPDATE repos SET settings = jsonb_set(COALESCE(settings, '{}'), '{autoMerge}', $2::jsonb) WHERE id = $1", [a.repoId, String(kind !== "dial")]);
    if (kind === "stopped") await stop();
    if (kind === "stage") await stage("changes_requested");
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
      ? h === "private" ? MERGE_HOLD_SENTENCE.takenBackForPrivate : MERGE_HOLD_SENTENCE.takenBack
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
});

import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "@fx/github";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { clearMergeQueueModeCache } from "../../pipeline/src/build/githubMergePort.js";
import { reconcileHostQueued } from "../../pipeline/src/mergeQueue/index.js";
import { readPublicPullRequest } from "../../pipeline/src/review/publicPullRequest.js";
import { runMergeGateForItem } from "../../pipeline/src/review/mergeGateRun.js";
import { discussingItem } from "../../pipeline/test/plan/helpers/panelFixtures.js";
import { seedAccount, seedRepo } from "../../pipeline/test/build/helpers/seed.js";
import { fakeGitHubRest, freshRepo, type FakeRepoState } from "../../pipeline/test/review/helpers/fakeGitHubRest.js";
import { disarmHeld, heldArms } from "../src/holdDisarm.js";

/**
 * [pg] A held item whose queue arm went and came again: every arm the gate (or the queue reconcile) records after a hold has looked must be one the next hold can
 * take back. The merge gate here is the real one over fake GitHub repositories, for one plane and for a paired item (where the fact carries the private head and
 * the public one is sent).
 */
const BOT_LOGIN = "fulcrumaxe-app[bot]";
const BOT = { login: BOT_LOGIN, type: "Bot", id: "1" };
const SOMEONE = { login: "octocat", type: "User", id: "2" };
const HEAD = "a".repeat(40);
const PUB_HEAD = "c".repeat(40);
const PUB_PR = 12;
const file = { filename: "src/ui/button.tsx", status: "modified", sha: "f".repeat(40), patch: "@@ -1 +1 @@\n+x", changes: 1 };
const green = [{ name: "build", status: "completed", conclusion: "success" }];
const docs = { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT };

describe("a queue arm that went and came again is taken back by the next hold [pg]", () => {
  const h = {} as { adminPool: Pool; admin: PoolClient; runWriterPool: Pool };
  beforeAll(async () => {
    h.adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    h.admin = await h.adminPool.connect();
    h.runWriterPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    h.admin.release();
    await h.adminPool.end();
    await h.runWriterPool.end();
  });

  async function world(paired: boolean) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(h.admin, accountId);
    await seedRepo(h.admin, accountId, repoId);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = '{\"autoMerge\": true}' WHERE id = $1", [repoId]);
    const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
    await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'pr_opened', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
    const body = "1. The footer shows the year.";
    await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', '{\"acceptance_files\":[\"*\",\"src/**\"]}')", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex")]);
    for (const role of ["code-reviewer", "acceptance-tester"]) {
      await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'production', 'succeeded', '{\"verdict\":\"pass\"}', $4)", [accountId, workItemId, role, HEAD]);
    }
    const priv = freshRepo({ headSha: HEAD, checks: { [HEAD]: paired ? [] : green }, requiredContexts: paired ? [] : ["build"], files: [file], authorLogin: BOT_LOGIN });
    const pub = freshRepo({ owner: "acme", name: "widgets-public", prNumber: PUB_PR, isPublic: true, authorLogin: BOT_LOGIN, headSha: PUB_HEAD, checks: { [PUB_HEAD]: green }, requiredContexts: ["build"], files: [file] });
    const gh = paired ? pub : priv;
    for (const r of [priv, pub]) {
      r.mergeQueue = { exists: false, mutations: [] };
      r.rulesetRules = [];
    }
    gh.mergeQueue = { exists: true, mutations: [] };
    gh.rulesetRules = [{ type: "merge_queue", enforcement: "active" }];
    if (paired) {
      await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['.autonomous-team/**'])", [repoId, accountId]);
      await h.admin.query(
        `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
         VALUES ($1, $2, $3, 'acme/widgets-public', $4, 'pr_opened', $5, $5, $6, 'https://github.com/acme/widgets-public/pull/12', $7)`,
        [accountId, workItemId, repoId, "a".repeat(64), PUB_HEAD, PUB_PR, HEAD],
      );
    }
    const w = { accountId, workItemId, repoId, priv, pub, gh, paired };
    await h.admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [workItemId]);
    await arm(w);
    return w;
  }
  type World = { accountId: string; workItemId: string; repoId: string; priv: FakeRepoState; pub: FakeRepoState; gh: FakeRepoState; paired: boolean };

  /** One run of the merge gate with nothing in the queue: it must enqueue. */
  async function arm(w: World): Promise<void> {
    clearMergeQueueModeCache();
    w.gh.mergeQueue = { ...w.gh.mergeQueue!, entry: null };
    // The lease an earlier arm held for the queue has run out.
    await h.admin.query("DELETE FROM repo_merge_leases WHERE repo_id = $1", [w.repoId]);
    const out = await runMergeGateForItem(
      {
        pool: h.runWriterPool,
        repoVisibility: async () => "private" as const,
        authorTrust: { botLogins: async () => [BOT_LOGIN], allowlist: () => null },
        http: fakeGitHubRest(w.priv),
        queueDocuments: docs,
        ...(w.paired ? { publicPlane: { open: async () => fakeGitHubRest(w.pub), read: readPublicPullRequest(h.runWriterPool) } } : {}),
      },
      { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.priv.prNumber },
    );
    expect([out.outcome, "reasons" in out ? out.reasons : []]).toEqual(["merge_enqueued", []]);
  }

  const arms = async (w: World) =>
    (await h.admin.query<{ dedupe_key: string; head_sha: string; queue_entry_id: string | null }>("SELECT dedupe_key, head_sha, queue_entry_id FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued' ORDER BY seq", [w.workItemId])).rows;

  /** What one look of the hold disarm finds, and what is left in the queue after it. */
  async function disarm(w: World, has: { auto?: boolean; entry: string | null; by?: typeof BOT; lost?: boolean }) {
    let auto = has.auto === true;
    let entry = has.entry;
    const answer = () => {
      if (has.lost) throw new Error("lost");
    };
    const out = await disarmHeld(
      {
        pool: h.runWriterPool,
        openGitHub: async () => ({
          readArm: async () => ({ nodeId: "PR_1", open: true, merged: false, headSha: w.paired ? PUB_HEAD : HEAD, autoMerge: auto, autoBy: auto ? BOT : null, entryId: entry, entryBy: entry === null ? null : (has.by ?? BOT) }),
          disableAutoMerge: async () => ((auto = false), answer(), true),
          dequeuePullRequest: async () => {
            const taken = entry!;
            entry = null;
            answer();
            return { dequeued: true as const, entryId: taken };
          },
          appBot: async () => BOT,
        }),
      },
      { accountId: w.accountId, workItemId: w.workItemId },
    );
    return { out, entry };
  }

  const question = async (w: World) =>
    (await h.admin.query<{ id: string }>(
      `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
      [w.accountId, w.workItemId],
    )).rows[0]!.id;
  const released = (w: World) => h.admin.query("DELETE FROM decision_asks WHERE work_item_id = $1", [w.workItemId]);
  const stop = (w: World) => h.admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2, halt_epoch = halt_epoch + 1 WHERE id = $1", [w.workItemId, randomUUID()]);
  const resume = (w: World) => h.admin.query("UPDATE work_items SET halted_at = NULL, halt_action_id = NULL WHERE id = $1", [w.workItemId]);
  const swept = async (w: World) => (await withTenant(h.runWriterPool, w.accountId, (c) => heldArms(c, w.accountId))).map((x) => x.workItemId);

  /** One pass of the queue reconcile, `minutes` from now, over what GitHub answers for the pull request. */
  const reconcile = (w: World, minutes: number, entry: string) =>
    reconcileHostQueued(
      {
        github: async () => ({
          getQueueEntry: async () => ({ state: "open" as const, merged: false, headSha: w.gh.headSha, entry: { id: entry, state: "queued" as const, position: 1 } }),
          getLastQueueRemoval: async () => null,
        }),
        inTenant: (id, fn) => withTenant(h.runWriterPool, id, fn),
        now: () => new Date(Date.now() + minutes * 60_000),
      },
      { accountId: w.accountId, repoId: w.repoId, maxReads: 5 },
    );

  /** The entry leaves the queue (delivered) and is seen there again, which only the reconcile finds. */
  async function leftAndSeenAgain(w: World): Promise<void> {
    // The queue's own entry row, as the queue writes it for an item it put there: what the reconcile reads.
    await h.admin.query("INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, approved_at, state) VALUES ($1, $2, $3, $4, $5, now(), 'queued')", [w.accountId, w.repoId, w.workItemId, w.priv.prNumber, HEAD]);
    await withTenant(h.runWriterPool, w.accountId, (c) =>
      recordDriverEvent(c, w.accountId, { workItemId: w.workItemId, kind: "merge_dequeued", dedupeKey: "dequeued:delivered", code: "ci_failure", reasons: ["actor_app"], headSha: HEAD, prNumber: w.priv.prNumber }),
    );
    await reconcile(w, 120, "MQE_again");
    expect((await arms(w)).map((r) => [r.head_sha, r.queue_entry_id === "MQE_again"])).toEqual([[HEAD, false], [HEAD, true]]);
  }

  it("a version stored between the gate's read and its arm is found, though it is older than the arm", async () => {
    const w = await world(false);
    await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter, created_at) SELECT account_id, work_item_id, 2, body, body_sha256, 'system', frontmatter, now() - interval '1 hour' FROM spec_versions WHERE work_item_id = $1 AND version = 1", [w.workItemId]);
    expect(await swept(w)).toContain(w.workItemId);
  });

  it("an arm with no record of the version it was judged under, from before that was written, is found", async () => {
    const w = await world(false);
    expect(await swept(w)).not.toContain(w.workItemId);
    await h.admin.query("DELETE FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'spec_judged'", [w.workItemId]);
    expect(await swept(w)).toContain(w.workItemId);
  });

  it("a take-back GitHub did not answer stays due, also once the version has been approved in the meantime", async () => {
    const w = await world(false);
    await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) SELECT account_id, work_item_id, 2, body, body_sha256, 'system', frontmatter FROM spec_versions WHERE work_item_id = $1 AND version = 1", [w.workItemId]);
    const [first] = await arms(w);
    expect((await disarm(w, { entry: first!.queue_entry_id, lost: true })).out).toBe("could_not");
    await h.admin.query("DELETE FROM spec_versions WHERE work_item_id = $1 AND version = 2", [w.workItemId]);
    expect(await swept(w)).toContain(w.workItemId);
  });

  describe.each([["one plane", false], ["two planes", true]] as const)("%s", (_l, paired) => {
    it.each(["a question", "a stop and a resume", "a person's own entry, left in place and then removed by them"] as const)("the second hold takes the gate's new arm back after %s", async (first) => {
      const w = await world(paired);
      await leftAndSeenAgain(w);
      if (first === "a stop and a resume") await stop(w);
      else await question(w);
      if (first === "a person's own entry, left in place and then removed by them") {
        expect((await disarm(w, { entry: "MQE_again", by: SOMEONE })).entry).toBe("MQE_again");
        // They take it out themselves; no delivery and no reconcile pass records it before the gate arms again (`arm` finds the queue empty).
      } else {
        expect(await disarm(w, { entry: "MQE_again" })).toEqual({ out: "taken_back", entry: null });
      }
      await (first === "a stop and a resume" ? resume(w) : released(w));
      await arm(w);
      const all = await arms(w);
      expect(all).toHaveLength(3);
      expect(new Set(all.map((r) => r.dedupe_key)).size).toBe(3);
      await question(w);
      expect(await swept(w)).toContain(w.workItemId);
      expect(await disarm(w, { entry: all[2]!.queue_entry_id })).toEqual({ out: "taken_back", entry: null });
    });
  });

  it("a Spec version written after the arm, which nobody approved, takes the arm back; approved before its build, it does not", async () => {
    for (const approved of [false, true]) {
      const w = await world(false);
      await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) SELECT account_id, work_item_id, 2, body, body_sha256, 'system', frontmatter FROM spec_versions WHERE work_item_id = $1 AND version = 1", [w.workItemId]);
      if (approved) {
        const user = randomUUID();
        await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [user, `${user}@example.test`]);
        await h.admin.query("INSERT INTO work_item_approvals (account_id, work_item_id, approved_by, spec_version_id, source) SELECT account_id, work_item_id, $2, id, 'work_item_approve' FROM spec_versions WHERE work_item_id = $1 AND version = 2", [w.workItemId, user]);
        await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'platform_check', 'spec_named', 'specnamed:v2')", [w.accountId, w.workItemId]);
        await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'production', 'succeeded')", [w.accountId, w.workItemId]);
      }
      const [first] = await arms(w);
      expect((await swept(w)).includes(w.workItemId)).toBe(!approved);
      expect(await disarm(w, { entry: first!.queue_entry_id })).toMatchObject(approved ? { entry: first!.queue_entry_id } : { out: "taken_back", entry: null });
      if (!approved) {
        // The change touches nothing protected, so the gate arms again under the new version, and that arm is left alone.
        await arm(w);
        expect(await swept(w)).not.toContain(w.workItemId);
      }
    }
  });

  // Before the reconcile wrote the item's own head, a paired item's "queued again" fact carried the public one, and so did whatever a hold recorded on it.
  it("a paired item holding such an older fact with the public head still arms afresh after a take-back", async () => {
    const w = await world(true);
    await leftAndSeenAgain(w);
    await h.admin.query("UPDATE work_item_driver_events SET head_sha = $2 WHERE work_item_id = $1 AND queue_entry_id = 'MQE_again'", [w.workItemId, PUB_HEAD]);
    await question(w);
    expect((await disarm(w, { entry: "MQE_again" })).out).toBe("taken_back");
    await released(w);
    await arm(w);
    expect(await arms(w)).toHaveLength(3);
    await question(w);
    expect(await swept(w)).toContain(w.workItemId);
  });

  // A take-back whose reply is lost and whose removal is never delivered leaves only what the next look finds. The gate then arms the same head again, and that
  // arm must be a fact of its own, or the next hold has nothing new to take back and the held pull request stays armed.
  describe.each([["queue"], ["auto_merge"]] as const)("a %s arm taken back with its reply lost, then the same head armed again", (kind) => {
    it.each(
      (["a spending question", "ask first", "a stop"] as const).flatMap((hold) => [["one plane", hold, false], ["two planes", hold, true]] as const),
    )("the next hold takes it back too (%s, then %s)", async (_l, hold, paired) => {
      const w = await world(paired);
      const auto = kind === "auto_merge";
      const entry = auto ? null : "MQE_kwDOfirst";
      await h.admin.query("UPDATE work_item_driver_events SET code = $2, queue_entry_id = $3 WHERE work_item_id = $1 AND kind = 'merge_enqueued'", [w.workItemId, auto ? "auto_merge" : "queue", entry]);
      await question(w);
      expect((await disarm(w, { auto, entry, lost: true })).out).toBe("could_not");
      expect((await disarm(w, { entry: null })).out).toBe("nothing_armed");
      await released(w);
      await arm(w);
      const second = await arms(w);
      expect(second).toHaveLength(2);
      expect(second[1]!.dedupe_key).not.toBe(second[0]!.dedupe_key);
      if (hold === "a spending question") await question(w);
      else if (hold === "a stop") await stop(w);
      else await askFirst(w);
      // The sweep picks it up: "nothing armed" from the first arm no longer hides the item.
      expect(await swept(w)).toContain(w.workItemId);
      expect(await disarm(w, { entry: second[1]!.queue_entry_id })).toEqual({ out: "taken_back", entry: null });
      // The second hold's own gate ask is on record too.
      expect((await h.admin.query("SELECT reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_dequeued'", [w.workItemId])).rows).toEqual([{ reasons: [hold === "a stop" ? "hold_stopped" : "hold_start"] }]);
      expect((await h.admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'gate_ask_held'", [w.workItemId])).rowCount).toBe(hold === "a stop" ? 1 : 2);
    });
  });

  /** "Ask first": a piece the product launched, in a repository whose dial now asks before a piece starts. */
  async function askFirst(w: World): Promise<void> {
    const owner = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [owner, `${owner}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')", [w.accountId, owner]);
    const parent = randomUUID();
    await h.admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', 99, 'Parent')", [parent, w.accountId, w.repoId]);
    // The parent carries the same Spec, so the piece leaves no private work undone and the hold is the dial's alone.
    await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) SELECT account_id, $2, version, body, body_sha256, created_by_kind, frontmatter FROM spec_versions WHERE work_item_id = $1", [w.workItemId, parent]);
    await h.admin.query("SET session_replication_role = replica");
    try {
      await h.admin.query("UPDATE work_items SET planned_pr_key = 'a', parent_id = $2, gh_number = NULL WHERE id = $1", [w.workItemId, parent]);
    } finally {
      await h.admin.query("SET session_replication_role = DEFAULT");
    }
    await h.admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'system', 'child_launch.released', $2::jsonb)", [w.accountId, JSON.stringify({ child_id: w.workItemId })]);
    await h.admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', 'ask', 'balanced', 1, $3)", [w.accountId, w.repoId, owner]);
  }
});

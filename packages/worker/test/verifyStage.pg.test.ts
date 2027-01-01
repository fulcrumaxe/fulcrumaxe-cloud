import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { readUnfinishedRows, STAGE_TICK_MINUTES } from "@fx/core/src/verify/queue.js";
import { finishVerifyRow, openVerifyAgainRow, saveVerifySettings, startRunning } from "@fx/core/src/verify/rows.js";
import { readItemVerify, VERIFY_MISSED_SENTENCE, VERIFY_NOT_MATCHED_SENTENCE,VERIFY_NOT_OPENED_SENTENCE } from "@fx/core/src/work-items/itemVerify.js";
import { plannedFixture, row as planRow, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { configureErrorReporter } from "@fx/telemetry";
import type { CommitFacts, CommitRelation } from "@fx/core/src/verify/qualify.js";
import { createVerifyStageSweep, INTAKE_HOST_TRIES, INTAKE_PER_PASS, INTAKE_SCAN_MAX, PULL_NOT_OURS, READINESS_CAP_MINUTES, type PublishedPull,type HealthRead, type VerifyHostPort, type VerifyStageCounts, type VerifyTarget } from "../src/verifyStage.js";

/**
 * [pg] D#749 V3a: the verify stage's sweep against a real Postgres, as the runner login, through the real lister and under each account's own tenant. The host (GitHub) and the
 * deployed app are strict fakes: the host refuses what GitHub refuses (a sha that is not 40 or 64 lowercase hex, a pull request number that is not a positive integer, a repository
 * without an owner and name) and answers null for a commit it does not have; the app's reader is handed exactly the base URL the settings name. Time is the database's own: a
 * deadline or a finish time is moved with the table's guard switched off for the test, never waited for.
 */
const A_SHA = "a".repeat(40);
const BASE_URL = "https://app.example";
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const sha = (c: string): string => c.repeat(40);

class FakeHost implements VerifyHostPort {
  merges = new Map<string, string>();
  commits = new Map<string, CommitFacts>();
  relations = new Map<string, CommitRelation>();
  failMerge = new Set<string>();
  throwOnCommit = false;
  calls: string[] = [];
  /** The target of every call, in order: what the host was told about the repository's planes. */
  targets: VerifyTarget[] = [];
  private target(t: VerifyTarget): void {
    if (!t.owner || !t.name || !t.repoId) throw new Error("host: a repository needs an owner and a name");
    if (t.codeRepo != null && (!t.codeRepo.owner || !t.codeRepo.name)) throw new Error("host: a code repository needs an owner and a name");
    this.targets.push(t);
  }
  /** The merged pull requests of code repositories, keyed `owner/name#n`: a pair's two repositories number theirs apart, so `merges` never answers for one. */
  codePulls = new Map<string, { mergeSha: string; branch: string; head: string }>();
  async mergeCommit(t: VerifyTarget, pr: number, published?: PublishedPull): Promise<string | null> {
    this.target(t);
    if (!Number.isInteger(pr) || pr < 1) throw new Error("host: pull request number must be a positive integer");
    this.calls.push(`merge:${pr}`);
    if (this.failMerge.has(t.repoId)) throw new Error("host: unavailable");
    if (t.codeRepo == null) {
      if (published !== undefined) throw new Error("host: one repository has no published pull request");
      return this.merges.get(`${t.repoId}#${pr}`) ?? null;
    }
    const pull = this.codePulls.get(`${t.codeRepo.owner}/${t.codeRepo.name}#${pr}`);
    if (pull === undefined) return null;
    return published !== undefined && pull.branch === published.branch && published.headShas.includes(pull.head) ? pull.mergeSha : PULL_NOT_OURS;
  }
  async commit(t: VerifyTarget, s: string): Promise<CommitFacts | null> {
    this.target(t);
    if (!SHA_RE.test(s)) throw new Error("host: not a commit id");
    this.calls.push(`commit:${s.slice(0, 4)}`);
    if (this.throwOnCommit) throw new Error("host: unavailable");
    return this.commits.get(s) ?? null;
  }
  async relation(t: VerifyTarget, base: string, head: string): Promise<CommitRelation> {
    this.target(t);
    if (!SHA_RE.test(base) || !SHA_RE.test(head)) throw new Error("host: not a commit id");
    this.calls.push(`relation:${base.slice(0, 4)}:${head.slice(0, 4)}`);
    return this.relations.get(`${base}:${head}`) ?? "unknown";
  }
}

describe("the verify stage sweep [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let host: FakeHost;
  let healthUrls: string[];
  let healthAccounts: string[];
  let healthAnswer: HealthRead;
  let readyCalls: Array<{ rowId: string; deployedCommit: string }>;

  const sweep = (extra: Partial<Parameters<typeof createVerifyStageSweep>[0]> = {}) =>
    createVerifyStageSweep({
      ...extra,
      pool: writerPool,
      host,
      health: async (url, who) => {
        healthUrls.push(url);
        healthAccounts.push(who.accountId);
        return healthAnswer;
      },
      ready: async (i) => void readyCalls.push({ rowId: i.row.id, deployedCommit: i.deployedCommit }),
    })();
  const tenant = <T>(who: SeedRefs, fn: (c: PoolClient) => Promise<T>) => withTenant(writerPool, who.accountId, fn);

  /** The test's hand on the intake boundary: the trigger that stamps `enabled_since` is switched off for one statement (it ignores any value a writer supplies). */
  async function forceSince(repoId: string, expr: string): Promise<void> {
    await admin.query("ALTER TABLE verify_settings DISABLE TRIGGER verify_settings_stamp_enabled_since");
    try {
      await admin.query(`UPDATE verify_settings SET enabled_since = ${expr} WHERE repo_id = $1`, [repoId]);
    } finally {
      await admin.query("ALTER TABLE verify_settings ENABLE TRIGGER verify_settings_stamp_enabled_since");
    }
  }
  async function newRepo(who: SeedRefs, settings: { enabled?: boolean; sinceAfterMerge?: boolean; codeRepo?: string } = {}): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', $5)`, [id, who.accountId, who.installationId, Math.floor(Math.random() * 1e9) + 10, `widgets-${id.slice(0, 8)}`]);
    await admin.query(`INSERT INTO verify_settings (repo_id, account_id, enabled, base_url, eligibility) VALUES ($1, $2, $3, $4, 'all')`, [id, who.accountId, settings.enabled ?? true, BASE_URL]);
    if (settings.enabled !== false) await forceSince(id, settings.sinceAfterMerge ? "now() + interval '10 minutes'" : "now() - interval '1 hour'");
    if (settings.codeRepo !== undefined) await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, $3, $4)`, [id, who.accountId, settings.codeRepo, ["private/**"]]);
    return id;
  }
  /** A merged item with the facts a product merge leaves: the transition to merged and the gate's `merged_by_gate` fact naming the pull request. */
  async function mergedItem(who: SeedRefs, repoId: string, pr: number, o: { byProduct?: boolean; mergeSha?: string } = {}): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [id, who.accountId, repoId]);
    // One criterion a person can see, so the row has a journey to deploy for (a Spec with none ends the row at open as `no_visible_journeys`).
    const spec = "1. [ui] The page shows the new button";
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'agent')`, [who.accountId, id, spec]);
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now(), 'webhook', $3)`, [who.accountId, id, `d-${id}`]);
    if (o.byProduct !== false) {
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, $4, 'k')`, [who.accountId, id, sha("1"), pr]);
    }
    if (o.mergeSha !== undefined) host.merges.set(`${repoId}#${pr}`, o.mergeSha);
    return id;
  }
  const rowsOf = async (repoId: string) => (await admin.query(`SELECT id, status, merge_sha, reason_code, deploy_by_order, pr_number FROM verify_rows WHERE repo_id = $1 ORDER BY created_at, id`, [repoId])).rows;
  const ordersOf = async (repoId: string) => (await admin.query(`SELECT id, state, merge_sha, verify_row_id FROM verify_deploy_orders WHERE repo_id = $1 ORDER BY created_at, id`, [repoId])).rows;
  /** The test's hand on the order table: the guard is switched off for one statement (it forbids moving a deadline or a finished order). */
  async function forceOrder(orderId: string, set: string): Promise<void> {
    await admin.query("ALTER TABLE verify_deploy_orders DISABLE TRIGGER verify_deploy_orders_guard");
    try {
      await admin.query(`UPDATE verify_deploy_orders SET ${set} WHERE id = $1`, [orderId]);
    } finally {
      await admin.query("ALTER TABLE verify_deploy_orders ENABLE TRIGGER verify_deploy_orders_guard");
    }
  }
  const succeed = (orderId: string, finishedAgo = "0 minutes") => forceOrder(orderId, `state = 'succeeded', exit_code = 0, finished_at = now() - interval '${finishedAgo}'`);
  /** A verified-qualifying world: one product-merged item, its row deployed by an order that succeeded. Returns what a test needs. */
  async function deployed(who: SeedRefs, o: { finishedAgo?: string; mergeSha?: string } = {}) {
    const repo = await newRepo(who);
    const mergeSha = o.mergeSha ?? sha("c");
    await mergedItem(who, repo, 7, { mergeSha });
    await sweep();
    const order = (await ordersOf(repo))[0]!;
    await succeed(order.id, o.finishedAgo);
    return { repo, mergeSha, orderId: order.id as string, row: (await rowsOf(repo))[0]! };
  }
  const SYNC = (hex: string) => `Sync private main with code-plane/main (${hex})`;
  /** The platform's record of the item's public pull request, as the publish step leaves it after the merge. Returns its branch and head. */
  async function publishRecord(who: SeedRefs, repoId: string, itemId: string, number: number): Promise<{ branch: string; head: string }> {
    const head = sha("7");
    const { rows } = await admin.query<{ branch: string }>(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url)
       VALUES ($1, $2, $3, 'acme/widgets-public', $4, 'pr_merged', $5, $6, $7, $8) RETURNING branch`,
      [who.accountId, itemId, repoId, "a".repeat(64), head, sha("8"), number, `https://github.com/acme/widgets-public/pull/${number}`],
    );
    return { branch: rows[0]!.branch, head };
  }
  /** A merged item of a pair: the item's own pull request `own`, the public one `number` in the code repository, merged as `mergeSha`. */
  async function mergedPairItem(who: SeedRefs, repoId: string, own: number, number: number, mergeSha: string): Promise<{ id: string; branch: string; head: string }> {
    const id = await mergedItem(who, repoId, own);
    const record = await publishRecord(who, repoId, id, number);
    host.codePulls.set(`acme/widgets-public#${number}`, { mergeSha, ...record });
    return { id, ...record };
  }
  const notMatched = async (itemId: string) => (await admin.query(`SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'verify_unverified' AND code = 'merge_not_matched'`, [itemId])).rows.length;
  const card = (who: SeedRefs, itemId: string) => tenant(who, (c) => readItemVerify(c, itemId));

  describe("a pair's pull requests carry different numbers", () => {
    it("the check is opened from the public pull request's merge commit, never from the code repository's pull request of the item's own number", async () => {
      const repo = await newRepo(a, { codeRepo: "acme/widgets-public" });
      // Someone else's pull request in the public repository carries the item's own number.
      host.codePulls.set("acme/widgets-public#101", { mergeSha: sha("f"), branch: "someone/else", head: sha("e") });
      const item = await mergedPairItem(a, repo, 101, 102, sha("2"));
      expect(await sweep()).toMatchObject({ opened: 1, no_merge_commit: 0 });
      expect(host.calls.filter((c) => c.startsWith("merge:"))).toEqual(["merge:102"]);
      expect(await rowsOf(repo)).toMatchObject([{ merge_sha: sha("2"), pr_number: 101 }]);
      expect(await notMatched(item.id)).toBe(0);
    });

    it.each([
      ["another branch", { branch: "someone/else" }],
      ["a head the platform never sent", { head: sha("e") }],
    ])("a pull request from %s is not the item's: no check, said once, and the card says so at once", async (_name, change) => {
      const repo = await newRepo(a, { codeRepo: "acme/widgets-public" });
      const item = await mergedPairItem(a, repo, 101, 102, sha("2"));
      host.codePulls.set("acme/widgets-public#102", { mergeSha: sha("2"), branch: item.branch, head: item.head, ...change });
      expect(await sweep()).toMatchObject({ opened: 0, no_merge_commit: 1 });
      await sweep();
      expect(await rowsOf(repo)).toEqual([]);
      expect(await notMatched(item.id)).toBe(1);
      expect(await card(a, item.id)).toMatchObject({ status: "pending", pr_number: 101, not_opened: { sentence: VERIFY_NOT_MATCHED_SENTENCE } });
    });

    // The gate's own fact: the private head in the column, the public head it sent in the key.
    it.each(["merge_enqueued", "merged"])("a head the merge gate sent to GitHub (%s) is the item's", async (outcome) => {
      const repo = await newRepo(a, { codeRepo: "acme/widgets-public" });
      const item = await mergedPairItem(a, repo, 101, 102, sha("2"));
      host.codePulls.set("acme/widgets-public#102", { mergeSha: sha("2"), branch: item.branch, head: sha("e") });
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', $3, $4, 101, $5)`, [a.accountId, item.id, outcome, sha("1"), `${sha("1")}:${sha("e")}:${outcome}`]);
      expect(await sweep()).toMatchObject({ opened: 1 });
    });

    it("a head a person queued on GitHub, with their own commit, is not the item's", async () => {
      const repo = await newRepo(a, { codeRepo: "acme/widgets-public" });
      const item = await mergedPairItem(a, repo, 101, 102, sha("2"));
      host.codePulls.set("acme/widgets-public#102", { mergeSha: sha("2"), branch: item.branch, head: sha("e") });
      // What the webhook writes for any entry of GitHub's queue.
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_enqueued', 'queue', $3, 102, $4)`, [a.accountId, item.id, sha("e"), `enqueued:${sha("e")}`]);
      expect(await sweep()).toMatchObject({ opened: 0, no_merge_commit: 1 });
      expect(await card(a, item.id)).toMatchObject({ not_opened: { sentence: VERIFY_NOT_MATCHED_SENTENCE } });
    });

    it("merges that could not be matched step back, so they never hold up newer ones", async () => {
      const repo = await newRepo(a, { codeRepo: "acme/widgets-public" });
      for (let n = 0; n < INTAKE_SCAN_MAX; n++) await mergedItem(a, repo, 200 + n);
      const newer = await mergedPairItem(a, repo, 101, 102, sha("2"));
      await sweep();
      expect(await rowsOf(repo)).toEqual([]);
      await sweep();
      expect(await rowsOf(repo)).toMatchObject([{ merge_sha: sha("2"), pr_number: 101 }]);
      expect(await notMatched(newer.id)).toBe(0);
    });

    it("with no publish record, or with the pairing gone, the host is not asked for any number and nothing is verified", async () => {
      const paired = await newRepo(a, { codeRepo: "acme/widgets-public" });
      const unrecorded = await mergedItem(a, paired, 101);
      const unpairedSince = await newRepo(b);
      const recorded = await mergedItem(b, unpairedSince, 101, { mergeSha: sha("1") });
      await publishRecord(b, unpairedSince, recorded, 102);
      await sweep();
      expect(host.calls).toEqual([]);
      expect([await notMatched(unrecorded), await notMatched(recorded)]).toEqual([1, 1]);
      expect([...(await rowsOf(paired)), ...(await rowsOf(unpairedSince))]).toEqual([]);
    });

    it("a merge with no check half an hour on says so on the card; a younger one says nothing yet", async () => {
      const repo = await newRepo(a);
      await forceSince(repo, "now() - interval '2 hours'");
      const item = await mergedItem(a, repo, 5);
      await sweep();
      expect(await card(a, item)).toBeNull();
      await admin.query("ALTER TABLE work_item_transitions DISABLE TRIGGER USER");
      try {
        await admin.query("UPDATE work_item_transitions SET at = now() - interval '31 minutes', created_at = now() - interval '31 minutes' WHERE work_item_id = $1", [item]);
      } finally {
        await admin.query("ALTER TABLE work_item_transitions ENABLE TRIGGER USER");
      }
      expect(await card(a, item)).toMatchObject({ status: "pending", pr_number: 5, not_opened: { sentence: VERIFY_NOT_OPENED_SENTENCE } });
    });
  });

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await writerPool.end();
  });
  beforeEach(async () => {
    // Every case starts with verification off everywhere (the real lister then names only what the case switches on) and nothing open.
    await admin.query("UPDATE verify_settings SET enabled = false");
    host = new FakeHost();
    healthUrls = [];
    healthAccounts = [];
    healthAnswer = { kind: "ok", commit: null };
    readyCalls = [];
  });

  describe("off by default and intake", () => {
    it("with verification off nothing is listed, opened, ordered or read, even with a merged item waiting", async () => {
      const repo = await newRepo(a, { enabled: false });
      await mergedItem(a, repo, 5, { mergeSha: sha("a") });
      const counts = await sweep();
      expect(counts).toMatchObject({ listed: 0, opened: 0, ordered: 0, active: 0 });
      expect(host.calls).toEqual([]);
      expect(healthUrls).toEqual([]);
      expect(await rowsOf(repo)).toEqual([]);
      expect(await ordersOf(repo)).toEqual([]);
    });

    it("a merged item the product merged enters verify under V1's rules: one row, journeys written, the merge commit from the host, the deploy started by an order", async () => {
      const repo = await newRepo(a);
      const item = await mergedItem(a, repo, 7, { mergeSha: sha("b") });
      const counts = await sweep();
      expect(counts).toMatchObject({ opened: 1, ordered: 1, active: 1 });
      const [row] = await rowsOf(repo);
      expect(row).toMatchObject({ status: "deploying", merge_sha: sha("b"), pr_number: 7, deploy_by_order: true });
      const journeys = (await admin.query(`SELECT journeys, work_item_id FROM verify_rows WHERE id = $1`, [row.id])).rows[0];
      expect(journeys.work_item_id).toBe(item);
      expect(Array.isArray(journeys.journeys)).toBe(true);
      expect(await ordersOf(repo)).toEqual([{ id: expect.any(String), state: "pending", merge_sha: sha("b"), verify_row_id: row.id }]);
    });

    it("a replay of the pass makes no second row, no second batch and no second order", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 7, { mergeSha: sha("b") });
      await sweep();
      const again = await sweep();
      await sweep();
      expect(again).toMatchObject({ opened: 0, ordered: 0, waiting: 1 });
      expect(await rowsOf(repo)).toHaveLength(1);
      expect(await ordersOf(repo)).toHaveLength(1);
      expect((await admin.query(`SELECT 1 FROM verify_batches WHERE repo_id = $1`, [repo])).rowCount).toBe(1);
    });

    it("an item a person merged (no gate fact), one that merged before verification was switched on, and a merge the host cannot name yet are not opened; the last is tried again", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1, { byProduct: false, mergeSha: sha("1") });
      expect((await sweep()).opened).toBe(0);
      const late = await newRepo(a, { sinceAfterMerge: true });
      await mergedItem(a, late, 2, { mergeSha: sha("2") });
      expect((await sweep()).opened).toBe(0);
      expect(await rowsOf(late)).toEqual([]);
      const pending = await newRepo(a);
      await mergedItem(a, pending, 3);
      const first = await sweep();
      expect(first).toMatchObject({ opened: 0, no_merge_commit: 1 });
      host.merges.set(`${pending}#3`, sha("3"));
      expect((await sweep()).opened).toBe(1);
    });

    it("a host that answers with something that is not a commit id opens nothing", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 4, { mergeSha: "HEAD" });
      const counts = await sweep();
      expect(counts).toMatchObject({ opened: 0, no_merge_commit: 1 });
      expect(await rowsOf(repo)).toEqual([]);
    });
  });

  describe("one deploy at a time, one order per batch", () => {
    it("two merges that arrive together open two rows but only the older one is deployed; the next starts when the first has finished", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 10, { mergeSha: sha("d") });
      await new Promise((r) => setTimeout(r, 5));
      await mergedItem(a, repo, 11, { mergeSha: sha("e") });
      const counts = await sweep();
      expect(counts).toMatchObject({ opened: 2, ordered: 1, active: 1 });
      expect((await rowsOf(repo)).map((r) => r.status)).toEqual(["deploying", "pending"]);
      expect(await ordersOf(repo)).toHaveLength(1);
      // The first ends (its order failed); the second now gets its own order.
      await forceOrder((await ordersOf(repo))[0]!.id, "state = 'failed', failure_code = 'timeout', finished_at = now()");
      await sweep();
      expect((await rowsOf(repo)).map((r) => r.status)).toEqual(["unverified", "deploying"]);
      expect(await ordersOf(repo)).toHaveLength(2);
    });

    it("is tenant scoped: each account's repository is read and ordered under its own tenant, and a pass over both mixes nothing", async () => {
      const ra = await newRepo(a);
      const rb = await newRepo(b);
      await mergedItem(a, ra, 20, { mergeSha: sha("a") });
      await mergedItem(b, rb, 20, { mergeSha: sha("b") });
      await sweep();
      expect((await ordersOf(ra)).map((o) => o.merge_sha)).toEqual([sha("a")]);
      expect((await ordersOf(rb)).map((o) => o.merge_sha)).toEqual([sha("b")]);
      expect((await tenant(a, (c) => c.query(`SELECT repo_id FROM verify_rows`))).rows.every((r) => r.repo_id !== rb)).toBe(true);
      expect((await tenant(b, (c) => c.query(`SELECT repo_id FROM verify_rows`))).rows.every((r) => r.repo_id !== ra)).toBe(true);
    });

    it("a repository that fails never holds up the next one, and the failure is counted", async () => {
      const bad = await newRepo(a);
      const good = await newRepo(b);
      await mergedItem(a, bad, 1, { mergeSha: sha("1") });
      await mergedItem(b, good, 1, { mergeSha: sha("2") });
      host.failMerge.add(bad);
      const counts = await sweep();
      expect(counts.failed).toBe(1);
      expect(await ordersOf(good)).toHaveLength(1);
      expect(await rowsOf(bad)).toEqual([]);
    });

    it("another pass holding the sweep's lock makes this one a no-op that says so", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1, { mergeSha: sha("1") });
      const holder = await adminPool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('fx:verify_stage_sweep', 0))");
        expect(await sweep()).toMatchObject({ idle: "busy", listed: 0, opened: 0 });
        expect(await rowsOf(repo)).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      expect((await sweep()).opened).toBe(1);
    });

    it("a row that is already running belongs to the tester: the pass leaves it and starts nothing behind it", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1, { mergeSha: sha("1") });
      await sweep();
      const row = (await rowsOf(repo))[0]!;
      await admin.query(`UPDATE verify_rows SET status = 'running', method = 'chrome_runner', deployed_commit = $2, started_at = now() WHERE id = $1`, [row.id, sha("1")]);
      await mergedItem(a, repo, 2, { mergeSha: sha("2") });
      const counts = await sweep();
      expect(counts).toMatchObject({ opened: 1, ordered: 0, waiting: 1 });
      expect((await rowsOf(repo)).map((r) => r.status)).toEqual(["running", "pending"]);
    });
  });

  describe("a deploy that does not happen stops the row with a plain reason", () => {
    it("an order no runner took before its deadline lapses, and the row ends unverified deploy_failed", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1, { mergeSha: sha("1") });
      await sweep();
      const order = (await ordersOf(repo))[0]!;
      expect(await sweep()).toMatchObject({ waiting: 1 });
      await forceOrder(order.id, "deadline_at = now() - interval '1 minute'");
      const counts = await sweep();
      expect(counts).toMatchObject({ unverified: 1, active: 0 });
      expect((await rowsOf(repo))[0]).toMatchObject({ status: "unverified", reason_code: "deploy_failed" });
      expect((await ordersOf(repo))[0]!.state).toBe("expired");
      expect((await sweep()).active).toBe(0);
    });

    it("an order a runner claimed and then vanished from lapses the same way, but one with a live lease past its deadline is left to finish", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1, { mergeSha: sha("1") });
      await sweep();
      const order = (await ordersOf(repo))[0]!;
      const runnerId = await insertRunner(admin, a.accountId, a.userId);
      await forceOrder(order.id, `state = 'claimed', runner_id = '${runnerId}', lease_generation = 1, attempts = 1, lease_expires_at = now() + interval '5 minutes', deadline_at = now() - interval '1 minute'`);
      expect(await sweep()).toMatchObject({ waiting: 1, unverified: 0 });
      expect((await rowsOf(repo))[0]!.status).toBe("deploying");
      await forceOrder(order.id, "lease_expires_at = now() - interval '1 minute'");
      expect(await sweep()).toMatchObject({ unverified: 1 });
      expect((await rowsOf(repo))[0]).toMatchObject({ status: "unverified", reason_code: "deploy_failed" });
    });

    it("an order the runner reported failed, and one that was called off, end the row deploy_failed", async () => {
      for (const set of ["state = 'failed', failure_code = 'exit_nonzero', exit_code = 2, output_tail = 'boom', finished_at = now()", "state = 'cancelled', finished_at = now()"]) {
        const repo = await newRepo(a);
        await mergedItem(a, repo, 1, { mergeSha: sha("1") });
        await sweep();
        await forceOrder((await ordersOf(repo))[0]!.id, set);
        await sweep();
        expect((await rowsOf(repo))[0], set).toMatchObject({ status: "unverified", reason_code: "deploy_failed" });
        expect(readyCalls).toEqual([]);
      }
    });
  });

  describe("readiness: the app must report a commit that qualifies", () => {
    it("the merge commit itself is ready: the next stage is handed the row and the commit, and the health read used exactly the settings' base URL", async () => {
      const w = await deployed(a);
      healthAnswer = { kind: "ok", commit: w.mergeSha };
      const counts = await sweep();
      expect(counts).toMatchObject({ ready: 1, unverified: 0 });
      expect(readyCalls).toEqual([{ rowId: w.row.id, deployedCommit: w.mergeSha }]);
      expect(healthUrls).toEqual([BASE_URL]);
      // The reader is told whose row this is (it decides on that whether our protection bypass may be sent).
      expect(healthAccounts).toEqual([a.accountId]);
      expect(host.calls.filter((c) => c.startsWith("commit"))).toEqual([]);
    });

    it("a genuine sync commit whose second parent IS the merge commit is ready on ONE host call (the commit): the relation is asked only when the ids differ", async () => {
      const w = await deployed(a);
      const deployedSha = sha("5");
      host.commits.set(deployedSha, { parents: [sha("9"), w.mergeSha], message: SYNC(w.mergeSha.slice(0, 12)) });
      healthAnswer = { kind: "ok", commit: deployedSha };
      host.calls = [];
      expect((await sweep()).ready).toBe(1);
      expect(host.calls).toEqual([`commit:${deployedSha.slice(0, 4)}`]);
      expect(readyCalls.map((c) => c.rowId)).toEqual([w.row.id]);
    });

    it("a genuine sync commit naming a descendant of the merge commit is ready; the relation is read from the host, never from the message, and only because the ids differ", async () => {
      const later = await deployed(b, { mergeSha: sha("c") });
      const deployedSha = sha("5");
      const newer = sha("7");
      host.commits.set(deployedSha, { parents: [sha("9"), newer], message: SYNC("7".repeat(12)) });
      host.relations.set(`${later.mergeSha}:${newer}`, "ahead");
      healthAnswer = { kind: "ok", commit: deployedSha };
      host.calls = [];
      expect((await sweep()).ready).toBe(1);
      expect(host.calls).toEqual([`commit:${deployedSha.slice(0, 4)}`, `relation:${later.mergeSha.slice(0, 4)}:${newer.slice(0, 4)}`]);
      expect(readyCalls.map((c) => c.rowId)).toEqual([later.row.id]);
    });

    it("a second parent that shares only the 12 hex the message names is a different commit: it is not accepted on the prefix, the host is asked how they relate, and only ahead qualifies", async () => {
      const w = await deployed(a);
      const deployedSha = sha("5");
      const colliding = w.mergeSha.slice(0, 12) + "f".repeat(28);
      host.commits.set(deployedSha, { parents: [sha("9"), colliding], message: SYNC(w.mergeSha.slice(0, 12)) });
      healthAnswer = { kind: "ok", commit: deployedSha };
      for (const relation of ["unknown", "identical", "diverged", "behind"] as const) {
        host.relations.set(`${w.mergeSha}:${colliding}`, relation);
        host.calls = [];
        expect(await sweep(), relation).toMatchObject({ ready: 0, waiting: 1, not_qualified: { [`relation_${relation}`]: 1 } });
        expect(host.calls, relation).toEqual([`commit:${deployedSha.slice(0, 4)}`, `relation:${w.mergeSha.slice(0, 4)}:${colliding.slice(0, 4)}`]);
      }
      expect(readyCalls).toEqual([]);
      host.relations.set(`${w.mergeSha}:${colliding}`, "ahead");
      expect((await sweep()).ready).toBe(1);
    });

    it("a commit that only looks like a sync commit is never trusted: a copied message on a one-parent commit, a second parent that is not the commit the message names, three parents, and a relation the host calls diverged", async () => {
      const w = await deployed(a, { finishedAgo: "1 minute" });
      const d = sha("5");
      healthAnswer = { kind: "ok", commit: d };
      const msg = SYNC(w.mergeSha.slice(0, 12));
      const forged: CommitFacts[] = [
        { parents: [sha("9")], message: msg },
        { parents: [sha("9"), sha("8")], message: msg },
        { parents: [sha("9"), w.mergeSha, sha("8")], message: msg },
        { parents: [sha("8"), sha("8")], message: msg },
      ];
      for (const facts of forged) {
        host.commits.set(d, facts);
        const counts = await sweep();
        expect(counts, JSON.stringify(facts.parents)).toMatchObject({ ready: 0, waiting: 1, not_qualified: { not_sync_commit: 1 } });
      }
      host.commits.set(d, { parents: [sha("9"), sha("6")], message: SYNC("6".repeat(12)) });
      host.relations.set(`${w.mergeSha}:${sha("6")}`, "diverged");
      expect(await sweep()).toMatchObject({ ready: 0, waiting: 1 });
      expect(readyCalls).toEqual([]);
    });

    it("a commit the host does not have, and a host that cannot answer, keep waiting; the cap then ends the row commit_not_deployed", async () => {
      const w = await deployed(a);
      healthAnswer = { kind: "ok", commit: sha("5") };
      expect(await sweep()).toMatchObject({ waiting: 1, ready: 0, not_qualified: { no_commit: 1 } });
      host.throwOnCommit = true;
      expect(await sweep()).toMatchObject({ waiting: 1, ready: 0, failed: 0, not_qualified: { host_error: 1 } });
      host.throwOnCommit = false;
      await forceOrder(w.orderId, `finished_at = now() - interval '${READINESS_CAP_MINUTES + 1} minutes'`);
      const stages: string[] = [];
      configureErrorReporter({ service: "test", write: () => undefined, sink: { record: (e) => void stages.push(e.stage) } });
      try {
        expect(await sweep()).toMatchObject({ unverified: 1 });
      } finally {
        configureErrorReporter({ service: "worker" });
      }
      expect((await rowsOf(w.repo))[0]).toMatchObject({ status: "unverified", reason_code: "commit_not_deployed" });
      // The end names the step that said no last, as a closed label.
      expect(stages).toEqual(["verify_stage.nq.no_commit"]);
    });

    it("the 11-13 shape: a genuine sync commit naming a descendant, with a relation the host could not read, waits on relation_unknown and ends naming it; read again, ahead qualifies", async () => {
      const w = await deployed(a);
      const d = sha("5");
      const newer = sha("6");
      host.commits.set(d, { parents: [sha("9"), newer], message: SYNC(newer.slice(0, 12)) });
      healthAnswer = { kind: "ok", commit: d };
      expect(await sweep()).toMatchObject({ ready: 0, waiting: 1, not_qualified: { relation_unknown: 1 } });
      await forceOrder(w.orderId, `finished_at = now() - interval '${READINESS_CAP_MINUTES + 1} minutes'`);
      const stages: string[] = [];
      configureErrorReporter({ service: "test", write: () => undefined, sink: { record: (e) => void stages.push(e.stage) } });
      try {
        expect(await sweep()).toMatchObject({ unverified: 1 });
      } finally {
        configureErrorReporter({ service: "worker" });
      }
      expect(stages).toEqual(["verify_stage.nq.relation_unknown"]);
      expect((await rowsOf(w.repo))[0]).toMatchObject({ reason_code: "commit_not_deployed" });
    });

    it("an app that answers with no commit keeps waiting, then ends commit_not_deployed; one that never answers ends deployment_unreachable; inside the cap neither ends", async () => {
      const noCommit = await deployed(a);
      healthAnswer = { kind: "ok", commit: null };
      expect(await sweep()).toMatchObject({ waiting: 1, unverified: 0 });
      await forceOrder(noCommit.orderId, `finished_at = now() - interval '${READINESS_CAP_MINUTES + 1} minutes'`);
      await sweep();
      expect((await rowsOf(noCommit.repo))[0]).toMatchObject({ reason_code: "commit_not_deployed" });

      const dead = await deployed(b);
      healthAnswer = { kind: "unreachable" };
      expect(await sweep()).toMatchObject({ waiting: 1, unverified: 0 });
      await forceOrder(dead.orderId, `finished_at = now() - interval '${READINESS_CAP_MINUTES + 1} minutes'`);
      await sweep();
      expect((await rowsOf(dead.repo))[0]).toMatchObject({ status: "unverified", reason_code: "deployment_unreachable" });
    });

    it("with no next stage wired, a qualified row stays deploying and is read again next tick", async () => {
      const w = await deployed(a);
      healthAnswer = { kind: "ok", commit: w.mergeSha };
      const counts = await createVerifyStageSweep({ pool: writerPool, host, health: async () => healthAnswer })();
      expect(counts).toMatchObject({ ready: 1, active: 1 });
      expect((await rowsOf(w.repo))[0]!.status).toBe("deploying");
    });
  });

  describe("a check made in parts", () => {
    /** A row between two parts, its deploy and its first part both hours old. */
    async function betweenParts(who: SeedRefs, commit: string) {
      const { repo, row } = await deployed(who, { finishedAgo: "3 hours" });
      const part = JSON.stringify([{ at: new Date(Date.now() - 3 * 3_600_000).toISOString(), commit, run_id: randomUUID(), status: "verified", reason: null, detail: null, account_check: null, result: [] }]);
      await admin.query("ALTER TABLE verify_rows DISABLE TRIGGER USER");
      try {
        await admin.query("UPDATE verify_rows SET status = 'pending', parts = $2::jsonb WHERE id = $1", [row.id, part]);
      } finally {
        await admin.query("ALTER TABLE verify_rows ENABLE TRIGGER USER");
      }
      readyCalls.length = 0;
      return { repo, row };
    }

    /** Writes what only the stage's own moves write, with the row's triggers off. */
    async function force(sql: string, params: unknown[]) {
      await admin.query("ALTER TABLE verify_rows DISABLE TRIGGER USER");
      try {
        await admin.query(sql, params);
      } finally {
        await admin.query("ALTER TABLE verify_rows ENABLE TRIGGER USER");
      }
    }
    const partsEndedAgo = (rowId: string, hoursAgo: number[]) =>
      force("UPDATE verify_rows SET parts = $2::jsonb WHERE id = $1", [rowId, JSON.stringify(hoursAgo.map((h) => ({ at: new Date(Date.now() - h * 3_600_000).toISOString(), commit: sha("c"), run_id: randomUUID(), status: "verified", reason: null, detail: null, account_check: null, result: [] })))]);
    /** A row between parts, and a later merge of the same repository. The last part is dated a little ahead, so that without its place the row would be behind that merge. */
    async function withAWaitingRow(hoursAgo: number[]) {
      const made = await betweenParts(a, sha("c"));
      await partsEndedAgo(made.row.id, hoursAgo);
      await mergedItem(a, made.repo, 8, { mergeSha: sha("d") });
      healthAnswer = { kind: "ok", commit: sha("c") };
      return made;
    }
    const deployedOrAsked = async (repo: string, rowId: string) => ({ orders: (await ordersOf(repo)).length, asked: readyCalls.some((c) => c.rowId === rowId) });

    it("keeps a check in parts first in line: no other merge is deployed while it goes on", async () => {
      const { repo, row } = await withAWaitingRow([1.5, 0.5, -0.01]);
      await sweep();
      await sweep();
      expect(await deployedOrAsked(repo, row.id)).toEqual({ orders: 1, asked: true });
    });

    it("counts its place from the end of the first part, which later parts and a repeat do not extend", async () => {
      const { repo, row } = await withAWaitingRow([2.1, 0.5, -0.01]);
      await sweep();
      await sweep();
      expect(await deployedOrAsked(repo, row.id)).toEqual({ orders: 2, asked: false });
    });

    it.each(["daily_cap", "daily_count", "needs_sign_in"])("steps back at once when it waits for %s", async (reason) => {
      const { repo, row } = await withAWaitingRow([-0.01]);
      await force("UPDATE verify_rows SET hold_reason = $2, hold_since = now() WHERE id = $1", [row.id, reason]);
      await sweep();
      expect(await deployedOrAsked(repo, row.id)).toEqual({ orders: 2, asked: false });
    });

    it.each([
      ["today", "now()", 2],
      ["yesterday", "now() - interval '1 day'", 1],
    ])("puts a row held for the daily amount behind the others for that day only (held %s)", async (_when, since, orders) => {
      const { repo, row } = await deployed(a);
      await mergedItem(a, repo, 8, { mergeSha: sha("d") });
      await force(`UPDATE verify_rows SET hold_reason = 'daily_cap', hold_since = ${since} WHERE id = $1`, [row.id]);
      healthAnswer = { kind: "ok", commit: sha("c") };
      await sweep();
      expect((await ordersOf(repo)).length).toBe(orders);
    });

    it("gives a part-way row its turn again the day after a daily wait, however many merges have arrived since", async () => {
      const { repo, row } = await withAWaitingRow([30, 26]);
      await mergedItem(a, repo, 9, { mergeSha: sha("e") });
      await force("UPDATE verify_rows SET hold_reason = 'daily_cap', hold_since = now() - interval '1 day' WHERE id = $1", [row.id]);
      await sweep();
      await sweep();
      expect(await deployedOrAsked(repo, row.id)).toEqual({ orders: 1, asked: true });
    });

    it.each([
      ["has just begun to wait", 1, 2, false],
      ["has waited long enough to be looked at again", 31, 1, true],
      ["was looked at and still waits", 47, 2, false],
    ])("a part-way row that %s for a sign-in (%i min)", async (_label, minutes, orders, asked) => {
      const { repo, row } = await withAWaitingRow([3]);
      await force("UPDATE verify_rows SET status = 'deploying', method = 'playwright_sandbox', hold_reason = 'needs_sign_in', hold_since = now() - make_interval(mins => $2) WHERE id = $1", [row.id, minutes]);
      await sweep();
      await sweep();
      expect(await deployedOrAsked(repo, row.id)).toEqual({ orders, asked });
    });

    it.each([0, 1, 7, 14])("gives a held part-way row a turn in every hour of ticks 15 minutes apart, shifted by %i", async (shift) => {
      const { repo, row } = await withAWaitingRow([3]);
      await force("UPDATE verify_rows SET status = 'deploying', method = 'playwright_sandbox', hold_reason = 'needs_sign_in', hold_since = now() WHERE id = $1", [row.id]);
      const back: boolean[] = [];
      for (let tick = 0; tick < 24; tick++) {
        await force("UPDATE verify_rows SET hold_since = now() - make_interval(mins => $2) WHERE id = $1", [row.id, tick * STAGE_TICK_MINUTES + shift]);
        back.push((await readUnfinishedRows(admin, a.accountId, repo)).find((r) => r.id === row.id)!.steps_back!);
      }
      // Behind the others at first, then never more than three ticks in a row.
      expect(back.slice(0, 2)).toEqual([true, true]);
      expect(back.map((v) => (v ? "b" : "t")).join("")).not.toContain("bbbb");
      expect(back).toContain(false);
    });

    it("counts the stage's tick as the cron is scheduled", () => {
      const vercel = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "apps", "web", "vercel.json"), "utf8")) as { schedules: Record<string, { schedule: string }> };
      expect(vercel.schedules["proposal-verify-sweep"]!.schedule).toBe(`*/${STAGE_TICK_MINUTES} * * * *`);
    });

    it("deploys for no waiting row once today's checks are used up, says why on each, and deploys again when they are not", async () => {
      const repo = await newRepo(a);
      for (const [pr, hex] of [[7, "c"], [8, "d"], [9, "e"]] as const) await mergedItem(a, repo, pr, { mergeSha: sha(hex) });
      for (let i = 0; i < 5; i++) await sweep({ dailyHold: async () => "daily_count" });
      expect(await ordersOf(repo)).toEqual([]);
      expect((await admin.query("SELECT DISTINCT hold_reason, status FROM verify_rows WHERE repo_id = $1", [repo])).rows).toEqual([{ hold_reason: "daily_count", status: "pending" }]);
      await sweep({ dailyHold: async () => null });
      expect(await ordersOf(repo)).toHaveLength(1);
    });

    it("starts the next part when a later merge is deployed, on a repository with one plane", async () => {
      const { row } = await betweenParts(a, sha("c"));
      healthAnswer = { kind: "ok", commit: sha("d") };
      host.relations.set(`${sha("c")}:${sha("d")}`, "ahead");
      await sweep();
      await sweep();
      expect(readyCalls).toContainEqual({ rowId: row.id, deployedCommit: sha("d") });
    });

    it("counts the wait for the app from the first read that does not qualify, not from the last part's end", async () => {
      const { repo, row } = await betweenParts(a, sha("c"));
      healthAnswer = { kind: "unreachable" };
      await sweep();
      await sweep();
      expect((await rowsOf(repo))[0]).toMatchObject({ status: "deploying" });
      // The first failed read is now past the limit.
      await admin.query("UPDATE verify_rows SET app_wait_since = now() - interval '3 hours' WHERE id = $1", [row.id]);
      await sweep();
      expect((await rowsOf(repo))[0]).toMatchObject({ reason_code: "deployment_unreachable" });
    });

    it("is deployed again between parts on the order that already ran, and handed to the next stage with no second order", async () => {
      healthAnswer = { kind: "ok", commit: sha("c") };
      const { repo, row } = await deployed(a, { finishedAgo: "3 hours" });
      // As after a first part: the row waits again, its part recorded just now, so the wait for the app is counted from here and not from the old deploy.
      const part = JSON.stringify([{ at: new Date().toISOString(), commit: sha("c"), run_id: randomUUID(), status: "verified", reason: null, detail: null, account_check: null, result: [] }]);
      await admin.query("ALTER TABLE verify_rows DISABLE TRIGGER USER");
      try {
        await admin.query("UPDATE verify_rows SET status = 'pending', parts = $2::jsonb WHERE id = $1", [row.id, part]);
      } finally {
        await admin.query("ALTER TABLE verify_rows ENABLE TRIGGER USER");
      }
      readyCalls.length = 0;
      await sweep();
      await sweep();
      expect(await ordersOf(repo)).toHaveLength(1);
      expect((await rowsOf(repo))[0]).toMatchObject({ status: "deploying" });
      expect(readyCalls.map((c) => c.rowId)).toContain(row.id);
    });
  });

  describe("the undo path", () => {
    it("switching verification off ends the rows that never started and calls off their orders; the next pass lists nothing and a runner could claim nothing", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1, { mergeSha: sha("1") });
      await sweep();
      expect((await ordersOf(repo))[0]!.state).toBe("pending");
      const saved = await withTenant(writerPool, a.accountId, a.userId, (c) => saveVerifySettings(c, a.accountId, repo, a.userId, { enabled: false }));
      expect(saved.endedRows).toHaveLength(1);
      expect((await rowsOf(repo))[0]).toMatchObject({ status: "unverified", reason_code: "verify_disabled" });
      expect((await ordersOf(repo))[0]!.state).toBe("cancelled");
      expect(await sweep()).toMatchObject({ listed: 0, active: 0 });
    });

    it("turning it back on starts clean: the merge from while it was off is not verified late, a new merge is", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1, { mergeSha: sha("1") });
      const off = await withTenant(writerPool, a.accountId, a.userId, (c) => saveVerifySettings(c, a.accountId, repo, a.userId, { enabled: false }));
      expect(off.settings.enabled).toBe(false);
      expect((await admin.query(`SELECT enabled_since FROM verify_settings WHERE repo_id = $1`, [repo])).rows[0]!.enabled_since).toBeNull();
      await mergedItem(a, repo, 2, { mergeSha: sha("2") });
      await new Promise((r) => setTimeout(r, 20));
      await withTenant(writerPool, a.accountId, a.userId, (c) => saveVerifySettings(c, a.accountId, repo, a.userId, { enabled: true }));
      await new Promise((r) => setTimeout(r, 20));
      await mergedItem(a, repo, 3, { mergeSha: sha("3") });
      await sweep();
      expect((await rowsOf(repo)).map((r) => r.pr_number)).toEqual([3]);
    });
  });

  describe("the intake boundary is when verification was switched on, not when it was last saved", () => {
    const sinceOf = async (repo: string) => (await admin.query<{ s: Date | null; u: Date }>(`SELECT enabled_since AS s, updated_at AS u FROM verify_settings WHERE repo_id = $1`, [repo])).rows[0]!;

    it("a save while enabled (editing standing journeys, the label, or saving the form again) does not drop a merge that was waiting for its commit, and leaves the stamp alone", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1);
      expect(await sweep()).toMatchObject({ opened: 0, no_merge_commit: 1 });
      const before = await sinceOf(repo);
      await new Promise((r) => setTimeout(r, 20));
      for (const patch of [{ standingJourneys: [{ id: "sign_in", text: "A person can sign in." }] }, { testAccountLabel: "tester" }, {}]) {
        await withTenant(writerPool, a.accountId, a.userId, (c) => saveVerifySettings(c, a.accountId, repo, a.userId, patch));
      }
      const after = await sinceOf(repo);
      expect(after.u.getTime()).toBeGreaterThan(before.u.getTime());
      expect(after.s!.getTime()).toBe(before.s!.getTime());
      host.merges.set(`${repo}#1`, sha("1"));
      expect(await sweep()).toMatchObject({ opened: 1 });
      expect((await rowsOf(repo)).map((r) => r.pr_number)).toEqual([1]);
    });

    it("the stamp moves on the off -> on move alone: an insert that is enabled stamps, off clears, on again re-stamps, another save keeps it", async () => {
      const repo = await newRepo(a, { enabled: false });
      expect((await sinceOf(repo)).s).toBeNull();
      await admin.query(`UPDATE verify_settings SET enabled = true WHERE repo_id = $1`, [repo]);
      const first = (await sinceOf(repo)).s;
      expect(first).not.toBeNull();
      await new Promise((r) => setTimeout(r, 20));
      await admin.query(`UPDATE verify_settings SET base_url = 'https://other.example', updated_at = now() WHERE repo_id = $1`, [repo]);
      expect((await sinceOf(repo)).s!.getTime()).toBe(first!.getTime());
      await admin.query(`UPDATE verify_settings SET enabled = false WHERE repo_id = $1`, [repo]);
      expect((await sinceOf(repo)).s).toBeNull();
      await new Promise((r) => setTimeout(r, 20));
      await admin.query(`UPDATE verify_settings SET enabled = true WHERE repo_id = $1`, [repo]);
      expect((await sinceOf(repo)).s!.getTime()).toBeGreaterThan(first!.getTime());
    });

    it("no writer can move the boundary: a stamp supplied on an update is replaced", async () => {
      const repo = await newRepo(a, { enabled: false });
      await admin.query(`UPDATE verify_settings SET enabled = true, enabled_since = now() - interval '10 days' WHERE repo_id = $1`, [repo]);
      expect(Date.now() - (await sinceOf(repo)).s!.getTime()).toBeLessThan(60_000);
      await admin.query(`UPDATE verify_settings SET enabled_since = now() - interval '10 days' WHERE repo_id = $1`, [repo]);
      expect(Date.now() - (await sinceOf(repo)).s!.getTime()).toBeLessThan(60_000);
    });

    it("a merge three days back is still taken; one older than that is not opened, and its card says it was merged but not checked", async () => {
      const repo = await newRepo(a);
      await forceSince(repo, "now() - interval '5 days'");
      const old = await mergedItem(a, repo, 1, { mergeSha: sha("1") });
      const late = await mergedItem(a, repo, 3, { mergeSha: sha("3") });
      await admin.query(`UPDATE work_item_transitions SET at = now() - interval '73 hours', created_at = now() - interval '73 hours' WHERE work_item_id = $1`, [old]);
      await admin.query(`UPDATE work_item_transitions SET at = now() - interval '71 hours', created_at = now() - interval '71 hours' WHERE work_item_id = $1`, [late]);
      await mergedItem(a, repo, 2, { mergeSha: sha("2") });
      await sweep();
      expect((await rowsOf(repo)).map((r) => r.pr_number).sort()).toEqual([2, 3]);
      expect(await card(a, old)).toMatchObject({ status: "pending", pr_number: 1, not_opened: { sentence: VERIFY_MISSED_SENTENCE } });
    });
  });

  describe("a merge the host never names does not block the ones behind it", () => {
    it(`merges the host cannot name are asked ${INTAKE_HOST_TRIES} times, passed over with a count, and the merges behind them are still taken (up to ${INTAKE_PER_PASS})`, async () => {
      const repo = await newRepo(a);
      const unnamed = INTAKE_PER_PASS + 1;
      for (let pr = 1; pr <= unnamed; pr++) {
        await mergedItem(a, repo, pr);
        await new Promise((r) => setTimeout(r, 3));
      }
      for (let pr = 100; pr < 100 + INTAKE_PER_PASS + 2; pr++) {
        await mergedItem(a, repo, pr, { mergeSha: pr.toString(16).padStart(2, "0").repeat(20) });
        await new Promise((r) => setTimeout(r, 3));
      }
      const counts = await sweep();
      expect(counts).toMatchObject({ opened: INTAKE_PER_PASS, no_merge_commit: unnamed, failed: 0 });
      expect((await rowsOf(repo)).map((r) => r.pr_number)).toEqual([100, 101, 102, 103, 104]);
      for (let pr = 1; pr <= unnamed; pr++) expect(host.calls.filter((c) => c === `merge:${pr}`), `merge ${pr}`).toHaveLength(INTAKE_HOST_TRIES);
      // The unnamed ones are tried again next tick, and are taken once the host names them.
      host.merges.set(`${repo}#1`, "1".repeat(40));
      await sweep();
      expect((await rowsOf(repo)).map((r) => r.pr_number)).toContain(1);
    });

    it("a host that names the commit on the second ask is taken in the same pass", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 1);
      let asks = 0;
      const original = host.mergeCommit.bind(host);
      host.mergeCommit = async (t, pr) => {
        asks += 1;
        if (asks === 2) host.merges.set(`${repo}#1`, sha("1"));
        return original(t, pr);
      };
      expect(await sweep()).toMatchObject({ opened: 1, no_merge_commit: 0 });
      expect(asks).toBe(2);
    });
  });

  describe("the two planes: the stage tells the host which repository holds what", () => {
    it("a paired repository's target carries the code repository on every host read; a single-plane repository's carries none", async () => {
      const paired = await newRepo(a, { codeRepo: "acme/widgets-public" });
      const single = await newRepo(b);
      await mergedPairItem(a, paired, 1, 2, sha("1"));
      await mergedItem(b, single, 1, { mergeSha: sha("2") });
      await sweep();
      await succeed((await ordersOf(paired))[0]!.id);
      await succeed((await ordersOf(single))[0]!.id);
      healthAnswer = { kind: "ok", commit: sha("5") };
      host.commits.set(sha("5"), { parents: [sha("9"), "1".repeat(12) + "a".repeat(28)], message: SYNC("1".repeat(12)) });
      host.targets = [];
      await sweep();
      const forPaired = host.targets.filter((t) => t.repoId === paired);
      const forSingle = host.targets.filter((t) => t.repoId === single);
      expect(forPaired.length).toBeGreaterThanOrEqual(2);
      expect(forPaired.every((t) => t.codeRepo?.owner === "acme" && t.codeRepo.name === "widgets-public" && t.owner === "acme")).toBe(true);
      expect(forSingle.length).toBeGreaterThanOrEqual(1);
      expect(forSingle.every((t) => t.codeRepo == null)).toBe(true);
    });

    it("the intake's merge-commit read carries the code repository too, and a repository paired later is read as paired (derived from the row, never stamped)", async () => {
      const repo = await newRepo(a);
      const item = await mergedItem(a, repo, 1);
      await sweep();
      expect(host.targets.length).toBeGreaterThan(0);
      expect(host.targets.every((t) => t.codeRepo == null)).toBe(true);
      await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', '{private/**}')`, [repo, a.accountId]);
      await publishRecord(a, repo, item, 2);
      host.targets = [];
      await sweep();
      expect(host.targets.length).toBeGreaterThan(0);
      expect(host.targets.every((t) => t.codeRepo?.name === "widgets-public")).toBe(true);
    });
  });

  describe("Verify again of a merge the app already runs", () => {
    /** A first check that was deployed by an order and ended `unverified`, then a person's "Verify again": the new row is pending, attempt 2. */
    async function again(o: { orderState?: "failed" } = {}) {
      const first = await deployed(a);
      if (o.orderState === "failed") await forceOrder(first.orderId, `state = 'failed', failure_code = 'exit_nonzero', exit_code = 1, finished_at = now()`);
      const item = (await admin.query(`SELECT work_item_id FROM verify_rows WHERE id = $1`, [first.row.id])).rows[0].work_item_id as string;
      await tenant(a, (c) => finishVerifyRow(c, a.accountId, first.row.id, { status: "unverified", reason: "run_failed" }));
      await tenant(a, (c) => openVerifyAgainRow(c, a.accountId, item));
      const row = (await rowsOf(first.repo))[1]!;
      expect(row.status).toBe("pending");
      return { ...first, row, item };
    }
    const rowNow = async (repo: string) => (await rowsOf(repo))[1]!;

    it("starts on the live commit without an order, records that commit, and the card says nothing was deployed", async () => {
      const w = await again();
      healthAnswer = { kind: "ok", commit: w.mergeSha };
      expect(await sweep()).toMatchObject({ ordered: 0 });
      expect(await rowNow(w.repo)).toMatchObject({ status: "deploying", deploy_by_order: false });
      expect((await sweep()).ready).toBe(1);
      expect(readyCalls.at(-1)).toEqual({ rowId: w.row.id, deployedCommit: w.mergeSha });
      expect(await ordersOf(w.repo)).toHaveLength(1);
      await tenant(a, (c) => startRunning(c, a.accountId, w.row.id, { method: "chrome_runner", deployedCommit: w.mergeSha }));
      expect((await tenant(a, (c) => readItemVerify(c, w.item)))?.live_version).toBe(w.mergeSha.slice(0, 7));
    });

    it("skips for a later commit that holds the merge", async () => {
      const w = await again();
      healthAnswer = { kind: "ok", commit: sha("d") };
      host.relations.set(`${w.mergeSha}:${sha("d")}`, "ahead");
      await sweep();
      expect((await sweep()).ready).toBe(1);
      expect(readyCalls.at(-1)).toEqual({ rowId: w.row.id, deployedCommit: sha("d") });
      expect(await ordersOf(w.repo)).toHaveLength(1);
    });

    it.each(["behind", "diverged", "unknown"] as const)("deploys when the live commit is %s of the merge", async (relation) => {
      const w = await again();
      healthAnswer = { kind: "ok", commit: sha("d") };
      host.relations.set(`${w.mergeSha}:${sha("d")}`, relation);
      expect(await sweep()).toMatchObject({ ordered: 1 });
      expect(await rowNow(w.repo)).toMatchObject({ status: "deploying", deploy_by_order: true });
    });

    it.each([
      ["the app does not answer", { kind: "unreachable" } as HealthRead],
      ["the app names no commit", { kind: "ok", commit: null } as HealthRead],
    ])("deploys when %s", async (_name, answer) => {
      await again();
      healthAnswer = answer;
      expect(await sweep()).toMatchObject({ ordered: 1 });
    });

    it("deploys when the last deploy order did not succeed", async () => {
      const w = await again({ orderState: "failed" });
      healthAnswer = { kind: "ok", commit: w.mergeSha };
      expect(await sweep()).toMatchObject({ ordered: 1 });
    });

    it("deploys when the verify settings were saved after the last deploy", async () => {
      const w = await again();
      await admin.query(`UPDATE verify_settings SET updated_at = now() + interval '1 minute' WHERE repo_id = $1`, [w.repo]);
      healthAnswer = { kind: "ok", commit: w.mergeSha };
      expect(await sweep()).toMatchObject({ ordered: 1 });
    });

    it("deploys after all when the app went back before the check started", async () => {
      const w = await again();
      healthAnswer = { kind: "ok", commit: w.mergeSha };
      await sweep();
      healthAnswer = { kind: "ok", commit: sha("0") };
      host.relations.set(`${w.mergeSha}:${sha("0")}`, "behind");
      expect(await sweep()).toMatchObject({ ordered: 1, ready: 0 });
      const orders = await ordersOf(w.repo);
      expect(orders).toHaveLength(2);
      await succeed(orders[1]!.id);
      healthAnswer = { kind: "ok", commit: w.mergeSha };
      expect((await sweep()).ready).toBe(1);
    });
  });

  it("counts are the whole of what the pass reports: no commit, URL or page text", async () => {
    const repo = await newRepo(a);
    await mergedItem(a, repo, 1, { mergeSha: sha("1") });
    const counts: VerifyStageCounts = await sweep();
    expect(Object.keys(counts).sort()).toEqual(["active", "failed", "held", "listed", "no_merge_commit", "not_qualified", "opened", "ordered", "ready", "settled", "started", "unverified", "waiting"]);
    // `not_qualified` is keyed by the closed step codes alone, never by a commit or a host's text.
    expect(counts.not_qualified).toEqual({});
    expect(JSON.stringify(counts)).not.toContain(A_SHA);
  });
  // Bug 173 (D#587): a row parked for a sign-in only a runner can report (hold needs_sign_in) gives up the repository's turn, so one parked row never holds up every merge behind it. The fakes are the
  // same strict ones as above; the runner's report is written straight to the row the claim's `runner_verify_sign_in_record` writes (covered against the real claim route in runner-cloud's suite).
  describe("a row parked for a sign-in gives up its turn to the merges behind it", () => {
    let runnerId: string;
    beforeAll(async () => {
      runnerId = await insertRunner(admin, a.accountId, a.userId, { protocolVersion: 18 });
    });
    beforeEach(async () => {
      await admin.query("UPDATE runners SET verify_sign_in = NULL, verify_sign_in_at = NULL WHERE id = $1", [runnerId]);
    });
    const report = (state: string, ago = "0 seconds") => admin.query(`UPDATE runners SET verify_sign_in = $2::text, verify_sign_in_at = now() - $3::interval WHERE id = $1`, [runnerId, state, ago]);
    const park = (rowId: string, ago: string) => admin.query(`UPDATE verify_rows SET hold_reason = 'needs_sign_in', hold_since = now() - $2::interval WHERE id = $1`, [rowId, ago]);
    const status = async (repo: string) => (await rowsOf(repo)).map((r) => r.status);
    /** The shape of the live bug: an older merge deployed and parked for a sign-in 5 hours ago; a newer merge has just arrived behind it. */
    async function parkedOlderThenNewer(o: { parkAgo?: string } = {}) {
      const repo = await newRepo(a);
      const older = sha("d");
      const newer = sha("e");
      await mergedItem(a, repo, 10, { mergeSha: older });
      await sweep();
      await succeed((await ordersOf(repo))[0]!.id);
      await report("expired", "6 hours");
      const olderRow = (await rowsOf(repo))[0]!;
      await park(olderRow.id, o.parkAgo ?? "5 hours");
      await new Promise((r) => setTimeout(r, 5));
      await mergedItem(a, repo, 11, { mergeSha: newer });
      return { repo, older, newer, olderRow };
    }

    it("the newer merge deploys while the older row waits for a sign-in, and the older row keeps its hold on its own item", async () => {
      const { repo, olderRow } = await parkedOlderThenNewer();
      const counts = await sweep();
      expect(counts).toMatchObject({ opened: 1, ordered: 1 });
      expect(await status(repo)).toEqual(["deploying", "deploying"]);
      expect(await ordersOf(repo)).toHaveLength(2);
      const held = (await admin.query(`SELECT hold_reason, status FROM verify_rows WHERE id = $1`, [olderRow.id])).rows[0];
      expect(held).toMatchObject({ hold_reason: "needs_sign_in", status: "deploying" });
      // The parked row still counts as active, so the tick keeps coming for it.
      expect(counts.active).toBe(2);
      expect(readyCalls).toEqual([]);
    });

    it("never overlaps: while the newer row's deploy is in flight the older row, even with its sign-in back, starts nothing and places nothing", async () => {
      const { repo, older } = await parkedOlderThenNewer();
      await sweep();
      await report("ok");
      healthAnswer = { kind: "ok", commit: older };
      const counts = await sweep();
      expect(readyCalls).toEqual([]);
      expect(counts).toMatchObject({ ordered: 0, ready: 0 });
      expect(await ordersOf(repo)).toHaveLength(2);
      expect((await ordersOf(repo)).filter((o) => o.state === "pending" || o.state === "claimed")).toHaveLength(1);
    });

    it("a running check keeps the repository: nothing is deployed behind it, and a row whose sign-in came back does not start under it", async () => {
      const { repo, older, olderRow } = await parkedOlderThenNewer();
      await sweep();
      const newerRow = (await rowsOf(repo))[1]!;
      await succeed((await ordersOf(repo))[1]!.id);
      await admin.query(`UPDATE verify_rows SET status = 'running', method = 'chrome_runner', deployed_commit = $2, started_at = now(), hold_reason = NULL, hold_since = NULL WHERE id = $1`, [newerRow.id, sha("e")]);
      await report("ok");
      healthAnswer = { kind: "ok", commit: older };
      const counts = await sweep();
      expect(readyCalls).toEqual([]);
      expect(counts).toMatchObject({ ordered: 0, ready: 0, waiting: 1 });
      expect((await admin.query(`SELECT status FROM verify_rows WHERE id = $1`, [olderRow.id])).rows[0].status).toBe("deploying");
    });

    it("the parked row resumes by itself once a runner reports a good sign-in newer than its park, and not before; nothing is pressed", async () => {
      const { repo, older, newer, olderRow } = await parkedOlderThenNewer();
      await sweep();
      await succeed((await ordersOf(repo))[1]!.id);
      // Still expired (or a good report from BEFORE the park): the newer row goes ahead, the older one is not handed to the tester.
      await report("ok", "6 hours");
      healthAnswer = { kind: "ok", commit: newer };
      await sweep();
      expect(readyCalls.map((c) => c.deployedCommit)).toEqual([newer]);
      expect(readyCalls[0]!.rowId).not.toBe(olderRow.id);
      readyCalls.length = 0;
      // The runner's next claim reports a good sign-in after the park: the older row is the head again and is handed on, with the app's commit.
      await report("expiring_soon");
      healthAnswer = { kind: "ok", commit: older };
      await sweep();
      expect(readyCalls).toEqual([{ rowId: olderRow.id, deployedCommit: older }]);
    });

    it("a wait that stood 24 hours ends the parked row, even a deployed one the starter is never asked about, and frees the line", async () => {
      const { repo, olderRow } = await parkedOlderThenNewer({ parkAgo: "25 hours" });
      const counts = await sweep();
      expect(counts.unverified).toBe(1);
      expect((await admin.query(`SELECT status, reason_code FROM verify_rows WHERE id = $1`, [olderRow.id])).rows[0]).toMatchObject({ status: "unverified", reason_code: "sign_in_expired" });
      expect(await ordersOf(repo)).toHaveLength(2);
    });

    it("a parked row that was running (back to pending) also gives up its turn, and when its sign-in returns it is not put ahead of a row that is deployed", async () => {
      const repo = await newRepo(a);
      await mergedItem(a, repo, 10, { mergeSha: sha("d") });
      await sweep();
      await succeed((await ordersOf(repo))[0]!.id);
      const olderRow = (await rowsOf(repo))[0]!;
      await admin.query("ALTER TABLE verify_rows DISABLE TRIGGER verify_rows_guard");
      try {
        await admin.query(`UPDATE verify_rows SET status = 'pending', hold_reason = 'needs_sign_in', hold_since = now() - interval '5 hours' WHERE id = $1`, [olderRow.id]);
      } finally {
        await admin.query("ALTER TABLE verify_rows ENABLE TRIGGER verify_rows_guard");
      }
      await report("expired", "6 hours");
      await new Promise((r) => setTimeout(r, 5));
      await mergedItem(a, repo, 11, { mergeSha: sha("e") });
      await sweep();
      expect(await status(repo)).toEqual(["pending", "deploying"]);
      expect(await ordersOf(repo)).toHaveLength(2);
      // The sign-in is back: the older row is behind the deployed row until that one has been checked.
      await succeed((await ordersOf(repo))[1]!.id);
      await report("ok");
      healthAnswer = { kind: "ok", commit: sha("e") };
      await sweep();
      expect(readyCalls.map((c) => c.deployedCommit)).toEqual([sha("e")]);
      expect((await rowsOf(repo))[0]!.status).toBe("pending");
    });
  });
  /**
   * Bug 174: the sibling gate, through the real sweep. The family is built the way the product builds one (the approval definer makes the children); a merge is the pair of facts a
   * product merge leaves. The live shape: the API child merged first (PR 1910), the UI child later (PR 1918), and the first used to be checked against the UI's date pickers at once.
   */
  describe("a split family is checked once, on the last merged child (bug 174)", () => {
    let appPool: Pool;
    beforeAll(async () => {
      appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    });
    afterAll(async () => {
      await appPool.end();
    });
    const SPEC = "1. [ui] The page shows the From date picker\n2. [ui] The page shows the To date picker";
    async function family(keys: string[]): Promise<PlannedFixture> {
      const f = await plannedFixture(admin, appPool, { table: keys.map((k) => planRow(k)) });
      await admin.query("ALTER TABLE spec_versions DISABLE TRIGGER USER");
      try {
        await admin.query(`UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE id = $1`, [f.specV1, SPEC]);
      } finally {
        await admin.query("ALTER TABLE spec_versions ENABLE TRIGGER USER");
      }
      await admin.query(`UPDATE repos SET gh_owner = 'acme', gh_name = $2 WHERE id = $1`, [f.t.repoId, `fam-${f.t.repoId.slice(0, 8)}`]);
      await admin.query(`INSERT INTO verify_settings (repo_id, account_id, enabled, base_url, eligibility) VALUES ($1, $2, true, $3, 'all')`, [f.t.repoId, f.t.accountId, BASE_URL]);
      await forceSince(f.t.repoId, "now() - interval '1 hour'");
      return f;
    }
    async function mergeKid(f: PlannedFixture, key: string, pr: number, mergeSha: string, minutesAgo: number): Promise<void> {
      const id = f.kids[key]!;
      await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [id]);
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, created_at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now(), now(), 'webhook', $3)`, [f.t.accountId, id, `d-${id}`]);
      // The table stamps its own clock on insert; the merge time the case needs is set with the triggers off for this one transaction.
      await admin.query("BEGIN");
      try {
        await admin.query("SET LOCAL session_replication_role = replica");
        await admin.query(`UPDATE work_item_transitions SET at = now() - make_interval(mins => $2), created_at = now() - make_interval(mins => $2) WHERE work_item_id = $1 AND to_stage = 'merged'`, [id, minutesAgo]);
        await admin.query("COMMIT");
      } catch (err) {
        await admin.query("ROLLBACK");
        throw err;
      }
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, $4, 'k')`, [f.t.accountId, id, sha("1"), pr]);
      host.merges.set(`${f.t.repoId}#${pr}`, mergeSha);
    }
    const familyRows = async (f: PlannedFixture) => (await admin.query(`SELECT id, work_item_id, status, pr_number, merge_sha, journeys FROM verify_rows WHERE repo_id = $1 ORDER BY created_at, id`, [f.t.repoId])).rows;
    const card = (f: PlannedFixture, key: string) => withTenant(appPool, f.t.accountId, f.t.userId, (c) => readItemVerify(c, f.kids[key]!));

    it("the API child merges first, the UI child later: no row (and no deploy order) until the second merges, then one row on the second, whole list, and the first mirrors it", async () => {
      const f = await family(["api", "ui"]);
      await mergeKid(f, "api", 1910, sha("a"), 30);
      const first = await sweep();
      // Before the fix: opened 1, ordered 1 with the whole list. Now nothing: the pass does not even ask the host for the merge commit.
      expect(first).toMatchObject({ opened: 0, ordered: 0, active: 0 });
      expect(await familyRows(f)).toEqual([]);
      expect(await ordersOf(f.t.repoId)).toEqual([]);
      expect(host.calls).toEqual([]);
      expect(await card(f, "api")).toMatchObject({ status: "pending", waits_for_sibling: { key: "ui" } });
      await sweep();
      expect(await familyRows(f)).toEqual([]);

      await mergeKid(f, "ui", 1918, sha("b"), 5);
      const second = await sweep();
      expect(second).toMatchObject({ opened: 1, ordered: 1 });
      const rows = await familyRows(f);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ work_item_id: f.kids.ui, pr_number: 1918, merge_sha: sha("b"), status: "deploying" });
      expect(rows[0].journeys.map((j: { id: string }) => j.id)).toEqual(["c1", "c2"]);
      expect(await ordersOf(f.t.repoId)).toEqual([{ id: expect.any(String), state: "pending", merge_sha: sha("b"), verify_row_id: rows[0].id }]);
      // More passes never open a row for the first child, and its card mirrors the shared row.
      await sweep();
      await sweep();
      expect(await familyRows(f)).toHaveLength(1);
      expect(await card(f, "api")).toMatchObject({ status: "deploying", pr_number: 1918, with_sibling: { pr_number: 1918, key: "ui" } });
      expect(await card(f, "ui")).toMatchObject({ status: "deploying", pr_number: 1918 });
    });

    it("a sibling closed without merging: the merged child opens its row once the sibling is closed", async () => {
      const f = await family(["api", "ui"]);
      await mergeKid(f, "api", 1910, sha("a"), 30);
      expect(await sweep()).toMatchObject({ opened: 0 });
      await admin.query(`UPDATE work_items SET stage = 'closed_unmerged' WHERE id = $1`, [f.kids.ui]);
      expect(await sweep()).toMatchObject({ opened: 1 });
      const rows = await familyRows(f);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ work_item_id: f.kids.api, pr_number: 1910 });
      // The unmerged sibling's criterion is still on the row (the list is unchanged): it will be blocked, never marked verified.
      expect(rows[0].journeys.map((j: { id: string }) => j.id)).toEqual(["c1", "c2"]);
    });

    it("three children: nothing opens until all three are finished, then one row on the last merged", async () => {
      const f = await family(["api", "ui", "docs"]);
      await mergeKid(f, "api", 1901, sha("a"), 60);
      await mergeKid(f, "docs", 1903, sha("c"), 40);
      expect(await sweep()).toMatchObject({ opened: 0 });
      await mergeKid(f, "ui", 1902, sha("b"), 10);
      expect(await sweep()).toMatchObject({ opened: 1 });
      const rows = await familyRows(f);
      expect(rows.map((r) => [r.work_item_id, r.pr_number])).toEqual([[f.kids.ui, 1902]]);
      expect(await card(f, "api")).toMatchObject({ with_sibling: { key: "ui" } });
      expect(await card(f, "docs")).toMatchObject({ with_sibling: { key: "ui" } });
    });

    it("waiting children do not use up the intake's scan window: items that are not in a family still open beside them", async () => {
      const f = await family(["api", "ui"]);
      await mergeKid(f, "api", 1910, sha("a"), 600);
      for (let i = 0; i < 3; i++) {
        const id = randomUUID();
        await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [id, f.t.accountId, f.t.repoId]);
        await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'agent')`, [f.t.accountId, id, SPEC]);
        await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now(), 'webhook', $3)`, [f.t.accountId, id, `d-${id}`]);
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, $4, 'k')`, [f.t.accountId, id, sha("1"), 2000 + i]);
        host.merges.set(`${f.t.repoId}#${2000 + i}`, sha("d"));
      }
      const counts = await sweep();
      expect(counts.opened).toBe(3);
      expect((await familyRows(f)).every((r) => r.work_item_id !== f.kids.api)).toBe(true);
    });
  });
});

import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { plannedFixture, row, type PlannedFixture, type PlannedOptions } from "@fx/db/test/helpers/plannedChildren.js";
import { approveSubItem } from "@fx/core/src/decisions/approveSubItem.js";
import { readChildLaunch, type ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { listStalledItems } from "@fx/core/src/work-items/stalled.js";
import { childEnvelopeRoom } from "@fx/spend";
import { createAutoStartSweep, type AutoStartDeps } from "../src/autoStartSweep.js";

/**
 * [pg] In a paired repository a planned PR part waits until the parts it needs are merged AND the private default branch holds that work (migration 1261). Unpaired
 * repositories keep stacking (childStackParent.pg). The arrival read itself is the pipeline's `mainCarries`; here it is a stand-in that records what it was asked.
 */
const LOGIN = "fx_child_paired_wait_test";
const PRICE = 1;
const THREE = [row("a", "Alpha"), row("b", "Beta"), row("c", "Gamma", ["a", "b"])];
const HELD = { outcome: "held_by_rule", code: "waiting_on_planned_pr" };
const ARRIVAL = "Waits until The API has arrived in the private repository.";

describe("a part of a paired repository waits for the merge and its arrival [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  let appPool: Pool;

  const room: ChildLaunchDeps["room"] = async (client, input) => {
    const r = await childEnvelopeRoom(client, { accountId: input.accountId, envelopeId: input.envelopeId, childId: input.childId, firstRunUsd: PRICE });
    return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: PRICE };
  };
  const child: ChildLaunchDeps = { buildSupported: true, room };
  /** The commits whose work the private default branch holds; every question is recorded. */
  const arrived = new Set<string>();
  const asked: Array<Parameters<NonNullable<AutoStartDeps["mainCarries"]>>[0]> = [];
  let broken = false;
  let sweep: ReturnType<typeof createAutoStartSweep>;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    sweep = createAutoStartSweep({
      receiptPool, firstRunUsd: async () => PRICE, child, warn: () => {},
      mainCarries: async (i) => {
        asked.push(i);
        if (broken) throw new Error("unreadable");
        return arrived.has(i.head);
      },
    });
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), receiptPool.end(), appPool.end()]);
  });
  beforeEach(() => {
    arrived.clear();
    asked.length = 0;
    broken = false;
  });

  async function paired(o: PlannedOptions = {}): Promise<PlannedFixture> {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act", ...o });
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = $2 WHERE id = $1", [f.t.repoId, `w-${f.t.repoId.slice(0, 8)}`]);
    await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, $3, ARRAY['docs/ops/'])", [f.t.repoId, f.t.accountId, `acme/pub-${f.t.repoId.slice(0, 8)}`]);
    await admin.query("INSERT INTO repos (account_id, installation_id, gh_owner, gh_name, gh_repo_id, product) SELECT account_id, installation_id, 'acme', $2, (random() * 1e9)::bigint, product FROM repos WHERE id = $1", [f.t.repoId, `pub-${f.t.repoId.slice(0, 8)}`]);
    return f;
  }
  const headOf = (key: string): string => Buffer.from(key).toString("hex").padEnd(40, "0").slice(0, 40);
  const TIP = "d".repeat(40);
  /** The part's public pull request: opened (stage pr_opened), then merged the way the delivery records it. */
  async function publish(f: PlannedFixture, key: string): Promise<void> {
    const id = f.kids[key]!;
    await withTenant(appPool, f.t.accountId, (c) => stampPlanePush(c, { accountId: f.t.accountId, workItemId: id, repoId: f.t.repoId }));
    await admin.query("UPDATE plane_pushes SET state = 'pr_opened', head_sha = $2, tip_sha = $3, pr_number = 9, pr_url = 'https://github.com/acme/pub/pull/9' WHERE work_item_id = $1", [id, headOf(key), TIP]);
    await setStage(id, "pr_opened");
  }
  async function merge(f: PlannedFixture, key: string): Promise<void> {
    await admin.query("UPDATE plane_pushes SET state = 'pr_merged' WHERE work_item_id = $1", [f.kids[key]]);
    await setStage(f.kids[key]!, "merged");
  }
  const setStage = (id: string, stage: string) => admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [id, stage]);
  const requests = async (id: string) => Number((await admin.query("SELECT count(*) n FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'", [id])).rows[0].n);
  const linkOf = async (id: string) => (await admin.query("SELECT stack_parent_id FROM work_items WHERE id = $1", [id])).rows[0].stack_parent_id as string | null;
  const stampOf = async (id: string) => (await admin.query("SELECT private_arrived_at FROM plane_pushes WHERE work_item_id = $1", [id])).rows[0]?.private_arrived_at as Date | null;
  const card = (f: PlannedFixture, key: string, person = false) =>
    withTenant(receiptPool, f.t.accountId, (c) => readChildLaunch(c, { accountId: f.t.accountId, childId: f.kids[key]!, person, deps: { room } }));
  const approve = (f: PlannedFixture, key: string, viaParentApproval = false) =>
    approveSubItem({ pool: receiptPool, principal: { accountId: f.t.accountId, userId: f.t.userId }, child }, { workItemId: f.parent, key, ...(viaParentApproval ? { viaParentApproval: true } : {}) });
  const stalled = async (f: PlannedFixture) =>
    (await listStalledItems({ pool: receiptPool, principal: { accountId: f.t.accountId, userId: f.t.userId } }, { limit: 100 })).items.filter((i) => Object.values(f.kids).includes(i.workItemId));

  it("part 2 does not start while part 1 is only an open pull request, and a part that needs nothing still starts", async () => {
    const f = await paired();
    expect(await sweep.gateChild(f.t.accountId, f.kids.api!)).toEqual({ outcome: "started" });
    await publish(f, "api");
    expect(await sweep.gateChild(f.t.accountId, f.kids.ui!)).toEqual(HELD);
    expect(await card(f, "ui")).toMatchObject({ code: "waiting_on_planned_pr", sentence: "Waits for The API to merge." });
    await expect(approve(f, "ui", true)).rejects.toMatchObject({ code: "waiting_on_planned_pr" });
    expect([await requests(f.kids.ui!), await linkOf(f.kids.ui!)]).toEqual([0, null]);
    // Nothing is asked of GitHub about a part that has not merged.
    expect(asked).toEqual([]);
  });

  it("after the merge it still waits until the private default branch holds the merged work, then starts from it", async () => {
    const f = await paired();
    await publish(f, "api");
    await merge(f, "api");
    expect(await sweep.gateChild(f.t.accountId, f.kids.ui!)).toEqual(HELD);
    expect(await card(f, "ui")).toMatchObject({ code: "waiting_on_planned_pr", sentence: ARRIVAL });
    expect(await card(f, "ui", true)).toMatchObject({ code: null, warning: { sentence: ARRIVAL } });
    await expect(approve(f, "ui", true)).rejects.toMatchObject({ code: "waiting_on_planned_pr" });
    expect([await requests(f.kids.ui!), await stampOf(f.kids.api!)]).toEqual([0, null]);
    expect(asked[0]).toMatchObject({ repo: { id: f.t.repoId, owner: "acme" }, codeRepo: `acme/pub-${f.t.repoId.slice(0, 8)}`, overlayGlobs: ["docs/ops/"], tip: TIP, head: headOf("api"), accountId: f.t.accountId, prNumber: 9 });

    arrived.add(headOf("api"));
    expect(await sweep.gateChild(f.t.accountId, f.kids.ui!)).toEqual({ outcome: "started" });
    expect([await requests(f.kids.ui!), await linkOf(f.kids.ui!)]).toEqual([1, null]);
    expect(await stampOf(f.kids.api!)).not.toBeNull();
  });

  it("an arrival that cannot be read is a wait, never a start", async () => {
    const f = await paired();
    await publish(f, "api");
    await merge(f, "api");
    broken = true;
    expect(await sweep.gateChild(f.t.accountId, f.kids.ui!)).toEqual(HELD);
    expect([await requests(f.kids.ui!), await stampOf(f.kids.api!)]).toEqual([0, null]);
  });

  it("three parts where the third needs the first two: it starts only when both have merged and arrived", async () => {
    const f = await paired({ table: THREE });
    expect(await sweep.gateChild(f.t.accountId, f.kids.a!)).toEqual({ outcome: "started" });
    expect(await sweep.gateChild(f.t.accountId, f.kids.b!)).toEqual({ outcome: "started" });
    await publish(f, "a");
    await publish(f, "b");
    await merge(f, "a");
    arrived.add(headOf("a"));
    expect(await sweep.gateChild(f.t.accountId, f.kids.c!)).toEqual(HELD);
    expect(await card(f, "c")).toMatchObject({ sentence: "Waits for Beta to merge." });
    await merge(f, "b");
    expect(await sweep.gateChild(f.t.accountId, f.kids.c!)).toEqual(HELD);
    expect(await card(f, "c")).toMatchObject({ sentence: "Waits until Beta has arrived in the private repository." });
    arrived.add(headOf("b"));
    expect(await sweep.gateChild(f.t.accountId, f.kids.c!)).toEqual({ outcome: "started" });
    expect(await linkOf(f.kids.c!)).toBeNull();
  });

  it("a needed part is read once in a pass, however many parts wait for it", async () => {
    const f = await paired({ table: [row("a", "Alpha"), row("b", "Beta", ["a"]), row("c", "Gamma", ["a"])] });
    await publish(f, "a");
    await merge(f, "a");
    await sweep.sweepAutoStart();
    expect(asked.filter((i) => i.repo.id === f.t.repoId)).toHaveLength(1);
  });

  it("no further read is begun once the pass has used up its time", async () => {
    const f = await paired({ table: THREE });
    for (const key of ["a", "b"]) {
      await publish(f, key);
      await merge(f, key);
    }
    let clock = 0;
    let reads = 0;
    const slow = createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child, warn: () => {}, now: () => new Date(clock), mainCarries: async () => ((reads += 1), (clock += 60_000), false) });
    expect(await slow.gateChild(f.t.accountId, f.kids.c!)).toEqual(HELD);
    expect(reads).toBe(1);
  });

  it("with every webhook and kick lost, the cron's pass alone starts it once the work has arrived", async () => {
    // The weekly limit lists it for the dial's pass; without one, the pass for parts of an approved parent does.
    for (const weeklyUsd of [undefined, null]) {
      arrived.clear();
      const f = await paired(weeklyUsd === null ? { weeklyUsd: null } : {});
      await publish(f, "api");
      await merge(f, "api");
      await sweep.sweepAutoStart();
      expect(await requests(f.kids.ui!)).toBe(0);
      arrived.add(headOf("api"));
      await sweep.sweepAutoStart();
      expect(await requests(f.kids.ui!), String(weeklyUsd)).toBe(1);
    }
  });

  it("two passes at once start it exactly once", async () => {
    for (const weeklyUsd of [undefined, null]) {
      arrived.clear();
      const f = await paired(weeklyUsd === null ? { weeklyUsd: null } : {});
      await publish(f, "api");
      await merge(f, "api");
      arrived.add(headOf("api"));
      await Promise.all([sweep.sweepAutoStart(), sweep.sweepAutoStart()]);
      expect(await requests(f.kids.ui!), String(weeklyUsd)).toBe(1);
    }
  });

  it("a part merged without a public pull request is already in the private repository", async () => {
    const f = await paired();
    await setStage(f.kids.api!, "merged");
    expect(await sweep.gateChild(f.t.accountId, f.kids.ui!)).toEqual({ outcome: "started" });
    expect(asked).toEqual([]);
  });

  it("a part closed without a merge: the part that needs it does not start and a person is told why, and may start it", async () => {
    const f = await paired();
    expect(await stalled(f)).toEqual([]);
    await setStage(f.kids.api!, "closed_unmerged");
    expect(await sweep.gateChild(f.t.accountId, f.kids.ui!)).toEqual(HELD);
    expect(await card(f, "ui")).toMatchObject({ sentence: "The API was closed without being merged, so this part does not start by itself. Start it yourself if it can be built without it, or close it." });
    expect(await stalled(f)).toMatchObject([{ workItemId: f.kids.ui, stage: "triaged", actionLabel: null, why: expect.stringContaining("closed without being merged") }]);
    expect(await approve(f, "ui")).toMatchObject({ childLaunchedId: f.kids.ui });
    expect(await stalled(f)).toEqual([]);
  });

  it("a part that merged long ago and has still not arrived is shown to a person, and leaves the list once it has", async () => {
    const f = await paired();
    await publish(f, "api");
    await merge(f, "api");
    expect(await stalled(f)).toEqual([]);
    await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now() - interval '3 hours', 'webhook', 'test')", [f.t.accountId, f.kids.api]);
    expect(await stalled(f)).toMatchObject([{ workItemId: f.kids.ui, why: expect.stringContaining("has not arrived in the private repository") }]);
    expect(await stalled(f)).toMatchObject([{ why: expect.stringContaining("start it from its card") }]);
    expect(await card(f, "ui", true)).toMatchObject({ offers: "start" });
    expect(await requests(f.kids.ui!)).toBe(0);
    arrived.add(headOf("api"));
    expect(await sweep.gateChild(f.t.accountId, f.kids.ui!)).toEqual({ outcome: "started" });
    expect(await stalled(f)).toEqual([]);
  });
});

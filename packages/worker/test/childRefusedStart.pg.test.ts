import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { approveSubItem } from "@fx/core/src/decisions/approveSubItem.js";
import { CHILD_LAUNCH_SENTENCES, readChildLaunch, readRefusedStart, type ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { STOP_WORDS } from "@fx/core/src/work-items/stalled.js";
import { childEnvelopeRoom } from "@fx/spend";
import { createAutoStartSweep } from "../src/autoStartSweep.js";
import { createRunActionFacade } from "../src/runActions.js";

/**
 * [pg] D#587 bug 171: a planned PR child's start was performed and then refused at the build start (`build_refused`), so no run was made. The keyed launch receipt (one row per
 * parent, key and Spec version, whoever wrote it) made the dial read that as "already started" for ever, and the card said "Nothing holds this planned PR back". Real definers,
 * the real receipt login: a refusal that may have cleared is retried once by the dial, one that still holds is named and does not loop, and a person's Start always files.
 */
const LOGIN = "fx_child_launch_test";

describe("a planned PR start refused before any run began [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  let appPool: Pool;
  let writerPool: Pool;
  const room: ChildLaunchDeps["room"] = async (client, input) => {
    const r = await childEnvelopeRoom(client, { accountId: input.accountId, envelopeId: input.envelopeId, childId: input.childId, firstRunUsd: 1 });
    return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: 1 };
  };
  const child: ChildLaunchDeps = { buildSupported: true, room };
  const logs: string[] = [];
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
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    sweep = createAutoStartSweep({ receiptPool, firstRunUsd: async () => 1, child, warn: (l: string) => void logs.push(l) });
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), receiptPool.end(), appPool.end(), writerPool.end()]);
  });

  const click = (f: PlannedFixture, key = "docs") => approveSubItem({ pool: receiptPool, principal: { accountId: f.t.accountId, userId: f.t.userId }, child }, { workItemId: f.parent, key });
  const requests = async (f: PlannedFixture, key = "docs") =>
    (await admin.query<{ state: string; idempotency_key: string; requested_by: string }>(
      "SELECT state, idempotency_key, requested_by FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item' ORDER BY created_at, id", [f.kids[key]])).rows;
  const card = (f: PlannedFixture, key = "docs") =>
    withTenant(receiptPool, f.t.accountId, (c) => readChildLaunch(c, { accountId: f.t.accountId, childId: f.kids[key]!, person: true, deps: { room } }));

  /** The exact shape: a start is filed, performed (settled done: the workflow started), and then refused at the build start with `code`; no run was made. */
  async function startedThenRefused(f: PlannedFixture, code: string, key = "docs"): Promise<void> {
    const r = await click(f, key);
    const id = r.advanceActionId!;
    const facade = createRunActionFacade(writerPool, {} as never);
    expect(await facade.claimRunAction(id, 600)).not.toBeNull();
    await facade.settleRunAction(id, { state: "done", outcome: { work_item_id: f.kids[key], advance: "started" } });
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'build_refused', $3, $4)`, [f.t.accountId, f.kids[key], code, `build:${id}`]);
  }

  it("a refusal that has cleared: the dial files one fresh start in the approver's name, and the card named the refusal until then", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await startedThenRefused(f, "stack_runtime_unsupported");
    const before = await card(f);
    expect(before.sentence).toBe(STOP_WORDS.stack_runtime_unsupported);
    expect(before.sentence).not.toBe(CHILD_LAUNCH_SENTENCES.ready_to_start);
    expect(before).toMatchObject({ offers: "start", refusedStart: "stack_runtime_unsupported" });
    expect((await requests(f)).map((r) => r.state)).toEqual(["done"]);

    expect(await sweep.gateChild(f.t.accountId, f.kids.docs!)).toEqual({ outcome: "started" });
    const after = await requests(f);
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ state: "accepted", requested_by: `session:${f.t.userId}` });
    expect(logs.some((l) => l.includes("auto_start.refused_start_retried"))).toBe(true);
  });

  it("the retry is made once per refusal: a second pass writes nothing, and the card still names the refusal", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await startedThenRefused(f, "stack_runtime_unsupported");
    expect(await sweep.gateChild(f.t.accountId, f.kids.docs!)).toEqual({ outcome: "started" });
    // The retried start was also performed and refused (the fact is deduped, so there is no newer one): nothing is in flight, nothing runs.
    const secondId = (await admin.query<{ id: string }>("SELECT id FROM run_action_requests WHERE target_id = $1 AND state = 'accepted'", [f.kids.docs])).rows[0]!.id;
    const facade = createRunActionFacade(writerPool, {} as never);
    expect(await facade.claimRunAction(secondId, 600)).not.toBeNull();
    await facade.settleRunAction(secondId, { state: "done", outcome: { advance: "started" } });
    for (let i = 0; i < 3; i += 1) expect((await sweep.gateChild(f.t.accountId, f.kids.docs!)).outcome).toBe("not_ready");
    expect(await requests(f)).toHaveLength(2);
    expect((await card(f)).refusedStart).toBe("stack_runtime_unsupported");
  });

  it("a refusal that still holds does not loop: named in the pass's log, nothing filed, however many passes", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await startedThenRefused(f, "refused_spend");
    logs.length = 0;
    for (let i = 0; i < 3; i += 1) expect((await sweep.gateChild(f.t.accountId, f.kids.docs!)).outcome).toBe("not_ready");
    expect(await requests(f)).toHaveLength(1);
    expect(logs.some((l) => l.includes("start_refused_refused_spend"))).toBe(true);
    expect(logs.some((l) => l.includes("refused_start_retried"))).toBe(false);
    const c = await card(f);
    expect(c.refusedStart).toBe("refused_spend");
    expect(c.sentence).not.toBe(CHILD_LAUNCH_SENTENCES.ready_to_start);
  });

  it("a refusal that cannot change is never retried by the dial", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await startedThenRefused(f, "stack_parent_merged_off_main");
    expect((await sweep.gateChild(f.t.accountId, f.kids.docs!)).outcome).toBe("not_ready");
    expect(await requests(f)).toHaveLength(1);
    expect((await card(f)).sentence).toBe(STOP_WORDS.stack_parent_merged_off_main);
  });

  it("a person's Start after a refusal files a fresh request (nothing replays it) and the card is plain again once a run began", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await startedThenRefused(f, "refused_spend");
    const again = await click(f);
    expect(again.advanceActionId).not.toBeNull();
    expect(again.childLaunchedId).toBe(f.kids.docs);
    expect((await requests(f)).map((r) => r.idempotency_key)).toHaveLength(2);
  });

  it("with no refusal, a child that was started and is still in flight is still a plain replay (nothing named, nothing retried)", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    const r = await click(f);
    const facade = createRunActionFacade(writerPool, {} as never);
    await facade.claimRunAction(r.advanceActionId!, 600);
    await facade.settleRunAction(r.advanceActionId!, { state: "done", outcome: { advance: "started" } });
    expect(await sweep.gateChild(f.t.accountId, f.kids.docs!)).toEqual({ outcome: "replayed" });
    expect(await requests(f)).toHaveLength(1);
    expect((await card(f)).sentence).toBe(CHILD_LAUNCH_SENTENCES.ready_to_start);
  });

  it("a press while an old start nobody took up is still open files nothing and says so (not started)", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await click(f);
    await admin.query("UPDATE run_action_requests SET created_at = now() - interval '3 hours' WHERE target_id = $1", [f.kids.docs]);
    const again = await click(f);
    expect(again.advanceActionId).toBeNull();
    expect(again.childStartStale).toBe(true);
    // A fresh open request is a live start: that press is a plain "started".
    const g = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await click(g);
    const live = await click(g);
    expect(live.advanceActionId).toBeNull();
    expect(live.childStartStale).toBeUndefined();
  });

  it("a run that began after the refusal clears it: no refusal is named and nothing is retried", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    await startedThenRefused(f, "stack_runtime_unsupported");
    expect((await card(f)).refusedStart).toBe("stack_runtime_unsupported");
    // A later run of the child (cancelled, so the launch rule still reads "may launch"): the old refusal is no longer the last word.
    await admin.query(
      `INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, spec_version_id) SELECT account_id, id, 'executor', 'local', 'cancelled', planned_pr_spec_version_id FROM work_items WHERE id = $1`, [f.kids.docs]);
    const c = await card(f);
    expect(c.refusedStart).toBeUndefined();
    expect(c.sentence).toBe(CHILD_LAUNCH_SENTENCES.ready_to_start);
    const read = await withTenant(receiptPool, f.t.accountId, (cl) => readRefusedStart(cl, f.t.accountId, f.kids.docs!));
    expect(read).toBeNull();
  });

  it("a refusal that waits on the pull request it builds on is retried only once nothing it depends on is still open", async () => {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "act" });
    // `ui` depends on `api`, which has not merged; `docs` depends on nothing.
    await startedThenRefused(f, "stack_runtime_unsupported", "ui");
    await startedThenRefused(f, "stack_runtime_unsupported", "docs");
    const read = (key: string) => withTenant(receiptPool, f.t.accountId, (c) => readRefusedStart(c, f.t.accountId, f.kids[key]!));
    expect(await read("ui")).toMatchObject({ code: "stack_runtime_unsupported", retry: false });
    expect(await read("docs")).toMatchObject({ code: "stack_runtime_unsupported", retry: true });
  });
});

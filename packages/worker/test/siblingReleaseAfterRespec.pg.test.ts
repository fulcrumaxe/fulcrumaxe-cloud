import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { readJobFailedSentence } from "@fx/core/src/work-items/stalled.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { addSpec, plannedFixture, reapprove, row, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { approveSubItem } from "@fx/core/src/decisions/approveSubItem.js";
import { readChildLaunch, type ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { childEnvelopeRoom } from "@fx/spend";
import { ensureSpecAnchorRun } from "@fx/runner";
import { createAutoStartSweep } from "../src/autoStartSweep.js";

/**
 * [pg] D#587 bug 163: a planned PR child that waits on a sibling is released when the sibling merges, in an account whose weekly auto-start limit is not confirmed.
 * The shape from staging: the parent's Spec is amended and approved again, the first PR is built (by a person's click) and merges, the second sits at Triaged.
 */
const LOGIN = "fx_sibling_release_test";
const PRICE = 1;

describe("a waiting planned sibling after a re-approved amend [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool; let admin: PoolClient; let receiptPool: Pool; let appPool: Pool;
  const room: ChildLaunchDeps["room"] = async (client, input) => {
    const r = await childEnvelopeRoom(client, { accountId: input.accountId, envelopeId: input.envelopeId, childId: input.childId, firstRunUsd: PRICE });
    return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: PRICE };
  };
  const child: ChildLaunchDeps = { buildSupported: true, room };
  let sweep: ReturnType<typeof createAutoStartSweep>;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = LOGIN; u.password = "";
    receiptPool = createPool(u.toString());
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    sweep = createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child, warn: () => {} });
  });
  afterAll(async () => { admin.release(); await Promise.all([adminPool.end(), receiptPool.end(), appPool.end()]); });

  const TABLE2 = [row("api", "The API"), row("ui", "The screen", ["api"])];
  /** Parent approved at v1, Spec amended to v2 and approved again (the anchor run for v2 as the publish records it), `api` built by a person's click. */
  async function shape(weeklyUsd: number | null, dial: "act" | "announce" | "ask" = "act", anchorV2 = true): Promise<PlannedFixture> {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, table: TABLE2, dial, weeklyUsd });
    const build = async () => {
      const built = await approveSubItem({ pool: receiptPool, principal: { accountId: f.t.accountId, userId: f.t.userId }, child }, { workItemId: f.parent, key: "api", viaParentApproval: true });
      expect(built.childLaunchedId).toBe(f.kids.api);
    };
    // Without a v2 anchor the first PR was built at v1, before the amendment (as on staging); the amended version records no anchor run of its own.
    if (!anchorV2) await build();
    const v2 = await addSpec(admin, f.t, f.parent, 2, TABLE2);
    await reapprove(appPool, f);
    if (anchorV2) {
      await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, spec_version_id) VALUES ($1, $2, 'project-manager', 'local', 'succeeded', $3)`, [f.t.accountId, f.parent, v2]);
      await build();
    }
    return f;
  }
  const merge = (f: PlannedFixture) => admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [f.kids.api]);
  const requests = async (f: PlannedFixture, key: string) =>
    (await admin.query(`SELECT principal_kind, requested_by, idempotency_key FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'`, [f.kids[key]])).rows;
  const listed = async (fn: string, f: PlannedFixture) => (await receiptPool.query(`SELECT child_id FROM ${fn}(200)`)).rows.some((r) => r.child_id === f.kids.ui);

  it("with no weekly limit, the sweep starts the waiting sibling once the first PR merged, in the approver's name (not the dial's)", async () => {
    const f = await shape(null);
    // Before the merge it waits: nothing is filed.
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("held");
    expect(await requests(f, "ui")).toHaveLength(0);
    await merge(f);
    expect(await listed("planned_pr_child_list_due", f)).toBe(false);
    expect(await listed("planned_pr_child_list_released", f)).toBe(true);

    const counts = await sweep.sweepAutoStart();
    expect(counts.released?.started).toBeGreaterThanOrEqual(1);
    const reqs = await requests(f, "ui");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ principal_kind: "session", requested_by: `session:${f.t.userId}` });
    expect(reqs[0].idempotency_key).toBe(`released:${f.kids.ui}:1`);
    expect((await admin.query("SELECT envelope_id FROM work_items WHERE id = $1", [f.kids.ui])).rows[0].envelope_id).toBe(f.envelope);
    // A second pass finds it started: nothing more.
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("held");
    expect(await requests(f, "ui")).toHaveLength(1);
  });

  it("the sweep's start writes an audit row that says an automated pass acted on the approver's behalf (not their own live action)", async () => {
    const f = await shape(null, "announce");
    await merge(f);
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("started");
    const [req] = await requests(f, "ui");
    const rows = (await admin.query(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'child_launch.released'`, [f.t.accountId])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toBe("policy");
    expect(rows[0].payload).toMatchObject({ parent_id: f.parent, child_id: f.kids.ui, key: "ui", on_behalf_of: f.t.userId, automated: true });
    expect(rows[0].payload.action_id).toBe((await admin.query(`SELECT id FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'`, [f.kids.ui])).rows[0].id);
    expect(req.requested_by).toBe(`session:${f.t.userId}`);
    // A click-time start (the person present) writes no such row: the first PR, built by the click, has none.
    expect((await admin.query(`SELECT 1 FROM audit_log WHERE account_id = $1 AND action = 'child_launch.released' AND payload->>'child_id' = $2`, [f.t.accountId, f.kids.api])).rowCount).toBe(0);
  });

  it("a repo set to ask gets the Needs-you ask and no start request, however often the pass runs; the dial's own decision is not skipped", async () => {
    const f = await shape(null, "ask");
    await merge(f);
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("asked");
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("asked");
    expect(await requests(f, "ui")).toHaveLength(0);
    expect((await admin.query(`SELECT state, sub_item_key FROM decision_asks WHERE account_id = $1 AND decision_type = 'launch_sub_item'`, [f.t.accountId])).rows).toEqual([{ state: "open", sub_item_key: "ui" }]);
    expect((await admin.query(`SELECT 1 FROM audit_log WHERE account_id = $1 AND action = 'child_launch.released'`, [f.t.accountId])).rowCount).toBe(0);
    const counts = await sweep.sweepAutoStart();
    expect(counts.released?.asked).toBeGreaterThanOrEqual(1);
    expect(await requests(f, "ui")).toHaveLength(0);
  });

  // A job that fails before a run exists leaves the part as the pass found it: without the bound, and with the pass's own request read as a press, it was
  // started again on every pass.
  it("a part whose job fails every time is started three times, then shows as stalled; a person's Start works and counts anew", async () => {
    const f = await shape(null);
    await merge(f);
    const failTheJob = async (): Promise<void> => {
      await admin.query(`UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE target_id = $1 AND state = 'accepted'`, [f.kids.ui]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'job_failed', $3)`, [f.t.accountId, f.kids.ui, randomUUID()]);
    };
    const passes = async (n: number): Promise<number[]> => {
      const counts: number[] = [];
      for (let i = 0; i < n; i += 1) {
        if ((await sweep.releaseChild(f.t.accountId, f.kids.ui)) === "started") await failTheJob();
        counts.push((await requests(f, "ui")).length);
      }
      return counts;
    };
    const card = () => readJobFailedSentence({ pool: appPool, principal: { accountId: f.t.accountId, userId: f.t.userId } }, f.kids.ui);
    expect(await passes(8)).toEqual([1, 2, 3, 3, 3, 3, 3, 3]);
    // The key the pass really wrote is what says these were no person's presses.
    expect((await requests(f, "ui")).map((r) => r.idempotency_key).sort()).toEqual([1, 2, 3].map((n) => `released:${f.kids.ui}:${n}`));
    expect(await card()).toMatch(/job for this item failed/);
    const pressed = await approveSubItem({ pool: receiptPool, principal: { accountId: f.t.accountId, userId: f.t.userId }, child }, { workItemId: f.parent, key: "ui", viaParentApproval: true });
    expect(pressed.childLaunchedId).toBe(f.kids.ui);
    expect((await requests(f, "ui")).map((r) => r.idempotency_key)).toContain(`child:${f.kids.ui}:4`);
    await failTheJob();
    // The person's start and two of the pass's are read past; the third failure since the press is a stop again.
    expect(await passes(5)).toEqual([5, 6, 6, 6, 6]);
  });

  // Right after the deploy a part's live request still carries the key the pass used before: one receipt, one request.
  it("a part whose start is waiting under the earlier key is not started a second time", async () => {
    const f = await shape(null);
    await merge(f);
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("started");
    await admin.query(`UPDATE run_action_requests SET idempotency_key = $2 WHERE target_id = $1`, [f.kids.ui, `child:${f.kids.ui}:1`]);
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("held");
    expect(await requests(f, "ui")).toHaveLength(1);
  });

  it("with a confirmed weekly limit the dial's pass owns the child: the released list does not name it", async () => {
    const f = await shape(50);
    await merge(f);
    expect(await listed("planned_pr_child_list_due", f)).toBe(true);
    expect(await listed("planned_pr_child_list_released", f)).toBe(false);
  });

  it("holds while the Spec needs approval again, or the approver is no longer an owner or admin; nothing is filed", async () => {
    const f = await shape(null);
    await merge(f);
    await addSpec(admin, f.t, f.parent, 3, TABLE2);
    expect(await sweep.releaseChild(f.t.accountId, f.kids.ui)).toBe("held");
    expect(await requests(f, "ui")).toHaveLength(0);
    const g = await shape(null);
    await merge(g);
    await admin.query(`UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2`, [g.t.accountId, g.t.userId]);
    expect(await sweep.releaseChild(g.t.accountId, g.kids.ui)).toBe("held");
    expect(await requests(g, "ui")).toHaveLength(0);
  });

  it("the card offers a person Start for a child nothing holds back, and the sentence is fixed", async () => {
    const f = await shape(null);
    await merge(f);
    const read = await withTenant(receiptPool, f.t.accountId, (c) => readChildLaunch(c, { accountId: f.t.accountId, childId: f.kids.ui, person: true, deps: { room } }));
    expect(read).toMatchObject({ code: null, offers: "start", start: { workItemId: f.parent, key: "ui" }, warning: null, started: false });
    expect(read.sentence).toBe("Nothing holds this planned PR back. If it has not started on its own, you can start it now.");
    // While its sibling is open the person may still start it out of order: Start with the sibling warning and no ready sentence.
    const g = await shape(null);
    const early = await withTenant(receiptPool, g.t.accountId, (c) => readChildLaunch(c, { accountId: g.t.accountId, childId: g.kids.ui, person: true, deps: { room } }));
    expect(early).toMatchObject({ code: null, sentence: null, offers: "start", warning: { code: "waiting_on_planned_pr" } });
    // The dial's own read (not a person) is unchanged.
    expect(await withTenant(receiptPool, f.t.accountId, (c) => readChildLaunch(c, { accountId: f.t.accountId, childId: f.kids.ui, deps: { room } }))).toMatchObject({ code: null, offers: null });
  });

  /** D#587 bug 164 (staging 12-17): the parent's per-item limit was used up by the first PR's runs, the first PR merged, the second stayed Triaged with nothing in the log. */
  describe("a parent whose spending limit is used up", () => {
    const lines: string[] = [];
    const logged = () => createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child, warn: (l) => lines.push(l), ensureAnchor: (i) => ensureSpecAnchorRun(adminPool, i) });
    /**
     * A sweep whose passes see this account only. The listers read every account in the shared test database and a pass's log lines name none, so a count of them
     * would take in the held children of whatever else is there. Each list is read to its end first, then narrowed.
     */
    const loggedFor = (accountId: string) => {
      const own = new Proxy(receiptPool, {
        get(pool, prop) {
          if (prop !== "query") {
            const value = Reflect.get(pool, prop) as unknown;
            return typeof value === "function" ? value.bind(pool) : value;
          }
          return async (sql: string, [size, ...after]: [number, ...unknown[]]) => {
            const rows: Record<string, unknown>[] = [];
            for (;;) {
              const page = (await pool.query<Record<string, unknown>>(sql, [size, ...after])).rows;
              rows.push(...page.filter((r) => r.account_id === accountId));
              if (page.length < size) return { rows };
              const last = page.at(-1)!;
              after = [last.created_at ?? last.verified_at, last.child_id ?? last.proposal_id];
            }
          };
        },
      });
      return createAutoStartSweep({ receiptPool: own, firstRunUsd: async () => PRICE, child, warn: (l) => lines.push(l), ensureAnchor: (i) => ensureSpecAnchorRun(adminPool, i) });
    };
    const useUp = (f: PlannedFixture) => admin.query(`INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 0.5, version + 1, created_by FROM approval_envelopes WHERE id = $1 ORDER BY version DESC LIMIT 1`, [f.envelope]);
    it("the card does not offer Start and says the parent's limit holds it; the sweep logs the hold and asks the person once", async () => {
      const f = await shape(null);
      await merge(f);
      // The limit was used up by the first PR: the envelope's newest version no longer covers one more run.
      await useUp(f);
      const read = await withTenant(receiptPool, f.t.accountId, (c) => readChildLaunch(c, { accountId: f.t.accountId, childId: f.kids.ui, person: true, deps: { room } }));
      expect(read).toMatchObject({ code: "parent_envelope_reached", offers: null });
      expect(read.start).toBeUndefined();
      expect(read.sentence).toContain("spending limit");

      lines.length = 0;
      expect(await logged().releaseChild(f.t.accountId, f.kids.ui)).toBe("held");
      expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "auto_start.released_held", outcome: "no_room", reason: "parent_envelope_reached" });
      expect(await requests(f, "ui")).toHaveLength(0);
      const asks = async () => (await admin.query(`SELECT 1 FROM envelope_pause_asks WHERE account_id = $1 AND work_item_id = $2`, [f.t.accountId, f.parent])).rowCount;
      expect(await asks()).toBe(1);
      expect(await logged().releaseChild(f.t.accountId, f.kids.ui)).toBe("held");
      expect(await asks()).toBe(1);
    });

    /** The limit covers one step, but another part launched and not yet started has first claim on it: only that holds this part back, and the card must say so. */
    describe("held only by another part that is waiting to start", () => {
      const crowd = async (f: PlannedFixture) => {
        await admin.query(`INSERT INTO work_items (account_id, repo_id, kind, provenance, stage, envelope_id) SELECT account_id, repo_id, 'feature', 'internal', 'triaged', envelope_id FROM work_items WHERE id = $1`, [f.kids.api]);
        await admin.query(`INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 1.7, version + 1, created_by FROM approval_envelopes WHERE id = $1 ORDER BY version DESC LIMIT 1`, [f.envelope]);
      };
      const offered = async (f: PlannedFixture) =>
        (await admin.query(`SELECT options->0->>'label' AS label FROM decision_asks WHERE account_id = $1 AND work_item_id = $2 AND decision_type = 'spend_past_envelope'`, [f.t.accountId, f.parent])).rows.map((r) => r.label);

      // Taken out of the lists afterwards: the passes read every account, and a child left held would log into the next test.
      const done = (f: PlannedFixture) => admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [f.kids.ui]);

      it("the released pass raises the card, for enough to cover both parts", async () => {
        const f = await shape(null);
        await merge(f);
        await crowd(f);
        expect(await logged().releaseChild(f.t.accountId, f.kids.ui)).toBe("held");
        expect(await offered(f)).toEqual(["Raise the limit to $2.00"]);
        await done(f);
      });

      it("the dial's pass raises the same card", async () => {
        const f = await shape(50);
        await merge(f);
        await crowd(f);
        await logged().sweepAutoStart();
        expect(await offered(f)).toEqual(["Raise the limit to $2.00"]);
        await done(f);
      });
    });

    /** D#587 bug 166 (staging 12-17): the account HAS a weekly auto-start limit, so the dial's pass (not the released pass) owns the child, and it returned silently. */
    describe("in an account with a weekly auto-start limit (the dial's pass)", () => {
      const raise = (f: PlannedFixture) => admin.query(`INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 20, version + 1, created_by FROM approval_envelopes WHERE id = $1 ORDER BY version DESC LIMIT 1`, [f.envelope]);
      const events = (name: string) => lines.map((l) => JSON.parse(l)).filter((l) => l.event === name);
      const asks = async (f: PlannedFixture) => (await admin.query(`SELECT 1 FROM envelope_pause_asks WHERE account_id = $1 AND work_item_id = $2`, [f.t.accountId, f.parent])).rowCount;
      it.each([[true], [false]])("logs one hold per pass, asks once, and starts after the limit is raised (anchor run recorded: %s)", async (anchorV2) => {
        const f = await shape(50, "act", anchorV2);
        await merge(f);
        await useUp(f);
        expect(await listed("planned_pr_child_list_due", f)).toBe(true);
        lines.length = 0;
        const s = loggedFor(f.t.accountId);
        await s.sweepAutoStart();
        expect(events("auto_start.child_held").filter((e) => e.reason === "parent_envelope_reached")).toEqual([{ event: "auto_start.child_held", outcome: "no_room", reason: "parent_envelope_reached" }]);
        expect(await asks(f)).toBe(1);
        expect(await requests(f, "ui")).toHaveLength(0);
        await s.sweepAutoStart();
        expect(events("auto_start.child_held").filter((e) => e.reason === "parent_envelope_reached")).toHaveLength(2);
        expect(await asks(f)).toBe(1);
        await raise(f);
        await s.sweepAutoStart();
        expect(await requests(f, "ui")).toHaveLength(1);
        expect(await asks(f)).toBe(1);
      });
    });

    it("an amended Spec with no anchor run for its version still releases the child (the person's own approval needs none)", async () => {
      const f = await shape(null, "act", false);
      await merge(f);
      expect(await logged().releaseChild(f.t.accountId, f.kids.ui)).toBe("started");
    });
  });
});

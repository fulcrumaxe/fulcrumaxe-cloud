import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createRecordingRunActionSignal } from "@fx/core/src/runActions/index.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import type { ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { childEnvelopeRoom, setWorkItemEnvelope, writeEnvelopeVersion } from "@fx/spend";
import { startBuildForItem } from "@fx/pipeline/testing/build";
import { readBuildWaitReason } from "@fx/pipeline";
import { publishLightSpec } from "../../pipeline/src/advance/lightSpec.js";
import type { AdvanceRunPorts } from "../../pipeline/src/advance/runPorts.js";
import { runTriageStep } from "../../pipeline/src/plan/step.js";
import { runSpecStep } from "../../pipeline/src/plan/spec.js";
import { triageIssueItem } from "../../pipeline/src/advance/issueTriage.js";
import { stillToComeUsd } from "../../pipeline/src/estimate/stillToCome.js";
import { FixtureRunner, FixtureWriter, OWNER, discussingItem, fixtureClassifier } from "../../pipeline/test/plan/helpers/panelFixtures.js";
import { handleApiRequest } from "../../api/src/handler.js";
import { ROUTES } from "../../api/src/routes/index.js";
import { runActionDeps } from "../../api/src/routes/run-actions.js";
import { createAdvanceModule, type AdvanceStartArgs } from "../src/advance.js";
import { createRunActionFacade } from "../src/runActions.js";
import { createStageResume } from "../src/stageResume.js";
import { recordStage } from "@fx/core/src/work-items/recordStage.js";
import { getWorkItemActivity } from "@fx/core/src/work-items/activity.js";
import { buildWaitSentence } from "@fx/api/src/routes/work-item-activity.js";
import { PARKED_STAGE_REGISTRY } from "@fx/pipeline";
import { createAutoStartSweep } from "../src/autoStartSweep.js";
import { approveSubItem } from "@fx/core/src/decisions/approveSubItem.js";
import { subItemApprovalDeps } from "../../api/src/routes/subItemApprovals.js";
import { readRestackHold } from "../../core/src/work-items/restackHold.js";
import { askAtSplit } from "../src/splitSpecChildren.js";
import { askForRoom, createEnvelopeAsk } from "../src/envelopeAsk.js";
import { createFixRoundRoom } from "../src/fixRoundRoom.js";
import { checkRoundHeadroom } from "../src/panelHeadroom.js";
import { createItemEnvelopeRaiser } from "../src/envelopeRaise.js";
import { answerAsk } from "@fx/core/src/decisions/answer.js";
import { readStartBlock } from "@fx/core/src/work-items/startBlock.js";
import { decisionAskDeps } from "../../api/src/routes/decisionAsks.js";
import { setPendingHooks } from "@fx/core/src/pendingWork.js";

/**
 * D#483 S5-b2b/S5-b2c [pg]: the whole path of a short Spec that plans two pull requests. The Spec is published by the real `publishLightSpec` through the worker's real
 * `advanceLightSpec`; the person's approval is the real `POST /work-items/{id}/approve` route; the children are launched by the real auto-start sweep through the real
 * `gateChildLaunch`. No run, approval, receipt or child row is inserted by hand. The parent's item envelope is attached the way a proposal's approval attaches it
 * (the real writer and the real definer, at Triaged, before any work); the dial setting is plain tenant configuration.
 */
const LOGIN = "fx_light_split_launch";
const PRICE = 1;

describe("a short Spec that plans two pull requests launches both children after the person's approval [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  let receiptPool: Pool;
  const signal = createRecordingRunActionSignal();
  let nextNumber = 9800;

  const room: ChildLaunchDeps["room"] = async (client, input) => {
    const r = await childEnvelopeRoom(client, { accountId: input.accountId, envelopeId: input.envelopeId, childId: input.childId, firstRunUsd: PRICE });
    return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: PRICE };
  };
  const child: ChildLaunchDeps = { buildSupported: true, room };

  beforeAll(async () => {
    process.env.FX_SESSION_SECRET = "s".repeat(32);
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool, receiptPool]) await p.end();
  });
  beforeEach(() => {
    runActionDeps.getRunActionSignal = () => signal;
  });
  afterEach(() => {
    runActionDeps.getRunActionSignal = () => null;
  });

  const ROWS = [
    { key: "page-a", title: "Docs page A", depends_on: [] },
    { key: "page-b", title: "Docs page B", depends_on: [] },
  ];
  const SPLIT = { feasible: true, reason: "", split_proposed: true, summary: "Two independent pages.", spec: "1. Page A exists.\n2. Page B exists.", acceptance_files: ["docs/a.md", "docs/b.md"], planned_prs: ROWS };
  const ONE = { feasible: true, reason: "", split_proposed: false, summary: "Fix the year.", spec: "1. The footer shows the year.", acceptance_files: ["docs/a.md"] };
  const moduleOf = () => createAdvanceModule(writerPool, { starter: null as never, resolveRunSeat: null as never, startAdvance: async () => undefined, triage: null, registry: {} as never, lightSpec: publishLightSpec });

  /** An account with a connected repo, a budget, the weekly auto-start limit and the launch dial at `act` (plain tenant configuration). */
  async function account(): Promise<SeedRefs> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [a.accountId]);
    // These cases are about one holder and one waiter on a repository: the person's repository value is 1 (the starting 2 would let the waiter start beside the holder).
    await admin.query("INSERT INTO build_concurrency_settings (account_id, repo_id, max_builds, version, changed_by) VALUES ($1, $2, 1, 1, $3)", [a.accountId, a.repoId, a.userId]);
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, NULL, 'weekly_autostart', 50, 1, $3)`, [randomUUID(), a.accountId, a.userId]);
    await admin.query(`INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', 'act', 'autonomous', 1, $3)`, [a.accountId, a.repoId, a.userId]);
    return a;
  }

  /** What a proposal's approval does at Triaged, before any work: an item envelope through the real writer and the real definer. */
  async function envelopeFor(a: SeedRefs, workItemId: string): Promise<void> {
    await withTenant(appPool, a.accountId, a.userId, async (c) => {
      const { envelopeId } = await writeEnvelopeVersion(c, { accountId: a.accountId, scope: "item", repoId: a.repoId, amountUsd: 20, estimateUsd: null, marginPct: null, minAmountUsd: PRICE });
      await setWorkItemEnvelope(c, workItemId, envelopeId);
    });
  }

  /** A triaged doc item that an owner approved with an item envelope, then its short Spec published with `output`. */
  async function specReady(output: unknown, opts: { envelope?: boolean } = {}): Promise<{ a: SeedRefs; workItemId: string; pmRun: string }> {
    const a = await account();
    const t = await runTriageStep(
      { pool: writerPool, accountId: a.accountId, classifier: fixtureClassifier("doc") },
      { mode: "new", event: { ...OWNER, body: "Document both pages." }, title: "Docs pages", sourceEventId: randomUUID(), repoId: a.repoId },
    );
    if (t.status !== "triaged") throw new Error(`fixture: ${JSON.stringify(t)}`);
    const workItemId = t.workItemId;
    await admin.query("UPDATE work_items SET gh_number = $2, repo_id = $3 WHERE id = $1", [workItemId, nextNumber++, a.repoId]);
    if (opts.envelope !== false) await envelopeFor(a, workItemId);
    // The PM's finished run, as the workflow leaves it before the publish step.
    const pmRun = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, workItemId, JSON.stringify(output)]);
    const out = await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId, haltEpoch: 0 }, pmRun, randomUUID());
    expect(out).toMatchObject({ status: "published", version: 1 });
    return { a, workItemId, pmRun };
  }

  async function approveByRoute(a: SeedRefs, workItemId: string): Promise<Response> {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: a.accountId, userId: a.userId })}` });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${workItemId}/approve`, { method: "POST", headers: h }), appPool, opsPool, ROUTES);
  }
  const kidsOf = async (id: string) => (await admin.query<{ id: string; planned_pr_key: string }>("SELECT id, planned_pr_key FROM work_items WHERE parent_id = $1 ORDER BY planned_pr_key", [id])).rows;
  const executorRuns = async (id: string) => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs WHERE work_item_id = $1 AND role = 'executor'", [id])).rows[0]!.n);
  const pinnedRuns = async (id: string) => (await admin.query("SELECT 1 FROM agent_runs WHERE work_item_id = $1 AND spec_version_id IS NOT NULL", [id])).rows.length;
  const noStart: AdvanceRunPorts = {
    startRun: async () => {
      throw new Error("an executor run was started");
    },
    outcome: async () => {
      throw new Error("unused");
    },
    cancel: async () => undefined,
  };
  const sweepOf = (c: ChildLaunchDeps = child) => createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child: c, warn: (m: string) => console.error("WARN", m) });

  it("publish (split), the person's approval through the route, then the sweep: both children reach started, with a receipt each naming the parent and its approval", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const kids = await kidsOf(workItemId);
    expect(kids.map((k) => k.planned_pr_key)).toEqual(["page-a", "page-b"]);

    const sweep = sweepOf();
    expect(await sweep.gateChild(a.accountId, kids[0]!.id)).toEqual({ outcome: "started" });
    expect(await sweep.gateChild(a.accountId, kids[1]!.id)).toEqual({ outcome: "started" });

    const receipts = (await admin.query(`SELECT sub_item_key, actor, class, chosen, approval_id, run_id, spec_version_id FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'launch_sub_item' ORDER BY sub_item_key`, [workItemId])).rows;
    expect(receipts.map((r) => r.sub_item_key)).toEqual(["page-a", "page-b"]);
    const approval = (await admin.query<{ id: string; spec_version_id: string }>("SELECT id, spec_version_id FROM work_item_approvals WHERE work_item_id = $1", [workItemId])).rows;
    expect(approval).toHaveLength(1);
    for (const r of receipts) expect(r).toMatchObject({ actor: "policy", class: "human_over_the_loop", approval_id: approval[0]!.id, spec_version_id: approval[0]!.spec_version_id });
    // The anchor is a run of the parent that is pinned to the approved version; the parent itself built nothing.
    const anchor = (await admin.query<{ role: string; spec_version_id: string; status: string }>("SELECT role, spec_version_id, status FROM agent_runs WHERE id = $1", [receipts[0]!.run_id])).rows[0]!;
    expect(anchor).toMatchObject({ role: "project-manager", spec_version_id: approval[0]!.spec_version_id, status: "succeeded" });
    expect((await admin.query("SELECT envelope->>'summary' AS summary, usd FROM agent_runs WHERE id = $1", [receipts[0]!.run_id])).rows[0]).toMatchObject({ summary: "Recorded the approved Spec version so its planned pull requests can start. No work was run." });
    expect(await executorRuns(workItemId)).toBe(0);
    // Each child's start is filed, and the parent's envelope is what it runs under.
    const parentEnvelope = (await admin.query<{ envelope_id: string }>("SELECT envelope_id FROM work_items WHERE id = $1", [workItemId])).rows[0]!.envelope_id;
    for (const k of kids) {
      expect((await admin.query("SELECT envelope_id FROM work_items WHERE id = $1", [k.id])).rows[0]!.envelope_id).toBe(parentEnvelope);
      expect((await admin.query("SELECT 1 FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'", [k.id])).rows).toHaveLength(1);
    }
  });

  const envelopeRows = async (accountId: string) => (await admin.query<{ id: string; scope: string; amount_usd: string }>("SELECT id, scope, amount_usd FROM approval_envelopes WHERE account_id = $1 AND scope <> 'weekly_autostart' ORDER BY created_at", [accountId])).rows;
  const envelopeOf = async (id: string) => (await admin.query<{ envelope_id: string | null }>("SELECT envelope_id FROM work_items WHERE id = $1", [id])).rows[0]!.envelope_id;

  // The real order: the approval makes an item and limits it, then triage makes a root for the discussion and retires that item.
  it("the amount a person approves a proposal with goes with the item to its root, and is still the limit after the Spec is split", async () => {
    const a = await account();
    const number = nextNumber++;
    const proposal = (await admin.query<{ id: string }>(
      `INSERT INTO proposals (account_id, repo_id, dedupe_key, sources, gh_number, title, summary, provenance, owner_process, state)
       VALUES ($1, $2, $3, '{github_issue}', $4, 'Docs pages', 'Document both pages.', 'internal', 'product', 'new') RETURNING id`,
      [a.accountId, a.repoId, `gh:issue:${number}`, number],
    )).rows[0]!.id;

    // The real route the Inbox calls, with the person's own figure.
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: a.accountId, userId: a.userId })}`, "content-type": "application/json", "idempotency-key": randomUUID() });
    const res = await handleApiRequest(new Request(`http://localhost/api/v1/proposals/${proposal}/approve`, { method: "POST", headers, body: JSON.stringify({ amount_usd: 100 }) }), appPool, opsPool, ROUTES);
    const approved = (await res.json()) as { work_item_id: string; envelope: { amount_usd: number } };
    expect([res.status, approved.envelope?.amount_usd], JSON.stringify(approved)).toEqual([200, 100]);
    const first = approved.work_item_id;

    const triaged = await triageIssueItem(writerPool, a.accountId, { workItemId: first, title: "Docs pages", body: "Document both pages.", category: "doc", sourceEventId: randomUUID(), repoId: a.repoId, login: OWNER.login, number });
    const root = triaged.workItemId!;
    expect(root).not.toBe(first);
    const envelopeIds = async (ids: string[]) => Promise.all(ids.map(async (id) => (await admin.query<{ envelope_id: string | null }>("SELECT envelope_id FROM work_items WHERE id = $1", [id])).rows[0]!.envelope_id));
    const [limit] = await envelopeIds([first]);
    // One limit for both, so what the first item's runs spent still counts against it.
    expect(await envelopeIds([first, root])).toEqual([limit, limit]);

    const pmRun = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, root, JSON.stringify(SPLIT)]);
    expect(await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId: root, haltEpoch: 0 }, pmRun, randomUUID())).toMatchObject({ status: "published" });
    expect((await approveByRoute(a, root)).status).toBe(202);

    const rows = (await admin.query<{ id: string; version: number; amount_usd: string }>("SELECT id, version, amount_usd FROM approval_envelopes WHERE account_id = $1 AND scope = 'item'", [a.accountId])).rows;
    expect(rows.map((r) => [r.id, r.version, Number(r.amount_usd)])).toEqual([[limit, 1, 100]]);
    const kids = await kidsOf(root);
    expect(kids).toHaveLength(2);
    // A part that does not fit under the figure does not start, the person is asked, and the figure is left as it is.
    const dear: ChildLaunchDeps["room"] = async (client, input) => {
      const r = await childEnvelopeRoom(client, { accountId: input.accountId, envelopeId: input.envelopeId, childId: input.childId, firstRunUsd: 150 });
      return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: 150 };
    };
    expect(await sweepOf({ buildSupported: true, room: dear }).gateChild(a.accountId, kids[0]!.id)).not.toEqual({ outcome: "started" });
    expect((await admin.query("SELECT 1 FROM decision_asks WHERE account_id = $1 AND decision_type = 'spend_past_envelope'", [a.accountId])).rows).toHaveLength(1);
    expect((await admin.query("SELECT 1 FROM approval_envelopes WHERE account_id = $1 AND scope = 'item' AND (version > 1 OR amount_usd <> 100)", [a.accountId])).rows).toHaveLength(0);
    const sweep = sweepOf();
    for (const k of kids) expect(await sweep.gateChild(a.accountId, k.id)).toEqual({ outcome: "started" });
    expect(await envelopeIds([root, ...kids.map((k) => k.id)])).toEqual([limit, limit, limit]);
    // The retired item draws on the limit too and is no part of the split: the figure for what is still to come is still given.
    expect(await withTenant(appPool, a.accountId, a.userId, (c) => stillToComeUsd(c, { accountId: a.accountId, envelopeId: limit! }))).not.toBeNull();
  });

  /** An item of an issue nobody gave an amount for (or `amountUsd`), taken through triage to its own root. */
  async function triagedRoot(amountUsd: number | null, scope: "item" | "batch" = "item"): Promise<{ a: SeedRefs; first: string; root: string }> {
    const a = await account();
    const number = nextNumber++;
    const first = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', $4, 'Docs pages')", [first, a.accountId, a.repoId, number]);
    if (amountUsd !== null) {
      const envelope = randomUUID();
      await admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, NULL, $5, $3, 1, $4)", [envelope, a.accountId, amountUsd, a.userId, scope]);
      await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [first, envelope]);
    }
    const triaged = await triageIssueItem(writerPool, a.accountId, { workItemId: first, title: "Docs pages", body: "Document both pages.", category: "doc", sourceEventId: randomUUID(), repoId: a.repoId, login: OWNER.login, number });
    return { a, first, root: triaged.workItemId! };
  }

  it("a root made from an item without a person's amount has none, and the split gives it the usual pre-filled one", async () => {
    const { a, root } = await triagedRoot(null);
    expect(await envelopeOf(root)).toBeNull();
    const pmRun = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, root, JSON.stringify(SPLIT)]);
    expect(await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId: root, haltEpoch: 0 }, pmRun, randomUUID())).toMatchObject({ status: "published" });
    expect((await approveByRoute(a, root)).status).toBe(202);
    expect((await admin.query("SELECT 1 FROM approval_envelopes WHERE account_id = $1 AND scope = 'item'", [a.accountId])).rows).toHaveLength(1);
    const sweep = sweepOf();
    for (const k of await kidsOf(root)) expect(await sweep.gateChild(a.accountId, k.id)).toEqual({ outcome: "started" });
    expect(await envelopeOf(root)).not.toBeNull();
  });

  it("the migration gives a root that is still without a limit the one of the item it replaced", async () => {
    const { first, root } = await triagedRoot(80);
    const limit = await envelopeOf(first);
    await admin.query("UPDATE work_items SET envelope_id = NULL WHERE id = $1", [root]); // as a root retired before the migration stands
    const sql = readFileSync(new URL("../../db/migrations/1264_superseded_item_keeps_limit.sql", import.meta.url), "utf8");
    const backfill = sql.slice(sql.indexOf("UPDATE work_items r SET envelope_id"), sql.indexOf("ALTER TABLE work_items ENABLE TRIGGER"));
    await admin.query(backfill);
    expect(await envelopeOf(root)).toBe(limit);
  });

  /** An item the app started by itself (it draws on the week's auto-start allowance), taken through triage to its own root. */
  async function triagedDialRoot(): Promise<{ a: SeedRefs; first: string; root: string; weekly: string }> {
    const a = await account();
    const number = nextNumber++;
    const first = randomUUID();
    const weekly = (await admin.query<{ id: string }>("SELECT id FROM approval_envelopes WHERE account_id = $1 AND scope = 'weekly_autostart'", [a.accountId])).rows[0]!.id;
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', $4, 'Docs pages')", [first, a.accountId, a.repoId, number]);
    await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [first, weekly]);
    const triaged = await triageIssueItem(writerPool, a.accountId, { workItemId: first, title: "Docs pages", body: "Document both pages.", category: "doc", sourceEventId: randomUUID(), repoId: a.repoId, login: OWNER.login, number });
    return { a, first, root: triaged.workItemId!, weekly };
  }
  const weeklyRows = async (accountId: string) => (await admin.query("SELECT id, version, amount_usd FROM approval_envelopes WHERE account_id = $1 AND scope = 'weekly_autostart' ORDER BY version", [accountId])).rows;

  it("the week's auto-start allowance does not go to the root: a split of that work gets a limit of its own and the week's figure is left as it is", async () => {
    const { a, first, root, weekly } = await triagedDialRoot();
    expect([await envelopeOf(first), await envelopeOf(root)]).toEqual([weekly, null]);
    const before = await weeklyRows(a.accountId);
    const pmRun = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, root, JSON.stringify(SPLIT)]);
    expect(await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId: root, haltEpoch: 0 }, pmRun, randomUUID())).toMatchObject({ status: "published" });
    expect((await approveByRoute(a, root)).status).toBe(202);
    const own = await envelopeOf(root);
    expect(own).not.toBeNull();
    expect(own).not.toBe(weekly);
    expect((await admin.query("SELECT scope FROM approval_envelopes WHERE account_id = $1 AND id = $2", [a.accountId, own])).rows).toEqual([{ scope: "item" }]);
    expect(await weeklyRows(a.accountId)).toEqual(before);
  });

  it("the migration leaves a root of auto-started work without a limit", async () => {
    const { root } = await triagedDialRoot();
    const sql = readFileSync(new URL("../../db/migrations/1264_superseded_item_keeps_limit.sql", import.meta.url), "utf8");
    await admin.query(sql.slice(sql.indexOf("UPDATE work_items r SET envelope_id"), sql.indexOf("ALTER TABLE work_items ENABLE TRIGGER")));
    expect(await envelopeOf(root)).toBeNull();
  });

  /** A split parent approved by the person's click: its limit is `amountUsd`, set before the Spec (null: nobody set one). */
  async function splitApproved(amountUsd: number | null, scope: "item" | "batch" = "item"): Promise<{ a: SeedRefs; root: string }> {
    const { a, root } = await triagedRoot(amountUsd, scope);
    const pmRun = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, root, JSON.stringify(SPLIT)]);
    expect(await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId: root, haltEpoch: 0 }, pmRun, randomUUID())).toMatchObject({ status: "published" });
    expect((await approveByRoute(a, root)).status).toBe(202);
    return { a, root };
  }
  const atSplit = (a: SeedRefs, root: string) => askAtSplit(writerPool, createEnvelopeAsk(receiptPool), { accountId: a.accountId, userId: a.userId, workItemId: root });
  const spendAsks = async (accountId: string) => (await admin.query<{ work_item_id: string; rationale: string; options: { id: string; label: string }[] }>("SELECT work_item_id, rationale, options FROM decision_asks WHERE account_id = $1 AND decision_type = 'spend_past_envelope' AND state IN ('open', 'overdue')", [accountId])).rows;
  const holdOf = (a: SeedRefs, id: string) => withTenant(writerPool, a.accountId, (c) => readRestackHold(c, a.accountId, id));

  /** A person's $1.50 and two parts, asked about at the split: the question every case below starts from. */
  async function early(): Promise<{ a: SeedRefs; root: string; kids: { id: string; planned_pr_key: string }[] }> {
    const { a, root } = await splitApproved(1.5);
    await atSplit(a, root);
    expect((await spendAsks(a.accountId)).map((q) => q.rationale)).toEqual([expect.stringMatching(/^These 2 parts are estimated at about \$\d+\.\d\d in all/)]);
    return { a, root, kids: await kidsOf(root) };
  }
  const refusedRuns = async (accountId: string) => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs WHERE account_id = $1 AND status = 'refused_spend'", [accountId])).rows[0]!.n);
  /** What must hold once a real shortfall met the early question: one question, in the usual words, that holds the item and its parts, with no refused run written. */
  async function expectUsual(a: SeedRefs, root: string, kids: { id: string }[]): Promise<void> {
    const asks = await spendAsks(a.accountId);
    expect(asks.map((q) => [q.work_item_id, q.rationale])).toEqual([[root, expect.stringMatching(/^The amount you approved does not reach the next step, and the rest waits\. When this was asked, .* Nothing more starts until you raise the limit or stop the item\.$/)]]);
    for (const k of kids) expect(await holdOf(a, k.id)).toBe("spend_question_open");
    expect(await refusedRuns(a.accountId)).toBe(0);
  }
  const seatSpend = { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 150, estimateComputeUsd: 0.5, monthlyModelBudgetUsd: 100_000, perSpawnCapUsd: 200 } as never;

  it("the early question and a part refused room at its launch: it becomes the usual question, which holds", async () => {
    const { a, root, kids } = await early();
    const dear: ChildLaunchDeps["room"] = async (client, input) => {
      const r = await childEnvelopeRoom(client, { accountId: input.accountId, envelopeId: input.envelopeId, childId: input.childId, firstRunUsd: 150 });
      return { fits: r.fits, remainingUsd: r.remainingUsd, priceUsd: 150 };
    };
    for (const k of kids) expect(await sweepOf({ buildSupported: true, room: dear }).gateChild(a.accountId, k.id)).toMatchObject({ outcome: "no_room", code: "parent_envelope_reached" });
    await expectUsual(a, root, kids);
  });

  it("the early question and the fix round's room check of a part in progress: it becomes the usual question", async () => {
    const { a, root, kids } = await early();
    await admin.query("UPDATE work_items SET stage = 'in_progress', envelope_id = (SELECT envelope_id FROM work_items WHERE id = $2) WHERE id = $1", [kids[0]!.id, root]);
    await createFixRoundRoom({ pool: writerPool, raise: createEnvelopeAsk(receiptPool) }).ask({ accountId: a.accountId, workItemId: kids[0]!.id }, seatSpend);
    await expectUsual(a, root, kids);
  });

  it("the early question and a panel round that does not fit: it becomes the usual question", async () => {
    const { a, root, kids } = await early();
    const who = { accountId: a.accountId, workItemId: root };
    const resolveRunSeat = async () => ({ ok: true as const, seat: { spend: { ...(seatSpend as object), workItemId: root } } as never });
    const answer = await checkRoundHeadroom(writerPool, resolveRunSeat, who, ["technical-architect"], undefined, (usd) => askForRoom(createEnvelopeAsk(receiptPool), a.accountId, root, usd));
    expect(answer).toEqual({ ok: false, reason: "envelope_exceeded" });
    await expectUsual(a, root, kids);
  });

  it.each([
    ["raise_limit", "Raise"],
    ["stop_item", "Stop this item"],
  ])("the early question answered through the route with %s (%s)", async (choice) => {
    const { a, root } = await early();
    const { rows } = await admin.query<{ id: string; options: { id: string; label: string }[] }>("SELECT id, options FROM decision_asks WHERE account_id = $1 AND decision_type = 'spend_past_envelope'", [a.accountId]);
    decisionAskDeps.getAnswerer = async () => (input) => answerAsk({ pool: receiptPool, principal: input.principal, envelopeRaise: createItemEnvelopeRaiser(() => false) }, { askId: input.askId, choice: input.choice });
    try {
      const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: a.accountId, userId: a.userId })}`, "content-type": "application/json" });
      const res = await handleApiRequest(new Request(`http://localhost/api/v1/decision-asks/${rows[0]!.id}/answer`, { method: "POST", headers: h, body: JSON.stringify({ choice }) }), appPool, opsPool, ROUTES);
      expect(res.status).toBe(200);
    } finally {
      decisionAskDeps.getAnswerer = async () => null;
    }
    expect(await spendAsks(a.accountId)).toEqual([]);
    const limit = (await admin.query<{ amount_usd: string }>("SELECT amount_usd FROM approval_envelopes WHERE account_id = $1 AND id = $2 ORDER BY version DESC LIMIT 1", [a.accountId, await envelopeOf(root)])).rows[0]!;
    const offered = Number(rows[0]!.options[0]!.label.replace(/^\D+/, ""));
    expect(Number(limit.amount_usd)).toBe(choice === "raise_limit" ? offered : 1.5);
    expect((await withTenant(writerPool, a.accountId, (c) => readStartBlock(c, root))) === null).toBe(choice === "raise_limit");
  });

  it("a limit approved for several items together: the question says that raising it raises it for all of them", async () => {
    const { a, root } = await splitApproved(1.5, "batch");
    await atSplit(a, root);
    expect((await spendAsks(a.accountId)).map((q) => q.rationale)).toEqual([expect.stringMatching(/^This limit is shared by the items approved together: raising it raises it for all of them\. These 2 parts /)]);
  });

  it("the split asks nothing while a real spending question is open, so that question and its hold stay", async () => {
    const { a, root } = await splitApproved(1.5);
    await createEnvelopeAsk(receiptPool)({ accountId: a.accountId, workItemId: root, runUsd: 150 });
    const before = await spendAsks(a.accountId);
    expect(before.map((q) => q.rationale)).toEqual([expect.stringMatching(/^When this was asked/)]);
    await admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 1.6, 2, created_by FROM approval_envelopes WHERE account_id = $1 AND id = $2 AND version = 1", [a.accountId, await envelopeOf(root)]);
    await atSplit(a, root);
    expect(await spendAsks(a.accountId)).toEqual(before);
    expect(await holdOf(a, (await kidsOf(root))[0]!.id)).toBe("spend_question_open");
  });

  it("the split asks nothing while a refused start has not been made good", async () => {
    const { a, root } = await splitApproved(1.5);
    const kids = await kidsOf(root);
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', 'refused_spend')", [randomUUID(), a.accountId, kids[0]!.id]);
    await atSplit(a, root);
    expect(await spendAsks(a.accountId)).toEqual([]);
  });

  it("a person's amount below the split's estimate is asked about once, at the split: it holds nothing and the parts that fit start", async () => {
    const { a, root } = await splitApproved(0.02);
    await atSplit(a, root);
    await atSplit(a, root);
    const [ask, ...more] = await spendAsks(a.accountId);
    expect(more).toEqual([]);
    expect(ask).toMatchObject({ work_item_id: root });
    expect(ask!.rationale).toMatch(/^These 2 parts are estimated at about \$\d+\.\d\d in all, with what has been used; you approved \$0\.02\./);
    expect(ask!.options.map((o) => o.id)).toEqual(["raise_limit", "stop_item"]);

    const kids = await kidsOf(root);
    expect(await holdOf(a, kids[0]!.id)).not.toBe("spend_question_open");
    // Once a run has been refused for money, the open question is that shortfall's and holds as any other.
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', 'refused_spend')", [randomUUID(), a.accountId, kids[0]!.id]);
    expect(await holdOf(a, kids[0]!.id)).toBe("spend_question_open");
  });

  it("nothing is asked at the split when the person's amount is enough, when nobody set one, or about a limit the split itself filled in", async () => {
    for (const amount of [500, null]) {
      const { a, root } = await splitApproved(amount);
      await atSplit(a, root);
      expect(await spendAsks(a.accountId), String(amount)).toEqual([]);
      if (amount === null) {
        // The pre-filled limit was written with the parts; a later, lower version of it is still not an amount set before them.
        await admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) SELECT id, account_id, repo_id, scope, 0.02, 2, created_by FROM approval_envelopes WHERE account_id = $1 AND scope = 'item' AND version = 1", [a.accountId]);
        await atSplit(a, root);
        expect(await spendAsks(a.accountId)).toEqual([]);
      }
    }
  });

  it("a split parent approved from the card with NO envelope gets an item envelope in the approval, and both children reach started", async () => {
    // The parent was never given an envelope (no proposal approval): nothing here attaches one by hand.
    const { a, workItemId } = await specReady(SPLIT, { envelope: false });
    expect(await envelopeOf(workItemId)).toBeNull();
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const envelopeId = await envelopeOf(workItemId);
    expect(envelopeId).not.toBeNull();
    const rows = await envelopeRows(a.accountId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: envelopeId, scope: "item" });
    expect(Number(rows[0]!.amount_usd)).toBeGreaterThan(0);
    const kids = await kidsOf(workItemId);
    const sweep = sweepOf();
    expect(await sweep.gateChild(a.accountId, kids[0]!.id)).toEqual({ outcome: "started" });
    expect(await sweep.gateChild(a.accountId, kids[1]!.id)).toEqual({ outcome: "started" });
    for (const k of kids) expect(await envelopeOf(k.id)).toBe(envelopeId);
    // A second click is a repeat: no second envelope.
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    expect(await envelopeRows(a.accountId)).toHaveLength(1);
  });

  it("room still holds under the attached envelope: a child that does not fit is held", async () => {
    const { a, workItemId } = await specReady(SPLIT, { envelope: false });
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const kids = await kidsOf(workItemId);
    const tight: ChildLaunchDeps = { buildSupported: true, room: async () => ({ fits: false, remainingUsd: 0, priceUsd: PRICE }) };
    expect(await sweepOf(tight).gateChild(a.accountId, kids[0]!.id)).toMatchObject({ outcome: "no_room", code: "parent_envelope_reached" });
  });

  it("a parent that already has an envelope keeps it unchanged, and no second one is written", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    const before = await envelopeOf(workItemId);
    const rowsBefore = await envelopeRows(a.accountId);
    expect(before).not.toBeNull();
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    expect(await envelopeOf(workItemId)).toBe(before);
    expect(await envelopeRows(a.accountId)).toEqual(rowsBefore);
  });

  it("an account with nothing left to spend refuses the split approval like a proposal's, and the approval is rolled back with it", async () => {
    const { a, workItemId } = await specReady(SPLIT, { envelope: false });
    await admin.query("UPDATE accounts SET model_budget_usd_month = 0 WHERE id = $1", [a.accountId]);
    const res = await approveByRoute(a, workItemId);
    expect(res.status).toBe(409);
    expect(await kidsOf(workItemId)).toEqual([]);
    expect((await admin.query("SELECT 1 FROM work_item_approvals WHERE work_item_id = $1", [workItemId])).rows).toEqual([]);
    expect(await envelopeOf(workItemId)).toBeNull();
  });

  it("a Spec that plans one pull request is approved as before: no envelope is attached", async () => {
    const { a, workItemId } = await specReady(ONE, { envelope: false });
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    expect(await envelopeOf(workItemId)).toBeNull();
    expect(await envelopeRows(a.accountId)).toEqual([]);
  });

  it("the setter still refuses a started item outside the approval's own transaction, split parent or not", async () => {
    const { a, workItemId } = await specReady(SPLIT, { envelope: false });
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    // Undo the attach as the superuser, then try again later as a person: the approval row is no longer from this transaction.
    const envelopeId = (await envelopeOf(workItemId))!;
    await admin.query("UPDATE work_items SET envelope_id = NULL WHERE id = $1", [workItemId]);
    await expect(withTenant(appPool, a.accountId, a.userId, (c) => setWorkItemEnvelope(c, workItemId, envelopeId))).rejects.toMatchObject({ code: "work_started" });
    expect(await envelopeOf(workItemId)).toBeNull();
  });

  it("the envelope limit still holds: with no room under the parent's envelope the child is held, and nothing is written", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const kids = await kidsOf(workItemId);
    const tight: ChildLaunchDeps = { buildSupported: true, room: async () => ({ fits: false, remainingUsd: 0, priceUsd: PRICE }) };
    expect(await sweepOf(tight).gateChild(a.accountId, kids[0]!.id)).toMatchObject({ outcome: "no_room", code: "parent_envelope_reached" });
    expect((await admin.query("SELECT 1 FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'launch_sub_item'", [workItemId])).rows).toEqual([]);
  });

  it("a replay of the publish step adds no second anchor, and a single-PR Spec gets none", async () => {
    const { a, workItemId, pmRun } = await specReady(SPLIT);
    expect(await pinnedRuns(workItemId)).toBe(1);
    await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId, haltEpoch: 0 }, pmRun, randomUUID());
    expect(await pinnedRuns(workItemId)).toBe(1);
    const single = await specReady(ONE);
    expect(await pinnedRuns(single.workItemId)).toBe(0);
  });

  it("a re-spec of a split parent to a single pull request does not build the parent: the load says it has children, the build start is refused with a fixed stop, and the children are untouched", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const before = await kidsOf(workItemId);
    // A newer Spec version that plans one pull request (a table is stored only from two rows, so the newest version has none).
    await admin.query(
      `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'v2', encode(sha256(convert_to('v2', 'UTF8')), 'hex'), 'agent', '{}'::jsonb)`,
      [a.accountId, workItemId],
    );
    const loaded = await moduleOf().advanceLoadItem(a.accountId, workItemId);
    expect(loaded).toMatchObject({ stage: "spec_ready", hasChildren: true });
    expect(loaded).not.toHaveProperty("splits");
    expect(await startBuildForItem(writerPool, a.accountId, workItemId, randomUUID(), noStart)).toMatchObject({ status: "refused", reason: "parent_has_children" });
    expect(await executorRuns(workItemId)).toBe(0);
    expect(await kidsOf(workItemId)).toEqual(before);
    expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [workItemId])).rows[0]!.stage).toBe("spec_ready");
  });

  /** A split parent, approved (children made), then re-specced to a single pull request (version 2 has no table). */
  async function respecced(): Promise<{ a: SeedRefs; workItemId: string; kids: { id: string; planned_pr_key: string }[] }> {
    const { a, workItemId } = await specReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    await admin.query(
      `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'v2', encode(sha256(convert_to('v2', 'UTF8')), 'hex'), 'agent', '{}'::jsonb)`,
      [a.accountId, workItemId],
    );
    return { a, workItemId, kids: await kidsOf(workItemId) };
  }

  it.each(["merged", "closed_unmerged", "closed"])("a re-spec to one pull request when every child is %s is not refused for its children: the load does not flag them and the build start goes on", async (stage) => {
    const { a, workItemId, kids } = await respecced();
    await admin.query("UPDATE work_items SET stage = $2 WHERE parent_id = $1", [workItemId, stage]);
    expect(await moduleOf().advanceLoadItem(a.accountId, workItemId)).not.toHaveProperty("hasChildren");
    const out = await startBuildForItem(writerPool, a.accountId, workItemId, randomUUID(), noStart).catch((e: unknown) => ({ status: "threw", reason: String(e) }));
    expect(out).not.toMatchObject({ reason: "parent_has_children" });
    expect(await kidsOf(workItemId)).toEqual(kids);
  });

  it("a re-spec with one child still live is refused for its children, even when the other child is closed", async () => {
    const { a, workItemId } = await respecced();
    await admin.query("UPDATE work_items SET stage = 'closed' WHERE parent_id = $1 AND planned_pr_key = 'page-a'", [workItemId]);
    expect(await moduleOf().advanceLoadItem(a.accountId, workItemId)).toMatchObject({ hasChildren: true });
    expect(await startBuildForItem(writerPool, a.accountId, workItemId, randomUUID(), noStart)).toMatchObject({ status: "refused", reason: "parent_has_children" });
  });

  it("the panel path: publish through the real panel step (split), the person's approval through the route, then the sweep: both children reach started", async () => {
    const a = await account();
    const { workItemId } = await discussingItem(writerPool, a.accountId, { title: "Two pages", body: "Document both pages.", category: "feature", repoId: a.repoId });
    await admin.query("UPDATE work_items SET gh_number = $2, repo_id = $3 WHERE id = $1", [workItemId, nextNumber++, a.repoId]);
    // The triage step takes a panel item straight to Discussing, so the definer (Triaged only) cannot attach the envelope here: the envelope is written by the real writer and linked by the fixture.
    const envelopeId = await withTenant(appPool, a.accountId, a.userId, async (c) => (await writeEnvelopeVersion(c, { accountId: a.accountId, scope: "item", repoId: a.repoId, amountUsd: 20, estimateUsd: null, marginPct: null, minAmountUsd: PRICE })).envelopeId);
    await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [workItemId, envelopeId]);
    const writer = new FixtureWriter(admin, a.accountId);
    writer.output = () => ({ summary: "s", spec: "1. Page A exists.\n2. Page B exists.", acceptance_files: ["docs/a.md", "docs/b.md"], planned_prs: ROWS });
    const deps = { pool: writerPool, accountId: a.accountId, runner: new FixtureRunner(admin, a.accountId), writer, trigger: async () => undefined };
    expect(await runSpecStep(deps, { workItemId })).toMatchObject({ status: "published", version: 1 });
    // A replay of the publish step makes no second anchor.
    await runSpecStep(deps, { workItemId });
    expect(await pinnedRuns(workItemId)).toBe(1);

    const res = await approveByRoute(a, workItemId);
    expect([res.status, res.status === 202 ? "" : await res.text(), (await admin.query("SELECT role, status FROM agent_runs WHERE work_item_id = $1", [workItemId])).rows]).toEqual([202, "", expect.anything()]);
    const kids = await kidsOf(workItemId);
    expect(kids.map((k) => k.planned_pr_key)).toEqual(["page-a", "page-b"]);
    const sweep = sweepOf();
    expect(await sweep.gateChild(a.accountId, kids[0]!.id)).toEqual({ outcome: "started" });
    expect(await sweep.gateChild(a.accountId, kids[1]!.id)).toEqual({ outcome: "started" });
    expect(await executorRuns(workItemId)).toBe(0);
  });

  // ---- the repository's build slot is held ------------------------------------------------------------------------------------------------------
  /** Another item holding the repository's only build slot (a pull request open for it). */
  async function occupySlot(a: SeedRefs): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'pr_opened', $4)", [id, a.accountId, a.repoId, nextNumber++]);
    return id;
  }
  /** The real perform of the approval the route filed for `workItemId`, with the real slot reading; only the workflow starter is recorded. */
  async function performFiled(_a: SeedRefs, workItemId: string): Promise<{ outcome: unknown; started: AdvanceStartArgs[] }> {
    const started: AdvanceStartArgs[] = [];
    const m = createAdvanceModule(writerPool, {
      starter: null as never, resolveRunSeat: async () => ({ ok: true }) as never, startAdvance: async (args) => void started.push(args), triage: null, registry: {} as never,
      buildWaitReason: readBuildWaitReason,
    });
    const filed = (await admin.query<{ id: string }>("SELECT id FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item' AND state = 'accepted' ORDER BY created_at DESC LIMIT 1", [workItemId])).rows[0]!;
    const facade = createRunActionFacade(writerPool, {} as never);
    expect(await facade.claimRunAction(filed.id, 600)).not.toBeNull();
    const outcome = (await m.performAdvanceWorkItem(filed.id) as { outcome: unknown }).outcome;
    await facade.settleRunAction(filed.id, { state: "done", outcome: outcome as never }); // the request is performed, as the worker's loop leaves it
    return { outcome, started };
  }
  const waitFacts = async (id: string) => (await admin.query("SELECT code FROM work_item_driver_events WHERE work_item_id = $1 AND kind IN ('stage_waiting', 'build_waiting')", [id])).rows;

  it("slot held: a split parent's approval settles started with no wait fact (it takes no slot), and the children are launched by the sweep as they are with a free slot", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    await occupySlot(a);
    // The slot reading itself says the parent would wait, so only the split guard keeps the false wait off the card.
    expect(await readBuildWaitReason(writerPool, a.accountId, workItemId)).not.toBeNull();
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const { outcome, started } = await performFiled(a, workItemId);
    expect(outcome).toEqual({ work_item_id: workItemId, advance: "started" });
    expect(started).toHaveLength(1);
    expect(await waitFacts(workItemId)).toEqual([]);
    expect(await executorRuns(workItemId)).toBe(0);

    // The launch gate does not look at the slot: both children are launched (a request each), and each takes its turn at the slot inside its own workflow.
    const kids = await kidsOf(workItemId);
    const sweep = sweepOf();
    for (const k of kids) expect(await sweep.gateChild(a.accountId, k.id)).toEqual({ outcome: "started" });
    for (const k of kids) {
      const r = await performFiled(a, k.id);
      expect(r.outcome).toMatchObject({ work_item_id: k.id, advance: "waiting" });
      expect(r.started).toHaveLength(1);
      expect(await executorRuns(k.id)).toBe(0);
    }
    // A repeat pass launches nothing new: one request each.
    for (const k of kids) {
      expect(await sweep.gateChild(a.accountId, k.id)).toEqual({ outcome: "replayed" });
      expect((await admin.query("SELECT 1 FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'", [k.id])).rows).toHaveLength(1);
    }
  });

  it("slot held: a Spec that plans one pull request still waits for the slot, so the split guard skips only a parent", async () => {
    const { a, workItemId } = await specReady(ONE);
    await occupySlot(a);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const { outcome } = await performFiled(a, workItemId);
    expect(outcome).toMatchObject({ advance: "waiting" });
    expect(await waitFacts(workItemId)).toHaveLength(1);
  });

  it("slot free: a split parent settles started, as before", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    expect((await performFiled(a, workItemId)).outcome).toEqual({ work_item_id: workItemId, advance: "started" });
    expect(await waitFacts(workItemId)).toEqual([]);
  });

  // ---- the slot wake covers a planned child whose workflow ended ----------------------------------------------------------------------------------
  /** A held slot, the split parent approved through the route, both children launched by the real sweep and settled `waiting` by the real perform. */
  async function waitingChildren(): Promise<{ a: SeedRefs; workItemId: string; holder: string; kids: { id: string; planned_pr_key: string }[] }> {
    const { a, workItemId } = await specReady(SPLIT);
    const holder = await occupySlot(a);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    await performFiled(a, workItemId);
    const kids = await kidsOf(workItemId);
    for (const k of kids) {
      expect(await sweepOf().gateChild(a.accountId, k.id)).toEqual({ outcome: "started" });
      expect((await performFiled(a, k.id)).outcome).toMatchObject({ advance: "waiting" });
    }
    return { a, workItemId, holder, kids };
  }
  /** The child workflows ended (timeout or crash): their waiting facts are old and no run lives. */
  const orphan = (ids: string[]) => admin.query("UPDATE work_item_driver_events SET created_at = now() - interval '1 hour' WHERE work_item_id = ANY($1::uuid[]) AND kind = 'stage_waiting'", [ids]);
  const wakeEntry = PARKED_STAGE_REGISTRY.build!;
  /** The real stage-resume sweep. `takesSlot`: a started workflow moves its item to PR opened, the way the real one takes the slot. */
  function wake(started: AdvanceStartArgs[], takesSlot: boolean) {
    return createStageResume(writerPool, {
      resolveRunSeat: async () => {
        throw new Error("the slot wake never asks for a seat");
      },
      startAdvance: async (args) => {
        started.push(args);
        if (takesSlot) await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [args.workItemId]);
      },
      buildWaitReason: (accountId, id) => readBuildWaitReason(writerPool, accountId, id),
      log: () => undefined,
    });
  }
  const freeSlot = async (a: SeedRefs, id: string) => void (await withTenant(appPool, a.accountId, (c) => recordStage(c, { workItemId: id, toStage: "merged", at: new Date(), source: "webhook", sourceRef: `t:${randomUUID()}` })));
  const mineOf = (started: AdvanceStartArgs[], a: SeedRefs) => started.filter((s) => s.accountId === a.accountId);
  const cardOf = (a: SeedRefs, id: string) => getWorkItemActivity({ pool: appPool, principal: { accountId: a.accountId, userId: a.userId, role: "owner" } }, id);

  it("slot held, parent approved, child workflows gone: a freed slot starts exactly one child, a repeat pass none, and the second child when the first leaves the slot", async () => {
    const { a, holder, kids } = await waitingChildren();
    await orphan(kids.map((k) => k.id));
    const started: AdvanceStartArgs[] = [];
    await wake(started, true).sweepParkedStages([wakeEntry]);
    expect(mineOf(started, a)).toEqual([]); // still held: nothing starts
    await freeSlot(a, holder);
    await wake(started, true).sweepParkedStages([wakeEntry]);
    expect(mineOf(started, a)).toHaveLength(1);
    const first = mineOf(started, a)[0]!;
    expect(kids.map((k) => k.id)).toContain(first.workItemId);
    const approval = (await admin.query<{ id: string }>("SELECT id FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'", [first.workItemId])).rows[0]!.id;
    expect(first).toMatchObject({ userId: a.userId, actionId: approval, specVersion: 1 });
    // A repeat pass: the first child holds the slot, the second is not started beside it.
    await wake(started, true).sweepParkedStages([wakeEntry]);
    expect(mineOf(started, a)).toHaveLength(1);
    expect(Number((await admin.query("SELECT count(*) AS n FROM work_item_driver_events WHERE work_item_id = $1 AND dedupe_key LIKE 'slotwake:%'", [first.workItemId])).rows[0].n)).toBe(1);
    // The first child's pull request merges: the slot frees and the second child starts, once.
    await freeSlot(a, first.workItemId);
    await wake(started, true).sweepParkedStages([wakeEntry]);
    await wake(started, true).sweepParkedStages([wakeEntry]);
    const all = mineOf(started, a).map((s) => s.workItemId);
    expect(all).toHaveLength(2);
    expect(new Set(all)).toEqual(new Set(kids.map((k) => k.id)));
  });

  it("one start per repository per pass, even when the slot looks free for the second child", async () => {
    const { a, holder, kids } = await waitingChildren();
    await orphan(kids.map((k) => k.id));
    await freeSlot(a, holder);
    const started: AdvanceStartArgs[] = [];
    await wake(started, false).sweepParkedStages([wakeEntry]); // this starter takes no slot, so only the repository rule holds the second child back
    expect(mineOf(started, a)).toHaveLength(1);
  });

  it("two passes at the same moment start the child once: the once-only claim", async () => {
    const { a, holder, kids } = await waitingChildren();
    await orphan(kids.map((k) => k.id));
    await freeSlot(a, holder);
    const started: AdvanceStartArgs[] = [];
    await Promise.all([wake(started, false).sweepParkedStages([wakeEntry]), wake(started, false).sweepParkedStages([wakeEntry])]);
    expect(mineOf(started, a)).toHaveLength(1);
  });

  it("the card says a waiting child starts by itself, and the wake does it", async () => {
    const { a, kids } = await waitingChildren();
    const n = (await cardOf(a, kids[0]!.id)).notice!;
    expect(n).toMatchObject({ kind: "build_slot_wait", autoStart: true });
    expect(buildWaitSentence(n.reason!, n.holder ?? null, n.autoStart !== false)).toContain("starts by itself");
  });

  it("a child with no launch request never starts, and its card says a person has to act", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    const holder = await occupySlot(a);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const [kid] = await kidsOf(workItemId);
    // Its waiting fact exists, with no launch behind it.
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 'waiting_for_build_slot_repo', 0, $3)", [a.accountId, kid!.id, randomUUID()]);
    expect((await cardOf(a, kid!.id)).notice).toMatchObject({ kind: "build_slot_wait", autoStart: false });
    await orphan([kid!.id]);
    await freeSlot(a, holder);
    const started: AdvanceStartArgs[] = [];
    await wake(started, true).sweepParkedStages([wakeEntry]);
    expect(mineOf(started, a)).toEqual([]);
  });

  it("only a child counts a waiting launch as its approval: an ordinary item at Spec ready whose request settled waiting is not started", async () => {
    const { a, workItemId } = await specReady(ONE);
    const holder = await occupySlot(a);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    expect((await performFiled(a, workItemId)).outcome).toMatchObject({ advance: "waiting" });
    await orphan([workItemId]);
    await freeSlot(a, holder);
    const started: AdvanceStartArgs[] = [];
    await wake(started, true).sweepParkedStages([wakeEntry]);
    expect(mineOf(started, a)).toEqual([]);
  });

  it("a child whose parent planned a newer Spec version after the launch is not started under the old launch", async () => {
    const { a, kids, holder } = await waitingChildren();
    await orphan(kids.map((k) => k.id));
    await admin.query("UPDATE spec_versions SET created_at = now() + interval '1 minute' WHERE id IN (SELECT planned_pr_spec_version_id FROM work_items WHERE id = ANY($1::uuid[]))", [kids.map((k) => k.id)]);
    await freeSlot(a, holder);
    const started: AdvanceStartArgs[] = [];
    await wake(started, true).sweepParkedStages([wakeEntry]);
    expect(mineOf(started, a)).toEqual([]);
  });

  // ---- the person's approval of a split parent starts its children (the live switchover blocker) ---------------------------------------------------
  /**
   * The live order on staging: automatic starts are off (no weekly auto-start limit) and the repo has no `launch_sub_item` dial row. The person clicks
   * "Approve the Spec and build"; the parent's request is performed (its workflow answers `children_launched`); the cron's auto-start pass runs; then every
   * advance request a child has is performed. Each child must reach the build's start (`advance: started`, the workflow started for the child).
   * The approval route runs with the real sub-item approver on the receipt login, the way apps/web installs it.
   */
  async function liveAccount(): Promise<SeedRefs> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [a.accountId]);
    return a;
  }
  async function liveSpecReady(output: unknown): Promise<{ a: SeedRefs; workItemId: string }> {
    const a = await liveAccount();
    const t = await runTriageStep(
      { pool: writerPool, accountId: a.accountId, classifier: fixtureClassifier("doc") },
      { mode: "new", event: { ...OWNER, body: "Document both pages." }, title: "Docs pages", sourceEventId: randomUUID(), repoId: a.repoId },
    );
    if (t.status !== "triaged") throw new Error(`fixture: ${JSON.stringify(t)}`);
    await admin.query("UPDATE work_items SET gh_number = $2, repo_id = $3 WHERE id = $1", [t.workItemId, nextNumber++, a.repoId]);
    const pmRun = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, t.workItemId, JSON.stringify(output)]);
    expect(await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId: t.workItemId, haltEpoch: 0 }, pmRun, randomUUID())).toMatchObject({ status: "published", version: 1 });
    return { a, workItemId: t.workItemId };
  }
  const withApprover = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = subItemApprovalDeps.getApprover;
    subItemApprovalDeps.getApprover = async () => (input) => approveSubItem({ pool: receiptPool, principal: input.principal, child }, { workItemId: input.workItemId, key: input.key, ...(input.viaParentApproval === true ? { viaParentApproval: true } : {}) });
    try {
      return await fn();
    } finally {
      subItemApprovalDeps.getApprover = prev;
    }
  };
  const acceptedFor = async (id: string) => (await admin.query("SELECT id FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item' AND state = 'accepted'", [id])).rows;

  it("automatic starts off: approve the split parent, its workflow answers children_launched, the cron's pass runs, and each child's build starts, with a person's receipt naming the parent's approval", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    signal.sent.length = 0;
    expect((await withApprover(() => approveByRoute(a, workItemId))).status).toBe(202);
    const parent = await performFiled(a, workItemId);
    expect(parent.outcome).toEqual({ work_item_id: workItemId, advance: "started" });
    expect(await moduleOf().advanceLoadItem(a.accountId, workItemId)).toMatchObject({ splits: true });
    await sweepOf().sweepAutoStart();

    const kids = await kidsOf(workItemId);
    expect(kids.map((k) => k.planned_pr_key)).toEqual(["page-a", "page-b"]);
    for (const k of kids) {
      expect(await acceptedFor(k.id)).toHaveLength(1);
      const r = await performFiled(a, k.id);
      expect(r.outcome).toEqual({ work_item_id: k.id, advance: "started" });
      expect(r.started.map((s) => s.workItemId)).toEqual([k.id]);
      expect(r.started[0]).toMatchObject({ userId: a.userId, personFiled: true });
    }
    // Each launch is the person's own (a receipt each, in their name, naming the parent's approval), and the worker was told at once.
    const receipts = (await admin.query("SELECT sub_item_key, actor, approval_id FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'launch_sub_item' ORDER BY sub_item_key", [workItemId])).rows;
    expect(receipts.map((r) => r.sub_item_key)).toEqual(["page-a", "page-b"]);
    // The receipt names the parent's approval it came from (the approval row names the parent and who approved it), so it is told apart from a card click.
    const parentApproval = (await admin.query<{ id: string; work_item_id: string; approved_by: string }>("SELECT id, work_item_id, approved_by FROM work_item_approvals WHERE work_item_id = $1", [workItemId])).rows;
    expect(parentApproval).toHaveLength(1);
    expect(parentApproval[0]).toMatchObject({ work_item_id: workItemId, approved_by: a.userId });
    for (const r of receipts) expect(r).toMatchObject({ actor: a.userId, approval_id: parentApproval[0]!.id });
    const kicked = signal.sent.filter((m) => m.kind === "advance_work_item").map((m) => m.accountId);
    expect(kicked.filter((x) => x === a.accountId).length).toBeGreaterThanOrEqual(3);
    expect(await executorRuns(workItemId)).toBe(0);
  });

  it("automatic starts off: a repeat click starts nothing twice", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    expect((await withApprover(() => approveByRoute(a, workItemId))).status).toBe(202);
    const kids = await kidsOf(workItemId);
    for (const k of kids) expect(await acceptedFor(k.id)).toHaveLength(1);
    expect((await withApprover(() => approveByRoute(a, workItemId))).status).toBe(202);
    for (const k of kids) expect((await admin.query("SELECT 1 FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'", [k.id])).rows).toHaveLength(1);
  });

  it("the parent's approval keeps the planned order: a child that waits on a sibling is not started by it", async () => {
    const ORDERED = { ...SPLIT, planned_prs: [{ key: "page-a", title: "Docs page A", depends_on: [] }, { key: "page-b", title: "Docs page B", depends_on: ["page-a"] }] };
    const { a, workItemId } = await liveSpecReady(ORDERED);
    expect((await withApprover(() => approveByRoute(a, workItemId))).status).toBe(202);
    const kids = await kidsOf(workItemId);
    expect(await acceptedFor(kids[0]!.id)).toHaveLength(1);
    expect(await acceptedFor(kids[1]!.id)).toHaveLength(0);
  });

  it("a launch that is refused (no room under the parent's envelope) does not fail the approval, and nothing is started", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    const prev = subItemApprovalDeps.getApprover;
    const tight: ChildLaunchDeps = { buildSupported: true, room: async () => ({ fits: false, remainingUsd: 0, priceUsd: PRICE }) };
    subItemApprovalDeps.getApprover = async () => (input) => approveSubItem({ pool: receiptPool, principal: input.principal, child: tight }, { workItemId: input.workItemId, key: input.key, ...(input.viaParentApproval === true ? { viaParentApproval: true } : {}) });
    try {
      expect((await approveByRoute(a, workItemId)).status).toBe(202);
    } finally {
      subItemApprovalDeps.getApprover = prev;
    }
    for (const k of await kidsOf(workItemId)) expect(await acceptedFor(k.id)).toHaveLength(0);
    expect(await acceptedFor(workItemId)).toHaveLength(1);
  });

  it("one child's refused launch does not stop the next child from starting", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    const prev = subItemApprovalDeps.getApprover;
    // The room refuses the first child offered, whichever it is, and has room for the next.
    let refusedChild: string | null = null;
    const firstFull: ChildLaunchDeps = {
      buildSupported: true,
      room: async (c, input) => {
        if (refusedChild === null || refusedChild === input.childId) {
          refusedChild = input.childId;
          return { fits: false, remainingUsd: 0, priceUsd: PRICE };
        }
        return room(c, input);
      },
    };
    subItemApprovalDeps.getApprover = async () => (input) => approveSubItem({ pool: receiptPool, principal: input.principal, child: firstFull }, { workItemId: input.workItemId, key: input.key, ...(input.viaParentApproval === true ? { viaParentApproval: true } : {}) });
    try {
      expect((await approveByRoute(a, workItemId)).status).toBe(202);
    } finally {
      subItemApprovalDeps.getApprover = prev;
    }
    const kids = await kidsOf(workItemId);
    expect(refusedChild).not.toBeNull();
    for (const k of kids) expect(await acceptedFor(k.id)).toHaveLength(k.id === refusedChild ? 0 : 1);
  });

  it("the slot wake never restarts a split parent: its old waiting fact is skipped, and the waiting child takes the freed slot", async () => {
    const { a, workItemId, holder, kids } = await waitingChildren();
    // The parent's own old waiting fact, from before a split parent stopped waiting for the slot.
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 'waiting_for_build_slot_repo', 0, $3)", [a.accountId, workItemId, randomUUID()]);
    await orphan([workItemId, ...kids.map((k) => k.id)]);
    await freeSlot(a, holder);
    const started: AdvanceStartArgs[] = [];
    await wake(started, true).sweepParkedStages([wakeEntry]);
    const mine = mineOf(started, a).map((s) => s.workItemId);
    expect(mine).not.toContain(workItemId);
    expect(mine).toHaveLength(1);
    expect(kids.map((k) => k.id)).toContain(mine[0]);
  });

  it("the dial's launch marks the run-action sweep, so the child's request is performed on the next tick and not at the half-hour backstop", async () => {
    const { a, workItemId } = await specReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const marks = new Map<string, number>();
    setPendingHooks({ store: { get: async (k) => marks.get(k) ?? null, set: async (k, v) => void marks.set(k, v), delete: async (k) => void marks.delete(k) } });
    try {
      const counts = await sweepOf().sweepAutoStart();
      expect(counts.children?.started ?? 0).toBeGreaterThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 20));
      expect(marks.has("pending:run-action-sweep")).toBe(true);
    } finally {
      setPendingHooks(null);
    }
    for (const k of await kidsOf(workItemId)) expect(await acceptedFor(k.id)).toHaveLength(1);
  });

  // ---- the parent approval's own guards ----------------------------------------------------------------------------------------------------------------
  it("a card click on a planned PR leaves no approval on its receipt: only the parent's approval writes one", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202); // no approver installed: the parent's click starts nothing here
    const done = await approveSubItem({ pool: receiptPool, principal: { accountId: a.accountId, userId: a.userId }, child }, { workItemId, key: "page-a" });
    expect(done.childLaunchedId).not.toBeNull();
    const r = (await admin.query("SELECT actor, approval_id FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'launch_sub_item' AND sub_item_key = 'page-a'", [workItemId])).rows;
    expect(r).toEqual([{ actor: a.userId, approval_id: null }]);
  });

  it("the receipt writer refuses a parent approval that is not this person's newest one", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const spec = (await admin.query<{ id: string }>("SELECT id FROM spec_versions WHERE work_item_id = $1", [workItemId])).rows[0]!.id;
    const anchor = (await admin.query<{ id: string }>("SELECT id FROM agent_runs WHERE work_item_id = $1 AND spec_version_id = $2", [workItemId, spec])).rows[0]!.id;
    const { writeSubItemApprovalReceipt } = await import("@fx/db/src/receiptWriter.js");
    await expect(withTenant(receiptPool, a.accountId, a.userId, (c) => writeSubItemApprovalReceipt(c, { runId: anchor, workItemId, key: "page-a", specVersionId: spec, dialVersion: 0, viaApprovalId: randomUUID() }))).rejects.toMatchObject({ code: "22023", message: expect.stringContaining("not this person's newest") });
    const approvalId = (await admin.query<{ id: string }>("SELECT id FROM work_item_approvals WHERE work_item_id = $1", [workItemId])).rows[0]!.id;
    // Another admin of the account cannot claim the first person's approval as theirs.
    const second = randomUUID();
    await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [second, `second-${second}@example.test`]);
    await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')", [a.accountId, second]);
    await expect(withTenant(receiptPool, a.accountId, second, (c) => writeSubItemApprovalReceipt(c, { runId: anchor, workItemId, key: "page-a", specVersionId: spec, dialVersion: 0, viaApprovalId: approvalId }))).rejects.toMatchObject({ code: "22023", message: expect.stringContaining("not this person's newest") });
    // The same call by the person who approved, naming the real approval, is written with the approval on it.
    const ok = await withTenant(receiptPool, a.accountId, a.userId, (c) => writeSubItemApprovalReceipt(c, { runId: anchor, workItemId, key: "page-a", specVersionId: spec, dialVersion: 0, viaApprovalId: approvalId }));
    expect((await admin.query("SELECT approval_id FROM decision_receipts WHERE id = $1", [ok.id])).rows[0]).toEqual({ approval_id: approvalId });
  });

  /** The parent's Spec version, the run pinned to it, and the receipt writer as the approving person. */
  async function receiptFixture(): Promise<{ a: SeedRefs; workItemId: string; spec: string; anchor: string; approvalId: string; write: (input: { specVersionId: string; runId: string; viaApprovalId: string; workItemId?: string }) => Promise<{ id: string }> }> {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202);
    const spec = (await admin.query<{ id: string }>("SELECT id FROM spec_versions WHERE work_item_id = $1", [workItemId])).rows[0]!.id;
    const anchor = (await admin.query<{ id: string }>("SELECT id FROM agent_runs WHERE work_item_id = $1 AND spec_version_id = $2", [workItemId, spec])).rows[0]!.id;
    const approvalId = (await admin.query<{ id: string }>("SELECT id FROM work_item_approvals WHERE work_item_id = $1", [workItemId])).rows[0]!.id;
    const { writeSubItemApprovalReceipt } = await import("@fx/db/src/receiptWriter.js");
    const write = (input: { specVersionId: string; runId: string; viaApprovalId: string; workItemId?: string }) =>
      withTenant(receiptPool, a.accountId, a.userId, (c) => writeSubItemApprovalReceipt(c, { runId: input.runId, workItemId: input.workItemId ?? workItemId, key: "page-a", specVersionId: input.specVersionId, dialVersion: 0, viaApprovalId: input.viaApprovalId }));
    return { a, workItemId, spec, anchor, approvalId, write };
  }
  const refusedAsNotNewest = { code: "22023", message: expect.stringContaining("not this person's newest") };

  it("the receipt writer refuses an approval made for an older Spec version once the item was re-specced", async () => {
    const { a, workItemId, approvalId, write } = await receiptFixture();
    // Version 2 is published and a run is pinned to it; the newest approval still names version 1.
    const v2 = (await admin.query<{ id: string }>(
      `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'v2', encode(sha256(convert_to('v2', 'UTF8')), 'hex'), 'agent', $3::jsonb) RETURNING id`,
      [a.accountId, workItemId, JSON.stringify({ planned_prs: SPLIT.planned_prs })],
    )).rows[0]!.id;
    const run2 = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, spec_version_id) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4)", [run2, a.accountId, workItemId, v2]);
    await expect(write({ specVersionId: v2, runId: run2, viaApprovalId: approvalId })).rejects.toMatchObject(refusedAsNotNewest);
    expect((await admin.query("SELECT 1 FROM decision_receipts WHERE work_item_id = $1 AND spec_version_id = $2", [workItemId, v2])).rows).toEqual([]);
  });

  it("the receipt writer refuses an older approval of the same item, and takes the newest", async () => {
    const { a, workItemId, spec, anchor, approvalId: older, write } = await receiptFixture();
    // A later approval of the same Spec version by the same person (the row the definer would write on a new click).
    const newer = (await admin.query<{ id: string }>(
      "INSERT INTO work_item_approvals (account_id, work_item_id, approved_by, spec_version_id, source, created_at) VALUES ($1, $2, $3, $4, 'work_item_approve', now() + interval '1 second') RETURNING id",
      [a.accountId, workItemId, a.userId, spec],
    )).rows[0]!.id;
    await expect(write({ specVersionId: spec, runId: anchor, viaApprovalId: older })).rejects.toMatchObject(refusedAsNotNewest);
    const ok = await write({ specVersionId: spec, runId: anchor, viaApprovalId: newer });
    expect((await admin.query("SELECT approval_id FROM decision_receipts WHERE id = $1", [ok.id])).rows[0]).toEqual({ approval_id: newer });
  });

  it("the receipt writer refuses an approval of another work item, in this account or another one", async () => {
    const { spec, anchor, write } = await receiptFixture();
    // Another approved split parent of another account, and another approved split parent of the same account.
    const elsewhere = await receiptFixture();
    await expect(write({ specVersionId: spec, runId: anchor, viaApprovalId: elsewhere.approvalId })).rejects.toMatchObject(refusedAsNotNewest);
    const { a } = elsewhere;
    const sibling = await (async () => {
      const t = await runTriageStep(
        { pool: writerPool, accountId: a.accountId, classifier: fixtureClassifier("doc") },
        { mode: "new", event: { ...OWNER, body: "Document more pages." }, title: "More pages", sourceEventId: randomUUID(), repoId: a.repoId },
      );
      if (t.status !== "triaged") throw new Error("fixture");
      await admin.query("UPDATE work_items SET gh_number = $2, repo_id = $3 WHERE id = $1", [t.workItemId, nextNumber++, a.repoId]);
      const pmRun = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, t.workItemId, JSON.stringify(SPLIT)]);
      await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId: t.workItemId, haltEpoch: 0 }, pmRun, randomUUID());
      expect((await approveByRoute(a, t.workItemId)).status).toBe(202);
      return (await admin.query<{ id: string }>("SELECT id FROM work_item_approvals WHERE work_item_id = $1", [t.workItemId])).rows[0]!.id;
    })();
    await expect(elsewhere.write({ specVersionId: elsewhere.spec, runId: elsewhere.anchor, viaApprovalId: sibling })).rejects.toMatchObject(refusedAsNotNewest);
  });

  it("a getApprover that throws still answers 202: the approval and the parent's request stand, and no child is started", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    const prev = subItemApprovalDeps.getApprover;
    subItemApprovalDeps.getApprover = async () => {
      throw new Error("approver unavailable");
    };
    try {
      expect((await approveByRoute(a, workItemId)).status).toBe(202);
    } finally {
      subItemApprovalDeps.getApprover = prev;
    }
    expect(await acceptedFor(workItemId)).toHaveLength(1);
    expect((await admin.query("SELECT 1 FROM work_item_approvals WHERE work_item_id = $1", [workItemId])).rows).toHaveLength(1);
    for (const k of await kidsOf(workItemId)) expect(await acceptedFor(k.id)).toHaveLength(0);
  });

  it("an approval of an item that is not a split parent never asks for the approver", async () => {
    const { a, workItemId } = await liveSpecReady(ONE);
    const prev = subItemApprovalDeps.getApprover;
    let asked = 0;
    subItemApprovalDeps.getApprover = async () => {
      asked += 1;
      return null;
    };
    try {
      expect((await approveByRoute(a, workItemId)).status).toBe(202);
    } finally {
      subItemApprovalDeps.getApprover = prev;
    }
    expect(asked).toBe(0);
  });

  it("another split parent's ready children are left alone by this parent's approval", async () => {
    const a = await liveAccount();
    const mk = async (rows: typeof ROWS) => {
      const t = await runTriageStep(
        { pool: writerPool, accountId: a.accountId, classifier: fixtureClassifier("doc") },
        { mode: "new", event: { ...OWNER, body: "Document the pages." }, title: "Docs pages", sourceEventId: randomUUID(), repoId: a.repoId },
      );
      if (t.status !== "triaged") throw new Error(`fixture: ${JSON.stringify(t)}`);
      await admin.query("UPDATE work_items SET gh_number = $2, repo_id = $3 WHERE id = $1", [t.workItemId, nextNumber++, a.repoId]);
      const pmRun = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, t.workItemId, JSON.stringify({ ...SPLIT, planned_prs: rows })]);
      await moduleOf().advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId: t.workItemId, haltEpoch: 0 }, pmRun, randomUUID());
      return t.workItemId;
    };
    const other = await mk([{ key: "page-c", title: "Docs page C", depends_on: [] }, { key: "page-d", title: "Docs page D", depends_on: [] }]);
    // The other parent is approved with no approver installed: its children are ready and not started.
    expect((await approveByRoute(a, other)).status).toBe(202);
    const otherKids = await kidsOf(other);
    expect(otherKids).toHaveLength(2);
    const mine = await mk(ROWS);
    const offered: string[] = [];
    const prev = subItemApprovalDeps.getApprover;
    subItemApprovalDeps.getApprover = async () => (input) => {
      offered.push(`${input.workItemId}:${input.key}`);
      return approveSubItem({ pool: receiptPool, principal: input.principal, child }, { workItemId: input.workItemId, key: input.key, ...(input.viaParentApproval === true ? { viaParentApproval: true } : {}) });
    };
    try {
      expect((await approveByRoute(a, mine)).status).toBe(202);
    } finally {
      subItemApprovalDeps.getApprover = prev;
    }
    expect(offered.sort()).toEqual([`${mine}:page-a`, `${mine}:page-b`]);
    for (const k of otherKids) expect(await acceptedFor(k.id)).toHaveLength(0);
    for (const k of await kidsOf(mine)) expect(await acceptedFor(k.id)).toHaveLength(1);
  });

  it("a token principal starts no children, and never asks for the approver", async () => {
    const { a, workItemId } = await liveSpecReady(SPLIT);
    expect((await approveByRoute(a, workItemId)).status).toBe(202); // the approval itself, by the person, with no approver installed
    const { startSplitParentChildren } = await import("../../api/src/routes/split-parent-children.js");
    let asked = 0;
    const counts = await startSplitParentChildren(
      { pool: appPool, principal: { accountId: a.accountId, userId: a.userId, tokenId: randomUUID(), role: "owner" } as never },
      workItemId,
      { getApprover: async () => { asked += 1; return (input) => approveSubItem({ pool: receiptPool, principal: input.principal, child }, { workItemId: input.workItemId, key: input.key }); }, signal },
    );
    expect(counts).toEqual({ offered: 0, started: 0, refused: 0 });
    expect(asked).toBe(0);
    for (const k of await kidsOf(workItemId)) expect(await acceptedFor(k.id)).toHaveLength(0);
  });
});

import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { applyMappedEvent, mapEvent, type GithubPullRequestPayload } from "@fx/github";
import { recordChildBranch } from "@fx/runner";
import { listStalledItems } from "@fx/core/src/work-items/stalled.js";
import { readOperatorFacts } from "@fx/core/src/work-items/operatorActions.js";
import { STACKED_MERGED_OFF_MAIN_SENTENCE } from "@fx/core/src/work-items/stackedMerge.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import type { ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { getWorkItemActivity } from "@fx/core/src/work-items/activity.js";
import { reopenWorkItem } from "@fx/core/src/work-items/operatorMoves.js";
import { SPLIT_COMPLETE_REASON, SPLIT_ISSUE_LEFT_REASON, SPLIT_SETTLE_MS } from "@fx/core/src/work-items/splitComplete.js";
import { InstallationHttpError, InstallationTokenError } from "@fx/github";
import { createAutoStartSweep } from "../src/autoStartSweep.js";
import type { IssueCloseOpen } from "../src/privateIssueClose.js";

/** [pg] A split item closes itself once every planned part has merged and nothing of the family is left open (splitComplete.ts, migration 1262). */
const LOGIN = "fx_split_parent_done_test";
const PRICE = 1;
const LATER = SPLIT_SETTLE_MS + 60_000;

describe("a split item closes itself once it is done [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  let appPool: Pool;
  const child: ChildLaunchDeps = { buildSupported: true, room: async () => ({ fits: true, remainingUsd: 100, priceUsd: PRICE }) };
  /** How far ahead of the database's clock the sweep's clock runs. */
  let ahead = LATER;
  let issueDown = false;
  const calls: string[] = [];
  const issueState = new Map<string, string>();

  /** What GitHub, or the client opened for it, answers instead: an error to throw, or a status and body for one method. */
  let openFails: Error | null = null;
  let answers: { method: "GET" | "PATCH"; status?: number; body?: unknown; throws?: Error } | null = null;

  const closeIssue: IssueCloseOpen = async ({ owner, name }) => {
    if (openFails) throw openFails;
    return {
      request: async ({ method, path }: { method: string; path: string }) => {
        calls.push(`${method} ${path}`);
        if (issueDown) return { status: 502, body: {} };
        expect(path.startsWith(`/repos/${owner}/${name}/issues/`)).toBe(true);
        if (answers?.method === method) {
          if (answers.throws) throw answers.throws;
          return { status: answers.status!, body: answers.body ?? {} };
        }
        if (method === "PATCH") issueState.set(path, "closed");
        return { status: 200, body: { number: Number(path.split("/").pop()), state: issueState.get(path) ?? "open" } };
      },
    };
  };
  const sweep = () => createAutoStartSweep({ receiptPool, firstRunUsd: async () => PRICE, child, warn: () => {}, closeIssue, now: () => new Date(Date.now() + ahead) });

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
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), receiptPool.end(), appPool.end()]);
  });
  beforeEach(() => {
    ahead = LATER;
    issueDown = false;
    openFails = null;
    answers = null;
    calls.length = 0;
    issueState.clear();
  });

  const reasonOf = async (f: PlannedFixture) =>
    (await getWorkItemActivity({ pool: appPool, principal: { accountId: f.t.accountId, userId: f.t.userId, role: "owner" } }, f.parent))!.closings!.map((c) => c.reason);
  const mintRefused = (status: number, ghMessage?: string) => new InstallationTokenError("mint_failed", { cause: { name: "MintRefused", status, ...(ghMessage ? { ghMessage } : {}) } });

  it.each([
    ["the issue is not there (404)", { answers: { method: "GET" as const, status: 404 } }],
    ["the issue was deleted (410)", { answers: { method: "GET" as const, status: 410 } }],
    ["the app may not read it (403)", { answers: { method: "GET" as const, status: 403, body: { message: "Resource not accessible by integration" } } }],
    ["the app may not close it (403)", { answers: { method: "PATCH" as const, status: 403, body: { message: "Resource not accessible by integration" } } }],
    ["the issue moved away", { answers: { method: "GET" as const, throws: new InstallationHttpError("redirect_refused") } }],
    ["the app is not installed", { openFails: new InstallationHttpError("no_installation") }],
    ["the installation is gone (mint 404)", { openFails: mintRefused(404) }],
    ["the permission was taken back (mint 422)", { openFails: mintRefused(422) }],
  ])("when GitHub will never close the issue (%s), the item closes and History says the issue was left", async (_name, how) => {
    const f = await split();
    openFails = "openFails" in how ? how.openFails : null;
    answers = "answers" in how ? how.answers : null;
    const counts = await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
    expect(counts.split_done?.issue_left).toBeGreaterThanOrEqual(1);
    expect(await reasonOf(f)).toEqual([SPLIT_ISSUE_LEFT_REASON]);
  });

  it.each([
    ["GitHub is down (503)", { answers: { method: "GET" as const, status: 503 } }],
    ["a rate limit (403)", { answers: { method: "GET" as const, status: 403, body: { message: "API rate limit exceeded for installation ID 1." } } }],
    ["a secondary rate limit on the close (403)", { answers: { method: "PATCH" as const, status: 403, body: { message: "You have exceeded a secondary rate limit." } } }],
    ["too many requests (429)", { answers: { method: "GET" as const, status: 429 } }],
    ["the network", { answers: { method: "GET" as const, throws: new InstallationHttpError("request_failed") } }],
    ["no token just now (mint 500)", { openFails: mintRefused(500) }],
    ["a rate limit on the token (mint 403)", { openFails: mintRefused(403, "API rate limit exceeded") }],
  ])("passing trouble (%s) is tried again, and the item stays open until then", async (_name, how) => {
    const f = await split();
    openFails = "openFails" in how ? how.openFails : null;
    answers = "answers" in how ? how.answers : null;
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("spec_ready");
    openFails = null;
    answers = null;
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
    expect(await reasonOf(f)).toEqual([SPLIT_COMPLETE_REASON]);
  });

  it("an issue already closed is done: nothing is written on GitHub and History has the plain reason", async () => {
    const f = await split();
    issueState.set(`/repos/acme/w-${f.t.repoId.slice(0, 8)}/issues/7`, "closed");
    await sweep().sweepAutoStart();
    expect([await stageOf(f.parent), gets(f).filter((c) => c.startsWith("PATCH"))]).toEqual(["closed", []]);
    expect(await reasonOf(f)).toEqual([SPLIT_COMPLETE_REASON]);
  });

  const setStage = (id: string, stage: string) => admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [id, stage]);
  const stageOf = async (id: string) => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [id])).rows[0].stage as string;
  const closings = async (id: string) => (await admin.query("SELECT source_ref FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'closed'", [id])).rows as { source_ref: string }[];
  const gets = (f: PlannedFixture) => calls.filter((c) => c.includes(`/w-${f.t.repoId.slice(0, 8)}/`));

  let prSeq = 100;
  const ghRepoId = 9001;

  /** One GitHub `pull_request` delivery for a part, through the webhook's own mapper. */
  async function deliver(f: PlannedFixture, p: { action: "opened" | "closed"; number: number; ref: string; base?: string; merged?: boolean }): Promise<void> {
    const fullName = `acme/w-${f.t.repoId.slice(0, 8)}`;
    const repo = { id: ghRepoId, full_name: fullName };
    const payload = {
      action: p.action, number: p.number,
      pull_request: {
        number: p.number, state: p.action === "closed" ? "closed" : "open", body: "Refs #7", created_at: "2026-10-26T12:00:00Z", merged: p.merged === true, merged_at: p.merged ? "2026-10-26T13:00:00Z" : null,
        user: { login: "fulcrumaxe[bot]", type: "Bot" }, author_association: "OWNER",
        head: { ref: p.ref, sha: "c".repeat(40), repo }, base: { ref: p.base ?? "main", sha: "d".repeat(40), repo },
      },
      repository: { ...repo, default_branch: "main" },
      installation: { id: 4243 },
    } as unknown as GithubPullRequestPayload;
    const ctx = { accountId: f.t.accountId, installationId: randomUUID(), repoId: f.t.repoId, repo: { accountId: f.t.accountId, repoId: f.t.repoId, ghRepoId, fullName }, deliveryId: `d-${randomUUID()}` };
    await withTenant(appPool, f.t.accountId, (client) => applyMappedEvent(client, ctx, mapEvent("pull_request", payload, { allowlist: [] })));
  }

  /** A part runs, opens its pull request and ends it: merged into `base`, or closed without a merge. */
  async function endPart(f: PlannedFixture, key: string, how: "merged" | "closed_unmerged", base = "main"): Promise<void> {
    const id = f.kids[key]!;
    const runId = randomUUID();
    const branch = `fx/7-${key}`;
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, updated_at) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', now())", [runId, f.t.accountId, id]);
    await setStage(id, "in_progress");
    await withTenant(appPool, f.t.accountId, (c) => recordChildBranch(c, f.t.accountId, runId, branch));
    const number = prSeq++;
    await deliver(f, { action: "opened", number, ref: branch });
    await deliver(f, { action: "closed", number, ref: branch, base, merged: how === "merged" });
  }

  /** A split item from issue 7 whose parts have all merged into main, unless `ends` says otherwise (`skip`: left for the test). */
  async function split(ends: Record<string, "closed_unmerged" | "skip"> = {}): Promise<PlannedFixture> {
    const f = await plannedFixture(admin, appPool, { envelopeUsd: 20, dial: "ask" });
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = $2 WHERE id = $1", [f.t.repoId, `w-${f.t.repoId.slice(0, 8)}`]);
    await admin.query("UPDATE work_items SET stage = 'spec_ready', kind = 'issue', gh_number = 7 WHERE id = $1", [f.parent]);
    for (const key of Object.keys(f.kids)) if (ends[key] !== "skip") await endPart(f, key, ends[key] === "closed_unmerged" ? "closed_unmerged" : "merged");
    return f;
  }

  /** The parent's row in the stalled list, or null. */
  async function stalled(f: PlannedFixture): Promise<{ why: string; actionLabel: string | null } | null> {
    const { items } = await listStalledItems({ pool: appPool, principal: { accountId: f.t.accountId, userId: f.t.userId } }, { limit: 100, now: new Date(Date.now() + ahead) });
    const row = items.find((i) => i.workItemId === f.parent);
    return row ? { why: row.why, actionLabel: row.actionLabel } : null;
  }
  async function followUp(f: PlannedFixture, key: string, disposition: "child" | "note", childId: string | null = null): Promise<string> {
    return (await admin.query<{ id: string }>(
      `INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition, child_id) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, $4, $5) RETURNING id`,
      [f.t.accountId, f.kids[key], createHash("sha256").update(`${key}-${disposition}`).digest("hex"), disposition, childId])).rows[0]!.id;
  }

  it("closes after the quiet time, with the reason in History, and closes its issue", async () => {
    const f = await split();
    await followUp(f, "api", "note");
    ahead = 0;
    await sweep().sweepAutoStart();
    expect([await stageOf(f.parent), gets(f)]).toEqual(["spec_ready", []]);

    ahead = LATER;
    const counts = await sweep().sweepAutoStart();
    expect(counts.split_done?.closed).toBeGreaterThanOrEqual(1);
    expect(await stageOf(f.parent)).toBe("closed");
    const path = `/repos/acme/w-${f.t.repoId.slice(0, 8)}/issues/7`;
    expect(gets(f)).toEqual([`GET ${path}`, `PATCH ${path}`]);
    const activity = await getWorkItemActivity({ pool: appPool, principal: { accountId: f.t.accountId, userId: f.t.userId, role: "owner" } }, f.parent);
    expect(activity.closings).toEqual([{ mine: false, name: "the app", reason: SPLIT_COMPLETE_REASON, at: expect.any(String) }]);
  });

  it("stays while a part is still going, or was closed without a merge", async () => {
    const going = await split({ ui: "skip" });
    await setStage(going.kids.ui!, "review_passed");
    const dropped = await split({ ui: "closed_unmerged" });
    await sweep().sweepAutoStart();
    expect([await stageOf(going.parent), await stageOf(dropped.parent)]).toEqual(["spec_ready", "spec_ready"]);
    expect([...gets(going), ...gets(dropped)]).toEqual([]);
    await endPart(going, "ui", "merged");
    await sweep().sweepAutoStart();
    expect([await stageOf(going.parent), await stageOf(dropped.parent)]).toEqual(["closed", "spec_ready"]);
  });

  it("stays when a part was merged only into another branch: that work has not reached the default branch", async () => {
    const f = await split({ ui: "skip" });
    await endPart(f, "ui", "merged", "fx/7-api");
    expect(await stageOf(f.kids.ui!)).toBe("merged");
    await sweep().sweepAutoStart();
    expect([await stageOf(f.parent), gets(f)]).toEqual(["spec_ready", []]);
    expect(await stalled(f)).toEqual({ why: expect.stringMatching(/“The screen” was merged into a branch other than main/), actionLabel: null });
  });

  it("a stacked part merged into its parent's branch is not merged: it goes to a person, and the split item says why", async () => {
    const f = await split({ ui: "skip" });
    const ui = f.kids.ui!;
    await admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [ui, f.kids.api]);
    await endPart(f, "ui", "merged", "fx/7-api");
    expect(await stageOf(ui)).toBe("needs_human");
    const principal = { accountId: f.t.accountId, userId: f.t.userId, role: "owner" as const };
    const notice = (await getWorkItemActivity({ pool: appPool, principal }, ui))!.notice;
    expect(notice).toEqual({ kind: "needs_human", reason: STACKED_MERGED_OFF_MAIN_SENTENCE });
    // The pull request is closed, so there is nothing to ask changes on.
    const facts = await withTenant(appPool, f.t.accountId, f.t.userId, (c) => readOperatorFacts(c, ui, "owner"));
    expect(facts?.pr_open).toBe(false);
    await sweep().sweepAutoStart();
    expect([await stageOf(f.parent), gets(f)]).toEqual(["spec_ready", []]);
    expect((await stalled(f))?.why).toMatch(/“The screen” was merged into a branch other than main/);
    // A job of the app that failed on the part afterwards says nothing about where its work went.
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'job_failed', 'later:job')", [f.t.accountId, ui]);
    expect((await stalled(f))?.why).toMatch(/“The screen” was merged into a branch other than main/);
    // A person closes the part: it still never reached main, and the words still say so.
    await setStage(ui, "closed");
    expect((await stalled(f))?.why).toMatch(/merged into a branch other than main/);
  });

  it.each([
    ["escalated", "max_fix_rounds"],
    ["stopped", "build_no_change"],
  ])("a part that was rebuilt after that and stops for another reason (%s) is not finished, and the split item no longer gives the old reason", async (kind, code) => {
    const f = await split({ ui: "skip" });
    const ui = f.kids.ui!;
    await admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [ui, f.kids.api]);
    await endPart(f, "ui", "merged", "fx/7-api");
    expect((await stalled(f))?.why).toMatch(/merged into a branch other than main/);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, $3, $4, $5)", [f.t.accountId, ui, kind, code, `later:${kind}`]);
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("spec_ready");
    expect((await stalled(f))?.why ?? "").not.toMatch(/branch other than main/);
  });

  it("a stacked part that GitHub moved to the default branch before the merge is merged as usual", async () => {
    const f = await split({ ui: "skip" });
    await admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [f.kids.ui, f.kids.api]);
    await endPart(f, "ui", "merged");
    expect(await stageOf(f.kids.ui!)).toBe("merged");
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
  });

  it("does not guess about a merge that is not on record, and says so", async () => {
    const f = await split({ ui: "skip" });
    await setStage(f.kids.ui!, "merged");
    await sweep().sweepAutoStart();
    expect([await stageOf(f.parent), gets(f)]).toEqual(["spec_ready", []]);
    expect((await stalled(f))?.why).toMatch(/not on record whether “The screen” reached main/);
  });

  it("names a part closed without a merge, only once nothing of the family is moving", async () => {
    const f = await split({ ui: "closed_unmerged", docs: "skip" });
    await setStage(f.kids.docs!, "review_passed");
    expect(await stalled(f)).toBeNull();
    await endPart(f, "docs", "merged");
    expect(await stalled(f)).toEqual({ why: expect.stringMatching(/“The screen” was closed without being merged.*close this item/), actionLabel: null });
    // A part a person closed can be opened again, and the words say so.
    await setStage(f.kids.ui!, "closed");
    expect((await stalled(f))?.why).toMatch(/Reopen that part, or close this item/);
    const done = await split();
    expect(await stalled(done)).toBeNull();
  });

  it("is not closed again after a person reopens it, unless a part merges after that", async () => {
    const f = await split();
    await sweep().sweepAutoStart();
    await reopenWorkItem({ pool: appPool, principal: { accountId: f.t.accountId, userId: f.t.userId, role: "owner" } }, f.parent);
    await setStage(f.parent, "spec_ready");
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("spec_ready");
    await endPart(f, "ui", "merged");
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
  });

  it("stays while a follow-up is waiting to be made or its item is not finished", async () => {
    const f = await split();
    const waiting = await followUp(f, "api", "child");
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("spec_ready");

    const item = (await withTenant(appPool, f.t.accountId, f.t.userId, (c) => c.query<{ o_child_id: string }>("SELECT * FROM follow_up_child_create($1::uuid)", [waiting]))).rows[0]!.o_child_id;
    await setStage(item, "pr_opened");
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("spec_ready");

    await setStage(item, "merged");
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
  });

  it("stays while a run of the family is going", async () => {
    const f = await split();
    const run = (await admin.query<{ id: string }>("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'code-reviewer', 'local', 'running') RETURNING id", [f.t.accountId, f.kids.api])).rows[0]!.id;
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("spec_ready");
    await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [run]);
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
  });

  it("two passes at once close it once", async () => {
    const f = await split();
    await Promise.all([sweep().sweepAutoStart(), sweep().sweepAutoStart()]);
    expect(await closings(f.parent)).toHaveLength(1);
    expect((await closings(f.parent))[0]!.source_ref).toMatch(/^split_complete:/);
  });

  it("an issue GitHub cannot close keeps the item open, however long it has been done, until a later pass can close it", async () => {
    const f = await split();
    const path = `/repos/acme/w-${f.t.repoId.slice(0, 8)}/issues/7`;
    issueDown = true;
    // Done for a month before anybody asks, as an old split item is on the first pass after release.
    ahead = 30 * 24 * 60 * 60_000;
    const first = await sweep().sweepAutoStart();
    expect(first.split_done?.failed).toBeGreaterThanOrEqual(1);
    expect(await stageOf(f.parent)).toBe("spec_ready");
    ahead += LATER;
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("spec_ready");
    issueDown = false;
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
    expect(issueState.get(path)).toBe("closed");
  });

  it("an item a person reopens is left open, and a follow-up recorded late can be made again after the reopen", async () => {
    const f = await split();
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("closed");
    const late = await followUp(f, "api", "child");
    const make = () => withTenant(appPool, f.t.accountId, f.t.userId, (c) => c.query("SELECT * FROM follow_up_child_create($1::uuid)", [late]));
    await expect(make()).rejects.toMatchObject({ message: "parent_closed" });

    await reopenWorkItem({ pool: appPool, principal: { accountId: f.t.accountId, userId: f.t.userId, role: "owner" } }, f.parent);
    await sweep().sweepAutoStart();
    expect(await stageOf(f.parent)).toBe("triaged");
    await make();
    expect((await admin.query("SELECT child_id FROM work_item_follow_ups WHERE id = $1", [late])).rows[0].child_id).not.toBeNull();
  });
});

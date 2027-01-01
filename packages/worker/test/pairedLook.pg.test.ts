import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFakeSandbox, type AgentRuntime, type ExecutionTargetRegistry } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { readClosingSentence, readClosingState, readPublishedWithParts }from "@fx/core/src/work-items/partContext.js";
import { PRIVATE_PR_MARKER } from "@fx/core/src/work-items/stackParentPull.js";
import { phaseLine } from "../../runner/src/planePublish/protocol.js";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceReviewDeps } from "../src/advance.js";
import { createPlanePublish, type PlanePublishDeps } from "../src/planePublish.js";
import { createDuePartScan, createRefusedPublishScan, refusedPublishItems } from "../src/publishWake.js";
import { requestSiblingAdvance } from "../src/siblingConflictWake.js";

/**
 * [pg] A held part of a paired repository goes on by itself once what it left something to has merged: the private default branch is merged into its branch, its
 * open public pull request is updated through the usual republish, and one review looks at the private head the public one then shows. GitHub and the sandbox are
 * stand-ins; the hook's real behaviour on real git is tested in packages/runner (planePublishHook.test.ts).
 */
describe("the one look of a held part in a paired repository [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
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

  /** `HEAD`: the reviewed and published private head. `MERGED`: the platform's merge of the private main into it. */
  const HEAD = "b".repeat(40);
  const MERGED = "e".repeat(40);
  const MAIN = "f".repeat(40);
  const STAMP = "c".repeat(40);
  const TIP = "d".repeat(40);
  const NEW_HEAD = "1".repeat(40);
  const noRuntime = { start: async () => undefined, stop: async () => undefined, resume: async () => undefined } as unknown as AgentRuntime;

  /** `api` passed review and waits for what `ui` left to it; `ui` and `docs` have merged in the public repository. */
  async function world() {
    const f: PlannedFixture = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null });
    const account = f.t.accountId;
    const id = f.kids.api!;
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1 AND status IN ('pending', 'running')", [account]);
    const repo = (await admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [id])).rows[0]!.repo_id;
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [repo]);
    const publicRepo = randomUUID();
    await admin.query(
      `INSERT INTO repos SELECT (jsonb_populate_record(r, jsonb_build_object('id', $2::uuid, 'gh_name', 'widgets-public', 'gh_repo_id', $3::bigint))).* FROM repos r WHERE r.id = $1`,
      [repo, publicRepo, Math.floor(Math.random() * 1_000_000_000) + 1_000_000_000],
    );
    await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])", [repo, account]);
    await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [id]);
    await admin.query("UPDATE work_items SET gh_number = COALESCE(gh_number, 42) WHERE id = $1", [f.parent]);
    for (const [key, pr] of [["ui", 7], ["docs", 8]] as const) {
      const part = f.kids[key]!;
      await withTenant(appPool, account, f.t.userId, (c) => stampPlanePush(c, { accountId: account, workItemId: part, repoId: repo }));
      await admin.query("UPDATE plane_pushes SET state = 'pr_opened', head_sha = $2, tip_sha = $3, pr_number = $4, pr_url = $5 WHERE work_item_id = $1", [part, String(pr).repeat(40), TIP, pr, `https://github.com/acme/widgets-public/pull/${pr}`]);
      await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref, merged_into_default) VALUES ($1, $2, 'pr_opened', 'merged', now(), 'webhook', $3, true)", [account, part, randomUUID()]);
      await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [part]);
    }
    await withTenant(writerPool, account, (c) => recordDriverEvent(c, account, { workItemId: f.kids.ui!, kind: "review_verdicts", code: "left_to_parts", dedupeKey: "left", reasons: ["c0_api"], headSha: HEAD, prNumber: 7, round: 0 }));
    const run = randomUUID();
    await admin.query(
      "INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4, $5)",
      [run, account, id, repo, "a".repeat(40)],
    );
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, $3, $4)", [account, run, PRIVATE_PR_MARKER, JSON.stringify({ pr: 90 })]);
    await withTenant(appPool, account, f.t.userId, (c) => stampPlanePush(c, { accountId: account, workItemId: id, repoId: repo }));
    await admin.query("UPDATE plane_pushes SET state = 'pr_opened', head_sha = $2, tip_sha = $3, source_head = $4, pr_number = 9, pr_url = 'https://github.com/acme/widgets-public/pull/9' WHERE work_item_id = $1", [id, STAMP, TIP, HEAD]);
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
      [randomUUID(), account, id, `session:${f.t.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: id, advance: "started" })]);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', $3, 9, 'gate')", [account, id, STAMP]);

    /** `carried`: the private commits that hold what the parts merged, whatever the private main holds (`arrived`). */
    const git = { head: HEAD, arrived: true, carried: [] as string[], conflict: false, startFails: false, merges: 0 };
    const started: string[] = [];
    const fake = createFakeSandbox(noRuntime);
    const syncBase = async () => {
      if (git.conflict) return { kind: "conflict" as const, baseSha: MAIN, baseRef: "main", stacked: false };
      if (git.head !== HEAD) return { kind: "up_to_date" as const, baseSha: MAIN, baseRef: "main", stacked: false };
      git.merges += 1;
      git.head = MERGED;
      return { kind: "merged" as const, sha: MERGED, parents: [HEAD, MAIN], baseSha: MAIN, baseRef: "main", stacked: false };
    };
    const fixHeads = { syncBase, privateHead: async () => git.head };
    const deps = {
      pool: writerPool,
      port: { ...fake.port, createSandbox: async (o: { sandboxName: string }) => (fake.scriptCommand(o.sandboxName, { exitCode: 0, stdout: phaseLine({ phase: "updated", head_sha: NEW_HEAD, tip_sha: "2".repeat(40) }) + "\n" }), fake.port.createSandbox(o as never)) },
      hook: () => "// the built hook",
      networkPolicy: async () => [{ host: "gh-proxy.fixture.test", purpose: "github_proxy" }],
      identity: () => ({ name: "Fulcrumaxe Bot", email: "bot@example.com" }),
      privateHead: async () => git.head,
      privateDefaultHead: async () => MAIN,
      hosted: { verifyPushed: async () => true, verifyPullRequest: async () => ({ url: "https://github.com/acme/widgets-public/pull/9" }), pullRequestState: async () => "open" },
      fixHeads,
      mainCarries: async (i: { at?: string }) => (i.at === undefined ? git.arrived : git.carried.includes(i.at)),
      onlyBaseMerges: async (i: { from: string; head: string; made: readonly string[] }) => i.from === HEAD && i.head === MERGED && i.made.includes(MERGED),
      askLook: async (i: { accountId: string; workItemId: string; privateHead: string; prNumber: number; codeRepo: string; mergedPr: number }) => {
        if (git.startFails) throw new Error("no workflow");
        await requestSiblingAdvance(writerPool, { startAdvance: async (a) => void started.push(a.workItemId), log: () => undefined }, { accountId: i.accountId, workItemId: i.workItemId, prNumber: i.prNumber, merged: { repoFullName: i.codeRepo, prNumber: i.mergedPr }, partLook: true, lookHead: i.privateHead });
      },
      now: () => 1_000_000,
      sleep: async () => {},
      // The made-up build has no push records; what may be sent here is the published head with the platform's merges on top.
      proofMode: "observe",
    } as unknown as PlanePublishDeps;
    const pass = () => createPlanePublish(deps).autoRetryPublish({ accountId: account, workItemId: id });
    const sandboxes = async () => (await admin.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [account])).rows.length;
    const row = async () => (await admin.query("SELECT head_sha, source_head FROM plane_pushes WHERE work_item_id = $1", [id])).rows[0];
    const card = () => withTenant(writerPool, account, (c) => readClosingSentence(c, account, id));
    const listed = () => refusedPublishItems(writerPool, { accountId: account, repoId: repo });
    return { f, account, id, repo, run, git, started, pass, sandboxes, row, card, listed, fixHeads };
  }

  it("waits for the private repository, names the part it waits for, then updates the public pull request once and starts one review of exactly that private head", async () => {
    const w = await world();
    w.git.arrived = false;
    expect(await w.listed()).toEqual([w.id]);
    expect(await w.pass()).toMatchObject({ kind: "skipped" });
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([0, 0, 0]);
    expect(await w.card()).toBe("Waits for part ui and part docs, merged in the public repository, to reach the private repository. Then it is looked at again by itself.");

    w.git.arrived = true;
    expect(await w.pass()).toMatchObject({ kind: "updated" });
    expect(await w.row()).toEqual({ head_sha: NEW_HEAD, source_head: MERGED });
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([1, 1, 1]);
    // A second delivery, or the backstop, does nothing more.
    await w.pass();
    await w.pass();
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([1, 1, 1]);
    // The review this starts is the one look, and only on the head the public pull request shows.
    const module = createAdvanceModule(writerPool, { startAdvance: async () => undefined, triage: null, registry: { sandbox: {} } as unknown as ExecutionTargetRegistry, review: { load: vi.fn(), recordRound: vi.fn(), resume: vi.fn(), mergeGate: vi.fn() } as unknown as AdvanceReviewDeps, fixHeads: w.fixHeads } as unknown as AdvanceModuleDeps);
    const check = (headSha: string) => module.advanceClosingCheck!({ accountId: w.account, userId: w.f.t.userId, workItemId: w.id, haltEpoch: 0 }, { headSha, prNumber: 90, branch: "fx/run" });
    expect(await check(MERGED)).toBe("look");
    expect(await check(HEAD)).toBe("held");
    // The rule: a passed review of the head the public pull request showed before clears nothing; one of the head that holds what merged does.
    const review = (head: string) => admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', '{\"verdict\":\"pass\"}', $4)", [randomUUID(), w.account, w.id, head]);
    const state = () => withTenant(writerPool, w.account, (c) => readClosingState(c, w.account, w.id));
    await review(HEAD);
    expect(await state()).toBe("needed");
    await review(MERGED);
    expect(await state()).toBe("none");
    // The run that was started asks for that one review because the public pull request shows the head.
    expect(await check(MERGED)).toBe("none");
  });

  it("brings the branch up to date again where another part merged after the look was published", async () => {
    const w = await world();
    const docs = w.f.kids.docs!;
    // `api` itself left a point to `ui`; `docs` is still being built.
    const claim = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', $4, $5)",
      [claim, w.account, w.id, JSON.stringify({ verdict: "pass", left_to_parts: [{ criterion: 3, part: "ui" }] }), HEAD]);
    await withTenant(writerPool, w.account, (c) => recordDriverEvent(c, w.account, { workItemId: w.id, runId: claim, kind: "review_verdicts", code: "left_to_parts", dedupeKey: "own", reasons: ["c3_ui"], headSha: HEAD, prNumber: 9, round: 0 }));
    await admin.query("DELETE FROM work_item_transitions WHERE work_item_id = $1", [docs]);
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [docs]);
    expect(await w.pass()).toMatchObject({ kind: "updated" });
    const held =() => withTenant(writerPool, w.account, (c) => readPublishedWithParts(c, w.account, w.id));
    expect([await held(), w.started.length]).toEqual([true, 1]);
    // `docs` merges while the look runs: the published head is not recorded as holding it.
    await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref, merged_into_default) VALUES ($1, $2, 'pr_opened', 'merged', now(), 'webhook', $3, true)", [w.account, docs, randomUUID()]);
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [docs]);
    expect(await held()).toBe(false);
    await w.pass();
    expect([await held(), w.started.length, await w.sandboxes()]).toEqual([true, 2, 1]);
  });

  it("merges, sends and reviews nothing where the published head holds the parts already, although private main has moved", async () => {
    const w = await world();
    w.git.carried = [HEAD];
    // The last part's head passed its full review with every part in it; nothing recorded that yet.
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'acceptance-tester', 'production', 'succeeded', '{\"verdict\":\"pass\"}', $4)", [randomUUID(), w.account, w.id, HEAD]);
    await w.pass();
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([0, 0, 1]);
    expect(await withTenant(writerPool, w.account, (c) => readClosingState(c, w.account, w.id))).toBe("none");
  });

  it("leaves the item to a person where a named part has no record of what it published", async () => {
    const w = await world();
    await admin.query("DELETE FROM plane_pushes WHERE work_item_id = $1", [w.f.kids.docs]);
    expect(await w.pass()).toMatchObject({ kind: "refused", code: "republish_parts_not_shown" });
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([0, 0, 0]);
    expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [w.id])).rows[0].stage).toBe("needs_human");
    expect((await admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'parts_contained'", [w.id])).rows).toHaveLength(0);
  });

  it("starts a run of a paired part for its look only once the public pull request shows a head that holds what merged", async () => {
    const w = await world();
    const load = () => createAdvanceModule(writerPool, { startAdvance: async () => undefined, triage: null, registry: { sandbox: {} } as unknown as ExecutionTargetRegistry, review: { load: async () => ({ ok: true, ctx: {} }), recordRound: vi.fn(), resume: vi.fn(), mergeGate: vi.fn() } as unknown as AdvanceReviewDeps } as unknown as AdvanceModuleDeps)
      .advanceLoadReview!({ accountId: w.account, userId: w.f.t.userId, workItemId: w.id, haltEpoch: 0 });
    expect(await load()).not.toMatchObject({ ctx: { partLookPending: true } });
    await w.pass();
    expect(await load()).toMatchObject({ ok: true, ctx: { partLookPending: true } });
  });

  it("asks again for a due part of an unpaired repository whose delivery was lost", async () => {
    const w = await world();
    await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [w.repo]);
    const scan = createDuePartScan({ platformOpsPool: adminPool, runnerPool: writerPool });
    let due: Awaited<ReturnType<typeof scan>> = [];
    for (let page = 0; page < 50 && !due.some((d) => d.workItemId === w.id); page++) due = await scan();
    expect(due.find((d) => d.workItemId === w.id)).toMatchObject({ accountId: w.account, prNumber: 9, merged: { repoFullName: "acme/widgets" } });
  });

  it("finds the repository on the backstop, for a push delivery that was lost", async () => {
    const w = await world();
    const scan = createRefusedPublishScan({ platformOpsPool: adminPool, runnerPool: writerPool });
    const found: Array<{ repoId: string }> = [];
    for (let page = 0; page < 50 && !found.some((r) => r.repoId === w.repo); page++) found.push(...(await scan()));
    expect(found.map((r) => r.repoId)).toContain(w.repo);
  });

  it("is taken up where it stopped: after the merge it publishes without a second merge, after the publish it only asks for the review", async () => {
    const w = await world();
    // Cut off right after the merge: the branch holds it and our record of it is there.
    w.git.head = MERGED;
    await withTenant(writerPool, w.account, (c) => recordDriverEvent(c, w.account, { workItemId: w.id, kind: "pr_head_pushed", code: "base_synced", dedupeKey: `base_synced:${HEAD}..${MERGED}`, headSha: MERGED, prNumber: 90 }));
    // Cut off again after the publish, before the review was started.
    w.git.startFails = true;
    await expect(w.pass()).rejects.toThrow("no workflow");
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([1, 0, 0]);
    w.git.startFails = false;
    await w.pass();
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([1, 0, 1]);
  });

  it("sends nothing where a person pushed to the private branch: the item goes to a person", async () => {
    const w = await world();
    w.git.head = "9".repeat(40);
    expect(await w.pass()).toMatchObject({ kind: "refused", code: "republish_branch_changed" });
    expect([await w.sandboxes(), w.started.length]).toEqual([0, 0]);
    expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [w.id])).rows[0].stage).toBe("needs_human");
  });

  it("owes the merge round on a conflict and starts the review workflow that runs it", async () => {
    const w = await world();
    w.git.conflict = true;
    expect(await w.pass()).toMatchObject({ kind: "refused", code: "base_diverged" });
    expect([await w.sandboxes(), w.started.length]).toEqual([0, 1]);
    expect((await admin.query("SELECT 1 FROM run_events WHERE run_id = $1 AND kind = 'plane.base_fix_owed'", [w.run])).rows).toHaveLength(1);
  });

  it("stops at the run's cap on automatic updates", async () => {
    const w = await world();
    const push = (await admin.query("SELECT id FROM plane_pushes WHERE work_item_id = $1", [w.id])).rows[0].id;
    for (const n of [1, 2, 3]) {
      const run = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, parent_run_id, role, runtime, status) VALUES ($1, $2, $3, $4, 'plane_publish', 'production', 'succeeded')", [run, w.account, w.id, w.run]);
      await admin.query("INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no, outcome, finished_at) VALUES ($1, $2, $3, $4, 'sandbox', 'fix_round', $5, 'updated', now())", [randomUUID(), w.account, push, run, n]);
    }
    expect(await w.pass()).toMatchObject({ kind: "refused", code: "republish_failed" });
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([3, 0, 0]);
  });
});

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeSandbox, type AgentRuntime } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { OVERLAP_UPDATES_MAX, readOverlapUpdateDue, readOverlapWaitSentence } from "@fx/core/src/work-items/overlapUpdate.js";
import { PRIVATE_PR_MARKER } from "@fx/core/src/work-items/stackParentPull.js";
import { phaseLine } from "../../runner/src/planePublish/protocol.js";
import { createPlanePublish, type PlanePublishDeps } from "../src/planePublish.js";
import { createRefusedPublishScan, refusedPublishItems } from "../src/publishWake.js";
import { requestSiblingAdvance } from "../src/siblingConflictWake.js";

/**
 * [pg] Items built side by side in a paired repository: the ones that merge later are held for the files the earlier ones changed. Each takes private main in by
 * itself once it holds what merged, is published again and reviewed on exactly that head. GitHub and the sandbox are stand-ins.
 */
describe("a paired item held for files a sibling merged first [pg]", { timeout: 90_000 }, () => {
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

  /** The reviewed and published private head, and the platform's merges of private main on top of it. */
  const HEAD = "b".repeat(40);
  const merged = (n: number): string => String(n).repeat(40);
  const MAIN = "f".repeat(40);
  const STAMP = "c".repeat(40);
  const TIP = "d".repeat(40);
  const noRuntime = { start: async () => undefined, stop: async () => undefined, resume: async () => undefined } as unknown as AgentRuntime;

  /** `api` passed review, its public pull request is open, and the merge check holds it for shared files only. */
  async function world(o: { approver?: string | null } = {}) {
    const f: PlannedFixture = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null });
    const account = f.t.accountId;
    const id = f.kids.api!;
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1 AND status IN ('pending', 'running')", [account]);
    const repo = (await admin.query<{ repo_id: string }>("SELECT repo_id FROM work_items WHERE id = $1", [id])).rows[0]!.repo_id;
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [repo]);
    await admin.query(
      `INSERT INTO repos SELECT (jsonb_populate_record(r, jsonb_build_object('id', $2::uuid, 'gh_name', 'widgets-public', 'gh_repo_id', $3::bigint))).* FROM repos r WHERE r.id = $1`,
      [repo, randomUUID(), Math.floor(Math.random() * 1_000_000_000) + 1_000_000_000],
    );
    await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])", [repo, account]);
    await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [id]);
    await admin.query("UPDATE work_items SET gh_number = COALESCE(gh_number, 42) WHERE id = $1", [f.parent]);
    const run = randomUUID();
    await admin.query(
      "INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4, $5)",
      [run, account, id, repo, "a".repeat(40)],
    );
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, $3, $4)", [account, run, PRIVATE_PR_MARKER, JSON.stringify({ pr: 90 })]);
    await withTenant(appPool, account, f.t.userId, (c) => stampPlanePush(c, { accountId: account, workItemId: id, repoId: repo }));
    await admin.query("UPDATE plane_pushes SET state = 'pr_opened', head_sha = $2, tip_sha = $3, source_head = $4, pr_number = 9, pr_url = 'https://github.com/acme/widgets-public/pull/9' WHERE work_item_id = $1", [id, STAMP, TIP, HEAD]);
    // `approver: null` is an item nobody approved; another id is an approval by somebody who is no owner or admin here (any more).
    if (o.approver !== null) {
      await admin.query(
        `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
         VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
        [randomUUID(), account, id, `session:${o.approver ?? f.t.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: id, advance: "started" })]);
    }
    /** A renumber round that ended in a whole review of `head` (the run failed after pushing, so nothing was published). */
    const renumbered = (head: string) =>
      admin.query(
        "INSERT INTO merge_conflict_rounds (account_id, repo_id, work_item_id, round, from_sha, base_sha, base_ref, conflict_files, kind, to_sha, outcome, ended_at) VALUES ($1, $2, $3, 1, $4, $5, 'main', ARRAY['migrations/0002_api.sql'], 'renumber', $6, 'paired_renumber', now())",
        [account, repo, id, HEAD, MAIN, head]);
    let checks = 0;
    /** The merge check's answer about a private head. */
    const gate = (head: string, reasons: string[] = ["overlap_unreviewed"]) =>
      admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key, reasons) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', $3, 9, $4, $5)", [account, id, head, `gate${++checks}`, reasons]);
    await gate(HEAD);

    /** `arrived`: private main holds what merged in public. `behind`: the branch does not hold private main's newest. */
    const git = { head: HEAD, main: MAIN, arrived: true, behind: true, conflict: false, merges: 0 };
    const started: string[] = [];
    const asked: string[] = [];
    const fake = createFakeSandbox(noRuntime);
    const syncBase = async () => {
      if (git.conflict) return { kind: "conflict" as const, baseSha: MAIN, baseRef: "main", stacked: false };
      if (!git.behind) return { kind: "up_to_date" as const, baseSha: MAIN, baseRef: "main", stacked: false };
      const from = git.head;
      git.head = merged(++git.merges);
      git.behind = false;
      return { kind: "merged" as const, sha: git.head, parents: [from, MAIN], baseSha: MAIN, baseRef: "main", stacked: false };
    };
    let sends = 0;
    const deps = {
      pool: writerPool,
      port: { ...fake.port, createSandbox: async (o: { sandboxName: string }) => (fake.scriptCommand(o.sandboxName, { exitCode: 0, stdout: phaseLine({ phase: "updated", head_sha: String(++sends).repeat(40), tip_sha: "e".repeat(40) }) + "\n" }), fake.port.createSandbox(o as never)) },
      hook: () => "// the built hook",
      networkPolicy: async () => [{ host: "gh-proxy.fixture.test", purpose: "github_proxy" }],
      identity: () => ({ name: "Fulcrumaxe Bot", email: "bot@example.com" }),
      privateHead: async () => git.head,
      privateDefaultHead: async () => git.main,
      hosted: { verifyPushed: async () => true, verifyPullRequest: async () => ({ url: "https://github.com/acme/widgets-public/pull/9" }), pullRequestState: async () => "open" },
      fixHeads: { syncBase, privateHead: async () => git.head },
      mainHoldsChange: async () => git.arrived,
      onlyBaseMerges: async () => true,
      askGate: async (i: { publicHead: string }) => void asked.push(i.publicHead),
      askLook: async (i: { accountId: string; workItemId: string; privateHead: string; prNumber: number; codeRepo: string; mergedPr: number; overlap?: true; since?: string }) => {
        await requestSiblingAdvance(writerPool, { startAdvance: async () => void started.push(i.privateHead), log: () => undefined }, { accountId: i.accountId, workItemId: i.workItemId, prNumber: i.prNumber, merged: { repoFullName: i.codeRepo, prNumber: i.mergedPr }, lookHead: i.since ? `${i.privateHead}:${i.since}` : i.privateHead, ...(i.overlap ? { overlap: true } : {}) });
      },
      now: () => 1_000_000,
      sleep: async () => {},
      // The made-up build has no push records; what may be sent here is the published head with the platform's merges on top.
      proofMode: "observe",
    } as unknown as PlanePublishDeps;
    const pass = () => createPlanePublish(deps).autoRetryPublish({ accountId: account, workItemId: id });
    const sandboxes = async () => (await admin.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [account])).rows.length;
    const sourceHead = async () => (await admin.query("SELECT source_head FROM plane_pushes WHERE work_item_id = $1", [id])).rows[0].source_head as string;
    const due = () => withTenant(writerPool, account, (c) => readOverlapUpdateDue(c, account, id));
    // Read as the card reads it: by a signed-in member.
    const card = () => withTenant(appPool, account, f.t.userId, (c) => readOverlapWaitSentence(c, account, id));
    const listed = () => refusedPublishItems(writerPool, { accountId: account, repoId: repo });
    const stage = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [id])).rows[0].stage as string;
    const stop = (code: string) => admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)", [account, id, code, `stop:${++checks}`]);
    return { id, repo, git, started, asked, gate, stop, renumbered, pass,sandboxes, sourceHead, due, card, listed, stage };
  }

  it("waits for the private repository and says so, then takes what merged in at once, publishes and starts one review of exactly that head", async () => {
    const w = await world();
    w.git.arrived = false;
    expect(await w.listed()).toEqual([w.id]);
    expect(await w.pass()).toMatchObject({ kind: "skipped" });
    expect([await w.sandboxes(), w.git.merges, w.started]).toEqual([0, 0, []]);
    expect(await w.card()).toBe("Waits for the private repository to receive what merged in the public one, which changed files this also changes; then it is brought up to date and reviewed again by itself.");

    w.git.arrived = true;
    expect(await w.pass()).toMatchObject({ kind: "updated" });
    expect([await w.sandboxes(), w.git.merges, w.started, await w.sourceHead()]).toEqual([1, 1, [merged(1)], merged(1)]);
    expect(await w.card()).toBeNull();
    // A second delivery, or the backstop, does nothing more.
    await w.pass();
    await w.pass();
    expect([await w.sandboxes(), w.git.merges, w.started.length]).toEqual([1, 1, 1]);
    // The check of the new head ends it.
    await w.gate(merged(1), []);
    expect([await w.due(), await w.listed()]).toEqual([null, []]);
  });

  it("goes again each time something overlapping lands later: four siblings ahead do not send the fifth to a person", async () => {
    const w = await world();
    for (let n = 1; n <= 4; n++) {
      w.git.behind = true;
      expect(await w.pass()).toMatchObject({ kind: "updated" });
      expect([w.started.length, await w.sourceHead()]).toEqual([n, merged(n)]);
      await w.gate(merged(n));
    }
    expect([await w.stage(), await w.sandboxes()]).toEqual(["review_passed", 4]);
    expect(OVERLAP_UPDATES_MAX).toBeGreaterThan(4);
  });

  it("asks only the merge check again where the branch already held what merged: its reviews stand", async () => {
    const w = await world();
    w.git.behind = false;
    expect(await w.pass()).toMatchObject({ kind: "updated" });
    expect([w.git.merges, w.started.length, w.asked.length]).toEqual([0, 0, 1]);
  });

  it("owes the ordinary merge round where the merge conflicts, and publishes nothing", async () => {
    const w = await world();
    w.git.conflict = true;
    expect(await w.pass()).toMatchObject({ kind: "refused", code: "base_diverged" });
    await w.pass();
    expect([await w.sandboxes(), w.started]).toEqual([0, [HEAD]]);
  });

  it("is not due where something else holds the merge as well", async () => {
    const w = await world();
    await w.gate(HEAD, ["overlap_unreviewed", "ci_not_green"]);
    expect(await w.due()).toBeNull();
    await w.pass();
    expect([await w.sandboxes(), w.git.merges]).toEqual([0, 0]);
  });

  it("with the person's own runner nothing renumbers or updates by itself, and the card says what the person does", async () => {
    const w = await world();
    await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [w.repo]);
    expect(await w.card()).toBe("Another change merged first and changed files this also changes. With your own runner the cloud does not bring this up to date by itself: update the public pull request from its main branch on GitHub, check it and merge it there.");
    await w.gate(HEAD, ["overlap_unreviewed", "ordered_resource_out_of_order"]);
    expect(await w.card()).toBe("Another change merged first and took the same number. With your own runner the cloud does not renumber this by itself: give the new file the next free number on the public pull request on GitHub, check it and merge it there.");
  });

  it("looks again, once for each state of the private default branch, where a number was taken: the renumber round starts from there", async () => {
    const w = await world();
    await w.gate(HEAD, ["overlap_unreviewed", "ordered_resource_out_of_order"]);
    expect([await w.due(), await w.listed()]).toEqual(["renumber", [w.id]]);
    expect(await w.card()).toBe("Waits for the private repository to receive what merged in the public one, which took the same number; then it is renumbered and reviewed again by itself.");
    await w.pass();
    await w.pass();
    // Nothing is merged or published here, and the same state of private main is looked at once.
    expect([w.started, w.git.merges, await w.sandboxes()]).toEqual([[HEAD], 0, 0]);
    w.git.main = merged(7);
    await w.pass();
    expect(w.started).toEqual([HEAD, HEAD]);
  });

  it("publishes a head the whole review passed that never reached the public pull request, and asks only the merge check", async () => {
    const w = await world();
    const head = merged(5);
    w.git.head = head;
    w.git.behind = false;
    await w.gate(head, ["public_head_not_reviewed", "ordered_resource_out_of_order"]);
    // Without the round's record this is some other unpublished head: nothing is sent for it.
    expect(await w.due()).toBeNull();
    await w.renumbered(head);
    expect([await w.due(), await w.listed()]).toEqual(["publish", [w.id]]);
    expect(await w.pass()).toMatchObject({ kind: "updated" });
    expect([await w.sandboxes(), await w.sourceHead(), w.asked.length, w.started]).toEqual([1, head, 1, []]);
    await w.pass();
    expect(await w.sandboxes()).toBe(1);
  });

  it("publishes once for each answer of the merge check: a slow answer is asked for again, with nothing sent and no attempt counted", async () => {
    const w = await world();
    w.git.behind = false;
    for (let n = 0; n < 4; n++) await w.pass();
    expect([await w.sandboxes(), w.asked.length]).toEqual([1, 4]);
    await w.gate(HEAD);
    await w.pass();
    expect(await w.sandboxes()).toBe(2);
  });

  it.each([
    ["nobody approved it", null],
    ["the approval is by somebody who may not approve here", randomUUID()],
  ])("sends nothing to the public pull request where %s, and the card says a person has to approve", async (_name, approver) => {
    const w = await world({ approver });
    await w.pass();
    expect([await w.sandboxes(), w.git.merges, w.started, w.asked]).toEqual([0, 0, [], []]);
    expect(await w.card()).toBe("A person has to approve this again before the public pull request is brought up to date.");
  });

  it("does not wait on a number once the round has stopped for a person", async () => {
    const w = await world();
    await w.gate(HEAD, ["ordered_resource_out_of_order"]);
    await w.stop("renumber_out_of_scope");
    expect([await w.due(), await w.card()]).toEqual([null, null]);
  });

  it("finds the repository on the backstop, for a push delivery that was lost", async () => {
    const w = await world();
    const scan = createRefusedPublishScan({ platformOpsPool: adminPool, runnerPool: writerPool });
    const found: Array<{ repoId: string }> = [];
    for (let page = 0; page < 50 && !found.some((r) => r.repoId === w.repo); page++) found.push(...(await scan()));
    expect(found.map((r) => r.repoId)).toContain(w.repo);
  });
});

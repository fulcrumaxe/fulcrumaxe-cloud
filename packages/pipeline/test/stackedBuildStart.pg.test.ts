import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { startBuildForItem } from "../src/advance/buildTesting.js";
import { createStackBasePort, type StackBasePort, type StackParentFacts } from "../src/advance/stackBase.js";
import type { AdvanceRunOutcome, AdvanceRunPorts, AdvanceRunRequest, AdvanceRunStart } from "../src/advance/runPorts.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { seedAccount, seedRepo } from "./build/helpers/seed.js";

/**
 * D#598 P3b [pg] (body acceptance 10 and 11, C1 item 1): an item with a `stack_parent_id` starts its executor from the parent's open
 * pull request head, or is refused with a fixed reason. The fixture is a plain customer repo: no pairing row, no plan, no allowlist, a
 * repository that is not ours, so the same path is proven for every connected repo.
 */
const h = pgHarness();
const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);

class World implements AdvanceRunPorts {
  readonly requests: AdvanceRunRequest[] = [];
  private readonly byStep = new Map<string, string>();
  constructor(
    private readonly accountId: string,
    private readonly workItemId: string,
  ) {}
  async startRun(req: AdvanceRunRequest): Promise<AdvanceRunStart> {
    this.requests.push(req);
    const known = this.byStep.get(req.step);
    if (known) return { ok: true, runId: known };
    const id = randomUUID();
    await h.admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, $4, 'production', 'running')`, [id, this.accountId, this.workItemId, req.role]);
    this.byStep.set(req.step, id);
    return { ok: true, runId: id };
  }
  async findStep(prefix: string): Promise<{ step: string; runId: string } | null> {
    for (const [step, runId] of this.byStep) if (step === prefix) return { step, runId };
    return null;
  }
  async outcome(): Promise<AdvanceRunOutcome> {
    return { status: "running", done: false, envelope: null };
  }
  async cancel(): Promise<void> {}
}

class Github implements StackBasePort {
  reads: Array<{ repoId: string; owner: string; name: string; prNumber: number | null; headBranch: string | null; publicPr?: unknown }> = [];
  constructor(private readonly answer: () => Promise<StackParentFacts> | StackParentFacts) {}
  async readParent(input: { repoId: string; owner: string; name: string; prNumber: number | null; headBranch: string | null; publicPr?: unknown }): Promise<StackParentFacts> {
    this.reads.push(input);
    return this.answer();
  }
}
const openParent = (over: Partial<StackParentFacts> = {}): StackParentFacts => ({ state: "open", merged: false, headSha: HEAD, headRef: "fx/issue-41", headInBaseRepo: true, branchTipSha: HEAD, baseRef: "main", defaultBranch: "main", ...over });

async function item(accountId: string, repoId: string, ghNumber: number, stage: string): Promise<string> {
  const id = randomUUID();
  await h.admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, $3, 'bug', 'internal', $4)`, [id, accountId, repoId, ghNumber]);
  await h.admin.query(
    `INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, 'Do the thing.', encode(sha256(convert_to('Do the thing.', 'UTF8')), 'hex'), 'system', '{}'::jsonb)`,
    [accountId, id],
  );
  await h.admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [id, stage]);
  return id;
}

/**
 * `parentStage` defaults to `needs_human`: an item with an open pull request that holds no build slot. A parent in `pr_opened` holds one of the
 * repository's slots, and the child counts as its own item (the two tests after the start tests pin both sides of that).
 */
async function stackedWorld(opts: { parentPr?: number | null; executionMode?: string; parentStage?: string } = {}) {
  const accountId = randomUUID();
  await seedAccount(h.admin, accountId);
  const repoId = randomUUID();
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("UPDATE repos SET gh_owner = 'customer-co', gh_name = 'storefront' WHERE id = $1", [repoId]);
  if (opts.executionMode) await h.admin.query("UPDATE repos SET execution_mode = $2 WHERE id = $1", [repoId, opts.executionMode]);
  const parentId = await item(accountId, repoId, 41, opts.parentStage ?? "needs_human");
  const parentPr = opts.parentPr === undefined ? 41 : opts.parentPr;
  if (parentPr !== null) {
    await h.admin.query(
      `INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha, dispatch_repo_id, dispatch_pr_number) VALUES ($1, $2, 'code-reviewer', 'production', 'succeeded', '{"verdict":"pass"}'::jsonb, $3, $4, $5)`,
      [accountId, parentId, HEAD, repoId, parentPr],
    );
  }
  const childId = await item(accountId, repoId, 42, "spec_ready");
  await h.admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [childId, parentId]);
  return { accountId, repoId, parentId, childId, world: new World(accountId, childId) };
}

const start = (t: Awaited<ReturnType<typeof stackedWorld>>, port: StackBasePort | undefined, approval = randomUUID()) =>
  startBuildForItem(h.runWriterPool, t.accountId, t.childId, approval, t.world, port ? { stackBase: port } : {});
const stageOf = async (id: string) => (await h.admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1", [id])).rows[0]!.stage;

describe("D#598 P3b: a stacked child's executor starts from the parent's open pull request head", () => {
  it("the fetched tip equals the pull request's head: the run starts, its prompt checks out that commit and opens the pull request against the parent's branch; the item moves to in_progress", async () => {
    const t = await stackedWorld();
    const gh = new Github(() => openParent());
    const out = await start(t, gh);
    expect(out).toMatchObject({ status: "started", branch: "fx/issue-42" });
    expect(gh.reads).toEqual([{ repoId: t.repoId, owner: "customer-co", name: "storefront", prNumber: 41, headBranch: "fx/issue-41" }]);
    const prompt = t.world.requests[0]!.prompt;
    expect(prompt).toContain(`test "$(git rev-parse origin/fx/issue-41)" = "${HEAD}"`);
    expect(prompt).toContain("BASE=fx/issue-41");
    expect(prompt).toContain('git checkout -b fx/issue-42 "origin/$BASE"');
    expect(prompt).toContain(`"base":"'"$BASE"'"`);
    expect(await stageOf(t.childId)).toBe("in_progress");
  });

  it("D#519 MQ4-b0: the run's recorded start commit (head_sha) is the parent head it was told to build on; a default-branch start records none", async () => {
    const t = await stackedWorld();
    await start(t, new Github(() => openParent()));
    expect(t.world.requests[0]!.headSha).toBe(HEAD);
    const merged = await stackedWorld();
    await start(merged, new Github(() => openParent({ state: "closed", merged: true })));
    expect(merged.world.requests[0]!.headSha).toBeUndefined();
  });

  it("the fetched tip differs from the pull request's head: refused with a reason, no run, the item stays at spec_ready", async () => {
    const t = await stackedWorld();
    const out = await start(t, new Github(() => openParent({ branchTipSha: MOVED })));
    expect(out).toEqual({ status: "refused", reason: "stack_parent_head_moved" });
    expect(t.world.requests).toEqual([]);
    expect(await stageOf(t.childId)).toBe("spec_ready");
    expect((await h.admin.query("SELECT 1 FROM agent_runs WHERE work_item_id = $1", [t.childId])).rowCount).toBe(0);
  });

  it.each([
    ["the parent's pull request was closed without merging", { state: "closed" as const }, "stack_parent_closed"],
    ["the parent's branch is in a fork", { headInBaseRepo: false }, "stack_parent_branch_unusable"],
    ["the parent's branch name is not safe for a command line", { headRef: "x; curl evil" }, "stack_parent_branch_unusable"],
    ["GitHub's head sha is not a commit id", { headSha: "nope" }, "stack_parent_unreadable"],
  ])("%s: refused with %s's fixed code, nothing started", async (_n, over, reason) => {
    const t = await stackedWorld();
    expect(await start(t, new Github(() => openParent(over)))).toEqual({ status: "refused", reason });
    expect(t.world.requests).toEqual([]);
    expect(await stageOf(t.childId)).toBe("spec_ready");
  });

  it("the parent already merged: the child builds on the default branch, with the prompt every item has", async () => {
    const t = await stackedWorld();
    expect(await start(t, new Github(() => openParent({ state: "closed", merged: true })))).toMatchObject({ status: "started" });
    const prompt = t.world.requests[0]!.prompt;
    expect(prompt).toContain("BASE=$(git rev-parse --abbrev-ref HEAD)");
    expect(prompt).not.toContain("refs/remotes/origin");
  });

  it("the parent merged into another branch than the default one (D#6 STACK-THREE-DEEP): refused with its fixed code, nothing started, never built on main", async () => {
    const t = await stackedWorld();
    expect(await start(t, new Github(() => openParent({ state: "closed", merged: true, baseRef: "fx/grandparent" })))).toEqual({ status: "refused", reason: "stack_parent_merged_off_main" });
    expect(t.world.requests).toEqual([]);
    expect(await stageOf(t.childId)).toBe("spec_ready");
  });

  it("a paired parent that merged publicly: its public pull request is the one asked about, and the child starts on the default branch (its private copy was closed unmerged)", async () => {
    const t = await stackedWorld();
    await h.admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) VALUES ($1, $2, $3, 'customer-co/storefront-public', $4, $5, $6, 8, 'https://github.com/customer-co/storefront-public/pull/8', 'pr_merged')", [t.accountId, t.parentId, t.repoId, "d".repeat(64), "e".repeat(40), "f".repeat(40)]);
    const gh = new Github(() => openParent({ state: "closed", merged: true }));
    expect(await start(t, gh)).toMatchObject({ status: "started" });
    expect(gh.reads).toEqual([{ repoId: t.repoId, owner: "customer-co", name: "storefront", prNumber: 41, headBranch: "fx/issue-41", publicPr: { accountId: t.accountId, codeRepo: "customer-co/storefront-public", number: 8 } }]);
    expect(t.world.requests[0]!.headSha).toBeUndefined();
  });

  it("a paired parent with no private pull request number on record: its public pull request merged to main starts the child on the default branch; open or gone, it is refused with the no-pull-request code", async () => {
    for (const [pub, want] of [
      [{ state: "closed", merged: true, baseRef: "main", defaultBranch: "main" }, "started"],
      [{ state: "open", merged: false, baseRef: "main", defaultBranch: "main" }, "stack_parent_no_pull_request"],
      [null, "stack_parent_no_pull_request"],
    ] as const) {
      const t = await stackedWorld({ parentPr: null });
      await h.admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) VALUES ($1, $2, $3, 'customer-co/storefront-public', $4, $5, $6, 8, 'https://github.com/customer-co/storefront-public/pull/8', 'pr_merged')", [t.accountId, t.parentId, t.repoId, "d".repeat(64), "e".repeat(40), "f".repeat(40)]);
      const port = createStackBasePort({ open: async () => { throw new Error("the private pull request must not be read"); }, publicPull: async () => pub });
      const out = await start(t, port);
      if (want === "started") expect(out).toMatchObject({ status: "started" });
      else expect(out).toEqual({ status: "refused", reason: want });
    }
  });

  it("a parent with no push row and no pull request number is refused, as before", async () => {
    const t = await stackedWorld({ parentPr: null });
    expect(await start(t, new Github(() => openParent()))).toEqual({ status: "refused", reason: "stack_parent_no_pull_request" });
  });

  it("a parent with no push row is read through its private pull request alone", async () => {
    const t = await stackedWorld();
    const gh = new Github(() => openParent());
    await start(t, gh);
    expect(gh.reads).toEqual([{ repoId: t.repoId, owner: "customer-co", name: "storefront", prNumber: 41, headBranch: "fx/issue-41" }]);
  });

  it("GitHub cannot be read: refused as unreadable, never started from the default branch", async () => {
    const t = await stackedWorld();
    const out = await start(t, new Github(() => Promise.reject(new Error("GitHub 502"))));
    expect(out).toEqual({ status: "refused", reason: "stack_parent_unreadable" });
    expect(t.world.requests).toEqual([]);
  });

  it("a start wired without the GitHub reader is refused, not built from main", async () => {
    const t = await stackedWorld();
    expect(await start(t, undefined)).toEqual({ status: "refused", reason: "stack_base_unavailable" });
    expect(t.world.requests).toEqual([]);
  });

  it("the parent has no pull request yet (its runs name none): refused without asking GitHub", async () => {
    const t = await stackedWorld({ parentPr: null });
    const gh = new Github(() => openParent());
    expect(await start(t, gh)).toEqual({ status: "refused", reason: "stack_parent_no_pull_request" });
    expect(gh.reads).toEqual([]);
    expect(t.world.requests).toEqual([]);
  });

  describe("a runner repository (the platform opens that pull request against the default branch, so a stack on an open parent would not hold)", () => {
    async function runnerWorld(opts: { parentPr?: number | null } = {}) {
      const t = await stackedWorld({ executionMode: "runner_local", ...opts });
      // A runner build needs the Spec's file list before anything else is asked.
      await h.admin.query("UPDATE spec_versions SET frontmatter = '{\"acceptance_files\":[\"src/app.ts\"]}'::jsonb WHERE work_item_id = $1", [t.childId]);
      return t;
    }

    it("the parent's pull request is still open: refused stack_runtime_unsupported, nothing started, the item stays at spec_ready", async () => {
      const t = await runnerWorld();
      expect(await start(t, new Github(() => openParent()))).toEqual({ status: "refused", reason: "stack_runtime_unsupported" });
      expect(t.world.requests).toEqual([]);
      expect(await stageOf(t.childId)).toBe("spec_ready");
    });

    it("the parent already merged into the default branch: the child starts from the default branch (no stack base), as any item does", async () => {
      const t = await runnerWorld();
      const gh = new Github(() => openParent({ state: "closed", merged: true }));
      expect(await start(t, gh)).toMatchObject({ status: "started" });
      expect(gh.reads).toHaveLength(1);
      expect(t.world.requests[0]!.headSha).toBeUndefined();
      expect(t.world.requests[0]!.prompt).not.toContain("BASE=fx/issue-41");
      expect(await stageOf(t.childId)).toBe("in_progress");
    });

    it("a paired parent that merged publicly (the shape seen on staging) starts the child from the default branch", async () => {
      const t = await runnerWorld();
      await h.admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) VALUES ($1, $2, $3, 'customer-co/storefront-public', $4, $5, $6, 8, 'https://github.com/customer-co/storefront-public/pull/8', 'pr_merged')", [t.accountId, t.parentId, t.repoId, "d".repeat(64), "e".repeat(40), "f".repeat(40)]);
      const port = createStackBasePort({ open: async () => { throw new Error("the private pull request must not be read"); }, publicPull: async () => ({ state: "closed", merged: true, baseRef: "main", defaultBranch: "main" }) });
      expect(await start(t, port)).toMatchObject({ status: "started" });
    });

    it.each([
      ["closed without merging", { state: "closed" as const, merged: false }, "stack_parent_closed"],
      ["merged into another branch", { state: "closed" as const, merged: true, baseRef: "fx/grandparent" }, "stack_parent_merged_off_main"],
      ["merged but the base is not shown", { state: "closed" as const, merged: true, baseRef: "" }, "stack_parent_unreadable"],
    ])("a parent %s is still refused with its own code", async (_n, over, reason) => {
      const t = await runnerWorld();
      expect(await start(t, new Github(() => openParent(over)))).toEqual({ status: "refused", reason });
      expect(t.world.requests).toEqual([]);
    });

    it("a parent with no recorded pull request, an unreadable parent and a start with no GitHub reader stay refused, never started from the default branch", async () => {
      const none = await runnerWorld({ parentPr: null });
      expect(await start(none, new Github(() => openParent()))).toEqual({ status: "refused", reason: "stack_parent_no_pull_request" });
      const t = await runnerWorld();
      expect(await start(t, new Github(() => Promise.reject(new Error("GitHub 502"))))).toEqual({ status: "refused", reason: "stack_parent_unreadable" });
      expect(await start(t, undefined)).toEqual({ status: "refused", reason: "stack_base_unavailable" });
      expect(t.world.requests).toEqual([]);
    });
  });

  it("an item with no stack parent never asks GitHub and builds as before", async () => {
    const t = await stackedWorld();
    await h.admin.query("UPDATE work_items SET stack_parent_id = NULL WHERE id = $1", [t.childId]);
    const gh = new Github(() => openParent());
    expect(await start(t, gh)).toMatchObject({ status: "started" });
    expect(gh.reads).toEqual([]);
    expect(t.world.requests[0]!.prompt).toContain("BASE=$(git rev-parse --abbrev-ref HEAD)");
  });

  it("a replay of the same approval after the run exists finds its run and reads nothing: a parent that moved since does not undo a started build", async () => {
    const t = await stackedWorld();
    const approval = randomUUID();
    const first = await start(t, new Github(() => openParent()), approval);
    expect(first).toMatchObject({ status: "started" });
    const gh = new Github(() => openParent({ branchTipSha: MOVED }));
    const again = await start(t, gh, approval);
    expect(again).toMatchObject({ status: "started", runId: (first as { runId: string }).runId });
    expect(gh.reads).toEqual([]);
  });

  it("S5j: a parent at pr_opened holds one slot and the child takes the second: the child is counted once, as its own item, and starts", async () => {
    const t = await stackedWorld({ parentStage: "pr_opened" });
    expect(await start(t, new Github(() => openParent()))).toMatchObject({ status: "started" });
    expect(await stageOf(t.childId)).toBe("in_progress");
    const held = await h.admin.query<{ n: string }>("SELECT count(*) AS n FROM work_items WHERE account_id = $1 AND repo_id = $2 AND stage = ANY($3::text[])", [t.accountId, t.repoId, ["in_progress", "pr_opened", "changes_requested", "review_passed"]]);
    expect(Number(held.rows[0]!.n)).toBe(2);
  });

  it("with the repository value at 1, a parent at pr_opened holds the only slot: the start waits on the slot rule after the stack check passed, and nothing is built", async () => {
    const t = await stackedWorld({ parentStage: "pr_opened" });
    const u = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [u, `${u}@example.test`]);
    await h.admin.query("INSERT INTO build_concurrency_settings (account_id, repo_id, max_builds, version, changed_by) VALUES ($1, $2, 1, 1, $3)", [t.accountId, t.repoId, u]);
    expect(await start(t, new Github(() => openParent()))).toEqual({ status: "refused", reason: "waiting_for_build_slot_repo" });
    expect(t.world.requests).toEqual([]);
    expect(await stageOf(t.childId)).toBe("spec_ready");
  });

  /** A paired repository with a push row for the parent in `state` (a `refused` row carries its code, as the schema requires). */
  async function pushRow(t: Awaited<ReturnType<typeof stackedWorld>>, state: string, paired = true): Promise<void> {
    if (paired) await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['private/**']) ON CONFLICT (repo_id) DO NOTHING", [t.repoId, t.accountId]);
    await h.admin.query(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state, code, managed_by_person_at)
       VALUES ($1, $2, $3, 'acme/widgets-public', $4, $5, $6, 7, 'https://github.com/acme/widgets-public/pull/7', $7, $8, $9)`,
      [t.accountId, t.parentId, t.repoId, "f".repeat(64), "e".repeat(40), "d".repeat(40), state, state === "refused" ? "scan_refused" : null, state === "managed_by_person" ? new Date() : null],
    );
  }

  it("STACK-ON-REFUSED-PARENT: a parent whose public change was refused does not start the child: the fixed code, no run, no branch, no private pull request, GitHub not asked", async () => {
    const t = await stackedWorld();
    await pushRow(t, "refused");
    const gh = new Github(() => openParent());
    expect(await start(t, gh)).toEqual({ status: "refused", reason: "stack_parent_publish_refused" });
    expect(t.world.requests).toEqual([]);
    expect(gh.reads).toEqual([]);
    expect(await stageOf(t.childId)).toBe("spec_ready");
    expect((await h.admin.query("SELECT 1 FROM agent_runs WHERE work_item_id = $1", [t.childId])).rowCount).toBe(0);
    expect((await h.admin.query("SELECT 1 FROM plane_pushes WHERE work_item_id = $1", [t.childId])).rowCount).toBe(0);
  });

  it.each(["building", "scanning", "pushed", "pr_opened", "pushed_pr_not_opened", "no_public_change", "updating", "updated", "waiting_person_pushed", "managed_by_person", "pr_closed", "pr_merged"])(
    "STACK-ON-REFUSED-PARENT: a parent whose push row is %s starts the child as before",
    async (state) => {
      const t = await stackedWorld();
      await pushRow(t, state);
      expect(await start(t, new Github(() => openParent()))).toMatchObject({ status: "started" });
    },
  );

  it("STACK-ON-REFUSED-PARENT: a parent with no push row starts the child as before", async () => {
    const t = await stackedWorld();
    await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['private/**'])", [t.repoId, t.accountId]);
    expect(await start(t, new Github(() => openParent()))).toMatchObject({ status: "started" });
  });

  it("STACK-ON-REFUSED-PARENT: a repository that is not paired starts the child as before, even with a refused row left behind from an earlier pairing", async () => {
    const t = await stackedWorld();
    await pushRow(t, "refused", false);
    expect(await start(t, new Github(() => openParent()))).toMatchObject({ status: "started" });
  });

  it("STACK-ON-REFUSED-PARENT: the refusal is derived on each start: once the parent's push is tried again and leaves refused, the child's next start goes through with no step on the child; refused again, it is refused again", async () => {
    const t = await stackedWorld();
    await pushRow(t, "refused");
    expect(await start(t, new Github(() => openParent()))).toEqual({ status: "refused", reason: "stack_parent_publish_refused" });
    await h.admin.query("UPDATE plane_pushes SET state = 'building', code = NULL WHERE work_item_id = $1", [t.parentId]);
    expect(await start(t, new Github(() => openParent()))).toMatchObject({ status: "started" });
    const again = await stackedWorld();
    await pushRow(again, "refused");
    expect(await start(again, new Github(() => openParent()))).toEqual({ status: "refused", reason: "stack_parent_publish_refused" });
    await h.admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [again.repoId]);
    expect(await start(again, new Github(() => openParent()))).toMatchObject({ status: "started" });
  });

  it("STACK-ON-REFUSED-PARENT: a refused push row of another account's item changes nothing for this child", async () => {
    const t = await stackedWorld();
    const other = await stackedWorld();
    await pushRow(other, "refused");
    expect(await start(t, new Github(() => openParent()))).toMatchObject({ status: "started" });
  });

  it("another account cannot be read through the link: a parent in another account is not a parent (row security)", async () => {
    const t = await stackedWorld();
    const other = await stackedWorld();
    await expect(h.admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [t.childId, other.parentId])).rejects.toThrow();
  });
});

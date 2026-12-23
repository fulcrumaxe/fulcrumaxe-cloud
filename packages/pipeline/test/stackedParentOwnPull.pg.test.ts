import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveBuildIdentity } from "@fx/core/src/work-items/buildIdentity.js";
import { readStackParentPull } from "@fx/core/src/work-items/stackParentPull.js";
import { STOP_WORDS } from "@fx/core/src/work-items/stalled.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { startBuildForItem } from "../src/advance/buildTesting.js";
import { createStackBasePort, type PublicPullFacts } from "../src/advance/stackBase.js";
import type { AdvanceRunOutcome, AdvanceRunPorts, AdvanceRunRequest, AdvanceRunStart } from "../src/advance/runPorts.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { seedAccount, seedRepo } from "./build/helpers/seed.js";

/**
 * [pg] A stacked item builds only on its parent's OWN pull request. The parent's runs and records are real rows; the start goes through the real
 * port, over a GitHub that answers by pull request number, so each case says which pull request was read and what its head branch is.
 */
const h = pgHarness();
const HEAD = "a".repeat(40);
const OWN = "fx/issue-41";

class World implements AdvanceRunPorts {
  readonly requests: AdvanceRunRequest[] = [];
  constructor(
    private readonly accountId: string,
    private readonly workItemId: string,
  ) {}
  async startRun(req: AdvanceRunRequest): Promise<AdvanceRunStart> {
    this.requests.push(req);
    const id = randomUUID();
    await h.admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, $4, 'production', 'running')`, [id, this.accountId, this.workItemId, req.role]);
    return { ok: true, runId: id };
  }
  async findStep(): Promise<null> {
    return null;
  }
  async outcome(): Promise<AdvanceRunOutcome> {
    return { status: "running", done: false, envelope: null };
  }
  async cancel(): Promise<void> {}
}

interface Pull {
  ref: string;
  state?: "open" | "closed";
  merged?: boolean;
  fork?: boolean;
}

function github(pulls: Record<number, Pull>, publicPull?: PublicPullFacts) {
  const read: number[] = [];
  const port = createStackBasePort({
    open: async () => ({
      request: async ({ path }) => {
        if (path.includes("/git/ref/heads/")) return { status: 200, body: { object: { sha: HEAD } } };
        const n = Number(path.split("/").pop());
        read.push(n);
        const p = pulls[n];
        if (!p) return { status: 404, body: { message: "Not Found" } };
        const base = { ref: "main", repo: { full_name: "customer-co/storefront", default_branch: "main" } };
        return { status: 200, body: { number: n, state: p.state ?? "open", merged: p.merged ?? false, head: { sha: HEAD, ref: p.ref, repo: { full_name: p.fork ? "forker/storefront" : "customer-co/storefront" } }, base } };
      },
    }),
    ...(publicPull === undefined ? {} : { publicPull: async () => publicPull }),
  });
  return { port, read };
}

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

interface RunSeed {
  role?: string;
  status?: string;
  runtime?: "production" | "runner";
  dispatch?: number;
  claim?: number;
  /** The platform's records on the run. `$run` in a branch is the run's own id. */
  events?: Array<[string, Record<string, unknown>]>;
}

async function world(runs: RunSeed[]) {
  const accountId = randomUUID();
  await seedAccount(h.admin, accountId);
  const repoId = randomUUID();
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("UPDATE repos SET gh_owner = 'customer-co', gh_name = 'storefront' WHERE id = $1", [repoId]);
  const parentId = await item(accountId, repoId, 41, "needs_human");
  const ids: string[] = [];
  // Oldest first, a minute apart.
  for (const [i, run] of runs.entries()) {
    const id = randomUUID();
    ids.push(id);
    await h.admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha, dispatch_repo_id, dispatch_pr_number, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, now() - interval '1 hour' + make_interval(mins => $11))`,
      [id, accountId, parentId, run.role ?? "executor", run.runtime ?? "production", run.status ?? "succeeded", JSON.stringify(run.claim === undefined ? { verdict: "done" } : { verdict: "done", pr_number: run.claim }), HEAD, repoId, run.dispatch ?? null, i],
    );
    for (const [seq, [kind, payload]] of (run.events ?? []).entries()) {
      await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, $3, $4, $5::jsonb)", [accountId, id, seq + 1, kind, JSON.stringify(payload).replaceAll("$run", id)]);
    }
  }
  const childId = await item(accountId, repoId, 42, "spec_ready");
  await h.admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [childId, parentId]);
  return { accountId, repoId, parentId, childId, ids, world: new World(accountId, childId) };
}

async function start(t: Awaited<ReturnType<typeof world>>, pulls: Record<number, Pull>, publicPull?: PublicPullFacts) {
  const gh = github(pulls, publicPull);
  const out = await startBuildForItem(h.runWriterPool, t.accountId, t.childId, randomUUID(), t.world, { stackBase: gh.port });
  return { out, read: gh.read, prompt: t.world.requests[0]?.prompt };
}

const NONE = { status: "refused", reason: "stack_parent_no_pull_request" };
const built = (branch: string): RunSeed["events"] => [["build.branch", { branch }]];
const build: RunSeed = { events: built(OWN) };
const review = (n: number): RunSeed => ({ role: "code-reviewer", dispatch: n });

describe("which pull request a stacked item builds on", () => {
  it("the normal case: the parent's reviewed pull request on the parent's branch", async () => {
    const t = await world([{ ...build, claim: 41 }, review(41)]);
    const r = await start(t, { 41: { ref: OWN } });
    expect(r.out).toMatchObject({ status: "started" });
    expect(r.prompt).toContain(`BASE=${OWN}`);
  });

  it("the platform's record wins over a newer executor run that only claims another number", async () => {
    const t = await world([build, review(41), { ...build, claim: 77 }]);
    const r = await start(t, { 41: { ref: OWN }, 77: { ref: "fx/issue-77" } });
    expect(r.out).toMatchObject({ status: "started" });
    expect(r.read).toEqual([41]);
  });

  it("among platform records of the current attempt the newest is the one", async () => {
    const t = await world([build, review(41), review(43)]);
    expect((await start(t, { 41: { ref: OWN, state: "closed" }, 43: { ref: OWN } })).read).toEqual([43]);
  });

  it("a dispatch number of a role that is not sent at a pull request is not a record of one", async () => {
    const t = await world([{ ...build, claim: 41 }, { role: "project-manager", dispatch: 41_000 }]);
    expect((await start(t, { 41: { ref: OWN } })).read).toEqual([41]);
  });

  it("a claim alone starts the item only when that pull request is on the parent's own branch", async () => {
    const own = await world([{ ...build, claim: 41 }]);
    expect((await start(own, { 41: { ref: OWN } })).out).toMatchObject({ status: "started" });
    // A build from before the branch records: the branch is the one derived from the parent's issue.
    const older = await world([{ claim: 41 }]);
    expect((await start(older, { 41: { ref: OWN } })).out).toMatchObject({ status: "started" });
  });

  it.each([
    ["another item's branch", { ref: "fx/issue-77" }],
    ["a merged pull request of another branch", { ref: "fx/issue-77", state: "closed" as const, merged: true }],
    ["a merged pull request from a fork's branch of the same name", { ref: OWN, fork: true, state: "closed" as const, merged: true }],
  ])("a claimed number that is %s: nothing is started, the item stays", async (_l, pull) => {
    const t = await world([{ ...build, claim: 77 }]);
    const r = await start(t, { 77: pull });
    expect(r.out).toEqual(NONE);
    expect(t.world.requests).toEqual([]);
    expect((await h.admin.query("SELECT stage FROM work_items WHERE id = $1", [t.childId])).rows[0]).toEqual({ stage: "spec_ready" });
  });

  it("a platform record is held to the branch too", async () => {
    const t = await world([build, review(77)]);
    expect((await start(t, { 77: { ref: "fx/issue-77" } })).out).toEqual(NONE);
  });

  it.each([
    ["an open pull request from a fork", { ref: OWN, fork: true }, "stack_parent_branch_unusable"],
    ["closed without merging", { ref: OWN, state: "closed" as const }, "stack_parent_closed"],
  ])("the parent's pull request is %s: refused", async (_l, pull, reason) => {
    const t = await world([build, review(41)]);
    expect((await start(t, { 41: pull })).out).toEqual({ status: "refused", reason });
  });

  it("the parent's pull request merged: the item builds on the default branch", async () => {
    const t = await world([build, review(41)]);
    const r = await start(t, { 41: { ref: OWN, state: "closed", merged: true } });
    expect(r.out).toMatchObject({ status: "started" });
    expect(r.prompt).not.toContain("refs/remotes/origin");
  });
});

describe("a parent that was built again", () => {
  const rebuild: RunSeed = { events: built("fx/$run-g1") };
  const branchOf = (t: Awaited<ReturnType<typeof world>>, i: number) => `fx/${t.ids[i]}-g1`;

  it("the earlier attempt's record is superseded: the new attempt's claim is read and held to the new branch", async () => {
    const t = await world([build, review(41), { ...rebuild, claim: 45 }]);
    const r = await start(t, { 41: { ref: OWN }, 45: { ref: branchOf(t, 2) } });
    expect(r.read).toEqual([45]);
    expect(r.prompt).toContain(`BASE=${branchOf(t, 2)}`);
  });

  it("the new attempt names no pull request: the earlier one is not built on", async () => {
    const t = await world([build, review(41), rebuild]);
    const r = await start(t, { 41: { ref: OWN } });
    expect(r.out).toEqual(NONE);
    expect(r.read).toEqual([]);
  });

  it("a rebuild that failed with nothing recorded does not displace the earlier pull request", async () => {
    const t = await world([build, review(41), { ...rebuild, status: "failed" }]);
    expect((await start(t, { 41: { ref: OWN } })).out).toMatchObject({ status: "started" });
  });

  it("a runner's done record names both the number and the branch, and wins over a later claim", async () => {
    const done: RunSeed = { runtime: "runner", events: [["run.status_changed", { viaRunnerDone: true, to: "succeeded", prNumber: 46, branch: "fx/$run-g1" }]] };
    const t = await world([build, review(41), done, { claim: 41 }]);
    const r = await start(t, { 46: { ref: branchOf(t, 2) } });
    expect(r.read).toEqual([46]);
  });
});

describe("a parent built again by a run that ended badly: the number and the branch are of one attempt", () => {
  const ENDS = ["timed_out", "killed_spend", "failed", "cancelled"] as const;
  const again = (status: string, claim?: number): RunSeed => ({ status, events: built("fx/$run-g1"), ...(claim === undefined ? {} : { claim }) });
  const merged = (ref: string): Pull => ({ ref, state: "closed", merged: true });
  const closed: Pull = { ref: OWN, state: "closed" };
  /** A first build with its branch record, and one from before those records. */
  const FIRST: Array<[string, RunSeed]> = [["recorded", build], ["from before the branch records", {}]];

  it.each(ENDS.flatMap((end) => FIRST.map(([label, first]) => [end, label, first] as const)))(
    "the rebuild ended %s after opening its pull request, which was reviewed and merged (first build %s): the item starts",
    async (end, _label, first) => {
      const t = await world([first, review(41), again(end), review(45)]);
      const r = await start(t, { 41: closed, 45: merged(`fx/${t.ids[2]}-g1`) });
      expect(r.read).toEqual([45]);
      expect(r.out).toMatchObject({ status: "started" });
    },
  );

  it.each(ENDS.flatMap((end) => FIRST.map(([label, first]) => [end, label, first] as const)))(
    "the rebuild ended %s BEFORE opening a pull request (first build %s): the earlier one stays the parent's",
    async (end, _label, first) => {
      const t = await world([first, review(41), again(end)]);
      const r = await start(t, { 41: { ref: OWN } });
      expect(r.read).toEqual([41]);
      expect(r.prompt).toContain(`BASE=${OWN}`);
    },
  );

  it("an agent's claim alone does not make the failed rebuild the current attempt", async () => {
    const t = await world([build, review(41), again("failed", 45)]);
    expect((await start(t, { 41: { ref: OWN }, 45: { ref: `fx/${t.ids[2]}-g1` } })).read).toEqual([41]);
    const none = await world([build, again("failed", 45)]);
    expect((await start(none, { 45: { ref: `fx/${none.ids[1]}-g1` } })).out).toEqual(NONE);
  });

  it("a later record of the earlier pull request (a reviewer run again) does not move it to the new attempt", async () => {
    const t = await world([build, review(41), again("failed"), review(41)]);
    expect((await start(t, { 41: { ref: OWN } })).out).toMatchObject({ status: "started" });
  });

  it("a runner rebuild the cloud refused names a closed pull request: the earlier one stays", async () => {
    const refused: RunSeed = { runtime: "runner", status: "failed", events: [["run.status_changed", { viaRunnerDone: true, to: "failed", prNumber: 45, branch: "fx/$run-g1" }]] };
    const t = await world([build, review(41), refused, review(41)]);
    expect((await start(t, { 41: { ref: OWN } })).read).toEqual([41]);
  });

  /**
   * The stack read and `resolveBuildIdentity` (what a review looks the pull request up by) answer the same branch in every sandbox case where the current
   * attempt has a pull request. `rebuild` marks the one deliberate difference: a rebuild that left no pull request. The identity names its empty branch
   * (where the next round would push); the stack read keeps the branch that has the pull request.
   */
  const TABLE: Array<[string, RunSeed[], "same" | "rebuild"]> = [
    ["first build", [build, review(41)], "same"],
    ["first build, claim only", [{ ...build, claim: 41 }], "same"],
    ["from before the records", [{ claim: 41 }], "same"],
    ["rebuild running", [build, review(41), { status: "running", events: built("fx/$run-g1") }], "same"],
    ["rebuild succeeded with a claim", [build, review(41), { ...again("succeeded"), claim: 45 }], "same"],
    ...ENDS.flatMap((end): Array<[string, RunSeed[], "same" | "rebuild"]> => [
      [`rebuild ${end} after its pull request`, [build, review(41), again(end), review(45)], "same"],
      [`rebuild ${end} after its pull request, old first build`, [{}, review(41), again(end), review(45)], "same"],
      [`rebuild ${end} before a pull request`, [build, review(41), again(end)], "rebuild"],
    ]),
    ["failed rebuild with a claim only", [build, review(41), again("failed", 45)], "rebuild"],
    ["two rebuilds, the second empty", [build, again("succeeded"), review(45), again("failed")], "rebuild"],
  ];
  it.each(TABLE)("%s: the stack read and the build identity", async (_label, runs, expected) => {
    const t = await world(runs);
    const { stack, identity } = await withTenant(h.runWriterPool, t.accountId, async (c) => ({
      stack: await readStackParentPull(c, t.childId),
      identity: await resolveBuildIdentity(c, t.accountId, t.parentId, "observe"),
    }));
    if (!identity.ok) throw new Error(identity.reason);
    if (expected === "same") expect(stack!.branch).toBe(identity.identity.branch);
    else expect(stack!.branch).not.toBe(identity.identity.branch);
  });
});

describe("a parent in a paired repository", () => {
  async function paired(t: Awaited<ReturnType<typeof world>>) {
    await h.admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) VALUES ($1, $2, $3, 'customer-co/storefront-public', $4, $5, $6, 8, 'https://github.com/customer-co/storefront-public/pull/8', 'pr_opened')", [t.accountId, t.parentId, t.repoId, "d".repeat(64), "e".repeat(40), "f".repeat(40)]);
  }
  const OPEN: PublicPullFacts = { state: "open", merged: false, baseRef: "main", defaultBranch: "main" };
  const marked: RunSeed = { events: [...built(OWN)!, ["plane.private_pr", { outcome: "opened", pr: 41 }]] };

  it("the private number is compared with the private branch, never the public one", async () => {
    const t = await world([marked, { ...build, claim: 77 }]);
    await paired(t);
    const r = await start(t, { 41: { ref: OWN } }, OPEN);
    expect(r.out).toMatchObject({ status: "started" });
    expect(r.read).toEqual([41]);
  });

  it("a claimed private number on another branch is refused while the public copy is open", async () => {
    const t = await world([{ ...build, claim: 8 }]);
    await paired(t);
    expect((await start(t, { 8: { ref: "fx/issue-8" } }, OPEN)).out).toEqual(NONE);
  });
});

describe("a parent with a long review history", () => {
  it("more than 100 reviewer runs after a rebuild: the build that made the branch is still read, and the child starts on it", async () => {
    const rebuild: RunSeed = { events: built("fx/$run-g1") };
    const t = await world([build, review(41), rebuild, ...Array.from({ length: 120 }, () => review(45))]);
    const branch = `fx/${t.ids[2]}-g1`;
    const r = await start(t, { 41: { ref: OWN }, 45: { ref: branch } });
    expect(r.read).toEqual([45]);
    expect(r.prompt).toContain(`BASE=${branch}`);
  });

  it("a number seen again after many others keeps the branch it was first seen on", async () => {
    const t = await world([build, review(41), { events: built("fx/$run-g1") }, ...Array.from({ length: 110 }, () => review(45)), review(41)]);
    const branch = `fx/${t.ids[2]}-g1`;
    expect((await start(t, { 41: { ref: OWN }, 45: { ref: branch } })).read).toEqual([45]);
  });
});

describe("a parent that has merged, with no record of a pull request on its branch", () => {
  const MERGED_NONE = { status: "refused", reason: "stack_parent_merged_no_record" };
  const merge = (t: Awaited<ReturnType<typeof world>>) => h.admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [t.parentId]);

  it("no number at all: refused, and the words name the way out instead of asking for the parent to be built", async () => {
    const t = await world([build]);
    await merge(t);
    expect((await start(t, {})).out).toEqual(MERGED_NONE);
    expect(t.world.requests).toEqual([]);
    expect(STOP_WORDS.stack_parent_merged_no_record).toContain("plan this work as a new item");
    expect(STOP_WORDS.stack_parent_merged_no_record).not.toMatch(/Build that item/);
  });

  it("a number GitHub shows on another branch: the same words", async () => {
    const t = await world([{ ...build, claim: 77 }]);
    await merge(t);
    expect((await start(t, { 77: { ref: "fx/issue-77", state: "closed", merged: true } })).out).toEqual(MERGED_NONE);
  });

  it("a merged parent whose pull request is on record is built on as before", async () => {
    const t = await world([build, review(41)]);
    await merge(t);
    expect((await start(t, { 41: { ref: OWN, state: "closed", merged: true } })).out).toMatchObject({ status: "started" });
  });

  it("a parent that has not merged keeps the earlier words", async () => {
    const t = await world([build]);
    expect((await start(t, {})).out).toEqual(NONE);
  });
});

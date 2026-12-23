import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { readPublicChange } from "@fx/core/src/repos/publicChange.js";
import { readOperatorFacts } from "@fx/core/src/work-items/operatorActions.js";
import { PRIVATE_PR_MARKER } from "@fx/core/src/work-items/stackParentPull.js";
import { RUNNER_REPLACE_ROUND_KIND, createFakeSandbox, type AgentRuntime } from "@fx/runner";
import type { StackParentFacts } from "@fx/pipeline";
import { runPlanePublish } from "../../runner/src/planePublish/hook.js";
import { PLANE_PUBLISH_INPUT_PATH, type PlanePublishInput } from "../../runner/src/planePublish/protocol.js";
import { startPublishProxy, type PublishProxyFake } from "../../runner/test/helpers/publishProxyFake.js";
import { FIX_BASE_EVENT } from "../src/fixRoundBase.js";
import { BASE_FIX_ROUND, baseMovedNote, readBaseFixDue } from "../src/publishRecovery.js";
import { createPlanePublish, type PlanePublishDeps } from "../src/planePublish.js";

/**
 * [pg] PUBLISH-BASE-RECOVERY: the public main moves in a file the item changes. Both repositories are real git (bare repositories), the publish hook runs for real behind the proxy fake that applies the real
 * `plane_publish` rule set, and the base merge is a real `git merge` answering as GitHub's merges endpoint does (201 merge commit, 204 up to date, 409 conflict). What is faked: the sandbox itself, GitHub's
 * REST reads, and the private side's copy of a public change (`land` commits it to both mains, as the plane sync does).
 */
const cleanEnv = (): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, "-c", "user.name=Item Author", "-c", "user.email=author@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A "generated" file whose two ends can be edited by two changes without a conflict. */
const gen = (first = "one", last = "nine"): string => [first, "two", "three", "four", "five", "six", "seven", "eight", last].join("\n") + "\n";
const GEN = "gen/catalog.txt";

describe("a public main that moved under an item [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let A: SeedRefs;
  const noRuntime = { start: async () => undefined, stop: async () => undefined, resume: async () => undefined } as unknown as AgentRuntime;

  let root: string;
  let pub: string;
  let priv: string;
  let proxy: PublishProxyFake;
  let fake: ReturnType<typeof createFakeSandbox>;
  let publishes: PlanePublishInput[];
  /** Runs as a publish sandbox starts, before its hook reads anything: what other people do to the two mains meanwhile. */
  let beforePublish: (n: number) => void;
  let parentFacts: (() => StackParentFacts) | null;
  let merges: number;

  /** One commit on `branch` of the bare repository, made in a throwaway clone. */
  const commit = (bare: string, branch: string, files: Record<string, string>, from = branch): string => {
    const work = mkdtempSync(path.join(root, "w-"));
    git(root, "clone", "-q", bare, work);
    git(work, "checkout", "-q", "-B", branch, `origin/${from}`);
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(work, p)), { recursive: true });
      writeFileSync(path.join(work, p), c);
    }
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "work");
    git(work, "push", "-q", "-f", "origin", branch);
    const head = git(work, "rev-parse", "HEAD");
    rmSync(work, { recursive: true, force: true });
    return head;
  };
  const rev = (bare: string, ref: string): string => git(bare, "rev-parse", "--verify", ref);
  const fileAt = (bare: string, ref: string, file: string): string => `${git(bare, "show", `${ref}:${file}`)}\n`;
  /** Someone else's change is merged publicly, and (unless `lagging`) the private main receives it. */
  const land = (files: Record<string, string>, lagging = false): void => {
    commit(pub, "main", files);
    if (!lagging) commit(priv, "main", files);
  };

  /** GitHub's `POST /merges` of the pull request's base into its branch, on real git. */
  const syncBase: NonNullable<NonNullable<PlanePublishDeps["fixHeads"]>["syncBase"]> = async (i) => {
    const baseRef = i.prNumber === 6 ? "fx/issue-40" : "main";
    const stacked = baseRef !== "main";
    if (i.publicCopy === true && stacked && i.stackBranch !== baseRef) return { kind: "stacked", baseRef };
    const baseSha = rev(priv, baseRef);
    if (i.readOnly === true) return { kind: "up_to_date", baseSha, baseRef, stacked };
    const work = mkdtempSync(path.join(root, "m-"));
    try {
      git(root, "clone", "-q", priv, work);
      git(work, "checkout", "-q", "-B", i.branch, `origin/${i.branch}`);
      const head = git(work, "rev-parse", "HEAD");
      if (git(work, "merge-base", head, baseSha) === baseSha) return { kind: "up_to_date", baseSha, baseRef, stacked };
      try {
        git(work, "merge", "-q", "--no-ff", "-m", "bring up to date", baseSha);
      } catch {
        return { kind: "conflict", baseSha, baseRef, stacked };
      }
      git(work, "push", "-q", "origin", i.branch);
      merges++;
      return { kind: "merged", sha: git(work, "rev-parse", "HEAD"), parents: [head, baseSha], baseSha, baseRef, stacked };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };

  function deps(): PlanePublishDeps {
    const port = fake.port;
    const head = (ref: string): string | null => {
      try {
        return rev(priv, ref);
      } catch {
        return null;
      }
    };
    return {
      pool: writerPool,
      port: {
        ...port,
        runCommand: async () => {
          const input = JSON.parse(fake.state.writtenFiles.filter((f) => f.path === PLANE_PUBLISH_INPUT_PATH).pop()!.content) as PlanePublishInput;
          publishes.push(input);
          beforePublish(publishes.length);
          const lines: string[] = [];
          await runPlanePublish(input, { gitOrigin: proxy.origin, apiOrigin: proxy.origin, say: (l) => lines.push(l), tmpRoot: root });
          return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "", timedOut: false, truncated: false };
        },
      } as PlanePublishDeps["port"],
      hook: () => "// the built hook",
      networkPolicy: async () => [{ host: "gh-proxy.fixture.test", purpose: "github_proxy" }],
      identity: () => ({ name: "Fulcrumaxe Bot", email: "bot@example.com" }),
      privateHead: async (i) => head(i.branch),
      privateDefaultHead: async () => head("main"),
      hosted: {
        verifyPushed: async (i) => rev(pub, i.branch) === i.headSha && rev(pub, `${i.branch}^`) === i.tipSha,
        verifyPullRequest: async (i) => ({ url: `https://github.com/acme/widgets-public/pull/${i.number}` }),
        pullRequestState: async () => "open",
        openPullRequest: async () => ({ number: 9, url: "https://github.com/acme/widgets-public/pull/9" }),
      },
      fixHeads: { syncBase, privateHead: async (i) => head(i.branch), stackBase: { readParent: async () => parentFacts!() } },
      stackBase: { readParent: async () => parentFacts!() },
    };
  }
  const worker = (over: Partial<PlanePublishDeps> = {}) => createPlanePublish({ ...deps(), ...over });
  const settle = (executorRunId: string) => worker().settlePairedBuild({ accountId: A.accountId, executorRunId });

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

  const planeRow = async (item = A.workItemId) => (await admin.query("SELECT * FROM plane_pushes WHERE work_item_id = $1", [item])).rows[0];
  const attempts = async (item = A.workItemId) => (await admin.query("SELECT kind, outcome FROM plane_push_attempts a WHERE plane_push_id = (SELECT id FROM plane_pushes WHERE work_item_id = $1) ORDER BY created_at, attempt_no", [item])).rows.map((r) => `${r.kind}:${r.outcome}`);
  const facts = async () => (await admin.query("SELECT kind, code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'escalated' ORDER BY seq", [A.workItemId])).rows;
  const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
  const due = () => withTenant(writerPool, A.accountId, (c) => readBaseFixDue(c, A.accountId, A.workItemId));

  /** A finished sandbox executor run of an item; `base` is the fix round's signed base (absent for the build). */
  async function run(o: { item?: string; head?: string; base?: { sha: string; branch: string }; events?: string[]; marker?: number } = {}): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4, $5)`,
      [id, A.accountId, o.item ?? A.workItemId, A.repoId, o.head ?? rev(priv, "main")],
    );
    let seq = 0;
    const event = (kind: string, payload: unknown) => admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, $3, $4, $5)", [A.accountId, id, ++seq, kind, JSON.stringify(payload)]);
    if (o.marker !== undefined) await event(PRIVATE_PR_MARKER, { outcome: "opened", pr: o.marker });
    if (o.base) await event(FIX_BASE_EVENT, { base_sha: o.base.sha, branch: o.base.branch });
    for (const kind of o.events ?? []) await event(kind, {});
    return id;
  }

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "publish-recovery-"));
    pub = path.join(root, "acme", "widgets-public.git");
    priv = path.join(root, "acme", "widgets.git");
    for (const b of [pub, priv]) {
      mkdirSync(b, { recursive: true });
      git(b, "init", "-q", "--bare", "-b", "main");
    }
    git(priv, "config", "uploadpack.allowAnySHA1InWant", "true");
    const work = path.join(root, "seed");
    mkdirSync(path.join(work, "gen"), { recursive: true });
    git(work, "init", "-q", "-b", "main");
    writeFileSync(path.join(work, GEN), gen());
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "initial");
    git(work, "push", "-q", pub, "main");
    git(work, "push", "-q", priv, "main");
    fake = createFakeSandbox(noRuntime);
    publishes = [];
    beforePublish = () => undefined;
    parentFacts = null;
    merges = 0;
    A = await seedAccount(admin, randomUUID());
    // The seed leaves a run going on the item; an item with a live run is one the automatic retry leaves alone.
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1", [A.accountId]);
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [A.repoId]);
    await admin.query("UPDATE work_items SET gh_number = 42, title = 'Add a thing', stage = 'changes_requested' WHERE id = $1", [A.workItemId]);
    await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])`, [A.repoId, A.accountId]);
    await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
    proxy = await startPublishProxy({ root, privateRepo: { owner: "acme", repo: "widgets" }, publishTarget: { codeRepo: "acme/widgets-public", branch: (await planeRow()).branch }, env: cleanEnv() });
  });
  afterEach(async () => {
    await proxy.close();
    rmSync(root, { recursive: true, force: true });
  });

  const BRANCH = "fx/issue-42";
  const publicBranch = async () => (await planeRow()).branch as string;
  /** The item's build: it changes the generated file's first line and adds a file. */
  async function built(): Promise<string> {
    const base = rev(priv, "main");
    commit(priv, BRANCH, { [GEN]: gen("ITEM"), "src/feature.txt": "feature\n" }, "main");
    return run({ head: base, marker: 5 });
  }
  /** Built, published, and then a fix round that added a commit, signed with the private main as it was. */
  async function fixRoundReady(): Promise<string> {
    expect((await settle(await built())).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    const base = rev(priv, "main");
    commit(priv, BRANCH, { "src/feature.txt": "feature, fixed\n" });
    publishes = [];
    return run({ base: { sha: base, branch: BRANCH } });
  }

  it("an update refused for a moved main brings the branch up to date and publishes again by itself, keeping both changes, and no person is asked", async () => {
    const round = await fixRoundReady();
    land({ [GEN]: gen("one", "OTHER") });
    const tip = rev(pub, "main");
    expect(await settle(round)).toEqual({ privatePullRequest: "skipped", publish: { kind: "updated", attemptNo: 2 } });
    expect(await attempts()).toEqual(["push:pr_opened", "fix_round:base_diverged", "fix_round:updated"]);
    const branch = await publicBranch();
    expect(rev(pub, `${branch}^`)).toBe(tip);
    expect(fileAt(pub, branch, GEN)).toBe(gen("ITEM", "OTHER"));
    expect(fileAt(pub, branch, "src/feature.txt")).toBe("feature, fixed\n");
    // The stamp names the merge commit: that is the head the reviews and the merge gate must cover.
    expect(await planeRow()).toMatchObject({ head_sha: rev(pub, branch), source_head: rev(priv, BRANCH) });
    expect(await facts()).toEqual([]);
    expect(await stageOf()).toBe("changes_requested");
    expect(await settle(round)).toMatchObject({ publish: { kind: "skipped", why: "busy" } });
  });

  it("main moving a second time during the recovery is recovered from too", async () => {
    const round = await fixRoundReady();
    land({ [GEN]: gen("one", "OTHER") });
    beforePublish = (n) => {
      if (n === 2) land({ [GEN]: gen("one", "OTHER AGAIN") });
    };
    expect((await settle(round)).publish).toEqual({ kind: "updated", attemptNo: 3 });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM", "OTHER AGAIN"));
    expect(await facts()).toEqual([]);
  });

  it("main that never stops moving ends after two recoveries: the item goes to a person, the public branch is untouched, and a replay starts nothing", async () => {
    const round = await fixRoundReady();
    const before = rev(pub, await publicBranch());
    land({ [GEN]: gen("one", "move 0") });
    beforePublish = (n) => land({ [GEN]: gen("one", `move ${n}`) });
    expect((await settle(round)).publish).toEqual({ kind: "refused", code: "republish_failed", attemptNo: 3 });
    expect(publishes).toHaveLength(3);
    expect(rev(pub, await publicBranch())).toBe(before);
    expect(await facts()).toEqual([{ kind: "escalated", code: "republish_failed" }]);
    expect(await stageOf()).toBe("needs_human");
    expect((await settle(round)).publish).toEqual({ kind: "skipped", why: "busy" });
    expect(publishes).toHaveLength(3);
  });

  it("a private main that does not have the public change yet is not retried: one attempt, then a person; an interrupted recovery resumes on a replay", async () => {
    const round = await fixRoundReady();
    land({ [GEN]: gen("one", "OTHER") }, true);
    expect((await settle(round)).publish).toEqual({ kind: "refused", code: "republish_failed", attemptNo: 1 });
    expect(publishes).toHaveLength(1);
    expect(await stageOf()).toBe("needs_human");
    // As if the worker had died before it recorded the refusal, and the private main has since caught up.
    await admin.query("DELETE FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'escalated'", [A.workItemId]);
    commit(priv, "main", { [GEN]: gen("one", "OTHER") });
    expect((await settle(round)).publish).toEqual({ kind: "updated", attemptNo: 2 });
  });

  it("two settles of one round at once make one update", async () => {
    const round = await fixRoundReady();
    land({ [GEN]: gen("one", "OTHER") });
    await Promise.all([settle(round), settle(round)]);
    expect((await attempts()).filter((a) => a === "fix_round:updated")).toHaveLength(1);
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM", "OTHER"));
    expect(await facts()).toEqual([]);
  });

  it("an update whose merge conflicts owes one merge round and never a second; that round's resolution is published", async () => {
    const round = await fixRoundReady();
    land({ [GEN]: gen("OTHER") });
    expect(await settle(round)).toMatchObject({ publish: { kind: "refused", code: "republish_failed", attemptNo: 1 }, baseFixOwed: true });
    expect(await due()).toBe(true);
    expect(await stageOf()).toBe("needs_human");
    expect(merges).toBe(0);
    expect(await settle(round)).toMatchObject({ publish: { kind: "skipped", why: "busy" }, baseFixOwed: true });
    // The merge round: the agent merges main, keeps both sides, and the run carries the round's marker and its signed base.
    const main = rev(priv, "main");
    resolve(BRANCH, gen("ITEM and OTHER"));
    const second = await run({ base: { sha: main, branch: BRANCH }, events: [BASE_FIX_ROUND] });
    expect(await due()).toBe(false);
    expect((await settle(second)).publish).toEqual({ kind: "updated", attemptNo: 2 });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM and OTHER"));
  });

  it("a merge round that runs into another conflict owes nothing more", async () => {
    await fixRoundReady();
    land({ [GEN]: gen("OTHER") });
    const main = rev(priv, "main");
    resolve(BRANCH, gen("ITEM and OTHER"));
    const second = await run({ base: { sha: main, branch: BRANCH }, events: [BASE_FIX_ROUND] });
    land({ [GEN]: gen("OTHER AGAIN") });
    const r = await settle(second);
    expect(r).not.toHaveProperty("baseFixOwed");
    expect(await due()).toBe(false);
    expect(await stageOf()).toBe("needs_human");
  });

  it("a merge round whose agent did not merge publishes nothing, so the other change on main is never reverted", async () => {
    await fixRoundReady();
    land({ [GEN]: gen("OTHER") });
    const before = rev(pub, await publicBranch());
    // The signed base is the new main, which the run's head does not contain.
    const second = await run({ base: { sha: rev(priv, "main"), branch: BRANCH }, events: [BASE_FIX_ROUND] });
    expect((await settle(second)).publish).toMatchObject({ kind: "refused" });
    expect(rev(pub, await publicBranch())).toBe(before);
    expect(fileAt(pub, "main", GEN)).toBe(gen("OTHER"));
    expect(await stageOf()).toBe("needs_human");
  });

  it("a first publish refused for a moved main publishes the updated branch by itself", async () => {
    const build = await built();
    land({ [GEN]: gen("one", "OTHER") });
    expect((await settle(build)).publish).toEqual({ kind: "published", state: "pr_opened", attemptNo: 2 });
    expect(await attempts()).toEqual(["push:base_diverged", "push:pr_opened"]);
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM", "OTHER"));
    expect(await planeRow()).toMatchObject({ state: "pr_opened", source_head: rev(priv, BRANCH) });
  });

  it("a first publish whose merge conflicts owes the merge round, and the round's change is published", async () => {
    const build = await built();
    land({ [GEN]: gen("OTHER") });
    expect(await settle(build)).toMatchObject({ publish: { kind: "refused", code: "base_diverged" }, baseFixOwed: true });
    expect(await planeRow()).toMatchObject({ state: "refused", code: "base_diverged" });
    resolve(BRANCH, gen("ITEM and OTHER"));
    expect((await settle(await run({ events: [BASE_FIX_ROUND] }))).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM and OTHER"));
  });

  it("Try the push again spends nothing while there is nothing newer to send, and publishes the updated branch once there is", async () => {
    const build = await built();
    land({ [GEN]: gen("one", "OTHER") }, true);
    expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    const retry = () => worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId });
    expect(await retry()).toEqual({ kind: "refused", code: "base_diverged", attemptNo: null });
    expect(await attempts()).toEqual(["push:base_diverged"]);
    commit(priv, "main", { [GEN]: gen("one", "OTHER") });
    expect(await retry()).toEqual({ kind: "published", state: "pr_opened", attemptNo: 2 });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM", "OTHER"));
  });

  const PARENT_BRANCH = "fx/issue-40";
  /** A parent item with its own branch, and the item under test (the piece) stacked on it, built and not yet settled. */
  async function stackedOnParent(parentFiles: Record<string, string>, pieceFiles: Record<string, string>) {
    const parentItem = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'bug', 'internal', 40, 'Parent')`, [parentItem, A.accountId, A.repoId]);
    commit(priv, PARENT_BRANCH, parentFiles, "main");
    await run({ item: parentItem, marker: 4 });
    await admin.query("UPDATE agent_runs SET envelope = '{\"pr_number\":31}'::jsonb WHERE work_item_id = $1", [parentItem]);
    await admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [A.workItemId, parentItem]);
    const facts_ = (merged: boolean) => (): StackParentFacts => ({ state: merged ? "closed" : "open", merged, headSha: rev(priv, PARENT_BRANCH), headRef: PARENT_BRANCH, headInBaseRepo: true, branchTipSha: rev(priv, PARENT_BRANCH), baseRef: "main", defaultBranch: "main" });
    parentFacts = facts_(false);
    const start = rev(priv, PARENT_BRANCH);
    commit(priv, BRANCH, pieceFiles, PARENT_BRANCH);
    const piece = await run({ head: start, marker: 6 });
    return { parentItem, piece, merged: () => (parentFacts = facts_(true)) };
  }
  /** The parent takes main in and its public change lands: the settle that must (or must not) try the piece again. `over` is what happens meanwhile. */
  async function parentPublishes(parentItem: string, over: Partial<PlanePublishDeps> = {}): Promise<void> {
    await syncBase({ repo: { id: A.repoId, owner: "acme", name: "widgets" }, branch: PARENT_BRANCH, prNumber: 4 });
    await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: parentItem, repoId: A.repoId }));
    await proxy.close();
    const proxies = new Map<string, PublishProxyFake>();
    for (const item of [parentItem, A.workItemId]) proxies.set((await planeRow(item)).branch, await startPublishProxy({ root, privateRepo: { owner: "acme", repo: "widgets" }, publishTarget: { codeRepo: "acme/widgets-public", branch: (await planeRow(item)).branch }, env: cleanEnv() }));
    proxy = proxies.get((await planeRow(parentItem)).branch)!;
    beforePublish = () => {
      proxy = proxies.get(publishes.at(-1)!.branch)!;
    };
    const parentRun = await run({ item: parentItem, head: rev(priv, "main"), marker: 4 });
    expect((await worker(over).settlePairedBuild({ accountId: A.accountId, executorRunId: parentRun })).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    for (const p of proxies.values()) if (p !== proxy) await p.close();
  }
  const publicHasBranch = async () => git(pub, "for-each-ref", "--format=%(refname)").includes(await publicBranch());
  /** A piece refused because main moved in a file it changes; its parent has not taken main in yet. */
  async function refusedPiece() {
    const s = await stackedOnParent({ "src/parent.txt": "parent\n" }, { [GEN]: gen("ITEM") });
    land({ [GEN]: gen("one", "OTHER") });
    expect((await settle(s.piece)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    expect(await attempts()).toEqual(["push:base_diverged"]);
    return s;
  }

  it("a stacked piece refused for a moved main is tried again when its parent's public change lands with main in it", async () => {
    const s = await refusedPiece();
    await parentPublishes(s.parentItem);
    expect(await planeRow()).toMatchObject({ state: "pr_opened" });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM", "OTHER"));
  });

  const stops: Array<[string, () => Promise<unknown>]> = [
    ["a person closed", () => admin.query("UPDATE work_items SET stage = 'closed' WHERE id = $1", [A.workItemId])],
    ["a person stopped", () => admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2 WHERE id = $1", [A.workItemId, randomUUID()])],
    ["that has a run going", () => admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'running', 'sandbox', $4, $5)`, [randomUUID(), A.accountId, A.workItemId, A.repoId, rev(priv, BRANCH)])],
  ];
  it.each(stops)("the automatic retry leaves alone a piece %s: nothing is merged, pushed or opened", async (_l, stop) => {
    const s = await refusedPiece();
    await stop();
    const before = rev(priv, BRANCH);
    await parentPublishes(s.parentItem);
    expect(rev(priv, BRANCH)).toBe(before);
    expect(await attempts()).toEqual(["push:base_diverged"]);
    expect(await publicHasBranch()).toBe(false);
  });

  it.each(stops)("the automatic retry checks again before the push: a piece %s after it was chosen is not pushed", async (_l, stop) => {
    const s = await refusedPiece();
    let tips = 0;
    // The second read of the private default tip is the piece's own attempt, after its branch was brought up to date.
    await parentPublishes(s.parentItem, { privateDefaultHead: async () => (++tips === 2 && (await stop()), rev(priv, "main")) });
    expect(tips).toBe(2);
    expect(await attempts()).toEqual(["push:base_diverged"]);
    expect(await publicHasBranch()).toBe(false);
  });

  it("Try the push again publishes a piece refused until its parent landed, once the parent has merged", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM") });
    expect((await settle(s.piece)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    land({ [GEN]: gen("PARENT") }); // the parent is squash-merged: both mains receive it
    s.merged();
    expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("PARENT", "ITEM"));
  });

  it("a piece that took its parent's branch in while the parent was open is published by Try the push again after the parent's squash merge", async () => {
    const s = await stackedOnParent({ "src/parent.txt": "parent\n" }, { "src/parent.txt": "parent\npiece\n" });
    commit(priv, PARENT_BRANCH, { "src/parent2.txt": "more\n" });
    await syncBase({ repo: { id: A.repoId, owner: "acme", name: "widgets" }, branch: BRANCH, prNumber: 6 });
    expect((await settle(s.piece)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    await parentPublishes(s.parentItem);
    expect(await publicHasBranch()).toBe(false);
    land({ "src/parent.txt": "parent\n", "src/parent2.txt": "more\n" });
    s.merged();
    // The parent's publish left only its own branch's proxy standing; the press is for the piece's.
    await proxy.close();
    proxy = await startPublishProxy({ root, privateRepo: { owner: "acme", repo: "widgets" }, publishTarget: { codeRepo: "acme/widgets-public", branch: (await planeRow()).branch }, env: cleanEnv() });
    beforePublish = () => {};
    const pressed = await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId });
    expect(pressed).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(publishes.at(-1)).toMatchObject({ parentMerged: true, parentFinalHead: rev(priv, PARENT_BRANCH) });
    expect(git(pub, "diff", "--name-only", "main", await publicBranch())).toBe("src/parent.txt");
  });

  it("the automatic retry publishes it too when the parent has merged by the time it runs, with nothing new on the piece's branch", async () => {
    const s = await stackedOnParent({ "src/parent.txt": "parent\n" }, { "src/parent.txt": "parent\npiece\n" });
    commit(priv, PARENT_BRANCH, { "src/parent2.txt": "more\n" });
    await syncBase({ repo: { id: A.repoId, owner: "acme", name: "widgets" }, branch: BRANCH, prNumber: 6 });
    expect((await settle(s.piece)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    const before = rev(priv, BRANCH);
    let merged = false;
    // The parent's public pull request is merged as soon as it opens, before the pieces are looked at.
    await parentPublishes(s.parentItem, {
      hosted: {
        ...deps().hosted,
        verifyPullRequest: async (i) => {
          if (!merged) {
            merged = true;
            land({ "src/parent.txt": "parent\n", "src/parent2.txt": "more\n" });
            s.merged();
          }
          return { url: `https://github.com/acme/widgets-public/pull/${i.number}` };
        },
      },
    });
    expect(rev(priv, BRANCH)).toBe(before);
    expect(await planeRow()).toMatchObject({ state: "pr_opened" });
    expect(git(pub, "diff", "--name-only", "main", await publicBranch())).toBe("src/parent.txt");
  });

  it("a refusal to start one piece's run does not stop the next piece being tried", async () => {
    const s = await refusedPiece();
    const sibling = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title, stack_parent_id, created_at) VALUES ($1, $2, $3, 'bug', 'internal', 41, 'Sibling', $4, now() - interval '1 day')`, [sibling, A.accountId, A.repoId, s.parentItem]);
    await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: sibling, repoId: A.repoId }));
    await admin.query("UPDATE plane_pushes SET state = 'refused', code = 'base_diverged' WHERE work_item_id = $1", [sibling]);
    let refusedStarts = 0;
    const over = (target: object, key: string, value: (...a: never[]) => unknown): never =>
      new Proxy(target, { get: (t, p) => (p === key ? value : typeof Reflect.get(t, p) === "function" ? (Reflect.get(t, p) as () => unknown).bind(t) : Reflect.get(t, p)) }) as never;
    const pool = over(writerPool, "connect", async () => {
      const client = await writerPool.connect();
      return over(client, "query", ((q: unknown, v?: unknown[]) => {
        if (typeof q === "string" && q.includes("AS halted") && v?.[1] === sibling) {
          refusedStarts++;
          return Promise.reject(new Error("the item is halted"));
        }
        return client.query(q as string, v);
      }) as never);
    });
    await parentPublishes(s.parentItem, { pool });
    expect(refusedStarts).toBe(1);
    expect(await planeRow()).toMatchObject({ state: "pr_opened" });
  });

  it("the automatic push after a first publish leaves a piece with a run going", async () => {
    const build = await built();
    land({ [GEN]: gen("one", "OTHER") });
    let tips = 0;
    // The second read of the private default tip is the second attempt's, after the branch was brought up to date.
    const privateDefaultHead = async (): Promise<string> => {
      if (++tips === 2) await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'running', 'sandbox', $4, $5)`, [randomUUID(), A.accountId, A.workItemId, A.repoId, rev(priv, BRANCH)]);
      return rev(priv, "main");
    };
    await worker({ privateDefaultHead }).settlePairedBuild({ accountId: A.accountId, executorRunId: build });
    expect(tips).toBe(2);
    expect(await attempts()).toEqual(["push:base_diverged"]);
    expect(await publicHasBranch()).toBe(false);
  });

  it("after a conflicting first publish the card says to press Request changes; with the fix rounds used up it says to merge by hand, and that works", async () => {
    const build = await built();
    land({ [GEN]: gen("OTHER") });
    await settle(build);
    const card = (rounds?: number) =>
      withTenant(appPool, A.accountId, async (c) => {
        const facts = rounds === undefined ? null : { ...(await readOperatorFacts(c, A.workItemId, "owner"))!, stage: "pr_opened", provenance: "internal", has_spec: true, pr_open: true, live_run: false, fix_rounds_started: rounds };
        return (await readPublicChange(c, A.accountId, A.workItemId, facts))!.sentence;
      });
    expect(await card()).toMatch(/press Request changes, once no agents are working/);
    expect(await card(0)).toMatch(/press Request changes/);
    const spent = await card(1000);
    expect(spent).toMatch(/used all its fix rounds: merge main into the branch .* then press Try the push again/);
    expect(spent).not.toMatch(/Request changes/);
    resolve(BRANCH, gen("ITEM and OTHER"));
    expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM and OTHER"));
  });

  it("a merge round merges the commit it was signed with, so a private-only commit that lands while it runs does not refuse its publish", async () => {
    await fixRoundReady();
    land({ [GEN]: gen("OTHER") });
    const signed = rev(priv, "main");
    commit(priv, "main", { "docs/ops/later.md": "private only\n" });
    const told = /git merge (\S+)/.exec(baseMovedNote(BRANCH, "main", signed, rev(priv, BRANCH)))![1]!;
    resolve(BRANCH, gen("ITEM and OTHER"), told);
    const second = await run({ base: { sha: signed, branch: BRANCH }, events: [BASE_FIX_ROUND] });
    expect((await settle(second)).publish).toMatchObject({ kind: "updated" });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM and OTHER"));
  });

  it("a replay of a refused Replace round publishes nothing", async () => {
    expect((await settle(await built())).publish).toMatchObject({ kind: "published" });
    const base = rev(priv, "main");
    commit(priv, BRANCH, { "src/feature.txt": "feature, replaced\n" });
    const round = await run({ base: { sha: base, branch: BRANCH }, events: [RUNNER_REPLACE_ROUND_KIND] });
    land({ [GEN]: gen("one", "OTHER") });
    expect((await settle(round)).publish).toMatchObject({ kind: "refused" });
    const spent = await attempts();
    expect((await settle(round)).publish).toEqual({ kind: "skipped", why: "busy" });
    expect(await attempts()).toEqual(spent);
  });

  it("a first publish whose recovery was cut off is taken up by a replay of the step", async () => {
    const build = await built();
    land({ [GEN]: gen("one", "OTHER") });
    const cut = { ...deps().fixHeads!, syncBase: async () => Promise.reject(new Error("the worker died here")) };
    expect((await worker({ fixHeads: cut }).settlePairedBuild({ accountId: A.accountId, executorRunId: build })).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    expect((await settle(build)).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM", "OTHER"));
  });

  it("an update attempt made between another settle's read and its write is the only one: the late settle starts nothing", async () => {
    const round = await fixRoundReady();
    // The private main lags, so the first settle gives up and leaves the public stamp where it was: only the count under the lock can tell the late one.
    land({ [GEN]: gen("one", "OTHER") }, true);
    let done = false;
    const late = await worker({
      privateHead: async () => {
        if (!done) {
          done = true;
          await settle(round);
        }
        return rev(priv, BRANCH);
      },
    }).settlePairedBuild({ accountId: A.accountId, executorRunId: round });
    expect(late.publish).toEqual({ kind: "skipped", why: "not_paired" });
    expect((await attempts()).filter((a) => a.startsWith("fix_round"))).toHaveLength(1);
  });

  /** What an agent does in the merge round: merges main into the branch and writes the resolution. */
  function resolve(branch: string, content: string, ref = "origin/main"): void {
    const work = mkdtempSync(path.join(root, "r-"));
    git(root, "clone", "-q", priv, work);
    git(work, "checkout", "-q", "-B", branch, `origin/${branch}`);
    try {
      git(work, "merge", "-q", ref);
    } catch {
      writeFileSync(path.join(work, GEN), content);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", "merge main");
    }
    git(work, "push", "-q", "origin", branch);
    rmSync(work, { recursive: true, force: true });
  }
});

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { requestChanges } from "@fx/core/src/work-items/operatorMoves.js";
import { decideCorrection, markCorrectionApplied } from "@fx/core/src/corrections/index.js";
import { loadPlanData } from "@fx/plan-data";
import { readHeldSends } from "@fx/core/src/work-items/personObjection.js";
import { readPublicChange, RESTACK_FAILED_SENTENCE } from "@fx/core/src/repos/publicChange.js";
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
import { reaskMergeGate } from "../src/gateReask.js";
import { resumeAfterRefusedUpdate } from "@fx/core/src/repos/refusedUpdate.js";
import { pressAsShown } from "./pressAsShown.js";
import { PUBLISH_BRANCH_CHANGED_SENTENCE, PUBLISH_CLOSED_PR_SENTENCE, PUBLISH_GAVE_UP_SENTENCE, PUBLISH_NEEDS_APPROVAL_SENTENCE, PUBLISH_RETRYING_SENTENCE } from "@fx/core/src/repos/publishTransient.js";
import { listStalledItems, PUBLISH_APPROVE_STALLED_SENTENCE, PUBLISH_STOPPED_SENTENCE } from "@fx/core/src/work-items/stalled.js";
import { readRetryCommit } from "@fx/core/src/repos/planePushRecord.js";
import { createRunPullRequestPort } from "@fx/runner-cloud";
import { createRefusedPublishScan, refusedPublishItems, WAKE_WINDOW_DAYS } from "../src/publishWake.js";
import { mainHoldsChange } from "../../pipeline/src/build/planeParity.js";
import { surfaceOnFor } from "@fx/features/src/surfaceGuard.js";
import { clearSurfaceMemo } from "@fx/features/src/surfaceRead.js";
import { onlyBaseMerges } from "../../pipeline/src/build/platformMerges.js";
import { recordRunPush } from "./helpers/recordedPush.js";
import { raiseBranchPushedByPerson } from "@fx/core/src/setup-requests/branchPushed.js";
import { replaceBranch } from "@fx/core/src/setup-requests/branchPushedAnswer.js";
import { readReviewHold } from "@fx/core/src/work-items/reviewHold.js";
import type { GitHubHttp } from "../../pipeline/src/build/githubMergePort.js";
import { RESTACK_EVENT, restackDue, restackState, restackNote, wakeRestack, wakeRestacks, type RestackWakeDeps } from "../src/restack.js";
import { gateRestackStart, restartHeldRestacks } from "../src/restackHeld.js";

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
  let opsPool: Pool;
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
  /** The piece's private pull request was pointed at the default branch. */
  let retargeted: boolean;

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

  /** The merges made through `syncBase` below: the ones GitHub would list as the App's, committed and signed by GitHub. Any other commit is a person's, unsigned. */
  const appMerges = new Set<string>();
  const APP_LOGIN = "example-app[bot]";

  /** GitHub's `POST /merges` of the pull request's base into its branch, on real git. */
  const syncBase: NonNullable<NonNullable<PlanePublishDeps["fixHeads"]>["syncBase"]> = async (i) => {
    const baseRef = i.prNumber === 6 && !retargeted ? "fx/issue-40" : "main";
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
        git(work, "merge", "-q", "--no-ff", "-m", `Bring ${i.branch} up to date with ${baseRef}`, baseSha);
      } catch {
        return { kind: "conflict", baseSha, baseRef, stacked };
      }
      git(work, "push", "-q", "origin", i.branch);
      merges++;
      const made = git(work, "rev-parse", "HEAD");
      appMerges.add(made);
      return { kind: "merged", sha: made, parents: [head, baseSha], baseSha, baseRef, stacked };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };

  /** The wait check of apps/web on this repository: every file the parent changed has changed on main too. */
  const holds = (parentHead: string): boolean => {
    const fork = git(priv, "merge-base", parentHead, "main");
    const files = (to: string) => git(priv, "diff", "--name-only", fork, to).split("\n").filter(Boolean);
    const onMain = new Set(files("main"));
    return files(parentHead).every((f) => onMain.has(f));
  };

  /** GitHub's repository, ref and tree reads on a bare repository: the only calls a `plane_parity` client may make. */
  const treeHttp = (bare: string): GitHubHttp => ({
    request: async ({ method, path: at, query }: { method: string; path: string; query?: Record<string, unknown> }) => {
      expect(method).toBe("GET");
      const rest = at.replace(/^\/repos\/[^/]+\/[^/]+/, "");
      if (rest === "") return { status: 200, body: { default_branch: "main" } };
      if (rest === "/git/ref/heads/main") return { status: 200, body: { object: { sha: rev(bare, "main") } } };
      if (rest === "/commits") {
        const { sha: from, per_page: per, page = 1 } = query as { sha: string; per_page: number; page?: number };
        const rows = git(bare, "log", "--date-order", "--format=%H%x1f%P%x1f%s", `--max-count=${per}`, `--skip=${per * (page - 1)}`, from).split("\n").filter(Boolean).map((line) => {
          const [id, parents, message] = line.split("\x1f");
          const ours = appMerges.has(id!);
          return { sha: id, parents: parents!.split(" ").filter(Boolean).map((p) => ({ sha: p })), author: { login: ours ? APP_LOGIN : "a-person" }, committer: { login: ours ? "web-flow" : "a-person" }, commit: { message, verification: { verified: ours } } };
        });
        return { status: 200, body: rows };
      }
      const sha = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest)?.[1];
      if (sha === undefined) return { status: 404, body: {} };
      const tree = git(bare, "ls-tree", "-r", "--full-tree", sha).split("\n").filter(Boolean).map((line) => {
        const [mode, type, id, file] = line.split(/[ \t]/);
        return { path: file, mode, type, sha: id };
      });
      return { status: 200, body: { tree, truncated: false } };
    },
  }) as unknown as GitHubHttp;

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
      fixHeads: { syncBase, privateHead: async (i) => head(i.branch), stackBase: { readParent: async () => parentFacts!() }, retargetToDefault: async () => void (retargeted = true), holdsParent: async (i) => holds(i.parentHead) },
      stackBase: { readParent: async () => parentFacts!() },
      // As the composition root reads it: on the platform login, since the run writer's may not read surfaces.
      sleep: async () => {},
      pipelineOn: (accountId) => (clearSurfaceMemo(),surfaceOnFor(opsPool, accountId, "pipeline")),
      onlyBaseMerges: (i) =>onlyBaseMerges({ http: treeHttp(priv), repo: { owner: "acme", name: "widgets" }, branch: i.branch, from: i.from, head: i.head, appLogin: APP_LOGIN, made: i.made, ...(i.parent ? { parent: i.parent } : {}) }),
      mainHoldsChange: (i) => mainHoldsChange({ privateHttp: treeHttp(priv), publicHttp: treeHttp(pub), pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: i.overlayGlobs }, base: i.base, head: i.head }),
    };
  }
  const worker = (over: Partial<PlanePublishDeps> = {}) => pressAsShown(createPlanePublish({ ...deps(), ...over }), writerPool);
  const settle = (executorRunId: string) => worker().settlePairedBuild({ accountId: A.accountId, executorRunId });

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool]) await p.end();
  });

  const planeRow = async (item = A.workItemId) => (await admin.query("SELECT * FROM plane_pushes WHERE work_item_id = $1", [item])).rows[0];
  const attempts = async (item = A.workItemId) => (await admin.query("SELECT kind, outcome FROM plane_push_attempts a WHERE plane_push_id = (SELECT id FROM plane_pushes WHERE work_item_id = $1) ORDER BY created_at, attempt_no", [item])).rows.map((r) => `${r.kind}:${r.outcome}`);
  const facts = async () => (await admin.query("SELECT kind, code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'escalated' ORDER BY seq", [A.workItemId])).rows;
  const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
  const due = () => withTenant(writerPool, A.accountId, (c) => readBaseFixDue(c, A.accountId, A.workItemId));

  /** A finished sandbox executor run of an item; `base` is the fix round's signed base (absent for the build). */
  async function run(o: { item?: string; head?: string | null; base?: { sha: string; branch: string }; events?: string[]; marker?: number; parent?: string } = {}): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha, parent_run_id) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4, $5, $6)`,
      [id, A.accountId, o.item ?? A.workItemId, A.repoId, o.head === null ? null : o.head ?? rev(priv, "main"), o.parent ?? null],
    );
    let seq = 0;
    const event = (kind: string, payload: unknown) => admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, $3, $4, $5)", [A.accountId, id, ++seq, kind, JSON.stringify(payload)]);
    if (o.marker !== undefined) await event(PRIVATE_PR_MARKER, { outcome: "opened", pr: o.marker });
    if (o.base) await event(FIX_BASE_EVENT, { base_sha: o.base.sha, branch: o.base.branch });
    for (const kind of o.events ?? []) await event(kind, {});
    await pushed(id, o.item);
    return id;
  }
  /** What the gh-proxy records for a run that pushed its item's branch as it now stands. */
  async function pushed(runId: string, item = A.workItemId): Promise<void> {
    const { rows } = await admin.query("SELECT gh_number FROM work_items WHERE id = $1", [item]);
    await recordRunPush(admin, priv, { accountId: A.accountId, repoId: A.repoId, workItemId: item, runId, branch: `fx/issue-${rows[0].gh_number}` });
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
    retargeted = false;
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
    // A merge round whose check could not get a sandbox judged nothing: the round stays owed.
    const lost = await run({ base: { sha: main, branch: BRANCH }, events: [BASE_FIX_ROUND] });
    await admin.query("INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, summary, reason) VALUES ($1, $2, NULL, 0, false, 'x', 'sandbox_unavailable')", [A.accountId, lost]);
    expect(await due()).toBe(true);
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

  describe("a first publish refused because GitHub could not be asked", () => {
    const down = async () => Promise.reject(new Error("502 from GitHub"));
    // The change was approved by a person who is an owner, and the item is in review: without that nothing is published by itself.
    beforeEach(async () => {
      await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [A.workItemId]);
      await admin.query(
        `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
         VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
        [randomUUID(), A.accountId, A.workItemId, `session:${A.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: A.workItemId, advance: "started" })],
      );
    });
    const due = () => refusedPublishItems(writerPool, { accountId: A.accountId, repoId: A.repoId });
    const wake = () => worker().autoRetryPublish({ accountId: A.accountId, workItemId: A.workItemId });
    const card = () => withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId, await readOperatorFacts(c, A.workItemId, "owner")))!.sentence);
    const stalled = async () => (await listStalledItems({ pool: appPool, principal: { accountId: A.accountId, userId: A.userId } }, { limit: 100 })).items.find((i) => i.workItemId === A.workItemId);
    /** A day goes by for the refusal and every try so far. The row's clock trigger would write "now" back, so it is off for the update. */
    const later = async () => {
      await admin.query("ALTER TABLE plane_pushes DISABLE TRIGGER plane_pushes_clock");
      try {
        await admin.query("UPDATE plane_pushes SET updated_at = updated_at - interval '1 day' WHERE work_item_id = $1", [A.workItemId]);
        await admin.query("UPDATE run_events SET created_at = created_at - interval '1 day' WHERE account_id = $1 AND kind = 'plane.transient_retry'", [A.accountId]);
      } finally {
        await admin.query("ALTER TABLE plane_pushes ENABLE TRIGGER plane_pushes_clock");
      }
    };
    const tries = async () => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM run_events WHERE account_id = $1 AND kind = 'plane.transient_retry'", [A.accountId])).rows[0]!.n;

    it.each([
      ["before anything starts", { networkPolicy: down } satisfies Partial<PlanePublishDeps>],
      ["reading the private branch", { privateHead: down } satisfies Partial<PlanePublishDeps>],
    ])("%s: once GitHub answers again the change is published with nobody pressing, as one pull request", async (_label, broken) => {
      const build = await built();
      expect((await worker(broken).settlePairedBuild({ accountId: A.accountId, executorRunId: build })).publish).toMatchObject({ kind: "refused", code: "public_unavailable" });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "public_unavailable" });
      expect(await card()).toContain(PUBLISH_RETRYING_SENTENCE.slice(2));
      expect(await due()).toEqual([]); // not at once: the first gap has not passed
      await later();
      expect(await due()).toEqual([A.workItemId]);
      expect(await wake()).toMatchObject({ kind: "published", state: "pr_opened" });
      expect((await attempts()).filter((a) => a === "push:pr_opened")).toHaveLength(1);
      expect(await tries()).toBe(1);
      await later();
      expect(await due()).toEqual([]);
    });

    it("stops trying after about a day, and a second look inside a gap starts nothing", async () => {
      const build = await built();
      await worker({ networkPolicy: down }).settlePairedBuild({ accountId: A.accountId, executorRunId: build });
      for (let i = 1; i <= 6; i++) {
        await later();
        await worker({ networkPolicy: down }).autoRetryPublish({ accountId: A.accountId, workItemId: A.workItemId });
        await worker({ networkPolicy: down }).autoRetryPublish({ accountId: A.accountId, workItemId: A.workItemId });
        expect(await tries()).toBe(i);
      }
      await later();
      expect(await due()).toEqual([]);
      expect(await wake()).toMatchObject({ kind: "skipped" });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "public_unavailable" });
      expect(await attempts()).toEqual([]);
      // The card and the stalled list both say it has stopped, and what to press.
      expect(await card()).toContain(PUBLISH_GAVE_UP_SENTENCE.slice(2));
      await admin.query("UPDATE work_items SET stage = 'review_passed', gh_number = 7 WHERE id = $1", [A.workItemId]);
      expect(await stalled()).toMatchObject({ code: "refused", why: PUBLISH_STOPPED_SENTENCE, actionLabel: null });
    });

    it("a pushed branch whose pull request could not be opened gets it opened later, as one pull request", async () => {
      const build = await built();
      proxy.failNextPull(502);
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: build });
      expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened" });
      await later();
      expect(await due()).toEqual([A.workItemId]);
      expect(await wake()).toMatchObject({ kind: "published", state: "pr_opened" });
      expect(await planeRow()).toMatchObject({ state: "pr_opened" });
      expect((await attempts()).filter((a) => a.startsWith("push:"))).toHaveLength(1);
    });

    const demote = () => admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [A.accountId, A.userId]);
    const newerSpec = () => admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 99, 'new', encode(sha256(convert_to('new', 'UTF8')), 'hex'), 'agent')", [A.accountId, A.workItemId]);

    it.each([
      ["whose approver is no longer owner or admin", demote],
      ["with a newer Spec than the one built", newerSpec],
    ])("a change %s is not published by itself, and says a person has to approve again", async (_label, change) => {
      const build = await built();
      await worker({ networkPolicy: down }).settlePairedBuild({ accountId: A.accountId, executorRunId: build });
      await change();
      await later();
      expect(await due()).toEqual([]);
      expect(await wake()).toMatchObject({ kind: "skipped" });
      expect(await attempts()).toEqual([]);
      expect(await card()).toContain(PUBLISH_NEEDS_APPROVAL_SENTENCE.slice(2));
      await admin.query("UPDATE work_items SET stage = 'review_passed', gh_number = 7 WHERE id = $1", [A.workItemId]);
      expect(await stalled()).toMatchObject({ code: "refused", why: PUBLISH_APPROVE_STALLED_SENTENCE, actionLabel: null });
    });

    it.each([
      ["the approver is demoted", demote],
      ["a newer Spec arrives", newerSpec],
    ])("%s while a try is being prepared: nothing is sent", async (_label, change) => {
      const build = await built();
      await worker({ networkPolicy: down }).settlePairedBuild({ accountId: A.accountId, executorRunId: build });
      await later();
      let changed: Promise<unknown> | undefined;
      const privateHead: PlanePublishDeps["privateHead"] = async (i) => {
        await (changed ??= change());
        return deps().privateHead(i);
      };
      expect(await worker({ privateHead }).autoRetryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "skipped" });
      expect(await attempts()).toEqual([]);
    });

    it("the pull request of a pushed branch is not opened by itself for an approver who no longer is one", async () => {
      const build = await built();
      proxy.failNextPull(502);
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: build });
      await demote();
      await later();
      expect(await due()).toEqual([]);
      expect(await wake()).toMatchObject({ kind: "skipped" });
      expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened" });
    });

    const back = () => admin.query("UPDATE work_items SET stage = 'discussing' WHERE id = $1", [A.workItemId]);
    const closedAnswers = (during: () => Promise<unknown> = async () => undefined, answer = true): Partial<PlanePublishDeps> => ({
      // As GitHub answers: only for the public repository's branch.
      hosted: { ...deps().hosted, hasClosedPullRequest: async (i) => (await during(), answer && i.codeRepo === "acme/widgets-public" && i.branch === (await planeRow()).branch) },
    });
    async function failedAtOpen(): Promise<void> {
      const build = await built();
      proxy.failNextPull(502);
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: build });
      expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened" });
      await later();
    }
    const failedAtPush = async (): Promise<void> => {
      await worker({ networkPolicy: down }).settlePairedBuild({ accountId: A.accountId, executorRunId: await built() });
      await later();
    };

    it("an item moved back to discussing gets neither its push nor its pull request, and no promise of one", async () => {
      await failedAtPush();
      await back();
      expect(await due()).toEqual([]);
      expect(await wake()).toMatchObject({ kind: "skipped" });
      expect(await attempts()).toEqual([]);
      expect(await card()).not.toContain(PUBLISH_RETRYING_SENTENCE.slice(2));
    });

    it.each([
      ["moved back to discussing", back],
      ["whose approver stops being one", demote],
    ])("a pushed branch of an item %s while the try is prepared gets no pull request", async (_label, change) => {
      await failedAtOpen();
      await worker(closedAnswers(change, false)).autoRetryPublish({ accountId: A.accountId, workItemId: A.workItemId });
      expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened" });
    });

    it.each([
      ["the pull request", failedAtOpen, "pushed_pr_not_opened"],
      ["the push", failedAtPush, "refused"],
    ])("a pull request somebody closed stops the automatic try of %s, and the card says so", async (_label, fail, state) => {
      await fail();
      await worker(closedAnswers()).autoRetryPublish({ accountId: A.accountId, workItemId: A.workItemId });
      expect(await planeRow()).toMatchObject({ state });
      await later();
      expect(await due()).toEqual([]);
      expect(await card()).toContain(PUBLISH_CLOSED_PR_SENTENCE.slice(2));
    });

    it("a branch a person committed to is not sent, and after that try the card says so and promises nothing", async () => {
      await failedAtPush();
      commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
      expect(await wake()).toMatchObject({ kind: "skipped" });
      await later();
      expect(await due()).toEqual([]);
      expect(await card()).toContain(PUBLISH_BRANCH_CHANGED_SENTENCE.slice(2));
      expect(await card()).not.toContain(PUBLISH_RETRYING_SENTENCE.slice(2));
    });

    it("says nothing about trying while the pipeline is off", async () => {
      await failedAtPush();
      const staff = randomUUID();
      await admin.query("INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)", [staff, `${staff}@example.test`]);
      await admin.query("INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'pipeline', 'off', $2, 'test')", [A.accountId, staff]);
      clearSurfaceMemo();
      try {
        expect(await card()).not.toMatch(/tries again by itself|stopped trying/);
      } finally {
        await admin.query("DELETE FROM account_surfaces WHERE account_id = $1", [A.accountId]);
        clearSurfaceMemo();
      }
    });

    it("says nothing about a refusal that was already past the window and never tried", async () => {
      await failedAtPush();
      for (let day = 0; day < 8; day++) await later();
      expect(await card()).not.toMatch(/tries again by itself|stopped trying/);
      await admin.query("UPDATE work_items SET stage = 'review_passed', gh_number = 7 WHERE id = $1", [A.workItemId]);
      expect((await stalled())?.why).not.toBe(PUBLISH_STOPPED_SENTENCE);
    });

    it("says nothing about a stacked piece whose pull request was never tried", async () => {
      await failedAtOpen();
      const parent = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'bug', 'internal', 40, 'Parent')`, [parent, A.accountId, A.repoId]);
      await admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [A.workItemId, parent]);
      expect(await card()).not.toMatch(/tries again by itself|stopped trying/);
    });

    it("a refusal a person has to act on is never tried by itself", async () => {
      const build = await built();
      await worker({ networkPolicy: down }).settlePairedBuild({ accountId: A.accountId, executorRunId: build });
      for (const code of ["app_not_installed", "token_scope_mismatch", "pairing_changed"]) {
        await admin.query("UPDATE plane_pushes SET code = $2 WHERE work_item_id = $1", [A.workItemId, code]);
        await later();
        expect(await due()).toEqual([]);
        expect(await wake()).toMatchObject({ kind: "skipped" });
      }
    });
  });

  describe("a press sends only the commit the card showed", () => {
    const named = () => withTenant(appPool, A.accountId, (c) => readRetryCommit(c, A.accountId, A.workItemId));
    const press = (commit: string | null, over: Partial<PlanePublishDeps> = {}) => worker(over).retryPublish({ accountId: A.accountId, workItemId: A.workItemId, commit });

    /** A first publish refused for a moved main: the card names the commit that was read. */
    async function refusedAt(): Promise<string> {
      const build = await built();
      const shown = rev(priv, BRANCH);
      land({ [GEN]: gen("one", "OTHER") }, true);
      expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
      expect(await named()).toBe(shown);
      commit(priv, "main", { [GEN]: gen("one", "OTHER") });
      return shown;
    }
    /** The same, then a press that merged main into the branch (the platform's own, recorded) and sent nothing. */
    async function underOurMerge(): Promise<{ shown: string; merge: string }> {
      const shown = await refusedAt();
      expect(await press(shown, { networkPolicy: async () => Promise.reject(new Error("down")) })).toMatchObject({ kind: "refused", code: "public_unavailable" });
      const merge = rev(priv, BRANCH);
      expect(rev(priv, `${merge}^1`)).toBe(shown);
      expect(await named()).toBe(shown);
      return { shown, merge };
    }

    it("the shown commit under the platform's recorded merge is sent, as exactly that merge", async () => {
      const { shown, merge } = await underOurMerge();
      expect(await press(shown)).toMatchObject({ kind: "published", state: "pr_opened" });
      expect(publishes.at(-1)!.privateHead).toBe(merge);
    });

    it("one commit more on top of the platform's merge sends nothing, and the card names the branch's commit", async () => {
      const { shown } = await underOurMerge();
      const theirs = commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
      expect(await press(shown)).toEqual({ kind: "refused", code: "publish_branch_changed", attemptNo: null });
      expect(await publicHasBranch()).toBe(false);
      expect(await named()).toBe(theirs);
      expect(await sentenceShown()).toContain(`The commit held is ${theirs.slice(0, 7)}.`);
    });

    it("a merge that only looks like the platform's (same message, author and signature, no record) sends nothing", async () => {
      const shown = await refusedAt();
      const work = mkdtempSync(path.join(root, "x-"));
      git(root, "clone", "-q", priv, work);
      git(work, "checkout", "-q", "-B", BRANCH, `origin/${BRANCH}`);
      git(work, "merge", "-q", "--no-ff", "-m", `Bring ${BRANCH} up to date with main`, rev(priv, "main"));
      git(work, "push", "-q", "origin", BRANCH);
      const lookalike = git(work, "rev-parse", "HEAD");
      rmSync(work, { recursive: true, force: true });
      appMerges.add(lookalike);
      expect(await press(shown)).toEqual({ kind: "refused", code: "publish_branch_changed", attemptNo: null });
      expect(await publicHasBranch()).toBe(false);
      expect(await named()).toBe(lookalike);
    });

    it("two overlapping presses of one card: the second sends nothing although the first has just recorded the new commit", async () => {
      const shown = await refusedAt();
      const added = commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
      // The second press is held at its read of the branch until the first has finished, so it reads every record the first one wrote.
      let firstDone!: () => void;
      const gate = new Promise<void>((r) => (firstDone = r));
      const second = press(shown, { privateHead: async (i) => (await gate, rev(priv, i.branch)) });
      const first = await press(shown);
      firstDone();
      expect(first).toEqual({ kind: "refused", code: "publish_branch_changed", attemptNo: null });
      expect(await second).toEqual({ kind: "refused", code: "publish_branch_changed", attemptNo: null });
      expect(publishes).toHaveLength(1);
      expect(await publicHasBranch()).toBe(false);
      // A press of the card as it reads now sends the commit it names.
      expect(await named()).not.toBe(shown);
      expect(await press(await named())).toMatchObject({ kind: "published" });
      expect(fileAt(pub, await publicBranch(), "src/added.txt")).toBe("by someone\n");
      expect(git(priv, "merge-base", "--is-ancestor", added, publishes.at(-1)!.privateHead)).toBe("");
    });

    it("a press that names no commit sends nothing and records the branch's, so the next card names it", async () => {
      await refusedAt();
      expect(await press(null)).toEqual({ kind: "refused", code: "publish_no_record", attemptNo: null });
      expect(await publicHasBranch()).toBe(false);
      expect(await named()).toBe(rev(priv, BRANCH));
    });

    it("an item refused before any attempt keeps its reason on the first press, which only records the commit; the second press sends it", async () => {
      const build = await built();
      const down = worker({ networkPolicy: async () => Promise.reject(new Error("down")) });
      expect((await down.settlePairedBuild({ accountId: A.accountId, executorRunId: build })).publish).toEqual({ kind: "refused", code: "public_unavailable", attemptNo: null });
      expect(await named()).toBeNull();
      expect(await press(null)).toEqual({ kind: "refused", code: "public_unavailable", attemptNo: null });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "public_unavailable" });
      expect(await publicHasBranch()).toBe(false);
      expect(await named()).toBe(rev(priv, BRANCH));
      expect(await press(await named())).toMatchObject({ kind: "published" });
    });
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

  const sentenceShown = async () => (await withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId, await readOperatorFacts(c, A.workItemId, "owner")))!)).sentence;

  it("a commit pushed by hand to a stacked piece is not sent when its parent's public change lands, and the card says the branch changed", async () => {
    const s = await refusedPiece();
    commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
    await parentPublishes(s.parentItem);
    expect(await attempts()).toEqual(["push:base_diverged"]);
    expect(await publicHasBranch()).toBe(false);
    expect(await sentenceShown()).toContain("The branch has changed since the build");
  });

  /** A first publish refused for a moved main, with a hand commit landing before the automatic second push. */
  async function handCommitBeforeRecovery(over: Partial<PlanePublishDeps> = {}) {
    const build = await built();
    land({ [GEN]: gen("one", "OTHER") });
    const sync = deps().fixHeads!.syncBase!;
    const fixHeads = { ...deps().fixHeads!, syncBase: async (i: Parameters<typeof sync>[0]) => {
      if (!i.readOnly) commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
      return sync(i);
    } };
    return { build, result: await worker({ fixHeads, ...over }).settlePairedBuild({ accountId: A.accountId, executorRunId: build }) };
  }

  it("a commit pushed by hand between a first refusal and the automatic push is not sent", async () => {
    const { result } = await handCommitBeforeRecovery();
    expect(result.publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    expect(await attempts()).toEqual(["push:base_diverged"]);
    expect(await publicHasBranch()).toBe(false);
    expect(await sentenceShown()).toContain("The branch has changed since the build");
    // A person's press is for the commit the card names, the refused one: it sends nothing and names the branch's commit, and the next press sends that.
    expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
    expect(await publicHasBranch()).toBe(false);
    expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "published" });
    expect(fileAt(pub, await publicBranch(), "src/added.txt")).toBe("by someone\n");
  });

  it("the same hand commit is still not sent when the step was cut off and is replayed", async () => {
    const { build } = await handCommitBeforeRecovery({ onlyBaseMerges: async () => Promise.reject(new Error("died")) });
    expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    expect(await attempts()).toEqual(["push:base_diverged"]);
    expect(await publicHasBranch()).toBe(false);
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
    await pushed(s.piece); // The piece's own run took it in and pushed.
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
    await pushed(s.piece); // The piece's own run took it in and pushed.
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
    // The merge is new to the card: the first press names it, the second sends it.
    expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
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

  /**
   * The restack round, end to end without the driver: the parent's public pull request was corrected before it merged, so the piece holds an older version of a file both changed. The agent is faked by running the
   * commands of the round's own note in a real clone; everything that reads the result is real (the publish step, the hook, the proxy rules).
   */
  const PARENT_FIXED = gen("PARENT, corrected in review");
  async function correctedParent() {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM"), "src/feature.txt": "feature\n" });
    land({ [GEN]: PARENT_FIXED });
    s.merged();
    return s;
  }
  /** The agent's side of a restack round: the note's own shell block, run in a clone, then pushed as a fast-forward. */
  function agentRestacks(parentHead = rev(priv, PARENT_BRANCH)): { base: string; parentHead: string; head: string } {
    const base = rev(priv, "main");
    const note = restackNote(BRANCH, "main", base, rev(priv, BRANCH), parentHead);
    const script = /```sh\n([\s\S]*?)\n```/.exec(note)![1]!;
    const work = mkdtempSync(path.join(root, "agent-"));
    git(root, "clone", "-q", priv, work);
    git(work, "checkout", "-q", "-B", BRANCH, `origin/${BRANCH}`);
    execFileSync("bash", ["-ec", script], { cwd: work, env: { ...cleanEnv(), GIT_AUTHOR_NAME: "Agent", GIT_AUTHOR_EMAIL: "a@example.test", GIT_COMMITTER_NAME: "Agent", GIT_COMMITTER_EMAIL: "a@example.test" }, stdio: "pipe" });
    git(work, "push", "-q", "origin", BRANCH);
    const head = git(work, "rev-parse", "HEAD");
    rmSync(work, { recursive: true, force: true });
    return { base, parentHead, head };
  }
  /** The finished restack run as the driver records it: linked to the run before it, with no `head_sha` (a fix round's row carries none). `startedAt` is the branch head its event recorded. */
  async function restackRun(parentHead: string, previous: string | undefined, startedAt?: string): Promise<string> {
    const id = await run({ ...(previous === undefined ? {} : { parent: previous }), head: null });
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, $3, $4)", [A.accountId, id, RESTACK_EVENT, JSON.stringify({ parent_head: parentHead, head: startedAt ?? rev(priv, BRANCH) })]);
    return id;
  }
  const who = () => ({ accountId: A.accountId, workItemId: A.workItemId });
  const repo = () => ({ id: A.repoId, owner: "acme", name: "widgets" });
  function wakeDeps(): RestackWakeDeps & { started: string[] } {
    const started: string[] = [];
    return { started, startAdvance: async (i) => void started.push(i.workItemId), approval: async () => ({ approval: { id: randomUUID(), userId: A.userId }, haltEpoch: 0 }) };
  }
  const wake = (d: RestackWakeDeps) => wakeRestacks(writerPool, deps().fixHeads, d, { accountId: A.accountId, repoId: A.repoId });

  it("a piece holding an older version of its corrected parent owes a restack round by itself, and that round's commit publishes only the piece's change", async () => {
    const s = await correctedParent();
    expect(await settle(s.piece)).toMatchObject({ publish: { kind: "refused", code: "base_diverged" }, baseFixOwed: true });
    expect(await due()).toBe(true);
    const made = agentRestacks();
    const second = await restackRun(made.parentHead, s.piece);
    expect((await settle(second)).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    const branch = await publicBranch();
    expect(git(pub, "diff", "--name-only", "main", branch).split("\n").sort()).toEqual([GEN, "src/feature.txt"]);
    expect(fileAt(pub, branch, GEN)).toBe(gen("PARENT, corrected in review", "ITEM"));
    expect(await due()).toBe(false);
  });

  it("the default branch's push starts the restack of a refused piece with nobody pressing, once", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM") });
    land({ [GEN]: PARENT_FIXED });
    // Refused while the parent was still open, so nothing was owed then.
    expect(await settle(s.piece)).toEqual(expect.not.objectContaining({ baseFixOwed: true }));
    const d = wakeDeps();
    expect(await wake(d)).toBe(0);
    s.merged();
    expect(await wake(d)).toBe(1);
    expect(await wake(d)).toBe(0);
    expect(d.started).toEqual([A.workItemId]);
    expect(await due()).toBe(true);
  });

  it.each(stops)("the restack is not started for a piece %s", async (_l, stop) => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM") });
    land({ [GEN]: PARENT_FIXED });
    await settle(s.piece);
    s.merged();
    await stop();
    const d = wakeDeps();
    expect(await wake(d)).toBe(0);
    expect(d.started).toEqual([]);
    expect(retargeted).toBe(false);
  });

  it("a crash after the pull request was retargeted and before a run exists leaves the restack due", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    retargeted = true;
    expect(await restackDue(writerPool, deps().fixHeads, who(), repo())).toEqual({ parentHead: rev(priv, PARENT_BRANCH) });
  });

  it("a round that left the branch where it was may be tried once more; a third is neither owed nor woken", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    const head = rev(priv, PARENT_BRANCH);
    const first = await restackRun(head, s.piece);
    expect(await restackDue(writerPool, deps().fixHeads, who(), repo())).toEqual({ parentHead: head });
    const third = await restackRun(head, first);
    expect(await restackDue(writerPool, deps().fixHeads, who(), repo())).toBeNull();
    expect(await settle(third)).not.toHaveProperty("baseFixOwed");
    expect(await wake(wakeDeps())).toBe(0);
  });

  it("nothing is planned or pushed until the private default branch holds the merged parent; its push then starts one round that publishes", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM"), "src/feature.txt": "feature\n" });
    land({ [GEN]: PARENT_FIXED }, true);
    s.merged();
    expect(await settle(s.piece)).toEqual(expect.not.objectContaining({ baseFixOwed: true }));
    expect(await due()).toBe(false);
    const d = wakeDeps();
    expect(await wake(d)).toBe(0);
    expect(await restackState(writerPool, deps().fixHeads, who(), repo())).toBe("waiting");
    expect((await planeRow()).code).toBe("parent_not_on_default");
    // Pressing "Try the push again" meanwhile pushes nothing.
    expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", code: "parent_not_on_default" });
    // A round asked for meanwhile ends without a push of its own.
    const review = await run({ parent: s.piece, head: rev(priv, BRANCH) });
    expect((await settle(review)).publish).toMatchObject({ kind: "skipped" });
    expect((await attempts()).filter((a) => a.startsWith("push:"))).toHaveLength(1);
    // The sync's push.
    commit(priv, "main", { [GEN]: PARENT_FIXED });
    expect(await wake(d)).toBe(1);
    expect(d.started).toEqual([A.workItemId]);
    const made = agentRestacks();
    const last = await restackRun(made.parentHead, review);
    expect((await settle(last)).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    expect((await attempts()).filter((a) => a.startsWith("push:"))).toHaveLength(2);
  });

  it("a restack that cannot be worked out says which read failed and the error's class and code, never its words", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const boom = async (): Promise<never> => Promise.reject(Object.assign(new Error("acme/widgets ghs_secret"), { name: "RunPullRequestError", reason: "rejected", code: "ghs_123secret" }));
    const logged = async (over: Partial<NonNullable<PlanePublishDeps["fixHeads"]>>): Promise<Record<string, unknown>> => {
      warn.mockClear();
      await restackState(writerPool, { ...deps().fixHeads!, ...over }, who(), repo());
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|widgets/);
      return JSON.parse(String(warn.mock.calls[0]![0])) as Record<string, unknown>;
    };
    const words = { event: "plane.restack_unavailable", work_item_id: A.workItemId, error: "RunPullRequestError", code: "rejected" };
    expect(await logged({ stackBase: { readParent: boom } })).toEqual({ ...words, step: "read_parent" });
    expect(await logged({ privateHead: boom })).toEqual({ ...words, step: "read_parent_branch" });
    expect(await logged({ holdsParent: boom })).toEqual({ ...words, step: "read_default_branch" });
    warn.mockRestore();
  });

  /** The app's read of a private branch head (apps/web createAppContinuationBase), through the real port, against a GitHub that answers for `priv` in the real shape: a branch that is not there is a null ref AND an error. */
  async function privateHeadThroughThePort({ branch }: { branch: string }): Promise<string | null> {
    const oid = (name: string): string | null => git(priv, "for-each-ref", "--format=%(objectname)", `refs/heads/${name}`) || null;
    const port = createRunPullRequestPort({
      appLogin: async () => "app[bot]",
      open: async () => ({
        request: async (req) => {
          if (req.path !== "/graphql") return { status: 200, body: { full_name: "acme/widgets", default_branch: "main" } };
          const { head } = (req.body as { variables: { head: string } }).variables;
          const found = oid(head);
          const data = { repository: { defaultBranchRef: { name: "main", target: { oid: oid("main") } }, ref: found === null ? null : { name: head, target: { oid: found } }, baseRef: { compare: found === null ? null : { aheadBy: 1 } } } };
          return { status: 200, body: { data, ...(found === null ? { errors: [{ type: "NOT_FOUND", path: ["repository", "baseRef", "compare"], message: `Could not resolve head ref '${head}'.` }] } : {}) } };
        },
      }),
    });
    const state = await port.branchState({ repo: repo(), branch, base: await port.defaultBranch(repo()) });
    return state.exists ? state.headOid : null;
  }

  it("a parent whose private branch was deleted after its public merge is restacked from the commit the cloud last published for it", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    const parentHead = rev(priv, PARENT_BRANCH);
    await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: s.parentItem, repoId: A.repoId }));
    await admin.query("UPDATE plane_pushes SET source_head = $2 WHERE work_item_id = $1", [s.parentItem, parentHead]);
    // What the merge and the branch cleanup leave: the pull request's own ref, no branch, and the parent's end read from the public pull request.
    git(priv, "update-ref", "refs/pull/31/head", parentHead);
    git(priv, "branch", "-D", PARENT_BRANCH);
    parentFacts = () => ({ state: "closed", merged: true, headSha: "", headRef: "", headInBaseRepo: false, branchTipSha: "", baseRef: "main", defaultBranch: "main" });
    const ports = { ...deps().fixHeads!, privateHead: privateHeadThroughThePort };
    expect(await restackState(writerPool, ports, who(), repo())).toEqual({ parentHead });
    const made = agentRestacks(parentHead);
    const second = await restackRun(made.parentHead, s.piece);
    expect((await settle(second)).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(git(pub, "diff", "--name-only", "main", await publicBranch()).split("\n").sort()).toEqual([GEN, "src/feature.txt"]);
  });

  const sentence = () => withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId, await readOperatorFacts(c, A.workItemId, "owner")))!.sentence);
  const events = async (): Promise<string[]> => (await admin.query<{ kind: string }>("SELECT e.kind FROM run_events e JOIN agent_runs r ON r.id = e.run_id WHERE r.work_item_id = $1 AND e.kind IN ('plane.restack_failed', 'plane.restack_cleared') ORDER BY e.created_at, e.seq", [A.workItemId])).rows.map((r) => r.kind);

  it("a parent with no private branch and no published commit is logged by a fixed step, said on the card once, and unsaid when a later look gets through", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    const before = await sentence();
    expect(before).not.toBe(RESTACK_FAILED_SENTENCE);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const gone = { ...deps().fixHeads!, privateHead: async () => null };
    expect(await restackState(writerPool, gone, who(), repo())).toBeNull();
    expect(await restackState(writerPool, gone, who(), repo())).toBeNull();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({ event: "plane.restack_unavailable", work_item_id: A.workItemId, step: "read_published_commit", error: "missing" });
    warn.mockRestore();
    expect(await sentence()).toBe(RESTACK_FAILED_SENTENCE);
    expect(await events()).toEqual(["plane.restack_failed"]);
    expect(await restackDue(writerPool, deps().fixHeads, who(), repo())).not.toBeNull();
    expect(await sentence()).toBe(before);
    expect(await events()).toEqual(["plane.restack_failed", "plane.restack_cleared"]);
  });

  it("a restack round that cannot be started is said on the card, and the next push of the default branch starts it and clears it", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM"), "src/feature.txt": "feature\n" });
    land({ [GEN]: PARENT_FIXED });
    await settle(s.piece);
    s.merged();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const d = wakeDeps();
    expect(await wake({ ...d, startAdvance: async () => Promise.reject(new Error("no")) })).toBe(0);
    warn.mockRestore();
    expect(await sentence()).toBe(RESTACK_FAILED_SENTENCE);
    expect(await wake(d)).toBe(1);
    expect(await wake(d)).toBe(0);
    expect(await sentence()).not.toBe(RESTACK_FAILED_SENTENCE);
    const made = agentRestacks();
    expect((await settle(await restackRun(made.parentHead, s.piece))).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(await sentence()).not.toBe(RESTACK_FAILED_SENTENCE);
  });

  it("the card promises a restack only while one can still happen: at the attempt limit, stopped, or with no button for the reader, it says what is left", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM"), "src/feature.txt": "feature\n" });
    land({ [GEN]: PARENT_FIXED });
    await settle(s.piece);
    s.merged();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await wake({ ...wakeDeps(), startAdvance: async () => Promise.reject(new Error("no")) })).toBe(0);
    warn.mockRestore();
    const said = (role: string) => withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId, await readOperatorFacts(c, A.workItemId, role)))!);
    const moved = "The pull request this change was stacked on has merged, but the cloud could not move this change onto the default branch.";
    expect((await said("owner")).sentence).toBe(RESTACK_FAILED_SENTENCE);
    expect((await said("member")).sentence).toBe(`${moved} It tries again when that branch is next updated.`);
    await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [A.workItemId]);
    expect((await said("owner")).sentence).toBe(`${moved} This item is stopped, so the cloud does not try again while it is.`);
    await admin.query("UPDATE work_items SET halted_at = NULL, halt_action_id = NULL WHERE id = $1", [A.workItemId]);
    await admin.query(
      `INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, finished_at)
       SELECT p.account_id, p.id, 'sandbox', 'push', last.n + more.i, now()
         FROM plane_pushes p, generate_series(1, 3) AS more(i),
              LATERAL (SELECT max(attempt_no) AS n, count(*) FILTER (WHERE kind = 'push') AS pushes FROM plane_push_attempts x WHERE x.plane_push_id = p.id) last
        WHERE p.work_item_id = $1 AND more.i <= 3 - last.pushes`,
      [A.workItemId],
    );
    const spent = await said("owner");
    expect(spent.actions).not.toContain("retry_push");
    expect(spent.sentence).toBe(`${moved} The push has been tried three times, so close this item and start the change as a new one.`);
    expect(await wake(wakeDeps())).toBe(0);
  });

  describe("a restack nobody pressed for, on an item the product may not start", () => {
    // The pass reads every account: an item one test leaves held is taken out of it, so the next one counts only its own.
    afterEach(async () => {
      await admin.query("UPDATE plane_pushes SET managed_by_person_at = now() WHERE account_id = $1 AND managed_by_person_at IS NULL", [A.accountId]);
    });
    /** A piece refused while its parent was open (nothing owed then), whose parent has since merged. `launched`: the product launched it as a planned pull request and no person has started it. */
    async function ready(launched = false) {
      const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM") });
      land({ [GEN]: PARENT_FIXED });
      await settle(s.piece);
      s.merged();
      if (launched) {
        // The key is fixed at creation for the app; the seeded item is given one past that trigger.
        await admin.query("SET session_replication_role = replica");
        try {
          await admin.query("UPDATE work_items SET planned_pr_key = 'a', parent_id = $2, gh_number = NULL WHERE id = $1", [A.workItemId, s.parentItem]);
        } finally {
          await admin.query("SET session_replication_role = DEFAULT");
        }
        await admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'system', 'child_launch.released', $2::jsonb)", [A.accountId, JSON.stringify({ child_id: A.workItemId })]);
      }
      const d = wakeDeps();
      return { s, d, gated: gateRestackStart(writerPool, d) };
    }
    const dial = (disposition: "ask" | "act", version: number) =>
      admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', $3, 'balanced', $4, $5)", [A.accountId, A.repoId, disposition, version, A.userId]);
    const question = async (): Promise<string> =>
      (await admin.query<{ id: string }>(
        `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
         VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
        [A.accountId, A.workItemId],
      )).rows[0]!.id;
    const answer = (id: string, option: string) => admin.query("UPDATE decision_asks SET state = 'answered', answered_option = $2, answered_by = $3, answered_at = clock_timestamp() WHERE id = $1", [id, option, A.userId]);
    const sweep = async (d: RestackWakeDeps) => {
      const ops = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
      try {
        return await restartHeldRestacks({ runnerPool: writerPool, platformOpsPool: ops, ports: deps().fixHeads, wake: d });
      } finally {
        await ops.end();
      }
    };
    const card = () => withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId))!.sentence);
    const WAITS = "The cloud is not doing that by itself: ";

    it("is held for a piece the product launched once the dial asks, the card says why, and it starts when the dial allows it again, once", async () => {
      await dial("ask", 1);
      const { d, gated } = await ready(true);
      await wake(gated);
      expect(d.started).toEqual([]);
      expect(await due()).toBe(true);
      expect(await card()).toContain(`${WAITS}your settings no longer allow this pull request to be started for you`);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 1 });
      expect(d.started).toEqual([]);
      await dial("act", 2);
      expect(await card()).not.toContain(WAITS);
      expect(await sweep(d)).toEqual({ started: 1, waiting: 0 });
      expect(d.started).toEqual([A.workItemId]);
      // The run that start creates ends the hold.
      await restackRun(rev(priv, PARENT_BRANCH), undefined);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
    });

    it("is held while a spending question about it is open, and starts after the limit is raised", async () => {
      const { d, gated } = await ready();
      const ask = await question();
      await wake(gated);
      expect(d.started).toEqual([]);
      expect(await card()).toContain(`${WAITS}a spending question about it is not answered yet`);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 1 });
      await answer(ask, "raise_limit");
      expect(await sweep(d)).toEqual({ started: 1, waiting: 0 });
      expect(d.started).toEqual([A.workItemId]);
    });

    it("is held after the question was answered with stop, until a person starts the item again", async () => {
      const { d, gated } = await ready();
      await answer(await question(), "stop_item");
      await wake(gated);
      expect(d.started).toEqual([]);
      expect(await card()).toContain(`${WAITS}you stopped this item at its spending question`);
      // Only their own start lifts it, and that start takes the round in: the sweep does not stay awake for it.
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
      expect(d.started).toEqual([]);
      await asked();
      expect(await card()).not.toContain(WAITS);
    });

    /** A Start request for the item, as the person's route files one unless `over` says otherwise. */
    const asked = (over: { key?: string; state?: string; ago?: string; hash?: string } = {}) =>
      admin.query(
        `INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, idempotency_key, request_hash, state, finished_at, created_at)
         VALUES ($1, 'advance_work_item', $2, $3, 'session', $4, $7, $5::text, CASE WHEN $5::text = 'accepted' THEN NULL ELSE clock_timestamp() END, clock_timestamp() - $6::interval)`,
        [A.accountId, A.workItemId, `session:${A.userId}`, over.key ?? randomUUID(), over.state ?? "accepted", over.ago ?? "0 seconds", over.hash ?? "press:h"],
      );

    it.each([
      ["the dial's launch", { key: "dial:r1", state: "done", hash: "h" }],
      ["a launched piece", { key: "child:p1:1", state: "done", hash: "h" }],
      ["a reversal's rebuild", { key: "reversal:c1", state: "done", hash: "h" }],
      ["a setup check's restart", { key: "setup_request_restart:s1:1", state: "done", hash: "h" }],
      ["a writer nobody has named", { key: "nightly:1", state: "done", hash: "h" }],
      ["a request with no press mark, under a plain key", { state: "done", hash: "h" }],
      ["a key dressed as the mark", { key: "press:h", state: "done", hash: "h" }],
      ["a refused request", { state: "refused" }],
      ["a failed request", { state: "failed" }],
      ["a request older than the hold", { state: "done", ago: "1 day" }],
    ])("is not lifted by %s", async (_label, over) => {
      const { d, gated } = await ready();
      await answer(await question(), "stop_item");
      await wake(gated);
      await asked(over);
      expect(await card()).toContain(`${WAITS}you stopped this item at its spending question`);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
      expect(d.started).toEqual([]);
    });

    it("is lifted by a person's Approve of a piece sent with no key of its own", async () => {
      const { d, gated } = await ready();
      await answer(await question(), "stop_item");
      await wake(gated);
      await asked({ key: "child:p1:1", state: "done" });
      expect(await card()).not.toContain(WAITS);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
    });

    /** `ready`, held for the dial, with the dial then allowing it: the next pass may start it. */
    async function heldAndFree() {
      await dial("ask", 1);
      const r = await ready(true);
      await wake(r.gated);
      await dial("act", 2);
      return r;
    }

    it("is started once by passes that overlap or come before its run exists", async () => {
      const { d } = await heldAndFree();
      const both = await Promise.all([sweep(d), sweep(d)]);
      expect(both[0]!.started + both[1]!.started).toBe(1);
      // Its run does not exist yet: nothing starts, and the pass is wanted again in case the start was lost.
      expect(await sweep(d)).toEqual({ started: 0, waiting: 1 });
      expect(d.started).toEqual([A.workItemId]);
    });

    it("is not started by a pass after a person's own start, before that start's run exists", async () => {
      const { d } = await heldAndFree();
      await asked();
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
      expect(d.started).toEqual([]);
    });

    it("is kept for the next pass when the start fails", async () => {
      const { d } = await heldAndFree();
      expect(await sweep({ ...d, startAdvance: async () => Promise.reject(new Error("down")) })).toEqual({ started: 0, waiting: 1 });
      expect(await sweep(d)).toEqual({ started: 1, waiting: 0 });
      expect(d.started).toEqual([A.workItemId]);
    });

    it("leaves the pass when its approval no longer stands, and the card says what to press", async () => {
      const { d } = await heldAndFree();
      const gone = { ...d, approval: async () => ({ skip: "approval_gone" }) };
      expect(await sweep(gone)).toEqual({ started: 0, waiting: 0 });
      expect(await card()).toContain(`${WAITS}the approval it was started under no longer stands, so an owner or admin presses Request changes to run it.`);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
      expect(d.started).toEqual([]);
    });

    it("leaves the pass when its restack rounds are used, and the card says so while held and after", async () => {
      const { d, s } = await heldAndFree();
      for (const seq of [100, 101]) await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, $3, $4, '{}')", [A.accountId, s.piece, seq, RESTACK_EVENT]);
      const byHand = `${WAITS}it has no round left for that, so merge main into the branch on its pull request yourself, then press Try the push again.`;
      expect(await card()).toContain(byHand);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
      expect(await card()).toContain(byHand);
      expect(d.started).toEqual([]);
    });

    it("leaves the pass with no push attempt left, and the card offers no retry", async () => {
      await dial("ask", 1);
      const { d, gated } = await ready(true);
      await wake(gated);
      await admin.query(
        `INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, finished_at)
         SELECT p.account_id, p.id, 'sandbox', 'push', last.n + more.i, now()
           FROM plane_pushes p, generate_series(1, 3) AS more(i),
                LATERAL (SELECT max(attempt_no) AS n, count(*) FILTER (WHERE kind = 'push') AS pushes FROM plane_push_attempts x WHERE x.plane_push_id = p.id) last
          WHERE p.work_item_id = $1 AND more.i <= 3 - last.pushes`,
        [A.workItemId],
      );
      const spent = "The push has been tried three times, so close this item and start the change as a new one.";
      // Said while the hold still stands.
      expect(await card()).toContain(spent);
      await dial("act", 2);
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
      expect(await card()).toContain(spent);
      expect(d.started).toEqual([]);
    });

    const age = async (interval: string) => {
      await admin.query("SET session_replication_role = replica");
      try {
        // Every record the pass orders against moves together, so what came before the hold still does.
        for (const table of ["run_events", "agent_runs", "work_item_driver_events", "audit_log"]) await admin.query(`UPDATE ${table} SET created_at = created_at - $2::interval WHERE account_id = $1`, [A.accountId, interval]);
      } finally {
        await admin.query("SET session_replication_role = DEFAULT");
      }
    };

    it("claimed for a start that never ran is started once more after a while, and no third time", async () => {
      await dial("ask", 1);
      const { d, gated } = await ready(true);
      await wake(gated);
      await dial("act", 2);
      expect(await sweep(d)).toEqual({ started: 1, waiting: 0 });
      // No run follows: the next pass leaves a young claim alone and asks to be made again.
      expect(await sweep(d)).toEqual({ started: 0, waiting: 1 });
      expect(d.started).toHaveLength(1);
      await age("31 minutes");
      expect(await sweep(d)).toEqual({ started: 1, waiting: 0 });
      await age("31 minutes");
      expect(await sweep(d)).toEqual({ started: 0, waiting: 0 });
      expect(d.started).toHaveLength(2);
    });

    it("that cannot be decided stops asking for a pass after a day, and still starts when a pass can decide it", async () => {
      await dial("ask", 1);
      const { d, gated } = await ready(true);
      await wake(gated);
      await dial("act", 2);
      const ops = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
      try {
        const unreadable = () => restartHeldRestacks({ runnerPool: writerPool, platformOpsPool: ops, ports: { ...deps().fixHeads!, holdsParent: async () => Promise.reject(new Error("unreadable")) }, wake: d });
        expect(await unreadable()).toEqual({ started: 0, waiting: 1 });
        await age("2 days");
        expect(await unreadable()).toEqual({ started: 0, waiting: 0 });
      } finally {
        await ops.end();
      }
      expect(await sweep(d)).toEqual({ started: 1, waiting: 0 });
    });

    it("that throws does not stop the account's others", async () => {
      const { d, s } = await heldAndFree();
      const other = randomUUID();
      const cols = async (table: string) => (await admin.query<{ c: string }>("SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) AS c FROM information_schema.columns WHERE table_name = $1 AND is_generated = 'NEVER'", [table])).rows[0]!.c;
      const [item, push] = [await cols("work_items"), await cols("plane_pushes")];
      await admin.query("SET session_replication_role = replica");
      try {
        await admin.query(`INSERT INTO work_items (${item}) SELECT ${item} FROM (SELECT (jsonb_populate_record(w, jsonb_build_object('id', $2::text, 'planned_pr_key', 'b'))).* FROM work_items w WHERE w.id = $1) x`, [A.workItemId, other]);
        await admin.query(`INSERT INTO plane_pushes (${push}) SELECT ${push} FROM (SELECT (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid(), 'work_item_id', $2::text))).* FROM plane_pushes p WHERE p.work_item_id = $1) x`, [A.workItemId, other]);
      } finally {
        await admin.query("SET session_replication_role = DEFAULT");
      }
      const its = await run({ item: other });
      await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'plane.restack_held', '{}')", [A.accountId, its]);
      expect(s.piece).not.toBe(its);
      let asked = 0;
      const first = { ...d, approval: async (...a: Parameters<RestackWakeDeps["approval"]>) => { if (asked++ === 0) throw new Error("unreadable"); return d.approval(...a); } };
      expect(await sweep(first)).toEqual({ started: 1, waiting: 1 });
      expect(d.started).toHaveLength(1);
    });

    it("starts at once when a person presses, whatever the dial says", async () => {
      await dial("ask", 1);
      const { d } = await ready(true);
      expect(await wakeRestack(writerPool, deps().fixHeads, d, who(), true)).toBe(true);
      expect(d.started).toEqual([A.workItemId]);
    });
  });

  it("a wait check that cannot be read counts as waiting", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    const ports = { ...deps().fixHeads!, holdsParent: async () => Promise.reject(new Error("holds_parent_unreadable")) };
    expect(await restackState(writerPool, ports, who(), repo())).toBe("waiting");
  });

  it("after a committed restack, main moving again is taken in by the next round's ordinary merge: no second restack is planned, and the piece publishes", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    const before = rev(priv, BRANCH);
    const made = agentRestacks();
    land({ [GEN]: gen("PARENT, corrected in review").replace("five", "five, by someone else") });
    const second = await restackRun(made.parentHead, s.piece, before);
    // Refused because main moved; the last of the three pushes is a person's.
    expect((await settle(second)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    expect(await restackState(writerPool, deps().fixHeads, who(), repo())).toBeNull();
    // The round a person asks for merges main the ordinary way, and its end publishes.
    resolve(BRANCH, fileAt(priv, BRANCH, GEN).replace("five", "five, by someone else"));
    const asked = await run({ parent: second, head: rev(priv, BRANCH) });
    expect((await settle(asked)).publish).toMatchObject({ kind: "published", state: "pr_opened" });
    expect(fileAt(pub, await publicBranch(), GEN)).toContain("five, by someone else");
  });

  it("a restack commit that edits a file only the default branch changed is refused by the publish of the linked run", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM") });
    land({ [GEN]: PARENT_FIXED, "src/other.txt": "theirs\n" });
    s.merged();
    await settle(s.piece);
    const made = agentRestacks();
    const work = mkdtempSync(path.join(root, "bad-"));
    git(root, "clone", "-q", priv, work);
    git(work, "checkout", "-q", "-B", BRANCH, `origin/${BRANCH}`);
    writeFileSync(path.join(work, "src/other.txt"), "smuggled\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "--amend", "--no-edit");
    git(work, "push", "-q", "-f", "origin", BRANCH);
    rmSync(work, { recursive: true, force: true });
    const second = await restackRun(made.parentHead, s.piece);
    expect((await settle(second)).publish).toMatchObject({ kind: "refused", code: "merge_in_change" });
  });

  it("a restack run with no link to the run before it publishes nothing", async () => {
    const s = await correctedParent();
    await settle(s.piece);
    const made = agentRestacks();
    const pushed = publishes.length;
    const lone = await restackRun(made.parentHead, undefined);
    expect((await settle(lone)).publish).toMatchObject({ kind: "refused", code: "bad_input" });
    expect(publishes).toHaveLength(pushed);
  });

  it("pieces that cannot be started do not fill the ten the default branch's push looks at", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM") });
    land({ [GEN]: PARENT_FIXED });
    await settle(s.piece);
    s.merged();
    // Every column the database does not generate itself, so the copies are whole rows.
    const cols = async (table: string) => (await admin.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_name = $1 AND is_generated = 'NEVER' ORDER BY ordinal_position", [table])).rows.map((r) => `"${r.c}"`).join(", ");
    const [item, push] = [await cols("work_items"), await cols("plane_pushes")];
    for (let n = 0; n < 10; n++) {
      const id = `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`;
      await admin.query(`INSERT INTO work_items (${item}) SELECT ${item} FROM (SELECT (jsonb_populate_record(w, jsonb_build_object('id', $2::text, 'github_number', 900 + $3::int))).* FROM work_items w WHERE w.id = $1) x`, [A.workItemId, id, n]);
      await admin.query(`INSERT INTO plane_pushes (${push}) SELECT ${push} FROM (SELECT (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid(), 'work_item_id', $2::text, 'managed_by_person_at', now()))).* FROM plane_pushes p WHERE p.work_item_id = $1) x`, [A.workItemId, id]);
    }
    expect(await wake(wakeDeps())).toBe(1);
  });

  it("a push that does not stand refused for something a restack cures plans no restack and holds nothing", async () => {
    await correctedParent();
    expect(await restackState(writerPool, deps().fixHeads, who(), repo())).toBeNull();
  });

  const lines = (five: string, extra: string): string => ["one", "2", "3", "4", five, "6", "7", "8", ...(extra === "" ? [] : [extra]), "end"].join("\n") + "\n";
  it.each(["failed", "succeeded", "cancelled", "refused_spend"])("a round that pushed its restack commit and ended %s is the piece's one restack: a line the review dropped and that landed later on its own is kept", async (status) => {
    land({ "src/s.txt": lines("5", "") });
    const s = await stackedOnParent({ "src/s.txt": lines("5", "LINE") }, { "src/s.txt": lines("5", "LINE").replace("one", "one by the piece") });
    land({ "src/s.txt": lines("5 parent", "") });
    s.merged();
    expect((await settle(s.piece)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
    const before = rev(priv, BRANCH);
    const made = agentRestacks();
    const round = await restackRun(made.parentHead, s.piece, before);
    await admin.query("UPDATE agent_runs SET status = $2 WHERE id = $1", [round, status]);
    land({ "src/s.txt": lines("5 parent", "LINE") });
    expect(await restackState(writerPool, deps().fixHeads, who(), repo())).toBeNull();
    expect(await wake(wakeDeps())).toBe(0);
    // Made anyway, a second one stops in the shell block and nothing is committed.
    const head = rev(priv, BRANCH);
    expect(() => agentRestacks()).toThrow(/Command failed/);
    expect(rev(priv, BRANCH)).toBe(head);
  });

  it("a succeeded round that made no commit leaves the restack due, and the push of main wakes it", async () => {
    const s = await stackedOnParent({ [GEN]: gen("PARENT") }, { [GEN]: gen("PARENT", "ITEM") });
    land({ [GEN]: PARENT_FIXED });
    await settle(s.piece);
    s.merged();
    await restackRun(rev(priv, PARENT_BRANCH), s.piece);
    expect(await restackState(writerPool, deps().fixHeads, who(), repo())).toEqual({ parentHead: rev(priv, PARENT_BRANCH) });
    expect(await wake(wakeDeps())).toBe(1);
  });

  describe("retried with nobody pressing, once a main branch moved on", () => {
    /** The account's own row for the paired public repository: the two mains are compared through it. */
    const publicRepoRow = () => admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) SELECT $1, account_id, installation_id, gh_repo_id + 1, product, 'acme', 'widgets-public' FROM repos WHERE id = $2", [randomUUID(), A.repoId]);
    const wake = (item = A.workItemId, over: Partial<PlanePublishDeps> = {}) => worker(over).autoRetryPublish({ accountId: A.accountId, workItemId: item });
    const items = () => refusedPublishItems(writerPool, { accountId: A.accountId, repoId: A.repoId });
    const change = { [GEN]: gen("one", "OTHER") };
    /** A finished build refused because the public main moved and the private main does not have the change yet. */
    async function refused(): Promise<void> {
      await publicRepoRow();
      const build = await built();
      land(change, true);
      expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
      expect(await attempts()).toEqual(["push:base_diverged"]);
      publishes = [];
    }
    const caughtUp = () => commit(priv, "main", change);
    /** The public change as an owner sees it: the card's sentence and buttons. */
    const card = () => withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId, await readOperatorFacts(c, A.workItemId, "owner")))!);
    const PROMISE = /tries once more by itself/;

    /** A published item whose fix round's update was refused because the public main moved, the private main not having the change yet. */
    async function refusedUpdate(): Promise<void> {
      await publicRepoRow();
      const round = await fixRoundReady();
      land(change, true);
      expect((await settle(round)).publish).toMatchObject({ kind: "refused" });
      expect(await attempts()).toEqual(["push:pr_opened", "fix_round:base_diverged"]);
      publishes = [];
    }
    const asked: string[] = [];
    const askGate: PlanePublishDeps["askGate"] = async (i) => void asked.push(i.publicHead);
    const wakes = async () => (await admin.query("SELECT count(*)::int AS n FROM run_events WHERE account_id = $1 AND kind = 'plane.update_wake'", [A.accountId])).rows[0].n as number;
    beforeEach(() => void (asked.length = 0));

    describe("with a person's Request changes that no fix run has done", () => {
      // A person's note needs a published Spec to fix against.
      beforeEach(async () => void (await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [A.accountId, A.workItemId])));
      /** The person's own press. */
      const requestChange = () => requestChanges({ pool: appPool, principal: { accountId: A.accountId, userId: A.userId, role: "owner" } }, A.workItemId, "Say it another way.");

      it("a refused update is not sent once the mains agree", async () => {
        await refusedUpdate();
        const branch = await publicBranch();
        const before = rev(pub, branch);
        await requestChange();
        caughtUp();
        expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "skipped" });
        expect({ attempts: await attempts(), head: rev(pub, branch), asked }).toEqual({ attempts: ["push:pr_opened", "fix_round:base_diverged"], head: before, asked: [] });
      });

      it("a note made while that send is being prepared still stops it", async () => {
        await refusedUpdate();
        caughtUp();
        let pressed = 0;
        // The live pull request is read after the send's last look at the note, so what stops it is the check made where its run is created.
        const hosted = { ...deps().hosted, pullRequestState: async () => (++pressed === 1 && (await requestChange()), "open" as const) };
        expect(await wake(A.workItemId, { hosted, askGate })).toMatchObject({ kind: "skipped" });
        expect({ pressed, attempts: (await attempts()).length }).toEqual({ pressed: 1, attempts: 2 });
      });

      it("a note made while a person's press is being prepared stops that press", async () => {
        await refusedUpdate();
        caughtUp();
        const commit = (await card()).retry_commit;
        const before = (await attempts()).length;
        const pressedAt = (await admin.query<{ at: string }>("SELECT to_jsonb(now()) #>> '{}' AS at")).rows[0]!.at;
        let asked = 0;
        const hosted = { ...deps().hosted, pullRequestState: async () => (++asked === 1 && (await requestChange()), "open" as const) };
        const result = await createPlanePublish({ ...deps(), hosted }).retryPublish({ accountId: A.accountId, workItemId: A.workItemId, commit, pressedAt });
        expect(result).toMatchObject({ kind: "skipped" });
        expect({ asked, attempts: (await attempts()).length }).toEqual({ asked: 1, attempts: before });
      });

      it("a first publish the scan refused, held and then freed: the card names the refusal and the press sends the changed branch", async () => {
        await publicRepoRow();
        // A made-up value of a key's form, put together from parts: the real scan refuses it.
        const key = ["Zq7", "w".repeat(29), "K".repeat(29), "4mT"].join("");
        const base = rev(priv, "main");
        commit(priv, BRANCH, { [GEN]: gen("ITEM"), "src/feature.txt": `token = "${key}"\n` }, "main");
        const build = await run({ head: base, marker: 5 });
        await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
        expect((await settle(build)).publish).toMatchObject({ code: "scan_refused" });
        const round = await fixRun("succeeded", { "src/feature.txt": "feature\n" }, false);
        // The note lands before the run's publish.
        await requestChange();
        expect((await settle(round)).publish).toMatchObject({ kind: "skipped" });
        await withdraw();
        expect((await card()).sentence).toContain("Refused: the scan found");
        await pressSends("published");
      });

      it("a press made after the branch moved says there is a new version", async () => {
        const round = await fixRoundReady();
        await publicRepoRow();
        await requestChange();
        await settle(round);
        await fixRun("failed");
        const old = (await card()).retry_commit;
        commit(priv, BRANCH, { "src/later.txt": "later\n" });
        await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId, commit: old });
        expect((await card()).sentence).toContain(`The branch has changed since; this is the new version: ${rev(priv, BRANCH).slice(0, 7)}.`);
      });

      it.each(["discussing", "needs_human"])("a held send is not made by itself once the item is %s", async (stage) => {
        const round = await fixRoundReady();
        await publicRepoRow();
        await requestChange();
        await settle(round);
        await admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [A.workItemId, stage]);
        await withdraw();
        const before = await sent();
        expect(await items()).toEqual([]);
        expect(await wake(A.workItemId, { askGate })).not.toMatchObject({ kind: "updated" });
        expect(await sent()).toEqual(before);
      });

      /** The fix run that takes the note: it starts from the private branch as it stands, commits `files` where given, and ends as `status`. */
      async function fixRun(status: "succeeded" | "failed" | "cancelled", files?: Record<string, string>, update = true): Promise<string> {
        const from = rev(priv, BRANCH);
        const base = rev(priv, "main");
        if (files) commit(priv, BRANCH, files);
        const id = await run(update ? { base: { sha: base, branch: BRANCH } } : {});
        await admin.query("UPDATE agent_runs SET status = $1 WHERE id = $2", [status, id]);
        await withTenant(writerPool, A.accountId, async (c) => {
          await recordDriverEvent(c, A.accountId, { workItemId: A.workItemId, kind: "fix_round_started", runId: id, headSha: from, dedupeKey: `fix:${id}`, round: 1 });
          const { rows } = await c.query("SELECT id FROM work_item_corrections WHERE work_item_id = $1 AND kind = 'run_note' AND status = 'accepted'", [A.workItemId]);
          for (const note of rows) await markCorrectionApplied(c, { id: note.id as string, runId: id });
        });
        return id;
      }
      const withdraw = async () => {
        const { id } = (await admin.query("SELECT id FROM work_item_corrections WHERE work_item_id = $1 AND status = 'accepted'", [A.workItemId])).rows[0];
        await decideCorrection({ pool: appPool, principal: { accountId: A.accountId, userId: A.userId } }, { id: id as string, to: "superseded", via: "workspace" });
      };
      const press = async () => worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId, commit: (await card()).retry_commit });
      /** What stands in the public repository, and the sends counted for it. */
      const sent = async () => ({ head: rev(pub, await publicBranch()), attempts: (await attempts()).length });

      it.each(["failed", "cancelled"] as const)("a refused update stays held when the run that took the note %s, the card says why, and the person's press sends it", async (status) => {
        await refusedUpdate();
        const before = await sent();
        await requestChange();
        await fixRun(status);
        caughtUp();
        expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "skipped" });
        expect(await sent()).toEqual(before);
        const shown = await card();
        expect(shown.sentence).toBe("Nothing is sent by itself: you asked for changes, and the run that took your note did not finish its work. Press Try the push again to send the version as it is, or press Request changes for another round. The commit to push is " + rev(priv, BRANCH).slice(0, 7) + ".");
        expect(shown.actions).toContain("retry_push");
        expect(await press()).toMatchObject({ kind: "updated" });
      });

      it("a refused first publish stays held when the run that took the note failed", async () => {
        await refused();
        await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
        await requestChange();
        await fixRun("failed", undefined, false);
        caughtUp();
        expect(await wake()).toMatchObject({ kind: "skipped" });
        expect(await attempts()).toEqual(["push:base_diverged"]);
        expect((await card()).sentence).toContain("did not finish its work");
      });

      // A send is held and no note waits any more: the card offers the press, names the commit, and the press sends. Each of these had no way on.
      const WAY = (commit: string) => `Press Try the push again to send the version as it is, or press Request changes for another round. The commit to push is ${commit.slice(0, 7)}.`;
      async function pressSends(kind: "updated" | "published" = "updated"): Promise<void> {
        const shown = await card();
        expect(shown.actions).toContain("retry_push");
        expect(shown.retry_commit).toBe(rev(priv, BRANCH));
        expect(JSON.stringify(await press())).toContain(`"kind":"${kind}"`);
        expect((await card()).sentence).not.toMatch(/Nothing|has not been sent/);
        expect((await card()).actions).not.toContain("retry_push");
      }

      it("a refused update, then a run that changed nothing: the press sends", async () => {
        await refusedUpdate();
        await requestChange();
        caughtUp();
        const round = await fixRun("succeeded");
        expect((await settle(round)).publish).toMatchObject({ kind: "skipped" });
        expect((await card()).sentence).toContain(WAY(rev(priv, BRANCH)));
        await pressSends();
      });

      it.each(["succeeded", "failed"] as const)("an update held and never sent, then a run that %s without a change: the press sends", async (status) => {
        const round = await fixRoundReady();
        await publicRepoRow();
        await requestChange();
        expect((await settle(round)).publish).toMatchObject({ kind: "skipped" });
        const next = await fixRun(status);
        if (status === "succeeded") expect((await settle(next)).publish).toMatchObject({ kind: "skipped" });
        expect((await card()).sentence).toContain(WAY(rev(priv, BRANCH)));
        await pressSends();
      });

      it("with every fix round used, only the press is named", async () => {
        const round = await fixRoundReady();
        await publicRepoRow();
        await requestChange();
        await settle(round);
        await fixRun("failed");
        for (let i = 0; i < loadPlanData().caps.maxFixRounds; i++) await withTenant(writerPool, A.accountId, (c) => recordDriverEvent(c, A.accountId, { workItemId: A.workItemId, kind: "fix_round_started", dedupeKey: `used:${i}` }));
        expect((await card()).sentence).not.toContain("Request changes for another round");
        await pressSends();
      });

      it("a first publish held and never sent, then a failed run: the press sends", async () => {
        await publicRepoRow();
        const build = await built();
        await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
        await requestChange();
        expect((await settle(build)).publish).toMatchObject({ kind: "skipped" });
        await fixRun("failed", undefined, false);
        await pressSends("published");
      });

      it("held sends older than a free one do not use up the limit of the list", async () => {
        const round = await fixRoundReady();
        await publicRepoRow();
        await requestChange();
        await settle(round);
        // A newer item whose held send nothing holds: a copy of this one, with no note.
        const other = randomUUID();
        const { rows } = await admin.query<{ c: string }>("SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) AS c FROM information_schema.columns WHERE table_name = 'work_items' AND is_generated = 'NEVER'");
        await admin.query(`INSERT INTO work_items (${rows[0]!.c}) SELECT ${rows[0]!.c} FROM (SELECT (jsonb_populate_record(w, jsonb_build_object('id', $2::text, 'github_number', 900, 'created_at', now() + interval '1 day'))).* FROM work_items w WHERE w.id = $1) x`, [A.workItemId, other]);
        const its = await run({ item: other });
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'plane.send_held', '{}')", [A.accountId, its]);
        // And one between them whose held version was turned down: nothing will send that by itself.
        const down = randomUUID();
        await admin.query(`INSERT INTO work_items (${rows[0]!.c}) SELECT ${rows[0]!.c} FROM (SELECT (jsonb_populate_record(w, jsonb_build_object('id', $2::text, 'github_number', 901, 'created_at', now() + interval '1 hour'))).* FROM work_items w WHERE w.id = $1) x`, [A.workItemId, down]);
        const turned = await run({ item: down });
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'plane.send_held', '{\"why\":\"turned_down\"}')", [A.accountId, turned]);
        const listed = (limit: number) => withTenant(writerPool, A.accountId, (c) => readHeldSends(c, A.accountId, {}, { limit }));
        expect((await listed(1)).map((r) => r.id)).toEqual([other]);
        expect((await listed(10)).map((r) => r.id)).toEqual([other]);
      });

      it("a held send is still taken up when the note is withdrawn more than a week later", async () => {
        const round = await fixRoundReady();
        await publicRepoRow();
        await requestChange();
        await settle(round);
        await admin.query("UPDATE run_events SET created_at = now() - interval '8 days' WHERE run_id = $1 AND kind = 'plane.send_held'", [round]);
        await withdraw();
        expect(await items()).toEqual([A.workItemId]);
        expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "updated" });
      });

      it("a fix run that succeeded without a new commit sends nothing, the card says so, and another round is the way on", async () => {
        await fixRoundReady();
        await publicRepoRow();
        const before = await sent();
        await requestChange();
        const round = await fixRun("succeeded");
        expect((await settle(round)).publish).toMatchObject({ kind: "skipped" });
        expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "skipped" });
        expect(await sent()).toEqual(before);
        expect((await card()).sentence).toContain("Nothing was sent: the run that took your note changed nothing, so this is still the version you asked to change.");
        await requestChange();
        const again = await fixRun("succeeded", { "src/feature.txt": "feature, answered\n" });
        expect((await settle(again)).publish).toMatchObject({ kind: "updated" });
        expect((await card()).sentence).not.toContain("Nothing was sent");
      });

      it("a press made before the note and carried out after it sends nothing; one made after it sends", async () => {
        await refusedUpdate();
        const before = await sent();
        const commit = (await card()).retry_commit;
        // Past the helper, which carries no time: the step itself, as the job calls it.
        const press = (pressedAt: string) => createPlanePublish(deps()).retryPublish({ accountId: A.accountId, workItemId: A.workItemId, commit, pressedAt });
        const early = new Date(Date.now() - 60_000).toISOString();
        await requestChange();
        caughtUp();
        expect(await press(early)).toMatchObject({ kind: "skipped" });
        expect(await sent()).toEqual(before);
        expect((await card()).sentence).toBe("Nothing is sent by itself while your Request changes waits for a fix run.");
        expect(await press(new Date(Date.now() + 60_000).toISOString())).toMatchObject({ kind: "updated" });
      });

      // The two sides of the item's lock, each held first. Creating a send's run locks the work item's row, so the shared lock has to be got before that.
      it("while a note's press holds the item's lock, a send holds nothing of the item it waits for", async () => {
        await refusedUpdate();
        caughtUp();
        const holder = await adminPool.connect();
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`merge_decision:${A.accountId}:${A.workItemId}`]);
          const send = wake(A.workItemId, { askGate });
          await expect.poll(async () => (await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n, { timeout: 20_000, interval: 20 }).toBeGreaterThan(0);
          // What the press goes on to lock, after the shared lock it holds.
          await holder.query("SELECT 1 FROM work_items WHERE id = $1 FOR UPDATE NOWAIT", [A.workItemId]);
          await holder.query("COMMIT");
          expect(await send).toMatchObject({ kind: "updated" });
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
      });

      it("while a send holds the item's lock, a note's press waits for it and neither is lost to a deadlock", async () => {
        await refusedUpdate();
        caughtUp();
        const holder = await adminPool.connect();
        try {
          await holder.query("BEGIN");
          // Stops the send after it has the shared lock and has created its run, before it commits.
          await holder.query("SELECT 1 FROM plane_pushes WHERE work_item_id = $1 FOR UPDATE", [A.workItemId]);
          const send = wake(A.workItemId, { askGate });
          const waiting = async (kind: string) => (await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = $1 AND NOT granted", [kind])).rows[0].n as number;
          await expect.poll(() => waiting("transactionid"), { timeout: 20_000, interval: 20 }).toBeGreaterThan(0);
          const note = requestChange().then(
            () => "stored",
            (err: { code?: string }) => err.code ?? "refused",
          );
          await expect.poll(() => waiting("advisory"), { timeout: 20_000, interval: 20 }).toBeGreaterThan(0);
          await holder.query("COMMIT");
          expect(await send).toMatchObject({ kind: "updated" });
          expect(await note).not.toBe("40P01");
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
      });

      it("the update of a finished fix run waits while a note waits, and goes out without a press once the note is withdrawn", async () => {
        const round = await fixRoundReady();
        await publicRepoRow();
        const before = await sent();
        await requestChange();
        expect((await settle(round)).publish).toMatchObject({ kind: "skipped" });
        expect(await sent()).toEqual(before);
        expect((await card()).sentence).toBe("Nothing is sent by itself while your Request changes waits for a fix run.");
        expect(await items()).toEqual([]);
        await withdraw();
        expect(await items()).toEqual([A.workItemId]);
        expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "updated" });
        expect(asked).toEqual([rev(pub, await publicBranch())]);
        expect(await items()).toEqual([]);
      });

      it("a first publish held the same way goes out once the note is withdrawn", async () => {
        await publicRepoRow();
        const build = await built();
        await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
        await requestChange();
        expect((await settle(build)).publish).toMatchObject({ kind: "skipped" });
        expect(await attempts()).toEqual([]);
        await withdraw();
        expect(await items()).toEqual([A.workItemId]);
        expect(await wake()).toMatchObject({ kind: "published", state: "pr_opened" });
      });

      it("two notes in a row: only a version made after the second one goes out", async () => {
        await fixRoundReady();
        await publicRepoRow();
        const before = await sent();
        await requestChange();
        const first = await fixRun("succeeded", { "src/feature.txt": "feature, first answer\n" });
        await requestChange();
        expect((await settle(first)).publish).toMatchObject({ kind: "skipped" });
        await fixRun("failed");
        expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "skipped" });
        expect(await sent()).toEqual(before);
        const third = await fixRun("succeeded", { "src/feature.txt": "feature, second answer\n" });
        expect((await settle(third)).publish).toMatchObject({ kind: "updated" });
        expect(git(pub, "show", `${await publicBranch()}:src/feature.txt`)).toBe("feature, second answer");
      });

      it("a first publish refused for a moved main is not sent either", async () => {
        await refused();
        await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
        await admin.query(
          `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
           VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
          [randomUUID(), A.accountId, A.workItemId, `session:${A.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: A.workItemId, advance: "started" })],
        );
        await requestChange();
        caughtUp();
        expect(await wake()).toMatchObject({ kind: "skipped" });
        expect(await attempts()).toEqual(["push:base_diverged"]);
      });
    });

    it("a refused update of an open pull request: nothing until the private main has the change, then the wake sends it and asks the merge check once", async () => {
      await refusedUpdate();
      const branch = await publicBranch();
      const before = rev(pub, branch);
      const reviewed = rev(priv, BRANCH);
      expect((await card()).sentence).toContain("has not reached the public pull request");
      expect((await card()).actions).toContain("retry_push");
      expect(await items()).toEqual([A.workItemId]);
      expect(await wake(A.workItemId, { askGate })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect({ attempts: (await attempts()).length, wakes: await wakes(), asked, branch: rev(priv, BRANCH) }).toEqual({ attempts: 2, wakes: 0, asked: [], branch: reviewed });
      caughtUp();
      expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "updated" });
      expect(fileAt(pub, branch, GEN)).toBe(gen("ITEM", "OTHER"));
      expect(fileAt(pub, branch, "src/feature.txt")).toBe("feature, fixed\n");
      expect(rev(pub, branch)).not.toBe(before);
      expect(asked).toEqual([rev(pub, branch)]);
      // The private head is the platform's own merge of the main branch on the reviewed commit, which is what the merge-only rule reads.
      expect(git(priv, "log", "-1", "--format=%P", BRANCH).split(" ")).toEqual([reviewed, rev(priv, "main")]);
      expect(await wakes()).toBe(1);
      expect(await items()).toEqual([]);
      expect((await card()).actions).not.toContain("retry_push");
    });

    const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;

    it("on a real item: refused, parked, woken, sent, back at PR open, and the real gate ask starts the review of the moved head", async () => {
      await publicRepoRow();
      const round = await fixRoundReady();
      await admin.query("UPDATE work_items SET stage = 'changes_requested' WHERE id = $1", [A.workItemId]);
      await admin.query(
        `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
         VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
        [randomUUID(), A.accountId, A.workItemId, `session:${A.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: A.workItemId, advance: "started" })],
      );
      land(change, true);
      expect((await settle(round)).publish).toMatchObject({ kind: "refused" });
      expect(await stageOf()).toBe("needs_human");
      publishes = [];
      caughtUp();
      const started: string[] = [];
      const realAsk: PlanePublishDeps["askGate"] = async (i) => void (await reaskMergeGate(writerPool, { startAdvance: async (args) => void started.push(args.workItemId), log: () => undefined }, { accountId: i.accountId, workItemId: i.workItemId, publishedHead: i.publicHead }));
      expect(await wake(A.workItemId, { askGate: realAsk })).toMatchObject({ kind: "updated" });
      expect(await stageOf()).toBe("pr_opened");
      expect(started).toEqual([A.workItemId]);
    });

    // The private main stays behind longer than the item's review takes (the sync watcher is down): the reviewers finish, the merge check says the public pull request
    // is not open, and only then can the first publish go through. Nothing but the platform can ask about the item again.
    describe("a first publish that goes through after the review has ended", () => {
      const started: string[] = [];
      const deps = () => ({ startAdvance: async (args: { workItemId: string }) => void started.push(args.workItemId), log: () => undefined });
      const realAsk: PlanePublishDeps["askGate"] = async (i) => void (await reaskMergeGate(writerPool, deps(), { accountId: i.accountId, workItemId: i.workItemId, publishedHead: i.publicHead, opened: i.opened }));
      beforeEach(() => void (started.length = 0));

      async function reviewedWhileRefused(gate = true): Promise<string> {
        await refused();
        await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
        await admin.query(
          `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
           VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 hour', $6::jsonb)`,
          [randomUUID(), A.accountId, A.workItemId, `session:${A.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: A.workItemId, advance: "started" })],
        );
        const reviewed = rev(priv, BRANCH);
        if (gate) await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', ARRAY['public_pr_not_open'], $3, $4)", [A.accountId, A.workItemId, reviewed, randomUUID()]);
        caughtUp();
        return reviewed;
      }

      it("asks about the item once, which starts the look at the new head", async () => {
        const reviewed = await reviewedWhileRefused();
        expect(await wake(A.workItemId, { askGate: realAsk })).toMatchObject({ kind: "published", state: "pr_opened" });
        // The head moved: the platform's own merge of main on the reviewed commit.
        expect(git(priv, "log", "-1", "--format=%P", BRANCH).split(" ")).toEqual([reviewed, rev(priv, "main")]);
        expect(started).toEqual([A.workItemId]);
      });

      it("while the review still runs (no answer of the merge check yet) nothing is started beside it", async () => {
        await reviewedWhileRefused(false);
        expect(await wake(A.workItemId, { askGate: realAsk })).toMatchObject({ kind: "published" });
        expect(started).toEqual([]);
      });

      it("a person's press asks too, whatever refused the first publish", async () => {
        await reviewedWhileRefused();
        expect(await worker({ askGate: realAsk }).retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "published" });
        expect(started).toEqual([A.workItemId]);
      });

      it("the ask failed: a finished check of the public pull request still gets the item looked at", async () => {
        await reviewedWhileRefused();
        expect(await wake(A.workItemId, { askGate: async () => { throw new Error("GitHub is not reachable"); } })).toMatchObject({ kind: "published" });
        expect(started).toEqual([]);
        expect(await reaskMergeGate(writerPool, deps(), { accountId: A.accountId, workItemId: A.workItemId, checkRunId: "1" })).toEqual({ started: true });
      });
    });

    it("an item that something else stopped since stays where it is when the refused update is sent", async () => {
      await publicRepoRow();
      const round = await fixRoundReady();
      await admin.query("UPDATE work_items SET stage = 'changes_requested' WHERE id = $1", [A.workItemId]);
      land(change, true);
      await settle(round);
      // Another stop, and then a publish stop again on top of it: the newest one does not cover the one between.
      for (const code of ["ci_wait_timeout", "republish_failed"]) {
        await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'escalated', $3, $4)", [A.accountId, A.workItemId, code, randomUUID()]);
      }
      caughtUp();
      expect(await wake(A.workItemId)).toMatchObject({ kind: "updated" });
      expect(await stageOf()).toBe("needs_human");
    });

    it("a stop committed while the move waits for the item's lock is seen", async () => {
      await publicRepoRow();
      const round = await fixRoundReady();
      await admin.query("UPDATE work_items SET stage = 'changes_requested' WHERE id = $1", [A.workItemId]);
      land(change, true);
      await settle(round);
      expect(await stageOf()).toBe("needs_human");
      let moved: Promise<boolean> | undefined;
      await withTenant(writerPool, A.accountId, async (holder) => {
        await holder.query("SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 FOR UPDATE", [A.accountId, A.workItemId]);
        moved = withTenant(writerPool, A.accountId, (c) => resumeAfterRefusedUpdate(c, A.accountId, A.workItemId, randomUUID()));
        await new Promise((resolve) => setTimeout(resolve, 500));
        await holder.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'escalated', 'ci_wait_timeout', $3)", [A.accountId, A.workItemId, randomUUID()]);
      });
      expect(await moved).toBe(false);
      expect(await stageOf()).toBe("needs_human");
    });

    it("an automatic try that is cut off, or that cannot read GitHub, keeps the sentence and the button", async () => {
      await refusedUpdate();
      caughtUp();
      const unreadable = { hosted: { ...deps().hosted, pullRequestState: async (): Promise<never> => { throw new Error("502"); } } };
      expect(await wake(A.workItemId, unreadable)).toEqual({ kind: "skipped", why: "busy" });
      expect({ attempts: (await attempts()).length, wakes: await wakes() }).toEqual({ attempts: 2, wakes: 0 });
      beforePublish = () => { throw new Error("sandbox lost"); };
      expect(await wake(A.workItemId)).toMatchObject({ kind: "refused" });
      beforePublish = () => undefined;
      expect(await wakes()).toBe(1);
      expect((await card()).sentence).toContain("has not reached the public pull request");
      expect((await card()).actions).toContain("retry_push");
      expect(await items()).toEqual([A.workItemId]);
      expect(await wake(A.workItemId)).toMatchObject({ kind: "updated" });
    });

    it("a press with nothing new on the default branch says so on the card", async () => {
      await refusedUpdate();
      caughtUp();
      // The public main moves again while the sandbox works: that send is refused, and nothing newer than it is on the default branch.
      beforePublish = () => void land({ [GEN]: gen("one", "AGAIN") }, true);
      expect(await wake(A.workItemId)).toMatchObject({ kind: "refused" });
      beforePublish = () => undefined;
      publishes = [];
      expect(await wake(A.workItemId)).toEqual({ kind: "skipped", why: "not_retryable" });
      expect({ published: publishes.length, wakes: await wakes() }).toEqual({ published: 0, wakes: 1 });
      expect((await card()).sentence).not.toContain("nothing new");
      expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect((await card()).sentence).toContain("has nothing new since the cloud last tried, so nothing was sent");
    });

    it("\"Try the push again\" sends a refused update and asks the merge check", async () => {
      await refusedUpdate();
      caughtUp();
      expect(await worker({ askGate }).retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "updated" });
      expect(asked).toEqual([rev(pub, await publicBranch())]);
      expect(await wakes()).toBe(0);
    });

    it("a wake that is refused again asks nothing and counts; after the third the item waits for a person", async () => {
      await refusedUpdate();
      caughtUp();
      // The public main moves again while the sandbox works.
      beforePublish = () => void land({ [GEN]: gen("one", "AGAIN") }, true);
      expect(await wake(A.workItemId, { askGate })).toMatchObject({ kind: "refused" });
      expect({ asked, wakes: await wakes() }).toEqual({ asked: [], wakes: 1 });
      expect(await items()).toEqual([A.workItemId]);
      const run = (await admin.query("SELECT run_id FROM run_events WHERE account_id = $1 AND kind = 'plane.update_wake'", [A.accountId])).rows[0].run_id as string;
      for (let n = 0; n < 2; n++) await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) SELECT $1, $2, coalesce(max(seq), 0) + 1, 'plane.update_wake', '{}'::jsonb FROM run_events WHERE run_id = $2", [A.accountId, run]);
      commit(priv, "main", { [GEN]: gen("one", "AGAIN") });
      beforePublish = () => undefined;
      publishes = [];
      expect(await wake(A.workItemId, { askGate })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect({ published: publishes.length, asked }).toEqual({ published: 0, asked: [] });
      expect(await items()).toEqual([]);
      expect((await card()).actions).toContain("retry_push");
      expect((await card()).sentence).toContain("The cloud tried three times by itself. Press Try the push again.");
    });

    it("a private push that does not carry the public change costs reads only; the one that does publishes the item", async () => {
      await refused();
      commit(priv, "main", { "docs/ops/notes.md": "unrelated\n" });
      commit(priv, "main", { "src/other.txt": "unrelated\n" });
      const before = rev(priv, BRANCH);
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect({ attempts: await attempts(), branch: rev(priv, BRANCH), published: publishes.length }).toEqual({ attempts: ["push:base_diverged"], branch: before, published: 0 });
      expect(await items()).toEqual([A.workItemId]);
      expect((await card()).sentence).toMatch(PROMISE);
      expect((await card()).actions).toEqual(["retry_push"]);
      caughtUp();
      expect(await wake()).toEqual({ kind: "published", state: "pr_opened", attemptNo: 2 });
      expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM", "OTHER"));
      expect(await items()).toEqual([]);
    });

    it("a refusal for a public tip that moved is retried the same way", async () => {
      await refused();
      // The race itself (the public main moving between the hook's read and its push) is not staged: the recorded code is what the retry reads.
      await admin.query("UPDATE plane_pushes SET code = 'public_tip_moved' WHERE work_item_id = $1", [A.workItemId]);
      expect(await wake()).toMatchObject({ kind: "skipped" });
      caughtUp();
      expect(await wake()).toEqual({ kind: "published", state: "pr_opened", attemptNo: 2 });
    });

    it("only one push is made by itself: a retry refused again is left, and a person's press still has the third", async () => {
      await refused();
      caughtUp();
      beforePublish = () => land({ [GEN]: gen("one", "AGAIN") }, true);
      // While the retry's sandbox is running: the card says so, offers no press, and a press that arrives anyway spends nothing.
      let during: { sentence: string; actions: string[]; pressed: unknown; attempts: string[] } | undefined;
      const port = deps().port;
      const watched = {
        ...port,
        runCommand: async (...args: Parameters<typeof port.runCommand>) => {
          const shown = await card();
          const pressed = await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId });
          during = { sentence: shown.sentence, actions: shown.actions, pressed, attempts: await attempts() };
          return port.runCommand(...args);
        },
      };
      expect(await wake(A.workItemId, { port: watched })).toEqual({ kind: "refused", code: "base_diverged", attemptNo: 2 });
      expect(during!.sentence).toMatch(/being tried again now/);
      expect(during!.actions).toEqual([]);
      expect(during!.pressed).toEqual({ kind: "skipped", why: "busy" });
      expect(during!.attempts).toHaveLength(2);
      const after = await card();
      expect(after.sentence).toMatch(/The cloud tried once more by itself at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC and was refused again\. Press Try the push again/);
      expect(after.sentence).not.toMatch(PROMISE);
      expect(after.actions).toEqual(["retry_push"]);
      commit(priv, "main", { [GEN]: gen("one", "AGAIN") });
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await items()).toEqual([]);
      beforePublish = () => undefined;
      expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "published", state: "pr_opened", attemptNo: 3 });
    });

    it("five pieces waiting on one advance all get through on it, one at a time", async () => {
      await publicRepoRow();
      const lanes = [A.workItemId];
      for (let n = 1; n < 5; n++) {
        const item = randomUUID();
        await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title, stage) VALUES ($1, $2, $3, 'bug', 'internal', $4, 'Another', 'changes_requested')", [item, A.accountId, A.repoId, 50 + n]);
        await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: item, repoId: A.repoId }));
        lanes.push(item);
      }
      const proxies = new Map<string, PublishProxyFake>();
      await proxy.close();
      const builds: string[] = [];
      for (const [n, item] of lanes.entries()) {
        const target = (await planeRow(item)).branch as string;
        proxies.set(target, await startPublishProxy({ root, privateRepo: { owner: "acme", repo: "widgets" }, publishTarget: { codeRepo: "acme/widgets-public", branch: target }, env: cleanEnv() }));
        const base = rev(priv, "main");
        const branch = n === 0 ? BRANCH : `fx/issue-${50 + n}`;
        commit(priv, branch, { [GEN]: gen("one", "nine").replace("four", n === 0 ? "ITEM" : "four"), [`src/lane${n}.txt`]: "lane\n" }, "main");
        builds.push(await run({ item, head: base, marker: 10 + n }));
      }
      proxy = proxies.get((await planeRow()).branch)!;
      beforePublish = () => {
        proxy = proxies.get(publishes.at(-1)!.branch)!;
      };
      land(change, true);
      for (const [n, id] of builds.entries()) {
        // The fake proxy serves one branch at a time, so each lane's own is put in place for its settle.
        proxy = proxies.get((await planeRow(lanes[n])).branch)!;
        if (n > 0) {
          commit(priv, `fx/issue-${50 + n}`, { [GEN]: gen("one", "nine").replace("four", `LANE${n}`) });
          await pushed(id, lanes[n]);
        }
        await settle(id);
      }
      const listed = await items();
      expect(listed.sort()).toEqual([...lanes].sort());
      caughtUp();
      let most = 0;
      let live = 0;
      beforePublish = () => {
        proxy = proxies.get(publishes.at(-1)!.branch)!;
      };
      for (const item of listed) {
        most = Math.max(most, ++live);
        expect(await wake(item)).toMatchObject({ kind: "published", state: "pr_opened" });
        live--;
      }
      expect(most).toBe(1);
      expect(await items()).toEqual([]);
      for (const p of proxies.values()) await p.close();
    });

    /** What must be true of a look that pushed nothing: the refusal as it was, one attempt, nothing sent. */
    const untouched = async () => ({ code: (await planeRow()).code, attempts: await attempts(), published: publishes.length });
    const AS_REFUSED = { code: "base_diverged", attempts: ["push:base_diverged"], published: 0 };
    const published = { kind: "published", state: "pr_opened", attemptNo: 2 };

    it("a read that fails before the push writes nothing, and the next look publishes", async () => {
      await refused();
      caughtUp();
      expect(await wake(A.workItemId, { privateDefaultHead: async () => Promise.reject(new Error("down")) })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await untouched()).toEqual(AS_REFUSED);
      expect(await items()).toEqual([A.workItemId]);
      expect(await wake()).toEqual(published);
    });

    it("a crash after the private branch took main in does not lose the push", async () => {
      await refused();
      caughtUp();
      const before = rev(priv, BRANCH);
      // The merge is made and recorded; the step ends before anything is pushed.
      const dies: Partial<PlanePublishDeps> = { onlyBaseMerges: async () => Promise.reject(new Error("died")) };
      await wake(A.workItemId, dies);
      expect(rev(priv, BRANCH)).not.toBe(before);
      expect(await untouched()).toEqual(AS_REFUSED);
      // A second merge on top of the first is still only the platform's own.
      commit(priv, "main", { "docs/ops/notes.md": "later\n" });
      await wake(A.workItemId, dies);
      expect(await wake()).toEqual(published);
    });

    it("a merge whose answer was lost before it was recorded is not sent by itself", async () => {
      await refused();
      caughtUp();
      const lost: PlanePublishDeps["fixHeads"] = { ...deps().fixHeads!, syncBase: async (i) => {
        const merged = await syncBase(i);
        if (!i.readOnly) throw new Error("died");
        return merged;
      } };
      await wake(A.workItemId, { fixHeads: lost });
      // GitHub lists it as the App's, signed: only our own record can say what is in it.
      expect(appMerges.has(rev(priv, BRANCH))).toBe(true);
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await untouched()).toEqual(AS_REFUSED);
      expect((await card()).actions).toEqual(["retry_push"]);
    });

    it("a person's own merge of main into the branch is not sent", async () => {
      await refused();
      caughtUp();
      const work = mkdtempSync(path.join(root, "p-"));
      git(root, "clone", "-q", priv, work);
      git(work, "checkout", "-q", "-B", BRANCH, `origin/${BRANCH}`);
      git(work, "merge", "-q", "--no-ff", "-m", "Merge branch 'main'", "origin/main");
      git(work, "push", "-q", "origin", BRANCH);
      rmSync(work, { recursive: true, force: true });
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await untouched()).toEqual(AS_REFUSED);
    });

    /** A merge of main into the item's branch that GitHub would list as the App's (made with an App token), with a file of its own slipped in. */
    function appSignedMerge(): string {
      const work = mkdtempSync(path.join(root, "f-"));
      git(root, "clone", "-q", priv, work);
      git(work, "checkout", "-q", "-B", BRANCH, `origin/${BRANCH}`);
      git(work, "merge", "-q", "--no-ff", "--no-commit", "origin/main");
      writeFileSync(path.join(work, "src/added.txt"), "slipped in\n");
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", `Bring ${BRANCH} up to date with main`);
      git(work, "push", "-q", "origin", BRANCH);
      const made = git(work, "rev-parse", "HEAD");
      rmSync(work, { recursive: true, force: true });
      appMerges.add(made);
      return made;
    }
    const fact = (item: string, code: string, sha: string) => withTenant(writerPool, A.accountId, (c) => recordDriverEvent(c, A.accountId, { workItemId: item, kind: "pr_head_pushed", dedupeKey: `${code}:${rev(priv, `${sha}^`)}..${sha}`, code, headSha: sha }));

    it("a head the platform only saw pushed is not one of its merges, however GitHub signs it", async () => {
      await refused();
      caughtUp();
      // What the webhook writes for every push to the branch.
      await fact(A.workItemId, "observed", appSignedMerge());
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await untouched()).toEqual(AS_REFUSED);
    });

    it("a merge recorded for another item proves nothing for this one", async () => {
      await refused();
      caughtUp();
      const other = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'bug', 'internal', 77, 'Other')`, [other, A.accountId, A.repoId]);
      await fact(other, "base_synced", appSignedMerge());
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await untouched()).toEqual(AS_REFUSED);
    });

    it("a branch that moves between the merge and the push is not sent", async () => {
      await refused();
      caughtUp();
      const moving: Partial<PlanePublishDeps> = { networkPolicy: async () => (commit(priv, BRANCH, { "src/added.txt": "by someone\n" }), deps().networkPolicy()) };
      expect(await wake(A.workItemId, moving)).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await untouched()).toEqual(AS_REFUSED);
    });

    it("a commit pushed after the head check and before the merge is not sent", async () => {
      await refused();
      caughtUp();
      const sync = deps().fixHeads!.syncBase!;
      const fixHeads = { ...deps().fixHeads!, syncBase: async (i: Parameters<typeof sync>[0]) => {
        if (!i.readOnly) commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
        return sync(i);
      } };
      expect(await wake(A.workItemId, { fixHeads })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(fileAt(priv, rev(priv, BRANCH), "src/added.txt")).toBe("by someone\n");
      expect(await untouched()).toEqual(AS_REFUSED);
    });

    const press = () => worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId });
    const tipMoved = () => admin.query("UPDATE plane_pushes SET code = 'public_tip_moved' WHERE work_item_id = $1", [A.workItemId]);

    it("Try the push again on a moved public tip merges main first: a conflict pushes nothing and owes the merge round", async () => {
      await refused();
      await tipMoved();
      commit(priv, "main", { [GEN]: gen("OTHER") });
      expect(await press()).toEqual({ kind: "refused", code: "base_diverged", attemptNo: null });
      expect(await untouched()).toEqual(AS_REFUSED);
      expect(await due()).toBe(true);
    });

    it("after that press the card names Request changes, and no longer promises a push", async () => {
      await refused();
      await tipMoved();
      commit(priv, "main", { [GEN]: gen("OTHER") });
      await press();
      const after = await withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId, await readOperatorFacts(c, A.workItemId, "owner")))!);
      expect(after.sentence).toMatch(/Request changes/);
      expect(after.sentence).not.toMatch(/by itself/);
    });

    it("the merge round that press owes is published once its conflict is resolved, as attempt 2", async () => {
      await refused();
      await tipMoved();
      // Both mains now carry the public change (the last line) and a further one (the first), which is what conflicts with the item.
      land({ [GEN]: gen("OTHER", "OTHER") });
      await press();
      resolve(BRANCH, gen("ITEM and OTHER", "OTHER"));
      expect((await settle(await run({ events: [BASE_FIX_ROUND] }))).publish).toEqual({ kind: "published", state: "pr_opened", attemptNo: 2 });
      expect(fileAt(pub, await publicBranch(), GEN)).toBe(gen("ITEM and OTHER", "OTHER"));
    });

    it("a moved public tip with the two mains agreeing again and nothing newer on the branch is sent by itself, once", async () => {
      await refused();
      await tipMoved();
      // The public main takes its change back: the mains agree on what the item touches, and the private main has nothing new to merge.
      commit(pub, "main", { [GEN]: gen("one") });
      const head = rev(priv, BRANCH);
      expect(await wake()).toEqual(published);
      expect(rev(priv, BRANCH)).toBe(head);
      expect(await attempts()).toHaveLength(2);
      expect((await card()).sentence).not.toMatch(PROMISE);
    });

    it("a diverged publish with nothing newer on the branch is still not sent: the same commit would be refused the same way", async () => {
      await refused();
      commit(pub, "main", { [GEN]: gen("one") });
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await attempts()).toHaveLength(1);
    });

    it("Try the push again on a moved public tip still sends when there is nothing newer on main", async () => {
      await refused();
      await tipMoved();
      expect((await press()) as { attemptNo: number }).toMatchObject({ attemptNo: 2 });
      expect(await attempts()).toHaveLength(2);
    });

    const halt = () => admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2 WHERE id = $1", [A.workItemId, randomUUID()]);
    const toRunner = () =>admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [A.repoId]);
    const toVerified = () => admin.query("UPDATE repos SET execution_mode = 'runner_verified' WHERE id = $1", [A.repoId]);
    async function pipelineOff(): Promise<void> {
      const staff = randomUUID();
      await admin.query("INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)", [staff, `${staff}@example.test`]);
      await admin.query("INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'pipeline', 'off', $2, 'test')", [A.accountId, staff]);
    }
    const switched: Array<[string, () => Promise<unknown>]> = [["a repository switched to the person's machine", toRunner], ["a repository switched to a cloud-verified runner", toVerified], ["a pipeline surface that is off", pipelineOff]];
    it.each(switched)("nothing is pushed for %s, found at the start or while the push was being prepared", async (_l, make) => {
      await refused();
      caughtUp();
      expect(await wake(A.workItemId, { networkPolicy: async () => (await make(), deps().networkPolicy()) })).toEqual({ kind: "skipped", why: "busy" });
      expect(await untouched()).toEqual(AS_REFUSED);
      const before = rev(priv, BRANCH);
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect({ ...(await untouched()), branch: rev(priv, BRANCH) }).toEqual({ ...AS_REFUSED, branch: before });
    });

    it("an item stopped while the two main branches were being compared gets no merge into its branch", async () => {
      await refused();
      caughtUp();
      const before = rev(priv, BRANCH);
      const stopping: Partial<PlanePublishDeps> = { mainHoldsChange: async (i) => {
        const held = await deps().mainHoldsChange!(i);
        await halt();
        return held;
      } };
      expect(await wake(A.workItemId, stopping)).toEqual({ kind: "skipped", why: "not_retryable" });
      expect({ ...(await untouched()), branch: rev(priv, BRANCH) }).toEqual({ ...AS_REFUSED, branch: before });
    });

    /** The push row's clock trigger stamps every write; it is off only inside this one transaction. */
    async function eightDaysAgo(): Promise<void> {
      await admin.query("BEGIN");
      await admin.query("ALTER TABLE plane_pushes DISABLE TRIGGER plane_pushes_clock");
      await admin.query(`UPDATE plane_pushes SET updated_at = now() - interval '${WAKE_WINDOW_DAYS + 1} days' WHERE work_item_id = $1`, [A.workItemId]);
      await admin.query("ALTER TABLE plane_pushes ENABLE TRIGGER plane_pushes_clock");
      await admin.query("COMMIT");
    }
    const noPush: Array<[string, () => Promise<unknown>]> = [
      ["closed", () => admin.query("UPDATE work_items SET stage = 'closed' WHERE id = $1", [A.workItemId])],
      ["stopped", halt],
      ["taken over", () => admin.query("UPDATE plane_pushes SET state = 'refused', managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId])],
      ["given a newer Spec", () => admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 99, 'new', encode(sha256(convert_to('new', 'UTF8')), 'hex'), 'agent')", [A.accountId, A.workItemId])],
      ["without its public repository", () => admin.query("DELETE FROM repos WHERE account_id = $1 AND gh_name = 'widgets-public'", [A.accountId])],
      ["older than the window", eightDaysAgo],
      ["switched to the person's machine", toRunner],
      ["behind a pipeline surface that is off", pipelineOff],
    ];
    it.each(noPush)("the card of a piece %s promises no push", async (_l, make) => {
      await refused();
      expect((await card()).sentence).toMatch(PROMISE);
      await make();
      // The surface answer is memoised for half a minute.
      clearSurfaceMemo();
      expect((await card()).sentence).not.toMatch(PROMISE);
    });

    it("the card stops promising once a look found the branch changed", async () => {
      await refused();
      caughtUp();
      commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
      await wake();
      const shown = await card();
      expect(shown.sentence).not.toMatch(PROMISE);
      expect(shown.sentence).toMatch(/The branch has changed since the build/);
    });

    it("where main holds the public change and conflicts with the piece, the card says a press starts the merge round", async () => {
      await publicRepoRow();
      const build = await built();
      const clash = { [GEN]: gen("CLASH") };
      land(clash, true);
      expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
      publishes = [];
      commit(priv, "main", clash);
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await untouched()).toEqual(AS_REFUSED);
      const shown = await card();
      expect(shown.sentence).not.toMatch(PROMISE);
      expect(shown.sentence).toMatch(/conflict.*Press Try the push again.*merges main/);
      expect(shown.actions).toEqual(["retry_push"]);
    });

    const left: Array<[string, () => Promise<unknown>]> = [
      ...stops.slice(0, 2),
      ["a person has taken over", () => admin.query("UPDATE plane_pushes SET state = 'refused', managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId])],
      ["whose Spec changed since the build", () => admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 99, 'new', encode(sha256(convert_to('new', 'UTF8')), 'hex'), 'system')", [A.accountId, A.workItemId])],
      ["whose branch changed since the refusal", async () => commit(priv, BRANCH, { "src/added.txt": "by someone\n" })],
      ["refused for its content", () => admin.query("UPDATE plane_pushes SET code = 'scan_refused' WHERE work_item_id = $1", [A.workItemId])],
      ["refused for a permission", () => admin.query("UPDATE plane_pushes SET code = 'app_not_installed' WHERE work_item_id = $1", [A.workItemId])],
      ["whose public repository cannot be read", () => admin.query("DELETE FROM repos WHERE account_id = $1 AND gh_name = 'widgets-public'", [A.accountId])],
    ];
    it.each(left)("nothing is merged or pushed for a piece %s", async (_l, make) => {
      await refused();
      caughtUp();
      await make();
      const before = rev(priv, BRANCH);
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect({ attempts: await attempts(), branch: rev(priv, BRANCH), published: publishes.length }).toEqual({ attempts: ["push:base_diverged"], branch: before, published: 0 });
    });

    it("waits while another publish of the repository is running", async () => {
      await refused();
      caughtUp();
      await admin.query("INSERT INTO agent_runs (id, account_id, role, runtime, status, execution_mode, dispatch_repo_id) VALUES ($1, $2, 'plane_publish', 'production', 'running', 'sandbox', $3)", [randomUUID(), A.accountId, A.repoId]);
      expect(await wake()).toEqual({ kind: "skipped", why: "busy" });
      expect(await attempts()).toEqual(["push:base_diverged"]);
    });

    it("starts no restack and leaves a stacked piece to the restack and its parent's landing", async () => {
      await publicRepoRow();
      const s = await stackedOnParent({ "src/parent.txt": "parent\n" }, { [GEN]: gen("ITEM") });
      land(change, true);
      expect((await settle(s.piece)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
      caughtUp();
      expect(await items()).toEqual([]);
      expect(await wake()).toEqual({ kind: "skipped", why: "not_retryable" });
    });

    it("the backstop finds the repository of a waiting refusal, and forgets one older than its window", async () => {
      await refused();
      const scan = async () => {
        const once = createRefusedPublishScan({ platformOpsPool: adminPool, runnerPool: writerPool });
        const found: string[] = [];
        for (let i = 0; i < 50; i++) found.push(...(await once()).filter((t) => t.accountId === A.accountId).map((t) => t.repoId));
        return [...new Set(found)];
      };
      expect(await scan()).toEqual([A.repoId]);
      // The row's clock trigger stamps every write; it is off only inside this one transaction, which holds the table meanwhile.
      await admin.query("BEGIN");
      await admin.query("ALTER TABLE plane_pushes DISABLE TRIGGER plane_pushes_clock");
      await admin.query(`UPDATE plane_pushes SET updated_at = now() - interval '${WAKE_WINDOW_DAYS + 1} days' WHERE work_item_id = $1`, [A.workItemId]);
      await admin.query("ALTER TABLE plane_pushes ENABLE TRIGGER plane_pushes_clock");
      await admin.query("COMMIT");
      expect(await items()).toEqual([]);
      expect(await scan()).toEqual([]);
    });
  });

  describe("a push nobody pressed sends only a head the platform can account for", () => {
    const view = async () => withTenant(appPool, A.accountId, async (c) => (await readPublicChange(c, A.accountId, A.workItemId, await readOperatorFacts(c, A.workItemId, "owner")))!);
    const hand = () => commit(priv, BRANCH, { "src/added.txt": "by someone\n" });
    const logged = () => vi.spyOn(console, "info");
    const unproven = (spy: ReturnType<typeof logged>) => spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("plane.publish_unproven")).map((l) => JSON.parse(l) as { reason: string; mode: string });
    const otherItem = async (): Promise<string> => {
      const id = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'bug', 'internal', 77, 'Other')`, [id, A.accountId, A.repoId]);
      return id;
    };
    const forget = () => admin.query("DELETE FROM platform_ref_pushes WHERE account_id = $1", [A.accountId]);

    /** The first publish was held: nothing public, no attempt spent, the card says why, and a person's press sends the branch. */
    async function heldFirst(build: string, code: string, words: string): Promise<void> {
      expect((await settle(build)).publish).toEqual({ kind: "refused", code, attemptNo: null });
      expect(await attempts()).toEqual([]);
      expect(await publicHasBranch()).toBe(false);
      const card = await view();
      expect(card.sentence).toContain(words);
      expect(card.actions).toContain("retry_push");
      expect((await settle(build)).publish).toMatchObject({ kind: "skipped" });
    }

    it("a commit added by hand after the run's push holds the first publish as branch changed, and a press sends it", async () => {
      const build = await built();
      hand();
      const spy = logged();
      await heldFirst(build, "publish_branch_changed", "holds a commit the cloud did not make");
      expect(unproven(spy)).toEqual([{ event: "plane.publish_unproven", work_item_id: A.workItemId, reason: "branch_changed", mode: "enforce" }]);
      spy.mockRestore();
      expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "published" });
    });

    it("a commit added by hand underneath the run's push holds it too", async () => {
      const base = rev(priv, "main");
      commit(priv, BRANCH, { "src/added.txt": "by someone\n" }, "main");
      const below = rev(priv, BRANCH);
      commit(priv, BRANCH, { [GEN]: gen("ITEM") });
      const build = await run({ head: base, marker: 5 });
      await admin.query("UPDATE platform_ref_pushes SET old_sha = $2 WHERE run_id = $1", [build, below]);
      await heldFirst(build, "publish_branch_changed", "holds a commit the cloud did not make");
    });

    it("no record of the run's push holds it as no record", async () => {
      const build = await built();
      await forget();
      await heldFirst(build, "publish_no_record", "no complete record");
    });

    it("a record that arrives late is waited for, and the run publishes by itself", async () => {
      const build = await built();
      await forget();
      const waits: number[] = [];
      const late = worker({ sleep: async (ms) => void (waits.push(ms), waits.length === 2 && (await pushed(build))) });
      expect((await late.settlePairedBuild({ accountId: A.accountId, executorRunId: build })).publish).toMatchObject({ kind: "published" });
      expect(waits).toEqual([1000, 2000]);
    });

    it("another item's run that pushed this branch does not vouch for it here", async () => {
      const build = await built();
      hand();
      const other = await otherItem();
      const theirs = await run({ item: other });
      await recordRunPush(admin, priv, { accountId: A.accountId, repoId: A.repoId, workItemId: other, runId: theirs, branch: BRANCH });
      await heldFirst(build, "publish_branch_changed", "holds a commit the cloud did not make");
    });

    it("a recorded push GitHub rejected does not vouch for what the branch holds instead", async () => {
      const build = await built();
      const mine = rev(priv, BRANCH);
      hand();
      await recordRunPush(admin, priv, { accountId: A.accountId, repoId: A.repoId, workItemId: A.workItemId, runId: build, branch: BRANCH, old: mine, tip: "a".repeat(40) });
      await heldFirst(build, "publish_branch_changed", "holds a commit the cloud did not make");
    });

    it("observe logs what it would have held and publishes as before", async () => {
      const build = await built();
      hand();
      const spy = logged();
      expect((await worker({ proofMode: "observe" }).settlePairedBuild({ accountId: A.accountId, executorRunId: build })).publish).toMatchObject({ kind: "published" });
      expect(unproven(spy)).toEqual([expect.objectContaining({ reason: "branch_changed", mode: "observe" })]);
      spy.mockRestore();
    });

    /** `commit` given: the arguments of an earlier press again, as a replay of its workflow step carries them. */
    const press = (commit?: string, over: Partial<PlanePublishDeps> = {}) => worker(over).retryPublish({ accountId: A.accountId, workItemId: A.workItemId, ...(commit === undefined ? {} : { commit }) });
    /** A held update or publish: the card names the commit and offers the button. */
    async function shownHeld(): Promise<void> {
      const card = await view();
      expect(card.actions).toContain("retry_push");
      expect(card.sentence).toContain(`The commit held is ${rev(priv, BRANCH).slice(0, 7)}.`);
    }
    /** A fix round whose update is held because someone added a commit after it. */
    async function heldRound(): Promise<string> {
      const round = await fixRoundReady();
      hand();
      expect((await settle(round)).publish).toEqual({ kind: "refused", code: "republish_branch_changed", attemptNo: null });
      await shownHeld();
      return round;
    }
    const reset = (to: string) => git(priv, "update-ref", `refs/heads/${BRANCH}`, to);

    it("a commit held, replaced and put back is held again and named again; a replay of that hold writes nothing", async () => {
      const round = await heldRound();
      const a = rev(priv, BRANCH);
      commit(priv, BRANCH, { "src/b.txt": "not wanted\n" });
      expect(await press()).toMatchObject({ kind: "refused", code: "republish_branch_changed" });
      await shownHeld();
      reset(a);
      expect(await press()).toMatchObject({ kind: "refused", code: "republish_branch_changed" });
      await shownHeld();
      expect(await facts()).toHaveLength(3);
      expect((await settle(round)).publish).toMatchObject({ kind: "refused", code: "republish_branch_changed" });
      expect(await facts()).toHaveLength(3);
      expect(await press()).toMatchObject({ kind: "updated" });
    });

    it("after a press that failed before any attempt, a later press cut off between its two attempts is still finished", async () => {
      await heldRound();
      const down = worker({ networkPolicy: async () => Promise.reject(new Error("down")) });
      expect(await down.retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", code: "republish_failed" });
      land({ [GEN]: gen("one", "OTHER") }, true);
      const carried = rev(priv, BRANCH);
      expect(await press()).toEqual({ kind: "refused", code: "republish_failed", attemptNo: 1 });
      // That recovery ran to its end, so nothing is left to finish.
      expect(await press()).toMatchObject({ kind: "skipped" });
      // As if the worker had died before it recorded that refusal: what it wrote after the attempt is gone, and the private main has since caught up.
      await admin.query("DELETE FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'republish_failed' AND created_at > (SELECT max(created_at) FROM plane_push_attempts)", [A.workItemId]);
      commit(priv, "main", { [GEN]: gen("one", "OTHER") });
      expect(await press(carried)).toEqual({ kind: "updated", attemptNo: 2 });
    });

    it("a later build the records account for takes the held commit over: the card names it and a press sends it", async () => {
      const first = await built();
      const mine = rev(priv, BRANCH);
      hand();
      expect((await settle(first)).publish).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
      land({ [GEN]: gen("one", "OTHER") }, true);
      expect(await press()).toMatchObject({ kind: "refused", code: "base_diverged" });
      // The added commit is dropped, and a later build pushes its own on what the first one pushed.
      reset(mine);
      commit(priv, BRANCH, { "src/feature.txt": "feature, built again\n" });
      const later = await run({});
      expect((await settle(later)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
      await shownHeld();
      commit(priv, "main", { [GEN]: gen("one", "OTHER") });
      expect(await press()).toMatchObject({ kind: "published" });
    });

    it("a press on a held update after the public main moved merges main and updates in one press", async () => {
      await heldRound();
      land({ [GEN]: gen("one", "OTHER") });
      const asked: string[] = [];
      expect(await press(undefined, { askGate: async (i) => void asked.push(i.publicHead) })).toEqual({ kind: "updated", attemptNo: 2 });
      const branch = await publicBranch();
      expect(fileAt(pub, branch, GEN)).toBe(gen("ITEM", "OTHER"));
      expect(fileAt(pub, branch, "src/added.txt")).toBe("by someone\n");
      // The item left Needs a person for PR open, so the press must also start what reviews the new head.
      expect(asked).toEqual([rev(pub, branch)]);
    });

    it("a commit added after the hold is not sent by the press: it holds again, naming the new commit, and the next press sends it", async () => {
      await heldRound();
      const before = rev(pub, await publicBranch());
      commit(priv, BRANCH, { "src/later.txt": "added later\n" });
      expect(await press()).toEqual({ kind: "refused", code: "republish_branch_changed", attemptNo: null });
      expect(rev(pub, await publicBranch())).toBe(before);
      await shownHeld();
      // Two holds of one run under one reason are two facts.
      expect((await facts()).map((f) => f.code)).toEqual(["republish_branch_changed", "republish_branch_changed"]);
      expect(await press()).toMatchObject({ kind: "updated" });
      expect(fileAt(pub, await publicBranch(), "src/later.txt")).toBe("added later\n");
    });

    it("a commit added between a press's two attempts is not sent: it holds again with the button", async () => {
      await heldRound();
      const before = rev(pub, await publicBranch());
      land({ [GEN]: gen("one", "OTHER") });
      beforePublish = (n) => void (n === 1 && commit(priv, BRANCH, { "src/later.txt": "added later\n" }));
      expect(await press()).toEqual({ kind: "refused", code: "republish_branch_changed", attemptNo: null });
      expect(publishes).toHaveLength(1);
      expect(rev(pub, await publicBranch())).toBe(before);
      await shownHeld();
      expect(await press()).toMatchObject({ kind: "updated" });
    });

    it("a press whose recovery was cut off is finished by pressing it again", async () => {
      await heldRound();
      const carried = rev(priv, BRANCH);
      land({ [GEN]: gen("one", "OTHER") }, true);
      expect(await press()).toEqual({ kind: "refused", code: "republish_failed", attemptNo: 1 });
      // As if the worker had died before it recorded the refusal, and the private main has since caught up.
      await admin.query("DELETE FROM work_item_driver_events WHERE work_item_id = $1 AND code = 'republish_failed'", [A.workItemId]);
      commit(priv, "main", { [GEN]: gen("one", "OTHER") });
      expect(await press(carried)).toEqual({ kind: "updated", attemptNo: 2 });
    });

    it("a press on a held first publish is for the commit the card named", async () => {
      const build = await built();
      hand();
      expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
      await shownHeld();
      commit(priv, BRANCH, { "src/later.txt": "added later\n" });
      expect(await press()).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
      expect(await publicHasBranch()).toBe(false);
      await shownHeld();
      expect(await press()).toMatchObject({ kind: "published" });
    });

    it("a press refused because main moved stays bound to the commit the card shows: a commit added after it holds again", async () => {
      const build = await built();
      hand();
      expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
      land({ [GEN]: gen("one", "OTHER") });
      expect(await press()).toMatchObject({ kind: "refused", code: "base_diverged" });
      await shownHeld();
      commit(priv, BRANCH, { "src/foreign.txt": "not shown to anyone\n" });
      expect(await press()).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
      expect(await publicHasBranch()).toBe(false);
      await shownHeld();
      expect(await press()).toMatchObject({ kind: "published" });
    });

    it("a press refused because main moved is followed by one that merges main and publishes", async () => {
      const build = await built();
      hand();
      await settle(build);
      land({ [GEN]: gen("one", "OTHER") });
      expect(await press()).toMatchObject({ kind: "refused", code: "base_diverged" });
      expect(await press()).toMatchObject({ kind: "published" });
      expect(fileAt(pub, await publicBranch(), "src/added.txt")).toBe("by someone\n");
    });

    /** Published; a person pushes to the public branch, the question is raised and they answer Replace; then the round that resumes is held because of a commit added by hand. */
    async function heldReplaceRound(): Promise<void> {
      expect((await settle(await built())).publish).toMatchObject({ kind: "published" });
      await answerReplace(true);
      const base = rev(priv, "main");
      commit(priv, BRANCH, { "src/feature.txt": "feature, replaced\n" });
      const round = await run({ base: { sha: base, branch: BRANCH }, events: [RUNNER_REPLACE_ROUND_KIND] });
      hand();
      expect((await settle(round)).publish).toEqual({ kind: "refused", code: "republish_branch_changed", attemptNo: null });
      await shownHeld();
    }
    /** The person's side: their commit is on the public branch, the question stands (raised here, unless the platform raised it), and they answer Replace. */
    async function answerReplace(theyPush: boolean): Promise<void> {
      const branch = await publicBranch();
      if (theyPush) {
        commit(pub, branch, { "src/theirs.txt": "theirs\n" });
        await withTenant(appPool, A.accountId, (c) => raiseBranchPushedByPerson(c, { workItemId: A.workItemId, seenHead: rev(pub, branch) }));
      }
      const { rows } = await admin.query("SELECT id, seen_head FROM setup_requests WHERE account_id = $1 AND kind = 'branch_pushed_by_person' AND state = 'open'", [A.accountId]);
      expect(rows).toHaveLength(1);
      await replaceBranch({ pool: appPool }, { accountId: A.accountId, userId: A.userId, id: rows[0].id, shownHead: rows[0].seen_head });
    }
    const onPublic = async () => git(pub, "diff", "--name-only", "main", await publicBranch());

    it("a held Replace round is published by the press: the person's Replace still stands", async () => {
      await heldReplaceRound();
      expect(await press()).toMatchObject({ kind: "updated" });
      expect(fileAt(pub, await publicBranch(), "src/added.txt")).toBe("by someone\n");
      expect(await onPublic()).not.toContain("src/theirs.txt");
      expect((await planeRow()).replace_authorized_head).toBeNull();
    });

    it("a held Replace round whose public branch moved again ends in the Replace question, and answering it gets the change out", async () => {
      await heldReplaceRound();
      commit(pub, await publicBranch(), { "src/theirs-again.txt": "theirs again\n" });
      const hosted = { ...deps().hosted, branchHead: async (i: { branch: string }) => rev(pub, i.branch) };
      expect(await worker({ hosted }).retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused" });
      await answerReplace(false);
      // The round that resumes, on top of the branch as it stands: the hand commit is still under it.
      const under = rev(priv, BRANCH);
      const base = rev(priv, "main");
      commit(priv, BRANCH, { "src/feature.txt": "feature, again\n" });
      const next = await run({ head: null, base: { sha: base, branch: BRANCH }, events: [RUNNER_REPLACE_ROUND_KIND] });
      await admin.query("UPDATE platform_ref_pushes SET old_sha = $2 WHERE run_id = $1", [next, under]);
      expect((await settle(next)).publish).toMatchObject({ kind: "refused", code: "republish_branch_changed" });
      expect(await press()).toMatchObject({ kind: "updated" });
      expect(await onPublic()).not.toContain("src/theirs");
    });

    it("with the three pushes used up nothing is proven: the item ends at the retry limit and goes to a person", async () => {
      const build = await built();
      const earlier = await run({});
      hand();
      await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [A.workItemId]);
      await admin.query("INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no) SELECT gen_random_uuid(), account_id, id, $2, 'sandbox', 'push', n FROM plane_pushes, generate_series(1, 3) n WHERE work_item_id = $1", [A.workItemId, earlier]);
      expect((await settle(build)).publish).toMatchObject({ kind: "refused", code: "retry_limit", attemptNo: null });
      expect(await stageOf()).toBe("needs_human");
    });

    it("a later run's publish after a refusal is proven too", async () => {
      const first = await built();
      land({ [GEN]: gen("one", "OTHER") }, true);
      expect((await settle(first)).publish).toMatchObject({ kind: "refused", code: "base_diverged" });
      commit(priv, "main", { [GEN]: gen("one", "OTHER") });
      const later = await run({});
      hand();
      expect((await settle(later)).publish).toMatchObject({ kind: "refused", code: "publish_branch_changed" });
      expect(await publicHasBranch()).toBe(false);
    });

    it.each(["another branch", "another repository"])("the run's own record for %s does not vouch for this one", async (which) => {
      const build = await built();
      const mine = rev(priv, BRANCH);
      hand();
      let repoId = A.repoId;
      if (which === "another repository") {
        repoId = randomUUID();
        await admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) SELECT $1, account_id, installation_id, gh_repo_id + 7, product, 'acme', 'elsewhere' FROM repos WHERE id = $2", [repoId, A.repoId]);
      }
      await recordRunPush(admin, priv, { accountId: A.accountId, repoId, workItemId: A.workItemId, runId: build, branch: which === "another branch" ? "fx/other" : BRANCH, old: mine, tip: rev(priv, BRANCH) });
      await heldFirst(build, "publish_branch_changed", "holds a commit the cloud did not make");
    });

    it("a platform merge below a later push of the run is walked through", async () => {
      const build = await built();
      const first = rev(priv, BRANCH);
      commit(priv, "main", { "src/other.txt": "other\n" });
      const made = (await syncBase({ repo: { id: A.repoId, owner: "acme", name: "widgets" }, branch: BRANCH, prNumber: 5 })) as { sha: string };
      await withTenant(appPool, A.accountId, (c) => recordDriverEvent(c, A.accountId, { workItemId: A.workItemId, kind: "pr_head_pushed", code: "base_synced", headSha: made.sha, dedupeKey: `base_synced:${first}..${made.sha}` }));
      commit(priv, BRANCH, { "src/feature.txt": "feature, after the merge\n" });
      await recordRunPush(admin, priv, { accountId: A.accountId, repoId: A.repoId, workItemId: A.workItemId, runId: build, branch: BRANCH, old: made.sha });
      expect((await settle(build)).publish).toMatchObject({ kind: "published" });
    });

    it("a branch whose creation has no record is proven back to the head last published", async () => {
      const round = await fixRoundReady();
      await admin.query("DELETE FROM platform_ref_pushes WHERE account_id = $1 AND old_sha IS NULL", [A.accountId]);
      expect((await settle(round)).publish).toMatchObject({ kind: "updated" });
    });

    it("a recorded merge on top of the round's push is also held to what GitHub shows for it", async () => {
      const round = await fixRoundReady();
      land({ [GEN]: gen("one", "OTHER") });
      const out = await worker({ onlyBaseMerges: async () => false }).settlePairedBuild({ accountId: A.accountId, executorRunId: round });
      expect(out.publish).toEqual({ kind: "refused", code: "republish_branch_changed", attemptNo: null });
      expect((await attempts()).at(-1)).toBe("fix_round:base_diverged");
    });

    it.each([
      ["a commit added by hand",() => hand(), "republish_branch_changed"],
      ["no record of the round's push", () => admin.query("DELETE FROM platform_ref_pushes WHERE account_id = $1", [A.accountId]), "republish_no_record"],
    ] as const)("%s holds a fix round's update; the card offers the push, and a press updates the pull request and lets the review go on", async (_l, spoil, code) => {
      const round = await fixRoundReady();
      await spoil();
      const before = rev(pub, await publicBranch());
      expect((await settle(round)).publish).toEqual({ kind: "refused", code, attemptNo: null });
      expect(rev(pub, await publicBranch())).toBe(before);
      expect(await stageOf()).toBe("needs_human");
      expect((await view()).actions).toContain("retry_push");
      expect((await view()).sentence).toContain("Try the push again");
      const held = () => withTenant(appPool, A.accountId, (c) => readReviewHold(c, A.workItemId));
      expect(await held()).toBe(false);
      expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "updated" });
      expect(rev(pub, await publicBranch())).not.toBe(before);
      expect((await view()).actions).not.toContain("retry_push");
      expect(await held()).toBe(true);
    });
  });
});

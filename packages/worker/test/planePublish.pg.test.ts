import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { createFakeSandbox, PLANE_PUBLISH_VCPUS, SANDBOX_VCPUS, type AgentRuntime, type NetworkPolicyRule, type PlanePublishLine } from "@fx/runner";
import { phaseLine } from "../../runner/src/planePublish/protocol.js";
import { sandboxRunCost } from "@fx/spend";
import { decideBuildSlot } from "@fx/pipeline";
import { createFakeModelConnectionPort } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { createReaperSdkFake } from "../../runner/test/helpers/reaperSdkFake.js";
import { buildWorker } from "../src/compositionRoot.js";
import { PUBLISH_ATTEMPT_LIMIT, createPlanePublish, createPublishSettler, mayRetryPublish, type PlanePublishDeps } from "../src/planePublish.js";
import { pressAsShown } from "./pressAsShown.js";
import { createStalePublishScan } from "../src/publishWake.js";
import { publicChangeSentence } from "@fx/core/src/repos/publicChangeCopy.js";
import { getWorkItemActivity } from "@fx/core/src/work-items/activity.js";

/**
 * [pg] D#598 P1f-5b: the publish step against the real tables and constraints. The sandbox is the runner package's strict fake (the same
 * contract the real adapter is held to in P1f-5a); GitHub is a recording stand-in whose real calls are exercised in packages/github.
 */
describe("the paired publish step [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let A: SeedRefs;
  let executorRunId: string;
  const BASE = "a".repeat(40);
  /** The private default branch's head as GitHub says: the input carries it for the rules' merge base. */
  const DEFAULT_HEAD = "9".repeat(40);
  const PRIVATE_HEAD = "b".repeat(40);
  const HEAD = "c".repeat(40);
  const TIP = "d".repeat(40);
  const POLICY: NetworkPolicyRule[] = [{ host: "gh-proxy.fixture.test", purpose: "github_proxy" }];
  const noRuntime = { start: async () => undefined, stop: async () => undefined, resume: async () => undefined } as unknown as AgentRuntime;

  let fake: ReturnType<typeof createFakeSandbox>;
  /** What the hook prints; set per test. A function sees the sandbox name. */
  let output: (name: string) => { exitCode: number; stdout: string };
  let onRun: (() => Promise<void>) | undefined;
  /** Runs after the facts are read and before the locked attempt: the window a person or another writer can use. */
  let onHead: (() => Promise<void>) | undefined;
  let clock = 0;
  const github = { pushed: true, pr: { url: "https://github.com/acme/widgets-public/pull/9" } as { url: string } | null, asked: [] as string[], head: PRIVATE_HEAD as string | null, headError: false, defaultHead: DEFAULT_HEAD as string | null, defaultError: false };
  let identity: { name: string; email: string } | null;
  let policyError = false;

  const prOpened = (): PlanePublishLine => ({ phase: "pr_opened", branch: undefined, head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
  const say = (...lines: PlanePublishLine[]) => ({ exitCode: 0, stdout: lines.map((l) => phaseLine(l)).join("\n") + "\n" });

  function deps(): PlanePublishDeps {
    const port = fake.port;
    return {
      pool: writerPool,
      port: {
        ...port,
        createSandbox: async (o) => {
          const h = await port.createSandbox(o);
          fake.scriptCommand(o.sandboxName, output(o.sandboxName));
          return h;
        },
        runCommand: async (h, o) => {
          clock += 7_000; // seven seconds in the sandbox
          if (onRun) await onRun();
          return port.runCommand!(h, o);
        },
      } as PlanePublishDeps["port"],
      hook: () => "// the built hook",
      networkPolicy: async () => {
        if (policyError) throw new Error("not configured");
        return POLICY;
      },
      identity: () => identity,
      privateHead: async () => {
        if (onHead) await onHead();
        if (github.headError) throw new Error("github down");
        return github.head;
      },
      privateDefaultHead: async () => {
        if (github.defaultError) throw new Error("github down");
        return github.defaultHead;
      },
      hosted: {
        verifyPushed: async () => (github.asked.push("pushed"), github.pushed),
        verifyPullRequest: async () => (github.asked.push("pr"), github.pr),
        openPullRequest: async () => Promise.reject(new Error("not used here")),
      },
      now: () => clock,
      // Made-up commit ids with no push records: the proof is publishRecovery.pg's subject.
      proofMode: "observe", sleep: async () => {},
    };
  }
  const publish = () => pressAsShown(createPlanePublish(deps()), writerPool);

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

  const pair = (globs: string[] = ["docs/ops/"]) =>
    admin.query(
      `INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', $3)
       ON CONFLICT (repo_id) DO UPDATE SET overlay_globs = EXCLUDED.overlay_globs`,
      [A.repoId, A.accountId, globs],
    );
  const planeRow = async () => (await admin.query("SELECT * FROM plane_pushes WHERE work_item_id = $1", [A.workItemId])).rows[0];
  const attempts = async () => (await admin.query("SELECT * FROM plane_push_attempts WHERE account_id = $1 ORDER BY attempt_no, created_at, id", [A.accountId])).rows;
  const publishRuns = async () => (await admin.query("SELECT id, role, runtime, dispatch_repo_id, parent_run_id, head_sha, status, work_item_id, sandbox_name, envelope, usd FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish' ORDER BY created_at", [A.accountId])).rows;

  beforeEach(async () => {
    fake = createFakeSandbox(noRuntime);
    output = () => say(prOpened());
    onRun = undefined;
    onHead = undefined;
    clock = 1_000_000;
    github.pushed = true;
    github.pr = { url: "https://github.com/acme/widgets-public/pull/9" };
    github.asked.length = 0;
    github.head = PRIVATE_HEAD;
    github.headError = false;
    github.defaultHead = DEFAULT_HEAD;
    github.defaultError = false;
    identity = { name: "Fulcrumaxe Bot", email: "bot@example.com" };
    policyError = false;
    A = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [A.repoId]);
    await admin.query("UPDATE work_items SET gh_number = 42, title = 'Add a thing' WHERE id = $1", [A.workItemId]);
    // These cases are about one holder and one waiter on a repository: the person's repository value is 1 (the starting 2 would let the waiter start beside the holder).
    await admin.query("INSERT INTO build_concurrency_settings (account_id, repo_id, max_builds, version, changed_by) VALUES ($1, $2, 1, 1, $3)", [A.accountId, A.repoId, A.userId]);
    await pair();
    await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
    executorRunId = await executorRun("succeeded");
  });

  async function executorRun(status: string): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha)
       VALUES ($1, $2, $3, 'executor', 'production', $4, 'sandbox', $5, $6)`,
      [id, A.accountId, A.workItemId, status, A.repoId, BASE],
    );
    return id;
  }

  describe("one attempt, end to end", () => {
    const withLabel = (ensure: (i: { accountId: string; codeRepo: string; number: number }) => Promise<unknown>): PlanePublishDeps => {
      const d = deps();
      return { ...d, hosted: { ...d.hosted, ensureFullCiLabel: ensure } };
    };

    it("labels the confirmed public pull request ci:full once", async () => {
      const labelled: unknown[] = [];
      expect(await createPlanePublish(withLabel(async (i) => void labelled.push(i))).publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "published", state: "pr_opened", attemptNo: 1 });
      expect(labelled).toEqual([{ accountId: A.accountId, codeRepo: "acme/widgets-public", number: 9 }]);
    });

    it("labels nothing when GitHub did not confirm the pull request", async () => {
      const labelled: unknown[] = [];
      github.pr = null;
      expect(await createPlanePublish(withLabel(async (i) => void labelled.push(i))).publishPairedChange({ accountId: A.accountId, executorRunId })).toMatchObject({ kind: "refused", code: "report_mismatch" });
      expect(labelled).toEqual([]);
    });

    it("a person taking the branch over while the hook runs: the pull request is never labelled", async () => {
      const labelled: unknown[] = [];
      onRun = async () => void (await admin.query("UPDATE plane_pushes SET managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId]));
      await createPlanePublish(withLabel(async (i) => void labelled.push(i))).publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(labelled).toEqual([]);
    });

    it("a label call that throws never changes the outcome", async () => {
      expect(await createPlanePublish(withLabel(() => Promise.reject(new Error("boom")))).publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "published", state: "pr_opened", attemptNo: 1 });
    });

    it("opens the public change: the rows have the specified fields, the name is pp- plus the attempt whose run_id is this run, the sandbox is 1 vCPU and gone", async () => {
      const r = await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(r).toEqual({ kind: "published", state: "pr_opened", attemptNo: 1 });

      const [run, ...more] = await publishRuns();
      expect(more).toEqual([]);
      const [attempt] = await attempts();
      expect(run).toMatchObject({ role: "plane_publish", runtime: "production", dispatch_repo_id: A.repoId, parent_run_id: executorRunId, head_sha: null, status: "succeeded", work_item_id: A.workItemId });
      expect(attempt).toMatchObject({ kind: "push", runtime: "sandbox", run_id: run.id, attempt_no: 1, outcome: "pr_opened" });
      expect(attempt.finished_at).toBeInstanceOf(Date);
      // Exactly pp- plus the attempt id, and the attempt's run is this run.
      expect(run.sandbox_name).toBe(`pp-${attempt.id}`);
      expect(fake.state.created.map((c) => c.sandboxName)).toEqual([run.sandbox_name]);
      expect(fake.state.created[0]).toMatchObject({ vcpus: PLANE_PUBLISH_VCPUS });
      expect(fake.state.stopped.map((h) => h.sandboxName)).toEqual([run.sandbox_name]);
      expect(fake.state.deleted.map((h) => h.sandboxName)).toEqual([run.sandbox_name]);
      expect(fake.state.commands[0]!.policyPurposes).toEqual(["github_proxy"]);

      const input = JSON.parse(fake.state.writtenFiles.find((f) => f.path.endsWith("input.json"))!.content);
      const row = await planeRow();
      expect(input).toMatchObject({ own: { owner: "acme", name: "widgets" }, codeRepo: "acme/widgets-public", privateBase: BASE, privateHead: PRIVATE_HEAD, privateDefaultTip: DEFAULT_HEAD, branch: row.branch });
      expect(row).toMatchObject({ state: "pr_opened", head_sha: HEAD, tip_sha: TIP, source_head: PRIVATE_HEAD, pr_number: 9, pr_url: "https://github.com/acme/widgets-public/pull/9", code: null });
      expect(github.asked).toEqual(["pushed", "pr"]);
    });

    it("the pairing's footer goes into the body handed to the publish hook (which scans it); off by default", async () => {
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      const bodyOf = () => JSON.parse(fake.state.writtenFiles.filter((f) => f.path.endsWith("input.json")).pop()!.content).body as string;
      expect(bodyOf()).toBe(`This change was prepared by a fulcrumaxe run and checked against the paired repository's rules before it was sent.\n\nRun: ${executorRunId}\n`);

      await admin.query("UPDATE repo_pairing SET pr_footer = 'Refs D#{issue_number}' WHERE repo_id = $1", [A.repoId]);
      const second = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, gh_number, provenance, stage) VALUES ($1, $2, $3, 'feature', 43, 'internal', 'spec_ready')`, [second, A.accountId, A.repoId]);
      await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: second, repoId: A.repoId }));
      const run2 = randomUUID();
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4, $5)`, [run2, A.accountId, second, A.repoId, BASE]);
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId: run2 });
      expect(bodyOf()).toMatch(/\n\nRefs D#43\n$/);
      // The sandbox path needs the issue number to find the private branch (fx/issue-N), so a missing one is bad_input before any text is built; the
      // missing-number footer skip is tested on the runner token and reopen paths.
    });

    it("the run summary carries the seconds and a cost priced from 1 vCPU: half of what the pinned 2 gives", async () => {
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      const [run] = await publishRuns();
      expect(run.envelope.publish).toMatchObject({ attempt_no: 1, outcome: "pr_opened", seconds: 7, vcpus: 1 });
      const one = sandboxRunCost([{ ownDurationMs: 600_000 }], { vcpus: PLANE_PUBLISH_VCPUS }).usd;
      const two = sandboxRunCost([{ ownDurationMs: 600_000 }], { vcpus: SANDBOX_VCPUS }).usd;
      expect(one * 2).toBeCloseTo(two, 3);
      expect(Number(run.usd)).toBe(sandboxRunCost([{ ownDurationMs: 7000 }], { vcpus: 1 }).usd);
      expect(Number(run.envelope.publish.seconds)).toBeLessThan(90);
    });

    it("a no-change run records no_public_change; a pushed branch whose PR could not open records pushed_pr_not_opened", async () => {
      output = () => say({ phase: "no_change" });
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toMatchObject({ kind: "published", state: "no_public_change" });
      expect((await planeRow()).state).toBe("no_public_change");
    });

    it("pushed_pr_not_opened: the branch is verified, no PR is asked about", async () => {
      output = () => say({ phase: "pr_failed", head_sha: HEAD, tip_sha: TIP });
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toMatchObject({ kind: "published", state: "pushed_pr_not_opened" });
      expect(github.asked).toEqual(["pushed"]);
      expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened", head_sha: HEAD, source_head: PRIVATE_HEAD, pr_number: null });
    });

    it("a hook refusal is recorded with its code and place-plus-rule entries", async () => {
      output = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code: "scan_refused", attemptNo: 1 });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
    });

    it("a first publish refused for a key names the place and kind to anyone, and says what to do; a place that holds a key is not kept", async () => {
      const key = ["sk", "live", "51Nw0rdInvented0000"].join("_"); // made up, put together from parts
      output = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "secret_shaped", place: "src/pay.ts:2", rule_key: "stripe_key" }, { kind: "secret_shaped", place: `src/${key}.ts:1`, rule_key: "stripe_key" }] });
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      expect((await planeRow()).refusals).toEqual([{ kind: "secret_shaped", place: "src/pay.ts:2", rule_key: "stripe_key" }, { kind: "secret_shaped", place: "-", rule_key: "stripe_key" }]);
      const card = (await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).public_change!.sentence;
      expect(card).toContain("Found at: src/pay.ts:2 (looks like a key: stripe_key), looks like a key: stripe_key. Take the value out; a made-up one in a test is put together from parts");
      expect(card).not.toContain(key);
    });

    it("a private read failure stores the closed class as one refusal entry and logs one plane.publish_refused line with the item, code and class only", async () => {
      output = () => say({ phase: "refused", code: "private_read_failed", failure_class: "auth_denied" });
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      try {
        expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code: "private_read_failed", attemptNo: 1 });
        const lines = info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("plane.publish_refused"));
        expect(lines).toHaveLength(1);
        expect(Object.keys(JSON.parse(lines[0]!)).sort()).toEqual(["class", "code", "event", "work_item_id"]);
        expect(JSON.parse(lines[0]!)).toMatchObject({ event: "plane.publish_refused", code: "private_read_failed", class: "auth_denied" });
      } finally {
        info.mockRestore();
      }
      expect(await planeRow()).toMatchObject({ state: "refused", code: "private_read_failed", refusals: [{ kind: "private_read", place: "-", rule_key: "auth_denied" }] });
    });

    it("a crafted scan_refused line carrying a private_read entry with free text logs no class and stores nothing from that entry", async () => {
      output = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "private_read", place: "-", rule_key: "FORGED line\\nwith free text" }, { kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      try {
        expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toMatchObject({ kind: "refused", code: "scan_refused" });
        const lines = info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("plane.publish_refused"));
        expect(lines).toHaveLength(1);
        expect(Object.keys(JSON.parse(lines[0]!)).sort()).toEqual(["code", "event", "work_item_id"]);
        expect(lines[0]).not.toContain("FORGED");
      } finally {
        info.mockRestore();
      }
      expect(await planeRow()).toMatchObject({ state: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
    });

    it.each(["base_not_on_default", "base_unavailable", "base_not_on_parent"] as const)("%s repeats on every attempt, so Try the push again is not offered and a retry spends no attempt; its sentence says what works", async (code) => {
      output = () => say({ phase: "refused", code });
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code, attemptNo: 1 });
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await attempts()).toHaveLength(1);
      expect(mayRetryPublish({ state: "refused", lastPushRuntime: "sandbox", pushAttempts: 1, managedByPerson: false, code })).toBe(false);
      expect(mayRetryPublish({ state: "refused", lastPushRuntime: "sandbox", pushAttempts: 1, managedByPerson: false, code: "push_failed" })).toBe(true);
      expect(publicChangeSentence("refused", code)).toMatch(/retrying will not help, so close the item and start the change as a new one$/);
    });

    it("merge_in_change can be tried again (a piece refused before the publish step could read its parent's merges is cured that way); its sentence says when to give up", async () => {
      output = () => say({ phase: "refused", code: "merge_in_change" });
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(mayRetryPublish({ state: "refused", lastPushRuntime: "sandbox", pushAttempts: 1, managedByPerson: false, code: "merge_in_change" })).toBe(true);
      expect(publicChangeSentence("refused", "merge_in_change")).toMatch(/try the push again; if it is refused the same way, close the item/);
      // No round of the cloud's own is promised here: whether one can run depends on facts this sentence does not have.
      expect(publicChangeSentence("refused", "merge_in_change")).not.toMatch(/the cloud/);
    });

    it("base_not_ancestor is recorded as its own code", async () => {
      output = () => say({ phase: "refused", code: "base_not_ancestor" });
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code: "base_not_ancestor", attemptNo: 1 });
    });
  });

  describe("only a finished sandbox executor run on a paired repo publishes", () => {
    it("an unpaired item, a run that did not succeed, and a replay each start 0 publish runs and 0 sandboxes", async () => {
      const failed = await executorRun("failed");
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId: failed })).toEqual({ kind: "skipped", why: "not_done" });
      const other = await seedAccount(admin, randomUUID());
      await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'w2' WHERE id = $1", [other.repoId]);
      const otherRun = randomUUID();
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4, $5)`, [otherRun, other.accountId, other.workItemId, other.repoId, BASE]);
      expect(await publish().publishPairedChange({ accountId: other.accountId, executorRunId: otherRun })).toEqual({ kind: "skipped", why: "not_paired" });
      expect(await publishRuns()).toEqual([]);
      expect((await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [other.accountId])).rows[0].n).toBe(0);
      expect(fake.state.created).toEqual([]);

      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "skipped", why: "busy" });
      expect(await publishRuns()).toHaveLength(1);
    });
  });

  describe("every state ends clean", () => {
    it("a crash (non-zero exit), a line with an unknown field, and no terminal line each end refused hook_crashed, the run failed, the attempt finished, the sandbox deleted", async () => {
      const cases: Array<(n: string) => { exitCode: number; stdout: string }> = [
        () => ({ exitCode: 1, stdout: "" }),
        // an unknown field: the line is dropped on parse, so there is no terminal line
        () => ({ exitCode: 0, stdout: `{"fx":"plane_publish","phase":"pr_opened","head_sha":"${HEAD}","tip_sha":"${TIP}","pr_number":9,"diff":"secret"}\n` }),
        () => say({ phase: "scanning" }),
      ];
      for (const [i, c] of cases.entries()) {
        output = c;
        const r = i === 0 ? await publish().publishPairedChange({ accountId: A.accountId, executorRunId }) : await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId });
        expect(r).toEqual({ kind: "refused", code: "hook_crashed", attemptNo: i + 1 });
      }
      const runs = await publishRuns();
      expect(runs.map((x) => x.status)).toEqual(["failed", "failed", "failed"]);
      expect((await attempts()).every((a) => a.finished_at !== null && a.outcome === "hook_crashed")).toBe(true);
      expect(fake.state.deleted).toHaveLength(3);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "hook_crashed", head_sha: null });
    });

    it("a doubtful report records report_mismatch and stores nothing from the hook: a branch GitHub does not show, a PR it does not show, a foreign branch name", async () => {
      github.pushed = false;
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code: "report_mismatch", attemptNo: 1 });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null, tip_sha: null, pr_number: null });
      github.pushed = true;
      github.pr = null;
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ code: "report_mismatch", attemptNo: 2 });
      expect((await planeRow()).pr_number).toBeNull();
      output = () => say({ phase: "pr_opened", branch: "fx/p-someone-elses", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
      github.pr = { url: "https://github.com/acme/widgets-public/pull/9" };
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ code: "report_mismatch", attemptNo: 3 });
    });

    it("the pairing changing while the hook runs records pairing_changed and trusts nothing from the hook, even a clean pr_opened", async () => {
      onRun = async () => void (await pair(["docs/ops/", "more/"]));
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code: "pairing_changed", attemptNo: 1 });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "pairing_changed", head_sha: null, pr_number: null });
      expect(github.asked).toEqual([]);
    });

    it("a pairing that moved before the hook, an unusable proxy, a missing identity, a missing private branch or default branch and an unreadable GitHub each start no sandbox", async () => {
      await pair(["docs/ops/", "moved/"]);
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code: "pairing_changed", attemptNo: null });
      expect(fake.state.created).toEqual([]);
      for (const [arrange, code, reason] of [
        [() => void (policyError = true), "public_unavailable", undefined],
        [() => ((policyError = false), (identity = null)), "bad_input", "no_identity"],
        [() => ((identity = { name: "B", email: "b@example.com" }), (github.head = null)), "bad_input", "head_missing"],
        [() => ((github.head = PRIVATE_HEAD), (github.headError = true)), "public_unavailable", undefined],
        [() => ((github.headError = false), (github.defaultHead = null)), "bad_input", "default_tip_missing"],
        [() => (github.defaultHead = "main"), "bad_input", "default_tip_missing"],
        [() => ((github.defaultHead = DEFAULT_HEAD), (github.defaultError = true)), "public_unavailable", undefined],
      ] as const) {
        arrange();
        expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "refused", code, attemptNo: null, ...(reason === undefined ? {} : { reason }) });
      }
      expect(fake.state.created).toEqual([]);
      expect(await publishRuns()).toEqual([]);
      expect(await attempts()).toEqual([]); // none of these spent an attempt
    });
  });

  describe("Try the push again", () => {
    async function refuseOnce(): Promise<void> {
      output = () => say({ phase: "refused", code: "push_failed" });
    }

    it("after fix rounds, a retry starts from the ORIGINAL build base and the branch's current head, not a fix round's head or a missing one", async () => {
      await refuseOnce();
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toMatchObject({ code: "push_failed", attemptNo: 1 });
      // Two fix rounds, each an executor run that continues the previous one: the first ended at a head, the newest recorded none.
      let parent = executorRunId;
      for (const fixHead of ["e".repeat(40), null]) {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, parent_run_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha, created_at)
           VALUES ($1, $2, $3, $4, 'executor', 'production', 'succeeded', 'sandbox', $5, $6, now() + interval '1 hour' * $7)`,
          [id, A.accountId, A.workItemId, parent, A.repoId, fixHead, fixHead === null ? 2 : 1],
        );
        parent = id;
      }
      github.head = "f".repeat(40);
      output = () => say(prOpened());
      // The branch has moved since the card was drawn: the first press names the new commit, the second sends it.
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", code: "publish_branch_changed", attemptNo: null });
      const r = await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId });
      expect(r).toMatchObject({ kind: "published", state: "pr_opened", attemptNo: 2 });
      const input = JSON.parse(fake.state.writtenFiles.filter((f) => f.path.endsWith("input.json")).pop()!.content);
      expect(input).toMatchObject({ privateBase: BASE, privateHead: "f".repeat(40) });
    });

    // D#6 FIRST-PUBLISH-BASE-DRIFT: a round before the first publish may have merged the pull request's base; the hook reads the base from the commits, so no record is consulted.
    describe("a round before the first publish", () => {
      const MERGED_BASE = "9".repeat(40);
      const roundAfter = async (parent: string, payload: Record<string, unknown>, hoursLater = 1): Promise<string> => {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO agent_runs (id, account_id, work_item_id, parent_run_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha, created_at)
           VALUES ($1, $2, $3, $4, 'executor', 'production', 'succeeded', 'sandbox', $5, $6, now() + interval '1 hour' * $7)`,
          [id, A.accountId, A.workItemId, parent, A.repoId, "e".repeat(40), hoursLater],
        );
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'plane.fix_base', $3::jsonb)", [A.accountId, id, JSON.stringify(payload)]);
        return id;
      };
      const lastInput = () => JSON.parse(fake.state.writtenFiles.filter((f) => f.path.endsWith("input.json")).pop()!.content);

      it("a change on the default branch is told to diff from its merge base with the default branch, whatever a round recorded, on a first publish and on a retry", async () => {
        const round = await roundAfter(executorRunId, { base_sha: MERGED_BASE, branch: "fx/issue-42" });
        expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId: round })).toMatchObject({ kind: "published", attemptNo: 1 });
        expect(lastInput()).toMatchObject({ privateBase: BASE, privateHead: PRIVATE_HEAD, baseIsDefaultMergeBase: true });
        expect(lastInput()).not.toHaveProperty("updateOf");
        expect(lastInput()).not.toHaveProperty("privateBaseTip");
        expect(lastInput()).not.toHaveProperty("parentMerged");
        await admin.query("UPDATE plane_pushes SET state = 'refused', code = 'push_failed', head_sha = NULL, tip_sha = NULL, pr_number = NULL, pr_url = NULL WHERE work_item_id = $1", [A.workItemId]);
        expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "published", attemptNo: 2 });
        expect(lastInput()).toMatchObject({ privateBase: BASE, baseIsDefaultMergeBase: true });
      });
    });

    it("makes attempt 2 and then 3; a fourth is refused retry_limit and creates no sandbox and no run row", async () => {
      await refuseOnce();
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toMatchObject({ attemptNo: 1 });
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ code: "push_failed", attemptNo: 2 });
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ attemptNo: 3 });
      const created = fake.state.created.length;
      const runs = (await publishRuns()).length;
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "refused", code: "retry_limit", attemptNo: null });
      expect(fake.state.created).toHaveLength(created);
      expect(await publishRuns()).toHaveLength(runs);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "retry_limit" });
      expect(await attempts()).toHaveLength(PUBLISH_ATTEMPT_LIMIT);
      // the same answer again, and the predicate agrees
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ code: "retry_limit" });
    });

    it("with the pairing off the retry ends in pairing_off, pushes nothing and creates no sandbox", async () => {
      await refuseOnce();
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);
      const created = fake.state.created.length;
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "refused", code: "pairing_off", attemptNo: null });
      expect(fake.state.created).toHaveLength(created);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "pairing_off" });
    });

    it("is skipped in any state the predicate refuses: building, an opened PR", async () => {
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
    });

    it("a person taking the branch over between the read and the locked attempt: nothing is attempted, no sandbox, no run row, and the person's mark is kept", async () => {
      await refuseOnce();
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      const created = fake.state.created.length;
      const runs = (await publishRuns()).length;
      onHead = async () => void (await admin.query("UPDATE plane_pushes SET managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId]));
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(fake.state.created).toHaveLength(created);
      expect(await publishRuns()).toHaveLength(runs);
      expect(await attempts()).toHaveLength(1);
      expect((await planeRow()).managed_by_person_at).not.toBeNull();
    });

    it("the row leaving 'refused' between the read and the locked attempt: nothing is attempted", async () => {
      await refuseOnce();
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      const created = fake.state.created.length;
      onHead = async () => void (await admin.query("UPDATE plane_pushes SET state = 'no_public_change', code = NULL WHERE work_item_id = $1", [A.workItemId]));
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(fake.state.created).toHaveLength(created);
      expect(await attempts()).toHaveLength(1);
      expect(await planeRow()).toMatchObject({ state: "no_public_change" });
    });

    it("the same takeover before a first attempt starts nothing either, and with no change in the window the count-only path still makes attempt 2", async () => {
      onHead = async () => void (await admin.query("UPDATE plane_pushes SET managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId]));
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "skipped", why: "busy" });
      expect(fake.state.created).toHaveLength(0);
      expect(await attempts()).toHaveLength(0);
      onHead = undefined;
      await admin.query("UPDATE plane_pushes SET managed_by_person_at = NULL WHERE work_item_id = $1", [A.workItemId]);
      await refuseOnce();
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ attemptNo: 2 });
    });

    it("the predicate: refused + sandbox + under 3 only, and never for a person-managed branch", () => {
      const f = { state: "refused", lastPushRuntime: "sandbox", pushAttempts: 2, managedByPerson: false } as const;
      expect(mayRetryPublish(f)).toBe(true);
      expect(mayRetryPublish({ ...f, pushAttempts: 3 })).toBe(false);
      expect(mayRetryPublish({ ...f, lastPushRuntime: "runner" })).toBe(false);
      expect(mayRetryPublish({ ...f, state: "pr_opened" })).toBe(false);
      expect(mayRetryPublish({ ...f, state: "pushed_pr_not_opened" })).toBe(false);
      expect(mayRetryPublish({ ...f, managedByPerson: true })).toBe(false);
    });
  });

  describe("the schema is the backstop", () => {
    it("a second attempt row for the same number fails on the unique index, and no sandbox exists for it", async () => {
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      const row = await planeRow();
      await expect(admin.query(`INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no) VALUES ($1, $2, 'sandbox', 'push', 1)`, [A.accountId, row.id])).rejects.toMatchObject({ code: "23505" });
      expect(fake.state.created).toHaveLength(1);
    });
  });

  describe("review fixes", () => {
    it("an item re-paired to another public repo cannot push to the old one: no attempt, no sandbox, no run row; and the row chosen is the current pairing's", async () => {
      output = () => say({ phase: "refused", code: "push_failed" });
      await publish().publishPairedChange({ accountId: A.accountId, executorRunId });
      const created = fake.state.created.length;
      await admin.query("UPDATE repo_pairing SET code_repo = 'acme/elsewhere' WHERE repo_id = $1", [A.repoId]);
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "refused", code: "pairing_changed", attemptNo: null });
      expect(fake.state.created).toHaveLength(created);
      expect(await publishRuns()).toHaveLength(1);
      expect(await attempts()).toHaveLength(1);
      // A second push row for the new repo (the item paired to it later) is the one chosen, whatever the order of the rows.
      await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
      const rows = (await admin.query("SELECT code_repo FROM plane_pushes WHERE work_item_id = $1 ORDER BY created_at", [A.workItemId])).rows;
      expect(rows.map((r) => r.code_repo).sort()).toEqual(["acme/elsewhere", "acme/widgets-public"]);
      output = () => say(prOpened());
      // The row for the current pairing is chosen (it is `building`, not retryable), never the old repo's refused row.
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(fake.state.created).toHaveLength(created);
    });

    it("a valid terminal line beside a marked line with an unknown field is a hook crash, with nothing stored", async () => {
      output = () => ({
        exitCode: 0,
        stdout: `${phaseLine(prOpened())}\n{"fx":"plane_publish","phase":"building","diff":"secret"}\n`,
      });
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "refused", code: "hook_crashed", attemptNo: 1 });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "hook_crashed", head_sha: null, pr_number: null });
      expect(github.asked).toEqual([]);
    });

    it("attempts are numbered per kind (0882): a pr_open row does not move the push number, and the limit counts push attempts only", async () => {
      const row = await planeRow();
      await admin.query(`INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, finished_at) VALUES ($1, $2, 'hosted', 'pr_open', 1, now())`, [A.accountId, row.id]);
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toEqual({ kind: "published", state: "pr_opened", attemptNo: 1 });
    });

    it("a cancel that ends the run mid-flight does not roll back the outcome or the attempt's finished_at; the run stays cancelled", async () => {
      onRun = async () => void (await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1 AND role = 'plane_publish'", [A.accountId]));
      expect(await publish().publishPairedChange({ accountId: A.accountId, executorRunId })).toMatchObject({ kind: "published", state: "pr_opened" });
      const [run] = await publishRuns();
      const [attempt] = await attempts();
      expect(run.status).toBe("cancelled");
      expect(attempt.finished_at).toBeInstanceOf(Date);
      expect(attempt.outcome).toBe("pr_opened");
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
    });
  });

  describe("a publish run whose worker died (the lost-run settle)", () => {
    /** The rows a worker that died mid-attempt leaves: a running publish run named pp-<attempt>, its unfinished attempt row, the item mid-flight. */
    async function dead(ageMinutes: number, nameOverride?: string, status: "running" | "pending" = "running"): Promise<{ name: string; runId: string; attemptId: string }> {
      const runId = randomUUID();
      const attemptId = randomUUID();
      const name = nameOverride ?? `pp-${attemptId}`;
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, sandbox_name, dispatch_repo_id, parent_run_id, sandbox_requested_at)
         VALUES ($1, $2, $3, 'plane_publish', 'production', $8, $4, $5, $6, now() - make_interval(mins => $7))`,
        [runId, A.accountId, A.workItemId, name, A.repoId, executorRunId, ageMinutes, status],
      );
      const row = await planeRow();
      await admin.query(`INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no) VALUES ($1, $2, $3, $4, 'sandbox', 'push', 1)`, [attemptId, A.accountId, row.id, runId]);
      await admin.query("UPDATE plane_pushes SET state = 'scanning' WHERE id = $1", [row.id]);
      return { name, runId, attemptId };
    }
    const settler = () => createPublishSettler({ pool: writerPool, port: fake.port, now: () => Date.now() });

    it("a vanished sandbox: the run ends failed, the attempt finishes hook_crashed, the item is refused so a retry is offered", async () => {
      const d = await dead(10);
      fake.scriptExists(d.name, false);
      expect(await settler().settleIfLost({ id: d.runId, accountId: A.accountId })).toBe("settled");
      expect((await publishRuns())[0]).toMatchObject({ status: "failed" });
      expect((await attempts())[0]).toMatchObject({ outcome: "hook_crashed" });
      expect((await attempts())[0].finished_at).toBeInstanceOf(Date);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "hook_crashed" });
      expect(await settler().settleIfLost({ id: d.runId, accountId: A.accountId })).toBe("alive"); // nothing left to do
      output = () => say({ phase: "no_change" });
      // The dead attempt left no record of what it read, so the card names no commit: the first press records the branch's, the second sends it.
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", code: "publish_no_record", attemptNo: null });
      expect(await publish().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "published", attemptNo: 2 });
    });

    it("a publish run that never left pending is settled by the same age rule, and no longer holds its repository", async () => {
      const scan = () => createStalePublishScan({ platformOpsPool: adminPool, runnerPool: writerPool });
      const found = async () => {
        const once = scan();
        const all: string[] = [];
        for (let i = 0; i < 50; i++) all.push(...(await once()).filter((r) => r.accountId === A.accountId).map((r) => r.runId));
        return [...new Set(all)];
      };
      const d = await dead(90, undefined, "pending");
      expect(await found()).toEqual([d.runId]);
      fake.scriptExists(d.name, false);
      expect(await settler().settleIfLost({ id: d.runId, accountId: A.accountId })).toBe("settled");
      expect((await publishRuns())[0]).toMatchObject({ status: "failed" });
      expect((await attempts())[0]).toMatchObject({ outcome: "hook_crashed" });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "hook_crashed" });
      expect(await found()).toEqual([]);
    });

    it("a young pending publish run is left alone: it has no sandbox yet", async () => {
      const d = await dead(10, undefined, "pending");
      fake.scriptExists(d.name, false);
      expect(await settler().settleIfLost({ id: d.runId, accountId: A.accountId })).toBe("alive");
      expect((await publishRuns())[0]).toMatchObject({ status: "pending" });
    });

    it("a live young sandbox is left alone", async () => {
      const d = await dead(10);
      await fake.port.createSandbox({ sandboxName: d.name, retention: { persistent: false }, timeoutMs: 600_000, vcpus: PLANE_PUBLISH_VCPUS });
      expect(await settler().settleIfLost({ id: d.runId, accountId: A.accountId })).toBe("alive");
      expect((await publishRuns())[0]).toMatchObject({ status: "running" });
    });

    it("a sandbox past its own timeout is stopped and deleted by its RECORDED pp- name and the run settled", async () => {
      const d = await dead(90);
      await fake.port.createSandbox({ sandboxName: d.name, retention: { persistent: false }, timeoutMs: 600_000, vcpus: PLANE_PUBLISH_VCPUS });
      expect(await settler().settleIfLost({ id: d.runId, accountId: A.accountId })).toBe("settled");
      expect(fake.state.deleted.map((h) => h.sandboxName)).toEqual([d.name]);
      expect((await publishRuns())[0]).toMatchObject({ status: "failed" });
    });

    // Each case would be settled (sandbox gone, or aged past the sandbox timeout) if the name were trusted, so only the name check keeps it alive.
    for (const [label, age, gone] of [["its sandbox is gone", 10, true], ["it is older than the sandbox timeout", 90, false]] as const) {
      it(`a recorded name that is not pp- plus its own attempt's id is never acted on, even when ${label}`, async () => {
        const d = await dead(age, `pp-${randomUUID()}`);
        if (gone) fake.scriptExists(d.name, false);
        else await fake.port.createSandbox({ sandboxName: d.name, retention: { persistent: false }, timeoutMs: 600_000, vcpus: PLANE_PUBLISH_VCPUS });
        const settledBefore = (await attempts()).length;
        expect(await settler().settleIfLost({ id: d.runId, accountId: A.accountId })).toBe("alive");
        expect(fake.state.stopped).toEqual([]);
        expect(fake.state.deleted).toEqual([]);
        expect((await publishRuns())[0]).toMatchObject({ status: "running" });
        const rows = await attempts();
        expect(rows).toHaveLength(settledBefore);
        expect(rows[0]!.finished_at).toBeNull();
        expect(await planeRow()).toMatchObject({ state: "scanning" });
      });
    }
  });

  describe("the slot count", () => {
    it("a live plane_publish run does not change the slot decision for another item of the account", async () => {
      const second = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, gh_number, provenance, stage) VALUES ($1, $2, $3, 'feature', 7, 'internal', 'spec_ready')`, [second, A.accountId, A.repoId]);
      const decide = () => withTenant(appPool, A.accountId, (c) => decideBuildSlot(c, A.accountId, second));
      const before = await decide();
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id, parent_run_id) VALUES ($1, $2, $3, 'plane_publish', 'production', 'running', $4, $5)`,
        [randomUUID(), A.accountId, A.workItemId, A.repoId, executorRunId],
      );
      expect(await decide()).toEqual(before);
      // And with the account's one repo slot held by the first item, the second still waits for exactly the same reason.
      await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [A.workItemId]);
      const held = await decide();
      expect(held).toMatchObject({ granted: false });
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE account_id = $1 AND role = 'plane_publish'", [A.accountId]);
      expect(await decide()).toEqual(held);
    });
  });
});

describe("through the Worker surface [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });
  const build = (planePublish?: NonNullable<Parameters<typeof buildWorker>[0]["ports"]["planePublish"]>) =>
    buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "k", modelConnection: createFakeModelConnectionPort(), connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} }, ...(planePublish ? { planePublish } : {}) },
      sdk: createReaperSdkFake().sdk,
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => undefined }),
    });

  it("the invariant tick settles an old publish run stuck in pending", async () => {
    const worker = await buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "k", modelConnection: createFakeModelConnectionPort(), connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} } },
      sdk: createReaperSdkFake().sdk,
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: adminPool, receiptPool: writerPool, close: async () => undefined }),
    });
    const a = await seedAccount(admin, randomUUID());
    const [runId, attemptId, pushId] = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, sandbox_name, dispatch_repo_id, sandbox_requested_at)
       VALUES ($1, $2, $3, 'plane_publish', 'production', 'pending', $4, $5, now() - interval '2 hours')`,
      [runId, a.accountId, a.workItemId, `pp-${attemptId}`, a.repoId],
    );
    await admin.query("INSERT INTO plane_pushes (id, account_id, work_item_id, repo_id, code_repo, pairing_digest, state) VALUES ($1, $2, $3, $4, 'acme/widgets-public', repeat('a', 64), 'scanning')", [pushId, a.accountId, a.workItemId, a.repoId]);
    await admin.query("INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no) VALUES ($1, $2, $3, $4, 'sandbox', 'push', 1)", [attemptId, a.accountId, pushId, runId]);
    // The account walk takes a page a tick.
    for (let tick = 0; tick < 20 && (await admin.query("SELECT status FROM agent_runs WHERE id = $1", [runId])).rows[0].status === "pending"; tick++) await worker.settleStalePublishes();
    expect((await admin.query("SELECT status FROM agent_runs WHERE id = $1", [runId])).rows[0].status).toBe("failed");
  });

  it("a worker built without the publish ports answers not_configured and starts nothing", async () => {
    const worker = await build();
    const a = await seedAccount(admin, randomUUID());
    expect(await worker.publishPairedChange({ accountId: a.accountId, executorRunId: randomUUID() })).toEqual({ kind: "not_configured" });
    expect(await worker.retryPublish({ accountId: a.accountId, workItemId: a.workItemId, commit: null })).toEqual({ kind: "not_configured" });
  });

  it("a worker with the ports calls the step: an unpaired item is skipped with no run row, the sandbox port untouched", async () => {
    let asked = 0;
    const worker = await build({
      hook: () => "x",
      identity: () => ({ name: "B", email: "b@example.com" }),
      privateHead: async () => (asked++, null),
      privateDefaultHead: async () => (asked++, null),
      hosted: { verifyPushed: async () => (asked++, false), verifyPullRequest: async () => (asked++, null), openPullRequest: async () => (asked++, Promise.reject(new Error("unused"))) },
    });
    const a = await seedAccount(admin, randomUUID());
    const run = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4)`, [run, a.accountId, a.workItemId, a.repoId]);
    expect(await worker.publishPairedChange({ accountId: a.accountId, executorRunId: run })).toEqual({ kind: "skipped", why: "not_paired" });
    expect(await worker.retryPublish({ accountId: a.accountId, workItemId: a.workItemId, commit: null })).toEqual({ kind: "skipped", why: "not_paired" });
    expect(asked).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [a.accountId])).rows[0].n).toBe(0);
  });
});

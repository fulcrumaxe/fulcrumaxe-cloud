import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withScopeRefusedSchema } from "@fx/db/test/helpers/scopeRefusedSchema.js";
import { recordPublicMerge, stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { recordQueueMerge } from "../../pipeline/src/mergeQueue/tick.js";
import { localOnlyGithub } from "@fx/runner-cloud";
import { InstallationTokenCache, createInstallationHttp, type AccessTokenRequester, type BranchDeleteOutcome, type RunnerGitTicketSigner } from "@fx/github";
import { BRANCH_CLEANUP_SENTENCE } from "@fx/core/src/work-items/activity.js";
import { strictGithubFetch } from "../../github/test/helpers/strictGithub.js";
import { sweepBranchCleanups, type BranchCleanupCounts } from "../src/branchCleanup.js";
import type { IssueCloseOpen } from "../src/privateIssueClose.js";
import type { PrCloseOpen } from "../src/privatePrClose.js";

/**
 * [pg] D#598 P1f-5d: the branch cleanup sweep against a real Postgres as the real roles (the sweep runs on the run-writer login, the list is the 0886
 * definer, every read and write is under the item's own tenant) and the real GitHub client over the strict GitHub fetch (User-Agent, Authorization forms,
 * the path and method the client allows). The in-memory GitHub answers the way the real API does: ref read 200 or 404, delete 204, 404, or 422 for a ref
 * that cannot be deleted. Real TLS through Node's connect path is covered where the client itself is (packages/github/test/branchDeleteToken.test.ts).
 */
describe("branch cleanup sweep [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let A: SeedRefs;
  let B: SeedRefs;
  let signer: RunnerGitTicketSigner;
  let appKeyPem: string;
  const logs: string[] = [];
  const HEAD = "a".repeat(40);
  const MOVED = "b".repeat(40);
  const OTHER_RUN = randomUUID();

  /** acme/widgets and acme/gadgets: branch -> head. `calls` is every request the client sent. */
  const gh = { refs: new Map<string, string>(), protectedRefs: new Set<string>(), calls: [] as string[], bodies: [] as string[], down: false, stuck: null as RegExp | null, noInstall: false, repoGone: false, prs: new Map<number, { branch: string; sha: string; state: "open" | "closed"; fork?: string; base?: string }>(), issues: new Map<number, { state: "open" | "closed"; pull?: true }>(), issuesDown: false, listDown: false, fenced: [] as string[] };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const inner = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    gh.calls.push(`${method} ${url.pathname}${url.searchParams.has("base") ? "?base" : ""}`);
    // D#1013: every PATCH/POST body sent to GitHub, so a test can pin that a close reason never reaches one (the issue and PR close calls send only `{ state }`).
    if (init?.body !== undefined) gh.bodies.push(String(init.body));
    if (gh.down) return json(503, { message: "Service Unavailable", documentation_url: "https://docs.github.com/rest", status: "503" });
    if (method === "DELETE" && url.pathname === "/installation/token") return new Response(null, { status: 204 });
    const pr = /^\/repos\/([^/]+)\/([^/]+)\/pulls(?:\/(\d+))?$/.exec(url.pathname);
    if (pr) {
      const [, o, n, num] = pr;
      const view = (k: number, v: { branch: string; sha: string; state: string; fork?: string }) => ({ number: k, state: v.state, merged_at: null, closed_at: v.state === "closed" ? "2026-10-22T11:00:00Z" : null, head: { ref: v.branch, sha: v.sha, repo: { full_name: v.fork ?? `${o}/${n}` } } });
      if (method === "GET" && !num) {
        if (gh.listDown) return json(502, { message: "Server Error" });
        const base = url.searchParams.get("base");
        // As the real list does: `base` is the base branch's name, and `state=open` leaves closed ones out.
        if (base !== null) return json(200, [...gh.prs].filter(([, v]) => (v.base ?? "main") === base && v.state === (url.searchParams.get("state") ?? "open")).map(([k, v]) => view(k, v)));
        const want = url.searchParams.get("head");
        return json(200, [...gh.prs].filter(([, v]) => `${o}:${v.branch}` === want).map(([k, v]) => view(k, v)));
      }
      const cur = num ? gh.prs.get(Number(num)) : undefined;
      if (method === "PATCH" && cur) {
        const sent = JSON.parse(String(init?.body)) as { state: string };
        if (sent.state !== "closed") return json(422, { message: "Validation Failed" });
        cur.state = "closed";
        return json(200, view(Number(num), cur));
      }
      return json(404, { message: "Not Found" });
    }
    const issue = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(url.pathname);
    if (issue) {
      if (gh.issuesDown) return json(502, { message: "Server Error" });
      const k = Number(issue[1]);
      const cur = gh.issues.get(k);
      if (!cur) return json(404, { message: "Not Found" });
      if (method === "PATCH") cur.state = (JSON.parse(String(init?.body)) as { state: "closed" }).state;
      return json(200, { number: k, state: cur.state, ...(cur.pull ? { pull_request: {} } : {}) });
    }
    const m = /^\/repos\/([^/]+)\/([^/]+)(?:\/git\/(refs?)\/heads\/(.+))?$/.exec(url.pathname);
    if (!m) return json(404, { message: "Not Found" });
    const [, owner, name, kind, branch] = m;
    if (!kind && gh.repoGone) return json(404, { message: "Not Found" });
    if (branch && gh.stuck?.test(branch)) return json(503, { message: "Service Unavailable", documentation_url: "https://docs.github.com/rest", status: "503" });
    if (!kind) return json(200, { full_name: `${owner}/${name}`, default_branch: "main" });
    const key = `${owner}/${name}/${branch}`;
    if (method === "GET") return gh.refs.has(key) ? json(200, { ref: `refs/heads/${branch}`, object: { sha: gh.refs.get(key), type: "commit" } }) : json(404, { message: "Not Found" });
    if (!gh.refs.has(key)) return json(422, { message: "Reference does not exist" });
    if (gh.protectedRefs.has(key)) return json(422, { message: "Cannot delete protected branch" });
    gh.refs.delete(key);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  const requester: AccessTokenRequester = async (p) => ({ token: "ghs_cleanup1", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), permissions: { metadata: "read", ...p.permissions }, repositories: p.repositories ?? [] });
  const open = () =>
    createInstallationHttp({
      resolveInstallation: async () => (gh.noInstall ? null : { installationId: 42, appKind: "team" }),
      appCredentials: () => ({ appId: "12345", privateKeyPem: appKeyPem, webhookSecret: "unused" }),
      requester,
      cache: new InstallationTokenCache(),
      fetchImpl: strictGithubFetch(inner),
    });

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    appKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey as unknown as string;
    signer = { keyId: "ticket-key-1", privateKey: generateKeyPairSync("ed25519").privateKey };
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool]) await p.end();
  });

  /** The pull request client the app binds: the `runner_pr` installation client, and behind the real local-only fence (A3 and A5 only) for a `runner_local` run. */
  const closePr: PrCloseOpen = async (mode, target) => {
    expect(target.repoId).toMatch(/^[0-9a-f-]{36}$/);
    const http = await open()("runner_pr", target);
    if (mode !== "runner_local") return http;
    const fence = localOnlyGithub({
      async request(req) {
        gh.fenced.push(`${req.method} ${req.path}${req.query && "base" in req.query ? "?base" : ""}`);
        return http.request({ method: req.method as "GET" | "PATCH", path: req.path, query: req.query, body: req.body });
      },
    });
    return { request: (req) => fence.request(req) };
  };
  const sweep = (over: { signer?: RunnerGitTicketSigner | null; withPr?: boolean } = {}): Promise<BranchCleanupCounts> =>
    sweepBranchCleanups({ pool: writerPool, signer: over.signer === undefined ? signer : over.signer, github: open(), dependents: closePr, ...(over.withPr ? { closePr } : {}), now: () => Date.parse("2026-10-22T12:00:00Z"), log: (l) => void logs.push(l) });
  const rowOf = async (t: SeedRefs) => (await admin.query<{ state: string; attempts: number }>("SELECT state, attempts FROM branch_cleanups WHERE work_item_id = $1 ORDER BY created_at", [t.workItemId])).rows;
  /** Makes every waiting retry due now (the backoff is real time; the database clock is not faked). */
  const dueNow = () => admin.query("UPDATE branch_cleanups SET next_attempt_at = now() - interval '1 second' WHERE state = 'retrying'");
  /** A move into a final stage, as recordStage writes it. */
  let ref = 0;
  const closeMove = (t: SeedRefs, to: string) =>
    admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'in_progress', $3, now(), 'control_plane', $4)", [t.accountId, t.workItemId, to, `sweep:${++ref}:${randomUUID()}`]);
  const cleanup = async (t: SeedRefs) => (await admin.query<{ outcomes: Array<{ branch: string; outcome: string }> }>("SELECT outcomes FROM branch_cleanups WHERE work_item_id = $1 ORDER BY created_at", [t.workItemId])).rows.at(-1)?.outcomes;

  async function setItem(t: SeedRefs, number: number, stage: string, paired = true) {
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [t.repoId]);
    await admin.query("UPDATE work_items SET gh_number = $2 WHERE id = $1", [t.workItemId, number]);
    await admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [t.workItemId, stage]);
    if (paired) {
      await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/']) ON CONFLICT (repo_id) DO NOTHING", [t.repoId, t.accountId]);
      await withTenant(appPool, t.accountId, (c) => stampPlanePush(c, { accountId: t.accountId, workItemId: t.workItemId, repoId: t.repoId }));
    }
  }
  /** The sandbox build's record: the publish run's envelope. */
  async function publishRun(t: SeedRefs, privateHead: string) {
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, envelope) VALUES ($1, $2, $3, 'plane_publish', 'production', 'succeeded', 'sandbox', $4, $5::jsonb)`,
      [randomUUID(), t.accountId, t.workItemId, t.repoId, JSON.stringify({ publish: { attempt_no: 1, outcome: "pr_opened", private_head: privateHead } })],
    );
  }
  /** The runner's record: the `run.status_changed` row of a run's `done`, with the head the cloud read from GitHub. */
  async function runnerRun(t: SeedRefs, branch: (runId: string) => string, headOid: string, prNumber = 3, mode = "runner_local"): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id) VALUES ($1, $2, $3, 'executor', 'runner', 'succeeded', $5, $4)`, [id, t.accountId, t.workItemId, t.repoId, mode]);
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)`, [
      t.accountId, id, JSON.stringify({ from: "running", to: "succeeded", viaRunnerDone: true, prNumber, branch: branch(id), headOid }),
    ]);
    return id;
  }

  beforeEach(async () => {
    // The list is across accounts: whatever earlier cases left behind is marked done so each case sees only its own items.
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE stage IN ('merged', 'closed_unmerged', 'closed') AND id IN (SELECT work_item_id FROM plane_pushes)");
    A = await seedAccount(admin, randomUUID());
    B = await seedAccount(admin, randomUUID());
    gh.refs.clear();
    gh.protectedRefs.clear();
    gh.calls.length = 0;
    gh.bodies.length = 0;
    gh.down = false;
    gh.stuck = null;
    gh.noInstall = false;
    gh.repoGone = false;
    gh.prs.clear();
    gh.issues.clear();
    gh.issuesDown = false;
    gh.listDown = false;
    gh.fenced.length = 0;
    logs.length = 0;
  });

  it("an item with no issue: its own branch, fx/<work item id>-g1, is kept while the item is open and deleted once it has merged; no issue is touched", async () => {
    await setItem(A, 44, "in_progress");
    await admin.query("UPDATE work_items SET gh_number = NULL WHERE id = $1", [A.workItemId]);
    await admin.query(
      `INSERT INTO proposals (account_id, repo_id, dedupe_key, sources, discussion_number, title, summary, provenance, owner_process, state, work_item_id, roadmap_position, decided_at)
       VALUES ($1, $2, 'gh:discussion:1', '{github_discussion}', 61, 'From a Discussion', 'the summary', 'external', 'product', 'approved', $3, 1, now())`,
      [A.accountId, A.repoId, A.workItemId],
    );
    const own = `fx/${A.workItemId}-g1`;
    await publishRun(A, HEAD);
    gh.refs.set(`acme/widgets/${own}`, HEAD);
    gh.refs.set("acme/widgets/main", MOVED);
    expect(await sweep()).toMatchObject({ listed: 0, deleted: 0 });
    expect(gh.refs.has(`acme/widgets/${own}`)).toBe(true);
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [A.workItemId]);
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 1, left: 0, issuesClosed: 0 });
    expect([...gh.refs.keys()]).toEqual(["acme/widgets/main"]);
    expect(await cleanup(A)).toEqual([{ branch: own, outcome: "deleted" }]);
  });

  it("acceptance 1 and 6 (sandbox): an item moved to merged with a matching head has fx/issue-<n> deleted; the second pass lists nothing and calls nothing", async () => {
    await setItem(A, 41, "in_progress");
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-41", HEAD);
    gh.refs.set("acme/widgets/main", MOVED);
    expect(await sweep()).toMatchObject({ configured: true, listed: 0, deleted: 0, nextDueAt: null });
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [A.workItemId]);
    const first = await sweep();
    expect(first).toMatchObject({ listed: 1, deleted: 1, left: 0, recorded: 1, failed: 0 });
    expect([...gh.refs.keys()]).toEqual(["acme/widgets/main"]);
    expect(await cleanup(A)).toEqual([{ branch: "fx/issue-41", outcome: "deleted" }]);
    gh.calls.length = 0;
    expect(await sweep()).toMatchObject({ listed: 0, deleted: 0, recorded: 0, nextDueAt: null });
    expect(gh.calls).toEqual([]);
  });

  it("acceptance 6 (runner): a run branch fx/<run>-g<n> and the item's own fx/issue-<n> a run continued are both deleted, each at the head the cloud recorded for its run", async () => {
    await setItem(A, 43, "closed_unmerged");
    const first = await runnerRun(A, (id) => `fx/${id}-g1`, HEAD);
    const second = await runnerRun(A, () => "fx/issue-43", MOVED);
    gh.refs.set(`acme/widgets/fx/${first}-g1`, HEAD);
    gh.refs.set("acme/widgets/fx/issue-43", MOVED);
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 2, left: 0, recorded: 1 });
    expect(gh.refs.size).toBe(0);
    expect((await cleanup(A))!.map((o) => o.outcome)).toEqual(["deleted", "deleted"]);
    expect(second).not.toBe(first);
  });

  it("acceptance 2: a head that differs from the recorded sha leaves the branch and records the reason on the item; a later pass does not touch it", async () => {
    await setItem(A, 44, "merged");
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-44", MOVED);
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 0, left: 1, recorded: 1 });
    expect(gh.refs.get("acme/widgets/fx/issue-44")).toBe(MOVED);
    expect(await cleanup(A)).toEqual([{ branch: "fx/issue-44", outcome: "head_changed" }]);
    gh.calls.length = 0;
    expect(await sweep()).toMatchObject({ listed: 0 });
    expect(gh.calls).toEqual([]);
  });

  it("a protected branch is left and recorded, never forced; a branch that is already gone counts as deleted", async () => {
    await setItem(A, 45, "closed");
    const run = await runnerRun(A, (id) => `fx/${id}-g1`, HEAD);
    await publishRun(A, HEAD);
    gh.refs.set(`acme/widgets/fx/${run}-g1`, HEAD);
    gh.protectedRefs.add(`acme/widgets/fx/${run}-g1`);
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 0, left: 2, recorded: 1 });
    expect(await cleanup(A)).toEqual(expect.arrayContaining([{ branch: "fx/issue-45", outcome: "already_gone" }, { branch: `fx/${run}-g1`, outcome: "protected" }]));
    expect(gh.refs.has(`acme/widgets/fx/${run}-g1`)).toBe(true);
  });

  /** SANDBOX-RERUN-BRANCH-a: a sandbox executor run that recorded its branch (as its create transaction does), and the publish run that came from it, with that run's own head. */
  async function builtAndPublished(t: SeedRefs, branch: (runId: string) => string, privateHead: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4)`, [id, t.accountId, t.workItemId, t.repoId]);
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'build.branch', $3::jsonb)`, [t.accountId, id, JSON.stringify({ branch: branch(id) })]);
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, parent_run_id, role, runtime, status, execution_mode, dispatch_repo_id, envelope) VALUES ($1, $2, $3, $4, 'plane_publish', 'production', 'succeeded', 'sandbox', $5, $6::jsonb)`,
      [randomUUID(), t.accountId, t.workItemId, id, t.repoId, JSON.stringify({ publish: { attempt_no: 1, outcome: "pr_opened", private_head: privateHead } })],
    );
    return id;
  }

  it("SANDBOX-RERUN-BRANCH-a criterion 9: an item closed after two sandbox runs has both branches deleted, each at its own run's recorded head; the original is deleted only by this sweep", async () => {
    await setItem(A, 46, "merged");
    await builtAndPublished(A, () => "fx/issue-46", HEAD);
    const second = await builtAndPublished(A, (id) => `fx/${id}-g1`, MOVED);
    gh.refs.set("acme/widgets/fx/issue-46", HEAD);
    gh.refs.set(`acme/widgets/fx/${second}-g1`, MOVED);
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 2, left: 0, failed: 0 });
    expect(gh.refs.size).toBe(0);
    expect((await cleanup(A))!.map((o) => o.branch).sort()).toEqual(["fx/issue-46", `fx/${second}-g1`].sort());
  });

  it("SANDBOX-RERUN-BRANCH-a criterion 9: a moved head is left, per branch (run 2's branch moved, run 1's still at its head), and the pairing is never one branch with every run's head", async () => {
    await setItem(A, 47, "closed_unmerged");
    await builtAndPublished(A, () => "fx/issue-47", HEAD);
    const second = await builtAndPublished(A, (id) => `fx/${id}-g1`, MOVED);
    // If the sweep paired the newest branch with run 1's head (or the fixed name with run 2's), one of these two would be deleted or left the wrong way round.
    gh.refs.set("acme/widgets/fx/issue-47", HEAD);
    gh.refs.set(`acme/widgets/fx/${second}-g1`, "c".repeat(40));
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 1, left: 1 });
    expect([...gh.refs.keys()]).toEqual([`acme/widgets/fx/${second}-g1`]);
    expect(await cleanup(A)).toEqual(expect.arrayContaining([{ branch: "fx/issue-47", outcome: "deleted" }, { branch: `fx/${second}-g1`, outcome: "head_changed" }]));
  });

  it("only the two shapes, and only for the run or item that recorded them: a recorded main, another run's branch and another item's number are never deleted", async () => {
    await setItem(A, 46, "merged");
    await runnerRun(A, () => "main", HEAD);
    await runnerRun(A, () => `fx/${OTHER_RUN}-g1`, HEAD);
    await runnerRun(A, () => "fx/issue-99", HEAD);
    for (const b of ["main", `fx/${OTHER_RUN}-g1`, "fx/issue-99"]) gh.refs.set(`acme/widgets/${b}`, HEAD);
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 0, left: 0, recorded: 1 });
    expect(gh.refs.size).toBe(3);
    expect(await cleanup(A)).toEqual([]);
    expect(gh.calls).toEqual([]);
  });

  it("an item GitHub could not be asked about is recorded as retrying with a backoff and listed again only when due; the next pass finishes it", async () => {
    await setItem(A, 47, "merged");
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-47", HEAD);
    gh.down = true;
    const down = await sweep();
    expect(down).toMatchObject({ listed: 1, deleted: 0, recorded: 0, failed: 1 });
    expect(down.nextDueAt).toBe(Date.parse("2026-10-22T12:00:00Z") + 15 * 60_000);
    expect(await rowOf(A)).toEqual([{ state: "retrying", attempts: 1 }]);
    expect(logs.join("\n")).toContain('"branch_cleanup.failed"');
    expect(logs.join("\n")).not.toContain("acme");
    gh.down = false;
    // Backing off: not listed yet.
    expect(await sweep()).toMatchObject({ listed: 0 });
    await dueNow();
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 1, recorded: 1, failed: 0 });
    expect(await rowOf(A)).toEqual([{ state: "final", attempts: 2 }]);
  });

  it("the fifth failed attempt is final (gave_up) and the item is not listed again", async () => {
    await setItem(A, 51, "merged");
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-51", HEAD);
    gh.down = true;
    for (let n = 1; n <= 5; n++) {
      expect(await sweep()).toMatchObject({ listed: 1, failed: 1 });
      await dueNow();
    }
    expect(await rowOf(A)).toEqual([{ state: "final", attempts: 5 }]);
    expect(await cleanup(A)).toEqual([{ branch: "fx/issue-51", outcome: "gave_up" }]);
    expect(await sweep()).toMatchObject({ listed: 0 });
    expect(gh.refs.has("acme/widgets/fx/issue-51")).toBe(true);
  });

  it("a partial failure keeps what was reached: the branch deleted on the first pass is still `deleted` after the retry, not `already_gone`", async () => {
    await setItem(A, 52, "merged");
    const run = await runnerRun(A, (id) => `fx/${id}-g1`, HEAD);
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-52", HEAD);
    gh.refs.set(`acme/widgets/fx/${run}-g1`, HEAD);
    gh.stuck = /^fx\/[0-9a-f-]{36}-g1$/;
    expect(await sweep()).toMatchObject({ deleted: 1, failed: 1 });
    expect(gh.refs.has("acme/widgets/fx/issue-52")).toBe(false);
    gh.stuck = null;
    await dueNow();
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 1, recorded: 1 });
    expect((await cleanup(A))!.sort((x, y) => x.branch.localeCompare(y.branch))).toEqual([{ branch: `fx/${run}-g1`, outcome: "deleted" }, { branch: "fx/issue-52", outcome: "deleted" }].sort((x, y) => x.branch.localeCompare(y.branch)));
  });

  it("permanent failures are final at once: an installation that is gone (no_installation) and a repository that is gone (repo_gone)", async () => {
    await setItem(A, 53, "merged");
    await publishRun(A, HEAD);
    gh.noInstall = true;
    expect(await sweep()).toMatchObject({ listed: 1, recorded: 1, failed: 0 });
    expect(await cleanup(A)).toEqual([{ branch: "fx/issue-53", outcome: "no_installation" }]);
    expect(await sweep()).toMatchObject({ listed: 0 });
    gh.noInstall = false;
    await setItem(B, 54, "merged");
    await publishRun(B, HEAD);
    gh.repoGone = true;
    expect(await sweep()).toMatchObject({ listed: 1, recorded: 1, failed: 0 });
    expect(await cleanup(B)).toEqual([{ branch: "fx/issue-54", outcome: "repo_gone" }]);
  });

  it("stuck items cannot starve the account: 11 items that keep failing and one healthy later item in the same account, the healthy one is cleaned on the second pass", async () => {
    await setItem(A, 9000, "in_progress");
    const items: string[] = [];
    for (let n = 1; n <= 11; n++) {
      const id = randomUUID();
      await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', $4)", [id, A.accountId, A.repoId, 9000 + n]);
      await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [id]);
      await admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest) VALUES ($1, $2, $3, 'acme/widgets-public', $4)", [A.accountId, id, A.repoId, "a".repeat(64)]);
      await admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, envelope) VALUES ($1, $2, $3, 'plane_publish', 'production', 'succeeded', 'sandbox', $4, $5::jsonb)`,
        [randomUUID(), A.accountId, id, A.repoId, JSON.stringify({ publish: { private_head: HEAD } })],
      );
      gh.refs.set(`acme/widgets/fx/issue-${9000 + n}`, HEAD);
      items.push(id);
    }
    // The healthy item is the newest of the account.
    await admin.query("UPDATE work_items SET gh_number = 77, stage = 'merged', updated_at = now() + interval '1 hour' WHERE id = $1", [A.workItemId]);
    await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/']) ON CONFLICT (repo_id) DO NOTHING", [A.repoId, A.accountId]);
    await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-77", HEAD);
    gh.stuck = /^fx\/issue-90\d\d$/;
    const first = await sweep();
    expect(first).toMatchObject({ listed: 10, failed: 10, deleted: 0 });
    expect(gh.refs.has("acme/widgets/fx/issue-77")).toBe(true);
    // The ten that failed are backing off, so the 11th stuck item and the healthy one now fill the window.
    const second = await sweep();
    expect(second).toMatchObject({ listed: 2, deleted: 1, failed: 1 });
    expect(gh.refs.has("acme/widgets/fx/issue-77")).toBe(false);
    expect(await cleanup(A)).toEqual([{ branch: "fx/issue-77", outcome: "deleted" }]);
    expect(items).toHaveLength(11);
  });

  it("reopen then close again: the first close's row does not hide the second; close, sweep, reopen, a new push record, close, sweep deletes the new branch", async () => {
    await setItem(A, 60, "merged");
    await closeMove(A, "merged");
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-60", HEAD);
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 1, recorded: 1 });
    expect(await sweep()).toMatchObject({ listed: 0 });
    // Reopened (legal move: closed_unmerged to in_progress, or closed to triaged), pushed a new branch with a new run, closed again.
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [A.workItemId]);
    expect(await sweep()).toMatchObject({ listed: 0 });
    const run = await runnerRun(A, (id) => `fx/${id}-g1`, MOVED);
    gh.refs.set(`acme/widgets/fx/${run}-g1`, MOVED);
    await admin.query("UPDATE work_items SET stage = 'closed_unmerged' WHERE id = $1", [A.workItemId]);
    await closeMove(A, "closed_unmerged");
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 1, recorded: 1 });
    expect(gh.refs.has(`acme/widgets/fx/${run}-g1`)).toBe(false);
    expect(await rowOf(A)).toEqual([{ state: "final", attempts: 1 }, { state: "final", attempts: 1 }]);
    expect(await sweep()).toMatchObject({ listed: 0 });
  });

  it("works across tenants one item at a time, and an unpaired item or one still open is left alone", async () => {
    await setItem(A, 48, "merged");
    await publishRun(A, HEAD);
    await setItem(B, 48, "closed");
    await publishRun(B, HEAD);
    gh.refs.set("acme/widgets/fx/issue-48", HEAD);
    const unpaired = await seedAccount(admin, randomUUID());
    await setItem(unpaired, 49, "merged", false);
    await publishRun(unpaired, HEAD);
    expect(await sweep()).toMatchObject({ listed: 2, recorded: 2, failed: 0 });
    // Both accounts' items name acme/widgets#48 in this fixture, so the branch goes once and the other finds it gone.
    expect([await cleanup(A), await cleanup(B)].map((o) => o?.[0]?.outcome).sort()).toEqual(["already_gone", "deleted"]);
    expect(await cleanup(unpaired)).toBeUndefined();
  });

  describe("the private copy's pull request", () => {
    const publicIs = (t: SeedRefs, state: string, managed = false) =>
      admin.query("UPDATE plane_pushes SET state = $2, head_sha = COALESCE(head_sha, repeat('c', 40)), tip_sha = COALESCE(tip_sha, repeat('c', 40)), pr_number = COALESCE(pr_number, 5), pr_url = COALESCE(pr_url, 'https://github.com/acme/widgets-public/pull/5'), managed_by_person_at = CASE WHEN $3::boolean THEN now() END WHERE work_item_id = $1", [t.workItemId, state, managed]);
    /** A paired item whose run opened private pull request 3 at HEAD; the public one is in `state`. */
    async function paired(t: SeedRefs, number: number, mode: string, state: string, prState: "open" | "closed" = "open", prSha = HEAD) {
      await setItem(t, number, "merged");
      const run = await runnerRun(t, (id) => `fx/${id}-g1`, HEAD, 3, mode);
      await publicIs(t, state);
      gh.refs.set(`acme/widgets/fx/${run}-g1`, HEAD);
      gh.prs.set(3, { branch: `fx/${run}-g1`, sha: prSha, state: prState });
      return run;
    }
    const pulls = () => gh.calls.filter((c) => c.includes("/pulls") && !c.endsWith("?base"));

    it.each([["runner_verified"], ["runner_local"]])("%s: once the public pull request merged, the open private copy at the recorded head is closed, then its branch is removed; a replay calls nothing", async (mode) => {
      const run = await paired(A, 70, mode, "pr_merged");
      expect(await sweep({ withPr: true })).toMatchObject({ listed: 1, prsClosed: 1, deleted: 1, recorded: 1, failed: 0 });
      expect(gh.prs.get(3)!.state).toBe("closed");
      expect(gh.refs.has(`acme/widgets/fx/${run}-g1`)).toBe(false);
      expect(await cleanup(A)).toEqual([{ branch: "pr:3", outcome: "private_pr_closed" }, { branch: `fx/${run}-g1`, outcome: "deleted" }]);
      // The local-only fence saw exactly the allowlisted A3 and A5 on the private repository, and nothing else.
      if (mode === "runner_local") expect(gh.fenced).toEqual(["GET /repos/acme/widgets/pulls", "PATCH /repos/acme/widgets/pulls/3", "GET /repos/acme/widgets/pulls?base"]);
      else expect(gh.fenced).toEqual([]);
      gh.calls.length = 0;
      expect(await sweep({ withPr: true })).toMatchObject({ listed: 0 });
      expect(gh.calls).toEqual([]);
    });

    it("a public pull request closed unmerged also closes the copy", async () => {
      await paired(A, 71, "runner_local", "pr_closed");
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 1, recorded: 1 });
      expect(gh.prs.get(3)!.state).toBe("closed");
    });

    // D#6 REFUSAL-BUILD-AGAIN-FRESH: a scope-refused record's public pull request is closed (by the cloud), exactly as a person's close.
    it("a scope-refused public record counts as a closed public pull request: the copy is closed too", async () => {
      const restore = await withScopeRefusedSchema(admin); // the later schema, applied by hand for this check
      try {
        await paired(A, 74, "runner_local", "scope_refused");
        expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 1, recorded: 1 });
        expect(gh.prs.get(3)!.state).toBe("closed");
      } finally {
        await restore();
      }
    });

    it("D#1013: a Close reason recorded for the item never reaches a word of the PATCH body that closes its private copy", async () => {
      const SECRET_WORDS = "PEACHSHELL-CLOSE-REASON-WORDS";
      await paired(A, 76, "runner_local", "pr_merged");
      const transitionId = (await admin.query<{ id: string }>("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'needs_human', 'closed', 'control_plane', $3, now()) RETURNING id", [A.accountId, A.workItemId, `close:${randomUUID()}`])).rows[0]!.id;
      await admin.query("INSERT INTO work_item_closings (transition_id, account_id, work_item_id, reason, closed_by) VALUES ($1, $2, $3, $4, NULL)", [transitionId, A.accountId, A.workItemId, SECRET_WORDS]);
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 1 });
      expect(gh.bodies.some((b) => b.includes(SECRET_WORDS))).toBe(false);
    });

    it("an already closed copy is recorded as such and nothing is sent to close it (the branch is still removed)", async () => {
      const run = await paired(A, 72, "runner_local", "pr_merged", "closed");
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 0, deleted: 1, recorded: 1 });
      expect(gh.calls.filter((c) => c.startsWith("PATCH"))).toEqual([]);
      expect(await cleanup(A)).toEqual(expect.arrayContaining([{ branch: "pr:3", outcome: "private_pr_already_closed" }]));
      expect(gh.refs.has(`acme/widgets/fx/${run}-g1`)).toBe(false);
    });

    it("a public pull request that is still open: the copy is NOT closed and the item is retried; once the public one merges, the next due pass closes it", async () => {
      await paired(A, 73, "runner_verified", "pr_opened");
      const first = await sweep({ withPr: true });
      expect(first).toMatchObject({ listed: 1, prsClosed: 0, recorded: 0, failed: 1 });
      expect(gh.prs.get(3)!.state).toBe("open");
      expect(pulls()).toEqual([]);
      expect(logs.join("\n")).not.toContain("pr_close_failed");
      expect(await rowOf(A)).toEqual([{ state: "retrying", attempts: 1 }]);
      await publicIs(A, "pr_merged");
      await dueNow();
      expect(await sweep({ withPr: true })).toMatchObject({ listed: 1, prsClosed: 1, recorded: 1, failed: 0 });
      expect(gh.prs.get(3)!.state).toBe("closed");
    });

    it("a public branch a person took over is left whole, even when its pull request merged: the copy stays open and GitHub is not asked about it", async () => {
      await paired(A, 74, "runner_local", "pr_merged");
      await publicIs(A, "pr_merged", true);
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 0, recorded: 1 });
      expect(gh.prs.get(3)!.state).toBe("open");
      expect(pulls()).toEqual([]);
      expect(gh.fenced.filter((c) => !c.endsWith("?base"))).toEqual([]);
      expect(await cleanup(A)).toEqual(expect.arrayContaining([{ branch: "pr:3", outcome: "private_pr_left_person_managed" }]));
    });

    it("a copy whose head moved since the run recorded it is left open, and so is its branch", async () => {
      const run = await paired(A, 75, "runner_verified", "pr_merged", "open", MOVED);
      gh.refs.set(`acme/widgets/fx/${run}-g1`, MOVED);
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 0, deleted: 0, recorded: 1 });
      expect(gh.prs.get(3)!.state).toBe("open");
      expect(gh.calls.filter((c) => c.startsWith("PATCH"))).toEqual([]);
      expect(await cleanup(A)).toEqual(expect.arrayContaining([{ branch: "pr:3", outcome: "private_pr_left_head_moved" }, { branch: `fx/${run}-g1`, outcome: "head_changed" }]));
    });

    it("the copy is closed even when its branch is left (protected)", async () => {
      const run = await paired(A, 76, "runner_verified", "pr_merged");
      gh.protectedRefs.add(`acme/widgets/fx/${run}-g1`);
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 1, deleted: 0, left: 1, recorded: 1 });
      expect(gh.prs.get(3)!.state).toBe("closed");
      expect(gh.refs.has(`acme/widgets/fx/${run}-g1`)).toBe(true);
    });

    it("only the recorded number is closed: a pull request with another number on the same branch is never touched", async () => {
      const run = await paired(A, 77, "runner_verified", "pr_merged");
      gh.prs.set(9, { branch: `fx/${run}-g1`, sha: HEAD, state: "open" });
      gh.prs.delete(3);
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 0, recorded: 1 });
      expect(gh.prs.get(9)!.state).toBe("open");
      expect(await cleanup(A)).toEqual(expect.arrayContaining([{ branch: "pr:3", outcome: "private_pr_not_found" }]));
    });

    it("a pull request from a fork with the same branch name and number is never closed", async () => {
      await paired(A, 80, "runner_local", "pr_merged");
      gh.prs.get(3)!.fork = "mallory/widgets";
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 0, recorded: 1 });
      expect(gh.prs.get(3)!.state).toBe("open");
      expect(gh.calls.filter((c) => c.startsWith("PATCH"))).toEqual([]);
      expect(await cleanup(A)).toEqual(expect.arrayContaining([{ branch: "pr:3", outcome: "private_pr_not_found" }]));
    });

    it("partial retry: the copy closed on the first pass, its branch delete failed; the next pass sends no second close and finishes the branch", async () => {
      const run = await paired(A, 81, "runner_verified", "pr_merged");
      gh.stuck = /^fx\/[0-9a-f-]{36}-g1$/;
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 1, deleted: 0, failed: 1 });
      expect(gh.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(1);
      gh.stuck = null;
      await dueNow();
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 0, deleted: 1, recorded: 1, failed: 0 });
      expect(gh.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(1);
      // The list is not asked again on the retry: one list call across both passes.
      expect(gh.calls.filter((c) => c.startsWith("GET") && c.endsWith("/pulls"))).toHaveLength(1);
      expect(gh.refs.has(`acme/widgets/fx/${run}-g1`)).toBe(false);
      expect(await cleanup(A)).toEqual([{ branch: "pr:3", outcome: "private_pr_closed" }, { branch: `fx/${run}-g1`, outcome: "deleted" }]);
    });

    it("GitHub down while listing: nothing is recorded as done for the pull request, a fixed code is logged, and the next due pass finishes it", async () => {
      await paired(A, 78, "runner_local", "pr_merged");
      gh.down = true;
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 0, recorded: 0, failed: 1 });
      expect(logs.join("\n")).toContain('"branch_cleanup.pr_close_failed"');
      expect(logs.join("\n")).not.toContain("acme");
      gh.down = false;
      await dueNow();
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 1, recorded: 1, failed: 0 });
      expect(gh.prs.get(3)!.state).toBe("closed");
    });

    it("without a pull request client the sweep does not touch pull requests at all", async () => {
      await paired(A, 79, "runner_verified", "pr_merged");
      expect(await sweep()).toMatchObject({ prsClosed: 0, deleted: 1, recorded: 1 });
      expect(pulls()).toEqual([]);
      expect(gh.prs.get(3)!.state).toBe("open");
    });
  });

  describe("the item's own private issue", () => {
    const closeIssue: IssueCloseOpen = async (target) => open()("item_issue_close", target);
    const run = () => sweepBranchCleanups({ pool: writerPool, signer, github: open(), dependents: closePr, closePr, closeIssue, now: () => Date.parse("2026-10-22T12:00:00Z"), log: (l) => void logs.push(l) });
    const issueCalls = () => gh.calls.filter((c) => c.includes("/issues/"));
    /** A merged paired item with issue `number` open, whose public pull request is in `state`. */
    async function item(number: number, state: string, mode = "runner_verified", kind = "issue", managed = false) {
      await setItem(A, number, "merged");
      await admin.query("UPDATE work_items SET kind = $2 WHERE id = $1", [A.workItemId, kind]);
      await admin.query("UPDATE repos SET execution_mode = $2 WHERE id = $1", [A.repoId, mode]);
      await admin.query("UPDATE plane_pushes SET state = $2, head_sha = repeat('c', 40), tip_sha = repeat('c', 40), pr_number = 5, pr_url = 'https://github.com/acme/widgets-public/pull/5', managed_by_person_at = CASE WHEN $3::boolean THEN now() END WHERE work_item_id = $1", [A.workItemId, state, managed]);
      gh.issues.set(number, { state: "open" });
    }

    it("is closed as completed once the public pull request merged, by the number on the item's row, and a replay calls nothing", async () => {
      await item(201, "pr_merged");
      gh.issues.set(202, { state: "open" });
      expect(await run()).toMatchObject({ listed: 1, issuesClosed: 1, recorded: 1, failed: 0 });
      expect([gh.issues.get(201)!.state, gh.issues.get(202)!.state]).toEqual(["closed", "open"]);
      expect(await cleanup(A)).toEqual([{ branch: "issue:201", outcome: "private_issue_closed" }]);
      expect(issueCalls()).toEqual(["GET /repos/acme/widgets/issues/201", "PATCH /repos/acme/widgets/issues/201"]);
      gh.calls.length = 0;
      expect(await run()).toMatchObject({ listed: 0 });
      expect(gh.calls).toEqual([]);
    });

    it.each([
      ["a public pull request that is still recorded as open (every merge from before the app recorded them)", "pr_opened", "runner_verified", "issue", false],
      ["a public pull request closed unmerged", "pr_closed", "runner_verified", "issue", false],
      ["a branch a person took over", "pr_merged", "runner_verified", "issue", true],
      ["a local-only repository", "pr_merged", "runner_local", "issue", false],
      ["an item that did not come from an issue", "pr_merged", "runner_verified", "feature", false],
    ])("is left alone for %s", async (_why, state, mode, kind, managed) => {
      await item(203, state, mode, kind, managed);
      expect(await run()).toMatchObject({ issuesClosed: 0 });
      expect(issueCalls()).toEqual([]);
      expect(gh.issues.get(203)!.state).toBe("open");
    });

    it("D#1013: a Close reason recorded for the item never reaches a word of the PATCH body that closes its private issue", async () => {
      const SECRET_WORDS = "PEACHSHELL-ISSUE-REASON-WORDS";
      await item(211, "pr_merged");
      const transitionId = (await admin.query<{ id: string }>("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'needs_human', 'closed', 'control_plane', $3, now()) RETURNING id", [A.accountId, A.workItemId, `close:${randomUUID()}`])).rows[0]!.id;
      await admin.query("INSERT INTO work_item_closings (transition_id, account_id, work_item_id, reason, closed_by) VALUES ($1, $2, $3, $4, NULL)", [transitionId, A.accountId, A.workItemId, SECRET_WORDS]);
      expect(await run()).toMatchObject({ issuesClosed: 1 });
      expect(gh.bodies.some((b) => b.includes(SECRET_WORDS))).toBe(false);
    });

    it.each([
      ["an issue that is already closed", { state: "closed" as const }, "private_issue_already_closed"],
      ["a number that is a pull request", { state: "open" as const, pull: true as const }, "private_issue_not_found"],
      ["a number that is gone", undefined, "private_issue_not_found"],
    ])("records %s and writes nothing", async (_what, there, outcome) => {
      await item(205, "pr_merged");
      if (there) gh.issues.set(205, there);
      else gh.issues.delete(205);
      expect(await run()).toMatchObject({ issuesClosed: 0, recorded: 1 });
      expect(await cleanup(A)).toEqual([{ branch: "issue:205", outcome }]);
      expect(issueCalls()).toEqual(["GET /repos/acme/widgets/issues/205"]);
    });

    it.each([["the app's role", () => appPool], ["the run writer's role", () => writerPool]])("is closed after the app's own queue merge with the delivery lost (%s), and the delivery's write after it changes nothing", async (_who, pool) => {
      await item(207, "pr_opened");
      await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
      await withTenant(pool(), A.accountId, (c) => recordQueueMerge(c, A.workItemId, randomUUID(), new Date("2026-10-22T11:00:00Z"), 5, true));
      expect((await admin.query("SELECT state FROM plane_pushes WHERE work_item_id = $1", [A.workItemId])).rows).toEqual([{ state: "pr_merged" }]);
      expect(await withTenant(appPool, A.accountId, (c) => recordPublicMerge(c, { accountId: A.accountId, workItemId: A.workItemId, codeRepo: "acme/widgets-public", prNumber: 5, intoDefault: true }))).toBe(false);
      expect(await run()).toMatchObject({ issuesClosed: 1 });
      expect(gh.issues.get(207)!.state).toBe("closed");
    });

    it("the app's own merge of another pull request than the record names leaves the record as it is", async () => {
      await item(209, "pr_opened");
      await withTenant(appPool, A.accountId, (c) => recordQueueMerge(c, A.workItemId, randomUUID(), new Date("2026-10-22T11:00:00Z"), 6, true));
      expect((await admin.query("SELECT state FROM plane_pushes WHERE work_item_id = $1", [A.workItemId])).rows).toEqual([{ state: "pr_opened" }]);
    });

    it("the app's own merge leaves a record alone that a person took over, or that names another repository than the pairing", async () => {
      await item(208, "pr_opened", "runner_verified", "issue", true);
      await withTenant(appPool, A.accountId, (c) => recordQueueMerge(c, A.workItemId, randomUUID(), new Date("2026-10-22T11:00:00Z"), 5, true));
      await admin.query("UPDATE plane_pushes SET managed_by_person_at = NULL WHERE work_item_id = $1", [A.workItemId]);
      await admin.query("UPDATE repo_pairing SET code_repo = 'acme/another' WHERE repo_id = $1", [A.repoId]);
      await withTenant(appPool, A.accountId, (c) => recordQueueMerge(c, A.workItemId, randomUUID(), new Date("2026-10-22T11:00:00Z"), 5, true));
      expect((await admin.query("SELECT state FROM plane_pushes WHERE work_item_id = $1", [A.workItemId])).rows).toEqual([{ state: "pr_opened" }]);
    });

    async function parentOf(child: string, number: number): Promise<string> {
      const parent = (await admin.query("INSERT INTO work_items (account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, 'issue', 'internal', $3) RETURNING id", [A.accountId, A.repoId, number])).rows[0].id as string;
      await admin.query("UPDATE work_items SET parent_id = $2 WHERE id = $1", [child, parent]);
      gh.issues.set(number, { state: "open" });
      return parent;
    }

    it("a planned child's merge touches no issue: it has none of its own, and the parent's stays open", async () => {
      gh.issues.set(210, { state: "open" });
      await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'runner_verified' WHERE id = $1", [A.repoId]);
      const parent = (await admin.query("INSERT INTO work_items (account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, 'issue', 'internal', 210) RETURNING id", [A.accountId, A.repoId])).rows[0].id as string;
      // Only a person's approval may create a planned child; a replica session stands in for that here.
      await admin.query("SET session_replication_role = replica");
      const child = (await admin.query("INSERT INTO work_items (account_id, repo_id, kind, provenance, parent_id, planned_pr_key) VALUES ($1, $2, 'issue', 'internal', $3, 'api') RETURNING id", [A.accountId, A.repoId, parent])).rows[0].id as string;
      await admin.query("SET session_replication_role = DEFAULT");
      await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [child]);
      await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/']) ON CONFLICT (repo_id) DO NOTHING", [A.repoId, A.accountId]);
      await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: child, repoId: A.repoId }));
      await admin.query("UPDATE plane_pushes SET state = 'pr_merged', head_sha = repeat('c', 40), tip_sha = repeat('c', 40), pr_number = 5, pr_url = 'https://github.com/acme/widgets-public/pull/5' WHERE work_item_id = $1", [child]);
      expect(await run()).toMatchObject({ listed: 1, issuesClosed: 0 });
      expect(issueCalls()).toEqual([]);
      expect(gh.issues.get(210)!.state).toBe("open");
    });

    it("a child with an issue of its own closes only that one, and the parent's stays open", async () => {
      await item(213, "pr_merged");
      await parentOf(A.workItemId, 212);
      expect(await run()).toMatchObject({ issuesClosed: 1 });
      expect([gh.issues.get(212)!.state, gh.issues.get(213)!.state]).toEqual(["open", "closed"]);
      expect(issueCalls()).toEqual(["GET /repos/acme/widgets/issues/213", "PATCH /repos/acme/widgets/issues/213"]);
    });

    it("is retried after a failed call, with a fixed code logged", async () => {
      await item(206, "pr_merged");
      gh.issuesDown = true;
      expect(await run()).toMatchObject({ issuesClosed: 0, recorded: 0, failed: 1 });
      expect(logs.join("\n")).toContain('"branch_cleanup.issue_close_failed"');
      expect(logs.join("\n")).not.toContain("acme");
      gh.issuesDown = false;
      await dueNow();
      expect(await run()).toMatchObject({ issuesClosed: 1, recorded: 1, failed: 0 });
    });
  });

  describe("a branch other pull requests are stacked on", () => {
    const kept = async (t: SeedRefs) => (await rowOf(t)).at(-1);
    /** A merged sandbox item whose branch is the base of an open pull request (#9, the piece stacked on it). */
    async function parentWithChild(number: number) {
      await setItem(A, number, "merged");
      await publishRun(A, HEAD);
      gh.refs.set(`acme/widgets/fx/issue-${number}`, HEAD);
      gh.prs.set(9, { branch: "fx/child", sha: MOVED, state: "open", base: `fx/issue-${number}` });
    }

    it("is kept while that pull request is open, costs no attempt however long that is, and is deleted once it has moved off", async () => {
      await parentWithChild(71);
      for (let pass = 0; pass < 7; pass++) {
        expect(await sweep()).toMatchObject({ listed: 1, deleted: 0, left: 1, recorded: 0, failed: 0, nextDueAt: Date.parse("2026-10-22T13:00:00Z") });
        await dueNow();
      }
      expect(gh.refs.has("acme/widgets/fx/issue-71")).toBe(true);
      expect(gh.calls.filter((c) => c.startsWith("DELETE /repos/"))).toEqual([]);
      expect(await kept(A)).toEqual({ state: "retrying", attempts: 1 });
      expect(await cleanup(A)).toEqual([]);
      expect(logs.map((l) => JSON.parse(l) as object)).toContainEqual({ event: "branch_cleanup.kept", work_item_id: A.workItemId, why: "open_dependent" });
      // Failures from before the wait are not carried through it, and a branch kept for days is asked about once a day.
      await admin.query("UPDATE branch_cleanups SET attempts = 4, created_at = now() - interval '4 days' WHERE work_item_id = $1", [A.workItemId]);
      await sweep();
      expect(await kept(A)).toEqual({ state: "retrying", attempts: 1 });
      const hours = (await admin.query<{ h: number }>("SELECT (extract(epoch FROM next_attempt_at - now()) / 3600)::float8 AS h FROM branch_cleanups WHERE work_item_id = $1", [A.workItemId])).rows[0]!.h;
      expect(hours).toBeGreaterThan(23);
      await dueNow();
      gh.prs.get(9)!.base = "main";
      expect(await sweep()).toMatchObject({ listed: 1, deleted: 1, recorded: 1, failed: 0 });
      expect(gh.refs.size).toBe(0);
      expect(await cleanup(A)).toEqual([{ branch: "fx/issue-71", outcome: "deleted" }]);
    });

    it("is deleted once that pull request is closed", async () => {
      await parentWithChild(72);
      expect(await sweep()).toMatchObject({ deleted: 0, left: 1 });
      gh.prs.get(9)!.state = "closed";
      await dueNow();
      expect(await sweep()).toMatchObject({ deleted: 1, recorded: 1 });
    });

    it("is kept when GitHub cannot say what is stacked on it, and never given up", async () => {
      await setItem(A, 73, "merged");
      await publishRun(A, HEAD);
      gh.refs.set("acme/widgets/fx/issue-73", HEAD);
      gh.listDown = true;
      for (let pass = 0; pass < 6; pass++) {
        expect(await sweep()).toMatchObject({ listed: 1, deleted: 0, left: 1, failed: 0 });
        await dueNow();
      }
      expect(await kept(A)).toEqual({ state: "retrying", attempts: 1 });
      expect(logs.map((l) => JSON.parse(l) as object)).toContainEqual({ event: "branch_cleanup.kept", work_item_id: A.workItemId, why: "dependents_unreadable" });
      gh.listDown = false;
      expect(await sweep()).toMatchObject({ deleted: 1, recorded: 1 });
    });

    it("is kept when the sweep has no client to ask with", async () => {
      await setItem(A, 74, "merged");
      await publishRun(A, HEAD);
      gh.refs.set("acme/widgets/fx/issue-74", HEAD);
      expect(await sweepBranchCleanups({ pool: writerPool, signer, github: open(), log: () => undefined })).toMatchObject({ deleted: 0, left: 1 });
      expect(gh.refs.size).toBe(1);
    });

    it("a sandbox build's private pull request, recorded by its publish, is closed once the public one merged", async () => {
      await setItem(A, 75, "merged");
      const build = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4)", [build, A.accountId, A.workItemId, A.repoId]);
      await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'plane.private_pr', $3::jsonb)", [A.accountId, build, JSON.stringify({ outcome: "opened", pr: 8 })]);
      await publishRun(A, HEAD);
      await admin.query("UPDATE agent_runs SET parent_run_id = $2 WHERE work_item_id = $1 AND role = 'plane_publish'", [A.workItemId, build]);
      await admin.query("UPDATE plane_pushes SET state = 'pr_merged', code = NULL, pr_number = 5, pr_url = 'https://github.com/acme/widgets-public/pull/5' WHERE work_item_id = $1", [A.workItemId]);
      gh.refs.set("acme/widgets/fx/issue-75", HEAD);
      gh.prs.set(8, { branch: "fx/issue-75", sha: HEAD, state: "open" });
      expect(await sweep({ withPr: true })).toMatchObject({ prsClosed: 1, deleted: 1, recorded: 1, failed: 0 });
      expect(gh.prs.get(8)!.state).toBe("closed");
      expect((await cleanup(A))!.map((o) => o.outcome)).toEqual(["private_pr_closed", "deleted"]);
    });
  });

  it("with no signing key the pass lists nothing, calls nothing and records nothing; the items stay for when it is set", async () => {
    await setItem(A, 50, "merged");
    await publishRun(A, HEAD);
    gh.refs.set("acme/widgets/fx/issue-50", HEAD);
    expect(await sweep({ signer: null })).toEqual({ configured: false, listed: 0, deleted: 0, left: 0, prsClosed: 0, issuesClosed: 0, recorded: 0, failed: 0, nextDueAt: null });
    expect(gh.calls).toEqual([]);
    expect(await cleanup(A)).toBeUndefined();
    expect(await sweep()).toMatchObject({ listed: 1, deleted: 1 });
  });
});

/** D#598 P1f-5d-ui: every outcome the sweep records for a branch has a sentence on the item's activity read. A new member of the union fails the typecheck here until it is listed. */
describe("branch cleanup outcomes have sentences", () => {
  const RECORDED: Record<BranchDeleteOutcome | "no_installation" | "gave_up", true> = { deleted: true, already_gone: true, head_changed: true, protected: true, default_branch: true, repo_gone: true, no_installation: true, gave_up: true };
  it.each(Object.keys(RECORDED))("%s", (outcome) => {
    expect(BRANCH_CLEANUP_SENTENCE[outcome]).toMatch(/^Branch cleanup .+\.$/);
  });
});

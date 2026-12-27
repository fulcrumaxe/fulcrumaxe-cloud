/** [pg] The hold from held to merged, through the real gate: the rows a run leaves, the approval as it is now, and the records that carry a pass. */
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkCommandDigest } from "@fulcrumaxe/runner-protocol";
import type { Pool } from "pg";
import { runMergeGateForItem } from "../../src/review/mergeGateRun.js";
import { discussingItem } from "../plan/helpers/panelFixtures.js";
import { seedAccount, seedRepo } from "./helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";
import { fakeGitHubRest, freshRepo } from "../review/helpers/fakeGitHubRest.js";

const h = pgHarness();
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const green = { name: "ci", status: "completed", conclusion: "success" };
const running = { name: "ci", status: "in_progress", conclusion: null };

interface Result {
  exit?: number | null;
  sha?: string | null;
  reason?: string;
  /** The job carried a check and nothing came back. */
  nothing?: boolean;
  runner?: "owner" | "member";
  protocol?: number | null;
  noCommit?: boolean;
  preRules?: boolean;
  noRepo?: boolean;
}

async function world() {
  const accountId = randomUUID();
  const repoId = randomUUID();
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'sandbox', settings = '{\"autoMerge\":true}'::jsonb WHERE id = $1", [repoId]);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'pr_opened', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
  const body = "1. The footer shows the year.";
  await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', '{\"acceptance_files\":[\"*\",\"src/**\"]}')", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex")]);
  for (const role of ["code-reviewer", "acceptance-tester"]) {
    await h.admin.query(
      `INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha, execution_mode) VALUES ($1, $2, $3, 'production', 'succeeded', '{"verdict":"pass"}'::jsonb, $4, 'sandbox')`,
      [accountId, workItemId, role, HEAD],
    );
  }
  const runners: Record<string, string> = {};
  const users: Record<string, string> = {};
  for (const role of ["owner", "member"]) {
    const userId = randomUUID();
    users[role] = userId;
    runners[role] = randomUUID();
    const k = randomUUID().replace(/-/g, "").padEnd(43, "k");
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@fixture.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)", [accountId, userId, role]);
    await h.admin.query("INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, $4::jsonb, $5, 'subscription')", [runners[role], accountId, userId, JSON.stringify({ kty: "OKP", crv: "Ed25519", x: k }), k]);
  }
  let version = 0;
  /** A new approval, as the one writer appends them. `argv` null: an approval that names no check. */
  const approve = async (argv: string[] | null, setAside = false) => {
    version += 1;
    await h.admin.query(
      `INSERT INTO repo_runner_sandbox_allowances (account_id, repo_id, version, entries, set_sha256, set_aside, approved_by, check_argv, check_dev_shell, check_timeout_s)
       VALUES ($1, $2, $3, '[]'::jsonb, $4, $5, $6, $7, $8, $9)`,
      [accountId, repoId, version, "0".repeat(64), setAside, users.owner, argv, argv && false, argv && 600],
    );
  };
  await approve(["make", "test"]);
  let at = Date.now() - 600_000;
  /** One executor run's records, its digest computed from the check in its own signed job, which is built from the approval in force. */
  const run = async (o: Result = {}) => {
    const id = randomUUID();
    const approved = (await h.admin.query("SELECT check_argv, check_dev_shell, check_timeout_s FROM repo_runner_sandbox_allowances WHERE repo_id = $1 AND check_argv IS NOT NULL ORDER BY version DESC LIMIT 1", [repoId])).rows[0];
    const job = { job: { check: { argv: approved.check_argv, dev_shell: approved.check_dev_shell, timeout_s: approved.check_timeout_s } } };
    // Replica role: the claim's own columns are written directly here.
    await h.admin.query("SET session_replication_role = replica");
    try {
      await h.admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id, job_signed, runner_id, lease_generation, runner_protocol_version, check_rules, created_at)
         VALUES ($1, $2, $3, 'executor', 'runner', 'failed', $4, $5::jsonb, $6, 1, $7, $8, $9)`,
        [id, accountId, workItemId, o.noRepo ? null : repoId, JSON.stringify(job), runners[o.runner ?? "owner"], o.protocol === undefined ? 34 : o.protocol, o.preRules ? null : 1, new Date((at += 1000))],
      );
    } finally {
      await h.admin.query("SET session_replication_role = origin");
    }
    if (o.noCommit) await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)", [accountId, id, JSON.stringify({ to: "failed", failureReason: "no_commit" })]);
    if (o.nothing) return;
    const stored = (await h.admin.query("SELECT job_signed->'job'->'check' AS c FROM agent_runs WHERE id = $1", [id])).rows[0].c;
    await h.admin.query(
      `INSERT INTO run_checks (account_id, run_id, exit_code, timed_out, duration_ms, summary, reason, head_sha, command_sha256, lease_generation)
       VALUES ($1, $2, $3, false, 1, '', $4, $5, $6, 1)`,
      [accountId, id, o.exit === undefined ? 0 : o.exit, o.reason ?? null, o.sha === undefined ? HEAD : o.sha, checkCommandDigest(stored)],
    );
  };
  const gh = freshRepo({ headSha: HEAD, checks: { [HEAD]: [green] }, requiredContexts: [green.name] });
  /** What happens at the next status write: GitHub refuses it, it does not answer, or something lands right after it. */
  const statusFault: { mode?: "refused" | "lost"; after?: () => Promise<unknown> } = {};
  const inner = fakeGitHubRest(gh);
  const statusHttp: typeof inner = {
    async request(req) {
      const write = req.method === "POST" && req.path.includes("/statuses/");
      if (write && statusFault.mode === "lost") throw new Error("lost");
      if (write && statusFault.mode === "refused") return { status: 422, body: { message: "no" } };
      const answer = await inner.request(req);
      const after = statusFault.after;
      if (write && after !== undefined) {
        delete statusFault.after;
        await after();
      }
      return answer;
    },
  };
  const gate = async (pool: Pool = h.runWriterPool) => {
    const out = await runMergeGateForItem({ pool, repoVisibility: async () => "private" as const, http: statusHttp, localReviewOptIn: { enabled: async () => false } }, { accountId, workItemId, prNumber: gh.prNumber });
    return out.outcome === "ready_human_merges" ? out.reasons.join(",") : out.outcome;
  };
  const mergeOnly = (from: string) =>
    h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha) VALUES ($1, $2, 'review_verdicts', $3, 'merge_only_recheck', $4, $5)", [accountId, workItemId, `merge_only:${HEAD}`, [`from_${from}`], HEAD]);
  const refresh = (from: string, overlap: boolean) =>
    h.admin.query("SET session_replication_role = replica").then(() =>
      h.admin.query("INSERT INTO head_refreshes (account_id, repo_id, work_item_id, entry_id, from_sha, to_sha, base_sha, files_overlap) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [accountId, repoId, workItemId, randomUUID(), from, HEAD, "f".repeat(40), overlap])
        .finally(() => h.admin.query("SET session_replication_role = origin")));
  const pending = () => (gh.checks[HEAD] = [running]);
  const passes = () => (gh.checks[HEAD] = [green]);
  const status = () => gh.statuses[HEAD]?.["fulcrumaxe/review"];
  const said = async () => (await h.admin.query("SELECT code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'review_status' AND starts_with(dedupe_key, 'held:') ORDER BY seq", [workItemId])).rows.map((r) => r.code);
  const asks = async () => (await h.admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'platform_check' AND starts_with(dedupe_key, 'held:status:')", [workItemId])).rows.length;
  return { statusFault, said, asks, status, gh, run, gate, approve, mergeOnly, refresh, pending, passes };
}

describe("the check hold through the merge gate [pg]", () => {
  it("failed: held, then merged once a pass stands on the head", async () => {
    const w = await world();
    await w.run({ exit: 1 });
    expect(await w.gate()).toBe("check_failed");
    expect(w.gh.merges).toEqual([]);
    await w.run();
    expect(await w.gate()).toBe("merged");
  });

  it.each([
    ["not run", { exit: null, reason: "start_failed", sha: null }],
    ["missing", { nothing: true }],
  ] as const)("%s: held while the repository's checks are not green, then merged when they are", async (_name, result) => {
    const w = await world();
    w.pending();
    await w.run(result);
    expect(await w.gate()).toBe("ci_not_green,check_not_run");
    w.passes();
    expect(await w.gate()).toBe("merged");
  });

  it("a pass without a commit from a current runner is not run, and an older runner's says nothing", async () => {
    const w = await world();
    w.pending();
    await w.run({ sha: null, protocol: 33 });
    expect(await w.gate()).toBe("ci_not_green");
    await w.run({ sha: null });
    expect(await w.gate()).toBe("ci_not_green,check_not_run");
    await w.run();
    w.passes();
    expect(await w.gate()).toBe("merged");
  });

  it("an older runner's failure has its own reason, and a later pass on the head releases it", async () => {
    const w = await world();
    await w.run({ exit: 1, sha: null, protocol: 33 });
    expect(await w.gate()).toBe("check_failed_old_runner");
    await w.run();
    expect(await w.gate()).toBe("merged");
  });

  it("a failure without a commit after a pass on the head holds until a later pass", async () => {
    const w = await world();
    await w.run();
    await w.run({ exit: 1, sha: null });
    expect(await w.gate()).toBe("check_failed");
    await w.run();
    expect(await w.gate()).toBe("merged");
  });

  it("a pass from a runner a plain member registered changes nothing", async () => {
    const w = await world();
    await w.run({ exit: 1 });
    await w.run({ runner: "member" });
    expect(await w.gate()).toBe("check_failed");
  });

  it("a corrected command releases an old failure with its next pass, not before", async () => {
    const w = await world();
    await w.run({ exit: 1 });
    await w.approve(["make", "check"]);
    expect(await w.gate()).toBe("check_failed");
    await w.run();
    expect(await w.gate()).toBe("merged");
  });

  it("an approval without a check ends the hold; permissions set aside do not", async () => {
    const w = await world();
    await w.run({ exit: 1 });
    await w.approve(["make", "test"], true);
    expect(await w.gate()).toBe("check_failed");
    await w.approve(null);
    expect(await w.gate()).toBe("merged");
  });

  it("an approval that cannot be read merges nothing", async () => {
    const w = await world();
    await w.run({ exit: 1 });
    const unreadable = new Proxy(h.runWriterPool, {
      get: (pool, key) => {
        if (key !== "connect") return Reflect.get(pool, key, pool) as unknown;
        return async () => {
          const client = await pool.connect();
          const query = client.query.bind(client) as (...a: unknown[]) => unknown;
          return Object.assign(Object.create(client) as object, {
            query: (...a: unknown[]) => (String(a[0]).includes("repo_runner_sandbox_allowances") ? Promise.reject(new Error("unreadable")) : query(...a)),
            release: client.release.bind(client),
          });
        };
      },
    });
    await expect(w.gate(unreadable as Pool)).rejects.toThrow("unreadable");
    expect(w.gh.merges).toEqual([]);
  });

  it.each([
    ["a merge-only re-check", async (w: Awaited<ReturnType<typeof world>>) => void (await w.mergeOnly(OLD))],
    ["a refresh whose files did not overlap", async (w: Awaited<ReturnType<typeof world>>) => void (await w.refresh(OLD, false))],
  ])("a pass carries over %s, and a failure on the refreshed head beats it", async (_name, carry) => {
    const w = await world();
    await w.run({ exit: 1, sha: "c".repeat(40) });
    await w.run({ sha: OLD });
    expect(await w.gate()).toBe("check_failed");
    await carry(w);
    await w.run({ exit: 1 });
    expect(await w.gate()).toBe("check_failed");
    const clean = await world();
    await clean.run({ exit: 1, sha: "c".repeat(40) });
    await clean.run({ sha: OLD });
    await carry(clean);
    expect(await clean.gate()).toBe("merged");
  });

  it("a refresh whose files overlapped the change carries nothing", async () => {
    const w = await world();
    await w.run({ exit: 1, sha: "c".repeat(40) });
    await w.run({ sha: OLD });
    await w.refresh(OLD, true);
    expect(await w.gate()).toBe("check_failed");
  });

  it("counts a run with no recorded repository, and not one that ended with no commit or predates the rules", async () => {
    const quiet = await world();
    await quiet.run({ exit: 1, noCommit: true });
    await quiet.run({ exit: 1, preRules: true });
    expect(await quiet.gate()).toBe("merged");
    const w = await world();
    await w.run({ exit: 1, noRepo: true });
    expect(await w.gate()).toBe("check_failed");
  });

  it("says the hold on the commit over an earlier success, and success again once it is lifted", async () => {
    const w = await world();
    w.gh.requiredContexts = [green.name, "fulcrumaxe/review"];
    expect(await w.gate()).toBe("merged");
    const held = await world();
    held.gh.requiredContexts = [green.name, "fulcrumaxe/review"];
    held.gh.statuses[HEAD] = { "fulcrumaxe/review": "success" };
    await held.run({ exit: 1 });
    // Our own mark is not read as the repository's checks being unfinished.
    expect(await held.gate()).toBe("check_failed");
    expect(held.status()).toBe("failure");
    await held.run();
    expect(await held.gate()).toBe("merged");
    expect(held.status()).toBe("success");
  });

  it("a check not run reads pending, unless a required check of the repository's own stands in", async () => {
    const w = await world();
    w.pending();
    await w.run({ nothing: true });
    expect(await w.gate()).toBe("ci_not_green,check_not_run");
    expect(w.status()).toBe("pending");
    w.passes();
    expect(await w.gate()).toBe("merged");
    expect(w.status()).toBe("success");
  });


  it("writes the hold over a success it posted while a failed result was arriving", async () => {
    const w = await world();
    w.statusFault.after = () => w.run({ exit: 1 });
    expect(await w.gate()).toBe("check_failed");
    expect(w.status()).toBe("failure");
  });

  it.each(["refused", "lost"] as const)("records a hold's status GitHub %s, asks the gate again, and the gate goes on", async (mode) => {
    const w = await world();
    await w.run({ exit: 1 });
    w.statusFault.mode = mode;
    expect(await w.gate()).toBe("check_failed");
    expect(await w.said()).toEqual(["held_write_failed"]);
    expect(await w.asks()).toBe(1);
    delete w.statusFault.mode;
    expect(await w.gate()).toBe("check_failed");
    expect(w.status()).toBe("failure");
    expect(await w.said()).toEqual(["held_write_failed", "held_written"]);
  });


  it("does not record a hold as lifted when the success that lifts it is not taken, and asks again", async () => {
    const w = await world();
    await w.run({ exit: 1 });
    expect(await w.gate()).toBe("check_failed");
    await w.run();
    // CI still running, so the lift itself merges nothing.
    w.pending();
    w.statusFault.mode = "refused";
    await w.gate();
    expect(await w.said()).toEqual(["held_written", "held_write_failed"]);
    expect(await w.asks()).toBe(1);
    delete w.statusFault.mode;
    await w.gate();
    expect(w.status()).toBe("success");
    expect((await w.said()).at(-1)).toBe("held_lifted");
  });

});

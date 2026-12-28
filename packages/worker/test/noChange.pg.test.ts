import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { RunPullRequestError, type BranchState, type RunPullRequestPort } from "@fx/runner-cloud";
import { buildChangedNothing, recordNoChange } from "../src/noChange.js";

/** [pg] A build that changed no file: only the cloud's read of the branch says so, and only a follow-up closes by itself. */
describe("a build that changed nothing [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  const absent: BranchState = { exists: false, headOid: null, aheadBy: null, defaultBranch: "main" };
  const at = (aheadBy: number | null): BranchState => ({ exists: true, headOid: "b".repeat(40), aheadBy, defaultBranch: "main" });
  function port(state: BranchState | Error, empty = false): { port: RunPullRequestPort; reads: () => number } {
    let reads = 0;
    const fake = {
      defaultBranch: async () => "main",
      branchState: async () => {
        reads++;
        if (state instanceof Error) throw state;
        return state;
      },
      onlyEmptyCommits: async () => empty,
    } as unknown as RunPullRequestPort;
    return { port: fake, reads: () => reads };
  }

  async function build(o: { envelope?: Record<string, unknown>; runtime?: string; status?: string } = {}): Promise<SeedRefs & { run: string }> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE work_items SET stage = 'in_progress', gh_number = 7 WHERE id = $1", [a.workItemId]);
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    const run = (await admin.query<{ id: string }>(
      "INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, dispatch_repo_id, envelope) VALUES ($1, $2, 'executor', $3, $4, $5, $6::jsonb) RETURNING id",
      [a.accountId, a.workItemId, o.runtime ?? "production", o.status ?? "succeeded", a.repoId, JSON.stringify(o.envelope ?? { verdict: "done", summary: "s" })],
    )).rows[0]!.id;
    return { ...a, run };
  }
  const judge = (a: SeedRefs & { run: string }, p: RunPullRequestPort | undefined) => buildChangedNothing(appPool, { ...(p ? { port: p } : {}), sleep: async () => {} }, a.accountId, a.run);

  it("a branch with no commit, or only empty ones, changed nothing; one with files did", async () => {
    const a = await build();
    // No commit at all is nothing to do only when the agent said so (a commit that failed looks the same).
    expect(await judge(a, port(at(0)).port)).toBe(false);
    expect(await judge(await build({ envelope: { verdict: "done", no_change: "Already true." } }), port(at(0)).port)).toBe(true);
    expect(await judge(a, port(at(1), true).port)).toBe(true);
    expect(await judge(a, port(at(1), false).port)).toBe(false);
    expect(await judge(a, port(at(null), true).port)).toBe(false);
    expect(await judge(a, undefined)).toBe(false);
  });

  it("with nothing pushed at all it also needs the agent to say so: a lost push is never read as nothing to do", async () => {
    expect(await judge(await build(), port(absent).port)).toBe(false);
    expect(await judge(await build({ envelope: { verdict: "done", no_change: "Already true." } }), port(absent).port)).toBe(true);
  });

  it("a run that did not say it finished, or could not fix, is never read as nothing to do", async () => {
    for (const envelope of [{ verdict: "fail", summary: "the branch moved" }, { verdict: "done", cannot_fix: "the finding is wrong" }, {}]) expect(await judge(await build({ envelope }), port(at(0)).port)).toBe(false);
  });

  it("a read that may pass is tried three times, a refusal once, and neither decides anything", async () => {
    const a = await build();
    const blip = port(new RunPullRequestError("unavailable", 503));
    expect(await judge(a, blip.port)).toBe(false);
    expect(blip.reads()).toBe(3);
    const refused = port(new RunPullRequestError("rejected", 403));
    expect(await judge(a, refused.port)).toBe(false);
    expect(refused.reads()).toBe(1);
  });

  it("a runner run is judged by what `done` recorded on it", async () => {
    const ended = async (detail: string, envelope: Record<string, unknown>): Promise<boolean> => {
      const a = await build({ runtime: "runner", status: "failed", envelope });
      await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)", [a.accountId, a.run, JSON.stringify({ to: "failed", failureReason: "no_commit", detail })]);
      return judge(a, undefined);
    };
    expect(await ended("no_file_change", { verdict: "done" })).toBe(true);
    expect(await ended("no_branch", { verdict: "done" })).toBe(false);
    expect(await ended("no_branch", { verdict: "done", no_change: "Already true." })).toBe(true);
    expect(await ended("scope", { verdict: "done" })).toBe(false);
  });

  it("an ordinary item goes to a person and is not closed", async () => {
    const a = await build();
    let asked = 0;
    const out = await recordNoChange(appPool, a.accountId, { workItemId: a.workItemId, runId: a.run }, async () => (asked++, { status: "recorded", stage: "needs_human" }));
    expect(out).toBe("needs_person");
    expect(asked).toBe(1);
    expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [a.workItemId])).rows[0].stage).toBe("in_progress");
  });
});

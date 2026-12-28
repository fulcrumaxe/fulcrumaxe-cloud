import { forgeIntake } from "@fx/db/src/forgeIntake.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedF2, type F2Fixture } from "@fx/db/test/helpers/members.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { RunnerHttpError, listPickerRepos, placeProjectRoute, switchProjectRoute, type RunnerCloudDeps } from "../src/index.js";
import { harness, type Harness } from "./helpers.js";

// These cases are about what the engine does; with nothing new taken (forgeIntake.ts) most could not begin.
forgeIntake.open = true;

/**
 * [pg] D#845 FU-427: a machine that runs one project switches to another repo, and nothing is deleted. The old project keeps its setup, its plan and its queued work and has no placement;
 * its tick and its place on the machine's list go, and a stop (never a delete) is queued when the machine ran its engine. The new repo takes the placement, the list entry, the tick and a setup.
 */
describe("switching a machine's project [pg]", () => {
  let h: Harness;
  let seq = 8_700_000 + Math.floor(Math.random() * 100_000);
  const accounts: F2Fixture[] = [];
  const vis: Partial<RunnerCloudDeps> = { repoVisibility: async () => "private" };

  beforeAll(async () => {
    h = await harness();
  });
  afterAll(async () => {
    for (const a of accounts) {
      await h.admin.query("DELETE FROM engine_sessions WHERE account_id = $1", [a.accountId]);
      await h.admin.query("DELETE FROM engine_repo_quota WHERE account_id = $1", [a.accountId]);
    }
    await h.close();
  });

  /** An account with two repos, one machine, and the first repo placed on it through the real place route (so its setup, tick and list entry are the real ones). */
  async function world(o: { quantity?: number } = {}) {
    const a = await seedF2(h.admin);
    accounts.push(a);
    await h.admin.query("UPDATE accounts SET engine_quantity = $2, stripe_subscription_status = 'active' WHERE id = $1", [a.accountId, o.quantity ?? 5]);
    const repo = async (name: string): Promise<string> => {
      const id = randomUUID();
      await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', $4, 'sandbox')", [id, a.accountId, ++seq, name]);
      return id;
    };
    const machine = async (): Promise<string> => {
      const id = await insertRunner(h.admin, a.accountId, a.o1, {});
      await h.admin.query("UPDATE runners SET protocol_version = 22, model_auth_present = true, last_seen_at = now() WHERE id = $1", [id]);
      await h.admin.query("INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine, host_mem_avail_mb, host_disk_free_mb, host_setups_running, host_load_at) VALUES ($1, $2, 'linux', 'x64', 16, 8, 'os_sandbox', 9000, 50000, 0, now())", [id, a.accountId]);
      return id;
    };
    const w = { a, r1: await repo("preview-fixture"), r2: await repo("widgets"), r3: await repo("gadgets"), m1: await machine(), m2: await machine() };
    const placed = await placeProjectRoute(h.deps({ ...vis, repoIsNew: async () => "new" }), { accountId: a.accountId, userId: a.o1 }, w.r1, { kind: "existing", runner_id: w.m1 });
    expect(placed.status).toBe(201);
    return w;
  }
  type World = Awaited<ReturnType<typeof world>>;

  const q = async (sql: string, args: unknown[]) => (await h.admin.query(sql, args)).rows;
  const switchTo = (w: World, from: string, to: string, o: { user?: string; runner?: string; account?: string; deps?: Partial<RunnerCloudDeps>; beforeCommit?: () => Promise<void> } = {}) =>
    switchProjectRoute(h.deps({ ...vis, ...o.deps }), { accountId: o.account ?? w.a.accountId, userId: o.user ?? w.a.o1 }, from, { runner_id: o.runner ?? w.m1, to_repo_id: to }, { beforeCommit: o.beforeCommit });
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return "ok";
    } catch (e) {
      return e instanceof RunnerHttpError ? `${e.status} ${e.code}` : String((e as Error).message);
    }
  };
  /** Everything a switch touches, as plain data. */
  const snapshot = async (w: World) => ({
    placements: await q("SELECT repo_id, runner_id FROM project_placements WHERE account_id = $1 ORDER BY repo_id", [w.a.accountId]),
    lists: await q("SELECT id, allowed_repo_ids FROM runners WHERE account_id = $1 ORDER BY id", [w.a.accountId]),
    ticks: await q("SELECT repo_id FROM engine_bridge_repos WHERE account_id = $1 ORDER BY repo_id", [w.a.accountId]),
    setups: await q("SELECT id, repo_id, phase, runner_id FROM project_setups WHERE account_id = $1 ORDER BY id", [w.a.accountId]),
    cleanups: await q("SELECT repo_id, runner_id, delete_sandbox FROM machine_cleanups WHERE account_id = $1", [w.a.accountId]),
    audits: await q("SELECT action FROM audit_log WHERE account_id = $1 ORDER BY id", [w.a.accountId]),
  });
  /** A job row bound to its columns, inserted as the admin role. */
  async function job(w: World, repoId: string, runnerId: string, kind: string, state: "issued" | "delivered" | "done"): Promise<string> {
    const id = randomUUID();
    const at = new Date(Date.now() - 60_000);
    const body = { job: { job_id: id, kind, runner_id: runnerId, issued_at: at.toISOString(), expires_at: new Date(at.getTime() + 600_000).toISOString() } };
    await h.admin.query(
      `INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, kind, job, state, issued_at, expires_at, delivered_at, last_seq, last_step, start_mode, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [id, w.a.accountId, runnerId, repoId, kind, JSON.stringify(body), state, at, new Date(at.getTime() + 600_000), state === "issued" ? null : at, state === "done" ? 1 : null, state === "done" ? "done" : null, kind === "engine_session_start" && state === "done" ? "created" : null, state === "done" ? new Date() : null],
    );
    return id;
  }

  it("moves the placement and the machine's list entry, ticks the new repo, and keeps the old repo's setup, plan state and queued work", async () => {
    const w = await world();
    await h.admin.query("UPDATE project_setups SET phase = 'plan' WHERE account_id = $1 AND repo_id = $2", [w.a.accountId, w.r1]);
    await h.admin.query("INSERT INTO engine_operate_queue (account_id, repo_id, operate_epoch, action) VALUES ($1, $2, 1, 'start')", [w.a.accountId, w.r1]);
    const oldSetup = await q("SELECT id, phase, kind, runner_id FROM project_setups WHERE account_id = $1 AND repo_id = $2", [w.a.accountId, w.r1]);
    const queue = await q("SELECT repo_id, action, state FROM engine_operate_queue WHERE account_id = $1", [w.a.accountId]);

    const res = await switchTo(w, w.r1, w.r2);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from_repo_id: w.r1, to_repo_id: w.r2, runner_id: w.m1, old_copy: "none", new_setup: true });

    const s = await snapshot(w);
    expect(s.placements).toEqual([{ repo_id: w.r2, runner_id: w.m1 }]);
    expect(s.lists.find((r: { id: string }) => r.id === w.m1)).toEqual({ id: w.m1, allowed_repo_ids: [w.r2] });
    expect(s.ticks).toEqual([{ repo_id: w.r2 }]);
    // Kept, not removed: the same row, the same phase, nothing stamped.
    expect(await q("SELECT id, phase, kind, runner_id FROM project_setups WHERE account_id = $1 AND repo_id = $2", [w.a.accountId, w.r1])).toEqual(oldSetup);
    expect(await q("SELECT count(*)::int AS n FROM project_setups WHERE account_id = $1 AND phase = 'removed'", [w.a.accountId])).toEqual([{ n: 0 }]);
    expect(await q("SELECT repo_id, action, state FROM engine_operate_queue WHERE account_id = $1", [w.a.accountId])).toEqual(queue);
    // The new repo's setup is the machine's.
    expect(await q("SELECT phase, runner_id, kind FROM project_setups WHERE id = $1", [(res.body as { setup_id: string }).setup_id])).toEqual([{ phase: "survey", runner_id: w.m1, kind: "existing" }]);
    expect(await q("SELECT execution_mode FROM repos WHERE id = $1", [w.r2])).toEqual([{ execution_mode: "runner_local" }]);
  });

  it("writes the audit rows: the old tick going and the new repo on the machine", async () => {
    const w = await world();
    // No clock: the ids that exist before the switch are set aside, and the switch's rows are the ones that are not in that set.
    const known = new Set((await q("SELECT id FROM audit_log WHERE account_id = $1", [w.a.accountId])).map((r: { id: string }) => r.id));
    const res = await switchTo(w, w.r1, w.r2);
    const rows = (await q("SELECT id, action, payload FROM audit_log WHERE account_id = $1", [w.a.accountId])).filter((r: { id: string }) => !known.has(r.id));
    expect(rows.map((r: { action: string }) => r.action)).toEqual(expect.arrayContaining(["engine_bridge.settings_changed", "project.setup_started"]));
    expect(rows.find((r: { action: string }) => r.action === "project.setup_started")?.payload).toMatchObject({ setup_id: (res.body as { setup_id: string }).setup_id, repo_id: w.r2, runner_id: w.m1, from_repo_id: w.r1 });
    expect(rows.some((r: { payload: Record<string, unknown> }) => r.payload.kind === "repo_removed" && r.payload.repo_id === w.r1)).toBe(true);
  });

  it("queues a stop that keeps the sandbox when the machine ran the old engine, and deletes nothing", async () => {
    const w = await world();
    await job(w, w.r1, w.m1, "engine_session_start", "done");
    const res = await switchTo(w, w.r1, w.r2);
    expect(res.body).toMatchObject({ old_copy: "queued" });
    expect(await q("SELECT repo_id, runner_id, delete_sandbox FROM machine_cleanups WHERE account_id = $1", [w.a.accountId])).toEqual([{ repo_id: w.r1, runner_id: w.m1, delete_sandbox: false }]);
    expect(await q("SELECT state FROM machine_jobs WHERE account_id = $1", [w.a.accountId])).toEqual([{ state: "done" }]);
  });

  it("is 409 project_job_running while a job of the old repo is issued or delivered, and writes nothing", async () => {
    for (const state of ["issued", "delivered"] as const) {
      const w = await world();
      await job(w, w.r1, w.m1, "engine_session_start", state);
      const before = await snapshot(w);
      expect(await code(switchTo(w, w.r1, w.r2))).toBe("409 project_job_running");
      expect(await snapshot(w)).toEqual(before);
    }
  });

  it("names the repo in the running-job refusal", async () => {
    const w = await world();
    await job(w, w.r1, w.m1, "project_setup", "delivered");
    await expect(switchTo(w, w.r1, w.r2)).rejects.toMatchObject({ status: 409, code: "project_job_running", message: "A job for acme/preview-fixture is running. Try again when it finishes." });
  });

  it("the old project is placed again later through the ordinary place route, onto the same setup and plan", async () => {
    const w = await world();
    const before = await q("SELECT id, phase FROM project_setups WHERE account_id = $1 AND repo_id = $2", [w.a.accountId, w.r1]);
    await switchTo(w, w.r1, w.r2);
    const back = await placeProjectRoute(h.deps({ ...vis, repoIsNew: async () => "new" }), { accountId: w.a.accountId, userId: w.a.o1 }, w.r1, { kind: "existing", runner_id: w.m2 });
    expect(back.status).toBe(201);
    expect(back.body).toMatchObject({ setup_id: before[0].id, runner_id: w.m2, phase: before[0].phase });
    expect(await q("SELECT count(*)::int AS n FROM project_setups WHERE account_id = $1 AND repo_id = $2", [w.a.accountId, w.r1])).toEqual([{ n: 1 }]);
    expect((await snapshot(w)).placements).toEqual(expect.arrayContaining([{ repo_id: w.r1, runner_id: w.m2 }, { repo_id: w.r2, runner_id: w.m1 }]));
  });

  it("switching back attaches the repo's kept setup instead of starting a new one", async () => {
    const w = await world();
    const first = await q("SELECT id FROM project_setups WHERE account_id = $1 AND repo_id = $2", [w.a.accountId, w.r1]);
    await switchTo(w, w.r1, w.r2);
    const res = await switchTo(w, w.r2, w.r1);
    expect(res.body).toMatchObject({ setup_id: first[0].id, new_setup: false });
    expect((await snapshot(w)).placements).toEqual([{ repo_id: w.r1, runner_id: w.m1 }]);
  });

  it("refuses another account's repo, another account's machine, a machine the project is not on, and a project that already has a machine, each with nothing written", async () => {
    const w = await world();
    const other = await world();
    const before = await snapshot(w);
    expect(await code(switchTo(w, w.r1, other.r2))).toBe("404 not_found");
    expect(await code(switchTo(w, other.r1, w.r2))).toBe("404 not_found");
    expect(await code(switchTo(w, w.r1, w.r2, { runner: other.m1 }))).toBe("404 not_found");
    expect(await code(switchTo(w, w.r1, w.r2, { runner: w.m2 }))).toBe("409 project_not_placed");
    expect(await code(switchTo(w, w.r2, w.r3))).toBe("409 project_not_placed");
    await h.admin.query("INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [w.a.accountId, w.r3, w.m2]);
    const withThird = await snapshot(w);
    expect(await code(switchTo(w, w.r1, w.r3))).toBe("409 project_already_placed");
    expect(await snapshot(w)).toEqual(withThird);
    expect(before.placements).toEqual([{ repo_id: w.r1, runner_id: w.m1 }]);
    // The other account is as it was.
    expect((await snapshot(other)).placements).toEqual([{ repo_id: other.r1, runner_id: other.m1 }]);
  });

  it("refuses a member, and a caller outside the account", async () => {
    const w = await world();
    const before = await snapshot(w);
    expect(await code(switchTo(w, w.r1, w.r2, { user: w.a.m1 }))).toBe("403 forbidden");
    expect(await code(switchTo(w, w.r1, w.r2, { user: (await world()).a.o1 }))).toBe("403 forbidden");
    expect(await snapshot(w)).toEqual(before);
    expect(await code(switchTo(w, w.r1, w.r2, { user: w.a.a1 }))).toBe("ok");
  });

  it("refuses a malformed body, the same repo twice, and a visibility GitHub would not answer", async () => {
    const w = await world();
    const before = await snapshot(w);
    const route = (body: unknown, deps: Partial<RunnerCloudDeps> = vis) => switchProjectRoute(h.deps(deps), { accountId: w.a.accountId, userId: w.a.o1 }, w.r1, body);
    expect(await code(route({ runner_id: w.m1 }))).toBe("400 invalid_message");
    expect(await code(route({ runner_id: "x", to_repo_id: w.r2 }))).toBe("400 invalid_message");
    expect(await code(route({ runner_id: w.m1, to_repo_id: w.r2, extra: 1 }))).toBe("400 invalid_message");
    expect(await code(route({ runner_id: w.m1, to_repo_id: w.r1 }))).toBe("400 invalid_message");
    expect(await code(route({ runner_id: w.m1, to_repo_id: w.r2 }, { repoVisibility: async () => "unknown" }))).toBe("409 repo_visibility_unknown");
    expect(await snapshot(w)).toEqual(before);
  });

  it("a fault injected before the commit leaves everything as it was", async () => {
    const w = await world();
    await job(w, w.r1, w.m1, "engine_session_start", "done");
    const before = await snapshot(w);
    expect(await code(switchTo(w, w.r1, w.r2, { beforeCommit: async () => { throw new Error("boom"); } }))).toBe("boom");
    expect(await snapshot(w)).toEqual(before);
  });

  it("a plan whose engines are all placed does not refuse a switch (one engine out, one in)", async () => {
    const w = await world({ quantity: 1 });
    expect(await code(switchTo(w, w.r1, w.r2))).toBe("ok");
  });

  it("with nothing new taken, a switch to a repo the engine never had is refused and nothing is written; to one it has had it goes through", async () => {
    forgeIntake.open = false;
    try {
      const w = await world({ quantity: 1 });
      const before = await snapshot(w);
      expect(await code(switchTo(w, w.r1, w.r2))).toBe("409 forge_closed");
      expect(await snapshot(w)).toEqual(before);
      await h.admin.query("INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'existing', 'done', $3)", [w.a.accountId, w.r2, w.a.o1]);
      expect((await switchTo(w, w.r1, w.r2)).status).toBe(200);
      // And back: the one switched away from keeps its set-up, so it can be switched to, or placed again.
      expect((await switchTo(w, w.r2, w.r1)).status).toBe(200);
      expect((await switchTo(w, w.r1, w.r2)).status).toBe(200);
    } finally {
      forgeIntake.open = true;
    }
  });

  it("with nothing new taken, every repo the picker offers is accepted by switch and by confirm, and the one it leaves out by neither", async () => {
    forgeIntake.open = false;
    try {
      const w = await world({ quantity: 1 });
      const account = w.a.accountId;
      // Had in the three ways a set-up or a session leaves: finished, removed, and a session only.
      for (const [repo, phase] of [[w.r2, "done"], [w.r3, "removed"]] as const) await h.admin.query("INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'existing', $3, $4)", [account, repo, phase, w.a.o1]);
      const r4 = randomUUID();
      const r5 = randomUUID();
      for (const [id, n] of [[r4, "spoke"], [r5, "never"]] as const) await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', $4, 'runner_local')", [id, account, ++seq, n]);
      await h.admin.query("INSERT INTO engine_sessions (account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind) VALUES ($1, $2, $3, $4, '1.0.0', 'engine')", [account, w.m1, r4, randomUUID()]);
      const offered = ((await listPickerRepos(h.deps(vis), { accountId: account, userId: w.a.o1 })).body as { repos: { id: string }[] }).repos.map((r) => r.id);
      expect([...offered].sort()).toEqual([w.r1, w.r2, w.r3, r4].sort());

      let at = w.r1;
      for (const id of offered.filter((id) => id !== w.r1)) {
        expect((await switchTo(w, at, id)).status, `switch to ${id}`).toBe(200);
        at = id;
      }
      await expect(switchTo(w, at, r5)).rejects.toMatchObject({ code: "forge_closed" });
      // Confirm: with the machine free again, each one is placed (the engine's one paid unit is free each time).
      for (const id of offered) {
        await h.admin.query("DELETE FROM project_placements WHERE account_id = $1", [account]);
        await h.admin.query("UPDATE runners SET allowed_repo_ids = '{}' WHERE account_id = $1", [account]);
        await h.admin.query("UPDATE accounts SET engine_quantity = 0 WHERE id = $1", [account]);
        expect((await placeProjectRoute(h.deps(vis), { accountId: account, userId: w.a.o1 }, id, { kind: "existing", runner_id: w.m1 })).status, `confirm ${id}`).toBe(201);
      }
      await h.admin.query("DELETE FROM project_placements WHERE account_id = $1", [account]);
      await h.admin.query("UPDATE runners SET allowed_repo_ids = '{}' WHERE account_id = $1", [account]);
      await expect(placeProjectRoute(h.deps(vis), { accountId: account, userId: w.a.o1 }, r5, { kind: "existing", runner_id: w.m1 })).rejects.toMatchObject({ code: "forge_closed" });
    } finally {
      forgeIntake.open = true;
    }
  });
});

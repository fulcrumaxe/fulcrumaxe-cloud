import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupProgressPath, setupPushTokenPath } from "@fulcrumaxe/runner-protocol";
import { seedAccount } from "@fx/db/test/helpers/seed.js";
import { HELLO_PATH, runnerHello, setupProgressRun, setupPushTokenRun, type RunnerCloudDeps } from "../src/index.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

const TOKEN = "ghs_sentinel_twin_direct_token_0123456789";
const SYNCED = "a".repeat(40);
const PUB_TIP = "b".repeat(40);
const PRIV_TIP = "c".repeat(40);
const PUSHED = "e".repeat(40);
const SET = { overlay_globs: ["docs/plan/**"], install_paths: [".github/workflows/engine.yml"], blob_globs: [] as string[], identifier_rules_path: null, plan_data_rules_path: null };

/**
 * [pg] D#845 TR-8a (migration 1189): the direct sync's database half. A twin in two_repo mode takes a `direct` job (the twin's default branch as `args.branch`, the last-synced public sha as `args.synced`, no paths), is completed by
 * the push report itself (no head to verify, no pull request), reports a closed `conflict`, and carries one non-fatal warning. The real SECURITY DEFINER functions, as the app login and as the runner, row security forced.
 */
describe("twin sync, direct variant [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  async function rig(mode: "publish" | "two_repo" = "two_repo") {
    const who = await seedAccount(h.admin, randomUUID());
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const publicGh = Number((await h.admin.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE id = $1", [who.repoId])).rows[0]!.gh_repo_id);
    const privateId = randomUUID();
    const privateGh = publicGh + 1;
    await h.admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', 'widgets-private')", [privateId, who.accountId, who.installationId, privateGh]);
    const key: TestKey = newKey();
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, key);
    const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, { protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: "host_sandbox", capabilities: ["project_setup_v1", "twin_v1"], facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: "os_sandbox" } })));
    expect(hello.status).toBe(200);
    await h.admin.query("INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.accountId, privateId, runnerId]);
    const setupId = randomUUID();
    await h.admin.query("INSERT INTO project_setups (id, account_id, repo_id, kind, created_by, phase) VALUES ($1, $2, $3, 'existing', $4, 'done')", [setupId, who.accountId, privateId, who.userId]);
    const twinId = randomUUID();
    await h.admin.query(
      `INSERT INTO repo_twins (id, account_id, public_repo_id, private_repo_id, private_name, private_gh_repo_id, created_by, state, published_private_sha, synced_public_sha, overlay_globs, install_paths, mode, public_default_branch)
       VALUES ($1, $2, $3, $4, 'widgets-private', $5, $6, 'ready', $7, $8, ARRAY['docs/plan/**'], ARRAY['.github/workflows/engine.yml'], $9, 'trunk')`,
      [twinId, who.accountId, who.repoId, privateId, privateGh, who.userId, PRIV_TIP, SYNCED, mode],
    );
    const adminUser = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [adminUser, `${adminUser}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')", [who.accountId, adminUser]);
    return { who, key, runnerId, publicGh, privateGh, twinId, setupId, adminUser };
  }
  type Rig = Awaited<ReturnType<typeof rig>>;
  const direct = (r: Rig, over: Record<string, unknown> = {}, drop: string[] = []): Record<string, unknown> => {
    const args: Record<string, unknown> = {
      twin_id: r.twinId, mode: "direct", synced: SYNCED, branch: "trunk",
      public: { owner: "acme", name: "widgets", gh_id: r.publicGh, tip: PUB_TIP }, private: { owner: "acme", name: "widgets-private", gh_id: r.privateGh, base: PRIV_TIP }, private_set: SET, ...over,
    };
    for (const k of drop) delete args[k];
    return { v: 1, job_id: randomUUID(), runner_id: r.runnerId, repo_gh_id: r.privateGh, setup_id: r.setupId, requires_engine: "any", issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(), kind: "twin_sync", args };
  };
  const viaPr = (r: Rig): Record<string, unknown> => direct(r, { branch: `fx/twin-sync-${PUB_TIP.slice(0, 12)}`, paths: ["src/a.ts"] }, ["mode", "synced"]);
  /** SQL in one transaction as the app login (the person, or the runner's session when `runner` is set); the transaction is rolled back and every statement's rows are returned. */
  async function run(r: Rig, statements: Array<[string, unknown[]]>, o: { runner?: boolean; tick?: boolean } = {}): Promise<Array<Array<Record<string, unknown>>>> {
    const c = await h.appPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [r.who.accountId, o.runner || o.tick ? "" : r.adminUser]);
      if (o.runner) await c.query("SELECT set_config('app.runner_id', $1, true)", [r.runnerId]);
      const out: Array<Array<Record<string, unknown>>> = [];
      for (const [sql, args] of statements) out.push((await c.query(sql, args)).rows);
      return out;
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  }
  const issueStmt = (r: Rig, job: Record<string, unknown>): [string, unknown[]] => ["SELECT o_result FROM twin_sync_issue($1::uuid, $2::uuid, $3::jsonb, $4, $5)", [r.twinId, job["job_id"], JSON.stringify({ job, key_id: "k1", signature: "x" }), job["issued_at"], job["expires_at"]]];
  const issue = async (r: Rig, job: Record<string, unknown>) => (await run(r, [issueStmt(r, job)]))[0]![0]!["o_result"];
  const twin = async (id: string) => (await h.admin.query("SELECT state, mode, failure_code, failure_reason, synced_public_sha, sync_head, sync_warning FROM repo_twins WHERE id = $1", [id])).rows[0];

  /** The runner's own HTTP path, as the real runner reports a job. */
  const deps = (): RunnerCloudDeps => h.deps({ setupPush: { async mint() { return { token: TOKEN, expiresAt: new Date(Date.now() + 3600_000) }; }, async revoke() {} } } as never);
  const seqs = new Map<string, number>();
  const report = (r: Rig, jobId: string, body: Record<string, unknown>) => {
    const seq = seqs.get(jobId) ?? 0;
    seqs.set(jobId, seq + 1);
    return respond(() => setupProgressRun(deps(), signed(r.key, setupProgressPath(r.setupId), { job_id: jobId, seq, ...body }), r.setupId));
  };
  /** Inserts the job as the cloud would (committed) and has the runner take it and report up to the push start. */
  async function started(r: Rig, job = direct(r)): Promise<string> {
    const c = await h.appPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [r.who.accountId, r.adminUser]);
      expect((await c.query(...issueStmt(r, job))).rows[0].o_result).toBe("ok");
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    // The claim route parses the signed job with the protocol's schema, which takes the direct variant in TR-8b; here the runner is taken to have delivered it, and its reports go through the real route.
    await h.admin.query("UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1", [job["job_id"]]);
    for (const b of [{ sub_step: "twin_fetch", state: "started" }, { sub_step: "twin_fetch", state: "ok" }, { sub_step: "push", state: "started" }]) expect((await report(r, job["job_id"] as string, b)).status).toBe(200);
    return job["job_id"] as string;
  }
  const token = (r: Rig, jobId: string) => respond(() => setupPushTokenRun(deps(), signed(r.key, setupPushTokenPath(r.setupId), { job_id: jobId }), r.setupId));

  it("issues a direct job only for a twin in two_repo mode, and a branch job only for any other mode", async () => {
    const two = await rig("two_repo");
    expect(await issue(two, direct(two))).toBe("ok");
    expect(await issue(two, viaPr(two))).toBe("wrong_mode");
    const pub = await rig("publish");
    expect(await issue(pub, direct(pub))).toBe("wrong_mode");
    expect(await issue(pub, viaPr(pub))).toBe("ok");
  });

  it("takes any plain default-branch name, and holds the rest of a direct job to the rows", async () => {
    const r = await rig();
    for (const branch of ["trunk", "master", "release/2026.1", "a".repeat(255)]) expect(await issue(r, direct(r, { branch })), branch.slice(0, 12)).toBe("ok");
    const forged: Record<string, Record<string, unknown>> = {
      "a branch with a space": direct(r, { branch: "my branch" }),
      "a branch with a colon": direct(r, { branch: "a:b" }),
      "a branch of 256 characters": direct(r, { branch: "a".repeat(256) }),
      "an empty branch": direct(r, { branch: "" }),
      "a branch that is not a string": direct(r, { branch: 7 }),
      "a synced sha that is not the row's": direct(r, { synced: "d".repeat(40) }),
      "no synced sha": direct(r, {}, ["synced"]),
      "paths on a direct job": direct(r, { paths: ["src/a.ts"] }),
      "a private set the twin does not have": direct(r, { private_set: { ...SET, overlay_globs: [] } }),
      "the public repository as the target": direct(r, { private: { owner: "acme", name: "widgets", gh_id: r.publicGh, base: PRIV_TIP } }),
    };
    for (const [what, job] of Object.entries(forged)) await expect(run(r, [issueStmt(r, job)]), what).rejects.toMatchObject({ code: "42501" });
    // a mode word that is not `direct` is not a direct job, so the two_repo twin refuses it before reading anything else
    expect(await issue(r, direct(r, { mode: "force" }))).toBe("wrong_mode");
  });

  it("completes at the push report: the public tip becomes the anchor, no head waits to be verified, and the next sync is not blocked", async () => {
    const r = await rig();
    const jobId = await started(r);
    expect((await token(r, jobId)).status).toBe(200);
    expect((await report(r, jobId, { sub_step: "push", state: "ok", head_sha: PUSHED })).status).toBe(200);
    expect(await twin(r.twinId)).toMatchObject({ state: "ready", synced_public_sha: PUB_TIP, sync_head: null, failure_code: null });
    expect((await h.admin.query("SELECT state FROM machine_jobs WHERE id = $1", [jobId])).rows[0].state).toBe("done");
    // a sync for a newer public tip is not job_live; the same tip is in_sync
    expect(await issue(r, direct(r, { synced: PUB_TIP, public: { owner: "acme", name: "widgets", gh_id: r.publicGh, tip: "f".repeat(40) } }))).toBe("ok");
    expect(await issue(r, direct(r, { synced: PUB_TIP }))).toBe("in_sync");
  });

  it("a branch sync's pushed head still waits to be verified (1111's rule is kept)", async () => {
    const r = await rig("publish");
    const jobId = await started(r, viaPr(r));
    expect((await token(r, jobId)).status).toBe(200);
    expect((await report(r, jobId, { sub_step: "push", state: "ok", head_sha: PUSHED })).status).toBe(200);
    expect(await twin(r.twinId)).toMatchObject({ synced_public_sha: SYNCED, sync_head: PUSHED });
  });

  it("a conflict ends the job failed with the code on the card, pushes nothing and leaves the twin ready; the warning's word is not a failure code", async () => {
    const r = await rig();
    const jobId = await started(r);
    const progress = (code: string): [string, unknown[]] => ["SELECT o_result FROM twin_sync_progress_record($1::uuid, $2::uuid, 10, 'push', 'failed', $3, 'twin_edit')", [r.setupId, jobId, code]];
    // the warning's word is not a failure code (it would end the job): the definer refuses it, and `conflict` is taken
    await expect(run(r, [progress("public_file_at_private_path")], { runner: true })).rejects.toMatchObject({ code: "22023" });
    const [ok, card] = await run(r, [progress("conflict"), ["SELECT state, synced_public_sha, failure_code, failure_reason, sync_head FROM repo_twins WHERE id = $1", [r.twinId]]], { runner: true });
    expect(ok![0]).toEqual({ o_result: "ok" });
    expect(card![0]).toEqual({ state: "ready", synced_public_sha: SYNCED, failure_code: "conflict", failure_reason: "twin_edit", sync_head: null });
  });

  it("after a conflict the tick is held off for six hours (a person is not), and a later conflict starts the six hours again", async () => {
    const r = await rig();
    const tick = async (job: Record<string, unknown>) => (await run(r, [issueStmt(r, job)], { tick: true }))[0]![0]!["o_result"];
    expect(await tick(direct(r))).toBe("ok");
    await h.admin.query("UPDATE repo_twins SET failure_code = 'conflict', failure_reason = 'twin_edit', failure_at = now() - interval '5 hours' WHERE id = $1", [r.twinId]);
    expect(await tick(direct(r))).toBe("backoff");
    // a person's own session is never held back
    expect(await issue(r, direct(r))).toBe("ok");
    // six hours on, the tick tries again; another failure code does not hold it off
    await h.admin.query("UPDATE repo_twins SET failure_at = now() - interval '6 hours 1 minute' WHERE id = $1", [r.twinId]);
    expect(await tick(direct(r))).toBe("ok");
    await h.admin.query("UPDATE repo_twins SET failure_code = 'push_failed', failure_at = now() WHERE id = $1", [r.twinId]);
    expect(await tick(direct(r))).toBe("ok");
    // a branch sync (another mode) is not held off by the word
    const pub = await rig("publish");
    await h.admin.query("UPDATE repo_twins SET failure_code = 'conflict', failure_at = now() WHERE id = $1", [pub.twinId]);
    expect((await run(pub, [issueStmt(pub, viaPr(pub))], { tick: true }))[0]![0]!["o_result"]).toBe("ok");
  });

  it("a twin in two_repo mode is not published: the database's own gate answers wrong_mode, a publish-mode twin reaches the job checks", async () => {
    const publishOf = (r: Rig): [string, unknown[]] => {
      const job = { job_id: randomUUID(), kind: "twin_publish" };
      return ["SELECT o_result FROM twin_publish_issue($1::uuid, $2::uuid, $3::jsonb, now(), now() + interval '10 minutes')", [r.twinId, job.job_id, JSON.stringify({ job, key_id: "k1", signature: "x" })]];
    };
    const two = await rig("two_repo");
    expect((await run(two, [publishOf(two)]))[0]![0]!["o_result"]).toBe("wrong_mode");
    expect((await run(two, [publishOf(two)], { tick: true }))[0]![0]!["o_result"]).toBe("wrong_mode");
    // a publish-mode twin is past the gate: it reaches the job checks, which refuse this bare job
    const pub = await rig("publish");
    await expect(run(pub, [publishOf(pub)])).rejects.toMatchObject({ code: "42501" });
    expect((await h.admin.query("SELECT has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p WHERE p.oid = 'public.twin_publish_issue(uuid, uuid, jsonb, timestamptz, timestamptz)'::regprocedure")).rows[0]).toEqual({ app: true, everyone: false, owner: "machine_jobs_owner" });
  });

  it("the warning is the runner's report on its own direct job, one closed word, cleared by the next issue, and never a state", async () => {
    const r = await rig();
    const jobId = await started(r);
    const warn = (code: string, setup = r.setupId, job = jobId): [string, unknown[]] => ["SELECT twin_sync_warning_record($1::uuid, $2::uuid, $3) AS r", [setup, job, code]];
    const [ok, bad, row] = await run(r, [warn("public_file_at_private_path"), warn("conflict"), ["SELECT state, sync_warning FROM repo_twins WHERE id = $1", [r.twinId]]], { runner: true });
    expect(ok![0]!["r"]).toBe("ok");
    expect(bad![0]!["r"]).toBe("invalid");
    expect(row![0]).toEqual({ state: "ready", sync_warning: "public_file_at_private_path" });
    expect((await run(r, [warn("public_file_at_private_path", r.setupId, randomUUID())], { runner: true }))[0]![0]!["r"]).toBe("not_found");
    // a branch job is not a direct one
    const pub = await rig("publish");
    const pr = await started(pub, viaPr(pub));
    expect((await run(pub, [["SELECT twin_sync_warning_record($1::uuid, $2::uuid, $3) AS r", [pub.setupId, pr, "public_file_at_private_path"]]], { runner: true }))[0]![0]!["r"]).toBe("invalid");
    // the next issue starts clean
    await h.admin.query("UPDATE repo_twins SET sync_warning = 'public_file_at_private_path' WHERE id = $1", [r.twinId]);
    await h.admin.query("UPDATE machine_jobs SET state = 'failed', ended_at = now() WHERE id = $1", [jobId]);
    const [, after] = await run(r, [issueStmt(r, direct(r)), ["SELECT sync_warning FROM repo_twins WHERE id = $1", [r.twinId]]]);
    expect(after![0]!["sync_warning"]).toBeNull();
    await expect(h.admin.query("UPDATE repo_twins SET sync_warning = 'x' WHERE id = $1", [r.twinId])).rejects.toMatchObject({ code: "23514" });
  });

  it("the new function and the restated ones keep 1111's owner and grants", async () => {
    for (const [name, args] of [["twin_sync_warning_record", "uuid, uuid, text"], ["twin_sync_issue", "uuid, uuid, jsonb, timestamptz, timestamptz"], ["twin_sync_head_record", "uuid, uuid, text"], ["twin_sync_progress_record", "uuid, uuid, integer, text, text, text, text"]] as const) {
      const row = (await h.admin.query("SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone FROM pg_proc p WHERE p.oid = ($1)::regprocedure", [`public.${name}(${args})`])).rows[0];
      expect(row, name).toMatchObject({ owner: "machine_jobs_owner", definer: true, app: true, ops: false, everyone: false });
    }
  });
});

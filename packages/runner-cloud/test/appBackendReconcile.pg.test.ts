import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_BACKEND_DESIRED_PATH, APP_BACKEND_FILE_PATH, AppBackendClaimReply, MACHINE_JOB_CLAIM_PATH, appBackendDesiredDigest, signAppBackendJob, type AppBackendJob } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { CLAIM_PATH, HEARTBEAT_PATH, HELLO_PATH, appBackendDesiredRun, appBackendFileRun, claimRun, heartbeatRun, issueAppBackendJob, machineJobClaimRun, runnerHello, type RunnerLeaseOps } from "../src/index.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] Forge FA-11b (migration 1174): the desired list and its digest, the file route and the two follow-ups of the issue route (a job over 8 KiB is a named refusal, and a start on another machine stops the old one), against
 * the real definers, row security forced, real Ed25519 signatures and the real claim, heartbeat and hello routes. Controls C6 (the list a takedown reaches within one claim), C7 (no secret in the list) and C8.
 */
describe("app backend desired list, digest and files [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const keys = generateKeyPairSync("ed25519");
  const signer = async () => ({ keyId: "job-key-test", signEngineCommand: () => { throw new Error("unused"); }, signAppBackendJob: (j: AppBackendJob) => signAppBackendJob(j, "job-key-test", keys.privateKey) }) as never;
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const CODE = "console.log('backend');";
  const CANARY = `canary-${randomUUID()}-value`;
  const leases = {
    claimRunnerRun: async () => ({ kind: "idle", retryAfter: 60 }),
    heartbeatRunnerRun: async () => ({ leaseExpiresAt: new Date("2026-11-21T12:01:30.000Z") }),
  } as unknown as RunnerLeaseOps;

  interface Rig { who: SeedRefs; runnerId: string; key: TestKey; appId: string; installId: string; versionId: string }
  /** An account with a machine whose hello says `caps`, and an installed app with a backend: one file `server-dist/main.js` (and `extra` more, to make the job large). */
  async function rig(o: { join?: Rig; caps?: string[]; engine?: "os_sandbox" | "microvm"; origin?: string; extra?: number; secrets?: boolean } = {}): Promise<Rig> {
    const who = o.join?.who ?? (await seedAccount(h.admin, randomUUID()));
    const key = o.join?.key ?? newKey();
    const runnerId = o.join?.runnerId ?? (await registerKey(h.admin, who.accountId, who.userId, key));
    const engine = o.engine ?? "os_sandbox";
    if (o.join === undefined) {
      const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, { protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: engine === "microvm" ? "microvm" : "host_sandbox", capabilities: o.caps ?? ["app_backend_v1"], facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: engine } })));
      expect(hello.status, JSON.stringify(hello.body)).toBe(200);
    }
    await h.admin.query("INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript; charset=utf-8', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING", [sha(CODE), CODE.length, CODE]);
    const appId = randomUUID(), versionId = randomUUID(), installId = randomUUID();
    const files = [{ path: "server-dist/main.js", sha256: sha(CODE), content_type: "text/javascript; charset=utf-8" }, ...Array.from({ length: o.extra ?? 0 }, (_, i) => ({ path: `server-dist/${"x".repeat(100)}${i}.js`, sha256: sha(CODE), content_type: "text/javascript; charset=utf-8" }))];
    const manifest = { manifest_version: 1, name: "Board", version: "1.0.0", entry: "index.html", scopes: ["backend:call"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: o.secrets ? [{ name: "DATABASE_URL", label: "Database" }] : [], egress: [], egress_from_secret: [], data_mb: 100 } };
    await h.admin.query("INSERT INTO apps (id, account_id, name, origin) VALUES ($1, $2, 'Board', $3)", [appId, who.accountId, o.origin ?? "authored"]);
    await h.admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', $4, $5, $6, 'approved', now())`, [versionId, who.accountId, appId, JSON.stringify(manifest), sha("bundle"), JSON.stringify(files)]);
    for (const f of files) await h.admin.query("INSERT INTO app_blob_refs (account_id, holder, path, sha256, content_type) VALUES ($1, $2, $3, $4, $5)", [who.accountId, versionId, f.path, f.sha256, f.content_type]);
    await h.admin.query("INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)", [installId, who.accountId, appId, versionId]);
    await h.admin.query("INSERT INTO app_install_scopes (install_id, scope) VALUES ($1, 'backend:call')", [installId]);
    if (o.secrets) await h.admin.query("INSERT INTO app_install_secrets (install_id, account_id, name, sealed) VALUES ($1, $2, 'DATABASE_URL', convert_to($3, 'UTF8'))", [installId, who.accountId, CANARY]);
    return { who, runnerId, key, appId, installId, versionId };
  }
  const issue = (r: Rig, action: "start" | "stop" | "delete", o: { runner?: string; limit?: number; userId?: string } = {}) =>
    respond(() => issueAppBackendJob(h.deps({ engineCommandSigner: signer, appBackendLimit: () => o.limit ?? 5 }), { accountId: r.who.accountId, userId: o.userId ?? r.who.userId }, r.appId, action, action === "start" ? { runner_id: o.runner ?? r.runnerId } : null));
  const code = (res: { body: unknown }) => (res.body as { error?: { code?: string } }).error?.code;
  const desired = (key: TestKey, o: { limit?: number; surfaceOn?: boolean; body?: unknown } = {}) =>
    respond(() => appBackendDesiredRun(h.deps({ appBackendLimit: () => o.limit ?? 5, surfaceOn: async () => o.surfaceOn ?? true }), signed(key, APP_BACKEND_DESIRED_PATH, o.body ?? {})));
  const ids = async (key: TestKey, o: { limit?: number; surfaceOn?: boolean } = {}) => ((await desired(key, o)).body as { installs: { install_id: string }[] }).installs.map((i) => i.install_id).sort();
  const claimJob = (r: Rig) => respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
  /** A run claim; the runner's last claim is moved an hour back first, so the throttle (one claim in four seconds) never answers instead. */
  const runClaim = async (key: TestKey, over: object = {}) => {
    await h.admin.query("UPDATE runner_claim_stamps SET last_claim_at = now() - interval '1 hour' WHERE runner_id = (SELECT id FROM runners WHERE public_key_jwk ->> 'x' = $1)", [key.jwk.x]);
    return respond(() => claimRun(h.deps({ leases, appBackendLimit: () => 5, ...over }), signed(key, CLAIM_PATH, {})));
  };
  const beat = (key: TestKey) => respond(() => heartbeatRun(h.deps({ leases, appBackendLimit: () => 5 }), signed(key, HEARTBEAT_PATH, { run_id: "11111111-1111-4111-8111-111111111111", lease_generation: 1 })));
  const jobsOf = async (r: Rig) => (await h.admin.query<{ kind: string; state: string; runner_id: string; job: { job: { generation: number; reason?: string } } }>("SELECT kind, state, runner_id, job FROM machine_jobs WHERE install_id = $1 ORDER BY issued_at, id", [r.installId])).rows;
  const fileOf = (key: TestKey, jobId: string, path: string, deps: Parameters<Harness["deps"]>[0] = {}) => respond(() => appBackendFileRun(h.deps(deps), signed(key, APP_BACKEND_FILE_PATH(jobId), { path }), jobId));
  async function delivered(r: Rig): Promise<string> {
    expect((await issue(r, "start")).status).toBe(202);
    return (await claimJob(r)).body ? ((await h.admin.query<{ id: string }>("SELECT id FROM machine_jobs WHERE install_id = $1 AND state = 'delivered'", [r.installId])).rows[0]!.id) : "";
  }

  describe("C8: the desired list, derived on every read", () => {
    it("lists the installs assigned to this runner and running, with their generations, and a digest over them", async () => {
      const r = await rig();
      expect((await desired(r.key)).body).toEqual({ digest: appBackendDesiredDigest([]), installs: [] });
      await issue(r, "start");
      const a = (await desired(r.key)).body as { digest: string; installs: { install_id: string; generation: number }[] };
      expect(a.installs).toEqual([{ install_id: r.installId, generation: 1 }]);
      expect(a.digest).toBe(appBackendDesiredDigest(a.installs));
      await issue(r, "start");
      const b = (await desired(r.key)).body as typeof a;
      expect(b.installs[0]!.generation).toBe(2);
      expect(b.digest).not.toBe(a.digest);
      expect((await desired(r.key)).headers).toMatchObject({ "cache-control": "no-store" });
    });
    it("is empty for a machine the install is not assigned to, and moves with the assignment", async () => {
      const r = await rig();
      const other = newKey();
      const otherRunner = await registerKey(h.admin, r.who.accountId, r.who.userId, other);
      await h.admin.query("UPDATE runner_capabilities SET capabilities = capabilities WHERE runner_id = $1", [otherRunner]);
      await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, ARRAY['app_backend_v1']) ON CONFLICT DO NOTHING", [otherRunner, r.who.accountId]);
      await h.admin.query("UPDATE runners SET protocol_version = 22 WHERE id = $1", [otherRunner]);
      await issue(r, "start");
      expect(await ids(other)).toEqual([]);
      expect((await issue(r, "start", { runner: otherRunner })).status).toBe(202);
      expect(await ids(other)).toEqual([r.installId]);
      expect(await ids(r.key)).toEqual([]);
    });
    it.each([
      ["a stop", async (r: Rig) => { await issue(r, "stop"); }],
      ["a delete", async (r: Rig) => { await issue(r, "delete"); }],
      ["the apps surface set off for the account", async (r: Rig) => {
        const staff = randomUUID();
        await h.admin.query("INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)", [staff, `${staff}@example.test`]);
        await h.admin.query("INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'apps', 'off', $2, 'test')", [r.who.accountId, staff]);
      }],
      ["the approved backend scope revoked", async (r: Rig) => { await h.admin.query("DELETE FROM app_install_scopes WHERE install_id = $1", [r.installId]); }],
      ["the machine revoked", async (r: Rig) => { await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [r.runnerId]); }],
    ])("is empty after %s (and was not before)", async (_name, flip) => {
      const r = await rig();
      await issue(r, "start");
      const sql = "SELECT * FROM app_backend_desired(5)";
      const asRunnerSession = async () => {
        const c = await h.appPool.connect();
        try {
          await c.query("BEGIN");
          await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.runner_id', $2, true)", [r.who.accountId, r.runnerId]);
          return (await c.query(sql)).rows.length;
        } catch (e) {
          return (e as { code?: string }).code ?? "error";
        } finally {
          await c.query("ROLLBACK");
          c.release();
        }
      };
      expect(await asRunnerSession()).toBe(1);
      await flip(r);
      expect([0, "42501"]).toContain(await asRunnerSession());
    });
    it("is empty with the surface reader off, an account that is deleted, and a plan of 0, and keeps to the cap oldest first", async () => {
      const a = await rig();
      const b = await rig({ join: a });
      await issue(a, "start");
      await issue(b, "start");
      expect(await ids(a.key, { surfaceOn: false })).toEqual([]);
      expect(await ids(a.key, { limit: 0 })).toEqual([]);
      expect(await ids(a.key, { limit: 1 })).toEqual([a.installId]);
      expect(await ids(a.key, { limit: 2 })).toEqual([a.installId, b.installId].sort());
      await h.admin.query("UPDATE accounts SET deleted_at = now() WHERE id = $1", [a.who.accountId]);
      const c = await h.appPool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.runner_id', $2, true)", [a.who.accountId, a.runnerId]);
        expect((await c.query("SELECT * FROM app_backend_desired(5)")).rows).toEqual([]);
      } finally {
        await c.query("ROLLBACK");
        c.release();
        await h.admin.query("UPDATE accounts SET deleted_at = NULL WHERE id = $1", [a.who.accountId]);
      }
    });
    it("drops a marketplace app the isolation table no longer allows, derived at this read", async () => {
      const r = await rig({ origin: "marketplace", engine: "microvm" });
      await issue(r, "start");
      expect(await ids(r.key)).toEqual([r.installId]);
      await h.admin.query("UPDATE runner_facts SET sandbox_engine = 'os_sandbox' WHERE runner_id = $1", [r.runnerId]);
      await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [r.who.repoId, r.who.accountId, r.runnerId]);
      expect(await ids(r.key)).toEqual([]);
    });
    it("answers 404 to a runner that does not list app_backend_v1 (or is below protocol 22), refuses a body, a replay and an unsigned call, and holds no secret", async () => {
      const old = await rig({ caps: ["survey_v1"] });
      expect((await desired(old.key)).status).toBe(404);
      const r = await rig({ secrets: true });
      await issue(r, "start");
      expect((await desired(r.key, { body: { runner: "x" } })).status).toBe(400);
      const once = signed(r.key, APP_BACKEND_DESIRED_PATH, {});
      const send = () => respond(() => appBackendDesiredRun(h.deps({ appBackendLimit: () => 5 }), once));
      const first = await send();
      expect(first.status).toBe(200);
      expect(JSON.stringify(first.body)).not.toContain(CANARY);
      expect(code(await send())).toBe("nonce_reused");
      expect((await respond(() => appBackendDesiredRun(h.deps(), { method: "POST", headers: {}, body: Buffer.from("{}") }))).status).toBe(401);
      await h.admin.query("UPDATE runners SET protocol_version = 21 WHERE id = $1", [r.runnerId]);
      expect((await desired(r.key)).status).toBe(404);
    });
  });

  describe("G3: the digest rides on the claim and heartbeat replies, to a capable runner only", () => {
    it("adds it to the idle claim reply and the heartbeat reply, equal to the list's, and moves it when a stop empties the list", async () => {
      const r = await rig();
      await issue(r, "start");
      const list = (await desired(r.key)).body as { digest: string };
      const claim = await runClaim(r.key);
      expect(claim.body).toEqual({ retry_after: 60, app_backend_digest: list.digest, machine_job: true });
      expect((await beat(r.key)).body).toEqual({ continue: true, lease_expires_at: "2026-11-21T12:01:30.000Z", app_backend_digest: list.digest });
      await issue(r, "stop");
      const after = (await runClaim(r.key)).body as { app_backend_digest: string };
      expect(after.app_backend_digest).toBe(appBackendDesiredDigest([]));
      expect(after.app_backend_digest).not.toBe(list.digest);
    });
    it("leaves a runner without the capability, or below protocol 22, with the replies it always had", async () => {
      const old = await rig({ caps: ["survey_v1"] });
      await issue(old, "start");
      expect((await runClaim(old.key)).body).toEqual({ retry_after: 60 });
      expect((await beat(old.key)).body).toEqual({ continue: true, lease_expires_at: "2026-11-21T12:01:30.000Z" });
      const r = await rig();
      await h.admin.query("UPDATE runners SET protocol_version = 21 WHERE id = $1", [r.runnerId]);
      expect((await runClaim(r.key)).body).toEqual({ retry_after: 60 });
      expect((await beat(r.key)).body).toEqual({ continue: true, lease_expires_at: "2026-11-21T12:01:30.000Z" });
    });
    it("is the digest of the empty list while the apps surface is off, so the takedown reaches a running backend with the next claim", async () => {
      const r = await rig();
      await issue(r, "start");
      const on = (await runClaim(r.key)).body as { app_backend_digest: string };
      const off = (await runClaim(r.key, { surfaceOn: async () => false })).body as { app_backend_digest: string };
      expect(off.app_backend_digest).toBe(appBackendDesiredDigest([]));
      expect(off.app_backend_digest).not.toBe(on.app_backend_digest);
    });
    it("never costs the claim: a list that cannot be read leaves the digest out", async () => {
      const r = await rig();
      await h.admin.query("ALTER TABLE app_backends RENAME TO app_backends_x");
      try {
        expect((await runClaim(r.key)).body).toEqual({ retry_after: 60 });
      } finally {
        await h.admin.query("ALTER TABLE app_backends_x RENAME TO app_backends");
      }
    });
  });

  describe("G2: the files of the job's own version", () => {
    it("answers the file's exact bytes, no-store, for a delivered start", async () => {
      const r = await rig();
      const res = await fileOf(r.key, await delivered(r), "server-dist/main.js");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(Buffer.from((res as unknown as { binary: Uint8Array }).binary).toString("utf8")).toBe(CODE);
      expect(res.headers).toMatchObject({ "cache-control": "no-store" });
    });
    it("refuses a path the job does not list, and a path outside server-dist or with a dot segment", async () => {
      const r = await rig();
      const jobId = await delivered(r);
      await h.admin.query("UPDATE app_versions SET files = files || $2::jsonb WHERE id = $1", [r.versionId, JSON.stringify([{ path: "server-dist/unlisted.js", sha256: sha(CODE), content_type: "text/javascript; charset=utf-8" }])]);
      await h.admin.query("INSERT INTO app_blob_refs (account_id, holder, path, sha256, content_type) VALUES ($1, $2, 'server-dist/unlisted.js', $3, 'text/javascript; charset=utf-8')", [r.who.accountId, r.versionId, sha(CODE)]);
      expect((await fileOf(r.key, jobId, "server-dist/unlisted.js")).status).toBe(404);
      for (const path of ["index.html", "server-dist/../x", "/etc/passwd", "server-dist/-x.js", ""]) expect((await fileOf(r.key, jobId, path)).status, path).toBe(400);
    });
    it("refuses another runner's job, a job not delivered, one that ended, a stop job and a surface that is off", async () => {
      const r = await rig();
      expect((await issue(r, "start")).status).toBe(202);
      const waiting = (await h.admin.query<{ id: string }>("SELECT id FROM machine_jobs WHERE install_id = $1", [r.installId])).rows[0]!.id;
      expect(code(await fileOf(r.key, waiting, "server-dist/main.js"))).toBe("job_not_active");
      await claimJob(r);
      const stranger = await rig();
      expect((await fileOf(stranger.key, waiting, "server-dist/main.js")).status).toBe(404);
      expect(code(await fileOf(r.key, waiting, "server-dist/main.js", { surfaceOn: async () => false }))).toBe("surface_off");
      expect((await fileOf(r.key, waiting, "server-dist/main.js")).status).toBe(200);
      await h.admin.query("UPDATE machine_jobs SET state = 'done' WHERE id = $1", [waiting]);
      expect(code(await fileOf(r.key, waiting, "server-dist/main.js"))).toBe("job_not_active");
      await issue(r, "stop");
      const stop = (await h.admin.query<{ id: string }>("SELECT id FROM machine_jobs WHERE install_id = $1 AND kind = 'app_backend_stop'", [r.installId])).rows[0]!.id;
      await h.admin.query("UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1", [stop]);
      expect((await fileOf(r.key, stop, "server-dist/main.js")).status).toBe(404);
    });
    it("refuses a job the install has moved past: an update to a version that lists another file, and a later start", async () => {
      const r = await rig();
      const jobId = await delivered(r);
      const next = randomUUID();
      const other = "console.log('other');";
      await h.admin.query("INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript; charset=utf-8', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING", [sha(other), other.length, other]);
      await h.admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '2.0.0', '{}', $4, $5, 'pending', NULL)`, [next, r.who.accountId, r.appId, sha("b2"), JSON.stringify([{ path: "server-dist/main.js", sha256: sha(other), content_type: "text/javascript; charset=utf-8" }])]);
      await h.admin.query("UPDATE app_installs SET version_id = $2 WHERE id = $1", [r.installId, next]);
      expect(code(await fileOf(r.key, jobId, "server-dist/main.js"))).toBe("job_stale");
      await h.admin.query("UPDATE app_installs SET version_id = $2 WHERE id = $1", [r.installId, r.versionId]);
      expect((await fileOf(r.key, jobId, "server-dist/main.js")).status).toBe(200);
      await h.admin.query("UPDATE app_backends SET generation = generation + 1 WHERE install_id = $1", [r.installId]);
      expect(code(await fileOf(r.key, jobId, "server-dist/main.js"))).toBe("job_not_active");
    });
  });

  describe("FU-572: a job over 8 KiB is a named refusal", () => {
    it("answers 409 job_too_large for an app that declares too many files, and records nothing", async () => {
      const r = await rig({ extra: 60 });
      const res = await issue(r, "start");
      expect([res.status, code(res)]).toEqual([409, "job_too_large"]);
      expect(await jobsOf(r)).toEqual([]);
      expect((await h.admin.query("SELECT 1 FROM app_backends WHERE install_id = $1", [r.installId])).rowCount).toBe(0);
      const small = await rig({ extra: 3 });
      expect((await issue(small, "start")).status).toBe(202);
    });
  });

  describe("FU-573: a start on another machine stops the old one", () => {
    async function twoMachines() {
      const r = await rig();
      const key = newKey();
      const second = await registerKey(h.admin, r.who.accountId, r.who.userId, key);
      return { r, key, second };
    }
    it("records a stop job for the old machine at the assignment's generation, and leaves the start on the new one", async () => {
      const { r, key, second } = await twoMachines();
      expect((await issue(r, "start")).status).toBe(202);
      const moved = await issue(r, "start", { runner: second });
      expect(moved.status, JSON.stringify(moved.body)).toBe(202);
      expect((moved.body as { generation: number }).generation).toBe(2);
      const jobs = await jobsOf(r);
      const summary = jobs.map((j) => [j.kind, j.state, j.runner_id, j.job.job.generation]);
      expect(summary).toHaveLength(3);
      expect(summary).toEqual(expect.arrayContaining([["app_backend_start", "superseded", r.runnerId, 1], ["app_backend_start", "issued", second, 2], ["app_backend_stop", "issued", r.runnerId, 2]]));
      expect(jobs.find((j) => j.kind === "app_backend_stop")!.job.job.reason).toBe("person");
      expect((await h.admin.query("SELECT runner_id, generation, desired FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ runner_id: second, generation: 2, desired: "running" });
      // the old machine is handed the stop (it is the safe direction and needs nothing but the capability)
      const got = AppBackendClaimReply.parse((await claimJob(r)).body);
      expect(got.signed_job.job).toMatchObject({ kind: "app_backend_stop", runner_id: r.runnerId, generation: 2 });
      expect(key).toBeDefined();
    });
    it("does nothing extra for a restart on the same machine, a first start, or a start that is refused", async () => {
      const { r, second } = await twoMachines();
      await issue(r, "start");
      await issue(r, "start");
      expect((await jobsOf(r)).filter((j) => j.kind === "app_backend_stop")).toEqual([]);
      const refused = await issue(r, "start", { runner: second, limit: 0 });
      expect(code(refused)).toBe("backend_not_in_plan");
      expect((await jobsOf(r)).filter((j) => j.kind === "app_backend_stop")).toEqual([]);
      expect((await h.admin.query("SELECT runner_id FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ runner_id: r.runnerId });
    });
    it("is not a way to stop a machine: the functions refuse a runner session, a member, a forged job and the machine that holds the backend", async () => {
      const { r, second } = await twoMachines();
      await issue(r, "start");
      await issue(r, "start", { runner: second });
      const call = async (sets: Record<string, string>, sql: string, args: unknown[]) => {
        const c = await h.appPool.connect();
        try {
          await c.query("BEGIN");
          for (const [k, v] of Object.entries({ "app.account_id": r.who.accountId, "app.user_id": r.who.userId, ...sets })) await c.query("SELECT set_config($1, $2, true)", [k, v]);
          await c.query(sql, args);
          return null;
        } catch (e) {
          return (e as { code?: string; message?: string }).code ?? String(e);
        } finally {
          await c.query("ROLLBACK");
          c.release();
        }
      };
      const stop = (await jobsOf(r)).find((j) => j.kind === "app_backend_stop")!;
      const now = new Date();
      const old = "SELECT app_backend_issue_old_stop($1, $2, $3, $4::jsonb, $5, $6)";
      const forged = (patch: object) => [randomUUID(), r.appId, r.runnerId, JSON.stringify({ job: { ...stop.job.job, ...patch } }), now, new Date(now.getTime() + 60_000)];
      expect(await call({ "app.runner_id": r.runnerId }, old, forged({}))).toBe("42501");
      expect(await call({ "app.runner_id": r.runnerId }, "SELECT app_backend_holder($1)", [r.appId])).toBe("42501");
      const member = randomUUID();
      await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [member, `${member}@example.test`]);
      await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [r.who.accountId, member]);
      expect(await call({ "app.user_id": member }, old, forged({}))).toBe("42501");
      expect(await call({}, old, forged({ generation: 9 }))).toBe("P0001");
      expect(await call({}, old, [randomUUID(), r.appId, second, JSON.stringify({ job: { ...stop.job.job, runner_id: second } }), now, new Date(now.getTime() + 60_000)])).toBe("P0001");
    });
  });
});

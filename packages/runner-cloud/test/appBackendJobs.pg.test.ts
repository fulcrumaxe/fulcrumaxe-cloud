import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resetPlanDataCache } from "@fx/plan-data";
import { AppBackendClaimReply, AppBackendJob, MACHINE_JOB_CLAIM_PATH, signAppBackendJob } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { HELLO_PATH, issueAppBackendJob, machineJobClaimRun, runnerHello, type AppBackendAction } from "../src/index.js";
import { appBackendLimitFor } from "@fx/spend";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] Forge FA-11a (migration 1170): issuing, stopping and deleting an app backend job, against the real definers, row security forced, real Ed25519 signatures and the real claim path.
 * One test or more for each control of the security review (C1 to C5, C9), the canary of C7 for this PR's own rows, and the named refusal for a secret with no stored value.
 */
describe("app backend jobs [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const keys = generateKeyPairSync("ed25519");
  const signer = async () => ({ keyId: "job-key-test", signEngineCommand: () => { throw new Error("unused"); }, signAppBackendJob: (j: AppBackendJob) => signAppBackendJob(j, "job-key-test", keys.privateKey) }) as never;
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const CODE = "console.log('backend');";
  const MANIFEST = { manifest_version: 1, name: "Board", version: "1.0.0", entry: "index.html", scopes: ["backend:call"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: [], egress: ["api.example.com"], egress_from_secret: [], data_mb: 100 } };

  interface Rig { who: SeedRefs; runnerId: string; key: TestKey; appId: string; installId: string; limit: { v: number } }
  /** A fresh account with an installed app that has a backend and a machine whose hello says `caps`, `engine`. */
  async function rig(o: { join?: Rig; manifest?: object; origin?: string; caps?: string[]; engine?: "os_sandbox" | "microvm"; limit?: number; scopes?: string[] } = {}): Promise<Rig> {
    const who = o.join?.who ?? (await seedAccount(h.admin, randomUUID()));
    const key = o.join?.key ?? newKey();
    const runnerId = o.join?.runnerId ?? (await registerKey(h.admin, who.accountId, who.userId, key));
    const engine = o.engine ?? "os_sandbox";
    if (o.join === undefined) {
      const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, {
        protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: engine === "microvm" ? "microvm" : "host_sandbox", capabilities: o.caps ?? [],
        facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: engine },
      })));
      expect(hello.status, JSON.stringify(hello.body)).toBe(200);
    }
    await h.admin.query("INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript; charset=utf-8', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING", [sha(CODE), CODE.length, CODE]);
    const appId = randomUUID(), versionId = randomUUID(), installId = randomUUID();
    await h.admin.query("INSERT INTO apps (id, account_id, name, origin) VALUES ($1, $2, 'Board', $3)", [appId, who.accountId, o.origin ?? "authored"]);
    await h.admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', $4, $5, $6, 'approved', now())`,
      [versionId, who.accountId, appId, JSON.stringify(o.manifest ?? MANIFEST), sha("bundle"), JSON.stringify([{ path: "index.html", sha256: sha("x"), content_type: "text/html; charset=utf-8" }, { path: "server-dist/main.js", sha256: sha(CODE), content_type: "text/javascript; charset=utf-8" }])]);
    await h.admin.query("INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)", [installId, who.accountId, appId, versionId]);
    for (const scope of o.scopes ?? ["backend:call"]) await h.admin.query("INSERT INTO app_install_scopes (install_id, scope) VALUES ($1, $2)", [installId, scope]);
    return { who, runnerId, key, appId, installId, limit: { v: o.limit ?? 5 } };
  }
  const call = (r: Rig, action: AppBackendAction, o: { runner?: string; appId?: string; userId?: string } = {}) =>
    respond(() => issueAppBackendJob(h.deps({ engineCommandSigner: signer, appBackendLimit: () => r.limit.v }), { accountId: r.who.accountId, userId: o.userId ?? r.who.userId }, o.appId ?? r.appId, action, action === "start" ? { runner_id: o.runner ?? r.runnerId } : null));
  const code = (res: { body: unknown }) => (res.body as { error?: { code?: string } }).error?.code;
  const jobs = async (r: Rig) => (await h.admin.query<{ kind: string; state: string; job: unknown }>("SELECT kind, state, job FROM machine_jobs WHERE install_id = $1 ORDER BY issued_at, id", [r.installId])).rows;
  const place = (r: Rig) => h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [r.who.repoId, r.who.accountId, r.runnerId]);
  const setSecret = (r: Rig, name: string, value: string) => h.admin.query("INSERT INTO app_install_secrets (install_id, account_id, name, sealed) VALUES ($1, $2, $3, convert_to($4, 'UTF8'))", [r.installId, r.who.accountId, name, value]);
  /** Runs `sql` in the app_user role with the given session settings, in a transaction that is rolled back. Resolves to the Postgres error code or null. */
  const asApp = async (r: Rig, sets: Record<string, string>, sql: string, args: unknown[] = []): Promise<string | null> => {
    const c = await h.appPool.connect();
    try {
      await c.query("BEGIN");
      for (const [k, v] of Object.entries({ "app.account_id": r.who.accountId, "app.user_id": r.who.userId, ...sets })) await c.query("SELECT set_config($1, $2, true)", [k, v]);
      await c.query(sql, args);
      return null;
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  };
  const PREPARE = "SELECT * FROM app_backend_prepare($1::uuid, $2::uuid, 'app_backend_start', 5)";

  it("issues a start: the signed job is closed, bound to the install and machine, and recorded with its generation", async () => {
    const r = await rig();
    const res = await call(r, "start");
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const [job] = await jobs(r);
    const parsed = AppBackendJob.parse((job!.job as { job: unknown }).job);
    expect(parsed).toMatchObject({ kind: "app_backend_start", install_id: r.installId, runner_id: r.runnerId, generation: 1, origin: "authored", entry: "server-dist/main.js", egress_hosts: ["api.example.com"], secret_names: [] });
    expect(parsed.kind === "app_backend_start" && parsed.files).toEqual([{ path: "server-dist/main.js", sha256: sha(CODE), size: CODE.length }]);
    expect((await h.admin.query("SELECT generation, desired FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ generation: 1, desired: "running" });
  });

  describe("C2: who may issue", () => {
    it("refuses an install of one account with a machine of another, and a machine that is not live", async () => {
      const a = await rig();
      const b = await rig();
      expect(code(await call(a, "start", { runner: b.runnerId }))).toBe("not_found");
      await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [a.runnerId]);
      expect(code(await call(a, "start"))).toBe("not_found");
      expect(await jobs(a)).toEqual([]);
    });
    it("refuses a member who is not an owner or admin with 403, and a runner session and a platform_ops login", async () => {
      const r = await rig();
      const member = randomUUID();
      await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [member, `${member}@example.test`]);
      await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [r.who.accountId, member]);
      const denied = await call(r, "start", { userId: member });
      expect(denied.status).toBe(403);
      expect(await asApp(r, { "app.runner_id": r.runnerId }, PREPARE, [r.appId, r.runnerId])).toBe("42501");
      const ops = await h.opsPool.connect();
      try {
        await ops.query("BEGIN");
        await ops.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [r.who.accountId, r.who.userId]);
        await expect(ops.query(PREPARE, [r.appId, r.runnerId])).rejects.toMatchObject({ code: "42501" });
      } finally {
        await ops.query("ROLLBACK");
        ops.release();
      }
      expect(await jobs(r)).toEqual([]);
    });
    it("refuses a start while the apps surface is off for the account, and still takes a stop", async () => {
      const r = await rig();
      expect((await call(r, "start")).status).toBe(202);
      const staff = randomUUID();
      await h.admin.query("INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)", [staff, `${staff}@example.test`]);
      await h.admin.query("INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'apps', 'off', $2, 'test')", [r.who.accountId, staff]);
      expect(code(await call(r, "start"))).toBe("surface_off");
      expect((await call(r, "stop")).status).toBe(202);
    });
    it("refuses a start without the approved backend call scope", async () => {
      const r = await rig({ scopes: ["repos:read"] });
      expect(code(await call(r, "start"))).toBe("scope_not_approved");
    });
    it("refuses signed bytes that disagree with the records (the generation, the files)", async () => {
      const r = await rig();
      const good = await call(r, "start");
      expect(good.status).toBe(202);
      const forged = JSON.parse(JSON.stringify((await jobs(r))[0]!.job)) as { job: { generation: number; files: { sha256: string }[] } };
      forged.job.files[0]!.sha256 = "0".repeat(64);
      const id = randomUUID();
      const now = new Date();
      forged.job.generation = 2;
      expect(await asApp(r, {}, "SELECT app_backend_issue($1, $2, $3, 'app_backend_start', $4::jsonb, $5, $6, 5)", [id, r.appId, r.runnerId, JSON.stringify(forged), now, new Date(now.getTime() + 60_000)])).toBe("P0001");
    });
  });

  describe("C3, C4: the manifest names no reserved secret", () => {
    const withSecrets = (names: string[]) => ({ ...MANIFEST, backend: { ...MANIFEST.backend, secrets: names.map((name) => ({ name, label: name })) } });
    it("refuses at issue a forged manifest that declares NODE_OPTIONS or another reserved name, even with a value stored", async () => {
      for (const name of ["NODE_OPTIONS", "ld_preload", "HTTPS_PROXY", "FX_TOKEN", "PATH"]) {
        const r = await rig({ manifest: withSecrets([name]) });
        await h.admin.query("INSERT INTO app_install_secrets (install_id, account_id, name, sealed) VALUES ($1, $2, 'DATABASE_URL', 'x')", [r.installId, r.who.accountId]);
        expect(code(await call(r, "start")), name).toBe("secret_name_refused");
        expect(await jobs(r)).toEqual([]);
      }
    });
  });

  describe("C3, C4: a host-tool secret name is a named refusal, not a fault", () => {
    it("answers secret_name_refused (no job row) for names the database rule passes but the runner refuses", async () => {
      for (const name of ["LANG", "LC_ALL", "GLIBC_TUNABLES", "SYSTEMD_X", "BASH_ENV"]) {
        const r = await rig({ manifest: { ...MANIFEST, backend: { ...MANIFEST.backend, secrets: [{ name, label: name }] } } });
        await h.admin.query("INSERT INTO app_install_secrets (install_id, account_id, name, sealed) VALUES ($1, $2, $3, 'x')", [r.installId, r.who.accountId, name]);
        const res = await call(r, "start");
        expect(res.status, name).toBe(409);
        expect(code(res), name).toBe("secret_name_refused");
        expect(await jobs(r)).toEqual([]);
      }
    });
  });

  describe("a schema failure that is not a refused secret name stays a fault", () => {
    it("does not turn another ZodError from the signer into secret_name_refused", async () => {
      const r = await rig();
      const other = Object.assign(new Error("schema"), { name: "ZodError", issues: [{ message: "Expected string, received number", path: ["host"] }] });
      const badSigner = async () => ({ keyId: "job-key-test", signEngineCommand: () => { throw new Error("unused"); }, signAppBackendJob: () => { throw other; } }) as never;
      const res = await respond(() => issueAppBackendJob(h.deps({ engineCommandSigner: badSigner, appBackendLimit: () => r.limit.v }), { accountId: r.who.accountId, userId: r.who.userId }, r.appId, "start", { runner_id: r.runnerId }));
      expect(res.status).toBe(500);
      expect(code(res)).not.toBe("secret_name_refused");
      expect(await jobs(r)).toEqual([]);
    });
  });

  describe("a declared secret needs a stored value", () => {
    it("refuses with secret_not_set while the store has no value, and issues once it has one", async () => {
      const r = await rig({ manifest: { ...MANIFEST, backend: { ...MANIFEST.backend, secrets: [{ name: "DATABASE_URL", label: "Database" }] } } });
      const refused = await call(r, "start");
      expect(refused.status).toBe(409);
      expect(code(refused)).toBe("secret_not_set");
      expect(await jobs(r)).toEqual([]);
      await setSecret(r, "DATABASE_URL", "postgres://x");
      expect((await call(r, "start")).status).toBe(202);
    });
  });

  describe("C7: no secret in the stored job, the reply or the logs", () => {
    it("keeps a planted value out of machine_jobs.job, the route's reply and every log line", async () => {
      const CANARY = `canary-${randomUUID()}-secret`;
      const r = await rig({ manifest: { ...MANIFEST, backend: { ...MANIFEST.backend, secrets: [{ name: "DATABASE_URL", label: "Database" }], egress_from_secret: ["DATABASE_URL"] } } });
      await setSecret(r, "DATABASE_URL", CANARY);
      const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "info")];
      const lines: string[] = [];
      const res = await respond(() => issueAppBackendJob(h.deps({ engineCommandSigner: signer, appBackendLimit: () => 5, log: (l: string) => lines.push(l) } as never), { accountId: r.who.accountId, userId: r.who.userId }, r.appId, "start", { runner_id: r.runnerId }));
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const stored = JSON.stringify((await jobs(r)).map((j) => j.job));
      expect(stored).toContain("DATABASE_URL");
      for (const text of [stored, JSON.stringify(res), ...lines, ...logs.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" ")))]) expect(text).not.toContain(CANARY);
      logs.forEach((s) => s.mockRestore());
    });
  });

  describe("C9: the plan cap", () => {
    it("lets exactly one of two parallel starts through at limit - 1, refuses over the cap and counts a restart once", async () => {
      const a = await rig();
      const b = await rig({ join: a });
      const both = { ...a, limit: { v: 1 } };
      const results = await Promise.all([call(both, "start"), call(both, "start", { appId: b.appId })]);
      expect(results.map((x) => x.status).sort()).toEqual([202, 402]);
      expect(results.map(code).filter(Boolean)).toEqual(["backend_not_in_plan"]);
      const running = (await h.admin.query<{ app_id: string }>("SELECT i.app_id FROM app_backends b JOIN app_installs i ON i.id = b.install_id WHERE b.account_id = $1 AND b.desired = 'running'", [a.who.accountId])).rows;
      expect(running).toHaveLength(1);
      expect((await call(both, "start", { appId: running[0]!.app_id })).status).toBe(202);
    });
    it("refuses at a limit of 0, which is the plan data's reading of a missing or unpaid figure", async () => {
      const r = await rig({ limit: 0 });
      expect(code(await call(r, "start"))).toBe("backend_not_in_plan");
    });
  });

  // FU-571 (owner ruling 12-12): the limit is read from the account's own rows through the real figure function, not injected.
  describe("FU-571: an account paying for the Engine plan with no hosted plan", () => {
    const saved = process.env.FX_PLAN_DATA;
    afterAll(() => {
      if (saved === undefined) delete process.env.FX_PLAN_DATA;
      else process.env.FX_PLAN_DATA = saved;
      resetPlanDataCache();
    });
    const realCall = (r: Rig, o: { appId?: string } = {}) =>
      respond(() => issueAppBackendJob(h.deps({ engineCommandSigner: signer, appBackendLimit: appBackendLimitFor }), { accountId: r.who.accountId, userId: r.who.userId }, o.appId ?? r.appId, "start", { runner_id: r.runnerId }));
    const billing = (r: Rig, set: string) => h.admin.query(`UPDATE accounts SET ${set} WHERE id = $1`, [r.who.accountId]);
    it("starts a backend up to the entry tier's figure from the plan data, refuses past it, and reads 0 once the subscription ends", async () => {
      const d = JSON.parse(readFileSync(new URL("../../plan-data/fixtures/plan-data.fixture.json", import.meta.url), "utf8"));
      d.plans.starter.appBackendLimit = 1;
      process.env.FX_PLAN_DATA = JSON.stringify(d);
      resetPlanDataCache();
      const a = await rig();
      const b = await rig({ join: a });
      await billing(a, `hosted_plan_paid = false, plan = 'team', engine_quantity = 1, stripe_subscription_status = 'active', stripe_subscription_id = 'sub_${randomUUID()}', stripe_customer_id = 'cus_${randomUUID()}'`);
      expect((await realCall(a)).status).toBe(202);
      const over = await realCall(a, { appId: b.appId });
      expect([over.status, code(over)]).toEqual([402, "backend_not_in_plan"]);
      expect((await realCall(a)).status).toBe(202); // a restart of the running one is counted once
      await billing(a, "stripe_subscription_status = 'canceled', subscription_ended_at = now()");
      expect(code(await realCall(a))).toBe("backend_not_in_plan");
      await billing(a, "stripe_subscription_status = 'active', subscription_ended_at = NULL, engine_quantity = 0");
      expect(code(await realCall(a))).toBe("backend_not_in_plan"); // no engine item, or never synced
    });
  });

  describe("C5: the isolation table, derived on every call", () => {
    const start = async (r: Rig) => code(await call(r, "start")) ?? "ok";
    it("allows a marketplace app on a microVM machine with a project, and on a non-microVM machine with none, and refuses it on a non-microVM machine with a project", async () => {
      const vm = await rig({ origin: "marketplace", engine: "microvm" });
      await place(vm);
      expect(await start(vm)).toBe("ok");
      expect(await start(await rig({ origin: "marketplace", engine: "os_sandbox" }))).toBe("ok");
      const bad = await rig({ origin: "marketplace", engine: "os_sandbox" });
      await place(bad);
      expect(await start(bad)).toBe("machine_not_isolated");
      expect(await jobs(bad)).toEqual([]);
    });
    it("does not apply the table to an app the account made itself, and fails closed on an origin it does not know", async () => {
      const own = await rig({ origin: "authored" });
      await place(own);
      expect(await start(own)).toBe("ok");
      const odd = await rig({ origin: "listed" });
      await place(odd);
      expect(await start(odd)).toBe("machine_not_isolated");
    });
    it("reads no flag from the caller: a forged microvm setting changes nothing, and a fact flipped between two calls changes the second answer", async () => {
      const r = await rig({ origin: "marketplace", engine: "os_sandbox" });
      await place(r);
      expect(await asApp(r, { "app.microvm": "true", "app.sandbox_engine": "microvm" }, PREPARE, [r.appId, r.runnerId])).toBe("P0001");
      await h.admin.query("UPDATE runner_facts SET sandbox_engine = 'microvm' WHERE runner_id = $1", [r.runnerId]);
      expect(await start(r)).toBe("ok");
      await h.admin.query("UPDATE runner_facts SET sandbox_engine = 'os_sandbox' WHERE runner_id = $1", [r.runnerId]);
      expect(await start(r)).toBe("machine_not_isolated");
    });
    it("re-derives at offer time: a start issued while allowed is not handed over once the table refuses it", async () => {
      const r = await rig({ origin: "marketplace", engine: "microvm", caps: ["app_backend_v1"] });
      expect(await start(r)).toBe("ok");
      await h.admin.query("UPDATE runner_facts SET sandbox_engine = 'os_sandbox' WHERE runner_id = $1", [r.runnerId]);
      await place(r);
      const pickup = () => respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
      expect(await pickup()).toMatchObject({ status: 200, body: { retry_after: 60 } });
      await h.admin.query("DELETE FROM project_placements WHERE runner_id = $1", [r.runnerId]);
      const got = AppBackendClaimReply.parse((await pickup()).body);
      expect(got.signed_job.job.kind).toBe("app_backend_start");
    });
  });

  describe("C1: the offer rule", () => {
    it.each([
      ["a runner without the capability", ["survey_v1"]],
      ["a runner with it", ["app_backend_v1"]],
    ])("%s", async (_name, caps) => {
      const r = await rig({ caps });
      expect((await call(r, "start")).status).toBe(202);
      const got = await respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
      expect("signed_job" in (got.body as object)).toBe(caps.includes("app_backend_v1"));
    });
    it("gives nothing to a protocol 21 hello that lists the capability", async () => {
      const r = await rig({ caps: ["app_backend_v1"] });
      await h.admin.query("UPDATE runners SET protocol_version = 21 WHERE id = $1", [r.runnerId]);
      await call(r, "start");
      expect("signed_job" in ((await respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})))).body as object)).toBe(false);
    });
  });

  describe("stop and delete", () => {
    it("count the generation up, replace a start that is still waiting so it is never offered, and go to the machine that holds the backend", async () => {
      const r = await rig({ caps: ["app_backend_v1"] });
      await call(r, "start");
      const other = newKey();
      const otherRunner = await registerKey(h.admin, r.who.accountId, r.who.userId, other);
      const stop = await call({ ...r, runnerId: otherRunner }, "stop");
      expect(stop.status).toBe(202);
      expect((stop.body as { generation: number }).generation).toBe(2);
      expect((await jobs(r)).map((j) => [j.kind, j.state])).toEqual([["app_backend_start", "superseded"], ["app_backend_stop", "issued"]]);
      expect((await h.admin.query("SELECT runner_id, desired, generation FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ runner_id: r.runnerId, desired: "stopped", generation: 2 });
      expect((await call(r, "delete")).status).toBe(202);
      expect((await h.admin.query("SELECT desired, generation FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ desired: "deleted", generation: 3 });
    });
    it("are refused for an app that never had a backend, and take no body", async () => {
      const r = await rig();
      expect(code(await call(r, "stop"))).toBe("no_backend");
      expect(code(await call(r, "delete", { appId: randomUUID() }))).toBe("not_found");
    });
    it("a job row cannot name an install and a repository, or neither", async () => {
      const r = await rig();
      const now = new Date().toISOString();
      const job = (id: string, install: string | null) => JSON.stringify({ job: { job_id: id, kind: "app_backend_stop", runner_id: r.runnerId, install_id: install, issued_at: now, expires_at: new Date(Date.now() + 60_000).toISOString() } });
      const ins = (repo: string | null, install: string | null) => { const id = randomUUID(); return h.admin.query("INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, install_id, kind, job, issued_at, expires_at) VALUES ($1, $2, $3, $4, $5, 'app_backend_stop', $6::jsonb, $7, $8)", [id, r.who.accountId, r.runnerId, repo, install, job(id, install), now, new Date(Date.now() + 60_000).toISOString()]); };
      await expect(ins(r.who.repoId, r.installId)).rejects.toMatchObject({ code: "23514" });
      await expect(ins(null, null)).rejects.toMatchObject({ code: "23514" });
      await expect(ins(r.who.repoId, null)).rejects.toMatchObject({ code: "23514" }); // 1177 dropped the install key (a tombstone outlives its install), so a missing install is no longer refused here
    });
  });
});

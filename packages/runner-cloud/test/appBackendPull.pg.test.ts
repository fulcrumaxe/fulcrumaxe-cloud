import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { APP_BACKEND_SECRETS_PATH, APP_BACKEND_STATE_PATH, MACHINE_JOB_CLAIM_PATH, signAppBackendJob, type AppBackendJob } from "@fulcrumaxe/runner-protocol";
import { createAppSecretSealer, machineKekSource } from "@fx/model-connection";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { HELLO_PATH, appBackendSecretsRun, appBackendStateRun, issueAppBackendJob, machineJobClaimRun, runnerHello } from "../src/index.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] Forge FA-11b (migration 1174): the runner's secret pull and state report, against the real definers, row security forced, real Ed25519 signatures, the real claim path (a job is delivered the way a runner gets it)
 * and a real sealer under a real machine key. Controls C7 (nothing secret outside the one reply; a report only for an install assigned to the caller, closed words, replay refused) and G1 (pulled, never carried).
 */
describe("app backend secret pull and state report [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const keys = generateKeyPairSync("ed25519");
  const signer = async () => ({ keyId: "job-key-test", signEngineCommand: () => { throw new Error("unused"); }, signAppBackendJob: (j: AppBackendJob) => signAppBackendJob(j, "job-key-test", keys.privateKey) }) as never;
  const sealer = createAppSecretSealer(machineKekSource({ FX_MACHINE_KEK_V1: Buffer.alloc(32, 9).toString("base64") }));
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const CODE = "console.log('backend');";
  const CANARY = `canary-${randomUUID()}-value`;
  const manifest = (names: string[]) => ({ manifest_version: 1, name: "Board", version: "1.0.0", entry: "index.html", scopes: ["backend:call"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: names.map((name) => ({ name, label: name })), egress: [], egress_from_secret: [], data_mb: 100 } });

  interface Rig { who: SeedRefs; runnerId: string; key: TestKey; appId: string; installId: string }
  /** An account with a machine that lists app_backend_v1, and an installed app whose backend declares `names`, each with a sealed value `value-<name>-<CANARY>`. */
  async function rig(o: { join?: Rig; names?: string[]; store?: string[]; tag?: string } = {}): Promise<Rig> {
    const who = o.join?.who ?? (await seedAccount(h.admin, randomUUID()));
    const key = o.join?.key ?? newKey();
    const runnerId = o.join?.runnerId ?? (await registerKey(h.admin, who.accountId, who.userId, key));
    if (o.join === undefined) {
      const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, { protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: "host_sandbox", capabilities: ["app_backend_v1"], facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: "os_sandbox" } })));
      expect(hello.status, JSON.stringify(hello.body)).toBe(200);
    }
    await h.admin.query("INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript; charset=utf-8', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING", [sha(CODE), CODE.length, CODE]);
    const appId = randomUUID(), versionId = randomUUID(), installId = randomUUID();
    await h.admin.query("INSERT INTO apps (id, account_id, name) VALUES ($1, $2, 'Board')", [appId, who.accountId]);
    await h.admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', $4, $5, $6, 'approved', now())`,
      [versionId, who.accountId, appId, JSON.stringify(manifest(o.names ?? [])), sha("bundle"), JSON.stringify([{ path: "server-dist/main.js", sha256: sha(CODE), content_type: "text/javascript; charset=utf-8" }])]);
    await h.admin.query("INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)", [installId, who.accountId, appId, versionId]);
    await h.admin.query("INSERT INTO app_install_scopes (install_id, scope) VALUES ($1, 'backend:call')", [installId]);
    for (const name of o.store ?? o.names ?? []) await h.admin.query("INSERT INTO app_install_secrets (install_id, account_id, name, sealed) VALUES ($1, $2, $3, $4)", [installId, who.accountId, name, sealer.seal({ accountId: who.accountId, installId, name }, `value-${name}-${CANARY}${o.tag ? `-${o.tag}` : ""}`)]);
    return { who, runnerId, key, appId, installId };
  }
  const issue = (r: Rig, action: "start" | "stop" | "delete") =>
    respond(() => issueAppBackendJob(h.deps({ engineCommandSigner: signer, appBackendLimit: () => 5 }), { accountId: r.who.accountId, userId: r.who.userId }, r.appId, action, action === "start" ? { runner_id: r.runnerId } : null));
  const claim = (r: Rig) => respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
  /** Issues a start and has the runner take it, as FA-12 will: the job is then `delivered`. Returns its id. */
  async function delivered(r: Rig): Promise<string> {
    expect((await issue(r, "start")).status).toBe(202);
    const got = await claim(r);
    const jobId = (got.body as { signed_job: { job: { job_id: string } } }).signed_job.job.job_id;
    expect((await h.admin.query("SELECT state FROM machine_jobs WHERE id = $1", [jobId])).rows[0]).toEqual({ state: "delivered" });
    return jobId;
  }
  const pull = (key: TestKey, jobId: string, o: { deps?: Parameters<Harness["deps"]>[0]; body?: unknown } = {}) =>
    respond(() => appBackendSecretsRun(h.deps({ appSecretSealer: sealer, ...o.deps }), signed(key, APP_BACKEND_SECRETS_PATH(jobId), o.body ?? {}), jobId));
  const report = (key: TestKey, installId: string, body: unknown) => respond(() => appBackendStateRun(h.deps(), signed(key, APP_BACKEND_STATE_PATH(installId), body), installId));
  const errCode = (res: { body: unknown }) => (res.body as { error?: { code?: string } }).error?.code;
  const sealedOf = async (r: Rig) => (await h.admin.query<{ name: string; sealed: Buffer }>("SELECT name, sealed FROM app_install_secrets WHERE install_id = $1", [r.installId])).rows;

  describe("the secret pull (G1, C7)", () => {
    it("answers the named secrets, opened, with no-store; the signed job carries names only", async () => {
      const r = await rig({ names: ["DATABASE_URL", "API_KEY"] });
      const jobId = await delivered(r);
      const stored = JSON.stringify((await h.admin.query("SELECT job FROM machine_jobs WHERE id = $1", [jobId])).rows);
      expect(stored).toContain("DATABASE_URL");
      expect(stored).not.toContain(CANARY);
      const res = await pull(r.key, jobId);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.headers).toMatchObject({ "cache-control": "no-store" });
      expect(res.body).toEqual({ secrets: [{ name: "API_KEY", value: `value-API_KEY-${CANARY}` }, { name: "DATABASE_URL", value: `value-DATABASE_URL-${CANARY}` }] });
      for (const row of await sealedOf(r)) expect(row.sealed.toString("utf8")).not.toContain(CANARY);
    });
    it("gives an install that declares none an empty list, and never another install's value of the same name", async () => {
      const none = await rig();
      expect((await pull(none.key, await delivered(none))).body).toEqual({ secrets: [] });
      // Two installs of the same account hold DATABASE_URL under distinct values; A's reply must be exactly A's own set, never B's value or B's extra name.
      const a = await rig({ names: ["DATABASE_URL"], tag: "A" });
      const b = await rig({ join: a, names: ["DATABASE_URL", "OTHER_ONLY"], tag: "B" });
      expect(b.installId).not.toBe(a.installId);
      const aJob = await delivered(a);
      const res = await pull(a.key, aJob);
      expect(res.body).toEqual({ secrets: [{ name: "DATABASE_URL", value: `value-DATABASE_URL-${CANARY}-A` }] });
      await h.admin.query("UPDATE machine_jobs SET state = 'done' WHERE id = $1", [aJob]);
      expect(JSON.stringify(res.body)).not.toContain("-B");
      expect((await pull(b.key, await delivered(b))).body).toEqual({ secrets: [{ name: "DATABASE_URL", value: `value-DATABASE_URL-${CANARY}-B` }, { name: "OTHER_ONLY", value: `value-OTHER_ONLY-${CANARY}-B` }] });
    });
    it("refuses another runner's job with 404, whether the runner is of the same account or another one", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      const jobId = await delivered(r);
      const sameAccount = newKey();
      await registerKey(h.admin, r.who.accountId, r.who.userId, sameAccount);
      const other = await rig({ names: ["DATABASE_URL"] });
      for (const key of [sameAccount, other.key]) {
        const res = await pull(key, jobId);
        expect(res.status, errCode(res)).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain(CANARY);
      }
    });
    it("refuses a job that is not delivered yet, one that has ended, one that has expired, and any id that is not a job", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      expect((await issue(r, "start")).status).toBe(202);
      const waiting = (await h.admin.query<{ id: string }>("SELECT id FROM machine_jobs WHERE install_id = $1", [r.installId])).rows[0]!.id;
      expect(errCode(await pull(r.key, waiting))).toBe("job_not_active");
      await claim(r);
      for (const state of ["done", "failed", "superseded", "expired"]) {
        await h.admin.query("UPDATE machine_jobs SET state = $2 WHERE id = $1", [waiting, state]);
        const res = await pull(r.key, waiting);
        expect([res.status, errCode(res)], state).toEqual([409, "job_not_active"]);
      }
      await h.admin.query("UPDATE machine_jobs SET state = 'delivered' WHERE id = $1", [waiting]);
      expect((await pull(r.key, waiting)).status).toBe(200);
      // One base time: two Date.now() calls can differ by a millisecond, which makes the life 30 min + 1 ms and breaks machine_jobs_life.
      const base = Date.now();
      const [issued, expires] = [new Date(base - 10_800_000).toISOString(), new Date(base - 9_000_000).toISOString()];
      await h.admin.query("UPDATE machine_jobs SET issued_at = $2::timestamptz, expires_at = $3::timestamptz, job = jsonb_set(jsonb_set(job, '{job,issued_at}', to_jsonb($4::text)), '{job,expires_at}', to_jsonb($5::text)) WHERE id = $1", [waiting, issued, expires, issued, expires]);
      expect(errCode(await pull(r.key, waiting))).toBe("job_not_active");
      expect((await pull(r.key, randomUUID())).status).toBe(404);
      expect((await pull(r.key, "not-an-id")).status).toBe(404);
    });
    it("refuses a stop or delete job (no secrets), and a start that a later stop has made stale", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      const jobId = await delivered(r);
      expect((await pull(r.key, jobId)).status).toBe(200);
      await h.admin.query("UPDATE machine_jobs SET state = 'done' WHERE id = $1", [jobId]);
      expect((await issue(r, "stop")).status).toBe(202);
      const stop = (await h.admin.query<{ id: string }>("SELECT id FROM machine_jobs WHERE install_id = $1 AND kind = 'app_backend_stop'", [r.installId])).rows[0]!.id;
      await h.admin.query("UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1", [stop]);
      expect((await pull(r.key, stop)).status).toBe(404);
      await h.admin.query("UPDATE machine_jobs SET state = 'done' WHERE id = $1", [stop]);
      await h.admin.query("UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1", [jobId]);
      expect([(await pull(r.key, jobId)).status]).toEqual([409]);
    });
    it("refuses a start whose declared secret has lost its value", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      const jobId = await delivered(r);
      await h.admin.query("DELETE FROM app_install_secrets WHERE install_id = $1", [r.installId]);
      const res = await pull(r.key, jobId);
      expect([res.status, errCode(res)]).toEqual([409, "secret_not_set"]);
    });
    it("answers 503 with no sealer or no machine key, 409 for a blob that does not open, and 404 surface_off while the apps surface is off", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      const jobId = await delivered(r);
      expect((await pull(r.key, jobId, { deps: { appSecretSealer: null } })).status).toBe(503);
      expect((await pull(r.key, jobId, { deps: { appSecretSealer: createAppSecretSealer(machineKekSource({})) } })).status).toBe(503);
      expect(errCode(await pull(r.key, jobId, { deps: { surfaceOn: async () => false } }))).toBe("surface_off");
      await h.admin.query("UPDATE app_install_secrets SET sealed = decode(repeat('ab', 100), 'hex') WHERE install_id = $1", [r.installId]);
      const bad = await pull(r.key, jobId);
      expect([bad.status, errCode(bad)]).toEqual([409, "secret_unreadable"]);
      expect(JSON.stringify(bad.body)).not.toContain(CANARY);
    });
    it("refuses a body with anything in it, a replayed request, and an unsigned one", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      const jobId = await delivered(r);
      expect((await pull(r.key, jobId, { body: { extra: 1 } })).status).toBe(400);
      const once = signed(r.key, APP_BACKEND_SECRETS_PATH(jobId), {});
      const send = () => respond(() => appBackendSecretsRun(h.deps({ appSecretSealer: sealer }), once, jobId));
      expect((await send()).status).toBe(200);
      expect(errCode(await send())).toBe("nonce_reused");
      expect((await respond(() => appBackendSecretsRun(h.deps({ appSecretSealer: sealer }), { method: "POST", headers: {}, body: Buffer.from("{}") }, jobId))).status).toBe(401);
    });
    it("keeps the value out of every log line", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      const jobId = await delivered(r);
      const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "info")];
      const lines: string[] = [];
      const res = await pull(r.key, jobId, { deps: { log: (l: string) => lines.push(l) } as never });
      expect(res.status).toBe(200);
      for (const text of [...lines, ...logs.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" ")))]) expect(text).not.toContain(CANARY);
      logs.forEach((s) => s.mockRestore());
    });
    it("is the only way to the sealed column: app_user cannot read it or become the definer, and a platform_ops login is refused", async () => {
      const r = await rig({ names: ["DATABASE_URL"] });
      const jobId = await delivered(r);
      const app = await h.appPool.connect();
      try {
        await app.query("BEGIN");
        await app.query("SELECT set_config('app.account_id', $1, true)", [r.who.accountId]);
        await expect(app.query("SELECT sealed FROM app_install_secrets")).rejects.toMatchObject({ code: "42501" });
        await app.query("ROLLBACK");
        await expect(app.query("SET ROLE app_backend_secret_definer")).rejects.toMatchObject({ code: "42501" });
      } finally {
        await app.query("ROLLBACK");
        app.release();
      }
      const ops = await h.opsPool.connect();
      try {
        await ops.query("BEGIN");
        await ops.query("SELECT set_config('app.account_id', $1, true), set_config('app.runner_id', $2, true)", [r.who.accountId, r.runnerId]);
        await expect(ops.query("SELECT * FROM app_backend_secrets($1)", [jobId])).rejects.toMatchObject({ code: "42501" });
      } finally {
        await ops.query("ROLLBACK");
        ops.release();
      }
    });
  });

  describe("the state report (C7)", () => {
    it("records a closed state and code for the install assigned to the caller, with the time, and moves nothing else", async () => {
      const r = await rig();
      await delivered(r);
      const before = (await h.admin.query("SELECT updated_at, generation, desired FROM app_backends WHERE install_id = $1", [r.installId])).rows[0];
      const res = await report(r.key, r.installId, { state: "crashed", code: "out_of_memory" });
      expect([res.status, res.body]).toEqual([200, { recorded: true }]);
      const row = (await h.admin.query("SELECT reported_state, reported_code, reported_at, updated_at, generation, desired FROM app_backends WHERE install_id = $1", [r.installId])).rows[0];
      expect(row).toMatchObject({ reported_state: "crashed", reported_code: "out_of_memory", updated_at: before.updated_at, generation: before.generation, desired: before.desired });
      expect(row.reported_at).toBeInstanceOf(Date);
    });
    it("is 404 for another runner's install (the same account's or another's) and for an install with no backend, and changes nothing", async () => {
      const r = await rig();
      await delivered(r);
      const sameAccount = newKey();
      await registerKey(h.admin, r.who.accountId, r.who.userId, sameAccount);
      const other = await rig();
      const bare = await rig({ join: r });
      for (const [key, install] of [[sameAccount, r.installId], [other.key, r.installId], [r.key, other.installId], [r.key, bare.installId], [r.key, randomUUID()]] as const) {
        const res = await report(key, install, { state: "running", code: "none" });
        expect([res.status, errCode(res)], install).toEqual([404, "not_found"]);
      }
      expect((await h.admin.query("SELECT reported_state FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ reported_state: null });
    });
    it("is 404 once the install is assigned to another machine", async () => {
      const r = await rig();
      await delivered(r);
      const next = newKey();
      const nextRunner = await registerKey(h.admin, r.who.accountId, r.who.userId, next);
      await h.admin.query("UPDATE app_backends SET runner_id = $2 WHERE install_id = $1", [r.installId, nextRunner]);
      expect((await report(r.key, r.installId, { state: "stopped", code: "none" })).status).toBe(404);
      expect((await report(next, r.installId, { state: "stopped", code: "none" })).status).toBe(200);
    });
    it.each([
      ["a state outside the enum", { state: "exploded", code: "none" }],
      ["a code outside the list", { state: "failed", code: "the password is hunter2" }],
      ["a missing code", { state: "failed" }],
      ["an extra field", { state: "failed", code: "none", log: "line" }],
      ["free text in the state", { state: "running\nsecret", code: "none" }],
    ])("refuses %s with 400 and stores nothing", async (_n, body) => {
      const r = await rig();
      await delivered(r);
      const res = await report(r.key, r.installId, body);
      expect([res.status, errCode(res)]).toEqual([400, "invalid_message"]);
      expect((await h.admin.query("SELECT reported_state, reported_code FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ reported_state: null, reported_code: null });
    });
    it("refuses a replayed request and clears the report when the install is issued again", async () => {
      const r = await rig();
      await delivered(r);
      const once = signed(r.key, APP_BACKEND_STATE_PATH(r.installId), { state: "running", code: "none" });
      const send = () => respond(() => appBackendStateRun(h.deps(), once, r.installId));
      expect((await send()).status).toBe(200);
      expect(errCode(await send())).toBe("nonce_reused");
      expect((await issue(r, "stop")).status).toBe(202);
      expect((await h.admin.query("SELECT reported_state, reported_code, reported_at FROM app_backends WHERE install_id = $1", [r.installId])).rows[0]).toEqual({ reported_state: null, reported_code: null, reported_at: null });
    });
    it("is not gated by the apps surface: a stop must always be reportable", async () => {
      const r = await rig();
      await delivered(r);
      expect((await respond(() => appBackendStateRun(h.deps({ surfaceOn: async () => false }), signed(r.key, APP_BACKEND_STATE_PATH(r.installId), { state: "stopped", code: "none" }), r.installId))).status).toBe(200);
    });
    it("refuses a platform_ops login, and a code the table does not know", async () => {
      const r = await rig();
      await delivered(r);
      const ops = await h.opsPool.connect();
      try {
        await ops.query("BEGIN");
        await ops.query("SELECT set_config('app.account_id', $1, true), set_config('app.runner_id', $2, true)", [r.who.accountId, r.runnerId]);
        await expect(ops.query("SELECT app_backend_report($1, 'running', 'none')", [r.installId])).rejects.toMatchObject({ code: "42501" });
      } finally {
        await ops.query("ROLLBACK");
        ops.release();
      }
      const app = await h.appPool.connect();
      try {
        await app.query("BEGIN");
        await app.query("SELECT set_config('app.account_id', $1, true), set_config('app.runner_id', $2, true)", [r.who.accountId, r.runnerId]);
        await expect(app.query("SELECT app_backend_report($1, 'running', 'because')", [r.installId])).rejects.toMatchObject({ code: "22023" });
      } finally {
        await app.query("ROLLBACK");
        app.release();
      }
    });
  });
});

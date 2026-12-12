import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppBackendJob, signAppBackendJob } from "@fulcrumaxe/runner-protocol";
import { createAppSecretSealer, machineKekSource } from "@fx/model-connection";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { HELLO_PATH, appBackendMachines, appBackendStatus, appInstallSecretStatus, issueAppBackendJob, runnerHello, setAppInstallSecret } from "../src/index.js";
import { APP_SECRET_SEAL_OVERHEAD_BYTES, APP_SECRET_VALUE_MAX_BYTES } from "../src/appInstallSecrets.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] Forge FA-16a (migration 1216): the person's side of an app backend install, against the real definers with row security forced. Covers FA-16.1 (the isolation table through the install flow, a private app
 * allowed everywhere, forged facts ignored), FA-16.2 (a canary value never found anywhere it must not be) and the undo paths (replace, uninstall, member, runner session, other account).
 * The marketplace app is a seeded fixture row (`apps.origin = 'marketplace'`); no review flow stands behind it, as the Spec says for this row.
 */
describe("app install secrets and machine list [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const sealer = createAppSecretSealer(machineKekSource({ FX_MACHINE_KEK_V1: Buffer.alloc(32, 7).toString("base64") }));
  const keys = generateKeyPairSync("ed25519");
  const signer = async () => ({ keyId: "job-key-test", signEngineCommand: () => { throw new Error("unused"); }, signAppBackendJob: (j: AppBackendJob) => signAppBackendJob(j, "job-key-test", keys.privateKey) }) as never;
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const CODE = "console.log('backend');";
  const CANARY = "postgres://canary-user:Zx9-canary-secret-VALUE@db.example.test/main";
  const MANIFEST = { manifest_version: 1, name: "Board", version: "1.0.0", entry: "index.html", scopes: ["backend:call"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: [{ name: "DATABASE_URL" }], egress: [], egress_from_secret: ["DATABASE_URL"], data_mb: 100 } };

  interface Rig { who: SeedRefs; runnerId: string; key: TestKey; appId: string; installId: string }
  async function rig(o: { origin?: "authored" | "marketplace"; engine?: "os_sandbox" | "microvm"; withApp?: boolean; join?: Rig } = {}): Promise<Rig> {
    const who = o.join?.who ?? (await seedAccount(h.admin, randomUUID()));
    const key = newKey();
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, key);
    const engine = o.engine ?? "os_sandbox";
    const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, {
      protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: engine === "microvm" ? "microvm" : "host_sandbox", capabilities: [],
      facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: engine },
    })));
    expect(hello.status, JSON.stringify(hello.body)).toBe(200);
    if (o.join !== undefined) return { ...o.join, runnerId, key };
    await h.admin.query("INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript; charset=utf-8', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING", [sha(CODE), CODE.length, CODE]);
    const appId = randomUUID(), versionId = randomUUID(), installId = randomUUID();
    await h.admin.query("INSERT INTO apps (id, account_id, name, origin) VALUES ($1, $2, 'Board', $3)", [appId, who.accountId, o.origin ?? "authored"]);
    await h.admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', $4, $5, $6, 'approved', now())`,
      [versionId, who.accountId, appId, JSON.stringify(MANIFEST), sha("bundle"), JSON.stringify([{ path: "index.html", sha256: sha("x"), content_type: "text/html; charset=utf-8" }, { path: "server-dist/main.js", sha256: sha(CODE), content_type: "text/javascript; charset=utf-8" }])]);
    await h.admin.query("INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)", [installId, who.accountId, appId, versionId]);
    await h.admin.query("INSERT INTO app_install_scopes (install_id, scope) VALUES ($1, 'backend:call')", [installId]);
    return { who, runnerId, key, appId, installId };
  }
  const principal = (r: Rig, userId?: string) => ({ accountId: r.who.accountId, userId: userId ?? r.who.userId });
  const set = (r: Rig, body: unknown, o: { userId?: string; sealerOn?: boolean; appId?: string } = {}) =>
    respond(() => setAppInstallSecret(h.deps({ appSecretSealer: o.sealerOn === false ? null : sealer }), principal(r, o.userId), o.appId ?? r.appId, body));
  const status = (r: Rig, o: { userId?: string } = {}) => respond(() => appInstallSecretStatus(h.deps(), principal(r, o.userId), r.appId));
  const machines = (r: Rig) => respond(() => appBackendMachines(h.deps(), principal(r), r.appId));
  const backend = async (r: Rig, userId?: string) => respond(() => appBackendStatus(h.deps(), principal(r, userId), r.appId));
  const start = (r: Rig, runner: string, extra: object = {}) =>
    respond(() => issueAppBackendJob(h.deps({ engineCommandSigner: signer, appBackendLimit: () => 5 }), principal(r), r.appId, "start", { runner_id: runner, ...extra }));
  const code = (res: { body: unknown }) => (res.body as { error?: { code?: string } }).error?.code;
  /** Places an engine project on a machine (a machine holds one; the account's seeded repo is used the first time, a new repo after). */
  const place = async (r: Rig, runnerId: string) => {
    const taken = (await h.admin.query("SELECT repo_id FROM project_placements WHERE account_id = $1", [r.who.accountId])).rows.map((x) => x.repo_id);
    let repo = r.who.repoId;
    if (taken.includes(repo)) {
      repo = randomUUID();
      await h.admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, 'team')", [repo, r.who.accountId, r.who.installationId, 1000 + taken.length]);
    }
    await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [repo, r.who.accountId, runnerId]);
  };
  const member = async (r: Rig) => {
    const id = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [id, `${id}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [r.who.accountId, id]);
    return id;
  };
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

  describe("FA-16.2: the secret store", () => {
    it("stores a sealed value that opens to the same text and is not the plaintext, and a replace overwrites it", async () => {
      const r = await rig();
      expect((await set(r, { name: "DATABASE_URL", value: CANARY })).status).toBe(200);
      const row = (await h.admin.query<{ sealed: Buffer; account_id: string }>("SELECT sealed, account_id FROM app_install_secrets WHERE install_id = $1", [r.installId])).rows;
      expect(row).toHaveLength(1);
      expect(row[0]!.sealed.toString("utf8")).not.toContain("canary");
      expect(sealer.open({ accountId: r.who.accountId, installId: r.installId, name: "DATABASE_URL" }, row[0]!.sealed)).toBe(CANARY);
      expect((await set(r, { name: "DATABASE_URL", value: "second-value" })).status).toBe(200);
      const after = (await h.admin.query<{ sealed: Buffer }>("SELECT sealed FROM app_install_secrets WHERE install_id = $1", [r.installId])).rows;
      expect(after).toHaveLength(1);
      expect(sealer.open({ accountId: r.who.accountId, installId: r.installId, name: "DATABASE_URL" }, after[0]!.sealed)).toBe("second-value");
    });
    it("canary: the value is in no response, audit row, job, other column or other table", async () => {
      const r = await rig();
      const replies = [await set(r, { name: "DATABASE_URL", value: CANARY }), await status(r), await machines(r), await start(r, r.runnerId)];
      expect(replies.map((x) => x.status)).toEqual([200, 200, 200, 202]);
      for (const x of replies) expect(JSON.stringify(x.body ?? null)).not.toContain("canary");
      // nor the sealed bytes: a reply that echoed the stored blob would not contain the plaintext
      const sealedRow = (await h.admin.query<{ sealed: Buffer }>("SELECT sealed FROM app_install_secrets WHERE install_id = $1", [r.installId])).rows[0]!.sealed;
      for (const x of replies) {
        const text = JSON.stringify(x.body ?? null);
        for (const enc of [sealedRow.toString("base64"), sealedRow.toString("base64url"), sealedRow.toString("hex")]) expect(text).not.toContain(enc);
      }
      const audit = JSON.stringify((await h.admin.query("SELECT * FROM app_audit WHERE account_id = $1", [r.who.accountId])).rows);
      expect(audit).toContain("secret_set");
      expect(audit).toContain("DATABASE_URL");
      expect(audit).not.toContain("canary");
      const jobs = JSON.stringify((await h.admin.query("SELECT job FROM machine_jobs WHERE install_id = $1", [r.installId])).rows);
      expect(jobs).not.toContain("canary");
      const all = (await h.admin.query<{ t: string }>("SELECT t::text AS t FROM (SELECT * FROM app_installs WHERE account_id = $1) t UNION ALL SELECT a::text FROM app_backends a WHERE account_id = $1 UNION ALL SELECT s.name || ':' || s.account_id::text FROM app_install_secrets s WHERE account_id = $1", [r.who.accountId])).rows;
      expect(JSON.stringify(all)).not.toContain("canary");
    });
    it("no reader other than the pull definer can read the sealed column", async () => {
      const r = await rig();
      await set(r, { name: "DATABASE_URL", value: CANARY });
      expect(await asApp(r, {}, "SELECT sealed FROM app_install_secrets")).toBe("42501");
      expect(await asApp(r, {}, "SELECT * FROM app_install_secrets")).toBe("42501");
    });
    it("status lists declared names with set or not set, never a value", async () => {
      const r = await rig();
      expect((await status(r)).body).toEqual({ secrets: [{ name: "DATABASE_URL", set: false }] });
      await set(r, { name: "DATABASE_URL", value: CANARY });
      expect((await status(r)).body).toEqual({ secrets: [{ name: "DATABASE_URL", set: true }] });
    });
    it("uninstall removes the stored secrets, and a new install of the same app starts with none", async () => {
      const r = await rig();
      await set(r, { name: "DATABASE_URL", value: CANARY });
      const c = await h.appPool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [r.who.accountId, r.who.userId]);
        await c.query("SELECT app_uninstall($1::uuid, $2::uuid)", [r.appId, r.who.userId]);
        await c.query("COMMIT");
      } finally {
        c.release();
      }
      expect((await h.admin.query("SELECT 1 FROM app_install_secrets WHERE account_id = $1", [r.who.accountId])).rows).toEqual([]);
      expect(code(await set(r, { name: "DATABASE_URL", value: CANARY }))).toBe("not_found");
    });
  });

  describe("FA-16.4 read side: the health tile and the gone machine", () => {
    it("reads null before any start; after a start it names the machine, the wanted state and the job; the runner's report shows as state and code", async () => {
      const r = await rig();
      expect((await backend(r)).body).toEqual({ backend: null });
      await set(r, { name: "DATABASE_URL", value: CANARY });
      expect((await start(r, r.runnerId)).status).toBe(202);
      expect((await backend(r)).body).toMatchObject({ backend: { runner_id: r.runnerId, desired: "running", generation: 1, state: null, code: null, machine_gone: false, isolation: "allowed", job: { kind: "app_backend_start", state: "issued" } } });
      await h.admin.query("UPDATE app_backends SET reported_state = 'failed', reported_code = 'start_failed', reported_at = now() WHERE install_id = $1", [r.installId]);
      expect((await backend(r)).body).toMatchObject({ backend: { state: "failed", code: "start_failed" } });
      expect(JSON.stringify((await backend(r)).body)).not.toContain("canary");
    });
    it("says the machine is gone when it is revoked, and the isolation verdict changes with a placement, derived on each read", async () => {
      const r = await rig({ origin: "marketplace" });
      await set(r, { name: "DATABASE_URL", value: CANARY });
      expect((await start(r, r.runnerId)).status).toBe(202);
      await place(r, r.runnerId);
      expect((await backend(r)).body).toMatchObject({ backend: { isolation: "machine_not_isolated", machine_gone: false } });
      await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [r.runnerId]);
      expect((await backend(r)).body).toMatchObject({ backend: { machine_gone: true } });
    });
    it("refuses a member and a runner session, and an app that is not installed", async () => {
      const r = await rig();
      expect((await backend(r, await member(r))).status).toBe(403);
      expect(await asApp(r, { "app.runner_id": r.runnerId }, "SELECT * FROM app_backend_status($1::uuid)", [r.appId])).toBe("42501");
      expect((await respond(() => appBackendStatus(h.deps(), principal(r), randomUUID()))).status).toBe(404);
    });
  });

  describe("refusals", () => {
    it("refuses an undeclared name, a name the runner would refuse, and bad bodies, storing nothing", async () => {
      const r = await rig();
      expect(code(await set(r, { name: "OTHER", value: "x" }))).toBe("secret_not_declared");
      expect(code(await set(r, { name: "NODE_OPTIONS", value: "x" }))).toBe("secret_name_refused");
      expect(code(await set(r, { name: "lower", value: "x" }))).toBe("secret_name_refused");
      for (const body of [null, {}, { name: "DATABASE_URL" }, { name: "DATABASE_URL", value: "" }, { name: "DATABASE_URL", value: 5 }, { name: "DATABASE_URL", value: "a\0b" }, { name: "DATABASE_URL", value: "x".repeat(16292) }, { name: "DATABASE_URL", value: "世".repeat(5500) }, { name: "DATABASE_URL", value: "é".repeat(8146) }]) {
        expect((await set(r, body)).status).toBe(400);
      }
      expect((await h.admin.query("SELECT 1 FROM app_install_secrets WHERE account_id = $1", [r.who.accountId])).rows).toEqual([]);
    });
    it("stores a multibyte value of exactly the byte cap (so the sealed blob is exactly 16384), and refuses one byte more with a 400 that never carries the value", async () => {
      const r = await rig();
      // 5430 three-byte characters = 16290 bytes, plus one ASCII byte = 16291 = the cap
      const atCap = "世".repeat(5430) + "a";
      expect(Buffer.byteLength(atCap, "utf8")).toBe(APP_SECRET_VALUE_MAX_BYTES);
      expect(APP_SECRET_VALUE_MAX_BYTES + APP_SECRET_SEAL_OVERHEAD_BYTES).toBe(16384);
      expect((await set(r, { name: "DATABASE_URL", value: atCap })).status).toBe(200);
      const row = (await h.admin.query<{ sealed: Buffer }>("SELECT sealed FROM app_install_secrets WHERE install_id = $1", [r.installId])).rows;
      expect(row[0]!.sealed.length).toBe(16384);
      expect(sealer.open({ accountId: r.who.accountId, installId: r.installId, name: "DATABASE_URL" }, row[0]!.sealed)).toBe(atCap);
      const over = await set(r, { name: "DATABASE_URL", value: atCap + "b" });
      expect(over.status).toBe(400);
      expect(code(over)).toBe("invalid_message");
      expect(JSON.stringify(over.body)).not.toContain("世");
      const cjk = await set(r, { name: "DATABASE_URL", value: "世".repeat(5500) });
      expect(cjk.status).toBe(400);
      expect(code(cjk)).toBe("invalid_message");
    });
    it("maps the definer's own size refusal (22023) to a 400 invalid_message that does not carry the error text", async () => {
      const r = await rig();
      const oversize = Buffer.alloc(16385, 1);
      const c = await h.appPool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [r.who.accountId, r.who.userId]);
        await expect(c.query("SELECT app_install_secret_set($1::uuid, $2::uuid, 'DATABASE_URL', $3)", [r.appId, r.installId, oversize])).rejects.toMatchObject({ code: "22023" });
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
      // the route's reply to that same refusal, reached with a sealer that over-delivers
      const bigSealer = { seal: () => oversize, open: sealer.open } as unknown as typeof sealer;
      const res = await respond(() => setAppInstallSecret(h.deps({ appSecretSealer: bigSealer }), principal(r), r.appId, { name: "DATABASE_URL", value: "x" }));
      expect(res.status).toBe(400);
      expect(code(res)).toBe("invalid_message");
      expect((await h.admin.query("SELECT 1 FROM app_install_secrets WHERE account_id = $1", [r.who.accountId])).rows).toEqual([]);
    });
    it("refuses a member (403), a runner session and platform_ops, another account's app (404) and a missing sealer (503)", async () => {
      const r = await rig();
      const other = await rig();
      expect((await set(r, { name: "DATABASE_URL", value: "x" }, { userId: await member(r) })).status).toBe(403);
      expect((await status(r, { userId: await member(r) })).status).toBe(403);
      expect(await asApp(r, { "app.runner_id": r.runnerId }, "SELECT * FROM app_install_secret_status($1::uuid)", [r.appId])).toBe("42501");
      expect(await asApp(r, { "app.runner_id": r.runnerId }, "SELECT app_install_secret_set($1::uuid, $2::uuid, 'DATABASE_URL', 'x'::bytea)", [r.appId, r.installId])).toBe("42501");
      const ops = await h.opsPool.connect();
      try {
        await ops.query("BEGIN");
        await ops.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [r.who.accountId, r.who.userId]);
        await expect(ops.query("SELECT app_install_secret_set($1::uuid, $2::uuid, 'DATABASE_URL', 'x'::bytea)", [r.appId, r.installId])).rejects.toMatchObject({ code: "42501" });
      } finally {
        await ops.query("ROLLBACK");
        ops.release();
      }
      expect(code(await set(r, { name: "DATABASE_URL", value: "x" }, { appId: other.appId }))).toBe("not_found");
      expect(code(await set(r, { name: "DATABASE_URL", value: "x" }, { appId: "not-a-uuid" }))).toBe("not_found");
      expect(code(await set(r, { name: "DATABASE_URL", value: "x" }, { sealerOn: false }))).toBe("not_configured");
      expect((await h.admin.query("SELECT 1 FROM app_install_secrets WHERE account_id = $1", [r.who.accountId])).rows).toEqual([]);
    });
    it("refuses a value sealed for a different install than the current one", async () => {
      const r = await rig();
      expect(await asApp(r, {}, "SELECT app_install_secret_set($1::uuid, $2::uuid, 'DATABASE_URL', 'x'::bytea)", [r.appId, randomUUID()])).toBe("P0001");
    });
  });

  describe("FA-16.1: the machine list and the start apply the isolation table", () => {
    const verdict = async (r: Rig, runnerId: string) => ((await machines(r)).body as { machines: { runner_id: string; isolation: string }[] }).machines.find((m) => m.runner_id === runnerId)?.isolation;
    it("marketplace app: a microVM host with a project placed is allowed; a plain machine without a project is allowed; a plain machine with a project is refused", async () => {
      const a = await rig({ origin: "marketplace", engine: "microvm" });
      const plain = await rig({ join: a, engine: "os_sandbox" });
      const busy = await rig({ join: a, engine: "os_sandbox" });
      await place(a, a.runnerId);
      await place(a, busy.runnerId);
      expect(await verdict(a, a.runnerId)).toBe("allowed");
      expect(await verdict(a, plain.runnerId)).toBe("allowed");
      expect(await verdict(a, busy.runnerId)).toBe("machine_not_isolated");
      await set(a, { name: "DATABASE_URL", value: CANARY });
      expect((await start(a, a.runnerId)).status).toBe(202);
      expect((await start(a, plain.runnerId)).status).toBe(202);
      const refused = await start(a, busy.runnerId);
      expect([refused.status, code(refused)]).toEqual([409, "machine_not_isolated"]);
    });
    it("a private app is allowed on all three", async () => {
      const a = await rig({ origin: "authored", engine: "microvm" });
      const plain = await rig({ join: a, engine: "os_sandbox" });
      const busy = await rig({ join: a, engine: "os_sandbox" });
      await place(a, a.runnerId);
      await place(a, busy.runnerId);
      for (const m of [a.runnerId, plain.runnerId, busy.runnerId]) expect(await verdict(a, m)).toBe("allowed");
      await set(a, { name: "DATABASE_URL", value: CANARY });
      expect((await start(a, busy.runnerId)).status).toBe(202);
    });
    it("forged facts in the request change nothing", async () => {
      const a = await rig({ origin: "marketplace", engine: "os_sandbox" });
      await place(a, a.runnerId);
      await set(a, { name: "DATABASE_URL", value: CANARY });
      const res = await start(a, a.runnerId, { microvm: true, projects: [], sandbox_engine: "microvm", origin: "authored" });
      expect(res.status).not.toBe(202);
      expect(await verdict(a, a.runnerId)).toBe("machine_not_isolated");
      expect((await h.admin.query("SELECT 1 FROM machine_jobs WHERE install_id = $1", [a.installId])).rows).toEqual([]);
    });
    it("derives the verdict on each call: a placement written between two calls changes the second answer, and a revoked machine drops off the list", async () => {
      const a = await rig({ origin: "marketplace", engine: "os_sandbox" });
      expect(await verdict(a, a.runnerId)).toBe("allowed");
      await place(a, a.runnerId);
      expect(await verdict(a, a.runnerId)).toBe("machine_not_isolated");
      await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [a.runnerId]);
      expect(await verdict(a, a.runnerId)).toBeUndefined();
    });
    it("refuses a member and a runner session, and an app that is not installed", async () => {
      const a = await rig();
      const m = await member(a);
      expect((await respond(() => appBackendMachines(h.deps(), principal(a, m), a.appId))).status).toBe(403);
      expect(await asApp(a, { "app.runner_id": a.runnerId }, "SELECT * FROM app_backend_machines($1::uuid)", [a.appId])).toBe("42501");
      expect((await respond(() => appBackendMachines(h.deps(), principal(a), randomUUID()))).status).toBe(404);
    });
  });

});

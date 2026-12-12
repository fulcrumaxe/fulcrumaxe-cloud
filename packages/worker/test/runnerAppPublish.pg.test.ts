import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetPlanDataCache } from "@fx/plan-data";
import { createPool } from "@fx/db/src/pool.js";
import { PgBundleStore, sha256Of } from "@fx/db/src/appBlobs.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import type { RepoTreeEntry } from "@fx/github";
import { appLimitFromAccount, publishAppFromRunner, type RunnerAppPublishDeps } from "../src/runnerAppPublish.js";

/**
 * D#473 FA-10b1 [pg]: a runner-signed publish against the real migration 1175, as app_user. The account is the runner row's; the version is pending only and is
 * credited to the user who registered the runner. Each refusal has a mutation check: the control is cut out of a copy of the function inside a transaction (DDL
 * rolls back) and the same call is no longer refused.
 */
const MIGRATION = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../db/migrations/1175_app_publish_from_runner.sql"), "utf8");
const MANIFEST = { manifest_version: 1, name: "Demo", version: "1.0.0", entry: "index.html", scopes: ["engine:timeline:read"] };
const HTML = new TextEncoder().encode("<html>demo</html>");
const COMMIT = "a".repeat(40);

describe("publishing an app from a runner [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let userPool: Pool;
  let admin: PoolClient;
  let a: SeedRefs;
  let b: SeedRefs;
  let runnerA: string;
  let runnerB: string;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    userPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    admin = await adminPool.connect();
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    runnerA = await insertRunner(admin, a.accountId, a.userId);
    runnerB = await insertRunner(admin, b.accountId, b.userId);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await userPool.end();
  });

  const sha = sha256Of(HTML);
  const files = [{ path: "index.html", sha256: sha, contentType: "text/html; charset=utf-8" }];
  /** Calls the function as app_user in one transaction, optionally with `mutate` applied to a copy of its source first. Always rolls back. */
  async function call(o: { session: string; runner: string; repo: string; path?: string; limit?: number; mutate?: [string, string][]; pre?: string[] }): Promise<{ ok: true; created: boolean; app: string; version: string } | { ok: false; err: string }> {
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT set_config('app.account_id', $1, true)", [o.session]);
      await new PgBundleStore(admin).put(HTML, files[0]!.contentType);
      if (o.mutate) {
        const blocks = ["app_publish_apply", "app_publish_from_runner"].map((n) => new RegExp(`CREATE FUNCTION ${n}[\\s\\S]*?END \\$\\$;`).exec(MIGRATION)![0].replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION"));
        for (const [from, to] of o.mutate) {
          const i = blocks.findIndex((b) => b.includes(from));
          expect(i, from).toBeGreaterThanOrEqual(0);
          blocks[i] = blocks[i]!.replace(from, to);
        }
        for (const sql of o.pre ?? []) await admin.query(sql);
        for (const b of blocks) await admin.query(b);
      }
      await admin.query("SELECT set_config('app.runner_id', $1, true)", [o.runner]);
      await admin.query("SET LOCAL ROLE app_user");
      const r = await admin.query("SELECT * FROM app_publish_from_runner($1::uuid, $2, $3, $4::jsonb, $5, $6::jsonb, $7)", [
        o.repo, o.path ?? "apps/demo", COMMIT, JSON.stringify(MANIFEST), sha, JSON.stringify(files.map((f) => ({ path: f.path, sha256: f.sha256, content_type: f.contentType }))), o.limit ?? 5,
      ]);
      return { ok: true, created: r.rows[0].o_created, app: r.rows[0].o_app, version: r.rows[0].o_version };
    } catch (e) {
      return { ok: false, err: (e as Error).message };
    } finally {
      await admin.query("ROLLBACK");
    }
  }
  const base = () => ({ session: a.accountId, runner: runnerA, repo: a.repoId });

  it("makes a pending version credited to the runner's registrant, finds the same app next time, and makes another for another path", async () => {
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT set_config('app.account_id', $1, true)", [a.accountId]);
      await new PgBundleStore(admin).put(HTML, files[0]!.contentType);
      await admin.query("SELECT set_config('app.runner_id', $1, true)", [runnerA]);
      await admin.query("SET LOCAL ROLE app_user");
      const q = (path: string) => admin.query("SELECT * FROM app_publish_from_runner($1::uuid, $2, $3, $4::jsonb, $5, $6::jsonb, 5)", [a.repoId, path, COMMIT, JSON.stringify(MANIFEST), sha, JSON.stringify([{ path: "index.html", sha256: sha, content_type: files[0]!.contentType }])]);
      const first = (await q("apps/demo")).rows[0];
      expect(first.o_created).toBe(true);
      const again = (await q("apps/demo")).rows[0];
      expect(again).toMatchObject({ o_app: first.o_app, o_created: false });
      expect((await q("apps/other")).rows[0].o_app).not.toBe(first.o_app);
      await admin.query("RESET ROLE");
      const v = await admin.query("SELECT status, created_by, source_repo_id, source_commit, source_path FROM app_versions WHERE app_id = $1", [first.o_app]);
      expect(v.rows).toEqual([{ status: "pending", created_by: a.userId, source_repo_id: a.repoId, source_commit: COMMIT, source_path: "apps/demo" }]);
      expect((await admin.query("SELECT count(*)::int AS n FROM app_installs WHERE app_id = $1", [first.o_app])).rows[0].n).toBe(0);
      expect((await admin.query("SELECT action FROM app_audit WHERE app_id = $1 ORDER BY id", [first.o_app])).rows.map((r) => r.action)).toEqual(["app_created", "version_uploaded", "version_uploaded"]);
    } finally {
      await admin.query("ROLLBACK");
    }
  });

  const cases: { name: string; err: RegExp; call: () => Parameters<typeof call>[0]; cut: [string, string][]; pre?: string[]; layered?: boolean }[] = [
    { name: "an unknown runner", err: /refused/, call: () => ({ ...base(), runner: randomUUID() }), cut: [["NOT FOUND OR run.revoked_at", "FALSE OR run.revoked_at"], ["OR run.account_id IS DISTINCT FROM sess", ""], ["OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = run.account_id AND a.deleted_at IS NULL) THEN", "THEN"]], layered: true },
    { name: "a revoked runner", err: /refused/, call: () => ({ ...base() }), cut: [["run.revoked_at IS NOT NULL OR ", ""]] },
    { name: "a runner of another account (session of A, runner of B)", err: /refused/, call: () => ({ ...base(), runner: runnerB }), cut: [["OR run.account_id IS DISTINCT FROM sess", ""], ["OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = run.account_id AND a.deleted_at IS NULL) THEN", "THEN"]], layered: true, pre: ["DROP POLICY app_publish_use ON runners", "CREATE POLICY app_publish_use ON runners FOR SELECT TO app_publish_definer USING (true)"] },
    { name: "a repository that is not the account's", err: /repo_not_connected/, call: () => ({ ...base(), repo: b.repoId }), cut: [["IF NOT EXISTS (SELECT 1 FROM public.repos p WHERE p.id = p_repo AND p.account_id = run.account_id) THEN RAISE EXCEPTION 'repo_not_connected'; END IF;", ""]] },
    { name: "a runner whose registrant left the account", err: /runner_owner_inactive/, call: () => ({ ...base() }), cut: [["IF NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = run.account_id AND m.user_id = run.registered_by) THEN RAISE EXCEPTION 'runner_owner_inactive'; END IF;", ""]] },
    { name: "a new app over the plan limit", err: /app_limit_reached/, call: () => ({ ...base(), limit: 0 }), cut: [["public.app_create(p_manifest ->> 'name', p_user, p_limit)", "public.app_create(p_manifest ->> 'name', p_user, 1000000)"]] },
  ];
  for (const c of cases) {
    it(`refuses ${c.name}, and the same call goes through without its control`, async () => {
      const setup = async (): Promise<() => Promise<void>> => {
        if (c.name.startsWith("a revoked")) {
          await admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [runnerA]);
          return async () => void (await admin.query("UPDATE runners SET revoked_at = NULL WHERE id = $1", [runnerA]));
        }
        if (c.name.includes("registrant")) {
          const u = randomUUID();
          await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [u, `${u}@example.test`]);
          const r = await insertRunner(admin, a.accountId, u);
          const orig = c.call;
          c.call = () => ({ ...orig(), runner: r });
          return async () => void (c.call = orig);
        }
        return async () => undefined;
      };
      const undo = await setup();
      try {
        const refused = await call(c.call());
        expect(refused.ok).toBe(false);
        expect(!refused.ok && refused.err).toMatch(c.err);
        const mutated = await call({ ...c.call(), mutate: c.cut, ...(c.pre ? { pre: c.pre } : {}) });
        // Without the control the call is no longer refused by it (an unknown runner has nothing to read, so a later check still stops it: it just is not this one).
        expect(c.layered ? !mutated.ok && !/app_publish: refused/.test(mutated.err) : mutated.ok).toBe(true);
      } finally {
        await undo();
      }
    });
  }

  it("stops a plan limit at the edge: the one allowed app, then a second app is refused but a new version of the first is not", async () => {
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT set_config('app.account_id', $1, true)", [a.accountId]);
      await new PgBundleStore(admin).put(HTML, files[0]!.contentType);
      await admin.query("SELECT set_config('app.runner_id', $1, true)", [runnerA]);
      await admin.query("SET LOCAL ROLE app_user");
      const q = (path: string) => admin.query("SELECT * FROM app_publish_from_runner($1::uuid, $2, $3, $4::jsonb, $5, $6::jsonb, 1)", [a.repoId, path, COMMIT, JSON.stringify(MANIFEST), sha, JSON.stringify([{ path: "index.html", sha256: sha, content_type: files[0]!.contentType }])]);
      await q("apps/one");
      await admin.query("SAVEPOINT s");
      await expect(q("apps/two")).rejects.toThrow(/app_limit_reached/);
      await admin.query("ROLLBACK TO s");
      await expect(q("apps/one")).resolves.toBeDefined();
    } finally {
      await admin.query("ROLLBACK");
    }
  });

  it("is refused for a session with no runner", async () => {
    const r = await call({ ...base(), runner: "" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.err).toMatch(/refused/);
  });

  describe("the worker lease", () => {
    const entry = (path: string, id: number, size: number, mode = "100644"): RepoTreeEntry => ({ path, type: "blob", sha: id.toString(16).padStart(40, "0"), size, mode });
    const blobs: Record<string, Uint8Array> = { [(1).toString(16).padStart(40, "0")]: new TextEncoder().encode(JSON.stringify(MANIFEST)), [(2).toString(16).padStart(40, "0")]: HTML };
    const tree = (extra: RepoTreeEntry[] = []) => ({ truncated: false, entries: [entry("apps/demo/manifest.json", 1, blobs[(1).toString(16).padStart(40, "0")]!.length), entry("apps/demo/index.html", 2, HTML.length), ...extra] });
    const deps = (over: Partial<RunnerAppPublishDeps> = {}, t = tree()): RunnerAppPublishDeps => ({
      pool: userPool,
      resolveRepo: async (acct, repo) => (repo === a.repoId && acct === a.accountId ? { owner: "acme", name: "widgets" } : null),
      openTree: async () => ({ treeChecked: async () => ({ ...t, dropped: 0 }), blobBytes: async (s: string) => blobs[s] ?? null }),
      limitFor: async () => 5,
      ...over,
    });
    const input = () => ({ accountId: a.accountId, runnerId: runnerA, repoId: a.repoId, commitSha: COMMIT, appPath: "apps/demo" });
    const versions = async () => Number((await admin.query("SELECT count(*) AS n FROM app_versions WHERE account_id = $1 AND source_path = 'apps/demo'", [a.accountId])).rows[0].n);

    it("reads the folder, stores a pending version, and a second publish of the same commit finds the same app", async () => {
      const first = await publishAppFromRunner(deps(), input());
      expect(first).toMatchObject({ kind: "published", created: true });
      const second = await publishAppFromRunner(deps(), input());
      expect(second).toMatchObject({ kind: "published", created: false, appId: first.kind === "published" ? first.appId : "" });
      expect(await versions()).toBe(1); // the pending one is replaced, never stacked
    });

    it("refuses before any write: a symlink in the folder, a repository the account lacks, and a revoked runner (rolled back)", async () => {
      const before = Number((await admin.query("SELECT count(*) AS n FROM app_blobs")).rows[0].n);
      expect(await publishAppFromRunner(deps({}, tree([entry("apps/demo/l", 3, 1, "120000")])), input())).toEqual({ kind: "refused", code: "symlink_entry" });
      expect(await publishAppFromRunner(deps(), { ...input(), repoId: b.repoId })).toEqual({ kind: "refused", code: "repo_not_connected" });
      expect(await publishAppFromRunner(deps(), { ...input(), runnerId: runnerB })).toEqual({ kind: "refused", code: "runner_refused" });
      expect(await publishAppFromRunner(deps({ limitFor: async () => 0 }), { ...input(), appPath: "apps/fresh" })).toMatchObject({ kind: "refused" });
      expect(Number((await admin.query("SELECT count(*) AS n FROM app_blobs")).rows[0].n)).toBe(before);
    });

    it("reads the plan limit from the account (a paid seeded account on the starter plan)", async () => {
      expect(typeof (await appLimitFromAccount(userPool)(a.accountId))).toBe("number");
      expect(await appLimitFromAccount(userPool)(randomUUID())).toBe(0);
    });

    // FU-571 (owner ruling 12-12): an account paying for the Engine plan with no hosted plan publishes up to the entry tier's figure from the plan data, and no further.
    describe("an Engine-only account", () => {
      const saved = process.env.FX_PLAN_DATA;
      afterAll(() => {
        if (saved === undefined) delete process.env.FX_PLAN_DATA;
        else process.env.FX_PLAN_DATA = saved;
        resetPlanDataCache();
      });
      const planData = (starter: number) => {
        const d = JSON.parse(readFileSync(new URL("../../plan-data/fixtures/plan-data.fixture.json", import.meta.url), "utf8"));
        d.plans.starter.customAppLimit = starter;
        d.plans.team.customAppLimit = 9;
        process.env.FX_PLAN_DATA = JSON.stringify(d);
        resetPlanDataCache();
      };
      const setBilling = (acct: string, set: string) => admin.query(`UPDATE accounts SET ${set} WHERE id = $1`, [acct]);
      const engineOnly = async () => {
        const e = await seedAccount(admin, randomUUID());
        const runner = await insertRunner(admin, e.accountId, e.userId);
        await setBilling(e.accountId, `hosted_plan_paid = false, plan = 'team', engine_quantity = 1, stripe_subscription_status = 'active', stripe_subscription_id = 'sub_${randomUUID()}', stripe_customer_id = 'cus_${randomUUID()}'`);
        return { e, runner };
      };

      it("reads the entry tier's figure and publishes up to it; the app past it is refused as the limit, and a new version of an existing app is not", async () => {
        planData(2);
        const { e, runner } = await engineOnly();
        const limitFor = appLimitFromAccount(userPool);
        expect(await limitFor(e.accountId)).toBe(2);
        const deps = (): RunnerAppPublishDeps => ({
          pool: userPool,
          resolveRepo: async () => ({ owner: "acme", name: "widgets" }),
          openTree: async () => ({ treeChecked: async () => ({ ...tree(), dropped: 0 }), blobBytes: async (s: string) => blobs[s] ?? null }),
          limitFor,
        });
        const at = (appPath: string) => ({ accountId: e.accountId, runnerId: runner, repoId: e.repoId, commitSha: COMMIT, appPath });
        const withPath = (p: string): RepoTreeEntry[] => [entry(`${p}/manifest.json`, 1, blobs[(1).toString(16).padStart(40, "0")]!.length), entry(`${p}/index.html`, 2, HTML.length)];
        const treeFor = (...paths: string[]) => ({ truncated: false, entries: paths.flatMap(withPath) });
        const publish = (p: string) => publishAppFromRunner({ ...deps(), openTree: async () => ({ treeChecked: async () => ({ ...treeFor(p), dropped: 0 }), blobBytes: async (s: string) => blobs[s] ?? null }) }, at(p));
        expect(await publish("apps/one")).toMatchObject({ kind: "published", created: true });
        expect(await publish("apps/two")).toMatchObject({ kind: "published", created: true });
        expect(await publish("apps/three")).toEqual({ kind: "refused", code: "app_limit_reached" });
        expect(await publish("apps/one")).toMatchObject({ kind: "published", created: false });
      });

      it("the truth table through the real account row: unpaid 0, hosted only its plan, both the hosted plan, Engine ended or never synced 0", async () => {
        planData(2);
        const { e } = await engineOnly();
        const limit = appLimitFromAccount(userPool);
        await setBilling(e.accountId, "hosted_plan_paid = true");
        expect(await limit(e.accountId)).toBe(9); // both: the hosted plan (team) figure
        await setBilling(e.accountId, "hosted_plan_paid = false, engine_quantity = 0");
        expect(await limit(e.accountId)).toBe(0); // never synced / no engine item
        await setBilling(e.accountId, "engine_quantity = 1, stripe_subscription_status = 'canceled', subscription_ended_at = now()");
        expect(await limit(e.accountId)).toBe(0); // ended: the quantity survives, the entitlement does not
        await setBilling(e.accountId, "engine_quantity = 1, stripe_subscription_status = 'unpaid', subscription_ended_at = NULL");
        expect(await limit(e.accountId)).toBe(0);
        await setBilling(e.accountId, "stripe_subscription_status = 'trialing'");
        expect(await limit(e.accountId)).toBe(2);
        await setBilling(e.accountId, "hosted_plan_paid = true, engine_quantity = 0");
        expect(await limit(e.accountId)).toBe(9); // hosted only
        await setBilling(e.accountId, "hosted_plan_paid = false");
        expect(await limit(e.accountId)).toBe(0); // unpaid, whatever plan is recorded
      });

      // The 7-day past_due grace, through the real account row (the same window `readEngineBilling` and the hosted runtime gates use).
      it("past_due keeps the figure inside 7 days, and reads 0 after 7 days or with no past_due_since", async () => {
        planData(2);
        const { e } = await engineOnly();
        const limit = appLimitFromAccount(userPool);
        await setBilling(e.accountId, "stripe_subscription_status = 'past_due', past_due_since = now() - interval '2 days'");
        expect(await limit(e.accountId)).toBe(2); // inside the grace
        await setBilling(e.accountId, "past_due_since = now() - interval '8 days'");
        expect(await limit(e.accountId)).toBe(0); // grace over
        await setBilling(e.accountId, "past_due_since = NULL");
        expect(await limit(e.accountId)).toBe(0); // past_due with no start time: not paying
      });
    });
  });
});

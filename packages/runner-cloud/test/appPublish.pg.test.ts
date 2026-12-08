import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APP_PUBLISH_CAPABILITY, APP_PUBLISH_PATH, AppPublishReply } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { APP_PUBLISHES_PER_HOUR, appPublishRun, pendingUrlFor, toResponse, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerLeaseOps } from "../src/index.js";
import { ORIGIN, harness, newKey, registerKey, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] D#473 FA-10b2: POST /api/runner/app-publish, with a recording stand-in for the worker (the real lease is in packages/worker/test/runnerAppPublish.pg.test.ts). Pinned here are the route's own
 * decisions and their ORDER: signature first (a request that fails it never reaches the worker, which is what sets the runner session value the database trusts), then the surface, the strict message,
 * the capability, the marketplace flag, the hourly budget, and the fixed status and code of every answer the worker can give. Each control has a mutation check: it is cut out of a copy of the handler
 * and the same request is then no longer stopped by it.
 */
describe("app-publish route [pg]", () => {
  let h: Harness;
  let A: SeedRefs;
  let key: TestKey;
  let runnerId: string;
  const calls: Array<Record<string, unknown>> = [];
  type Found = Awaited<ReturnType<NonNullable<RunnerLeaseOps["appPublish"]>>>;
  let found: Found;
  let surfaces: Set<string>;
  const REPO = randomUUID();
  const COMMIT = "c".repeat(40);
  const body = (over: Record<string, unknown> = {}) => ({ repo_id: REPO, commit_sha: COMMIT, app_path: "apps/demo", ...over });
  const unused = async (): Promise<never> => {
    throw new Error("not used by these tests");
  };
  const leases = (withIt = true, ready?: boolean): RunnerLeaseOps => ({
    claimRunnerRun: unused, heartbeatRunnerRun: unused, ingestRunnerEvents: unused, beginRunnerDone: unused, finishRunnerDone: unused, gitTicketContext: unused, signGitTicket: unused,
    ...(ready === undefined ? {} : { appPublishReady: async () => ready }),
    ...(withIt ? { appPublish: async (input) => { calls.push({ ...input }); return found; } } : {}),
  });
  const deps = (over: Partial<RunnerCloudDeps> = {}): RunnerCloudDeps => h.deps({ leases: leases(), routeSurface: "apps", surfaceOn: async (_a, s) => surfaces.has(s), ...over });
  const req = (b: unknown = body(), k: TestKey = key, o: Parameters<typeof signed>[3] = {}): RunnerHttpRequest => signed(k, APP_PUBLISH_PATH, b, o);
  const ask = (r: RunnerHttpRequest = req(), d: RunnerCloudDeps = deps()) => toResponse(() => appPublishRun(d, r));
  const setCaps = (caps: string[]) => h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[]) ON CONFLICT (runner_id) DO UPDATE SET capabilities = EXCLUDED.capabilities", [runnerId, A.accountId, caps]);
  const resetBudget = () => h.admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE $1", [`session:${A.accountId.toLowerCase()}:app-publish%`]);

  beforeAll(async () => {
    h = await harness();
    A = await seedAccount(h.admin, randomUUID());
    key = newKey();
    runnerId = await registerKey(h.admin, A.accountId, A.userId, key);
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    calls.length = 0;
    found = { kind: "published", appId: randomUUID(), versionId: randomUUID(), created: true, versionHash: "d".repeat(64) };
    surfaces = new Set(["apps"]);
    await h.admin.query("UPDATE runners SET revoked_at = NULL WHERE id = $1", [runnerId]);
    await setCaps([APP_PUBLISH_CAPABILITY]);
    await resetBudget();
  });

  it("the path is the constant /api/runner/app-publish", () => {
    expect(APP_PUBLISH_PATH).toBe("/api/runner/app-publish");
  });

  it("is 200 with ids and a hash only, no-store, pending, and tells the worker the verified account and runner, never a flag", async () => {
    const res = await ask(req(body({ repo_id: REPO.toUpperCase() })));
    expect(res.status).toBe(200);
    expect(AppPublishReply.safeParse(res.body).success).toBe(true);
    expect(res.body).toMatchObject({ status: "pending", created: true, marketplace_submitted: false });
    // FE-07a: the link is built from the configured origin and the two ids the worker answered with, nothing the request said.
    expect((res.body as { pending_url: string }).pending_url).toBe(pendingUrlFor(ORIGIN, (found as { appId: string }).appId, (found as { versionId: string }).versionId));
    expect(res.headers).toMatchObject({ "cache-control": "no-store" });
    expect(calls).toEqual([{ accountId: A.accountId, runnerId, repoId: REPO, commitSha: COMMIT, appPath: "apps/demo" }]);
  });

  it("takes the account and runner from the verified signature, whatever the headers say", async () => {
    const r = req();
    r.headers = { ...r.headers, "x-fx-account-id": randomUUID(), "x-fx-runner-id": randomUUID() };
    await ask(r);
    expect(calls[0]).toMatchObject({ accountId: A.accountId, runnerId });
  });

  it("refuses what the strict message refuses, before the worker: an extra key, a branch name for the commit, a short sha, a bad path, a non-boolean flag", async () => {
    const bad: unknown[] = [body({ account_id: A.accountId }), body({ commit_sha: "main" }), body({ commit_sha: "c".repeat(39) }), body({ app_path: "" }), body({ app_path: "a b" }), body({ repo_id: "x" }), body({ submit_to_marketplace: "yes" }), {}];
    for (const b of bad) expect((await ask(req(b))).status, JSON.stringify(b).slice(0, 60)).toBe(400);
    expect(calls).toEqual([]);
  });

  it("an unsigned request, a revoked runner and a replayed nonce never reach the worker", async () => {
    expect((await ask({ method: "POST", headers: {}, body: Buffer.from(JSON.stringify(body())) })).status).toBe(401);
    expect((await ask(req(body(), newKey()))).status).toBe(401);
    await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [runnerId]);
    expect((await ask()).status).toBe(401);
    await h.admin.query("UPDATE runners SET revoked_at = NULL WHERE id = $1", [runnerId]);
    const once = req(undefined, key, { nonce: "app-publish-nonce-0001" });
    expect((await ask(once)).status).toBe(200);
    expect((await ask(once)).status).not.toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("is 404 surface_off while `apps` is off, before the worker", async () => {
    surfaces = new Set();
    const res = await ask();
    expect(res).toMatchObject({ status: 404, body: { error: { code: "surface_off" } } });
    expect(calls).toEqual([]);
  });

  it("is 403 capability_missing for a runner whose hello did not list app_publish_v1, before the worker", async () => {
    await setCaps(["proposal_verifier"]);
    expect(await ask()).toMatchObject({ status: 403, body: { error: { code: "capability_missing" } } });
    await h.admin.query("DELETE FROM runner_capabilities WHERE runner_id = $1", [runnerId]);
    expect((await ask()).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("submit_to_marketplace: refused with surface_off while app_market is off; accepted and NOT submitted while it is on", async () => {
    expect(await ask(req(body({ submit_to_marketplace: true })))).toMatchObject({ status: 404, body: { error: { code: "surface_off" } } });
    expect(calls).toEqual([]);
    expect((await ask(req(body({ submit_to_marketplace: false })))).status).toBe(200);
    surfaces.add("app_market");
    const res = await ask(req(body({ submit_to_marketplace: true })));
    expect(res).toMatchObject({ status: 200, body: { marketplace_submitted: false } });
    expect(Object.keys(calls.at(-1)!)).not.toContain("submitToMarketplace");
  });

  it(`allows ${APP_PUBLISHES_PER_HOUR} publishes an hour for the account, then 429 rate_limited with a retry_after, and the worker is not asked`, async () => {
    for (let i = 0; i < APP_PUBLISHES_PER_HOUR; i++) expect((await ask()).status, `publish ${i + 1}`).toBe(200);
    const over = await ask();
    expect(over).toMatchObject({ status: 429, body: { error: { code: "rate_limited" } } });
    expect(calls).toHaveLength(APP_PUBLISHES_PER_HOUR);
  });

  it("maps each refusal of the worker to its own fixed status and code, and a bundle problem to 422 with the code the reader or validator named", async () => {
    const table: Array<[string, number]> = [["repo_not_connected", 404], ["runner_refused", 403], ["runner_owner_inactive", 409], ["app_limit_reached", 409], ["not_configured", 503], ["symlink_entry", 422], ["path_escape", 422], ["bundle_frontend_too_large", 422], ["entry_missing", 422]];
    for (const [code, status] of table) {
      found = { kind: "refused", code };
      const res = await ask();
      expect(res, code).toMatchObject({ status, body: { error: { code } } });
      expect(JSON.stringify(res.body)).not.toContain("apps/demo");
    }
    found = { kind: "refused", code: "Weird Code!" };
    expect(await ask()).toMatchObject({ status: 422, body: { error: { code: "bundle_invalid" } } });
  });

  it("is 503 not_configured BEFORE the hourly slot is spent when the worker has no repository reader", async () => {
    for (let i = 0; i < APP_PUBLISHES_PER_HOUR + 3; i++) expect(await ask(req(), deps({ leases: leases(true, false) })), `try ${i + 1}`).toMatchObject({ status: 503, body: { error: { code: "not_configured" } } });
    expect(calls).toEqual([]);
    for (let i = 0; i < APP_PUBLISHES_PER_HOUR; i++) expect((await ask(req(), deps({ leases: leases(true, true) }))).status, `publish ${i + 1}`).toBe(200);
  });

  it("the hourly budget is the ACCOUNT's: a second runner of the same account shares the same ten", async () => {
    const key2 = newKey();
    const runner2 = await registerKey(h.admin, A.accountId, A.userId, key2);
    await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[])", [runner2, A.accountId, [APP_PUBLISH_CAPABILITY]]);
    for (let i = 0; i < APP_PUBLISHES_PER_HOUR; i++) expect((await ask(req(body(), i % 2 === 0 ? key : key2))).status, `publish ${i + 1}`).toBe(200);
    expect(await ask(req(body(), key))).toMatchObject({ status: 429, body: { error: { code: "rate_limited" } } });
    expect(await ask(req(body(), key2))).toMatchObject({ status: 429, body: { error: { code: "rate_limited" } } });
    await h.admin.query("DELETE FROM runner_capabilities WHERE runner_id = $1", [runner2]);
  });

  it("is 503 not_configured when the worker has no publish method", async () => {
    expect(await ask(req(), deps({ leases: leases(false) }))).toMatchObject({ status: 503, body: { error: { code: "not_configured" } } });
  });

  describe("mutations: each control cut out of a copy of the handler no longer stops the same request", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const dir = join(here, ".mutants");
    const source = readFileSync(join(here, "../src/appPublish.ts"), "utf8");
    const VERIFY = 'const runner = await verifyRunnerRequest(deps, APP_PUBLISH_PATH, req, { replay: "once" });';
    const SESSION = "withRunnerSession(deps.appUserPool, runner, ";
    const stubSession = "((_p: unknown, _r: unknown, fn: (c: never) => unknown) => fn({ query: async () => ({ rowCount: 1, rows: [{ allowed: true, retry_after_seconds: 0 }] }) } as never))(deps.appUserPool, runner, ";
    let n = 0;
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    async function mutant(cuts: Array<[string, string]>): Promise<typeof appPublishRun> {
      let src = source.replace(/from "\.\//g, 'from "../../src/');
      for (const [from, to] of cuts) {
        expect(src, from.slice(0, 50)).toContain(from);
        src = src.split(from).join(to);
      }
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `m${n++}.ts`);
      writeFileSync(file, src);
      return ((await import(/* @vite-ignore */ file)) as { appPublishRun: typeof appPublishRun }).appPublishRun;
    }
    const run = (fn: typeof appPublishRun, r: RunnerHttpRequest, d: RunnerCloudDeps = deps()) => toResponse(() => fn(d, r));

    it("without the signature check an unsigned request reaches the worker (and with it, the real handler does not)", async () => {
      const unsigned: RunnerHttpRequest = { method: "POST", headers: {}, body: Buffer.from(JSON.stringify(body())) };
      expect((await ask(unsigned)).status).toBe(401);
      expect(calls).toEqual([]);
      const fn = await mutant([[VERIFY, `const runner = { accountId: "${A.accountId}", runnerId: "${runnerId}" } as never;`], [SESSION, stubSession]]);
      expect((await run(fn, unsigned)).status).toBe(200);
      expect(calls).toHaveLength(1);
    });

    it("without the capability check a runner that did not list it publishes", async () => {
      await setCaps([]);
      expect((await ask()).status).toBe(403);
      const fn = await mutant([["if (!capable) throw", "if (false) throw"]]);
      expect((await run(fn, req())).status).toBe(200);
    });

    it("without the marketplace check a submit request goes through while app_market is off", async () => {
      const r = () => req(body({ submit_to_marketplace: true }));
      expect((await ask(r())).status).toBe(404);
      const fn = await mutant([["message.submit_to_marketplace === true && !(await runnerSurfaceOn(deps, runner.accountId, \"app_market\"))", "false"]]);
      expect((await run(fn, r())).status).toBe(200);
    });

    it("without the budget the 11th publish of the hour goes through", async () => {
      for (let i = 0; i < APP_PUBLISHES_PER_HOUR; i++) await ask();
      expect((await ask()).status).toBe(429);
      const fn = await mutant([["if (wait !== null) throw", "if (false) throw"]]);
      expect((await run(fn, req())).status).toBe(200);
    });

    it("without the readiness check a worker with no reader spends the hourly slot first", async () => {
      expect((await ask(req(), deps({ leases: leases(true, false) }))).status).toBe(503);
      const fn = await mutant([["if (leases.appPublishReady && !(await asRunner(() => leases.appPublishReady!()))) throw", "if (false) throw"]]);
      expect((await run(fn, req(), deps({ leases: leases(true, false) }))).status).toBe(200);
    });

    it("keyed by runner instead of account, two runners would each get ten (the shared budget is the account's)", async () => {
      const key2 = newKey();
      const runner2 = await registerKey(h.admin, A.accountId, A.userId, key2);
      await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[])", [runner2, A.accountId, [APP_PUBLISH_CAPABILITY]]);
      const fn = await mutant([['"app-publish", APP_PUBLISHES_PER_HOUR', '`app-publish.${runner.runnerId}`, APP_PUBLISHES_PER_HOUR']]);
      for (let i = 0; i < APP_PUBLISHES_PER_HOUR; i++) expect((await run(fn, req(body(), key))).status).toBe(200);
      expect((await run(fn, req(body(), key))).status).toBe(429);
      expect((await run(fn, req(body(), key2))).status).toBe(200);
      await h.admin.query("DELETE FROM runner_capabilities WHERE runner_id = $1", [runner2]);
    });

    it("without the refusal mapping a refused worker answer is a 200", async () => {
      found = { kind: "refused", code: "symlink_entry" };
      expect((await ask()).status).toBe(422);
      const fn = await mutant([['if (found.kind === "refused") {', 'if (false as boolean) {']]);
      expect((await run(fn, req())).status).not.toBe(422);
    });
  });
});

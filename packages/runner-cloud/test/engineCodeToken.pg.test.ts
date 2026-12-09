import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CODE_PUSH_TOKEN_PATH, CodePushTokenReply, ENGINE_TWO_REPO_CAPABILITY, REPO_TOKEN_PATH, RepoTokenReply, signMachineJob, type MachineJob } from "@fulcrumaxe/runner-protocol";
import type { TwoRepoDeps } from "@fx/core/src/repos/twinTwoRepo.js";
import { actionsPerms, repo as repoShape, ruleset, rulesetSummary, runners, workflowPerms } from "@fx/core/test/repos/fixtures/githubTwoRepoShapes.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { engineCodePushTokenRun, engineRepoTokenRun, type RunnerCloudDeps } from "../src/index.js";
import { CODE_PR_TOKEN_MINTS_PER_HOUR, CODE_PUSH_TOKEN_MINTS_PER_HOUR, requireTwoRepoCheck } from "../src/engineCodeToken.js";
import { RunnerHttpError } from "../src/http.js";
import { pairName, takeBudget } from "../src/rateBudget.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

const PRIVATE_TOKEN = "ghs_sentinel_private_token_0123456789";
const PR_TOKEN = "ghs_sentinel_code_pr_token_0123456789";
const PUSH_TOKEN = "ghs_sentinel_code_push_token_0123456789";
const HEAD = "a".repeat(40);

/**
 * [pg] D#845 TR-3: the two-repo twin's code tokens over the real signed HTTP path, the real tables and row security forced, as the runner's own session. The GitHub App is a fake that records what it was asked for; the two-repo
 * check runs through `getTwoRepoCheck` for real, against a GitHub fake that answers the documented shapes.
 */
describe("engine code tokens [pg]", () => {
  let h: Harness;
  const keys = generateKeyPairSync("ed25519");
  let nextGh = 800_000;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const minted: Array<{ kind: string; repo: { id: string; owner: string; name: string } }> = [];
  const revoked: string[] = [];
  const readTokensClosed: number[] = [];
  const port = (kind: string, token: string, fail?: unknown) => ({
    async mint(repo: { id: string; owner: string; name: string }) {
      if (fail !== undefined) throw fail;
      minted.push({ kind, repo });
      return { token, expiresAt: new Date(Date.now() + 3600_000) };
    },
    async revoke(t: string) {
      revoked.push(t);
    },
  });
  interface Facts { pubGh: number; privGh: number }
  /** A GitHub where the pair is as it should be; `over` replaces one answer. Every call is recorded. */
  const calls: string[] = [];
  const github = (f: Facts, over: Record<string, { status: number; body: unknown }> = {}): TwoRepoDeps => {
    const table: Record<string, { status: number; body: unknown }> = {
      "site:": { status: 200, body: repoShape({ private: false, id: f.pubGh }) },
      "widgets:": { status: 200, body: repoShape({ private: true, id: f.privGh }) },
      "widgets:/actions/permissions": { status: 200, body: actionsPerms(false) },
      "site:/actions/permissions/workflow": { status: 200, body: workflowPerms() },
      "site:/actions/runners": { status: 200, body: runners(0) },
      "site:/rulesets?includes_parents=true&per_page=100": { status: 200, body: [rulesetSummary(7)] },
      "site:/rulesets/7": { status: 200, body: ruleset() },
      ...over,
    };
    return { appSlug: "fulcrumaxe-cloud", github: { async get(r, path) { calls.push(`${r.name}:${path}`); return table[`${r.name}:${path}`] ?? { status: 404, body: {} }; } } };
  };
  const signer = { keyId: "job-key-1", signMachineJob: (job: MachineJob) => signMachineJob(job, "job-key-1", keys.privateKey) };
  const depsFor = (r: Rig, over: Partial<RunnerCloudDeps> = {}, ghOver: Record<string, { status: number; body: unknown }> = {}, fail: { pr?: unknown; push?: unknown } = {}): RunnerCloudDeps =>
    h.deps({
      engineRepoToken: port("private", PRIVATE_TOKEN),
      engineCodeToken: { pr: port("pr", PR_TOKEN, fail.pr), push: port("push", PUSH_TOKEN, fail.push), openCheck: () => ({ deps: github({ pubGh: r.pubGh, privGh: r.ghRepoId }, ghOver), close: async () => void readTokensClosed.push(1) }) },
      repoVisibility: async () => "private",
      engineCommandSigner: async () => signer as never,
      ...over,
    });

  interface Rig extends Facts { who: SeedRefs; key: TestKey; runnerId: string; ghRepoId: number; startId: string; twinId: string; pubId: string }
  /** A fresh account with a running engine session on a private repo, and a twin to a public repo `acme/site`: two_repo and ready, a passing check stored just now, and a runner that lists the capability. Each can be changed. */
  async function rig(o: { mode?: string; state?: string; capable?: boolean; check?: "ok" | "failed" | "stale" | "due" | "none" } = {}): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    const ghRepoId = (nextGh += 2);
    const pubGh = ghRepoId + 1;
    await h.admin.query("UPDATE repos SET gh_repo_id = $2, gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId, ghRepoId]);
    const pubId = randomUUID();
    await h.admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', 'site')", [pubId, who.accountId, who.installationId, pubGh]);
    const key = newKey();
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, key);
    await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    await h.admin.query("UPDATE accounts SET engine_quantity = 1, stripe_subscription_status = 'active' WHERE id = $1", [who.accountId]);
    await h.admin.query("INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, true)", [who.accountId]);
    await h.admin.query("INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)", [who.accountId, who.repoId]);
    if (o.capable !== false) await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, ARRAY[$3]::text[])", [runnerId, who.accountId, ENGINE_TWO_REPO_CAPABILITY]);
    const twinId = randomUUID();
    await h.admin.query("INSERT INTO repo_twins (id, account_id, public_repo_id, private_repo_id, private_name, private_gh_repo_id, state, mode, public_default_branch) VALUES ($1, $2, $3, $4, 'widgets', $5, $6, $7, 'trunk')", [twinId, who.accountId, pubId, who.repoId, ghRepoId, o.state ?? "ready", o.mode ?? "two_repo"]);
    const check = o.check ?? "ok";
    if (check !== "none") {
      const result = check === "failed" ? { ok: false, code: "no_protected_default_branch" } : { ok: true };
      await h.admin.query("INSERT INTO twin_two_repo_checks (twin_id, account_id, result, checked_at, due) VALUES ($1, $2, $3::jsonb, now() - $4 * interval '1 minute', $5)", [twinId, who.accountId, JSON.stringify(result), check === "stale" ? 61 : 1, check === "due"]);
    }
    const r = { who, key, runnerId, ghRepoId, pubGh, privGh: ghRepoId, startId: randomUUID(), twinId, pubId };
    const issued = new Date(Date.now() - 60_000);
    const job = signMachineJob({ v: 1, job_id: r.startId, runner_id: runnerId, repo_gh_id: ghRepoId, requires_engine: "any", issued_at: issued.toISOString(), expires_at: new Date(issued.getTime() + 25 * 60_000).toISOString(), kind: "engine_session_start", args: { at_sha: HEAD, resume: false, operate_epoch: 1 } } as MachineJob, "job-key-1", keys.privateKey);
    await h.admin.query("INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, kind, job, state, issued_at, expires_at, delivered_at) VALUES ($1, $2, $3, $4, 'engine_session_start', $5::jsonb, 'delivered', $6, $7, $6)", [r.startId, who.accountId, runnerId, who.repoId, JSON.stringify(job), issued, new Date(issued.getTime() + 25 * 60_000)]);
    await h.admin.query("INSERT INTO engine_session_leases (account_id, repo_id, runner_id, operate_epoch, expires_at) VALUES ($1, $2, $3, 1, now() + interval '600 seconds')", [who.accountId, who.repoId, runnerId]);
    return r;
  }
  const body = (r: Rig) => ({ repo_gh_id: r.ghRepoId, session_id: r.startId });
  const askRepo = (r: Rig, deps: RunnerCloudDeps = depsFor(r), b: unknown = body(r)) => respond(() => engineRepoTokenRun(deps, signed(r.key, REPO_TOKEN_PATH, b)));
  const askPush = (r: Rig, deps: RunnerCloudDeps = depsFor(r), b: unknown = body(r)) => respond(() => engineCodePushTokenRun(deps, signed(r.key, CODE_PUSH_TOKEN_PATH, b)));
  const reset = () => {
    minted.length = 0;
    revoked.length = 0;
    calls.length = 0;
    readTokensClosed.length = 0;
  };
  /** The runner's pool, except that the rate-limit read of the one bucket whose name holds `needle` fails (a database that cannot count). */
  const poolFailingBucket = (needle: string): RunnerCloudDeps["appUserPool"] =>
    new Proxy(h.appPool, {
      get(pool, prop) {
        if (prop !== "connect") return typeof pool[prop as keyof typeof pool] === "function" ? (pool[prop as keyof typeof pool] as (...a: unknown[]) => unknown).bind(pool) : pool[prop as keyof typeof pool];
        return async () =>
          new Proxy(await pool.connect(), {
            get(client, p) {
              if (p === "query") return (...args: unknown[]) => (String(args[0]).includes("session_rate_limit_check") && JSON.stringify(args[1]).includes(needle) ? Promise.reject(new Error("bucket read failed")) : (client.query as (...a: unknown[]) => unknown)(...args));
              const v = (client as unknown as Record<PropertyKey, unknown>)[p];
              return typeof v === "function" ? v.bind(client) : v;
            },
          });
      },
    }) as unknown as RunnerCloudDeps["appUserPool"];
  /** A check that THROWS (not a GitHub answer): its dependencies cannot even be read. */
  const throwingCheck = (): NonNullable<RunnerCloudDeps["engineCodeToken"]>["openCheck"] => () => ({ deps: Object.defineProperty({ appSlug: "fulcrumaxe-cloud" }, "github", { get() { throw new Error("boom"); } }) as unknown as TwoRepoDeps, close: async () => void readTokensClosed.push(1) });
  const error = (status: number, code: string) => ({ status, body: { error: { code } } });
  const storedCheck = async (r: Rig) => (await h.admin.query<{ result: unknown; fresh: boolean }>("SELECT result, (NOT due AND checked_at > now() - interval '5 seconds') AS fresh FROM twin_two_repo_checks WHERE twin_id = $1", [r.twinId])).rows[0]!;

  describe("a twin whose public and private repository are one row", () => {
    it("cannot be stored (the table refuses it), and the code-token gate refuses it anyway: 409 twin_repo_not_private before the check is opened or anything is minted", async () => {
      const r = await rig();
      // the database's own refusal first: this is why the gate's guard cannot be reached through a route
      await expect(h.admin.query("UPDATE repo_twins SET public_repo_id = private_repo_id WHERE id = $1", [r.twinId])).rejects.toThrow(/repo_twins_distinct_repos/);
      reset();
      const open = vi.fn(() => ({ deps: github({ pubGh: r.pubGh, privGh: r.ghRepoId }), close: async () => void readTokensClosed.push(1) }));
      const deps = depsFor(r, { engineCodeToken: { pr: port("pr", PR_TOKEN), push: port("push", PUSH_TOKEN), openCheck: open } });
      const row = { id: r.who.repoId, owner: "acme", name: "widgets" };
      const refused = await requireTwoRepoCheck(deps, r.who.accountId, { twinId: r.twinId, mode: "two_repo", state: "ready", publicRepo: { ...row } }, row).then(() => null, (e: unknown) => e);
      expect(refused).toBeInstanceOf(RunnerHttpError);
      expect(refused).toMatchObject({ status: 409, code: "two_repo_check_failed", extra: { reason: "twin_repo_not_private" } });
      expect(open).not.toHaveBeenCalled();
      expect(minted).toEqual([]);
      expect(calls).toEqual([]);
    });
  });

  describe("the repo-token reply", () => {
    it("a two-repo twin of a capable runner gets the public repository's PR token next to the private one, for the repository on the twin's own row, and nothing is stored", async () => {
      const r = await rig();
      reset();
      const got = await askRepo(r);
      expect(got.status).toBe(200);
      expect(got.headers?.["cache-control"]).toBe("no-store");
      const reply = RepoTokenReply.parse(got.body);
      expect(reply.token).toBe(PRIVATE_TOKEN);
      expect(reply.code?.token).toBe(PR_TOKEN);
      expect(minted).toEqual([{ kind: "private", repo: { id: r.who.repoId, owner: "acme", name: "widgets" } }, { kind: "pr", repo: { id: r.pubId, owner: "acme", name: "site" } }]);
      // a fresh stored check is the answer: no GitHub read
      expect(calls).toEqual([]);
      for (const table of ["machine_jobs", "engine_session_leases", "audit_log", "runners", "twin_two_repo_checks", "repo_twins"]) {
        const dump = JSON.stringify((await h.admin.query(`SELECT t.* FROM ${table} t`)).rows);
        for (const t of [PRIVATE_TOKEN, PR_TOKEN, PUSH_TOKEN]) expect(dump).not.toContain(t);
      }
    });

    it("the old shape for everyone else: a publish-mode twin, a twin that is not ready, a repository with no twin and a runner that did not list the capability get no `code` and no public mint", async () => {
      for (const o of [{ mode: "publish" }, { state: "paused" }, { state: "seeding" }, { capable: false }]) {
        const r = await rig(o);
        reset();
        const got = await askRepo(r);
        expect(got.status, JSON.stringify(o)).toBe(200);
        expect(Object.keys(got.body as object).sort()).toEqual(["expires_at", "token"]);
        expect(minted.map((m) => m.kind), JSON.stringify(o)).toEqual(["private"]);
      }
      const none = await rig();
      await h.admin.query("DELETE FROM repo_twins WHERE id = $1", [none.twinId]);
      reset();
      expect(Object.keys((await askRepo(none)).body as object).sort()).toEqual(["expires_at", "token"]);
      expect(minted.map((m) => m.kind)).toEqual(["private"]);
    });

    it("FU-560: a failed stored check is 409 two_repo_check_failed with its closed reason, and NOTHING is minted", async () => {
      const r = await rig({ check: "failed" });
      reset();
      expect(await askRepo(r)).toMatchObject({ ...error(409, "two_repo_check_failed"), body: { error: { code: "two_repo_check_failed" }, reason: "no_protected_default_branch" } });
      expect(minted).toEqual([]);
    });

    it("FU-560: a stored check over an hour old, one marked due and a twin with none all run the check through getTwoRepoCheck, store the answer, and mint only on a pass", async () => {
      for (const check of ["stale", "due", "none"] as const) {
        const r = await rig({ check });
        reset();
        const got = await askRepo(r);
        expect(got.status, check).toBe(200);
        expect(calls.length, check).toBeGreaterThan(5);
        expect(calls[0], check).toBe("site:");
        expect(readTokensClosed, check).toHaveLength(1);
        expect(await storedCheck(r), check).toMatchObject({ result: { ok: true }, fresh: true });
        // and the next ask reads the fresh answer without GitHub
        reset();
        expect((await askRepo(r)).status).toBe(200);
        expect(calls).toEqual([]);
      }
    });

    it("FU-560: a stale check that now fails stores the failure, mints nothing, and revokes its read tokens; a GitHub that cannot be read is the same refusal", async () => {
      const r = await rig({ check: "stale" });
      reset();
      const deps = depsFor(r, {}, { "site:/rulesets?includes_parents=true&per_page=100": { status: 200, body: [] }, "site:/branches/trunk/protection": { status: 404, body: {} } });
      expect(await askRepo(r, deps)).toMatchObject({ status: 409, body: { reason: "no_protected_default_branch" } });
      expect(minted).toEqual([]);
      expect(readTokensClosed).toHaveLength(1);
      expect((await storedCheck(r)).result).toEqual({ ok: false, code: "no_protected_default_branch" });
      const r2 = await rig({ check: "due" });
      reset();
      expect(await askRepo(r2, depsFor(r2, {}, { "site:": { status: 502, body: {} } }))).toMatchObject({ status: 409, body: { reason: "github_unavailable" } });
      expect(minted).toEqual([]);
    });

    it("a check that throws is the same fail-closed 409 github_unavailable, with nothing minted and the read port closed", async () => {
      const r = await rig({ check: "none" });
      reset();
      const codePort = { pr: port("pr", PR_TOKEN), push: port("push", PUSH_TOKEN), openCheck: throwingCheck() };
      expect(await askRepo(r, depsFor(r, { engineCodeToken: codePort }))).toMatchObject({ status: 409, body: { error: { code: "two_repo_check_failed" }, reason: "github_unavailable" } });
      expect(minted).toEqual([]);
      expect(readTokensClosed).toHaveLength(1);
    });

    it("a bucket that cannot be read fails closed: 500 and nothing minted, for the public token's bucket", async () => {
      const r = await rig();
      reset();
      expect((await askRepo(r, depsFor(r, { appUserPool: poolFailingBucket(":repo-token-code.") }))).status).toBe(500);
      expect(minted).toEqual([]);
    });

    it("the public token has its own bucket: a full bucket is 429 rate_limited before any mint, whatever the private one says", async () => {
      const r = await rig();
      await withTenant(h.appPool, r.who.accountId, async (client) => {
        for (let i = 0; i < CODE_PR_TOKEN_MINTS_PER_HOUR; i++) expect(await takeBudget(client, r.who.accountId, pairName("repo-token-code", r.runnerId, r.twinId), CODE_PR_TOKEN_MINTS_PER_HOUR, 3600)).toBeNull();
      });
      reset();
      expect(await askRepo(r)).toMatchObject(error(429, "rate_limited"));
      expect(minted).toEqual([]);
    });

    it("a public mint that fails revokes the private token already made, answers a fixed status and carries no token", async () => {
      for (const [fail, status, code] of [[{ code: "app_not_installed" }, 409, "app_not_installed"], [{ reason: "token_scope_mismatch" }, 502, "token_scope_mismatch"], [new Error(`boom ${PR_TOKEN}`), 503, "github_unavailable"]] as const) {
        const r = await rig();
        reset();
        const got = await askRepo(r, depsFor(r, {}, {}, { pr: fail }));
        expect(got, code).toMatchObject(error(status, code));
        expect(revoked, code).toEqual([PRIVATE_TOKEN]);
        expect(JSON.stringify(got.body)).not.toMatch(/ghs_/);
      }
    });

    it("an unconfigured code port is 503 for a two-repo twin and changes nothing for any other repository", async () => {
      const r = await rig();
      reset();
      expect(await askRepo(r, depsFor(r, { engineCodeToken: null }))).toMatchObject(error(503, "not_configured"));
      expect(minted).toEqual([]);
      const plain = await rig({ mode: "publish" });
      expect((await askRepo(plain, depsFor(plain, { engineCodeToken: null }))).status).toBe(200);
    });
  });

  describe("POST /api/runner/engine/code-push-token", () => {
    it("hands over the push token for the twin's public repository (never one the message names), no-store, and keeps no copy", async () => {
      const r = await rig();
      reset();
      const got = await askPush(r);
      expect(got.status).toBe(200);
      expect(got.headers?.["cache-control"]).toBe("no-store");
      expect(CodePushTokenReply.parse(got.body).token).toBe(PUSH_TOKEN);
      expect(minted).toEqual([{ kind: "push", repo: { id: r.pubId, owner: "acme", name: "site" } }]);
      expect(JSON.stringify((await h.admin.query("SELECT t.* FROM audit_log t")).rows)).not.toContain(PUSH_TOKEN);
      // the message is strict: it cannot name a repository, and a message that does is refused before anything is read
      reset();
      expect(await askPush(r, depsFor(r), { ...body(r), repo: "evil/other" })).toMatchObject({ status: 400 });
      expect(minted).toEqual([]);
    });

    it("refuses without the capability (403), for a repository with no ready two-repo twin (409 twin_not_two_repo), and for a session that is not running (409)", async () => {
      reset();
      expect(await askPush(await rig({ capable: false }))).toMatchObject(error(403, "capability_missing"));
      for (const o of [{ mode: "publish" }, { state: "paused" }]) expect(await askPush(await rig(o)), JSON.stringify(o)).toMatchObject(error(409, "twin_not_two_repo"));
      const r = await rig();
      expect(await askPush(r, depsFor(r), { repo_gh_id: r.ghRepoId, session_id: randomUUID() })).toMatchObject(error(409, "session_not_running"));
      const other = await rig();
      expect(await askPush(other, depsFor(other), { repo_gh_id: r.ghRepoId, session_id: r.startId })).toMatchObject(error(404, "not_found"));
      expect(minted).toEqual([]);
    });

    it("FU-560: a failed, stale or due check goes through getTwoRepoCheck: failed is 409 two_repo_check_failed, and stale or due re-reads and then mints", async () => {
      const failed = await rig({ check: "failed" });
      reset();
      expect(await askPush(failed)).toMatchObject({ status: 409, body: { reason: "no_protected_default_branch" } });
      expect(minted).toEqual([]);
      for (const check of ["stale", "due"] as const) {
        const r = await rig({ check });
        reset();
        expect((await askPush(r)).status, check).toBe(200);
        expect(calls[0], check).toBe("site:");
        expect(minted.map((m) => m.kind)).toEqual(["push"]);
      }
      const gone = await rig({ check: "stale" });
      reset();
      expect(await askPush(gone, depsFor(gone, {}, { "site:/actions/runners": { status: 200, body: runners(1) } }))).toMatchObject({ status: 409, body: { reason: "self_hosted_runners" } });
      expect(minted).toEqual([]);
    });

    it("is capped at 30 an hour per runner and repository, and a mint that fails answers a fixed status with no token in it", async () => {
      const r = await rig();
      reset();
      for (let i = 0; i < CODE_PUSH_TOKEN_MINTS_PER_HOUR; i++) expect((await askPush(r)).status, `ask ${i + 1}`).toBe(200);
      expect(await askPush(r)).toMatchObject(error(429, "rate_limited"));
      expect(minted).toHaveLength(CODE_PUSH_TOKEN_MINTS_PER_HOUR);
      const x = await rig();
      const got = await askPush(x, depsFor(x, {}, {}, { push: new Error(`boom ${PUSH_TOKEN}`) }));
      expect(got).toMatchObject(error(503, "github_unavailable"));
      expect(JSON.stringify(got.body)).not.toContain(PUSH_TOKEN);
    });

    it("a check that throws is 409 github_unavailable with nothing minted and the read port closed", async () => {
      const r = await rig({ check: "none" });
      reset();
      const codePort = { pr: port("pr", PR_TOKEN), push: port("push", PUSH_TOKEN), openCheck: throwingCheck() };
      expect(await askPush(r, depsFor(r, { engineCodeToken: codePort }))).toMatchObject({ status: 409, body: { error: { code: "two_repo_check_failed" }, reason: "github_unavailable" } });
      expect(minted).toEqual([]);
      expect(readTokensClosed).toHaveLength(1);
    });

    it("a bucket that cannot be read fails closed: 500 and nothing minted, for the push token's bucket", async () => {
      const r = await rig();
      reset();
      expect((await askPush(r, depsFor(r, { appUserPool: poolFailingBucket(":code-push-token.") }))).status).toBe(500);
      expect(minted).toEqual([]);
    });

    it("is 503 not_configured while no code port is set, before anything is minted", async () => {
      const r = await rig();
      reset();
      expect(await askPush(r, depsFor(r, { engineCodeToken: null }))).toMatchObject(error(503, "not_configured"));
      expect(minted).toEqual([]);
    });
  });
});

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signMachineJob, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { readRepoIdentityView, setRepoGithubIdentity } from "@fx/db/src/repoGithubIdentity.js";
import { issueSystemStarts, type SystemStartDeps } from "../src/index.js";
import { harness, newKey, registerKey, type Harness } from "./helpers.js";

const HEAD_SHA = "e".repeat(40);

/**
 * [pg] D#845 FU-365 (migration 1137): switching a project's GitHub identity back to the app restarts its engine session. The flag is set by the real setter (a tenant session, owner), the runner's stop is a
 * machine job row in the shape the repo-token route leaves (`token_refresh_failed`, failed, delivered), and the start is the real system issuer under the platform_ops login, row security forced. What this cannot
 * do: run a real runner; the stop row is written the way 1131's definer writes it.
 */
describe("the restart after a switch back to the GitHub App [pg]", () => {
  let h: Harness;
  const keys = generateKeyPairSync("ed25519");
  const signer = { keyId: "job-key-1", signMachineJob: (job: MachineJob) => signMachineJob(job, "job-key-1", keys.privateKey) };
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  interface Rig { who: SeedRefs; runnerId: string; ghRepoId: number; ghUserId: string }
  /** A fresh account with one repo placed on a machine, a plan of one, operate on (epoch 1), the repo ticked and installed, and the identity `personal` for that machine. */
  async function rig(o: { operate?: boolean; plan?: number } = {}): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    const ghRepoId = Number((await h.admin.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE id = $1", [who.repoId])).rows[0]!.gh_repo_id);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, newKey());
    // the person's own id on the code host: the consent record is taken from the session user (migration 1151)
    const ghUserId = String(1_000_000 + Math.floor(Math.random() * 1e9));
    await h.admin.query("UPDATE users SET github_user_id = $2 WHERE id = $1", [who.userId, ghUserId]);
    await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    await h.admin.query("UPDATE accounts SET engine_quantity = $2, stripe_subscription_status = 'active' WHERE id = $1", [who.accountId, o.plan ?? 1]);
    await h.admin.query("INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, $2)", [who.accountId, o.operate !== false]);
    await h.admin.query("INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)", [who.accountId, who.repoId]);
    await h.admin.query("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, engine_version) VALUES ($1, $2, 'existing', $3, 'done', '1.0.0')", [who.accountId, who.repoId, who.userId]);
    await h.admin.query("INSERT INTO repo_github_identity (account_id, repo_id, identity, consent_github_user_id, consent_runner_id) VALUES ($1, $2, 'personal', $4, $3)", [who.accountId, who.repoId, runnerId, ghUserId]);
    return { who, runnerId, ghRepoId, ghUserId };
  }
  const tenant = <T,>(who: SeedRefs, fn: (c: import("pg").PoolClient) => Promise<T>) => withTenant(h.appPool, who.accountId, who.userId, fn);
  /** The person's switch, through the real setter. */
  const switchTo = (r: Rig, identity: "app" | "personal") =>
    tenant(r.who, (c) => setRepoGithubIdentity(c, r.who.repoId, identity, identity === "personal" ? { githubUserId: r.ghUserId, runnerId: r.runnerId } : undefined));
  const flag = async (r: Rig, repoId = r.who.repoId) => (await h.admin.query<{ f: Date | null }>("SELECT restart_pending_at AS f FROM repo_github_identity WHERE account_id = $1 AND repo_id = $2", [r.who.accountId, repoId])).rows[0]!.f;
  /** A job row with its bytes bound to its columns (the table's CHECK), inserted as the admin role. */
  async function rawJob(r: Rig, o: { kind: "engine_session_stop" | "engine_session_start"; state: "issued" | "failed" | "done"; at?: Date; reason?: string; repoId?: string }): Promise<string> {
    const id = randomUUID();
    const at = o.at ?? new Date(Date.now() + 1000);
    const expires = new Date(at.getTime() + 600_000);
    const args = o.kind === "engine_session_stop" ? { reason: o.reason ?? "token_refresh_failed", operate_epoch: 1 } : { at_sha: HEAD_SHA, resume: false, operate_epoch: 1 };
    const job = { job: { job_id: id, kind: o.kind, runner_id: r.runnerId, issued_at: at.toISOString(), expires_at: expires.toISOString(), args } };
    await h.admin.query(
      `INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, kind, job, state, issued_at, expires_at, delivered_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)`,
      [id, r.who.accountId, r.runnerId, o.repoId ?? r.who.repoId, o.kind, JSON.stringify(job), o.state, at, expires, o.state === "issued" ? null : at, o.state === "issued" ? null : at],
    );
    return id;
  }
  /** The stop the runner leaves when it ends the session for the switch: reason token_refresh_failed, failed, delivered. `at` is when it was issued. */
  const runnerStop = (r: Rig, o: { reason?: string; at?: Date; state?: "failed" | "done"; repoId?: string } = {}) => rawJob(r, { kind: "engine_session_stop", state: o.state ?? "failed", ...o });
  const due = async (accountId: string | null, pool = h.opsPool) => (await pool.query<{ o_repo: string; o_epoch: number }>("SELECT * FROM engine_identity_switch_starts_due($1::uuid, NULL, 500)", [accountId])).rows;
  const starts = async (accountId: string) => (await h.admin.query<{ repo_id: string }>("SELECT repo_id FROM machine_jobs WHERE account_id = $1 AND kind = 'engine_session_start'", [accountId])).rows;
  const audits = async (accountId: string) => (await h.admin.query<{ payload: Record<string, unknown> }>("SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'engine_session.started'", [accountId])).rows;
  const code = async (p: Promise<unknown>) => p.then((v) => `ok:${String(v)}`, (e: { code?: string; message?: string }) => e.code ?? `error:${e.message}`);
  async function issue(r: Rig, o: { cause?: string; epoch?: number; repoId?: string; pool?: "ops" | "app" } = {}): Promise<string> {
    const id = randomUUID();
    const issued = new Date();
    const expires = new Date(issued.getTime() + 1_800_000);
    const resume = (await h.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM runner_sandboxes WHERE runner_id = $1", [r.runnerId])).rows[0]!.n > 0;
    const job = signer.signMachineJob({ v: 1, job_id: id, runner_id: r.runnerId, repo_gh_id: r.ghRepoId, requires_engine: "any", issued_at: issued.toISOString(), expires_at: expires.toISOString(),
      kind: "engine_session_start", args: { at_sha: HEAD_SHA, resume, operate_epoch: o.epoch ?? 1 } } as unknown as MachineJob);
    const pool = o.pool === "app" ? h.appPool : h.opsPool;
    return (await pool.query<{ result: string }>("SELECT engine_system_start_issue($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7) AS result", [id, r.who.accountId, o.repoId ?? r.who.repoId, o.cause ?? "identity_switched", JSON.stringify(job), issued, expires])).rows[0]!.result;
  }
  /** Switched back, and the runner's stop has landed: the state in which a restart is due. */
  async function stopped(o: { operate?: boolean; plan?: number } = {}): Promise<Rig> {
    const r = await rig(o);
    await switchTo(r, "app");
    await runnerStop(r);
    return r;
  }

  describe("the flag", () => {
    it("a real switch personal to app sets it; a repeat keeps it; a switch to personal clears it; a first `app` on a repo with no row sets nothing", async () => {
      const r = await rig();
      expect(await flag(r)).toBeNull();
      expect((await switchTo(r, "app")).changed).toBe(true);
      const first = await flag(r);
      expect(first).not.toBeNull();
      expect((await switchTo(r, "app")).changed).toBe(false);
      expect((await flag(r))!.getTime()).toBe(first!.getTime());
      await switchTo(r, "personal");
      expect(await flag(r)).toBeNull();
      const fresh = await seedAccount(h.admin, randomUUID());
      await tenant(fresh, (c) => setRepoGithubIdentity(c, fresh.repoId, "app"));
      expect(await flag({ who: fresh } as Rig)).toBeNull();
    });

    it("is shown to the person as restart_pending on the identity view, for that repo only", async () => {
      const r = await rig();
      expect((await tenant(r.who, (c) => readRepoIdentityView(c, r.who.accountId, r.who.repoId)))!.restartPending).toBe(false);
      await switchTo(r, "app");
      expect((await tenant(r.who, (c) => readRepoIdentityView(c, r.who.accountId, r.who.repoId)))!.restartPending).toBe(true);
    });

    it("no tenant session can write it: the column has no grant for the app role and the check holds it to `app`", async () => {
      const r = await rig();
      expect(await code(tenant(r.who, (c) => c.query("UPDATE repo_github_identity SET restart_pending_at = now() WHERE repo_id = $1", [r.who.repoId])))).toBe("42501");
      expect(await code(h.admin.query("UPDATE repo_github_identity SET restart_pending_at = now() WHERE repo_id = $1", [r.who.repoId]))).toBe("23514");
    });
  });

  describe("the restart (the system start with the cause identity_switched)", () => {
    it("lists the repo once the runner's stop has landed, issues one start with the cause, clears the flag in the same transaction, and answers cause_gone to a replay", async () => {
      const r = await rig();
      await switchTo(r, "app");
      // the switch alone is not enough: the session is still running until the runner's stop lands
      expect(await due(r.who.accountId)).toEqual([]);
      expect(await issue(r)).toBe("cause_gone");
      await runnerStop(r);
      expect((await due(r.who.accountId)).map((x) => [x.o_repo, x.o_epoch])).toEqual([[r.who.repoId, 1]]);
      expect(await issue(r)).toBe("issued");
      expect(await flag(r)).toBeNull();
      expect((await starts(r.who.accountId)).map((j) => j.repo_id)).toEqual([r.who.repoId]);
      expect((await audits(r.who.accountId)).map((a) => a.payload.cause)).toEqual(["identity_switched"]);
      expect(await due(r.who.accountId)).toEqual([]);
      expect(await issue(r)).toBe("cause_gone");
      expect(await starts(r.who.accountId)).toHaveLength(1);
    });

    it("a stop that is a person's, one issued before the switch, one still waiting, and a start or stop issued after the runner's stop are no cause", async () => {
      const person = await rig();
      await switchTo(person, "app");
      await runnerStop(person, { reason: "person" });
      expect(await due(person.who.accountId)).toEqual([]);
      expect(await issue(person)).toBe("cause_gone");

      const early = await rig();
      await runnerStop(early, { at: new Date(Date.now() - 60_000) });
      await switchTo(early, "app");
      expect(await due(early.who.accountId)).toEqual([]);
      expect(await issue(early)).toBe("cause_gone");

      const waiting = await rig();
      await switchTo(waiting, "app");
      await rawJob(waiting, { kind: "engine_session_stop", state: "issued" });
      expect(await due(waiting.who.accountId)).toEqual([]);

      const later = await stopped();
      await runnerStop(later, { reason: "person", at: new Date(Date.now() + 5000) });
      expect(await due(later.who.accountId)).toEqual([]);
      expect(await issue(later)).toBe("cause_gone");
      expect(await starts(later.who.accountId)).toEqual([]);
    });

    it("a runner's stop for ANOTHER repo of the account is no cause for a switched repo that has no stop of its own", async () => {
      const r = await rig();
      await switchTo(r, "app");
      const other = randomUUID();
      await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'acme', 'gadgets')", [other, r.who.accountId]);
      await runnerStop(r, { repoId: other });
      expect(await due(r.who.accountId)).toEqual([]);
      expect(await issue(r)).toBe("cause_gone");
      expect(await starts(r.who.accountId)).toEqual([]);
    });

    it("a switch to personal again before the start is issued ends the cause: nothing is listed, nothing is signed, and the flag stays clear", async () => {
      const r = await stopped();
      expect(await due(r.who.accountId)).toHaveLength(1);
      await switchTo(r, "personal");
      expect(await due(r.who.accountId)).toEqual([]);
      expect(await issue(r)).toBe("cause_gone");
      expect(await starts(r.who.accountId)).toEqual([]);
      expect(await flag(r)).toBeNull();
    });

    it("a start that is not this cause's still ends the pending restart, so one start is never followed by a second", async () => {
      const r = await stopped();
      expect(await issue(r, { cause: "first_start" })).toBe("cause_gone");
      await h.admin.query("UPDATE project_setups SET start_pending = true WHERE account_id = $1 AND repo_id = $2", [r.who.accountId, r.who.repoId]);
      expect(await issue(r, { cause: "first_start" })).toBe("issued");
      expect(await flag(r)).toBeNull();
      expect(await issue(r)).toBe("cause_gone");
      expect(await starts(r.who.accountId)).toHaveLength(1);
    });

    it("leaves the cause standing when the start cannot be issued yet (epoch moved, plan ended, a start already waiting) and does not list a repo that is not operated", async () => {
      const epoch = await stopped();
      expect(await issue(epoch, { epoch: 2 })).toBe("epoch_moved");
      const plan = await stopped({ plan: 0 });
      expect(await issue(plan)).toBe("plan");
      const off = await stopped({ operate: false });
      expect(await due(off.who.accountId)).toEqual([]);
      const busy = await stopped();
      await rawJob(busy, { kind: "engine_session_start", state: "issued", at: new Date(Date.now() - 60_000) });
      // a start already waiting: the issuer says busy and leaves the cause standing
      expect(await issue(busy)).toBe("busy");
      for (const x of [epoch, plan, busy]) expect(await flag(x)).not.toBeNull();
      expect(await starts(epoch.who.accountId)).toEqual([]);
      expect(await starts(plan.who.accountId)).toEqual([]);
    });

    it("the lister and the issuer are the platform_ops login's alone, and an unknown cause name is refused", async () => {
      const r = await stopped();
      expect(await code(due(r.who.accountId, h.appPool as never))).toBe("42501");
      expect(await code(issue(r, { pool: "app" }))).toBe("42501");
      expect(await code(issue(r, { cause: "identity_switch" }))).toBe("22023");
      expect(await flag(r)).not.toBeNull();
      expect(await starts(r.who.accountId)).toEqual([]);
    });

    it("tenancy: a second repo of the same account with no switch is neither listed nor started, a foreign account lists nothing, and one account's start never clears another's flag", async () => {
      const a = await stopped();
      const b = await stopped();
      const second = randomUUID();
      await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'acme', 'gadgets')", [second, a.who.accountId]);
      const secondRunner = await registerKey(h.admin, a.who.accountId, a.who.userId, newKey());
      await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [second, a.who.accountId, secondRunner]);
      await h.admin.query("INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)", [a.who.accountId, second]);
      await h.admin.query("INSERT INTO repo_github_identity (account_id, repo_id, identity) VALUES ($1, $2, 'app')", [a.who.accountId, second]);
      // a stop of the second repo that is the runner's, with no switch behind it
      await runnerStop({ ...a, runnerId: secondRunner }, { repoId: second });
      expect((await due(a.who.accountId)).map((x) => x.o_repo)).toEqual([a.who.repoId]);
      expect(await due(randomUUID())).toEqual([]);
      expect((await due(null)).map((x) => x.o_repo)).toEqual(expect.arrayContaining([a.who.repoId, b.who.repoId]));
      expect((await due(null)).map((x) => x.o_repo)).not.toContain(second);
      expect(await code(issue(a, { repoId: second }))).toMatch(/cause_gone|22023/);
      expect(await flag(a, second)).toBeNull();
      // a start signed for b's runner but named for a's account is not a start
      expect(await code(issue({ ...a, who: { ...a.who, accountId: b.who.accountId } }))).not.toBe("ok:issued");
      expect(await flag(a)).not.toBeNull();
      expect(await flag(b)).not.toBeNull();
      expect(await starts(a.who.accountId)).toEqual([]);
      expect(await starts(b.who.accountId)).toEqual([]);
      // the admin client with a foreign account id reads no flag of a's
      expect((await h.admin.query("SELECT 1 FROM repo_github_identity WHERE account_id = $1 AND repo_id = $2", [b.who.accountId, a.who.repoId])).rows).toEqual([]);
    });
  });

  describe("the pass in TypeScript", () => {
    const deps = (reports: string[], port: object): SystemStartDeps => ({ pool: h.opsPool, engineCommandSigner: async () => signer, pullRequests: () => port as never, reportError: (_e, c) => void reports.push(c.stage) });
    const head = { defaultBranch: async () => "main", branchState: async () => ({ exists: true, headOid: HEAD_SHA, aheadBy: 0, defaultBranch: "main" }) };

    it("issues one start for the repo, none on the second pass, and none for a repo that switched to personal meanwhile", async () => {
      const r = await stopped();
      const reports: string[] = [];
      const pass = await issueSystemStarts(deps(reports, head), { accountId: r.who.accountId, cause: "identity_switched" });
      expect(pass).toMatchObject({ not_configured: false, issued: 1, results: [{ account_id: r.who.accountId, repo_id: r.who.repoId, result: "issued" }] });
      expect(await issueSystemStarts(deps(reports, head), { accountId: r.who.accountId, cause: "identity_switched" })).toEqual({ not_configured: false, issued: 0, results: [] });
      expect(await starts(r.who.accountId)).toHaveLength(1);
      const back = await stopped();
      await switchTo(back, "personal");
      expect(await issueSystemStarts(deps(reports, head), { accountId: back.who.accountId, cause: "identity_switched" })).toEqual({ not_configured: false, issued: 0, results: [] });
      expect(await starts(back.who.accountId)).toEqual([]);
      expect(reports).toEqual([]);
    });

    it("issues no start for a machine whose server is being stopped or is stopped (the park guard), without an error, and starts it once the server is back", async () => {
      const r = await stopped();
      const cred = (await h.admin.query<{ id: string }>("INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', '\\x01', '\\x0102030405060708090a0b0c', '\\x01', 1, 'a1b2', $2) RETURNING id", [r.who.accountId, r.who.userId])).rows[0]!.id;
      const tok = (await h.admin.query<{ id: string }>("INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour') RETURNING id", [r.who.accountId, r.who.userId, randomUUID().replace(/-/g, "").padEnd(64, "0")])).rows[0]!.id;
      const server = (await h.admin.query<{ id: string }>("INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, runner_id, status) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, $5, 'ready') RETURNING id", [r.who.accountId, cred, tok, r.who.userId, r.runnerId])).rows[0]!.id;
      const reports: string[] = [];
      for (const status of ["parking", "parked"]) {
        await h.admin.query("UPDATE managed_servers SET status = $2 WHERE id = $1", [server, status]);
        expect(await issueSystemStarts(deps(reports, head), { accountId: r.who.accountId, cause: "identity_switched" }), status)
          .toEqual({ not_configured: false, issued: 0, results: [{ account_id: r.who.accountId, repo_id: r.who.repoId, result: "machine_parking" }] });
        expect(await flag(r)).not.toBeNull();
      }
      expect(reports).toEqual([]);
      await h.admin.query("UPDATE managed_servers SET status = 'ready' WHERE id = $1", [server]);
      expect((await issueSystemStarts(deps(reports, head), { accountId: r.who.accountId, cause: "identity_switched" })).issued).toBe(1);
      expect(await flag(r)).toBeNull();
    });

    it("a repo that GitHub cannot answer for stays due and is retried: the flag is not spent", async () => {
      const r = await stopped();
      const reports: string[] = [];
      const down = { defaultBranch: async () => { throw new Error("down"); }, branchState: async () => ({}) };
      const pass = await issueSystemStarts(deps(reports, down), { accountId: r.who.accountId, cause: "identity_switched" });
      expect(pass.issued).toBe(0);
      expect(await flag(r)).not.toBeNull();
      expect((await due(r.who.accountId)).map((x) => x.o_repo)).toEqual([r.who.repoId]);
    });
  });
});

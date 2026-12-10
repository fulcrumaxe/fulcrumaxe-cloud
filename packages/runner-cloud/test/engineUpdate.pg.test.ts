import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MACHINE_JOB_CLAIM_PATH, setupProgressPath, setupPushTokenPath, signMachineJob, verifyMachineJob, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { HELLO_PATH, claimEngineUpdate, completeEngineUpdatePr, machineJobClaimRun, readEngineBehind, readEngineLayoutOffer, readEngineUpdateCard, removeProjectRoute, runnerHello, setupProgressRun, setupPushTokenRun, toResponse, updateEngine, type RunnerCloudDeps } from "../src/index.js";
import { createRunPullRequestPort } from "../src/runPullRequest.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";
import { FAKE_APP_LOGIN, FakeGithub, openInstallationKinds } from "./helpers/githubFake.js";

const SHA = "c".repeat(40);
const TAR = "e".repeat(64);
const PUSHED = "f".repeat(40);
const TOKEN = "ghs_sentinel_engine_update_token_0123456789";

/** [pg] D#845 ON-15a: the engine update of an installed project: the behind-read, the route's issuer, the update row, and the push fence, through the real definers with row security forced. */
describe("engine update [pg]", () => {
  let h: Harness;
  const jobKeys = generateKeyPairSync("ed25519");
  const keyring = { "job-key-1": jobKeys.publicKey };
  beforeAll(async () => {
    h = await harness();
    await h.admin.query("DELETE FROM engine_releases");
  });
  afterAll(() => h.close());

  const minted: string[] = [];
  const depsFor = (over: Partial<RunnerCloudDeps> = {}): RunnerCloudDeps =>
    h.deps({
      setupPush: { mint: async (repo) => (minted.push(repo.id), { token: TOKEN, expiresAt: new Date(Date.now() + 3600_000) }), revoke: async () => undefined },
      engineCommandSigner: async () => ({ keyId: "job-key-1", signMachineJob: (job: MachineJob) => signMachineJob(job, "job-key-1", jobKeys.privateKey) }) as never,
      ...over,
    });
  async function release(version: string, o: { minProtocol?: number; withdrawn?: boolean; at?: string; commit?: string } = {}) {
    await h.admin.query("INSERT INTO engine_releases (version, commit_sha, tarball_sha256, min_runner_protocol, published_by, published_at, withdrawn_at) VALUES ($1, $2, $3, $4, 'test', $5, $6)", [
      version, o.commit ?? SHA, TAR, o.minProtocol ?? 22, o.at ?? new Date().toISOString(), o.withdrawn ? new Date().toISOString() : null,
    ]);
  }
  async function reset(...releases: Array<[string, Parameters<typeof release>[1]?]>) {
    await h.admin.query("DELETE FROM engine_releases");
    for (const [v, o] of releases) await release(v, o);
  }
  async function addMember(accountId: string, role: "admin" | "member"): Promise<string> {
    const userId = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)", [accountId, userId, role]);
    return userId;
  }

  interface Rig { who: SeedRefs; key: TestKey; runnerId: string; setupId: string; repo2: string; setup2: string }
  /** A fresh account with TWO installed repos (engine 1.0.0), both placed on one machine (hello at protocol 22). */
  async function rig(o: { version?: string | null; phase?: string; caps?: string[] } = {}): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const repo2 = randomUUID();
    await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'acme', 'gadgets')", [repo2, who.accountId]);
    const machine = async () => {
      const key = newKey();
      const runnerId = await registerKey(h.admin, who.accountId, who.userId, key);
      const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, { protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: "host_sandbox", capabilities: o.caps ?? ["project_setup_v1"], facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: "os_sandbox" } })));
      expect(hello.status).toBe(200);
      return { key, runnerId };
    };
    // one project per machine: the second repo has a machine of its own
    const setup = async (repo: string, runnerId: string) => {
      await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [repo, who.accountId, runnerId]);
      return (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, engine_version) VALUES ($1, $2, 'existing', $3, $4, $5) RETURNING id", [who.accountId, repo, who.userId, o.phase ?? "done", o.version === undefined ? "1.0.0" : o.version])).rows[0]!.id;
    };
    const [m1, m2] = [await machine(), await machine()];
    return { who, key: m1.key, runnerId: m1.runnerId, setupId: await setup(who.repoId, m1.runnerId), repo2, setup2: await setup(repo2, m2.runnerId) };
  }
  const as = (r: Rig, userId = r.who.userId, accountId = r.who.accountId) => ({ accountId, userId });
  const refusal = (p: Promise<unknown>) => p.then(() => ({ status: 0, code: "none" }), (e: { status: number; code: string }) => ({ status: e.status, code: e.code }));
  const update = (r: Rig, repo = r.who.repoId, principal = as(r), deps = depsFor()) => updateEngine(deps, principal, repo);
  const updates = async (accountId: string) => (await h.admin.query<{ repo_id: string; setup_id: string; from_version: string; to_version: string; phase: string; sub_step: string | null; state: string; attempt: number; head_sha: string | null; failure_code: string | null }>("SELECT * FROM engine_updates WHERE account_id = $1 ORDER BY created_at", [accountId])).rows;
  const setupRow = async (id: string) => (await h.admin.query("SELECT phase, sub_step, state, failure_code, engine_version, attempt FROM project_setups WHERE id = $1", [id])).rows[0];
  const jobRow = async (setupId: string) => (await h.admin.query<{ id: string; kind: string; state: string; attempt: number; job: { job: MachineJob } }>("SELECT id, kind, state, attempt, job FROM machine_jobs WHERE setup_id = $1 ORDER BY attempt DESC LIMIT 1", [setupId])).rows[0]!;

  it("issues the update of an installed repo: the newest release the machine can run, a signed engine_update job, one update row, and the installed setup untouched", async () => {
    await reset(["1.0.0", { at: "2026-01-01T00:00:00Z" }], ["1.2.0", { at: "2026-03-01T00:00:00Z", commit: "9".repeat(40) }], ["1.3.0", { at: "2026-04-01T00:00:00Z", withdrawn: true }], ["1.4.0", { at: "2026-05-01T00:00:00Z", minProtocol: 99 }]);
    const r = await rig();
    const res = await update(r);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ attempt: 1, from_version: "1.0.0", to_version: "1.2.0", branch: "fx/engine-update-1.2.0" });
    const job = verifyMachineJob((await jobRow(r.setupId)).job, keyring, r.runnerId);
    expect(job).toMatchObject({ kind: "engine_update", setup_id: r.setupId, requires_engine: "any", args: { branch: "fx/engine-update-1.2.0", engine: { version: "1.2.0", commit_sha: "9".repeat(40), tarball_sha256: TAR } } });
    expect(await updates(r.who.accountId)).toMatchObject([{ repo_id: r.who.repoId, setup_id: r.setupId, from_version: "1.0.0", to_version: "1.2.0", phase: "push", state: "started", attempt: 1 }]);
    expect(await setupRow(r.setupId)).toMatchObject({ phase: "done", sub_step: null, state: "started", failure_code: null, engine_version: "1.0.0", attempt: 1 });
    expect((await jobRow(r.setupId)).kind).toBe("engine_update");
  });

  it("refuses a second live update of the repo (even two at once) and leaves the account's other repo free", async () => {
    await reset(["1.2.0"]);
    const r = await rig();
    expect(await refusal(update(r))).toEqual({ status: 0, code: "none" });
    expect(await refusal(update(r))).toEqual({ status: 409, code: "update_live" });
    expect(await updates(r.who.accountId)).toHaveLength(1);
    expect((await update(r, r.repo2)).status).toBe(200);
    const raced = await rig();
    const both = await Promise.all([refusal(update(raced)), refusal(update(raced))]);
    expect(both.map((x) => x.code).sort()).toEqual(["none", "update_live"]);
    expect(await updates(raced.who.accountId)).toHaveLength(1);
  });

  it("is not behind when the newest release is the installed one or older, compares number by number, and never offers a withdrawn or too-new release", async () => {
    const r = await rig({ version: "1.9.0" });
    await reset(["1.9.0"]);
    expect(await refusal(update(r))).toEqual({ status: 409, code: "not_behind" });
    await reset(["1.9.0", { at: "2026-01-01T00:00:00Z" }], ["1.10.0", { at: "2026-02-01T00:00:00Z", withdrawn: true }]);
    expect(await refusal(update(r))).toEqual({ status: 409, code: "not_behind" });
    await reset(["1.9.0", { at: "2026-01-01T00:00:00Z" }], ["1.10.0", { at: "2026-02-01T00:00:00Z", minProtocol: 23 }]);
    expect(await refusal(update(r))).toEqual({ status: 409, code: "not_behind" });
    await reset(["2.0.0", { at: "2026-01-01T00:00:00Z" }], ["1.5.0", { at: "2026-02-01T00:00:00Z" }]);
    expect(await refusal(update(r))).toEqual({ status: 409, code: "not_behind" });
    await reset(["1.9.0", { at: "2026-01-01T00:00:00Z" }], ["1.10.0", { at: "2026-02-01T00:00:00Z" }]);
    expect((await update(r)).status).toBe(200);
    expect(await updates(r.who.accountId)).toMatchObject([{ to_version: "1.10.0" }]);
    const unknown = await rig({ version: null });
    expect(await refusal(update(unknown))).toEqual({ status: 409, code: "not_behind" });
    expect(await updates(r.who.accountId)).toHaveLength(1);
  });

  it("is for an owner or admin: a member is 403 and writes nothing; an admin may; a foreign account's repo and a repo with no installed setup are 404", async () => {
    await reset(["1.2.0"]);
    const r = await rig();
    const member = await addMember(r.who.accountId, "member");
    expect(await refusal(update(r, r.who.repoId, as(r, member)))).toEqual({ status: 403, code: "forbidden" });
    expect(await updates(r.who.accountId)).toEqual([]);
    expect((await update(r, r.who.repoId, as(r, await addMember(r.who.accountId, "admin")))).status).toBe(200);
    const other = await rig();
    expect(await refusal(update(r, other.who.repoId))).toEqual({ status: 404, code: "not_found" });
    expect(await refusal(update(r, randomUUID()))).toEqual({ status: 404, code: "not_found" });
    expect(await refusal(update(r, "not-a-uuid"))).toEqual({ status: 404, code: "not_found" });
    expect(await updates(other.who.accountId)).toEqual([]);
    const notInstalled = await rig({ phase: "install" });
    expect(await refusal(update(notInstalled))).toEqual({ status: 404, code: "not_found" });
    expect(await refusal(update(r, r.who.repoId, as(r, other.who.userId)))).toMatchObject({ status: 403 });
  });

  it("503s with no signer, and 409s a project that is not placed", async () => {
    await reset(["1.2.0"]);
    const r = await rig();
    expect(await refusal(update(r, r.who.repoId, as(r), depsFor({ engineCommandSigner: null })))).toEqual({ status: 503, code: "not_configured" });
    await h.admin.query("DELETE FROM project_placements WHERE account_id = $1 AND repo_id = $2", [r.who.accountId, r.who.repoId]);
    expect(await refusal(update(r))).toEqual({ status: 409, code: "setup_not_placed" });
    expect(await updates(r.who.accountId)).toEqual([]);
  });

  it("reads tenant-scoped: the behind-read through the RLS-bypassing client with a foreign account finds nothing, and app_user reads only its own account's updates and writes none", async () => {
    await reset(["1.2.0"]);
    const a = await rig();
    const b = await rig();
    await update(a);
    expect(await readEngineBehind(h.admin, b.who.accountId, a.who.repoId)).toBeNull();
    expect(await readEngineBehind(h.admin, a.who.accountId, b.who.repoId)).toBeNull();
    expect(await readEngineBehind(h.admin, a.who.accountId, a.who.repoId)).toMatchObject({ setupId: a.setupId, from: "1.0.0", behind: true, release: { version: "1.2.0" } });
    expect(await readEngineBehind(h.admin, a.who.accountId, a.repo2)).toMatchObject({ setupId: a.setup2 });
    const seen = (r: Rig, acct: string) => withTenant(h.appPool, acct, r.who.userId, async (c) => (await c.query("SELECT repo_id FROM engine_updates")).rows);
    expect(await seen(a, a.who.accountId)).toHaveLength(1);
    expect(await seen(b, b.who.accountId)).toEqual([]);
    expect(await seen(b, a.who.accountId)).toHaveLength(1);
    await expect(withTenant(h.appPool, a.who.accountId, a.who.userId, (c) => c.query("UPDATE engine_updates SET phase = 'done'"))).rejects.toThrow();
    await expect(withTenant(h.appPool, a.who.accountId, a.who.userId, (c) => c.query("DELETE FROM engine_updates"))).rejects.toThrow();
    // another repo's live update (the same account's second repo) is not this repo's
    const live = await withTenant(h.appPool, a.who.accountId, a.who.userId, async (c) => (await c.query("SELECT 1 FROM engine_updates WHERE repo_id = $1", [a.repo2])).rows);
    expect(live).toEqual([]);
  });

  it("the update card [ON-15d]: the offer, the update under way, a failure while still behind, and nothing for a done update, a withdrawn release, an unplaced or foreign repo", async () => {
    await reset(["1.2.0"]);
    const r = await rig();
    const card = (accountId: string, repo: string, client = h.admin) => readEngineUpdateCard(client, accountId, repo);
    const row = (extra: string) => h.admin.query(`UPDATE engine_updates SET ${extra} WHERE repo_id = $1`, [r.who.repoId]);
    // the offer: behind, nothing under way
    expect(await card(r.who.accountId, r.who.repoId)).toEqual({ behind: { from: "1.0.0", to: "1.2.0", from_source: "setup" }, update: null, applies_on_host_start: false });
    // under way: the update, and no offer
    await update(r);
    expect(await card(r.who.accountId, r.who.repoId)).toEqual({ behind: null, update: { from_version: "1.0.0", to_version: "1.2.0", phase: "push", sub_step: null, state: "started", failure_code: null, pr: null }, applies_on_host_start: true });
    await row("phase = 'await_merge', sub_step = 'pr_open', state = 'ok', pr = 41");
    expect(await card(r.who.accountId, r.who.repoId)).toMatchObject({ behind: null, update: { phase: "await_merge", sub_step: "pr_open", state: "ok", pr: 41 } });
    // D#587 bug 58: the flag follows the placed runner's stored capabilities on each read, nothing stamped
    const flag = async () => (await card(r.who.accountId, r.who.repoId))?.applies_on_host_start;
    expect(await flag()).toBe(true); // this machine advertises no engine_session_v1: a merged update waits for the next engine host start
    await h.admin.query("UPDATE runner_capabilities SET capabilities = array_append(capabilities, 'engine_session_v1') WHERE runner_id = $1", [r.runnerId]);
    expect(await flag()).toBe(false);
    await h.admin.query("UPDATE runner_capabilities SET capabilities = array_remove(capabilities, 'engine_session_v1') WHERE runner_id = $1", [r.runnerId]);
    expect(await flag()).toBe(true);
    // failed while still behind: the failure and the offer again
    await row("phase = 'failed', state = 'failed', failure_code = 'pr_closed', failure_at = now()");
    await h.admin.query("UPDATE machine_jobs SET state = 'expired', ended_at = now() WHERE setup_id = $1", [r.setupId]); // the job of a failed update is over, so a new one may be issued
    expect(await card(r.who.accountId, r.who.repoId)).toEqual({ behind: { from: "1.0.0", to: "1.2.0", from_source: "setup" }, update: { from_version: "1.0.0", to_version: "1.2.0", phase: "failed", sub_step: "pr_open", state: "failed", failure_code: "pr_closed", pr: 41 }, applies_on_host_start: true });
    // the newest update wins: a Try again that is under way hides the older failure
    expect((await update(r)).status).toBe(200);
    expect(await card(r.who.accountId, r.who.repoId)).toMatchObject({ behind: null, update: { phase: "push", failure_code: null, pr: null } });
    await row("phase = 'failed', state = 'failed', failure_code = 'job_silent', failure_at = now()");
    // the failure outlived by the engine (the release was withdrawn, so nothing is behind): nothing to show
    await h.admin.query("UPDATE engine_releases SET withdrawn_at = now()");
    expect(await card(r.who.accountId, r.who.repoId)).toEqual({ behind: null, update: null, applies_on_host_start: false });
    await h.admin.query("UPDATE engine_releases SET withdrawn_at = NULL");
    // done: nothing to show, and the engine is not behind once it has the version
    await row("phase = 'done', state = 'ok', failure_code = NULL, failure_at = NULL");
    await h.admin.query("UPDATE project_setups SET engine_version = '1.2.0' WHERE id = $1", [r.setupId]);
    expect(await card(r.who.accountId, r.who.repoId)).toEqual({ behind: null, update: null, applies_on_host_start: false });
    // not on a machine: no offer (the route would answer setup_not_placed)
    await h.admin.query("UPDATE project_setups SET engine_version = '1.0.0' WHERE id = $1", [r.setupId]);
    await h.admin.query("DELETE FROM project_placements WHERE repo_id = $1", [r.who.repoId]);
    expect(await card(r.who.accountId, r.who.repoId)).toEqual({ behind: null, update: null, applies_on_host_start: false });
    // a project that is not installed (its setup is not done) has no card
    await h.admin.query("UPDATE project_setups SET phase = 'finish' WHERE id = $1", [r.setupId]);
    expect(await card(r.who.accountId, r.who.repoId)).toBeNull();
  });

  describe("the installed version is what the machine's engine reported [bug 57]", () => {
    const session = (r: Rig, version: string, o: { kind?: string; at?: string; repo?: string; runner?: string } = {}) =>
      h.admin.query("INSERT INTO engine_sessions (account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
        r.who.accountId, o.runner ?? r.runnerId, o.repo ?? r.who.repoId, randomUUID(), version, o.kind ?? "engine", o.at ?? new Date().toISOString(),
      ]);
    const card = (r: Rig) => readEngineUpdateCard(h.admin, r.who.accountId, r.who.repoId);

    it("a session newer than setup's record is the version the card and the update start from", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      await session(r, "0.3.0");
      expect(await readEngineBehind(h.admin, r.who.accountId, r.who.repoId)).toMatchObject({ from: "0.3.0", fromSource: "session", behind: true });
      expect(await card(r)).toEqual({ behind: { from: "0.3.0", to: "0.4.4", from_source: "session" }, update: null, applies_on_host_start: false });
      const res = await update(r);
      expect(res.body).toMatchObject({ from_version: "0.3.0", to_version: "0.4.4" });
      expect(await updates(r.who.accountId)).toMatchObject([{ from_version: "0.3.0", to_version: "0.4.4" }]);
      expect((await setupRow(r.setupId)).engine_version).toBe("0.0.2"); // setup is not healed here
    });

    it("the newest session wins over an older one, and another repo's session counts for nothing", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      await session(r, "0.2.0", { at: "2026-01-01T00:00:00Z" });
      await session(r, "0.3.0", { at: "2026-02-01T00:00:00Z" });
      await session(r, "0.4.0", { repo: r.repo2, at: "2026-02-15T00:00:00Z" });
      expect(await card(r)).toMatchObject({ behind: { from: "0.3.0", from_source: "session" } });
    });

    it("is not behind when the reported version is already the latest, even though setup recorded an old one (the card and the issuer agree)", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      await session(r, "0.4.4");
      expect(await card(r)).toEqual({ behind: null, update: null, applies_on_host_start: false });
      expect(await refusal(update(r))).toEqual({ status: 409, code: "not_behind" });
      expect(await updates(r.who.accountId)).toEqual([]);
    });

    it("with no session it falls back to setup's value and says so", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      expect(await card(r)).toEqual({ behind: { from: "0.0.2", to: "0.4.4", from_source: "setup" }, update: null, applies_on_host_start: false });
      expect((await update(r)).body).toMatchObject({ from_version: "0.0.2" });
    });

    it("a newer bridge or detail session carries the runner's own version and is never read as the engine's", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      await session(r, "0.4.4", { kind: "engine", at: "2026-02-01T00:00:00Z" });
      await session(r, "0.1.2", { kind: "bridge", at: "2026-02-02T00:00:00Z" });
      await session(r, "0.1.3", { kind: "detail", at: "2026-02-03T00:00:00Z" });
      expect(await card(r)).toEqual({ behind: null, update: null, applies_on_host_start: false });
    });

    it("after an update merged and its restart was issued, the old session does not re-offer the same update (card and issuer)", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      await session(r, "0.3.0", { at: "2026-02-01T00:00:00Z" });
      expect((await update(r)).status).toBe(200);
      await h.admin.query("UPDATE engine_updates SET phase = 'done', state = 'ok', restarted_at = now() WHERE repo_id = $1", [r.who.repoId]);
      await h.admin.query("UPDATE project_setups SET engine_version = '0.4.4' WHERE id = $1", [r.setupId]);
      await h.admin.query("UPDATE machine_jobs SET state = 'expired', ended_at = now() WHERE setup_id = $1", [r.setupId]);
      expect(await card(r)).toEqual({ behind: null, update: null, applies_on_host_start: false });
      expect(await refusal(update(r))).toEqual({ status: 409, code: "not_behind" });
      // a session of the restarted engine is read again
      await session(r, "0.4.4", { at: new Date(Date.now() + 1000).toISOString() });
      expect(await card(r)).toEqual({ behind: null, update: null, applies_on_host_start: false });
    });

    it("only the placed machine's sessions count: a previous machine's newer session is ignored", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      const other = (await h.admin.query<{ runner_id: string }>("SELECT runner_id FROM project_placements WHERE repo_id = $1", [r.repo2])).rows[0]!.runner_id;
      await session(r, "0.3.0", { at: "2026-02-01T00:00:00Z" });
      await session(r, "0.4.4", { at: "2026-02-02T00:00:00Z", runner: other });
      expect(await card(r)).toMatchObject({ behind: { from: "0.3.0", from_source: "session" } });
    });

    // D#587 bug 57b: a merged update the machine's own engine has reported at its target is finished, with no engine session start from the cloud.
    describe("a merged update ends when the machine's engine reports the target [bug 57b]", () => {
      const MERGED = "2026-04-01T00:00:00Z";
      /** An installed repo with an update to 0.4.5 issued and merged at MERGED, and release 0.4.6 published after it. */
      async function merged(releases: Array<[string, Parameters<typeof release>[1]?]> = [["0.4.5", { at: "2026-03-01T00:00:00Z" }]]) {
        await reset(...releases);
        const r = await rig({ version: "0.0.2" });
        expect((await update(r)).status).toBe(200);
        await h.admin.query("UPDATE engine_updates SET phase = 'restart', sub_step = 'pr_merged', state = 'ok', pr = 7, updated_at = $2 WHERE repo_id = $1", [r.who.repoId, MERGED]);
        await h.admin.query("UPDATE machine_jobs SET state = 'expired', ended_at = now() WHERE setup_id = $1", [r.setupId]);
        return r;
      }
      const row = async (r: Rig) => (await h.admin.query<{ phase: string; restarted_at: Date | null }>("SELECT phase, restarted_at FROM engine_updates WHERE repo_id = $1 ORDER BY created_at", [r.who.repoId])).rows;

      it("a session at the target after the merge: the card is done, the next release is offered, and the issuer completes the row and issues it", async () => {
        const r = await merged();
        expect(await card(r)).toMatchObject({ behind: null, update: { phase: "restart" } });
        await session(r, "0.4.5", { at: "2026-04-02T00:00:00Z" });
        await reset(["0.4.5", { at: "2026-03-01T00:00:00Z" }], ["0.4.6", { at: "2026-04-03T00:00:00Z", commit: "9".repeat(40) }]);
        expect(await card(r)).toEqual({ behind: { from: "0.4.5", to: "0.4.6", from_source: "session" }, update: null, applies_on_host_start: false });
        const res = await update(r);
        expect(res.body).toMatchObject({ from_version: "0.4.5", to_version: "0.4.6" });
        const rows = await row(r);
        expect(rows.map((x) => x.phase)).toEqual(["done", "push"]);
        expect(rows[0]!.restarted_at?.toISOString()).toBe("2026-04-02T00:00:00.000Z");
      });

      it("a session older than the target: still under way, nothing offered, the issuer refuses update_live", async () => {
        const r = await merged();
        await session(r, "0.4.4", { at: "2026-04-02T00:00:00Z" });
        expect(await card(r)).toMatchObject({ behind: null, update: { phase: "restart", to_version: "0.4.5" } });
        expect(await refusal(update(r))).toEqual({ status: 409, code: "update_live" });
        expect((await row(r))[0]!.phase).toBe("restart");
      });

      it("no session at all: still under way", async () => {
        const r = await merged();
        expect(await card(r)).toMatchObject({ behind: null, update: { phase: "restart" } });
        expect(await refusal(update(r))).toEqual({ status: 409, code: "update_live" });
      });

      it("versions compare by number, not text: 0.4.10 is at or above 0.4.9, and 0.4.9 is not at 0.4.10", async () => {
        const r = await merged([["0.4.9", { at: "2026-03-01T00:00:00Z" }]]);
        await session(r, "0.4.10", { at: "2026-04-02T00:00:00Z" });
        expect(await card(r)).toMatchObject({ update: null });
        const r2 = await merged([["0.4.10", { at: "2026-03-01T00:00:00Z" }]]);
        await session(r2, "0.4.9", { at: "2026-04-02T00:00:00Z" });
        expect(await card(r2)).toMatchObject({ update: { phase: "restart", to_version: "0.4.10" } });
      });

      it("a session from before the merge, another repo's, another machine's, or a bridge session does not finish it", async () => {
        const r = await merged();
        const other = (await h.admin.query<{ runner_id: string }>("SELECT runner_id FROM project_placements WHERE repo_id = $1", [r.repo2])).rows[0]!.runner_id;
        await session(r, "0.4.5", { at: "2026-03-30T00:00:00Z" });
        await session(r, "0.4.5", { at: "2026-04-02T00:00:00Z", repo: r.repo2 });
        await session(r, "0.4.5", { at: "2026-04-02T00:00:00Z", runner: other });
        await session(r, "0.4.5", { at: "2026-04-02T00:00:00Z", kind: "bridge" });
        expect(await card(r)).toMatchObject({ update: { phase: "restart" } });
        expect(await refusal(update(r))).toEqual({ status: 409, code: "update_live" });
      });

      it("another account's session never completes this account's update", async () => {
        const r = await merged();
        const foreign = await rig({ version: "0.0.2" });
        await session(foreign, "9.9.9", { at: "2026-04-02T00:00:00Z" });
        // even one that names this repo and runner is another account's row, and is not read through this account's tenant
        await h.admin.query("INSERT INTO engine_sessions (account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, created_at) VALUES ($1, $2, $3, $4, '9.9.9', 'engine', $5)", [foreign.who.accountId, foreign.runnerId, foreign.who.repoId, randomUUID(), "2026-04-02T00:00:00Z"]);
        expect(await card(r)).toMatchObject({ update: { phase: "restart" } });
        expect(await refusal(update(r))).toEqual({ status: 409, code: "update_live" });
        expect((await row(r))[0]!.phase).toBe("restart");
      });
    });

    it("a session version that is not a dotted version cannot be stored, so setup's value stays the fallback", async () => {
      await reset(["0.4.4", { at: "2026-03-01T00:00:00Z" }]);
      const r = await rig({ version: "0.0.2" });
      await expect(session(r, "0.3")).rejects.toThrow();
      await expect(session(r, "latest")).rejects.toThrow();
      expect(await card(r)).toMatchObject({ behind: { from: "0.0.2", from_source: "setup" } });
    });
  });

  it("the update card reads tenant-scoped: the same account's second repo is its own, a foreign account (through the RLS-bypassing client) gets nothing, and app_user sees only its own", async () => {
    await reset(["1.2.0"]);
    const a = await rig();
    const b = await rig();
    await update(a);
    await h.admin.query("UPDATE engine_updates SET phase = 'failed', state = 'failed', failure_code = 'job_silent', failure_at = now() WHERE repo_id = $1", [a.who.repoId]);
    // the second repo of the same account has no update of its own: the first repo's failure must not appear on it
    expect(await readEngineUpdateCard(h.admin, a.who.accountId, a.repo2)).toEqual({ behind: { from: "1.0.0", to: "1.2.0", from_source: "setup" }, update: null, applies_on_host_start: false });
    expect(await readEngineUpdateCard(h.admin, a.who.accountId, a.who.repoId)).toMatchObject({ update: { failure_code: "job_silent" } });
    // a foreign account id, or another account's repo, reads nothing
    expect(await readEngineUpdateCard(h.admin, b.who.accountId, a.who.repoId)).toBeNull();
    expect(await readEngineUpdateCard(h.admin, b.who.accountId, a.repo2)).toBeNull();
    expect(await readEngineUpdateCard(h.admin, a.who.accountId, b.who.repoId)).toBeNull();
    // b's own failure does not leak onto a's repo, and a's does not leak onto b's
    await update(b);
    expect(await readEngineUpdateCard(h.admin, b.who.accountId, b.who.repoId)).toMatchObject({ behind: null, update: { phase: "push" } });
    expect(await readEngineUpdateCard(h.admin, a.who.accountId, a.who.repoId)).toMatchObject({ update: { phase: "failed" } });
    // through row security as app_user: own account only
    const seen = (acct: string, user: string, repo: string) => withTenant(h.appPool, acct, user, (c) => readEngineUpdateCard(c, acct, repo));
    expect(await seen(a.who.accountId, a.who.userId, a.who.repoId)).toMatchObject({ update: { phase: "failed" } });
    expect(await seen(b.who.accountId, b.who.userId, a.who.repoId)).toBeNull();
    expect(await seen(a.who.accountId, a.who.userId, b.who.repoId)).toBeNull();
  });

  it("refuses the definer to a runner session, a signed job that is not the newest release's, and another account's setup", async () => {
    await reset(["1.2.0", { commit: "a".repeat(40) }]);
    const r = await rig();
    const other = await rig();
    const call = (accountId: string, userId: string, env: unknown, setupId = r.setupId, repoId = r.who.repoId, runnerSession = false) =>
      withTenant(h.appPool, accountId, userId, async (c) => {
        if (runnerSession) await c.query("SELECT set_config('app.runner_id', $1, true)", [r.runnerId]);
        const iso = (d: number) => new Date(Date.now() + d).toISOString();
        return (await c.query("SELECT o_result FROM engine_update_issue($1, $2, $3, $4, $5::jsonb, $6, $7)", [randomUUID(), (env as { job: { job_id: string } }).job.job_id, repoId, setupId, JSON.stringify(env), iso(-1000), iso(600_000)])).rows[0]?.o_result as string;
      });
    const ghRepoId = Number((await h.admin.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE id = $1", [r.who.repoId])).rows[0]!.gh_repo_id);
    const env = (over: Record<string, unknown> = {}, args: Record<string, unknown> = {}) => ({
      job: { v: 1, job_id: randomUUID(), runner_id: r.runnerId, repo_gh_id: ghRepoId, setup_id: r.setupId, requires_engine: "any", kind: "engine_update", issued_at: "x", expires_at: "y", args: { branch: "fx/engine-update-1.2.0", engine: { version: "1.2.0", commit_sha: "a".repeat(40), tarball_sha256: TAR, tarball_url: `https://codeload.github.com/fulcrumaxe/fulcrumaxe/tar.gz/${"a".repeat(40)}` }, ...args }, ...over },
    });
    await expect(call(r.who.accountId, r.who.userId, env(), r.setupId, r.who.repoId, true)).rejects.toThrow(/refused/);
    await expect(call(r.who.accountId, await addMember(r.who.accountId, "member"), env())).rejects.toThrow(/refused/);
    await expect(call(r.who.accountId, r.who.userId, env({ kind: "project_setup" }))).rejects.toThrow(/not an engine_update job/);
    expect(await call(r.who.accountId, r.who.userId, env({}, { branch: "fx/engine-update-1.9.9" }))).toBe("setup_changed");
    expect(await call(r.who.accountId, r.who.userId, env({}, { engine: { version: "1.2.0", commit_sha: "b".repeat(40), tarball_sha256: TAR, tarball_url: `https://codeload.github.com/fulcrumaxe/fulcrumaxe/tar.gz/${"b".repeat(40)}` } }))).toBe("setup_changed");
    expect(await call(r.who.accountId, r.who.userId, env({ runner_id: other.runnerId }))).toBe("not_placed");
    expect(await call(other.who.accountId, other.who.userId, env(), r.setupId, r.who.repoId)).toBe("not_found");
    expect(await call(r.who.accountId, r.who.userId, env(), r.setupId, r.repo2)).toBe("not_found");
    // the definer holds the release rules on its own, whatever the caller read: a withdrawn or too-new newest release and an installed one that is already current are not behind
    await reset(["1.2.0", { commit: "a".repeat(40), withdrawn: true }]);
    expect(await call(r.who.accountId, r.who.userId, env())).toBe("not_behind");
    await reset(["1.2.0", { commit: "a".repeat(40), minProtocol: 23 }]);
    expect(await call(r.who.accountId, r.who.userId, env())).toBe("not_behind");
    await reset(["1.2.0", { commit: "a".repeat(40) }]);
    await h.admin.query("UPDATE project_setups SET engine_version = '1.2.0' WHERE id = $1", [r.setupId]);
    expect(await call(r.who.accountId, r.who.userId, env())).toBe("not_behind");
    expect(await updates(r.who.accountId)).toEqual([]);
    expect(await updates(other.who.accountId)).toEqual([]);
  });

  describe("the runner's side: the push credential, the pushed commit and the steps", () => {
    let seq = 0;
    const issued = async () => {
      await reset(["1.2.0"]);
      const r = await rig();
      const res = await update(r);
      const jobId = (res.body as { job_id: string }).job_id;
      const taken = await respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
      expect((taken.body as { signed_job?: { job: { job_id: string } } }).signed_job?.job.job_id).toBe(jobId);
      return { r, jobId };
    };
    const progress = (r: Rig, jobId: string, body: Record<string, unknown>, setupId = r.setupId) => respond(() => setupProgressRun(depsFor(), signed(r.key, setupProgressPath(setupId), { job_id: jobId, seq: seq++, ...body }), setupId));
    const token = (r: Rig, jobId: string, setupId = r.setupId) => respond(() => setupPushTokenRun(depsFor(), signed(r.key, setupPushTokenPath(setupId), { job_id: jobId }), setupId));

    it("hands over one credential once the update reported the push step started, then the pushed commit is recorded on the update and the installed setup keeps its own state", async () => {
      const { r, jobId } = await issued();
      expect(await token(r, jobId)).toMatchObject({ status: 409, body: { error: { code: "push_not_started" } } });
      expect((await progress(r, jobId, { sub_step: "push", state: "started" })).status).toBe(200);
      minted.length = 0;
      expect((await token(r, jobId)).status).toBe(200);
      expect(minted).toEqual([r.who.repoId]);
      expect(await token(r, jobId)).toMatchObject({ status: 409, body: { error: { code: "already_issued" } } });
      expect((await progress(r, jobId, { sub_step: "push", state: "ok" })).status).toBe(400);
      expect((await progress(r, jobId, { sub_step: "push", state: "ok", head_sha: PUSHED })).status).toBe(200);
      expect(await progress(r, jobId, { sub_step: "push", state: "ok", head_sha: "a".repeat(40) })).toMatchObject({ status: 409, body: { error: { code: "job_not_active" } } });
      expect(await updates(r.who.accountId)).toMatchObject([{ phase: "push", sub_step: "push", state: "ok", head_sha: PUSHED }]);
      expect(await setupRow(r.setupId)).toMatchObject({ phase: "done", sub_step: null, state: "started", failure_code: null });
      expect(JSON.stringify((await h.admin.query("SELECT t.* FROM engine_updates t")).rows)).not.toContain(TOKEN);
    });

    it("answers a foreign runner, another setup and a job that is no longer current as the install does, and a failed step ends the job and the update and frees the repo", async () => {
      const { r, jobId } = await issued();
      await progress(r, jobId, { sub_step: "push", state: "started" });
      const other = await rig();
      expect((await respond(() => setupPushTokenRun(depsFor(), signed(other.key, setupPushTokenPath(r.setupId), { job_id: jobId }), r.setupId))).status).toBe(404);
      expect((await token(r, jobId, r.setup2)).status).toBe(404);
      expect((await progress(r, randomUUID(), { sub_step: "push", state: "ok", head_sha: PUSHED })).status).toBe(404);
      expect((await progress(r, jobId, { sub_step: "push", state: "failed", failure_code: "push_failed" })).status).toBe(200);
      expect(await updates(r.who.accountId)).toMatchObject([{ phase: "failed", state: "failed", failure_code: "push_failed" }]);
      expect((await jobRow(r.setupId)).state).toBe("failed");
      expect(await token(r, jobId)).toMatchObject({ status: 409, body: { error: { code: "job_not_active" } } });
      expect(await setupRow(r.setupId)).toMatchObject({ phase: "done", state: "started", failure_code: null });
      expect((await update(r)).status).toBe(200);
      expect((await jobRow(r.setupId)).attempt).toBe(2);
      expect(await progress(r, jobId, { sub_step: "push", state: "started" })).toMatchObject({ status: 409 });
    });

    it("ends the job in the transaction that records the head: eleven quiet minutes later the update is still push/ok with its head, the job is done and the machine holds no delivered job", async () => {
      const { r, jobId } = await issued();
      expect((await progress(r, jobId, { sub_step: "push", state: "started" })).status).toBe(200);
      expect((await token(r, jobId)).status).toBe(200);
      expect((await progress(r, jobId, { sub_step: "push", state: "ok", head_sha: PUSHED })).status).toBe(200);
      expect((await jobRow(r.setupId)).state).toBe("done");
      await h.admin.query("UPDATE machine_jobs SET last_progress_at = now() - interval '11 minutes' WHERE id = $1", [jobId]);
      const next = await respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
      expect((next.body as { signed_job?: unknown }).signed_job).toBeUndefined();
      expect(await updates(r.who.accountId)).toMatchObject([{ phase: "push", sub_step: "push", state: "ok", head_sha: PUSHED, failure_code: null }]);
      const job = (await h.admin.query<{ state: string; failure_code: string | null; ended_at: Date | null }>("SELECT state, failure_code, ended_at FROM machine_jobs WHERE id = $1", [jobId])).rows[0]!;
      expect(job).toMatchObject({ state: "done", failure_code: null });
      expect(job.ended_at).not.toBeNull();
      expect((await h.admin.query("SELECT 1 FROM machine_jobs WHERE account_id = $1 AND runner_id = $2 AND state IN ('issued', 'delivered')", [r.who.accountId, r.runnerId])).rows).toEqual([]);
      // a step after the end is not accepted
      expect((await progress(r, jobId, { sub_step: "push", state: "started" })).status).toBe(409);
    });

    it("takes the removal's lock: a removal and an update at once leave no live update on a removed project, and a removed project gets no push grant", async () => {
      await reset(["1.2.0"]);
      const r = await rig();
      const waiting = async () => (await h.admin.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows.length > 0;
      let raced: Promise<{ status: number; code: string }> | undefined;
      const removal = await toResponse(() => removeProjectRoute(depsFor(), as(r), r.who.repoId, { delete_sandbox: false, removal_pr: false }, {
        beforeCommit: async () => {
          raced = refusal(update(r));
          for (let i = 0; i < 100 && !(await waiting()); i++) await new Promise((res) => setTimeout(res, 50));
          expect(await waiting()).toBe(true);
        },
      }));
      expect(removal.status).toBe(200);
      expect(await raced).toEqual({ status: 404, code: "not_found" });
      expect(await updates(r.who.accountId)).toEqual([]);
      expect((await h.admin.query("SELECT 1 FROM machine_jobs WHERE account_id = $1 AND kind = 'engine_update'", [r.who.accountId])).rows).toEqual([]);
      expect(await setupRow(r.setupId)).toMatchObject({ phase: "removed" });

      // the other order: an update that holds the lock first makes the removal wait for its job, and refuse it
      const live = await rig();
      expect((await update(live)).status).toBe(200);
      expect(await toResponse(() => removeProjectRoute(depsFor(), as(live), live.who.repoId, { delete_sandbox: false, removal_pr: false }))).toMatchObject({ status: 409, body: { error: { code: "setup_running" } } });
    });

    it("refuses the push credential and the steps once the setup is no longer installed", async () => {
      const { r, jobId } = await issued();
      expect((await progress(r, jobId, { sub_step: "push", state: "started" })).status).toBe(200);
      await h.admin.query("UPDATE project_setups SET phase = 'removed' WHERE id = $1", [r.setupId]);
      minted.length = 0;
      expect((await token(r, jobId)).status).toBe(404);
      expect(minted).toEqual([]);
      expect((await progress(r, jobId, { sub_step: "push", state: "ok", head_sha: PUSHED })).status).toBe(404);
      expect(await updates(r.who.accountId)).toMatchObject([{ phase: "push", sub_step: "push", state: "started", head_sha: null }]);
    });

    it("lets an expired job fail its update and never the installed setup, and frees the repo for the next one", async () => {
      await reset(["1.2.0"]);
      const r = await rig();
      const past = new Date(Date.now() - 40 * 60_000);
      const res = await update(r, r.who.repoId, as(r), depsFor({ now: () => past }));
      expect(res.status).toBe(200);
      const taken = await respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
      expect((taken.body as { signed_job?: unknown }).signed_job).toBeUndefined();
      expect(await updates(r.who.accountId)).toMatchObject([{ phase: "failed", state: "failed", failure_code: "job_expired" }]);
      expect((await jobRow(r.setupId)).state).toBe("expired");
      expect(await setupRow(r.setupId)).toMatchObject({ phase: "done", state: "started", failure_code: null });
      expect((await update(r)).status).toBe(200);
    });
  });

  describe("the move to the new layout (D#893 NS-C-B3 a)", () => {
    const CAPS = ["project_setup_v1", "engine_migrate_layout_v1"];
    const RECORD = ".autonomous-team/engine-install.json";
    /** acme/widgets on a strict fake GitHub, holding the given install record (none: no record), read through the real port and the fence. */
    function github(record: string | null) {
      const fake = new FakeGithub();
      const repo = fake.addRepo("acme", "widgets");
      if (record !== null) {
        repo.files.push(RECORD);
        repo.contents.set(RECORD, record);
      }
      const port = createRunPullRequestPort({ open: openInstallationKinds(fake), appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
      return { fake, port, repo };
    }
    const layoutRecord = (layout?: unknown) => JSON.stringify({ engine_version: "1.0.0", ...(layout === undefined ? {} : { layout }) });
    const migrate = (r: Rig, port: unknown, repo = r.who.repoId) => updateEngine(depsFor({ setupInstall: port as never }), as(r), repo, { migrateLayout: true });
    const noJobs = async (r: Rig) => expect(await updates(r.who.accountId)).toEqual([]);

    it("issues a signed engine_update job with migrate_layout: true to a machine that lists engine_migrate_layout_v1, for an install the record names layout 1", async () => {
      await reset(["1.2.0", { commit: "9".repeat(40) }]);
      const r = await rig({ caps: CAPS });
      const { fake, port } = github(layoutRecord(1));
      const res = await migrate(r, port);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ from_version: "1.0.0", to_version: "1.2.0", branch: "fx/engine-update-1.2.0" });
      expect(verifyMachineJob((await jobRow(r.setupId)).job, keyring, r.runnerId)).toMatchObject({ kind: "engine_update", args: { branch: "fx/engine-update-1.2.0", migrate_layout: true, engine: { version: "1.2.0", commit_sha: "9".repeat(40) } } });
      expect(fake.calls.map((c) => c.label)).toEqual(["A1 EngineInstallRecord"]);
      expect(fake.denied).toBe(0);
      expect(await updates(r.who.accountId)).toHaveLength(1);
    });

    it("a plain update never carries the argument, and a legacy record without a layout key is layout 1", async () => {
      await reset(["1.2.0"]);
      const r = await rig({ caps: CAPS });
      expect((await update(r)).status).toBe(200);
      expect((verifyMachineJob((await jobRow(r.setupId)).job, keyring, r.runnerId).args as Record<string, unknown>)["migrate_layout"]).toBeUndefined();
      const legacy = await rig({ caps: CAPS });
      expect((await migrate(legacy, github(layoutRecord()).port)).status).toBe(200);
    });

    it("refuses a runner without the capability by name, reads nothing from GitHub, signs nothing, and does not fall back to a plain update", async () => {
      await reset(["1.2.0"]);
      for (const caps of [["project_setup_v1"], undefined]) {
        const r = await rig(caps === undefined ? {} : { caps });
        const { fake, port } = github(layoutRecord(1));
        expect(await refusal(migrate(r, port))).toEqual({ status: 409, code: "capability_missing" });
        expect(fake.calls).toEqual([]);
        await noJobs(r);
        expect((await h.admin.query("SELECT 1 FROM machine_jobs WHERE setup_id = $1", [r.setupId])).rows).toEqual([]);
        // the same machine still takes the plain update the person asks for
        expect((await update(r)).status).toBe(200);
      }
    });

    it("UNKNOWN is never offered: every way the layout cannot be read, and a repository whose name the cloud does not have, is layout_unknown with nothing signed", async () => {
      await reset(["1.2.0"]);
      const unknowns: Array<[string, string | null]> = [["no record", null], ["not JSON", "{"], ["an array", "[]"], ["layout 3", layoutRecord(3)], ["layout as text", layoutRecord("2")], ["oversize", JSON.stringify({ pad: "x".repeat(70_000) })]];
      for (const [name, record] of unknowns) {
        const r = await rig({ caps: CAPS });
        expect(await refusal(migrate(r, github(record).port)), name).toEqual({ status: 409, code: "layout_unknown" });
        await noJobs(r);
      }
      const asked = await rig({ caps: CAPS });
      const dead = github(layoutRecord(1));
      dead.fake.inject = { label: /A1 EngineInstallRecord/, reply: { status: 502, body: {} } };
      expect(await refusal(migrate(asked, dead.port)), "GitHub down").toEqual({ status: 409, code: "layout_unknown" });
      const unnamed = await rig({ caps: CAPS });
      await h.admin.query("UPDATE repos SET gh_owner = NULL WHERE id = $1", [unnamed.who.repoId]);
      expect(await refusal(migrate(unnamed, github(layoutRecord(1)).port)), "no owner").toEqual({ status: 409, code: "layout_unknown" });
      await noJobs(asked);
      await noJobs(unnamed);
    });

    it("MUTATION CHECK: a reader that answers anything but a read layout 1 offers no job, whether it says unknown, layout 2 or throws", async () => {
      await reset(["1.2.0"]);
      for (const [answer, code] of [[null, "layout_unknown"], [2, "layout_current"]] as const) {
        const r = await rig({ caps: CAPS });
        expect(await refusal(migrate(r, { engineLayout: async () => answer })), String(answer)).toEqual({ status: 409, code });
        await noJobs(r);
      }
      const r = await rig({ caps: CAPS });
      await expect(migrate(r, { engineLayout: async () => { throw new Error("boom"); } })).rejects.toThrow("boom");
      await noJobs(r);
      // and with the reader answering layout 1 the same call issues: the refusals above are the reader's answer, nothing else
      expect((await migrate(r, { engineLayout: async () => 1 })).status).toBe(200);
    });

    it("layout 2 is refused as current, an install already on the newest release is not_behind (layout 2 ships only in newer releases), and an unconfigured reader is 503", async () => {
      await reset(["1.2.0"]);
      const current = await rig({ caps: CAPS });
      expect(await refusal(migrate(current, github(layoutRecord(2)).port))).toEqual({ status: 409, code: "layout_current" });
      await reset(["1.0.0"]);
      const newest = await rig({ caps: CAPS });
      const { fake, port } = github(layoutRecord(1));
      expect(await refusal(migrate(newest, port))).toEqual({ status: 409, code: "not_behind" });
      expect(fake.calls).toEqual([]);
      await reset(["1.2.0"]);
      const bare = await rig({ caps: CAPS });
      expect(await refusal(updateEngine(depsFor({ setupInstall: null }), as(bare), bare.who.repoId, { migrateLayout: true }))).toEqual({ status: 503, code: "not_configured" });
      await noJobs(bare);
    });

    it("a second click is the existing update_live 409 with no new marker: two at once issue one job, and the one-live index refuses a writer that skips the check", async () => {
      await reset(["1.2.0"]);
      const r = await rig({ caps: CAPS });
      const { port } = github(layoutRecord(1));
      const both = await Promise.all([refusal(migrate(r, port)), refusal(migrate(r, port))]);
      expect(both.map((x) => x.code).sort()).toEqual(["none", "update_live"]);
      expect(await updates(r.who.accountId)).toHaveLength(1);
      expect(await refusal(migrate(r, port))).toEqual({ status: 409, code: "update_live" });
      // the route's own look is not the only guard: a second live row written around it is refused by the index itself
      await expect(h.admin.query("INSERT INTO engine_updates (account_id, repo_id, setup_id, from_version, to_version, attempt, created_by) VALUES ($1, $2, $3, '1.0.0', '1.3.0', 2, $4)", [r.who.accountId, r.who.repoId, r.setupId, r.who.userId])).rejects.toMatchObject({ code: "23505", constraint: "engine_updates_one_live" });
      expect((await h.admin.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'engine_updates' AND column_name ~ 'migrat|layout'")).rows).toEqual([]);
    });

    describe("what the button reads (part b): GET .../layout", () => {
      const offer = (r: Rig, port: unknown, principal = as(r), repo = r.who.repoId) => readEngineLayoutOffer(depsFor({ setupInstall: port as never }), principal, repo);
      const offered = async (r: Rig, port: unknown) => (await offer(r, port)).body;

      it("says layout 1, layout 2 or unknown for a machine that can run the move, from the one fenced read", async () => {
        await reset(["1.2.0"]);
        const r = await rig({ caps: CAPS });
        const one = github(layoutRecord(1));
        expect(await offered(r, one.port)).toEqual({ layout: 1, capable: true });
        expect(one.fake.calls.map((c) => c.label)).toEqual(["A1 EngineInstallRecord"]);
        expect(one.fake.denied).toBe(0);
        expect(await offered(r, github(layoutRecord(2)).port)).toEqual({ layout: 2, capable: true });
        for (const record of [null, "{", "[]", layoutRecord(3), layoutRecord("2"), JSON.stringify({ pad: "x".repeat(70_000) })]) expect(await offered(r, github(record).port), String(record).slice(0, 12)).toEqual({ layout: null, capable: true });
        expect(await offered(r, { engineLayout: async () => null })).toEqual({ layout: null, capable: true });
        // a reader that throws is not turned into an answer
        await expect(offer(r, { engineLayout: async () => { throw new Error("boom"); } })).rejects.toThrow("boom");
        await noJobs(r); // it only reads
      });

      it("a machine without the capability is answered not capable with no read of the repository, and a repository whose name the cloud lacks is unknown", async () => {
        await reset(["1.2.0"]);
        const r = await rig({ caps: ["project_setup_v1"] });
        const { fake, port } = github(layoutRecord(1));
        expect(await offered(r, port)).toEqual({ layout: null, capable: false });
        expect(fake.calls).toEqual([]);
        const unnamed = await rig({ caps: CAPS });
        await h.admin.query("UPDATE repos SET gh_owner = NULL WHERE id = $1", [unnamed.who.repoId]);
        const asked = github(layoutRecord(1));
        expect(await offered(unnamed, asked.port)).toEqual({ layout: null, capable: true });
        expect(asked.fake.calls).toEqual([]);
      });

      it("is for an owner or admin: a member is 403, a foreign account's repo and a repo with no installed setup are 404, an unconfigured reader is 503, and a bad id is 404", async () => {
        await reset(["1.2.0"]);
        const r = await rig({ caps: CAPS });
        const { fake, port } = github(layoutRecord(1));
        const member = await addMember(r.who.accountId, "member");
        const admin = await addMember(r.who.accountId, "admin");
        expect(await refusal(offer(r, port, as(r, member)))).toEqual({ status: 403, code: "forbidden" });
        expect(fake.calls).toEqual([]);
        expect((await offer(r, port, as(r, admin))).status).toBe(200);
        const other = await rig({ caps: CAPS });
        expect(await refusal(offer(r, port, as(other), r.who.repoId))).toEqual({ status: 404, code: "not_found" });
        await h.admin.query("UPDATE project_setups SET phase = 'plan' WHERE id = $1", [r.setup2]);
        expect(await refusal(offer(r, port, as(r), r.repo2))).toEqual({ status: 404, code: "not_found" });
        expect(await refusal(readEngineLayoutOffer(depsFor({ setupInstall: null }), as(r), r.who.repoId))).toEqual({ status: 503, code: "not_configured" });
        expect(await refusal(offer(r, port, as(r), "not-an-id"))).toEqual({ status: 404, code: "not_found" });
      });
    });

    describe("the button's whole path at the three sizes (part b): one click, one pull request, and nothing merged", () => {
      const BRANCH = "fx/engine-update-1.2.0";
      const BASE = "a".repeat(40);
      const MIGRATION_FILES = [".fulcrumaxe/engine/migration-report.md", ".fulcrumaxe/engine/backend/a.py", "scripts/start.sh"];
      let seq = 1000;
      /** The runner's side of one issued job: claimed, the push reported started and then ok at PUSHED. */
      async function pushed(r: Rig, jobId: string) {
        const taken = await respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
        expect((taken.body as { signed_job?: { job: { job_id: string } } }).signed_job?.job.job_id).toBe(jobId);
        const progress = (body: Record<string, unknown>) => respond(() => setupProgressRun(depsFor(), signed(r.key, setupProgressPath(r.setupId), { job_id: jobId, seq: seq++, ...body }), r.setupId));
        expect((await progress({ sub_step: "push", state: "started" })).status).toBe(200);
        expect((await progress({ sub_step: "push", state: "ok", head_sha: PUSHED })).status).toBe(200);
      }
      const parkOthers = (keep: string) => h.admin.query("UPDATE engine_updates SET phase = 'failed', state = 'failed', failure_code = 'parked', failure_at = now() WHERE phase = 'push' AND sub_step = 'push' AND state = 'ok' AND head_sha IS NOT NULL AND pr IS NULL AND id <> $1", [keep]);

      it("layout 1: one click issues one job, a second is update_live, and the pushed branch becomes exactly one open pull request with the move's title, which stays open for a person", async () => {
        await reset(["1.2.0"]);
        const r = await rig({ caps: CAPS });
        const gh = github(layoutRecord(1));
        gh.fake.pushBranch(gh.repo, BRANCH, { oid: PUSHED, files: MIGRATION_FILES.map((path) => ({ path, changeType: "MODIFIED" })) });
        gh.repo.commits.set(PUSHED, [BASE]);
        const first = await migrate(r, gh.port);
        expect(first.status).toBe(200);
        expect(await refusal(migrate(r, gh.port))).toEqual({ status: 409, code: "update_live" });
        expect(await updates(r.who.accountId)).toHaveLength(1);
        await pushed(r, (first.body as { job_id: string }).job_id);
        const updateId = (await h.admin.query<{ id: string }>("SELECT id FROM engine_updates WHERE account_id = $1", [r.who.accountId])).rows[0]!.id;
        await parkOthers(updateId);
        const claim = await claimEngineUpdate(h.opsPool);
        if (claim === null || claim === "malformed") throw new Error("no claim");
        expect(claim.updateId).toBe(updateId);
        expect(await completeEngineUpdatePr({ pool: h.opsPool, port: gh.port }, claim)).toBe("opened");
        expect(gh.repo.pulls).toHaveLength(1);
        expect(gh.repo.pulls[0]).toMatchObject({ head: BRANCH, base: "main", state: "open", draft: false, title: "Move the engine to the new layout (v1.0.0 to v1.2.0)" });
        expect(gh.fake.denied).toBe(0);
        // the update waits for a person: a pull request number is recorded, the install has not moved, and nothing in the fake merged or closed it
        expect(await updates(r.who.accountId)).toMatchObject([{ phase: "await_merge", failure_code: null }]);
        expect((await h.admin.query<{ engine_version: string }>("SELECT engine_version FROM project_setups WHERE id = $1", [r.setupId])).rows[0]!.engine_version).toBe("1.0.0");
        expect(gh.repo.pulls.filter((pr) => pr.state !== "open")).toEqual([]);
        expect(await claimEngineUpdate(h.opsPool)).toBeNull(); // no second pull request is due
        expect(await refusal(migrate(r, gh.port))).toEqual({ status: 409, code: "update_live" }); // still under way until it is merged or closed
      });

      it("layout 2: no job, no update, no pull request, and the offer says layout 2", async () => {
        await reset(["1.2.0"]);
        const r = await rig({ caps: CAPS });
        const gh = github(layoutRecord(2));
        expect(await refusal(migrate(r, gh.port))).toEqual({ status: 409, code: "layout_current" });
        expect(await readEngineLayoutOffer(depsFor({ setupInstall: gh.port as never }), as(r), r.who.repoId).then((x) => x.body)).toEqual({ layout: 2, capable: true });
        await noJobs(r);
        expect((await h.admin.query("SELECT 1 FROM machine_jobs WHERE setup_id = $1", [r.setupId])).rows).toEqual([]);
        expect(gh.repo.pulls).toEqual([]);
      });

      it("unknown: no job, no update, no pull request, and the offer says unknown", async () => {
        await reset(["1.2.0"]);
        const r = await rig({ caps: CAPS });
        const gh = github(null);
        expect(await refusal(migrate(r, gh.port))).toEqual({ status: 409, code: "layout_unknown" });
        expect(await readEngineLayoutOffer(depsFor({ setupInstall: gh.port as never }), as(r), r.who.repoId).then((x) => x.body)).toEqual({ layout: null, capable: true });
        await noJobs(r);
        expect((await h.admin.query("SELECT 1 FROM machine_jobs WHERE setup_id = $1", [r.setupId])).rows).toEqual([]);
        expect(gh.repo.pulls).toEqual([]);
      });
    });
  });
});

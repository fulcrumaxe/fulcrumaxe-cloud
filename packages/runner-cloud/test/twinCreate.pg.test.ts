import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GITHUB_IDENTITY_PATH, MACHINE_JOB_CLAIM_PATH, MachineJobClaimReply, signMachineJob, twinCreateProgressPath, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import {
  HELLO_PATH, RunnerHttpError, RunPullRequestError, TWIN_CREATE_FAILURE_WORDS, githubIdentityReportRun, issueTwinCreate, machineJobClaimRun, readTwinCreate, runnerHello, twinCreateProgressRun,
  type RunnerCloudDeps, type RunPullRequestPort,
} from "../src/index.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

const TIP = "c".repeat(40);
const HEAD = "d".repeat(40);

/**
 * [pg] D#845 (migration 1215): the private twin made on the person's own machine, from the cloud's side: the issue (every refusal before anything is signed), the read the page shows, and the ingest of the machine's reports
 * through the real signed HTTP path, the real definers and the real `twin_record`. GitHub is a fake that enforces what the real port does for these calls (a name it does not know is a 404). The machine's `gh` is not here at all:
 * its reports are written by the test in the shape the protocol allows.
 */
describe("twin create [pg]", () => {
  let h: Harness;
  const jobKeys = generateKeyPairSync("ed25519");
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  /** What the App reads, per test: the default-branch tip of each repository (undefined: GitHub says 404; null: no commit), whether GitHub answers at all, and what it says about the private repository's visibility. */
  const world: { heads: Record<string, string | null>; down: boolean; visibility: "private" | "public" | "unknown" } = { heads: {}, down: false, visibility: "private" };
  beforeEach(() => {
    world.heads = { "acme/widgets": TIP, "acme/widgets-private": HEAD };
    world.down = false;
    world.visibility = "private";
  });
  const github = (heads: Record<string, string | null>): RunPullRequestPort =>
    ({
      defaultBranch: async () => "main",
      branchState: async ({ repo, branch }: { repo: { owner: string; name: string }; branch: string }) => {
        if (world.down) throw new RunPullRequestError("unavailable", 503);
        const head = heads[`${repo.owner}/${repo.name}`];
        if (head === undefined) throw new RunPullRequestError("unavailable", 404);
        return { exists: head !== null, headOid: head, aheadBy: 0, defaultBranch: branch };
      },
    }) as unknown as RunPullRequestPort;
  const depsFor = (over: Partial<RunnerCloudDeps> = {}): RunnerCloudDeps =>
    h.deps({ pullRequests: github(world.heads), repoVisibility: async () => world.visibility, engineCommandSigner: async () => ({ keyId: "k1", signMachineJob: (job: MachineJob) => signMachineJob(job, "k1", jobKeys.privateKey) }) as never, ...over });

  interface Rig { who: SeedRefs; key: TestKey; /** registered by `admin` */ runnerId: string; admin: string; member: string; publicGh: number }
  async function addUser(accountId: string, role: string): Promise<string> {
    const id = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [id, `${id}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)", [accountId, id, role]);
    return id;
  }
  /** An account with a named public repo, and a machine that listed `twin_v1` and said it is signed in to GitHub as `login` (id 4242). */
  async function rig(o: { caps?: string[]; login?: string | null } = {}): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const publicGh = Number((await h.admin.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE id = $1", [who.repoId])).rows[0]!.gh_repo_id);
    const adminUser = await addUser(who.accountId, "admin");
    const { key, runnerId } = await machine(who, adminUser, o);
    return { who, key, runnerId, admin: adminUser, member: await addUser(who.accountId, "member"), publicGh };
  }
  /** A machine `registeredBy` registered that listed `twin_v1` and said it is signed in to GitHub as `login` (id 4242). */
  async function machine(who: SeedRefs, registeredBy: string, o: { caps?: string[]; login?: string | null } = {}): Promise<{ key: TestKey; runnerId: string }> {
    const key = newKey();
    const runnerId = await registerKey(h.admin, who.accountId, registeredBy, key);
    const hello = await respond(() =>
      runnerHello(h.deps(), signed(key, HELLO_PATH, { protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: "host_sandbox", capabilities: o.caps ?? ["project_setup_v1", "twin_v1"], facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: "os_sandbox" } })),
    );
    expect(hello.status).toBe(200);
    if (o.login !== null) {
      const id = await respond(() => githubIdentityReportRun(h.deps(), signed(key, GITHUB_IDENTITY_PATH, { state: "ok", github_user_id: 4242, github_login: o.login ?? "acme", scopes: ["repo"] })));
      expect(id.status).toBe(200);
    }
    return { key, runnerId };
  }
  const body = (r: Rig, over: Partial<{ runner_id: string; owner: string; name: string }> = {}) => ({ runner_id: r.runnerId, owner: "acme", name: "widgets-private", ...over });
  const principal = (r: Rig, userId = r.admin) => ({ accountId: r.who.accountId, userId });
  const issue = (r: Rig, over: Partial<{ runner_id: string; owner: string; name: string }> = {}, o: { as?: string; deps?: RunnerCloudDeps } = {}) =>
    issueTwinCreate(o.deps ?? depsFor(), principal(r, o.as), r.who.repoId, body(r, over));
  const read = (r: Rig, owner?: string, as?: string) => readTwinCreate(depsFor(), principal(r, as), r.who.repoId, owner);
  const refusal = async (run: () => Promise<unknown>): Promise<[number, string] | null> => {
    try {
      await run();
      return null;
    } catch (error) {
      if (error instanceof RunnerHttpError) return [error.status, error.code];
      throw error;
    }
  };
  const jobs = async (r: Rig) => (await h.admin.query<{ id: string; kind: string; state: string; repo_id: string }>("SELECT id, kind, state, repo_id FROM machine_jobs WHERE account_id = $1 ORDER BY issued_at", [r.who.accountId])).rows;
  const requests = async (r: Rig) => (await h.admin.query("SELECT * FROM twin_create_requests WHERE account_id = $1", [r.who.accountId])).rows;
  const twins = async (r: Rig) => (await h.admin.query("SELECT state, private_repo_id, private_gh_repo_id::text, private_name, created_by, published_private_sha, synced_public_sha, failure_code FROM repo_twins WHERE account_id = $1", [r.who.accountId])).rows;
  /** Issues, and has the machine take the job (the claim is the real one). */
  async function started(r: Rig): Promise<{ job: string; request: string }> {
    const { job_id, request_id } = await issue(r);
    const taken = await respond(() => machineJobClaimRun(h.deps(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
    expect(taken.status).toBe(200);
    expect(MachineJobClaimReply.parse(taken.body)).toHaveProperty("signed_job");
    return { job: job_id, request: request_id };
  }
  const seqs = new Map<string, number>();
  const report = (r: Rig, job: string, b: Record<string, unknown>, o: { seq?: number } = {}) => {
    const seq = o.seq ?? seqs.get(job) ?? 0;
    seqs.set(job, seq + 1);
    return respond(() => twinCreateProgressRun(depsFor(), signed(r.key, twinCreateProgressPath(job), { seq, ...b }), job));
  };
  /** The four steps, up to and including the push. */
  async function reportedToPush(r: Rig, job: string, ghId: number): Promise<void> {
    for (const b of [{ step: "gh_check", state: "ok" }, { step: "clone", state: "ok" }, { step: "create", state: "ok", repo_created: true, private_gh_id: ghId }, { step: "push", state: "ok", repo_created: true, head_sha: HEAD }]) expect((await report(r, job, b)).status).toBe(200);
  }
  /** The App's own row for the new repository, as the repo sync writes it once the App can see it. */
  const appSees = (r: Rig, ghId: number, name = "widgets-private") => h.admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', $5) RETURNING id", [randomUUID(), r.who.accountId, r.who.installationId, ghId, name]);
  /** The repo sync's step that connects a waiting twin (it runs in the sync's own tenant transaction). */
  const syncConnects = (r: Rig) => withTenant(h.deps().appUserPool, r.who.accountId, async (c) => Number((await c.query<{ n: number }>("SELECT twin_connect_seen() AS n")).rows[0]!.n));
  const done = (r: Rig, job: string) => report(r, job, { step: "done", state: "ok", repo_created: true });

  describe("the issue", () => {
    it("signs one twin_create job for the chosen machine, records the request, and the read says it is waiting", async () => {
      const r = await rig();
      const { request_id, job_id } = await issue(r);
      expect(await jobs(r)).toEqual([{ id: job_id, kind: "twin_create", state: "issued", repo_id: r.who.repoId }]);
      const [row] = await requests(r);
      expect(row).toMatchObject({ id: request_id, job_id, state: "issued", runner_id: r.runnerId, gh_login: "acme", target_owner: "acme", target_name: "widgets-private", requested_by: r.admin });
      const got = await read(r);
      expect(got.request).toMatchObject({ phase: "waiting", step: null, target: { owner: "acme", name: "widgets-private" }, github_account: { login: "acme", id: 4242 }, failure_code: null, repo_created: false, twin_id: null });
      expect(got.machines.map((m) => [m.runner_id, m.fits])).toEqual([[r.runnerId, "login"]]);
    });

    it("every refusal has its status and code, and nothing is signed or written for any of them", async () => {
      const r = await rig();
      const offline = await rig();
      await h.admin.query("UPDATE runners SET last_seen_at = now() - interval '2 hours' WHERE id = $1", [offline.runnerId]);
      const old = await rig({ caps: ["project_setup_v1"] });
      const signedOut = await rig({ login: null });
      const other = await rig({ login: "someone-else" });
      const cases: Array<[string, () => Promise<unknown>, [number, string]]> = [
        ["a member", () => issue(r, {}, { as: r.member }), [403, "forbidden"]],
        ["a stranger's repo", () => issueTwinCreate(depsFor(), principal(r), other.who.repoId, body(r)), [404, "not_found"]],
        ["no such machine", () => issue(r, { runner_id: randomUUID() }), [404, "runner_not_found"]],
        ["another account's machine", () => issue(r, { runner_id: other.runnerId }), [404, "runner_not_found"]],
        ["a machine not heard from", () => issue(offline, {}), [409, "runner_offline"]],
        ["a runner without the capability", () => issue(old, {}), [409, "runner_cannot_create"]],
        ["a machine not signed in to GitHub", () => issue(signedOut, {}), [409, "github_account_unknown"]],
        ["a GitHub account that is not the owner", () => issue(other, { owner: "elsewhere" }), [409, "github_account_mismatch"]],
        ["a name GitHub refuses", () => issue(r, { name: "a b" }), [422, "validation_failed"]],
        ["an owner GitHub refuses", () => issue(r, { owner: "-x" }), [422, "validation_failed"]],
        ["the public repository itself", () => issue(r, { name: "Widgets" }), [422, "validation_failed"]],
        ["no signer", () => issue(r, {}, { deps: depsFor({ engineCommandSigner: async () => null }) }), [503, "not_configured"]],
        ["GitHub down", () => issue(r, {}, { deps: depsFor({ pullRequests: github({}) }) }), [503, "github_unavailable"]],
        ["a repository with no commit", () => issue(r, {}, { deps: depsFor({ pullRequests: github({ "acme/widgets": null }) }) }), [409, "default_branch_empty"]],
      ];
      for (const [label, run, expected] of cases) expect(await refusal(run), label).toEqual(expected);
      for (const x of [r, offline, old, signedOut, other]) {
        expect(await jobs(x)).toEqual([]);
        expect(await requests(x)).toEqual([]);
      }
    });

    it("a member is refused at this layer, even on a machine of their own, and nothing is signed, written or hinted; reading is refused too", async () => {
      const r = await rig();
      const own = await machine(r.who, r.member);
      for (const runner_id of [own.runnerId, r.runnerId]) expect(await refusal(() => issue(r, { runner_id }, { as: r.member })), runner_id).toEqual([403, "forbidden"]);
      expect(await refusal(() => read(r, undefined, r.member))).toEqual([403, "forbidden"]);
      expect(await jobs(r)).toEqual([]);
      expect(await requests(r)).toEqual([]);
    });

    it("ruling 6: only the requester's own machine. Another member's is 403 runner_not_yours in the check, is missing from the machines list, and is refused by the definer too", async () => {
      const r = await rig();
      const ownerMachine = await machine(r.who, r.who.userId);
      expect(await refusal(() => issue(r, { runner_id: ownerMachine.runnerId }))).toEqual([403, "runner_not_yours"]);
      expect(await refusal(() => issue(r, { runner_id: r.runnerId }, { as: r.who.userId }))).toEqual([403, "runner_not_yours"]);
      expect((await read(r)).machines.map((m) => m.runner_id)).toEqual([r.runnerId]);
      expect((await read(r, undefined, r.who.userId)).machines.map((m) => m.runner_id)).toEqual([ownerMachine.runnerId]);
      expect(await jobs(r)).toEqual([]);
      expect(await requests(r)).toEqual([]);
    });

    it("ruling 6: a machine another member registered is the requester's own when it reports the GitHub account the requester linked (the list shows it, the issue takes it)", async () => {
      const r = await rig();
      const theirs = await machine(r.who, r.who.userId);
      await h.admin.query("UPDATE users SET github_user_id = 4242 WHERE id = $1", [r.admin]);
      expect((await read(r)).machines.map((m) => m.runner_id).sort()).toEqual([r.runnerId, theirs.runnerId].sort());
      const got = await issue(r, { runner_id: theirs.runnerId });
      expect((await requests(r))[0]).toMatchObject({ id: got.request_id, runner_id: theirs.runnerId, requested_by: r.admin });
      await h.admin.query("UPDATE users SET github_user_id = NULL WHERE id = $1", [r.admin]);
    });

    it("a repository with a pairing or a live twin is refused, and a second create while one is live is refused", async () => {
      const paired = await rig();
      await h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/x', ARRAY['p/**'])", [paired.who.repoId, paired.who.accountId]);
      expect(await refusal(() => issue(paired))).toEqual([409, "pairing_exists"]);
      const twinned = await rig();
      await h.admin.query("INSERT INTO repo_twins (id, account_id, public_repo_id, private_name, private_gh_repo_id, created_by, state) VALUES ($1, $2, $3, 'p', 77, $4, 'ready')", [randomUUID(), twinned.who.accountId, twinned.who.repoId, twinned.who.userId]);
      expect(await refusal(() => issue(twinned))).toEqual([409, "twin_exists"]);
      const busy = await rig();
      await issue(busy);
      expect(await refusal(() => issue(busy))).toEqual([409, "twin_create_live"]);
      expect(await jobs(busy)).toHaveLength(1);
    });

    it("an owner the account already uses is offered to a machine signed in as someone else, and one it does not use is not", async () => {
      const r = await rig({ login: "someone-else" });
      expect((await read(r, "acme")).machines.map((m) => m.fits)).toEqual(["org"]);
      expect((await read(r, "elsewhere")).machines).toEqual([]);
      expect(await refusal(() => read(r, "-bad"))).toEqual([422, "validation_failed"]);
      expect(await refusal(() => read(r, undefined, r.member))).toEqual([403, "forbidden"]);
      expect((await issue(r)).job_id).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe("the reports", () => {
    it("each step moves the request on, and the read shows working with the step", async () => {
      const r = await rig();
      const { job, request } = await started(r);
      expect((await report(r, job, { step: "gh_check", state: "started" })).status).toBe(200);
      expect((await read(r)).request).toMatchObject({ id: request, phase: "working", step: "gh_check" });
      for (const b of [{ step: "gh_check", state: "ok" }, { step: "clone", state: "started" }, { step: "clone", state: "ok" }, { step: "create", state: "started" }]) expect((await report(r, job, b)).status).toBe(200);
      expect((await read(r)).request).toMatchObject({ phase: "working", step: "create", repo_created: false });
      expect((await requests(r))[0]).toMatchObject({ state: "working" });
    });

    it("ruling 5, end to end: done with the repository visible, private and at the pushed commit records the twin for the person who asked with its starting point, and the twin itself is ready (never seeded)", async () => {
      const r = await rig();
      const { job } = await started(r);
      await appSees(r, 9100);
      await reportedToPush(r, job, 9100);
      expect((await done(r, job)).status).toBe(200);
      expect(await twins(r)).toMatchObject([{ state: "ready", private_gh_repo_id: "9100", private_name: "widgets-private", created_by: r.admin, published_private_sha: HEAD, synced_public_sha: HEAD, failure_code: null }]);
      const [req] = await requests(r);
      expect(req).toMatchObject({ state: "created", record_result: "ok", private_gh_id: "9100", head_sha: HEAD, private_full_name: "acme/widgets-private" });
      expect((await read(r)).request).toMatchObject({ phase: "done", repo_created: true, private_full_name: "acme/widgets-private", record_result: "ok" });
      expect((await jobs(r))[0]!.state).toBe("done");
      expect((await jobs(r)).filter((j) => j.kind === "twin_seed")).toEqual([]);
    });

    it("ruling 5: until the App reads the repository's tip the twin is only recorded (the read says waiting, never done), and the person's next read makes it ready once GitHub answers", async () => {
      const r = await rig();
      const { job } = await started(r);
      await appSees(r, 9150);
      await reportedToPush(r, job, 9150);
      world.down = true;
      expect((await done(r, job)).status).toBe(200);
      expect(await twins(r)).toMatchObject([{ state: "seeding", published_private_sha: null, synced_public_sha: null }]);
      expect((await read(r)).request).toMatchObject({ phase: "waiting", record_result: "ok" });
      world.down = false;
      expect((await read(r)).request).toMatchObject({ phase: "done" });
      expect(await twins(r)).toMatchObject([{ state: "ready", published_private_sha: HEAD }]);
    });

    it("ruling 5: a tip that is not the pushed commit (or no commit at all) fails the twin and the read says so; the repository is never made ready", async () => {
      for (const [tip, code, phaseCode] of [["e".repeat(40), "twin_head_moved", "head_moved"], [null, "push_failed", "push_failed"]] as const) {
        const r = await rig();
        const { job } = await started(r);
        await appSees(r, 9160);
        await reportedToPush(r, job, 9160);
        world.heads["acme/widgets-private"] = tip;
        expect((await done(r, job)).status).toBe(200);
        expect(await twins(r)).toMatchObject([{ state: "failed", failure_code: code }]);
        expect((await read(r)).request).toMatchObject({ phase: "failed", failure_code: phaseCode });
      }
    });

    it("repo_created is not ownership: a repository that already existed (the machine's probe said so, reported with repo_created true) with commits of its own is never made ready, and a pre-existing one under another name is never attached", async () => {
      const r = await rig();
      const { job } = await started(r);
      await appSees(r, 9180);
      await reportedToPush(r, job, 9180);
      world.heads["acme/widgets-private"] = "f".repeat(40); // somebody's own history, not the commit the machine reports pushing
      expect((await done(r, job)).status).toBe(200);
      expect((await requests(r))[0]).toMatchObject({ repo_created: true, record_result: "ok" });
      expect(await twins(r)).toMatchObject([{ state: "failed", failure_code: "twin_head_moved" }]);
      expect((await read(r)).request).toMatchObject({ phase: "failed", failure_code: "head_moved", repo_created: true });
      const other = await rig();
      const o = await started(other);
      await appSees(other, 9181, "somebody-elses-existing-repo");
      await reportedToPush(other, o.job, 9181);
      expect((await done(other, o.job)).status).toBe(200);
      expect(await twins(other)).toEqual([]);
      expect((await read(other)).request).toMatchObject({ phase: "not_recorded", record_result: "refused", repo_created: true });
    });

    it("ruling 5: a repository the App reads as public is never attached (refused, no twin); an unreadable visibility waits as needs_install", async () => {
      const pub = await rig();
      const a = await started(pub);
      await appSees(pub, 9170);
      await reportedToPush(pub, a.job, 9170);
      world.visibility = "public";
      expect((await done(pub, a.job)).status).toBe(200);
      expect(await twins(pub)).toEqual([]);
      expect((await read(pub)).request).toMatchObject({ phase: "not_recorded", record_result: "refused", repo_created: true });
      const unknown = await rig();
      const b = await started(unknown);
      await appSees(unknown, 9171);
      await reportedToPush(unknown, b.job, 9171);
      world.visibility = "unknown";
      expect((await done(unknown, b.job)).status).toBe(200);
      expect(await twins(unknown)).toMatchObject([{ state: "not_connected", private_repo_id: null }]);
      expect((await read(unknown)).request).toMatchObject({ phase: "needs_install" });
    });

    it("done with the repository not yet visible records the twin as not_connected and reads needs_install", async () => {
      const r = await rig();
      const { job } = await started(r);
      await reportedToPush(r, job, 9200);
      expect((await report(r, job, { step: "done", state: "ok", repo_created: true })).status).toBe(200);
      expect(await twins(r)).toMatchObject([{ state: "not_connected", private_repo_id: null, private_gh_repo_id: "9200", published_private_sha: null, synced_public_sha: null }]);
      expect((await read(r)).request).toMatchObject({ phase: "needs_install", record_result: "ok", repo_created: true });
    });

    it("ruling 7: a report naming the id of ANOTHER installed repository of the account attaches nothing, now or after a sync, and the person is told it was not recorded", async () => {
      const r = await rig();
      const { job } = await started(r);
      // the account's other private repository, which the App sees under its own name, carries the id the (forged or mistaken) report names
      await appSees(r, 9300, "payroll-secrets");
      world.heads["acme/payroll-secrets"] = HEAD;
      await reportedToPush(r, job, 9300);
      expect((await done(r, job)).status).toBe(200);
      expect(await twins(r)).toEqual([]);
      expect((await requests(r))[0]).toMatchObject({ state: "created", record_result: "refused", private_gh_id: "9300" });
      expect(await syncConnects(r)).toBe(0);
      expect(await twins(r)).toEqual([]);
      expect((await read(r)).request).toMatchObject({ phase: "not_recorded", record_result: "refused", private_full_name: "acme/widgets-private" });
    });

    it("ruling 7: a twin waiting for the App connects only to the repository with the asked owner and name, whatever else carries the id, and is then made ready by the check", async () => {
      const r = await rig();
      const { job } = await started(r);
      await reportedToPush(r, job, 9400);
      expect((await done(r, job)).status).toBe(200);
      const other = (await appSees(r, 9400, "payroll-secrets")).rows[0]!.id as string;
      expect(await syncConnects(r)).toBe(0);
      expect(await twins(r)).toMatchObject([{ state: "not_connected", private_repo_id: null }]);
      expect((await read(r)).request).toMatchObject({ phase: "needs_install" });
      await h.admin.query("UPDATE repos SET gh_name = 'Widgets-Private' WHERE id = $1", [other]);
      world.heads["acme/Widgets-Private"] = HEAD;
      expect(await syncConnects(r)).toBe(1);
      expect(await twins(r)).toMatchObject([{ state: "seeding", private_repo_id: other }]);
      // the person's read runs the check, as the sweep's seed step does: the twin is ready at the commit the machine pushed
      expect((await read(r)).request).toMatchObject({ phase: "done" });
      expect(await twins(r)).toMatchObject([{ state: "ready", published_private_sha: HEAD, synced_public_sha: HEAD }]);
    });

    it("each failure code ends the request with its own sentence, and a failure after the create says the repository is there", async () => {
      const codes = ["gh_missing", "gh_untrusted", "gh_failed", "not_signed_in", "owner_mismatch", "no_org_permission", "name_taken", "create_failed", "clone_failed", "head_moved", "too_large", "push_failed", "kind_unsupported"] as const;
      for (const code of codes) {
        const r = await rig();
        const { job } = await started(r);
        const step = code === "push_failed" ? "push" : code === "clone_failed" || code === "head_moved" || code === "too_large" ? "clone" : "gh_check";
        expect((await report(r, job, { step, state: "failed", failure_code: code })).status, code).toBe(200);
        const got = (await read(r)).request!;
        expect(got, code).toMatchObject({ phase: "failed", failure_code: code, failure_message: TWIN_CREATE_FAILURE_WORDS[code], repo_created: false });
        expect(got.failure_message!.length).toBeGreaterThan(10);
        expect(await twins(r)).toEqual([]);
        expect((await report(r, job, { step: "done", state: "ok" })).status, code).toBe(409);
      }
      const r = await rig();
      const { job } = await started(r);
      for (const b of [{ step: "gh_check", state: "ok" }, { step: "clone", state: "ok" }, { step: "create", state: "ok", repo_created: true, private_gh_id: 9300 }]) await report(r, job, b);
      await report(r, job, { step: "push", state: "failed", failure_code: "push_failed", repo_created: true });
      expect((await read(r)).request).toMatchObject({ phase: "failed", failure_code: "push_failed", repo_created: true });
      expect(await twins(r)).toEqual([]);
    });

    it("a requester who lost the role before the report gets the repository kept and a not_recorded phase; an existing twin does the same", async () => {
      // the machine is the owner's, used by the admin through the GitHub account they linked, so the admin can lose the role without the machine's own registrant doing so
      const base = await rig();
      const theirs = await machine(base.who, base.who.userId);
      await h.admin.query("UPDATE users SET github_user_id = 4242 WHERE id = $1", [base.admin]);
      const left: Rig = { ...base, key: theirs.key, runnerId: theirs.runnerId };
      const { job } = await started(left);
      await reportedToPush(left, job, 9400);
      await h.admin.query("UPDATE account_members SET role = 'member' WHERE user_id = $1", [left.admin]);
      await h.admin.query("UPDATE users SET github_user_id = NULL WHERE id = $1", [left.admin]);
      expect((await report(left, job, { step: "done", state: "ok", repo_created: true })).status).toBe(200);
      expect(await twins(left)).toEqual([]);
      expect((await read(left, undefined, left.who.userId)).request).toMatchObject({ phase: "not_recorded", record_result: "refused", repo_created: true, private_full_name: "acme/widgets-private" });
      const dup = await rig();
      const second = await started(dup);
      await reportedToPush(dup, second.job, 9500);
      await h.admin.query("INSERT INTO repo_twins (id, account_id, public_repo_id, private_name, private_gh_repo_id, created_by, state) VALUES ($1, $2, $3, 'p', 78, $4, 'ready')", [randomUUID(), dup.who.accountId, dup.who.repoId, dup.who.userId]);
      expect((await report(dup, second.job, { step: "done", state: "ok", repo_created: true })).status).toBe(200);
      expect((await read(dup)).request).toMatchObject({ phase: "not_recorded", record_result: "twin_exists" });
    });

    it("a request that went quiet past its job's life reads failed with job_expired (nobody took it), and a new create is allowed after it", async () => {
      const r = await rig();
      // issued a day and a half ago: its signed life (the same constant the issue uses) is over, and nobody took it
      const first = await issue(r, {}, { deps: depsFor({ now: () => new Date(Date.now() - 36 * 3600_000) }) });
      const got = (await read(r)).request!;
      expect(got).toMatchObject({ id: first.request_id, phase: "failed", failure_code: "job_expired", failure_message: TWIN_CREATE_FAILURE_WORDS.job_expired });
      expect((await jobs(r)).map((j) => [j.id, j.state])).toEqual([[first.job_id, "expired"]]);
      const second = await issue(r);
      expect(second.job_id).not.toBe(first.job_id);
      expect((await jobs(r)).map((j) => [j.id, j.state])).toEqual([[first.job_id, "expired"], [second.job_id, "issued"]]);
      expect((await read(r)).request).toMatchObject({ id: second.request_id, phase: "waiting" });
    });

    it("a machine that went quiet mid-job reads failed with job_silent, and one that ran past its three hours reads failed with job_overran; each lets a new create start", async () => {
      const quiet = await rig();
      const q = await started(quiet);
      expect((await report(quiet, q.job, { step: "gh_check", state: "started" })).status).toBe(200);
      await h.admin.query("UPDATE machine_jobs SET last_progress_at = now() - interval '11 minutes' WHERE id = $1", [q.job]);
      expect((await read(quiet)).request).toMatchObject({ id: q.request, phase: "failed", failure_code: "job_silent", failure_message: TWIN_CREATE_FAILURE_WORDS.job_silent });
      expect((await jobs(quiet))[0]).toMatchObject({ state: "expired" });
      expect((await issue(quiet)).job_id).not.toBe(q.job);
      const slow = await rig();
      const s = await started(slow);
      expect((await report(slow, s.job, { step: "gh_check", state: "started" })).status).toBe(200);
      await h.admin.query("UPDATE machine_jobs SET delivered_at = now() - interval '4 hours', last_progress_at = now() WHERE id = $1", [s.job]);
      expect((await read(slow)).request).toMatchObject({ id: s.request, phase: "failed", failure_code: "job_overran", failure_message: TWIN_CREATE_FAILURE_WORDS.job_overran });
      expect((await report(slow, s.job, { step: "clone", state: "started" })).status).toBe(409);
      expect((await issue(slow)).job_id).not.toBe(s.job);
    });

    it("the HTTP edge: an unknown job is 404, a sequence that does not rise is 409, a body outside the protocol is 400, another runner's job is 404", async () => {
      const r = await rig();
      const other = await rig();
      const { job } = await started(r);
      expect((await report(r, randomUUID(), { step: "gh_check", state: "started" }, { seq: 0 })).status).toBe(404);
      expect((await report(other, job, { step: "gh_check", state: "started" }, { seq: 0 })).status).toBe(404);
      expect((await report(r, job, { step: "gh_check", state: "started" }, { seq: 0 })).status).toBe(200);
      expect((await report(r, job, { step: "gh_check", state: "ok" }, { seq: 0 })).status).toBe(409);
      expect((await report(r, job, { step: "gh_check", state: "failed" }, { seq: 5 })).status).toBe(400);
      expect((await report(r, job, { step: "clone", state: "started", private_gh_id: 5 }, { seq: 6 })).status).toBe(400);
      expect((await report(r, job, { step: "create", state: "ok", repo_created: true, private_gh_id: 9600 }, { seq: 7 })).status).toBe(200);
      expect((await report(r, job, { step: "gh_check", state: "ok" }, { seq: 8 })).status).toBe(400);
    });
  });
});

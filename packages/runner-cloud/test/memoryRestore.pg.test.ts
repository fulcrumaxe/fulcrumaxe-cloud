import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MACHINE_JOB_CLAIM_PATH, signMachineJob, verifyMachineJob, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { runnerWorkKeyFor, setPendingHooks } from "@fx/core/src/pendingWork.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { HELLO_PATH, issueMemoryRestore, machineJobClaimRun, restoreMemories, runnerHello, type RunnerCloudDeps } from "../src/index.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] D#601 memory sync: POST /api/v1/memory/repos/:id/restore. One `memory_restore` machine job through the real issuer, signer, claim route and wake: the capability gate (an older runner is refused now, by name),
 * the owner or admin gate, tenant scoping (another account's repository and a repository that is not placed), no second job while one waits, and that the runner is woken by push, once.
 */
describe("memory restore issuer [pg]", () => {
  let h: Harness;
  const jobKeys = generateKeyPairSync("ed25519");
  const keyring = { "job-key-1": jobKeys.publicKey };
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const depsFor = (over: Partial<RunnerCloudDeps> = {}): RunnerCloudDeps =>
    h.deps({ engineCommandSigner: async () => ({ keyId: "job-key-1", signMachineJob: (job: MachineJob) => signMachineJob(job, "job-key-1", jobKeys.privateKey) }) as never, ...over });
  interface Rig { who: SeedRefs; key: TestKey; runnerId: string; admin: string; member: string }
  async function addMember(accountId: string, role: "admin" | "member"): Promise<string> {
    const userId = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)", [accountId, userId, role]);
    return userId;
  }
  async function rig(o: { caps?: string[]; protocol?: number; place?: boolean } = {}): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const key = newKey();
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, key);
    const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, {
      protocol_version: o.protocol ?? 30, binary_version: "0.5.0", model_auth_present: true, isolation: "host_sandbox",
      capabilities: o.caps ?? ["mem_sync_v1", "mem_restore_v1"], facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: "os_sandbox" },
    })));
    expect(hello.status).toBe(200);
    if (o.place !== false) await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    return { who, key, runnerId, admin: await addMember(who.accountId, "admin"), member: await addMember(who.accountId, "member") };
  }
  const as = (r: Rig, who: "owner" | "admin" | "member" = "owner") => ({ accountId: r.who.accountId, userId: who === "owner" ? r.who.userId : who === "admin" ? r.admin : r.member });
  const refusal = async (p: Promise<unknown>) => p.then(() => ({ status: 0, code: "none" }), (e: { status: number; code: string }) => ({ status: e.status, code: e.code }));
  const jobs = async (accountId: string) => (await h.admin.query<{ id: string; state: string; repo_id: string; runner_id: string; job: { job: MachineJob } }>("SELECT id, state, repo_id, runner_id, job FROM machine_jobs WHERE account_id = $1 AND kind = 'memory_restore' ORDER BY issued_at", [accountId])).rows;

  it("issues one signed memory_restore job with no arguments, bound to the placed runner and repository, to an owner or an admin, and the real claim route hands it to that runner", async () => {
    const r = await rig();
    for (const who of ["owner", "admin"] as const) {
      await h.admin.query("DELETE FROM machine_jobs WHERE account_id = $1", [r.who.accountId]);
      const out = await issueMemoryRestore(depsFor(), as(r, who), r.who.repoId);
      expect(out).toMatchObject({ kind: "memory_restore", already_issued: false });
      const [row] = await jobs(r.who.accountId);
      expect(row).toMatchObject({ id: out.job_id, state: "issued", repo_id: r.who.repoId, runner_id: r.runnerId });
      expect(row!.job.job).toMatchObject({ kind: "memory_restore", args: {}, runner_id: r.runnerId, requires_engine: "any" });
    }
    const claim = await respond(() => machineJobClaimRun(depsFor(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
    expect(claim.status).toBe(200);
    expect((claim.body as { signed_job?: unknown }).signed_job).toBeDefined();
    const stored = (await h.admin.query<{ job: never }>("SELECT job FROM machine_jobs WHERE account_id = $1 AND kind = 'memory_restore'", [r.who.accountId])).rows[0]!;
    expect(verifyMachineJob(stored.job, keyring, r.runnerId).kind).toBe("memory_restore");
  });

  it("a member is 403, a repository of another account is 404, a repository that is not placed is 409, and nothing is written for any of them", async () => {
    const r = await rig();
    const other = await rig();
    const unplaced = await rig({ place: false });
    expect(await refusal(issueMemoryRestore(depsFor(), as(r, "member"), r.who.repoId))).toEqual({ status: 403, code: "forbidden" });
    expect(await refusal(issueMemoryRestore(depsFor(), as(r), other.who.repoId))).toEqual({ status: 404, code: "not_found" });
    expect(await refusal(restoreMemories(depsFor(), as(r), "not-a-uuid"))).toEqual({ status: 404, code: "not_found" });
    expect(await refusal(issueMemoryRestore(depsFor(), as(unplaced), unplaced.who.repoId))).toEqual({ status: 409, code: "not_placed" });
    expect(await jobs(r.who.accountId)).toEqual([]);
    expect(await jobs(other.who.accountId)).toEqual([]);
    expect(await jobs(unplaced.who.accountId)).toEqual([]);
  });

  it("an older runner is refused by name before anything is signed: mem_sync_v1 alone, no capabilities at all, or a protocol below machine onboarding", async () => {
    for (const o of [{ caps: ["mem_sync_v1"] }, { caps: [] as string[] }, { caps: ["mem_proposal_v1"] }]) {
      const r = await rig(o);
      expect(await refusal(issueMemoryRestore(depsFor(), as(r), r.who.repoId)), JSON.stringify(o)).toEqual({ status: 409, code: "runner_cannot_restore" });
      expect(await jobs(r.who.accountId)).toEqual([]);
    }
    const low = await rig({ caps: [] });
    await h.admin.query("UPDATE runners SET protocol_version = 21 WHERE id = $1", [low.runnerId]);
    await h.admin.query("UPDATE runner_capabilities SET capabilities = ARRAY['mem_sync_v1', 'mem_restore_v1'] WHERE runner_id = $1", [low.runnerId]);
    expect(await refusal(issueMemoryRestore(depsFor(), as(low), low.who.repoId))).toEqual({ status: 409, code: "runner_cannot_restore" });
    // The claim path is the second gate: even a row that was somehow issued is not offered to a runner without the capability.
    const r = await rig({ caps: ["mem_sync_v1"] });
    await h.admin.query("UPDATE runner_capabilities SET capabilities = ARRAY['mem_sync_v1', 'mem_restore_v1'] WHERE runner_id = $1", [r.runnerId]);
    await issueMemoryRestore(depsFor(), as(r), r.who.repoId);
    await h.admin.query("UPDATE runner_capabilities SET capabilities = ARRAY['mem_sync_v1'] WHERE runner_id = $1", [r.runnerId]);
    const claim = await respond(() => machineJobClaimRun(depsFor(), signed(r.key, MACHINE_JOB_CLAIM_PATH, {})));
    expect(claim.status).toBe(200);
    expect((claim.body as { signed_job?: unknown }).signed_job).toBeUndefined();
  });

  it("while a restore waits for the machine a second click returns it (already_issued) and issues no second job", async () => {
    const r = await rig();
    const first = await issueMemoryRestore(depsFor(), as(r), r.who.repoId);
    const second = await issueMemoryRestore(depsFor(), as(r, "admin"), r.who.repoId);
    expect(second).toEqual({ job_id: first.job_id, kind: "memory_restore", already_issued: true });
    expect(await jobs(r.who.accountId)).toHaveLength(1);
    // Two clicks that race issue one job.
    const q = await rig();
    await Promise.all([issueMemoryRestore(depsFor(), as(q), q.who.repoId), issueMemoryRestore(depsFor(), as(q), q.who.repoId)]);
    expect(await jobs(q.who.accountId)).toHaveLength(1);
  });

  it("a waiting restore that has expired is not returned: a new job is issued", async () => {
    const r = await rig();
    const first = await issueMemoryRestore(depsFor(), as(r), r.who.repoId);
    // The columns must say what the signed bytes say (machine_jobs_job_binds), so the life is moved in both.
    await h.admin.query(
      `UPDATE machine_jobs SET issued_at = now() - interval '40 minutes', expires_at = now() - interval '10 minutes',
              job = jsonb_set(jsonb_set(job, '{job,issued_at}', to_jsonb(to_char((now() - interval '40 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))), '{job,expires_at}', to_jsonb(to_char((now() - interval '10 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
        WHERE id = $1`,
      [first.job_id],
    );
    const second = await issueMemoryRestore(depsFor(), as(r), r.who.repoId);
    expect(second).toMatchObject({ kind: "memory_restore", already_issued: false });
    expect(second.job_id).not.toBe(first.job_id);
  });

  it("a cloud with no job signer is 503 not_configured and writes nothing", async () => {
    const r = await rig();
    expect(await refusal(issueMemoryRestore(depsFor({ engineCommandSigner: undefined }), as(r), r.who.repoId))).toEqual({ status: 503, code: "not_configured" });
    expect(await jobs(r.who.accountId)).toEqual([]);
  });

  it("wakes the account's runners by push, once, after the job row exists, for a restore issued now and not for one that was already waiting", async () => {
    const r = await rig();
    const wakes: Array<{ key: string; jobs: number }> = [];
    setPendingHooks({ store: { get: async () => null, set: async (key: string) => void wakes.push({ key, jobs: (await jobs(r.who.accountId)).length }), delete: async () => undefined } });
    try {
      await restoreMemories(depsFor(), as(r), r.who.repoId);
      await vi.waitFor(() => expect(wakes).toEqual([{ key: runnerWorkKeyFor(r.who.accountId), jobs: 1 }]));
      const again = await restoreMemories(depsFor(), as(r), r.who.repoId);
      expect((again.body as { already_issued: boolean }).already_issued).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(wakes).toHaveLength(1);
    } finally {
      setPendingHooks(null);
    }
  });
});

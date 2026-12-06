import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { canonicalJson, signMachineJob, type JobKeyring, type MachineJob, type PlanFile, type SignedMachineJob } from "@fulcrumaxe/runner-protocol";

export const JOB_KEY_ID = "job-key-1";
const pair = generateKeyPairSync("ed25519");
/** The keyring a runner pins in these tests: the one key `signedJob` signs with. */
export const JOB_KEYRING: JobKeyring = { [JOB_KEY_ID]: pair.publicKey };
export const OTHER_JOB_KEYRING: JobKeyring = { [JOB_KEY_ID]: generateKeyPairSync("ed25519").publicKey };
export const RUNNER_ID = "0b9b3a52-6c1e-4c53-9d5f-1f3f2a6f7a10";
export const SETUP_ID = "7a1d2c3e-4b5f-4a6b-8c7d-9e0f1a2b3c4d";
export const DRAFT_ID = "5d0c6f0e-2a54-4f3b-8d1e-7a9c2b3d4e5f";
const SHA = "a".repeat(40);

export const samplePlan = (over: Partial<PlanFile> = {}): PlanFile => ({
  v: 1,
  draft_id: DRAFT_ID,
  version: 2,
  prd_md: "# Widgets\n\nA small service that **counts** widgets, `fast`.\n\n## Goals\n\nCount them.\n",
  roadmap: [
    { row_key: "A1", title: "Count widgets", summary: "Count every widget once.", size: "M", depends_on: [] },
    { row_key: "B-2", title: "Report counts", summary: "", size: "S", depends_on: ["A1"] },
  ],
  setup: { kind: "existing", repo_owner: "acme", repo_name: "Widgets.Service", default_branch: "main", visibility: "private", boss_github_username: "jane-doe" },
  ...over,
});
/** The plan's exact bytes as the cloud serves them, and their sha256. */
export const planBytes = (plan: PlanFile): { text: string; sha256: string } => {
  const text = canonicalJson(plan);
  return { text, sha256: createHash("sha256").update(text).digest("hex") };
};

export function jobOf(over: Record<string, unknown> = {}, args: Record<string, unknown> = {}): MachineJob {
  const issued = Date.now() - 1000;
  const sum = planBytes(samplePlan());
  return {
    v: 1,
    job_id: randomUUID(),
    runner_id: RUNNER_ID,
    repo_gh_id: 77,
    setup_id: SETUP_ID,
    requires_engine: "any",
    issued_at: new Date(issued).toISOString(),
    expires_at: new Date(issued + 10 * 60_000).toISOString(),
    kind: "project_setup",
    args: {
      mode: "pr",
      base_sha: SHA,
      engine: { version: "1.2.3", commit_sha: SHA, tarball_url: `https://codeload.github.com/acme/engine/tar.gz/${SHA}`, tarball_sha256: "b".repeat(64) },
      plan_ref: { draft_id: DRAFT_ID, version: 2, sha256: sum.sha256 },
      branch: "fx/engine-install-1.2.3",
      ...args,
    },
    ...over,
  } as MachineJob;
}
export const signedJob = (job: MachineJob = jobOf()): SignedMachineJob => signMachineJob(job, JOB_KEY_ID, pair.privateKey);

/** Forge FA-11c: an app backend job for `RUNNER_ID`, signed with the same key (`over` replaces fields before signing, and may add a forbidden one: it is signed as given, so a test can prove the runner's own check). */
export function signedAppJob(over: Record<string, unknown> = {}, kind: "app_backend_start" | "app_backend_stop" | "app_backend_delete" = "app_backend_start"): { job: Record<string, unknown>; key_id: string; signature: string } {
  const issued = Date.now() - 1000;
  const sha = createHash("sha256").update("main").digest("hex");
  const base = { v: 1, job_id: randomUUID(), runner_id: RUNNER_ID, install_id: randomUUID(), generation: 1, origin: "authored", requires_engine: "any", issued_at: new Date(issued).toISOString(), expires_at: new Date(issued + 600_000).toISOString() };
  const own =
    kind === "app_backend_start"
      ? { kind, runtime: "node22", entry: "server-dist/main.js", limits: { memory_mb: 256, tasks: 128, cpu_percent: 50, disk_mb: 100 }, egress_hosts: [], egress_from_secret: [], secret_names: ["API_KEY"], files: [{ path: "server-dist/main.js", sha256: sha, size: 4 }] }
      : kind === "app_backend_stop"
        ? { kind, reason: "person" }
        : { kind };
  const job = { ...base, ...own, ...over };
  return { job, key_id: JOB_KEY_ID, signature: sign(null, Buffer.from(canonicalJson(job), "utf8"), pair.privateKey).toString("base64url") };
}

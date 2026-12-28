import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DoneReply, bindJob, sha256Text, signJob, type Job } from "@fulcrumaxe/runner-protocol";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { claimRun, createRunPullRequestPort, doneRun, heartbeatRun, ingestEvents, runnerHello, toResponse, type RunnerCloudDeps, type RunnerHttpRequest } from "@fx/runner-cloud";
import { createRunnerClaimFacade } from "../src/runnerClaims.js";
import { createRunnerGitTicketFacade } from "../src/runnerGitTicket.js";
import { createRunnerDoneFacade } from "../src/runnerDone.js";
import { FAKE_APP_LOGIN, FakeGithub } from "../../runner-cloud/test/helpers/githubFake.js";
import { ORIGIN } from "../../runner-cloud/test/helpers.js";

/**
 * [pg] The requests of a released runner, byte for byte, through the cloud's runner routes.
 *
 * `fixtures/runner-v0.1.20.json` holds what the released client (tag v0.1.20) signed and sent: the headers and body of hello, claim,
 * heartbeat, events, done and a status poll. A runner on someone's machine keeps sending exactly this until it is updated, so a change
 * to the protocol or the routes that breaks it must fail here. Do not edit the fixture to make a change pass: add the newer release's
 * recording beside it, and drop an old one only when that release is no longer allowed to connect.
 *
 * Each request is replayed with the cloud's clock set to the second it was signed, so its signature verifies unchanged.
 *
 * What this does not cover. The contents are chosen inputs given to the released client, not the traffic of a running `fx-runner run`. The route files of
 * `apps/web` around these handlers are not run. `check` (a job with a repository check) and `conflict_attest` (a conflict round) on done are not recorded.
 *
 * Where the released code puts the fields a claim, heartbeat, events batch or done only sometimes carries (tag v0.1.20, `packages/fx-runner/src`):
 * claim `capacity`, `verify_sign_in`, `sandboxes`, `sandbox_acks`, `machine_acks`, `host_load` and heartbeat `sandboxes`: `daemon/client.ts`, `claim` and
 * `heartbeat`; done `session_id` and `context_ledger`: the same file, `done`.
 */
type Name = "hello" | "claim" | "heartbeat" | "events" | "done" | "status_poll";
const recorded = JSON.parse(readFileSync(new URL("./fixtures/runner-v0.1.20.json", import.meta.url), "utf8")) as {
  public_key: { kty: "OKP"; crv: "Ed25519"; x: string };
  jkt: string;
  run_id: string;
  requests: Record<Name, { path: string; headers: Record<string, string>; body: string; at: string }>;
};
const sent = (name: Name) => JSON.parse(recorded.requests[name].body) as Record<string, unknown>;

describe("released runner v0.1.20 [pg]", () => {
  let adminPool: Pool, writerPool: Pool, appPool: Pool;
  let admin: PoolClient;
  let A: SeedRefs;
  let runnerId: string;
  let deps: RunnerCloudDeps;
  let fake: FakeGithub;
  let clock = 0;
  const signing = generateKeyPairSync("ed25519").privateKey;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);

    A = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET execution_mode = 'runner_local', gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [A.repoId]);
    await admin.query("UPDATE work_items SET title = 'Add the footer' WHERE id = $1", [A.workItemId]);
    runnerId = await insertRunner(admin, A.accountId, A.userId, { jwk: recorded.public_key, jkt: recorded.jkt, credentialMode: "api_key" });
    await admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[], allowed_roles = '{}' WHERE id = $1", [runnerId, [A.repoId]]);

    const specId = randomUUID();
    await admin.query(
      `INSERT INTO spec_versions (id, account_id, work_item_id, version, body, body_sha256, frontmatter, created_by_kind)
       VALUES ($1, $2, $3, 1, 'spec', $4, $5::jsonb, 'system')`,
      [specId, A.accountId, A.workItemId, sha256Text("spec"), JSON.stringify({ acceptance_files: ["src/**"] })],
    );
    // The recorded messages name their run, so the pending run takes that id.
    const job: Job = {
      schema_version: 1,
      job_id: randomUUID(),
      run_id: recorded.run_id,
      repo: { id: A.repoId, owner: "acme", name: "widgets", private: true },
      role: "executor",
      mode: "local",
      spec: null,
      task: { kind: "implement", prompt: "p", prompt_sha256: sha256Text("p") },
      role_card: { text: "c", sha256: sha256Text("c") },
      role_tools_sha256: "a".repeat(64),
      continues: null,
      branch_prefix: "fx/",
      model_hint: null,
      issued_at: new Date(Date.now() - 1000).toISOString(),
      expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
      key_id: "k1",
    };
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, job_signed, initiated_by, spec_version_id)
       VALUES ($1, $2, $3, 'executor', 'runner', 'pending', 'runner_local', $4, $5::jsonb, $6, $7)`,
      [recorded.run_id, A.accountId, A.workItemId, A.repoId, JSON.stringify(signJob(job, signing)), A.userId, specId],
    );

    fake = new FakeGithub();
    fake.addRepo("acme", "widgets");
    const claims = createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => "private" }, randomBetween: (min) => min, bindJob: (signed, input) => bindJob(signed, input, signing) });
    deps = {
      appUserPool: appPool,
      origin: ORIGIN,
      now: () => new Date(clock),
      failRunnerLeases: null,
      surfaceOn: async () => true,
      leases: { ...claims, ...createRunnerDoneFacade(writerPool), ...createRunnerGitTicketFacade(null as never, { signer: null, audience: null }) },
      pullRequests: createRunPullRequestPort({ open: async () => fake, appLogin: async () => FAKE_APP_LOGIN }),
    };
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool]) await p.end();
  });

  async function replay(name: Name): Promise<Record<string, unknown>> {
    const r = recorded.requests[name];
    clock = Date.parse(r.at);
    const req: RunnerHttpRequest = { method: "POST", headers: r.headers, body: Buffer.from(r.body) };
    const route = {
      hello: () => runnerHello(deps, req),
      claim: () => claimRun(deps, req),
      status_poll: () => claimRun(deps, req),
      heartbeat: () => heartbeatRun(deps, req),
      events: () => ingestEvents(deps, req, recorded.run_id),
      done: () => doneRun(deps, req, recorded.run_id),
    }[name];
    const res = await toResponse(route);
    expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(200);
    return res.body as Record<string, unknown>;
  }
  const keys = (body: unknown) => Object.keys(body as object).sort();

  // One test, in the order a runner sends them: each step needs the one before. The released client refuses a reply or a job that
  // carries a field it does not know, so the field lists are exact.
  it("is accepted from hello to done, and answered in the shapes it reads", async () => {
    const hello = await replay("hello");
    expect(keys(hello)).toEqual(["capabilities", "protocol_version"]);
    expect(hello.capabilities).toEqual(["watch_mode", "kvm_fact", "preflight", "heartbeat_inventory", "engine_lease", "platform_fact"]);
    const stored = await admin.query<{ capabilities: string[] }>("SELECT capabilities FROM runner_capabilities WHERE runner_id = $1", [runnerId]);
    expect([...stored.rows[0]!.capabilities].sort()).toEqual([...(sent("hello").capabilities as string[])].sort());

    // The optional fields are in the recording: a name the cloud no longer reads would turn the reply into a 400, since every message is strict.
    expect(keys(sent("claim"))).toEqual(["capacity", "host_load", "machine_acks", "sandbox_acks", "sandboxes", "verify_sign_in"]);
    expect(keys(sent("claim").capacity)).toEqual(["heavy", "light", "limited_by"]);
    expect(sent("claim").sandboxes).toHaveLength(1);
    expect(keys(sent("heartbeat"))).toEqual(["lease_generation", "run_id", "sandboxes"]);
    expect((sent("events").events as object[]).flatMap(Object.keys)).toEqual(expect.arrayContaining(["activity", "file_path", "exit_code", "duration_ms", "usage", "engine_version", "stage"]));
    expect(keys(sent("done").context_ledger)).toEqual(["basis", "cache_read", "cache_write", "compactions", "context_window", "first_turn_input", "last_context", "memory", "peak_context", "sections", "tool_call_counts", "tool_output_bytes"]);

    const claim = await replay("claim");
    expect(keys(claim)).toEqual(["app_backend_digest", "lease_generation", "run_id", "signed_job"]);
    expect(claim).toMatchObject({ run_id: recorded.run_id, lease_generation: sent("heartbeat").lease_generation });
    const signedJob = claim.signed_job as { job: object };
    expect(keys(signedJob)).toEqual(["binding", "job", "signature"]);
    expect(keys(signedJob.job)).toEqual(["branch_prefix", "continues", "expires_at", "issued_at", "job_id", "key_id", "mode", "model_hint", "repo", "role", "role_card", "role_tools_sha256", "run_id", "schema_version", "spec", "task"]);

    const beat = await replay("heartbeat");
    expect(keys(beat)).toEqual(["app_backend_digest", "continue", "lease_expires_at", "sandboxes_recorded"]);
    expect(beat).toMatchObject({ continue: true, sandboxes_recorded: true });

    const events = await replay("events");
    expect(keys(events)).toEqual(["accepted", "continue", "duplicates", "lease_expires_at"]);
    expect(events).toMatchObject({ accepted: 6, duplicates: 0, continue: true });

    fake.pushBranch(fake.repos.get("acme/widgets")!, `fx/${recorded.run_id}-g${String(claim.lease_generation)}`, { files: [{ path: "src/footer.ts", changeType: "ADDED" }], aheadBy: 1 });
    const done = await replay("done");
    expect(DoneReply.parse(done)).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
    expect(keys(done)).toEqual(["continue", "failure_reason", "outcome", "pr_number"]);
    const run = await admin.query("SELECT status, cc_session_id, envelope FROM agent_runs WHERE id = $1", [recorded.run_id]);
    expect(run.rows[0]).toEqual({ status: "succeeded", cc_session_id: sent("done").session_id, envelope: sent("done").agentOutput });

    // A runner whose sandbox is shut polls for status and takes no job. It polls again later than the claim rate allows.
    await admin.query("UPDATE runner_claim_stamps SET last_claim_at = now() - interval '1 hour' WHERE runner_id = $1", [runnerId]);
    const poll = await replay("status_poll");
    expect(keys(poll)).toEqual(["app_backend_digest", "retry_after"]);
  });
});

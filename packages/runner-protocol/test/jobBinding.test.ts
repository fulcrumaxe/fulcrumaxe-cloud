import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JOB_BINDING_PURPOSE, SignedJobSchema, type Job } from "../src/job.js";
import { JOB_BINDING_SKEW_SECONDS, JOB_BINDING_TTL_SECONDS, JobSignatureError, bindJob, signJob, verifyJob, type JobBindingExpectation, type JobSignatureErrorCode } from "../src/jobSignature.js";
import { CURRENT_PROTOCOL_VERSION, JOB_BINDING_PROTOCOL } from "../src/messages.js";
import { RUNNER_LEASE_SECONDS } from "../src/replies.js";
import { sampleJob } from "./helpers/sampleJob.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const keyring = { "job-key-1": publicKey };
const NOW = new Date("2026-10-04T12:30:00Z");
const job = sampleJob() as Job;

const RUNNER_A = "11111111-1111-4111-8111-111111111111";
const RUNNER_B = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_X = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACCOUNT_Y = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const expectA: JobBindingExpectation = { runnerId: RUNNER_A, accountId: ACCOUNT_X, runId: job.run_id, leaseGeneration: 3 };

const queued = signJob(job, privateKey);
const bound = (over: { runnerId?: string; accountId?: string; leaseGeneration?: number; now?: Date } = {}) => bindJob(queued, { runnerId: RUNNER_A, accountId: ACCOUNT_X, leaseGeneration: 3, now: NOW, ...over }, privateKey);

function codeOf(run: () => unknown): JobSignatureErrorCode | "returned" {
  try {
    run();
    return "returned";
  } catch (error) {
    if (!(error instanceof JobSignatureError)) throw error;
    return error.code;
  }
}
const check = (signed: unknown, wanted: JobBindingExpectation = expectA, now: Date = NOW) => codeOf(() => verifyJob(signed, keyring, { now, binding: wanted }));

describe("claim-time job binding (PH-4.10x)", () => {
  it("a job bound to this runner, account, run and lease verifies and returns the job", () => {
    expect(verifyJob(bound(), keyring, { now: NOW, binding: expectA })).toEqual(job);
    expect(SignedJobSchema.safeParse(bound()).success).toBe(true);
  });

  it("a job signed for runner A is refused by runner B", () => {
    expect(check(bound(), { ...expectA, runnerId: RUNNER_B })).toBe("binding_runner");
  });

  it("a job signed for account X is refused by a runner of account Y", () => {
    expect(check(bound(), { ...expectA, accountId: ACCOUNT_Y })).toBe("binding_account");
  });

  it("a job claimed under another lease generation or for another run is refused", () => {
    expect(check(bound(), { ...expectA, leaseGeneration: 4 })).toBe("binding_run");
    expect(check(bound(), { ...expectA, runId: "99999999-9999-4999-8999-999999999999" })).toBe("binding_run");
  });

  it("a wrong purpose is refused", () => {
    const signed = bound();
    expect(check({ ...signed, binding: { ...signed.binding, purpose: "machine_job_v1" } })).toBe("binding_purpose");
    expect(check({ ...signed, binding: { ...signed.binding, purpose: undefined } })).toBe("binding_purpose");
  });

  it("an expired binding is refused, and the last second of its life is not", () => {
    const life = JOB_BINDING_TTL_SECONDS * 1000;
    expect(JOB_BINDING_TTL_SECONDS).toBe(RUNNER_LEASE_SECONDS + 300);
    expect(JOB_BINDING_TTL_SECONDS).toBe(390);
    expect(check(bound(), expectA, new Date(NOW.getTime() + life - 1000))).toBe("returned");
    expect(check(bound(), expectA, new Date(NOW.getTime() + life))).toBe("binding_expired");
    // the queue-time signature's own lifetime would still be good: the binding is what ends it
    expect(Date.parse(job.expires_at)).toBeGreaterThan(NOW.getTime() + life);
  });

  it("a binding issued more than the skew allowance ahead of the runner's clock is refused, within it is not", () => {
    const skew = JOB_BINDING_SKEW_SECONDS * 1000;
    expect(JOB_BINDING_SKEW_SECONDS).toBe(120);
    expect(check(bound({ now: new Date(NOW.getTime() + skew) }))).toBe("returned");
    expect(check(bound({ now: new Date(NOW.getTime() + skew + 1000) }))).toBe("binding_not_yet");
  });

  it("a binding that names a longer life than a claim may have is refused", () => {
    const a = bound();
    expect(a.binding?.expires_at).toBe(new Date(NOW.getTime() + 390_000).toISOString());
    expect(check({ ...a, binding: { ...a.binding, expires_at: new Date(NOW.getTime() + 7_200_000).toISOString() } })).toBe("binding_signature");
  });

  it("a job without a binding is refused when a binding is expected, and passes when none is", () => {
    expect(check(queued)).toBe("binding_missing");
    expect(codeOf(() => verifyJob(queued, keyring, { now: NOW }))).toBe("returned");
  });

  it("a binding cannot be moved to another job, edited, or signed by another key", () => {
    const a = bound();
    const second = signJob({ ...job, job_id: "8c9d1c6e-4f0a-4c53-9a58-2f0d5b6c3a22" } as Job, privateKey);
    expect(check({ ...second, binding: a.binding })).toBe("binding_signature");
    expect(check({ ...a, binding: { ...a.binding, runner_id: RUNNER_B } }, { ...expectA, runnerId: RUNNER_B })).toBe("binding_signature");
    const foreign = bindJob(queued, { runnerId: RUNNER_A, accountId: ACCOUNT_X, leaseGeneration: 3, now: NOW }, other.privateKey);
    expect(check(foreign)).toBe("binding_signature");
  });

  it("an unknown extra key on the binding is malformed", () => {
    const a = bound();
    expect(check({ ...a, binding: { ...a.binding, extra: 1 } })).toBe("malformed");
    expect(SignedJobSchema.safeParse({ ...a, binding: { ...a.binding, extra: 1 } }).success).toBe(false);
  });

  it("the purpose string is fixed and the protocol version moved with it", () => {
    expect(JOB_BINDING_PURPOSE).toBe("job_claim_v1");
    expect(JOB_BINDING_PROTOCOL).toBe(29);
    expect(CURRENT_PROTOCOL_VERSION).toBeGreaterThanOrEqual(JOB_BINDING_PROTOCOL);
  });

  it("the unbound shape an older runner reads is unchanged: no binding key, same signature bytes", () => {
    expect(Object.keys(queued).sort()).toEqual(["job", "signature"]);
    expect(Object.keys(bound()).sort()).toEqual(["binding", "job", "signature"]);
    expect(bound().signature).toBe(queued.signature);
  });
});

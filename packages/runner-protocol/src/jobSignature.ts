/**
 * Ed25519 signature over a job's canonical JSON. The cloud signs; the runner verifies with the public key that
 * `key_id` names. Verification returns the job or throws a `JobSignatureError`; it never throws anything else.
 */
import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { JOB_BINDING_PURPOSE, JobBindingSchema, JobSchema, jobDigestMismatches, publicRepoAllowed, type Job, type JobBinding, type SignedJob } from "./job.js";
import type { AllowanceSet } from "./sandboxAllowances.js";

export type JobSignatureErrorCode =
  | "missing_signature"
  | "malformed"
  | "unknown_key_id"
  | "bad_signature"
  | "expired"
  // PH-4.10x: the claim-time binding. Fixed codes, none of them carries job or binding content.
  | "binding_missing"
  | "binding_purpose"
  | "binding_signature"
  | "binding_runner"
  | "binding_account"
  | "binding_run"
  | "binding_expired"
  | "binding_not_yet";

export class JobSignatureError extends Error {
  readonly code: JobSignatureErrorCode;
  constructor(code: JobSignatureErrorCode, message: string) {
    super(message);
    this.name = "JobSignatureError";
    this.code = code;
  }
}

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit at every depth, no whitespace outside strings. The
 * bytes of every string survive a round trip, so the fence markers in `spec.text` are signed as written.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: not a finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      if (record[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new TypeError("canonicalJson: unsupported value");
}

/** SHA-256 of the canonical JSON of a parsed allowance set (D#6 R7a): the digest the cloud stores, audits and shows beside the set. */
export function allowanceSetSha256(set: AllowanceSet): string {
  return createHash("sha256").update(canonicalJson(set), "utf8").digest("hex");
}

/** Signs `job` with the cloud's job-signing private key. `job.key_id` must name that key. */
export function signJob(job: Job, privateKey: KeyObject): SignedJob {
  const parsed = JobSchema.parse(job);
  // D#845 ON-10e1: a public repository is the survey job's alone (the same rule as SignedJobSchema's, which this path does not run).
  if (!parsed.repo.private && !publicRepoAllowed(parsed.role, parsed.task.kind)) throw new TypeError("signJob: only a survey job may name a public repository");
  // A job whose digests do not match its texts is never signed: a runner would refuse it anyway.
  if (jobDigestMismatches(parsed).length > 0) throw new TypeError("signJob: a digest does not match its text");
  const signature = sign(null, Buffer.from(canonicalJson(parsed), "utf8"), privateKey).toString("base64url");
  return { job: parsed, signature };
}

/** PH-4.10x: how long a claim-time binding lives: one lease (90 s, `RUNNER_LEASE_SECONDS`: not imported, replies.ts reaches this file; a test holds the two together) plus a 300 s margin for clock skew and a slow start, 390 s in all. The queue-time signature's own 72 h no longer decides how long a claimed job can be run. */
export const JOB_BINDING_TTL_SECONDS = 90 + 300;
/** PH-4.10x: how far ahead of the runner's clock a binding's `issued_at` may be before the runner refuses it (a skewed clock, one way or the other). */
export const JOB_BINDING_SKEW_SECONDS = 120;

/** SHA-256 of the canonical JSON of a job: what the binding names, so it cannot be moved to another job. */
export function jobSha256(job: Job): string {
  return createHash("sha256").update(canonicalJson(job), "utf8").digest("hex");
}

function bindingBody(binding: Omit<JobBinding, "signature">): Omit<JobBinding, "signature"> {
  const { purpose, account_id, runner_id, run_id, lease_generation, job_sha256, key_id, issued_at, expires_at } = binding;
  return { purpose, account_id, runner_id, run_id, lease_generation, job_sha256, key_id, issued_at, expires_at };
}

export interface BindJobInput {
  accountId: string;
  runnerId: string;
  leaseGeneration: number;
  now: Date;
}

/**
 * PH-4.10x: signs the claim-time binding of an already signed job to the runner that claimed it. Called when the lease is made, with the lease's own generation; the job and its queue-time
 * signature are untouched. The binding names the key that signed the job, so one keyring entry covers both.
 */
export function bindJob(signed: SignedJob, input: BindJobInput, privateKey: KeyObject): SignedJob {
  const job = signed.job;
  const issued = input.now.getTime();
  const body = bindingBody({
    purpose: JOB_BINDING_PURPOSE,
    account_id: input.accountId,
    runner_id: input.runnerId,
    run_id: job.run_id,
    lease_generation: input.leaseGeneration,
    job_sha256: jobSha256(job),
    key_id: job.key_id,
    issued_at: new Date(issued).toISOString(),
    expires_at: new Date(issued + JOB_BINDING_TTL_SECONDS * 1000).toISOString(),
  });
  const signature = sign(null, Buffer.from(canonicalJson(body), "utf8"), privateKey).toString("base64url");
  return { ...signed, binding: JobBindingSchema.parse({ ...body, signature }) };
}

/** Who a job must have been claimed by: the runner's own identity and the lease it holds. */
export interface JobBindingExpectation {
  runnerId: string;
  accountId: string;
  runId: string;
  leaseGeneration: number;
}

/** The public keys a runner trusts for job signatures, by `key_id`. */
export type JobKeyring = Readonly<Record<string, { kty: "OKP"; crv: "Ed25519"; x: string } | KeyObject>>;

export interface VerifyJobOptions {
  /** The current time. Tests pass a fixed value. */
  now?: Date;
  /** PH-4.10x: when set, the job must carry a claim-time binding for exactly this runner, account, run and lease generation. Unset is the unbound check (the cloud's own tests, and nothing a runner passes). */
  binding?: JobBindingExpectation;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Verifies a signed job and returns the job. Throws `JobSignatureError` and nothing else. */
export function verifyJob(signed: unknown, keyring: JobKeyring, options: VerifyJobOptions = {}): Job {
  try {
    if (!isObject(signed)) throw new JobSignatureError("malformed", "the signed job is not an object");
    const signature = signed["signature"];
    if (signature === undefined || signature === null || signature === "") {
      throw new JobSignatureError("missing_signature", "the job carries no signature");
    }
    if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
      throw new JobSignatureError("malformed", "the signature is not a base64url Ed25519 signature");
    }
    const parsed = JobSchema.safeParse(signed["job"]);
    if (!parsed.success) throw new JobSignatureError("malformed", "the job does not match the job schema");
    const job = parsed.data;
    if (!job.repo.private && !publicRepoAllowed(job.role, job.task.kind)) throw new JobSignatureError("malformed", "only a survey job may name a public repository");
    const entry = Object.hasOwn(keyring, job.key_id) ? keyring[job.key_id] : undefined;
    if (entry === undefined) throw new JobSignatureError("unknown_key_id", "the job names a key this runner does not trust");
    const publicKey = isKeyObject(entry) ? entry : createPublicKey({ key: entry, format: "jwk" });
    if (!verify(null, Buffer.from(canonicalJson(job), "utf8"), publicKey, Buffer.from(signature, "base64url"))) {
      throw new JobSignatureError("bad_signature", "the signature does not match the job");
    }
    const now = (options.now ?? new Date()).getTime();
    if (Date.parse(job.expires_at) <= now) throw new JobSignatureError("expired", "the job has expired");
    if (options.binding !== undefined) checkBinding(signed["binding"], job, publicKey, options.binding, now);
    return job;
  } catch (error) {
    if (error instanceof JobSignatureError) throw error;
    throw new JobSignatureError("malformed", "the signed job could not be checked");
  }
}

/** PH-4.10x: the binding must be this cloud's, for this purpose, this job, this runner, this account, this run and this lease, and unexpired. Order: presence, purpose, shape, signature, then who, then time. */
function checkBinding(raw: unknown, job: Job, publicKey: KeyObject, expected: JobBindingExpectation, now: number): void {
  if (raw === undefined || raw === null) throw new JobSignatureError("binding_missing", "the job carries no claim binding");
  if (!isObject(raw)) throw new JobSignatureError("malformed", "the claim binding is not an object");
  if (raw["purpose"] !== JOB_BINDING_PURPOSE) throw new JobSignatureError("binding_purpose", "the claim binding is for another purpose");
  const parsed = JobBindingSchema.safeParse(raw);
  if (!parsed.success) throw new JobSignatureError("malformed", "the claim binding does not match its schema");
  const binding = parsed.data;
  const { signature, ...body } = binding;
  if (binding.key_id !== job.key_id || binding.job_sha256 !== jobSha256(job) || !verify(null, Buffer.from(canonicalJson(bindingBody(body)), "utf8"), publicKey, Buffer.from(signature, "base64url"))) {
    throw new JobSignatureError("binding_signature", "the claim binding does not match the job");
  }
  if (binding.runner_id !== expected.runnerId) throw new JobSignatureError("binding_runner", "the job was claimed by another runner");
  if (binding.account_id !== expected.accountId) throw new JobSignatureError("binding_account", "the job was claimed for another account");
  if (binding.run_id !== expected.runId || binding.run_id !== job.run_id || binding.lease_generation !== expected.leaseGeneration) throw new JobSignatureError("binding_run", "the job was claimed for another run or lease");
  const issued = Date.parse(binding.issued_at);
  const expires = Date.parse(binding.expires_at);
  if (expires - issued > JOB_BINDING_TTL_SECONDS * 1000) throw new JobSignatureError("binding_expired", "the claim binding lives longer than a claim may");
  if (issued - now > JOB_BINDING_SKEW_SECONDS * 1000) throw new JobSignatureError("binding_not_yet", "the claim binding was issued in the future");
  if (expires <= now) throw new JobSignatureError("binding_expired", "the claim binding has expired");
}

function isKeyObject(value: unknown): value is KeyObject {
  return typeof value === "object" && value !== null && "type" in value && typeof (value as KeyObject).export === "function";
}

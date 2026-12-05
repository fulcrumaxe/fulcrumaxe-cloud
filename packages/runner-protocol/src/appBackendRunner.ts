/**
 * Forge workspace apps FA-11c: what the RUNNER does with the app backend messages of appBackendJobs.ts, before any code of an app runs (no start handler exists yet). Everything here is strict and fails closed: a job that does not verify,
 * a list whose digest is not its own, a secret reply with an unknown, missing or repeated name, a file that is not the signed one: each is refused with a closed code and the offending bytes are never put in the error (a secret value
 * never appears in a message). The runner execs a fixed argv and deletes only a directory it derives from the install's UUID: no string the author wrote reaches a command line or a path.
 */
import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { posix } from "node:path";
import { canonicalJson, JobSignatureError, type JobKeyring } from "./jobSignature.js";
import { MACHINE_JOB_MAX_CLOCK_SKEW_S } from "./machineJobs.js";
import {
  APP_BACKEND_BUNDLE_DIR, APP_BACKEND_MAX_JOB_BYTES, AppBackendDesiredReply, AppBackendSecretsReply, SignedAppBackendJob, appBackendDesiredDigest, isAppBackendPath,
  type AppBackendJob,
} from "./appBackendJobs.js";

/** Closed reasons a runner refuses app backend data; the text of a refusal never repeats the data. */
export type AppBackendRefusalCode = "bad_list" | "digest_mismatch" | "bad_secrets" | "secret_mismatch" | "file_unlisted" | "file_mismatch" | "file_missing" | "bad_install_id";
export class AppBackendRefusal extends Error {
  readonly code: AppBackendRefusalCode;
  constructor(code: AppBackendRefusalCode) {
    super(code);
    this.code = code;
    this.name = "AppBackendRefusal";
  }
}

/** The same checks `verifyMachineJob` makes (closed schema, pinned key, this runner, life), for a job that is not a machine job. Never returns an unverified job. */
export function verifyAppBackendJob(signed: unknown, keyring: JobKeyring, runnerId: string, now: Date = new Date()): AppBackendJob {
  try {
    if (typeof signed !== "object" || signed === null || Array.isArray(signed)) throw new JobSignatureError("malformed", "the signed job is not an object");
    const given = (signed as Record<string, unknown>)["signature"];
    if (given === undefined || given === null || given === "") throw new JobSignatureError("missing_signature", "the job carries no signature");
    const parsed = SignedAppBackendJob.safeParse(signed);
    if (!parsed.success) throw new JobSignatureError("malformed", "the job does not match the app backend job schema");
    const { job, key_id, signature } = parsed.data;
    const entry = Object.hasOwn(keyring, key_id) ? keyring[key_id] : undefined;
    if (entry === undefined) throw new JobSignatureError("unknown_key_id", "the job names a key this runner does not trust");
    const publicKey = typeof (entry as KeyObject).export === "function" ? (entry as KeyObject) : createPublicKey({ key: entry as { kty: "OKP"; crv: "Ed25519"; x: string }, format: "jwk" });
    if (!verify(null, Buffer.from(canonicalJson(job), "utf8"), publicKey, Buffer.from(signature, "base64url"))) throw new JobSignatureError("bad_signature", "the signature does not match the job");
    if (job.runner_id.toLowerCase() !== runnerId.toLowerCase()) throw new JobSignatureError("bad_signature", "the job was signed for another runner");
    if (Date.parse(job.expires_at) <= now.getTime()) throw new JobSignatureError("expired", "the job has expired");
    if (Date.parse(job.issued_at) > now.getTime() + MACHINE_JOB_MAX_CLOCK_SKEW_S * 1000) throw new JobSignatureError("expired", "the job was issued in the future");
    if (Buffer.byteLength(canonicalJson(job), "utf8") > APP_BACKEND_MAX_JOB_BYTES) throw new JobSignatureError("malformed", "the job is over 8 KiB");
    return job;
  } catch (error) {
    if (error instanceof JobSignatureError) throw error;
    throw new JobSignatureError("malformed", "the signed job could not be checked");
  }
}

/** The desired list: closed shape, each install once, and a digest that is the hash of the list itself (a reply whose digest is another's is refused, not trusted). */
export function parseAppBackendDesired(body: unknown): AppBackendDesiredReply {
  const parsed = AppBackendDesiredReply.safeParse(body);
  if (!parsed.success || new Set(parsed.data.installs.map((i) => i.install_id.toLowerCase())).size !== parsed.data.installs.length) throw new AppBackendRefusal("bad_list");
  if (appBackendDesiredDigest(parsed.data.installs) !== parsed.data.digest) throw new AppBackendRefusal("digest_mismatch");
  return parsed.data;
}

/**
 * The secrets reply of one start: exactly the names the signed job declared, each once, no other. Returns the values in memory only; the caller hands them to the process and never logs or writes them. A refusal carries a closed
 * code and none of the reply (zod's own messages are dropped with the reply).
 */
export function parseAppBackendSecrets(body: unknown, job: Extract<AppBackendJob, { kind: "app_backend_start" }>): ReadonlyMap<string, string> {
  const parsed = AppBackendSecretsReply.safeParse(body);
  if (!parsed.success) throw new AppBackendRefusal("bad_secrets");
  const values = new Map<string, string>();
  for (const { name, value } of parsed.data.secrets) {
    if (values.has(name)) throw new AppBackendRefusal("secret_mismatch");
    values.set(name, value);
  }
  if (values.size !== job.secret_names.length || !job.secret_names.every((n) => values.has(n))) throw new AppBackendRefusal("secret_mismatch");
  return values;
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const sameHex = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** One file against the job's signed `(path, sha256, size)` list: it must be listed, and its size and hash must be the listed ones. */
export function checkAppBackendFile(job: Extract<AppBackendJob, { kind: "app_backend_start" }>, path: string, bytes: Uint8Array): void {
  const listed = job.files.find((f) => f.path === path);
  if (listed === undefined) throw new AppBackendRefusal("file_unlisted");
  if (bytes.byteLength !== listed.size || !sameHex(sha256Hex(bytes), listed.sha256)) throw new AppBackendRefusal("file_mismatch");
}

/** The whole fetched set: every listed file present and correct, and nothing else. */
export function checkAppBackendFiles(job: Extract<AppBackendJob, { kind: "app_backend_start" }>, files: ReadonlyMap<string, Uint8Array>): void {
  for (const path of files.keys()) if (!job.files.some((f) => f.path === path)) throw new AppBackendRefusal("file_unlisted");
  for (const listed of job.files) {
    const bytes = files.get(listed.path);
    if (bytes === undefined) throw new AppBackendRefusal("file_missing");
    checkAppBackendFile(job, listed.path, bytes);
  }
}

/**
 * C3: the command a start would run is `node -- <entry>`, built here and nowhere else. The only job field in it is the entry, a path inside server-dist that is checked again (the schema's own check is not trusted alone), and it is
 * given to the process as an element of an argument list, never joined into a shell string. No flag, option or environment value comes from a job.
 */
export function appBackendArgv(job: Extract<AppBackendJob, { kind: "app_backend_start" }>): readonly string[] {
  if (!isAppBackendPath(job.entry) || posix.normalize(job.entry) !== job.entry || !job.entry.startsWith(APP_BACKEND_BUNDLE_DIR)) throw new AppBackendRefusal("file_unlisted");
  return Object.freeze(["node", "--", job.entry]);
}

/** C6: a delete removes the directory the runner derives from the install's UUID under its own root, never a path from a job (a job has no such field; the schema is closed). */
export function appBackendDataDir(root: string, installId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(installId)) throw new AppBackendRefusal("bad_install_id");
  return posix.join(root, "app-backends", installId.toLowerCase());
}

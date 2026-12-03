import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { bindJob, canonicalJson, signJob, signSandboxCommand, sha256Text, type Job, type JobKeyring, type SignedJob, type SandboxCommand, type SignedSandboxCommand } from "@fulcrumaxe/runner-protocol";
import { roleToolsDigest } from "../../src/job/roleTools.js";

export const KEY_ID = "test-key-1";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const jwk = publicKey.export({ format: "jwk" }) as { kty: "OKP"; crv: "Ed25519"; x: string };
/** The runner's pinned keyring in tests: the one public key that `signedJob` signs with. */
export const KEYRING: JobKeyring = { [KEY_ID]: jwk };
export const OTHER_KEYRING: JobKeyring = { [KEY_ID]: generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }) as { kty: "OKP"; crv: "Ed25519"; x: string } };

/** PH-4.10x: the identity the job-handler rigs run as, and the one the fake cloud binds claims to unless a test says otherwise. */
export const RIG_IDENTITY = { runnerId: "33333333-3333-4333-8333-333333333333", accountId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };

export const NOW = new Date("2026-10-08T12:00:00.000Z");

/** A job that parses, with every digest matching its text. */
export function jobFor(over: Partial<Job> = {}): Job {
  const prompt = "Implement the change.\n";
  const card = "You are the executor.\n";
  return {
    schema_version: 1,
    job_id: randomUUID(),
    run_id: randomUUID(),
    repo: { id: randomUUID(), owner: "acme", name: "widgets", private: true },
    role: "executor",
    mode: "local",
    spec: null,
    task: { kind: "implement", prompt, prompt_sha256: sha256Text(prompt) },
    role_card: { text: card, sha256: sha256Text(card) },
    role_tools_sha256: roleToolsDigest("executor"),
    continues: null,
    branch_prefix: "fx/",
    model_hint: null,
    issued_at: "2026-10-08T11:00:00.000Z",
    // relative to the real clock: the daemon checks expiry against Date.now(), so a fixed date here is a time bomb
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    key_id: KEY_ID,
    // D#749 V2c-1: the deploy verifier's job is signed with its browser method.
    ...(over.role === "deploy-verifier" && over.browser_method === undefined ? { browser_method: "chrome_runner" as const } : {}),
    ...over,
  };
}

/** Signs with the cloud's test key; refuses a job whose digests do not match, like the cloud does. */
export function signedJob(over: Partial<Job> = {}): SignedJob {
  return signJob(jobFor(over), privateKey);
}

/** Signs whatever it is given, with the test key: the way to get a validly signed job the cloud would never have signed. */
export function signRaw(job: unknown, key: KeyObject = privateKey): { job: unknown; signature: string } {
  return { job, signature: sign(null, Buffer.from(canonicalJson(job), "utf8"), key).toString("base64url") };
}

/** A sandbox command (stop, delete or reap) signed with the cloud's test key, the way the cloud signs one for the runner it names. */
export function signedSandboxCommand(command: SandboxCommand): SignedSandboxCommand {
  return signSandboxCommand(command, KEY_ID, privateKey);
}

/** PH-4.10x: the cloud's claim-time binding on a signed job, made with the test key for the runner, account and lease generation named. */
export function boundJob(signed: SignedJob, input: { runnerId: string; accountId: string; leaseGeneration: number; now?: Date }): SignedJob {
  return bindJob(signed, { runnerId: input.runnerId, accountId: input.accountId, leaseGeneration: input.leaseGeneration, now: input.now ?? new Date() }, privateKey);
}

/**
 * D#845 MC-9b2: the runner's signed calls of a state carry (the cloud's five routes under `/carry/`). Each call is one signed request (method, full address and the digest of the body bytes); a chunk goes up as raw bytes
 * with its own sha256 in a header and comes down the same way. A call answers a plain true or false (or the bytes): the cause is never kept, because the cloud's words and a network error are not ours to log or show.
 * An upload is tried up to three times (the cloud treats the same index with the same sha256 as a no-op); a take is tried ONCE, because the cloud serves a chunk once per job.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  STATE_CARRY_CHUNK_BYTES,
  STATE_CARRY_CHUNK_SHA_HEADER,
  StateCarryReply,
  signRequest,
  stateCarryBeginPath,
  stateCarryChunkPath,
  stateCarryFailPath,
  stateCarryImportedPath,
  stateCarrySealPath,
  type STATE_CARRY_FAIL_CODES,
} from "@fulcrumaxe/runner-protocol";
import { bypassHeaders } from "../protectionBypass.js";
import type { RunnerKey } from "../keys.js";

const TIMEOUT_MS = 60_000;
const UPLOAD_TRIES = 3;
const REPLY_CAP = 64 * 1024;

export interface StateCarryClient {
  begin(jobId: string, body: { bytes: number; chunks: number; sha256: string }): Promise<boolean>;
  putChunk(jobId: string, index: number, bytes: Buffer): Promise<boolean>;
  seal(jobId: string): Promise<boolean>;
  fail(jobId: string, code: (typeof STATE_CARRY_FAIL_CODES)[number]): Promise<boolean>;
  imported(jobId: string): Promise<boolean>;
  /** One chunk, taken once: its bytes when the cloud sent them and they match the sha256 it named, else undefined. */
  take(jobId: string, index: number): Promise<Buffer | undefined>;
}

/** `engine_carry_v1` goes on the hello only for a machine that has the session stack AND the carry client built from this runner's own key: the cloud offers the "bring the team's memory along" tick only for a machine that lists it. */
export const carryCapabilityArmed = (engineSessionArmed: boolean, carry: StateCarryClient | undefined): boolean => engineSessionArmed && carry !== undefined;

export interface StateCarryClientConfig {
  origin: string;
  key: RunnerKey;
  now: () => Date;
  fetchFn: typeof fetch;
  bypass?: string | undefined;
}

/** At most `max` bytes of a reply body; the rest is cancelled unread. Undefined when the body was longer. */
async function readBytes(response: Response, max: number): Promise<Buffer | undefined> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts);
      total += value.length;
      if (total > max) return undefined;
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined); // fx-swallow-ok: the rest of the stream is not wanted
  }
}

export function createStateCarryClient(config: StateCarryClientConfig): StateCarryClient {
  async function call(method: "GET" | "POST" | "PUT", path: string, body: Buffer, extra: Record<string, string>, cap: number): Promise<{ status: number; bytes: Buffer; headers: Headers } | undefined> {
    const url = `${config.origin}${path}`;
    try {
      const signed = signRequest({ method, url, body, privateKey: config.key.privateKey, keyid: config.key.jkt, nonce: randomBytes(18).toString("base64url"), created: Math.floor(config.now().getTime() / 1000) });
      const response = await config.fetchFn(url, { method, headers: { ...extra, ...signed, ...bypassHeaders(config.bypass, config.origin, url) }, ...(method === "GET" ? {} : { body }), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      const bytes = await readBytes(response, cap);
      return bytes === undefined ? undefined : { status: response.status, bytes, headers: response.headers };
    } catch {
      // fx-swallow-ok: a network failure is the caller's false; its text could name an address
      return undefined;
    }
  }
  const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), "utf8");
  const recorded = (reply: { status: number; bytes: Buffer } | undefined): boolean => {
    if (reply?.status !== 200) return false;
    try {
      return StateCarryReply.safeParse(JSON.parse(reply.bytes.toString("utf8"))).success;
    } catch {
      // fx-swallow-ok: a reply that is not the protocol's is a refusal
      return false;
    }
  };
  const post = async (path: string, value: unknown): Promise<boolean> => recorded(await call("POST", path, json(value), { "content-type": "application/json" }, REPLY_CAP));
  return {
    begin: (jobId, body) => post(stateCarryBeginPath(jobId), body),
    seal: (jobId) => post(stateCarrySealPath(jobId), {}),
    fail: (jobId, code) => post(stateCarryFailPath(jobId), { code }),
    imported: (jobId) => post(stateCarryImportedPath(jobId), {}),
    async putChunk(jobId, index, bytes) {
      const sha = createHash("sha256").update(bytes).digest("hex");
      for (let attempt = 0; attempt < UPLOAD_TRIES; attempt++) {
        if (recorded(await call("PUT", stateCarryChunkPath(jobId, index), bytes, { "content-type": "application/octet-stream", [STATE_CARRY_CHUNK_SHA_HEADER]: sha }, REPLY_CAP))) return true;
      }
      return false;
    },
    async take(jobId, index) {
      const reply = await call("GET", stateCarryChunkPath(jobId, index), Buffer.alloc(0), { accept: "application/octet-stream" }, STATE_CARRY_CHUNK_BYTES);
      const named = reply?.headers.get(STATE_CARRY_CHUNK_SHA_HEADER);
      if (reply?.status !== 200 || named === null || named === undefined || createHash("sha256").update(reply.bytes).digest("hex") !== named) return undefined;
      return reply.bytes;
    },
  };
}

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { RIG_IDENTITY, boundJob } from "./signedJob.js";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { RUNNER_NEWER_STAGES,
  CLAIM_IDLE_RETRY_AFTER_SECONDS, ClaimMessage, ClaimReply, DoneMessage, DoneReply, DoneRetryReply, EventsMessage, EventsReply, HeartbeatMessage, HelloMessage,
  HeartbeatReply, HelloReply, SeqNotIncreasingReply, StopReply, WAKE_CAPABILITY, WakeGrant, jwkThumbprint, verifyRunnerRequest, type Ed25519Jwk, type LocalOnlyEvent,
  KVM_FACT_CAPABILITY, KVM_FACT_HELLO_CAPABILITY, PLATFORM_FACT_CAPABILITY, PLATFORM_FACT_HELLO_CAPABILITY, PREFLIGHT_CAPABILITY, PREFLIGHT_HELLO_CAPABILITY, MEM_PROPOSAL_CAPABILITY, MEMORY_PROPOSALS_PATH, MemoryProposalsMessage, MemoryProposalsReply, MEM_SYNC_CAPABILITY, MEMORY_SYNC_PATH, MemorySyncMessage, MemorySyncReply, MemorySyncDownReply, MEMORY_SYNC_RESULTS,
  type SignedJob, type StopReason,
} from "@fulcrumaxe/runner-protocol";

/**
 * D#6 RUNNER-WAKE: the wake half of the fake, against the contract the wake route is built to: `GET /api/runner/wake`, an empty body, the
 * runner's usual signature (method, full URI, digest of the empty body; no nonce is spent), `Accept: application/json` (anything else 406), the
 * token as `Authorization: Bearer <token>` and only a token this cloud minted (else 401), and the reply exactly `{epoch, due_at}`. With
 * `enabled` the hello and claim replies carry a grant for a runner whose latest hello listed `wake_v1`. With `oldCloud` the hello refuses
 * `wake_v1` as a cloud built before it does (its capability list is a strict enum: 400 invalid_message, nothing recorded).
 */
/**
 * D#601 MEM-6: the memory-proposals half of the fake, against the contract the real route is built to (packages/runner-cloud memoryProposals.ts): POST on the one path, the runner's
 * signature, a nonce spent once, the STRICT message, the body hash recomputed (400 on any difference), a run this cloud knows (else 403 `run_not_yours`), one that has ended (else 409
 * `run_not_finished`), a hello that listed `mem_proposal_v1` (else 403 `capability_missing`), and a counts-only reply built with the protocol's reply schema. `oldCloud` makes the
 * hello refuse `mem_proposal_v1` (a cloud built before it: 400 invalid_message). `refuse` lists bodies the real intake would refuse (its checks are tested in packages/worker, not faked here);
 * `taken` is every proposal accepted, per run, as the cloud would store it; a second upload for a run is `already_ingested`.
 */
export interface FakeMemory {
  oldCloud: boolean;
  refuse: string[];
  taken: Map<string, Array<{ scope: string; kind: string; body: string }>>;
  /** Answer the next upload with this status and code instead (consumed once). */
  forceError: { status: number; code: string } | undefined;
}

/**
 * D#601 memory sync: the memory-sync half of the fake, against the contract the real route is built to (packages/runner-cloud memorySync.ts): POST on the one path, the runner's signature, a nonce spent once,
 * the STRICT message, a hello that listed `mem_sync_v1` (else 403 `capability_missing`), and a reply built with the protocol's reply schema (names and fixed words, never text). The five-minute limit is the real
 * cloud's database clock, which a fake cannot share without a flaky wait: a test names the 429 it wants (`rateLimitNext`, seconds). `results` says what the real intake would answer for a file name (default `stored`);
 * `taken` is every file this cloud stored, as it would hold it; `unsynced` is the last count it was told. `oldCloud` makes the hello refuse `mem_sync_v1` (a cloud built before it: 400 invalid_message).
 */
export interface FakeMemorySync {
  oldCloud: boolean;
  results: Record<string, (typeof MEMORY_SYNC_RESULTS)[number]>;
  taken: Array<{ name: string; sha256: string; kind: string; body: string; why: string | undefined }>;
  unsynced: number | undefined;
  calls: number;
  rateLimitNext: number | undefined;
  /** The GET (down): what the cloud answers (`memories` as the real route's reply holds them, `not_approved` ids), how many GETs were taken, and a status to answer instead (once) to test the runner's backoff. */
  down: { memories: Array<{ id: string; version: number; kind: string; body: string; why: string | null }>; not_approved: string[]; calls: number; failNext: number | undefined };
}

/**
 * D#845 ON-6c: how this cloud treats the KVM fact. `listed`: a cloud with 1047, which lists `kvm_fact` in its hello reply to a runner that declared `kvm_fact_v1` and takes `facts.kvm`.
 * `unlisted` (default, so a test that is not about the KVM fact sees the reply it always did): a cloud that knows the field but has no column (never lists it). `old`: a cloud built before it, whose strict parse refuses both the `kvm_fact_v1` capability and a `facts.kvm` key
 * with 400 invalid_message and records nothing.
 */
export type FakeKvmCloud = "listed" | "unlisted" | "old";
/** D#845 ON-21b: the same three states for the preflight codes (`preflight_v1` declared, `preflight` listed, `facts.preflight`). */
export type FakePreflightCloud = FakeKvmCloud;
/** D#587 B-7c: the same three states for the platform (`platform_fact_v1` declared, `platform_fact` listed, `facts.platform`). */
export type FakePlatformCloud = FakeKvmCloud;

export interface FakeWake {
  enabled: boolean;
  oldCloud: boolean;
  epoch: number;
  dueAt: number | null;
  pollSeconds: number;
  /** Tokens minted so far; only these are accepted. */
  tokens: string[];
  /** Answer this many wake checks with 503 before answering normally. */
  failNext: number;
}

/**
 * A stand-in for the cloud's hello, claim, heartbeat, events and done routes (runner-cloud's claim, heartbeat and ingestEvents; `done`
 * is not built yet, so its half follows the reply set in runner-protocol/src/replies.ts alone), reached over real HTTP. It
 * refuses what the protocol does not allow, as the real routes do: only POST on the four paths (a run id in the path must be a
 * uuid and equal the body's); the 256 KiB body cap; the RFC 9421 signature, checked with the protocol's `verifyRunnerRequest`
 * for a registered key; the body parsed with the protocol's STRICT message schema (an unlisted key is 400); a nonce spent once on
 * claim, events and done (409 `nonce_reused`); events that do not strictly increase (400 `seq_order`); the fence on heartbeat,
 * events and done (409 stop); an events batch at or below the last accepted `seq` (409 `seq_not_increasing`, nothing stored); a
 * repeat `done` replays its outcome. Every reply body is built with the protocol's reply schema, so the fake cannot send a shape
 * the protocol does not describe. What it cannot do: the database, the 90-second lease clock, and the real `done` route's GitHub checks.
 */
export interface Seen {
  path: string;
  body: unknown;
  nonce: string | undefined;
}

/** A reply the test forces for the next request on a route, built through the reply schemas so it is still a protocol reply. */
export type Forced = { status: number; body: unknown; headers?: Record<string, string> };

interface RunState {
  generation: number;
  over: boolean;
  lastSeq: number;
  stop: StopReason | undefined;
  doneReply: DoneReply | undefined;
  events: LocalOnlyEvent[];
  /** The first event that ended the run, once one has. */
  endedBy: LocalOnlyEvent | undefined;
}

export interface StrictRunnerCloud {
  origin: string;
  seen: Seen[];
  /** Registers the runner key whose signatures are accepted. */
  trust(jwk: Ed25519Jwk): void;
  /** Queues a job for the next claim. */
  enqueue(signed: SignedJob): void;
  /** Forced replies per route name, consumed in order, before any real handling. */
  force: Record<"hello" | "claim" | "heartbeat" | "events" | "done", Forced[]>;
  runs: Map<string, RunState>;
  /** From now on this run's heartbeat, events and done answer the stop. */
  stopRun(runId: string, reason: StopReason): void;
  /** Where the next `done` for a run answers 503 `{retry_after}` and writes nothing: this many times. */
  githubDown: number;
  /** PH-4.10x: when set, every claim hands out a job that has no binding of its own bound to this runner and account at the lease generation it makes (the cloud binds at claim time for a runner at protocol 29). */
  bindClaimsTo: { runnerId: string; accountId: string } | undefined;
  wake: FakeWake;
  memory: FakeMemory;
  memorySync: FakeMemorySync;
  kvmCloud: FakeKvmCloud;
  preflightCloud: FakePreflightCloud;
  platformCloud: FakePlatformCloud;
  /** A cloud from before the newer dependency marks: a batch holding one is refused whole, as its schema would. */
  olderStages: boolean;
  close(): Promise<void>;
}

export const stopBody = (reason: StopReason): Forced => ({ status: 409, body: StopReply.parse({ continue: false, reason }) });
export const retryBody = (seconds: number): Forced => ({ status: 503, body: DoneRetryReply.parse({ retry_after: seconds }) });

const MAX_BODY = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function startStrictRunnerCloud(): Promise<StrictRunnerCloud> {
  const keys = new Set<string>();
  const jwks = new Map<string, Ed25519Jwk>();
  const nonces = new Set<string>();
  const queue: SignedJob[] = [];
  const state: StrictRunnerCloud = {
    origin: "",
    seen: [],
    trust(jwk) {
      keys.add(jwkThumbprint(jwk));
      jwks.set(jwkThumbprint(jwk), jwk);
    },
    enqueue: (signed) => void queue.push(signed),
    force: { hello: [], claim: [], heartbeat: [], events: [], done: [] },
    runs: new Map(),
    stopRun(runId, reason) {
      const run = state.runs.get(runId);
      if (run) run.stop = reason;
    },
    githubDown: 0,
    bindClaimsTo: RIG_IDENTITY,
    wake: { enabled: false, oldCloud: false, epoch: 0, dueAt: null, pollSeconds: 20, tokens: [], failNext: 0 },
    memory: { oldCloud: false, refuse: [], taken: new Map(), forceError: undefined },
    memorySync: { oldCloud: false, results: {}, taken: [], unsynced: undefined, calls: 0, rateLimitNext: undefined, down: { memories: [], not_approved: [], calls: 0, failNext: undefined } },
    kvmCloud: "unlisted",
    preflightCloud: "unlisted",
    platformCloud: "unlisted",
    olderStages: false,
    close: async () => undefined,
  };
  /** Whether the runner's latest accepted hello listed `wake_v1` (the real cloud keeps this in runner_capabilities). */
  let helloAskedWake = false;
  /** Whether the runner's latest accepted hello listed `mem_proposal_v1`. */
  let helloAskedMemory = false;
  let helloAskedSync = false;
  const grant = (): { wake?: WakeGrant } => {
    if (!state.wake.enabled || !helloAskedWake) return {};
    const token = `${randomBytes(24).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
    state.wake.tokens.push(token);
    return { wake: WakeGrant.parse({ token, poll_s: state.wake.pollSeconds, transport: "poll" }) };
  };

  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, code: string): void => send(status, { error: { code, message: code } });
    void (async () => {
      const path = req.url ?? "";
      if (path === "/api/runner/wake") {
        if (req.method !== "GET") return refuse(405, "method_not_allowed");
        const raw = await readBody(req);
        if (!raw || raw.length > 0) return refuse(400, "invalid_message");
        const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]));
        let verified;
        try {
          verified = await verifyRunnerRequest({ method: "GET", url: `${state.origin}${path}`, headers: headers as Record<string, string | undefined>, body: "" }, (keyid) => jwks.get(keyid));
        } catch {
          return refuse(401, "unauthorized");
        }
        if (!keys.has(verified.keyid)) return refuse(401, "unauthorized");
        if (headers.accept !== "application/json") return refuse(406, "not_acceptable");
        const bearer = /^Bearer (\S+)$/.exec(headers.authorization ?? "")?.[1];
        if (bearer === undefined || !state.wake.tokens.includes(bearer)) return refuse(401, "unauthorized");
        state.seen.push({ path, body: undefined, nonce: verified.nonce });
        if (state.wake.failNext > 0) {
          state.wake.failNext -= 1;
          return refuse(503, "unavailable");
        }
        return send(200, { epoch: state.wake.epoch, due_at: state.wake.dueAt });
      }
      if (path === MEMORY_SYNC_PATH) {
        if (req.method !== "POST" && req.method !== "GET") return refuse(405, "method_not_allowed");
        const raw = await readBody(req);
        if (!raw) return refuse(413, "body_too_large");
        const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]));
        let verified;
        try {
          verified = await verifyRunnerRequest({ method: req.method, url: `${state.origin}${path}`, headers: headers as Record<string, string | undefined>, body: raw.toString("utf8") }, (keyid) => jwks.get(keyid));
        } catch {
          return refuse(401, "unauthorized");
        }
        if (!keys.has(verified.keyid)) return refuse(401, "unauthorized");
        if (!verified.nonce || nonces.has(verified.nonce)) return refuse(409, "nonce_reused");
        nonces.add(verified.nonce);
        if (req.method === "GET") {
          // The real GET: no body, the same signature, the hello's capability, two lists (the memories carry their content hash). Not recorded in `seen`, which counts the POSTs.
          if (raw.length > 0) return refuse(400, "invalid_message");
          if (!helloAskedSync) return refuse(403, "capability_missing");
          const down = state.memorySync.down;
          down.calls += 1;
          if (down.failNext !== undefined) {
            const status = down.failNext;
            down.failNext = undefined;
            return refuse(status, "unavailable");
          }
          return send(200, MemorySyncDownReply.parse({ memories: down.memories.map((m) => ({ ...m, content_sha256: createHash("sha256").update(m.body).digest("hex") })), not_approved: down.not_approved }));
        }
        let json: unknown;
        try {
          json = JSON.parse(raw.toString("utf8"));
        } catch {
          // fx-swallow-ok: a body that is not JSON fails the schema parse below as invalid_message
          json = undefined;
        }
        state.seen.push({ path, body: json, nonce: verified.nonce });
        const message = MemorySyncMessage.safeParse(json);
        if (!message.success) return refuse(400, "invalid_message");
        if (!helloAskedSync) return refuse(403, "capability_missing");
        state.memorySync.calls += 1;
        if (state.memorySync.rateLimitNext !== undefined) {
          const retry = state.memorySync.rateLimitNext;
          state.memorySync.rateLimitNext = undefined;
          return send(429, { error: { code: "rate_limited", message: "rate_limited" }, retry_after: retry });
        }
        state.memorySync.unsynced = message.data.unsynced;
        const files = message.data.files.map((f) => {
          const result = state.memorySync.results[f.name] ?? "stored";
          if (result === "stored") state.memorySync.taken.push({ name: f.name, sha256: f.sha256, kind: f.kind, body: f.body, why: f.why });
          return { name: f.name, result, ...(result === "stored" ? { id: randomUUID() } : {}) };
        });
        const count = (pick: (r: string) => boolean): number => files.filter((f) => pick(f.result)).length;
        return send(200, MemorySyncReply.parse({ stored: count((r) => r === "stored"), already_known: count((r) => r === "duplicate" || r === "previously_rejected"), refused: count((r) => r !== "stored" && r !== "duplicate" && r !== "previously_rejected"), files }));
      }
      if (path === MEMORY_PROPOSALS_PATH) {
        if (req.method !== "POST") return refuse(405, "method_not_allowed");
        const raw = await readBody(req);
        if (!raw) return refuse(413, "body_too_large");
        const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]));
        let verified;
        try {
          verified = await verifyRunnerRequest({ method: "POST", url: `${state.origin}${path}`, headers: headers as Record<string, string | undefined>, body: raw.toString("utf8") }, (keyid) => jwks.get(keyid));
        } catch {
          return refuse(401, "unauthorized");
        }
        if (!keys.has(verified.keyid)) return refuse(401, "unauthorized");
        if (!verified.nonce || nonces.has(verified.nonce)) return refuse(409, "nonce_reused");
        nonces.add(verified.nonce);
        let json: unknown;
        try {
          json = JSON.parse(raw.toString("utf8"));
        } catch {
          // fx-swallow-ok: a body that is not JSON fails the schema parse below as invalid_message
          json = undefined;
        }
        state.seen.push({ path, body: json, nonce: verified.nonce });
        if (state.memory.forceError) {
          const { status, code } = state.memory.forceError;
          state.memory.forceError = undefined;
          return refuse(status, code);
        }
        const message = MemoryProposalsMessage.safeParse(json);
        if (!message.success) return refuse(400, "invalid_message");
        if (message.data.proposals.some((p) => createHash("sha256").update(p.body, "utf8").digest("hex") !== p.body_sha256)) return refuse(400, "invalid_message");
        const run = state.runs.get(message.data.run_id);
        if (!run) return refuse(403, "run_not_yours");
        if (!helloAskedMemory) return refuse(403, "capability_missing");
        if (!run.over) return refuse(409, "run_not_finished");
        if (state.memory.taken.has(message.data.run_id)) return send(200, MemoryProposalsReply.parse({ status: "already_ingested", stored: 0, refused: 0 }));
        const accepted = message.data.proposals.filter((p) => !state.memory.refuse.includes(p.body));
        state.memory.taken.set(message.data.run_id, accepted.map(({ scope, kind, body }) => ({ scope, kind, body })));
        return send(200, MemoryProposalsReply.parse({ status: "ingested", stored: accepted.length, refused: message.data.proposals.length - accepted.length }));
      }
      const match = /^\/api\/runner\/(?:(hello|claim|heartbeat)|runs\/([^/]+)\/(events|done))$/.exec(path);
      if (req.method !== "POST" || !match) return refuse(404, "not_found");
      const route = (match[1] ?? match[3]) as "hello" | "claim" | "heartbeat" | "events" | "done";
      const pathRunId = match[2];
      if (pathRunId !== undefined && !UUID.test(pathRunId)) return refuse(404, "not_found");
      const raw = await readBody(req);
      if (!raw) return refuse(413, "body_too_large");
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]));
      let verified;
      try {
        verified = await verifyRunnerRequest({ method: "POST", url: `${state.origin}${path}`, headers: headers as Record<string, string | undefined>, body: raw.toString("utf8") }, (keyid) => jwks.get(keyid));
      } catch {
        return refuse(401, "unauthorized");
      }
      if (!keys.has(verified.keyid)) return refuse(401, "unauthorized");
      if (route !== "heartbeat" && route !== "hello") {
        if (!verified.nonce || nonces.has(verified.nonce)) return refuse(409, "nonce_reused");
        nonces.add(verified.nonce);
      }
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        // fx-swallow-ok: a body that is not JSON fails the schema parse below as invalid_message
        json = undefined;
      }
      state.seen.push({ path, body: json, nonce: verified.nonce });
      const forced = state.force[route].shift();
      if (forced) return send(forced.status, forced.body, forced.headers);

      const schemas = { hello: HelloMessage, claim: ClaimMessage, heartbeat: HeartbeatMessage, events: EventsMessage, done: DoneMessage } as const;
      const message = schemas[route].safeParse(json);
      if (!message.success) return refuse(400, "invalid_message");
      if (route === "events" && state.olderStages && (message.data as { events: LocalOnlyEvent[] }).events.some((e) => (RUNNER_NEWER_STAGES as readonly (string | undefined)[]).includes(e.stage))) return refuse(400, "invalid_message");
      if (route === "hello") {
        const hello = message.data as { capabilities?: string[]; facts?: Record<string, unknown> };
        const askedKvm = (hello.capabilities ?? []).includes(KVM_FACT_HELLO_CAPABILITY);
        const askedPreflight = (hello.capabilities ?? []).includes(PREFLIGHT_HELLO_CAPABILITY);
        const askedPlatform = (hello.capabilities ?? []).includes(PLATFORM_FACT_HELLO_CAPABILITY);
        if (state.platformCloud === "old" && (askedPlatform || (hello.facts !== undefined && "platform" in hello.facts))) return refuse(400, "invalid_message");
        if (state.preflightCloud === "old" && (askedPreflight || (hello.facts !== undefined && "preflight" in hello.facts))) return refuse(400, "invalid_message");
        if (state.kvmCloud === "old" && (askedKvm || (hello.facts !== undefined && "kvm" in hello.facts))) return refuse(400, "invalid_message");
        const asked = ((message.data as { capabilities?: string[] }).capabilities ?? []).includes(WAKE_CAPABILITY);
        if (asked && state.wake.oldCloud) return refuse(400, "invalid_message");
        helloAskedWake = asked;
        const askedMemory = ((message.data as { capabilities?: string[] }).capabilities ?? []).includes(MEM_PROPOSAL_CAPABILITY);
        if (askedMemory && state.memory.oldCloud) return refuse(400, "invalid_message");
        helloAskedMemory = askedMemory;
        const askedSync = ((message.data as { capabilities?: string[] }).capabilities ?? []).includes(MEM_SYNC_CAPABILITY);
        if (askedSync && state.memorySync.oldCloud) return refuse(400, "invalid_message");
        helloAskedSync = askedSync;
        return send(200, HelloReply.parse({ protocol_version: 1, ...grant(), ...(() => {
          const listed = [...(askedKvm && state.kvmCloud === "listed" ? [KVM_FACT_CAPABILITY] : []), ...(askedPreflight && state.preflightCloud === "listed" ? [PREFLIGHT_CAPABILITY] : []), ...(askedPlatform && state.platformCloud === "listed" ? [PLATFORM_FACT_CAPABILITY] : [])];
          return listed.length === 0 ? {} : { capabilities: listed };
        })() }));
      }
      if (route === "claim") {
        // As the real route: a poll that names `sandbox_unavailable` takes no job, whatever is queued, and answers retry_after only.
        if ((message.data as { sandbox_unavailable?: string }).sandbox_unavailable !== undefined) {
          return send(200, ClaimReply.parse({ retry_after: CLAIM_IDLE_RETRY_AFTER_SECONDS, ...grant() }), { "retry-after": String(CLAIM_IDLE_RETRY_AFTER_SECONDS) });
        }
        const next = queue.shift();
        if (!next) return send(200, ClaimReply.parse({ retry_after: CLAIM_IDLE_RETRY_AFTER_SECONDS, ...grant() }), { "retry-after": String(CLAIM_IDLE_RETRY_AFTER_SECONDS) });
        const run = state.runs.get(next.job.run_id) ?? { generation: 0, over: false, lastSeq: -1, stop: undefined, doneReply: undefined, events: [], endedBy: undefined };
        run.generation += 1;
        state.runs.set(next.job.run_id, run);
        const handed = state.bindClaimsTo === undefined || next.binding !== undefined ? next : boundJob(next, { ...state.bindClaimsTo, leaseGeneration: run.generation });
        return send(200, ClaimReply.parse({ signed_job: handed, run_id: next.job.run_id, lease_generation: run.generation, ...grant() }));
      }

      const body = message.data as { run_id: string; lease_generation: number; events?: LocalOnlyEvent[] };
      if (pathRunId !== undefined && pathRunId.toLowerCase() !== body.run_id.toLowerCase()) return refuse(400, "invalid_message");
      const run = state.runs.get(body.run_id);
      const fence = (): StopReason | undefined => (!run || run.generation !== body.lease_generation ? "stale_generation" : run.stop ?? (run.over && route !== "done" ? "run_terminal" : undefined));
      if (route === "done" && run?.doneReply && run.generation === body.lease_generation) return send(200, run.doneReply);
      const stop = fence();
      if (stop) return send(409, StopReply.parse({ continue: false, reason: stop }));
      const lease_expires_at = new Date(Date.now() + 90_000).toISOString();
      if (route === "heartbeat") return send(200, HeartbeatReply.parse({ continue: true, lease_expires_at }));
      if (route === "events") {
        const events = body.events!;
        if (events.some((event, i) => i > 0 && event.seq <= events[i - 1]!.seq)) return refuse(400, "seq_order");
        if (events[0]!.seq <= run!.lastSeq) return send(409, SeqNotIncreasingReply.parse({ continue: true, error: "seq_not_increasing", last_accepted_seq: run!.lastSeq }));
        run!.lastSeq = events[events.length - 1]!.seq;
        run!.events.push(...events);
        // The events that end a run on the real route (usage_limit_reached, credential_mismatch, and run_ended of D#6 R4a-2): the first one
        // stored ends it, and what follows it on any route is answered run_terminal. `endedBy` keeps which one it was, for a test to read.
        const ending = events.find((event) => event.type === "usage_limit_reached" || event.type === "credential_mismatch" || event.type === "run_ended");
        if (ending) {
          run!.over = true;
          run!.endedBy = ending;
        }
        return send(200, EventsReply.parse({ continue: true, accepted: events.length, duplicates: 0, lease_expires_at }));
      }
      if (state.githubDown > 0) {
        state.githubDown -= 1;
        return send(503, DoneRetryReply.parse({ retry_after: 15 }));
      }
      run!.over = true;
      run!.doneReply = DoneReply.parse({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 7 });
      return send(200, run!.doneReply);
    })().catch(() => refuse(500, "internal"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}

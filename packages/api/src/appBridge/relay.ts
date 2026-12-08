import { reportError } from "@fx/telemetry";
import { AppRelayStore, type RelayTarget } from "@fx/db/src/appRelay.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { runnerIsLive } from "@fx/runner-cloud";
import { ApiError, RateLimitedError } from "../errors.js";
import { PgRateLimitStore, type RateLimitStore } from "../ratelimit/store.js";
import type { Pool } from "pg";

/**
 * Forge workspace apps (FA-14): `backend.fetch`, the cloud side of the relay to an app's backend on the installer's machine.
 *
 * It runs after every bridge check (surface, status, install, window hash, op, scope, role, audit record), so it only ever sees a call the person may make. Then, in order, and
 * the first failing step answers: 1 the arguments, 2 the body size, 3 the relay's own rate buckets, 4 the backend and its machine as the cloud's own rows say they are now,
 * 5 the token, 6 the queue, 7 the wake, 8 the wait. Nothing is cached between calls.
 *
 * The states a call can end in are a closed set. Each has one fixed message and nothing from the backend, the runner or an error text is added to it:
 *   - `backend_not_installed`: the install has no backend.
 *   - `backend_unavailable`: the backend is not running as wanted, not isolated for this machine, or the relay could not issue its token.
 *   - `machine_offline`: the machine has not been heard from, so nothing was queued.
 *   - `backend_crashed`: the backend stopped on its own (crashed, over its limits, or failed to start), or ended the call that way.
 *   - `relay_timeout`: the backend did not answer within 25 seconds.
 *   - `relay_queue_full`: too many calls are already waiting on that machine.
 *   - `rate_limited`: the install's or the account's calls per minute, or the install's calls per day, are used up.
 * Two size refusals complete the set: `body_too_large` (request over 1 MB) and `response_too_large` (answer over 4 MB).
 *
 * The signer is not here: packages/api never holds a key (a static test guards it), so `relayDeps.mintToken` is handed in by the web app.
 */
export const RELAY_CALL_SECONDS = 25;
export const RELAY_BODY_MAX_BYTES = 1024 * 1024;
export const RELAY_TOKEN_SECONDS = 120;
/** Waiting calls per machine. */
export const RELAY_QUEUE_CAP = 20;
/** The most of a machine's queue one install may hold, so a backend that never answers cannot starve the others on the machine. */
export const RELAY_INSTALL_QUEUE_SHARE = 5;
export const RELAY_PER_INSTALL_PER_MINUTE = 30;
export const RELAY_PER_ACCOUNT_PER_MINUTE = 120;
export const RELAY_PER_INSTALL_PER_DAY = 5000;

/** None of these is a 5xx: each is the state of the installer's own machine or backend, not a fault of ours, so none is reported as an error event. */
const FAILURES = {
  backend_not_installed: [404, "this app has no backend"],
  backend_unavailable: [409, "this app's backend is not available"],
  machine_offline: [409, "the machine this app's backend runs on is offline"],
  backend_crashed: [409, "this app's backend stopped"],
  relay_timeout: [408, "this app's backend did not answer in time"],
  relay_queue_full: [429, "too many calls are waiting for this app's backend"],
  body_too_large: [413, "the request body is too large"],
  response_too_large: [409, "the backend's answer is too large"],
  invalid_request: [400, "the request is not valid"],
} as const;
export type RelayFailure = keyof typeof FAILURES;
export const relayRefuse = (code: RelayFailure): ApiError => new ApiError(FAILURES[code][0], code, FAILURES[code][1]);

export interface RelayDeps {
  /** Signs the per-call token (audience `fx-app-backend:<install id>`, 120 s). Set by the web app; the default refuses, so an unwired deployment answers `backend_unavailable`. */
  mintToken(c: { userId: string; accountId: string; appId: string; installId: string }): Promise<string>;
  /** Tells the account's runners there is work (push, not poll). Never throws. */
  wake(accountId: string): Promise<void>;
  store(pool: Pool): RateLimitStore;
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** How often the open request looks at its own row. */
  pollMs: number;
  /** Test seam: replaces the figures above. */
  limits?: { queueCap: number; installCap?: number; install: number; account: number; day: number };
}
export const relayDeps: RelayDeps = {
  mintToken: () => Promise.reject(new Error("app relay: no token signer is wired")),
  wake: (accountId) => markRunnerWork(accountId),
  store: (pool) => new PgRateLimitStore(pool),
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs: 150,
};

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
/** A path and optional query in URL characters only, starting with one slash, with no `.` or `..` segment, no fragment and no authority. */
const PATH = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]*(?:\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;
const dotSegment = (path: string): boolean => path.split("?")[0]!.split("/").some((s) => /^(?:\.|%2e){1,2}$/i.test(s));
/** A `%` that does not start a two-digit escape. Paths are never decoded: `%2F` stays as written. */
const STRAY_PERCENT = /%(?![0-9A-Fa-f]{2})/;

export interface RelayArgs {
  method: (typeof METHODS)[number];
  path: string;
  body: Buffer | null;
}
/** The arguments are exactly `{method, path, body?}`; anything else, or a body on a GET, is `invalid_request`. A body is text, at most 1 MB as UTF-8. */
export function parseRelayArgs(args: Record<string, unknown>): RelayArgs {
  if (Object.keys(args).some((k) => k !== "method" && k !== "path" && k !== "body")) throw relayRefuse("invalid_request");
  const { method, path, body } = args;
  if (typeof method !== "string" || !(METHODS as readonly string[]).includes(method)) throw relayRefuse("invalid_request");
  if (typeof path !== "string" || path.length > 2048 || !PATH.test(path) || STRAY_PERCENT.test(path) || path.split("?")[0]!.includes("//") || dotSegment(path)) throw relayRefuse("invalid_request");
  if (body !== undefined && typeof body !== "string") throw relayRefuse("invalid_request");
  if (body !== undefined && method === "GET") throw relayRefuse("invalid_request");
  const bytes = body === undefined ? null : Buffer.from(body, "utf8");
  if (bytes !== null && bytes.byteLength > RELAY_BODY_MAX_BYTES) throw relayRefuse("body_too_large");
  return { method: method as RelayArgs["method"], path, body: bytes };
}

/** What the backend's row says about whether a call may be queued now. Null means go ahead. Pure. */
export function relayRefusalFor(t: RelayTarget | null, now: Date): RelayFailure | null {
  if (t === null) return "backend_not_installed";
  if (t.desired !== "running" || t.isolation !== "allowed") return "backend_unavailable";
  if (!runnerIsLive({ lastSeenAt: t.lastSeenAt, wakeCapable: t.wakeCapable }, now)) return "machine_offline";
  if (t.reportedState === "crashed" || t.reportedState === "resource_abuse" || t.reportedState === "failed") return "backend_crashed";
  if (t.reportedState !== "running") return "backend_unavailable";
  return null;
}

export interface RelayCall {
  installId: string;
  appId: string;
  userId: string;
  accountId: string;
  args: Record<string, unknown>;
}
export interface RelayResult {
  status: number;
  content_type: string | null;
  /** The backend's answer body, base64: it is bytes, and an app decodes it as it knows its own backend's format. */
  body_base64: string;
}

/** The install's and the account's per-minute buckets. Charged together, so a refused call counts too. */
async function chargeRelayBuckets(pool: Pool, call: RelayCall): Promise<number | null> {
  const lim = relayDeps.limits ?? { queueCap: RELAY_QUEUE_CAP, install: RELAY_PER_INSTALL_PER_MINUTE, account: RELAY_PER_ACCOUNT_PER_MINUTE, day: RELAY_PER_INSTALL_PER_DAY };
  const store = relayDeps.store(pool);
  return withTenant(pool, call.accountId, async (client) => {
    const own = await store.checkAndIncrement(`session:${call.accountId}:app-relay-${call.installId.toLowerCase()}:w60`, lim.install, client, 60);
    const acct = await store.checkAndIncrement(`session:${call.accountId}:app-relay:w60`, lim.account, client, 60);
    return own.allowed && acct.allowed ? null : Math.max(own.allowed ? 0 : own.retryAfterSeconds, acct.allowed ? 0 : acct.retryAfterSeconds);
  });
}

export async function relayFetch(pool: Pool, call: RelayCall): Promise<RelayResult> {
  const lim = relayDeps.limits ?? { queueCap: RELAY_QUEUE_CAP, install: RELAY_PER_INSTALL_PER_MINUTE, account: RELAY_PER_ACCOUNT_PER_MINUTE, day: RELAY_PER_INSTALL_PER_DAY };
  const args = parseRelayArgs(call.args);
  const wait = await chargeRelayBuckets(pool, call);
  if (wait !== null) throw new RateLimitedError(wait);
  const tenant = <T>(fn: (store: AppRelayStore) => Promise<T>): Promise<T> => withTenant(pool, call.accountId, call.userId, (c) => fn(new AppRelayStore(c)));

  const target = await tenant((s) => s.target(call.installId));
  const refusal = relayRefusalFor(target, relayDeps.now());
  if (refusal !== null || target === null) throw relayRefuse(refusal ?? "backend_not_installed");

  let token: string;
  try {
    token = await relayDeps.mintToken({ userId: call.userId, accountId: call.accountId, appId: call.appId, installId: call.installId });
  } catch (err) {
    reportError(err, { stage: "app_relay.token" });
    throw relayRefuse("backend_unavailable");
  }
  const queued = await tenant((s) => s.enqueue(call.installId, { method: args.method, path: args.path, body: args.body, token, generation: target.generation, userId: call.userId, queueCap: lim.queueCap, installCap: lim.installCap ?? RELAY_INSTALL_QUEUE_SHARE, dayCap: lim.day }));
  if ("refusal" in queued) {
    if (queued.refusal === "rate_limited") throw new RateLimitedError(3600);
    throw relayRefuse(queued.refusal);
  }
  await relayDeps.wake(call.accountId);

  // Whatever the way out, an ended call is removed once its result has been read, so no request or answer body outlives the call.
  try {
    const deadline = relayDeps.now().getTime() + RELAY_CALL_SECONDS * 1000;
    for (;;) {
      const answer = await tenant((s) => s.wait(queued.id));
      if (answer === null) throw relayRefuse("backend_unavailable");
      if (answer.state === "answered") {
        if (answer.error !== null) throw relayRefuse(answer.error);
        if (answer.status === null) throw relayRefuse("backend_unavailable");
        return { status: answer.status, content_type: answer.contentType, body_base64: (answer.body ?? Buffer.alloc(0)).toString("base64") };
      }
      if (answer.state !== "queued") throw relayRefuse(answer.state === "timed_out" ? "relay_timeout" : "backend_unavailable");
      if (relayDeps.now().getTime() >= deadline) {
        // Ended here, token removed. One last look: an answer that landed as the time ran out is still the answer.
        await tenant((s) => s.cancel(queued.id, "timed_out"));
        const last = await tenant((s) => s.wait(queued.id));
        if (last?.state === "answered" && last.error === null && last.status !== null) return { status: last.status, content_type: last.contentType, body_base64: (last.body ?? Buffer.alloc(0)).toString("base64") };
        throw relayRefuse("relay_timeout");
      }
      await relayDeps.sleep(relayDeps.pollMs);
    }
  } finally {
    await tenant((st) => st.done(queued.id)).catch((err: unknown) => reportError(err, { stage: "app_relay.cleanup" }));
  }
}

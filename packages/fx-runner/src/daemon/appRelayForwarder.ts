/**
 * Forge FA-15: the runner's relay forwarder. It takes the calls the cloud queued for this runner's backends (`appRelayClaim`), hands each to the backend over that install's runner-owned socket and answers with what came back.
 *
 * What it will and will not do, per call, in this order (the first failing check answers with a closed word and nothing is sent to any backend):
 *   1. the install is one this runner STARTED and has running now, at the generation the call names (`servable`, read from the host's own table, never from the call);
 *   2. the token names this install's backend and no other: its audience is exactly `fx-app-backend:<install>`, its `inst` is the install, and it has not run out. The runner does not hold the key and does not verify the
 *      signature: the backend does, against the published key. This check is about delivery, so a call for install A is never handed to install B even if the cloud's row were wrong;
 *   3. the path is URL characters only, starts with one slash, has no dot segment (spelled out or percent-encoded) and is sent exactly as given: `%2F` is never decoded, nothing is joined or normalised;
 *   4. the request body is within the route's cap (a default, with named exceptions), else the runner answers 413 itself and sends nothing.
 * The socket path is derived from the install's UUID alone (`<state>/app-backends/<id>/run/app.conn`) and validated against the state directory, so two installs on one machine have two disjoint sockets and no call can name one.
 *
 * What goes back: the status, the content type and the body. NO other header of the backend's reply has a field to travel in, so a `Set-Cookie` or a hop-by-hop header (`Connection`, `Keep-Alive`, `Transfer-Encoding`,
 * `Upgrade`, `Proxy-*`, `TE`, `Trailer`) cannot reach the front end by any path; `answerHeaders` is the one place that says so. A reply over 4 MiB, a dead socket and a status outside 200 to 599 are closed error words.
 * The token is sent to the backend as a bearer credential and is never logged, answered or kept; the cloud removed it from its own row when it handed it over.
 */
import path from "node:path";
import { APP_BACKEND_TOKEN_AUDIENCE, APP_RELAY_ANSWER_MAX_BYTES, APP_RELAY_REQUEST_MAX_BYTES, appBackendDataDir, type AppRelayAnswerRequest, type AppRelayClaimedCall } from "@fulcrumaxe/runner-protocol";
import type { UnixRequester } from "../appRelay/unixHttp.js";
import { validateSocketPath } from "./appBackendSocket.js";
import type { RunnerClient } from "./client.js";
import type { WakeMode } from "./wake.js";

/** The most a request body may be unless its route is named in `routeCaps`: what the cloud's own bridge route accepts today. */
export const RELAY_DEFAULT_BODY_CAP = 256 * 1024;
const PATH_SHAPE = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]*(?:\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;
const dotSegment = (target: string): boolean => target.split("?")[0]!.split("/").some((s) => /^(?:\.|%2e){1,2}$/i.test(s));
export const relayPathOk = (target: string): boolean => target.length <= 2048 && PATH_SHAPE.test(target) && !dotSegment(target);

/** The one header an answer keeps: its content type, as a printable line within the cloud's limit. Everything else the backend sent is dropped, whatever its name. */
export function answerHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): { content_type?: string } {
  const raw = headers["content-type"];
  const value = typeof raw === "string" ? raw : undefined;
  return value !== undefined && value.length > 0 && value.length <= 200 && /^[\x20-\x7e]+$/.test(value) ? { content_type: value } : {};
}

/** The audience and install a token claims, read WITHOUT checking its signature; undefined for anything that is not a three-part token with a JSON payload. */
export function tokenClaims(token: string): { aud: string | undefined; inst: string | undefined; exp: number | undefined } | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    const aud = Array.isArray(claims["aud"]) && claims["aud"].length === 1 ? claims["aud"][0] : claims["aud"];
    return { aud: typeof aud === "string" ? aud : undefined, inst: typeof claims["inst"] === "string" ? claims["inst"] : undefined, exp: typeof claims["exp"] === "number" ? claims["exp"] : undefined };
  } catch {
    // fx-swallow-ok: not a token; the call is refused as backend_unavailable and nothing of the text is kept
    return undefined;
  }
}

export interface RelayForwarderDeps {
  stateDir: string;
  client: Pick<RunnerClient, "appRelayClaim" | "appRelayAnswer">;
  /** The installs this runner started and has running now, with their generation. */
  servable(): ReadonlyMap<string, number>;
  request: UnixRequester;
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  say(line: string): void;
  signal: AbortSignal;
  /** Body caps by exact path (no query), in bytes, up to the relay's own 1 MiB. */
  routeCaps?: Readonly<Record<string, number>>;
  /** One check of the cloud's database-free wake route, made by the forwarder itself (never read from the main claim loop, whose own checks stop while it holds a job or its gate is shut). The account's wake epoch, or null when there is no grant or the check failed. */
  wakeCheck(): Promise<number | null>;
  timing?: { checkMs?: number; safetyMs?: number; noWakeMs?: number; noWakeSlowMs?: number; noWakeGraceMs?: number; idleMs?: number; requestMs?: number };
}
export interface RelayForwarder {
  /** Handles one claimed call to its answer (used by the loop and by tests). */
  handle(call: AppRelayClaimedCall): Promise<AppRelayAnswerRequest>;
  /** Runs the claim loop until the signal aborts, then waits for the calls in hand. */
  run(): Promise<void>;
}

const REFUSED: AppRelayAnswerRequest = { error: "backend_unavailable" };

export function createRelayForwarder(deps: RelayForwarderDeps): RelayForwarder {
  const timing = { checkMs: 1500, safetyMs: 60_000, noWakeMs: 5000, noWakeSlowMs: 60_000, noWakeGraceMs: 120_000, idleMs: 2000, requestMs: 20_000, ...deps.timing };
  const closed = (event: string, installId: string): void => deps.say(`fx-runner: app relay ${installId}: ${event}`);
  // A named cap can only RAISE the default (never lower it), and it is looked up by the raw path the backend is sent, so `/a%2Fb` and `/a/b` are two different routes and neither can borrow the other's cap.
  const capFor = (target: string): number => Math.min(Math.max(deps.routeCaps?.[target.split("?")[0]!] ?? 0, RELAY_DEFAULT_BODY_CAP), APP_RELAY_REQUEST_MAX_BYTES);

  async function handle(call: AppRelayClaimedCall): Promise<AppRelayAnswerRequest> {
    const install = call.install_id.toLowerCase();
    // 1. Only an install this runner started, running now, at this generation.
    if (deps.servable().get(install) !== call.generation) return (closed("refused (not served)", install), REFUSED);
    // 2. Only a token for this install's backend.
    const claims = tokenClaims(call.token);
    if (claims === undefined || claims.aud !== APP_BACKEND_TOKEN_AUDIENCE(install) || claims.inst?.toLowerCase() !== install || claims.exp === undefined || claims.exp * 1000 <= deps.now()) return (closed("refused (token)", install), REFUSED);
    // 3. The path as the person's window wrote it, checked and then sent untouched.
    if (!relayPathOk(call.path)) return (closed("refused (path)", install), REFUSED);
    const body = call.body_base64 === null ? null : Buffer.from(call.body_base64, "base64");
    // 4. The route's body cap: the runner answers for itself and sends nothing.
    if (body !== null && body.length > capFor(call.path)) return (closed("refused (body over the route's cap)", install), { status: 413 });
    let socketPath: string;
    try {
      socketPath = validateSocketPath(path.join(appBackendDataDir(deps.stateDir, install), "run", "app.conn"), deps.stateDir);
    } catch {
      // fx-swallow-ok: a socket path that does not validate is a refusal with a closed word; the path is not repeated
      return (closed("refused (socket)", install), REFUSED);
    }
    const reply = await deps.request({
      socketPath,
      method: call.method,
      path: call.path,
      headers: { host: "localhost", authorization: `Bearer ${call.token}`, connection: "close", ...(body === null ? {} : { "content-type": "application/json", "content-length": String(body.length) }) },
      body,
      maxBytes: APP_RELAY_ANSWER_MAX_BYTES,
      timeoutMs: timing.requestMs,
    });
    if (reply.kind === "too_large") return { error: "response_too_large" };
    if (reply.kind === "error") return { error: reply.reason === "unreachable" ? "backend_crashed" : "backend_unavailable" };
    if (reply.status < 200 || reply.status > 599) return { error: "backend_crashed" };
    return { status: reply.status, ...answerHeaders(reply.headers), ...(reply.body.length === 0 ? {} : { body_base64: reply.body.toString("base64") }) };
  }

  const inFlight = new Set<Promise<void>>();
  async function serve(call: AppRelayClaimedCall): Promise<void> {
    const answer = await handle(call).catch((): AppRelayAnswerRequest => REFUSED);
    // One more try on a failed send; a call that is not answered runs out its own 30 seconds.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sent = await deps.client.appRelayAnswer(call.call_id, answer).catch(() => ({ kind: "error" as const, status: 0 }));
      if (sent.kind === "recorded") return;
      await deps.wait(500, deps.signal);
    }
  }

  /**
   * Claims when there is a reason to, never on a timer of its own: (1) an install just became servable (a call may already wait), (2) the wake epoch moved (the cloud marks runner work after it queues a call), (3) the slow
   * safety claim came round (a lost wake costs at most `safetyMs`), (4) the last claim brought calls, so it drains until a claim comes back empty. The wake route is database-free and is asked by this loop itself every `checkMs`
   * while an install runs, so a runner that holds a job, or whose claim gate is shut, still hears a call within a couple of seconds. With no wake answer a runner claims every `noWakeMs` for `noWakeGraceMs`, then once a
   * `noWakeSlowMs` until the wake route answers again.
   */
  const run = async (): Promise<void> => {
    let idle = true;
    let drain = false;
    let claimedEpoch: number | null | undefined;
    let claimedAt = 0;
    let wakeSeenAt = deps.now();
    while (!deps.signal.aborted) {
      // A runner with nothing running claims nothing: there is no backend a call could be for.
      if (deps.servable().size === 0) {
        idle = true;
        wakeSeenAt = deps.now();
        await deps.wait(timing.idleMs, deps.signal);
        continue;
      }
      // At most 8 calls in hand: when they are all out, the loop waits for one to finish before it takes more.
      if (inFlight.size >= 8) {
        await Promise.race([...inFlight]);
        continue;
      }
      const epoch = await deps.wakeCheck().catch(() => null);
      const nowMs = deps.now();
      if (epoch !== null) wakeSeenAt = nowMs;
      else if (nowMs < wakeSeenAt) wakeSeenAt = nowMs;
      const every = epoch !== null ? timing.safetyMs : nowMs - wakeSeenAt < timing.noWakeGraceMs ? timing.noWakeMs : timing.noWakeSlowMs;
      const due = idle || drain || epoch !== claimedEpoch || nowMs - claimedAt >= every || nowMs < claimedAt;
      if (!due) {
        await deps.wait(timing.checkMs, deps.signal);
        continue;
      }
      idle = false;
      claimedEpoch = epoch;
      claimedAt = nowMs;
      const claimed = await deps.client.appRelayClaim().catch(() => ({ kind: "error" as const, status: 0 }));
      if (claimed.kind !== "calls") {
        drain = false;
        claimedEpoch = undefined;
        await deps.wait(timing.idleMs, deps.signal);
        continue;
      }
      drain = claimed.calls.length > 0;
      for (const call of claimed.calls) {
        const work = serve(call).finally(() => void inFlight.delete(work));
        inFlight.add(work);
      }
    }
    await Promise.allSettled([...inFlight]);
  };

  return { handle, run };
}

/** The named per-route body caps, by the raw path the backend is sent (no query). None is named yet: every route has the default until an app declares one. A cap here can only raise the default, up to the relay's own 1 MiB. */
export const RELAY_ROUTE_CAPS: Readonly<Record<string, number>> = Object.freeze({});

/**
 * The forwarder's own wake check: asks the database-free wake route with the grant the runner holds (the route's dependencies have no pool, so this adds no database work) and answers the epoch, or null when there is no grant,
 * the runner has fallen back to plain claims, or the check failed. It does not touch the main loop's wake state.
 */
export function relayWakeCheck(client: Pick<RunnerClient, "wake">, mode: () => WakeMode): () => Promise<number | null> {
  return async () => {
    const m = mode();
    if (m.kind !== "poll") return null;
    const reply = await client.wake(m.grant.token);
    return reply.kind === "wake" ? reply.epoch : null;
  };
}

/**
 * Forge FA-12b3b: the app backend host as the daemon runs it. This is the glue `run.ts` calls: it builds the host over the real supervisor, checks the service limits before the first start, keeps the offline lease and the 6-hour
 * sweep, turns the desired-list digest of a claim or heartbeat reply into a reconcile, and ends every service when the runner is told to stop.
 *
 * Nothing here probes or starts anything until a start job arrives, and a runner that does not advertise `app_backend_v1` never receives one (appBackendAdvertise.ts), so a runner as built today does none of it.
 */
import { randomBytes } from "node:crypto";
import type { AppBackendJob } from "@fulcrumaxe/runner-protocol";
import type { ServiceLimitProbe } from "../sandbox/serviceProbe.js";
import { createAppBackendGenerations, type AppBackendGenerations } from "./appBackendGate.js";
import { SWEEP_EVERY_MS, createSweeper } from "./appBackendFiles.js";
import { SHUTDOWN_BUDGET_MS, startOfflineLease, shutdownServices, type OfflineLease } from "./appBackendLifecycle.js";
import { createAppBackendHost, type AppBackendHost, type AppBackendHostDeps, type SuperviseInput } from "./appBackendService.js";
import { createServiceSupervisor, type ServiceSupervisor } from "./appBackendSupervisor.js";
import { realSupervisorPorts, waitFor } from "./appBackendSpawn.js";
import { JWKS_REFRESH_EVERY_MS, jwksDir, type JwksSnapshot, type KidRefresh } from "./appBackendJwks.js";
import type { GitCapture } from "./git.js";
import type { UnixRequester } from "../appRelay/unixHttp.js";
import { createRelayForwarder, type RelayForwarderDeps } from "./appRelayForwarder.js";

/**
 * Whether this machine holds an engine session or project, as a marketplace app's start must see it. The start is itself a tracked job, so the jobs in hand are counted without the app jobs being handled right now
 * (`ownJobs`): at admission, at spawn and at a restart outside any job the answer is then the same for the same machine.
 */
export function engineBusyForApps(facts: { sessions: number; jobsInHand: number; ownJobs: number; leaseHolding: boolean }): boolean {
  return facts.sessions > 0 || facts.jobsInHand - facts.ownJobs > 0 || facts.leaseHolding;
}

export type LimitsOk = Extract<ServiceLimitProbe, { ok: true }>;

export interface AppBackendRuntimeDeps {
  stateDir: string;
  client: AppBackendHostDeps["client"];
  engine: AppBackendHostDeps["engine"];
  /** `ownJobs`: how many app backend jobs are being handled now (each one is a tracked job the caller must not count against the machine). */
  engineBusy(ownJobs: number): boolean;
  totalMemoryMb(): number;
  now(): number;
  say(line: string): void;
  /** Aborts when the runner is told to stop (SIGINT or SIGTERM). */
  stopped: AbortSignal;
  /** The service-limit probe on this machine, asked afresh each call. */
  probeLimits(): Promise<ServiceLimitProbe>;
  /** Builds and starts one supervisor over the probe's answer. */
  supervise(input: SuperviseInput, limits: LimitsOk): ServiceSupervisor;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** FA-13d: the runner's copy of the cloud's signing keys. Without it no start is possible. */
  jwks?: JwksSnapshot;
  /** Whether the refresh loop (at start, then every 6 hours) runs now. The build passes the same switch that advertises the capability, so a runner that does not host backends never fetches the keys; a start still refreshes when it needs to. Default true. */
  jwksLoop?: boolean;
  /** Forge FA-15: the relay forwarder. Absent, none runs. It claims nothing until an install it started is running, so a runner that starts no backend never calls the relay routes. */
  relay?: { client: RelayForwarderDeps["client"]; request: UnixRequester; wakeCheck: RelayForwarderDeps["wakeCheck"]; routeCaps?: RelayForwarderDeps["routeCaps"]; timing?: RelayForwarderDeps["timing"] };
  /** Only a test sets these; the real ones are the defaults. */
  timing?: { sweepEveryMs?: number; leaseMs?: number; leaseCheckMs?: number; budgetMs?: number; reportMs?: number; reprobeMs?: number; jwksEveryMs?: number };
}

export interface AppBackendRuntime {
  host: AppBackendHost;
  generations: AppBackendGenerations;
  /** The busy answer the host itself uses (for the dispatcher's own refusal path). */
  engineBusy(): boolean;
  /** Memory the services and admitted starts hold, in bytes: taken off what a claim or the host load sees as free. */
  reservedBytes(): number;
  /** Told of every verified claim or heartbeat reply, with its desired-list digest when it carried one. */
  onReply(digest: string | undefined): void;
  /** FA-13d: for a relay call whose token names a key id the snapshot lacks; at most one fetch a minute. */
  refreshIfUnknownKid(kid: string): Promise<KidRefresh>;
  /** Ends every service within the shutdown budget, then reports. Once only: later calls answer the first. */
  shutdown(): Promise<{ empty: boolean }>;
  close(): void;
}

/** The real supervisor over the machine's tools: what `run.ts` passes as `supervise`. */
export function realSupervise(ctx: { stateDir: string; uid: number | undefined; capture: GitCapture; say(line: string): void; /** The cloud web origin: the `iss` the service expects. */ issuer?: string }): AppBackendRuntimeDeps["supervise"] {
  const tag = `r${randomBytes(3).toString("hex")}`;
  return (input, limits) =>
    createServiceSupervisor(
      { job: input.job, stateDir: ctx.stateDir, tools: limits.tools, runtime: limits.runtime, runtimeDir: limits.runtimeDir, disableUserns: limits.disableUserns, secrets: input.secrets, tag, report: input.report, beforeRestart: input.beforeRestart, ...(ctx.issuer === undefined ? {} : { jwks: { dir: jwksDir(ctx.stateDir), issuer: ctx.issuer } }) },
      realSupervisorPorts({ systemctl: limits.tools.systemctl, runtimeDir: limits.runtimeDir, capture: ctx.capture, ...(ctx.uid === undefined ? {} : { uid: ctx.uid }) }, ctx.say, ctx.stateDir),
    );
}

export function createAppBackendRuntime(deps: AppBackendRuntimeDeps): AppBackendRuntime {
  const wait = deps.wait ?? waitFor;
  const timing = deps.timing ?? {};
  const generations = createAppBackendGenerations();
  const ending = new AbortController();
  let limits: LimitsOk | undefined;
  let probedAt = Number.NEGATIVE_INFINITY;
  /** The limits are read again at most every 6 hours while they hold, and at the next start while they do not. */
  let probing: Promise<void> | undefined;
  /** One probe at a time: starts that arrive together share it. */
  function ensureLimits(): Promise<void> {
    if (limits !== undefined && deps.now() - probedAt < (timing.reprobeMs ?? SWEEP_EVERY_MS)) return Promise.resolve();
    probing ??= (async () => {
      // fx-swallow-ok: a probe that throws is the same as one that fails; the start is refused and the reason is logged below
      const probed = await deps.probeLimits().catch(() => undefined);
      limits = probed?.ok === true ? probed : undefined;
      if (limits !== undefined) probedAt = deps.now();
      else deps.say(`fx-runner: app backends are off (${probed?.ok === false ? probed.reason : "the limit probe failed"})`);
    })().finally(() => void (probing = undefined));
    return probing;
  }
  const inner = createAppBackendHost({
    stateDir: deps.stateDir,
    client: deps.client,
    generations,
    engine: deps.engine,
    engineBusy: () => deps.engineBusy(inflight.size),
    limitsEnforced: () => limits !== undefined,
    ...(deps.jwks === undefined ? {} : { ensureJwks: () => (deps.jwks as JwksSnapshot).ensureFresh() }),
    totalMemoryMb: deps.totalMemoryMb,
    now: deps.now,
    say: deps.say,
    supervise: (input) => {
      if (closed) throw new Error("the runner is stopping");
      return deps.supervise(input, limits as LimitsOk);
    },
  });
  /** Set when the runner is told to stop: no job is taken and no supervisor is built after it. */
  let closed = false;
  const inflight = new Set<Promise<void>>();
  const host: AppBackendHost = {
    ...inner,
    handle(job: AppBackendJob) {
      if (closed) return Promise.resolve();
      const work = (async () => {
        if (job.kind === "app_backend_start") await ensureLimits();
        await inner.handle(job);
      })();
      inflight.add(work);
      void work.then(() => inflight.delete(work), () => inflight.delete(work));
      return work;
    },
  };

  const lease: OfflineLease = startOfflineLease({
    now: deps.now,
    wait,
    say: deps.say,
    ...(timing.leaseMs === undefined ? {} : { leaseMs: timing.leaseMs }),
    ...(timing.leaseCheckMs === undefined ? {} : { checkMs: timing.leaseCheckMs }),
    // Stopped with no report; it counts as done only when every scope was confirmed empty.
    stopAll: async () => {
      const ended = await shutdownServices(inner.supervisors(), { wait, flushReports: async () => undefined, ...(timing.budgetMs === undefined ? {} : { budgetMs: timing.budgetMs }), reportMs: 0 });
      if (!ended.empty) throw new Error("a scope was not confirmed empty");
    },
  });

  const sweep = createSweeper(deps.say);
  void (async () => {
    while (!ending.signal.aborted) {
      // fx-swallow-ok: the sweeper logs each install it cannot remove itself; a pass that fails as a whole is tried again at the next period
      await sweep({ stateDir: deps.stateDir, desired: generations.desiredIds(), busy: inner.busyIds(), nowMs: deps.now() }).catch(() => undefined);
      await wait(timing.sweepEveryMs ?? SWEEP_EVERY_MS, ending.signal);
    }
  })();

  // FA-13d: the keys are fetched when the runner starts and again every 6 hours (a failure keeps the last good file and is tried again at the next period or the next start).
  if (deps.jwks !== undefined && deps.jwksLoop !== false) {
    const jwks = deps.jwks;
    void (async () => {
      while (!ending.signal.aborted) {
        // fx-swallow-ok: a refresh that fails is logged by the snapshot itself; the last good file stays
        await jwks.refresh().catch(() => undefined);
        await wait(timing.jwksEveryMs ?? JWKS_REFRESH_EVERY_MS, ending.signal);
      }
    })();
  }

  if (deps.relay !== undefined) {
    void createRelayForwarder({ stateDir: deps.stateDir, client: deps.relay.client, servable: () => inner.servable(), request: deps.relay.request, now: deps.now, wait, say: deps.say, signal: ending.signal, wakeCheck: deps.relay.wakeCheck, ...(deps.relay.routeCaps === undefined ? {} : { routeCaps: deps.relay.routeCaps }), ...(deps.relay.timing === undefined ? {} : { timing: deps.relay.timing }) }).run();
  }

  // One reconcile at a time; a digest that arrives meanwhile is applied right after (the host skips one it already has).
  let reconciling = false;
  let queued: string | undefined;
  function reconcile(digest: string): void {
    if (reconciling) return void (queued = digest);
    reconciling = true;
    void inner
      .reconcile(digest)
      .catch(() => deps.say("fx-runner: app backend reconcile failed"))
      .finally(() => {
        reconciling = false;
        const next = queued;
        queued = undefined;
        if (next !== undefined && !ending.signal.aborted) reconcile(next);
      });
  }

  let shutting: Promise<{ empty: boolean }> | undefined;
  const shutdown = (): Promise<{ empty: boolean }> => {
    closed = true;
    ending.abort();
    lease.close();
    // The services that exist are stopped first, at once; starts already past admission are waited for beside that (they cannot build a supervisor now), within the budget; then any supervisor built meanwhile is stopped. Total stays near one budget.
    shutting ??= (async () => {
      const budget = timing.budgetMs ?? SHUTDOWN_BUDGET_MS;
      const noReports = { wait, flushReports: async () => undefined, reportMs: 0, budgetMs: budget };
      const existing = inner.supervisors();
      const waiting = new AbortController();
      const [first] = await Promise.all([shutdownServices(existing, noReports), Promise.race([Promise.allSettled([...inflight]), wait(budget, waiting.signal)])]);
      waiting.abort();
      const late = await shutdownServices(inner.supervisors().filter((sv) => !existing.includes(sv)), { wait, flushReports: () => inner.flushReports(), ...(timing.reportMs === undefined ? {} : { reportMs: timing.reportMs }), budgetMs: budget });
      return { empty: first.empty && late.empty };
    })();
    return shutting;
  };
  // The runner is told to stop: every service ends now, beside whatever else the daemon is winding down.
  deps.stopped.addEventListener("abort", () => void shutdown(), { once: true });
  if (deps.stopped.aborted) void shutdown();

  return {
    host,
    generations,
    engineBusy: () => deps.engineBusy(inflight.size),
    reservedBytes: () => inner.reservedMemoryMb() * 1024 * 1024,
    onReply(digest) {
      lease.verified();
      if (digest !== undefined) reconcile(digest);
    },
    refreshIfUnknownKid: async (kid) => (deps.jwks === undefined ? "unknown" : deps.jwks.refreshIfUnknownKid(kid)),
    shutdown,
    close() {
      ending.abort();
      lease.close();
    },
  };
}

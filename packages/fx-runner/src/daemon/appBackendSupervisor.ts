/**
 * Forge FA-12b1: the supervisor of ONE persistent app backend. It starts the install through the launch chain FA-12a builds, hands it the runner-owned listening socket as descriptor 3,
 * drains its output into a fixed ring (nothing is ever written or sent), watches it, restarts it with a backoff and a cap, and ends it whole.
 *
 * What it reports, as closed states and codes: `starting` at each spawn; `running` once the process has lived 5 seconds and answers `GET /.well-known/fx-health` over the socket with a 2xx within 30 seconds (else `failed`
 * / `start_failed`, counted as an exit); `crashed` at the cap with the last exit's code; `resource_abuse` (sustained CPU: `resource_limit`; disk over the limit or too many entries: `disk_full`),
 * which is never restarted; `stopped` after a stop. A report goes out only when the state or code changes.
 *
 * It owns no policy that depends on the cloud: the signed list, the bundle's files, the secrets pull and the local refusals are the caller's (FA-12b2/b3). The caller passes `beforeRestart` for
 * the checks that must hold again before each restart; a refusal there ends the service with that report.
 *
 * Time, waiting, the process, the socket and the file system are ports, so every rule here is tested with a fake clock; the real ports are in appBackendSpawn.ts.
 */
import type { AppBackendStateReport } from "@fulcrumaxe/runner-protocol";
import { serviceDirs, serviceLaunch, serviceUnit, type ServiceRuntime, type ServiceSecret, type ServiceStartJob, type ServiceTools } from "../sandbox/serviceSandbox.js";
import type { ScopeControl } from "../sandbox/serviceScope.js";
import { CPU_SAMPLE_MS, DISK_POLL_MS, createCpuWatch, createTail, diskUsage, paceGc, unlinkedUsage, type DiskUsage, type Tail } from "./appBackendMonitors.js";
import { createRestartPolicy } from "./appBackendRestart.js";
import path from "node:path";

export const HEALTH_AFTER_MS = 5_000;
export const HEALTH_WINDOW_MS = 30_000;
export const TERM_GRACE_MS = 10_000;
const KILL_CONFIRM_MS = 5_000;
/** The most one poll's scan may hold the scope frozen (FU-637): the freeze taking hold and the whole scan, together. A scan that does not finish is `blind`. */
export const SCAN_FREEZE_MS = 2_000;
/** The most the kill loop keeps trying while the child still has not exited (a scope whose registration is slow): after this the stop reports the scope not empty. */
const KILL_HARD_MS = 60_000;
const TICK_MS = 1_000;
/** What bubblewrap's init returns for a child that died of SIGXFSZ (128 + 25), and for SIGKILL (128 + 9). */
const SIGXFSZ_EXIT = 153;
const SIGKILL_EXIT = 137;
const OOM_LOOKS = 4;
const OOM_LOOK_GAP_MS = 50;

export interface StartedService {
  exited: Promise<{ code: number | null; signal: string | null }>;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  /** SIGKILL to the launched process itself. It needs no scope, so it works while the scope is not registered yet; the namespace dies with its init. */
  kill?(): void;
}
export interface ServiceListener {
  fd: number;
  /** A path the runner can connect to (the health check; FA-15's forwarder). Never mounted into the sandbox. */
  connectPath: string;
  /** Closes the runner's own copy of the listening descriptor; the service keeps its own. */
  close(): void;
}

export interface SupervisorPorts {
  scope: ScopeControl;
  now(): number;
  /** Resolves after `ms`, or at once when the signal aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  start(launch: { command: string; args: string[]; env: Record<string, string> }, listenFd: number): StartedService;
  bind(runDir: string): Promise<ServiceListener>;
  /** The app-level health probe (FU-638): whether the service answered `GET /.well-known/fx-health` on this socket with a 2xx status line. A connect alone proves only the runner's own backlog. */
  health(socketPath: string): Promise<boolean>;
  disk?(dir: string): Promise<DiskUsage>;
  /** The bytes held by files the scope's processes have open, mapped or otherwise hold unlinked (FU-637); `blind` when a table cannot be read. `fileCapBytes` is what a file that cannot be sized counts as. */
  unlinked?(pids: readonly number[], dir: string, fileCapBytes: number): Promise<{ bytes: number; blind: boolean }>;
  say(line: string): void;
}

export interface SupervisorInput {
  job: ServiceStartJob;
  stateDir: string;
  tools: ServiceTools;
  runtime: ServiceRuntime;
  runtimeDir: string;
  disableUserns: boolean;
  /** Held in this record only, and dropped when the service ends. */
  secrets: readonly ServiceSecret[];
  /** A per-process tag for unit names. */
  tag: string;
  report(report: AppBackendStateReport): void;
  /** FA-13d: the JWKS snapshot directory and issuer the service is given. */
  jwks?: { dir: string; issuer: string };
  /** The sampling periods; only a test sets them (the real ones are the defaults). */
  timing?: { cpuSampleMs?: number; cpuAbuseMs?: number; diskPollMs?: number };
  /** Checked again before every restart; a report back ends the service with it (a changed bundle, a refusal that now holds, limits no longer enforced). */
  beforeRestart?(signal: AbortSignal): Promise<AppBackendStateReport | undefined>;
}

export interface ServiceSupervisor {
  /** Resolves when the service has ended for good (the cap, an abuse stop, a refusal or a stop). */
  readonly done: Promise<void>;
  /** Ends the service whole: TERM, then after 10 seconds every process in the scope. `empty` is whether the scope's cgroup held no process at the end. */
  stop(): Promise<{ empty: boolean }>;
  /** The systemd unit of the running scope, or undefined between runs. */
  unit(): string | undefined;
  /** The last 8 KiB of each stream, for tests and diagnostics; never persisted. */
  tails(): { stdout: string; stderr: string };
}

type Exit = { code: number | null; signal: string | null };

export function createServiceSupervisor(input: SupervisorInput, ports: SupervisorPorts): ServiceSupervisor {
  const { job } = input;
  const limits = job.limits;
  const { dataDir } = serviceDirs(input.stateDir, job);
  const runDir = path.join(path.dirname(dataDir), "run");
  const stopping = new AbortController();
  const tail: { stdout: Tail; stderr: Tail } = { stdout: createTail(), stderr: createTail() };
  const policy = createRestartPolicy();
  const disk = ports.disk ?? diskUsage;
  const unlinked = ports.unlinked ?? unlinkedUsage;
  const limitBytes = limits.disk_mb * 1024 * 1024;
  let secrets: readonly ServiceSecret[] = input.secrets;
  let counter = 0;
  let unit: string | undefined;
  let last = "";
  let empty = true;
  /** Whether the current run's child has exited: "the scope holds no process" only counts once it has, because just after a spawn the scope is not registered yet and also holds none. */
  let childExited = false;
  let current: StartedService | undefined;
  const say = (event: string, detail = ""): void => ports.say(`fx-runner: app backend ${job.install_id} generation ${job.generation}: ${event}${detail}`);
  const report = (next: AppBackendStateReport): void => {
    const key = `${next.state}/${next.code}`;
    if (key === last) return;
    last = key;
    say(next.state, next.code === "none" ? "" : ` (${next.code})`);
    input.report(next);
  };

  /** TERM to the scope, a grace period, then the kernel kills what is left; true once the scope's cgroup holds no process. */
  const ending = new Map<string, Promise<boolean>>();
  const terminate = (name: string): Promise<boolean> => {
    const running = ending.get(name) ?? terminateOnce(name);
    ending.set(name, running);
    return running;
  };
  async function terminateOnce(name: string): Promise<boolean> {
    // A process list that cannot be read is "not gone yet": the kill is repeated, never skipped.
    const gone = async (): Promise<boolean> => childExited && (await ports.scope.procs(name).catch(() => [1])).length === 0;
    const never = new AbortController().signal;
    // TERM is repeated every second until the child has exited: a TERM sent before the scope exists reaches nothing.
    for (let waited = 0; waited < TERM_GRACE_MS && !(await gone()); waited += 200) {
      if (waited % 1000 === 0) await ports.scope.term(name);
      await ports.wait(200, never);
    }
    // Kill until the process has exited: a scope that registers late cannot be signalled, so the launched process is killed directly as well.
    for (let waited = 0; (waited < KILL_CONFIRM_MS || (!childExited && waited < KILL_HARD_MS)) && !(await gone()); waited += 100) {
      await ports.scope.kill(name);
      if (!childExited) current?.kill?.();
      await ports.wait(100, never);
    }
    const ok = await gone();
    await ports.scope.resetFailed(name);
    empty = ok;
    return ok;
  }

  /** Reads a pipe to its end in the stream's own chunks, keeping only the ring. A closed or failed pipe ends the drain; the exit is what the supervisor acts on. */
  const drain = (stream: NodeJS.ReadableStream | null, into: Tail): Promise<void> =>
    stream === null
      ? Promise.resolve()
      : new Promise((resolve) => {
          const pace = paceGc();
          stream.on("data", (chunk: Buffer) => (into.push(chunk), pace(chunk.length)));
          for (const event of ["error", "close", "end"]) stream.on(event, () => resolve());
        });

  type Outcome = { stopped: true } | { end: AppBackendStateReport } | { exit: Exit; ranMs: number; startFailed: boolean; oom: boolean };

  async function runOnce(): Promise<Outcome> {
    if (stopping.signal.aborted) return { stopped: true };
    const usage = await disk(dataDir);
    if (stopping.signal.aborted) return { stopped: true };
    if (usage.capped || usage.bytes >= limitBytes) return { end: { state: "resource_abuse", code: "disk_full" } };
    const oomBefore = await ports.scope.userOomKills();
    if (stopping.signal.aborted) return { stopped: true };
    const listener = await ports.bind(runDir);
    if (stopping.signal.aborted) {
      listener.close();
      return { stopped: true };
    }
    const name = serviceUnit(job.install_id, input.tag, ++counter);
    unit = name;
    const launch = serviceLaunch({ tools: input.tools, runtime: input.runtime, stateDir: input.stateDir, job, unit: name, runtimeDir: input.runtimeDir, secrets, seccompFd: 4, disableUserns: input.disableUserns, ...(input.jwks === undefined ? {} : { jwks: input.jwks }) });
    childExited = false;
    let child: StartedService;
    try {
      child = ports.start(launch, listener.fd);
    } finally {
      listener.close();
    }
    current = child;
    // A stop that landed while nothing was running yet finds the new process here and ends it at once.
    if (stopping.signal.aborted) void terminate(name);
    report({ state: "starting", code: "none" });
    const began = ports.now();
    const ended = new AbortController();
    const exitPromise = child.exited.then((exit) => ((childExited = true), ended.abort(), exit));
    const drains = Promise.all([drain(child.stdout, tail.stdout), drain(child.stderr, tail.stderr)]);
    const signal = AbortSignal.any([ended.signal, stopping.signal]);
    let verdict: AppBackendStateReport | undefined;
    let startFailed = false;
    let oom = false;
    const stopFor = async (why: AppBackendStateReport | undefined): Promise<void> => {
      verdict ??= why;
      await terminate(name);
    };

    const health = (async () => {
      await ports.wait(HEALTH_AFTER_MS, signal);
      if (signal.aborted) return;
      // The window is read off the clock, not counted in ticks: a probe that waits out its own timeout must not stretch it.
      const closes = ports.now() + HEALTH_WINDOW_MS;
      while (ports.now() < closes && !signal.aborted) {
        if (await ports.health(listener.connectPath)) return void report({ state: "running", code: "none" });
        await ports.wait(TICK_MS, signal);
      }
      if (!ended.signal.aborted && !stopping.signal.aborted) {
        startFailed = true;
        await stopFor(undefined);
      }
    })();

    const cpuEvery = input.timing?.cpuSampleMs ?? CPU_SAMPLE_MS;
    const diskEvery = input.timing?.diskPollMs ?? DISK_POLL_MS;
    const cpu = createCpuWatch(limits.cpu_percent, input.timing?.cpuAbuseMs);
    const monitor = (async () => {
      let nextCpu = ports.now() + cpuEvery;
      let nextDisk = ports.now() + diskEvery;
      while (!signal.aborted) {
        await ports.wait(TICK_MS, signal);
        if (ended.signal.aborted) return;
        if (stopping.signal.aborted) return void (await terminate(name));
        oom ||= ((await ports.scope.oomKills(name)) ?? 0) > 0;
        const now = ports.now();
        if (now >= nextCpu) {
          nextCpu = now + cpuEvery;
          const used = await ports.scope.cpuUsec(name);
          if (used !== undefined && cpu.sample(used, now)) return void (await stopFor({ state: "resource_abuse", code: "resource_limit" }));
        }
        if (now >= nextDisk) {
          nextDisk = now + diskEvery;
          // The scope is frozen for the whole scan: no process forks, exits, hands a file on or renames a directory while the tables and the walk are read. A scope that cannot be frozen in time, a process
          // list that cannot be read and a scan that outlasts the deadline are all `blind`, which is over the limit.
          const scanned = await ports.scope.scanFrozen(name, SCAN_FREEZE_MS, async (pids) => ({ seen: await disk(dataDir), hidden: await unlinked(pids, dataDir, limitBytes) }));
          // A service that is already being ended (a start that failed, say) or has exited is coming apart under the scan, which then says nothing about its disk. The
          // directory is read again after a nonzero exit and before every start.
          if (ending.has(name) || ended.signal.aborted) return;
          if (scanned.blind || scanned.value.seen.capped || scanned.value.hidden.blind || scanned.value.seen.bytes + scanned.value.hidden.bytes >= limitBytes) return void (await stopFor({ state: "resource_abuse", code: "disk_full" }));
        }
      }
    })();

    const exit = await exitPromise;
    const ranMs = ports.now() - began;
    await Promise.all([health, monitor, drains]);
    if ((await ports.scope.procs(name).catch(() => [1])).length > 0) await terminate(name);
    oom ||= (await ports.scope.result(name)) === "oom-kill";
    // The scope's own counter is gone with the scope (the user manager removes it within milliseconds of the last process dying, before any read here: 0 of 210 real kills were seen through it or through the unit's result). A death by
    // SIGKILL that nobody here asked for, while the user manager's counter rose, is the kernel's memory killer. The rise can land a moment after the exit is seen, so a counter that has not moved is read a few more times. A counter
    // that cannot be read at all (no baseline, or no answer after the exit) cannot rule the memory killer out, and an unrequested SIGKILL of a scope with a memory limit is its signature: that is counted as out_of_memory, not as a plain failure.
    if (!oom && verdict === undefined && !startFailed && !stopping.signal.aborted && (exit.signal === "SIGKILL" || exit.code === SIGKILL_EXIT)) {
      for (let look = 0; look < OOM_LOOKS && !oom; look++) {
        if (look > 0) await ports.wait(OOM_LOOK_GAP_MS, stopping.signal);
        const after = await ports.scope.userOomKills();
        oom = oomBefore === undefined || after === undefined || after > oomBefore;
      }
    }
    await ports.scope.resetFailed(name);
    unit = undefined;
    if (verdict === undefined && !startFailed && !oom && !stopping.signal.aborted && (exit.code !== 0 || exit.signal !== null)) {
      // A write that hits a file size limit exactly at the cap fails with EFBIG (Node ignores SIGXFSZ), so the app exits 1 with the directory at, not over, the limit. Where the filesystem allocates exactly the written size, the
      // start check and the poll (both "over") never see it. A nonzero exit with the data directory at or past its limit is the disk limit, not a crash: stop without a restart.
      const after = await disk(dataDir);
      if (stopping.signal.aborted) return { stopped: true };
      if (after.capped || after.bytes >= limits.disk_mb * 1024 * 1024) return { end: { state: "resource_abuse", code: "disk_full" } };
    }
    return verdict === undefined ? { exit, ranMs, startFailed, oom } : { end: verdict };
  }

  const done = (async (): Promise<void> => {
    try {
      for (;;) {
        const outcome = await runOnce();
        if ("stopped" in outcome) return;
        if ("end" in outcome) return void report(outcome.end);
        if (stopping.signal.aborted) return;
        const exitCode: AppBackendStateReport["code"] = outcome.startFailed ? "start_failed" : outcome.oom ? "out_of_memory" : outcome.exit.signal === "SIGXFSZ" || outcome.exit.code === SIGXFSZ_EXIT ? "disk_full" : "exit_nonzero";
        const decision = policy.exited(ports.now(), outcome.ranMs);
        if (!decision.restart) return void report(outcome.startFailed ? { state: "failed", code: "start_failed" } : { state: "crashed", code: exitCode });
        await ports.wait(decision.delayMs, stopping.signal);
        if (stopping.signal.aborted) return;
        const refused = await input.beforeRestart?.(stopping.signal);
        if (stopping.signal.aborted) return;
        if (refused !== undefined) return void report(refused);
      }
    } catch (error) {
      // fx-swallow-ok: reported as a closed failure with the error's name only; the message could hold a path or a value
      say("failed", ` (local: ${(error as Error).name})`);
      report({ state: "failed", code: "start_failed" });
    } finally {
      secrets = [];
    }
  })();

  return {
    done,
    async stop() {
      stopping.abort();
      const running = unit;
      if (running !== undefined) await terminate(running);
      await done;
      report({ state: "stopped", code: "none" });
      return { empty };
    },
    unit: () => unit,
    tails: () => ({ stdout: tail.stdout.text(), stderr: tail.stderr.text() }),
  };
}

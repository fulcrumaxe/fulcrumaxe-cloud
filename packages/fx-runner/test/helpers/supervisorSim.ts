import { randomUUID } from "node:crypto";
import type { AppBackendStateReport } from "@fulcrumaxe/runner-protocol";
import type { ServiceSupervisor, SupervisorInput, SupervisorPorts } from "../../src/daemon/appBackendSupervisor.js";
import { createServiceSupervisor } from "../../src/daemon/appBackendSupervisor.js";
import type { ServiceStartJob } from "../../src/sandbox/serviceSandbox.js";
import { jobFor } from "./serviceLauncher.js";

/**
 * A discrete-event simulation of the supervisor's world: a virtual clock whose timers fire in order (`run` advances it), a scripted service whose lifetimes come from a list, and a fake scope
 * that holds processes until TERM (when the script says it obeys) or the kernel kill. Nothing here is a sandbox; the real one is tested in supervisor.bwrap.test.ts.
 */
export interface Life {
  /** Virtual milliseconds from spawn to exit. Omit for a service that runs until it is stopped. */
  afterMs?: number;
  code?: number;
  signal?: string;
  /** Whether SIGTERM ends it (default true). */
  obeysTerm?: boolean;
  oom?: boolean;
  /** How the user manager's kill counter answers once the service is dead: `unreadable` (no answer), `late` (still the old value for 60 virtual ms after the exit, then it has risen). Default: it has risen at once when `oom` is set. */
  counter?: "unreadable" | "late";
  /** CPU microseconds per virtual second the scope reports. */
  cpuUsecPerSec?: number;
  /** Whether the app-level health probe succeeds (default true). */
  healthy?: boolean;
  /** Virtual milliseconds after the spawn before the scope exists: until then it holds no process and a signal reaches nothing. */
  registerMs?: number;
  /** Whether `StartedService.kill` exists (default true): a launched process killed directly, which needs no scope. */
  directKill?: boolean;
}

export interface Sim {
  now: number;
  reports: AppBackendStateReport[];
  said: string[];
  spawns: Array<{ command: string; args: string[]; env: Record<string, string> }>;
  waits: number[];
  spawnTimes: number[];
  signals: string[];
  /** Whether the scripted service process is still alive. */
  alive(): boolean;
  /** How the fake scope answers a frozen scan: it runs it (default), or reports `blind` (a scope that cannot be frozen, a list that cannot be read, a deadline that passed). */
  freeze: "scan" | "blind";
  /** The scope's frozen state: true between the freeze and the thaw of a scan, and how many scans ran. */
  frozen: boolean;
  scans: number;
  supervisor: ServiceSupervisor;
  /** Runs timers until the supervisor is done (or the budget of virtual time is spent). */
  settle(budgetMs?: number): Promise<void>;
  /** Runs timers for this many virtual milliseconds. */
  advance(ms: number): Promise<void>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function simulate(lives: Life[], secrets: Array<{ name: string; value: string }> = [], extra: Partial<SupervisorInput> = {}, limits?: Partial<ServiceStartJob["limits"]>, disk?: SupervisorPorts["disk"], gates: { listen?: Promise<void>; oomRead?: Promise<void> } = {}, unlinked?: SupervisorPorts["unlinked"]): Sim {
  const installId = randomUUID();
  const job = jobFor({ installId, generation: 1, limits: { memory_mb: 256, tasks: 64, cpu_percent: 50, disk_mb: 64, ...limits }, secrets }, "server-dist/index.cjs");
  const timers: Array<{ at: number; fire: () => void }> = [];
  const sim = { now: 1_000_000, reports: [], said: [], spawns: [], waits: [], spawnTimes: [], signals: [] } as unknown as Sim;
  let alive = false;
  let life: Life = {};
  let started = 0;
  let kills = 0;
  let laggingUntil = 0;
  let registeredAt = 0;
  let finish: (exit: { code: number | null; signal: string | null }) => void = () => undefined;
  const at = (ms: number, fire: () => void): void => void timers.push({ at: sim.now + ms, fire });
  const end = (code: number | null, signal: string | null): void => {
    if (!alive) return;
    alive = false;
    if (life.oom === true) {
      kills++;
      laggingUntil = life.counter === "late" ? sim.now + 60 : 0;
    }
    finish({ code, signal });
  };
  const ports: SupervisorPorts = {
    now: () => sim.now,
    wait: (ms, signal) =>
      new Promise((resolve) => {
        sim.waits.push(ms);
        if (signal.aborted) return resolve();
        const done = (): void => resolve();
        signal.addEventListener("abort", done, { once: true });
        at(ms, done);
      }),
    start(launch) {
      sim.spawns.push(launch);
      sim.spawnTimes.push(sim.now);
      life = lives[Math.min(started++, lives.length - 1)] ?? {};
      alive = true;
      registeredAt = sim.now + (life.registerMs ?? 0);
      if (life.afterMs !== undefined) at(life.afterMs, () => end(life.code ?? 0, life.signal ?? null));
      return { exited: new Promise((resolve) => (finish = resolve)), stdout: null, stderr: null, ...(life.directKill === false ? {} : { kill: () => (sim.signals.push("CHILDKILL"), end(137, "SIGKILL")) }) };
    },
    bind: async () => (await gates.listen, { fd: 3, connectPath: "/run/app.conn", close: () => undefined }),
    health: async () => life.healthy !== false,
    unlinked: unlinked ?? (async () => ({ bytes: 0, blind: false })),
    disk: disk ?? (async () => ({ bytes: 0, entries: 0, capped: false })),
    say: (line) => void sim.said.push(line),
    scope: {
      term: async () => {
        sim.signals.push("TERM");
        if (life.obeysTerm !== false && sim.now >= registeredAt) end(143, "SIGTERM");
      },
      kill: async () => {
        sim.signals.push("KILL");
        if (sim.now >= registeredAt) end(137, "SIGKILL");
      },
      procs: async () => (alive && sim.now >= registeredAt ? [1] : []),
      scanFrozen: async (_unit, _deadlineMs, scan) => {
        sim.scans++;
        if (sim.freeze === "blind") return { blind: true };
        sim.frozen = true;
        try {
          return { blind: false, value: await scan(alive && sim.now >= registeredAt ? [1] : []) };
        } catch {
          return { blind: true };
        } finally {
          sim.frozen = false;
        }
      },
      cpuUsec: async () => (life.cpuUsecPerSec === undefined ? 0 : Math.floor(((sim.now - 1_000_000) / 1000) * life.cpuUsecPerSec)),
      userOomKills: async () => {
        await gates.oomRead;
        if (!alive && life.counter === "unreadable") return undefined;
        // A counter only ever rises. `late`: for the first 60 virtual ms after the death it still shows the old value.
        return sim.now < laggingUntil ? kills - 1 : kills;
      },
      oomKills: async () => (life.oom === true ? 1 : 0),
      result: async () => undefined,
      resetFailed: async () => undefined,
    },
  };
  sim.alive = () => alive;
  sim.freeze = "scan";
  sim.frozen = false;
  sim.scans = 0;
  sim.supervisor = createServiceSupervisor(
    { job, stateDir: "/state", tools: { systemdRun: "/t/systemd-run", systemctl: "/t/systemctl", env: "/t/env", prlimit: "/t/prlimit", python3: "/t/python3", bwrap: "/t/bwrap", node: "/nix/store/x-nodejs-22.1.0/bin/node" }, runtime: { binds: ["/nix/store"], links: [], masks: [] }, runtimeDir: "/run/user/1000", disableUserns: false, secrets, tag: "t", report: (r) => void sim.reports.push(r), ...extra },
    ports,
  );
  const step = async (until: number): Promise<void> => {
    for (let i = 0; i < 2_000_000; i++) {
      await flush();
      const next = timers.reduce<number | undefined>((best, t) => (best === undefined || t.at < best ? t.at : best), undefined);
      if (next === undefined || next > until) return;
      sim.now = Math.max(sim.now, next);
      for (const due of timers.filter((t) => t.at <= sim.now)) {
        timers.splice(timers.indexOf(due), 1);
        due.fire();
      }
    }
  };
  sim.advance = async (ms) => {
    const until = sim.now + ms;
    await step(until);
    sim.now = until;
    await flush();
  };
  sim.settle = async (budget = 3_600_000) => {
    let over = false;
    void sim.supervisor.done.then(() => void (over = true));
    const until = sim.now + budget;
    while (!over && sim.now < until) {
      const target = sim.now + 1_000;
      await step(target);
      if (!over) sim.now = Math.max(sim.now, target);
    }
    await flush();
  };
  return sim;
}

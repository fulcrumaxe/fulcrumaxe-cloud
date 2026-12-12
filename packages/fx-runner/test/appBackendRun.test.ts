import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { appBackendDesiredDigest, type AppBackendJob, type AppBackendStateReport } from "@fulcrumaxe/runner-protocol";
import { installDir, removeTree, writeRunnerRecord } from "../src/daemon/appBackendFiles.js";
import { createAppBackendRuntime, engineBusyForApps, type AppBackendRuntimeDeps, type LimitsOk } from "../src/daemon/appBackendRun.js";
import type { ServiceSupervisor } from "../src/daemon/appBackendSupervisor.js";
import { createJobsInHand } from "../src/daemon/jobsInHand.js";
import { createMachineJobDispatcher } from "../src/daemon/machineJobs.js";
import { createRunnerClient } from "../src/daemon/client.js";
import { withReservedMemory } from "../src/daemon/resources.js";
import { generateRunnerKey } from "../src/keys.js";
import { JOB_KEYRING, RUNNER_ID, signedAppJob } from "./helpers/machineJobFixture.js";
import { jobFor } from "./helpers/serviceLauncher.js";

/** Forge FA-12b3b: the app backend host as the daemon runs it: the limits probe, the offline lease, the sweep, the reconcile on a digest, the shutdown, and the memory taken off a claim's headroom. */
const BUNDLE = Buffer.from("console.log('app')");
const LIMITS = { memory_mb: 32, tasks: 16, cpu_percent: 50, disk_mb: 8 };
const DAY = 24 * 60 * 60 * 1000;
let root: string;
beforeAll(() => void (root = mkdtempSync(path.join(os.tmpdir(), "fxsvc-run-"))));
afterAll(() => removeTree(root));

type Start = Extract<AppBackendJob, { kind: "app_backend_start" }>;
const startJob = (id: string, generation = 1): Start => ({
  ...jobFor({ installId: id, generation, limits: LIMITS, secrets: [] }, "server-dist/index.cjs"),
  files: [{ path: "server-dist/index.cjs", sha256: createHash("sha256").update(BUNDLE).digest("hex"), size: BUNDLE.length }],
  issued_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 600_000).toISOString(),
});
const OK = { ok: true, tools: {}, runtime: { binds: [], links: [], masks: [] }, runtimeDir: "/run/user/1000", disableUserns: false, protectedReal: [] } as unknown as LimitsOk;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function rig(over: Partial<AppBackendRuntimeDeps> = {}) {
  const stateDir = mkdtempSync(path.join(root, "s-"));
  const stopped = new AbortController();
  const seen = { probes: 0, desired: 0, built: 0, stops: [] as string[], states: [] as Array<{ id: string; report: AppBackendStateReport }>, said: [] as string[], flushed: 0 };
  let list: Array<{ install_id: string; generation: number }> = [];
  let stuck = false;
  const runtime = createAppBackendRuntime({
    stateDir,
    client: {
      appBackendState: async (id, report) => (seen.states.push({ id, report }), { kind: "recorded" as const }),
      appBackendFile: async () => ({ kind: "file" as const, bytes: BUNDLE }),
      appBackendDesired: async () => (seen.desired++, { kind: "body" as const, body: { digest: appBackendDesiredDigest(list), installs: list } }),
      appBackendSecrets: async () => ({ kind: "body" as const, body: { secrets: [] } }),
    },
    engine: () => "os_sandbox",
    engineBusy: () => false,
    totalMemoryMb: () => 4096,
    now: () => Date.now(),
    say: (line) => void seen.said.push(line),
    stopped: stopped.signal,
    probeLimits: async () => (seen.probes++, OK),
    supervise: (input) => {
      seen.built++;
      let end!: () => void;
      const done = new Promise<void>((resolve) => (end = resolve));
      const supervisor: ServiceSupervisor = {
        done,
        async stop() {
          seen.stops.push(input.job.install_id);
          input.report({ state: "stopped", code: "none" });
          end();
          return { empty: !stuck };
        },
        unit: () => undefined,
        tails: () => ({ stdout: "", stderr: "" }),
      };
      queueMicrotask(() => input.report({ state: "running", code: "none" }));
      return supervisor;
    },
    ...over,
  });
  return { runtime, stateDir, stopped, seen, desire: (...l: typeof list) => void (list = l), stick: () => void (stuck = true) };
}

describe("starting through the runtime", () => {
  it("the limits are probed at the first start (not before), once while they hold, and a failed probe refuses the start with nothing spawned", async () => {
    const r = rig();
    expect(r.seen.probes).toBe(0);
    const [a, b] = [randomUUID(), randomUUID()];
    r.desire({ install_id: a, generation: 1 }, { install_id: b, generation: 1 });
    await r.runtime.host.handle(startJob(a));
    await r.runtime.host.handle(startJob(b));
    expect(r.seen.probes).toBe(1);
    expect(r.runtime.host.supervisors()).toHaveLength(2);
    r.runtime.close();

    const off = rig({ probeLimits: async () => ({ ok: false, code: "limits_not_enforced", reason: "the memory controller is not delegated" }) });
    const id = randomUUID();
    off.desire({ install_id: id, generation: 1 });
    await off.runtime.host.handle(startJob(id));
    expect(off.seen.states.map((s) => `${s.report.state}/${s.report.code}`)).toEqual(["failed/start_failed"]);
    expect(off.seen.said.join("\n")).toContain("app backends are off (the memory controller is not delegated)");
    expect(off.runtime.host.supervisors()).toHaveLength(0);
    off.runtime.close();
  });

  it("the memory the services and admitted starts hold is reported in bytes", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.runtime.host.handle(startJob(id));
    expect(r.runtime.reservedBytes()).toBe(LIMITS.memory_mb * 1024 * 1024);
    r.runtime.close();
  });
});

describe("the runner is told to stop", () => {
  it("SIGTERM (the stop signal) ends every service at once, and shutdown() answers the same result each time", async () => {
    const r = rig();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    r.desire(...ids.map((install_id) => ({ install_id, generation: 1 })));
    for (const id of ids) await r.runtime.host.handle(startJob(id));
    r.stopped.abort();
    await sleep(20);
    expect(r.seen.stops.sort()).toEqual([...ids].sort());
    const first = r.runtime.shutdown();
    expect(r.runtime.shutdown()).toBe(first);
    expect(await first).toEqual({ empty: true });
    expect(r.seen.stops).toHaveLength(3);
  });

  it("a service that will not end is reported as not empty within the budget", async () => {
    const r = rig({ timing: { budgetMs: 50, reportMs: 10 } });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.runtime.host.handle(startJob(id));
    r.stick();
    r.stopped.abort();
    expect(await r.runtime.shutdown()).toEqual({ empty: false });
  });
});

describe("the runner is told to stop while a start is in flight", () => {
  it("the start cannot build a supervisor after the stop, shutdown waits for it, and no service is left running", async () => {
    const states: Array<{ id: string }> = [];
    const slow = rig({
      client: {
        appBackendState: async (stateId) => (states.push({ id: stateId }), { kind: "recorded" as const }),
        appBackendFile: async () => (await sleep(60), { kind: "file" as const, bytes: BUNDLE }),
        appBackendDesired: async () => ({ kind: "body" as const, body: { digest: appBackendDesiredDigest([]), installs: [] } }),
        appBackendSecrets: async () => ({ kind: "body" as const, body: { secrets: [] } }),
      },
    });
    const id = randomUUID();
    // The list names the install: written through the generations the runtime owns.
    slow.runtime.generations.setDesired({ digest: appBackendDesiredDigest([{ install_id: id, generation: 1 }]), installs: [{ install_id: id, generation: 1 }] });
    let settled = false;
    const start = slow.runtime.host.handle(startJob(id)).then(() => void (settled = true));
    await sleep(20);
    slow.stopped.abort();
    expect(await slow.runtime.shutdown()).toEqual({ empty: true });
    expect(settled).toBe(true);
    await start;
    expect(slow.seen.built).toBe(0);
    expect(slow.runtime.host.supervisors()).toHaveLength(0);
    const late = randomUUID();
    slow.runtime.generations.setDesired({ digest: appBackendDesiredDigest([{ install_id: late, generation: 1 }]), installs: [{ install_id: late, generation: 1 }] });
    await slow.runtime.host.handle(startJob(late));
    expect(slow.seen.built).toBe(0);
    expect(states.filter((st) => st.id === late)).toEqual([]);
  });
});

describe("shutdown order", () => {
  it("a supervisor that exists and waits on its health check is stopped first, not after the in-flight wait", async () => {
    const events: string[] = [];
    let release!: () => void;
    const r = rig({
      timing: { budgetMs: 3000, reportMs: 10 },
      supervise: (input) => {
        const done = new Promise<void>((resolve) => (release = resolve));
        return {
          done,
          async stop() {
            events.push("stop");
            input.report({ state: "stopped", code: "none" });
            release();
            return { empty: true };
          },
          unit: () => undefined,
          tails: () => ({ stdout: "", stderr: "" }),
        };
      },
    });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    r.runtime.generations.setDesired({ digest: appBackendDesiredDigest([{ install_id: id, generation: 1 }]), installs: [{ install_id: id, generation: 1 }] });
    const start = r.runtime.host.handle(startJob(id)).then(() => void events.push("start settled"));
    await sleep(40);
    expect(r.runtime.host.supervisors()).toHaveLength(1);
    const began = Date.now();
    r.stopped.abort();
    expect(await r.runtime.shutdown()).toEqual({ empty: true });
    await start;
    expect(events).toEqual(["stop", "start settled"]);
    expect(Date.now() - began).toBeLessThan(1500);
  });
});

describe("the offline lease", () => {
  it("stops every service when no verified reply has come for the lease, and a verified reply keeps it", async () => {
    // The lease reads the runtime's own clock, so the test drives that clock: how long a real sleep takes on a loaded
    // machine (a 40 ms sleep has been seen to run past the whole 150 ms lease) must not decide whether the lease ran out.
    let clock = Date.now();
    const r = rig({ now: () => clock, timing: { leaseMs: 150, leaseCheckMs: 10 } });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.runtime.host.handle(startJob(id));
    for (let i = 0; i < 6; i++) {
      clock += 40;
      await sleep(15); // the check runs at least once between replies, however late
      r.runtime.onReply(undefined);
    }
    expect(r.seen.stops).toEqual([]);
    clock += 400;
    await vi.waitFor(() => expect(r.seen.stops).toEqual([id]), { timeout: 5000 });
    r.runtime.close();
  });
});

describe("a digest on a claim or heartbeat reply", () => {
  it("is reconciled once, a repeat of it is not fetched again, and a digest that arrives meanwhile is applied after", async () => {
    const r = rig();
    const a = randomUUID();
    r.desire({ install_id: a, generation: 1 });
    r.runtime.onReply(appBackendDesiredDigest([{ install_id: a, generation: 1 }]));
    await sleep(20);
    expect(r.seen.desired).toBe(1);
    r.runtime.onReply(appBackendDesiredDigest([{ install_id: a, generation: 1 }]));
    await sleep(20);
    expect(r.seen.desired).toBe(1);
    r.desire({ install_id: a, generation: 2 });
    r.runtime.onReply("d-2");
    r.runtime.onReply("d-3");
    await sleep(40);
    expect(r.seen.desired).toBe(3);
    // The digest of the list just read is not fetched again, even when it arrives while another read is going.
    r.runtime.onReply("d-4");
    r.runtime.onReply(appBackendDesiredDigest([{ install_id: a, generation: 2 }]));
    await sleep(40);
    expect(r.seen.desired).toBe(4);
    r.runtime.close();
  });

  it("stops what the list no longer names, outside any job", async () => {
    const r = rig();
    const [keep, gone] = [randomUUID(), randomUUID()];
    r.desire({ install_id: keep, generation: 1 }, { install_id: gone, generation: 1 });
    await r.runtime.host.handle(startJob(keep));
    await r.runtime.host.handle(startJob(gone));
    r.desire({ install_id: keep, generation: 1 });
    r.runtime.onReply("changed");
    await sleep(40);
    expect(r.seen.stops).toEqual([gone]);
    r.runtime.close();
  });
});

describe("the sweep timer", () => {
  it("passes the busy installs: a stopped-and-gone install past 30 days is removed, one whose stop is stuck is not", async () => {
    const r = rig({ timing: { sweepEveryMs: 20 } });
    const [busy, idle] = [randomUUID(), randomUUID()];
    r.desire({ install_id: busy, generation: 1 });
    await r.runtime.host.handle(startJob(busy));
    r.stick();
    r.desire();
    r.runtime.onReply("empty");
    await sleep(60);
    const old = new Date(Date.now() - 40 * DAY).toISOString();
    writeRunnerRecord(r.stateDir, idle, { generation: 1, uninstalled_at: old });
    writeRunnerRecord(r.stateDir, busy, { generation: 1, uninstalled_at: old });
    await sleep(120);
    expect(existsSync(installDir(r.stateDir, idle))).toBe(false);
    expect(existsSync(installDir(r.stateDir, busy))).toBe(true);
    r.runtime.close();
  });
});

describe("what the claim and the host load see", () => {
  it("withReservedMemory takes the held bytes off the free memory, never below 0, and leaves the rest of the reading alone", () => {
    const base = { read: () => ({ totalMemBytes: 8e9, availMemBytes: 3e9, load1: 1, cores: 4, freeDiskBytes: 1e12 }) };
    let held = 0;
    const probe = withReservedMemory(base, () => held);
    expect(probe.read()).toEqual(base.read());
    held = 1e9;
    expect(probe.read()).toEqual({ ...base.read(), availMemBytes: 2e9 });
    held = 5e9;
    expect(probe.read().availMemBytes).toBe(0);
  });

  it("the client tells the runtime of every valid claim and heartbeat reply, with the digest when there is one", async () => {
    const digests: Array<string | undefined> = [];
    const digest = "a".repeat(64);
    let next: Record<string, unknown> = { retry_after: 5 };
    const fetchFn = (async (url: string) =>
      new Response(JSON.stringify(url.endsWith("/heartbeat") ? { continue: true, lease_expires_at: "2026-12-07T12:00:00.000Z", ...(next["app_backend_digest"] === undefined ? {} : { app_backend_digest: next["app_backend_digest"] }) } : next), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const client = createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn, appBackendReply: (d) => void digests.push(d) });
    await client.claim();
    next = { retry_after: 5, app_backend_digest: digest };
    await client.claim();
    await client.heartbeat("11111111-1111-4111-8111-111111111111", 1);
    next = { retry_after: "not a number" };
    await client.claim();
    expect(digests).toEqual([undefined, digest, digest]);
  });
});

describe("run.ts is wired to the runtime (pinned by its text: a full daemon run with a start job is what these suites cannot do)", () => {
  const text = readFileSync(path.join(import.meta.dirname, "../src/commands/run.ts"), "utf8");
  it("the host goes in as appBackend.host, the stop signal reaches the runtime, replies feed it, shutdown is awaited in finally, and both probes are narrowed by what the services hold", () => {
    expect(text).toContain("appBackend: { generations: appBackendRuntime.generations, engineBusy: appBackendRuntime.engineBusy, host: appBackendRuntime.host }");
    expect(text).toContain("stopped: stopped.signal");
    expect(text).toContain("appBackendReply: (digest) => appBackends?.onReply(digest)");
    expect(text.match(/withReservedMemory\(/g)).toHaveLength(2);
    expect(text).toMatch(/finally \{[^}]*await appBackends\?\.shutdown\(\);/);
  });
});

describe("the engine-busy answer through the real job set, dispatcher and host", () => {
  const FILE = Buffer.from("main");
  /** A machine with the real `jobs.track`, the real dispatcher and the host the runtime builds; `held` is what the machine holds besides the app job. */
  function machine(held: { sessions: number; leaseHolding?: boolean }) {
    const jobs = createJobsInHand();
    const stateDir = mkdtempSync(path.join(root, "m-"));
    const reports: Array<{ id: string; report: AppBackendStateReport }> = [];
    const installId = randomUUID();
    const signed = signedAppJob({ install_id: installId, origin: "marketplace", secret_names: [], limits: LIMITS, files: [{ path: "server-dist/main.js", sha256: createHash("sha256").update(FILE).digest("hex"), size: FILE.length }] });
    const supervised: Array<Parameters<AppBackendRuntimeDeps["supervise"]>[0]> = [];
    const runtime = createAppBackendRuntime({
      stateDir,
      client: {
        appBackendState: async (id, report) => (reports.push({ id, report }), { kind: "recorded" as const }),
        appBackendFile: async () => ({ kind: "file" as const, bytes: FILE }),
        appBackendDesired: async () => ({ kind: "body" as const, body: { digest: appBackendDesiredDigest([]), installs: [] } }),
        appBackendSecrets: async () => ({ kind: "body" as const, body: { secrets: [] } }),
      },
      engine: () => "os_sandbox",
      engineBusy: (own) => engineBusyForApps({ sessions: held.sessions, jobsInHand: jobs.count(), ownJobs: own, leaseHolding: held.leaseHolding ?? false }),
      totalMemoryMb: () => 4096,
      now: () => Date.now(),
      say: () => undefined,
      stopped: new AbortController().signal,
      probeLimits: async () => OK,
      supervise: (input) => {
        supervised.push(input);
        queueMicrotask(() => input.report({ state: "running", code: "none" }));
        return { done: new Promise<void>(() => undefined), stop: async () => ({ empty: true }), unit: () => undefined, tails: () => ({ stdout: "", stderr: "" }) };
      },
    });
    runtime.generations.setDesired({ digest: appBackendDesiredDigest([{ install_id: installId, generation: 1 }]), installs: [{ install_id: installId, generation: 1 }] });
    const dispatcher = createMachineJobDispatcher({
      client: { machineJobClaim: async () => ({ kind: "app_job" as const, signedJob: signed as never }), setupProgress: async () => ({ kind: "recorded" as const }), machineJobProgress: async () => ({ kind: "recorded" as const }), appBackendState: async (id: string, report: AppBackendStateReport) => (reports.push({ id, report }), { kind: "recorded" as const }) } as never,
      keyring: JOB_KEYRING,
      runnerId: RUNNER_ID,
      now: () => new Date(),
      handlers: {},
      sandboxEngine: () => "os_sandbox",
      appBackend: { generations: runtime.generations, engineBusy: runtime.engineBusy, host: runtime.host },
    });
    const last = (): string => reports.map((r) => `${r.report.state}/${r.report.code}`).at(-1) ?? "none";
    return { jobs, dispatcher, runtime, supervised, last };
  }

  it("an idle machine starts the marketplace app although the start is itself a tracked job, and the check before a restart agrees", async () => {
    const m = machine({ sessions: 0 });
    expect(await m.jobs.track(() => m.dispatcher.run())).toBe("handled");
    expect(m.last()).toBe("running/none");
    expect(m.jobs.count()).toBe(0);
    expect(await m.supervised[0]?.beforeRestart(new AbortController().signal)).toBeUndefined();
    m.runtime.close();
  });

  it("a held session or project refuses the start, and the restart check refuses too", async () => {
    const held = { sessions: 1 };
    const m = machine(held);
    await m.jobs.track(() => m.dispatcher.run());
    expect(m.last()).toBe("failed/start_failed");
    expect(m.supervised).toHaveLength(0);
    held.sessions = 0;
    const idle = machine(held);
    await idle.jobs.track(() => idle.dispatcher.run());
    held.sessions = 1;
    expect(await idle.supervised[0]?.beforeRestart(new AbortController().signal)).toEqual({ state: "failed", code: "start_failed" });
    m.runtime.close();
    idle.runtime.close();
  });

  it("another claimed job in hand refuses the start", async () => {
    const m = machine({ sessions: 0 });
    let finish!: () => void;
    const other = m.jobs.track(() => new Promise<void>((resolve) => (finish = resolve)));
    await m.jobs.track(() => m.dispatcher.run());
    expect(m.last()).toBe("failed/start_failed");
    finish();
    await other;
    m.runtime.close();
  });

  it("a held engine lease refuses the start", async () => {
    const m = machine({ sessions: 0, leaseHolding: true });
    await m.jobs.track(() => m.dispatcher.run());
    expect(m.last()).toBe("failed/start_failed");
    m.runtime.close();
  });

  it("starts that arrive together share one limit probe", async () => {
    const r = rig();
    let probes = 0;
    const shared = rig({ probeLimits: async () => (probes++, await sleep(20), OK) });
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    shared.desire(...ids.map((install_id) => ({ install_id, generation: 1 })));
    await Promise.all(ids.map((id) => shared.runtime.host.handle(startJob(id))));
    expect(probes).toBe(1);
    r.runtime.close();
    shared.runtime.close();
  });
});

describe("FA-13d: the signing keys in the runtime", () => {
  const snapshot = (over: Partial<{ ensure: boolean; refreshes: number[]; kids: string[] }> = {}) => {
    const log = { ensure: 0, refresh: 0, kid: [] as string[] };
    return {
      log,
      jwks: {
        refresh: async () => (log.refresh++, true),
        ensureFresh: async () => (log.ensure++, over.ensure ?? true),
        refreshIfUnknownKid: async (kid: string) => (log.kid.push(kid), "refreshed" as const),
      },
    };
  };

  it("a start with no valid snapshot is refused as start_failed with the local reason, before anything is fetched or spawned", async () => {
    const s = snapshot({ ensure: false });
    const r = rig({ jwks: s.jwks, jwksLoop: false });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.runtime.host.handle(startJob(id));
    expect(r.seen.states.map((x) => `${x.report.state}/${x.report.code}`)).toEqual(["failed/start_failed"]);
    expect(r.seen.said.join("\n")).toContain("(local: jwks_unavailable)");
    expect(r.seen.built).toBe(0);
    expect(existsSync(installDir(r.stateDir, id)) ? readFileSync(path.join(installDir(r.stateDir, id), "runner.json"), "utf8") : "").not.toContain("bundle");
    r.runtime.close();
  });

  it("a start with a snapshot asks for a fresh one first and then spawns", async () => {
    const s = snapshot();
    const r = rig({ jwks: s.jwks, jwksLoop: false });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.runtime.host.handle(startJob(id));
    expect(s.log.ensure).toBe(1);
    expect(r.seen.built).toBe(1);
    r.runtime.close();
  });

  it("refreshes when the runtime starts and every period after, and stops when closed; the loop can be switched off", async () => {
    const s = snapshot();
    const r = rig({ jwks: s.jwks, timing: { jwksEveryMs: 20 } });
    await sleep(110);
    expect(s.log.refresh).toBeGreaterThanOrEqual(3);
    r.runtime.close();
    await sleep(30);
    const after = s.log.refresh;
    await sleep(60);
    expect(s.log.refresh).toBe(after);
    const off = snapshot();
    const quiet = rig({ jwks: off.jwks, jwksLoop: false, timing: { jwksEveryMs: 10 } });
    await sleep(50);
    expect(off.log.refresh).toBe(0);
    quiet.runtime.close();
  });

  it("refreshIfUnknownKid is the snapshot's own", async () => {
    const s = snapshot();
    const r = rig({ jwks: s.jwks, jwksLoop: false });
    expect(await r.runtime.refreshIfUnknownKid("k-2")).toBe("refreshed");
    expect(s.log.kid).toEqual(["k-2"]);
    r.runtime.close();
  });
});

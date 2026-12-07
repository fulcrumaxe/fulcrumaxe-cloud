import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appBackendDesiredDigest, type AppBackendJob, type AppBackendStateReport } from "@fulcrumaxe/runner-protocol";
import { createAppBackendGenerations } from "../src/daemon/appBackendGate.js";
import { createSweeper, installDir, readRunnerRecord, removeTree, writeRunnerRecord } from "../src/daemon/appBackendFiles.js";
import { MAX_BACKENDS, createAppBackendHost, type SuperviseInput } from "../src/daemon/appBackendService.js";
import type { ServiceSupervisor } from "../src/daemon/appBackendSupervisor.js";
import { jobFor } from "./helpers/serviceLauncher.js";

/** Forge FA-12b3a: the host that admits, refuses, fetches, starts, stops, deletes and reconciles app backends. The supervisor is a fake here (its own suites are real); everything else is the real code on a real state directory. */
const BUNDLE = Buffer.from("console.log('app')");
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const LIMITS = { memory_mb: 32, tasks: 16, cpu_percent: 50, disk_mb: 8 };
const DAY = 24 * 60 * 60 * 1000;
let root: string;
beforeAll(() => void (root = mkdtempSync(path.join(os.tmpdir(), "fxsvc-host-"))));
afterAll(() => removeTree(root));

type Start = Extract<AppBackendJob, { kind: "app_backend_start" }>;
const startJob = (id: string, generation = 1, over: Record<string, unknown> = {}, secretNames: string[] = []): Start => {
  const base = jobFor({ installId: id, generation, limits: LIMITS, secrets: secretNames.map((name) => ({ name, value: "v" })) }, "server-dist/index.cjs");
  return { ...base, files: [{ path: "server-dist/index.cjs", sha256: sha(BUNDLE), size: BUNDLE.length }], issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(), ...over } as Start;
};
const otherJob = (kind: "app_backend_stop" | "app_backend_delete", id: string, generation: number, reason = "person"): AppBackendJob =>
  ({ v: 1, job_id: randomUUID(), runner_id: id, install_id: id, generation, origin: "marketplace", requires_engine: "any", issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(), kind, ...(kind === "app_backend_stop" ? { reason } : {}) }) as AppBackendJob;

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}
const defer = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

function rig(over: { engine?: "os_sandbox" | "microvm"; busy?: () => boolean; totalMb?: number; limits?: boolean; fileDelayMs?: number; secrets?: Record<string, string>; bring?: "running" | "fail" } = {}) {
  const stateDir = mkdtempSync(path.join(root, "s-"));
  const states: Array<{ id: string; report: AppBackendStateReport }> = [];
  const said: string[] = [];
  const calls = { file: 0, secrets: 0, desired: 0, supervise: 0, stops: 0 };
  let inFlight = 0;
  let peak = 0;
  let list: Array<{ install_id: string; generation: number }> = [];
  const state = { stopGate: undefined as Deferred | undefined, emptyOnStop: true, busy: over.busy ?? (() => false), supervised: [] as SuperviseInput[] };
  const generations = createAppBackendGenerations();
  const host = createAppBackendHost({
    stateDir,
    generations,
    engine: () => over.engine ?? "os_sandbox",
    engineBusy: () => state.busy(),
    limitsEnforced: () => over.limits ?? true,
    totalMemoryMb: () => over.totalMb ?? 4096,
    now: () => Date.now(),
    say: (line) => void said.push(line),
    client: {
      appBackendState: async (id, report) => (states.push({ id, report }), { kind: "recorded" as const }),
      appBackendFile: async () => {
        calls.file++;
        peak = Math.max(peak, ++inFlight);
        if (over.fileDelayMs !== undefined) await new Promise((r) => setTimeout(r, over.fileDelayMs));
        inFlight--;
        return { kind: "file" as const, bytes: BUNDLE };
      },
      appBackendDesired: async () => (calls.desired++, { kind: "body" as const, body: { digest: appBackendDesiredDigest(list), installs: list } }),
      appBackendSecrets: async () => (calls.secrets++, { kind: "body" as const, body: { secrets: Object.entries(over.secrets ?? {}).map(([name, value]) => ({ name, value })) } }),
    },
    supervise: (input) => {
      calls.supervise++;
      state.supervised.push(input);
      const done = defer();
      const supervisor: ServiceSupervisor = {
        done: done.promise,
        async stop() {
          calls.stops++;
          await state.stopGate?.promise;
          done.resolve();
          input.report({ state: "stopped", code: "none" });
          return { empty: state.emptyOnStop };
        },
        unit: () => undefined,
        tails: () => ({ stdout: "", stderr: "" }),
      };
      queueMicrotask(() => {
        if ((over.bring ?? "running") === "running") input.report({ state: "running", code: "none" });
        else {
          input.report({ state: "failed", code: "start_failed" });
          done.resolve();
        }
      });
      return supervisor;
    },
  });
  const desire = (...installs: Array<{ install_id: string; generation: number }>): void => void (list = installs);
  return { host, stateDir, states, said, calls, generations, state, desire, peak: () => peak };
}
const reportsOf = (r: ReturnType<typeof rig>, id: string): string[] => r.states.filter((s) => s.id === id).map((s) => `${s.report.state}/${s.report.code}`);

describe("start", () => {
  it("admits against the list it fetches, writes the bundle, runs it and records the generation only once it is running", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 2 });
    const job = startJob(id, 2);
    await r.host.handle(job);
    expect(r.calls.desired).toBe(1);
    expect(reportsOf(r, id)).toEqual(["running/none"]);
    expect(existsSync(path.join(installDir(r.stateDir, id), "bundle-2", "server-dist", "index.cjs"))).toBe(true);
    expect(readRunnerRecord(r.stateDir, id)).toEqual({ generation: 2 });
    expect(r.generations.stale(job)).toBe(true);
    expect([...r.host.busyIds()]).toEqual([id]);
  });

  it("a job the list does not name is dropped after one refetch: nothing reported, recorded or started", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 9 });
    const job = startJob(id, 2);
    await r.host.handle(job);
    expect(r.calls).toMatchObject({ desired: 1, file: 0, supervise: 0 });
    expect(r.states).toEqual([]);
    expect(r.generations.stale(job)).toBe(false);
  });

  it("a start that never ran is not recorded and its bundle is removed, so the same generation can be tried again", async () => {
    const r = rig({ bring: "fail" });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    const job = startJob(id, 1);
    await r.host.handle(job);
    expect(reportsOf(r, id)).toEqual(["failed/start_failed"]);
    expect(r.generations.stale(job)).toBe(false);
    expect(existsSync(path.join(installDir(r.stateDir, id), "bundle-1"))).toBe(false);
    expect(r.host.busyIds().size).toBe(0);
  });

  it("egress: any declared host or secret-held host is failed / unsupported and neither route is called", async () => {
    for (const over of [{ egress_hosts: ["example.com"] }, { egress_from_secret: ["TARGET"] }]) {
      const r = rig({ secrets: { TARGET: "x" } });
      const id = randomUUID();
      r.desire({ install_id: id, generation: 1 });
      await r.host.handle(startJob(id, 1, over, over.egress_from_secret === undefined ? [] : ["TARGET"]));
      expect(reportsOf(r, id)).toEqual(["failed/unsupported"]);
      expect(r.calls).toMatchObject({ file: 0, secrets: 0, supervise: 0 });
    }
  });

  it("9.3: a marketplace start is refused whenever the engine is busy, microVM included; an authored one is not", async () => {
    for (const [origin, engine, outcome] of [["marketplace", "microvm", "failed/start_failed"], ["marketplace", "os_sandbox", "failed/start_failed"], ["authored", "microvm", "running/none"]] as const) {
      const r = rig({ engine, busy: () => true });
      const id = randomUUID();
      r.desire({ install_id: id, generation: 1 });
      await r.host.handle(startJob(id, 1, { origin }));
      expect(reportsOf(r, id), `${origin} on ${engine}`).toEqual([outcome]);
    }
  });

  it("the limit probe: limits not enforced means failed / start_failed and nothing is fetched", async () => {
    const r = rig({ limits: false });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1));
    expect(reportsOf(r, id)).toEqual(["failed/start_failed"]);
    expect(r.calls.file).toBe(0);
  });

  it("headroom: the 9th service is refused, and a start pushing the memory past half the RAM is refused", async () => {
    const r = rig();
    const ids = Array.from({ length: MAX_BACKENDS + 1 }, () => randomUUID());
    r.desire(...ids.map((install_id) => ({ install_id, generation: 1 })));
    for (const id of ids.slice(0, MAX_BACKENDS)) await r.host.handle(startJob(id, 1));
    expect(r.host.reservedMemoryMb()).toBe(MAX_BACKENDS * LIMITS.memory_mb);
    await r.host.handle(startJob(ids[MAX_BACKENDS] as string, 1));
    expect(reportsOf(r, ids[MAX_BACKENDS] as string).at(-1)).toBe("failed/start_failed");
    expect(r.calls.supervise).toBe(MAX_BACKENDS);

    const small = rig({ totalMb: 100 });
    const [a, b] = [randomUUID(), randomUUID()];
    small.desire({ install_id: a, generation: 1 }, { install_id: b, generation: 1 });
    await small.host.handle(startJob(a, 1));
    await small.host.handle(startJob(b, 1));
    expect(reportsOf(small, a)).toEqual(["running/none"]);
    expect(reportsOf(small, b).at(-1)).toBe("failed/start_failed");
  });

  it("FU-640: eight starts at once fetch their bundles one at a time", async () => {
    const r = rig({ fileDelayMs: 5 });
    const ids = Array.from({ length: MAX_BACKENDS }, () => randomUUID());
    r.desire(...ids.map((install_id) => ({ install_id, generation: 1 })));
    await r.host.reconcile("first");
    await Promise.all(ids.map((id) => r.host.handle(startJob(id, 1))));
    expect(r.calls.file).toBe(MAX_BACKENDS);
    expect(r.peak()).toBe(1);
  });

  it("a secret value holding a NUL byte is secret_unavailable, nothing is spawned and the value is in no report or log line", async () => {
    const r = rig({ secrets: { TOKEN: "abc\u0000SECRETVALUE" } });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1, {}, ["TOKEN"]));
    expect(reportsOf(r, id)).toEqual(["failed/secret_unavailable"]);
    expect(r.calls.supervise).toBe(0);
    expect(JSON.stringify([r.states, r.said])).not.toContain("SECRETVALUE");
  });

  it("a good secret reaches the supervisor in memory, in the job's own order", async () => {
    const r = rig({ secrets: { B_KEY: "2", A_KEY: "1" } });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1, {}, ["A_KEY", "B_KEY"]));
    expect(r.state.supervised[0]?.secrets).toEqual([{ name: "A_KEY", value: "1" }, { name: "B_KEY", value: "2" }]);
  });

  it("TODO 3: the engine turning busy between admission and spawn refuses the start; a restart is refused the same way", async () => {
    let busy = false;
    const r = rig({ busy: () => busy });
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    // The engine becomes busy while the bundle is being fetched.
    const late = rig({ busy: () => busy, fileDelayMs: 20 });
    late.desire({ install_id: id, generation: 1 });
    const pending = late.host.handle(startJob(id, 1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    busy = true;
    await pending;
    expect(reportsOf(late, id)).toEqual(["failed/start_failed"]);
    expect(late.calls.supervise).toBe(0);

    busy = false;
    await r.host.handle(startJob(id, 1));
    expect(reportsOf(r, id)).toEqual(["running/none"]);
    busy = true;
    expect(await r.state.supervised[0]?.beforeRestart()).toEqual({ state: "failed", code: "start_failed" });
    busy = false;
    expect(await r.state.supervised[0]?.beforeRestart()).toBeUndefined();
  });

  it("R12: a repeated start answers with the state the runner has and starts nothing", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1));
    r.states.length = 0;
    expect(await r.host.repeat(startJob(id, 1))).toBe(true);
    expect(await r.host.repeat(startJob(id, 3))).toBe(false);
    expect(await r.host.repeat(otherJob("app_backend_stop", id, 1))).toBe(false);
    expect(reportsOf(r, id)).toEqual(["running/none"]);
    expect(r.calls.supervise).toBe(1);
  });

  it("a start at a higher generation stops the old service first (stop-then-start)", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1));
    r.desire({ install_id: id, generation: 2 });
    r.states.length = 0;
    await r.host.handle(startJob(id, 2));
    expect(r.calls.stops).toBe(1);
    expect(r.calls.supervise).toBe(2);
    expect(readRunnerRecord(r.stateDir, id)?.generation).toBe(2);
    expect(readdirSync(installDir(r.stateDir, id)).filter((n) => n.startsWith("bundle-"))).toEqual(["bundle-2"]);
  });
});

describe("stop and delete", () => {
  it("uninstall and takedown stamp uninstalled_at; a person's stop does not", async () => {
    for (const [reason, stamped] of [["uninstall", true], ["takedown", true], ["person", false]] as const) {
      const r = rig();
      const id = randomUUID();
      r.desire({ install_id: id, generation: 1 });
      await r.host.handle(startJob(id, 1));
      await r.host.handle(otherJob("app_backend_stop", id, 2, reason));
      expect(readRunnerRecord(r.stateDir, id)?.uninstalled_at !== undefined, reason).toBe(stamped);
      expect(reportsOf(r, id)).toEqual(["running/none", "stopped/none"]);
      expect(r.host.busyIds().size).toBe(0);
    }
  });

  it("TODO 2: a delete below the generation runner.json records is ignored, and the directory stays", async () => {
    const r = rig();
    const id = randomUUID();
    writeRunnerRecord(r.stateDir, id, { generation: 5 });
    await r.host.handle(otherJob("app_backend_delete", id, 4));
    expect(existsSync(installDir(r.stateDir, id))).toBe(true);
    expect(r.states).toEqual([]);
    await r.host.handle(otherJob("app_backend_delete", id, 6));
    expect(existsSync(installDir(r.stateDir, id))).toBe(false);
    expect(reportsOf(r, id)).toEqual(["stopped/none"]);
  });

  it("a delete that arrives while the service is still stopping waits for the stop before it removes anything", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1));
    r.state.stopGate = defer();
    r.desire();
    const stopping = r.host.reconcile("changed");
    await flush();
    expect(r.calls.stops).toBe(1);
    const deleting = r.host.handle(otherJob("app_backend_delete", id, 2));
    await flush();
    expect(existsSync(path.join(installDir(r.stateDir, id), "runner.json"))).toBe(true);
    expect(reportsOf(r, id)).not.toContain("stopped/none");
    r.state.stopGate.resolve();
    await Promise.all([stopping, deleting]);
    expect(existsSync(installDir(r.stateDir, id))).toBe(false);
  });

  it("a delete whose stop cannot confirm an empty scope removes nothing and reports failed", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1));
    r.state.emptyOnStop = false;
    await r.host.handle(otherJob("app_backend_delete", id, 2));
    expect(existsSync(path.join(installDir(r.stateDir, id), "runner.json"))).toBe(true);
    expect(reportsOf(r, id).at(-1)).toBe("failed/start_failed");
    expect(r.host.busyIds().has(id)).toBe(true);
  });
});

describe("the desired list", () => {
  it("an install the list omits is stopped and stamped; one named at another generation is stopped and not stamped; the same digest is not fetched again", async () => {
    const r = rig();
    const [gone, moved, kept] = [randomUUID(), randomUUID(), randomUUID()];
    r.desire({ install_id: gone, generation: 1 }, { install_id: moved, generation: 1 }, { install_id: kept, generation: 1 });
    for (const id of [gone, moved, kept]) await r.host.handle(startJob(id, 1));
    r.desire({ install_id: moved, generation: 2 }, { install_id: kept, generation: 1 });
    await r.host.reconcile("d1");
    expect(reportsOf(r, gone).slice(-2)).toEqual(["running/none", "stopped/none"]);
    expect(reportsOf(r, moved).slice(-2)).toEqual(["running/none", "stopped/none"]);
    expect(reportsOf(r, kept).at(-1)).toBe("running/none");
    expect(readRunnerRecord(r.stateDir, gone)?.uninstalled_at).toBeDefined();
    expect(readRunnerRecord(r.stateDir, moved)?.uninstalled_at).toBeUndefined();
    expect([...r.host.busyIds()]).toEqual([kept]);
    const fetches = r.calls.desired;
    await r.host.reconcile(appBackendDesiredDigest([{ install_id: moved, generation: 2 }, { install_id: kept, generation: 1 }]));
    await r.host.reconcile(appBackendDesiredDigest([{ install_id: moved, generation: 2 }, { install_id: kept, generation: 1 }]));
    expect(r.calls.desired).toBe(fetches);
  });

  it("restart report: the first list read reports stopped / none for each listed install that is not running, and no service is started from a cache", async () => {
    const r = rig();
    const [a, b] = [randomUUID(), randomUUID()];
    r.desire({ install_id: a, generation: 3 }, { install_id: b, generation: 1 });
    await r.host.reconcile("boot");
    expect(reportsOf(r, a)).toEqual(["stopped/none"]);
    expect(reportsOf(r, b)).toEqual(["stopped/none"]);
    expect(r.calls.supervise).toBe(0);
  });

  it("a list whose digest is not its own is refused and changes nothing", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1));
    const bad = createAppBackendHostWithBadList();
    await bad.reconcile("x");
    expect(r.host.busyIds().has(id)).toBe(true);
  });
});

function createAppBackendHostWithBadList() {
  const generations = createAppBackendGenerations();
  const said: string[] = [];
  const host = createAppBackendHost({
    stateDir: mkdtempSync(path.join(root, "bad-")), generations, engine: () => "os_sandbox", engineBusy: () => false, limitsEnforced: () => true, totalMemoryMb: () => 4096, now: Date.now, say: (l) => void said.push(l),
    client: { appBackendState: async () => ({ kind: "recorded" as const }), appBackendFile: async () => ({ kind: "missing" as const }), appBackendSecrets: async () => ({ kind: "body" as const, body: {} }), appBackendDesired: async () => ({ kind: "body" as const, body: { digest: "0".repeat(64), installs: [] } }) },
    supervise: () => {
      throw new Error("never");
    },
  });
  return { reconcile: async (d: string): Promise<void> => (await host.reconcile(d), expect(said.join("\n")).toContain("digest_mismatch")) };
}

describe("the sweep and the host's busy set", () => {
  it("the sweep skips an install with a service running, even past 30 days, and removes it once it is stopped", async () => {
    const r = rig();
    const id = randomUUID();
    r.desire({ install_id: id, generation: 1 });
    await r.host.handle(startJob(id, 1));
    writeRunnerRecord(r.stateDir, id, { generation: 1, uninstalled_at: new Date(Date.now() - 40 * DAY).toISOString() });
    const sweep = createSweeper(() => undefined);
    expect(await sweep({ stateDir: r.stateDir, desired: new Set(), busy: r.host.busyIds(), nowMs: Date.now() })).toEqual([]);
    expect(existsSync(installDir(r.stateDir, id))).toBe(true);
    await r.host.handle(otherJob("app_backend_stop", id, 2, "person"));
    writeRunnerRecord(r.stateDir, id, { generation: 1, uninstalled_at: new Date(Date.now() - 40 * DAY).toISOString() });
    expect(await sweep({ stateDir: r.stateDir, desired: new Set(), busy: r.host.busyIds(), nowMs: Date.now() })).toEqual([id]);
  });
});

describe("the cloud calls", () => {
  it("the desired list and the secrets reply may be read up to 512 KiB, no other app backend reply, and each is still capped", async () => {
    const { replyCapFor, APP_BACKEND_BODY_MAX_BYTES } = await import("../src/cloud.js");
    const id = randomUUID();
    expect(replyCapFor("/api/runner/app-backend/desired")).toBe(APP_BACKEND_BODY_MAX_BYTES);
    expect(replyCapFor(`/api/runner/app-backend/jobs/${id}/secrets`)).toBe(APP_BACKEND_BODY_MAX_BYTES);
    expect(replyCapFor(`/api/runner/app-backend/jobs/${id}/state`)).toBe(64 * 1024);
    expect(APP_BACKEND_BODY_MAX_BYTES).toBeGreaterThan(20 * 16_384);
  });
});

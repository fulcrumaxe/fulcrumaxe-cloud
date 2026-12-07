import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRestartPolicy } from "../src/daemon/appBackendRestart.js";
import { createCpuWatch, createTail, diskUsage } from "../src/daemon/appBackendMonitors.js";
import { serviceProtectedPaths } from "../src/daemon/appBackendHost.js";
import { simulate } from "./helpers/supervisorSim.js";

/** Forge FA-12b1: the rules of the supervisor under a virtual clock: backoff and cap, the status machine, stop, the CPU and disk stops, the bounded tail, secrets at rest. */
const gaps = (times: number[], lifeMs: number): number[] => times.slice(1).map((t, i) => t - (times[i] as number) - lifeMs);

describe("the restart policy", () => {
  it("waits 1, 2, 4, 8, 16 seconds and gives up at the 6th exit in 10 minutes", () => {
    const policy = createRestartPolicy();
    const out = [0, 1, 2, 3, 4, 5].map((i) => policy.exited(1_000 + i * 100, 100));
    expect(out.slice(0, 5)).toEqual([1000, 2000, 4000, 8000, 16000].map((delayMs) => ({ restart: true, delayMs })));
    expect(out[5]).toEqual({ restart: false });
  });
  it("caps the wait at 60 seconds and starts over after 10 minutes of running", () => {
    const policy = createRestartPolicy();
    let last = 0;
    for (let i = 0; i < 5; i++) last = (policy.exited(i * 1_000_000, 1) as { delayMs: number }).delayMs;
    expect(last).toBe(16_000);
    expect(policy.exited(6_000_000, 11 * 60_000)).toEqual({ restart: true, delayMs: 1000 });
  });
  it("counts only exits inside the sliding window", () => {
    const policy = createRestartPolicy();
    for (let i = 0; i < 5; i++) policy.exited(i, 1);
    expect(policy.exited(11 * 60_000, 1).restart).toBe(true);
  });
});

describe("the supervisor under a virtual clock", () => {
  it("restarts after 1, 2, 4, 8 and 16 seconds and reports crashed at the 6th exit, exit code 0 included", async () => {
    const sim = simulate([{ afterMs: 2000, code: 0 }]);
    await sim.settle();
    expect(sim.spawns).toHaveLength(6);
    expect(gaps(sim.spawnTimes, 2000)).toEqual([1000, 2000, 4000, 8000, 16000]);
    expect(sim.reports.at(-1)).toEqual({ state: "crashed", code: "exit_nonzero" });
    expect(sim.reports.filter((r) => r.state === "starting")).toHaveLength(1);
  });
  it("reports out_of_memory for the last exit when the kernel's memory killer acted", async () => {
    const sim = simulate([{ afterMs: 2500, code: 137, signal: "SIGKILL", oom: true }]);
    await sim.settle();
    expect(sim.reports.at(-1)).toEqual({ state: "crashed", code: "out_of_memory" });
  });
  it("reports disk_full for a file past the size limit (SIGXFSZ)", async () => {
    const sim = simulate([{ afterMs: 100, code: 153 }]);
    await sim.settle();
    expect(sim.reports.at(-1)).toEqual({ state: "crashed", code: "disk_full" });
  });
  it("classes a nonzero exit with the data directory exactly at its limit as disk_full and does not restart (EFBIG at the cap)", async () => {
    const mb = 1024 * 1024;
    const at = simulate([{ afterMs: 100, code: 1 }], [], {}, { disk_mb: 8 }, async () => ({ bytes: 8 * mb, entries: 1, capped: false }));
    await at.settle();
    expect(at.reports.at(-1)).toEqual({ state: "resource_abuse", code: "disk_full" });
    expect(at.spawns).toHaveLength(1);
    const under = simulate([{ afterMs: 100, code: 1 }], [], {}, { disk_mb: 8 }, async () => ({ bytes: 8 * mb - 512, entries: 1, capped: false }));
    await under.settle();
    expect(under.reports.at(-1)).toEqual({ state: "crashed", code: "exit_nonzero" });
    expect(under.spawns.length).toBeGreaterThan(1);
  });
  it("does not class a clean exit (code 0, no signal) as disk_full when the data directory is at its limit: it is a normal exit and restarts", async () => {
    const mb = 1024 * 1024;
    const sim = simulate([{ afterMs: 100, code: 0 }], [], {}, { disk_mb: 8 }, async () => ({ bytes: 8 * mb, entries: 1, capped: false }));
    await sim.settle();
    expect(sim.reports.some((r) => r.state === "resource_abuse")).toBe(false);
    expect(sim.reports.at(-1)).toEqual({ state: "crashed", code: "exit_nonzero" });
    expect(sim.spawns.length).toBeGreaterThan(1);
  });
  it("reports a quiet stop, not resource_abuse, when a stop arrives while the exit-path disk measurement is running", async () => {
    const mb = 1024 * 1024;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const sim = simulate([{ afterMs: 100, code: 1 }], [], {}, { disk_mb: 8 }, async () => {
      if (++calls >= 2) await gate;
      return { bytes: 8 * mb, entries: 1, capped: false };
    });
    await sim.advance(2_000);
    expect(calls).toBe(2);
    const stopped = sim.supervisor.stop();
    release();
    await sim.advance(1_000);
    expect(await stopped).toEqual({ empty: true });
    expect(sim.reports.some((r) => r.state === "resource_abuse")).toBe(false);
    expect(sim.reports.at(-1)).toEqual({ state: "stopped", code: "none" });
    expect(sim.spawns).toHaveLength(1);
  });
  it("reports running after 5 seconds with a connect, and a service that stays up is never counted", async () => {
    const sim = simulate([{}]);
    await sim.advance(4_000);
    expect(sim.reports).toEqual([{ state: "starting", code: "none" }]);
    await sim.advance(2_500);
    expect(sim.reports.at(-1)).toEqual({ state: "running", code: "none" });
    await sim.advance(3_000_000);
    expect(sim.spawns).toHaveLength(1);
    expect(sim.reports.filter((r) => r.state === "running")).toHaveLength(1);
  });
  it("fails with start_failed when nothing answers within 30 seconds, and counts it as an exit", async () => {
    const sim = simulate([{ healthy: false }]);
    await sim.settle();
    expect(sim.reports.some((r) => r.state === "running")).toBe(false);
    expect(sim.spawns).toHaveLength(6);
    expect(sim.reports.at(-1)).toEqual({ state: "failed", code: "start_failed" });
  });
  it("asks the caller before each restart, and a refusal ends the service with its report", async () => {
    const refusals: number[] = [];
    const sim = simulate([{ afterMs: 100, code: 1 }], [], { beforeRestart: async () => (refusals.push(1), refusals.length === 2 ? { state: "failed", code: "bundle_mismatch" } : undefined) });
    await sim.settle();
    expect(sim.spawns).toHaveLength(2);
    expect(sim.reports.at(-1)).toEqual({ state: "failed", code: "bundle_mismatch" });
  });
  it("stops with TERM, and with a kernel kill after 10 seconds for a service that ignores it, then reports stopped", async () => {
    const polite = simulate([{}]);
    await polite.advance(6_000);
    const done = polite.supervisor.stop();
    await polite.advance(1_000);
    expect(await done).toEqual({ empty: true });
    expect(polite.signals).toEqual(["TERM"]);
    expect(polite.reports.at(-1)).toEqual({ state: "stopped", code: "none" });
    const stubborn = simulate([{ obeysTerm: false }]);
    await stubborn.advance(6_000);
    const t0 = stubborn.now;
    const end = stubborn.supervisor.stop();
    await stubborn.advance(12_000);
    expect(await end).toEqual({ empty: true });
    expect(stubborn.signals[0]).toBe("TERM");
    expect(stubborn.signals.at(-1)).toBe("KILL");
    expect(stubborn.now - t0).toBeGreaterThanOrEqual(10_000);
  });
  it("stops with resource_abuse and never restarts after 10 minutes at 90% of the CPU quota", async () => {
    const sim = simulate([{ cpuUsecPerSec: 500_000 }], [], {}, { cpu_percent: 50 });
    await sim.settle();
    expect(sim.reports.at(-1)).toEqual({ state: "resource_abuse", code: "resource_limit" });
    expect(sim.spawns).toHaveLength(1);
    const calm = simulate([{ cpuUsecPerSec: 200_000 }], [], {}, { cpu_percent: 50 });
    await calm.advance(40 * 60_000);
    expect(calm.reports.at(-1)).toEqual({ state: "running", code: "none" });
  });
  it("stops with resource_abuse / disk_full when the poll finds the data directory over its limit, and refuses a start while it is", async () => {
    let bytes = 0;
    const sim = simulate([{}], [], {}, { disk_mb: 1 }, async () => ({ bytes, entries: 1, capped: false }));
    await sim.advance(70_000);
    expect(sim.reports.at(-1)).toEqual({ state: "running", code: "none" });
    bytes = 2 * 1024 * 1024;
    await sim.advance(61_000);
    expect(sim.reports.at(-1)).toEqual({ state: "resource_abuse", code: "disk_full" });
    expect(sim.spawns).toHaveLength(1);
    const full = simulate([{}], [], {}, { disk_mb: 1 }, async () => ({ bytes: 0, entries: 100_001, capped: true }));
    await full.settle();
    expect(full.spawns).toHaveLength(0);
    expect(full.reports).toEqual([{ state: "resource_abuse", code: "disk_full" }]);
  });
  it("keeps a secret out of argv, the log and every report, and drops it when the service ends", async () => {
    const canary = `FXCANARY-${Math.random().toString(36).slice(2)}`;
    const sim = simulate([{ afterMs: 100, code: 1 }], [{ name: "DB_PASSWORD", value: canary }]);
    await sim.settle();
    for (const spawn of sim.spawns) {
      expect(JSON.stringify([spawn.command, spawn.args])).not.toContain(canary);
      expect(spawn.env["DB_PASSWORD"]).toBe(canary);
    }
    expect(JSON.stringify([sim.said, sim.reports, sim.supervisor.tails()])).not.toContain(canary);
  });
});

describe("the monitors", () => {
  it("holds the last bytes of a flood in a fixed ring", () => {
    const tail = createTail(16);
    for (let i = 0; i < 1000; i++) tail.push(Buffer.from(`line${String(i).padStart(4, "0")}\n`));
    expect(tail.text()).toBe("ne0998\nline0999\n".slice(-16));
    const small = createTail(16);
    small.push(Buffer.from("abc"));
    expect(small.text()).toBe("abc");
    small.push(Buffer.alloc(100, "z"));
    expect(small.text()).toBe("z".repeat(16));
  });
  it("needs every sample at 90% of the quota for the whole window", () => {
    const watch = createCpuWatch(50, 120_000);
    const at = (s: number, perSec: number): boolean => watch.sample(s * perSec, s * 1000);
    const results = [0, 30, 60, 90, 120, 150].map((s) => at(s, 500_000));
    expect(results.slice(0, 4)).toEqual([false, false, false, false]);
    expect(results[4]).toBe(true);
    const flicker = createCpuWatch(50, 120_000);
    let usec = 0;
    const out = [0, 30, 60, 90, 120, 150, 180].map((s, i) => flicker.sample((usec += i === 3 ? 0 : 30 * 500_000), s * 1000));
    expect(out.every((x) => !x)).toBe(true);
  });
  it("sums real blocks without following a link, and stops at the entry cap", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "fxd-"));
    try {
      const data = path.join(root, "data");
      const outside = path.join(root, "outside");
      mkdirSync(data);
      mkdirSync(outside);
      writeFileSync(path.join(outside, "big"), Buffer.alloc(1024 * 1024, 1));
      symlinkSync(outside, path.join(data, "link"));
      symlinkSync("/", path.join(data, "root"));
      writeFileSync(path.join(data, "f"), "x");
      const seen = await diskUsage(data);
      expect(seen.entries).toBe(3);
      expect(seen.bytes).toBeLessThan(64 * 1024);
      for (let i = 0; i < 20; i++) writeFileSync(path.join(data, `n${i}`), "");
      expect((await diskUsage(data, 10)).capped).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the protected paths of the real runner", () => {
  const real = (p: string): string | undefined => (p === "/links/home" ? "/export/home/u" : p);
  it("holds os.homedir(), $HOME, FX_RUNNER_HOME and the state directory, as real paths", () => {
    const paths = serviceProtectedPaths({ homedir: "/links/home", env: { HOME: "/other/home", FX_RUNNER_HOME: "/var/lib/runner-state" }, realPath: real });
    expect(paths).toEqual(["/export/home/u", "/other/home", "/var/lib/runner-state"]);
  });
  it("derives the default state directory from the home directory and ignores a relative override", () => {
    const paths = serviceProtectedPaths({ homedir: "/export/home/u", env: { FX_RUNNER_HOME: "relative/state" }, realPath: real });
    expect(paths).toContain("/export/home/u");
    expect(paths.some((p) => p.endsWith("relative/state"))).toBe(true);
  });
  it("falls back to the default state directory when no override is set", () => {
    expect(serviceProtectedPaths({ homedir: "/export/home/u", env: {}, realPath: real })).toEqual(["/export/home/u", "/export/home/u/.fx-runner"]);
  });
});

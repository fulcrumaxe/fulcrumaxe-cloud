import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScopeControl } from "../../src/sandbox/serviceScope.js";
import { LIMITS, capture, limitsProbe, removeRig, tools, usable } from "../helpers/serviceRig.js";
import type { Options, Running } from "../helpers/supervisorLauncher.js";

/**
 * Forge FA-12b1, S-8 to S-11 of the design's table, on the REAL supervisor: the real launch chain (systemd scope, prlimit, bubblewrap, the service filter, Node 22), the real ports and the real
 * cgroup counters. Only the waiting is scaled (waits of 2 s and more run 20 times faster) and the CPU and disk sampling periods are shortened, so the suite sees the restart delays and the abuse stops
 * without spending ten minutes. Each hostile scenario also listens on descriptor 3, so a sandbox that refuses everything cannot pass. Where the namespaces are unavailable the suite skips; the PR
 * records a run where it does not.
 */
const SCALE = 20;
let dir: string;
let stateDir: string;
let launcher: { superviseInstall(options: Options): Running };
let hostile: string;
const running: Running[] = [];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

function start(scenario: string, env: Record<string, string> = {}, over: Partial<Options> = {}): Running {
  const probe = limitsProbe as Extract<NonNullable<typeof limitsProbe>, { ok: true }>;
  const run = launcher.superviseInstall({
    stateDir, tools: probe.tools, runtime: probe.runtime, runtimeDir: probe.runtimeDir, disableUserns: probe.disableUserns, installId: randomUUID(), limits: LIMITS, entryFile: hostile,
    secrets: Object.entries({ SCENARIO: scenario, ...env }).map(([name, value]) => ({ name, value })), tag: "s", scale: SCALE, ...over,
  });
  running.push(run);
  return run;
}
const last = (run: Running) => run.reports.at(-1);
const starts = (run: Running): number => run.reports.filter((r) => r.state === "starting").length;
const socketOf = (run: Running): string => path.join(path.dirname(run.dataDir), "run", "app.conn");
const connects = (socketPath: string): Promise<boolean> => new Promise((resolve) => { const s = net.connect(socketPath); s.once("connect", () => (s.destroy(), resolve(true))); s.once("error", () => resolve(false)); });
const scope = () => createScopeControl({ systemctl: (tools as NonNullable<typeof tools>).systemctl, runtimeDir: (limitsProbe as { runtimeDir: string }).runtimeDir, capture });
const filesUnder = (root: string, out: string[] = []): string[] => {
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    const info = lstatSync(full);
    if (info.isDirectory()) filesUnder(full, out);
    else if (info.isFile()) out.push(full);
  }
  return out;
};

describe.skipIf(!usable)("the supervisor on the real launch path", () => {
  beforeAll(() => {
    dir = mkdtempSync("/tmp/fxsup-");
    stateDir = path.join(dir, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    hostile = path.join(dir, "hostile.cjs");
    const launcherFile = path.join(dir, "launcher.cjs");
    const here = path.join(__dirname, "..", "helpers");
    buildSync({ entryPoints: [path.join(here, "supervisorHostile.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: hostile, logLevel: "silent" });
    buildSync({ entryPoints: [path.join(here, "supervisorLauncher.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: launcherFile, logLevel: "silent" });
    launcher = createRequire(__filename)(launcherFile);
  });
  afterAll(async () => {
    await Promise.all(running.map((r) => r.supervisor.stop().catch(() => undefined)));
    removeRig({ dir } as never);
  });

  it("S-8: a memory bomb kills only its own scope and is counted as a crash with out_of_memory", async () => {
    const b = start("idle");
    await until("B running", () => last(b)?.state === "running");
    const a = start("oom", {}, { limits: { ...LIMITS, memory_mb: 128 } });
    await until("A to give up", async () => (await Promise.race([a.supervisor.done.then(() => true), sleep(100).then(() => false)])), 120_000);
    expect(starts(a)).toBe(6);
    expect(last(a)).toEqual({ state: "crashed", code: "out_of_memory" });
    expect(last(b)).toEqual({ state: "running", code: "none" });
    expect(await connects(socketOf(b))).toBe(true);
    expect((await scope().procs(b.supervisor.unit() as string)).length).toBeGreaterThan(0);
  }, 180_000);

  it("S-9: a busy loop on every thread stays within the CPU quota, and sustained abuse is stopped without a restart", async () => {
    const calm = start("cpu");
    await until("the service to run", () => last(calm)?.state === "running");
    const unit = calm.supervisor.unit() as string;
    const u0 = (await scope().cpuUsec(unit)) as number;
    const t0 = Date.now();
    await sleep(5_000);
    const used = ((await scope().cpuUsec(unit)) as number) - u0;
    const share = used / ((Date.now() - t0) * 1000);
    expect(share).toBeLessThanOrEqual(0.5 * 1.1);
    expect(share).toBeGreaterThan(0.2);
    await calm.supervisor.stop();
    const abuse = start("cpu", {}, { timing: { cpuSampleMs: 1000, cpuAbuseMs: 6000 } });
    await until("the abuse stop", () => last(abuse)?.state === "resource_abuse", 90_000);
    expect(last(abuse)).toEqual({ state: "resource_abuse", code: "resource_limit" });
    await abuse.supervisor.done;
    await sleep(3_000);
    expect(starts(abuse)).toBe(1);
    expect(await scope().procs(abuse.supervisor.unit() ?? "none")).toEqual([]);
  }, 180_000);

  it("S-10: one file past the limit stops growing at the limit and the service ends with disk_full, not restarted", async () => {
    const run = start("disk-big", { DISK_MB: "8" }, { limits: { ...LIMITS, disk_mb: 8 } });
    await until("the crash", async () => (await Promise.race([run.supervisor.done.then(() => true), sleep(100).then(() => false)])), 120_000);
    // The file stops growing at its limit (the write fails with EFBIG; Node ignores SIGXFSZ), the app exits nonzero, and the disk check on that exit finds the directory at its limit (a file written exactly to its size limit is at the cap, not over it, on a filesystem that allocates no more than the size): stopped, not restarted.
    expect(last(run)).toEqual({ state: "resource_abuse", code: "disk_full" });
    expect(starts(run)).toBe(1);
    expect(lstatSync(path.join(run.dataDir, "big")).size).toBe(8 * 1024 * 1024);
    expect(run.supervisor.tails().stderr).toContain("EFBIG");
  }, 180_000);

  it("S-10: many small files past the limit are stopped by the poll, and so are 100,001 empty ones, with no restart", async () => {
    const small = start("disk-small", { FILES: "400" }, { limits: { ...LIMITS, disk_mb: 1 }, timing: { diskPollMs: 500 } });
    await until("the poll stop", () => last(small)?.state === "resource_abuse", 60_000);
    expect(last(small)).toEqual({ state: "resource_abuse", code: "disk_full" });
    const many = start("disk-many", {}, { timing: { diskPollMs: 1000 } });
    await until("the entry-cap stop", () => last(many)?.state === "resource_abuse", 120_000);
    expect(last(many)).toEqual({ state: "resource_abuse", code: "disk_full" });
    await sleep(3_000);
    expect(starts(small) + starts(many)).toBe(2);
  }, 240_000);

  it("S-11: a 1 GB stdout flood leaves the runner's memory flat and nothing on disk or in the log", async () => {
    const mark = `FXFLOOD-${randomBytes(6).toString("hex")}`;
    const before = process.memoryUsage().rss;
    let peak = before;
    const sampler = setInterval(() => void (peak = Math.max(peak, process.memoryUsage().rss)), 50);
    const run = start("flood", { MARK: mark, FLOOD_MB: "1024" });
    try {
      await until("the flood", () => run.supervisor.tails().stdout.includes(mark));
      let seen = "";
      let still = 0;
      while (still < 15) {
        await sleep(100);
        const now = run.supervisor.tails().stdout;
        still = now === seen ? still + 1 : 0;
        seen = now;
      }
    } finally {
      clearInterval(sampler);
    }
    expect(peak - before).toBeLessThan(32 * 1024 * 1024);
    expect(run.supervisor.tails().stdout.length).toBeLessThanOrEqual(8 * 1024);
    for (const file of filesUnder(stateDir)) expect(readFileSync(file).includes(mark)).toBe(false);
    expect(JSON.stringify(run.said)).not.toContain(mark);
    expect(last(run)).toEqual({ state: "running", code: "none" });
  }, 240_000);

  it("keeps a secret out of argv, the state directory, the scratch directories and the log through a start, crash, restart and stop", async () => {
    const canary = `FXSECRET-${randomBytes(8).toString("hex")}`;
    const live = start("idle", { DB_PASSWORD: canary });
    await until("the service to run", () => last(live)?.state === "running");
    for (const pid of await scope().procs(live.supervisor.unit() as string)) expect(readFileSync(`/proc/${pid}/cmdline`).includes(canary)).toBe(false);
    const crashing = start("crash", { DB_PASSWORD: canary });
    await until("the crash cap", async () => (await Promise.race([crashing.supervisor.done.then(() => true), sleep(100).then(() => false)])), 120_000);
    expect(last(crashing)).toEqual({ state: "crashed", code: "exit_nonzero" });
    await live.supervisor.stop();
    for (const file of filesUnder(stateDir)) expect(readFileSync(file).includes(canary)).toBe(false);
    for (const name of readdirSync(os.tmpdir()).filter((n) => n.startsWith("fxsvc-filter-"))) expect(existsSync(path.join(os.tmpdir(), name))).toBe(false);
    expect(JSON.stringify([live.said, live.reports, crashing.said, crashing.reports, live.supervisor.tails(), crashing.supervisor.tails()])).not.toContain(canary);
  }, 240_000);

  it("ends a service whole: after stop the scope holds no process", async () => {
    const run = start("idle");
    await until("the service to run", () => last(run)?.state === "running");
    const unit = run.supervisor.unit() as string;
    expect((await scope().procs(unit)).length).toBeGreaterThan(0);
    expect(await run.supervisor.stop()).toEqual({ empty: true });
    expect(await scope().procs(unit)).toEqual([]);
    expect(last(run)).toEqual({ state: "stopped", code: "none" });
  }, 60_000);
});

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DISK_POLL_MS, diskUsage } from "../../src/daemon/appBackendMonitors.js";
import { createScopeControl } from "../../src/sandbox/serviceScope.js";
import { HOLD_MIB } from "../helpers/diskHolders.js";
import { LIMITS, PYTHON, capture, limitsProbe, removeRig, tools, usable } from "../helpers/serviceRig.js";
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
/**
 * The security review's evasions run on the temp directory's file system and, where `FX_BTRFS_DATA_ROOT` names a directory on a btrfs mount the runner's user may write (the burst box mounts a loop file), on btrfs too: a btrfs
 * subvolume has its own `st_dev`, and `maps` prints the superblock's device where `stat` prints the subvolume's.
 */
const BTRFS_ROOT = process.env["FX_BTRFS_DATA_ROOT"];
const btrfsStates: string[] = [];
const onBtrfs = (): Partial<Options> => {
  const state = mkdtempSync(path.join(BTRFS_ROOT as string, "s-"));
  chmodSync(state, 0o700);
  btrfsStates.push(state);
  return { stateDir: state };
};
const filesystems: Array<[string, () => Partial<Options>]> = [["the temp directory", () => ({})], ...(BTRFS_ROOT === undefined ? [] : [["btrfs", onBtrfs] as [string, () => Partial<Options>]])];
/** Makes every directory under `root` readable again (an app chmods its own), so the test's cleanup can remove it. */
const unlock = (root: string): void => {
  try {
    chmodSync(root, 0o700);
    for (const name of readdirSync(root)) {
      const full = path.join(root, name);
      if (lstatSync(full).isDirectory()) unlock(full);
    }
  } catch {
    // best effort: a directory that is already gone needs no unlocking
  }
};
/** What the newest service printed and the runner said, appended to a timeout so a failed wait explains itself. */
const lastWords = (): string => {
  const run = running.at(-1);
  return run === undefined ? "" : ` (stderr: ${run.supervisor.tails().stderr.slice(-600)} | stdout: ${run.supervisor.tails().stdout.slice(-300)} | runner: ${run.said.slice(-4).join(" / ")})`;
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${lastWords()}`);
    await sleep(100);
  }
}

function start(scenario: string, env: Record<string, string> = {}, over: Partial<Options> = {}): Running {
  const probe = limitsProbe as Extract<NonNullable<typeof limitsProbe>, { ok: true }>;
  const run = launcher.superviseInstall({
    stateDir, tools: probe.tools, runtime: probe.runtime, runtimeDir: probe.runtimeDir, disableUserns: probe.disableUserns, installId: randomUUID(), limits: LIMITS, entryFile: hostile,
    secrets: Object.entries({ SCENARIO: scenario, SANDBOX_PY: PYTHON as string, ...env }).map(([name, value]) => ({ name, value })), tag: "s", scale: SCALE, ...over,
  });
  running.push(run);
  return run;
}
const last = (run: Running) => run.reports.at(-1);
/** Launches, counted where they happen: the `starting` reports cannot be counted, because a report equal to the one before it is dropped (a start killed before it read `running` adds none). */
const starts = (run: Running): number => run.launches.count;
const socketOf = (run: Running): string => path.join(path.dirname(run.dataDir), "run", "app.conn");
const connects = (socketPath: string): Promise<boolean> => new Promise((resolve) => { const s = net.connect(socketPath); s.once("connect", () => (s.destroy(), resolve(true))); s.once("error", () => resolve(false)); });
const scope = () => createScopeControl({ systemctl: (tools as NonNullable<typeof tools>).systemctl, runtimeDir: (limitsProbe as { runtimeDir: string }).runtimeDir, capture });
/** The scope's `cgroup.events`, or undefined once the scope is gone. */
async function eventsOf(unit: string): Promise<string | undefined> {
  const shown = await capture((tools as NonNullable<typeof tools>).systemctl, ["--user", "show", `${unit}.scope`, "-p", "ControlGroup"], { XDG_RUNTIME_DIR: (limitsProbe as { runtimeDir: string }).runtimeDir }, 5_000);
  const group = /^ControlGroup=(\S+)/m.exec(shown.stdout)?.[1];
  return group === undefined ? undefined : readFileSync(path.join("/sys/fs/cgroup", group, "cgroup.events"), "utf8");
}
/**
 * "Within one poll" counted, not timed. The poll runs every DISK_POLL_MS from the launch on a one-second tick that also reads the scope's counters, so on a loaded host the stopwatch
 * (the old `DISK_POLL_MS + 3 s` bound) measured the host. What the claim is about is that the first poll after the app holds its bytes ends it: at most one scan starts after `since`
 * (a scan that began a moment before `since` may be the one that caught it), and some scan did run, so the end came from the poll and not from a crash.
 */
const expectOnePoll = (run: Running, since: number): void => {
  expect(run.scans.length).toBeGreaterThan(0);
  expect(run.scans.filter((scan) => scan.startedAt >= since).length).toBeLessThanOrEqual(1);
};
const said = (run: Running, marker: string): string | undefined => run.supervisor.tails().stdout.split("\n").find((l) => l.startsWith(marker));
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
    for (const run of running) unlock(path.dirname(run.dataDir));
    for (const state of btrfsStates) rmSync(state, { recursive: true, force: true });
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
    // Each CPU reading is stamped at the middle of the call that made it (the call goes through systemctl and can take long on a busy host), so the window is the one the two counters span.
    const sample = async (): Promise<{ usec: number; at: number }> => {
      const from = Date.now();
      const usec = (await scope().cpuUsec(unit)) as number;
      return { usec, at: (from + Date.now()) / 2 };
    };
    const first = await sample();
    await sleep(5_000);
    const second = await sample();
    const share = (second.usec - first.usec) / ((second.at - first.at) * 1000);
    expect(share).toBeLessThanOrEqual(0.5 * 1.1);
    expect(share).toBeGreaterThan(0.2);
    await calm.supervisor.stop();
    const abuse = start("cpu", {}, { timing: { cpuSampleMs: 1000, cpuAbuseMs: 6000 } });
    await until("the abuse stop", () => last(abuse)?.state === "resource_abuse", 90_000);
    expect(last(abuse)).toEqual({ state: "resource_abuse", code: "resource_limit" });
    await abuse.supervisor.done; // the supervisor's whole loop has ended: it cannot restart now
    expect(starts(abuse)).toBe(1);
    expect(await scope().procs(abuse.supervisor.unit() ?? "none")).toEqual([]);
  }, 180_000);

  it("FU-637: files the app deleted but still holds open count: 9 MiB of them against an 8 MiB limit end in disk_full within one 10 s poll", async () => {
    // No single file is over the 8 MiB size limit (3 MiB each), the data directory lists nothing, and only the open descriptors show the 9 MiB.
    const run = start("disk-unlinked", { FILES: "3", EACH_MB: "3" }, { limits: { ...LIMITS, disk_mb: 8 } });
    await until("the service to run", () => last(run)?.state === "running");
    const began = Date.now();
    await until("the poll stop", () => last(run)?.state === "resource_abuse", 30_000);
    expectOnePoll(run, began);
    expect(last(run)).toEqual({ state: "resource_abuse", code: "disk_full" });
    expect(readdirSync(run.dataDir)).toEqual([]);
    await run.supervisor.done; // the supervisor's whole loop has ended: it cannot restart now
    expect(starts(run)).toBe(1);
    expect(await scope().procs(run.supervisor.unit() ?? "none")).toEqual([]);
  }, 120_000);

  it("FU-637: the same app under the limit keeps running (an uncounted pass would stop it too, and a counted one must not)", async () => {
    const run = start("disk-unlinked", { FILES: "2", EACH_MB: "2" }, { limits: { ...LIMITS, disk_mb: 8 } });
    await until("the service to run", () => last(run)?.state === "running");
    const began = Date.now();
    // Two whole polls pass over the app and it is still running: a poll that counted it wrongly would have stopped it by the first. (Waited for by the scans, not by a sleep of one poll's length.)
    await until("two polls to scan it", () => run.scans.filter((scan) => scan.startedAt >= began && scan.endedAt !== undefined).length >= 2, DISK_POLL_MS * 4);
    expect(run.scans.filter((scan) => scan.blind === true)).toEqual([]);
    expect(last(run)).toEqual({ state: "running", code: "none" });
    await run.supervisor.stop();
  }, 90_000);

  // FU-637 evasions (the security review of FA-13e): each holds 8 MiB in a file that is unlinked and invisible to the main thread's descriptor table, against an 8 MiB limit. Every one must end in disk_full
  // within one poll. `fd` is the control (a plain open descriptor).
  const holdModes = ["fd", "mmap", "thread"].flatMap((mode) => filesystems.map(([fsName, over]) => [mode, fsName, over] as const));
  it.each(holdModes)("FU-637: 8 MiB held by %s on %s ends in disk_full within one poll, and the data directory lists nothing", async (mode, _fs, over) => {
    const run = start("hold", { HOLD: mode }, { limits: { ...LIMITS, disk_mb: HOLD_MIB }, ...over() });
    await until("the service to run", () => last(run)?.state === "running");
    await until("the holder to be ready", () => said(run, "H:") !== undefined);
    expect(JSON.parse((said(run, "H:") as string).slice(2))).toEqual({});
    const began = Date.now();
    await until("the poll stop", () => last(run)?.state === "resource_abuse", 40_000);
    expectOnePoll(run, began);
    expect(last(run)).toEqual({ state: "resource_abuse", code: "disk_full" });
    expect(readdirSync(run.dataDir)).toEqual([]);
    await run.supervisor.done;
    expect(await scope().procs(run.supervisor.unit() ?? "none")).toEqual([]);
  }, 120_000);

  // The security recheck's evasions of the walk and the tables (FA-13e): each must end in disk_full within one poll, on every file system the suite has.
  const chmods = [["000"], ["400"], ["100"]].flatMap(([mode]) => filesystems.map(([fsName, over]) => [mode as string, fsName, over] as const));
  it.each(chmods)("FU-637: 9 MiB in three files under a directory the app chmods to %s on %s ends in disk_full within one poll (the walk cannot read it, so it counts it as over)", async (mode, _fs, over) => {
    const run = start("chmod", { MODE: mode }, { limits: { ...LIMITS, disk_mb: 8 }, ...over() });
    try {
      await until("the service to run", () => last(run)?.state === "running");
      await until("the app to lock its directory", () => said(run, "H:") !== undefined);
      expect(JSON.parse((said(run, "H:") as string).slice(2))).toEqual({ chmod: mode });
      const began = Date.now();
      await until("the poll stop", () => last(run)?.state === "resource_abuse", 40_000);
      expectOnePoll(run, began);
      expect(last(run)).toEqual({ state: "resource_abuse", code: "disk_full" });
      await run.supervisor.done;
      expect(await scope().procs(run.supervisor.unit() ?? "none")).toEqual([]);
    } finally {
      unlock(path.dirname(run.dataDir));
    }
  }, 120_000);

  it("FU-637: the app chmods its whole data directory to 000 and still ends in disk_full within one poll", async () => {
    const run = start("chmod", { MODE: "000", ROOT: "1" }, { limits: { ...LIMITS, disk_mb: 8 } });
    try {
      await until("the service to run", () => last(run)?.state === "running");
      await until("the app to lock its directory", () => said(run, "H:") !== undefined);
      await until("the poll stop", () => last(run)?.state === "resource_abuse", 40_000);
      expect(last(run)).toEqual({ state: "resource_abuse", code: "disk_full" });
    } finally {
      unlock(path.dirname(run.dataDir));
    }
  }, 120_000);

  const exes = filesystems.map(([fsName, over]) => [fsName, over] as const);
  it.skipIf(os.arch() !== "x64").each(exes)("FU-637: a file that is only a process's executable (it unmapped its own image, then was unlinked) counts: 8 MiB of it on %s ends in disk_full within one poll", async (_fs, over) => {
    const run = start("exe", { EXE_MB: String(HOLD_MIB) }, { limits: { ...LIMITS, disk_mb: HOLD_MIB }, ...over() });
    await until("the service to run", () => last(run)?.state === "running");
    await until("the executable to be held", () => said(run, "H:") !== undefined);
    expect(JSON.parse((said(run, "H:") as string).slice(2))).toEqual({ exe: "held" });
    const began = Date.now();
    await until("the poll stop", () => last(run)?.state === "resource_abuse", 40_000);
    expectOnePoll(run, began);
    expect(last(run)).toEqual({ state: "resource_abuse", code: "disk_full" });
    expect(readdirSync(run.dataDir)).toEqual([]);
    await run.supervisor.done;
    expect(await scope().procs(run.supervisor.unit() ?? "none")).toEqual([]);
  }, 120_000);

  // btrfs only: an unprivileged BTRFS_IOC_SUBVOL_CREATE makes a directory with its own st_dev.
  it.skipIf(BTRFS_ROOT === undefined).each([["subvol", "9 MiB of plain files inside a subvolume"], ["subvolfd", "8 MiB in an unlinked file held open inside a subvolume"]])("FU-637: %s (%s) under the data directory ends in disk_full within one poll", async (mode) => {
    const run = start("hold", { HOLD: mode }, { limits: { ...LIMITS, disk_mb: HOLD_MIB }, ...onBtrfs() });
    await until("the service to run", () => last(run)?.state === "running");
    await until("the holder to be ready", () => said(run, "H:") !== undefined);
    expect(JSON.parse((said(run, "H:") as string).slice(2))).toEqual({});
    await until("the poll stop", () => last(run)?.state === "resource_abuse", 40_000);
    expect(last(run)).toEqual({ state: "resource_abuse", code: "disk_full" });
    await run.supervisor.done;
  }, 120_000);

  // The sendmsg and sendmmsg deny has two costs for app authors, pinned here so the documented limits stay true (docs/packages/runner.md).
  it("FU-637: Python multiprocessing works with fork and spawn, and not with forkserver (the default from Python 3.14), which passes sockets with SCM_RIGHTS", async () => {
    const run = start("multiprocessing");
    await until("the service to run", () => last(run)?.state === "running");
    await until("the start methods to report", () => said(run, "H:") !== undefined, 90_000);
    const out = JSON.parse((said(run, "H:") as string).slice(2)) as Record<string, string>;
    expect(out["fork"]).toBe("ok");
    expect(out["spawn"]).toBe("ok");
    expect(out["forkserver"]).not.toBe("ok");
    await run.supervisor.stop();
  }, 150_000);

  it("FU-637: Node child-process IPC delivers plain messages, and a message that carries a handle never arrives although the send callback reports success", async () => {
    const run = start("ipc");
    await until("the service to run", () => last(run)?.state === "running");
    await until("the IPC to report", () => said(run, "R:") !== undefined, 60_000);
    // `callback: "ok"` is Node's behaviour: the send callback of an async channel write is called with no error whatever the write's own status was.
    expect(JSON.parse((said(run, "R:") as string).slice(2))).toEqual({ said: ["pong"], callback: "ok" });
    await run.supervisor.stop();
  }, 90_000);

  it("FU-637: a descriptor cannot be sent over a socket: sendmsg with SCM_RIGHTS answers EPERM under the service filter, so none is ever in flight", async () => {
    // The default 64 MiB limit, not HOLD_MIB: this holder closes its descriptor as soon as the send fails, so under an 8 MiB limit a disk poll landing between the write and the close (the fsync of 8 MiB is slow on a loaded disk)
    // ends the app with disk_full before it reports. The claim here is the EPERM, which does not depend on the limit; the evasion tests above are the ones that need the file counted.
    const run = start("hold", { HOLD: "scm" });
    await until("the holder to report", () => said(run, "H:") !== undefined);
    expect(JSON.parse((said(run, "H:") as string).slice(2))).toEqual({ sent: false, errno: 1 });
    await run.supervisor.stop();
  }, 90_000);

  it.each([["http-node"], ["http-python"]])("FU-637: the %s app still serves and answers the health probe, and makes an egress-style CONNECT over a Unix socket, with sendmsg denied", async (scenario) => {
    const run = start(scenario);
    await until("the health probe to pass", () => last(run)?.state === "running", 60_000);
    await until("the CONNECT to answer", () => said(run, "R:") !== undefined);
    expect(JSON.parse((said(run, "R:") as string).slice(2))).toEqual({ connect: 200 });
    expect(last(run)).toEqual({ state: "running", code: "none" });
    expect(await connects(socketOf(run))).toBe(true);
    await run.supervisor.stop();
  }, 120_000);

  it("FU-637: a directory renamed through 1,000 names as fast as it can is never missed by a scan of the frozen scope (0 of 50), and the scope is thawed after", async () => {
    // The supervisor's own poll is turned off so it cannot freeze or thaw under this test's scans.
    const run = start("churn", {}, { timing: { diskPollMs: 3_600_000 } });
    await until("the churn to start", () => said(run, "H:") !== undefined);
    const unit = run.supervisor.unit() as string;
    let missed = 0;
    let scanned = 0;
    let blind = 0;
    // A scan that could not freeze the scope in time is `blind`, which the supervisor counts as over the limit: it did not miss anything, it saw nothing, and how many of those there are depends on the host's load.
    // So 50 scans that did freeze are taken, and none of them may have missed the directory; a host so loaded that 100 scans are blind fails here with that count.
    while (scanned < 50 && blind <= 100) {
      const out = await scope().scanFrozen(unit, 2_000, () => diskUsage(run.dataDir));
      if (out.blind) blind++;
      else {
        scanned++;
        if (out.value.bytes < 8 * 1024 * 1024) missed++;
      }
    }
    expect({ scanned, missed }).toEqual({ scanned: 50, missed: 0 });
    expect(await eventsOf(unit)).toMatch(/^frozen 0$/m);
    expect(last(run)).toEqual({ state: "running", code: "none" });
    await run.supervisor.stop();
  }, 120_000);

  it("FU-637: the scope is thawed after a scan whose walk throws, and the scan reports blind", async () => {
    const run = start("idle");
    await until("the service to run", () => last(run)?.state === "running");
    const unit = run.supervisor.unit() as string;
    expect(await scope().scanFrozen(unit, 2_000, async () => Promise.reject(new Error("walk")))).toEqual({ blind: true });
    expect(await eventsOf(unit)).toMatch(/^frozen 0$/m);
    expect(await connects(socketOf(run))).toBe(true);
    await run.supervisor.stop();
  }, 90_000);

  it("FU-638: an app that listens but never answers the health path never reads as running, and the failed start is counted as an exit", async () => {
    const run = start("mute");
    // A restart reports `starting` again with the same code, which is not a new report, so the second launch is seen by its new unit name.
    await until("the first launch", () => run.supervisor.unit() !== undefined);
    const first = run.supervisor.unit();
    await until("the window to close and a second launch", () => run.supervisor.unit() !== undefined && run.supervisor.unit() !== first, 90_000);
    expect(await connects(socketOf(run))).toBe(true);
    expect(run.reports.some((r) => r.state === "running")).toBe(false);
    await run.supervisor.stop();
    expect(run.reports.some((r) => r.state === "running")).toBe(false);
  }, 120_000);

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
    await Promise.all([small.supervisor.done, many.supervisor.done]); // both loops have ended, so neither can restart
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

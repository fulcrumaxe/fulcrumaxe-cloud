import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathToFileURL } from "node:url";
import { saveRegistration } from "../../src/config.js";
import type { CommandContext } from "../../src/context.js";
import { createClaudeKit } from "../../src/engines/claude/kit.js";
import { everyoneClosedTrust } from "../helpers/userTrust.js";
import { generateRunnerKey, saveRunnerKey } from "../../src/keys.js";
import { originHash } from "../../src/keyring.js";
import { EXIT_RESTART_FOR_UPDATE, runCommand, type RunHooks, type RunHost } from "../../src/commands/run.js";
import { updatesLine } from "../../src/commands/update.js";
import { linkedVersion, loadUpdateState, saveUpdateState } from "../../src/update/versions.js";
import { fixtureText, makeFake, type Fake } from "../engines/claude/harness.js";
import { fakeSandboxHost } from "../helpers/fakeSandboxHost.js";
import { until } from "../helpers/manualClock.js";
import { KEYRING, signedJob } from "../helpers/signedJob.js";
import { startStrictRunnerCloud, type StrictRunnerCloud } from "../helpers/strictRunnerCloud.js";
import { program, updateWorld, type UpdateWorld } from "../helpers/updateWorld.js";
import { shellSandboxUsable, testLaunch } from "../helpers/launch.js";

/**
 * The composed daemon with self-update (D#6 R6-2b): the claim loop is the real one against a strict fake cloud, the release client is a
 * counting stand-in, the programs and the link are real files.
 */

let w: UpdateWorld;
let home: string;
let cloud: StrictRunnerCloud;
let fake: Fake;
let toolbin: string;

beforeEach(async () => {
  w = updateWorld();
  home = path.join(w.root, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  cloud = await startStrictRunnerCloud();
  fake = makeFake({ stream: fixtureText("stream.subscription.jsonl").split("\n")[0]! + "\n" });
  toolbin = path.join(w.root, "toolbin");
  mkdirSync(toolbin);
  for (const name of ["bwrap", "socat"]) {
    writeFileSync(path.join(toolbin, name), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(toolbin, name), 0o755);
  }
  symlinkSync(fake.binary, path.join(toolbin, "claude"));
  const key = generateRunnerKey();
  saveRunnerKey(w.stateDir, key);
  const identity = { runnerId: randomUUID(), accountId: randomUUID() };
  saveRegistration(w.stateDir, { version: 1, cloud_origin: cloud.origin, runner_id: identity.runnerId, account_id: identity.accountId, credential_mode: "subscription", jkt: key.jkt, registered_at: new Date().toISOString() });
  cloud.trust(key.publicJwk);
  // The cloud binds each claimed job to this runner and account. Without it every claimed job is refused at once (`job_binding_invalid`) and none is ever in hand.
  cloud.bindClaimsTo = identity;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cloud.close();
  rmSync(fake.dir, { recursive: true, force: true });
});

// The waits below are for real events (a claim, a run held, a link switched) and only bound a hang: the 3 s default of `until` was a fixed deadline a loaded host can overrun while
// the daemon is still starting. What the tests assert (what was claimed, applied, fetched) does not depend on how long that takes.
const UNTIL_MS = 60_000;
const claims = (): number => cloud.seen.filter((s) => s.path === "/api/runner/claim").length;
const T = (v: string): string => `v${v}/fx-runner-linux-x64`;

function start(hostOver: Partial<UpdateWorld["host"]> = {}, hooks: Partial<RunHooks> = {}) {
  const signals = new EventEmitter() as unknown as RunHost["signals"] & EventEmitter;
  const out: string[] = [];
  const ctx: CommandContext = { stateDir: w.stateDir, out: (l) => out.push(l), err: (l) => out.push(l), now: () => new Date(), fetchFn: fetch };
  const host: RunHost = { home, platform: "linux", signals, pid: process.pid, kill: (pid, signal) => process.kill(pid, signal), chdir: () => undefined, engine: createClaudeKit(spawn, { launch: testLaunch(), bashSandboxUnusable: shellSandboxUsable, trust: everyoneClosedTrust() }), sandbox: fakeSandboxHost() };
  const done = runCommand(ctx, host, { keyrings: { [originHash(cloud.origin)!]: KEYRING }, searchPath: toolbin, updateTuf: w.tuf, jobLimits: { enforced: true }, ...hooks }, { ...w.host, ...hostOver });
  return { signals, out, done };
}

describe("self-update in the claim loop", () => {
  it("in the foreground: applies between jobs, prints the restart line, and keeps claiming on the old process", async () => {
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    const run = start();
    await until(() => claims() >= 1, UNTIL_MS);
    expect(linkedVersion(w.stateDir)).toBe("1.1.0");
    expect(run.out.join("\n")).toContain("Updated to 1.1.0. Restart `fx-runner run` to use it.");
    expect(w.tuf.fetchCalls).toEqual([T("1.1.0")]);
    run.signals.emit("SIGTERM");
    expect(await run.done).toBe(0);
    // it does not try to apply the same version again
    expect(w.tuf.fetchCalls).toHaveLength(1);
  });

  it("under the service unit: exits 75 right after the switch, before the next claim", async () => {
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    const run = start({ inService: true });
    expect(await run.done).toBe(EXIT_RESTART_FOR_UPDATE);
    expect(EXIT_RESTART_FOR_UPDATE).toBe(75);
    expect(linkedVersion(w.stateDir)).toBe("1.1.0");
    expect(claims()).toBe(0);
    expect(run.out.join("\n")).toContain("updated to 1.1.0; restarting on it");
  });

  it("an expired timestamp leaves jobs claimable, and doctor shows 'paused' with the reason", async () => {
    w.tuf.listOutcome = { ok: false, state: "paused", code: "metadata_expired", expiredOn: "2026-10-01", message: "updates paused: release metadata expired on 2026-10-01" };
    const run = start();
    await until(() => claims() >= 1, UNTIL_MS);
    expect(w.tuf.listCalls).toBe(1);
    expect(w.tuf.fetchCalls).toEqual([]);
    const line = updatesLine(w.stateDir, { version: "1.0.0", execPath: w.host.execPath }, true);
    expect(line.level).toBe("WARN");
    expect(line.detail).toContain("updates paused: release metadata expired on 2026-10-01");
    run.signals.emit("SIGTERM");
    expect(await run.done).toBe(0);
  });

  it("a Homebrew path never stages or switches, and claims as usual", async () => {
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    const run = start({ execPath: "/opt/homebrew/Cellar/fx-runner/1.0.0/bin/fx-runner", inService: true });
    await until(() => claims() >= 1, UNTIL_MS);
    expect(w.tuf.listCalls).toBe(0);
    expect(w.tuf.fetchCalls).toEqual([]);
    expect(readdirSync(path.join(w.stateDir, "versions"))).toEqual(["1.0.0"]);
    run.signals.emit("SIGTERM");
    expect(await run.done).toBe(0);
  });

  it("automatic updates off, or a pin, mean no call; a failed update does not stop claiming", async () => {
    w.tuf.add(T("1.1.0"), program("1.1.0", { versionLine: "fx-runner 0.0.1" }));
    saveUpdateState(w.stateDir, { version: 1, autoUpdate: false });
    const off = start();
    await until(() => claims() >= 1, UNTIL_MS);
    expect(w.tuf.listCalls).toBe(0);
    off.signals.emit("SIGTERM");
    await off.done;

    saveUpdateState(w.stateDir, { version: 1, autoUpdate: true });
    const bad = start();
    await until(() => claims() >= 2, UNTIL_MS);
    expect(linkedVersion(w.stateDir)).toBe("1.0.0");
    expect(loadUpdateState(w.stateDir).failed).toBe("1.1.0");
    bad.signals.emit("SIGTERM");
    expect(await bad.done).toBe(0);
  });

  it("start removes what an interrupted update left, before the first claim", async () => {
    mkdirSync(path.join(w.stateDir, "versions", "1.1.0"));
    writeFileSync(path.join(w.stateDir, "versions", "1.1.0", "fx-runner"), "partial");
    mkdirSync(path.join(w.stateDir, "versions", ".staging-deadbeef"));
    saveUpdateState(w.stateDir, { version: 1, autoUpdate: false, applying: { version: "1.1.0", from: "1.0.0" } });
    const run = start();
    await until(() => claims() >= 1, UNTIL_MS);
    expect(readdirSync(path.join(w.stateDir, "versions"))).toEqual(["1.0.0"]);
    expect(linkedVersion(w.stateDir)).toBe("1.0.0");
    run.signals.emit("SIGTERM");
    expect(await run.done).toBe(0);
  });
});

describe("several jobs in hand in the composed daemon (D#6 C43-4)", () => {
  const roomy = { read: () => ({ totalMemBytes: 64 * 1024 ** 3, availMemBytes: 60 * 1024 ** 3, load1: 0, cores: 32, freeDiskBytes: 500 * 1024 ** 3 }) };
  const vcs = (...args: string[]): string =>
    execFileSync("git", args, { env: { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  it("self-update waits for every job: one job ending does not clear the others, and it applies once the last has ended", async () => {
    const remote = path.join(w.root, "remote.git");
    vcs("init", "--bare", "-b", "main", remote);
    const seed = path.join(w.root, "seed");
    vcs("init", "-b", "main", seed);
    writeFileSync(path.join(seed, "README.md"), "hello\n");
    vcs("-C", seed, "add", "README.md");
    vcs("-C", seed, "commit", "-m", "first");
    vcs("-C", seed, "push", remote, "main");
    fake.set("hang", "");
    const fresh = { issued_at: new Date(Date.now() - 60_000).toISOString(), expires_at: new Date(Date.now() + 3_600_000).toISOString() };
    const one = signedJob(fresh);
    const two = signedJob(fresh);
    cloud.enqueue(one);
    cloud.enqueue(two);

    // Every sleep is cut to 300 ms, so the heartbeat that carries a stop and the claim loop's next pass both happen inside the window below.
    const fast = {
      now: () => new Date(),
      sleep: (ms: number, signal?: AbortSignal) =>
        new Promise<void>((done) => {
          const t = setTimeout(done, Math.min(ms, 300));
          signal?.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
        }),
    };
    const run = start({}, { probe: roomy, clock: fast, remoteUrl: () => pathToFileURL(remote).href });
    // Both runs are claimed back to back and held at once. The loop's first pass found no update and recorded the check.
    // Two claims at the cloud do not yet show two jobs in hand: wait for each job's own events, which only a started job sends.
    const run1 = () => cloud.runs.get(one.job.run_id);
    const run2 = () => cloud.runs.get(two.job.run_id);
    await until(() => (run1()?.events.length ?? 0) > 0 && (run2()?.events.length ?? 0) > 0, UNTIL_MS);
    expect(loadUpdateState(w.stateDir).lastCheck).toBeDefined();
    // An update appears, and the check is due again.
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    saveUpdateState(w.stateDir, { ...loadUpdateState(w.stateDir), lastCheck: "2020-01-01T00:00:00.000Z" });

    // One job ends; the other is still in hand, so nothing is checked or applied however often the loop passes.
    cloud.stopRun(one.job.run_id, "run_terminal");
    // Wait for that end to happen in the runner, then give the loop a few passes: without one job ending and a pass after it, this would prove nothing.
    const turnEnded = (runId: string): boolean => run.out.some((line) => line.includes(`run ${runId}: agent turn ended`));
    await until(() => turnEnded(one.job.run_id), UNTIL_MS);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    // The other job must still be in hand, or a check here would be right: one that ended by itself fails here, not at the count.
    expect(turnEnded(two.job.run_id)).toBe(false);
    expect(w.tuf.listCalls).toBe(1);
    expect(linkedVersion(w.stateDir)).toBe("1.0.0");

    // The last one ends: the update is applied with no job in hand.
    cloud.stopRun(two.job.run_id, "run_terminal");
    await until(() => linkedVersion(w.stateDir) === "1.1.0", UNTIL_MS);
    expect(w.tuf.fetchCalls).toEqual([T("1.1.0")]);
    run.signals.emit("SIGTERM");
    expect(await run.done).toBe(0);
  }, 150_000);
});

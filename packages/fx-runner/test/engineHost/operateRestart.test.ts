/**
 * D#587 live bug 65: turning operate off ends the engine host (by design), and turning it on again must bring it back, by the very same start, never a bypass. Every state is driven through
 * `engineHostCommand(["start"])` with a fake CLI process (no model call): off then on, on while a host runs, a restart the machine's gate refuses (and the re-probe that clears it), a crash loop, a halt,
 * and a rapid off, on, off. What cannot be faked here (the real systemd scope and the real toggle on a box) is said in the PR.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { engineHostCommand, GATE_REPROBE_MS, OPERATE_POLL_MS, runAskScript, type EngineHostRuntime } from "../../src/commands/engineHost.js";
import { REPROBE_INTERVAL_MS } from "../../src/daemon/sandboxGate.js";
import { ENGINE_HOST_FILE, writeHaltFile } from "../../src/engineBridge/halt.js";
import { BRIDGE_STATE_FILE } from "../../src/engineHost/hostFiles.js";
import { BACKOFF_MS, CRASH_LIMIT, HEARTBEAT_MS, type HostChild, type HostEvent } from "../../src/engineHost/supervisor.js";
import { SCOPE_TOOLS } from "./fakeSpawnArgs.js";
import { plantInterpreterCase, scratchTrust } from "../helpers/userTrust.js";
import type { HostSpawnSpec } from "../../src/engineHost/supervisor.js";
import type { ProcessSpec } from "../../src/engineHost/inboxReader.js";
import { POLL_MS } from "../../src/engineHost/ticks.js";

const uid = process.getuid?.() ?? -1;
const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

interface Timer { ms: number; fn: () => void; live: boolean }
interface World {
  dir: string;
  state: string;
  checkout: string;
  out: string[];
  events: HostEvent[];
  launches: Array<{ args: string[]; unit: string }>;
  /** Hosts running right now (launched, not yet exited). */
  running: number;
  maxRunning: number;
  killed: number[];
  timers: Timer[];
  scope: boolean;
  survivors: number;
  /** Children that exit by themselves at once (a crash), by launch number. */
  crashing: boolean;
  shutdown: ((r: "stopped_by_person" | "machine_shutdown") => void) | undefined;
}
let w: World;

const gate = (g: { bridge_enabled?: boolean; operate_enabled?: boolean }): void =>
  writeFileSync(path.join(w.state, BRIDGE_STATE_FILE), JSON.stringify({ repo_gh_id: "123", bridge_enabled: g.bridge_enabled ?? true, operate_enabled: g.operate_enabled ?? true, repo_checkout: w.checkout, written_at: Date.now() }), { mode: 0o600 });
const unitOf = (args: string[]): string => args.find((a) => a.startsWith("fx-engine-host-")) ?? args.find((a) => a.includes("fx-engine-host-")) ?? "";

function runtime(): EngineHostRuntime {
  return {
    platform: "linux",
    locateClaude: () => path.join(w.dir, "claude"),
    inspectClaude: async () => true,
    ownPid: process.pid,
    processStart: () => "T0",
    readCgroup: () => undefined,
    onProcessExit: () => undefined,
    launch: (spec) => {
      w.launches.push({ args: [...spec.args], unit: unitOf(spec.args) });
      w.running++;
      w.maxRunning = Math.max(w.maxRunning, w.running);
      let exited: (() => void) | undefined;
      let gone = false;
      const exit = (): void => {
        if (gone) return;
        gone = true;
        w.running--;
        exited?.();
      };
      const child: HostChild = {
        pid: process.pid,
        write: () => undefined,
        closeStdin: () => queueMicrotask(exit),
        onStdout: () => undefined,
        onStderr: () => undefined,
        onExit: (cb) => {
          exited = cb;
          if (w.crashing) queueMicrotask(exit);
        },
      };
      // a host killed through the kill path is gone
      killers.set(process.pid, exit);
      return child;
    },
    env: {},
    isAlive: (pid) => pid === process.pid,
    scopeAvailable: async () => w.scope,
    scopeTools: SCOPE_TOOLS,
    killHost: async (h) => {
      w.killed.push(h.pid);
      killers.get(h.pid)?.();
      return { survivors: w.survivors };
    },
    killScope: async () => undefined,
    now: () => Date.now(),
    after: (ms, fn) => {
      const t = { ms, fn, live: true };
      w.timers.push(t);
      return () => void (t.live = false);
    },
    shutdown: () => (shutdownP ??= new Promise((resolve) => (w.shutdown = resolve))),
    emit: (e) => void w.events.push(e),
  };
}
const killers = new Map<number, () => void>();
let shutdownP: Promise<"stopped_by_person" | "machine_shutdown"> | undefined;

const start = (env?: Record<string, string>): Promise<number> =>
  engineHostCommand(["start"], { out: (t: string) => w.out.push(t), err: () => undefined, stateDir: path.join(w.dir, "runner") } as never, { engineStateDirOverride: w.state, home: w.dir, deps: { platform: "linux", uid } as never, runtime: env === undefined ? runtime() : { ...runtime(), env } });
const live = (ms: number): Timer | undefined => [...w.timers].reverse().find((t) => t.live && t.ms === ms);
const fire = (ms: number): void => {
  const t = live(ms);
  if (t === undefined) throw new Error(`no live timer of ${ms} ms`);
  t.live = false;
  t.fn();
};
const stops = (): Array<string | undefined> => w.events.flatMap((e) => (e.kind === "host_stopped" ? [e.reason] : []));
const starts = (): number => w.events.filter((e) => e.kind === "host_started").length;
const waiting = (n: number): boolean => w.out.filter((l) => l.startsWith("Engine host waiting")).length >= n;
/** Operate goes off and the running host notices at its next heartbeat; it ends and the process waits. */
async function operateOffAndEnded(nthWait: number): Promise<void> {
  gate({ operate_enabled: false });
  fire(HEARTBEAT_MS);
  await until(() => waiting(nthWait), "the host to end and the process to wait");
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fx-bug65-"));
  const state = path.join(dir, "state");
  mkdirSync(state, { mode: 0o700 });
  const checkout = path.join(dir, "repo");
  mkdirSync(checkout);
  w = { dir, state, checkout, out: [], events: [], launches: [], running: 0, maxRunning: 0, killed: [], timers: [], scope: true, survivors: 0, crashing: false, shutdown: undefined };
  killers.clear();
  shutdownP = undefined;
  gate({});
});
afterEach(() => {
  w.shutdown?.("machine_shutdown");
  rmSync(w.dir, { recursive: true, force: true });
});

describe("D#587 bug 65: operate back on starts the engine host again", () => {
  it("off then on: the host ends when operate goes off and the same start runs again when it is back on", async () => {
    const done = start();
    await until(() => starts() === 1, "the first host");
    await operateOffAndEnded(1);
    expect(stops()).toEqual(["operate_off"]);
    expect(w.running).toBe(0);
    // operate still off: the poll finds nothing and starts nothing
    fire(OPERATE_POLL_MS);
    await until(() => live(OPERATE_POLL_MS) !== undefined, "the next look");
    expect(w.launches).toHaveLength(1);
    gate({ operate_enabled: true });
    fire(OPERATE_POLL_MS);
    await until(() => starts() === 2, "the host to start again");
    // the same vector, the same scope: nothing was bypassed (the scope tools and the closer are the supervisor's own)
    expect(w.launches[1]).toEqual(w.launches[0]);
    expect(w.launches[0]!.args.join(" ")).toContain("--scope");
    expect(w.launches[0]!.args.join(" ")).toContain("--unit=fx-engine-host-123");
    expect(w.maxRunning).toBe(1);
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
    expect(w.running).toBe(0);
    expect(existsSync(path.join(w.state, ENGINE_HOST_FILE))).toBe(false);
  });

  it("operate on while a host is already running starts no second host, and a second `engine-host start` is refused without a word to the cloud", async () => {
    const done = start();
    await until(() => starts() === 1, "the host");
    gate({ operate_enabled: true });
    fire(HEARTBEAT_MS);
    await until(() => live(HEARTBEAT_MS) !== undefined, "the next heartbeat");
    expect(w.launches).toHaveLength(1);
    expect(await start()).toBe(1);
    expect(w.out.some((l) => l.includes("already running"))).toBe(true);
    expect(w.launches).toHaveLength(1);
    expect(stops()).toEqual([]);
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("a restart the machine's gate refuses is reported as a stopped host once, waits for the gate's re-probe, and starts when the gate passes", async () => {
    const done = start();
    await until(() => starts() === 1, "the host");
    await operateOffAndEnded(1);
    w.scope = false;
    gate({ operate_enabled: true });
    fire(OPERATE_POLL_MS);
    await until(() => waiting(2), "the refused restart to wait");
    expect(w.out.some((l) => l.includes("cannot run the host in a systemd user scope"))).toBe(true);
    expect(stops()).toEqual(["operate_off", "host_failed"]);
    expect(w.launches).toHaveLength(1);
    expect(GATE_REPROBE_MS).toBe(REPROBE_INTERVAL_MS);
    // still refused at the re-probe: the cloud is not told twice
    await until(() => live(GATE_REPROBE_MS) !== undefined, "the re-probe timer");
    fire(GATE_REPROBE_MS);
    await until(() => waiting(3), "the second refusal to wait");
    expect(stops()).toEqual(["operate_off", "host_failed"]);
    w.scope = true;
    await until(() => live(GATE_REPROBE_MS) !== undefined, "the next re-probe timer");
    fire(GATE_REPROBE_MS);
    await until(() => starts() === 2, "the host after the gate passed");
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("a second `engine-host start` refused by the gate (no user bus, a forbidden env variable) while a host runs tells the cloud nothing: the live host is not reported stopped", async () => {
    const done = start();
    await until(() => starts() === 1, "the host");
    // (a) a shell with no user bus: the scope probe fails
    w.scope = false;
    expect(await start()).toBe(1);
    expect(w.out.some((l) => l.includes("cannot run the host in a systemd user scope"))).toBe(true);
    w.scope = true;
    // (b) an env with CLAUDE_CODE_SAFE_MODE set: the host's permissions are not configured
    const before = w.out.length;
    expect(await start({ CLAUDE_CODE_SAFE_MODE: "1" })).toBe(1);
    expect(w.out.length).toBeGreaterThan(before);
    expect(stops()).toEqual([]);
    expect(w.launches).toHaveLength(1);
    expect(w.running).toBe(1);
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("a restart refused while ANOTHER process's host holds the handle is not reported stopped either", async () => {
    const done = start();
    await until(() => starts() === 1, "the host");
    await operateOffAndEnded(1);
    // another `engine-host start` brought a host up while this process waited: its handle names a live pid
    writeFileSync(path.join(w.state, ENGINE_HOST_FILE), JSON.stringify({ pid: process.pid, unit: "fx-engine-host-123.scope" }), { mode: 0o600 });
    w.scope = false;
    gate({ operate_enabled: true });
    fire(OPERATE_POLL_MS);
    await until(() => waiting(2), "the refused restart to wait");
    expect(stops()).toEqual(["operate_off"]);
    w.shutdown?.("machine_shutdown");
    expect(await done).toBe(0);
  });

  it("a first start that is refused with no host running ends with its refusal and says nothing to the cloud (only a process that owned a host reports a refused restart)", async () => {
    gate({ operate_enabled: false });
    expect(await start()).toBe(1);
    expect(w.launches).toHaveLength(0);
    expect(stops()).toEqual([]);
    expect(w.out).toContain("Operate is off for this repo in the workspace, so the engine host will not start.");
  });

  it("a crash loop ends the host for good: no restart is attempted when operate is toggled afterwards", async () => {
    w.crashing = true;
    const done = start();
    for (let i = 1; i < CRASH_LIMIT; i++) {
      await until(() => w.launches.length === i && live(BACKOFF_MS[Math.min(i - 1, BACKOFF_MS.length - 1)]!) !== undefined, `back-off ${i}`);
      fire(BACKOFF_MS[Math.min(i - 1, BACKOFF_MS.length - 1)]!);
    }
    expect(await done).toBe(1);
    expect(stops()).toEqual(["crash_loop"]);
    expect(w.launches).toHaveLength(CRASH_LIMIT);
    gate({ operate_enabled: false });
    gate({ operate_enabled: true });
    expect(w.launches).toHaveLength(CRASH_LIMIT);
    expect(w.running).toBe(0);
  });

  it("a crash series is not forgiven by turning operate off and on: the budget carries across the restarts of one process", async () => {
    const wait = (n: number): number => BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)]!;
    const crashAndBackOff = async (launches: number, crashNo: number): Promise<void> => {
      await until(() => w.launches.length === launches && w.running === 1, `launch ${launches}`);
      killers.get(process.pid)?.();
      await until(() => live(wait(crashNo)) !== undefined, `back-off after crash ${crashNo}`);
      fire(wait(crashNo));
    };
    const done = start();
    // the first supervisor: two crashes, then a host that is up when operate goes off
    await crashAndBackOff(1, 1);
    await crashAndBackOff(2, 2);
    await until(() => w.launches.length === 3 && w.running === 1, "the third host");
    await operateOffAndEnded(1);
    gate({ operate_enabled: true });
    fire(OPERATE_POLL_MS);
    // the second supervisor starts with those two crashes on the books: it ends at its fourth crash (the sixth in all), where a fresh budget would still be running
    await crashAndBackOff(4, 3);
    await crashAndBackOff(5, 4);
    await crashAndBackOff(6, 5);
    await until(() => w.launches.length === 7 && w.running === 1, "the seventh host");
    killers.get(process.pid)?.();
    expect(await done).toBe(1);
    expect(stops().at(-1)).toBe("crash_loop");
    expect(w.launches).toHaveLength(7);
    expect(w.running).toBe(0);
  });

  it("a halt, or a stop on this machine, while it waits ends the wait: nothing restarts", async () => {
    const done = start();
    await until(() => starts() === 1, "the host");
    await operateOffAndEnded(1);
    writeHaltFile(w.state, { halted: true, halt_epoch: 3, at: "2026-12-10T10:00:00.000Z" }, uid);
    gate({ operate_enabled: true });
    fire(OPERATE_POLL_MS);
    expect(await done).toBe(1);
    expect(w.launches).toHaveLength(1);
  });

  it("rapid off, on, off ends stopped with no orphan: one host at a time, the second one killed through the kill path when operate goes off again", async () => {
    const done = start();
    await until(() => starts() === 1, "the first host");
    await operateOffAndEnded(1);
    // on and straight off again before the look: nothing starts
    gate({ operate_enabled: true });
    gate({ operate_enabled: false });
    fire(OPERATE_POLL_MS);
    await until(() => live(OPERATE_POLL_MS) !== undefined, "the next look");
    expect(w.launches).toHaveLength(1);
    // on, the look starts a host, and off again before it has run a minute
    gate({ operate_enabled: true });
    fire(OPERATE_POLL_MS);
    await until(() => starts() === 2, "the second host");
    gate({ operate_enabled: false });
    fire(HEARTBEAT_MS);
    await until(() => waiting(2), "the second host to end");
    expect(stops()).toEqual(["operate_off", "operate_off"]);
    expect(w.running).toBe(0);
    expect(w.maxRunning).toBe(1);
    expect(existsSync(path.join(w.state, ENGINE_HOST_FILE))).toBe(false);
    w.shutdown?.("machine_shutdown");
    expect(await done).toBe(0);
    expect(w.launches).toHaveLength(2);
  });

  it("a stop that left a process alive is never followed by a second host", async () => {
    w.survivors = 2;
    const done = start();
    await until(() => starts() === 1, "the host");
    gate({ operate_enabled: false });
    fire(HEARTBEAT_MS);
    expect(await done).toBe(1);
    expect(stops()).toEqual(["operate_off"]);
    expect(w.out.some((l) => l.startsWith("Engine host waiting"))).toBe(false);
    gate({ operate_enabled: true });
    expect(w.launches).toHaveLength(1);
  });
});

describe("CWE-426: a script CLI's interpreter is the trusted one, first on the host child's search path", () => {
  const withScriptClaude = (searchPath: string, trust: ReturnType<typeof scratchTrust>, claude: string, specs: HostSpawnSpec[]): EngineHostRuntime => ({
    ...runtime(),
    locateClaude: () => claude,
    env: { PATH: searchPath },
    trust,
    launch: (spec) => (specs.push(spec), runtime().launch(spec)),
  });
  const startWith = (rt: EngineHostRuntime): Promise<number> =>
    engineHostCommand(["start"], { out: (t: string) => w.out.push(t), err: () => undefined, stateDir: path.join(w.dir, "runner") } as never, { engineStateDirOverride: w.state, home: w.dir, deps: { platform: "linux", uid } as never, runtime: rt });

  it("the host child's PATH starts with the trusted node's directory, past a planted one", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    const specs: HostSpawnSpec[] = [];
    const done = startWith(withScriptClaude(planted.searchPath, scratchTrust(w.dir), path.join(planted.goodDir, "claude"), specs));
    await until(() => starts() === 1, "the host");
    expect(specs[0]!.env.PATH!.split(":")[0]).toBe(realpathSync(planted.goodDir));
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("with no trusted node nothing is launched and the start ends with one path-free sentence", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    rmSync(path.join(planted.goodDir, "node"));
    const specs: HostSpawnSpec[] = [];
    await expect(startWith(withScriptClaude(planted.evilDir, scratchTrust(w.dir), path.join(planted.goodDir, "claude"), specs))).rejects.toThrow(/^claude is a script that needs node, which cannot be trusted: /);
    expect(specs).toEqual([]);
  });
  it("a node that stops being trusted while the host runs: the RESTART launches nothing and ends with the same path-free sentence", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    const specs: HostSpawnSpec[] = [];
    const done = startWith(withScriptClaude(planted.searchPath, scratchTrust(w.dir), path.join(planted.goodDir, "claude"), specs));
    await until(() => starts() === 1, "the first host");
    await operateOffAndEnded(1);
    // the person removes their node while operate is off; the evil copy earlier on the path is all that is left
    rmSync(path.join(planted.goodDir, "node"));
    gate({ operate_enabled: true });
    fire(OPERATE_POLL_MS);
    expect(await done).toBe(1);
    expect(specs).toHaveLength(1);
    expect(w.launches).toHaveLength(1);
    const said = w.out.filter((l) => l.startsWith("claude is a script that needs node, which cannot be trusted: "));
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain(w.dir);
    expect(existsSync(planted.marker)).toBe(false);
  });
});

describe("CWE-426: host mode starts every child with a PATH that leaves out folders other accounts can write to", () => {
  const SAID = "fx-runner: left 1 folder off the tool search path because other accounts can write to it";
  const startWith = (rt: EngineHostRuntime): Promise<number> =>
    engineHostCommand(["start"], { out: (t: string) => w.out.push(t), err: () => undefined, stateDir: path.join(w.dir, "runner") } as never, { engineStateDirOverride: w.state, home: w.dir, deps: { platform: "linux", uid } as never, runtime: rt });
  const hostWith = (searchPath: string, claude: string, extra: Partial<EngineHostRuntime>, specs: HostSpawnSpec[]): EngineHostRuntime => ({
    ...runtime(),
    locateClaude: () => claude,
    env: { PATH: searchPath },
    trust: scratchTrust(w.dir),
    launch: (spec) => (specs.push(spec), runtime().launch(spec)),
    ...extra,
  });
  const plantScripts = (): void => {
    mkdirSync(path.join(w.checkout, "scripts"));
    mkdirSync(path.join(w.checkout, ".autonomous-team"), { recursive: true });
    writeFileSync(path.join(w.checkout, ".autonomous-team", "engine-install.json"), "{\"layout\":1}", { mode: 0o600 });
    writeFileSync(path.join(w.checkout, "scripts", "engine-inbox.py"), "# engine-inbox.lock\n");
    writeFileSync(path.join(w.checkout, "scripts", "engine-team-log-poll.py"), "");
    writeFileSync(path.join(w.checkout, "scripts", "engine-plan-snapshot.py"), "");
  };
  const checkChild = (env: Record<string, string>, planted: { evilDir: string; goodDir: string }): void => {
    const entries = env.PATH!.split(":");
    expect(entries).not.toContain(planted.evilDir);
    expect(entries[0]).toBe(realpathSync(planted.goodDir));
  };

  it("the Claude supervisor child: the planted folder is dropped, the trusted interpreter folder stays first, and one path-free line says so", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    const specs: HostSpawnSpec[] = [];
    const done = startWith(hostWith(planted.searchPath, path.join(planted.goodDir, "claude"), {}, specs));
    await until(() => starts() === 1, "the host");
    checkChild(specs[0]!.env, planted);
    expect(w.out.filter((l) => l.includes("off the tool search path"))).toEqual([SAID]);
    expect(w.out.join("\n")).not.toContain(w.dir);
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("the inbox reader child gets the filtered PATH", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    plantScripts();
    const inbox = path.join(w.state, "engine-inbox");
    mkdirSync(inbox, { mode: 0o700 });
    chmodSync(inbox, 0o700);
    writeFileSync(path.join(inbox, "1-00000000-0000-4000-8000-000000000000.json"), "{}");
    const ran: ProcessSpec[] = [];
    const done = startWith(hostWith(planted.searchPath, path.join(planted.goodDir, "claude"), { runProcess: async (spec) => (ran.push(spec), true) }, []));
    await until(() => starts() === 1, "the host");
    fire(POLL_MS);
    await until(() => ran.length > 0, "the inbox reader");
    expect(ran[0]!.args[0]).toContain("engine-inbox.py");
    expect(ran[0]!.env.PATH!.split(":")).not.toContain(planted.evilDir);
    expect(ran[0]!.env.PATH!.split(":")).toContain(realpathSync(planted.goodDir));
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("the team-log poller child gets the filtered PATH", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    plantScripts();
    const ran: ProcessSpec[] = [];
    const done = startWith(hostWith(planted.searchPath, path.join(planted.goodDir, "claude"), { runProcess: async (spec) => (ran.push(spec), true) }, []));
    await until(() => starts() === 1, "the host");
    fire(POLL_MS);
    await until(() => ran.length > 0, "the team-log poller");
    expect(ran[0]!.args[0]).toContain("engine-team-log-poll.py");
    expect(ran[0]!.env.PATH!.split(":")).not.toContain(planted.evilDir);
    expect(ran[0]!.env.PATH!.split(":")).toContain(realpathSync(planted.goodDir));
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("the rotate-team-log child starts `bash` with the environment it is given (the host passes the filtered one)", () => {
    const specs: HostSpawnSpec[] = [];
    const rt = { ...runtime(), launch: (spec: HostSpawnSpec) => (specs.push(spec), runtime().launch(spec)) };
    const done: boolean[] = [];
    runAskScript(rt, { PATH: "/trusted/bin" }, w.checkout, "[10:00] line", (ok) => done.push(ok));
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ file: "bash", args: ["scripts/rotate-team-log.sh", "comment", "[10:00] line"], cwd: w.checkout, env: { PATH: "/trusted/bin" } });
  });
});

describe("D#587 bug 90: the engine checkout's .venv is first on the host children's PATH, so the engine's own python3 calls see its packages", () => {
  const startWith = (rt: EngineHostRuntime): Promise<number> =>
    engineHostCommand(["start"], { out: (t: string) => w.out.push(t), err: () => undefined, stateDir: path.join(w.dir, "runner") } as never, { engineStateDirOverride: w.state, home: w.dir, deps: { platform: "linux", uid } as never, runtime: rt });
  const hostIn = (planted: { searchPath: string; goodDir: string }, specs: HostSpawnSpec[]): EngineHostRuntime => ({
    ...runtime(),
    locateClaude: () => path.join(planted.goodDir, "claude"),
    env: { PATH: planted.searchPath },
    trust: scratchTrust(w.dir),
    launch: (spec) => (specs.push(spec), runtime().launch(spec)),
  });
  const makeVenv = (): string => {
    const bin = path.join(w.checkout, ".venv", "bin");
    mkdirSync(bin, { recursive: true });
    for (const d of [path.join(w.checkout, ".venv"), bin]) chmodSync(d, 0o755);
    return realpathSync(bin);
  };

  it("with a trusted .venv the Claude child's PATH starts with its bin, ahead of the interpreter folder and the system's python3", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    const venvBin = makeVenv();
    const specs: HostSpawnSpec[] = [];
    const done = startWith(hostIn(planted, specs));
    await until(() => starts() === 1, "the host");
    const entries = specs[0]!.env.PATH!.split(":");
    expect(entries[0]).toBe(venvBin);
    expect(entries).toContain(realpathSync(planted.goodDir));
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("the inbox reader and the team-log poller (python3 children of the host) get the same PATH", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    const venvBin = makeVenv();
    mkdirSync(path.join(w.checkout, ".autonomous-team"), { recursive: true });
    writeFileSync(path.join(w.checkout, ".autonomous-team", "engine-install.json"), "{\"layout\":1}", { mode: 0o600 });
    mkdirSync(path.join(w.checkout, "scripts"));
    writeFileSync(path.join(w.checkout, "scripts", "engine-inbox.py"), "# engine-inbox.lock\n");
    writeFileSync(path.join(w.checkout, "scripts", "engine-team-log-poll.py"), "");
    writeFileSync(path.join(w.checkout, "scripts", "engine-plan-snapshot.py"), "");
    const inbox = path.join(w.state, "engine-inbox");
    mkdirSync(inbox, { mode: 0o700 });
    chmodSync(inbox, 0o700);
    writeFileSync(path.join(inbox, "1-00000000-0000-4000-8000-000000000000.json"), "{}");
    const ran: ProcessSpec[] = [];
    const specs: HostSpawnSpec[] = [];
    const done = startWith({ ...hostIn(planted, specs), runProcess: async (spec) => (ran.push(spec), true) });
    await until(() => starts() === 1, "the host");
    fire(POLL_MS);
    await until(() => ran.length > 0, "a python child");
    for (const spec of ran) expect(spec.env.PATH!.split(":")[0]).toBe(venvBin);
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
  });

  it("a .venv another account can write to is not put on the PATH, and a checkout with no .venv changes nothing", async () => {
    const planted = plantInterpreterCase(w.dir, "claude", "env");
    const venvBin = makeVenv();
    chmodSync(venvBin, 0o777);
    const specs: HostSpawnSpec[] = [];
    const done = startWith(hostIn(planted, specs));
    await until(() => starts() === 1, "the host");
    expect(specs[0]!.env.PATH!.split(":")).not.toContain(venvBin);
    expect(specs[0]!.env.PATH!.split(":")[0]).toBe(realpathSync(planted.goodDir));
    w.shutdown?.("stopped_by_person");
    expect(await done).toBe(0);
    rmSync(path.join(w.checkout, ".venv"), { recursive: true, force: true });
    const second: HostSpawnSpec[] = [];
    w.events.length = 0;
    shutdownP = undefined;
    const again = startWith(hostIn(planted, second));
    await until(() => starts() === 1, "the second host");
    expect(second[0]!.env.PATH!.split(":")).not.toContain(venvBin);
    w.shutdown?.("stopped_by_person");
    expect(await again).toBe(0);
  });
});

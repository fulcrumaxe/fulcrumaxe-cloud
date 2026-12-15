/**
 * D#6 C43-5, the real contract: the scopes are made by the real `systemd-run --user --scope` and the memory limit is enforced by the real kernel.
 * Nothing here fakes systemd. A machine without a systemd user manager with memory and pids delegated (a hosted CI container, say) cannot make a
 * scope at all, and then these tests are skipped by name; the unit tests in jobLimits.test.ts cover the command line and the verdict logic.
 */
import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { GitCapture } from "../src/daemon/git.js";
import { findTool } from "../src/daemon/nixShell.js";
import { createCloserLimits, createScopeLimits, detectCloser, detectScopeSupport, scopedLaunch, type JobLimits } from "../src/sandbox/jobLimits.js";
import { CLOSER_PYTHON_WRITABLE } from "../src/sandbox/serviceSandbox.js";

const MB = 1024 * 1024;
const capture: GitCapture = (command, args, env, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn(command, [...args], { env, shell: false, stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", () => resolve({ code: null, stdout: "", timedOut: false }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, timedOut: false });
    });
  });

const support = await detectScopeSupport({
  platform: process.platform,
  uid: process.getuid?.(),
  runtimeDir: process.env.XDG_RUNTIME_DIR,
  searchPath: process.env.PATH ?? "",
  trustedStoreDirs: (process.env.PATH ?? "").split(":"),
  capture,
  isDir: () => true,
  readText: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  },
});

/** Every unit a test started: a child that cannot get a thread under a tight TasksMax hangs instead of failing, so each scope is stopped at the end of its test. */
const started: string[] = [];
/** A process that cannot get a thread aborts and may leave a core file in its working directory: that directory is a throw-away one, never the package. */
// Made in beforeAll, not at module level: vitest runs neither hook when every test in the file is skipped, so a skipped file creates (and leaks) nothing.
let scratch = "";
beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "c435-real-"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(async () => {
  if (!support.ok) return;
  for (const unit of started.splice(0)) await capture(support.tools.systemctl, ["--user", "stop", `${unit}.scope`], { XDG_RUNTIME_DIR: support.runtimeDir }, 10_000);
});

/** Runs `script` under node inside a scope with these budgets and says how it ended. */
function startUnderScope(limits: JobLimits, runId: string, script: string): { unit: string; ended: Promise<{ code: number | null; signal: NodeJS.Signals | null; unit: string }> } {
  const wrapped = limits.wrap({ runId, role: "executor" }, process.execPath, ["-e", script], {});
  const unit = wrapped.args.find((arg) => arg.startsWith("--unit="))!.slice("--unit=".length);
  started.push(unit);
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null; unit: string }>((resolve) => {
    const child = spawn(wrapped.command, wrapped.args, { env: wrapped.env, shell: false, stdio: "ignore", detached: true, cwd: scratch });
    child.on("close", (code, signal) => resolve({ code, signal, unit }));
  });
  return { unit, ended };
}
const runUnderScope = (limits: JobLimits, runId: string, script: string) => startUnderScope(limits, runId, script).ended;

const HOG = "const keep=[];setInterval(()=>keep.push(Buffer.alloc(32*1048576,1)),20);";
const WELL_BEHAVED = "const a=Buffer.alloc(40*1048576,1);setTimeout(()=>process.exit(a.length>0?0:1),2500);";
const ENV_TOOL = support.ok ? support.tools.env : "env";
const RUN_A = "11111111-1111-4111-8111-111111111111";
const RUN_B = "22222222-2222-4222-8222-222222222222";
const RUN_C = "33333333-3333-4333-8333-333333333333";

describe.skipIf(!support.ok)(`per-job scopes on this machine (${support.ok ? "systemd user manager with memory and pids" : (support as { reason: string }).reason})`, () => {
  const limits = (memoryMb: number, tasks: number): JobLimits => {
    if (!support.ok) throw new Error("skipped");
    const budget = { memoryBytes: memoryMb * MB, tasks };
    return createScopeLimits({ tools: support.tools, runtimeDir: support.runtimeDir, budgets: () => ({ light: budget, heavy: budget }), capture });
  };

  it("a job that allocates past its MemoryMax is OOM-killed and named resource_limit's cause; the job beside it keeps going and finishes", async () => {
    const l = limits(300, 400);
    const [hog, calm] = await Promise.all([runUnderScope(l, RUN_A, HOG), runUnderScope(l, RUN_B, WELL_BEHAVED)]);
    expect(hog.signal).toBe("SIGKILL");
    expect(calm).toMatchObject({ code: 0, signal: null });
    expect(await l.exceeded(RUN_A)).toBe(true);
    expect(await l.exceeded(RUN_B)).toBe(false);
  }, 60_000);

  // S-17 for the run-job chain (systemd-run -> python3 closer -> env -> the engine). The runner opens files without close-on-exec (OpenSSL's fopen of the CA bundle); Node cannot make such a descriptor itself,
  // so the spawn hands the child a dozen plain descriptors, which is exactly what a leaked one looks like to the chain. `ls` lists /proc/self/fd from inside the scope.
  it("S-17: a job's engine process inherits 0, 1, 2 and nothing the runner had open, and without the chain the same spawn does leak them", async () => {
    if (!support.ok) return;
    const file = openSync(process.execPath, "r");
    const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe", ...Array.from({ length: 12 }, () => file)];
    const listing = (command: string, args: string[], env: Record<string, string>): Promise<number[]> =>
      new Promise((resolve, reject) => {
        const child = spawn(command, args, { env, shell: false, stdio, cwd: scratch });
        let out = "";
        child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(out.split("\n").filter(Boolean).map(Number)) : reject(new Error(`exit ${String(code)}`))));
      });
    try {
      const bare = await listing(ENV_TOOL, ["ls", "/proc/self/fd"], { PATH: process.env.PATH ?? "" });
      expect(bare.filter((n) => n > 4).length, "the rig must leak without the chain, or the test proves nothing").toBeGreaterThan(5);
      const l = limits(300, 400);
      const wrapped = l.wrap({ runId: RUN_A, role: "executor" }, ENV_TOOL, ["ls", "/proc/self/fd"], { PATH: process.env.PATH ?? "" });
      started.push(wrapped.args.find((arg) => arg.startsWith("--unit="))!.slice("--unit=".length));
      const inside = await listing(wrapped.command, wrapped.args, wrapped.env);
      // `ls` shows its own directory handle as the lowest free number, 3; everything the runner side opened (3 to 14) is gone
      expect(inside.filter((n) => n > 3)).toEqual([]);
      expect(inside).toEqual(expect.arrayContaining([0, 1, 2]));
    } finally {
      closeSync(file);
    }
  }, 60_000);

  // D#587: the engine host's default launch is the same chain without limits and with the bus variables left in (its decide socket is found through XDG_RUNTIME_DIR).
  it("the engine host's chain (scope, closer, no limits, bus kept): it inherits 0, 1, 2 and nothing else, and still has XDG_RUNTIME_DIR", async () => {
    if (!support.ok) return;
    const file = openSync(process.execPath, "r");
    const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe", ...Array.from({ length: 12 }, () => file)];
    const run = (program: string, args: string[]): Promise<string> =>
      new Promise((resolve, reject) => {
        const unit = `fxr-d587-host-${Math.random().toString(36).slice(2, 10)}`;
        started.push(unit);
        const chain = scopedLaunch(support.tools, unit, undefined, program, args, 2, { keepBus: true });
        const child = spawn(chain.command, chain.args, { env: { PATH: process.env.PATH ?? "", XDG_RUNTIME_DIR: support.runtimeDir }, shell: false, stdio, cwd: scratch });
        let out = "";
        child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${String(code)}`))));
      });
    try {
      const ls = findTool("ls", process.env.PATH ?? "");
      expect(ls).toBeDefined();
      const fds = (await run(ls!, ["/proc/self/fd"])).split("\n").filter(Boolean).map(Number);
      expect(fds.filter((n) => n > 3)).toEqual([]);
      expect(fds).toEqual(expect.arrayContaining([0, 1, 2]));
      expect(await run(support.tools.env, [])).toContain(`XDG_RUNTIME_DIR=${support.runtimeDir}`);
    } finally {
      closeSync(file);
    }
  }, 60_000);

  it("the killed job's failed scope is cleared: nothing stays loaded in the manager", async () => {
    const l = limits(300, 400);
    const hog = await runUnderScope(l, RUN_A, HOG);
    expect(await l.exceeded(RUN_A)).toBe(true);
    const shown = await capture(support.ok ? support.tools.systemctl : "", ["--user", "show", `${hog.unit}.scope`, "-p", "LoadState"], { XDG_RUNTIME_DIR: support.ok ? support.runtimeDir : "" }, 5000);
    expect(shown.stdout).toContain("LoadState=not-found");
  }, 60_000);

  it("while a job runs, its scope carries exactly the budget: MemoryMax, no swap, TasksMax", async () => {
    if (!support.ok) return;
    const l = limits(300, 400);
    const job = startUnderScope(l, RUN_C, WELL_BEHAVED);
    // The unit exists as soon as the start has moved the process in; poll for it.
    let text = "";
    for (let i = 0; i < 40 && !text.includes("MemoryMax=314572800"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      text = (await capture(support.tools.systemctl, ["--user", "show", `${job.unit}.scope`, "-p", "MemoryMax", "-p", "MemorySwapMax", "-p", "TasksMax"], { XDG_RUNTIME_DIR: support.runtimeDir }, 5000)).stdout;
    }
    expect(text).toContain("MemoryMax=314572800");
    expect(text).toContain("MemorySwapMax=0");
    expect(text).toContain("TasksMax=400");
    expect((await job.ended).code).toBe(0);
    expect(await l.exceeded(RUN_C)).toBe(false);
  }, 60_000);

  it("a job past its TasksMax cannot start more processes, and that is not called a memory kill", async () => {
    const l = limits(300, 24);
    const script = "const {spawn}=require('node:child_process');let failed=0;for(let i=0;i<40;i++){const c=spawn(process.execPath,['-e','setTimeout(()=>{},1500)'],{stdio:'ignore'});c.on('error',()=>{failed++});}setTimeout(()=>process.exit(failed>0?7:0),600);";
    const result = await runUnderScope(l, RUN_A, script);
    expect(result.code).toBe(7);
    expect(await l.exceeded(RUN_A)).toBe(false);
  }, 60_000);
});

// D#587: a machine with no scope still starts every job through the closer. Needs no systemd, only a python3 the closer's rules accept; one they refuse skips these by name (and `doctor` says why).
const closerHere = detectCloser({ searchPath: process.env.PATH ?? "", trustedStoreDirs: (process.env.PATH ?? "").split(":") });
const LS = findTool("ls", process.env.PATH ?? "");

describe.skipIf(!closerHere.ok || LS === undefined)("D#587 jobs on a machine with no scope: the closer alone", () => {
  // The runner opens files without close-on-exec (OpenSSL's fopen of the CA bundle); JavaScript cannot make such a descriptor, so, as in the scope test above, the spawn hands the child a dozen plain descriptors, which is
  // exactly what a leaked one looks like to the chain. Why a Node-side launch is not the answer: its `stdio` option only says what to pass on, nothing in it closes a descriptor the process holds, so with no program in
  // front there is nothing to prove closed; and a descriptor opened by native code a moment before the spawn cannot be reproduced from JavaScript to show otherwise. (Observed on Node 24: descriptors a Node process
  // is started with are already close-on-exec in it, which does not cover one native code opens later.) The program in front is the closer, and without a usable one the job does not start.
  const listing = (command: string, args: readonly string[]): Promise<number[]> => {
    const file = openSync(process.execPath, "r");
    return new Promise<number[]>((resolve, reject) => {
      const child = spawn(command, [...args], { env: { PATH: process.env.PATH ?? "" }, shell: false, stdio: ["ignore", "pipe", "pipe", ...Array.from({ length: 12 }, () => file)], cwd: scratch });
      let out = "";
      child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out.split("\n").filter(Boolean).map(Number)) : reject(new Error(`exit ${String(code)}`))));
    }).finally(() => closeSync(file));
  };

  it("S-17 without a scope: the plain launch leaks the descriptors the runner had open; the closer's chain starts the same command with 0, 1, 2 and nothing else", async () => {
    const hard = Number.parseInt(execFileSync("sh", ["-c", "ulimit -Hn"], { encoding: "utf8" }).trim(), 10);
    // the twelve land on 3 to 14; the hard limit of a hosted runner is far above that, checked and not assumed
    expect(Number.isFinite(hard) ? hard : Infinity).toBeGreaterThan(32);
    const bare = await listing(LS!, ["/proc/self/fd"]);
    expect(bare.filter((n) => n > 4).length, "the rig must leak without the closer, or the test proves nothing").toBeGreaterThan(5);
    const wrapped = createCloserLimits(closerHere).wrap({ runId: RUN_A, role: "executor" }, LS!, ["/proc/self/fd"], {});
    const inside = await listing(wrapped.command, wrapped.args);
    // `ls` shows its own directory handle as the lowest free number, 3; everything the runner side opened (3 to 14) is gone
    expect(inside.filter((n) => n > 3)).toEqual([]);
    expect(inside).toEqual(expect.arrayContaining([0, 1, 2]));
  }, 60_000);

  it("a closer that cannot run starts nothing: the refusal is the fixed reason, and no program is spawned", () => {
    const refused = createCloserLimits({ ok: false, reason: CLOSER_PYTHON_WRITABLE });
    expect(() => refused.wrap({ runId: RUN_A, role: "executor" }, LS!, ["/proc/self/fd"], {})).toThrow(CLOSER_PYTHON_WRITABLE);
  });
});

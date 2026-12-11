import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitCaptured } from "../src/daemon/git.js";
import { GIB } from "../src/daemon/footprints.js";
import { DEFAULT_SETTINGS, DEFAULT_BUDGET, type RunnerSettings } from "../src/runnerSettings.js";
import { type JobLimits, JobStartRefused, UNENFORCED_HEAVY, UNENFORCED_LINE, UNENFORCED_TOTAL, budgetsOf, capUnenforced, closerLaunch, createCloserLimits, createLiveJobLimits, createScopeLimits, detectCloser, detectScopeSupport, findLaunchTools, scopedLaunch, setUpJobLimits } from "../src/sandbox/jobLimits.js";
import { CLOSE_EXTRA_FDS, CLOSER_PYTHON_MISSING, CLOSER_PYTHON_OWNER, CLOSER_PYTHON_PARENT, CLOSER_PYTHON_SCRIPT, CLOSER_PYTHON_UNCHECKED, CLOSER_PYTHON_WRITABLE, resolveCloserPython, type CloserPythonIo } from "../src/sandbox/serviceSandbox.js";

/** The first bytes of a real program: the closer's python3 must be one (a script is refused). */
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);

const RUN = "3f6c1a52-8d0e-4b7a-9c14-0a5e6d2b7f38";
const TOOLS = { systemdRun: "/bin/systemd-run", systemctl: "/bin/systemctl", env: "/bin/env", python3: "/bin/python3" };
const settings = (over: Partial<RunnerSettings> = {}): RunnerSettings => ({ ...DEFAULT_SETTINGS, budget: { light: { ...DEFAULT_BUDGET.light }, heavy: { ...DEFAULT_BUDGET.heavy } }, ...over });

describe("budgets and the unenforced cap", () => {
  it("the defaults are light 2 GB / 512 tasks and heavy 6 GB / 4096, and a changed setting changes the bytes", () => {
    expect(budgetsOf(settings())).toEqual({ light: { memoryBytes: 2 * GIB, tasks: 512 }, heavy: { memoryBytes: 6 * GIB, tasks: 4096 } });
    const changed = settings();
    changed.budget.heavy.memoryGb = 12;
    expect(budgetsOf(changed).heavy.memoryBytes).toBe(12 * GIB);
  });

  it("without enforcement the ceilings drop to total 2 and heavy 1, and never rise above the person's own lower setting", () => {
    expect(capUnenforced(settings(), true)).toEqual(settings());
    expect(capUnenforced(settings(), false)).toMatchObject({ ceilingTotal: UNENFORCED_TOTAL, ceilingHeavy: UNENFORCED_HEAVY });
    expect(capUnenforced(settings({ ceilingTotal: 1, ceilingHeavy: 1 }), false)).toMatchObject({ ceilingTotal: 1, ceilingHeavy: 1 });
    expect(UNENFORCED_LINE).toBe("per-job limits not enforced on this machine; concurrency capped (heavy 1, total 2)");
  });
});

describe("the scope's command line", () => {
  const limits = (budgets = budgetsOf(settings())) => createScopeLimits({ tools: TOOLS, runtimeDir: "/run/user/1000", budgets: () => budgets, capture: async () => ({ code: 0, stdout: "", timedOut: false }) });

  it("a heavy job gets MemoryMax and TasksMax equal to the heavy budget, a light job the light one", () => {
    const heavy = limits().wrap({ runId: RUN, role: "executor" }, "/opt/claude", ["--print"], { PATH: "/usr/bin" });
    // the closer starts first, then replaces itself with systemd-run, so the runner's stray descriptors are not open in it
    expect(heavy.command).toBe(TOOLS.python3);
    expect(heavy.args).toEqual([
      "-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", TOOLS.systemdRun,
      "--user", "--scope", "--quiet", expect.stringMatching(new RegExp(`^--unit=fxr-${RUN}-[a-z0-9]+1$`)),
      "-p", `MemoryMax=${6 * GIB}`, "-p", "MemorySwapMax=0", "-p", "TasksMax=4096", "-p", "CPUWeight=100", "-p", "OOMPolicy=kill",
      "--", TOOLS.python3, "-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", "/bin/env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", "/opt/claude", "--print",
    ]);
    const light = limits().wrap({ runId: RUN, role: "docs-writer" }, "/opt/claude", [], {});
    expect(light.args).toContain(`MemoryMax=${2 * GIB}`);
    expect(light.args).toContain("TasksMax=512");
  });

  it("the chain begins with the descriptor closer: the run-job chain keeps 0, 1, 2; a caller that passes the filter on 3 says so, and no other number is accepted", () => {
    const budget = { memoryBytes: GIB, tasks: 8 };
    const chain = (keep: number) => scopedLaunch(TOOLS, "fxr-u", budget, "/opt/claude", [], keep).args;
    const at = (args: string[]) => args.indexOf(TOOLS.python3);
    expect(chain(2).slice(at(chain(2)) - 1, at(chain(2)) + 8)).toEqual(["--", TOOLS.python3, "-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", "/bin/env"]);
    expect(chain(3)[at(chain(3)) + 5]).toBe("3");
    for (const bad of [0, 1, 10, 2.5, -1, Number.NaN]) expect(() => scopedLaunch(TOOLS, "fxr-u", budget, "/opt/claude", [], bad), String(bad)).toThrow(TypeError);
    // the closer sits before `env`, so the program is started with the descriptors already closed
    expect(at(chain(2))).toBeLessThan(chain(2).indexOf(TOOLS.env));
  });

  it("only the start needs the user bus: the job's own variables are kept and the bus directory is added for the start alone", () => {
    const wrapped = limits().wrap({ runId: RUN, role: "executor" }, "/opt/claude", [], { PATH: "/usr/bin", HOME: "/home/a" });
    expect(wrapped.env).toEqual({ PATH: "/usr/bin", HOME: "/home/a", XDG_RUNTIME_DIR: "/run/user/1000" });
    expect(wrapped.args).toEqual(expect.arrayContaining(["-u", "XDG_RUNTIME_DIR"]));
  });

  it("the budgets are read for each job, and each start gets a unit name of its own", () => {
    let current = budgetsOf(settings());
    const l = createScopeLimits({ tools: TOOLS, runtimeDir: "/run/user/1000", budgets: () => current, capture: async () => ({ code: 0, stdout: "", timedOut: false }) });
    const first = l.wrap({ runId: RUN, role: "executor" }, "c", [], {});
    const lowered = settings();
    lowered.budget.heavy.memoryGb = 3;
    current = budgetsOf(lowered);
    const second = l.wrap({ runId: RUN, role: "executor" }, "c", [], {});
    expect(first.args).toContain(`MemoryMax=${6 * GIB}`);
    expect(second.args).toContain(`MemoryMax=${3 * GIB}`);
    expect(second.args.find((arg) => arg.startsWith("--unit="))).toMatch(new RegExp(`^--unit=fxr-${RUN}-[a-z0-9]+2$`));
  });

  it("a run id that is not a uuid is refused: it would name a unit", () => {
    expect(() => limits().wrap({ runId: "x; rm -rf", role: "executor" }, "c", [], {})).toThrow(TypeError);
  });
});

describe("the verdict after a job ended", () => {
  function rig(replies: string[]) {
    const calls: string[][] = [];
    const capture = async (_command: string, args: readonly string[]): Promise<GitCaptured> => {
      calls.push([...args]);
      return { code: 0, stdout: args.includes("show") ? (replies.shift() ?? "ActiveState=inactive\nResult=success\n") : "", timedOut: false };
    };
    const l = createScopeLimits({ tools: TOOLS, runtimeDir: "/run/user/1000", budgets: () => budgetsOf(settings()), capture, sleep: async () => undefined });
    l.wrap({ runId: RUN, role: "executor" }, "c", [], {});
    return { l, calls };
  }

  it("oom-kill is the budget; the failed scope is cleared afterwards", async () => {
    const { l, calls } = rig(["ActiveState=failed\nResult=oom-kill\n"]);
    expect(await l.exceeded(RUN)).toBe(true);
    expect(calls.at(-1)).toEqual(["--user", "reset-failed", expect.stringMatching(new RegExp(`^fxr-${RUN}-[a-z0-9]+1\\.scope$`))]);
  });

  it("success is not the budget, and nothing is reset", async () => {
    const { l, calls } = rig(["ActiveState=inactive\nResult=success\n"]);
    expect(await l.exceeded(RUN)).toBe(false);
    expect(calls.some((c) => c.includes("reset-failed"))).toBe(false);
  });

  it("another failure is not the budget either, but is cleared", async () => {
    const { l, calls } = rig(["ActiveState=failed\nResult=signal\n"]);
    expect(await l.exceeded(RUN)).toBe(false);
    expect(calls.some((c) => c.includes("reset-failed"))).toBe(true);
  });

  it("waits while the manager still shows the scope active, then reads the result", async () => {
    const { l, calls } = rig(["ActiveState=active\nResult=success\n", "ActiveState=deactivating\nResult=success\n", "ActiveState=failed\nResult=oom-kill\n"]);
    expect(await l.exceeded(RUN)).toBe(true);
    expect(calls.filter((c) => c.includes("show"))).toHaveLength(3);
  });

  it("asks once per start: a second question, or a run that never started a scope, is no", async () => {
    const { l } = rig(["ActiveState=failed\nResult=oom-kill\n"]);
    expect(await l.exceeded(RUN)).toBe(true);
    expect(await l.exceeded(RUN)).toBe(false);
    expect(await l.exceeded("00000000-0000-4000-8000-000000000000")).toBe(false);
  });
});

describe("whether scopes work here", () => {
  let tools: string;
  beforeAll(() => {
    tools = mkdtempSync(path.join(tmpdir(), "c435-tools-"));
    for (const name of ["systemd-run", "systemctl", "env"]) writeFileSync(path.join(tools, name), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(tools, "python3.12"), ELF, { mode: 0o755 });
    symlinkSync("python3.12", path.join(tools, "python3"));
  });
  afterAll(() => rmSync(tools, { recursive: true, force: true }));
  const base = () => ({ platform: "linux" as const, uid: 1000, searchPath: tools, fallbackDirs: [] as string[], isDir: () => true, readText: () => "cpu io memory pids\n", stat: () => ({ uid: 0, mode: 0o100755 }) });
  const capture = (code: number | null) => async (): Promise<GitCaptured> => ({ code, stdout: "", timedOut: false });

  it("macOS is not Linux: nothing to enforce", async () => {
    expect(await detectScopeSupport({ ...base(), platform: "darwin", capture: capture(0) })).toEqual({ ok: false, reason: "this is not Linux" });
  });

  it("each missing piece says which: a tool, the user manager, the delegation, or a test scope that will not start", async () => {
    expect(await detectScopeSupport({ ...base(), searchPath: "/nonexistent-c435", capture: capture(0) })).toMatchObject({ ok: false, reason: expect.stringMatching(/not found|^systemd-run/) });
    expect(await detectScopeSupport({ ...base(), isDir: () => false, capture: capture(0) })).toEqual({ ok: false, reason: "no systemd user manager is running for this user" });
    expect(await detectScopeSupport({ ...base(), uid: undefined, capture: capture(0) })).toEqual({ ok: false, reason: "no systemd user manager is running for this user" });
    expect(await detectScopeSupport({ ...base(), readText: () => "cpu io\n", capture: capture(0) })).toEqual({ ok: false, reason: "the memory and pids controllers are not delegated to the user manager" });
    expect(await detectScopeSupport({ ...base(), readText: () => undefined, capture: capture(0) })).toMatchObject({ ok: false });
    expect(await detectScopeSupport({ ...base(), capture: capture(1) })).toEqual({ ok: false, reason: "a test scope could not be started" });
  });

  it("when everything is there, the test scope carries both limits and the tools are the ones found", async () => {
    const seen: string[][] = [];
    const result = await detectScopeSupport({ ...base(), capture: async (_c, args) => (seen.push([...args]), { code: 0, stdout: "", timedOut: false }) });
    expect(result).toEqual({ ok: true, tools: { systemdRun: path.join(tools, "systemd-run"), systemctl: path.join(tools, "systemctl"), env: path.join(tools, "env"), python3: realpathSync(path.join(tools, "python3.12")) }, runtimeDir: "/run/user/1000" });
    expect(seen[0]).toEqual(expect.arrayContaining(["--user", "--scope", "MemoryMax=64M", "TasksMax=64"]));
  });

  it("a python3 that is a shell wrapper is refused with the fixed reason and no scope is tried; a missing one says so", async () => {
    const wrapped = mkdtempSync(path.join(tmpdir(), "c435-wrapper-"));
    try {
      for (const name of ["systemd-run", "systemctl", "env"]) writeFileSync(path.join(wrapped, name), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(path.join(wrapped, "python3"), '#!/bin/sh\nexec python3.real "$@"\n', { mode: 0o755 });
      let scopes = 0;
      const counting = async (): Promise<GitCaptured> => (scopes++, { code: 0, stdout: "", timedOut: false });
      const refused = await detectScopeSupport({ ...base(), searchPath: wrapped, capture: counting });
      expect(refused).toEqual({ ok: false, reason: CLOSER_PYTHON_SCRIPT });
      expect(CLOSER_PYTHON_SCRIPT).toBe("python3 is a wrapper script, not a program: install the system python3 package (any python3 on PATH that passes these checks is enough), so job limits can close inherited descriptors");
      // a link to that wrapper is followed: what is checked is the file that would run
      rmSync(path.join(wrapped, "python3"));
      writeFileSync(path.join(wrapped, "python3.sh"), '#!/bin/sh\nexec python3.real "$@"\n', { mode: 0o755 });
      symlinkSync("python3.sh", path.join(wrapped, "python3"));
      expect(await detectScopeSupport({ ...base(), searchPath: wrapped, capture: counting })).toEqual({ ok: false, reason: CLOSER_PYTHON_SCRIPT });
      rmSync(path.join(wrapped, "python3"));
      expect(await detectScopeSupport({ ...base(), searchPath: wrapped, capture: counting })).toEqual({ ok: false, reason: CLOSER_PYTHON_MISSING });
      expect(scopes).toBe(0);
    } finally {
      rmSync(wrapped, { recursive: true, force: true });
    }
  });
});

describe("the cap the scope was started with (D#6 CARD-OOM-CAUSE-WORDS)", () => {
  const OOM = "ActiveState=failed\nResult=oom-kill\n";
  function started(budgets: () => ReturnType<typeof budgetsOf>, replies: string[]) {
    const capture = async (_command: string, args: readonly string[]): Promise<GitCaptured> => ({ code: 0, stdout: args.includes("show") ? (replies.shift() ?? "ActiveState=inactive\nResult=success\n") : "", timedOut: false });
    return createScopeLimits({ tools: TOOLS, runtimeDir: "/run/user/1000", budgets, capture, sleep: async () => undefined });
  }

  it("is the MemoryMax the scope was given, taken once after the kernel killed the job", async () => {
    const l = started(() => budgetsOf(settings()), [OOM]);
    l.wrap({ runId: RUN, role: "executor" }, "c", [], {});
    expect(await l.exceeded(RUN)).toBe(true);
    expect(l.memoryCap?.(RUN)).toBe(6 * GIB);
    expect(l.memoryCap?.(RUN)).toBeUndefined();
  });

  it("is the figure the scope used, not today's setting, and a light job's own cap", async () => {
    let current = budgetsOf(settings());
    const l = started(() => current, [OOM, OOM]);
    l.wrap({ runId: RUN, role: "executor" }, "c", [], {});
    const lowered = settings();
    lowered.budget.heavy.memoryGb = 3;
    current = budgetsOf(lowered);
    await l.exceeded(RUN);
    expect(l.memoryCap?.(RUN)).toBe(6 * GIB);
    const other = "7a1c1a52-8d0e-4b7a-9c14-0a5e6d2b7f38";
    l.wrap({ runId: other, role: "docs-writer" }, "c", [], {});
    await l.exceeded(other);
    expect(l.memoryCap?.(other)).toBe(2 * GIB);
  });

  it("is gone when the job did not hit its limit, when the run is released, and for a run with no scope", async () => {
    const ok = started(() => budgetsOf(settings()), ["ActiveState=inactive\nResult=success\n"]);
    ok.wrap({ runId: RUN, role: "executor" }, "c", [], {});
    expect(await ok.exceeded(RUN)).toBe(false);
    expect(ok.memoryCap?.(RUN)).toBeUndefined();
    const released = started(() => budgetsOf(settings()), [OOM]);
    released.wrap({ runId: RUN, role: "executor" }, "c", [], {});
    await released.exceeded(RUN);
    released.release?.(RUN);
    expect(released.memoryCap?.(RUN)).toBeUndefined();
    expect(released.memoryCap?.("00000000-0000-4000-8000-000000000000")).toBeUndefined();
  });
});

describe("D#587 which python3 may close the descriptors", () => {
  const io = (over: Partial<CloserPythonIo> & { real?: string } = {}): CloserPythonIo => ({ realPath: () => over.real ?? "/usr/bin/python3.12", head: (_target, length) => ELF.subarray(0, length), stat: () => ({ uid: 0, mode: 0o100755 }), ...over });

  it("a real ELF program owned by root and not writable by group or others is accepted, as its real path", () => {
    expect(resolveCloserPython("/usr/bin/python3", io())).toEqual({ ok: true, python3: "/usr/bin/python3.12" });
  });

  // A table of what stat answers for each path: the program, its directories; anything not listed is root's and closed (0755).
  const world = (table: Record<string, { uid: number; mode: number }>, real = "/usr/bin/python3.12"): CloserPythonIo => io({ real, stat: (target) => table[target] ?? { uid: 0, mode: target === real ? 0o100755 : 0o040755 } });

  it("every directory above the program must be owned by root and closed to group and others: a planted writable parent refuses, wherever it sits in the chain", () => {
    expect(resolveCloserPython("/usr/bin/python3", world({}))).toEqual({ ok: true, python3: "/usr/bin/python3.12" });
    for (const dir of ["/usr/bin", "/usr", "/"]) {
      expect(resolveCloserPython("/usr/bin/python3", world({ [dir]: { uid: 0, mode: 0o040777 } })), `other-writable ${dir}`).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
      expect(resolveCloserPython("/usr/bin/python3", world({ [dir]: { uid: 0, mode: 0o040775 } })), `group-writable ${dir}`).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
      expect(resolveCloserPython("/usr/bin/python3", world({ [dir]: { uid: 1000, mode: 0o040755 } })), `user-owned ${dir}`).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
    }
    // a directory that cannot be read is unchecked, never assumed safe
    expect(resolveCloserPython("/usr/bin/python3", io({ stat: (t) => (t === "/usr" ? undefined : { uid: 0, mode: t === "/usr/bin/python3.12" ? 0o100755 : 0o040755 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_UNCHECKED });
  });

  it("a sticky directory counts as closed (a multi-user store is 1775 root), a sticky one the person owns does not", () => {
    const store = "/nix/store";
    const real = `${store}/abc-python3/bin/python3.12`;
    const multiUser = { [store]: { uid: 0, mode: 0o041775 }, [real]: { uid: 0, mode: 0o100555 } };
    const viaSystem = "/run/current-system/sw/bin/python3"; // a store program is trusted only through the system's links (trustedTools.test.ts)
    expect(resolveCloserPython(viaSystem, world(multiUser, real))).toEqual({ ok: true, python3: real });
    expect(resolveCloserPython(viaSystem, world({ ...multiUser, [store]: { uid: 0, mode: 0o040775 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
    expect(resolveCloserPython(viaSystem, world({ ...multiUser, [store]: { uid: 1000, mode: 0o041775 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
  });

  it("a user-owned Nix store is refused by what it is, not by its path: the program and the store belong to the person, and a path that only looks like the store gets no exemption", () => {
    const store = "/nix/store";
    const real = `${store}/abc-python3/bin/python3.12`;
    const singleUser = { [store]: { uid: 1000, mode: 0o040755 }, [real]: { uid: 1000, mode: 0o100555 } };
    const viaSystem = "/run/current-system/sw/bin/python3";
    expect(resolveCloserPython(viaSystem, world(singleUser, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
    // the program root-owned but the store the person's: the store is the directory the program could be replaced in
    expect(resolveCloserPython(viaSystem, world({ ...singleUser, [real]: { uid: 0, mode: 0o100555 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
    expect(resolveCloserPython("/usr/bin/python3", world({ "/nix/storefront/python3": { uid: 1000, mode: 0o100755 } }, "/nix/storefront/python3"))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
  });

  it("each refusal has its own fixed reason: missing, script, a foreign owner, group- or other-writable, unreadable owner, a parent directory", () => {
    expect(resolveCloserPython(undefined, io())).toEqual({ ok: false, reason: CLOSER_PYTHON_MISSING });
    expect(resolveCloserPython("/x/python3", io({ realPath: () => undefined }))).toEqual({ ok: false, reason: CLOSER_PYTHON_MISSING });
    expect(resolveCloserPython("/x/python3", io({ head: () => Buffer.from("#!/bi") }))).toEqual({ ok: false, reason: CLOSER_PYTHON_SCRIPT });
    expect(resolveCloserPython("/home/a/.pyenv/python3", io({ real: "/home/a/.pyenv/python3.12", stat: () => ({ uid: 1000, mode: 0o100755 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
    expect(resolveCloserPython("/x/python3", io({ stat: () => ({ uid: 0, mode: 0o100775 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_WRITABLE });
    expect(resolveCloserPython("/x/python3", io({ stat: () => ({ uid: 0, mode: 0o100757 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_WRITABLE });
    expect(resolveCloserPython("/x/python3", io({ stat: () => undefined }))).toEqual({ ok: false, reason: CLOSER_PYTHON_UNCHECKED });
    // the owner is judged before the mode: a program that is not root's is a foreign one whatever its mode
    expect(resolveCloserPython("/x/python3", io({ stat: () => ({ uid: 1000, mode: 0o100777 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
    for (const reason of [CLOSER_PYTHON_OWNER, CLOSER_PYTHON_PARENT, CLOSER_PYTHON_WRITABLE, CLOSER_PYTHON_UNCHECKED]) expect(reason).toMatch(/^python3 /);
  });
});

describe("D#587 jobs on a machine with no scopes", () => {
  let tools: string;
  beforeAll(() => {
    tools = mkdtempSync(path.join(tmpdir(), "d587-tools-"));
    for (const name of ["systemd-run", "systemctl", "env"]) writeFileSync(path.join(tools, name), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(tools, "python3"), ELF, { mode: 0o755 });
  });
  afterAll(() => rmSync(tools, { recursive: true, force: true }));
  const deps = (over: Record<string, unknown> = {}) => ({ platform: "linux" as const, uid: 1000, searchPath: tools, fallbackDirs: [] as string[], isDir: () => false, readText: () => undefined, stat: () => ({ uid: 0, mode: 0o100755 }), capture: async (): Promise<GitCaptured> => ({ code: 0, stdout: "", timedOut: false }), ...over });
  const budgets = () => budgetsOf(settings());
  const wrapIt = (l: { wrap: (job: { runId: string; role: string }, c: string, a: readonly string[], e: Record<string, string>) => { command: string; args: string[]; env: Record<string, string> } }) => l.wrap({ runId: RUN, role: "executor" }, "/opt/claude", ["--print"], { PATH: "/usr/bin", KEY: "v" });

  it("no user manager but a usable python3: not enforced, and every job still starts through the closer, keeping 0 to 2, with its own environment untouched", async () => {
    const set = await setUpJobLimits(deps(), budgets);
    expect(set).toMatchObject({ enforced: false, reason: "no systemd user manager is running for this user", closer: { ok: true } });
    const wrapped = wrapIt(set.limits!);
    expect(wrapped.command).toBe(realpathSync(path.join(tools, "python3")));
    expect(wrapped.args).toEqual(["-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", "/opt/claude", "--print"]);
    expect(wrapped.env).toEqual({ PATH: "/usr/bin", KEY: "v" });
    expect(await set.limits!.exceeded(RUN)).toBe(false);
  });

  it("scopes that work still win: enforced, and the closer is in the scope chain", async () => {
    const set = await setUpJobLimits(deps({ isDir: () => true, readText: () => "cpu io memory pids\n" }), budgets);
    expect(set.enforced).toBe(true);
    expect(wrapIt(set.limits!).args).toContain(CLOSE_EXTRA_FDS);
  });

  it("no usable python3 on a machine with no scopes: no job starts, with the closer's fixed reason (never a launch without the closer)", async () => {
    for (const [stat, reason] of [[() => ({ uid: 1000, mode: 0o100755 }), CLOSER_PYTHON_OWNER], [() => ({ uid: 0, mode: 0o100777 }), CLOSER_PYTHON_WRITABLE], [() => undefined, CLOSER_PYTHON_UNCHECKED]] as const) {
      const set = await setUpJobLimits(deps({ stat }), budgets);
      expect(set).toMatchObject({ enforced: false, reason, closer: { ok: false, reason } });
      expect(() => wrapIt(set.limits!)).toThrow(JobStartRefused);
      expect(() => wrapIt(set.limits!)).toThrow(reason);
    }
    const none = await setUpJobLimits(deps({ searchPath: "/nonexistent-d587" }), budgets);
    expect(() => wrapIt(none.limits!)).toThrow(CLOSER_PYTHON_MISSING);
  });

  it("no usable python3 on a machine WITH scopes refuses too: the scope chain is not a way around the closer", async () => {
    const set = await setUpJobLimits(deps({ isDir: () => true, readText: () => "cpu io memory pids\n", stat: () => ({ uid: 1000, mode: 0o100755 }) }), budgets);
    expect(() => wrapIt(set.limits!)).toThrow(CLOSER_PYTHON_OWNER);
  });

  it("not Linux: no limits and no closer, as before (the closer lists the proc file system)", async () => {
    expect(await setUpJobLimits(deps({ platform: "darwin" }), budgets)).toEqual({ enforced: false, reason: "this is not Linux" });
  });

  it("detectCloser and findLaunchTools say the same thing: the tools only when python3, systemd-run and env are all there", () => {
    expect(detectCloser(deps())).toEqual({ ok: true, python3: realpathSync(path.join(tools, "python3")) });
    expect(findLaunchTools(deps())).toEqual({ systemdRun: path.join(tools, "systemd-run"), env: path.join(tools, "env"), python3: realpathSync(path.join(tools, "python3")) });
    expect(findLaunchTools(deps({ stat: () => undefined }))).toBeUndefined();
    expect(findLaunchTools(deps({ searchPath: "/nonexistent-d587" }))).toBeUndefined();
  });

  it("the closer's keep descriptor is only 2 to 9, in both chains; the scope chain can leave the bus variables in place and carry no limit properties", () => {
    for (const bad of [0, 1, 10, 2.5]) expect(() => closerLaunch("/p", "/c", [], bad)).toThrow(TypeError);
    expect(createCloserLimits({ ok: true, python3: "/p" }).wrap({ runId: RUN, role: "x" }, "/c", ["a"], {}).args.slice(-3)).toEqual(["--", "/c", "a"]);
    const chain = scopedLaunch(TOOLS, "fx-engine-host-1", undefined, "/opt/claude", ["--x"], 2, { keepBus: true }).args;
    expect(chain).toEqual(["-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", TOOLS.systemdRun, "--user", "--scope", "--quiet", "--unit=fx-engine-host-1", "--", TOOLS.python3, "-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", "/opt/claude", "--x"]);
    expect(chain).not.toContain("-p");
    expect(chain).not.toContain("-u");
  });

  // Every python3 on the path is tried in order, each under the same rules: a single-user Nix box (a user-owned store first on the path) that also has the system's python3 runs jobs.
  describe("more than one python3 on the path", () => {
    let first: string;
    let second: string;
    beforeAll(() => {
      for (const name of ["first", "second"]) {
        mkdirSync(path.join(tools, name));
        writeFileSync(path.join(tools, name, "python3"), ELF, { mode: 0o755 });
      }
      first = path.join(tools, "first");
      second = path.join(tools, "second");
    });
    const both = (over: Record<string, unknown> = {}) => deps({ searchPath: [first, second].join(path.delimiter), ...over });
    const realOf = (dir: string): string => realpathSync(path.join(dir, "python3"));

    it("the first is refused and the second accepted: the second runs the jobs", async () => {
      const stat = (target: string) => (target === realOf(first) ? { uid: 1000, mode: 0o100755 } : { uid: 0, mode: 0o100755 });
      expect(detectCloser(both({ stat }))).toEqual({ ok: true, python3: realOf(second) });
      const set = await setUpJobLimits(both({ stat }), budgets);
      expect(set.closer).toEqual({ ok: true, python3: realOf(second) });
      expect(wrapIt(set.limits!).command).toBe(realOf(second));
    });

    it("the first accepted wins, and the second is not looked at", () => {
      const asked: string[] = [];
      const stat = (target: string) => (asked.push(target), { uid: 0, mode: 0o100755 });
      expect(detectCloser(both({ stat }))).toEqual({ ok: true, python3: realOf(first) });
      expect(asked.some((target) => target.startsWith(second))).toBe(false);
    });

    it("all refused: the first one's own reason, the one that machine gives with just that python3", () => {
      const stat = (target: string) => (target === realOf(first) ? { uid: 1000, mode: 0o100755 } : { uid: 0, mode: 0o100777 });
      expect(detectCloser(both({ stat }))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
      expect(detectCloser(deps({ searchPath: first, stat }))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
      expect(detectCloser(deps({ searchPath: "/nonexistent-d587" }))).toEqual({ ok: false, reason: CLOSER_PYTHON_MISSING });
    });

    it("a script first and a program second: the program is taken, and with scopes the scope chain carries it", async () => {
      const wrapper = path.join(tools, "wrapper");
      mkdirSync(wrapper);
      writeFileSync(path.join(wrapper, "python3"), "#!/bin/sh\n", { mode: 0o755 });
      const set = await setUpJobLimits(deps({ searchPath: [wrapper, second, tools].join(path.delimiter), isDir: () => true, readText: () => "cpu io memory pids\n" }), budgets);
      expect(set.enforced).toBe(true);
      expect(wrapIt(set.limits!).args).toContain(realOf(second));
    });
  });

  // The limits of a running daemon follow the machine's python3, so the claim gate and `wrap` use one answer (the 5-minute re-probe promise: a fixed machine recovers without a restart).
  describe("live limits follow python3", () => {
    const BAD = { ok: false, reason: CLOSER_PYTHON_OWNER } as const;
    const source = (answers: Array<typeof BAD | { ok: true; python3: string }>) => ({
      detect: () => answers[0]!,
      rebuild: async (found: typeof BAD | { ok: true; python3: string }) => ({ limits: createCloserLimits(found), closer: found }),
    });

    it("a closer that was refused and is now usable: the same limits object starts jobs through the new python3", async () => {
      const answers: Array<typeof BAD | { ok: true; python3: string }> = [BAD];
      const live = createLiveJobLimits({ limits: createCloserLimits(BAD), closer: BAD }, source(answers));
      expect(() => wrapIt(live.limits!)).toThrow(CLOSER_PYTHON_OWNER);
      answers[0] = { ok: true, python3: "/new/python3" };
      expect(await live.refresh()).toEqual({ ok: true, python3: "/new/python3" });
      expect(live.closer()).toEqual({ ok: true, python3: "/new/python3" });
      expect(wrapIt(live.limits!).command).toBe("/new/python3");
    });

    it("the reverse: a usable closer that stops being usable refuses every start", async () => {
      const good = { ok: true, python3: "/old/python3" } as const;
      const answers: Array<typeof BAD | typeof good> = [good];
      const live = createLiveJobLimits({ limits: createCloserLimits(good), closer: good }, source(answers));
      expect(wrapIt(live.limits!).command).toBe("/old/python3");
      answers[0] = BAD;
      expect(await live.refresh()).toEqual(BAD);
      expect(() => wrapIt(live.limits!)).toThrow(JobStartRefused);
    });

    it("an unchanged answer rebuilds nothing, and a fixed setup (no source) is never looked at again", async () => {
      const good = { ok: true, python3: "/old/python3" } as const;
      let rebuilt = 0;
      const live = createLiveJobLimits({ limits: createCloserLimits(good), closer: good }, { detect: () => good, rebuild: async (found) => (rebuilt++, { limits: createCloserLimits(found), closer: found }) });
      await live.refresh();
      expect(rebuilt).toBe(0);
      const fixed = createLiveJobLimits({ limits: createCloserLimits(good), closer: good });
      expect(await fixed.refresh()).toEqual(good);
      expect(createLiveJobLimits({}).limits).toBeUndefined();
    });

    it("a job started under the old limits is still released and checked by them after a rebuild", async () => {
      const released: string[] = [];
      const old = { ...createCloserLimits({ ok: true, python3: "/old/python3" }), release: (id: string) => void released.push(id), memoryCap: (id: string) => (id === RUN ? 123 : undefined) };
      const answers: Array<typeof BAD | { ok: true; python3: string }> = [{ ok: true, python3: "/old/python3" }];
      const live = createLiveJobLimits({ limits: old, closer: { ok: true, python3: "/old/python3" } }, source(answers));
      live.limits!.wrap({ runId: RUN, role: "executor" }, "/c", [], {});
      answers[0] = BAD;
      await live.refresh();
      expect(live.limits!.memoryCap?.(RUN)).toBe(123);
      live.limits!.release?.(RUN);
      expect(released).toEqual([RUN]);
    });

    // A job can outlive any number of rebuilds (python3 flapping, a distro upgrade): its limits are keyed by its run id, not kept in a short list.
    it("a job that outlives more than three rebuilds still gets its own release, exit check, peak and memory cap from the limits that started it, and the entry is freed at release", async () => {
      const calls: string[] = [];
      const mine: JobLimits = {
        wrap: (_job, command, args, env) => ({ command, args: [...args], env }),
        exceeded: async (id) => (calls.push(`exceeded ${id}`), true),
        peak: (id) => (calls.push(`peak ${id}`), 777),
        memoryCap: (id) => (calls.push(`cap ${id}`), 555),
        release: (id) => void calls.push(`release ${id}`),
      };
      const other: JobLimits = { ...mine, exceeded: async () => false, peak: () => undefined, memoryCap: () => undefined, release: () => void calls.push("WRONG release") };
      const answers: Array<typeof BAD | { ok: true; python3: string }> = [{ ok: true, python3: "/p0" }];
      let built = 0;
      const live = createLiveJobLimits({ limits: mine, closer: { ok: true, python3: "/p0" } }, { detect: () => answers[0]!, rebuild: async (found) => (built++, { limits: other, closer: found }) });
      live.limits!.wrap({ runId: RUN, role: "executor" }, "/c", [], {});
      for (let i = 1; i <= 6; i++) {
        answers[0] = { ok: true, python3: `/p${i}` };
        await live.refresh();
      }
      expect(built).toBe(6);
      expect(live.limits!.peak?.(RUN)).toBe(777);
      expect(await live.limits!.exceeded(RUN)).toBe(true);
      expect(live.limits!.memoryCap?.(RUN)).toBe(555);
      live.limits!.release?.(RUN);
      expect(calls).toEqual([`peak ${RUN}`, `exceeded ${RUN}`, `cap ${RUN}`, `release ${RUN}`]);
      // freed: a second release goes to the current limits, not to the old ones that already let go
      live.limits!.release?.(RUN);
      expect(calls.at(-1)).toBe("WRONG release");
    });

    // A rebuild after a python3 path change re-runs the whole set-up. When its scope probe fails the new limits are the closer alone: `enforced` must say so, or the cap built from the start-up answer keeps the full concurrency with no limit.
    it("enforcement and scope tools follow the rebuild: scopes lost lowers enforced (the cap reads it), scopes back raises it", async () => {
      const scope = { tools: TOOLS, runtimeDir: "/run/user/1000" };
      const first = { ok: true, python3: "/p3.12" } as const;
      const answers: Array<typeof BAD | { ok: true; python3: string }> = [first];
      let probeOk = false;
      const live = createLiveJobLimits(
        { limits: createCloserLimits(first), closer: first, enforced: true, scope },
        { detect: () => answers[0]!, rebuild: async (found) => ({ limits: createCloserLimits(found), closer: found, enforced: probeOk, ...(probeOk ? { scope: { tools: { ...TOOLS, python3: "/p3.13" }, runtimeDir: "/run/user/1000" } } : {}) }) },
      );
      expect(live.enforced()).toBe(true);
      expect(live.scope()).toEqual(scope);
      answers[0] = { ok: true, python3: "/p3.13" };
      await live.refresh();
      expect(live.enforced()).toBe(false);
      expect(live.scope()).toBeUndefined();
      expect(capUnenforced(settings(), live.enforced())).toMatchObject({ ceilingTotal: UNENFORCED_TOTAL, ceilingHeavy: UNENFORCED_HEAVY });
      probeOk = true;
      answers[0] = { ok: true, python3: "/p3.14" };
      await live.refresh();
      expect(live.enforced()).toBe(true);
      expect(live.scope()?.tools.python3).toBe("/p3.13");
    });

    it("a rebuild through the real set-up whose scope probe fails now hands back the closer alone, not enforced and with no scope", async () => {
      const first = { ok: true, python3: "/p" } as const;
      const failing = await setUpJobLimits(deps({ isDir: () => false }), budgets);
      expect(failing.enforced).toBe(false);
      expect(failing.scope).toBeUndefined();
      const live = createLiveJobLimits({ limits: createCloserLimits(first), closer: first, enforced: true, scope: { tools: TOOLS, runtimeDir: "/r" } }, { detect: () => BAD, rebuild: async () => ({ limits: failing.limits!, closer: failing.closer!, enforced: failing.enforced }) });
      await live.refresh();
      expect(live.enforced()).toBe(false);
    });

    it("a job admitted under the enforced cap is refused at wrap once a rebuild dropped to the closer alone and the unlimited jobs would pass the held-back cap; a released job frees its place", async () => {
      const good = { ok: true, python3: "/p" } as const;
      const scoped: JobLimits = { wrap: (_job, command, args, env) => ({ command, args: [...args], env }), exceeded: async () => false, release: () => undefined };
      let rebuiltClose: JobLimits | undefined;
      const live = createLiveJobLimits({ limits: scoped, closer: good, enforced: true, scope: { tools: TOOLS, runtimeDir: "/r" } }, { detect: () => ({ ok: true, python3: "/q" }), rebuild: async (found) => ((rebuiltClose = createCloserLimits(found)), { limits: rebuiltClose, closer: found, enforced: false }) });
      const job = (runId: string, role = "docs-writer") => ({ runId, role });
      // three claimed while the limits were enforced (the cap was the full number), the first one wrapped before the rebuild
      live.limits!.wrap(job("a", "docs-writer"), "x", [], {});
      await live.refresh();
      expect(live.enforced()).toBe(false);
      live.limits!.wrap(job("b", "docs-writer"), "x", [], {});
      live.limits!.wrap(job("c", "docs-writer"), "x", [], {}); // a (limited), b and c (unlimited): the unlimited count is 2, at the cap
      expect(() => live.limits!.wrap(job("d", "docs-writer"), "x", [], {})).toThrow(JobStartRefused);
      live.limits!.release!("b");
      expect(() => live.limits!.wrap(job("d", "docs-writer"), "x", [], {})).not.toThrow();
      // a heavy job over the held-back heavy ceiling is refused as well, and wrapping the same run again is not counted twice
      const heavyRole = "executor";
      live.limits!.release!("c");
      live.limits!.wrap(job("h1", heavyRole), "x", [], {});
      live.limits!.release!("d");
      expect(() => live.limits!.wrap(job("h2", heavyRole), "x", [], {})).toThrow(JobStartRefused);
      expect(() => live.limits!.wrap(job("h1", heavyRole), "x", [], {})).not.toThrow();
    });
  });
});

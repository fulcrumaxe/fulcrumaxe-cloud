import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitCaptured } from "../src/daemon/git.js";
import { GIB } from "../src/daemon/footprints.js";
import { DEFAULT_SETTINGS, DEFAULT_BUDGET, type RunnerSettings } from "../src/runnerSettings.js";
import { JobStartRefused, UNENFORCED_HEAVY, UNENFORCED_LINE, UNENFORCED_TOTAL, budgetsOf, capUnenforced, closerLaunch, createCloserLimits, createScopeLimits, detectCloser, detectScopeSupport, findLaunchTools, scopedLaunch, setUpJobLimits } from "../src/sandbox/jobLimits.js";
import { CLOSE_EXTRA_FDS, CLOSER_PYTHON_MISSING, CLOSER_PYTHON_OWNER, CLOSER_PYTHON_SCRIPT, CLOSER_PYTHON_UNCHECKED, CLOSER_PYTHON_WRITABLE, resolveCloserPython, type CloserPythonIo } from "../src/sandbox/serviceSandbox.js";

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
    expect(heavy.command).toBe(TOOLS.systemdRun);
    expect(heavy.args).toEqual([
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
      expect(CLOSER_PYTHON_SCRIPT).toBe("python3 is a wrapper script, not a program: install the system python3 package and put it first on PATH, so job limits can close inherited descriptors");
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

  it("a program inside the Nix store is accepted whoever owns it (a single-user store belongs to a login), when nothing can write it but its owner", () => {
    const store = ["", "nix", "store", "abc-python3-3.12", "bin", "python3.12"].join("/");
    expect(resolveCloserPython("/usr/bin/python3", io({ real: store, stat: () => ({ uid: 1000, mode: 0o100555 }) }))).toEqual({ ok: true, python3: store });
    // a path that only starts like the store is not in it
    expect(resolveCloserPython("/usr/bin/python3", io({ real: "/nix/storefront/python3", stat: () => ({ uid: 1000, mode: 0o100755 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
  });

  it("each refusal has its own fixed reason: missing, script, a foreign owner, group- or other-writable, unreadable owner", () => {
    expect(resolveCloserPython(undefined, io())).toEqual({ ok: false, reason: CLOSER_PYTHON_MISSING });
    expect(resolveCloserPython("/x/python3", io({ realPath: () => undefined }))).toEqual({ ok: false, reason: CLOSER_PYTHON_MISSING });
    expect(resolveCloserPython("/x/python3", io({ head: () => Buffer.from("#!/bi") }))).toEqual({ ok: false, reason: CLOSER_PYTHON_SCRIPT });
    expect(resolveCloserPython("/home/a/.pyenv/python3", io({ real: "/home/a/.pyenv/python3.12", stat: () => ({ uid: 1000, mode: 0o100755 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
    expect(resolveCloserPython("/x/python3", io({ stat: () => ({ uid: 0, mode: 0o100775 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_WRITABLE });
    expect(resolveCloserPython("/x/python3", io({ stat: () => ({ uid: 0, mode: 0o100757 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_WRITABLE });
    expect(resolveCloserPython("/x/python3", io({ stat: () => undefined }))).toEqual({ ok: false, reason: CLOSER_PYTHON_UNCHECKED });
    // the owner is judged before the mode: a program that is neither root's nor the store's is a foreign one whatever its mode
    expect(resolveCloserPython("/x/python3", io({ stat: () => ({ uid: 1000, mode: 0o100777 }) }))).toEqual({ ok: false, reason: CLOSER_PYTHON_OWNER });
    for (const reason of [CLOSER_PYTHON_OWNER, CLOSER_PYTHON_WRITABLE, CLOSER_PYTHON_UNCHECKED]) expect(reason).toMatch(/^python3 /);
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
    expect(chain).toEqual(["--user", "--scope", "--quiet", "--unit=fx-engine-host-1", "--", TOOLS.python3, "-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", "/opt/claude", "--x"]);
    expect(chain).not.toContain("-p");
    expect(chain).not.toContain("-u");
  });
});

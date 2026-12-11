/**
 * D#587: the tools the runner starts before the descriptor closer (and the closer's python3) are found only where nobody but root can change them (CWE-426, untrusted search path):
 * every directory on the way is root-owned and closed, a user-owned (single-user Nix) store is not exempt, and a Nix store program is trusted only through the system's own links.
 * Every host fact is injected, so these run on any machine; the real-contract run is trustedTools.real.test.ts.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitCaptured } from "../../src/daemon/git.js";
import { budgetsOf, createLiveJobLimits, detectCloser, detectScopeSupport, findScopeToolPaths, findLaunchTools, scopedLaunch, setUpJobLimits } from "../../src/sandbox/jobLimits.js";
import { CLOSE_EXTRA_FDS, CLOSER_PYTHON_PARENT, CLOSER_PYTHON_STORE, resolveCloserPython, resolveTrustedToolAmong, serviceLaunch, type CloserPythonIo } from "../../src/sandbox/serviceSandbox.js";
import { DEFAULT_BUDGET, DEFAULT_SETTINGS } from "../../src/runnerSettings.js";

const settings = () => ({ ...DEFAULT_SETTINGS, budget: { light: { ...DEFAULT_BUDGET.light }, heavy: { ...DEFAULT_BUDGET.heavy } } });
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
type Facts = { uid: number; mode: number };
const FILE: Facts = { uid: 0, mode: 0o100755 };
const DIR: Facts = { uid: 0, mode: 0o040755 };

/** What stat answers for each path; a path not listed is root's and closed (a directory, or the file `real`). */
const world = (table: Record<string, Facts>, real: string, head: Buffer = ELF): CloserPythonIo => ({
  // a program name resolves to the real file; a directory resolves to itself
  realPath: (target) => (/\/(python3|systemd-run|systemctl|env)(\.\d+)?$/.test(target) ? real : target),
  head: (_target, length) => head.subarray(0, length),
  stat: (target) => table[target] ?? (target === real ? FILE : DIR),
});

describe("D#587 a program's parent directories", () => {
  const real = "/usr/bin/python3.12";
  it("a writable, group-writable or user-owned directory anywhere above the program refuses it", () => {
    for (const dir of ["/usr/bin", "/usr", "/"]) {
      for (const bad of [{ uid: 0, mode: 0o040777 }, { uid: 0, mode: 0o040775 }, { uid: 1000, mode: 0o040755 }]) {
        expect(resolveCloserPython("/usr/bin/python3", world({ [dir]: bad }, real)), `${dir} ${bad.mode.toString(8)}`).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
      }
    }
  });

  it("the directories the program was FOUND through are held to the same rule, not only the ones behind the link: a link in a login's own bin directory is refused", () => {
    expect(resolveCloserPython("/usr/bin/python3", world({}, real))).toEqual({ ok: true, python3: real });
    expect(resolveCloserPython("/home/alice/bin/python3", world({ "/home/alice/bin": { uid: 1000, mode: 0o040755 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
    expect(resolveCloserPython("/home/alice/bin/python3", world({ "/home/alice": { uid: 1000, mode: 0o040700 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
  });

  it("a sticky directory is no longer a way in: only the multi-user Nix store itself (root, 1775) is exempt, a root-owned 1777 directory elsewhere is not", () => {
    expect(resolveCloserPython("/usr/bin/python3", world({ "/usr/bin": { uid: 0, mode: 0o041777 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
    expect(resolveCloserPython("/usr/bin/python3", world({ "/": { uid: 0, mode: 0o041777 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
  });
});

describe("D#587 the Nix store", () => {
  const store = ["", "nix", "store"].join("/");
  const real = `${store}/abc-python3/bin/python3.12`;
  const multi = { [store]: { uid: 0, mode: 0o041775 }, [real]: { uid: 0, mode: 0o100555 } };

  it("a single-user store (owned by the login) is not exempt: the program and the store are the login's, so it is refused", () => {
    const single = { [store]: { uid: 1000, mode: 0o040755 }, [real]: { uid: 1000, mode: 0o100555 } };
    const found = "/run/current-system/sw/bin/python3";
    expect(resolveCloserPython(found, world(single, real)).ok).toBe(false);
    // a root-owned program in a store that the login owns: the store is the directory it could be replaced in
    expect(resolveCloserPython(found, world({ ...single, [real]: { uid: 0, mode: 0o100555 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
    // a 1775 store that is not root's is not the multi-user one
    expect(resolveCloserPython(found, world({ ...multi, [store]: { uid: 1000, mode: 0o041775 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
  });

  it("multi-user: the system profile and the default profile links are accepted", () => {
    for (const dir of ["/run/current-system/sw/bin", "/nix/var/nix/profiles/default/bin", "/nix/var/nix/profiles/system/sw/bin"]) {
      expect(resolveCloserPython(`${dir}/python3`, world(multi, real)), dir).toEqual({ ok: true, python3: real });
    }
  });

  it("multi-user: a user profile, a profile directory under a login, and a store directory put on PATH are refused, though the store program is root-owned", () => {
    for (const found of [
      "/home/alice/.nix-profile/bin/python3",
      "/nix/var/nix/profiles/per-user/alice/profile/bin/python3",
      "/etc/profiles/per-user/alice/bin/python3",
      `${store}/xyz-planted/bin/python3`,
      "/run/current-system/sw/bin/../../../../home/alice/python3",
    ]) {
      expect(resolveCloserPython(found, world(multi, real)), found).toEqual({ ok: false, reason: CLOSER_PYTHON_STORE });
    }
  });

  it("when the link's own directories are a login's, it is refused whatever the prefix", () => {
    expect(resolveCloserPython("/run/current-system/sw/bin/python3", world({ ...multi, "/run/current-system/sw/bin": { uid: 1000, mode: 0o040755 } }, real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
  });
});

describe("D#587 systemd-run, systemctl and env", () => {
  const real = "/usr/bin/systemd-run";
  it("a tool in a directory a login can change is refused with a sentence that names the tool and the check, never a path", () => {
    const result = resolveTrustedToolAmong("systemd-run", ["/home/alice/bin/systemd-run"], world({ "/home/alice/bin": { uid: 1000, mode: 0o040755 } }, real, Buffer.from("#!/bi")));
    expect(result).toEqual({ ok: false, missing: false, reason: expect.stringMatching(/^systemd-run sits in a directory that is not owned by root/) });
    if (!result.ok) expect(result.reason).not.toContain("/home");
  });

  it("owner and mode are judged on the real file; a script is fine (only who can change it matters)", () => {
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], world({}, "/usr/bin/env", Buffer.from("#!/bi")))).toEqual({ ok: true, tool: "/usr/bin/env" });
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], world({ "/usr/bin/env": { uid: 1000, mode: 0o100755 } }, "/usr/bin/env"))).toMatchObject({ ok: false, reason: expect.stringContaining("env is not owned by root") });
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], world({ "/usr/bin/env": { uid: 0, mode: 0o100775 } }, "/usr/bin/env"))).toMatchObject({ ok: false, reason: expect.stringContaining("env can be changed by its group") });
  });

  it("the first candidate that passes wins; none at all is `missing`", () => {
    const io: CloserPythonIo = { realPath: (t) => t, head: () => ELF, stat: (t) => (t.startsWith("/planted") ? { uid: 1000, mode: 0o040755 } : t.endsWith("env") ? FILE : DIR) };
    expect(resolveTrustedToolAmong("env", ["/planted/env", "/usr/bin/env"], io)).toEqual({ ok: true, tool: "/usr/bin/env" });
    expect(resolveTrustedToolAmong("env", [], io)).toEqual({ ok: false, missing: true, reason: "env was not found" });
  });

  it("a store tool is accepted only through the system's links", () => {
    const store = ["", "nix", "store"].join("/");
    const tool = `${store}/abc-systemd/bin/systemd-run`;
    const io: CloserPythonIo = { realPath: (t) => (t.endsWith("/systemd-run") ? tool : path.dirname(tool)), head: () => ELF, stat: (t) => (t === store ? { uid: 0, mode: 0o041775 } : t === tool ? FILE : DIR) };
    // reached through a link of the system's own, the link itself is what runs (see the generation test below)
    expect(resolveTrustedToolAmong("systemd-run", ["/run/current-system/sw/bin/systemd-run"], io)).toEqual({ ok: true, tool: "/run/current-system/sw/bin/systemd-run" });
    // through a directory that is not one of those links, the real directory is used
    expect(resolveTrustedToolAmong("systemd-run", ["/usr/bin/systemd-run"], { ...io, trustedStoreDirs: ["/opt/links"] })).toEqual({ ok: false, missing: false, reason: expect.stringContaining("not reached through the system profile") });
    expect(resolveTrustedToolAmong("systemd-run", ["/home/alice/.nix-profile/bin/systemd-run"], io)).toMatchObject({ ok: false, reason: expect.stringContaining("not reached through the system profile") });
  });
});

describe("D#587 a planted systemd-run or env on PATH (real files, injected owners)", () => {
  let root: string;
  let planted: string;
  let system: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "d587-trust-"));
    planted = path.join(root, "planted");
    system = path.join(root, "system");
    for (const dir of [planted, system]) {
      mkdirSync(dir);
      for (const name of ["systemd-run", "systemctl", "env"]) writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(path.join(dir, "python3.12"), ELF, { mode: 0o755 });
      symlinkSync("python3.12", path.join(dir, "python3"));
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const capture = async (): Promise<GitCaptured> => ({ code: 0, stdout: "", timedOut: false });
  /** Everything under `planted` belongs to a login; everything else is root's. */
  const stat = (target: string): Facts => ({ uid: target.startsWith(planted) ? 1000 : 0, mode: 0o100755 });
  const deps = (searchPath: string) => ({ platform: "linux" as const, uid: 1000, searchPath, fallbackDirs: [] as string[], isDir: () => true, readText: () => "cpu io memory pids\n", stat, capture });
  const realOf = (dir: string, name: string): string => path.join(dir, name);

  it("a planted PATH entry first and the system's second: the system's tools are the ones taken", async () => {
    const support = await detectScopeSupport(deps([planted, system].join(path.delimiter)));
    expect(support).toMatchObject({ ok: true, tools: { systemdRun: realOf(system, "systemd-run"), env: realOf(system, "env"), systemctl: realOf(system, "systemctl") } });
  });

  it("only the planted PATH entry: scopes are refused with the check named (and the jobs start through the closer alone, not through the planted systemd-run)", async () => {
    const support = await detectScopeSupport(deps(planted));
    expect(support).toEqual({ ok: false, reason: expect.stringMatching(/^systemd-run is not owned by root: /) });
    expect(findLaunchTools(deps(planted))).toBeUndefined();
    // the same machine with the planted python3 as well has no closer, and no job starts
    expect(detectCloser(deps(planted)).ok).toBe(false);
  });

  it("only env planted: env is the tool named", async () => {
    const mixed = path.join(root, "mixed");
    mkdirSync(mixed);
    for (const name of ["systemd-run", "systemctl"]) writeFileSync(path.join(mixed, name), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(mixed, "env"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(mixed, "python3"), ELF, { mode: 0o755 });
    const own = (target: string): Facts => (target === path.join(mixed, "env") ? { uid: 1000, mode: 0o100755 } : stat(target));
    expect(await detectScopeSupport({ ...deps([mixed, system].join(path.delimiter)), stat: own })).toMatchObject({ ok: true, tools: { env: realOf(system, "env"), systemdRun: realOf(mixed, "systemd-run") } });
    expect(await detectScopeSupport({ ...deps(mixed), stat: own })).toEqual({ ok: false, reason: expect.stringMatching(/^env is not owned by root: /) });
    const set = await setUpJobLimits({ ...deps(mixed), stat: own }, () => budgetsOf(settings()));
    expect(set.enforced).toBe(false);
    expect(set.closer?.ok).toBe(true);
  });
});

describe("D#587 systemd-run starts behind the descriptor closer", () => {
  const TOOLS = { systemdRun: "/usr/bin/systemd-run", env: "/usr/bin/env", python3: "/usr/bin/python3.12" };
  it("the scope chain begins with the closer, which then replaces itself with systemd-run, and the inner closer stays", () => {
    const chain = scopedLaunch(TOOLS, "fxr-x", { memoryBytes: 1024, tasks: 8 }, "/opt/claude", ["--x"], 2);
    expect(chain.command).toBe(TOOLS.python3);
    expect(chain.args.slice(0, 7)).toEqual(["-I", "-S", "-c", CLOSE_EXTRA_FDS, "2", "--", TOOLS.systemdRun]);
    expect(chain.args.indexOf("--user")).toBe(7);
    expect(chain.args.filter((arg) => arg === CLOSE_EXTRA_FDS)).toHaveLength(2);
  });

  it("the service launch does the same, keeping its listening socket and filter descriptors", () => {
    const launch = serviceLaunch({
      tools: { ...TOOLS, systemctl: "/usr/bin/systemctl", prlimit: "/usr/bin/prlimit", bwrap: "/usr/bin/bwrap", node: "/usr/bin/node" },
      runtime: { binds: ["/usr"], links: [], masks: [] },
      stateDir: "/var/lib/fx",
      job: { kind: "app_backend_start", install_id: "11111111-1111-4111-8111-111111111111", generation: 1, entry: "server-dist/main.js", limits: { memory_mb: 128, tasks: 64, cpu_percent: 50, disk_mb: 256 } } as never,
      unit: "fxa-11111111-1111-4111-8111-111111111111-p0",
      runtimeDir: "/run/user/1000",
      secrets: [],
      seccompFd: 4,
      disableUserns: false,
    });
    expect(launch.command).toBe(TOOLS.python3);
    expect(launch.args.slice(0, 7)).toEqual(["-I", "-S", "-c", CLOSE_EXTRA_FDS, "4", "--", TOOLS.systemdRun]);
  });
});

describe("D#587 every directory the chain touches, and the store's own mode", () => {
  const store = ["", "nix", "store"].join("/");
  it("the real directory's ancestors are checked, not only the real file's and the lexical directory's", () => {
    // the file sits in a root-owned place, but the directory the tool was found in resolves into a login's
    const io: CloserPythonIo = { realPath: (t) => (t === "/usr/bin/env" ? "/usr/lib/real/env" : t === "/usr/bin" ? "/home/alice/bin" : t), head: () => ELF, stat: (t) => (t === "/home/alice" ? { uid: 1000, mode: 0o040755 } : t === "/usr/lib/real/env" ? FILE : DIR) };
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], io)).toMatchObject({ ok: false, reason: expect.stringContaining("env sits in a directory that is not owned by root") });
  });

  it("a directory that holds an intermediate link of the chain is checked too", () => {
    const links: Record<string, string> = { "/usr/bin/env": "/opt/shared/env", "/opt/shared/env": "/usr/lib/real/env" };
    const io = (table: Record<string, Facts>): CloserPythonIo => ({ realPath: (t) => (links[t] === undefined ? t : "/usr/lib/real/env"), readLink: (t) => links[t], head: () => ELF, stat: (t) => table[t] ?? (t === "/usr/lib/real/env" ? FILE : DIR) });
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], io({}))).toEqual({ ok: true, tool: "/usr/bin/env" });
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], io({ "/opt/shared": { uid: 1000, mode: 0o040755 } }))).toMatchObject({ ok: false, reason: expect.stringContaining("sits in a directory that is not owned by root") });
    // a directory above the holder's own
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], io({ "/opt": { uid: 0, mode: 0o040775 } }))).toMatchObject({ ok: false });
    // a loop in the chain ends
    links["/usr/lib/real/env"] = "/usr/bin/env";
    expect(() => resolveTrustedToolAmong("env", ["/usr/bin/env"], io({}))).not.toThrow();
  });

  it("the store's exemption is for root, sticky and not other-writable: 1775 is the multi-user store, 1777 and a non-sticky 775 are not", () => {
    const real = `${store}/abc-python3/bin/python3.12`;
    const table = (mode: number): Record<string, Facts> => ({ [store]: { uid: 0, mode }, [real]: { uid: 0, mode: 0o100555 } });
    const found = "/run/current-system/sw/bin/python3";
    expect(resolveCloserPython(found, world(table(0o041775), real))).toEqual({ ok: true, python3: real });
    expect(resolveCloserPython(found, world(table(0o041777), real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
    expect(resolveCloserPython(found, world(table(0o040775), real))).toEqual({ ok: false, reason: CLOSER_PYTHON_PARENT });
  });
});

describe("D#587 a system rebuild: the scope tools follow the system's link, and the old generation going away breaks nothing (real links, injected owners)", () => {
  let root: string;
  let sw: string;
  let pyDir: string;
  const NAMES = ["systemd-run", "systemctl", "env"];
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "d587-gen-"));
    sw = path.join(root, "sw-bin");
    pyDir = path.join(root, "py");
    mkdirSync(sw);
    mkdirSync(pyDir);
    writeFileSync(path.join(pyDir, "python3"), ELF, { mode: 0o755 });
    for (const generation of ["gen1", "gen2"]) {
      mkdirSync(path.join(root, generation));
      for (const name of NAMES) writeFileSync(path.join(root, generation, name), "#!/bin/sh\n", { mode: 0o755 });
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const point = (generation: string): void => {
    for (const name of NAMES) {
      try {
        unlinkSync(path.join(sw, name));
      } catch {
        // not linked yet
      }
      symlinkSync(path.join(root, generation, name), path.join(sw, name));
    }
  };
  const capture = async (): Promise<GitCaptured> => ({ code: 0, stdout: "", timedOut: false });
  const stat = (): Facts => ({ uid: 0, mode: 0o100755 });
  const deps = (searchPath: string) => ({ platform: "linux" as const, uid: 1000, searchPath, fallbackDirs: [] as string[], isDir: () => true, readText: () => "cpu io memory pids\n", stat, trustedStoreDirs: [sw], capture });
  const SEARCH = (): string => [sw, pyDir].join(path.delimiter);

  it("the tools are the link names, not the generation's directory; after the switch and the old generation's removal the same paths still start", async () => {
    point("gen1");
    const first = await detectScopeSupport(deps(SEARCH()));
    expect(first).toMatchObject({ ok: true, tools: { systemdRun: path.join(sw, "systemd-run"), systemctl: path.join(sw, "systemctl"), env: path.join(sw, "env") } });
    point("gen2");
    rmSync(path.join(root, "gen1"), { recursive: true });
    const second = await detectScopeSupport(deps(SEARCH()));
    expect(second).toMatchObject({ ok: true, tools: { systemdRun: path.join(sw, "systemd-run"), env: path.join(sw, "env") } });
    expect(findScopeToolPaths(deps(SEARCH()))).toEqual({ systemdRun: path.join(sw, "systemd-run"), systemctl: path.join(sw, "systemctl"), env: path.join(sw, "env") });
    // the path a start runs exists and is the new generation's file
    expect(path.join(sw, "systemd-run")).toSatisfy((link: string) => existsSync(link));
  });

  it("a live limits object keeps working across a switch (its scoped start names the link, which resolves), and a tool that goes away makes the next refresh drop to the closer alone", async () => {
    point("gen2");
    const limitDeps = deps(SEARCH());
    const budgets = () => budgetsOf(settings());
    const set = await setUpJobLimits(limitDeps, budgets);
    expect(set.enforced).toBe(true);
    let rebuilt = 0;
    const live = createLiveJobLimits(set, {
      detect: () => detectCloser(limitDeps),
      detectTools: () => findScopeToolPaths(limitDeps),
      rebuild: async () => {
        rebuilt += 1;
        const again = await setUpJobLimits(limitDeps, budgets);
        return { limits: again.limits!, closer: again.closer!, enforced: again.enforced, ...(again.scope === undefined ? {} : { scope: again.scope }) };
      },
    });
    expect(live.scope()?.tools.systemdRun).toBe(path.join(sw, "systemd-run"));
    // a system rebuild: nothing the live limits hold changes, so nothing is rebuilt, and the held path still resolves
    mkdirSync(path.join(root, "gen3"));
    for (const name of NAMES) writeFileSync(path.join(root, "gen3", name), "#!/bin/sh\n", { mode: 0o755 });
    point("gen3");
    rmSync(path.join(root, "gen2"), { recursive: true });
    await live.refresh();
    expect(rebuilt).toBe(0);
    expect(live.scope()?.tools.systemdRun).toBe(path.join(sw, "systemd-run"));
    // the tool is gone: the answer differs from the one held, so the limits are rebuilt, and without the tool they are the closer alone
    unlinkSync(path.join(sw, "systemd-run"));
    await live.refresh();
    expect(rebuilt).toBe(1);
    expect(live.enforced()).toBe(false);
    expect(live.scope()).toBeUndefined();
  });
});

describe("D#587 the link walk is component by component", () => {
  it("a root link whose target passes through a directory link held in a login-owned directory is refused", () => {
    // /usr/bin/env (root's link) -> /srv/tools/env, and /srv/tools is itself a link (to the real directory) that lives in /srv, which a login owns: the login can repoint /srv/tools after the check
    const links: Record<string, string> = { "/usr/bin/env": "/srv/tools/env", "/srv/tools": "/usr/lib/real" };
    const io = (table: Record<string, Facts>): CloserPythonIo => ({ realPath: (t) => (t === "/usr/bin/env" ? "/usr/lib/real/env" : t), readLink: (t) => links[t], head: () => ELF, stat: (t) => table[t] ?? (t === "/usr/lib/real/env" ? FILE : DIR) });
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], io({}))).toEqual({ ok: true, tool: "/usr/bin/env" });
    expect(resolveTrustedToolAmong("env", ["/usr/bin/env"], io({ "/srv": { uid: 1000, mode: 0o040755 } }))).toMatchObject({ ok: false, reason: expect.stringContaining("sits in a directory that is not owned by root") });
    // a directory link in the middle of the path that was found (not only behind a link) counts the same
    const mid: Record<string, string> = { "/opt/tools": "/usr/lib/real" };
    const midIo: CloserPythonIo = { realPath: (t) => (t === "/opt/tools/env" ? "/usr/lib/real/env" : t === "/opt/tools" ? "/usr/lib/real" : t), readLink: (t) => mid[t], head: () => ELF, stat: (t) => (t === "/opt" ? { uid: 1000, mode: 0o040755 } : t === "/usr/lib/real/env" ? FILE : DIR) };
    expect(resolveTrustedToolAmong("env", ["/opt/tools/env"], midIo)).toMatchObject({ ok: false });
  });

  it("the file system's link walk is on whenever a path is injected: only the explicit test-only flag turns it off", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "d587-walk-"));
    try {
      mkdirSync(path.join(root, "real"));
      mkdirSync(path.join(root, "held"));
      for (const name of ["systemd-run", "systemctl", "env"]) {
        writeFileSync(path.join(root, "real", name), "#!/bin/sh\n", { mode: 0o755 });
        symlinkSync(path.join(root, "real", name), path.join(root, "held", name));
      }
      writeFileSync(path.join(root, "real", "python3"), ELF, { mode: 0o755 });
      mkdirSync(path.join(root, "sw"));
      for (const name of ["systemd-run", "systemctl", "env"]) symlinkSync(path.join(root, "held", name), path.join(root, "sw", name));
      symlinkSync(path.join(root, "real", "python3"), path.join(root, "sw", "python3"));
      const held = path.join(root, "held");
      const stat = (t: string): Facts => (t === held ? { uid: 1000, mode: 0o040755 } : t.includes("/real/") ? FILE : DIR);
      const production = { platform: "linux" as const, uid: 1000, searchPath: path.join(root, "sw"), fallbackDirs: [] as string[], isDir: () => true, readText: () => "cpu io memory pids\n", stat, capture: async (): Promise<GitCaptured> => ({ code: 0, stdout: "", timedOut: false }) };
      // production-shaped: nothing injected for the resolver or the links: the walk still happens and the login-held second hop is refused
      expect(findScopeToolPaths(production)).toBeUndefined();
      expect((await detectScopeSupport(production)).ok).toBe(false);
      // the test-only opt-out is the only way to skip it
      expect(findScopeToolPaths({ ...production, testOnlySkipLinkWalk: true })).toBeDefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLOSE_EXTRA_FDS, JOB_KEEP_FD, closeKeepFd, expectedCgroupLimits, prefixRefusal, scopeProperties, serviceBwrapArgs, serviceEnv, serviceLaunch, serviceRuntime, serviceUnit, type ServiceStartJob, type ServiceTools } from "../../src/sandbox/serviceSandbox.js";

/** Forge FA-12a, S-1 (static) and the shape of the launch: what reaches argv, the paths and the environment. The kernel's view of it is service.bwrap.test.ts. */
const tools: ServiceTools = { systemdRun: "/t/systemd-run", systemctl: "/t/systemctl", env: "/t/env", prlimit: "/t/prlimit", python3: "/t/python3", bwrap: "/t/bwrap", node: "/nix/store/aaa-nodejs-22.1.0/bin/node" };
const runtime = { binds: ["/nix/store"], links: [], masks: [] };
const INSTALL = "0a1b2c3d-1111-4222-8333-444455556666";
const job = (over: Partial<ServiceStartJob> = {}): ServiceStartJob => ({
  v: 1, job_id: "9f9f9f9f-aaaa-4bbb-8ccc-ddddeeeeffff", runner_id: "7e7e7e7e-aaaa-4bbb-8ccc-ddddeeeeffff", install_id: INSTALL, generation: 3, origin: "marketplace", requires_engine: "any",
  issued_at: "2026-01-01T00:00:00.000Z", expires_at: "2026-01-01T00:10:00.000Z", kind: "app_backend_start", runtime: "node22", entry: "server-dist/main.js",
  limits: { memory_mb: 128, tasks: 32, cpu_percent: 25, disk_mb: 512 }, egress_hosts: [], egress_from_secret: [], secret_names: ["API_TOKEN"], files: [{ path: "server-dist/main.js", sha256: "0".repeat(64), size: 1 }], ...over,
});
const launch = (j: ServiceStartJob = job(), secrets = [{ name: "API_TOKEN", value: "tok-123" }]) =>
  serviceLaunch({ tools, runtime, stateDir: "/state", job: j, unit: serviceUnit(INSTALL, "ab12", 1), runtimeDir: "/run/user/1000", secrets, seccompFd: 4, disableUserns: true });

describe("S-1: what a job can reach", () => {
  it("builds argv as the chain, then exactly [node, --, entry] after the wrapper", () => {
    const { command, args } = launch();
    // the closer first (the runner's stray descriptors must not be open in systemd-run), then systemd-run, then the closer again inside the scope
    expect(command).toBe(tools.python3);
    expect(args.slice(0, 7)).toEqual(["-I", "-S", "-c", CLOSE_EXTRA_FDS, "4", "--", tools.systemdRun]);
    expect(args.slice(-4)).toEqual(["--", tools.node, "--", "server-dist/main.js"]);
    const at = (program: string): number => args.lastIndexOf(program);
    expect(args.slice(at(tools.python3) - 1, at(tools.env))).toEqual(["--", tools.python3, "-I", "-S", "-c", CLOSE_EXTRA_FDS, "4", "--"]);
    expect(at(tools.env)).toBeLessThan(at(tools.prlimit));
    expect(at(tools.prlimit)).toBeLessThan(at(tools.bwrap));
    expect(args.slice(at(tools.prlimit), at(tools.prlimit) + 5)).toEqual([tools.prlimit, "--core=0", `--fsize=${512 * 1024 * 1024}`, "--nofile=1024", "--"]);
  });
  it("puts no job string but the entry and the install's UUID into any argument", () => {
    const { args } = launch(job({ egress_hosts: ["evil.example.com"], secret_names: ["API_TOKEN", "OTHER_NAME"] }), [{ name: "API_TOKEN", value: "tok-123" }]);
    const text = args.join("\n");
    for (const mine of ["9f9f9f9f", "7e7e7e7e", "2026-01-01", "evil.example.com", "OTHER_NAME", "API_TOKEN", "tok-123", "marketplace", "node22"]) expect(text, mine).not.toContain(mine);
    expect(text).toContain("server-dist/main.js");
  });
  it("derives every path from the state directory, the UUID and the generation, or names a fixed one", () => {
    const { args } = launch();
    const own = `/state/app-backends/${INSTALL}/`;
    const fixed = new Set(["/", "/nix/store", "/app", "/data", "/tmp", "/proc", "/dev", "/etc/ld.so.cache", "/etc/localtime", ...Object.values(tools)]);
    for (const arg of args.filter((a) => a.startsWith("/"))) expect(fixed.has(arg) || arg.startsWith(own), arg).toBe(true);
    expect(args).toContain(`${own}bundle-3`);
    expect(args).toContain(`${own}data`);
  });
  it("refuses an entry that is not a server-dist file, a limit past its ceiling and a unit that is not the runner's", () => {
    for (const entry of ["../../etc/passwd", "server-dist/../x", "/etc/passwd", "server-dist//x", "server-dist/-x"]) expect(() => launch(job({ entry })), entry).toThrow();
    expect(() => launch(job({ limits: { memory_mb: 1024, tasks: 32, cpu_percent: 25, disk_mb: 1 } }))).toThrow();
    expect(() => serviceLaunch({ tools, runtime, stateDir: "/state", job: job(), unit: "x -p MemoryMax=infinity", runtimeDir: "/run/user/1000", secrets: [], seccompFd: 4, disableUserns: false })).toThrow();
  });
  it("builds the environment from nothing: the runner's own variables never reach it", () => {
    const planted = { FX_TEST_S1_CANARY: "runner-secret-1", ANTHROPIC_API_KEY: "sk-runner", GH_TOKEN: "gh-runner", SSH_AUTH_SOCK: "/sock" };
    Object.assign(process.env, planted);
    try {
      const env = serviceEnv([{ name: "API_TOKEN", value: "tok-123" }], "/run/user/1000");
      expect(Object.keys(env).sort()).toEqual(["API_TOKEN", "FX_APP_DATA_DIR", "FX_APP_LISTEN_FD", "HOME", "LANG", "NODE_ENV", "TMPDIR", "TZ", "XDG_RUNTIME_DIR"]);
      expect(Object.values(env).join("\n")).not.toContain("runner-secret-1");
      expect(env["HOME"]).toBe("/data");
      expect(env["PATH"]).toBeUndefined();
      expect(launch().env).toEqual(env);
    } finally {
      for (const key of Object.keys(planted)) delete process.env[key];
    }
  });
  it("refuses a secret named for the host-side tools or the loader", () => {
    const names = ["SYSTEMD_LOG_LEVEL", "DBUS_SESSION_BUS_ADDRESS", "XDG_DATA_DIRS", "LC_ALL", "MALLOC_PERTURB_", "GLIBC_TUNABLES", "GCONV_PATH", "LOCPATH", "LANG", "LANGUAGE", "TZDIR", "HOSTALIASES", "RESOLV_HOST_CONF", "LD_PRELOAD", "LD_LIBRARY_PATH"];
    for (const name of names) expect(() => serviceEnv([{ name, value: "v" }], "/run/user/1000"), name).toThrow();
    expect(serviceEnv([{ name: "LCD_NAME", value: "ok" }, { name: "MY_TZ", value: "ok" }], "/run/user/1000")["LCD_NAME"]).toBe("ok");
  });
  it("keeps secrets out of argv", () => {
    expect(launch().args.join("\n")).not.toContain("tok-123");
    expect(launch().env["API_TOKEN"]).toBe("tok-123");
  });
  it("refuses a secret that would replace a fixed name or break the environment, without echoing its value", () => {
    for (const name of ["PATH", "HOME", "LANG", "TZ", "NODE_ENV", "XDG_RUNTIME_DIR", "TMPDIR", "FX_APP_DATA_DIR", "lower"]) expect(() => serviceEnv([{ name, value: "v" }], "/run/user/1000"), name).toThrow();
    expect(() => serviceEnv([{ name: "A_B", value: "x" }, { name: "A_B", value: "y" }], "/run/user/1000")).toThrow();
    let message = "";
    try {
      serviceEnv([{ name: "A_B", value: "nul-\0-value-canary" }], "/run/user/1000");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("canary");
  });
});

describe("the sandbox arguments", () => {
  const args = serviceBwrapArgs({ runtime: { binds: ["/nix/store"], links: [{ target: "usr/lib64", at: "/lib64" }], masks: [] }, bundleDir: "/s/bundle-1", dataDir: "/s/data", seccompFd: 4, disableUserns: true, node: tools.node, argv: ["node", "--", "server-dist/main.js"] });
  it("unshares every namespace, drops every capability and dies with the parent, none of it optional", () => {
    for (const flag of ["--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup", "--die-with-parent", "--new-session", "--disable-userns"]) expect(args, flag).toContain(flag);
    expect(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 2)).toEqual(["--cap-drop", "ALL"]);
    expect(args.slice(args.indexOf("--uid"), args.indexOf("--uid") + 4)).toEqual(["--uid", "1000", "--gid", "1000"]);
    expect(args.slice(args.indexOf("--seccomp"), args.indexOf("--seccomp") + 2)).toEqual(["--seccomp", "4"]);
    expect(args.filter((a) => a.endsWith("-try") && a.includes("unshare"))).toEqual([]);
    expect(serviceBwrapArgs({ runtime, bundleDir: "/s/b", dataDir: "/s/d", seccompFd: 3, disableUserns: false, node: tools.node, argv: ["node", "--", "server-dist/x"] })).not.toContain("--disable-userns");
  });
  it("lays only the allow-list on an empty root and makes the root read-only last", () => {
    const pairs = (flag: string): string[][] => args.flatMap((a, i) => (a === flag ? [[args[i + 1] as string, args[i + 2] as string]] : []));
    expect(pairs("--ro-bind")).toEqual([["/nix/store", "/nix/store"], ["/s/bundle-1", "/app"]]);
    expect(pairs("--ro-bind-try")).toEqual([["/etc/ld.so.cache", "/etc/ld.so.cache"], ["/etc/localtime", "/etc/localtime"]]);
    expect(pairs("--bind")).toEqual([["/s/data", "/data"]]);
    expect(pairs("--symlink")).toEqual([["usr/lib64", "/lib64"]]);
    for (const banned of ["--dev-bind", "--bind-try", "--setenv", "--clearenv", "--share-net", "--unshare-all", "--tmpfs-home"]) expect(args, banned).not.toContain(banned);
    expect(args.join(" ")).not.toMatch(/--(?:ro-)?bind \/ \/|\/home|\/root|\/run|\/var/);
    expect(args.slice(args.indexOf("--tmpfs") - 2, args.indexOf("--tmpfs") + 2)).toEqual(["--size", "67108864", "--tmpfs", "/tmp"]);
    expect(args.indexOf("--remount-ro")).toBeGreaterThan(args.lastIndexOf("--dev"));
    expect(args.slice(args.indexOf("--remount-ro"), args.indexOf("--remount-ro") + 2)).toEqual(["--remount-ro", "/"]);
    expect(args.slice(-6)).toEqual(["--chdir", "/app", "--", tools.node, "--", "server-dist/main.js"]);
  });
  it("refuses a directory that is not an absolute path", () => {
    expect(() => serviceBwrapArgs({ runtime, bundleDir: "rel", dataDir: "/s/d", seccompFd: 4, disableUserns: false, node: tools.node, argv: ["node"] })).toThrow();
  });
});

describe("the runtime closure and the limits", () => {
  const view = (dirs: string[], links: Record<string, string> = {}) => ({ isDir: (d: string) => dirs.includes(d), readLink: (d: string) => links[d] });
  it("binds only the store on NixOS", () => {
    expect(serviceRuntime("/nix/store/x-nodejs/bin/node", view([]), [])).toEqual({ binds: ["/nix/store"], links: [], masks: [] });
  });
  it("binds /usr and the host's own layout elsewhere, and a Node prefix outside /usr as that prefix only", () => {
    expect(serviceRuntime("/usr/bin/node", view(["/lib", "/bin"], { "/lib64": "usr/lib64", "/sbin": "usr/sbin" }), [])).toEqual({ binds: ["/usr", "/lib", "/bin"], links: [{ target: "usr/lib64", at: "/lib64" }, { target: "usr/sbin", at: "/sbin" }], masks: [] });
    expect(serviceRuntime("/opt/node-v22/bin/node", view([]), ["/opt/runner/state"]).binds).toEqual(["/usr", "/opt/node-v22"]);
    expect(() => serviceRuntime("node", view([]), [])).toThrow();
  });
  it("refuses a Node prefix that is, holds or sits directly in the home directory or the runner's state", () => {
    const at = (node: string, guarded: string[]) => () => serviceRuntime(node, view([]), guarded);
    expect(at("/home/u/bin/node", ["/home/u"])).toThrow(/home directory/);
    expect(at("/home/u/.local/bin/node", ["/home/u"])).toThrow(/top-level/);
    expect(at("/export/home/u/bin/node", ["/export/home/u"])).toThrow(/home directory/);
    expect(at("/opt/runner/state/node-v22/bin/node", ["/opt/runner/state/node-v22/data"])).toThrow(/state/);
    expect(at("/opt/runner/bin/node", ["/opt/runner/state"])).toThrow(/state/);
    expect(at("/opt/node-v22/bin/node", ["/opt/runner/state"])).not.toThrow();
    expect(at("/node", [])).toThrow();
    expect(at("/bin/node", ["/x"])).toThrow();
    // a version manager's own directory deeper in the home is a prefix that holds only a runtime
    expect(serviceRuntime("/export/home/u/.nvm/versions/node/v22/bin/node", view([]), ["/export/home/u"]).binds).toContain("/export/home/u/.nvm/versions/node/v22");
    expect(prefixRefusal("/opt/node-v22", ["/export/home/u", "/var/state"])).toBeUndefined();
  });
  it("refuses a prefix shaped like a home directory even when the runner was told to protect nothing", () => {
    const at = (node: string) => () => serviceRuntime(node, view([]), []);
    expect(at("/home/someone/bin/node")).toThrow(/home directory/);
    expect(at("/root/bin/node")).toThrow(/home directory/);
    expect(at("/root/.nvm/versions/node/v22/bin/node")).toThrow(/home directory/);
    expect(at("/opt/node-v22/bin/node")).not.toThrow();
  });
  it("masks the etc directory of a bound version-manager prefix with an empty read-only tmpfs, and only that", () => {
    const prefix = "/export/home/u/.nvm/versions/node/v22";
    const runtime = serviceRuntime(`${prefix}/bin/node`, view([`${prefix}/etc`]), ["/export/home/u"]);
    expect(runtime.masks).toEqual([`${prefix}/etc`]);
    const args = serviceBwrapArgs({ runtime, bundleDir: "/s/b", dataDir: "/s/d", seccompFd: 4, disableUserns: false, node: `${prefix}/bin/node`, argv: ["node", "--", "server-dist/i.cjs"] });
    const at = args.indexOf(`${prefix}/etc`) - 1;
    expect(args.slice(at, at + 4)).toEqual(["--tmpfs", `${prefix}/etc`, "--remount-ro", `${prefix}/etc`]);
    expect(at).toBeGreaterThan(args.indexOf(prefix));
    expect(serviceRuntime(`${prefix}/bin/node`, view([]), ["/export/home/u"]).masks).toEqual([]);
    expect(serviceRuntime("/nix/store/x-nodejs/bin/node", view(["/nix/store/etc"]), []).masks).toEqual([]);
  });
  it("states the scope properties and the limits the kernel must read back", () => {
    const limits = { memory_mb: 128, tasks: 32, cpu_percent: 25 };
    expect(scopeProperties(limits)).toEqual(["MemoryMax=128M", "MemorySwapMax=0", "TasksMax=32", "CPUQuota=25%", "OOMPolicy=kill"]);
    expect(expectedCgroupLimits(limits)).toEqual({ "memory.max": "134217728", "memory.swap.max": "0", "pids.max": "32", "cpu.max": "25000 100000" });
  });
});

describe("S-17: descriptors the runner left open do not cross into the chain", () => {
  const numbers = (out: Buffer): number[] => out.toString().split("\n").filter(Boolean).map(Number);
  // The chain's own program: the closer, then an absolute program. `env` runs `ls`, which lists the descriptor table; its own directory handle is the one extra entry.
  const chain = (keep: number): string[] => ["-I", "-S", "-c", CLOSE_EXTRA_FDS, String(keep), "--", "/usr/bin/env", "ls", "/proc/self/fd"];

  it("keeps 0 to 4 and drops a plain descriptor on a regular file, at any number", () => {
    // Node opens with close-on-exec, so the descriptors are handed on explicitly: that is what a plain fopen in the runner leaves behind.
    const file = openSync(process.execPath, "r");
    try {
      const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe", file, file, file, file, file, file, file, file, file, file, file, file];
      expect(numbers(spawnSync("ls", ["/proc/self/fd"], { stdio }).stdout).some((n) => n > 5)).toBe(true);
      const closed = spawnSync("python3", chain(closeKeepFd(4)), { stdio });
      expect(closed.status).toBe(0);
      expect(numbers(closed.stdout).filter((n) => n > 5)).toEqual([]);
      expect(numbers(closed.stdout)).toEqual(expect.arrayContaining([0, 1, 2, 3, 4]));
    } finally {
      closeSync(file);
    }
  });

  it("with the filter on descriptor 3 (the probe's launch) the bound is 3: 4 and everything above it are closed", () => {
    expect(closeKeepFd(3)).toBe(3);
    const file = openSync(process.execPath, "r");
    try {
      const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe", file, file, file, file, file];
      const closed = spawnSync("python3", chain(closeKeepFd(3)), { stdio });
      expect(closed.status).toBe(0);
      const open = numbers(closed.stdout);
      expect(open).toEqual(expect.arrayContaining([0, 1, 2, 3]));
      expect(open.filter((n) => n > 4)).toEqual([]);
    } finally {
      closeSync(file);
    }
  });

  it("refuses a seccomp descriptor below the listening socket or beyond the range the closer keeps", () => {
    for (const bad of [0, 2, 10, 3.5, -1]) expect(() => closeKeepFd(bad), String(bad)).toThrow(TypeError);
    expect(closeKeepFd(4)).toBe(4);
  });

  // A descriptor can sit above the soft RLIMIT_NOFILE the closer sees (the limit lowered after the descriptor was opened) and a raised limit leaves the table far larger than the default:
  // the closer takes the table from the kernel's own list, so neither case leaves a descriptor open. bash (a test rig, not the product) sets the limit around one open descriptor and starts the closer.
  const withLimit = (script: string, keep: number): { status: number | null; open: number[]; stderr: string } => {
    const run = spawnSync("bash", ["-c", `${script}; exec python3 -I -S -c "$0" ${String(keep)} -- /usr/bin/env ls /proc/self/fd`, CLOSE_EXTRA_FDS], { stdio: ["ignore", "pipe", "pipe"] });
    return { status: run.status, open: numbers(run.stdout), stderr: run.stderr.toString() };
  };

  it("a raised soft limit leaves nothing open: a descriptor above the original soft limit, and above 65536 where the hard limit allows, is closed", () => {
    // The numbers come from the hard limit of the machine running the test (a hosted CI runner's is lower than a workstation's): the soft limit is raised to it,
    // and the descriptor sits at 70000 when that fits under the hard limit, else just above the original soft limit, so the case keeps its meaning.
    const script = [
      'hard=$(ulimit -Hn); soft=$(ulimit -Sn)',
      '[ "$hard" = unlimited ] && hard=100000',
      '[ "$soft" = unlimited ] && soft=1024',
      'if [ "$hard" -gt 65537 ]; then fd=$(( hard - 1 < 70000 ? hard - 1 : 70000 )); else fd=$(( soft + 100 < hard - 1 ? soft + 100 : hard - 1 )); fi',
      'ulimit -n "$hard" && eval "exec $fd</dev/null"',
    ].join("; ");
    const run = withLimit(script, 4);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.open.filter((n) => n > 4)).toEqual([]);
    expect(run.open).toEqual(expect.arrayContaining([0, 1, 2]));
  });

  it("a low soft limit leaves nothing open either: a descriptor at 40 under a soft limit lowered to 16 is closed", () => {
    const run = withLimit("exec 40</dev/null && ulimit -n 16", 4);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.open.filter((n) => n > 4)).toEqual([]);
  });

  it("closes 3 and up for the run-job chain (keep 2) and keeps 0, 1 and 2", () => {
    const run = withLimit("exec 3</dev/null 4</dev/null 9</dev/null", JOB_KEEP_FD);
    expect(run.status).toBe(0);
    // `ls` lists its own directory handle too, and that is the lowest free number: 3. Nothing the rig opened (3, 4, 9) is left beyond it.
    expect(run.open.filter((n) => n > 3)).toEqual([]);
    expect(run.open).toEqual(expect.arrayContaining([0, 1, 2]));
  });

  it("reads nothing from the environment: shell and Python startup hooks set by an app's secrets run no code", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fxclose-"));
    try {
      const marker = path.join(dir, "ran");
      const hook = path.join(dir, "hook.py");
      writeFileSync(hook, `open(${JSON.stringify(marker)}, "w").write("x")\n`);
      const env = {
        PATH: process.env["PATH"] ?? "",
        SHELLOPTS: "xtrace", BASHOPTS: "xtrace", PS4: `$(touch ${marker})`, BASH_ENV: hook, ENV: hook, IFS: "x", POSIXLY_CORRECT: "1",
        PYTHONSTARTUP: hook, PYTHONINSPECT: "1", PYTHONPATH: dir, PYTHONHOME: dir, PYTHONUSERBASE: dir, PYTHONWARNINGS: `error::${hook}`, PYTHONBREAKPOINT: "os.system",
      };
      const result = spawnSync("python3", ["-I", "-S", "-c", CLOSE_EXTRA_FDS, "4", "--", "/usr/bin/env", "true"], { env, stdio: ["ignore", "pipe", "pipe"] });
      expect(result.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(result.stderr.toString()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

